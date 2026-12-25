"""HQ acts on what Authority already allows, after a step or a confirmed card too (#2494 Lane H).

Pinned here:
- after a card HQ messages a session or sets a follow-up only where Authority lets it act (#2876),
  asked again before a message's first byte and inside the follow-up store's lock;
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
import contextlib
import json
import time
import types
import uuid

import pytest

from agent_sessions import (
    actuator,
    ask_followups,
    ask_orchestrator,
    hq_authority,
    hq_followups,
    hq_taint,
)
from test_ask_nudge import S1, found, target, writer  # noqa: F401 — fixtures used by name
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
    _confirm_project,
    _index_of,
    _model,
    _settled,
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


def _run(turn, name) -> dict:
    _content, _args, meta, _effect = asyncio.run(ask_orchestrator._call(turn, name, "{}"))
    return meta


def _after_card(grant) -> ask_orchestrator._Turn:
    turn = ask_orchestrator._Turn(
        cid=CID, turn_id="t2", question="q", working_keys=set(), progress=lambda e: None
    )
    turn.via, turn.grant = "card", grant
    return turn


def test_a_continuation_never_remembers_or_moves_the_screen():
    _set("full")
    turn = _after_card(hq_authority.ActGrant.now(cid=CID))
    for name in ("show", "remember_hq_memory", "propose_hq_memory_change", "learn_from_correction"):
        assert _run(turn, name) == {"error": "continuation"}, name
    assert ask_orchestrator.CONTINUATION_REFUSED_KINDS == {"memory", "screen", "proactive"}


SENDS, KEEPS = ("send_nudge",), ("followup_add", "followup_update", "followup_close")


def _admitted(turn, name) -> bool:
    """Whether the continuation gate lets the call through to the tool's own checks (it is called
    with no arguments, so those refuse it: nothing is ever sent or kept)."""
    return _run(turn, name) != {"error": "continuation"}


def test_after_a_card_hq_sends_and_follows_up_where_authority_lets_it_act():
    """#2876 P2: `send` takes *starts*, a follow-up *reversible*; each asks its own row only."""
    for starts, reversible in (("act", "act"), ("act", "ask"), ("ask", "act"), ("ask", "ask")):
        _set(starts=starts, reversible=reversible)
        turn = _after_card(hq_authority.ActGrant.now(cid=CID))
        assert all(_admitted(turn, n) == (starts == "act") for n in SENDS), starts
        assert all(_admitted(turn, n) == (reversible == "act") for n in KEEPS), reversible


def test_after_a_card_without_a_grant_hq_only_reads_and_proposes():
    _set("full")
    turn = _after_card(None)
    assert not any(_admitted(turn, n) for n in (*SENDS, *KEEPS))
    assert _admitted(turn, "list_projects") and _admitted(turn, "propose_session")
    # Dropping its own waiting card runs nothing; a turn HQ started itself may not (#2726).
    assert _admitted(turn, "withdraw_card")
    turn.via = "initiative"
    assert _run(turn, "withdraw_card") == {"error": "initiative"}


@pytest.mark.parametrize("change", ["lowered", "raised", "logout", "call", "stop", "taint"])
def test_a_send_after_a_card_is_checked_again_at_every_call(change):
    _set(starts="act", reversible="act")
    on_call, stopped = [True], [False]
    _origin(grant=hq_authority.ActGrant.now(lambda: on_call[0], cid=CID))
    turn = _after_card(_carried(stopped=lambda: stopped[0]))
    assert _admitted(turn, "send_nudge")
    if change == "lowered":
        _set("ask_first")
    elif change == "raised":
        _set("full")
    elif change == "logout":
        asyncio.run(hq_authority.logged_out())
    elif change == "call":
        on_call[0] = False
    elif change == "stop":
        stopped[0] = True
    else:
        turn.tainted = True
    assert not _admitted(turn, "send_nudge")


def test_a_typed_turn_is_not_asked_the_continuations_question():
    _set("ask_first")
    turn = _after_card(None)
    turn.via = None
    tool = ask_orchestrator.TOOLS["send_nudge"]
    assert asyncio.run(ask_orchestrator._continuation_refusal(turn, tool)) == ""


def _console() -> None:
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "console"})


def _confirm_then_send(hq, monkeypatch, *before) -> tuple[dict, dict]:
    """A project HQ proposed is confirmed; its continuation messages a session."""
    folder = hq.home / "rentals"
    folder.mkdir()
    model = _model(
        monkeypatch,
        call("propose_project_change", {"action": "create", "name": "Rentals"}, cid="pp"),
        answer("The project first."),
        call("find_sessions", {"query": "rebase"}, cid="f"),
        *before,
        call("send_nudge", {"key": S1, "text": "The project exists now."}, cid="n"),
        answer("Done."),
    )
    cid = hq.new()
    assert hq.ask(cid, "set up Rentals, then tell the rebase session").status_code == 200
    _confirm_project(hq, cid, folder)
    conv = _wait(hq, cid, lambda c: len(c["turns"]) == 2 and _settled(c))
    assert conv["turns"][1]["via"] == "card"
    # Its own result, not the last model call's: background work may ask the model too.
    said = [m for b in model.bodies for m in b["messages"] if m.get("tool_call_id") == "n"]
    return conv["turns"][1], json.loads(said[-1]["content"])


