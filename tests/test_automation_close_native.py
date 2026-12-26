# ruff: noqa: F811 — `host` / `project` are the shared native fixtures imported below
"""Close when done, promptly (#2466), through the REAL launch path: `automation_runner` →
`mission_structured.automation_start` → the structured facade → `native_runtime.create` over the
fake native worker (`host`), with the automation and native stores under `tmp_path`.

Pins what only real workers can show:
* a close-when-done run's worker idles out after `CLOSE_WHEN_DONE_IDLE_TIMEOUT`, not
  `WORKER_IDLE_TIMEOUT`, and the close sweep then archives the session for real;
* a generation launched after the brief ended (someone writing in) gets the operator's timeout;
* a request the unattended brief waits on is refused once it has waited
  `REQUEST_DECLINE_AFTER_S` (a stop, never an approval), and the session then closes.
"""

from __future__ import annotations

import asyncio
import json
import time

import pytest

from agent_sessions import (
    automation_runner,
    missions,
    native_runtime,
    native_state,
    notifications,
)
from agent_sessions import automations_store as store
from agent_sessions import structured_runtime as runtime
from agent_sessions.plugins import kinds
from agent_sessions.routes import automations as routes
from test_native_runtime import ENGINES, KINDS, frames, host, ident, project, settle  # noqa: F401

CLAUDE = ENGINES["claude"]
#: The operator's timeout here: long enough never to fire, and distinct from the short one.
LONG = 3600.0

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def env(host, tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_MISSIONS_DB", str(tmp_path / "m.db"))
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))
    monkeypatch.setitem(kinds.API_MISSION_READY, KINDS["claude"], True)
    monkeypatch.setattr(native_runtime, "WORKER_IDLE_TIMEOUT", LONG)
    missions.reset_schema_cache_for_test()
    automation_runner._TASKS.clear()
    automation_runner._FROM_QUEUE.clear()
    automation_runner._QUEUED.clear()
    yield
    missions.reset_schema_cache_for_test()


def _made(folder, text: str, *, close: bool = True) -> str:
    action = {
        "kind": "start_session",
        "engine": CLAUDE,
        "folder": str(folder),
        "message": {"text": text},
    }
    if close:
        action["close_when_done"] = True
    aid = routes._create({"name": "review", "trigger": {"kind": "manual"}, "action": action})["id"]
    pub = routes.public(store.get(aid))
    routes._enable(
        aid, {"revision": pub["revision"], "consent": True, "scope_digest": pub["scope_digest"]}
    )
    return aid


async def _started(folder, text: str, *, close: bool = True) -> tuple[dict, str]:
    aid = _made(folder, text, close=close)
    res = store.begin_run(aid, trigger="manual", slot=f"manual:{time.time_ns()}", fire_at=None)
    assert res["claimed"], res
    out = await automation_runner.execute(res["run"], registry=None)
    run = store.get_run(res["run"]["id"])
    assert run["outcome"] == "ok", out
    return run, run["session_key"]


def _config(worker: str) -> dict:
    return json.loads((native_state.root() / "workers" / worker / "config.json").read_text())


async def _exited(worker: str, within: float) -> bool:
    deadline = time.monotonic() + within
    while time.monotonic() < deadline:
        if native_state.read_lifecycle(worker).get("phase") == "exited":
            return True
        await asyncio.sleep(0.05)
    return False


def _steps(rid: str) -> list[str]:
    return [s["step"] for s in store.get_run(rid)["steps"]]


async def _brief(key: str, *, state=("completed", "failed", "interrupted")):
    snap = await runtime.snapshot(key)
    [turn] = [t for t in snap["turns"] if t.get("kind") != "agent"]
    return await settle(key, turn["turn_id"], state=state)


async def test_a_close_when_done_session_idles_out_quickly_and_is_archived(project, monkeypatch):
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 0.5)
    run, key = await _started(project, "review the change")
    snap, turn = await _brief(key)
    assert turn["state"] == "completed"
    worker = snap["native"]["worker"]
    assert _config(worker)["idle_timeout"] == 0.5
    native = key.split(":", 1)[1]
    assert native_state.read_session(native)["request"]["close_when_done"] is True
    assert await _exited(worker, 20), "the worker should idle out on the short timeout"
    assert await automation_runner.close_if_done(run) == "closed"
    assert "session_closed" in _steps(run["id"])
    with pytest.raises(runtime.StructuredError):
        await runtime.submit_turn(key, operation_id=ident(), text="still there?")


