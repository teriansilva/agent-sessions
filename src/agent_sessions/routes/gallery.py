"""Authenticated gallery inspection/import and inert local skills; all writes CSRF guarded."""

from __future__ import annotations

import asyncio
import json

from fastapi import Depends, Request
from fastapi.responses import JSONResponse

from .. import error_text, view_text
from ..api_errors import request_language
from ..error_text import said
from ..gallery import contract, gallery_client, library, skills
from ..playbooks import store

NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
MAX_BODY = 4 * 1024 * 1024


async def body(request, fields, optional=frozenset()):
    chunks = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_BODY:
            raise store.StoreError(
                said("Gallery request is too large.", "errorsGallery.route.galleryRequestTooLarge"),
                status=413,
            )
        chunks.append(chunk)
    try:
        value = json.loads(
            b"".join(chunks),
            object_pairs_hook=contract._pairs,
            parse_float=contract._no_float,
            parse_constant=contract._no_float,
        )
    except (ValueError, UnicodeError, RecursionError):
        raise contract.GalleryError(
            said("Expected unambiguous JSON.", "errorsGallery.route.expectedUnambiguousJson")
        ) from None
    if not isinstance(value, dict) or not fields <= set(value) <= fields | optional:
        raise contract.GalleryError(
            said(
                "Unexpected or missing gallery request fields.",
                "errorsGallery.route.unexpectedMissingGalleryRequest",
            )
        )
    return value


def response(value, status=200):
    """``value`` in the request's language (#2614 L2 F); in-process calls read English."""
    return JSONResponse(view_text.localize(value), status_code=status, headers=NO_STORE)


def register(app, *, logged_in, csrf_guard):
    slots = asyncio.Semaphore(4)

    async def call(fn, *args, **kwargs):
        try:
            await asyncio.wait_for(slots.acquire(), 0.1)
        except TimeoutError:
            raise store.StoreError(
                said("The gallery is busy; try again.", "errorsGallery.route.galleryBusyTryAgain"),
                status=503,
            ) from None
        try:
            return await gallery_client._finish(lambda: fn(*args, **kwargs))
        finally:
            slots.release()

    @app.middleware("http")
    async def errors(request, handler):
        if not request.url.path.startswith(("/api/gallery", "/api/library/skills")):
            return await handler(request)
        try:
            lang = request_language(request)
        except Exception:  # noqa: BLE001 — an unreadable pref reads English, never a 500
            lang = view_text.i18n.SOURCE
        token = view_text.LANG.set(lang)
        try:
            result = await handler(request)
        except store.StoreError as exc:
            return response({"detail": exc.detail, **exc.extra}, exc.status)
        except (ValueError, UnicodeError, TypeError, KeyError, RecursionError) as exc:
            return response(
                {
                    "detail": error_text.of(exc)
                    or said("Gallery validation refused.", "errorsGallery.route.validationRefused")
                },
                422,
            )
        except OSError:
            return response(
                {
                    "detail": said(
                        "Gallery storage is unavailable. Check the operation before retrying.",
                        "errorsGallery.route.storageUnavailable",
                    )
                },
                503,
            )
        finally:
            view_text.LANG.reset(token)
        result.headers.update(NO_STORE)
        return result

    @app.get("/api/gallery", dependencies=[Depends(logged_in)])
    async def catalog(request: Request):
        return response(await call(library.catalog))

    @app.post("/api/gallery/refresh", dependencies=[Depends(csrf_guard)])
    async def refresh(request: Request):
        try:
            await asyncio.wait_for(slots.acquire(), 0.1)
        except TimeoutError:
            raise store.StoreError(
                said("The gallery is busy; try again.", "errorsGallery.route.galleryBusyTryAgain"),
                status=503,
            ) from None
        try:
            await gallery_client.refresh()
        except gallery_client.Unreachable as exc:
            # Not a refusal of content: the SPA shows "can't be reached" + Try again (#1440).
            raise store.StoreError(error_text.of(exc), status=503, reason="unreachable") from None
        finally:
            slots.release()
        return response(await call(library.catalog))

    @app.get("/api/gallery/content/{digest}", dependencies=[Depends(logged_in)])
    async def inspect(request: Request):
        return response(
            await call(
                library.inspect,
                request.path_params["digest"],
                request.query_params.get("local_id", "local-copy"),
            )
        )

    @app.post("/api/gallery/import", dependencies=[Depends(csrf_guard)])
    async def import_copy(request: Request):
        value = await body(request, {"kind", "id", "digest", "operation", "acknowledge"})
        return response(
            await call(
                library.import_copy,
                value["kind"],
                value["id"],
                value["digest"],
                value["operation"],
                value["acknowledge"],
            )
        )

    @app.get("/api/gallery/operations/{operation}", dependencies=[Depends(logged_in)])
    async def operation(request: Request):
        return response(await call(library.operation, request.path_params["operation"]))

    @app.post("/api/gallery/compare", dependencies=[Depends(csrf_guard)])
    async def compare(request: Request):
        value = await body(request, {"kind", "id", "digest"})
        return response(await call(library.compare, value["kind"], value["id"], value["digest"]))

    @app.post("/api/gallery/update", dependencies=[Depends(csrf_guard)])
    async def update(request: Request):
        value = await body(
            request,
            {"kind", "id", "new_id", "digest", "comparison", "files", "operation", "acknowledge"},
        )
        return response(
            await call(
                library.apply_update,
                value["kind"],
                value["id"],
                value["digest"],
                value["comparison"],
                value["files"],
                value["operation"],
                value["acknowledge"],
                new_id=value["new_id"],
            )
        )

    @app.get("/api/library/skills", dependencies=[Depends(logged_in)])
    async def skill_list(request: Request):
        return response(await call(skills.listing))

    @app.post("/api/library/skills", dependencies=[Depends(csrf_guard)])
    async def skill_create(request: Request):
        # A new local skill from scratch (#1611): HQ's "write me a skill". NOREPLACE, inert, no
        # origin — `skills.save` refuses an id that exists (409) and runs the shared tree checks.
        # An HQ import (#2145) adds `repo_origin`: display-only, unverified, saved with the bytes.
        value = await body(request, {"new_id", "files"}, frozenset({"repo_origin"}))
        return response(
            await call(
                library.create_skill, value["new_id"], value["files"], value.get("repo_origin")
            ),
            201,
        )

    @app.get("/api/library/skills/{id}", dependencies=[Depends(logged_in)])
    async def skill_detail(request: Request):
        return response(await call(skills.get, request.path_params["id"]))

    @app.post("/api/library/skills/{id}/copies", dependencies=[Depends(csrf_guard)])
    async def skill_save(request: Request):
        value = await body(request, {"revision", "origin", "files", "new_id", "operation"})
        store.revision(value["revision"])
        return response(
            await call(
                library.edit_skill_copy,
                request.path_params["id"],
                value["new_id"],
                value["revision"],
                value["origin"],
                value["files"],
                value["operation"],
            )
        )
