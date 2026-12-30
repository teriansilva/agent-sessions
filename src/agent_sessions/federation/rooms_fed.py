"""Rooms over federation, the HOST side (#2594, #2527 P3).

The host's operator invites one paired instance into one room hosted here (``room_grants`` in
``federation.db``). Pairing alone gives nothing. Its operator then reads the room live, writes in
it, and addresses the host's bots that answer everyone in the room. The room, its bots and their
sessions stay here. This module holds the rules for those grants, THE per-call check every room
verb passes, the ONE export projection every read goes through, and the verbs a peer calls:

* ``room.list``: the caller's own live room grants (room, title, its name in the room, end);
* ``room.events``: messages after a sequence number, the dispatch states that changed after a
  change mark, and the members as a peer may see them. Marks the caller present;
* ``room.history``: one older page, never below where the member reads from;
* ``room.post``: one message, written as the caller's member, under the grant's fence;
* ``room.post_status``: what became of one of the caller's message keys;
* ``room.seen``: how far the caller has read (#2866), moved forward on its own member only;
* ``room.leave``: the caller ends its own grant.

And for the caller's OWN bots (#2597, #2527 P4), run on the caller's instance: ``room.bot_join``,
``room.bot_set`` and ``room.bot_leave`` (its bots as members, at most as many as the grant's
``bots``), ``room.bot_work`` (the dispatches to them it has not taken), ``room.bot_turn`` (what one
of them holds, through the same projection), ``room.bot_rules`` (the room's guardrails, #2605),
``room.bot_state`` and ``room.bot_answer`` (what became of it; the answer is posted once).

``room.changed`` is the host's hint to the RECEIVER (no data; the receiver reads the host).

**One refusal code.** Whatever fails (no grant, another peer's, a stale revision, expired or
ended, an untrusted peer, an archived or deleted room, a member row that is gone), the peer hears
``no_grant``; the reason is logged here.

**Every call is authorized twice**: on arrival and again as the last ``await`` before the answer,
after the answer was built.

**The fence orders the two stores** (``federation.db`` and ``rooms.db`` have no shared
transaction): a peer's post holds its grant's fence across the check and the ``rooms.db``
transaction; a bot's turn holds it across its admission (``rooms._guard``); every write that ends
a room grant holds it (``store.Store``). Each lands wholly before an end or is refused after it.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import re
import time

from .. import error_text, read_receipts, rooms, share_api, template_secrets
from ..error_text import said
from . import channel as ch
from . import fence, grants, identity, store

log = logging.getLogger(__name__)

LEVEL = "member"
DAY = 86400
DEFAULT_EXPIRY_S = 30 * DAY
EXPIRY_CHOICES_S = (7 * DAY, 30 * DAY, 90 * DAY)
MAX_EXPIRY_S = 90 * DAY
MIN_EXPIRY_S = 60

NO_GRANT = "no_grant"
UNAVAILABLE = "unavailable"
BUSY = "busy"
CONFLICT = "conflict"

#: Every answer, envelope included, as `channel.encode_answer` writes it.
BUDGET = 200 * 1024
#: A member read (or the host operator's view) within this long is "here now".
PRESENT_S = 60.0
#: A peer message: at most this many characters, AND the room's own byte cap.
TEXT_MAX_CHARS = 20_000
PAGE_MAX = rooms.PAGE_MAX
#: What a guest's build accepts in one page (`room_remote`): it refuses the whole page over
#: either, so the host sends no more. A room itself has no such limit (#2994).
MEMBERS_SHOWN = 200
TO_SHOWN = 50
SEQ_MAX = 2**53
HANDLE_LEN = 16

_HANDLE_RE = re.compile(r"\A[0-9a-f]{16}\Z")
_ROOM_RE = re.compile(r"\A[0-9a-f]{32}\Z")
_KEY_RE = re.compile(r"\A[A-Za-z0-9_-]{8,64}\Z")

#: ``{(room id, member id): monotonic time of its last read}``. Display only, this process.
_presence: dict[tuple[str, str], float] = {}


def _clock() -> float:
    """The host's clock: the only one that decides expiry."""
    return time.time()


def wire_size(result: dict) -> int:
    return len(ch.encode_answer({"ok": True, "result": result}))


def touch(room_id: str, member_id: str) -> None:
    _presence[(room_id, member_id)] = time.monotonic()
    if len(_presence) > 10_000:  # bounded: drop what nobody is reading any more
        cut = time.monotonic() - PRESENT_S
        for k in [k for k, at in _presence.items() if at < cut]:
            _presence.pop(k, None)


def here(room_id: str, member_id: str) -> bool:
    at = _presence.get((room_id, member_id))
    return at is not None and time.monotonic() - at < PRESENT_S


def handle(room_id: str, member_id: str) -> str:
    """The opaque name a peer gets for a member: a bot's member id is its session's creation id,
    which never leaves this instance. Raises ``SecretKeyUnavailable`` (fail closed)."""
    return template_secrets.keyed_digest("room-member", f"{room_id}\0{member_id}")[:HANDLE_LEN]


