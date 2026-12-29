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
  auto-apply at once, unless it changes a revision something here pins, or carries a specialist
  nothing settled runs here.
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
* **Per kind** (P4): what a mirror's revision is, how it is written, snapshotted for the journal
  and restored is dispatched on its kind. A specialist (P4) mirrors as a version body: its
  revision is the digest of its CURRENT version's body, a write is version N+1 compare-and-swapped
  on that digest (``specialists_store.write_mirror``), a restore is a new version holding the
  snapshot, and what it runs on is settled here (:func:`_settle`), never taken from the owner: the
  receiver's own choice is kept across updates, and an update with nothing settled that runs here
  waits for the operator (:class:`Held` ``settle``), under auto-apply too.
* **Templates and variables** (P4b): a variable mirrors under ``peer_<8>_<name>`` and is written
  before the templates that use it (``kinds.LEVEL``); a template's library fields and ``{{slots}}``
  are rewritten to the mirrored names. Both revisions are #1714 P3's content digests (a
  template's images by bytes; a variable's kind, definition and text value, never a secret's).
  A template travels under a slug of its name, so its mirror is anchored to the GRANT (its map
  row is keyed ``grant:<id>``): an owner's rename keeps the same mirror. A secret variable
  arrives as a definition: this instance sets its own value, which never travels, is never
  journalled and is cleared when an accepted update changes the definition's contract (an
  automatic apply waits for review then, :class:`Held` ``contract``). A contract change of a
  variable something local uses waits too (``in_use``), and a change of a variable's KIND is
  refused (``kind_changed``: stop syncing).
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

from .. import error_text, specialists_store, template_vars, templates, variables
from ..error_text import said, said_around
from ..gallery import skills as skill_library
from ..playbooks import store as playbook_store
from ..sharebundle import format as fmt
from ..sharebundle import kinds as bundle_kinds
from ..sharebundle import template_kinds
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
    if level == "edit" and kind not in library.EDIT_KINDS:
        return None  # an owner never grants it (`library.grant_item`): not guessed at here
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
            "gone",
            said(
                "the waiting update's file is missing; it will be fetched again",
                "errorsFederation.librarySync.waitingUpdateFileMissing",
            ),
        ) from None
    if hashlib.sha256(data).hexdigest() != staged.digest:
        raise SyncError(
            "gone",
            said(
                "the waiting update's file is damaged; it will be fetched again",
                "errorsFederation.librarySync.waitingUpdateFileDamaged",
            ),
        )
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
    #: The files the review diffs (a specialist's: its job, :func:`_job_file`).
    files: dict[str, bytes]
    #: The revision the write leaves; ``None`` for a specialist nothing settled to run here.
    revision: str | None
    #: What :func:`_write` writes: the files, or a specialist's version body.
    payload: object = None
    #: A specialist's settle view (what the review shows and the operator settles).
    settle: dict | None = None
    #: The owner key of its mirror-map row: the owner's id, or ``grant:<id>`` for a template
    #: (it travels under a slug of its name, which a rename changes: anchored to the grant).
    map_id: str = ""


def _free(kind: str, local_id: str) -> bool:
    """Whether no item of ``kind`` holds ``local_id`` here, in any source. One id is read, not
    the whole store (a first sync of 200 shares would otherwise list it 200 times)."""
    try:
        if kind == "variable":
            # Not held, and nothing (a template field, a project binding) names it already: a
            # new variable must never silently become their value (#1714 P3's rule).
            return not template_kinds.variable_reserved(local_id)
        return bundle_kinds.at(kind, local_id) is None
    except Exception:  # noqa: BLE001 — an id that can't be read is taken, never planned into
        return False


