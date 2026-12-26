"""#2496: on a call, HQ lets the card speak for itself.

On the operator's call of 2026-12-03, HQ sent every message itself (#1960 Phase 2) and ran two
`session.send` cards on its Authority, yet the call followed each answer with "I've written a
message for X. That one you'll want to check yourself." or "… You'll need to tap that one.", for
cards nobody had to touch. A card that no longer waits on the Commander is neither announced nor
offered. A card that really needs the screen says so once, with its reason, and a card a voice
can confirm is never told to be tapped.
"""

from __future__ import annotations

import re

import pytest

from agent_sessions import voice_calls, voice_text
from agent_sessions.voice_text import CALL_LINES, card_sentences, offerable, still_open, unread
from test_voice_confirm import NUDGE, Rig, run

LONG = " ".join(["Rebase onto main, rerun the auth tests and report what still fails."] * 6)
LONG_NUDGE = {"kind": "nudge", "action_id": "act-9", "title": "api-rebase", "text": LONG}
SEND_OP = {
    "kind": "operation",
    "action_id": "op-1",
    "op": "session.send",
    "title": "api-rebase",
    "label": "Send to session",
    "verb": "Send",
    "text": "Sends this as the session's next message: " + LONG,
    "needs": [],
}
SESSION = {
    "kind": "session",
    "action_id": "prop-1",
    "title": "docs",
    "agent": "Claude Code",
    "text": "Refresh the install docs.",
}


# ---- what is open ------------------------------------------------------------------------------


def test_the_state_matrix():
    """Absent (a view not read live) and pending wait; unknown (unreadable now) is mentioned but
    never offered and never called handled; everything else is settled."""
    open_ = [{"kind": "nudge"}, {"kind": "nudge", "projection": "actionable"},
             {"kind": "session"}, {"kind": "session", "state": "pending"}]  # fmt: skip
    for card in open_:
        assert offerable(card) and still_open(card) and not unread(card), card
    for card in (
        {"kind": "nudge", "projection": "unknown"},
        {"kind": "operation", "state": "unknown"},
    ):
        assert unread(card) and still_open(card) and not offerable(card), card
    settled = [
        {"kind": "nudge", "projection": p}
        for p in ("settled", "historical", "in_flight_locked", "in_flight_revocable")
    ]
    states = ("deciding", "started", "done", "failed", "dismissed", "gone", "unconfirmed")
    settled += [{"kind": "operation", "state": s} for s in states]
    for card in settled:
        assert not still_open(card) and not offerable(card) and not unread(card), card


# ---- voice flow: HQ already acted --------------------------------------------------------------


def test_a_message_hq_sent_itself_is_neither_announced_nor_offered(monkeypatch):
    sent_long = {**LONG_NUDGE, "projection": "settled"}
    sent_short = {**NUDGE["proposals"][0], "projection": "settled"}
    r = Rig(monkeypatch, {"proposals": [sent_long, sent_short]})

    async def go():
        await r.ask("Tell api-rebase to rerun the tests")

    run(go())
    assert r.said_text() == ["Done."]  # HQ's own answer, and nothing after it
    assert r.call.challenge is None
    assert r.routes == []  # from the turn's own view: no store read, no route per card


def test_a_card_hq_ran_on_its_authority_is_not_told_to_be_tapped(monkeypatch):
    r = Rig(monkeypatch, {"proposals": [{**SEND_OP, "state": "done"}]})

    async def go():
        await r.ask("Send that to the api-rebase session")

    run(go())
    assert r.said_text() == ["Done."]
    assert r.call.challenge is None


@pytest.mark.parametrize("state", ["started", "deciding"])
def test_a_session_hq_started_or_is_starting_is_never_asked_about(monkeypatch, state):
    r = Rig(monkeypatch, {"proposals": [{**SESSION, "state": state}]})

    async def go():
        await r.ask("Start a docs session")

    run(go())
    assert r.said_text() == ["Done."]
    assert r.call.challenge is None


@pytest.mark.parametrize(
    "card",
    [{**SESSION, "state": "unknown"}, {**NUDGE["proposals"][0], "projection": "unknown"}],
)
def test_a_card_whose_state_cant_be_read_is_not_offered_nor_called_handled(monkeypatch, card):
    r = Rig(monkeypatch, {"proposals": [card]})

    async def go():
        await r.ask("Do it")

    run(go())
    title = card["title"]
    assert r.said_text() == [
        "Done.",
        f"I couldn't check the card for {title} just now, so look at it on the screen.",
    ]
    assert r.call.challenge is None


# ---- voice flow: a card a voice confirms --------------------------------------------------------


