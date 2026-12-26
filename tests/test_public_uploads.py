# ruff: noqa: F811 — the fixtures imported below are pytest parameters by design
"""Public-link uploads take files (#2518 P1): the files gate, the name-only pill, no read-back of a
file, streaming to a staging file, the instance-wide in-flight cap, the per-link retained-byte
budget, and the lifetime of an unsent upload (revoke, expiry, the 24 h sweep, expired on send).

The HTTP tests run the real app over real native clients (``test_share_api``'s fixtures)."""

from __future__ import annotations

import asyncio
import contextlib
import re
import sqlite3
import threading
import time
import uuid

import pytest

from agent_sessions import native_attachments, public_uploads, share_api, shares, template_secrets
from agent_sessions.routes import public_api
from agent_sessions.routes import upload as upload_routes
from test_native_runtime import host, project  # noqa: F401 — fixtures
from test_share_api import (  # noqa: F401 — fixtures
    PNG,
    _session,
    _settle_visitor_turn,
    _visitor,
    anyio_backend,
    env,
)

OWNED_FILE = re.compile(r"\d{8}-\d{6}-shared-file-[0-9a-f]{32}(\.[a-z0-9]{1,10})?")
OWNED_IMAGE = re.compile(r"\d{8}-\d{6}-shared-image-[0-9a-f]{32}\.(png|jpg|gif|webp)")
TEXT = b"line one\nline two\n"


def _staging() -> list:
    return [
        p for p in upload_routes.ensure_uploads_dir().iterdir() if p.name.startswith(".staging-")
    ]


async def _upload(v, body, *, name=None, content_type="application/octet-stream", length=None):
    url = "/api/public/upload" + (f"?name={name}" if name else "")
    headers = {"Content-Type": content_type}
    if length is not None:  # a streamed body, declared as a browser declares a File's
        headers["Content-Length"] = str(length)
    return await v.post(url, content=body, headers=headers)


async def _send(v, text, attachments):
    return await v.post(
        "/api/public/turns",
        json={"client_key": str(uuid.uuid4()), "text": text, "attachments": attachments},
    )


@pytest.fixture
def no_files(monkeypatch):
    real = public_api._snapshot

    async def snap(k):
        return {**await real(k), "files": False}

    monkeypatch.setattr(public_api, "_snapshot", snap)


# ---- the files gate, the stored name, no read-back ------------------------------------------


@pytest.mark.anyio
async def test_a_files_engine_takes_a_file_under_our_name_and_never_serves_it(env, host, project):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    async with contextlib.aclosing(v):
        snap = (await v.get("/api/public/session")).json()
        assert snap["files"] is True and snap["held_uploads"] == []
        up = await _upload(v, TEXT, name="../../secret dir/trace.LOG")
        assert up.status_code == 201, up.text
        body = up.json()
        # Our name, keeping only a plain extension; never the client's path or file name.
        # The slot's own id makes it ours alone (#2561): no other upload can hold the name.
        assert OWNED_FILE.fullmatch(body["stored"]) and body["stored"].endswith(".log")
        assert "secret" not in body["stored"]
        assert body["image"] is None and body["mime"] == native_attachments.FILE_MIME
        assert (upload_routes.uploads_dir() / body["stored"]).read_bytes() == TEXT
        # An image extension is never kept for a file the bytes didn't prove is a picture.
        disguised = await _upload(v, TEXT, name="x.png")
        assert OWNED_FILE.fullmatch(disguised.json()["stored"])
        assert not disguised.json()["stored"].endswith(".png")
        assert (await v.get("/api/public/session")).json()["held_uploads"] == [
            body["stored"],
            disguised.json()["stored"],
        ]
        sent = await _send(v, "read this", [body["stored"]])
        assert sent.status_code in (200, 202), sent.text
        await _settle_visitor_turn(env, key)
        view = (await v.get("/api/public/session")).json()
        (turn,) = [t for t in view["turns"] if t.get("mine")]
        # A name-only pill: no handle, no stored name.
        assert turn["attachments"] == [
            {"name": body["stored"].split("-", 2)[-1], "mime": native_attachments.FILE_MIME}
        ]
        assert turn["attachments"][0]["name"].startswith("shared-file-")
        # Not served back, by any name: the handle it would have, the stored name.
        handle = share_api.image_handle(share.share_id, body["stored"])
        assert (await v.get(f"/api/public/uploads/{handle}")).status_code == 404
        assert (await v.get(f"/api/public/uploads/{body['stored']}")).status_code == 404