async def test_a_session_without_close_keeps_the_operators_timeout(project, monkeypatch):
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 0.5)
    _run, key = await _started(project, "review the change", close=False)
    snap, _turn = await _brief(key)
    worker = snap["native"]["worker"]
    assert _config(worker)["idle_timeout"] == LONG
    native = key.split(":", 1)[1]
    assert "close_when_done" not in native_state.read_session(native)["request"]
    assert not await _exited(worker, 1.5)
    await runtime.stop(key)


async def test_someone_writing_in_after_the_brief_gets_the_operators_timeout(project, monkeypatch):
    """A generation launched after the brief's turn ended is someone writing in: the close sweep
    leaves that session open, so its worker must not idle out on the short timeout."""
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 0.5)
    run, key = await _started(project, "review the change")
    snap, _turn = await _brief(key)
    first = snap["native"]["worker"]
    assert await _exited(first, 20)
    later = ident()
    await runtime.submit_turn(key, operation_id=later, text="one more thing")
    snap, turn = await settle(key, later)
    assert turn["reply"] == "echo:one more thing"
    assert snap["native"]["worker"] != first
    assert _config(snap["native"]["worker"])["idle_timeout"] == LONG
    assert await automation_runner.close_if_done(run) == "left_open"
    await runtime.stop(key)


async def test_an_unanswered_request_is_refused_after_ten_minutes_and_the_session_closes(
    project, monkeypatch
):
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 0.5)
    run, key = await _started(project, "APPROVE")
    snap = await runtime.snapshot(key)
    for _ in range(400):
        if snap["pending_requests"]:
            break
        await asyncio.sleep(0.05)
        snap = await runtime.snapshot(key)
    [request] = snap["pending_requests"]
    worker = snap["native"]["worker"]
    t0 = time.time()
    assert await automation_runner.close_if_done(run, now=t0) == "waiting"
    assert _steps(run["id"]).count("request_waiting") == 1
    # Not yet: the operator has the whole window, and a second look records nothing new.
    wait = automation_runner.REQUEST_DECLINE_AFTER_S
    assert await automation_runner.close_if_done(run, now=t0 + wait - 5) == "waiting"
    assert _steps(run["id"]).count("request_waiting") == 1
    assert "request_declined" not in _steps(run["id"])
    assert (await runtime.snapshot(key))["pending_requests"] == [request]
    # Past the window: refused AND the turn stopped, never approved.
    assert await automation_runner.close_if_done(run, now=t0 + wait + 5) == "waiting"
    assert "request_declined" in _steps(run["id"])
    _snap, turn = await _brief(key)  # the brief's turn has ENDED (how is the CLI's)
    assert turn["state"] in automation_runner._DONE_TURN
    decided = await runtime.decision_record(
        key, turn_id=request["turn_id"], request_id=request["request_id"]
    )
    assert [d["decision"] for d in decided] == ["cancel"]
    replies = [
        f["frame"]
        for f in frames(project)
        if isinstance(f.get("frame"), dict) and "result" in f["frame"]
    ]
    assert not any("allow" in json.dumps(r).lower() for r in replies)
    # ONE bell row for the run, naming the automation; nothing the agent wrote.
    rows = [
        n
        for n in notifications.listing()["notifications"]
        if n.get("action_id") == f"automation:{run['automation_id']}:{run['id']}:declined"
    ]
    assert [n["title"] for n in rows] == ["Automation declined a request: review"]
    # The brief is done; its worker idles out on the short timeout and the session closes.
    assert await _exited(worker, 20)
    assert await automation_runner.close_if_done(run, now=t0 + wait + 60) == "closed"


