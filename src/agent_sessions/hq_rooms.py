"""People in a Matrix room talk to HQ (#2991): the rooms and people the Commander picked.

A room is one more ROUTE of `hq_inbound`, in the same store and through the same arrival, one turn
per message, armed reply and consent fence. This module holds what differs from the Commander's
own chat. Read `docs/invariants/hq-inbound.md` ("Rooms") before changing it.

* **Who is speaking** is the event's sender id, against the people picked for that room. A display
  name proves nothing. Anyone else is not recorded, answered or handed to HQ, not even as context.
* **A picked person gets the Commander's HQ**: the same Authority, no second, weaker mode. Their
  pick is read again at the admission, at every act and before the reply (`why_not`).
* **Guardrails** (the room's, then the person's) are words for HQ only (`note`). They steer HQ and
  enforce nothing, and they are never part of what the person asked or of a reply.
* **HQ is addressed**: with more than two people in the room only a message that mentions it.
"""

from __future__ import annotations

import hashlib
import json
import re
import time
from urllib.parse import unquote

from . import brand, share_guardrails

#: What a room route holds beyond the private route's keys.
KEYS = frozenset({"iid", "origin", "bot", "label", "guardrails", "people"})
#: Rooms on at a time per connector (each has its own long poll), and people picked in one.
ROOMS_ON_MAX = 20
PEOPLE_MAX = 50
#: People of one room the settings page lists (the picked ones first).
LISTED_MAX = 200
NAME_MAX = 80
LABEL_MAX = 100
_ID_RE = re.compile(r"r_[0-9a-f]{12}")

OPEN_MARK = "[Shared Matrix room: a note for you only]"
CLOSE_MARK = "[End of the note. The message from the room follows.]"
WITHHELD_LINE = "HQ's answer can't be posted here: something in it looks like a password or key."
LINK_WORDS = "(a page only the owner can open)"


def route_id(iid: str, room: str) -> str:
    return "r_" + hashlib.sha256(f"{iid}|{room}".encode()).hexdigest()[:12]


def is_room(rid: object) -> bool:
    return isinstance(rid, str) and _ID_RE.fullmatch(rid) is not None


def _num(v: object) -> bool:
    return isinstance(v, int | float) and not isinstance(v, bool)


def valid(r: dict) -> bool:
    """The room half of a stored route (`hq_inbound._valid_route` checks the common half)."""
    return (
        all(isinstance(r[k], str) for k in ("iid", "origin", "bot", "label", "guardrails"))
        and isinstance(r["people"], dict)
        and all(
            isinstance(u, str)
            and isinstance(p, dict)
            and set(p) == {"name", "guardrails", "at"}
            and isinstance(p["name"], str)
            and isinstance(p["guardrails"], str)
            and _num(p["at"])
            for u, p in r["people"].items()
        )
    )


# ---- whether it holds now -----------------------------------------------------------------------


def _bot(inst: dict) -> str:
    return (inst.get("tested") or {}).get("login") or ""


def why_not(route: dict, inst: dict | None) -> str | None:
    """`hq_inbound.route_ok` for a room: why it may NOT be read or answered now, or None."""
    from . import hq_inbound
    from .connectors import store

    if not hq_inbound.ENABLEABLE:
        return "not_available"
    if not route["on"]:
        return "off"
    if inst is None:
        return "connector_removed"
    if hq_inbound._adapter(inst) != "matrix-cs":
        return "unsupported"
    if not store.tested_current(inst) or "token" not in inst["envelopes"]:
        return "not_ready"
    if inst["origin"] != route["origin"] or _bot(inst) != route["bot"]:
        return "bot_changed"
    live = hq_inbound._fingerprint()
    if not live or live != route["fingerprint"]:
        return "consent_changed"
    return None


def person_ok(m: dict, route: dict) -> bool:
    """Whether the message's sender is picked NOW, and has been since it arrived."""
    p = route["people"].get(m.get("who") or "")
    return p is not None and p["at"] <= m.get("seen", 0)


def open_for(inst: dict, room: str) -> bool:
    """The credential's fence (`store.token_for`): this room is on for this connector now."""
    from . import hq_inbound

    try:
        route = hq_inbound.read_strict()["routes"].get(route_id(inst["id"], room))
    except hq_inbound.StoreUnreadable:
        return False
    return route is not None and route["destination"] == room and why_not(route, inst) is None


def bound(inst: dict, mode: str, room: str):
    """A binding on the room's own fence: ``mode`` is ``room-inbound`` or ``room-reply``."""
    from . import notify_routes

    return notify_routes._bound(inst, mode, room)


