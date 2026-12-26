"""The closed verb table of the peer channel (#1246 §3).

Every name a peer may call is listed here with the modes it is valid in and a validator that
returns cleaned arguments or raises :class:`channel.BadArgs`. Nothing else is callable: the
channel resets the stream for an unknown name, a name outside its mode, or refused arguments.

A handler receives the :class:`channel.Channel` it was called on; ``channel.context`` is what the
service attached when it built the channel (``(federation, pairing)`` in ``pair`` mode,
``(federation, peer_id)`` in ``peer`` mode). Handlers never take a path, a URL to fetch, a command
or a session key from a peer's arguments: a shared session is addressed by its **grant id**
(#2054), and the handlers behind those verbs live in :mod:`sharing`.

Input (#2057, handlers in :mod:`inputs`): ``input.suggest``, ``input.suggestions``,
``input.withdraw``, ``input.send`` and the read ``input.status`` (#2061). #2518 adds
``input.send_now`` (a queued turn id of the session, which the owner checks is this grant's own)
and the upload verbs ``input.upload_begin`` / ``input.upload_chunk`` / ``input.upload_end`` /
``input.upload_cancel`` (an upload id the owner minted, a byte offset, base64 bytes: never a
path or a name; only a plain extension). A peer never names an operation id (the owner mints
them) and **no verb changes a grant**: none extends, raises or re-creates one.

``share.leave`` (#2201, handler in :mod:`sharing`): the receiving instance gives up ONE grant it
holds. A grant reference and nothing else. It is the only verb that ends a grant, and it can do
nothing but that: it extends, raises and re-creates nothing, and returns no session data.

Working together (#2059, handlers in :mod:`together` and :mod:`notes`): ``access.request``,
``access.status`` and ``access.withdraw`` (a request is a record; it changes no grant),
``decision.answer`` (the peer
names the request id it saw and a decision KIND, never a turn, a decision id, a payload or an
option's text), and the five ``note.*`` verbs. ``note.changed`` and ``decision.changed`` are
the OWNER's hints to the receiver: a grant id and nothing else, and the receiver reads the
owner before it believes anything.

Delivered secrets (#2500 P1, handlers in :mod:`secret_delivery`): ``variable.deliver``,
``variable.renew`` and ``variable.revoke`` are the OWNER's frames to the receiver, and
``variable.ack`` is the receiver's acknowledgement after durable application; ``variable.fetch``
(P3) is the receiver asking the owner for one chunk of a shared secret FILE. They address a
copy by grant id and ``variable_uid`` only; the receiver stores it under a namespaced id of the
authenticated peer, never under a name or target from the payload.
Library sharing (#2128, handlers in :mod:`library`): ``library.list`` (the caller's own live
library grants, each with the content revision it would send now) and ``library.fetch`` (one
chunk of ONE content revision's share-bundle bytes) are answered by the OWNER;
``library.changed`` is the owner's hint to the receiver and carries no data. Under an ``edit``
grant (#2128 P3, handlers in :mod:`library_edit`) ``library.propose`` carries one chunk of a
proposed change and ``library.proposal_status`` reads its receipt, both answered by the OWNER.
No library verb takes a path or an item id: a shared item is addressed by its grant.

Shared artifact repositories (#2347 P2, handlers in :mod:`repos`): ``repo.list``,
``repo.items``, ``repo.manifest`` and ``repo.blob`` are answered by the repository's HOST, each
behind its own repository grant (never a session grant), and only read. ``repo.changed`` is the
host's hint to the receiver: no arguments, no data. Contributions (#2347 P3, handlers in
:mod:`repo_contrib` and :mod:`repo_outbox`): ``repo.offer`` and ``repo.offer_status`` are answered
by the HOST; ``offer.manifest`` and ``offer.blob`` are the host's pulls, answered by the
CONTRIBUTOR only for its own open offer to that host.

Rooms (#2594, #2527 P3, handlers in :mod:`rooms_fed`): ``room.list``, ``room.events``,
``room.history``, ``room.post``, ``room.post_status``, ``room.seen`` and ``room.leave`` are
answered by the room's HOST, each behind its own room grant (never a session grant);
``room.changed`` is the host's hint to the receiver: no arguments, no data.
A paired instance's own bots (#2597, P4):
``room.bot_join``, ``room.bot_set``, ``room.bot_leave``, ``room.bot_work``, ``room.bot_turn``,
``room.bot_rules`` (#2605), ``room.bot_state`` and ``room.bot_answer``, answered by the host
behind the same room grant.
"""

