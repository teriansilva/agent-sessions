"""#2480 — a rate limit (HTTP 429) is waited out, never the end of the operator's question.

Pinned here, on the real transport (`review._post_chat`) against a scripted endpoint:

* one 429, or several, then an answer answers, and only the refused model request is sent again: a
  tool that ran is never run again;
* Stop and a hang-up end the wait at once; it is shown as a step and the step it interrupted
  follows it;
* the budget is a deadline from the first refusal; once it is used up the failure names the limit
  and says what was done, from the turn's own record, and the turn waits no second time;
* ``Retry-After`` is honoured when sane; absurd, garbage, zero and past values are bounded;
* a timeout stays ambiguous (#1209) and is never retried; a used-up quota is not waited for;
* background work, the turn's watcher and a tool with an effect never wait;
* every gate of the transport is asked again for each attempt;
* a chat agent rebuilds its round, so a permission withdrawn during the wait holds;
* a line of the replay copied back by the model is never stored as HQ's answer.

Time is fake: `clock` advances by each pause, and by nothing else unless a test says so.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures

from __future__ import annotations

import asyncio
import json
import time
import uuid
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime

import httpx
import pytest

from agent_sessions import (
    ai_providers,
    ask_orchestrator,
    ask_store,
    chat_config,
    chat_runtime,
    chat_tools,
    hq_watch,
    prompts,
    rate_wait,
    review,
    template_secrets,
    voice_calls,
)
from test_ask_draft_turns import run
from test_ask_orchestrator import (  # noqa: F401 — fixtures
    ai,
    answer,
    app,
    call,
    found,
    no_tools,
    route,
)
from test_ask_stop import begin, tool
from test_chat_agent import ENGINE as CHAT
from test_chat_agent import anyio_backend, configure, endpoint, new_chat, ok  # noqa: F401
from test_chat_tools import project  # noqa: F401
from test_voice_draft_turns import _speak, _until
from test_voice_queue import rig  # noqa: F401

#: Taken at import: conftest gives the turn watcher no verdict in every test.
REAL_JUDGE = hq_watch.judge_model

PARALLEL = (
    "litellm.RateLimitError: Rate limit exceeded for api_key: ab12. "
    "Limit type: max_parallel_requests. Current limit: 2, Remaining: 0."
)
TOKENS = "Rate limit exceeded for api_key: ab12. Limit type: tokens. Current limit: 300000"


def limited(text: str = PARALLEL, **headers) -> httpx.Response:
    return httpx.Response(429, json={"error": {"message": text, "code": "429"}}, headers=headers)


class Clock:
    """`rate_wait`'s time: each pause moves it and is recorded."""

    def __init__(self, monkeypatch):
        self.now = 1_000.0
        self.pauses: list[float] = []
        self.during = None  # called in each pause
        monkeypatch.setattr(rate_wait, "_now", lambda: self.now)
        monkeypatch.setattr(rate_wait, "_pause", self.pause)

    async def pause(self, ended, seconds):
        self.pauses.append(seconds)
        self.now += seconds
        if self.during is not None:
            self.during()
        await asyncio.sleep(0)
        return ended.is_set()


@pytest.fixture
def clock(monkeypatch) -> Clock:
    return Clock(monkeypatch)


@pytest.fixture
def steps(monkeypatch) -> list[dict]:
    """Every progress event HQ's turns published, in order."""
    seen: list[dict] = []
    real = ask_orchestrator._broadcast

    def spy(cid, ev):
        seen.append(ev)
        return real(cid, ev)

    monkeypatch.setattr(ask_orchestrator, "_broadcast", spy)
    return seen


def words(steps: list[dict]) -> list[str]:
    return [e["step"] for e in steps if e.get("type") == "progress"]


# ---- an answer, not a failure ------------------------------------------------------------------


def test_one_429_then_an_answer_answers(app, ai, clock, steps):
    script = ai(limited(), answer("Three sessions wait on you."))
    turn = app.ask(app.new(), "who waits on me?").json()["turn"]
    assert (turn["status"], turn["answer"]) == ("done", "Three sessions wait on you.")
    assert len(script.bodies) == 2 and script.bodies[0] == script.bodies[1]
    assert len(clock.pauses) == 1 and 0.75 <= clock.pauses[0] <= 1.25
    assert words(steps) == ["thinking", "busy", "thinking"]
    assert next(e for e in steps if e["step"] == "busy")["limit"] == "parallel"


