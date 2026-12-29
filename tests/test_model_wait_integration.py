"""HQ rate-limit measurements cover real transport attempts and only scheduled work (#2483)."""

from __future__ import annotations

import ast
import asyncio
import contextlib
import json
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from agent_sessions import (
    ai_review_loop,
    aitasks,
    autosort,
    autosort_loop,
    hq_watch,
    metadata,
    model_waits,
    perfstats,
    prefs,
    rate_wait,
    review,
)

# conftest replaces the watcher during ordinary tests.
JUDGE = hq_watch.judge_model
SUMMARISE = hq_watch.summarise
SID = "claude:11111111-1111-1111-1111-111111111111"
QUESTION = {"model": "fixture", "messages": [{"role": "user", "content": "question"}]}
WAIT = "hq_rate_wait_ms"
OVERLAP = "hq_rate_wait_overlap_pct"
CALLS = "hq_rate_wait_background_calls"


@pytest.fixture
def endpoint(tmp_home, monkeypatch):
    monkeypatch.setattr(perfstats, "_samples", {})
    monkeypatch.setattr(review, "_thinking_refused", set())
    prefs.set_ai_review(
        {
            "enabled": True,
            "base_url": "http://127.0.0.1:9411/v1",
            "model": "fixture",
            "api_key": "test-key",
        }
    )
    prefs.set_session_review({"title_once": False})
    return prefs.get_ai_review()


def _answer(obj):
    return httpx.Response(
        200, json={"choices": [{"message": {"content": json.dumps(obj)}, "finish_reason": "stop"}]}
    )


def _assert_episode(count):
    snap = perfstats.snapshot()
    assert snap[WAIT]["count"] == snap[CALLS]["count"] == snap[OVERLAP]["count"] == 1
    assert snap[WAIT]["p95"] >= 0
    assert snap[CALLS]["mean"] == count
    assert snap[OVERLAP]["mean"] == (100 if count else 0)


def test_one_wait_across_refusals_sees_the_inflight_review_and_its_recap(
    endpoint, fake_jsonl, monkeypatch
):
    """Use a real sweep and manual review through the same independent run_review helper."""
    calls = []
    pauses = []

    async def scenario():
        started, allow = asyncio.Event(), asyncio.Event()

        async def handler(request):
            messages = json.loads(request.content)["messages"]
            if messages == QUESTION["messages"]:
                calls.append("question")
                return httpx.Response(429) if calls.count("question") < 3 else _answer({})
            if "returning to a coding-agent session" in messages[0]["content"]:
                calls.append("recap")
                return _answer({"recap": "Reviewed."})
            calls.append("tail")
            started.set()
            await allow.wait()
            return _answer({"summary": "Editing", "title": "Fix", "intervention_required": False})

        monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))
        monkeypatch.setattr(ai_review_loop, "_LAST_ATTEMPT", {})
        monkeypatch.setattr(
            ai_review_loop, "_rank", lambda keys: ([(SID, metadata.SessionMeta())], {SID}, {}, {})
        )
        registry = SimpleNamespace(snapshot=lambda: [{"id": SID}])
        sweep = asyncio.create_task(ai_review_loop.sweep(registry))

        async def pause(ended, seconds):
            pauses.append(seconds)
            if len(pauses) == 1:
                allow.set()
                assert await sweep == ([SID], 0)
            else:
                await review.run_review(SID)  # manual review never counts as background
            return False

        monkeypatch.setattr(rate_wait, "_pause", pause)
        try:
            await asyncio.wait_for(started.wait(), 5)
            with rate_wait.waiting(rate_wait.Waiter(rate_wait.TYPED)):
                response = await review.post_chat_response(endpoint, QUESTION)
                assert response.status_code == 200
        finally:
            allow.set()
            await sweep

    asyncio.run(scenario())
    assert len(pauses) == 2
    assert calls == ["tail", "question", "recap", "question", "tail", "question"]
    _assert_episode(2)


def test_all_optional_field_attempts_count_and_the_same_manual_helper_does_not(
    endpoint, monkeypatch
):
    calls = []

    def handler(request):
        calls.append(json.loads(request.content))
        return httpx.Response(400) if len(calls) <= 2 else _answer({"ok": True})

    async def classify():
        return await review.complete_json(QUESTION["messages"])

    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))
    monkeypatch.setattr(autosort, "run_sort", classify)
    monkeypatch.setattr(autosort_loop, "_ready", lambda cfg: True)

    async def scenario():
        with model_waits.episode(endpoint):
            assert await autosort_loop.sweep() == {"ok": True}
            assert await autosort.run_sort() == {"ok": True}

    asyncio.run(scenario())
    assert len(calls) == 4
    assert "response_format" in calls[1] and "response_format" not in calls[2]
    _assert_episode(3)


def test_refused_admission_does_not_count_an_attempt(endpoint, monkeypatch):
    @contextlib.asynccontextmanager
    async def refuse():
        raise PermissionError("admission withdrawn")
        yield

    @aitasks.background
    async def request():
        await review.post_chat_response(endpoint, QUESTION, admission=refuse)

    def unexpected(request):
        pytest.fail("an unadmitted request reached the transport")

    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(unexpected))
    with model_waits.episode(endpoint), pytest.raises(PermissionError):
        asyncio.run(request())
    _assert_episode(0)


