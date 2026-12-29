"""HQ starts a session on the model and effort level the Commander named.

Before this, `propose_session` had no way to name either: only a specialist pinned them, so HQ told
the Commander it "can't set GPT-6.3-Astra and High reasoning on a direct launch" and offered the
agent's defaults instead. Now a plain card takes ``model_index`` / ``effort_index`` from
`list_agent_models` for that agent in the same turn, as a specialist card does (#1938):

* **The card shows them** as their own fields (``model``, ``effort``), never inside the agent's
  text, where the text guard withholds a dated model id as credential-shaped.
* **The tap starts exactly them:** a terminal card hands the dispatcher ``model``; an API card hands
  `mission_structured.hq_start` ``model`` and ``effort``, which re-validate both against the
  agent's list at the create.
* **Refused, nothing written:** an index from a list this turn never fetched, an effort without a
  model, an effort the model does not list, either one beside a specialist.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures

from __future__ import annotations

import json

import pytest

from agent_sessions import (
    ask_proposals,
    ask_specialists,
    ask_store,
    headless_dispatch,
    mission_structured,
    model_choice,
)
from agent_sessions.plugins import manifest
from test_ask_orchestrator import (  # noqa: F401 — fixtures are used by name
    ai,
    answer,
    app,
    call,
    calls,
)
from test_ask_sessions import BRIEF, live, world  # noqa: F401 — fixtures are used by name

#: What `ask_specialists.agent_models` lists for the agent: its default first, then its models
#: (the fixture serves all but the first as the agent's whole list, `offered_models`).
MODELS = [
    {"id": "default", "label": "the agent's default", "efforts": []},
    {"id": "gpt-6.3-astra", "label": "GPT-6.3-Astra", "efforts": ["low", "medium", "high"]},
    # A dated id: the free-text guard reads it as a credential, so it must never ride in text.
    {"id": "claude-sonnet-4-5-20250929", "label": "", "efforts": []},
]


@pytest.fixture
def models(monkeypatch, world):
    # The agent's whole list (`offered_models`); the real `agent_models` caps what HQ is shown.
    world["offered"] = [(m["id"], m["label"], list(m["efforts"])) for m in MODELS[1:]]
    monkeypatch.setattr(ask_specialists, "offered_models", lambda engine: list(world["offered"]))
    world["extra"] = []
    stand_in = headless_dispatch.dispatch

    async def dispatch(*, model=None, **kw):
        world["extra"].append({"model": model})
        return await stand_in(**kw)

    monkeypatch.setattr(headless_dispatch, "dispatch", dispatch)
    return world


@pytest.fixture
def api(models, monkeypatch):
    """Claude as an API client, and `hq_start` a stand-in that records the model and effort."""
    monkeypatch.setattr(ask_proposals, "is_api", lambda engine: True)
    monkeypatch.setattr(ask_proposals, "start_state", lambda engine: (True, ""))
    models["api"] = []

    async def hq_start(*, proposal_id, engine, cwd, brief, on_key, check, **kw):
        models["api"].append({k: kw.get(k) for k in ("model", "effort", "specialist")})
        session_id, _ = mission_structured.hq_ids(proposal_id)
        out = headless_dispatch.Dispatch(
            key=f"{engine}:{session_id}", engine=engine, native=session_id, cwd=cwd
        )
        on_key(out.key)
        ok, why = check()
        if not ok:
            out.reason = why
            return out
        out.launched = out.started = out.briefed = True
        out.seed_outcome = "delivered"
        return out

    monkeypatch.setattr(mission_structured, "hq_start", hq_start)
    return models


def _ask(a, ai, args: dict, *, lists=("list_projects", "list_agents", "list_agent_models")):
    reads = [(n, {"engine_index": 0} if n == "list_agent_models" else {}) for n in lists]
    script = ai(
        calls(*reads),
        call(
            "propose_session",
            {"project_index": 0, "engine_index": 0, "brief": BRIEF, **args},
            cid="s",
        ),  # fmt: skip
        answer("I proposed the session; start it from the card."),
    )
    cid = a.new()
    turn = a.ask(cid, "start codex on api with gpt-6.3-astra, high reasoning").json()["turn"]
    return cid, turn, json.loads(script.tool_results(2)[-1]["content"])


def test_list_agent_models_names_the_indexes_a_session_card_takes(app, ai, models):
    reads = calls(("list_agents", {}), ("list_agent_models", {"engine_index": 0}))
    script = ai(reads, answer("ok"))
    app.ask(app.new(), "which models does it have?")
    listed = json.loads(script.tool_results(1)[-1]["content"])
    assert listed["models"][1] == {
        "index": 1,
        "model": "gpt-6.3-astra",
        "name": "GPT-6.3-Astra",
        "efforts": [
            {"index": 0, "level": "low"},
            {"index": 1, "level": "medium"},
            {"index": 2, "level": "high"},
        ],  # fmt: skip
    }


def test_a_card_with_a_model_and_effort_shows_both_and_the_tap_starts_them(live, ai, api):
    cid, turn, result = _ask(live, ai, {"model_index": 1, "effort_index": 2})
    assert result["proposed"] is True
    assert result["model"] == "gpt-6.3-astra" and result["effort"] == "high"
    (card,) = turn["proposals"]
    assert card["agent"] == "Claude Code", "the model is its own field, never the agent's text"
    assert card["model"] == "gpt-6.3-astra" and card["effort"] == "high"
    (row,) = ask_store.read_proposals(cid)
    assert row["model"] == "gpt-6.3-astra" and row["effort"] == "high"
    assert api["api"] == []  # nothing starts before the tap
    assert live.decide(card["action_id"]).status_code == 202
    assert live.settled(cid)["state"] == "started"
    assert api["api"] == [{"model": "gpt-6.3-astra", "effort": "high", "specialist": None}]


def test_a_dated_model_id_is_kept_whole_on_the_card(live, ai, models):
    cid, turn, result = _ask(live, ai, {"model_index": 2})
    assert result["proposed"] is True, result
    (card,) = turn["proposals"]
    assert card["model"] == "claude-sonnet-4-5-20250929" and "effort" not in card
    assert card["agent"] == "Claude Code"
    assert live.decide(card["action_id"]).status_code == 202
    assert live.settled(cid)["state"] == "started"
    assert models["extra"] == [{"model": "claude-sonnet-4-5-20250929"}]


def test_a_terminal_card_hands_the_dispatcher_only_the_model(live, ai, models):
    cid, turn, _ = _ask(live, ai, {"model_index": 1})
    (card,) = turn["proposals"]
    live.decide(card["action_id"])
    assert live.settled(cid)["state"] == "started"
    assert models["extra"] == [{"model": "gpt-6.3-astra"}]


@pytest.mark.parametrize("args", [{}, {"model_index": 0}, {"model_index": 0, "effort_index": -1}])
def test_no_model_or_the_default_row_starts_on_the_agents_defaults(live, ai, api, args):
    cid, turn, result = _ask(live, ai, args)
    assert "model" not in result
    (card,) = turn["proposals"]
    assert "model" not in card and "effort" not in card
    (row,) = ask_store.read_proposals(cid)
    assert "model" not in row and "effort" not in row
    live.decide(card["action_id"])
    assert live.settled(cid)["state"] == "started"
    assert api["api"] == [{"model": None, "effort": None, "specialist": None}]


@pytest.mark.parametrize(
    "args, lists, needle",
    [
        ({"model_index": 1}, ("list_projects", "list_agents"), "call list_agent_models"),
        ({"model_index": 9}, None, "must be an index list_agent_models returned"),
        ({"effort_index": 2}, None, "an effort level belongs to a model"),
        ({"model_index": 1, "effort_index": 7}, None, "effort_index must be an index"),
        ({"model_index": 2, "effort_index": 0}, None, "effort_index must be an index"),
    ],
    ids=["not-listed", "forged-model", "effort-alone", "forged-effort", "model-lists-none"],
)
def test_a_model_or_effort_that_does_not_fit_writes_nothing(app, ai, models, args, lists, needle):
    kw = {"lists": lists} if lists else {}
    cid, turn, result = _ask(app, ai, args, **kw)
    assert needle in result["error"], result
    assert turn["proposals"] == [] and ask_store.read_proposals(cid) == []


def test_the_view_and_the_replacement_trace_carry_the_model():
    row = {"state": "pending", "engine": "codex", "model": "gpt-6.3-astra", "effort": "high"}
    view = ask_proposals.view(row)
    assert view["model"] == "gpt-6.3-astra" and view["effort"] == "high"
    assert "model" not in ask_proposals.view({"state": "pending", "engine": "codex"})
    old = {"kind": "session", "agent": "Codex"}
    new = {"kind": "session", "agent": "Codex", "model": "gpt-6.3-astra", "effort": "high"}
    assert ask_proposals.changes(old, new) == [
        {"field": "model", "from": "default", "to": "gpt-6.3-astra"},
        {"field": "effort", "from": "default", "to": "high"},
    ]


def test_plain_launch_args_never_hand_a_terminal_an_effort():
    row = {"model": "gpt-6.3-astra", "effort": "high"}
    assert ask_proposals.plain_launch_args(row) == {"model": "gpt-6.3-astra"}
    assert ask_proposals.plain_launch_args(row, api=True) == row
    assert ask_proposals.plain_launch_args({}) == {}
    assert ask_proposals.plain_launch_args({}, api=True) == {}


def _entry(**extra) -> dict:
    return {
        "id": "a" * 32,
        "turn_id": "0b5a3f7e-9d8c-4c1b-8a2e-1f3d5c7b9a0e",
        "kind": "session",
        "state": "pending",
        "engine": "codex",
        "project_id": "p1",
        "cwd": "/home/x/api",
        "real": "/home/x/api",
        "bypass_default": False,
        "brief": BRIEF,
        **extra,
    }


def test_the_store_keeps_a_well_formed_model_and_refuses_anything_else():
    kept = ask_store._admit_entry(_entry(model="gpt-6.3-astra", effort="high"), [], fresh=True)
    assert kept["model"] == "gpt-6.3-astra" and kept["effort"] == "high"
    assert "model" not in ask_store._admit_entry(_entry(), [], fresh=True)
    for bad in (
        {"model": "default"},
        {"model": "--yolo"},
        {"model": "gpt 6"},
        {"model": 3},
        {"effort": "high"},  # a level without a model
        {"model": "gpt-6.3-astra", "effort": "High!"},
        {"model": "gpt-6.3-astra", "specialist": {"id": "researcher", "version": 3}},
    ):
        with pytest.raises(ValueError):
            ask_store._admit_entry(_entry(**bad), [], fresh=True)


def test_the_stores_grammars_are_the_launchers():
    assert ask_store._MODEL_ID_RE.pattern == manifest._MODEL_ID_RE.pattern
    assert ask_store._EFFORT_RE.pattern == model_choice._EFFORT_RE.pattern


# ---- no model named: the New session form's preselection ----------------------------------------


def _project(monkeypatch, **ld):
    """Project p1 as the card's resolver reads it, with these session defaults (#1508)."""
    from agent_sessions import projects

    stored = {"p1": projects.Project(id="p1", name="api", launch_defaults=ld)}
    monkeypatch.setattr(projects, "load", lambda *a, **kw: stored)
    return stored


