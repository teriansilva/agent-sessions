"""Close the session when it's done (#2405): an automation approved with ``close_when_done``
archives the session its run started once the brief has finished, and only then.

The session state (`structured_runtime.snapshot`) and the archive route's server-side entry
(`routes.sessions.archive_key`) are faked at the seams `automation_runner.close_if_done` calls;
the store, the run's step log and the scheduler sweep are real, under `tmp_path`.
"""

from __future__ import annotations

import asyncio
import json
import time
import uuid

import pytest

from agent_sessions import (
    automation_loop,
    automation_runner,
    native_runtime,
    structured_runtime,
)
from agent_sessions import automations as model
from agent_sessions import automations_store as store
from agent_sessions.routes import sessions as session_routes
from agent_sessions.workflows.store import sources_for as _REAL_SOURCES_FOR

KEY = "claude-api:11111111-2222-3333-4444-555555555555"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def _env(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path))

    class _M:
        runtime = "api"

    monkeypatch.setattr(automation_runner.engines, "manifest_of", lambda _e: _M())
    yield


@pytest.fixture
def world(monkeypatch):
    state = {
        "snap": {
            "state": "idle",
            "turns": [_turn("completed")],
            "pending_requests": [],
            "revision": 7,
        },
        "archived": [],
        "archive": (True, None),
        "live": None,
        "between": None,  # what happens between the look and the fence
    }

    async def snapshot(key):
        if state["snap"] is None:
            raise structured_runtime.StructuredError(404, "unknown session")
        return state["snap"]

    async def archive_key(key, *, precondition=None):
        if state["between"] is not None:
            state["between"](state)
        if precondition is not None and not await precondition():
            return False, "could not confirm the session stopped: the session changed"
        state["archived"].append(key)
        return state["archive"]

    monkeypatch.setattr(structured_runtime, "snapshot", snapshot)
    monkeypatch.setattr(session_routes, "archive_key", archive_key)
    monkeypatch.setattr(native_runtime, "_live_worker", lambda _sid: state["live"])
    return state


def _turn(state: str, kind: str = "operator") -> dict:
    return {"kind": kind, "turn_id": "t", "state": state}


def _run(close: bool = True, outcome: str = "ok", key: str | None = KEY) -> dict:
    """One stored run in the shape `begin_run` writes (the consented scope under
    ``consented_scope``), its outcome recorded. Written directly: what is under test is what
    happens after a run started its session."""
    rid = uuid.uuid4().hex
    consented = model.scope_of(_config(close), {})
    scope = {
        "config": _config(close),
        "pins": {},
        "consented_scope": consented,
        "consented_at": time.time(),
        "revision": 1,
    }
    with store._tx() as con:
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, state, outcome, scope, "
            "session_key, created_at) VALUES (?,?,?,?,?,?,?,?)",
            (rid, "a1", "webhook", "done", outcome, json.dumps(scope), key, time.time()),
        )
    return store.get_run(rid)


def _config(close: bool = True, bypass: bool = False) -> dict:
    return {
        "name": "review PRs",
        "trigger": model.validate_trigger({"kind": "manual"}),
        "action": model.validate_action(
            {
                "kind": "start_session",
                "engine": "claude-api",
                "folder": "/w",
                "message": {"text": "review"},
                "bypass": bypass,
                "close_when_done": close,
            }
        ),
        "policy": model.validate_policy({}),
    }


def _steps(rid: str) -> list[str]:
    return [s["step"] for s in store.get_run(rid)["steps"]]


@pytest.mark.anyio
async def test_a_finished_single_turn_session_is_archived_once(world):
    run = _run()
    assert [r["id"] for r in store.runs_to_close()] == [run["id"]]
    assert await automation_runner.close_if_done(run) == "closed"
    assert world["archived"] == [KEY]
    assert "session_closed" in _steps(run["id"])
    assert store.runs_to_close() == []  # settled: never looked at again


@pytest.mark.anyio
@pytest.mark.parametrize(
    "snap",
    [
        {"state": "running", "turns": [_turn("running")], "pending_requests": []},
        {
            "state": "awaiting_approval",
            "turns": [_turn("awaiting_approval")],
            "pending_requests": [{"request_id": "r"}],
        },
        {"state": "uncertain", "turns": [_turn("uncertain")], "pending_requests": []},
        {"state": "idle", "turns": [_turn("completed")], "pending_requests": [{"request_id": "r"}]},
    ],
)
async def test_a_session_still_working_is_left_alone(world, snap):
    world["snap"] = snap
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    assert world["archived"] == []
    assert [r["id"] for r in store.runs_to_close()] == [run["id"]]


@pytest.mark.anyio
async def test_the_agents_own_background_work_keeps_the_session_open(world):
    world["snap"] = {
        "state": "idle",
        "turns": [_turn("completed")],
        "pending_requests": [],
        "native": {"background_active": True},
    }
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    assert world["archived"] == []


@pytest.mark.anyio
async def test_a_session_someone_wrote_into_is_left_open_and_recorded(world):
    world["snap"] = {
        "state": "idle",
        "turns": [_turn("completed"), _turn("completed")],
        "pending_requests": [],
    }
    run = _run()
    assert await automation_runner.close_if_done(run) == "left_open"
    assert world["archived"] == []
    assert "session_left_open" in _steps(run["id"])
    assert store.runs_to_close() == []


