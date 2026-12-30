"""The `matrix-cs` adapter (#1832): a bot account on the Commander's homeserver, read for three
facts only, under ``/_matrix/client/v3``:

* ``GET account/whoami`` — the probe: the bot's user id, which `tested.login` keeps and the
  recipient allowlist is bound to (another account or homeserver is a new consent);
* ``GET joined_rooms`` — the rooms the bot is in;
* per room, ``GET rooms/{id}/state/m.room.name``, ``…/state/m.room.encryption`` and
  ``…/joined_members`` — its name, whether it is encrypted, and how many people would read;
* ``GET sync`` with one fixed filter (`connector_http.MX_INVITES`): the bot's open invitations and
  who sent them (`invites`), never a message;
* HQ inbound (#2739), on the inbound fence only: ``GET sync`` filtered to ONE room's messages
  (`messages`), and a file the Commander sent (``/_matrix/client/v1/media/download``, `media`).

**Encrypted rooms are not eligible** (#1746 D13), and neither is a room whose encryption could not
be CHECKED: a 403, a timeout or any other failure of that lookup makes the room unavailable, never
"unencrypted". Only a 404 for the encryption state (no such state event) means unencrypted.
"""

from __future__ import annotations

import asyncio
import re

from ... import connector_http
from ...connector_http import Bound, ConnectorError
from ...error_text import said
from .common import seg, text

API = "/_matrix/client/v3"
ROOMS_MAX = 30
#: Rooms looked up at the same time (three requests each).
LOOKUPS_AT_ONCE = 6
ROOM_ID_RE = re.compile(r"![A-Za-z0-9._=+/-]{1,200}:[A-Za-z0-9.-]{1,200}(?::[0-9]{1,5})?")
USER_ID_RE = re.compile(r"@[a-z0-9._=/+-]{1,200}:[A-Za-z0-9.-]{1,200}(?::[0-9]{1,5})?")


def valid_room(room_id: object) -> bool:
    return isinstance(room_id, str) and ROOM_ID_RE.fullmatch(room_id) is not None


async def _get(bound: Bound, path: str) -> object:
    return await connector_http._request(bound, "GET", f"{API}/{path}")


async def probe(bound: Bound) -> dict:
    me = await _get(bound, "account/whoami")
    uid = me.get("user_id") if isinstance(me, dict) else None
    if not isinstance(uid, str) or not USER_ID_RE.fullmatch(uid):
        raise ConnectorError(
            "bad_reply",
            said(
                "the address did not answer as a Matrix homeserver does",
                "errorsConnectorAdapters.matrix.notMatrix",
            ),
        )
    return {"login": uid, "repos": 0}


async def room_facts(bound: Bound, room_id: str) -> dict:
    """``{label, members, member_ids, names, unavailable}`` for one room the bot is in.
    ``unavailable`` is a short reason (encrypted, or could not be checked), or None
    when the room may receive messages.

    ``member_ids`` (#1841) is WHO is joined: the sorted user ids, the keys of the same
    ``/joined_members`` reply ``members`` counts. A reply of the wrong shape, or any id that is not
    a user id, gives None — never a partial list — so an identity check can't pass on a guess.
    ``names`` is what each calls themselves ("" for none): shown, never proof of who it is."""
    if not valid_room(room_id):
        raise ConnectorError(
            "refused", said("not a room id", "errorsConnectorAdapters.matrix.notRoomId")
        )
    base = f"rooms/{seg(room_id)}"
    label = room_id
    try:
        name = await _get(bound, f"{base}/state/m.room.name")
        if isinstance(name, dict) and text(name.get("name"), 100).strip():
            label = text(name.get("name"), 100).strip()
    except ConnectorError:
        pass  # no name: the id stands in
    unavailable: str | None = None
    try:
        await _get(bound, f"{base}/state/m.room.encryption")
        unavailable = "encrypted, which isn't supported yet"
    except ConnectorError as e:
        if e.code != "not_found":
            unavailable = "its encryption couldn't be checked"
    # Who would read a message is part of the consent (#1832): a room whose members can't be
    # counted (an error, a timeout, a reply of the wrong shape) is not eligible (Hermes 7605).
    members: int | None = None
    member_ids: list[str] | None = None
    names: dict[str, str] = {}
    try:
        joined = await _get(bound, f"{base}/joined_members")
        if isinstance(joined, dict) and isinstance(joined.get("joined"), dict):
            members = len(joined["joined"])
            ids = list(joined["joined"])
            if all(isinstance(u, str) and USER_ID_RE.fullmatch(u) for u in ids):
                member_ids = sorted(ids)
                for u, p in joined["joined"].items():
                    n = text(p.get("display_name"), 80) if isinstance(p, dict) else ""
                    names[u] = " ".join(n.split()) if n.isprintable() else ""
    except ConnectorError:
        members = None
    if members is None and unavailable is None:
        unavailable = "its members couldn't be checked"
    return {
        "label": label,
        "members": members,
        "member_ids": member_ids,
        "names": names,
        "unavailable": unavailable,
    }