async def facts(b, bot: str, room: str) -> tuple[str, dict]:
    """``(state, {user id: display name})`` of the room NOW: ``same`` (usable, the bot in
    it), ``changed``, or ``unknown`` when it can't be read, which is never taken for "same"."""
    from .connector_http import ConnectorError
    from .connectors.adapters import matrix

    try:
        got = await matrix.room_facts(b, room)
    except ConnectorError:
        return "unknown", {}
    why = got.get("unavailable") or ""
    if why.startswith("encrypted"):
        return "changed", {}
    if why or got.get("member_ids") is None:
        return "unknown", {}
    names = {u: (got.get("names") or {}).get(u, "") for u in got["member_ids"]}
    return ("same" if bot in names else "changed"), names


async def still_there(b, bot: str, room: str, who: str) -> str:
    """Before a reply: ``same`` while the room holds and the person who asked is still in it."""
    state, names = await facts(b, bot, room)
    return "changed" if state == "same" and who not in names else state


# ---- the message --------------------------------------------------------------------------------

_MX_REPLY_RE = re.compile(r"<mx-reply>.*?</mx-reply>", re.S | re.I)


def _content(ev: dict) -> dict:
    return ev["content"] if isinstance(ev.get("content"), dict) else {}


def addressed(ev: dict, bot: str) -> bool:
    """Whether the message mentions HQ's bot: the client's own list of mentions, its link or id in
    the text, a reply to the bot, or ``@name`` / a leading ``name``."""
    c = _content(ev)
    mentions = c.get("m.mentions") if isinstance(c.get("m.mentions"), dict) else {}
    ids = mentions.get("user_ids")
    if isinstance(ids, list) and bot in ids:
        return True
    body = c["body"] if isinstance(c.get("body"), str) else ""
    if body.startswith(f"> <{bot}>"):
        return True  # a reply to HQ, from a client that quotes
    body = re.sub(r"\A(?:>[^\n]*\n)+\n", "", body)
    html = c["formatted_body"] if isinstance(c.get("formatted_body"), str) else ""
    if bot in body or bot in unquote(_MX_REPLY_RE.sub("", html)):
        return True
    local = re.escape(bot[1:].partition(":")[0])
    return re.search(rf"(?i)\A\s*@?{local}\b|(?<![\w@.])@{local}\b", body) is not None


def without_mention(text: str, bot: str, name: str) -> str:
    """The person's words without the mention that addressed HQ, at either end."""
    local = bot[1:].partition(":")[0]
    names = "|".join(
        re.escape(n) for n in (bot, f"@{name}" if name else "", name, f"@{local}", local) if n
    )
    out = re.sub(rf"(?i)\A\s*(?:{names})(?!\w)\s*[:,]?\s*", "", text)
    out = re.sub(rf"(?i)[\s,]+(?:{re.escape(bot)}|@{re.escape(local)})\s*([.!?]*)\s*\Z", r"\1", out)
    return out if out.strip() else text


def check(
    route: dict, ev: dict, state: str, names: dict[str, str], now: float
) -> tuple[str | None, dict] | None:
    """`hq_inbound.check_event` for a room. None: not for HQ (someone not picked, or no mention
    in a room of more than two), so nothing about it is kept."""
    from . import hq_inbound, matrix_crypto

    who, bot = ev.get("sender"), route["bot"]
    person = route["people"].get(who) if isinstance(who, str) else None
    if person is None:
        return None
    # What can't be read can't be seen to address HQ: it keeps its place, and a person HQ answers
    # is told that something didn't reach it (`hq_inbound.UNREAD_LINE`, once in a while).
    closed = ev.get("type") in (matrix_crypto.WAITING, matrix_crypto.UNREADABLE)
    if not (closed or addressed(ev, bot) or (state == "same" and set(names) == {bot, who})):
        return None
    why, kept = hq_inbound.check_event(route, ev, who, state, now)
    kept.update(who=who, name=names.get(who) or person["name"])
    if why is None and who not in names:
        why = "members_changed"
    if why in (None, "key_wait", "unreadable") and kept["date"] < person["at"]:
        why = "before_switch"
    if why is None:
        kept["text"] = without_mention(kept["text"], bot, names.get(bot, ""))
    return why, kept


# ---- what HQ is told ----------------------------------------------------------------------------


def by(route: dict, m: dict) -> dict:
    """Who asked, as the turn's record keeps it (`ask_store`, ``by``)."""
    name = " ".join(str(m.get("name") or "").split())[:NAME_MAX]
    return {"id": m["who"], "name": name or m["who"][:NAME_MAX], "room": route["label"]}


