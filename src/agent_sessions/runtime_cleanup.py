"""Reclaim a session's live runtime footprint — shared teardown for archive (#523).

Archiving a session (the operator's explicit "I'm done with this") should free the
resources a *launched* session holds — the ``dtach`` master + agent process group, the
scrollback ring + VT mirror, the takeover-mode owner lease, and the now-stale socket —
while leaving the on-disk transcript untouched so the session stays fully resumable. The
inherited single-writer lock is released for free: the kernel drops it when the master
closes its fd on death, so a later relaunch is seen as ``LAUNCH``, never a phantom ``BUSY``.

The teardown sequence here is reconstructed (by reference, not import) from the manual
session-restart route removed in #503 — final form at commit ``f6db25d`` (the #503 parent),
**not** the initial ``a788fc8``, which predates the split-brain socket guard. The lock-guarded
unlink keeps that guard (the 2026-06-12 prod wedge): only a socket whose single-writer lock
is *acquirable* is a stale leftover safe to remove; if the lock is *held*, a NEW master
generation owns the path — leave it alone, or we orphan a fresh master and 4409-loop forever.

Every step is best-effort: a missing master, an already-dead socket, or a scrollback hiccup
must never block the caller (the archive flag/file move still has to land). Resources are
addressed by the PHYSICAL session key, so a reconciled opencode/codex placeholder alias
resolves to its real id — the same mapping ``terminal.py`` keys live resources by.

No shell anywhere: this only orchestrates the existing argv-list / syscall helpers.
"""

from __future__ import annotations

import asyncio
import contextlib

from . import engines, owner, ptybridge, reaper, scrollback, sessionlock
from .error_text import said


class UnresolvableRuntime(RuntimeError):
    """Where a session's runtime lives could not be established (#994 review 2, finding 1).

    Raised before anything is signalled. A caller must not record the session as archived on the
    strength of a teardown that could not even name its target: the agent is very possibly still
    running under a key nobody looked at.
    """


async def contain_native(engine: str, native: str) -> None:
    """Stop a native API session's worker and PROVE it gone (#1311, Hermes on #1315).

    A native API client (#1278) runs in a contained systemd worker, not a dtach master, so
    `cleanup_runtime` cannot reach it. Archive stops it through the structured facade first and
    refuses (`UnresolvableRuntime`, which every archive path already treats as "not archived")
    unless containment reports ``gone``; a session whose lifecycle record is missing or does not
    match is refused too. No-op for every other runtime."""
    prov = engines.get_any(engine)
    if prov is None or getattr(prov.manifest, "runtime", None) != "api":
        return
    from . import structured_runtime

    try:
        result = await structured_runtime.stop(f"{engine}:{native}")
    except structured_runtime.StructuredError as exc:
        # Including 404: a missing or mismatched lifecycle record is NOT evidence that no worker
        # runs — the record is written before any launch, so its absence is lost state, and a
        # worker launched under it would be invisible here (Hermes on #1315). Fail closed.
        raise UnresolvableRuntime(
            said(
                f"the API session's worker could not be stopped: {exc.detail}",
                "errorsSessions.freeze.workerNotStopped",
                error=str(exc.detail),
            )
        ) from None
    if result.get("containment") != "gone":
        raise UnresolvableRuntime(
            said(
                "the API session's worker could not be confirmed stopped "
                f"(containment: {result.get('containment', 'unknown')}); nothing was archived",
                "errorsSessions.freeze.workerNotConfirmed",
                containment=str(result.get("containment", "unknown")),
            )
        )
    # Its equipment grants end with the worker too (#1951 slice B): marked revoked, then the
    # copies made for them deleted. Usually already done by the stop's own slot release.
    from . import grants

    await asyncio.to_thread(grants.revoke_session, [f"{engine}:{native}"])
    # Its mission shelf capability ends with the worker it was minted for (#1900).
    from . import shelf_broker

    await asyncio.to_thread(shelf_broker.revoke_launch, f"{engine}:{native}")


