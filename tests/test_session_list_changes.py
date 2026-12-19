"""Cross-device sidebar refreshes after durable in-app writes (#2751)."""

from __future__ import annotations

import asyncio
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

# ruff: noqa: F811 — isolated fixtures imported below are requested by name
from agent_sessions import chat_store, engines, notifications, session_list_changes
from agent_sessions.routes import pulse
from test_chat_agent import ENGINE, client, configure, endpoint  # noqa: F401 — fixtures
from test_native_runtime import ENGINES, host, ident, project  # noqa: F401 — fixtures
from test_scan_cache import _login


def _bell(device, **params):
    response = device.get("/api/pulse/notifications", params=params)
    assert response.status_code == 200
    return response.json()


def _rows(device):
    response = device.get("/api/sessions")
    assert response.status_code == 200
    return {r["id"]: r for r in response.json()["sessions"]}


@pytest.mark.parametrize("native", [False, True])
def test_warm_sidebar_sees_create_and_first_question(host, project, client, auth_cfg, native):
    # The normal fixture disables the cache: explicitly exercise a warm walk on the second device.
    engines.set_scan_cache_ttl(60)
    observer = TestClient(client.app, base_url="https://testserver")
    _login(observer, auth_cfg)
    if native:
        engine, create = ENGINES["codex"], "/api/structured/sessions"
        # The scripted worker fixture serves several clients from one root. Attach discovery
        # only to the client under test, as the real roster does for each separate store.
        engines.get(engine).attach_kind(chat_store.ChatStoreKind())
        extra = {"operation_id": ident()}
    else:
        configure()
        engine, create, extra = ENGINE, "/api/chat/new", {}
    body = {"engine": engine, "cwd": str(project), **extra}
    before = _bell(observer)
    initial = _rows(observer)
    bad = client.post(create, json={**body, "cwd": "relative"})
    assert bad.status_code == 422
    assert _bell(observer) == before
    created = client.post(create, json=body)
    assert created.status_code == 201, created.text
    key = created.json()["session_key" if native else "id"]
    try:
        assert key not in initial
        row = _rows(observer)[key]
        assert not row["first_user_message"]
        version = _bell(observer)["sessions_version"]
        assert version > before["sessions_version"]
        if native:
            assert client.post(create, json=body).status_code == 201
            assert _bell(observer)["sessions_version"] == version
            url = f"/api/structured/sessions/{key}/turns"
            turn = {"operation_id": ident(), "text": "first question"}
        else:
            url = f"/api/chat/{key}/messages"
            turn = {"turn_id": ident(), "text": "first question"}
        assert client.post(url, json={**turn, "text": ""}).status_code == 422
        assert _bell(observer)["sessions_version"] == version
        sent = client.post(url, json=turn)
        assert sent.status_code in (200, 202), sent.text
        latest = _bell(observer)
        assert re.fullmatch("[0-9a-f]{16}", latest["sessions_version"])
        assert latest["sessions_version"] > version
        assert latest["version"] == notifications.store_version() == before["version"]
        assert latest["notifications"] == before["notifications"]
        assert latest["unread"] == before["unread"]
        refreshed = _rows(observer)[key]
        assert refreshed["first_user_message"] == turn["text"]
        assert refreshed["last_mtime"] >= row["last_mtime"]
        # Neither the streamed reply, completion, observing it nor replaying the same turn
        # should cause another discovery walk.
        view = f"/api/structured/sessions/{key}" if native else f"/api/chat/{key}"
        for _ in range(200):
            current = client.get(view).json()["turns"][0]
            if current.get("state") == "completed" or current.get("status") == "done":
                break
            time.sleep(0.05)
        assert current["reply"] == ("echo:first question" if native else "hello")
        assert client.post(url, json=turn).status_code in (200, 202)
        assert _bell(observer)["sessions_version"] == latest["sessions_version"]
    finally:
        if native:
            client.post(f"/api/structured/sessions/{key}/stop")