@pytest.mark.anyio
async def test_a_picture_on_a_files_engine_is_still_a_picture(env, host, project):
    key = await _session("codex", project)
    v, _ = await _visitor(env, key)
    async with contextlib.aclosing(v):
        up = await _upload(v, PNG, name="screen.png", content_type="image/png")
        assert up.status_code == 201
        assert OWNED_IMAGE.fullmatch(up.json()["stored"]) and up.json()["image"]


@pytest.mark.anyio
async def test_an_images_only_engine_refuses_a_file(env, host, project, no_files):
    key = await _session("codex", project)
    v, _ = await _visitor(env, key)
    async with contextlib.aclosing(v):
        assert (await v.get("/api/public/session")).json()["files"] is False
        assert (await _upload(v, TEXT, name="a.log")).status_code == 415


@pytest.mark.anyio
async def test_a_file_over_the_cap_is_refused_before_a_byte_is_read(
    env, host, project, monkeypatch
):
    monkeypatch.setattr(public_api, "MAX_PUBLIC_FILE_BYTES", 1000)
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    async with contextlib.aclosing(v):
        r = await _upload(v, b"x" * 1001)
        assert r.status_code == 413 and "25 MiB" in r.json()["detail"]

        async def undeclared():  # no Content-Length: charged per chunk instead
            yield b"x" * 600
            yield b"x" * 600

        r = await _upload(v, undeclared())
        assert r.status_code == 413
    assert env.app.state.share_store.count_upload_rows(share.share_id) == 0
    assert _staging() == []


# ---- streaming ------------------------------------------------------------------------------


@pytest.mark.anyio
async def test_an_upload_streams_to_a_staging_file_as_it_arrives(env, host, project):
    key = await _session("codex", project)
    v, _ = await _visitor(env, key)
    gate = asyncio.Event()
    first = b"a" * (public_api.UPLOAD_WRITE_CHUNK + 10)

    async def body():
        yield first
        await gate.wait()
        yield b"tail"

    async with contextlib.aclosing(v):
        post = asyncio.ensure_future(_upload(v, body(), name="big.txt"))
        async with asyncio.timeout(10):
            # On disk before the body has finished, not gathered in memory first.
            while not any(p.stat().st_size >= len(first) for p in _staging()):
                await asyncio.sleep(0.01)
        (staging,) = _staging()
        assert staging.stat().st_mode & 0o777 == 0o600
        assert not upload_routes.STORED_RE.fullmatch(staging.name)  # never an upload
        gate.set()
        r = await post
    assert r.status_code == 201, r.text
    assert (upload_routes.uploads_dir() / r.json()["stored"]).read_bytes() == first + b"tail"
    assert _staging() == []


def test_a_staging_file_a_crash_left_is_swept(tmp_path):
    staged = upload_routes.StagedUpload()
    staged.write(b"x")
    path = upload_routes.uploads_dir() / staged.name
    assert path.exists()
    assert upload_routes.sweep_staging(time.time() - 60) == 0  # fresh: may be a live upload
    assert upload_routes.sweep_staging(time.time() + 1) == 1
    assert not path.exists()
    staged.discard()  # its own cleanup finds nothing left, and says nothing


# ---- the instance-wide cap ------------------------------------------------------------------