def plan(
    st: store.Store,
    peer_id: str,
    mirror: store.LibraryMirror,
    bundle: fmt.Bundle,
    *,
    settle: dict | None = None,
) -> list:
    """Every item of ``bundle`` as a write into its mirror, dependencies first. :class:`Refused`
    for anything this build can't mirror. ``settle`` is the operator's choice of what a mirrored
    specialist runs on (an accept). Blocking."""
    by_key = {i.key: i for i in bundle.items}
    if f"{mirror.item_kind}:{mirror.owner_item_id}" not in by_key:
        raise Refused("the file does not carry the shared item")
    carried: dict[str, set[str]] = {}
    for item in bundle.items:
        carried.setdefault(item.kind, set()).add(item.id)
    for item in bundle.items:
        if item.kind not in library.KINDS:
            raise Refused(f"a {item.kind} can't be mirrored by this build")
        if item.kind == "template" and (mirror.item_kind, mirror.owner_item_id) != (
            "template",
            item.id,
        ):
            raise Refused("a template travels only as the shared item itself")
        try:
            needs = bundle_kinds.validate(item.kind, item.id, item.files)
        except bundle_kinds.ItemRefused as exc:
            raise Refused(f"{item.kind} {item.id}: {exc}") from None
        dep_kind = bundle_kinds.DEP_KIND.get(item.kind)
        if dep_kind is None:
            if item.depends_on:
                raise Refused(f"{item.kind} {item.id} carries dependencies it can't have")
            continue
        have = carried.get(dep_kind, set())
        if item.kind in bundle_kinds.CARRIES_ALL:
            gone = next((d for d in needs if d not in have), None)
            if gone is not None:
                raise Refused(f"{item.kind} {item.id}: {bundle_kinds.absent(item.kind, gone)}")
        if set(item.depends_on) != {f"{dep_kind}:{d}" for d in needs if d in have}:
            raise Refused(f"{item.kind} {item.id}: its dependencies don't match what it uses")
        try:
            bundle_kinds.check_uses(
                item.kind,
                item.id,
                item.files,
                {d: by_key[f"{dep_kind}:{d}"].files for d in needs if d in have},
            )
        except bundle_kinds.ItemRefused as exc:
            raise Refused(f"{item.kind} {item.id}: {exc}") from None
    mapped = {
        (m["item_kind"], m["owner_item_id"]): m["local_id"]
        for m in st.library_mirror_items(peer_id)
    }
    taken_by_map = {(m["item_kind"], m["local_id"]) for m in st.library_mirror_items()}
    out: list[PlanItem] = []
    renamed: dict[str, dict[str, str]] = {}
    for item in sorted(bundle.items, key=lambda i: (bundle_kinds.LEVEL[i.kind], i.index)):
        map_id = f"grant:{mirror.grant_id}" if item.kind == "template" else item.id
        local = mapped.get((item.kind, map_id))
        if local is None:
            for attempt in range(64):
                cand = library_ids.mirror_id(item.kind, peer_id, item.id, attempt)
                if (item.kind, cand) not in taken_by_map and _free(item.kind, cand):
                    local = cand
                    break
            if local is None:  # pragma: no cover — 64 occupied digests
                raise Refused(f"no free id for the mirror of {item.kind} {item.id}")
            taken_by_map.add((item.kind, local))
        renamed.setdefault(item.kind, {})[item.id] = local
        dep_kind = bundle_kinds.DEP_KIND.get(item.kind)
        if dep_kind is None:
            files = dict(item.files)
        else:
            try:
                files = bundle_kinds.rewrite(
                    item.kind, item.id, local, item.files, renamed.get(dep_kind, {})
                )
            except bundle_kinds.ItemRefused as exc:
                raise Refused(f"{item.kind} {item.id}: {exc}") from None
        planned = PlanItem(
            kind=item.kind,
            owner_id=item.id,
            owner_revision=item.revision,
            title=item.title,
            local_id=local,
            files=files,
            revision=fmt.tree_digest(files),
            payload=files,
            map_id=map_id,
        )
        if item.kind == "specialist":
            pins = {it.local_id: it.revision for it in out if it.kind == "skill"}
            _plan_specialist(planned, pins, settle)
        elif item.kind in ("template", "variable"):
            _plan_template_kind(planned)
        out.append(planned)
    return out


def _plan_template_kind(it: PlanItem) -> None:
    """A mirrored template's or variable's write, as #1714 P3 prepares one under its local id:
    a template's checked document and image bytes, a variable's checked definition and (text
    only) value; the revision is the content digest ``kinds.at`` reads back."""
    try:
        if it.kind == "template":
            it.payload, it.revision = template_kinds.template_prepare(it.local_id, it.files)
        else:
            it.payload, it.revision = template_kinds.variable_prepare(it.local_id, it.files)
    except template_kinds.Refused as exc:
        raise Refused(f"{it.kind} {it.owner_id}: {exc}") from None


# ── specialists: what runs them here (#2128 P4, as #1714 P2 settles a file's) ─
def _job(doc: dict, skills: list[str]) -> dict[str, bytes]:
    """A specialist's JOB as the review diffs it: what the owner changes. What runs it is
    settled here and shown apart (:func:`_settle`)."""
    job = {
        "title": doc["title"],
        "summary": doc["summary"],
        "capacity": doc["capacity"],
        "skills": skills,
    }
    text = json.dumps(job, ensure_ascii=False, sort_keys=True, indent=2) + "\n"
    return {bundle_kinds.SPECIALIST_FILE: text.encode("utf-8")}


def _kept(local_id: str) -> dict | None:
    """What the mirror at ``local_id`` runs on now (the receiver's own choice), or ``None`` when
    there is no mirror there yet."""
    try:
        cur = specialists_store.get(local_id)["current"]
    except specialists_store.NotFound:
        return None
    except specialists_store.StoreError:
        raise SyncError(
            "unavailable",
            said(
                "the specialists can't be read right now",
                "errorsFederation.librarySync.specialistsReadRightNow",
            ),
            503,
        ) from None
    return {"engine": cur["engine"], "model": cur["model"], "effort": cur["effort"]}


