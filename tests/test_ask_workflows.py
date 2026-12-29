"""HQ and the workflow gallery (#2731): `list_workflows` and the `propose_workflow` card.

Pinned here: HQ's card is an adapter onto the ONE installer (the tap creates what the setup
form's install creates, and a second tap is the same automation); the card binds the installer's
own `bound_digest`, so anything that moved after staging sets nothing up; ids come from this
turn's `list_workflows`; an item that still needs something stages no card; a mission item takes
only a project the server offered and its automation waits for approval; the list carries only
the pinned keys; a card proposed after untrusted text says so; no Authority setting and no voice
confirms a gallery card.

The installer runs against the real automation, project and folder stores under ``tmp_path``.
Which API agent may start unattended and the dispatch of a claimed run are stood in for, so no
agent is ever started.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import dataclasses
import json
import os
import time

import pytest

import sortie_fixture as fx
from agent_sessions import (
    ask_operations,
    ask_orchestrator,
    ask_workflows,
    automation_runner,
    hq_authority,
    hq_taint,
    prefs,
    voice_calls,
)
from agent_sessions import automations_store as astore
from agent_sessions import templates as tstore
from agent_sessions.workflows import install, manifest, store
from test_ask_operations import _result, live  # noqa: F401
from test_ask_orchestrator import ai, answer, app, call, calls  # noqa: F401
from test_playbook_review import setup  # noqa: F401 — the fixture

ENGINE = "claude-api"
PRICE = "watch-a-price"
REPORT = "keep-a-report-up-to-date"


@pytest.fixture
def world(tmp_path, monkeypatch):
    root = tmp_path / "projects"
    root.mkdir()
    monkeypatch.setenv("AGENT_SESSIONS_FS_ROOT", str(tmp_path))
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))
    prefs.set_project_roots([str(root)])
    monkeypatch.setattr(
        automation_runner,
        "target_state",
        lambda e: (True, "") if e == ENGINE else (False, "not admitted"),
    )
    monkeypatch.setattr(
        install, "unattended_engines", lambda: [{"id": ENGINE, "label": "Claude Code (API)"}]
    )
    spawned: list[dict] = []
    monkeypatch.setattr(automation_runner, "spawn", lambda run, registry=None: spawned.append(run))
    return {"root": root, "spawned": spawned}


@pytest.fixture
def carries(monkeypatch):
    """The picked agent can hold a specialist (no agent binary exists on the test host)."""
    from agent_sessions import engines

    monkeypatch.setattr(engines.registry, "can_start", lambda prov: prov is not None)


def _ask(a, ai, *steps, cid: str | None = None, question: str = "set up a price watch"):
    script = ai(*steps, answer("Proposed; confirm it on the card."))
    cid = cid or a.new()
    r = a.ask(cid, question)
    assert r.status_code == 200, r.text
    return cid, script


def _cards(a, cid: str) -> list[dict]:
    return [p for t in a.get(cid)["turns"] for p in t["proposals"]]


def _decide(a, pid: str):
    return a.c.post(f"/api/ask/proposals/{pid}/decide", json={"decision": "confirm"}, headers=a.hdr)


def _settled(a, cid: str, pid: str, timeout: float = 15.0) -> dict:
    end = time.monotonic() + timeout
    while True:
        card = next(c for c in _cards(a, cid) if c["action_id"] == pid)
        if card["state"] != "deciding" or time.monotonic() > end:
            return card
        time.sleep(0.05)


def _content(a, pid: str) -> dict:
    r = a.c.get(f"/api/ask/proposals/{pid}/content")
    assert r.status_code == 200, r.text
    return r.json()


_INSTALL = {
    "definition_id": PRICE,
    "answers": {"targets": ["gpu 5080"], "when": "daily 09:30"},
}


def _propose_install(a, ai, **over):
    args = {**_INSTALL, **over}
    cid, script = _ask(a, ai, calls(("list_workflows", {})), call("propose_workflow", args))
    return cid, script


def _installed_by_form(a, definition=PRICE, rid="req-00000001", **over) -> dict:
    """What the setup form does: the installer's preview, then its install with the digest."""
    body = {
        "definition_id": definition,
        "request_id": rid,
        "answers": _INSTALL["answers"],
        **over,
    }
    pv = a.c.post("/api/workflows/preview", json=body, headers=a.hdr)
    assert pv.status_code == 200, pv.text
    r = a.c.post(
        "/api/workflows",
        json={**body, "consent": True, "bound_digest": pv.json()["bound_digest"]},
        headers=a.hdr,
    )
    assert r.status_code == 201, r.text
    return r.json()


