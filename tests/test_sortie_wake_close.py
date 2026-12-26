"""Run a playbook, the second half (#2221 P3): a wake, and a routine close.

**A wake** is what an event does for an item whose run is going: it asks for one early supervisor
pass on that run's mission and starts nothing. An event the action's `wake_when` holds for is
wake-only: it never reaches the admission, whatever the trigger's conditions say.

**A routine close** is the one way a sortie's mission ends without the operator: only when its
run's own consent says so, the automation still stands under that consent, nothing waits for the
operator, every step is done and, in the closing transaction, every gate is met.
"""

# ruff: noqa: F811 — the fixtures are imported from the first half's tests
from __future__ import annotations

import asyncio
import contextlib
import sqlite3
import threading

import pytest

import sortie_fixture as fx
from agent_sessions import (
    automation_loop,
    mission_fence,
    mission_steps,
    mission_supervisor_loop,
    missions,
    webhook_actions,
    webhooks,
)
from agent_sessions import automations as model
from agent_sessions import automations_store as store
from agent_sessions import mission_sorties as sorties
from agent_sessions.routes import automations as routes
from test_playbook_review import setup  # noqa: F401 — the fixture
from test_run_playbook import (  # noqa: F401 — fixtures and builders
    MAPPED,
    _action,
    _config,
    _deliver,
    _event,
    _execute,
    _hooked,
    _key,
    _loop_on,
    _made,
    _manual_run,
    _runs,
    spawned,
    world,
)

REVIEWED = [{"path": "review.state", "op": "exists"}]


@pytest.fixture
def woken(monkeypatch):
    """The early passes asked for, and a clean rate limit."""
    out: list[str] = []
    monkeypatch.setattr(mission_supervisor_loop, "request_early_pass", lambda mid: out.append(mid))
    monkeypatch.setattr(sorties, "_woken", {})
    return out


def _going(aid: str, spawned: list, **event) -> str:
    """Deliver one launch event and run it: the mission of the run now going for its item."""
    before = len(spawned)
    _deliver(aid, _event(**event))
    assert len(spawned) == before + 1
    _execute(spawned[-1])
    return store.get_run(spawned[-1]["id"])["mission_id"]


# ---- a wake -------------------------------------------------------------------------------------


def test_an_event_for_an_item_whose_run_is_going_wakes_that_run_and_starts_none(
    world,
    spawned,
    woken,
):
    aid = _made(_hooked(world["pid"]))
    mid = _going(aid, spawned, sha="one")
    _deliver(aid, _event(sha="two"))
    assert woken == [mid]
    assert len(spawned) == 1 and missions.list_missions()["total"] == 1


def test_a_burst_of_events_is_one_wake_per_mission(world, spawned, woken):
    aid = _made(_hooked(world["pid"]))
    mid = _going(aid, spawned, sha="one")
    for sha in ("two", "three", "four"):
        _deliver(aid, _event(sha=sha))
    assert woken == [mid]
    # …and after the gap, the next one wakes again.
    assert sorties.wake(mid, now=10**9) is True
    assert woken == [mid, mid]


def test_a_wake_only_event_never_launches_whatever_the_trigger_says(
    world,
    spawned,
    woken,
):
    """`wake_when` is read BEFORE the trigger's conditions and before the admission: the event
    starts nothing for an item with no run, and nothing for an item it has never seen."""
    aid = _made(_hooked(world["pid"], wake_when=REVIEWED))
    _deliver(aid, _event(sha="one", review={"state": "approved"}))
    assert spawned == [] and woken == []
    assert store.ledger(aid) == [], "it opened no item and counted nothing"
    assert missions.list_missions()["total"] == 0
    [seen] = _runs(aid)
    assert seen["reason"] == webhook_actions.WAKE_NONE
    assert seen["outcome"] == "ignored" and seen["mission_id"] is None