@pytest.mark.anyio
async def test_a_fifth_upload_in_flight_is_refused_with_a_retry_hint(env, host, project):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    gate = asyncio.Event()

    def held():
        async def body():
            yield TEXT
            await gate.wait()
            yield TEXT

        return body()

    async with contextlib.aclosing(v):
        posts = [
            asyncio.ensure_future(_upload(v, held(), length=2 * len(TEXT)))
            for _ in range(public_uploads.MAX_IN_FLIGHT)
        ]
        async with asyncio.timeout(10):
            while public_uploads.IN_FLIGHT.count < public_uploads.MAX_IN_FLIGHT:
                await asyncio.sleep(0.01)
        refused = await _upload(v, TEXT)
        assert refused.status_code == 429
        assert refused.headers["retry-after"] == str(public_uploads.RETRY_AFTER_S)
        gate.set()
        assert [(await p).status_code for p in posts] == [201] * public_uploads.MAX_IN_FLIGHT
        assert public_uploads.IN_FLIGHT.count == 0 and public_uploads.IN_FLIGHT.bytes == 0
        assert (await _upload(v, TEXT)).status_code == 201


@pytest.mark.anyio
async def test_an_undeclared_length_counts_as_the_most_it_may_send(env, host, project):
    """Without Content-Length an upload may bring the whole file cap: two such fill 64 MiB."""
    key = await _session("codex", project)
    v, _ = await _visitor(env, key)
    gate = asyncio.Event()

    async def body():
        yield TEXT
        await gate.wait()

    async with contextlib.aclosing(v):
        posts = [asyncio.ensure_future(_upload(v, body())) for _ in range(2)]
        async with asyncio.timeout(10):
            while public_uploads.IN_FLIGHT.count < 2:
                await asyncio.sleep(0.01)
        assert public_uploads.IN_FLIGHT.bytes == 2 * public_api.MAX_PUBLIC_FILE_BYTES
        assert (await _upload(v, body())).status_code == 429  # a third would pass 64 MiB
        assert (await _upload(v, TEXT)).status_code == 201  # a declared small one fits
        gate.set()
        assert [(await p).status_code for p in posts] == [201, 201]


@pytest.mark.anyio
async def test_the_bytes_in_flight_are_capped_too(env, host, project, monkeypatch):
    monkeypatch.setattr(public_uploads, "MAX_IN_FLIGHT_BYTES", 100)
    key = await _session("codex", project)
    v, _ = await _visitor(env, key)
    async with contextlib.aclosing(v):
        assert (await _upload(v, b"x" * 101)).status_code == 429
        assert (await _upload(v, b"x" * 100)).status_code == 201
    assert public_uploads.IN_FLIGHT.bytes == 0


# ---- the per-link budget --------------------------------------------------------------------


@pytest.mark.anyio
async def test_a_link_keeps_at_most_its_retained_byte_budget(env, host, project, monkeypatch):
    monkeypatch.setattr(public_uploads, "MAX_RETAINED_BYTES_PER_SHARE", 1000)
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    async with contextlib.aclosing(v):
        assert (await _upload(v, b"x" * 600)).status_code == 201
        assert st.retained_upload_bytes(share.share_id) == 600  # its real size
        full = await _upload(v, b"x" * 600)
        assert full.status_code == 413 and "upload space" in full.json()["detail"]
        assert (await _upload(v, b"x" * 400)).status_code == 201
        assert (await _upload(v, b"x")).json()[
            "detail"
        ] == "this link has used all its upload space"
    assert st.count_upload_rows(share.share_id) == 2


def test_concurrent_reservations_cannot_overrun_the_budget_together(tmp_path):
    st = shares.ShareStore(tmp_path / "s.db")
    share, _ = st.create(session_key="codex-api:x", kind="api", mode="send")
    a = st.reserve_upload(share.share_id, 20, want=700, budget=1000)
    assert a is not None
    with pytest.raises(shares.UploadSpaceFull) as e:
        st.reserve_upload(share.share_id, 20, want=700, budget=1000)
    assert e.value.remaining == 300
    assert st.fill_upload(share.share_id, a, "20261207-101010-shared-file", 100)
    assert st.reserve_upload(share.share_id, 20, want=900, budget=1000) is not None


# ---- an unsent upload's lifetime ------------------------------------------------------------


