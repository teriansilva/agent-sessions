"""Archive ONE session the way ``POST /api/sessions/archive-older`` does (#142, #2415).

Extracted from the route so the manual sweep and the scheduled one (#2415 Phase 2) run exactly
the same per-session body, in the same order:

1. **the mission reservation** (#846): a session a mission holds is skipped, never reached past;
2. **the freeze** (#2064): every process stopped and confirmed, or the session is skipped;
3. **the background-agent guard** (#631): a Claude transcript a live process still owns is
   never moved;
4. **the share ending** (#1404): its public links end with the archive, or it is not archived.

The scheduled caller adds ``only_if_idle`` — :func:`runtime_freeze.frozen` then refuses, under the
fence and before any cancel or stop, unless nothing of the session runs — and ``cutoff``, which
re-reads the session's last activity under that fence: activity since enumeration skips it.

Returns an outcome name rather than raising, so a sweep never stops on one session.
"""

from __future__ import annotations

import asyncio
import logging

from . import archive, engines, missions, runtime_freeze, shares, transcript_owner

log = logging.getLogger("agent_sessions.session_archive")

ARCHIVED = "archived"
#: Skip reasons, in the order the scheduled result lists them.
MISSION = "mission"
BACKGROUND_AGENT = "background_agent"
RUNNING = "running"
UNKNOWN = "unknown"
RECENT = "recent"
NOT_STOPPED = "not_stopped"
FAILED = "failed"

SKIP_REASONS = {
    MISSION: "a mission holds it",
    BACKGROUND_AGENT: "a background agent still owns its transcript",
    RUNNING: "something of it is still running",
    UNKNOWN: "whether anything of it runs could not be established",
    RECENT: "it was active again since the run began",
    NOT_STOPPED: "its runtime could not be confirmed stopped",
    FAILED: "it could not be archived",
}


def last_activity(prov, native: str) -> float | None:
    """The session's last activity as the list reports it (``last_mtime``), or ``None`` when it
    cannot be read. A per-session ``lookup`` when the store has one, else one engine scan.
    Blocking."""
    try:
        lookup = getattr(prov, "lookup", None)
        if lookup is not None:
            row = lookup(native)
        else:
            row = next((r for r in prov.scan() if getattr(r, "uuid", None) == native), None)
    except Exception:  # noqa: BLE001 — a store that raised cannot vouch for the age
        return None
    if row is None:
        return None
    value = getattr(row, "last_mtime", None)
    return float(value) if isinstance(value, int | float) and not isinstance(value, bool) else None


async def archive_one(
    key: str,
    *,
    purpose: str = "archive-older",
    only_if_idle: bool = False,
    cutoff: float | None = None,
    census: runtime_freeze.WorkerCensus | None = None,
) -> str:
    """Archive the session ``key``; return :data:`ARCHIVED` or a skip reason.

    Provider errors (not supported, a lost file, an unknown engine, shares unavailable) are
    :data:`FAILED`; anything else propagates, as it did from the route."""
    try:
        prov, native = engines.parse_key(key)
        # A bulk sweep must never reach past a mission's boundary (#846). Reserved, not checked —
        # a sweep is exactly where a slow loop makes a stale check dangerous.
        try:
            hold = missions.reserve_session(key, purpose)
        except missions.MissionError:
            return MISSION
        # EVERY exit from here releases the reservation.
        try:
            async with missions.holding(key, hold):
                precondition = None
                if cutoff is not None:

                    async def precondition() -> bool:
                        seen = await asyncio.to_thread(last_activity, prov, native)
                        return seen is not None and seen < cutoff

                try:
                    async with runtime_freeze.frozen(
                        prov,
                        native,
                        precondition=precondition,
                        only_if_idle=only_if_idle,
                        census=census,
                    ):
                        # Background-agent guard (#631): never move a Claude transcript a live
                        # process still owns — skip it, as single/project archive do.
                        if transcript_owner.owned_elsewhere(prov, native):
                            return BACKGROUND_AGENT
                        # Its public links end with it, or it is not archived (#1404).
                        async with shares.archiving(f"{prov.engine_id}:{native}"):
                            prov.archive(native)
                except runtime_freeze.NotIdle as e:
                    return RUNNING if e.reason == "running" else UNKNOWN
                except runtime_freeze.PreconditionFailed:
                    return RECENT
                except runtime_freeze.FreezeFailed as e:
                    log.warning("%s: %s not archived: %s", purpose, key, e.reason)
                    return NOT_STOPPED
                return ARCHIVED
        finally:
            missions.release_session(key, hold)
    except (
        NotImplementedError,
        archive.ArchiveError,
        engines.EngineError,
        shares.SharesUnavailable,  # its public links could not be ended (#1404)
    ):
        return FAILED  # provider can't archive / lost the file → leave it, keep going
