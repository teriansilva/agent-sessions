"""One automation as a flow (#2981 P1a): `GET /api/automations/{id}/flow`.

The steps are the plan a run would start with, or the mission one run started. The mission board's
own read supplies the second, so the flow can't show a state the mission page does not.
"""

from __future__ import annotations

import json
import time

import pytest
from fastapi.testclient import TestClient

import sortie_fixture as fx
import test_mission_rework as rework
from agent_sessions import automation_flow, mission_steps, missions
from agent_sessions import mission_sorties as sorties
from agent_sessions.actions import registry
from agent_sessions.main import create_app
from agent_sessions.routes import automations as routes
from test_playbook_review import setup  # noqa: F401 — the fixture
from test_run_playbook import (  # noqa: F401 — the fixtures
    _action,
    _config,
    _execute,
    _loop_on,
    _made,
    _manual_run,
    api,
    world,
)

DAILY = {"kind": "schedule", "cadence": {"kind": "daily", "time": "07:00"}, "tz": "UTC"}


def _tell_hq(text: str = "Check the backups") -> str:
    cfg = {
        "name": "Reminder",
        "trigger": DAILY,
        "action": {"kind": "tell_hq", "message": {"text": text}},
        "policy": {},
    }
    return routes._create(cfg)["id"]


def test_the_plan_a_run_would_start_with(world):  # noqa: F811
    out = routes._flow(_made(_config(_action(world["pid"]), DAILY)), None)
    assert out["source"] == "plan" and out["reason"] is None
    assert out["run"] is None and out["mission"] is None
    a = out["automation"]
    assert a["state"] == "enabled" and a["trigger"] == DAILY
    assert a["action"] == {
        "kind": "plugin",
        "id": "run_playbook",
        "label": registry.get("run_playbook").manifest.label,
        "plugin": "run_playbook",
        "start": "approval",
    }
    assert [(s["id"], s["actor"], s["after"]) for s in out["steps"]] == [
        ("o1.review", "agent", []),
        ("o1.fix", "agent", ["o1.review"]),
        ("o1.merge", "operator", ["o1.fix"]),
    ]
    assert {s["derived"] for s in out["steps"]} == {"planned"}
    team = {s["id"]: s["assignment"]["specialist"] for s in out["steps"] if s["assignment"]}
    assert team == fx.TEAM
    assert [o["title"] for o in out["objectives"]] == ["Review a pull request"]
    assert missions.list_missions()["total"] == 0, "looking starts nothing"


def test_a_run_shows_the_mission_it_started_as_the_board_does(world):  # noqa: F811
    aid = _made(_config(_action(world["pid"])))
    run = _execute(_manual_run(aid))["run"]
    out = routes._flow(aid, run["id"])
    assert out["source"] == "run" and out["run"]["id"] == run["id"]
    assert out["mission"]["id"] == run["mission_id"] and out["mission"]["state"] == "planned"
    board = mission_steps.view_sync(run["mission_id"])
    assert [(s["id"], s["derived"], s["why_not"], s["runs"]) for s in out["steps"]] == [
        (s["id"], s["derived"], s["why_not"], s["runs"]) for s in board["steps"]
    ]
    assert [r["id"] for r in out["runs"]] == [run["id"]] and out["total_runs"] == 1


def test_a_run_of_another_automation_is_not_found(api, world):  # noqa: F811
    client, _hdr = api
    aid, other = _made(_config(_action(world["pid"]))), _tell_hq()
    run = _execute(_manual_run(aid))["run"]["id"]
    assert client.get(f"/api/automations/{other}/flow", params={"run": run}).status_code == 404
    assert client.get(f"/api/automations/{aid}/flow", params={"run": "nope"}).status_code == 404
    assert client.get("/api/automations/nope/flow").status_code == 404


def test_the_read_needs_a_login_and_is_never_cached(api, auth_cfg, world):  # noqa: F811
    client, _hdr = api
    url = f"/api/automations/{_tell_hq()}/flow"
    anon = TestClient(create_app(auth_cfg), base_url="https://testserver")
    assert anon.get(url).status_code == 401
    r = client.get(url)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"


def test_an_automation_without_a_mission_has_no_steps_and_leaks_no_message(world):  # noqa: F811
    out = routes._flow(_tell_hq("the door code is 4711"), None)
    assert out["steps"] == [] and out["reason"] is None
    assert out["automation"]["action"]["id"] == "tell_hq"
    assert set(out["automation"]["action"]) == {"kind", "id", "label"}
    assert "4711" not in json.dumps(out)


def test_a_procedure_that_cannot_be_read_says_why_and_keeps_the_rest(world, monkeypatch):  # noqa: F811
    aid = _made(_config(_action(world["pid"])))

    def gone(*_a):
        raise sorties.SortieError("the deployment record can't be read right now", transient=True)

    monkeypatch.setattr(sorties, "_snapshot", gone)
    out = routes._flow(aid, None)
    assert out["steps"] == [] and "can't be read right now" in out["reason"]
    assert out["automation"]["name"] == "Review every PR" and out["automation"]["blocks"]


def test_a_team_that_no_longer_fits_still_shows_the_steps(world):  # noqa: F811
    doc, why = sorties.preview(world["pid"], "review", {"o1.review": fx.TEAM["o1.review"]})
    assert len(doc["steps"]) == 3 and "must name exactly" in why
    assert all(s["envelope"]["assignment"] is None for s in doc["steps"])


