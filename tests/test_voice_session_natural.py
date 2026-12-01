"""#2464 — a session call sounds like a person and is quiet while the session works.

Pinned here, through the call's real hear → submit → follow path:

* **the thinking cue** — ONE cue in the session's voice for a submission accepted as the RUNNING
  turn; none for a queued one, also once it starts; none when the turn settled or was stopped,
  the call was muted, the party or the session's voice changed, or the call ended before the
  deadline; a timer outlived by a successor turn says nothing; a voice with no take says nothing;
* **progress** — never the line this turn said last, and rarer the longer the turn runs; the next
  turn starts afresh;
* **the queue** — announced once per running turn;
* **acknowledgements** — "okay", "thanks", "ja" while the session works are captioned and never
  submitted; with nothing running they are its next turn; a request that starts with one
  ("okay, do that") is a turn; a permission read back is still answered; the call's own commands
  keep their precedence.
"""

# ruff: noqa: F811 — imported pytest fixtures

from __future__ import annotations

import asyncio
import time

import pytest

from agent_sessions import voice_cues, voice_session, voice_text
from test_voice_session_call import (  # noqa: F401 — the fixtures, used by name
    REQ,
    _asking,
    _call,
    _fast,
    _heard,
    _leg,
    _settle,
    _until,
    hq_configured,
    routes,
)
from test_voice_session_call_judged import _Resp, judge  # noqa: F401 — fixture

CUES = voice_cues.CUE_LINES["en"]
QUEUED = "docs-refresh is still working. That's queued next."


@pytest.fixture
def cue(monkeypatch):
    """A cue is due almost at once and never skipped by the dice."""
    monkeypatch.setattr(voice_cues, "CUE_AFTER_S", 0.05)
    monkeypatch.setattr(voice_cues, "CUE_SKIP", 0.0)


def _ready(call, voice: str = "sol") -> None:
    """The worker has a checked take of every cue line in `voice`."""
    call.cues_ready |= {(voice, t) for t in CUES}


def _cues(wire) -> list[dict]:
    return [m for m in wire.says() if m.get("cue")]


async def _past_deadline() -> None:
    await asyncio.sleep(voice_cues.CUE_AFTER_S + 0.1)
    await _settle()


# --- the thinking cue ---------------------------------------------------------------------------


def test_a_running_turn_gets_one_cue_in_the_sessions_voice(routes, cue):
    async def go():
        call, wire = _call(_leg())
        _ready(call)
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: _cues(wire))
        await _past_deadline()
        (said,) = _cues(wire)
        assert said["text"] in CUES and said["voice"] == "sol"
        assert len(routes.posted) == 1

    asyncio.run(go())


def test_a_queued_turn_gets_no_cue_not_even_once_it_starts(routes, cue):
    async def go():
        call, wire = _call(_leg())
        _ready(call)
        routes.answer = (202, {"state": "queued", "handoff": "queued"})
        await _heard(call, "And the web tests after that.", 1)
        await _until(lambda: QUEUED in wire.said())
        await _past_deadline()
        # It starts later, as the session's running turn: its words were said a while ago.
        op = routes.posted[0]["operation_id"]
        routes.turns.append({"turn_id": op, "state": "running", "reply": None, "tools": []})
        await _past_deadline()
        assert not _cues(wire)

    asyncio.run(go())


def test_a_turn_that_answered_before_the_deadline_gets_no_cue(routes, cue):
    async def go():
        call, wire = _call(_leg())
        _ready(call)
        await _heard(call, "Which branch are you on?", 1)
        await _until(lambda: routes.posted)
        routes.turn(routes.posted[0]["operation_id"]).update(state="completed", reply="On main.")
        await _until(lambda: "On main." in wire.said())
        await _past_deadline()
        assert not _cues(wire)

    asyncio.run(go())


def test_stop_mute_a_voice_change_or_the_end_before_the_deadline_drop_the_cue(routes, cue):
    async def stop(call):
        assert voice_session.stop_turn(call)

    async def mute(call):
        call.muted, call.mutes = True, call.mutes + 1

    async def unmuted_again(call):
        call.mutes += 1  # muted and unmuted inside the window: still void

    async def voice(call):
        await voice_session.set_voice(call, "luna")
        _ready(call, "luna")  # even with a take in the new voice

    async def ended(call):
        call.state = "ended"

    async def party(call):
        call.leg = None

    async def go(change):
        call, wire = _call(_leg(voices=("luna",)))
        _ready(call)
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: call.leg is not None and call.leg.running)
        await change(call)
        await _past_deadline()
        assert not _cues(wire), change.__name__

    for change in (stop, mute, unmuted_again, voice, ended, party):
        routes.posted.clear()
        routes.turns.clear()
        asyncio.run(go(change))


