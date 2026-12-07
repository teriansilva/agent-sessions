"""Rooms (#2527 P1): the operator's routes. The contract is `docs/invariants/rooms.md`."""

from __future__ import annotations

import asyncio
import uuid

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import rooms

PREFIX = "/api/rooms"
ROOM = PREFIX + "/{rid}"
MESSAGES = ROOM + "/messages"
BOTS = ROOM + "/bots"
BOT = BOTS + "/{mid}"
DISPATCH = ROOM + "/dispatches/{did}"

_NO_STORE = {"Cache-Control": "no-store"}


def _json(body: dict, status: int = 200) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers=_NO_STORE)


def _fail(e: rooms.RoomError) -> JSONResponse:
    return _json({"detail": str(e)}, e.status)


async def _body(request: Request, allowed: set[str]) -> dict | None:
    try:
        body = await request.json()
    except ValueError:
        return None
    if not isinstance(body, dict) or set(body) - allowed:
        return None
    return body


def _int(raw: str | None) -> int | None:
    if raw is None or raw == "":
        return None
    if not raw.isdigit() or len(raw) > 12:
        raise rooms.RoomError("a sequence number is a whole number")
    return int(raw)


def _folder(cwd: object) -> str:
    """The folder a bot's session starts in: the same boundary a new session's folder has."""
    from .. import fsbrowse, prefs, project_dirs

    if not isinstance(cwd, str) or not fsbrowse.is_browsable_dir(cwd):
        raise rooms.RoomError("that folder does not exist or is outside your home directory")
    roots, exclusions = project_dirs.effective_roots(), prefs.get_folder_exclusions()
    if not project_dirs.in_scope(cwd, roots=roots, exclusions=exclusions):
        raise rooms.RoomError("that folder is outside your project folders")
    return cwd


