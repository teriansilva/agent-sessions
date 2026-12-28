"""Shared artifact repositories, read access for peers (#2347 P2, `shared-repos.md`).

The host gives a paired instance ``read`` access to one repository (``repo_grants``); the verbs
``repo.list``, ``repo.items``, ``repo.manifest`` and ``repo.blob`` answer behind that grant only,
with one refusal code; the receiver mirrors what it was given and opens an item by copying it,
verified, into its own artifact store, where the copy keeps its provenance and BattleLab's own
sharing paths refuse it.

Most tests run two real services joined by the in-memory transport (`test_federation_service`).
Both live in one process, so they share one artifact store: the host's repository and the
receiver's copy are rows of the same file, which is enough to prove the protocol (the copy is a
NEW artifact, with its own row and provenance, made only from bytes that crossed the channel).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import sqlite3
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from agent_sessions import artifact_relay, artifact_store, files, prefs, repo_store
from agent_sessions.federation import channel as ch
from agent_sessions.federation import repo_remote, repos, store
from agent_sessions.homefree import mux as hf_mux
from federation_helpers import until
from test_federation_grants import trusted
from test_federation_relay import world  # noqa: F401 — a fixture
from test_federation_routes import _wait, two_instances  # noqa: F401 — a fixture
from test_federation_sharing import _pair_instances, paired

SESSION = "claude:aaaaaaaa-0000-4000-8000-000000000001"
NO_GRANT = b'{"ok":false,"code":"no_grant"}'


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def _fresh(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("AGENT_SESSIONS_FS_ROOT", str(home))
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(tmp_path / "prefs.json"))
    monkeypatch.setenv("AGENT_SESSIONS_PROJECTS", str(tmp_path / "projects.json"))
    files.reset_capabilities_for_test()
    prefs.set_artifacts_enabled(True)


@pytest.fixture
def wire(monkeypatch):
    """Every answer body a channel wrote, as bytes."""
    bodies: list[bytes] = []
    real = hf_mux.Stream.write

    async def write(self, data):
        bodies.append(bytes(data))
        return await real(self, data)

    monkeypatch.setattr(hf_mux.Stream, "write", write)
    return bodies


@pytest.fixture
def proj(tmp_path) -> Path:
    p = tmp_path / "home" / "proj"
    p.mkdir()
    return p


@pytest.fixture
def origin(proj) -> artifact_store.Origin:
    return artifact_store.Origin(
        engine="claude", session_key=SESSION, phys_key=SESSION, cwd=str(proj)
    )


def publish(origin, proj, name: str, body: bytes | str, **args) -> dict:
    p = proj / name
    p.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(body, str):
        body = body.encode()
    p.write_bytes(body)
    return artifact_store.publish(origin, {"path": name, "title": name, "why": "w", **args})


def site(origin, proj, name: str, files_: dict[str, bytes]) -> dict:
    top = proj / name
    for rel, data in files_.items():
        f = top / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(data)
    return artifact_store.publish(
        origin, {"path": name, "title": name, "why": "a site", "kind": "site"}
    )


def sha_of(aid: str) -> str:
    with artifact_store._con() as con:
        row = con.execute(
            "SELECT manifest FROM artifact_revisions WHERE artifact_id=?", (aid,)
        ).fetchone()
    (meta,) = json.loads(row["manifest"]).values()
    return meta["sha256"]


def hosted(origin, proj, name="design-assets", body: bytes = b"%PDF-1.4 hello") -> tuple:
    """A repository with one item made of ``body``: ``(repo, item, sha256)``."""
    a = publish(origin, proj, "report.pdf", body)
    repo = repo_store.create(name, "Shared design files")
    item = repo_store.add_artifact(repo["id"], a["id"])
    return repo, item, sha_of(a["id"])


async def give(p, repo_id: str, **kw) -> store.RepoGrant:
    return await asyncio.to_thread(
        lambda: repos.create(
            p.a.store,
            repo_id=repo_id,
            peer_id=p.b.peer_id,
            level=kw.get("level"),
            expires_in=kw.get("expires_in"),
        )
    )


def ref(repo_id: str, grant: store.RepoGrant, **extra) -> dict:
    return {"repo_id": repo_id, "revision": grant.revision, **extra}


async def refused(p, verb: str, args: dict) -> str:
    with pytest.raises(ch.CallError) as exc:
        await p.call(verb, args)
    return exc.value.code


def artifact_count() -> int:
    with artifact_store._con() as con:
        return con.execute("SELECT count(*) FROM artifacts").fetchone()[0]


# ── the grant rules ───────────────────────────────────────────────────


def test_read_and_contribute_are_given_within_their_expiry_bounds(tmp_path, origin, proj):
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    repo, _item, _sha = hosted(origin, proj)

    def give_(**kw):
        return repos.create(st, repo_id=repo["id"], peer_id=peer.peer_id, **kw)

    for bad in (
        {"level": "write"},
        {"level": 3},
        {"level": "contribute", "expires_in": 91 * 86400},
    ):
        with pytest.raises(Exception) as exc:
            give_(**{"expires_in": None, **bad})
        assert exc.value.code == "invalid"
    for seconds in (10, 366 * 86400, float("inf"), True, "90"):
        with pytest.raises(Exception) as exc:
            give_(level=None, expires_in=seconds)
        assert exc.value.code == "invalid", seconds
    made = give_(level=None, expires_in=None)
    assert made.level == "read" and made.revision == 1
    assert 89 * 86400 < made.expires_at - time.time() <= 90 * 86400
    with pytest.raises(Exception) as exc:
        give_(level="read", expires_in=None)
    assert exc.value.code == "conflict"  # one live grant per (repository, peer)
    with pytest.raises(Exception) as exc:
        repos.create(
            st, repo_id="1234-5678-9012-3456", peer_id=peer.peer_id, level=None, expires_in=None
        )
    assert exc.value.code == "not_found"
    changed = repos.change(st, made.grant_id, expires_in=365 * 86400, revision=1)
    assert changed.revision == 2
    with pytest.raises(Exception) as exc:
        repos.change(st, made.grant_id, expires_in=86400, revision=1)
    assert exc.value.code == "conflict"  # the revision moved
    ended = repos.revoke(st, made.grant_id)
    assert ended.state == "revoked" and ended.end_reason == "revoked"
    assert [e["event"] for e in st.repo_grant_events(made.grant_id)] == [
        "granted",
        "changed",
        "revoked",
    ]


def test_a_peer_revoke_ends_its_repository_grants_and_mirror_in_the_same_transaction(
    tmp_path, origin, proj
):
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    repo, _item, _sha = hosted(origin, proj)
    made = repos.create(st, repo_id=repo["id"], peer_id=peer.peer_id, level=None, expires_in=None)
    st.swap_remote_repos(
        peer.peer_id,
        [
            {
                "repo_id": "1111-2222-3333-4444",
                "name": "theirs",
                "description": "",
                "level": "read",
                "expires_at": time.time() + 3600,
                "revision": 1,
                "items": 0,
                "bytes": 0,
                "quota_bytes": 1,
                "updated_at": 1.0,
            }
        ],
    )
    assert st.list_remote_repos(peer.peer_id)
    generation = st.repo_generation()

    statements: list[str] = []
    real = store.Store._write

    def traced(self):
        cm = real(self)

        class Wrap:
            def __enter__(self_inner):
                con = cm.__enter__()
                con.set_trace_callback(statements.append)
                return con

            def __exit__(self_inner, *exc):
                return cm.__exit__(*exc)

        return Wrap()

    store.Store._write = traced
    try:
        st.revoke(peer.peer_id)
    finally:
        store.Store._write = real
    ended = st.get_repo_grant(made.grant_id)
    assert ended.state == "revoked" and ended.end_reason == "peer_revoked"
    assert st.list_remote_repos(peer.peer_id) == []
    assert st.repo_generation() == generation + 1
    # ONE write transaction: the grant end and the mirror drop both come before its COMMIT.
    assert statements.count("COMMIT") == 1
    commit = statements.index("COMMIT")
    assert any("UPDATE repo_grants" in s for s in statements[:commit])
    assert any("DELETE FROM remote_repos" in s for s in statements[:commit])
    assert any("UPDATE grants" in s or "UPDATE peers" in s for s in statements[:commit])


def test_schema_11_adds_the_repository_tables_and_refuses_a_bad_level(tmp_path):
    st = store.Store(tmp_path / "fed")
    trusted(st)
    con = sqlite3.connect(st.db_path)
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"repo_grants", "repo_grant_events", "remote_repos", "remote_repo_items"} <= tables
    with pytest.raises(sqlite3.IntegrityError):
        con.execute(
            "INSERT INTO repo_grants VALUES ('g', 'r', 'peer:x', 'admin', 1, 1, 'live', 1, NULL,"
            " NULL)"
        )
    con.execute(
        "INSERT INTO repo_grant_events (grant_id, at, event, actor) VALUES ('g', 1,"
        " 'granted', 'operator')"
    )
    with pytest.raises(sqlite3.IntegrityError):
        con.execute("DELETE FROM repo_grant_events")


# ── the host's verbs ──────────────────────────────────────────────────


@pytest.mark.anyio
async def test_pairing_alone_gives_nothing(tmp_path, monkeypatch, origin, proj):
    repo, item, sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        assert await p.call("repo.list") == {"repositories": []}
        args = {"repo_id": repo["id"], "revision": 1}
        assert await refused(p, "repo.items", args) == "no_grant"
        assert await refused(p, "repo.manifest", {**args, "item_id": item["id"], "rev": 1}) == (
            "no_grant"
        )
        assert (
            await refused(
                p,
                "repo.blob",
                {**args, "item_id": item["id"], "rev": 1, "sha256": sha, "offset": 0},
            )
            == "no_grant"
        )


@pytest.mark.anyio
async def test_read_lists_pages_and_serves_only_what_a_peer_may_learn(
    tmp_path, monkeypatch, origin, proj, wire
):
    repo, item, sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        made = await give(p, repo["id"])
        listed = await p.call("repo.list")
        (entry,) = listed["repositories"]
        assert entry["repo_id"] == repo["id"] and entry["name"] == "design-assets"
        assert entry["level"] == "read" and entry["revision"] == made.revision
        assert entry["items"] == 1 and entry["quota_bytes"] == repo_store.QUOTA_DEFAULT
        page = await p.call("repo.items", ref(repo["id"], made))
        (row,) = page["items"]
        assert row["item_id"] == item["id"] and row["added_by"] == "host"
        assert set(row) == {
            "item_id",
            "title",
            "why",
            "kind",
            "revision",
            "files",
            "bytes",
            "added_by",
            "updated_at",
        }
        manifest = await p.call("repo.manifest", ref(repo["id"], made, item_id=item["id"], rev=1))
        assert manifest["paths"] == [{"path": "report.pdf", "sha256": sha, "size": 14}]
        assert manifest["next"] is None and manifest["kind"] == "file"
        blob = await p.call(
            "repo.blob", ref(repo["id"], made, item_id=item["id"], rev=1, sha256=sha, offset=0)
        )
        assert base64.b64decode(blob["data"]) == b"%PDF-1.4 hello" and blob["size"] == 14
        sent = b"".join(wire)
        # Nothing names a session, the source artifact, an operator link or a cwd.
        for leak in (SESSION, item["source_artifact"], "/artifacts/i/", str(proj)):
            assert leak.encode() not in sent, leak


@pytest.mark.anyio
async def test_a_blob_only_a_private_artifact_names_is_no_grant_byte_for_byte(
    tmp_path, monkeypatch, origin, proj, wire
):
    repo, item, _sha = hosted(origin, proj)
    private = publish(origin, proj, "secret-plan.txt", "a private file nobody shared")
    other = repo_store.create("other-repo")
    other_item = repo_store.add_artifact(
        other["id"], publish(origin, proj, "o.txt", "in another repository")["id"]
    )
    async with paired(tmp_path, monkeypatch) as p:
        made = await give(p, repo["id"])
        base = ref(repo["id"], made, item_id=item["id"], rev=1, offset=0)
        wire.clear()
        # the sha256 of a private artifact's file, through the granted item
        assert await refused(p, "repo.blob", {**base, "sha256": sha_of(private["id"])}) == (
            "no_grant"
        )
        # another repository's item and blob, named under this grant
        assert (
            await refused(
                p,
                "repo.blob",
                {
                    **base,
                    "item_id": other_item["id"],
                    "sha256": sha_of(other_item["source_artifact"]),
                },
            )
            == "no_grant"
        )
        # an unknown repository
        assert (
            await refused(
                p, "repo.blob", {**base, "repo_id": "1234-5678-9012-3456", "sha256": "0" * 64}
            )
            == "no_grant"
        )
        # (background answers of the two services' own rounds are all `ok`)
        assert [b for b in wire if b.startswith(b'{"ok":false')] == [NO_GRANT] * 3


@pytest.mark.anyio
async def test_another_peers_identity_never_appears_in_items(
    tmp_path, monkeypatch, origin, proj, wire
):
    repo, item, _sha = hosted(origin, proj)
    second = repo_store.add_artifact(repo["id"], publish(origin, proj, "b.txt", "two")["id"])
    third = repo_store.add_artifact(repo["id"], publish(origin, proj, "c.txt", "three")["id"])
    async with paired(tmp_path, monkeypatch) as p:
        stranger = trusted(p.a.store, "a third box")
        with artifact_store._tx() as con:
            con.execute(
                "UPDATE repo_items SET added_by=? WHERE id=?",
                (f"peer:{stranger.peer_id}", second["id"]),
            )
            con.execute(
                "UPDATE repo_items SET added_by=? WHERE id=?",
                (f"peer:{p.b.peer_id}", third["id"]),
            )
        made = await give(p, repo["id"])
        page = await p.call("repo.items", ref(repo["id"], made))
        by = {i["item_id"]: i["added_by"] for i in page["items"]}
        assert by == {item["id"]: "host", second["id"]: "another instance", third["id"]: "you"}
        sent = b"".join(wire)
        assert stranger.peer_id.encode() not in sent and b"a third box" not in sent


@pytest.mark.anyio
async def test_an_expired_a_stale_or_an_ended_grant_refuses_at_use(
    tmp_path, monkeypatch, origin, proj
):
    repo, item, _sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        made = await give(p, repo["id"])
        args = ref(repo["id"], made)
        assert (await p.call("repo.items", args))["items"]
        # expired on the host's clock, before any sweep ran
        later = time.time() + 91 * 86400
        monkeypatch.setattr(repos, "_clock", lambda: later)
        assert await refused(p, "repo.items", args) == "no_grant"
        assert (await p.call("repo.list")) == {"repositories": []}
        monkeypatch.setattr(repos, "_clock", time.time)
        # a revision the host moved
        changed = await asyncio.to_thread(
            repos.change, p.a.store, made.grant_id, expires_in=86400, revision=1
        )
        assert await refused(p, "repo.items", args) == "no_grant"
        assert (await p.call("repo.items", ref(repo["id"], changed)))["items"]
        # the repository deleted
        await asyncio.to_thread(repo_store.delete, repo["id"])
        assert await refused(p, "repo.items", ref(repo["id"], changed)) == "no_grant"


@pytest.mark.anyio
async def test_a_revoke_while_the_answer_is_built_is_not_sent(
    tmp_path, monkeypatch, origin, proj, wire
):
    repo, _item, _sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        made = await give(p, repo["id"])
        real = repo_store.peer_items

        def revoking(*a, **kw):
            page = real(*a, **kw)
            repos.revoke(p.a.store, made.grant_id)  # lands after the first check
            return page

        monkeypatch.setattr(repo_store, "peer_items", revoking)
        wire.clear()
        assert await refused(p, "repo.items", ref(repo["id"], made)) == "no_grant"
        assert b"report.pdf" not in b"".join(wire)


@pytest.mark.anyio
async def test_a_large_manifest_and_blob_arrive_in_pages_and_ranges(
    tmp_path, monkeypatch, origin, proj
):
    big = bytes(range(256)) * 1500  # 384 000 bytes: three ranges
    names = {f"{'d' * 200}/{n:04d}-{'x' * 180}.txt": f"file {n}".encode() for n in range(700)}
    names["index.html"] = b"<p>hi</p>"
    names["big.bin"] = big
    a = site(origin, proj, "s", names)
    repo = repo_store.create("big-one")
    item = repo_store.add_artifact(repo["id"], a["id"])
    async with paired(tmp_path, monkeypatch) as p:
        made = await give(p, repo["id"])
        paths, after, pages = [], None, 0
        while True:
            args = ref(repo["id"], made, item_id=item["id"], rev=1)
            if after:
                args["after"] = after
            page = await p.call("repo.manifest", args)
            pages += 1
            paths += page["paths"]
            if page["next"] is None:
                break
            after = page["next"]
        assert pages > 1 and len(paths) == len(names)
        assert [x["path"] for x in paths] == sorted(names)
        meta = next(x for x in paths if x["path"] == "big.bin")
        got, offset = b"", 0
        while offset < meta["size"]:
            part = await p.call(
                "repo.blob",
                ref(
                    repo["id"],
                    made,
                    item_id=item["id"],
                    rev=1,
                    sha256=meta["sha256"],
                    offset=offset,
                ),
            )
            data = base64.b64decode(part["data"])
            assert len(data) <= repos.BLOB_CHUNK
            got += data
            offset += len(data)
        assert got == big


def test_the_bulk_sub_budget_holds_two_in_flight_and_half_the_byte_budget():
    bulk = repos.Bulk(bytes_per_minute=1000)
    assert bulk.admit("p", 100) and bulk.admit("p", 100)
    assert not bulk.admit("p", 1)  # a third in flight
    bulk.done("p")
    assert not bulk.admit("p", 900)  # over what is left of the minute
    assert bulk.admit("q", 900)  # another peer has its own
    assert repos.Bulk()._per_minute == ch.Budgets().bytes_per_minute // 2


@pytest.mark.anyio
async def test_a_blob_past_the_bulk_budget_is_busy_before_a_byte_is_read(
    tmp_path, monkeypatch, origin, proj
):
    repo, item, sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        made = await give(p, repo["id"])
        p.a.bulk = repos.Bulk(bytes_per_minute=10)
        read: list = []
        monkeypatch.setattr(repos, "_read_range", lambda *a: read.append(a) or b"")
        args = ref(repo["id"], made, item_id=item["id"], rev=1, sha256=sha, offset=0)
        assert await refused(p, "repo.blob", args) == "busy"
        assert read == []


@pytest.mark.anyio
@pytest.mark.parametrize(
    "verb,args",
    [
        ("repo.list", {"x": 1}),
        ("repo.items", {"repo_id": "../etc", "revision": 1}),
        ("repo.items", {"repo_id": "1234-5678-9012-3456", "revision": 1, "limit": 1000}),
        (
            "repo.manifest",
            {"repo_id": "1234-5678-9012-3456", "revision": 1, "item_id": "x", "rev": 1},
        ),
        (
            "repo.blob",
            {
                "repo_id": "1234-5678-9012-3456",
                "revision": 1,
                "item_id": "1234-5678-9012-3456",
                "rev": 1,
                "sha256": "../../x",
                "offset": 0,
            },
        ),
        (
            "repo.blob",
            {
                "repo_id": "1234-5678-9012-3456",
                "revision": 1,
                "item_id": "1234-5678-9012-3456",
                "rev": 1,
                "sha256": "0" * 64,
                "offset": -1,
            },
        ),
        ("repo.changed", {"repo_id": "1234-5678-9012-3456"}),
    ],
)
async def test_malformed_arguments_reset_the_stream(tmp_path, monkeypatch, verb, args):
    async with paired(tmp_path, monkeypatch) as p:
        assert await refused(p, verb, args) == "refused"


# ── the receiver ──────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_the_receiver_mirrors_on_the_hint_and_keeps_the_list_while_the_host_is_offline(
    tmp_path, monkeypatch, origin, proj
):
    repo, item, _sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])
        p.a.notify_repo_changed(p.b.peer_id)
        await until(lambda: p.b.store.list_remote_repo_items(p.a.peer_id, repo["id"]))
        (row,) = repo_remote.listing(p.b)
        assert row["name"] == "design-assets" and row["peer_id"] == p.a.peer_id
        assert row["connected"] is True and row["items_seen_at"] is not None
        (mirrored,) = p.b.store.list_remote_repo_items(p.a.peer_id, repo["id"])
        assert mirrored["item_id"] == item["id"] and mirrored["added_by"] == "host"
        # the host goes away: the list stays, marked as not connected
        p.net.down.add("alpha")
        await p.a.stop()
        await until(lambda: p.b.channel_for(p.a.peer_id) is None)
        (row,) = repo_remote.listing(p.b)
        assert row["connected"] is False and row["name"] == "design-assets"
        assert repo_remote.repo_detail(p.b, p.a.peer_id, repo["id"])["items"]


@pytest.mark.anyio
async def test_open_is_a_verified_copy_with_provenance_reused_and_refused_for_sharing(
    tmp_path, monkeypatch, origin, proj
):
    body = bytes(range(256)) * 900  # two ranges
    repo, item, sha = hosted(origin, proj, body=body)
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])
        assert await repo_remote.refresh(p.b, p.a.peer_id)
        before = artifact_count()
        started = await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        assert started["state"] == "copying"
        key = artifact_store.provenance_key(p.a.peer_id, repo["id"], item["id"], 1)
        await until(lambda: p.b.repo_copies[key].state != "copying", timeout=20)
        copy = p.b.repo_copies[key]
        assert copy.state == "done" and copy.done_bytes == copy.total_bytes == len(body)
        assert artifact_count() == before + 1
        made = artifact_store.get(copy.artifact_id)
        assert made["id"] != item["source_artifact"]
        assert made["provenance"] == {
            "kind": "peer",
            "peer_id": p.a.peer_id,
            "repo_id": repo["id"],
            "repo_name": "design-assets",
            "item_id": item["id"],
            "rev": 1,
        }
        assert made["visibility"] == "private" and made["files"][0]["path"] == "report.pdf"
        served = artifact_store.resolve(copy.artifact_id, "report.pdf")
        assert Path(served.blob).read_bytes() == body
        # opened again: the same copy, no second download
        again = await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        assert again == {"state": "done", "artifact_id": copy.artifact_id, "url": made["url"]}
        assert artifact_count() == before + 1
        # BattleLab's own sharing paths refuse it: the public link and the relay publication
        with pytest.raises(artifact_store.ArtifactRefused) as exc:
            artifact_store.share(copy.artifact_id)
        assert exc.value.code == "imported" and exc.value.status == 409
        with pytest.raises(artifact_store.ArtifactRefused) as exc:
            await artifact_relay.share(copy.artifact_id)
        assert exc.value.code == "imported"
        # the copy survives the end of access
        (grant,) = p.a.store.list_repo_grants()
        repos.revoke(p.a.store, grant.grant_id)
        assert artifact_store.get(copy.artifact_id) is not None


@pytest.mark.anyio
async def test_a_corrupt_chunk_fails_the_copy_and_stores_nothing(
    tmp_path, monkeypatch, origin, proj
):
    repo, item, _sha = hosted(origin, proj, body=b"x" * 5000)
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])
        assert await repo_remote.refresh(p.b, p.a.peer_id)
        real = repos._read_range
        monkeypatch.setattr(repos, "_read_range", lambda *a: b"y" + real(*a)[1:])
        before = artifact_count()
        await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        key = artifact_store.provenance_key(p.a.peer_id, repo["id"], item["id"], 1)
        await until(lambda: p.b.repo_copies[key].state != "copying", timeout=20)
        assert p.b.repo_copies[key].state == "failed"
        assert p.b.repo_copies[key].error == "checksum"
        assert artifact_count() == before
        tmp = artifact_store.content_dir() / "tmp"
        assert not tmp.exists() or list(tmp.iterdir()) == []


@pytest.mark.anyio
async def test_a_peer_copy_of_a_bad_zip_is_refused_on_arrival(tmp_path, monkeypatch, origin, proj):
    """A host that names a zip carrying a `.env` (an older host, or one that lies): the copy
    downloads and checks every blob, then `import_copy` judges the zip again and stores nothing
    (#2956)."""
    import io
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("brand.toml", "name = 'x'")
        z.writestr(".ssh/id_ed25519", "x")
    repo, item, _sha = hosted(origin, proj, body=buf.getvalue())
    with artifact_store._tx() as con:
        rev = con.execute(
            "SELECT manifest FROM repo_item_revisions WHERE item_id=?", (item["id"],)
        ).fetchone()
        manifest = {"pack.zip": json.loads(rev["manifest"])["report.pdf"]}
        con.execute(
            "UPDATE repo_item_revisions SET manifest=?, entry='pack.zip' WHERE item_id=?",
            (json.dumps(manifest), item["id"]),
        )
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])
        assert await repo_remote.refresh(p.b, p.a.peer_id)
        before = artifact_count()
        await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        key = artifact_store.provenance_key(p.a.peer_id, repo["id"], item["id"], 1)
        await until(lambda: p.b.repo_copies[key].state != "copying", timeout=20)
        assert p.b.repo_copies[key].state == "failed"
        assert p.b.repo_copies[key].error == "refused"
        assert artifact_count() == before
        tmp = artifact_store.content_dir() / "tmp"
        assert not tmp.exists() or list(tmp.iterdir()) == []


