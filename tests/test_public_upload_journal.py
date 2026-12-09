# ruff: noqa: F811 — pytest fixtures imported from the neighbour suites
"""#2561 — a public upload's install is journaled before it happens, so cleanup always finds it.

The public upload route installs the file and books it in one step under the link's fence. Before
#2561 the install came first and the booking second: a store error or a crash between the two left
a file no row named, outside every sweep and the link's byte budget. Now the slot's OWNED name
(derived from its own id) is journaled onto the pending row first, then the file is linked under
exactly that name, then booked. A journaled slot that is never booked goes through dropping →
delete → confirm (`public_uploads.drop_journaled`), keeping its bytes and its place until the
delete is confirmed.

Each regression asserts what is on disk, the link's retained bytes and the slot's row at the
boundary it names. The HTTP ones run the real app (`test_share_api`'s fixtures).
"""

from __future__ import annotations

import asyncio
import contextlib
import sqlite3
import threading
import time
import uuid

import pytest

from agent_sessions import public_uploads, shares
from agent_sessions.routes import public_api
from agent_sessions.routes import upload as upload_routes
from test_native_runtime import host, project  # noqa: F401 — fixtures
from test_share_api import _session, _visitor, anyio_backend, env  # noqa: F401 — fixtures

TEXT = b"line one\nline two\n"
TTL = shares.PENDING_UPLOAD_TTL_S


def _on_disk() -> set[str]:
    """Every stored upload file (staging files aside)."""
    return {
        p.name
        for p in upload_routes.ensure_uploads_dir().iterdir()
        if not p.name.startswith(".staging-")
    }


def _rows(st: shares.ShareStore, share_id: str) -> list[dict]:
    with sqlite3.connect(st._path or shares.db_path()) as con:
        con.row_factory = sqlite3.Row
        return [
            dict(r)
            for r in con.execute(
                "SELECT * FROM share_uploads WHERE share_id = ?",
                (share_id,),
            )
        ]


async def _upload(v) -> int | None:
    """POST one text file; the status, or None when the route raised (the test client re-raises
    an unhandled error instead of answering 500)."""
    try:
        r = await v.post(
            "/api/public/upload?name=notes.log",
            content=TEXT,
            headers={"Content-Type": "application/octet-stream"},
        )
    except Exception:  # noqa: BLE001 — an injected store error, raised through the client
        return None
    return r.status_code


async def _settled(pred, t: float = 5.0) -> None:
    """The route's cleanup runs in detached tasks: wait for it to land."""
    end = time.monotonic() + t
    while not pred():
        if time.monotonic() > end:
            raise AssertionError("timed out")
        await asyncio.sleep(0.02)


def _fill_raises(monkeypatch, st):
    def boom(*_a, **_k):
        raise sqlite3.OperationalError("disk I/O error")

    monkeypatch.setattr(st, "fill_upload", boom)


# ---- the boundaries, through the real route -------------------------------------------------


@pytest.mark.anyio
async def test_a_store_error_while_booking_leaves_no_file_and_gives_the_slot_back(
    env, host, project, monkeypatch
):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    before = _on_disk()
    _fill_raises(monkeypatch, st)
    async with contextlib.aclosing(v):
        status = await _upload(v)
    assert status is None or status >= 500
    await _settled(lambda: _rows(st, share.share_id) == [])
    assert _on_disk() == before  # the installed file was found and deleted
    assert st.retained_upload_bytes(share.share_id) == 0


@pytest.mark.anyio
async def test_a_crash_between_install_and_booking_is_found_by_the_sweep_after_a_restart(
    env, host, project, monkeypatch
):
    """The process dies after the link and before the booking: the handler's cleanup never runs.
    The durable store, reopened, still names the file, and the sweep deletes it."""
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    before = _on_disk()
    _fill_raises(monkeypatch, st)
    monkeypatch.setattr(public_api, "_release", lambda *_a, **_k: asyncio.sleep(0))  # the crash
    async with contextlib.aclosing(v):
        await _upload(v)
    (orphan,) = _on_disk() - before
    reopened = shares.ShareStore(st._path)
    (row,) = _rows(reopened, share.share_id)
    assert row["journal"] == orphan and row["stored"].startswith("pending:")
    assert reopened.retained_upload_bytes(share.share_id) == row["size"] > 0  # still charged
    assert reopened.held_uploads(share.share_id) == []  # never attachable
    assert public_uploads.sweep(reopened, now=time.time() + TTL + 1) == 1
    assert _on_disk() == before
    assert _rows(reopened, share.share_id) == []
    assert reopened.retained_upload_bytes(share.share_id) == 0


@pytest.mark.anyio
async def test_a_store_error_writing_the_journal_installs_nothing(env, host, project, monkeypatch):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    before = _on_disk()

    def boom(*_a, **_k):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(st, "journal_upload", boom, raising=False)
    async with contextlib.aclosing(v):
        status = await _upload(v)
    assert status is None or status >= 500
    await _settled(lambda: _rows(st, share.share_id) == [])
    assert _on_disk() == before