@pytest.mark.parametrize("text", [PARALLEL, TOKENS, "slow down", ""])
def test_every_kind_of_rate_limit_is_waited_out(app, ai, clock, text):
    script = ai(limited(text), limited(text), limited(text), answer("here"))
    assert app.ask(app.new(), "q").json()["turn"]["answer"] == "here"
    assert len(script.bodies) == 4
    assert clock.pauses[0] < clock.pauses[1] < clock.pauses[2]  # backing off


def test_a_tool_round_is_never_repeated(app, ai, clock, monkeypatch, steps):
    ran = []

    async def stage(turn, args):
        ran.append("x")
        return {"proposed": True}, {"count": 1}

    tool(monkeypatch, "propose_thing", "proposal", stage)
    script = ai(
        limited(), call("propose_thing"), limited(), limited(TOKENS), answer("It is staged.")
    )
    turn = app.ask(app.new(), "do it").json()["turn"]
    assert (turn["status"], turn["answer"]) == ("done", "It is staged.")
    assert ran == ["x"] and len(turn["tools"]) == 1
    # Only the refused request went out again, byte for byte.
    assert script.bodies[0] == script.bodies[1]
    assert script.bodies[2] == script.bodies[3] == script.bodies[4]
    assert len(script.tool_results(4)) == 1
    # An answered request starts a fresh budget and a fresh backoff.
    assert 0.75 <= clock.pauses[0] <= 1.25 and 0.75 <= clock.pauses[1] <= 1.25
    assert [e["step"] for e in steps if e["step"] in ("busy", "tool")] == [
        "busy", "tool", "busy", "busy",
    ]  # fmt: skip


def test_an_endpoint_without_tools_waits_too(app, no_tools, found, clock):
    """The question router and the search go through the same wait."""
    no_tools(limited(), route({"search": False, "answer": "I'm HQ."}))
    turn = app.ask(app.new(), "What model are u?").json()["turn"]
    assert (turn["status"], turn["answer"]) == ("done", "I'm HQ.")
    assert found == [] and len(clock.pauses) == 1


def test_every_gate_of_the_transport_is_asked_again(app, ai, clock):
    """A secret registered while HQ waited is redacted in the request that then goes out."""
    script = ai(limited(), answer("ok"))
    clock.during = lambda: template_secrets.register_typed(["hunter2-very-secret"])
    app.ask(app.new(), "use hunter2-very-secret there")
    assert "hunter2-very-secret" in json.dumps(script.bodies[0])
    assert "hunter2-very-secret" not in json.dumps(script.bodies[1])
    assert template_secrets.REDACTED in json.dumps(script.bodies[1])


# ---- Stop and hang-up --------------------------------------------------------------------------


async def _busy(cid: str, tid: str) -> None:
    """Until the turn is in a pause."""
    await _until(
        lambda: (r := ask_orchestrator._RUNNING.get(cid)) is not None
        and r.turn.rate is not None
        and r.turn.rate._pausing is not None
    )


def test_stop_ends_the_wait_at_once(ai):
    async def scenario():
        script = ai(limited(TOKENS, **{"retry-after": "55"}))  # a real pause of most of a minute
        cid = ask_store.create()
        tid, task = await begin(cid)
        await _busy(cid, tid)
        began = time.monotonic()
        await ask_orchestrator.stop(cid, tid)
        turn = await asyncio.wait_for(task, 5)
        return turn, time.monotonic() - began, len(script.bodies)

    turn, took, sent = run(scenario())
    assert (turn["status"], turn["answer"], sent) == ("stopped", None, 1)
    assert took < 2.0  # the settle's store writes included; the pause itself ends in no time


def test_a_cancelled_pause_returns_within_a_quarter_second():
    async def scenario():
        waiter = rate_wait.Waiter(rate_wait.TYPED)
        task = asyncio.ensure_future(waiter.wait(limited(**{"retry-after": "50"})))
        while waiter._pausing is None:
            await asyncio.sleep(0)
        began = time.monotonic()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        cancelled = time.monotonic() - began
        assert waiter._pausing is None and not waiter.gave_up
        task = asyncio.ensure_future(waiter.wait(limited(**{"retry-after": "50"})))
        while waiter._pausing is None:
            await asyncio.sleep(0)
        began = time.monotonic()
        assert waiter.end() is True
        assert await task is False
        return cancelled, time.monotonic() - began

    assert max(asyncio.run(scenario())) <= 0.25


