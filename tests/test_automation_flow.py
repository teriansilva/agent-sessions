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
from agent_sessions import mission_sorties as sorties
from agent_sessions import mission_steps, missions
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
