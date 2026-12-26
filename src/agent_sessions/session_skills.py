"""Library skills for ANY session (#2849, #2494 P11), not only one started from a specialist.

A launch names skill **ids** (1 to `MAX`). Each new agent process gets its own read-only bundle of
those skills (`skill_bundles.build`) through the same per-launch tool a specialist's session has
(`agent_tools`, `skills_mcp`): no second channel.

* **A plain session follows the Library.** Only ids are kept; every launch takes each skill at its
  revision of that moment. A specialist's pins are different on purpose: they refuse a change.
* **Where the choice lives.** An API session's is in its immutable create request. A terminal's is
  recorded here under the session's keys BEFORE the spawn, so a reopen finds it.
* **A new start is refused**, before anything spawns, for a skill the Library doesn't have, an
  agent without a tool channel, or a choice that can't be recorded. **A reopen is never locked out
  by a missing skill**: one that left the Library is left out and logged. A busy Library refuses
  both, as try again.
* **One bundle per session, removed on proof.** The bundle's row is written before the bundle; a
  relaunch replaces the session's earlier one; `sweep` removes a bundle only once its session is
  proven to run nothing (`specialist_capacity.liveness`). Unknown keeps it.

Blocking throughout (`sweep` excepted): call it off the event loop.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import secrets
import time
from collections.abc import Iterable
from pathlib import Path

from .atomicjson import atomic_write_json, json_write_lock
from .playbooks.schema import SKILL_REF_RE

log = logging.getLogger("agent_sessions.session_skills")

#: Skills one session may carry.
MAX = 8
VERSION = 1
#: Names this module's bundles; a specialist's are named by its reservation id (a UUID).
PREFIX = "session-"
WITH_SPECIALIST = "a specialist brings its own skills; choose a specialist or skills, not both"
CANNOT_CARRY = "this agent cannot load skills"


class Refused(Exception):
    """Nothing was launched. ``transient``: the Library or the record could not answer now."""

    def __init__(self, detail: str, *, transient: bool = False) -> None:
        super().__init__(detail)
        self.detail = detail
        self.transient = transient


def path() -> Path:
    return Path(
        os.environ.get("AGENT_SESSIONS_SESSION_SKILLS")
        or Path.home() / ".config" / "agent-sessions" / "session-skills.json"
    )


def parse(raw: object) -> list[str] | None:
    """The skill ids a request names: a list, or None for none. `Refused` for anything else."""
    if raw is None or raw == []:
        return None
    if not isinstance(raw, list) or len(raw) > MAX:
        raise Refused(f"skills must be a list of at most {MAX} skill ids")
    if not all(isinstance(s, str) and SKILL_REF_RE.fullmatch(s) for s in raw):
        raise Refused("a skill id is malformed")
    if len(set(raw)) != len(raw):
        raise Refused("a skill is listed twice")
    return list(raw)


def parse_query(raw: str | None) -> list[str] | None:
    """The terminal socket's ``skills=a,b``."""
    return parse(raw.split(",")) if raw else None


# ---- the record ---------------------------------------------------------------------------------


def _read() -> dict:
    try:
        doc = json.loads(path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"version": VERSION, "sessions": {}, "bundles": {}}
    except (OSError, ValueError):
        raise Refused("the session skills record can't be read", transient=True) from None
    if (
        not isinstance(doc, dict)
        or doc.get("version") != VERSION
        or not isinstance(doc.get("sessions"), dict)
        or not isinstance(doc.get("bundles"), dict)
    ):
        raise Refused("the session skills record can't be read")
    return doc


def _mutate(change) -> None:
    try:
        path().parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with json_write_lock(path()):
            doc = _read()
            change(doc)
            atomic_write_json(path(), doc)
    except OSError:
        raise Refused("the session skills record can't be written", transient=True) from None


def recorded(keys: Iterable[str]) -> list[str] | None:
    """The skills a terminal session was started with, under any of its ``keys``, or None."""
    sessions = _read()["sessions"]
    for key in keys:
        row = sessions.get(key)
        if isinstance(row, dict):
            try:
                return parse(row.get("skills"))
            except Refused:
                return None
    return None


# ---- the bundle ---------------------------------------------------------------------------------


def carries(manifest) -> bool:
    """Whether this agent has a channel for the skills tool (asked of its manifest)."""
    from . import agent_tools

    return agent_tools.mcp_kind(manifest) is not None


def _pins(ids: list[str], *, new: bool) -> list[dict]:
    from . import specialists

    try:
        library = specialists.library_revisions()
    except Exception:  # noqa: BLE001 — whatever the store raised, it did not answer
        raise Refused("the skills library can't be read just now", transient=True) from None
    gone = [s for s in ids if s not in library]
    if gone and new:
        raise Refused(f"not in your skills library: {', '.join(gone)}")
    if gone:
        log.warning("a reopened session leaves out skills no longer in the library: %s", gone)
    return [{"id": s, "revision": library[s]} for s in ids if s in library]


