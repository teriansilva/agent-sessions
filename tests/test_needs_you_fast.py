"""Decisions reach the bell fast (#2668 P3).

- An API session's OPEN request needs the operator whatever its review says, read from its own
  journal (`routes.pulse.live_api_requests`); its kind is the request's, its reason the server's.
- A worker that journals an event which can change that touches its store's decision signal, and
  the web process pokes the sync within a second of seeing it move.
- A poke during an active pass is never lost: it buys exactly one follow-up pass.
- The bell read long-polls: it answers as soon as the store changes, or after its wait.
- End to end, a request opening is a bell row within the healthy-path budget, including when it
  opens while a sync is already running.

Driven through the real producer (`needs_you_notify.sync_once` → `routes.pulse.build_needs_you` →
`notifications.sync_needs_you`) over the faked world of `test_needs_you_notify`."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from pathlib import Path

import pytest

from agent_sessions import native_journal, needs_you_notify, notifications
from agent_sessions.routes import pulse as pulse_routes
from test_needs_you_notify import A, B, _card, _needs_you_rows, _own_stores, pushes, world

__all__ = ["_own_stores", "pushes", "world"]  # fixtures, imported for pytest

#: The healthy-path promise of #2668: request open → bell row.
BUDGET_S = 5.0


@pytest.fixture
def api(monkeypatch):
    """The live API sessions' open requests, as `live_api_requests` would read them."""
    state: dict = {"open": {}, "unknown": set(), "reads": 0}

    def live(strict=False):
        state["reads"] += 1
        return dict(state["open"]), set(state["unknown"])

    monkeypatch.setattr(pulse_routes, "live_api_requests", live)
    return state


# ── WHAT is announced ────────────────────────────────────────────────────────────────────────


def test_an_open_api_request_needs_you_without_a_review_flag(world, pushes, api):
    world["cards"] = [_card(A, flagged=False)]
    assert needs_you_notify.sync_once() == {"opened": 0, "closed": 0}
    api["open"] = {A: {"kind": "approval", "since": time.time()}}
    assert needs_you_notify.sync_once() == {"opened": 1, "closed": 0}
    rows = _needs_you_rows()
    assert len(rows) == 1 and rows[0]["session_id"] == A
    # The request's kind and the SERVER's words: never a screen's guess, never model text.
    assert rows[0]["reason"] == notifications.KIND_REASON["approval"]
    assert "MODEL TEXT" not in json.dumps(rows[0])
    assert len(pushes) == 1
    # Decided: the request closes, and so does the episode.
    api["open"] = {}
    assert needs_you_notify.sync_once() == {"opened": 0, "closed": 1}
    assert _needs_you_rows() == []


def test_a_question_request_is_announced_as_a_question(world, pushes, api):
    world["cards"] = [_card(A, flagged=False)]
    api["open"] = {A: {"kind": "question", "since": None}}
    needs_you_notify.sync_once()
    assert _needs_you_rows()[0]["reason"] == notifications.KIND_REASON["question"]


def test_an_unreadable_live_session_keeps_its_episode_and_holds_up_no_other(world, pushes, api):
    world["cards"] = [_card(A, flagged=False), _card(B, flagged=False)]
    api["open"] = {A: {"kind": "approval", "since": None}}
    needs_you_notify.sync_once()
    assert [r["session_id"] for r in _needs_you_rows()] == [A]
    # A's journal cannot be read now, and B opens a request meanwhile.
    api["open"] = {B: {"kind": "approval", "since": None}}
    api["unknown"] = {A}
    assert needs_you_notify.sync_once() == {"opened": 1, "closed": 0}
    assert sorted(r["session_id"] for r in _needs_you_rows()) == [A, B]
    # Read again and settled: now it closes.
    api["unknown"] = set()
    assert needs_you_notify.sync_once() == {"opened": 0, "closed": 1}


