"""A public link's call routes (#2518 P3): admit, hang up, and the call's socket.

The socket lives at ``/api/public/voice`` (not under ``/ws``) because the share cookie is
``Path=/api/public``: a browser sends it nowhere else. It is authenticated like every public send
route — the share cookie, the row re-read (live, ``send``, calls allowed, a visitor name), the
Origin — and its first message must carry the cookie's CSRF token and the call it joins, which
must be a call THIS browser admitted on THIS link. The admin cookie is never consulted.

What the call may do is `public_calls`'s: speak turns into the shared session, nothing more.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import logging
import time

import websockets
from fastapi import Depends, FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response

from .. import public_calls, shares, voice_calls
from ..api_errors import api_error
from ..auth import AuthConfig, origin_matches
from . import public_api
from .shares import decode_share_cookie

log = logging.getLogger(__name__)

HELLO_TIMEOUT_S = 10.0

#: The same refusal the operator's calls give over Home Free (`routes.voice`): the audio path has
#: not been measured on a remote connection.
HOME_FREE_REASON = "calls over Home Free are not available yet"


def _over_home_free(conn) -> bool:
    return conn.headers.get("x-battlelab-home-free") == "1"


def register(app: FastAPI, *, cfg: AuthConfig, store: shares.ShareStore, require_share) -> None:
    _send = require_share(send=True)
    # A revoked link ends its call at once (the listener runs in the revoking thread).
    store.on_end(lambda share_id: public_calls.REGISTRY.end_link_threadsafe(share_id, "link_ended"))

    @app.post("/api/public/calls")
    async def admit_public_call(
        request: Request,
        visitor=Depends(_send),  # noqa: B008 — a closure-local dependency
    ) -> Response:
        if _over_home_free(request):
            return JSONResponse({"detail": HOME_FREE_REASON, "code": "home_free"}, 409)
        public_api._api_only(visitor.share)
        data = decode_share_cookie(cfg, request) or {}
        try:
            call = await public_calls.admit(
                store,
                visitor.share,
                name=visitor.name,
                csrf=str(data.get("csrf") or ""),
                submit=public_api.submit_visitor_turn,
            )
        except voice_calls.CallError as e:
            return JSONResponse({"detail": e.detail, "code": e.code}, status_code=e.status)
        return JSONResponse(call.public(), status_code=201)

    @app.delete("/api/public/calls/{call_id}")
    async def end_public_call(
        call_id: str,
        request: Request,
        visitor=Depends(_send),  # noqa: B008 — a closure-local dependency
    ) -> Response:
        call = public_calls.REGISTRY.get(call_id)
        data = decode_share_cookie(cfg, request) or {}
        if (
            call is None
            or call.share_id != visitor.share.share_id
            or not hmac.compare_digest(str(data.get("csrf") or ""), call.csrf)
        ):
            raise api_error(404, "errors.publicVoice.noSuchCall")
        await call.end("hung_up")
        return JSONResponse(call.public())

    @app.websocket("/api/public/voice")
    async def public_call_socket(ws: WebSocket) -> None:
        await ws.accept()

        async def reject(code: int, reason: str = "") -> None:
            with contextlib.suppress(Exception):
                await ws.close(code=code, reason=reason[:120])

        if cfg.auth_mode == "none":
            return await reject(4404)
        data = decode_share_cookie(cfg, ws)
        if data is None:
            return await reject(4401)
        if not origin_matches(cfg, ws):
            return await reject(4403)
        if _over_home_free(ws):
            return await reject(4409, "not over Home Free")

        async def link_ok() -> bool:
            share = await asyncio.to_thread(store.active, data["sid"])
            name = shares.clean_visitor_name(data.get("name")) if data.get("name") else None
            return bool(share is not None and share.mode == "send" and share.allow_calls and name)

        if not await link_ok():
            return await reject(4403, "this link doesn't take calls")
        try:
            first = await asyncio.wait_for(ws.receive_text(), timeout=HELLO_TIMEOUT_S)
            hello = json.loads(first) if len(first) <= voice_calls.MAX_CONTROL_FRAME else {}
        except (TimeoutError, ValueError, WebSocketDisconnect, RuntimeError, KeyError):
            return await reject(4400, "hello expected")
        want = str(data.get("csrf") or "")
        got = hello.get("csrf") if isinstance(hello, dict) else None
        call = public_calls.REGISTRY.get(hello.get("call")) if isinstance(hello, dict) else None
        if (
            not isinstance(hello, dict)
            or hello.get("t") != "hello"
            or not isinstance(got, str)
            or not want
            or not hmac.compare_digest(got, want)
        ):
            return await reject(4403, "bad csrf")
        if call is None or call.share_id != data["sid"] or not hmac.compare_digest(want, call.csrf):
            return await reject(4404, "no such call")
        # Re-checked after the hello wait (a revoke meanwhile), with no await before the claim.
        if not await link_ok():
            return await reject(4403, "this link doesn't take calls")
        if call.state != "dialing" or call._to_client is not None:
            return await reject(4409, "call already joined or ended")

        send_lock = asyncio.Lock()

        async def to_client(msg: dict | bytes) -> None:
            async with send_lock:
                if isinstance(msg, bytes):
                    await ws.send_bytes(msg)
                else:
                    await ws.send_text(voice_calls.json_msg(msg))

        worker = wsock = None
        tasks: list[asyncio.Task] = []

        async def to_worker(msg: dict | bytes) -> None:
            await wsock.send(msg if isinstance(msg, bytes) else voice_calls.json_msg(msg))

        async def from_worker() -> None:
            async for msg in wsock:
                if isinstance(msg, bytes):
                    if len(msg) <= voice_calls.MAX_AUDIO_FRAME * 4:
                        await call.client(msg)
                    continue
                if len(msg) > voice_calls.MAX_CONTROL_FRAME * 4:
                    continue
                with contextlib.suppress(ValueError):
                    ev = json.loads(msg)
                    if isinstance(ev, dict):
                        await call.on_worker_event(ev)
            if call.state != "ended":
                await call.end("worker_failed")

        async def from_client() -> None:
            """Audio, ``end`` and ``mute`` — nothing else a visitor sends does anything: no HQ, no
            put-through, no decision, no Stop of the owner's turn."""
            window_start, window_bytes = time.monotonic(), 0
            while True:
                msg = await ws.receive()
                if msg.get("type") == "websocket.disconnect":
                    return
                data_ = msg.get("bytes")
                if data_ is not None:
                    now = time.monotonic()
                    if now - window_start >= 1.0:
                        window_start, window_bytes = now, 0
                    window_bytes += len(data_)
                    if (
                        len(data_) > voice_calls.MAX_AUDIO_FRAME
                        or window_bytes > voice_calls.MAX_INGRESS_BPS
                    ):
                        continue  # over budget: dropped, never queued
                    if not call.muted and call.state != "ended":
                        await call.worker(data_)
                    continue
                text = msg.get("text")
                if text is None or len(text) > voice_calls.MAX_CONTROL_FRAME:
                    continue
                with contextlib.suppress(ValueError):
                    ev = json.loads(text)
                    if not isinstance(ev, dict):
                        continue
                    if ev.get("t") == "end":
                        await call.end("hung_up")
                        return
                    if ev.get("t") == "mute":
                        call.muted = bool(ev.get("on"))
                        await call.worker({"t": "mute", "on": call.muted})
                        await call.client({"t": "muted", "on": call.muted})

        async def teardown() -> None:
            if call.state != "ended":
                await call.end("disconnected")
            for t in tasks:
                t.cancel()
            if wsock is not None:
                with contextlib.suppress(Exception):
                    await wsock.close()
            if worker is not None:
                await worker.stop()
            call.join(None, None)
            with contextlib.suppress(Exception):
                await ws.close(code=1000)

        call.join(to_client, None)  # the claim: no await since the re-check above
        try:
            await call.client({"t": "state", "state": "dialing"})
            if call.state == "ended":
                return
            try:
                worker = await voice_calls.start_worker(call.settings)
                wsock = await websockets.unix_connect(
                    str(worker.sock), "ws://worker/call", max_size=voice_calls.MAX_AUDIO_FRAME * 2
                )
                call.join(to_client, to_worker)
                voice = public_calls.voice_for(call.settings)
                await to_worker(voice_calls.worker_config(call.settings, voice))
            except Exception as e:  # noqa: BLE001 — ANY failure here ends the call
                # The class only: an error's text can name an endpoint or echo a credential.
                failed = type(e).__name__
                log.info("public call %s: the voice worker failed (%s)", call.id[:8], failed)
                await call.end("worker_failed")
                with contextlib.suppress(Exception):
                    await ws.close(code=4500, reason="worker failed")
                return
            tasks = [
                asyncio.create_task(from_worker()),
                asyncio.create_task(from_client()),
                asyncio.create_task(call.ended.wait()),
            ]
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            await asyncio.shield(teardown())