from __future__ import annotations

import asyncio
import math
import re
import uuid

from .. import brand, chat_store, native_questions, read_receipts
from . import channel as ch
from . import endpoints as ep
from . import (
    frames,
    grants,
    inbox,
    inputs,
    library,
    library_edit,
    notes,
    offers,
    repo_contrib,
    repo_outbox,
    repos,
    rooms_fed,
    secret_delivery,
    sharing,
    store,
    terminal,
    together,
    uploads,
)

APP_PROTOCOL = 1


def _only(args: dict, *allowed: str) -> None:
    if set(args) - set(allowed):
        raise ch.BadArgs("unknown argument")


def _no_args(args: dict) -> dict:
    _only(args)
    return {}


def _endpoints(args: dict) -> list[dict]:
    raw = args.get("endpoints", [])
    if not isinstance(raw, list) or len(raw) > ep.ENDPOINTS_MAX * 4:
        raise ch.BadArgs("endpoints")
    return ep.clean(raw)


def _pair_hello_args(args: dict) -> dict:
    _only(args, "name", "endpoints")
    try:
        name = store.clean_name(args.get("name", ""), fallback=brand.current().name)
    except store.Invalid as exc:
        raise ch.BadArgs("name") from exc
    return {"name": name, "endpoints": _endpoints(args)}


def _peer_hello_args(args: dict) -> dict:
    _only(args, "endpoints")
    return {"endpoints": _endpoints(args)}


def _grant_ref(args: dict) -> dict:
    """The two arguments every session verb carries: which grant, and the revision the caller was
    told. Shapes only; whether the grant serves this caller is the handler's per-call check."""
    grant_id, revision = args.get("grant_id"), args.get("revision")
    if not grants.valid_grant_id(grant_id) or not grants.valid_revision(revision):
        raise ch.BadArgs("grant")
    return {"grant_id": grant_id, "revision": revision}


def _int(args: dict, name: str, *, default: int, low: int, high: int) -> int:
    value = args.get(name, default)
    if type(value) is not int or not low <= value <= high:
        raise ch.BadArgs(name)
    return value


def _share_list_args(args: dict) -> dict:
    _only(args, "after", "limit")
    after = args.get("after")
    if after is not None and not grants.valid_grant_id(after):
        raise ch.BadArgs("after")
    limit = _int(args, "limit", default=sharing.LIST_LIMIT_MAX, low=1, high=sharing.LIST_LIMIT_MAX)
    return {"after": after, "limit": limit}


def _snapshot_args(args: dict) -> dict:
    _only(args, "grant_id", "revision")
    return _grant_ref(args)


def _leave_args(args: dict) -> dict:
    """``share.leave``: the grant and the revision the caller was told. Nothing else is
    accepted: no reason, no session, no peer, no flag."""
    _only(args, "grant_id", "revision")
    return _grant_ref(args)


def _wait(args: dict) -> float:
    """How long a call may be held: a finite number of seconds, at most ``WAIT_MAX_S``."""
    wait = args.get("wait", 0)
    if isinstance(wait, bool) or not isinstance(wait, int | float):
        raise ch.BadArgs("wait")
    if not math.isfinite(wait) or not 0 <= wait <= sharing.WAIT_MAX_S:
        raise ch.BadArgs("wait")
    return float(wait)


def _events_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "after", "limit", "wait", "reads")
    wait = _wait(args)
    reads = args.get("reads")
    if reads is not None and not read_receipts.valid_tag(reads):
        raise ch.BadArgs("reads")
    return {
        "reads": reads,
        **_grant_ref(args),
        "after": _int(args, "after", default=0, low=0, high=grants.REVISION_MAX),
        "limit": _int(
            args, "limit", default=sharing.EVENTS_LIMIT_MAX, low=1, high=sharing.EVENTS_LIMIT_MAX
        ),
        "wait": wait,
    }


