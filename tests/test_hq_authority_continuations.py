"""HQ acts on what Authority already allows, after a step or a confirmed card too (#2494 Lane H).

Pinned here:
- a continuation (`via: "card"`) carries the act grant of the turn it continues: the same
  snapshot, logout epoch and live call, with its own stop flag; another turn's, a newer turn's
  and a grant-less origin's continuation carry none, and "Create the card" keeps none;
- every re-check still refuses a carried grant: a changed or lowered Authority setting, a logout,
  an ended call, Stop, D4's taint (recorded and live), the per-turn caps, and the continuation's
  refused tool kinds; External and Widens stay kept, a terminal start stays a card;
- with a step list open only the current step's own card acts (a card for another step, one no
  step holds and a subagent's stay cards); it settles its step, and the next step's card acts in
  the step continuation; a revision change before that continuation acts leaves its card pending;
- every refusal says why, to HQ and on the card, in fixed words; under Ask first nothing does.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import types

import pytest

from agent_sessions import (
    ask_orchestrator,
    ask_proposals,
    ask_steps,
    hq_authority,
    hq_taint,
    projects,
)
from test_ask_operations import (  # noqa: F401 — fixtures are used by name
    _card,
    _project,
    _propose_project,
    _result,
    live,
)
from test_ask_orchestrator import (  # noqa: F401 — fixtures are used by name
    _login,
    ai,
    answer,
    app,
    call,
    calls,
)
from test_ask_sessions import world  # noqa: F401 — fixtures are used by name
from test_hq_steps import (  # noqa: F401 — fixtures are used by name
    _cards,
    _current_sid,
    _index_of,
    _model,
    _settled,
    _sid,
    _wait,
    hq,
)

OP, APP = object(), object()
CID = "ask_" + "0" * 32  # a valid conversation id: an invalid one reads as tainted


def _set(preset: str | None = None, **classes) -> dict:
    rev = hq_authority.view()["revision"]
    body = {"revision": rev, **({"preset": preset} if preset else {"classes": classes})}
    return hq_authority.update(body)


@pytest.fixture(autouse=True)
def _fresh_grants():
    ask_orchestrator._GRANTS.clear()
    yield
    ask_orchestrator._GRANTS.clear()


def _origin(cid=CID, tid="t1", via=None, grant=None) -> hq_authority.ActGrant | None:
    """A turn of the Commander's that began with ``grant`` (default: a typed turn's own)."""
    if grant is None and via in (None, "call"):
        grant = hq_authority.ActGrant.now(cid=cid)
    ask_orchestrator._remember_grant(
        types.SimpleNamespace(cid=cid, turn_id=tid, via=via, grant=grant)
    )
    return grant


def _carried(cid=CID, continues="t1", stopped=None):
    return ask_orchestrator._act_grant(
        cid, "card", OP, APP, stopped=stopped or (lambda: False), continues=continues
    )


# ---- the grant a continuation carries ------------------------------------------------------------


def test_a_continuation_carries_the_grant_of_the_turn_it_continues():
    _set("standard")
    first = _origin()
    got = _carried()
    assert got is not None and got.snapshot == first.snapshot and got.epoch == first.epoch
    assert got.cid == CID and got.admits("reversible") == ""
    # Another turn's continuation, one without an operator, and one naming no turn carry nothing.
    assert _carried(continues="t0") is None
    assert ask_orchestrator._act_grant(CID, "card", None, None, continues="t1") is None
    assert ask_orchestrator._act_grant(CID, "card", OP, APP) is None


def test_a_newer_or_grantless_turn_leaves_nothing_to_carry():
    _set("standard")
    _origin(tid="t1")
    ask_orchestrator._remember_grant(
        types.SimpleNamespace(cid=CID, turn_id="t2", via=None, grant=None)
    )
    assert _carried(continues="t1") is None and _carried(continues="t2") is None
    # A turn on any other channel (one HQ began itself) never passes its grant on.
    _origin(tid="t3", via="initiative", grant=hq_authority.ActGrant.now(cid=CID))
    assert _carried(continues="t3") is None
    # A continuation that carries one passes the same grant on to the next.
    first = _origin(tid="t4")
    second = _carried(continues="t4")
    ask_orchestrator._remember_grant(
        types.SimpleNamespace(cid=CID, turn_id="t5", via="card", grant=second)
    )
    assert _carried(continues="t5").snapshot == first.snapshot


def test_the_grant_map_is_bounded(monkeypatch):
    monkeypatch.setattr(ask_orchestrator, "GRANTS_MAX", 3)
    for n in range(5):
        _origin(cid=f"ask_{n:032x}")
    assert list(ask_orchestrator._GRANTS) == [f"ask_{n:032x}" for n in (2, 3, 4)]


@pytest.mark.parametrize("change", ["raised", "lowered", "logout", "call", "stop", "taint"])
def test_every_recheck_still_refuses_a_carried_grant(change):
    _set(starts="act", reversible="act")
    on_call = [True]
    _origin(grant=hq_authority.ActGrant.now(lambda: on_call[0], cid=CID))
    stopped = [False]
    got = _carried(stopped=lambda: stopped[0])
    assert got.admits("starts") == ""
    if change == "raised":
        _set("full")  # any revision since the question refuses, a raise included
        assert "changed the Authority setting" in got.admits("starts")
    elif change == "lowered":
        _set("ask_first")
        assert got.admits("starts")
    elif change == "logout":
        asyncio.run(hq_authority.logged_out())
        assert "signed out" in got.admits("starts")
    elif change == "call":
        on_call[0] = False
        assert "call" in got.admits("starts")
    elif change == "stop":
        stopped[0] = True
        assert got.admits("starts") == hq_authority.STOPPED_REASON
    else:
        hq_taint.mark(CID)  # the conversation's live flag (#2398)
        try:
            assert got.admits("starts") == hq_authority.TAINT_REASON
            assert got.admits("reversible") == ""  # epic §1: reversible acts after untrusted text
        finally:
            hq_taint.reset_for_test()


def test_create_the_card_keeps_no_grant():
    _set("full")
    _origin()
    turn = ask_orchestrator._Turn(
        cid=CID, turn_id="t2", question="q", working_keys=set(), progress=lambda e: None
    )
    turn.via, turn.create_card = "card", {"list_id": "L", "sid": "s1"}
    # `begin` never records a turn to continue for it; and with none there is no grant.
    assert ask_orchestrator._act_grant(CID, "card", OP, APP, continues=turn.continues) is None


def test_a_continuation_still_runs_no_send_memory_or_screen_tool():
    turn = ask_orchestrator._Turn(
        cid=CID, turn_id="t2", question="q", working_keys=set(), progress=lambda e: None
    )
    turn.via, turn.grant = "card", hq_authority.ActGrant.now(cid=CID)
    for name in ("send_nudge", "show", "remember_hq_memory"):
        assert ask_orchestrator.TOOLS[name].kind in ask_orchestrator.CONTINUATION_REFUSED_KINDS
        _content, _args, meta, _effect = asyncio.run(ask_orchestrator._call(turn, name, "{}"))
        assert meta == {"error": "continuation"}, name
    assert {"send", "memory", "screen"} <= ask_orchestrator.CONTINUATION_REFUSED_KINDS


# ---- which card acts -----------------------------------------------------------------------------


def _turn(grant=None, **over) -> ask_orchestrator._Turn:
    turn = ask_orchestrator._Turn(
        cid=CID, turn_id="t", question="q", working_keys=set(), progress=lambda e: None
    )
    turn.grant = grant
    for k, v in over.items():
        setattr(turn, k, v)
    return turn


RENAME = {"kind": "operation", "op": "project.rename", "id": "p1"}


def _refusal(turn, row, plan=None) -> str:
    async def go():
        token = ask_orchestrator._STEP_PLAN.set(plan)
        try:
            return await ask_orchestrator._act_refusal(turn, row)
        finally:
            ask_orchestrator._STEP_PLAN.reset(token)

    return asyncio.run(go())


def test_with_a_list_open_only_the_current_steps_own_card_acts(monkeypatch):
    _set("standard")
    monkeypatch.setattr(
        ask_steps, "open_view", lambda cid: {"id": "L", "current": "s2", "steps": []}
    )
    turn = _turn(hq_authority.ActGrant.now(cid=CID))
    assert _refusal(turn, RENAME, ("L", "s2", "propose_project_change")) == ""
    assert _refusal(turn, RENAME, ("L", "s1", "propose_project_change")) == "steps"
    assert _refusal(turn, RENAME, ("M", "s2", "propose_project_change")) == "steps"
    assert _refusal(turn, RENAME, None) == "steps"  # no step holds it (a replacement, say)
    sub = {**RENAME, "subagent": {"handle": "a"}}
    assert _refusal(turn, sub, ("L", "s2", "propose_session")) == "steps"

    def unreadable(cid):
        raise OSError("gone")

    monkeypatch.setattr(ask_steps, "open_view", unreadable)
    assert _refusal(turn, RENAME, ("L", "s2", "propose_project_change")) == "steps"


def test_the_deliberate_checks_still_refuse(monkeypatch):
    monkeypatch.setattr(ask_steps, "open_view", lambda cid: None)
    _set("full")
    full = hq_authority.ActGrant.now(cid=CID)
    t = _turn(full)
    # External and Widens are kept, not acted on, even under Full control.
    assert _refusal(t, {"kind": "operation", "op": "session.review"}) == "asks"
    assert _refusal(t, {"kind": "operation", "op": "secret.bind"}) == "asks"
    # A terminal start stays a card (#1613 D17); one with bypass on is widens.
    terminal = {"kind": "session", "runtime": "terminal", "bypass_default": False}
    assert _refusal(t, terminal) == "terminal"
    assert _refusal(t, {"kind": "session", "runtime": "terminal"}) == "asks"
    # Inputs, follow-ups, runners and an operation's own always-a-card reason.
    assert _refusal(t, {"kind": "operation", "op": "project.add_folder"}) == "card_input"
    assert _refusal(t, {"kind": "operation", "op": "mission.create"}) == "card_only"
    relay = {"kind": "operation", "op": "mission.relay", "facts": {"api": False}}
    assert _refusal(t, relay) == "card_only"
    assert "terminal" in ask_orchestrator._act_wait_reason("card_only", relay)
    # The caps.
    assert _refusal(_turn(full, acts=ask_orchestrator.MAX_ACTS_PER_TURN), RENAME) == "cap"
    command = {"kind": "command", "cwd": "/nowhere", "path": ""}
    capped = _turn(full, commands=ask_orchestrator.MAX_COMMANDS_PER_TURN)
    assert _refusal(capped, command) in ("command_cap", "asks")
    # D4: a start after untrusted text asks first unless its switch is on.
    api = {"kind": "session", "runtime": "api"}
    assert _refusal(_turn(full, tainted=True), api) == "taint"
    assert _refusal(_turn(full), api) == ""
    # No grant, and a "Create the card" turn.
    assert _refusal(_turn(None), RENAME) == "no_grant"
    assert _refusal(_turn(None, create_card={"list_id": "L", "sid": "s"}), RENAME) == "card_asked"


def test_every_code_has_fixed_words():
    for code in (
        "asks", "no_grant", "card_asked", "card_input", "card_only", "terminal", "steps",
        "cap", "command_cap", "taint",
    ):  # fmt: skip
        said = ask_orchestrator._act_wait_reason(code, {"kind": "session", "runtime": "api"})
        assert said and "{" not in said, code
    assert (
        ask_orchestrator._act_wait_reason("asks", {"kind": "message"})
        == "your Authority setting asks first for starts or sends"
    )


# ---- through a turn ------------------------------------------------------------------------------


def test_under_ask_first_a_card_says_nothing_about_why(live, ai):
    _project(live, "scratch")
    cid, got = _propose_project(live, ai, "rename", name="s2")
    result = _result(got["script"])
    assert "why_not" not in result and "ran" not in result
    card = _card(live, cid)
    assert card["state"] == "pending" and not card.get("reason")


def test_a_card_that_waits_says_why_to_hq_and_on_the_card(live, ai):
    _set("standard")
    _project(live, "scratch")
    cid, got = _propose_project(live, ai, "add_folder")
    result = _result(got["script"])
    assert result["ran"] is False and "needs your input" in result["why_not"]
    assert result["what_happens"], "the staging tool's own result, with why it waits"
    card = _card(live, cid)
    assert card["state"] == "pending" and "needs your input" in card["reason"]


STEPS2 = {
    "title": "Tidy scratch",
    "steps": [{"title": "Rename it"}, {"title": "Colour it", "needs": [0]}],
}


def _two_step_model(monkeypatch, before_second=None):
    def second(b):
        if before_second is not None:
            before_second()
        return call(
            "propose_project_change",
            {
                "action": "color",
                "project_index": _index_of(b, "tidy"),
                "color": "#336699",
                "for_step": _current_sid(b),
            },
            cid="c2",
        )

    return _model(
        monkeypatch,
        calls(("list_projects", {})),
        call("propose_steps", STEPS2, cid="ps"),
        lambda b: call(
            "propose_project_change",
            {
                "action": "rename",
                "project_index": _index_of(b, "scratch"),
                "name": "tidy",
                "for_step": _sid(b, 1),
            },
            cid="c1",
        ),
        answer("Renamed; the colour is next."),
        calls(("list_projects", {})),
        second,
        answer("Coloured."),
        answer("Both steps are done."),
    )


def test_the_current_steps_card_acts_and_the_next_acts_in_the_continuation(hq, monkeypatch):
    _set("standard")
    pid = _project(hq, "scratch")
    _two_step_model(monkeypatch)
    cid = hq.new()
    assert hq.ask(cid, "rename scratch to tidy, then colour it").status_code == 200
    conv = _wait(
        hq,
        cid,
        lambda c: _settled(c)
        and c["step_lists"]
        and all(s["state"] == "done" for s in c["step_lists"][0]["steps"]),
    )
    (lst,) = conv["step_lists"]
    assert [s["state"] for s in lst["steps"]] == ["done", "done"], lst
    assert projects.load()[pid].name == "tidy"
    assert projects.load()[pid].color == "#336699"
    cards = _cards(conv)
    assert len(cards) == 2 and all(c["state"] == "done" for c in cards.values())
    assert all(c.get("decided_by") == "hq" for c in cards.values())
    assert conv["turns"][1]["via"] == "card", "the step continuation acted"
    assert lst["steps"][1]["cards"] == [conv["turns"][1]["proposals"][0]["action_id"]]


def test_a_revision_change_before_the_continuation_acts_leaves_its_card(hq, monkeypatch):
    _set("standard")
    pid = _project(hq, "scratch")
    _two_step_model(monkeypatch, before_second=lambda: _set("full"))
    cid = hq.new()
    assert hq.ask(cid, "rename scratch to tidy, then colour it").status_code == 200
    conv = _wait(hq, cid, lambda c: len(c["turns"]) >= 2 and _settled(c))
    assert projects.load()[pid].name == "tidy"
    assert projects.load()[pid].color != "#336699", "the second change did not run"
    (second,) = conv["turns"][1]["proposals"]
    assert second["state"] == "pending" and "changed the Authority setting" in second["reason"]
    row = ask_proposals._row(cid, second["action_id"])
    assert row.get("decided_by") is None