def _settle(local_id: str, doc: dict, settle: dict | None) -> tuple[dict, dict | None]:
    """The settle view of a mirrored specialist and the ``{engine, model, effort}`` it runs on
    here, or ``None`` when nothing settled holds. In order: the operator's choice with this
    accept (refused, 422 ``settle``, when it doesn't run here), the receiver's own choice the
    mirror already holds (kept across updates: the owner's suggestion only shows), else on a
    first sync the owner's suggestion. Each is checked the way a save is
    (``specialists.runs_on``). Off the loop (it may ask an agent's CLI)."""
    from .. import model_grades, specialists

    has_skills = bool(doc["skills"])
    hint = doc["suggests"]
    kept = _kept(local_id)
    view = {
        "title": doc["title"],
        "summary": doc["summary"],
        "capacity": doc["capacity"],
        "skills": doc["skills"],
        "suggests": hint,
        "kept": kept,
        "settled": None,
        "settle_reason": None,
        "grade": None,
    }
    if settle is not None:
        candidate, source = settle, "chosen"
    elif kept is not None:
        candidate, source = kept, "kept"
    elif hint["engine"] is not None:
        model = hint["model"] if hint["model"] is not None else specialists.DEFAULT_MODEL
        candidate, source = {"engine": hint["engine"], "model": model, "effort": hint["effort"]}, ""
    else:
        view["settle_reason"] = said(
            "The owner suggests no agent. Choose the agent it runs on here.",
            "errorsFederation.librarySync.noAgentSuggested",
        )
        return view, None
    try:
        choice = specialists.runs_on(
            candidate["engine"], candidate["model"], candidate["effort"], has_skills=has_skills
        )
    except specialists.DraftRefused as exc:
        if source == "chosen":
            raise SyncError(
                "settle",
                said_around(
                    f"what it runs on doesn't work here: {exc.detail}",
                    "errorsFederation.librarySync.whatRunsWorkHere",
                    "detail",
                    exc,
                ),
                422,
            ) from None
        runs = " · ".join(v for v in candidate.values() if v)
        view["settle_reason"] = (
            said_around(
                f"It runs on {runs} here, but {exc.detail}. Choose what it runs on now.",
                "errorsFederation.librarySync.keptDoesNotRun",
                "detail",
                exc,
                runs=runs,
            )
            if source == "kept"
            else said_around(
                f"The owner suggests {runs}, but {exc.detail}. Choose what it runs on here.",
                "errorsFederation.librarySync.suggestedDoesNotRun",
                "detail",
                exc,
                runs=runs,
            )
        )
        return view, None
    view["settled"] = choice
    view["grade"] = model_grades.grade_of(choice["engine"], choice["model"])
    return view, choice


def _plan_specialist(it: PlanItem, pins: dict[str, str | None], settle: dict | None) -> None:
    """Fill in a mirrored specialist's plan: the version body it is written as (its skills
    pinned at the mirrored skills' local revisions, its agent settled here) and that body's
    digest as its revision; ``None`` when nothing settled runs it here. The body is checked by
    the specialist's own validator at the write (``specialists.check_draft``), once the skills it
    pins are there."""
    try:
        doc = bundle_kinds.specialist_doc(it.files)
    except bundle_kinds.ItemRefused as exc:
        raise Refused(f"specialist {it.owner_id}: {exc}") from None
    it.files = _job(doc, doc["skills"])
    it.settle, choice = _settle(it.local_id, doc, settle)
    if choice is None:
        it.revision, it.payload = None, None
        return
    body = {
        "title": doc["title"],
        "summary": doc["summary"],
        "capacity": doc["capacity"],
        "skills": [{"id": s, "revision": pins.get(s) or ""} for s in doc["skills"]],
        "engine": choice["engine"],
        "model": choice["model"],
        "effort": choice["effort"],
    }
    it.payload, it.revision = body, specialists_store.body_digest(body)


def _at(kind: str, local_id: str) -> str | None:
    """The revision at ``local_id`` now, ``None`` when nothing is there. A specialist's is the
    digest of its CURRENT version's body (``sharebundle.kinds.at`` reports its version 1, which
    a share-bundle crash reconcile relies on)."""
    if kind == "specialist":
        try:
            return specialists_store.current_digest(local_id)
        except specialists_store.StoreError:
            raise SyncError(
                "unavailable",
                said(
                    f"the {kind} {local_id} can't be read right now",
                    "errorsFederation.librarySync.itemUnreadable",
                    kind=str(kind),
                    localId=str(local_id),
                ),
                503,
            ) from None
    try:
        got = bundle_kinds.at(kind, local_id)
    except playbook_store.StoreError:
        got = "unavailable"  # a template or variable library that can't be read in full
    if got == "unavailable":
        raise SyncError(
            "unavailable",
            said(
                f"the {kind} {local_id} can't be read right now",
                "errorsFederation.librarySync.itemUnreadable",
                kind=str(kind),
                localId=str(local_id),
            ),
            503,
        )
    return got


def _files_at(kind: str, local_id: str) -> dict[str, bytes] | None:
    """The mirror's files now (a specialist's: its job, as the review diffs it)."""
    if kind == "specialist":
        try:
            cur = specialists_store.get(local_id)["current"]
        except specialists_store.NotFound:
            return None
        return _job(cur, [k["id"] for k in cur["skills"]])
    if kind in ("template", "variable"):
        # Read as the file would carry it, without the export's scan (it is this instance's own
        # copy, read for the review's diff and the journal only).
        return template_kinds.local_files(kind, local_id)
    try:
        return bundle_kinds.export(kind, local_id)["files"]
    except (playbook_store.NotFound, bundle_kinds.ItemRefused):
        return None


