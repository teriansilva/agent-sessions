"""#2415 Phase 2 — the schedule archives sessions idle for N days, and only those proved idle.

Pinned here, per the issue's acceptance list:

* ``frozen(only_if_idle=True)`` refuses under the fence and BEFORE any cancel or stop side effect:
  an ended current worker with a live older generation → ``running``; an unreadable lifecycle or a
  unit probe that raised → ``unknown``; a held single-writer lock (terminal) or turn fence (chat)
  → ``running``. Only a session whose every runtime is over goes on to the (confirming) stop.
* ``archive_one`` is archive-older's per-session body: mission-held and background-agent sessions
  are skipped; a session that became live after enumeration (the launch race) is skipped, not
  stopped; activity after enumeration is skipped ``recent``.
* ``session_archive_days`` is part of the consented scope (setting or lowering it widens), and a
  schedule, receipt or run recorded before the field existed stays valid and authorizes no more.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from agent_sessions import engines as engines_mod
from agent_sessions import (
    freeze_lock,
    maintenance,
    missions,
    native_runtime,
    native_state,
    prefs,
    prune_loop,
    runtime_cleanup,
    runtime_freeze,
    session_archive,
    sessionlock,
    shares,
    transcript_owner,
)
from agent_sessions import maintenance_schedule as schedule
from agent_sessions.main import create_app

T0 = 1_800_000_000.0
HOUR = 3600.0


@pytest.fixture
def anyio_backend():
    return "asyncio"


class FakeProv:
    def __init__(self, runtime="api", engine_id="fakeapi"):
        self.engine_id = engine_id
        self.manifest = SimpleNamespace(runtime=runtime)
        self.archived: list[str] = []
        self.last_mtime = T0

    def lookup(self, native):
        return SimpleNamespace(archived=False, last_mtime=self.last_mtime)

    def archive(self, native):
        self.archived.append(native)


@pytest.fixture
def native(monkeypatch, tmp_path):
    """An API session's record and lifecycles, with every stop/marker side effect recorded."""
    state = SimpleNamespace(
        record={"current_worker": "w2", "workers": ["w1", "w2"]},
        phases={"w1": "gone", "w2": "gone"},
        proved=set(),
        probe_raises=False,
        side_effects=[],
    )

    @contextlib.contextmanager
    def session_lock(_native):
        yield

    def read_lifecycle(worker):
        phase = state.phases[worker]
        if isinstance(phase, Exception):
            raise phase
        return {"phase": phase}

    def proved_gone(worker):
        if state.probe_raises:
            raise OSError("systemd did not answer")
        return worker in state.proved

    async def stop(engine, native_id, *, discard=True, confirm=None):
        state.side_effects.append(("stop", confirm))
        return {"containment": "gone"}

    async def resolve(engine, native_id):
        return f"{engine}:{native_id}"

    real_marker = freeze_lock.write_marker

    def marker(key):
        state.side_effects.append(("marker", key))
        return real_marker(key)

    monkeypatch.setattr(native_state, "session_lock", session_lock)
    monkeypatch.setattr(native_state, "read_session", lambda n: copy.deepcopy(state.record))
    monkeypatch.setattr(native_state, "read_lifecycle", read_lifecycle)
    monkeypatch.setattr(native_state, "root", lambda: tmp_path / "native")
    monkeypatch.setattr(native_runtime, "_proved_gone", proved_gone)
    monkeypatch.setattr(native_runtime, "_generation", lambda sid: SimpleNamespace(worker_id="w2"))
    monkeypatch.setattr(native_runtime, "stop", stop)
    monkeypatch.setattr(runtime_cleanup, "resolve_runtime_key", resolve)
    monkeypatch.setattr(runtime_cleanup, "end_native_reports", _noop_async)
    monkeypatch.setattr(freeze_lock, "write_marker", marker)
    return state


async def _noop_async(*_a, **_kw):
    return None


async def _freeze(prov, native_id="n1"):
    async with runtime_freeze.frozen(prov, native_id, only_if_idle=True):
        pass


# ---- frozen(only_if_idle=True): native ----------------------------------------------------


@pytest.mark.anyio
async def test_an_ended_current_worker_with_a_live_older_generation_is_running(native):
    native.phases.update(w1="ready", w2="gone")
    with pytest.raises(runtime_freeze.NotIdle) as e:
        await _freeze(FakeProv())
    assert e.value.reason == "running"
    assert native.side_effects == []  # no cancel marker, no stop


@pytest.mark.anyio
async def test_an_exited_agent_whose_unit_still_holds_work_is_running(native):
    native.phases.update(w2="exited")
    with pytest.raises(runtime_freeze.NotIdle) as e:
        await _freeze(FakeProv())
    assert e.value.reason == "running" and native.side_effects == []