def _operator_defaults(monkeypatch, **per_engine):
    """`agent_defaults.session_defaults` (#1407): the operator's model per API client."""
    from agent_sessions import prefs

    real = prefs.get_agent_defaults

    def get(path=None):
        return {**real(path), "session_defaults": per_engine}

    monkeypatch.setattr(prefs, "get_agent_defaults", get)


def test_the_projects_own_model_and_effort_start_the_card_when_hq_names_none(
    live, ai, api, monkeypatch
):
    _project(monkeypatch, engine="claude", model="gpt-6.3-astra", effort="high")
    cid, turn, result = _ask(live, ai, {})
    (card,) = turn["proposals"]
    assert card["model"] == "gpt-6.3-astra" and card["effort"] == "high"
    assert result["model"] == "gpt-6.3-astra" and "preselection" in result["model_note"]
    live.decide(card["action_id"])
    assert live.settled(cid)["state"] == "started"
    assert api["api"] == [{"model": "gpt-6.3-astra", "effort": "high", "specialist": None}]


def test_the_operators_defaults_apply_when_the_project_sets_none(live, ai, api, monkeypatch):
    _project(monkeypatch)
    _operator_defaults(monkeypatch, claude={"model": "gpt-6.3-astra", "effort": "medium"})
    _cid, turn, _ = _ask(live, ai, {})
    (card,) = turn["proposals"]
    assert card["model"] == "gpt-6.3-astra" and card["effort"] == "medium"


