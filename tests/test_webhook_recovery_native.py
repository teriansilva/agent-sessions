# ruff: noqa: F811 — `host` / `project` are the shared native fixtures imported below
"""The same recovery cases over a REAL (fake-CLI) worker of every API client (#2481): the app dies
between every two steps of a webhook run, and the delivery reaches exactly one agent, once.

"Dies": an exception nothing catches, then a new owner process (the run's owner token is gone, the
in-process state cleared) and the scheduler's own ticks. Read `docs/invariants/webhook-recovery.md`.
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
    mission_structured,
    missions,
    native_runtime,
    native_state,
    webhook_actions,
    webhooks,
)
from agent_sessions import (
    automations_store as store,
)
from agent_sessions import templates as tstore
from agent_sessions.plugins import kinds
from agent_sessions.routes import automations as routes
from test_native_runtime import ENGINES, KINDS, host, project  # noqa: F401

pytestmark = pytest.mark.anyio


class Crash(BaseException):
    """The app process dies here: nothing may catch it."""


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(params=sorted(ENGINES))
def engine(request, monkeypatch):
    # A mission role is not every client's yet (#1903); what is proved here is the shared path.
    monkeypatch.setitem(kinds.API_MISSION_READY, KINDS[request.param], True)
    return ENGINES[request.param]


@pytest.fixture(autouse=True)
def env(host, tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_MISSIONS_DB", str(tmp_path / "m.db"))
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))
    monkeypatch.setenv("AGENT_SESSIONS_WEBHOOK_INBOX", str(tmp_path / "inbox"))
    missions.reset_schema_cache_for_test()
    for d in (automation_runner._TASKS, automation_runner._FROM_QUEUE, automation_runner._QUEUED):
        d.clear()
    yield
    missions.reset_schema_cache_for_test()


def _made(engine: str, folder) -> tuple[str, str]:
    wid = webhooks.create("ci")[0]["id"]
    t = tstore.create_template(
        {"name": "r", "body": "review {{head}}", "fields": [{"name": "head"}]}
    )
    cfg = {
        "name": "Review PRs",
        "trigger": {
            "kind": "webhook",
            "webhook_id": wid,
            "once_per": ["pull_request.number", "pull_request.head.sha"],
        },
        "action": {
            "kind": "start_session",
            "engine": engine,
            "folder": str(folder),
            "message": {
                "template_id": t["id"],
                "values": {},
                "from_delivery": {"head": {"path": "pull_request.head.sha", "type": "text"}},
            },
        },
    }
    aid = routes._create(cfg)["id"]
    pub = routes.public(store.get(aid))
    routes._enable(
        aid, {"revision": pub["revision"], "consent": True, "scope_digest": pub["scope_digest"]}
    )
    return aid, wid


async def _deliver(aid: str, wid: str) -> None:
    body = json.dumps({"pull_request": {"number": 41, "head": {"sha": "a" * 40}}}).encode()
    await webhook_actions.handle(aid, body, {}, registry=None, source=wid)
    await _quiet()


async def _quiet() -> None:
    while tasks := [t for t in automation_runner._TASKS if not t.done()]:
        await asyncio.wait(tasks, timeout=30)
    for _ in range(3):
        await asyncio.sleep(0)


class Clock:
    def __init__(self) -> None:
        self.t = time.time()

    async def tick(self, after: float) -> None:
        self.t += after
        sched = automation_loop.Scheduler(registry=None, clock=lambda: self.t, started_at=0.0)
        try:
            await sched.tick()
        finally:
            sched.release()
        await _quiet()


def _restart(monkeypatch) -> None:
    monkeypatch.setattr(store, "_OWNER", None)
    store.reset_schema_cache_for_test()
    with store._tx() as con:
        con.execute("UPDATE automation_runs SET owner='1:gone:x' WHERE state='dispatching'")
    for d in (automation_runner._TASKS, automation_runner._FROM_QUEUE, automation_runner._QUEUED):
        d.clear()
    automation_runner._UNSETTLED.clear()


def _turns() -> list[str]:
    """Every operator turn any session holds."""
    from agent_sessions import engines

    out = []
    for path in native_state.root().glob("*.json"):
        record = native_state.read_session(path.stem)
        prov = engines.get_any(record["session_key"].split(":", 1)[0])
        try:
            journal = native_runtime._journal(prov, path.stem)
        except native_runtime.NativeError:
            continue
        view = native_runtime.project(journal, record, None)
        out += [t["turn_id"] for t in view["turns"] if t.get("kind") != "agent"]
    return out


async def _stop_workers() -> None:
    from agent_sessions import structured_runtime

    for path in native_state.root().glob("*.json"):
        if native_runtime._live_worker(path.stem) is not None:
            await structured_runtime.stop(native_state.read_session(path.stem)["session_key"])


async def _wait_idle(aid: str) -> None:
    for _ in range(200):
        if _turns():
            return
        await asyncio.sleep(0.05)


async def test_an_undisturbed_run_reaches_one_agent_once(engine, project):
    aid, wid = _made(engine, project)
    await _deliver(aid, wid)
    clock = Clock()
    for _ in range(4):
        await clock.tick(1000)
    runs = store.list_runs(aid)["runs"]
    assert [r["outcome"] for r in runs] == ["ok"], runs
    assert len(_turns()) == 1
    await _stop_workers()


STEPS = ["admitted", "linking", "linked", "created", "briefed", "recording"]


@pytest.mark.parametrize("step", STEPS)
async def test_the_app_dies_at_every_step_and_the_event_reaches_one_agent_once(
    engine, project, monkeypatch, step
):
    aid, wid = _made(engine, project)
    with monkeypatch.context() as m:

        async def die_async(*_a, **_k):
            raise Crash

        def die(*_a, **_k):
            raise Crash

        if step == "admitted":  # the claim committed; nothing was started
            m.setattr(automation_runner, "spawn", lambda *_a, **_k: None)
        elif step == "linking":  # before the session key was recorded
            m.setattr(store, "link", die)
        elif step == "linked":  # recorded; nothing created
            m.setattr(mission_structured, "_create_and_brief", die_async)
        elif step == "created":  # the session and its worker exist; no brief
            m.setattr(mission_structured.runtime, "submit_turn", die_async)
        elif step == "briefed":  # the agent has the brief; the run does not know
            real = mission_structured.runtime.submit_turn

            async def submit(*a, **k):
                await real(*a, **k)
                raise Crash

            m.setattr(mission_structured.runtime, "submit_turn", submit)
        else:  # the run knows; its outcome was never recorded
            m.setattr(store, "finish_run", die)
        await _deliver(aid, wid)
        for t in list(automation_runner._TASKS):
            t.cancel()
    _restart(monkeypatch)
    clock = Clock()
    await clock.tick(1)
    if step == "created":
        # A worker with no turn may still be given one: nothing is tried again while it lives.
        await clock.tick(120)
        assert _turns() == []
        await _stop_workers()
    for _ in range(4):
        await clock.tick(120)
    await _wait_idle(aid)
    assert len(_turns()) == 1, store.list_runs(aid)["runs"]
    for _ in range(3):
        await clock.tick(2000)
    assert len(_turns()) == 1
    await _stop_workers()


@pytest.mark.parametrize("damage", ["corrupt", "truncated", "missing"])
async def test_a_journal_that_cannot_be_read_is_never_proof_that_nothing_happened(
    engine, project, monkeypatch, damage
):
    """Hermes on #2485: the agent got its brief, the app died before recording it, the journal was
    damaged and the worker is gone. That is unknown: told, never run again."""
    aid, wid = _made(engine, project)
    with monkeypatch.context() as m:
        m.setattr(store, "finish_run", lambda *_a, **_k: (_ for _ in ()).throw(Crash()))
        await _deliver(aid, wid)
    await _wait_idle(aid)
    assert len(_turns()) == 1
    await _stop_workers()
    from agent_sessions import engines

    prov = engines.get_any(engine)
    files = [p for p in native_runtime._journal_root(prov).rglob("*") if p.is_file()]
    (record,) = native_state.root().glob("*.json")
    journals = [p for p in files if record.stem in str(p)]
    assert journals
    for p in journals:
        if damage == "missing":
            p.unlink()
        else:
            raw = p.read_bytes()
            p.write_bytes(b"not a record\n" + raw if damage == "corrupt" else raw[:-20])
    _restart(monkeypatch)
    clock = Clock()
    for _ in range(4):
        await clock.tick(1000)
    assert len(store.list_runs(aid)["runs"]) == 1


@pytest.mark.parametrize("first", ["worked", "never ready"])
async def test_only_a_session_whose_one_worker_was_never_ready_is_proof_without_a_journal(
    engine, project, monkeypatch, first
):
    """Hermes on #2485: the first worker had the brief, its successor never became ready, and the
    journal is gone. The newest worker's record says nothing about the one before it."""
    aid, wid = _made(engine, project)
    with monkeypatch.context() as m:
        if first == "worked":
            m.setattr(store, "finish_run", lambda *_a, **_k: (_ for _ in ()).throw(Crash()))
        else:

            async def die(*_a, **_k):
                raise Crash

            m.setattr(mission_structured.runtime, "submit_turn", die)
        await _deliver(aid, wid)
    if first == "worked":
        await _wait_idle(aid)
    await _stop_workers()
    from agent_sessions import engines

    (path,) = native_state.root().glob("*.json")
    for p in native_runtime._journal_root(engines.get_any(engine)).rglob("*"):
        if p.is_file() and path.stem in str(p):
            p.unlink()
    record = native_state.read_session(path.stem)
    assert record["generations"] == 1
    if first == "worked":  # …and a successor that never became ready took its place
        successor = str(uuid.uuid4())
        native_state.update_lifecycle(successor, phase="exited", started_at=1.0)
        record |= {"current_worker": successor, "generations": 2}
    else:  # the one worker there ever was, never ready
        life = native_state.worker_dir(record["current_worker"]) / "lifecycle.json"
        doc = native_state.read(life)
        doc.pop("ready_at", None)
        native_state.write(life, doc)
    native_state.write_session(path.stem, record)
    _restart(monkeypatch)
    clock = Clock()
    for _ in range(4):
        await clock.tick(1000)
    runs = store.list_runs(aid)["runs"]
    assert len(runs) == (1 if first == "worked" else 2), runs
    await _stop_workers()


