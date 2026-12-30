"""``GET /api/flows/nodes`` — everything that can become a node in a flow (#3010). Read-only.

``?project_id=`` adds the parts that belong to a project (its tools and its deployed playbook);
without it those sources answer that they need one. Login, no write, so no CSRF. `no-store`: what is
connected and ready changes under it.

``GET`` and ``PUT /api/flows/layout/{playbook_id}/{flow_id}`` — where a workflow's steps lie on the
canvas (#3013): ``{positions: {step_id: [x, y]}}``. The write needs the session and ``csrf_guard``.
It changes no playbook. A refusal is ``{detail, code}`` with a closed code.
"""

from __future__ import annotations

import asyncio
import json
import logging

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import api_errors, flow_catalog, flow_layout
from ..error_text import said
from ..playbooks import store as playbooks

log = logging.getLogger(__name__)

NODES_API = "/api/flows/nodes"
LAYOUT_API = "/api/flows/layout/{playbook_id}/{flow_id}"
_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}


async def _positions(request: Request) -> object:
    """The body's ``positions``, read up to its bound and never past it."""
    raw = b""
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > flow_layout.BODY_MAX:
            raise flow_layout.LayoutError("too_large", 413)
    try:
        body = json.loads(raw)
    except (ValueError, RecursionError):
        body = None
    if not isinstance(body, dict) or set(body) != {"positions"}:
        raise flow_layout.LayoutError("bad_positions", 422)
    return body["positions"]


_WORDS = {
    "bad_positions": "errorsPlaybooks.layout.badPositions",
    "full": "errorsPlaybooks.layout.full",
    "no_workflow": "errorsPlaybooks.layout.noWorkflow",
    "too_large": "errorsPlaybooks.layout.tooLarge",
    "unavailable": "errorsPlaybooks.layout.unavailable",
}


def _refused(e: Exception) -> api_errors.ApiError:
    code, status = "unavailable", 503
    if isinstance(e, flow_layout.LayoutError):
        code, status = e.code, e.status
    else:
        log.warning("flow layout: the store can't be used (%s)", type(e).__name__)
    return api_errors.api_error(status, _WORDS[code], code=code, headers=_NO_STORE)


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get(NODES_API)
    async def list_nodes(
        project_id: str | None = None, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        if project_id is not None and not 0 < len(project_id) <= flow_catalog.PROJECT_ID_MAX:
            words = said("project_id must be a project id", "errorsAutomations.route.projectId")
            raise api_errors.from_exception(422, ValueError(words), headers=_NO_STORE)
        body = await asyncio.to_thread(flow_catalog.nodes, project_id)
        return JSONResponse(body, headers=_NO_STORE)

    @app.get(LAYOUT_API)
    async def read_layout(
        playbook_id: str, flow_id: str, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        try:
            positions = await asyncio.to_thread(flow_layout.read, playbook_id, flow_id)
        except (flow_layout.LayoutError, OSError, playbooks.StoreError) as e:
            raise _refused(e) from None
        return JSONResponse({"positions": positions}, headers=_NO_STORE)

    @app.put(LAYOUT_API)
    async def write_layout(
        playbook_id: str,
        flow_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            positions = await _positions(request)
            await asyncio.to_thread(flow_layout.write, playbook_id, flow_id, positions)
        except (flow_layout.LayoutError, OSError, playbooks.StoreError) as e:
            raise _refused(e) from None
        return JSONResponse({"ok": True}, headers=_NO_STORE)