def test_the_projects_model_wins_over_the_operators_defaults(app, ai, api, monkeypatch):
    _project(monkeypatch, engine="claude", model="claude-sonnet-4-5-20250929")
    _operator_defaults(monkeypatch, claude={"model": "gpt-6.3-astra", "effort": "medium"})
    _cid, turn, _ = _ask(app, ai, {})
    (card,) = turn["proposals"]
    assert card["model"] == "claude-sonnet-4-5-20250929" and "effort" not in card


@pytest.mark.parametrize(
    "ld, shown",
    [
        # Another agent's model is never applied to this one, as on the form.
        ({"engine": "codex", "model": "gpt-6.3-astra", "effort": "high"}, {}),
        # A model the agent stopped offering preselects nothing (the launch would refuse it).
        ({"engine": "claude", "model": "gpt-5-gone"}, {}),
        # A level the model no longer lists is dropped; the model stays.
        (
            {"engine": "claude", "model": "gpt-6.3-astra", "effort": "xhigh"},
            {"model": "gpt-6.3-astra"},
        ),  # fmt: skip
    ],
    ids=["other-agent", "model-gone", "effort-gone"],
)
def test_a_preselection_that_does_not_fit_is_not_applied(app, ai, api, monkeypatch, ld, shown):
    _project(monkeypatch, **ld)
    _cid, turn, result = _ask(app, ai, {})
    (card,) = turn["proposals"]
    assert {k: card[k] for k in ("model", "effort") if k in card} == shown
    assert ("model_note" in result) is bool(shown)