@pytest.mark.parametrize(
    "paths,code",
    [
        ([{"path": "../etc/passwd", "sha256": "0" * 64, "size": 1}], "bad_name"),
        ([{"path": "a/../../b", "sha256": "0" * 64, "size": 1}], "bad_name"),
        ([{"path": ".env", "sha256": "0" * 64, "size": 1}], "hidden"),
        ([{"path": "id_rsa", "sha256": "0" * 64, "size": 1}], "credential"),
        ([{"path": "x/.env.zip", "sha256": "0" * 64, "size": 1}], "hidden"),
        ([{"path": "a.txt", "sha256": "NOTHEX", "size": 1}], "bad_request"),
        ([{"path": "a.txt", "sha256": "0" * 64, "size": -1}], "bad_request"),
        (
            [{"path": "a.txt", "sha256": "0" * 64, "size": artifact_store.REVISION_BYTES_MAX + 1}],
            "too_large",
        ),
    ],
)
def test_the_receiver_re_validates_a_hostile_manifest_before_fetching(paths, code):
    with pytest.raises(artifact_store.ArtifactRefused) as exc:
        artifact_store.import_manifest("site", paths)
    assert exc.value.code == code


def test_the_served_type_and_entry_are_recomputed_never_taken_from_the_host():
    manifest, entry = artifact_store.import_manifest(
        "site",
        [
            {"path": "index.html", "sha256": "a" * 64, "size": 1},
            {"path": "evil.png", "sha256": "b" * 64, "size": 1},
        ],
    )
    assert entry == "index.html"
    assert manifest["evil.png"]["type"] == "image/png"
    with pytest.raises(artifact_store.ArtifactRefused):
        artifact_store.import_manifest("file", [{"path": "a", "sha256": "a" * 64, "size": 1}] * 2)


