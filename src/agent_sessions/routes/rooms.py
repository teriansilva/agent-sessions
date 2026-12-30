"""Rooms (#2527 P1): the operator's routes. The contract is `docs/invariants/rooms.md`."""

from __future__ import annotations

import asyncio
import uuid

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import error_text, read_receipts, rooms, shares, view_text
from ..error_text import said
from ..federation import grants as fed_grants
from ..federation import rooms_fed
from ..federation import store as fed_store

PREFIX = "/api/rooms"
ROOM = PREFIX + "/{rid}"
MESSAGES = ROOM + "/messages"
#: How far the operator has read (#2866).
SEEN = ROOM + "/seen"
BOTS = ROOM + "/bots"
BOT = BOTS + "/{mid}"
DISPATCH = ROOM + "/dispatches/{did}"
#: People on paired instances (#2594): who can be invited, invite, end one's access.
PEERS = ROOM + "/peers"
PEER_END = PEERS + "/{grant_id}/end"
#: How many of its own bots a member on a paired instance may bring (#2597).
PEER_BOTS = PEERS + "/{grant_id}/bots"

_NO_STORE = {"Cache-Control": "no-store"}


def _json(body: dict, status: int = 200) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers=_NO_STORE)


def _said_json(body: dict, status: int) -> JSONResponse:
    """A refusal in the reader's language (#2614 L2 F). Never a room's messages or a bot's
    reply: those are their writers' own words and are sent as built."""
    return _json(view_text.localize(body), status)


def _fail(e: rooms.RoomError) -> JSONResponse:
    return _said_json({"detail": error_text.of(e)}, e.status)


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
        raise rooms.RoomError(
            said(
                "a sequence number is a whole number",
                "errorsShares.roomsRoute.sequenceNumberWholeNumber",
            )
        )
    return int(raw)


def _folder(cwd: object) -> str:
    """The folder a bot's session starts in: the same boundary a new session's folder has."""
    from .. import fsbrowse, prefs, project_dirs

    if not isinstance(cwd, str) or not fsbrowse.is_browsable_dir(cwd):
        raise rooms.RoomError(
            said(
                "that folder does not exist or is outside your home directory",
                "errorsShares.roomsRoute.folderMissingOrOutsideHome",
            )
        )
    roots, exclusions = project_dirs.effective_roots(), prefs.get_folder_exclusions()
    if not project_dirs.in_scope(cwd, roots=roots, exclusions=exclusions):
        raise rooms.RoomError(
            said(
                "that folder is outside your project folders",
                "errorsShares.roomsRoute.folderOutsideProjects",
            )
        )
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
            raise rooms.RoomError(
                said(
                    "specialist must be {id, version}",
                    "errorsShares.roomsRoute.specialistIdVersion",
                )
            )
        try:
            parsed = specialist_launch.parse(raw["id"], raw["version"])
        except specialist_launch.Refused as exc:
            raise rooms.RoomError(error_text.of(exc)) from None
        if parsed is None:
            raise rooms.RoomError(
                said(
                    "specialist must be {id, version}",
                    "errorsShares.roomsRoute.specialistIdVersion",
                )
            )
        try:
            v = specialists_store.version(*parsed)
        except specialists_store.StoreError as exc:
            raise rooms.RoomError(error_text.of(exc), status=exc.status) from None
        engine, model, effort = v["engine"], v.get("model"), v.get("effort")
        label = {"id": parsed[0], "version": parsed[1], "title": v.get("title") or parsed[0]}
    else:
        engine, model, effort, parsed, label = body.get("engine"), None, None, None, None
    if not isinstance(engine, str) or not engine:
        raise rooms.RoomError(
            said(
                "pick a specialist or an API agent",
                "errorsShares.roomsRoute.pickSpecialistApiAgent",
            )
        )
    d = structured_runtime.describe(engine)
    if d.runtime != "api":
        raise rooms.RoomError(
            said(
                "a bot runs on an API agent; a terminal agent can't be one",
                "errorsShares.roomsRoute.botNeedsApiAgent",
            )
        )
    if not d.ready:
        raise rooms.RoomError(
            d.reason
            or said("that agent can't start right now", "errorsShares.roomsRoute.agentCannotStart"),
            status=409,
        )
    return engine, model, effort, parsed, label


def _can_skip(engine: str) -> bool:
    """Whether ``engine``'s adapter maps "skip permission prompts" at all (asked of the manifest,
    as every other consented bypass is)."""
    from .. import engines
    from ..plugins import kinds

    m = engines.manifest_of(engine)
    return m is not None and m.api is not None and m.api.kind in kinds.API_BYPASS_KINDS


