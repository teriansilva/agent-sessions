"""#2008 2c — a new-session card whose brief is too long to read back can still be confirmed by
voice (the operator's own approval is recorded on the issue).

On the operator's calls "confirm" never started a session: a card was offered for a spoken
confirmation only when its brief could be read back word for word in 300 characters, and the
briefs HQ wrote ran 350 to 600. Now such a card is ANNOUNCED — what starts, where, and (#2496, the
operator's direction on the call of 2026-12-03: "just summarize the brief") a short summary, the
brief's own first sentence — and confirmed like any other. Only a new session: a message and an
operation's effect are still read in full or stay on screen.
"""

from __future__ import annotations

from agent_sessions import voice_calls, voice_text
from test_voice_confirm import Rig, run

LONG = (
    "Conceptualize a teacher and team-building mode. A host creates a room, picks which games "
    "can be played in it, and curates the evening as a playlist: what is played first, second "
    "and third. The room can be branded with colours and a logo. Players join by scanning a QR "
    "code, with no login. At the end the room shows the overall winner and which games people "
    "liked most. Write the concept as a plan with open questions listed at the end."
)
SESSION = {"proposals": [{"kind": "session", "action_id": "prop-9", "title": "Gameplay",
                          "agent": "Claude Code", "text": LONG}]}  # fmt: skip


def test_the_brief_really_is_too_long_to_read_back():
    assert len(LONG) > voice_text.READBACK_MAX and voice_text.verbatim(LONG) is None


def test_a_long_brief_is_summed_up_by_its_first_sentence_and_marked_so():
    (card,) = voice_calls.confirmable_cards(SESSION)
    assert card["id"] == "prop-9" and card["kind"] == "session" and card["announced"] is True
    assert card["line"] == (
        "A new Claude Code session in Gameplay. In short: Conceptualize a teacher and "
        "team-building mode."
    )
    # No machine-sounding warning (#2496), and never the rest of the brief.
    assert "too long" not in card["line"] and "in the chat" not in card["line"]
    assert "playlist" not in card["line"]


def test_the_summary_is_a_whole_sentence_or_nothing():
    """Never a cut piece: a first sentence that is too long, too short or not plain speech is not
    said at all, and the line points at the card instead."""
    head = {"kind": "session", "action_id": "p1", "title": "docs", "agent": "Claude Code"}
    rest = " " + LONG
    cases = {
        "too long": "Rework " + "the onboarding flow and " * 9 + "the docs." + rest,
        "too short": "Hi there." + rest,
        "marked up": "Fix `install.sh` for the docs." + rest,
        "no sentence": "x" * 400,
    }
    for why, brief in cases.items():
        (card,) = voice_calls.confirmable_cards({"proposals": [{**head, "text": brief}]})
        assert card["line"] == (
            "A new Claude Code session in docs. The whole brief is on the card."
        ), why
        assert card["announced"] is True


def test_e_g_does_not_end_the_first_sentence():
    assert (
        voice_text.brief_summary(
            "Compare the two installers, e.g. the curl one and the deb one, and pick one. " + LONG
        )
        == "Compare the two installers, e.g. the curl one and the deb one, and pick one."
    )


def test_a_short_brief_is_still_read_word_for_word():
    short = {"kind": "session", "action_id": "p1", "title": "docs", "agent": "Claude Code"}
    view = {"proposals": [{**short, "text": "Refresh the install docs."}]}
    (card,) = voice_calls.confirmable_cards(view)
    assert card["line"] == "A new session in docs: Refresh the install docs."
    assert card["announced"] is False


def test_saying_confirm_starts_the_announced_session_through_its_own_route(monkeypatch):
    r = Rig(monkeypatch, SESSION)

    async def go():
        await r.ask("Start a session for the team-building mode")
        assert r.said_text()[-1] == (
            "A new Claude Code session in Gameplay. In short: Conceptualize a teacher and "
            "team-building mode. Shall I start it?"
        )
        await r.readback_played()
        await r.ask("confirm")

    run(go())
    decide = [x for x in r.routes if x[1] == "/api/ask/proposals/prop-9/decide"]
    assert decide == [("POST", "/api/ask/proposals/prop-9/decide",
                       {"decision": "start", "bypass": False})]  # fmt: skip
    assert r.call.challenge is None  # single use


