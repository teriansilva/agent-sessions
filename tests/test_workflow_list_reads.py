"""Workflows read only the referenced automations and displayed runs (#2703)."""

from __future__ import annotations

import asyncio
import json
import math
import sqlite3
import time

import pytest

from agent_sessions import automations_store as astore
from agent_sessions.sqlite_ids import ID_BATCH_SIZE
from agent_sessions.workflows import install, store
from test_workflows import _clone, _install, world  # noqa: F401 — shared isolated stores


def _workflows(count, *, unrelated=0):
    first = asyncio.run(_install(run_now=False))
    aids = [first["automation_id"]]
    wids = [first["id"]]
    aids += _clone(
        astore._tx,
        "automations",
        "id",
        count + unrelated - 1,
        lambda i, r: r.update(id=f"auto{i}"),
    )

    def copy(i, row):
        row.update(id=f"wf{i}", request_id=f"request-{i}", automation_id=aids[i + 1])

    wids += _clone(store._tx, "workflows", "id", count - 1, copy)
    return aids, wids


def _run(con, aid, rid, *, at=None, chosen=False, outcome="ok", session=True):
    # The current setting can disagree with the original approval in either direction.
    scope = {"consented_scope": {"close_when_done": chosen}, "close_when_done": not chosen}
    con.execute(
        "INSERT INTO automation_runs (id, automation_id, trigger, state, outcome, scope, "
        "session_key, created_at) VALUES (?, ?, 'schedule', 'done', ?, ?, ?, ?)",
        (
            rid,
            aid,
            outcome,
            json.dumps(scope),
            f"claude-api:{rid}" if session else None,
            at if at is not None else time.time() - 60,
        ),
    )


def _trace(monkeypatch, module, *, limit=None):
    """Trace data statements after connection setup, including any accidental writes."""
    connect = module._connect
    statements = []

    def record(sql):
        if not sql.startswith("PRAGMA"):
            statements.append(sql)

    def traced():
        con = connect()
        if limit is not None:
            con.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, limit)
        con.set_trace_callback(record)
        return con

    monkeypatch.setattr(module, "_connect", traced)
    return statements


def _old_latest(aids):
    """The original grouped join, including the winner for tied timestamps."""
    with astore._read() as con:
        marks = ",".join("?" * len(aids))
        rows = con.execute(
            "SELECT r.* FROM automation_runs r JOIN (SELECT automation_id, MAX(created_at) AS m "
            f"FROM automation_runs WHERE automation_id IN ({marks}) GROUP BY automation_id) n "
            "ON n.automation_id = r.automation_id AND n.m = r.created_at",
            aids,
        )
        return {r["automation_id"]: astore._run(r) for r in rows}


