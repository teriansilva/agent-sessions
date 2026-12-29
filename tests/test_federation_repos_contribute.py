"""Shared artifact repositories, contributions from peers (#2347 P3, `shared-repos.md`).

A ``contribute`` grant lets a paired instance OFFER a new item, or a new revision, to one
repository: ``repo.offer`` names the payload by its digest, the host reserves before any byte
moves, PULLS the manifest (``offer.manifest``) and the blobs this repository does not name
(``offer.blob``) from the contributor, judges them as a publish would, and commits under the
grant's fence. The contributor answers only for an offer it made to that host.

As in `test_federation_repos.py`, most tests run two real services joined by the in-memory
transport; both live in one process and share one artifact store, which is enough to prove the
protocol: the host's new item is a NEW row, made only from bytes that crossed the channel.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sqlite3
import threading
import time

import pytest

from agent_sessions import artifact_store, repo_offers, repo_store
from agent_sessions.federation import channel as ch
from agent_sessions.federation import fence, repo_contrib, repo_outbox, repo_remote, repos, store
from federation_helpers import until
from test_federation_grants import trusted
from test_federation_relay import world  # noqa: F401 — a fixture
from test_federation_repos import (  # noqa: F401 — fixtures
    _fresh,
    anyio_backend,
    client,
    give,
    hosted,
    origin,
    proj,
    publish,
    sha_of,
    site,
)
from test_federation_routes import _wait, two_instances  # noqa: F401 — a fixture
from test_federation_sharing import _pair_instances, paired

PEM = (
    "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n"
    "-----END OPENSSH PRIVATE KEY-----\n"
)
KEY = "k" * 24


@pytest.fixture
def calls(monkeypatch):
    """Every channel call either side made: ``(verb, args)``."""
    seen: list[tuple[str, dict]] = []
    real = ch.Channel.call

    async def call(self, verb, args=None, **kwargs):
        seen.append((verb, dict(args or {})))
        return await real(self, verb, args, **kwargs)

    monkeypatch.setattr(ch.Channel, "call", call)
    return seen


def pulled(calls) -> list[str]:
    return [a["sha256"] for verb, a in calls if verb == "offer.blob"]


async def contributing(p, origin, proj, *, level="contribute", body=b"%PDF-1.4 hello"):  # noqa: F811
    """A hosted repository with one item, ``level`` access for beta, and beta's mirror of it."""
    repo, item, _sha = hosted(origin, proj, body=body)
    grant = await give(p, repo["id"], level=level)
    assert await repo_remote.refresh(p.b, p.a.peer_id)
    return repo, item, grant


async def settled(p, repo_id: str, client_key: str, timeout: float = 20) -> tuple[dict, dict]:
    """Wait for the host to close the offer; then beta asks after it. ``(host row, outbox)``."""

    def closed():
        row = repo_offers.by_key(p.b.peer_id, repo_id, client_key)
        return row and row["state"] in ("stored", "refused")

    await until(closed, timeout=timeout)
    await repo_outbox.refresh(p.b, p.a.peer_id)
    host = repo_offers.by_key(p.b.peer_id, repo_id, client_key)
    return host, p.b.store.get_outbox(p.a.peer_id, client_key)


def item_row(repo_id: str, item_id: str) -> dict:
    (row,) = [i for i in repo_store.items(repo_id)["items"] if i["id"] == item_id]
    return row


def item_count(repo_id: str) -> int:
    return repo_store.items(repo_id)["total"]


def reserved() -> int:
    with artifact_store._con() as con:
        return artifact_store._reserved(con)


def staging_empty() -> bool:
    top = artifact_store.content_dir() / repo_offers.OFFERS_DIR
    return not top.exists() or list(top.iterdir()) == []


def tamper(p, client_key: str, paths: list[dict], digest: str | None = None) -> dict:
    """Rewrite what beta will answer for an offer (a contributor that lies)."""
    con = sqlite3.connect(p.b.store.db_path)
    try:
        with con:
            con.execute(
                "UPDATE repo_outbox SET manifest=?, manifest_sha256=?, files=?, bytes=?"
                " WHERE client_key=?",
                (
                    json.dumps(paths),
                    digest or repo_contrib.manifest_digest(paths),
                    len(paths),
                    sum(x["size"] for x in paths),
                    client_key,
                ),
            )
    finally:
        con.close()
    return p.b.store.get_outbox(p.a.peer_id, client_key)


async def prepared(p, repo_id: str, aid: str, item_id=None) -> dict:
    return await asyncio.to_thread(
        repo_outbox.prepare, p.b, p.a.peer_id, repo_id, aid, None, item_id
    )


def a_blob(data: bytes) -> str:
    """Put ``data`` in the store's blobs as a file nothing names (beta serves it if asked)."""
    sha = hashlib.sha256(data).hexdigest()
    path = artifact_store._blob_path(sha)
    artifact_store._private_dir(path.parent)
    path.write_bytes(data)
    return sha


def offer_fields(**over) -> dict:
    fields = {
        "peer_id": "peer:" + "p" * 20,
        "repo_id": "",
        "grant_id": "g" * 20,
        "grant_revision": 1,
        "client_key": KEY,
        "item_id": None,
        "title": "t",
        "why": "",
        "kind": "file",
        "files": 1,
        "size": 1000,
        "manifest_sha256": "0" * 64,
        "boot": "this-boot",
    }
    fields.update(over)
    return fields


