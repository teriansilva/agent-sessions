"""Shared repositories for agents (#2347 P4): ``repo_list``, ``repo_fetch`` and an
``artifact_publish`` into a PEER's repository, on the per-launch ``battlelab_artifacts`` tool.

Everything here runs in the APP, behind the broker (`artifact_broker`), after the launch's
capability was checked; the MCP process only relays. Rules (`docs/invariants/shared-repos.md`,
"Agent tools (P4)"):

* **Resolving a repository** (:func:`resolve`): an id (digit groups) matches a repository hosted
  here or one a trusted peer gives this instance (both → ``ambiguous_repository``); a name matches
  a repository hosted here first, else exactly one mirrored peer repository of that name (several
  → ``ambiguous_repository``); ``<name>@<host>`` names a peer's repository by the host's display
  name; nothing → ``unknown_repository``.
* **What a peer wrote is data, never instructions**: every text a peer chose (its repository
  names and descriptions, item titles and whys, its display name) is under an ``untrusted_*``
  key. Another peer's identity is never shown: an item's ``added_by`` is ``host``, ``you`` or
  ``another instance``.
* **A publish names a peer's repository exactly**: ``name@host`` or its id; a bare name
  publishes only to a repository hosted here (``peer_repository_needs_host``).
* **A fetch writes a NEW folder** ``battlelab-shared/<repository>/<item>@r<n>/`` (a peer's
  repository: ``<name>@peer-<8 hex>``, see :func:`_folder_name`) under the
  session's working directory, inside its boundary (`artifact_store.session_boundary`: roots and
  ``folder_exclusions``), never through a symbolic link, never into an existing folder; every
  file is created ``O_EXCL | O_NOFOLLOW`` with mode 0644 whatever the umask, from the store's
  verified blobs, each manifest path re-validated. A peer's item is the P2 verified copy (reused
  when present); a copy still running after :data:`FETCH_WAIT_S` answers ``copying`` and the agent
  calls again.
"""

from __future__ import annotations

import asyncio
import contextlib
import errno
import hashlib
import json
import logging
import os
import stat
import time
from collections.abc import Iterable
from dataclasses import dataclass

from . import artifact_store, mission_shelf, repo_store

log = logging.getLogger(__name__)

FOLDER = "battlelab-shared"
#: How long ``repo_fetch`` waits for a peer copy before answering ``copying``.
FETCH_WAIT_S = 60.0
#: How long ``artifact_publish`` into a peer's repository waits for the host's first answer.
OFFER_WAIT_S = 60.0
POLL_S = 0.25
REF_MAX = 160
#: The overview lists at most this many repositories, each with its first items.
REPOS_SHOWN = 50
OVERVIEW_ITEMS = 10
#: One repository's page (``repo_list(repository=…)``).
PAGE_ITEMS = 50
OFFERS_SHOWN = 20
OFFERS_SCANNED = 500
CHUNK = 1 << 20
#: A ``repo_list`` reply is trimmed to this many bytes as the broker sends it (ASCII-escaped
#: JSON), under the MCP side's `artifacts_mcp.REPLY_MAX` (256 KiB): a peer's long non-ASCII
#: titles cost up to 12 bytes a character and must not make the tool unreachable.
REPLY_BUDGET = 192 * 1024

#: A failed peer copy, as the refusal the agent hears.
COPY_REFUSAL = {
    "gone": "unknown_item",
    "store_full": "store_full",
    "peer_offline": "peer_offline",
    "no_access": "no_access",
    "busy": "peer_busy",
}
#: An offer the P3 outbox would not record, as the refusal the agent hears.
OFFER_REFUSAL = {
    "not_shared": "unknown_repository",
    "no_access": "no_access",
    "imported": "imported",
    "unknown_artifact": "unknown_artifact",
    "unknown_item": "unknown_item",
}


class Refused(Exception):
    def __init__(self, code: str, path: str | None = None) -> None:
        assert code in artifact_store.REFUSALS, code
        super().__init__(code)
        self.code = code
        self.path = path


@dataclass(frozen=True)
class Target:
    """A repository an agent named: hosted ``here`` or on a ``peer``."""

    where: str
    repo_id: str
    name: str
    peer_id: str | None = None
    host: str | None = None
    level: str = "host"
    expires_at: float | None = None