@pytest.mark.anyio
async def test_the_agents_own_turns_do_not_count_as_someone_writing(world):
    world["snap"] = {
        "state": "idle",
        "turns": [_turn("completed"), _turn("completed", kind="agent")],
        "pending_requests": [],
        "revision": 9,
    }
    run = _run()
    assert await automation_runner.close_if_done(run) == "closed"


@pytest.mark.anyio
async def test_a_refused_archive_is_recorded_once_and_tried_again(world):
    world["archive"] = (False, "busy")
    run = _run()
    assert await automation_runner.close_if_done(run) == "refused"
    assert await automation_runner.close_if_done(run) == "refused"
    assert _steps(run["id"]).count("session_close_refused") == 1
    assert [r["id"] for r in store.runs_to_close()] == [run["id"]]
    world["archive"] = (True, None)
    assert await automation_runner.close_if_done(run) == "closed"


@pytest.mark.anyio
async def test_a_gone_session_settles_as_closed(world):
    world["snap"] = None
    run = _run()
    assert await automation_runner.close_if_done(run) == "closed"
    assert world["archived"] == []


def test_only_ok_runs_approved_with_close_and_recent_are_selected(world):
    keep = _run()
    _run(close=False)
    _run(outcome="failed")
    _run(key=None)
    assert [r["id"] for r in store.runs_to_close()] == [keep["id"]]
    later = time.time() + store.CLOSE_WINDOW_S + 60
    assert store.runs_to_close(now=later) == []


@pytest.mark.anyio
async def test_the_scheduler_tick_closes_finished_sessions(world, monkeypatch):
    run = _run()
    sched = automation_loop.Scheduler()
    monkeypatch.setattr(sched, "_own", lambda: _true())
    await sched.tick()
    assert world["archived"] == [KEY]
    assert "session_closed" in _steps(run["id"])


async def _true() -> bool:
    return True


@pytest.mark.parametrize("bypass", [False, True])
@pytest.mark.parametrize("close", [False, True])
def test_the_consent_lines_say_bypass_once_and_close_on_its_own_line(bypass, close):
    lines = model.describe(model.scope_of(_config(close, bypass), {}))
    on = [x for x in lines if x.startswith("Permission bypass: ON")]
    off = [x for x in lines if x == "Permission bypass: off"]
    assert (len(on), len(off)) == ((1, 0) if bypass else (0, 1))
    assert any("closed and archived" in x for x in lines) is close


def test_close_when_done_joins_the_scope_only_when_chosen():
    base = {
        "kind": "start_session",
        "engine": "e",
        "folder": "/w",
        "message": {"text": "hi"},
    }
    plain = model.validate_action(base)
    chosen = model.validate_action({**base, "close_when_done": True})
    assert "close_when_done" not in plain and chosen["close_when_done"] is True


@pytest.mark.anyio
async def test_a_live_worker_keeps_the_session_open_until_it_idles_out(world):
    world["live"] = "w1"
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    world["live"] = None
    assert await automation_runner.close_if_done(run) == "closed"


@pytest.mark.anyio
async def test_a_message_between_the_look_and_the_fence_is_never_stopped(world):
    """Hermes on #2407: a turn admitted after the observation moves the journal revision (and
    relaunches a worker); the conditional archive sees it under the fence and stops nothing."""

    def a_message_arrives(state):
        state["snap"] = {**state["snap"], "revision": 8, "state": "running"}
        state["live"] = "w2"

    world["between"] = a_message_arrives
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    assert world["archived"] == []
    assert "session_close_refused" not in _steps(run["id"])


@pytest.mark.anyio
async def test_background_work_starting_between_the_look_and_the_fence_is_never_stopped(world):
    def background_starts(state):
        state["live"] = "w2"

    world["between"] = background_starts
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    assert world["archived"] == []


# ---- a request the unattended brief waits on (#2466) ------------------------------------------


def _request(rid: str = "r1", choices=("approve", "reject", "cancel"), digest: str = "d1") -> dict:
    return {
        "request_id": rid,
        "turn_id": "t",
        "kind": "Bash",
        "payload_digest": digest,
        "choices": list(choices),
    }


@pytest.fixture
def asked(world, monkeypatch):
    """The brief is waiting on one request; `decide` and the bell are recorded, not real."""
    world["snap"] = {
        "state": "awaiting_approval",
        "turns": [_turn("awaiting_approval")],
        "pending_requests": [_request()],
        "revision": 7,
    }
    world["decided"] = []
    world["decide_error"] = None
    world["bell"] = []

    world["accepted_then_lost"] = False

    async def decide(key, **kw):
        if world["decide_error"] is not None:
            raise world["decide_error"]
        world["decided"].append((key, kw))
        if world["accepted_then_lost"]:
            # The worker accepted it; the answer never came back (a crash, a timeout).
            raise structured_runtime.StructuredError(503, "the worker did not answer")
        return {"session_key": key, "decision_id": kw["decision_id"]}

    async def decision_record(key, *, turn_id, request_id):
        return [
            {"decision_id": kw["decision_id"], "decision": kw["decision"], "handoff": "sent"}
            for _k, kw in world["decided"]
            if (kw["turn_id"], kw["request_id"]) == (turn_id, request_id)
        ]

    def announce(title, _reason, key, **kw):
        # As `notifications.add(once=True)`: a key announced once is never announced again.
        assert kw.get("once") is True
        if key not in world["announced"]:
            world["announced"].add(key)
            world["bell"].append(title)

    world["announced"] = set()
    monkeypatch.setattr(structured_runtime, "decide", decide)
    monkeypatch.setattr(structured_runtime, "decision_record", decision_record)
    monkeypatch.setattr(automation_runner, "_announce", announce)
    return world


