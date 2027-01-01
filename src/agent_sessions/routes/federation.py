"""Federation routes (#1246) — pairing this instance with another BattleLab.

Operator API (a session for reads; every write also needs ``csrf_guard``, which carries the
Origin/Referer check):

* ``GET    /api/federation``                         — this instance, its peers, open pairings
* ``POST   /api/federation/invites``                 — mint a one-time invite (shown once)
* ``DELETE /api/federation/invites/{id}``            — withdraw it
* ``POST   /api/federation/pairings``                — ``{invite}``: accept another instance's
* ``POST   /api/federation/pairings/{id}/confirm``   — the short code matches
* ``POST   /api/federation/pairings/{id}/deny``
* ``PATCH  /api/federation/peers/{peer_id}``         — ``{name}``
* ``POST   /api/federation/peers/{peer_id}/revoke``

Sharing an API session with a peer (#2054; to suggest or send as well, #2057) or a terminal
session (#2056; view only, always). The owner's side:

* ``GET    /api/federation/grants?session=<key>``    — the live grants (of one session)
* ``GET    /api/federation/grants?peer=<peer_id>``   — the live grants to one peer, with titles
* ``POST   /api/federation/grants``                  — ``{session_key, peer_id, level, expires_in,
  accept_risk}``; ``level`` is ``view`` unless named, ``send`` needs ``accept_risk: true``, and
  a terminal session takes ``view`` only
* ``PATCH  /api/federation/grants/{grant_id}``       — ``{revision, expires_in?, level?,
  accept_risk?, guardrails?}``; ``guardrails`` (#2518) is committed in the SAME transaction as
  the level and expiry, so a raised grant never runs a turn under the instructions it replaced
* ``POST   /api/federation/grants/{grant_id}/revoke``

A revoke or a change that cannot get the grant's fence (a delivery under it is in flight) commits
nothing and answers ``503 busy``; so does a peer revoke.

What a peer suggests (#2057). Only these routes decide, and only an operator session reaches them:

* ``GET    /api/federation/suggestions?session=<key>`` — suggestions with their text
* ``POST   /api/federation/suggestions/{id}/approve`` — ``{text?}``: the operator may edit first
* ``POST   /api/federation/suggestions/{id}/reject``

The receiving side (reads only; each read is a verb on the owner's live channel, and the owner
checks its grant for that call):

* ``GET    /api/federation/remote``                  — what trusted peers share with this instance
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/snapshot``
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/events?after=&limit=&wait=``
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/history?before=``
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/frame?have=&wait=`` — a shared TERMINAL
  session's current screen as a redacted text frame (#2056)

Leaving a share (#2201): the receiving instance gives up ONE session a peer shares with it, of
either kind and any level. The share ends on the owner, as its own Revoke would end it:

* ``POST   /api/federation/remote/{peer_id}/{grant_id}/leave`` — ``{revision?}``: the revision
  the operator was shown (absent: the mirrored one). A write sent ONCE. Only ``200`` proves the
  share ended: then this instance drops its row and its bell rows for that grant. ``404
  no_grant`` proves nothing (a stale revision answers it while the share is live): the rows
  stay and the owner's list is read again in the background, never the write. ``503
  peer_offline`` (it never left), ``429 busy`` (the owner committed nothing), ``504 peer_lost``
  / ``timeout`` (not known) keep the rows too. Nothing is ever hidden locally

Writing to a session a peer shares (#2057; the owner decides on every call, whatever the mirror
says). ``client_key`` is the browser's retry key, a UUID, passed through unchanged and never
minted here:

* ``POST   /api/federation/remote/{peer_id}/{grant_id}/suggest`` — ``{client_key, text, actor?}``
* ``POST   /api/federation/remote/{peer_id}/{grant_id}/turns``   — ``{client_key, text, actor?,
  expected_revision?}``
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/suggestions``
* ``POST   /api/federation/remote/{peer_id}/{grant_id}/suggestions/{id}/withdraw``
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/operations/{client_key}`` — what became
  of one message this instance submitted (``input.status``, #2061): ``{known: false}``, a sent
  message's ``handoff``, or a suggestion's ``state``. A read: no text goes either way. Unknown
  is "the owner has no such key now", never "it did not arrive"

Working together on a shared session (#2059). The owner's side:

* ``GET    /api/federation/grants`` entries carry ``watching`` (the peer read the session within
  the last 30 s; in memory, a bit, nothing more) and ``notes`` (how many notes that grant's
  thread shows, #2062; a number). With ``?session=`` the answer also has ``ended_threads``:
  that session's grants that ended within the seven-day notes grace and still hold a thread
  (``grant_id``, ``peer_id``, ``peer_name``, ``notes``, ``readable_until``), so the operator can
  open one again; nothing of any note
* ``GET    /api/federation/access-requests?session=<key>`` — what peers ask for, with their note
* ``POST   /api/federation/access-requests/{id}/decline`` — there is NO approve route: granting
  is the grant change above (``PATCH …/grants/{grant_id}``, ``accept_risk`` for ``send``)
* ``GET    /api/federation/grants/{grant_id}/notes`` — the thread (also for 7 days after the
  grant ended; no verb reads it then)
* ``POST   /api/federation/grants/{grant_id}/notes`` — ``{client_key, text, actor?}`` →
  ``{note, seq}`` (``seq``: the add's change number)
* ``PATCH  /api/federation/grants/{grant_id}/notes/{note_id}`` — ``{text}``: one's own note
* ``DELETE /api/federation/grants/{grant_id}/notes/{note_id}`` — one's own note; a tombstone stays
* ``POST   /api/federation/grants/{grant_id}/notes/{note_id}/hide`` — any note: gone for the peer
* ``POST   /api/federation/grants/{grant_id}/notes/read`` — ``{seq}``

The receiving side (each call is a verb on the owner's live channel; nothing of a note or a
request is stored here):

* ``POST   /api/federation/remote/{peer_id}/{grant_id}/access`` — ``{level, note?}``
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/access``
* ``POST   /api/federation/remote/{peer_id}/{grant_id}/access/withdraw`` — take the pending
  request back (#2062); answers what the status read answers
* ``POST   /api/federation/remote/{peer_id}/{grant_id}/decisions`` — ``{request_id, offer, choice,
  options?, client_key, actor?}``: answer one pending request; ``offer`` is the snapshot's
  ``offer`` of that request, sent back unchanged; ``choice`` is a decision KIND
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/notes?after=&limit=&cursor=``
* ``POST   /api/federation/remote/{peer_id}/{grant_id}/notes`` — ``{client_key, text, actor?}``
* ``PATCH  /api/federation/remote/{peer_id}/{grant_id}/notes/{note_id}`` — ``{text}``
* ``DELETE /api/federation/remote/{peer_id}/{grant_id}/notes/{note_id}``
* ``POST   /api/federation/remote/{peer_id}/{grant_id}/notes/read`` — ``{seq}``
* ``POST   /api/federation/remote/{peer_id}/{grant_id}/continue`` — ``{target_engine, mode}``:
  prepare a brief for a NEW LOCAL session; returns ``{handle, preview, meta}``
* ``GET    /api/federation/remote/{peer_id}/{grant_id}/continue/{handle}`` — the preview again
* ``POST   /api/federation/remote/{peer_id}/{grant_id}/continue/{handle}/create`` — ``{cwd}``:
  re-reads the source with the handle's bound revision, then creates; else nothing is created

No channel answers ``503 peer_offline``: for a write that is a statement that nothing was sent,
so a write whose channel ended after the request was handed to it answers ``504 peer_lost``
instead (it may have been carried out; ask ``…/operations/{client_key}``, or for a
working-together write read what it changed: the snapshot's ``decisions``, the notes thread,
``…/access``), as a write that timed out answers ``504 timeout``. A read answers
``503 peer_offline`` in both cases. An answer the owner withheld after its handler ran
(``answer_lost``: its byte budget, a size cap) is ``504 peer_lost`` for a write as well, and
``429 busy`` for a read.

A refusal by the owner to a READ is re-resolved once (the mirror is refreshed and the call
repeated under the current revision); a grant that is still refused, or no longer listed,
answers ``404``. A refused WRITE is never repeated: it answers ``404`` at once and the mirror
is refreshed in the background. The writes: leave (#2201), suggest, turns,
withdraw, and of working together the access request and its withdrawal (#2062), the decision
answer, a note's add, edit, delete and read mark, and Continue here's create (pinned to its
handle's revision). The reads:
snapshot, events, history, frame, suggestions, a submitted message's status, access status, the
notes thread, and Continue here's prepare (its handle is bound to the revision that ANSWERED).
What a peer returns is validated (``federation/remote.py``) and passed on as data; it is never a
path, a key or HTML here.

The wire (no cookie, no CSRF, no ``AUTH_MODE``):

* ``WS /ws/fed`` — the ONE door another instance uses. It is authenticated by the Noise
  handshake inside it (:mod:`federation.channel`): until that completes with a trusted key or a
  live invite, the other side gets handshake frames and nothing else. The upgrade is refused
  without reading a byte while this instance has no trusted peer and no open invite, and in any
  process that is not the store's federation owner. There is deliberately no
  federation HTTP route on the wire: the ``none``-mode middleware gives cookie-less HTTP requests
  an admin session, and a WebSocket never passes through it.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
import os
import re
import uuid

from fastapi import Depends, FastAPI, Request, WebSocket
from fastapi.responses import JSONResponse
from starlette.websockets import WebSocketDisconnect

from .. import artifact_store, brand, chat_store, error_text, read_receipts, repo_store, view_text
from ..error_text import said
from ..federation import channel as ch
from ..federation import (
    continue_here,
    endpoints,
    frames,
    grants,
    identity,
    inbox,
    inputs,
    notes,
    notices,
    offers,
    remote,
    repo_outbox,
    repo_remote,
    repos,
    sharing,
    store,
    together,
    uploads,
)
from ..federation.service import Federation, FederationError

NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
PREFIX = "/api/federation"
WS_PATH = "/ws/fed"
BODY_MAX = 16 * 1024
#: The whole grants list's wait for a locked store, in seconds (#2228): shared by every read the
#: handler makes, so a busy file answers `busy` inside it rather than one wait per read.
GRANTS_READ_DEADLINE_S = 5.0


def _json(payload: object, status: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status, headers=NO_STORE)


def _said_json(payload: object, status: int = 200) -> JSONResponse:
    """:func:`_json` with the sentences of ours in ``payload`` in the reader's language (#2614
    L2 F): a refusal, a pairing's outcome. Only for payloads made of our words, codes and the
    peers' names as plain values: never a note, a transcript or anything else a peer wrote."""
    return _json(view_text.localize(payload), status)


