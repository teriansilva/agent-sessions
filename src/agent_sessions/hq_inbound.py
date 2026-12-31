"""HQ from the Commander's messenger (#2739, P4 of #2494; R2, R9, R10 of #2494 comment 162544, and
the direction in comment 163551: no cards or confirms, HQ asks in plain words only when unsure).

A message in the private Telegram chat that is already the Commander's notify route
(`notify_routes`, `docs/invariants/notify-routes.md`) starts or continues an HQ conversation, and
HQ's answer goes back to the same chat. Read `docs/invariants/hq-inbound.md` before changing this.

**Off until the Commander turns it on**, per route, in the app (`POST
/api/connectors/instances/{iid}/hq-inbound`; an in-process request is refused, so HQ can never
switch it). Turning it on records the route's destination and notify ``since`` and a consent
fingerprint of the live password (`hq_identity.fingerprint`). Any change of those — the route off,
re-pinned, a room audience, a new password — and nothing more is read or answered (`route_ok`).

**The store** (`AGENT_SESSIONS_HQ_INBOUND_PATH`, default ``hq-inbound.json`` beside the notify
ledger): 0600, atomic replace under its own flock, read strictly (damaged: nothing polls and
nothing is rewritten). ``routes`` (the switches), ``cursor`` (the next Telegram ``update_id``)
and ``messages`` (one create-only record per update the bot read, keyed ``<route>|<update_id>``).

**Arrival.** One owner process (an flock beside the store) long-polls `getUpdates` with the stored
cursor as ``offset``. Each batch is recorded AND the cursor advanced in ONE locked write; only the
NEXT poll's ``offset`` acknowledges it to Telegram. A crash before the write: Telegram sends the
update again. After it: its key exists, so it is skipped. Nothing is lost to a restart and nothing
is admitted twice.

**The checks** (`check_message`), before any text is treated as the Commander's words: a private
chat, the pinned chat id, the sender the chat's own person (``from.id == chat.id``, not a bot),
sent after the switch was turned on. Anything else is DROPPED: recorded without its text, never
answered. A message older than `STALE_S` when first seen is not run; the chat gets one fixed line.

**Admission.** A derived turn id (`turn_id_for`), recorded with the conversation BEFORE
`ask_orchestrator.begin`, so a retried admission finds the same turn and never runs the model
twice. The turn is ``via: "telegram"``, its in-process requests carry an identity minted for that
turn only (`hq_identity.mint`), and it acts under the Commander's own Authority block (R2) while
the route still passes `route_ok` (`grant`).

**The reply** is HQ's answer (what it did, in its own words), anything that still waits in the app,
HQ's question in plain words and the conversation's link. The chat answers a question with its next
message; there is no confirm word, only ``stop``. It must pass the HQ text boundary unchanged, else
only the link is sent. It is ARMED (written ``sending``) before the request and never re-sent: a
send whose outcome is unknown, or one a dead process left ``sending``, settles ``unconfirmed``.
"""

from __future__ import annotations

import asyncio
import contextlib
import fcntl
import hashlib
import logging
import os
import re
import time
import uuid
from collections.abc import Callable
from pathlib import Path

from . import brand, hq_rooms
from .atomicjson import atomic_write_json, json_write_lock

log = logging.getLogger(__name__)

VERSION = 1
#: Whether the switch can be turned on at all in this build. ON: the Commander approved R1–R13
#: (#2494 comment 163549) and N1–N7, no confirms (comment 164571), Stop is in, and HQ marks a
#: messenger question ("You · From Telegram", from the turn's ``via``). Off, the switch refuses
#: ``not_available``, every route reads `route_ok` ``not_available``, and the owner loop does not
#: start.
ENABLEABLE = True

#: The messenger adapters inbound reads, and the turn's ``via`` for each.
VIA_OF = {"telegram-bot": "telegram", "matrix-cs": "matrix"}
VIAS = frozenset(VIA_OF.values())
LABEL_OF = {"telegram": "Telegram", "matrix": "Matrix"}
#: A message older than this when first seen is not run (it waited while nothing listened).
STALE_S = 600
#: An album's parts arrive as separate updates: one turn once no new part came for this long.
ALBUM_QUIET_S = 3.0
#: A route's conversation is continued while its newest turn is younger than this.
CONVERSATION_IDLE_S = 12 * 3600
#: Records kept: final ones past this age go, and at most `MESSAGES_MAX` in all.
KEEP_S = 2 * 86400
MESSAGES_MAX = 500
RECENT_MAX = 30
#: The longest reply text (Telegram's message limit is 4096).
REPLY_MAX = 3800
ANSWER_MAX = 2400
CARD_TEXT_MAX = 400
#: Files one message may hand HQ (`ask_store.ATTACHMENTS_MAX`).
FILES_MAX = 4
#: Messages of one route not yet answered (received, being admitted, or a reply owed): at this
#: many a NEW message is not taken (the chat gets `BUSY_LINE`). The route is still read, so the
#: chat's stop word always arrives and runs.
PENDING_MAX = 20
FILE_NAME_MAX = 120
#: Back-off after a failed poll, and the idle wait while nothing is on.
BACKOFF_S = (5, 10, 30, 60)
IDLE_S = 5.0
WORK_INTERVAL_S = 3.0

ADMIT_REFUSED_LINE = "HQ couldn't take that message: {why}"
STALE_LINE = (
    "{product} wasn't listening when this arrived, so HQ didn't run it. Send it again if it "
    "still matters."
)
NEW_LINE = "New HQ conversation. Write your first question."
FAILED_LINE = "HQ couldn't answer that: {why}"
WITHHELD_LINE = "HQ's answer is in {product} (it can't be sent here as it is):"
NO_ANSWER_LINE = "HQ finished without an answer."
STOPPED_LINE = "Stopped HQ's work."
BUSY_LINE = (
    "HQ has too many messages from this chat still open, so this one wasn't taken. Send it again "
    "once it has answered, or write “stop”."
)
UNREAD_LINE = (
    "I couldn't read an encrypted message here: its key didn't reach me. If it was for me, please "
    "send it again."
)
#: One such line per room in this time, however many messages it was.
UNREAD_EVERY_S = 600.0
GAP_LINE = (
    "More messages came at once than could be read back, so HQ ran none of them. Send again "
    "what still matters (and “stop”, if you meant it)."
)

OWN_CHAT_LINE = "This is already your own chat with HQ."

#: Why a message was dropped (never answered), and the words the settings page shows.
DROP_REASONS = {
    "other_chat": "another chat",
    "group": "a group or channel",
    "other_sender": "someone else",
    "before_switch": "sent before this was switched on",
    "unsupported": "a kind of message HQ doesn't take",
    "route_off": "the route was off by then",
    "stopped": "set aside by a stop before HQ started on it",
    "members_changed": "the room's members changed",
    "members_unknown": "the room's members couldn't be checked",
    "unreadable": "encrypted, and its key didn't reach HQ",
    "key_wait": "encrypted, waiting for its key",
    "gap": "part of a burst that couldn't all be read",
}
#: Message states. ``received`` waits for admission; ``admitting`` named its turn; ``admitted`` is
#: HQ's; ``joined`` is an album part carried by its first part's turn; ``command`` is the chat's
#: stop word (`parse_command`) waiting to run; ``done`` needs nothing more.
STATES = frozenset({"received", "admitting", "admitted", "joined", "command", "done", "dropped"})
REPLY_STATES = frozenset({"owed", "sending", "sent", "failed", "unconfirmed"})
#: ``c_…`` is a connector's private route, ``r_…`` a room of one (`hq_rooms`, #2991).
_KEY_RE = re.compile(r"[cr]_[0-9a-f]{12}\|[0-9]{1,20}")
_NS = uuid.UUID("6f1d3a2e-8b7c-4e59-9a41-2739a0b1c0de")


class StoreUnreadable(Exception):
    """The inbound store exists and can't be read or parsed. It is never rewritten."""


class Refused(ValueError):
    def __init__(self, detail: str, code: str = "refused") -> None:
        super().__init__(detail)
        self.detail = detail
        self.code = code


# ---- the store ----------------------------------------------------------------------------------


def _path() -> Path:
    override = os.environ.get("AGENT_SESSIONS_HQ_INBOUND_PATH")
    if override:
        return Path(override)
    from . import notify_routes

    return notify_routes._path().with_name("hq-inbound.json")


def _empty() -> dict:
    return {"version": VERSION, "routes": {}, "cursor": {}, "messages": {}}


def _num(v: object) -> bool:
    return isinstance(v, int | float) and not isinstance(v, bool)


