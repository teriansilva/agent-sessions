"""Unit tests for the HQ wait / background-work measurement scaffold (#2483 P0).

Pins the `model_waits` contract the integration layer relies on: the `background` mark (ContextVar
identity, nesting, cancellation), `attempt` registering only explicitly background-marked work,
`episode` recording elapsed time and its same-endpoint overlap count (already active or started
during, across threads and event loops, and on cancellation), per-endpoint isolation, immediate
retirement of inactive endpoints, and the degrade-to-no-op guarantee — with the three fixed
perfstats metric names as the only output.
"""

from __future__ import annotations

import asyncio
import threading
import time

import pytest

from agent_sessions import aitasks, model_waits, perfstats


def _cfg(origin: str = "https://ai.example.com/v1", key: str = "sk-test-a") -> dict:
    return {"base_url": origin, "api_key": key}


@pytest.fixture(autouse=True)
def _clean() -> None:
    # Module-global registry + perfstats rings — isolate every test.
    with model_waits._LOCK:
        model_waits._ENDPOINTS.clear()
    perfstats.reset()
    yield
    with model_waits._LOCK:
        model_waits._ENDPOINTS.clear()
    perfstats.reset()


def _snap() -> dict:
    return perfstats.snapshot()


# ---- the mark ---------------------------------------------------------------------------


def test_background_is_a_wrapping_async_decorator() -> None:
    @aitasks.background
    async def entry():
        return aitasks.is_background()

    assert entry.__name__ == "entry"  # functools.wraps
    assert asyncio.run(entry()) is True
    assert aitasks.is_background() is False  # reset on the way out


def test_nested_marks_restore_the_parent() -> None:
    seen: list[bool] = []

    @aitasks.background
    async def outer():
        seen.append(aitasks.is_background())
        await inner()
        seen.append(aitasks.is_background())  # the parent is restored

    @aitasks.background
    async def inner():
        seen.append(aitasks.is_background())

    asyncio.run(outer())
    assert seen == [True, True, True]
    assert aitasks.is_background() is False


def test_mark_is_reset_when_the_entry_point_raises_or_is_cancelled() -> None:
    @aitasks.background
    async def boom():
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(boom())
    assert aitasks.is_background() is False


def test_mark_rides_into_to_thread() -> None:
    # The ContextVar reaches worker threads the way the transport's request would.
    @aitasks.background
    async def entry():
        return await asyncio.to_thread(aitasks.is_background)

    assert asyncio.run(entry()) is True


# ---- attempt -----------------------------------------------------------------------------


def test_attempt_registers_only_during_background_marked_work() -> None:
    # An interactive (unmarked) attempt must never be counted, whatever episodes are open.
    with model_waits.episode(_cfg()):
        with model_waits.attempt(_cfg()):
            pass
    snap = _snap()
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 0.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 0.0


def test_background_attempt_overlap_counts_started_during() -> None:
    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg()):
            await asyncio.sleep(0)

    with model_waits.episode(_cfg()):
        asyncio.run(entry())
    snap = _snap()
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 100.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 1.0


def test_attempt_already_active_counts_when_the_episode_opens() -> None:
    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg()):
            with model_waits.episode(_cfg()):
                await asyncio.sleep(0)

    asyncio.run(entry())
    snap = _snap()
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 100.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 1.0


def test_episode_counts_each_overlapping_attempt_once() -> None:
    @aitasks.background
    async def one():
        with model_waits.attempt(_cfg()):
            await asyncio.sleep(0)

    async def run():
        t = asyncio.create_task(one())
        await asyncio.sleep(0)  # let the first attempt register
        with model_waits.episode(_cfg()):
            await asyncio.create_task(one())  # starts during
            await asyncio.sleep(0)
        await t

    asyncio.run(run())
    snap = _snap()
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 100.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 2.0  # one active, one started during


def test_no_overlap_without_background_work() -> None:
    with model_waits.episode(_cfg()):
        time.sleep(0.01)
    snap = _snap()
    assert snap["hq_rate_wait_ms"]["count"] == 1
    assert snap["hq_rate_wait_ms"]["max"] >= 5.0  # wall time recorded
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 0.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 0.0


# ---- waiters, endpoints, threads ---------------------------------------------------------


def test_overlapping_waiters_each_count_the_same_attempt() -> None:
    # Two concurrent wait episodes on one endpoint; one background attempt overlaps both.
    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg()):
            await asyncio.sleep(0)

    async def run():
        # Nested opens stand in for two waiters holding at once (the registry is global).
        with model_waits.episode(_cfg()):
            with model_waits.episode(_cfg()):
                await asyncio.create_task(entry())

    asyncio.run(run())
    snap = _snap()
    assert snap["hq_rate_wait_ms"]["count"] == 2
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 100.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 1.0


def test_separate_endpoints_never_overlap() -> None:
    # Background work on endpoint A is not "BattleLab's own work behind" a wait on endpoint B.
    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg("https://other.example.org/v1", "sk-test-b")):
            await asyncio.sleep(0)

    with model_waits.episode(_cfg()):
        asyncio.run(entry())
    snap = _snap()
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 0.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 0.0


