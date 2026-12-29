"""Shared artifact repositories over federation, the RECEIVING side (#2347 P2).

**The mirror** (``remote_repos``, ``remote_repo_items`` in ``federation.db``) is a cache for
LISTING what peers give this instance, so the list stays readable while a host is offline,
marked stale with the time it was read. :func:`refresh` reads ``repo.list`` and replaces that
peer's rows in one transaction, only when the whole answer arrived and validated; then it reads
the items of each repository that moved (``repo.items``, every page) and replaces those in one
transaction each. Any failure changes nothing: the previous rows stay.

**Everything a host returns is untrusted.** Every field is validated before it is stored;
titles and descriptions are cleaned to one printable line.

**Open = copy** (:func:`open_item`). The copy reads the item revision's manifest
(``repo.manifest``, every page), re-validates it by the publish rules
(`artifact_store.import_manifest`: no traversal, no hidden, key or archive file, the caps; the
served type and the entry recomputed here, never taken from the host), then downloads EVERY blob
(``repo.blob``, range by range) into private staging, checks each one's size and sha256, and only
then stores a normal private artifact whose provenance names the peer, the repository, the item
and the revision (`artifact_store.import_copy`). A blob that does not match, a range that is not
the one asked for, or any other failure stores nothing and removes what was staged.

Every blob is downloaded even when this instance already holds the same bytes: asking for fewer
would tell the host which files this instance has (the mirror image of the host's offer-oracle
rule). The copy is re-used when the same revision is opened again, and it survives the end of
access. BattleLab refuses to share it publicly (``imported``).

No path, URL or key a host sends is ever used as one here: a repository and an item are named by
ids this module validates, and a copy is written only into the artifact store's own staging.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import hashlib
import logging
import math
import os
import sqlite3
import time
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

from .. import artifact_store, error_text, repo_store
from . import channel as ch
from . import identity, repos, store

log = logging.getLogger(__name__)

REFRESH_TIMEOUT_S = 60.0
REFRESH_EVERY_S = 60.0
REFRESH_MIN_GAP_S = 1.0
#: A page view reads the host again only when the mirror is older than this: the receiver's
#: page polls every 1.5 s while a copy runs, and each poll must not become a `repo.list`.
REFRESH_ON_VIEW_S = 10.0
ENTRIES_MAX = store.REPO_GRANTS_PER_PEER_MAX
ITEMS_MAX = store.REMOTE_REPO_ITEMS_MAX
ITEM_PAGES_MAX = math.ceil(ITEMS_MAX / repos.ITEMS_LIMIT_MAX) + 1
MANIFEST_PAGES_MAX = artifact_store.REVISION_FILES_MAX + 1
#: A copy waits this long for the host's bulk budget before it gives up (``busy``).
BUSY_WAIT_MAX_S = 120.0
#: Copies one peer serves this instance at once; more wait their turn.
COPIES_PER_PEER = 2
#: Under the artifact store's GC grace: a staged blob of a copy is a `tmp/` file the garbage
#: collector removes once it is older than that, so no copy may outlive it.
COPY_TIMEOUT_S = 50 * 60.0
assert COPY_TIMEOUT_S < artifact_store.GC_GRACE_S  # noqa: S101 — a constant relation
#: Finished or failed copies are forgotten (the page's progress record) after this long.
COPY_RECORD_KEEP_S = 3600.0
#: How far past the longest grant a host can make a listed expiry may lie on THIS clock.
EXPIRES_AHEAD_MAX_S = max(repos.MAX_EXPIRY_BY_LEVEL.values()) + 365 * 86400
ADDED_BY = (repo_store.PEER_HOST, repo_store.PEER_YOU, repo_store.PEER_OTHER)
REPO_KEYS = frozenset(
    {
        "repo_id",
        "name",
        "description",
        "items",
        "bytes",
        "quota_bytes",
        "updated_at",
        "level",
        "expires_at",
        "revision",
    }
)
ITEM_KEYS = frozenset(
    {"item_id", "title", "why", "kind", "revision", "files", "bytes", "added_by", "updated_at"}
)
#: An entry may carry keys from a newer build; this bounds how many.
KEYS_MAX = 24


#: What a failed copy says, by its code (the receiver's UI shows these words).
COPY_WORDS: Mapping[str, str] = error_text.Words(
    "errorsFederation.copy.",
    {
        "checksum": (
            "A file did not match its checksum, so nothing was stored. Try again; if it keeps"
            " failing, ask the host's operator to check the item."
        ),
        "refused": "The item's files did not pass this {product}'s checks, so nothing was stored.",
        "store_full": (
            "This {product}'s artifact store is full. Delete old artifacts and try again."
        ),
        "peer_offline": "The host is not connected right now. Try again when it is back.",
        "no_access": (
            "This {product} no longer has access to that repository, or its access expired."
        ),
        "gone": "That item or revision is no longer in the repository.",
        "busy": "The host is busy. Try again in a minute.",
        "bad_answer": "The host sent something this {product} does not accept. Nothing was stored.",
        "unavailable": "The copy could not be finished. Nothing was stored; try again.",
        "unpaired": (
            "This link is from an instance this {product} is not paired with. Nothing was fetched."
        ),
    },
)


class Invalid(Exception):
    """A host sent something this instance will not store or use. The reason stays local."""


class CopyFailed(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


# ── validation ────────────────────────────────────────────────────────
def _text(raw: object, cap: int, *, empty: bool = True) -> str:
    """One printable line of at most ``cap`` characters after cleaning."""
    if not isinstance(raw, str) or len(raw) > 4 * cap:
        raise Invalid("text")
    text = unicodedata.normalize("NFC", raw)
    text = "".join(" " if c.isspace() else c for c in text)
    text = "".join(c for c in text if unicodedata.category(c)[0] != "C")
    text = " ".join(text.split())
    if len(text) > cap or (not empty and not text):
        raise Invalid("text")
    return text


def _count(value: object, high: int = 2**53) -> int:
    if type(value) is not int or not 0 <= value <= high:
        raise Invalid("count")
    return value


def _time(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise Invalid("time")
    try:
        number = float(value)
    except OverflowError:
        raise Invalid("time") from None
    if not math.isfinite(number) or number < 0:
        raise Invalid("time")
    return number


def _id(value: object) -> str:
    if not isinstance(value, str) or not artifact_store.ID_RE.fullmatch(value):
        raise Invalid("id")
    return value


def _keys(raw: object, required: frozenset) -> dict:
    if not isinstance(raw, dict) or not required <= set(raw) or len(raw) > KEYS_MAX:
        raise Invalid("keys")
    return raw


def clean_repo(raw: object) -> dict:
    """One ``repo.list`` entry as a mirror row, or :class:`Invalid`."""
    doc = _keys(raw, REPO_KEYS)
    name = doc["name"]
    if not isinstance(name, str) or not repo_store.NAME_RE.fullmatch(name):
        raise Invalid("name")
    if doc["level"] not in store.REPO_LEVELS:
        raise Invalid("level")
    revision = doc["revision"]
    if type(revision) is not int or not 1 <= revision <= 2**53:
        raise Invalid("revision")
    expires_at = _time(doc["expires_at"])
    if expires_at > time.time() + EXPIRES_AHEAD_MAX_S:
        raise Invalid("expires_at")
    return {
        "repo_id": _id(doc["repo_id"]),
        "name": name,
        "description": _text(doc["description"], repo_store.DESCRIPTION_MAX),
        "items": _count(doc["items"]),
        "bytes": _count(doc["bytes"]),
        "quota_bytes": _count(doc["quota_bytes"]),
        "updated_at": _time(doc["updated_at"]),
        "level": doc["level"],
        "expires_at": expires_at,
        "revision": revision,
    }


def clean_item(raw: object) -> dict:
    """One ``repo.items`` entry as a mirror row, or :class:`Invalid`."""
    doc = _keys(raw, ITEM_KEYS)
    if doc["kind"] not in artifact_store.KINDS:
        raise Invalid("kind")
    if doc["added_by"] not in ADDED_BY:
        raise Invalid("added_by")
    revision = doc["revision"]
    if type(revision) is not int or not 1 <= revision <= repos.REV_MAX:
        raise Invalid("revision")
    return {
        "item_id": _id(doc["item_id"]),
        "title": _text(doc["title"], artifact_store.TITLE_MAX),
        "why": _text(doc["why"], artifact_store.WHY_MAX),
        "kind": doc["kind"],
        "revision": revision,
        "files": _count(doc["files"], artifact_store.REVISION_FILES_MAX),
        "bytes": _count(doc["bytes"]),
        "added_by": doc["added_by"],
        "updated_at": _time(doc["updated_at"]),
    }


# ── refresh ───────────────────────────────────────────────────────────
async def _collect_items(channel: ch.Channel, repo_id: str, revision: int) -> list[dict]:
    out: list[dict] = []
    ids: set[str] = set()
    cursor: str | None = None
    for _page in range(ITEM_PAGES_MAX):
        args: dict = {"repo_id": repo_id, "revision": revision}
        if cursor is not None:
            args["cursor"] = cursor
        page = await channel.call("repo.items", args)
        if not isinstance(page, dict) or not isinstance(page.get("items"), list):
            raise Invalid("page")
        for raw in page["items"]:
            item = clean_item(raw)
            # Offset pages over a list that moved can repeat an item (and a hostile host can
            # repeat one on purpose): the first is kept; the next refresh reads the moved list.
            if item["item_id"] not in ids:
                ids.add(item["item_id"])
                out.append(item)
        if len(out) >= ITEMS_MAX:
            return out[:ITEMS_MAX]  # the mirror keeps the first ITEMS_MAX; the rest stay unlisted
        nxt = page.get("next_cursor")
        if nxt is None:
            return out
        if (
            not isinstance(nxt, str)
            or not repos.CURSOR_RE.fullmatch(nxt)
            or int(nxt) <= int(cursor or 0)
            or not page["items"]
        ):
            raise Invalid("cursor")  # a page that does not advance
        cursor = nxt
    raise Invalid("too many pages")


async def refresh_items(fed, peer_id: str, repo_id: str) -> bool:
    """Bring the mirrored items of one repository up to date. True when they were replaced."""
    row = await asyncio.to_thread(fed.store.get_remote_repo, peer_id, repo_id)
    channel = fed.channel_for(peer_id)
    if row is None or channel is None:
        return False
    try:
        async with asyncio.timeout(REFRESH_TIMEOUT_S):
            items = await _collect_items(channel, repo_id, row.revision)
        return await asyncio.to_thread(fed.store.replace_remote_repo_items, peer_id, repo_id, items)
    except ch.CallError as exc:
        if exc.code == repos.NO_GRANT:
            fed.refresh_remote_repos(peer_id)  # the list moved: read it again
        log.info("federation: a repository's items failed (%s); unchanged", exc.code)
    except Invalid as exc:
        log.warning("federation: a repository's items were refused (%s); unchanged", exc)
    except TimeoutError:
        log.info("federation: a repository's items timed out; unchanged")
    except (store.StoreError, OSError, sqlite3.Error) as exc:
        log.warning(
            "federation: the repository mirror could not be written (%s)", type(exc).__name__
        )
    return False


async def refresh_list(fed, peer_id: str) -> list[dict] | None:
    """Read ``repo.list`` and swap the peer's mirrored repositories: the validated rows when the
    list was replaced, None on any failure (the previous rows stay exactly as they were). The
    items are not read here; a repository that moved loses its items' read time in the swap, so
    the next :func:`refresh` reads them."""
    rows, _before = await _swap_list(fed, peer_id)
    return rows


async def _swap_list(fed, peer_id: str) -> tuple[list[dict] | None, list | None]:
    channel = fed.channel_for(peer_id)
    if channel is None:
        return None, None
    try:
        async with asyncio.timeout(REFRESH_TIMEOUT_S):
            answer = await channel.call("repo.list", {})
        if not isinstance(answer, dict) or not isinstance(answer.get("repositories"), list):
            raise Invalid("list")
        if len(answer["repositories"]) > ENTRIES_MAX:
            raise Invalid("too many repositories")
        rows = [clean_repo(r) for r in answer["repositories"]]
        if len({r["repo_id"] for r in rows}) != len(rows):
            raise Invalid("duplicate repository")
        before = await asyncio.to_thread(fed.store.swap_remote_repos, peer_id, rows)
    except ch.CallError as exc:
        log.info("federation: a peer's repository list failed (%s); unchanged", exc.code)
        return None, None
    except Invalid as exc:
        log.warning("federation: a peer's repository list was refused (%s); unchanged", exc)
        return None, None
    except TimeoutError:
        log.info("federation: a peer's repository list timed out; unchanged")
        return None, None
    except (store.StoreError, OSError, sqlite3.Error) as exc:
        log.warning(
            "federation: the repository mirror could not be written (%s)", type(exc).__name__
        )
        return None, None
    if before is None:
        return None, None
    return rows, before


async def refresh(fed, peer_id: str) -> bool:
    """Bring the repository mirror of ``peer_id`` up to date: the list, then the items of every
    repository that moved since its items were read. On any failure of the list the previous
    rows stay exactly as they were."""
    rows, before = await _swap_list(fed, peer_id)
    if rows is None or before is None:
        return False
    was = {r.repo_id: r for r in before}
    for row in rows:
        old = was.get(row["repo_id"])
        if (
            old is None
            or old.items_seen_at is None
            or old.updated_at != row["updated_at"]
            or old.items != row["items"]
            or old.revision != row["revision"]
        ):
            await refresh_items(fed, peer_id, row["repo_id"])
    return True


# ── what the operator sees ────────────────────────────────────────────
def _stale(fed, peer_id: str) -> bool:
    return fed.channel_for(peer_id) is None


def _repo_view(fed, row: store.RemoteRepo, peer: store.Peer) -> dict:
    return {
        "peer_id": row.peer_id,
        "peer_name": peer.name,
        "connected": not _stale(fed, row.peer_id),
        "repo_id": row.repo_id,
        "name": row.name,
        "description": row.description,
        "level": row.level,
        "expires_at": row.expires_at,
        "revision": row.revision,
        "items": row.items,
        "bytes": row.bytes,
        "quota_bytes": row.quota_bytes,
        "updated_at": row.updated_at,
        "seen_at": row.seen_at,
        "items_seen_at": row.items_seen_at,
    }


def listing(fed) -> list[dict]:
    """The repositories trusted peers give this instance, as the operator API shows them, with
    whether each host is connected now. Blocking."""
    peers = {p.peer_id: p for p in fed.store.list_peers() if p.trusted}
    return [
        _repo_view(fed, row, peers[row.peer_id])
        for row in fed.store.list_remote_repos()
        if row.peer_id in peers
    ]


def _copy_view(copy: Copy | None) -> dict | None:
    if copy is None:
        return None
    return {
        "state": copy.state,
        "done_bytes": copy.done_bytes,
        "total_bytes": copy.total_bytes,
        "error": copy.error,
        "message": COPY_WORDS.get(copy.error or "") if copy.error else None,
        "artifact_id": copy.artifact_id,
    }


def repo_detail(fed, peer_id: str, repo_id: str) -> dict | None:
    """One mirrored repository with its items and, per item, the local copy of its latest
    revision (``here``) and a copy in flight or failed (``copy``). Blocking."""
    peer = fed.store.get(peer_id)
    row = fed.store.get_remote_repo(peer_id, repo_id)
    if peer is None or not peer.trusted or row is None:
        return None
    rows = fed.store.list_remote_repo_items(peer_id, repo_id)
    keys = {
        item["item_id"]: artifact_store.provenance_key(
            peer_id, repo_id, item["item_id"], item["revision"]
        )
        for item in rows
    }
    copies = artifact_store.find_imports(set(keys.values()))  # one read, however many items
    items = []
    for item in rows:
        key = keys[item["item_id"]]
        here = copies.get(key)
        items.append(
            {
                **item,
                "here": None if here is None else {"artifact_id": here["id"], "url": here["url"]},
                "copy": _copy_view(fed.repo_copies.get(key)),
            }
        )
    return {**_repo_view(fed, row, peer), "items": items}


# ── open = copy ───────────────────────────────────────────────────────
@dataclass
class Copy:
    state: str = "copying"  # copying, done, failed
    done_bytes: int = 0
    total_bytes: int = 0
    error: str | None = None
    artifact_id: str | None = None
    started_at: float = field(default_factory=time.time)
    #: The item as the host listed it, when a link found it past the mirror (#2709): the item
    #: page shows its title while the copy runs. Never stored; the mirror stays a swap.
    item: dict | None = None


def _valid_ref(peer_id: object, repo_id: object, item_id: object) -> bool:
    return (
        isinstance(peer_id, str)
        and identity.PEER_ID_RE.fullmatch(peer_id) is not None
        and isinstance(repo_id, str)
        and artifact_store.ID_RE.fullmatch(repo_id) is not None
        and isinstance(item_id, str)
        and artifact_store.ID_RE.fullmatch(item_id) is not None
    )


async def open_item(fed, peer_id: str, repo_id: str, item_id: str) -> dict:
    """Open the LATEST revision of an item: its local copy when one exists, else a copy started
    in the background (the answer says so and the caller polls :func:`repo_detail` or
    :func:`item_view`). An item the mirror does not hold yet (a deep link opened before the
    mirror caught up, #2709) is looked for on the host first, bounded to that one repository
    (:func:`locate`). Raises :class:`CopyFailed`: ``unpaired`` for a peer this instance does not
    trust, ``gone`` for an item the host does not list, ``no_access``, ``peer_offline``, …"""
    if not _valid_ref(peer_id, repo_id, item_id):
        raise CopyFailed("gone")
    peer = await asyncio.to_thread(fed.store.get, peer_id)
    if peer is None or not peer.trusted:
        raise CopyFailed("unpaired")
    try:
        view = await ensure_copy(fed, peer_id, repo_id, item_id)
    except CopyFailed as exc:
        if exc.code != "gone":
            raise
        found = await locate(fed, peer_id, repo_id, item_id)
        view = await _start_copy(fed, peer_id, repo_id, item_id, found["revision"], item=found)
    view.pop("rev", None)
    return view


async def ensure_copy(
    fed, peer_id: str, repo_id: str, item_id: str, rev: int | None = None
) -> dict:
    """The verified local copy of one revision (the latest by default) of a mirrored item: the
    existing copy when there is one, the copy in flight, or a copy started now. The answer is
    :func:`_copy_view`'s shape plus ``rev`` (the revision meant). An agent's ``repo_fetch``
    (#2347 P4) uses this; the copy is the same one the operator's Open makes. Raises
    :class:`CopyFailed` ``gone`` for an item this instance does not mirror or a revision past
    the mirrored latest."""
    if not _valid_ref(peer_id, repo_id, item_id):
        raise CopyFailed("gone")
    if rev is not None and (type(rev) is not int or rev < 1):
        raise CopyFailed("gone")
    items = await asyncio.to_thread(fed.store.list_remote_repo_items, peer_id, repo_id)
    found = next((i for i in items if i["item_id"] == item_id), None)
    if found is None or (rev is not None and rev > found["revision"]):
        raise CopyFailed("gone")
    rev = found["revision"] if rev is None else rev
    return await _start_copy(fed, peer_id, repo_id, item_id, rev)


async def _start_copy(
    fed, peer_id: str, repo_id: str, item_id: str, rev: int, *, item: dict | None = None
) -> dict:
    """The copy of one item revision: the one already here, the one in flight, or one started
    now. Deduplicated per revision: the provenance key names it, and a second caller finds the
    first one's record (no ``await`` between the look and the claim)."""
    key = artifact_store.provenance_key(peer_id, repo_id, item_id, rev)
    here = await asyncio.to_thread(artifact_store.find_import, key)
    if here is not None:
        if item is not None:
            # A link found it past the mirror and this revision is already here (#2709 review):
            # a finished record carries the located item, so the page reads the item and its
            # copy like a fresh one instead of neither.
            fed.repo_copies[key] = Copy(state="done", artifact_id=here["id"], item=item)
        return {"state": "done", "artifact_id": here["id"], "url": here["url"], "rev": rev}
    _forget_old_copies(fed)
    current = fed.repo_copies.get(key)
    if current is not None and current.state == "copying":
        return {**(_copy_view(current) or {}), "rev": rev}
    copy = Copy(item=item)
    fed.repo_copies[key] = copy
    fed.own(_run_copy(fed, copy, peer_id, repo_id, item_id, rev, key))
    return {**(_copy_view(copy) or {}), "rev": rev}


# ── a deep link (#2709) ───────────────────────────────────────────────
def _locate_failed(exc: ch.CallError) -> CopyFailed:
    if exc.code == "closed":
        return CopyFailed("peer_offline")
    if exc.code in (repos.BUSY, ch.ANSWER_LOST, "timeout"):
        return CopyFailed("busy")
    return CopyFailed("unavailable")


async def locate(fed, peer_id: str, repo_id: str, item_id: str) -> dict:
    """Find one item on its host when the mirror does not hold it (a link opened before the
    mirror caught up, or an item past the mirror's `ITEMS_MAX`). Bounded to THIS repository:
    ``repo.list`` only when the mirror has no row for it (or the host refused the revision it
    holds), then ``repo.items`` page by page, newest first, stopping at the item. Never another
    peer or repository, never a manifest or a blob. Returns the item as :func:`clean_item` makes
    it; raises :class:`CopyFailed` (``peer_offline``, ``no_access``, ``gone``, ``busy``,
    ``bad_answer``, ``unavailable``). The mirror is not changed beyond the list's own swap: a
    partial items read is never stored."""
    if fed.channel_for(peer_id) is None:
        raise CopyFailed("peer_offline")
    try:
        async with asyncio.timeout(REFRESH_TIMEOUT_S):
            return await _locate(fed, peer_id, repo_id, item_id)
    except TimeoutError:
        raise CopyFailed("busy") from None
    except Invalid as exc:
        log.warning("federation: a repository's items were refused (%s)", exc)
        raise CopyFailed("bad_answer") from None


async def _locate(fed, peer_id: str, repo_id: str, item_id: str) -> dict:
    row = await asyncio.to_thread(fed.store.get_remote_repo, peer_id, repo_id)
    listed = False
    if row is None:
        if await refresh_list(fed, peer_id) is None:
            raise CopyFailed("peer_offline" if fed.channel_for(peer_id) is None else "unavailable")
        listed = True
        row = await asyncio.to_thread(fed.store.get_remote_repo, peer_id, repo_id)
        if row is None:
            raise CopyFailed("no_access")
    revision, cursor = row.revision, None
    pages = 0
    while pages < ITEM_PAGES_MAX:
        channel = fed.channel_for(peer_id)
        if channel is None:
            raise CopyFailed("peer_offline")
        args: dict = {"repo_id": repo_id, "revision": revision}
        if cursor is not None:
            args["cursor"] = cursor
        try:
            page = await channel.call("repo.items", args)
        except ch.CallError as exc:
            if exc.code != repos.NO_GRANT:
                raise _locate_failed(exc) from None
            if listed:
                raise CopyFailed("no_access") from None
            # The mirror's grant revision is stale (or the grant ended): read the list once.
            if await refresh_list(fed, peer_id) is None:
                raise CopyFailed("unavailable") from None
            listed = True
            row = await asyncio.to_thread(fed.store.get_remote_repo, peer_id, repo_id)
            if row is None:
                raise CopyFailed("no_access") from None
            revision, cursor = row.revision, None
            continue
        pages += 1
        if not isinstance(page, dict) or not isinstance(page.get("items"), list):
            raise Invalid("page")
        for raw in page["items"]:
            item = clean_item(raw)
            if item["item_id"] == item_id:
                return item
        nxt = page.get("next_cursor")
        if nxt is None:
            raise CopyFailed("gone")
        if (
            not isinstance(nxt, str)
            or not repos.CURSOR_RE.fullmatch(nxt)
            or int(nxt) <= int(cursor or 0)
            or not page["items"]
        ):
            raise Invalid("cursor")
        cursor = nxt
    # The page ceiling is a bound on the walk, not proof the item is gone (#2709 review).
    raise CopyFailed("unavailable")


def _latest_copy(fed, peer_id: str, repo_id: str, item_id: str) -> tuple[int, Copy] | None:
    prefix = f"{peer_id}/{repo_id}/{item_id}@"
    best: tuple[int, Copy] | None = None
    for key, copy in list(fed.repo_copies.items()):
        tail = key[len(prefix) :]
        if key.startswith(prefix) and tail.isdigit() and (best is None or int(tail) > best[0]):
            best = (int(tail), copy)
    return best


def item_view(fed, peer_id: str, repo_id: str, item_id: str) -> dict | None:
    """One item as the deep-link page shows it, read HERE only (no call to the host; the page's
    POST to open is what reads the host): whether the host is paired and connected, the
    repository and the item as mirrored (or as a link's copy found them), the copy in flight,
    and ``kept``, the newest local copy of any revision of it, which survives the end of access.
    ``None`` for ids of the wrong shape. Blocking."""
    if not _valid_ref(peer_id, repo_id, item_id):
        return None
    peer = fed.store.get(peer_id)
    paired = peer is not None and peer.trusted
    latest = artifact_store.latest_import(peer_id, repo_id, item_id)
    kept = (
        None
        if latest is None
        else {
            "rev": latest[0],
            "artifact_id": latest[1]["id"],
            "url": latest[1]["url"],
            "copied_at": latest[1]["created_at"],
        }
    )
    out: dict = {
        "peer_id": peer_id,
        "repo_id": repo_id,
        "item_id": item_id,
        "paired": paired,
        "peer_name": peer.name if paired and peer else "",
        "connected": paired and not _stale(fed, peer_id),
        "seen_at": peer.last_seen_at if paired and peer else None,
        "repo": None,
        "item": None,
        "copy": None,
        "kept": kept,
    }
    if not paired:
        return out
    row = fed.store.get_remote_repo(peer_id, repo_id)
    if row is not None:
        out["repo"] = {
            "name": row.name,
            "description": row.description,
            "level": row.level,
            "expires_at": row.expires_at,
        }
    found = next(
        (i for i in fed.store.list_remote_repo_items(peer_id, repo_id) if i["item_id"] == item_id),
        None,
    )
    flight = _latest_copy(fed, peer_id, repo_id, item_id)
    if (
        row is not None
        and flight is not None
        and flight[1].item is not None
        and (found is None or flight[0] > found["revision"])
    ):
        found = flight[1].item  # the link found a newer item than the mirror holds
    if found is not None:
        key = artifact_store.provenance_key(peer_id, repo_id, item_id, found["revision"])
        here = artifact_store.find_import(key)
        out["item"] = {
            **found,
            "here": None if here is None else {"artifact_id": here["id"], "url": here["url"]},
        }
        out["copy"] = _copy_view(fed.repo_copies.get(key))
    elif flight is not None:
        out["copy"] = _copy_view(flight[1])
    return out


def copy_in_flight(fed, peer_id: str, repo_id: str, item_id: str, rev: int) -> Copy | None:
    """The copy this instance holds for one item revision (in flight, done or failed), if any."""
    return fed.repo_copies.get(artifact_store.provenance_key(peer_id, repo_id, item_id, rev))


def _forget_old_copies(fed, now: float | None = None) -> None:
    """Drop the progress records of copies that ended more than `COPY_RECORD_KEEP_S` ago."""
    now = time.time() if now is None else now
    for key, copy in list(fed.repo_copies.items()):
        if copy.state != "copying" and now - copy.started_at > COPY_RECORD_KEEP_S:
            del fed.repo_copies[key]


def _write_all(fd: int, data: bytes) -> None:
    """Every byte of ``data``, or `OSError`: a short write (a filling disk) is written on,
    never taken as the whole chunk."""
    view = memoryview(data)
    while view:
        done = os.write(fd, view)
        if done <= 0:
            raise OSError("short write")
        view = view[done:]


async def _run_copy(fed, copy: Copy, peer_id, repo_id, item_id, rev, key) -> None:
    slots = fed.repo_copy_slots.setdefault(peer_id, asyncio.Semaphore(COPIES_PER_PEER))
    try:
        async with slots, asyncio.timeout(COPY_TIMEOUT_S):
            view = await copy_revision(fed, copy, peer_id, repo_id, item_id, rev, key)
        copy.state, copy.artifact_id = "done", view["id"]
    except CopyFailed as exc:
        copy.state, copy.error = "failed", exc.code
    except TimeoutError:
        copy.state, copy.error = "failed", "unavailable"
    except Exception:
        log.exception("federation: copying a repository item failed")
        copy.state, copy.error = "failed", "unavailable"


async def _call(fed, peer_id: str, repo_id: str, verb: str, args: dict, state: dict) -> dict:
    """One call to the host for a copy, with the grant revision the mirror holds. ``busy`` (the
    host's bulk budget) and a withheld answer are waited out and retried, up to
    :data:`BUSY_WAIT_MAX_S` without progress; ``no_grant`` refreshes the list ONCE and retries
    with the revision it then holds."""
    waited, delay = 0.0, 0.25
    while True:
        channel = fed.channel_for(peer_id)
        if channel is None:
            raise CopyFailed("peer_offline")
        try:
            return await channel.call(
                verb, {"repo_id": repo_id, "revision": state["revision"], **args}
            )
        except ch.CallError as exc:
            if exc.code in (repos.BUSY, ch.ANSWER_LOST, "timeout"):
                if waited >= BUSY_WAIT_MAX_S:
                    raise CopyFailed("busy") from None
                await asyncio.sleep(delay)
                waited += delay
                delay = min(delay * 2, 5.0)
                continue
            if exc.code == repos.NO_GRANT and not state["re_resolved"]:
                state["re_resolved"] = True
                await refresh(fed, peer_id)
                row = await asyncio.to_thread(fed.store.get_remote_repo, peer_id, repo_id)
                if row is not None and row.revision != state["revision"]:
                    state["revision"] = row.revision
                    continue
                raise CopyFailed("no_access" if row is None else "gone") from None
            if exc.code == repos.NO_GRANT:
                raise CopyFailed("no_access") from None
            if exc.code == "closed":
                raise CopyFailed("peer_offline") from None
            raise CopyFailed("unavailable") from None


async def _manifest(fed, peer_id, repo_id, item_id, rev, state) -> dict:
    head: dict | None = None
    paths: list[dict] = []
    after: str | None = None
    for _page in range(MANIFEST_PAGES_MAX):
        args: dict = {"item_id": item_id, "rev": rev}
        if after is not None:
            args["after"] = after
        page = await _call(fed, peer_id, repo_id, "repo.manifest", args, state)
        if (
            not isinstance(page, dict)
            or page.get("item_id") != item_id
            or page.get("rev") != rev
            or not isinstance(page.get("paths"), list)
        ):
            raise CopyFailed("bad_answer")
        if head is None:
            head = page
        for entry in page["paths"]:
            if not isinstance(entry, dict) or set(entry) != {"path", "sha256", "size"}:
                raise CopyFailed("bad_answer")
            if paths and not (isinstance(entry["path"], str) and entry["path"] > paths[-1]["path"]):
                raise CopyFailed("bad_answer")  # pages arrive in path order, never repeating
            paths.append(entry)
            if len(paths) > artifact_store.REVISION_FILES_MAX:
                raise CopyFailed("refused")
        nxt = page.get("next")
        if nxt is None:
            return {**head, "paths": paths}
        if not page["paths"] or nxt != page["paths"][-1]["path"]:
            raise CopyFailed("bad_answer")
        after = nxt
    raise CopyFailed("bad_answer")


async def _fetch_blob(fed, copy, peer_id, repo_id, item_id, rev, sha, size, state) -> Path:
    """Download one blob range by range into private staging and verify it. Returns the staged
    path; raises :class:`CopyFailed` (the partial file is removed)."""
    fd, path = await asyncio.to_thread(artifact_store.stage_file)
    digest = hashlib.sha256()
    offset = 0
    try:
        while offset < size or (size == 0 and offset == 0):
            answer = await _call(
                fed,
                peer_id,
                repo_id,
                "repo.blob",
                {"item_id": item_id, "rev": rev, "sha256": sha, "offset": offset},
                state,
            )
            if (
                not isinstance(answer, dict)
                or answer.get("offset") != offset
                or answer.get("size") != size
                or not isinstance(answer.get("data"), str)
            ):
                raise CopyFailed("checksum")
            try:
                chunk = base64.b64decode(answer["data"], validate=True)
            except (binascii.Error, ValueError):
                raise CopyFailed("checksum") from None
            if len(chunk) > repos.BLOB_CHUNK or offset + len(chunk) > size:
                raise CopyFailed("checksum")
            if not chunk and size:
                raise CopyFailed("checksum")
            digest.update(chunk)
            await asyncio.to_thread(_write_all, fd, chunk)
            offset += len(chunk)
            copy.done_bytes += len(chunk)
            if size == 0:
                break
        await asyncio.to_thread(os.fsync, fd)
    except BaseException:
        os.close(fd)
        with contextlib.suppress(OSError):
            os.unlink(path)
        raise
    os.close(fd)
    if offset != size or digest.hexdigest() != sha:
        with contextlib.suppress(OSError):
            os.unlink(path)
        raise CopyFailed("checksum")
    return path


async def copy_revision(fed, copy: Copy, peer_id, repo_id, item_id, rev, key) -> dict:
    """Copy one item revision into the local artifact store, verified (see the module doc).
    Returns the new artifact as the API sees it; raises :class:`CopyFailed`."""
    row = await asyncio.to_thread(fed.store.get_remote_repo, peer_id, repo_id)
    if row is None:
        raise CopyFailed("no_access")
    state = {"revision": row.revision, "re_resolved": False}
    head = await _manifest(fed, peer_id, repo_id, item_id, rev, state)
    try:
        manifest, entry = artifact_store.import_manifest(head.get("kind"), head["paths"])
    except artifact_store.ArtifactRefused:
        raise CopyFailed("refused") from None
    try:
        title = _text(head.get("title"), artifact_store.TITLE_MAX)
        why = _text(head.get("why"), artifact_store.WHY_MAX)
    except Invalid:
        raise CopyFailed("bad_answer") from None
    if not await asyncio.to_thread(artifact_store.fits, manifest):
        raise CopyFailed("store_full")
    blobs = {m["sha256"]: m["size"] for m in manifest.values()}
    copy.total_bytes = sum(blobs.values())
    staged: dict[str, Path] = {}
    try:
        for sha, size in sorted(blobs.items()):
            staged[sha] = await _fetch_blob(
                fed, copy, peer_id, repo_id, item_id, rev, sha, size, state
            )
        provenance = {
            "kind": "peer",
            "peer_id": peer_id,
            "repo_id": repo_id,
            "repo_name": row.name,
            "item_id": item_id,
            "rev": rev,
        }
        try:
            return await asyncio.to_thread(
                lambda: artifact_store.import_copy(
                    title=title,
                    why=why,
                    kind=head["kind"],
                    manifest=manifest,
                    entry=entry,
                    staged=staged,
                    provenance=provenance,
                    key=key,
                )
            )
        except artifact_store.ArtifactRefused as exc:
            raise CopyFailed("store_full" if exc.code == "store_full" else "refused") from None
        except artifact_store.ArtifactsUnavailable:
            raise CopyFailed("unavailable") from None
    finally:
        # Placed blobs were moved away; anything still here was not stored.
        for path in staged.values():
            with contextlib.suppress(OSError):
                path.unlink()