def _seen_args(args: dict) -> dict:
    """``session.seen``: the grant and a position. No reader is named: it is the caller."""
    _only(args, "grant_id", "revision", "seq")
    return {
        **_grant_ref(args),
        "seq": _int(args, "seq", default=0, low=0, high=grants.REVISION_MAX),
    }


def _frame_args(args: dict) -> dict:
    """``terminal.frame``: the grant, the fingerprint of the frame the caller already has (or
    none) and how long it may be held. Nothing else: no key, no size, no input."""
    _only(args, "grant_id", "revision", "have", "wait")
    have = args.get("have")
    if have is not None and not frames.valid_fingerprint(have):
        raise ch.BadArgs("have")
    return {**_grant_ref(args), "have": have, "wait": _wait(args)}


def _history_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "before")
    before = args.get("before")
    if not chat_store.valid_turn_id(before):
        raise ch.BadArgs("before")
    return {**_grant_ref(args), "before": before}


def _client_key(args: dict) -> str:
    """The caller's retry key: a UUID in its canonical form, kept exactly as it was sent."""
    raw = args.get("client_key")
    if not isinstance(raw, str) or len(raw) != 36:
        raise ch.BadArgs("client_key")
    try:
        canonical = str(uuid.UUID(raw))
    except ValueError:
        raise ch.BadArgs("client_key") from None
    if canonical != raw:
        raise ch.BadArgs("client_key")
    return raw


def _text(args: dict) -> str:
    text = args.get("text")
    if not isinstance(text, str) or not text.strip() or len(text) > inputs.MAX_TEXT:
        raise ch.BadArgs("text")
    return text


def _actor(args: dict) -> str:
    """An optional display label for who wrote the message on the peer's side. Cleaned like a
    peer name; shown and audited, never authority. Absent is empty."""
    raw = args.get("actor")
    if raw is None or raw == "":
        return ""
    if not isinstance(raw, str) or len(raw) > 4 * store.NAME_MAX:
        raise ch.BadArgs("actor")
    try:
        return store.clean_name(raw)
    except store.Invalid:
        raise ch.BadArgs("actor") from None


def _suggest_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "client_key", "text", "actor")
    return {
        **_grant_ref(args),
        "client_key": _client_key(args),
        "text": _text(args),
        "actor": _actor(args),
    }


def _upload_id(args: dict) -> str:
    upload_id = args.get("upload_id")
    if not grants.valid_grant_id(upload_id):  # the same shape: `store.new_grant_id`
        raise ch.BadArgs("upload_id")
    return upload_id


def _attachments(args: dict) -> list[str]:
    """Handles of finished uploads (#2518), at most the runtime's four, none twice."""
    raw = args.get("attachments")
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > uploads.ATTACHMENTS_MAX:
        raise ch.BadArgs("attachments")
    out = [_upload_id({"upload_id": a}) for a in raw]
    if len(set(out)) != len(out):
        raise ch.BadArgs("attachments")
    return out


def _send_args(args: dict) -> dict:
    _only(
        args,
        "grant_id",
        "revision",
        "client_key",
        "text",
        "actor",
        "expected_revision",
        "attachments",
        "call",
    )
    expected = args.get("expected_revision")
    if expected is not None and (type(expected) is not int or not 0 <= expected <= 2**53):
        raise ch.BadArgs("expected_revision")
    # Spoken on the peer's own call (#2518 P4): only ever ``true`` when present. It shapes how the
    # answer is phrased (the `shared_call` note) and asks for the turn's id back; it grants nothing.
    call = args.get("call", False)
    if call is not False and call is not True:
        raise ch.BadArgs("call")
    return {
        **_grant_ref(args),
        "client_key": _client_key(args),
        "text": _text(args),
        "actor": _actor(args),
        "expected_revision": expected,
        "attachments": _attachments(args),
        "call": call,
    }