def test_same_origin_different_keys_are_separate_endpoints() -> None:
    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg(key="sk-two")):
            await asyncio.sleep(0)

    with model_waits.episode(_cfg(key="sk-one")):
        asyncio.run(entry())
    assert _snap()["hq_rate_wait_background_calls"]["mean"] == 0.0


def test_overlap_is_seen_across_threads() -> None:
    # The wait episode opens on one thread while the background request runs on another.
    ready, release = threading.Event(), threading.Event()

    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg()):
            ready.set()
            assert release.wait(5)

    t = threading.Thread(target=lambda: asyncio.run(entry()))
    t.start()
    try:
        assert ready.wait(5)
        with model_waits.episode(_cfg()):
            pass
    finally:
        release.set()
        t.join(timeout=5)
    assert not t.is_alive()
    snap = _snap()
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 100.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 1.0


# ---- cancellation and robustness ---------------------------------------------------------


def test_episode_records_on_cancellation() -> None:
    with pytest.raises(asyncio.CancelledError):
        with model_waits.episode(_cfg()):
            raise asyncio.CancelledError
    snap = _snap()
    assert snap["hq_rate_wait_ms"]["count"] == 1
    assert snap["hq_rate_wait_overlap_pct"]["count"] == 1
    assert snap["hq_rate_wait_background_calls"]["count"] == 1


def test_attempt_retires_on_cancellation() -> None:
    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg()):
            raise asyncio.CancelledError

    with model_waits.episode(_cfg()):
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(entry())
    # The in-flight registration is gone even though the attempt ended in cancellation…
    with model_waits._LOCK:
        assert model_waits._ENDPOINTS == {}
    # …and the episode recorded exactly that one attempt.
    assert _snap()["hq_rate_wait_background_calls"]["mean"] == 1.0


def test_unmeasurable_config_degrades_to_a_no_op() -> None:
    @aitasks.background
    async def entry(bad):
        with model_waits.attempt(bad):
            await asyncio.sleep(0)

    for bad in (None, {}, {"base_url": ""}, {"base_url": "not a url"}, "cfg", object()):
        with model_waits.episode(bad):
            pass
        asyncio.run(entry(bad))
    assert _snap() == {}  # nothing recorded, nothing raised
    with model_waits._LOCK:
        assert model_waits._ENDPOINTS == {}


def test_registry_retires_inactive_endpoints_immediately() -> None:
    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg()):
            await asyncio.sleep(0)

    asyncio.run(entry())
    with model_waits.episode(_cfg()):
        pass
    with model_waits._LOCK:
        assert model_waits._ENDPOINTS == {}


def test_registry_holds_only_live_work() -> None:
    # Bounded bookkeeping: one endpoint entry while work is live, none when it is not.
    @aitasks.background
    async def entry():
        with model_waits.attempt(_cfg()):
            with model_waits._LOCK:
                assert len(model_waits._ENDPOINTS) == 1
                ep = next(iter(model_waits._ENDPOINTS.values()))
                assert ep.inflight == 1
                assert ep.waiters == 1
            await asyncio.sleep(0)

    async def run():
        with model_waits.episode(_cfg()):
            await entry()
        with model_waits._LOCK:
            assert model_waits._ENDPOINTS == {}

    asyncio.run(run())


def test_three_metric_names_are_fixed() -> None:
    assert model_waits.METRIC_WAIT_MS == "hq_rate_wait_ms"
    assert model_waits.METRIC_OVERLAP_PCT == "hq_rate_wait_overlap_pct"
    assert model_waits.METRIC_BACKGROUND_CALLS == "hq_rate_wait_background_calls"


def test_a_mark_alone_without_an_attempt_counts_nothing() -> None:
    @aitasks.background
    async def entry():
        await asyncio.sleep(0)  # background work that sends no request

    with model_waits.episode(_cfg()):
        asyncio.run(entry())
    snap = _snap()
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 0.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 0.0


def test_an_equal_inner_wait_finishing_must_not_retire_the_outer_wait():
    @aitasks.background
    async def work():
        with model_waits.attempt(_cfg()):
            pass

    with model_waits.episode(_cfg()):
        with model_waits.episode(_cfg()):
            pass
        asyncio.run(work())
    snap = _snap()
    assert snap["hq_rate_wait_overlap_pct"]["mean"] == 50.0
    assert snap["hq_rate_wait_background_calls"]["mean"] == 0.5


def test_endpoint_limit_skips_excess_work_without_evicting_active_entries(monkeypatch):
    monkeypatch.setattr(model_waits, "_MAX_ENDPOINTS", 1)
    other = _cfg(key="different")

    @aitasks.background
    async def work():
        with model_waits.attempt(other):
            assert len(model_waits._ENDPOINTS) == 1
        with model_waits.attempt(_cfg()):
            pass

    with model_waits.episode(_cfg()):
        with model_waits.episode(other):
            asyncio.run(work())
    assert _snap()["hq_rate_wait_ms"]["count"] == 1
    assert _snap()["hq_rate_wait_background_calls"]["mean"] == 1.0
    with model_waits.episode(other):
        pass
    assert _snap()["hq_rate_wait_ms"]["count"] == 2
    assert not model_waits._ENDPOINTS
