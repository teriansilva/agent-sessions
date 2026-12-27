"""What pins which version of a specialist (#2670): read only, computed from the stores that hold
the pins, one unreadable store flagged in its own group (never "unused")."""

from __future__ import annotations

import pytest

from agent_sessions import automations_store, missions, specialist_usage
from agent_sessions import specialists_store as store


def _body(**over):
    b = {
        "title": "Reviewer",
        "summary": "Reviews pull requests.",
        "skills": [],
        "engine": "claude",
        "model": "claude-opus-5",
        "effort": None,
        "capacity": 2,
    }
    b.update(over)
    return b


@pytest.fixture
def spec():
    """A specialist at version 3."""
    s = store.create(_body())
    store.update(s["id"], _body(capacity=3), expect_revision=s["revision"])
    s = store.get(s["id"])
    store.update(s["id"], _body(capacity=4), expect_revision=s["revision"])
    return store.get(s["id"])


def _automation(aid, action, **over):
    row = {
        "id": aid,
        "name": f"auto {aid}",
        "config": {"action": action},
        "revision": 7,
        "enabled": True,
        "paused": False,
        "needs_reapproval": False,
    }
    row.update(over)
    return row


def _plan(sid, *steps, revision=4):
    return {
        "revision": revision,
        "document": {
            "steps": [
                {
                    "id": step_id,
                    "title": f"title {step_id}",
                    "envelope": {"assignment": assignment},
                }
                for step_id, assignment in steps
            ]
        },
    }


def _assign(sid, n, *, alternates=(), override=None):
    return {
        "specialist": {"id": sid, "version": n},
        "override": override,
        "alternates": [{"specialist": {"id": sid, "version": a}} for a in alternates],
    }


def test_unknown_specialist_is_not_found():
    with pytest.raises(store.NotFound):
        specialist_usage.usage("nobody-here")


def test_automations_pin_start_session_and_team_steps(spec, monkeypatch):
    sid = spec["id"]
    rows = [
        _automation(
            "a1", {"kind": "start_session", "specialist": {"specialist_id": sid, "version": 2}}
        ),
        _automation(
            "a2",
            {
                "kind": "plugin",
                "plugin": "run_playbook",
                "inputs": {
                    "team": {"o1.b": {"id": sid, "version": 3}, "o1.a": {"id": sid, "version": 1}}
                },
            },
            enabled=False,
        ),
        _automation(
            "a3", {"kind": "start_session", "specialist": {"specialist_id": sid, "version": 3}}
        ),
        _automation(
            "a4", {"kind": "start_session", "specialist": {"specialist_id": "other", "version": 1}}
        ),
        _automation(
            "a5", None, config=None
        ),  # unreadable: counted, so the list says it may be short
    ]
    monkeypatch.setattr(automations_store, "list_all", lambda: rows)
    monkeypatch.setattr(missions, "open_plans", lambda _needle: [])
    out = specialist_usage.usage(sid)
    assert out["current_version"] == 3
    assert out["groups"]["automations"]["skipped"] == 1
    got = {r["id"]: r for r in out["groups"]["automations"]["rows"]}
    assert set(got) == {"a1", "a2", "a3"}
    assert got["a1"]["version"] == 2 and not got["a1"]["current"]
    assert got["a1"]["update"] == {"available": True, "reason": ""}
    assert got["a1"]["revision"] == 7 and got["a1"]["state"] == "on"
    # Every pin of this specialist in one automation, the oldest shown; updating moves them all.
    assert got["a2"]["where"] == ["team:o1.a", "team:o1.b"]
    assert got["a2"]["version"] == 1 and got["a2"]["state"] == "off"
    assert got["a2"]["versions"] == [1, 3] and not got["a2"]["current"]
    assert got["a3"]["current"] and not got["a3"]["update"]["available"]


def test_missions_list_assigned_and_alternate_picks(spec, monkeypatch):
    sid = spec["id"]
    plans = [
        {
            "mission": {"id": "m1", "title": "Review PR 412", "state": "planned"},
            "plan": _plan(
                sid,
                ("o1.review", _assign(sid, 2, alternates=(1,))),
                ("o1.fix", _assign("other", 1)),
                ("o1.check", _assign(sid, 3, override={"engine": "x", "model": "y"})),
                ("o1.none", None),
            ),
            "approval": {"revision": 4, "revoked_at": None},
        },
        {
            "mission": {"id": "m2", "title": "Running one", "state": "running"},
            "plan": _plan(sid, ("o1.go", _assign(sid, 1)), revision=2),
            "approval": None,
        },
        {"mission": {"id": "m4", "title": "Damaged", "state": "draft"}, "unreadable": True},
        {
            "mission": {"id": "m3", "title": "No plan", "state": "draft"},
            "plan": None,
            "approval": None,
        },
    ]
    monkeypatch.setattr(missions, "open_plans", lambda _needle: plans)
    monkeypatch.setattr(automations_store, "list_all", lambda: [])
    group = specialist_usage.usage(sid)["groups"]["missions"]
    assert group["skipped"] == 1  # the damaged mission: counted, never read as "no plan"
    rows = group["rows"]
    keyed = {(r["id"], r["step"], r["role"]): r for r in rows}
    assert set(keyed) == {
        ("m1", "o1.review", "assigned"),
        ("m1", "o1.review", "alternate"),
        ("m1", "o1.check", "assigned"),
        ("m2", "o1.go", "assigned"),
    }
    r = keyed[("m1", "o1.review", "assigned")]
    assert r["version"] == 2 and r["approved"] and r["plan_revision"] == 4
    assert r["approved_revision"] == 4
    assert r["update"]["available"] and r["step_title"] == "title o1.review"
    assert not keyed[("m1", "o1.review", "alternate")]["update"]["available"]
    assert keyed[("m1", "o1.check", "assigned")]["override"]
    assert keyed[("m1", "o1.check", "assigned")]["current"]
    # The team of a dispatched mission can't change: shown, with why.
    running = keyed[("m2", "o1.go", "assigned")]
    assert running["approved_revision"] is None
    assert not running["update"]["available"] and "running" in running["update"]["reason"]