@pytest.mark.anyio
async def test_an_exited_generation_proved_gone_by_unit_and_cgroup_is_over(native):
    native.phases.update(w2="exited")
    native.proved.add("w2")
    await _freeze(FakeProv())
    assert [k for k, _ in native.side_effects] == ["marker", "stop"]


@pytest.mark.anyio
@pytest.mark.parametrize("failure", ["lifecycle", "probe", "record"])
async def test_anything_unreadable_is_unknown_and_stops_nothing(native, failure):
    if failure == "lifecycle":
        native.phases["w1"] = native_state.StateError("unreadable")
    elif failure == "probe":
        native.phases["w2"] = "exited"
        native.probe_raises = True
    else:
        native.record = ["not", "a", "record"]
    with pytest.raises(runtime_freeze.NotIdle) as e:
        await _freeze(FakeProv())
    assert e.value.reason == "unknown"
    assert native.side_effects == []


@pytest.mark.anyio
async def test_an_unrecorded_worker_of_this_session_counts(native, tmp_path):
    """A record can be lost while its worker runs: a worker dir whose config names the session."""
    wdir = tmp_path / "native" / "workers" / "6b0e7a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"
    wdir.mkdir(parents=True)
    native.phases[wdir.name] = "ready"

    def read_config(worker):
        return {"session_key": "fakeapi:n1"}

    import agent_sessions.native_state as ns

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(ns, "read_config", read_config)
        with pytest.raises(runtime_freeze.NotIdle) as e:
            await _freeze(FakeProv())
    assert e.value.reason == "running"


@pytest.mark.anyio
async def test_every_generation_over_goes_on_to_the_confirming_stop(native):
    await _freeze(FakeProv())
    assert native.side_effects[-1] == ("stop", {"worker": "w2", "everything": True})


@pytest.mark.anyio
async def test_without_only_if_idle_the_manual_archive_still_stops_a_live_session(native):
    native.phases.update(w2="ready")
    async with runtime_freeze.frozen(FakeProv(), "n1"):
        pass
    assert ("stop", {"worker": "w2", "everything": True}) in native.side_effects


# ---- frozen(only_if_idle=True): terminal and chat ------------------------------------------


@pytest.fixture
def terminal(monkeypatch):
    calls: list = []

    async def resolve(engine, native_id):
        return f"{engine}:{native_id}"

    async def cleanup(engine, native_id, *, physical_key=None, **_kw):
        calls.append(native_id)
        return "term"

    monkeypatch.setattr(runtime_cleanup, "resolve_runtime_key", resolve)
    monkeypatch.setattr(runtime_cleanup, "cleanup_runtime", cleanup)
    return calls


@pytest.mark.anyio
async def test_a_terminal_whose_writer_lock_is_held_is_running(terminal):
    held = sessionlock.acquire("faketerm:t1")
    assert held is not None
    try:
        with pytest.raises(runtime_freeze.NotIdle) as e:
            await _freeze(FakeProv(runtime="terminal", engine_id="faketerm"), "t1")
    finally:
        held.release()
    assert e.value.reason == "running" and terminal == []


@pytest.mark.anyio
async def test_a_terminal_with_no_master_proceeds_and_holds_the_lock_for_the_block(terminal):
    async with runtime_freeze.frozen(
        FakeProv(runtime="terminal", engine_id="faketerm"), "t2", only_if_idle=True
    ):
        assert sessionlock.acquire("faketerm:t2") is None  # the freeze holds it now
    assert terminal == ["t2"]


@pytest.mark.anyio
@pytest.mark.parametrize("fence,reason", [(None, "running"), (OSError("x"), "unknown")])
async def test_a_chat_session_with_a_turn_running_is_skipped(monkeypatch, fence, reason):
    from agent_sessions import chat_runtime

    async def resolve(engine, native_id):
        return f"{engine}:{native_id}"

    async def _fence(root, native_id):
        if isinstance(fence, Exception):
            raise fence
        return fence

    cancelled: list = []
    monkeypatch.setattr(runtime_cleanup, "resolve_runtime_key", resolve)
    monkeypatch.setattr(chat_runtime, "_root", lambda prov: "root")
    monkeypatch.setattr(chat_runtime, "_fence", _fence)
    monkeypatch.setattr(chat_runtime, "cancel_for_archive", cancelled.append)
    with pytest.raises(runtime_freeze.NotIdle) as e:
        await _freeze(FakeProv(runtime="chat", engine_id="fakechat"), "c1")
    assert e.value.reason == reason and cancelled == []