WAIT = automation_runner.REQUEST_DECLINE_AFTER_S


@pytest.mark.anyio
async def test_a_request_is_never_refused_before_it_waited_the_whole_window(asked):
    run = _run()
    t0 = time.time()
    assert await automation_runner.close_if_done(run, now=t0) == "waiting"
    assert await automation_runner.close_if_done(run, now=t0 + WAIT - 1) == "waiting"
    assert asked["decided"] == [] and asked["archived"] == []
    assert _steps(run["id"]).count("request_waiting") == 1  # seen once, recorded once


@pytest.mark.anyio
async def test_a_request_left_unanswered_is_stopped_never_approved(asked):
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    assert await automation_runner.close_if_done(run, now=t0 + WAIT + 1) == "waiting"
    [(key, kw)] = asked["decided"]
    assert key == KEY
    assert (kw["decision"], kw["turn_id"], kw["request_id"]) == ("cancel", "t", "r1")
    assert kw["expected_digest"] == "d1"  # exactly the request that waited, never another
    assert kw["expected_revision"] == 7  # fenced on the conversation as the sweep saw it
    assert kw["user"] == automation_runner.binding(run)
    assert "grant" not in kw and "answers" not in kw
    assert "request_declined" in _steps(run["id"])
    assert asked["bell"] == ["Automation declined a request: automation"]


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("choices", "expected"),
    [
        (("approve", "reject"), "reject"),  # no stop offered: refuse the one request
        (("reject",), "reject"),
        (("answer", "reject", "cancel"), "cancel"),  # an agent question is skipped, not answered
        (("approve",), None),  # nothing this sweep may send: the request stays the operator's
        (("approve", "always", "answer"), None),
    ],
)
async def test_only_a_refusal_is_ever_sent(asked, choices, expected):
    asked["snap"]["pending_requests"] = [_request(choices=choices)]
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    await automation_runner.close_if_done(run, now=t0 + WAIT + 1)
    sent = [kw["decision"] for _k, kw in asked["decided"]]
    assert sent == ([expected] if expected else [])
    for decision in sent:
        assert structured_runtime.decision_effect(decision) in {"decline", "stop"}


@pytest.mark.anyio
async def test_a_request_in_a_session_someone_wrote_into_is_never_refused(asked):
    asked["snap"]["turns"] = [_turn("completed"), _turn("awaiting_approval")]
    run = _run()
    t0 = time.time()
    assert await automation_runner.close_if_done(run, now=t0) == "left_open"
    assert await automation_runner.close_if_done(run, now=t0 + WAIT + 1) == "left_open"
    assert asked["decided"] == []
    assert "request_waiting" not in _steps(run["id"])


@pytest.mark.anyio
async def test_another_request_under_the_same_id_starts_its_own_wait(asked):
    """Request ids repeat (#2059): the wait is the exact request's, digest included."""
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    asked["snap"]["pending_requests"] = [_request(digest="d2")]
    await automation_runner.close_if_done(run, now=t0 + WAIT + 1)
    assert asked["decided"] == []
    assert _steps(run["id"]).count("request_waiting") == 2


@pytest.mark.anyio
async def test_a_request_settled_first_records_nothing_and_is_looked_at_again(asked):
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    asked["decide_error"] = structured_runtime.StructuredError(409, "no longer pending")
    assert await automation_runner.close_if_done(run, now=t0 + WAIT + 1) == "waiting"
    assert "request_declined" not in _steps(run["id"]) and asked["bell"] == []
    asked["decide_error"] = None
    await automation_runner.close_if_done(run, now=t0 + WAIT + 31)
    first = asked["decided"][0][1]
    assert first["decision"] == "cancel"
    # The same request is the same decision: a retry replays its id, never a second effect.
    await automation_runner.close_if_done(run, now=t0 + WAIT + 61)
    second = asked["decided"][1][1]
    assert first["decision_id"] == second["decision_id"]


@pytest.mark.anyio
async def test_the_bell_says_so_once_per_run(asked):
    asked["snap"]["pending_requests"] = [_request(choices=("reject",))]
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    await automation_runner.close_if_done(run, now=t0 + WAIT + 1)
    asked["snap"]["pending_requests"] = [_request(rid="r2", choices=("reject",), digest="d2")]
    await automation_runner.close_if_done(run, now=t0 + WAIT + 2)
    await automation_runner.close_if_done(run, now=t0 + 2 * WAIT + 3)
    assert [kw["request_id"] for _k, kw in asked["decided"]] == ["r1", "r2"]
    assert _steps(run["id"]).count("request_declined") == 2
    assert len(asked["bell"]) == 1


@pytest.mark.anyio
async def test_nothing_is_refused_without_a_revision_to_fence_it_on(asked):
    asked["snap"].pop("revision")
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    await automation_runner.close_if_done(run, now=t0 + WAIT + 1)
    assert asked["decided"] == []