# ---- the list -----------------------------------------------------------------------------------


def test_the_list_is_the_gallery_and_only_the_pinned_keys(live, ai, world):
    """Bundled definition text and server facts, nothing else: no installed automation, no run,
    no result. That is why HQ may act after this read (`TRUSTED_READS`)."""
    _installed_by_form(live)  # something is set up: it must not show here
    cid, script = _ask(live, ai, calls(("list_workflows", {})))
    out = _result(script, 1)
    assert set(out) == {"items"}
    by_id = {d["definition_id"]: d for d in out["items"]}
    assert {PRICE, REPORT} <= set(by_id)
    for item in out["items"]:
        mission = "projects" in item
        assert set(item) == (
            ask_workflows.MISSION_ITEM_KEYS if mission else ask_workflows.ITEM_KEYS
        ), item
        for q in item["questions"]:
            assert {"name", "type", "label", "required"} <= set(q) <= ask_workflows.QUESTION_KEYS
        for b in item["sets_up"]:
            assert set(b) == ask_workflows.BLOCK_KEYS
        for p in item.get("projects") or []:
            assert set(p) == ask_workflows.PROJECT_KEYS
    price = by_id[PRICE]
    assert price["needs"] == [] and price["can_run_once_now"] is True
    assert [q["name"] for q in price["questions"]] == ["targets", "when", "drop"]
    assert price["questions"][2]["choices"][0] == "Any drop"
    assert [b["kind"] for b in price["sets_up"]] == ["automation", "template"]
    assert [b["kind"] for b in by_id[REPORT]["sets_up"]] == [
        "automation",
        "template",
        "specialist",
        "skill",
    ]
    said = script.tool_results(1)[-1]["content"]
    assert "gpu 5080" not in said  # an answer of the automation set up above
    assert "list_workflows" in ask_orchestrator.TRUSTED_READS
    # The turn stays untainted: nothing untrusted was read.
    assert live.get(cid)["turns"][-1].get("tainted") in (False, None)
    assert not hq_taint.tainted(cid)


def test_the_adapter_calls_only_the_gallery_and_the_installers_preview_and_install(
    live, ai, world, monkeypatch
):
    """No read of what was set up: not the installed list, not one install's detail."""
    from agent_sessions import asgi_call

    seen: list[tuple[str, str]] = []
    real = asgi_call.call

    async def spy(app, operator, method, path, body, **kw):  # noqa: F811
        seen.append((method, path))
        return await real(app, operator, method, path, body, **kw)

    monkeypatch.setattr(ask_workflows.asgi_call, "call", spy)
    cid, _ = _propose_install(live, ai, run_now=False)
    (card,) = _cards(live, cid)
    _decide(live, card["action_id"])
    assert _settled(live, cid, card["action_id"])["state"] == "done"
    ours = {c for c in seen if c[1].startswith("/api/workflows")}
    assert ours == {
        ("GET", "/api/workflows/definitions"),
        ("POST", "/api/workflows/preview"),
        ("POST", "/api/workflows"),
    }


# ---- the card -----------------------------------------------------------------------------------


