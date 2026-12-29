"""HQ manages what it hands out (#2737, epic #2494 P12).

* ``my_work`` lists the API sessions HQ drives from THIS conversation, across its earlier tasks:
  server facts only (no titles, no words), trusted, ranked before any snapshot is read.
* The facts projection is shared with ``wait``: ``turn_age_min`` while working, and the CURRENT
  assignment's report state (an older ``done`` never covers newer work), ``unavailable`` /
  ``unknown`` when a read fails (never idle or none).
* Selection puts sessions that ask the Commander (proved by the snapshot) and working ones first,
  so an older active session is never hidden behind newer finished ones or stale asking reports
  while the activity pass is known.
"""

from __future__ import annotations

import asyncio
import json
import time
import uuid

import pytest

from agent_sessions import (
    agent_reports,
    ask_drive,
    ask_orchestrator,
    engines,
    hq_manager,
    missions,
    native_runtime,
    projects,
    rooms,
    session_driver,
)
from agent_sessions import structured_runtime as runtime

CID = "c" * 32
NOW = time.time()


def _key() -> str:
    return f"claude-api:{uuid.uuid4()}"


def _snap(*, working: bool = False, submitted: float = NOW - 60, pending=False, ops=1) -> dict:
    turns = [
        {"kind": "operator", "turn_id": f"t{i}", "ts": submitted - (ops - 1 - i) * 600,
         "state": "running" if working and i == ops - 1 else "completed", "reply": "secret words"}
        for i in range(ops)
    ]  # fmt: skip
    return {
        "state": "running",
        "active_turn": turns[-1]["turn_id"] if working else None,
        "turns": turns,
        "pending_requests": [{"id": "r"}] if pending else [],
        "title": "Agent-written title",
    }


@pytest.fixture
def world(tmp_path, monkeypatch):
    """A driver store, a reports store and fake snapshots, every read counted."""
    monkeypatch.setenv("AGENT_SESSIONS_SESSION_DRIVER", str(tmp_path / "driver.json"))
    monkeypatch.setenv("AGENT_SESSIONS_AGENT_REPORTS", str(tmp_path / "reports.json"))
    reads = {"driver": 0, "reports": 0, "members": 0, "snapshots": 0, "at_once": 0, "peak": 0}
    state: dict = {"drivers": {}, "reports": {}, "snaps": {}, "working": set(), "complete": True}

    def write() -> None:
        (tmp_path / "driver.json").write_text(json.dumps({"sessions": state["drivers"]}))
        sessions = {
            engines.physical_key(k): {"current": reps[0], "history": reps[1:]}
            for k, reps in state["reports"].items()
        }
        (tmp_path / "reports.json").write_text(json.dumps({"sessions": sessions}))

    real_records, real_read = session_driver.records, agent_reports._read_strict

    def records():
        reads["driver"] += 1
        return real_records()

    def read_strict(path):
        reads["reports"] += 1
        return real_read(path)

    def members(**_kw):
        reads["members"] += 1
        return {}

    async def snapshot(key):
        reads["snapshots"] += 1
        reads["at_once"] += 1
        reads["peak"] = max(reads["peak"], reads["at_once"])
        await asyncio.sleep(0.001)
        reads["at_once"] -= 1
        snap = state["snaps"].get(key)
        if snap is None:
            raise runtime.StructuredError(404, "gone")
        return snap

    monkeypatch.setattr(session_driver, "records", records)
    monkeypatch.setattr(agent_reports, "_read_strict", read_strict)
    monkeypatch.setattr(missions, "all_active_memberships", members)
    monkeypatch.setattr(rooms, "bot_rooms", lambda: {})
    monkeypatch.setattr(runtime, "snapshot", snapshot)
    monkeypatch.setattr(hq_manager, "now", lambda: NOW)  # ages are against the test's clock
    monkeypatch.setattr(
        native_runtime,
        "session_activity",
        lambda **_k: (
            frozenset(),
            frozenset(engines.physical_key(k) for k in state["working"]),
            state["complete"],
        ),
    )
    state["write"] = write
    state["reads"] = reads
    return state


def _drive(world, key: str, *, cid: str = CID, who: str = "hq", since: float = 1.0, n: int = 1):
    world["drivers"][key] = {
        "who": who, "cid": cid, "generation": 1, "since": since,
        "task": {"turn_id": str(uuid.uuid4()), "n": n},
    }  # fmt: skip


def _report(state: str, at: float) -> dict:
    return {"id": uuid.uuid4().hex, "state": state, "summary": "agent words", "at": at}


def _turn() -> ask_orchestrator._Turn:
    return ask_orchestrator._Turn(
        cid=CID,
        turn_id=str(uuid.uuid4()),
        question="",
        working_keys=set(),
        progress=lambda ev: None,
    )


def _run(turn, args=None):
    return asyncio.run(hq_manager.my_work(turn, args or {}))[0]


# ---- what it lists ------------------------------------------------------------------------------


