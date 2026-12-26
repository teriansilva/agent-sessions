"""Rooms over federation, the RECEIVING side (#2594, #2527 P3).

A paired instance invited this one into a room it hosts. This module keeps the LIST of those
rooms (``remote_rooms``: title, this instance's name in it, end date, revision) and reads and
writes the rooms themselves on the host, live, on every view. Nothing of a room's messages is
stored here.

* **The list** is refreshed from ``room.list`` on connect, on the host's ``room.changed`` hint,
  when the Rooms list is opened (at most every :data:`REFRESH_ON_VIEW_S`), and once a minute per
  connected peer, and swapped per peer in one transaction only when the whole answer validated.
* **Reads** (``room.events``, ``room.history``, ``room.post_status``) are re-resolved once on a
  refusal: the list is refreshed and the read made once more with the revision it carries.
  ``room.events`` calls are coalesced: one in flight per (peer, room); a request with the same
  cursors shares its answer, any other waits for it and then runs.
* **Writes** (``room.post``, ``room.leave``) are sent exactly once. A lost answer is
  ``peer_lost`` / ``timeout``, never "not sent".
* **Everything a host sends is untrusted**: every field is validated and cleaned here; text is
  passed on as text and never used as markup, a path or a key.
"""

from __future__ import annotations

import asyncio
import logging
import math
import re
import time
import weakref

from .. import read_receipts
from . import channel as ch
from . import identity, remote, rooms_fed, store

log = logging.getLogger(__name__)

REFRESH_EVERY_S = 60.0
REFRESH_ON_VIEW_S = 10.0
LIST_MAX = store.ROOM_GRANTS_PER_PEER_MAX
READ_TIMEOUT_S = 20.0
WRITE_TIMEOUT_S = 30.0
TITLE_MAX = 200
NAME_MAX = 80
#: A host's message text as this side accepts it (a host's own cap is 32 KB).
TEXT_MAX = 40_000
FILES_MAX = 8
MEMBERS_MAX = 200
NO_GRANT = rooms_fed.NO_GRANT

_ROOM_RE = re.compile(r"\A[0-9a-f]{32}\Z")
_HANDLE_RE = re.compile(r"\A[0-9a-f]{16}\Z")
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_LINE_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
STATES = frozenset({"working", "queued", "answered", "not_sent", "failed"})
AUTHOR_KINDS = frozenset({"host", "peer", "bot"})
MEMBER_KINDS = AUTHOR_KINDS


class Invalid(Exception):
    """A host sent something this instance will not show. The reason stays local."""


# ── cleaning what a host sends ────────────────────────────────────────
def _line(raw: object, limit: int) -> str:
    if not isinstance(raw, str):
        raise Invalid("not text")
    text = " ".join(_LINE_CONTROL.sub(" ", raw).split())
    return text[:limit]


def _text(raw: object) -> str:
    if not isinstance(raw, str) or len(raw) > TEXT_MAX:
        raise Invalid("text")
    return _CONTROL.sub("", raw)


def _int(raw: object, lo: int = 0, hi: int = rooms_fed.SEQ_MAX) -> int:
    if type(raw) is not int or not lo <= raw <= hi:
        raise Invalid("integer")
    return raw


def _num(raw: object) -> float:
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        raise Invalid("number")
    try:
        value = float(raw)
    except OverflowError:  # an integer past float's range
        raise Invalid("number") from None
    if not math.isfinite(value) or not 0 < value < 1e11:
        raise Invalid("number")
    return value


def _dict(raw: object, keys: frozenset[str]) -> dict:
    if not isinstance(raw, dict) or set(raw) - keys:
        raise Invalid("shape")
    return raw


def clean_entry(raw: object) -> dict:
    d = _dict(raw, frozenset({"room_id", "title", "nick", "read_from", "expires_at", "revision"}))
    if not isinstance(d.get("room_id"), str) or not _ROOM_RE.fullmatch(d["room_id"]):
        raise Invalid("room_id")
    expires = _num(d.get("expires_at"))
    if expires > time.time() + rooms_fed.MAX_EXPIRY_S + remote.EXPIRY_CLOCK_SLACK_S:
        raise Invalid("expires_at")
    return {
        "room_id": d["room_id"],
        "title": _line(d.get("title"), TITLE_MAX) or "Room",
        "nick": _line(d.get("nick"), NAME_MAX) or "You",
        "read_from": _int(d.get("read_from"), 1),
        "expires_at": expires,
        "revision": _int(d.get("revision"), 1, 2**31),
    }


