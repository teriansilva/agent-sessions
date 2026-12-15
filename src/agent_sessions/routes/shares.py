"""Public share links (#1404 P1): the operator's create/list/revoke routes, the public viewer
entry ``/p/<token>`` and the unlock that trades a token (+ password) for a share cookie.

Two cookies, never interchangeable:

* the operator's admin cookie (``auth.py``) — read only by the operator routes here, exactly as
  everywhere else;
* the **share cookie** — its own name and itsdangerous salt, ``Path=/api/public`` (one prefix
  for HTTP and the terminal WebSocket, so it is never sent to the operator API),
  ``SameSite=Strict``, carrying ``{share_id, csrf}``. :func:`require_share` is the only reader, and
  it re-reads the share row on every request, so a revoked or expired link stops at once.

Everything public answers 404 in ``AUTH_MODE=none``: that mode hands an admin cookie to any
request that has none, so a public visitor would be the operator. The rules are pinned in
``docs/invariants/public-shares.md``.
"""

from __future__ import annotations

import asyncio
import ipaddress
import math
import re
import secrets
import time
from dataclasses import dataclass
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer

from .. import (
    auth,
    brand_html,
    engines,
    presence,
    public_calls,
    rooms,
    share_api,
    shares,
    template_secrets,
)
from ..auth import AuthConfig, enforce_origin

SHARE_COOKIE = "agent_sessions_share"
COOKIE_PATH = "/api/public"
# A visitor re-unlocks at least this often, even on a link that never expires: the cookie is
# a convenience over the token, not a second long-lived credential.
COOKIE_MAX_TTL = 12 * 3600
NONE_MODE_REASON = (
    "Public links are off while BattleLab runs without a login (AUTH_MODE=none), which is also how"
    " Home Free stream mode runs: anyone reaching it would be signed in as you."
)
# A `send` link is created only once the operator has seen this and sent `accept_risk: true`
# (#1423): redaction hides saved secret values from what visitors read, but a visitor who can
# instruct the agent can have it echo guesses, or print anything it can read.
SEND_RISK = (
    "Anyone with this link can instruct the agent with this session's permissions, including"
    " reaching saved secret values the agent can see."
)
#: A room's link that can write (#2527 P5): what the operator accepts by creating it.
ROOM_SEND_RISK = (
    "Anyone with this link can write in this room and start turns of your bots that answer"
    " everyone and ask before each tool, with those bots' folders and permissions."
)
ROOM_ID_RE = re.compile(r"\A[0-9a-f]{32}\Z")
# The public prefixes: the headers middleware in `main` stamps `no-referrer` + `no-store` on
# both, and the SPA catch-all / service worker leave both alone.
#: `/r/` is the reply-link viewer (#1956): the same no-referrer / no-store treatment.
PUBLIC_PREFIXES = ("/p/", "/r/", "/api/public/")
NAME_RULE = (
    f"a name is 1–{shares.MAX_VISITOR_NAME} characters on one line, letters, numbers, spaces and"
    " punctuation only"
)
PLACEHOLDER_PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="dark light">
<title>Shared BattleLab session</title>
<link rel="stylesheet" href="/static/nightjar/fonts.css">
<link rel="stylesheet" href="/static/nightjar/tokens.css">
<link rel="stylesheet" href="/static/nightjar/motion.css">
<link rel="stylesheet" href="/static/nightjar/nightjar.css">
<link rel="stylesheet" href="/static/nightjar/pages.css">
</head>
<body class="nj-page">
<div class="nj-atmo" aria-hidden="true"><i class="nj-hex"></i><i class="nj-scan"></i>\
<i class="nj-noise"></i><i class="nj-sweep"></i><i class="nj-vig"></i></div>
<main class="page-shell"><div class="nj-frame page-card">
<p class="nj-callsign page-callsign"><span class="nj-notch" aria-hidden="true"></span>\
Shared link // <span class="nj-value">Unavailable</span><span class="nj-meta">\
<span class="hud-led idle" aria-hidden="true"></span></span></p>
<h1 class="page-title">Shared BattleLab session</h1>
<p class="page-lede">This BattleLab can't show shared sessions yet. Ask the person who shared
the link to update BattleLab, then open it again.</p></div></main></body></html>
"""
# The runtimes a link can name. A session of any other runtime is refused at create.
_KIND_BY_RUNTIME = {"api": "api", "pty": "terminal"}


def _serializer(cfg: AuthConfig) -> URLSafeTimedSerializer:
    # Its own salt: a share cookie can never load as an admin session, nor the reverse.
    return URLSafeTimedSerializer(cfg.secret_key, salt="agent-sessions:share")


def issue_share_cookie(
    cfg: AuthConfig,
    response: Response,
    share: shares.Share,
    csrf: str,
    name: str | None = None,
    *,
    issued_at: int | None = None,
) -> None:
    """Set the share cookie carrying ``{share_id, csrf, name, iat}``.

    ``iat`` is when the visitor last presented the token (and password). A re-issue — setting a
    name — keeps the original ``iat``, so the cookie can never be stretched past
    ``COOKIE_MAX_TTL`` from the last real unlock (#1414 independent review); it also never
    outlives the link's own expiry."""
    now = int(time.time())
    iat = issued_at if issued_at is not None else now
    payload: dict = {"sid": share.share_id, "csrf": csrf, "iat": iat}
    if name:
        payload["name"] = name
    token = _serializer(cfg).dumps(payload)
    ttl = COOKIE_MAX_TTL - (now - iat)
    if share.expires_at is not None:
        ttl = min(ttl, int(share.expires_at - now))
    response.set_cookie(
        SHARE_COOKIE,
        token,
        max_age=max(1, ttl),
        httponly=True,
        secure=True,
        samesite="strict",
        path=COOKIE_PATH,
    )


def decode_share_cookie(cfg: AuthConfig, conn) -> dict | None:
    """``{sid, csrf}`` from a valid share cookie on a Request or WebSocket, else None. Only the
    signature and age are checked here — the caller must still ask the store whether the share
    is live."""
    raw = conn.cookies.get(SHARE_COOKIE)
    if not raw:
        return None
    try:
        data = _serializer(cfg).loads(raw, max_age=COOKIE_MAX_TTL)
    except (BadSignature, SignatureExpired):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("sid"), str):
        return None
    iat = data.get("iat")
    # The signature's own age resets on every re-sign; `iat` is the last real unlock.
    if (
        not isinstance(iat, int)
        or isinstance(iat, bool)
        or not 0 <= time.time() - iat < COOKIE_MAX_TTL
    ):
        return None
    return data


