"""Secret FILES delivered to a paired instance (#2500 P3), and the one-grant-per-value rule.

A file never rides in an OPEN: ``variable.deliver`` names its size, SHA-256 and display name,
and the receiver fetches the bytes with ``variable.fetch`` (chunked and measured like #2128's
transfers), bound to the grant's current revision and digest, authorized twice per chunk. The
same revision fence, ordered application, lease, tombstones and redaction as a scalar apply.

Every credential here is SYNTHETIC. Two real federation services over the in-memory transport,
each with its own explicit directory; the variables library is shared by both (one process).
"""

from __future__ import annotations

import asyncio
import hashlib
import os

import pytest

from agent_sessions import template_secrets, variables
from agent_sessions.federation import channel as ch
from agent_sessions.federation import library, secret_delivery, store
from federation_helpers import until
from test_federation_secret_delivery import (
    GRANT,
    UID,
    Receiver,
    _grant,
    _paired,
    _status,
    frame,
    project,  # noqa: F401 — the fixture
)
from test_federation_service import _stop

SD = secret_delivery

PEM = (
    b"-----BEGIN PRIVATE KEY-----\n"
    b"synthetic-file-line-AAAA1111BBBB2222CCCC3333\n"
    b"synthetic-file-line-DDDD4444EEEE5555FFFF6666\n"
    b"-----END PRIVATE KEY-----\n"
)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def _no_hook(monkeypatch):
    monkeypatch.setattr(SD, "_step_hook", None)


def library_file(name: str = "deploy_key", data: bytes = PEM, file_name: str = "AuthKey.p8"):
    rec = variables.create({"name": name, "kind": "secret_file"})
    return variables.put_file(rec["id"], data, file_name, rec["updated_at"])


def replace_file(rec: dict, data: bytes, file_name: str = "AuthKey.p8") -> dict:
    current = next(v for v in variables.library()["variables"] if v["id"] == rec["id"])
    return variables.put_file(rec["id"], data, file_name, current["updated_at"])


