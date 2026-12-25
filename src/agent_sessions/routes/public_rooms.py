"""A room's public link, the visitor's side (#2527 P5).

A room link is a share row of kind ``room`` (`shares.ROOM`). The visitor reads the room through
ONE projection (:func:`project`): text through the same secret-value redactor as every other
visitor string, members as opaque handles, never a session, a folder, a guardrail or a dispatch's
text, and nothing below the link's first readable message. A projection that can't be made
answers 503, never raw rows.

A visitor on a ``send`` link who has named themselves writes as a ``visitor`` member (one per link
and name, `rooms.visitor_member`). They address only the bots that answer visitors
(`rooms._answers`); the post runs under the link's fence after re-checking it is live, so a revoke
lands wholly before it (refused) or after it. Every turn it starts is checked against the link
again at admission (`rooms.admits`, under the same fence).
"""

from __future__ import annotations

import asyncio
import concurrent.futures

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from .. import prefs, read_receipts, rooms, share_api, shares, template_secrets
from ..federation import rooms_fed
from .shares import Visitor

PAGE_DEFAULT = 50
#: Its own pool for the fenced post: a fence holder must never park in the shared executor.
_FENCE_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix="room-link")


class _Gone(Exception):
    pass


def _no_store(resp: Response) -> Response:
    resp.headers["Cache-Control"] = "no-store"
    return resp


def _room_of(visitor: Visitor) -> str:
    """The room a visitor's link opens; 404 for any link that is not a room's."""
    rid = visitor.share.room_id
    if visitor.share.kind != shares.ROOM or not rid:
        raise HTTPException(status_code=404, detail="not found")
    return rid


def _author(row: dict | None, operator: str) -> dict:
    if row is None:
        return {"kind": "person", "name": "someone"}
    kind = row["kind"]
    if kind == rooms.OPERATOR:
        return {"kind": "person", "name": operator}
    if kind in (rooms.BOT, rooms.PEER_BOT):
        return {"kind": "bot", "name": row["nick"]}
    if kind == rooms.VISITOR:
        return {"kind": "visitor", "name": row["nick"]}
    return {"kind": "peer", "name": row["nick"]}


def project(rid: str, raw: dict, *, floor: int, me: str | None, operator: str) -> dict:
    """What a link visitor reads of a room, from `rooms.peer_read`'s raw rows (blocking: it reads
    the secret store). ``me`` is the visitor's own member id, when they have written. Raises
    ``RedactionUnavailable`` / ``SecretKeyUnavailable``: the caller answers 503. A message that
    can't be shaped is withheld (counted), never sent raw.

    ``through`` is the highest seq the page covered (withheld rows included), or the room's
    ``last_seq`` when it covered none: the cursor a reader asks ``after`` next. ``last_seq`` is
    the whole room's high-water mark: ``through < last_seq`` after a forward read means more."""
    redact = share_api.redactor()
    members = {m["id"]: m for m in raw["members"]}
    operator = redact(operator) or "Host"
    messages: list[dict] = []
    withheld = 0
    for row in raw["messages"]:
        if row["seq"] < floor:
            continue
        try:
            author = _author(members.get(row["author"]), operator)
            author["name"] = redact(author["name"])
            author["you"] = me is not None and row["author"] == me
            files = rooms._file_names(rooms._files(row["attachments"]))
            messages.append(
                {
                    "seq": int(row["seq"]),
                    "at": float(row["ts"]),
                    "author": author,
                    "text": redact(row["text"]),
                    "files": [redact(n) for n in files],
                }
            )
        except (template_secrets.RedactionUnavailable, template_secrets.SecretKeyUnavailable):
            raise
        except Exception:  # noqa: BLE001 — a row it can't shape is withheld, never sent raw
            withheld += 1
    return {
        "messages": messages,
        "withheld": withheld,
        "last_seq": int(raw["last_seq"]),
        "through": int(raw["messages"][-1]["seq"]) if raw["messages"] else int(raw["last_seq"]),
        "more_before": bool(messages) and messages[0]["seq"] > floor,
    }


def members_view(rid: str, raw: dict, *, me: str | None, operator: str) -> tuple[list, list]:
    """``(members, working)`` for the visitor: names and kinds only, bots as opaque handles with
    whether they answer visitors. Blocking; fails closed like :func:`project`."""
    redact = share_api.redactor()
    out: list[dict] = []
    working: list[str] = []
    for m in raw["members"]:
        if m["left"] is not None:
            continue
        kind = m["kind"]
        if kind == rooms.VISITOR and m["id"] != me:
            continue  # other visitors are named on their messages, not listed
        entry = {
            "id": rooms_fed.handle(rid, m["id"]),
            **_author(m, operator),
            "answers_you": kind == rooms.BOT
            and m["answers_to"] == rooms.EVERYONE
            and not m["skip"]
            and m["session_key"] is not None,
        }
        entry["name"] = redact(entry["name"])
        if kind == rooms.VISITOR:
            entry["you"] = True
        out.append(entry)
        if kind in (rooms.BOT, rooms.PEER_BOT) and m["id"] in raw["working"]:
            working.append(entry["name"])
    return out, working