# ── the journey ───────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_contribution_is_pulled_judged_and_stored_then_revised(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    calls,
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = site(origin, proj, "kit", {"index.html": b"<h1>kit</h1>", "a.css": b"h1{}"})
        offer = await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        assert offer["state"] in ("pulling", "judging", "stored") and offer["kind"] == "site"
        host, out = await settled(p, repo["id"], offer["client_key"])
        assert host["state"] == "stored" and host["reason"] is None
        assert out["state"] == "stored" and out["result_item"] == host["result_item"]
        assert out["result_rev"] == 1
        # the manifest was pulled, never sent inline; both blobs were pulled
        (sent,) = [a for v, a in calls if v == "repo.offer"]
        assert "manifest" not in sent and sent["manifest_sha256"] == host["manifest_sha256"]
        assert len(pulled(calls)) == 2
        new = item_row(repo["id"], host["result_item"])
        assert new["kind"] == "site" and new["entry"] == "index.html" and new["files"] == 2
        row = new
        assert row["added_by"] == {"kind": "peer", "peer_id": p.b.peer_id}
        assert row["source_artifact"] is None
        served = repo_store.resolve(new["id"], "a.css")
        assert open(served.blob, "rb").read() == b"h1{}"
        assert reserved() == 0 and staging_empty()
        # beta's mirror follows, and names beta as the one who added it
        await until(lambda: len(p.b.store.list_remote_repo_items(p.a.peer_id, repo["id"])) == 2)
        mine = [
            i
            for i in p.b.store.list_remote_repo_items(p.a.peer_id, repo["id"])
            if i["item_id"] == new["id"]
        ]
        assert mine and mine[0]["added_by"] == repo_store.PEER_YOU

        # a new revision of that item: only the changed blob crosses
        before = len(pulled(calls))
        again = site(origin, proj, "kit2", {"index.html": b"<h1>kit v2</h1>", "a.css": b"h1{}"})
        offer2 = await repo_outbox.offer_artifact(
            p.b, p.a.peer_id, repo["id"], again["id"], item_id=new["id"]
        )
        host2, out2 = await settled(p, repo["id"], offer2["client_key"])
        assert host2["state"] == "stored" and out2["result_rev"] == 2
        assert out2["result_item"] == new["id"]
        assert pulled(calls)[before:] == [hashlib.sha256(b"<h1>kit v2</h1>").hexdigest()]
        assert item_row(repo["id"], new["id"])["revision"] == 2
        assert item_count(repo["id"]) == 2
        assert [o["client_key"] for o in repo_outbox.offers_of(p.b, p.a.peer_id, repo["id"])] == [
            offer2["client_key"],
            offer["client_key"],
        ]


@pytest.mark.anyio
async def test_read_access_offers_nothing(tmp_path, monkeypatch, origin, proj):  # noqa: F811
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, grant = await contributing(p, origin, proj, level="read")
        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 new")
        with pytest.raises(repo_outbox.OfferError) as exc:
            await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        assert exc.value.code == "no_access" and exc.value.status == 403
        # asked directly, the host answers as it answers no grant at all
        args = {
            "repo_id": repo["id"],
            "revision": grant.revision,
            "client_key": KEY,
            "item_id": None,
            "title": "t",
            "why": "",
            "kind": "file",
            "files": 1,
            "bytes": 10,
            "manifest_sha256": "0" * 64,
        }
        with pytest.raises(ch.CallError) as err:
            await p.call("repo.offer", args)
        assert err.value.code == repos.NO_GRANT
        assert repo_offers.by_key(p.b.peer_id, repo["id"], KEY) is None
        # but read may ask after its own offers (none here)
        status = {"repo_id": repo["id"], "revision": grant.revision, "client_key": KEY}
        with pytest.raises(ch.CallError) as err:
            await p.call("repo.offer_status", status)
        assert err.value.code == repo_contrib.NO_OFFER


@pytest.mark.anyio
async def test_an_imported_copy_is_never_offered_onward(tmp_path, monkeypatch, origin, proj):  # noqa: F811
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        fd, path = artifact_store.stage_file()
        os.write(fd, b"hi")
        os.close(fd)
        sha = hashlib.sha256(b"hi").hexdigest()
        copy = artifact_store.import_copy(
            title="t",
            why="",
            kind="file",
            manifest={"a.txt": {"sha256": sha, "size": 2, "type": "text/plain; charset=utf-8"}},
            entry="a.txt",
            staged={sha: path},
            provenance={"kind": "peer", "peer_id": "p", "repo_id": "r", "item_id": "i", "rev": 1},
            key="p/r/i@1",
        )
        with pytest.raises(repo_outbox.OfferError) as exc:
            await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], copy["id"])
        assert exc.value.code == "imported"
        assert p.b.store.list_outbox() == []


# ── what the host pulls ───────────────────────────────────────────────


@pytest.mark.anyio
async def test_only_blobs_this_repository_names_count_as_present(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    calls,
):
    """The offer oracle: a blob only a PRIVATE artifact here holds is pulled like any other, so
    the pulls never tell a contributor what else this store holds; a blob this same repository
    already names is not pulled again."""
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj, body=b"%PDF-1.4 in the repo")
        private = b"<p>a private artifact on the host</p>"
        publish(origin, proj, "private.html", private)
        made = site(
            origin,
            proj,
            "mix",
            {"index.html": private, "report.pdf": b"%PDF-1.4 in the repo"},
        )
        offer = await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        host, _out = await settled(p, repo["id"], offer["client_key"])
        assert host["state"] == "stored"
        assert pulled(calls) == [hashlib.sha256(private).hexdigest()]


