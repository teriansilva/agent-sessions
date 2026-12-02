"""What a webhook delivery is still owed (#2481), derived from this install's own run ledger.

Read `docs/invariants/webhook-recovery.md` before changing anything here. Nothing remembers that a
run was lost, and nothing asks a forge: each pass looks at every webhook run that starts a session
and is not settled, asks what is KNOWN about its effect (`evidence`), and a run proved to have had
none is run again, as a new run of the same claim (`automations_store.retry_run`). A crash between
any two steps therefore changes nothing: the next pass derives the same answer.

| evidence | meaning | then |
|---|---|---|
| ``none`` | proved: nothing reached an agent | owed: run again, spaced, until it started |
| ``effect`` | a turn exists (or the run was recorded briefed) | settled |
| ``live`` | no turn yet, but a worker lives | looked at again |
| ``unknown`` | it can't be read, or is gone and may have worked | told once, never run again |
"""

from __future__ import annotations

import asyncio
import logging
import time

from . import automation_runner as runner
from . import automations_store as store
from . import native_runtime, native_state, notifications

log = logging.getLogger("agent_sessions.automation_recovery")

#: Runs looked at per pass.
PAGE = 50
NONE, EFFECT, LIVE, UNKNOWN = "none", "effect", "live", "unknown"

#: Where the next pass goes on, so a page of undecidable runs never hides the rest.
_cursor: tuple[float, str] | None = None


def _session_turns(key: str) -> tuple[str, bool]:
    """``(what, live)`` of the API session ``key`` from its own records, never through the roster:
    a client that is missing or retiring right now must not read as "no session". ``what`` is
    ``missing`` (no record), ``empty`` (a record, and no turn ever), ``turns`` or ``unreadable``."""
    from . import engines

    engine, _, native = key.partition(":")
    try:
        prov = engines.get_any(engine)
        if prov is None or prov.manifest.runtime != "api":
            return "unreadable", False
        record = native_state.read_session(native)
        if record is None:
            return "missing", False
        if record.get("session_key") != key:
            return "unreadable", False
        live = native_runtime._live_worker(native) is not None
        try:
            journal = native_runtime._journal(prov, native)
        except native_runtime.NativeError:
            # Missing or unreadable, and the error does not say which: the journal is no evidence.
            # What is: whether a worker of this session was ever READY (only then can it take a
            # turn), which its lifecycle record says durably.
            return ("empty" if _never_ready(record) else "unreadable"), live
        turns = native_runtime.project(journal, record, None).get("turns")
    except Exception:  # noqa: BLE001 — could not look: never taken as proof
        return "unreadable", False
    return ("turns" if turns else "empty"), live


def _never_ready(record: dict) -> bool:
    """Whether NO worker of this session can ever have taken a turn: none was launched, or exactly
    ONE was, and it is recorded and never became ready. A session that has had a successor had an
    earlier worker whose record says nothing here (`current_worker` is only the newest), so it is
    not proved; neither is a worker whose own record is gone."""
    worker, launched = record.get("current_worker"), record.get("generations", 0)
    if not isinstance(launched, int) or isinstance(launched, bool) or launched < 0:
        return False
    if launched == 0:
        return not worker
    if launched > 1 or not worker:
        return False
    life = native_state.read_lifecycle(str(worker))
    return bool(life) and not life.get("ready_at")


def evidence(run: dict, *, now: float) -> str:
    """What is known about the effect of a finished run. Blocking (a worker thread's)."""
    if run["outcome"] == "ok":
        return EFFECT
    key = run["session_key"]
    if not key:
        # The session key is linked BEFORE anything is spawned (`on_key`): no link, no session.
        return NONE
    what, live = _session_turns(key)
    if what == "turns":
        return EFFECT
    if what == "empty":
        return LIVE if live else NONE
    if what == "missing" and (
        run["outcome"] == "refused"  # the runner's own proof: nothing was left
        or not (
            store.has_step(run["id"], store.LAUNCHING_STEP) or store.has_step(run["id"], "launched")
        )
    ):
        return NONE
    return UNKNOWN


def which(run: dict) -> str:
    """Which event a run is about, for the operator: the delivery's own "once per" values."""
    text = (run.get("inputs") or {}).get("item")
    return text if isinstance(text, str) and text else "an event"