def test_a_hostile_list_entry_is_refused_field_by_field():
    good = {
        "repo_id": "1234-5678-9012-3456",
        "name": "design-assets",
        "description": "fine",
        "items": 1,
        "bytes": 2,
        "quota_bytes": 3,
        "updated_at": 4.0,
        "level": "read",
        "expires_at": time.time() + 3600,
        "revision": 1,
    }
    assert repo_remote.clean_repo(good)["name"] == "design-assets"
    for key, bad in [
        ("repo_id", "../x"),
        ("name", "Not A Slug"),
        ("level", "admin"),
        ("revision", 0),
        ("items", -1),
        ("expires_at", 1e300),
        ("description", "x" * 5000),
    ]:
        with pytest.raises(repo_remote.Invalid):
            repo_remote.clean_repo({**good, key: bad})
    assert repo_remote.clean_repo({**good, "description": "a\x1b[31mb\nc"})["description"] == (
        "a[31mb c"
    )


# ── the operator routes ───────────────────────────────────────────────


@pytest.fixture
def client(auth_cfg, tmp_path, monkeypatch):
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    c = TestClient(app, base_url="https://testserver")
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    assert r.status_code in (302, 303)
    csrf = c.get("/api/config").json()["csrf"]
    c.write = {"X-CSRF-Token": csrf, "Origin": auth_cfg.origin}
    c.fed = app.state.federation
    return c