def _error(exc: FederationError) -> JSONResponse:
    return _said_json({"detail": exc.detail, "code": exc.code}, exc.status)


async def _body(request: Request) -> dict:
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and int(declared) > BODY_MAX:
        raise FederationError(
            "too_large",
            said("request body is too large", "errorsFederation.route.requestBodyTooLarge"),
            status=413,
        )
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > BODY_MAX:
            raise FederationError(
                "too_large",
                said("request body is too large", "errorsFederation.route.requestBodyTooLarge"),
                status=413,
            )
        chunks.append(chunk)
    try:
        payload = json.loads(b"".join(chunks) or b"{}")
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise FederationError(
            "invalid",
            said("request body is not valid JSON", "errorsFederation.route.requestBodyValidJson"),
        ) from None
    if not isinstance(payload, dict):
        raise FederationError(
            "invalid",
            said(
                "request body must be a JSON object", "errorsFederation.route.requestBodyJsonObject"
            ),
        )
    return payload


#: A refused read of a remote session as an HTTP status. ``no_grant`` is 404 whatever the owner's
#: reason was (it does not say); everything not listed is the peer failing to answer usefully.
_READ_STATUS = {
    sharing.NO_GRANT: 404,
    "peer_offline": 503,
    "unavailable": 503,
    "busy": 429,
    "conflict": 409,
    "invalid": 422,
    "timeout": 504,
    # A write whose answer was lost with the channel: it may have been carried out. The same
    # class as a timeout, never the 503 that says nothing was sent.
    remote.PEER_LOST: 504,
    "held": 409,
    "not_found": 404,
    "too_large": 413,
    "owner_only": 403,
    "not_pending": 409,
    "not_possible": 422,
    # Files and Send now on a shared session (#2518).
    "expired": 410,
    "full": 429,
    "not_mine": 403,
}
_READ_DETAIL = error_text.Words(
    "errorsFederation.read.",
    {
        sharing.NO_GRANT: "this session is not shared with this instance",
        "peer_offline": "the instance that shares this session is not connected",
        "unavailable": "the session can't be shown right now — try again",
        "busy": "the other instance is busy — try again",
        "conflict": "the session's history changed — read it again",
        "invalid": "that request isn't valid for this session",
        "timeout": "the other instance did not answer in time — send it again to see the outcome",
        remote.PEER_LOST: (
            "the connection to the other instance ended before it answered — it may or may not"
            " have arrived"
        ),
        "held": "that session is part of a mission right now — you can watch, not write",
        "not_found": "no such suggestion or note",
        "too_large": "that message is too long to send to another instance",
        "owner_only": "only the operator of that instance can give that answer",
        "not_pending": "that request is no longer waiting for an answer",
        "not_possible": "that isn't possible for this kind of share",
        "expired": "that attachment expired — re-attach it",
        "full": "this share has uploaded enough files",
        "not_mine": "you can only send your own message now",
    },
)


def _read_error(exc: remote.ReadError) -> FederationError:
    status = _READ_STATUS.get(exc.code, 502)
    code = exc.code if exc.code in _READ_STATUS else "bad_answer"
    detail = _READ_DETAIL.get(code) or said(
        "the other instance sent an answer this one refused", "errorsFederation.read.badAnswer"
    )
    return FederationError(code, detail, status=status)


def _remote_ids(peer_id: str, grant_id: str) -> None:
    """Shapes first: anything else is not a remote session this instance could hold."""
    if not identity.PEER_ID_RE.fullmatch(peer_id) or not grants.valid_grant_id(grant_id):
        raise FederationError("no_grant", _READ_DETAIL[sharing.NO_GRANT], status=404)


def _message(body: dict, *allowed: str) -> dict:
    """The arguments of ``input.suggest`` / ``input.send`` from an operator's request. Shapes
    only: the owner validates again and decides. ``client_key`` is passed on exactly as the
    browser sent it; this instance never mints one."""
    if set(body) - {"client_key", "text", "actor", *allowed}:
        raise FederationError(
            "invalid", said("unknown field", "errorsFederation.common.unknownField")
        )
    client_key, text = body.get("client_key"), body.get("text")
    try:
        canonical = isinstance(client_key, str) and str(uuid.UUID(client_key)) == client_key
    except ValueError:
        canonical = False
    if not canonical:
        raise FederationError(
            "invalid",
            said(
                "client_key must be a UUID in its canonical form",
                "errorsFederation.route.clientKeyUuidCanonical",
            ),
        )
    if not isinstance(text, str) or not text.strip():
        raise FederationError(
            "invalid", said("text is required", "errorsFederation.common.textRequired")
        )
    if len(text) > inputs.MAX_TEXT:
        raise FederationError(
            "invalid", said("that message is too long", "errorsFederation.common.messageTooLong")
        )
    out: dict = {"client_key": client_key, "text": text}
    actor = body.get("actor")
    if actor is not None:
        if not isinstance(actor, str) or len(actor) > 4 * store.NAME_MAX:
            raise FederationError(
                "invalid",
                said("actor must be a short label", "errorsFederation.route.actorShortLabel"),
            )
        out["actor"] = actor
    return out


#: The bytes one upload request from the browser carries (#2518): this instance forwards them to
#: the owner in ``uploads.CHUNK_MAX`` chunks, paced, so one request is a second or two of work.
UPLOAD_SLICE_MAX = 64 * 1024
#: The extension a file keeps on its way to the owner; its name never leaves this instance.
_EXT_RE = re.compile(r"\.[A-Za-z0-9]{1,10}")