@pytest.mark.anyio
async def test_a_restart_halfway_keeps_the_original_deadline(asked):
    """The wait lives in the run's step log, not in memory: a sweep in a new process (nothing
    carried over) still counts from the first look."""
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    await automation_runner.close_if_done(store.get_run(run["id"]), now=t0 + WAIT / 2)
    await automation_runner.close_if_done(store.get_run(run["id"]), now=t0 + WAIT - 1)
    assert asked["decided"] == []
    await automation_runner.close_if_done(store.get_run(run["id"]), now=t0 + WAIT + 1)
    assert len(asked["decided"]) == 1


def _gone(asked):
    """The refused turn ended: no request is pending any more and the brief is done."""
    asked["snap"] = {
        "state": "interrupted",
        "turns": [_turn("interrupted")],
        "pending_requests": [],
        "revision": 9,
    }
    asked["live"] = "w1"  # its worker has not idled out yet: nothing is archived


@pytest.mark.anyio
async def test_a_refusal_accepted_but_unanswered_is_recorded_exactly_once(asked):
    """Hermes on #2466: a crash or a lost response after the worker accepted the decision leaves
    the intent without an outcome; the journal's record finishes it, once."""
    asked["accepted_then_lost"] = True
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    await automation_runner.close_if_done(run, now=t0 + WAIT + 1)
    assert "request_refusing" in _steps(run["id"])
    assert "request_declined" not in _steps(run["id"]) and asked["bell"] == []
    _gone(asked)
    for later in (31, 61, 91):
        assert await automation_runner.close_if_done(run, now=t0 + WAIT + later) == "waiting"
    assert _steps(run["id"]).count("request_declined") == 1
    assert asked["bell"] == ["Automation declined a request: automation"]
    assert len(asked["decided"]) == 1  # reconciled from the record, never sent again


@pytest.mark.anyio
async def test_a_refusal_that_never_landed_is_recorded_as_not_refused(asked):
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    asked["decide_error"] = structured_runtime.StructuredError(409, "no longer pending")
    await automation_runner.close_if_done(run, now=t0 + WAIT + 1)
    _gone(asked)  # the operator answered it meanwhile
    await automation_runner.close_if_done(run, now=t0 + WAIT + 31)
    await automation_runner.close_if_done(run, now=t0 + WAIT + 61)
    steps = _steps(run["id"])
    assert steps.count("request_not_refused") == 1 and "request_declined" not in steps
    assert asked["bell"] == []


@pytest.mark.anyio
async def test_a_retried_refusal_writes_one_intent(asked):
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    asked["decide_error"] = structured_runtime.StructuredError(409, "revision changed")
    await automation_runner.close_if_done(run, now=t0 + WAIT + 1)
    await automation_runner.close_if_done(run, now=t0 + WAIT + 31)
    asked["decide_error"] = None
    await automation_runner.close_if_done(run, now=t0 + WAIT + 61)
    steps = _steps(run["id"])
    assert steps.count("request_refusing") == 1 and steps.count("request_declined") == 1


# ---- the ceiling: what only the process floor sees (#2479) --------------------------------------


@pytest.fixture
def held(world, monkeypatch):
    """A finished brief whose live worker a stray process keeps busy; the session was last active
    at ``quiet``. ``stop``: what the worker answers the conditional stop."""
    world["live"] = "w1"
    world["quiet"] = 1000.0
    world["stop"] = "stopped"
    world["stops"] = []
    world["snap"]["native"] = {
        "worker": "w1",
        "background_active": False,
        "background_tasks": [
            {"task_id": "pid:41:9", "source": "process", "state": "running", "comm": "python"}
        ],
        "stop_inventory": {
            "processes": [{"comm": "python"}, {"comm": "forgejo-mcp"}],
            "more": 0,
            "scan": "ok",
        },
    }

    async def stop_finished(engine, native, *, expected_revision):
        world["stops"].append((f"{engine}:{native}", expected_revision))
        if callable(world["stop"]):
            return world["stop"]()
        return world["stop"]

    monkeypatch.setattr(native_runtime, "stop_finished", stop_finished)
    monkeypatch.setattr(native_runtime, "quiet_since", lambda _e, _n: world["quiet"])
    return world


CEILING = automation_runner.CLOSE_CEILING_S


@pytest.mark.anyio
async def test_a_stray_process_holds_a_finished_session_five_minutes_and_no_longer(held):
    run = _run()
    assert await automation_runner.close_if_done(run, now=1000 + CEILING - 1) == "waiting"
    assert await automation_runner.close_if_done(run, now=1000 + CEILING - 1) == "waiting"
    assert held["archived"] == held["stops"] == []
    assert await automation_runner.close_if_done(run, now=1000 + CEILING) == "closed"
    assert held["stops"] == [(KEY, 7)] and held["archived"] == [KEY]
    steps = {s["step"]: s["detail"] for s in store.get_run(run["id"])["steps"]}
    assert _steps(run["id"]).count("session_close_waiting") == 1
    assert steps["session_close_waiting"].startswith("forgejo-mcp, python still running")
    assert steps["session_processes_stopped"].startswith("forgejo-mcp, python (left running")


