"""Library sharing at `edit` (#2128 P3): a peer proposes, the owner decides.

The owner's item is written only by an accept (or the owner's opt-in automatic apply), through
its store's compare-and-swap against the revision the change was made against. Two `paired`
instances in one process, as in `test_federation_library`: they share this process's Library
stores, so the owner's `brief` and the receiver's mirror `peer-<alpha>-brief` live side by side,
and both read the same secret inventory (a test of the proposer's own scan stops before the
owner is ever called).
"""

# ruff: noqa: F811 — fixtures imported from the other federation test modules
from __future__ import annotations

import asyncio
import base64
import hashlib
import sqlite3

import pytest

from agent_sessions import variables
from agent_sessions.federation import channel as ch
from agent_sessions.federation import library, library_edit, library_ids, store, verbs
from agent_sessions.gallery import skills as skill_library
from agent_sessions.playbooks import store as playbook_store
from agent_sessions.sharebundle import format as fmt
from agent_sessions.sharebundle import template_kinds
from test_federation_library import (  # noqa: F401
    SECRET,
    _store_secret,
    accept,
    anyio_backend,
    catch_up,
    lib,
    mid,
    mirror,
    playbook_files,
    quiet,
    seed_playbook,
    share,
    skill,
)
from test_federation_routes import Instance, _client, _login, _wait  # noqa: F401
from test_federation_sharing import paired

GID = "g" * 22
PHRASE = "violet harbour lantern"  # a stored secret that looks like no credential
OP = "o" * 22
REV = "r" * 64


# ── helpers ───────────────────────────────────────────────────────────
async def edit_share(p, monkeypatch, kind: str = "skill", item_id: str = "brief", **kw):
    """Share at `edit` and accept the first update on beta: its mirror holds the owner's item."""
    await quiet(p, monkeypatch)
    p.pause_owner_rounds(monkeypatch)
    made = await share(p, kind, item_id, level="edit", **kw)
    await catch_up(p)
    await accept(p, made)
    return made


async def propose(p, made, files: dict[str, str]) -> store.LibraryOutbox:
    """Beta proposes ``files`` for its mirror and sends it; its outbox row after the send."""
    row = await asyncio.to_thread(
        library_edit.prepare, p.b.store, p.a.peer_id, made.grant_id, files, base(p, made)
    )
    await library_edit.send(p.b, row)
    return outbox(p, made)


def base(p, made) -> str:
    """The owner revision beta's editor opens (what the SPA sends back with the edit)."""
    return library_edit.editable(p.b.store, p.a.peer_id, made.grant_id)["base_revision"]


def outbox(p, made) -> store.LibraryOutbox | None:
    rows = [o for o in p.b.store.library_outbox(p.a.peer_id) if o.grant_id == made.grant_id]
    return rows[-1] if rows else None


def proposals(p) -> list[store.LibraryProposal]:
    return p.a.store.library_proposals()


def owner_text(sid: str = "brief") -> str:
    return skill_library.get(sid)["files"]["SKILL.md"]


def one_item(kind: str, item_id: str, files: dict[str, str], title: str = "t") -> bytes:
    return fmt.write(
        [
            {
                "kind": kind,
                "id": item_id,
                "title": title,
                "files": {k: v.encode() for k, v in files.items()},
            }
        ],
        created_at="2026-12-08T00:00:00Z",
        app_version="test",
    )


def propose_args(made, op: str, base: str, data: bytes, offset: int = 0, n: int | None = None):
    part = data[offset : offset + (n or len(data))]
    return {
        "grant_id": made.grant_id,
        "revision": made.revision,
        "operation_id": op,
        "base_revision": base,
        "digest": hashlib.sha256(data).hexdigest(),
        "size": len(data),
        "offset": offset,
        "data": base64.b64encode(part).decode("ascii"),
    }


async def receive(p, made, op: str, base: str, text: str) -> dict:
    """The owner takes a whole proposal of ``brief``'s SKILL.md = ``text`` from beta."""
    data = one_item("skill", made.item_id, {"SKILL.md": text})
    grant = p.a.store.get_library_grant(made.grant_id)
    return await asyncio.to_thread(
        library_edit.receive,
        p.a.store,
        p.b.peer_id,
        grant,
        op,
        base,
        hashlib.sha256(data).hexdigest(),
        data,
    )


async def decide(p, op: str) -> dict:
    return await library_edit.accept(p.a, p.b.peer_id, op, reviewed=True)


