"""Rooms a paired instance invited this one into (#2594, #2527 P3): the RECEIVING side's
operator routes. The host's side (invite, end access) is in `routes/rooms.py`. This operator's
own bots in such a room (#2597, P4) run HERE (`room_bots`): ``…/bots``.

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

from .. import error_text, read_receipts, view_text
from ..error_text import said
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
#: How far this operator has read in it (#2866).
SEEN = ROOM + "/seen"
#: This operator's own bots in the room (#2597): they run on this instance.
BOTS = ROOM + "/bots"
BOT = BOTS + "/{bot_id}"

_KEY_RE = re.compile(r"\A[A-Za-z0-9_-]{8,64}\Z")
_HANDLE_RE = re.compile(r"\A[0-9a-f]{16}\Z")

_ROOM_DETAIL = error_text.Words(
    "errorsFederation.room.",
    {
        "no_grant": "this room is not shared with this instance",
        "peer_offline": "the instance that hosts this room is not connected",
        "unavailable": "the room can't be shown right now — try again",
        "conflict": "a bot you picked can't be addressed from here any more — pick again",
        "key_reused": "that message key was already used for another message",
        "too_large": "that message is too long to send to the host — split it",
    },
)
_BOT_DETAIL = error_text.Words(
    "errorsFederation.bot.",
    {
        "conflict": "the host refused: it allows no more of your bots here, or that name is taken",
        "key_reused": "that operation id was used for another bot",
        "refused": "the instance that hosts this room needs an update before it takes your bots",
    },
)


def _json(body: dict, status: int = 200) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


def _said_json(body: dict, status: int) -> JSONResponse:
    """A refusal in the reader's language (#2614 L2 F). Never a room's messages: those are
    their writers' own words and are sent as built."""
    return _json(view_text.localize(body), status)


def _read_error(exc: remote.ReadError) -> JSONResponse:
    if exc.code == "key_reused":
        return _said_json({"detail": _ROOM_DETAIL["key_reused"], "code": "key_reused"}, 409)
    err = fed_routes._read_error(exc)
    detail = _ROOM_DETAIL.get(err.code, err.detail)
    return _said_json({"detail": detail, "code": err.code}, err.status)


