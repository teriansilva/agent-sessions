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


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    try:
        config = build_config_from_env()
    except ConfigError as exc:
        log.error("home free agent misconfigured: %s", exc)
        raise SystemExit(2) from exc
    asyncio.run(_run_forever(config))


if __name__ == "__main__":
    main()