def readers_view(rid: str, raw: dict, *, me: str | None, floor: int, operator: str) -> dict:
    """Who has read how far, for a visitor who writes here (#2866): the host, and what became of
    the visitor's own messages at the bots they addressed. Never another visitor or a peer."""
    hosts = rooms.readers(raw["members"], me=me, floor=floor, kinds=(rooms.OPERATOR,))
    name = share_api.redactor()(operator) or "Host"
    people = [{**p, "id": "host", "kind": "host", "name": name} for p in hosts]
    mine = rooms.taken_up(rid, me) if me else {"bots": [], "bots_from": 0}
    return read_receipts.block(people, mine)


def register(app: FastAPI, *, store: shares.ShareStore, require_share) -> None:
    _view = require_share()
    _send = require_share(send=True)

    def _me(rid: str, visitor: Visitor) -> str | None:
        if not visitor.name:
            return None
        found = rooms.find_visitor(rid, share_id=visitor.share.share_id, name=visitor.name)
        return found["id"] if found else None

    def _read(visitor: Visitor, *, reads: str | None = None, **page) -> dict:
        rid = _room_of(visitor)
        floor = max(1, visitor.share.room_read_from)
        try:
            raw = rooms.peer_read(rid, read_from=floor, **page)
            me = _me(rid, visitor)
            operator = prefs.get_operator_name() or "Host"
            members, working = members_view(rid, raw, me=me, operator=operator)
            body = project(rid, raw, floor=floor, me=me, operator=operator)
            title = share_api.redactor()(raw["title"])
            if reads is not None and visitor.share.mode == "send" and visitor.name:
                held = readers_view(rid, raw, me=me, floor=floor, operator=operator)
                if held["tag"] != reads:
                    body["reads"] = held
        except rooms.NotFound:
            raise HTTPException(status_code=404, detail="link unavailable") from None
        except (template_secrets.RedactionUnavailable, template_secrets.SecretKeyUnavailable):
            raise HTTPException(
                status_code=503, detail="this room can't be shown right now — try again"
            ) from None
        except rooms.RoomError as e:
            raise HTTPException(status_code=e.status, detail=str(e)) from None
        return {
            **body,
            "title": title,
            "archived": raw["archived"] is not None,
            "members": members,
            "working": working,
        }

    @app.get("/api/public/room")
    async def public_room(visitor: Visitor = Depends(_view)) -> Response:  # noqa: B008
        """The room as the visitor sees it: its title, who is in it, which bots answer them, and
        whether they may write here now."""
        got = await asyncio.to_thread(_read, visitor, limit=1)
        send = visitor.share.mode == "send"
        return _no_store(
            JSONResponse(
                {
                    "title": got["title"],
                    "mode": visitor.share.mode,
                    "can_send": send and bool(visitor.name) and not got["archived"],
                    "name_required": send and not visitor.name,
                    "name": visitor.name,
                    "archived": got["archived"],
                    "last_seq": got["last_seq"],
                    "members": got["members"],
                    "working": got["working"],
                }
            )
        )

    @app.get("/api/public/room/messages")
    async def public_room_messages(
        after: int | None = None,
        before: int | None = None,
        limit: int = PAGE_DEFAULT,
        reads: str | None = None,
        visitor: Visitor = Depends(_view),  # noqa: B008
    ) -> Response:
        """A page of the room's messages from the link's first readable one on: after ``after``,
        or before ``before``, or the newest page. ``reads``: the tag of the receipts it holds;
        they come back only when they changed."""
        if after is not None and before is not None:
            raise HTTPException(status_code=422, detail="send after or before, not both")
        limit = max(1, min(rooms.PAGE_MAX, int(limit)))
        if reads is not None and not read_receipts.valid_tag(reads):
            raise HTTPException(status_code=422, detail="reads is the tag of an earlier answer")
        got = await asyncio.to_thread(
            _read, visitor, reads=reads, after=after, before=before, limit=limit
        )
        return _no_store(
            JSONResponse(
                {
                    "messages": got["messages"],
                    "withheld": got["withheld"],
                    "last_seq": got["last_seq"],
                    "through": got["through"],
                    "more_before": got["more_before"],
                    "working": got["working"],
                    **({"reads": got["reads"]} if "reads" in got else {}),
                }
            )
        )

    @app.post("/api/public/room/seen")
    async def public_room_seen(
        request: Request,
        visitor: Visitor = Depends(_send),  # noqa: B008
    ) -> Response:
        """``{seq}``: the visitor has seen the room up to there. It moves their OWN position under
        the link's fence, so an ended link moves nothing."""
        rid = _room_of(visitor)
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(status_code=422, detail="invalid JSON") from None
        seq = body.get("seq") if isinstance(body, dict) and set(body) == {"seq"} else None
        if type(seq) is not int or not 0 <= seq < 10**12:
            raise HTTPException(status_code=422, detail="send seq")
        share_id, name = visitor.share.share_id, visitor.name or ""

        def run() -> bool:
            with store.fence(share_id):
                live = store.active(share_id)
                if live is None or live.room_id != rid or live.mode != "send":
                    raise _Gone
                me = rooms.find_visitor(rid, share_id=share_id, name=name)
                if me is None:
                    me = rooms.visitor_member(
                        rid,
                        share_id=share_id,
                        name=name,
                        read_from=live.room_read_from,
                        cap=rooms.VISITOR_READERS_MAX,
                    )
                return rooms.mark_seen(rid, me["id"], seq)

        try:
            moved = await asyncio.get_running_loop().run_in_executor(_FENCE_POOL, run)
        except _Gone:
            raise HTTPException(status_code=404, detail="link unavailable") from None
        except rooms.RoomError as e:
            if e.status >= 500:
                raise HTTPException(status_code=e.status, detail=str(e)) from None
            moved = False  # archived, or enough readers are named already: not an error to a reader
        return _no_store(JSONResponse({"moved": moved}))

    @app.post("/api/public/room/messages")
    async def public_room_post(
        request: Request,
        visitor: Visitor = Depends(_send),  # noqa: B008
    ) -> Response:
        """A visitor writes in the room. ``to`` names bots by the handles the room view gave;
        ``@nick`` in the text addresses a bot too. Only bots that answer visitors take a turn:
        one picked in ``to`` that doesn't is refused (409), a mention of one is plain text.

        The answer acknowledges the message (``{seq, at}``), it is not the message: the reader
        shows it from its next read, shaped like every other one."""
        rid = _room_of(visitor)
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(status_code=422, detail="invalid JSON") from None
        if not isinstance(body, dict) or not set(body) <= {"text", "to", "client_key"}:
            raise HTTPException(status_code=422, detail="send text, to and client_key")
        to = body.get("to") or []
        if not isinstance(to, list) or not all(isinstance(t, str) for t in to):
            raise HTTPException(status_code=422, detail="to is a list of bots")
        share_id, name = visitor.share.share_id, visitor.name or ""

        def run() -> dict:
            with store.fence(share_id):
                live = store.active(share_id)
                if live is None or live.room_id != rid or live.mode != "send":
                    raise _Gone
                ids = _resolve(rid, to)
                rooms._text(body.get("text"))  # refuse an empty message before naming a member
                me = rooms.visitor_member(
                    rid, share_id=share_id, name=name, read_from=live.room_read_from
                )
                made = rooms.post(
                    rid,
                    body.get("text"),
                    to=ids,
                    author=me["id"],
                    client_key=body.get("client_key"),
                )
                return {"made": made, "me": me}

        try:
            got = await asyncio.get_running_loop().run_in_executor(_FENCE_POOL, run)
        except _Gone:
            raise HTTPException(status_code=404, detail="link unavailable") from None
        except template_secrets.SecretKeyUnavailable:
            raise HTTPException(
                status_code=503, detail="this room can't take messages right now — try again"
            ) from None
        except rooms.KeyReused:
            raise HTTPException(
                status_code=409, detail="that client_key was used for another message"
            ) from None
        except rooms.RoomError as e:
            raise HTTPException(status_code=e.status, detail=str(e)) from None
        if got["made"]["dispatches"]:
            rooms.poke()
        woke, skipped = await asyncio.to_thread(_woke, rid, got["made"], body.get("text"))
        message = got["made"]["message"]
        return _no_store(
            JSONResponse(
                {"message": {"seq": message["seq"], "at": message["ts"]}, "woke": woke,
                 "skipped": skipped},
                status_code=201,
            )
        )  # fmt: skip

    def _resolve(rid: str, handles: list[str]) -> list[str]:
        """Member ids for the handles a visitor picked; an unknown handle is refused."""
        if not handles:
            return []
        current = rooms.current_bots(rid)
        by_handle = {rooms_fed.handle(rid, mid): mid for mid in current}
        ids = []
        for h in handles:
            if h not in by_handle:
                raise rooms.RoomError("a bot picked in To is not in this room any more", 409)
            ids.append(by_handle[h])
        return ids

    def _woke(rid: str, made: dict, text: object) -> tuple[list[str], list[str]]:
        """The nicknames that took a turn, and the ``@names`` of bots that don't answer
        visitors (so the page can say why nothing happened)."""
        targets = {d["target"] for d in made["dispatches"]}
        room = rooms.get(rid)
        kinds = (rooms.BOT, rooms.PEER_BOT)
        bots = {
            m["id"]: m["nickname"]
            for m in room["members"]
            if m["kind"] in kinds and m["left"] is None
        }
        woke = [bots[t] for t in targets if t in bots]
        asked = rooms.mentions(text) if isinstance(text, str) else []
        by_key = {nick.casefold(): nick for nick in bots.values()}
        skipped = [by_key[k] for k in asked if k in by_key and by_key[k] not in woke]
        return sorted(woke), skipped