def test_a_timer_outlived_by_a_successor_turn_says_nothing_and_the_successor_gets_its_own(
    routes, cue
):
    async def go():
        call, wire = _call(_leg())
        _ready(call)
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: len(routes.posted) == 1)
        first = call.leg.accepted
        await _heard(call, "Actually, start with the lexer.", 2)  # accepted as running too
        await _until(lambda: len(routes.posted) == 2)
        assert call.leg.accepted == first + 1
        await _until(lambda: _cues(wire))
        await _past_deadline()
        assert len(_cues(wire)) == 1  # the successor's; the first timer was void

    asyncio.run(go())


def test_a_voice_with_no_take_ready_says_nothing(routes, cue):
    async def go():
        call, wire = _call(_leg())
        _ready(call, "aria")  # HQ's voice has takes; the session's has no reference yet
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: routes.posted)
        await _past_deadline()
        assert not _cues(wire)

    asyncio.run(go())


def test_the_dice_skip_a_cue(routes, cue, monkeypatch):
    monkeypatch.setattr(voice_cues, "CUE_SKIP", 1.0)

    async def go():
        call, wire = _call(_leg())
        _ready(call)
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: routes.posted)
        await _past_deadline()
        assert not _cues(wire)

    asyncio.run(go())


# --- progress lines ------------------------------------------------------------------------------


def test_a_progress_line_is_not_repeated_and_the_next_turn_starts_afresh(routes):
    async def go():
        call, wire = _call(_leg())
        await _heard(call, "Run the auth tests.", 1)
        await _until(lambda: routes.posted)
        t = routes.turn(routes.posted[0]["operation_id"])
        t["tools"] = [{"id": "x1", "name": "Bash"}]
        await _until(lambda: wire.said().count("Running a command.") == 1)
        call.hq_quiet_at = 0.0  # that line has played out: only the rule below holds it back
        t["tools"] = [*t["tools"], {"id": "x2", "name": "Bash"}, {"id": "x3", "name": "Bash"}]
        await _settle()
        assert wire.said().count("Running a command.") == 1  # the same line, not again
        t["tools"] = [*t["tools"], {"id": "x4", "name": "Read"}]
        await _until(lambda: "Reading files." in wire.said())
        t.update(state="completed", reply="Both pass.")
        await _until(lambda: "Both pass." in wire.said())
        # The next turn carries nothing over: its first command is said again.
        await _heard(call, "And the web ones?", 2)
        await _until(lambda: len(routes.posted) == 2)
        call.hq_quiet_at = 0.0  # the reply has played out
        routes.turn(routes.posted[1]["operation_id"])["tools"] = [{"id": "y1", "name": "Bash"}]
        await _until(lambda: wire.said().count("Running a command.") == 2)

    asyncio.run(go())


def test_the_gap_between_progress_lines_doubles_up_to_its_cap(monkeypatch):
    monkeypatch.setattr(voice_session, "SESSION_FIRST_PROGRESS_S", 0.0)
    monkeypatch.setattr(voice_session, "SESSION_PROGRESS_GAP_S", 12.0)

    async def go():
        leg = _leg()
        call, wire = _call(leg)
        spoken = {"line": None, "gap": voice_session.SESSION_PROGRESS_GAP_S}
        seen: set = set()
        begun = time.monotonic() - 600
        kinds = ["Bash", "Read", "Edit", "Grep", "Bash", "Read", "Edit"]
        gaps = []
        for i, name in enumerate(kinds):
            gap = spoken["gap"]
            turn = {"tools": [{"id": f"t{i}", "name": name}]}
            # Just inside the gap: nothing is said.
            leg.progress_at = time.monotonic() - gap + 1
            call.hq_quiet_at = 0.0
            before = len(wire.said())
            await voice_session._progress(call, leg, turn, seen, begun, spoken)
            assert len(wire.said()) == before, (i, gap)
            # Past it: the line is said and the gap doubles.
            seen.discard(f"t{i}")
            leg.progress_at = time.monotonic() - gap - 1
            await voice_session._progress(call, leg, turn, seen, begun, spoken)
            assert len(wire.said()) == before + 1, (i, gap)
            gaps.append(gap)
        assert gaps == [12.0, 24.0, 48.0, 96.0, 120.0, 120.0, 120.0]

    asyncio.run(go())


# --- the queue announcement ---------------------------------------------------------------------


def test_the_queue_is_announced_once_per_running_turn(routes):
    async def go():
        call, wire = _call(_leg())
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: len(routes.posted) == 1)
        more = ("Then run the tests.", "And update the docs.", "Then push it.")
        for n, words in enumerate(more, 2):
            routes.answer = (202, {"state": "queued", "handoff": "queued"})
            await _heard(call, words, n)
            await _until(lambda n=n: len(routes.posted) == n)
            await _settle()
        assert wire.said().count(QUEUED) == 1
        # That turn settles; the next running turn may announce its queue once again.
        routes.turn(routes.posted[0]["operation_id"]).update(state="completed", reply="Done.")
        await _until(lambda: "Done." in wire.said())
        await _heard(call, "Now the lexer.", 5)
        await _until(lambda: len(routes.posted) == 5)
        routes.answer = (202, {"state": "queued", "handoff": "queued"})
        await _heard(call, "And its tests.", 6)
        await _until(lambda: wire.said().count(QUEUED) == 2)

    asyncio.run(go())


