"""Library items a peer shares with this instance, the RECEIVING side (#2128 P1).

The owner is authoritative; this side keeps a **mirror**: each shared item, and each item of its
dependency closure, as an ordinary local item under a reserved, namespaced id
(``library_ids``), recorded in the mirror map (``library_mirror_items``). Mirrors are read-only
here: only this module writes them, and only from a verified update.

* **Catch-up** (:func:`catch_up`): on every connect, on the owner's ``library.changed`` hint and
  every :data:`CATCH_UP_EVERY_S`, read every page of ``library.list``. A complete list replaces
  what is known (``Store.swap_library_mirrors``): a grant the owner no longer lists is detached,
  and a grant whose content revision is new is fetched.
* **Transfers** (:func:`fetch`): chunked ``library.fetch`` calls bound to ONE ``(content,
  digest)``; ``stale`` restarts from a new listing and two revisions are never assembled. At most
  one transfer per peer at a time, :data:`TRANSFERS_MAX` in all and :data:`BUFFERED_MAX` bytes
  held in all; a transfer that makes no progress for :data:`TRANSFER_IDLE_S` is dropped. The
  32 MiB bundle bound holds per transfer. Transfers live in memory: a restart drops them and the
  next catch-up starts again from offset 0.
* **Staging, not applying** (:func:`stage`): the assembled file must hash to the digest every
  chunk named and pass the share-bundle verifier and every per-kind validator; then it is
  planned (every owner item gets its mirror id, references inside the closure are rewritten to
  the same peer's mirror ids) and recorded as ONE waiting update per grant, the bytes beside the
  store. A newer update replaces a waiting one. Nothing an agent reads changes until it is
  applied: in review mode (the default) when the operator accepts its digest, under the opt-in
  auto-apply at once, unless it changes a revision something here pins.
* **Applying one closure** (:func:`apply`): under the mirror gate (``library_gate``, exclusive:
  a launch reading a mirror waits) and the per-peer closure lock. Before the FIRST write: every
  mirror still holds the revision the update was staged on (else it is staged again, never
  overwritten), and every local consumer pinning a revision the update changes is found
  (:func:`pinned_dependents`), inside the closure or outside it. Then each write is journalled
  first (the mirror's previous bytes and revision) and done through its store's own
  compare-and-swap path. A failure part-way restores every written mirror from the journal; a
  crash leaves the journal for :func:`recover`, which rolls it back before federation serves.
  The commit record is one transaction (``Store.commit_library_apply``).
* **Detach** (a revoke, an unpairing, *Stop syncing*): the store keeps every copy under its id
  as an ordinary local item marked *no longer shared*, and removes it from the mirror map.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import difflib
import hashlib
import json
import logging
import math
import os
import secrets
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from .. import specialists_store
from ..gallery import skills as skill_library
from ..playbooks import store as playbook_store
from ..sharebundle import format as fmt
from ..sharebundle import kinds as bundle_kinds
from . import channel as ch
from . import grants, library, library_gate, library_ids, store

log = logging.getLogger(__name__)

CATCH_UP_EVERY_S = 300.0
CATCH_UP_MIN_GAP_S = 1.0
LIST_CALL_TIMEOUT_S = ch.CALL_TIMEOUT_S
FETCH_CALL_TIMEOUT_S = ch.CALL_TIMEOUT_S
LIST_PAGES_MAX = 10
#: Transfers in flight in this process, and the bytes they hold, in all.
TRANSFERS_MAX = 4
BUFFERED_MAX = 96 * 1024 * 1024
#: A transfer that makes no progress for this long is dropped.
TRANSFER_IDLE_S = 120.0
#: How many times one catch-up starts a grant's transfer again after ``stale``.
RESTARTS_MAX = 3
STAGED_DIR = "library-staged"
STAGED_BYTES_MAX = 256 * 1024 * 1024
#: A staged file no row names is removed once it is this old (never one just written).
ORPHAN_AGE_S = 60.0
#: The diff shown for one file in the review, at most.
DIFF_LINES_MAX = 400
DIFF_CHARS_MAX = 64 * 1024
#: The plain fields of a ``library.list`` entry.
_ENTRY_KEYS = frozenset(
    {"grant_id", "revision", "kind", "level", "expires_at", "id", "title", "content", "size"}
)


class SyncError(Exception):
    """A receiving-side refusal with an HTTP status (the routes answer it)."""

    def __init__(self, code: str, detail: str, status: int = 409) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.status = status


class Refused(Exception):
    """An update this side will not stage (malformed, tampered, oversized, not valid here)."""


#: A test seam: called after each mirror write of an apply with ``(kind, local_id)``. Nothing
#: in the app sets it.
_after_write = None


# ── list ──────────────────────────────────────────────────────────────
def _entry(raw: object) -> dict | None:
    """One ``library.list`` entry, checked field by field; ``None`` for an entry this build does
    not take (an unknown kind or level: skipped, never guessed); :class:`Refused` for a
    malformed one (the whole list is refused then, and nothing changes)."""
    if not isinstance(raw, dict):
        raise Refused("an entry is not an object")
    entry = {k: v for k, v in raw.items() if k in _ENTRY_KEYS or k == "unavailable"}
    gid, rev = entry.get("grant_id"), entry.get("revision")
    if not grants.valid_grant_id(gid) or not grants.valid_revision(rev):
        raise Refused("a grant reference is malformed")
    kind, level = entry.get("kind"), entry.get("level")
    if not isinstance(kind, str) or not isinstance(level, str):
        raise Refused("a kind or level is malformed")
    if kind not in library.KINDS or level not in library.LEVELS:
        return None
    expires = entry.get("expires_at")
    if expires is not None and (
        isinstance(expires, bool)
        or not isinstance(expires, int | float)
        or not math.isfinite(expires)
        or expires <= 0
    ):
        raise Refused("an expiry is malformed")
    if entry.get("unavailable") is True:
        return {"grant_id": gid, "revision": rev, "kind": kind, "level": level, "unavailable": True}
    item_id, title = entry.get("id"), entry.get("title")
    content, size = entry.get("content"), entry.get("size")
    if not isinstance(item_id, str) or not bundle_kinds.id_ok(kind, item_id):
        raise Refused("an item id is malformed")
    if (
        not isinstance(title, str)
        or len(title) > library.TITLE_MAX
        or fmt._CONTROL.search(title)
        or not fmt._utf8(title)
    ):
        raise Refused("a title is malformed")
    if not library.valid_content(content):
        raise Refused("a content revision is malformed")
    if type(size) is not int or not 0 < size <= fmt.MAX_BUNDLE_BYTES:
        raise Refused("a size is malformed")
    return {
        "grant_id": gid,
        "revision": rev,
        "kind": kind,
        "level": level,
        "expires_at": expires,
        "id": item_id,
        "title": title,
        "content": content,
        "size": size,
    }


async def _list_all(channel: ch.Channel) -> list[dict] | None:
    """Every page of the owner's ``library.list``, all of one generation, or ``None`` (a failed
    or malformed page changes nothing)."""
    for _attempt in range(3):
        entries: list[dict] = []
        after, generation = None, None
        for _page in range(LIST_PAGES_MAX):
            args: dict = {"limit": library.LIST_LIMIT_MAX}
            if after is not None:
                args["after"] = after
            try:
                page = await channel.call("library.list", args, timeout=LIST_CALL_TIMEOUT_S)
            except ch.CallError as exc:
                log.info("federation library: the owner's list did not answer (%s)", exc.code)
                return None
            if not isinstance(page, dict) or not isinstance(page.get("grants"), list):
                return None
            gen = page.get("generation")
            if type(gen) is not int or (generation is not None and gen != generation):
                break
            generation = gen
            try:
                for raw in page["grants"]:
                    cleaned = _entry(raw)
                    if cleaned is not None:
                        entries.append(cleaned)
            except Refused as exc:
                log.warning("federation library: the owner's list was refused (%s)", exc)
                return None
            nxt = page.get("next")
            if nxt is None:
                if len(entries) > library.GRANTS_PER_PEER_MAX:
                    return None
                return entries
            if not grants.valid_grant_id(nxt) or (after is not None and nxt <= after):
                return None
            after = nxt
        else:
            return None
    return None


# ── transfers ─────────────────────────────────────────────────────────
@dataclass
class _Transfers:
    """The bound on assembly in this process."""

    lock: threading.Lock
    peers: set[str]
    count: int = 0
    buffered: int = 0


_TRANSFERS = _Transfers(threading.Lock(), set())


@contextlib.contextmanager
def _transfer_slot(peer_id: str, size: int):
    with _TRANSFERS.lock:
        if (
            peer_id in _TRANSFERS.peers
            or _TRANSFERS.count >= TRANSFERS_MAX
            or _TRANSFERS.buffered + size > BUFFERED_MAX
        ):
            raise Refused("no room for another transfer right now")
        _TRANSFERS.peers.add(peer_id)
        _TRANSFERS.count += 1
        _TRANSFERS.buffered += size
    try:
        yield
    finally:
        with _TRANSFERS.lock:
            _TRANSFERS.peers.discard(peer_id)
            _TRANSFERS.count -= 1
            _TRANSFERS.buffered -= size


class Stale(Exception):
    """The owner's item moved during the transfer: list again and start from the new one."""