def test_a_hang_up_ends_the_wait_even_while_the_calls_cleanup_stalls(rig, ai, monkeypatch):
    async def scenario():
        script = ai(limited(TOKENS, **{"retry-after": "11"}))
        await _speak(rig, "How far is the epic?")
        cid = rig.call.cid
        await _until(lambda: rig.call.call_turn is not None)
        await _busy(cid, rig.call.call_turn[0])
        turn_task = ask_orchestrator._RUNNING[cid].task

        async def stalled(*a, **kw):
            await asyncio.Event().wait()

        monkeypatch.setattr(rig.call, "drop_draft", stalled)
        ending = asyncio.ensure_future(rig.call.end("hung_up"))
        # The cleanup holds `end` for its own budget; the wait is over long before.
        turn = await asyncio.wait_for(asyncio.shield(turn_task), voice_calls.SEND_BUDGET_S / 2)
        assert not ending.done()
        ending.cancel()
        return turn, len(script.bodies)

    turn, sent = run(scenario())
    assert (turn["status"], turn["code"], sent) == ("failed", "rate_limited", 1)
    assert turn["detail"] == (
        "the AI endpoint was busy, and the call ended while HQ waited for it. Nothing was done."
    )
    assert "Sorry" not in " ".join(rig.said_text())  # an ended call is never spoken to


def test_a_hang_up_leaves_a_turn_that_is_not_waiting_alone(rig, ai):
    async def scenario():
        script = ai(answer("fine"))
        script.started, script.gate = asyncio.Event(), asyncio.Event()
        await _speak(rig, "How far is the epic?")
        await asyncio.wait_for(script.started.wait(), 15)
        cid, tid = rig.call.cid, ask_orchestrator.running_turn(rig.call.cid)
        assert ask_orchestrator.end_wait(cid, tid) is False
        assert ask_orchestrator.end_wait(cid, str(uuid.uuid4())) is False
        task = ask_orchestrator._RUNNING[cid].task
        script.gate.set()
        return await asyncio.wait_for(asyncio.shield(task), 15)

    assert run(scenario())["status"] == "done"


def test_a_call_waits_far_shorter_and_says_so_once(rig, ai, clock):
    async def scenario():
        script = ai(limited())
        await _speak(rig, "How far is the epic?")
        await _until(lambda: any("couldn't answer" in s for s in rig.said_text()))
        return script

    script = run(scenario())
    assert sum(clock.pauses) <= rate_wait.CALL.budget_s + 0.01 < rate_wait.TYPED.budget_s / 5
    assert max(clock.pauses) <= rate_wait.CALL.cap_s * 1.25
    assert len(script.bodies) == len(clock.pauses) + 1
    said = [s for s in rig.said_text() if "couldn't answer" in s]
    # The spoken failure is whole: the call cuts a detail at 160 characters.
    assert said == [
        "Sorry, I couldn't answer that. the AI endpoint is busy: it allows only a few requests at "
        "once and stayed full. HQ waited 12 s, then gave up. Nothing was done."
    ]
    shown = [m["step"] for m in rig.to_client if isinstance(m, dict) and m.get("t") == "progress"]
    assert "busy" in shown


def test_the_busy_line_is_spoken_once_a_turn_and_is_a_fixed_line(rig):
    rig.call.work = work = {"since": 0.0, "phase": None, "phase_since": 0.0, "updates": 0}
    rig.call._track({"type": "progress", "step": "busy", "limit": "parallel"})
    assert work["aside"] == voice_calls.BUSY_LINE
    assert len(voice_calls.BUSY_LINE.split()) >= voice_calls.ASIDE_MIN_WORDS
    # Over before it was said: dropped, and free to be said if HQ waits again.
    rig.call._track({"type": "progress", "step": "thinking", "round": 0})
    assert work["aside"] is None
    rig.call._track({"type": "progress", "step": "busy", "limit": "parallel"})
    assert work["aside"] == voice_calls.BUSY_LINE
    work["aside"] = None  # said
    rig.call._track({"type": "progress", "step": "thinking", "round": 0})
    rig.call._track({"type": "progress", "step": "busy", "limit": "parallel"})
    assert work["aside"] is None


