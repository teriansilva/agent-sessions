"""#1042 (#993 increment 3) — the opt-in maintenance schedule.

Pinned here:

* **Consent covers the full scope.** Every widening of the CURRENT scope without ``consent: true``
  is refused with nothing written; narrowing needs none; widening a narrowed schedule asks again
  even though an older receipt covered more; a stored scope wider than its receipt never runs.
* **The start boundary.** A disable or narrowing acknowledged before a run's durable start commit
  wins over the broader snapshot the due check saw; recording a result never restores settings.
* **The loop.** Off by default; kill switch; one owner across instances (a live peer's run is
  never "recovered"); ten-minute startup grace; a busy runner is retried without moving
  ``last_run``; one run per due time; a dead owner's run reads ``interrupted`` and is never
  replayed; compaction skipped with its reason; shutdown drains a started step and records the
  rest ``not_started``.

Disposable prefs and lock dirs only (conftest pins both per test). No real maintenance runs: the
step helpers are replaced, and every test asserts what they were asked to do.
"""

from __future__ import annotations

import asyncio
import copy
import json
import threading
import time

import pytest
from fastapi.testclient import TestClient

from agent_sessions import maintenance, prefs, prune_loop
from agent_sessions import maintenance_schedule as schedule
from agent_sessions.main import create_app

T0 = 1_800_000_000.0
HOUR = 3600.0


def _settings(**over) -> dict:
    return {**copy.deepcopy(schedule.DEFAULT), **over}


def _enable(now: float = T0, **over) -> dict:
    return schedule.save({**_settings(enabled=True, **over), "consent": True}, now=now)


def _stored() -> dict:
    return json.loads(prefs._default_path().read_text())


# ---- settings and consent ------------------------------------------------------------------


def test_the_default_is_off_and_never_due():
    cfg = schedule.get()
    assert cfg["enabled"] is False and cfg["consent_valid"] is False
    assert cfg["categories"] == ["stale_sockets"] and cfg["compact"] is False
    assert cfg["mission_archive_days"] is None and cfg["interval_hours"] == 24
    assert schedule.due(cfg) is None


@pytest.mark.parametrize(
    "payload",
    [
        [],
        {},
        _settings(),  # fine on its own — see the next case for the extra fields
        {**_settings(), "consented_at": T0},
        {**_settings(), "consented_scope": _settings()},
        {**_settings(), "last_run": None},
        {**_settings(), "consent": "yes"},
        _settings(enabled=1),
        _settings(interval_hours=True),
        _settings(interval_hours=0),
        _settings(interval_hours=169),
        _settings(interval_hours=2.0),
        _settings(mission_archive_days=0),
        _settings(mission_archive_days=3651),
        _settings(mission_archive_days=True),
        _settings(categories=["stale_sockets", "stale_sockets"]),
        _settings(categories=["/etc"]),
        _settings(categories="stale_sockets"),
        {k: v for k, v in _settings().items() if k != "compact"},
    ],
)
def test_bodies_are_strict_and_a_refusal_writes_nothing(payload):
    if payload == _settings():
        schedule.save(payload)  # disabled defaults need no consent
        return
    with pytest.raises(schedule.InvalidSchedule):
        schedule.save(payload)
    assert not prefs._default_path().exists()


def test_enabling_without_consent_is_refused_and_writes_nothing():
    with pytest.raises(schedule.ConsentRequired):
        schedule.save(_settings(enabled=True))
    assert not prefs._default_path().exists()
    cfg = _enable()
    assert cfg["enabled"] and cfg["consent_valid"] and cfg["consented_at"] == T0
    assert schedule.due(cfg) == T0 + 24 * HOUR


@pytest.mark.parametrize(
    "change",
    [
        {"categories": ["stale_sockets", "archived_scrollback"]},
        {"categories": ["stale_sockets", "native_worker_state"]},
        {"compact": True},
        {"mission_archive_days": 30},
        {"interval_hours": 12},
    ],
)
def test_every_widening_needs_fresh_consent(change):
    _enable()
    before = _stored()
    with pytest.raises(schedule.ConsentRequired):
        schedule.save(_settings(enabled=True, **change))
    assert _stored() == before
    cfg = schedule.save({**_settings(enabled=True, **change), "consent": True}, now=T0 + 5)
    assert cfg["consent_valid"] and cfg["consented_at"] == T0 + 5