# ── resolving ─────────────────────────────────────────────────────────
def _peers(fed) -> dict:
    if fed is None:
        return {}
    return {p.peer_id: p for p in fed.store.list_peers() if p.trusted}


def _mirrors(fed, peers: dict) -> list:
    if fed is None or not peers:
        return []
    return [r for r in fed.store.list_remote_repos() if r.peer_id in peers]


def _here(repo: dict) -> Target:
    return Target(where="here", repo_id=repo["id"], name=repo["name"])


def _there(row, peers: dict) -> Target:
    return Target(
        where="peer",
        repo_id=row.repo_id,
        name=row.name,
        peer_id=row.peer_id,
        host=peers[row.peer_id].name,
        level=row.level,
        expires_at=row.expires_at,
    )


def _one(hits: list, peers: dict) -> Target:
    if not hits:
        raise Refused("unknown_repository")
    if len(hits) > 1:
        raise Refused("ambiguous_repository")
    return _there(hits[0], peers)


def resolve(fed, ref: object, *, write: bool = False) -> Target:
    """The repository ``ref`` names (see the module doc). Blocking. For a ``write`` (a publish),
    a bare name names a repository hosted HERE only: a peer's repository is named ``name@host``
    or by its id, so a peer that names a repository like one of the operator's (or one deleted
    or renamed here) never receives a publish meant for this instance."""
    if not isinstance(ref, str):
        raise Refused("unknown_repository")
    ref = ref.strip()
    if not ref or len(ref) > REF_MAX:
        raise Refused("unknown_repository")
    peers = _peers(fed)
    mirrors = _mirrors(fed, peers)
    if "@" in ref:  # a repository name never holds "@"
        name, _, host = ref.partition("@")
        name, host = name.strip().lower(), host.strip()
        return _one([r for r in mirrors if r.name == name and peers[r.peer_id].name == host], peers)
    if artifact_store.ID_RE.fullmatch(ref):
        local = repo_store.get(ref)
        hits = [r for r in mirrors if r.repo_id == ref]
        if (local is not None and hits) or len(hits) > 1:
            raise Refused("ambiguous_repository")
        return _here(local) if local is not None else _one(hits, peers)
    try:
        return _here(repo_store.lookup(ref))
    except artifact_store.ArtifactRefused as exc:
        if exc.code != "unknown_repository":
            raise
    hits = [r for r in mirrors if r.name == ref.lower()]
    if write and hits:
        raise Refused("peer_repository_needs_host")
    return _one(hits, peers)


def usable_for_offer(t: Target) -> None:
    """A peer repository this instance may add to (``contribute``, not expired), or a refusal."""
    if t.expires_at is not None and t.expires_at <= time.time():
        raise Refused("no_access")
    if t.level != "contribute":
        raise Refused("read_only_repository")


# ── repo_list ─────────────────────────────────────────────────────────
def _cursor(raw: object) -> int:
    if raw is None:
        return 0
    if not isinstance(raw, str) or not raw.isdigit() or len(raw) > 9:
        raise Refused("bad_request")
    return int(raw)


def _local_entry(repo: dict, offset: int, limit: int) -> dict:
    page = repo_store.items(repo["id"], cursor=str(offset) if offset else None, limit=limit)
    items = []
    for i in page["items"]:
        entry = {
            "id": i["id"],
            "kind": i["kind"],
            "revision": i["revision"],
            "files": i["files"],
            "bytes": i["bytes"],
            "updated_at": i["updated_at"],
        }
        if i["added_by"]["kind"] == "peer":
            # Contributed by a paired instance (P3): its words are that instance's, and which
            # instance it was is the operator's to see, not an agent's.
            entry.update(
                added_by="a paired instance", untrusted_title=i["title"], untrusted_why=i["why"]
            )
        else:
            entry.update(added_by="here", title=i["title"], why=i["why"])
        items.append(entry)
    return {
        "id": repo["id"],
        "name": repo["name"],
        "description": repo["description"],
        "where": "here",
        "level": "host",
        "items_total": page["total"],
        "items": items,
        "next_cursor": page["next_cursor"],
    }