# ---- the budget --------------------------------------------------------------------------------


def test_the_budget_ends_the_wait_and_the_failure_says_what_limited_it(app, ai, clock, steps):
    script = ai(limited(TOKENS))
    turn = app.ask(app.new(), "q").json()["turn"]
    assert (turn["status"], turn["code"]) == ("failed", "rate_limited")
    assert turn["detail"] == (
        "the AI endpoint is busy: its token limit stayed used up. "
        "HQ waited 120 s, then gave up. Nothing was done."
    )
    assert abs(sum(clock.pauses) - rate_wait.TYPED.budget_s) < 0.5
    assert len(script.bodies) == len(clock.pauses) + 1 <= 16
    assert words(steps).count("busy") == len(clock.pauses)
    stored = json.dumps(ask_store.read(turn["cid"])) if "cid" in turn else turn["detail"]
    assert "ab12" not in stored and "300000" not in stored  # never the endpoint's own text


@pytest.mark.parametrize(
    ("kind", "done"),
    [("read", "HQ only looked things up."), ("proposal", "What HQ already did stands.")],
)
def test_the_failure_never_denies_what_was_done(app, ai, clock, monkeypatch, kind, done):
    async def act(turn, args):
        return {"ok": True}, {"count": 1}

    tool(monkeypatch, "propose_thing", kind, act)
    ai(call("propose_thing"), limited())
    turn = app.ask(app.new(), "q").json()["turn"]
    assert turn["status"] == "failed" and len(turn["tools"]) == 1
    assert turn["detail"].endswith(f"then gave up. {done}")
    assert "Nothing was done" not in turn["detail"]


def test_every_failure_text_fits_what_a_call_speaks():
    for limit in rate_wait.LIMITS:
        for why in ("budget", "quota", "ended"):
            for done in ("What HQ already did stands.", "HQ only looked things up."):
                w = rate_wait.Waiter(rate_wait.CALL, limit=limit, gave_up=why, waited_s=12)
                assert len(rate_wait.explain(w, done)) <= 160


def test_a_turn_that_gave_up_does_not_wait_again(app, no_tools, clock, monkeypatch):
    """The router used the budget up: the search behind it is refused at once, and the turn says
    what limited it, not "HTTP 429"."""
    from agent_sessions import pulse_chat

    async def find(*a, **kw):
        await review.complete_json([{"role": "user", "content": "find"}])

    monkeypatch.setattr(pulse_chat, "ask", find)
    script = no_tools(limited(TOKENS))
    turn = app.ask(app.new(), "which session?").json()["turn"]
    assert (turn["status"], turn["code"]) == ("failed", "rate_limited")
    assert "its token limit stayed used up" in turn["detail"]
    assert sum(clock.pauses) <= rate_wait.TYPED.budget_s + 0.5
    assert script.router_calls == len(clock.pauses) + 2  # one past the wait, and the search


def test_a_slow_refusal_counts_against_the_budget(clock):
    async def scenario():
        waiter, sent = rate_wait.Waiter(rate_wait.TYPED), 0

        @rate_wait.retried
        async def slow():
            nonlocal sent
            sent += 1
            clock.now += 25.0  # the endpoint takes 25 s to say no
            return limited()

        began = clock.now
        with rate_wait.waiting(waiter):
            r = await slow()
        assert r.status_code == 429 and waiter.gave_up == "budget"
        # From the first refusal to the last attempt going out: never past the budget.
        assert clock.now - began <= 25 + rate_wait.TYPED.budget_s + 25
        return sent

    assert asyncio.run(scenario()) <= 7


def test_an_outer_timeout_cancels_its_wait_and_the_streak_keeps_its_clock():
    async def scenario():
        waiter = rate_wait.Waiter(rate_wait.TYPED)
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(waiter.wait(limited(**{"retry-after": "40"})), 0.05)
        assert waiter._pausing is None and waiter.gave_up == "" and waiter._since is not None
        since = waiter._since
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(waiter.wait(limited(**{"retry-after": "40"})), 0.05)
        assert waiter._since == since

    asyncio.run(scenario())