async def fetch(
    channel: ch.Channel, peer_id: str, mirror: store.LibraryMirror, size: int
) -> tuple[bytes, str] | None:
    """The whole bundle of ``mirror``'s listed content revision, and its digest; ``None`` when
    the owner refused (``no_grant``: the next complete list decides) or the transfer failed.
    :class:`Stale` when the owner's item changed. :class:`Refused` for a chunk that doesn't fit
    what the first one said, or a file that does not hash to its digest: nothing is staged."""
    if type(size) is not int or not 0 < size <= fmt.MAX_BUNDLE_BYTES:
        raise Refused("the listed size is not a bundle's")
    with _transfer_slot(peer_id, size):
        buf = bytearray()
        digest: str | None = None
        last = time.monotonic()
        while len(buf) < size:
            if time.monotonic() - last > TRANSFER_IDLE_S:
                log.info("federation library: a transfer made no progress and was dropped")
                return None
            args = {
                "grant_id": mirror.grant_id,
                "revision": mirror.grant_revision,
                "content": mirror.content,
                "offset": len(buf),
            }
            if digest is not None:
                args["digest"] = digest
            try:
                got = await channel.call("library.fetch", args, timeout=FETCH_CALL_TIMEOUT_S)
            except ch.CallError as exc:
                if exc.code == library.STALE:
                    raise Stale() from None
                log.info("federation library: a chunk was not answered (%s)", exc.code)
                return None
            part = _chunk(got, mirror.content, digest, size, len(buf))
            digest = got["digest"]
            buf += part
            last = time.monotonic()
        if hashlib.sha256(bytes(buf)).hexdigest() != digest:
            raise Refused("the assembled file does not match its digest")
        return bytes(buf), digest  # type: ignore[return-value]