def test_a_wake_only_event_wakes_the_run_going_for_its_item(world, spawned, woken):
    aid = _made(_hooked(world["pid"], wake_when=REVIEWED))
    mid = _going(aid, spawned, sha="one")
    # A NEW revision of the same item, as a wake-only event: woken, never a second run, and the
    # item's count is what it was.
    _deliver(aid, _event(sha="two", review={"state": "approved"}))
    assert woken == [mid]
    assert len(spawned) == 1
    [item] = store.ledger(aid)
    assert (item["state"], item["sorties"]) == ("open", 1)
    assert webhook_actions.WOKE in [r["reason"] for r in _runs(aid)]


def test_a_wake_only_event_is_not_claimed_so_the_item_can_still_run(
    world,
    spawned,
    woken,
):
    aid = _made(_hooked(world["pid"], wake_when=REVIEWED))
    _deliver(aid, _event(sha="one", review={"state": "approved"}))
    _deliver(aid, _event(sha="one"))
    assert len(spawned) == 1, "the same revision, as a launch event, still runs"


def test_a_wake_reaches_only_the_same_automation_and_the_same_item(
    world,
    spawned,
    woken,
):
    """An issue and a pull request with one number, another number, another forge, and a second
    automation on the same webhook never wake each other's missions."""
    wid = webhooks.create("forge")[0]["id"]
    other = "https://other.example/org/app"
    mapped = {**MAPPED, "repo": {**MAPPED["repo"], "choices": [fx.REPO_URL, other]}}
    first = _made(_hooked(world["pid"], wid, mapped, wake_when=REVIEWED))
    second = _made(_hooked(world["pid"], wid, mapped, wake_when=REVIEWED))
    mid = _going(first, spawned, sha="one")
    review = {"state": "approved"}
    # The second automation has no run for the item: the same delivery wakes nothing through it.
    _deliver(second, _event(sha="x", review=review))
    assert woken == []
    # Another number, and the same number on another forge: not this item.
    _deliver(first, _event(number=42, sha="x", review=review))
    _deliver(first, _event(sha="x", url=other, review=review))
    assert woken == []
    assert sorties.wake_item(first, _key().replace("pull_request", "issue")) == "none"
    _deliver(first, _event(sha="x", review=review))
    assert woken == [mid]


def test_a_wake_only_event_that_names_no_item_is_nothing_and_fails_no_run(
    world,
    spawned,
    woken,
):
    aid = _made(_hooked(world["pid"], wake_when=REVIEWED))
    _deliver(aid, _event(url="https://elsewhere.example/a/b", review={"state": "approved"}))
    assert spawned == [] and woken == []
    assert store.get(aid)["consecutive_failures"] == 0
    assert all(r["outcome"] == "ignored" for r in _runs(aid))


def test_a_closed_item_is_not_woken(world, spawned, woken):
    aid = _made(_hooked(world["pid"], wake_when=REVIEWED))
    _going(aid, spawned, sha="one")
    store.conclude(spawned[0]["id"], "ok", "mission done")
    _deliver(aid, _event(sha="two", review={"state": "approved"}))
    assert woken == [] and len(spawned) == 1


def test_wake_when_is_in_the_consent_and_changing_it_asks_again(world):
    with pytest.raises(model.AutomationError, match="wake_when goes with an item"):
        model.validate_action(_action(world["pid"], wake_when=REVIEWED))
    with pytest.raises(model.AutomationError, match="wake_when"):
        model.validate_action(
            _hooked(world["pid"], wake_when=[{"path": "x", "op": "runs"}])["action"]
        )
    cfg = _hooked(world["pid"], wake_when=REVIEWED)
    aid = _made(cfg)
    pub = routes.public(store.get(aid))
    said = [line for line in pub["scope_lines"] if "only wakes" in line]
    assert len(said) == 1 and "never starts one" in said[0] and "review.state" in said[0]
    row = store.get(aid)
    action = {
        **row["config"]["action"],
        "inputs": {
            **row["config"]["action"]["inputs"],
            "wake_when": [{"path": "comment.id", "op": "exists"}],
        },
    }
    with pytest.raises(model.AutomationError) as e:
        routes._patch(aid, {"revision": row["revision"], "action": action})
    assert any("which events only wake a run" in w for w in e.value.extra["widened"])


