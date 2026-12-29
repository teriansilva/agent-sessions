"""Contributions to a repository hosted here, the HOST's verbs and pulls (#2347 P3).

A peer with a ``contribute`` grant offers a new item, or a new revision of an item:

1. ``repo.offer`` (answered here) names the payload: ``client_key``, the target item (or none),
   title, why, kind, the declared file count and bytes, and ``manifest_sha256`` (the sha256 of the
   canonical JSON of the sorted ``[{path, sha256, size}]`` list). The manifest itself is NOT in the
   request: a request's arguments are capped at ``ch.OPEN_INFO_MAX`` (16 KiB), and a manifest may
   name 2000 files. The host checks the grant, the declared caps, the quota, the staging cap and
   the per-peer limit, and RESERVES (`repo_offers.open_offer`) before any byte moves. Same
   ``client_key``, same payload: the same offer; another payload: ``conflict``.
2. The host then PULLS, from the contributor, which answers only for an offer it made to this
   host (`repo_outbox.py`): every page of the manifest (``offer.manifest``), checked against the
   digest and the declared totals and re-validated by the publish rules
   (`artifact_store.import_manifest`) BEFORE any blob is asked for; then every blob this
   repository does not already name (``offer.blob``, range by range, sha256 and size checked). A
   blob counts as present ONLY when a revision of this same repository names it
   (`repo_store.repo_blobs`): whatever the rest of the store holds is asked for, so the answer is
   no oracle over private artifacts.
3. **The judge**: every path passed `_judge_name` with the manifest; every pulled blob passes the
   publish secret scan (`artifact_store._judge_staged`). The repository's own blobs were judged
   when they entered it, but every inspected archive the manifest names passes
   `artifact_store.judge_archives` by its name here, held blobs included (#2956).
4. **The commit, under the grant's fence** (§3a): `fence.hold` on the repository grant, which every
   write that ends or changes a repository grant also holds (`store.py`); under it the grant is
   re-read (live, unexpired, ``contribute``, the revision the offer was opened under, the peer
   trusted) and the item revision committed in ONE transaction (`repo_offers.commit`), nothing
   awaited between. A revoke, a downgrade, a renewal or an expiry that lands first stores nothing.

Any failure refuses the offer with a reason (``repo.offer_status`` reports it), and the
reservation and staged bytes go with it. ``repo.offer_status`` needs only ``read``: it tells a
peer what became of its own offer.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import logging
import os
import re
import time

from .. import artifact_store, repo_offers
from . import channel as ch
from . import fence, repos, store

log = logging.getLogger(__name__)

NO_OFFER = "no_offer"
CLIENT_KEY_RE = re.compile(r"\A[A-Za-z0-9_-]{16,64}\Z")
#: How long a pull waits out ``busy`` and lost answers without progress before it gives up.
BUSY_WAIT_MAX_S = 120.0
MANIFEST_PAGES_MAX = artifact_store.REVISION_FILES_MAX + 1
#: Codes `repo_offers.open_offer` refuses with: the contributor hears them as they are.
OPEN_REFUSALS = (
    "conflict",
    "unknown_item",
    "kind_mismatch",
    "item_full",
    "empty",
    "too_many_files",
    "too_large",
    "offers_busy",
    "staging_full",
    "quota",
    "store_full",
)


class Refuse(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class Closed(Exception):
    """The offer was closed meanwhile (expired, refused by the sweep): stop quietly."""


def canonical(paths: list[dict]) -> bytes:
    """The bytes ``manifest_sha256`` is the digest of: the sorted ``[{path, sha256, size}]``."""
    rows = sorted(
        ({"path": p["path"], "sha256": p["sha256"], "size": p["size"]} for p in paths),
        key=lambda p: p["path"],
    )
    return json.dumps(rows, separators=(",", ":"), sort_keys=True, ensure_ascii=True).encode()


def manifest_digest(paths: list[dict]) -> str:
    return hashlib.sha256(canonical(paths)).hexdigest()


# ── validators ────────────────────────────────────────────────────────
def _client_key(args: dict) -> str:
    key = args.get("client_key")
    if not isinstance(key, str) or not CLIENT_KEY_RE.fullmatch(key):
        raise ch.BadArgs("client_key")
    return key


def offer_args(args: dict) -> dict:
    repos._only(
        args,
        "repo_id",
        "revision",
        "client_key",
        "item_id",
        "title",
        "why",
        "kind",
        "files",
        "bytes",
        "manifest_sha256",
    )
    item_id = args.get("item_id")
    if item_id is not None and (
        not isinstance(item_id, str) or not artifact_store.ID_RE.fullmatch(item_id)
    ):
        raise ch.BadArgs("item_id")
    title, why = args.get("title"), args.get("why", "")
    if not isinstance(title, str) or len(title) > 4 * artifact_store.TITLE_MAX:
        raise ch.BadArgs("title")
    if not isinstance(why, str) or len(why) > 4 * artifact_store.WHY_MAX:
        raise ch.BadArgs("why")
    if args.get("kind") not in artifact_store.KINDS:
        raise ch.BadArgs("kind")
    files, size = args.get("files"), args.get("bytes")
    if type(files) is not int or not 0 <= files <= 2**31:
        raise ch.BadArgs("files")
    if type(size) is not int or not 0 <= size <= 2**53:
        raise ch.BadArgs("bytes")
    digest = args.get("manifest_sha256")
    if not isinstance(digest, str) or not repos.SHA_RE.fullmatch(digest):
        raise ch.BadArgs("manifest_sha256")
    return {
        **repos._ref(args),
        "client_key": _client_key(args),
        "item_id": item_id,
        "title": title,
        "why": why,
        "kind": args["kind"],
        "files": files,
        "bytes": size,
        "manifest_sha256": digest,
    }


def status_args(args: dict) -> dict:
    repos._only(args, "repo_id", "revision", "client_key")
    return {**repos._ref(args), "client_key": _client_key(args)}


def public(row: dict) -> dict:
    """An offer as its contributor may see it."""
    return {
        "offer_id": row["id"],
        "state": row["state"],
        "reason": row["reason"],
        "item_id": row["result_item"],
        "rev": row["result_rev"],
    }


# ── host verbs ────────────────────────────────────────────────────────
async def repo_offer(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    grant = await repos._authorize(fed, peer_id, args, need="contribute")
    try:
        row, created = await asyncio.to_thread(
            lambda: repo_offers.open_offer(
                peer_id=peer_id,
                repo_id=args["repo_id"],
                grant_id=grant.grant_id,
                grant_revision=grant.revision,
                client_key=args["client_key"],
                item_id=args["item_id"],
                title=args["title"],
                why=args["why"],
                kind=args["kind"],
                files=args["files"],
                size=args["bytes"],
                manifest_sha256=args["manifest_sha256"],
                boot=fed.boot,
            )
        )
    except repo_offers.OfferRefused as exc:
        if exc.code in OPEN_REFUSALS:
            raise ch.VerbError(exc.code) from None
        raise ch.VerbError(repos.NO_GRANT) from None  # an unknown repository: as no grant
    except artifact_store.ArtifactsUnavailable:
        raise ch.VerbError(repos.UNAVAILABLE) from None
    try:
        # The second check, the last await: a grant that ended meanwhile opens nothing.
        await repos._authorize(fed, peer_id, args, need="contribute")
    except ch.VerbError:
        if created:
            await asyncio.to_thread(repo_offers.refuse, row["id"], "no_access")
        raise
    if row["state"] == "pulling" and row["opened_by"] == fed.boot:
        # Also for an offer found again: a channel that closed while it was being opened cancels
        # this handler after the row was committed and before its pull started, and only the
        # contributor's retry with the same key comes back to it.
        start_pull(fed, row["id"])
    return public(row)


def start_pull(fed, offer_id: str) -> None:
    """Start pulling one offer unless this process already is."""
    pulls = getattr(fed, "repo_pulls", None)
    if pulls is None:
        pulls = fed.repo_pulls = set()
    if offer_id in pulls:
        return
    pulls.add(offer_id)
    fed.own(_pull_once(fed, offer_id))


async def _pull_once(fed, offer_id: str) -> None:
    try:
        await pull(fed, offer_id)
    finally:
        fed.repo_pulls.discard(offer_id)


async def repo_offer_status(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    await repos._authorize(fed, peer_id, args, need="read")
    try:
        row = await asyncio.to_thread(
            repo_offers.by_key, peer_id, args["repo_id"], args["client_key"]
        )
    except artifact_store.ArtifactsUnavailable:
        raise ch.VerbError(repos.UNAVAILABLE) from None
    if row is None:
        raise ch.VerbError(NO_OFFER)
    await repos._authorize(fed, peer_id, args, need="read")
    return public(row)


# ── the pull ──────────────────────────────────────────────────────────
async def pull(fed, offer_id: str) -> None:
    """Pull, judge and commit one offer. Never raises: a failure refuses the offer."""
    try:
        await _pull(fed, offer_id)
    except Closed:
        # Closed meanwhile (expired, or its repository deleted): what this pull staged goes, so
        # no folder outlives its offer until the next start.
        await asyncio.to_thread(repo_offers.drop_if_closed, offer_id)
        return
    except Refuse as exc:
        await asyncio.to_thread(repo_offers.refuse, offer_id, exc.code)
    except asyncio.CancelledError:
        # The process is stopping: the next start refuses it (`interrupted`).
        raise
    except Exception:
        log.exception("federation: a contribution failed")
        await asyncio.to_thread(repo_offers.refuse, offer_id, "unavailable")


async def _call(fed, offer: dict, verb: str, args: dict) -> dict:
    waited, delay = 0.0, 0.25
    while True:
        await _still_open(fed, offer)
        channel = fed.channel_for(offer["peer_id"])
        if channel is None:
            raise Refuse("unreachable")
        try:
            answer = await channel.call(
                verb, {"offer_id": offer["id"], "client_key": offer["client_key"], **args}
            )
        except ch.CallError as exc:
            if exc.code in (repos.BUSY, ch.ANSWER_LOST, "timeout"):
                if waited >= BUSY_WAIT_MAX_S:
                    raise Refuse("unreachable") from None
                await asyncio.sleep(delay)
                waited += delay
                delay = min(delay * 2, 5.0)
                continue
            if exc.code == "closed":
                raise Refuse("unreachable") from None
            raise Refuse("withdrawn" if exc.code == NO_OFFER else "unavailable") from None
        if not isinstance(answer, dict):
            raise Refuse("bad_answer")
        return answer


async def _still_open(fed, offer: dict) -> None:
    """The offer is still open, and its grant still lets the peer contribute at the revision the
    offer was opened under. Asked before every call to the contributor."""
    if not await asyncio.to_thread(repo_offers.is_open, offer["id"]):
        raise Closed()
    grant = await asyncio.to_thread(
        repos.authorize,
        fed.store,
        offer["repo_id"],
        offer["peer_id"],
        offer["grant_revision"],
        need="contribute",
    )
    if grant is None or grant.grant_id != offer["grant_id"]:
        raise Refuse("no_access")


async def _manifest(fed, offer: dict) -> list[dict]:
    paths: list[dict] = []
    after: str | None = None
    for _page in range(MANIFEST_PAGES_MAX):
        page = await _call(fed, offer, "offer.manifest", {} if after is None else {"after": after})
        entries = page.get("paths")
        if not isinstance(entries, list):
            raise Refuse("bad_answer")
        for entry in entries:
            if not isinstance(entry, dict) or set(entry) != {"path", "sha256", "size"}:
                raise Refuse("bad_answer")
            if not isinstance(entry["path"], str) or (
                paths and not entry["path"] > paths[-1]["path"]
            ):
                raise Refuse("bad_answer")  # pages in path order, never repeating
            paths.append(entry)
            if len(paths) > offer["files"]:
                raise Refuse("manifest_mismatch")
        nxt = page.get("next")
        if nxt is None:
            return paths
        if not entries or nxt != entries[-1]["path"]:
            raise Refuse("bad_answer")
        after = nxt
    raise Refuse("bad_answer")


async def _fetch(fed, offer: dict, sha: str, size: int) -> os.PathLike:
    folder = repo_offers.offer_dir(offer["id"])
    await asyncio.to_thread(artifact_store._private_dir, folder)
    path = folder / sha
    fd = await asyncio.to_thread(
        os.open, path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600
    )
    digest = hashlib.sha256()
    offset = 0
    try:
        while offset < size or (size == 0 and offset == 0):
            answer = await _call(fed, offer, "offer.blob", {"sha256": sha, "offset": offset})
            if (
                answer.get("offset") != offset
                or answer.get("size") != size
                or not isinstance(answer.get("data"), str)
            ):
                raise Refuse("checksum")
            try:
                chunk = base64.b64decode(answer["data"], validate=True)
            except (binascii.Error, ValueError):
                raise Refuse("checksum") from None
            # Exactly the chunk asked for: a contributor sending a byte at a time would hold its
            # reservation (and the host's staging room) for the whole hour.
            if len(chunk) != min(repos.BLOB_CHUNK, size - offset):
                raise Refuse("checksum")
            digest.update(chunk)
            await asyncio.to_thread(_write_all, fd, chunk)
            offset += len(chunk)
            if size == 0:
                break
        await asyncio.to_thread(os.fsync, fd)
    finally:
        os.close(fd)
    if offset != size or digest.hexdigest() != sha:
        raise Refuse("checksum")
    return path


def _write_all(fd: int, data: bytes) -> None:
    """Every byte of ``data``, or `OSError`: a short write is written on, never taken whole."""
    view = memoryview(data)
    while view:
        done = os.write(fd, view)
        if done <= 0:
            raise OSError("short write")
        view = view[done:]


def _grant_reason(st: store.Store, offer: dict) -> str | None:
    """The commit's re-read of the grant (under its fence): ``None`` when the peer may still
    contribute under exactly the grant and revision the offer was opened under."""
    grant = st.get_repo_grant(offer["grant_id"])
    if (
        grant is None
        or grant.state != "live"
        or grant.expires_at <= time.time()
        or grant.level != "contribute"
        or grant.revision != offer["grant_revision"]
        or grant.repo_id != offer["repo_id"]
        or grant.peer_id != offer["peer_id"]
    ):
        return "no_access"
    peer = st.get(offer["peer_id"])
    if peer is None or not peer.trusted:
        return "no_access"
    return None


def _commit_blocking(fed, offer: dict, staged: dict) -> dict:
    try:
        with fence.hold(fed.store.directory, [offer["grant_id"]], timeout=fence.DELIVERY_WAIT_S):
            return repo_offers.commit(offer["id"], staged, lambda: _grant_reason(fed.store, offer))
    except fence.FenceBusy:
        raise Refuse("busy") from None
    except repo_offers.OfferRefused as exc:
        raise Refuse(exc.code) from None
    except artifact_store.ArtifactRefused as exc:
        raise Refuse(exc.code) from None


async def _pull(fed, offer_id: str) -> None:
    offer = await asyncio.to_thread(repo_offers.get, offer_id)
    if offer is None:
        raise Closed()
    paths = await _manifest(fed, offer)
    if (
        len(paths) != offer["files"]
        or sum(p["size"] if type(p["size"]) is int else -1 for p in paths) != offer["bytes"]
    ):
        raise Refuse("manifest_mismatch")
    try:
        if manifest_digest(paths) != offer["manifest_sha256"]:
            raise Refuse("manifest_mismatch")
    except (KeyError, TypeError):
        raise Refuse("bad_answer") from None
    # The publish rules, BEFORE any blob byte moves.
    try:
        manifest, entry = artifact_store.import_manifest(offer["kind"], paths)
    except artifact_store.ArtifactRefused as exc:
        raise Refuse(exc.code) from None
    present = await asyncio.to_thread(repo_offers.present, offer["repo_id"])
    if any(m["sha256"] in present and present[m["sha256"]] != m["size"] for m in manifest.values()):
        # A blob the repository holds is not pulled, so the size the contributor names for it is
        # never measured: it must be the size the repository already knows.
        raise Refuse("manifest_mismatch")
    needed = {m["sha256"]: m["size"] for m in manifest.values() if m["sha256"] not in present}
    if not await asyncio.to_thread(
        repo_offers.set_manifest, offer_id, manifest, entry, sum(needed.values())
    ):
        raise Closed()
    staged: dict = {}
    for sha, size in sorted(needed.items()):
        staged[sha] = await _fetch(fed, offer, sha, size)
    if not await asyncio.to_thread(repo_offers.to_judging, offer_id):
        raise Closed()
    # The judge: names passed with the manifest; every pulled blob passes the secret scan.
    named = {}
    for rel, meta in sorted(manifest.items()):
        named.setdefault(meta["sha256"], rel)
    for sha, path in staged.items():
        try:
            await asyncio.to_thread(artifact_store._judge_staged, path, needed[sha], named[sha])
        except artifact_store.ArtifactRefused as exc:
            raise Refuse(exc.code) from None
    # Every inspected archive by name (#2956), the repository's own blobs included: bytes it
    # already holds may have entered under a name that was never judged as an archive.
    try:
        await asyncio.to_thread(artifact_store.judge_archives, manifest, staged)
    except artifact_store.ArtifactRefused as exc:
        raise Refuse(exc.code) from None
    await asyncio.to_thread(_commit_blocking, fed, offer, staged)


def recover(boot: str) -> None:
    """At start-up (the owner process): refuse the offers a previous process left open."""
    try:
        done = repo_offers.recover(boot)
    except (artifact_store.ArtifactsUnavailable, OSError):
        log.warning("federation: open contributions could not be recovered")
        return
    if done:
        log.info("federation: %d interrupted contribution(s) refused", len(done))


def expire() -> None:
    try:
        repo_offers.expire()
    except (artifact_store.ArtifactsUnavailable, OSError):
        log.warning("federation: expired contributions could not be swept")
