"""Shared relay status and viewer controls. The desktop rollout grants no credential routes."""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from ..api_errors import api_error
from ..desktop import is_desktop
from ..homefree.control import request as control


def directory() -> Path:
    return (
        Path(os.getenv("AGENT_SESSIONS_HOME") or "~/.local/share/agent-sessions").expanduser()
        / "homefree"
    )


async def state(action: str = "status") -> dict:
    folder = directory()
    configured = await asyncio.to_thread((folder / "access_key").is_file)
    result = {"configured": configured, "online": False, "viewers": [], "running": False}
    try:
        info = await control(folder, action)
    except (OSError, EOFError, ValueError, asyncio.LimitOverrunError):
        if action != "status":
            raise api_error(503, "errors.remoteAccess.controlUnavailable") from None
        return result
    if "error" in info:
        raise api_error(409, "errors.remoteAccess.viewerChanged")
    result.update(running=True, online=info["online"], viewers=info["viewers"])
    return result


def register(app: FastAPI, logged_in, csrf_guard) -> None:
    def local(request: Request):
        if not is_desktop(request):
            raise api_error(403, "errors.remoteAccess.useWindowsApp")

    @app.get("/api/remote-access", dependencies=[Depends(logged_in), Depends(local)])
    async def status():
        return JSONResponse(await state(), headers={"Cache-Control": "no-store"})

    @app.post(
        "/api/remote-access/viewers/{handle}/disconnect",
        dependencies=[Depends(csrf_guard), Depends(local)],
    )
    async def disconnect(handle: str):
        if not re.fullmatch("[0-9a-f]{24}", handle):
            raise HTTPException(404)
        return await state(f"disconnect {handle}")

    @app.post(
        "/api/remote-access/viewers/disconnect-all",
        dependencies=[Depends(csrf_guard), Depends(local)],
    )
    async def disconnect_all():
        return await state("disconnect-all")
