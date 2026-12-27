"""HQ's second model: asked when HQ's own does not answer in time; the first good answer wins."""

import asyncio
import time
from types import SimpleNamespace

import httpx
import pytest

from agent_sessions import ask_orchestrator, hq_safeguards, prefs, review
from test_ask_operations import ai, app, live  # noqa: F401 — fixtures used by name

CFG = {"model": "own"}
WHOLE = {"finish_reason": "stop", "message": {"content": "Here."}}
UNUSABLE = {
    "no choices": {},
    "cut off": {"finish_reason": "length", "message": {"content": "Here is the fir"}},
    "blank": {"finish_reason": "stop", "message": {"content": " "}},
    "broken call": {"message": {"content": None, "tool_calls": [{"function": 3}]}},
    "call as text": {"message": {"content": "<tool_call>look</tool_call>"}},
}


class Server:
    """What each model does: seconds to answer, then a status or an exception."""

    def __init__(self, **models):
        self.models, self.asked, self.cancelled = models, [], []

    async def __call__(self, cfg, body, **_):
        name = review.answering_model(cfg)
        self.asked.append(name)
        seconds, what = self.models[name]
        try:
            await asyncio.sleep(seconds)
        except asyncio.CancelledError:
            self.cancelled.append(name)
            raise
        if isinstance(what, Exception):
            raise what
        review._CAPTURE.get().append({"model": name, "tokens": 1, "estimated": False})
        if isinstance(what, dict):  # one choice, as the endpoint would send it
            return httpx.Response(200, json={"from": name, "choices": [what] if what else []})
        return httpx.Response(what, json={"from": name, "choices": [WHOLE]})


@pytest.fixture
def ask(monkeypatch):
    monkeypatch.setattr(ask_orchestrator, "SECOND_MODEL_AFTER_S", 0.05)
    turn = SimpleNamespace(via=None, second_first=False, steps=[], progress=None, put_through=None)
    turn.progress = lambda ev: turn.steps.append(ev["limit"])

    def run(server, second="two"):
        prefs.set_hq_models({"second": {"model": second}})
        monkeypatch.setattr(review, "post_chat_response", server)
        captured = []

        async def go():
            r = await ask_orchestrator._ask_model(turn, CFG, {"model": "own"}, captured)
            return r.status_code, r.json()["from"]

        return asyncio.run(go()), [c["model"] for c in captured]

    run.turn = turn
    return run


def test_a_quick_answer_never_asks_the_second_model(ask):
    server = Server(own=(0, 200), two=(0, 200))
    assert ask(server) == ((200, "own"), ["own"])
    assert server.asked == ["own"] and ask.turn.steps == []


def test_a_stuck_model_is_overtaken_and_the_second_goes_first_next(ask):
    server = Server(own=(30, 200), two=(0.01, 200))
    began = time.monotonic()
    assert ask(server) == ((200, "two"), ["two"])
    assert time.monotonic() - began < 5
    assert server.cancelled == ["own"] and ask.turn.steps == ["second"]
    server.asked.clear()
    assert ask(server) == ((200, "two"), ["two"])
    assert server.asked == ["two"]


@pytest.mark.parametrize("what", [429, 503, review.TransportTimeout("too slow")])
def test_a_failed_model_is_replaced_at_once(ask, what):
    assert ask(Server(own=(0, what), two=(0, 200))) == ((200, "two"), ["two"])


@pytest.mark.parametrize("second", [400, 429, 500, review.ReviewError("down")])
def test_the_second_models_failure_is_never_the_rounds(ask, second):
    assert ask(Server(own=(0.15, 200), two=(0, second))) == ((200, "own"), ["own"])


def test_when_both_fail_the_own_models_failure_is_the_rounds(ask):
    assert ask(Server(own=(0, 503), two=(0, 500)))[0] == (503, "own")
    with pytest.raises(review.TransportTimeout):
        ask(Server(own=(0, review.TransportTimeout("too slow")), two=(0, 500)))


def test_a_refusal_the_round_handles_itself_is_not_failed_over(ask):
    server = Server(own=(0, 400), two=(0, 200))
    assert ask(server)[0] == (400, "own") and server.asked == ["own"]


@pytest.mark.parametrize("second", ["", "own"])
def test_without_a_second_model_hq_says_it_waits(ask, second):
    server = Server(own=(0.15, 200))
    assert ask(server, second) == ((200, "own"), ["own"])
    assert server.asked == ["own"] and ask.turn.steps == ["slow"]