# ---- archive_one ---------------------------------------------------------------------------


@pytest.fixture
def one(monkeypatch, native):
    prov = FakeProv()
    monkeypatch.setattr(engines_mod, "parse_key", lambda key: (prov, key.partition(":")[2]))
    monkeypatch.setattr(transcript_owner, "owned_elsewhere", lambda p, n: False)

    @contextlib.asynccontextmanager
    async def archiving(_key):
        yield

    monkeypatch.setattr(shares, "archiving", archiving)
    return SimpleNamespace(prov=prov, native=native)


@pytest.mark.anyio
async def test_archive_one_archives_a_proved_idle_session(one):
    out = await session_archive.archive_one("fakeapi:n1", only_if_idle=True, cutoff=T0 + 1)
    assert out == session_archive.ARCHIVED and one.prov.archived == ["n1"]


@pytest.mark.anyio
async def test_the_launch_race_a_session_live_by_the_fence_is_skipped_not_stopped(one):
    # Enumerated idle (the preview said so), live by the time the fence is held.
    one.native.phases.update(w2="starting")
    out = await session_archive.archive_one("fakeapi:n1", only_if_idle=True, cutoff=T0 + 1)
    assert out == session_archive.RUNNING
    assert one.prov.archived == [] and one.native.side_effects == []


@pytest.mark.anyio
async def test_activity_after_enumeration_is_skipped_recent(one):
    one.prov.last_mtime = T0 + 10  # active again since the cutoff was taken
    out = await session_archive.archive_one("fakeapi:n1", only_if_idle=True, cutoff=T0 + 1)
    assert out == session_archive.RECENT
    assert one.prov.archived == [] and ("stop" not in [k for k, _ in one.native.side_effects])


@pytest.mark.anyio
async def test_a_mission_held_session_is_skipped(one, monkeypatch):
    def held(key, purpose):
        raise missions.MissionError(409, "held")

    monkeypatch.setattr(missions, "reserve_session", held)
    out = await session_archive.archive_one("fakeapi:n1", only_if_idle=True, cutoff=T0 + 1)
    assert out == session_archive.MISSION and one.native.side_effects == []


@pytest.mark.anyio
async def test_a_background_agent_s_transcript_is_never_moved(one, monkeypatch):
    monkeypatch.setattr(transcript_owner, "owned_elsewhere", lambda p, n: True)
    out = await session_archive.archive_one("fakeapi:n1", only_if_idle=True, cutoff=T0 + 1)
    assert out == session_archive.BACKGROUND_AGENT and one.prov.archived == []


# ---- the sweep -----------------------------------------------------------------------------


def test_the_sweep_groups_skips_by_reason_and_stops_between_sessions(monkeypatch):
    keys = ["a:1", "a:2", "a:3", "a:4"]
    outcomes = iter([session_archive.ARCHIVED, session_archive.RUNNING, session_archive.FAILED])
    asked: list = []

    async def fake_one(key, **kw):
        asked.append((key, kw))
        return next(outcomes)

    monkeypatch.setattr(maintenance, "_idle_candidates", lambda days: (T0, keys))
    monkeypatch.setattr(session_archive, "archive_one", fake_one)
    out = asyncio.run(maintenance.archive_idle_sessions(30, should_stop=lambda: len(asked) >= 3))
    assert out["archived"] == 1
    assert out["skipped"] == [
        {"code": "running", "reason": session_archive.SKIP_REASONS["running"], "count": 1}
    ]
    assert out["failed"] == [{"session_key": "a:3", "reason": "it could not be archived"}]
    assert out["interrupted"] is True and out["not_started"] == 1
    census = asked[0][1]["census"]
    assert isinstance(census, runtime_freeze.WorkerCensus)
    assert all(
        kw == {"purpose": "scheduled-archive", "only_if_idle": True, "cutoff": T0, "census": census}
        for _k, kw in asked
    )  # ONE census for the whole pass (Hermes on #2463)


# ---- the worker census: each worker dir read once per pass (Hermes on #2463) ---------------


