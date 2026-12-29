# ruff: noqa: F811 — pytest fixtures imported from the neighbour suites
"""Measurements for #2561 (journaled public-upload installs). Opt-in (``AGENT_SESSIONS_MEASURE=1``).

**Declared before measuring** (the issue's Phases): a probe visitor's event read and send p95,
under the capped upload workload (concurrent uploaders, so the link fence's contention shows),
stays within #2518's +20 %. The no-upload phase runs before AND after the loaded one (the
session's turn history grows as the probe sends), and the baseline is both together. The sweep's
duration over many expired journaled slots is recorded, not budgeted.

**How it is judged.** This harness sends through the fake engine's real process, which competes for
CPU with the upload copies (#2518 measured with instant runtime fakes), so the loaded/no-upload
ratio is above +20 % on main as well as with the journal. The ratio is therefore recorded, and the
budget is judged on what #2561 changes: the loaded p95 with the journal may be at most +20 % over
main's under the identical workload, for events AND send (run this file on both builds; #2563
reported events 90 vs 110 ms, send 723 vs 715 ms). The absolute ratios are kept as their own
record, and do not establish #2518's original absolute budget. Only that the load ran is
asserted here.

The real app under uvicorn on loopback, on its own loop in a thread (``test_hq_drive_measure``'s
``_Server``), the fake engine behind it; the clients run on another loop and stream each upload in
256 KiB pieces, so the server sees what #2518's measurement saw.

Numbers print with ``-s``. ``PUBLIC_UPLOAD_BENCH_N`` sets the probe samples per phase (default
200), ``PUBLIC_UPLOAD_BENCH_SLOTS`` the sweep's slots (default 1000), and
``PUBLIC_UPLOAD_BENCH_JSON=<path>`` writes the numbers as JSON.
"""

from __future__ import annotations

import asyncio
import json
import os
import statistics
import subprocess
import sys
import time
import uuid

import httpx
import pytest

from agent_sessions import public_uploads, shares
from agent_sessions import structured_runtime as runtime
from agent_sessions.routes import upload as upload_routes
from test_hq_drive_measure import _Server
from test_native_runtime import ENGINES, host, ident, project  # noqa: F401 — fixtures
from test_share_api import env  # noqa: F401 — fixtures

pytestmark = pytest.mark.skipif(
    os.environ.get("AGENT_SESSIONS_MEASURE") != "1", reason="measurement: AGENT_SESSIONS_MEASURE=1"
)

N = int(os.environ.get("PUBLIC_UPLOAD_BENCH_N", "200"))
SLOTS = int(os.environ.get("PUBLIC_UPLOAD_BENCH_SLOTS", "1000"))
UPLOADERS = 4  # = MAX_IN_FLIGHT: every uploader is admitted, all contend
RESULTS: dict = {}


def _p95(samples: list[float]) -> float:
    return statistics.quantiles(samples, n=100, method="inclusive")[94]


def _ms(x: float) -> float:
    return round(x * 1000, 2)


async def _visitor(base: str, env, key: str, *, name: str = "Alex") -> httpx.AsyncClient:
    """A visitor on a fresh send link, over loopback HTTP (the session cookie is carried by hand:
    it is ``Secure``, and loopback is plain HTTP)."""
    _share, token = env.app.state.share_store.create(session_key=key, kind="api", mode="send")
    v = httpx.AsyncClient(base_url=base, headers={"Origin": env.cfg.origin}, timeout=60)
    r = await v.post("/api/public/unlock", json={"token": token, "name": name})
    assert r.status_code == 200, r.text
    v.headers["Cookie"] = "; ".join(f"{k}={c}" for k, c in r.cookies.items())
    v.headers["X-CSRF-Token"] = r.json()["csrf"]
    v.cookies.clear()
    return v


async def _probe(v, n: int) -> dict[str, list[float]]:
    out: dict[str, list[float]] = {"events": [], "send": []}
    for i in range(n):
        t0 = time.perf_counter()
        r = await v.get("/api/public/events?after=0")
        out["events"].append(time.perf_counter() - t0)
        assert r.status_code == 200, r.text
        t0 = time.perf_counter()
        r = await v.post(
            "/api/public/turns", json={"client_key": str(uuid.uuid4()), "text": f"probe {i}"}
        )
        out["send"].append(time.perf_counter() - t0)
        assert r.status_code < 300, r.text
    return out


