"""Shared artifact repositories over federation, the HOST side (#2347 P2).

The host's operator gives one paired instance access to one repository it hosts
(``repo_grants`` in ``federation.db``). Pairing alone gives nothing. This module holds the rules
for those grants, THE per-call check every repository verb passes, and the verbs a peer calls:

* ``repo.list``: the caller's own live repository grants, each with the repository's name,
  description, usage and quota;
* ``repo.items``: one page of a granted repository's items (``added_by`` worded ``host`` /
  ``you`` / ``another instance``, never a session, an artifact id or another peer);
* ``repo.manifest``: one page of one item revision's manifest (path, sha256, size);
* ``repo.blob``: one range of one blob, **only** when that item revision of that granted
  repository names it. A blob only a private artifact (or another repository) names is
  ``no_grant``, byte for byte the answer to an unknown repository: the shared blob store is never
  an oracle.

``repo.changed`` is the host's hint to the RECEIVER (no data; the receiver reads the host).

**One refusal code.** Whatever fails (no grant, another peer's grant, a stale revision, an
expired or ended grant, a revoked peer, a deleted repository, an item or blob outside it), the
peer hears ``no_grant``; the reason is logged here.

**Every call is authorized twice**: on arrival and again as the last ``await`` before the answer,
after the answer was built. A revoke, an expiry, a revision change or a repository delete in
between turns the answer into ``no_grant``.

**The bulk sub-budget.** ``repo.blob`` answers use at most half of the channel's byte budget
per minute and at most two calls in flight per peer (:class:`Bulk`); past either the peer hears
``busy`` before any blob is read, so session sharing on the same channel stays responsive.

Levels: ``read`` (list, manifest, copy) and ``contribute`` (#2347 P3: also offer new items and
revisions, `repo_contrib.py`). ``contribute`` includes ``read``; it lasts at most 90 days.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import math
import os
import re
import time

from .. import artifact_store, error_text, repo_store
from ..error_text import said
from . import channel as ch
from . import grants, identity, store

log = logging.getLogger(__name__)

#: The levels this build GRANTS, weakest first.
LEVELS = ("read", "contribute")
DEFAULT_LEVEL = "read"
DEFAULT_EXPIRY_S = {"read": 90 * 86400, "contribute": 30 * 86400}
MAX_EXPIRY_BY_LEVEL = {"read": 365 * 86400, "contribute": 90 * 86400}
MIN_EXPIRY_S = 60

NO_GRANT = "no_grant"
UNAVAILABLE = "unavailable"
BUSY = "busy"

#: One ``repo.blob`` range, raw. Base64 in the answer: 218 456 bytes, under ``ch.ANSWER_MAX``.
BLOB_CHUNK = 160 * 1024
#: The budget of every other repository answer, envelope included.
BUDGET = 200 * 1024
ITEMS_LIMIT_MAX = repo_store.PAGE_MAX
SHA_RE = re.compile(r"\A[0-9a-f]{64}\Z")
CURSOR_RE = re.compile(r"\A[0-9]{1,9}\Z")
REV_MAX = 2**31
OFFSET_MAX = 2**40

assert (
    len(
        ch.encode_answer(
            {
                "ok": True,
                "result": {  # noqa: S101 — a constant relation
                    "data": "A" * (4 * math.ceil(BLOB_CHUNK / 3)),
                    "offset": OFFSET_MAX,
                    "size": OFFSET_MAX,
                },
            }
        )
    )
    < ch.ANSWER_MAX
)


def _clock() -> float:
    """The host's clock: the only one that decides expiry."""
    return time.time()


def wire_size(result: dict) -> int:
    return len(ch.encode_answer({"ok": True, "result": result}))