def test_only_this_conversations_hq_sessions_with_facts_and_no_words(world):
    here, other, mine = _key(), _key(), _key()
    _drive(world, here, n=2)
    _drive(world, other, cid="d" * 32)
    _drive(world, mine, who="commander")
    world["snaps"] = {here: _snap(working=True, submitted=NOW - 25 * 60), other: _snap()}
    world["working"] = {here}
    world["write"]()
    turn = _turn()
    out = _run(turn)
    (row,) = out["sessions"]
    assert row == {
        "key": here, "state": "working", "turn_age_min": 25, "report": "none", "task": "task 2",
    }  # fmt: skip
    assert here in turn.keys  # usable by wait / collect / steer this turn
    text = json.dumps(out)
    assert "secret words" not in text and "Agent-written" not in text and "agent words" not in text
    assert "my_work" in ask_orchestrator.TRUSTED_READS
    assert ask_orchestrator.TOOLS["my_work"].kind == "read"


def test_a_mission_held_session_is_not_hqs_to_manage(world, monkeypatch):
    held = _key()
    _drive(world, held)
    world["snaps"] = {held: _snap()}
    world["write"]()
    monkeypatch.setattr(missions, "all_active_memberships", lambda **_k: {held: "m-1"})
    assert _run(_turn())["sessions"] == []


def test_each_row_names_its_project_from_one_read_of_each_store(world, tmp_path):
    folder = tmp_path / "rent"
    folder.mkdir()
    projects.create("Rental house", folders=[str(folder)], default_folder=str(folder))
    inside, outside = _key(), _key()
    _drive(world, inside)
    _drive(world, outside)
    world["snaps"] = {
        inside: {**_snap(), "cwd": str(folder / "sub")},
        outside: {**_snap(), "cwd": "/srv/x"},
    }
    world["write"]()
    rows = {r["key"]: r for r in _run(_turn())["sessions"]}
    assert rows[inside]["project"] == "Rental house"
    assert "project" not in rows[outside]  # a folder outside every project names none


# ---- the current assignment's report ------------------------------------------------------------


def test_an_older_done_never_covers_a_newer_assignment(world):
    key = _key()
    _drive(world, key)
    # Two hand-offs: done for the first; the second (submitted later) has no report yet.
    world["snaps"] = {key: _snap(ops=2, submitted=NOW - 60)}
    world["reports"] = {key: [_report("done", NOW - 30 * 60)]}
    world["write"]()
    (row,) = _run(_turn())["sessions"]
    assert row["state"] == "idle" and row["last_turn"] == "completed"
    assert row["report"] == "none"
    # The session then reports on the second assignment.
    world["reports"] = {key: [_report("done", NOW - 10), _report("done", NOW - 30 * 60)]}
    world["write"]()
    assert _run(_turn())["sessions"][0]["report"] == "done"


def test_after_a_take_over_the_commanders_newer_turn_is_the_assignment(world):
    """The Commander typed (take-over), then handed it back: their turn is the newest operator
    turn, so HQ's earlier report does not describe it."""
    key = _key()
    _drive(world, key)
    world["snaps"] = {key: _snap(ops=3, submitted=NOW - 5)}
    world["reports"] = {key: [_report("needs_decision", NOW - 400)]}
    world["write"]()
    assert _run(_turn())["sessions"][0]["report"] == "none"


def test_unknown_is_never_read_as_finished(world, tmp_path):
    gone, ok = _key(), _key()
    _drive(world, gone, since=2.0)
    _drive(world, ok)
    world["snaps"] = {ok: _snap()}
    world["write"]()
    (tmp_path / "reports.json").write_text("{not json")
    rows = {r["key"]: r for r in _run(_turn())["sessions"]}
    assert rows[gone]["state"] == "unavailable" and rows[gone]["report"] == "unknown"
    assert rows[ok]["state"] == "idle" and rows[ok]["report"] == "unknown"


# ---- selection before hydration, and bounded work ----------------------------------------------


def test_older_active_work_comes_first_and_the_cut_says_so(world):
    old_working, old_asking = _key(), _key()
    _drive(world, old_working, since=1.0)
    _drive(world, old_asking, since=2.0)
    world["snaps"] = {old_working: _snap(working=True), old_asking: _snap()}
    world["reports"] = {old_asking: [_report("needs_decision", NOW)]}
    world["working"] = {old_working}
    for i in range(20):
        k = _key()
        _drive(world, k, since=100.0 + i)
        world["snaps"][k] = _snap()
    world["write"]()
    out = _run(_turn())
    keys = [r["key"] for r in out["sessions"]]
    assert len(keys) == hq_manager.SESSIONS_MAX
    assert keys[:2] == [old_asking, old_working]
    assert out["more"] == 22 - hq_manager.SESSIONS_MAX and "list_sessions" in out["more_note"]
    assert world["reads"]["snapshots"] == hq_manager.SESSIONS_MAX
    assert "activity" not in out