async def _slice(request: Request) -> bytes:
    """One upload slice: the raw body, at most :data:`UPLOAD_SLICE_MAX` bytes, never empty."""
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and int(declared) > UPLOAD_SLICE_MAX:
        raise FederationError(
            "too_large",
            said("an upload slice is at most 64 KiB", "errorsFederation.route.uploadSliceMostKib"),
            status=413,
        )
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > UPLOAD_SLICE_MAX:
            raise FederationError(
                "too_large",
                said(
                    "an upload slice is at most 64 KiB", "errorsFederation.route.uploadSliceMostKib"
                ),
                status=413,
            )
        chunks.append(chunk)
    if not total:
        raise FederationError(
            "invalid", said("an upload slice has bytes", "errorsFederation.route.uploadSliceBytes")
        )
    return b"".join(chunks)


def _file_ext(name: object) -> str:
    """The plain extension of the browser's file name, or nothing. An image's is not kept: the
    owner names a picture by what its bytes are."""
    if not isinstance(name, str) or len(name) > 512:
        return ""
    ext = os.path.splitext(name)[1]
    return ext.lower() if _EXT_RE.fullmatch(ext) and uploads.valid_ext(ext.lower()) else ""


def _client_key(body: dict) -> str:
    """The browser's retry key, passed on exactly as it was sent; never minted here."""
    client_key = body.get("client_key")
    try:
        canonical = isinstance(client_key, str) and str(uuid.UUID(client_key)) == client_key
    except ValueError:
        canonical = False
    if not canonical:
        raise FederationError(
            "invalid",
            said(
                "client_key must be a UUID in its canonical form",
                "errorsFederation.route.clientKeyUuidCanonical",
            ),
        )
    return client_key  # type: ignore[return-value]


def _actor(body: dict, out: dict) -> None:
    actor = body.get("actor")
    if actor is not None:
        if not isinstance(actor, str) or len(actor) > 4 * store.NAME_MAX:
            raise FederationError(
                "invalid",
                said("actor must be a short label", "errorsFederation.route.actorShortLabel"),
            )
        out["actor"] = actor


def _only(body: dict, *allowed: str) -> None:
    if set(body) - set(allowed):
        raise FederationError(
            "invalid", said("unknown field", "errorsFederation.common.unknownField")
        )


def _note_text(body: dict) -> str:
    text = body.get("text")
    if not notes.valid_text(text):
        raise FederationError(
            "invalid",
            said(
                f"a note is 1 to {notes.TEXT_MAX} characters of plain text",
                "errorsFederation.route.noteCharactersPlainText",
                textMax=str(notes.TEXT_MAX),
            ),
        )
    return text  # type: ignore[return-value]


def _note_id(note_id: str) -> str:
    if not grants.valid_grant_id(note_id):
        raise FederationError(
            "not_found", said("no such note", "errorsFederation.route.noSuchNote"), status=404
        )
    return note_id


def _owner_actor(body: dict) -> str:
    """The operator's optional display label on their own note, cleaned like a peer name."""
    raw = body.get("actor")
    if raw is None or raw == "":
        return ""
    try:
        return store.clean_name(raw)
    except store.Invalid:
        raise FederationError(
            "invalid", said("actor must be a short label", "errorsFederation.route.actorShortLabel")
        ) from None


def _query_int(raw: str | None, name: str, *, default: int, low: int, high: int) -> int:
    if raw is None:
        return default
    if not (raw.isascii() and raw.isdigit()) or len(raw) > 18 or not low <= int(raw) <= high:
        raise FederationError(
            "invalid",
            said(
                f"{name} is out of range", "errorsFederation.route.fieldOutOfRange", name=str(name)
            ),
        )
    return int(raw)


def _query_wait(raw: str | None) -> float:
    if raw is None:
        return 0.0
    try:
        wait = float(raw)
    except ValueError:
        raise FederationError(
            "invalid",
            said("wait must be a number of seconds", "errorsFederation.route.waitNumberSeconds"),
        ) from None
    if not math.isfinite(wait) or not 0 <= wait <= sharing.WAIT_MAX_S:
        raise FederationError(
            "invalid",
            said(
                f"wait must be 0-{int(sharing.WAIT_MAX_S)} seconds",
                "errorsFederation.route.waitSeconds",
                max=str(int(sharing.WAIT_MAX_S)),
            ),
        )
    return wait


class _ServerTransport:
    """An accepted Starlette WebSocket as a :class:`channel.FrameTransport`."""

    def __init__(self, ws: WebSocket) -> None:
        self._ws = ws

    async def send(self, data: bytes) -> None:
        try:
            await self._ws.send_bytes(data)
        except (WebSocketDisconnect, RuntimeError, OSError) as exc:
            raise ch.ChannelClosed() from exc

    async def recv(self) -> bytes:
        try:
            message = await self._ws.receive()
        except (WebSocketDisconnect, RuntimeError, OSError) as exc:
            raise ch.ChannelClosed() from exc
        data = message.get("bytes")
        # A text frame, a disconnect, or a frame no Noise message can be: the connection is over.
        if message.get("type") != "websocket.receive" or not isinstance(data, bytes):
            raise ch.ChannelClosed()
        if len(data) > ch.WIRE_MAX:
            raise ch.ChannelClosed()
        return data

    async def close(self) -> None:
        with contextlib.suppress(Exception):
            await self._ws.close()