@pytest.mark.anyio
async def test_a_revoke_deletes_the_links_unsent_uploads_and_keeps_sent_ones(env, host, project):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    async with contextlib.aclosing(v):
        sent = (await _upload(v, TEXT, name="a.log")).json()["stored"]
        unsent = (await _upload(v, TEXT, name="b.log")).json()["stored"]
        assert (await _send(v, "read a", [sent])).status_code in (200, 202)
        await _settle_visitor_turn(env, key)
    await asyncio.to_thread(st.revoke, share.share_id)
    assert (upload_routes.uploads_dir() / sent).exists()  # a transcript may show it
    assert not (upload_routes.uploads_dir() / unsent).exists()
    assert st.upload_state(share.share_id, unsent) == "expired"
    assert st.count_upload_rows(share.share_id) == 2  # still counted


@pytest.mark.anyio
async def test_an_upload_unsent_for_a_day_is_swept_and_a_send_naming_it_is_refused_as_expired(
    env,
    host,
    project,
):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    async with contextlib.aclosing(v):
        stale = (await _upload(v, TEXT, name="old.log")).json()["stored"]
        fresh = (await _upload(v, TEXT, name="new.log")).json()["stored"]
        with sqlite3.connect(st._path or shares.db_path()) as con:  # `stale` was stored a day ago
            con.execute(
                "UPDATE share_uploads SET created_at = created_at - ? WHERE stored = ?",
                (public_uploads.UNSENT_TTL_S + 1, stale),
            )
        assert await asyncio.to_thread(public_uploads.sweep, st) == 1
        assert not (upload_routes.uploads_dir() / stale).exists()
        assert (upload_routes.uploads_dir() / fresh).exists()
        assert (await v.get("/api/public/session")).json()["held_uploads"] == [fresh]
        refused = await _send(v, "read both", [fresh, stale])
        assert refused.status_code == 422 and "expired" in refused.json()["detail"]
        assert (await _send(v, "read the new one", [fresh])).status_code in (200, 202)


def test_an_expired_links_unsent_uploads_go_at_the_next_sweep(tmp_path):
    now = [1_800_000_000.0]
    st = shares.ShareStore(tmp_path / "s.db", clock=lambda: now[0])
    share, _ = st.create(session_key="codex-api:x", kind="api", mode="send", expires_at=now[0] + 60)
    dest, _ = upload_routes.store_upload([TEXT], "shared-file.log")
    slot = st.reserve_upload(share.share_id, 20)
    assert st.fill_upload(share.share_id, slot, dest.name, len(TEXT))
    assert public_uploads.sweep(st, now=now[0]) == 0  # live, and fresh
    now[0] += 61  # the link expired; nothing revoked it
    assert public_uploads.sweep(st, now=now[0]) == 1
    assert not dest.exists() and st.upload_state(share.share_id, dest.name) == "expired"


A, B = "20261207-101010-shared-file.a", "20261207-101010-shared-file.b"


def _two_uploads(tmp_path, **kw):
    st = shares.ShareStore(tmp_path / "s.db", **kw)
    share, _ = st.create(session_key="codex-api:x", kind="api", mode="send")
    for name in (A, B):
        st.fill_upload(share.share_id, st.reserve_upload(share.share_id, 20), name, 1)
    return st, share.share_id


def test_a_send_claims_its_uploads_all_or_nothing(tmp_path):
    st, sid = _two_uploads(tmp_path)
    assert st.begin_drop(sid, B) and st.finish_drop(sid, B)
    assert st.claim_uploads(sid, [A, B], "k1") == ([B], [])
    assert st.unsent_uploads(share_id=sid) == [(sid, A)]  # the refused send claimed nothing


def test_a_claimed_upload_is_never_swept_and_only_the_outcome_marks_it_sent(tmp_path):
    st, sid = _two_uploads(tmp_path)
    assert st.claim_uploads(sid, [A, A], "k1") == ([], [A])  # named twice, claimed once
    assert not st.begin_drop(sid, A)  # claimed: the sweep keeps it while the outcome is open
    assert st.unsent_uploads(share_id=sid) == [(sid, B)]
    st.settle_sent(sid, "k1", [A])
    assert st.stale_claims(float("inf")) == []
    assert not st.begin_drop(sid, A)  # sent: kept for good


