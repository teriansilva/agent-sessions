"""Rooms latency acceptance (#2527 P1): a 10 000-message room whose history holds 2 000 earlier
dispatches per addressed bot. Opening the room (its first page) p95 ≤ 150 ms; posting a message
that addresses 5 bots, until it is acknowledged, p95 ≤ 100 ms. 200 samples each, timed through
the real routes. The acknowledgement waits for no submit (the dispatcher loop is off in tests).

Opt-in (`AGENT_SESSIONS_TEST_ROOMS_LATENCY=1`): building the room takes several minutes, and a
wall-clock threshold on a shared runner is a measurement to read, not a gate to flake on. The
run prints its numbers with the host and its load, for the pull request.
"""

from __future__ import annotations

import os
import platform
import statistics
import time
import uuid

import pytest
from fastapi.testclient import TestClient

from agent_sessions import rooms
from agent_sessions.main import create_app

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("AGENT_SESSIONS_TEST_ROOMS_LATENCY") != "1",
        reason="opt-in measurement: AGENT_SESSIONS_TEST_ROOMS_LATENCY=1",
    ),
    # The room is built through the store's own API, one durable transaction per step.
    pytest.mark.timeout(1800),
]

BOTS = ("pixel", "quill", "atlas", "nova", "sage")
EARLIER = 2000  # dispatches per bot before the measurement
SAMPLES = 200
OPEN_P95_MS = 150.0
POST_P95_MS = 100.0


def _p95(ms: list[float]) -> float:
    return statistics.quantiles(ms, n=20)[18]


def _answer(dispatches: list[dict]) -> None:
    for d in dispatches:
        assert rooms._settle(d["id"], ("pending",), state="sent")
        assert rooms.record_reply(d["id"], "Done. " + "x" * 200)


def _build() -> str:
    rid = rooms.create("Latency")["id"]
    for nick in BOTS:
        mid = rooms.reserve_bot(
            rid, op=str(uuid.uuid4()), nick=nick, engine="claude-api", cwd="/tmp",
            answers_to=rooms.EVERYONE, specialist=None,
        )["id"]  # fmt: skip
        rooms.bind_session(mid, f"claude-api:{mid}")
    everyone = " ".join(f"@{n}" for n in BOTS)
    for i in range(EARLIER):
        _answer(rooms.post(rid, f"{everyone} step {i}: " + "y" * 120)["dispatches"])
    return rid


@pytest.mark.parametrize("old_gap", [False, True], ids=["settled", "old-unresolved-gap"])
def test_open_and_post_stay_within_the_thresholds(auth_cfg, old_gap, capsys):
    rid = rooms.create("warm")["id"]  # creates the store before the timed build
    rooms.delete(rooms.set_archived(rid, True)["id"])
    rid = _build()
    if old_gap:
        # An old refusal nothing resolved: the next dispatch to that bot still owes its messages.
        first = rooms.post(rid, f"@{BOTS[0]} an early one that was refused")["dispatches"][0]
        assert rooms._settle(first["id"], ("pending",), state="not_sent", recorded=0, reason="x")
        everyone = " ".join(f"@{n}" for n in BOTS[1:])
        for i in range(EARLIER // 10):
            _answer(rooms.post(rid, f"{everyone} later {i}")["dispatches"])
    total = rooms.get(rid)["last_seq"]
    assert total >= 10_000

    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert r.status_code == 303
    csrf = c.get("/api/config").json()["csrf"]
    head = {"Origin": auth_cfg.origin, "X-CSRF-Token": csrf}

    opened: list[float] = []
    for _ in range(SAMPLES):
        t = time.perf_counter()
        a = c.get(f"/api/rooms/{rid}")
        b = c.get(f"/api/rooms/{rid}/messages")
        opened.append((time.perf_counter() - t) * 1000)
        assert a.status_code == 200 and b.status_code == 200
    assert len(b.json()["messages"]) == 50

    posted: list[float] = []
    everyone = " ".join(f"@{n}" for n in BOTS)
    for i in range(SAMPLES):
        t = time.perf_counter()
        r = c.post(f"/api/rooms/{rid}/messages", json={"text": f"{everyone} now {i}"}, headers=head)
        posted.append((time.perf_counter() - t) * 1000)
        assert r.status_code == 201, r.text
        made = r.json()["dispatches"]
        assert len(made) == len(BOTS)
        _answer(made)  # outside the timing: the room stays in its steady state

    load = os.getloadavg()
    with capsys.disabled():
        print(
            f"\nrooms latency [{'old gap' if old_gap else 'settled'}] "
            f"messages={total} earlier_dispatches_per_bot>={EARLIER} samples={SAMPLES}\n"
            f"  open room (room + first page): p50={statistics.median(opened):.1f} ms "
            f"p95={_p95(opened):.1f} ms max={max(opened):.1f} ms (threshold {OPEN_P95_MS:.0f})\n"
            f"  post to 5 bots, acknowledged:  p50={statistics.median(posted):.1f} ms "
            f"p95={_p95(posted):.1f} ms max={max(posted):.1f} ms (threshold {POST_P95_MS:.0f})\n"
            f"  host={platform.node()} cpus={os.cpu_count()} load={load[0]:.2f}/{load[1]:.2f}"
        )
    assert _p95(opened) <= OPEN_P95_MS
    assert _p95(posted) <= POST_P95_MS
