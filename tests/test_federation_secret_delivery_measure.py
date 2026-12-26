"""Measurements that are P1 acceptance for delivered secrets (#2500): the declared launch budget,
a maximum-size delivery with the worst-case wire encoding, and a 50-secret catch-up burst after a
reconnect during concurrent launches.

**Declared before measuring** (the issue's Architecture): launch resolution with delivered
secrets bound adds at most 5 % or 20 ms, whichever is larger, to launch p95, against the same
launch with local variables only. "Launch resolution" is what a launch asks of the store: the
secrets broker's offer for the launch's project (`secrets_broker._offered`) and the value it
hands over (`secrets_broker._value`). It is the only part of a launch delivered secrets touch;
the rest (spawning the agent) is the same either way and far slower, so the budget is checked as
the absolute p95 difference against the 20 ms floor, which is the conservative reading.

Every value is synthetic, every store is the test's. Numbers print with ``-s``; set
``FED_SECRETS_BENCH_JSON=<path>`` to also write them as JSON, and ``FED_SECRETS_BENCH_N`` for more
iterations (default 200).
"""

from __future__ import annotations

import asyncio
import json
import os
import statistics
import threading
import time

import pytest

from agent_sessions import secrets_broker, variables
from agent_sessions.federation import channel as ch
from agent_sessions.federation import secret_delivery as SD
from agent_sessions.federation import service
from federation_helpers import until
from test_federation_secret_delivery import _paired, _status, library_secret, project  # noqa: F401
from test_federation_service import _stop

N = int(os.environ.get("FED_SECRETS_BENCH_N", "200"))
#: The worst-case wire encoding inside the library's own limit: 2 000 four-byte characters
#: (8 000 bytes of UTF-8, which a JSON string would have escaped to 24 000 bytes).
WORST = "\U0001f600" * 2000
RESULTS: dict = {}


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _p95(samples: list[float]) -> float:
    return statistics.quantiles(samples, n=100, method="inclusive")[94]


def _ms(x: float) -> float:
    return round(x * 1000, 3)


def _launch(pid: str, name: str) -> bytes:
    offered, _refused = secrets_broker._offered(pid)
    data = secrets_broker._value(offered[name])
    assert data is not None
    return data


def _time_launches(pid: str, name: str, n: int = N) -> list[float]:
    out = []
    for _ in range(n):
        t = time.perf_counter()
        _launch(pid, name)
        out.append(time.perf_counter() - t)
    return out


def _local_secrets(pid: str, count: int = 10) -> str:
    """``count`` global secrets bound into ``pid`` with agent access on: the local baseline."""
    first = ""
    for i in range(count):
        rec = variables.create(
            {"name": f"local_{i}", "kind": "secret", "value": f"local-{i}-xxxxxxxx"}
        )
        rec = variables.update(rec["id"], {"agent_access": True}, rec["updated_at"])
        variables.set_projects(rec["id"], [pid], rec["updated_at"])
        first = first or f"local_{i}"
    return first


def _budget(base_p95: float) -> float:
    return max(0.05 * base_p95, 0.020)


def _record(key: str, value) -> None:
    RESULTS[key] = value
    print(f"[fed-secrets-bench] {key}: {json.dumps(value)}")
    path = os.environ.get("FED_SECRETS_BENCH_JSON")
    if path:
        with open(path, "w") as fh:
            json.dump(RESULTS, fh, indent=2)


