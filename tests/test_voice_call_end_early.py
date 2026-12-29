"""#2471 (#1996 Phase 4) — HQ says its answer before the "is the call over?" judgement returns.

A short call question HQ answered without a tool used to wait for a second model request, the
call-end judgement, before a word was spoken. The turn now settles with what that judgement
needs (`end_judge`, to the call alone) and the CALL asks it beside the answer's speech. Pinned:

* **speech first** — the answer is handed to the worker while the judgement is still held;
* **the same ending** — a yes ends the call once the farewell played (at once when it already
  has), through `ending` and its ack or timed fallback otherwise; a no, a failure or the timeout
  keep it; everything that keeps a call today still does, with the verdict held past the event;
* **one judgement, bounded** — at most one request is outstanding per call; a superseded one is
  cancelled (its request closed), and so is one the call no longer needs;
* **inside the send** — `said` and `played` arriving before `say` returns, a say that is never
  sent, and a pending answer replaced before its verdict or its cleanup;
* **the turn** — which turns carry `end_judge`, and that the turn asks the model once.
"""

# ruff: noqa: F811 — imported pytest fixtures

from __future__ import annotations

import asyncio
import uuid

import pytest

from agent_sessions import ask_orchestrator, voice_judge
from test_ask_orchestrator import ai, answer, app  # noqa: F401 — fixtures
from test_voice_call_end import Clock, last_say
from test_voice_confirm import NUDGE, Rig, run

BYE = {"end_judge": {"said": "Okay, thanks, bye"}, "answer": "Take care, Commander."}


class Judge:
    """`voice_judge.judge_call_end`, held at a gate: every request is counted while it is
    outstanding, and a cancelled one is seen to stop."""

    def __init__(self, monkeypatch, verdict: object = True):
        self.verdict = verdict
        self.gate = asyncio.Event()
        self.asked: list[tuple[str, str]] = []
        self.outstanding = 0
        self.most = 0
        self.cancelled = 0

        async def judge(said, reply):
            self.asked.append((said, reply))
            self.outstanding += 1
            self.most = max(self.most, self.outstanding)
            try:
                await self.gate.wait()
                if isinstance(self.verdict, BaseException):
                    raise self.verdict
                return self.verdict
            except asyncio.CancelledError:
                self.cancelled += 1
                raise
            finally:
                self.outstanding -= 1

        monkeypatch.setattr(voice_judge, "judge_call_end", judge)

    async def release(self):
        self.gate.set()
        for _ in range(6):
            await asyncio.sleep(0)


async def _said_and_played(r: Rig, sid: str | None = None) -> None:
    sid = sid or last_say(r)["id"]
    await r.ev(t="said", id=sid)
    await r.call.on_played(sid)


async def _ask(r: Rig, text: str = "Okay, thanks, bye") -> None:
    """Like `Rig.ask`, but never waits for the held judgement (it is no side task)."""
    await r.ev(t="user_started")
    await r.ev(t="utterance", text=text)
    if r.call.turn_task is not None:
        await r.call.turn_task
    for _ in range(4):
        await asyncio.sleep(0)


# --- speech first, the same ending --------------------------------------------------------------


def test_the_answer_reaches_the_worker_while_the_judgement_is_still_out(monkeypatch):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        assert j.outstanding == 1  # asked, not answered
        assert last_say(r)["text"] == "Take care, Commander."  # and already being spoken
        assert j.asked == [("Okay, thanks, bye", "Take care, Commander.")]
        assert r.call.ending is None and r.call.state != "ended"
        await j.release()

    run(go())


def test_a_yes_after_the_farewell_played_ends_the_call_at_once(monkeypatch):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        await _said_and_played(r)
        assert r.call.state != "ended"  # played, but not judged yet
        await j.release()

    run(go())
    assert r.call.state == "ended" and r.call.end_judge_task is None


def test_a_yes_before_the_farewell_played_ends_it_on_the_ack(monkeypatch):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        sid = last_say(r)["id"]
        await j.release()
        assert r.call.state != "ended" and r.call.ending["say_id"] == sid
        assert r.call.end_pending is None
        await _said_and_played(r, sid)

    run(go())
    assert r.call.state == "ended"


def test_a_yes_without_an_ack_ends_it_by_the_timed_fallback_from_said(monkeypatch):
    clock = Clock(monkeypatch)
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        await r.ev(t="said", id=last_say(r)["id"])  # sent before the verdict: stamped on pending
        await j.release()
        assert r.call.ending["said_at"] == clock.now
        await r.call.check_silence()
        assert r.call.state != "ended"
        clock.now += 600
        await r.call.check_silence()

    run(go())
    assert r.call.state == "ended"