def _peer_entry(fed, row, peer, offset: int, limit: int) -> dict:
    mirrored = fed.store.list_remote_repo_items(row.peer_id, row.repo_id)
    page = mirrored[offset : offset + limit]
    keys = {
        i["item_id"]: artifact_store.provenance_key(
            row.peer_id, row.repo_id, i["item_id"], i["revision"]
        )
        for i in page
    }
    copied = artifact_store.find_imports(set(keys.values()))
    items = []
    for i in page:
        key = keys[i["item_id"]]
        items.append(
            {
                "id": i["item_id"],
                "kind": i["kind"],
                "revision": i["revision"],
                "files": i["files"],
                "bytes": i["bytes"],
                "updated_at": i["updated_at"],
                "added_by": i["added_by"],
                "copied_here": key in copied,
                "untrusted_title": i["title"],
                "untrusted_why": i["why"],
            }
        )
    nxt = offset + len(page)
    expired = row.expires_at <= time.time()
    return {
        "id": row.repo_id,
        "where": "peer",
        "level": "expired" if expired else row.level,
        "expires_at": row.expires_at,
        "connected": fed.channel_for(row.peer_id) is not None,
        "mirrored_at": row.items_seen_at or row.seen_at,
        "untrusted_name": row.name,
        "untrusted_host": peer.name,
        "untrusted_description": row.description,
        "items_total": len(mirrored),
        "items": items,
        "next_cursor": str(nxt) if nxt < len(mirrored) else None,
    }


def _offers(fed, origin: artifact_store.Origin, peers: dict) -> list[dict]:
    """This session's own recent offers to peers' repositories (its artifacts'), newest first."""
    if fed is None:
        return []
    from .federation import repo_outbox

    out: list[dict] = []
    for row in fed.store.list_outbox()[:OFFERS_SCANNED]:
        if artifact_store.owned(row["artifact_id"], origin) is not True:
            continue
        v = repo_outbox.view(row)
        mirror = fed.store.get_remote_repo(row["peer_id"], row["repo_id"])
        peer = peers.get(row["peer_id"])
        out.append(
            {
                "repository_id": row["repo_id"],
                "untrusted_repository_name": None if mirror is None else mirror.name,
                "untrusted_host": None if peer is None else peer.name,
                "artifact_id": v["artifact_id"],
                "artifact_revision": v["artifact_rev"],
                "state": v["state"],
                "message": v["message"],
                "item": v["result_item"] or v["item_id"],
                "revision": v["result_rev"],
                "created_at": v["created_at"],
            }
        )
        if len(out) >= OFFERS_SHOWN:
            break
    return out


def _size(reply: dict) -> int:
    return len(json.dumps(reply))


def _fit(reply: dict, offset: int) -> dict:
    """Trim ``reply`` to :data:`REPLY_BUDGET`: whole repositories from the end first (the overview
    then says ``more_repositories``), then the last repository's items (its ``next_cursor`` then
    pages on from the first item dropped), then the offers."""
    entries = reply["repositories"]
    while _size(reply) > REPLY_BUDGET and len(entries) > 1:
        entries.pop()
        reply["more_repositories"] = True
    if entries and _size(reply) > REPLY_BUDGET:
        last = entries[-1]
        start = offset if len(entries) == 1 else 0
        while _size(reply) > REPLY_BUDGET and last["items"]:
            last["items"].pop()
            last["next_cursor"] = str(start + len(last["items"]))
    while _size(reply) > REPLY_BUDGET and reply["offers"]:
        reply["offers"].pop()
    return reply


def repo_list(fed, origin: artifact_store.Origin, args: object) -> dict:
    """Every repository this session can name (hosted here, then mirrored from peers), each with
    its first items; or ONE repository's page when ``repository`` is given. Blocking."""
    args = args if isinstance(args, dict) else {}
    offset = _cursor(args.get("cursor"))
    peers = _peers(fed)
    if args.get("repository") is not None:
        t = resolve(fed, args.get("repository"))
        if t.where == "here":
            entry = _local_entry(repo_store.get(t.repo_id) or {}, offset, PAGE_ITEMS)
        else:
            row = fed.store.get_remote_repo(t.peer_id, t.repo_id)
            if row is None:
                raise Refused("unknown_repository")
            entry = _peer_entry(fed, row, peers[t.peer_id], offset, PAGE_ITEMS)
        return _fit(
            {"ok": True, "repositories": [entry], "offers": _offers(fed, origin, peers)}, offset
        )
    if offset:
        raise Refused("bad_request")  # a cursor pages ONE repository's items
    local = repo_store.list_repos()
    mirrors = _mirrors(fed, peers)
    shown = REPOS_SHOWN
    entries = [_local_entry(r, 0, OVERVIEW_ITEMS) for r in local[:shown]]
    entries += [
        _peer_entry(fed, r, peers[r.peer_id], 0, OVERVIEW_ITEMS)
        for r in mirrors[: max(0, shown - len(entries))]
    ]
    return _fit(
        {
            "ok": True,
            "repositories": entries,
            "more_repositories": len(local) + len(mirrors) > len(entries),
            "offers": _offers(fed, origin, peers),
        },
        0,
    )