# ── the operator's rules ──────────────────────────────────────────────
def _expiry(expires_in: object) -> float:
    if expires_in is None:
        return float(DEFAULT_EXPIRY_S)
    if isinstance(expires_in, bool) or not isinstance(expires_in, int | float):
        raise grants.GrantError(
            "invalid",
            said(
                "expires_in must be a number of seconds",
                "errorsFederation.common.expiresNumberSeconds",
            ),
        )
    seconds = float(expires_in)
    if not math.isfinite(seconds) or not MIN_EXPIRY_S <= seconds <= MAX_EXPIRY_S:
        raise grants.GrantError(
            "invalid",
            said(
                f"expires_in must be between {MIN_EXPIRY_S} seconds and {MAX_EXPIRY_S // DAY} days",
                "errorsFederation.roomsFed.expiresBetween",
                min=MIN_EXPIRY_S,
                days=str(MAX_EXPIRY_S // DAY),
            ),
        )
    return seconds


def _code(exc: store.StoreError) -> str:
    if isinstance(exc, store.NotFound):
        return "not_found"
    if isinstance(exc, store.Conflict):
        return "conflict"
    if isinstance(exc, store.StoreBusy | store.Busy):
        return "busy"
    return "store"


def invite(
    st: store.Store,
    *,
    room_id: str,
    peer_id: object,
    expires_in: object,
    history: object,
    bots: object = 0,
) -> dict:
    """Invite ``peer_id`` into one room hosted here. Blocking. The grant first, then the member
    row; when the member step fails the grant ends in the same request (``room_ended``), and a
    grant left without its member (a crash between) authorizes nothing (``authorize``)."""
    if not isinstance(peer_id, str) or not identity.PEER_ID_RE.fullmatch(peer_id):
        raise grants.GrantError(
            "not_found", said("unknown peer", "errorsFederation.common.unknownPeer"), status=404
        )
    if not isinstance(history, bool):
        raise grants.GrantError(
            "invalid",
            said("history must be true or false", "errorsFederation.roomsFed.historyTrueFalse"),
        )
    allowed = _bots(bots)
    seconds = _expiry(expires_in)
    room = rooms.get(room_id)  # RoomError for an unknown room
    if room["archived"] is not None:
        raise grants.GrantError(
            "conflict",
            said("this room is archived", "errorsFederation.roomsFed.roomArchived"),
            status=409,
        )
    peer = st.get(peer_id)
    if peer is None or not peer.trusted:
        raise grants.GrantError(
            "not_found", said("unknown peer", "errorsFederation.common.unknownPeer"), status=404
        )
    now = _clock()
    try:
        grant = st.create_room_grant(
            room_id=room_id, peer_id=peer_id, expires_at=now + seconds, now=now, bots=allowed
        )
    except store.StoreError as exc:
        raise grants.GrantError(_code(exc), error_text.of(exc), status=exc.status) from exc
    try:
        member = rooms.add_peer(
            room_id, peer_id=peer_id, grant_id=grant.grant_id, name=peer.name, history=history
        )
    except BaseException:
        with contextlib.suppress(store.StoreError, OSError):
            st.revoke_room_grant(grant.grant_id, reason="room_ended")
        raise
    return {**member, "access": public(grant)}


#: What the host may let a member bring of its own bots (#2597): none, one, or three.
BOTS_CHOICES = (0, 1, store.ROOM_BOTS_MAX)


def _bots(raw: object) -> int:
    if type(raw) is not int or raw not in BOTS_CHOICES:
        raise grants.GrantError(
            "invalid", said("bots is 0, 1 or 3", "errorsFederation.roomsFed.bots")
        )
    return raw


def set_bots(st: store.Store, room_id: str, grant_id: object, bots: object) -> dict:
    """The host operator changes how many of its own bots a member may bring. Lowering it takes
    no bot out (remove one from the people list); it refuses new ones. Blocking."""
    allowed = _bots(bots)
    if not grants.valid_grant_id(grant_id):
        raise grants.GrantError(
            "not_found", said("unknown access", "errorsFederation.common.unknownAccess"), status=404
        )
    current = st.get_room_grant(grant_id)
    if current is None or current.room_id != room_id or not current.live(_clock()):
        raise grants.GrantError(
            "not_found", said("unknown access", "errorsFederation.common.unknownAccess"), status=404
        )
    try:
        return public(st.set_room_grant_bots(grant_id, allowed))
    except store.StoreError as exc:
        raise grants.GrantError(_code(exc), error_text.of(exc), status=exc.status) from exc


def end(st: store.Store, room_id: str, grant_id: object) -> dict:
    """The host operator ends one peer's access to one room. The grant ends first (under its
    fence), then its member leaves. Idempotent. Blocking."""
    if not grants.valid_grant_id(grant_id):
        raise grants.GrantError(
            "not_found", said("unknown access", "errorsFederation.common.unknownAccess"), status=404
        )
    current = st.get_room_grant(grant_id)
    if current is None or current.room_id != room_id:
        raise grants.GrantError(
            "not_found", said("unknown access", "errorsFederation.common.unknownAccess"), status=404
        )
    try:
        grant = st.revoke_room_grant(grant_id)
    except store.StoreError as exc:
        raise grants.GrantError(_code(exc), error_text.of(exc), status=exc.status) from exc
    rooms.peers_left([grant_id])
    return public(grant)


def end_for_room(st: store.Store, room_id: str) -> None:
    """The room was archived or deleted: every grant of it ends, and its peers leave. Best
    effort (the per-call check refuses an archived or missing room anyway). Blocking."""
    try:
        ended = st.end_room_grants_for_room(room_id)
    except (store.StoreError, OSError):
        log.exception("federation: ending the grants of an archived room failed")
        return
    with contextlib.suppress(rooms.RoomError):
        rooms.peers_left([g.grant_id for g in ended])


def public(grant: store.RoomGrant) -> dict:
    """A room grant as the operator API shows it."""
    return {
        "grant_id": grant.grant_id,
        "room_id": grant.room_id,
        "peer_id": grant.peer_id,
        "level": LEVEL,
        "expires_at": grant.expires_at,
        "revision": grant.revision,
        "state": grant.state if grant.live(_clock()) or grant.state != "live" else "expired",
        "ended_at": grant.ended_at,
        "end_reason": grant.end_reason,
        "bots": grant.bots,
    }


def shown(st: store.Store, room: dict) -> dict:
    """The room as its host's page shows it: each peer member gets its grant's state NOW (one
    read) and whether it is here. Never raises for an unreadable federation store: a peer whose
    grant can't be read shows as ``unknown``."""
    peers = [m for m in room.get("members", []) if m.get("kind") == rooms.PEER]
    by_id: dict[str, store.RoomGrant] = {}
    if peers:
        try:
            by_id = st.room_grants_by_id([m["grant_id"] for m in peers if m.get("grant_id")])
        except (store.StoreError, OSError):
            by_id = {}
            log.warning("federation: room grants unreadable for the room view")
        names = {}
        with contextlib.suppress(store.StoreError, OSError):
            names = {p.peer_id: p.name for p in st.list_peers()}
        for m in peers:
            grant = by_id.get(m.get("grant_id") or "")
            m["access"] = public(grant) if grant else {"state": "unknown"}
            m["peer_name"] = names.get(m.get("peer_id") or "")
            m["here"] = here(room["id"], m["id"])
    return room


# ── THE per-call check ────────────────────────────────────────────────
def _refused(reason: str, peer_id: str, room_id: object) -> None:
    # Local only: the peer hears `no_grant` whatever this says.
    log.info("federation: room request refused (%s) peer=%s room=%.40r", reason, peer_id, room_id)


def _granted(
    st: store.Store, room_id: object, peer_id: str, revision: object
) -> store.RoomGrant | None:
    if not isinstance(room_id, str) or not _ROOM_RE.fullmatch(room_id):
        return _refused("malformed", peer_id, room_id)
    if not grants.valid_revision(revision):
        return _refused("malformed revision", peer_id, room_id)
    try:
        grant, peer_state = st.room_grant_and_peer_state(room_id, peer_id)
    except (store.StoreError, OSError, ValueError) as exc:
        return _refused(f"store unreadable: {type(exc).__name__}", peer_id, room_id)
    if peer_state != "trusted":
        return _refused("peer not trusted", peer_id, room_id)
    if grant is None:
        return _refused("no live grant", peer_id, room_id)
    if grant.principal != store.principal_of(peer_id):
        return _refused("another principal's grant", peer_id, room_id)
    if grant.expires_at <= _clock():
        return _refused("grant expired", peer_id, room_id)
    if grant.revision != revision:
        return _refused("stale revision", peer_id, room_id)
    return grant


def authorize(
    st: store.Store, room_id: object, peer_id: str, revision: object
) -> tuple[store.RoomGrant, dict] | None:
    """THE per-call check: ``(grant, member)`` when ``peer_id`` may use ``room_id`` RIGHT NOW at
    ``revision``, else ``None``. The store is read, the room is asked for the CURRENT member the
    grant names (and that it is open), and the store is read AGAIN; the grant returned is the
    second read's and must be the same grant. Plain reads only. Blocking."""
    first = _granted(st, room_id, peer_id, revision)
    if first is None:
        return None
    try:
        member = rooms.peer_member(first.room_id, first.grant_id)
        room = rooms.get(first.room_id) if member is not None else None
    except rooms.RoomError as exc:
        return _refused(f"room unreadable: {exc}", peer_id, room_id)
    if member is None or room is None:
        return _refused("no current member for the grant", peer_id, room_id)
    if room["archived"] is not None:
        return _refused("room archived", peer_id, room_id)
    grant = _granted(st, room_id, peer_id, revision)
    if grant is None:
        return None
    if grant.grant_id != first.grant_id:
        return _refused("the grant changed", peer_id, room_id)
    return grant, member


def grant_live(room_id: str, peer_id: str, grant_id: str) -> bool:
    """For a bot's turn (`rooms.admits`, inside the session's write fence AND the grant's
    fence): the grant is the live grant of ``peer_id`` for ``room_id`` and the peer is trusted.
    Blocking; raises when the store can't be read (the caller refuses)."""
    grant, peer_state = store.Store().room_grant_and_peer_state(room_id, peer_id)
    return (
        peer_state == "trusted"
        and grant is not None
        and grant.grant_id == grant_id
        and grant.expires_at > _clock()
    )


@contextlib.contextmanager
def turn_fence(grant_id: str | None):
    """Held around a peer-written turn's admission (`rooms._guard`): an end of that grant lands
    wholly before (the admission refuses) or after (the turn was admitted). ``None``: the
    operator wrote it, nothing to hold. Raises ``fence.FenceBusy`` when it can't be had."""
    if grant_id is None:
        yield
        return
    with fence.hold(store.Store().directory, [grant_id], timeout=fence.DELIVERY_WAIT_S):
        yield


async def _authorize(
    fed, peer_id: str, args: dict, *, same: tuple[store.RoomGrant, dict] | None = None
) -> tuple[store.RoomGrant, dict]:
    """The per-call check. ``same``: the first check's answer; the final check must find THAT
    grant and THAT member again, not merely a grant at the same revision (a grant made by a
    later invite starts at revision 1 too, with its own ``read_from``)."""
    found = await asyncio.to_thread(
        authorize, fed.store, args["room_id"], peer_id, args["revision"]
    )
    if found is None:
        raise ch.VerbError(NO_GRANT)
    if same is not None and (
        found[0].grant_id != same[0].grant_id or found[1]["id"] != same[1]["id"]
    ):
        _refused("the grant changed during the call", peer_id, args["room_id"])
        raise ch.VerbError(NO_GRANT)
    return found


# ── THE export projection ─────────────────────────────────────────────
def _author(room_id: str, row: dict | None, me: dict) -> dict:
    if row is None:
        return {"kind": "peer", "name": "someone", "mine": False}
    if row["kind"] == rooms.OPERATOR:
        return {"kind": "host", "name": None, "mine": False}
    if row["kind"] == rooms.BOT:
        return {"kind": "bot", "name": row["nick"], "mine": False}
    if row["kind"] == rooms.PEER_BOT:
        # A paired instance's own bot (#2597): a bot to everyone, ``mine`` to its owner. No
        # field a P3 receiver doesn't know, so an older member can still read the room.
        return {"kind": "bot", "name": row["nick"], "mine": row["owner"] == me["id"]}
    if row["kind"] == rooms.VISITOR:
        # Came in through the host's public link (#2527 P5). Shown as a person with a marked
        # name: a kind an older member doesn't know would make it refuse the whole page.
        return {"kind": "peer", "name": f"{row['nick']} (visitor)", "mine": False}
    return {"kind": "peer", "name": row["nick"], "mine": row["id"] == me["id"]}


def project(room_id: str, raw: dict, me: dict) -> dict:
    """Everything a peer member reads of a room, from `rooms.peer_read`'s raw rows. Text is
    redacted (`share_api.redactor()`), authors are named, attachments become names, bots are
    opaque handles, and nothing else of a member, a session or a turn leaves. Messages below
    the member's ``read_from`` are never in it. A message that can't be projected is WITHHELD
    (counted). Raises ``RedactionUnavailable`` / ``SecretKeyUnavailable``: the caller answers
    ``unavailable`` and sends nothing. Blocking."""
    redact = share_api.redactor()
    floor = int(me["read_from"])
    members = {m["id"]: m for m in raw["members"]}
    handles = {mid: handle(room_id, mid) for mid in members}
    messages: list[dict] = []
    withheld = 0
    for row in raw["messages"]:
        if row["seq"] < floor:
            continue  # never sent: the member reads from `read_from` on
        try:
            addressed = json.loads(row["addressed"]) if row["addressed"] else []
            files = rooms._file_names(rooms._files(row["attachments"]))
            messages.append(
                {
                    "seq": int(row["seq"]),
                    "ts": float(row["ts"]),
                    "author": _author(room_id, members.get(row["author"]), me),
                    "text": redact(row["text"]),
                    "to": [handles[m] for m in addressed if m in handles][:TO_SHOWN],
                    "files": [redact(n) for n in files],
                    "reply": bool(row["dispatch"]),
                }
            )
        except template_secrets.RedactionUnavailable:
            raise
        except Exception:  # noqa: BLE001 — a row it can't shape is withheld, never sent raw
            withheld += 1
    dispatches = [
        {
            "seq": int(d["seq"]),
            "bot": handles[d["target"]],
            "state": rooms.COARSE.get(d["state"], "working"),
            "reply_seq": d["reply_seq"],
            "mark": int(d["mark"]),
        }
        for d in raw["dispatches"]
        if d["target"] in handles and d["seq"] >= floor
    ]
    shown_members = []
    # A visitor (#2527 P5) is named on their messages, not listed.
    listed = [m for m in raw["members"] if m["left"] is None and m["kind"] != rooms.VISITOR]
    for m in _first_shown(listed, me, {d["target"] for d in raw["dispatches"]}):
        entry = {"handle": handles[m["id"]], "kind": _author(room_id, m, me)["kind"]}
        if m["kind"] == rooms.OPERATOR:
            entry["here"] = here(room_id, m["id"])
        elif m["kind"] == rooms.PEER:
            entry.update(name=m["nick"], mine=m["id"] == me["id"], here=here(room_id, m["id"]))
        elif m["kind"] == rooms.PEER_BOT:
            entry.update(
                name=m["nick"],
                mine=m["owner"] == me["id"],
                answers_everyone=m["answers_to"] == rooms.EVERYONE,
                ready=True,
                working=m["id"] in raw["working"],
            )
        else:
            spec = json.loads(m["specialist"]) if m["specialist"] else None
            entry.update(
                name=m["nick"],
                answers_everyone=m["answers_to"] == rooms.EVERYONE,
                ready=m["session_key"] is not None,
                working=m["id"] in raw["working"],
                specialist=redact(spec.get("title")) if isinstance(spec, dict) else None,
            )
        shown_members.append(entry)
    return {
        "title": redact(raw["title"]),
        "read_from": floor,
        "last_seq": int(raw["last_seq"]),
        "messages": messages,
        "withheld": withheld,
        "dispatches": dispatches,
        "members": shown_members,
    }


def _first_shown(listed: list[dict], me: dict, on_page: set[str]) -> list[dict]:
    """The members a guest's page names, in the room's order: all of them up to
    :data:`MEMBERS_SHOWN`; in a larger room the guest and its own bots, the host, and the bots
    this page is about come first. The page says that the list is not complete; a bot that is
    not listed can still be addressed by its name."""
    if len(listed) <= MEMBERS_SHOWN:
        return listed

    def rank(m: dict) -> int:
        if m["id"] == me["id"] or m["owner"] == me["id"]:
            return 0
        return 1 if m["kind"] == rooms.OPERATOR else 2 if m["id"] in on_page else 3

    keep = {m["id"] for m in sorted(listed, key=rank)[:MEMBERS_SHOWN]}
    return [m for m in listed if m["id"] in keep]


def _fit(result: dict, *, drop_newest: bool) -> tuple[bool, bool]:
    """Shrink the answer until it fits :data:`BUDGET`: messages first, then dispatch changes
    (the newest ones; their cursor then continues after the last one sent). Returns whether
    messages, and whether dispatch changes, were dropped. ``drop_newest``: a forward read keeps
    the oldest messages; a page backwards keeps the newest."""
    messages = dispatches = False
    while result["messages"] and wire_size(result) > BUDGET:
        result["messages"].pop(-1 if drop_newest else 0)
        messages = True
    while result["dispatches"] and wire_size(result) > BUDGET:
        result["dispatches"].pop()
        dispatches = True
    return messages, dispatches


# ── validators ────────────────────────────────────────────────────────
def _only(args: dict, *allowed: str) -> None:
    if set(args) - set(allowed):
        raise ch.BadArgs("unknown argument")


def _ref(args: dict) -> dict:
    room_id, revision = args.get("room_id"), args.get("revision")
    if not isinstance(room_id, str) or not _ROOM_RE.fullmatch(room_id):
        raise ch.BadArgs("room_id")
    if not grants.valid_revision(revision):
        raise ch.BadArgs("revision")
    return {"room_id": room_id, "revision": revision}


def _seq(value: object, name: str, *, optional: bool = True) -> int | None:
    if value is None and optional:
        return None
    if type(value) is not int or not 0 <= value <= SEQ_MAX:
        raise ch.BadArgs(name)
    return value


def _limit(args: dict) -> int:
    limit = args.get("limit", 50)
    if type(limit) is not int or not 1 <= limit <= PAGE_MAX:
        raise ch.BadArgs("limit")
    return limit


def list_args(args: dict) -> dict:
    _only(args)
    return {}


def events_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "after", "since", "limit", "reads")
    reads = args.get("reads")
    if reads is not None and not read_receipts.valid_tag(reads):
        raise ch.BadArgs("reads")
    return {
        **_ref(args),
        "reads": reads,
        "after": _seq(args.get("after"), "after"),
        "since": _seq(args.get("since"), "since"),
        "limit": _limit(args),
    }