@dataclass(frozen=True)
class Visitor:
    """Who is asking, as far as a public route may know: the live share, and the name the visitor
    gave (None until they give one). The name is self-chosen — attribution, not identity."""

    share: shares.Share
    name: str | None
    #: One id per unlocked browser, for the presence count (#1931): a hash of the cookie's own
    #: random CSRF token, never the token.
    viewer: str = ""


def public_title(title: str) -> str:
    """The link's title as a visitor may see it: through the same secret-value redactor as every
    other visitor string (``share_api``). The title defaults to the session's, which can fall back
    to its first message, so it may hold a saved secret (#1444 review). Reads the secret store:
    call it off the loop. Fails closed (503) when the store can't be read."""
    try:
        return share_api.redactor()(title or "")
    except template_secrets.RedactionUnavailable:
        raise HTTPException(
            status_code=503, detail="this link can't be shown right now — try again"
        ) from None


def public_link(share: shares.Share) -> tuple[str, str]:
    """``(title, link)`` for :func:`visitor_view`: the redacted title and the link's opaque
    identity (``share_api.link_id``). Reads the secret store and its key: call it off the loop.
    Fails closed (503)."""
    title = public_title(share.title)
    try:
        return title, share_api.link_id(share.share_id)
    except template_secrets.SecretKeyUnavailable:
        raise HTTPException(
            status_code=503, detail="this link can't be shown right now — try again"
        ) from None