@pytest.mark.anyio
async def test_a_manifest_that_does_not_match_its_digest_is_refused_before_any_blob(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    calls,
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 new")
        row = await prepared(p, repo["id"], made["id"])
        (entry,) = json.loads(row["manifest"])
        # the digest sent is the honest one; the manifest answered names another file
        row = tamper(
            p, row["client_key"], [{**entry, "path": "other.pdf"}], digest=row["manifest_sha256"]
        )
        await repo_outbox._send(p.b, row)
        host, out = await settled(p, repo["id"], row["client_key"])
        assert host["state"] == "refused" and host["reason"] == "manifest_mismatch"
        assert out["state"] == "refused" and out["reason"] == "manifest_mismatch"
        assert pulled(calls) == []
        assert item_count(repo["id"]) == 1 and reserved() == 0 and staging_empty()


@pytest.mark.parametrize(
    ("path", "code"),
    [("../escape.txt", "bad_name"), (".env", "hidden"), ("id_rsa", "credential")],
)
@pytest.mark.anyio
async def test_a_hostile_manifest_is_refused_before_any_blob_is_pulled(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    calls,
    path,
    code,
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "new.txt", b"plain words")
        row = await prepared(p, repo["id"], made["id"])
        (entry,) = json.loads(row["manifest"])
        row = tamper(p, row["client_key"], [{**entry, "path": path}])
        await repo_outbox._send(p.b, row)
        host, _out = await settled(p, repo["id"], row["client_key"])
        assert host["state"] == "refused" and host["reason"] == code
        assert pulled(calls) == []
        assert item_count(repo["id"]) == 1 and staging_empty()


@pytest.mark.anyio
async def test_a_secret_in_a_contributed_file_stores_nothing(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "new.txt", b"plain words")
        row = await prepared(p, repo["id"], made["id"])
        # a contributor whose file holds a key under an innocent name
        sha = a_blob(PEM.encode())
        row = tamper(p, row["client_key"], [{"path": "notes.txt", "sha256": sha, "size": len(PEM)}])
        await repo_outbox._send(p.b, row)
        host, out = await settled(p, repo["id"], row["client_key"])
        assert host["state"] == "refused" and host["reason"] == "credential"
        assert out["reason"] == "credential" and "secret" in repo_outbox.view(out)["message"]
        assert item_count(repo["id"]) == 1 and reserved() == 0 and staging_empty()


def _bad_zip() -> bytes:
    """A zip that carries a `.env` (#2956): binary bytes, so the plain secret scan passes it."""
    import io
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("kit/logo.svg", "<svg/>")
        z.writestr("kit/.env", "X=1")
    return buf.getvalue()


@pytest.mark.anyio
async def test_a_contributed_zip_is_judged_member_by_member_and_stores_nothing(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "new.txt", b"plain words")
        row = await prepared(p, repo["id"], made["id"])
        data = _bad_zip()
        sha = a_blob(data)
        row = tamper(p, row["client_key"], [{"path": "pack.zip", "sha256": sha, "size": len(data)}])
        await repo_outbox._send(p.b, row)
        host, out = await settled(p, repo["id"], row["client_key"])
        assert host["state"] == "refused" and host["reason"] == "hidden"
        assert out["reason"] == "hidden"
        assert item_count(repo["id"]) == 1 and reserved() == 0 and staging_empty()


@pytest.mark.anyio
async def test_a_zip_name_over_bytes_the_repository_already_holds_is_judged_too(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    calls,
):
    """The repository holds the bytes as `report.pdf` (never judged as an archive); a contributor
    naming the same sha256 `pack.zip` is not pulled, but the stored blob is judged as a zip."""
    data = _bad_zip()
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj, body=data)
        made = publish(origin, proj, "new.txt", b"plain words")
        row = await prepared(p, repo["id"], made["id"])
        sha = hashlib.sha256(data).hexdigest()
        row = tamper(p, row["client_key"], [{"path": "pack.zip", "sha256": sha, "size": len(data)}])
        await repo_outbox._send(p.b, row)
        host, _out = await settled(p, repo["id"], row["client_key"])
        assert host["state"] == "refused" and host["reason"] == "hidden"
        assert pulled(calls) == []
        assert item_count(repo["id"]) == 1 and staging_empty()


@pytest.mark.anyio
async def test_a_corrupt_blob_stores_nothing(tmp_path, monkeypatch, origin, proj):  # noqa: F811
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 " + b"z" * 4000)
        real = artifact_store.read_blob_range
        monkeypatch.setattr(artifact_store, "read_blob_range", lambda *a: b"y" + real(*a)[1:])
        offer = await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        host, _out = await settled(p, repo["id"], offer["client_key"])
        assert host["state"] == "refused" and host["reason"] == "checksum"
        assert item_count(repo["id"]) == 1 and staging_empty()


# ── what the contributor answers ──────────────────────────────────────