def test_model_index_0_is_the_agents_own_default_even_with_a_project_model(
    app, ai, api, monkeypatch
):
    _project(monkeypatch, engine="claude", model="gpt-6.3-astra", effort="high")
    cid, turn, result = _ask(app, ai, {"model_index": 0})
    (card,) = turn["proposals"]
    assert "model" not in card and "model" not in result
    assert "model" not in ask_store.read_proposals(cid)[0]


def test_hq_naming_a_model_overrides_the_project_default(app, ai, api, monkeypatch):
    _project(monkeypatch, engine="claude", model="claude-sonnet-4-5-20250929")
    _cid, turn, result = _ask(app, ai, {"model_index": 1, "effort_index": 0})
    (card,) = turn["proposals"]
    assert card["model"] == "gpt-6.3-astra" and card["effort"] == "low"
    assert "model_note" not in result


def test_a_terminal_card_takes_the_projects_model_but_no_level(live, ai, models, monkeypatch):
    _project(monkeypatch, engine="claude", model="gpt-6.3-astra", effort="high")
    cid, turn, _ = _ask(live, ai, {})
    (card,) = turn["proposals"]
    assert card["model"] == "gpt-6.3-astra" and "effort" not in card
    live.decide(card["action_id"])
    assert live.settled(cid)["state"] == "started"
    assert models["extra"] == [{"model": "gpt-6.3-astra"}]


def test_the_operators_defaults_never_reach_a_terminal_card(app, ai, models, monkeypatch):
    """`session_defaults` are per API client (#1407); the form applies them to API clients only."""
    _project(monkeypatch)
    _operator_defaults(monkeypatch, claude={"model": "gpt-6.3-astra", "effort": None})
    _cid, turn, _ = _ask(app, ai, {})
    assert "model" not in turn["proposals"][0]


def test_model_preselection_is_the_projects_own_agent_only():
    from agent_sessions import projects

    p = projects.Project(
        id="p1", name="api", launch_defaults={"engine": "codex", "model": "m1", "effort": "high"}
    )
    assert projects.model_preselection(p, "codex") == {"model": "m1", "effort": "high"}
    assert projects.model_preselection(p, "claude") == {}
    bare = projects.Project(id="p2", name="b", launch_defaults={"engine": "codex"})
    assert projects.model_preselection(bare, "codex") == {}


def test_a_saved_default_past_the_list_hq_is_shown_still_applies(app, ai, api, monkeypatch):
    """Hermes on #2706: HQ sees at most `LIST_MAX` models, but a saved default is checked against
    the agent's WHOLE list, as the New session form does, so a model further down a long catalog
    is never dropped."""
    filler = [(f"m-{i:03d}", "", []) for i in range(ask_specialists.LIST_MAX + 5)]
    api["offered"] = filler + [("late-model", "", ["low", "high"])]
    assert all(r["id"] != "late-model" for r in ask_specialists.agent_models("claude"))
    _project(monkeypatch, engine="claude", model="late-model", effort="high")
    _cid, turn, _ = _ask(app, ai, {})
    (card,) = turn["proposals"]
    assert card["model"] == "late-model" and card["effort"] == "high"