def _file_frame(rev=1, seq=1, data=PEM, name="AuthKey.p8"):
    return SD.deliver_args(
        {
            "grant_id": GRANT,
            "variable_uid": UID,
            "revision": rev,
            "renewal_seq": seq,
            "lease_seconds": 3600,
            "file": {"size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "name": name},
            "sent_at": SD._wall(),
        }
    )


# ── the wire ──────────────────────────────────────────────────────────


def test_a_deliver_carries_a_value_or_a_file_description_never_both_and_never_bytes():
    a = _file_frame()
    assert a["file"]["size"] == len(PEM) and "value" not in a and "data" not in a
    bad = {
        "grant_id": GRANT,
        "variable_uid": UID,
        "revision": 1,
        "renewal_seq": 1,
        "lease_seconds": 60,
        "sent_at": SD._wall(),
    }
    for extra in (
        {},  # neither
        {"value_b64": SD.encode_value("synthetic-value-1"), "file": a["file"]},  # both
        {"file": {**a["file"], "size": SD.FILE_MAX_BYTES + 1}},
        {"file": {**a["file"], "name": "../escape"}},
        {"file": {**a["file"], "name": "a/b"}},
        {"file": {**a["file"], "sha256": "x" * 64}},
        {"file": {**a["file"], "data": "AAAA"}},  # bytes never ride in the OPEN
    ):
        with pytest.raises(ch.BadArgs):
            SD.deliver_args({**bad, **extra})


def test_a_fetch_answer_is_measured_and_halved_to_fit_the_answer_budget():
    data = os.urandom(SD.FILE_MAX_BYTES)
    got = bytearray()
    while len(got) < len(data):
        r = SD.fetch_chunk(data, len(got))
        assert len(ch.encode_answer({"ok": True, "result": r})) <= library.BUDGET
        got += __import__("base64").b64decode(r["data"])
    assert bytes(got) == data


# ── the receiver ──────────────────────────────────────────────────────


def test_a_file_copy_is_applied_in_order_and_served_as_bytes(tmp_path, project):  # noqa: F811
    r = Receiver(tmp_path)
    a = _file_frame()
    with pytest.raises(SD.Refusal):  # nothing applies without the fetched bytes
        r.deliver(a)
    assert r.row() is None and r.files() == []
    r.deliver({**a, "data": PEM})
    row = r.row()
    assert (row["kind"], row["file_name"], row["file_size"]) == (
        "secret_file",
        "AuthKey.p8",
        len(PEM),
    )
    assert r.files() == [f"{r.mirror}.{GRANT}.1.bin"]
    r.bind(project, name="deploy_key", agent_access=True)
    holder = SD.offered(r.st, project)[0]["deploy_key"]
    assert holder["kind"] == "secret_file" and holder["file"] == {
        "name": "AuthKey.p8",
        "size": len(PEM),
    }
    assert PEM.decode() not in repr(holder)
    assert SD.value_for(r.st, holder) == PEM
    # Never text for a template send or an MCP credential, never "launch resolution" text.
    assert SD.text_for(r.st, holder, need_access=True) is None
    with pytest.raises(SD.Unusable):
        SD.resolve(r.st, project, "deploy_key")
    view = SD.received(r.st)[0]
    assert view["kind"] == "secret_file" and view["file"]["name"] == "AuthKey.p8"
    # The kind never changes under one id.
    with pytest.raises(SD.Refusal) as exc:
        r.deliver(frame(2, 2))
    assert exc.value.code == "conflict"


def test_the_reconciler_keeps_a_binary_file_copy(tmp_path, project):  # noqa: F811
    # A secret FILE need not be text: the reconciler checks that the committed value OPENS, never
    # that it decodes, so a binary copy is neither destroyed nor marked as needing repair.
    data = bytes(range(256)) * 4  # not UTF-8
    r = Receiver(tmp_path)
    r.deliver({**_file_frame(data=data), "data": data})
    r.bind(project, name="deploy_key", agent_access=True)
    SD._VERIFIED.clear()  # as after a restart: nothing cached
    assert SD.reconcile(r.st) == {"lapsed": 0, "destroyed": 0, "repair": 0}
    assert r.files() == [f"{r.mirror}.{GRANT}.1.bin"] and not r.row()["needs_repair"]
    holder = SD.offered(r.st, project)[0]["deploy_key"]
    assert SD.value_for(r.st, holder) == data


def test_a_utf8_file_is_redacted_line_by_line_and_a_binary_one_is_the_residual(tmp_path):
    st = store.Store()
    peer = st.trust(os.urandom(32), name="owner", endpoints=[])
    SD.apply_deliver(st, peer.peer_id, {**_file_frame(), "data": PEM}, SD._monotonic())
    line = "synthetic-file-line-AAAA1111BBBB2222CCCC3333"
    assert line not in template_secrets.redact_text(f"the key line is {line}")
    binary = b"\x00\xff\xfe" + os.urandom(64)
    uid2 = "f" * 32
    SD.apply_deliver(
        st,
        peer.peer_id,
        {**_file_frame(data=binary), "variable_uid": uid2, "grant_id": "Z" * 22, "data": binary},
        SD._monotonic(),
    )
    # A binary file contributes nothing and never makes redaction fail.
    assert template_secrets.redaction_values()


# ── the owner ─────────────────────────────────────────────────────────


def test_a_secret_file_can_be_granted_up_to_the_library_cap_and_never_a_sign_in(tmp_path):
    st = store.Store(tmp_path / "own")
    peer = st.trust(os.urandom(32), name="peer", endpoints=[])
    rec = library_file()
    g = SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id, accept_risk=True)
    assert g.state == "live"
    plan = SD.prepare(st, g.grant_id, peer.peer_id, "deliver")
    assert plan is not None
    verb, args, size = plan
    assert verb == "variable.deliver" and "value_b64" not in args
    assert args["file"] == {
        "size": len(PEM),
        "sha256": hashlib.sha256(PEM).hexdigest(),
        "name": "AuthKey.p8",
    }
    assert size <= ch.OPEN_INFO_MAX and PEM.decode() not in repr(args)

    # An MCP server's sign-in holder is a login: never shared.
    signin = library_file("srv_sign_in", b'{"grant_id": "synthetic"}', "sign-in.json")
    from agent_sessions import mcp_registry

    real = mcp_registry.read
    mcp_registry.read = lambda: {
        "servers": [{"settings": [{"kind": "sign_in", "variable": "srv_sign_in"}]}]
    }
    try:
        with pytest.raises(SD.DeliveryError) as exc:
            SD.create_variable_grant(
                st, variable_id=signin["id"], peer_id=peer.peer_id, accept_risk=True
            )
        assert exc.value.code == "not_shareable"
    finally:
        mcp_registry.read = real


def _signs_in(monkeypatch, *names: str) -> None:
    from agent_sessions import mcp_registry

    servers = [{"settings": [{"kind": "sign_in", "variable": n}]} for n in names]
    monkeypatch.setattr(mcp_registry, "read", lambda: {"servers": servers})