def test_lowering_the_mission_age_is_a_widening_and_raising_it_is_not():
    _enable(mission_archive_days=30)
    with pytest.raises(schedule.ConsentRequired):
        schedule.save(_settings(enabled=True, mission_archive_days=10))
    assert schedule.save(_settings(enabled=True, mission_archive_days=60))["consent_valid"]
    assert schedule.save(_settings(enabled=True))["mission_archive_days"] is None


@pytest.mark.parametrize(
    "change",
    [
        {"categories": []},
        {"compact": False},
        {"mission_archive_days": None},
        {"interval_hours": 48},
        {"enabled": False},
    ],
)
def test_narrowing_needs_no_consent_and_keeps_the_receipt(change):
    _enable(compact=True, mission_archive_days=30)
    cfg = schedule.save(
        {**_settings(enabled=True, compact=True, mission_archive_days=30), **change}
    )
    assert cfg["consented_at"] == T0
    assert cfg["consent_valid"]


def test_widening_a_narrowed_schedule_asks_again_though_the_old_receipt_covered_it():
    _enable(categories=["stale_sockets", "archived_scrollback"])
    schedule.save(_settings(enabled=True, categories=["stale_sockets"]))
    with pytest.raises(schedule.ConsentRequired):
        schedule.save(_settings(enabled=True, categories=["stale_sockets", "archived_scrollback"]))


def test_a_stored_scope_wider_than_its_receipt_never_runs():
    _enable()
    doc = _stored()
    doc["maintenance"]["prune"]["compact"] = True  # hand-edited, never consented
    prefs._default_path().write_text(json.dumps(doc))
    cfg = schedule.get()
    assert cfg["compact"] is True and cfg["consent_valid"] is False
    assert schedule.due(cfg) is None


def test_malformed_stored_settings_read_as_off():
    _enable()
    doc = _stored()
    doc["maintenance"]["prune"]["interval_hours"] = "soon"
    prefs._default_path().write_text(json.dumps(doc))
    cfg = schedule.get()
    assert cfg["enabled"] is False and cfg["error"] and schedule.due(cfg) is None


def test_saving_keeps_other_prefs_and_the_run_record():
    prefs._set("theme", "dark")
    _enable()
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    schedule.save(_settings(enabled=False))
    doc = _stored()
    assert doc["theme"] == "dark"
    assert doc["maintenance"]["prune"]["last_run"]["id"] == run["id"]


def test_re_enabling_keeps_the_historical_cadence():
    _enable()
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    schedule.save(_settings(enabled=False))
    cfg = _enable(now=T0 + 100 * HOUR)
    # From the last ACTUAL start, not from the new consent: already overdue → "Due now".
    assert schedule.due(cfg) == run["started_at"] + 24 * HOUR


# ---- the start boundary --------------------------------------------------------------------


def test_begin_refuses_when_off_not_due_or_already_running():
    assert schedule.begin(T0 + 100 * HOUR, 0, lambda: False) is None  # never enabled
    _enable()
    assert schedule.begin(T0 + 23 * HOUR, 0, lambda: False) is None  # not due
    assert schedule.begin(T0 + 25 * HOUR, T0 + 26 * HOUR, lambda: False) is None  # in grace
    assert schedule.begin(T0 + 25 * HOUR, 0, lambda: True) is None  # stopping
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    assert run["state"] == "running" and run["started_at"] == T0 + 25 * HOUR
    assert schedule.get()["last_run"]["id"] == run["id"]
    assert schedule.begin(T0 + 99 * HOUR, 0, lambda: False) is None  # one at a time


def test_the_run_records_its_authorized_scope_and_steps():
    _enable(categories=["archived_scrollback"], mission_archive_days=30)
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    assert run["scope"]["categories"] == ["archived_scrollback"]
    assert run["steps"] == {
        "caches": {"state": "pending"},
        "missions": {"state": "pending"},
        "sessions": {"state": "not_selected"},
        "compact": {"state": "not_selected"},
    }


def test_a_narrowing_acknowledged_before_the_start_commit_wins():
    """The due check saw the broad scope; the narrowing landed before the start commit."""
    _enable(categories=["stale_sockets", "archived_scrollback"], compact=True)
    seen = schedule.get()
    assert schedule.due(seen) is not None and seen["compact"]
    schedule.save(_settings(enabled=True, categories=["stale_sockets"]))  # acknowledged first
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    assert run["scope"]["categories"] == ["stale_sockets"] and run["scope"]["compact"] is False
    assert run["steps"]["compact"]["state"] == "not_selected"