async def test_someone_writing_in_before_the_refusal_lands_is_never_overridden(
    project, monkeypatch
):
    """Hermes on #2466: the takeover is fenced at the DECISION, not only at the look. A message
    sent between the sweep's snapshot and its decision moves the journal revision; the worker
    refuses the decision, nothing is recorded, and the next look leaves the session open with the
    request still the operator's."""
    run, key = await _started(project, "APPROVE")
    snap = await runtime.snapshot(key)
    for _ in range(400):
        if snap["pending_requests"]:
            break
        await asyncio.sleep(0.05)
        snap = await runtime.snapshot(key)
    [request] = snap["pending_requests"]
    t0 = time.time()
    assert await automation_runner.close_if_done(run, now=t0) == "waiting"
    real = runtime.decide

    async def a_message_arrives_first(key, **kw):
        await runtime.submit_turn(key, operation_id=ident(), text="I'm here, hold on")
        return await real(key, **kw)

    monkeypatch.setattr(runtime, "decide", a_message_arrives_first)
    wait = automation_runner.REQUEST_DECLINE_AFTER_S
    assert await automation_runner.close_if_done(run, now=t0 + wait + 5) == "waiting"
    assert "request_declined" not in _steps(run["id"])
    assert (await runtime.snapshot(key))["pending_requests"] == [request]
    assert await automation_runner.close_if_done(run, now=t0 + wait + 35) == "left_open"
    assert (await runtime.snapshot(key))["pending_requests"] == [request]
    await runtime.stop(key)


async def test_a_refusal_whose_answer_was_lost_is_recorded_from_the_journal(project, monkeypatch):
    """The worker accepted the refusal and the sweep never heard back: the session's own decision
    record finishes it on a later look, once, and nothing is sent again."""
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 0.5)
    run, key = await _started(project, "APPROVE")
    snap = await runtime.snapshot(key)
    for _ in range(400):
        if snap["pending_requests"]:
            break
        await asyncio.sleep(0.05)
        snap = await runtime.snapshot(key)
    t0 = time.time()
    await automation_runner.close_if_done(run, now=t0)
    real, sent = runtime.decide, []

    async def accepted_then_lost(key, **kw):
        sent.append(await real(key, **kw))
        raise runtime.StructuredError(503, "the worker did not answer")

    monkeypatch.setattr(runtime, "decide", accepted_then_lost)
    wait = automation_runner.REQUEST_DECLINE_AFTER_S
    await automation_runner.close_if_done(run, now=t0 + wait + 5)
    assert len(sent) == 1 and "request_declined" not in _steps(run["id"])
    await _brief(key)  # the stopped turn ended: the request is gone
    await automation_runner.close_if_done(run, now=t0 + wait + 35)
    await automation_runner.close_if_done(run, now=t0 + wait + 65)
    assert len(sent) == 1
    assert _steps(run["id"]).count("request_declined") == 1
    await runtime.stop(key)


# ---- the ceiling (#2479): a live worker that takes the conditional stop --------------------------


async def test_the_real_worker_takes_the_close_only_when_nothing_came_first(project, monkeypatch):
    """The worker would never idle out here (LONG). Past the ceiling it is asked to stop, accepts,
    and the session is archived; its transcript stays."""
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", LONG)
    run, key = await _started(project, "review the change")
    snap, _turn = await _brief(key)
    worker = snap["native"]["worker"]
    assert await automation_runner.close_if_done(run) == "waiting"
    assert native_runtime._live_worker(key.split(":", 1)[1]) == worker
    quiet = native_runtime.quiet_since(*key.split(":", 1))
    assert quiet is not None and time.time() - quiet < 60
    late = quiet + automation_runner.CLOSE_CEILING_S
    assert await automation_runner.close_if_done(run, now=late - 0.5) == "waiting"
    assert await automation_runner.close_if_done(run, now=late) == "closed"
    assert _steps(run["id"])[-2:] == ["session_processes_stopped", "session_closed"]
    assert await _exited(worker, 5) or native_state.read_lifecycle(worker).get("phase") == "gone"
    with pytest.raises(runtime.StructuredError):
        await runtime.submit_turn(key, operation_id=ident(), text="still there?")


async def test_a_message_claimed_before_the_stop_wins_at_the_real_worker(project, monkeypatch):
    """It lands after the sweep's last look and before the worker's stop: the claim is for the
    revision the sweep saw, so the worker refuses, the message is answered and the session stays."""
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", LONG)
    run, key = await _started(project, "review the change")
    await _brief(key)
    real, turn, sent = native_runtime.stop_finished, ident(), []

    async def a_message_first(engine, native, **kw):
        sent.append(await runtime.submit_turn(key, operation_id=turn, text="one more thing"))
        return await real(engine, native, **kw)

    monkeypatch.setattr(native_runtime, "stop_finished", a_message_first)
    assert await automation_runner.close_if_done(run, now=time.time() + 10**6) == "waiting"
    assert sent and "session_processes_stopped" not in _steps(run["id"])
    _snap, done = await settle(key, turn, state=("completed",))
    assert done["reply"] == "echo:one more thing"
    monkeypatch.setattr(native_runtime, "stop_finished", real)
    assert await automation_runner.close_if_done(run, now=time.time() + 10**6) == "left_open"
    await runtime.stop(key)