def _send_now_args(args: dict) -> dict:
    """``input.send_now``: the grant and ONE queued turn id. The running turn is the owner's to
    pick; the operation id is the owner's to mint."""
    _only(args, "grant_id", "revision", "queued_turn_id")
    queued = args.get("queued_turn_id")
    if not chat_store.valid_turn_id(queued):
        raise ch.BadArgs("queued_turn_id")
    return {**_grant_ref(args), "queued_turn_id": queued}


def _upload_begin_args(args: dict) -> dict:
    """The grant, the retry key of THIS file, its size and (optionally) a plain extension. No
    name, no path: the stored name is the owner's."""
    _only(args, "grant_id", "revision", "client_key", "size", "ext")
    ext = args.get("ext", "")
    if not uploads.valid_ext(ext):
        raise ch.BadArgs("ext")
    return {
        **_grant_ref(args),
        "client_key": _client_key(args),
        "size": _int(args, "size", default=0, low=1, high=uploads.MAX_FILE_BYTES),
        "ext": ext,
    }


def _upload_chunk_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "upload_id", "offset", "data")
    return {
        **_grant_ref(args),
        "upload_id": _upload_id(args),
        "offset": _int(args, "offset", default=-1, low=0, high=uploads.MAX_FILE_BYTES),
        "data": uploads.decode_chunk(args.get("data")),
    }


def _upload_ref_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "upload_id")
    return {**_grant_ref(args), "upload_id": _upload_id(args)}


def _suggestions_args(args: dict) -> dict:
    _only(args, "grant_id", "revision")
    return _grant_ref(args)


def _status_args(args: dict) -> dict:
    """``input.status``: the grant and ONE retry key. Nothing else is accepted: no text, no
    operation id, no suggestion id, no other grant."""
    _only(args, "grant_id", "revision", "client_key")
    return {**_grant_ref(args), "client_key": _client_key(args)}


def _withdraw_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "suggestion_id")
    suggestion_id = args.get("suggestion_id")
    if not grants.valid_grant_id(suggestion_id):  # the same shape: `store.new_grant_id`
        raise ch.BadArgs("suggestion_id")
    return {**_grant_ref(args), "suggestion_id": suggestion_id}


def _access_request_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "level", "note")
    level = args.get("level")
    # A level above the lowest: asking for `view` is asking for nothing.
    if not isinstance(level, str) or level not in grants.LEVELS[1:]:
        raise ch.BadArgs("level")
    note = args.get("note")
    if note is None or note == "":
        note = ""
    elif not notes.valid_text(note) or len(note) > store.ACCESS_NOTE_MAX:
        raise ch.BadArgs("note")
    return {**_grant_ref(args), "level": level, "note": note}


def _access_status_args(args: dict) -> dict:
    _only(args, "grant_id", "revision")
    return _grant_ref(args)


#: A request id as a runtime mints one: short, printable, one line. It is only ever COMPARED
#: with the ids of the live snapshot's pending requests; it is never a key, a path or a query.
REQUEST_ID_MAX = 128
_REQUEST_ID_RE = re.compile(r"\A[\x21-\x7e]{1,128}\Z")
#: A decision kind's shape. Which kinds exist, and what each does, is the runtime's.
_CHOICE_RE = re.compile(r"\A[a-z][a-z_]{0,31}\Z")


def _options(args: dict) -> list[list[int]] | None:
    """For a question: the picked option INDEXES, one list per question. Never a label."""
    raw = args.get("options")
    if raw is None:
        return None
    if not isinstance(raw, list) or not 1 <= len(raw) <= native_questions.CLAUDE_MAX_QUESTIONS:
        raise ch.BadArgs("options")
    out = []
    for picked in raw:
        if not isinstance(picked, list) or not 1 <= len(picked) <= native_questions.MAX_OPTIONS:
            raise ch.BadArgs("options")
        if any(type(i) is not int or not 0 <= i < native_questions.MAX_OPTIONS for i in picked):
            raise ch.BadArgs("options")
        if len(set(picked)) != len(picked):
            raise ch.BadArgs("options")
        out.append(sorted(picked))
    return out


