"""Needs-you reads a running API session again only when something in it changed (#2821).

`routes.pulse.live_api_requests` took one whole snapshot per running session on every read, for the
list, HQ's `needs_you` and the bell's sync alike. It keeps an unchanged session's answer now
(`native_runtime.requests_mark`), and must never keep a wrong one."""

from __future__ import annotations

import asyncio

import pytest

from agent_sessions import native_runtime
from agent_sessions import structured_runtime as runtime
from agent_sessions.routes import pulse as pulse_routes
from test_native_runtime import (  # noqa: F401 — fixtures
    ENGINES,
    host,
    ident,
    pending,
    project,
    settle,
)


@pytest.fixture
def reads(monkeypatch):
    """The sessions `live_api_requests` took a snapshot of, in order."""
    pulse_routes._API_REQUESTS.clear()
    seen: list[str] = []
    real = native_runtime._snapshot_sync

    def counted(engine_id, session_id, live_text=False):
        seen.append(f"{engine_id}:{session_id}")
        return real(engine_id, session_id, live_text)

    def read(strict=True):
        with monkeypatch.context() as m:
            m.setattr(native_runtime, "_snapshot_sync", counted)
            seen.clear()
            found, unknown = pulse_routes.live_api_requests(strict)
        return found, unknown, list(seen)

    yield read
    pulse_routes._API_REQUESTS.clear()


async def _session(project) -> str:  # noqa: F811
    made = await runtime.create_session(ENGINES["claude"], str(project), operation_id=ident())
    key = made["session_key"]
    # The worker journals its first memory reading on its own, some time after the session is up.
    # Landing between two reads it is a change like any other, so it must be in before the first.
    for _ in range(400):
        page = await runtime.events(key, after=0)
        if any(e.get("kind") == "memory_pressure" for e in page["events"]):
            return key
        await asyncio.sleep(0.05)
    raise AssertionError("the worker never journaled its first memory reading")


@pytest.mark.anyio
async def test_only_a_session_that_changed_is_read_again(host, project, reads):  # noqa: F811
    idle, asks = await _session(project), await _session(project)
    done = ident()
    await runtime.submit_turn(idle, operation_id=done, text="hi")
    await settle(idle, done)
    found, unknown, read = reads()
    assert (found, unknown, sorted(read)) == ({}, set(), sorted([idle, asks]))
    assert reads() == ({}, set(), [])

    # A request opens: that session is read, the idle one is not, and the answer is then kept.
    turn = ident()
    await runtime.submit_turn(asks, operation_id=turn, text="APPROVE")
    request = (await pending(asks))["pending_requests"][0]
    found, _, read = reads()
    assert list(found) == [asks] and found[asks]["kind"] == "approval" and read == [asks]
    kept, _, read = reads()
    assert kept == found and read == []
    kept[asks]["request"] = "changed by a caller"  # its own copy
    assert reads()[0] == found

    # Decided: gone on the next read, never kept open.
    await runtime.decide(
        asks,
        decision_id=ident(),
        turn_id=turn,
        request_id=request["request_id"],
        decision="approve",
        user="alice",
    )
    await settle(asks, turn)
    found, _, read = reads()
    assert found == {} and read == [asks]

    # A session that no longer runs is forgotten.
    await runtime.stop(asks)
    assert reads()[0] == {} and set(pulse_routes._API_REQUESTS) == {idle}


@pytest.mark.anyio
async def test_an_answer_that_did_not_see_the_worker_is_never_kept(
    host,  # noqa: F811
    project,  # noqa: F811
    reads,
    monkeypatch,
):
    """One failed `/proc` read inside the snapshot hides every open request. Kept, it would hide
    them until the journal moved again, which an agent waiting for an answer never does."""
    key = await _session(project)
    turn = ident()
    await runtime.submit_turn(key, operation_id=turn, text="APPROVE")
    await pending(key)
    monkeypatch.setattr(native_runtime, "running_session_keys", lambda: {key})
    with monkeypatch.context() as m:
        m.setattr(native_runtime, "_live_worker", lambda _sid: None)
        assert reads()[0] == {}
    found, _, read = reads()
    assert list(found) == [key] and read == [key]


@pytest.mark.anyio
async def test_a_record_written_during_the_read_is_read_again(
    host,  # noqa: F811
    project,  # noqa: F811
    reads,
    monkeypatch,
):
    """The mark is taken before the snapshot: what lands in between is never taken as read."""
    key = await _session(project)
    marks = iter([("before",), ("after",), ("after",)])
    monkeypatch.setattr(native_runtime, "requests_mark", lambda *_: next(marks))
    assert reads()[2] == [key]
    assert reads()[2] == [key]
    assert reads()[2] == []


def test_an_unreadable_session_has_no_mark(host):  # noqa: F811
    assert native_runtime.requests_mark(ENGINES["claude"], ident()) is None
