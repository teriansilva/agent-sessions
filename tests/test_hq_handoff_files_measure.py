# ruff: noqa: F811 — imported isolated pytest fixtures
"""Measured before merge (#2572): copy plus admission for the largest reachable handoff batch.

Opt-in (``AGENT_SESSIONS_MEASURE=1``): real native sessions over the fake child. Each round runs
TWO handoffs at once into two running sessions. Each handoff is 4 files filling the 32 MiB
conversation ceiling as far as the per-file caps allow: two 5 MiB pictures (the inline maximum)
and two 10 MiB documents. One handoff = `hq_handoff_files.copy_for_session` (off the loop, inside
the conversation fence, under the 2-copy limiter) + `structured_runtime.submit_turn(attachments=)`
(native admission hashes every file, pictures are read whole, handoff re-verifies). Meanwhile a
ticker on the event loop records how late it wakes.

Printed and asserted, against the budgets set in the issue BEFORE measuring: copy+admission p95
< 1.5 s per batch, event-loop delay p95 < 50 ms, peak extra RSS < 32 MiB. The limiter's queue wait
is reported separately (the time before a batch's copy starts).
"""

from __future__ import annotations

import asyncio
import gc
import os
import statistics
import time
import uuid

import pytest

from agent_sessions import ask_attachments, ask_store, hq_handoff_files
from agent_sessions import structured_runtime as runtime
from test_native_runtime import ENGINES, host, ident, project, settle  # noqa: F401

pytestmark = pytest.mark.skipif(
    os.environ.get("AGENT_SESSIONS_MEASURE") != "1", reason="measurement: AGENT_SESSIONS_MEASURE=1"
)

ROUNDS = 10
MiB = 1024 * 1024
BUDGET_BATCH_P95_S = 1.5
BUDGET_LOOP_P95_S = 0.050
BUDGET_RSS_MiB = 32


def _p95(xs: list[float]) -> float:
    return statistics.quantiles(xs, n=20)[-1] if len(xs) >= 20 else max(xs)


def _batch(cid: str) -> list[dict]:
    png = b"\x89PNG\r\n\x1a\n" + os.urandom(5 * MiB - 8)
    jpg = b"\xff\xd8\xff\xe0" + os.urandom(5 * MiB - 4)
    pdf = b"%PDF-1.4\n" + os.urandom(10 * MiB - 9)
    doc = b"%PDF-1.4\n" + os.urandom(10 * MiB - 9)
    shared = [
        ask_attachments.publish(cid, ask_attachments.new_aid(), n, d)
        for n, d in (("a.png", png), ("b.jpg", jpg), ("c.pdf", pdf), ("d.pdf", doc))
    ]
    return hq_handoff_files.select(shared, [0, 1, 2, 3])


def _rss_mib() -> float:
    """The process's CURRENT resident set (not `ru_maxrss`, a lifetime peak the test's own
    fixture bytes already raised)."""
    with open("/proc/self/status") as fh:
        for line in fh:
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) / 1024
    raise AssertionError("no VmRSS")


@pytest.mark.anyio
async def test_two_largest_handoffs_at_once_stay_within_their_budgets(
    host, project, tmp_path, monkeypatch
):
    monkeypatch.setenv("AGENT_SESSIONS_ASK_DIR", str(tmp_path / "ask"))
    engine = ENGINES["claude"]
    keys = [
        (await runtime.create_session(engine, str(project), operation_id=ident()))["session_key"]
        for _ in range(2)
    ]
    convs = [ask_store.create() for _ in range(2)]
    batches = [_batch(c) for c in convs]
    lag: list[float] = []
    stop = asyncio.Event()

    peak = [0.0]

    async def ticker():
        while not stop.is_set():
            t = time.perf_counter()
            await asyncio.sleep(0.01)
            lag.append(max(0.0, time.perf_counter() - t - 0.01))
            peak[0] = max(peak[0], _rss_mib())

    async def handoff(i: int) -> tuple[float, float]:
        asked = time.perf_counter()
        started: dict = {}
        real = hq_handoff_files._copy_one

        def copy():
            return hq_handoff_files.copy_for_session(
                convs[i], batches[i], pid=uuid.uuid4().hex, claimed_at=time.time()
            )

        def timed_copy_one(cid, f, prefix, n):
            started.setdefault("at", time.perf_counter())
            return real(cid, f, prefix, n)

        monkeypatch.setattr(hq_handoff_files, "_copy_one", timed_copy_one)
        copies = await asyncio.to_thread(copy)
        turn = ident()
        await runtime.submit_turn(keys[i], operation_id=turn, text="file these", attachments=copies)
        done = time.perf_counter()
        await settle(keys[i], turn)
        hq_handoff_files.discard_copies(copies)
        return done - asked, started.get("at", asked) - asked

    gc.collect()
    rss0 = _rss_mib()
    tick = asyncio.create_task(ticker())
    service: list[float] = []
    queued: list[float] = []
    try:
        for _ in range(ROUNDS):
            for total, wait in await asyncio.gather(handoff(0), handoff(1)):
                service.append(total - wait)
                queued.append(wait)
    finally:
        stop.set()
        await tick
    rss = peak[0] - rss0
    batch_p95, loop_p95 = _p95(service), _p95(lag)
    print(
        f"\n#2572 measure: {ROUNDS} rounds x 2 concurrent handoffs of 4 files (30 MiB each)\n"
        f"  copy+admission per batch: p50 {statistics.median(service):.3f}s "
        f"p95 {batch_p95:.3f}s max {max(service):.3f}s (budget p95 < {BUDGET_BATCH_P95_S}s)\n"
        f"  limiter queue wait:       p50 {statistics.median(queued):.3f}s "
        f"p95 {_p95(queued):.3f}s\n"
        f"  event-loop delay:         p95 {loop_p95 * 1000:.1f}ms max {max(lag) * 1000:.1f}ms "
        f"over {len(lag)} ticks (budget p95 < {BUDGET_LOOP_P95_S * 1000:.0f}ms)\n"
        f"  peak RSS growth:          {rss:.1f} MiB over a {rss0:.0f} MiB baseline, sampled each "
        f"tick (budget < {BUDGET_RSS_MiB} MiB)"
    )
    for key in keys:
        await runtime.stop(key)
    assert batch_p95 < BUDGET_BATCH_P95_S
    assert loop_p95 < BUDGET_LOOP_P95_S
    assert rss < BUDGET_RSS_MiB
