"""A mission item of the workflow gallery (#2653): one automation over a playbook that is deployed.

The item installs nothing but the automation: the playbook, its project and the team are the
operator's. The playbook here is the sortie tests' own (`sortie_fixture`), deployed through the
real lifecycle; no agent is started.
"""

from __future__ import annotations

import pytest

import sortie_fixture as fx
from agent_sessions import automation_runner, missions, projects
from agent_sessions import automations_store as astore
from agent_sessions import templates as tstore
from agent_sessions.workflows import install, manifest, store
from test_playbook_review import setup  # noqa: F401 — the fixture

ITEM = "reviewed-demo"
_TOML = b"""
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
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def _item(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))
    monkeypatch.setattr(automation_runner, "spawn", lambda run, registry=None: None)
    item = manifest.parse(_TOML, b"", is_bundled=True)
    monkeypatch.setattr(manifest, "bundled", lambda: [item])


@pytest.fixture
def world(setup, tmp_path, monkeypatch):  # noqa: F811
    folder, _body = setup
    entity = fx.deploy(folder, tmp_path, monkeypatch)
    state = fx.team_state(monkeypatch)
    yield {"project": entity, "folder": str(folder), "team": state, "pid": entity.id}
    missions.reset_schema_cache_for_test()


def _req(rid="req-mission-1", **over) -> dict:
    return {"definition_id": ITEM, "request_id": rid, "answers": {}, **over}


async def _install(**over) -> dict:
    body = _req(**over)
    pv = install.preview(body)
    return await install.install(
        {**body, "consent": True, "bound_digest": pv["bound_digest"]}, registry=None
    )


# ---- the definition ------------------------------------------------------------------------------


def test_the_bundled_mission_item_names_a_playbook_and_installs_nothing():
    # `bundled` is replaced for this file; the cached loader behind it reads the real files.
    real = {d.id: d for d in manifest._bundled()}["reviewed-research-brief"]
    assert real.runs_as == "mission" and real.instructions == ""
    assert real.mission == {
        "playbook": "research-brief",
        "flow": "research",
        "title": "Research brief",
    }
    assert real.specialist is None and real.unattended_tools is False and real.first_run is False
    assert [b["kind"] for b in real.blocks()] == ["automation", "playbook"]
    public = real.public()
    assert (
        public["mission"]["playbook"] == "research-brief" and "Installs nothing" in public["note"]
    )


@pytest.mark.parametrize(
    ("change", "why"),
    [
        (lambda t: t.replace(b'runs_as = "mission"', b'runs_as = "session"'), "mission goes with"),
        (lambda t: t.replace(b"[mission]", b"[limits2]"), "unknown"),
        (lambda t: t + b'[[questions]]\nname = "topic"\ntype = "text"\nlabel = "Topic?"\n', "only"),
        (lambda t: t.replace(b"contract = 1", b"contract = 1\nfirst_run = true"), "first run"),
        (lambda t: t.replace(b'flow = "review"', b'flow = "../x"'), "must be an id"),
        (
            lambda t: t.replace(b"contract = 1", b'contract = 1\nrequires = ["api_agent"]'),
            "only its schedule",
        ),
    ],
)
def test_a_mission_definition_that_sets_more_than_its_schedule_is_refused(change, why):
    with pytest.raises(manifest.ManifestError) as e:
        manifest.parse(change(_TOML), b"", is_bundled=True)
    assert why in str(e.value)


def test_a_mission_item_carries_no_instructions_and_a_session_item_needs_them():
    with pytest.raises(manifest.ManifestError, match="no instructions"):
        manifest.parse(_TOML, b"Do things.\n", is_bundled=True)
    session = _TOML.replace(b'runs_as = "mission"', b'runs_as = "session"')
    session = session[: session.index(b"[mission]")] + session[session.index(b"[[questions]]") :]
    with pytest.raises(manifest.ManifestError, match="empty"):
        manifest.parse(session, b"", is_bundled=True)


# ---- what it needs -------------------------------------------------------------------------------


def test_without_a_deployed_playbook_the_card_says_what_is_missing(setup):  # noqa: F811
    card = install.definitions()["definitions"][0]
    assert [n["code"] for n in card["needs"]] == ["playbook"]
    assert "Review playbook" in card["needs"][0]["title"]
    pv = install.preview(_req())
    assert pv["ready"] is False and pv["projects"] == [] and "bound_digest" not in pv
    assert astore.list_all() == [] and store.list_installed() == []


def test_the_picker_after_new_project_does_not_offer_a_mission_item(world):
    assert install.definitions(world["folder"])["definitions"] == []
    assert len(install.definitions()["definitions"]) == 1


def test_a_project_whose_procedure_has_no_team_is_listed_with_the_reason(world):
    world["team"]["ctx"] = fx.team_context(specs=fx.pool(fixer=None), library=fx.LIBRARY)
    pv = install.preview(_req())
    assert pv["ready"] is False and [n["code"] for n in pv["needs"]] == ["playbook"]
    assert pv["projects"][0]["ready"] is False and pv["projects"][0]["reason"]
    assert "“Demo” has it deployed, but" in pv["needs"][0]["detail"]


def test_a_project_with_the_playbook_is_offered_behind_many_without_it(world, monkeypatch):
    """The cap counts the projects that have the playbook, not the ones looked past."""
    import types

    real = projects.load()
    others = {
        f"other-{i}": types.SimpleNamespace(id=f"other-{i}", name=f"Aaa {i}", default_folder="")
        for i in range(5)
    }
    monkeypatch.setattr(projects, "load", lambda: {**others, **real})
    monkeypatch.setattr(install, "MISSION_PROJECTS_MAX", 2)
    assert [p["id"] for p in install.mission_projects(manifest.get(ITEM))] == [world["pid"]]


# ---- the setup -----------------------------------------------------------------------------------


def test_the_preview_names_the_playbook_the_team_and_the_approval_and_writes_nothing(world):
    pv = install.preview(_req())
    assert pv["ready"] is True and pv["project"] == {"id": world["pid"], "name": "Demo"}
    assert pv["projects"] == [{"id": world["pid"], "name": "Demo", "ready": True, "reason": ""}]
    assert [b["kind"] for b in pv["blocks"]] == [
        "automation",
        "playbook",
        "specialist",
        "specialist",
        "project",
    ]
    assert [b["new"] for b in pv["blocks"]] == [True, False, False, False, False]
    assert "Create nothing but the automation" in pv["lines"][0]
    assert pv["lines"][-1].startswith("Each run prepares a mission. No agent starts until")
    assert pv["run_now"] is False
    assert astore.list_all() == [] and store.list_installed() == []


@pytest.mark.anyio
async def test_setup_makes_one_automation_that_runs_the_playbook_for_approval(world):
    before = {"projects": len(projects.load()), "templates": len(tstore.list_templates())}
    out = await _install()
    assert out["state"] == "ready" and out["project_id"] == world["pid"]
    assert out["template_id"] is None
    (row,) = astore.list_all()
    action = row["config"]["action"]
    assert action["kind"] == "plugin" and action["plugin"] == "run_playbook"
    assert action["inputs"] == {
        "project_id": world["pid"],
        "flow_id": "review",
        "team": fx.TEAM,
        "start": "approval",
    }
    assert row["enabled"] and row["config"]["trigger"]["kind"] == "schedule"
    assert "max_run_minutes" not in row["config"]["policy"]
    assert row["made_from"]["item"] == ITEM
    # Nothing else was made: no project, no template, and the journal says so.
    assert len(projects.load()) == before["projects"]
    assert len(tstore.list_templates()) == before["templates"]
    states = {s: v["state"] for s, v in store.steps(out["id"]).items()}
    assert {states[s] for s in ("folder", "project", "template", "skill", "specialist")} == {
        "skipped"
    }
    assert states["automation"] == states["enable"] == "done"
    # The same request again is the same setup.
    again = await _install()
    assert again["id"] == out["id"] and len(astore.list_all()) == 1
    # Handed over like every other install, and no session limit is put on a mission's runs.
    assert install.migrate_records() == 1
    assert "max_run_minutes" not in astore.get(row["id"])["config"]["policy"]
    assert astore.get(row["id"])["enabled"]


@pytest.mark.anyio
async def test_a_team_that_changed_after_the_read_is_not_what_was_confirmed(world):
    body = _req()
    pv = install.preview(body)
    world["team"]["ctx"] = fx.team_context(
        specs=fx.pool(reviewer=fx.team_spec("reviewer2", "sonnet", ["code-review"])),
        library=fx.LIBRARY,
    )
    with pytest.raises(install.WorkflowError) as e:
        await install.install(
            {**body, "consent": True, "bound_digest": pv["bound_digest"]}, registry=None
        )
    assert e.value.status == 409 and astore.list_all() == []


@pytest.mark.parametrize(
    ("over", "why"),
    [
        ({"folder": "/home/operator/x"}, "folder does not go with this item"),
        ({"specialist": False}, "specialist does not go with this item"),
        ({"project_id": "nope"}, "does not have this playbook deployed"),
    ],
)
def test_a_mission_setup_takes_only_its_project(world, over, why):
    with pytest.raises(install.WorkflowError) as e:
        install.preview(_req(**over))
    assert e.value.status == 422 and why in str(e.value)