def test_archived_specialist_offers_no_update(spec, monkeypatch):
    sid = spec["id"]
    store.set_archived(sid, True, expect_revision=spec["revision"])
    monkeypatch.setattr(
        automations_store,
        "list_all",
        lambda: [
            _automation(
                "a1", {"kind": "start_session", "specialist": {"specialist_id": sid, "version": 1}}
            )
        ],
    )
    monkeypatch.setattr(missions, "open_plans", lambda _needle: [])
    out = specialist_usage.usage(sid)
    assert out["archived"]
    row = out["groups"]["automations"]["rows"][0]
    assert row["update"] == {"available": False, "reason": "the specialist is archived"}


def test_an_unreadable_store_is_flagged_never_empty(spec, monkeypatch):
    def boom():
        raise RuntimeError("locked")

    monkeypatch.setattr(automations_store, "list_all", boom)
    monkeypatch.setattr(missions, "open_plans", lambda _needle: [])
    groups = specialist_usage.usage(spec["id"])["groups"]
    assert groups["automations"]["rows"] == []
    assert "could not be read" in groups["automations"]["unavailable"]
    assert "unavailable" not in groups["missions"]
    assert "unavailable" not in groups["sessions"]


def _slot(sid, n, key, state, held=""):
    return {
        "specialist_id": sid,
        "version": n,
        "session_key": key,
        "state": state,
        "held_reason": held,
    }


def test_sessions_are_listed_by_version_and_never_updated(spec, monkeypatch):
    sid = spec["id"]
    monkeypatch.setattr(
        store,
        "active",
        lambda: [
            _slot(sid, 2, "claude:abc", "live"),
            _slot(sid, 3, "claude:def", "starting", held="unknown"),
            _slot("other", 1, "claude:x", "live"),
        ],
    )
    monkeypatch.setattr(automations_store, "list_all", lambda: [])
    monkeypatch.setattr(missions, "open_plans", lambda _needle: [])
    rows = specialist_usage.usage(sid)["groups"]["sessions"]["rows"]
    assert [(r["id"], r["version"], r["current"], r["state"]) for r in rows] == [
        ("claude:abc", 2, False, "live"),
        ("claude:def", 3, True, "held"),
    ]
    assert all(not r["update"]["available"] for r in rows)
    assert rows[0]["update"]["reason"] == specialist_usage.SESSION_KEEPS


def test_open_plans_skips_finished_missions():
    live = missions.create_mission("live one")["id"]
    gone = missions.create_mission("gone one")["id"]
    for mid in (live, gone):
        _store_plan(mid, {"steps": [], "who": "rev-1"})
    missions.set_state(gone, "draft", "abandoned")
    ids = [p["mission"]["id"] for p in missions.open_plans('"rev-1"')]
    assert live in ids and gone not in ids
    row = next(p for p in missions.open_plans('"rev-1"') if p["mission"]["id"] == live)
    assert row["plan"]["revision"] == 1 and row["approval"] is None
    # A plan that doesn't mention the id never crosses into Python.
    assert missions.open_plans('"someone-else"') == []


def test_open_plans_flags_a_damaged_plan():
    import sqlite3

    mid = missions.create_mission("damaged")["id"]
    con = sqlite3.connect(missions._db_path())
    con.execute(
        "INSERT INTO mission_plan_revisions "
        "(mission_id, revision, kind, author_kind, reason, document_json, created_at) "
        "VALUES (?, 1, 'authored', 'operator', 't', ?, 1)",
        (mid, '{"steps": [{"id": "rev-1"'),  # cut short: not JSON
    )
    con.commit()
    con.close()
    row = next(p for p in missions.open_plans('"rev-1"') if p["mission"]["id"] == mid)
    assert row["unreadable"] is True and row["plan"] is None


def _store_plan(mid, doc, revision=1):
    import json
    import sqlite3
    import time

    con = sqlite3.connect(missions._db_path())
    con.execute(
        "INSERT INTO mission_plan_revisions "
        "(mission_id, revision, kind, author_kind, reason, document_json, created_at) "
        "VALUES (?,?,?,?,?,?,?)",
        (mid, revision, "authored", "operator", "test", json.dumps(doc), time.time()),
    )
    con.commit()
    con.close()


def test_open_plans_reads_each_missions_latest_plan():
    a = missions.create_mission("two revisions")["id"]
    b = missions.create_mission("one revision")["id"]
    _store_plan(a, {"steps": [], "n": 1}, revision=1)
    _store_plan(a, {"steps": [], "n": 2}, revision=2)
    _store_plan(b, {"steps": [], "n": 7}, revision=1)
    got = {p["mission"]["id"]: p for p in missions.open_plans('"n"')}
    assert got[a]["plan"]["revision"] == 2 and got[a]["plan"]["document"]["n"] == 2
    assert got[b]["plan"]["document"]["n"] == 7