@pytest.mark.anyio
async def test_a_restart_neither_resets_nor_shortens_the_ceiling(held):
    """It is the journal's time, so nothing this process remembers decides it."""
    run = _run()
    assert await automation_runner.close_if_done(run, now=1000 + CEILING - 1) == "waiting"
    again = store.get_run(run["id"])  # a new process reads the run again
    assert await automation_runner.close_if_done(again, now=1000 + CEILING) == "closed"
    held["archived"].clear()
    held["quiet"] = 2000.0  # the agent did something since: the five minutes are counted from it
    other = _run()
    assert await automation_runner.close_if_done(other, now=2000 + CEILING - 1) == "waiting"


@pytest.mark.anyio
@pytest.mark.parametrize("turn", ["completed", "failed", "interrupted"])
async def test_however_the_brief_ended(held, turn):
    held["snap"]["turns"] = [_turn(turn)]
    held["snap"]["state"] = "idle" if turn == "completed" else turn
    assert await automation_runner.close_if_done(_run(), now=1000 + CEILING) == "closed"


@pytest.mark.anyio
@pytest.mark.parametrize(
    "native",
    [
        {"background_active": True},
        {"background_turn": "b"},
        {"wakeup": {"at": 1}},
        {"background_tasks": [{"source": "engine", "state": "running", "task_id": "t"}]},
        {"stop_inventory": {"overflow": True, "processes": []}},
    ],
)
async def test_work_the_agent_itself_reports_is_never_bounded(held, native):
    held["snap"]["native"] = {**held["snap"]["native"], **native}
    assert await automation_runner.close_if_done(_run(), now=10**9) == "waiting"
    assert held["stops"] == held["archived"] == []


@pytest.mark.anyio
async def test_a_session_someone_wrote_into_is_left_open_whatever_it_runs(held):
    held["snap"]["turns"] = [_turn("completed"), _turn("completed")]
    assert await automation_runner.close_if_done(_run(), now=10**9) == "left_open"
    assert held["stops"] == held["archived"] == []


@pytest.mark.anyio
@pytest.mark.parametrize("said", ["refused", "unsupported"])
async def test_a_worker_that_does_not_agree_is_never_stopped(held, said):
    """A message that got there first, or a worker from an older release."""
    held["stop"] = said
    run = _run()
    assert await automation_runner.close_if_done(run, now=10**9) == "waiting"
    assert held["archived"] == []
    assert "session_processes_stopped" not in _steps(run["id"])


@pytest.mark.anyio
async def test_a_message_between_the_look_and_the_ceilings_fence_wins(held):
    def a_message_arrives(state):
        state["snap"] = {**state["snap"], "revision": 8, "state": "running"}

    held["between"] = a_message_arrives
    assert await automation_runner.close_if_done(_run(), now=10**9) == "waiting"
    assert held["stops"] == held["archived"] == []


@pytest.mark.anyio
async def test_a_worker_that_does_not_answer_is_stopped_only_after_a_persisted_silence(held):
    held["stop"] = "unreachable"
    run, t = _run(), 1000 + CEILING
    assert await automation_runner.close_if_done(run, now=t) == "waiting"
    began = store.step_at(
        run["id"], "session_close_unanswered", "worker w1 did not answer at revision 7"
    )
    silence = automation_runner.CLOSE_UNANSWERED_S
    again = store.get_run(run["id"])  # a restart keeps it
    assert await automation_runner.close_if_done(again, now=began + silence - 1) == "waiting"
    assert held["archived"] == []
    assert await automation_runner.close_if_done(again, now=began + silence) == "closed"


@pytest.mark.anyio
async def test_a_worker_that_was_only_slow_is_never_stopped_for_its_silence(held):
    """An engine task or an own turn it had not flushed reaches the journal within the silence: the
    revision moves, and the wait starts again."""
    held["stop"] = "unreachable"
    run = _run()
    assert await automation_runner.close_if_done(run, now=10**9) == "waiting"
    held["snap"] = {**held["snap"], "revision": 8}
    assert await automation_runner.close_if_done(run, now=10**10) == "waiting"
    assert held["archived"] == []
    held["snap"] = {
        **held["snap"],
        "revision": 9,
        "native": {**held["snap"]["native"], "background_active": True},
    }
    assert await automation_runner.close_if_done(run, now=10**11) == "waiting"
    assert held["archived"] == []


@pytest.mark.anyio
async def test_activity_that_lands_during_the_unanswered_ask_wins(held):
    held["stop"] = "unreachable"
    run = _run()
    await automation_runner.close_if_done(run, now=10**9)

    def flushed():
        held["snap"] = {**held["snap"], "revision": 8}
        return "unreachable"

    held["stop"] = flushed
    assert await automation_runner.close_if_done(run, now=10**10) == "waiting"
    assert held["archived"] == []


@pytest.mark.anyio
async def test_a_crash_right_after_the_workers_stop_still_closes_and_names_what_ran(
    held, monkeypatch
):
    """Accepted by the worker, and gone before the step: what ran is in the step before it."""
    run, real = _run(), store.add_step

    def crash(rid, step, detail=""):
        if step == "session_processes_stopped":
            raise RuntimeError("the app went away")
        return real(rid, step, detail)

    monkeypatch.setattr(store, "add_step", crash)
    with pytest.raises(RuntimeError):
        await automation_runner.close_if_done(run, now=1000 + CEILING)
    assert held["archived"] == []
    monkeypatch.setattr(store, "add_step", real)
    held["live"], held["snap"] = None, {**held["snap"], "revision": 12}
    assert await automation_runner.close_if_done(run) == "closed"
    steps = {s["step"]: s["detail"] for s in store.get_run(run["id"])["steps"]}
    assert steps["session_close_waiting"].startswith("forgejo-mcp, python")