def test_a_refusal_releases_only_the_claims_that_attempt_made(tmp_path):
    """A retry of a send whose first outcome is unknown (its turn may hold A) is refused: only the
    claim it added (B) is released; A stays claimed for reconciliation."""
    st, sid = _two_uploads(tmp_path)
    assert st.claim_uploads(sid, [A], "k1") == ([], [A])  # first attempt: outcome never learned
    missing, claimed = st.claim_uploads(sid, [A, B], "k1")  # the retry
    assert (missing, claimed) == ([], [B])
    st.release_claims(sid, "k1", claimed)
    assert st.unsent_uploads(share_id=sid) == [(sid, B)]
    assert not st.begin_drop(sid, A)


def test_a_failed_delete_stays_charged_and_the_next_sweep_retries_it(tmp_path, monkeypatch):
    now = [1_800_000_000.0]
    st = shares.ShareStore(tmp_path / "s.db", clock=lambda: now[0])
    share, _ = st.create(session_key="codex-api:x", kind="api", mode="send")
    dest, _ = upload_routes.store_upload([TEXT], "shared-file.log")
    assert st.fill_upload(share.share_id, st.reserve_upload(share.share_id, 20), dest.name, 20)
    real = upload_routes.remove_upload

    def fail_once(stored):
        monkeypatch.setattr(upload_routes, "remove_upload", real)
        raise OSError(5, "injected")

    monkeypatch.setattr(upload_routes, "remove_upload", fail_once)
    assert public_uploads.drop_link(st, share.share_id) == 0
    assert dest.exists()
    assert st.retained_upload_bytes(share.share_id) == 20  # not gone, so not freed
    assert st.upload_state(share.share_id, dest.name) == "expired"  # no longer attachable
    assert st.held_uploads(share.share_id) == []
    # The link is live and the upload is fresh: the sweep retries it because it is dropping.
    assert public_uploads.sweep(st, now=now[0]) == 1
    assert not dest.exists() and st.retained_upload_bytes(share.share_id) == 0


def test_a_delete_interrupted_by_a_restart_is_finished_by_the_next_sweep(tmp_path):
    st, sid = _two_uploads(tmp_path)
    dest, _ = upload_routes.store_upload([TEXT], "shared-file.log")
    assert st.fill_upload(sid, st.reserve_upload(sid, 20), dest.name, 20)
    assert st.begin_drop(sid, dest.name)  # ... and the process exits before the unlink
    reopened = shares.ShareStore(tmp_path / "s.db")
    assert reopened.retained_upload_bytes(sid) == 22
    assert public_uploads.sweep(reopened) == 1
    assert not dest.exists() and reopened.retained_upload_bytes(sid) == 2


@pytest.mark.anyio
async def test_reconcile_settles_an_unknown_outcome_by_asking_the_session(tmp_path, monkeypatch):
    now = [1_800_000_000.0]
    st, sid = _two_uploads(tmp_path, clock=lambda: now[0])
    assert st.claim_uploads(sid, [A], "k-admitted")[1] == [A]
    assert st.claim_uploads(sid, [B], "k-lost")[1] == [B]
    op, _f, _p = st.record_turn(
        share_id=sid, session_key="codex-api:x", client_key="k-admitted", author="v"
    )
    asked = []

    async def admitted(session_key, operation_id):
        asked.append(operation_id)
        return operation_id == op

    monkeypatch.setattr(public_uploads, "turn_admitted", admitted)
    assert await public_uploads.reconcile(st, now=now[0]) == 0  # too fresh to ask about
    now[0] += public_uploads.CLAIM_RECONCILE_S + 1
    assert await public_uploads.reconcile(st, now=now[0]) == 2
    assert asked == [op]  # k-lost never recorded a turn: released without asking
    assert st.stale_claims(float("inf")) == []
    assert not st.begin_drop(sid, A)  # its turn exists: sent, kept
    assert st.unsent_uploads(share_id=sid) == [(sid, B)]  # released: the sweep's again


