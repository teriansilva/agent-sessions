"""Library items shared at ``edit``: proposed changes, both ends (#2128 P3).

A peer holding an ``edit`` grant never writes the owner's item. It **proposes** a change; the
owner stays authoritative and decides, and the accepted change flows back to every peer the
item is shared with as an ordinary update (``library.list`` / ``library.fetch``).

* **The proposer** (:func:`prepare`) edits its mirror's files in a dialog. The proposal is the
  root item only, in the OWNER's ids (a playbook's role skills are renamed back from their
  mirror ids, and a role may only name a skill of the same share), built as a one-item
  share-bundle file. It is scanned with the PROPOSER's own inventory before anything is queued:
  a value stored only here is refused here and never sent, and an unreadable inventory sends
  nothing. The file waits in the outbox (``library_outbox``) under an operation id minted here.
* **The wire** (:func:`send`): ``library.propose`` in chunks measured with the channel's own
  request serializer (a request carries at most ``channel.OPEN_INFO_MAX`` bytes), every chunk
  naming ``(grant, revision, operation id, digest, size, offset)``; ``library.proposal_status``
  reads a receipt back. A lost answer, a reconnect or a restart sends the same operation id
  again, and the owner answers with the receipt it stored.
* **The owner** (:func:`library_propose`) assembles in memory (one transfer per peer, a global
  cap on transfers and bytes, an idle limit), checks the file against the digest, the share-bundle
  verifier and the kind's validator, scans it with ITS OWN inventory (fail closed), and records
  the proposal with its receipt in one transaction that re-reads the grant (``pending``, or
  ``stale`` when the item already moved past the revision it was made against, or ``refused``).
  Nothing reaches the owner's store before acceptance.
* **Acceptance is fenced** (:func:`accept`): the owner scans again, then claims the proposal
  (``pending`` -> ``applying``, one transaction that re-reads the grant: live, unexpired, still
  ``edit``, the peer trusted; else it is withdrawn), then writes through the store's own
  compare-and-swap against the proposal's base revision (``replace_shared`` for a skill,
  ``update_playbook`` for a playbook). Two accepts of proposals made against one revision: one
  applies, the other is ``stale``. An owner save while a proposal waits makes it ``stale``.
  A revoke (of the grant or the peer) withdraws every waiting proposal in its own transaction.
  A crash between the claim and the decision is settled by :func:`recover` before federation
  serves. Automatic apply is the owner's opt-in per grant (``apply_mode``), through the same
  fence.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import datetime as dt
import hashlib
import json
import logging
import secrets as token
import time
from dataclasses import dataclass, field

from .. import error_text
from ..error_text import said, said_around
from ..gallery import skills as skill_library
from ..playbooks import store as playbook_store
from ..sharebundle import format as fmt
from ..sharebundle import kinds as bundle_kinds
from . import channel as ch
from . import grants, library, library_sync, store

log = logging.getLogger(__name__)

#: One proposal: one item's files, as a share-bundle file.
PROPOSAL_BYTES_MAX = 4 * 1024 * 1024
#: The raw bytes of one chunk before it is measured: base64 makes it 4/3 larger and the request
#: envelope adds a few hundred bytes, under ``channel.OPEN_INFO_MAX``. Measured, then halved.
CHUNK_BYTES = 10 * 1024
#: Proposals from one peer waiting for the owner at once.
PENDING_PER_PEER_MAX = 20
#: Assembly on the owner: transfers in flight, the bytes they hold, and the idle limit.
INBOUND_MAX = 4
INBOUND_BYTES_MAX = 16 * 1024 * 1024
INBOUND_IDLE_S = 120.0
#: How many times one send starts again from offset 0 after ``stale``.
RESTARTS_MAX = 2
DETAIL_MAX = 500
SEND_TIMEOUT_S = ch.CALL_TIMEOUT_S

STALE_DETAIL = "the item changed since this change was made; it was not applied"
RECEIPT_STATES = ("pending", "applied", "stale", "rejected", "withdrawn", "refused")


def valid_operation(value: object) -> bool:
    return grants.valid_grant_id(value)


def _now_iso() -> str:
    return dt.datetime.now(dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _app_version() -> str:
    from ..version import get_version

    return get_version()


def _text_payload(files: dict[str, bytes]) -> dict:
    out: dict = {}
    for path, data in files.items():
        try:
            out[path] = data.decode("utf-8")
        except UnicodeDecodeError:
            out[path] = {"base64": base64.b64encode(data).decode("ascii")}
    return out


# ── the owner: receiving a proposal ───────────────────────────────────
@dataclass
class _Inbound:
    operation_id: str
    grant_id: str
    digest: str
    size: int
    buf: bytearray = field(default_factory=bytearray)
    last: float = field(default_factory=time.monotonic)


#: One assembly per peer (verb handlers run on the event loop: no lock is needed between a
#: check and its change, and none is held across an ``await``).
_INBOUND: dict[str, _Inbound] = {}


def _drop_idle(now: float) -> None:
    for peer_id in [p for p, a in _INBOUND.items() if now - a.last > INBOUND_IDLE_S]:
        log.info("federation library: a proposal made no progress and was dropped")
        del _INBOUND[peer_id]


def forget_inbound() -> None:
    _INBOUND.clear()


def _editable_grant(
    st: store.Store, grant_id: object, peer_id: str, revision: object
) -> store.LibraryGrant | None:
    grant = library.authorize(st, grant_id, peer_id, revision)
    if grant is None or grant.level != "edit" or grant.item_kind not in library.EDIT_KINDS:
        return None
    return grant


def _refusal(st, peer_id, grant, op, base, digest, size, why) -> dict:
    return _record(st, peer_id, grant, op, base, base, digest, size, None, "refused", why)


def _record(st, peer_id, grant, op, base, revision, digest, size, data, state, detail) -> dict:
    title = _owner_title(grant.item_kind, grant.item_id)
    try:
        p = st.record_library_proposal(
            peer_id=peer_id,
            operation_id=op,
            grant_id=grant.grant_id,
            item_kind=grant.item_kind,
            item_id=grant.item_id,
            title=title,
            base_revision=base,
            revision=revision,
            digest=digest,
            size=size,
            data=data,
            state=state,
            detail=detail[:DETAIL_MAX] if detail else None,
            max_pending=PENDING_PER_PEER_MAX,
        )
    except store.Ineligible:
        raise ch.VerbError(library.NO_GRANT) from None
    return p.receipt()


def _owner_title(kind: str, item_id: str) -> str:
    try:
        title = bundle_kinds.export(kind, item_id).get("title")
    except Exception:  # noqa: BLE001 — a title that can't be read is the id
        return item_id
    return title[: library.TITLE_MAX] if isinstance(title, str) and title else item_id


def _closure_skills(kind: str, item_id: str) -> set[str]:
    """The skills the owner's grant of ``(kind, item_id)`` sends along right now."""
    if kind != "playbook":
        return set()
    built = library.build(kind, item_id)
    return {i for k, i, _rev in built.items if k == "skill"}