@pytest.mark.anyio
async def test_a_failed_delete_survives_a_restart_and_the_retry_confirms_it(
    env, host, project, monkeypatch
):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    before = _on_disk()
    _fill_raises(monkeypatch, st)
    real = upload_routes.remove_upload

    def fails(_stored):
        raise OSError(5, "injected")

    monkeypatch.setattr(upload_routes, "remove_upload", fails)
    async with contextlib.aclosing(v):
        await _upload(v)
    await _settled(lambda: any(r["dropping_at"] for r in _rows(st, share.share_id)))
    (orphan,) = _on_disk() - before
    (row,) = _rows(st, share.share_id)
    assert row["journal"] == orphan and row["dropped_at"] is None
    assert st.retained_upload_bytes(share.share_id) == row["size"] > 0  # not confirmed: charged
    assert st.held_uploads(share.share_id) == []
    monkeypatch.setattr(upload_routes, "remove_upload", real)
    reopened = shares.ShareStore(st._path)  # a restart
    assert public_uploads.sweep(reopened) == 1  # a dropping slot is retried at once
    assert _on_disk() == before and _rows(reopened, share.share_id) == []


@pytest.mark.anyio
async def test_an_install_refused_because_its_name_exists_spares_every_other_file(
    env, host, project, monkeypatch
):
    """Only this slot can own its journaled name, so a refused link (``FileExistsError``) never
    overwrites, and the slot's cleanup deletes only its own name: another upload's file in the
    same folder survives."""
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    other, _ = upload_routes.store_upload([b"someone else's"], "shared-file.log")

    def taken(_staged, _name):
        raise FileExistsError(17, "File exists")

    monkeypatch.setattr(upload_routes, "commit_staged_as", taken)
    async with contextlib.aclosing(v):
        status = await _upload(v)
    assert status == 409
    await _settled(lambda: _rows(st, share.share_id) == [])
    assert other.exists() and other.read_bytes() == b"someone else's"


@pytest.mark.anyio
async def test_a_real_file_already_at_the_owned_name_is_refused_and_cleaned_never_booked(
    env, host, project, monkeypatch
):
    """The accepted collision contract (#2561): a file already at the slot's owned name is never
    treated as installed. The name comes from the slot's own fresh id, so whatever is there can
    only be this slot's, and its bytes were never checked: the link refuses to replace it (409),
    nothing is booked, and the slot's journaled cleanup deletes that name and confirms it, freeing
    the slot and its charge. A real file this time, not a mocked ``FileExistsError``; an unrelated
    upload in the same folder is the control."""
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    other, _ = upload_routes.store_upload([b"someone else's"], "shared-file.log")
    real = public_uploads.owned_name
    squatted: list[str] = []

    def pre_existing(slot, kind, ext):
        name = real(slot, kind, ext)
        (upload_routes.ensure_uploads_dir() / name).write_bytes(b"not this upload's bytes")
        squatted.append(name)
        return name

    monkeypatch.setattr(public_uploads, "owned_name", pre_existing)
    async with contextlib.aclosing(v):
        status = await _upload(v)
    assert status == 409
    (name,) = squatted
    await _settled(lambda: _rows(st, share.share_id) == [])
    assert name not in _on_disk()  # deleted by the slot's cleanup, never booked
    assert st.held_uploads(share.share_id) == []
    assert st.retained_upload_bytes(share.share_id) == 0
    assert st.upload_state(share.share_id, name) is None
    assert other.exists() and other.read_bytes() == b"someone else's"


@pytest.mark.anyio
async def test_a_cleanup_parked_during_an_install_never_orphans_it(env, host, project, monkeypatch):
    """The link ends while an install is under way (journal written, link not yet made): the
    cleanup waits for the link's fence, and finds the upload booked (kept, its delete is the unsent
    path's) — never a file with no row."""
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    linking, go_on = threading.Event(), threading.Event()
    real = upload_routes.commit_staged_as

    def slow(staged, name):
        linking.set()
        assert go_on.wait(10)
        return real(staged, name)

    monkeypatch.setattr(upload_routes, "commit_staged_as", slow)
    async with contextlib.aclosing(v):
        up = asyncio.ensure_future(_upload(v))
        await asyncio.to_thread(linking.wait, 10)
        (row,) = _rows(st, share.share_id)
        assert row["journal"]  # journaled, not yet linked
        cleanup = asyncio.ensure_future(
            asyncio.to_thread(public_uploads.drop_link, st, share.share_id)
        )
        await asyncio.sleep(0.2)
        assert not cleanup.done()  # parked on the fence
        go_on.set()
        assert await up == 201
        await cleanup
    (row,) = _rows(st, share.share_id)
    assert row["journal"] is None and not row["stored"].startswith("pending:")
    assert row["stored"] in _on_disk() and st.held_uploads(share.share_id) == [row["stored"]]


@pytest.mark.anyio
async def test_a_booked_upload_keeps_no_journal(env, host, project):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    async with contextlib.aclosing(v):
        assert await _upload(v) == 201
    (row,) = _rows(st, share.share_id)
    assert row["journal"] is None and row["stored"] in _on_disk()
    assert st.held_uploads(share.share_id) == [row["stored"]]