def _seq(raw: str | None) -> int | None:
    if raw is None or raw == "":
        return None
    if not raw.isascii() or not raw.isdigit() or len(raw) > 16:
        raise FederationError(
            "invalid",
            said("a cursor is a whole number", "errorsFederation.routeRooms.cursorWholeNumber"),
        )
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
                return _said_json({"detail": exc.detail, "code": exc.code}, exc.status)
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
            reads = qp.get("reads")
            if reads is not None and not read_receipts.valid_tag(reads):
                raise FederationError(
                    "invalid",
                    said(
                        "reads is the tag of an earlier answer",
                        "errorsFederation.common.readsTagEarlierAnswer",
                    ),
                )
            return await room_remote.events(
                federation,
                peer_id,
                room_id,
                after=_seq(qp.get("after")),
                since=_seq(qp.get("since")),
                limit=_limit(qp.get("limit")),
                reads=reads,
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
                raise FederationError(
                    "invalid",
                    said("unknown message key", "errorsFederation.routeRooms.unknownMessageKey"),
                )
            return await room_remote.post_status(federation, peer_id, room_id, client_key)

        return await guarded(run)()

    @app.post(MESSAGES, dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def remote_room_post(peer_id: str, room_id: str, request: Request) -> JSONResponse:
        """``{client_key, text, to?}``: a WRITE, sent once. ``client_key`` comes from the
        browser and is passed on unchanged; this instance never mints one."""

        async def run() -> dict:
            body = await fed_routes._body(request)
            if set(body) - {"client_key", "text", "to"}:
                raise FederationError(
                    "invalid", said("unknown field", "errorsFederation.common.unknownField")
                )
            key, text, to = body.get("client_key"), body.get("text"), body.get("to", [])
            if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
                raise FederationError(
                    "invalid",
                    said(
                        "client_key is 8 to 64 letters, digits, - or _",
                        "errorsFederation.routeRooms.clientKeyLettersDigits",
                    ),
                )
            if not isinstance(text, str) or not text.strip():
                raise FederationError(
                    "invalid", said("text is required", "errorsFederation.common.textRequired")
                )
            if len(text) > rooms_fed.TEXT_MAX_CHARS:
                raise FederationError("too_large", _ROOM_DETAIL["too_large"], status=413)
            if (
                not isinstance(to, list)
                or len(to) > 20
                or not all(isinstance(h, str) and _HANDLE_RE.fullmatch(h) for h in to)
                or len(set(to)) != len(to)
            ):
                raise FederationError(
                    "invalid",
                    said(
                        "to is a list of bots, each once",
                        "errorsFederation.routeRooms.listBotsEachOnce",
                    ),
                )
            return await room_remote.post(
                federation, peer_id, room_id, client_key=key, text=text, to=to
            )

        return await guarded(run, 201)()

    @app.post(SEEN, dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def remote_room_seen(peer_id: str, room_id: str, request: Request) -> JSONResponse:
        """``{seq}``: this operator has seen the room up to there. Told to the host, which moves
        the position forward only; ``supported`` is false for a host on an older build."""

        async def run() -> dict:
            body = await fed_routes._body(request)
            seq = body.get("seq")
            if set(body) != {"seq"} or type(seq) is not int or not 0 <= seq <= rooms_fed.SEQ_MAX:
                raise FederationError(
                    "invalid",
                    said("seq is a whole number", "errorsFederation.routeRooms.seqWholeNumber"),
                )
            return {"supported": await room_remote.seen(federation, peer_id, room_id, seq)}

        return await guarded(run)()

    @app.post(LEAVE, dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def remote_room_leave(peer_id: str, room_id: str) -> JSONResponse:
        """Leave the room: a WRITE. Only the host's ``ok`` drops the list entry."""

        async def run() -> dict:
            return await room_remote.leave(federation, peer_id, room_id)

        return await guarded(run)()

    def bot_error(exc: Exception) -> JSONResponse:
        from .. import rooms

        if isinstance(exc, rooms.RoomError):
            return _said_json({"detail": error_text.of(exc)}, exc.status)
        if isinstance(exc, remote.ReadError) and exc.code in _BOT_DETAIL:
            status = 409 if exc.code != "refused" else 501
            return _said_json({"detail": _BOT_DETAIL[exc.code], "code": exc.code}, status)
        if isinstance(exc, remote.ReadError):
            return _read_error(exc)
        raise exc

    @app.get(BOTS, dependencies=[Depends(logged_in)])
    async def remote_room_bots(peer_id: str, room_id: str) -> JSONResponse:
        """This operator's bots in the room (they run here), what became of the messages their
        host handed them, and how many the host allows (``None`` when it can't be asked now;
        ``host_needs_update`` when its build doesn't take bots)."""
        from .. import room_bots

        try:
            room_remote.check_ids(peer_id, room_id)
            mine = await asyncio.to_thread(room_bots.bots_of, peer_id, room_id)
            turns = await asyncio.to_thread(room_bots.recent, peer_id, room_id)
        except Exception as exc:  # noqa: BLE001
            return bot_error(exc)
        allowed, needs_update = None, peer_id in federation.room_bots_unsupported
        if not needs_update:
            try:
                work = await room_remote.read(federation, peer_id, room_id, "room.bot_work", {})
                if isinstance(work.get("allowed"), int) and 0 <= work["allowed"] <= 3:
                    allowed = work["allowed"]
            except remote.ReadError as exc:
                if exc.code == "refused":  # an older build: not asked again on this connection
                    federation.room_bots_unsupported.add(peer_id)
                    needs_update = True
        return _json(
            {"allowed": allowed, "host_needs_update": needs_update, "bots": mine, "turns": turns}
        )

    @app.post(BOTS, dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def remote_room_add_bot(peer_id: str, room_id: str, request: Request) -> JSONResponse:
        """Add one of this operator's bots to the room: record it, join it on the host (a WRITE,
        sent once), create its API session HERE (always asking before a tool), bind the two.
        ``operation_id`` (a UUID) finds the same bot on a repeat, which completes what is left."""
        import uuid as _uuid

        from .. import room_bots, rooms, structured_runtime
        from . import rooms as room_routes

        try:
            room_remote.check_ids(peer_id, room_id)
            body = await fed_routes._body(request)
            allowed_keys = {
                "operation_id", "nickname", "engine", "specialist", "cwd", "answers_to",
                "guardrails",
            }  # fmt: skip
            if set(body) - allowed_keys:
                raise rooms.RoomError(said("unknown field", "errorsFederation.common.unknownField"))
            if await asyncio.to_thread(federation.store.get_remote_room, peer_id, room_id) is None:
                raise remote.ReadError("no_grant")
            op = body.get("operation_id") or str(_uuid.uuid4())
            nick = rooms.check_nick(body.get("nickname"))
            cwd = await asyncio.to_thread(room_routes._folder, body.get("cwd"))
            engine, model, effort, specialist, label = await asyncio.to_thread(
                room_routes._launch_of, body
            )
            bot = await asyncio.to_thread(
                lambda: room_bots.reserve(
                    peer_id, room_id, op=op, nick=nick, engine=engine, cwd=cwd,
                    answers_to=body.get("answers_to") or rooms.ONLY_ME, specialist=label,
                    guardrails=body.get("guardrails"),
                )
            )  # fmt: skip
            if bot["handle"] is None:
                if peer_id in federation.room_bots_unsupported:
                    await asyncio.to_thread(room_bots.forget, bot["id"])
                    raise remote.ReadError("refused")
                try:
                    out = await room_remote.write(
                        federation, peer_id, room_id, "room.bot_join",
                        {"client_key": room_bots.key_of(op), "nickname": nick,
                         "answers_to": bot["answers_to"]},
                    )  # fmt: skip
                except remote.ReadError as exc:
                    if exc.code == "refused":
                        federation.room_bots_unsupported.add(peer_id)
                    if exc.code in ("no_grant", "conflict", "key_reused", "refused"):
                        await asyncio.to_thread(room_bots.forget, bot["id"])
                    raise  # a lost answer keeps the bot: the same request (or the loop) finishes
                bot = await asyncio.to_thread(room_bots.joined, bot["id"], out.get("bot"))
            if bot["session_key"] is None:
                try:
                    snap = await structured_runtime.create_session(
                        engine, cwd, operation_id=bot["id"], model=model, effort=effort,
                        bypass=False, specialist=specialist,
                    )  # fmt: skip
                except structured_runtime.StructuredError as exc:
                    return _json({"detail": str(exc.detail), "bot": bot}, exc.status)
                bot = await asyncio.to_thread(room_bots.bind, bot["id"], snap["session_key"])
        except Exception as exc:  # noqa: BLE001
            return bot_error(exc)
        room_bots.poke(peer_id)
        return _json(bot, 201)

    @app.patch(BOT, dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def remote_room_patch_bot(
        peer_id: str, room_id: str, bot_id: str, request: Request
    ) -> JSONResponse:
        """``{answers_to}``: who may start this bot's turns. Decided HERE, inside its session's
        write fence; the host's copy follows with the next pass. ``{guardrails}`` (#2605): its
        own guardrails, kept here; the host never hears of them."""
        from .. import room_bots, rooms

        try:
            body = await fed_routes._body(request)
            if set(body) not in ({"answers_to"}, {"guardrails"}):
                raise rooms.RoomError(
                    said(
                        "{answers_to} or {guardrails} is required",
                        "errorsFederation.routeRooms.answersGuardrailsRequired",
                    )
                )
            cur = await asyncio.to_thread(room_bots.get, bot_id)
            if (cur["peer_id"], cur["room_id"]) != (peer_id, room_id):
                raise rooms.NotFound("bot")
            if "guardrails" in body:
                out = await asyncio.to_thread(room_bots.set_guardrails, bot_id, body["guardrails"])
                return _json(out)
            out = await asyncio.to_thread(room_bots.set_answers, bot_id, body["answers_to"])
        except Exception as exc:  # noqa: BLE001
            return bot_error(exc)
        room_bots.poke(peer_id)
        return _json(out)

    @app.delete(BOT, dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def remote_room_remove_bot(peer_id: str, room_id: str, bot_id: str) -> JSONResponse:
        """Take this operator's bot out of the room. Its session stays here, with its history;
        the host is told with the next pass."""
        from .. import room_bots, rooms

        try:
            cur = await asyncio.to_thread(room_bots.get, bot_id)
            if (cur["peer_id"], cur["room_id"]) != (peer_id, room_id):
                raise rooms.NotFound("bot")
            out = await asyncio.to_thread(room_bots.remove, bot_id)
        except Exception as exc:  # noqa: BLE001
            return bot_error(exc)
        room_bots.poke(peer_id)
        return _json(out)
