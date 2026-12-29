"""#2620: a stranded unbound ownership reservation is recovered, and candidate processes that
write no history are not refused by one.

The live case: a Claude create reserved, then its bind failed before the #2565 rollback existed.
The record was closed with no worker, no generation and no turn, but its pending row stayed and
refused every candidate launch for `~/.claude` (Add-agent verification, sign-in and the nightly
update check) indefinitely.
"""

from __future__ import annotations

import threading
import time

import pytest

from agent_sessions import native_journal, native_ownership, native_runtime, native_state
from agent_sessions import structured_runtime as runtime
from agent_sessions.plugins import storage
from test_native_runtime import ENGINES, host, ident, project  # noqa: F401 — fixtures


def _engine():
    from agent_sessions import engines

    return engines.get("claude")


def _source_pending() -> bool:
    try:
        native_ownership.check_console(_engine(), f"new-{ident()}")
    except native_ownership.OwnershipError as exc:
        assert exc.code == "pending"
        return True
    return False


async def _stranded_claude_create(where, monkeypatch) -> tuple[str, str]:
    """Reproduce the live leak: Claude's bind fails right after its reserve, and the rollback's
    discharge does not happen (the pre-#2565 release had none)."""

    def bind_fails(*args, **kwargs):
        raise native_ownership.OwnershipError("busy", "native binding refused: synthetic")

    real_bind, real_discharge = native_ownership.bind, native_ownership.discharge
    monkeypatch.setattr(native_ownership, "bind", bind_fails)
    monkeypatch.setattr(native_ownership, "discharge", lambda *a, **kw: False)
    session_id = ident()
    try:
        with pytest.raises(Exception):  # noqa: B017 — how the refusal surfaces is not this test's
            await runtime.create_session(ENGINES["claude"], str(where), operation_id=session_id)
    finally:
        # Never `monkeypatch.undo()` here: it would also undo the `host` fixture's isolation.
        monkeypatch.setattr(native_ownership, "bind", real_bind)
        monkeypatch.setattr(native_ownership, "discharge", real_discharge)
    key = f"{ENGINES['claude']}:{session_id}"
    assert native_ownership.lookup(key) is not None
    assert native_ownership.lookup(key).state == "pending"
    return session_id, key


def _settle_as_live_record(session_id: str) -> dict:
    """The live record's shape: closed, no worker, never launched (the stop path ran)."""
    with native_state.session_lock(session_id):
        record = native_state.read_session(session_id)
        record["closed"] = True
        record["workers"] = []
        record.pop("launch", None)
        native_state.write_session(session_id, record)
    return record


@pytest.mark.anyio
async def test_a_closed_never_launched_claude_create_is_recovered_by_reconciliation(
    host,  # noqa: F811
    project,  # noqa: F811
    monkeypatch,
):
    session_id, key = await _stranded_claude_create(project, monkeypatch)
    _settle_as_live_record(session_id)
    assert _source_pending()

    assert (ENGINES["claude"], session_id) in native_runtime._stranded_reservations()[0]
    await native_runtime.reconcile_launches()

    assert native_ownership.lookup(key) is None
    assert not _source_pending()
    # Idempotent: nothing is left to find.
    assert native_runtime._stranded_reservations() == ([], 0)
    await native_runtime.reconcile_launches()


@pytest.mark.anyio
@pytest.mark.parametrize(
    "unsafe",
    ["worker", "starting", "ready", "open", "submit", "corrupt-journal", "other-key"],
)
async def test_a_reservation_that_is_not_provably_unused_is_kept(
    host,  # noqa: F811
    project,  # noqa: F811
    monkeypatch,
    unsafe,
):
    session_id, key = await _stranded_claude_create(project, monkeypatch)
    record = _settle_as_live_record(session_id)
    with native_state.session_lock(session_id):
        record = native_state.read_session(session_id)
        if unsafe == "worker":
            record["workers"] = [ident()]
        elif unsafe in ("starting", "ready"):
            record["launch"] = {"gen": ident(), "state": unsafe, "since": time.time()}
        elif unsafe == "open":
            record["closed"] = False  # never settled: could still be brought up
        elif unsafe == "other-key":
            record["session_key"] = f"{ENGINES['claude']}:{ident()}"
        native_state.write_session(session_id, record)
    prov = native_runtime._api_provider(ENGINES["claude"])
    jroot = native_runtime._journal_root(prov)
    if unsafe == "submit":
        from agent_sessions import native_ipc

        binding = native_ipc.Binding(
            session_key=key, worker_id=ident(), connection_id=ident(), adapter="claude-stream-json"
        )
        native_journal.claim(
            jroot,
            {
                **binding.envelope("request"),
                "request_id": ident(),
                "action": "submit",
                "params": {
                    "operation_id": ident(),
                    "expected_revision": 1,
                    "text": "hi",
                    "context": {},
                },
            },
        )
    if unsafe == "corrupt-journal":
        jroot.mkdir(parents=True, exist_ok=True)
        (jroot / f"{session_id}.jsonl").write_text("{corrupt-jsonl\n")

    native_runtime._recover_reservation(ENGINES["claude"], session_id)
    await native_runtime.reconcile_launches()
    assert native_ownership.lookup(key) is not None
    assert native_ownership.lookup(key).state == "pending"