# ---- a routine close ----------------------------------------------------------------------------


def _in_review(mid: str) -> None:
    """Put a planned sortie's mission in review, as a supervisor pass that found it finished
    would (`propose_completion`); the gates themselves are the closing transaction's to read."""
    con = sqlite3.connect(missions._db_path())
    con.execute("UPDATE missions SET state='review' WHERE id=?", (mid,))
    con.commit()
    con.close()


@pytest.fixture
def finished(monkeypatch):
    """Every read a routine close makes says "finished"; a test turns one back to see it hold."""
    state = {"gates": True, "needs": False, "steps": "done", "judged": False, "waived": False}
    row = missions._objective_row

    def objective(r, project=None):
        # The demo procedure's gates are judged ones; here they are checks unless a test says so.
        o = row(r, project)
        if not o.get("gate"):
            return o
        probe = "supervisor_judged" if state["judged"] else "ci_green"
        return {**o, "probe": probe, "state": "waived" if state["waived"] else "met"}

    monkeypatch.setattr(missions, "_objective_row", objective)
    monkeypatch.setattr(missions, "gates_settled", lambda rows: state["gates"])
    monkeypatch.setattr(
        missions,
        "derive_needs_you",
        lambda mids, **_: {m: {"needs_you": state["needs"], "why": []} for m in mids},
    )
    real = mission_steps.view_sync

    def view(mid):
        v = real(mid)
        return {**v, "steps": [{**s, "derived": state["steps"]} for s in v["steps"]]}

    monkeypatch.setattr(mission_steps, "view_sync", view)
    return state


def _sortie(world, **inputs) -> tuple[str, dict]:
    aid = _made(_config(_action(world["pid"], **inputs)))
    run = store.get_run(_execute(_manual_run(aid))["run"]["id"])
    assert run["outcome"] == "started"
    _in_review(run["mission_id"])
    return aid, run


def test_the_default_is_the_operators_close_and_routine_is_said_in_the_consent(world):
    plain = model.validate_action(_action(world["pid"]))
    assert "close" not in plain["inputs"]
    explicit = model.validate_action(_action(world["pid"], close="operator"))
    assert "close" not in explicit["inputs"], "the default is stored as absent"
    with pytest.raises(model.AutomationError, match="close must be one of"):
        model.validate_action(_action(world["pid"], close="always"))
    aid = _made(_config(_action(world["pid"])))
    lines = routes.public(store.get(aid))["scope_lines"]
    assert "A finished mission waits in review; you close it" in lines
    assert not [line for line in lines if "ROUTINE CLOSE" in line]
    row = store.get(aid)
    action = {
        **row["config"]["action"],
        "inputs": {**row["config"]["action"]["inputs"], "close": "routine"},
    }
    with pytest.raises(model.AutomationError) as e:
        routes._patch(aid, {"revision": row["revision"], "action": action})
    assert any("who closes each mission" in w for w in e.value.extra["widened"])
    routine = _made(_config(_action(world["pid"], close="routine")))
    said = [x for x in routes.public(store.get(routine))["scope_lines"] if "ROUTINE CLOSE" in x]
    assert len(said) == 1 and "without asking you" in said[0]


def test_a_mission_closes_itself_only_under_its_runs_routine_close_consent(
    world,
    finished,
):
    _aid, plain = _sortie(world)
    assert sorties.routine_close(plain) == (False, "its consent has no routine close")
    assert missions.get_mission(plain["mission_id"])["state"] == "review"
    _aid, run = _sortie(world, close="routine")
    assert sorties.routine_close(run) == (True, "")
    m = missions.get_mission(run["mission_id"])
    assert (m["state"], m["outcome"]) == ("done", "done")
    assert missions.ROUTINE_CLOSE_DETAIL in [e.get("text") for e in m["events"]]


