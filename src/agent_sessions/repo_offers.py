"""Contributions from a paired instance to a repository hosted here, the HOST's rows (#2347 P3).

A **contribute** grant lets a peer OFFER a new item, or a new revision of an item, to one
repository. The offer is a row in ``artifacts.db`` (``repo_offers``), beside the repositories, so
that opening it is ONE transaction with the capacity it needs:

* **Reserved before any byte moves.** :func:`open_offer` checks the declared size and file count
  against the revision caps, then reserves the declared bytes against the repository's quota,
  the host-wide staging cap (:data:`STAGING_MAX`), at most :data:`OFFERS_PER_PEER` open offers
  per peer, and `TOTAL_BYTES_MAX`: every one of those counts every open reservation
  (`artifact_store._reserved`), so two offers cannot both pass a limit only one of them fits.
  Once the manifest is pulled the reservation shrinks to the bytes this repository does not
  already hold (:func:`set_manifest`).
* **Idempotent by ``(peer, repository, client_key)``,** bound to a digest of the payload: the same
  key with the same payload is the same offer (or its result); with another payload it is
  ``conflict``.
* **States** ``pulling`` → ``judging`` → ``stored`` | ``refused`` (with a reason). Only an open
  offer (``pulling``, ``judging``) holds a reservation and staged bytes; closing it releases both
  in the same step. An offer expires :data:`OFFER_TTL_S` after it opened. A process that starts
  refuses every open offer another process left (``interrupted``, :func:`recover`).
* **Staged bytes** live in ``<content>/offers/<offer id>/<sha256>``, private, never under
  ``blobs/``: they become blobs only inside :func:`commit`'s transaction (`artifact_store._place`),
  as a publish's do.
* **The commit** (:func:`commit`) is ONE transaction: the offer must still be ``judging`` and
  unexpired, the caller's ``recheck`` (the grant, read under its fence) must pass, and then the
  item revision is added with the publish path's own `repo_store.add_in_tx` (kind rule, pruning,
  the quota measured inside the commit) and the blobs are placed.

Nothing here talks to a peer: `federation/repo_contrib.py` runs the pulls and the judge.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import secrets
import shutil
import time
from collections.abc import Callable
from pathlib import Path

from . import artifact_store, mission_shelf, repo_store
from .artifact_store import OFFER_OPEN

#: An offer still open this long after it opened is refused (``expired``).
OFFER_TTL_S = 3600.0
#: Host-wide: bytes all open offers may reserve (and stage) together.
STAGING_MAX = 2**30
#: Open offers one peer may have at once.
OFFERS_PER_PEER = 2
#: A closed offer's row is kept this long, so a retry after a lost answer still finds its result.
CLOSED_KEEP_S = 7 * 86400.0
#: ...and at most this many closed rows per peer (the newest), so a peer cannot grow the store.
CLOSED_PER_PEER = 200
OFFERS_DIR = "offers"


class OfferRefused(Exception):
    """An offer is refused (or a step on it cannot run); ``code`` is what the peer hears."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def offer_dir(offer_id: str) -> Path:
    return artifact_store.content_dir() / OFFERS_DIR / offer_id


def new_offer_id() -> str:
    return secrets.token_urlsafe(16)


