# ruff: noqa: F811 — the shared fixtures are used by name
"""Any number of connectors, MCP servers and website sign-ins (#3008): there were at most 32, 64
and 50. Each list still answers whole, HQ reaches every entry, and the two bounds that have a
reason (one project's MCP servers, the connector store's size) refuse and change nothing."""

from __future__ import annotations

import asyncio
import copy
import json

import pytest
from fastapi.testclient import TestClient

from agent_sessions import (
    asgi_call,
    ask_orchestrator,
    ask_pages,
    hq_browser,
    hq_web_sites,
    mcp_registry,
    projects,
)
from agent_sessions.connectors import hq, service
from agent_sessions.connectors import store as connectors
from agent_sessions.main import create_app
from agent_sessions.routes import mcp as mcp_routes
from drive_harness import result
from test_ask_mcp import _ask, _result, mcp  # noqa: F401
from test_ask_operations import _project, ai, answer, app, call, calls, live  # noqa: F401
from test_connectors import _ready, forge  # noqa: F401
from test_hq_web import web  # noqa: F401
from test_hq_web_sign_in import body, saved, signs  # noqa: F401


@pytest.fixture
def http(auth_cfg):
    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    form = {"username": "marcus", "password": "hunter2"}
    c.post("/login", data=form, follow_redirects=False, headers={"Origin": auth_cfg.origin})
    return c


# ---- one list in parts ---------------------------------------------------------------------------


def test_a_part_takes_what_fits_and_always_moves_on():
    big = {"x": "y" * ask_pages.PART_CHARS_MAX}
    rows, seen, at = [big, {"a": 1}, big, {"b": 2}, {"c": 3}], [], 0
    while at is not None:
        part = ask_pages.Part(at, len(rows))
        part.reserve(["z" * 100])
        for row in rows[at:]:
            if not part.add(row):
                break
        assert part.rows
        seen += part.rows
        at = part.more().get("next_from")
    assert seen == rows


def test_from_is_a_place_in_a_list():
    assert ask_pages.start({}) == 0 and ask_pages.start({"from": 7}) == 7
    for bad in (-1, True, "3", 1.5):
        assert ask_pages.start({"from": bad}) is None


# ---- connectors ----------------------------------------------------------------------------------


def _many_connectors(n: int) -> list[str]:
    path = connectors.store_path()
    doc = json.loads(path.read_text())
    one = doc["instances"][0]
    doc["instances"] = [{**copy.deepcopy(one), "id": f"c_{i:012x}"} for i in range(n - 1)] + [one]
    path.write_text(json.dumps(doc))
    return [i["id"] for i in doc["instances"]]


def test_any_number_of_connectors_and_hq_reaches_the_last(forge):
    _ready()
    ids = _many_connectors(400)
    ids.append(connectors.add("forgejo")["id"])
    assert [i["id"] for i in service.catalog()["instances"]] == ids

    turn, seen, at, parts = hq.TurnConnectors(), [], 0, 0
    while at is not None:
        out, _ = asyncio.run(hq.list_connectors(turn, at))
        assert len(json.dumps(out)) < ask_orchestrator.TOOL_RESULT_MAX
        seen += [r["connector_index"] for r in out["connectors"]]
        at, parts = out.get("next_from"), parts + 1
    assert seen == list(range(400)) and parts > 1  # the new one isn't set up yet
    found, _ = asyncio.run(
        hq.search(turn, {"connector_index": 399, "query": "flaky", "kind": "issues"})
    )
    assert "untrusted_connector_content" in found


def test_a_connector_store_that_would_not_be_read_again_is_not_written(forge, monkeypatch):
    _ready()
    path = connectors.store_path()
    before = path.read_bytes()
    monkeypatch.setattr(connectors, "STORE_MAX_BYTES", len(before) + 100)
    with pytest.raises(connectors.Refused) as e:
        connectors.add("forgejo")
    assert e.value.code == "too_large" and path.read_bytes() == before
    assert len(connectors.read()["instances"]) == 1


# ---- MCP servers ---------------------------------------------------------------------------------