async def page(bound: Bound, offset: int = 0) -> tuple[list[dict], int | None]:
    """``([{id, label, kind, members, unavailable}], the next offset or None)`` (#2494): at most
    `ROOMS_MAX` of the rooms the bot has joined, in the order of their ids, which stays the same
    from page to page. A few rooms are looked up at a time."""
    got = await _get(bound, "joined_rooms")
    rooms = got.get("joined_rooms") if isinstance(got, dict) else None
    ids = sorted({r for r in rooms if valid_room(r)} if isinstance(rooms, list) else ())
    some = asyncio.Semaphore(LOOKUPS_AT_ONCE)

    async def one(rid: str) -> dict:
        async with some:
            facts = await room_facts(bound, rid)
        if not facts["label"].isprintable():
            facts["label"] = rid
        return {"id": rid, "kind": "room", **facts}

    end = offset + ROOMS_MAX
    rows = await asyncio.gather(*(one(r) for r in ids[offset:end]))
    return list(rows), end if end < len(ids) else None


async def candidates(bound: Bound) -> list[dict]:
    """The first `page` of the rooms the bot has joined."""
    return (await page(bound))[0]


INVITES_MAX = 20


async def invites(bound: Bound) -> list[dict]:
    """``[{id, name, inviter, encrypted}]``: the rooms the bot is invited to and hasn't answered.

    The room's own words come from strangers: only the name (cut, printable) and the inviter's
    user id are kept, and an invitation that doesn't say who sent it is not offered.
    ``encrypted`` is True or None: a homeserver may leave that state out of an invitation, so its
    absence proves nothing, and the room is checked for real once the bot is in it."""
    me = (await probe(bound))["login"]
    got = await connector_http._request(
        bound, "GET", f"{API}/sync", params=connector_http.MX_INVITES
    )
    rooms = got.get("rooms") if isinstance(got, dict) else None
    found = rooms.get("invite") if isinstance(rooms, dict) else None
    out: list[dict] = []
    for rid, room in found.items() if isinstance(found, dict) else ():
        state = room.get("invite_state") if isinstance(room, dict) else None
        events = state.get("events") if isinstance(state, dict) else None
        if not valid_room(rid) or not isinstance(events, list):
            continue
        name, inviter, encrypted = "", "", None
        for e in events:
            content = e.get("content") if isinstance(e, dict) else None
            if not isinstance(content, dict):
                continue
            kind = e.get("type")
            if kind == "m.room.name":
                name = text(content.get("name"), 100).strip()
            elif kind == "m.room.encryption":
                encrypted = True
            elif (
                kind == "m.room.member"
                and e.get("state_key") == me
                and content.get("membership") == "invite"
            ):
                sender = e.get("sender")
                if isinstance(sender, str) and USER_ID_RE.fullmatch(sender):
                    inviter = sender
        if not inviter:
            continue
        out.append(
            {
                "id": rid,
                "name": name if name.isprintable() else "",
                "inviter": inviter,
                "encrypted": encrypted,
            }
        )
        if len(out) >= INVITES_MAX:
            break
    return out


#: One `/sync` long poll (#2739): seconds the homeserver may hold it, and events per batch.
SYNC_TIMEOUT_S = 6
SYNC_LIMIT = 50
#: A limited timeline's gap is read back at most this many pages of `SYNC_LIMIT` (#2739).
BACKFILL_PAGES = 4
MXC_RE = re.compile(r"mxc://([A-Za-z0-9.:-]{1,255})/([A-Za-z0-9_-]{1,255})")


def sync_filter(room_id: str) -> str:
    """Only ``room_id``'s message events: no state, presence, receipts or account data."""
    import json

    none: dict = {"types": []}
    return json.dumps(
        {
            "room": {
                "rooms": [room_id],
                "timeline": {"limit": SYNC_LIMIT, "types": ["m.room.message"]},
                "state": none, "ephemeral": none, "account_data": none,
            },
            "presence": none,
            "account_data": none,
        },
        separators=(",", ":"),
    )  # fmt: skip