def visitor_view(share: shares.Share, name: str | None = None, *, title: str, link: str) -> dict:
    """What a visitor learns about the link. Not the session key, the share id or open counts.
    ``name_required`` tells the viewer to ask for a name before it enables the composer.
    ``title`` is :func:`public_title` of the share's title — never the raw one. ``link`` is the
    link's opaque identity, which the viewer binds every snapshot to."""
    return {
        "link": link,
        "kind": share.kind,
        "mode": share.mode,
        "title": title,
        "expires_at": share.expires_at,
        "name": name,
        "name_required": share.mode == "send" and not name,
    }


def _check_csrf(cfg: AuthConfig, request: Request, data: dict) -> None:
    enforce_origin(cfg, request)
    sent = request.headers.get("x-csrf-token", "")
    if not sent or not secrets.compare_digest(sent, str(data.get("csrf", ""))):
        raise HTTPException(status_code=403, detail="bad csrf")


def require_share(cfg: AuthConfig, store: shares.ShareStore, *, send: bool = False):
    """FastAPI dependency for every public data route (P2/P3 build on it).

    * ``AUTH_MODE=none`` → 404 (public sharing is off).
    * No / bad share cookie → 401 (the viewer unlocks again).
    * Cookie for a revoked, expired or unknown share → 404 "link unavailable".
    * ``send=True``: the share must be a ``send`` link (else 403), the request must carry the
      cookie's CSRF token in ``X-CSRF-Token`` and a matching Origin, and the visitor must have
      given a name (else 403 "enter your name first") — nobody types into a session anonymously.

    Returns a :class:`Visitor`. The admin cookie is never consulted, so being signed in as the
    operator grants nothing here. A send route must still re-check under
    :meth:`ShareStore.fence` at its mutation seam."""

    async def _dep(request: Request) -> Visitor:
        if cfg.auth_mode == "none":
            raise HTTPException(status_code=404, detail="not found")
        data = decode_share_cookie(cfg, request)
        if data is None:
            raise HTTPException(status_code=401, detail="unlock this link first")
        share = await asyncio.to_thread(store.active, data["sid"])
        if share is None:
            raise HTTPException(status_code=404, detail="link unavailable")
        # Re-cleaned on every read: the cookie is signed, but the rule may have tightened since.
        name = shares.clean_visitor_name(data.get("name")) if data.get("name") else None
        if send:
            if share.mode != "send":
                raise HTTPException(status_code=403, detail="this link is view only")
            _check_csrf(cfg, request, data)
            if not name:
                raise HTTPException(status_code=403, detail="enter your name first")
        viewer = presence.visitor_id(share.share_id, str(data.get("csrf", "")))
        return Visitor(share=share, name=name, viewer=viewer)

    return _dep


def _client_ip(request) -> str:
    """The client address the unlock throttle buckets on.

    The "peer" here is what uvicorn reports AFTER its own proxy-header handling: with
    ``--proxy-headers`` (uvicorn's default, trusting ``--forwarded-allow-ips``) it has already
    replaced the socket peer with the rightmost UNTRUSTED ``X-Forwarded-For`` hop, which behind a
    proxy using ``$proxy_add_x_forwarded_for`` is the real client. This code never parses
    ``X-Forwarded-For`` itself (its leftmost entries are the client's own claim). On top of that,
    ``X-Real-IP`` is trusted only when the peer is still loopback — the local reverse proxy, which
    sets it to ``$remote_addr`` (overwriting any inbound value; see ``deploy/nginx.example.conf``).
    A proxy that sets neither puts every visitor in one bucket, which only tightens the per-client
    budget; the per-share budget (20) bounds guessing regardless of bucketing."""
    peer = request.client.host if request.client else ""
    try:
        loopback = ipaddress.ip_address(peer).is_loopback
    except ValueError:
        loopback = False
    if loopback:
        real = request.headers.get("x-real-ip", "").strip()
        try:
            return str(ipaddress.ip_address(real))
        except ValueError:
            pass
    return peer


# The one rule for "may this session be shared" lives beside the store (`shares.session_state`),
# where the federation grants use it too (#2054). Kept under this name for this module's callers.
_session_state = shares.session_state