def _remote(name: str, **extra) -> dict:
    source = {"kind": "remote", "url": "https://mcp.example.test/mcp"}
    return mcp_registry.create({"name": name, "source": source, **extra})


def _many_servers(n: int, **fields) -> None:
    one = _remote("first")
    path = mcp_registry.store_path()
    doc = json.loads(path.read_text())
    doc["servers"] = [
        {**copy.deepcopy(one), "id": f"{i:016x}", "name": f"srv_{i}", **fields} for i in range(n)
    ]
    path.write_text(json.dumps(doc))


@pytest.fixture
def two_projects(monkeypatch):
    kept = {p: type("P", (), {"archived": False})() for p in ("p1", "p2")}
    monkeypatch.setattr(projects, "load", lambda *a, **k: kept)


def test_any_number_of_mcp_servers_in_one_read(mcp, http, two_projects, monkeypatch):
    _many_servers(150)
    new = _remote("one_more")
    reads = []
    real = mcp_registry._variables_records
    monkeypatch.setattr(mcp_registry, "_variables_records", lambda: reads.append(1) or real())
    r = http.get("/api/mcp/servers")
    assert r.status_code == 200, r.text
    rows = r.json()["servers"]
    assert len(rows) == 151 and rows[-1]["id"] == new["id"]
    assert len(reads) == 1


def test_what_a_reader_gets_is_its_own(mcp):
    rec = _remote("docs")
    mcp_registry.read()["servers"][0]["name"] = "changed"
    mcp_registry.list_servers()[0]["name"] = "changed"
    mcp_registry.get(rec["id"])["name"] = "changed"
    assert mcp_registry.get(rec["id"])["name"] == "docs"


def test_a_project_has_room_for_the_servers_an_agent_starts_with(mcp, monkeypatch):
    monkeypatch.setattr(mcp_registry, "PROJECT_SERVERS_MAX", 3)
    monkeypatch.setattr(mcp_registry, "_enable_gate", lambda *a: None)  # not the check's test
    ids = [_remote(f"s{i}")["id"] for i in range(5)]

    def turn_on(sid, where):
        return mcp_registry.set_projects(sid, where, mcp_registry.get(sid)["updated_at"])

    turn_on(ids[0], "all")
    turn_on(ids[1], ["p1"])
    turn_on(ids[2], ["p1", "p2"])
    path = mcp_registry.store_path()
    before = path.read_bytes()
    for where in (["p1"], ["p2", "p1"], "all"):  # p1 has three: its own two and the one for all
        with pytest.raises(mcp_registry.RegistryError, match="at most 3 MCP servers turned on"):
            turn_on(ids[3], where)
    assert path.read_bytes() == before
    turn_on(ids[3], ["p2"])  # p2 had two
    # One switched off makes room, and can't come back while it is taken.
    off = mcp_registry.get(ids[1])
    mcp_registry.update(ids[1], {"enabled": False}, off["updated_at"])
    turn_on(ids[4], ["p1"])
    with pytest.raises(mcp_registry.RegistryError, match="at most 3"):
        mcp_registry.update(ids[1], {"enabled": True}, mcp_registry.get(ids[1])["updated_at"])
    # Everything else about a server in a full project can still be changed.
    rec = mcp_registry.get(ids[4])
    assert mcp_registry.update(ids[4], {"label": "Docs"}, rec["updated_at"])["label"] == "Docs"


def test_hq_reaches_every_mcp_server(live, ai, mcp):
    _project(live, "Atlas")
    _many_servers(130)
    cid = live.new()
    seen, at = [], 0
    while at is not None:
        _, script = _ask(live, ai, calls(("list_mcp_servers", {"from": at})), cid=cid)
        out = _result(script, 1)
        seen += [r["id"] for r in out["servers"]]
        assert out.get("total", 130) == 130 and out["projects"]
        at = out.get("next_from")
    assert seen == [f"{i:016x}" for i in range(130)]
    _, script = _ask(live, ai, calls(("list_mcp_servers", {"from": -1})), cid=cid)
    assert "next_from" in json.dumps(_result(script, 1))