def test_several_waiting_turns_stay_bounded(clock):
    """Ten turns at once against an endpoint that never frees: each makes a bounded number of
    attempts, never closer together than the floor, and they do not march in step."""

    async def one(log):
        waiter = rate_wait.Waiter(rate_wait.TYPED, on_busy=lambda limit: log.append(limit))
        mine: list[float] = []
        waiter.clock = lambda: 1_000.0 + sum(mine)

        async def pause(ended, seconds):
            mine.append(seconds)
            await asyncio.sleep(0)
            return False

        while True:
            token = rate_wait._pause
            rate_wait._pause = pause
            try:
                if not await waiter.wait(limited(**{"retry-after": "0"})):
                    return mine
            finally:
                rate_wait._pause = token

    logs: list[list[str]] = [[] for _ in range(10)]
    runs = [asyncio.run(one(log)) for log in logs]
    for log, pauses in zip(logs, runs, strict=True):
        assert 8 <= len(pauses) <= 15 and len(log) == len(pauses)
        assert min(pauses) >= rate_wait.PAUSE_MIN_S
        assert sum(pauses) <= rate_wait.TYPED.budget_s + 0.001
    assert len({round(p[0], 6) for p in runs}) > 1


def test_a_used_up_quota_is_said_and_not_waited_for(app, ai, clock):
    script = ai(limited("You exceeded your current quota. insufficient_quota"))
    turn = app.ask(app.new(), "q").json()["turn"]
    assert (turn["status"], turn["code"]) == ("failed", "rate_limited")
    assert "quota or budget is used up" in turn["detail"]
    assert turn["detail"].endswith("Nothing was done.")
    assert clock.pauses == [] and len(script.bodies) == 1


# ---- Retry-After -------------------------------------------------------------------------------


def http_date(seconds: float) -> str:
    return format_datetime(datetime.now(UTC) + timedelta(seconds=seconds), usegmt=True)


@pytest.mark.parametrize(
    ("raw", "least", "most"),
    [
        ("7", 7, 7),
        ("2.5", 2.5, 2.5),
        (" 7 ", 7, 7),
        ("86400", 60, 60),
        ("999999999999", 60, 60),
        (lambda: http_date(20), 15, 20),
        (lambda: http_date(86_400), 60, 60),
    ],
)
def test_a_sane_retry_after_is_honoured_and_an_absurd_one_is_cut(raw, least, most):
    raw = raw() if callable(raw) else raw
    assert least <= rate_wait.retry_after(limited(**{"retry-after": raw})) <= most


@pytest.mark.parametrize(
    "raw",
    ["", "0", "-5", "soon", "inf", "nan", "1e9", "0x10", "9" * 400, "7; drop", "Mon, 99 Foo",
     "Wed, 21 Oct 2015 07:28:00 GMT", "Thu, 01 Jan 1970 00:00:00 GMT"],
)  # fmt: skip
def test_a_retry_after_that_says_nothing_is_ignored(raw):
    assert rate_wait.retry_after(limited(**{"retry-after": raw})) is None


@pytest.mark.parametrize(
    ("raw", "first"), [("20", (20, 21)), ("86400", (60, 61)), ("banana", (0.75, 1.25))]
)
def test_the_turn_waits_what_the_endpoint_asked_within_bounds(app, ai, clock, raw, first):
    ai(limited(TOKENS, **{"retry-after": raw}), answer("here"))
    assert app.ask(app.new(), "q").json()["turn"]["answer"] == "here"
    assert first[0] <= clock.pauses[0] <= first[1]


def test_an_absurd_retry_after_never_passes_the_budget(app, ai, clock):
    script = ai(limited(TOKENS, **{"retry-after": "86400"}))
    assert app.ask(app.new(), "q").json()["turn"]["code"] == "rate_limited"
    assert sum(clock.pauses) <= rate_wait.TYPED.budget_s + 0.001 and len(script.bodies) == 3


# ---- what is not retried -----------------------------------------------------------------------


