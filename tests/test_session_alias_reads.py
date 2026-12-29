"""Bulk session reads resolve live physical aliases once per request (#2747)."""

from collections import UserDict
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from fastapi.testclient import TestClient

from agent_sessions import (
    agent_reports,
    engines,
    lineage,
    metadata,
    projects,
    session_clusters,
    session_index,
    transcript,
)
from agent_sessions.main import create_app
from agent_sessions.routes import sessions
from agent_sessions.scanner import Session


@pytest.fixture
def api(auth_cfg, tmp_home, monkeypatch):
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    response = client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert response.status_code == 303
    monkeypatch.setattr(sessions, "_running_state", lambda: (frozenset(), True))
    monkeypatch.setattr(sessions, "_api_activity", lambda: (frozenset(), frozenset(), True))
    return client


def _walk(n):
    return [
        Session(
            engine="codex",
            uuid=f"00000000-0000-4000-8000-{i:012d}",
            cwd="/work",
            last_mtime=1000 - i,
            first_user_message=f"Workshop {i}",
            archived=False,
        )
        for i in range(n)
    ]


def _get(api, path):
    response = api.get(path)
    assert response.status_code == 200, response.text[:200]
    return response.json()


@pytest.mark.parametrize("size", [8, 128])
@pytest.mark.parametrize(
    "path", ["/api/sessions?project=/work", "/api/sessions?q=workshop", "/api/projects"]
)
def test_one_alias_pass_for_a_whole_list(api, monkeypatch, size, path):
    """Count both traversals of the input and comparisons inside any copy of it."""
    walk = _walk(size)
    projects.create("Work", folders=["/work"])
    monkeypatch.setattr(engines, "scan_all", lambda: walk)
    comparisons = 0

    class RealKey(str):
        __hash__ = str.__hash__

        def __eq__(self, other):
            nonlocal comparisons
            comparisons += 1
            return super().__eq__(other)

    class Aliases(UserDict):
        traversals = 0

        def __iter__(self):
            self.traversals += 1
            return super().__iter__()

    source = Aliases({f"codex:new-{s.uuid}": RealKey(engines.session_key(s)) for s in walk})
    load = Mock(return_value=source)
    snapshot = Mock(wraps=engines.alias_snapshot)
    monkeypatch.setattr(engines, "alias_snapshot", snapshot)
    monkeypatch.setattr(metadata, "load_aliases", load)
    page = _get(api, path)
    if path == "/api/projects":
        assert page["projects"][0]["session_count"] == size
    else:
        assert page["total"] == size
    assert load.call_count == snapshot.call_count == 1
    assert source.traversals == 1
    # Metadata, model, activity, mission, room, cluster, report and origin can each
    # look up every row. Scanning even a copied map once per row is quadratic.
    assert 0 < comparisons <= 12 * size


def test_project_picker_skips_the_alias_index_and_walk(api, monkeypatch):
    project = projects.create("Work")
    for owner, name in (
        (metadata, "load_aliases"),
        (engines, "alias_snapshot"),
        (engines, "scan_all_cached"),
    ):
        monkeypatch.setattr(owner, name, Mock(side_effect=AssertionError(name)))
    assert _get(api, "/api/projects?counts=0") == {"projects": [project.as_dict()]}