@pytest.mark.anyio
async def test_reconcile_keeps_a_claim_it_cannot_settle(tmp_path, monkeypatch):
    now = [1_800_000_000.0]
    st, sid = _two_uploads(tmp_path, clock=lambda: now[0])
    st.claim_uploads(sid, [A], "k1")
    st.record_turn(share_id=sid, session_key="codex-api:x", client_key="k1", author="v")

    async def undetermined(session_key, operation_id):
        return None

    monkeypatch.setattr(public_uploads, "turn_admitted", undetermined)
    now[0] += public_uploads.CLAIM_RECONCILE_S + 1
    assert await public_uploads.reconcile(st, now=now[0]) == 0
    assert st.stale_claims(float("inf")) == [(sid, "k1")]
    assert not st.begin_drop(sid, A)


@pytest.mark.anyio
async def test_a_refused_send_leaves_its_upload_to_the_links_end(env, host, project):
    """A send refused before admission (a stale revision) marks nothing sent: the upload it named
    is still unsent, so revoking the link deletes it."""
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    async with contextlib.aclosing(v):
        stored = (await _upload(v, TEXT, name="a.log")).json()["stored"]
        refused = await v.post(
            "/api/public/turns",
            json={
                "client_key": str(uuid.uuid4()),
                "text": "read it",
                "attachments": [stored],
                "expected_revision": 999_999,
            },
        )
        assert refused.status_code == 409, refused.text
    await asyncio.to_thread(st.revoke, share.share_id)
    assert not (upload_routes.uploads_dir() / stored).exists()
    assert st.upload_state(share.share_id, stored) == "expired"
    assert st.stale_claims(float("inf")) == []  # released at the refusal, not left to reconcile


def _fail_one_delete(monkeypatch):
    real = upload_routes.remove_upload

    def fail_once(stored):
        monkeypatch.setattr(upload_routes, "remove_upload", real)
        raise OSError(5, "injected")

    monkeypatch.setattr(upload_routes, "remove_upload", fail_once)


def _capture_written(monkeypatch) -> list:
    written, commit_staged = [], upload_routes.commit_staged_as

    def capture(*args, **kwargs):
        dest = commit_staged(*args, **kwargs)
        written.append(dest)
        return dest

    monkeypatch.setattr(upload_routes, "commit_staged_as", capture)
    return written


def _booked_until_swept(st, share_id, dest) -> None:
    """A failed delete of an abandoned upload stays booked and is finished by the sweep."""
    assert dest.exists()
    assert st.count_upload_rows(share_id) == 1
    assert st.retained_upload_bytes(share_id) == len(PNG)
    assert st.upload_state(share_id, dest.name) == "expired"  # never attachable
    assert public_uploads.sweep(st) == 1
    assert not dest.exists() and st.retained_upload_bytes(share_id) == 0


@pytest.mark.anyio
async def test_an_abandoned_upload_whose_delete_fails_stays_booked_for_the_sweep(
    env, host, project, monkeypatch
):
    """No read-back handle: the 503's cleanup deletes through the confirmed-delete steps. One
    injected unlink failure leaves the file booked (row, bytes), and the sweep finishes it."""
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    written = _capture_written(monkeypatch)

    def unusable(*_a, **_k):
        raise template_secrets.SecretKeyUnavailable("bad key")

    monkeypatch.setattr(share_api, "image_handle", unusable)
    _fail_one_delete(monkeypatch)
    async with contextlib.aclosing(v):
        r = await v.post("/api/public/upload", content=PNG, headers={"Content-Type": "image/png"})
    assert r.status_code == 503
    _booked_until_swept(st, share.share_id, written[0])