@pytest.mark.anyio
async def test_six_sessions_that_hang_hold_neither_the_tick_nor_each_other_for_long(
    world, monkeypatch
):
    sched = automation_loop.Scheduler()
    monkeypatch.setattr(automation_loop, "CLOSE_PASS_WAIT_S", 0.3)
    running, most, done = [0], [0], []
    runs = [_run() for _ in range(7)]

    async def slow(run, *, now=None):
        if run["id"] == runs[-1]["id"]:
            done.append(run["id"])
            return "closed"
        running[0] += 1
        most[0] = max(most[0], running[0])
        await asyncio.sleep(0.4)
        running[0] -= 1

    monkeypatch.setattr(automation_runner, "close_if_done", slow)
    began = time.monotonic()
    await sched._close_pass(time.time())
    assert time.monotonic() - began < 0.39 and not sched._closing.done()
    first = sched._closing
    await sched._close_pass(time.time())  # the next tick starts no second sweep
    assert sched._closing is first
    await first
    assert most[0] == automation_loop.CLOSE_PARALLEL and done == [runs[-1]["id"]]
    assert time.monotonic() - began < 1.6  # six of 0.4 s each, four at a time


@pytest.mark.anyio
async def test_a_restart_between_the_stop_and_the_archive_still_closes(held):
    """The worker took the stop, then the app went away before the archive."""
    run = _run()

    held["archive"] = (False, "could not confirm the session stopped")
    assert await automation_runner.close_if_done(run, now=1000 + CEILING) == "refused"
    assert "session_processes_stopped" in _steps(run["id"])
    held["live"], held["archive"] = None, (True, None)
    held["snap"] = {**held["snap"], "revision": 12}  # the stop's own records
    assert await automation_runner.close_if_done(store.get_run(run["id"])) == "closed"


@pytest.mark.anyio
async def test_a_brief_lost_with_its_worker_closes_after_the_ceiling(held):
    """Its worker died mid-turn: the turn reads uncertain, and nothing will ever settle it."""
    held["snap"]["turns"] = [_turn("uncertain")]
    held["snap"]["state"] = "uncertain"
    run = _run()
    assert await automation_runner.close_if_done(run, now=10**9) == "waiting"  # its worker lives
    held["live"] = None
    assert await automation_runner.close_if_done(run, now=1000 + CEILING - 1) == "waiting"
    assert await automation_runner.close_if_done(run, now=1000 + CEILING) == "closed"
    assert held["stops"] == []


@pytest.mark.anyio
async def test_an_unknown_scan_is_bounded_too_and_an_unreadable_journal_is_not(held):
    held["snap"]["native"]["stop_inventory"] = {"processes": [], "more": 0, "scan": "unknown"}
    run = _run()
    held["quiet"] = None
    assert await automation_runner.close_if_done(run, now=10**9) == "waiting"
    held["quiet"] = 1000.0
    assert await automation_runner.close_if_done(run, now=10**9) == "closed"
    detail = next(
        s["detail"] for s in store.get_run(run["id"])["steps"] if s["step"].endswith("_stopped")
    )
    assert detail.startswith("processes it can't list")


def test_the_consent_line_says_that_leftover_processes_are_stopped():
    lines = "\n".join(model.describe(model.scope_of(_config(True), {})))
    assert "any process it left running is stopped, after at most 5 min" in lines


# ---- what a page may say a run waits on (#2604): the steps above, read back --------------------


def _state(run: dict, monkeypatch, stopped: str = "") -> dict:
    """The Workflows page's own reader over this run, with the real steps and close queue."""
    from agent_sessions.workflows import install

    monkeypatch.setattr(
        install.store, "stop_details", lambda ids: {run["id"]: stopped} if stopped else {}
    )
    return install._run_states([run])[run["id"]]


@pytest.mark.anyio
async def test_an_answered_request_no_longer_waits_once_the_agent_is_back_at_work(
    asked, monkeypatch
):
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    assert _state(run, monkeypatch)["request"] == "asked"

    # The operator answered: nothing is pending, the turn runs on.
    asked["snap"] = {
        **asked["snap"],
        "state": "running",
        "pending_requests": [],
        "active_turn": "t",
    }
    asked["snap"]["turns"] = [_turn("running")]
    assert await automation_runner.close_if_done(run, now=t0 + 30) == "waiting"
    state = _state(run, monkeypatch)
    assert (state["open"], state["request"]) == (True, None)
    assert _steps(run["id"]).count("request_settled") == 1
    await automation_runner.close_if_done(run, now=t0 + 60)
    assert _steps(run["id"]).count("request_settled") == 1  # recorded once
    assert asked["decided"] == [] and asked["bell"] == []