def test_a_card_shows_the_installers_preview_and_creates_nothing(live, ai, world):
    cid, script = _propose_install(live, ai)
    (card,) = _cards(live, cid)
    assert card["op"] == "workflow.install" and card["state"] == "pending"
    assert card["title"] == "Watch a price" and card["verb"] == "Set up and run now"
    assert card["can_confirm"] is True and card["content"] is True
    shown = _content(live, card["action_id"])
    assert set(shown) == {"kind", "answers", "project", "blocks", "lines", "after_untrusted"}
    assert shown["kind"] == "workflow" and shown["project"] is None
    assert shown["after_untrusted"] is False
    answers = {a["label"]: a["value"] for a in shown["answers"]}
    assert answers["What should I watch?"] == ["gpu 5080"]
    assert answers["How often?"] == "daily 09:30"
    assert answers["Which price drop should the report mark?"] == "5 percent or more"  # default
    # "What this sets up" is the preview's own block list, the one the setup form shows.
    pv = live.c.post(
        "/api/workflows/preview",
        json={**_INSTALL, "request_id": "req-compare-1"},
        headers=live.hdr,
    ).json()
    assert [(b["kind"], b["new"]) for b in shown["blocks"]] == [
        (b["kind"], b["new"]) for b in pv["blocks"]
    ]
    assert [(b["kind"], b["new"]) for b in shown["blocks"]] == [
        ("automation", True),
        ("template", True),
        ("project", True),
    ]
    assert all(set(b) == {"kind", "name", "detail", "new"} for b in shown["blocks"])
    # The lines are the installer's own: the folder it will create, the schedule, the limit.
    assert shown["lines"][0].startswith("Create a project “Watch a price” in ")
    assert str(world["root"]) in shown["lines"][0]
    assert any("09:30" in line for line in shown["lines"])
    assert any("stopped after 30 minutes" in line for line in shown["lines"])
    assert shown["lines"][-1] == "Run once now, then on its schedule."
    # Nothing exists yet.
    assert store.list_installed() == [] and astore.list_all() == []
    assert os.listdir(world["root"]) == []
    said = _result(script, 2)
    assert said["proposed"] is True and "Nothing has happened" in said["note"]


def test_a_reused_block_is_shown_as_reused(live, ai, world, carries):
    """A second setup of the report item reuses the first one's specialist and skill, and the
    card says so with the preview's own `new: false`."""
    answers = {"topic": "Flats in Cluj"}
    _installed_by_form(live, REPORT, answers=answers, run_now=False)
    cid, _ = _propose_install(live, ai, definition_id=REPORT, answers=answers, run_now=False)
    (card,) = _cards(live, cid)
    blocks = {b["kind"]: b["new"] for b in _content(live, card["action_id"])["blocks"]}
    assert blocks["automation"] is True and blocks["template"] is True
    assert blocks["specialist"] is False and blocks["skill"] is False


def _comparable(row: dict) -> dict:
    """An automation's config without what is derived from the one request id (its folder, its
    project and its template's id)."""
    config = json.loads(json.dumps(row["config"]))
    action = config["action"]
    for k in ("folder", "project_id"):
        action.pop(k, None)
    assert action["message"].pop("template_id")
    return config


def test_the_tap_creates_what_the_forms_setup_creates_and_a_second_tap_is_the_same_one(
    live, ai, world
):
    by_form = _installed_by_form(live, run_now=False)
    cid, _ = _propose_install(live, ai, run_now=False)
    (card,) = _cards(live, cid)
    pid = card["action_id"]
    assert _decide(live, pid).status_code == 202
    done = _settled(live, cid, pid)
    assert done["state"] == "done", done
    assert done["summary"] == "Set up and switched on. It runs on its schedule."
    wf = next(w for w in store.list_installed() if w["id"] != by_form["id"])
    assert wf["state"] == "ready" and wf["definition_id"] == PRICE
    # The done card links to the automation the installer made (and to the setup itself).
    assert done["workflow"] == {"id": wf["id"], "automation_id": wf["automation_id"]}
    form_row, card_row = astore.get(by_form["automation_id"]), astore.get(wf["automation_id"])
    # The same automation, the same consent receipt, the same template.
    assert _comparable(card_row) == _comparable(form_row)
    assert card_row["made_from"]["kind"] == form_row["made_from"]["kind"] == "workflow_gallery"
    assert card_row["made_from"]["item"] == form_row["made_from"]["item"] == PRICE
    for row in (form_row, card_row):
        assert row["enabled"] and row["consented_scope"] and not row["needs_reapproval"]
        assert row["config"]["action"]["bypass"] is False
    form_t, card_t = (
        tstore.get_template(row["config"]["action"]["message"]["template_id"])
        for row in (form_row, card_row)
    )
    assert card_t["body"] == form_t["body"] and card_t["fields"] == form_t["fields"]
    assert card_row["config"]["action"]["folder"] == wf["folder"] and os.path.isdir(wf["folder"])
    # A settled card offers nothing more, and a second decide runs nothing.
    assert _decide(live, pid).status_code in (200, 409)
    assert len(store.list_installed()) == 2 and len(astore.list_all()) == 2
    assert world["spawned"] == []


