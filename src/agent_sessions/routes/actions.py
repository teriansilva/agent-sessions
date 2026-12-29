"""``GET /api/actions`` — Library → Actions, the gallery (#2248 P1). Read-only.

``GET /api/actions/scripts?project_id=`` — the files a *Run a script* action could pick in a
project's folder (#2248 P3): the wizard's script picker. Read-only, and only inside the roots and
outside ``folder_exclusions``; the save checks the pick again and pins its checksum. HQ coverage
``never`` (HQ never authors a command or picks a script).

``GET /api/actions/procedures?project_id=`` — what a *Run a playbook* action could run in a
project (#2221 P3): its deployed procedures, and for each ready one the inputs an item may pick
and the team the specialist pool gives it now, with the lines a consent to that team would show.
Read-only; the save checks the team again and pins the plan. HQ coverage ``never`` (HQ never
authors an unattended start).

Every action's manifest facts (label, category, description, typed inputs and outputs, effect
class, triggers), what it needs and whether that holds now, and how many automations use it. The
automation wizard's What step picks from the same list. Login, like `/api/automations`; there is no
write here, so no CSRF. `no-store`: availability and use change under it.
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI
from fastapi.responses import JSONResponse

from .. import api_errors, error_text
from .. import automations as model
from ..actions import registry
from ..error_text import said

ACTIONS_API = "/api/actions"
SCRIPTS_API = "/api/actions/scripts"
PROCEDURES_API = "/api/actions/procedures"
_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}


def register(app: FastAPI, *, logged_in) -> None:
    @app.get(ACTIONS_API)
    async def list_actions(_user: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(registry.gallery), headers=_NO_STORE)

    @app.get(SCRIPTS_API)
    async def list_scripts(project_id: str, _user: str = Depends(logged_in)) -> JSONResponse:
        from ..actions import run_script

        try:
            body = await asyncio.to_thread(run_script.list_scripts, project_id)
        except model.AutomationError as e:
            raise api_errors.from_exception(e.status, e, headers=_NO_STORE) from None
        return JSONResponse(body, headers=_NO_STORE)

    @app.get(PROCEDURES_API)
    async def list_procedures(project_id: str, _user: str = Depends(logged_in)) -> JSONResponse:
        from .. import mission_sorties

        try:
            body = await asyncio.to_thread(_procedures, mission_sorties, project_id)
        except model.AutomationError as e:
            raise api_errors.from_exception(e.status, e, headers=_NO_STORE) from None
        return JSONResponse(body, headers=_NO_STORE)


def _procedures(sorties, project_id: str) -> dict:
    from .. import automation_runner, missions

    if not isinstance(project_id, str) or not project_id or len(project_id) > 200:
        raise model.AutomationError(
            said("project_id must be a project id", "errorsAutomations.route.projectId")
        )
    cwd = model.resolve_mission_cwd(project_id)
    if cwd.get("missing"):
        raise model.AutomationError(cwd["missing"], status=404)
    if not automation_runner.scope_ok(cwd.get("real")):
        raise model.AutomationError(
            said(
                "that project's folder is outside your project folders",
                "errorsAutomations.route.folderOutside",
            )
        )
    try:
        return sorties.procedures(project_id)
    except missions.MissionError as e:
        raise model.AutomationError(error_text.of(e), status=e.status) from None