def note(route: dict, m: dict) -> str:
    """The note a room's turn carries, built once when the turn is admitted: the registered
    ``hq_room`` text, the room and the person as data, then the room's guardrails and theirs."""
    from . import prompts

    who = by(route, m)
    facts_ = json.dumps(
        {"room": who["room"], "written_by": who["name"], "matrix_id": who["id"]},
        ensure_ascii=False,
    )
    parts = [OPEN_MARK, prompts.effective("hq_room"), facts_]
    room, person = route["guardrails"], route["people"][m["who"]]["guardrails"]
    if room:
        parts.append(prompts.for_model("{User}'s guardrails for this room:\n") + room)
    if person:
        parts.append(prompts.for_model("{User}'s guardrails for this person:\n") + person)
    if not room and not person:
        parts.append(prompts.for_model("{User} set no guardrails here."))
    parts.append(CLOSE_MARK)
    return "\n\n".join(parts)


def waiting_line() -> str:
    return brand.named("Part of this waits for the OK of {product}'s owner.")


def without_links(text: str, origin: str) -> str:
    """A reply others read names no page of this installation."""
    return re.sub(re.escape(origin) + r"[^\s)>\]]*", LINK_WORDS, text) if origin else text


# ---- the settings -------------------------------------------------------------------------------


def _saved(doc: dict, iid: str) -> dict[str, dict]:
    return {
        r["destination"]: {**r, "rid": k}
        for k, r in doc["routes"].items()
        if is_room(k) and r["iid"] == iid
    }


def _view(doc: dict, inst: dict, room: str, row: dict, saved: dict | None) -> dict:
    from . import hq_inbound

    names = {u: n for u, n in (row.get("names") or {}).items() if u != _bot(inst)}
    picked = saved["people"] if saved else {}
    on = bool(saved and saved["on"])
    why = why_not(saved, inst) if on else None
    order = sorted(names, key=lambda u: (u not in picked, (names[u] or u).casefold()))
    own = doc["routes"].get(inst["id"])
    private = bool(own and own["on"] and own["destination"] == room)
    recent = sorted(
        (m for m in doc["messages"].values() if saved and m["route"] == saved["rid"]),
        key=lambda m: m["seen"],
        reverse=True,
    )[:5]
    return {
        "id": room,
        "label": row["label"],
        "unavailable": hq_inbound.OWN_CHAT_LINE if private else row.get("unavailable"),
        "enabled": on,
        "holds": on and why is None,
        "why_not": hq_inbound._why_words(why) if why else None,
        "guardrails": saved["guardrails"] if saved else "",
        "people": [
            {
                "id": u,
                "name": names[u] or u,
                "picked": u in picked,
                "guardrails": picked[u]["guardrails"] if u in picked else "",
            }
            for u in order[:LISTED_MAX]
        ],
        "more_people": max(0, len(order) - LISTED_MAX),
        "recent": [
            {**hq_inbound._recent(m), "name": m.get("name") or ""}
            for m in recent
            if m["state"] != "joined"
        ],
    }


async def _row(b, room: str, saved: dict | None) -> dict:
    from .connectors.adapters import matrix

    try:
        got = await matrix.room_facts(b, room)
    except Exception:  # noqa: BLE001 — shown as it can't be read, never hidden
        got = {"label": room, "unavailable": "it couldn't be read"}
    if saved and got["label"] == room:
        got = {**got, "label": saved["label"]}
    return {"id": room, **got}


async def one(inst: dict, room: str) -> dict:
    """One room as it is saved NOW: a save's answer. The listing can't be it, since a room that
    was just switched off may stand on a later page."""
    import asyncio

    from . import hq_inbound
    from .connectors import candidates

    doc = await asyncio.to_thread(hq_inbound.read_strict)
    saved = _saved(doc, inst["id"]).get(room)
    return _view(doc, inst, room, await _row(candidates._bound(inst), room, saved), saved)


async def listing(inst: dict, offset: int = 0) -> dict:
    """``{rooms, next_offset}``: a page of the rooms the bot is in, with who is in each, and what
    is saved. The first page opens with every room that is on, wherever it would be listed."""
    import asyncio

    from . import hq_inbound
    from .connectors import candidates
    from .connectors.adapters import matrix

    doc = await asyncio.to_thread(hq_inbound.read_strict)
    saved = _saved(doc, inst["id"])
    b = candidates._bound(inst)
    rows, after = await matrix.page(b, offset)
    on = {r for r, s in saved.items() if s["on"]}
    listed = {r["id"] for r in rows}
    if offset == 0:
        for room in sorted(on - listed):
            rows.insert(0, await _row(b, room, saved[room]))
        rows.sort(key=lambda r: r["id"] not in on)
    else:
        rows = [r for r in rows if r["id"] not in on]
    return {
        "rooms": [_view(doc, inst, r["id"], r, saved.get(r["id"])) for r in rows],
        "next_offset": after,
    }