def _author(raw: object) -> dict:
    d = _dict(raw, frozenset({"kind", "name", "mine"}))
    kind = d.get("kind")
    if kind not in AUTHOR_KINDS or not isinstance(d.get("mine", False), bool):
        raise Invalid("author")
    name = None if d.get("name") is None else _line(d["name"], NAME_MAX)
    return {"kind": kind, "name": name, "mine": bool(d.get("mine", False))}


def _message(raw: object) -> dict:
    d = _dict(raw, frozenset({"seq", "ts", "author", "text", "to", "files", "reply"}))
    to = d.get("to", [])
    files = d.get("files", [])
    if (
        not isinstance(to, list)
        or len(to) > 50
        or not all(isinstance(h, str) and _HANDLE_RE.fullmatch(h) for h in to)
    ):
        raise Invalid("to")
    if not isinstance(files, list) or len(files) > FILES_MAX:
        raise Invalid("files")
    return {
        "seq": _int(d.get("seq"), 1),
        "ts": _num(d.get("ts")),
        "author": _author(d.get("author")),
        "text": _text(d.get("text")),
        "to": list(to),
        "files": [_line(f, 200) for f in files],
        "reply": bool(d.get("reply", False)),
    }


def _dispatch(raw: object) -> dict:
    d = _dict(raw, frozenset({"seq", "bot", "state", "reply_seq", "mark"}))
    if not isinstance(d.get("bot"), str) or not _HANDLE_RE.fullmatch(d["bot"]):
        raise Invalid("bot")
    if d.get("state") not in STATES:
        raise Invalid("state")
    reply = d.get("reply_seq")
    return {
        "seq": _int(d.get("seq"), 1),
        "bot": d["bot"],
        "state": d["state"],
        "reply_seq": None if reply is None else _int(reply, 1),
        "mark": _int(d.get("mark")),
    }


def _member(raw: object) -> dict:
    d = _dict(
        raw,
        frozenset(
            {"handle", "kind", "name", "mine", "here", "answers_everyone", "ready", "working",
             "specialist"}
        ),
    )  # fmt: skip
    if not isinstance(d.get("handle"), str) or not _HANDLE_RE.fullmatch(d["handle"]):
        raise Invalid("handle")
    if d.get("kind") not in MEMBER_KINDS:
        raise Invalid("kind")
    out: dict = {"handle": d["handle"], "kind": d["kind"]}
    if d.get("name") is not None:
        out["name"] = _line(d["name"], NAME_MAX)
    for flag in ("mine", "here", "answers_everyone", "ready", "working"):
        if flag in d:
            if not isinstance(d[flag], bool):
                raise Invalid(flag)
            out[flag] = d[flag]
    if d.get("specialist") is not None:
        out["specialist"] = _line(d["specialist"], NAME_MAX)
    return out


def _list(raw: object, limit: int, clean) -> list:
    if not isinstance(raw, list) or len(raw) > limit:
        raise Invalid("list")
    return [clean(x) for x in raw]


_EVENT_KEYS = frozenset(
    {"title", "read_from", "last_seq", "messages", "withheld", "dispatches", "members",
     "next_after", "more", "next_since", "more_dispatches", "expires_at", "reads"}
)  # fmt: skip
_HISTORY_KEYS = frozenset(
    {"title", "read_from", "last_seq", "messages", "withheld", "dispatches", "members",
     "next_before", "more_before"}
)  # fmt: skip


def _reader(raw: object) -> dict:
    d = _dict(raw, frozenset({"id", "kind", "name", "seq", "at", "from", "left"}))
    if not isinstance(d.get("id"), str) or not _HANDLE_RE.fullmatch(d["id"]):
        raise Invalid("reader")
    if d.get("kind") not in ("host", "peer") or not isinstance(d.get("left"), bool):
        raise Invalid("reader")
    return {
        "id": d["id"],
        "kind": d["kind"],
        "name": None if d.get("name") is None else _line(d["name"], NAME_MAX),
        "seq": None if d.get("seq") is None else _int(d["seq"]),
        "at": None if d.get("at") is None else _num(d["at"]),
        "from": _int(d.get("from"), 1),
        "left": d["left"],
    }