def test_stale_asking_reports_never_crowd_out_a_working_session(world):
    """Review 10145: more than 16 sessions whose blocked report predates a newer assignment (the
    Commander answered, HQ re-assigned) must not hold every slot ahead of live work. A fresh ask
    still leads."""
    working = _key()
    _drive(world, working, since=1.0)
    world["snaps"] = {working: _snap(working=True, submitted=NOW - 30 * 60)}
    world["working"] = {working}
    stale = []
    for i in range(hq_manager.SESSIONS_MAX + 4):
        k = _key()
        _drive(world, k, since=100.0 + i)
        world["snaps"][k] = _snap(ops=2, submitted=NOW - 60)  # re-assigned after the report
        world["reports"][k] = [_report("blocked", NOW - 3600)]
        stale.append(k)
    fresh = _key()
    _drive(world, fresh, since=0.5)
    world["snaps"][fresh] = _snap(submitted=NOW - 600)
    world["reports"][fresh] = [_report("needs_decision", NOW - 60)]
    world["write"]()
    out = _run(_turn())
    rows = out["sessions"]
    keys = [r["key"] for r in rows]
    assert len(keys) == hq_manager.SESSIONS_MAX
    assert keys[:2] == [fresh, working]
    assert rows[0]["report"] == "needs_decision" and rows[1]["state"] == "working"
    assert all(r["report"] == "none" for r in rows[2:])
    assert out["more"] == len(stale) + 2 - hq_manager.SESSIONS_MAX
    # Bounded: the 16 asking claims first, then only the slots left that were not read yet.
    assert world["reads"]["snapshots"] <= 2 * hq_manager.SESSIONS_MAX


def test_cold_activity_is_the_documented_trade_off(world):
    """Before the activity pass has run, a working session sorts by recency and can fall outside
    the cap; the result says `more` and `activity: unknown`."""
    old_working = _key()
    _drive(world, old_working, since=1.0)
    world["snaps"] = {old_working: _snap(working=True)}
    world["working"] = set()
    world["complete"] = False
    for i in range(hq_manager.SESSIONS_MAX):
        k = _key()
        _drive(world, k, since=100.0 + i)
        world["snaps"][k] = _snap()
    world["write"]()
    out = _run(_turn())
    assert old_working not in [r["key"] for r in out["sessions"]]
    assert out["more"] == 1 and out["activity"] == "unknown"


def test_a_thousand_records_read_each_store_once_and_at_most_16_snapshots(world):
    for i in range(1000):
        k = _key()
        _drive(world, k, cid=CID if i % 2 else "d" * 32, since=float(i))
        world["snaps"][k] = _snap()
    world["write"]()
    world["reads"].update(driver=0, reports=0, members=0, snapshots=0, peak=0)
    cold = time.perf_counter()
    out = _run(_turn())
    cold = time.perf_counter() - cold
    assert len(out["sessions"]) == hq_manager.SESSIONS_MAX and out["more"] == 500 - 16
    r = world["reads"]
    assert (r["driver"], r["reports"], r["members"]) == (1, 1, 1)
    assert r["snapshots"] == hq_manager.SESSIONS_MAX
    assert r["peak"] <= hq_manager.SNAPSHOTS_AT_ONCE
    warm = time.perf_counter()
    _run(_turn())
    warm = time.perf_counter() - warm
    print(
        f"my_work over 1,000 driver records: cold {cold * 1000:.1f} ms, warm {warm * 1000:.1f} ms"
    )
    # Measured on the agent host: about 50 ms cold and 45 ms warm (#2737). The budget leaves
    # room for a loaded CI runner while still catching a per-row store read (seconds at 1,000).
    assert cold < 1.0 and warm < 1.0


# ---- wait gains the same facts -----------------------------------------------------------------


def test_wait_returns_the_same_facts_and_a_minute_tick_is_not_news(world, monkeypatch):
    key = _key()
    _drive(world, key)
    snap = _snap(working=True, submitted=NOW - 21 * 60)
    world["snaps"] = {key: snap}
    world["reports"] = {key: [_report("progress", NOW - 10)]}
    world["write"]()

    class W:
        version = 0
        snap = None
        listeners: set = set()

        async def current(self):
            return snap

    import contextlib

    @contextlib.asynccontextmanager
    async def watch(_k):
        yield W()

    monkeypatch.setattr(ask_drive, "watch", watch)
    turn = _turn()
    turn.keys.add(key)
    monkeypatch.setattr(
        "agent_sessions.mission_structured.is_api_key", lambda k: k.startswith("claude-api:")
    )
    out, _meta = asyncio.run(ask_orchestrator._wait(turn, {"keys": [key], "seconds": 0}))
    (item,) = out["items"]
    assert item["state"] == "working" and item["turn_age_min"] == 21
    assert item["report"] == "progress"
    mine = _run(_turn())["sessions"][0]
    assert {k: mine[k] for k in ("state", "turn_age_min", "report")} == {
        k: item[k] for k in ("state", "turn_age_min", "report")
    }
    assert ask_orchestrator.LOOP_VOLATILE_RE.search("turn_age_min")
