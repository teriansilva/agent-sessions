"""Shared artifact repositories (#2347 P1): the operator API, ``/api/repos…``.

The same surface as the artifact operator routes: every route is ``logged_in``, every mutation
also takes ``csrf_guard`` (CSRF + Origin), and store work runs off the event loop. A refusal is
``{detail: <words>, code: <code>}`` with the store's status. The repository's items are served by
the artifact hosting routes (``/artifacts/i/<item>/``), never here.
"""

from __future__ import annotations

import asyncio
import logging

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import artifact_store, repo_store, view_text
from ..api_errors import api_error
from ..error_text import said

log = logging.getLogger(__name__)

_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}


def _fail(e: Exception) -> JSONResponse:
    if isinstance(e, artifact_store.ArtifactRefused):
        words = repo_store.WORDS.get(e.code, repo_store.WORDS["bad_request"])
        return JSONResponse(
            {"detail": view_text.localize(words), "code": e.code},
            status_code=e.status,
            headers=_NO_STORE,
        )
    raise api_error(
        503, "errors.repos.storeUnavailable", code="store_unavailable", headers=_NO_STORE
    )


def _bad(words: str) -> JSONResponse:
    return JSONResponse(
        {"detail": view_text.localize(words), "code": "bad_request"},
        status_code=422,
        headers=_NO_STORE,
    )


async def _body(request: Request) -> dict | None:
    try:
        body = await request.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None


_ERRORS = (artifact_store.ArtifactRefused, artifact_store.ArtifactsUnavailable)


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get("/api/repos")
    async def repos_list(_user: str = Depends(logged_in)) -> JSONResponse:
        try:
            repos = await asyncio.to_thread(repo_store.list_repos)
        except _ERRORS as e:
            return _fail(e)
        return JSONResponse(
            {"repositories": repos, "quota_default": repo_store.QUOTA_DEFAULT}, headers=_NO_STORE
        )

    @app.post("/api/repos")
    async def repos_create(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _body(request)
        if body is None or set(body) - {"name", "description"}:
            return _bad(said("{name, description?} is required", "errorsShares.repo.nameRequired"))
        try:
            out = await asyncio.to_thread(
                repo_store.create, body.get("name"), body.get("description")
            )
        except _ERRORS as e:
            return _fail(e)
        return JSONResponse(out, status_code=201, headers=_NO_STORE)

    @app.get("/api/repos/{rid}")
    async def repos_get(rid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        try:
            out = await asyncio.to_thread(repo_store.get, rid)
        except _ERRORS as e:
            return _fail(e)
        if out is None:
            return _fail(artifact_store.ArtifactRefused("unknown_repository", status=404))
        return JSONResponse(out, headers=_NO_STORE)

    @app.patch("/api/repos/{rid}")
    async def repos_update(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _body(request)
        if body is None or not body or set(body) - {"name", "description"}:
            return _bad(
                said("{name?, description?} is required", "errorsShares.repo.patchRequired")
            )
        try:
            out = await asyncio.to_thread(
                lambda: repo_store.update(
                    rid, name=body.get("name"), description=body.get("description")
                )
            )
        except _ERRORS as e:
            return _fail(e)
        return JSONResponse(out, headers=_NO_STORE)

    @app.delete("/api/repos/{rid}")
    async def repos_delete(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            gone = await asyncio.to_thread(repo_store.delete, rid)
        except _ERRORS as e:
            return _fail(e)
        if not gone:
            return _fail(artifact_store.ArtifactRefused("unknown_repository", status=404))
        # Every peer's access to it ends too (#2347 P2). The per-call check already refuses a
        # repository that is gone; this keeps the grants' own record true. Best effort.
        fed = getattr(request.app.state, "federation", None)
        if fed is not None:
            try:
                await asyncio.to_thread(fed.store.end_repo_grants_for_repo, rid)
            except Exception:  # noqa: BLE001 — the delete stands; the check refuses the rest
                log.warning("repos: the deleted repository's peer access could not be ended")
        return JSONResponse({"deleted": rid}, headers=_NO_STORE)

    @app.get("/api/repos/{rid}/items")
    async def repos_items(
        rid: str, request: Request, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        try:
            out = await asyncio.to_thread(
                repo_store.items, rid, cursor=request.query_params.get("cursor") or None
            )
        except _ERRORS as e:
            return _fail(e)
        return JSONResponse(out, headers=_NO_STORE)

    @app.post("/api/repos/{rid}/items")
    async def repos_add(
        rid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """``{artifact_id, revision?, item_id?}``: an existing artifact's revision (the latest by
        default) becomes a new item, or a new revision of ``item_id``. No byte is copied."""
        body = await _body(request)
        if (
            body is None
            or "artifact_id" not in body
            or set(body)
            - {
                "artifact_id",
                "revision",
                "item_id",
            }
        ):
            return _bad(
                said(
                    "{artifact_id, revision?, item_id?} is required",
                    "errorsShares.repo.artifactRequired",
                )
            )
        try:
            out = await asyncio.to_thread(
                lambda: repo_store.add_artifact(
                    rid,
                    body.get("artifact_id"),
                    revision=body.get("revision"),
                    item_id=body.get("item_id"),
                )
            )
        except _ERRORS as e:
            return _fail(e)
        return JSONResponse(out, status_code=201, headers=_NO_STORE)

    @app.delete("/api/repos/{rid}/items/{iid}")
    async def repos_remove(
        rid: str, iid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            gone = await asyncio.to_thread(repo_store.remove_item, rid, iid)
        except _ERRORS as e:
            return _fail(e)
        if not gone:
            return _fail(artifact_store.ArtifactRefused("unknown_item", status=404))
        return JSONResponse({"removed": iid}, headers=_NO_STORE)