def receive(
    st: store.Store,
    peer_id: str,
    grant: store.LibraryGrant,
    op: str,
    base: str,
    digest: str,
    data: bytes,
) -> dict:
    """Check a complete proposal and record it with its receipt. Blocking. An unreadable
    inventory (or item) records nothing: :class:`channel.VerbError` ``unavailable``, and the
    proposer sends the same operation id again later."""
    size = len(data)
    try:
        bundle = fmt.read(data)
    except fmt.Refused as exc:
        return _refusal(st, peer_id, grant, op, base, digest, size, f"not a valid file: {exc}")
    if len(bundle.items) != 1:
        return _refusal(st, peer_id, grant, op, base, digest, size, "a change names one item")
    item = bundle.items[0]
    if item.kind != grant.item_kind or item.id != grant.item_id or item.depends_on:
        return _refusal(st, peer_id, grant, op, base, digest, size, "not the shared item")
    try:
        needs = bundle_kinds.validate(item.kind, item.id, item.files)
    except bundle_kinds.ItemRefused as exc:
        return _refusal(st, peer_id, grant, op, base, digest, size, str(exc))
    try:
        secrets = library.inventory()  # unreadable: nothing is staged (fail closed)
        closure = _closure_skills(item.kind, item.id)
    except library.LibraryError:
        raise ch.VerbError(library.UNAVAILABLE) from None
    if item.kind == "playbook" and not set(needs) <= closure:
        why = "a role names a skill that is not part of this share"
        return _refusal(st, peer_id, grant, op, base, digest, size, why)
    try:
        library.scan_items([(item.kind, item.id, item.title, item.files)], secrets)
    except library.LibraryError as exc:
        return _refusal(st, peer_id, grant, op, base, digest, size, exc.detail)
    current = bundle_kinds.at(item.kind, item.id)
    if current == "unavailable":
        raise ch.VerbError(library.UNAVAILABLE)
    if current is None:
        return _refusal(st, peer_id, grant, op, base, digest, size, "the item is gone")
    if item.revision == base:
        return _refusal(st, peer_id, grant, op, base, digest, size, "it changes nothing")
    if current != base:
        detail = STALE_DETAIL
        return _record(
            st, peer_id, grant, op, base, item.revision, digest, size, None, "stale", detail
        )
    return _record(st, peer_id, grant, op, base, item.revision, digest, size, data, "pending", None)


