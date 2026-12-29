"""Settings → AI → HQ → On its own → HQ looks for ways to help (#2738, epic #2494 P16).

* ``GET /api/hq/proactive`` — the switch, its state (``off`` / ``on`` / ``needs_consent``), the
  settle time, the quiet-period look, the last wake, the next look and its reason.
* ``PUT /api/hq/proactive`` — ``{"revision", …}``: the switch, ``settle_min``, ``quiet_look_h``
  (compare-and-set, 409 when stale).
* ``GET /api/hq/suggestions`` — HQ's own suggestions for its home page (#2850): ``id``, ``text``
  and ``reason`` of at most three, none while the switch is off.

Login, CSRF and Origin like every write, and **never from HQ itself**: an in-process request
(`asgi_call`, how every HQ operation reaches a route) is refused 403, so HQ can never turn on its
own proactive mode. Pause now (``POST /api/hq/initiative/pause``) turns it off too.
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import asgi_call, error_text, hq_proactive, hq_suggestions, view_text
from ..api_errors import request_language

LOCKED_FROM_HQ = "HQ can't change how it looks for ways to help; only you can, in Settings"


def _refused(request: Request, e: Exception, status: int) -> JSONResponse:
    """A refusal in the reader's language: English for HQ's in-process calls (#2614 L2 F)."""
    body = view_text.localize({"detail": error_text.of(e)}, request_language(request))
    return JSONResponse(body, status_code=status)


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get("/api/hq/proactive")
    async def get_proactive(_: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(hq_proactive.view))

    @app.get("/api/hq/suggestions")
    async def get_suggestions(_: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse({"suggestions": await asyncio.to_thread(hq_suggestions.current)})

    @app.put("/api/hq/proactive")
    async def put_proactive(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001 — a malformed body is a 422, not a 500
            body = None
        try:
            view = await asyncio.to_thread(hq_proactive.update, body)
        except hq_proactive.ProactiveError as e:
            return _refused(request, e, e.status)
        if view["state"] != "on":
            hq_proactive.stop_running()  # the running proactive turn stops at its next step
        return JSONResponse(view)