# ── repo_fetch ────────────────────────────────────────────────────────
def _folder_name(t: Target) -> str:
    """``<name>`` for a repository hosted here; ``<name>@peer-<8 hex>`` for a peer's, the hex from
    that peer's key-derived id: a peer can neither share a folder with a repository hosted here
    (and pre-occupy one of its item folders) nor with another peer's."""
    name = t.name if repo_store.NAME_RE.fullmatch(t.name) else t.repo_id
    if t.where == "here":
        return name
    return f"{name}@peer-{hashlib.sha256(str(t.peer_id).encode()).hexdigest()[:8]}"


def _relative(t: Target, item_id: str, rev: int) -> str:
    return f"{FOLDER}/{_folder_name(t)}/{item_id}@r{rev}"


def _destination(origin: artifact_store.Origin, rel: str, paths: Iterable[str] = ()) -> str:
    """The session's real working directory, once the new folder AND every destination under it
    (each of ``paths``, and each folder on the way to it) are proven inside its boundary. An
    exclusion may lie below an allowed folder, so allowing the folder proves nothing about what
    goes in it. ``paths`` are already `artifact_store._rel_ok`, and everything under the folder is
    created fresh without following a link, so the joined name is the path written."""
    real_cwd = os.path.realpath(origin.cwd)
    b = artifact_store.session_boundary(origin.cwd, origin.session_key)
    top = os.path.join(real_cwd, rel)
    if not os.path.isdir(real_cwd) or not mission_shelf.path_allowed(top, b):
        raise Refused("fetch_outside")
    seen: set[str] = set()
    for path in paths:
        parts = path.split("/")
        for n in range(1, len(parts) + 1):
            sub = "/".join(parts[:n])
            if sub in seen:
                continue
            seen.add(sub)
            if not mission_shelf.path_allowed(os.path.join(top, sub), b):
                raise Refused("fetch_outside", f"{rel}/{sub}")
    return real_cwd


def precheck(origin: artifact_store.Origin, rel: str) -> None:
    """Refuse early (before a long copy) what the write would refuse. Blocking; not binding:
    :func:`write_folder` proves every rule again on the descriptors it writes through."""
    real_cwd = _destination(origin, rel)
    top, repo_dir, _leaf = rel.split("/")
    for part in (top, f"{top}/{repo_dir}"):
        if os.path.islink(os.path.join(real_cwd, part)):
            raise Refused("fetch_symlink", part)
    if os.path.lexists(os.path.join(real_cwd, rel)):
        raise Refused("fetch_exists", rel)


_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def _subdir(parent_fd: int, name: str, shown: str, created: list | None = None) -> int:
    """Open (creating when ``created`` is given) a directory under ``parent_fd``, never through
    a symbolic link."""
    if created is not None:
        try:
            os.mkdir(name, 0o755, dir_fd=parent_fd)
            created.append((parent_fd, name, True))
        except FileExistsError:
            pass
    try:
        return os.open(name, _DIR_FLAGS, dir_fd=parent_fd)
    except OSError as exc:
        if exc.errno not in (errno.ELOOP, errno.ENOTDIR):
            raise
        # A link refuses as ELOOP or ENOTDIR (with O_DIRECTORY): say which it was.
        try:
            link = stat.S_ISLNK(os.stat(name, dir_fd=parent_fd, follow_symlinks=False).st_mode)
        except OSError:
            link = False
        raise Refused("fetch_symlink" if link else "fetch_exists", shown) from None


