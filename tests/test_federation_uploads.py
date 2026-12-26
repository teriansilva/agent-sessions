"""Files and Send now for a peer share (#2518 P2): the owner's verbs and the guest's forwarding.

`owner` is the real `service.Federation` of `test_federation_inputs.py`; every verb is called the
way the channel calls it (the table's validator, then its handler). The runtime is scripted: the
session's snapshot (`FakeRuntime`, which takes images and files), `submit_turn` (`submits`) and
`send_now`.
"""

# ruff: noqa: F811 — fixtures imported from the other federation test modules
from __future__ import annotations

import asyncio
import base64
import os
import threading
import time
import uuid

import pytest

from agent_sessions import public_uploads, shares
from agent_sessions import structured_runtime as runtime
from agent_sessions.federation import channel as ch
from agent_sessions.federation import grants, inputs, remote, sharing, store, uploads, verbs
from agent_sessions.routes import upload as upload_routes
from test_federation_grants import api_key, live  # noqa: F401 — `live` is a fixture
from test_federation_inputs import Owner, held, msg, owner, ref, submits  # noqa: F401
from test_federation_routes import two_instances  # noqa: F401 — a fixture
from test_federation_sharing import FakeRuntime, op_turn
from test_native_runtime import host, project  # noqa: F401 — fixtures

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
LOG = b"line one\nline two\n" * 2000  # 36 000 bytes: four chunks


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def own_home(tmp_path, monkeypatch):
    """Each test its own uploads folder (``~/.agent-sessions/uploads``)."""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))


@pytest.fixture
def fake(monkeypatch):
    rt = FakeRuntime().install(monkeypatch)
    plain = rt.snapshot

    async def snapshot(key, **kw):
        return {**(await plain(key, **kw)), "files": True}

    monkeypatch.setattr(runtime, "snapshot", snapshot)
    return rt


def chunks(data: bytes) -> list[bytes]:
    return [data[i : i + uploads.CHUNK_MAX] for i in range(0, len(data), uploads.CHUNK_MAX)]


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


async def begin(owner, grant, size, *, key=None, ext=".log", peer=None):
    args = ref(grant, client_key=key or str(uuid.uuid4()), size=size, ext=ext)
    return await owner.call("input.upload_begin", args, peer)


async def put(owner, grant, upload_id, data, offset=0, peer=None):
    return await owner.call(
        "input.upload_chunk", ref(grant, upload_id=upload_id, offset=offset, data=b64(data)), peer
    )


async def upload(owner, grant, data: bytes, *, ext=".log") -> str:
    started = await begin(owner, grant, len(data), ext=ext)
    at = 0
    for piece in chunks(data):
        assert (await put(owner, grant, started["upload_id"], piece, at))["received"] == at + len(
            piece
        )
        at += len(piece)
    done = await owner.call("input.upload_end", ref(grant, upload_id=started["upload_id"]))
    assert done == {"handle": started["upload_id"], "size": len(data)}
    return done["handle"]


def stored_of(owner, grant, handle) -> str:
    return owner.st.peer_upload(grant.grant_id, handle)["stored"]


def staging() -> list[str]:
    folder = upload_routes.ensure_uploads_dir()
    return [p.name for p in folder.iterdir() if p.name.startswith(upload_routes.STAGING_PREFIX)]


@pytest.fixture
def attached(monkeypatch, submits):
    """The `attachments` each submit was handed."""
    seen: list = []
    plain = submits.submit_turn

    async def spy(key, **kw):
        seen.append(kw.get("attachments"))
        return await plain(key, **kw)

    monkeypatch.setattr(runtime, "submit_turn", spy)
    return seen


# ── upload, then send ────────────────────────────────────────────────
@pytest.mark.anyio
async def test_a_file_in_chunks_is_stored_under_our_name_and_goes_with_the_message(
    owner, fake, attached
):
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    name = stored_of(owner, made, handle)
    # Ours, and only this upload's (review 9564): the peer's file name never arrived.
    assert name.endswith(f"-shared-file-{handle}.log") and upload_routes.STORED_RE.fullmatch(name)
    assert (upload_routes.uploads_dir() / name).read_bytes() == LOG
    assert staging() == []
    assert owner.st.held_peer_uploads(made.grant_id) == [handle]
    answer = await owner.call("input.send", msg(made, attachments=[handle]))
    assert answer["operation_id_known"] is True
    assert attached == [[name]]
    assert owner.st.held_peer_uploads(made.grant_id) == []  # sent: no longer offered for Restore


@pytest.mark.anyio
async def test_a_picture_is_named_by_its_bytes(owner, fake):
    made = owner.grant("send")
    handle = await upload(owner, made, PNG, ext="")
    assert stored_of(owner, made, handle).endswith(f"-shared-image-{handle}.png")


@pytest.mark.anyio
async def test_a_retried_send_keeps_its_files_and_another_message_cannot_take_them(
    owner, fake, attached
):
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    first = msg(made, attachments=[handle])
    await owner.call("input.send", first)
    await owner.call("input.send", first)  # the same key: the same message, its files with it
    assert attached[0] == attached[1]
    assert await owner.refused("input.send", msg(made, attachments=[handle])) == "expired"


@pytest.mark.anyio
async def test_a_refused_submit_gives_the_files_back_for_the_next_message(owner, fake, submits):
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    submits.error = runtime.StructuredError(409, "busy session")
    assert await owner.refused("input.send", msg(made, attachments=[handle])) == "conflict"
    assert owner.st.held_peer_uploads(made.grant_id) == [handle]
    submits.error = None
    await owner.call("input.send", msg(made, attachments=[handle]))


# ── grant-scoped handles ──────────────────────────────────────────────
@pytest.mark.anyio
async def test_another_grants_handle_is_unknown_in_every_verb(owner, fake, submits):
    mine = owner.grant("send")
    theirs = owner.grant("send", peer=owner.peer)
    handle = await upload(owner, theirs, LOG)
    assert await owner.refused("input.send", msg(mine, attachments=[handle])) == "expired"
    assert await owner.refused("input.upload_end", ref(mine, upload_id=handle)) == "expired"
    started = await begin(owner, theirs, 100)
    assert (
        await owner.refused(
            "input.upload_chunk",
            ref(mine, upload_id=started["upload_id"], offset=0, data=b64(b"x" * 100)),
        )
        == "expired"
    )
    # Taking it back under another grant does nothing to it.
    await owner.call("input.upload_cancel", ref(mine, upload_id=handle))
    assert owner.st.held_peer_uploads(theirs.grant_id) == [handle]
    assert submits.calls == []