def register(app: FastAPI, *, federation: Federation, logged_in, csrf_guard) -> None:
    def guarded(fn, status: int = 200, *, words: bool = False):
        """``fn``'s answer, or its refusal in the reader's language. ``words``: the answer holds
        sentences of ours too (a pairing's outcome), rendered the same way; every other answer is
        sent exactly as built (#2614 L2 F)."""
        answer = _said_json if words else _json

        async def run(*args, **kwargs):
            try:
                return answer(await fn(*args, **kwargs), status)
            except FederationError as exc:
                return _error(exc)
            except grants.GrantError as exc:
                return _said_json({"detail": exc.detail, "code": exc.code}, exc.status)
            except inputs.InputError as exc:
                payload = {"detail": exc.detail, "code": exc.code}
                if exc.state is not None:
                    payload["state"] = exc.state  # the decision that won
                return _said_json(payload, exc.status)
            except remote.ReadError as exc:
                return _error(_read_error(exc))
            except continue_here.ContinueError as exc:
                return _said_json({"detail": exc.detail, "code": exc.code}, exc.status)
            except store.StoreBusy as exc:
                # The FILE was locked longer than the request may wait (#2228): retryable, and
                # its message names no path, SQL or lock.
                return _said_json({"detail": error_text.of(exc), "code": "busy"}, exc.status)
            except store.StoreError as exc:
                return _said_json({"detail": error_text.of(exc), "code": "store"}, exc.status)

        return run

    @app.get(PREFIX, dependencies=[Depends(logged_in)])
    async def federation_state() -> JSONResponse:
        return await guarded(_state, words=True)()

    async def _state() -> dict:
        return federation.snapshot()

    @app.post(f"{PREFIX}/invites", dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def federation_invite_create() -> JSONResponse:
        async def run() -> dict:
            return federation.create_invite()

        return await guarded(run)()

    @app.delete(
        f"{PREFIX}/invites/{{invite_id}}", dependencies=[Depends(logged_in), Depends(csrf_guard)]
    )
    async def federation_invite_cancel(invite_id: str) -> JSONResponse:
        async def run() -> dict:
            federation.cancel_invite(invite_id)
            return federation.snapshot()

        return await guarded(run, words=True)()

    @app.post(f"{PREFIX}/pairings", dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def federation_pairing_accept(request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            return federation.accept_invite(body.get("invite"))

        return await guarded(run, words=True)()

    @app.post(
        f"{PREFIX}/pairings/{{pairing_id}}/confirm",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_pairing_confirm(pairing_id: str) -> JSONResponse:
        return await guarded(federation.confirm, words=True)(pairing_id)

    @app.post(
        f"{PREFIX}/pairings/{{pairing_id}}/deny",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_pairing_deny(pairing_id: str) -> JSONResponse:
        return await guarded(federation.deny, words=True)(pairing_id)

    @app.patch(
        f"{PREFIX}/peers/{{peer_id}}", dependencies=[Depends(logged_in), Depends(csrf_guard)]
    )
    async def federation_peer_rename(peer_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            return federation.rename(peer_id, body.get("name"))

        return await guarded(run, words=True)()

    @app.post(
        f"{PREFIX}/peers/{{peer_id}}/revoke",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_peer_revoke(peer_id: str) -> JSONResponse:
        return await guarded(federation.revoke, words=True)(peer_id)

    # ── grants: what this instance shares with a peer (#2054) ─────────
    def _grant_view(
        grant: store.Grant, peers: dict[str, store.Peer], counts: dict[str, int] | None = None
    ) -> dict:
        peer = peers.get(grant.peer_id)
        view = {
            **grants.public(grant),
            # The owner's own text (#2518), on the owner's own list only.
            "guardrails": grant.guardrails,
            "peer_name": peer.name if peer else "",
            # The peer read this session within the last 30 s (#2059). In memory; one bit.
            "watching": grant.state == "live" and federation.watching.watching(grant.grant_id),
        }
        if counts is not None:
            # How many notes the thread with this peer shows (#2062): a number for the
            # operator's own strip, nothing of any note.
            view["notes"] = counts.get(grant.grant_id, 0)
        return view

    async def _changed(grant: store.Grant) -> dict:
        """After a grant change: tell the peer (a hint, best effort; on the event loop, where
        the channel lives), then answer the operator."""
        federation.notify_share_changed(grant.peer_id)
        if grant.state != "live":
            federation.watching.forget(grant.grant_id)  # presence is only under a live grant
        # A grant that ended or was lowered withdrew its pending suggestions in the same
        # transaction, a grant that ended also its access request, and a raise may have granted
        # one: their bell rows go now.
        federation.background(asyncio.to_thread(notices.retract, federation.store))

        def answer() -> dict:
            peers = {p.peer_id: p for p in federation.store.list_peers()}
            return {
                "grant": _grant_view(grant, peers),
                "generation": federation.store.generation(),
            }

        return await asyncio.to_thread(answer)

    @app.get(f"{PREFIX}/grants", dependencies=[Depends(logged_in)])
    async def federation_grants(session: str = "", peer: str = "") -> JSONResponse:
        def read() -> dict:
            # ONE wait budget for every read below (#2228): a locked file answers `busy` within
            # it, never one five-second wait per read.
            with store.request_deadline(GRANTS_READ_DEADLINE_S):
                return listing()

        def listing() -> dict:
            if peer and not identity.PEER_ID_RE.fullmatch(peer):
                raise FederationError(
                    "not_found",
                    said("unknown peer", "errorsFederation.common.unknownPeer"),
                    status=404,
                )
            rows = grants.listing(federation.store, session or None)
            peers = {p.peer_id: p for p in federation.store.list_peers()}
            shown = [g for g in rows if not peer or g.peer_id == peer]
            counts = federation.store.note_counts([g.grant_id for g in shown])
            views = [_grant_view(g, peers, counts) for g in shown]
            ended: list[dict] = []
            if session and not peer:
                # The threads of this session's ENDED grants that the operator may still read
                # (seven days, #2062): the strip's way back into one. A grant, a name, a count
                # and when the notes go; nothing of any note.
                gone = grants.ended_threads(federation.store, session)
                gone_counts = federation.store.note_counts([g.grant_id for g in gone])
                ended = [
                    {
                        "grant_id": g.grant_id,
                        "peer_id": g.peer_id,
                        "peer_name": peers[g.peer_id].name if g.peer_id in peers else "",
                        "notes": gone_counts.get(g.grant_id, 0),
                        "readable_until": (g.ended_at or g.expires_at) + store.NOTES_GRACE_S,
                    }
                    for g in gone
                ]
            if peer:
                # The per-peer list is shown without its sessions' panes around it (Settings →
                # Peers), so it carries each session's title: the operator's own, on their own
                # instance. A session that cannot be read has an empty one.
                titles = grants.titles([g["session_key"] for g in views])
                for view in views:
                    view["title"] = titles.get(view["session_key"], "")
            return {
                "grants": views,
                **({"ended_threads": ended} if session and not peer else {}),
                "generation": federation.store.generation(),
                "levels": list(grants.LEVELS),
                # What a request that names no level gets. Never `send`.
                "default_level": grants.DEFAULT_LEVEL,
                "default_expires_in": dict(grants.DEFAULT_EXPIRY_S),
                "max_expires_in": grants.MAX_EXPIRY_S,
                "max_expires_in_by_level": dict(grants.MAX_EXPIRY_BY_LEVEL),
                # Shown before the operator sends `accept_risk: true` for a `send` grant.
                "send_risk": grants.SEND_RISK,
            }

        async def run() -> dict:
            return await asyncio.to_thread(read)

        return await guarded(run)()

    @app.post(f"{PREFIX}/grants", dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def federation_grant_create(request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            # Off the loop: it waits for the session's archive fence and scans the provider.
            grant = await asyncio.to_thread(
                lambda: grants.create(
                    federation.store,
                    session_key=body.get("session_key"),
                    peer_id=body.get("peer_id"),
                    level=body.get("level", grants.DEFAULT_LEVEL),
                    expires_in=body.get("expires_in"),
                    accept_risk=body.get("accept_risk", False),
                    guardrails=body.get("guardrails", ""),
                )
            )
            return await _changed(grant)

        return await guarded(run, 201)()

    @app.patch(
        f"{PREFIX}/grants/{{grant_id}}", dependencies=[Depends(logged_in), Depends(csrf_guard)]
    )
    async def federation_grant_change(grant_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            grant = await asyncio.to_thread(
                lambda: grants.change(
                    federation.store,
                    grant_id,
                    expires_in=body.get("expires_in"),
                    revision=body.get("revision"),
                    level=body.get("level"),
                    accept_risk=body.get("accept_risk", False),
                    guardrails=body.get("guardrails"),
                )
            )
            return await _changed(grant)

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/grants/{{grant_id}}/revoke",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_grant_revoke(grant_id: str) -> JSONResponse:
        async def run() -> dict:
            grant = await asyncio.to_thread(grants.revoke, federation.store, grant_id)
            # Its peer's unsent files and transfers go with it (#2518).
            federation.background(uploads.drop_grant(federation, grant.grant_id))
            return await _changed(grant)

        return await guarded(run)()

    # ── suggestions: what a peer proposes, decided by the operator (#2057) ──
    async def _decided(suggestion: store.Suggestion) -> dict:
        def answer() -> dict:
            peers = {p.peer_id: p for p in federation.store.list_peers()}
            return {"suggestion": inputs.view(suggestion, peers)}

        return await asyncio.to_thread(answer)

    @app.get(f"{PREFIX}/suggestions", dependencies=[Depends(logged_in)])
    async def federation_suggestions(session: str = "") -> JSONResponse:
        async def run() -> dict:
            rows = await asyncio.to_thread(inputs.listing, federation.store, session or None)
            return {"suggestions": rows}

        return await guarded(run)()

    @app.post(f"{PREFIX}/suggestions/{{suggestion_id}}/approve")
    async def federation_suggestion_approve(
        suggestion_id: str,
        request: Request,
        user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            if set(body) - {"text"}:
                raise FederationError(
                    "invalid", said("unknown field", "errorsFederation.common.unknownField")
                )
            # THE approval. This route is the only caller of `decide_approve` (a source scan
            # pins it): no automation mode, no model and no other route reaches it.
            made = await inputs.decide_approve(
                federation, suggestion_id, text=body.get("text"), approver=str(user)
            )
            return await _decided(made)

        return await guarded(run)()

    @app.post(f"{PREFIX}/suggestions/{{suggestion_id}}/reject")
    async def federation_suggestion_reject(
        suggestion_id: str,
        user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        async def run() -> dict:
            gone = await inputs.decide_reject(federation, suggestion_id, approver=str(user))
            return await _decided(gone)

        return await guarded(run)()

    # ── access requests: a peer asks, the operator's GRANT CHANGE answers (#2059) ──
    @app.get(f"{PREFIX}/access-requests", dependencies=[Depends(logged_in)])
    async def federation_access_requests(session: str = "") -> JSONResponse:
        async def run() -> dict:
            rows = await asyncio.to_thread(
                together.access_listing, federation.store, session or None
            )
            return {"access_requests": rows}

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/access-requests/{{request_id}}/decline",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_access_decline(request_id: str) -> JSONResponse:
        async def run() -> dict:
            # Declining narrows. There is deliberately no approve route: a request never
            # changes a grant, the operator's own grant change does.
            def decline() -> dict:
                gone = together.decline_access(federation.store, request_id)
                peers = {p.peer_id: p for p in federation.store.list_peers()}
                return {"access_request": together.access_view(gone, peers)}

            return await asyncio.to_thread(decline)

        return await guarded(run)()

    # ── notes: the operator's side of a grant's thread (#2059) ────────
    async def _note_answer(grant_id: str, note: store.Note) -> dict:
        """After the operator changed a thread: hint its peer (a grant id, no data; on the
        event loop, where the channel lives), then answer the operator."""
        grant = await asyncio.to_thread(federation.store.get_grant, grant_id)
        if grant is not None and grant.state == "live":
            federation.hint(grant.peer_id, "note.changed", grant.grant_id)
        return {"note": notes.owner_note(note)}

    @app.get(f"{PREFIX}/grants/{{grant_id}}/notes", dependencies=[Depends(logged_in)])
    async def federation_notes(grant_id: str) -> JSONResponse:
        async def run() -> dict:
            return await asyncio.to_thread(notes.owner_thread, federation.store, grant_id)

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/grants/{{grant_id}}/notes",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_note_add(grant_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            _only(body, "client_key", "text", "actor")
            note = await asyncio.to_thread(
                lambda: notes.owner_add(
                    federation.store,
                    grant_id,
                    client_key=_client_key(body),
                    text=body.get("text"),
                    actor=_owner_actor(body),
                )
            )
            # The add's change number, as `note.add` answers the peer: the browser puts the
            # note into its thread at once, ordered against its reads (#2062).
            return {**(await _note_answer(grant_id, note)), "seq": note.position}

        return await guarded(run, 201)()

    @app.post(
        f"{PREFIX}/grants/{{grant_id}}/notes/read",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_notes_read(grant_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            _only(body, "seq")
            unread = await asyncio.to_thread(
                notes.owner_read, federation.store, grant_id, body.get("seq")
            )
            return {"unread": unread}

        return await guarded(run)()

    @app.patch(
        f"{PREFIX}/grants/{{grant_id}}/notes/{{note_id}}",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_note_edit(grant_id: str, note_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            _only(body, "text")
            note = await asyncio.to_thread(
                lambda: notes.owner_edit(federation.store, grant_id, note_id, text=body.get("text"))
            )
            return await _note_answer(grant_id, note)

        return await guarded(run)()

    @app.delete(
        f"{PREFIX}/grants/{{grant_id}}/notes/{{note_id}}",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_note_delete(grant_id: str, note_id: str) -> JSONResponse:
        async def run() -> dict:
            note = await asyncio.to_thread(notes.owner_delete, federation.store, grant_id, note_id)
            return await _note_answer(grant_id, note)

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/grants/{{grant_id}}/notes/{{note_id}}/hide",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_note_hide(grant_id: str, note_id: str) -> JSONResponse:
        async def run() -> dict:
            note = await asyncio.to_thread(notes.owner_hide, federation.store, grant_id, note_id)
            return await _note_answer(grant_id, note)

        return await guarded(run)()

    # ── remote: what peers share with this instance (#2054) ───────────
    @app.get(f"{PREFIX}/remote", dependencies=[Depends(logged_in)])
    async def federation_remote() -> JSONResponse:
        async def run() -> dict:
            return {"remote": await asyncio.to_thread(remote.listing, federation)}

        return await guarded(run)()

    @app.get(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/snapshot", dependencies=[Depends(logged_in)]
    )
    async def federation_remote_snapshot(peer_id: str, grant_id: str) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            view = await remote.read(
                federation, peer_id, grant_id, "session.snapshot", {}, check=remote.check_snapshot
            )
            # The operator opened the shared session: its "shared with you" row is read (#2059).
            federation.background(asyncio.to_thread(inbox.opened, peer_id, grant_id))
            return view

        return await guarded(run)()

    @app.get(f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/events", dependencies=[Depends(logged_in)])
    async def federation_remote_events(
        peer_id: str,
        grant_id: str,
        after: str | None = None,
        limit: str | None = None,
        wait: str | None = None,
        reads: str | None = None,
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            held = _query_wait(wait)
            if reads is not None and not read_receipts.valid_tag(reads):
                raise FederationError(
                    "invalid",
                    said(
                        "reads is the tag of an earlier answer",
                        "errorsFederation.common.readsTagEarlierAnswer",
                    ),
                )
            extra = {
                # Sent only by a page whose snapshot carried `reads` (#2866): an older owner
                # refuses an argument it does not know.
                **({"reads": reads} if reads is not None else {}),
                "after": _query_int(after, "after", default=0, low=0, high=grants.REVISION_MAX),
                "limit": _query_int(
                    limit,
                    "limit",
                    default=sharing.EVENTS_LIMIT_MAX,
                    low=1,
                    high=sharing.EVENTS_LIMIT_MAX,
                ),
                "wait": held,
            }
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "session.events",
                extra,
                check=remote.check_events,
                # The wait plus a margin: the channel's 20 s default would fire before a 20 s
                # wait answers.
                timeout=remote.events_timeout(held),
            )

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/seen",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_seen(peer_id: str, grant_id: str, request: Request) -> JSONResponse:
        """``{seq}``: this operator has seen the shared session up to there (#2866). The page
        calls it only when the owner's snapshot carries `reads`."""

        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "seq")
            seq = body.get("seq")
            if type(seq) is not int or not 0 <= seq <= grants.REVISION_MAX:
                raise FederationError("invalid", said("send seq", "errorsFederation.route.sendSeq"))
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "session.seen",
                {"seq": seq},
                check=remote.check_seen,
                retry=False,
            )

        return await guarded(run)()

    @app.get(f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/history", dependencies=[Depends(logged_in)])
    async def federation_remote_history(
        peer_id: str, grant_id: str, before: str | None = None
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            if not chat_store.valid_turn_id(before):
                raise FederationError(
                    "invalid",
                    said("before must be a turn id", "errorsFederation.route.beforeTurnId"),
                )
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "session.history",
                {"before": before},
                check=remote.check_history,
            )

        return await guarded(run)()

    @app.get(f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/frame", dependencies=[Depends(logged_in)])
    async def federation_remote_frame(
        peer_id: str, grant_id: str, have: str | None = None, wait: str | None = None
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            if have is not None and not frames.valid_fingerprint(have):
                raise FederationError(
                    "invalid",
                    said(
                        "have must be a frame's fingerprint",
                        "errorsFederation.route.haveFingerprint",
                    ),
                )
            held = _query_wait(wait)
            extra: dict = {"wait": held}
            if have is not None:
                extra["have"] = have
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "terminal.frame",
                extra,
                check=lambda doc: remote.check_frame(doc, have),
                timeout=remote.events_timeout(held),
                kind=grants.KIND_TERMINAL,
            )

        return await guarded(run)()

    # ── remote: writing to a session a peer shares (#2057) ────────────
    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/suggest",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_suggest(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            extra = _message(await _body(request))
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "input.suggest",
                extra,
                check=remote.check_suggestion,
                retry=False,  # a refused write is answered as it is, never repeated
            )

        return await guarded(run, 201)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/turns",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_turn(peer_id: str, grant_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            extra = _message(body, "expected_revision", "attachments", "call")
            # Said on this operator's call (#2518 P4, `voice_session`): the owner phrases the
            # answer for speech and names the turn, which the call follows. Only ever `true`.
            call = body.get("call", False)
            if call is not False and call is not True:
                raise FederationError(
                    "invalid", said("call must be true", "errorsFederation.route.callTrue")
                )
            if call:
                extra["call"] = True
            expected = body.get("expected_revision")
            if expected is not None:
                if type(expected) is not int or not 0 <= expected <= grants.REVISION_MAX:
                    raise FederationError(
                        "invalid",
                        said(
                            "expected_revision must be an integer",
                            "errorsFederation.route.expectedRevisionInteger",
                        ),
                    )
                extra["expected_revision"] = expected
            handles = body.get("attachments")
            if handles is not None:
                # Handles the owner gave this instance for finished uploads (#2518).
                if (
                    not isinstance(handles, list)
                    or len(handles) > uploads.ATTACHMENTS_MAX
                    or not all(grants.valid_grant_id(h) for h in handles)
                ):
                    raise FederationError(
                        "invalid",
                        said(
                            "attachments must be upload handles",
                            "errorsFederation.route.attachmentsUploadHandles",
                        ),
                    )
                if handles:
                    extra["attachments"] = handles
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "input.send",
                extra,
                check=lambda doc: remote.check_sent(doc, call=call),
                # Past the owner's handler timeout: its own `timeout` answer arrives first.
                timeout=remote.INPUT_CALL_TIMEOUT_S,
                retry=False,  # a refused write is answered as it is, never repeated
            )

        return await guarded(run, 202)()

    # ── remote: files and Send now on a session a peer shares (#2518) ──
    # Called only when the owner lists the tool in its snapshot (`tools`): an owner on an older
    # build does not know these verbs, and an unknown verb counts against the channel.
    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/send-now",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_send_now(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "queued_turn_id")
            queued = body.get("queued_turn_id")
            if not chat_store.valid_turn_id(queued):
                raise FederationError(
                    "invalid",
                    said(
                        "queued_turn_id must be a turn id",
                        "errorsFederation.route.queuedTurnIdTurn",
                    ),
                )
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "input.send_now",
                {"queued_turn_id": queued},
                check=remote.check_sent_now,
                timeout=remote.INPUT_CALL_TIMEOUT_S,
                retry=False,  # a write: never repeated
            )

        return await guarded(run, 202)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/uploads",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_upload_begin(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        """Begin (or find again, by the browser's retry key) one file for the next message. The
        answer says how many bytes the owner has: a browser that lost an answer resumes there.
        The file's name stays here; only its plain extension goes to the owner."""

        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "client_key", "name", "size")
            size = body.get("size")
            if type(size) is not int or not 1 <= size <= uploads.MAX_FILE_BYTES:
                raise FederationError(
                    "too_large",
                    said(
                        "a file for another instance is at most 5 MiB",
                        "errorsFederation.route.fileAnotherInstanceMost",
                    ),
                    status=413,
                )
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "input.upload_begin",
                {
                    "client_key": _client_key(body),
                    "size": size,
                    "ext": _file_ext(body.get("name")),
                },
                check=remote.check_upload_begun,
                retry=False,  # a write: never repeated (a repeat by the browser is safe)
            )

        return await guarded(run, 201)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/uploads/{{upload_id}}",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_upload_slice(
        peer_id: str, grant_id: str, upload_id: str, request: Request, offset: str | None = None
    ) -> JSONResponse:
        """Up to 64 KiB of one file, from byte ``offset``, as the raw body. Forwarded in paced
        chunks; the answer is what the owner has received."""

        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            if not grants.valid_grant_id(upload_id):
                raise FederationError("expired", _READ_DETAIL["expired"], status=410)
            at = _query_int(offset, "offset", default=-1, low=0, high=uploads.MAX_FILE_BYTES)
            if at < 0:
                raise FederationError(
                    "invalid", said("offset is required", "errorsFederation.route.offsetRequired")
                )
            data = await _slice(request)
            return await remote.upload_slice(federation, peer_id, grant_id, upload_id, at, data)

        return await guarded(run)()

    async def _upload_ref(peer_id, grant_id, upload_id, verb, check) -> dict:
        _remote_ids(peer_id, grant_id)
        if not grants.valid_grant_id(upload_id):
            raise FederationError("expired", _READ_DETAIL["expired"], status=410)
        return await remote.read(
            federation,
            peer_id,
            grant_id,
            verb,
            {"upload_id": upload_id},
            check=check,
            retry=False,  # a write: never repeated (both are safe to repeat by hand)
        )

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/uploads/{{upload_id}}/end",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_upload_end(
        peer_id: str, grant_id: str, upload_id: str
    ) -> JSONResponse:
        async def run() -> dict:
            return await _upload_ref(
                peer_id, grant_id, upload_id, "input.upload_end", remote.check_upload_ended
            )

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/uploads/{{upload_id}}/cancel",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_upload_cancel(
        peer_id: str, grant_id: str, upload_id: str
    ) -> JSONResponse:
        async def run() -> dict:
            return await _upload_ref(
                peer_id, grant_id, upload_id, "input.upload_cancel", remote.check_upload_cancelled
            )

        return await guarded(run)()

    @app.get(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/suggestions", dependencies=[Depends(logged_in)]
    )
    async def federation_remote_suggestions(peer_id: str, grant_id: str) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "input.suggestions",
                {},
                check=remote.check_suggestions,
                # A read: a refusal is re-resolved once, as for the other receiving reads.
            )

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/suggestions/{{suggestion_id}}/withdraw",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_withdraw(
        peer_id: str, grant_id: str, suggestion_id: str
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            if not grants.valid_grant_id(suggestion_id):
                raise FederationError(
                    "not_found",
                    said("no such suggestion", "errorsFederation.route.noSuchSuggestion"),
                    status=404,
                )
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "input.withdraw",
                {"suggestion_id": suggestion_id},
                check=remote.check_suggestion,
                retry=False,  # a refused write is answered as it is, never repeated
            )

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/leave",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_leave(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "revision")
            revision = body.get("revision")
            if revision is not None and not grants.valid_revision(revision):
                raise FederationError(
                    "invalid",
                    said(
                        "revision must be the share's listed revision",
                        "errorsFederation.route.revisionShareListedRevision",
                    ),
                )
            # It narrows: this instance gives up one share (#2201). Sent once; only the owner's
            # `ok` removes anything here (`remote.leave`).
            return await remote.leave(federation, peer_id, grant_id, revision)

        return await guarded(run)()

    @app.get(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/operations/{{client_key}}",
        dependencies=[Depends(logged_in)],
    )
    async def federation_remote_operation(
        peer_id: str, grant_id: str, client_key: str
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            try:
                canonical = len(client_key) == 36 and str(uuid.UUID(client_key)) == client_key
            except ValueError:
                canonical = False
            if not canonical:
                raise FederationError(
                    "invalid",
                    said(
                        "client_key must be a UUID in its canonical form",
                        "errorsFederation.route.clientKeyUuidCanonical",
                    ),
                )
            # A read: a refusal is re-resolved once, as for the other receiving reads. An API
            # grant's verb: a mirrored terminal grant is `no_grant` here, without a call.
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "input.status",
                {"client_key": client_key},
                check=remote.check_status,
                kind=grants.KIND_API,
            )

        return await guarded(run)()

    # ── remote: working together on a session a peer shares (#2059) ───
    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/access",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_access_request(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "level", "note")
            level, note = body.get("level"), body.get("note")
            if not isinstance(level, str) or level not in grants.LEVELS[1:]:
                raise FederationError(
                    "invalid",
                    said(
                        "level must be suggest or send", "errorsFederation.route.levelSuggestSend"
                    ),
                )
            extra: dict = {"level": level}
            if note not in (None, ""):
                if not notes.valid_text(note) or len(note) > store.ACCESS_NOTE_MAX:
                    raise FederationError(
                        "invalid",
                        said(
                            f"note is at most {store.ACCESS_NOTE_MAX} characters of plain text",
                            "errorsFederation.route.noteMostCharactersPlain",
                            accessNoteMax=str(store.ACCESS_NOTE_MAX),
                        ),
                    )
                extra["note"] = note
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "access.request",
                extra,
                check=remote.check_access,
                retry=False,  # a refused write is answered as it is, never repeated
            )

        return await guarded(run, 201)()

    @app.get(f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/access", dependencies=[Depends(logged_in)])
    async def federation_remote_access_status(peer_id: str, grant_id: str) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "access.status",
                {},
                check=remote.check_access_status,
                # A read: a refusal is re-resolved once, as for the other receiving reads.
            )

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/access/withdraw",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_access_withdraw(peer_id: str, grant_id: str) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            # It narrows: this instance takes its own pending request back (#2062).
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "access.withdraw",
                {},
                check=remote.check_access_status,
                retry=False,  # a refused write is returned as it is, never repeated
            )

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/decisions",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_decision(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "request_id", "offer", "choice", "options", "client_key", "actor")
            # Shapes only: the owner validates again, resolves the request and decides.
            extra: dict = {"client_key": _client_key(body)}
            # The `offer` the snapshot showed for this request, unchanged: it is what binds
            # the answer to that exact request on the owner.
            if not offers.valid_token(body.get("offer")):
                raise FederationError(
                    "invalid", said("offer is required", "errorsFederation.route.offerRequired")
                )
            extra["offer"] = body["offer"]
            for name in ("request_id", "choice"):
                if not isinstance(body.get(name), str) or not body[name]:
                    raise FederationError(
                        "invalid",
                        said(
                            f"{name} is required",
                            "errorsFederation.route.fieldRequired",
                            name=str(name),
                        ),
                    )
                extra[name] = body[name]
            if body.get("options") is not None:
                extra["options"] = body["options"]
            _actor(body, extra)
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "decision.answer",
                extra,
                check=remote.check_decision,
                # Past the owner's handler timeout: its own `timeout` answer arrives first.
                timeout=remote.INPUT_CALL_TIMEOUT_S,
                retry=False,  # a refused write is answered as it is, never repeated
            )

        return await guarded(run)()

    @app.get(f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/notes", dependencies=[Depends(logged_in)])
    async def federation_remote_notes(
        peer_id: str,
        grant_id: str,
        after: str | None = None,
        limit: str | None = None,
        cursor: str | None = None,
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            extra: dict = {
                "after_seq": _query_int(after, "after", default=0, low=0, high=grants.REVISION_MAX),
                "limit": _query_int(
                    limit, "limit", default=notes.PAGE_MAX, low=0, high=notes.PAGE_MAX
                ),
            }
            if cursor is not None:
                extra["cursor"] = _note_id(cursor)
            # Passed on to the operator's pane as data and kept nowhere on this instance.
            return await remote.read(
                federation, peer_id, grant_id, "note.list", extra, check=remote.check_notes
            )

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/notes",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_note_add(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "client_key", "text", "actor")
            extra: dict = {"client_key": _client_key(body), "text": _note_text(body)}
            _actor(body, extra)
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "note.add",
                extra,
                check=remote.check_note,
                retry=False,  # a refused write is answered as it is, never repeated
            )

        return await guarded(run, 201)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/notes/read",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_notes_read(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "seq")
            seq = body.get("seq")
            if type(seq) is not int or not 0 <= seq <= grants.REVISION_MAX:
                raise FederationError(
                    "invalid",
                    said("seq must be a change number", "errorsFederation.common.seqChangeNumber"),
                )
            answer = await remote.read(
                federation,
                peer_id,
                grant_id,
                "note.read",
                {"seq": seq},
                check=remote.check_unread,
                # It moves the owner's read mark: a write, never repeated.
                retry=False,  # a refused write is answered as it is, never repeated
            )
            # Read: this instance's bell row for the thread goes when nothing is left unread.
            federation.background(
                asyncio.to_thread(inbox.notes_read, peer_id, grant_id, answer["unread"])
            )
            return answer

        return await guarded(run)()

    @app.patch(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/notes/{{note_id}}",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_note_edit(
        peer_id: str, grant_id: str, note_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "text")
            extra = {"note_id": _note_id(note_id), "text": _note_text(body)}
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "note.edit",
                extra,
                check=remote.check_note,
                retry=False,  # a refused write is answered as it is, never repeated
            )

        return await guarded(run)()

    @app.delete(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/notes/{{note_id}}",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_note_delete(
        peer_id: str, grant_id: str, note_id: str
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            return await remote.read(
                federation,
                peer_id,
                grant_id,
                "note.delete",
                {"note_id": _note_id(note_id)},
                check=remote.check_note,
                retry=False,  # a refused write is answered as it is, never repeated
            )

        return await guarded(run)()

    # ── remote: Continue here, a NEW LOCAL session from what was shared (#2059) ──
    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/continue",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_continue_prepare(
        peer_id: str, grant_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "target_engine", "mode")
            return await continue_here.prepare(
                federation,
                peer_id,
                grant_id,
                target_engine=body.get("target_engine"),
                mode=body.get("mode", "quick"),
            )

        return await guarded(run)()

    @app.get(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/continue/{{handle}}",
        dependencies=[Depends(logged_in)],
    )
    async def federation_continue_preview(peer_id: str, grant_id: str, handle: str) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            return continue_here.preview(handle, peer_id, grant_id)

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/remote/{{peer_id}}/{{grant_id}}/continue/{{handle}}/create",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_continue_create(
        peer_id: str, grant_id: str, handle: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_ids(peer_id, grant_id)
            body = await _body(request)
            _only(body, "cwd", "bypass")
            # THE admission point: the source is read again, with the handle's bound revision,
            # before anything is created (`continue_here.create`).
            return await continue_here.create(
                federation,
                handle,
                peer_id,
                grant_id,
                cwd=body.get("cwd"),
                bypass=body.get("bypass", False),
            )

        return await guarded(run, 201)()

    # ── shared artifact repositories (#2347 P2) ───────────────────────
    # Host side: the operator gives a paired instance access to one repository hosted here.
    def _repo_grant_view(grant: store.RepoGrant, peers: dict, names: dict) -> dict:
        peer = peers.get(grant.peer_id)
        return {
            **repos.public(grant),
            "peer_name": peer.name if peer else "",
            "repo_name": names.get(grant.repo_id, ""),
            # Where that operator's browser opens this BattleLab's links (#2709): from the peer's
            # direct endpoint, or None (relay, unknown): the link is then copied as a path.
            "link_base": endpoints.browser_base(peer.endpoints) if peer else None,
        }

    def _host_peer_id() -> str | None:
        """This instance's own federation fingerprint: the id a paired receiver files it under,
        so a link it copies names the receiver's existing route (#2709). None without a key."""
        try:
            return federation.peer_id
        except FederationError:
            return None

    def _repo_names() -> dict:
        return {r["id"]: r["name"] for r in repo_store.list_repos()}

    def _repo_access(repo_id: str | None) -> dict:
        with store.request_deadline(GRANTS_READ_DEADLINE_S):
            if repo_id is not None and repo_store.peer_repo(repo_id) is None:
                raise FederationError(
                    "not_found",
                    said("unknown repository", "errorsFederation.common.unknownRepository"),
                    status=404,
                )
            peers = {p.peer_id: p for p in federation.store.list_peers()}
            names = _repo_names()
            rows = [
                g
                for g in federation.store.list_repo_grants(repo_id=repo_id)
                if g.repo_id in names and g.peer_id in peers and peers[g.peer_id].trusted
            ]
            return {
                "grants": [_repo_grant_view(g, peers, names) for g in rows],
                "host_peer_id": _host_peer_id(),
                "levels": list(repos.LEVELS),
                "default_level": repos.DEFAULT_LEVEL,
                "default_expires_in": {k: repos.DEFAULT_EXPIRY_S[k] for k in repos.LEVELS},
                "max_expires_in_by_level": {k: repos.MAX_EXPIRY_BY_LEVEL[k] for k in repos.LEVELS},
            }

    def _repo_id_or_404(repo_id: str) -> str:
        if not artifact_store.ID_RE.fullmatch(repo_id):
            raise FederationError(
                "not_found",
                said("unknown repository", "errorsFederation.common.unknownRepository"),
                status=404,
            )
        return repo_id

    async def _repo_changed(grant: store.RepoGrant) -> dict:
        # The peer is told at once; the round would tell it too, a little later.
        federation.notify_repo_changed(grant.peer_id)

        def answer() -> dict:
            peers = {p.peer_id: p for p in federation.store.list_peers()}
            return {"grant": _repo_grant_view(grant, peers, _repo_names())}

        return await asyncio.to_thread(answer)

    @app.get(f"{PREFIX}/repo-access", dependencies=[Depends(logged_in)])
    async def federation_repo_access_all() -> JSONResponse:
        async def run() -> dict:
            return await asyncio.to_thread(_repo_access, None)

        return await guarded(run)()

    @app.get(f"{PREFIX}/repos/{{repo_id}}/access", dependencies=[Depends(logged_in)])
    async def federation_repo_access(repo_id: str) -> JSONResponse:
        async def run() -> dict:
            return await asyncio.to_thread(_repo_access, _repo_id_or_404(repo_id))

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/repos/{{repo_id}}/access",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_repo_access_give(repo_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            _only(body, "peer_id", "level", "expires_in")
            grant = await asyncio.to_thread(
                lambda: repos.create(
                    federation.store,
                    repo_id=_repo_id_or_404(repo_id),
                    peer_id=body.get("peer_id"),
                    level=body.get("level"),
                    expires_in=body.get("expires_in"),
                )
            )
            return await _repo_changed(grant)

        return await guarded(run, 201)()

    @app.patch(
        f"{PREFIX}/repo-access/{{grant_id}}",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_repo_access_change(grant_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            _only(body, "expires_in", "revision", "level")
            grant = await asyncio.to_thread(
                lambda: repos.change(
                    federation.store,
                    grant_id,
                    expires_in=body.get("expires_in"),
                    revision=body.get("revision"),
                    level=body.get("level"),
                )
            )
            return await _repo_changed(grant)

        return await guarded(run)()

    @app.post(
        f"{PREFIX}/repo-access/{{grant_id}}/revoke",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_repo_access_end(grant_id: str) -> JSONResponse:
        async def run() -> dict:
            grant = await asyncio.to_thread(repos.revoke, federation.store, grant_id)
            return await _repo_changed(grant)

        return await guarded(run)()

    # Receiving side: what paired instances give this instance, from the mirror.
    def _remote_repo_ids(peer_id: str, repo_id: str) -> None:
        if not identity.PEER_ID_RE.fullmatch(peer_id) or not artifact_store.ID_RE.fullmatch(
            repo_id
        ):
            raise FederationError(
                "not_found",
                said("no such repository", "errorsFederation.route.noSuchRepository"),
                status=404,
            )

    @app.get(f"{PREFIX}/remote-repos", dependencies=[Depends(logged_in)])
    async def federation_remote_repos() -> JSONResponse:
        async def run() -> dict:
            return {"repositories": await asyncio.to_thread(repo_remote.listing, federation)}

        return await guarded(run)()

    @app.get(f"{PREFIX}/remote-repos/{{peer_id}}/{{repo_id}}", dependencies=[Depends(logged_in)])
    async def federation_remote_repo(peer_id: str, repo_id: str) -> JSONResponse:
        async def run() -> dict:
            _remote_repo_ids(peer_id, repo_id)
            detail = await asyncio.to_thread(repo_remote.repo_detail, federation, peer_id, repo_id)
            if detail is None:
                raise FederationError(
                    "not_found",
                    said(
                        "this repository is not shared with this instance",
                        "errorsFederation.route.repositorySharedInstance",
                    ),
                    status=404,
                )
            # The operator opened it: read the host again, in the background (its items may be
            # older than the last change); the page polls and sees the new rows.
            if detail["connected"]:
                federation.refresh_remote_repos_if_older(peer_id, repo_remote.REFRESH_ON_VIEW_S)
            return detail

        return await guarded(run, words=True)()

    #: How a failed open answers (#2709): the item page tells these apart by `code`.
    _OPEN_STATUS = {"peer_offline": 503, "busy": 503, "unavailable": 503, "store_full": 507}

    def _open_failed(exc: repo_remote.CopyFailed) -> FederationError:
        return FederationError(
            exc.code,
            brand.named(repo_remote.COPY_WORDS.get(exc.code, exc.code)),
            status=_OPEN_STATUS.get(exc.code, 404),
        )

    @app.get(
        f"{PREFIX}/remote-repos/{{peer_id}}/{{repo_id}}/items/{{item_id}}",
        dependencies=[Depends(logged_in)],
    )
    async def federation_remote_repo_item(peer_id: str, repo_id: str, item_id: str) -> JSONResponse:
        # A read of what is HERE (#2709): it never calls the host and never stores anything; the
        # page's POST …/open is what reads the host and starts a copy.
        async def run() -> dict:
            _remote_repo_ids(peer_id, repo_id)
            view = await asyncio.to_thread(
                repo_remote.item_view, federation, peer_id, repo_id, item_id
            )
            if view is None:
                raise FederationError(
                    "not_found",
                    said("no such item", "errorsFederation.route.noSuchItem"),
                    status=404,
                )
            return view

        return await guarded(run, words=True)()

    @app.post(
        f"{PREFIX}/remote-repos/{{peer_id}}/{{repo_id}}/items/{{item_id}}/open",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_repo_open(peer_id: str, repo_id: str, item_id: str) -> JSONResponse:
        async def run() -> dict:
            _remote_repo_ids(peer_id, repo_id)
            try:
                return await repo_remote.open_item(federation, peer_id, repo_id, item_id)
            except repo_remote.CopyFailed as exc:
                raise _open_failed(exc) from None

        return await guarded(run, words=True)()

    # Contributor side (#2347 P3): offer one of this instance's artifacts to a repository a peer
    # gives it `contribute` access to; the host pulls the files and judges them.
    @app.post(
        f"{PREFIX}/remote-repos/{{peer_id}}/{{repo_id}}/offers",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def federation_remote_repo_offer(
        peer_id: str, repo_id: str, request: Request
    ) -> JSONResponse:
        async def run() -> dict:
            _remote_repo_ids(peer_id, repo_id)
            body = await _body(request)
            _only(body, "artifact_id", "revision", "item_id")
            try:
                offer = await repo_outbox.offer_artifact(
                    federation,
                    peer_id,
                    repo_id,
                    body.get("artifact_id"),
                    body.get("revision"),
                    body.get("item_id"),
                )
            except repo_outbox.OfferError as exc:
                raise FederationError(
                    exc.code,
                    brand.named(
                        repo_outbox.WORDS.get(exc.code)
                        or repo_remote.COPY_WORDS.get(exc.code)
                        or said(
                            "That artifact cannot be offered to this repository.",
                            "errorsFederation.offer.notOffered",
                        )
                    ),
                    status=exc.status,
                ) from None
            return {"offer": offer}

        return await guarded(run, 201, words=True)()

    @app.get(
        f"{PREFIX}/remote-repos/{{peer_id}}/{{repo_id}}/offers", dependencies=[Depends(logged_in)]
    )
    async def federation_remote_repo_offers(peer_id: str, repo_id: str) -> JSONResponse:
        async def run() -> dict:
            _remote_repo_ids(peer_id, repo_id)
            offers = await asyncio.to_thread(repo_outbox.offers_of, federation, peer_id, repo_id)
            if any(o["state"] in store.Store.OUTBOX_OPEN for o in offers):
                # Ask the host again, in the background; the page polls and sees the new state.
                federation.background(repo_outbox.refresh(federation, peer_id))
            return {"offers": offers}

        return await guarded(run, words=True)()

    @app.websocket(WS_PATH)
    async def ws_fed(ws: WebSocket) -> None:
        # Decided BEFORE the upgrade is accepted: with nobody to talk to, the request is refused
        # as an ordinary HTTP 403 and not a byte of a handshake is read.
        if not federation.accepting():
            await ws.close()
            return
        await ws.accept()
        await federation.serve(_ServerTransport(ws))