def _assemble(peer_id: str, args: dict) -> _Inbound:
    """Add one chunk to the peer's assembly. ``stale`` asks the proposer to start again."""
    now = time.monotonic()
    _drop_idle(now)
    op, size, digest, offset = args["operation_id"], args["size"], args["digest"], args["offset"]
    held = _INBOUND.get(peer_id)
    if offset == 0:
        others = [a for p, a in _INBOUND.items() if p != peer_id]
        if len(others) >= INBOUND_MAX or sum(a.size for a in others) + size > INBOUND_BYTES_MAX:
            raise ch.VerbError("busy")
        held = _INBOUND[peer_id] = _Inbound(op, args["grant_id"], digest, size)
    elif (
        held is None
        or held.operation_id != op
        or held.grant_id != args["grant_id"]
        or held.digest != digest
        or held.size != size
        or len(held.buf) != offset
    ):
        _INBOUND.pop(peer_id, None)
        raise ch.VerbError(library.STALE)
    try:
        part = base64.b64decode(args["data"].encode("ascii"), validate=True)
    except (binascii.Error, UnicodeEncodeError, ValueError):
        _INBOUND.pop(peer_id, None)
        raise ch.VerbError("invalid") from None
    if not part or len(part) > CHUNK_BYTES or offset + len(part) > size:
        _INBOUND.pop(peer_id, None)
        raise ch.VerbError("invalid")
    held.buf += part
    held.last = now
    return held


async def library_propose(channel: ch.Channel, args: dict) -> dict:
    """``library.propose`` (answered by the OWNER): one chunk of a proposed change under the
    caller's own live ``edit`` grant. ``{"received": n}`` until the last chunk; then the
    receipt ``{operation_id, state, detail}``. A repeat of a stored operation id answers its
    stored receipt and changes nothing."""
    fed, peer_id = channel.context
    grant = await asyncio.to_thread(
        _editable_grant, fed.store, args["grant_id"], peer_id, args["revision"]
    )
    if grant is None:
        held = _INBOUND.get(peer_id)
        if held is not None and held.grant_id == args["grant_id"]:
            del _INBOUND[peer_id]
        raise ch.VerbError(library.NO_GRANT)
    stored = await asyncio.to_thread(fed.store.library_proposal, peer_id, args["operation_id"])
    if stored is not None:
        if stored.grant_id != grant.grant_id:
            raise ch.VerbError(library.NO_GRANT)
        return stored.receipt()
    held = _assemble(peer_id, args)
    if len(held.buf) < held.size:
        return {"received": len(held.buf)}
    if _INBOUND.get(peer_id) is held:
        del _INBOUND[peer_id]
    data = bytes(held.buf)
    if hashlib.sha256(data).hexdigest() != held.digest:
        raise ch.VerbError("invalid")
    receipt = await asyncio.to_thread(
        receive,
        fed.store,
        peer_id,
        grant,
        held.operation_id,
        args["base_revision"],
        held.digest,
        data,
    )
    if receipt["state"] == "pending" and grant.apply_mode == "auto":
        fed._spawn(_auto(fed, peer_id, held.operation_id))
    return receipt