@pytest.mark.anyio
async def test_a_view_or_suggest_grant_uploads_nothing(owner, fake):
    for level in ("view", "suggest"):
        made = owner.grant(level)
        args = ref(made, client_key=str(uuid.uuid4()), size=10, ext="")
        assert await owner.refused("input.upload_begin", args) == "no_grant"


# ── chunks: order, size, lost answers ─────────────────────────────────
@pytest.mark.anyio
async def test_a_chunk_is_written_only_at_the_received_offset(owner, fake):
    made = owner.grant("send")
    started = await begin(owner, made, len(LOG))
    upload_id = started["upload_id"]
    first, second = chunks(LOG)[:2]
    assert (await put(owner, made, upload_id, first))["received"] == len(first)
    # The same chunk again (its answer was lost): nothing written twice.
    assert (await put(owner, made, upload_id, first))["received"] == len(first)
    # A chunk from further on: refused by answering where to resume.
    assert (await put(owner, made, upload_id, second, offset=len(first) * 2))["received"] == len(
        first
    )
    assert (await put(owner, made, upload_id, second, offset=len(first)))["received"] == len(
        first
    ) + len(second)


@pytest.mark.anyio
async def test_a_lost_answer_resumes_from_what_the_owner_reports(owner, fake):
    made = owner.grant("send")
    key = str(uuid.uuid4())
    started = await begin(owner, made, len(LOG), key=key)
    pieces = chunks(LOG)
    await put(owner, made, started["upload_id"], pieces[0])
    again = await begin(owner, made, len(LOG), key=key)  # the guest asks where it stands
    assert again == {"upload_id": started["upload_id"], "received": len(pieces[0])}
    at = again["received"]
    for piece in pieces[1:]:
        await put(owner, made, started["upload_id"], piece, at)
        at += len(piece)
    await owner.call("input.upload_end", ref(made, upload_id=started["upload_id"]))
    stored = stored_of(owner, made, started["upload_id"])
    assert (upload_routes.uploads_dir() / stored).read_bytes() == LOG
    # Finished: a repeat of begin and of end answers the same, and nothing more is written.
    assert (await begin(owner, made, len(LOG), key=key))["received"] == len(LOG)
    end = await owner.call("input.upload_end", ref(made, upload_id=started["upload_id"]))
    assert end == {"handle": started["upload_id"], "size": len(LOG)}


def test_the_validators_bound_every_chunk():
    grant = {"grant_id": "g" * 22, "revision": 1}
    good = {**grant, "upload_id": "u" * 22, "offset": 0, "data": b64(b"x" * uploads.CHUNK_MAX)}
    assert verbs.PEER["input.upload_chunk"].validate(dict(good))["data"] == b"x" * uploads.CHUNK_MAX
    for bad in (
        {**good, "data": b64(b"x" * (uploads.CHUNK_MAX + 1))},
        {**good, "data": ""},
        {**good, "data": "not base64!"},
        {**good, "offset": -1},
        {**good, "upload_id": "../etc/passwd"},
        {**good, "path": "/tmp/x"},
    ):
        with pytest.raises(ch.BadArgs):
            verbs.PEER["input.upload_chunk"].validate(dict(bad))
    begin_args = {**grant, "client_key": str(uuid.uuid4()), "size": 10, "ext": ".log"}
    verbs.PEER["input.upload_begin"].validate(dict(begin_args))
    for bad in (
        {**begin_args, "size": uploads.MAX_FILE_BYTES + 1},
        {**begin_args, "size": 0},
        {**begin_args, "ext": ".png"},  # a picture is named by its bytes, never by a claim
        {**begin_args, "ext": "../x"},
        {**begin_args, "name": "secret-plans.pdf"},
    ):
        with pytest.raises(ch.BadArgs):
            verbs.PEER["input.upload_begin"].validate(dict(bad))
    # A whole chunk call fits one open frame.
    widest = {**good, "revision": 2**53, "offset": uploads.MAX_FILE_BYTES}
    assert len(ch.encode_answer({"verb": "input.upload_chunk", **widest})) < ch.OPEN_INFO_MAX


@pytest.mark.anyio
async def test_more_bytes_than_declared_and_an_early_end_are_refused(owner, fake):
    made = owner.grant("send")
    started = await begin(owner, made, 100)
    assert (
        await owner.refused(
            "input.upload_chunk",
            ref(made, upload_id=started["upload_id"], offset=0, data=b64(b"x" * 101)),
        )
        == "too_large"
    )
    await put(owner, made, started["upload_id"], b"x" * 50)
    assert await owner.refused("input.upload_end", ref(made, upload_id=started["upload_id"])) == (
        "invalid"
    )


# ── bounds ────────────────────────────────────────────────────────────
@pytest.mark.anyio
async def test_two_transfers_per_grant_four_per_instance(owner, fake):
    one, two = owner.grant("send"), owner.grant("send")
    for _ in range(uploads.TRANSFERS_PER_GRANT):
        await begin(owner, one, 100)
    assert await owner.refused(
        "input.upload_begin", ref(one, client_key=str(uuid.uuid4()), size=100, ext="")
    ) == ("busy")
    for _ in range(uploads.TRANSFERS_MAX - uploads.TRANSFERS_PER_GRANT):
        await begin(owner, two, 100)
    three = owner.grant("send")
    assert await owner.refused(
        "input.upload_begin", ref(three, client_key=str(uuid.uuid4()), size=100, ext="")
    ) == ("busy")


@pytest.mark.anyio
async def test_a_grant_makes_twenty_uploads_and_a_dropped_one_counts(owner, fake):
    made = owner.grant("send")
    handles = [await upload(owner, made, b"x" * 10) for _ in range(uploads.MAX_UPLOADS_PER_GRANT)]
    await owner.call("input.upload_cancel", ref(made, upload_id=handles[0]))  # dropped: counts
    args = ref(made, client_key=str(uuid.uuid4()), size=10, ext="")
    assert await owner.refused("input.upload_begin", args) == "full"


