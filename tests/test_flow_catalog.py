"""Everything that can become a node in a flow (#3010): `GET /api/flows/nodes`.

On the real stores: a deployed playbook, a fake Telegram, the tool server registry, the webhook,
automation and specialist stores. Each part must appear because it exists, say why it can't be used,
and never carry a secret, a recipient or a folder.
"""

from __future__ import annotations

import json
import sqlite3
import time

import pytest

from agent_sessions import automations as model
from agent_sessions import (
    automations_store,
    engines,
    flow_catalog,
    mcp_registry,
    model_grades,
    projects,
    specialists,
    specialists_store,
    webhooks,
)
from agent_sessions.actions import manifest as mf
from agent_sessions.actions import plugins, registry
from agent_sessions.connectors import candidates
from agent_sessions.connectors import store as connectors
from agent_sessions.playbooks import schema
from agent_sessions.routes import automations as routes
from agent_sessions.routes import flows
from test_connectors_messengers import (  # noqa: F401 — the fixture
    TG_TOKEN,
    _save,
    _telegram,
    fakes,
    run,
)
from test_playbook_review import setup  # noqa: F401 — the fixture
from test_run_playbook import _loop_on, world  # noqa: F401 — the fixtures
from test_specialists import LIB, _body, _client, _login, startable  # noqa: F401 — the fixture


def _read(pid: str | None = None) -> tuple[dict, dict]:
    """``(nodes by type, sources by id)``."""
    out = flow_catalog.nodes(pid)
    by = {n["type"]: n for n in out["nodes"]}
    assert len(by) == len(out["nodes"]), "a type names one node"
    for n in out["nodes"]:
        assert set(n["now"]) | set(n["later"]) <= set(flow_catalog.ROLES)
        assert n["ready"] is (n["reason"] is None)
        assert n["reason"] is None or n["reason"] in flow_catalog.REASONS, n
        assert bool(set(n["now"]) - {"step"}) is (n["saves_as"] is not None), n["type"]
        assert ("step" in n["now"]) is (n["step"] is not None), n["type"]
    for s in out["sources"]:
        assert s["reason"] is None or s["reason"] in flow_catalog.SOURCE_REASONS
    return by, {s["id"]: s for s in out["sources"]}


def _reaches(iid: str, *ids: str) -> None:
    """Save ``ids`` as the bot's recipients, as the operator does: list the chats, then pick."""
    run(candidates.list_candidates(iid))
    _save(iid, list(ids))


def _server(name: str, *pids: str) -> dict:
    rec = mcp_registry.create(
        {"name": name, "source": {"kind": "remote", "url": f"https://{name}.example.org/mcp"}}
    )
    for pid in pids:
        _passed(rec, pid)
    return mcp_registry.set_projects(rec["id"], list(pids), rec["updated_at"])


def _passed(rec: dict, pid: str, tools: tuple[str, ...] = ("search", "create_page")) -> None:
    now = (rec["rev"], mcp_registry.resolve(rec, pid).digest)
    mcp_registry.record_check(rec["id"], pid, now, "passed", steps=[], tools=list(tools))


def _automation(name: str = "Reminder", trigger: dict | None = None) -> str:
    return routes._create(
        {
            "name": name,
            "trigger": trigger or {"kind": "manual"},
            "action": {"kind": "tell_hq", "message": {"text": "TEXT-of-the-message"}},
            "policy": {},
        }
    )["id"]


# ---- the gallery is the catalog -----------------------------------------------------------------


def test_every_action_of_the_gallery_is_a_node_with_the_same_facts():
    by, _ = _read()
    gallery = {f"action:{a['id']}": a for a in registry.gallery()["actions"]}
    assert [t for t in by if t.startswith("action:")] == list(gallery)
    for t, a in gallery.items():
        n = by[t]
        assert (n["label"], n["group"], n["effect"]) == (a["label"], a["category"], a["effect"])
        assert (n["inputs"], n["outputs"]) == (a["inputs"], a["outputs"])
        assert n["ready"] is a["available"]
        assert n["depends_on"] == [r["id"] for r in a["requires"] if r["ok"] is None]
        assert n["saves_as"] == {"action": a["id"]}