# ── the operator's rules ──────────────────────────────────────────────
def _expiry(level: str, expires_in: object) -> float:
    if expires_in is None:
        return float(DEFAULT_EXPIRY_S[level])
    if isinstance(expires_in, bool) or not isinstance(expires_in, int | float):
        raise grants.GrantError(
            "invalid",
            said(
                "expires_in must be a number of seconds",
                "errorsFederation.common.expiresNumberSeconds",
            ),
        )
    try:
        seconds = float(expires_in)
    except OverflowError:
        raise grants.GrantError(
            "invalid", said("expires_in is out of range", "errorsFederation.common.expiresOutRange")
        ) from None
    longest = MAX_EXPIRY_BY_LEVEL[level]
    if not math.isfinite(seconds) or not MIN_EXPIRY_S <= seconds <= longest:
        raise grants.GrantError(
            "invalid",
            said(
                f"expires_in must be between {MIN_EXPIRY_S} seconds and {longest // 86400} days"
                f" for {level} access",
                "errorsFederation.repos.expiresBetween",
                min=MIN_EXPIRY_S,
                days=str(longest // 86400),
                level=str(level),
            ),
        )
    return seconds


def _level(level: object) -> str:
    if level is None:
        return DEFAULT_LEVEL
    if not isinstance(level, str) or level not in LEVELS:
        raise grants.GrantError(
            "invalid",
            said(
                "this access level cannot be given", "errorsFederation.repos.accessLevelCannotGiven"
            ),
        )
    return level


def _repo_id(repo_id: object) -> str:
    if not isinstance(repo_id, str) or not artifact_store.ID_RE.fullmatch(repo_id):
        raise grants.GrantError(
            "not_found",
            said("unknown repository", "errorsFederation.common.unknownRepository"),
            status=404,
        )
    return repo_id


def _code(exc: store.StoreError) -> str:
    if isinstance(exc, store.NotFound):
        return "not_found"
    if isinstance(exc, store.Conflict):
        return "conflict"
    if isinstance(exc, store.StoreBusy | store.Busy):
        return "busy"
    return "store"


def create(
    st: store.Store, *, repo_id: object, peer_id: object, level: object, expires_in: object
) -> store.RepoGrant:
    """Give ``peer_id`` access to one repository hosted here. Blocking."""
    rid = _repo_id(repo_id)
    if not isinstance(peer_id, str) or not identity.PEER_ID_RE.fullmatch(peer_id):
        raise grants.GrantError(
            "not_found", said("unknown peer", "errorsFederation.common.unknownPeer"), status=404
        )
    lvl = _level(level)
    seconds = _expiry(lvl, expires_in)
    if repo_store.peer_repo(rid) is None:
        raise grants.GrantError(
            "not_found",
            said("unknown repository", "errorsFederation.common.unknownRepository"),
            status=404,
        )
    now = _clock()
    try:
        return st.create_repo_grant(
            repo_id=rid, peer_id=peer_id, level=lvl, expires_at=now + seconds, now=now
        )
    except store.StoreError as exc:
        raise grants.GrantError(_code(exc), error_text.of(exc), status=exc.status) from exc


def change(
    st: store.Store,
    grant_id: object,
    *,
    expires_in: object,
    revision: object,
    level: object = None,
) -> store.RepoGrant:
    """A new expiry (counted from now), a new level, or both. Bumps the revision. Only the
    operator route calls it. A new level without a new expiry keeps the end date, when that end
    date fits the new level (``contribute`` lasts at most 90 days); otherwise a new one is
    required."""
    if not grants.valid_grant_id(grant_id):
        raise grants.GrantError(
            "not_found", said("unknown access", "errorsFederation.common.unknownAccess"), status=404
        )
    if not grants.valid_revision(revision):
        raise grants.GrantError(
            "invalid",
            said(
                "revision must be the access's current revision",
                "errorsFederation.repos.revisionAccessCurrentRevision",
            ),
        )
    current = st.get_repo_grant(grant_id)
    if current is None:
        raise grants.GrantError(
            "not_found", said("unknown access", "errorsFederation.common.unknownAccess"), status=404
        )
    new_level = current.level if level is None else _level(level)
    if new_level not in LEVELS:
        raise grants.GrantError(
            "invalid",
            said(
                "this access cannot be changed by this build",
                "errorsFederation.repos.accessCannotChangedBuild",
            ),
        )
    now = _clock()
    if expires_in is None:
        if level is None:
            raise grants.GrantError(
                "invalid",
                said(
                    "expires_in or level is required",
                    "errorsFederation.common.expiresLevelRequired",
                ),
            )
        left = current.expires_at - now
        if left > MAX_EXPIRY_BY_LEVEL[new_level]:
            raise grants.GrantError(
                "invalid",
                said(
                    f"{new_level} access lasts at most"
                    f" {MAX_EXPIRY_BY_LEVEL[new_level] // 86400} days: pick a new end date",
                    "errorsFederation.repos.accessLastsAtMost",
                    level=str(new_level),
                    days=str(MAX_EXPIRY_BY_LEVEL[new_level] // 86400),
                ),
            )
        expires_at = current.expires_at
    else:
        expires_at = now + _expiry(new_level, expires_in)
    try:
        return st.change_repo_grant(
            grant_id,
            expires_at=expires_at,
            revision=revision,
            level=None if level is None else new_level,
            now=now,
        )
    except store.StoreError as exc:
        raise grants.GrantError(_code(exc), error_text.of(exc), status=exc.status) from exc


def revoke(st: store.Store, grant_id: object) -> store.RepoGrant:
    """End one repository grant now. Idempotent for one that already ended."""
    if not grants.valid_grant_id(grant_id):
        raise grants.GrantError(
            "not_found", said("unknown access", "errorsFederation.common.unknownAccess"), status=404
        )
    try:
        return st.revoke_repo_grant(grant_id, now=_clock())
    except store.StoreError as exc:
        raise grants.GrantError(_code(exc), error_text.of(exc), status=exc.status) from exc


def public(grant: store.RepoGrant) -> dict:
    """A repository grant as the operator API shows it."""
    return {
        "grant_id": grant.grant_id,
        "repo_id": grant.repo_id,
        "peer_id": grant.peer_id,
        "level": grant.level,
        "expires_at": grant.expires_at,
        "revision": grant.revision,
        "state": grant.state,
        "created_at": grant.created_at,
        "ended_at": grant.ended_at,
        "end_reason": grant.end_reason,
    }


# ── THE per-call check ────────────────────────────────────────────────
def _refused(reason: str, peer_id: str, repo_id: object) -> None:
    # Local only: the peer hears `no_grant` whatever this says.
    log.info(
        "federation: repository request refused (%s) peer=%s repo=%.40r", reason, peer_id, repo_id
    )


def _granted(
    st: store.Store, repo_id: object, peer_id: str, revision: object, need: str
) -> store.RepoGrant | None:
    if not isinstance(repo_id, str) or not artifact_store.ID_RE.fullmatch(repo_id):
        return _refused("malformed", peer_id, repo_id)
    if not grants.valid_revision(revision):
        return _refused("malformed revision", peer_id, repo_id)
    try:
        grant, peer_state = st.repo_grant_and_peer_state(repo_id, peer_id)
    except (store.StoreError, OSError, ValueError) as exc:
        return _refused(f"store unreadable: {type(exc).__name__}", peer_id, repo_id)
    if peer_state != "trusted":
        return _refused("peer not trusted", peer_id, repo_id)
    if grant is None:
        return _refused("no live grant", peer_id, repo_id)
    if grant.principal != store.principal_of(peer_id):
        return _refused("another principal's grant", peer_id, repo_id)
    if grant.expires_at <= _clock():
        return _refused("grant expired", peer_id, repo_id)
    if grant.revision != revision:
        return _refused("stale revision", peer_id, repo_id)
    if grant.level not in store.REPO_LEVEL_RANK or (
        store.REPO_LEVEL_RANK[grant.level] < store.REPO_LEVEL_RANK[need]
    ):
        return _refused(f"level {grant.level} does not include {need}", peer_id, repo_id)
    return grant


def authorize(
    st: store.Store, repo_id: object, peer_id: str, revision: object, *, need: str = "read"
) -> store.RepoGrant | None:
    """THE per-call check: the live grant when ``peer_id`` may do what ``need`` names with
    ``repo_id`` RIGHT NOW at ``revision``, else ``None``. The store is read, the repository is
    asked whether it still exists, and the store is read AGAIN; the grant returned is the second
    read's and must be the same grant. Plain reads only. Blocking."""
    first = _granted(st, repo_id, peer_id, revision, need)
    if first is None:
        return None
    if not repo_store.exists(first.repo_id):
        return _refused("repository gone", peer_id, repo_id)
    grant = _granted(st, repo_id, peer_id, revision, need)
    if grant is None:
        return None
    if grant.grant_id != first.grant_id:
        return _refused("the grant changed", peer_id, repo_id)
    return grant


async def _authorize(fed, peer_id: str, args: dict, need: str = "read") -> store.RepoGrant:
    grant = await asyncio.to_thread(
        authorize, fed.store, args["repo_id"], peer_id, args["revision"], need=need
    )
    if grant is None:
        raise ch.VerbError(NO_GRANT)
    return grant


def _still_names(st: store.Store, peer_id: str, args: dict, sha: str | None) -> bool:
    """The LAST check of `repo.manifest` and `repo.blob`, in one thread: the grant (as
    `authorize`), AND that the item revision is still in the granted repository and, for a blob,
    still names it. An item removed while the answer was built sends nothing. Blocking."""
    if authorize(st, args["repo_id"], peer_id, args["revision"]) is None:
        return False
    if sha is None:
        return (
            repo_store.revision_in_repo(args["repo_id"], args["item_id"], args["rev"]) is not None
        )
    return repo_store.blob_in_repo(args["repo_id"], args["item_id"], args["rev"], sha) is not None


async def _authorize_item(fed, peer_id: str, args: dict, sha: str | None = None) -> None:
    try:
        ok = await asyncio.to_thread(_still_names, fed.store, peer_id, args, sha)
    except artifact_store.ArtifactsUnavailable:
        raise ch.VerbError(UNAVAILABLE) from None
    if not ok:
        _refused("the item or blob left the repository", peer_id, args.get("repo_id"))
        raise ch.VerbError(NO_GRANT)


# ── the bulk sub-budget ───────────────────────────────────────────────
class Bulk:
    """Per peer: the bytes of bulk answers (``repo.blob``, and P3's ``offer.blob``) in any minute,
    at most half the channel's byte budget, and at most :data:`IN_FLIGHT` such calls at once."""

    IN_FLIGHT = 2

    def __init__(self, bytes_per_minute: int | None = None) -> None:
        self._per_minute = (
            ch.Budgets().bytes_per_minute // 2 if bytes_per_minute is None else bytes_per_minute
        )
        self._buckets: dict[str, ch._Bucket] = {}
        self._in_flight: dict[str, int] = {}

    def admit(self, peer_id: str, cost: int) -> bool:
        """Take one slot and ``cost`` bytes, or nothing (``False``)."""
        if self._in_flight.get(peer_id, 0) >= self.IN_FLIGHT:
            return False
        bucket = self._buckets.setdefault(peer_id, ch._Bucket(self._per_minute))
        if not bucket.take(cost):
            return False
        self._in_flight[peer_id] = self._in_flight.get(peer_id, 0) + 1
        return True

    def done(self, peer_id: str) -> None:
        left = self._in_flight.get(peer_id, 0) - 1
        if left > 0:
            self._in_flight[peer_id] = left
        else:
            self._in_flight.pop(peer_id, None)


# ── validators ────────────────────────────────────────────────────────
def _only(args: dict, *allowed: str) -> None:
    if set(args) - set(allowed):
        raise ch.BadArgs("unknown argument")


def _ref(args: dict) -> dict:
    repo_id, revision = args.get("repo_id"), args.get("revision")
    if not isinstance(repo_id, str) or not artifact_store.ID_RE.fullmatch(repo_id):
        raise ch.BadArgs("repo_id")
    if not grants.valid_revision(revision):
        raise ch.BadArgs("revision")
    return {"repo_id": repo_id, "revision": revision}


def _item_rev(args: dict) -> dict:
    item_id, rev = args.get("item_id"), args.get("rev")
    if not isinstance(item_id, str) or not artifact_store.ID_RE.fullmatch(item_id):
        raise ch.BadArgs("item_id")
    if type(rev) is not int or not 1 <= rev <= REV_MAX:
        raise ch.BadArgs("rev")
    return {"item_id": item_id, "rev": rev}


def list_args(args: dict) -> dict:
    _only(args)
    return {}


def items_args(args: dict) -> dict:
    _only(args, "repo_id", "revision", "cursor", "limit")
    cursor = args.get("cursor")
    if cursor is not None and (not isinstance(cursor, str) or not CURSOR_RE.fullmatch(cursor)):
        raise ch.BadArgs("cursor")
    limit = args.get("limit", ITEMS_LIMIT_MAX)
    if type(limit) is not int or not 1 <= limit <= ITEMS_LIMIT_MAX:
        raise ch.BadArgs("limit")
    return {**_ref(args), "cursor": cursor, "limit": limit}


def manifest_args(args: dict) -> dict:
    _only(args, "repo_id", "revision", "item_id", "rev", "after")
    after = args.get("after")
    if after is not None and (
        not isinstance(after, str) or not 0 < len(after) <= artifact_store.REL_PATH_MAX
    ):
        raise ch.BadArgs("after")
    return {**_ref(args), **_item_rev(args), "after": after}


def blob_args(args: dict) -> dict:
    _only(args, "repo_id", "revision", "item_id", "rev", "sha256", "offset")
    sha, offset = args.get("sha256"), args.get("offset", 0)
    if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
        raise ch.BadArgs("sha256")
    if type(offset) is not int or not 0 <= offset <= OFFSET_MAX:
        raise ch.BadArgs("offset")
    return {**_ref(args), **_item_rev(args), "sha256": sha, "offset": offset}


# ── host verbs ────────────────────────────────────────────────────────
def _list_entries(st: store.Store, peer_id: str) -> tuple[str | None, list[dict]]:
    peer_state, live = st.live_repo_grants_of(peer_id, now=_clock())
    out = []
    for grant in live:
        if grant.level not in store.REPO_LEVEL_RANK:
            continue
        repo = repo_store.peer_repo(grant.repo_id)
        if repo is None:
            continue  # deleted: the per-call check refuses it too
        out.append(
            {
                **repo,
                "level": grant.level,
                "expires_at": grant.expires_at,
                "revision": grant.revision,
            }
        )
    return peer_state, out


async def repo_list(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    peer_state, entries = await asyncio.to_thread(_list_entries, fed.store, peer_id)
    if peer_state != "trusted":
        raise ch.VerbError(NO_GRANT)
    result = {"repositories": entries}
    if wire_size(result) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    # The second check, the last await: only grants still live at the revision listed.
    peer_state, live = await asyncio.to_thread(fed.store.live_repo_grants_of, peer_id, now=_clock())
    if peer_state != "trusted":
        raise ch.VerbError(NO_GRANT)
    still = {(g.repo_id, g.revision) for g in live}
    result["repositories"] = [e for e in entries if (e["repo_id"], e["revision"]) in still]
    return result


async def repo_items(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    await _authorize(fed, peer_id, args)
    try:
        page = await asyncio.to_thread(
            repo_store.peer_items,
            args["repo_id"],
            peer_id,
            cursor=args["cursor"],
            limit=args["limit"],
        )
    except artifact_store.ArtifactRefused:
        raise ch.VerbError(NO_GRANT) from None
    except artifact_store.ArtifactsUnavailable:
        raise ch.VerbError(UNAVAILABLE) from None
    while page["items"] and wire_size(page) > BUDGET:
        # Fewer items; the cursor then continues exactly after the last one sent.
        page["items"].pop()
        start = int(args["cursor"] or 0)
        page["next_cursor"] = str(start + len(page["items"]))
    if wire_size(page) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    await _authorize(fed, peer_id, args)
    return page


async def repo_manifest(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    await _authorize(fed, peer_id, args)
    try:
        found = await asyncio.to_thread(
            repo_store.revision_in_repo, args["repo_id"], args["item_id"], args["rev"]
        )
    except artifact_store.ArtifactsUnavailable:
        raise ch.VerbError(UNAVAILABLE) from None
    if found is None:
        raise ch.VerbError(NO_GRANT)
    result = {
        "item_id": args["item_id"],
        "rev": args["rev"],
        "title": found["title"],
        "why": found["why"],
        "kind": found["kind"],
        "entry": found["entry"],
        "files": found["files"],
        "bytes": found["bytes"],
        "paths": [],
        "next": None,
    }
    # Measured with the longest cursor there can be, so setting it never passes the budget.
    used = wire_size({**result, "next": "x" * artifact_store.REL_PATH_MAX})
    after = args["after"]
    rows = sorted(p for p in found["manifest"] if after is None or p > after)
    for path in rows:
        meta = found["manifest"][path]
        entry = {"path": path, "sha256": meta["sha256"], "size": meta["size"]}
        cost = len(ch.encode_answer(entry)) + 1
        if result["paths"] and used + cost > BUDGET:
            result["next"] = result["paths"][-1]["path"]
            break
        used += cost
        result["paths"].append(entry)
    if wire_size(result) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    await _authorize_item(fed, peer_id, args)
    return result


def _read_range(sha: str, offset: int, size: int) -> bytes:
    path = artifact_store._blob_path(sha)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        return os.pread(fd, min(BLOB_CHUNK, max(0, size - offset)), offset)
    finally:
        os.close(fd)


async def repo_blob(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    await _authorize(fed, peer_id, args)
    try:
        size = await asyncio.to_thread(
            repo_store.blob_in_repo, args["repo_id"], args["item_id"], args["rev"], args["sha256"]
        )
    except artifact_store.ArtifactsUnavailable:
        raise ch.VerbError(UNAVAILABLE) from None
    if size is None or (args["offset"] >= size and not (size == 0 and args["offset"] == 0)):
        raise ch.VerbError(NO_GRANT)
    length = min(BLOB_CHUNK, size - args["offset"])
    # Admission BEFORE any byte is read: the cost is the answer as it will be sent.
    if not fed.bulk.admit(peer_id, 4 * math.ceil(length / 3) + 128):
        raise ch.VerbError(BUSY)
    try:
        try:
            data = await asyncio.to_thread(_read_range, args["sha256"], args["offset"], size)
        except OSError:
            # Collected since the check (its item was removed): the same answer as no grant.
            raise ch.VerbError(NO_GRANT) from None
        if len(data) != length:
            raise ch.VerbError(UNAVAILABLE)
        result = {
            "data": base64.b64encode(data).decode("ascii"),
            "offset": args["offset"],
            "size": size,
        }
        await _authorize_item(fed, peer_id, args, args["sha256"])
        return result
    finally:
        fed.bulk.done(peer_id)


# ── the receiver's hint ───────────────────────────────────────────────
async def repo_changed(channel: ch.Channel, args: dict) -> dict:
    """The host's hint that what it gives this instance changed. No data: this side reads the
    host again, in the background."""
    fed, peer_id = channel.context
    fed.refresh_remote_repos(peer_id)
    return {}
