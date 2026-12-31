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

**Encrypted rooms work like others** (#3016, `matrix_crypto`). A room whose encryption could not be
CHECKED is unavailable: a 403, a timeout or any other failure of that lookup never means
"unencrypted". Only a 404 for the encryption state (no such state event) does, and not even that
for a room that was encrypted once.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re

from ... import connector_http
from ...connector_http import Bound, ConnectorError
from ...error_text import said
from .common import seg, text

log = logging.getLogger(__name__)

API = "/_matrix/client/v3"
ROOMS_MAX = 30
#: Rooms looked up at the same time (three requests each).
LOOKUPS_AT_ONCE = 6
#: ``!name:server``, or since room version 12 the create event's hash alone.
ROOM_ID_RE = re.compile(
    r"![A-Za-z0-9._=+/-]{1,200}:[A-Za-z0-9.-]{1,200}(?::[0-9]{1,5})?" r"|![A-Za-z0-9_-]{43}"
)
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


async def is_encrypted(bound: Bound, room_id: str) -> bool:
    """Whether the room is encrypted NOW. Raises when that can't be told, and when a room that was
    encrypted says it no longer is: Matrix has no way back, so that answer is not believed."""
    from ... import matrix_crypto

    iid = bound.instance_id
    try:
        state = await _get(bound, f"rooms/{seg(room_id)}/state/m.room.encryption")
    except ConnectorError as e:
        if e.code != "not_found":
            raise
        try:
            before = await asyncio.to_thread(matrix_crypto.was_encrypted, iid, room_id)
        except matrix_crypto.CryptoError:
            before = True
        if before:
            raise ConnectorError("downgraded", "it was encrypted and now says it isn't") from None
        return False
    if isinstance(state, dict) and state.get("algorithm") != matrix_crypto.ALGORITHM:
        raise ConnectorError("unsupported", "it is encrypted in a way HQ doesn't know")
    await asyncio.to_thread(matrix_crypto.remember, iid, room_id)
    return True


async def member_ids(bound: Bound, room_id: str) -> list[str]:
    """Who is joined NOW, or `ConnectorError`: never a part of them."""
    got = await _get(bound, f"rooms/{seg(room_id)}/joined_members")
    joined = got.get("joined") if isinstance(got, dict) else None
    ids = list(joined) if isinstance(joined, dict) else []
    if not ids or not all(isinstance(u, str) and USER_ID_RE.fullmatch(u) for u in ids):
        raise ConnectorError("bad_reply", "the room's members couldn't be read")
    return sorted(ids)


#: The session each connector's token belongs to, by the generation it was read at.
_SESSION: dict[str, tuple[int, str, str]] = {}


async def crypto(bound: Bound, final_check=None, auth: dict | None = None):
    """``(the connector's machine, what it asks with)``. Under `matrix_crypto.lock`."""
    from ... import matrix_crypto

    iid = bound.instance_id
    try:
        m, ask = await _crypto(bound, final_check, auth)
    except matrix_crypto.CryptoError as e:
        if e.code in matrix_crypto.SETUP_CODES:
            await asyncio.to_thread(matrix_crypto.note, iid, e.code)
        raise
    now = "ready" if m.meta["signed"] else "unsigned"
    await asyncio.to_thread(matrix_crypto.note, iid, now)
    return m, ask


async def set_up(bound: Bound, auth: dict | None = None) -> str | None:
    """Encryption made ready with the connection test (#3016); its `matrix_crypto.state`, or None
    when it couldn't be tried just now. ``auth`` signs the session where the server asks for the
    password. Never a reason for the test to fail: rooms that aren't encrypted don't need it."""
    from ... import matrix_crypto

    try:
        async with matrix_crypto.lock(bound.instance_id):
            m, ask = await crypto(bound, None, auth)
            if not await matrix_crypto.sign(m, ask):
                return "unsigned"
            await asyncio.to_thread(matrix_crypto.note, bound.instance_id, "ready")
            return "ready"
    except matrix_crypto.CryptoError as e:
        return e.code if e.code in matrix_crypto.SETUP_CODES else None
    except ConnectorError:
        return None


async def forget(iid: str) -> None:
    """The connector was removed: its keys go with it."""
    from ... import matrix_crypto

    _SESSION.pop(iid, None)
    try:
        await matrix_crypto.forget(iid)
    except matrix_crypto.CryptoError:
        log.warning("matrix: a removed connector's keys are in use and stay on disk (%s)", iid)
    _SESSION.pop(iid, None)


async def _crypto(bound: Bound, final_check, auth: dict | None):
    from ... import matrix_crypto

    have = _SESSION.get(bound.instance_id)
    if have is None or have[0] != bound.generation:
        me = await _get(bound, "account/whoami")
        user = me.get("user_id") if isinstance(me, dict) else None
        device = me.get("device_id") if isinstance(me, dict) else None
        if not isinstance(user, str) or not USER_ID_RE.fullmatch(user):
            raise ConnectorError("bad_reply", "the homeserver did not say whose token this is")
        if not isinstance(device, str) or not re.fullmatch(r"[\x21-\x7e]{1,255}", device):
            raise matrix_crypto.CryptoError("no_device")
        have = _SESSION[bound.instance_id] = (bound.generation, user, device)
    ask = connector_http.mx_ask(bound, final_check, auth)
    return await matrix_crypto.machine(bound.instance_id, have[1], have[2], ask), ask


#: Why an encrypted room can't be used yet. Each starts with "encrypted": its readers ask that.
NOT_READY = {
    "no_device": "encrypted, and the bot needs a session of its own for that: sign the bot in",
    "foreign_keys": "encrypted, and the bot's token is another program's session: sign the bot in",
    "unreadable": "encrypted, and HQ's keys for it can't be read: sign the bot in again",
}


async def _not_ready(bound: Bound) -> str | None:
    """Sets this connector's encryption up when it isn't yet; the reason when that can't be."""
    from ... import matrix_crypto

    try:
        async with matrix_crypto.lock(bound.instance_id):
            await crypto(bound)
    except matrix_crypto.CryptoError as e:
        return NOT_READY.get(e.code, "its encryption couldn't be set up just now")
    return None


async def room_facts(bound: Bound, room_id: str) -> dict:
    """``{label, members, member_ids, names, encrypted, unavailable}`` for one room the bot is in.
    ``unavailable`` is a short reason (something could not be checked), or None when the room may
    receive messages.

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
    encrypted = False
    try:
        encrypted = await is_encrypted(bound, room_id)
        if encrypted:
            unavailable = await _not_ready(bound)
    except ConnectorError as e:
        told = e.code in ("downgraded", "unsupported")
        unavailable = e.detail if told else "its encryption couldn't be checked"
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
        "encrypted": encrypted,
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


MESSAGE_TYPES = ["m.room.message", "m.room.encrypted"]


def sync_filter(room_id: str) -> str:
    """Only ``room_id``'s message events: no state, presence, receipts or account data."""
    import json

    none: dict = {"types": []}
    return json.dumps(
        {
            "room": {
                "rooms": [room_id],
                "timeline": {"limit": SYNC_LIMIT, "types": MESSAGE_TYPES},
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
    (`backfill`), or "" when the homeserver gave none.

    The answer also holds key messages, which the homeserver deletes once its token is used:
    they are taken in here, before the caller can store it (#3016). The events come back as they
    were sent: `in_clear` reads them."""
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
    from ... import matrix_crypto

    if await asyncio.to_thread(matrix_crypto.in_use, bound.instance_id):
        try:
            async with matrix_crypto.lock(bound.instance_id):
                m, ask = await crypto(bound)
                await matrix_crypto.absorb(m, got, ask)
        except matrix_crypto.CryptoError as e:
            # Without a session of its own HQ gets no key messages, so none is lost: rooms that
            # aren't encrypted go on. Anything else is asked again with the same token.
            if e.code not in matrix_crypto.SETUP_CODES:
                raise ConnectorError(f"crypto_{e.code}", "encryption isn't ready") from None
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
    flt = json.dumps({"types": MESSAGE_TYPES}, separators=(",", ":"))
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


@contextlib.asynccontextmanager
async def _crypto_errors():
    from ... import matrix_crypto

    try:
        yield
    except matrix_crypto.CryptoError as e:
        raise ConnectorError(f"crypto_{e.code}", "the room's encryption isn't ready") from None


async def in_clear(bound: Bound, room_id: str, events: list[dict]) -> list[dict]:
    """The events of `messages` and `backfill`, decrypted if the room is encrypted
    (`matrix_crypto.read`), as they are if it never was."""
    from ... import matrix_crypto

    sealed = any(e.get("type") == "m.room.encrypted" for e in events)
    async with _crypto_errors():
        if sealed:
            await asyncio.to_thread(matrix_crypto.remember, bound.instance_id, room_id)
        elif not await asyncio.to_thread(matrix_crypto.was_encrypted, bound.instance_id, room_id):
            return events
        async with matrix_crypto.lock(bound.instance_id):
            m, ask = await crypto(bound)
            return await matrix_crypto.read(m, room_id, events, ask)


async def recorded(bound: Bound, room_id: str, events: list[dict]) -> None:
    """The events of `in_clear` are in the inbound store: what waited of them needn't wait on.
    When that can't be done now they come again, and the store knows them by their id."""
    from ... import matrix_crypto

    ids = {e.get("event_id") for e in events if e.get("type") != matrix_crypto.WAITING}
    iid = bound.instance_id
    if not ids or not await asyncio.to_thread(matrix_crypto.was_encrypted, iid, room_id):
        return
    with contextlib.suppress(matrix_crypto.CryptoError, ConnectorError):
        async with matrix_crypto.lock(iid):
            m, _ask = await crypto(bound)
            await matrix_crypto.let_go(m, room_id, ids)


#: A file of an encrypted room is named by its address AND what opens it.
SEALED_FILE = "sealed:"
SEALED_FILE_MAX = 900


def file_ref(content: dict) -> str:
    """How a message's file is named in the store, or "" when it names none."""
    import json

    if isinstance(content.get("url"), str):
        return content["url"][:300]
    f = content.get("file")
    if not isinstance(f, dict) or not isinstance(f.get("key"), dict):
        return ""
    hashes = f["hashes"] if isinstance(f.get("hashes"), dict) else {}
    ref = {"url": f.get("url"), "iv": f.get("iv"), "key": {"k": f["key"].get("k")},
           "hashes": {"sha256": hashes.get("sha256")}}  # fmt: skip
    if not all(isinstance(v, str) for v in (ref["url"], ref["iv"], *ref["key"].values(),
                                            *ref["hashes"].values())):  # fmt: skip
        return ""
    out = SEALED_FILE + json.dumps(ref, separators=(",", ":"))
    return out if len(out) <= SEALED_FILE_MAX else ""


async def media(bound: Bound, mxc: str, limit: int) -> bytes:
    """One file the Commander sent (#2739), by its `file_ref`, at most ``limit``."""
    import json

    from ... import matrix_crypto

    ref = None
    if isinstance(mxc, str) and mxc.startswith(SEALED_FILE):
        try:
            ref = json.loads(mxc[len(SEALED_FILE) :])
            mxc = ref["url"]
        except (ValueError, KeyError, TypeError):
            raise ConnectorError("refused", "not a Matrix media address") from None
    m = MXC_RE.fullmatch(mxc) if isinstance(mxc, str) else None
    if m is None:
        raise ConnectorError("refused", "not a Matrix media address")
    path = f"/_matrix/client/v1/media/download/{m.group(1)}/{m.group(2)}"
    data = await connector_http._request(bound, "GET", path, reply="text")
    if not isinstance(data, bytes) or len(data) > limit:
        raise ConnectorError("too_large", "that file is larger than HQ takes")
    if ref is not None:
        async with _crypto_errors():
            return await asyncio.to_thread(matrix_crypto.open_file, data, ref)
    return data