async def library_proposal_status(channel: ch.Channel, args: dict) -> dict:
    """``library.proposal_status`` (answered by the OWNER): the stored receipt of one of the
    caller's OWN operation ids, also after its grant ended (``withdrawn``)."""
    fed, peer_id = channel.context
    p = await asyncio.to_thread(fed.store.library_proposal, peer_id, args["operation_id"])
    if p is None or p.grant_id != args["grant_id"]:
        raise ch.VerbError("not_found")
    return p.receipt()


# ── the owner: deciding ───────────────────────────────────────────────
def _write(kind: str, item_id: str, base: str, files: dict[str, bytes]) -> None:
    """The owner's item, through its store's own compare-and-swap against ``base``."""
    payload = _text_payload(files)
    if kind == "skill":
        if any(isinstance(v, dict) for v in payload.values()):
            raise library_sync.SyncError(
                "refused",
                said(
                    "a skill holds UTF-8 text files only",
                    "errorsFederation.libraryEdit.skillTextOnly",
                ),
                422,
            )
        skill_library.replace_shared(item_id, base, payload)
    else:
        playbook_store.update_playbook(item_id, base, payload)


def _accept_blocking(st: store.Store, peer_id: str, op: str, *, reviewed: bool) -> dict:
    p = st.library_proposal(peer_id, op)
    if p is None:
        raise library_sync.SyncError(
            "not_found",
            said("unknown proposed change", "errorsFederation.common.unknownProposedChange"),
            404,
        )
    if p.state == "stale":
        raise library_sync.SyncError(
            "stale", said(STALE_DETAIL, "errorsFederation.libraryEdit.stale")
        )
    if p.state != "pending":
        raise library_sync.SyncError(
            "gone",
            said(
                f"this proposed change is {p.state}",
                "errorsFederation.libraryEdit.proposalState",
                state=str(p.state),
            ),
        )
    data = st.library_proposal_data(peer_id, op)
    if data is None:  # pragma: no cover — a pending proposal keeps its bytes
        raise library_sync.SyncError(
            "gone",
            said(
                "this proposed change is no longer here",
                "errorsFederation.libraryEdit.proposalGone",
            ),
        )
    item = fmt.read(data).items[0]
    try:
        secrets = library.inventory()
    except library.LibraryError as exc:
        raise library_sync.SyncError(exc.code, exc.detail, 503) from None
    try:
        library.scan_items([(item.kind, item.id, item.title, item.files)], secrets)
    except library.LibraryError as exc:
        st.finish_library_proposal(peer_id, op, "refused", exc.detail[:DETAIL_MAX])
        raise library_sync.SyncError("refused", exc.detail, 422) from None
    try:
        claimed = st.claim_library_proposal(peer_id, op, require_auto=not reviewed)
    except store.Ineligible as exc:
        raise library_sync.SyncError("gone", error_text.of(exc)) from None
    try:
        _write(claimed.item_kind, claimed.item_id, claimed.base_revision, item.files)
    except playbook_store.Conflict:
        st.finish_library_proposal(peer_id, op, "stale", STALE_DETAIL)
        raise library_sync.SyncError(
            "stale", said(STALE_DETAIL, "errorsFederation.libraryEdit.stale")
        ) from None
    except BaseException:
        # Nothing was written (each store's write is one exchange): it may be tried again.
        st.finish_library_proposal(peer_id, op, "pending")
        raise
    st.finish_library_proposal(peer_id, op, "applied")
    return {"applied": True, "revision": claimed.revision}


async def accept(fed, peer_id: str, op: str, *, reviewed: bool) -> dict:
    """Apply one waiting proposal: the owner's operator accepted it (``reviewed``) or the
    grant's automatic apply allows it. Tells the proposer, and every peer the item is shared
    with learns of the new revision from its own list."""
    try:
        return await asyncio.to_thread(_accept_blocking, fed.store, peer_id, op, reviewed=reviewed)
    finally:
        fed.hint_library(peer_id)


async def _auto(fed, peer_id: str, op: str) -> None:
    try:
        await accept(fed, peer_id, op, reviewed=False)
    except library_sync.SyncError as exc:
        log.info("federation library: a proposed change did not apply on its own (%s)", exc.code)
    except Exception:  # noqa: BLE001 — logged; the proposal stays for the operator
        log.exception("federation library: an automatic proposal apply failed")