def _create_checked(store: shares.ShareStore, *, key: str, password: str | None, **kw):
    """Create a link only for a session that exists and is not archived, under the session's
    lock — the lock `shares.archiving` holds across an archive's revoke and move, so a link can't
    land in between. The slow password hash runs BEFORE the lock."""
    pw_hash = shares.hash_share_password(password)
    prov, native = engines.parse_key(key)
    lock = store.session_lock(key)
    if not lock.acquire(timeout=shares.SESSION_LOCK_TIMEOUT_S):
        raise HTTPException(status_code=503, detail="this session is busy — try again")
    try:
        state = _session_state(prov, native)
        if state == "unknown":
            raise HTTPException(status_code=404, detail="unknown session")
        if state == "archived":
            raise HTTPException(status_code=409, detail="an archived session can't be shared")
        if state == "unreadable":
            raise HTTPException(
                status_code=503, detail="this session's state can't be read right now — try again"
            )
        return store.create(session_key=key, password_hash=pw_hash, **kw)
    finally:
        lock.release()


def _create_room_checked(
    store: shares.ShareStore, *, room_id: str, password: str | None, history: bool, **kw
):
    """Create a room's link (#2527 P5) only for a room that exists and is not archived, under the
    room's lock, the one `shares.room_archiving` holds across an archive's revoke and archive. The
    link reads from the room's next message, or from its first with ``history``."""
    pw_hash = shares.hash_share_password(password)
    key = shares.room_key(room_id)
    lock = store.session_lock(key)
    if not lock.acquire(timeout=shares.SESSION_LOCK_TIMEOUT_S):
        raise HTTPException(status_code=503, detail="this room is busy — try again")
    try:
        try:
            room = rooms.get(room_id)
        except rooms.NotFound:
            raise HTTPException(status_code=404, detail="unknown room") from None
        except rooms.RoomError as e:
            raise HTTPException(status_code=e.status, detail=str(e)) from None
        if room["archived"] is not None:
            raise HTTPException(status_code=409, detail="an archived room can't be shared")
        return store.create(
            session_key=key,
            kind=shares.ROOM,
            title=room["title"],
            password_hash=pw_hash,
            room_read_from=1 if history else int(room["last_seq"]) + 1,
            **kw,
        )
    finally:
        lock.release()


def _room_id(raw: object) -> str:
    if not isinstance(raw, str) or not ROOM_ID_RE.fullmatch(raw):
        raise HTTPException(status_code=404, detail="unknown room")
    return raw


def _kind_for(session_key: str) -> tuple[str, str]:
    """``(canonical_key, kind)`` for a session the operator wants to share, or 422/404."""
    try:
        prov, native = engines.parse_key(session_key)
    except engines.EngineError:
        raise HTTPException(status_code=404, detail="unknown session") from None
    runtime = getattr(getattr(prov, "manifest", None), "runtime", None)
    kind = _KIND_BY_RUNTIME.get(runtime or "")
    if kind is None:
        raise HTTPException(status_code=422, detail="this session can't be shared publicly")
    return f"{prov.engine_id}:{native}", kind


