"""Settings → Brand (#2551 W2): read, check, save, export and import the in-app brand.

Every route is the operator's (cookie), and every write passes the CSRF/Origin guard. The work is
:mod:`brand_store`'s: one strict transaction for Save and Import alike, run in a worker thread so a
large brand never holds the event loop. Under a managed pack each write answers 409.

``PUT`` is multipart: a ``document`` field (the JSON document) plus one part per changed file,
named by its role. A role listed in the document's ``remove`` is dropped. Nothing reaches the live
brand before Save: the page previews unsaved uploads from the browser's own object URLs.
"""

from __future__ import annotations

import asyncio
import base64
import json

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from python_multipart.exceptions import FormParserError
from starlette.formparsers import MultiPartException

from .. import asgi_call, brand, brand_accent, brand_html, brand_services, brand_store

_NO_STORE = {"Cache-Control": "no-store"}
#: Multipart framing around the files, generously.
_FORM_OVERHEAD = 64 * 1024
#: Every kit role at its cap, the link preview and the document.
_SAVE_MAX = len(brand_store.ROLE_FILES) * brand.RASTER_MAX_BYTES + brand_store.DOC_MAX_BYTES


def _refuse(e: Exception) -> HTTPException:
    if isinstance(e, brand_store.Managed):
        return HTTPException(status_code=409, detail=f"the brand is managed by {e.pack_id}")
    if isinstance(e, brand_store.Refused):
        return HTTPException(
            status_code=422, detail={"field": "import", "message": e.message, "reasons": e.reasons}
        )
    if isinstance(e, brand.BrandError):
        return HTTPException(status_code=422, detail={"field": e.field, "message": e.message})
    raise e


def _guard_editable() -> None:
    """The cheap refusals, before any body is read."""
    b = brand.current()
    if b.edition != brand.WHITELABEL:
        raise HTTPException(status_code=404, detail="the brand is fixed in this edition")
    if b.managed:
        raise HTTPException(status_code=409, detail=f"the brand is managed by {b.id}")


def _declared_length(request: Request, cap: int) -> None:
    declared = request.headers.get("content-length")
    if not (declared and declared.isdigit()):
        raise HTTPException(status_code=411, detail="Content-Length required")
    if int(declared) > cap + _FORM_OVERHEAD:
        raise HTTPException(status_code=413, detail="too large")


def _document(raw: object) -> tuple[dict, list[str]]:
    if not isinstance(raw, str):
        raise HTTPException(status_code=422, detail="no document in the form")
    try:
        doc = json.loads(raw)
    except ValueError:
        raise HTTPException(status_code=422, detail="the document is not JSON") from None
    if not isinstance(doc, dict):
        raise HTTPException(status_code=422, detail="the document must be an object")
    remove = doc.pop("remove", [])
    if not (isinstance(remove, list) and all(r in brand_store.ROLE_FILES for r in remove)):
        raise HTTPException(status_code=422, detail="remove lists brand file roles")
    hq = doc.get("hq")
    if isinstance(hq, dict) and ("contacts" in hq or "order" in hq):
        # One owner per contact (#2634): HQ → Contacts. A brand save keeps them as they are.
        raise HTTPException(
            status_code=422,
            detail={"field": "hq.contacts", "message": "edit contacts in Settings → HQ → Contacts"},
        )
    return doc, remove


def _saved(saved: brand_store.Saved) -> JSONResponse:
    body = {"brand": saved.brand.public(), "editor": brand_store.editor(saved.brand)}
    if saved.install_error:
        # Committed on disk, not running: the next start loads it (#2635 decision).
        body["install_error"] = saved.install_error
        return JSONResponse(body, status_code=500, headers=_NO_STORE)
    return JSONResponse(body, headers=_NO_STORE)


#: Why the edition can't be switched here, for the card (Settings → About → Edition).
_LOCKED = {
    "environment": f"{brand.EDITION_ENV} is set in this install's environment",
    "pack": (
        f"a brand pack is mounted ({brand.BRAND_DIR_ENV}), and it needs the white-label edition"
    ),
}
#: The body of a switch: one small JSON object.
_EDITION_BODY_MAX = 1024