def test_an_action_that_needs_setup_says_what_and_where(monkeypatch):
    monkeypatch.setitem(registry._CHECKS, "messenger", lambda: (False, "needs Telegram"))
    n = _read()[0]["action:send_message"]
    assert (n["ready"], n["reason"], n["detail"]) == (False, "needs_setup", "needs Telegram")
    assert n["fix"] == {"page": "settings", "id": "ai-hq"}


def test_a_new_action_manifest_appears_with_no_other_change(monkeypatch):
    one = registry.get("tell_hq")
    new = registry.Action(
        mf.ActionManifest(**{**one.manifest.__dict__, "id": "ring_bell", "label": "Ring a bell"}),
        one.executor,
    )
    every = (*registry.actions(), new)
    monkeypatch.setattr(registry, "actions", lambda: every)
    assert _read()[0]["action:ring_bell"]["label"] == "Ring a bell"


def test_what_a_node_saves_as_is_what_the_automation_model_takes(world, fakes):  # noqa: F811
    _reaches(_telegram()["id"], "42")
    webhooks.create("forge")
    _automation()
    by, _ = _read(world["pid"])
    kinds = {*model.ACTION_KINDS, *plugins.PLUGINS}
    starts = set()
    for n in by.values():
        saved = n["saves_as"]
        if saved is None:
            continue
        if "trigger" in saved:
            starts.add(saved["trigger"]["kind"])
            if saved["trigger"]["kind"] in ("manual", "webhook"):
                assert model.validate_trigger(saved["trigger"]) == saved["trigger"]
            continue
        assert saved["action"] in kinds
        taken = {i["name"] for i in registry.get(saved["action"]).manifest.public()["inputs"]}
        # `start_session` takes a specialist beside its manifest's inputs (#2222).
        assert set(saved.get("inputs", {})) <= taken | {"specialist"}, n["type"]
    assert starts == set(model.TRIGGER_KINDS)


# ---- each source --------------------------------------------------------------------------------


def test_a_connected_messenger_is_a_node_from_the_first_step_to_ready(fakes):  # noqa: F811
    inst = connectors.add("telegram")
    t = f"connector:{inst['id']}/send/message"
    assert _read()[0][t]["reason"] == "needs_token"
    connectors.remove(inst["id"])
    inst = _telegram()
    t = f"connector:{inst['id']}/send/message"
    connectors.set_send(inst["id"], False)
    assert _read()[0][t]["reason"] == "send_off"
    connectors.set_send(inst["id"], True)
    assert _read()[0][t]["reason"] == "needs_recipient"
    _reaches(inst["id"], "42")
    n = _read()[0][t]
    assert n["ready"] and n["now"] == ["effect"] and n["effect"] == "notify"
    assert [i["name"] for i in n["inputs"]] == ["recipient", "message"]
    assert n["saves_as"] == {"action": "send_message", "inputs": {"connector": inst["id"]}}


def test_every_read_a_service_declares_is_a_node_that_waits_for_format_6():
    inst = connectors.add("github")
    by, _ = _read()
    mine = [n for t, n in by.items() if t.startswith(f"connector:{inst['id']}/read/")]
    assert [n["op"] for n in mine] == ["repos", "issues", "pulls", "ci", "files"]
    assert {(tuple(n["now"]), tuple(n["later"]), n["effect"]) for n in mine} == {
        ((), ("step",), "read")
    }


def test_a_tool_server_supplies_its_checked_tools_to_its_own_project(world):  # noqa: F811
    other = projects.create("Other").id
    wiki = _server("wiki", world["pid"])
    _server("secretive", other)
    by, sources = _read(world["pid"])
    tools = [t for t in by if t.startswith("tool:")]
    assert tools == [f"tool:{wiki['id']}/search", f"tool:{wiki['id']}/create_page"]
    n = by[tools[0]]
    assert (n["group"], n["label"], n["outside"], n["ready"]) == ("wiki", "search", True, True)
    assert n["inputs"] is None and n["now"] == [] and sources["tool"]["total"] == 2


def test_a_tool_whose_check_no_longer_counts_keeps_its_place(world):  # noqa: F811
    wiki = _server("wiki", world["pid"])
    rec = mcp_registry.get(wiki["id"])
    mcp_registry.update(
        rec["id"], {"settings": [{"key": "X-Mode", "value": "new"}]}, rec["updated_at"]
    )
    n = _read(world["pid"])[0][f"tool:{wiki['id']}/search"]
    assert (n["ready"], n["reason"]) == (False, "check_required")
    assert n["fix"] == {"page": "mcp", "id": wiki["id"]}
    rec = mcp_registry.get(wiki["id"])
    mcp_registry.update(rec["id"], {"enabled": False}, rec["updated_at"])
    assert _read(world["pid"])[0][f"tool:{wiki['id']}/search"]["reason"] == "off"