def payload_digest(fields: dict) -> str:
    """The digest an idempotency key is bound to."""
    doc = json.dumps(fields, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(doc.encode()).hexdigest()


def _drop_dir(offer_id: str) -> None:
    with contextlib.suppress(OSError):
        shutil.rmtree(offer_dir(offer_id))


def _row(con, offer_id: str) -> dict | None:
    row = con.execute("SELECT * FROM repo_offers WHERE id=?", (offer_id,)).fetchone()
    return None if row is None else dict(row)


def get(offer_id: str) -> dict | None:
    if artifact_store._absent():
        return None
    with artifact_store._con() as con:
        return _row(con, offer_id)


def by_key(peer_id: str, repo_id: str, client_key: str) -> dict | None:
    if artifact_store._absent():
        return None
    with artifact_store._con() as con:
        row = con.execute(
            "SELECT * FROM repo_offers WHERE peer_id=? AND repo_id=? AND client_key=?",
            (peer_id, repo_id, client_key),
        ).fetchone()
    return None if row is None else dict(row)


def open_offer(
    *,
    peer_id: str,
    repo_id: str,
    grant_id: str,
    grant_revision: int,
    client_key: str,
    item_id: str | None,
    title: str,
    why: str,
    kind: str,
    files: int,
    size: int,
    manifest_sha256: str,
    boot: str,
    now: float | None = None,
) -> tuple[dict, bool]:
    """Open (or find again) one offer: ``(row, created)``. Raises :class:`OfferRefused` with
    ``conflict``, ``unknown_repository``, ``unknown_item``, ``kind_mismatch``, ``empty``,
    ``too_many_files``, ``too_large``, ``offers_busy``, ``staging_full``, ``quota`` or
    ``store_full``; then nothing was stored."""
    now = time.time() if now is None else now
    payload = payload_digest(
        {
            "item_id": item_id,
            "title": title,
            "why": why,
            "kind": kind,
            "files": files,
            "bytes": size,
            "manifest_sha256": manifest_sha256,
        }
    )
    with artifact_store._tx() as con:
        con.execute(
            "DELETE FROM repo_offers WHERE state NOT IN (?, ?) AND updated_at < ?",
            (*OFFER_OPEN, now - CLOSED_KEEP_S),
        )
        con.execute(
            "DELETE FROM repo_offers WHERE peer_id=? AND state NOT IN (?, ?) AND id NOT IN"
            " (SELECT id FROM repo_offers WHERE peer_id=? AND state NOT IN (?, ?)"
            " ORDER BY updated_at DESC LIMIT ?)",
            (peer_id, *OFFER_OPEN, peer_id, *OFFER_OPEN, CLOSED_PER_PEER),
        )
        existing = con.execute(
            "SELECT * FROM repo_offers WHERE peer_id=? AND repo_id=? AND client_key=?",
            (peer_id, repo_id, client_key),
        ).fetchone()
        if existing is not None:
            if existing["payload"] != payload:
                raise OfferRefused("conflict")
            return dict(existing), False
        repo = con.execute("SELECT * FROM repositories WHERE id=?", (repo_id,)).fetchone()
        if repo is None:
            raise OfferRefused("unknown_repository")
        if item_id is not None:
            item = con.execute(
                "SELECT kind FROM repo_items WHERE id=? AND repo_id=?", (item_id, repo_id)
            ).fetchone()
            if item is None:
                raise OfferRefused("unknown_item")
            if item["kind"] != kind:
                raise OfferRefused("kind_mismatch")
            if repo_store.item_full(con, item_id):
                raise OfferRefused("item_full")
        if files < 1:
            raise OfferRefused("empty")
        if files > artifact_store.REVISION_FILES_MAX:
            raise OfferRefused("too_many_files")
        if kind == "file" and files != 1:
            raise OfferRefused("kind_mismatch")
        if size > artifact_store.REVISION_BYTES_MAX:
            raise OfferRefused("too_large")
        open_here = con.execute(
            "SELECT count(*) FROM repo_offers WHERE peer_id=? AND state IN (?, ?)",
            (peer_id, *OFFER_OPEN),
        ).fetchone()[0]
        if open_here >= OFFERS_PER_PEER:
            raise OfferRefused("offers_busy")
        reserved_all = artifact_store._reserved(con)
        if reserved_all + size > STAGING_MAX:
            raise OfferRefused("staging_full")
        used = repo_store._repo_bytes(con, repo_id) + artifact_store._reserved(con, repo_id)
        if used + size > repo["quota_bytes"]:
            raise OfferRefused("quota")
        if artifact_store._stored_bytes(con) + reserved_all + size > (
            artifact_store.TOTAL_BYTES_MAX
        ):
            raise OfferRefused("store_full")
        offer_id = new_offer_id()
        con.execute(
            "INSERT INTO repo_offers (id, repo_id, peer_id, client_key, payload, grant_id,"
            " grant_revision, item_id, title, why, kind, files, bytes, manifest_sha256, state,"
            " reserved, opened_by, created_at, updated_at, expires_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pulling',?,?,?,?,?)",
            (
                offer_id,
                repo_id,
                peer_id,
                client_key,
                payload,
                grant_id,
                grant_revision,
                item_id,
                mission_shelf.clean_line(title, artifact_store.TITLE_MAX) or "Untitled",
                mission_shelf.clean_line(why, artifact_store.WHY_MAX),
                kind,
                files,
                size,
                manifest_sha256,
                size,
                boot,
                now,
                now,
                now + OFFER_TTL_S,
            ),
        )
        return _row(con, offer_id), True


def present(repo_id: str) -> dict[str, int]:
    """The blobs this repository's revisions already name (`repo_store.repo_blobs`)."""
    with artifact_store._con() as con:
        return repo_store.repo_blobs(con, repo_id)


def set_manifest(offer_id: str, manifest: dict, entry: str | None, reserve: int) -> bool:
    """Record the validated manifest and shrink the reservation to what will be pulled. False
    when the offer is no longer being pulled (closed meanwhile)."""
    with artifact_store._tx() as con:
        return (
            con.execute(
                "UPDATE repo_offers SET manifest=?, entry=?, reserved=MIN(reserved, ?),"
                " updated_at=? WHERE id=? AND state='pulling'",
                (json.dumps(manifest, sort_keys=True), entry, reserve, time.time(), offer_id),
            ).rowcount
            > 0
        )


def to_judging(offer_id: str, now: float | None = None) -> bool:
    now = time.time() if now is None else now
    with artifact_store._tx() as con:
        return (
            con.execute(
                "UPDATE repo_offers SET state='judging', updated_at=?"
                " WHERE id=? AND state='pulling' AND expires_at > ?",
                (now, offer_id, now),
            ).rowcount
            > 0
        )


def is_open(offer_id: str, now: float | None = None) -> bool:
    now = time.time() if now is None else now
    row = get(offer_id)
    return row is not None and row["state"] in OFFER_OPEN and row["expires_at"] > now


def refuse(offer_id: str, reason: str) -> bool:
    """Close one OPEN offer as refused: its reservation and staged bytes go. False when it was
    already closed (a stored offer stays stored)."""
    with artifact_store._tx() as con:
        changed = (
            con.execute(
                "UPDATE repo_offers SET state='refused', reason=?, reserved=0, manifest=NULL,"
                " updated_at=?"
                " WHERE id=? AND state IN (?, ?)",
                (reason, time.time(), offer_id, *OFFER_OPEN),
            ).rowcount
            > 0
        )
    _drop_dir(offer_id)
    return changed


def drop_if_closed(offer_id: str) -> None:
    """Remove an offer's staging folder unless the offer is open (a pull that stopped because it
    was closed meanwhile: by the sweep, or by its repository's delete)."""
    if not is_open(offer_id):
        _drop_dir(offer_id)


def expire(now: float | None = None) -> list[str]:
    """Refuse every open offer past its expiry (``expired``). Returns their ids."""
    if artifact_store._absent():
        return []
    now = time.time() if now is None else now
    with artifact_store._con() as con:
        due = [
            r["id"]
            for r in con.execute(
                "SELECT id FROM repo_offers WHERE state IN (?, ?) AND expires_at <= ?",
                (*OFFER_OPEN, now),
            )
        ]
    return [oid for oid in due if refuse(oid, "expired")]


def recover(boot: str) -> list[str]:
    """At start-up: every open offer another process opened is ``refused: interrupted`` (its pull
    died with that process), and every staging folder no open offer owns is removed."""
    if artifact_store._absent():
        return []
    with artifact_store._con() as con:
        stale = [
            r["id"]
            for r in con.execute(
                "SELECT id FROM repo_offers WHERE state IN (?, ?) AND opened_by != ?",
                (*OFFER_OPEN, boot),
            )
        ]
    done = [oid for oid in stale if refuse(oid, "interrupted")]
    top = artifact_store.content_dir() / OFFERS_DIR
    if top.is_dir():
        for entry in top.iterdir():
            if not is_open(entry.name):
                _drop_dir(entry.name)
    return done


def commit(offer_id: str, staged: dict[str, Path], recheck: Callable[[], str | None]) -> dict:
    """Store an offer that was pulled and judged, in ONE transaction: the offer is still
    ``judging`` and unexpired, ``recheck()`` (the caller reads the grant under its fence; it may
    not await anything) answers ``None``, the item revision is added (`repo_store.add_in_tx`) and
    the blobs placed. Returns ``{"item_id", "rev"}``. Raises :class:`OfferRefused` (or
    `ArtifactRefused` from the add: ``quota``, ``kind_mismatch``, ``unknown_item``…); then
    nothing was stored and the offer is still open for the caller to refuse."""
    now = time.time()
    pruned = False
    with artifact_store._tx() as con:
        row = _row(con, offer_id)
        if row is None or row["state"] != "judging":
            raise OfferRefused("interrupted")
        if row["expires_at"] <= now:
            raise OfferRefused("expired")
        reason = recheck()
        if reason is not None:
            raise OfferRefused(reason)
        manifest = json.loads(row["manifest"])
        if set(staged) - {m["sha256"] for m in manifest.values()}:
            raise OfferRefused("unavailable")
        # The reservation ends with the commit: what it reserved is now held.
        con.execute(
            "UPDATE repo_offers SET state='stored', reserved=0, updated_at=? WHERE id=?",
            (now, offer_id),
        )
        held = artifact_store._held(con)
        if any(m["sha256"] in held and held[m["sha256"]] != m["size"] for m in manifest.values()):
            # Measured again inside the commit: a blob that is not pulled keeps the size the
            # store knows it by, so a manifest naming another size never lowers the counts.
            raise OfferRefused("manifest_mismatch")
        fresh = {m["sha256"]: m["size"] for m in manifest.values() if m["sha256"] not in held}
        if sum(held.values()) + sum(fresh.values()) + artifact_store._reserved(con) > (
            artifact_store.TOTAL_BYTES_MAX
        ):
            raise OfferRefused("store_full")
        missing = [s for s in fresh if s not in staged]
        if missing:
            # A blob counted as present when the manifest was read was removed since (its item
            # was removed): it was never pulled, so this revision cannot be stored.
            raise OfferRefused("unavailable")
        added = repo_store.add_in_tx(
            con,
            row["repo_id"],
            source=(None, None),
            title=row["title"],
            why=row["why"],
            kind=row["kind"],
            manifest=manifest,
            entry=row["entry"],
            added_by=f"{repo_store.PEER_PREFIX}{row['peer_id']}",
            now=now,
            item_id=row["item_id"],
            new_item=row["item_id"] is None,
            contributed=True,
        )
        placed = added["placed"]
        pruned = added["pruned"]
        con.execute(
            "UPDATE repo_offers SET result_item=?, result_rev=? WHERE id=?",
            (placed["item_id"], placed["revision"], offer_id),
        )
        artifact_store._place({s: p for s, p in staged.items() if s in fresh})
    _drop_dir(offer_id)
    if pruned:
        artifact_store._collect_garbage()
    return {"item_id": placed["item_id"], "rev": placed["revision"]}