@pytest.mark.anyio
async def test_an_upload_cancelled_after_it_was_stored_whose_delete_fails_stays_booked(
    env, host, project, monkeypatch
):
    key = await _session("codex", project)
    v, share = await _visitor(env, key)
    st = env.app.state.share_store
    written = _capture_written(monkeypatch)
    committed, go_on = threading.Event(), threading.Event()
    fill = st.fill_upload

    def slow_return(*args, **kwargs):
        ok = fill(*args, **kwargs)
        committed.set()
        go_on.wait(10)  # the row is filled; the handler hasn't got the answer yet
        return ok

    monkeypatch.setattr(st, "fill_upload", slow_return)
    _fail_one_delete(monkeypatch)
    async with contextlib.aclosing(v):
        post = asyncio.ensure_future(
            v.post("/api/public/upload", content=PNG, headers={"Content-Type": "image/png"})
        )
        async with asyncio.timeout(10):
            while not committed.is_set():
                await asyncio.sleep(0.01)
        post.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await post
        go_on.set()
        async with asyncio.timeout(10):  # the abandoned upload's cleanup has run (and failed)
            while st.upload_state(share.share_id, written[0].name) != "expired":
                await asyncio.sleep(0.01)
    _booked_until_swept(st, share.share_id, written[0])


def test_an_abandoned_upload_confirmed_gone_gives_its_slot_back(tmp_path):
    st, sid = _two_uploads(tmp_path)
    dest, _ = upload_routes.store_upload([TEXT], "shared-file.log")
    assert st.fill_upload(sid, st.reserve_upload(sid, 20), dest.name, 20)
    assert public_uploads.discard(st, sid, dest.name)
    assert not dest.exists() and st.count_upload_rows(sid) == 2  # A and B only


def test_a_store_never_made_is_not_created_by_the_sweep(tmp_path):
    st = shares.ShareStore(tmp_path / "never" / "s.db")
    assert public_uploads.sweep(st) == 0
    assert not (tmp_path / "never" / "s.db").exists()


def test_uploads_stored_before_the_columns_existed_count_as_sent(tmp_path):
    """Migration: an upload stored before #2518 may be in a transcript; the unsent sweep must never
    delete it. A reserved slot is not an upload and gets no send time."""
    p = tmp_path / "s.db"
    con = sqlite3.connect(p)
    con.execute(
        "CREATE TABLE share_uploads (share_id TEXT NOT NULL, stored TEXT NOT NULL,"
        " created_at REAL NOT NULL, PRIMARY KEY (share_id, stored))"
    )
    con.execute("INSERT INTO share_uploads VALUES ('s1', '20251010-101010-shared-image.png', 5.0)")
    con.execute("INSERT INTO share_uploads VALUES ('s1', 'pending:abc', 6.0)")
    con.commit()
    con.close()
    st = shares.ShareStore(p)
    assert st.unsent_uploads(before=time.time()) == []
    with sqlite3.connect(p) as c:
        rows = dict(c.execute("SELECT stored, sent_at FROM share_uploads").fetchall())
    assert rows == {"20251010-101010-shared-image.png": 5.0, "pending:abc": None}
    assert st.retained_upload_bytes("s1") == 0


# ---- the event loop's share: coalesced body, paced rate ------------------------------------


def test_the_pace_is_one_schedule_for_every_upload(monkeypatch):
    monkeypatch.setattr(public_uploads, "MAX_IN_FLIGHT_RATE", 1000)
    gate = public_uploads.InFlight()
    assert gate.pace(500) == 0  # the first bytes go at once
    assert 0.45 < gate.pace(500) <= 0.5  # the next wait for the first's share of the second
    assert 0.95 < gate.pace(10) <= 1.0  # another upload's bytes queue on the same schedule


@pytest.mark.anyio
async def test_uploads_are_read_no_faster_than_the_instance_rate(env, host, project, monkeypatch):
    monkeypatch.setattr(public_uploads, "MAX_IN_FLIGHT_RATE", 4 * 1024 * 1024)
    monkeypatch.setattr(public_uploads, "IN_FLIGHT", public_uploads.InFlight())
    key = await _session("codex", project)
    v, _ = await _visitor(env, key)
    mib = 1024 * 1024

    async def body():  # three pieces, as a socket delivers them
        for _ in range(3):
            yield b"x" * mib

    async with contextlib.aclosing(v):
        started = time.monotonic()
        r = await _upload(v, body(), name="big.bin", length=3 * mib)
        took = time.monotonic() - started
    assert r.status_code == 201, r.text
    assert took >= 0.4  # 3 MiB at 4 MiB/s: the 2nd and 3rd pieces each wait ~0.25 s