def test_a_write_racing_the_first_bell_read_wakes_the_next_wait(client, monkeypatch):
    before = session_list_changes.version()
    original = notifications.listing

    def change_during_listing():
        session_list_changes.publish()
        return original()

    monkeypatch.setattr(notifications, "listing", change_during_listing)
    baseline = _bell(client)
    assert baseline["sessions_version"] == before
    monkeypatch.setattr(notifications, "listing", original)

    # A stale session cursor ends the wait without a sleep even when the bell itself is quiet.
    async def should_not_wait(_):
        pytest.fail("the change racing the baseline was missed")

    monkeypatch.setattr(pulse.Request, "is_disconnected", should_not_wait)
    fresh = _bell(client, wait=1, since=baseline["version"], sessions_since=before)
    assert fresh["sessions_version"] > before
    assert fresh["version"] == baseline["version"]


def test_a_change_during_discovery_disqualifies_the_walk_for_later_callers(monkeypatch):
    engines.set_scan_cache_ttl(60)
    initial = session_list_changes.version()
    walking, release = threading.Event(), threading.Event()
    calls = []

    def walk():
        calls.append(True)
        if len(calls) == 1:
            walking.set()
            assert release.wait(5)
        return []

    monkeypatch.setattr(engines, "scan_all", walk)
    ready = threading.Barrier(4)

    def observer():
        ready.wait(timeout=5)
        return engines.scan_all_cached()

    with ThreadPoolExecutor(max_workers=4) as pool:
        started = pool.submit(engines.scan_all_cached)
        try:
            assert walking.wait(5)
            for _ in range(10):
                session_list_changes.publish()
            assert session_list_changes.version() > initial
            readers = [pool.submit(observer) for _ in range(3)]
            ready.wait(timeout=5)
        finally:
            release.set()
        started.result(timeout=5)
        for reader in readers:
            assert reader.result(timeout=5) == []
    engines.scan_all_cached()
    latest = session_list_changes.version()
    engines.invalidate_scan_cache()
    assert len(calls) == 2  # one new walk, then warm again
    assert session_list_changes.version() == latest


def test_matching_cursor_wakes_on_a_threaded_write_without_changing_the_bell(client, monkeypatch):
    before = _bell(client)
    checks = []

    async def while_waiting(_):
        checks.append(True)
        if len(checks) == 1:
            await asyncio.to_thread(session_list_changes.publish)
        return len(checks) > 1  # stop a broken waiter on a second pass

    monkeypatch.setattr(pulse.Request, "is_disconnected", while_waiting)
    monkeypatch.setattr(pulse, "NOTIFY_WAIT_STEP_S", 0.001)
    fresh = _bell(
        client, wait=10, since=before["version"], sessions_since=before["sessions_version"]
    )
    assert len(checks) == 1
    assert fresh["sessions_version"] > before["sessions_version"]
    assert {**before, "sessions_version": fresh["sessions_version"]} == fresh


def test_an_older_process_or_unrecognized_cursor_does_not_wake_the_bell(client, monkeypatch):
    monkeypatch.setattr(session_list_changes, "_latest", 1)
    before = _bell(client)
    checks = []

    async def disconnect(_):
        checks.append(True)
        return True

    monkeypatch.setattr(pulse.Request, "is_disconnected", disconnect)
    for params in ({}, {"sessions_since": "0000000000000002"}, {"sessions_since": "bad"}):
        checks.clear()
        assert _bell(client, wait=10, since=before["version"], **params) == before
        assert checks  # held until disconnect, not an instant answer on each process switch


def test_publishing_is_ordered_after_invalidation_and_does_not_break_committed_writes(monkeypatch):
    before = session_list_changes.version()

    observed = []

    def failed():
        observed.append(session_list_changes.version())
        raise OSError("no hint")

    with monkeypatch.context() as patch:
        patch.setattr(engines, "invalidate_scan_cache", failed)
        session_list_changes.publish()
    assert observed == [before]
    assert session_list_changes.version() == before