@pytest.mark.anyio
async def test_a_session_that_takes_pictures_only_refuses_another_file(owner, fake, monkeypatch):
    async def pictures_only(key, **kw):
        return {"images": True, "files": False}

    monkeypatch.setattr(runtime, "snapshot", pictures_only)
    made = owner.grant("send")
    await upload(owner, made, PNG, ext="")
    started = await begin(owner, made, len(LOG))
    at = 0
    for piece in chunks(LOG):
        await put(owner, made, started["upload_id"], piece, at)
        at += len(piece)
    assert await owner.refused("input.upload_end", ref(made, upload_id=started["upload_id"])) == (
        "invalid"
    )
    assert staging() == []


# ── taking back, ending, sweeping ─────────────────────────────────────
@pytest.mark.anyio
async def test_cancel_stops_a_transfer_frees_its_place_and_drops_a_held_file(owner, fake):
    made = owner.grant("send")
    started = await begin(owner, made, len(LOG))
    await put(owner, made, started["upload_id"], chunks(LOG)[0])
    assert staging()
    assert await owner.call("input.upload_cancel", ref(made, upload_id=started["upload_id"])) == {}
    assert staging() == [] and owner.fed.uploads.live == {}
    # A cancelled transfer never counted, and its id is gone.
    assert owner.st.peer_upload(made.grant_id, started["upload_id"]) is None
    handle = await upload(owner, made, LOG)
    name = stored_of(owner, made, handle)
    await owner.call("input.upload_cancel", ref(made, upload_id=handle))
    assert not (upload_routes.uploads_dir() / name).exists()
    assert await owner.refused("input.send", msg(made, attachments=[handle])) == "expired"


@pytest.mark.anyio
async def test_a_revoke_drops_unsent_files_and_keeps_sent_ones(owner, fake, submits):
    made = owner.grant("send")
    sent, unsent = await upload(owner, made, LOG), await upload(owner, made, LOG)
    receiving = await begin(owner, made, len(LOG))
    await put(owner, made, receiving["upload_id"], chunks(LOG)[0])
    await owner.call("input.send", msg(made, attachments=[sent]))
    sent_name, unsent_name = stored_of(owner, made, sent), stored_of(owner, made, unsent)
    await asyncio.to_thread(grants.revoke, owner.st, made.grant_id)
    await uploads.drop_grant(owner.fed, made.grant_id)
    assert (upload_routes.uploads_dir() / sent_name).exists()  # the transcript names it
    assert not (upload_routes.uploads_dir() / unsent_name).exists()
    assert staging() == [] and owner.fed.uploads.live == {}


@pytest.mark.anyio
async def test_the_sweep_drops_ended_grants_and_day_old_unsent_files(owner, fake):
    ended, kept = owner.grant("send"), owner.grant("send")
    gone = await upload(owner, ended, LOG)
    fresh = await upload(owner, kept, LOG)
    gone_name, fresh_name = stored_of(owner, ended, gone), stored_of(owner, kept, fresh)
    await asyncio.to_thread(grants.revoke, owner.st, ended.grant_id)  # by another process
    assert await uploads.sweep(owner.fed) == 1
    assert not (upload_routes.uploads_dir() / gone_name).exists()
    assert (upload_routes.uploads_dir() / fresh_name).exists()
    assert await uploads.sweep(owner.fed, now=time.time() + uploads.UNSENT_TTL_S + 60) == 1
    assert not (upload_routes.uploads_dir() / fresh_name).exists()


@pytest.mark.anyio
async def test_an_idle_transfer_is_abandoned(owner, fake, monkeypatch):
    made = owner.grant("send")
    started = await begin(owner, made, len(LOG))
    later = time.monotonic() + uploads.IDLE_S + 1
    monkeypatch.setattr(uploads.time, "monotonic", lambda: later)
    await uploads.sweep(owner.fed)
    assert owner.fed.uploads.live == {} and staging() == []
    assert await owner.refused(
        "input.upload_chunk",
        ref(made, upload_id=started["upload_id"], offset=0, data=b64(b"x")),
    ) == ("expired")


@pytest.mark.anyio
async def test_after_a_restart_a_transfer_starts_again_from_zero(owner, fake):
    made = owner.grant("send")
    key = str(uuid.uuid4())
    started = await begin(owner, made, len(LOG), key=key)
    await put(owner, made, started["upload_id"], chunks(LOG)[0])
    again = owner.restarted()
    assert await again.refused(
        "input.upload_chunk",
        ref(made, upload_id=started["upload_id"], offset=0, data=b64(b"x")),
    ) == ("expired")
    assert await begin(again, made, len(LOG), key=key) == {
        "upload_id": started["upload_id"],
        "received": 0,
    }


def test_staging_is_swept_where_no_link_was_ever_made(tmp_path, monkeypatch):
    staged = upload_routes.StagedUpload()
    staged.write(b"x")
    stale = time.time() - shares.PENDING_UPLOAD_TTL_S - 60
    os.utime(upload_routes.uploads_dir() / staged.name, (stale, stale))
    empty = shares.ShareStore(tmp_path / "never.db")
    assert not empty.exists()
    public_uploads.sweep(empty)
    assert staging() == []
    assert not empty.exists()  # nothing created


# ── Send now ──────────────────────────────────────────────────────────
@pytest.fixture
def pushed(monkeypatch):
    calls: list[dict] = []

    async def send_now(key, **kw):
        calls.append({"key": key, **kw})
        return {"session_key": key}

    monkeypatch.setattr(runtime, "send_now", send_now)
    return calls


@pytest.mark.anyio
async def test_send_now_pushes_only_this_grants_own_queued_message(owner, fake, submits, pushed):
    made = owner.grant("send")
    other = owner.grant("send")
    one, two = msg(made), msg(other)
    await owner.call("input.send", one)
    await owner.call("input.send", two)
    op_mine, op_theirs = submits.calls[0][1], submits.calls[1][1]
    running = op_turn("running", state="running")
    operator = op_turn("the operator's", state="queued")
    fake.turns = [
        running,
        {**op_turn("mine", state="queued"), "turn_id": op_mine, "operation_id": op_mine},
        {**op_turn("theirs", state="queued"), "turn_id": op_theirs, "operation_id": op_theirs},
        operator,
    ]
    base = await FakeRuntime.snapshot(fake, made.session_key)
    fake.override = {**base, "active_turn": running["turn_id"], "files": True}
    for queued in (op_theirs, operator["turn_id"]):
        assert await owner.refused("input.send_now", ref(made, queued_turn_id=queued)) == (
            "not_mine"
        )
    assert pushed == []
    assert await owner.call("input.send_now", ref(made, queued_turn_id=op_mine)) == {"sent": True}
    (call,) = pushed
    assert call["turn_id"] == running["turn_id"] and call["queued_turn_id"] == op_mine
    assert call["operation_id"] not in (op_mine, running["turn_id"])  # minted by the owner