def _valid_route(rid: str, r: object) -> bool:
    room = hq_rooms.is_room(rid)
    return (
        isinstance(r, dict)
        and set(r) - (hq_rooms.KEYS if room else frozenset())
        == {
            "on",
            "destination",
            "notify_since",
            "fingerprint",
            "at",
            "conversation",
            "revision",
            "off",
        }  # fmt: skip
        and (not room or (set(r) >= hq_rooms.KEYS and hq_rooms.valid(r)))
        and isinstance(r["on"], bool)
        and isinstance(r["destination"], str)
        and len(r["destination"]) <= 255
        and _num(r["notify_since"])
        and isinstance(r["fingerprint"], str)
        and _num(r["at"])
        and isinstance(r["conversation"], str)
        and isinstance(r["revision"], int)
        and not isinstance(r["revision"], bool)
        and (r["off"] is None or (isinstance(r["off"], dict) and set(r["off"]) == {"reason", "at"}))
    )


def _valid_message(m: object) -> bool:
    if not isinstance(m, dict) or m.get("state") not in STATES:
        return False
    if not isinstance(m.get("command", ""), str):
        return False
    if not all(isinstance(m.get(k, ""), str) for k in ("eid", "who", "name")):
        return False
    if not isinstance(m.get("rev", 0), int) or isinstance(m.get("rev", 0), bool):
        return False
    reply = m.get("reply")
    if reply is not None and not (isinstance(reply, dict) and reply.get("state") in REPLY_STATES):
        return False
    return (
        isinstance(m.get("route"), str)
        and _num(m.get("seen"))
        and _num(m.get("date"))
        and isinstance(m.get("text"), str)
        and isinstance(m.get("files"), list)
        and isinstance(m.get("group"), str)
        and isinstance(m.get("cid"), str)
        and isinstance(m.get("turn_id"), str)
        and isinstance(m.get("aids"), list)
        and isinstance(m.get("reason"), str)
        and isinstance(m.get("kind"), str)
    )


def _shape(raw: object) -> dict:
    if not isinstance(raw, dict) or raw.get("version") != VERSION:
        raise StoreUnreadable("not an inbound store of this version")
    if set(raw) != {"version", "routes", "cursor", "messages"}:
        raise StoreUnreadable("unexpected keys")
    routes, cursor, messages = raw["routes"], raw["cursor"], raw["messages"]
    if not (isinstance(routes, dict) and isinstance(cursor, dict) and isinstance(messages, dict)):
        raise StoreUnreadable("a part is malformed")
    if not all(isinstance(k, str) and _valid_route(k, r) for k, r in routes.items()):
        raise StoreUnreadable("a route is malformed")
    if not all(
        isinstance(k, str)
        and (isinstance(v, str) if k.endswith("#since") else isinstance(v, int))
        and not isinstance(v, bool)
        for k, v in cursor.items()
    ):
        raise StoreUnreadable("a cursor is malformed")
    if not all(_KEY_RE.fullmatch(k) and _valid_message(m) for k, m in messages.items()):
        raise StoreUnreadable("a message is malformed")
    return raw


def read_strict(path: Path | None = None) -> dict:
    """The store as written; missing or empty is an empty store; anything else that can't be
    read, parsed or shaped raises `StoreUnreadable`."""
    import json

    p = path or _path()
    try:
        text = p.read_text(encoding="utf-8")
    except FileNotFoundError:
        return _empty()
    except (OSError, UnicodeDecodeError) as e:
        raise StoreUnreadable(type(e).__name__) from e
    if not text.strip():
        return _empty()
    try:
        raw = json.loads(text)
    except (ValueError, RecursionError) as e:
        raise StoreUnreadable("not JSON") from e
    try:
        return _shape(raw)
    except StoreUnreadable:
        raise
    except (TypeError, ValueError, KeyError, AttributeError) as e:
        raise StoreUnreadable("a value is malformed") from e


def _mutate(fn: Callable[[dict], object]) -> object:
    p = _path()
    p.parent.mkdir(parents=True, exist_ok=True)
    with json_write_lock(p):
        doc = read_strict(p)
        out = fn(doc)
        atomic_write_json(p, doc, mode=0o600)
        return out


# ---- the consent fence --------------------------------------------------------------------------
#
# A message's consent (`route_ok_for`) is checked, and the turn it admits is begun, while this
# flock is held. `set_switch` takes it too, so an off (or an off and on) lands before the check or
# after `begin`, never between them (the turn's act grant then sees it at its next act). Its own
# file, never the store's lock (which every short write takes).