@pytest.mark.anyio
async def test_a_new_request_after_a_refusal_waits_and_is_said_to_wait(asked, monkeypatch):
    """Reject-only: the refusal leaves the turn running, and its next request waits its own
    window. The earlier refusal must not hide it."""
    asked["snap"]["pending_requests"] = [_request(choices=("approve", "reject"))]
    run = _run()
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    await automation_runner.close_if_done(run, now=t0 + WAIT + 1)
    assert [kw["decision"] for _k, kw in asked["decided"]] == ["reject"]
    assert _state(run, monkeypatch)["request"] == "refused"

    asked["snap"]["pending_requests"] = [
        _request(rid="r2", choices=("approve", "reject"), digest="d2")
    ]
    await automation_runner.close_if_done(run, now=t0 + WAIT + 20)
    state = _state(run, monkeypatch)
    assert (state["open"], state["request"]) == (True, "asked")

    # Answered: what remains true of this run is that it was refused a request earlier.
    asked["snap"]["pending_requests"] = []
    asked["snap"]["active_turn"] = "t"
    await automation_runner.close_if_done(run, now=t0 + WAIT + 40)
    assert _state(run, monkeypatch)["request"] == "refused"


@pytest.mark.anyio
async def test_a_stopped_run_never_waits_on_a_request_even_while_its_session_is_listed_open(
    asked, monkeypatch
):
    """The duration sweep records the stop before the close sweep settles the session, so both
    are true at once for a while."""
    run = _run()
    await automation_runner.close_if_done(run, now=time.time())
    state = _state(run, monkeypatch, stopped="stopped after 30 minutes")
    assert state == {
        "open": True,
        "request": None,
        "request_at": None,
        "stopped": "stopped after 30 minutes",
        "failed": None,
    }


# ---- the brief's own turn failed (a usage limit, a lost sign-in) --------------------------------


SAID = "You've hit your weekly limit · resets Dec 17, 1am"


@pytest.fixture
def failed_brief(world, monkeypatch, tmp_path):
    """The brief's one turn failed; the run belongs to a workflow; the bell is the real store
    (in this test's own folder), and a write to it can be made to fail."""
    from agent_sessions import notifications

    monkeypatch.setenv("AGENT_SESSIONS_NOTIFICATIONS", str(tmp_path / "notifications.json"))
    world["snap"] = {
        "state": "failed",
        "turns": [{**_turn("failed"), "reply": SAID + "\n" + "x" * 400}],
        "pending_requests": [],
        "revision": 3,
    }
    from agent_sessions.workflows import store as wstore

    wf = {
        "id": "0835c3f40c686421",
        "title": "Keep a report up to date",
        "state": "installed",
        "automation_id": "a1",
    }
    world["wf_unreadable"] = 0

    def sources_for(wids, aids, *, timeout=1.0):
        if world["wf_unreadable"]:
            world["wf_unreadable"] -= 1
            return None  # its documented "can't be read in time"
        return [wf] if "a1" in aids else []

    monkeypatch.setattr(wstore, "sources_for", sources_for)
    world["bell_fails"] = 0
    world["pushes"] = 0
    real_add = notifications.add

    def add(**kw):
        if world["bell_fails"]:
            world["bell_fails"] -= 1
            raise OSError("the bell's file could not be written")
        return real_add(**kw)

    monkeypatch.setattr(notifications, "add", add)
    monkeypatch.setattr(notifications, "list_subscriptions", lambda *a, **k: [{"endpoint": "x"}])

    def fanout(rec, *a, **k):
        world["pushes"] += 1
        return {}

    monkeypatch.setattr(notifications, "fanout", fanout)
    world["rows"] = lambda: [
        r
        for r in notifications.listing()["notifications"]
        if str(r.get("action_id") or "").startswith(f"workflow:{wf['id']}:failed:")
    ]
    return world


@pytest.mark.anyio
async def test_a_brief_its_agent_failed_on_is_recorded_once_and_announced_once(
    failed_brief, monkeypatch
):
    from agent_sessions.workflows import install

    monkeypatch.setattr(install.store, "stop_details", lambda ids: {})

    run = _run()
    assert await automation_runner.close_if_done(run) == "closed"  # it is still closed when done
    await automation_runner.close_if_done(run)
    steps = [s for s in store.get_run(run["id"])["steps"] if s["step"] == "brief_failed"]
    assert len(steps) == 1
    # One bounded line of what its client said.
    assert steps[0]["detail"].startswith(SAID + " xxx") and len(steps[0]["detail"]) <= 240
    assert len(failed_brief["rows"]()) == 1 and failed_brief["pushes"] == 1
    assert _steps(run["id"]).count("brief_failed_noticed") == 1

    assert install._run_states([run])[run["id"]]["failed"] == steps[0]["detail"]


@pytest.mark.anyio
async def test_a_failed_notice_keeps_the_session_open_until_a_later_look_announces_it(
    failed_brief,
):
    """Review 9818: the close settles the run and no sweep looks at it again, so a notice that
    failed to land must hold the close back, not be lost behind it."""
    failed_brief["bell_fails"] = 2
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    assert await automation_runner.close_if_done(run) == "waiting"
    assert failed_brief["archived"] == [] and failed_brief["rows"]() == []
    assert [r["id"] for r in store.runs_to_close()] == [run["id"]]  # still looked at
    assert await automation_runner.close_if_done(run) == "closed"
    assert len(failed_brief["rows"]()) == 1 and failed_brief["pushes"] == 1
    assert _steps(run["id"]).count("brief_failed") == 1