@pytest.mark.anyio
async def test_send_now_with_nothing_running_and_under_a_lower_level(owner, fake, submits, pushed):
    made = owner.grant("send")
    one = msg(made)
    await owner.call("input.send", one)
    op = submits.calls[0][1]
    fake.turns = [{**op_turn("mine", state="queued"), "turn_id": op, "operation_id": op}]
    assert await owner.refused("input.send_now", ref(made, queued_turn_id=op)) == "conflict"
    low = owner.grant("suggest")
    assert await owner.refused("input.send_now", ref(low, queued_turn_id=op)) == "no_grant"
    assert pushed == []


# ── the snapshot offers the tools ─────────────────────────────────────
@pytest.mark.anyio
async def test_a_send_grants_snapshot_lists_the_tools_and_its_own_held_uploads(owner, fake):
    made, other = owner.grant("send"), owner.grant("send")
    handle = await upload(owner, made, LOG)
    await upload(owner, other, LOG)
    snap = await owner.call("session.snapshot", ref(made))
    assert snap["tools"] == ["send_now", "upload", "call"]
    assert snap["held_uploads"] == [handle]  # its own, nothing of the other grant's
    assert snap["files"] is True
    remote.check_snapshot(snap)
    viewer = owner.grant("view")
    seen = await owner.call("session.snapshot", ref(viewer))
    assert "tools" not in seen and "held_uploads" not in seen


def test_the_guest_accepts_a_snapshot_with_unknown_tools_and_one_without_any():
    base = {
        "link": "l",
        "turns": [],
        "pending_requests": [],
        "can_send": False,
        "omitted_turns": 0,
        "revision": 1,
        "event_cursor": 1,
    }
    remote.check_snapshot(dict(base))  # an older owner: no tools, the plain composer
    remote.check_snapshot({**base, "tools": ["send_now", "upload", "call"]})
    for bad in (["X; rm"], "upload", ["a"] * 17):
        with pytest.raises(remote.Invalid):
            remote.check_snapshot({**base, "tools": bad})
    with pytest.raises(remote.Invalid):
        remote.check_snapshot({**base, "held_uploads": ["../x"]})


# ── the guest forwards a slice in paced chunks ────────────────────────
@pytest.mark.anyio
async def test_the_guest_forwards_a_slice_in_chunks_and_stops_where_the_owner_is(monkeypatch):
    calls: list[dict] = []
    owner_has = {"n": 0}

    async def read(fed, peer_id, grant_id, verb, extra, *, check, retry=True, **_kw):
        assert verb == "input.upload_chunk" and retry is False  # a write, sent once
        data = base64.b64decode(extra["data"])
        assert len(data) <= uploads.CHUNK_MAX
        calls.append(extra)
        if extra["offset"] == owner_has["n"]:
            owner_has["n"] += len(data)
        return check({"received": owner_has["n"]})

    slept: list[float] = []

    async def sleep(s):
        slept.append(s)

    monkeypatch.setattr(remote, "read", read)
    monkeypatch.setattr(remote.asyncio, "sleep", sleep)
    remote._NEXT_CHUNK.clear()
    data = b"y" * (uploads.CHUNK_MAX * 3 + 5)
    answer = await remote.upload_slice(None, "p" * 32, "g" * 22, "u" * 22, 0, data)
    assert answer == {"received": len(data)} and len(calls) == 4
    assert [c["offset"] for c in calls] == [0, 10240, 20480, 30720]
    # Paced: three chunks a second to one owner, whatever the slice (no time passes here).
    assert uploads.CALLS_PER_S == 3
    assert slept == pytest.approx([1 / 3, 2 / 3, 1.0], abs=0.05)
    # The owner is behind (an answer was lost): the slice stops and says where to resume.
    owner_has["n"] = 5
    calls.clear()
    answer = await remote.upload_slice(None, "p" * 32, "g" * 22, "u" * 22, 10240, data)
    assert answer == {"received": 5} and len(calls) == 1


def test_every_new_code_has_a_status_and_words():
    from agent_sessions.routes import federation as routes

    for code, status in (("expired", 410), ("full", 429), ("not_mine", 403)):
        err = routes._read_error(remote.ReadError(code))
        assert (err.code, err.status) == (code, status) and err.detail
    assert sharing.NO_GRANT in routes._READ_STATUS
    assert inputs.uploads is uploads and store.SCHEMA_VERSION == 16