def reject(st: store.Store, peer_id: str, op: str) -> None:
    if not st.finish_library_proposal(peer_id, op, "rejected", "the owner turned it down"):
        raise library_sync.SyncError(
            "gone",
            said(
                "this proposed change is no longer waiting",
                "errorsFederation.common.proposedChangeLongerWaiting",
            ),
        )


def recover(st: store.Store) -> None:
    """Settle every proposal a crash left ``applying``: ``applied`` when the item holds the
    tree it writes, else ``pending`` again (each store's write is one exchange, so it either
    happened or did not). Called before federation serves."""
    for p in st.applying_library_proposals():
        try:
            now = bundle_kinds.at(p.item_kind, p.item_id)
        except Exception:  # noqa: BLE001 — settled on a later start
            log.warning("federation library: an interrupted accept can't be settled yet")
            continue
        if now == "unavailable":
            continue
        st.finish_library_proposal(
            p.peer_id, p.operation_id, "applied" if now == p.revision else "pending"
        )


# ── the owner: what the operator reads ────────────────────────────────
def proposal_view(p: store.LibraryProposal, names: dict, current: str | None) -> dict:
    return {
        "peer_id": p.peer_id,
        "peer_name": names.get(p.peer_id, p.peer_id[:8]),
        "operation_id": p.operation_id,
        "grant_id": p.grant_id,
        "kind": p.item_kind,
        "id": p.item_id,
        "title": p.title,
        "state": p.state,
        "detail": p.detail,
        "received_at": p.received_at,
        "decided_at": p.decided_at,
        "base_revision": p.base_revision,
        "current_revision": current,
        # Changed since they wrote it: Accept would refuse; the proposer can send it again.
        "stale": p.state == "stale" or (p.state == "pending" and current != p.base_revision),
    }


def _settle_stale(st: store.Store, p: store.LibraryProposal, current: str | None):
    """A waiting proposal whose item has left its base revision can never apply: it is settled
    as ``stale`` (the proposer reads that, and can send it again on the new revision)."""
    if p.state == "pending" and current not in (None, "unavailable") and current != p.base_revision:
        if st.finish_library_proposal(p.peer_id, p.operation_id, "stale", STALE_DETAIL):
            return st.library_proposal(p.peer_id, p.operation_id) or p
    return p


def _rev(kind: str, item_id: str) -> str | None:
    try:
        got = bundle_kinds.at(kind, item_id)
    except Exception:  # noqa: BLE001 — shown as unknown
        return None
    return None if got == "unavailable" else got


def proposals(st: store.Store) -> list[dict]:
    """Every waiting proposal and the most recent decided ones. Blocking."""
    names = {peer.peer_id: peer.name for peer in st.list_peers()}
    out, revs = [], {}
    for p in st.library_proposals():
        key = (p.item_kind, p.item_id)
        if p.state in ("pending", "applying"):
            if key not in revs:
                revs[key] = _rev(*key)
            p = _settle_stale(st, p, revs[key])
        out.append(proposal_view(p, names, revs.get(key)))
    return out


def review(st: store.Store, peer_id: str, op: str) -> dict:
    """The owner's review of one proposal: the current item against the proposed one, file by
    file, and the owner's own re-scan. Blocking."""
    p = st.library_proposal(peer_id, op)
    if p is None:
        raise library_sync.SyncError(
            "not_found",
            said("unknown proposed change", "errorsFederation.common.unknownProposedChange"),
            404,
        )
    names = {peer.peer_id: peer.name for peer in st.list_peers()}
    try:
        exported = bundle_kinds.export(p.item_kind, p.item_id)
        current_files, current = exported["files"], exported["revision"]
    except bundle_kinds.ItemRefused:
        current_files, current = {}, None
    # The diff is read BEFORE a stale proposal is settled (its bytes go with the decision).
    data = st.library_proposal_data(peer_id, op)
    p = _settle_stale(st, p, current)
    out = proposal_view(p, names, current)
    files, scan = [], None
    if data is not None:
        item = fmt.read(data).items[0]
        for path in sorted({*current_files, *item.files}):
            a, b = current_files.get(path), item.files.get(path)
            if a == b:
                continue
            state = "added" if a is None else ("removed" if b is None else "changed")
            files.append({"path": path, "change": state, **library_sync._diff(a, b)})
        try:
            library.scan_items([(item.kind, item.id, item.title, item.files)], library.inventory())
            scan = {"ok": True}
        except library.LibraryError as exc:
            scan = {"ok": False, "code": exc.code, "detail": exc.detail}
    sends_to = sorted(
        names.get(g.peer_id, g.peer_id[:8])
        for g in st.list_library_grants()
        if g.item_kind == p.item_kind and g.item_id == p.item_id
    )
    return {**out, "files": files, "scan": scan, "shared_with": sends_to}