@pytest.mark.anyio
async def test_a_restart_after_the_step_but_before_the_notice_announces_it_once(failed_brief):
    run = _run()
    # The previous process recorded the failure and stopped before the bell write.
    store.add_step(run["id"], "brief_failed", SAID)
    assert await automation_runner.close_if_done(run) == "closed"
    assert len(failed_brief["rows"]()) == 1 and failed_brief["pushes"] == 1
    # The bell row landed and its receipt did not (a crash between the two): the tombstone
    # answers, the receipt is repaired, and nothing is announced twice.
    with store._tx() as con:
        con.execute(
            "DELETE FROM automation_run_steps WHERE run_id=? AND step='brief_failed_noticed'",
            (run["id"],),
        )
    assert await automation_runner._note_failed_brief(run, {"reply": SAID}) is True
    assert len(failed_brief["rows"]()) == 1 and failed_brief["pushes"] == 1
    assert "brief_failed_noticed" in _steps(run["id"])


@pytest.mark.anyio
async def test_an_unreadable_receipt_inside_the_bell_write_keeps_the_session_open(
    failed_brief, monkeypatch
):
    """Review 9860: `notifications.add` returns normally, writing nothing, when the receipt it is
    handed can't be read. That is not an announcement; the run waits, and the next look announces
    it once."""
    real_has_step = store.has_step
    inner = {"fail": 1, "calls": 0}

    def has_step(rid, step):
        if step == "brief_failed_noticed":
            inner["calls"] += 1
            # The 2nd read of a look is the one inside the bell's lock (the 1st is the precheck).
            if inner["calls"] == 2 and inner["fail"]:
                inner["fail"] -= 1
                raise OSError("the automation store can't be read")
        return real_has_step(rid, step)

    monkeypatch.setattr(store, "has_step", has_step)
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    assert failed_brief["archived"] == [] and failed_brief["rows"]() == []
    assert [r["id"] for r in store.runs_to_close()] == [run["id"]]
    assert await automation_runner.close_if_done(run) == "closed"
    assert len(failed_brief["rows"]()) == 1 and failed_brief["pushes"] == 1
    assert _steps(run["id"]).count("brief_failed_noticed") == 1


@pytest.mark.anyio
async def test_a_lost_receipt_write_keeps_the_session_open_and_repairs_it_once(
    failed_brief, monkeypatch
):
    """The bell row lands and its receipt write fails: the run waits, and the next look repairs
    the receipt from the bell's tombstone without a second row or push."""
    real_add_step = store.add_step
    lost = {"n": 1}

    def add_step(rid, step, detail="", **kw):
        if step == "brief_failed_noticed" and lost["n"]:
            lost["n"] -= 1
            raise OSError("the receipt could not be written")
        return real_add_step(rid, step, detail, **kw)

    monkeypatch.setattr(store, "add_step", add_step)
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    assert len(failed_brief["rows"]()) == 1 and failed_brief["pushes"] == 1
    assert await automation_runner.close_if_done(run) == "closed"
    assert len(failed_brief["rows"]()) == 1 and failed_brief["pushes"] == 1
    assert _steps(run["id"]).count("brief_failed_noticed") == 1


@pytest.mark.anyio
async def test_a_failed_brief_of_a_plain_automation_is_recorded_and_closed(
    failed_brief, monkeypatch
):
    from agent_sessions.workflows import store as wstore

    # The real read: no workflow owns this automation (the store has never been written).
    monkeypatch.setattr(wstore, "sources_for", _REAL_SOURCES_FOR)
    run = _run()
    assert await automation_runner.close_if_done(run) == "closed"
    assert "brief_failed" in _steps(run["id"]) and failed_brief["rows"]() == []


@pytest.mark.anyio
async def test_an_unreadable_workflows_store_keeps_the_session_open_until_it_reads(failed_brief):
    """Review 9853: "can't read who owns it" is not "nobody owns it". Closing on it settled the run
    with no notice and no later look; the close waits instead, and the next readable look
    announces it once."""
    failed_brief["wf_unreadable"] = 1
    run = _run()
    assert await automation_runner.close_if_done(run) == "waiting"
    assert failed_brief["archived"] == [] and failed_brief["rows"]() == []
    assert "brief_failed_noticed" not in _steps(run["id"])
    assert [r["id"] for r in store.runs_to_close()] == [run["id"]]
    assert await automation_runner.close_if_done(run) == "closed"
    assert len(failed_brief["rows"]()) == 1 and failed_brief["pushes"] == 1
    assert _steps(run["id"]).count("brief_failed_noticed") == 1


def test_the_owner_read_is_unknown_only_when_the_store_cannot_be_read(tmp_path, monkeypatch):
    """The real `sources_for`: a missing store is an authoritative "none"; a file that is not a
    database is unknown, and the owner read raises rather than answering "none"."""
    monkeypatch.setenv("AGENT_SESSIONS_WORKFLOWS_DB", str(tmp_path / "workflows.db"))
    assert automation_runner._owning_workflow("a1") is None
    (tmp_path / "workflows.db").write_bytes(b"not a database" * 100)
    with pytest.raises(RuntimeError):
        automation_runner._owning_workflow("a1")


@pytest.mark.anyio
async def test_a_brief_that_completed_is_never_recorded_as_failed(world, monkeypatch):
    from agent_sessions.workflows import install

    run = _run()
    assert await automation_runner.close_if_done(run) == "closed"
    assert "brief_failed" not in _steps(run["id"])
    monkeypatch.setattr(install.store, "stop_details", lambda ids: {})
    assert install._run_states([run])[run["id"]]["failed"] is None