def test_a_disable_acknowledged_before_the_start_commit_prevents_the_run():
    _enable()
    assert schedule.due(schedule.get()) is not None
    schedule.save(_settings(enabled=False))
    assert schedule.begin(T0 + 25 * HOUR, 0, lambda: False) is None
    assert schedule.get()["last_run"] is None


def test_recording_a_result_never_restores_the_settings_that_authorized_it():
    _enable(categories=["stale_sockets", "archived_scrollback"])
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    schedule.save(_settings(enabled=True, categories=["stale_sockets"]))  # during the run
    run.update(state="done", finished_at=T0 + 25 * HOUR + 5)
    schedule.record(run)
    cfg = schedule.get()
    assert cfg["categories"] == ["stale_sockets"] and cfg["last_run"]["state"] == "done"


def test_a_replaced_run_is_never_overwritten():
    _enable()
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    other = {**run, "id": "someone-else"}
    with pytest.raises(schedule.RunReplaced):
        schedule.record(other)
    assert schedule.get()["last_run"]["id"] == run["id"]


def test_recover_marks_a_dead_owner_s_run_interrupted_without_resuming_it():
    _enable(mission_archive_days=30)
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    run["steps"]["caches"]["state"] = "running"
    schedule.record(run)
    assert schedule.recover(T0 + 26 * HOUR) is True
    last = schedule.get()["last_run"]
    assert last["state"] == "interrupted" and last["finished_at"] == T0 + 26 * HOUR
    assert last["steps"]["caches"]["state"] == "interrupted"
    assert last["steps"]["missions"]["state"] == "not_started"
    assert schedule.recover(T0 + 27 * HOUR) is False  # nothing left to recover


def test_an_invalid_run_record_stops_runs_until_confirmed_again():
    _enable()
    doc = _stored()
    doc["maintenance"]["prune"]["last_run"] = {"id": 3}
    prefs._default_path().write_text(json.dumps(doc))
    cfg = schedule.get()
    assert cfg["error"] and schedule.due(cfg) is None
    with pytest.raises(schedule.ConsentRequired):
        schedule.save(_settings(enabled=True))
    cfg = _enable(now=T0 + HOUR)
    assert cfg["error"] is None and schedule.due(cfg) == T0 + 25 * HOUR


# ---- the loop ------------------------------------------------------------------------------


class _Clock:
    def __init__(self, now: float) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


class _Compact:
    def __init__(self, result: dict | None = None) -> None:
        self.result = result or {"state": "done", "vacuum": "done", "blockers": []}
        self.runs = 0
        self.shutdowns = 0

    async def run_owned(self) -> dict:
        self.runs += 1
        return copy.deepcopy(self.result)

    async def shutdown(self) -> None:
        self.shutdowns += 1


@pytest.fixture
def calls(monkeypatch):
    seen: list[tuple] = []

    def prune_caches(categories):
        seen.append(("caches", list(categories)))
        return {"removed": 2, "bytes_freed": 10, "skipped": [], "failed": [], "failed_total": 0}

    async def archive_old_missions(days, *, should_stop=None):
        seen.append(("missions", days))
        return {
            "archived": 1,
            "sessions_archived": 2,
            "terminals_stopped": 0,
            "skipped": [],
            "failed": [],
        }

    monkeypatch.setattr(maintenance, "prune_caches", prune_caches)
    monkeypatch.setattr(maintenance, "archive_old_missions", archive_old_missions)
    monkeypatch.setenv("AGENT_SESSIONS_PRUNE_LOOP", "1")
    return seen


def _service(clock: _Clock, compact: _Compact | None = None, runner=None):
    return prune_loop.Service(runner or maintenance.Runner(), compact or _Compact(), clock=clock)


async def _sweep_and_wait(svc) -> bool:
    started = await svc.sweep()
    if started:
        await svc._job
    return started


def test_a_due_run_executes_the_authorized_steps_once_and_anchors_the_next(calls):
    _enable(
        categories=["stale_sockets", "native_worker_state"], mission_archive_days=30, compact=True
    )
    clock = _Clock(T0 + 25 * HOUR)
    compact = _Compact()
    svc = _service(clock, compact)
    svc.grace_until = 1.0  # ownership taken long ago — no startup grace in this test

    async def go():
        assert await _sweep_and_wait(svc) is True
        assert await _sweep_and_wait(svc) is False  # not due again
        svc._release()

    asyncio.run(go())
    assert calls == [("caches", ["stale_sockets", "native_worker_state"]), ("missions", 30)]
    assert compact.runs == 1
    last = schedule.get()["last_run"]
    assert last["state"] == "done" and last["started_at"] == T0 + 25 * HOUR
    assert {k: s["state"] for k, s in last["steps"].items()} == {
        "caches": "done",
        "missions": "done",
        "sessions": "not_selected",
        "compact": "done",
    }
    assert last["steps"]["caches"]["result"]["removed"] == 2
    assert schedule.due(schedule.get()) == T0 + 49 * HOUR