def test_mixed_list_and_details_match_unfiltered_reads_and_see_fresh_edits(monkeypatch):
    aids, wids = _workflows(11)
    now = time.time()
    monkeypatch.setattr(time, "time", lambda: now)
    with astore._tx() as con:
        for i, aid in enumerate(aids):
            _run(con, aid, f"r{i}", chosen=i != 1)
        _run(con, aids[0], "tie", chosen=True)
        _run(con, "unrelated", "elsewhere", chosen=True)
        con.execute("DELETE FROM automations WHERE id=?", (aids[2],))
        con.execute("UPDATE automations SET config='{' WHERE id=?", (aids[3],))
        con.execute("UPDATE automations SET enabled=0 WHERE id=?", (aids[4],))
        con.execute(
            "UPDATE automations SET paused=1, paused_reason='on hold' WHERE id=?", (aids[5],)
        )
        edited = json.loads(
            con.execute("SELECT config FROM automations WHERE id=?", (aids[6],)).fetchone()[0]
        )
        edited["trigger"]["cadence"] = {"kind": "interval", "unit": "hours", "every": 2}
        con.execute("UPDATE automations SET config=? WHERE id=?", (json.dumps(edited), aids[6]))
        con.execute(
            "UPDATE automation_runs SET created_at=? WHERE id='r7'",
            (now - astore.CLOSE_WINDOW_S - 1,),
        )
        astore._step(con, "r1", astore.CLOSE_REQUESTED, "requester")
        astore._step(con, "r1", "request_waiting", "turn/tool", now=100)
        astore._step(con, "r8", "request_waiting", "turn/tool")
        astore._step(con, "r8", "request_declined", "turn/tool: unanswered", now=200)
        astore._step(con, "r8", "session_closed")
        astore._step(con, "r9", "request_waiting", "turn/tool")
        astore._step(con, "r10", "request_waiting", "turn/tool")
        astore._step(con, "r10", "request_settled", "turn/tool")
        astore._step(con, "r10", "brief_failed", "usage limit")
    store.mark_stopped("r9", wids[9], "stopped after 30 minutes")
    assert astore.last_runs(aids) == _old_latest(aids)

    def responses():
        return install.list_all(), [install.one(wid) for wid in wids]

    all_rows, all_open = astore.list_all, astore.runs_to_close
    with monkeypatch.context() as legacy:
        legacy.setattr(astore, "list_all", lambda **kw: all_rows())
        legacy.setattr(astore, "last_runs", _old_latest)
        legacy.setattr(astore, "runs_to_close", lambda **kw: all_open())
        expected = responses()
    with monkeypatch.context() as traced:
        auto_sql, workflow_sql = _trace(traced, astore), _trace(traced, store)
        actual = responses()
        assert actual == expected
        assert all(sql.startswith(("SELECT", "WITH")) for sql in auto_sql + workflow_sql)

    by_id = {w["id"]: w for w in actual[0]["workflows"]}
    rows = [by_id[wid] for wid in wids]
    assert rows[1]["latest"]["request"] == "asked" and rows[1]["latest"]["request_at"] == 100
    assert rows[2]["status"] == "missing" and rows[2]["latest"] is None
    assert rows[3]["status"] == "missing" and rows[3]["latest"]["run_id"] == "r3"
    assert rows[4]["status"] == "off" and rows[4]["next_run_at"] is None
    assert rows[5]["status"] == "paused" and rows[5]["paused_reason"] == "on hold"
    assert rows[6]["status"] == "changed" and rows[6]["drift"]["part"] == "schedule"
    assert not rows[7]["latest"]["open"]
    assert rows[8]["latest"]["request"] == "refused" and not rows[8]["latest"]["open"]
    assert rows[9]["latest"]["stopped"] == "stopped after 30 minutes"
    assert rows[9]["latest"]["request"] is None
    assert rows[10]["latest"]["agent_error"] == "usage limit"
    assert rows[10]["latest"]["request"] is None

    with astore._tx() as con:
        con.execute("UPDATE automations SET paused=0, paused_reason='' WHERE id=?", (aids[5],))
        astore._step(con, "r1", astore.CLOSE_REQUEST_ENDED, "requester")
    fresh = {w["id"]: w for w in install.list_all()["workflows"]}
    assert fresh[wids[5]]["status"] == "on"
    assert not fresh[wids[1]]["latest"]["open"]
    assert install.one(wids[1])["latest"]["request"] is None


def test_closure_requests_replay_by_sequence_source_and_requester(monkeypatch):
    ask, end = astore.CLOSE_REQUESTED, astore.CLOSE_REQUEST_ENDED
    now = time.time()
    with astore._tx() as con:
        for rid in ("a", "b", "c", "d", "e"):
            _run(con, "source", rid)
        _run(con, "source", "consent", chosen=True, at=now - astore.CLOSE_WINDOW_S)
        _run(con, "source", "expired", chosen=True, at=now - astore.CLOSE_WINDOW_S - 1)
        _run(con, "source", "failed", chosen=True, outcome="failed")
        _run(con, "source", "no-session", chosen=True, session=False)
        _run(con, "source", "closed", chosen=True)
        _run(con, "other", "unlisted", chosen=True)
        astore._step(con, "closed", "session_closed")
        # Deliberately non-monotone times. The log sequence is authoritative.
        for rid, step, name, at in (
            ("a", ask, "x", 30),
            ("a", ask, "x", 20),
            ("a", ask, "y", 10),
            ("a", end, "y", 5),
            ("b", ask, "x", 40),
            ("b", end, "x", 1),
            ("c", ask, "x", 10),
            ("c", end, "x", 20),
            ("c", ask, "x", 2),
            ("d", end, "y", 30),
            ("d", ask, "y", 10),
            ("e", ask, "y", 10),
            ("e", "session_left_open", "", 20),
        ):
            astore._step(con, rid, step, name, now=at)
        for rid in ("closed", "expired", "failed", "no-session"):
            astore._step(con, rid, ask, "x")
    assert astore.open_close_requests("a") == {"x": 30}
    assert astore.open_close_requests("b") == {}
    assert astore.open_close_requests("c") == {"x": 2}
    assert astore.open_close_requests("d") == {"y": 10}
    ids = ["a", "b", "c", "d", "e", "closed", "consent", "expired", "failed", "no-session"]
    expected = {"a", "c", "d", "consent"}
    sql = _trace(monkeypatch, astore)
    runs = astore.runs_to_close(now=now, run_ids=[*ids, *ids, "unknown"])
    assert len(sql) == 2
    assert sorted(r["id"] for r in runs) == sorted(expected)
    assert {r["id"] for r in astore.runs_to_close(now=now)} == expected | {"unlisted"}