def test_the_repository_access_routes_need_login_csrf_and_origin(client, origin, proj, auth_cfg):
    repo, _item, _sha = hosted(origin, proj)
    peer = trusted(client.fed.store)
    path = f"/api/federation/repos/{repo['id']}/access"
    body = {"peer_id": peer.peer_id}
    assert client.post(path, json=body).status_code == 403  # no CSRF
    assert (
        client.post(
            path, json=body, headers={**client.write, "Origin": "https://evil.example"}
        ).status_code
        == 403
    )
    made = client.post(path, json=body, headers=client.write)
    assert made.status_code == 201, made.text
    grant = made.json()["grant"]
    assert grant["level"] == "read" and grant["peer_name"] == "box"
    assert grant["repo_name"] == "design-assets"
    listed = client.get(path).json()
    assert [g["grant_id"] for g in listed["grants"]] == [grant["grant_id"]]
    assert listed["levels"] == ["read", "contribute"]
    assert client.get("/api/federation/repo-access").json()["grants"][0]["repo_id"] == repo["id"]
    refused = client.post(path, json={**body, "level": "write"}, headers=client.write)
    assert refused.status_code == 422
    changed = client.patch(
        f"/api/federation/repo-access/{grant['grant_id']}",
        json={"expires_in": 86400, "revision": 1},
        headers=client.write,
    )
    assert changed.status_code == 200 and changed.json()["grant"]["revision"] == 2
    ended = client.post(
        f"/api/federation/repo-access/{grant['grant_id']}/revoke", headers=client.write
    )
    assert ended.status_code == 200 and ended.json()["grant"]["state"] == "revoked"
    assert client.get(path).json()["grants"] == []
    assert client.get("/api/federation/repos/1234-5678-9012-3456/access").status_code == 404
    assert client.get("/api/federation/remote-repos").json() == {"repositories": []}
    assert (
        client.get(f"/api/federation/remote-repos/{peer.peer_id}/{repo['id']}").status_code == 404
    )