@pytest.mark.anyio
async def test_the_upload_body_is_joined_into_pieces_and_nothing_else_is_touched():
    seen = []

    async def app(scope, receive, send):
        while True:
            message = await receive()
            seen.append((scope["path"], message.get("body"), message.get("more_body")))
            if message["type"] != "http.request" or not message.get("more_body"):
                return

    def feed(messages):
        it = iter(messages)

        async def receive():
            return next(it)

        return receive

    chunk = {"type": "http.request", "body": b"a" * 400, "more_body": True}
    last = {"type": "http.request", "body": b"b", "more_body": False}
    joined = public_api.CoalescedUploadBody(app, size=1000)
    upload = {"type": "http", "method": "POST", "path": "/api/public/upload"}
    await joined(upload, feed([chunk, chunk, chunk, chunk, last]), None)
    assert seen == [
        ("/api/public/upload", b"a" * 1200, True),
        ("/api/public/upload", b"a" * 400 + b"b", False),
    ]
    seen.clear()
    other = {"type": "http", "method": "POST", "path": "/api/public/turns"}
    await joined(other, feed([chunk, last]), None)
    assert [len(b) for _, b, _ in seen] == [400, 1]
    seen.clear()
    gone = {"type": "http.disconnect"}
    await joined(upload, feed([chunk, gone]), None)
    assert seen == [("/api/public/upload", None, None)]  # a disconnect passes through


@pytest.mark.anyio
async def test_a_retry_admitted_after_the_absence_was_read_keeps_its_upload(tmp_path, monkeypatch):
    """Review 9562: reconcile reads the turn as absent; before it takes the link's fence, a parked
    retry of the same key is admitted (its answer lost, so the claim is still open). The decision
    is made again under the fence: the claim is settled sent, never released to the sweep."""
    now = [1_800_000_000.0]
    st, sid = _two_uploads(tmp_path, clock=lambda: now[0])
    st.claim_uploads(sid, [A], "k-parked")
    st.record_turn(share_id=sid, session_key="codex-api:x", client_key="k-parked", author="v")
    asked: list = []

    async def admitted(session_key, operation_id):
        asked.append(operation_id)
        return len(asked) > 1  # absent at the first look; the retry lands right after it

    monkeypatch.setattr(public_uploads, "turn_admitted", admitted)
    now[0] += public_uploads.CLAIM_RECONCILE_S + 1
    assert await public_uploads.reconcile(st, now=now[0]) == 1
    assert st.stale_claims(float("inf")) == []
    assert not st.begin_drop(sid, A), "an upload an admitted turn names was freed for deletion"
    assert st.unsent_uploads(share_id=sid) == [(sid, B)]


@pytest.mark.anyio
async def test_the_fenced_recheck_holds_the_links_fence(tmp_path, monkeypatch):
    now = [1_800_000_000.0]
    st, sid = _two_uploads(tmp_path, clock=lambda: now[0])
    st.claim_uploads(sid, [A], "k1")
    st.record_turn(share_id=sid, session_key="codex-api:x", client_key="k1", author="v")
    held_during: list = []

    async def admitted(session_key, operation_id):
        held_during.append(st.fence(sid).locked())
        return False

    monkeypatch.setattr(public_uploads, "turn_admitted", admitted)
    now[0] += public_uploads.CLAIM_RECONCILE_S + 1
    assert await public_uploads.reconcile(st, now=now[0]) == 1
    assert held_during == [False, True]  # the cheap look outside, the deciding one inside
    assert st.unsent_uploads(share_id=sid) == [(sid, A), (sid, B)]  # proven absent: released