def test_the_confirmation_is_bound_to_the_card_that_was_announced(monkeypatch):
    """A changed brief is a NEW card with a new id: the challenge names prop-9 and nothing else,
    so a brief revised after the announcement is never what "confirm" starts."""
    r = Rig(monkeypatch, SESSION)

    async def go():
        await r.ask("Start a session for the team-building mode")
        assert [c["id"] for c in r.call.challenge["cards"]] == ["prop-9"]

    run(go())


def test_a_long_message_or_operation_effect_still_stays_on_screen():
    view = {"proposals": [
        {"kind": "nudge", "action_id": "n1", "title": "api", "text": LONG},
        {"kind": "message", "action_id": "m1", "recipient": "ops", "connector": "matrix",
         "text": LONG},
        {"kind": "operation", "action_id": "o1", "op": "project.archive", "title": "docs",
         "text": LONG},
    ]}  # fmt: skip
    assert voice_calls.confirmable_cards(view) == []


def test_a_session_card_with_no_brief_is_not_offered():
    view = {"proposals": [{"kind": "session", "action_id": "p1", "title": "docs", "text": "  "}]}
    assert voice_calls.confirmable_cards(view) == []


def test_the_agent_name_cannot_smuggle_lines_into_the_announcement():
    view = {"proposals": [{"kind": "session", "action_id": "p1", "title": "docs",
                           "agent": "Claude\nCode  " + "x" * 200, "text": LONG}]}  # fmt: skip
    (card,) = voice_calls.confirmable_cards(view)
    assert "\n" not in card["line"] and len(card["line"]) < 160


# ---- #2014: the read-back names the kind of session that starts -------------------------------


def test_the_read_back_says_api_or_terminal_session_as_the_card_will_start_it():
    short = {"kind": "session", "action_id": "p1", "title": "docs", "agent": "Claude — API"}
    api = {"proposals": [{**short, "runtime": "api", "text": "Refresh the install docs."}]}
    pty = {"proposals": [{**short, "runtime": "pty", "text": "Refresh the install docs."}]}
    assert voice_calls.confirmable_cards(api)[0]["line"] == (
        "A new API session in docs: Refresh the install docs."
    )
    assert voice_calls.confirmable_cards(pty)[0]["line"] == (
        "A new terminal session in docs: Refresh the install docs."
    )
    long_api = {"proposals": [{**SESSION["proposals"][0], "agent": "Claude — API",
                               "runtime": "api"}]}  # fmt: skip
    assert voice_calls.confirmable_cards(long_api)[0]["line"] == (
        "A new API session with Claude — API in Gameplay. In short: Conceptualize a teacher "
        "and team-building mode."
    )


def test_a_spoken_confirm_starts_an_api_card_without_bypass(monkeypatch):
    card = {**SESSION["proposals"][0], "agent": "Claude — API", "runtime": "api"}
    r = Rig(monkeypatch, {"proposals": [card]})

    async def go():
        await r.ask("Start a session for the team-building mode")
        assert r.said_text()[-1].startswith("A new API session with Claude — API in Gameplay.")
        await r.readback_played()
        await r.ask("confirm")

    run(go())
    decide = [x for x in r.routes if x[1] == "/api/ask/proposals/prop-9/decide"]
    assert decide == [("POST", "/api/ask/proposals/prop-9/decide",
                       {"decision": "start", "bypass": False})]  # fmt: skip


# ---- #2496: the summary keeps the real warning --------------------------------------------------


def test_a_summed_up_brief_still_says_it_skips_permission_prompts():
    card = {**SESSION["proposals"][0], "bypass_default": True, "can_bypass": True}
    (got,) = voice_calls.confirmable_cards({"proposals": [card]})
    assert got["line"] == (
        "A new Claude Code session in Gameplay. In short: Conceptualize a teacher and "
        "team-building mode. It skips permission prompts."
    )
    assert got["bypass"] is True
    assert voice_text.readback([got]).endswith("It skips permission prompts. Shall I start it?")