def _skip_op(member_id: str) -> str:
    """The permission change's id, derived from the bot: a repeated request is the same change."""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"agent-sessions:room-bot-skip:{member_id}"))


def _skips_now(member: dict) -> dict:
    """``member`` with ``skip_approvals`` as its SESSION says it now: true, false, or None when
    the session can't be read. A bot without a session yet keeps the owner's recorded choice.
    Blocking."""
    from .. import session_driver

    key = member.get("session_key")
    if member.get("kind") != rooms.BOT or not key or member.get("left") is not None:
        return member
    try:
        member["skip_approvals"] = session_driver.bypass_now(key)
    except Exception:  # noqa: BLE001 — unknown is said, never shown as "asks first"
        member["skip_approvals"] = None
    return member


async def _as_shown(room: dict) -> dict:
    """A room as EVERY response shows it: each bot's ``skip_approvals`` is what its session says
    now, never the choice recorded when it was added. A response the page installs as the room
    (rename, archive, restore) must not put "asks first" back on a bot that skips (#2546)."""
    await asyncio.to_thread(lambda: [_skips_now(m) for m in room.get("members", [])])
    # People on paired instances (#2594): each one's access as federation.db says NOW.
    await asyncio.to_thread(rooms_fed.shown, fed_store.Store(), room)
    return room


def _roster(room: dict) -> str:
    """The tag of what a room's page shows beside its messages: who is in it (with each peer's
    access and presence now), its title, guardrails and archive state. Bots join and people come
    and go without a message, so the page's poll carries this and re-reads the room when it moves.
    Reads no session: a bot's ``skip_approvals`` is left out. Blocking."""
    rooms_fed.shown(fed_store.Store(), room)
    members = [{k: v for k, v in m.items() if k != "skip_approvals"} for m in room["members"]]
    return read_receipts.tag_of([members, room["title"], room["guardrails"], room["archived"]])


def _operator_here(rid: str, room: dict | None = None) -> None:
    """The host operator is looking at the room: peers see them as here (display only)."""
    members = room["members"] if room else rooms.get(rid)["members"]
    me = next((m for m in members if m["kind"] == rooms.OPERATOR and m["left"] is None), None)
    if me is not None:
        rooms_fed.touch(rid, me["id"])


def _hint(request: Request, peers: list[str]) -> None:
    """Tell the paired instances that run a bot a message addressed that they have work."""
    fed = getattr(request.app.state, "federation", None)
    for peer_id in peers or ():
        if fed is not None:
            fed.notify_room_changed(peer_id)


def _grant_fail(e: fed_grants.GrantError) -> JSONResponse:
    return _said_json({"detail": e.detail, "code": e.code}, e.status)