def test_complete_project_and_indexed_search_results_match_plain_aliases(api, monkeypatch):
    walk = _walk(6)
    monkeypatch.setattr(engines, "scan_all", lambda: walk)
    keys = [engines.session_key(s) for s in walk]
    phys = [f"codex:new-{s.uuid}" for s in walk]
    aliases = dict(zip(phys, keys, strict=True))
    aliases["duplicate"] = keys[0]
    monkeypatch.setattr(metadata, "load_aliases", lambda: aliases)
    pid = projects.create("Chosen").id
    meta = metadata.SessionMeta
    index = {
        keys[0]: meta(title="Renamed", project_id=pid),
        phys[0]: meta(title="Old name", model_requested="first-model"),
        "duplicate": meta(model_requested="wrong-model"),
        phys[1]: meta(title="Physical title", project_id=pid),
        phys[2]: meta(project_id=pid),
        phys[3]: meta(project_id=pid, archived=True),
        keys[4]: meta(model_requested="default"),
        phys[4]: meta(model_requested="overridden"),
    }
    monkeypatch.setattr(metadata, "load", lambda: index)
    lineage.link(keys[5], keys[0], "launch")
    cid = session_clusters.create(pid, "Build")["id"]
    session_clusters.place(phys[1], cid, pid)
    mission = {"id": "msn_0123456789ab", "title": "Release", "state": "running"}
    bot = {"id": "room", "title": "Room", "nickname": "Bot", "archived": False, "specialist": None}
    report = {"state": "progress", "summary": "Checking", "at": 1000.0}
    monkeypatch.setattr(sessions.missions, "active_membership_rows", lambda: {phys[0]: mission})
    monkeypatch.setattr(sessions.rooms, "bot_rooms", lambda: {phys[1]: bot})
    monkeypatch.setattr(agent_reports, "latest_notes", lambda: {phys[0]: report})
    monkeypatch.setattr(sessions.automations_store, "launched_among", lambda ids: {phys[2]} & ids)
    monkeypatch.setattr(sessions, "_running_state", lambda: (frozenset({phys[0]}), True))
    monkeypatch.setattr(sessions, "time", SimpleNamespace(time=lambda: 1002.0))
    monkeypatch.setattr(sessions.webterm, "get_last_output_at", {phys[0]: 1000.0}.get)
    monkeypatch.setattr(transcript, "growth_mark", lambda *_: 1)
    monkeypatch.setattr(
        transcript, "full_turns", lambda *_: [transcript.Turn("user", "Inspect granite")]
    )
    assert session_index.refresh_pass(walk)["indexed"] == len(walk)

    def responses():
        return (
            _get(api, f"/api/sessions?project={pid}&origin=operator"),
            _get(api, "/api/sessions?q=granite&origin=operator&room=hide"),
            _get(api, "/api/projects"),
        )

    with patch.object(engines, "alias_snapshot", lambda loaded: loaded):
        expected = responses()
    project, search, counts = responses()
    assert (project, search, counts) == expected
    assert project["origin_hidden"]["count"] == 1
    assert counts["projects"][0]["session_count"] == 3
    first, second = project["sessions"]
    assert first["title"] == "Renamed" and first["model_requested"] == "first-model"
    assert first["running"] and first["working"] and first["last_output_at"] == 1000.0
    assert first["mission"] == mission and first["agent_report"] == report
    assert first["child_count"] == 1
    assert second["title"] == "Physical title"
    assert second["cluster"]["id"] == cid and second["room"]["nickname"] == "Bot"
    assert search["search"]["mode"] == "index"
    assert [r["id"] for r in search["sessions"]] == [keys[0], keys[4]]
    assert search["sessions"][0]["match"]["tier"] == "conversation"
    assert search["sessions"][1]["model_requested"] is None


def test_a_pinned_walk_does_not_pin_the_aliases(api, monkeypatch):
    walk = _walk(1)
    scan = Mock(return_value=walk)
    monkeypatch.setattr(engines, "scan_all", scan)
    key = engines.session_key(walk[0])
    old, new = "codex:new-old", "codex:new-next"
    metadata.patch(old, title="Original")
    metadata.patch(new, title="Updated")
    metadata.set_alias(old, key)
    first = _get(api, "/api/sessions?snapshot=new")
    assert first["sessions"][0]["title"] == "Original"
    metadata.set_alias(old, "codex:another")
    metadata.set_alias(new, key)
    second = _get(api, f"/api/sessions?snapshot={first['snapshot']}")
    assert second["sessions"][0]["title"] == "Updated"
    assert scan.call_count == 1