def test_live_api_requests_reads_only_running_sessions(monkeypatch):
    from agent_sessions import native_runtime

    reads: list[tuple[str, str]] = []
    snaps = {
        "a": {"pending_requests": [{"kind": "command"}], "turns": []},
        "q": {"pending_requests": [{"kind": "AskUserQuestion"}], "turns": []},
        "idle": {"pending_requests": [], "turns": []},
    }

    def snap(engine, sid, live_text):
        reads.append((engine, sid))
        if sid == "broken":
            raise OSError("journal unreadable")
        return snaps[sid]

    monkeypatch.setattr(
        native_runtime,
        "running_session_keys",
        lambda: {"claude-api:a", "claude-api:q", "claude-api:idle", "claude-api:broken"},
    )
    monkeypatch.setattr(native_runtime, "_snapshot_sync", snap)
    found, unknown = pulse_routes.live_api_requests(strict=True)
    assert found == {
        # No projection for a request that does not name itself (#2767: id, turn, digest).
        "claude-api:a": {"kind": "approval", "since": None, "request": None},
        "claude-api:q": {"kind": "question", "since": None, "request": None},
    }
    assert unknown == {"claude-api:broken"}
    # One snapshot per running session, nothing else.
    assert len(reads) == 4
    # Fail-soft (the Ask page's read): unreadable is simply absent.
    assert pulse_routes.live_api_requests(strict=False)[1] == set()


# ── the decision signal ──────────────────────────────────────────────────────────────────────


def _binding(key="claude-api:00000000-0000-4000-8000-000000000001"):
    from agent_sessions import native_ipc

    return native_ipc.Binding(
        session_key=key,
        worker_id="00000000-0000-4000-8000-0000000000aa",
        connection_id="00000000-0000-4000-8000-0000000000bb",
        adapter="claude-stream-json",
    )


def test_only_decision_events_touch_the_signal(tmp_path, monkeypatch):
    calls: list[Path] = []
    monkeypatch.setattr(native_journal, "_transaction", lambda root, sid, update: 7)
    monkeypatch.setattr(native_journal, "signal", lambda root: calls.append(root))
    monkeypatch.setattr(native_journal.native_ipc, "normalize_event", lambda e: e)
    text = {"kind": "text", "data": {}}
    approval = {"kind": "approval", "data": {}}
    assert native_journal.append_events(tmp_path, _binding(), [text]) == 7
    assert calls == []
    for kind in sorted(native_journal.SIGNAL_KINDS):
        native_journal.append_events(tmp_path, _binding(), [text, {"kind": kind, "data": {}}])
    assert calls == [tmp_path] * len(native_journal.SIGNAL_KINDS)
    del approval


def test_the_signal_is_a_private_file_whose_stamp_moves(tmp_path):
    assert native_journal.signal_stamp(tmp_path) is None
    native_journal.signal(tmp_path)
    first = native_journal.signal_stamp(tmp_path)
    assert first is not None
    assert (native_journal.signal_path(tmp_path).stat().st_mode & 0o777) == 0o600
    assert native_journal.signal_path(tmp_path).read_bytes() == b""  # a stamp, never text
    time.sleep(0.01)
    native_journal.signal(tmp_path)
    assert native_journal.signal_stamp(tmp_path) != first


def test_the_signal_never_follows_a_symlink(tmp_path):
    target = tmp_path / "elsewhere"
    target.write_text("keep")
    native_journal.signal_path(tmp_path).symlink_to(target)
    native_journal.signal(tmp_path)  # refused quietly: a wake hint is best-effort
    assert target.read_text() == "keep"


def test_a_store_seen_for_the_first_time_is_not_a_change():
    assert not needs_you_notify.signal_changed({}, {"r": 5})
    assert not needs_you_notify.signal_changed({"r": 5}, {"r": 5})
    assert needs_you_notify.signal_changed({"r": 5}, {"r": 6})
    assert needs_you_notify.signal_changed({"r": None}, {"r": 6})  # appeared in a watched store