async def _switch_to_skip(member: dict, user: str) -> None:
    """Turn "skip approvals" on for this bot's session through the operator's own path
    (`structured_runtime.enable_bypass`: it contains the running worker; the bot's next turn
    resumes the conversation). A session that already skips is left as it is.

    The grant (#2527): the operator's own approving comments, issue 2527 comment 153259 (per
    bot, the owner's choice, off unless chosen) and comment 154537 (one-way for now; the off
    switch is #2570)."""
    from .. import session_driver, structured_runtime

    key = member["session_key"]
    if await asyncio.to_thread(session_driver.bypass_now, key):
        return
    await structured_runtime.enable_bypass(key, operation_id=_skip_op(member["id"]), user=user)


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get(PREFIX)
    async def rooms_list(request: Request, _user: str = Depends(logged_in)) -> JSONResponse:
        q = request.query_params.get("q", "")[:200]
        archived = request.query_params.get("archived") == "1"
        try:
            out = await asyncio.to_thread(rooms.list_rooms, archived=archived, q=q)
        except rooms.RoomError as e:
            return _fail(e)
        for room in out:
            await _as_shown(room)
        return _json({"rooms": out})

    @app.post(PREFIX)
    async def rooms_create(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _body(request, {"title"})
        if body is None:
            return _said_json(
                {"detail": said("{title} is required", "errorsShares.roomsRoute.titleRequired")},
                422,
            )
        try:
            return _json(
                await _as_shown(await asyncio.to_thread(rooms.create, body.get("title"))), 201
            )
        except rooms.RoomError as e:
            return _fail(e)

    @app.get(ROOM)
    async def rooms_get(rid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        try:
            room = await asyncio.to_thread(rooms.get, rid)
            room["roster"] = await asyncio.to_thread(_roster, room)
            room["dispatches"] = await asyncio.to_thread(rooms.open_dispatches, rid)
        except rooms.RoomError as e:
            return _fail(e)
        _operator_here(rid, room)
        return _json(await _as_shown(room))

    @app.patch(ROOM)
    async def rooms_patch(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _body(request, {"title", "archived", "guardrails", "send_now"})
        if not body:
            return _said_json(
                {
                    "detail": said(
                        "{title?, archived?, guardrails?, send_now?} is required",
                        "errorsShares.roomsRoute.patchFieldsRequired",
                    )
                },
                422,
            )
        try:
            out = None
            if "title" in body:
                out = await asyncio.to_thread(rooms.rename, rid, body["title"])
            if "guardrails" in body:
                # Every bot in the room reads them with its next turn (#2605).
                out = await asyncio.to_thread(rooms.set_guardrails, rid, body["guardrails"])
            if "send_now" in body:
                out = await asyncio.to_thread(rooms.set_send_now, rid, body["send_now"])
            if "archived" in body:
                if not isinstance(body["archived"], bool):
                    return _said_json(
                        {
                            "detail": said(
                                "archived is true or false",
                                "errorsShares.roomsRoute.archivedTrueFalse",
                            )
                        },
                        422,
                    )
                if body["archived"]:
                    # Its public links end first (#2527 P5), or the room is not archived: the
                    # same fail-closed rule as a session's (`shares.room_archiving`, 503).
                    async with shares.room_archiving(rid):
                        out = rooms.set_archived(rid, True)
                else:
                    out = await asyncio.to_thread(rooms.set_archived, rid, False)
                if body["archived"]:
                    # Every peer's access to it ends (#2594): an archived room is read-only for
                    # its host and closed to everyone else.
                    await asyncio.to_thread(rooms_fed.end_for_room, fed_store.Store(), rid)
                    out = await asyncio.to_thread(rooms.get, rid)
        except rooms.RoomError as e:
            return _fail(e)
        return _json(await _as_shown(out))

    @app.delete(ROOM)
    async def rooms_delete(
        rid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            await asyncio.to_thread(rooms.delete, rid)
        except rooms.RoomError as e:
            return _fail(e)
        await asyncio.to_thread(rooms_fed.end_for_room, fed_store.Store(), rid)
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
            room = await asyncio.to_thread(rooms.get, rid)
            _operator_here(rid, room)
            held = qp.get("roster")
            if held is not None:
                # Who is in the room, only as a tag and only when it is not the one the page holds.
                roster = await asyncio.to_thread(_roster, room)
                if roster != held:
                    out["roster"] = roster
            known = qp.get("reads")
            if known is not None:
                # Who has read how far (#2866), only when it is not the block the page holds.
                reads = read_receipts.block(await asyncio.to_thread(rooms.room_readers, rid))
                if reads["tag"] != known:
                    out["reads"] = reads
        except rooms.RoomError as e:
            return _fail(e)
        return _json(out)

    @app.post(SEEN)
    async def rooms_seen(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """The operator has seen the room up to ``seq`` (the page had it on screen)."""
        body = await _body(request, {"seq"})
        seq = body.get("seq") if body else None
        if type(seq) is not int or not 0 <= seq < 10**12:
            return _said_json(
                {"detail": said("{seq} is required", "errorsShares.roomsRoute.seqRequired")}, 422
            )

        def run() -> bool:
            members = rooms.get(rid)["members"]
            me = next((m for m in members if m["kind"] == rooms.OPERATOR), None)
            return me is not None and rooms.mark_seen(rid, me["id"], seq)

        try:
            return _json({"moved": await asyncio.to_thread(run)})
        except rooms.RoomError as e:
            return _fail(e)

    @app.post(MESSAGES)
    async def rooms_post(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _body(request, {"text", "to", "attachments"})
        if body is None:
            return _said_json(
                {"detail": said("{text} is required", "errorsShares.roomsRoute.textRequired")}, 422
            )
        try:
            out = await asyncio.to_thread(
                lambda: rooms.post(
                    rid,
                    body.get("text", ""),
                    to=body.get("to"),
                    attachments=body.get("attachments"),
                )
            )
        except rooms.RoomError as e:
            return _fail(e)
        if out["dispatches"]:
            rooms.poke()  # the answer never waits for a submit
            _hint(request, out.pop("peers", []))
        out.pop("peers", None)
        return _json(out, 201)

    @app.post(BOTS)
    async def rooms_add_bot(
        rid: str,
        request: Request,
        user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Add a bot: record it, create its API session, bind the two. ``operation_id`` (the
        caller's UUID) finds the same bot on a repeated request; the member's id is the server's
        and is the session's creation id, so no caller picks which session becomes a bot.

        ``skip_approvals`` (#2527, a real boolean, absent = false): the owner's choice that this
        bot runs its tools without asking. The session is created guarded like every other and
        then switched through the operator's own path, so a bot whose switch fails is a bot that
        asks; the same request tries the switch again."""
        from .. import structured_runtime

        body = await _body(
            request,
            {"operation_id", "nickname", "engine", "specialist", "cwd", "answers_to",
             "skip_approvals", "guardrails"},
        )  # fmt: skip
        if body is None:
            return _said_json(
                {
                    "detail": said(
                        "{nickname, cwd, engine | specialist} is required",
                        "errorsShares.roomsRoute.botFieldsRequired",
                    )
                },
                422,
            )
        op = body.get("operation_id") or str(uuid.uuid4())
        skip = body.get("skip_approvals", False)
        if not isinstance(skip, bool):
            return _said_json(
                {
                    "detail": said(
                        "skip_approvals must be true or false",
                        "errorsShares.rooms.skipApprovalsTrueFalse",
                    )
                },
                422,
            )
        try:
            nick = rooms.check_nick(body.get("nickname"))
            cwd = await asyncio.to_thread(_folder, body.get("cwd"))
            engine, model, effort, specialist, label = await asyncio.to_thread(_launch_of, body)
            if skip and not await asyncio.to_thread(_can_skip, engine):
                raise rooms.RoomError(
                    said(
                        "that agent can't skip approvals; add it asking first",
                        "errorsShares.roomsRoute.cannotSkipApprovalsAdd",
                    )
                )
            member = await asyncio.to_thread(
                lambda: rooms.reserve_bot(
                    rid, op=op, nick=nick, engine=engine, cwd=cwd,
                    answers_to=body.get("answers_to") or rooms.EVERYONE, specialist=label,
                    skip=skip, guardrails=body.get("guardrails"),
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
        if skip:
            try:
                await _switch_to_skip(member, user)
            except structured_runtime.StructuredError as exc:
                # The bot is in the room and ASKS: the same request tries the switch again.
                return _said_json(
                    {
                        "detail": said(
                            f"The bot was added, but skip approvals is not on: {exc.detail}",
                            "errorsShares.roomsRoute.addedSkipNotOn",
                            detail=str(exc.detail),
                        ),
                        "member": await asyncio.to_thread(_skips_now, member),
                    },
                    exc.status,
                )
        return _json(await asyncio.to_thread(_skips_now, member), 201)

    @app.patch(BOT)
    async def rooms_patch_bot(
        rid: str,
        mid: str,
        request: Request,
        user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """``answers_to``, and/or ``skip_approvals: true`` (#2527): the owner turns "skip
        approvals" on for a bot already in the room. It is the session's own one-way switch, so
        ``false`` is refused: a bot that should ask again is removed and added again. And
        ``guardrails`` (#2605): the bot's own."""
        from .. import structured_runtime

        body = await _body(request, {"answers_to", "skip_approvals", "guardrails"})
        if not body:
            return _said_json(
                {
                    "detail": said(
                        "{answers_to | skip_approvals | guardrails} is required",
                        "errorsShares.roomsRoute.botPatchFieldsRequired",
                    )
                },
                422,
            )
        if "skip_approvals" in body and body["skip_approvals"] is not True:
            return _said_json(
                {
                    "detail": said(
                        "skip approvals can only be turned on; to make a bot ask again,"
                        " remove it and add it again",
                        "errorsShares.roomsRoute.skipOnlyOn",
                    )
                },
                422,
            )
        try:
            if "answers_to" in body:
                out = await asyncio.to_thread(rooms.set_answers_to, rid, mid, body["answers_to"])
            else:
                out = await asyncio.to_thread(rooms.bot, rid, mid)
            if "guardrails" in body:
                # Its own (#2605): its next turn carries them.
                out = await asyncio.to_thread(
                    rooms.set_bot_guardrails, rid, mid, body["guardrails"]
                )
            if body.get("skip_approvals"):
                if out.get("left") is not None:
                    raise rooms.RoomError(
                        said("this bot left the room", "errorsShares.rooms.botLeftRoom"), status=409
                    )
                if not out.get("session_key"):
                    raise rooms.RoomError(
                        said(
                            "this bot has no session yet", "errorsShares.roomsRoute.botSessionYet"
                        ),
                        status=409,
                    )
                if not await asyncio.to_thread(_can_skip, out["engine"]):
                    raise rooms.RoomError(
                        said(
                            "that agent can't skip approvals",
                            "errorsShares.roomsRoute.cannotSkipApprovals",
                        )
                    )
                try:
                    await _switch_to_skip(out, user)
                except structured_runtime.StructuredError as exc:
                    return _json({"detail": str(exc.detail)}, exc.status)
        except rooms.RoomError as e:
            return _fail(e)
        return _json(await asyncio.to_thread(_skips_now, out))

    @app.delete(BOT)
    async def rooms_remove_bot(
        rid: str, mid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            out = await asyncio.to_thread(rooms.remove_bot, rid, mid)
        except rooms.NotFound:
            try:
                # A paired instance's own bot (#2597): this instance's operator removes it.
                out = await asyncio.to_thread(rooms.remove_peer_bot, rid, mid)
            except rooms.RoomError as e:
                return _fail(e)
        except rooms.RoomError as e:
            return _fail(e)
        return _json(await asyncio.to_thread(_skips_now, out))

    @app.get(PEERS)
    async def rooms_peer_candidates(rid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        """Who Invite a peer offers: the trusted paired instances, each with whether it is in
        this room now, and the end dates the dialog may offer."""

        def load() -> dict:
            room = rooms.get(rid)
            inside = {
                m.get("peer_id")
                for m in room["members"]
                if m["kind"] == rooms.PEER and m["left"] is None
            }
            peers = [p for p in fed_store.Store().list_peers() if p.trusted]
            return {
                "peers": [
                    {"peer_id": p.peer_id, "name": p.name, "in_room": p.peer_id in inside}
                    for p in sorted(peers, key=lambda p: p.name.casefold())
                ],
                "earlier_messages": room["last_seq"],
                "expires_in_choices": list(rooms_fed.EXPIRY_CHOICES_S),
                "default_expires_in": rooms_fed.DEFAULT_EXPIRY_S,
                "bots_choices": list(rooms_fed.BOTS_CHOICES),
            }

        try:
            return _json(await asyncio.to_thread(load))
        except rooms.RoomError as e:
            return _fail(e)
        except fed_store.StoreError as e:
            return _said_json({"detail": error_text.of(e)}, e.status)

    @app.post(PEERS)
    async def rooms_invite_peer(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Invite a paired instance into the room (#2594): ``{peer_id, expires_in?, history?,
        bots?}``. ``history`` (a real boolean, absent = false): it also reads the earlier
        messages. ``bots`` (#2597; 0, 1 or 3, absent = 0): how many of its own bots it may
        bring."""
        body = await _body(request, {"peer_id", "expires_in", "history", "bots"})
        if body is None:
            return _said_json(
                {"detail": said("{peer_id} is required", "errorsShares.roomsRoute.peerIdRequired")},
                422,
            )
        try:
            member = await asyncio.to_thread(
                lambda: rooms_fed.invite(
                    fed_store.Store(),
                    room_id=rid,
                    peer_id=body.get("peer_id"),
                    expires_in=body.get("expires_in"),
                    history=body.get("history", False),
                    bots=body.get("bots", 0),
                )
            )
        except rooms.RoomError as e:
            return _fail(e)
        except fed_grants.GrantError as e:
            return _grant_fail(e)
        return _json(member, 201)

    @app.post(PEER_END)
    async def rooms_end_peer(
        rid: str,
        grant_id: str,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """End one paired instance's access to the room now. What it wrote stays."""
        try:
            return _json(await asyncio.to_thread(rooms_fed.end, fed_store.Store(), rid, grant_id))
        except rooms.RoomError as e:
            return _fail(e)
        except fed_grants.GrantError as e:
            return _grant_fail(e)

    @app.patch(PEER_BOTS)
    async def rooms_peer_bots(
        rid: str,
        grant_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """``{bots}`` (#2597; 0, 1 or 3): how many of its own bots this member may bring. Lowering
        it takes no bot out; it refuses new ones."""
        body = await _body(request, {"bots"})
        if body is None or "bots" not in body:
            return _said_json(
                {"detail": said("{bots} is required", "errorsShares.roomsRoute.botsRequired")}, 422
            )
        try:
            await asyncio.to_thread(rooms.get, rid)
            return _json(
                await asyncio.to_thread(
                    rooms_fed.set_bots, fed_store.Store(), rid, grant_id, body["bots"]
                )
            )
        except rooms.RoomError as e:
            return _fail(e)
        except fed_grants.GrantError as e:
            return _grant_fail(e)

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