def test_a_first_run_starts_once(live, ai, world):
    cid, _ = _propose_install(live, ai)
    (card,) = _cards(live, cid)
    _decide(live, card["action_id"])
    done = _settled(live, cid, card["action_id"])
    assert done["state"] == "done", done
    assert done["summary"] == "Set up and switched on. Its first run started."
    _decide(live, card["action_id"])
    assert len(astore.list_all()) == 1 and len(world["spawned"]) == 1


def _nothing_was_set_up(a, cid: str, card: dict, world: dict) -> None:
    assert _decide(a, card["action_id"]).status_code == 202
    failed = _settled(a, cid, card["action_id"])
    assert failed["state"] == "failed", failed
    assert failed["summary"].startswith("What this would set up or do changed")
    assert "Nothing was set up." in failed["summary"]
    assert "workflow" not in failed
    assert store.list_installed() == [] and astore.list_all() == []
    assert os.listdir(world["root"]) == [] and world["spawned"] == []


def test_a_scope_that_moved_after_staging_sets_nothing_up(live, ai, world, monkeypatch):
    """The installer's own digest decides: here the host's time zone (part of the scope the card
    showed) changes between the card and the tap."""
    from agent_sessions import automations as model

    monkeypatch.setattr(model, "host_timezone", lambda: "Europe/Berlin")
    cid, _ = _propose_install(live, ai)
    (card,) = _cards(live, cid)
    monkeypatch.setattr(model, "host_timezone", lambda: "America/Chicago")
    _nothing_was_set_up(live, cid, card, world)


def test_a_definition_that_moved_after_staging_sets_nothing_up(live, ai, world, monkeypatch):
    cid, _ = _propose_install(live, ai)
    (card,) = _cards(live, cid)
    real = manifest.get
    monkeypatch.setattr(
        manifest,
        "get",
        lambda did: (d := real(did)) and dataclasses.replace(d, digest="another release"),
    )
    _nothing_was_set_up(live, cid, card, world)


def test_a_skill_that_moved_after_staging_sets_nothing_up(live, ai, world, carries):
    """The report item's card binds the content of the skill its specialist pins. The operator
    saves a skill of that name in between: the tap sets nothing up."""
    from agent_sessions.gallery import library

    cid, _ = _propose_install(
        live, ai, definition_id=REPORT, answers={"topic": "Flats in Cluj"}, run_now=False
    )
    (card,) = _cards(live, cid)
    library.create_skill("research-with-citations", {"SKILL.md": "# Mine\n\nMy own method.\n"})
    _nothing_was_set_up(live, cid, card, world)


def test_a_draft_changed_on_disk_runs_nothing(live, ai, world):
    from agent_sessions import ask_proposals, ask_store

    cid, _ = _propose_install(live, ai)
    (card,) = _cards(live, cid)
    pid = card["action_id"]
    path = ask_store._draft_path(ask_proposals.locate(pid), pid)
    draft = json.loads(path.read_text())
    draft["answers"]["targets"] = ["something else entirely"]
    path.write_text(json.dumps(draft, sort_keys=True))
    _decide(live, pid)
    assert _settled(live, cid, pid)["state"] == "stale"
    assert store.list_installed() == [] and astore.list_all() == []