def _decision_args(args: dict) -> dict:
    _only(
        args,
        "grant_id",
        "revision",
        "request_id",
        "offer",
        "choice",
        "options",
        "client_key",
        "actor",
    )
    request_id, choice = args.get("request_id"), args.get("choice")
    # The offer the peer was shown for this request (`offers.token`): required, by shape here.
    if not offers.valid_token(args.get("offer")):
        raise ch.BadArgs("offer")
    if not isinstance(request_id, str) or _REQUEST_ID_RE.fullmatch(request_id) is None:
        raise ch.BadArgs("request_id")
    if not isinstance(choice, str) or _CHOICE_RE.fullmatch(choice) is None:
        raise ch.BadArgs("choice")
    return {
        **_grant_ref(args),
        "request_id": request_id,
        "offer": args["offer"],
        "choice": choice,
        "options": _options(args),
        "client_key": _client_key(args),
        "actor": _actor(args),
    }


def _note_text(args: dict) -> str:
    text = args.get("text")
    if not notes.valid_text(text):
        raise ch.BadArgs("text")
    return text


def _note_id(args: dict) -> str:
    note_id = args.get("note_id")
    if not grants.valid_grant_id(note_id):  # the same shape: `store.new_grant_id`
        raise ch.BadArgs("note_id")
    return note_id


def _note_list_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "after_seq", "limit", "cursor")
    cursor = args.get("cursor")
    if cursor is not None and not grants.valid_grant_id(cursor):
        raise ch.BadArgs("cursor")
    return {
        **_grant_ref(args),
        "after_seq": _int(args, "after_seq", default=0, low=0, high=grants.REVISION_MAX),
        "limit": _int(args, "limit", default=notes.PAGE_MAX, low=0, high=notes.PAGE_MAX),
        "cursor": cursor,
    }


def _note_add_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "client_key", "text", "actor")
    return {
        **_grant_ref(args),
        "client_key": _client_key(args),
        "text": _note_text(args),
        "actor": _actor(args),
    }


def _note_edit_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "note_id", "text")
    return {**_grant_ref(args), "note_id": _note_id(args), "text": _note_text(args)}


def _note_delete_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "note_id")
    return {**_grant_ref(args), "note_id": _note_id(args)}


def _note_read_args(args: dict) -> dict:
    _only(args, "grant_id", "revision", "seq")
    if "seq" not in args:
        raise ch.BadArgs("seq")
    return {
        **_grant_ref(args),
        "seq": _int(args, "seq", default=0, low=0, high=grants.REVISION_MAX),
    }


def _library_list_args(args: dict) -> dict:
    _only(args, "after", "limit")
    after = args.get("after")
    if after is not None and not grants.valid_grant_id(after):
        raise ch.BadArgs("after")
    limit = _int(args, "limit", default=library.LIST_LIMIT_MAX, low=1, high=library.LIST_LIMIT_MAX)
    return {"after": after, "limit": limit}


def _library_fetch_args(args: dict) -> dict:
    """``library.fetch``: the grant, the content revision the caller was listed, the digest of
    the file its first chunk named (absent for the first chunk) and the offset. Nothing else."""
    _only(args, "grant_id", "revision", "content", "digest", "offset")
    content, digest = args.get("content"), args.get("digest")
    if not library.valid_content(content):
        raise ch.BadArgs("content")
    if digest is not None and not library.valid_content(digest):
        raise ch.BadArgs("digest")
    return {
        **_grant_ref(args),
        "content": content,
        "digest": digest,
        "offset": _int(args, "offset", default=0, low=0, high=64 * 1024 * 1024),
    }


def _library_propose_args(args: dict) -> dict:
    """``library.propose`` (#2128 P3): the grant, the operation id the proposer minted, the
    revision the change was made against, the digest and size of the whole file, and one chunk
    at its offset. Nothing else: no path and no item id (the grant names the item)."""
    _only(
        args,
        "grant_id",
        "revision",
        "operation_id",
        "base_revision",
        "digest",
        "size",
        "offset",
        "data",
    )
    op, base, digest, data = (
        args.get("operation_id"),
        args.get("base_revision"),
        args.get("digest"),
        args.get("data"),
    )
    if not library_edit.valid_operation(op):
        raise ch.BadArgs("operation")
    if not library.valid_content(base):
        raise ch.BadArgs("base_revision")
    if not library.valid_content(digest):
        raise ch.BadArgs("digest")
    if not isinstance(data, str) or not data or len(data) > ch.OPEN_INFO_MAX:
        raise ch.BadArgs("data")
    return {
        **_grant_ref(args),
        "operation_id": op,
        "base_revision": base,
        "digest": digest,
        "size": _int(args, "size", default=0, low=1, high=library_edit.PROPOSAL_BYTES_MAX),
        "offset": _int(args, "offset", default=0, low=0, high=library_edit.PROPOSAL_BYTES_MAX),
        "data": data,
    }


