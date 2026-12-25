"""Run the Home Free agent: ``python -m agent_sessions.homefree``.

Configuration comes from the environment (set by the installer's systemd unit).
The agent's ``run_once`` returns when the relay control connection drops; this
entrypoint wraps it in an outer reconnect loop with exponential backoff + jitter
so a relay restart or network blip is retried instead of exiting.
"""

from __future__ import annotations

import asyncio
import logging
import os
import secrets
from collections.abc import Mapping
from pathlib import Path

from .agent import AgentConfig, HomeFreeAgent

log = logging.getLogger("battlelab.homefree")

_MAX_BACKOFF = 60.0

#: How often the agent checks whether the brand still chooses the relay it dialled (#2858).
BRAND_WATCH_S = 2.0
#: The exit status when it doesn't (EX_TEMPFAIL): ``Restart=on-failure`` starts the agent again,
#: and the new start reads the new brand. Without a supervisor the agent stays stopped.
EXIT_BRAND_CHANGED = 75
#: How long the agent's tasks get to end once the brand changed; a task still running then ends
#: with the process.
STOP_GRACE_S = 5.0


class ConfigError(ValueError):
    """A required piece of agent configuration is missing."""


def _value(env: Mapping[str, str], inline_key: str, file_key: str) -> str | None:
    """Prefer a 0600 file (``*_FILE``) over an inline env value."""
    path = env.get(file_key)
    if path:
        return Path(path).read_text().strip()
    inline = env.get(inline_key)
    return inline.strip() if inline else None


def _relay_url(env: Mapping[str, str]) -> str:
    """The relay this agent dials (#2551 W0/W6). The brand is read the way the app reads it (edition
    and pack from the unit, in-app edits from the state dir); a brand that does not load refuses,
    rather than falling back to BattleLab's relay.

    - ``AGENT_SESSIONS_RELAY_URL`` naming a relay of the operator's own wins: the install chose it.
    - Otherwise the brand's ``[endpoints] relay``, when it names one. The installer writes
      BattleLab's relay into the unit by default, so a brand relay replaces exactly that default.
    - Otherwise BattleLab's relay, only where the instance may use BattleLab's services. A renamed
      instance with neither refuses, naming the field to set."""
    from .. import brand

    explicit = (env.get("AGENT_SESSIONS_RELAY_URL") or env.get("HOMEFREE_RELAY_URL") or "").strip()
    try:
        current = brand.load(env)
    except brand.BrandError as e:
        raise ConfigError(str(e)) from None
    if explicit and not brand.is_battlelab_url(explicit):
        return explicit
    try:
        own = brand.endpoint("relay", current)
    except brand.ServiceOff:
        raise ConfigError(
            "BattleLab's relay is not available in this edition: set endpoints.relay in the "
            "brand's brand.toml (or AGENT_SESSIONS_RELAY_URL) to your own relay"
        ) from None
    if own:
        return own
    if not explicit:
        raise ConfigError("AGENT_SESSIONS_RELAY_URL is not set")
    return explicit


def build_config_from_env(env: Mapping[str, str] | None = None) -> AgentConfig:
    """Assemble an :class:`AgentConfig` from the environment. Unit-testable."""
    env = os.environ if env is None else env

    relay_url = _relay_url(env)

    name = _value(env, "HOMEFREE_CONSOLE_NAME", "HOMEFREE_CONSOLE_NAME_FILE")
    if not name:
        raise ConfigError("console name is not configured (HOMEFREE_CONSOLE_NAME[_FILE])")

    access_key = _value(env, "HOMEFREE_ACCESS_KEY", "HOMEFREE_ACCESS_KEY_FILE")
    if not access_key:
        raise ConfigError("access key is not configured (HOMEFREE_ACCESS_KEY[_FILE])")

    identity = env.get("HOMEFREE_IDENTITY_PATH")
    if not identity:
        raise ConfigError("HOMEFREE_IDENTITY_PATH is not set")

    # Full-app streaming (#579): the box's local app to reverse-proxy. When HOMEFREE_APP_PORT
    # is unset, the agent refuses viewer sessions; there is no recovery-shell fallback.
    app_port_raw = env.get("HOMEFREE_APP_PORT")
    app_port: int | None = None
    if app_port_raw:
        try:
            app_port = int(app_port_raw)
        except ValueError as exc:
            raise ConfigError(f"HOMEFREE_APP_PORT must be an int, got {app_port_raw!r}") from exc
        if not (0 < app_port < 65536):
            raise ConfigError(f"HOMEFREE_APP_PORT out of range: {app_port}")

    app_socket = env.get("HOMEFREE_APP_SOCKET")
    if app_socket is not None and (not os.path.isabs(app_socket) or app_port is not None):
        raise ConfigError("provide a single absolute HOMEFREE_APP_SOCKET without a port")
    return AgentConfig(
        app_socket=app_socket,
        relay_url=relay_url.strip(),
        console_name=name,
        access_key=access_key,
        identity_path=Path(identity),
        app_host=env.get("HOMEFREE_APP_HOST", "127.0.0.1"),
        app_port=app_port,
        app_origin=env.get("HOMEFREE_APP_ORIGIN"),
    )