def test_a_moved_signal_pokes_the_sync_within_a_poll(tmp_path, monkeypatch):
    pokes: list[float] = []
    monkeypatch.setattr(needs_you_notify, "SIGNAL_POLL_S", 0.02)
    monkeypatch.setattr(needs_you_notify, "_signal_roots", lambda: [tmp_path])
    monkeypatch.setattr(needs_you_notify, "poke", lambda: pokes.append(time.monotonic()))

    async def go():
        task = asyncio.create_task(needs_you_notify.watch_signals())
        await asyncio.sleep(0.1)
        assert pokes == []  # nothing moved yet
        touched = time.monotonic()
        native_journal.signal(tmp_path)
        for _ in range(100):
            if pokes:
                break
            await asyncio.sleep(0.01)
        task.cancel()
        return touched

    touched = asyncio.run(go())
    assert pokes and pokes[0] - touched < 0.5


# ── no lost wakeup ───────────────────────────────────────────────────────────────────────────


def test_a_poke_during_an_active_pass_buys_exactly_one_follow_up_pass(monkeypatch):
    runs: list[float] = []
    monkeypatch.setattr(needs_you_notify, "INTERVAL_S", 5.0)

    def sync():
        runs.append(time.monotonic())
        if len(runs) == 1:
            # Two pokes while the first pass runs: one follow-up, not two, and not none.
            needs_you_notify.poke()
            needs_you_notify.poke()
            time.sleep(0.05)
        return {}

    monkeypatch.setattr(needs_you_notify, "sync_once", sync)

    async def go():
        needs_you_notify._loop = asyncio.get_running_loop()
        needs_you_notify._wake = asyncio.Event()
        task = asyncio.create_task(needs_you_notify._sync_forever())
        await asyncio.sleep(0.6)
        task.cancel()

    try:
        asyncio.run(go())
    finally:
        needs_you_notify._loop = needs_you_notify._wake = None
    assert len(runs) == 2
    assert runs[1] - runs[0] < 0.5


# ── the long-poll ────────────────────────────────────────────────────────────────────────────


@pytest.fixture
def client(auth_cfg, monkeypatch):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    monkeypatch.setattr(pulse_routes, "NOTIFY_WAIT_STEP_S", 0.02)
    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert r.status_code == 303
    return c


def test_the_bell_read_carries_its_version(client):
    r = client.get("/api/pulse/notifications")
    assert r.status_code == 200
    assert r.json()["version"] == notifications.store_version()


def test_a_waiting_read_answers_after_its_wait_when_nothing_changes(client):
    since = client.get("/api/pulse/notifications").json()["version"]
    t0 = time.monotonic()
    r = client.get("/api/pulse/notifications", params={"wait": 0.3, "since": since})
    took = time.monotonic() - t0
    assert r.status_code == 200 and 0.25 <= took < 3
    assert r.json()["version"] == since


def test_a_waiting_read_answers_as_soon_as_the_store_changes(client):
    since = client.get("/api/pulse/notifications").json()["version"]

    def write():
        time.sleep(0.2)
        notifications.add(title="t", project="p", session_id=A, engine="claude", reason="r")

    threading.Thread(target=write, daemon=True).start()
    t0 = time.monotonic()
    r = client.get("/api/pulse/notifications", params={"wait": 20, "since": since})
    took = time.monotonic() - t0
    assert took < 3, took
    assert r.json()["version"] != since


def test_a_stale_version_answers_at_once(client):
    t0 = time.monotonic()
    client.get("/api/pulse/notifications", params={"wait": 20, "since": "stale"})
    assert time.monotonic() - t0 < 10  # never the 20 s wait; slack for a loaded runner


def test_the_wait_is_capped(client, monkeypatch):
    monkeypatch.setattr(pulse_routes, "NOTIFY_WAIT_MAX_S", 0.2)
    since = client.get("/api/pulse/notifications").json()["version"]
    t0 = time.monotonic()
    client.get("/api/pulse/notifications", params={"wait": 999, "since": since})
    assert time.monotonic() - t0 < 2


# ── end to end ───────────────────────────────────────────────────────────────────────────────