def _library_proposal_status_args(args: dict) -> dict:
    _only(args, "grant_id", "operation_id")
    if not grants.valid_grant_id(args.get("grant_id")):
        raise ch.BadArgs("grant")
    if not library_edit.valid_operation(args.get("operation_id")):
        raise ch.BadArgs("operation")
    return {"grant_id": args["grant_id"], "operation_id": args["operation_id"]}


def _hint_args(args: dict) -> dict:
    """A hint names a grant and carries nothing else: no revision, no count, no content."""
    _only(args, "grant_id")
    if not grants.valid_grant_id(args.get("grant_id")):
        raise ch.BadArgs("grant")
    return {"grant_id": args["grant_id"]}


# ── pair mode ─────────────────────────────────────────────────────────
async def _pair_hello(channel: ch.Channel, args: dict) -> dict:
    fed, pairing = channel.context
    if fed._expire_due(pairing):  # the deadline holds without anybody polling
        raise ch.VerbError("closed")
    pairing.remote_name = args["name"]
    if args["endpoints"]:
        pairing.remote_endpoints = args["endpoints"]
    return {}


async def _pair_confirm(channel: ch.Channel, args: dict) -> dict:
    """The other operator confirmed. The answer says whether the peer is stored HERE, because the
    caller stores it only on ``ok``: ``{}`` when stored or still waiting for this operator, an
    error when this side ended without storing it. None of these codes is ``closed`` or
    ``timeout``, which the caller reads as "no answer" (``service.UNANSWERED``)."""
    fed, pairing = channel.context
    if pairing.state in ("committing", "done"):
        # Both confirmations crossed: this side's own call was answered first.
        await fed._maybe_finish(pairing)  # waits for a write under way
        if pairing.state == "done":
            return {}
        raise ch.VerbError("not_stored")
    if fed._expire_due(pairing):
        raise ch.VerbError("ended")
    pairing.remote_confirmed = True
    await fed._maybe_finish(pairing)
    if pairing.local_confirmed and pairing.state != "done":
        raise ch.VerbError("not_stored")  # both confirmed and the write here failed
    return {}


async def _pair_deny(channel: ch.Channel, args: dict) -> dict:
    fed, pairing = channel.context
    fed._end_pairing(pairing, "denied", "the other operator declined")
    return {}