def history_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "before", "limit")
    return {**_ref(args), "before": _seq(args.get("before"), "before"), "limit": _limit(args)}


def post_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "client_key", "text", "to")
    key, text, to = args.get("client_key"), args.get("text"), args.get("to", [])
    if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
        raise ch.BadArgs("client_key")
    if not isinstance(text, str) or not 1 <= len(text) <= TEXT_MAX_CHARS:
        raise ch.BadArgs("text")
    if (
        not isinstance(to, list)
        or not all(isinstance(t, str) and _HANDLE_RE.fullmatch(t) for t in to)
        or len(set(to)) != len(to)
    ):
        raise ch.BadArgs("to")
    return {**_ref(args), "client_key": key, "text": text, "to": to}


def status_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "client_key")
    key = args.get("client_key")
    if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
        raise ch.BadArgs("client_key")
    return {**_ref(args), "client_key": key}


def seen_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "seq")
    return {**_ref(args), "seq": _seq(args.get("seq"), "seq", optional=False)}


def leave_args(args: dict) -> dict:
    _only(args, "room_id", "revision")
    return _ref(args)


# ── host verbs ────────────────────────────────────────────────────────
def _list_entries(st: store.Store, peer_id: str) -> tuple[str | None, list[tuple[str, dict]]]:
    """``(grant id, entry)`` pairs: the grant id stays here (the final check compares it), only
    the entry is sent."""
    peer_state, live = st.live_room_grants_of(peer_id, now=_clock())
    if peer_state != "trusted" or not live:
        return peer_state, []
    redact = share_api.redactor()
    members = rooms.peer_members([g.grant_id for g in live])
    out = []
    for grant in live:
        m = members.get(grant.grant_id)
        if m is None or m["room_archived"] is not None:
            continue  # its member is gone or the room is archived: the check refuses it too
        out.append(
            (
                grant.grant_id,
                {
                    "room_id": grant.room_id,
                    "title": redact(m["room_title"]),
                    "nick": m["nickname"],
                    "read_from": m["read_from"],
                    "expires_at": grant.expires_at,
                    "revision": grant.revision,
                },
            )
        )
    return peer_state, out