def _large_servers(n: int) -> None:
    """Valid servers whose whole list is more than an in-process read keeps."""
    headers = [{"key": f"X-Team-{i}", "kind": "plain", "value": "v " * 96} for i in range(8)]
    one = _remote("large", settings=headers)
    assert len(one["settings"]) == 8
    _many_servers(n, settings=one["settings"])


def test_a_part_of_the_list_is_bounded_in_bytes_and_all_parts_are_the_list(mcp, http, two_projects):
    _large_servers(640)
    whole = http.get("/api/mcp/servers")
    assert len(whole.content) > asgi_call.RESPONSE_MAX and set(whole.json()) == {"servers"}
    rows, at = [], 0
    while at is not None:
        r = http.get("/api/mcp/servers", params={"from": at})
        assert len(r.content) < asgi_call.RESPONSE_MAX
        part = r.json()
        assert part["servers"] and part["total"] == 640
        rows += part["servers"]
        at = part.get("next_from")
    assert rows == whole.json()["servers"]
    (named,) = http.get("/api/mcp/servers", params={"name": "srv_639"}).json()["servers"]
    assert named == rows[-1]
    assert http.get("/api/mcp/servers", params={"from": 640}).json() == {
        "servers": [],
        "total": 640,
    }
    assert http.get("/api/mcp/servers", params={"from": -1}).status_code == 422


def test_one_part_stops_at_its_bytes(mcp, http, two_projects, monkeypatch):
    _large_servers(5)
    monkeypatch.setattr(mcp_routes, "PART_BYTES_MAX", 1)  # one row is always sent
    part = http.get("/api/mcp/servers", params={"from": 3}).json()
    assert [s["name"] for s in part["servers"]] == ["srv_3"] and part["next_from"] == 4


def test_hq_reaches_the_last_of_many_large_servers_and_knows_a_taken_name(live, ai, mcp):
    _project(live, "Atlas")
    _large_servers(640)
    cid = live.new()
    _, script = _ask(live, ai, calls(("list_mcp_servers", {})), cid=cid)
    first = _result(script, 1)
    assert first["servers"][0]["name"] == "srv_0" and first["total"] == 640
    seen, at = [], 600
    while at is not None:
        _, script = _ask(live, ai, calls(("list_mcp_servers", {"from": at})), cid=cid)
        out = _result(script, 1)
        seen += [r["name"] for r in out["servers"]]
        at = out.get("next_from")
    assert seen == [f"srv_{i}" for i in range(600, 640)]

    def create(name: str) -> dict:
        source = {"kind": "remote", "url": "https://mcp.example.test/mcp"}
        args = {"action": "create", "name": name, "source": source}
        return _result(_ask(live, ai, calls(("propose_mcp", args)), cid=cid)[1], 1)

    assert "srv_639" in json.dumps(create("srv_639"))
    fresh = create("srv_640")
    assert "error" not in fresh, fresh


# ---- websites ------------------------------------------------------------------------------------


def test_any_number_of_websites_and_hq_opens_the_last(live, ai, saved, monkeypatch):
    path = hq_web_sites.path()
    doc = json.loads(path.read_text())
    one = doc["sites"][0]
    doc["sites"] = [
        {**one, "id": f"{i:032x}", "name": f"Site {i:03d}", "url": f"https://s{i}.example/login"}
        for i in range(500)
    ] + [one]
    path.write_text(json.dumps(doc))
    hq_web_sites.save(
        body(revision=doc["revision"], name="One more", url="https://more.example/login")
    )
    assert len(hq_web_sites.view()["sites"]) == 502

    first = calls(("web_site", {}))
    script = ai(first, answer("ok"))
    live.ask(live.new(), "which websites?")
    out = _result(script, 1)
    n = out["next_from"]
    assert out["total"] == 502 and len(out["sites"]) == n < 502
    script = ai(
        call("web_site", {"from": n}, cid="more"), call("web_site", {"site": 501}, cid="open"),
        answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "open the power company")
    rest = result(script, "more")["sites"]
    assert [r["site"] for r in rest] == list(range(n + 1, 503))
    assert rest[-2]["name"] == "Power company"
    assert result(script, "open")["untrusted_website"]["title"] == "Sign in"
    assert hq_browser.SIGN_IN_APPROVED