@pytest.mark.anyio
async def test_a_missing_or_corrupt_record_keeps_its_reservation(
    host,  # noqa: F811
    project,  # noqa: F811
    monkeypatch,
):
    session_id, key = await _stranded_claude_create(project, monkeypatch)
    path = native_state.root() / f"{session_id}.json"
    path.write_text("{not json")
    native_state._READ_CACHE.clear()
    found, unreadable = native_runtime._stranded_reservations()
    assert found == [] and unreadable == 1
    assert native_runtime._recover_reservation(ENGINES["claude"], session_id) is False
    path.unlink()
    native_state._READ_CACHE.clear()
    assert native_runtime._stranded_reservations()[0] == []
    assert native_runtime._recover_reservation(ENGINES["claude"], session_id) is False
    assert native_ownership.lookup(key).state == "pending"


@pytest.mark.anyio
async def test_a_bound_row_is_never_a_candidate(host, project, monkeypatch):  # noqa: F811
    session_id, key = await _stranded_claude_create(project, monkeypatch)
    record = _settle_as_live_record(session_id)
    with storage.locked("launch", wait=30):
        native_ownership.bind(
            key,
            operation_id=session_id,
            owner_token=record["owner_token"],
            native_id=record["native_id"],
        )
    assert native_ownership.lookup(key).state == "bound"
    assert key not in native_ownership.pending_keys()
    assert native_runtime._stranded_reservations() == ([], 0)
    native_runtime._recover_reservation(ENGINES["claude"], session_id)
    assert native_ownership.lookup(key).state == "bound"


@pytest.mark.anyio
async def test_a_record_reopened_between_scan_and_lock_keeps_its_reservation(
    host,  # noqa: F811
    project,  # noqa: F811
    monkeypatch,
):
    """Scan → lock race (Hermes on #2620): the scan sees a settled record, then a restarted
    create reopens it before recovery takes the session lock. The re-read under the lock wins."""
    session_id, key = await _stranded_claude_create(project, monkeypatch)
    _settle_as_live_record(session_id)
    assert (ENGINES["claude"], session_id) in native_runtime._stranded_reservations()[0]
    with native_state.session_lock(session_id):
        record = native_state.read_session(session_id)
        record["closed"] = False
        record["launch"] = {"gen": ident(), "state": "starting", "since": time.time()}
        native_state.write_session(session_id, record)
    assert native_runtime._recover_reservation(ENGINES["claude"], session_id) is False
    assert native_ownership.lookup(key).state == "pending"


def _hold(lock_cm, release: threading.Event, held: threading.Event):
    with lock_cm:
        held.set()
        release.wait(30)


@pytest.mark.anyio
@pytest.mark.parametrize("which", ["session", "launch"])
async def test_a_busy_lock_skips_the_row_without_waiting(
    host,  # noqa: F811
    project,  # noqa: F811
    monkeypatch,
    which,
):
    session_id, key = await _stranded_claude_create(project, monkeypatch)
    _settle_as_live_record(session_id)
    release, held = threading.Event(), threading.Event()
    cm = (
        native_state.session_lock(session_id)
        if which == "session"
        else storage.locked("launch", wait=5)
    )
    holder = threading.Thread(target=_hold, args=(cm, release, held))
    holder.start()
    try:
        assert held.wait(5)
        began = time.monotonic()
        assert native_runtime._recover_reservation(ENGINES["claude"], session_id) is False
        assert time.monotonic() - began < native_runtime.RECOVERY_LOCK_WAIT + 2
        assert native_ownership.lookup(key).state == "pending"
    finally:
        release.set()
        holder.join(10)
    # The next pass, with the lock free, recovers it.
    assert native_runtime._recover_reservation(ENGINES["claude"], session_id) is True
    assert native_ownership.lookup(key) is None


@pytest.mark.anyio
async def test_many_pending_rows_and_one_contended_session_stay_bounded(
    host,  # noqa: F811
    project,  # noqa: F811
    monkeypatch,
):
    """Pass cost (Hermes on #2620): many stranded rows plus one contended session finish within
    a bounded time, the contended row is skipped, and an unrelated launch can take the launch
    lock while the pass runs."""
    rows = []
    for _ in range(25):
        session_id, key = await _stranded_claude_create(project, monkeypatch)
        _settle_as_live_record(session_id)
        rows.append((session_id, key))
    contended_id, contended_key = rows[0]
    release, held = threading.Event(), threading.Event()
    holder = threading.Thread(
        target=_hold, args=(native_state.session_lock(contended_id), release, held)
    )
    holder.start()
    waits: list[float] = []
    stop = threading.Event()

    def unrelated_launches():
        while not stop.is_set():
            began = time.monotonic()
            with storage.locked("launch", wait=10):
                waits.append(time.monotonic() - began)
            time.sleep(0.01)

    launcher = threading.Thread(target=unrelated_launches)
    try:
        assert held.wait(5)
        launcher.start()
        began = time.monotonic()
        await native_runtime.reconcile_launches()
        elapsed = time.monotonic() - began
    finally:
        stop.set()
        release.set()
        holder.join(10)
        launcher.join(15)
    assert elapsed < 20, f"recovery pass took {elapsed:.1f}s"
    assert waits and max(waits) < 2, f"an unrelated launch waited {max(waits):.2f}s"
    assert native_ownership.lookup(contended_key).state == "pending"
    assert all(native_ownership.lookup(key) is None for _, key in rows[1:])
    await native_runtime.reconcile_launches()
    assert native_ownership.lookup(contended_key) is None