# ── the store and the in-place write ──────────────────────────────────
def test_the_owners_skill_is_replaced_in_place_only_against_the_revision_it_was_based_on(lib):
    rev = skill("brief", "# brief\n\nfirst\n")
    out = skill_library.replace_shared("brief", rev, {"SKILL.md": "# brief\n\nsecond\n"})
    assert out["revision"] != rev and skill_library.get("brief")["revision"] == out["revision"]
    assert "second" in skill_library.get("brief")["files"]["SKILL.md"]
    # A change based on the old revision is stale: nothing is written.
    with pytest.raises(playbook_store.Conflict):
        skill_library.replace_shared("brief", rev, {"SKILL.md": "# brief\n\nthird\n"})
    assert "second" in skill_library.get("brief")["files"]["SKILL.md"]
    with pytest.raises(playbook_store.Conflict):
        skill_library.replace_shared("missing", rev, {"SKILL.md": "x"})


def test_a_mirror_is_never_written_by_the_owners_path(lib):
    mirror_id = library_ids.mirror_id("skill", "a" * 32, "brief")
    with pytest.raises(playbook_store.Conflict):
        skill_library.replace_shared(mirror_id, "0" * 64, {"SKILL.md": "x"})


def test_the_proposal_tables_refuse_a_state_they_do_not_know(tmp_path):
    st = store.Store(tmp_path / "fed")
    assert st.library_proposals() == [] and st.library_outbox() == []
    st.list_peers()  # creates the file
    with st._write() as con, pytest.raises(sqlite3.IntegrityError):
        con.execute(
            "INSERT INTO library_proposals (peer_id, operation_id, grant_id, item_kind, item_id,"
            " title, base_revision, revision, digest, size, state, received_at)"
            " VALUES ('p', 'o', 'g', 'skill', 'x', 't', 'b', 'r', 'd', 1, 'merged', 0)"
        )


@pytest.mark.parametrize("start", [5, 6, 7, 8, 9])
def test_a_store_at_5_to_9_takes_the_proposal_tables_after_a_backup_and_keeps_its_rows(
    tmp_path, start
):
    """Schema 10 is two new tables, chained after every earlier step (#2518's 8 and #2500 P3's 9
    included): a file at 5…9 takes them in place, after a backup, and its existing rows stay. A
    build that knows 9 at most refuses the migrated file untouched."""
    d = tmp_path / "fed"
    d.mkdir()
    db = d / store.DB_FILE
    con = sqlite3.connect(db)
    for step in range(1, start + 1):
        for stmt in getattr(store, f"_SCHEMA_V{step}"):
            con.execute(stmt)
    con.execute(
        "INSERT INTO peers (peer_id, public_key, name, state, endpoints, revision, created_at,"
        " updated_at) VALUES ('P', x'01', 'old', 'trusted', '[]', 1, 0, 0)"
    )
    con.execute(f"PRAGMA user_version={start}")
    con.commit()
    con.close()
    st = store.Store(d)
    assert st.library_proposals() == [] and st.library_outbox() == []
    con = sqlite3.connect(db)
    assert con.execute("PRAGMA user_version").fetchone()[0] == store.SCHEMA_VERSION == 12
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"library_proposals", "library_outbox", "library_grants", "variable_mirrors"} <= tables
    mirror_cols = {r[1] for r in con.execute("PRAGMA table_info(variable_mirrors)")}
    assert {"kind", "file_name", "file_size"} <= mirror_cols  # #2500 P3's 9 ran when missing
    assert con.execute("SELECT name FROM peers").fetchone()[0] == "old"
    con.close()
    backups = list(d.glob(f"federation.db.bak-v{start}-*"))
    assert backups
    old = sqlite3.connect(backups[0])
    assert old.execute("PRAGMA user_version").fetchone()[0] == start
    old.close()
    before = db.read_bytes()
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(store, "SCHEMA_VERSION", 9)
        with pytest.raises(store.StoreUnsupported):
            store.Store(d).list_peers()
    assert db.read_bytes() == before


