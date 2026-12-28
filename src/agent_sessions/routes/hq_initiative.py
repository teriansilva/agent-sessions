"""Settings → AI → HQ → On its own (#2726, epic #2494 P13): the switch, the optional stricter
row for turns HQ starts itself (R2), the optional digest and the standing instructions
(`hq_initiative`).

* ``GET /api/hq/initiative`` — the settings, their state (``off`` / ``on`` / ``needs_consent``) and
  the instructions.
* ``PUT /api/hq/initiative`` — ``{"revision", …}``: the switch, the stricter row and its classes,
  the digest time or none (compare-and-set, 409 when stale).
* ``POST /api/hq/initiative/pause`` — the switch off now, whatever the revision.
* ``POST /api/hq/instructions`` — a new instruction.
* ``PUT /api/hq/instructions/{id}`` / ``DELETE /api/hq/instructions/{id}?revision=`` — edit or
  remove one (compare-and-set).
* ``GET /api/hq/followups`` — the follow-ups HQ left itself (#2792, `hq_followups`).
* ``DELETE /api/hq/followups/{id}?revision=`` — the Commander cancels one (compare-and-set); a
  look running on it is asked to stop at its next step, and its grant already refuses every act.

Login, CSRF and Origin like every write, and **never from HQ itself**: an in-process request
(`asgi_call`, how every HQ operation reaches a route) is refused 403 on every write, so HQ can
never write its own instructions, switch or row (#2070 D-no-self-raise, I7).
"""

from __future__ import annotations

import asyncio
import logging

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import (
    asgi_call,
    error_text,
    hq_followups,
    hq_initiative,
    hq_initiative_turns,
    hq_proactive,
    view_text,
)
from ..api_errors import api_error, request_language
from ..error_text import said

LOCKED_FROM_HQ = "HQ can't change what it may do on its own; only you can, in Settings"
#: Pause now switched the instructions off and stopped the running turn, but the proactive switch
#: (#2738) could not be written: said as it is, never as a durable pause.
PROACTIVE_NOT_PAUSED = (
    "HQ's standing instructions are paused and the running turn is stopping, but looking for "
    "ways to help could not be switched off. Try again, or turn it off below."
)

log = logging.getLogger(__name__)


async def _body(request: Request) -> object:
    try:
        return await request.json()
    except Exception:  # noqa: BLE001 — a malformed body is a 422, not a 500
        return None


def _refuse(request: Request, e: hq_initiative.InitiativeError) -> JSONResponse:
    """A refusal in the reader's language: English for HQ's in-process calls (#2614 L2 F)."""
    body = view_text.localize({"detail": error_text.of(e)}, request_language(request))
    return JSONResponse(body, status_code=e.status)


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    # The consent's binding and a self-started turn's identity are `hq_identity`'s, bound once
    # in `main.py` (#2739).
    @app.get("/api/hq/initiative")
    async def get_initiative(_: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(hq_initiative.view))

    @app.put("/api/hq/initiative")
    async def put_initiative(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        body = await _body(request)
        try:
            view = await asyncio.to_thread(hq_initiative.update_settings, body)
        except hq_initiative.InitiativeError as e:
            return _refuse(request, e)
        if view["state"] != "on":
            # I5: the running instruction turn stops at its next step (a proactive one, #2738,
            # answers to its own switch).
            hq_initiative_turns.pause_instruction_turn()
        return JSONResponse(view)

    @app.post("/api/hq/initiative/pause")
    async def pause_initiative(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        try:
            try:
                view = await asyncio.to_thread(hq_initiative.pause)
            except hq_initiative.InitiativeError as e:
                return _refuse(request, e)
            # Pause now also stops HQ looking for ways to help (#2738).
            try:
                await asyncio.to_thread(hq_proactive.pause)
            except Exception:  # noqa: BLE001 — said honestly below; the running turn still stops
                log.warning("hq pause now: the proactive switch was not written", exc_info=True)
                said_ = said(PROACTIVE_NOT_PAUSED, "errorsHqSettings.route.proactiveNotPaused")
                return JSONResponse(
                    view_text.localize({"detail": said_}, request_language(request)),
                    status_code=500,
                )
            return JSONResponse(view)
        finally:
            # I5: whatever could be written, the running turn stops at its next step.
            hq_initiative_turns.pause_running()

    @app.post("/api/hq/instructions")
    async def create_instruction(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        body = await _body(request)
        try:
            row = await asyncio.to_thread(hq_initiative.create, body)
        except hq_initiative.InitiativeError as e:
            return _refuse(request, e)
        return JSONResponse({"instruction": row}, status_code=201)

    @app.put("/api/hq/instructions/{iid}")
    async def update_instruction(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        body = await _body(request)
        try:
            row = await asyncio.to_thread(hq_initiative.update, iid, body)
        except hq_initiative.InitiativeError as e:
            return _refuse(request, e)
        return JSONResponse({"instruction": row})

    @app.delete("/api/hq/instructions/{iid}")
    async def delete_instruction(
        iid: str,
        request: Request,
        revision: int = -1,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        try:
            await asyncio.to_thread(hq_initiative.delete, iid, revision)
        except hq_initiative.InitiativeError as e:
            return _refuse(request, e)
        return JSONResponse({"deleted": iid})

    @app.get("/api/hq/followups")
    async def get_followups(_: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(hq_followups.view))

    @app.delete("/api/hq/followups/{fid}")
    async def cancel_followup(
        fid: str,
        request: Request,
        revision: int = -1,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # HQ closes its own follow-ups with its tool; this route is the Commander's Cancel.
        if asgi_call.in_process(request.scope):
            return JSONResponse({"detail": LOCKED_FROM_HQ}, status_code=403)
        if not hq_followups.valid_id(fid):
            raise api_error(404, "errors.hqInitiative.noSuchFollowup")
        try:
            await asyncio.to_thread(
                hq_followups.close, fid, hq_followups.CANCELLED, revision=revision
            )
        except hq_followups.FollowupError as e:
            return _refuse(request, e)
        look = hq_initiative_turns.looking_at()
        if look == fid:
            hq_initiative_turns.pause_running()  # its next step; its grant already refuses
        return JSONResponse({"cancelled": fid})
