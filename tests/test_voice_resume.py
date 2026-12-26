"""#2468 (#1996 Phase 3) — a noise no longer costs the rest of an answer.

Any start of voice activity while HQ or a session speaks flushes the answer (Pipecat interrupts
at every user turn start). Pinned here, through the call's worker-event path:

* **the position** — the worker's piece marks and the browser's acks give how far an answer is
  KNOWN to have played; a piece ack never does what a whole say's ack does, and a mark that was
  never announced, a duplicate, an older one or one of a say no longer kept changes nothing;
* **a wordless interruption** — a turn with no transcript, a stock phrase, HQ's own echo, another
  language or a bare "mhm": the rest is said again from the last acknowledged mark, at a sentence
  start; nothing is stored, no HQ turn starts, no challenge arms;
* **no skip** — on delivered audio with stalls, gaps, lost acks and any speaking rate, the rest
  starts at or before the first word that did not play;
* **the fences, at the enqueue** — with the say's own sends parked, a mute, a newer generation, a
  party change, the end, a newer say or a new user turn leave the worker with no resumed say; the
  fourth cut of one answer is not resumed;
* **a real barge-in** — nothing is said again, and the turn the words start tells HQ how much of
  its answer is known to have been heard; typed and queued turns carry no such note.
"""

# ruff: noqa: F811 — imported pytest fixtures

from __future__ import annotations

import asyncio
import random
import time

import pytest

from agent_sessions import ask_orchestrator, ask_store, voice_calls, voice_session, voice_text
from test_ask_draft_turns import held  # noqa: F401 — fixture
from test_ask_orchestrator import ai, answer, app  # noqa: F401 — fixtures
from test_voice_confirm import NUDGE, Rig, run
from test_voice_session_call import (  # noqa: F401 — fixtures
    _call as _session_call,
)
from test_voice_session_call import (  # noqa: F401 — fixtures
    _fast,
    _heard,
    _leg,
    _until,
    routes,
)

S1 = "Billing has been running for twelve minutes."
S2 = "The test session is waiting on you."
S3 = "Five pull requests are open."
ANSWER = f"{S1} {S2} {S3}"
W1, W2 = len(S1.split()), len(f"{S1} {S2}".split())


# --- the pure parts ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "say_id, mark",
    [
        ("ab12cd34ef56#7", ("ab12cd34ef56", 7)),
        ("ab12#0", ("ab12", 0)),
        ("ab12cd34ef56", None),
        ("#7", None),
        ("ab12#", None),
        ("ab12#-3", None),
        ("ab12#7x", None),
        ("ab12#1234567", None),
        (None, None),
        (7, None),
    ],
)
def test_a_piece_mark_is_a_say_id_and_a_word_count(say_id, mark):
    assert voice_calls.piece_mark(say_id) == mark


@pytest.mark.parametrize(
    "played, rest",
    [
        (0, ANSWER),
        (W1, f"{S2} {S3}"),
        (W1 + 3, f"{S2} {S3}"),  # inside the second sentence: from its start, never mid-sentence
        (W2, S3),
        (len(ANSWER.split()), ""),
        (999, ""),
        (-4, ANSWER),
    ],
)
def test_the_rest_starts_at_the_sentence_the_position_falls_in(played, rest):
    assert voice_calls.rest_after(ANSWER, played) == rest


def test_what_was_heard_is_the_words_before_the_mark():
    assert voice_calls.heard_before(ANSWER, W1) == S1
    assert voice_calls.heard_before(ANSWER, 0) == ""


@pytest.mark.parametrize(
    "said, yes",
    [
        ("Mhm.", True),
        ("Mm-hmm.", True),
        ("Uh-huh", True),
        ("Aha.", True),
        ("Okay.", False),  # can mean "enough": it still stops the answer
        ("I see.", False),
        ("Mhm, and the docs?", False),
        ("", False),
    ],
)
def test_a_continuer_is_the_whole_utterance(said, yes):
    assert voice_text.is_continuer(said) is yes


# --- an HQ call ----------------------------------------------------------------------------------


def _answer_say(r: Rig, text: str = ANSWER) -> dict:
    return next(m for m in reversed(r.says()) if m["text"] == text)


async def _asked(r: Rig, question: str = "What is running?") -> str:
    """HQ answered `question` with ANSWER and is speaking it; the say's id."""
    await r.ask(question)
    return _answer_say(r)["id"]