async def end_native_reports(key: str) -> None:
    """An archived API session's report ends and its report capability is revoked (#2459), as a
    terminal session's are (`cleanup_runtime`); called by the archive freeze
    (`runtime_freeze._stop_native`) only. An API report is session-long
    (`hq_report_broker.api_generation`): a worker that merely stops — its idle exit, the
    Commander's Close ("the conversation is kept"), a mission containing it — ends nothing, and
    the report's answer starts the next generation.
    Best-effort: teardown never blocks on it, and the broker's pass retries the revocation."""
    from . import agent_reports, hq_report_broker

    with contextlib.suppress(Exception):
        await asyncio.to_thread(agent_reports.end_quietly, key, "archived")
    with contextlib.suppress(Exception):
        await asyncio.to_thread(hq_report_broker.revoke_launch, key)


async def resolve_runtime_key(engine: str, native: str) -> str:
    """The PHYSICAL key ``engine:native``'s runtime lives under. Raises `UnresolvableRuntime`.

    The alias answers first, as it always has (#127). **A late-id engine's real key can have no
    alias and still be mapped** (#989): a mission that adopted a late-bound session records the
    placeholder in its store in the adopting commit and publishes the alias afterwards, so a failed
    publication — or a restart before the repair pass — leaves the real key resolving to itself
    while the master runs under the placeholder. Archive then terminated a runtime that does not
    exist and reported the session archived, with the agent still running. The store's mapping is
    read in that case, and a store that cannot be read refuses rather than guessing.

    Pinned-id engines never have a mapping and never read the store; nor does a placeholder, which
    IS the physical key.
    """
    logical = f"{engine}:{native}"
    phys = engines.physical_key(logical)
    if phys != logical or engines.is_new_session_placeholder(logical):
        return phys
    # Active OR retiring (Hermes on PR #1132): a retiring late-id engine's placeholder master is
    # exactly what teardown must still find through the durable mapping.
    if not getattr(engines.get_any(engine), "new_session_reconciles", False):
        return phys
    from . import missions  # lazy: this module is the teardown, not a mission-store dependency

    try:
        stored = await asyncio.to_thread(missions.physical_key_of, logical)
    except Exception as e:  # noqa: BLE001 — an unreadable mapping is not permission to guess
        raise UnresolvableRuntime(
            said(
                f"could not tell where {logical}'s runtime lives ({type(e).__name__}); "
                "nothing was stopped or archived",
                "errorsSessions.freeze.runtimeUnknown",
                session=str(logical),
                error=type(e).__name__,
            )
        ) from e
    return stored or phys