# --- acknowledgements ----------------------------------------------------------------------------


@pytest.mark.parametrize(
    "said, ack",
    [
        ("Okay.", True),
        ("OK", True),
        ("Thanks!", True),
        ("Thank you.", True),
        ("Okay, thanks.", True),
        ("Alright, got it.", True),
        ("Mhm.", True),
        ("Ja.", True),
        ("Alles klar.", True),
        ("Okay, danke.", True),
        ("Super, danke!", True),
        ("Okay, do that.", False),
        ("Ja, mach das.", False),
        ("Okay, thanks, and run the tests.", False),
        ("Good thanks sure okay", False),  # list words, but no listed phrase or pair of them
        ("Good idea.", False),
        ("Danke, das reicht nicht.", False),
        ("", False),
    ],
)
def test_an_acknowledgement_is_a_whole_listed_phrase_or_two_in_a_row(said, ack):
    assert voice_text.is_acknowledgement(said) is ack


def test_an_acknowledgement_is_matched_only_in_the_calls_languages():
    assert voice_text.is_acknowledgement("Alles klar.", frozenset({"de", "en"}))
    assert not voice_text.is_acknowledgement("Alles klar.", frozenset({"en"}))
    assert voice_text.is_acknowledgement("Got it.", frozenset({"en"}))


@pytest.mark.parametrize("said", ["Okay.", "Okay, thanks.", "Got it.", "Ja.", "Alles klar."])
def test_an_acknowledgement_while_the_session_works_is_captioned_and_never_submitted(routes, said):
    async def go():
        call, wire = _call(_leg())
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: call.leg.running)
        await _heard(call, said, 2)
        await _settle()
        assert len(routes.posted) == 1  # ZERO turns for it
        assert QUEUED not in wire.said()
        captions = [m for m in wire.client if isinstance(m, dict) and m.get("t") == "caption"]
        assert any(m.get("who") == "you" and m.get("text") == said for m in captions)

    asyncio.run(go())


@pytest.mark.parametrize("said", ["Okay, do that.", "Ja, mach das.", "Good thanks sure okay"])
def test_a_request_that_only_starts_like_an_acknowledgement_is_a_turn(routes, said):
    async def go():
        call, _ = _call(_leg())
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: call.leg.running)
        await _heard(call, said, 2)
        await _until(lambda: len(routes.posted) == 2)
        assert routes.posted[1]["text"] == f"[on a call] {said}"

    asyncio.run(go())


@pytest.mark.parametrize("said", ["Okay.", "Ja.", "Got it."])
def test_with_nothing_running_the_same_words_are_the_sessions_next_turn(routes, said):
    async def go():
        call, wire = _call(_leg())
        await _heard(call, "Which branch are you on?", 1)
        await _until(lambda: routes.posted)
        reply = "On main. Shall I switch?"
        routes.turn(routes.posted[0]["operation_id"]).update(state="completed", reply=reply)
        await _until(lambda: reply in wire.said())
        await _until(lambda: not call.leg.running)
        await _heard(call, said, 2)
        await _until(lambda: len(routes.posted) == 2)
        assert routes.posted[1]["text"] == f"[on a call] {said}"

    asyncio.run(go())


@pytest.mark.parametrize("said", ["Okay.", "Ja."])
def test_a_permission_read_back_is_still_answered_by_an_acknowledging_word(routes, judge, said):
    """The open prompt takes the words first, as before: the judge hears "okay" as its answer."""

    async def go():
        call, wire = _call(_leg())
        call.detects_language = True  # not known to be English: the reply is judged
        judge.answer = _Resp("allow_once")
        op = await _asking(call, wire, routes)
        await _heard(call, said, 2)
        await _until(lambda: routes.decisions)
        assert routes.decisions[0]["turn_id"] == op
        assert routes.decisions[0]["decision"] == "approve"
        assert len(routes.posted) == 1

    asyncio.run(go())


def test_the_calls_own_commands_keep_their_precedence_while_the_session_works(routes):
    async def go():
        call, wire = _call(_leg())
        await _heard(call, "Refactor the parser.", 1)
        await _until(lambda: call.leg.running)
        await _heard(call, "Stop.", 2)
        await _until(lambda: routes.interrupts)
        await _until(lambda: "docs-refresh stopped." in wire.said())
        assert len(routes.posted) == 1

    asyncio.run(go())