def test_a_file_that_becomes_a_sign_in_after_its_grant_is_never_sent_again(tmp_path, monkeypatch):
    # The exclusion is read at every owner-side use, not only at grant time: a shared file the
    # registry later takes as a server's sign-in (and then renews) ends its grants, deliver and
    # renew alike, and is never authorized again.
    from agent_sessions.federation import grants

    st = store.Store(tmp_path / "own")
    peer = st.trust(os.urandom(32), name="peer", endpoints=[])
    one, two = library_file("key_one"), library_file("key_two")
    g1, g2 = (
        SD.create_variable_grant(st, variable_id=r["id"], peer_id=peer.peer_id, accept_risk=True)
        for r in (one, two)
    )
    assert SD.prepare(st, g2.grant_id, peer.peer_id, "deliver") is not None
    _signs_in(monkeypatch, "key_one", "key_two")
    replace_file(
        one, b'{"grant_id": "synthetic-refresh"}', "sign-in.json"
    )  # the registry renews it
    for g, action in ((g1, "deliver"), (g2, "renew")):
        assert (
            grants.authorize(st, g.grant_id, peer.peer_id, None, kind=SD.KIND, need=SD.LEVEL)
            is None
        )
        assert SD.prepare(st, g.grant_id, peer.peer_id, action) is None
        ended = SD.get_grant(st, g.grant_id)
        assert (ended.state, ended.end_reason) == ("revoked", "sign_in")
    with pytest.raises(SD.DeliveryError) as exc:
        SD.create_variable_grant(st, variable_id=one["id"], peer_id=peer.peer_id, accept_risk=True)
    assert exc.value.code == "not_shareable"


def test_an_unreadable_registry_sends_nothing_and_ends_nothing(tmp_path, monkeypatch):
    from agent_sessions import mcp_registry
    from agent_sessions.federation import grants

    st = store.Store(tmp_path / "own")
    peer = st.trust(os.urandom(32), name="peer", endpoints=[])
    rec = library_file()
    g = SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id, accept_risk=True)

    def unreadable():
        raise OSError("synthetic: the registry can't be read")

    monkeypatch.setattr(mcp_registry, "read", unreadable)
    assert grants.authorize(st, g.grant_id, peer.peer_id, None, kind=SD.KIND, need=SD.LEVEL) is None
    assert SD.prepare(st, g.grant_id, peer.peer_id, "deliver") is None
    assert SD.get_grant(st, g.grant_id).state == "live"  # undecided: not ended either
    with pytest.raises(SD.DeliveryError) as exc:
        SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id, accept_risk=True)
    assert exc.value.code == "unavailable"


# ── two real instances ────────────────────────────────────────────────


@pytest.mark.anyio
async def test_two_instances_deliver_a_file_in_chunks_follow_a_replacement_and_revoke(
    tmp_path,
    monkeypatch,
    project,  # noqa: F811
):
    monkeypatch.setattr(SD, "FETCH_CHUNK_BYTES", 64 * 1024)  # several chunks
    big = os.urandom(200 * 1024)
    p = await _paired(tmp_path, monkeypatch)
    try:
        rec = library_file(data=big)
        g = await asyncio.to_thread(_grant, p, rec)
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: _status(p, g.grant_id) == "delivered", timeout=20)
        row = p.row(rec["id"])
        assert row["kind"] == "secret_file" and row["file_size"] == len(big)
        await asyncio.to_thread(
            SD.bind, p.b.store, p.mirror(rec["id"]), project, name="deploy_key", agent_access=True
        )
        holder = SD.offered(p.b.store, project)[0]["deploy_key"]
        assert SD.value_for(p.b.store, holder) == big

        # The owner replaces the file: a new revision, fetched again, the old bytes gone.
        new = os.urandom(150 * 1024)
        await asyncio.to_thread(replace_file, rec, new, "AuthKey-2.p8")
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: (p.row(rec["id"]) or {"revision": 0})["revision"] == 2, timeout=20)
        assert SD.value_for(p.b.store, holder) is None  # the old holder is not current
        holder = SD.offered(p.b.store, project)[0]["deploy_key"]
        # The row commits before its value flips visible; between the two a read fails closed.
        await until(lambda: SD.value_for(p.b.store, holder) is not None, timeout=20)
        assert SD.value_for(p.b.store, holder) == new
        assert holder["file"]["name"] == "AuthKey-2.p8"

        # A revoke: the copy and its bindings are gone, the owner shows it deleted.
        await asyncio.to_thread(SD.revoke_variable_grant, p.a.store, g.grant_id)
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: p.row(rec["id"]) is None, timeout=20)
        await until(lambda: _status(p, g.grant_id) == "deleted", timeout=20)
        assert SD.value_for(p.b.store, holder) is None
    finally:
        await _stop(p.a, p.b)