# ── two real app instances ────────────────────────────────────────────
def test_two_real_instances_upload_a_file_send_it_and_push_it_now(
    two_instances, host, project, monkeypatch
):
    """Beta's browser uploads through beta's routes (slices of 64 KiB, forwarded in paced chunks
    over the channel), alpha's owner stores it, and the message beta sends carries it to the
    agent. The file's name never leaves beta."""
    from types import SimpleNamespace

    from agent_sessions.federation import notices
    from test_federation_inputs import TITLE, _pair_instances, _wait
    from test_native_runtime import ENGINES, ident, settle

    a, b = two_instances
    a_id, b_id = _pair_instances(a, b)
    monkeypatch.setattr(shares, "session_state", lambda prov, native: "live")
    monkeypatch.setattr(notices, "_session_title", lambda key: TITLE)
    monkeypatch.setattr(uploads, "CALLS_PER_S", 1000)  # the pace is pinned above; fast here
    loop = a.server.servers[0].get_loop()

    def on_a(coro):
        return asyncio.run_coroutine_threadsafe(coro, loop).result(60)

    key = on_a(runtime.create_session(ENGINES["codex"], str(project), operation_id=ident()))[
        "session_key"
    ]
    _engine, _, native = key.partition(":")
    monkeypatch.setattr(
        sharing,
        "_session_rows",
        lambda _engine: {
            native: SimpleNamespace(uuid=native, archived=False, first_user_message="")
        },
    )
    made = a.post(
        "/grants", {"session_key": key, "peer_id": b_id, "level": "send", "accept_risk": True}
    )
    assert made.status_code == 201, made.text
    grant = made.json()["grant"]
    rows = lambda: b.http.get("/api/federation/remote", headers=b.read).json()["remote"]  # noqa: E731
    _wait(lambda: rows())
    base = f"/api/federation/remote/{a_id}/{grant['grant_id']}"
    snap = b.http.get(f"{base}/snapshot", headers=b.read).json()
    assert snap["tools"] == ["send_now", "upload", "call"]
    takes_files = snap.get("files") is True
    data = LOG * 3 if takes_files else PNG  # 108 000 bytes: two slices, eleven chunks
    name = "Q3-secret-plans.log" if takes_files else "photo.png"

    client_key = str(uuid.uuid4())
    begun = b.http.post(
        f"{base}/uploads",
        json={"client_key": client_key, "name": name, "size": len(data)},
        headers=b.write,
    )
    assert begun.status_code == 201, begun.text
    upload_id, at = begun.json()["upload_id"], begun.json()["received"]
    assert at == 0
    while at < len(data):
        piece = data[at : at + 64 * 1024]
        r = b.http.post(
            f"{base}/uploads/{upload_id}?offset={at}",
            content=piece,
            headers={**b.write, "Content-Type": "application/octet-stream"},
            timeout=60,
        )
        assert r.status_code == 200, r.text
        at = r.json()["received"]
    ended = b.http.post(f"{base}/uploads/{upload_id}/end", headers=b.write)
    assert ended.status_code == 200 and ended.json() == {"handle": upload_id, "size": len(data)}
    stored = a.fed.store.peer_upload(grant["grant_id"], upload_id)["stored"]
    assert "secret-plans" not in stored and "photo" not in stored
    assert b.http.get(f"{base}/snapshot", headers=b.read).json()["held_uploads"] == [upload_id]

    message = {"client_key": str(uuid.uuid4()), "text": "read this", "attachments": [upload_id]}
    sent = b.http.post(f"{base}/turns", json=message, headers=b.write, timeout=60)
    assert sent.status_code == 202, sent.text
    op = a.fed.store.get_peer_turn(grant["grant_id"], message["client_key"])["operation_id"]
    on_a(settle(key, op))
    (turn,) = b.http.get(f"{base}/snapshot", headers=b.read).json()["turns"]
    # The agent got the file under OUR name; the guest's file name never left beta.
    assert [x["name"] for x in turn["attachments"]] == [stored.split("-", 2)[-1]]
    # Another message cannot take the same file; the words are the guest's to keep.
    again = {"client_key": str(uuid.uuid4()), "text": "again", "attachments": [upload_id]}
    refused = b.http.post(f"{base}/turns", json=again, headers=b.write, timeout=60)
    assert refused.status_code == 410 and refused.json()["code"] == "expired"
    # Send now of a message that is not queued (or not running) is refused, never guessed.
    now = b.http.post(f"{base}/send-now", json={"queued_turn_id": op}, headers=b.write)
    assert now.status_code in (403, 409), now.text


# ── the lifecycle: deletion confirmed, sent only on admission (#2518 review) ─────────────────
def state_of(owner, grant, handle) -> str:
    return owner.st.peer_upload(grant.grant_id, handle)["state"]


def on_disk(owner, grant, handle) -> bool:
    return (upload_routes.uploads_dir() / stored_of(owner, grant, handle)).exists()


@pytest.mark.anyio
async def test_a_refused_retry_releases_only_its_own_claims_and_revoke_drops_only_those(
    owner, fake, submits
):
    """Attempt one (key K, file A) never learns its outcome: A stays claimed. The retry (K, A and
    B) is refused before admission: only B, which THIS attempt claimed, is given back. A revoke
    then drops B and keeps A, whose message may well have reached the agent."""
    made = owner.grant("send")
    a, b = await upload(owner, made, LOG), await upload(owner, made, LOG)
    key = str(uuid.uuid4())
    submits.error = TimeoutError()  # the outcome is unknown, not a refusal
    await owner.refused("input.send", msg(made, client_key=key, attachments=[a]))
    submits.error = runtime.StructuredError(409, "the session's revision moved on")
    refused = msg(made, client_key=key, attachments=[a, b])
    assert await owner.refused("input.send", refused) == "conflict"
    assert owner.st.held_peer_uploads(made.grant_id) == [b]  # A is not this attempt's to free
    await asyncio.to_thread(grants.revoke, owner.st, made.grant_id)
    await uploads.drop_grant(owner.fed, made.grant_id)
    assert on_disk(owner, made, a), "the revoke deleted a file a message may have taken"
    assert not on_disk(owner, made, b)
    assert state_of(owner, made, a) == "claimed" and state_of(owner, made, b) == "dropped"
    # A claim is never swept, however old.
    await uploads.sweep(owner.fed, now=time.time() + 3 * uploads.UNSENT_TTL_S)
    assert on_disk(owner, made, a)


@pytest.mark.anyio
async def test_an_admitted_send_marks_sent_and_a_refused_one_gives_back_for_the_revoke(
    owner, fake, submits
):
    made = owner.grant("send")
    sent, back = await upload(owner, made, LOG), await upload(owner, made, LOG)
    await owner.call("input.send", msg(made, attachments=[sent]))
    assert state_of(owner, made, sent) == "sent"
    submits.error = runtime.StructuredError(409, "the session's revision moved on")
    assert await owner.refused("input.send", msg(made, attachments=[back])) == "conflict"
    assert state_of(owner, made, back) == "held"
    submits.error = runtime.StructuredError(503, "the client went away")  # not a refusal
    unknown = await upload(owner, made, LOG)
    await owner.refused("input.send", msg(made, attachments=[unknown]))
    assert state_of(owner, made, unknown) == "claimed"
    await asyncio.to_thread(grants.revoke, owner.st, made.grant_id)
    await uploads.drop_grant(owner.fed, made.grant_id)
    assert not on_disk(owner, made, back) and on_disk(owner, made, sent)
    assert on_disk(owner, made, unknown)


