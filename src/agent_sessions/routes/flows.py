"""``GET /api/flows/nodes`` — everything that can become a node in a flow (#3010). Read-only.

``?project_id=`` adds the parts that belong to a project (its tools and its deployed playbook);
without it those sources answer that they need one. Login, no write, so no CSRF. `no-store`: what is
connected and ready changes under it.
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI
from fastapi.responses import JSONResponse

from .. import api_errors, flow_catalog
from ..error_text import said

NODES_API = "/api/flows/nodes"
_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}


def register(app: FastAPI, *, logged_in) -> None:
    @app.get(NODES_API)
    async def list_nodes(
        project_id: str | None = None, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        if project_id is not None and not 0 < len(project_id) <= flow_catalog.PROJECT_ID_MAX:
            words = said("project_id must be a project id", "errorsAutomations.route.projectId")
            raise api_errors.from_exception(422, ValueError(words), headers=_NO_STORE)
        body = await asyncio.to_thread(flow_catalog.nodes, project_id)
        return JSONResponse(body, headers=_NO_STORE)
