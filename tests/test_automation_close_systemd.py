"""A finished close-when-done run always closes (#2479), against REAL systemd units: a stray process
its agent left behind and never reports, the specialist slot its session holds, a worker that stops
answering, and a worker that ended by itself.

Needs a systemd user manager (skipped in CI containers, like `test_native_liveness_systemd.py`).
Every process here is the test's own.
"""

from __future__ import annotations

import asyncio
import os
import signal
import time

import pytest

import test_native_liveness_systemd as live
from agent_sessions import (
    automation_runner,
    missions,
    native_runtime,
    native_state,
    specialist_capacity,
)
from agent_sessions import automations_store as store
from agent_sessions import specialists_store as sstore
from agent_sessions import structured_runtime as runtime
from agent_sessions.plugins import kinds
from agent_sessions.routes import automations as routes
from test_native_liveness_systemd import anyio_backend, pytestmark  # noqa: F401
from test_native_runtime import project  # noqa: F401

CLAUDE = live.ENGINES["claude"]


@pytest.fixture
def engine(tmp_home, tmp_path, monkeypatch):  # noqa: F811
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_MISSIONS_DB", str(tmp_path / "m.db"))
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))
    monkeypatch.setitem(kinds.API_MISSION_READY, "claude-stream-json", True)
    monkeypatch.setattr(sstore, "canonical_key", lambda raw: raw)
    monkeypatch.setattr(sstore, "STARTING_GRACE_S", 0.0)
    missions.reset_schema_cache_for_test()
    yield live._real("claude", "claude-stream-json", tmp_path, monkeypatch)
    missions.reset_schema_cache_for_test()


async def _started(engine, folder) -> tuple[dict, str]:
    spec = sstore.create(
        {
            "title": "Reviewer",
            "summary": "",
            "skills": [],
            "engine": engine,
            "model": "default",
            "effort": None,
            "capacity": 1,
        }
    )
    action = {
        "kind": "start_session",
        "engine": engine,
        "folder": str(folder),
        "message": {"text": "review the change"},
        "close_when_done": True,
        "specialist": {"specialist_id": spec["id"], "version": 1},
    }
    aid = routes._create({"name": "review", "trigger": {"kind": "manual"}, "action": action})["id"]
    pub = routes.public(store.get(aid))
    routes._enable(
        aid, {"revision": pub["revision"], "consent": True, "scope_digest": pub["scope_digest"]}
    )
    res = store.begin_run(aid, trigger="manual", slot=f"manual:{time.time_ns()}", fire_at=None)
    out = await automation_runner.execute(res["run"], registry=None)
    run = store.get_run(res["run"]["id"])
    assert run["outcome"] == "ok", out
    snap = await runtime.snapshot(run["session_key"])
    await live.settle(run["session_key"], snap["turns"][0]["turn_id"])
    return run, run["session_key"]


def _slots() -> list[dict]:
    return [r for r in sstore.active() if r["state"] != "released"]


async def _close(run) -> dict:
    """The sweep's own looks, at ten a second, until the session is closed."""
    began, out = time.time(), {}
    while time.time() - began < 60:
        out["said"] = await automation_runner.close_if_done(run)
        if not _slots() and "slot" not in out:
            out["slot"] = time.time() - began
        if out["said"] == "closed":
            out["closed"] = time.time() - began
            return out
        await asyncio.sleep(0.1)
    return out


@pytest.mark.anyio
async def test_a_stray_process_never_keeps_a_finished_session_or_its_slot(
    engine,
    project,  # noqa: F811
    monkeypatch,
):
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 1.0)
    (project / "leave-stray").write_text("")
    run, key = await _started(engine, project)
    stray = int((project / "stray-pid").read_text())
    monkeypatch.setattr(automation_runner, "CLOSE_CEILING_S", 4.0)
    assert len(_slots()) == 1
    assert await automation_runner.close_if_done(run) == "waiting"
    out = await _close(run)
    print("CLOSE stray", out)
    assert out["said"] == "closed", (await live._native(key))["stop_inventory"]
    assert out["closed"] >= 2.5  # held until the ceiling, and no longer
    assert not live._alive(stray) and _slots() == []
    steps = {s["step"]: s["detail"] for s in store.get_run(run["id"])["steps"]}
    assert steps["session_processes_stopped"].startswith("sleep (left running")
    with pytest.raises(runtime.StructuredError):
        await runtime.submit_turn(key, operation_id=live.ident(), text="still there?")


@pytest.mark.anyio
async def test_a_worker_that_stops_answering_is_closed_too(
    engine,
    project,  # noqa: F811
    monkeypatch,
):
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 600.0)
    monkeypatch.setattr(native_runtime, "STOP_CHECK_TIMEOUT", 2.0)
    monkeypatch.setattr(native_runtime, "STOP_FINISHED_TIMEOUT", 1.0)
    monkeypatch.setattr(automation_runner, "CLOSE_UNANSWERED_S", 2.0)
    run, key = await _started(engine, project)
    monkeypatch.setattr(automation_runner, "CLOSE_CEILING_S", 1.0)
    worker = (await live._native(key))["worker"]
    os.kill(native_state.read_lifecycle(worker)["pid"], signal.SIGSTOP)
    out = await _close(run)
    print("CLOSE wedged", out)
    assert out["said"] == "closed" and _slots() == []


@pytest.mark.anyio
async def test_a_worker_that_ended_by_itself_frees_its_slot_before_the_archive(
    engine,
    project,  # noqa: F811
    monkeypatch,
):
    """Its session is still open, so `probe` says unknown and the slot read "held: the session's
    state is unknown". The generation's own proof frees it."""
    monkeypatch.setattr(native_runtime, "CLOSE_WHEN_DONE_IDLE_TIMEOUT", 1.0)
    run, key = await _started(engine, project)
    for r in _slots():
        assert (await specialist_capacity.liveness(r["session_key"]))[0] == specialist_capacity.LIVE
    await live._until(lambda: live._gone(key), 30)

    async def freed():
        await specialist_capacity.reconcile(now=time.time() + 10**4)
        return not _slots()

    await live._until(freed, 30)
    assert await automation_runner.close_if_done(run) == "closed"