@pytest.fixture
def inventory(native, tmp_path, monkeypatch):
    """Sessions ``fakeapi:s0..s4`` (records naming their own gone generations) and 40 unrelated
    gone worker dirs, with every lifecycle / config read counted per worker."""
    import uuid

    reads: dict[str, int] = {}
    configs: dict[str, object] = {}
    workers = tmp_path / "native" / "workers"

    def add_worker(phase, session_key):
        wid = str(uuid.uuid4())
        (workers / wid).mkdir(parents=True)
        native.phases[wid] = phase
        configs[wid] = {"session_key": session_key}
        return wid

    for i in range(40):
        add_worker("gone", f"fakeapi:other{i}")
    records = {f"s{i}": {"current_worker": f"own{i}", "workers": [f"own{i}"]} for i in range(5)}
    native.phases.update({f"own{i}": "gone" for i in range(5)})
    real_lifecycle = native_state.read_lifecycle

    def counted_lifecycle(worker):
        reads[worker] = reads.get(worker, 0) + 1
        return real_lifecycle(worker)

    def read_config(worker):
        reads[worker] = reads.get(worker, 0) + 1
        return configs[worker]

    monkeypatch.setattr(native_state, "read_lifecycle", counted_lifecycle)
    monkeypatch.setattr(native_state, "read_config", read_config)
    monkeypatch.setattr(native_state, "read_session", lambda n: copy.deepcopy(records.get(n)))
    return SimpleNamespace(reads=reads, configs=configs, add_worker=add_worker)


def _ask_all(census):
    return [runtime_freeze.native_idleness(f"fakeapi:s{i}", census) for i in range(5)]


def test_a_census_reads_each_unrelated_worker_once_per_pass_with_the_same_verdicts(inventory):
    without = _ask_all(None)
    unrelated = [w for w in inventory.configs]
    assert all(inventory.reads[w] == 5 for w in unrelated)  # the old cost: sessions × dirs

    inventory.reads.clear()
    census = runtime_freeze.WorkerCensus()
    assert _ask_all(census) == without == ["idle"] * 5
    assert all(inventory.reads[w] == 1 for w in unrelated)
    assert len(census) == 40
    # Each session's OWN generations are still read fresh on every ask.
    assert all(inventory.reads[f"own{i}"] == 1 for i in range(5))


def test_a_worker_started_mid_pass_is_still_found(inventory):
    census = runtime_freeze.WorkerCensus()
    assert _ask_all(census) == ["idle"] * 5
    inventory.add_worker("ready", "fakeapi:s3")  # launched (record lost) after the census filled
    assert runtime_freeze.native_idleness("fakeapi:s3", census) == "running"
    assert runtime_freeze.native_idleness("fakeapi:s4", census) == "idle"


def test_only_the_owner_is_cached_the_owner_s_own_asks_read_the_lifecycle_fresh(inventory):
    """A live worker of s2 whose record was lost: the census keeps WHOSE it is, never its phase."""
    wid = inventory.add_worker("ready", "fakeapi:s2")
    census = runtime_freeze.WorkerCensus()
    assert runtime_freeze.native_idleness("fakeapi:s0", census) == "idle"
    assert census._settled[wid] == "fakeapi:s2"
    assert runtime_freeze.native_idleness("fakeapi:s2", census) == "running"
    inventory.reads.clear()
    inventory.configs.pop(wid)  # a config re-read would now raise KeyError
    assert runtime_freeze.native_idleness("fakeapi:s2", census) == "running"
    assert inventory.reads[wid] == 1  # its lifecycle, read fresh on this ask


def test_an_unattributable_worker_is_never_cached_and_stays_unknown(inventory):
    wid = inventory.add_worker("ready", "fakeapi:s0")
    inventory.configs[wid] = None  # config not readable as an owner
    census = runtime_freeze.WorkerCensus()
    assert _ask_all(census) == ["unknown"] * 5
    assert wid not in census._settled
    inventory.configs[wid] = {"session_key": "fakeapi:s0"}  # its config landed since
    assert runtime_freeze.native_idleness("fakeapi:s0", census) == "running"
    assert runtime_freeze.native_idleness("fakeapi:s1", census) == "idle"


def test_the_preview_walks_once_at_a_time_and_queued_asks_share_one_walk(monkeypatch):
    import threading
    import time as time_mod

    release = threading.Event()
    walks: list[int] = []
    active = {"now": 0, "max": 0}

    def candidates(days):
        active["now"] += 1
        active["max"] = max(active["max"], active["now"])
        walks.append(days)
        if len(walks) == 1:
            release.wait(5)
        active["now"] -= 1
        return T0, []

    monkeypatch.setattr(maintenance, "_idle_candidates", candidates)
    monkeypatch.setattr(maintenance, "_preview_last", None)
    out: list[dict] = []
    first = threading.Thread(target=lambda: out.append(maintenance._sessions_preview(30)))
    first.start()
    while not walks:
        time_mod.sleep(0.01)
    queued = [
        threading.Thread(target=lambda: out.append(maintenance._sessions_preview(30)))
        for _ in range(3)
    ]
    for t in queued:
        t.start()
    time_mod.sleep(0.2)  # all three queued behind the first walk
    release.set()
    for t in [first, *queued]:
        t.join(5)
    assert len(out) == 4 and all(o["eligible"] == 0 for o in out)
    assert active["max"] == 1  # never two inventory walks at once
    assert len(walks) == 2  # the first, then ONE walk the three queued asks share