def test_the_tools_that_are_ready_are_exactly_the_ones_a_launch_gets(world):  # noqa: F811
    _server("wiki", world["pid"])
    stale = _server("stale", world["pid"])
    rec = mcp_registry.get(stale["id"])
    mcp_registry.update(rec["id"], {"settings": [{"key": "X", "value": "1"}]}, rec["updated_at"])
    ready = {t for t, n in _read(world["pid"])[0].items() if n["source"] == "tool" and n["ready"]}
    launch = mcp_registry.launch_specs(world["pid"], {"on": "1"})
    assert ready == {f"tool:{s['id']}/{t}" for s in launch for t in s["tools"]} != set()


def test_a_deployed_playbook_supplies_its_procedures(world):  # noqa: F811
    by, _ = _read(world["pid"])
    n = by[f"playbook:{world['pid']}/review"]
    assert n["ready"] and n["now"] == ["effect"] and n["later"] == ["step"]
    assert n["saves_as"]["inputs"] == {"project_id": world["pid"], "flow_id": "review"}


def test_a_procedure_that_is_not_ready_says_why(world, monkeypatch):  # noqa: F811
    from agent_sessions import mission_procedures

    monkeypatch.setattr(mission_procedures, "_ready_reason", lambda *a: "its target is missing")
    n = _read(world["pid"])[0][f"playbook:{world['pid']}/review"]
    assert (n["reason"], n["detail"]) == ("not_ready", "its target is missing")


def test_a_specialist_says_why_it_cannot_work(monkeypatch):
    monkeypatch.setattr(specialists, "library_revisions", lambda: dict(LIB))
    monkeypatch.setattr(engines.registry, "can_start", lambda p: p is not None)
    ok = specialists_store.create(_body())
    gone = specialists_store.create(_body(title="Gone", engine="no-such-agent"))
    bare = specialists_store.create(_body(title="Bare", skills=[{"id": "lost", "revision": "r1"}]))
    old = specialists_store.create(_body(title="Old"))
    specialists_store.set_archived(old["id"], True, expect_revision=old["revision"])
    by, _ = _read()
    got = {s["id"]: by[f"specialist:{s['id']}"]["reason"] for s in (ok, gone, bare, old)}
    assert got == {
        ok["id"]: None,
        gone["id"]: "agent_missing",
        bare["id"]: "skills_missing",
        old["id"]: "archived",
    }
    assert by[f"specialist:{ok['id']}"]["saves_as"]["inputs"] == {
        "specialist": {"specialist_id": ok["id"], "version": 1}
    }
    monkeypatch.setattr(engines.registry, "can_start", lambda p: False)
    n = _read()[0][f"specialist:{ok['id']}"]
    assert n["reason"] == "agent_unavailable"
    # A playbook names skills, never an agent: as a step it is still good (#3013).
    assert n["step"]["reason"] is None and by[f"specialist:{gone['id']}"]["step"]["reason"] is None
    assert by[f"specialist:{bare['id']}"]["step"]["reason"] == "skills_missing"
    assert by[f"specialist:{old['id']}"]["step"]["reason"] == "archived"


def test_the_kinds_of_step_are_the_ones_a_playbook_can_hold():
    by, _ = _read()
    kinds = [n for n in by.values() if n["source"] == "step"]
    assert {n["step"]["actor"]["kind"] for n in kinds} == schema.ACTOR_KINDS
    assert all(n["ready"] and n["step"]["reason"] is None for n in kinds)


def test_a_specialist_as_a_step_is_its_skills_and_grade(monkeypatch):
    lib = {f"s{i}": "r1" for i in range(12)}
    monkeypatch.setattr(specialists, "library_revisions", lambda: dict(lib))
    monkeypatch.setattr(engines.registry, "can_start", lambda p: p is not None)
    skills = [{"id": k, "revision": "r1"} for k in lib]
    most = specialists_store.create(_body(skills=skills[: schema.MAX_SKILLS]))
    more = specialists_store.create(_body(title="Many", skills=skills))
    model_grades.apply_patch({most["current"]["engine"]: {most["current"]["model"]: "strong"}})
    by, _ = _read()
    n = by[f"specialist:{most['id']}"]
    assert n["step"] == {
        "actor": {"kind": "agent"},
        "role": {"skills": [s["id"] for s in skills[: schema.MAX_SKILLS]], "min_grade": "strong"},
        "reason": None,
    }
    n = by[f"specialist:{more['id']}"]
    assert n["ready"] and n["step"]["reason"] == "too_many_skills" and n["fix"]["id"] == more["id"]