@pytest.mark.parametrize("text", ["HANG", "BGTASK", "APPROVE"])
async def test_the_real_worker_refuses_while_the_agent_itself_is_at_work(
    project, monkeypatch, text
):
    """A running turn, a task the agent reports, a pending request: asked directly, it refuses."""
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", LONG)
    _run_, key = await _started(project, text)
    engine, native = key.split(":", 1)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        snap = await runtime.snapshot(key)
        if text == "HANG" and snap["state"] == "running":
            break
        if text == "BGTASK" and snap["native"]["background_active"]:
            break
        if text == "APPROVE" and snap["pending_requests"]:
            break
        await asyncio.sleep(0.05)
    said = await native_runtime.stop_finished(engine, native, expected_revision=snap["revision"])
    assert said == "refused"
    assert native_runtime._live_worker(native) is not None
    await runtime.stop(key)


async def test_an_older_workers_release_is_never_asked(project, monkeypatch):
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", LONG)
    _run_, key = await _started(project, "review the change")
    snap, _turn = await _brief(key)
    native_state.update_lifecycle(snap["native"]["worker"], stop_finished=None)
    engine, native = key.split(":", 1)
    said = await native_runtime.stop_finished(engine, native, expected_revision=snap["revision"])
    assert said == "unsupported"
    await runtime.stop(key)


async def test_a_stop_the_worker_took_whose_answer_was_lost_is_no_silence(project, monkeypatch):
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", LONG)
    run, key = await _started(project, "review the change")
    await _brief(key)
    real = native_runtime._call

    async def lost(gen, action, params, **kw):
        answer = await real(gen, action, params, **kw)
        if params.get("only_finished"):
            exc = native_runtime.NativeError(503, "the native worker did not answer")
            exc.transport = True
            raise exc
        return answer

    monkeypatch.setattr(native_runtime, "_call", lost)
    assert await automation_runner.close_if_done(run, now=time.time() + 10**6) == "closed"
    steps = _steps(run["id"])
    assert "session_processes_stopped" in steps and "session_close_unanswered" not in steps


async def test_a_successor_generation_is_never_stopped_for_what_the_old_one_was_seen_at(
    project, monkeypatch
):
    """The sweep saw one worker finished; it ended and a message started another."""
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 0.5)
    _run_, key = await _started(project, "review the change")
    snap, _turn = await _brief(key)
    old, engine, native = snap["native"]["worker"], *key.split(":", 1)
    assert await _exited(old, 20)
    turn = ident()
    await runtime.submit_turn(key, operation_id=turn, text="one more thing")
    await settle(key, turn)
    fresh = native_runtime._live_worker(native)
    assert fresh not in (None, old)
    said = await native_runtime.stop_finished(engine, native, expected_revision=snap["revision"])
    assert said == "refused" and native_runtime._live_worker(native) == fresh
    await runtime.stop(key)


async def test_a_request_closes_a_real_session_that_was_never_close_when_done(project, monkeypatch):
    """#2489: its worker keeps the operator's timeout, so it is live; asked for, quiet for 30 s, it
    takes the conditional stop and is archived."""
    run, key = await _started(project, "review the change", close=False)
    snap, _turn = await _brief(key)
    assert store.runs_to_close() == []
    with store._tx() as con:
        con.execute(
            "UPDATE automation_runs SET inputs=? WHERE id=?",
            (json.dumps({"delivered": {"number": "41"}}), run["id"]),
        )
    got = store.request_closes(
        run["id"], run["automation_id"], {"number": "41"}, unchanged=lambda _row: True
    )
    assert got == {"drift": False, "requested": 1, "left": 0}
    [asked] = store.runs_to_close()
    quiet = native_runtime.quiet_since(*key.split(":", 1))
    soon = quiet + automation_runner.CLOSE_AFTER_REQUEST_S
    assert await automation_runner.close_if_done(asked, now=soon - 0.5) == "waiting"
    assert await automation_runner.close_if_done(asked, now=soon) == "closed"
    assert native_runtime._live_worker(key.split(":", 1)[1]) != snap["native"]["worker"]
    assert store.runs_to_close() == []
