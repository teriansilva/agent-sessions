"""`/api/ask/*` — the Ask sidebar's durable conversations (#1443 Phase 1).

* ``GET  /api/ask/conversations`` — the switcher's list, latest first (retention runs first).
* ``POST /api/ask/conversations`` — a new, empty conversation. Never deletes anything.
* ``GET  /api/ask/conversations/{id}`` — one conversation's turns.
* ``DELETE /api/ask/conversations/{id}`` — the operator deletes one conversation and everything
  keyed by it (``ask_store.delete_conversation``: retention's locks and pins). 409 while a turn
  runs in it or a proposal in it is mid-decision.
* ``POST /api/ask/conversations/{id}/message`` — ask; answers with the settled turn.
* ``POST /api/ask/conversations/{id}/message/stream`` — the same turn as NDJSON: ``progress``
  lines while it runs, then exactly ONE ``{"type": "turn", "status", "turn"}`` or
  ``{"type": "error", "status", "detail"}``.
* ``POST /api/ask/conversations/{id}/turns/{turn_id}/stop`` — the Commander stops that running
  turn (#2076). Answers ``{"turn", "running"}`` with the turn as it is now: ``stopped`` once it
  settled (an effect in flight finishes first), unchanged for a turn that had already settled, a
  second Stop or a stale id. 404 for a conversation or a turn that does not exist. It can only
  ever end the turn it names.

* ``POST /api/ask/proposals/{id}/decide`` — ``{"decision": "start" | "dismiss", "bypass": bool}``
  for a session proposal (#1443 Phase 3a); ``{"decision": "confirm" | "dismiss"}`` for an HQ
  operation (#1559), which answers 202 and runs as a server task (``ask_operations``).
  ``start`` answers 202 while the launch runs and the card follows it on the next read; a
  repeat returns the entry as it is, never a second launch. An absent ``bypass`` is ``false``.
  The client names the proposal, never what it starts.

* ``GET /api/ask/proposals/{id}/content`` — a library card's draft (#1611): the files, the
  diff, or an automation's scope lines; 409 when the draft no longer matches its card.

* ``POST /api/ask/conversations/{id}/seen`` — everything in it so far has been seen (the unread
  marker, #1443 Phase 4). ``GET /api/ask/unread`` — whether any conversation has an unseen update
  (the Ask icon's dot). ``DELETE /api/ask/conversations/{id}/follow/{key}`` — stop following a
  session.

Both message routes take ``{"turn_id": <uuid>, "text", "contact"?}``. ``contact`` is the HQ
contact who answers (#1525), the client's resolved choice: a contact id or ``"off"``; absent,
unknown or not a string is ``"off"`` (plain HQ). It is stored on the turn, and every turn in the
conversation body carries its own ``contact``. A repeat of a settled ``turn_id`` returns
it without running the model again; a repeat while it runs watches the same turn. Leaving never
cancels a turn (``ask_orchestrator``'s module note). The transient ``/api/pulse/ask[/stream]`` seam
was retired in #2179: nothing called it once voice (#1397) ran on HQ's engine.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
from collections.abc import AsyncIterator

from fastapi import Depends, FastAPI, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse

try:  # the package renamed; the old name still works but emits a PendingDeprecationWarning
    from python_multipart.multipart import MultipartParser, parse_options_header
except ImportError:  # pragma: no cover - older pins
    from multipart.multipart import MultipartParser, parse_options_header

from .. import (
    actuator,
    asgi_call,
    ask_attachments,
    ask_canvas,
    ask_follow,
    ask_mission,
    ask_operations,
    ask_orchestrator,
    ask_proposals,
    ask_steps,
    ask_store,
    card_text,
    error_text,
    hq_batches,
    hq_contacts,
    hq_subagents,
    hq_suggestions,
    hq_tasks,
    i18n,
    prefs,
    view_text,
    voice_calls,
)
from ..api_errors import ApiError, api_error, request_language
from ..error_text import said, said_around

# The latest `seen` time a client may send (2100-01-01): any later or unbounded value is refused.
_MAX_TS = 4_102_444_800
#: Ingress ceiling over the per-file cap: multipart framing, and the bound on a chunked body.
_INGRESS_HEADROOM = 64 * 1024
_MAX_REQUEST_BYTES = ask_attachments.MAX_FILE_BYTES + _INGRESS_HEADROOM
#: A non-file part is tiny; bounding it separately stops a "field" carrying the payload.
_MAX_FIELD_BYTES = 8 * 1024


def _shown(body: object, request: Request) -> object:
    """``body`` as the SPA reads it (#2614 L2 C): each card's sentences in the operator's
    language, and no stored message anywhere. English for HQ's own in-process calls."""
    try:
        lang = request_language(request)
    except Exception:  # noqa: BLE001 — an unreadable pref shows the stored English, never a 500
        lang = i18n.SOURCE
    return card_text.localize(body, lang)


def _localized(body: object, request: Request) -> object:
    """``body``'s refusals in the reader's language (#2614 L2 F): English for HQ's in-process
    calls, so what HQ and a call read stays the words it always was."""
    try:
        lang = request_language(request)
    except Exception:  # noqa: BLE001 — an unreadable pref shows the English, never a 500
        lang = i18n.SOURCE
    return view_text.localize(body, lang)


def _said(body: dict, request: Request, status: int) -> JSONResponse:
    return JSONResponse(_localized(body, request), status_code=status)


def _refused(e: Exception, request: Request) -> JSONResponse:
    """``ask_store.StoreRefused``: 503, its words in the reader's language."""
    return _said({"detail": error_text.of(e)}, request, 503)


class _UploadMalformed(Exception):
    """The multipart request is malformed in a way the operator should see named."""


def _ascii_name(name: str) -> str:
    """The Content-Disposition filename: printable ASCII only, quotes stripped. The UTF-8 name is
    what the client shows; this is only the download dialog's anchor."""
    out = "".join(c for c in name if 32 <= ord(c) < 127 and c not in '"\\')
    return out[:200] or "file"


async def _read_one_attachment(request: Request) -> tuple[str, bytes, bool]:
    """`(name, bytes, secret)` for ONE file part, charged before the bytes are accepted. A second
    file part is refused (one file per request). The one field read is ``secret`` (#1786: shared
    as a secret when it is ``1``); any other field is ignored apart from its size."""
    ctype, params = parse_options_header(request.headers.get("content-type", ""))
    if ctype != b"multipart/form-data":
        raise _UploadMalformed(
            said("this route takes a multipart upload", "errorsHq.upload.notMultipart")
        )
    boundary = params.get(b"boundary")
    if not boundary:
        raise _UploadMalformed(
            said("the multipart request has no boundary", "errorsHq.upload.noBoundary")
        )
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > _MAX_REQUEST_BYTES:
        raise ask_attachments.AttachmentRefused(
            said(
                f"that file is larger than the limit "
                f"({ask_attachments.MAX_FILE_BYTES // (1024 * 1024)} MB)",
                "errorsHq.attachments.fileTooLarge",
                mb=str(ask_attachments.MAX_FILE_BYTES // (1024 * 1024)),
            ),
            status=413,
        )

    state = {
        "is_file": False,
        "name": "",
        "buf": bytearray(),
        "total": 0,
        "saw": False,
        "field": bytearray(),
        "part": b"",  # the current part's form name
        "secret": bytearray(),
        "ended": False,  # the terminal boundary was seen (#1720 round 9)
    }
    header = {"field": bytearray(), "value": bytearray()}

    def on_part_begin() -> None:
        header["field"] = bytearray()
        header["value"] = bytearray()
        state["is_file"] = False
        state["part"] = b""

    def on_header_field(data: bytes, start: int, end: int) -> None:
        header["field"] += data[start:end]

    def on_header_value(data: bytes, start: int, end: int) -> None:
        header["value"] += data[start:end]

    def on_header_end() -> None:
        if bytes(header["field"]).lower() == b"content-disposition":
            _, p = parse_options_header(bytes(header["value"]))
            state["is_file"] = b"filename" in p
            state["part"] = p.get(b"name", b"")
            if state["is_file"]:
                state["name"] = p.get(b"filename", b"").decode("utf-8", "replace")
        header["field"] = bytearray()
        header["value"] = bytearray()

    def on_headers_finished() -> None:
        if state["is_file"]:
            if state["saw"]:
                # ONE file per request — a second file part must never stream into the first
                # part's buffer (fileupload.py measured that failure mode).
                raise _UploadMalformed(said("only one file per request", "errorsHq.upload.oneFile"))
            state["saw"] = True

    def on_end() -> None:
        state["ended"] = True

    def on_part_data(data: bytes, start: int, end: int) -> None:
        chunk = data[start:end]
        if not chunk:
            return
        if state["is_file"]:
            # The bound: charged BEFORE accepted. An under-declaring client gains nothing.
            if state["total"] + len(chunk) > ask_attachments.MAX_FILE_BYTES:
                raise ask_attachments.AttachmentRefused(
                    said(
                        f"that file is larger than the limit "
                        f"({ask_attachments.MAX_FILE_BYTES // (1024 * 1024)} MB)",
                        "errorsHq.attachments.fileTooLarge",
                        mb=str(ask_attachments.MAX_FILE_BYTES // (1024 * 1024)),
                    ),
                    status=413,
                )
            state["total"] += len(chunk)
            state["buf"] += chunk
        else:
            if len(state["field"]) + len(chunk) > _MAX_FIELD_BYTES:
                raise _UploadMalformed(
                    said("an upload field is too large", "errorsHq.upload.fieldTooLarge")
                )
            state["field"] += chunk
            if state["part"] == b"secret":
                state["secret"] += chunk

    parser = MultipartParser(
        boundary,
        {
            "on_part_begin": on_part_begin,
            "on_header_field": on_header_field,
            "on_header_value": on_header_value,
            "on_header_end": on_header_end,
            "on_headers_finished": on_headers_finished,
            "on_part_data": on_part_data,
            "on_end": on_end,
        },
    )
    total = 0
    try:
        async for chunk in request.stream():
            total += len(chunk)
            if total > _MAX_REQUEST_BYTES:
                raise ask_attachments.AttachmentRefused(
                    said("that upload is larger than the limit", "errorsHq.upload.tooLarge"),
                    status=413,
                )
            parser.write(chunk)
    except _UploadMalformed:
        raise
    except ask_attachments.AttachmentRefused:
        raise  # a cap refusal keeps its own status (413 stays 413)
    except Exception as e:
        raise _UploadMalformed(
            said("the upload could not be read", "errorsHq.upload.unreadable")
        ) from e
    # The terminal boundary is REQUIRED (#1720 round 9): a transfer cut mid-body or missing
    # its closing boundary used to be accepted as a complete file — silently truncating
    # whatever was uploaded. Only `on_end` proves the parse reached the closing boundary.
    if not state["ended"]:
        raise _UploadMalformed(
            said(
                "the upload ended early — the file was not fully sent", "errorsHq.upload.endedEarly"
            )
        )
    if not state["buf"]:
        raise _UploadMalformed(said("no file part in the request", "errorsHq.upload.noFilePart"))
    secret = bytes(state["secret"]).strip()
    if secret not in (b"", b"0", b"1"):
        raise _UploadMalformed(said("secret is 1 or 0", "errorsHq.upload.secretFlag"))
    return state["name"], bytes(state["buf"]), secret == b"1"


def _ndjson(ev: dict) -> str:
    return json.dumps(ev) + "\n"


def _subagents(cid: str, records: list[dict]) -> list[dict]:
    """The conversation's spawn handles, each reconciled with its card (#2398, Hermes 9131).
    Blocking."""
    try:
        cards = ask_store.read_proposals(cid)
    except Exception:  # noqa: BLE001 — unreadable now: the recorded outcomes stand
        cards = []
    return hq_subagents.reconcile(
        hq_subagents.fold(records, ask_orchestrator.running_turn(cid)), cards
    )


def _conversation_body(cid: str, records: list[dict], cards: tuple | None = None) -> dict:
    title = ""
    started: dict | None = None
    for r in records:
        if r.get("type") == "conversation" and isinstance(r.get("initiative"), dict):
            # Started by HQ (#2726): titled by its instruction, never by the server's note.
            started = ask_store.started_by(r["initiative"])
            title = " ".join(str(r.get("title") or "").split())[: ask_store.LIST_TITLE_MAX]
            break
        if r.get("type") == "user" and isinstance(r.get("text"), str):
            title = " ".join(r["text"].split())[: ask_store.LIST_TITLE_MAX]
            break
    follows = ask_follow.state(cid)
    following = set(follows["following"])
    updates = [
        {
            "key": r["key"],
            "kind": r["kind"],
            "title": r.get("title") or "",
            "ts": r.get("ts"),
            "following": r["key"] in following,
        }
        for r in records
        if r.get("type") == "update" and isinstance(r.get("key"), str)
    ]
    channel = next(
        (r["channel"] for r in records[:1] if r.get("type") == "conversation" and r.get("channel")),
        None,
    )
    return {
        "id": cid,
        "title": title,
        # HQ's chat in the Commander's messenger (#2739): which one, else absent.
        **({"channel": channel} if channel in ask_store.CHANNELS else {}),
        **({"started_by_hq": started} if started is not None else {}),
        # A turn running here carries the server's live step totals (#2076), not the store's;
        # the card states were read before the records (#1950, `cards`).
        "turns": ask_orchestrator.with_running(
            ask_orchestrator.with_live(ask_orchestrator.turn_views(records), cid, cards), cid
        ),
        "running": ask_orchestrator.running(cid),
        # #2398: every spawn handle of the conversation's tasks, its newest outcome (the group
        # panel; `GET …/subagents` adds the live states).
        "subagents": _subagents(cid, records),
        # #2251: an old conversation's step lists, read only (#2876), each drawn ONCE under the
        # newest turn that changed it (`drawn_at_turn`); `owed` is always false.
        "step_lists": _step_lists(cid),
        # #2137 P2: the context meter: the latest answer request's size, and compaction running.
        "context": ask_orchestrator.context_view(records, cid),
        # #1443 Phase 4: what the follower wrote, in order; the client shows each session's newest
        # one in a single block (#1755).
        "updates": updates,
        "following": sorted(following),
        # Every active follow with its title: Unfollow is offered before any update exists.
        "follows": sorted(follows["follows"], key=lambda f: f["key"]),
        # When each remembered follow (active or not) last began: older updates are an earlier
        # follow's, superseded (#1755).
        "follow_since": follows["since"],
        "unread": follows["unread"],
        # #2103: how far this conversation has been SEEN (the newest update or settlement a
        # browser displayed). A client showing a newer settlement marks it seen.
        "seen_at": follows["seen_at"],
        # The follow state could not be read this time: not "nothing followed".
        "follows_incomplete": follows["incomplete"],
        # An update is stored but not appended yet: it will land; keep reading.
        "updates_pending": follows["pending"],
        # The update budget is spent: this conversation no longer follows sessions (#1517).
        "follows_exhausted": follows["exhausted"],
        # #2727 (epic #2494 P3): one report card per batch of work HQ handed out, in order, each
        # question with whether it can still be answered from the card.
        "reports": _reports(records),
        # A batch has not reported yet: keep reading (#2727).
        "batches_open": follows["batching"],
    }


def _reports(records: list[dict]) -> list[dict]:
    try:
        return hq_batches.views(records)
    except Exception:  # noqa: BLE001 — a card that cannot be read is left out, never a 500
        return []


def _step_lists(cid: str) -> list[dict] | None:
    """Every step list's public view, oldest first; None when the steps can't be read now."""
    try:
        _lists, views = ask_steps.read(cid)
    except (ask_store.SidecarUnreadable, ask_store.ConversationNotFound):
        return None
    return [ask_steps.public(v) for v in views]


def _cards_first(cid: str) -> tuple[str, dict[str, dict]]:
    """The card states, read BEFORE the records (#1950): a card read `done` then has, in the
    records read after it, the turn its tap started. A conversation with no card sidecar has none
    to read (#2050), so the read is skipped; a card staged meanwhile is not in this (empty) read
    and `with_live` reads it again, as for any card that appears during the read. Blocking."""
    if not ask_store.has_proposals(cid):
        return "ok", {}
    return ask_proposals.views(cid)


def register(app: FastAPI, *, logged_in, csrf_guard, registry=None) -> None:
    def _configured() -> bool:
        return bool(prefs.public_ai_review()["configured"])

    def _missing(cid: str) -> JSONResponse:
        raise api_error(404, "errors.ask.noSuchConversation")

    @app.get("/api/ask/conversations")
    async def list_conversations(_: str = Depends(logged_in)) -> JSONResponse:
        def read() -> list[dict]:
            ask_store.sweep()
            rows = ask_store.list_conversations()
            unread = set(ask_follow.unread_conversations())
            return [{**r, "unread": r["id"] in unread} for r in rows]

        return JSONResponse(
            {"conversations": await asyncio.to_thread(read), "configured": _configured()},
            headers={"Cache-Control": "no-store"},
        )

    @app.post("/api/ask/conversations")
    async def create_conversation(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        def make() -> str:
            ask_store.sweep()
            return ask_store.create()

        try:
            cid = await asyncio.to_thread(make)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        return JSONResponse(_conversation_body(cid, []), status_code=201)

    @app.get("/api/ask/conversations/{cid}")
    async def get_conversation(
        cid: str, request: Request, _: str = Depends(logged_in)
    ) -> JSONResponse:
        if not ask_store.valid_cid(cid):
            return _missing(cid)
        # The card states FIRST (#1950): a card read `done` then has, in the records read after
        # it, the turn its tap started — a client never sees "done, and HQ stopped".
        cards = await asyncio.to_thread(_cards_first, cid)
        try:
            records = await ask_orchestrator.read_conversation(cid)
        except ask_store.ConversationNotFound:
            return _missing(cid)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        body = await asyncio.to_thread(_conversation_body, cid, records, cards)
        return JSONResponse(_shown(body, request), headers={"Cache-Control": "no-store"})

    @app.delete("/api/ask/conversations/{cid}")
    async def delete_conversation(
        cid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if not ask_store.valid_cid(cid):
            return _missing(cid)
        try:
            await asyncio.to_thread(ask_store.delete_conversation, cid)
        except ask_store.ConversationNotFound:
            return _missing(cid)
        except ask_store.ConversationBusy as e:
            busy = said_around(
                f"{e} — try again once it settles", "errorsHq.store.tryOnceSettled", "reason", e
            )
            return _said({"detail": busy}, request, 409)
        except ask_store.ConversationNotDeleted:
            raise api_error(503, "errors.ask.notDeleted") from None
        return JSONResponse({"deleted": True, "id": cid})

    async def _message_body(request: Request) -> tuple | JSONResponse:
        body: object = None
        with contextlib.suppress(Exception):
            body = await request.json()
        if not isinstance(body, dict):
            raise api_error(422, "errors.ask.bodyNotObject")
        turn_id, text = body.get("turn_id"), body.get("text")
        answers, option = body.get("answers"), body.get("option")
        if not ask_store.valid_turn_id(turn_id):
            raise api_error(422, "errors.ask.turnIdRequired")
        if answers is not None and not ask_store.valid_turn_id(answers):
            raise api_error(422, "errors.ask.answersInvalid")
        if option is not None and (isinstance(option, bool) or not isinstance(option, int)):
            raise api_error(422, "errors.ask.optionInvalid")
        if option is not None and answers is None:
            raise api_error(422, "errors.ask.optionNeedsQuestion")
        if option is not None and (text is None or text == ""):
            text = ""  # the server resolves the option to its stored reply
        # Files shared with this question (#1707): their staged ids, claimed under the turn lock.
        # Parsed before the text rule so a file-only message is a message.
        raw_atts = body.get("attachments")
        attachments: list[str] | None = None
        if raw_atts is not None:
            if not isinstance(raw_atts, list) or not all(isinstance(a, str) for a in raw_atts):
                raise api_error(422, "errors.ask.attachmentsInvalid")
            if len(raw_atts) > ask_attachments.MAX_STAGED:
                raise api_error(422, "errors.ask.tooManyFiles", max=ask_attachments.MAX_STAGED)
            attachments = [a for a in raw_atts if ask_attachments.valid_aid(a)]
            if len(attachments) != len(raw_atts):
                raise api_error(422, "errors.ask.attachmentIdInvalid")
        if option is None and (not isinstance(text, str) or not text.strip()):
            if not attachments:
                raise api_error(422, "errors.ask.textRequired")
            text = ""  # a file-only message: the shared file is the message
        text = (text or "").strip()
        if len(text) > ask_orchestrator.QUERY_MAX:
            raise api_error(422, "errors.ask.textTooLong", max=ask_orchestrator.QUERY_MAX)
        # Never free text: anything but a known contact id is plain HQ (#1525).
        contact = hq_contacts.resolve(body.get("contact"))
        # Plan with HQ (#2152, D4): the draft this conversation plans, an id that must exist.
        mission = body.get("mission")
        if mission is not None:
            why = await ask_mission.bindable(mission)
            if why:
                status = 404 if why == "no such mission" else 503 if "just now" in why else 422
                return _said({"detail": why}, request, status)
        # HQ's own suggestions this message was written from (#2850): ids only. What they carry is
        # read from HQ's record, and an id it doesn't know counts as the strictest.
        suggestions = body.get("suggestions")
        if suggestions is not None and not hq_suggestions.valid_sent(suggestions):
            raise api_error(422, "errors.ask.suggestionsInvalid")
        used = tuple(suggestions or ())
        # The playbook canvas it was sent from, with what isn't saved (#3047).
        canvas = body.get("canvas")
        if canvas is not None:
            try:
                canvas = await asyncio.to_thread(ask_canvas.check, canvas)
            except ask_canvas.BadCanvas as e:
                return _said({"detail": e.detail}, request, 422)
        return turn_id, text, answers, option, contact, attachments, mission or "", used, canvas

    async def _begin(cid: str, request: Request):
        """``(task, settled view)`` or the JSONResponse that refuses the turn."""
        if not ask_store.valid_cid(cid):
            return _missing(cid)
        parsed = await _message_body(request)
        if isinstance(parsed, JSONResponse):
            return parsed
        turn_id, text, answers, option, contact, attachments, mission, suggestions, canvas = parsed
        try:
            started = await ask_orchestrator.begin(
                cid,
                turn_id,
                text,
                working_keys=actuator.working_keys(registry),
                busy_keys=actuator.busy_keys(registry),
                answers=answers,
                option=option,
                contact=contact,
                attachments=attachments,
                # #2728: only the Commander's own message answers HQ's routing question and is
                # remembered; HQ's in-process calls never are.
                commander=not asgi_call.in_process(request.scope),
                operator=asgi_call.Operator.from_scope(request.scope),
                app=request.app,
                mission=mission,
                hq_ideas=suggestions,
                canvas=canvas,
            )
        except ask_store.ConversationNotFound:
            return _missing(cid)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        except ask_orchestrator.TurnError as e:
            return _said({"detail": e.detail, **e.extra}, request, e.status)
        if suggestions:  # sent: the page doesn't offer it again
            await asyncio.to_thread(hq_suggestions.used, suggestions)
        call = voice_calls.REGISTRY.current
        task = started[0]
        if task is not None and call is not None and call.cid == cid and call.state != "ended":
            # An ACCEPTED typed turn on the call's conversation (#1668): the Commander is there,
            # and any farewell HQ planned is off. A refused one changed nothing, and a replay of a
            # turn that already settled (`begin` returns no task) is not a new turn (Hermes 7010),
            # and neither is a retry of one still running (the same task, counted once, 7012).
            if call.on_typed_turn(task):
                # Once it settles, a question it ends on is one a spoken reply may answer.
                def settled(t: asyncio.Task, call=call) -> None:
                    if not t.cancelled() and t.exception() is None:
                        call.on_typed_settled(t.result())

                task.add_done_callback(settled)
        return started

    @app.post("/api/ask/conversations/{cid}/message")
    async def message(
        cid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        started = await _begin(cid, request)
        if isinstance(started, JSONResponse):
            return started
        task, view = started
        if task is not None:
            # Shielded: a client that goes away ends this wait, never the turn.
            view = await asyncio.shield(task)
        else:
            view = (await asyncio.to_thread(ask_orchestrator.with_live, [view], cid))[0]
        return JSONResponse(_shown({"turn": view}, request))

    async def _watch(cid: str, task: asyncio.Task, request: Request) -> AsyncIterator[str]:
        """Relay progress, then exactly one last line from the turn's RESULT. Cancelled (the
        client left), it stops relaying and nothing else: `asyncio.wait` does not cancel what it
        waits on."""
        get: asyncio.Future | None = None
        # Subscribed only now that this response is actually streaming, and always dropped in the
        # `finally`: a client that leaves — before the first byte or later — leaves nothing behind.
        queue = ask_orchestrator.listen(cid, task)
        try:
            while True:
                get = asyncio.ensure_future(queue.get())
                done, _ = await asyncio.wait({get, task}, return_when=asyncio.FIRST_COMPLETED)
                if get in done:
                    yield _ndjson(get.result())
                    get = None
                    continue
                break
            get.cancel()
            get = None
            try:
                view = task.result()
            except Exception:  # noqa: BLE001 — the 200 is already on the wire
                failed = said("the turn failed", "errorsHq.turn.failed")
                yield _ndjson(
                    _localized({"type": "error", "status": 500, "detail": failed}, request)
                )
                return
            yield _ndjson(_shown({"type": "turn", "status": 200, "turn": view}, request))
        finally:
            if get is not None:
                get.cancel()
            ask_orchestrator.unlisten(cid, queue)

    @app.post("/api/ask/conversations/{cid}/message/stream", response_model=None)
    async def message_stream(
        cid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse | StreamingResponse:
        started = await _begin(cid, request)
        if isinstance(started, JSONResponse):
            return started
        task, view = started
        if task is None:
            view = (await asyncio.to_thread(ask_orchestrator.with_live, [view], cid))[0]

        async def settled() -> AsyncIterator[str]:
            yield _ndjson(_shown({"type": "turn", "status": 200, "turn": view}, request))

        return StreamingResponse(
            _watch(cid, task, request) if task is not None else settled(),
            media_type="application/x-ndjson",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/ask/conversations/{cid}/turns/{turn_id}/stop")
    async def stop_turn(
        cid: str,
        turn_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Stop ONE running turn (#2076): a fence the turn settles on (``ask_orchestrator.stop``),
        never a cancellation. Idempotent; a turn that is not running here is returned as it is."""
        if not (ask_store.valid_cid(cid) and ask_store.valid_turn_id(turn_id)):
            raise api_error(404, "errors.ask.noSuchTurn")
        try:
            await ask_orchestrator.stop(cid, turn_id)
            # The card states first, as the conversation GET reads them (#2050): a card read
            # `done` comes with the continuation its tap started.
            cards = await asyncio.to_thread(_cards_first, cid)
            records = await ask_orchestrator.read_conversation(cid)
        except ask_store.ConversationNotFound:
            return _missing(cid)
        except ask_store.StoreRefused as e:
            return _refused(e, request)

        def view() -> dict | None:
            views = [t for t in ask_orchestrator.turn_views(records) if t["turn_id"] == turn_id]
            if not views:
                return None
            live = ask_orchestrator.with_live(views, cid, cards)
            return ask_orchestrator.with_running(live, cid)[0]

        turn = await asyncio.to_thread(view)
        if turn is None:
            raise api_error(404, "errors.ask.noSuchTurn")
        return JSONResponse(
            _shown({"turn": turn, "running": ask_orchestrator.running(cid)}, request),
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/ask/conversations/{cid}/subagents")
    async def conversation_subagents(
        cid: str, request: Request, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        """The conversation's subagents for its group panel (#2398): every spawn handle's outcome
        and, for a started one, its session's state and driver. Server facts and labels."""
        from .. import hq_subagents

        if not ask_store.valid_cid(cid):
            return _missing(cid)
        try:
            rows = await hq_subagents.group(cid, ask_orchestrator.running_turn(cid))
        except ask_store.ConversationNotFound:
            return _missing(cid)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        return JSONResponse({"subagents": rows}, headers={"Cache-Control": "no-store"})

    @app.post("/api/ask/conversations/{cid}/subagents/{turn_id}/{handle}/cancel")
    async def cancel_subagent(
        cid: str,
        turn_id: str,
        handle: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """The Commander's Cancel on a QUEUED spawn (#2398): it never starts. Their own tap,
        never HQ's (HQ cancels with its `stop` tool). Anything not queued is 409, unchanged."""
        from .. import hq_subagents

        if asgi_call.in_process(request.scope):
            raise api_error(403, "errors.ask.cancelOperatorOnly")
        if not (
            ask_store.valid_cid(cid)
            and ask_store.valid_turn_id(turn_id)
            and ask_store.SUBAGENT_HANDLE_RE.match(handle)
        ):
            raise api_error(404, "errors.ask.noSuchSpawn")
        h = hq_subagents.cancel(cid, turn_id, handle, reason=hq_subagents.cancelled_by_operator())
        if h is None:
            raise api_error(409, "errors.ask.spawnNotQueued")
        try:
            await asyncio.to_thread(ask_store.append, cid, hq_subagents.record(turn_id, h))
        except ask_store.ConversationNotFound:
            return _missing(cid)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        return JSONResponse({"handle": h.name, "outcome": h.outcome})

    @app.post("/api/ask/conversations/{cid}/turns/{turn_id}/withdraw")
    async def withdraw_turn(
        cid: str,
        turn_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Take back ONE queued question (#2103). It names the turn; one that is not waiting
        (it started, settled or was withdrawn already) is returned as it is."""
        if not (ask_store.valid_cid(cid) and ask_store.valid_turn_id(turn_id)):
            raise api_error(404, "errors.ask.noSuchTurn")
        try:
            withdrawn = await ask_orchestrator.withdraw(cid, turn_id)
            records = await ask_orchestrator.read_conversation(cid)
        except ask_store.ConversationNotFound:
            return _missing(cid)
        except ask_store.StoreRefused as e:
            return _refused(e, request)

        def view() -> dict | None:
            views = [t for t in ask_orchestrator.turn_views(records) if t["turn_id"] == turn_id]
            if not views:
                return None
            return ask_orchestrator.with_running(ask_orchestrator.with_live(views, cid), cid)[0]

        turn = await asyncio.to_thread(view)
        if turn is None:
            raise api_error(404, "errors.ask.noSuchTurn")
        return JSONResponse(
            _shown(
                {"turn": turn, "withdrawn": withdrawn, "running": ask_orchestrator.running(cid)},
                request,
            ),
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/hq/tasks")
    async def hq_task_list(request: Request, _: str = Depends(logged_in)) -> JSONResponse:
        """HQ's tasks (#2103): the turns running and waiting, the ones parked on a question,
        and the last settled ones. Stored first lines only (`hq_tasks.listing`)."""
        try:
            body = await asyncio.to_thread(hq_tasks.listing)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        return JSONResponse(
            {**body, "queue_max": ask_orchestrator.QUEUE_MAX},
            headers={"Cache-Control": "no-store"},
        )

    @app.post("/api/hq/tasks/stop-all")
    async def hq_stop_all(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        """Stop every HQ task (#2103): each running turn is stopped as Stop stops one, every
        queued question is withdrawn. Idempotent."""
        done = await ask_orchestrator.stop_all()
        try:
            body = await asyncio.to_thread(hq_tasks.listing)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        return JSONResponse(
            {**done, **body, "queue_max": ask_orchestrator.QUEUE_MAX},
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/ask/proposals/{pid}/content")
    async def proposal_content(
        pid: str, request: Request, canvas: bool = False, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        """A library card's draft (#1611): the files, the diff or the automation's scope lines,
        served only while the draft still matches the card's binding. ``canvas`` asks for a playbook
        card's whole draft, as the editor reads a playbook (#3047)."""
        if not ask_proposals.valid_pid(pid):
            raise api_error(404, "errors.ask.noSuchProposal")
        try:
            status, body = await asyncio.to_thread(
                ask_operations.canvas if canvas else ask_operations.content, pid
            )
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        except ask_store.SidecarUnreadable:
            raise api_error(503, "errors.ask.proposalUnreadable") from None
        return JSONResponse(
            _localized(body, request), status_code=status, headers={"Cache-Control": "no-store"}
        )

    @app.post("/api/ask/proposals/{pid}/decide")
    async def decide_proposal(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if not ask_proposals.valid_pid(pid):
            raise api_error(404, "errors.ask.noSuchProposal")
        body: object = None
        if request.headers.get("content-type", "").startswith("multipart/form-data"):
            # A file chosen on a create card (#1786's file mode): ONE `file` part, read with the
            # Library upload route's own bounds; the confirm rides the query. The bytes exist only
            # in this request and the in-process upload.
            from fastapi import HTTPException

            from .variables import _secret_file_upload

            if request.query_params.get("decision") != "confirm":
                raise api_error(422, "errors.ask.fileNeedsConfirm")
            try:
                fname, fdata = await _secret_file_upload(request)
            except ApiError:
                raise  # the Library's own refusal, in the reader's language
            except HTTPException as e:
                return JSONResponse({"detail": e.detail}, status_code=e.status_code)
            body = {"decision": "confirm", "inputs": {"file": {"name": fname, "data": fdata}}}
        else:
            with contextlib.suppress(Exception):
                body = await request.json()
        if not isinstance(body, dict):
            raise api_error(422, "errors.ask.bodyNotObject")
        decision, bypass = body.get("decision"), body.get("bypass", False)
        if decision not in ("start", "dismiss", "confirm", "send", "stop"):
            raise api_error(422, "errors.ask.decisionInvalid")
        if decision == "send" and set(body) != {"decision"}:
            # A message (#1833) carries nothing but the decision: the stored entry is sent.
            raise api_error(422, "errors.ask.sendBodyInvalid")
        if not isinstance(bypass, bool):
            raise api_error(422, "errors.ask.bypassNotBool")
        # An HQ operation's card inputs (#1559): what the OPERATOR picked on it, e.g. a folder.
        inputs = body.get("inputs")
        if inputs is not None and not isinstance(inputs, dict):
            raise api_error(422, "errors.ask.inputsNotObject")
        if registry is None and decision == "start":
            raise api_error(503, "errors.ask.runnerUnavailable")
        try:
            status, view = await ask_proposals.decide(
                pid,
                decision,
                bypass=bypass,
                registry=registry,
                # An HQ operation (#1559) runs the UI's own route as THIS operator: their cookie,
                # CSRF token and Origin, as this already-guarded request carried them.
                operator=asgi_call.Operator.from_scope(request.scope),
                app=request.app,
                inputs=inputs,
                bare=set(body) == {"decision"},
                # HQ's command cards (#2404) are confirmed by the Commander's own tap only.
                in_process=asgi_call.in_process(request.scope),
            )
        except ask_proposals.ProposalError as e:
            extra = {"proposal": e.view} if e.view is not None else {}
            return _said(_shown({"detail": e.detail, **extra}, request), request, e.status)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        except ask_store.SidecarUnreadable:
            raise api_error(503, "errors.ask.proposalUnreadableNotStarted") from None
        return JSONResponse(_shown({"proposal": view}, request), status_code=status)

    @app.post("/api/ask/proposals/{pid}/undo")
    async def undo_proposal(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Undo an action HQ ran itself (#2768): the Commander's tap on its exact inverse. Never
        HQ's: an in-process request is refused, as on the Authority route."""
        from .. import ask_undo

        if asgi_call.in_process(request.scope):
            only = said("only you can undo what HQ did", "errorsHqCards.undo.operatorOnly")
            return _said({"detail": only}, request, 403)
        if not ask_proposals.valid_pid(pid):
            raise api_error(404, "errors.ask.noSuchProposal")
        try:
            status, view = await ask_undo.undo(
                pid, operator=asgi_call.Operator.from_scope(request.scope), app=request.app
            )
        except ask_proposals.ProposalError as e:
            return _said({"detail": e.detail}, request, e.status)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        except ask_store.SidecarUnreadable:
            raise api_error(503, "errors.ask.proposalUnreadableNotUndone") from None
        return JSONResponse(_shown({"proposal": view}, request), status_code=status)

    @app.get("/api/ask/unread")
    async def ask_unread(_: str = Depends(logged_in)) -> JSONResponse:
        cids = await asyncio.to_thread(ask_follow.unread_conversations)
        return JSONResponse(
            {"unread": bool(cids), "conversations": len(cids)},
            headers={"Cache-Control": "no-store"},
        )

    @app.post("/api/ask/conversations/{cid}/seen")
    async def ask_seen(
        cid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """``{"through": <ts>}``: the newest update the client has SHOWN. An update written after
        it read the conversation stays unread."""
        if not (ask_store.valid_cid(cid) and await asyncio.to_thread(ask_store.exists, cid)):
            return _missing(cid)
        body: object = None
        with contextlib.suppress(Exception):
            body = await request.json()
        through = body.get("through") if isinstance(body, dict) else None
        # A time within the epoch range, checked before float(): a huge JSON integer would
        # overflow it (an unhandled 500), and inf/nan fail the range (Hermes on #1500).
        if (
            isinstance(through, bool)
            or not isinstance(through, int | float)
            or not 0 <= through <= _MAX_TS
        ):
            raise api_error(422, "errors.ask.throughRequired")
        try:
            remaining = await asyncio.to_thread(ask_follow.mark_seen, cid, float(through))
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        except ask_store.SidecarUnreadable:
            raise api_error(503, "errors.ask.unreadable") from None
        # #2103: a settled turn's bell row goes once its settlement has been displayed.
        with contextlib.suppress(Exception):
            await asyncio.to_thread(hq_tasks.retract_seen, cid)
        return JSONResponse({"unread": remaining})

    @app.delete("/api/ask/conversations/{cid}/follow/{key:path}")
    async def ask_unfollow(
        cid: str,
        key: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if not (ask_store.valid_cid(cid) and await asyncio.to_thread(ask_store.exists, cid)):
            return _missing(cid)
        try:
            was = await asyncio.to_thread(ask_follow.unfollow, cid, key)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        except ask_store.SidecarUnreadable:
            raise api_error(503, "errors.ask.unreadable") from None
        if not was:
            raise api_error(404, "errors.ask.notFollowed")
        return JSONResponse({"following": False})

    # ---- shared files (#1707) ------------------------------------------------------------------

    @app.post("/api/ask/conversations/{cid}/attachments")
    async def upload_attachment(
        cid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """One file per request, parsed from the request stream and charged BEFORE any chunk is
        accepted (`routes/fileupload.py`'s bound — FastAPI's UploadFile spools first, which is
        exactly what this avoids). All types are accepted; the kind is decided from the bytes."""
        if not (ask_store.valid_cid(cid) and await asyncio.to_thread(ask_store.exists, cid)):
            return _missing(cid)
        try:
            name, data, secret = await _read_one_attachment(request)
        except ask_attachments.AttachmentRefused as e:
            return _said({"detail": e.detail}, request, e.status)
        except _UploadMalformed as e:
            return _said({"detail": error_text.of(e)}, request, 422)
        aid = ask_attachments.new_aid()
        try:
            desc = await asyncio.to_thread(
                lambda: ask_attachments.publish(cid, aid, name, data, secret=secret)
            )
        except ask_attachments.AttachmentRefused as e:
            return _said({"detail": e.detail}, request, e.status)
        except ask_store.ConversationNotFound:
            return _missing(cid)
        except ask_store.StoreRefused as e:
            return _refused(e, request)
        return JSONResponse({"attachment": desc}, status_code=201)

    @app.delete("/api/ask/conversations/{cid}/attachments/{aid}")
    async def discard_attachment(
        cid: str, aid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        """Take back a file no message claimed (Remove on a pill, or an upload whose pill went
        away). Frees the staged quota at once. A file some message already carries is NEVER
        discarded — sent history keeps its files (#1720 review)."""
        if not ask_store.valid_cid(cid):
            return _missing(cid)
        status = await asyncio.to_thread(ask_attachments.discard, cid, aid)
        if status == "claimed":
            raise api_error(409, "errors.ask.fileAlreadySent")
        if status == "retry":
            # Retryable (#1720 round 11): the durable marker could not be written. The file is
            # STILL staged and still counts — the client must keep the cleanup pending.
            raise api_error(503, "errors.ask.removalUnrecorded")
        return JSONResponse({"discarded": True})

    @app.get("/api/ask/conversations/{cid}/page")
    async def get_page_picture(
        cid: str, request: Request, _user: str = Depends(logged_in)
    ) -> Response:
        """The picture of the website HQ is on right now (#2909), for the Commander only: refused to
        HQ itself, held in memory, gone with the turn."""
        if asgi_call.in_process(request.scope):
            raise api_error(403, "errors.ask.pageNotForHq")
        picture = ask_orchestrator.page_picture(cid) if ask_store.valid_cid(cid) else None
        if picture is None:
            raise api_error(404, "errors.ask.noPage", headers={"Cache-Control": "no-store"})
        return Response(
            picture,
            media_type="image/jpeg",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )

    @app.get("/api/ask/conversations/{cid}/attachments/{aid}")
    async def get_attachment(
        cid: str, aid: str, request: Request, _user: str = Depends(logged_in)
    ) -> Response:
        """The blob. `?download=1` forces a download; `?meta=1` is the tiny absence probe (the
        descriptor or 404, no bytes) so every kind can reach the *gone* state without a large
        download. An `other` kind is ALWAYS a download, so a shared HTML or SVG can never render
        here; the kind is the one PUBLISH persisted (never re-sniffed from a prefix). Images
        inline, text as `text/plain`. nosniff and no-store throughout."""
        if not ask_store.valid_cid(cid):
            return _missing(cid)
        if request.query_params.get("meta") == "1":
            # Absence detection for every kind, bytes-free. The existence check inside `open_blob`
            # is what rejects a blob whose conversation was deleted (a failed cleanup leaves one
            # on disk; it is still never served).
            try:
                fd, size = await asyncio.to_thread(ask_attachments.open_blob, cid, aid)
            except ask_attachments.AttachmentRefused as e:
                return _said({"detail": e.detail}, request, e.status)
            os.close(fd)
            name, kind = await asyncio.to_thread(ask_attachments.read_meta, cid, aid)
            secret = await asyncio.to_thread(ask_attachments.read_secret, cid, aid)
            desc = {"id": aid, "name": name, "kind": kind, "size": size}
            return JSONResponse(
                {"attachment": {**desc, **({"secret": True} if secret else {})}},
                headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
            )
        try:
            fd, size = await asyncio.to_thread(ask_attachments.open_blob, cid, aid)
        except ask_attachments.AttachmentRefused as e:
            return _said({"detail": e.detail}, request, e.status)
        if await asyncio.to_thread(ask_attachments.read_secret, cid, aid):
            # A file shared as a SECRET (#1786) is never served back: no view, no excerpt, no
            # download. It can only be moved into the Library (or removed with its conversation).
            os.close(fd)
            raise api_error(
                403, "errors.ask.secretNeverShown", headers={"Cache-Control": "no-store"}
            )
        name, kind = await asyncio.to_thread(ask_attachments.read_meta, cid, aid)
        download = request.query_params.get("download") == "1" or kind == "other"
        media = {"image": "image/png", "text": "text/plain"}.get(kind, "application/octet-stream")
        if kind == "image":
            # The exact image type only matters for the browser's decoder; read from the first
            # bytes, never from the client's word.
            head = await asyncio.to_thread(lambda: os.pread(fd, 16, 0))
            for sig, _t in (
                (b"\x89PNG", "image/png"),
                (b"\xff\xd8\xff", "image/jpeg"),
                (b"GIF8", "image/gif"),
                (b"RIFF", "image/webp"),
            ):
                if (head or b"").startswith(sig):
                    media = _t
                    break

        def stream():
            try:
                while True:
                    chunk = os.read(fd, 64 * 1024)
                    if not chunk:
                        break
                    yield chunk
            finally:
                os.close(fd)

        headers = {
            "Cache-Control": "no-store",
            "Pragma": "no-cache",
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": (
                f'attachment; filename="{_ascii_name(name)}"' if download else "inline"
            ),
        }
        return StreamingResponse(stream(), media_type=media, headers=headers, status_code=200)