def test_deleting_a_repository_ends_every_peers_access_to_it(client, origin, proj):
    repo, _item, _sha = hosted(origin, proj)
    peer = trusted(client.fed.store)
    made = client.post(
        f"/api/federation/repos/{repo['id']}/access",
        json={"peer_id": peer.peer_id},
        headers=client.write,
    ).json()["grant"]
    assert client.delete(f"/api/repos/{repo['id']}", headers=client.write).status_code == 200
    ended = client.fed.store.get_repo_grant(made["grant_id"])
    assert ended.state == "revoked" and ended.end_reason == "repo_deleted"


def test_an_imported_copy_is_refused_by_the_share_route_with_the_reason(client, tmp_path):
    staged = {}
    fd, path = artifact_store.stage_file()
    os.write(fd, b"hi")
    os.close(fd)
    sha = hashlib.sha256(b"hi").hexdigest()
    staged[sha] = path
    made = artifact_store.import_copy(
        title="t",
        why="",
        kind="file",
        manifest={"a.txt": {"sha256": sha, "size": 2, "type": "text/plain; charset=utf-8"}},
        entry="a.txt",
        staged=staged,
        provenance={"kind": "peer", "peer_id": "p", "repo_id": "r", "item_id": "i", "rev": 1},
        key="p/r/i@1",
    )
    r = client.post(f"/api/artifacts/{made['id']}/share", headers=client.write)
    assert r.status_code == 409
    assert r.json()["detail"] == "imported" and "copy" in r.json()["reason"]