async def _run_forever(config: AgentConfig) -> None:
    agent = HomeFreeAgent(config)
    # The local socket the app uses to place peer calls (#1246 P3) lives as long as the agent,
    # across relay reconnects. If it cannot be served, only the relay transport is off.
    peer_socket = asyncio.create_task(agent.peer.serve())
    peer_socket.add_done_callback(lambda t: t.cancelled() or t.exception())
    if config.app_socket is not None:
        control_socket = asyncio.create_task(agent.control.serve())
        control_socket.add_done_callback(lambda t: t.cancelled() or t.exception())
    backoff = 1.0
    while True:
        try:
            await agent.run_once()  # returns when the control connection closes
        except Exception as exc:
            # Top-level supervisor: any relay/network error is logged and retried.
            log.warning("relay connection error: %r", exc)
        # Exponential backoff with full jitter so many agents don't reconnect in lockstep.
        delay = min(backoff, _MAX_BACKOFF) * (0.5 + secrets.randbelow(1000) / 1000.0)
        log.info("reconnecting in %.1fs", delay)
        await asyncio.sleep(delay)
        backoff = min(backoff * 2, _MAX_BACKOFF)


def _brand_stamp() -> tuple:
    """A cheap fingerprint of what an in-app change rewrites (#2858): the edition setting and the
    saved brand's pointer. Both are replaced with ``os.replace``, so every write gives a new inode.
    A ``stat`` only: nothing is parsed until the stamp changes."""
    from .. import brand

    sdir = brand.state_dir()
    out: list[object] = []
    for name in (brand.EDITION_FILE, brand.POINTER):
        try:
            st = (sdir / name).stat()
            out.append((st.st_ino, st.st_mtime_ns, st.st_size))
        except FileNotFoundError:
            out.append(None)
        except OSError as e:
            out.append(("error", e.errno))
    return tuple(out)


async def _watch_brand(env: Mapping[str, str], relay_url: str, stamp: tuple) -> str:
    """Return (with the reason) once the brand no longer chooses ``relay_url``: the edition was
    switched or the brand saved in the app, and the relay it now picks is another one, or none (a
    renamed deck without its own relay). The relay agent reads the edition from the same state
    file as the app, never the app's env file, so an in-app switch reaches it here. An unchanged
    choice (white-label switched on, an accent saved) keeps the connection."""
    while True:
        await asyncio.sleep(BRAND_WATCH_S)
        now = await asyncio.to_thread(_brand_stamp)
        if now == stamp:
            continue
        stamp = now
        try:
            url = (await asyncio.to_thread(_relay_url, env)).strip()
        except ConfigError as e:
            return f"the brand no longer allows this relay ({e})"
        except Exception as e:  # noqa: BLE001 - an unreadable brand fails closed
            return f"the brand could not be read ({e!r})"
        if url != relay_url:
            return "the brand now chooses another relay"


async def _stop_all(grace: float) -> bool:
    """Cancel every other task of the agent: the control connection, the reconnect loop with its
    backoff or a connect in progress, every relay leg (sessions, app and peer streams) and the peer
    socket. True when all of them ended within ``grace`` seconds."""
    me = asyncio.current_task()
    tasks = [t for t in asyncio.all_tasks() if t is not me]
    for t in tasks:
        t.cancel()
    if not tasks:
        return True
    _, pending = await asyncio.wait(tasks, timeout=grace)
    return not pending


async def _supervise(config: AgentConfig, env: Mapping[str, str], stamp: tuple) -> str:
    """Run the agent until the brand changes its relay; then stop all of it and say why."""
    run = asyncio.create_task(_run_forever(config))
    watch = asyncio.create_task(_watch_brand(env, config.relay_url, stamp))
    done, _ = await asyncio.wait({run, watch}, return_when=asyncio.FIRST_COMPLETED)
    stopped = await _stop_all(STOP_GRACE_S)
    if watch in done and not watch.cancelled() and watch.exception() is None:
        why = watch.result()
        if not stopped:
            # A leg that ignores its cancellation must not keep the old brand's relay connection
            # open: end the process now; systemd starts it again on the new brand.
            log.error("stopping the relay agent: %s; a task did not stop, exiting now", why)
            logging.shutdown()
            os._exit(EXIT_BRAND_CHANGED)
        return why
    run.result()  # the agent itself ended: re-raise what ended it
    return "the agent stopped"


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    # Taken before the brand is read, so a change made while it is read is seen as a change.
    stamp = _brand_stamp()
    try:
        config = build_config_from_env()
    except ConfigError as exc:
        log.error("home free agent misconfigured: %s", exc)
        raise SystemExit(2) from exc
    why = asyncio.run(_supervise(config, os.environ, stamp))
    log.warning("stopping the relay agent: %s; it starts again on the new brand", why)
    raise SystemExit(EXIT_BRAND_CHANGED)


if __name__ == "__main__":
    main()