@pytest.mark.anyio
async def test_the_contributor_answers_only_for_its_own_open_offer(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 new")
        other = publish(origin, proj, "other.pdf", b"%PDF-1.4 not offered")
        row = await prepared(p, repo["id"], made["id"])
        to_beta = p.a.channel_for(p.b.peer_id)
        key = row["client_key"]

        async def blob(**args) -> str:
            with pytest.raises(ch.CallError) as exc:
                await to_beta.call("offer.blob", {"offer_id": "o1", "offset": 0, **args})
            return exc.value.code

        # a key beta never gave: one refusal, whatever is asked
        assert await blob(client_key="x" * 24, sha256=json.loads(row["manifest"])[0]["sha256"]) == (
            repo_contrib.NO_OFFER
        )
        # its own key, but a blob its manifest does not name
        other_sha = sha_of(other["id"])
        assert await blob(client_key=key, sha256=other_sha) == repo_contrib.NO_OFFER
        # the first pull binds the offer id; another id is refused from then on
        (entry,) = json.loads(row["manifest"])
        got = await to_beta.call(
            "offer.blob", {"offer_id": "o1", "client_key": key, "sha256": entry["sha256"]}
        )
        assert got["size"] == entry["size"]
        assert await blob(offer_id="o2", client_key=key, sha256=entry["sha256"]) == (
            repo_contrib.NO_OFFER
        )
        # a closed offer answers nothing
        p.b.store.update_outbox(key, state="refused", reason="checksum")
        assert await blob(client_key=key, sha256=entry["sha256"]) == repo_contrib.NO_OFFER
        with pytest.raises(ch.CallError) as exc:
            await to_beta.call("offer.manifest", {"offer_id": "o1", "client_key": key})
        assert exc.value.code == repo_contrib.NO_OFFER


@pytest.mark.anyio
async def test_a_repeated_key_after_a_lost_answer_is_one_offer_and_one_item(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 new")
        row = await prepared(p, repo["id"], made["id"])
        real = ch.Channel.call
        lost = {"n": 0}

        async def lose_first(self, verb, args=None, **kwargs):
            answer = await real(self, verb, args, **kwargs)
            if verb == "repo.offer" and lost["n"] == 0:
                lost["n"] += 1
                raise ch.CallError(ch.ANSWER_LOST)
            return answer

        monkeypatch.setattr(ch.Channel, "call", lose_first)
        await repo_outbox._send(p.b, row)
        host, out = await settled(p, repo["id"], row["client_key"])
        assert lost["n"] == 1 and host["state"] == "stored"
        assert out["result_item"] == host["result_item"]
        # sent once more after it was stored: the same offer, the same result, no second item
        await repo_outbox._send(p.b, row)
        assert item_count(repo["id"]) == 2
        with artifact_store._con() as con:
            assert con.execute("SELECT count(*) FROM repo_offers").fetchone()[0] == 1


# ── reservations, before any byte moves ───────────────────────────────


def test_the_same_key_with_another_payload_is_a_conflict(origin, proj):  # noqa: F811
    repo, _item, _sha = hosted(origin, proj)
    first, created = repo_offers.open_offer(**offer_fields(repo_id=repo["id"]))
    assert created and first["state"] == "pulling" and first["reserved"] == 1000
    again, created = repo_offers.open_offer(**offer_fields(repo_id=repo["id"]))
    assert not created and again["id"] == first["id"]
    with pytest.raises(repo_offers.OfferRefused) as exc:
        repo_offers.open_offer(**offer_fields(repo_id=repo["id"], title="another"))
    assert exc.value.code == "conflict"
    # the same key from ANOTHER peer is another offer
    other, created = repo_offers.open_offer(
        **offer_fields(repo_id=repo["id"], peer_id="peer:" + "q" * 20)
    )
    assert created and other["id"] != first["id"]


def test_two_offers_past_the_staging_cap_one_is_refused_before_a_byte_moves(
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    repo, _item, _sha = hosted(origin, proj)
    monkeypatch.setattr(repo_offers, "STAGING_MAX", 1500)
    repo_offers.open_offer(**offer_fields(repo_id=repo["id"], client_key="a" * 24))
    with pytest.raises(repo_offers.OfferRefused) as exc:
        repo_offers.open_offer(
            **offer_fields(repo_id=repo["id"], client_key="b" * 24, peer_id="peer:" + "q" * 20)
        )
    assert exc.value.code == "staging_full"
    assert reserved() == 1000


def test_a_peer_holds_at_most_two_open_offers(origin, proj):  # noqa: F811
    repo, _item, _sha = hosted(origin, proj)
    for key in ("a" * 24, "b" * 24):
        repo_offers.open_offer(**offer_fields(repo_id=repo["id"], client_key=key))
    with pytest.raises(repo_offers.OfferRefused) as exc:
        repo_offers.open_offer(**offer_fields(repo_id=repo["id"], client_key="c" * 24))
    assert exc.value.code == "offers_busy"


def test_open_reservations_count_against_the_quota(origin, proj):  # noqa: F811
    repo, _item, _sha = hosted(origin, proj)
    with artifact_store._tx() as con:
        used = repo_store._repo_bytes(con, repo["id"])
        con.execute("UPDATE repositories SET quota_bytes=? WHERE id=?", (used + 1500, repo["id"]))
    repo_offers.open_offer(**offer_fields(repo_id=repo["id"], client_key="a" * 24))
    with pytest.raises(repo_offers.OfferRefused) as exc:
        repo_offers.open_offer(
            **offer_fields(repo_id=repo["id"], client_key="b" * 24, peer_id="peer:" + "q" * 20)
        )
    assert exc.value.code == "quota"
    # and the operator's own add sees the reservation too
    other = publish(origin, proj, "big.pdf", b"%PDF-1.4 " + b"q" * 800)
    with pytest.raises(artifact_store.ArtifactRefused) as exc2:
        repo_store.add_artifact(repo["id"], other["id"])
    assert exc2.value.code == "quota"


@pytest.mark.anyio
async def test_over_quota_is_refused_before_any_byte_moves(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    calls,
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        with artifact_store._tx() as con:
            used = repo_store._repo_bytes(con, repo["id"])
            con.execute("UPDATE repositories SET quota_bytes=? WHERE id=?", (used + 10, repo["id"]))
        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 " + b"n" * 500)
        offer = await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        assert offer["state"] == "refused" and offer["reason"] == "quota"
        assert "quota" in offer["message"]
        assert not [v for v, _a in calls if v.startswith("offer.")]
        assert repo_offers.by_key(p.b.peer_id, repo["id"], offer["client_key"]) is None


def test_a_restart_refuses_what_another_process_left_open_and_frees_it(origin, proj):  # noqa: F811
    repo, _item, _sha = hosted(origin, proj)
    row, _ = repo_offers.open_offer(**offer_fields(repo_id=repo["id"], boot="old-boot"))
    mine, _ = repo_offers.open_offer(
        **offer_fields(repo_id=repo["id"], client_key="m" * 24, boot="new-boot")
    )
    folder = repo_offers.offer_dir(row["id"])
    artifact_store._private_dir(folder)
    (folder / ("0" * 64)).write_bytes(b"half a blob")
    stray = repo_offers.offer_dir("not-an-offer")
    artifact_store._private_dir(stray)
    assert reserved() == 2000
    assert repo_offers.recover("new-boot") == [row["id"]]
    gone = repo_offers.get(row["id"])
    assert gone["state"] == "refused" and gone["reason"] == "interrupted"
    assert gone["reserved"] == 0 and not folder.exists() and not stray.exists()
    assert repo_offers.get(mine["id"])["state"] == "pulling" and reserved() == 1000


def test_an_offer_expires_after_an_hour(origin, proj):  # noqa: F811
    repo, _item, _sha = hosted(origin, proj)
    row, _ = repo_offers.open_offer(**offer_fields(repo_id=repo["id"]))
    assert repo_offers.expire(now=row["created_at"] + 3599) == []
    assert repo_offers.expire(now=row["created_at"] + repo_offers.OFFER_TTL_S) == [row["id"]]
    assert repo_offers.get(row["id"])["reason"] == "expired" and reserved() == 0


@pytest.mark.anyio
async def test_a_host_restart_mid_pull_reaches_the_contributor_as_interrupted(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)

        async def stalled(fed, offer_id):
            return None

        monkeypatch.setattr(repo_contrib, "pull", stalled)
        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 new")
        offer = await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        assert offer["state"] == "pulling" and reserved() > 0
        repo_contrib.recover("a-new-process")
        await repo_outbox.refresh(p.b, p.a.peer_id)
        out = p.b.store.get_outbox(p.a.peer_id, offer["client_key"])
        assert out["state"] == "refused" and out["reason"] == "interrupted"
        assert reserved() == 0 and item_count(repo["id"]) == 1


# ── the grant, re-read at the commit under its fence ──────────────────


def _end(p, grant: store.RepoGrant, how: str) -> None:
    if how == "revoke":
        repos.revoke(p.a.store, grant.grant_id)
    elif how == "downgrade":
        repos.change(
            p.a.store, grant.grant_id, expires_in=None, revision=grant.revision, level="read"
        )
    elif how == "renewal":
        repos.change(p.a.store, grant.grant_id, expires_in=86400, revision=grant.revision)
    else:  # expiry
        con = sqlite3.connect(p.a.store.db_path)
        with con:
            con.execute(
                "UPDATE repo_grants SET expires_at=? WHERE grant_id=?",
                (time.time() - 1, grant.grant_id),
            )
        con.close()


@pytest.mark.parametrize("how", ["revoke", "downgrade", "renewal", "expiry"])
@pytest.mark.anyio
async def test_an_access_change_while_judging_stores_nothing(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    how,
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, grant = await contributing(p, origin, proj)
        real = artifact_store._judge_staged

        def judge(*args):
            _end(p, grant, how)
            return real(*args)

        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 new")
        monkeypatch.setattr(artifact_store, "_judge_staged", judge)
        offer = await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        await until(
            lambda: repo_offers.by_key(p.b.peer_id, repo["id"], offer["client_key"])["state"]
            == "refused",
            timeout=20,
        )
        host = repo_offers.by_key(p.b.peer_id, repo["id"], offer["client_key"])
        assert host["reason"] == "no_access"
        assert item_count(repo["id"]) == 1 and reserved() == 0 and staging_empty()


@pytest.mark.anyio
async def test_the_commit_waits_for_the_grant_fence_and_a_revoke_that_lands_first_wins(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, grant = await contributing(p, origin, proj)
        real = artifact_store._judge_staged
        holding = threading.Event()
        released: dict = {}

        def revoker():
            # Hold the fence the way a revoke does, and end the grant inside it.
            with fence.hold(p.a.store.directory, [grant.grant_id], timeout=5):
                holding.set()
                time.sleep(0.5)
                con = sqlite3.connect(p.a.store.db_path)
                with con:
                    con.execute(
                        "UPDATE repo_grants SET state='revoked', end_reason='revoked'"
                        " WHERE grant_id=?",
                        (grant.grant_id,),
                    )
                con.close()
                released["at"] = time.monotonic()

        def judge(*args):
            threading.Thread(target=revoker, daemon=True).start()
            assert holding.wait(5)
            return real(*args)

        made = publish(origin, proj, "new.pdf", b"%PDF-1.4 new")
        monkeypatch.setattr(artifact_store, "_judge_staged", judge)
        real_commit = repo_offers.commit
        committed: dict = {}

        def commit(*args, **kwargs):
            committed["at"] = time.monotonic()
            return real_commit(*args, **kwargs)

        monkeypatch.setattr(repo_offers, "commit", commit)
        offer = await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        await until(
            lambda: repo_offers.by_key(p.b.peer_id, repo["id"], offer["client_key"])["state"]
            == "refused",
            timeout=20,
        )
        host = repo_offers.by_key(p.b.peer_id, repo["id"], offer["client_key"])
        assert host["reason"] == "no_access" and item_count(repo["id"]) == 1
        # the commit ran only once the fence was released
        assert committed["at"] >= released["at"]


def test_every_repository_grant_writer_takes_the_grant_fence(tmp_path, origin, proj):  # noqa: F811
    repo, _item, _sha = hosted(origin, proj)
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    g = repos.create(
        st, repo_id=repo["id"], peer_id=peer.peer_id, level="contribute", expires_in=None
    )
    with fence.hold(st.directory, [g.grant_id], timeout=5):
        with pytest.raises(store.Busy):
            st.revoke_repo_grant(g.grant_id, wait=0)
        with pytest.raises(store.Busy):
            st.change_repo_grant(
                g.grant_id, expires_at=time.time() + 60, revision=g.revision, wait=0
            )
        with pytest.raises(store.Busy):
            st.end_repo_grants_for_repo(repo["id"], wait=0)
        with pytest.raises(store.Busy):
            st.revoke(peer.peer_id, wait=0)
        # the sweep never waits: a held grant is ended on a later round
        assert st.expire_repo_grants(now=time.time() + 400 * 86400) == []
    assert st.get_repo_grant(g.grant_id).state == "live"
    assert [x.grant_id for x in st.expire_repo_grants(now=time.time() + 400 * 86400)] == [
        g.grant_id
    ]


# ── levels ────────────────────────────────────────────────────────────


def test_contribute_defaults_to_30_days_and_a_level_change_keeps_a_fitting_end(
    tmp_path,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    repo, _item, _sha = hosted(origin, proj)
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    g = repos.create(
        st, repo_id=repo["id"], peer_id=peer.peer_id, level="contribute", expires_in=None
    )
    assert g.level == "contribute"
    assert abs(g.expires_at - time.time() - 30 * 86400) < 60
    down = repos.change(st, g.grant_id, expires_in=None, revision=g.revision, level="read")
    assert down.level == "read" and down.expires_at == g.expires_at
    assert down.revision == g.revision + 1
    longer = repos.change(st, g.grant_id, expires_in=200 * 86400, revision=down.revision)
    # 200 days left do not fit contribute: a new end date is required
    with pytest.raises(repos.grants.GrantError) as exc:
        repos.change(st, g.grant_id, expires_in=None, revision=longer.revision, level="contribute")
    assert "90 days" in exc.value.detail
    up = repos.change(
        st, g.grant_id, expires_in=10 * 86400, revision=longer.revision, level="contribute"
    )
    assert up.level == "contribute"
    for bad in ({"level": "write"}, {"level": None, "expires_in": None}):
        with pytest.raises(repos.grants.GrantError):
            repos.change(st, g.grant_id, revision=up.revision, **{"expires_in": None, **bad})


# ── the operator routes ───────────────────────────────────────────────


def test_the_offer_routes_need_login_csrf_and_a_contribute_mirror(
    client,  # noqa: F811
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    peer = trusted(client.fed.store)
    repo_id = artifact_store.new_id()
    made = publish(origin, proj, "new.pdf", b"%PDF-1.4 new")
    base = f"/api/federation/remote-repos/{peer.peer_id}/{repo_id}/offers"
    body = {"artifact_id": made["id"]}
    assert client.post(base, json=body).status_code == 403  # no CSRF
    # no mirror: not shared
    r = client.post(base, json=body, headers=client.write)
    assert r.status_code == 404 and r.json()["code"] == "not_shared"

    def mirror(level: str) -> None:
        client.fed.store.swap_remote_repos(
            peer.peer_id,
            [
                {
                    "repo_id": repo_id,
                    "name": "design-assets",
                    "description": "",
                    "level": level,
                    "expires_at": time.time() + 86400,
                    "revision": 1,
                    "items": 0,
                    "bytes": 0,
                    "quota_bytes": 10**9,
                    "updated_at": time.time(),
                }
            ],
        )

    mirror("read")
    r = client.post(base, json=body, headers=client.write)
    assert r.status_code == 403 and r.json()["code"] == "no_access"
    mirror("contribute")
    assert client.post(base, json={**body, "extra": 1}, headers=client.write).status_code == 422
    # the host is not connected: recorded, still sending, retried by the round
    r = client.post(base, json=body, headers=client.write)
    assert r.status_code == 201, r.text
    offer = r.json()["offer"]
    assert offer["state"] == "sending" and offer["artifact_id"] == made["id"]
    assert "client_key" in offer and "manifest" not in offer
    listed = client.get(base).json()["offers"]
    assert [o["client_key"] for o in listed] == [offer["client_key"]]
    bad = f"/api/federation/remote-repos/{peer.peer_id}/not-an-id/offers"
    assert client.get(bad).status_code == 404


# ── two real instances, and the relay ─────────────────────────────────


def _offer_journey(host, contributor, host_id, contributor_id, origin, proj, body):  # noqa: F811
    """Through both operators' APIs: give contribute, offer, see it stored on both sides."""
    repo, _item, _sha = hosted(origin, proj)
    made = host.post(
        f"/repos/{repo['id']}/access", {"peer_id": contributor_id, "level": "contribute"}
    )
    assert made.status_code == 201, made.text
    assert made.json()["grant"]["level"] == "contribute"
    base = f"/api/federation/remote-repos/{host_id}/{repo['id']}"

    def mirrored():
        r = contributor.http.get(base, headers=contributor.read)
        return r.status_code == 200 and r.json()

    _wait(lambda: (d := mirrored()) and d["level"] == "contribute")
    art = publish(origin, proj, "contributed.pdf", body)
    r = contributor.http.post(
        f"{base}/offers", json={"artifact_id": art["id"]}, headers=contributor.write
    )
    assert r.status_code == 201, r.text
    key = r.json()["offer"]["client_key"]

    def stored():
        offers = contributor.http.get(f"{base}/offers", headers=contributor.read).json()["offers"]
        (o,) = [x for x in offers if x["client_key"] == key]
        assert o["state"] != "refused", o
        return o if o["state"] == "stored" else None

    offer = _wait(stored, timeout=60)
    new = item_row(repo["id"], offer["result_item"])
    assert new["added_by"] == {"kind": "peer", "peer_id": contributor_id}
    assert item_count(repo["id"]) == 2
    served = repo_store.resolve(new["id"], "contributed.pdf")
    assert open(served.blob, "rb").read() == body
    _wait(lambda: len(mirrored()["items"]) == 2)
    return repo


def test_two_real_instances_contribute_through_their_operator_apis(
    two_instances,  # noqa: F811
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    a, b = two_instances
    a_id, b_id = _pair_instances(a, b)
    _offer_journey(a, b, a_id, b_id, origin, proj, b"%PDF-1.4 a contributed design")


def test_a_contribution_through_the_relay_which_stays_blind(
    world,  # noqa: F811
    origin,  # noqa: F811
    proj,  # noqa: F811
):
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
    _offer_journey(a.app, b.app, a_id, b_id, origin, proj, body)

    _assert_blind(w.relay)
    carried = b"".join(w.relay.forwarded)
    assert marker not in carried
    for verb in (b"repo.offer", b"repo.offer_status", b"offer.manifest", b"offer.blob"):
        assert verb not in carried, verb


# ── review regressions (#2347 P3) ─────────────────────────────────────


@pytest.mark.anyio
async def test_a_false_size_for_a_blob_the_repository_holds_is_refused(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    """A blob the repository already names is not pulled, so its declared size is never
    measured: naming it with another size must not lower the repository's or the store's
    counts (a quota and `TOTAL_BYTES_MAX` bypass)."""
    body = b"%PDF-1.4 " + b"x" * 100000
    async with paired(tmp_path, monkeypatch) as p:
        repo, item, _grant = await contributing(p, origin, proj, body=body)
        made = publish(origin, proj, "other.pdf", b"%PDF-1.4 other")
        with artifact_store._con() as con:
            before = (repo_store._repo_bytes(con, repo["id"]), artifact_store._stored_bytes(con))
        row = await prepared(p, repo["id"], made["id"], item_id=item["id"])
        lie = [{"path": "report.pdf", "sha256": hashlib.sha256(body).hexdigest(), "size": 1}]
        row = tamper(p, row["client_key"], lie)
        await repo_outbox._send(p.b, row)
        host, _out = await settled(p, repo["id"], row["client_key"])
        assert host["state"] == "refused" and host["reason"] == "manifest_mismatch"
        with artifact_store._con() as con:
            after = (repo_store._repo_bytes(con, repo["id"]), artifact_store._stored_bytes(con))
        assert after == before and item_row(repo["id"], item["id"])["revision"] == 1


def test_one_content_has_one_size_in_a_manifest():
    sha = "a" * 64
    with pytest.raises(artifact_store.ArtifactRefused) as exc:
        artifact_store.import_manifest(
            "site",
            [
                {"path": "index.html", "sha256": sha, "size": 10},
                {"path": "b.html", "sha256": sha, "size": 1},
            ],
        )
    assert exc.value.code == "bad_request"


@pytest.mark.anyio
async def test_an_offer_opened_by_a_cancelled_handler_is_pulled_on_the_retry(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    """A channel that closes cancels its handlers: the row may be committed before the pull
    starts. The contributor's retry with the same key starts it, instead of leaving an offer
    that holds its reservation and a slot for an hour."""
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "other.pdf", b"%PDF-1.4 other")
        row = await prepared(p, repo["id"], made["id"])
        real = repo_offers.open_offer
        opened = threading.Event()

        def slow(**kw):
            answer = real(**kw)
            opened.set()
            time.sleep(0.3)
            return answer

        monkeypatch.setattr(repo_offers, "open_offer", slow)

        class Chan:
            context = (p.a, p.b.peer_id)

        args = repo_contrib.offer_args(
            {
                "repo_id": repo["id"],
                "revision": grant.revision,
                "client_key": row["client_key"],
                "item_id": None,
                "title": row["title"],
                "why": row["why"],
                "kind": row["kind"],
                "files": row["files"],
                "bytes": row["bytes"],
                "manifest_sha256": row["manifest_sha256"],
            }
        )
        task = asyncio.ensure_future(repo_contrib.repo_offer(Chan(), args))
        await until(opened.is_set, timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0.4)
        monkeypatch.setattr(repo_offers, "open_offer", real)
        assert repo_offers.by_key(p.b.peer_id, repo["id"], row["client_key"])["state"] == "pulling"
        await repo_contrib.repo_offer(Chan(), args)  # the contributor's retry, same key
        host, _out = await settled(p, repo["id"], row["client_key"])
        assert host["state"] == "stored" and reserved() == 0


def test_a_contribution_never_prunes_an_items_history(origin, proj):  # noqa: F811
    repo, item, _sha = hosted(origin, proj)
    with artifact_store._tx() as con:
        con.execute(
            "UPDATE repo_items SET latest=? WHERE id=?", (repo_store.REVISIONS_MAX, item["id"])
        )
        (rev,) = con.execute(
            "SELECT * FROM repo_item_revisions WHERE item_id=?", (item["id"],)
        ).fetchall()
        for n in range(2, repo_store.REVISIONS_MAX + 1):
            con.execute(
                "INSERT INTO repo_item_revisions (item_id, n, created_at, files, bytes, entry,"
                " manifest, added_by, source_artifact, source_rev) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (item["id"], n, *tuple(rev)[2:]),
            )
    with pytest.raises(repo_offers.OfferRefused) as exc:
        repo_offers.open_offer(**offer_fields(repo_id=repo["id"], item_id=item["id"]))
    assert exc.value.code == "item_full" and reserved() == 0
    # ...and at the commit, should the item have filled while the offer was pulled
    with artifact_store._tx() as con, pytest.raises(artifact_store.ArtifactRefused) as exc2:
        repo_store.add_in_tx(
            con,
            repo["id"],
            source=(None, None),
            title="t",
            why="",
            kind=item["kind"],
            manifest=json.loads(rev["manifest"]),
            entry=rev["entry"],
            added_by=f"{repo_store.PEER_PREFIX}peer:{'p' * 20}",
            now=time.time(),
            item_id=item["id"],
            contributed=True,
        )
    assert exc2.value.code == "item_full"


def test_a_contributed_revision_keeps_the_owners_title(origin, proj):  # noqa: F811
    repo, item, _sha = hosted(origin, proj)
    before = item_row(repo["id"], item["id"])
    with artifact_store._con() as con:
        rev = con.execute(
            "SELECT * FROM repo_item_revisions WHERE item_id=?", (item["id"],)
        ).fetchone()
    with artifact_store._tx() as con:
        repo_store.add_in_tx(
            con,
            repo["id"],
            source=(None, None),
            title="renamed by a peer",
            why="pwned",
            kind=before["kind"],
            manifest=json.loads(rev["manifest"]),
            entry=rev["entry"],
            added_by=f"{repo_store.PEER_PREFIX}peer:{'p' * 20}",
            now=time.time(),
            item_id=item["id"],
            contributed=True,
        )
    after = item_row(repo["id"], item["id"])
    assert after["revision"] == 2
    assert (after["title"], after["why"]) == (before["title"], before["why"])


def test_a_refused_offer_keeps_no_manifest_and_closed_rows_are_capped(
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    repo, _item, _sha = hosted(origin, proj)
    monkeypatch.setattr(repo_offers, "CLOSED_PER_PEER", 3)
    ids = []
    for i in range(5):
        row, _ = repo_offers.open_offer(**offer_fields(repo_id=repo["id"], client_key=f"{i}" * 24))
        assert repo_offers.set_manifest(row["id"], {"a.pdf": {"sha256": "0" * 64}}, None, 10)
        assert repo_offers.refuse(row["id"], "checksum")
        assert repo_offers.get(row["id"])["manifest"] is None
        ids.append(row["id"])
    repo_offers.open_offer(**offer_fields(repo_id=repo["id"], client_key="z" * 24))
    with artifact_store._con() as con:
        (closed,) = con.execute("SELECT count(*) FROM repo_offers WHERE state='refused'").fetchone()
    assert closed == 3 and repo_offers.get(ids[-1]) is not None


@pytest.mark.anyio
async def test_a_blob_sent_in_short_chunks_is_refused(monkeypatch):
    """Exactly the chunk asked for: a byte at a time would hold the reservation for the hour."""
    size = repos.BLOB_CHUNK + 10
    data = b"q" * size

    async def short(fed, offer, verb, args):
        return {
            "offset": args["offset"],
            "size": size,
            "data": __import__("base64")
            .b64encode(data[args["offset"] : args["offset"] + 1])
            .decode(),
        }

    monkeypatch.setattr(repo_contrib, "_call", short)
    folder = repo_offers.offer_dir("short-chunks")
    with pytest.raises(repo_contrib.Refuse) as exc:
        await repo_contrib._fetch(
            None, {"id": "short-chunks"}, hashlib.sha256(data).hexdigest(), size
        )
    assert exc.value.code == "checksum"
    repo_offers._drop_dir("short-chunks")
    assert not folder.exists()


def test_a_closed_offers_staging_folder_goes_when_its_pull_stops(origin, proj):  # noqa: F811
    repo, _item, _sha = hosted(origin, proj)
    row, _ = repo_offers.open_offer(**offer_fields(repo_id=repo["id"]))
    folder = repo_offers.offer_dir(row["id"])
    artifact_store._private_dir(folder)
    repo_offers.drop_if_closed(row["id"])
    assert folder.exists()  # still open: its pull owns it
    repo_store.delete(repo["id"])  # the cascade closes the offer under the pull
    repo_offers.drop_if_closed(row["id"])
    assert not folder.exists()


@pytest.mark.anyio
async def test_an_offer_to_a_host_that_stays_away_stops_showing_as_sending(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "other.pdf", b"%PDF-1.4 other")
        row = await prepared(p, repo["id"], made["id"])
        monkeypatch.setattr(p.b, "channel_for", lambda _peer: None)
        await repo_outbox.refresh(p.b, p.a.peer_id)
        assert p.b.store.get_outbox(p.a.peer_id, row["client_key"])["state"] == "sending"
        con = sqlite3.connect(p.b.store.db_path)
        try:
            with con:
                con.execute(
                    "UPDATE repo_outbox SET created_at=? WHERE client_key=?",
                    (time.time() - repo_outbox.ANSWER_FOR_S - 1, row["client_key"]),
                )
        finally:
            con.close()
        await repo_outbox.refresh(p.b, p.a.peer_id)
        out = p.b.store.get_outbox(p.a.peer_id, row["client_key"])
        assert out["state"] == "unknown" and out["reason"] == "host_silent"


@pytest.mark.anyio
async def test_the_owner_republishes_into_the_same_item_after_a_peer_revised_it(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
):
    """A contributed revision keeps the item's own artifact: the owner publishing that artifact
    into the repository again revises the SAME item (r3), never starts a second one."""
    async with paired(tmp_path, monkeypatch) as p:
        repo, item, _grant = await contributing(p, origin, proj)
        aid = item_row(repo["id"], item["id"])["source_artifact"]
        assert aid
        made = publish(origin, proj, "peer.pdf", b"%PDF-1.4 from the peer")
        offer = await repo_outbox.offer_artifact(
            p.b, p.a.peer_id, repo["id"], made["id"], item_id=item["id"]
        )
        host, _out = await settled(p, repo["id"], offer["client_key"])
        assert host["state"] == "stored" and host["result_item"] == item["id"]
        assert item_row(repo["id"], item["id"])["source_artifact"] == aid
        publish(
            origin, proj, "report.pdf", b"%PDF-1.4 hello v3", artifact_id=aid, repository=repo["id"]
        )
        assert item_count(repo["id"]) == 1
        assert item_row(repo["id"], item["id"])["revision"] == 3


@pytest.mark.anyio
async def test_an_offer_made_while_the_host_was_away_goes_out_from_the_round(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    calls,
):
    """The operator offers while there is no channel: nothing is sent and the offer stays
    ``sending``. Once the host is back, the round (`refresh`, what the background loop and the
    page's read run) finds the host has no record of it and sends it with the same key."""
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "other.pdf", b"%PDF-1.4 other")
        real = p.b.channel_for
        monkeypatch.setattr(p.b, "channel_for", lambda _peer: None)
        offer = await repo_outbox.offer_artifact(p.b, p.a.peer_id, repo["id"], made["id"])
        assert offer["state"] == "sending"
        await repo_outbox.refresh(p.b, p.a.peer_id)
        assert [v for v, _a in calls if v == "repo.offer"] == []
        monkeypatch.setattr(p.b, "channel_for", real)
        await repo_outbox.refresh(p.b, p.a.peer_id)
        sent = [a for v, a in calls if v == "repo.offer"]
        assert [a["client_key"] for a in sent] == [offer["client_key"]]
        host, out = await settled(p, repo["id"], offer["client_key"])
        assert host["state"] == "stored" and out["state"] == "stored"
        assert item_count(repo["id"]) == 2
        # stored: the round asks no more and sends nothing again
        await repo_outbox.refresh(p.b, p.a.peer_id)
        assert len([v for v, _a in calls if v == "repo.offer"]) == 1


@pytest.mark.anyio
async def test_an_unsent_offer_past_the_replay_window_reads_unreachable(
    tmp_path,
    monkeypatch,
    origin,  # noqa: F811
    proj,  # noqa: F811
    calls,
):
    async with paired(tmp_path, monkeypatch) as p:
        repo, _item, _grant = await contributing(p, origin, proj)
        made = publish(origin, proj, "other.pdf", b"%PDF-1.4 other")
        row = await prepared(p, repo["id"], made["id"])
        con = sqlite3.connect(p.b.store.db_path)
        try:
            with con:
                con.execute(
                    "UPDATE repo_outbox SET created_at=? WHERE client_key=?",
                    (time.time() - repo_outbox.REPLAY_FOR_S - 1, row["client_key"]),
                )
        finally:
            con.close()
        await repo_outbox.refresh(p.b, p.a.peer_id)
        out = p.b.store.get_outbox(p.a.peer_id, row["client_key"])
        assert out["state"] == "refused" and out["reason"] == "unreachable"
        assert [v for v, _a in calls if v == "repo.offer"] == []
        assert repo_offers.by_key(p.b.peer_id, repo["id"], row["client_key"]) is None