def test_a_forged_run_row_closes_nothing(world, finished):
    """The run's stored config is not the authority: the scope the operator consented to is."""
    _aid, run = _sortie(world)
    forged = {
        **run,
        "scope": {
            **run["scope"],
            "config": {
                **run["scope"]["config"],
                "action": {
                    **run["scope"]["config"]["action"],
                    "inputs": {**run["scope"]["config"]["action"]["inputs"], "close": "routine"},
                },
            },
        },
    }
    closed, why = sorties.routine_close(forged)
    assert not closed and "no routine close" in why
    assert missions.get_mission(run["mission_id"])["state"] == "review"


@pytest.mark.parametrize(
    ("turn", "why"),
    [
        ("gates", "not every gate is met"),
        ("needs", "waiting for you"),
        ("steps", "not every step"),
    ],
)
def test_an_unfinished_mission_stays_in_review(world, finished, turn, why):
    _aid, run = _sortie(world, close="routine")
    finished[turn] = {"gates": False, "needs": True, "steps": "waiting"}[turn]
    closed, said = sorties.routine_close(run)
    assert not closed and why in said
    assert missions.get_mission(run["mission_id"])["state"] == "review"


def test_the_real_gates_refuse_a_mission_that_has_met_nothing(world):
    """No stand-in for the gates: a sortie that was only planned has met none."""
    _aid, run = _sortie(world, close="routine")
    with pytest.raises(missions.MissionError) as e:
        missions.close_routine(run["mission_id"])
    assert e.value.status == 409 and "not every gate is met" in str(e.value)
    assert missions.get_mission(run["mission_id"])["state"] == "review"


def test_a_gate_a_judge_settled_is_never_closed_routinely(world, finished):
    """A judged gate can at most propose review; closing such a mission stays the operator's."""
    _aid, run = _sortie(world, close="routine")
    finished["judged"] = True
    closed, why = sorties.routine_close(run)
    assert not closed and "judge's reading" in why
    assert missions.get_mission(run["mission_id"])["state"] == "review"
    # …and the same gate, waived by the operator, no longer holds it.
    finished["waived"] = True
    assert sorties.routine_close(run) == (True, "")


@pytest.mark.parametrize("how", ["disable", "pause", "edit", "delete", "another run"])
def test_a_routine_close_needs_the_automation_to_stand_under_that_consent(
    world,
    finished,
    how,
):
    aid, run = _sortie(world, close="routine")
    row = store.get(aid)
    if how == "disable":
        routes._simple(aid, "disable")
    elif how == "pause":
        routes._simple(aid, "pause")
    elif how == "edit":
        routes._patch(
            aid,
            {
                "revision": row["revision"],
                "policy": {**row["config"]["policy"], "max_runs_per_day": 1},
            },
        )
    elif how == "delete":
        store.conclude(run["id"], "review", "mission is waiting for your review")
        routes._delete(aid, store.get(aid)["revision"])
    else:
        _other_aid, other = _sortie(world, close="routine")
        run = {**run, "id": other["id"]}  # another run's id on this mission
    closed, _why = sorties.routine_close(run)
    assert not closed
    assert missions.get_mission(run["mission_id"])["state"] == "review"


def _withdraw(aid: str, run: dict, how: str) -> None:
    row = store.get(aid)
    if how in ("disable", "pause"):
        routes._simple(aid, how)
    elif how == "edit":
        routes._patch(
            aid,
            {
                "revision": row["revision"],
                "policy": {**row["config"]["policy"], "max_runs_per_day": 1},
            },
        )
    else:
        store.conclude(run["id"], "review", "mission is waiting for your review")
        routes._delete(aid, store.get(aid)["revision"])