def test_a_deleted_missions_run_says_so(world, monkeypatch):  # noqa: F811
    aid = _made(_config(_action(world["pid"])))
    run = _execute(_manual_run(aid))["run"]
    monkeypatch.setattr(missions, "get_mission", lambda *_a, **_k: None)
    out = routes._flow(aid, run["id"])
    assert out["steps"] == [] and "unknown mission" in out["reason"] and out["mission"] is None


@pytest.mark.parametrize("ahead", [-60, 3600])
def test_an_expired_automation_reads_expired(world, ahead):  # noqa: F811
    aid = _made(_config(_action(world["pid"]), expires_at=time.time() + 7200))
    row = routes.store.get(aid)
    row["config"]["policy"]["expires_at"] = time.time() + ahead
    with routes.store.activity_reader() as activity:
        nxt = routes._next_run(row, activity)
    assert routes._state(row, time.time(), nxt) == ("expired" if ahead < 0 else "enabled")


@pytest.mark.parametrize("known", registry.actions(), ids=lambda a: a.manifest.id)
def test_every_gallery_action_is_named_by_its_manifest(known):
    """An action added to the gallery appears in the flow under its own name, with no list here."""
    aid = known.manifest.id
    stored = {"kind": aid}
    if aid not in registry.builtin_kinds():
        stored = {"kind": "plugin", "plugin": aid, "inputs": {"start": "approval"}}
    out = routes._flow_action({"action": stored})
    assert (out["id"], out["label"]) == (aid, known.manifest.label)


def _ran(step, episode, state, at, ended=None, ref=None):
    return {
        "step_id": step,
        "episode": episode,
        "state": state,
        "created_at": at,
        "updated_at": ended or at,
        "ended_at": ended,
        "rework_ref": ref,
        "detail": "in /srv/secret-folder",
    }


def test_the_history_is_the_records_in_order_and_names_no_detail():
    run = {"steps": [{"seq": 1, "at": 1.0, "step": "claimed", "detail": "4711"}]}
    ran = [
        _ran("o1.fix", 1, "done", 2.0, 5.0),
        _ran("o1.review", 1, "refused", 5.5, 5.5),
        _ran("o1.review", 2, "failed", 6.0, 8.0),
        _ran("o1.fix", 2, "running", 9.0, ref="o1.review#1"),
    ]
    got = automation_flow._history(run, ran)
    assert [(e["at"], e["step"], e["event"], e["episode"]) for e in got["history"]] == [
        (1.0, None, "claimed", None),
        (2.0, "o1.fix", "started", 1),
        (5.0, "o1.fix", "done", 1),
        (5.5, "o1.review", "refused", 1),
        (6.0, "o1.review", "started", 2),
        (8.0, "o1.review", "failed", 2),
        (9.0, "o1.fix", "started", 2),
    ]
    assert "4711" not in json.dumps(got) and "secret-folder" not in json.dumps(got)


def test_a_long_history_keeps_the_newest_and_counts_the_rest():
    ran = [_ran("o1.fix", n, "running", float(n)) for n in range(1, automation_flow.HISTORY + 4)]
    got = automation_flow._history({"steps": []}, ran)
    assert len(got["history"]) == automation_flow.HISTORY and got["history_omitted"] == 3
    assert got["history"][-1]["episode"] == automation_flow.HISTORY + 3


def test_only_the_step_the_rework_names_was_returned():
    steps = [
        {"id": "o1.fix", "rework_edge": None},
        {"id": "o1.test", "rework_edge": None},
        {"id": "o1.review", "rework_edge": {"to": "o1.fix"}},
    ]
    ran = [_ran(s, 2, "running", 1.0, ref="o1.review#1") for s in ("o1.fix", "o1.test")]
    back = {s["id"]: automation_flow._returned_by(s["id"], steps, ran) for s in steps}
    assert back == {"o1.fix": "o1.review", "o1.test": None, "o1.review": None}
    # Started again by the operator: no rework is recorded, so none is shown.
    assert (
        automation_flow._returned_by("o1.fix", steps, [_ran("o1.fix", 3, "running", 2.0)]) is None
    )


def test_a_real_run_has_its_own_steps_in_the_history(world):  # noqa: F811
    aid = _made(_config(_action(world["pid"])))
    run = _execute(_manual_run(aid))["run"]
    out = routes._flow(aid, run["id"])
    assert [e["event"] for e in out["history"]] == [
        s["step"] for s in routes.store.get_run(run["id"])["steps"]
    ]
    assert out["history"] and all(s["returned_by"] is None for s in out["steps"])


def test_a_real_rework_shows_the_way_back_and_its_events(world):  # noqa: F811
    """The rework itself consumed the round and the operator's launch took the reopen."""
    mid, doc = rework._at_review()
    rework._consume(mid, doc, 1)
    before = automation_flow.of_run({"mission_id": mid, "steps": []})
    assert all(s["returned_by"] is None for s in before["steps"])
    rework._claim(mid, rework.TO, "operator", None)
    out = automation_flow.of_run({"mission_id": mid, "steps": []})
    assert {s["id"]: s["returned_by"] for s in out["steps"] if s["returned_by"]} == {
        rework.TO: rework.SRC
    }
    last = out["history"][-1]
    assert (last["step"], last["event"], last["episode"]) == (rework.TO, "started", 2)