def _name(run: dict) -> str:
    try:
        return store.get(run["automation_id"]).get("name") or "automation"
    except store.NotFound:
        return "automation"


def tell(run: dict, why: str, *, title: str = "Automation is waiting on an event") -> None:
    """One bell row per delivery, naming it (`once`: a crash, or a second pass, rings nothing
    twice)."""
    runner._announce(
        f"{title}: {_name(run)}",
        f"{which(run)}: {why}",
        f"automation:{run['automation_id']}:{run['root']}:owed",
        once=True,
    )


def _one(run: dict, now: float) -> str:
    if run["recovery"] == store.RECOVERY_BLOCKED:
        return store.unblock(run["id"], now=now)
    if run["recovery"] == store.RECOVERY_TELL:
        why = run["reason"].removeprefix("rejected: ").removesuffix("; nothing started")
        tell(
            run,
            f"nothing can start for it: {why}. It is kept, and decided again when you change which "
            "events or values this automation takes.",
        )
        store.settle_recovery(run["id"], state=store.RECOVERY_BLOCKED)
        return "told"
    got = evidence(run, now=now)
    if got == EFFECT:
        store.settle_recovery(run["id"])
        return "settled"
    if got in (LIVE, UNKNOWN):
        if store.superseded(run["id"]):
            store.settle_recovery(run["id"], "a newer event replaced it")
            return "settled"
        age = now - run["created_at"]
        if got == UNKNOWN and age > store.UNKNOWN_TELL_S:
            tell(
                run,
                "it can't be told whether its session started working, so it is not run again. "
                "Check it yourself.",
            )
        if age > store.UNKNOWN_KEEP_S:
            store.settle_recovery(run["id"], "it could not be told whether it started")
            return "settled"
        return got
    res = store.retry_run(run["id"], now=now)
    if res["verdict"] == "retried" and res["run"]["attempt"] > store.RECOVERY_TELL_AFTER:
        tell(
            run,
            f"{run['attempt']} tries, and no session could be started "
            f"({run['reason'] or run['outcome']}). It goes on trying until one starts, a newer "
            "event replaces it, or you turn the automation off.",
        )
    return res["verdict"]


async def recover(*, now: float | None = None) -> dict:
    """One pass. Owner-only (the caller checks)."""
    global _cursor
    ts = time.time() if now is None else now
    stats: dict[str, int] = {}
    runs = await asyncio.to_thread(store.recovery_candidates, PAGE, after=_cursor)
    _cursor = (runs[-1]["created_at"], runs[-1]["id"]) if len(runs) == PAGE else None
    for run in runs:
        try:
            got = await asyncio.to_thread(_one, run, ts)
        except Exception:  # noqa: BLE001 — one run's failure must not stop the rest
            log.warning("automation run %s: recovery failed", run["id"], exc_info=True)
            got = "error"
        stats[got] = stats.get(got, 0) + 1
    await asyncio.to_thread(_tell_waiting, ts)
    return stats


def _tell_waiting(now: float) -> None:
    """What waits for something only the operator may change: told once, and still waiting."""
    for run in store.waiting_long(now=now):
        tell(run, f"it has waited 6 h to start ({run['reason'] or 'no free slot'}). It goes on.")
    for cap in store.capped_automations():
        n = cap["events"]
        runner._announce(
            f"Automation reached its daily cap: {cap['name']}",
            f"{n} event{'s' if n != 1 else ''} kept, and run when the next day starts. Raise the "
            "cap if that is too late.",
            f"automation:{cap['id']}:cap:{cap['until']}",
            once=True,
        )
    for held in store.held_automations():
        n = held["events"]
        runner._announce(
            f"Automation keeps events for you: {held['name']}",
            f"{n} event{'s' if n != 1 else ''} kept, and run when it runs again. "
            f"{held['why'] or 'It is paused.'}",
            held["key"],
            once=True,
        )


def ring_lost(wid: str, entry: str, why: str, lost: bool) -> None:
    """One bell row for a delivery the inbox lost, or can't decide yet."""
    from . import webhooks

    notifications.add(
        title=("A webhook delivery was lost" if lost else "A webhook delivery waits")
        + f": {webhooks.name_of(wid)}",
        project="",
        session_id="",
        engine="",
        reason=why,
        action_id=f"webhook:{wid}:{entry}:{'lost' if lost else 'waits'}",
        once=True,
    )