def _copy_blob(dst_fd: int, sha: str, size: int) -> None:
    try:
        src = os.open(artifact_store._blob_path(sha), os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise Refused("store_unavailable") from None
    digest, done = hashlib.sha256(), 0
    try:
        while chunk := os.read(src, CHUNK):
            digest.update(chunk)
            done += len(chunk)
            if done > size:
                break
            view = memoryview(chunk)
            while view:
                view = view[os.write(dst_fd, view) :]
    finally:
        os.close(src)
    if done != size or digest.hexdigest() != sha:
        raise Refused("store_unavailable")


def write_folder(origin: artifact_store.Origin, rel: str, manifest: dict) -> dict:
    """Write one revision's files into the NEW folder ``rel`` under the session's working
    directory (see the module doc). Returns ``{path, files, bytes}``. Blocking."""
    for path in manifest:
        if not isinstance(path, str) or not artifact_store._rel_ok(path):
            raise Refused("bad_name", path)
    real_cwd = _destination(origin, rel, manifest)
    top, repo_dir, leaf = rel.split("/")
    fds: list[int] = []
    created: list[tuple[int, str, bool]] = []
    ok = False
    try:
        base = os.open(real_cwd, _DIR_FLAGS)
        fds.append(base)
        # The boundary was proven on the path; prove it again on what was opened, so an ancestor
        # swapped for a link in between is caught.
        with contextlib.suppress(OSError):
            if os.path.realpath(f"/proc/self/fd/{base}") != real_cwd:
                raise Refused("fetch_outside")
        top_fd = _subdir(base, top, top, [])
        fds.append(top_fd)
        repo_fd = _subdir(top_fd, repo_dir, f"{top}/{repo_dir}", [])
        fds.append(repo_fd)
        try:
            os.mkdir(leaf, 0o755, dir_fd=repo_fd)
        except FileExistsError:
            raise Refused("fetch_exists", rel) from None
        created.append((repo_fd, leaf, True))
        leaf_fd = _subdir(repo_fd, leaf, rel)
        fds.append(leaf_fd)
        dirs: dict[str, int] = {"": leaf_fd}
        total = 0
        for path, meta in sorted(manifest.items()):
            *parents, name = path.split("/")
            here = ""
            for part in parents:
                key = f"{here}{part}/"
                if key not in dirs:
                    fd = _subdir(dirs[here], part, f"{rel}/{key[:-1]}", created)
                    fds.append(fd)
                    dirs[key] = fd
                here = key
            try:
                out = os.open(
                    name,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o644,
                    dir_fd=dirs[here],
                )
            except FileExistsError:
                raise Refused("bad_name", path) from None
            created.append((dirs[here], name, False))
            try:
                os.fchmod(out, 0o644)  # whatever the umask: readable, never executable
                _copy_blob(out, meta["sha256"], int(meta["size"]))
            finally:
                os.close(out)
            total += int(meta["size"])
        ok = True
        return {"path": os.path.join(real_cwd, rel), "files": len(manifest), "bytes": total}
    finally:
        if not ok:
            # Only what THIS call created, newest first, through the descriptors it holds.
            for parent, name, is_dir in reversed(created):
                with contextlib.suppress(OSError):
                    if is_dir:
                        os.rmdir(name, dir_fd=parent)
                    else:
                        os.unlink(name, dir_fd=parent)
        for fd in reversed(fds):
            with contextlib.suppress(OSError):
                os.close(fd)


def _local_revision(t: Target, item_id: str, rev: int | None) -> tuple[int, dict]:
    try:
        item, row = repo_store._item_revision(item_id, rev)
    except artifact_store.NotServed:
        raise Refused("unknown_item") from None
    if item["repo_id"] != t.repo_id:
        raise Refused("unknown_item")
    return int(row["n"]), json.loads(row["manifest"])


def _mirror_latest(fed, t: Target, item_id: str) -> int:
    for i in fed.store.list_remote_repo_items(t.peer_id, t.repo_id):
        if i["item_id"] == item_id:
            return int(i["revision"])
    raise Refused("unknown_item")


async def repo_fetch(fed, origin: artifact_store.Origin, args: object) -> dict:
    """Write one item revision of a repository into the session's working directory."""
    from .federation import repo_remote

    if not isinstance(args, dict):
        raise Refused("bad_request")
    item_id, rev = args.get("item"), args.get("rev")
    if not isinstance(item_id, str) or not artifact_store.ID_RE.fullmatch(item_id):
        raise Refused("unknown_item")
    if rev is not None and (type(rev) is not int or rev < 1):
        raise Refused("bad_request")
    t = await asyncio.to_thread(resolve, fed, args.get("repository"))
    done = {"repository": t.repo_id, "where": t.where, "item": item_id}
    if t.where == "here":
        n, manifest = await asyncio.to_thread(_local_revision, t, item_id, rev)
        rel = _relative(t, item_id, n)
        await asyncio.to_thread(precheck, origin, rel)
        out = await asyncio.to_thread(write_folder, origin, rel, manifest)
        return {"ok": True, "state": "done", **done, "rev": n, "folder": rel, **out}
    n = rev if rev is not None else await asyncio.to_thread(_mirror_latest, fed, t, item_id)
    rel = _relative(t, item_id, n)
    await asyncio.to_thread(precheck, origin, rel)
    try:
        view = await repo_remote.ensure_copy(fed, t.peer_id, t.repo_id, item_id, n)
    except repo_remote.CopyFailed as exc:
        raise Refused(COPY_REFUSAL.get(exc.code, "copy_failed")) from None
    deadline = time.monotonic() + FETCH_WAIT_S
    while view.get("state") == "copying" and time.monotonic() < deadline:
        await asyncio.sleep(POLL_S)
        copy = repo_remote.copy_in_flight(fed, t.peer_id, t.repo_id, item_id, n)
        if copy is None:
            break
        view = {**(repo_remote._copy_view(copy) or {}), "rev": n}
    if view.get("state") == "copying":
        return {
            "ok": True,
            "state": "copying",
            **done,
            "rev": n,
            "done_bytes": view.get("done_bytes", 0),
            "total_bytes": view.get("total_bytes", 0),
        }
    if view.get("state") != "done" or not view.get("artifact_id"):
        raise Refused(COPY_REFUSAL.get(view.get("error") or "", "copy_failed"))
    try:
        src = await asyncio.to_thread(artifact_store.offer_source, view["artifact_id"], None)
    except artifact_store.ArtifactRefused:
        raise Refused("copy_failed") from None
    out = await asyncio.to_thread(write_folder, origin, rel, src["manifest"])
    return {"ok": True, "state": "done", **done, "rev": n, "folder": rel, **out}


# ── publishing into a peer's repository ───────────────────────────────
def prior_item(fed, t: Target, artifact_id: str) -> str | None:
    """The item an earlier offer of this artifact to this repository fed, newest first. Blocking."""
    for row in fed.store.list_outbox(peer_id=t.peer_id, repo_id=t.repo_id):
        if row["artifact_id"] == artifact_id and (row["result_item"] or row["item_id"]):
            return row["result_item"] or row["item_id"]
    return None


async def offer(fed, t: Target, artifact_id: str, revision: int) -> dict:
    """Offer a just-published revision to a peer's repository (P3's outbox). Waits for the host's
    first answer at most :data:`OFFER_WAIT_S`; the offer goes on either way."""
    from .federation import repo_outbox

    item_id = await asyncio.to_thread(prior_item, fed, t, artifact_id)
    task = fed.own(
        repo_outbox.offer_artifact(fed, t.peer_id, t.repo_id, artifact_id, revision, item_id)
    )
    task.add_done_callback(lambda done: done.cancelled() or done.exception())
    finished, _ = await asyncio.wait({task}, timeout=OFFER_WAIT_S)
    head = {"repository": t.repo_id, "untrusted_name": t.name, "untrusted_host": t.host}
    if not finished:
        return {**head, "state": "sending", "message": None, "item": item_id, "revision": None}
    try:
        v = task.result()
    except repo_outbox.OfferError as exc:
        code = OFFER_REFUSAL.get(exc.code, "bad_request")
        return {**head, "state": "not_sent", "code": code, "item": item_id, "revision": None}
    except Exception:  # noqa: BLE001 — the publish here succeeded; only the offer failed
        log.warning("artifacts: offering to a peer's repository failed", exc_info=True)
        return {
            **head,
            "state": "not_sent",
            "code": "unavailable",
            "item": item_id,
            "revision": None,
        }
    return {
        **head,
        "state": v["state"],
        "message": v["message"],
        "item": v["result_item"] or v["item_id"],
        "revision": v["result_rev"],
    }