async def _piece_played(r: Rig, sid: str, words: int) -> None:
    """The worker sent a piece (its mark), then the browser played it."""
    await r.ev(t="said", id=f"{sid}#{words}")
    await r.call.on_played(f"{sid}#{words}")


async def _noise(r: Rig, **utterance) -> None:
    """A user turn that starts while HQ speaks (Pipecat interrupts), then ends: with no words,
    or with `utterance` (which the call may drop)."""
    await r.ev(t="user_started")
    await r.ev(t="interrupt")
    await r.ev(t="user_stopped", turn=r.turn, at=time.monotonic())
    if utterance:
        await r.ev(t="utterance", **utterance)
    await r.ev(t="turn_end", turn=r.turn)
    await r.side()


def _rig(monkeypatch, view=None) -> Rig:
    return Rig(monkeypatch, {"answer": ANSWER, **(view or {})})


def test_a_noise_with_no_words_gets_the_rest_from_the_last_acknowledged_mark(monkeypatch):
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        await _piece_played(r, sid, W1)
        before = len(r.says())
        await _noise(r)
        return sid, before

    sid, before = run(go())
    new = r.says()[before:]
    assert [m["text"] for m in new] == [f"{S2} {S3}"]
    assert new[0]["id"] != sid and new[0]["voice"] == _answer_say(r)["voice"]
    assert r.asked == ["What is running?"]  # no HQ turn for the noise
    assert r.call.challenge is None


def test_with_no_mark_acknowledged_the_whole_answer_is_said_again(monkeypatch):
    r = _rig(monkeypatch)

    async def go():
        await _asked(r)
        before = len(r.says())
        await _noise(r)
        return before

    before = run(go())
    assert [m["text"] for m in r.says()[before:]] == [ANSWER]


@pytest.mark.parametrize(
    "utterance",
    [
        {"text": "Thank you."},  # a stock no-speech phrase
        {"text": "Mm."},
        {"text": "The test session is waiting on you."},  # HQ's own words heard back
        {"text": "Mhm."},  # a continuer into the answer: go on
        {"text": "Uh-huh."},
    ],
    ids=lambda u: u["text"][:18],
)
def test_words_the_call_drops_are_no_words_and_the_rest_is_said(monkeypatch, utterance):
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        await _piece_played(r, sid, W1)
        before = len(r.says())
        await _noise(r, **utterance)
        return before

    before = run(go())
    assert [m["text"] for m in r.says()[before:]] == [f"{S2} {S3}"]
    assert r.asked == ["What is running?"]


def test_words_in_a_language_the_call_does_not_listen_in_are_no_words(monkeypatch):
    r = _rig(monkeypatch)
    r.call.detects_language = True
    r.call.listen_languages = frozenset({"en", "de"})

    async def go():
        await r.ev(t="user_started")
        await r.ev(t="utterance", text="What is running right now?", heard_language="en")
        await r.side()
        sid = _answer_say(r)["id"]
        await _piece_played(r, sid, W2)
        before = len(r.says())
        await _noise(r, text="Obrigado por assistir ao video.", heard_language="pt")
        return before

    before = run(go())
    assert [m["text"] for m in r.says()[before:]] == [S3]
    assert len(r.asked) == 1


def test_a_continuer_is_a_word_like_any_other_when_it_cut_nothing(monkeypatch):
    """ "Mhm" answers a yes/no question, and after an answer has played out it is a request like
    any other: only INTO a speaking answer is it the listener's "go on"."""
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        await r.ev(t="said", id=sid)
        await r.call.on_played(sid)  # the answer played out
        await r.ask("Mhm.")

    run(go())
    assert r.asked == ["What is running?", "Mhm."]


def test_a_continuer_into_an_answer_that_asks_something_is_its_answer(monkeypatch):
    r = Rig(monkeypatch, {"answer": "Billing is still running. Shall I check on it?"})

    async def go():
        await r.ask("What is running?")
        r.view = {"answer": "Checking it now."}  # what HQ answers the "mhm" with
        before = len(r.says())
        await _noise(r, text="Mhm.")
        return before

    before = run(go())
    assert r.asked == ["What is running?", "Mhm."]  # an answer to the question, never dropped
    assert [m["text"] for m in r.says()[before:]] == ["Checking it now."]  # nothing said again