async def cleanup_runtime(
    engine: str, native: str, *, spare_if=None, physical_key: str | None = None
) -> str:
    """Free the live runtime footprint of ``engine:native``; return the master outcome.

    Resolves the PHYSICAL key first (alias → real id), terminates the ``dtach`` master via
    the shared reaper path (SIGTERM → grace → SIGKILL, frees the VT mirror), then clears the
    scrollback ring + VT mirror, the owner lease, and any socket the master left behind on a
    hard kill — the socket unlink guarded by the single-writer lock (split-brain guard).

    ``spare_if`` (optional) is forwarded to :func:`reaper.terminate_master` and re-checked
    before each signal; if it ever returns ``False`` the master is SPARED and *no* cleanup
    runs (outcome ``"spared"``), so a session a viewer just (re)claimed is left intact.
    Archive passes no guard — it is an explicit operator action ⇒ force-style cleanup.

    Returns the ``terminate_master`` outcome:
    ``"gone" | "spared" | "term" | "kill" | "leaked"``. ``"leaked"`` means something in the
    session's process group survived SIGKILL — the local state below is still cleaned, but a
    caller that reports "stopped" on it is reporting a process that is still running (#898).
    **Best-effort is the TEARDOWN, not the resolution** (#994 review 3). Every step past the
    terminate is exception-suppressed, and a caller may wrap the whole call so a teardown hiccup
    never blocks its own work — but `UnresolvableRuntime` is a different answer: nothing was
    signalled because nothing could be named, and an archive that swallows it records a session
    archived while its agent keeps running. Archive callers therefore resolve first (see
    `resolve_runtime_key`) and refuse on that, suppressing only what comes after.
    """
    # The caller's resolution when it made one — archive resolves first so that a runtime it cannot
    # locate is refused rather than archived past — otherwise resolved here (#994 review 2).
    phys_key = physical_key or await resolve_runtime_key(engine, native)
    _eng, _, phys_native = phys_key.partition(":")

    # Kill the master (and its agent process group). The single-writer lock the master
    # inherited is released by the kernel when it dies — no explicit unlock needed.
    outcome = await reaper.terminate_master(engine, phys_native, key=phys_key, spare_if=spare_if)
    if outcome == "spared":
        return outcome

    # Local terminal state: persisted scrollback + in-memory ring + VT mirror, then the
    # now-meaningless owner lease.
    with contextlib.suppress(Exception):
        scrollback.clear_scrollback([phys_key])
    with contextlib.suppress(Exception):
        owner.clear_owner(engine, phys_native)
    with contextlib.suppress(Exception):
        from . import placeholder_launch

        await placeholder_launch.stop_task(phys_key)
        await asyncio.to_thread(placeholder_launch.remove_context, engine, phys_native)
    # Its equipment grants (#1951 slice B) are revoked, then the copies made for them, before its
    # capabilities and brokers below, so the broker refuses the session from here on. Never
    # raises.
    from . import grants

    await asyncio.to_thread(grants.revoke_session, [f"{engine}:{native}", phys_key])
    # The secrets this launch was given (#1786): its capability and every private copy go now.
    # Off the event loop: it waits on the broker's fence (independent review of #1796).
    from . import secrets_broker

    await asyncio.to_thread(secrets_broker.revoke_launch, phys_key)
    from . import memory_broker

    await asyncio.to_thread(memory_broker.revoke_launch, phys_key)
    # Its HQ report (#1882) ends with the runtime, and so does the capability that filed it.
    from . import agent_reports, hq_report_broker

    await asyncio.to_thread(agent_reports.end_quietly, phys_key, "archived")
    await asyncio.to_thread(hq_report_broker.revoke_launch, phys_key)
    from . import shelf_broker

    # The mission shelf's capability ends with the runtime too (#1740 P1b).
    await asyncio.to_thread(shelf_broker.revoke_launch, phys_key)
    from . import artifact_broker

    # So does the artifacts capability (#1932); the artifacts stay (results, not runtime).
    await asyncio.to_thread(artifact_broker.revoke_launch, phys_key)

    # Stale-socket unlink under the single-writer lock (split-brain guard, 2026-06-12 prod
    # wedge) — shared with Settings → Maintenance's prune (#993) so the guard exists once.
    with contextlib.suppress(Exception):
        unlink_stale_socket(engine, phys_native, phys_key)

    return outcome


def unlink_stale_socket(engine: str, phys_native: str, phys_key: str) -> bool:
    """Remove a session's socket file **only if its single-writer lock is acquirable**.

    Acquirable ⇒ no live master/launcher generation holds the key ⇒ the sock is a stale leftover,
    safe to remove. Held ⇒ a NEW generation owns the path — leave its socket alone, or we orphan a
    fresh master and 4409-loop forever (the 2026-06-12 prod wedge).

    Returns ``True`` iff a file was removed; ``False`` when the lock is held or there was nothing
    to remove. Any other ``OSError`` (lock dir or unlink) propagates — ``cleanup_runtime``
    suppresses it as best-effort teardown, while the maintenance prune reports it as a failure.
    Addressed by the PHYSICAL key and native id, like every other runtime resource.
    """
    lk = sessionlock.acquire(phys_key)
    if lk is None:
        return False
    try:
        try:
            ptybridge.socket_path(engine, phys_native).unlink()
        except FileNotFoundError:
            return False
        return True
    finally:
        lk.release()
