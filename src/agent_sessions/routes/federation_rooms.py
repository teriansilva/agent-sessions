"""Rooms a paired instance invited this one into (#2594, #2527 P3): the RECEIVING side's
operator routes. The host's side (invite, end access) is in `routes/rooms.py`.

Every route needs an operator session; every write also CSRF (which carries the Origin check).
Reads are re-resolved once on a refusal; writes are sent exactly once, and a lost answer is
``504 peer_lost`` / ``504 timeout``, never "not sent" (`docs/invariants/federation.md`, *Every
receiving route, and its class*). Nothing of a room's messages is stored here.
"""

from __future__ import annotations

import asyncio
import re

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from ..federation import remote, room_remote, rooms_fed
from ..federation.service import Federation, FederationError
from . import federation as fed_routes

PREFIX = "/api/federation/remote-rooms"
ROOM = PREFIX + "/{peer_id}/{room_id}"
EVENTS = ROOM + "/events"
HISTORY = ROOM + "/history"
MESSAGES = ROOM + "/messages"
MESSAGE = MESSAGES + "/{client_key}"
LEAVE = ROOM + "/leave"

_KEY_RE = re.compile(r"\A[A-Za-z0-9_-]{8,64}\Z")
_HANDLE_RE = re.compile(r"\A[0-9a-f]{16}\Z")

_ROOM_DETAIL = {
    "no_grant": "this room is not shared with this instance",
    "peer_offline": "the instance that hosts this room is not connected",
    "unavailable": "the room can't be shown right now — try again",
    "conflict": "a bot you picked can't be addressed from here any more — pick again",
    "key_reused": "that message key was already used for another message",
    "too_large": "that message is too long to send to the host — split it",
}


def _json(body: dict, status: int = 200) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


def _read_error(exc: remote.ReadError) -> JSONResponse:
    if exc.code == "key_reused":
        return _json({"detail": _ROOM_DETAIL["key_reused"], "code": "key_reused"}, 409)
    err = fed_routes._read_error(exc)
    detail = _ROOM_DETAIL.get(err.code, err.detail)
    return _json({"detail": detail, "code": err.code}, err.status)


def _seq(raw: str | None) -> int | None:
    if raw is None or raw == "":
        return None
    if not raw.isascii() or not raw.isdigit() or len(raw) > 16:
        raise FederationError("invalid", "a cursor is a whole number")
    return int(raw)


def _limit(raw: str | None) -> int:
    value = _seq(raw)
    return 50 if value is None else max(1, min(rooms_fed.PAGE_MAX, value))


def register(app: FastAPI, *, federation: Federation, logged_in, csrf_guard) -> None:
    def guarded(fn, status: int = 200):
        async def run(*args, **kwargs):
            try:
                return _json(await fn(*args, **kwargs), status)
            except FederationError as exc:
                return _json({"detail": exc.detail, "code": exc.code}, exc.status)
            except remote.ReadError as exc:
                return _read_error(exc)

        return run

    @app.get(PREFIX, dependencies=[Depends(logged_in)])
    async def remote_rooms() -> JSONResponse:
        """The rooms paired instances invited this one into, as last listed. Opening the Rooms
        list reads each connected host's list again in the background."""

        async def run() -> dict:
            rows = await asyncio.to_thread(room_remote.listing, federation)
            for peer_id in {r["peer_id"] for r in rows if r["connected"]}:
                federation.refresh_remote_rooms_if_older(peer_id, room_remote.REFRESH_ON_VIEW_S)
            return {
                "rooms": rows,
                "unsupported": await asyncio.to_thread(room_remote.unsupported, federation),
            }

        return await guarded(run)()

    @app.get(EVENTS, dependencies=[Depends(logged_in)])
    async def remote_room_events(peer_id: str, room_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            qp = request.query_params
            return await room_remote.events(
                federation,
                peer_id,
                room_id,
                after=_seq(qp.get("after")),
                since=_seq(qp.get("since")),
                limit=_limit(qp.get("limit")),
            )

        return await guarded(run)()

    @app.get(HISTORY, dependencies=[Depends(logged_in)])
    async def remote_room_history(peer_id: str, room_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            qp = request.query_params
            return await room_remote.history(
                federation,
                peer_id,
                room_id,
                before=_seq(qp.get("before")),
                limit=_limit(qp.get("limit")),
            )

        return await guarded(run)()

    @app.get(MESSAGE, dependencies=[Depends(logged_in)])
    async def remote_room_message(peer_id: str, room_id: str, client_key: str) -> JSONResponse:
        """What became of one of this operator's posts, by its key: a READ."""

        async def run() -> dict:
            if not _KEY_RE.fullmatch(client_key):
                raise FederationError("invalid", "unknown message key")
            return await room_remote.post_status(federation, peer_id, room_id, client_key)

        return await guarded(run)()

    @app.post(MESSAGES, dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def remote_room_post(peer_id: str, room_id: str, request: Request) -> JSONResponse:
        """``{client_key, text, to?}``: a WRITE, sent once. ``client_key`` comes from the
        browser and is passed on unchanged; this instance never mints one."""

        async def run() -> dict:
            body = await fed_routes._body(request)
            if set(body) - {"client_key", "text", "to"}:
                raise FederationError("invalid", "unknown field")
            key, text, to = body.get("client_key"), body.get("text"), body.get("to", [])
            if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
                raise FederationError("invalid", "client_key is 8 to 64 letters, digits, - or _")
            if not isinstance(text, str) or not text.strip():
                raise FederationError("invalid", "text is required")
            if len(text) > rooms_fed.TEXT_MAX_CHARS:
                raise FederationError("too_large", _ROOM_DETAIL["too_large"], status=413)
            if (
                not isinstance(to, list)
                or len(to) > 20
                or not all(isinstance(h, str) and _HANDLE_RE.fullmatch(h) for h in to)
                or len(set(to)) != len(to)
            ):
                raise FederationError("invalid", "to is a list of bots, each once")
            return await room_remote.post(
                federation, peer_id, room_id, client_key=key, text=text, to=to
            )

        return await guarded(run, 201)()

    @app.post(LEAVE, dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def remote_room_leave(peer_id: str, room_id: str) -> JSONResponse:
        """Leave the room: a WRITE. Only the host's ``ok`` drops the list entry."""

        async def run() -> dict:
            return await room_remote.leave(federation, peer_id, room_id)

        return await guarded(run)()