def test_a_resumed_answer_stores_nothing_and_arms_nothing(monkeypatch):
    r = _rig(monkeypatch, NUDGE)

    async def go():
        sid = await _asked(r, "Rerun the tests on api-rebase")
        assert r.call.challenge is not None  # the card's read-back is queued behind the answer
        await _piece_played(r, sid, W1)
        before = len(r.says())
        await _noise(r)
        return before

    before = run(go())
    assert [m["text"] for m in r.says()[before:]] == [f"{S2} {S3}"]  # the answer's rest only
    assert r.call.challenge is None  # the read-back was talked over: void, as before
    assert r.routes == []  # nothing was confirmed or sent


def test_an_answer_that_played_out_is_not_said_again_when_its_ack_and_the_cut_cross(monkeypatch):
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        await r.ev(t="said", id=sid)
        await r.ev(t="user_started")
        await r.ev(t="interrupt")  # the worker's interrupt lands first…
        await r.call.on_played(sid)  # …then the browser's ack: it had played to its end
        before = len(r.says())
        await r.ev(t="user_stopped", turn=r.turn, at=time.monotonic())
        await r.ev(t="turn_end", turn=r.turn)
        await r.side()
        return before

    before = run(go())
    assert r.says()[before:] == []


def test_an_answer_a_hand_off_discarded_is_never_replayed_after_coming_back(monkeypatch):
    """Review 9333: HQ's answer was still unacknowledged when the call was put through to a
    session and came back. Its record stayed open and its party matched again, so the next
    wordless turn replayed an answer the hand-off had discarded, with nothing playing."""
    r = _rig(monkeypatch)

    async def go():
        await _asked(r)  # HQ's answer: its final ack never arrives
        leg = _leg()
        await r.call.switch_party(leg)
        await r.ev(t="interrupt")  # the worker's echo of the hand-off's flush
        await r.call.switch_party(None)
        await r.ev(t="interrupt")
        assert r.call.flush_echoes == 0 and r.call.spoken == [] and r.call.cut is None
        before = len(r.says())
        await _noise(r)  # a fresh wordless turn back with HQ
        return before

    before = run(go())
    assert [m["text"] for m in r.says()[before:] if m["text"] == ANSWER] == []


def test_a_record_of_an_earlier_party_generation_is_never_cut(monkeypatch):
    """The same fence on the record itself: whatever left it behind, an answer said before the
    party last changed is not the one a noise cuts."""
    r = _rig(monkeypatch)

    async def go():
        await _asked(r)
        r.call.party_gen += 1  # the party changed and came back, the record survived
        before = len(r.says())
        await _noise(r)
        return before

    before = run(go())
    assert r.says()[before:] == []


def test_an_answer_of_the_current_party_is_still_resumed_after_a_round_trip(monkeypatch):
    """The positive control: back with HQ, a NEW answer cut by a noise gets its rest."""
    r = _rig(monkeypatch)

    async def go():
        await _asked(r)
        await r.call.switch_party(_leg())
        await r.ev(t="interrupt")
        await r.call.switch_party(None)
        await r.ev(t="interrupt")
        sid = await _asked(r, "And now?")
        await _piece_played(r, sid, W1)
        before = len(r.says())
        await _noise(r)
        return before

    before = run(go())
    assert [m["text"] for m in r.says()[before:]] == [f"{S2} {S3}"]


# --- acknowledgements of pieces ------------------------------------------------------------------


def test_a_piece_ack_moves_only_the_position_and_bad_ones_change_nothing(monkeypatch):
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        rec = r.call._spoken_rec(sid)
        ids = list(r.call.say_ids)
        await r.call.on_played(f"{sid}#{W1}")  # never announced by the worker
        assert rec["acked"] == 0
        await r.ev(t="said", id=f"{sid}#{W1}")
        await r.ev(t="said", id=f"{sid}#{W2}")
        await r.call.on_played(f"{sid}#{W2}")
        await r.call.on_played(f"{sid}#{W1}")  # out of order: an older mark never moves it back
        await r.call.on_played(f"{sid}#{W2}")  # a duplicate
        assert rec["acked"] == W2 and rec["done"] is False
        assert list(r.call.say_ids) == ids  # the whole say is not "heard" by a piece ack
        await r.call.on_played("gone00000000#5")  # a say no longer kept
        await r.ev(t="said", id="gone00000000#5")
        forwarded = [m["id"] for m in r.to_client if isinstance(m, dict) and m.get("t") == "said"]
        assert "gone00000000#5" not in forwarded  # the browser is never asked to ack it

    run(go())


