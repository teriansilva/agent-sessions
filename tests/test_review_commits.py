"""Review inputs and commits keep their ownership through waits and cancellation (#2684)."""

from __future__ import annotations

import asyncio
import json
import threading
import time

import httpx
import pytest

import test_ai_review
import test_title_once as titles
from agent_sessions import ai_review_loop, metadata, prefs, review, webterm

SID = titles.SID


async def _cancel_twice(task):
    # A second shutdown cancellation during the join must not detach the worker either.
    for _ in range(2):
        task.cancel()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert not task.done()


@pytest.mark.parametrize("stage", ["summary", "recap", "title", "failure"])
def test_cancellation_joins_a_write_already_inside_the_inode_lock(fake_jsonl, monkeypatch, stage):
    titles._endpoint(enabled=True)
    calls = []
    transport = titles._transport(calls, statuses=[503] if stage == "failure" else [])
    monkeypatch.setattr(review, "_TRANSPORT", transport)
    metadata.patch(SID, title="Operator title", ai_summary="Previous")
    rewrite = metadata._rewrite_in_place

    async def scenario():
        loop = asyncio.get_running_loop()
        owner = threading.current_thread()
        entered = asyncio.Event()
        release = threading.Event()
        settled = threading.Event()
        writers = []

        def hold(fh, rows):
            if stage == "recap" and not rows[SID].get("ai_recap"):
                return rewrite(fh, rows)
            writers.append(threading.current_thread())
            loop.call_soon_threadsafe(entered.set)
            if writers[-1] is not owner:
                assert release.wait(5)
            rewrite(fh, rows)
            settled.set()

        monkeypatch.setattr(metadata, "_rewrite_in_place", hold)
        operation = review.review_title if stage == "title" else review.run_review
        task = asyncio.create_task(operation(SID, {}))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            assert owner not in writers
            await _cancel_twice(task)
        finally:
            release.set()
            (result,) = await asyncio.gather(task, return_exceptions=True)
        assert isinstance(result, asyncio.CancelledError)
        assert settled.is_set()

    asyncio.run(scenario())
    row = metadata.get(SID)
    assert row.title == "Operator title"
    assert len(calls) == (2 if stage == "recap" else 1)
    if stage == "failure":
        assert row.review_failed_at and row.ai_summary == "Previous"
    elif stage == "title":
        assert row.initial_title == "Fix the tests" and row.ai_summary == "Previous"
    else:
        assert row.ai_summary == "Editing tests"
        assert bool(row.ai_recap) is (stage == "recap")


@pytest.mark.parametrize("stage", ["summary", "recap", "title", "failure"])
def test_a_cancelled_writer_behind_the_inode_lock_preserves_a_newer_result(
    fake_jsonl, monkeypatch, stage
):
    """The write waits on another file description of the same inode."""
    titles._endpoint(enabled=True)
    metadata.patch(SID, ai_summary="Previous")
    patch = metadata.patch

    async def scenario():
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        settled = threading.Event()
        writers = []
        in_flight, release = asyncio.Event(), asyncio.Event()
        calls = []
        transport = titles._transport(calls)

        async def endpoint(request):
            if stage != "recap" or calls:
                in_flight.set()
                await release.wait()
            if stage == "failure":
                return httpx.Response(503)
            return await transport.handle_async_request(request)

        def observe(key, **fields):
            if stage == "recap" and "ai_recap" not in fields:
                return patch(key, **fields)
            writers.append(threading.current_thread())
            loop.call_soon_threadsafe(entered.set)
            result = patch(key, **fields)
            settled.set()
            return result

        monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(endpoint))
        monkeypatch.setattr(metadata, "patch", observe)
        operation = review.review_title if stage == "title" else review.run_review
        task = asyncio.create_task(operation(SID, {}))
        try:
            await asyncio.wait_for(in_flight.wait(), 5)
            with metadata._exclusive(metadata._default_path()):
                release.set()
                await asyncio.wait_for(entered.wait(), 5)
                assert threading.current_thread() not in writers
                await _cancel_twice(task)
                # Re-enter on this thread while the cancelled writer is still pending.
                patch(
                    SID,
                    title="Operator edit",
                    ai_summary="New result",
                    reviewed_at=time.time(),
                    review_fingerprint="newer",
                    ai_recap="New recap",
                    recap_fingerprint="recent",
                    initial_title="First title",
                )
                assert not settled.is_set()
        finally:
            release.set()
            (result,) = await asyncio.gather(task, return_exceptions=True)
        assert isinstance(result, asyncio.CancelledError)
        assert settled.is_set()

    asyncio.run(scenario())
    row = metadata.get(SID)
    assert row.title == "Operator edit" and row.initial_title == "First title"
    assert row.ai_summary == "New result" and row.review_fingerprint == "newer"
    assert row.ai_recap == "New recap" and row.recap_fingerprint == "recent"
    assert row.review_failed_at is None and row.recap_failed_at is None


