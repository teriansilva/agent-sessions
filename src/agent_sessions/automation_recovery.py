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
from . import (
    native_runtime,
    native_state,
    notifications,
    runs_text,
    webhook_channel,
    webhook_inbox,
)
from .notify_text import msg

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


def _item(run: dict) -> str:
    """The delivery's own "once per" values, or empty."""
    text = (run.get("inputs") or {}).get("item")
    return text if isinstance(text, str) and text else ""


def _name(run: dict) -> str:
    try:
        return store.get(run["automation_id"]).get("name") or "automation"
    except store.NotFound:
        return "automation"


def tell(
    run: dict,
    what: str,
    *,
    priority: str,
    kind: str = "owed",
    title: str = "waitingTitle",
    **values: str | int,
) -> None:
    """One bell row per delivery, naming it (`once`: a crash, or a second pass, rings nothing
    twice). ``what`` names the reason's message (`notifications.automationRecovery.<what>`,
    #2614 L2), ``values`` its data; the event the delivery is about leads it."""
    item = _item(run)
    runner._announce(
        msg(f"notifications.automationRecovery.{title}", name=_name(run)),
        msg(
            f"notifications.automationRecovery.{what}",
            subject="item" if item else "event",
            item=item,
            **values,
        ),
        f"automation:{run['automation_id']}:{run['root']}:{kind}",
        once=True,
        priority=priority,  # #2745: the caller says how much it asks
    )


def _one(run: dict, now: float) -> str:
    if run["recovery"] == store.RECOVERY_BLOCKED:
        return store.unblock(run["id"], now=now)
    if run["recovery"] == store.RECOVERY_TELL:
        why = run["reason"].removeprefix("rejected: ").removesuffix("; nothing started")
        tell(run, "nothingCanStart", priority="act", why=why)
        store.settle_recovery(run["id"], state=store.RECOVERY_BLOCKED)
        return "told"
    got = evidence(run, now=now)
    if got == EFFECT:
        if run["done_key"] and run["session_key"]:
            return "watch"  # it started, and something says when its work is done
        store.settle_recovery(run["id"])
        return "settled"
    if got in (LIVE, UNKNOWN):
        if store.superseded(run["id"]):
            store.settle_recovery(run["id"], runs_text.why("superseded"))
            return "settled"
        age = now - run["created_at"]
        if got == UNKNOWN and age > store.UNKNOWN_TELL_S:
            tell(run, "unknownStart", priority="act")
        if age > store.UNKNOWN_KEEP_S:
            store.settle_recovery(
                run["id"],
                runs_text.said(
                    "it could not be told whether it started", "runs.recovery.unknownStart"
                ),
            )
            return "settled"
        return got
    res = store.retry_run(run["id"], now=now)
    if res["verdict"] == "retried" and res["run"]["attempt"] > store.RECOVERY_TELL_AFTER:
        tell(
            run,
            "stillTrying",
            priority="problem",
            tries=str(run["attempt"]),
            why=str(run["reason"] or run["outcome"]),
        )
    return res["verdict"]


#: Where a run's session stands, for its verdict.
OPEN, ENDED, TAKEN, UNREADABLE = "open", "ended", "taken", "unreadable"
#: The title's message for a run whose verdict never came: "No verdict seen: <name>" (#2614 L2).
NO_VERDICT = "noVerdictTitle"


async def session_stage(run: dict) -> str:
    """``open`` (it may still publish), ``ended`` (its one brief is over, nothing pending, nothing
    in the background), ``taken`` (the operator wrote in it, or closed it themselves: theirs now)
    or ``unreadable``."""
    from . import structured_runtime

    if await asyncio.to_thread(store.has_step, run["id"], store.SESSION_TAKEN_STEP):
        return TAKEN  # once theirs, always theirs, whatever becomes of it
    try:
        snap = await structured_runtime.snapshot(str(run["session_key"]))
    except structured_runtime.StructuredError as exc:
        if exc.status != 404:
            return UNREADABLE
        # Archived by the close sweep is its own end; gone by any other hand is the operator's.
        swept = await asyncio.to_thread(
            store.step_at, run["id"], "session_closed", runner.CLOSED_BY_SWEEP
        )
        return ENDED if swept is not None else TAKEN
    except Exception:  # noqa: BLE001 — could not look
        return UNREADABLE
    mine = [t for t in snap.get("turns") or [] if t.get("kind") != "agent"]
    if len(mine) > 1 or snap.get("omitted_turns"):
        return TAKEN
    if (
        len(mine) != 1
        or mine[0].get("state") not in runner._DONE_TURN
        or snap.get("state") not in runner._DONE_SESSION
        or snap.get("active_turn")
        or snap.get("pending_requests")
        or (snap.get("native") or {}).get("background_active")
    ):
        return OPEN
    return ENDED