def test_a_piece_ack_never_arms_a_read_back(monkeypatch):
    r = _rig(monkeypatch, NUDGE)

    async def go():
        await r.ask("Rerun the tests on api-rebase")
        ch = r.call.challenge
        assert ch is not None and ch.get("armed_at") is None
        await r.ev(t="said", id=f"{ch['say_id']}#3")
        await r.call.on_played(f"{ch['say_id']}#3")
        assert ch.get("armed_at") is None and not ch.get("sent")
        await r.readback_played()  # the whole say's own marker and ack still arm it
        assert r.call.challenge.get("armed_at") is not None

    run(go())


def test_the_marks_kept_per_say_and_the_says_kept_are_bounded(monkeypatch):
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        for n in range(1, voice_calls.MARKS_MAX + 20):
            await r.ev(t="said", id=f"{sid}#{n}")
        assert len(r.call._spoken_rec(sid)["marks"]) == voice_calls.MARKS_MAX
        for i in range(voice_calls.SPOKEN_KEPT + 3):
            await r.call.say(f"Answer number {i} of them.", kind="answer")
        assert len(r.call.spoken) == voice_calls.SPOKEN_KEPT
        await r.call.say("Let me check.", kind="progress", heard=False)
        await r.call.say("Sent.", kind="outcome")
        assert all(rec["text"].startswith("Answer number") for rec in r.call.spoken)

    run(go())


# --- no skip, on delivered audio ----------------------------------------------------------------


