"""Mission shelf routes (#1740 P1a): the manifest, the verdict and the mission-bound read path.

Every route is ``logged_in``; the verdict also takes ``csrf_guard`` (which carries the
Origin/Referer check). Store work goes through :func:`missions.run_admitted`; file work through
the file panel's own bounded pool (`routes.files._run`), never the interpreter's default pool.

**The read path takes no path.** ``GET /api/missions/{id}/shelf/{item}/raw`` resolves the file
from the item row, and only when the item is THIS mission's; every read then re-proves the
mission's folders, the roots, `folder_exclusions`, no symlink and a regular file on the opened
descriptor (`mission_shelf.open_verified`), and decides the inline type from the bytes being
served (`mission_shelf.inline_type`). Streaming, ranges, the `max` cap, the raw-stream slots and
the sandbox headers are `/api/files/raw`'s own (`routes.files.stream_raw`). It is therefore
stricter than `/api/files/raw`, which is home-rooted (`docs/invariants/file-raw.md`).
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse, Response

from .. import (
    error_text,
    files,
    i18n,
    mission_debrief,
    mission_shelf,
    mission_shelf_git,
    missions,
    view_text,
)
from ..api_errors import api_error, from_exception, from_said, request_language
from ..error_text import said
from . import files as files_routes

_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
#: How much of a file the inline decision reads: enough for every magic number and for the text
#: document's NUL sniff (the file viewer's own 8 KiB).
_HEAD_BYTES = 8192


def _lang(request: Request) -> str:
    try:
        return request_language(request)
    except Exception:  # noqa: BLE001 — an unreadable pref reads English, never a 500
        return i18n.SOURCE


def _fail(request: Request, e: missions.MissionError) -> JSONResponse:
    body: dict = {"detail": error_text.of(e)}
    if isinstance(e, mission_shelf.ShelfConflict):
        body["revision"] = e.revision
    return JSONResponse(
        view_text.localize(body, _lang(request)), status_code=e.status, headers=_NO_STORE
    )


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get("/api/missions/{mission_id}/shelf")
    async def shelf_manifest(
        mission_id: str, request: Request, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        """One page of the shelf: `{revision, counts, items, next_cursor}`. Counts and file checks
        describe the whole shelf, before the filters."""
        q = request.query_params
        try:
            missions.validate_id(mission_id)
            if not q.get("cursor"):
                # Found-in-git work (git subprocesses) on a thread of its own, never inside the
                # store's admission pool; serialised per mission and never raising.
                await asyncio.to_thread(mission_shelf_git.refresh, mission_id, wait=False)
            out = await missions.run_admitted(
                lambda: mission_shelf.manifest(
                    mission_id,
                    cursor=q.get("cursor"),
                    kind=q.get("kind"),
                    source=q.get("source"),
                    verdict=q.get("verdict"),
                    found=False,
                )
            )
        except missions.MissionError as e:
            return _fail(request, e)
        return JSONResponse(out, headers=_NO_STORE)

    @app.patch("/api/missions/{mission_id}/shelf/{item_id}")
    async def shelf_verdict(
        mission_id: str,
        item_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """``{expected_revision, verdict, note}`` → the item with its verdict, or 409 with the
        current revision when the shelf moved since it was read."""
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            raise api_error(422, "errors.missionShelf.objectRequired", headers=_NO_STORE)
        try:
            out = await missions.run_admitted(
                lambda: mission_shelf.set_verdict(
                    mission_id,
                    item_id,
                    expected_revision=body.get("expected_revision"),
                    verdict=body.get("verdict"),
                    note=body.get("note", ""),
                )
            )
        except missions.MissionError as e:
            return _fail(request, e)
        return JSONResponse(out, headers=_NO_STORE)

    @app.get("/api/missions/{mission_id}/debrief")
    async def debrief_read(
        mission_id: str, request: Request, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        """The debrief (#1740 P2): the facts read now from the records, the stored summary and
        whether it describes them (`fresh`). A mission in review or closed with no summary yet
        gets one written in the background (when an AI endpoint is configured)."""
        try:
            missions.validate_id(mission_id)
            await asyncio.to_thread(mission_shelf_git.refresh, mission_id, wait=False)
            out = await missions.run_admitted(lambda: mission_debrief.read(mission_id))
        except missions.MissionError as e:
            return _fail(request, e)
        if mission_debrief.wants_first(out):
            mission_debrief.generate_soon(mission_id)
            out["generating"] = True
        # A failed write's reason is ours (`mission_debrief._fail`): in the reader's language.
        return JSONResponse(view_text.localize(out, _lang(request)), headers=_NO_STORE)

    @app.post("/api/missions/{mission_id}/debrief")
    async def debrief_regenerate(
        mission_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Regenerate: write the summary from the records now, then return the debrief."""
        try:
            missions.validate_id(mission_id)
            await mission_debrief.regenerate(mission_id)
            out = await missions.run_admitted(lambda: mission_debrief.read(mission_id))
        except missions.MissionError as e:
            return _fail(request, e)
        return JSONResponse(view_text.localize(out, _lang(request)), headers=_NO_STORE)

    @app.get("/api/missions/{mission_id}/shelf/{item_id}/diff")
    async def shelf_diff(
        mission_id: str, item_id: str, request: Request, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        """A found code change's files and their patches (#1740 P1b). Takes no path: the patches
        were taken at collection, inside the mission's boundary, and are served as JSON text."""
        try:
            out = await missions.run_admitted(lambda: mission_shelf_git.diff(mission_id, item_id))
        except missions.MissionError as e:
            return _fail(request, e)
        return JSONResponse(out, headers=_NO_STORE)

    @app.get("/api/missions/{mission_id}/shelf/{item_id}/raw")
    async def shelf_raw(
        mission_id: str, item_id: str, request: Request, _user: str = Depends(logged_in)
    ) -> Response:
        """The bytes of one file item, mission-bound (see the module docstring)."""
        headers = files_routes._RAW_HEADERS
        download = request.query_params.get("download") == "1"
        try:
            row, bound = await missions.run_admitted(
                lambda: mission_shelf.read_plan(mission_id, item_id)
            )
        except missions.MissionError as e:
            raise from_exception(e.status, e, headers=headers) from None
        try:
            raw: files.RawFile = await files_routes._run(
                mission_id,
                files.open_raw_with,
                lambda: mission_shelf.open_verified(row["ref"], bound),
                orphan=files_routes._close_in_background,
            )
        except files.RawBusy as e:
            raise from_exception(
                503, e, headers={**headers, "Retry-After": str(files_routes._RAW_RETRY_AFTER_S)}
            ) from None
        except files.FsError as e:
            detail = (
                said("the file is no longer on disk", "errorsFiles.shelf.fileGone")
                if e.status == 404
                else said(
                    "the file is outside this mission's project folders",
                    "errorsFiles.shelf.fileOutside",
                )
                if e.status == 403
                else said("the file is not a regular file", "errorsFiles.shelf.fileNotRegular")
            )
            raise from_said(e.status, detail, headers=headers) from None
        except Exception:
            raise api_error(500, "errors.missionShelf.fileUnreadable", headers=headers) from None
        # THIS frame owns `raw` until `stream_raw` takes it: anything raised here closes it. A busy
        # panel pool is a 503 like any other raw refusal; a cancellation stays a cancellation.
        try:
            head = await files_routes._run(mission_id, raw.read, 0, _HEAD_BYTES)
            inline = mission_shelf.inline_type(row, raw.path, head, raw.size)
        except files.FilesBusy as e:
            files_routes._close_in_background(raw)
            raise from_exception(
                503, e, headers={**headers, "Retry-After": str(files_routes._RAW_RETRY_AFTER_S)}
            ) from None
        except Exception:
            files_routes._close_in_background(raw)
            raise api_error(500, "errors.missionShelf.fileUnreadable", headers=headers) from None
        except BaseException:
            files_routes._close_in_background(raw)
            raise
        return await files_routes.stream_raw(
            request, raw, key=mission_id, download=download, inline_type=inline
        )