# ── pins ──────────────────────────────────────────────────────────────
def pinned_dependents(items: list[PlanItem], current: dict[tuple[str, str], str | None]) -> list:
    """Every local consumer that pins a revision this update CHANGES, found before the first
    write: each live specialist whose current version pins one of the closure's skills at a
    revision other than the one the update writes, whether or not it is in this share. A
    mirrored specialist IN this closure is listed ``in_share`` and holds nothing: the same apply
    re-pins it. The re-save / re-approval path decides for the others; nothing runs new bytes
    under an old pin (``skill_bundles`` proves every pin at launch). A pool that can't be read is
    reported as one dependent, so an auto-apply waits for review."""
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
    in_share = {it.local_id for it in items if it.kind == "specialist"}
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
                    "in_share": spec["id"] in in_share,
                }
            )
    return out


# ── staging ───────────────────────────────────────────────────────────
def _current(items: list[PlanItem]) -> dict[tuple[str, str], str | None]:
    return {(it.kind, it.local_id): _at(it.kind, it.local_id) for it in items}


def _base_doc(current: dict[tuple[str, str], str | None]) -> dict:
    return {f"{k}:{i}": rev for (k, i), rev in current.items()}


def holds(pinned: list[dict]) -> bool:
    """Whether a pinned dependent holds an automatic apply: one outside this share."""
    return any(not d.get("in_share") for d in pinned)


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
    """The update waits for the operator: it changes something pinned here (``pinned``),
    nothing settled runs a specialist it carries here (``settle``: the review asks for a
    choice, and an accept names one), it changes the contract of a shared variable something
    local uses (``in_use``: an accept is refused too, until that use is gone), or it clears this
    instance's own value of a shared secret (``contract``: an automatic apply waits)."""

    def __init__(
        self,
        pinned: list[dict],
        *,
        settle: dict | None = None,
        in_use: list[dict] | None = None,
        contract: list[str] | None = None,
    ) -> None:
        if settle is not None:
            super().__init__(
                "settle",
                said(
                    "choose what the shared specialist runs on here, then accept",
                    "errorsFederation.librarySync.heldSettle",
                ),
                409,
            )
        elif in_use:
            super().__init__(
                "in_use",
                said(
                    "this update changes what a shared variable accepts, and something here uses"
                    " it; remove that use (or stop syncing), then accept",
                    "errorsFederation.librarySync.heldInUse",
                ),
                409,
            )
        elif contract:
            super().__init__(
                "contract",
                said(
                    "this update changes a shared secret's definition, which clears the value you"
                    " set for it; review it",
                    "errorsFederation.librarySync.heldContract",
                ),
                409,
            )
        else:
            super().__init__(
                "pinned",
                said(
                    "this update changes a pinned revision; review it",
                    "errorsFederation.librarySync.heldPinned",
                ),
                409,
            )
        self.pinned = pinned
        self.settle = settle
        self.in_use = in_use or []
        self.contract = contract or []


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


def _write(st: store.Store, kind: str, local_id: str, previous: str | None, payload) -> None:
    """One mirror write through its store's own compare-and-swap path."""
    if kind == "specialist":
        _write_specialist(local_id, previous, payload)
        return
    if kind == "template":
        _write_template(local_id, previous, payload)
        return
    if kind == "variable":
        _write_variable(st, local_id, previous, payload)
        return
    files = _payload(kind, payload)
    if kind == "skill":
        if previous is None:
            skill_library.save(local_id, files, mirror=True)
        else:
            skill_library.replace_mirror(local_id, previous, files)
    elif previous is None:
        playbook_store.create_playbook(files, _mirror=True)
    else:
        playbook_store.update_playbook(local_id, previous, files, _mirror=True)


def _write_specialist(local_id: str, previous: str | None, body: dict) -> None:
    """A mirrored specialist's next version (its first: version 1). Its own validator checks the
    body now that the skills it pins are written (no specialist is kept that it would refuse),
    and every pin is proved, and the version written, under ONE shared lock of the skills
    library, as a share-bundle import publishes one. A full pool, or a specialist at its version
    cap, fails the apply with the store's reason (everything written is rolled back)."""
    from .. import skill_bundles, specialists

    try:
        checked = specialists.check_draft(body)
    except specialists.DraftRefused as exc:
        raise SyncError(
            "refused",
            said_around(
                f"the shared specialist can't be kept here: {exc.detail}",
                "errorsFederation.librarySync.sharedSpecialistKeptHere",
                "detail",
                exc,
            ),
        ) from None
    if checked != body:
        raise SyncError(
            "changed",
            said(
                "what the shared specialist runs on changed during the update",
                "errorsFederation.librarySync.whatSharedSpecialistRuns",
            ),
        )
    try:
        with skill_library.locked(exclusive=False) as lib_fd:
            for ref in body["skills"]:
                skill_bundles._snapshot(lib_fd, ref["id"], ref["revision"])
            specialists_store.write_mirror(local_id, previous, body)
    except skill_bundles.BundleRefused:
        raise SyncError(
            "changed",
            said(
                "a skill the shared specialist pins changed",
                "errorsFederation.librarySync.skillSharedSpecialistPins",
            ),
        ) from None
    except specialists_store.StoreError as exc:
        raise SyncError(
            "refused",
            said_around(
                f"the shared specialist can't be written here: {exc}",
                "errorsFederation.librarySync.sharedSpecialistWrittenHere",
                "e",
                exc,
            ),
            409,
        ) from None