# ── two real instances, through their operator APIs ───────────────────


def test_two_real_instances_give_list_open_and_end_access(
    two_instances,  # noqa: F811
    origin,
    proj,
):
    a, b = two_instances
    a_id, b_id = _pair_instances(a, b)
    repo, item, _sha = hosted(origin, proj, body=b"design tokens v4")

    # the host's operator gives beta read access
    made = a.post(f"/repos/{repo['id']}/access", {"peer_id": b_id})
    assert made.status_code == 201, made.text
    grant = made.json()["grant"]

    def remote_repos() -> list[dict]:
        r = b.http.get("/api/federation/remote-repos", headers=b.read)
        assert r.status_code == 200, r.text
        return r.json()["repositories"]

    # beta learns of it over the channel (the hint), with its items
    (row,) = _wait(remote_repos)
    assert row["peer_id"] == a_id and row["name"] == "design-assets" and row["connected"]
    base = f"/api/federation/remote-repos/{a_id}/{repo['id']}"

    def detail() -> dict:
        r = b.http.get(base, headers=b.read)
        assert r.status_code == 200, r.text
        return r.json()

    _wait(lambda: detail()["items"])
    opened = b.http.post(f"{base}/items/{item['id']}/open", json={}, headers=b.write)
    assert opened.status_code == 200, opened.text
    assert (
        b.http.post(f"{base}/items/{item['id']}/open", json={}, headers=b.read).status_code == 403
    )

    def copied() -> str | None:
        (i,) = detail()["items"]
        return i["here"] and i["here"]["artifact_id"]

    aid = _wait(copied)
    art = b.http.get(f"/api/artifacts/{aid}", headers=b.read).json()
    assert art["provenance"]["peer_id"] == a_id and art["provenance"]["item_id"] == item["id"]

    # the host ends the access: the list follows on beta, the copy stays
    assert a.post(f"/repo-access/{grant['grant_id']}/revoke").status_code == 200
    _wait(lambda: remote_repos() == [])
    assert b.http.get(f"/api/artifacts/{aid}", headers=b.read).status_code == 200