def test_empty_filters_never_widen_or_query(monkeypatch):
    with astore._tx() as con:
        _run(con, "unrelated", "open", chosen=True)
    auto_sql, workflow_sql = _trace(monkeypatch, astore), _trace(monkeypatch, store)
    assert astore.list_all(aids=[]) == []
    assert astore.runs_to_close(run_ids=[]) == []
    assert astore.last_runs([]) == {}
    assert astore.run_steps([], install._STATE_STEPS) == {}
    assert store.stop_details([]) == {}
    assert not auto_sql and not workflow_sql
    assert install.list_all()["workflows"] == []
    assert not auto_sql


def test_list_and_detail_batch_explicit_requests_even_with_recent_history(monkeypatch):
    aids, wids = _workflows(100, unrelated=20)
    start = time.time() - 86400
    with astore._tx() as con:
        for aid in aids:
            for n in range(50):
                _run(con, aid, f"{aid}-{n}", at=start + n)
            astore._step(con, f"{aid}-49", astore.CLOSE_REQUESTED, "requester")
    configs, runs = [], []
    coerce, decode = astore.model.coerce_config, astore._run

    def validate(raw):
        configs.append(raw)
        return coerce(raw)

    def materialize(row):
        runs.append(row["id"])
        return decode(row)

    monkeypatch.setattr(astore.model, "coerce_config", validate)
    monkeypatch.setattr(astore, "_run", materialize)
    sql = _trace(monkeypatch, astore)
    rows = install.list_all()["workflows"]
    assert len(rows) == 100 and all(r["latest"]["open"] for r in rows)
    assert len(configs) == 100
    assert len(runs) <= 200 and set(runs) == {f"{aid}-49" for aid in aids[:100]}
    # Automations, latest runs, close candidates, their requests, tool steps.
    assert len(sql) <= 5
    sql.clear()
    configs.clear()
    runs.clear()
    assert install.one(wids[0])["latest"]["open"]
    assert len(configs) == 1 and len(runs) <= 2 and set(runs) == {f"{aids[0]}-49"}
    assert len(sql) <= 5


@pytest.mark.parametrize(("count", "limit"), [(ID_BATCH_SIZE + 1, 999), (19, 9)])
def test_sql_is_bounded_per_distinct_batch_even_with_open_requests(monkeypatch, count, limit):
    # Go past the normal batch boundary and also simulate a lower SQLite variable limit.
    aids, _ = _workflows(1, unrelated=count - 1)
    ids = [f"run-{i}" for i in range(count)]
    with astore._tx() as con, store._tx() as wf:
        for aid, rid in zip(aids, ids, strict=True):
            _run(con, aid, rid)
            astore._step(con, rid, astore.CLOSE_REQUESTED, "requester")
            astore._step(con, rid, "request_waiting", "tool")
            wf.execute(
                "INSERT INTO run_stops(run_id, workflow_id, at, detail) VALUES (?, 'w', 0, ?)",
                (rid, rid),
            )
    all_rows = astore.list_all()
    sql = _trace(monkeypatch, astore, limit=limit)
    wf_sql = _trace(monkeypatch, store, limit=limit)
    repeated = ids + ids[::-1]
    copies = aids[::-1] + aids

    def batches(reserved=0):
        return math.ceil(count / min(ID_BATCH_SIZE, limit - reserved))

    assert astore.list_all(aids=copies) == all_rows
    assert len(sql) == batches()
    sql.clear()
    assert set(astore.last_runs(copies)) == set(aids)
    assert len(sql) == batches()
    sql.clear()
    assert sorted(r["id"] for r in astore.runs_to_close(run_ids=repeated)) == sorted(ids)
    assert len(sql) <= 2 * batches(3)
    sql.clear()
    assert set(astore.run_steps(repeated, install._STATE_STEPS)) == set(ids)
    assert len(sql) == batches(len(install._STATE_STEPS))
    assert store.stop_details(repeated) == {rid: rid for rid in ids}
    assert len(wf_sql) == batches()


def test_duration_sweep_still_sees_an_older_open_run_and_other_automations(monkeypatch):
    (aid,), _ = _workflows(1)
    now = time.time()
    with astore._tx() as con:
        _run(con, aid, "older", chosen=True, at=now - 86400)
        _run(con, aid, "newest", at=now - 60)
        _run(con, "another", "other", chosen=True, at=now - 86400)
    (wf,) = install.list_all()["workflows"]
    assert wf["latest"]["run_id"] == "newest" and not wf["latest"]["open"]
    assert {r["id"] for r in astore.runs_to_close()} == {"older", "other"}
    stops = []

    async def stop(key):
        stops.append(key)
        return {"containment": "gone"}

    monkeypatch.setattr(install, "_stop_session", stop)
    monkeypatch.setattr(install, "_announce_stops", lambda ts: None)
    assert asyncio.run(install.sweep_once(now=now)) == 1
    assert stops == ["claude-api:older"]