async def test_a_session_that_worked_and_was_then_removed_is_never_run_again(
    engine, project, monkeypatch
):
    aid, wid = _made(engine, project)
    with monkeypatch.context() as m:
        m.setattr(store, "finish_run", lambda *_a, **_k: (_ for _ in ()).throw(Crash()))
        await _deliver(aid, wid)
    await _wait_idle(aid)
    assert len(_turns()) == 1
    await _stop_workers()
    _restart(monkeypatch)
    assert store.recover_interrupted()
    for path in native_state.root().glob("*.json"):
        path.unlink()
    clock = Clock()  # looked at at once: a missing record proves nothing about what it did
    for _ in range(4):
        await clock.tick(1000)
    assert len(store.list_runs(aid)["runs"]) == 1


# ---- verdicts (#2481 PR B) -----------------------------------------------------------------------

DONE = {
    "when": [{"path": "review.type", "op": "is", "value": "approved"}],
    "same": ["pull_request.number", "pull_request.head.sha"],
}


async def _review(aid: str, wid: str, number: int = 41) -> None:
    body = json.dumps(
        {
            "review": {"type": "approved"},
            "pull_request": {"number": number, "head": {"sha": "a" * 40}},
        }
    ).encode()
    await webhook_actions.handle(aid, body, {}, registry=None, source=wid)


