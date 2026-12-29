"""HQ routes work to the right project (#2728, epic #2494 P2), slice 1.

* A project says what HQ sends it (``handles``) and keeps the topics learned from the Commander's
  answers (``learned``); both are bounded, read fail-soft, and only the Commander writes them: the
  PATCH refuses them in-process.
* ``route_options`` is HQ's routing read: ``list_projects``'s rows and indexes, each with its
  declaration and the API sessions HQ drives in it. Server facts and Commander-written text only
  (no session title), so it is trusted and never taints a turn.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures

from __future__ import annotations

import asyncio
import json
import uuid

import pytest

from agent_sessions import (
    asgi_call,
    ask_drive,
    ask_orchestrator,
    hq_routing,
    mission_structured,
    projects,
    session_driver,
)
from test_ask_operations import live  # noqa: F401 — fixture
from test_hq_authority import _operator

RENT = "Receipts, bank exports, meter photos and letters for the rental house."


def _make(tmp_path, name: str) -> str:
    folder = tmp_path / name
    folder.mkdir()
    return projects.create(name, folders=[str(folder)], default_folder=str(folder)).id


# ---- the declaration ----------------------------------------------------------------------------


def test_handles_are_folded_bounded_and_cleared(tmp_path):
    pid = _make(tmp_path, "rent")
    p = projects.update(pid, handles="  Receipts,\n\n bank   exports  ")
    assert p.handles == "Receipts, bank exports"
    assert p.as_dict()["handles"] == "Receipts, bank exports" and p.as_dict()["learned"] == []
    with pytest.raises(projects.ProjectError) as e:
        projects.update(pid, handles="x" * (projects.HANDLES_MAX + 1))
    assert e.value.status == 422
    with pytest.raises(projects.ProjectError):
        projects.update(pid, handles="bell\x07")  # refused, never stripped
    with pytest.raises(projects.ProjectError):
        projects.update(pid, handles=["not", "text"])
    assert projects.load()[pid].handles == "Receipts, bank exports"  # nothing written by a refusal
    assert projects.update(pid, handles="").handles == ""
    assert "handles" not in json.loads(projects._default_path().read_text())["projects"][pid]


def test_a_damaged_declaration_reads_as_nothing(tmp_path):
    pid = _make(tmp_path, "rent")
    path = projects._default_path()
    data = json.loads(path.read_text())
    data["projects"][pid]["handles"] = {"not": "text"}
    data["projects"][pid]["learned"] = [
        {"id": "lr-000000000001", "about": "old", "at": 1.0},
        {"id": "lr-000000000002", "about": "new", "at": 2.0},
        {"id": "lr-000000000002", "about": "duplicate id", "at": 3.0},
        {"id": "bad", "about": "bad id", "at": 4.0},
        {"id": "lr-000000000003", "about": "", "at": 5.0},
        "not an entry",
    ]
    path.write_text(json.dumps(data))
    p = projects.load()[pid]
    assert p.handles == ""
    assert [e["about"] for e in p.learned] == ["new", "old"]  # newest first, well-formed only


def test_forget_learned_removes_one_and_repeats_are_harmless(tmp_path):
    pid = _make(tmp_path, "rent")
    path = projects._default_path()
    data = json.loads(path.read_text())
    data["projects"][pid]["learned"] = [
        {"id": "lr-0000000000aa", "about": "swb contracts", "at": 2.0},
        {"id": "lr-0000000000bb", "about": "water meters", "at": 1.0},
    ]
    path.write_text(json.dumps(data))
    p = projects.update(pid, forget_learned="lr-0000000000aa")
    assert [e["about"] for e in p.learned] == ["water meters"]
    assert projects.update(pid, forget_learned="lr-0000000000aa").learned == p.learned
    assert projects.update(pid, forget_learned="lr-0000000000bb").learned == ()
    with pytest.raises(projects.ProjectError) as e:
        projects.update(pid, forget_learned="../x")
    assert e.value.status == 422


def test_the_commander_writes_it_and_hq_never_can(live, tmp_path):
    pid = _make(tmp_path, "rent")
    r = live.c.patch(f"/api/projects/{pid}", json={"handles": RENT}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["handles"] == RENT
    for body in ({"handles": "everything"}, {"forget_learned": "lr-0000000000aa"}):
        r = asyncio.run(
            asgi_call.call(live.app, _operator(live), "PATCH", f"/api/projects/{pid}", body)
        )
        assert r.status == 403, body
    assert projects.load()[pid].handles == RENT
    # HQ's own project changes through the same route are unchanged.
    r = asyncio.run(
        asgi_call.call(live.app, _operator(live), "PATCH", f"/api/projects/{pid}", {"name": "Rent"})
    )
    assert r.status == 200 and projects.load()[pid].name == "Rent"


# ---- route_options ------------------------------------------------------------------------------


def _turn(cid: str = "c" * 32) -> ask_orchestrator._Turn:
    t = ask_orchestrator._Turn.__new__(ask_orchestrator._Turn)
    t.cid = cid
    t.keys = set()
    t.projects = None
    t.operator = object()
    t.app = object()
    t.last_used = {}
    return t


@pytest.fixture
def world(tmp_path, monkeypatch):
    """Two projects, one that says what it handles and has learned a topic; HQ drives two API
    sessions in it (one from this conversation, one from another) and one in a third project."""
    rent, api = _make(tmp_path, "rent"), _make(tmp_path, "api")
    projects.update(rent, handles=RENT)
    path = projects._default_path()
    data = json.loads(path.read_text())
    data["projects"][rent]["learned"] = [
        {"id": "lr-0000000000aa", "about": "swb contracts", "at": 2.0}
    ]
    path.write_text(json.dumps(data))
    keys = {n: f"claude-api:{uuid.uuid4()}" for n in ("here", "other", "api", "archived")}
    rows = {
        keys["here"]: {"project": {"kind": "project", "id": rent}, "working": False,
                       "last_mtime": 0, "title": "AGENT TITLE"},
        keys["other"]: {"project": {"kind": "project", "id": rent}, "working": True,
                        "last_mtime": 0, "title": "AGENT TITLE"},
        keys["api"]: {"project": {"kind": "project", "id": api}, "working": False,
                      "last_mtime": 0, "title": "AGENT TITLE"},
        keys["archived"]: {"project": {"kind": "project", "id": api}, "archived": True},
    }  # fmt: skip
    driven = [
        (keys["here"], "here"),
        (keys["other"], "other"),
        (keys["api"], "here"),
        (keys["archived"], "here"),
    ]
    monkeypatch.setattr(hq_routing, "_hq_driven", lambda cid: driven)
    asked: list[str] = []

    async def fake_call(app, operator, method, path, body, **kw):
        asked.append(f"{method} {path}")
        key = path.rsplit("/", 1)[1]
        return asgi_call.Response(200, rows[key])

    monkeypatch.setattr(asgi_call, "call", fake_call)

    async def no_last(turn):
        return {}

    monkeypatch.setattr(ask_orchestrator, "_last_used", no_last)
    return {"rent": rent, "api": api, "keys": keys, "asked": asked}


def test_route_options_shows_what_each_project_takes_and_the_sessions_hq_drives(world):
    t = _turn()
    out, _ = asyncio.run(hq_routing.route_options(t, {}))
    by_name = {r["name"]: r for r in out["projects"]}
    rent = by_name["rent"]
    assert rent["handles"] == RENT and rent["learned"] == ["swb contracts"]
    assert {(s["key"], s["driven"], s["working"]) for s in rent["sessions"]} == {
        (world["keys"]["here"], "here", False),
        (world["keys"]["other"], "other", True),
    }
    assert [s["key"] for s in by_name["api"]["sessions"]] == [world["keys"]["api"]]
    assert "handles" not in by_name["api"] and "learned" not in by_name["api"]
    # Server facts and the Commander's words only: no title, no project id, no folder.
    text = json.dumps(out)
    assert "AGENT TITLE" not in text and world["rent"] not in text and "folder" not in text
    assert world["keys"]["archived"] not in text
    # Its keys may be acted on this turn, and its indexes are list_projects' indexes.
    assert world["keys"]["here"] in t.keys and world["keys"]["other"] in t.keys
    listed, _ = asyncio.run(ask_orchestrator._list_projects(_turn(), {}))
    assert [(r["index"], r["name"]) for r in listed["projects"]] == [
        (r["index"], r["name"]) for r in out["projects"]
    ]
    assert [p["id"] for p in t.projects][rent["index"]] == world["rent"]
    # list_projects shows the declaration too.
    assert {r["name"]: r.get("handles") for r in listed["projects"]}["rent"] == RENT


def test_route_options_is_a_trusted_read():
    assert "route_options" in ask_orchestrator.TRUSTED_READS
    assert ask_orchestrator.TOOLS["route_options"].kind == "read"
    assert "list_projects" in ask_orchestrator.TRUSTED_READS


def test_a_large_result_is_cut_and_says_so():
    rows = [
        {
            "index": i,
            "name": f"p{i}",
            "handles": "h" * projects.HANDLES_MAX,
            "learned": ["t" * projects.ABOUT_MAX] * projects.LEARNED_MAX,
            "sessions": [{"key": f"claude-api:{uuid.uuid4()}", "driven": "here"}] * 3,
        }
        for i in range(40)
    ]
    out = hq_routing._fit({"projects": rows, "note": "n"}, 12_000)
    assert out["cut"] is True and len(json.dumps(out)) <= 12_000
    assert [r["index"] for r in out["projects"]] == list(range(40))  # no project row dropped
    small = {"projects": [{"index": 0, "name": "a", "handles": "x"}], "note": "n"}
    assert hq_routing._fit(small, 12_000) == small


def test_only_sessions_hq_drives_are_offered(monkeypatch):
    k = {n: f"claude-api:{uuid.uuid4()}" for n in ("here", "other", "mine", "mission", "term")}
    recs = {
        k["here"]: {"who": "hq", "cid": "c" * 32, "since": 3.0},
        k["other"]: {"who": "hq", "cid": "d" * 32, "since": 2.0},
        k["mine"]: {"who": "commander", "cid": "c" * 32, "since": 4.0},
        k["mission"]: {"who": "hq", "cid": "c" * 32, "since": 5.0},
        k["term"]: {"who": "hq", "cid": "c" * 32, "since": 6.0},
    }
    monkeypatch.setattr(session_driver, "records", lambda: recs)
    monkeypatch.setattr(mission_structured, "is_api_key", lambda key: key != k["term"])

    def views(keys):
        out = {}
        for key in keys:
            r = recs[key]
            who = "mission" if key == k["mission"] else r["who"]
            out[key] = {"who": who, "cid": r["cid"], "generation": 1}
        return out

    monkeypatch.setattr(session_driver, "views", views)
    assert ask_drive._relation({"who": "hq", "cid": "c" * 32}, "c" * 32) == "here"
    assert hq_routing._hq_driven("c" * 32) == [(k["here"], "here"), (k["other"], "other")]