def test_missed_intervals_collapse_into_one_run(calls):
    _enable(interval_hours=1)
    clock = _Clock(T0 + 50 * HOUR)  # fifty intervals overdue
    svc = _service(clock)
    svc.grace_until = 1.0

    async def go():
        assert await _sweep_and_wait(svc)
        assert not await _sweep_and_wait(svc)
        svc._release()

    asyncio.run(go())
    assert len(calls) == 1
    assert schedule.due(schedule.get()) == T0 + 51 * HOUR


def test_nothing_runs_while_off(calls):
    svc = _service(_Clock(T0 + 1000 * HOUR))
    svc.grace_until = 1.0

    async def go():
        assert not await _sweep_and_wait(svc)
        svc._release()

    asyncio.run(go())
    assert calls == [] and schedule.get()["last_run"] is None


def test_the_kill_switch_stops_runs_and_releases_ownership(calls, monkeypatch):
    _enable()
    monkeypatch.setenv("AGENT_SESSIONS_PRUNE_LOOP", "0")
    svc = _service(_Clock(T0 + 100 * HOUR))
    svc.grace_until = 1.0
    asyncio.run(svc.sweep())
    assert calls == [] and not svc.owns()
    snap = svc.snapshot()
    assert snap["enabled"] and snap["effective_enabled"] is False and snap["next_due"] is None
    assert snap["loop_enabled"] is False


def test_the_startup_grace_delays_an_overdue_run(calls):
    _enable()
    clock = _Clock(T0 + 100 * HOUR)
    svc = _service(clock)

    async def go():
        assert not await _sweep_and_wait(svc)  # takes ownership; grace starts now
        assert svc.grace_until == clock.now + prune_loop.STARTUP_GRACE_SECONDS
        assert svc.snapshot()["next_due"] == svc.grace_until
        clock.now += prune_loop.STARTUP_GRACE_SECONDS - 1
        assert not await _sweep_and_wait(svc)
        clock.now += 1
        assert await _sweep_and_wait(svc)
        svc._release()

    asyncio.run(go())
    assert len(calls) == 1


def test_a_busy_runner_is_retried_next_sweep_without_moving_last_run(calls):
    _enable()
    runner = maintenance.Runner()
    svc = _service(_Clock(T0 + 25 * HOUR), runner=runner)
    svc.grace_until = 1.0

    async def go():
        release = asyncio.Event()
        manual = runner.start("prune", release.wait)
        assert not await _sweep_and_wait(svc)
        assert schedule.get()["last_run"] is None
        release.set()
        await manual
        assert await _sweep_and_wait(svc)
        svc._release()

    asyncio.run(go())
    assert len(calls) == 1


def test_a_manual_job_on_the_same_app_is_refused_while_a_scheduled_run_holds_the_runner(
    calls, monkeypatch
):
    _enable()
    gate = threading.Event()
    entered = threading.Event()

    def slow(categories):
        entered.set()
        assert gate.wait(10)
        return {"removed": 0, "bytes_freed": 0, "skipped": [], "failed": [], "failed_total": 0}

    monkeypatch.setattr(maintenance, "prune_caches", slow)
    runner = maintenance.Runner()
    svc = _service(_Clock(T0 + 25 * HOUR), runner=runner)
    svc.grace_until = 1.0

    async def go():
        assert await svc.sweep()
        await asyncio.to_thread(entered.wait, 10)
        with pytest.raises(maintenance.MaintenanceBusy) as busy:
            runner.start("prune", asyncio.sleep)
        assert busy.value.info["job"] == prune_loop.JOB
        # A PEER app has its own runner: manual work there is accepted (per-app single-flight;
        # the operation fences, not the scheduler lock, keep it safe).
        peer = maintenance.Runner()
        await peer.run("prune", lambda: asyncio.sleep(0))
        gate.set()
        await svc._job
        svc._release()

    asyncio.run(go())


