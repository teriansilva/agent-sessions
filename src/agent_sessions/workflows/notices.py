"""A workflow's own notifications (#2627, epic #2603 P7): paused, stopped, failed, finished.

A workflow is one automation, and its failure is announced by the automation's own failure
episode (`automation_runner.notify`), which names the workflow. This module adds the three things
an automation does not say:

- ``paused``: the automation paused itself after failed runs in a row. One push per failure
  episode; taken back at the next successful run.
- ``stopped``: the duration sweep stopped a run at its time limit. One push while no stop notice
  of this workflow is open; taken back when a later run finishes.
- ``failed``: the run's session was started, and its agent stopped with an error before doing
  the work (a usage limit, a lost sign-in). The automation counts that run as started, so its
  own failure episode never fires. One push per run.
- ``finished``: a run's session filed a ``done`` report. Never a push; replaced by the next one.

**Fixed words and the workflow's name.** Nothing an agent wrote reaches a row: a ``done`` report
raises the row, its text stays in the report (`docs/invariants/hq-reports.md`).

**Bounded.** At most one row of each kind per workflow: ``paused`` is keyed by the failing run and
announced ``once``; a ``stopped`` row that is still on the bell stands for every later stop (no
second row, no second push) until a run finishes or the operator dismisses it; ``finished``
replaces the workflow's previous ``finished`` row.

**A dispatch tag, and no HQ line (#2801).** Each row carries a producer-minted tag,
``wf:<workflow id>:<what>:<run id>`` (`hq_dispatch.workflow_tag`), so a notify route that ticked
its kind forwards a copy: ``workflow trouble`` for paused, stopped and failed, ``workflow
finished`` for finished. Both kinds are off until ticked. The copy is the fixed label, the
workflow's guarded name and the link, never a reason or a report. Both classes are in
`hq_dispatch.NO_LINE_CLASSES`: nothing is handed to HQ's dispatches and no model is called. A
paused or stopped copy is marked resolved when its row is taken back; a failed or finished one
never is. The bell row and the push are what they were (`docs/invariants/notify-routes.md`).

Every function is best-effort and never raises: the run, the stop and the report are recorded in
their own stores first.
"""

from __future__ import annotations

import contextlib
import logging
import re

from .. import notifications, notify_source
from ..notify_text import Msg, msg

log = logging.getLogger(__name__)

PREFIX = "workflow:"


def key(wid: str, what: str, run_id: str) -> str:
    """A notice's action id: ``workflow:<workflow id>:<what>:<run id>``. Ids only, no text."""
    return f"{PREFIX}{wid}:{what}:{run_id}"


def _source(wf: dict) -> dict:
    return notify_source.named("workflow", wf["id"], wf["title"])


def _open(wid: str, what: str) -> list[str]:
    return notifications.actions_with_prefix(f"{PREFIX}{wid}:{what}:")


def _retract(wid: str, what: str) -> int:
    n = 0
    for action_id in _open(wid, what):
        n += notifications.dismiss_for_action(action_id)
    return n


def _add(
    wf: dict,
    what: str,
    run_id: str,
    title: str,
    reason: str | Msg,
    *,
    push: bool,
    once: bool = True,
    recorded=None,
    after=None,
    replaces: str = "",
) -> dict | None:
    from .. import hq_dispatch, notify_routes

    source = _source(wf)
    # The tag is in the push's in-flight fence while the row is written and pushed, so a notify
    # route joins it only after the push (push first), as for every tagged row.
    tag = hq_dispatch.workflow_tag(wf["id"], what, run_id)
    with hq_dispatch.flight([{"dispatch": tag}]):
        rec = notifications.add(
            # The name in the title is the guarded one: a name the text boundary would change is
            # left out of the title too, and the row still says what happened. ``title`` names
            # its message (#2614 L2): `notifications.workflows.<title>[Named]`.
            title=(
                msg(f"notifications.workflows.{title}Named", name=source["name"])
                if source["name"]
                else msg(f"notifications.workflows.{title}")
            ),
            project="",
            session_id="",
            engine="",
            reason=reason,
            action_id=key(wf["id"], what, run_id),
            once=once,
            recorded=recorded,
            after=after,
            dispatch_tag=tag,
            source=source,
            replaces=replaces,
            # Type and priority (#2745): a finished run informs; a pause or a stop is a problem.
            category="automation",
            priority="info" if what == "finished" else "problem",
        )
        if rec and push and notifications.list_subscriptions():
            with contextlib.suppress(Exception):
                notifications.fanout(rec)
    if rec:
        with contextlib.suppress(Exception):
            notify_routes.poke()
    return rec


def paused(wf: dict, run_id: str, failures: int) -> dict | None:
    """The automation paused itself after ``failures`` failed runs in a row."""
    try:
        if not run_id:
            return None
        return _add(
            wf,
            "paused",
            run_id,
            "paused",
            # "a failed run" for one (or fewer), "<n> failed runs" for more.
            msg("notifications.workflows.pausedReason", n=failures if failures > 1 else 1),
            push=True,
        )
    except Exception:  # noqa: BLE001
        log.warning("workflow %s: the paused notice failed", wf.get("id"), exc_info=True)
        return None