def test_the_rest_never_skips_a_word_that_did_not_play(monkeypatch):
    """A playback that acks a mark only once the audio before it was actually played, at any
    speaking rate, with stalls and gaps (time passes, no samples play), lost acks and a suspended
    context: for a cut at every delivered sample, the rest starts at or before the first word
    whose audio had not played. No clock and no rate are read: only acks move the position."""
    rng = random.Random(2468)
    text = " ".join(f"w{i}{'.' if i % 6 == 5 else ''}" for i in range(48))
    words = text.split()
    for trial in range(40):
        # The worker's pieces: whole sentences together, of any size; each word gets its own
        # number of samples (slow and fast speech inside one say).
        cuts = sorted(rng.sample(range(6, 48, 6), rng.randint(1, 5)))
        samples = [rng.randint(1, 9) for _ in words]
        ends = [sum(samples[: i + 1]) for i in range(len(words))]
        total = ends[-1]
        lose = {c for c in cuts if rng.random() < 0.25}  # acks that never arrive
        for played in range(0, total + 1, max(1, total // 25)):
            r = Rig(monkeypatch, {"answer": text})

            async def go(r=r, played=played, cuts=cuts, ends=ends, lose=lose):
                await r.ask("Everything, please.")
                sid = _answer_say(r, text)["id"]
                for c in cuts:
                    await r.ev(t="said", id=f"{sid}#{c}")
                await asyncio.sleep(0)  # a stall: time passes, nothing plays, nothing is acked
                for c in cuts:
                    if ends[c - 1] <= played and c not in lose:
                        await r.call.on_played(f"{sid}#{c}")
                before = len(r.says())
                await _noise(r)
                return [m["text"] for m in r.says()[before:]]

            said = run(go())
            first_unplayed = next((i for i, e in enumerate(ends) if e > played), len(words))
            assert len(said) == 1, (trial, played)
            start = len(words) - len(said[0].split())
            assert said[0] == " ".join(words[start:])
            assert start <= first_unplayed, (trial, played, start, first_unplayed)


# --- the fences, at the enqueue ------------------------------------------------------------------


async def _mute_unmute(r):
    r.call.mutes += 1  # muted and unmuted while the say's sends were parked


async def _muted(r):
    r.call.muted, r.call.mutes = True, r.call.mutes + 1


async def _newer_generation(r):
    r.call.generation += 1


async def _party(r):
    r.call.party_gen += 1


async def _ended(r):
    r.call.state = "ended"


async def _newer_say(r):
    r.call.says += 1


async def _new_user_turn(r):
    r.call.user_starts += 1


CHANGES = [_mute_unmute, _muted, _newer_generation, _party, _ended, _newer_say, _new_user_turn]


@pytest.mark.parametrize("park", ["caption", "cues"])
@pytest.mark.parametrize("change", CHANGES, ids=lambda f: f.__name__.strip("_"))
def test_a_resume_that_loses_a_fence_while_its_sends_are_parked_never_reaches_the_worker(
    monkeypatch, park, change
):
    r = _rig(monkeypatch)
    rest = f"{S2} {S3}"

    async def go():
        sid = await _asked(r)
        await _piece_played(r, sid, W1)
        gate, parked = asyncio.Event(), asyncio.Event()
        to_client, to_worker = r.call._to_client, r.call._to_worker

        async def client(m):
            if park == "caption" and isinstance(m, dict) and m.get("text") == rest:
                parked.set()
                await gate.wait()
            await to_client(m)

        async def worker(m):
            if park == "cues" and isinstance(m, dict) and m.get("t") == "cues":
                parked.set()
                await gate.wait()
            await to_worker(m)

        r.call._to_client, r.call._to_worker = client, worker
        r.call.cues_asked.clear()  # the say asks the worker for this voice's cues again
        await r.ev(t="user_started")
        await r.ev(t="interrupt")
        await r.ev(t="user_stopped", turn=r.turn, at=time.monotonic())
        await r.ev(t="turn_end", turn=r.turn)
        await asyncio.wait_for(parked.wait(), 2)
        await change(r)
        gate.set()
        for _ in range(20):
            await asyncio.sleep(0)

    run(go())
    assert rest not in r.said_text()


def test_the_same_parked_resume_goes_out_when_nothing_moved(monkeypatch):
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        await _piece_played(r, sid, W1)
        r.call.cues_asked.clear()
        await _noise(r)

    run(go())
    assert r.said_text().count(f"{S2} {S3}") == 1


def test_a_running_turn_keeps_the_rest_unsaid(monkeypatch):
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        await _piece_played(r, sid, W1)
        monkeypatch.setattr(r.call, "_turn_running", lambda: True, raising=False)
        before = len(r.says())
        await _noise(r)
        return before

    before = run(go())
    assert r.says()[before:] == []


def test_an_answer_is_said_again_at_most_three_times_and_each_time_from_its_own_position(
    monkeypatch,
):
    r = _rig(monkeypatch)

    async def go():
        sid = await _asked(r)
        await _piece_played(r, sid, W1)
        texts = []
        for n in range(voice_calls.RESUME_MAX + 2):
            before = len(r.says())
            await _noise(r)
            new = r.says()[before:]
            texts.append([m["text"] for m in new])
            if new and n == 0:
                # The resumed say is cut after ITS first sentence: the next rest is shorter.
                await _piece_played(r, new[0]["id"], len(S2.split()))
        return texts

    texts = run(go())
    assert texts == [[f"{S2} {S3}"], [S3], [S3], [], []]  # three resumes, then the screen has it


def test_a_farewell_cut_by_a_noise_is_never_said_again(monkeypatch):
    r = _rig(monkeypatch)

    async def go():
        r.call._never_resume("farewell0001")
        await r.call.say("Take care, Commander. Talk soon.", kind="answer", sid="farewell0001")
        assert r.call._spoken_rec("farewell0001") is None
        before = len(r.says())
        await _noise(r)
        return before

    before = run(go())
    assert r.says()[before:] == []


# --- a real barge-in -----------------------------------------------------------------------------


def _capture_begin(r: Rig, monkeypatch) -> list[dict]:
    seen: list[dict] = []
    inner = ask_orchestrator.begin

    async def begin(cid, turn_id, text, **kw):
        seen.append({"text": text, **kw})
        return await inner(cid, turn_id, text, **kw)

    monkeypatch.setattr(ask_orchestrator, "begin", begin)
    return seen


@pytest.mark.parametrize("acked, heard", [(W1, S1), (0, "")])
def test_words_into_an_answer_stop_it_and_tell_hq_how_much_was_heard(monkeypatch, acked, heard):
    r = _rig(monkeypatch)
    seen = _capture_begin(r, monkeypatch)

    async def go():
        sid = await _asked(r)
        if acked:
            await _piece_played(r, sid, acked)
        before = len(r.says())
        await _noise(r, text="Wait, which session is that?")
        said_again = [m for m in r.says()[before:] if m["text"] in (ANSWER, f"{S2} {S3}")]
        await r.ask("And the pull requests?")
        return said_again

    said_again = run(go())
    assert r.asked[:2] == ["What is running?", "Wait, which session is that?"]
    # The interrupted answer is not said again by the call; the new turn's own answer is.
    assert [m["text"] for m in said_again] == [ANSWER]
    asked = {c["text"]: c for c in seen}
    assert asked["What is running?"]["cut_heard"] is None
    assert asked["Wait, which session is that?"]["cut_heard"] == heard
    assert asked["And the pull requests?"]["cut_heard"] is None  # used once


def test_the_note_is_fixed_words_around_what_was_heard_and_only_on_a_call_turn(held):
    async def scenario(via, cut):
        script = held(answer("one"), free=9)
        cid = ask_store.create()
        tid = f"00000000-0000-4000-8000-{1 if via else 2:012d}"
        task, _ = await ask_orchestrator.begin(
            cid, tid, "which session is that", working_keys=set(), via=via, cut_heard=cut
        )
        await task
        return [str(m["content"]) for m in script.bodies[0]["messages"] if m["role"] == "user"][-1]

    on_call = run(scenario("call", S1))
    assert on_call.startswith("[The Commander interrupted your last answer")
    assert f"«{S1}»" in on_call and on_call.endswith("which session is that")
    unknown = run(scenario("call", ""))
    assert "It is not known how much of it they heard" in unknown and "«" not in unknown
    typed = run(scenario(None, S1))
    assert typed == "which session is that"


# --- a session call ------------------------------------------------------------------------------


def test_a_sessions_reply_cut_by_a_noise_is_resumed_in_its_voice(routes):
    async def go():
        call, wire = _session_call(_leg())
        await _heard(call, "What is running?", 1)
        await _until(lambda: routes.posted)
        routes.turn(routes.posted[0]["operation_id"]).update(state="completed", reply=ANSWER)
        await _until(lambda: ANSWER in wire.said())
        await _until(lambda: not call.leg.running)
        say = next(m for m in wire.says() if m["text"] == ANSWER)
        await call.on_worker_event({"t": "said", "id": f"{say['id']}#{W2}"})
        await call.on_played(f"{say['id']}#{W2}")
        await call.on_worker_event({"t": "user_started", "turn": 2})
        await call.on_worker_event({"t": "interrupt"})
        await call.on_worker_event({"t": "user_stopped", "turn": 2, "at": time.monotonic()})
        await call.on_worker_event({"t": "turn_end", "turn": 2})
        await _until(lambda: S3 in wire.said())
        again = next(m for m in wire.says() if m["text"] == S3)
        assert again["voice"] == "sol"
        assert len(routes.posted) == 1  # nothing was sent to the session for the noise
        assert call.cut_heard is None  # and no note: a session's turn is the words alone

    asyncio.run(go())


def test_words_into_a_sessions_reply_are_its_next_turn_with_nothing_added(routes):
    async def go():
        call, wire = _session_call(_leg())
        await _heard(call, "What is running?", 1)
        await _until(lambda: routes.posted)
        routes.turn(routes.posted[0]["operation_id"]).update(state="completed", reply=ANSWER)
        await _until(lambda: ANSWER in wire.said())
        await _until(lambda: not call.leg.running)
        await call.on_worker_event({"t": "user_started", "turn": 2})
        await call.on_worker_event({"t": "interrupt"})
        await call.on_worker_event({"t": "user_stopped", "turn": 2, "at": time.monotonic()})
        await call.on_worker_event({"t": "utterance", "text": "Which one is that?", "turn": 2})
        await call.on_worker_event({"t": "turn_end", "turn": 2})
        await _until(lambda: len(routes.posted) == 2)
        assert routes.posted[1]["text"] == "[on a call] Which one is that?"
        assert wire.said().count(ANSWER) == 1 and S3 not in wire.said()
        assert call.cut_heard is None

    asyncio.run(go())


def test_the_session_modules_are_untouched_by_a_cut_note():
    assert "cut_heard" not in voice_session.submit.__code__.co_names
