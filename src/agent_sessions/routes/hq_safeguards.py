"""HQ's backstops in Settings → AI → HQ → Safeguards (#2740, epic #2494 N5/N6).

* ``GET /api/hq/safeguards`` — the limits, the "Ask me before …" list, the pause and the counts.
* ``PUT /api/hq/safeguards`` — the Commander's write: ``{"revision"}`` plus ``limits`` and/or
  ``ask_before``; a compare-and-set on the revision (409 when stale).
* ``POST /api/hq/stop`` — Stop: pause HQ's own work, run each lane's stop hook and stop every HQ
  turn and command.
* ``POST /api/hq/resume`` — end the pause; the counts start over.

Every write is login + CSRF + Origin and refused 403 in process, so HQ can never change its own
limits or list, resume itself or pause itself through a route (N3).
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import asgi_call, error_text, hq_safeguards, view_text
from ..api_errors import request_language
from ..error_text import said

LOCKED_FROM_HQ = "HQ can't change its own safeguards; only you can, in Settings"


async def _body(request: Request) -> object:
    try:
        return await request.json()
    except Exception:  # noqa: BLE001 — a malformed body is a 422, not a 500
        return None


def _refused(request: Request, e: Exception, status: int) -> JSONResponse:
    """A refusal in the reader's language: English for HQ's in-process calls (#2614 L2 F)."""
    body = view_text.localize({"detail": error_text.of(e)}, request_language(request))
    return JSONResponse(body, status_code=status)


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    async def _run(request: Request, fn, *args) -> JSONResponse:
        try:
            out = await asyncio.to_thread(fn, *args)
        except hq_safeguards.SafeguardsError as e:
            return _refused(request, e, e.status)
        return JSONResponse(out)

    @app.get("/api/hq/safeguards")
    async def get_safeguards(request: Request, _: str = Depends(logged_in)) -> JSONResponse:
        return await _run(request, hq_safeguards.view)

    @app.put("/api/hq/safeguards")
    async def put_safeguards(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        return await _run(request, hq_safeguards.update, await _body(request))

    @app.post("/api/hq/stop")
    async def stop_hq(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        out = await hq_safeguards.stop("app")
        if out.get("pause_failed"):
            failed = said(hq_safeguards.PAUSE_FAILED, "errorsHqSettings.route.pauseFailed")
            body = view_text.localize({**out, "detail": failed}, request_language(request))
            return JSONResponse(body, status_code=503)
        return JSONResponse(out)

    @app.post("/api/hq/resume")
    async def resume_hq(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        return await _run(request, hq_safeguards.resume)
