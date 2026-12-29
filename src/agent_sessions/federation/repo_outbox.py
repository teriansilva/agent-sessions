"""Contributions to a PEER's repository, the CONTRIBUTOR's side (#2347 P3).

The operator offers one of this instance's own artifact revisions to a repository a paired
instance gives it ``contribute`` access to (:func:`offer_artifact`). The offer is a row in
``federation.db`` (``repo_outbox``) with a fresh random ``client_key``; ``repo.offer`` sends only
the payload's digest (`repo_contrib.py`), and the HOST then pulls the manifest and the blobs from
here:

* ``offer.manifest`` and ``offer.blob`` are answered ONLY for an offer this instance made to the
  calling peer (looked up by ``(peer, client_key)``: the key went to that host alone), while it is
  open, and ``offer.blob`` only for a blob that offer's manifest names. Every other request is
  ``no_offer``, the one refusal. The host's ``offer_id`` must match the one it answered (it is
  recorded on the first call when the answer to ``repo.offer`` has not arrived yet).
* ``offer.blob`` answers ride the same bulk sub-budget as ``repo.blob`` (`repos.Bulk`).
* A copy from another instance's repository is never offered (``imported``): BattleLab does not
  re-share a copy itself.

The state shown to the operator is what the host last reported through ``repo.offer_status``
(read in the round, and when the operator opens the list). An offer still ``sending`` that the
host has no record of (made while the host was away, or never answered) is sent again with the
same key by that round, for `REPLAY_FOR_S`; after that it is ``refused: unreachable``. One the
host had and forgot (it restarted while receiving) is ``refused: interrupted``; one whose state
can no longer be asked because the access ended is ``unknown``.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import math
import secrets
import time
from collections.abc import Mapping

from .. import artifact_store, brand, error_text
from . import channel as ch
from . import identity, repo_contrib, repos, store

log = logging.getLogger(__name__)

NO_OFFER = repo_contrib.NO_OFFER
#: The contributor answers pulls this long after it offered (the host's own expiry is 1 h).
ANSWER_FOR_S = 3600.0 + 300.0
SEND_TRIES = 3
#: A ``sending`` offer the host has no record of (it was made while the host was away, or every
#: try went unanswered) is sent again with the SAME key by the round, until it is this old. That
#: leaves the host most of `ANSWER_FOR_S` to pull it. After that it is ``refused: unreachable``.
REPLAY_FOR_S = 900.0
STATUS_EVERY_S = 5.0

#: What the operator reads for each reason a host gives (or this side records).
WORDS: Mapping[str, str] = error_text.Words(
    "errorsFederation.offer.",
    {
        "no_access": (
            "This {product}'s access to that repository ended or changed before it was stored."
        ),
        "conflict": "That offer was already made with different content.",
        "unknown_item": "That item is no longer in the repository.",
        "kind_mismatch": (
            "A new revision keeps its item's kind: a site stays a site, a file a file."
        ),
        "item_full": (
            "That item already holds its 20 revisions, and an addition never removes one. Add it as"
            " a new item instead."
        ),
        "empty": "There is nothing to add.",
        "too_many_files": "That artifact has more files than one revision may hold.",
        "too_large": "That artifact is larger than one revision may be.",
        "offers_busy": (
            "Two additions are already on their way to that instance. Try again shortly."
        ),
        "staging_full": "The host is receiving too much at once. Try again later.",
        "quota": "That would put the repository over its quota. Nothing was added.",
        "store_full": "The host's artifact store is full.",
        "manifest_mismatch": "The files changed while they were being sent. Nothing was stored.",
        "checksum": "A file did not arrive intact. Nothing was stored; try again.",
        "credential": (
            "The host refused it: a file looks like it holds a secret. Nothing was stored."
        ),
        "hidden": "The host refused it: it holds a hidden file. Nothing was stored.",
        "archive": "The host refused it: it holds an archive. Nothing was stored.",
        "archive_unreadable": (
            "The host refused it: an archive in it cannot be read to check it. Nothing was stored."
        ),
        "archive_too_large": (
            "The host refused it: an archive in it is too large to check. Nothing was stored."
        ),
        "bad_name": "The host refused it: a file name is not allowed. Nothing was stored.",
        "text_too_large": (
            "The host refused it: a text file is too large to check. Nothing was stored."
        ),
        "expired": "The host gave up waiting for the files. Nothing was stored; try again.",
        "interrupted": "The host restarted while receiving it. Nothing was stored; try again.",
        "unreachable": "The connection to the host was lost. Nothing was stored; try again.",
        "host_silent": (
            "The host has been unreachable since this was offered, so whether it was added is not"
            " known. Look in the repository once the host is back."
        ),
        "busy": "The host was busy. Nothing was stored; try again.",
        "withdrawn": "This {product} stopped answering for it. Nothing was stored.",
        "imported": (
            "That artifact is a copy from another instance's repository; {product} does not share"
            " copies onward."
        ),
        "unavailable": "The addition could not be finished. Nothing was stored; try again.",
    },
)


class OfferError(Exception):
    def __init__(self, code: str, status: int = 409) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


def view(row: dict) -> dict:
    """One outgoing offer as the operator API shows it."""
    reason = row["reason"]
    return {
        "client_key": row["client_key"],
        "peer_id": row["peer_id"],
        "repo_id": row["repo_id"],
        "item_id": row["item_id"],
        "artifact_id": row["artifact_id"],
        "artifact_rev": row["artifact_rev"],
        "title": row["title"],
        "kind": row["kind"],
        "files": row["files"],
        "bytes": row["bytes"],
        "state": row["state"],
        "reason": reason,
        "message": brand.named(WORDS.get(reason or "", "")) or None if reason else None,
        "result_item": row["result_item"],
        "result_rev": row["result_rev"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


# ── offering ──────────────────────────────────────────────────────────
def _source(artifact_id: object, revision: object) -> dict:
    if revision is not None and (type(revision) is not int or revision < 1):
        raise OfferError("bad_request", 422)
    if not isinstance(artifact_id, str):
        raise OfferError("unknown_artifact", 404)
    try:
        src = artifact_store.offer_source(artifact_id, revision)
    except artifact_store.ArtifactRefused:
        raise OfferError("unknown_artifact", 404) from None
    if src["imported"]:
        raise OfferError("imported")
    return src


def prepare(fed, peer_id: str, repo_id: str, artifact_id, revision, item_id) -> dict:
    """Validate and record one offer (``sending``). Blocking."""
    if not identity.PEER_ID_RE.fullmatch(peer_id) or not artifact_store.ID_RE.fullmatch(repo_id):
        raise OfferError("not_shared", 404)
    if item_id is not None and (
        not isinstance(item_id, str) or not artifact_store.ID_RE.fullmatch(item_id)
    ):
        raise OfferError("unknown_item", 404)
    mirror = fed.store.get_remote_repo(peer_id, repo_id)
    if mirror is None:
        raise OfferError("not_shared", 404)
    if mirror.level != "contribute" or mirror.expires_at <= time.time():
        raise OfferError("no_access", 403)
    src = _source(artifact_id, revision)
    paths = [
        {"path": rel, "sha256": m["sha256"], "size": m["size"]}
        for rel, m in sorted(src["manifest"].items())
    ]
    now = time.time()
    try:
        return fed.store.add_outbox(
            {
                "client_key": secrets.token_urlsafe(24),
                "peer_id": peer_id,
                "repo_id": repo_id,
                "item_id": item_id,
                "artifact_id": artifact_id,
                "artifact_rev": src["revision"],
                "title": src["title"],
                "why": src["why"],
                "kind": src["kind"],
                "manifest": json.dumps(paths, separators=(",", ":")),
                "manifest_sha256": repo_contrib.manifest_digest(paths),
                "files": len(paths),
                "bytes": sum(p["size"] for p in paths),
                "created_at": now,
            }
        )
    except store.Conflict:
        raise OfferError("not_shared", 404) from None


async def _send(fed, row: dict) -> None:
    """Send ``repo.offer`` for a recorded offer, retrying a lost answer with the SAME key (the
    host's idempotency makes that one offer). Records the host's answer."""
    for _try in range(SEND_TRIES):
        mirror = await asyncio.to_thread(fed.store.get_remote_repo, row["peer_id"], row["repo_id"])
        channel = fed.channel_for(row["peer_id"])
        if mirror is None or channel is None:
            break
        try:
            answer = await channel.call(
                "repo.offer",
                {
                    "repo_id": row["repo_id"],
                    "revision": mirror.revision,
                    "client_key": row["client_key"],
                    "item_id": row["item_id"],
                    "title": row["title"],
                    "why": row["why"],
                    "kind": row["kind"],
                    "files": row["files"],
                    "bytes": row["bytes"],
                    "manifest_sha256": row["manifest_sha256"],
                },
            )
        except ch.CallError as exc:
            if exc.code in (ch.ANSWER_LOST, "timeout", repos.BUSY):
                continue
            if exc.code == repos.NO_GRANT:
                fed.refresh_remote_repos(row["peer_id"])
            reason = exc.code if exc.code in WORDS else "no_access"
            if exc.code not in repo_contrib.OPEN_REFUSALS and exc.code != repos.NO_GRANT:
                reason = "unavailable"
            await asyncio.to_thread(
                fed.store.update_outbox, row["client_key"], state="refused", reason=reason
            )
            return
        await _record(fed, row["client_key"], answer)
        return
    # Unanswered: the round asks the host what became of it (`refresh`).


async def _record(fed, client_key: str, answer: object) -> None:
    if not isinstance(answer, dict):
        return
    state = answer.get("state")
    if state not in ("pulling", "judging", "stored", "refused"):
        return
    fields: dict = {"state": state}
    offer_id = answer.get("offer_id")
    if isinstance(offer_id, str) and len(offer_id) <= 64:
        fields["offer_id"] = offer_id
    if state == "refused":
        reason = answer.get("reason")
        fields["reason"] = reason if isinstance(reason, str) and reason in WORDS else "unavailable"
    if state == "stored":
        item, rev = answer.get("item_id"), answer.get("rev")
        if isinstance(item, str) and artifact_store.ID_RE.fullmatch(item):
            fields["result_item"] = item
        if type(rev) is int and rev >= 1:
            fields["result_rev"] = rev
    await asyncio.to_thread(lambda: fed.store.update_outbox(client_key, **fields))
    if state == "stored":
        row = await asyncio.to_thread(_row_by_key, fed, client_key)
        if row is not None:
            fed.refresh_remote_repos(row["peer_id"])


def _row_by_key(fed, client_key: str) -> dict | None:
    rows = [r for r in fed.store.list_outbox() if r["client_key"] == client_key]
    return rows[0] if rows else None


async def offer_artifact(
    fed, peer_id: str, repo_id: str, artifact_id, revision=None, item_id=None
) -> dict:
    """The operator offers one of this instance's artifacts to a peer's repository. Returns the
    offer as it stands once the host answered (or ``sending`` when it has not)."""
    row = await asyncio.to_thread(prepare, fed, peer_id, repo_id, artifact_id, revision, item_id)
    await _send(fed, row)
    fresh = await asyncio.to_thread(fed.store.get_outbox, peer_id, row["client_key"])
    return view(fresh or row)


# ── answering the host's pulls ────────────────────────────────────────
def manifest_args(args: dict) -> dict:
    repos._only(args, "offer_id", "client_key", "after")
    offer_id, after = args.get("offer_id"), args.get("after")
    if not isinstance(offer_id, str) or not 0 < len(offer_id) <= 64:
        raise ch.BadArgs("offer_id")
    if after is not None and (
        not isinstance(after, str) or not 0 < len(after) <= artifact_store.REL_PATH_MAX
    ):
        raise ch.BadArgs("after")
    return {"offer_id": offer_id, "client_key": repo_contrib._client_key(args), "after": after}


def blob_args(args: dict) -> dict:
    repos._only(args, "offer_id", "client_key", "sha256", "offset")
    offer_id, sha, offset = args.get("offer_id"), args.get("sha256"), args.get("offset", 0)
    if not isinstance(offer_id, str) or not 0 < len(offer_id) <= 64:
        raise ch.BadArgs("offer_id")
    if not isinstance(sha, str) or not repos.SHA_RE.fullmatch(sha):
        raise ch.BadArgs("sha256")
    if type(offset) is not int or not 0 <= offset <= repos.OFFSET_MAX:
        raise ch.BadArgs("offset")
    return {
        "offer_id": offer_id,
        "client_key": repo_contrib._client_key(args),
        "sha256": sha,
        "offset": offset,
    }


def _open_offer(st: store.Store, peer_id: str, args: dict) -> dict | None:
    """The offer this instance made to ``peer_id`` under ``client_key``, while it may still be
    pulled, bound to ``offer_id`` (recorded here on the host's first pull). Else ``None``."""
    row = st.get_outbox(peer_id, args["client_key"])
    if row is None or row["state"] not in st.OUTBOX_OPEN:
        return None
    if time.time() - row["created_at"] > ANSWER_FOR_S:
        return None
    if row["offer_id"] is None:
        st.update_outbox(args["client_key"], offer_id=args["offer_id"])
        row["offer_id"] = args["offer_id"]
    if row["offer_id"] != args["offer_id"]:
        return None
    return row


async def offer_manifest(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    row = await asyncio.to_thread(_open_offer, fed.store, peer_id, args)
    if row is None:
        raise ch.VerbError(NO_OFFER)
    paths = json.loads(row["manifest"])
    after = args["after"]
    out: dict = {"paths": [], "next": None}
    used = repos.wire_size({**out, "next": "x" * artifact_store.REL_PATH_MAX})
    for entry in paths:
        if after is not None and entry["path"] <= after:
            continue
        cost = len(ch.encode_answer(entry)) + 1
        if out["paths"] and used + cost > repos.BUDGET:
            out["next"] = out["paths"][-1]["path"]
            break
        used += cost
        out["paths"].append(entry)
    return out


async def offer_blob(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    row = await asyncio.to_thread(_open_offer, fed.store, peer_id, args)
    if row is None:
        raise ch.VerbError(NO_OFFER)
    sizes = {p["sha256"]: p["size"] for p in json.loads(row["manifest"])}
    size = sizes.get(args["sha256"])
    offset = args["offset"]
    if size is None or (offset >= size and not (size == 0 and offset == 0)):
        raise ch.VerbError(NO_OFFER)
    length = min(repos.BLOB_CHUNK, size - offset)
    if not fed.bulk.admit(peer_id, 4 * math.ceil(length / 3) + 128):
        raise ch.VerbError(repos.BUSY)
    try:
        try:
            data = await asyncio.to_thread(
                artifact_store.read_blob_range, args["sha256"], offset, size, repos.BLOB_CHUNK
            )
        except OSError:
            # The artifact (and its blob) was deleted since it was offered.
            raise ch.VerbError(NO_OFFER) from None
        if len(data) != length:
            raise ch.VerbError(repos.UNAVAILABLE)
        return {"data": base64.b64encode(data).decode("ascii"), "offset": offset, "size": size}
    finally:
        fed.bulk.done(peer_id)


# ── status ────────────────────────────────────────────────────────────
async def refresh(fed, peer_id: str | None = None) -> None:
    """Ask each host what became of this instance's open offers (``repo.offer_status``)."""
    rows = await asyncio.to_thread(lambda: fed.store.list_outbox(peer_id=peer_id, open_only=True))
    for row in rows:
        channel = fed.channel_for(row["peer_id"])
        if channel is None:
            if time.time() - row["created_at"] > ANSWER_FOR_S:
                # Past the time this side answers pulls, so the host can no longer be receiving
                # it: what became of it is asked no more.
                await asyncio.to_thread(
                    fed.store.update_outbox,
                    row["client_key"],
                    state="unknown",
                    reason="host_silent",
                )
            continue
        mirror = await asyncio.to_thread(fed.store.get_remote_repo, row["peer_id"], row["repo_id"])
        if mirror is None:
            await asyncio.to_thread(
                fed.store.update_outbox, row["client_key"], state="unknown", reason="no_access"
            )
            continue
        try:
            answer = await channel.call(
                "repo.offer_status",
                {
                    "repo_id": row["repo_id"],
                    "revision": mirror.revision,
                    "client_key": row["client_key"],
                },
                timeout=10,
            )
        except ch.CallError as exc:
            if exc.code == NO_OFFER and row["state"] == "sending":
                # The host never recorded it, so nothing of it was pulled: send it again. The
                # host's idempotency binds the key to this payload, so a send whose answer was
                # only lost stays one offer.
                if time.time() - row["created_at"] <= REPLAY_FOR_S:
                    await _send(fed, row)
                else:
                    await asyncio.to_thread(
                        fed.store.update_outbox,
                        row["client_key"],
                        state="refused",
                        reason="unreachable",
                    )
            elif exc.code == NO_OFFER:
                # The host had it and forgot it: it restarted while receiving.
                await asyncio.to_thread(
                    fed.store.update_outbox,
                    row["client_key"],
                    state="refused",
                    reason="interrupted",
                )
            elif exc.code == repos.NO_GRANT:
                fed.refresh_remote_repos(row["peer_id"])
            continue
        await _record(fed, row["client_key"], answer)


def offers_of(fed, peer_id: str, repo_id: str) -> list[dict]:
    """This instance's offers to one repository, newest first. Blocking."""
    with contextlib.suppress(store.StoreError):
        return [view(r) for r in fed.store.list_outbox(peer_id=peer_id, repo_id=repo_id)]
    return []
