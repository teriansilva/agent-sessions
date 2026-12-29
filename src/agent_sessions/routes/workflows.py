"""``/api/workflows`` — Workflows (#2603, #2604): pick one, answer a few questions, confirm once.

* ``GET  /api/workflows/definitions`` — the bundled definitions and what each still needs. With
  ``?folder=`` only those that fit that folder (#2624).
* ``POST /api/workflows/preview`` — what a setup would create and do. Writes nothing.
* ``POST /api/workflows`` — install (``definition_id, answers, request_id, consent, bound_digest``).
* ``GET  /api/workflows``, ``GET /api/workflows/{id}`` — installed workflows, their schedule,
  latest result and drift.
* ``POST /api/workflows/{id}/preview``, ``PATCH /api/workflows/{id}`` — change the answers.
* ``POST /api/workflows/{id}/continue | confirm | pause | resume | run`` and ``DELETE``.
* ``POST /api/workflows/{id}/template/preview``, ``POST /api/workflows/{id}/template`` — move an
  older install's instruction text into a prompt template (#2653), with the automation's consent.

Login on every route; CSRF on every write (and on both previews, which are POSTs). Nothing here
stores an automation or a project itself: `workflows.install` goes through their own functions.
Never cached: a workflow's state changes under it.
"""

from __future__ import annotations

import asyncio
import json

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import asgi_call, automations_store, error_text, view_text
from .. import automations as model
from ..error_text import said
from ..workflows import install, manifest, store

PREFIX = "/api/workflows"
BODY_MAX = 64 * 1024
_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}


def _json(body: dict, status: int = 200) -> JSONResponse:
    # Blocks and consent lines in the request's language (#2614 L2 H, `view_text`).
    return JSONResponse(view_text.localize(body), status_code=status, headers=_NO_STORE)


def _err(e: Exception) -> JSONResponse:
    status = int(getattr(e, "status", 500))
    extra = getattr(e, "extra", None) or {}
    return _json({"detail": error_text.of(e), **extra}, status)


_REFUSALS = (
    install.WorkflowError,
    store.StoreError,
    manifest.ManifestError,
    model.AutomationError,
    model.PinsUnavailable,
    automations_store.StoreError,
)


async def _body(request: Request) -> dict:
    raw = await request.body()
    if len(raw) > BODY_MAX:
        raise install.WorkflowError(
            said("the request is too large", "errorsWorkflows.route.tooLarge"), 413
        )
    try:
        body = json.loads(raw or b"{}")
    except ValueError:
        raise install.WorkflowError(
            said("the request is not JSON", "errorsWorkflows.route.notJson")
        ) from None
    if not isinstance(body, dict):
        raise install.WorkflowError(
            said("expected an object", "errorsWorkflows.route.expectedObject")
        )
    return body


def register(app: FastAPI, *, logged_in, csrf_guard, registry=None) -> None:
    async def _run(fn, *args):
        try:
            return _json(await asyncio.to_thread(fn, *args))
        except _REFUSALS as e:
            return _err(e)

    @app.get(PREFIX + "/definitions")
    async def workflow_definitions(
        folder: str | None = None, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        return await _run(install.definitions, folder)

    @app.post(PREFIX + "/preview")
    async def preview_workflow(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            body = await _body(request)
        except install.WorkflowError as e:
            return _err(e)
        return await _run(install.preview, body)

    @app.get(PREFIX)
    async def list_workflows(_user: str = Depends(logged_in)) -> JSONResponse:
        return await _run(install.list_all)

    @app.post(PREFIX)
    async def install_workflow(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            body = await _body(request)
            rid = body.get("request_id")
            if (
                isinstance(rid, str)
                and rid.startswith(install.HQ_REQUEST_PREFIX)
                and not asgi_call.in_process(request.scope)
            ):
                # HQ's own request ids record that HQ set it up (#2792); a browser never sends one.
                raise install.WorkflowError(
                    said(
                        "that request id is reserved for HQ's own setups",
                        "errorsWorkflows.route.requestIdReserved",
                    ),
                    422,
                )
            return _json(await install.install(body, registry), 201)
        except _REFUSALS as e:
            return _err(e)

    @app.get(PREFIX + "/{wid}")
    async def get_workflow(wid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        return await _run(install.one, wid)

    @app.post(PREFIX + "/{wid}/preview")
    async def preview_workflow_change(
        wid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            body = await _body(request)
        except install.WorkflowError as e:
            return _err(e)
        return await _run(install.preview_change, wid, body)

    @app.patch(PREFIX + "/{wid}")
    async def change_workflow(
        wid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            body = await _body(request)
        except install.WorkflowError as e:
            return _err(e)
        return await _run(install.change, wid, body)

    @app.post(PREFIX + "/{wid}/confirm")
    async def confirm_workflow(
        wid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            body = await _body(request)
        except install.WorkflowError as e:
            return _err(e)
        return await _run(install.confirm, wid, body)

    @app.post(PREFIX + "/{wid}/template/preview")
    async def preview_workflow_template(
        wid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        return await _run(install.preview_move, wid)

    @app.post(PREFIX + "/{wid}/template")
    async def move_workflow_template(
        wid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            body = await _body(request)
        except install.WorkflowError as e:
            return _err(e)
        return await _run(install.move, wid, body)

    @app.post(PREFIX + "/{wid}/continue")
    async def continue_workflow(
        wid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            return _json(await install.continue_install(wid, registry))
        except _REFUSALS as e:
            return _err(e)

    @app.post(PREFIX + "/{wid}/pause")
    async def pause_workflow(
        wid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        return await _run(install.simple, wid, "pause")

    @app.post(PREFIX + "/{wid}/resume")
    async def resume_workflow(
        wid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        return await _run(install.simple, wid, "resume")

    @app.post(PREFIX + "/{wid}/run")
    async def run_workflow(
        wid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            return _json(await install.run(wid, registry), 202)
        except _REFUSALS as e:
            return _err(e)

    @app.delete(PREFIX + "/{wid}")
    async def remove_workflow(
        wid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        return await _run(install.remove, wid)