# ── the proposer ──────────────────────────────────────────────────────
def _mirror_parts(st: store.Store, peer_id: str, grant_id: str):
    m = st.library_mirror(peer_id, grant_id)
    if m is None:
        raise library_sync.SyncError(
            "not_found",
            said("unknown shared item", "errorsFederation.common.unknownSharedItem"),
            404,
        )
    if m.state != "shared" or m.local_id is None:
        raise library_sync.SyncError(
            "gone",
            said(
                "this item is not shared with you right now",
                "errorsFederation.libraryEdit.notSharedNow",
            ),
        )
    if m.level != "edit" or m.item_kind not in library.EDIT_KINDS:
        raise library_sync.SyncError(
            "invalid",
            said(
                "this item is shared with you to use, not to edit",
                "errorsFederation.common.itemSharedYouUse",
            ),
        )
    items = {(i["item_kind"], i["owner_item_id"]): i for i in st.library_mirror_items(peer_id)}
    root = items.get((m.item_kind, m.owner_item_id))
    if root is None or root["local_id"] != m.local_id:
        raise library_sync.SyncError(
            "gone",
            said(
                "this item is not shared with you right now",
                "errorsFederation.libraryEdit.notSharedNow",
            ),
        )
    return m, items, root


def editable(st: store.Store, peer_id: str, grant_id: str) -> dict:
    """The mirror's files as the proposer edits them (text; a binary file is kept as it is and
    shown as such). Blocking."""
    m, _items, root = _mirror_parts(st, peer_id, grant_id)
    files = library_sync._files_at(m.item_kind, m.local_id) or {}
    shown = []
    for path in sorted(files):
        try:
            shown.append({"path": path, "text": files[path].decode("utf-8")})
        except UnicodeDecodeError:
            shown.append({"path": path, "text": None})
    return {
        "peer_id": peer_id,
        "grant_id": grant_id,
        "kind": m.item_kind,
        "local_id": m.local_id,
        "title": m.title,
        "base_revision": root["owner_revision"],
        "files": shown,
    }


def _files_in(raw: object) -> dict[str, bytes]:
    if not isinstance(raw, dict) or not raw or len(raw) > fmt.MAX_MEMBERS:
        raise library_sync.SyncError(
            "invalid",
            said(
                "send the item's text files by path", "errorsFederation.libraryEdit.sendFilesByPath"
            ),
            422,
        )
    out: dict[str, bytes] = {}
    for path, text in raw.items():
        try:
            fmt.check_path(path)
        except fmt.Refused as exc:
            raise library_sync.SyncError("invalid", exc.detail, 422) from None
        if not isinstance(text, str):
            raise library_sync.SyncError(
                "invalid",
                said(
                    f"{fmt.shown(path)} is not text",
                    "errorsFederation.libraryEdit.notText",
                    path=fmt.shown(path),
                ),
                422,
            )
        out[path] = text.encode("utf-8")
    return out