@pytest.mark.anyio
async def test_a_failed_delete_stays_dropping_and_charged_until_a_sweep_deletes_it(
    owner, fake, monkeypatch
):
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    real = upload_routes.remove_upload

    def broken(stored):
        raise PermissionError("the disk said no")

    monkeypatch.setattr(upload_routes, "remove_upload", broken)
    await asyncio.to_thread(grants.revoke, owner.st, made.grant_id)
    await uploads.drop_grant(owner.fed, made.grant_id)
    assert on_disk(owner, made, handle) and state_of(owner, made, handle) == "dropping"
    assert owner.st.held_peer_uploads(made.grant_id) == []  # no longer attachable
    await uploads.sweep(owner.fed)  # still failing: still dropping, never booked as gone
    assert state_of(owner, made, handle) == "dropping"
    monkeypatch.setattr(upload_routes, "remove_upload", real)
    assert await uploads.sweep(owner.fed) == 1
    assert not on_disk(owner, made, handle) and state_of(owner, made, handle) == "dropped"


@pytest.mark.anyio
async def test_a_cancel_whose_delete_fails_is_refused_as_expired_and_retried(
    owner, fake, monkeypatch
):
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    real = upload_routes.remove_upload
    monkeypatch.setattr(upload_routes, "remove_upload", lambda s: (_ for _ in ()).throw(OSError()))
    await owner.call("input.upload_cancel", ref(made, upload_id=handle))
    assert state_of(owner, made, handle) == "dropping" and on_disk(owner, made, handle)
    assert await owner.refused("input.send", msg(made, attachments=[handle])) == "expired"
    monkeypatch.setattr(upload_routes, "remove_upload", real)
    await uploads.sweep(owner.fed)
    assert state_of(owner, made, handle) == "dropped" and not on_disk(owner, made, handle)


@pytest.mark.anyio
async def test_an_interrupted_drop_is_finished_by_a_reopened_stores_sweep(owner, fake):
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    # The drop began (the row booked) and the process died before the delete.
    owner.st.drop_peer_uploads(grant_id=made.grant_id)
    assert state_of(owner, made, handle) == "dropping" and on_disk(owner, made, handle)
    again = owner.restarted()
    assert await uploads.sweep(again.fed) == 1
    assert state_of(again, made, handle) == "dropped"
    assert not (upload_routes.uploads_dir() / stored_of(again, made, handle)).exists()


def claim_old(owner, grant, handles, key, *, record=False, receipt=False) -> str | None:
    """A claim made two hours ago whose send never learned its outcome."""
    old = time.time() - 2 * 3600
    assert owner.st.claim_peer_uploads(grant.grant_id, handles, key, now=old) is not None
    if not record:
        return None
    op, _ = owner.st.record_peer_turn(
        grant_id=grant.grant_id,
        session_key=grant.session_key,
        peer_id=grant.peer_id,
        client_key=key,
        actor="Robin",
        via="send",
        now=old,
    )
    if receipt:
        owner.st.note_peer_turn(op, handoff="sent")
    return op


@pytest.mark.anyio
async def test_reconcile_settles_only_on_proof(owner, fake, monkeypatch):
    made = owner.grant("send")
    never, receipt, found, paged, absent, unknown, young = [
        await upload(owner, made, LOG) for _ in range(7)
    ]
    claim_old(owner, made, [never], "k-never")
    claim_old(owner, made, [receipt], "k-receipt", record=True, receipt=True)
    op_found = claim_old(owner, made, [found], "k-found", record=True)
    op_paged = claim_old(owner, made, [paged], "k-paged", record=True)
    claim_old(owner, made, [absent], "k-absent", record=True)
    op_unknown = claim_old(owner, made, [unknown], "k-unknown", record=True)
    owner.st.claim_peer_uploads(made.grant_id, [young], "k-young")  # its send may still run
    pages: list = []

    async def snapshot(key, **_kw):
        return {"turns": [{"operation_id": op_found}], "history_before": "p1"}

    async def history(key, *, before, **_kw):
        pages.append(before)
        return {"turns": [{"operation_id": op_paged}], "before": None}

    monkeypatch.setattr(runtime, "snapshot", snapshot)
    monkeypatch.setattr(runtime, "history", history)
    real_admitted = public_uploads.turn_admitted

    async def admitted(session_key, operation_id):
        if operation_id == op_unknown:
            return None  # an error, or the page budget ran out
        return await real_admitted(session_key, operation_id)

    monkeypatch.setattr(public_uploads, "turn_admitted", admitted)
    assert await uploads.reconcile(owner.fed) == 5
    assert state_of(owner, made, never) == "held"  # no turn recorded: it never left
    assert state_of(owner, made, receipt) == "sent"  # the runtime's receipt is on record
    assert state_of(owner, made, found) == "sent"
    assert state_of(owner, made, paged) == "sent" and "p1" in pages
    assert state_of(owner, made, absent) == "held"  # the whole history was read: not there
    assert state_of(owner, made, unknown) == "claimed"  # kept, asked again next round
    assert state_of(owner, made, young) == "claimed"


@pytest.mark.anyio
async def test_admitted_reads_at_most_the_page_budget_then_says_undetermined(monkeypatch):
    async def snapshot(key, **_kw):
        return {"turns": [], "history_before": "p"}

    async def history(key, *, before, **_kw):
        return {"turns": [], "before": "p"}

    monkeypatch.setattr(runtime, "snapshot", snapshot)
    monkeypatch.setattr(runtime, "history", history)
    assert await public_uploads.turn_admitted("codex:x", "op") is None

    async def broken(key, **_kw):
        raise runtime.StructuredError(503, "no client")

    monkeypatch.setattr(runtime, "snapshot", broken)
    assert await public_uploads.turn_admitted("codex:x", "op") is None


@pytest.mark.anyio
async def test_a_release_by_reconcile_waits_for_the_grants_fence(owner, fake, monkeypatch):
    """A retry of the same key claims and submits under the fence: reconcile releases under it
    too, so it never frees a file between that retry's claim and its settle."""
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    claim_old(owner, made, [handle], "k-retry")
    taken: list = []
    real = uploads.fence.run_fenced

    async def spy(directory, grant_id, body, **kw):
        taken.append(grant_id)
        return await real(directory, grant_id, body, **kw)

    monkeypatch.setattr(uploads.fence, "run_fenced", spy)
    assert await uploads.reconcile(owner.fed) == 1
    assert taken == [made.grant_id] and state_of(owner, made, handle) == "held"