def _people(raw: object) -> dict[str, str]:
    from .hq_inbound import Refused

    if not isinstance(raw, list) or len(raw) > PEOPLE_MAX:
        raise Refused(f"pick at most {PEOPLE_MAX} people in one room", "bad_body")
    out: dict[str, str] = {}
    for p in raw:
        if not isinstance(p, dict) or set(p) != {"id", "guardrails"} or p["id"] in out:
            raise Refused("each person is {id, guardrails}, once", "bad_body")
        if not isinstance(p["id"], str):
            raise Refused("each person is {id, guardrails}, once", "bad_body")
        out[p["id"]] = _guardrails(p["guardrails"])
    return out


def _guardrails(raw: object) -> str:
    from .hq_inbound import Refused

    try:
        return share_guardrails.normalize(raw)
    except share_guardrails.GuardrailsError as e:
        raise Refused(str(e), "bad_body") from None


async def save(
    inst: dict, room: str, enabled: bool, people: object, guardrails: object, generation: int
) -> None:
    """Turn a room on with exactly these people and guardrails, or off. On reads the room live:
    only someone in it now can be picked. The Commander's own request only (the route's check)."""
    import asyncio

    from . import hq_inbound
    from .connectors import candidates
    from .connectors.adapters import matrix

    if not matrix.valid_room(room):
        raise hq_inbound.Refused("not a room id", "bad_body")
    rid = route_id(inst["id"], room)
    if not enabled:
        await asyncio.to_thread(_off, rid)
        return
    picked, words = _people(people), _guardrails(guardrails)
    if not picked:
        raise hq_inbound.Refused("Pick at least one person HQ answers in this room.", "nobody")
    if inst["generation"] != generation:
        raise hq_inbound.Refused("the connector changed; look at it again", "stale")
    if not hq_inbound._fingerprint():
        raise hq_inbound.Refused(
            brand.named("{product} can't check your sign-in right now; try again."), "not_eligible"
        )
    got = await matrix.room_facts(candidates._bound(inst), room)
    if got["unavailable"] or got["member_ids"] is None:
        why = got["unavailable"] or "its members couldn't be checked"
        raise hq_inbound.Refused(f"HQ can't answer in that room: {why}.", "not_eligible")
    if _bot(inst) not in got["member_ids"]:
        raise hq_inbound.Refused("HQ's bot isn't in that room.", "not_eligible")
    gone = [u for u in picked if u not in got["member_ids"] or u == _bot(inst)]
    if gone:
        raise hq_inbound.Refused(f"{gone[0][:NAME_MAX]} isn't in that room now.", "not_member")
    label = " ".join(c for c in got["label"].split() if c.isprintable())[:LABEL_MAX] or room
    await asyncio.to_thread(_on, rid, inst, room, label[:LABEL_MAX], picked, words, got["names"])


def _on(rid, inst, room, label, picked, words, names) -> None:
    from . import hq_inbound

    def apply(doc: dict) -> None:
        now = time.time()
        own = doc["routes"].get(inst["id"])
        if own and own["on"] and own["destination"] == room:
            raise hq_inbound.Refused(hq_inbound.OWN_CHAT_LINE, "own_chat")
        prev = doc["routes"].get(rid)
        # A room that holds keeps its consent and what waits in it; any other start is a new one.
        kept = prev is not None and why_not(prev, inst) is None
        others = [
            k
            for k, r in doc["routes"].items()
            if is_room(k) and k != rid and r["on"] and r["iid"] == inst["id"]
        ]
        if not kept and len(others) >= ROOMS_ON_MAX:
            raise hq_inbound.Refused(
                f"HQ can answer in {ROOMS_ON_MAX} rooms at a time.", "too_many"
            )
        before = prev["people"] if kept else {}
        doc["routes"][rid] = {
            "on": True,
            "destination": room,
            "notify_since": 0,
            "fingerprint": hq_inbound._fingerprint(),
            "at": prev["at"] if kept else now,
            "conversation": prev["conversation"] if prev else "",
            "revision": prev["revision"] + (not kept) if prev else 1,
            "off": None,
            "iid": inst["id"],
            "origin": inst["origin"],
            "bot": _bot(inst),
            "label": label,
            "guardrails": words,
            "people": {
                u: {
                    "name": " ".join((names.get(u) or u).split())[:NAME_MAX],
                    "guardrails": g,
                    "at": before[u]["at"] if u in before else now,
                }
                for u, g in picked.items()
            },
        }

    with hq_inbound._fence_sync():
        hq_inbound._mutate(apply)
    hq_inbound.poke()


def _off(rid: str) -> None:
    from . import hq_inbound

    def apply(doc: dict) -> None:
        prev = doc["routes"].get(rid)
        if prev is not None:
            prev.update(on=False, revision=prev["revision"] + 1)

    with hq_inbound._fence_sync():
        hq_inbound._mutate(apply)
    hq_inbound.poke()