def test_the_proposal_verbs_take_a_grant_an_operation_and_a_chunk_and_nothing_else():
    propose_verb = verbs.PEER["library.propose"]
    assert propose_verb.handle is library_edit.library_propose
    good = {
        "grant_id": GID,
        "revision": 1,
        "operation_id": OP,
        "base_revision": REV.replace("r", "a"),
        "digest": "d" * 64,
        "size": 10,
        "offset": 0,
        "data": "eA==",
    }
    assert propose_verb.validate(dict(good)) == good
    for bad in (
        {**good, "operation_id": "x"},
        {**good, "base_revision": "nope"},
        {**good, "digest": "D" * 64},
        {**good, "size": 0},
        {**good, "size": library_edit.PROPOSAL_BYTES_MAX + 1},
        {**good, "offset": -1},
        {**good, "data": ""},
        {**good, "path": "SKILL.md"},
        {**good, "item_id": "brief"},
        {k: v for k, v in good.items() if k != "operation_id"},
    ):
        with pytest.raises(ch.BadArgs):
            propose_verb.validate(dict(bad))
    status = verbs.PEER["library.proposal_status"]
    assert status.validate({"grant_id": GID, "operation_id": OP}) == {
        "grant_id": GID,
        "operation_id": OP,
    }
    with pytest.raises(ch.BadArgs):
        status.validate({"grant_id": GID, "operation_id": OP, "state": "applied"})