def register(
    app: FastAPI,
    *,
    cfg: AuthConfig,
    logged_in,
    csrf_guard,
    web_dist: Path,
    store: shares.ShareStore | None = None,
    throttle: shares.UnlockThrottle | None = None,
) -> None:
    store = store or shares.store()

    @app.exception_handler(shares.SharesUnavailable)
    async def _shares_unavailable(_request: Request, exc: shares.SharesUnavailable) -> Response:
        # The store is missing or unusable: refuse, never treat it as "no links" (fail closed).
        return _no_store(JSONResponse({"detail": str(exc)}, status_code=503))

    throttle = throttle or shares.UnlockThrottle()
    app.state.share_store = store
    app.state.require_share = lambda *, send=False: require_share(cfg, store, send=send)
    none_mode = cfg.auth_mode == "none"
    _visitor = require_share(cfg, store)

    def _unavailable() -> None:
        if none_mode:
            raise HTTPException(status_code=404, detail="public sharing unavailable")

    def _no_store(resp: Response) -> Response:
        resp.headers["Cache-Control"] = "no-store"
        return resp

    # -- operator ----------------------------------------------------------------------

    @app.get("/api/shares")
    async def list_shares(
        request: Request, session: str = "", room: str = "", _user: str = Depends(logged_in)
    ) -> Response:
        key = None
        if session and room:
            raise HTTPException(status_code=422, detail="send session or room, not both")
        if session:
            key, _kind = _kind_for(session)
        elif room:
            key = shares.room_key(_room_id(room))
        rows = await asyncio.to_thread(store.list_active, key)
        # In `none` mode nothing new can be created, but links minted before the switch are still
        # listed so they can be revoked.
        return _no_store(
            JSONResponse(
                {
                    "available": not none_mode,
                    "reason": NONE_MODE_REASON if none_mode else None,
                    "shares": [s.public() for s in rows],
                }
            )
        )

    @app.post("/api/shares")
    async def create_share(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> Response:
        _unavailable()
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(status_code=422, detail="invalid JSON") from None
        if not isinstance(body, dict):
            raise HTTPException(status_code=422, detail="expected an object")
        session = body.get("session")
        room_id = body.get("room_id")
        if room_id is not None and session is not None:
            raise HTTPException(status_code=422, detail="send session or room_id, not both")
        history = body.get("history", False)
        if room_id is None and "history" in body:
            raise HTTPException(status_code=422, detail="history is for a room's link")
        if not isinstance(history, bool):
            raise HTTPException(status_code=422, detail="history must be true or false")
        mode = body.get("mode", "view")
        password = body.get("password")
        expires_at = body.get("expires_at")
        title = body.get("title", "")
        guardrails = body.get("guardrails", "")
        if guardrails is not None and not isinstance(guardrails, str):
            raise HTTPException(status_code=422, detail="guardrails must be text")
        allow_calls = body.get("allow_calls", False)
        if not isinstance(allow_calls, bool):
            raise HTTPException(status_code=422, detail="allow_calls must be true or false")
        if room_id is None and (not isinstance(session, str) or not session):
            raise HTTPException(status_code=422, detail="session is required")
        if password is not None and not isinstance(password, str):
            raise HTTPException(status_code=422, detail="password must be a string")
        if expires_at is not None:
            try:
                if isinstance(expires_at, bool) or not isinstance(expires_at, int | float):
                    raise ValueError
                expires_at = float(expires_at)  # OverflowError on an absurd integer
                if not math.isfinite(expires_at):  # the JSON parser accepts NaN / Infinity
                    raise ValueError
            except (ValueError, OverflowError):
                raise HTTPException(
                    status_code=422, detail="expires_at must be epoch seconds"
                ) from None
        if not isinstance(title, str):
            raise HTTPException(status_code=422, detail="title must be a string")
        if room_id is not None:
            # A room's link (#2527 P5): its visitors' turns carry the ROOM's guardrails, and a
            # room takes no calls; the title is the room's own.
            if guardrails or allow_calls or title:
                raise HTTPException(
                    status_code=422, detail="a room's link takes no title, guardrails or calls"
                )
            if mode not in shares.MODES:
                raise HTTPException(status_code=422, detail="access must be 'view' or 'send'")
            if mode == "send" and body.get("accept_risk") is not True:
                raise HTTPException(
                    status_code=422, detail=f"{ROOM_SEND_RISK} Send accept_risk: true to create it."
                )
            try:
                share, token = await asyncio.to_thread(
                    _create_room_checked,
                    store,
                    room_id=_room_id(room_id),
                    password=password,
                    history=history,
                    mode=mode,
                    expires_at=expires_at,
                )
            except shares.ShareError as e:
                raise HTTPException(status_code=422, detail=str(e)) from None
            made = {"share": share.public(), "url": f"{cfg.origin}/p/{token}"}
            if share.mode == "send":
                made["risk"] = ROOM_SEND_RISK
            return _no_store(JSONResponse(made, 201))
        key, kind = _kind_for(session)
        if kind == "terminal" and mode != "view":
            raise HTTPException(
                status_code=422, detail="terminal sessions can only be shared view only"
            )
        if mode == "send" and body.get("accept_risk") is not True:
            raise HTTPException(
                status_code=422, detail=f"{SEND_RISK} Send accept_risk: true to create it."
            )
        try:
            # PBKDF2 and the engine's scan: off the loop.
            share, token = await asyncio.to_thread(
                _create_checked,
                store,
                key=key,
                password=password,
                kind=kind,
                mode=mode,
                title=title,
                expires_at=expires_at,
                guardrails=guardrails or "",
                allow_calls=allow_calls,
            )
        except shares.ShareError as e:
            raise HTTPException(status_code=422, detail=str(e)) from None
        # The ONLY response that ever carries the token. A send link's also restates the risk the
        # caller accepted, so the successful path shows it too, not just the refusal.
        made = {"share": share.public(), "url": f"{cfg.origin}/p/{token}"}
        if share.mode == "send":
            made["risk"] = SEND_RISK
        return _no_store(JSONResponse(made, 201))

    @app.patch("/api/shares/{share_id}")
    async def edit_share(
        share_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> Response:
        """Change a live link's guardrails (#2518) or whether it takes calls (#2518 P3): the
        things about a link that change after it is made. New guardrails apply to the next
        visitor turn (turns already sent keep what they had); calls turned off end a call in
        progress at once."""
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(status_code=422, detail="invalid JSON") from None
        allowed = {"guardrails", "allow_calls"}
        if not isinstance(body, dict) or not body or not set(body) <= allowed:
            raise HTTPException(
                status_code=422, detail='send {"guardrails": text} and/or {"allow_calls": bool}'
            )
        guardrails = body.get("guardrails")
        if "guardrails" in body and guardrails is not None and not isinstance(guardrails, str):
            raise HTTPException(status_code=422, detail="guardrails must be text")
        if "allow_calls" in body and not isinstance(body["allow_calls"], bool):
            raise HTTPException(status_code=422, detail="allow_calls must be true or false")
        found = await asyncio.to_thread(store.get, share_id)
        if found is None:
            raise HTTPException(status_code=404, detail="unknown link")
        if found.kind == shares.ROOM:
            raise HTTPException(
                status_code=422,
                detail="a room's link has no guardrails or calls: set the room's guardrails",
            )
        share = None
        try:
            if "guardrails" in body:
                share = await asyncio.to_thread(store.set_guardrails, share_id, guardrails or "")
                if share is None:
                    raise HTTPException(status_code=409, detail="this link has ended")
            if "allow_calls" in body:
                share = await asyncio.to_thread(
                    store.set_allow_calls, share_id, body["allow_calls"]
                )
        except shares.ShareError as e:
            raise HTTPException(status_code=422, detail=str(e)) from None
        if share is None:
            raise HTTPException(status_code=409, detail="this link has ended")
        if not share.allow_calls:
            await public_calls.REGISTRY.end_link(share_id, "calls_off")
        return _no_store(JSONResponse({"share": share.public()}))

    @app.delete("/api/shares/{share_id}")
    async def revoke_share(
        share_id: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> Response:
        # Revoking stays available in `none` mode, so links minted before a switch to it can still
        # be ended — they would otherwise come back to life with single-user mode.
        if await asyncio.to_thread(store.get, share_id) is None:
            raise HTTPException(status_code=404, detail="unknown link")
        ended = await asyncio.to_thread(store.revoke, share_id)
        return _no_store(JSONResponse({"revoked": ended}))

    @app.post("/api/shares/revoke-all")
    async def revoke_all_shares(
        _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> Response:
        n = await asyncio.to_thread(store.revoke_all)
        return _no_store(JSONResponse({"revoked": n}))

    # -- public ------------------------------------------------------------------------

    @app.get("/p/")
    @app.get("/p/{token}")
    async def share_viewer(token: str = "") -> Response:
        """The viewer page. The token is NOT checked here — the page's own unlock call does that,
        so this route answers the same for any token and tells a prober nothing. The bare ``/p/``
        is where the viewer moves the address bar once it has traded the token for a cookie
        (P4), so a reload there must find the page too; it then asks ``GET /api/public/share``."""
        _unavailable()
        page = web_dist / "share.html"
        if not page.is_file():
            # A build without the viewer bundle still answers the URL it hands out — with a plain,
            # script-free page rather than a 404 that reads like a dead link.
            return HTMLResponse(PLACEHOLDER_PAGE)
        return brand_html.page_response(page)

    @app.post("/api/public/unlock")
    async def unlock(request: Request) -> Response:
        _unavailable()
        enforce_origin(cfg, request)  # only the viewer page itself may unlock
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(status_code=422, detail="invalid JSON") from None
        token = body.get("token") if isinstance(body, dict) else None
        password = body.get("password") if isinstance(body, dict) else None
        raw_name = body.get("name") if isinstance(body, dict) else None
        name = None
        if raw_name not in (None, ""):
            name = shares.clean_visitor_name(raw_name)
            if name is None:
                raise HTTPException(status_code=422, detail=NAME_RULE)
        if not isinstance(token, str):
            raise HTTPException(status_code=404, detail="link unavailable")
        found = await asyncio.to_thread(store.resolve_token, token)
        if found is None:
            raise HTTPException(status_code=404, detail="link unavailable")
        share, pw_hash = found
        ip = _client_ip(request)
        if pw_hash:
            if not isinstance(password, str) or password == "":
                return JSONResponse(
                    {"detail": "password required", "password_required": True}, status_code=401
                )
            # Reserved BEFORE the slow check, atomically with the budget test, so concurrent
            # guesses can't all pass while PBKDF2 runs.
            stamp = throttle.reserve(share.share_id, ip)
            if stamp is None:
                return JSONResponse(
                    {
                        "detail": "too many wrong passwords — try again later",
                        "retry_after": shares.PAUSE_S,
                    },
                    status_code=429,
                    headers={"Retry-After": str(shares.PAUSE_S)},
                )
            ok = await asyncio.to_thread(auth.verify_password, password, pw_hash)
            if not ok:
                return JSONResponse(
                    {
                        "detail": "wrong password",
                        "password_required": True,
                        "tries_left": throttle.tries_left(share.share_id, ip),
                    },
                    status_code=401,
                )
            throttle.succeed(share.share_id, ip, stamp)
        await asyncio.to_thread(store.note_open, share.share_id)
        csrf = secrets.token_urlsafe(32)
        title, link = await asyncio.to_thread(public_link, share)
        resp = JSONResponse(
            {"share": visitor_view(share, name, title=title, link=link), "csrf": csrf}
        )
        issue_share_cookie(cfg, resp, share, csrf, name)
        return _no_store(resp)

    @app.get("/api/public/share")
    async def public_share(
        request: Request,
        visitor: Visitor = Depends(_visitor),  # noqa: B008 — a closure-local dependency
    ) -> Response:
        """The visitor's link, for a reload after the token left the address bar."""
        data = decode_share_cookie(cfg, request) or {}
        title, link = await asyncio.to_thread(public_link, visitor.share)
        return _no_store(
            JSONResponse(
                {
                    "share": visitor_view(visitor.share, visitor.name, title=title, link=link),
                    "csrf": data.get("csrf"),
                }
            )
        )

    @app.post("/api/public/name")
    async def public_name(
        request: Request,
        visitor: Visitor = Depends(_visitor),  # noqa: B008 — a closure-local dependency
    ) -> Response:
        """Set (or change) the visitor's name — required on a `send` link before the first send.
        Re-issues the share cookie with the same CSRF token, so an open page keeps working."""
        data = decode_share_cookie(cfg, request) or {}
        _check_csrf(cfg, request, data)
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(status_code=422, detail="invalid JSON") from None
        name = shares.clean_visitor_name(body.get("name") if isinstance(body, dict) else None)
        if name is None:
            raise HTTPException(status_code=422, detail=NAME_RULE)
        title, link = await asyncio.to_thread(public_link, visitor.share)
        resp = JSONResponse({"share": visitor_view(visitor.share, name, title=title, link=link)})
        issue_share_cookie(
            cfg, resp, visitor.share, str(data["csrf"]), name, issued_at=int(data["iat"])
        )
        return _no_store(resp)