def _reads(raw: object) -> dict:
    d = _dict(raw, frozenset({"tag", "people", "more"}))
    if not read_receipts.valid_tag(d.get("tag")):
        raise Invalid("reads")
    return {
        "tag": d["tag"],
        "people": _list(d.get("people"), read_receipts.NAMES_MAX, _reader),
        "more": _int(d.get("more"), 0, 100_000),
    }


def clean_events(raw: object, *, history: bool = False) -> dict:
    d = _dict(raw, _HISTORY_KEYS if history else _EVENT_KEYS)
    out = {
        "title": _line(d.get("title"), TITLE_MAX),
        "read_from": _int(d.get("read_from"), 1),
        "last_seq": _int(d.get("last_seq")),
        "messages": _list(d.get("messages"), rooms_fed.PAGE_MAX, _message),
        "withheld": _int(d.get("withheld", 0)),
        "dispatches": _list(d.get("dispatches", []), 400, _dispatch),
        "members": _list(d.get("members"), MEMBERS_MAX, _member),
    }
    if history:
        out["next_before"] = _int(d.get("next_before"))
        out["more_before"] = bool(d.get("more_before"))
    else:
        out["next_after"] = _int(d.get("next_after"))
        out["more"] = bool(d.get("more"))
        out["next_since"] = _int(d.get("next_since"))
        out["more_dispatches"] = bool(d.get("more_dispatches"))
        if d.get("expires_at") is not None:
            out["expires_at"] = _num(d["expires_at"])
        if d.get("reads") is not None:
            out["reads"] = _reads(d["reads"])
    return out


# ── the list ──────────────────────────────────────────────────────────
async def refresh(fed, peer_id: str) -> bool:
    """Read ``room.list`` from ``peer_id`` and swap this peer's rows when the whole answer
    validated. ``False`` (nothing changed) on any failure."""
    channel = fed.channel_for(peer_id)
    if channel is None:
        return False
    # A leave that lands while this list is on its way moves the epoch: the list read before it
    # still names the room, and writing it back would bring the room back.
    epoch = fed.room_list_epochs.get(peer_id, 0)
    try:
        answer = await channel.call("room.list", {}, timeout=READ_TIMEOUT_S)
    except ch.CallError as exc:
        if exc.code == NO_GRANT:
            # The host knows this instance but gives it no room (an untrusted state there).
            return await asyncio.to_thread(fed.store.swap_remote_rooms, peer_id, [])
        if exc.code == "refused":
            # An older build: the verb is unknown there, and every unknown verb counts against
            # the channel's violation budget. Not asked again until the next connection.
            fed.rooms_unsupported.add(peer_id)
            log.info("federation: peer %s does not host rooms yet", peer_id)
        return False
    try:
        d = _dict(answer, frozenset({"rooms"}))
        rows = _list(d.get("rooms"), LIST_MAX, clean_entry)
    except Invalid as exc:
        log.warning("federation: a peer's room list was refused (%s)", exc)
        return False
    if len({r["room_id"] for r in rows}) != len(rows):
        log.warning("federation: a peer's room list named a room twice")
        return False
    async with fed.room_list_lock:
        if fed.room_list_epochs.get(peer_id, 0) != epoch:
            return False  # a leave landed meanwhile: the next refresh reads the host again
        return await asyncio.to_thread(fed.store.swap_remote_rooms, peer_id, rows)


def listing(fed) -> list[dict]:
    """The rooms peers invited this instance into, as last refreshed. Blocking."""
    names = {p.peer_id: p.name for p in fed.store.list_peers()}
    out = []
    for row in fed.store.list_remote_rooms():
        out.append(
            {
                "peer_id": row.peer_id,
                "peer_name": names.get(row.peer_id, row.peer_id),
                "room_id": row.room_id,
                "title": row.title,
                "nick": row.nick,
                "expires_at": row.expires_at,
                "seen_at": row.seen_at,
                "connected": None if not fed.owner else fed.channel_for(row.peer_id) is not None,
            }
        )
    return out