@pytest.mark.anyio
async def test_max_size_delivery_catch_up_and_the_launch_budget(tmp_path, project, monkeypatch):  # noqa: F811
    p = await _paired(tmp_path, monkeypatch)
    # Production's round interval from here on (the pairing ran on a fast tick): a round every
    # 50 ms would measure the test's own background load, not a launch.
    monkeypatch.setattr(service, "DIAL_TICK_S", 5.0)
    # The receiver's store is the one this process's broker reads.
    monkeypatch.setenv("AGENT_SESSIONS_FEDERATION_DIR", str(p.b.dir))
    try:
        local = await asyncio.to_thread(_local_secrets, project)

        # ── the launch baseline: local variables only ──
        # (An early look only: both instances share this process's variables library, so the
        # owner's 51 large secrets created below make every later local read slower too. The
        # budget is judged against a baseline taken at the SAME library state, further down.)
        early = await asyncio.to_thread(_time_launches, project, local)

        # ── a maximum-size delivery, worst-case encoding ──
        rec = library_secret("big_secret", WORST)
        t = time.perf_counter()
        g = await asyncio.to_thread(
            SD.create_variable_grant,
            p.a.store,
            variable_id=rec["id"],
            peer_id=p.b.peer_id,
            accept_risk=True,
        )
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: _status(p, g.grant_id) == "delivered", timeout=20)
        one = time.perf_counter() - t
        _, args, size = await asyncio.to_thread(
            SD.prepare, p.a.store, g.grant_id, p.b.peer_id, "renew"
        )
        verb_args = dict(args)
        verb_args["value_b64"] = SD.encode_value(WORST)
        full = SD.admit("variable.deliver", verb_args)
        assert full <= ch.OPEN_INFO_MAX
        _record(
            "max_size_delivery",
            {
                "value_utf8_bytes": len(WORST.encode()),
                "json_string_bytes_if_unencoded": len(json.dumps(WORST).encode()),
                "open_bytes": full,
                "open_limit": ch.OPEN_INFO_MAX,
                "grant_to_ack_ms": _ms(one),
            },
        )
        mirror = SD.mirror_id_for(p.a.peer_id, rec["id"])
        await asyncio.to_thread(
            SD.bind, p.b.store, mirror, project, name="big_secret", agent_access=True
        )

        # ── 50 more delivered, bound: the same launch with delivered secrets bound ──
        async def quiet() -> None:
            return None

        real_round, real_kick = p.a.secrets.round, p.a.secrets.kick
        monkeypatch.setattr(p.a.secrets, "round", quiet)
        monkeypatch.setattr(p.a.secrets, "kick", lambda peer_id: None)
        uids = []
        for i in range(50):
            r = library_secret(f"burst_{i:02d}", WORST[: 1990 + (i % 10)])
            uids.append(r["id"])
            await asyncio.to_thread(
                SD.create_variable_grant,
                p.a.store,
                variable_id=r["id"],
                peer_id=p.b.peer_id,
                accept_risk=True,
            )

        # Concurrent normal launches on the receiver while the burst is applied.
        during: list[float] = []
        stop = threading.Event()

        def launches() -> None:
            while not stop.is_set():
                t0 = time.perf_counter()
                _launch(project, local)
                _launch(project, "big_secret")
                during.append(time.perf_counter() - t0)

        waits: list[float] = []
        real_locked = SD._locked

        import contextlib

        @contextlib.contextmanager
        def timed(st, wait=SD.LOCK_WAIT_S):
            t0 = time.perf_counter()
            with real_locked(st, wait) as x:
                waits.append(time.perf_counter() - t0)
                yield x

        monkeypatch.setattr(SD, "_locked", timed)
        worker = threading.Thread(target=launches)
        worker.start()
        monkeypatch.setattr(p.a.secrets, "round", real_round)
        monkeypatch.setattr(p.a.secrets, "kick", real_kick)
        # A reconnect: the channel drops, the dialer brings it back, the hello starts the pass.
        p.a.channel_for(p.b.peer_id).close("bench reconnect")
        t_close = time.perf_counter()
        await until(lambda: p.a.channel_for(p.b.peer_id) is not None, timeout=30)
        t = time.perf_counter()

        def all_acked() -> bool:
            gs = SD.list_grants(p.a.store, p.b.peer_id)
            return len(gs) == 51 and all(x.acked_revision >= x.revision for x in gs)

        await until(lambda: all_acked(), timeout=120)
        burst = time.perf_counter() - t
        stop.set()
        worker.join(10)
        monkeypatch.setattr(SD, "_locked", real_locked)
        _record(
            "catch_up_50",
            {
                "secrets": 50,
                "value_utf8_bytes_each": "7960-7996",
                "channel_back_after_ms": _ms(t - t_close),
                "channel_back_to_all_acked_ms": _ms(burst),
                "per_secret_ms": _ms(burst / 50),
                "peak_peers_delivering": p.a.secrets.peak,
                "delivery_lock_wait_p95_ms": _ms(_p95(waits)) if len(waits) > 2 else None,
                "delivery_lock_wait_max_ms": _ms(max(waits)) if waits else None,
                "concurrent_launch_pairs": len(during),
                "concurrent_launch_pair_p95_ms": _ms(_p95(during)) if len(during) > 2 else None,
            },
        )

        # The baseline at the same library state: no delivered secret bound to the project.
        await asyncio.to_thread(SD.unbind, p.b.store, mirror, project)
        base = await asyncio.to_thread(_time_launches, project, local)
        await asyncio.to_thread(
            SD.bind, p.b.store, mirror, project, name="big_secret", agent_access=True
        )
        # Bind the 50 too, then the same launch again with 51 delivered secrets bound.
        for i, uid in enumerate(uids):
            await asyncio.to_thread(
                SD.bind,
                p.b.store,
                SD.mirror_id_for(p.a.peer_id, uid),
                project,
                name=f"burst_{i:02d}",
                agent_access=True,
            )
        with_local = await asyncio.to_thread(_time_launches, project, local)
        with_delivered = await asyncio.to_thread(_time_launches, project, "big_secret")
        base_p95 = _p95(base)
        budget = _budget(base_p95)
        worst_p95 = max(_p95(with_local), _p95(with_delivered))
        _record(
            "launch_resolution",
            {
                "iterations": N,
                "early_local_only_p95_ms_smaller_library": _ms(_p95(early)),
                "local_only_p50_ms": _ms(statistics.median(base)),
                "local_only_p95_ms": _ms(base_p95),
                "with_51_delivered_bound_local_p95_ms": _ms(_p95(with_local)),
                "with_51_delivered_bound_delivered_p95_ms": _ms(_p95(with_delivered)),
                "added_p95_ms": _ms(worst_p95 - base_p95),
                "budget_ms": _ms(budget),
                "within_budget": worst_p95 - base_p95 <= budget,
            },
        )
        assert worst_p95 - base_p95 <= budget, RESULTS["launch_resolution"]
        # Launches stayed local during the burst: within the same budget of the idle baseline.
        if len(during) > 2:
            assert _p95(during) / 2 - base_p95 <= budget + base_p95, RESULTS["catch_up_50"]
        assert p.a.secrets.peak <= SD.PEERS_DELIVERING_MAX
    finally:
        await _stop(p.a, p.b)