def test_a_timeout_is_still_never_retried(app, ai, clock, monkeypatch):
    sent = []

    async def handler(request):
        sent.append(request)
        raise httpx.ReadTimeout("no answer", request=request)

    ai()
    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))
    turn = app.ask(app.new(), "q").json()["turn"]
    assert (turn["status"], turn["code"]) == ("failed", "timeout")
    assert len(sent) == 1 and clock.pauses == []


def test_a_timeout_after_a_wait_is_a_timeout(app, ai, clock, monkeypatch):
    sent = []

    async def handler(request):
        sent.append(request)
        if len(sent) == 1:
            return limited()
        raise httpx.ReadTimeout("no answer", request=request)

    ai()
    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))
    turn = app.ask(app.new(), "q").json()["turn"]
    assert (turn["status"], turn["code"]) == ("failed", "timeout") and len(sent) == 2


@pytest.mark.parametrize("status", [401, 403, 500, 502, 503, 529])
def test_no_other_refusal_is_retried(app, ai, clock, status):
    script = ai(httpx.Response(status, text="no"))
    turn = app.ask(app.new(), "q").json()["turn"]
    assert turn["status"] == "failed" and f"HTTP {status}" in turn["detail"]
    assert len(script.bodies) == 1 and clock.pauses == []


# ---- who does not wait -------------------------------------------------------------------------


def _ask_model() -> dict:
    cfg = review._require_config()
    return cfg, {"model": cfg["model"], "messages": [{"role": "user", "content": "hi"}]}


def test_background_work_does_not_wait_even_when_a_turn_started_it(ai, clock):
    script = ai(limited())

    @ai_providers.independent_model_work
    async def background():
        return await review.post_chat_response(*_ask_model())

    async def scenario():
        with rate_wait.waiting(rate_wait.Waiter(rate_wait.TYPED)):
            assert (await background()).status_code == 429
            # HQ's watcher never waits for a slot its own turn may need.
            assert await REAL_JUDGE("{}") is None
            # A caller whose contract is one request gets one.
            r = await review.post_chat_response(*_ask_model(), retry_without_thinking=False)
            assert r.status_code == 429
        with pytest.raises(review.ReviewError, match="HTTP 429"):
            await review.complete_json([{"role": "user", "content": "hi"}])

    asyncio.run(scenario())
    assert clock.pauses == [] and len(script.bodies) == 4


def test_a_tool_with_an_effect_does_not_wait_inside_it(app, ai, clock, monkeypatch):
    """Stop lets an effect finish, so a wait inside one would hold the Stop with it."""
    seen = []

    async def act(turn, args):
        seen.append(rate_wait._WAITER.get())
        return {"proposed": True}, {"count": 1}

    async def look(turn, args):
        seen.append(rate_wait._WAITER.get())
        return {"ok": True}, {"count": 1}

    tool(monkeypatch, "propose_thing", "proposal", act)
    tool(monkeypatch, "look", "read", look)
    ai(call("propose_thing"), call("look", cid="c2"), answer("done"))
    assert app.ask(app.new(), "q").json()["turn"]["status"] == "done"
    assert seen[0] is None and isinstance(seen[1], rate_wait.Waiter)


def test_a_typed_question_and_a_call_have_their_own_budgets(ai):
    def waiter(via):
        turn = ask_orchestrator._Turn("ask_x", "t", "q", set(), progress=lambda ev: None, via=via)
        return ask_orchestrator._rate_waiter(turn).policy

    assert waiter(None) is waiter("card") is rate_wait.TYPED and waiter("call") is rate_wait.CALL


@pytest.mark.parametrize(
    ("text", "limit"),
    [
        (PARALLEL, "parallel"),
        (TOKENS, "tokens"),
        ("Rate limit reached for tokens per min (TPM)", "tokens"),
        ("Limit type: requests. Current limit: 60", "requests"),
        ("Rate limit reached for requests per min (RPM)", "requests"),
        ("Too many concurrent requests", "parallel"),
        ("You exceeded your current quota, insufficient_quota", "quota"),
        ("Budget has been exceeded! Current cost: 10", "quota"),
        ("slow down", "rate"),
        ("", "rate"),
    ],
)
def test_the_limit_is_read_as_one_closed_word(text, limit):
    assert rate_wait.limit_of(limited(text)) == limit and limit in rate_wait.LIMITS


# ---- a copied replay line ----------------------------------------------------------------------

NOTE = ask_orchestrator.FAILED_TURN_NOTE