def _edition_view(b: brand.Brand | None = None) -> dict:
    try:
        return brand_store.edition_state(b=b)
    except brand.BrandError as e:  # a stored setting edited by hand since start-up
        raise HTTPException(
            status_code=409, detail={"field": e.field, "message": e.message}
        ) from None


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get("/api/brand/edition")
    async def get_edition(_user: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(_edition_view), headers=_NO_STORE)

    @app.put("/api/brand/edition")
    async def put_edition(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if asgi_call.in_process(request.scope):
            # The edition is the operator's own switch: HQ never flips it for them.
            raise HTTPException(status_code=403, detail="only you can switch the edition")
        _declared_length(request, _EDITION_BODY_MAX)
        body = await request.body()
        if len(body) > _EDITION_BODY_MAX:
            raise HTTPException(status_code=413, detail="too large")
        try:
            doc = json.loads(body)
        except ValueError:
            raise HTTPException(status_code=422, detail="the body is not JSON") from None
        if not isinstance(doc, dict) or set(doc) != {"edition"}:
            raise HTTPException(
                status_code=422, detail='send {"edition": "battlelab" | "whitelabel"}'
            )
        try:
            saved = await asyncio.to_thread(brand_store.set_edition, doc["edition"])
        except brand_store.EditionLocked as e:
            raise HTTPException(
                status_code=409, detail={"locked": e.reason, "message": _LOCKED[e.reason]}
            ) from None
        except brand.BrandError as e:
            raise HTTPException(
                status_code=422, detail={"field": e.field, "message": e.message}
            ) from None
        body_out = {
            "edition": await asyncio.to_thread(_edition_view, saved.brand),
            "brand": saved.brand.public(),
        }
        if saved.install_error:
            body_out["install_error"] = saved.install_error
            return JSONResponse(body_out, status_code=500, headers=_NO_STORE)
        return JSONResponse(body_out, headers=_NO_STORE)

    @app.get("/api/brand")
    async def get_brand(_user: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(brand_store.editor), headers=_NO_STORE)

    @app.get("/api/brand/services")
    async def brand_services_list(_user: str = Depends(logged_in)) -> JSONResponse:
        # Settings → About → Services (#2551 W6): read-only, in every edition.
        return JSONResponse(await asyncio.to_thread(brand_services.services), headers=_NO_STORE)

    @app.post("/api/brand/preview")
    async def preview(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """The verdict Save would give on an unsaved document (no files), and each theme's
        accent family with its text-on-accent contrast: the server's own derivation, so the
        page never computes one of its own."""
        _declared_length(request, brand_store.DOC_MAX_BYTES)
        try:
            doc = await request.json()
        except ValueError:
            raise HTTPException(status_code=422, detail="the document is not JSON") from None
        if not isinstance(doc, dict):
            raise HTTPException(status_code=422, detail="the document must be an object")
        doc.pop("remove", None)
        lower = brand.lower_layers()
        problem = None
        try:
            values = brand.check_document(lower, doc)
            colors = values["colors"]
        except brand.BrandError as e:
            problem = {"field": e.field, "message": e.message}
            colors = {}
        themes = {}
        for theme in brand.THEMES:
            fam = brand_accent.family(colors, theme)
            themes[theme] = fam and {
                "family": fam,
                # The same custom properties the brand's sheet sets, for the page's live preview.
                "vars": {
                    brand_accent.PROPS[k]: v for k, v in fam.items() if k in brand_accent.PROPS
                },
                "on_accent_contrast": round(
                    brand_accent.contrast(fam["on_accent"], fam["accent"]), 2
                ),
            }
        # The icon a name without a mark gets (its initial on the plate), for the preview of an
        # unsaved name: the server's own drawing, as the saved brand will serve it.
        name = doc.get("name") if isinstance(doc.get("name"), str) else brand.BUILTIN_NAME
        dark = (colors.get("dark") or {}).get("accent")
        icon = brand_html.initial_icon(name, dark)
        generated = "data:image/svg+xml;base64," + base64.b64encode(icon).decode("ascii")
        return JSONResponse(
            {"problem": problem, "themes": themes, "generated_icon": generated},
            headers=_NO_STORE,
        )

    @app.put("/api/brand")
    async def put_brand(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        _guard_editable()
        _declared_length(request, _SAVE_MAX)
        if not request.headers.get("content-type", "").startswith("multipart/form-data"):
            raise HTTPException(status_code=415, detail="send the brand as multipart/form-data")
        files: dict[str, bytes | None] = {}
        try:
            async with request.form(
                max_files=len(brand_store.ROLE_FILES),
                max_fields=1,
                max_part_size=brand.RASTER_MAX_BYTES + 1,
            ) as form:
                doc, remove = _document(form.get("document"))
                for role in brand_store.ROLE_FILES:
                    part = form.get(role)
                    if part is None or isinstance(part, str):
                        continue
                    data = await part.read(brand.RASTER_MAX_BYTES + 1)
                    if len(data) > brand.RASTER_MAX_BYTES:
                        raise HTTPException(
                            status_code=422,
                            detail={"field": role, "message": "is larger than 2 MB"},
                        )
                    files[role] = data
                for key in form:
                    if key != "document" and key not in brand_store.ROLE_FILES:
                        raise HTTPException(status_code=422, detail=f"unexpected field {key}")
        except (MultiPartException, FormParserError, ValueError):
            raise HTTPException(status_code=400, detail="malformed multipart body") from None
        for role in remove:
            files.setdefault(role, None)
        try:
            saved = await asyncio.to_thread(brand_store.save, doc, files)
        except (brand.BrandError, brand_store.Managed) as e:
            raise _refuse(e) from None
        return _saved(saved)

    @app.get("/api/brand/beneath/{role}")
    async def beneath_file(role: str, _user: str = Depends(logged_in)) -> Response:
        """The layers-below file for ``role`` (a pack's), for the preview of an unsaved removal.
        Served like ``/brand/<hash>/``: its validated bytes, nosniff, an SVG sandboxed."""
        asset = await asyncio.to_thread(brand_store.beneath, role)
        if asset is None:
            raise HTTPException(status_code=404, detail="no file beneath for this role")
        headers = {**_NO_STORE, "X-Content-Type-Options": "nosniff"}
        if asset.mime == "image/svg+xml":
            headers["Content-Security-Policy"] = brand_html.FILE_CSP
        return Response(asset.data, media_type=asset.mime, headers=headers)

    @app.get("/api/brand/export")
    async def export_brand(_user: str = Depends(logged_in)) -> Response:
        b = brand.current()
        body = await asyncio.to_thread(brand_store.export, b)
        return Response(
            body,
            media_type="application/zip",
            headers={
                **_NO_STORE,
                "Content-Disposition": f'attachment; filename="{b.id}-brand.zip"',
            },
        )

    @app.post("/api/brand/import")
    async def import_brand(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        _guard_editable()
        _declared_length(request, brand_store.IMPORT_MAX_BYTES)
        if not request.headers.get("content-type", "").startswith("multipart/form-data"):
            raise HTTPException(status_code=415, detail="send the pack as multipart/form-data")
        try:
            async with request.form(
                max_files=1, max_fields=1, max_part_size=brand_store.IMPORT_MAX_BYTES + 1
            ) as form:
                part = form.get("file")
                if part is None or isinstance(part, str):
                    raise HTTPException(status_code=422, detail="no file in the form")
                data = await part.read(brand_store.IMPORT_MAX_BYTES + 1)
        except (MultiPartException, FormParserError, ValueError):
            raise HTTPException(status_code=400, detail="malformed multipart body") from None

        def run() -> brand_store.Saved:
            doc, files = brand_store.read_pack(data)
            return brand_store.save(doc, files, replace=True)

        try:
            saved = await asyncio.to_thread(run)
        except (brand.BrandError, brand_store.Managed) as e:
            raise _refuse(e) from None
        return _saved(saved)