@pytest.mark.parametrize(
    ("args", "needle"),
    [
        ({"definition_id": "no-such-workflow"}, "list_workflows returned in this turn"),
        ({"answers": {"targets": []}}, "needs an answer"),
        ({"answers": {"targets": ["x"], "when": "every full moon"}}, "not a schedule"),
        ({"answers": {"targets": ["x"], "bypass": "true"}}, "is not a question"),
        ({"answers": "watch everything"}, "answers is an object"),
        ({"project": "0123456789abcdef"}, "project goes only with"),
    ],
)
def test_staging_refuses_what_the_installer_refuses_and_makes_no_card(
    live, ai, world, args, needle
):
    cid, script = _propose_install(live, ai, **args)
    assert _cards(live, cid) == []
    assert needle in script.tool_results(2)[-1]["content"]
    assert store.list_installed() == [] and os.listdir(world["root"]) == []


def test_hq_chooses_no_folder_engine_or_bypass(live, ai, world):
    """The tool takes none of them: whatever else the model sends is not passed on."""
    folder = world["root"] / "site"
    folder.mkdir()
    cid, _ = _propose_install(
        live, ai, folder=str(folder), engine="codex-api", bypass=True, specialist=False
    )
    (card,) = _cards(live, cid)
    shown = _content(live, card["action_id"])
    assert shown["lines"][0].startswith("Create a project “Watch a price” in ")
    spec = ask_orchestrator.TOOLS["propose_workflow"].spec["function"]["parameters"]
    # `replaces` is every replaceable proposal tool's own.
    assert set(spec["properties"]) - {"replaces"} == {
        "definition_id",
        "answers",
        "run_now",
        "project",
    }


def test_a_definition_not_listed_in_this_turn_is_refused(live, ai, world):
    cid, script = _ask(live, ai, call("propose_workflow", _INSTALL))
    assert _cards(live, cid) == []
    assert "list_workflows returned in this turn" in script.tool_results(1)[-1]["content"]


def test_an_item_that_still_needs_something_gets_no_card(live, ai, world, monkeypatch):
    monkeypatch.setattr(install, "unattended_engines", lambda: [])
    cid, script = _propose_install(live, ai)
    assert _cards(live, cid) == []
    listed = {d["definition_id"]: d for d in _result(script, 1)["items"]}
    assert "Needs an API agent" in listed[PRICE]["needs"][0]
    assert "can't be set up yet" in script.tool_results(2)[-1]["content"]
    assert "Needs an API agent" in script.tool_results(2)[-1]["content"]


def test_an_answer_with_a_stored_secret_is_refused_at_staging(live, ai, world):
    from agent_sessions import template_secrets

    secret = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
    template_secrets.register_typed([secret])
    cid, script = _propose_install(live, ai, answers={"targets": [f"token {secret}"]})
    assert _cards(live, cid) == []
    assert "secret" in script.tool_results(2)[-1]["content"]
    assert store.list_installed() == []


# ---- untrusted text, authority, voice -----------------------------------------------------------


def test_a_card_proposed_after_untrusted_text_says_so(live, ai, world):
    """A read outside `TRUSTED_READS` taints the turn; the card HQ proposes then carries the
    server's own flag in its bound draft, shown above the answers."""
    cid, _ = _ask(
        live,
        ai,
        calls(("list_workflows", {}), ("list_playbooks", {})),  # playbooks: not a trusted read
        call("propose_workflow", {**_INSTALL, "after_untrusted": False}),
    )
    (card,) = _cards(live, cid)
    assert _content(live, card["action_id"])["after_untrusted"] is True