def unsupported(fed) -> list[dict]:
    """The paired instances whose build refused ``room.list`` on this connection: they can't
    invite this one into a room until they update. Blocking."""
    if not fed.rooms_unsupported:
        return []
    names = {p.peer_id: p.name for p in fed.store.list_peers() if p.trusted}
    return [
        {"peer_id": pid, "peer_name": names[pid]}
        for pid in sorted(fed.rooms_unsupported)
        if pid in names
    ]


# ── reads and writes on the host ──────────────────────────────────────
def check_ids(peer_id: str, room_id: str) -> None:
    if not identity.PEER_ID_RE.fullmatch(peer_id) or not _ROOM_RE.fullmatch(room_id):
        raise remote.ReadError(NO_GRANT)


async def _row(fed, peer_id: str, room_id: str):
    row = await asyncio.to_thread(fed.store.get_remote_room, peer_id, room_id)
    if row is None:
        raise remote.ReadError(NO_GRANT)
    return row


async def _re_resolve(fed, peer_id: str, room_id: str):
    try:
        async with asyncio.timeout(remote.RE_RESOLVE_TIMEOUT_S):
            refreshed = await refresh(fed, peer_id)
    except TimeoutError:
        refreshed = False
    if not refreshed:
        raise remote.ReadError(
            "peer_offline" if fed.channel_for(peer_id) is None else "unavailable"
        )
    return await _row(fed, peer_id, room_id)


async def read(fed, peer_id: str, room_id: str, verb: str, args: dict) -> dict:
    """A READ of the room on its host with the listed revision; a refusal is re-resolved once
    (the list refreshed, the read made once more)."""
    check_ids(peer_id, room_id)
    row = await _row(fed, peer_id, room_id)
    for attempt in (0, 1):
        channel = fed.channel_for(peer_id)
        if channel is None:
            raise remote.ReadError("peer_offline")
        answer = await remote._call(
            channel,
            verb,
            {"room_id": room_id, "revision": row.revision, **args},
            READ_TIMEOUT_S,
        )
        if answer is not None:
            return answer
        if attempt:
            break
        row = await _re_resolve(fed, peer_id, room_id)
    raise remote.ReadError(NO_GRANT)


async def write(fed, peer_id: str, room_id: str, verb: str, args: dict) -> dict:
    """A WRITE on the host, sent exactly once with the listed revision. A refusal is final
    (``no_grant``; the list is refreshed in the background); a lost answer is ``peer_lost``."""
    check_ids(peer_id, room_id)
    row = await _row(fed, peer_id, room_id)
    channel = fed.channel_for(peer_id)
    if channel is None:
        raise remote.ReadError("peer_offline")
    answer = await remote._call(
        channel,
        verb,
        {"room_id": room_id, "revision": row.revision, **args},
        WRITE_TIMEOUT_S,
        write=True,
    )
    if answer is None:
        fed.refresh_remote_rooms(peer_id)
        raise remote.ReadError(NO_GRANT)
    return answer


class Coalescer:
    """One ``room.events`` call in flight per (peer, room). A request whose arguments match the
    one in flight shares its answer; any other waits for it to finish and then runs."""

    def __init__(self) -> None:
        self._inflight: dict[tuple[str, str], tuple[tuple, asyncio.Future]] = {}
        self._locks: dict[tuple[str, str], asyncio.Lock] = {}

    async def run(self, key: tuple[str, str], args: tuple, call):
        current = self._inflight.get(key)
        if current is not None and current[0] == args:
            return await asyncio.shield(current[1])
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            current = self._inflight.get(key)
            fut: asyncio.Future = asyncio.get_running_loop().create_future()
            self._inflight[key] = (args, fut)
            try:
                result = await call()
            except BaseException as exc:
                fut.set_exception(exc)
                fut.exception()  # retrieved: a waiter-less failure is not "never retrieved"
                raise
            else:
                fut.set_result(result)
                return result
            finally:
                if self._inflight.get(key, (None, None))[1] is fut:
                    del self._inflight[key]

    def in_flight(self) -> int:
        return len(self._inflight)