@pytest.mark.anyio
async def test_a_send_without_files_touches_no_upload(owner, fake, submits):
    """The path an older guest (no `tools`, no attachments) takes is unchanged."""
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    submits.error = TimeoutError()
    await owner.refused("input.send", msg(made))
    submits.error = runtime.StructuredError(409, "busy")
    assert await owner.refused("input.send", msg(made)) == "conflict"
    submits.error = None
    await owner.call("input.send", msg(made))
    assert state_of(owner, made, handle) == "held"


def test_a_federation_store_at_schema_12_gains_peer_uploads(tmp_path):
    """Migration: a store made before #2518 P2 (at 12) gains `peer_uploads` and moves to 13."""
    import sqlite3

    (tmp_path / "fed").mkdir()
    st = store.Store(tmp_path / "fed")
    st._ensure_schema(st.db_path)
    con = sqlite3.connect(st.db_path)
    con.execute("DROP TABLE peer_uploads")
    for table in ("room_grant_events", "room_grants", "remote_rooms"):  # 14 (#2594) re-adds them
        con.execute(f"DROP TABLE {table}")
    con.execute("DROP TRIGGER grant_reads_end")  # and 16 (#2866) these
    con.execute("DROP TABLE grant_reads")
    con.execute("DELETE FROM meta WHERE key = 'room_generation'")
    con.execute("PRAGMA user_version = 12")
    con.commit()
    con.close()
    st2 = store.Store(tmp_path / "fed")
    st2._ensure_schema(st2.db_path)
    con = sqlite3.connect(st2.db_path)
    assert con.execute("PRAGMA user_version").fetchone()[0] == store.SCHEMA_VERSION == 16
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert "peer_uploads" in tables
    con.close()


# ── review 9562: the fenced recheck, the journaled destination ───────────────────────────────
@pytest.mark.anyio
async def test_a_retry_admitted_after_the_absence_was_read_keeps_its_file(owner, fake, monkeypatch):
    """Reconcile reads the turn as absent; before it takes the grant's fence, a parked retry of
    the same key is admitted (its answer is lost, so its claim is still open). The decision is
    made again under the fence: the claim is settled sent, and the revoke keeps the file."""
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    claim_old(owner, made, [handle], "k-parked", record=True)
    asked: list = []

    async def admitted(session_key, operation_id):
        asked.append(operation_id)
        return len(asked) > 1  # absent at the first look; the retry lands right after it

    monkeypatch.setattr(public_uploads, "turn_admitted", admitted)
    assert await uploads.reconcile(owner.fed) == 1
    assert state_of(owner, made, handle) == "sent"
    await asyncio.to_thread(grants.revoke, owner.st, made.grant_id)
    await uploads.drop_grant(owner.fed, made.grant_id)
    assert on_disk(owner, made, handle), "a file an admitted turn names was deleted"


@pytest.mark.anyio
async def test_a_receipt_recorded_after_the_absence_was_read_keeps_the_claim(
    owner, fake, monkeypatch
):
    made = owner.grant("send")
    handle = await upload(owner, made, LOG)
    op = claim_old(owner, made, [handle], "k-parked", record=True)

    async def absent_then_receipt(session_key, operation_id):
        owner.st.note_peer_turn(op, handoff="sent")  # the retry's delivery is booked
        return False

    monkeypatch.setattr(public_uploads, "turn_admitted", absent_then_receipt)
    assert await uploads.reconcile(owner.fed) == 1
    assert state_of(owner, made, handle) == "sent"


def journaled(owner, grant, handle) -> str | None:
    return owner.st.peer_upload(grant.grant_id, handle)["stored"]


async def upload_unfinished(owner, grant, data: bytes) -> str:
    started = await begin(owner, grant, len(data))
    at = 0
    for piece in chunks(data):
        await put(owner, grant, started["upload_id"], piece, at)
        at += len(piece)
    return started["upload_id"]


@pytest.mark.anyio
async def test_a_store_failure_after_the_install_leaves_the_name_for_the_sweep(
    owner, fake, monkeypatch
):
    made = owner.grant("send")
    upload_id = await upload_unfinished(owner, made, LOG)

    def broken(*_a, **_kw):
        raise store.StoreError("the disk is full")

    real = owner.st.finish_peer_upload
    monkeypatch.setattr(owner.st, "finish_peer_upload", broken)
    assert await owner.refused("input.upload_end", ref(made, upload_id=upload_id)) == (
        "unavailable"
    )
    name = journaled(owner, made, upload_id)
    assert name, "the installed name was never recorded"
    # Not booked, so taken back at once (confirmed); the journaled row stays for the sweep.
    assert not (upload_routes.uploads_dir() / name).exists()
    assert owner.st.peer_upload(made.grant_id, upload_id)["state"] == "receiving"
    monkeypatch.setattr(owner.st, "finish_peer_upload", real)  # never undo(): it drops the pins
    later = time.time() + uploads.RECEIVING_TTL_S + 60
    await uploads.sweep(owner.fed, now=later)
    assert owner.st.peer_upload(made.grant_id, upload_id)["state"] == "dropped"


class Crash(BaseException):
    """The process dies here: nothing after it runs."""


@pytest.mark.anyio
async def test_a_crash_between_install_and_booking_is_cleaned_after_the_restart(
    owner, fake, monkeypatch
):
    made = owner.grant("send")
    upload_id = await upload_unfinished(owner, made, LOG)

    def dies(*_a, **_kw):
        raise Crash()

    monkeypatch.setattr(owner.st, "finish_peer_upload", dies)
    with pytest.raises(Crash):
        await owner.call("input.upload_end", ref(made, upload_id=upload_id))
    name = journaled(owner, made, upload_id)
    assert name and (upload_routes.uploads_dir() / name).exists()
    again = owner.restarted()
    real = upload_routes.remove_upload
    monkeypatch.setattr(upload_routes, "remove_upload", lambda s: (_ for _ in ()).throw(OSError()))
    later = time.time() + uploads.RECEIVING_TTL_S + 60
    await uploads.sweep(again.fed, now=later)  # the delete fails: the row is kept for next round
    assert (upload_routes.uploads_dir() / name).exists()
    assert again.st.peer_upload(made.grant_id, upload_id) is not None
    monkeypatch.setattr(upload_routes, "remove_upload", real)
    await uploads.sweep(again.fed, now=later)
    assert not (upload_routes.uploads_dir() / name).exists()