async def test_an_ended_session_without_a_verdict_runs_again_and_one_with_it_does_not(
    engine, project
):
    from agent_sessions import structured_runtime, webhook_channel

    webhook_channel.reset_for_tests()
    aid, wid = _made(engine, project)
    cfg = store.get(aid)["config"]
    when = [{"path": "review", "op": "missing"}]
    trigger = {**cfg["trigger"], "done_when": DONE, "when": when}
    store.mutate(aid, lambda _r: {"config": {**cfg, "trigger": trigger}})
    pub = routes.public(store.get(aid))
    routes._enable(
        aid, {"revision": pub["revision"], "consent": True, "scope_digest": pub["scope_digest"]}
    )
    await _review(aid, wid, number=7)  # the channel is proven
    clock = Clock()
    await clock.tick(1)
    await _deliver(aid, wid)
    await _wait_idle(aid)

    async def ended() -> bool:
        for r in store.list_runs(aid)["runs"]:
            if r["outcome"] != "ok":
                continue
            snap = await structured_runtime.snapshot(r["session_key"])
            if snap["state"] not in ("idle", "failed", "interrupted") or snap["active_turn"]:
                return False
        return True

    for _ in range(200):
        if await ended():
            break
        await asyncio.sleep(0.05)
    for _ in range(6):
        await clock.tick(60)
    for _ in range(200):
        if len(_turns()) == 2 and await ended():
            break
        await asyncio.sleep(0.05)
    assert len(_turns()) == 2, store.list_runs(aid)["runs"]
    await _review(aid, wid)
    for _ in range(10):
        await clock.tick(60)
    assert len(_turns()) == 2
    await _stop_workers()