def prepare(
    st: store.Store, peer_id: str, grant_id: str, raw_files: object, base_revision: object
) -> store.LibraryOutbox:
    """Turn the proposer's edit of a mirror into a queued proposal. Blocking. ``base_revision``
    is the owner revision the editor opened (:func:`editable`): it must still be the one the
    mirror maps, or the edit is of a copy that has moved since and is refused (``409 stale``),
    never re-based. The scan runs here, with this instance's inventory, before anything is
    queued: a hit refuses (``422 refused`` names the place, never the value) and an unreadable
    inventory queues nothing. :func:`send` scans the queued bundle again before every send."""
    m, items, root = _mirror_parts(st, peer_id, grant_id)
    if not isinstance(base_revision, str) or not base_revision:
        raise library_sync.SyncError(
            "invalid",
            said(
                "send the revision the change was made on",
                "errorsFederation.libraryEdit.sendBaseRevision",
            ),
            422,
        )
    if base_revision != root["owner_revision"]:
        raise library_sync.SyncError(
            library.STALE,
            said(
                "the shared copy changed since you opened it; open it again and redo the change",
                "errorsFederation.libraryEdit.copyChangedSinceOpened",
            ),
        )
    current = library_sync._files_at(m.item_kind, m.local_id)
    if current is None or fmt.tree_digest(current) != root["local_revision"]:
        raise library_sync.SyncError(
            "changed",
            said(
                "the shared copy is being updated; open it again and redo the change",
                "errorsFederation.libraryEdit.copyBeingUpdated",
            ),
        )
    edited = _files_in(raw_files)
    # A binary file can't be edited here: it is kept as it is.
    for path, data in current.items():
        try:
            data.decode("utf-8")
        except UnicodeDecodeError:
            edited.setdefault(path, data)
    if fmt.tree_digest(edited) == root["local_revision"]:
        raise library_sync.SyncError(
            "invalid", said("nothing changed", "errorsFederation.libraryEdit.nothingChanged"), 422
        )
    back = {i["local_id"]: owner for (kind, owner), i in items.items() if kind == "skill"}
    try:
        files = bundle_kinds.rewrite(m.item_kind, m.local_id, m.owner_item_id, edited, back)
        needs = bundle_kinds.validate(m.item_kind, m.owner_item_id, files)
    except bundle_kinds.ItemRefused as exc:
        raise library_sync.SyncError("invalid", error_text.of(exc), 422) from None
    if m.item_kind == "playbook" and not set(needs) <= set(back.values()):
        raise library_sync.SyncError(
            "invalid",
            said(
                "a role names a skill that is not part of this share",
                "errorsFederation.libraryEdit.roleSkillNotShared",
            ),
            422,
        )
    try:
        library.scan_items([(m.item_kind, m.owner_item_id, m.title, files)], library.inventory())
    except library.LibraryError as exc:
        status = 503 if exc.code == library.UNAVAILABLE else 422
        raise library_sync.SyncError(exc.code, exc.detail, status) from None
    try:
        data = fmt.write(
            [{"kind": m.item_kind, "id": m.owner_item_id, "title": m.title, "files": files}],
            created_at=_now_iso(),
            app_version=_app_version(),
        )
    except fmt.Refused as exc:
        raise library_sync.SyncError("invalid", exc.detail, 422) from None
    if len(data) > PROPOSAL_BYTES_MAX:
        raise library_sync.SyncError(
            "invalid",
            said("the change is larger than 4 MiB", "errorsFederation.libraryEdit.changeTooLarge"),
            422,
        )
    try:
        return st.add_library_outbox(
            operation_id=token.token_urlsafe(16),
            peer_id=peer_id,
            grant_id=grant_id,
            item_kind=m.item_kind,
            local_id=m.local_id,
            owner_item_id=m.owner_item_id,
            base_revision=base_revision,
            digest=hashlib.sha256(data).hexdigest(),
            size=len(data),
            data=data,
        )
    except store.NotFound as exc:
        raise library_sync.SyncError("not_found", error_text.of(exc), 404) from None
    except store.Conflict as exc:
        raise library_sync.SyncError("conflict", error_text.of(exc)) from None


def _request_size(args: dict) -> int:
    """The request as ``Channel.call`` encodes it."""
    return len(json.dumps({"verb": "library.propose", "args": args}, separators=(",", ":")))


def _receipt(got: object) -> tuple[str, str | None] | None:
    if not isinstance(got, dict) or got.get("state") not in RECEIPT_STATES:
        return None
    detail = got.get("detail")
    if detail is not None and (not isinstance(detail, str) or len(detail) > DETAIL_MAX):
        detail = None
    return got["state"], detail