# ── a proposal, end to end ────────────────────────────────────────────
@pytest.mark.anyio
async def test_a_proposal_waits_for_review_and_nothing_reaches_the_owner_before_accept(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        edits = await asyncio.to_thread(
            library_edit.editable, p.b.store, p.a.peer_id, made.grant_id
        )
        assert edits["base_revision"] == rev
        assert edits["files"] == [{"path": "SKILL.md", "text": "# brief\n\nfirst\n"}]
        row = await propose(p, made, {"SKILL.md": "# brief\n\nsecond\n"})
        assert row.state == "pending"
        # Review mode (the default): the owner's skill has not moved.
        assert skill_library.get("brief")["revision"] == rev
        [waiting] = proposals(p)
        assert (waiting.state, waiting.peer_id, waiting.item_id, waiting.base_revision) == (
            "pending",
            p.b.peer_id,
            "brief",
            rev,
        )
        shown = await asyncio.to_thread(
            library_edit.review, p.a.store, p.b.peer_id, waiting.operation_id
        )
        assert shown["scan"] == {"ok": True} and not shown["stale"]
        assert [f["path"] for f in shown["files"]] == ["SKILL.md"]
        assert "+second" in shown["files"][0]["diff"]
        out = await decide(p, waiting.operation_id)
        assert out["applied"] and "second" in owner_text()
        assert p.a.store.library_proposal(p.b.peer_id, waiting.operation_id).state == "applied"
        # The proposer reads its receipt; the change comes back as an ordinary update.
        await library_edit.poll(p.b, p.a.peer_id)
        assert outbox(p, made).state == "applied"
        await catch_up(p)
        await accept(p, made)
        assert "second" in skill_library.get(mid(p, "brief"))["files"]["SKILL.md"]


@pytest.mark.anyio
async def test_a_reject_writes_nothing_and_the_proposer_reads_it(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        await propose(p, made, {"SKILL.md": "# brief\n\nsecond\n"})
        [waiting] = proposals(p)
        await asyncio.to_thread(library_edit.reject, p.a.store, p.b.peer_id, waiting.operation_id)
        assert skill_library.get("brief")["revision"] == rev
        with pytest.raises(library_edit.library_sync.SyncError):
            await decide(p, waiting.operation_id)
        await library_edit.poll(p.b, p.a.peer_id)
        assert outbox(p, made).state == "rejected"


@pytest.mark.anyio
async def test_a_large_proposal_travels_in_measured_chunks(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        sizes = []
        real = ch.Channel.call

        async def counted(self, verb, args=None, **kw):
            if verb == "library.propose":
                sizes.append(len(ch.json.dumps({"verb": verb, "args": args}).encode()))
            return await real(self, verb, args, **kw)

        monkeypatch.setattr(ch.Channel, "call", counted)
        body = "".join(f"Line {i}: keep the summary plain.\n" for i in range(3000))
        row = await propose(p, made, {"SKILL.md": "# brief\n\n" + body})
        assert row.state == "pending" and len(sizes) > 5
        assert max(sizes) <= ch.OPEN_INFO_MAX
        [waiting] = proposals(p)
        await decide(p, waiting.operation_id)
        assert owner_text().endswith(body)


# ── the regressions ───────────────────────────────────────────────────
@pytest.mark.anyio
async def test_two_proposals_on_one_revision_accepted_concurrently_apply_once(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        one = await receive(p, made, "1" * 22, rev, "# brief\n\none\n")
        two = await receive(p, made, "2" * 22, rev, "# brief\n\ntwo\n")
        assert one["state"] == two["state"] == "pending"
        results = await asyncio.gather(
            decide(p, "1" * 22), decide(p, "2" * 22), return_exceptions=True
        )
        applied = [r for r in results if isinstance(r, dict)]
        refused = [r for r in results if isinstance(r, library_edit.library_sync.SyncError)]
        assert len(applied) == 1 and len(refused) == 1 and refused[0].code == "stale"
        states = sorted(
            p.a.store.library_proposal(p.b.peer_id, op).state for op in ("1" * 22, "2" * 22)
        )
        assert states == ["applied", "stale"]
        # Never a lost update: the owner holds exactly the one that applied.
        winner = (
            "one" if p.a.store.library_proposal(p.b.peer_id, "1" * 22).state == "applied" else "two"
        )
        assert owner_text() == f"# brief\n\n{winner}\n"


@pytest.mark.anyio
async def test_an_owner_save_while_a_proposal_waits_makes_it_stale(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        await receive(p, made, OP, rev, "# brief\n\ntheirs\n")
        mine = skill_library.replace_shared("brief", rev, {"SKILL.md": "# brief\n\nmine\n"})
        listed = await asyncio.to_thread(library_edit.proposals, p.a.store)
        assert listed[0]["stale"] and listed[0]["current_revision"] == mine["revision"]
        with pytest.raises(library_edit.library_sync.SyncError) as err:
            await decide(p, OP)
        assert err.value.code == "stale"
        assert owner_text() == "# brief\n\nmine\n"
        assert p.a.store.library_proposal(p.b.peer_id, OP).state == "stale"
        # A proposal made against a revision the owner already left is stale on arrival.
        late = await receive(p, made, "3" * 22, rev, "# brief\n\nlate\n")
        assert late["state"] == "stale"


@pytest.mark.anyio
async def test_a_revoke_before_acceptance_withdraws_the_proposal_and_writes_nothing(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        await propose(p, made, {"SKILL.md": "# brief\n\nsecond\n"})
        [waiting] = proposals(p)
        await asyncio.to_thread(library.revoke_grant, p.a.store, made.grant_id)
        gone = p.a.store.library_proposal(p.b.peer_id, waiting.operation_id)
        assert gone.state == "withdrawn"
        assert p.a.store.library_proposal_data(p.b.peer_id, waiting.operation_id) is None
        with pytest.raises(library_edit.library_sync.SyncError):
            await decide(p, waiting.operation_id)
        assert skill_library.get("brief")["revision"] == rev
        # The proposer reads it back (its receipt outlives the grant), and a detach of its
        # mirror withdraws anything still queued there.
        await library_edit.poll(p.b, p.a.peer_id)
        assert outbox(p, made).state == "withdrawn"


@pytest.mark.anyio
async def test_unpairing_withdraws_every_waiting_proposal(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        await receive(p, made, OP, rev, "# brief\n\ntheirs\n")
        await asyncio.to_thread(p.a.store.revoke, p.b.peer_id)
        assert p.a.store.library_proposal(p.b.peer_id, OP).state == "withdrawn"
        assert skill_library.get("brief")["revision"] == rev


@pytest.mark.anyio
async def test_a_repeated_operation_id_returns_the_stored_receipt_and_applies_once(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        data = one_item("skill", "brief", {"SKILL.md": "# brief\n\nonce\n"})
        args = propose_args(made, OP, rev, data)
        first = await p.call("library.propose", args)
        assert first == {"operation_id": OP, "state": "pending", "detail": None}
        # The answer was lost: the same id again, also after a "restart" (nothing in memory).
        library_edit.forget_inbound()
        assert await p.call("library.propose", args) == first
        await decide(p, OP)
        assert await p.call("library.propose", args) == {**first, "state": "applied"}
        assert await p.call(
            "library.proposal_status", {"grant_id": made.grant_id, "operation_id": OP}
        ) == {
            **first,
            "state": "applied",
        }
        assert len(proposals(p)) == 1 and owner_text() == "# brief\n\nonce\n"
        # Accepting again writes nothing.
        with pytest.raises(library_edit.library_sync.SyncError):
            await decide(p, OP)


@pytest.mark.anyio
async def test_a_use_grant_cannot_propose(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        made = await share(p, "skill", "brief")
        await catch_up(p)
        await accept(p, made)
        with pytest.raises(library_edit.library_sync.SyncError) as err:
            await asyncio.to_thread(
                library_edit.prepare,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                {"SKILL.md": "x"},
                REV,
            )
        assert "to use, not to edit" in err.value.detail
        data = one_item("skill", "brief", {"SKILL.md": "# brief\n\nsneaky\n"})
        assert await p.refused("library.propose", propose_args(made, OP, rev, data)) == "no_grant"
        assert proposals(p) == [] and skill_library.get("brief")["revision"] == rev


@pytest.mark.anyio
async def test_a_proposal_holding_the_owners_stored_secret_is_refused_before_it_is_staged(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        _store_secret()
        got = await receive(p, made, OP, rev, f"# brief\n\nuse {SECRET}\n")
        assert got["state"] == "refused" and SECRET not in got["detail"]
        assert "stored secrets" in got["detail"]
        assert p.a.store.library_proposal_data(p.b.peer_id, OP) is None
        assert skill_library.get("brief")["revision"] == rev


@pytest.mark.anyio
async def test_a_value_stored_on_the_proposer_is_refused_there_and_never_sent(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        _store_secret()
        calls = []
        real = ch.Channel.call

        async def recorded(self, verb, args=None, **kw):
            calls.append(verb)
            return await real(self, verb, args, **kw)

        monkeypatch.setattr(ch.Channel, "call", recorded)
        with pytest.raises(library_edit.library_sync.SyncError) as err:
            await asyncio.to_thread(
                library_edit.prepare,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                {"SKILL.md": f"# brief\n\ndeploy with {SECRET}\n"},
                base(p, made),
            )
        assert err.value.code == "refused" and SECRET not in err.value.detail
        assert '"SKILL.md" line 3' in err.value.detail
        await library_edit.poll(p.b, p.a.peer_id)
        assert outbox(p, made) is None and "library.propose" not in calls
        assert proposals(p) == []


@pytest.mark.anyio
async def test_an_unreadable_proposer_inventory_sends_nothing(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)

        def unreadable():
            raise template_kinds.Refused("the secret check can't run")

        monkeypatch.setattr(template_kinds, "secret_inventory", unreadable)
        with pytest.raises(library_edit.library_sync.SyncError) as err:
            await asyncio.to_thread(
                library_edit.prepare,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                {"SKILL.md": "# brief\n\nsecond\n"},
                base(p, made),
            )
        assert err.value.status == 503
        assert outbox(p, made) is None and proposals(p) == []


def _recording(monkeypatch) -> list[str]:
    calls: list[str] = []
    real = ch.Channel.call

    async def recorded(self, verb, args=None, **kw):
        calls.append(verb)
        return await real(self, verb, args, **kw)

    monkeypatch.setattr(ch.Channel, "call", recorded)
    return calls


@pytest.mark.anyio
async def test_a_secret_stored_after_the_change_was_queued_stops_it_before_any_byte_leaves(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        row = await asyncio.to_thread(
            library_edit.prepare,
            p.b.store,
            p.a.peer_id,
            made.grant_id,
            {"SKILL.md": f"# brief\n\nthe gate phrase is {PHRASE}\n"},
            base(p, made),
        )  # clean when queued: plain words, not a stored secret yet
        assert row.state == "sending"
        variables.create(  # ...and one before the send
            {"name": "gate_phrase", "kind": "secret", "definition": {}, "value": PHRASE}
        )
        calls = _recording(monkeypatch)
        await library_edit.poll(p.b, p.a.peer_id)
        settled = outbox(p, made)
        assert settled.state == "refused" and PHRASE not in (settled.detail or "")
        assert '"SKILL.md" line 3' in settled.detail
        assert p.b.store.library_outbox_data(row.operation_id) is None
        assert "library.propose" not in calls and proposals(p) == []
        assert skill_library.get("brief")["revision"] == rev


@pytest.mark.anyio
async def test_an_inventory_unreadable_at_send_time_sends_nothing_and_keeps_the_change(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        row = await asyncio.to_thread(
            library_edit.prepare,
            p.b.store,
            p.a.peer_id,
            made.grant_id,
            {"SKILL.md": "# brief\n\nsecond\n"},
            base(p, made),
        )

        def unreadable():
            raise template_kinds.Refused("the secret check can't run")

        with monkeypatch.context() as m:
            m.setattr(template_kinds, "secret_inventory", unreadable)
            calls = _recording(m)
            await library_edit.poll(p.b, p.a.peer_id)
            await library_edit.send(p.b, row)  # a retry fails closed the same way
            assert "library.propose" not in calls and proposals(p) == []
            assert outbox(p, made).state == "sending"
        # Readable again: the same operation goes out on the next catch-up.
        await library_edit.poll(p.b, p.a.peer_id)
        assert outbox(p, made).state == "pending"
        assert [x.operation_id for x in proposals(p)] == [row.operation_id]


@pytest.mark.anyio
@pytest.mark.parametrize("mode", ["review", "auto"])
async def test_a_draft_opened_before_the_mirror_moved_is_refused_never_rebased(
    lib, tmp_path, monkeypatch, mode
):
    """Editor read -> owner save -> mirror update (accepted, or applied automatically) -> the
    old draft is submitted: refused as stale, nothing queued, the owner's save untouched."""
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        if mode == "auto":
            p.b.store.set_library_apply_mode(p.a.peer_id, made.grant_id, "auto")
        opened = await asyncio.to_thread(
            library_edit.editable, p.b.store, p.a.peer_id, made.grant_id
        )
        assert opened["base_revision"] == rev
        mine = skill_library.replace_shared("brief", rev, {"SKILL.md": "# brief\n\nmine\n"})
        library.forget_builds()
        await catch_up(p)
        if mode == "review":
            await accept(p, made)
        assert mirror(p, made).applied is not None
        assert base(p, made) == mine["revision"] != rev
        assert "mine" in skill_library.get(mid(p, "brief"))["files"]["SKILL.md"]
        draft = {"SKILL.md": "# brief\n\nfirst, with my edit\n"}
        with pytest.raises(library_edit.library_sync.SyncError) as err:
            await asyncio.to_thread(
                library_edit.prepare,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                draft,
                opened["base_revision"],
            )
        assert (err.value.code, err.value.status) == ("stale", 409)
        assert "changed since you opened it" in err.value.detail
        with pytest.raises(library_edit.library_sync.SyncError) as err:
            await asyncio.to_thread(
                library_edit.prepare, p.b.store, p.a.peer_id, made.grant_id, draft, None
            )
        assert (err.value.code, err.value.status) == ("invalid", 422)
        assert outbox(p, made) is None and proposals(p) == []
        assert owner_text() == "# brief\n\nmine\n"
        # Opened again, the same edit queues against the revision the mirror maps now.
        row = await propose(p, made, {"SKILL.md": "# brief\n\nmine, with my edit\n"})
        assert row.base_revision == mine["revision"]
        assert proposals(p)[0].base_revision == mine["revision"]


@pytest.mark.anyio
async def test_the_owners_automatic_apply_goes_through_the_same_fence(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        auto = await asyncio.to_thread(
            p.a.store.set_library_grant_apply_mode, made.grant_id, "auto"
        )
        assert auto.apply_mode == "auto" and auto.revision > made.revision
        made = auto
        await catch_up(p)  # beta learns the grant's new revision
        await propose(p, made, {"SKILL.md": "# brief\n\nauto\n"})
        await _settled(p)
        assert owner_text() == "# brief\n\nauto\n"
        assert proposals(p)[0].state == "applied"


async def _settled(p) -> None:
    for _ in range(500):
        if all(x.state not in ("pending", "applying") for x in proposals(p)):
            return
        await asyncio.sleep(0.01)
    raise AssertionError("the automatic apply never settled")


@pytest.mark.anyio
async def test_a_crash_between_the_claim_and_the_decision_is_settled_on_start(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        rev = skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        await receive(p, made, "1" * 22, rev, "# brief\n\nwritten\n")
        await receive(p, made, "2" * 22, rev, "# brief\n\nnever\n")
        p.a.store.claim_library_proposal(p.b.peer_id, "1" * 22, require_auto=False)
        p.a.store.claim_library_proposal(p.b.peer_id, "2" * 22, require_auto=False)
        # The first write landed before the crash; the second never did.
        skill_library.replace_shared("brief", rev, {"SKILL.md": "# brief\n\nwritten\n"})
        library_edit.recover(p.a.store)
        assert p.a.store.library_proposal(p.b.peer_id, "1" * 22).state == "applied"
        assert p.a.store.library_proposal(p.b.peer_id, "2" * 22).state == "pending"


@pytest.mark.anyio
async def test_a_playbook_proposal_names_the_owners_skills_and_only_the_shares(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        seed_playbook("brief-kit")
        made = await edit_share(p, monkeypatch, "playbook", "brief-kit")
        edits = await asyncio.to_thread(
            library_edit.editable, p.b.store, p.a.peer_id, made.grant_id
        )
        files = {f["path"]: f["text"] for f in edits["files"]}
        local = mid(p, "brief-kit", "playbook")
        assert f'id = "{local}"' in files["playbook.toml"]
        renamed = files["playbook.toml"].replace("name = ", 'name = "Brief kit v2" #', 1)
        await propose(p, made, {**files, "playbook.toml": renamed})
        [waiting] = proposals(p)
        await decide(p, waiting.operation_id)
        owner = playbook_store.get_playbook("brief-kit")
        assert owner["name"] == "Brief kit v2"
        # Its roles still name the OWNER's skills, never the mirror ids.
        assert all(
            not library_ids.is_mirror_shape(s)
            for f in owner["flows"]
            for st in f["steps"]
            for s in st.get("role", {}).get("skills", [])
        )
        # A role may not name a skill outside the share.
        await catch_up(p)
        await accept(p, made)
        edits = await asyncio.to_thread(
            library_edit.editable, p.b.store, p.a.peer_id, made.grant_id
        )
        files = {f["path"]: f["text"] for f in edits["files"]}
        flow = next(k for k in files if k.startswith("flows/"))
        skill_in = mid(p, "research-review")
        with pytest.raises(library_edit.library_sync.SyncError) as err:
            await asyncio.to_thread(
                library_edit.prepare,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                {**files, flow: files[flow].replace(skill_in, "some-other-skill")},
                base(p, made),
            )
        assert "not part of this share" in err.value.detail


@pytest.mark.anyio
async def test_one_change_at_a_time_per_shared_item(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief", "# brief\n\nfirst\n")
        made = await edit_share(p, monkeypatch)
        await propose(p, made, {"SKILL.md": "# brief\n\nsecond\n"})
        with pytest.raises(library_edit.library_sync.SyncError) as err:
            await asyncio.to_thread(
                library_edit.prepare,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                {"SKILL.md": "# brief\n\nthird\n"},
                base(p, made),
            )
        assert err.value.code == "conflict"
        with pytest.raises(library_edit.library_sync.SyncError):
            await asyncio.to_thread(
                library_edit.prepare,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                {"SKILL.md": "# brief\n\nfirst\n"},  # nothing changed
                base(p, made),
            )


# ── the routes ────────────────────────────────────────────────────────
def test_every_proposal_route_needs_a_session_and_every_write_csrf(auth_cfg, lib):
    peer = "a" * 32
    reads = (
        "/api/federation/library/proposals",
        f"/api/federation/library/proposals/{peer}/{OP}",
        f"/api/federation/library/shared/{peer}/{GID}/files",
    )
    writes = (
        f"/api/federation/library/proposals/{peer}/{OP}/accept",
        f"/api/federation/library/proposals/{peer}/{OP}/reject",
        f"/api/federation/library/shared/{peer}/{GID}/propose",
        f"/api/federation/library/grants/{GID}/apply-mode",
    )
    with _client(auth_cfg) as c:
        for path in reads:
            assert c.get(path).status_code in (401, 403), path
        for path in writes:
            assert c.post(path, json={}).status_code in (401, 403), path
        headers = _login(c, auth_cfg)
        for path in writes:
            assert c.post(path, json={}).status_code == 403, path  # no CSRF token
        assert c.get(reads[0], headers=headers).json() == {"proposals": []}
        assert c.get(reads[1], headers=headers).status_code == 404
        bad = f"/api/federation/library/proposals/{peer}/x"
        assert c.get(bad, headers=headers).status_code == 404
        assert c.get(reads[2], headers=headers).status_code == 404
        r = c.post(writes[3], json={"mode": "always"}, headers=headers)
        assert r.status_code == 422
        r = c.post(writes[3], json={"mode": "auto"}, headers=headers)
        assert r.status_code == 404
        r = c.post(writes[2], json={"files": {"SKILL.md": "x"}}, headers=headers)
        assert r.status_code == 404