@pytest.mark.parametrize("copied", [NOTE, f"  {NOTE}\n", f"**{NOTE}**"])
def test_a_copied_failure_note_is_asked_again_and_never_stored(app, ai, copied):
    script = ai(httpx.Response(500, text="boom"), answer(copied), answer("Three sessions."))
    cid = app.new()
    assert app.ask(cid, "who waits?").json()["turn"]["status"] == "failed"
    turn = app.ask(cid, "try again").json()["turn"]
    assert (turn["status"], turn["answer"]) == ("done", "Three sessions.")
    assert script.bodies[-1]["messages"][-1]["content"] == prompts.for_model(
        ask_orchestrator.COPIED_NOTE
    )
    assert NOTE not in json.dumps(ask_store.read(cid))


def test_a_note_copied_twice_fails_honestly(app, ai):
    script = ai(answer(prompts.for_model(ask_orchestrator.STOPPED_TURN_NOTE)))
    turn = app.ask(app.new(), "go on").json()["turn"]
    assert (turn["status"], turn["code"], turn["answer"]) == ("failed", "copied_note", None)
    assert len(script.bodies) == 2


def test_an_answer_that_quotes_a_note_is_an_answer(app, ai):
    said = f"The line {NOTE} means an earlier request failed."
    ai(answer(said))
    assert app.ask(app.new(), "what is that line?").json()["turn"]["answer"] == said


def test_a_note_copied_by_the_router_searches(app, no_tools, found):
    no_tools(route({"search": False, "answer": NOTE}))
    turn = app.ask(app.new(), "try again").json()["turn"]
    assert turn["status"] == "done" and len(found) == 1 and NOTE not in (turn["answer"] or "")


@pytest.mark.parametrize("note", [NOTE, prompts.for_model(ask_orchestrator.STOPPED_TURN_NOTE)])
@pytest.mark.parametrize("path", ["search", "manual", "memory"])
def test_a_note_copied_by_any_final_answer_fails_and_is_never_stored(
    app, no_tools, monkeypatch, tmp_path, path, note
):
    """An endpoint without tools: the search's, the manual's and the memory's answers are read from
    the same replay (Hermes 9355). Quoting the line inside real words stays an answer."""
    from agent_sessions import ask_memory, docs_index, pulse_chat

    said: list[str] = []
    if path == "search":

        async def find(*a, **kw):
            return {"answer": said[-1], "matches": [], "mission_matches": []}

        monkeypatch.setattr(pulse_chat, "ask", find)
        verdict, reply = {"search": True}, lambda text: answer("unused")
    elif path == "manual":
        page = tmp_path / "rel" / "docs/site/guide/hq.md"
        page.parent.mkdir(parents=True)
        page.write_text("# HQ\n\n## Pairing\n\nScan the pairing code.\n")
        monkeypatch.setattr(docs_index, "_ROOT", tmp_path / "rel")
        monkeypatch.setattr(docs_index, "_INDEX", None)
        cite = docs_index.search("pairing")[0]["id"]
        verdict = {"manual": {"query": "pairing"}}

        def reply(text):
            return answer(json.dumps({"covered": True, "answer": text, "cites": [cite]}))

    else:

        async def recalled(turn, args):
            return {"notes": []}, {}

        monkeypatch.setattr(ask_memory, "search", recalled)
        verdict = {"memory": {"action": "recall", "query": "pairing"}}

        def reply(text):
            return answer(json.dumps({"answer": text}))

    for text, status in ((note, "failed"), (f"That line, {note}, is a record.", "done")):
        said.append(text)
        no_tools(route(verdict), reply(text))
        cid = app.new()
        turn = app.ask(cid, "how do I pair?").json()["turn"]
        assert turn["status"] == status, turn
        stored = [r.get("text") for r in ask_store.read(cid) if r["type"] == "assistant"]
        if status == "failed":
            assert turn["code"] == "copied_note" and stored == []
        else:
            assert len(stored) == 1 and stored[0].startswith(text)


# ---- chat agents -------------------------------------------------------------------------------


async def _chat(sid: str, text: str = "hello") -> dict:
    await chat_runtime.send(CHAT, sid, str(uuid.uuid4()), text)
    task = chat_runtime.running_task(CHAT, sid)
    if task is not None:
        await task
    return (await chat_runtime.get_session(CHAT, sid))["turns"][-1]