def check(ids: list[str]) -> None:
    """A new start's early check: every skill is in the Library, or `Refused`."""
    _pins(ids, new=True)


def _build(key: str, ids: list[str], *, new: bool, record: Iterable[str] = ()) -> str | None:
    from . import skill_bundles

    pins = _pins(ids, new=new)
    if not pins and not new:
        return None
    name = f"{PREFIX}{hashlib.sha256(key.encode()).hexdigest()[:24]}-{secrets.token_hex(4)}"
    earlier: list[str] = []

    def change(doc: dict) -> None:
        now = round(time.time())
        for k in dict.fromkeys(record):
            doc["sessions"][k] = {"skills": list(ids), "at": now}
        earlier.extend(
            b
            for b, row in doc["bundles"].items()
            if isinstance(row, dict) and row.get("key") == key
        )
        doc["bundles"][name] = {"key": key, "at": now}

    _mutate(change)
    try:
        try:
            built = skill_bundles.build(name, pins)
        except skill_bundles.BundleRefused as exc:
            if exc.transient:
                raise
            # A skill changed between the read and the copy: this session follows the Library, so
            # it takes the newer one. Once; a second change is refused as any other failure.
            built = skill_bundles.build(name, _pins(ids, new=new))
    except skill_bundles.BundleRefused as exc:
        raise Refused(str(exc), transient=exc.transient) from None
    # The caller holds the session's launch exclusively, so no process still reads an earlier one.
    _drop(earlier)
    return str(built)


def for_new(session_key: str, ids: list[str], *, keys: Iterable[str] = ()) -> str:
    """The bundle for a NEW terminal session launched under ``session_key``, its choice recorded
    under every one of ``keys`` first. `Refused` and nothing starts."""
    built = _build(session_key, ids, new=True, record=[session_key, *keys])
    if built is None:  # `new` refuses instead; never launch without the chosen skills
        raise Refused("the skills could not be prepared")
    return built


def for_relaunch(keys: Iterable[str], *, launch_key: str) -> str | None:
    """The bundle for a reopened terminal session, or None when it has no skills (or none that the
    Library still holds). An unreadable record reads as none: it must not lock every terminal."""
    try:
        ids = recorded(keys)
    except Refused:
        log.warning("session skills record unreadable; reopening without skills")
        return None
    return _build(launch_key, ids, new=False) if ids else None


def for_generation(session_key: str, ids: list[str], *, first: bool) -> str | None:
    """The bundle for one agent process of an API session whose request names ``ids``."""
    return _build(session_key, ids, new=first)


def discard(bundle: str | None) -> None:
    """Nothing was launched with ``bundle``: remove it. Never raises; `sweep` retries."""
    if bundle:
        _drop([os.path.basename(bundle)])


def _drop(names: list[str]) -> None:
    from . import skill_bundles

    gone = []
    for name in names:
        try:
            skill_bundles.remove(name)
            gone.append(name)
        except Exception:  # noqa: BLE001 — its row stays, so the sweep retries it
            log.warning("session skill bundle %s could not be removed", name, exc_info=True)
    if gone:
        try:
            _mutate(lambda doc: [doc["bundles"].pop(n, None) for n in gone])
        except Refused:
            log.warning("session skill bundle rows not dropped")


# ---- the sweep ----------------------------------------------------------------------------------


def _due(now: float) -> list[tuple[str, str | None]]:
    """``(bundle, its session's key or None)`` for each one old enough to ask about."""
    from . import skill_bundles, specialists_store

    rows = _read()["bundles"]
    names = {n: r.get("key") for n, r in rows.items() if isinstance(r, dict)}
    ages = {n: float(r.get("at") or 0) for n, r in rows.items() if isinstance(r, dict)}
    root = skill_bundles.root()
    if root.is_dir():
        for p in root.iterdir():
            if p.name.startswith(PREFIX) and p.name not in names:
                try:
                    st = p.lstat()
                except OSError:
                    continue
                names[p.name], ages[p.name] = None, max(st.st_mtime, st.st_ctime)
    grace = specialists_store.STARTING_GRACE_S
    return [(n, k) for n, k in names.items() if now - ages[n] >= grace]


async def sweep(now: float | None = None) -> int:
    """Remove the bundles of sessions proven to run nothing. Returns how many went."""
    from . import specialist_capacity

    try:
        due = await asyncio.to_thread(_due, time.time() if now is None else now)
    except Refused:
        return 0  # unknown: nothing is removed
    dead: list[str] = []
    for name, key in due:
        if key is None:
            dead.append(name)  # a row is written before its bundle, so this one has no session
            continue
        try:
            verdict, _why = await specialist_capacity.liveness(key)
        except Exception:  # noqa: BLE001 — unsure keeps it
            log.warning("session skill bundle %s: liveness unknown", name, exc_info=True)
            continue
        if verdict == specialist_capacity.DEAD:
            dead.append(name)
    if dead:
        await asyncio.to_thread(_drop, dead)
    return len(dead)
