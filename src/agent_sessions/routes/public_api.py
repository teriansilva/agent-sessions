"""Public-link routes for API sessions (#1404 P2): view and, on a `send` link, send.

Every route takes the visitor through ``require_share`` (P1): the share cookie, the row re-read on
every request, and — for the mutating routes — a `send` link, the share's CSRF token + Origin and
a visitor name. On top of that, here:

* **Only API links.** A terminal link (P3) gets 404 on every route here.
* **A projection, never the operator's snapshot** (``share_api.project``), redacted, fail closed.
* **The mutation seam.** Each send runs in a worker thread that holds the share's fence, re-checks
  the row inside it, and only then hands the facade call to the event loop
  (``_fenced``). A revoke takes the same fence, so it lands before the effect or after it, never
  between the check and the effect.
* **Server-minted operation ids.** A visitor never names an operation: ``record_turn`` mints it
  (with the visitor's retry key for idempotency), so a visitor can't claim an operator turn.
* **Approvals, start/stop and settings are not here** — they stay with the operator.
* **A mission-held session** can be watched, not sent to.
* **Uploads:** a visitor attaches only uploads they made through this link, and reads back only
  images this session's turns show. A file (an engine that takes files, #2518) is never served
  back to anyone. Limits and lifetime: ``public_uploads``.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import os
import re
import uuid

import anyio
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

from .. import (
    missions,
    native_attachments,
    native_images,
    prefs,
    presence,
    profile_avatar,
    public_calls,
    public_uploads,
    session_reads,
    share_api,
    share_guardrails,
    shares,
    template_secrets,
)
from .. import structured_runtime as runtime
from . import profile as profile_routes
from . import upload as upload_routes

MAX_TEXT = 20_000  # the facade's own per-turn text budget
MAX_PUBLIC_IMAGE_BYTES = native_images.MAX_IMAGE_BYTES
# A file (#2518): the operator's own upload cap, for an engine that takes any file.
MAX_PUBLIC_FILE_BYTES = upload_routes.MAX_UPLOAD_BYTES
# The extension a visitor's file keeps (its name never): short, plain, and never an image's, so a
# file the runtime would read as a picture is always one the bytes proved is a picture.
_FILE_EXT_RE = re.compile(r"\.[A-Za-z0-9]{1,10}")
# The size the public upload's body reaches the app in (``CoalescedUploadBody``), and so of each
# write to the staging file: about the most one upload holds in memory.
UPLOAD_WRITE_CHUNK = 1024 * 1024
EXPIRED_ATTACHMENT = "that attachment expired — re-attach it"
# Uploads stay on disk whether or not a turn attaches them; bound what one link can leave behind.
MAX_UPLOADS_PER_SHARE = 20
# The longest one upload request may stream its body. Bounding it is what makes an old reserved
# slot provably abandoned (see `shares.PENDING_UPLOAD_TTL_S`).
UPLOAD_READ_TIMEOUT_S = 60


log = logging.getLogger(__name__)

#: Slot reservations and releases in flight, so none is garbage-collected before it has run
#: (#1780).
_DETACHED: set[asyncio.Future] = set()


def _detached(awaitable) -> asyncio.Future:
    """Run `awaitable` as its own task: cancelling whoever awaits it (through a shield) never
    cancels it. Kept referenced until done; an error is logged, never lost."""
    task = asyncio.ensure_future(awaitable)
    _DETACHED.add(task)

    def done(t: asyncio.Future) -> None:
        _DETACHED.discard(t)
        # An HTTPException (a revoked link's 404) is an answer, already returned to whoever
        # awaited it: only an unexpected failure is worth a warning.
        if not t.cancelled() and t.exception() is not None:
            if not isinstance(t.exception(), HTTPException):
                log.warning("a detached upload-slot task failed", exc_info=t.exception())

    task.add_done_callback(done)
    return task


def _release(store, share_id: str, slot) -> asyncio.Future:
    """Hand a reserved upload slot back, in its own task (#1780). A slot whose install was
    journaled is dropped and confirmed instead (#2561, `public_uploads.release_slot`)."""
    return _detached(asyncio.to_thread(public_uploads.release_slot, store, share_id, slot))


async def _owned(awaitable, *, if_abandoned):
    """Await `awaitable` in its own task (#1780). If THIS await is cancelled (a client gone, a
    shutdown), the work still finishes, and `if_abandoned(result)` then runs on what it made, so
    nothing it reserved or wrote is left for a handler that is no longer there to use it."""
    task = _detached(awaitable)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:

        def landed(done: asyncio.Future) -> None:
            if not done.cancelled() and done.exception() is None:
                if_abandoned(done.result())

        task.add_done_callback(landed)
        raise


def _discard_upload(store, share_id: str, dest) -> asyncio.Future:
    """Remove an upload whose response never reached its visitor (#1780): nobody holds its
    handle, so it could only count against the link's cap. Deleted the way every unsent upload
    is (#2518): its row and bytes stay booked until the file is confirmed gone, and a delete that
    fails is retried by the sweep (`public_uploads.discard`)."""
    return _detached(asyncio.to_thread(public_uploads.discard, store, share_id, dest.name))


class CoalescedUploadBody:
    """Pure ASGI, the OUTERMOST layer (#2518): the public upload's body reaches the app in pieces of
    about ``UPLOAD_WRITE_CHUNK``, not as the server read them off the socket.

    Every ``@app.middleware`` layer is a ``BaseHTTPMiddleware`` that runs an anyio task group per
    body message it relays. With ~15 of them, that per-message cost, not the bytes, is what a
    stream of 64-256 KiB messages spends the event loop on: concurrent public uploads at loopback
    speed took send/event p95 past +200% (measured). Joined here, each layer sees ~1 MiB messages.
    At most one piece (plus the message that completed it) is held per upload. Every other
    request, and every non-body message, passes through untouched."""

    def __init__(self, app, *, path: str = "/api/public/upload", size: int | None = None):
        self.app, self.path, self.size = app, path, size

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "POST" or scope["path"] != self.path:
            return await self.app(scope, receive, send)
        size = self.size or UPLOAD_WRITE_CHUNK
        finished = False

        async def joined():
            nonlocal finished
            if finished:
                return await receive()
            parts, n = [], 0
            while True:
                message = await receive()
                if message["type"] != "http.request":
                    return message  # a disconnect: the request is over, its pieces with it
                body = message.get("body", b"")
                parts.append(body)
                n += len(body)
                more = message.get("more_body", False)
                if not more or n >= size:
                    finished = not more
                    body = parts[0] if len(parts) == 1 else b"".join(parts)
                    return {"type": "http.request", "body": body, "more_body": more}

        return await self.app(scope, joined, send)


class _Gone(Exception):
    """The link died between the request's first check and its mutation seam."""


def _no_store(resp: Response) -> Response:
    resp.headers["Cache-Control"] = "no-store"
    return resp


def _api_only(share: shares.Share) -> None:
    if share.kind != "api":
        raise HTTPException(status_code=404, detail="not found")


def _structured_error(e: runtime.StructuredError) -> HTTPException:
    # The facade's messages are written for an operator and can name internal state; a visitor
    # gets the status and a plain reason.
    if e.status == 404:
        return HTTPException(status_code=404, detail="this session is no longer available")
    if e.status == 409:
        return HTTPException(status_code=409, detail="the session can't take that right now")
    if e.status == 422:
        return HTTPException(status_code=422, detail="that request isn't valid for this session")
    return HTTPException(status_code=503, detail="the session is unavailable right now — try again")


async def _snapshot(key: str) -> dict:
    try:
        return await runtime.snapshot(key)
    except runtime.StructuredError as e:
        raise _structured_error(e) from None


def _redactor():
    try:
        return share_api.redactor()
    except template_secrets.RedactionUnavailable:
        raise HTTPException(
            status_code=503, detail="this session can't be shown right now — try again"
        ) from None


# The threads that hold a share's fence while its facade call runs. Their OWN small pool, never the
# shared default executor: a fence holder waits on a coroutine that itself needs default-executor
# threads (`asyncio.to_thread` inside the facade), so holders parked in the default pool could
# starve it and wedge the whole app (#1423 independent review). Sends on one share are also
# serialized by an asyncio lock first, so at most one thread per share waits on the fence.
_FENCE_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=8, thread_name_prefix="share-fence")
_SEND_LOCKS: dict[str, asyncio.Lock] = {}
# A facade call that never finishes must not hold the fence (and so block revoke) forever.
EFFECT_TIMEOUT_S = 120


def _send_lock(share_id: str) -> asyncio.Lock:
    lock = _SEND_LOCKS.get(share_id)
    if lock is None:
        lock = _SEND_LOCKS[share_id] = asyncio.Lock()
    return lock


async def _fenced(
    store: shares.ShareStore, share_id: str, effect, *, session_key: str | None = None
):
    """Run ``effect()`` — a zero-argument function returning the facade coroutine — on the event
    loop while a dedicated thread holds the share's fence and has re-checked, inside it, that the
    row is live (and, with ``session_key``, that no mission holds the session).

    The fence is a thread lock taken ONLY off the loop (see ``ShareStore.fence``); the loop stays
    free to run the facade call, and a revoke (also off the loop) waits for the effect or blocks
    it, never landing in between. ``effect()`` itself is called in that thread, so its own
    synchronous prelude (``record_turn``) runs under the fence too."""
    loop = asyncio.get_running_loop()

    def run():
        with store.fence(share_id):
            if store.active(share_id) is None:
                raise _Gone
            if session_key is not None:
                _not_mission_held(session_key)
            fut = asyncio.run_coroutine_threadsafe(effect(), loop)
            try:
                return fut.result(timeout=EFFECT_TIMEOUT_S)
            except concurrent.futures.TimeoutError:
                fut.cancel()
                raise

    async with _send_lock(share_id):
        try:
            return await loop.run_in_executor(_FENCE_POOL, run)
        except _Gone:
            raise HTTPException(status_code=404, detail="link unavailable") from None
        except runtime.StructuredError as e:
            raise _structured_error(e) from None
        except shares.ShareError as e:
            raise HTTPException(status_code=409, detail=str(e)) from None
        except concurrent.futures.TimeoutError:
            raise HTTPException(
                status_code=503, detail="the session didn't answer in time — try again"
            ) from None


async def _fenced_sync(store: shares.ShareStore, share_id: str, fn):
    """Run the synchronous ``fn()`` while a fence-pool thread holds the share's fence and has
    re-checked, inside it, that the row is live. For effects with no facade coroutine (the upload
    slot and the upload write): a revoke lands before them (they never run) or after."""

    def run():
        with store.fence(share_id):
            if store.active(share_id) is None:
                raise _Gone
            return fn()

    try:
        return await asyncio.get_running_loop().run_in_executor(_FENCE_POOL, run)
    except _Gone:
        raise HTTPException(status_code=404, detail="link unavailable") from None


async def submit_visitor_turn(
    store: shares.ShareStore,
    share: shares.Share,
    *,
    name: str | None,
    client_key: str,
    text: str,
    attachments: list[str] | None = None,
    expected: int | None = None,
    call: bool = False,
) -> dict:
    """Admit one visitor turn: the ONE path a typed message and a heard one (``call``, #2518 P3)
    both take. The mission hold, the link's fence with its row re-checked, the turn recorded under
    the client key with the guardrails bound at first admission, uploads claimed and settled by
    the outcome. A call turn's agent-only note also carries the spoken-answer instruction."""
    attachments = attachments or []
    await asyncio.to_thread(_not_mission_held, share.session_key)  # early, cheap refusal

    def effect():
        # The link's guardrails as they are NOW (#2518), read under the fence with the row
        # re-checked; bound to the turn at its first admission, so a retry replays them.
        def note() -> str:
            current = store.get(share.share_id)
            return share_guardrails.preamble(
                current.guardrails if current is not None else "",
                via=share_guardrails.VIA_PUBLIC_LINK,
                who=name,
                call=call,
            )

        # Under the fence, before the turn is recorded: the sweep drops unsent uploads under
        # the same fence, so these are still held now and, claimed, are kept while the send's
        # outcome is open (#2518). Only the outcome marks them sent.
        missing, claimed = store.claim_uploads(share.share_id, attachments, client_key)
        if missing:
            raise shares.ShareError(EXPIRED_ATTACHMENT)
        op, _fresh, preamble = store.record_turn(
            share_id=share.share_id,
            session_key=share.session_key,
            client_key=client_key,
            author=name,
            preamble=note,
        )

        async def submit():
            try:
                out = await runtime.submit_turn(
                    share.session_key,
                    operation_id=op,
                    text=text,
                    expected_revision=expected,
                    attachments=attachments or None,
                    # A retry key recorded before #2518 has no stored note: it is sent with
                    # today's, never unguarded. If that turn had already reached the session,
                    # the request no longer matches and this one retry is refused instead.
                    preamble=preamble or note(),
                )
            except runtime.StructuredError as e:
                if e.status < 500 and claimed:
                    # Refused before admission: no turn holds what THIS attempt claimed. A
                    # claim the key already held (an earlier attempt, outcome unknown) stays.
                    await asyncio.to_thread(
                        store.release_claims, share.share_id, client_key, claimed
                    )
                raise
            # Any other failure (a timeout, a lost worker) leaves the claim for reconcile.
            if attachments:
                await asyncio.to_thread(store.settle_sent, share.share_id, client_key, attachments)
            return out

        return submit()

    return await _fenced(store, share.share_id, effect, session_key=share.session_key)


def _not_mission_held(key: str) -> None:
    if missions.session_mission(key) is not None:
        raise HTTPException(
            status_code=409,
            detail="this session is part of a mission right now — you can watch, not send",
        )


async def _body(request: Request) -> dict:
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(status_code=422, detail="invalid JSON") from None
    if not isinstance(body, dict):
        raise HTTPException(status_code=422, detail="expected an object")
    return body


def _client_key(body: dict) -> str:
    raw = body.get("client_key")
    try:
        return str(uuid.UUID(str(raw)))
    except (ValueError, TypeError):
        raise HTTPException(status_code=422, detail="client_key must be a UUID") from None


async def _handle_or_503(share_id: str, stored: str) -> str:
    try:
        return await asyncio.to_thread(share_api.image_handle, share_id, stored)
    except template_secrets.SecretKeyUnavailable:
        raise HTTPException(status_code=503, detail="images are unavailable right now") from None


def register(app: FastAPI, *, store: shares.ShareStore, require_share) -> None:
    _view = require_share()
    _send = require_share(send=True)
    # A link that ends takes its completed, unsent uploads with it (#2518). Listeners run in the
    # revoking thread, after the revoke, and every revoke runs off the loop.
    store.on_end(lambda share_id: public_uploads.drop_link(store, share_id))

    def _authors(session_key: str) -> dict:
        """Whose turn each one was: this session's link visitors, and the paired instances that
        caused turns in it (#2057), which a visitor sees named as the owner names them."""
        federation = getattr(app.state, "federation", None)
        peers = {} if federation is None else federation.store.peer_authors(session_key)
        return share_api.with_peer_authors(store.authors(session_key), peers)

    def _decisions(session_key: str) -> list[dict]:
        """Who settled the session's newest requests: kinds and names, never a payload. A store
        that cannot be read lists none (the view itself still answers)."""
        federation = getattr(app.state, "federation", None)
        if federation is None:
            return []
        try:
            return share_api.decision_views(federation.store.decision_authors(session_key))
        except Exception:  # noqa: BLE001 — attribution is an extra, never the view's gate
            return []

    @app.get("/api/public/session")
    async def public_session(
        visitor=Depends(_view),  # noqa: B008 — a closure-local dependency
    ) -> Response:
        share = visitor.share
        _api_only(share)
        presence.default().touch(share.session_key, visitor.viewer, name=visitor.name)
        snap = await _snapshot(share.session_key)
        authors = await asyncio.to_thread(_authors, share.session_key)

        def build():
            # Off the loop: reading the secret store and redacting a full snapshot are real work,
            # and a slow projection must never stall every other request (#1423 review).
            view = share_api.project(snap, authors, _redactor(), share.share_id)
            view["link"] = share_api.link_id(share.share_id)
            return view

        try:
            view = await asyncio.to_thread(build)
        except template_secrets.SecretKeyUnavailable:  # image handles are keyed: fail closed
            raise HTTPException(
                status_code=503, detail="this session can't be shown right now — try again"
            ) from None
        # Who settled the newest requests (#2059): every viewer reads the same stored author.
        decisions = await asyncio.to_thread(_decisions, share.session_key)
        if decisions:
            view["decisions"] = decisions
        mission_held = await asyncio.to_thread(missions.session_mission, share.session_key)
        view["can_send"] = share.mode == "send" and not view["read_only"] and mission_held is None
        if share.mode == "send":
            # The uploads this link still holds (#2518): the composer marks any other it would
            # restore as expired. Names this link's own uploads were given, never anyone else's.
            view["held_uploads"] = await asyncio.to_thread(store.held_uploads, share.share_id)
        # Whether this link takes calls (#2518 P3): null when it offers none, else whether one can
        # start now ("ready"), one is in progress ("busy"), or its budget is used up ("spent").
        view["calls"] = await asyncio.to_thread(public_calls.call_state, store, share)
        view["mission_held"] = mission_held is not None
        # The operator's avatar (#1931): its version for `?v=`, or null — never the operator's
        # name, which a visitor never learns.
        view["operator_avatar"] = await asyncio.to_thread(profile_avatar.version)
        # The display name the operator chose to show visitors (#1942), or null — never the
        # login name.
        view["operator_name"] = await asyncio.to_thread(prefs.get_operator_name)
        # How far the owner has read (#2866), for a visitor who gave a name; no other visitor.
        if share.mode == "send" and visitor.name:
            view["reads"] = await asyncio.to_thread(
                session_reads.visitor_block, share.share_id, view["operator_name"]
            )
        # How many are connected (#1931): a count, never who.
        view["present"] = presence.default().count(share.session_key)
        return _no_store(JSONResponse(view))

    @app.get("/api/public/events")
    async def public_events(
        after: int = 0,
        limit: int = 1,
        visitor=Depends(_view),  # noqa: B008
    ) -> Response:
        share = visitor.share
        _api_only(share)
        presence.default().touch(share.session_key, visitor.viewer, name=visitor.name)
        limit = max(1, min(int(limit), 100))
        try:
            page = await runtime.events(share.session_key, after=max(0, int(after)), limit=limit)
        except runtime.StructuredError as e:
            raise _structured_error(e) from None
        try:
            link = await asyncio.to_thread(share_api.link_id, share.share_id)
        except template_secrets.SecretKeyUnavailable:
            raise HTTPException(
                status_code=503, detail="this session can't be shown right now — try again"
            ) from None
        return _no_store(JSONResponse(share_api.project_events(page, link)))

    @app.post("/api/public/seen")
    async def public_seen(request: Request, visitor=Depends(_send)) -> Response:  # noqa: B008
        """``{seq}``: the visitor has seen the session up to there (#2866). It moves their OWN
        position on this link and nothing else; the store checks the link again as it writes."""
        share = visitor.share
        _api_only(share)
        body = await _body(request)
        if set(body) != {"seq"} or not session_reads.valid_seq(body["seq"]):
            raise HTTPException(status_code=422, detail="send seq")
        try:
            _, seq = await session_reads.capped(share.session_key, body["seq"])
        except runtime.StructuredError as e:
            raise _structured_error(e) from None
        moved = await asyncio.to_thread(store.mark_read, share.share_id, visitor.name or "", seq)
        return _no_store(JSONResponse({"moved": moved}))

    @app.get("/api/public/uploads/{image}")
    async def public_upload(image: str, visitor=Depends(_view)) -> Response:  # noqa: B008
        """An image by its OPAQUE handle (``share_api.image_handle``), resolved server-side
        against the images this session's shown turns reference."""
        share = visitor.share
        _api_only(share)
        snap = await _snapshot(share.session_key)
        try:
            handles = await asyncio.to_thread(share_api.image_handles, snap, share.share_id)
        except template_secrets.SecretKeyUnavailable:
            raise HTTPException(
                status_code=503, detail="images are unavailable right now"
            ) from None
        stored = handles.get(image)
        if stored is None:
            raise HTTPException(status_code=404, detail="no such image")
        suffix = os.path.splitext(stored)[1].lower()
        mime = upload_routes.IMAGE_TYPES.get(suffix)
        if mime is None:
            raise HTTPException(status_code=404, detail="no such image")
        try:
            fd, st = upload_routes.open_upload(stored)
        except OSError:
            raise HTTPException(status_code=404, detail="no such image") from None
        fh = os.fdopen(fd, "rb")
        return StreamingResponse(
            upload_routes._iter_fd(fh, st.st_size),
            media_type=mime,
            headers={
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Content-Length": str(st.st_size),
            },
        )

    @app.get("/api/public/avatar")
    async def public_avatar(visitor=Depends(_view)) -> Response:  # noqa: B008
        """The operator's avatar (#1931), for an API link's visitor: the same gate as the
        transcript (cookie, live row, API links only), so it shows nothing a link doesn't."""
        _api_only(visitor.share)
        return profile_routes.avatar_response(await asyncio.to_thread(profile_avatar.read))

    @app.post("/api/public/upload")
    async def public_upload_image(
        request: Request,
        visitor=Depends(_send),  # noqa: B008
    ) -> Response:
        """A visitor's image, or any file when the engine takes files (#2518), as the RAW request
        body. It streams to a staging file as it arrives (``upload_routes.StagedUpload``), with a
        hard cap charged per chunk; nothing is gathered in memory beyond one write's worth. An
        image's format is sniffed from the bytes, never trusted from the header.

        ``?name=`` is the visitor's file name, used for ONE thing: a file that is not a picture
        keeps its plain extension (``.log``, ``.csv``) so the agent can tell what it holds. The
        stored name is ours either way, and a file is never served back to anyone."""
        share = visitor.share
        _api_only(share)
        await asyncio.to_thread(_not_mission_held, share.session_key)
        snap = await _snapshot(share.session_key)
        takes_images = bool(snap.get("images"))
        takes_files = bool(snap.get("files"))
        if not takes_images and not takes_files:
            raise HTTPException(status_code=409, detail="this session doesn't take files")
        cap = MAX_PUBLIC_FILE_BYTES if takes_files else MAX_PUBLIC_IMAGE_BYTES
        too_big = "files can be at most 25 MiB" if takes_files else "images can be at most 5 MiB"
        raw_ext = os.path.splitext(request.query_params.get("name") or "")[1]
        file_ext = (
            raw_ext.lower()
            if _FILE_EXT_RE.fullmatch(raw_ext) and raw_ext.lower() not in upload_routes.IMAGE_TYPES
            else ""
        )
        # What this upload may bring: what it declares, else the most it may send. Counted
        # instance-wide while it streams, and reserved against the link's budget with its slot.
        try:
            declared = int(request.headers.get("content-length") or "")
        except ValueError:
            declared = None
        if declared is not None and declared > cap:
            raise HTTPException(status_code=413, detail=too_big)
        want = cap if declared is None or declared < 0 else declared
        gate = public_uploads.IN_FLIGHT
        if not gate.admit(want):
            raise HTTPException(
                status_code=429,
                detail="too many uploads right now — try again in a few seconds",
                headers={"Retry-After": str(public_uploads.RETRY_AFTER_S)},
            )
        try:
            return await _receive_upload(
                request,
                share,
                cap=cap,
                too_big=too_big,
                want=want,
                file_ext=file_ext,
                takes_images=takes_images,
                takes_files=takes_files,
            )
        finally:
            # On the loop, no await: runs even when the handler is cancelled.
            gate.release(want)

    async def _receive_upload(
        request, share, *, cap, too_big, want, file_ext, takes_images, takes_files
    ):
        def reserve():
            try:
                return store.reserve_upload(
                    share.share_id,
                    MAX_UPLOADS_PER_SHARE,
                    want=want,
                    budget=public_uploads.MAX_RETAINED_BYTES_PER_SHARE,
                )
            except shares.UploadSpaceFull as e:
                mib = e.remaining // (1024 * 1024)
                raise HTTPException(
                    status_code=413,
                    detail=f"this link has {mib} MiB of upload space left"
                    if mib
                    else "this link has used all its upload space",
                ) from None

        # A slot is RESERVED before any byte is accepted (count + claim in one transaction), under
        # the share's fence with the row re-checked, so concurrent uploads can't slip under the cap
        # and a revoked link reserves nothing. It is handed back on any failure.
        # Owned by its own task (#1780, Hermes 7389): a handler cancelled while the reservation
        # commits never receives its slot, so the slot is given back once it lands.
        slot = await _owned(
            _fenced_sync(store, share.share_id, reserve),
            if_abandoned=lambda got: got is not None and _release(store, share.share_id, got),
        )
        if slot is None:
            raise HTTPException(
                status_code=429,
                detail="this link has uploaded enough files"
                if takes_files
                else "this link has uploaded enough images",
            )
        filled = False
        staged = None
        try:
            staged = await asyncio.to_thread(upload_routes.StagedUpload)
            limit = min(cap, want)

            async def read() -> bytes:
                # Each piece is written as it arrives (``CoalescedUploadBody`` makes them ~1 MiB),
                # off the loop; nothing else of the body is kept.
                size, head = 0, b""
                async for chunk in request.stream():
                    if not chunk:
                        continue
                    size += len(chunk)
                    if size > limit:
                        raise HTTPException(status_code=413, detail=too_big)
                    if len(head) < 16:
                        head += chunk[: 16 - len(head)]
                    await asyncio.to_thread(staged.write, chunk)
                    # The instance-wide rate: the next piece is read only on schedule.
                    delay = public_uploads.IN_FLIGHT.pace(len(chunk))
                    if delay > 0:
                        await asyncio.sleep(delay)
                return head

            # anyio's scope, never `asyncio.wait_for` (#1769): every `@app.middleware` layer is a
            # BaseHTTPMiddleware that cancels its own anyio scope after each body chunk, and under
            # a loop stall that swallowed wait_for's cancellation. The timeout was silently lost
            # and a stalled upload held its slot. A nested anyio scope's cancellation survives.
            try:
                with anyio.fail_after(UPLOAD_READ_TIMEOUT_S):
                    head = await read()
            except TimeoutError:
                raise HTTPException(status_code=408, detail="the upload took too long") from None
            if not staged.size:
                raise HTTPException(status_code=422, detail="empty upload")
            mime = native_images.sniff(head)
            # A picture is one the bytes prove is a picture AND the runtime can take as one; any
            # other upload of a files engine is a plain file (a 9 MiB PNG included), named so the
            # runtime never reads it as an image.
            is_image = mime is not None and takes_images and staged.size <= MAX_PUBLIC_IMAGE_BYTES
            if not is_image and not takes_files:
                if mime is not None:
                    raise HTTPException(status_code=413, detail="images can be at most 5 MiB")
                raise HTTPException(status_code=415, detail="only PNG, JPEG, GIF and WebP images")
            if is_image:
                ext = {v: k for k, v in upload_routes.IMAGE_TYPES.items()}.get(mime)
                stored_as = public_uploads.owned_name(slot, "image", ext or "")
            else:
                mime = native_attachments.FILE_MIME
                stored_as = public_uploads.owned_name(slot, "file", file_ext)
            size = staged.size

            def settle():
                # Under the fence, the row re-checked: a link revoked while the body streamed
                # stores nothing. Journal, link and booking are ONE fenced step (#2561): the
                # owned name is written onto the slot first, so an install whose booking never
                # happens stays findable by every cleanup, which takes the same fence. Naming
                # the staged bytes is a link, never a copy, and never replaces a file.
                if not store.journal_upload(share.share_id, slot, stored_as):
                    raise HTTPException(status_code=409, detail="the upload slot expired")
                try:
                    dest = upload_routes.commit_staged_as(staged, stored_as)
                except FileExistsError:
                    # Only this slot can own the name: it is left for the slot's cleanup.
                    raise HTTPException(status_code=409, detail="the upload slot expired") from None
                if not store.fill_upload(share.share_id, slot, dest.name, size):
                    # Cannot happen under the fence (a journaled slot is never removed outright);
                    # if it does, the journal keeps the file findable for the cleanup.
                    raise HTTPException(status_code=409, detail="the upload slot expired")
                return dest

            async def stored_with_handle():
                dest = await _fenced_sync(store, share.share_id, settle)
                if not is_image:
                    return dest, None  # a file has no read-back: nobody is ever served it
                try:
                    return dest, await _handle_or_503(share.share_id, dest.name)
                except BaseException:
                    # No handle (503): the visitor will never hold this upload, so it goes.
                    await asyncio.shield(_discard_upload(store, share.share_id, dest))
                    raise

            # Owned too (Hermes 7391): cancelled after the fill commits (or while its read-back
            # handle is made), the stored file and row would otherwise count against the cap
            # with no visitor holding their handle. After this, nothing awaits before the answer.
            dest, image = await _owned(
                stored_with_handle(),
                if_abandoned=lambda done: _discard_upload(store, share.share_id, done[0]),
            )
            filled = True
        finally:
            # Both started before anything is awaited, each its own task, awaited together through
            # a shield (#1780): this `finally` also runs when the handler is cancelled from
            # outside (a client gone, a shutdown), inside the middleware's cancelled anyio scope,
            # which cancels every await here. A release awaited directly was cancelled with it and
            # the slot stayed reserved; the tasks finish whatever happens to this await.
            cleanup = []
            if staged is not None:
                # The staging name goes on every path (a stored upload has its own name by now).
                cleanup.append(_detached(asyncio.to_thread(staged.discard)))
            if not filled:
                cleanup.append(_release(store, share.share_id, slot))
            if cleanup:
                await asyncio.shield(asyncio.gather(*cleanup))
        # `stored` is the name THIS visitor attaches by (it is ours — "shared-image"/"shared-file"
        # plus a timestamp — so it carries no operator filename); `image` is a picture's read-back
        # handle, and null for a file.
        return _no_store(
            JSONResponse(
                {
                    "stored": dest.name,
                    "image": image,
                    "mime": mime,
                },
                status_code=201,
            )
        )

    @app.post("/api/public/turns")
    async def public_turn(
        request: Request,
        visitor=Depends(_send),  # noqa: B008
    ) -> Response:
        share = visitor.share
        _api_only(share)
        body = await _body(request)
        client_key = _client_key(body)
        text = body.get("text")
        if not isinstance(text, str) or not text.strip():
            raise HTTPException(status_code=422, detail="text is required")
        if len(text) > MAX_TEXT:
            raise HTTPException(status_code=422, detail="that message is too long")
        attachments = body.get("attachments") or []
        if not isinstance(attachments, list) or not all(isinstance(a, str) for a in attachments):
            raise HTTPException(status_code=422, detail="attachments must be a list of names")
        for stored in attachments:
            state = await asyncio.to_thread(store.upload_state, share.share_id, stored)
            if state is None:
                # Uploads share one folder; a visitor attaches only what THEY uploaded here.
                raise HTTPException(status_code=422, detail="attach files you uploaded here")
            if state == "expired":
                # Dropped unsent (#2518): refused by name, never sent without it.
                raise HTTPException(status_code=422, detail=EXPIRED_ATTACHMENT)
        expected = body.get("expected_revision")
        if expected is not None and (isinstance(expected, bool) or not isinstance(expected, int)):
            raise HTTPException(status_code=422, detail="expected_revision must be an integer")
        out = await submit_visitor_turn(
            store,
            share,
            name=visitor.name,
            client_key=client_key,
            text=text,
            attachments=attachments,
            expected=expected,
        )
        state = out.get("state") if isinstance(out, dict) else None
        return _no_store(
            JSONResponse({"state": state}, status_code=202 if state == "running" else 200)
        )

    @app.post("/api/public/interrupt")
    async def public_interrupt(
        request: Request,
        visitor=Depends(_send),  # noqa: B008
    ) -> Response:
        """Stop the turn that is running now (the composer's Stop)."""
        share = visitor.share
        _api_only(share)
        body = await _body(request)
        turn_id = body.get("turn_id")
        if not isinstance(turn_id, str) or not turn_id:
            raise HTTPException(status_code=422, detail="turn_id is required")
        await asyncio.to_thread(_not_mission_held, share.session_key)
        snap = await _snapshot(share.session_key)
        # A turn the agent runs for itself (#1438) is the operator's to stop, never a visitor's:
        # refused by name, not left to the active-turn check below.
        if any(
            t.get("kind") == "agent" and t.get("turn_id") == turn_id
            for t in snap.get("turns") or []
        ) or turn_id == (snap.get("native") or {}).get("background_turn"):
            raise HTTPException(
                status_code=403, detail="only the owner can interrupt the agent's own turn"
            )
        if snap.get("active_turn") != turn_id:
            raise HTTPException(status_code=409, detail="that turn isn't running")
        op = str(uuid.uuid4())
        await _fenced(
            store,
            share.share_id,
            lambda: runtime.interrupt(share.session_key, operation_id=op, turn_id=turn_id),
            session_key=share.session_key,
        )
        return _no_store(JSONResponse({"interrupted": True}, status_code=202))

    @app.post("/api/public/send-now")
    async def public_send_now(
        request: Request,
        visitor=Depends(_send),  # noqa: B008
    ) -> Response:
        """Deliver a message queued through THIS link now. An operator's queued message, or
        another link's, is not theirs to push ahead. (Per link, not per visitor: names are
        self-chosen, so two people on one link are not told apart.)"""
        share = visitor.share
        _api_only(share)
        body = await _body(request)
        queued = body.get("queued_turn_id")
        if not isinstance(queued, str) or not queued:
            raise HTTPException(status_code=422, detail="queued_turn_id is required")
        await asyncio.to_thread(_not_mission_held, share.session_key)
        snap = await _snapshot(share.session_key)
        authors = await asyncio.to_thread(_authors, share.session_key)
        mine = {
            t.get("turn_id")
            for t in snap.get("turns") or []
            if (authors.get(t.get("operation_id")) or {}).get("share_id") == share.share_id
        }
        if queued not in mine:
            raise HTTPException(status_code=403, detail="you can only send your own message now")
        # The operator turn running now, else a turn the agent runs for itself that the worker
        # advertises it can interrupt (#1427) — the same target the operator pane picks.
        active = snap.get("active_turn")
        native = snap.get("native") or {}
        if not active and native.get("send_now_background") == "interrupt":
            active = native.get("background_turn")
        if not active:
            raise HTTPException(status_code=409, detail="nothing is running to send it into")
        op = str(uuid.uuid4())
        await _fenced(
            store,
            share.share_id,
            lambda: runtime.send_now(
                share.session_key, operation_id=op, turn_id=active, queued_turn_id=queued
            ),
            session_key=share.session_key,
        )
        return _no_store(JSONResponse({"sent": True}, status_code=202))