# ── peer mode ─────────────────────────────────────────────────────────
async def _peer_hello(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    if args["endpoints"]:
        await asyncio.to_thread(fed.store.set_endpoints, peer_id, args["endpoints"])
    return {"protocol": APP_PROTOCOL}


async def _peer_ping(channel: ch.Channel, args: dict) -> dict:
    return {}


async def _peer_bye(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    fed.peer_left(peer_id)
    asyncio.get_running_loop().call_later(0.5, channel.close, "the peer revoked this instance")
    return {}


async def _note_changed(channel: ch.Channel, args: dict) -> dict:
    """The owner's hint that a thread changed (this instance is the RECEIVER). It carries no
    data and is not believed: this side reads the owner, in the background."""
    fed, peer_id = channel.context
    fed.peer_hint(peer_id, args["grant_id"], inbox.NOTE)
    return {}


async def _decision_changed(channel: ch.Channel, args: dict) -> dict:
    """The owner's hint that a session's pending requests changed. As above."""
    fed, peer_id = channel.context
    fed.peer_hint(peer_id, args["grant_id"], inbox.DECISION)
    return {}


def _table(mode: str, *entries: tuple) -> dict[str, ch.Verb]:
    return {
        name: ch.Verb(name, frozenset({mode}), validate, handle)
        for name, validate, handle in entries
    }


PAIR = _table(
    ch.MODE_PAIR,
    ("pair.hello", _pair_hello_args, _pair_hello),
    ("pair.confirm", _no_args, _pair_confirm),
    ("pair.deny", _no_args, _pair_deny),
)
PEER = _table(
    ch.MODE_PEER,
    ("peer.hello", _peer_hello_args, _peer_hello),
    ("peer.ping", _no_args, _peer_ping),
    ("peer.bye", _no_args, _peer_bye),
    # Sharing an API session, view only (#2054). The first four are answered by the OWNER of a
    # session; `share.changed` is the owner's hint to the receiver and carries no data.
    ("share.list", _share_list_args, sharing.share_list),
    ("session.snapshot", _snapshot_args, sharing.session_snapshot),
    ("session.events", _events_args, sharing.session_events),
    ("session.history", _history_args, sharing.session_history),
    # How far the peer has read (#2866): its own position under its own grant. Called only when
    # the owner's snapshot carries `reads`.
    ("session.seen", _seen_args, sharing.session_seen),
    ("share.changed", _no_args, sharing.share_changed),
    # The RECEIVER gives up one grant it holds (#2201), answered by the OWNER. It only narrows:
    # the check and the end are one fenced transaction (`grants.leave`).
    ("share.leave", _leave_args, sharing.share_leave),
    # Input (#2057), answered by the OWNER. None of them changes a grant.
    ("input.suggest", _suggest_args, inputs.input_suggest),
    ("input.suggestions", _suggestions_args, inputs.input_suggestions),
    ("input.withdraw", _withdraw_args, inputs.input_withdraw),
    ("input.send", _send_args, inputs.input_send),
    # What became of one of the caller's own messages (#2061): a read, no text.
    ("input.status", _status_args, inputs.input_status),
    # Send now and files for the next message (#2518), answered by the OWNER at level `send`.
    # Offered in the snapshot's `tools`: a guest calls them only when its owner lists them.
    ("input.send_now", _send_now_args, inputs.input_send_now),
    ("input.upload_begin", _upload_begin_args, inputs.input_upload_begin),
    ("input.upload_chunk", _upload_chunk_args, inputs.input_upload_chunk),
    ("input.upload_end", _upload_ref_args, inputs.input_upload_end),
    ("input.upload_cancel", _upload_ref_args, inputs.input_upload_cancel),
    # Working together (#2059), answered by the OWNER. None of them changes a grant.
    ("access.request", _access_request_args, together.access_request),
    ("access.status", _access_status_args, together.access_status),
    # The peer takes its own pending request back (#2062): it narrows.
    ("access.withdraw", _access_status_args, together.access_withdraw),
    ("decision.answer", _decision_args, together.decision_answer),
    ("note.list", _note_list_args, notes.note_list),
    ("note.add", _note_add_args, notes.note_add),
    ("note.edit", _note_edit_args, notes.note_edit),
    ("note.delete", _note_delete_args, notes.note_delete),
    ("note.read", _note_read_args, notes.note_mark_read),
    # The owner's hints to the RECEIVER: a grant id, no data.
    ("note.changed", _hint_args, _note_changed),
    ("decision.changed", _hint_args, _decision_changed),
    # A terminal session's current screen as a redacted text frame, view only (#2056). Answered
    # by the OWNER; it reads, and nothing on this channel types into or resizes a terminal.
    ("terminal.frame", _frame_args, terminal.terminal_frame),
    # Delivered secrets (#2500 P1). `deliver`, `renew` and `revoke` are the OWNER's frames, answered
    # by the RECEIVER; `ack` is the receiver's acknowledgement, answered by the owner under the
    # variable branch of `grants.authorize`. None of them changes a session grant.
    ("variable.deliver", secret_delivery.deliver_args, secret_delivery.variable_deliver),
    ("variable.renew", secret_delivery.renew_args, secret_delivery.variable_renew),
    ("variable.revoke", secret_delivery.revoke_args, secret_delivery.variable_revoke),
    ("variable.ack", secret_delivery.ack_args, secret_delivery.variable_ack),
    ("variable.fetch", secret_delivery.fetch_args, secret_delivery.variable_fetch),
    # Library items shared with a peer (#2128). The first two are answered by the OWNER (each
    # checked against its library grant on every call); `library.changed` is the owner's hint
    # to the RECEIVER and carries no data.
    ("library.list", _library_list_args, library.library_list),
    ("library.fetch", _library_fetch_args, library.library_fetch),
    ("library.changed", _no_args, library.library_changed),
    # Proposed changes under an `edit` grant (#2128 P3), answered by the OWNER: the change is
    # recorded with its receipt and waits for the owner (or its opt-in automatic apply).
    ("library.propose", _library_propose_args, library_edit.library_propose),
    (
        "library.proposal_status",
        _library_proposal_status_args,
        library_edit.library_proposal_status,
    ),
    # Shared artifact repositories, read access (#2347 P2). Answered by the repository's HOST,
    # each behind a repository grant; `repo.blob` serves only a blob the granted item revision
    # names, inside the bulk sub-budget. `repo.changed` is the host's data-free hint.
    ("repo.list", repos.list_args, repos.repo_list),
    ("repo.items", repos.items_args, repos.repo_items),
    ("repo.manifest", repos.manifest_args, repos.repo_manifest),
    ("repo.blob", repos.blob_args, repos.repo_blob),
    ("repo.changed", _no_args, repos.repo_changed),
    # Contributions (#2347 P3). `repo.offer` and `repo.offer_status` are answered by the HOST
    # (`contribute`, and `read` for the status of the caller's own offer); `offer.manifest` and
    # `offer.blob` are the host's PULLS, answered by the CONTRIBUTOR only for an offer it made to
    # that host, while it is open.
    ("repo.offer", repo_contrib.offer_args, repo_contrib.repo_offer),
    ("repo.offer_status", repo_contrib.status_args, repo_contrib.repo_offer_status),
    ("offer.manifest", repo_outbox.manifest_args, repo_outbox.offer_manifest),
    ("offer.blob", repo_outbox.blob_args, repo_outbox.offer_blob),
    # Rooms (#2594, #2527 P3). Answered by the room's HOST, each behind a room grant: a paired
    # instance's operator reads the room through the one export projection, posts as its member
    # under the grant's fence, and leaves. `room.changed` is the host's data-free hint.
    ("room.list", rooms_fed.list_args, rooms_fed.room_list),
    ("room.events", rooms_fed.events_args, rooms_fed.room_events),
    ("room.history", rooms_fed.history_args, rooms_fed.room_history),
    ("room.post", rooms_fed.post_args, rooms_fed.room_post),
    ("room.post_status", rooms_fed.status_args, rooms_fed.room_post_status),
    ("room.seen", rooms_fed.seen_args, rooms_fed.room_seen),
    ("room.leave", rooms_fed.leave_args, rooms_fed.room_leave),
    # A paired instance's own bots in a room hosted here (#2597, #2527 P4). Answered by the
    # HOST behind the caller's room grant: its bots as members (at most the grant's `bots`),
    # the dispatches to them it has not taken, what one holds (the export projection), and
    # what became of it. The bots run on the caller's instance; nothing here runs them.
    ("room.bot_join", rooms_fed.bot_join_args, rooms_fed.room_bot_join),
    ("room.bot_set", rooms_fed.bot_set_args, rooms_fed.room_bot_set),
    ("room.bot_leave", rooms_fed.bot_leave_args, rooms_fed.room_bot_leave),
    ("room.bot_work", rooms_fed.bot_work_args, rooms_fed.room_bot_work),
    ("room.bot_turn", rooms_fed.bot_turn_args, rooms_fed.room_bot_turn),
    # The room's guardrails (#2605), which the caller's bots are told with every turn.
    ("room.bot_rules", rooms_fed.bot_rules_args, rooms_fed.room_bot_rules),
    ("room.bot_state", rooms_fed.bot_state_args, rooms_fed.room_bot_state),
    ("room.bot_answer", rooms_fed.bot_answer_args, rooms_fed.room_bot_answer),
    ("room.changed", _no_args, rooms_fed.room_changed),
)