def _unavailable(exc: BaseException) -> ch.VerbError:
    log.warning("federation: a room answer could not be built (%s)", type(exc).__name__)
    return ch.VerbError(UNAVAILABLE)


_FAIL_CLOSED = (
    template_secrets.RedactionUnavailable,
    template_secrets.SecretKeyUnavailable,
    rooms.RoomError,
)


async def room_list(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    try:
        peer_state, entries = await asyncio.to_thread(_list_entries, fed.store, peer_id)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None
    if peer_state != "trusted":
        raise ch.VerbError(NO_GRANT)
    result = {"rooms": [e for _gid, e in entries]}
    if wire_size(result) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    # The second check, the last await: only the SAME grants, still live at the revision listed.
    peer_state, live = await asyncio.to_thread(fed.store.live_room_grants_of, peer_id, now=_clock())
    if peer_state != "trusted":
        raise ch.VerbError(NO_GRANT)
    still = {(g.grant_id, g.room_id, g.revision) for g in live}
    result["rooms"] = [e for gid, e in entries if (gid, e["room_id"], e["revision"]) in still]
    return result


def project_readers(room_id: str, raw: dict, me: dict) -> dict:
    """Who else has read how far, for a peer member (#2866): the host and the other people on
    paired instances, as the opaque handles and names it already gets; never a visitor, and
    nothing about messages below its own ``read_from``."""
    people = rooms.readers(
        raw["members"],
        me=me["id"],
        floor=int(me["read_from"]),
        kinds=(rooms.OPERATOR, rooms.PEER),
    )
    return read_receipts.block(
        [
            {
                **p,
                "id": handle(room_id, p["id"]),
                "kind": "host" if p["kind"] == rooms.OPERATOR else "peer",
                "name": None if p["kind"] == rooms.OPERATOR else p["name"],
            }
            for p in people
        ]
    )


def _events(room_id: str, me: dict, args: dict) -> dict:
    raw = rooms.peer_read(
        room_id,
        read_from=me["read_from"],
        after=args["after"] if args["after"] is not None else None,
        limit=args["limit"],
        since=args["since"],
    )
    result = project(room_id, raw, me)
    if args["reads"] is not None:
        # Only for a build that asked: an older one refuses a page with a field it doesn't know.
        reads = project_readers(room_id, raw, me)
        if reads["tag"] != args["reads"]:
            result["reads"] = reads
    else:
        # A build that reads the room but never says how far. Written once.
        mine = next((m for m in raw["members"] if m["id"] == me["id"]), None)
        if mine is not None and mine["seen"] is None:
            with contextlib.suppress(rooms.RoomError):  # a busy store never fails the read
                rooms.mark_seen(room_id, me["id"], rooms.CANT_TELL)
    scanned = [r["seq"] for r in raw["messages"]]
    full = len(scanned) >= args["limit"]
    after = args["after"]
    if after is None:
        # The newest page: the next poll continues after it.
        newest = max(raw["last_seq"], me["read_from"] - 1)
        result["next_after"] = max(scanned) if scanned else newest
    else:
        # The last sequence number SCANNED: a page the projection withheld still moves on.
        result["next_after"] = max(scanned) if scanned else max(after, me["read_from"] - 1)
    result["more"] = full
    # Changes continue after the last one this answer holds; with none pending, after the
    # counter as read (nothing at or below it is left unsent).
    marks = [int(d["mark"]) for d in raw["dispatches"]]
    result["more_dispatches"] = raw["more_dispatches"]
    result["next_since"] = max(marks) if raw["more_dispatches"] else int(raw["mark"])
    cut_messages, cut_dispatches = _fit(result, drop_newest=True)
    if cut_messages:
        result["more"] = True
        if result["messages"]:
            result["next_after"] = result["messages"][-1]["seq"]
        elif after is not None:
            result["next_after"] = after
    if cut_dispatches:
        result["more_dispatches"] = True
        kept = [d["mark"] for d in result["dispatches"]]
        result["next_since"] = max(kept) if kept else (args["since"] or 0)
    if wire_size(result) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    return result


async def room_events(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    grant, me = await _authorize(fed, peer_id, args)
    touch(grant.room_id, me["id"])
    try:
        result = await asyncio.to_thread(_events, grant.room_id, me, args)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None
    result["expires_at"] = grant.expires_at
    await _authorize(fed, peer_id, args, same=(grant, me))
    return result


def _history(room_id: str, me: dict, args: dict) -> dict:
    raw = rooms.peer_read(
        room_id, read_from=me["read_from"], before=args["before"], limit=args["limit"], since=None
    )
    result = project(room_id, raw, me)
    result.pop("dispatches", None)
    result["dispatches"] = []
    scanned = [r["seq"] for r in raw["messages"]]
    lowest = min(scanned) if scanned else (args["before"] or raw["last_seq"] + 1)
    _fit(result, drop_newest=False)
    if result["messages"]:
        lowest = max(lowest, result["messages"][0]["seq"])
    result["next_before"] = lowest
    result["more_before"] = lowest > me["read_from"]
    if wire_size(result) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    return result


async def room_history(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    grant, me = await _authorize(fed, peer_id, args)
    try:
        result = await asyncio.to_thread(_history, grant.room_id, me, args)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None
    await _authorize(fed, peer_id, args, same=(grant, me))
    return result


def _post(st: store.Store, peer_id: str, args: dict) -> dict:
    """The post under the grant's fence: the check and the ``rooms.db`` transaction land wholly
    before an end of the grant or are refused after it. Blocking."""
    first = _granted(st, args["room_id"], peer_id, args["revision"])
    if first is None:
        raise ch.VerbError(NO_GRANT)
    try:
        with fence.hold(st.directory, [first.grant_id], timeout=fence.DELIVERY_WAIT_S):
            return _post_held(st, peer_id, args, first.grant_id)
    except fence.FenceBusy:
        raise ch.VerbError(BUSY) from None


def _post_held(st: store.Store, peer_id: str, args: dict, grant_id: str) -> dict:
    found = authorize(st, args["room_id"], peer_id, args["revision"])
    if found is None or found[0].grant_id != grant_id:
        raise ch.VerbError(NO_GRANT)
    grant, me = found
    # The bots it names: handles of bots of THIS room; anything else refuses the post.
    by_handle = {handle(grant.room_id, mid): mid for mid in rooms.current_bots(grant.room_id)}
    if any(h not in by_handle for h in args["to"]):
        raise ch.VerbError(CONFLICT)
    if len(args["text"].encode("utf-8")) > rooms.MESSAGE_MAX_BYTES:
        raise ch.VerbError("too_large")
    try:
        out = rooms.post(
            grant.room_id,
            args["text"],
            to=[by_handle[h] for h in args["to"]],
            author=me["id"],
            client_key=args["client_key"],
        )
    except rooms.KeyReused:
        raise ch.VerbError("key_reused") from None
    except rooms.RoomError as exc:
        if exc.status >= 500:
            raise
        log.info("federation: a peer's room post was refused (%s)", exc)
        raise ch.VerbError(CONFLICT) from None
    return {
        "seq": out["message"]["seq"],
        "dispatched": len(out["dispatches"]),
        "peers": out.get("peers", []),
    }


async def room_post(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    await _authorize(fed, peer_id, args)
    try:
        result = await asyncio.to_thread(_post, fed.store, peer_id, args)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None
    if result["dispatched"]:
        rooms.poke()
        for other in result["peers"]:
            fed.notify_room_changed(other)  # a bot it runs was addressed (#2597)
    # No second check here: the post committed under the fence, after the check inside it. A
    # refusal now would only hide a stored message from its author (`room.post_status` finds it).
    return {"seq": result["seq"]}


async def room_post_status(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    grant, me = await _authorize(fed, peer_id, args)
    try:
        seq = await asyncio.to_thread(
            rooms.peer_post_status, grant.room_id, me["id"], args["client_key"]
        )
    except rooms.RoomError as exc:
        raise _unavailable(exc) from None
    result = {"known": seq is not None, "seq": seq}
    await _authorize(fed, peer_id, args, same=(grant, me))
    return result


async def room_seen(channel: ch.Channel, args: dict) -> dict:
    """How far the caller has read. It moves the caller's OWN member row and nothing else, and
    only while that member is in the room (`rooms.mark_seen` checks it in its transaction), so an
    ended access moves nothing without the grant's fence."""
    fed, peer_id = channel.context
    grant, me = await _authorize(fed, peer_id, args)
    try:
        await asyncio.to_thread(rooms.mark_seen, grant.room_id, me["id"], args["seq"])
    except rooms.RoomError as exc:
        raise _unavailable(exc) from None
    await _authorize(fed, peer_id, args, same=(grant, me))
    return {}


async def room_leave(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    try:
        grant = await asyncio.to_thread(
            fed.store.leave_room_grant, args["room_id"], peer_id, args["revision"], now=_clock()
        )
    except store.Busy:
        raise ch.VerbError(BUSY) from None
    except (store.StoreError, OSError):
        raise ch.VerbError(UNAVAILABLE) from None
    if grant is None:
        raise ch.VerbError(NO_GRANT)
    with contextlib.suppress(rooms.RoomError):
        await asyncio.to_thread(rooms.peers_left, [grant.grant_id])
    return {"left": True}


# ── the caller's own bots (#2597) ─────────────────────────────────────
#: Context bytes one ``room.bot_turn`` carries before the answer budget is applied: the newest
#: messages that fit; how many older ones were left out is said.
TURN_CONTEXT_MAX = 150 * 1024
#: An answer travels in a REQUEST, and a request's whole encoded OPEN is at most
#: ``ch.OPEN_INFO_MAX`` bytes (ASCII-escaped): the owner cuts its answer to fit
#: (`room_bots.fit_answer`), so no text longer than that can arrive here.
ANSWER_TEXT_MAX = ch.OPEN_INFO_MAX
TOOLS_COUNT_MAX = 10_000
_UUID_RE = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")


def project_turn(room_id: str, raw: dict, me: dict) -> dict:
    """What one dispatch to the caller's bot holds, from `rooms.peer_bot_turn`'s raw rows,
    through the same rules as :func:`project`: text redacted, authors named, files as names,
    the bot as its handle. Raises ``RedactionUnavailable`` / ``SecretKeyUnavailable``. Blocking."""
    redact = share_api.redactor()
    members = {m["id"]: m for m in raw["members"]}
    msg = raw["message"]
    files = rooms._file_names(rooms._files(msg["attachments"]))
    text = redact(msg["text"])
    if files:
        text = f"{text}\n[attached: {', '.join(redact(n) for n in files)}]".lstrip("\n")
    return {
        "dispatch": raw["dispatch"]["id"],
        "bot": handle(room_id, raw["bot"]["id"]),
        "title": redact(raw["title"]),
        "message": {
            "seq": int(msg["seq"]),
            "ts": float(msg["ts"]),
            "author": _author(room_id, members.get(msg["author"]), me),
            "text": text,
            "cut": 0,
        },
        "context": [
            {
                "ts": float(c["ts"]),
                "author": _author(room_id, members.get(c["author"]), me),
                "text": redact(c["text"]),
            }
            for c in raw["context"]
        ],
        "omitted": int(raw["omitted"]),
    }


def _bot_ref(args: dict, *, need_bot: bool = False, need_dispatch: bool = False) -> dict:
    out = _ref(args)
    if need_bot:
        if not isinstance(args.get("bot"), str) or not _HANDLE_RE.fullmatch(args["bot"]):
            raise ch.BadArgs("bot")
        out["bot"] = args["bot"]
    if need_dispatch:
        if not isinstance(args.get("dispatch"), str) or not _UUID_RE.fullmatch(args["dispatch"]):
            raise ch.BadArgs("dispatch")
        out["dispatch"] = args["dispatch"]
    return out


def _answers_to(raw: object) -> str:
    if raw not in rooms.ANSWERS_TO:
        raise ch.BadArgs("answers_to")
    return raw


def bot_join_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "client_key", "nickname", "answers_to")
    key, nick = args.get("client_key"), args.get("nickname")
    if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
        raise ch.BadArgs("client_key")
    if not isinstance(nick, str) or not rooms.NICK_RE.fullmatch(nick):
        raise ch.BadArgs("nickname")
    return {**_ref(args), "client_key": key, "nickname": nick,
            "answers_to": _answers_to(args.get("answers_to"))}  # fmt: skip


def bot_set_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "bot", "answers_to")
    return {**_bot_ref(args, need_bot=True), "answers_to": _answers_to(args.get("answers_to"))}


def bot_leave_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "bot")
    return _bot_ref(args, need_bot=True)


def bot_work_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "after")
    return {**_ref(args), "after": _seq(args.get("after"), "after") or 0}


def bot_turn_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "dispatch")
    return _bot_ref(args, need_dispatch=True)


def bot_rules_args(args: dict) -> dict:
    _only(args, "room_id", "revision")
    return _ref(args)


def bot_state_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "dispatch", "state", "reason")
    state, reason = args.get("state"), args.get("reason")
    if state not in rooms.PEER_REPORTS:
        raise ch.BadArgs("state")
    if reason is not None and (not isinstance(reason, str) or len(reason) > rooms.REASON_MAX):
        raise ch.BadArgs("reason")
    return {**_bot_ref(args, need_dispatch=True), "state": state, "reason": reason}