def test_no_verb_gives_extends_or_raises_a_repository_grant():
    """Only the operator routes give or change repository access: no module a verb runs in
    names the functions that do, and only the store and the rules module call the store's."""
    import ast

    src = Path(repos.__file__).resolve().parents[1]
    writers = {"create_repo_grant", "change_repo_grant"}
    for path in sorted(src.rglob("*.py")):
        rel = path.relative_to(src).as_posix()
        if rel in ("federation/store.py", "federation/repos.py"):
            continue
        tree = ast.parse(path.read_text())
        names = {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)}
        assert not names & writers, rel
    modules = ("verbs", "repo_remote", "sharing", "remote", "channel", "service")
    for module in (*modules, "repo_contrib", "repo_outbox"):
        tree = ast.parse((src / "federation" / f"{module}.py").read_text())
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                assert (node.value.id, node.attr) not in {
                    ("repos", "create"),
                    ("repos", "change"),
                }, module
    # and the verb handlers in repos.py read: none of them calls a writer
    tree = ast.parse(Path(repos.__file__).read_text())
    handlers = {"repo_list", "repo_items", "repo_manifest", "repo_blob", "repo_changed"}
    for node in tree.body:
        if isinstance(node, ast.AsyncFunctionDef) and node.name in handlers:
            called = {
                n.func.id if isinstance(n.func, ast.Name) else getattr(n.func, "attr", "")
                for n in ast.walk(node)
                if isinstance(n, ast.Call)
            }
            assert not called & ({"create", "change", "revoke"} | writers), node.name


def test_a_repository_is_read_and_copied_through_the_relay_which_stays_blind(
    world,  # noqa: F811
    origin,
    proj,
):
    """The same journey between two RELAY-ONLY instances (#2347: both transports): the host
    gives access, the receiver lists it and copies an item larger than one range, the bytes
    match, and the relay carried ciphertext only: no verb name and none of the file's bytes."""
    from test_federation_relay import _assert_blind, _connected
    from test_federation_relay import _pair as relay_pair

    w = world()
    a, b = w.box("alpha-box"), w.box("beta-box")
    _wait(lambda: a.reachable() == ["relay"] and b.reachable() == ["relay"])
    relay_pair(a, b)
    _wait(lambda: _connected(a))
    _wait(lambda: _connected(b))
    b_id = a.app.state()["peers"][0]["peer_id"]
    a_id = b.app.state()["peers"][0]["peer_id"]

    marker = b"RELAY-MUST-NOT-READ-THIS-" + os.urandom(8).hex().encode()
    body = b"%PDF-1.4\n" + marker + os.urandom(repos.BLOB_CHUNK + 4096) + marker
    repo, item, sha = hosted(origin, proj, body=body)
    made = a.app.post(f"/repos/{repo['id']}/access", {"peer_id": b_id})
    assert made.status_code == 201, made.text
    grant = made.json()["grant"]

    base = f"/api/federation/remote-repos/{a_id}/{repo['id']}"

    def detail() -> dict | None:
        r = b.app.http.get(base, headers=b.app.read)
        return r.json() if r.status_code == 200 else None

    _wait(lambda: (d := detail()) and d["items"])
    opened = b.app.http.post(f"{base}/items/{item['id']}/open", json={}, headers=b.app.write)
    assert opened.status_code == 200, opened.text

    def copied() -> str | None:
        d = detail()
        here = d and d["items"][0]["here"]
        return here and here["artifact_id"]

    aid = _wait(copied, timeout=60)
    with artifact_store._con() as con:
        row = con.execute(
            "SELECT manifest FROM artifact_revisions WHERE artifact_id=?", (aid,)
        ).fetchone()
    (meta,) = json.loads(row["manifest"]).values()
    assert meta["sha256"] == sha == hashlib.sha256(body).hexdigest()

    assert a.app.post(f"/repo-access/{grant['grant_id']}/revoke").status_code == 200
    _wait(
        lambda: b.app.http.get("/api/federation/remote-repos", headers=b.app.read).json()[
            "repositories"
        ]
        == []
    )

    _assert_blind(w.relay)
    carried = b"".join(w.relay.forwarded)
    assert marker not in carried
    for verb in (b"repo.list", b"repo.items", b"repo.manifest", b"repo.blob", b"repo.changed"):
        assert verb not in carried, verb


def test_a_page_view_reads_the_host_again_only_when_the_mirror_is_old(monkeypatch):
    """The receiver's page polls while a copy runs; a poll is not a `repo.list` each time."""
    from agent_sessions.federation import service as fed_service

    asked: list[str] = []

    class Fed:
        _repos_refreshed_at: dict[str, float] = {}

        def refresh_remote_repos(self, peer_id: str) -> None:
            asked.append(peer_id)
            self._repos_refreshed_at[peer_id] = clock[0]

    clock = [1000.0]
    monkeypatch.setattr(fed_service.time, "monotonic", lambda: clock[0])
    fed = Fed()
    view = fed_service.Federation.refresh_remote_repos_if_older
    view(fed, "p", repo_remote.REFRESH_ON_VIEW_S)  # never read: read now
    clock[0] += 1.5
    view(fed, "p", repo_remote.REFRESH_ON_VIEW_S)  # a poll 1.5 s later: not again
    clock[0] += repo_remote.REFRESH_ON_VIEW_S
    view(fed, "p", repo_remote.REFRESH_ON_VIEW_S)  # older than the gap: again
    assert asked == ["p", "p"]


# ── review findings (#2550) ───────────────────────────────────────────

REMOTE_RID = "1111-2222-3333-4444"


def _remote_item(iid: str) -> dict:
    return {
        "item_id": iid,
        "title": "t",
        "why": "",
        "kind": "file",
        "revision": 1,
        "files": 1,
        "bytes": 1,
        "added_by": "host",
        "updated_at": 1.0,
    }