def test_a_live_peer_owns_the_schedule_and_its_run_is_never_recovered(calls):
    _enable()
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)  # the peer's run, in progress
    owner = _service(_Clock(T0 + 25 * HOUR))
    # No grace preset: the takeover below starts the real ten-minute grace, so it only recovers.
    peer = _service(_Clock(T0 + 200 * HOUR))

    async def go():
        assert owner._try_own()
        assert not await _sweep_and_wait(peer)
        assert not peer.owns()
        assert schedule.get()["last_run"] == run  # still running, untouched
        owner._release()  # the owner crashed
        await _sweep_and_wait(peer)
        peer._release()

    asyncio.run(go())
    last = schedule.get()["last_run"]
    assert last["id"] == run["id"] and last["state"] == "interrupted"


def test_a_dead_owner_s_run_is_interrupted_and_never_replayed(calls):
    _enable(mission_archive_days=30)
    run = schedule.begin(T0 + 25 * HOUR, 0, lambda: False)
    run["steps"]["caches"]["state"] = "running"
    schedule.record(run)
    # Restart much later: the record is overdue, but the steps are not replayed and the grace
    # keeps a NEW run from starting on the same sweep.
    svc = _service(_Clock(T0 + 60 * HOUR))

    async def go():
        assert not await _sweep_and_wait(svc)
        svc._release()

    asyncio.run(go())
    assert calls == []
    last = schedule.get()["last_run"]
    assert last["state"] == "interrupted"
    assert last["steps"]["caches"]["state"] == "interrupted"
    assert last["steps"]["missions"]["state"] == "not_started"


def test_compaction_that_is_not_admitted_is_skipped_with_its_reason(calls):
    _enable(categories=[], compact=True)
    blockers = [{"code": "holders", "detail": "2 processes have the database open."}]
    compact = _Compact({"state": "refused", "vacuum": "not_started", "blockers": blockers})
    svc = _service(_Clock(T0 + 25 * HOUR), compact)
    svc.grace_until = 1.0

    async def go():
        assert await _sweep_and_wait(svc)
        svc._release()

    asyncio.run(go())
    last = schedule.get()["last_run"]
    assert last["state"] == "done"
    assert last["steps"]["compact"]["state"] == "skipped"
    assert last["steps"]["compact"]["result"]["blockers"] == blockers
    assert last["steps"]["caches"]["state"] == "not_selected"


def test_a_failed_cache_item_marks_the_step_and_the_run_failed(calls, monkeypatch):
    _enable()
    monkeypatch.setattr(
        maintenance,
        "prune_caches",
        lambda cats: {
            "removed": 0,
            "bytes_freed": 0,
            "skipped": [],
            "failed": [{"category": "stale_sockets", "item": "x", "reason": "EACCES"}],
            "failed_total": 1,
        },
    )
    svc = _service(_Clock(T0 + 25 * HOUR))
    svc.grace_until = 1.0

    async def go():
        assert await _sweep_and_wait(svc)
        svc._release()

    asyncio.run(go())
    last = schedule.get()["last_run"]
    assert last["state"] == "failed" and last["steps"]["caches"]["state"] == "failed"


def test_shutdown_drains_the_started_step_and_records_the_rest_not_started(calls, monkeypatch):
    _enable(mission_archive_days=30, compact=True)
    gate = threading.Event()
    entered = threading.Event()
    finished = threading.Event()

    def slow(categories):
        entered.set()
        assert gate.wait(10)
        finished.set()
        return {"removed": 1, "bytes_freed": 1, "skipped": [], "failed": [], "failed_total": 0}

    monkeypatch.setattr(maintenance, "prune_caches", slow)
    compact = _Compact()
    svc = _service(_Clock(T0 + 25 * HOUR), compact)
    svc.grace_until = 1.0

    async def go():
        loop_task = asyncio.ensure_future(svc.run())
        await asyncio.to_thread(entered.wait, 10)
        stopping = asyncio.ensure_future(svc.shutdown())
        await asyncio.sleep(0.2)
        assert not stopping.done()  # it waits for the step that already started
        gate.set()
        await stopping
        assert finished.is_set()
        await loop_task

    asyncio.run(go())
    last = schedule.get()["last_run"]
    assert last["state"] == "interrupted"
    assert last["steps"]["caches"]["state"] == "done"
    assert last["steps"]["missions"]["state"] == "not_started"
    assert last["steps"]["compact"]["state"] == "not_started"
    assert compact.shutdowns == 1 and compact.runs == 0
    assert calls == []  # missions never asked
    # Ownership was released: another instance can take it now.
    other = _service(_Clock(T0))
    assert other._try_own()
    other._release()