def bot_answer_args(args: dict) -> dict:
    _only(args, "room_id", "revision", "dispatch", "client_key", "text", "tools")
    key, text, tools = args.get("client_key"), args.get("text"), args.get("tools")
    if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
        raise ch.BadArgs("client_key")
    if (
        not isinstance(text, str)
        or not 1 <= len(text) <= ANSWER_TEXT_MAX
        or len(text.encode("utf-8")) > rooms.MESSAGE_MAX_BYTES
    ):
        raise ch.BadArgs("text")
    if tools is not None:
        if (
            not isinstance(tools, dict)
            or set(tools) != {"count", "more"}
            or type(tools["count"]) is not int
            or not 0 <= tools["count"] <= TOOLS_COUNT_MAX
            or not isinstance(tools["more"], bool)
        ):
            raise ch.BadArgs("tools")
    return {**_bot_ref(args, need_dispatch=True), "client_key": key, "text": text,
            "tools": tools}  # fmt: skip


def _held(st: store.Store, peer_id: str, args: dict, write):
    """A write for the caller's bots under its grant's fence (as ``room.post``): the check and
    the ``rooms.db`` transaction land wholly before an end of the grant or are refused after.
    ``write(grant, me)`` runs inside. Blocking."""
    first = _granted(st, args["room_id"], peer_id, args["revision"])
    if first is None:
        raise ch.VerbError(NO_GRANT)
    try:
        with fence.hold(st.directory, [first.grant_id], timeout=fence.DELIVERY_WAIT_S):
            found = authorize(st, args["room_id"], peer_id, args["revision"])
            if found is None or found[0].grant_id != first.grant_id:
                raise ch.VerbError(NO_GRANT)
            try:
                return write(*found)
            except rooms.KeyReused:
                raise ch.VerbError("key_reused") from None
            except rooms.RoomError as exc:
                if exc.status >= 500:
                    raise
                log.info("federation: a peer's bot request was refused (%s)", exc)
                raise ch.VerbError(CONFLICT) from None
    except fence.FenceBusy:
        raise ch.VerbError(BUSY) from None