# ── templates and variables (#2128 P4b) ──────────────────────────────
def _mirrored_templates(st: store.Store) -> frozenset[str]:
    """Every mirrored template: a contract change of a mirrored variable may go through while
    only these use it (their owner updates them; a local template or project binding holds)."""
    return frozenset(
        m["local_id"] for m in st.library_mirror_items() if m["item_kind"] == "template"
    )


def _discard_uploads(local_id: str, written: list[str]) -> None:
    """Remove the uploads a failed template write just made, unless the template at
    ``local_id`` uses them (a write can fail after its replace landed)."""
    try:
        rec = next((r for r in template_kinds._template_records() if r["id"] == local_id), None)
    except Exception:  # noqa: BLE001 — can't tell: keep them (a stray upload is harmless)
        return
    if rec is not None and {Path(i["path"]).name for i in rec["images"]} & set(written):
        return
    template_kinds._remove_uploads(written)


def _write_template(local_id: str, previous: str | None, payload: tuple[dict, list]) -> None:
    """A mirrored template's write (#2128 P4b): each image the mirror does not already hold (by
    bytes) becomes a new upload, then the template is created at ``local_id`` or replaced,
    compare-and-swapped on its content digest (`templates.replace_mirror`). The uploads it used
    before are never removed, so a rollback restores them by path. Its library fields name the
    mirrored variables, which the same apply wrote first (the store refuses a field that names
    no variable)."""
    from fastapi import HTTPException

    from ..routes.upload import store_upload

    doc, data = payload
    held: dict[str, str] = {}
    if previous is not None:
        try:
            rec = templates.get_template(local_id)
        except templates.TemplateNotFound:
            rec = {"images": []}
        for img in rec["images"]:
            got = template_kinds._read_upload(Path(img["path"]).name)
            if got is not None:
                held.setdefault(hashlib.sha256(got).hexdigest(), img["path"])
    written: list[str] = []
    try:
        images = []
        for n, (img, body) in enumerate(zip(doc["images"], data, strict=True), 1):
            path = held.get(hashlib.sha256(body).hexdigest())
            if path is None:
                made, _safe = store_upload([body], f"shared-{n}{Path(img['file']).suffix.lower()}")
                written.append(made.name)
                path = str(made)
            images.append({"name": img["name"], "path": path})
        fields = {k: doc[k] for k in ("name", "description", "tags", "body", "fields")}
        fields["images"] = images
        if previous is None:
            templates.create_template(fields, tid=local_id, _mirror=True)
        else:
            templates.replace_mirror(local_id, previous, fields)
    except BaseException as exc:
        _discard_uploads(local_id, written)
        if isinstance(exc, templates.TemplateIdTaken | templates.TemplateConflict):
            raise SyncError(
                "changed",
                said(
                    "a shared template changed during the update",
                    "errorsFederation.librarySync.sharedTemplateChangedDuring",
                ),
            ) from None
        if isinstance(exc, templates.TemplateError):
            raise SyncError(
                "refused",
                said_around(
                    f"the shared template can't be kept here: {exc}",
                    "errorsFederation.librarySync.sharedTemplateKeptHere",
                    "e",
                    exc,
                ),
            ) from None
        if isinstance(exc, HTTPException):
            raise SyncError(
                "unavailable",
                said(
                    "an image of the shared template can't be stored",
                    "errorsFederation.librarySync.imageSharedTemplateStored",
                ),
                503,
            ) from None
        if isinstance(
            exc, templates.TemplateInventoryIncomplete | templates.TemplateStoreUnsupported
        ):
            raise SyncError(
                "unavailable",
                said_around(
                    f"the templates can't be written: {exc}",
                    "errorsFederation.librarySync.templatesWritten",
                    "e",
                    exc,
                ),
                503,
            ) from None
        raise