def test_the_turn_watcher_counts_but_inline_hq_notes_do_not(endpoint, monkeypatch):
    calls = []

    def handler(request):
        calls.append(request)
        return _answer({"notes": []})

    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))
    with model_waits.episode(endpoint):
        asyncio.run(JUDGE("digest"))
        asyncio.run(SUMMARISE("question", [], [{"result": "result"}]))
    assert len(calls) == 2
    _assert_episode(1)


def test_quota_one_shot_and_chat_waiter_never_open_hq_episodes(endpoint, monkeypatch):
    async def pause(ended, seconds):
        return False

    monkeypatch.setattr(rate_wait, "_pause", pause)
    quota = httpx.MockTransport(lambda r: httpx.Response(429, text="insufficient_quota"))
    limited = httpx.MockTransport(lambda r: httpx.Response(429))

    async def scenario():
        monkeypatch.setattr(review, "_TRANSPORT", quota)
        with rate_wait.waiting(rate_wait.Waiter(rate_wait.TYPED)):
            assert (await review.post_chat_response(endpoint, QUESTION)).status_code == 429
        monkeypatch.setattr(review, "_TRANSPORT", limited)
        with rate_wait.waiting(rate_wait.Waiter(rate_wait.TYPED)):
            r = await review.post_chat_response(endpoint, QUESTION, retry_without_thinking=False)
            assert r.status_code == 429
        # The chat agent owns its own direct waiter, outside HQ's scope.
        assert await rate_wait.Waiter(rate_wait.TYPED).wait(r)

    asyncio.run(scenario())
    assert WAIT not in perfstats.snapshot()


@pytest.mark.parametrize("outcome", ["cancel", "hangup", "error"])
def test_a_stopped_or_failed_wait_closes_exactly_once(endpoint, monkeypatch, outcome):
    calls = []

    async def handler(request):
        calls.append(request)
        if len(calls) == 1:
            return httpx.Response(429)
        raise httpx.ReadTimeout("timeout")

    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))

    async def scenario():
        begun = asyncio.Event()
        waiter = rate_wait.Waiter(rate_wait.CALL, on_busy=lambda limit: begun.set())

        async def pause(ended, seconds):
            if outcome == "error":
                return False
            await ended.wait()
            return True

        monkeypatch.setattr(rate_wait, "_pause", pause)
        with rate_wait.waiting(waiter):
            task = asyncio.create_task(review.post_chat_response(endpoint, QUESTION))
            await asyncio.wait_for(begun.wait(), 5)
            if outcome == "cancel":
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            elif outcome == "hangup":
                assert waiter.end() and (await task).status_code == 429
            else:
                with pytest.raises(review.TransportTimeout):
                    await task

    asyncio.run(scenario())
    assert len(calls) == (2 if outcome == "error" else 1)
    _assert_episode(0)


def test_a_second_refused_request_starts_a_fresh_episode_in_the_same_turn(endpoint, monkeypatch):
    replies = iter([429, 200, 429, 200])

    async def pause(ended, seconds):
        return False

    async def scenario():
        monkeypatch.setattr(rate_wait, "_pause", pause)
        transport = httpx.MockTransport(lambda r: httpx.Response(next(replies)))
        monkeypatch.setattr(review, "_TRANSPORT", transport)
        with rate_wait.waiting(rate_wait.Waiter(rate_wait.TYPED)):
            for _ in range(2):
                response = await review.post_chat_response(endpoint, QUESTION)
                assert response.status_code == 200

    asyncio.run(scenario())
    snap = perfstats.snapshot()
    assert snap[WAIT]["count"] == snap[OVERLAP]["count"] == snap[CALLS]["count"] == 2
    assert snap[OVERLAP]["mean"] == 0


def test_background_marks_are_explicit_and_inventory_stays_narrow():
    """Only automatic entry points, never a shared model helper or a whole HQ turn."""
    root = Path(review.__file__).parent
    found = set()
    for path in root.rglob("*.py"):
        text = path.read_text()
        if "aitasks.background" not in text:
            continue
        tree = ast.parse(text)
        for node in ast.walk(tree):
            if isinstance(node, ast.AsyncFunctionDef) and any(
                ast.unparse(d) == "aitasks.background" for d in node.decorator_list
            ):
                found.add((path.stem, node.name))
    assert found == {
        ("ai_review_loop", "sweep"),
        ("autosort_loop", "sweep"),
        ("clusters_loop", "sweep"),
        ("hq_dispatch", "pass_once"),
        ("hq_watch", "judge_model"),
        ("memory_capture", "step"),
        ("mission_debrief", "_generate_automatically"),
        ("mission_objectives", "propose_for_new_mission"),
        ("mission_supervisor_loop", "run_due_early"),
        ("mission_supervisor_loop", "run_woken"),
        ("mission_supervisor_loop", "sweep"),
        ("orchestrator_loop", "sweep"),
        ("work_recap", "generate"),
    }
