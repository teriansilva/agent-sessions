"""Settings → AI → HQ → Websites (#2909, epic #2494 P9).

* ``GET /api/hq/websites`` — the switch, its state (``off`` / ``on`` / ``needs_consent``), what this
  computer lacks and the browser's download. Only ``{"approved": false}`` while HQ's browser isn't
  approved.
* ``PUT /api/hq/websites`` — ``{"revision", "enabled"}`` (compare-and-set, 409 when stale). Off ends
  a running errand and a running download.

Login, CSRF and Origin like every write, and **never from HQ itself**: an in-process request
(`asgi_call`, how every HQ operation reaches a route) is refused 403.
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import asgi_call, hq_browser, hq_web_settings
from ..api_errors import api_error, from_exception


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get("/api/hq/websites")
    async def get_websites(_: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(hq_web_settings.view))

    @app.put("/api/hq/websites")
    async def put_websites(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            raise api_error(403, "errorsSystem.hqWebsites.locked")
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001 — a malformed body is a 422, not a 500
            body = None
        try:
            view = await asyncio.to_thread(hq_web_settings.update, body)
        except hq_web_settings.WebSettingsError as e:
            raise from_exception(e.status, e) from None
        if view["state"] != "on":
            await hq_browser.close_running()
        return JSONResponse(view)