class _HostDouble:
    """A host as the receiver's refresh sees it: `repo.list` and `repo.items` answers."""

    def __init__(self) -> None:
        self.updated_at = 1.0
        self.items: list[dict] = []
        self.fail_items = False

    async def call(self, verb, args=None, **kw):
        if verb == "repo.list":
            return {
                "repositories": [
                    {
                        "repo_id": REMOTE_RID,
                        "name": "theirs",
                        "description": "",
                        "level": "read",
                        "expires_at": time.time() + 3600,
                        "revision": 1,
                        "items": len(self.items),
                        "bytes": 0,
                        "quota_bytes": 1,
                        "updated_at": self.updated_at,
                    }
                ]
            }
        if verb == "repo.items":
            if self.fail_items:
                raise ch.CallError("timeout")
            return {"items": self.items, "total": len(self.items), "next_cursor": None}
        raise AssertionError(verb)


class _ReceiverDouble:
    def __init__(self, st, host) -> None:
        self.store, self._host = st, host

    def channel_for(self, peer_id):
        return self._host

    def refresh_remote_repos(self, peer_id):
        pass


def _mirrored(st, peer_id) -> list[str]:
    return [i["item_id"] for i in st.list_remote_repo_items(peer_id, REMOTE_RID)]


def test_a_failed_items_read_is_read_again_on_the_next_refresh(tmp_path):
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    host = _HostDouble()
    fed = _ReceiverDouble(st, host)
    host.items = [_remote_item("1111-1111-1111-1111")]
    assert asyncio.run(repo_remote.refresh(fed, peer.peer_id))
    assert _mirrored(st, peer.peer_id) == ["1111-1111-1111-1111"]
    # the host replaces the item; this refresh's items read fails
    host.updated_at, host.items, host.fail_items = 2.0, [_remote_item("2222-2222-2222-2222")], True
    asyncio.run(repo_remote.refresh(fed, peer.peer_id))
    assert _mirrored(st, peer.peer_id) == ["1111-1111-1111-1111"]  # unchanged, as the doc says
    host.fail_items = False
    asyncio.run(repo_remote.refresh(fed, peer.peer_id))  # the next one reads them again
    assert _mirrored(st, peer.peer_id) == ["2222-2222-2222-2222"]


def test_a_repeated_item_on_the_pages_is_kept_once(tmp_path):
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    host = _HostDouble()
    host.items = [_remote_item("1111-1111-1111-1111")] * 2 + [_remote_item("3333-3333-3333-3333")]
    assert asyncio.run(repo_remote.refresh(_ReceiverDouble(st, host), peer.peer_id))
    assert _mirrored(st, peer.peer_id) == ["1111-1111-1111-1111", "3333-3333-3333-3333"]


def test_more_items_than_the_mirror_holds_are_cut_never_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(repo_remote, "ITEMS_MAX", 2)
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    host = _HostDouble()
    host.items = [_remote_item(f"{n}111-1111-1111-1111") for n in range(1, 6)]
    assert asyncio.run(repo_remote.refresh(_ReceiverDouble(st, host), peer.peer_id))
    assert len(_mirrored(st, peer.peer_id)) == 2


def test_a_short_write_is_written_on(tmp_path, monkeypatch):
    real = os.write
    monkeypatch.setattr(repo_remote.os, "write", lambda fd, data: real(fd, bytes(data[:3])))
    path = tmp_path / "f"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT)
    try:
        repo_remote._write_all(fd, b"0123456789")
    finally:
        os.close(fd)
    assert path.read_bytes() == b"0123456789"


def test_copy_records_are_forgotten_after_they_ended():
    class Fed:
        repo_copies = {
            "old": repo_remote.Copy(state="done", started_at=0.0),
            "running": repo_remote.Copy(state="copying", started_at=0.0),
            "recent": repo_remote.Copy(state="failed", started_at=10_000.0),
        }

    repo_remote._forget_old_copies(Fed, now=10_000.0 + 60)
    assert set(Fed.repo_copies) == {"running", "recent"}


def test_a_copy_never_goes_into_a_repository_here(origin, proj):
    art = publish(origin, proj, "notes.pdf", b"%PDF-1.4 x")
    with artifact_store._tx() as con:
        con.execute(
            "UPDATE artifacts SET provenance = ?, provenance_key = ? WHERE id = ?",
            (json.dumps({"kind": "peer"}), "p/r/i@1", art["id"]),
        )
    repo = repo_store.create("mine", "")
    with pytest.raises(artifact_store.ArtifactRefused) as exc:
        repo_store.add_artifact(repo["id"], art["id"])
    assert exc.value.code == "imported"
    assert repo_store.items(repo["id"], cursor=None, limit=10)["items"] == []


@pytest.mark.anyio
async def test_an_item_removed_while_a_blob_answer_is_built_is_not_sent(
    tmp_path, monkeypatch, origin, proj, wire
):
    body = b"%PDF-1.4 " + os.urandom(64)
    repo, item, sha = hosted(origin, proj, body=body)
    async with paired(tmp_path, monkeypatch) as p:
        made = await give(p, repo["id"])
        real = repos._read_range

        def removing(*a, **kw):
            data = real(*a, **kw)
            repo_store.remove_item(repo["id"], item["id"])  # lands after the first check
            return data

        monkeypatch.setattr(repos, "_read_range", removing)
        wire.clear()
        args = ref(repo["id"], made, item_id=item["id"], rev=1, sha256=sha, offset=0)
        assert await refused(p, "repo.blob", args) == "no_grant"
        assert base64.b64encode(body[:24]) not in b"".join(wire)


def test_the_per_call_check_never_walks_a_manifest(monkeypatch, origin, proj):
    """`authorize` asks only whether the repository exists (one indexed read), never its usage."""
    repo, _item, _sha = hosted(origin, proj)
    monkeypatch.setattr(
        repo_store, "_repo_bytes", lambda *a: (_ for _ in ()).throw(AssertionError("walked"))
    )
    assert repo_store.exists(repo["id"]) and not repo_store.exists("9999-9999-9999-9999")