@pytest.mark.anyio
async def test_a_fetch_is_refused_for_another_revision_digest_or_after_a_revoke(
    tmp_path, monkeypatch
):
    p = await _paired(tmp_path, monkeypatch)
    try:
        rec = library_file()
        g = await asyncio.to_thread(_grant, p, rec)
        # The owner's sender would end the grant for good if its round fell into the moment below
        # where the file is a sign-in (it did, on a CI run); what a fetch answers is the subject.
        monkeypatch.setattr(SD, "prepare", lambda *_a: None)
        chan = p.b.channel_for(p.a.peer_id)
        good = {
            "grant_id": g.grant_id,
            "revision": 1,
            "sha256": hashlib.sha256(PEM).hexdigest(),
            "offset": 0,
        }
        r = await chan.call("variable.fetch", good)
        assert r["size"] == len(PEM)
        for bad, code in (
            ({**good, "sha256": "0" * 64}, "stale"),
            ({**good, "offset": len(PEM)}, "stale"),
        ):
            with pytest.raises(ch.CallError) as exc:
                await chan.call("variable.fetch", bad)
            assert code in str(exc.value)
        # The file became a server's sign-in: the same grant fetches nothing more.
        with pytest.MonkeyPatch.context() as mp:
            _signs_in(mp, rec["name"])
            with pytest.raises(ch.CallError) as exc:
                await chan.call("variable.fetch", good)
            assert SD.NO_GRANT in str(exc.value)
        r = await chan.call("variable.fetch", good)  # (the control: the grant itself still holds)
        assert r["size"] == len(PEM)
        # Another peer's view of the grant, or after a revoke: the one refusal.
        await asyncio.to_thread(SD.revoke_variable_grant, p.a.store, g.grant_id)
        with pytest.raises(ch.CallError) as exc:
            await chan.call("variable.fetch", good)
        assert SD.NO_GRANT in str(exc.value)
    finally:
        await _stop(p.a, p.b)


@pytest.mark.parametrize("start", [5, 6, 7, 8])
def test_a_store_at_5_to_8_takes_schema_9_after_a_backup_and_its_copies_stay_scalars(
    tmp_path, start
):
    """Schema 9 (P3) adds a copy's kind and a file's name and size, in place, after a complete
    backup, chained after every earlier step (#2525's 8 included); a copy delivered before it
    reads as a scalar secret, and a build that knows 8 at most refuses the migrated file."""
    import sqlite3

    d = tmp_path / "fed"
    d.mkdir()
    db = d / store.DB_FILE
    con = sqlite3.connect(db)
    for n in range(1, start + 1):
        for stmt in getattr(store, f"_SCHEMA_V{n}"):
            con.execute(stmt)
    if start >= 6:  # delivered copies exist from schema 6
        con.execute(
            "INSERT INTO variable_mirrors (mirror_id, peer_id, grant_id, variable_uid, revision,"
            " renewal_seq, lease_until, created_at, updated_at)"
            " VALUES ('m', 'P', 'G', 'u', 1, 1, 0, 0, 0)"
        )
    con.execute(f"PRAGMA user_version={start}")
    con.commit()
    con.close()
    st = store.Store(d)
    with st._connect() as c:
        row = c.execute("SELECT kind, file_name, file_size FROM variable_mirrors").fetchone()
        cols = {r[1] for r in c.execute("PRAGMA table_info(grants)")}
    assert row is None if start < 6 else tuple(row) == ("secret", None, None)
    assert "guardrails" in cols  # #2525's step 8 ran too when it was missing
    # #2128 P3 took 10, #2347 P2 11, #2347 P3 12, #2518 P2 13, #2594 14
    assert store.SCHEMA_VERSION == 16
    assert list(d.glob(f"federation.db.bak-v{start}-*"))
    # A build that knows 8 at most refuses the newer file and changes nothing.
    before = db.read_bytes()
    import unittest.mock as um

    with um.patch.object(store, "SCHEMA_VERSION", 8), pytest.raises(store.StoreUnsupported):
        store.Store(d)._ensure_schema(db)
    assert db.read_bytes() == before