def _row_within(budget: float) -> float | None:
    t0 = time.monotonic()
    while time.monotonic() - t0 < budget:
        if _needs_you_rows():
            return time.monotonic() - t0
        time.sleep(0.02)
    return None


def test_request_open_reaches_the_bell_within_the_budget(world, pushes, api, tmp_path, monkeypatch):
    """Own sessions, a room's bot (`room_bots.bind` binds an API session of THIS instance) and the
    owner side of a paired share all run here: one worker, journal and signal path, so this one
    path covers them. The RECEIVER side of a paired share is not this producer's: the owner's
    hint runs `federation.inbox.check`, which writes its bell row at once, and a waiting bell
    read wakes on any store write (`test_a_waiting_read_answers_as_soon_as_the_store_changes`)."""
    world["cards"] = [_card(A, flagged=False)]
    monkeypatch.setenv("AGENT_SESSIONS_NEEDS_YOU_LOOP", "1")
    monkeypatch.setattr(needs_you_notify, "SIGNAL_POLL_S", 0.05)
    monkeypatch.setattr(
        needs_you_notify, "INTERVAL_S", 60.0
    )  # the interval must not be what lands it
    monkeypatch.setattr(needs_you_notify, "_signal_roots", lambda: [tmp_path])
    took: dict = {}

    async def go():
        runner = asyncio.create_task(needs_you_notify.run())
        await asyncio.sleep(0.3)  # the first pass has run; the signal has been seen once
        assert _needs_you_rows() == []
        # The worker journals the request and touches the signal.
        api["open"] = {A: {"kind": "approval", "since": time.time()}}
        native_journal.signal(tmp_path)
        took["s"] = await asyncio.to_thread(_row_within, BUDGET_S)
        runner.cancel()
        await asyncio.gather(runner, return_exceptions=True)

    try:
        asyncio.run(go())
    finally:
        needs_you_notify._loop = needs_you_notify._wake = None
    assert took["s"] is not None and took["s"] < BUDGET_S, took


def test_a_request_opening_DURING_a_sync_lands_on_the_follow_up_pass(
    world, pushes, api, tmp_path, monkeypatch
):
    world["cards"] = [_card(A, flagged=False)]
    monkeypatch.setenv("AGENT_SESSIONS_NEEDS_YOU_LOOP", "1")
    monkeypatch.setattr(needs_you_notify, "SIGNAL_POLL_S", 0.05)
    monkeypatch.setattr(needs_you_notify, "INTERVAL_S", 60.0)
    monkeypatch.setattr(needs_you_notify, "_signal_roots", lambda: [tmp_path])
    # Pass 2 READS the live requests before the request opens, then stalls: its result is stale.
    read = pulse_routes.live_api_requests
    in_pass = threading.Event()
    release = threading.Event()
    calls = {"n": 0}

    def slow(strict=False):
        calls["n"] += 1
        seen = read(strict)
        if calls["n"] == 2:
            in_pass.set()
            release.wait(2)  # the request opens while THIS pass holds its stale read
        return seen

    monkeypatch.setattr(pulse_routes, "live_api_requests", slow)
    took: dict = {}

    async def go():
        runner = asyncio.create_task(needs_you_notify.run())
        await asyncio.sleep(0.3)
        needs_you_notify.poke()  # pass 2 starts and blocks
        await asyncio.to_thread(in_pass.wait, 2)
        api["open"] = {A: {"kind": "approval", "since": time.time()}}
        native_journal.signal(tmp_path)
        await asyncio.sleep(0.2)  # the watcher pokes while pass 2 is still running
        release.set()
        took["s"] = await asyncio.to_thread(_row_within, BUDGET_S)
        runner.cancel()
        await asyncio.gather(runner, return_exceptions=True)

    try:
        asyncio.run(go())
    finally:
        needs_you_notify._loop = needs_you_notify._wake = None
    assert took["s"] is not None and took["s"] < BUDGET_S
    assert calls["n"] >= 3  # pass 2 read before the request; the follow-up pass found it