def test_a_tainted_conversation_marks_a_later_turns_card(live, ai, world):
    cid = live.new()
    hq_taint.mark(cid)
    _ask(live, ai, calls(("list_workflows", {})), call("propose_workflow", _INSTALL), cid=cid)
    (card,) = _cards(live, cid)
    assert _content(live, card["action_id"])["after_untrusted"] is True


def test_no_authority_setting_lets_hq_set_an_item_up_itself(live, ai, world):
    """Full control with every "also after untrusted text" switch on: the card still waits."""
    rev = hq_authority.view()["revision"]
    hq_authority.update({"revision": rev, "preset": "full"})
    cid, script = _propose_install(live, ai)
    (card,) = _cards(live, cid)
    assert card["state"] == "pending" and card.get("decided_by") is None
    assert _result(script, 2)["proposed"] is True
    assert store.list_installed() == [] and astore.list_all() == []
    assert hq_authority.class_of("workflow.install") == "widens"
    assert "widens" not in hq_authority.ACTABLE
    # And were the class ever actable, the card stays the Commander's.
    assert ask_operations.card_only({"op": "workflow.install", "kind": "operation"})


def test_a_voice_never_confirms_a_gallery_card():
    assert "workflow.install" in ask_operations.CATALOG
    assert voice_calls._voice_operation("workflow.install") is False


def test_the_one_operation_is_an_external_draft_bound_to_the_installers_route():
    ours = [op for op in ask_operations.CATALOG.values() if op.group == "workflow"]
    # Install, and its Undo (#2792), which only the Commander's Undo tap stages
    # (`test_hq_setups.py`): nothing changes or lists what was set up.
    ins, undo = ours
    assert undo.id == ask_workflows.UNDO_ID and undo.run is not None
    assert ins.id == "workflow.install" and ins.draft and ins.risk == "external"
    draft = {
        "definition_id": PRICE,
        "answers": {"targets": ["x"]},
        "request_id": "abcdef0123456789",
        "engine": ENGINE,
        "run_now": True,
        "bound_digest": "d" * 64,
        "project": None,
    }
    method, path, body = ins.route("", {"_content": draft}, {})
    assert (method, path) == ("POST", "/api/workflows")
    assert body == {**{k: v for k, v in draft.items() if k != "project"}, "consent": True}
    mission = {**draft, "engine": "", "run_now": False, "project": {"id": "p1", "name": "Market"}}
    _method, _path, body = ins.route("", {"_content": mission}, {})
    assert body["project_id"] == "p1" and "engine" not in body and body["consent"] is True
    with pytest.raises(ValueError):
        ins.route("", {}, {})  # never without its bound draft


# ---- a mission item: one automation over a deployed playbook -------------------------------------

MISSION = "reviewed-demo"
_MISSION_TOML = b"""
contract = 1
id = "reviewed-demo"
title = "Reviewed demo"
summary = "Prepares a review mission on a schedule."
category = "development"
runs_as = "mission"
[mission]
playbook = "review-demo"
flow = "review"
title = "Review playbook"
[[questions]]
name = "when"
type = "schedule"
label = "How often?"
default = "weekly mon 08:00"
[limits]
max_runs_per_day = 2
"""


@pytest.fixture
def deployed(setup, tmp_path, monkeypatch):  # noqa: F811
    """The mission tests' own world (`tests/test_workflows_mission.py`): the sortie playbook
    deployed in a project "Demo" through the real lifecycle, a team from a pool of two."""
    from agent_sessions import missions

    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))
    monkeypatch.setattr(automation_runner, "spawn", lambda run, registry=None: None)
    item = manifest.parse(_MISSION_TOML, b"", is_bundled=True)
    monkeypatch.setattr(manifest, "bundled", lambda: [item])
    folder, _body = setup
    entity = fx.deploy(folder, tmp_path, monkeypatch)
    state = fx.team_state(monkeypatch)
    yield {"pid": entity.id, "team": state}
    missions.reset_schema_cache_for_test()


def _propose_mission(a, ai, **args):
    return _ask(
        a,
        ai,
        calls(("list_workflows", {})),
        call("propose_workflow", {"definition_id": MISSION, **args}),
        question="prepare the reviewed demo every Monday in Demo",
    )