def _write_variable(st: store.Store, local_id: str, previous: str | None, doc: dict) -> None:
    """A mirrored variable's write (#2128 P4b): created at ``local_id`` (a secret without a
    value: this instance sets its own) or replaced, compare-and-swapped on its content digest
    (`variables.replace_mirror`: this instance's own secret value, agent access and project
    bindings are kept unless the contract changes). The library's own rules hold: its cap
    counts mirrors, and a contract change is refused while a local template or project uses it."""
    from .. import session_input, template_secrets

    try:
        if previous is None:
            payload = {"name": local_id, "kind": doc["kind"], "definition": doc["definition"]}
            if doc["value"] is not None:
                payload["value"] = doc["value"]
            variables.create(payload, mirror=True)
        else:
            variables.replace_mirror(
                local_id,
                previous,
                doc["definition"],
                doc["value"],
                allow_templates=_mirrored_templates(st),
            )
    except (template_vars.VariableConflict, template_vars.VariableNotFound):
        raise SyncError(
            "changed",
            said(
                "a shared variable changed during the update",
                "errorsFederation.librarySync.sharedVariableChangedDuring",
            ),
        ) from None
    except template_vars.VariableInUse:
        raise SyncError(
            "in_use",
            said(
                "a shared variable this update changes is used here; remove that use first",
                "errorsFederation.librarySync.sharedVariableUpdateChanges",
            ),
        ) from None
    except session_input.AuthorityFenceBusy:
        raise SyncError(
            "busy",
            said(
                "the variables library is busy; try again",
                "errorsFederation.librarySync.variablesLibraryBusyTry",
            ),
            503,
        ) from None
    except template_vars.VariableError as exc:
        raise SyncError(
            "refused",
            said_around(
                f"the shared variable can't be kept here: {exc}",
                "errorsFederation.librarySync.sharedVariableKeptHere",
                "e",
                exc,
            ),
        ) from None
    except (
        template_vars.ResolutionUnavailable,
        template_vars.VariableStoreUnsupported,
        templates.TemplateInventoryIncomplete,
        template_secrets.RedactionUnavailable,
    ) as exc:
        raise SyncError(
            "unavailable",
            said_around(
                f"the variables can't be written: {exc}",
                "errorsFederation.librarySync.variablesWritten",
                "e",
                exc,
            ),
            503,
        ) from None


def _variable_view(items: list[PlanItem], current: dict) -> dict[str, dict]:
    """Per mirrored variable the update CHANGES (by local id): its kind now and in the update,
    whether its contract changes, whether that clears this instance's own secret value, and
    what here uses it. Read before the first write; a library that can't be read raises
    :class:`SyncError` ``unavailable``."""
    changing = [
        it
        for it in items
        if it.kind == "variable" and current.get((it.kind, it.local_id)) not in (None, it.revision)
    ]
    if not changing:
        return {}
    try:
        records = template_vars._read_strictly_full()
    except template_vars.ResolutionUnavailable:
        raise SyncError(
            "unavailable",
            said(
                "the variables can't be read right now",
                "errorsFederation.librarySync.variablesReadRightNow",
            ),
            503,
        ) from None
    out = {}
    for it in changing:
        rec = next(
            (r for r in records if r["name"] == it.local_id and template_vars._is_global(r)), None
        )
        if rec is None:
            continue
        doc = it.payload
        view = {
            "kind": doc["kind"],
            "kind_now": rec["kind"],
            "contract_changed": False,
            "clears_value": False,
        }
        if rec["kind"] == doc["kind"]:
            view["contract_changed"] = variables.contract_changes(
                it.local_id, rec["kind"], rec.get("definition", {}), doc["definition"]
            )
            view["clears_value"] = (
                view["contract_changed"]
                and rec["kind"] in template_vars.SECRET_KINDS
                and not rec.get("unset")
            )
        if view["contract_changed"]:
            view["projects"] = template_vars._project_dependants(records, it.local_id)
        out[it.local_id] = view
    return out


def _in_use(st: store.Store, items: list[PlanItem], views: dict[str, dict]) -> list[dict]:
    """What here uses a mirrored variable whose contract the update changes, other than the
    mirrored templates (this closure's or another share's of the same owner): local templates and
    project bindings. The library refuses that change while they do, and so does the apply."""
    mirrored = _mirrored_templates(st) | {it.local_id for it in items if it.kind == "template"}
    out = []
    for name, view in views.items():
        if not view["contract_changed"]:
            continue
        try:
            users = templates.library_references_checked(name)
        except templates.TemplateInventoryIncomplete:
            users = [{"id": "", "name": "(the templates can't be read)"}]
        out += [
            {"kind": "template", "id": u["id"], "title": u["name"][:200], "variable": name}
            for u in users
            if u["id"] not in mirrored
        ]
        out += [
            {"kind": "project", "id": pid, "title": pid, "variable": name}
            for pid in view.get("projects", [])
        ]
    return out


def _kind_changed(items: list[PlanItem], views: dict[str, dict]) -> str | None:
    """Why an update that changes a mirrored variable's KIND is refused, or ``None``."""
    for it in items:
        view = views.get(it.local_id) if it.kind == "variable" else None
        if view and view["kind"] != view["kind_now"]:
            return said(
                f"The owner changed the variable {it.owner_id} from {view['kind_now']} to"
                f" {view['kind']}, and a variable's kind never changes here. Stop syncing this"
                " share (your copy stays) and ask them to share it again.",
                "errorsFederation.librarySync.variableKindChanged",
                variable=str(it.owner_id),
                was=str(view["kind_now"]),
                now=str(view["kind"]),
            )
    return None


def _remove(st: store.Store, kind: str, local_id: str, expect: str) -> None:
    if kind == "skill":
        skill_library.remove_mirror(local_id, expect)
    elif kind == "specialist":
        specialists_store.remove_mirror(local_id, expect)
    elif kind == "template":
        templates.remove_mirror(local_id, expect)
    elif kind == "variable":
        variables.remove_mirror(local_id, expect)
    else:
        playbook_store.delete_playbook(local_id, expect, _mirror=True)