async def messages(
    bound: Bound, room_id: str, since: str | None
) -> tuple[list[dict], str, str | None]:
    """``(the room's new message events, the next batch token, the gap)`` (#2739). ``since``
    None is an initial sync (the room's latest events; the caller drops those from before its
    switch). The token is stored by the caller in the same write as the events, before it asks
    again. The gap is None when the timeline is complete; for a LIMITED one (more events came
    than one batch holds) it is the ``prev_batch`` token to read the omitted ones back from
    (`backfill`), or "" when the homeserver gave none."""
    if not valid_room(room_id):
        raise ConnectorError(
            "refused", said("not a room id", "errorsConnectorAdapters.matrix.notRoomId")
        )
    params: dict = {"filter": sync_filter(room_id), "timeout": SYNC_TIMEOUT_S * 1000}
    if since:
        params["since"] = since
    got = await connector_http._request(bound, "GET", f"{API}/sync", params)
    if not isinstance(got, dict) or not isinstance(got.get("next_batch"), str):
        raise ConnectorError("bad_reply", "the homeserver did not answer a sync")
    nb = got["next_batch"]
    if not 0 < len(nb) <= 400:
        raise ConnectorError("bad_reply", "the homeserver did not answer a sync")
    room = ((got.get("rooms") or {}).get("join") or {}).get(room_id) or {}
    events = (room.get("timeline") or {}).get("events") if isinstance(room, dict) else None
    out = [e for e in events if isinstance(e, dict)] if isinstance(events, list) else []
    tl = room.get("timeline") if isinstance(room, dict) else None
    gap = None
    if isinstance(tl, dict) and tl.get("limited") is True:
        prev = tl.get("prev_batch")
        gap = prev if isinstance(prev, str) and 0 < len(prev) <= 400 else ""
    return out, nb, gap


async def backfill(
    bound: Bound, room_id: str, start: str, known: set[str], since_ms: float
) -> tuple[list[dict], bool]:
    """``(the message events a limited sync left out, oldest first; whether that is all of
    them)`` (#2739): read back from ``start`` (its ``prev_batch``) until an event already
    ``known``, one from before ``since_ms``, or the room's start (a page without ``end``; an
    empty page with one is read past). Not all of them when that takes more than
    `BACKFILL_PAGES` pages or a page's ``end`` is malformed: the gap is not closed, and the
    caller runs nothing from the batch but a stop."""
    import json

    if not valid_room(room_id):
        raise ConnectorError(
            "refused", said("not a room id", "errorsConnectorAdapters.matrix.notRoomId")
        )
    found: list[dict] = []
    token = start
    flt = json.dumps({"types": ["m.room.message"]}, separators=(",", ":"))
    for _ in range(BACKFILL_PAGES):
        params = {"dir": "b", "from": token, "limit": SYNC_LIMIT, "filter": flt}
        got = await connector_http._request(
            bound, "GET", f"{API}/rooms/{seg(room_id)}/messages", params
        )
        chunk = got.get("chunk") if isinstance(got, dict) else None
        if not isinstance(chunk, list):
            raise ConnectorError("bad_reply", "the homeserver did not answer a backfill")
        for ev in chunk:  # newest first
            if not isinstance(ev, dict):
                continue
            ts = ev.get("origin_server_ts")
            if ev.get("event_id") in known or (isinstance(ts, int | float) and ts < since_ms):
                return found[::-1], True
            found.append(ev)
        # No `end`: the room's start. An empty page with an `end` is NOT the start (the filter can
        # leave a page empty): read on. A malformed `end` closes nothing.
        end = got.get("end")
        if end is None:
            return found[::-1], True
        if not isinstance(end, str) or not 0 < len(end) <= 400:
            return found[::-1], False
        token = end
    return found[::-1], False


async def media(bound: Bound, mxc: str, limit: int) -> bytes:
    """One file the Commander sent (#2739), by its ``mxc://`` address, at most ``limit``."""
    m = MXC_RE.fullmatch(mxc) if isinstance(mxc, str) else None
    if m is None:
        raise ConnectorError("refused", "not a Matrix media address")
    path = f"/_matrix/client/v1/media/download/{m.group(1)}/{m.group(2)}"
    data = await connector_http._request(bound, "GET", path, reply="text")
    if not isinstance(data, bytes) or len(data) > limit:
        raise ConnectorError("too_large", "that file is larger than HQ takes")
    return data