def _launch_of(
    body: dict,
) -> tuple[str, str | None, str | None, tuple[str, int] | None, dict | None]:
    """``(engine, model, effort, specialist, specialist_label)`` for a new bot. With a specialist
    the agent, model and effort are its pinned version's own; the room rebuilds nothing."""
    from .. import specialist_launch, specialists_store, structured_runtime

    raw = body.get("specialist")
    if raw is not None:
        if not isinstance(raw, dict) or set(raw) != {"id", "version"}:
            raise rooms.RoomError("specialist must be {id, version}")
        try:
            parsed = specialist_launch.parse(raw["id"], raw["version"])
        except specialist_launch.Refused as exc:
            raise rooms.RoomError(str(exc.detail)) from None
        if parsed is None:
            raise rooms.RoomError("specialist must be {id, version}")
        try:
            v = specialists_store.version(*parsed)
        except specialists_store.StoreError as exc:
            raise rooms.RoomError(str(exc), status=exc.status) from None
        engine, model, effort = v["engine"], v.get("model"), v.get("effort")
        label = {"id": parsed[0], "version": parsed[1], "title": v.get("title") or parsed[0]}
    else:
        engine, model, effort, parsed, label = body.get("engine"), None, None, None, None
    if not isinstance(engine, str) or not engine:
        raise rooms.RoomError("pick a specialist or an API agent")
    d = structured_runtime.describe(engine)
    if d.runtime != "api":
        raise rooms.RoomError("a bot runs on an API agent; a terminal agent can't be one")
    if not d.ready:
        raise rooms.RoomError(d.reason or "that agent can't start right now", status=409)
    return engine, model, effort, parsed, label


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get(PREFIX)
    async def rooms_list(request: Request, _user: str = Depends(logged_in)) -> JSONResponse:
        q = request.query_params.get("q", "")[:200]
        archived = request.query_params.get("archived") == "1"
        try:
            out = await asyncio.to_thread(rooms.list_rooms, archived=archived, q=q)
        except rooms.RoomError as e:
            return _fail(e)
        return _json({"rooms": out})

    @app.post(PREFIX)
    async def rooms_create(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _body(request, {"title"})
        if body is None:
            return _json({"detail": "{title} is required"}, 422)
        try:
            return _json(await asyncio.to_thread(rooms.create, body.get("title")), 201)
        except rooms.RoomError as e:
            return _fail(e)

    @app.get(ROOM)
    async def rooms_get(rid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        try:
            room = await asyncio.to_thread(rooms.get, rid)
            room["dispatches"] = await asyncio.to_thread(rooms.open_dispatches, rid)
        except rooms.RoomError as e:
            return _fail(e)
        return _json(room)

    @app.patch(ROOM)
    async def rooms_patch(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _body(request, {"title", "archived"})
        if not body:
            return _json({"detail": "{title?, archived?} is required"}, 422)
        try:
            out = None
            if "title" in body:
                out = await asyncio.to_thread(rooms.rename, rid, body["title"])
            if "archived" in body:
                if not isinstance(body["archived"], bool):
                    return _json({"detail": "archived is true or false"}, 422)
                out = await asyncio.to_thread(rooms.set_archived, rid, body["archived"])
        except rooms.RoomError as e:
            return _fail(e)
        return _json(out)

    @app.delete(ROOM)
    async def rooms_delete(
        rid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            await asyncio.to_thread(rooms.delete, rid)
        except rooms.RoomError as e:
            return _fail(e)
        return _json({"deleted": True})

    @app.get(MESSAGES)
    async def rooms_messages(
        rid: str, request: Request, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        qp = request.query_params
        try:
            limit = _int(qp.get("limit")) or 50
            out = await asyncio.to_thread(
                rooms.page, rid, before=_int(qp.get("before")), after=_int(qp.get("after")),
                limit=limit,
            )  # fmt: skip
            out["open"] = await asyncio.to_thread(rooms.open_dispatches, rid)
        except rooms.RoomError as e:
            return _fail(e)
        return _json(out)

    @app.post(MESSAGES)
    async def rooms_post(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _body(request, {"text"})
        if body is None:
            return _json({"detail": "{text} is required"}, 422)
        try:
            out = await asyncio.to_thread(rooms.post, rid, body.get("text"))
        except rooms.RoomError as e:
            return _fail(e)
        if out["dispatches"]:
            rooms.poke()  # the answer never waits for a submit
        return _json(out, 201)

    @app.post(BOTS)
    async def rooms_add_bot(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Add a bot: record it, create its API session, bind the two. ``operation_id`` (the
        caller's UUID) finds the same bot on a repeated request; the member's id is the server's
        and is the session's creation id, so no caller picks which session becomes a bot.
        Permission prompts are on (#2527: `ask` only until approved)."""
        from .. import structured_runtime

        body = await _body(
            request, {"operation_id", "nickname", "engine", "specialist", "cwd", "answers_to"}
        )
        if body is None:
            return _json({"detail": "{nickname, cwd, engine | specialist} is required"}, 422)
        op = body.get("operation_id") or str(uuid.uuid4())
        try:
            nick = rooms.check_nick(body.get("nickname"))
            cwd = await asyncio.to_thread(_folder, body.get("cwd"))
            engine, model, effort, specialist, label = await asyncio.to_thread(_launch_of, body)
            member = await asyncio.to_thread(
                lambda: rooms.reserve_bot(
                    rid, op=op, nick=nick, engine=engine, cwd=cwd,
                    answers_to=body.get("answers_to") or rooms.EVERYONE, specialist=label,
                )
            )  # fmt: skip
        except rooms.RoomError as e:
            return _fail(e)
        if member["session_key"] is None:
            try:
                snap = await structured_runtime.create_session(
                    engine,
                    cwd,
                    operation_id=member["id"],
                    model=model,
                    effort=effort,
                    bypass=False,
                    specialist=specialist,
                )
            except structured_runtime.StructuredError as exc:
                # The bot stays recorded without a session: the same request completes it, and
                # it can be removed. Nothing can address it meanwhile.
                return _json({"detail": str(exc.detail), "member": member}, exc.status)
            try:
                member = await asyncio.to_thread(
                    rooms.bind_session, member["id"], snap["session_key"]
                )
            except rooms.RoomError as e:
                return _fail(e)
        return _json(member, 201)

    @app.patch(BOT)
    async def rooms_patch_bot(
        rid: str,
        mid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _body(request, {"answers_to"})
        if not body:
            return _json({"detail": "{answers_to} is required"}, 422)
        try:
            out = await asyncio.to_thread(rooms.set_answers_to, rid, mid, body["answers_to"])
        except rooms.RoomError as e:
            return _fail(e)
        return _json(out)

    @app.delete(BOT)
    async def rooms_remove_bot(
        rid: str, mid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            out = await asyncio.to_thread(rooms.remove_bot, rid, mid)
        except rooms.RoomError as e:
            return _fail(e)
        return _json(out)

    @app.post(DISPATCH + "/send-again")
    async def rooms_send_again(
        rid: str, did: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            return _json(await rooms.send_again(rid, did))
        except rooms.RoomError as e:
            return _fail(e)

    @app.post(DISPATCH + "/check")
    async def rooms_check(
        rid: str, did: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            return _json(await rooms.check_again(rid, did))
        except rooms.RoomError as e:
            return _fail(e)