def test_a_specialist_whose_skills_cannot_be_checked_is_not_ready(monkeypatch):
    def boom():
        raise OSError("the library is damaged")

    monkeypatch.setattr(engines.registry, "can_start", lambda p: p is not None)
    skilled = f"specialist:{specialists_store.create(_body())['id']}"
    plain = f"specialist:{specialists_store.create(_body(title='Plain', skills=[]))['id']}"
    for library, reason in (
        (lambda: dict(LIB), None),
        (dict, "skills_missing"),
        (boom, "unreadable"),
    ):
        monkeypatch.setattr(specialists, "library_revisions", library)
        by, sources = _read()
        assert (
            by[skilled]["reason"] == reason and by[plain]["ready"] and sources["specialist"]["ok"]
        )
    assert by[skilled]["fix"] == {"page": "specialist", "id": skilled.partition(":")[2]}


def test_a_damaged_specialist_and_automation_keep_their_place():
    sid, aid = specialists_store.create(_body())["id"], _automation()
    with sqlite3.connect(specialists_store.db_path()) as con:
        con.execute("UPDATE specialist_versions SET body='{'")
    with sqlite3.connect(automations_store.db_path()) as con:
        con.execute("UPDATE automations SET config='{'")
    by, _ = _read()
    assert by[f"specialist:{sid}"]["reason"] == by[f"automation:{aid}"]["reason"] == "unreadable"


# ---- the whole read -----------------------------------------------------------------------------


def test_without_a_project_the_project_sources_say_so(tmp_path):
    _, sources = _read()
    assert {k: s["reason"] for k, s in sources.items() if not s["ok"]} == {
        "tool": "needs_project",
        "playbook": "needs_project",
    }
    _, sources = _read("no-such-project")
    assert sources["tool"]["reason"] == sources["playbook"]["reason"] == "project_unavailable"
    bare = projects.create("Bare", folders=[str(tmp_path)], default_folder=str(tmp_path)).id
    _, sources = _read(bare)
    assert sources["tool"]["ok"] and sources["playbook"]["reason"] == "no_playbook"


def test_a_project_outside_the_folders_in_scope_shows_nothing(world, monkeypatch):  # noqa: F811
    _server("wiki", world["pid"])
    monkeypatch.setattr("agent_sessions.automation_runner.scope_ok", lambda real: False)
    by, sources = _read(world["pid"])
    assert sources["tool"]["reason"] == sources["playbook"]["reason"] == "project_unavailable"
    assert not [n for n in by.values() if n["source"] in ("tool", "playbook")]


@pytest.mark.parametrize("broken", list(flow_catalog.SOURCES))
def test_one_source_that_cannot_be_read_costs_the_others_nothing(world, monkeypatch, broken):  # noqa: F811
    def boom(_pid):
        raise OSError("/home/someone/store.db is damaged")

    before, _ = _read(world["pid"])
    monkeypatch.setitem(flow_catalog.SOURCES, broken, boom)
    after, sources = _read(world["pid"])
    assert sources[broken] == {"id": broken, "ok": False, "reason": "unreadable", "total": 0}
    assert after == {t: n for t, n in before.items() if n["source"] != broken}


def test_a_source_is_bounded_and_the_rest_counted(monkeypatch):
    many = [{"id": f"w{i}", "name": "x" * 400 + "\n\x1b[31m"} for i in range(700)]
    monkeypatch.setattr(webhooks, "pickable", lambda: many)
    by, sources = _read()
    mine = [n for n in by.values() if n["source"] == "webhook"]
    assert len(mine) == flow_catalog.NODES_MAX and sources["webhook"]["total"] == 700
    assert {len(n["label"]) for n in mine} == {flow_catalog.LABEL_MAX}