def test_a_mission_item_lists_the_projects_the_server_offers(live, ai, deployed):
    cid, script = _ask(live, ai, calls(("list_workflows", {})))
    (item,) = _result(script, 1)["items"]
    assert set(item) == ask_workflows.MISSION_ITEM_KEYS
    assert item["needs"] == [] and item["can_run_once_now"] is False
    assert [b["kind"] for b in item["sets_up"]] == ["automation", "playbook"]
    assert item["projects"] == [
        {"id": deployed["pid"], "name": "Demo", "ready": True, "reason": ""}
    ]
    assert astore.list_all() == [] and store.list_installed() == []


def test_a_mission_card_names_its_project_and_its_automation_waits_for_approval(live, ai, deployed):
    cid, _ = _propose_mission(live, ai, project=deployed["pid"])
    (card,) = _cards(live, cid)
    assert card["op"] == "workflow.install" and card["verb"] == "Set up"
    assert "one automation over the playbook" in card["text"]
    shown = _content(live, card["action_id"])
    assert shown["project"] == {"name": "Demo"}
    assert shown["answers"] == [{"label": "How often?", "value": "weekly mon 08:00"}]
    assert [(b["kind"], b["new"]) for b in shown["blocks"]] == [
        ("automation", True),
        ("playbook", False),
        ("specialist", False),
        ("specialist", False),
        ("project", False),
    ]
    # That each mission waits for approval is the installer's own line, not the card's wording.
    assert shown["lines"][-1].startswith("Each run prepares a mission. No agent starts until")
    assert astore.list_all() == []
    _decide(live, card["action_id"])
    done = _settled(live, cid, card["action_id"])
    assert done["state"] == "done", done
    (row,) = astore.list_all()
    assert done["workflow"]["automation_id"] == row["id"]
    action = row["config"]["action"]
    assert action["kind"] == "plugin" and action["plugin"] == "run_playbook"
    assert action["inputs"]["project_id"] == deployed["pid"]
    assert action["inputs"]["start"] == "approval"
    assert row["enabled"] and row["made_from"]["item"] == MISSION


def test_a_mission_item_takes_only_a_project_offered_this_turn(live, ai, deployed):
    from agent_sessions import projects

    other = projects.create("Elsewhere")
    for args in ({}, {"project": other.id}, {"project": "no-such-project"}, {"project": 7}):
        cid, script = _propose_mission(live, ai, **args)
        assert _cards(live, cid) == [], args
        said = script.tool_results(2)[-1]["content"]
        assert "an id list_workflows returned for it in this turn" in said
    assert astore.list_all() == [] and store.list_installed() == []


def test_a_project_that_cannot_start_it_gets_no_card(live, ai, deployed):
    deployed["team"]["ctx"] = fx.team_context(specs=fx.pool(fixer=None), library=fx.LIBRARY)
    cid, script = _propose_mission(live, ai, project=deployed["pid"])
    (item,) = _result(script, 1)["items"]
    assert item["projects"][0]["ready"] is False and item["projects"][0]["reason"]
    assert item["needs"] and "Review playbook" in item["needs"][0]
    assert _cards(live, cid) == []
    assert "can't be set up yet" in script.tool_results(2)[-1]["content"]


def test_a_team_that_changed_after_staging_sets_nothing_up(live, ai, deployed):
    cid, _ = _propose_mission(live, ai, project=deployed["pid"])
    (card,) = _cards(live, cid)
    deployed["team"]["ctx"] = fx.team_context(
        specs=fx.pool(reviewer=fx.team_spec("reviewer2", "sonnet", ["code-review"])),
        library=fx.LIBRARY,
    )
    _decide(live, card["action_id"])
    failed = _settled(live, cid, card["action_id"])
    assert failed["state"] == "failed", failed
    assert "Nothing was set up." in failed["summary"]
    assert astore.list_all() == [] and store.list_installed() == []