def recovered(wf: dict) -> int:
    """A run of the workflow succeeded: its paused notice is taken back."""
    try:
        return _retract(wf["id"], "paused")
    except Exception:  # noqa: BLE001
        log.warning("workflow %s: a notice was not taken back", wf.get("id"), exc_info=True)
        return 0


def stopped(wf: dict, run_id: str, detail: str) -> dict | None:
    """The duration sweep stopped this run (``detail``: the stop record's own words, "stopped
    after 30 minutes"). One notice stands for a streak of stops: while a stop notice of this
    workflow is on the bell, a later stop adds nothing and pushes nothing.

    **Raises when the bell can't be read or written**, unlike its siblings: the sweep settles the
    stop only after this returns (`install._announce_stops`), so a failure is tried again on the
    next pass.

    **Announced once per run, by the bell's own receipt mechanism** (`notifications.add`,
    ``once``): the row and its identity land in one write under the bell's lock, the stop
    record's ``notice_at`` is the durable receipt (``recorded``), and it is written from inside
    that same call (``after``). So a crash at any point, a replayed sweep and two passes at once
    all end with one notice."""
    from . import store

    if _open(wf["id"], "stopped"):
        return None
    return _add(
        wf,
        "stopped",
        run_id,
        "runStopped",
        _stopped_reason(detail),
        push=True,
        recorded=lambda: store.stop_noticed(run_id),
        after=lambda: store.mark_stop_noticed(run_id),
    )


#: The stop record's own words (`install`): "stopped after 45 minutes".
_STOPPED_AFTER_RE = re.compile(r"stopped after (\d+) minutes")


def _stopped_reason(detail: str) -> str | Msg:
    """A stopped run's reason: the stop record's words, then its time limit. A message when they
    are the record's fixed words (#2614 L2); anything else is shown as it was written."""
    if not detail:
        return msg("notifications.workflows.stoppedReason")
    m = _STOPPED_AFTER_RE.fullmatch(detail)
    if m is not None:
        return msg("notifications.workflows.stoppedAfterReason", minutes=m.group(1))
    words = detail[:1].upper() + detail[1:]
    return f"{words}, its time limit. The session and its files are kept."


def failed(wf: dict, run_id: str, *, recorded=None, after=None) -> dict | None:
    """The run's agent stopped with an error before finishing its task. Fixed words: what the
    agent said stays on the run and is shown on the workflow's page.

    **Raises when the bell can't be read or written**, like `stopped`: the close sweep keeps the
    session open and calls again until this returns. Announced ``once`` per run; ``recorded`` /
    ``after`` are the caller's durable receipt, written in the bell's own write."""
    if not run_id:
        return None
    return _add(
        wf,
        "failed",
        run_id,
        "runFailed",
        msg("notifications.workflows.runFailedReason"),
        push=True,
        recorded=recorded,
        after=after,
    )


def finished(wf: dict, run_id: str) -> dict | None:
    """A run's session reported it is done: one quiet row, replacing the workflow's previous
    finished row, and the end of a stop streak. Never a push.

    **The replacement is one write** (`notifications.add`, ``replaces``): the new row lands and
    the older finished rows of this workflow go in the same write under the bell's lock, and the
    same run reporting again is refused there too. So two runs reporting at once leave exactly
    one row, the later writer's, never none."""
    try:
        _retract(wf["id"], "stopped")
        return _add(
            wf,
            "finished",
            run_id,
            "finished",
            msg("notifications.workflows.finishedReason"),
            push=False,
            # Not `once`: a workflow can finish every hour, and the bell's bounded list of
            # things announced once is for notices that must never repeat. The row itself is
            # the record here; a row the operator dismissed may come back if the same run
            # reports again, quietly.
            once=False,
            replaces=f"{PREFIX}{wf['id']}:finished:",
        )
    except Exception:  # noqa: BLE001
        log.warning("workflow %s: the finished notice failed", wf.get("id"), exc_info=True)
        return None


def report_done(report: dict) -> dict | None:
    """A session filed a ``done`` report (`agent_reports._changed`). When that session is a run
    of a workflow that still exists, the run is finished. One probe of the launch records by the
    report's own keys, then one read of the workflows store; anything unknown raises nothing."""
    try:
        from .. import automations_store

        keys = [str(report.get(k) or "") for k in ("session_key", "phys_key")]
        origins = automations_store.origins_for(keys) or {}
        origin = next((origins[k] for k in keys if k in origins), None)
        if origin is None:
            return None
        wf = notify_source.workflow_of_automation(origin["automation_id"])
        if wf is None or wf["state"] != "ready":
            return None
        return finished(wf, str(origin["run_id"]))
    except Exception:  # noqa: BLE001
        log.debug("workflow notices: a done report was not turned into a notice", exc_info=True)
        return None