# ---- the store: expiry, other links, eligibility, migration --------------------------------


def _journaled(st, share_id, *, file: bool = True) -> tuple[str, str]:
    slot = st.reserve_upload(share_id, 20, want=40, budget=1000)
    name = public_uploads.owned_name(slot, "file", ".log")
    assert st.journal_upload(share_id, slot, name)
    if file:
        (upload_routes.ensure_uploads_dir() / name).write_bytes(TEXT)
    return slot, name


@pytest.fixture
def two_links(tmp_path):
    now = [1_800_000_000.0]
    st = shares.ShareStore(tmp_path / "s.db", clock=lambda: now[0])
    a, _ = st.create(session_key="codex-api:a", kind="api", mode="send")
    b, _ = st.create(session_key="codex-api:b", kind="api", mode="send")
    return st, a.share_id, b.share_id, now


def test_a_new_reservation_after_expiry_keeps_every_links_journaled_slot(two_links):
    """The reservation's purge deletes only UNJOURNALED expired slots (no file can exist): a
    journaled one, of this link or another, keeps its row and charge for the sweep, which handles
    it under its own link's fence."""
    st, a, b, now = two_links
    slot_a, name_a = _journaled(st, a)
    slot_b, name_b = _journaled(st, b)
    bare = st.reserve_upload(a, 20)
    now[0] += TTL + 1
    assert st.reserve_upload(a, 20) is not None
    assert {r["stored"] for r in _rows(st, a)} >= {slot_a} and bare not in {
        r["stored"] for r in _rows(st, a)
    }
    (row_b,) = _rows(st, b)
    assert row_b["journal"] == name_b and row_b["dropping_at"] is None  # untouched
    assert st.retained_upload_bytes(b) == 40
    assert {name_a, name_b} <= _on_disk()


def test_the_sweep_drops_each_expired_journaled_slot_under_its_own_links_fence(
    two_links, monkeypatch
):
    st, a, b, now = two_links
    _journaled(st, a)
    _journaled(st, b, file=False)  # a crash after the journal, before the link: no file
    fenced: list[str] = []
    real = st.fence

    def fence(share_id):
        fenced.append(share_id)
        return real(share_id)

    monkeypatch.setattr(st, "fence", fence)
    assert public_uploads.sweep(st, now=now[0]) == 0  # not expired yet: an install may be running
    assert public_uploads.sweep(st, now=now[0] + TTL + 1) == 2
    assert sorted(fenced) == sorted([a, b])
    assert _rows(st, a) == [] and _rows(st, b) == []  # absent counts as gone: charge released
    assert st.retained_upload_bytes(a) == st.retained_upload_bytes(b) == 0


def test_a_links_end_drops_its_journaled_slots_at_once(two_links):
    st, a, b, _now = two_links
    _slot, name = _journaled(st, a)
    _journaled(st, b)
    assert public_uploads.drop_link(st, a) == 1
    assert name not in _on_disk() and _rows(st, a) == []
    assert len(_rows(st, b)) == 1  # another link's is not this end's


def test_a_journaled_or_dropping_slot_is_never_attachable(two_links, monkeypatch):
    st, a, _b, _now = two_links
    slot, name = _journaled(st, a)
    dropping_slot, dropping_name = _journaled(st, a)

    def fails(_stored):
        raise OSError(5, "injected")

    monkeypatch.setattr(upload_routes, "remove_upload", fails)
    assert not public_uploads.drop_journaled(st, a, dropping_slot)  # left dropping, charged
    for n in (name, dropping_name):
        assert st.upload_state(a, n) is None
        assert st.claim_uploads(a, [n], str(uuid.uuid4())) == ([n], [])
    assert st.held_uploads(a) == [] and st.unsent_uploads(share_id=a) == []
    assert st.retained_upload_bytes(a) == 80
    # Neither a booking nor a second journal can take a dropping slot.
    assert not st.fill_upload(a, dropping_slot, dropping_name, 10)
    assert not st.journal_upload(a, dropping_slot, dropping_name)
    assert not st.journal_upload(a, slot, "20261207-101010-shared-file-other.log")  # once


def test_a_store_from_before_the_journal_gains_it(tmp_path):
    """Migration: a share store made before #2561 opens with the column added and its rows
    unjournaled; an old expired slot is still purged by the next reservation."""
    p = tmp_path / "s.db"
    st = shares.ShareStore(p)
    share, _ = st.create(session_key="codex-api:x", kind="api", mode="send")
    with sqlite3.connect(p) as con:
        con.execute("ALTER TABLE share_uploads DROP COLUMN journal")
        con.execute(
            "INSERT INTO share_uploads (share_id, stored, created_at)"
            " VALUES (?, 'pending:old', 1.0)",
            (share.share_id,),
        )
    reopened = shares.ShareStore(p)
    assert reopened.reserve_upload(share.share_id, 20) is not None
    rows = _rows(reopened, share.share_id)
    assert all(r["journal"] is None for r in rows)
    assert "pending:old" not in {r["stored"] for r in rows}
