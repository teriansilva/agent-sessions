"""HQ sees where a project lives, and a no-op folder add says so (#2503 P1).

* A created project's outcome names the folder picked on its card, so a later step (a clone, a
  command) reads it instead of guessing.
* `list_projects` shows each project's folder read-only; a pick is still the index.
* Adding a folder the project already has is refused at the tap, never "Folder added.".
"""

from __future__ import annotations

import asyncio

from agent_sessions import ask_operations, ask_orchestrator, projects
from test_ask_operations import (  # noqa: F401 — `live` is a fixture
    _card,
    _project,
    _propose_create,
    _propose_project,
    _settled,
    live,
)
from test_ask_orchestrator import ai  # noqa: F401 — fixture


def _decide(a, pid: str, folder: str):
    body = {"decision": "confirm", "inputs": {"folder": folder}}
    return a.c.post(f"/api/ask/proposals/{pid}/decide", json=body, headers=a.hdr)


def test_a_created_projects_outcome_names_its_folder():
    said = ask_operations._created_in({"default_folder": "/home/op/projects/web"})
    assert said == "Project created in /home/op/projects/web."
    assert ask_operations._created_in({"default_folder": ""}) == "Project created."
    assert ask_operations._created_in(None) == "Project created."


def test_the_route_settles_a_create_with_its_outcome(live, ai, tmp_path):  # noqa: F811
    """Through the real route. pytest's own tmp path (pytest-of-<user>/pytest-<n>) reads as
    credential-shaped, so this folder is left out: never a "[withheld]" outcome."""
    cid = _propose_create(live, ai)
    folder = tmp_path / "web"
    folder.mkdir()
    assert _decide(live, _card(live, cid)["action_id"], str(folder)).status_code == 202
    card = _settled(live, cid)
    assert card["state"] == "done" and card["summary"] == "Project created."
    (made,) = [p for p in projects.load().values() if p.name == "web"]
    assert made.default_folder == str(folder)


def test_adding_a_folder_the_project_has_is_refused_and_the_card_stays(live, ai, tmp_path):  # noqa: F811
    have = tmp_path / "web"
    have.mkdir()
    pid = _project(live, "web")
    projects.update(pid, folders=[str(have)], default_folder=str(have))
    cid, _ = _propose_project(live, ai, "add_folder")
    aid = _card(live, cid)["action_id"]
    r = _decide(live, aid, str(have))
    assert r.status_code == 422
    assert "already part of web; nothing changed" in r.text
    assert _card(live, cid)["state"] == "pending"
    assert list(projects.load()[pid].folders) == [str(have)]
    # another folder on the same card still adds
    other = tmp_path / "web-docs"
    other.mkdir()
    assert _decide(live, aid, str(other)).status_code == 202
    card = _settled(live, cid)
    assert card["state"] == "done" and card["summary"] == "Folder added."
    assert list(projects.load()[pid].folders) == [str(have), str(other)]


def test_list_projects_shows_each_folder_and_picks_stay_by_index(monkeypatch):
    monkeypatch.setattr(
        ask_orchestrator.mission_targets,
        "project_options",
        lambda: [
            {"id": "p1", "name": "api", "cwd": "/srv/api"},
        ],
    )

    class _E:
        id, name, archived = "p2", "old", True
        default_folder, folders = "", ("/srv/old",)

    monkeypatch.setattr(projects, "load", lambda *a, **k: {"p2": _E()})
    monkeypatch.setattr(ask_orchestrator, "_last_used", _no_last_used)
    t = ask_orchestrator._Turn.__new__(ask_orchestrator._Turn)
    out, _ = asyncio.run(ask_orchestrator._list_projects(t, {}))
    assert out == {
        "projects": [
            {
                "index": 0,
                "name": "api",
                "folder": "/srv/api",
                "archived": False,
                "can_start_session": True,
            },
            {
                "index": 1,
                "name": "old",
                "folder": "/srv/old",
                "archived": True,
                "can_start_session": False,
            },
        ]
    }
    assert "p1" not in str(out) and "p2" not in str(out)  # ids stay in the turn
    assert [p["id"] for p in t.projects] == ["p1", "p2"]  # the index resolves server-side


async def _no_last_used(turn):
    return {}