def _snapshot(kind: str, local_id: str, revision: str) -> bytes:
    """What a rollback restores the mirror to, journalled BEFORE the write: its files, a
    specialist's current version body (its pins at their revisions), a template's editable
    fields (its images by the paths they have now) or a variable's definition and text value
    (NEVER a secret's: this instance's own secret value is not journalled, and a rollback never
    restores one). :class:`SyncError` ``changed`` when the mirror no longer holds ``revision``."""
    if kind in ("template", "variable"):
        doc = template_kinds.local_doc(kind, local_id)
        if doc is None or doc["revision"] != revision:
            raise SyncError(
                "changed",
                said(
                    "a shared copy changed during the update",
                    "errorsFederation.librarySync.sharedCopyChangedDuring",
                ),
            )
        return json.dumps(doc["snapshot"], ensure_ascii=False, sort_keys=True).encode("utf-8")
    if kind == "specialist":
        try:
            cur = specialists_store.get(local_id)["current"]
        except specialists_store.StoreError:
            cur = None
        body = None if cur is None else specialists_store._body_of(cur)
        if body is None or specialists_store.body_digest(body) != revision:
            raise SyncError(
                "changed",
                said(
                    "a shared copy changed during the update",
                    "errorsFederation.librarySync.sharedCopyChangedDuring",
                ),
            )
        return json.dumps(body, ensure_ascii=False, sort_keys=True).encode("utf-8")
    files = _files_at(kind, local_id)
    if files is None or fmt.tree_digest(files) != revision:
        raise SyncError(
            "changed",
            said(
                "a shared copy changed during the update",
                "errorsFederation.librarySync.sharedCopyChangedDuring",
            ),
        )
    return _encode_files(files)


def _restore(st: store.Store, kind: str, local_id: str, expect: str, previous: bytes) -> None:
    """Put a journalled snapshot back over a write that landed (``expect``). A specialist's is a
    NEW version holding the snapshot body: versions are immutable. It goes through
    ``restore_mirror``, which may take one slot past the version cap, so an update that filled
    the last slot is still undone (and the reader marker cleared)."""
    if kind == "specialist":
        specialists_store.restore_mirror(local_id, expect, json.loads(previous.decode("utf-8")))
    elif kind == "template":
        templates.replace_mirror(local_id, expect, json.loads(previous.decode("utf-8")))
    elif kind == "variable":
        doc = json.loads(previous.decode("utf-8"))
        variables.replace_mirror(
            local_id,
            expect,
            doc["definition"],
            doc["value"],
            allow_templates=_mirrored_templates(st),
        )
    else:
        _write(st, kind, local_id, expect, _decode_files(previous))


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
            _remove(st, kind, local_id, row["written_revision"])
        else:
            _restore(st, kind, local_id, row["written_revision"], row["previous"])


class Blocked(SyncError):
    """A failed apply could not be rolled back: mirror readers and further applies stay
    refused (the gate's marker) until :func:`recover` succeeds."""

    def __init__(self) -> None:
        super().__init__(
            "blocked",
            said(
                "a shared update could not be undone; shared items stay unavailable until it is",
                "errorsFederation.librarySync.blocked",
            ),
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
        raise SyncError(
            "gone",
            said("that update is no longer waiting", "errorsFederation.common.updateLongerWaiting"),
        )
    mirror = st.library_mirror(peer_id, grant_id)
    if mirror is None or mirror.state != "shared":
        raise SyncError(
            "gone",
            said("this item is no longer shared", "errorsFederation.common.itemLongerShared"),
        )
    if not reviewed and mirror.apply_mode != "auto":
        raise SyncError(
            "review",
            said(
                "this share's updates wait for review",
                "errorsFederation.common.shareUpdatesWaitReview",
            ),
        )
    return staged, mirror


def _apply_blocking(
    st: store.Store,
    peer_id: str,
    grant_id: str,
    digest: str,
    *,
    reviewed: bool,
    settle: dict | None = None,
) -> dict:
    if library_gate.marked():
        raise Blocked()
    try:
        gate = library_gate.applying()
        gate.__enter__()
    except library_gate.Updating:
        raise SyncError(
            "busy",
            said(
                "a launch is reading shared items; try again",
                "errorsFederation.librarySync.launchReadingSharedItems",
            ),
            503,
        ) from None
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
            items = plan(st, peer_id, mirror, bundle, settle=settle if reviewed else None)
        except (fmt.Refused, Refused) as exc:
            st.drop_library_staged(peer_id, grant_id, digest)
            raise SyncError(
                "refused",
                said_around(
                    f"the waiting update can't be applied: {exc}",
                    "errorsFederation.librarySync.waitingUpdateApplied",
                    "e",
                    exc,
                ),
            ) from None
        if settle is not None and not any(it.kind == "specialist" for it in items):
            raise SyncError(
                "invalid",
                said(
                    "settle is only for an update that carries a specialist",
                    "errorsFederation.librarySync.settleUpdateCarriesSpecialist",
                ),
                422,
            )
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
            raise SyncError(
                "changed",
                said(
                    "the shared copy changed since this update was staged",
                    "errorsFederation.librarySync.sharedCopyChangedSince",
                ),
            )
        # A shared variable's kind never changes here; one whose contract changes waits while
        # something local uses it, and an automatic apply never clears this instance's own
        # secret value (#2128 P4b). All decided before the first write.
        views = _variable_view(items, current)
        kind_changed = _kind_changed(items, views)
        if kind_changed is not None:
            raise SyncError("kind_changed", kind_changed)
        in_use = _in_use(st, items, views)
        if in_use:
            raise Held([], in_use=in_use)
        clears = [name for name, v in views.items() if v["clears_value"]]
        if clears and not reviewed:
            raise Held([], contract=clears)
        # What runs a specialist here is settled before the first write, under auto-apply too.
        unsettled = next((it for it in items if it.revision is None), None)
        if unsettled is not None:
            raise Held([], settle=unsettled.settle)
        # Pins over EVERY consumer, before the first write.
        pinned = pinned_dependents(items, current)
        if holds(pinned) and not reviewed:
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
                before = _snapshot(it.kind, it.local_id, previous_revision)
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
            _write(st, it.kind, it.local_id, previous_revision, it.payload)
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
                        "owner_item_id": it.map_id or it.owner_id,
                        "local_id": it.local_id,
                        "owner_revision": it.owner_revision,
                        "local_revision": it.revision,
                    }
                    for it in items
                ],
            )
        except store.Ineligible as exc:
            raise SyncError("gone", error_text.of(exc)) from None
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
async def apply(
    fed, peer_id: str, grant_id: str, digest: str, *, reviewed: bool, settle: dict | None = None
) -> dict:
    """Apply the waiting update ``digest`` of one grant: the operator accepted it (``reviewed``,
    with ``settle``, what a specialist it carries runs on here, when they chose one) or
    auto-apply allows it. One closure apply per peer at a time in this process (the closure
    lock); the gate orders it against launches and other processes."""
    if not fed.library_ready():
        raise SyncError(
            "busy",
            said(
                "shared items are being recovered; try again",
                "errorsFederation.librarySync.sharedItemsBeingRecovered",
            ),
            503,
        )
    lock = fed.library_lock(peer_id)
    async with lock:
        try:
            return await asyncio.to_thread(
                _apply_blocking,
                fed.store,
                peer_id,
                grant_id,
                digest,
                reviewed=reviewed,
                settle=settle,
            )
        except Blocked:
            fed.library_blocked()  # every round tries `recover` until it succeeds
            raise


