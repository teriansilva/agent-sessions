"""Settings → AI → HQ → Websites (#2909, epic #2494 P9).

* ``GET /api/hq/websites`` — the switch, its state (``off`` / ``on`` / ``needs_consent``), what this
  computer lacks and the browser's download. Only ``{"approved": false}`` while HQ's browser isn't
  approved.
* ``PUT /api/hq/websites`` — ``{"revision", "enabled"}`` (compare-and-set, 409 when stale). Off ends
  a running errand and a running download.
* ``GET /api/hq/websites/logins`` — the websites HQ may sign in to (`hq_web_sites`), never a
  password. Only ``{"approved": false}`` while signing in isn't approved.
* ``POST /api/hq/websites/logins`` adds one, ``PUT …/{id}`` changes it (``password: null`` keeps
  the saved one, only for the same address), ``DELETE …/{id}?revision=`` forgets it. All
  compare-and-set.
  A browser that is at that website ends.

Login, CSRF and Origin like every write, and **never from HQ itself**: an in-process request
(`asgi_call`, how every HQ operation reaches a route) is refused 403.
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import asgi_call, ask_web, hq_browser, hq_web_settings, hq_web_sites
from ..api_errors import api_error, from_exception


async def _body(request: Request) -> object:
    try:
        return await request.json()
    except Exception:  # noqa: BLE001 — a malformed body is a 422, not a 500
        return None


async def _write_login(request: Request, sid: str, write) -> JSONResponse:
    if asgi_call.in_process(request.scope):
        raise api_error(403, "errorsSystem.hqWebsites.loginsLocked")
    try:
        view = await asyncio.to_thread(write)
    except hq_web_settings.WebSettingsError as e:
        raise from_exception(e.status, e) from None
    if sid:
        await ask_web.site_changed(sid)
    return JSONResponse(view)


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
        body = await _body(request)
        try:
            view = await asyncio.to_thread(hq_web_settings.update, body)
        except hq_web_settings.WebSettingsError as e:
            raise from_exception(e.status, e) from None
        if view["state"] != "on":
            await hq_browser.close_running()
        return JSONResponse(view)

    @app.get("/api/hq/websites/logins")
    async def get_logins(_: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(hq_web_sites.view))

    @app.post("/api/hq/websites/logins")
    async def post_login(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _body(request)
        return await _write_login(request, "", lambda: hq_web_sites.save(body))

    @app.put("/api/hq/websites/logins/{sid}")
    async def put_login(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _body(request)
        return await _write_login(request, sid, lambda: hq_web_sites.save(body, sid))

    @app.delete("/api/hq/websites/logins/{sid}")
    async def delete_login(
        sid: str,
        request: Request,
        revision: int,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _write_login(request, sid, lambda: hq_web_sites.remove(revision, sid))