#: The uploaders run in their OWN process (as #2518's clients did), so their Python work is not
#: charged to the server's interpreter. It reads ``{base, origin, tokens, stop, out}`` as JSON from
#: the file named by argv[1], uploads 4 MiB files in 256 KiB pieces from ``UPLOADERS`` tasks until
#: the ``stop`` file exists (honouring ``Retry-After``, moving to the next token when a link is
#: full), then writes its counts to ``out``.
UPLOADER = """
import asyncio, json, os, sys
import httpx

cfg = json.load(open(sys.argv[1]))
tokens = iter(cfg["tokens"])
BODY = os.urandom(4 * 1024 * 1024)
counts = {"stored": 0, "deferred": 0}


async def body():
    for i in range(0, len(BODY), 256 * 1024):
        yield BODY[i : i + 256 * 1024]


async def visitor():
    v = httpx.AsyncClient(base_url=cfg["base"], headers={"Origin": cfg["origin"]}, timeout=60)
    r = await v.post("/api/public/unlock", json={"token": next(tokens), "name": "Load"})
    assert r.status_code == 200, r.text
    v.headers["Cookie"] = "; ".join(f"{k}={c}" for k, c in r.cookies.items())
    v.headers["X-CSRF-Token"] = r.json()["csrf"]
    v.cookies.clear()
    return v


async def one():
    v = await visitor()
    try:
        while not os.path.exists(cfg["stop"]):
            r = await v.post(
                "/api/public/upload?name=load.log",
                content=body(),
                headers={"Content-Type": "application/octet-stream",
                         "Content-Length": str(len(BODY))},
            )
            if r.status_code == 201:
                counts["stored"] += 1
            elif r.status_code == 429 and "retry-after" in r.headers:
                counts["deferred"] += 1
                await asyncio.sleep(float(r.headers["retry-after"]))
            elif r.status_code in (429, 413):
                await v.aclose()
                v = await visitor()
            else:
                raise SystemExit(f"{r.status_code} {r.text}")
    finally:
        await v.aclose()


async def main():
    await asyncio.gather(*(one() for _ in range(cfg["uploaders"])))


asyncio.run(main())
json.dump(counts, open(cfg["out"], "w"))
"""


@pytest.mark.timeout(1200)
def test_probe_p95_under_concurrent_uploads_stays_within_budget(env, host, project, tmp_path):
    snap = asyncio.run(runtime.create_session(ENGINES["codex"], str(project), operation_id=ident()))
    key = snap["session_key"]
    with _Server(env.app) as srv:
        base = f"http://127.0.0.1:{srv.port}"

        st = env.app.state.share_store
        tokens = [st.create(session_key=key, kind="api", mode="send")[1] for _ in range(200)]
        stop, out = tmp_path / "stop", tmp_path / "counts.json"
        cfg = tmp_path / "load.json"
        cfg.write_text(
            json.dumps(
                {
                    "base": base,
                    "origin": env.cfg.origin,
                    "tokens": tokens,
                    "stop": str(stop),
                    "out": str(out),
                    "uploaders": UPLOADERS,
                }
            )
        )

        async def run():
            probe = await _visitor(base, env, key, name="Probe")
            try:
                await _probe(probe, 10)  # warm-up
                before = await _probe(probe, N)
                load = subprocess.Popen([sys.executable, "-c", UPLOADER, str(cfg)])
                try:
                    await asyncio.sleep(2.0)
                    loaded = await _probe(probe, N)
                finally:
                    stop.touch()
                    assert await asyncio.to_thread(load.wait, 120) == 0
                after = await _probe(probe, N)
            finally:
                await probe.aclose()
            return before, loaded, after, json.loads(out.read_text())

        before, loaded, after, counts = asyncio.run(run())
    report = {"journal": hasattr(shares.ShareStore, "journal_upload"), "uploads": dict(counts)}
    for kind in ("events", "send"):
        base_p95, under = _p95(before[kind] + after[kind]), _p95(loaded[kind])
        report[kind] = {
            "baseline_p95_ms": _ms(base_p95),
            "loaded_p95_ms": _ms(under),
            "ratio": round(under / base_p95, 3),
        }
    RESULTS["probe"] = report
    print("\nMEASURE #2561 probe:", json.dumps(report))
    assert counts["stored"] >= UPLOADERS, counts  # the load really ran


def test_sweep_duration_over_many_expired_journaled_slots(tmp_path):
    if not hasattr(shares.ShareStore, "journal_upload"):
        pytest.skip("no journal on this build")
    now = [1_800_000_000.0]
    st = shares.ShareStore(tmp_path / "s.db", clock=lambda: now[0])
    folder = upload_routes.ensure_uploads_dir()
    links = [
        st.create(session_key=f"codex-api:{i}", kind="api", mode="send")[0].share_id
        for i in range(max(1, SLOTS // 20))
    ]
    for i in range(SLOTS):
        sid = links[i % len(links)]
        slot = st.reserve_upload(sid, 10_000, want=1024)
        name = public_uploads.owned_name(slot, "file", ".log")
        assert st.journal_upload(sid, slot, name)
        if i % 2 == 0:  # half crashed after the link, half before it
            (folder / name).write_bytes(b"x" * 1024)
    t0 = time.perf_counter()
    n = public_uploads.sweep(st, now=now[0] + shares.PENDING_UPLOAD_TTL_S + 1)
    took = time.perf_counter() - t0
    assert n == SLOTS
    assert not [p for p in folder.iterdir() if "-shared-file-" in p.name]
    report = {
        "slots": SLOTS,
        "links": len(links),
        "sweep_s": round(took, 3),
        "per_slot_ms": _ms(took / SLOTS),
    }
    RESULTS["sweep"] = report
    print("\nMEASURE #2561 sweep:", json.dumps(report))


def teardown_module(_module):
    path = os.environ.get("PUBLIC_UPLOAD_BENCH_JSON")
    if path and RESULTS:
        with open(path, "w") as f:
            json.dump(RESULTS, f, indent=2)