def _my_bot(room_id: str, me: dict, bot: str) -> str:
    """The member id of the caller's own current bot named by handle ``bot``; refuses otherwise."""
    for m in rooms.peer_bots_of(room_id, me["id"]):
        if handle(room_id, m["id"]) == bot:
            return m["id"]
    raise ch.VerbError(CONFLICT)


async def room_bot_join(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context

    def write(grant: store.RoomGrant, me: dict) -> dict:
        m = rooms.add_peer_bot(
            grant.room_id, me["id"], key=args["client_key"], nick=args["nickname"],
            answers_to=args["answers_to"], allowed=grant.bots,
        )  # fmt: skip
        return {"bot": handle(grant.room_id, m["id"]), "nickname": m["nickname"]}

    try:
        return await asyncio.to_thread(_held, fed.store, peer_id, args, write)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None


async def room_bot_set(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context

    def write(grant: store.RoomGrant, me: dict) -> dict:
        mid = _my_bot(grant.room_id, me, args["bot"])
        m = rooms.set_peer_bot_answers(grant.room_id, me["id"], mid, args["answers_to"])
        return {"answers_to": m["answers_to"]}

    try:
        return await asyncio.to_thread(_held, fed.store, peer_id, args, write)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None


async def room_bot_leave(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context

    def write(grant: store.RoomGrant, me: dict) -> dict:
        for m in rooms.peer_bots_of(grant.room_id, me["id"]):
            if handle(grant.room_id, m["id"]) == args["bot"]:
                rooms.remove_peer_bot(grant.room_id, m["id"], owner=me["id"])
        return {"left": True}  # already gone is the same answer

    try:
        return await asyncio.to_thread(_held, fed.store, peer_id, args, write)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None


def _work(room_id: str, me: dict, grant: store.RoomGrant, after: int) -> dict:
    bots = rooms.peer_bots_of(room_id, me["id"])
    handles = {m["id"]: handle(room_id, m["id"]) for m in bots}
    rows, more = rooms.peer_bot_work(room_id, me["id"], after=after)
    # A person on a paired instance asked: only while that instance's access is live (#2597).
    # Read per author, once; an unreadable store raises (nothing is handed out).
    live: dict[tuple[str, str], bool] = {}
    for d in rows:
        if d["author_kind"] == rooms.PEER:
            k = (d["author_peer"], d["author_grant"])
            if k not in live:
                live[k] = grant_live(room_id, *k)
    allowed_rows = [
        d
        for d in rows
        if d["author_kind"] != rooms.PEER or live[(d["author_peer"], d["author_grant"])]
    ]
    return {
        "allowed": grant.bots,
        "bots": [
            {
                "bot": handles[m["id"]],
                "nickname": m["nickname"],
                "answers_everyone": m["answers_to"] == rooms.EVERYONE,
            }
            for m in bots
        ],
        "work": [
            {"dispatch": d["id"], "bot": handles[d["target"]], "seq": d["seq"], "mark": d["mark"]}
            for d in allowed_rows
            if d["target"] in handles
        ],
        "next_after": max([after] + [int(d["mark"]) for d in rows]),
        "more": more,
    }


async def room_bot_work(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    grant, me = await _authorize(fed, peer_id, args)
    try:
        result = await asyncio.to_thread(_work, grant.room_id, me, grant, args["after"])
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None
    if wire_size(result) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    await _authorize(fed, peer_id, args, same=(grant, me))
    return result


def _turn(room_id: str, me: dict, did: str) -> dict:
    try:
        raw = rooms.peer_bot_turn(room_id, me["id"], did, cap=TURN_CONTEXT_MAX)
    except rooms.NotFound:
        raise ch.VerbError(CONFLICT) from None
    except rooms.RoomError as exc:
        if exc.status >= 500:
            raise
        raise ch.VerbError(CONFLICT) from None
    author = next((m for m in raw["members"] if m["id"] == raw["message"]["author"]), None)
    if author is not None and author["kind"] == rooms.PEER:
        if not grant_live(room_id, author["peer"], author["grant_id"]):
            raise ch.VerbError(CONFLICT)  # that person's access ended: not handed out (#2597)
    result = project_turn(room_id, raw, me)
    while result["context"] and wire_size(result) > BUDGET:
        result["context"].pop(0)  # the oldest first: the newest context is what matters most
        result["omitted"] += 1
    if wire_size(result) > BUDGET:
        _cut_to_fit(result["message"], lambda: wire_size(result) <= BUDGET)
    if wire_size(result) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    return result


def _cut_to_fit(msg: dict, fits) -> None:
    """The addressing message alone is over the budget (measured as encoded: a non-BMP character
    costs 12 bytes): keep the longest start of its text that fits, and say how much was cut."""
    full = msg["text"]
    lo, hi = 0, len(full)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        msg["text"], msg["cut"] = full[:mid], len(full) - mid
        if fits():
            lo = mid
        else:
            hi = mid - 1
    msg["text"], msg["cut"] = full[:lo], len(full) - lo


async def room_bot_turn(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    grant, me = await _authorize(fed, peer_id, args)
    try:
        result = await asyncio.to_thread(_turn, grant.room_id, me, args["dispatch"])
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None
    await _authorize(fed, peer_id, args, same=(grant, me))
    return result


def _rules(room_id: str, grant: store.RoomGrant) -> dict:
    """The room's guardrails (#2605) for the caller's bots, through the export redactor. Only a
    grant that may bring bots reads them: they are what those bots are told, nothing else."""
    if not grant.bots:
        return {"guardrails": ""}
    text = share_api.redactor()(rooms.guardrails_of(room_id))
    return {"guardrails": text[: rooms.GUARDRAILS_MAX]}


async def room_bot_rules(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    grant, me = await _authorize(fed, peer_id, args)
    try:
        result = await asyncio.to_thread(_rules, grant.room_id, grant)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None
    if wire_size(result) > BUDGET:
        raise ch.VerbError(UNAVAILABLE)
    await _authorize(fed, peer_id, args, same=(grant, me))
    return result


async def room_bot_state(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context

    def write(grant: store.RoomGrant, me: dict) -> dict:
        try:
            now = rooms.peer_bot_report(
                grant.room_id, me["id"], args["dispatch"], args["state"], args["reason"]
            )
        except rooms.NotFound:
            raise ch.VerbError(CONFLICT) from None
        return {"state": rooms.COARSE.get(now, "working")}

    try:
        return await asyncio.to_thread(_held, fed.store, peer_id, args, write)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None


async def room_bot_answer(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context

    def write(grant: store.RoomGrant, me: dict) -> dict:
        try:
            seq = rooms.peer_bot_answer(
                grant.room_id, me["id"], args["dispatch"], key=args["client_key"],
                text=args["text"], tools=args["tools"],
            )  # fmt: skip
        except rooms.NotFound:
            raise ch.VerbError(CONFLICT) from None
        return {"seq": seq}

    try:
        return await asyncio.to_thread(_held, fed.store, peer_id, args, write)
    except _FAIL_CLOSED as exc:
        raise _unavailable(exc) from None


# ── the receiver's hint ───────────────────────────────────────────────
async def room_changed(channel: ch.Channel, args: dict) -> dict:
    """The host's hint that the rooms it gives this instance changed. No data: this side reads
    the host again, in the background."""
    fed, peer_id = channel.context
    fed.refresh_remote_rooms(peer_id)
    from .. import room_bots

    room_bots.poke(peer_id)  # our bots there may have work (#2597)
    return {}