@pytest.mark.parametrize("verdict", [False, RuntimeError("the endpoint is down")])
def test_a_no_or_a_failed_judgement_keeps_the_call(monkeypatch, verdict):
    clock = Clock(monkeypatch)
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch, verdict)

    async def go():
        await _ask(r)
        await _said_and_played(r)
        await j.release()
        clock.now += 600
        await r.call.check_silence()

    run(go())
    assert r.call.state != "ended" and r.call.ending is None and r.call.end_pending is None


def test_the_real_judgement_times_out_closed(monkeypatch):
    from agent_sessions import review

    async def never(cfg, body, **kw):
        await asyncio.sleep(3600)

    monkeypatch.setattr(review, "post_chat_response", never)
    monkeypatch.setattr(review, "_require_config", lambda: {"model": "m"})
    monkeypatch.setattr(voice_judge, "CALL_END_TIMEOUT_S", 0.05)
    assert run(voice_judge.judge_call_end("bye", "Bye.")) is False


# --- what keeps a call, with the verdict held past it -------------------------------------------


async def _speaks_again(r):
    await r.ev(t="user_started")


async def _types(r):
    assert r.call.on_typed_turn() is True  # an ACCEPTED typed turn on the call's conversation


async def _newer_question(r):
    r.call.generation += 1


async def _party(r):
    from test_voice_session_call import _leg

    await r.call.switch_party(_leg())


async def _hangs_up(r):
    await r.call.end("ended")


@pytest.mark.parametrize(
    "event", [_speaks_again, _types, _newer_question, _party, _hangs_up], ids=lambda f: f.__name__
)
def test_a_yes_that_arrives_after_something_newer_ends_nothing(monkeypatch, event):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        await _said_and_played(r)
        await event(r)
        ended_by_event = r.call.state == "ended"
        await j.release()
        return ended_by_event

    ended_by_event = run(go())
    assert (r.call.state == "ended") is ended_by_event  # the verdict itself ended nothing
    assert r.call.ending is None and r.call.end_pending is None


@pytest.mark.parametrize(
    "view",
    [
        {**BYE, **NUDGE},  # a card still needs the Commander
        {**BYE, "answer": "Before you go: shall I still send that message?"},  # it asks
        {**BYE, "ask": {"question_id": "q1", "question": "Which one?", "options": []}},
        {**BYE, "answer": ""},
    ],
    ids=["card", "asks", "open question", "no words"],
)
def test_no_judgement_is_asked_for_a_turn_that_cannot_end_the_call(monkeypatch, view):
    r = Rig(monkeypatch, view)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        await j.release()

    run(go())
    assert j.asked == [] and r.call.end_pending is None and r.call.state != "ended"


def test_hqs_own_end_call_needs_no_judgement(monkeypatch):
    r = Rig(monkeypatch, {"end_call": True, "answer": "Goodbye, Commander."})
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        assert r.call.ending is not None
        await _said_and_played(r)

    run(go())
    assert j.asked == [] and r.call.state == "ended"


# --- one judgement, bounded ---------------------------------------------------------------------


def test_rapid_eligible_turns_never_have_more_than_one_judgement_outstanding(monkeypatch):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        for text in ("Okay, thanks", "Yeah, that's all", "Alright, bye"):
            await _ask(r, text)
            assert j.outstanding == 1
        assert len(j.asked) == 3 and j.most == 1 and j.cancelled == 2
        await r.ev(t="user_started")  # speaking again: the last one is not needed either
        for _ in range(4):
            await asyncio.sleep(0)
        assert j.outstanding == 0 and j.cancelled == 3 and r.call.end_judge_task is None

    run(go())
    assert r.call.state != "ended"


@pytest.mark.parametrize("event", [_types, _party, _hangs_up], ids=lambda f: f.__name__)
def test_a_judgement_the_call_no_longer_needs_is_cancelled(monkeypatch, event):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        await event(r)
        for _ in range(4):
            await asyncio.sleep(0)
        assert j.outstanding == 0 and j.cancelled == 1

    run(go())


def test_cancelling_the_judgement_closes_its_request(monkeypatch):
    """Through the REAL judge and transport seam: the request task itself is cancelled, not
    just its verdict ignored."""
    from agent_sessions import review

    state = {"open": 0, "closed": 0}

    async def post(cfg, body, **kw):
        state["open"] += 1
        try:
            await asyncio.sleep(3600)
        finally:
            state["closed"] += 1

    monkeypatch.setattr(review, "post_chat_response", post)
    monkeypatch.setattr(review, "_require_config", lambda: {"model": "m"})
    r = Rig(monkeypatch, BYE)

    async def go():
        await _ask(r)
        assert state == {"open": 1, "closed": 0}
        await r.ev(t="user_started")
        for _ in range(4):
            await asyncio.sleep(0)

    run(go())
    assert state == {"open": 1, "closed": 1}