async def _auto(fed, peer_id: str, grant_id: str, digest: str) -> None:
    try:
        await apply(fed, peer_id, grant_id, digest, reviewed=False)
    except Held as exc:
        log.info("federation library: an update waits for review (%s)", exc.code)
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
        raise SyncError(
            "not_found",
            said("unknown shared item", "errorsFederation.common.unknownSharedItem"),
            404,
        )
    staged = st.library_staged(peer_id, grant_id)
    if staged is None:
        raise SyncError(
            "not_found",
            said(
                "no update is waiting for this item",
                "errorsFederation.librarySync.updateWaitingItem",
            ),
            404,
        )
    data = _read_staged(st, staged)
    try:
        items = plan(st, peer_id, mirror, fmt.read(data))
    except (fmt.Refused, Refused) as exc:
        raise SyncError(
            "refused",
            said_around(
                f"the waiting update can't be shown: {exc}",
                "errorsFederation.librarySync.waitingUpdateShown",
                "e",
                exc,
            ),
        ) from None
    current = _current(items)
    views = _variable_view(items, current)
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
        row = {
            "kind": it.kind,
            "owner_id": it.owner_id,
            "local_id": it.local_id,
            "title": it.title,
            "change": change,
            "files": files,
        }
        if it.kind == "specialist":
            # What it runs on here: the choice kept (or the owner's suggestion, settled on a
            # first sync), or why the operator must choose before it applies.
            row["specialist"] = it.settle
        elif it.kind == "variable":
            # A secret arrives as a definition; an accepted contract change clears the value
            # this instance set for it (#2128 P4b).
            view = views.get(it.local_id) or {}
            row["variable"] = {
                "kind": it.payload["kind"],
                "arrives_empty": it.payload["value"] is None,
                "contract_changed": bool(view.get("contract_changed")),
                "clears_value": bool(view.get("clears_value")),
            }
        out.append(row)
    return {
        "peer_id": peer_id,
        "grant_id": grant_id,
        "content": staged.content,
        "digest": staged.digest,
        "size": staged.size,
        "staged_at": staged.staged_at,
        "items": out,
        "pinned": pinned_dependents(items, current),
        # What here uses a shared variable whose contract it changes (accept waits for them to
        # go), and why it can't be applied at all (a variable's kind changed: stop syncing).
        "in_use": _in_use(st, items, views),
        "refused": _kind_changed(items, views),
    }


def reject(st: store.Store, peer_id: str, grant_id: str, digest: object) -> None:
    if not library.valid_content(digest):
        raise SyncError(
            "invalid",
            said("name the update by its digest", "errorsFederation.common.nameUpdateDigest"),
            422,
        )
    if not st.reject_library_update(peer_id, grant_id, digest):  # type: ignore[arg-type]
        raise SyncError(
            "gone",
            said("that update is no longer waiting", "errorsFederation.common.updateLongerWaiting"),
        )
    with contextlib.suppress(OSError):
        sweep_staged(st)