# ---- the schedule field --------------------------------------------------------------------


def _settings(**over) -> dict:
    return {**copy.deepcopy(schedule.DEFAULT), **over}


def _enable(now=T0, **over):
    return schedule.save({**_settings(enabled=True, **over), "consent": True}, now=now)


@pytest.mark.parametrize("before,after", [(None, 30), (30, 10)])
def test_setting_or_lowering_the_idle_age_is_a_widening(before, after):
    _enable(session_archive_days=before)
    with pytest.raises(schedule.ConsentRequired):
        schedule.save(_settings(enabled=True, session_archive_days=after))


@pytest.mark.parametrize("after", [None, 60])
def test_raising_or_clearing_the_idle_age_is_a_narrowing(after):
    _enable(session_archive_days=30)
    assert schedule.save(_settings(enabled=True, session_archive_days=after))["consent_valid"]


@pytest.mark.parametrize("bad", [0, 3651, True, "30", 2.5])
def test_the_idle_age_is_strict(bad):
    with pytest.raises(schedule.InvalidSchedule):
        schedule.save(_settings(session_archive_days=bad))


def test_a_schedule_recorded_before_the_field_existed_stays_valid_and_runs_no_more():
    old_scope = {k: v for k, v in _settings(enabled=True).items() if k != "session_archive_days"}
    old_run = {
        "id": "r0",
        "state": "done",
        "started_at": T0,
        "finished_at": T0 + 5,
        "scope": old_scope,
        "steps": {
            "caches": {"state": "done"},
            "missions": {"state": "not_selected"},
            "compact": {"state": "not_selected"},
        },
    }
    path = prefs._default_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "maintenance": {
                    "prune": {
                        **old_scope,
                        "consented_at": T0 - HOUR,
                        "consented_scope": old_scope,
                        "last_run": old_run,
                    }
                }
            }
        )
    )
    cfg = schedule.get()
    assert cfg["error"] is None and cfg["consent_valid"] is True
    assert cfg["session_archive_days"] is None
    assert cfg["last_run"]["steps"]["sessions"] == {"state": "not_selected"}
    # An old client that sends five fields still saves (absent = off), and turning the new option
    # on still asks.
    assert schedule.save(old_scope)["consent_valid"]
    with pytest.raises(schedule.ConsentRequired):
        schedule.save(_settings(enabled=True, session_archive_days=30))


def test_a_due_run_includes_the_sessions_step_with_its_authorized_age(monkeypatch):
    _enable(categories=[], session_archive_days=45)
    asked: list = []

    async def fake(days, *, should_stop=None):
        asked.append(days)
        return {"archived": 2, "skipped": [], "failed": []}

    monkeypatch.setattr(maintenance, "archive_idle_sessions", fake)
    monkeypatch.setenv("AGENT_SESSIONS_PRUNE_LOOP", "1")

    class _Compact:
        async def run_owned(self):
            raise AssertionError("not selected")

        async def shutdown(self):
            pass

    svc = prune_loop.Service(maintenance.Runner(), _Compact(), clock=lambda: T0 + 25 * HOUR)
    svc.grace_until = 1.0

    async def go():
        assert await svc.sweep()
        await svc._job
        svc._release()

    asyncio.run(go())
    assert asked == [45]
    last = schedule.get()["last_run"]
    assert last["steps"]["sessions"]["state"] == "done"
    assert last["steps"]["sessions"]["result"]["archived"] == 2


# ---- the GET preview -----------------------------------------------------------------------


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


def test_the_dry_run_previews_idle_sessions_only_when_asked_or_set(auth_cfg, tmp_home, monkeypatch):
    async def preview(days):
        return {"eligible": 3, "running_skipped": 1, "unknown_skipped": 0, "mission_skipped": 2}

    monkeypatch.setattr(maintenance, "sessions_dry_run", preview)
    c = _client(auth_cfg)
    _login(c, auth_cfg)
    assert c.get("/api/maintenance/prune").json()["sessions"] is None
    body = c.get("/api/maintenance/prune?session_archive_days=30").json()
    assert body["sessions"] == {
        "days": 30,
        "eligible": 3,
        "running_skipped": 1,
        "unknown_skipped": 0,
        "mission_skipped": 2,
    }
    for bad in ("0", "3651", "x", "2.5", ""):
        assert c.get(f"/api/maintenance/prune?session_archive_days={bad}").status_code == 422