def test_stop_cancels_both_requests(ask, monkeypatch):
    server = Server(own=(30, 200), two=(30, 200))
    prefs.set_hq_models({"second": {"model": "two"}})
    monkeypatch.setattr(review, "post_chat_response", server)

    async def go():
        task = asyncio.create_task(ask_orchestrator._ask_model(ask.turn, CFG, {"model": "own"}, []))
        while len(server.asked) < 2:
            await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(go())
    assert sorted(server.cancelled) == ["own", "two"]


@pytest.mark.parametrize("bad", UNUSABLE.values(), ids=UNUSABLE)
def test_an_unusable_backup_never_beats_a_good_answer_still_coming(ask, bad):
    server = Server(own=(0.3, 200), two=(0, bad))
    assert ask(server) == ((200, "own"), ["own"])
    assert server.asked == ["own", "two"] and server.cancelled == []
    assert ask.turn.second_first is False


@pytest.mark.parametrize("bad", UNUSABLE.values(), ids=UNUSABLE)
def test_an_unusable_own_answer_is_replaced_and_kept_only_when_nothing_is_better(ask, bad):
    assert ask(Server(own=(0, bad), two=(0, 200))) == ((200, "two"), ["two"])
    ask.turn.second_first = False
    assert ask(Server(own=(0, bad), two=(0, 500))) == ((200, "own"), ["own"])


def test_a_backup_that_asks_for_a_tool_is_a_good_answer(ask):
    call = {"id": "c", "type": "function", "function": {"name": "look", "arguments": "{}"}}
    good = {"finish_reason": "tool_calls", "message": {"content": None, "tool_calls": [call]}}
    assert ask(Server(own=(30, 200), two=(0, good))) == ((200, "two"), ["two"])


# ---- the daily limit on HQ's own model calls ----------------------------------------------------


@pytest.fixture
def own_work(live, monkeypatch):  # noqa: F811
    """One whole turn HQ started itself (only the via decides what is counted)."""
    monkeypatch.setattr(ask_orchestrator, "SECOND_MODEL_AFTER_S", 0.05)

    def run(server, cap, vias=frozenset()):
        monkeypatch.setattr(hq_safeguards, "COMMANDER_VIAS", vias)
        rev = hq_safeguards.view()["revision"]
        hq_safeguards.update({"revision": rev, "limits": {"model_calls_day": cap}})
        prefs.set_hq_models({"second": {"model": "two"}})
        monkeypatch.setattr(review, "post_chat_response", server)
        cid = live.new()
        live.ask(cid, "hi")
        return live.get(cid)["turns"][-1], hq_safeguards.usage()["model_calls_day"]

    return run


def _own(server):
    """The configured model under whatever name the fixture gave it."""
    server.models = type("Models", (dict,), {"__missing__": lambda s, _k: s["own"]})(server.models)
    return server


def test_both_requests_of_an_own_turn_count_toward_the_day(own_work, ai):  # noqa: F811
    server = _own(Server(own=(0, 503), two=(0, 200)))
    turn, counted = own_work(server, cap=2)
    assert turn["status"] == "done" and len(server.asked) == 2 and counted == 2


@pytest.mark.parametrize("own", [(0, 503), (0.3, 200)], ids=["failed", "slow"])
def test_at_the_limit_an_own_turn_never_asks_the_second_model(own_work, ai, own):  # noqa: F811
    server = _own(Server(own=own, two=(0, 200)))
    turn, counted = own_work(server, cap=1)
    assert "two" not in server.asked and len(server.asked) == 1 and counted == 1
    assert turn["status"] == ("failed" if own[1] == 503 else "done")
    assert hq_safeguards.paused() is None  # it only did without the second model


def test_the_commanders_turn_gets_its_second_model_past_the_limit(own_work, ai):  # noqa: F811
    server = _own(Server(own=(0, 503), two=(0, 200)))
    turn, counted = own_work(server, cap=1, vias=hq_safeguards.COMMANDER_VIAS)
    assert turn["status"] == "done" and server.asked[-1] == "two" and counted == 0


def test_second_first_counts_the_return_to_hqs_own_model(ask, monkeypatch):
    monkeypatch.setattr(hq_safeguards, "COMMANDER_VIAS", frozenset())
    rev = hq_safeguards.view()["revision"]
    hq_safeguards.update({"revision": rev, "limits": {"model_calls_day": 1}})
    ask.turn.second_first = True
    server = Server(own=(0, 200), two=(0, 500))
    assert ask(server) == ((200, "own"), ["own"])
    assert hq_safeguards.usage()["model_calls_day"] == 1
    server.asked.clear()
    ask.turn.second_first = True
    with pytest.raises(review.ReviewError, match="HQ made 1 model calls"):
        ask(server)
    assert server.asked == ["two"] and hq_safeguards.paused() is not None
