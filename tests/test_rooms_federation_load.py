"""The host's room verbs under the declared load (#2594, "Measured in the PR").

Fixture: 10 rooms of 10 000 messages each, 5 trusted peers each invited into every room (the
earlier messages shared, so every read may reach the whole room), 200 samples per verb. Timed:
the host's handler only (`rooms_fed.room_events` / `room_post` called as the channel calls them,
both checks and the projection included; no network, no channel framing). Budgets (p95):
`room.events` first page ≤ 150 ms, a poll with nothing new ≤ 50 ms, `room.post` acknowledged
≤ 100 ms. The bytes a polling peer reads per second are printed too.

Opt-in (`AGENT_SESSIONS_TEST_ROOMS_LOAD=1`): it builds 100 000 messages and times a shared
runner, so it is run on purpose, with the machine otherwise idle, and its numbers go in the PR.
"""

from __future__ import annotations

import asyncio
import os
import random
import sqlite3
import statistics
import time
import uuid

import pytest

from agent_sessions import rooms
from agent_sessions.federation import rooms_fed, store
from test_federation_grants import trusted

pytestmark = pytest.mark.skipif(
    os.environ.get("AGENT_SESSIONS_TEST_ROOMS_LOAD") != "1",
    reason="load measurement: set AGENT_SESSIONS_TEST_ROOMS_LOAD=1",
)

ROOMS = 10
MESSAGES = 10_000
PEERS = 5
SAMPLES = 200
POLL_S = 3.0


class _Channel:
    def __init__(self, st: store.Store, peer_id: str) -> None:
        self.context = (type("Fed", (), {"store": st})(), peer_id)


def _fill(rid: str, author: str) -> None:
    """MESSAGES messages, of a realistic mix of lengths, in one transaction."""
    rng = random.Random(rid)
    now = time.time() - MESSAGES
    rows = [
        (rid, seq, author, "word " * rng.choice((4, 20, 80, 300)), now + seq)
        for seq in range(1, MESSAGES + 1)
    ]
    con = sqlite3.connect(rooms.db_path())
    con.executemany(
        "INSERT INTO messages (room, seq, author, text, ts) VALUES (?, ?, ?, ?, ?)", rows
    )
    con.execute("UPDATE rooms SET next_seq = ? WHERE id = ?", (MESSAGES + 1, rid))
    con.commit()
    con.close()


def _p95(samples: list[float]) -> float:
    return statistics.quantiles(samples, n=100)[94] * 1000


def test_the_room_verbs_stay_inside_their_budgets(tmp_path, monkeypatch):
    st = store.Store(tmp_path / "fed")
    monkeypatch.setenv("AGENT_SESSIONS_FEDERATION_DIR", str(st.directory))
    peers = [trusted(st, f"peer {i}") for i in range(PEERS)]
    pairs: list[tuple[str, str, dict]] = []  # (room, peer, its ref)
    for r in range(ROOMS):
        room = rooms.create(f"room {r}")
        _fill(room["id"], room["members"][0]["id"])
        for p in peers:
            me = rooms_fed.invite(
                st, room_id=room["id"], peer_id=p.peer_id, expires_in=None, history=True
            )
            pairs.append(
                (
                    room["id"],
                    p.peer_id,
                    {"room_id": room["id"], "revision": me["access"]["revision"]},
                )
            )

    rng = random.Random(2594)
    first, empty, posted, sizes = [], [], [], []

    async def run() -> None:
        for _ in range(SAMPLES):
            rid, pid, ref = rng.choice(pairs)
            ch_ = _Channel(st, pid)
            args = rooms_fed.events_args({**ref})
            t = time.perf_counter()
            page = await rooms_fed.room_events(ch_, args)
            first.append(time.perf_counter() - t)
            args = rooms_fed.events_args(
                {**ref, "after": page["next_after"], "since": page["next_since"]}
            )
            t = time.perf_counter()
            idle = await rooms_fed.room_events(ch_, args)
            empty.append(time.perf_counter() - t)
            assert idle["messages"] == []
            sizes.append(rooms_fed.wire_size(idle))
            args = rooms_fed.post_args({**ref, "client_key": uuid.uuid4().hex, "text": "ok"})
            t = time.perf_counter()
            await rooms_fed.room_post(ch_, args)
            posted.append(time.perf_counter() - t)

    asyncio.run(run())
    report = {
        "room.events first page p95 ms": round(_p95(first), 1),
        "room.events empty poll p95 ms": round(_p95(empty), 1),
        "room.post ack p95 ms": round(_p95(posted), 1),
        "idle poll bytes/s per peer room": round(statistics.mean(sizes) / POLL_S, 1),
    }
    print("\n" + "\n".join(f"{k}: {v}" for k, v in report.items()))
    assert report["room.events first page p95 ms"] <= 150
    assert report["room.events empty poll p95 ms"] <= 50
    assert report["room.post ack p95 ms"] <= 100