@pytest.mark.parametrize("how", ["disable", "pause", "edit", "delete"])
def test_a_withdrawal_that_lands_while_the_close_reads_is_never_followed_by_the_close(
    world,
    finished,
    monkeypatch,
    how,
):
    """The close reads the automation, then the mission's needs and its steps. A withdrawal that
    commits after the first read and before the write must still win (review 9814): the
    authority is read again at the write, under the store's lock."""
    aid, run = _sortie(world, close="routine")
    read = mission_steps.view_sync
    landed = []

    def view(mid):
        if not landed:  # after the first authority read, before the close's write
            _withdraw(aid, run, how)
            landed.append(how)
        return read(mid)

    monkeypatch.setattr(mission_steps, "view_sync", view)
    closed, why = asyncio.run(
        mission_fence.fenced_write(run["mission_id"], lambda: sorties.routine_close(run))
    )
    assert landed == [how], "the withdrawal really landed inside the close"
    assert not closed and why
    assert missions.get_mission(run["mission_id"])["state"] == "review"
    # The control: with nothing withdrawn, the same path closes.
    _aid, other = _sortie(world, close="routine")
    assert asyncio.run(
        mission_fence.fenced_write(other["mission_id"], lambda: sorties.routine_close(other))
    ) == (True, "")
    assert missions.get_mission(other["mission_id"])["state"] == "done"


def test_a_pause_cannot_commit_between_the_last_authority_read_and_the_close(
    world,
    finished,
    monkeypatch,
):
    """Between the read under the lock and the mission's write nothing can withdraw: a pause
    asked for at that very moment waits, and commits only once the mission is closed."""
    aid, run = _sortie(world, close="routine")
    close = missions.close_routine
    seen = {}

    def slow(mid, **kw):
        t = threading.Thread(target=lambda: seen.setdefault("row", routes._simple(aid, "pause")))
        t.start()
        t.join(0.6)
        seen["waited"] = t.is_alive()
        seen["paused_meanwhile"] = bool(store.get(aid)["paused"])
        seen["thread"] = t
        return close(mid, **kw)

    monkeypatch.setattr(missions, "close_routine", slow)
    assert sorties.routine_close(run) == (True, "")
    seen["thread"].join(10)
    assert seen["waited"] and not seen["paused_meanwhile"], "the pause waited for the close"
    assert not seen["thread"].is_alive() and store.get(aid)["paused"], "and then it committed"
    assert missions.get_mission(run["mission_id"])["state"] == "done"


def test_a_store_that_cannot_be_held_closes_nothing(world, finished, monkeypatch):
    aid, run = _sortie(world, close="routine")

    @contextlib.contextmanager
    def busy(_aid):
        raise sqlite3.OperationalError("database is locked")
        yield

    monkeypatch.setattr(store, "standing", busy)
    assert sorties.routine_close(run) == (False, "its automation could not be read")
    assert missions.get_mission(run["mission_id"])["state"] == "review"


def test_the_follower_closes_the_mission_the_run_and_the_item_together(
    world,
    spawned,
    finished,
):
    aid = _made(_hooked(world["pid"], close="routine"))
    _deliver(aid, _event(sha="one"))
    _execute(spawned[0])
    rid = spawned[0]["id"]
    mid = store.get_run(rid)["mission_id"]
    loop = automation_loop.Scheduler()
    asyncio.run(loop._sync_missions())
    assert store.get_run(rid)["outcome"] == "started", "a planned mission is left alone"
    _in_review(mid)
    finished["needs"] = True
    asyncio.run(loop._sync_missions())
    assert store.get_run(rid)["outcome"] == "review"
    assert missions.get_mission(mid)["state"] == "review"
    assert store.ledger(aid)[0]["state"] == "open"
    finished["needs"] = False
    asyncio.run(loop._sync_missions())
    run = store.get_run(rid)
    assert (run["outcome"], run["reason"]) == ("ok", automation_loop.ROUTINE_CLOSED)
    assert missions.get_mission(mid)["state"] == "done"
    assert store.ledger(aid)[0]["state"] == "closed"


def test_the_follower_leaves_a_mission_without_the_consent_to_the_operator(
    world,
    spawned,
    finished,
):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event(sha="one"))
    _execute(spawned[0])
    rid = spawned[0]["id"]
    mid = store.get_run(rid)["mission_id"]
    _in_review(mid)
    loop = automation_loop.Scheduler()
    asyncio.run(loop._sync_missions())
    asyncio.run(loop._sync_missions())
    assert store.get_run(rid)["outcome"] == "review"
    assert missions.get_mission(mid)["state"] == "review"