def test_a_webhook_an_automation_may_not_pick_is_no_node():
    wid = webhooks.create("forge")[0]["id"]
    assert f"webhook:{wid}" in _read()[0]
    with sqlite3.connect(automations_store.db_path()) as con:
        con.execute("UPDATE webhooks SET legacy_automation='a1'")
    assert not webhooks.exists_pickable(wid) and f"webhook:{wid}" not in _read()[0]


def test_no_node_carries_a_secret_a_recipient_an_address_or_a_folder(world, fakes):  # noqa: F811
    _reaches(_telegram()["id"], "42", "-1009")
    hook, secret = webhooks.create("forge")
    _automation(trigger={"kind": "webhook", "webhook_id": hook["id"]})
    _server("wiki", world["pid"])
    text = json.dumps(flow_catalog.nodes(world["pid"]))
    for planted in (TG_TOKEN, secret, "Release crew", "-1009", "wiki.example.org", "api.telegram"):
        assert planted not in text
    assert world["folder"] not in text and "TEXT-of-the-message" not in text


def test_the_read_asks_no_service_and_reads_each_store_once_however_many_parts(
    world,  # noqa: F811
    fakes,  # noqa: F811
    monkeypatch,
):
    monkeypatch.setattr(specialists, "library_revisions", lambda: dict(LIB))
    _reaches(_telegram()["id"], "42")
    _server("wiki", world["pid"])
    asked = len(fakes[0].requests)
    calls: dict[str, int] = {}

    def counted(owner, name):
        real = getattr(owner, name)

        def wrapped(*a, **k):
            calls[name] = calls.get(name, 0) + 1
            return real(*a, **k)

        monkeypatch.setattr(owner, name, wrapped)

    def socket(*_a, **_k):
        raise AssertionError("the catalog opened a connection")

    counted(connectors, "read")
    counted(mcp_registry, "_variables_records")
    counted(specialists, "library_revisions")
    counted(engines.registry, "can_start")
    monkeypatch.setattr("socket.socket.connect", socket)
    _read(world["pid"])
    few, calls = calls, {}
    for i in range(6):
        _server(f"more{i}", world["pid"])
        connectors.add("github")
        specialists_store.create(_body(title=f"s{i}"))
    calls.clear()
    _read(world["pid"])
    assert calls["_variables_records"] == few["_variables_records"] == 1
    assert calls["read"] == few["read"] and calls["library_revisions"] == 1
    assert (
        calls["can_start"] == few.get("can_start", 0) + 1
    ), "one agent is asked once, however many specialists it has"
    assert len(fakes[0].requests) == asked


def test_the_route_needs_a_login_and_is_not_cached(auth_cfg, startable):  # noqa: F811
    c = _client(auth_cfg)
    assert c.get(flows.NODES_API).status_code == 401
    _login(c, auth_cfg)
    r = c.get(flows.NODES_API)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert [s["id"] for s in r.json()["sources"]] == list(flow_catalog.SOURCES)
    assert c.get(flows.NODES_API, params={"project_id": "x" * 201}).status_code == 422
    assert c.get(flows.NODES_API, params={"project_id": ""}).status_code == 422


def test_the_read_stays_fast_on_a_full_install(world, monkeypatch):  # noqa: F811
    """100 automations, 50 specialists, 20 servers of 20 tools, 10 connections. The budget (#3010)
    is 200 ms at p95 on the reference host; here only a bound no runner should miss."""
    monkeypatch.setattr(specialists, "library_revisions", lambda: dict(LIB))
    monkeypatch.setattr(engines.registry, "can_start", lambda p: p is not None)
    for i in range(100):
        _automation(f"a{i}")
    for i in range(50):
        specialists_store.create(_body(title=f"s{i}"))
    for i in range(20):
        rec = mcp_registry.create(
            {"name": f"srv{i}", "source": {"kind": "remote", "url": f"https://s{i}.example.org/m"}}
        )
        _passed(rec, world["pid"], tuple(f"tool_{n}" for n in range(20)))
        mcp_registry.set_projects(rec["id"], [world["pid"]], rec["updated_at"])
    for _ in range(10):
        connectors.add("github")
    took = []
    for _ in range(20):
        at = time.perf_counter()
        out = flow_catalog.nodes(world["pid"])
        took.append((time.perf_counter() - at) * 1000)
    print(f"flow catalog: {len(out['nodes'])} nodes, p95 {sorted(took)[18]:.0f} ms")
    assert {s["id"]: s["total"] for s in out["sources"]}["tool"] == 400
    assert sorted(took)[10] < 2000
