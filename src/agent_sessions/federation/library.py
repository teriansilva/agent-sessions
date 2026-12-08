"""Library items shared with a paired instance, the OWNER's side (#2128 P1).

An operator shares one Library item (P1: a skill or a playbook) with a peer at ``use``: the peer
keeps a live **mirror** of it, and of its dependency closure (a playbook travels with the role
skills this library holds), and updates flow without any file. This module is everything the
owner does:

* **Grants** (``library_grants`` in ``federation.db``): ``(item kind, item id, peer, level,
  expiry?, revision)``. No expiry by default; a revoke of the grant, or of the peer (the same
  transaction, ``Store.revoke``), ends it. Only the operator routes create or end one.
* **What travels is exactly the share-bundle file** ``sharebundle.export`` writes for the item
  and its closure: one importer, one verifier, one set of per-kind validators for both paths.
  :func:`build` produces it, with its **content revision** (a digest over the closure's item
  kinds, ids and revisions; it moves exactly when something that travels changes) and its
  **digest** (sha256 of the bytes). The bytes for one content revision are kept while they are
  being fetched, so a transfer is bound to ONE immutable file.
* **The credential scan, fail closed, before anything leaves.** Every item of the closure, every
  file and every content-derived field (its id, its title) is checked against this instance's
  stored secret values (the template secrets and the variables library, as #1714 P3 reads them)
  and known credential shapes, before any ``library.list`` metadata or ``library.fetch`` byte is
  produced. A hit refuses the item and names the place (the item, the file and the line), never
  the value; an unreadable inventory sends nothing. What it can't catch: a secret it was never
  told about, in an unknown format, or one an agent re-encoded.
* **The verbs** ``library.list`` and ``library.fetch`` (owner-answered), and the receiver's hint
  ``library.changed``. Every owner-answered call is authorized twice, on arrival and as the last
  ``await`` before the answer (:func:`authorize`), and every refusal is the one code
  ``no_grant``.

The receiving side is :mod:`library_sync`.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import math
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field

from .. import template_secrets, variables
from ..sharebundle import format as fmt
from ..sharebundle import kinds as bundle_kinds
from ..sharebundle import service as bundle_service
from ..sharebundle import template_kinds
from . import channel as ch
from . import grants, identity, library_ids, store

log = logging.getLogger(__name__)

#: The kinds this build shares (P1). P4 adds specialists, templates and variables.
KINDS = ("skill", "playbook")
#: The levels this build grants. ``edit`` is P3: refused until then.
LEVELS = ("use",)
DEFAULT_LEVEL = "use"
MIN_EXPIRY_S = 60
MAX_EXPIRY_S = 365 * 86400
GRANTS_PER_PEER_MAX = 200
LIST_LIMIT_MAX = 50
LIST_REBUILDS = 3
TITLE_MAX = 200
#: The whole answer of one call, envelope included, as the channel serializes it.
BUDGET = 200 * 1024
#: The raw bytes of one chunk before it is measured: base64 makes it 4/3 larger and the
#: envelope adds a few hundred bytes, which stays under :data:`BUDGET`. The answer is MEASURED
#: with the channel's own serializer, and a chunk that does not fit is halved.
CHUNK_BYTES = 144 * 1024
#: Builds kept for transfers in flight: how many, how many bytes in all, and for how long one
#: nobody fetched from is kept.
BUILDS_MAX = 8
BUILD_BYTES_MAX = 96 * 1024 * 1024
BUILD_IDLE_S = 120.0
#: How often the owner compares what its live grants would send now with what each connected
#: peer was last told (`announce`), besides every change of a grant.
ANNOUNCE_EVERY_S = 15.0

NO_GRANT = "no_grant"
STALE = "stale"
UNAVAILABLE = "unavailable"
CONTENT_RE = re.compile(r"\A[0-9a-f]{64}\Z")


class LibraryError(Exception):
    """An operator request (or a build) refused. ``status`` is the HTTP status to answer."""

    def __init__(self, code: str, detail: str, status: int = 422) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.status = status


def _clock() -> float:
    return time.time()


def valid_content(value: object) -> bool:
    return isinstance(value, str) and CONTENT_RE.fullmatch(value) is not None


# ── the credential scan ───────────────────────────────────────────────
def inventory() -> template_kinds.Inventory:
    """This instance's stored secrets, or :class:`LibraryError` when they can't be read: nothing
    that might hold a secret is sent then (fail closed)."""
    try:
        return template_kinds.secret_inventory()
    except template_kinds.Refused:
        raise LibraryError(
            UNAVAILABLE,
            "the secret check can't run (your secrets store can't be read), so nothing is shared",
            status=503,
        ) from None


def inventory_key(secrets: template_kinds.Inventory) -> str:
    """A digest naming one inventory, held in memory only: a build scanned against it is not
    scanned again until a secret is added or removed."""
    h = hashlib.sha256()
    for value in sorted({*secrets, *getattr(secrets, "whole", ())}):
        h.update(value.encode("utf-8", "surrogatepass"))
        h.update(b"\0")
    return h.hexdigest()


def _holds(text: str, secrets: list[str], *, identifier: bool = False) -> str | None:
    """What ``text`` holds, as words (``"one of your stored secrets"``, ``"what looks like a
    credential"``), or ``None``. Never the value."""
    if not text:
        return None
    if template_secrets.redact_text(text, secrets) != text or (
        identifier and template_kinds._holds_folded("ID", text, secrets)
    ):
        return "one of your stored secrets"
    if variables.label_value_shaped(text):
        return "what looks like a credential (a key, token or password)"
    return None


def scan_items(items: list[tuple[str, str, str, dict[str, bytes]]], secrets: list[str]) -> None:
    """Refuse (:class:`LibraryError` ``refused``) when any item ``(kind, id, title, files)`` holds
    a stored secret or a credential-shaped value in its id, its title, a file's name or a file's
    text. The refusal names the place (and the line of a file), never the value; an id that holds
    one is not echoed."""
    for kind, item_id, title, files in items:
        label = bundle_kinds.LABELS.get(kind, kind)
        what = _holds(item_id, secrets, identifier=True)
        if what:
            raise LibraryError(
                "refused", f"a {label.lower()}'s ID holds {what}; it can't be shared", status=422
            )
        named = f"{label} {item_id}"
        what = _holds(title, secrets)
        if what:
            raise LibraryError("refused", f"{named}: its title holds {what}", status=422)
        for path in sorted(files):
            what = _holds(path, secrets, identifier=True)
            if what:
                raise LibraryError("refused", f"{named}: a file name holds {what}", status=422)
            text = files[path].decode("utf-8", "replace")
            what = _holds(text, secrets)
            if not what:
                continue
            line = next(
                (n for n, ln in enumerate(text.splitlines(), 1) if _holds(ln, secrets)), None
            )
            where = f"{fmt.shown(path)} line {line}" if line else fmt.shown(path)
            raise LibraryError("refused", f"{named}: {where} holds {what}", status=422)


# ── what travels ──────────────────────────────────────────────────────
@dataclass
class Built:
    """The exact share-bundle bytes for one item and its closure, scanned."""

    kind: str
    item_id: str
    title: str
    content: str
    digest: str
    data: bytes
    items: list[tuple[str, str, str]]
    scanned_with: str
    used: float = field(default_factory=time.monotonic)

    @property
    def size(self) -> int:
        return len(self.data)


_BUILDS: OrderedDict[tuple[str, str], Built] = OrderedDict()
_BUILDS_LOCK = threading.Lock()


def content_of(bundle: fmt.Bundle) -> str:
    """The content revision of a verified bundle: a digest over every item's kind, id and
    revision (the stores' own tree digests). It names WHAT travels, never when it was written,
    so two exports of unchanged items have the same content revision."""
    h = hashlib.sha256(b"battlelab-library-content\0")
    for item in sorted(bundle.items, key=lambda i: (i.kind, i.id)):
        h.update(f"{item.kind}\0{item.id}\0{item.revision}\n".encode())
    return h.hexdigest()


def _export(kind: str, item_id: str) -> tuple[fmt.Bundle, bytes]:
    """``sharebundle.export`` for one item and its closure, read back through the verifier."""
    try:
        _name, data = bundle_service.export([{"kind": kind, "id": item_id}])
    except bundle_service.ShareError as exc:
        raise LibraryError(UNAVAILABLE, str(exc), status=422) from None
    except store.StoreError as exc:  # pragma: no cover — a federation error is not expected here
        raise LibraryError(UNAVAILABLE, str(exc), status=503) from None
    except Exception as exc:  # noqa: BLE001 — a store that can't be read sends nothing
        log.warning("federation library: export failed (%s)", type(exc).__name__)
        raise LibraryError(UNAVAILABLE, "the item can't be read right now", status=503) from None
    try:
        bundle = fmt.read(data)
    except fmt.Refused as exc:  # pragma: no cover — the exporter writes what the reader takes
        raise LibraryError(UNAVAILABLE, exc.detail, status=503) from None
    return bundle, data


def _evict(now: float) -> None:
    for key in [k for k, b in _BUILDS.items() if now - b.used > BUILD_IDLE_S]:
        del _BUILDS[key]
    while len(_BUILDS) > BUILDS_MAX or sum(b.size for b in _BUILDS.values()) > BUILD_BYTES_MAX:
        _BUILDS.popitem(last=False)


def build(kind: str, item_id: str, secrets: template_kinds.Inventory | None = None) -> Built:
    """What a grant of ``(kind, item_id)`` sends right now, scanned. Blocking.

    The item and its closure are exported again on every call, so the content revision is
    always today's. When it equals the kept build's, the KEPT bytes are returned (an export
    carries its own time, so new bytes would have a new digest and cut a transfer in flight).
    The scan runs against the current inventory unless the kept build was already scanned
    against exactly that one."""
    secrets = inventory() if secrets is None else secrets
    key = inventory_key(secrets)
    bundle, data = _export(kind, item_id)
    content = content_of(bundle)
    with _BUILDS_LOCK:
        now = time.monotonic()
        _evict(now)
        kept = _BUILDS.get((kind, item_id))
        if kept is not None and kept.content == content and kept.scanned_with == key:
            kept.used = now
            _BUILDS.move_to_end((kind, item_id))
            return kept
    scan_items([(i.kind, i.id, i.title, i.files) for i in bundle.items], secrets)
    root = next((i for i in bundle.items if i.kind == kind and i.id == item_id), None)
    if root is None:  # pragma: no cover — the exporter always carries the item asked for
        raise LibraryError(UNAVAILABLE, "the item is not in its own bundle", status=503)
    with _BUILDS_LOCK:
        now = time.monotonic()
        kept = _BUILDS.get((kind, item_id))
        if kept is not None and kept.content == content:
            kept.scanned_with, kept.used = key, now
            return kept
        made = Built(
            kind=kind,
            item_id=item_id,
            title=root.title[:TITLE_MAX],
            content=content,
            digest=hashlib.sha256(data).hexdigest(),
            data=data,
            items=[(i.kind, i.id, i.revision) for i in bundle.items],
            scanned_with=key,
            used=now,
        )
        _BUILDS[(kind, item_id)] = made
        _BUILDS.move_to_end((kind, item_id))
        _evict(now)
        return made


def forget_builds() -> None:
    """Drop every kept build (tests; a restart does the same)."""
    with _BUILDS_LOCK:
        _BUILDS.clear()


# ── the operator's side ───────────────────────────────────────────────
def shareable(kind: object, item_id: object) -> tuple[str, str]:
    if kind not in KINDS:
        raise LibraryError("invalid", "a skill or a playbook can be shared with a peer")
    if not isinstance(item_id, str) or not bundle_kinds.id_ok(kind, item_id):
        raise LibraryError("invalid", f"that is not a {kind} id")
    if library_ids.is_mirror_shape(item_id) and _synced(kind, item_id):
        raise LibraryError(
            "invalid",
            "this is a copy another instance keeps in sync; make a local copy to share it",
        )
    return kind, item_id  # type: ignore[return-value]


def _synced(kind: str, item_id: str) -> bool:
    try:
        return store.Store().is_synced_mirror(kind, item_id)
    except (store.StoreError, OSError):
        return True  # unreadable: refuse, never share on a guess


def _expiry(expires_in: object) -> float | None:
    if expires_in is None:
        return None
    if isinstance(expires_in, bool) or not isinstance(expires_in, int | float):
        raise LibraryError("invalid", "expires_in must be a number of seconds, or null for never")
    try:
        seconds = float(expires_in)
    except OverflowError:
        raise LibraryError("invalid", "expires_in is out of range") from None
    if not math.isfinite(seconds) or not MIN_EXPIRY_S <= seconds <= MAX_EXPIRY_S:
        raise LibraryError(
            "invalid", f"expires_in must be between {MIN_EXPIRY_S} seconds and 365 days"
        )
    return _clock() + seconds


def grant_item(
    st: store.Store,
    *,
    kind: object,
    item_id: object,
    peer_id: object,
    level: object = DEFAULT_LEVEL,
    expires_in: object = None,
) -> store.LibraryGrant:
    """Share ``(kind, item_id)`` with ``peer_id`` (the operator's route). The item must exist and
    pass the credential scan NOW, so the operator learns of a refusal in the dialog; it is
    scanned again before anything leaves. Blocking."""
    kind, item_id = shareable(kind, item_id)
    if level == "edit":
        raise LibraryError("invalid", "sharing with edit access is not available yet")
    if level not in LEVELS:
        raise LibraryError("invalid", "the level is use")
    if not isinstance(peer_id, str) or not identity.PEER_ID_RE.fullmatch(peer_id):
        raise LibraryError("not_found", "unknown peer", status=404)
    expires_at = _expiry(expires_in)
    build(kind, item_id)  # refuses an unreadable item or a scan hit
    try:
        return st.create_library_grant(
            item_kind=kind,
            item_id=item_id,
            peer_id=peer_id,
            level=level,  # type: ignore[arg-type]
            expires_at=expires_at,
            max_per_peer=GRANTS_PER_PEER_MAX,
        )
    except store.NotFound:
        raise LibraryError("not_found", "unknown peer", status=404) from None
    except store.Conflict as exc:
        raise LibraryError("conflict", str(exc), status=409) from None


def revoke_grant(st: store.Store, grant_id: object) -> store.LibraryGrant:
    if not grants.valid_grant_id(grant_id):
        raise LibraryError("not_found", "unknown grant", status=404)
    try:
        return st.revoke_library_grant(grant_id)  # type: ignore[arg-type]
    except store.NotFound:
        raise LibraryError("not_found", "unknown grant", status=404) from None


def public(grant: store.LibraryGrant) -> dict:
    return {
        "grant_id": grant.grant_id,
        "kind": grant.item_kind,
        "id": grant.item_id,
        "peer_id": grant.peer_id,
        "level": grant.level,
        "expires_at": grant.expires_at,
        "revision": grant.revision,
        "state": grant.state,
        "created_at": grant.created_at,
        "ended_at": grant.ended_at,
        "end_reason": grant.end_reason,
    }


def mirror_source(items: object, st: store.Store | None = None) -> str | None:
    """The ``source`` label a share-bundle file gets when it exports a mirror (#2128 P2):
    ``shared by <peer>`` for each peer that keeps one of the exported items in sync here. It
    is a label only: the file carries the mirror's current content as an ordinary item, and
    importing it anywhere makes an unlinked local copy. ``None`` when no exported item is a
    synced mirror, or the federation store can't be read (a label is provenance, never a
    check). Blocking."""
    if not isinstance(items, list):
        return None
    wanted = {
        (i.get("kind"), i.get("id"))
        for i in items
        if isinstance(i, dict) and library_ids.is_mirror_shape(i.get("id"))
    }
    if not wanted:
        return None
    try:
        st = st if st is not None else store.Store()
        peers = {
            m["peer_id"]
            for m in st.library_mirror_items()
            if (m["item_kind"], m["local_id"]) in wanted
        }
        if not peers:
            return None
        names = sorted(p.name for p in st.list_peers() if p.peer_id in peers) or sorted(
            p[:8] for p in peers
        )
    except (store.StoreError, OSError):
        return None
    label = "shared by " + ", ".join(names)
    if len(label) > fmt.SOURCE_MAX:
        label = label[: fmt.SOURCE_MAX - 1].rstrip(", ") + "…"
    return label


# ── the per-call check ────────────────────────────────────────────────
def _refused(reason: str, peer_id: str, grant_id: object) -> None:
    log.info(
        "federation library: request refused (%s) peer=%s grant=%.80r", reason, peer_id, grant_id
    )


def _granted(
    st: store.Store, grant_id: object, peer_id: str, revision: object
) -> store.LibraryGrant | None:
    if not grants.valid_grant_id(grant_id) or not grants.valid_revision(revision):
        return _refused("malformed", peer_id, grant_id)
    try:
        grant, peer_state = st.library_grant_and_peer_state(grant_id, peer_id)  # type: ignore[arg-type]
    except (store.StoreError, OSError, ValueError) as exc:
        return _refused(f"store unreadable: {type(exc).__name__}", peer_id, grant_id)
    if peer_state != "trusted":
        return _refused("peer not trusted", peer_id, grant_id)
    if grant is None:
        return _refused("unknown grant", peer_id, grant_id)
    if grant.principal != store.principal_of(peer_id):
        return _refused("another principal's grant", peer_id, grant_id)
    if grant.state != "live":
        return _refused(f"grant ended ({grant.end_reason})", peer_id, grant_id)
    if grant.expires_at is not None and grant.expires_at <= _clock():
        return _refused("grant expired", peer_id, grant_id)
    if grant.revision != revision:
        return _refused("stale revision", peer_id, grant_id)
    if grant.item_kind not in KINDS or grant.level not in LEVELS:
        return _refused("kind or level not served by this build", peer_id, grant_id)
    return grant


def authorize(
    st: store.Store, grant_id: object, peer_id: str, revision: object
) -> store.LibraryGrant | None:
    """THE per-call check of a library verb: the grant exists, names this peer, is live and
    unexpired on this clock, has the revision sent, is of a kind and level this build serves,
    and the peer is trusted. ``None`` for every refusal (the verb answers ``no_grant``; the
    reason is logged here, never sent). Plain reads only. Called on arrival and again as the
    last ``await`` before an answer, so a revoke, an expiry or an unpairing in between turns
    the answer into ``no_grant`` and nothing built before it is sent."""
    return _granted(st, grant_id, peer_id, revision)


# ── library.list ──────────────────────────────────────────────────────
def _entry(grant: store.LibraryGrant, secrets: template_kinds.Inventory) -> dict:
    """One grant as the peer is told it. A grant whose item can't be sent right now (its scan
    refused it, or it can't be read) is listed with nothing content-derived: no id, no title."""
    base = {
        "grant_id": grant.grant_id,
        "revision": grant.revision,
        "kind": grant.item_kind,
        "level": grant.level,
        "expires_at": grant.expires_at,
    }
    try:
        built = build(grant.item_kind, grant.item_id, secrets)
    except LibraryError as exc:
        log.info("federation library: grant %s not sent (%s)", grant.grant_id, exc.code)
        return {**base, "unavailable": True}
    return {
        **base,
        "id": grant.item_id,
        "title": built.title,
        "content": built.content,
        "size": built.size,
    }


def _list_page(st: store.Store, peer_id: str, after: str | None, limit: int) -> dict:
    secrets = inventory()  # unreadable: nothing is listed (fail closed)
    generation, peer_state, live = st.live_library_grants_of(peer_id, after=after, now=_clock())
    if peer_state != "trusted":
        raise LibraryError(NO_GRANT, "peer not trusted", status=404)
    page = [_entry(g, secrets) for g in live[:limit]]
    return {
        "generation": generation,
        "grants": page,
        "next": page[-1]["grant_id"] if len(live) > limit else None,
    }


async def library_list(channel: ch.Channel, args: dict) -> dict:
    """``library.list``: one page of the caller's OWN live library grants, each with the content
    revision it would send now. Built (exported and scanned) off the event loop, then the store
    is read again before the answer: the peer is still trusted, the library generation is the
    one the page was built from (else it is rebuilt, three times at most), and every entry is
    still live at the revision listed."""
    fed, peer_id = channel.context
    after = args.get("after")
    for _attempt in range(LIST_REBUILDS):
        try:
            page = await asyncio.to_thread(_list_page, fed.store, peer_id, after, args["limit"])
        except LibraryError as exc:
            raise ch.VerbError(NO_GRANT if exc.code == NO_GRANT else UNAVAILABLE) from None
        if len(ch.encode_answer({"ok": True, "result": page})) > BUDGET:
            raise ch.VerbError(UNAVAILABLE)
        generation, peer_state, live = await asyncio.to_thread(
            fed.store.live_library_grants_of, peer_id, after=after, now=_clock()
        )
        if peer_state != "trusted":
            raise ch.VerbError(NO_GRANT)
        if generation != page["generation"]:
            continue
        current = {g.grant_id: g.revision for g in live}
        page["grants"] = [e for e in page["grants"] if current.get(e["grant_id"]) == e["revision"]]
        return page
    raise ch.VerbError(UNAVAILABLE)


# ── library.fetch ─────────────────────────────────────────────────────
def chunk(built: Built, offset: int, *, limit: int = CHUNK_BYTES) -> dict:
    """The answer for ``offset``: at most ``limit`` raw bytes, halved until the whole answer,
    as the channel encodes it, fits :data:`BUDGET`. Measured, not estimated."""
    size = built.size
    while True:
        part = built.data[offset : offset + limit]
        result = {
            "content": built.content,
            "digest": built.digest,
            "size": size,
            "offset": offset,
            "data": base64.b64encode(part).decode("ascii"),
        }
        if len(ch.encode_answer({"ok": True, "result": result})) <= BUDGET:
            return result
        limit //= 2
        if limit < 1024:  # pragma: no cover — base64 of 1 KiB always fits
            raise ch.VerbError(UNAVAILABLE)


def _current(grant: store.LibraryGrant) -> Built:
    return build(grant.item_kind, grant.item_id)


async def library_fetch(channel: ch.Channel, args: dict) -> dict:
    """``library.fetch``: one chunk of the bundle of ONE content revision. Every chunk names
    ``(grant, revision, content, digest)``: a change of the item since the receiver listed it,
    or bytes of another digest, answers ``stale`` and the receiver starts again from the new
    revision, so bytes of two revisions are never assembled. Authorized on arrival and as the
    last ``await``: a chunk asked after a revoke or an unpairing is ``no_grant``."""
    fed, peer_id = channel.context
    grant = await asyncio.to_thread(
        authorize, fed.store, args["grant_id"], peer_id, args["revision"]
    )
    if grant is None:
        raise ch.VerbError(NO_GRANT)
    try:
        built = await asyncio.to_thread(_current, grant)
    except LibraryError as exc:
        raise ch.VerbError(STALE if exc.code == STALE else UNAVAILABLE) from None
    if built.content != args["content"]:
        raise ch.VerbError(STALE)
    if args["digest"] is not None and built.digest != args["digest"]:
        raise ch.VerbError(STALE)
    if args["offset"] >= built.size:
        raise ch.VerbError(STALE)
    result = chunk(built, args["offset"])
    # The second check, the last await before the answer: nothing is awaited after it.
    again = await asyncio.to_thread(
        authorize, fed.store, args["grant_id"], peer_id, args["revision"]
    )
    if again is None:
        raise ch.VerbError(NO_GRANT)
    return result


# ── the hint, and when the owner sends it ─────────────────────────────
async def library_changed(channel: ch.Channel, args: dict) -> dict:
    """The owner's hint (this instance is the RECEIVER): something it shares changed. It carries
    no data and is not believed: this side reads ``library.list`` in the background."""
    fed, peer_id = channel.context
    fed.library_hint(peer_id)
    return {}


def _marks(st: store.Store) -> dict[str, str]:
    """Per peer, a digest of what its live library grants would send now (grant ids, revisions
    and content revisions). Blocking; a grant that can't be built counts as its refusal."""
    secrets: template_kinds.Inventory | None
    try:
        secrets = inventory()
    except LibraryError:
        secrets = None
    per: dict[str, list[str]] = {}
    for grant in st.list_library_grants():
        if grant.item_kind not in KINDS:
            continue
        if secrets is None:
            content = "unavailable"
        else:
            try:
                content = build(grant.item_kind, grant.item_id, secrets).content
            except LibraryError as exc:
                content = exc.code
        per.setdefault(grant.peer_id, []).append(f"{grant.grant_id}:{grant.revision}:{content}")
    return {
        peer: hashlib.sha256(json.dumps(sorted(rows)).encode()).hexdigest()
        for peer, rows in per.items()
    }


async def announce(fed) -> None:
    """Tell each connected peer when what it is shared would send something else now: a grant
    created, revoked or expired (the library generation moved), or an item of a closure changed
    (compared every :data:`ANNOUNCE_EVERY_S`). A hint with no data; the peer reads the owner."""
    generation = await asyncio.to_thread(fed.store.library_generation)
    now = time.monotonic()
    if generation == fed._library_generation and now - fed._library_announced < ANNOUNCE_EVERY_S:
        return
    fed._library_generation, fed._library_announced = generation, now
    marks = await asyncio.to_thread(_marks, fed.store)
    told = fed._library_marks
    for peer_id in {*marks, *told}:
        if marks.get(peer_id) != told.get(peer_id) and fed.channel_for(peer_id) is not None:
            fed.hint_library(peer_id)
    fed._library_marks = marks