async def _watch(run: dict, now: float) -> str:
    """A started run that something finishes (#2481 PR B). It is run again ONLY on positive
    evidence: its session ended, its verdict never came, and nothing can have swallowed the
    verdict's delivery. Everything else is told once, naming it, and never acted on."""
    rid = run["id"]
    facts = await asyncio.to_thread(store.verdict_facts, rid, now=now)
    if facts["answered"] == "yes":
        await asyncio.to_thread(store.mark_verdict, rid, now=now)
        await asyncio.to_thread(store.settle_recovery, rid)
        return "answered"
    if facts["superseded"]:
        await asyncio.to_thread(store.settle_recovery, rid, runs_text.clause(facts["superseded"]))
        return "settled"
    stage = await session_stage(run)
    ended = stage == ENDED
    if stage == TAKEN and not await asyncio.to_thread(
        store.has_step, rid, store.SESSION_TAKEN_STEP
    ):
        await asyncio.to_thread(store.add_step, rid, store.SESSION_TAKEN_STEP, "", now=now)
    since = None
    if ended:
        since = await asyncio.to_thread(store.step_at, rid, store.SESSION_ENDED_STEP, "")
        if since is None:
            await asyncio.to_thread(store.add_step, rid, store.SESSION_ENDED_STEP, "", now=now)
            since = now
    age = now - run["created_at"]
    if not ended:
        if age > store.VERDICT_OPEN_S:
            await asyncio.to_thread(
                tell,
                run,
                "verdictTaken" if stage == TAKEN else "verdictStillOpen",
                title=NO_VERDICT,
                kind="open",
                priority="info",  # its session is still at work, or the operator's own
            )
        if age > store.VERDICT_KEEP_S:
            await asyncio.to_thread(
                store.settle_recovery,
                rid,
                runs_text.said("no verdict in 24 h", "runs.recovery.noVerdict"),
            )
            return "settled"
        return stage
    if now - since < store.VERDICT_GRACE_S:
        return "grace"
    if webhook_channel.pending() or await asyncio.to_thread(
        webhook_inbox.waiting, facts["webhook_id"], before=now
    ):
        return "grace"  # what may hold its verdict is not decided yet
    why = ""
    # Each case is its own message (#2614 L2); `why` is the English the run's record keeps.
    what, values = "", {}
    if facts["answered"] == "unsure":
        what = "verdictUnsure"
        why = runs_text.said(
            "a verdict arrived that does not name its session, and an older revision's session may "
            "have given it. Nothing was run again; check it.",
            "runs.recovery.verdictUnsure",
        )
    elif facts["gap"]:
        what, values = "verdictGap", {"gap": str(facts["gap"])}
        why = f"{facts['gap']}, so its verdict may have been missed. Nothing was run again."
    elif not facts["proven"]:
        what = "verdictNeverDelivered"
        why = runs_text.said(
            "this webhook has never delivered a verdict, so nothing was run again. Check that it "
            "sends review events.",
            "runs.recovery.verdictNeverDelivered",
        )
    else:
        res = await asyncio.to_thread(store.retry_run, rid, now=now, rerun=True)
        if res["verdict"] == "retried":
            return "rerun"
        if res["verdict"] != "exhausted":
            return res["verdict"]
        n = run["reruns"] + 1
        what, values = "verdictExhausted", {"n": n}
        why = runs_text.said(
            f"its session ended {n} times without one. Nothing more is run.",
            "runs.recovery.verdictExhausted",
            n=n,
        )
    await asyncio.to_thread(
        tell, run, what, title=NO_VERDICT, kind="verdict", priority="problem", **values
    )
    await asyncio.to_thread(store.settle_recovery, rid, why)
    return "told"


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
            if got == "watch":
                got = await _watch(run, ts)
        except Exception:  # noqa: BLE001 — one run's failure must not stop the rest
            log.warning("automation run %s: recovery failed", run["id"], exc_info=True)
            got = "error"
        stats[got] = stats.get(got, 0) + 1
    await asyncio.to_thread(_tell_waiting, ts)
    return stats


def _tell_waiting(now: float) -> None:
    """What waits for something only the operator may change: told once, and still waiting."""
    for run in store.waiting_long(now=now):
        tell(
            run,
            "waited" if run["reason"] else "waitedNoSlot",
            priority="info",
            why=str(run["reason"] or ""),
        )
    for cap in store.capped_automations():
        n = cap["events"]
        runner._announce(
            msg("notifications.automationRecovery.capTitle", name=str(cap["name"])),
            msg("notifications.automationRecovery.capReason", n=n),
            f"automation:{cap['id']}:cap:{cap['until']}",
            once=True,
            priority="info",
        )
    for held in store.held_automations():
        n = held["events"]
        runner._announce(
            msg("notifications.automationRecovery.heldTitle", name=str(held["name"])),
            msg(
                "notifications.automationRecovery.heldReason"
                if held["why"]
                else "notifications.automationRecovery.heldReasonPaused",
                n=n,
                why=str(held["why"] or ""),
            ),
            held["key"],
            once=True,
            priority="info",
        )


def ring_lost(wid: str, entry: str, why: str, lost: bool) -> None:
    """One bell row for a delivery the inbox lost, or can't decide yet."""
    from . import webhooks

    notifications.add(
        title=msg(
            f"notifications.webhooks.{'deliveryLost' if lost else 'deliveryWaits'}",
            name=str(webhooks.name_of(wid)),
        ),
        project="",
        session_id="",
        engine="",
        reason=why,
        action_id=f"webhook:{wid}:{entry}:{'lost' if lost else 'waits'}",
        once=True,
        category="automation",  # #2745
        priority="problem" if lost else "info",
    )