def test_after_a_confirmed_card_hq_messages_the_session(hq, monkeypatch, found, target, writer):
    """In console mode (#2768, the default), where every class acts with no D4 card."""
    _console()
    turn, said = _confirm_then_send(hq, monkeypatch)
    assert said.get("sent") is True, said
    (card,) = turn["proposals"]
    assert card["kind"] == "nudge" and card["state"] == "delivered"
    assert len(writer) == 1 and b"The project exists now." in _bytes(writer[0])


def test_in_advanced_mode_untrusted_text_still_asks_first(hq, monkeypatch, found, target, writer):
    """Looking a session up reads its text: D4 is unchanged by #2876."""
    _set(starts="act", reversible="act")
    turn, said = _confirm_then_send(hq, monkeypatch)
    assert "asks first" in said["error"] and writer == [] and turn["proposals"] == []


def test_under_ask_first_the_same_message_is_never_sent(hq, monkeypatch, found, target, writer):
    _set("ask_first")
    turn, said = _confirm_then_send(hq, monkeypatch)
    assert "asks first" in said["error"] and writer == [] and turn["proposals"] == []


def test_authority_lowered_during_the_sends_checks_stops_it(hq, monkeypatch, found, target, writer):
    """The grant is asked again right before the record, after the slow eligibility checks."""
    _console()
    real = ask_orchestrator._nudge_refusal

    def lowering(*a, **kw):
        out = real(*a, **kw)
        _set("ask_first")
        return out

    monkeypatch.setattr(ask_orchestrator, "_nudge_refusal", lowering)
    turn, said = _confirm_then_send(hq, monkeypatch)
    assert "refused" in said["error"] and writer == [] and turn["proposals"] == []


def test_authority_lowered_after_the_record_stops_it_before_byte_one(
    hq, monkeypatch, found, target, writer
):
    """The grant goes with the message into delivery: its last check refuses, and the value the
    write fence compares before byte one has changed. Nothing is typed."""
    _console()
    real, fence = actuator.deliver, []

    async def lowering(action_id, **kw):
        fence.append(kw["extra_fingerprint"]())
        _set("ask_first")
        fence.append(kw["extra_fingerprint"]())
        return await real(action_id, **kw)

    monkeypatch.setattr(actuator, "deliver", lowering)
    turn, said = _confirm_then_send(hq, monkeypatch)
    assert writer == [] and said.get("sent") is False, said
    assert fence[0] == "" and "Authority" in fence[1]
    (card,) = turn["proposals"]
    assert card["state"] not in ("delivered", "indeterminate", "proposed", "pending"), card


@pytest.mark.parametrize("tool", KEEPS)
@pytest.mark.parametrize("change", ["none", "lowered", "logout", "call", "stop"])
def test_a_follow_up_is_saved_only_while_the_grant_holds(monkeypatch, tool, change):
    """Whatever changes while the call waits for the store's lock, nothing is written."""
    _set(starts="act", reversible="act")
    monkeypatch.setattr(ask_followups, "offered", lambda: True)
    kept = hq_followups.add(
        title="Check the export",
        why="",
        next_look=time.time() + 3600,
        projects=[],
        origin={"cid": "", "turn_id": "", "tainted": False},
    )
    on_call, stopped = [True], [False]
    turn = _after_card(
        hq_authority.ActGrant.now(lambda: on_call[0], cid=CID, stopped=lambda: stopped[0])
    )
    turn.turn_id = str(uuid.uuid4())
    before, real = hq_followups.load(), hq_followups._locked

    @contextlib.contextmanager
    def changing():
        with real() as rows:
            if change == "lowered":
                _set("ask_first")
            elif change == "logout":
                asyncio.run(hq_authority.logged_out())
            elif change == "call":
                on_call[0] = False
            elif change == "stop":
                stopped[0] = True
            yield rows

    monkeypatch.setattr(hq_followups, "_locked", changing)
    args = {
        "followup_add": {
            "title": "Look again",
            "next_look": ask_followups._local(time.time() + 7200),
        },
        "followup_update": {"id": kept["id"], "why": "changed"},
        "followup_close": {"id": kept["id"]},
    }[tool]
    said, _args, meta, _effect = asyncio.run(ask_orchestrator._call(turn, tool, json.dumps(args)))
    if change == "none":
        assert "error" not in json.loads(said) and hq_followups.load() != before
    else:
        assert "refused" in json.loads(said)["error"] and meta == {"error": "followup_refused"}
        assert hq_followups.load() == before


def _bytes(payload) -> bytes:
    return payload if isinstance(payload, bytes) else str(payload).encode()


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


def _refusal(turn, row) -> str:
    return asyncio.run(ask_orchestrator._act_refusal(turn, row))


def test_the_deliberate_checks_still_refuse():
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
    # No grant.
    assert _refusal(_turn(None), RENAME) == "no_grant"


def test_every_code_has_fixed_words():
    for code in (
        "asks", "no_grant", "card_input", "card_only", "terminal",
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
