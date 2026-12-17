"""One bounded Overview projection through the authenticated list pipeline (#2681)."""

import asyncio
import threading
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from agent_sessions import engines, lineage, metadata, prefs, projects
from agent_sessions.main import create_app
from agent_sessions.routes import sessions
from agent_sessions.scanner import Session

_PATH = "/api/sessions"
_FIRST = {"limit": 200, "offset": 0, "archived": 0, "snapshot": "new"}
_MAP = {**_FIRST, "overview": 1}


def _login(client, cfg):
    response = client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert response.status_code == 303


@pytest.fixture
def api(auth_cfg, tmp_home, monkeypatch):
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    _login(client, auth_cfg)
    monkeypatch.setattr(sessions, "_running_state", lambda: (frozenset(), True))
    monkeypatch.setattr(sessions, "_api_activity", lambda: (frozenset(), frozenset(), True))
    return client


def _session(n, cwd="/work", *, archived=False):
    return Session(
        engine="codex",
        uuid=f"00000000-0000-4000-8000-{n:012d}",
        cwd=cwd,
        last_mtime=1_000.0 + n,
        first_user_message=f"session {n}",
        archived=archived,
        created_at=1_000.0 + n,
    )


def _read(api, params):
    response = api.get(_PATH, params=params)
    assert response.status_code == 200, response.text[:200]
    return response.json()


@pytest.mark.parametrize("size", [0, 4000, 4001])
def test_one_projection_and_encoding_in_the_same_worker(api, monkeypatch, size):
    walk = [_session(n) for n in range(size)]
    monkeypatch.setattr(engines, "scan_all_cached", lambda: walk)
    monkeypatch.setattr(engines, "scan_all_pinned", lambda *_: pytest.fail("unexpected pin"))
    project, render = lineage.project, sessions.JSONResponse.render
    calls = []

    def record(stage):
        with pytest.raises(RuntimeError):
            asyncio.get_running_loop()
        calls.append((stage, threading.get_ident()))

    def counted(rows):
        record("project")
        return project(rows)

    def encoded(response, content):
        if isinstance(content, dict) and "sessions" in content:
            record("encode")
        return render(response, content)

    monkeypatch.setattr(lineage, "project", counted)
    monkeypatch.setattr(sessions.JSONResponse, "render", encoded)
    resolve, load = Mock(wraps=projects.resolve), Mock(wraps=projects.load)
    monkeypatch.setattr(projects, "resolve", resolve)
    monkeypatch.setattr(projects, "load", load)
    page = _read(api, _MAP)
    assert [stage for stage, _ in calls] == ["project", "encode"]
    assert calls[0][1] == calls[1][1]
    assert load.call_count == 1  # shared by scope and facets
    assert resolve.call_count == int(size > 0)  # all sessions have identical arguments
    assert page["total"] == size
    assert page["overview_partial"] is (size > 4000)
    assert page["next_offset"] is None and "snapshot" not in page
    assert [row["uuid"] for row in page["sessions"]] == [s.uuid for s in reversed(walk)][:4000]


def test_overview_matches_both_pinned_pages_and_rechecks_scope(api, tmp_home, monkeypatch):
    root = tmp_home / "repo"
    root.mkdir()
    cwd, excluded = str(root), str(root / "private")
    prefs.set_project_roots([cwd])
    prefs.set_folder_exclusions([excluded])
    rows = [_session(n, cwd, archived=n == 2) for n in range(1, 211)]
    rows[3] = _session(4, str(tmp_home / "outside"))
    rows[4] = _session(5, excluded)
    monkeypatch.setattr(engines, "scan_all", lambda: rows)

    def key(n):
        return engines.session_key(rows[n - 1])

    # Same cwd, several different project bindings and legacy names. The reconciled
    # favorite is pinned to the head even though its activity is the oldest.
    projects.ensure_alias_migration([])
    assigned = projects.create("Assigned")
    physical = f"codex:new-{rows[0].uuid}"
    monkeypatch.setattr(metadata, "load_aliases", lambda: {physical: key(1)})
    index = {
        physical: metadata.SessionMeta(sticky=True, project_id=assigned.id),
        key(2): metadata.SessionMeta(archived=False),
        key(3): metadata.SessionMeta(archived=True),
        key(5): metadata.SessionMeta(project_id=assigned.id),  # exclusion beats curation
        key(6): metadata.SessionMeta(intervention_required=True),
        key(7): metadata.SessionMeta(project_alias="Alpha"),
        key(8): metadata.SessionMeta(project_alias="Beta"),
    }
    monkeypatch.setattr(metadata, "load", lambda: index)
    monkeypatch.setattr(sessions, "_running_state", lambda: (frozenset([physical]), True))
    lineage.link(key(6), key(1), "launch")
    lineage.link(key(5), key(1), "launch")  # excluded children cannot contribute
    first = _read(api, _FIRST)
    assert first["next_offset"] == 200 and "overview_partial" not in first
    second = _read(api, {**_FIRST, "offset": 200, "snapshot": first["snapshot"]})
    page = _read(api, _MAP)
    assert page["sessions"] == first["sessions"] + second["sessions"]
    assert page["total"] == 206 and not page["overview_partial"]
    assert page["facets"] == first["facets"]
    assert page["live_total"] == first["live_total"] == 1
    assert page["newest"] == first["newest"]
    main = page["sessions"][0]
    assert main["id"] == key(1) and main["project"]["id"] == assigned.id
    assert main["child_count"] == 1 and main["attention"] == [key(6)]
    by_id = {r["id"]: r for r in page["sessions"]}
    assert key(2) in by_id and not by_id.keys() & {key(i) for i in (3, 4, 5, 6)}
    assert by_id[key(7)]["project"]["name"] == "Alpha"
    assert by_id[key(8)]["project"]["name"] == "Beta"
    prefs.set_folder_exclusions([cwd])
    assert _read(api, _MAP)["total"] == 0


def test_overview_is_only_the_fixed_unfiltered_first_page(api, monkeypatch):
    monkeypatch.setattr(engines, "scan_all_cached", lambda: pytest.fail("unexpected scan"))
    for name, value in {
        "limit": 20,
        "offset": 1,
        "archived": 1,
        "snapshot": "stale",
        "q": "word",
        "project": "any",
        "engine": "codex",
        "mission": "any",
        "cluster": "none",
        "tag": "blue",
        "running": "live",
        "candidates": 1,
        "origin": "operator",
        "room": "hide",
        "specialist": "writer",
        "runtime": "api",
    }.items():
        assert api.get(_PATH, params={**_MAP, name: value}).status_code == 422, name
    assert api.get(_PATH, params=[*_MAP.items(), ("limit", 200)]).status_code == 422
    assert api.get(_PATH, params={"overview": 1}).status_code == 422
    assert api.get(_PATH, params={"limit": 201}).status_code == 422
    assert api.get(_PATH, params={**_MAP, "limit": 4000}).status_code == 422


def test_overview_keeps_login_and_forced_password_change_gates(auth_cfg, tmp_home, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_FORCE_PASSWORD_CHANGE", "1")
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    assert client.get(_PATH, params=_MAP).status_code == 401
    _login(client, auth_cfg)
    assert client.get(_PATH, params=_MAP).status_code == 403