@pytest.mark.parametrize("change", ["input", "manual", "exclude", "config"])
def test_a_recap_retry_rechecks_what_is_still_owed_after_spacing(fake_jsonl, monkeypatch, change):
    """The second session owes only a recap until the first session's spacing wait."""
    titles._endpoint(enabled=True)
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", titles._transport(calls))
    monkeypatch.setattr(ai_review_loop, "_LAST_ATTEMPT", {})
    second = "claude:22222222-2222-2222-2222-222222222222"
    cfg = prefs.get_ai_review()
    tail = review.gather_review_input(second, cfg["max_input_chars"], {})[1]
    recap = review.gather_recap_input(second, review.recap_input_chars(cfg), {})[1]
    meta = metadata.patch(second, ai_summary="Current", review_fingerprint=tail)
    sleep = asyncio.sleep
    waits = []

    async def change_while_waiting(delay):
        if delay == ai_review_loop.CALL_SPACING_S:
            waits.append(delay)
            if change == "input":
                webterm._buffer_append(second, b"new live evidence\r\n")
                metadata.patch(second, draft={"text": "still composing"})
            elif change == "manual":
                metadata.patch(second, ai_recap="Refreshed manually", recap_fingerprint=recap)
            elif change == "config":
                prefs.set_ai_review({"enabled": False})
            else:
                metadata.patch(second, review_excluded=True)
        await sleep(0)

    monkeypatch.setattr(ai_review_loop.asyncio, "sleep", change_while_waiting)
    ranked = [(SID, metadata.SessionMeta()), (second, meta)]
    reviewed, failed = asyncio.run(
        ai_review_loop._sweep(cfg, ranked, {}, set(), only_pending=False)
    )
    assert len(waits) == 1 and not failed
    row = metadata.get(second)
    if change == "input":
        assert reviewed == [SID, second] and len(calls) == 4
        for request in calls[2:]:
            text = json.loads(request.content)["messages"][-1]["content"]
            assert "new live evidence" in text and "still composing" in text and "UNSENT" in text
        assert (
            row.review_fingerprint
            == review.gather_review_input(second, cfg["max_input_chars"], {})[1]
        )
        assert (
            row.recap_fingerprint
            == review.gather_recap_input(second, review.recap_input_chars(cfg), {})[1]
        )
    else:
        assert reviewed == [SID] and len(calls) == 2
        assert row.ai_summary == "Current"
        assert row.ai_recap == ("Refreshed manually" if change == "manual" else "")


def test_sweep_preserves_each_screen_budget_and_fingerprint(fake_jsonl, monkeypatch):
    """ANSI-heavy fallback scans a budget-dependent byte window before stripping control codes."""
    titles._endpoint(enabled=True)
    prefs.set_ai_review({"max_input_chars": 1000})
    cfg = prefs.get_ai_review()
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", titles._transport(calls))
    monkeypatch.setattr(ai_review_loop, "_LAST_ATTEMPT", {})
    raw = b"older visible line\n" + b"\x1b[0m" * 800 + b"the final line"
    monkeypatch.setattr(review.scrollback, "_live_tail_raw", lambda key: (raw, None, None))
    meta = metadata.patch(SID, draft={"text": "an unsent draft"})
    tail, tail_fp = review.gather_review_input(SID, cfg["max_input_chars"], {})
    recap, recap_fp = review.gather_recap_input(SID, review.recap_input_chars(cfg), {})
    assert "older visible line" not in tail and "older visible line" in recap

    result = asyncio.run(ai_review_loop._sweep(cfg, [(SID, meta)], {}, set(), only_pending=False))
    assert result == ([SID], 0)
    assert [json.loads(c.content)["messages"][-1]["content"] for c in calls] == [tail, recap]
    row = metadata.get(SID)
    assert (row.review_fingerprint, row.recap_fingerprint) == (tail_fp, recap_fp)


def test_reconciled_sweep_uses_the_same_aliased_row_for_draft_and_writes(
    fake_jsonl, tmp_home, monkeypatch
):
    titles._endpoint(enabled=True)
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", titles._transport(calls))
    monkeypatch.setattr(ai_review_loop, "_LAST_ATTEMPT", {})
    physical = "codex:new-d63b0fd4-6043-4f59-8b4b-54b904ce7414"
    native = "019f4a49-57a9-76c0-b3d4-6476f4aceef5"
    logical = f"codex:{native}"
    test_ai_review._codex_rollout(tmp_home, native, "Audit dependencies")
    meta = metadata.patch(physical, title="Pinned", sticky=True, draft={"text": "Draft only"})
    metadata.set_alias(physical, logical)
    webterm._buffer_append(physical, b"visible on the terminal\r\n")
    aliases = metadata.load_aliases()
    result = asyncio.run(
        ai_review_loop._sweep(
            prefs.get_ai_review(), [(logical, meta)], aliases, set(), only_pending=False
        )
    )
    assert result == ([logical], 0) and len(calls) == 2
    for call in calls:
        text = json.loads(call.content)["messages"][-1]["content"]
        assert (
            "Audit dependencies" in text
            and "Draft only" in text
            and "visible on the terminal" in text
        )
    index = metadata.load()
    assert logical not in index
    row = index[physical]
    assert row.title == "Pinned" and row.sticky and row.ai_summary and row.ai_recap


def test_disabling_automatic_reviews_during_tail_suppresses_recap(fake_jsonl, monkeypatch):
    titles._endpoint(enabled=True)
    calls = []
    responder = titles._transport(calls)

    async def disable(request):
        prefs.set_ai_review({"enabled": False})
        return await responder.handle_async_request(request)

    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(disable))
    monkeypatch.setattr(ai_review_loop, "_LAST_ATTEMPT", {})
    assert titles._sweep() == ([SID], 0)
    row = metadata.get(SID)
    assert len(calls) == 1 and row.ai_summary and not row.ai_recap and row.recap_failed_at
    titles._endpoint(enabled=True)
    monkeypatch.setattr(review, "_TRANSPORT", responder)
    assert titles._sweep() == ([SID], 0)
    assert len(calls) == 2
    assert metadata.get(SID).ai_recap