def test_a_result_that_could_not_be_saved_is_retried_before_any_new_run(calls, monkeypatch):
    _enable()
    real = schedule.record
    fails = {"n": 0}

    def flaky(run):
        if run["state"] != "running" and fails["n"] == 0:
            fails["n"] += 1
            raise OSError("disk full")
        return real(run)

    monkeypatch.setattr(schedule, "record", flaky)
    svc = _service(_Clock(T0 + 25 * HOUR))
    svc.grace_until = 1.0

    async def go():
        assert await _sweep_and_wait(svc)
        assert svc.error and "save" in svc.error
        assert schedule.get()["last_run"]["state"] == "running"
        await svc.sweep()  # retries the record first — and does not call it a dead owner's run
        svc._release()

    asyncio.run(go())
    assert schedule.get()["last_run"]["state"] == "done"
    assert svc.error is None


def test_an_ownership_lock_won_after_shutdown_began_is_not_kept(monkeypatch):
    svc = _service(_Clock(T0))
    real = prune_loop._take_owner_lock

    def late():
        fd = real()
        svc.stop()  # shutdown began while this thread waited for the flock
        return fd

    monkeypatch.setattr(prune_loop, "_take_owner_lock", late)
    assert svc._try_own() is False and not svc.owns()
    other = _service(_Clock(T0))
    assert other._try_own()
    other._release()


# ---- routes --------------------------------------------------------------------------------


def _client(cfg):
    return TestClient(create_app(cfg), base_url="https://testserver")


def _login(c, cfg):
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return c.get("/api/config").json()["csrf"]


def test_the_schedule_route_saves_with_consent_and_refuses_without(auth_cfg, tmp_home):
    c = _client(auth_cfg)
    csrf = _login(c, auth_cfg)
    hdr = {"X-CSRF-Token": csrf, "Origin": auth_cfg.origin}
    body = _settings(enabled=True)
    r = c.post("/api/maintenance/prune/schedule", json=body, headers=hdr)
    assert r.status_code == 422 and r.json()["consent_required"] is True
    assert c.get("/api/maintenance/prune").json()["schedule"]["enabled"] is False
    r = c.post("/api/maintenance/prune/schedule", json={**body, "consent": True}, headers=hdr)
    assert r.status_code == 200
    snap = r.json()["schedule"]
    assert snap["enabled"] and snap["consent_valid"] and "consented_scope" not in snap
    assert snap["loop_enabled"] is False  # conftest's kill switch
    assert snap["effective_enabled"] is False
    got = c.get("/api/maintenance/prune").json()["schedule"]
    assert got["enabled"] is True and got["last_run"] is None


@pytest.mark.parametrize(
    "payload",
    [
        [1],
        {**_settings(), "last_run": {"id": "x"}},
        {**_settings(), "consented_at": time.time()},
        _settings(categories=["../../etc"]),
    ],
)
def test_the_schedule_route_body_is_strict(auth_cfg, tmp_home, payload):
    c = _client(auth_cfg)
    csrf = _login(c, auth_cfg)
    r = c.post(
        "/api/maintenance/prune/schedule",
        json=payload,
        headers={"X-CSRF-Token": csrf, "Origin": auth_cfg.origin},
    )
    assert r.status_code == 422 and "consent_required" not in r.json()


def test_the_schedule_route_requires_csrf_and_login(auth_cfg, tmp_home):
    c = _client(auth_cfg)
    r = c.post(
        "/api/maintenance/prune/schedule", json=_settings(), headers={"Origin": auth_cfg.origin}
    )
    assert r.status_code in (401, 403)
    _login(c, auth_cfg)
    r = c.post(
        "/api/maintenance/prune/schedule", json=_settings(), headers={"Origin": auth_cfg.origin}
    )
    assert r.status_code == 403


def test_the_light_schedule_read_carries_schedule_and_runner_but_measures_nothing(
    auth_cfg, tmp_home, monkeypatch
):
    from agent_sessions import maintenance, opencode_compact

    c = _client(auth_cfg)
    assert c.get("/api/maintenance/prune/schedule").status_code == 401
    _login(c, auth_cfg)

    def measured(*_a, **_k):
        raise AssertionError("the light read measured something")

    monkeypatch.setattr(maintenance, "dry_run_caches", measured)
    monkeypatch.setattr(opencode_compact, "measure", measured)
    r = c.get("/api/maintenance/prune/schedule")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"schedule", "runner"}
    assert body["runner"] is None
    assert body["schedule"]["enabled"] is False and body["schedule"]["last_run"] is None