def _rescan(data: bytes) -> None:
    """Scan the queued bundle with this instance's inventory as it is NOW. Blocking. A secret
    stored since the change was queued refuses it (:class:`library.LibraryError` ``refused``);
    an unreadable inventory raises ``unavailable``."""
    try:
        bundle = fmt.read(data)
    except fmt.Refused as exc:
        raise library.LibraryError(
            "refused",
            said_around(
                f"not a valid file: {exc.detail}",
                "errorsFederation.libraryEdit.notValidFile",
                "detail",
                exc,
            ),
        ) from None
    library.scan_items(
        [(i.kind, i.id, i.title, i.files) for i in bundle.items], library.inventory()
    )


async def _still_clean(fed, row: store.LibraryOutbox, data: bytes) -> bool:
    """True when the queued bundle may go out. A refusal settles the row ``refused`` (nothing
    was sent); an unreadable inventory leaves it ``sending`` for a later catch-up."""
    try:
        await asyncio.to_thread(_rescan, data)
    except library.LibraryError as exc:
        if exc.code == library.UNAVAILABLE:
            log.info("federation library: a proposed change waits for a readable inventory")
            return False
        detail = (exc.detail or "it holds a secret")[:DETAIL_MAX]
        await asyncio.to_thread(fed.store.set_library_outbox, row.operation_id, "refused", detail)
        return False
    return True


async def send(fed, row: store.LibraryOutbox) -> None:
    """Send one queued proposal, chunk by chunk, and record the owner's receipt. Never raises
    for the peer's answer: a failed send stays ``sending`` and the next catch-up sends the
    same operation id again from offset 0. Every (re)start scans the queued bundle with the
    current inventory first (:func:`_still_clean`): no byte leaves before it passes."""
    channel = fed.channel_for(row.peer_id)
    if channel is None:
        return
    data = await asyncio.to_thread(fed.store.library_outbox_data, row.operation_id)
    mirror = await asyncio.to_thread(fed.store.library_mirror, row.peer_id, row.grant_id)
    if data is None or mirror is None or mirror.state != "shared":
        return
    for _restart in range(RESTARTS_MAX + 1):
        if not await _still_clean(fed, row, data):
            return
        offset, limit = 0, CHUNK_BYTES
        while True:
            while True:
                part = data[offset : offset + limit]
                args = {
                    "grant_id": row.grant_id,
                    "revision": mirror.grant_revision,
                    "operation_id": row.operation_id,
                    "base_revision": row.base_revision,
                    "digest": row.digest,
                    "size": row.size,
                    "offset": offset,
                    "data": base64.b64encode(part).decode("ascii"),
                }
                if _request_size(args) <= ch.OPEN_INFO_MAX:
                    break
                limit //= 2
            try:
                got = await channel.call("library.propose", args, timeout=SEND_TIMEOUT_S)
            except ch.CallError as exc:
                if exc.code == library.STALE:
                    break  # start again from offset 0
                log.info("federation library: a proposed change was not taken (%s)", exc.code)
                return
            receipt = _receipt(got)
            if receipt is not None:
                await asyncio.to_thread(fed.store.set_library_outbox, row.operation_id, *receipt)
                return
            if not isinstance(got, dict) or got.get("received") != offset + len(part):
                log.info("federation library: the owner's answer did not fit the transfer")
                return
            offset += len(part)
    log.info("federation library: a proposed change kept going stale and was left for later")


async def poll(fed, peer_id: str) -> None:
    """Send what is still queued for ``peer_id`` and read the receipt of what waits there."""
    for row in await asyncio.to_thread(fed.store.library_outbox, peer_id):
        if row.state == "sending":
            await send(fed, row)
        elif row.state == "pending":
            channel = fed.channel_for(peer_id)
            if channel is None:
                return
            try:
                got = await channel.call(
                    "library.proposal_status",
                    {"grant_id": row.grant_id, "operation_id": row.operation_id},
                    timeout=SEND_TIMEOUT_S,
                )
            except ch.CallError:
                continue
            receipt = _receipt(got)
            if receipt is not None and receipt[0] != "pending":
                await asyncio.to_thread(fed.store.set_library_outbox, row.operation_id, *receipt)


def outbox_view(row: store.LibraryOutbox | None) -> dict | None:
    if row is None:
        return None
    return {
        "operation_id": row.operation_id,
        "state": row.state,
        "detail": row.detail,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }
