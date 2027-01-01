"""Run a playbook (#2221 P3): the automation action that starts ONE mission per run — a sortie.

On a REAL deployment (`sortie_fixture`) and the real automations store: the stored shape, the
consent that discloses and binds the plan, the run (the operator's approval by default; the
approval and standing consent its run writes when unattended is released), and the item ledger
that decides, in the delivery's own admission, whether an event starts a run at all.
"""

from __future__ import annotations

import asyncio
import copy
import json
import sqlite3
import time

import pytest
from fastapi.testclient import TestClient

import sortie_fixture as fx
from agent_sessions import (
    ask_proposals,
    automation_loop,
    automation_runner,
    brand,
    mission_dispatch,
    missions,
    notifications,
    prefs,
    session_input,
    webhook_actions,
    webhooks,
)
from agent_sessions import automation_effect_lock as effect_lock
from agent_sessions import automations as model
from agent_sessions import automations_store as store
from agent_sessions import mission_sorties as sorties
from agent_sessions.actions import plugins, run_playbook
from agent_sessions.main import create_app
from agent_sessions.routes import automations as routes
from mission_team_fixture import context as team_context
from mission_team_fixture import spec as team_spec
from test_automations import _dead_token, _orphan
from test_playbook_review import setup  # noqa: F401 — the fixture

MAPPED = {
    "repo": {"path": "repository.html_url", "type": "choice", "choices": [fx.REPO_URL]},
    "number": {"path": "pull_request.number", "type": "number"},
    "revision": {"path": "pull_request.head.sha", "type": "text"},
}


@pytest.fixture(autouse=True)
def _loop_on(monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setattr(effect_lock, "WRITER_WAIT_S", 0.3)


@pytest.fixture
def world(setup, tmp_path, monkeypatch):  # noqa: F811
    folder, _body = setup
    entity = fx.deploy(folder, tmp_path, monkeypatch)
    state = fx.team_state(monkeypatch)
    yield {"project": entity, "folder": str(folder), "team": state, "pid": entity.id}
    missions.reset_schema_cache_for_test()


@pytest.fixture
def released(monkeypatch):
    monkeypatch.setenv(sorties.RELEASE_ENV, "1")


@pytest.fixture
def spawned(monkeypatch):
    out: list[dict] = []
    monkeypatch.setattr(automation_runner, "spawn", lambda run, registry=None: out.append(run))
    return out


def _action(pid: str, mapped: dict | None = None, **inputs) -> dict:
    a = {
        "kind": "plugin",
        "plugin": "run_playbook",
        "version": 1,
        "inputs": {"project_id": pid, "flow_id": "review", "team": fx.TEAM, **inputs},
    }
    return {**a, "from_delivery": mapped} if mapped else a


def _config(action: dict, trigger: dict | None = None, **policy) -> dict:
    return {
        "name": "Review every PR",
        "trigger": trigger or {"kind": "manual"},
        "action": action,
        "policy": {"concurrency": "allow", "max_concurrent": 3, **policy},
    }


def _hooked(pid: str, wid: str | None = None, mapped: dict | None = None, **inputs) -> dict:
    wid = wid or webhooks.create("forge")[0]["id"]
    return _config(
        _action(pid, mapped or MAPPED, item="pull_request", **inputs),
        {"kind": "webhook", "webhook_id": wid},
    )


def _made(cfg: dict) -> str:
    aid = routes._create(copy.deepcopy(cfg))["id"]
    pub = routes.public(store.get(aid))
    routes._enable(
        aid, {"revision": pub["revision"], "consent": True, "scope_digest": pub["scope_digest"]}
    )
    return aid


def _manual_run(aid: str) -> dict:
    res = store.begin_run(aid, trigger="manual", slot=f"manual:{time.time_ns()}", fire_at=None)
    assert res["claimed"], res
    return res["run"]


def _execute(run_: dict) -> dict:
    return asyncio.run(automation_runner.execute(run_, registry=None))


def _event(number: int = 41, sha: str = "abc123", url: str = fx.REPO_URL, **extra) -> dict:
    return {
        "action": "synchronized",
        "repository": {"html_url": url, "full_name": fx.REPO},
        "pull_request": {"number": number, "head": {"sha": sha}, "title": "Fix totals"},
        **extra,
    }


def _deliver(aid: str, payload: dict) -> None:
    wid = store.get(aid)["config"]["trigger"]["webhook_id"]
    asyncio.run(
        webhook_actions.handle(
            aid,
            json.dumps(payload).encode(),
            {"x-forgejo-event": "pull_request"},
            registry=None,
            source=wid,
        )
    )


def _runs(aid: str) -> list[dict]:
    return store.list_runs(aid, limit=50)["runs"]


def _key(number: int = 41, url: str = fx.REPO_URL) -> str:
    return sorties.item_key(sorties.item_of("pull_request", {"repo": url, "number": str(number)}))


# ---- the stored shape ---------------------------------------------------------------------------


def test_the_stored_shape_is_strict_and_defaults_to_the_operators_approval(world):
    got = model.validate_action(_action(world["pid"]))
    assert got == {
        "kind": "plugin",
        "plugin": "run_playbook",
        "version": 1,
        "inputs": {
            "project_id": world["pid"],
            "flow_id": "review",
            "team": fx.TEAM,
            "start": "approval",
        },
    }
    per_item = model.validate_action(_action(world["pid"], MAPPED, item="pull_request"))
    assert per_item["inputs"]["per_item"] == run_playbook.PER_ITEM_DEFAULT
    assert per_item["from_delivery"] == MAPPED


@pytest.mark.parametrize(
    "inputs, mapped, why",
    [
        ({"start": "now"}, None, "start must be one of"),
        ({"autonomy": "dispatch"}, None, "does not take autonomy"),
        ({"bypass": "yes"}, None, "bypass must be true or false"),
        ({"team": {"o1.review": {"id": "reviewer"}}}, None, "needs version"),
        ({"team": {"o1.review": {"id": "reviewer", "version": 0}}}, None, "specialist version"),
        ({"team": {"o1.review": {"id": "../x", "version": 1}}}, None, "specialist id"),
        ({"team": [1]}, None, "team is an object"),
        ({"flow_id": "a/b"}, None, "procedure id"),
        ({"item": "commit"}, MAPPED, "item must be one of"),
        ({"per_item": 2}, None, "per_item goes with an item"),
        ({"variable": "work_branch"}, None, "variable goes with an item"),
        ({}, MAPPED, "say which kind"),
        ({"item": "pull_request"}, None, "repo and number"),
        ({"item": "pull_request", "per_item": 0}, MAPPED, "per_item"),
        ({"item": "pull_request", "per_item": 21}, MAPPED, "per_item"),
        ({"item": "issue", "variable": "work_branch"}, MAPPED, "only a pull request picks"),
        (
            {"item": "pull_request"},
            {**MAPPED, "title": {"path": "pull_request.title", "type": "text"}},
            "nothing else is taken from a delivery",
        ),
        (
            {"item": "pull_request"},
            {**MAPPED, "repo": {"path": "repository.html_url", "type": "text"}},
            "a choice of the repository addresses",
        ),
        (
            {"item": "pull_request"},
            {**MAPPED, "repo": {**MAPPED["repo"], "choices": ["org/app"]}},
            "its web address",
        ),
        (
            {"item": "pull_request"},
            {**MAPPED, "number": {"path": "pull_request.number", "type": "text"}},
            "its type must be number",
        ),
    ],
)
def test_a_shape_outside_the_contract_is_refused(world, inputs, mapped, why):
    with pytest.raises(model.AutomationError, match=why):
        model.validate_config(
            _config(
                _action(world["pid"], mapped, **inputs),
                {"kind": "webhook", "webhook_id": "0a1b2c3d4e5f6a7b"} if mapped else None,
            )
        )


def test_a_delivery_never_chooses_the_project_the_procedure_or_the_team(world):
    """Only repo, number and revision can be mapped, each typed; nothing else of the action can
    come from a delivery."""
    for field in ("project_id", "flow_id", "team", "start", "variable", "per_item", "item"):
        with pytest.raises(model.AutomationError, match="nothing else is taken"):
            model.validate_action(
                _action(
                    world["pid"],
                    {**MAPPED, field: {"path": "x", "type": "text"}},
                    item="pull_request",
                )
            )


# ---- save: what the world must hold -------------------------------------------------------------


def test_a_run_per_item_needs_a_webhook(world):
    cfg = _config(_action(world["pid"], MAPPED, item="pull_request"))
    with pytest.raises(model.AutomationError, match="only a webhook delivery can fill"):
        routes._create(cfg)


def test_unattended_is_refused_at_save_where_the_install_switched_it_off(world, monkeypatch):
    monkeypatch.setenv(sorties.RELEASE_ENV, "0")
    cfg = _config(_action(world["pid"], start="unattended"), expires_at=time.time() + 86400)
    with pytest.raises(model.AutomationError, match="switched off"):
        routes._create(cfg)


@pytest.mark.parametrize("ahead", [None, 31 * 86400])
def test_unattended_needs_an_expiry_at_most_thirty_days_ahead(world, released, ahead):
    policy = {} if ahead is None else {"expires_at": time.time() + ahead}
    with pytest.raises(model.AutomationError, match="at most 30 days ahead"):
        routes._create(_config(_action(world["pid"], start="unattended"), **policy))
    ok = _config(_action(world["pid"], start="unattended"), expires_at=time.time() + 29 * 86400)
    assert routes._create(ok)["id"]


@pytest.mark.parametrize(
    "inputs, why",
    [
        ({"flow_id": "nope"}, "no procedure 'nope'"),
        ({"team": {"o1.review": {"id": "reviewer", "version": 1}}}, "exactly this procedure's"),
        ({"team": {**fx.TEAM, "o1.fix": {"id": "reviewer", "version": 1}}}, "reviewer"),
        ({"project_id": "p-nope"}, "unknown project"),
    ],
)
def test_a_procedure_or_team_that_cannot_run_is_refused_at_save(world, inputs, why):
    with pytest.raises(model.AutomationError, match=why):
        routes._create(_config(_action(world["pid"], **inputs)))


def test_a_variable_must_be_one_the_procedure_lets_a_pull_request_pick(world):
    with pytest.raises(model.AutomationError, match="not an input this procedure lets you pick"):
        routes._create(_hooked(world["pid"], variable="repo"))
    other = {**MAPPED, "repo": {**MAPPED["repo"], "choices": ["https://forge.example/org/other"]}}
    with pytest.raises(model.AutomationError, match="org/other is not it"):
        routes._create(_hooked(world["pid"], mapped=other, variable="work_branch"))
    assert routes._create(_hooked(world["pid"], variable="work_branch"))["id"]


# ---- the consent --------------------------------------------------------------------------------


def test_the_consent_shows_the_plan_the_team_and_who_approves(world):
    pub = routes._create(_hooked(world["pid"], variable="work_branch"))
    lines = "\n".join(pub["scope_lines"])
    assert "Action: Run a playbook" in lines
    assert f"Each run starts ONE mission in project {world['pid']}, in {world['folder']}" in lines
    assert "“Review a pull request” (review) of the playbook “Review playbook”" in lines
    assert "Team: o1.fix: fixer v1; o1.review: reviewer v1" in lines
    assert "WAITS: no agent starts until you approve" in lines
    assert "Step o1.review: reviewer v1" in lines, "the approval card's own lines"
    assert "Only these repositories: https://forge.example/org/app" in lines
    assert "at most one run going, and at most 4 runs ever" in lines
    assert "The pull request's number picks work_branch" in lines
    assert "Its agents ask before using a tool" in lines and "Nothing here merges" in lines
    assert "Permission bypass: off (a run's agents ask before using a tool)" in lines
    assert "Starts no session" not in lines
    target = pub["scope"]["target"]
    assert target["plan"] == sorties.template(world["pid"], "review", fx.TEAM)["plan"]["digest"]
    assert target["start"] == "approval" and target["team"] == fx.TEAM


def test_unattended_is_said_in_the_consent(world, released):
    cfg = _config(_action(world["pid"], start="unattended"), expires_at=time.time() + 86400)
    lines = "\n".join(routes._create(cfg)["scope_lines"])
    assert "UNATTENDED: each run approves this plan itself" in lines
    assert "WAITS" not in lines


@pytest.mark.parametrize(
    "change, words",
    [
        ({"start": "unattended"}, "who approves each run"),
        ({"per_item": 9}, "a different number of runs per item"),
        ({"flow_id": "notes", "team": {"o1.write": {"id": "fixer", "version": 1}}}, "procedure"),
    ],
)
def test_any_change_of_what_a_run_does_asks_for_consent_again(world, released, change, words):
    cfg = _hooked(world["pid"])
    cfg["policy"]["expires_at"] = time.time() + 86400
    aid = _made(cfg)
    row = store.get(aid)
    action = copy.deepcopy(row["config"]["action"])
    action["inputs"].update(change)
    with pytest.raises(model.AutomationError, match="widens") as e:
        routes._patch(aid, {"revision": row["revision"], "action": action})
    assert any(words in w for w in e.value.extra["widened"]), e.value.extra["widened"]


def _skip(aid: str, on: bool, **body) -> None:
    row = store.get(aid)
    action = copy.deepcopy(row["config"]["action"])
    if on:
        action["inputs"]["bypass"] = True
    else:
        action["inputs"].pop("bypass", None)
    routes._patch(aid, {"revision": row["revision"], "action": action, **body})


def test_skipping_prompts_is_its_own_consent_and_taking_it_back_needs_none(world):
    """#3022: on widens, and the consent says what it gives up; off is saved as it is."""
    aid = _made(_config(_action(world["pid"])))
    before = store.get(aid)["consented_scope"]
    assert before["bypass"] is False and "bypass" not in before["target"]
    with pytest.raises(model.AutomationError, match="widens") as e:
        _skip(aid, True)
    assert len(e.value.extra["widened"]) == 1 and "bypass" in e.value.extra["widened"][0]
    _skip(aid, True, consent=True, scope_digest=e.value.extra["scope_digest"])
    row = store.get(aid)
    assert row["consented_scope"]["bypass"] is True
    lines = "\n".join(routes.public(row)["scope_lines"])
    assert "Permission bypass: ON" in lines and "Nothing stops its agents before they" in lines
    assert "ask before using a tool" not in lines
    _skip(aid, False)
    assert store.get(aid)["consented_scope"] == before


@pytest.mark.parametrize("default", [True, False])
@pytest.mark.parametrize("chosen", [True, False])
def test_a_runs_mission_follows_its_automation_and_never_the_default(world, default, chosen):
    """#3022: the automation's own approved choice, whatever the operator's default says."""
    prefs.set_agent_defaults({"bypass": default})
    aid = _made(_config(_action(world["pid"], **({"bypass": True} if chosen else {}))))
    run_ = _manual_run(aid)
    _execute(run_)
    mid = store.get_run(run_["id"])["mission_id"]

    def skips(engine: str = "claude-api") -> bool:
        return mission_dispatch.bypass_for(mid, world["pid"], engine)

    assert skips() is chosen
    if not chosen:
        # A later consent never reaches back to a run approved without it.
        with pytest.raises(model.AutomationError) as e:
            _skip(aid, True)
        _skip(aid, True, consent=True, scope_digest=e.value.extra["scope_digest"])
        assert skips() is False
        return
    assert skips("codex") is ask_proposals.can_bypass("codex")
    epoch = session_input.current_policy_epoch("mission")
    _skip(aid, False)
    assert skips() is False, "taken back: what has not started asks"
    assert session_input.current_policy_epoch("mission") == epoch + 1, "inside the launch fence"


def test_a_deleted_automation_grants_nothing_and_a_busy_fence_keeps_it(world, monkeypatch):
    aid = _made(_config(_action(world["pid"], bypass=True)))
    run_ = _manual_run(aid)
    _execute(run_)
    mid = store.get_run(run_["id"])["mission_id"]
    assert mission_dispatch.bypass_for(mid, world["pid"], "claude-api") is True

    def busy(scope=None):
        raise session_input.AuthorityFenceBusy("busy")

    with monkeypatch.context() as m:
        m.setattr(session_input, "policy_transaction", busy)
        with pytest.raises(store.StoreError) as e:
            store.delete(aid)
        assert e.value.status == 503 and store.get(aid)
    store.delete(aid)
    assert mission_dispatch.bypass_for(mid, world["pid"], "claude-api") is False


def test_a_narrower_per_item_count_still_asks(world):
    """Every field of the target is compared for equality: no direction is waved through."""
    aid = _made(_hooked(world["pid"]))
    row = store.get(aid)
    action = copy.deepcopy(row["config"]["action"])
    action["inputs"]["per_item"] = 1
    with pytest.raises(model.AutomationError, match="widens"):
        routes._patch(aid, {"revision": row["revision"], "action": action})


# ---- the run: the operator approves each one ----------------------------------------------------


def test_a_run_plans_one_mission_and_stays_started_until_the_mission_ends(world):
    aid = _made(_config(_action(world["pid"])))
    res = _execute(_manual_run(aid))
    run = store.get_run(res["run"]["id"])
    assert run["outcome"] == "started", run
    assert "waits for your approval" in run["reason"]
    mid = run["mission_id"]
    steps = [s["step"] for s in run["steps"]]
    assert steps.index(store.MISSION_PENDING_STEP) < steps.index("mission_created")
    assert steps.index("mission_created") < steps.index(store.SORTIE_STEP)
    m = missions.get_mission(mid)
    assert m["state"] == "planned" and m["project_id"] == world["pid"]
    assert missions.approval(mid) is None, "the operator approves it on its card"
    assert missions.sortie(mid)["automation_id"] == aid
    assert run["inputs"]["procedure"] == "Review a pull request"
    # The run follows its mission: abandoned by the operator → the run failed.
    assert [r["id"] for r in store.pending_missions()] == [run["id"]]
    missions.set_state(mid, "planned", "abandoned", outcome="abandoned")
    sched = automation_loop.Scheduler()
    asyncio.run(sched.tick())
    sched.release()
    assert store.get_run(run["id"])["outcome"] == "failed"


def test_a_specialist_edited_since_the_consent_starts_nothing_and_asks_again(world):
    aid = _made(_config(_action(world["pid"])))
    world["team"]["ctx"] = team_context(
        specs=fx.pool(reviewer=team_spec("reviewer", "sonnet", ["code-review"], version=2)),
        library=fx.LIBRARY,
    )
    res = _execute(_manual_run(aid))
    assert res["run"]["outcome"] == "refused" and "approval again" in res["run"]["reason"]
    assert store.get(aid)["needs_reapproval"]
    assert missions.list_missions()["total"] == 0


def test_a_drift_found_only_at_the_launch_abandons_the_mission_and_asks_again(world, monkeypatch):
    """The pins matched at the run's first check and moved before the plan was written."""
    aid = _made(_config(_action(world["pid"])))
    real = store.add_step

    def then_edited(rid, step, detail=""):
        real(rid, step, detail)
        if step == store.MISSION_PENDING_STEP:
            world["team"]["ctx"] = team_context(
                specs=fx.pool(fixer=team_spec("fixer", "opus", ["forgejo-pr-flow"])),
                library=fx.LIBRARY,
            )

    monkeypatch.setattr(store, "add_step", then_edited)
    res = _execute(_manual_run(aid))
    run = store.get_run(res["run"]["id"])
    assert run["outcome"] == "refused" and "not the one you approved" in run["reason"]
    assert store.get(aid)["needs_reapproval"]
    assert missions.get_mission(run["mission_id"])["state"] == "abandoned"
    assert missions.approval(run["mission_id"]) is None


def test_a_disable_before_the_mission_exists_starts_nothing(world, monkeypatch):
    aid = _made(_config(_action(world["pid"])))
    real = store.set_inputs

    def then_disabled(rid, inputs):
        real(rid, inputs)
        routes._simple(aid, "disable")

    monkeypatch.setattr(store, "set_inputs", then_disabled)
    res = _execute(_manual_run(aid))
    assert res["run"]["outcome"] == "stopped" and "turned it off" in res["run"]["reason"]
    assert missions.list_missions()["total"] == 0


def test_a_run_per_item_without_a_delivery_is_refused(world):
    aid = _made(_hooked(world["pid"]))
    res = _execute(_manual_run(aid))
    assert res["run"]["outcome"] == "refused"
    assert missions.list_missions()["total"] == 0


# ---- the run: unattended ------------------------------------------------------------------------


def _unattended(world, trigger: dict | None = None, **inputs) -> str:
    cfg = _config(
        _action(world["pid"], start="unattended", **inputs),
        trigger,
        expires_at=time.time() + 7 * 86400,
    )
    return _made(cfg)


def test_an_unattended_run_starts_its_mission_under_the_automations_consent(world, released):
    aid = _unattended(world)
    res = _execute(_manual_run(aid))
    run = store.get_run(res["run"]["id"])
    assert run["outcome"] == "started" and "standing consent" in run["reason"]
    mid = run["mission_id"]
    approval, consent = missions.approval(mid), missions.consent(mid)
    row = store.get(aid)
    assert consent["scope"]["automation"]["id"] == aid
    assert consent["scope"]["automation"]["run"] == run["id"]
    assert consent["expires_at"] <= row["config"]["policy"]["expires_at"]
    assert sorties.authority(mid, approval["id"]) == ("consent", consent["id"], "")
    assert sorties.automation_state(aid, consent["scope"]["automation"]["scope"]) == ("ok", "")


@pytest.mark.parametrize(
    ("value", "on"), [(None, True), ("1", True), ("0", False), ("", False), ("true", False)]
)
def test_unattended_is_on_unless_the_install_switched_it_off(monkeypatch, value, on):
    if value is None:
        monkeypatch.delenv(sorties.RELEASE_ENV, raising=False)
    else:
        monkeypatch.setenv(sorties.RELEASE_ENV, value)
    assert sorties.unattended_released() is on


def test_a_schedule_starts_an_unattended_mission_on_a_default_install(world, monkeypatch):
    """No switch in the environment: a scheduled slot starts the mission under a consent."""
    monkeypatch.delenv(sorties.RELEASE_ENV, raising=False)
    aid = _unattended(
        world,
        {"kind": "schedule", "cadence": {"kind": "daily", "time": "07:00"}, "tz": "UTC"},
    )
    begun = store.begin_run(aid, trigger="schedule", slot="S1", fire_at=time.time())
    assert begun["claimed"], begun
    run = store.get_run(_execute(begun["run"])["run"]["id"])
    assert run["outcome"] == "started" and "standing consent" in run["reason"]
    mid = run["mission_id"]
    assert sorties.authority(mid, missions.approval(mid)["id"])[0] == "consent"


def test_the_release_switch_is_read_again_at_every_run(world, released, monkeypatch):
    aid = _unattended(world)
    monkeypatch.setenv(sorties.RELEASE_ENV, "0")
    res = _execute(_manual_run(aid))
    assert res["run"]["outcome"] == "refused" and "switched off" in res["run"]["reason"]
    assert missions.list_missions()["total"] == 0


@pytest.mark.parametrize("how", ["disable", "delete", "edit", "expire"])
def test_withdrawing_the_automation_withdraws_its_sorties_consent(world, released, how):
    aid = _unattended(world)
    run = store.get_run(_execute(_manual_run(aid))["run"]["id"])
    mid = run["mission_id"]
    approval, consent = missions.approval(mid), missions.consent(mid)
    given = consent["scope"]["automation"]["scope"]
    row = store.get(aid)
    if how == "disable":
        routes._simple(aid, "disable")
    elif how == "delete":
        routes._delete(aid, row["revision"])
    elif how == "edit":
        # A narrowing edit needs no consent, and is still not the scope this run started under.
        routes._patch(
            aid, {"revision": row["revision"], "policy": {**row["config"]["policy"],
                                                         "max_runs_per_day": 1}}
        )  # fmt: skip
    else:
        later = row["config"]["policy"]["expires_at"] + 1
        assert sorties.automation_state(aid, given, now=later)[0] == "revoked"
        return
    assert sorties.automation_state(aid, given)[0] == "revoked"
    assert missions.consent(mid, consent["id"])["revoked_at"] is not None, "revoked by the write"
    assert sorties.authority(mid, approval["id"]) == ("consent", consent["id"], "")


def test_a_pause_holds_a_sortie_and_revokes_nothing(world, released):
    aid = _unattended(world)
    run = store.get_run(_execute(_manual_run(aid))["run"]["id"])
    mid = run["mission_id"]
    approval, consent = missions.approval(mid), missions.consent(mid)
    routes._simple(aid, "pause")
    assert sorties.authority(mid, approval["id"])[0] == "hold"
    assert missions.consent(mid, consent["id"])["revoked_at"] is None
    routes._simple(aid, "resume")
    assert sorties.authority(mid, approval["id"]) == ("consent", consent["id"], "")


# ---- the item ledger: the delivery's admission --------------------------------------------------


def test_a_delivery_opens_its_item_and_the_run_names_its_mission(world, spawned):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event())
    assert len(spawned) == 1
    assert spawned[0]["inputs"]["delivered"] == {
        "repo": fx.REPO_URL,
        "number": "41",
        "revision": "abc123",
    }
    [item] = store.ledger(aid)
    assert (item["item"], item["state"], item["sorties"]) == (_key(), "open", 1)
    assert item["label"] == "pull request #41 of org/app on forge.example"
    _execute(spawned[0])
    run = store.get_run(spawned[0]["id"])
    assert run["outcome"] == "started"
    [item] = store.ledger(aid)
    assert item["state"] == "open" and item["mission_id"] == run["mission_id"]
    assert missions.sortie(run["mission_id"])["item"] == _key()
    assert "pull request #41" in missions.get_mission(run["mission_id"])["instruction"]


def test_an_event_for_an_item_whose_run_is_going_starts_no_second_run(world, spawned):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event(sha="one"))
    _execute(spawned[0])
    _deliver(aid, _event(sha="two"))
    _deliver(aid, _event(sha="two", updated="again"))
    assert len(spawned) == 1
    skipped = [r for r in _runs(aid) if r["outcome"] == "skipped"]
    assert [r["reason"] for r in skipped] == [store.SORTIE_BUSY_REASON], "recorded once"
    assert missions.list_missions()["total"] == 1
    # Not claimed: when the run is over, the same event may be delivered again and then run.
    store.conclude(spawned[0]["id"], "ok", "mission done")
    _deliver(aid, _event(sha="two"))
    assert len(spawned) == 2


def test_a_redelivered_event_never_runs_twice_even_after_a_restart(world, spawned):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event(sha="one"))
    _execute(spawned[0])
    store.conclude(spawned[0]["id"], "ok", "mission done")
    # The same revision again, the body different (a fresh timestamp), and the store reopened.
    _deliver(aid, _event(sha="one", sent_at="later"))
    _deliver(aid, _event(sha="one"))
    assert len(spawned) == 1 and len(_runs(aid)) == 1
    [item] = store.ledger(aid)
    assert (item["state"], item["sorties"], item["outcome"]) == ("closed", 1, "ok")


def test_one_delivery_feeds_two_automations_each_with_its_own_ledger(world, spawned):
    wid = webhooks.create("forge")[0]["id"]
    first = _made(_hooked(world["pid"], wid))
    second = _made({**_hooked(world["pid"], wid), "name": "Second opinion"})
    for aid in (first, second):
        _deliver(aid, _event())
    assert sorted(r["automation_id"] for r in spawned) == sorted([first, second])
    for run_ in spawned:
        _execute(run_)
    mids = {store.get_run(r["id"])["mission_id"] for r in spawned}
    assert len(mids) == 2
    assert [i["mission_id"] for i in store.ledger(first)] != [
        i["mission_id"] for i in store.ledger(second)
    ]
    # One automation's item being busy never holds the other's.
    store.conclude(next(r["id"] for r in spawned if r["automation_id"] == first), "ok", "done")
    for aid in (first, second):
        _deliver(aid, _event(sha="next"))
    assert [r["automation_id"] for r in spawned[2:]] == [first]


def test_two_forges_and_two_numbers_are_different_items(world, spawned):
    other = "https://other.example/org/app"
    mapped = {**MAPPED, "repo": {**MAPPED["repo"], "choices": [fx.REPO_URL, other]}}
    aid = _made(_hooked(world["pid"], mapped=mapped))
    _deliver(aid, _event())
    _deliver(aid, _event(url=other))
    _deliver(aid, _event(number=42))
    assert len(spawned) == 3
    assert {i["item"] for i in store.ledger(aid)} == {_key(), _key(url=other), _key(42)}


def test_a_repository_that_was_not_approved_starts_nothing(world, spawned):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event(url="https://forge.example/evil/app"))
    assert spawned == [] and store.ledger(aid) == []
    [run] = _runs(aid)
    assert run["outcome"] == "refused" and "nothing started" in run["reason"]


def test_per_item_ever_counts_across_pushes(world, spawned):
    aid = _made(_hooked(world["pid"], per_item=2))
    for n, sha in enumerate(("one", "two", "three", "four")):
        _deliver(aid, _event(sha=sha))
        if n < 2:
            _execute(spawned[n])
            store.conclude(spawned[n]["id"], "ok", "mission done")
    assert len(spawned) == 2
    reasons = [r["reason"] for r in _runs(aid) if r["outcome"] == "skipped"]
    assert reasons == [store.SORTIE_PER_ITEM_REASON.format(n=2)] * 2
    [item] = store.ledger(aid)
    assert (item["state"], item["sorties"]) == ("closed", 2)
    # Another item of the same automation has its own count.
    _deliver(aid, _event(number=42, sha="one"))
    assert len(spawned) == 3


def test_a_run_that_was_stopped_before_it_started_anything_does_not_use_up_the_item(
    world, spawned, monkeypatch
):
    aid = _made(_hooked(world["pid"], per_item=1))
    _deliver(aid, _event(sha="one"))
    real = store.set_inputs

    def then_paused(rid, inputs):
        real(rid, inputs)
        routes._simple(aid, "pause")

    with monkeypatch.context() as m:
        m.setattr(store, "set_inputs", then_paused)
        res = _execute(spawned[0])
    assert res["run"]["outcome"] == "stopped"
    [item] = store.ledger(aid)
    assert (item["state"], item["sorties"], item["outcome"]) == ("closed", 0, "stopped")
    routes._simple(aid, "resume")
    _deliver(aid, _event(sha="two"))
    assert len(spawned) == 2


def test_a_run_refused_at_the_launch_closes_its_item(world, spawned):
    aid = _made(_hooked(world["pid"], variable="work_branch"))
    # No forge to ask: the pull request can't be found, so nothing is planned.
    _deliver(aid, _event())
    res = _execute(spawned[0])
    assert res["run"]["outcome"] == "refused" and "nothing started" in res["run"]["reason"]
    [item] = store.ledger(aid)
    assert (item["state"], item["outcome"], item["sorties"]) == ("closed", "refused", 1)


# ---- a stop in the middle: unknown, never replayed ----------------------------------------------


def test_a_stop_after_the_mission_may_exist_leaves_the_item_unknown_and_never_replays(
    world, spawned, monkeypatch
):
    said: list[dict] = []
    monkeypatch.setattr(
        automation_runner,
        "_announce",
        lambda title, reason, key, **kw: said.append(
            {"title": title, "reason": reason, "key": key}
        ),
    )
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event(sha="one"))
    rid = spawned[0]["id"]
    store.add_step(rid, store.MISSION_PENDING_STEP, world["pid"])
    _orphan(rid, _dead_token())
    assert store.recover_interrupted() == [rid]
    assert store.get_run(rid)["outcome"] == "interrupted"
    [item] = store.ledger(aid)
    assert (item["state"], item["outcome"]) == ("unknown", "interrupted")
    # Nothing starts for it again, whatever arrives, and the operator hears of it once.
    _deliver(aid, _event(sha="one"))
    _deliver(aid, _event(sha="two"))
    assert len(spawned) == 1
    assert store.SORTIE_UNKNOWN_REASON in [r["reason"] for r in _runs(aid)]
    automation_runner.tell_unknown_items()
    automation_runner.tell_unknown_items()
    assert [s["key"] for s in said] == [store.unknown_key(aid, rid)]
    assert "pull request #41" in said[0]["reason"] and "Nothing was replayed" in said[0]["reason"]
    # Another item is not held by it.
    _deliver(aid, _event(number=42))
    assert len(spawned) == 2


def test_the_operator_clears_an_unknown_item_and_it_may_run_again(world, spawned, monkeypatch):
    retracted: list[str] = []
    monkeypatch.setattr(notifications, "dismiss_for_action", retracted.append)
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event(sha="one"))
    rid = spawned[0]["id"]
    _orphan(rid, _dead_token())
    store.recover_interrupted()
    with pytest.raises(model.AutomationError, match="clearing takes"):
        routes._clear_item(aid, {"item": _key(), "state": "open"})
    with pytest.raises(store.NotFound):
        routes._clear_item(aid, {"item": _key(99)})
    got = routes._clear_item(aid, {"item": _key()})
    assert got["item"]["state"] == "closed" and got["item"]["outcome"] == "cleared"
    assert got["item"]["sorties"] == 1, "its count is kept"
    assert retracted == [store.unknown_key(aid, rid)]
    with pytest.raises(store.Conflict, match="not waiting for you"):
        routes._clear_item(aid, {"item": _key()})
    _deliver(aid, _event(sha="two"))
    assert len(spawned) == 2


def test_a_stop_after_the_launch_was_recorded_is_followed_not_unknown(world, spawned, monkeypatch):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event())
    rid = spawned[0]["id"]

    class Gone(BaseException):
        pass

    def stop(run, outcome, reason):
        raise Gone

    with monkeypatch.context() as m:
        m.setattr(plugins, "delivered", stop)
        with pytest.raises(Gone):
            run_playbook.effect(
                spawned[0],
                automation_runner.with_delivered(spawned[0]["scope"]["config"], spawned[0]),
                spawned[0]["scope"]["pins"],
            )
    run = store.get_run(rid)
    assert run["state"] == "dispatching" and run["mission_id"]
    _orphan(rid, _dead_token())
    assert store.recover_interrupted() == [], "nothing about it is interrupted"
    run = store.get_run(rid)
    assert (run["outcome"], run["reason"]) == (
        "started",
        brand.named(store.SORTIE_RECOVERED_REASON),
    )
    [item] = store.ledger(aid)
    assert item["state"] == "open" and item["mission_id"] == run["mission_id"]
    assert [r["id"] for r in store.pending_missions()] == [rid]


# ---- the close is atomic ------------------------------------------------------------------------


def test_a_runs_end_and_its_items_close_commit_together(world, spawned, monkeypatch):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event())
    _execute(spawned[0])
    rid = spawned[0]["id"]

    def broken(con, run_id, outcome, ts):
        raise sqlite3.OperationalError("disk I/O error")

    with monkeypatch.context() as m:
        m.setattr(store, "_ledger_settle", broken)
        with pytest.raises(sqlite3.OperationalError):
            store.conclude(rid, "ok", "mission done")
    assert store.get_run(rid)["outcome"] == "started", "neither half was written"
    assert store.ledger(aid)[0]["state"] == "open"
    store.conclude(rid, "ok", "mission done")
    assert store.get_run(rid)["outcome"] == "ok"
    [item] = store.ledger(aid)
    assert (item["state"], item["outcome"]) == ("closed", "ok") and item["closed_at"]


def test_a_review_keeps_the_item_open_until_the_operator_closes_the_mission(world, spawned):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event(sha="one"))
    _execute(spawned[0])
    rid = spawned[0]["id"]
    store.conclude(rid, "review", "mission is waiting for your review")
    assert store.ledger(aid)[0]["state"] == "open"
    _deliver(aid, _event(sha="two"))
    assert len(spawned) == 1
    store.conclude(rid, "ok", "mission done")
    assert store.ledger(aid)[0]["state"] == "closed"


def test_an_item_never_stays_busy_behind_a_run_that_is_over(world, spawned):
    """The backstop: whatever path ended a run without writing its item back, the next admission
    settles it first."""
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event(sha="one"))
    rid = spawned[0]["id"]
    con = sqlite3.connect(store.db_path())
    con.execute(
        "UPDATE automation_runs SET state='done', outcome='failed', finished_at=1 WHERE id=?",
        (rid,),
    )
    con.commit()
    con.close()
    _deliver(aid, _event(sha="two"))
    assert len(spawned) == 2
    assert store.ledger(aid)[0]["run_id"] == spawned[1]["id"]


def test_deleting_the_automation_takes_its_ledger_with_it(world, spawned):
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event())
    store.finish_run(spawned[0]["id"], "failed", "it broke")
    assert len(store.ledger(aid)) == 1
    routes._delete(aid, store.get(aid)["revision"])
    con = sqlite3.connect(store.db_path())
    assert con.execute("SELECT COUNT(*) FROM automation_ledger").fetchone()[0] == 0
    con.close()


# ---- the store's schema -------------------------------------------------------------------------


def test_a_v7_automations_store_gains_the_ledger_in_place(tmp_path, monkeypatch):
    aid = routes._create(
        {"name": "n", "trigger": {"kind": "manual"}, "policy": {},
         "action": {"kind": "tell_hq", "message": {"text": "hello"}}}
    )["id"]  # fmt: skip
    con = sqlite3.connect(store.db_path())
    con.execute("DROP TABLE automation_ledger")
    con.execute("ALTER TABLE automations DROP COLUMN made_from")  # a v7 file has no such column
    con.execute("PRAGMA user_version=7")
    con.commit()
    con.close()
    store._schema_done.discard(str(store.db_path()))
    assert store.get(aid)["name"] == "n"
    assert store.ledger(aid) == []
    con = sqlite3.connect(store.db_path())
    assert con.execute("PRAGMA user_version").fetchone()[0] == store.SCHEMA_VERSION >= 8
    con.close()


def test_a_v44_missions_store_gains_the_sortie_links_and_rolls_back(tmp_path):
    db = tmp_path / "m.sqlite3"
    missions.reset_schema_cache_for_test()
    missions._ready(db).close()
    con = sqlite3.connect(db)
    con.execute("DROP TABLE mission_sorties")
    con.execute("PRAGMA user_version=44")
    con.commit()
    con.close()
    missions.reset_schema_cache_for_test()
    missions._ready(db).close()
    con = sqlite3.connect(db)
    assert con.execute("PRAGMA user_version").fetchone()[0] == missions.SCHEMA_VERSION
    assert con.execute("SELECT COUNT(*) FROM mission_sorties").fetchone()[0] == 0
    con.close()
    assert missions.rollback_schema(44, path=db) == {"from": missions.SCHEMA_VERSION, "to": 44}
    missions.reset_schema_cache_for_test()


# ---- the routes ---------------------------------------------------------------------------------


@pytest.fixture
def api(auth_cfg, world):
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    r = client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert r.status_code == 303, r.text
    csrf = client.get("/api/config").json()["csrf"]
    return client, {"X-CSRF-Token": csrf, "Origin": auth_cfg.origin}


def test_the_wizards_read_needs_a_login_and_lists_the_projects_procedures(api, auth_cfg, world):
    client, _hdr = api
    url = "/api/actions/procedures"
    anon = TestClient(create_app(auth_cfg), base_url="https://testserver")
    assert anon.get(url, params={"project_id": world["pid"]}).status_code == 401
    r = client.get(url, params={"project_id": world["pid"]})
    assert r.status_code == 200, r.text
    assert r.headers["cache-control"] == "no-store"
    body = r.json()
    review = next(p for p in body["procedures"] if p["flow_id"] == "review")
    assert review["team"] == fx.TEAM and body["unattended"] is True
    assert client.get(url, params={"project_id": "p-nope"}).status_code == 404


def test_clearing_an_item_is_the_operators_write(api, world, spawned):
    client, hdr = api
    aid = _made(_hooked(world["pid"]))
    _deliver(aid, _event())
    _orphan(spawned[0]["id"], _dead_token())
    store.recover_interrupted()
    got = client.get(f"/api/automations/{aid}").json()
    assert [i["state"] for i in got["ledger"]] == ["unknown"]
    url = f"/api/automations/{aid}/ledger/clear"
    assert client.post(url, json={"item": _key()}).status_code == 403, "no CSRF token"
    assert store.ledger(aid)[0]["state"] == "unknown"
    r = client.post(url, json={"item": _key()}, headers=hdr)
    assert r.status_code == 200, r.text
    assert [i["state"] for i in r.json()["ledger"]] == ["closed"]
    assert client.post(url, json={"item": _key()}, headers=hdr).status_code == 409
    assert client.post(url, json={"item": _key(7)}, headers=hdr).status_code == 404


def test_pausing_passes_the_fence_of_each_unattended_mission_and_says_when_it_could_not(
    api, world, released, monkeypatch
):
    """The pause is ordered against a step effect in flight: it passes each open unattended
    mission's write fence after it committed, and a fence it could not pass is `in_flight`."""
    from agent_sessions import mission_fence

    client, headers = api
    aid = _unattended(world)
    mid = store.get_run(_execute(_manual_run(aid))["run"]["id"])["mission_id"]
    passed: list[str] = []

    async def fence(mission_id, fn, **_k):
        assert store.get(aid)["paused"], "the pause is committed before the fence is passed"
        passed.append(mission_id)
        return fn()

    monkeypatch.setattr(mission_fence, "fenced_write", fence)
    r = client.post(f"/api/automations/{aid}/pause", headers=headers)
    assert r.status_code == 200 and r.json()["in_flight"] is False
    assert passed == [mid]
    client.post(f"/api/automations/{aid}/resume", headers=headers)

    async def busy(mission_id, fn, **_k):
        raise missions.MissionError("the fence is held; try again", status=503)

    monkeypatch.setattr(mission_fence, "fenced_write", busy)
    r = client.post(f"/api/automations/{aid}/pause", headers=headers)
    assert r.status_code == 200 and r.json()["in_flight"] is True
    assert store.get(aid)["paused"]