def _take_fence() -> int:
    p = _path().with_name(_path().name + ".consent")
    p.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(p, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
    except BaseException:
        os.close(fd)
        raise
    return fd


@contextlib.contextmanager
def _fence_sync():
    fd = _take_fence()
    try:
        yield
    finally:
        os.close(fd)  # closing the descriptor releases the lock


@contextlib.asynccontextmanager
async def _fence():
    fut = asyncio.ensure_future(asyncio.to_thread(_take_fence))
    try:
        fd = await asyncio.shield(fut)
    except asyncio.CancelledError:
        # Cancelled while the thread waits: the lock it then takes is released at once.
        fut.add_done_callback(lambda f: f.cancelled() or f.exception() or os.close(f.result()))
        raise
    try:
        yield
    finally:
        os.close(fd)


async def _consent_now(m: dict) -> str | None:
    """`route_ok_for` on a fresh read of both stores (call it inside `_fence`)."""
    from .connectors import store

    try:
        doc = await asyncio.to_thread(read_strict)
        conn = await asyncio.to_thread(store.read)
    except (StoreUnreadable, store.StoreUnreadable):
        return "unreadable"
    route = doc["routes"].get(m["route"])
    return route_ok_for(m, route, _inst(conn, m["route"], route))


# ---- the switch ---------------------------------------------------------------------------------


def _inst(conn: dict, rid: str, route: dict | None) -> dict | None:
    """The connector a route belongs to: its own id, or the one its room names."""
    iid = route["iid"] if route is not None and hq_rooms.is_room(rid) else rid
    return next((i for i in conn["instances"] if i["id"] == iid), None)


def _bound(rid: str, route: dict, inst: dict, mode: str):
    """The binding a route reads (``inbound``) or answers (``reply``) on, each its own fence."""
    from . import notify_routes

    if hq_rooms.is_room(rid):
        return hq_rooms.bound(inst, f"room-{mode}", route["destination"])
    return notify_routes._bound(inst, mode, route["destination"])


def _adapter(inst: dict) -> str:
    from .connectors import manifest

    m = manifest.bundled().get(inst.get("manifest_id") or "")
    return m.adapter if m is not None else ""


def consent() -> str:
    return _fingerprint()


def _fingerprint() -> str:
    from . import hq_identity

    return hq_identity.fingerprint("hq-inbound")


def route_ok_for(m: dict, route: dict | None, inst: dict | None) -> str | None:
    """`route_ok`, and the message arrived under the switch's CURRENT revision: turning the
    switch off ends the consent its waiting work had, and turning it on again starts a new one
    (a message, a parked reply or a command from before the off is never acted on)."""
    why = route_ok(route, inst)
    if why is None and m.get("rev", 0) != route["revision"]:  # type: ignore[index]
        return "route_off"
    if why is None and "people" in route and not hq_rooms.person_ok(m, route):  # type: ignore
        return "not_picked"
    return why


def route_ok(route: dict | None, inst: dict | None) -> str | None:
    """Why this route may NOT read or answer the Commander now, or None. Checked before every
    poll, at every admission, at every act (`grant`) and at the reply's outbound boundary."""
    from .connectors import store

    if route is not None and "people" in route:
        return hq_rooms.why_not(route, inst)
    if not ENABLEABLE:
        return "not_available"
    if route is None or not route["on"]:
        return "off"
    if inst is None:
        return "connector_removed"
    if _adapter(inst) not in VIA_OF:
        return "unsupported"
    if not store.notify_on(inst):
        return "notify_off"
    if store.notify_audience(inst) != store.AUDIENCE_PRIVATE:
        return "not_private"
    n = inst["notify"]
    if n["destination"] != route["destination"] or n["since"] != route["notify_since"]:
        return "destination_changed"
    live = _fingerprint()
    if not live or live != route["fingerprint"]:
        return "consent_changed"
    return None


def _why_words(code: str) -> str:
    return {
        "not_available": "it isn't available in this version yet",
        "off": "it is off",
        "connector_removed": "the connector was removed",
        "unsupported": "this messenger can't talk to HQ yet",
        "notify_off": "notifications to this chat are off",
        "not_private": "notifications go to a room with other people",
        "destination_changed": "notifications go to another chat now",
        "not_ready": "the connector needs a new test",
        "bot_changed": "the connector uses another bot or server now",
        "consent_changed": "your password changed since it was turned on",
    }.get(code, code)


def eligible(inst: dict) -> str | None:
    """Why the switch can't be turned ON for this connector now, in words; None when it can."""
    from .connectors import store

    if not ENABLEABLE:
        return "Talking to HQ from a chat isn't available in this version yet."
    if _adapter(inst) not in VIA_OF:
        return "Talking to HQ works from Telegram and Matrix."
    if not store.notify_on(inst):
        return "Turn notifications to your own chat on first: HQ answers in that chat."
    if store.notify_audience(inst) != store.AUDIENCE_PRIVATE:
        return "HQ answers only a chat of just you and the bot, never a room with other people."
    if not _fingerprint():
        return brand.named("{product} can't check your sign-in right now; try again.")
    return None


def set_switch(iid: str, enabled: bool, generation: int) -> dict:
    """Turn the switch on or off. On binds it to the route's destination and notify ``since``
    as they are NOW, and to the live password (the consent). Off always succeeds."""
    from .connectors import store

    doc_c = store.read()
    inst = next((i for i in doc_c["instances"] if i["id"] == iid), None)
    if inst is None:
        raise Refused("no such connector", "not_found")
    if enabled:
        if not ENABLEABLE:
            raise Refused(eligible(inst) or "not available", "not_available")
        if inst["generation"] != generation:
            raise Refused("the connector changed; look at it again", "stale")
        why = eligible(inst)
        if why is not None:
            raise Refused(why, "not_eligible")
    now = time.time()

    def apply(doc: dict) -> dict:
        prev = doc["routes"].get(iid)
        if not enabled:
            if prev is not None:
                prev.update(on=False, revision=prev["revision"] + 1)
            return prev or {}
        room = doc["routes"].get(hq_rooms.route_id(iid, inst["notify"]["destination"]))
        if room and room["on"]:
            raise Refused(
                "HQ already answers people you picked in that room. Untick the room first.",
                "not_eligible",
            )
        route = {
            "on": True,
            "destination": inst["notify"]["destination"],
            "notify_since": inst["notify"]["since"],
            "fingerprint": _fingerprint(),
            "at": now,
            "conversation": prev["conversation"] if prev else "",
            "revision": (prev["revision"] + 1) if prev else 1,
            "off": None,
        }
        doc["routes"][iid] = route
        return route

    with _fence_sync():
        out = _mutate(apply)
    poke()
    return out  # type: ignore[return-value]


def public(iid: str, inst: dict | None) -> dict:
    """What the settings page shows: the switch, whether it holds now (and why not), whether it
    can be turned on, and the newest messages (time, kind, state, never the text)."""
    try:
        doc = read_strict()
    except StoreUnreadable:
        return {"readable": False}
    route = doc["routes"].get(iid)
    why = route_ok(route, inst) if route and route["on"] else None
    recent = sorted(
        ((k, m) for k, m in doc["messages"].items() if m["route"] == iid),
        key=lambda km: km[1]["seen"],
        reverse=True,
    )[:RECENT_MAX]
    return {
        "readable": True,
        "enabled": bool(route and route["on"]),
        "holds": bool(route and route["on"]) and why is None,
        "why_not": _why_words(why) if why else None,
        "eligible": eligible(inst) if inst is not None else "no such connector",
        "since": route["at"] if route and route["on"] else None,
        "recent": [_recent(m) for _k, m in recent if m["state"] != "joined"],
    }


def _recent(m: dict) -> dict:
    reply = m.get("reply") or {}
    if m["state"] == "dropped":
        outcome = "dropped"
    elif reply.get("state") == "sent":
        outcome = "answered"
    elif reply.get("state") in ("failed", "unconfirmed"):
        outcome = "not_answered"
    else:
        outcome = "working"
    return {
        "at": m["seen"],
        "kind": m["kind"],
        "files": len(m["files"]),
        "outcome": outcome,
        "reason": DROP_REASONS.get(m["reason"], "") if m["state"] == "dropped" else "",
        "cid": m["cid"] if m["state"] != "dropped" else "",
    }


# ---- the checks ---------------------------------------------------------------------------------


def _files_of(msg: dict) -> list[dict]:
    """The files a Telegram message carries: ``{id, name, size}``, the largest photo size."""
    out: list[dict] = []
    photos = msg.get("photo")
    if isinstance(photos, list) and photos:
        sizes = [p for p in photos if isinstance(p, dict) and isinstance(p.get("file_id"), str)]
        if sizes:
            best = max(sizes, key=lambda p: (p.get("file_size") or 0, p.get("width") or 0))
            out.append({"id": best["file_id"], "name": "photo.jpg", "size": best.get("file_size")})
    for field, default in (
        ("document", "file"),
        ("voice", "voice.ogg"),
        ("audio", "audio"),
        ("video", "video.mp4"),
    ):
        f = msg.get(field)
        if isinstance(f, dict) and isinstance(f.get("file_id"), str):
            name = f.get("file_name") if isinstance(f.get("file_name"), str) else default
            out.append({"id": f["file_id"], "name": name, "size": f.get("file_size")})
    for f in out:
        f["name"] = "".join(c for c in str(f["name"]) if c.isprintable())[:FILE_NAME_MAX] or "file"
        f["size"] = (
            f["size"] if isinstance(f["size"], int) and not isinstance(f["size"], bool) else 0
        )
        f["id"] = f["id"][:200]
    return out


def check_message(route: dict, update: dict, now: float) -> tuple[str | None, dict]:
    """``(why it is dropped, or None; what is kept)`` for one Telegram update. What is kept
    carries text and files only when the message passed every check."""
    msg = update.get("message")
    edited = update.get("edited_message")
    kept: dict = {
        "date": now, "kind": "other", "text": "", "files": [], "group": "", "mid": 0,
    }  # fmt: skip
    if msg is None and isinstance(edited, dict):
        return "unsupported", kept
    if not isinstance(msg, dict):
        return "unsupported", kept
    chat = msg.get("chat") if isinstance(msg.get("chat"), dict) else {}
    sender = msg.get("from") if isinstance(msg.get("from"), dict) else {}
    date = msg.get("date")
    kept["date"] = float(date) if _num(date) else 0.0
    if chat.get("type") != "private":
        return "group", kept
    cid = chat.get("id")
    if not isinstance(cid, int) or isinstance(cid, bool) or str(cid) != route["destination"]:
        return "other_chat", kept
    fid = sender.get("id")
    if fid != cid or isinstance(fid, bool) or sender.get("is_bot") is not False:
        return "other_sender", kept
    if kept["date"] < int(route["at"]):  # Telegram dates are whole seconds
        return "before_switch", kept
    text = msg.get("text") if isinstance(msg.get("text"), str) else msg.get("caption")
    text = text if isinstance(text, str) else ""
    files = _files_of(msg)
    if not text.strip() and not files:
        return "unsupported", kept
    group = msg.get("media_group_id")
    mid = msg.get("message_id")
    kept.update(
        kind="files" if files else "text",
        text=text,
        files=files,
        group=group[:64] if isinstance(group, str) else "",
        mid=mid if isinstance(mid, int) and not isinstance(mid, bool) else 0,
    )
    return None, kept


def parse_command(text: str) -> str:
    """The chat's one word for HQ, or "": ``stop`` (R9, N6; lane G's stop word when it is in this
    build). Exactly that: anything else, a "yes" included, is a message to HQ (N1: nothing in
    the chat is a confirm)."""
    word = text.strip()
    stop = getattr(_safeguards(), "is_stop_word", None)
    if (stop(word) if callable(stop) else word.lower().rstrip("!.") == "stop") is True:
        return "stop"
    return ""


def _safeguards():
    """Lane G's module (#2740) when it is in this build, else None: its checks are called through
    their published names and never copied here."""
    try:
        from . import hq_safeguards  # type: ignore[attr-defined]
    except ImportError:
        return None
    return hq_safeguards


def turn_id_for(key: str) -> str:
    """The turn a message becomes, derived from its key: a retried admission is the same turn."""
    return str(uuid.uuid5(_NS, key))


def _record(
    iid: str, why: str | None, kept: dict, t: float, open_: int, rev: int
) -> tuple[dict, int]:
    """One create-only record for a message read: ``(record, open count after it)``. Dropped:
    without its text. Passing: the Commander's words, held only until the turn is admitted,
    through the HQ text boundary already (stored secrets redacted, as in the app).
    ``rev`` is the switch's revision it arrived under: its consent, which an off/on ends."""
    from . import ask_store

    rec = {
        "route": iid, "seen": t, "date": kept["date"], "kind": kept["kind"],
        "text": "", "files": [], "group": "", "mid": 0, "state": "dropped",
        "reason": why or "", "cid": "", "turn_id": "", "aids": [], "reply": None,
        "note": "", "command": "", "rev": rev,
    }  # fmt: skip
    rec.update({k: kept[k] for k in ("eid", "who", "name") if kept.get(k)})
    if why is not None:
        return rec, open_
    rec.update(
        text=ask_store.shown_text(kept["text"], 4000),
        files=kept["files"][: FILES_MAX + 4],
        group=kept["group"],
        mid=kept["mid"],
        state="received",
    )
    cmd = "" if kept["files"] else parse_command(kept["text"])
    if cmd:
        # The chat's own words for HQ, run by `run_commands`: never a turn.
        rec.update(state="command", kind="command", command=cmd, text="")
    if t - kept["date"] > STALE_S:
        rec.update(state="done", text="", files=[], reply={"state": "owed", "line": "stale"})
    elif not cmd and open_ >= PENDING_MAX:
        # Bounded intake: refused in words, never queued; commands still run.
        rec.update(state="done", text="", files=[], reply={"state": "owed",
                   "line": "text", "why": BUSY_LINE})  # fmt: skip
    else:
        open_ += 1
    return rec, open_


def receive(iid: str, updates: list[dict], now: float | None = None) -> int:
    """Record one batch of Telegram updates and advance the cursor, in ONE locked write. Returns
    how many new messages passed the checks. A key already stored is skipped (sent again after a
    crash)."""
    t = time.time() if now is None else now

    def apply(doc: dict) -> int:
        route = doc["routes"].get(iid)
        n = 0
        open_ = _pending(doc, iid)
        top = doc["cursor"].get(iid, 0)
        for u in updates:
            uid = u.get("update_id")
            if not isinstance(uid, int) or isinstance(uid, bool) or uid < 0:
                continue
            top = max(top, uid + 1)
            key = f"{iid}|{uid}"
            if key in doc["messages"] or route is None:
                continue
            why, kept = check_message(route, u, t)
            rec, open_ = _record(iid, why, kept, t, open_, route["revision"])
            n += why is None
            doc["messages"][key] = rec
        doc["cursor"][iid] = top
        _prune(doc, t)
        return n

    return _mutate(apply)  # type: ignore[return-value]


# ---- Matrix --------------------------------------------------------------------------------

#: A reply's quoted fallback, which Matrix clients put before the reply's own words.
_FALLBACK_RE = re.compile(r"(?:>[^\n]*\n)+\n")
_MX_FILES = {"m.image": "image", "m.file": "file", "m.audio": "audio", "m.video": "video"}


def check_event(
    route: dict, ev: dict, member: str, room: str, now: float
) -> tuple[str | None, dict]:
    """``(why it is dropped, or None; what is kept)`` for one Matrix room event. ``room`` is the
    live member check of this batch (`notify_routes._identity`): ``same``, ``changed`` or
    ``unknown``; anything but ``same`` drops every message of the batch, never "probably same"."""
    from . import matrix_crypto
    from .connectors.adapters import matrix

    kept: dict = {
        "date": now, "kind": "other", "text": "", "files": [], "group": "", "mid": 0,
        "eid": str(ev.get("event_id") or "")[:255],
    }  # fmt: skip
    ts = ev.get("origin_server_ts")
    kept["date"] = float(ts) / 1000 if _num(ts) else 0.0
    content = ev.get("content") if isinstance(ev.get("content"), dict) else {}
    rel = content.get("m.relates_to") if isinstance(content.get("m.relates_to"), dict) else {}
    if ev.get("type") == matrix_crypto.WAITING and ev.get("sender") == member:
        return ("key_wait" if kept["date"] >= route["at"] else "before_switch"), kept
    if ev.get("type") == matrix_crypto.UNREADABLE and ev.get("sender") == member:
        if room == "same" and kept["date"] >= route["at"]:
            return "unreadable", kept
    if ev.get("type") != "m.room.message" or rel.get("rel_type") == "m.replace":
        return "unsupported", kept
    if ev.get("sender") != member:
        return "other_sender", kept
    if room != "same":
        return ("members_changed" if room == "changed" else "members_unknown"), kept
    if kept["date"] < route["at"]:
        return "before_switch", kept
    body = content.get("body") if isinstance(content.get("body"), str) else ""
    to = rel.get("m.in_reply_to") if isinstance(rel.get("m.in_reply_to"), dict) else {}
    eid_to = to.get("event_id") if isinstance(to.get("event_id"), str) else ""
    if eid_to and body.startswith(">"):
        m = _FALLBACK_RE.match(body)
        body = body[m.end() :] if m else body
    msgtype = content.get("msgtype")
    files: list[dict] = []
    if msgtype in _MX_FILES and matrix.file_ref(content):
        info = content.get("info") if isinstance(content.get("info"), dict) else {}
        name = content.get("filename") if isinstance(content.get("filename"), str) else body
        name = "".join(c for c in str(name) if c.isprintable())[:FILE_NAME_MAX]
        size = info.get("size")
        files = [
            {
                "id": matrix.file_ref(content),
                "name": name or _MX_FILES[msgtype],
                "size": size if isinstance(size, int) and not isinstance(size, bool) else 0,
            }
        ]
        # A caption is a body that differs from the file name (Matrix v1.10).
        body = body if content.get("filename") and body != content.get("filename") else ""
    elif msgtype != "m.text":
        return "unsupported", kept
    if not body.strip() and not files:
        return "unsupported", kept
    kept.update(kind="files" if files else "text", text=body, files=files)
    return None, kept


def receive_matrix(
    iid: str, events: list[dict], next_batch: str, *, bot: str, member: str, room: str,
    now: float | None = None, gap: bool = False, names: dict | None = None,
) -> int:  # fmt: skip
    """Record one `/sync` batch of the route's room and store its ``next_batch``, in ONE locked
    write. The bot's own events are not recorded; an event id already stored is skipped (a lost
    token makes an initial sync, which sends recent events again). ``gap``: the batch was limited
    and what it left out couldn't be read back (`matrix.backfill`), so none of its messages is
    run: a stop still is, and the newest message gets one line saying so (`GAP_LINE`).
    ``names`` (a picked room, `hq_rooms`): who is in it now; ``member`` is then unused.

    A message whose key hasn't come (`matrix_crypto.WAITING`) is recorded without content
    (``key_wait``) at the place it came in at, and takes that very place, and the consent it came
    under, once it can be read (#3016). So a stop, a gap or an off/on from after it ends it like
    any other message from before."""
    from . import matrix_crypto

    t = time.time() if now is None else now

    def apply(doc: dict) -> int:
        route = doc["routes"].get(iid)
        n = 0
        open_ = _pending(doc, iid)
        seq = doc["cursor"].get(iid, 0)
        mine = {k: m for k, m in doc["messages"].items() if m["route"] == iid}
        held = {m.get("eid"): k for k, m in mine.items() if m["reason"] == "key_wait"}
        seen = {m.get("eid") for m in mine.values()} - set(held)
        last = ""
        for ev in events:
            eid = ev.get("event_id")
            if route is None or not isinstance(eid, str) or not eid or eid in seen:
                continue
            if ev.get("sender") == bot:
                continue  # HQ's own replies and notifications
            seen.add(eid)
            place = held.get(eid)
            if place is not None and ev.get("type") == matrix_crypto.WAITING and not gap:
                continue
            if hq_rooms.is_room(iid):
                got = hq_rooms.check(route, ev, room, names or {}, t)
                if got is None:
                    doc["messages"].pop(place, None)
                    continue  # not for HQ: nothing about it is kept
                why, kept = got
            else:
                why, kept = check_event(route, ev, member, room, t)
            rev = doc["messages"][place]["rev"] if place else route["revision"]
            rec, open_ = _record(iid, why, kept, t, open_, rev)
            key = place or f"{iid}|{seq}"
            n += why is None
            if gap and (rec["state"] in ("received", "done") or why == "key_wait"):
                rec.update(state="dropped", reason="gap", text="", files=[], reply=None)
                last = key
            if why == "unreadable" and not any(
                (m.get("reply") or {}).get("why") == UNREAD_LINE and t - m["seen"] < UNREAD_EVERY_S
                for m in doc["messages"].values()
                if m["route"] == iid
            ):
                unread = {"state": "owed", "line": "text", "why": UNREAD_LINE}
                rec.update(state="done", reason="", reply=unread)
            doc["messages"][key] = rec
            seq += place is None
        if gap and last:
            doc["messages"][last].update(
                state="done", reason="", reply={"state": "owed", "line": "text", "why": GAP_LINE}
            )
        doc["cursor"][iid] = seq
        doc["cursor"][f"{iid}#since"] = next_batch
        _prune(doc, t)
        return n

    return _mutate(apply)  # type: ignore[return-value]


def _prune(doc: dict, now: float) -> None:
    def final(m: dict) -> bool:
        r = m.get("reply")
        if m["reason"] == "key_wait" and now - m["seen"] < STALE_S:
            return False  # its place is still needed
        settled = r is not None and r["state"] in ("sent", "failed", "unconfirmed")
        if m["state"] == "admitted":
            return settled
        if m["state"] == "joined":
            return not m["text"] and not m["files"]  # emptied once its album's turn is admitted
        return m["state"] in ("dropped", "done") and (r is None or settled)

    msgs = doc["messages"]
    for k in [k for k, m in msgs.items() if final(m) and now - m["seen"] > KEEP_S]:
        del msgs[k]
    if len(msgs) > MESSAGES_MAX:
        old = sorted((k for k, m in msgs.items() if final(m)), key=lambda k: msgs[k]["seen"])
        for k in old[: len(msgs) - MESSAGES_MAX]:
            del msgs[k]


# ---- the turn's identity and grant --------------------------------------------------------------

#: The app and runner a turn is begun with, bound by `run`.
_APP: dict = {"app": None, "registry": None}
#: Which route a conversation's messenger turns came from (this process; the store backs it).
_ROUTE_OF: dict[str, tuple[str, int]] = {}


def _route_of(cid: str) -> tuple[str, int] | None:
    """``(route, revision)`` of the newest message admitted into ``cid``."""
    got = _ROUTE_OF.get(cid)
    if got is not None:
        return got
    try:
        doc = read_strict()
    except StoreUnreadable:
        return None
    mine = [m for m in doc["messages"].values() if m["cid"] == cid and m["state"] != "dropped"]
    if not mine:
        return None
    m = max(mine, key=lambda m: m["seen"])
    return m["route"], m.get("rev", 0)


def live(m: dict) -> bool:
    """Whether the route of message ``m`` still passes `route_ok_for` NOW: no off/on since it
    arrived, and in a room its sender still picked. Blocking, cheap: two small reads."""
    from .connectors import store

    try:
        doc = read_strict()
        conn = store.read()
    except (StoreUnreadable, store.StoreUnreadable):
        return False
    iid = m["route"]
    route = doc["routes"].get(iid)
    return route_ok_for(m, route, _inst(conn, iid, route)) is None


def grant(cid: str, stopped=None, turn_id: str = ""):
    """The act grant of a messenger turn (R2): the Commander's own Authority snapshot, as for a
    typed turn, while the route it came from still passes `route_ok` at the revision the turn's
    message arrived under (an off/on ends it). A room's turn is found by its own id: two people
    may have asked in one conversation, and each turn acts only while ITS sender is picked.
    None when the route is not known (no act, cards only)."""
    from . import hq_authority

    got = _route_of(cid)
    if got is None:
        return None
    m = {"route": got[0], "rev": got[1]}
    if hq_rooms.is_room(got[0]):
        try:
            msgs = read_strict()["messages"].values()
        except StoreUnreadable:
            return None
        mine = next((x for x in msgs if turn_id and x["turn_id"] == turn_id and x.get("who")), None)
        if mine is None:
            return None
        m = {k: mine[k] for k in ("route", "rev", "who", "seen")}
    return hq_authority.ActGrant.now(lambda: live(m), cid=cid, stopped=stopped)


# ---- admission ----------------------------------------------------------------------------------


def _conversation_for(doc: dict, iid: str, now: float) -> str:
    """The route's current conversation when it can take another turn, else ""."""
    from . import ask_store

    cid = doc["routes"][iid]["conversation"]
    if not cid or not ask_store.valid_cid(cid):
        return ""
    try:
        records = ask_store.read(cid)
    except Exception:  # noqa: BLE001 — gone or unreadable: a new one
        return ""
    users = [r for r in records if r.get("type") == "user"]
    if len(users) >= ask_store.MAX_TURNS - 2:
        return ""
    last = max((float(r.get("ts") or 0) for r in records if _num(r.get("ts"))), default=0.0)
    if users and now - last > CONVERSATION_IDLE_S:
        return ""
    return cid


def _answering(records: list[dict], text: str) -> tuple[str | None, int | None, str]:
    """When HQ's newest turn ended on a question nobody answered, this message answers it: a
    lone number picks that option. ``(question id, option index, text)``."""
    from . import ask_orchestrator

    views = ask_orchestrator.turn_views(records)
    if not views:
        return None, None, text
    last = views[-1]
    ask = last.get("ask")
    if last.get("status") != "done" or not ask or ask.get("answered"):
        return None, None, text
    options = ask.get("options") or []
    s = text.strip()
    if s.isdigit() and 1 <= int(s) <= len(options):
        return ask["question_id"], int(s) - 1, ""
    if not ask.get("allow_text"):
        return None, None, text  # not an answer it takes: a new question instead
    return ask["question_id"], None, text


async def _fetch_files(
    iid: str, inst: dict, route: dict, cid: str, files: list[dict]
) -> tuple[list[str], int]:
    """Read and publish the files of a message as staged HQ attachments. ``(aids, left out)``."""
    from . import ask_attachments, connector_http
    from .connectors.adapters import matrix, telegram

    bound = _bound(iid, route, inst, "inbound")
    read = matrix.media if _adapter(inst) == "matrix-cs" else telegram.file_bytes
    aids: list[str] = []
    missed = 0
    for f in files[:FILES_MAX]:
        if f["size"] and f["size"] > ask_attachments.MAX_FILE_BYTES:
            missed += 1
            continue
        try:
            data = await read(bound, f["id"], ask_attachments.MAX_FILE_BYTES)
        except connector_http.ConnectorError:
            missed += 1
            continue
        aid = ask_attachments.new_aid()
        try:
            await asyncio.to_thread(ask_attachments.publish, cid, aid, f["name"], data)
        except Exception:  # noqa: BLE001 — a refused file (a cap) is left out and said
            missed += 1
            continue
        aids.append(aid)
    return aids, missed + max(0, len(files) - FILES_MAX)


def _settle_msg(key: str, **fields) -> dict | None:
    def apply(doc: dict) -> dict | None:
        m = doc["messages"].get(key)
        if m is None:
            return None
        m.update(fields)
        return dict(m)

    return _mutate(apply)  # type: ignore[return-value]


def _admitted(keys: list[str]) -> None:
    """The turn holds the words now: the head is ``admitted``, and the head and its album's
    parts keep neither text nor file references."""

    def apply(doc: dict) -> None:
        for i, k in enumerate(keys):
            m = doc["messages"].get(k)
            if m is None:
                continue
            m.update(text="", files=[])
            if i == 0 and m["state"] == "admitting":
                m["state"] = "admitted"

    _mutate(apply)


def _room_turn(m: dict) -> dict | None:
    """What a room's turn carries: who asked, and the note with the guardrails as they are now."""
    if not hq_rooms.is_room(m["route"]):
        return None
    route = read_strict()["routes"][m["route"]]
    return {"by": hq_rooms.by(route, m), "note": hq_rooms.note(route, m)}


async def _admit_one(keys: list[str], now: float) -> None:
    """Admit one message (or one album: ``keys`` in order, the first carries the turn)."""
    from . import (
        actuator,
        ask_orchestrator,
        ask_store,
        hq_contacts,
        hq_identity,
        prefs,
    )
    from .connectors import store

    head = keys[0]
    doc = await asyncio.to_thread(read_strict)
    conn = await asyncio.to_thread(store.read)
    m = doc["messages"][head]
    iid = m["route"]
    route = doc["routes"].get(iid)
    inst = _inst(conn, iid, route)
    if route_ok_for(m, route, inst) is not None:
        for k in keys:
            await asyncio.to_thread(
                _settle_msg, k, state="dropped", reason="route_off", text="", files=[]
            )
        return
    text = " ".join(doc["messages"][k]["text"] for k in keys if doc["messages"][k]["text"])
    files = [f for k in keys for f in doc["messages"][k]["files"]]
    if not files and text.strip().lower() in ("/new", "/start"):

        def fresh(d: dict) -> None:
            d["routes"][iid]["conversation"] = ""
            d["messages"][head].update(
                state="done", text="", reply={"state": "owed", "line": "new"}
            )

        await asyncio.to_thread(_mutate, fresh)
        return
    cid, turn_id = m["cid"], m["turn_id"]
    if m["state"] == "received":
        cid = await asyncio.to_thread(_conversation_for, doc, iid, now)
        if not cid:
            cid = await asyncio.to_thread(ask_store.create, None, channel=VIA_OF[_adapter(inst)])
        turn_id = turn_id_for(head)

        def name(d: dict) -> bool:
            if d["messages"][head]["state"] != "received":
                return False  # set aside by a stop (or taken) since it was read
            d["routes"][iid]["conversation"] = cid
            d["messages"][head].update(state="admitting", cid=cid, turn_id=turn_id)
            for k in keys[1:]:
                # Kept whole until the turn is admitted: a retry after a crash reads them again.
                if d["messages"][k]["state"] == "received":
                    d["messages"][k].update(state="joined", cid=cid, turn_id=turn_id)
            return True

        if not await asyncio.to_thread(_mutate, name):
            return
    _ROUTE_OF[cid] = (iid, m.get("rev", 0))
    if m["state"] == "admitting":
        # A retry after a crash between `begin` and `admitted`: the turn, if HQ holds it, is
        # this message's already. Its id was derived from the message, so it is found by id.
        try:
            held = await asyncio.to_thread(ask_store.read, cid)
        except ask_store.ConversationNotFound:
            held = []
        if any(r.get("turn_id") == turn_id for r in held):
            await asyncio.to_thread(_admitted, keys)
            return
    aids = list(m["aids"])
    note = m.get("note") or ""
    if files and not aids:
        aids, missed = await _fetch_files(iid, inst, route, cid, files)
        if missed:
            many = "s" if missed != 1 else ""
            note = f"{missed} file{many} couldn't be taken (too large or unreadable)"
        await asyncio.to_thread(_settle_msg, head, aids=aids, note=note)
    if not text.strip() and not aids:
        await asyncio.to_thread(
            _settle_msg, head, state="done", text="", reply={"state": "owed", "line": "refused",
                                                             "why": note or "nothing to read"},
        )  # fmt: skip
        return
    records = await asyncio.to_thread(ask_store.read, cid)
    answers, option, ask_text = _answering(records, text)
    registry = _APP["registry"]

    def still_mine() -> bool:
        cur = read_strict()["messages"].get(head)
        return cur is not None and cur["state"] == "admitting" and cur["turn_id"] == turn_id

    async with _fence():
        # The last word before the turn exists: still this consent (no off/on since it arrived),
        # and not set aside by a stop while it waited (a file download, a busy pass).
        why = await _consent_now(m)
        if why is not None:
            for k in keys:
                await asyncio.to_thread(
                    _settle_msg, k, state="dropped", reason="route_off", text="", files=[]
                )
            return
        if not await asyncio.to_thread(still_mine):
            return
        try:
            task, view = await ask_orchestrator.begin(
                cid,
                turn_id,
                ask_text,
                working_keys=actuator.working_keys(registry) if registry is not None else set(),
                busy_keys=actuator.busy_keys(registry) if registry is not None else set(),
                answers=answers,
                option=option,
                contact=hq_contacts.speaker(prefs.get_hq_contact(), time.time()),
                via=VIA_OF[_adapter(inst)],
                attachments=aids or None,
                operator=hq_identity.mint(),
                room=await asyncio.to_thread(_room_turn, m),
                app=_APP["app"],
            )
        except ask_orchestrator.TurnError as e:
            if e.status == 409 and "another process" in e.detail:
                return  # it runs elsewhere: taken up on a later pass
            await asyncio.to_thread(
                _settle_msg, head, state="done", text="",
                reply={"state": "owed", "line": "refused", "why": e.detail[:200]},
            )  # fmt: skip
            return
    if int(head.split("|")[1]) < _STOP_MARK.get(iid, -1):
        # A stop came while `begin` ran. `begin` has just returned and nothing awaited since, so
        # the turn's task has not run yet: its flag is set before its first model request.
        ask_orchestrator.request_stop(cid, turn_id)
        return
    if not await asyncio.to_thread(still_mine):
        # Set aside since (another process's stop, or one before a restart): stopped too.
        await ask_orchestrator.stop(cid, turn_id)
        return
    await asyncio.to_thread(_admitted, keys)
    if task is not None:
        task.add_done_callback(lambda _t: poke())


# ---- the reply ----------------------------------------------------------------------------------


def _card_line(n: int, p: dict, cut: bool = True) -> str:
    """One card that waits in the app (an install with cards under Advanced, N7), with its RAW
    data: what it does, to what, and its text. Information only: the chat decides nothing."""
    kind = p.get("kind")
    title = " ".join(str(p.get("title") or "").split())
    body = " ".join(str(p.get("text") or "").split())
    body = body[:CARD_TEXT_MAX] + "…" if cut and len(body) > CARD_TEXT_MAX else body
    if kind == "operation":
        what = p.get("label") or p.get("verb") or "Change"
        head = f"{what}: {title}" if title else str(what)
    elif kind == "session":
        head = f"Start {p.get('agent') or 'a'} session" + (f" in {title}" if title else "")
    elif kind == "message":
        head = f"Send a message to {title or 'a recipient'}"
    elif kind == "command":
        head = "Run a command"
    elif kind == "nudge":
        head = f"Message the session {title}" if title else "Message a session"
    else:
        head = title or "A card"
    return f"Card {n} · {head}" + (f":\n“{body}”" if body else "")


def compose(
    view: dict, cid: str, origin: str, note: str = "", cut: bool = True, room: bool = False
) -> str:
    """The reply to one settled turn: HQ's answer (what it did, in its own words), anything that
    waits in the app, HQ's question in plain words and its numbered options, and the
    conversation's link. ``cut=False`` is the same reply with nothing shortened: what the text
    boundary checks before anything is cut. ``room``: others read it, so no link, no error's
    detail and nothing of a card but that something waits."""
    link = f"{origin}/hq/c/{cid}"
    parts: list[str] = []
    status = view.get("status")
    if status == "done":
        answer = (view.get("answer") or "").strip()
        if cut and len(answer) > ANSWER_MAX:
            answer = answer[:ANSWER_MAX] + "…"
        parts.append(answer or NO_ANSWER_LINE)
    elif status == "stopped":
        parts.append("Stopped before HQ answered.")
    elif room:
        parts.append("HQ couldn't answer that.")
    else:
        parts.append(FAILED_LINE.format(why=(view.get("detail") or "something went wrong")[:200]))
    if note:
        parts.append(note + ".")
    waiting = [
        p for p in view.get("proposals") or []
        if p.get("state") == "pending" or p.get("can_approve") is True
    ]  # fmt: skip
    if waiting and room:
        parts.append(hq_rooms.waiting_line())
    elif waiting:
        lines = [_card_line(i + 1, p, cut) for i, p in enumerate(waiting)]
        parts.append(brand.named("Waiting for you in {product}:\n") + "\n".join(lines))
    ask = view.get("ask")
    if ask and not ask.get("answered"):
        # HQ asks in plain words when it is unsure, or before something on the Commander's "Ask
        # me before …" list (N2, N5); the next message from this chat answers it.
        q = str(ask.get("question") or "")
        opts = [f"{i + 1}) {o}" for i, o in enumerate(ask.get("options") or [])]
        reply_hint = "Reply with a number" + (
            " or your own words." if ask.get("allow_text") else "."
        )
        parts.append("\n".join([q, *opts, reply_hint if opts else ""]).strip())
    if room:
        return hq_rooms.without_links("\n\n".join(p for p in parts if p), origin)
    parts.append(link)
    return "\n\n".join(p for p in parts if p)


def _cut(text: str, link: str) -> str:
    """To the messenger's size, the link kept. Only ever applied to a text already found clean
    WHOLE, so a secret can't hide across the cut (it is checked again after, at the boundary)."""
    if len(text) <= REPLY_MAX:
        return text
    if link and text.endswith(link):
        return text[: REPLY_MAX - len(link) - 3] + "…\n\n" + link
    return text[: REPLY_MAX - 1] + "…"


def _fixed(line: str, why: str = "") -> str:
    if line == "stale":
        return brand.named(STALE_LINE)
    if line == "new":
        return NEW_LINE
    if line == "text":
        return why
    return ADMIT_REFUSED_LINE.format(why=why or "it was refused")


async def _reply_text(key: str, m: dict) -> str | None:
    """The reply a message owes, or None while its turn still runs."""
    from . import ask_orchestrator, ask_store
    from .connectors import store

    origin = store.app_origin()
    reply = m.get("reply") or {}
    if reply.get("line"):
        return _fixed(reply["line"], reply.get("why") or "")
    try:
        records = await asyncio.to_thread(ask_store.read, m["cid"])
    except ask_store.ConversationNotFound:
        return FAILED_LINE.format(why="the conversation was deleted")
    views = await asyncio.to_thread(ask_orchestrator.turn_views, records)
    view = next((v for v in views if v["turn_id"] == m["turn_id"]), None)
    if view is None:
        return None
    if view["status"] in ("pending", "queued"):
        return None
    if view["status"] in ("withdrawn", "not_started"):
        return brand.named("Not run: it was withdrawn or {product} stopped before it began.")
    (view,) = await asyncio.to_thread(ask_orchestrator.with_live, [view], m["cid"])
    note = m.get("note") or ""
    room = hq_rooms.is_room(m["route"])
    whole = compose(view, m["cid"], origin, note, cut=False, room=room)
    if not await asyncio.to_thread(_clean, whole, m["cid"]):
        # A secret anywhere in the whole reply withholds all of it, even past a cut.
        if room:
            return hq_rooms.WITHHELD_LINE
        return f"{brand.named(WITHHELD_LINE)} {origin}/hq/c/{m['cid']}"
    return compose(view, m["cid"], origin, note, room=room)


def _clean(text: str, cid: str = "") -> bool:
    """Whether ``text`` passes the notify text boundary. The one link this module builds names the
    conversation's server-minted id (``ask_`` + 32 hex), which would read as a random credential
    on its own; that exact id is masked for the check, nothing else is."""
    from . import ask_store, notify_routes

    if cid and ask_store.valid_cid(cid):
        text = text.replace(f"/hq/c/{cid}", "/hq/c/conversation")
    return notify_routes._clean(text)


async def _send_reply(key: str, text: str) -> None:
    """Send one owed reply, armed first, never twice."""
    from . import connector_http, notify_routes
    from .connectors import store

    doc = await asyncio.to_thread(read_strict)
    m = doc["messages"].get(key)
    if m is None or (m.get("reply") or {}).get("state") not in (None, "owed"):
        return
    iid = m["route"]
    route = doc["routes"].get(iid)
    conn = await asyncio.to_thread(store.read)
    inst = _inst(conn, iid, route)
    if route_ok_for(m, route, inst) is not None:
        await asyncio.to_thread(_settle_msg, key, reply={"state": "failed", "code": "route_off"})
        return
    room = hq_rooms.is_room(iid)
    link = f"{store.app_origin()}/hq/c/{m['cid']}" if m["cid"] and not room else ""
    if not await asyncio.to_thread(_clean, text, m["cid"]):  # the WHOLE text, before any cut
        text = f"{brand.named(WITHHELD_LINE)} {link}" if link else _fixed("")
        text = hq_rooms.WITHHELD_LINE if room else text
    text = _cut(text, link)
    dest = route["destination"]
    bound = _bound(iid, route, inst, "reply")

    async def as_it_was() -> str:
        if room:
            return await hq_rooms.still_there(bound, route["bot"], dest, m["who"])
        return await notify_routes._identity(bound, inst, dest)

    if _adapter(inst) == "matrix-cs":
        # The room is read again before the reply: exactly the bot and the pinned member,
        # and usable (a picked room: the bot and the person who asked still in it). Anything
        # else, or members that can't be read, sends nothing.
        who = await as_it_was()
        if who != "same":
            code = "destination_changed" if who == "changed" else "members_unknown"
            await asyncio.to_thread(_settle_msg, key, reply={"state": "failed", "code": code})
            return

    def arm(d: dict) -> bool:
        mm = d["messages"].get(key)
        if mm is None or (mm.get("reply") or {}).get("state") not in (None, "owed"):
            return False
        mm["reply"] = {"state": "sending", "pid": os.getpid(), "at": time.time()}
        return True

    if not await asyncio.to_thread(_mutate, arm):
        return

    def final_check(fenced: bool) -> None:
        del fenced
        if not live(m):
            raise connector_http.ConnectorError("notify_off", "the route changed; nothing was sent")
        if not _clean(text, m["cid"]):
            raise connector_http.ConnectorError("secret", "the text changed; nothing was sent")

    idem = hashlib.sha256(key.encode()).hexdigest()[:32]

    async def recheck() -> bool:
        # Before a Matrix repeat after an unconfirmed first send: the room is read live again,
        # and a room no longer {bot, pinned member} (or one that can't be read) gets no repeat.
        if not await asyncio.to_thread(live, m):
            return False
        return await as_it_was() == "same"

    try:
        out = await connector_http._send(
            bound, dest, text, idem, final_check=final_check,
            recheck=recheck if _adapter(inst) == "matrix-cs" else None,
        )  # fmt: skip
    except Exception:  # noqa: BLE001 — an armed send always settles, never re-sent
        log.warning("hq inbound: a reply ended unexpectedly", exc_info=True)
        out = {"outcome": "unconfirmed", "code": "error", "message_id": ""}
    state = {"sent": "sent", "failed": "failed"}.get(out["outcome"], "unconfirmed")
    await asyncio.to_thread(
        _settle_msg,
        key,
        reply={"state": state, "code": str(out.get("code") or "")[:40],
               "message_id": str(out.get("message_id") or "")[:64]},
    )  # fmt: skip


def recover() -> int:
    """At the owner's start: every reply left ``sending`` by a dead owner is ``unconfirmed``,
    never re-sent. Returns how many."""

    def apply(doc: dict) -> int:
        n = 0
        for m in doc["messages"].values():
            r = m.get("reply")
            if r is not None and r["state"] == "sending":
                m["reply"] = {"state": "unconfirmed", "code": "interrupted", "message_id": ""}
                n += 1
        return n

    return _mutate(apply)  # type: ignore[return-value]


# ---- the chat's one word: stop ----------------------------------------------------------------


async def run_commands(iid: str | None = None, *, only_stop: bool = False) -> int:
    """Run every ``command`` record (of route ``iid``, or all; only ``stop`` when asked), in
    arrival order. Returns how many ran."""
    try:
        doc = await asyncio.to_thread(read_strict)
    except StoreUnreadable:
        return 0
    msgs = doc["messages"]
    keys = sorted(
        (k for k, m in msgs.items() if m["state"] == "command"
         and (iid is None or m["route"] == iid)
         and (not only_stop or m["command"] == "stop")),
        key=lambda k: (msgs[k]["route"], int(k.split("|")[1])),
    )  # fmt: skip
    n = 0
    for k in keys:
        try:
            await _run_command(k)
            n += 1
        except Exception:  # noqa: BLE001 — one never stops the others
            log.warning("hq inbound: a chat command failed", exc_info=True)
    return n


async def _run_command(key: str) -> None:
    from .connectors import store

    doc = await asyncio.to_thread(read_strict)
    conn = await asyncio.to_thread(store.read)
    m = doc["messages"].get(key)
    if m is None or m["state"] != "command":
        return
    iid = m["route"]
    inst = _inst(conn, iid, doc["routes"].get(iid))
    if route_ok_for(m, doc["routes"].get(iid), inst) is not None:
        await asyncio.to_thread(_settle_msg, key, state="dropped", reason="route_off")
        return
    if m["command"] != "stop":
        await asyncio.to_thread(_settle_msg, key, state="dropped", reason="unsupported")
        return
    # Marked first, with no await before it: an admission whose `begin` returns from now on finds
    # the mark and flags its turn stopped before the turn's task ever runs (`_admit_one`). Then
    # set aside, durably, every message of this chat from before the stop that HQ hasn't started
    # on, then Stop: a turn that began before the mark is running work, which Stop stops.
    seq = int(key.split("|")[1])
    _STOP_MARK[iid] = max(_STOP_MARK.get(iid, -1), seq)
    aside = await asyncio.to_thread(_set_aside, iid, seq)
    line = await (_stop_room(doc, iid) if hq_rooms.is_room(iid) else _stop())
    if aside:
        line += f" Messages set aside: {aside}."
    await asyncio.to_thread(_settle_msg, key, state="done",
                            reply={"state": "owed", "line": "text", "why": line})  # fmt: skip


#: Per route, the key number of the newest stop this process ran (memory only: `_set_aside` is
#: the durable half). A message keyed below it never gets a running turn.
_STOP_MARK: dict[str, int] = {}


def _set_aside(iid: str, before: int) -> int:
    """Drop every message of route ``iid`` keyed before ``before`` that no turn holds yet
    (``received``, ``admitting``, ``joined``); returns how many. Blocking."""

    def apply(doc: dict) -> int:
        n = 0
        for k, m in doc["messages"].items():
            route, seq = k.split("|")
            if route != iid or int(seq) >= before:
                continue
            if m["reason"] == "key_wait":
                m.update(reason="stopped")
            if m["state"] in ("received", "admitting", "joined"):
                n += m["state"] != "joined"
                m.update(state="dropped", reason="stopped", text="", files=[])
        return n

    return _mutate(apply)  # type: ignore[return-value]


async def _stop_room(doc: dict, rid: str) -> str:
    """A picked person's stop ends this room's work only: the conversations its messages went to.
    Everything else HQ does goes on; only the Commander's own stop ends that."""
    from . import ask_orchestrator

    cids = {m["cid"] for m in doc["messages"].values() if m["route"] == rid and m["cid"]}
    ran = queued = 0
    for cid in sorted(cids | {doc["routes"][rid]["conversation"]} - {""}):
        out = await ask_orchestrator.stop_conversation(cid)
        ran, queued = ran + out["stopped"], queued + out["withdrawn"]
    return STOPPED_LINE + f" {ran} running, {queued} waiting."


async def _stop() -> str:
    """R9: lane G's Stop when it is in this build (it also cancels held sends and pauses HQ's own
    work), else Stop all as the app has it today."""
    from . import ask_orchestrator

    stop = getattr(_safeguards(), "stop", None)
    out = await stop("messenger") if callable(stop) else await ask_orchestrator.stop_all()
    out = out if isinstance(out, dict) else {}
    ran, queued = out.get("stopped"), out.get("withdrawn")
    if isinstance(ran, int) and isinstance(queued, int):
        return STOPPED_LINE + f" {ran} running, {queued} waiting."
    return STOPPED_LINE


# ---- the passes ---------------------------------------------------------------------------------


async def work_once(now: float | None = None) -> dict:
    """Admit what was received, and send what is owed."""
    t = time.time() if now is None else now
    try:
        doc = await asyncio.to_thread(read_strict)
    except StoreUnreadable:
        return {"skipped": "store unreadable"}
    out = {"admitted": 0, "replied": 0, "commands": await run_commands()}
    doc = await asyncio.to_thread(read_strict)
    msgs = doc["messages"]
    order = sorted(msgs, key=lambda k: (msgs[k]["route"], int(k.split("|")[1])))
    groups: dict[tuple[str, str], list[str]] = {}
    heads: dict[tuple[str, str], str] = {}
    for k in order:
        m = msgs[k]
        if m["state"] in ("received", "admitting"):
            gk = (m["route"], m["group"] or k)
            if m["state"] == "admitting":
                # A retry: exactly the parts named with this turn, never a later arrival.
                heads[gk] = m["turn_id"]
                groups[gk] = [k] + [
                    j for j in order
                    if msgs[j]["state"] == "joined" and msgs[j]["turn_id"] == m["turn_id"]
                ]  # fmt: skip
            elif heads.get(gk) is None:
                groups.setdefault(gk, []).append(k)
    for (_route, _g), keys in groups.items():
        if any(msgs[k]["group"] for k in keys) and msgs[keys[0]]["state"] == "received":
            newest = max(msgs[k]["seen"] for k in keys)
            if t - newest < ALBUM_QUIET_S:
                continue  # more parts may come
        try:
            await _admit_one(keys, t)
            out["admitted"] += 1
        except Exception:  # noqa: BLE001 — one message never stops the others
            log.warning("hq inbound: an admission failed", exc_info=True)
    doc = await asyncio.to_thread(read_strict)
    for k, m in doc["messages"].items():
        reply = m.get("reply") or {}
        owes = (m["state"] == "admitted" and not reply) or reply.get("state") == "owed"
        if not owes:
            continue
        got = await _reply_text(k, m)
        if got is None:
            continue
        await _send_reply(k, got)
        out["replied"] += 1
    return out


async def poll_once(iid: str) -> int:
    """One long poll of route ``iid``; records what came. Returns how many passed the checks.
    Raises `connector_http.ConnectorError` on a failed poll."""
    from . import notify_routes
    from .connectors import store
    from .connectors.adapters import matrix, telegram

    doc = await asyncio.to_thread(read_strict)
    conn = await asyncio.to_thread(store.read)
    route = doc["routes"].get(iid)
    inst = _inst(conn, iid, route)
    if route_ok(route, inst) is not None:
        return -1
    dest = route["destination"]
    bound = _bound(iid, route, inst, "inbound")
    picked = hq_rooms.is_room(iid)
    if _adapter(inst) == "matrix-cs":
        events, nb, gap = await matrix.messages(bound, dest, doc["cursor"].get(f"{iid}#since"))
        lost = False
        if gap is not None:
            # A limited timeline: read back what it left out, oldest first, before the cursor
            # moves past it. Not closed (too much, or no token): nothing from the batch runs.
            mine = (m for m in doc["messages"].values() if m["route"] == iid)
            known = {m["eid"] for m in mine if m.get("eid")}
            # Back to the switch, or as far as a message could still run (`STALE_S`).
            floor = max(route["at"], time.time() - STALE_S) * 1000
            back, whole = [], False
            if gap:
                back, whole = await matrix.backfill(bound, dest, gap, known, floor)
            lost = not whole
            events = back + events
        events = await matrix.in_clear(bound, dest, events)
        bot = inst["tested"]["login"]
        member = "" if picked else inst["notify"]["identity"]["member"]
        names: dict = {}
        # Who is in the room NOW, read once for the batch, only when someone but the bot wrote:
        # anything but exactly {bot, pinned member}, unencrypted, drops the batch's messages.
        # In a picked room, only when someone picked did (`hq_rooms`).
        if picked:
            theirs = any(e.get("sender") in route["people"] for e in events)
            room = "same"
            if theirs:
                room, names = await hq_rooms.facts(bound, bot, dest)
        else:
            theirs = any(e.get("sender") != bot for e in events)
            room = await notify_routes._identity(bound, inst, dest) if theirs else "same"
        n = await asyncio.to_thread(
            lambda: receive_matrix(
                iid, events, nb, bot=bot, member=member, room=room, gap=lost, names=names
            )
        )
        await matrix.recorded(bound, dest, events)
        if not theirs:
            return 0
    else:
        got = await telegram.updates(bound, doc["cursor"].get(iid))
        if not got:
            return 0
        n = await asyncio.to_thread(receive, iid, got)
    # A stop word runs HERE, right after the write that recorded it: before any admission, file
    # download or model turn the work pass may be busy with (R9, the 1 s budget).
    await run_commands(iid, only_stop=True)
    poke()
    return n


def _pending(doc: dict, iid: str) -> int:
    def open_(m: dict) -> bool:
        r = m.get("reply") or {}
        if m["state"] in ("received", "admitting", "command"):
            return True
        if m["state"] == "admitted" and not r:
            return True
        return r.get("state") in ("owed", "sending")

    return sum(1 for m in doc["messages"].values() if m["route"] == iid and open_(m))


def loop_enabled() -> bool:
    """Env kill-switch. ``AGENT_SESSIONS_HQ_INBOUND_LOOP=0`` stops reading and answering."""
    return (os.environ.get("AGENT_SESSIONS_HQ_INBOUND_LOOP", "1") or "1") != "0"


_wake: asyncio.Event | None = None
_loop: asyncio.AbstractEventLoop | None = None


def poke() -> None:
    """Run the next work pass now. Thread-safe; never raises."""
    wake, loop = _wake, _loop
    if wake is not None and loop is not None:
        with contextlib.suppress(Exception):
            loop.call_soon_threadsafe(wake.set)


def _try_owner() -> int | None:
    p = _path().with_name(_path().name + ".owner")
    p.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(p, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return None
    return fd


async def _poller(iid: str) -> None:
    from . import connector_http

    fails = 0
    while True:
        try:
            if await poll_once(iid) < 0:
                await asyncio.sleep(IDLE_S)  # on, but not holding now: look again shortly
            fails = 0
        except connector_http.ConnectorError as e:
            wait = BACKOFF_S[min(fails, len(BACKOFF_S) - 1)]
            fails += 1
            log.info("hq inbound: a poll failed (%s); next in %ss", e.code, wait)
            await asyncio.sleep(wait)
        except Exception:  # noqa: BLE001
            log.warning("hq inbound: a poll failed", exc_info=True)
            await asyncio.sleep(BACKOFF_S[-1])


async def _routes_on() -> set[str]:
    try:
        doc = await asyncio.to_thread(read_strict)
    except StoreUnreadable:
        return set()
    return {iid for iid, r in doc["routes"].items() if r["on"]}


async def run(app=None, registry=None) -> None:
    """The background owner: one process at a time (an flock), a long poll per route that is
    on, and a work pass when poked or every `WORK_INTERVAL_S`."""
    global _wake, _loop
    if not ENABLEABLE or not loop_enabled():
        return
    _APP.update(app=app, registry=registry)
    _loop = asyncio.get_running_loop()
    _wake = asyncio.Event()
    fd = None
    pollers: dict[str, asyncio.Task] = {}
    try:
        while fd is None:
            fd = await asyncio.to_thread(_try_owner)
            if fd is None:
                await asyncio.sleep(30)
        with contextlib.suppress(StoreUnreadable):
            await asyncio.to_thread(recover)
        while True:
            on = await _routes_on()
            for iid in list(pollers):
                if iid not in on or pollers[iid].done():
                    pollers.pop(iid).cancel()
            for iid in on - set(pollers):
                pollers[iid] = asyncio.create_task(_poller(iid), name=f"hq-inbound:{iid}")
            try:
                await work_once()
            except Exception:  # noqa: BLE001 — never take the app down over a pass
                log.warning("hq inbound: a pass failed", exc_info=True)
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(_wake.wait(), timeout=WORK_INTERVAL_S if on else IDLE_S)
            _wake.clear()
    finally:
        for t in pollers.values():
            t.cancel()
        if fd is not None:
            os.close(fd)