#: Connections whose host knows ``room.seen`` (#2866), and those whose build does not: asked once
#: each, because a verb a host doesn't know counts against the connection. A new connection (a
#: host that updated) is asked again.
_reports: weakref.WeakSet = weakref.WeakSet()
_no_reports: weakref.WeakSet = weakref.WeakSet()


async def seen(fed, peer_id: str, room_id: str, seq: int) -> bool:
    """Tell the host how far this operator has read. ``False``: its build can't take it. Safe to
    repeat: the host only moves the position forward."""
    channel = fed.channel_for(peer_id)
    if channel is not None and channel in _no_reports:
        return False
    try:
        await write(fed, peer_id, room_id, "room.seen", {"seq": seq})
    except remote.ReadError as exc:
        if exc.code != "refused" or channel is None or channel in _reports:
            raise
        _no_reports.add(channel)
        log.info("federation: peer %s does not take read positions yet", peer_id)
        return False
    if channel is not None:
        _reports.add(channel)
    return True


async def _asks_reads(fed, peer_id: str, room_id: str) -> bool:
    """Whether this host may be asked who has read how far: one that knows ``room.seen``. The
    first read on a connection finds out with "nothing yet", which moves no position."""
    channel = fed.channel_for(peer_id)
    if channel is None or channel in _no_reports:
        return False
    if channel in _reports:
        return True
    try:
        return await seen(fed, peer_id, room_id, 0)
    except remote.ReadError:
        return False  # the read itself says what is wrong; the next one asks again


async def events(
    fed, peer_id: str, room_id: str, *, after, since, limit: int, reads: str | None = None
) -> dict:
    args = {"limit": limit}
    if after is not None:
        args["after"] = after
    if since is not None:
        args["since"] = since

    async def call() -> dict:
        if reads is not None and await _asks_reads(fed, peer_id, room_id):
            args["reads"] = reads
        try:
            return clean_events(await read(fed, peer_id, room_id, "room.events", args))
        except Invalid as exc:
            log.warning("federation: a host's room answer was refused (%s)", exc)
            raise remote.ReadError("bad_answer") from None

    return await fed.room_reads.run((peer_id, room_id), (after, since, limit, reads), call)


async def history(fed, peer_id: str, room_id: str, *, before, limit: int) -> dict:
    args: dict = {"limit": limit}
    if before is not None:
        args["before"] = before
    try:
        return clean_events(await read(fed, peer_id, room_id, "room.history", args), history=True)
    except Invalid as exc:
        log.warning("federation: a host's room page was refused (%s)", exc)
        raise remote.ReadError("bad_answer") from None


async def post_status(fed, peer_id: str, room_id: str, client_key: str) -> dict:
    answer = await read(fed, peer_id, room_id, "room.post_status", {"client_key": client_key})
    try:
        d = _dict(answer, frozenset({"known", "seq"}))
        known = d.get("known")
        if not isinstance(known, bool):
            raise Invalid("known")
        return {"known": known, "seq": _int(d.get("seq"), 1) if known else None}
    except Invalid as exc:
        log.warning("federation: a host's post status was refused (%s)", exc)
        raise remote.ReadError("bad_answer") from None


async def post(fed, peer_id: str, room_id: str, *, client_key: str, text: str, to: list) -> dict:
    answer = await write(
        fed, peer_id, room_id, "room.post", {"client_key": client_key, "text": text, "to": to}
    )
    try:
        d = _dict(answer, frozenset({"seq"}))
        return {"seq": _int(d.get("seq"), 1)}
    except Invalid:
        # It was stored (the host answered); only the answer's shape is wrong.
        return {"seq": None}


async def leave(fed, peer_id: str, room_id: str) -> dict:
    await write(fed, peer_id, room_id, "room.leave", {})
    async with fed.room_list_lock:
        fed.room_list_epochs[peer_id] = fed.room_list_epochs.get(peer_id, 0) + 1
        await asyncio.to_thread(fed.store.drop_remote_room, peer_id, room_id)
    return {"left": True}