def test_a_card_a_voice_confirms_is_read_back_and_never_sent_to_the_screen(monkeypatch):
    r = Rig(monkeypatch, {"proposals": [{**NUDGE["proposals"][0], "projection": "actionable"}]})

    async def go():
        await r.ask("Rerun the tests on api-rebase")
        assert r.said_text() == [
            "Done.",
            "A message to api-rebase: Rerun the auth tests. Want me to send it?",
        ]
        await r.readback_played()
        await r.ask("confirm")

    run(go())
    assert ("POST", "/api/pulse/actions/act-1/approve", None) in r.routes
    assert r.said_text()[-1] == "Sent."
    assert not any(re.search(r"\btap\b|screen", t, re.I) for t in r.said_text())


# ---- screen-only flow ---------------------------------------------------------------------------


def test_a_message_too_long_to_read_says_the_screen_step_once(monkeypatch):
    r = Rig(monkeypatch, {"proposals": [LONG_NUDGE]})

    async def go():
        await r.ask("Tell api-rebase to rebase")

    run(go())
    assert r.said_text() == [
        "Done.",
        "The message for api-rebase can't be read out word for word, so send it from the screen.",
    ]
    assert r.call.challenge is None  # nothing to say yes to


def test_an_operation_only_the_screen_confirms_says_why_and_where(monkeypatch):
    secret = {
        "kind": "operation",
        "action_id": "s" * 32,
        "op": "secret.create",
        "title": "git_token",
        "label": "Store secret",
        "text": "Stores a new secret.",
        "needs": [],
    }
    r = Rig(monkeypatch, {"proposals": [secret]})

    async def go():
        await r.ask("Store the git token")

    run(go())
    assert r.said_text() == [
        "Done.",
        "Store secret, for git_token, is on your screen. Secrets are only ever confirmed on "
        "screen.",
    ]


def test_an_operation_without_a_reason_still_gets_its_screen_step():
    view = {"proposals": [{**SEND_OP, "op": "session.unknown"}]}
    assert card_sentences(view) == [
        "Send to session, for api-rebase, is on your screen. Confirm it there."
    ]


def test_cards_only_the_cap_left_over_are_counted_once():
    view = {"proposals": [{**SESSION, "action_id": f"p{i}"} for i in range(4)]}
    found = {f"p{i}" for i in range(4)}
    assert card_sentences(view, skip={"p0", "p1"}, voiceable=found) == [
        "Two more are on your screen."
    ]
    assert card_sentences(view, skip={"p0", "p1", "p2"}, voiceable=found) == [
        "One more is on your screen."
    ]
    assert card_sentences(view, skip={"p0"}, voiceable=found, lang="de") == [
        "Drei weitere stehen am Bildschirm."
    ]


def test_a_settled_card_is_not_read_back_in_any_language():
    view = {"proposals": [{**SESSION, "state": "started"}, {**LONG_NUDGE, "projection": "settled"}]}
    for lang in (None, "de"):
        assert voice_calls.confirmable_cards(view, lang=lang) == []
        assert card_sentences(view, lang=lang) == []


# ---- the lines themselves ----------------------------------------------------------------------


def test_no_line_keeps_the_old_filler():
    banned = re.compile(
        r"you'll want to check|check yourself|too long to read out;|in the chat|"
        r"the details are on your screen|for now\.|I've got this ready|I've written a message|"
        r"I've set up a new session|schaust du dir am besten|steht im Chat|"
        r"die Details stehen am Bildschirm|Das hier ist bereit",
        re.IGNORECASE,
    )
    for lang, table in CALL_LINES.items():
        for key, text in table.items():
            assert not banned.search(text), (lang, key)


def test_a_line_said_with_a_voice_confirmation_never_mentions_tapping():
    """The lead-ins and questions of a read-back are only ever said for a card a voice confirms:
    none of them may send the Commander to the screen."""
    for lang, table in CALL_LINES.items():
        for key, text in table.items():
            if key.split(".")[0] in ("lead", "ask", "batch", "what", "noun", "ordinal"):
                assert not re.search(r"\btap|antipp|screen|Bildschirm", text, re.I), (lang, key)


def test_the_screen_steps_that_are_real_are_kept():
    en = CALL_LINES["en"]
    assert "tap" in en["tap"]  # a Needs-you decision read for the screen (#1715)
    assert "screen" in en["reply.broader"]  # only "allow once" by voice
    assert "skips permission prompts" in en["lead.skips_prompts"]
    assert "may have been sent" in en["message.unconfirmed"]
    assert voice_text.readback_screen_only([{"line": "A request."}]) == (
        "A request. You'll need to tap that one."
    )