def _chunk(got: object, content: str, digest: str | None, size: int, offset: int) -> bytes:
    if not isinstance(got, dict) or set(got) != {"content", "digest", "size", "offset", "data"}:
        raise Refused("a chunk is malformed")
    if got["content"] != content or got["offset"] != offset or got["size"] != size:
        raise Refused("a chunk does not belong to this transfer")
    if not library.valid_content(got["digest"]) or (digest is not None and got["digest"] != digest):
        raise Refused("a chunk names another file")
    raw = got["data"]
    if not isinstance(raw, str) or len(raw) > 4 * (library.CHUNK_BYTES // 3 + 3):
        raise Refused("a chunk is oversized")
    try:
        part = base64.b64decode(raw.encode("ascii"), validate=True)
    except (binascii.Error, UnicodeEncodeError, ValueError):
        raise Refused("a chunk is not base64") from None
    if not part or offset + len(part) > size:
        raise Refused("a chunk runs past the file")
    return part


# ── staged bytes on disk ──────────────────────────────────────────────
def _staged_dir(st: store.Store) -> Path:
    d = st.directory / STAGED_DIR
    with contextlib.suppress(FileExistsError):
        os.mkdir(d, 0o700)
    return d


def _staged_path(st: store.Store, digest: str) -> Path:
    if not library.valid_content(digest):
        raise Refused("not a digest")
    return _staged_dir(st) / f"{digest}{fmt.SUFFIX}"


def _write_staged(st: store.Store, digest: str, data: bytes) -> None:
    path = _staged_path(st, digest)
    if path.exists():
        return
    used = sum(p.stat().st_size for p in _staged_dir(st).iterdir() if p.is_file())
    if used + len(data) > STAGED_BYTES_MAX:
        raise Refused("the space for waiting updates is full; review the waiting ones")
    tmp = path.with_name(f".{digest}-{secrets.token_hex(4)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _read_staged(st: store.Store, staged: store.LibraryStaged) -> bytes:
    try:
        data = _staged_path(st, staged.digest).read_bytes()
    except OSError:
        raise SyncError(
            "gone", "the waiting update's file is missing; it will be fetched again"
        ) from None
    if hashlib.sha256(data).hexdigest() != staged.digest:
        raise SyncError("gone", "the waiting update's file is damaged; it will be fetched again")
    return data


def sweep_staged(st: store.Store) -> None:
    """Remove staged files no waiting update names (never one written in the last minute)."""
    d = st.directory / STAGED_DIR
    if not d.exists():
        return
    named = {f"{s.digest}{fmt.SUFFIX}" for s in st.library_staged_all()}
    now = time.time()
    for p in d.iterdir():
        try:
            if p.name not in named and now - p.lstat().st_mtime > ORPHAN_AGE_S:
                p.unlink()
        except OSError:
            continue


# ── the plan: owner items -> mirror ids, references rewritten ─────────
@dataclass
class PlanItem:
    kind: str
    owner_id: str
    owner_revision: str
    title: str
    local_id: str
    files: dict[str, bytes]
    revision: str


_ORDER = {"skill": 0, "playbook": 1}


def _free(kind: str, local_id: str) -> bool:
    """Whether no item of ``kind`` holds ``local_id`` here, in any source. One id is read, not
    the whole store (a first sync of 200 shares would otherwise list it 200 times)."""
    try:
        return bundle_kinds.at(kind, local_id) is None
    except Exception:  # noqa: BLE001 — an id that can't be read is taken, never planned into
        return False


def plan(st: store.Store, peer_id: str, mirror: store.LibraryMirror, bundle: fmt.Bundle) -> list:
    """Every item of ``bundle`` as a write into its mirror, dependencies first. :class:`Refused`
    for anything this build can't mirror. Blocking."""
    by_key = {i.key: i for i in bundle.items}
    if f"{mirror.item_kind}:{mirror.owner_item_id}" not in by_key:
        raise Refused("the file does not carry the shared item")
    carried_skills = {i.id for i in bundle.items if i.kind == "skill"}
    for item in bundle.items:
        if item.kind not in library.KINDS:
            raise Refused(f"a {item.kind} can't be mirrored by this build")
        try:
            needs = bundle_kinds.validate(item.kind, item.id, item.files)
        except bundle_kinds.ItemRefused as exc:
            raise Refused(f"{item.kind} {item.id}: {exc}") from None
        if item.kind == "playbook":
            wanted = {f"skill:{s}" for s in needs if s in carried_skills}
            if set(item.depends_on) != wanted:
                raise Refused(f"playbook {item.id}: its dependencies don't match its role skills")
        elif item.depends_on:
            raise Refused(f"{item.kind} {item.id} carries dependencies it can't have")
    mapped = {
        (m["item_kind"], m["owner_item_id"]): m["local_id"]
        for m in st.library_mirror_items(peer_id)
    }
    taken_by_map = {(m["item_kind"], m["local_id"]) for m in st.library_mirror_items()}
    out: list[PlanItem] = []
    skill_ids: dict[str, str] = {}
    for item in sorted(bundle.items, key=lambda i: (_ORDER[i.kind], i.index)):
        local = mapped.get((item.kind, item.id))
        if local is None:
            for attempt in range(64):
                cand = library_ids.mirror_id(item.kind, peer_id, item.id, attempt)
                if (item.kind, cand) not in taken_by_map and _free(item.kind, cand):
                    local = cand
                    break
            if local is None:  # pragma: no cover — 64 occupied digests
                raise Refused(f"no free id for the mirror of {item.kind} {item.id}")
            taken_by_map.add((item.kind, local))
        if item.kind == "skill":
            skill_ids[item.id] = local
            files = dict(item.files)
        else:
            try:
                files = bundle_kinds.rewrite(item.kind, item.id, local, item.files, skill_ids)
            except bundle_kinds.ItemRefused as exc:
                raise Refused(f"{item.kind} {item.id}: {exc}") from None
        out.append(
            PlanItem(
                kind=item.kind,
                owner_id=item.id,
                owner_revision=item.revision,
                title=item.title,
                local_id=local,
                files=files,
                revision=fmt.tree_digest(files),
            )
        )
    return out


def _at(kind: str, local_id: str) -> str | None:
    """The revision at ``local_id`` now, ``None`` when nothing is there."""
    got = bundle_kinds.at(kind, local_id)
    if got == "unavailable":
        raise SyncError("unavailable", f"the {kind} {local_id} can't be read right now", 503)
    return got


def _files_at(kind: str, local_id: str) -> dict[str, bytes] | None:
    try:
        return bundle_kinds.export(kind, local_id)["files"]
    except (playbook_store.NotFound, bundle_kinds.ItemRefused):
        return None


# ── pins ──────────────────────────────────────────────────────────────
def pinned_dependents(items: list[PlanItem], current: dict[tuple[str, str], str | None]) -> list:
    """Every local consumer that pins a revision this update CHANGES, found before the first
    write: each live specialist whose current version pins one of the closure's skills at a
    revision other than the one the update writes, whether or not it is in this share (a
    specialist never is, in P1). The re-save / re-approval path then decides; nothing runs new
    bytes under an old pin (``skill_bundles`` proves every pin at launch). A pool that can't be
    read is reported as one dependent, so an auto-apply waits for review."""
    changed = {
        it.local_id: it.revision
        for it in items
        if it.kind == "skill" and current.get((it.kind, it.local_id)) != it.revision
    }
    if not changed:
        return []
    try:
        pool = specialists_store.list_all()
    except Exception:  # noqa: BLE001 — unknown pins hold the update for review
        return [{"kind": "specialist", "id": "", "title": "(the specialists can't be read)"}]
    out = []
    for spec in pool:
        if spec.get("archived"):
            continue
        current_version = spec.get("current") or {}
        pins = [
            p["id"]
            for p in current_version.get("skills") or []
            if isinstance(p, dict)
            and p.get("id") in changed
            and p.get("revision") != changed[p.get("id")]
        ]
        if pins:
            out.append(
                {
                    "kind": "specialist",
                    "id": spec["id"],
                    "title": str(current_version.get("title") or spec["id"])[:200],
                    "version": current_version.get("version"),
                    "skills": pins,
                    "in_share": False,
                }
            )
    return out


# ── staging ───────────────────────────────────────────────────────────
def _current(items: list[PlanItem]) -> dict[tuple[str, str], str | None]:
    return {(it.kind, it.local_id): _at(it.kind, it.local_id) for it in items}


def _base_doc(current: dict[tuple[str, str], str | None]) -> dict:
    return {f"{k}:{i}": rev for (k, i), rev in current.items()}


def stage_bytes(st: store.Store, peer_id: str, mirror: store.LibraryMirror, data: bytes) -> str:
    """Verify, plan and record ``data`` as the waiting update of ``mirror``. Returns its digest.
    :class:`Refused` (nothing staged) for a file the verifier or a validator refuses, or one
    that is not the listed content revision. Blocking."""
    try:
        bundle = fmt.read(data)
    except fmt.Refused as exc:
        raise Refused(f"the file was refused: {exc.detail}") from None
    if library.content_of(bundle) != mirror.content:
        raise Refused("the file is not the content revision the owner listed")
    items = plan(st, peer_id, mirror, bundle)
    current = _current(items)
    digest = bundle.digest
    _write_staged(st, digest, data)
    if not st.stage_library_update(
        peer_id=peer_id,
        grant_id=mirror.grant_id,
        content=mirror.content,  # type: ignore[arg-type]
        digest=digest,
        size=len(data),
        base=_base_doc(current),
    ):
        raise Refused("the share ended while its update was being staged")
    return digest


# ── applying ──────────────────────────────────────────────────────────
class Held(SyncError):
    """The update changes something pinned here: it waits for the operator's review."""

    def __init__(self, pinned: list[dict]) -> None:
        super().__init__("pinned", "this update changes a pinned revision; review it", 409)
        self.pinned = pinned


def _payload(kind: str, files: dict[str, bytes]) -> dict:
    if kind == "skill":
        try:
            return {path: data.decode("utf-8") for path, data in files.items()}
        except UnicodeDecodeError:
            raise Refused("a skill holds UTF-8 text files only") from None
    out: dict = {}
    for path, data in files.items():
        try:
            out[path] = data.decode("utf-8")
        except UnicodeDecodeError:
            out[path] = {"base64": base64.b64encode(data).decode("ascii")}
    return out


def _write(kind: str, local_id: str, previous: str | None, files: dict[str, bytes]) -> None:
    """One mirror write through its store's own compare-and-swap path."""
    payload = _payload(kind, files)
    if kind == "skill":
        if previous is None:
            skill_library.save(local_id, payload, mirror=True)
        else:
            skill_library.replace_mirror(local_id, previous, payload)
    elif previous is None:
        playbook_store.create_playbook(payload, _mirror=True)
    else:
        playbook_store.update_playbook(local_id, previous, payload, _mirror=True)


def _remove(kind: str, local_id: str, expect: str) -> None:
    if kind == "skill":
        skill_library.remove_mirror(local_id, expect)
    else:
        playbook_store.delete_playbook(local_id, expect, _mirror=True)


def _encode_files(files: dict[str, bytes]) -> bytes:
    return json.dumps(
        {p: base64.b64encode(d).decode("ascii") for p, d in sorted(files.items())},
        separators=(",", ":"),
    ).encode("ascii")


def _decode_files(blob: bytes) -> dict[str, bytes]:
    doc = json.loads(blob.decode("ascii"))
    return {p: base64.b64decode(d) for p, d in doc.items()}


def rollback(st: store.Store, journal: list[dict]) -> None:
    """Restore every mirror the journal says was written, newest first. A mirror that holds
    neither what was written nor what was there before was changed by something else and is
    left alone (logged). Raises when a restore itself fails: the journal then stays for the next
    attempt."""
    for row in reversed(journal):
        kind, local_id = row["item_kind"], row["local_id"]
        now = _at(kind, local_id)
        if now == row["previous_revision"]:
            continue  # this write never landed
        if now != row["written_revision"]:
            log.warning(
                "federation library: %s %s changed during a failed apply; left as it is",
                kind,
                local_id,
            )
            continue
        if row["previous"] is None:
            _remove(kind, local_id, row["written_revision"])
        else:
            _write(kind, local_id, row["written_revision"], _decode_files(row["previous"]))


class Blocked(SyncError):
    """A failed apply could not be rolled back: mirror readers and further applies stay
    refused (the gate's marker) until :func:`recover` succeeds."""

    def __init__(self) -> None:
        super().__init__(
            "blocked",
            "a shared update could not be undone; shared items stay unavailable until it is",
            503,
        )


def _eligible(
    st: store.Store, peer_id: str, grant_id: str, digest: str, *, reviewed: bool
) -> tuple[store.LibraryStaged, store.LibraryMirror]:
    """What the apply may act on RIGHT NOW: the update named by ``digest`` is still the one
    waiting, the share is still shared, and an automatic apply is still allowed. Read inside
    the gate; the commit transaction checks the same again (`Store.commit_library_apply`)."""
    staged = st.library_staged(peer_id, grant_id)
    if staged is None or staged.digest != digest:
        raise SyncError("gone", "that update is no longer waiting")
    mirror = st.library_mirror(peer_id, grant_id)
    if mirror is None or mirror.state != "shared":
        raise SyncError("gone", "this item is no longer shared")
    if not reviewed and mirror.apply_mode != "auto":
        raise SyncError("review", "this share's updates wait for review")
    return staged, mirror


def _apply_blocking(
    st: store.Store, peer_id: str, grant_id: str, digest: str, *, reviewed: bool
) -> dict:
    if library_gate.marked():
        raise Blocked()
    try:
        gate = library_gate.applying()
        gate.__enter__()
    except library_gate.Updating:
        raise SyncError("busy", "a launch is reading shared items; try again", 503) from None
    try:
        # Under the exclusive gate, first: an unresolved predecessor (another peer's apply that
        # failed and could not be undone) leaves the marker up, and nothing may run past it, or
        # clear it, before `recover`. Only an apply that saw the marker DOWN under the gate ever
        # raises it, so its own `unmark` never clears one that protects someone else's bytes.
        if library_gate.marked():
            raise Blocked()
        # Everything that authorizes the apply is read INSIDE the gate: a Stop syncing, a
        # Reject or a switch back to review that committed before it wins outright.
        staged, mirror = _eligible(st, peer_id, grant_id, digest, reviewed=reviewed)
        data = _read_staged(st, staged)
        try:
            bundle = fmt.read(data)
            items = plan(st, peer_id, mirror, bundle)
        except (fmt.Refused, Refused) as exc:
            st.drop_library_staged(peer_id, grant_id, digest)
            raise SyncError("refused", f"the waiting update can't be applied: {exc}") from None
        current = _current(items)
        # A mirror that moved since staging means re-stage, never overwrite.
        if _base_doc(current) != staged.base:
            st.stage_library_update(
                peer_id=peer_id,
                grant_id=grant_id,
                content=staged.content,
                digest=digest,
                size=staged.size,
                base=_base_doc(current),
            )
            raise SyncError("changed", "the shared copy changed since this update was staged")
        # Pins over EVERY consumer, before the first write.
        pinned = pinned_dependents(items, current)
        if pinned and not reviewed:
            raise Held(pinned)
        _apply_closure(st, peer_id, grant_id, staged, mirror, items, current, reviewed=reviewed)
    finally:
        gate.__exit__(None, None, None)
    with contextlib.suppress(OSError):
        sweep_staged(st)
    return {"applied": True, "pinned": pinned}


def _apply_closure(st, peer_id, grant_id, staged, mirror, items, current, *, reviewed) -> None:
    """The writes and the commit record, as ONE unit readers see commit or roll back. The
    caller holds the gate. The marker goes up before the first write and comes down only after
    the commit or a complete rollback: a crash, or a rollback that fails, leaves it up, and
    every mirror reader and every later apply is refused until `recover` succeeds."""
    apply_id = secrets.token_hex(16)
    journal: list[dict] = []
    try:
        # Raising the marker and opening the journal are inside the protected scope too: a
        # failure there (a full disk, a busy store) leaves no write behind, and the rollback
        # below takes the marker down again.
        library_gate.mark()
        st.open_library_apply(apply_id, peer_id, grant_id, staged.digest)
        for seq, it in enumerate(items):
            previous_revision = current[(it.kind, it.local_id)]
            if previous_revision == it.revision:
                continue
            before = None
            if previous_revision is not None:
                files = _files_at(it.kind, it.local_id)
                if files is None or fmt.tree_digest(files) != previous_revision:
                    raise SyncError("changed", "a shared copy changed during the update")
                before = _encode_files(files)
            row = {
                "item_kind": it.kind,
                "local_id": it.local_id,
                "previous": before,
                "previous_revision": previous_revision,
                "written_revision": it.revision,
            }
            # The journal row is durable BEFORE the write it covers.
            st.journal_library_write(apply_id, seq, **row)
            journal.append(row)
            _write(it.kind, it.local_id, previous_revision, it.files)
            if _after_write is not None:
                _after_write(it.kind, it.local_id)
        # The commit record re-checks, in its own transaction, that the update is still the
        # waiting one, the share still shared and (unreviewed) auto-apply still on. A
        # withdrawal that landed during the writes makes it refuse, and everything is undone.
        try:
            st.commit_library_apply(
                apply_id,
                peer_id=peer_id,
                grant_id=grant_id,
                content=staged.content,
                digest=staged.digest,
                require_auto=not reviewed,
                root_local_id=next(
                    it.local_id
                    for it in items
                    if it.kind == mirror.item_kind and it.owner_id == mirror.owner_item_id
                ),
                items=[
                    {
                        "item_kind": it.kind,
                        "owner_item_id": it.owner_id,
                        "local_id": it.local_id,
                        "owner_revision": it.owner_revision,
                        "local_revision": it.revision,
                    }
                    for it in items
                ],
            )
        except store.Ineligible as exc:
            raise SyncError("gone", str(exc)) from None
    except Exception:
        try:
            rollback(st, journal)
            st.close_library_apply(apply_id)
        except Exception:
            # The marker stays up: no mirror is read, and no apply runs, until `recover`.
            log.exception("federation library: rolling back a failed apply failed")
            raise Blocked() from None
        library_gate.unmark()
        raise
    library_gate.unmark()


def recover(st: store.Store) -> bool:
    """Roll back every apply without its commit record (a crash mid-apply, or a rollback that
    failed), under the mirror gate, and take the marker down once nothing is left open. Called
    before federation serves and again every round while it has not succeeded. Returns whether
    nothing is left open."""
    applies = st.open_library_applies()
    if not applies and not library_gate.marked():
        return True
    ok = True
    with library_gate.applying():
        for a in st.open_library_applies():
            try:
                rollback(st, a["journal"])
            except Exception:
                log.exception("federation library: an interrupted apply could not be rolled back")
                ok = False
                continue
            st.close_library_apply(a["apply_id"])
            log.warning("federation library: an interrupted apply was rolled back")
        if ok:
            library_gate.unmark()
    return ok


# ── the service's calls ───────────────────────────────────────────────
async def apply(fed, peer_id: str, grant_id: str, digest: str, *, reviewed: bool) -> dict:
    """Apply the waiting update ``digest`` of one grant: the operator accepted it (``reviewed``)
    or auto-apply allows it. One closure apply per peer at a time in this process (the closure
    lock); the gate orders it against launches and other processes."""
    if not fed.library_ready():
        raise SyncError("busy", "shared items are being recovered; try again", 503)
    lock = fed.library_lock(peer_id)
    async with lock:
        try:
            return await asyncio.to_thread(
                _apply_blocking, fed.store, peer_id, grant_id, digest, reviewed=reviewed
            )
        except Blocked:
            fed.library_blocked()  # every round tries `recover` until it succeeds
            raise


async def _auto(fed, peer_id: str, grant_id: str, digest: str) -> None:
    try:
        await apply(fed, peer_id, grant_id, digest, reviewed=False)
    except Held:
        log.info("federation library: an update changes a pinned revision; it waits for review")
    except SyncError as exc:
        log.info("federation library: an automatic update did not apply (%s)", exc.code)


async def catch_up(fed, peer_id: str) -> bool:
    """Read the owner's list, record what it says, and fetch and stage every new content
    revision. Never raises for a peer's answer: a failed step changes nothing. True when the
    owner's whole list was read and recorded (the screens' "checked")."""
    channel = fed.channel_for(peer_id)
    if channel is None or not fed.library_ready():
        return False
    listed = False
    for _restart in range(RESTARTS_MAX + 1):
        entries = await _list_all(channel)
        if entries is None:
            return listed
        detached = await asyncio.to_thread(fed.store.swap_library_mirrors, peer_id, entries)
        if detached is None:
            return listed
        listed = True
        sizes = {e["grant_id"]: e.get("size") for e in entries}
        stale = False
        for mirror in await asyncio.to_thread(fed.store.library_mirrors, peer_id):
            if mirror.state != "shared" or mirror.content is None:
                continue
            if mirror.content in (mirror.applied, mirror.rejected):
                continue
            staged = await asyncio.to_thread(fed.store.library_staged, peer_id, mirror.grant_id)
            if staged is None or staged.content != mirror.content:
                try:
                    got = await fetch(channel, peer_id, mirror, sizes.get(mirror.grant_id))
                except Stale:
                    stale = True
                    continue
                except Refused as exc:
                    log.warning("federation library: an update was refused (%s)", exc)
                    continue
                if got is None:
                    continue
                try:
                    digest = await asyncio.to_thread(
                        stage_bytes, fed.store, peer_id, mirror, got[0]
                    )
                except (Refused, SyncError) as exc:
                    log.warning("federation library: an update was not staged (%s)", exc)
                    continue
            else:
                digest = staged.digest
            if mirror.apply_mode == "auto":
                await _auto(fed, peer_id, mirror.grant_id, digest)
        if not stale:
            break
        await asyncio.sleep(CATCH_UP_MIN_GAP_S)
    with contextlib.suppress(OSError, store.StoreError):
        await asyncio.to_thread(sweep_staged, fed.store)
    return listed


# ── the review (operator reads) ───────────────────────────────────────
def _diff(old: bytes | None, new: bytes | None) -> dict:
    def text(b: bytes | None) -> list[str] | None:
        if b is None:
            return []
        try:
            return b.decode("utf-8").splitlines(keepends=True)
        except UnicodeDecodeError:
            return None

    a, b = text(old), text(new)
    if a is None or b is None:
        return {"binary": True}
    lines, size, cut = [], 0, False
    for line in difflib.unified_diff(a, b, n=2):
        if len(lines) >= DIFF_LINES_MAX or size + len(line) > DIFF_CHARS_MAX:
            cut = True
            break
        lines.append(line)
        size += len(line)
    return {"diff": "".join(lines), "cut": cut}


def review(st: store.Store, peer_id: str, grant_id: str) -> dict:
    """What the operator reviews before accepting: per item its mirror id and whether it is
    new, changed or unchanged, a bounded diff per changed file against the current mirror,
    and every local consumer pinning a revision the update changes. Blocking."""
    mirror = st.library_mirror(peer_id, grant_id)
    if mirror is None:
        raise SyncError("not_found", "unknown shared item", 404)
    staged = st.library_staged(peer_id, grant_id)
    if staged is None:
        raise SyncError("not_found", "no update is waiting for this item", 404)
    data = _read_staged(st, staged)
    try:
        items = plan(st, peer_id, mirror, fmt.read(data))
    except (fmt.Refused, Refused) as exc:
        raise SyncError("refused", f"the waiting update can't be shown: {exc}") from None
    current = _current(items)
    out = []
    for it in items:
        before = current[(it.kind, it.local_id)]
        old_files = _files_at(it.kind, it.local_id) if before is not None else {}
        old_files = old_files or {}
        change = "new" if before is None else ("unchanged" if before == it.revision else "changed")
        files = []
        if change != "unchanged":
            for path in sorted({*old_files, *it.files}):
                a, b = old_files.get(path), it.files.get(path)
                if a == b:
                    continue
                state = "added" if a is None else ("removed" if b is None else "changed")
                files.append({"path": path, "change": state, **_diff(a, b)})
        out.append(
            {
                "kind": it.kind,
                "owner_id": it.owner_id,
                "local_id": it.local_id,
                "title": it.title,
                "change": change,
                "files": files,
            }
        )
    return {
        "peer_id": peer_id,
        "grant_id": grant_id,
        "content": staged.content,
        "digest": staged.digest,
        "size": staged.size,
        "staged_at": staged.staged_at,
        "items": out,
        "pinned": pinned_dependents(items, current),
    }


def reject(st: store.Store, peer_id: str, grant_id: str, digest: object) -> None:
    if not library.valid_content(digest):
        raise SyncError("invalid", "name the update by its digest", 422)
    if not st.reject_library_update(peer_id, grant_id, digest):  # type: ignore[arg-type]
        raise SyncError("gone", "that update is no longer waiting")
    with contextlib.suppress(OSError):
        sweep_staged(st)