# --- inside the send ----------------------------------------------------------------------------


def test_said_and_played_before_the_say_returns_still_end_the_call(monkeypatch):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        to_worker = r.call._to_worker

        async def worker(m):
            await to_worker(m)
            if isinstance(m, dict) and m.get("t") == "say" and m["text"] == BYE["answer"]:
                # The browser played the short farewell before the awaited send returned.
                await r.call.on_worker_event({"t": "said", "id": m["id"]})
                await r.call.on_played(m["id"])

        r.call._to_worker = worker
        await _ask(r)
        assert r.call.end_pending is not None and r.call.end_pending["played"] is True
        await j.release()

    run(go())
    assert r.call.state == "ended"


def test_a_say_that_is_never_sent_leaves_nothing_pending_and_asks_nothing_more(monkeypatch):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        to_client = r.call._to_client

        async def client(m):
            await to_client(m)
            if isinstance(m, dict) and m.get("t") == "caption" and m.get("text") == BYE["answer"]:
                r.call.party_gen += 1
                r.call.leg = object()  # the party changed during the caption send

        r.call._to_client = client
        await _ask(r)
        for _ in range(4):
            await asyncio.sleep(0)
        assert BYE["answer"] not in r.said_text()
        assert r.call.end_pending is None and j.outstanding == 0

    run(go())
    assert r.call.state != "ended"


def test_a_late_verdict_for_a_replaced_answer_neither_ends_the_call_nor_clears_the_new_one(
    monkeypatch,
):
    """Pending A is replaced by B. A's task is driven to its verdict and its cleanup by hand,
    as if its cancellation had been swallowed: it must change nothing of B."""
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        a = r.call.end_pending
        await _said_and_played(r)
        await _ask(r, "Alright, bye")
        b = r.call.end_pending
        assert b is not None and b is not a
        j.gate.set()
        monkeypatch.setattr(voice_judge, "judge_call_end", _yes)
        await r.call._end_verdict(a, "Okay, thanks, bye", BYE["answer"])  # the late A
        assert r.call.state != "ended" and r.call.end_pending is b and r.call.ending is None

    async def _yes(said, reply):
        return True

    run(go())


def test_a_piece_mark_is_no_sign_that_the_farewell_went_out_or_played(monkeypatch):
    r = Rig(monkeypatch, BYE)
    j = Judge(monkeypatch)

    async def go():
        await _ask(r)
        sid = last_say(r)["id"]
        await r.ev(t="said", id=f"{sid}#2")
        await r.call.on_played(f"{sid}#2")
        p = r.call.end_pending
        assert p["said_at"] is None and p["played"] is False
        await j.release()
        assert r.call.state != "ended" and r.call.ending["say_id"] == sid

    run(go())


# --- the turn -----------------------------------------------------------------------------------


def _begin(cid, text, **kw):
    return ask_orchestrator.begin(cid, str(uuid.uuid4()), text, working_keys=set(), **kw)


def test_a_short_call_turn_asks_the_model_once_and_leaves_the_judgement_to_the_call(app, ai):
    script = ai(answer("Take care, Commander."), answer("yes"))
    cid = app.new()

    async def go():
        task, _ = await _begin(cid, "Okay, thanks, bye", via="call")
        return await task

    view = run(go())
    assert len(script.bodies) == 1  # no judgement inside the turn
    assert view["status"] == "done" and view["answer"] == "Take care, Commander."
    assert not view.get("end_call")
    assert view["end_judge"]["said"].endswith("Okay, thanks, bye")
    # Never stored: to the call alone, like `end_call`.
    from agent_sessions import ask_store

    assert "end_judge" not in str(ask_store.read(cid))


@pytest.mark.parametrize(
    "text, via",
    [
        ("Okay, thanks, bye", None),  # typed
        (" ".join(["word"] * (ask_orchestrator.CALL_END_JUDGE_MAX_WORDS + 1)), "call"),  # long
    ],
    ids=["typed", "long"],
)
def test_a_typed_or_a_long_turn_carries_nothing_to_judge(app, ai, text, via):
    script = ai(answer("All right."), answer("yes"))
    cid = app.new()

    async def go():
        task, _ = await _begin(cid, text, via=via)
        return await task

    view = run(go())
    assert "end_judge" not in view and len(script.bodies) == 1