@pytest.mark.anyio
async def test_a_chat_agent_waits_and_answers(endpoint, tmp_path, clock):
    configure()
    endpoint.replies = [limited(), limited(TOKENS), ok("hello")]
    turn = await _chat(await new_chat(tmp_path))
    assert (turn["status"], turn["reply"]) == ("done", "hello")
    assert len(endpoint.requests) == 3 and len(clock.pauses) == 2  # one owner: never stacked


@pytest.mark.anyio
async def test_a_chat_agents_budget_names_the_limit(endpoint, tmp_path, clock):
    configure()
    endpoint.replies = [lambda _r: limited(TOKENS)] * 50
    turn = await _chat(await new_chat(tmp_path))
    assert turn["status"] == "failed" and turn["reason"] == (
        "the AI endpoint is busy: its token limit stayed used up. "
        "BattleLab waited 120 s, then gave up. Nothing was done."
    )
    assert abs(sum(clock.pauses) - rate_wait.TYPED.budget_s) < 0.5


@pytest.mark.anyio
async def test_tools_revoked_during_a_chat_agents_wait_stay_revoked(
    endpoint, project, clock, monkeypatch
):
    """What was read before the wait does not leave after its permission was withdrawn in it."""
    configure(tools="read")
    reads = []
    real = chat_tools.run
    monkeypatch.setattr(chat_tools, "run", lambda *a, **kw: (reads.append(a[1]), real(*a, **kw))[1])
    body = {
        "choices": [{"message": call("read_file", {"path": "README.md"}), "finish_reason": "stop"}]
    }
    endpoint.replies = [httpx.Response(200, json=body), limited(), ok("done")]
    clock.during = lambda: chat_config.set_config(CHAT, {"tools": "none"})
    turn = await _chat(await new_chat(project))
    assert turn["status"] == "done" and reads == ["read_file"]
    refused, sent = endpoint.bodies()[1:]
    assert "hello" in refused["messages"][-1]["content"] and "tools" in refused
    assert "hello" not in json.dumps(sent["messages"][-1]) and "tools" not in sent


@pytest.mark.anyio
async def test_a_chat_agents_last_round_waits_too(endpoint, project, clock):
    """The round that is told to answer is made again like any other, with its tool choice."""
    configure(tools="read")
    rounds = chat_runtime.MAX_TOOL_ROUNDS
    endpoint.replies = [
        httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": call("list_files", {"path": "."}, cid=f"r{n}"),
                        "finish_reason": "stop",
                    }
                ]
            },
        )
        for n in range(rounds)
    ] + [limited(), ok("done")]
    turn = await _chat(await new_chat(project))
    assert (turn["status"], turn["reply"], len(turn["tools"])) == ("done", "done", rounds)
    refused, sent = endpoint.bodies()[rounds:]
    assert refused == sent and sent["tool_choice"] == "none"


@pytest.mark.anyio
async def test_a_chat_agent_that_read_first_does_not_say_nothing_was_done(endpoint, project, clock):
    configure(tools="read")
    body = {"choices": [{"message": call("list_files", {"path": "."}), "finish_reason": "stop"}]}
    endpoint.replies = [httpx.Response(200, json=body)] + [lambda _r: limited()] * 50
    turn = await _chat(await new_chat(project))
    assert turn["reason"].endswith("then gave up. What was already done stands.")


@pytest.mark.anyio
async def test_archiving_ends_a_chat_agents_wait(endpoint, tmp_path):
    configure()
    endpoint.replies = [limited(**{"retry-after": "50"})]
    sid = await new_chat(tmp_path)
    await chat_runtime.send(CHAT, sid, str(uuid.uuid4()), "hello")
    task = chat_runtime.running_task(CHAT, sid)
    async with asyncio.timeout(10):
        while not endpoint.requests:
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.05)
        chat_runtime.cancel_for_archive(f"{CHAT}:{sid}")
        await asyncio.wait({task})
    turn = (await chat_runtime.get_session(CHAT, sid))["turns"][-1]
    assert turn["status"] == "failed" and turn["reason"] == chat_runtime.ARCHIVED_REASON
    assert len(endpoint.requests) == 1