@pytest.mark.anyio
async def test_a_restarted_transfer_deletes_the_file_its_crashed_install_left(
    owner, fake, monkeypatch
):
    made = owner.grant("send")
    key = str(uuid.uuid4())
    started = await begin(owner, made, len(LOG), key=key)
    upload_id = started["upload_id"]
    at = 0
    for piece in chunks(LOG):
        await put(owner, made, upload_id, piece, at)
        at += len(piece)

    def dies(*_a, **_kw):
        raise Crash()

    monkeypatch.setattr(owner.st, "finish_peer_upload", dies)
    with pytest.raises(Crash):
        await owner.call("input.upload_end", ref(made, upload_id=upload_id))
    left = journaled(owner, made, upload_id)
    again = owner.restarted()
    assert (await begin(again, made, len(LOG), key=key))["received"] == 0
    assert not (upload_routes.uploads_dir() / left).exists()
    at = 0
    for piece in chunks(LOG):
        await put(again, made, upload_id, piece, at)
        at += len(piece)
    await again.call("input.upload_end", ref(made, upload_id=upload_id))
    assert state_of(again, made, upload_id) == "held" and on_disk(again, made, upload_id)


# ── review 9564: an owned destination, installation serialized with every drop ───────────────
@pytest.mark.anyio
async def test_an_interrupted_install_never_deletes_another_uploads_file(owner, fake, monkeypatch):
    """Two uploads stored in the same second: the second one's old-style first candidate is the
    first one's name. The install dies at the link; recovery after the restart must delete only
    a name this upload owns, never the other grant's file."""
    monkeypatch.setattr(upload_routes.time, "strftime", lambda *_a: "20261209-101010")
    day = 86400  # both grants outlive the clock jump below: only the recovery is tested
    first, second = owner.grant("send", expires_in=day), owner.grant("send", expires_in=day)
    other = await upload(owner, first, LOG)
    other_name = stored_of(owner, first, other)
    upload_id = await upload_unfinished(owner, second, LOG)
    real_link = os.link

    def link(src, dst, **kw):
        if (upload_routes.uploads_dir() / dst).exists():
            raise Crash()  # killed at the collision
        real_link(src, dst, **kw)
        raise Crash()  # killed right after its own install

    monkeypatch.setattr(os, "link", link)
    with pytest.raises(Crash):
        await owner.call("input.upload_end", ref(second, upload_id=upload_id))
    monkeypatch.setattr(os, "link", real_link)
    again = owner.restarted()
    await uploads.sweep(again.fed, now=time.time() + uploads.RECEIVING_TTL_S + 60)
    assert (upload_routes.uploads_dir() / other_name).exists(), "recovery deleted another file"
    mine = journaled(again, second, upload_id)
    assert mine and mine != other_name and upload_id in mine
    assert not (upload_routes.uploads_dir() / mine).exists()


async def parked_install(owner, grant, upload_id, monkeypatch):
    """`input.upload_end` held between journaling its name and linking its file."""
    gate, parked = threading.Event(), threading.Event()
    real = owner.st.journal_peer_upload

    def journal(*a, **kw):
        out = real(*a, **kw)
        parked.set()
        gate.wait(10)
        return out

    monkeypatch.setattr(owner.st, "journal_peer_upload", journal)
    ending = asyncio.ensure_future(owner.call("input.upload_end", ref(grant, upload_id=upload_id)))
    assert await asyncio.to_thread(parked.wait, 10)
    return gate, ending


def failing_compensation(monkeypatch) -> dict:
    """The compensating unlink of an installed file fails (by path, as the installer unlinks)."""
    failing = {"on": True}
    real = os.unlink

    def unlink(path, *a, **kw):
        p = os.fspath(path)
        if failing["on"] and "/" in p and "shared-" in p:
            raise PermissionError(13, "injected")
        return real(path, *a, **kw)

    monkeypatch.setattr(os, "unlink", unlink)
    return failing


@pytest.mark.anyio
@pytest.mark.parametrize("how", ["cancel", "revoke"])
async def test_a_drop_during_a_parked_install_waits_and_leaves_no_file(
    owner, fake, monkeypatch, how
):
    made = owner.grant("send")
    upload_id = await upload_unfinished(owner, made, LOG)
    gate, ending = await parked_install(owner, made, upload_id, monkeypatch)
    failing = failing_compensation(monkeypatch)

    async def drop():
        if how == "cancel":
            await owner.call("input.upload_cancel", ref(made, upload_id=upload_id))
        else:
            await asyncio.to_thread(grants.revoke, owner.st, made.grant_id)
            await uploads.drop_grant(owner.fed, made.grant_id)

    dropping = asyncio.ensure_future(drop())
    await asyncio.sleep(0.3)  # a drop that does not wait for the install finishes here
    gate.set()
    await asyncio.gather(ending, dropping, return_exceptions=True)
    failing["on"] = False
    await uploads.sweep(owner.fed)
    row = owner.st.peer_upload(made.grant_id, upload_id)
    assert row is not None and row["state"] == "dropped"
    assert (
        row["stored"] and not (upload_routes.uploads_dir() / row["stored"]).exists()
    ), "the installed file outlived its row"


@pytest.mark.anyio
async def test_a_failed_compensation_leaves_a_row_the_next_sweep_finishes(owner, fake, monkeypatch):
    made = owner.grant("send")
    upload_id = await upload_unfinished(owner, made, LOG)

    def broken(*_a, **_kw):
        raise store.StoreError("the disk is full")

    monkeypatch.setattr(owner.st, "finish_peer_upload", broken)
    real_remove = upload_routes.remove_upload
    monkeypatch.setattr(upload_routes, "remove_upload", lambda s: (_ for _ in ()).throw(OSError()))
    assert await owner.refused("input.upload_end", ref(made, upload_id=upload_id)) == (
        "unavailable"
    )
    name = journaled(owner, made, upload_id)
    assert name and (upload_routes.uploads_dir() / name).exists()
    assert owner.st.peer_upload(made.grant_id, upload_id)["state"] == "receiving"
    monkeypatch.setattr(upload_routes, "remove_upload", real_remove)
    monkeypatch.setattr(
        owner.st, "finish_peer_upload", store.Store.finish_peer_upload.__get__(owner.st)
    )
    await uploads.sweep(owner.fed, now=time.time() + uploads.RECEIVING_TTL_S + 60)
    assert not (upload_routes.uploads_dir() / name).exists()
