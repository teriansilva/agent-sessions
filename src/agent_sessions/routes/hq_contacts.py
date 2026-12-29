"""Settings → HQ → Contacts (#2634 W3): the roster HQ answers with, and the brand's own contacts.

* ``GET /api/hq/contacts`` — the ONE roster, lean: who may answer, in order, with their media.
  No personality text, so the gallery and the boot path never pay for it.
* ``GET /api/hq/contacts/editor`` — what the Contacts page (and W5's wizard step) hydrate from:
  every brand contact with its personality, where it comes from, the Generals switch, the
  managed lock and the limits.
* Writes, each the operator's (cookie) behind the CSRF/Origin guard, each one transaction of
  ``hq_contacts.save_contacts`` (the brand's save, W2): ``POST`` (create, multipart),
  ``PATCH /{id}`` (multipart), ``DELETE /{id}``, ``POST /order``, ``PUT /generals``.
  The ``battlelab`` edition answers 404 (its contacts are the Generals, always on); a managed
  brand pack 409.

A multipart write carries a ``document`` field (the contact's fields as JSON, plus ``remove``:
the media to drop) and up to one ``portrait`` and one ``loop`` part. Their type is the sniffed
one; the loader refuses anything else, and the old file stays until the save commits.
"""

from __future__ import annotations

import asyncio
import json

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from python_multipart.exceptions import FormParserError
from starlette.formparsers import MultiPartException

from .. import brand, brand_html, brand_store, hq_contacts, prefs, view_text
from ..api_errors import api_error, request_language
from ..error_text import said

_NO_STORE = {"Cache-Control": "no-store"}
_FORM_OVERHEAD = 64 * 1024
_WRITE_MAX = brand.PORTRAIT_MAX_BYTES + brand.LOOP_MAX_BYTES + brand_store.DOC_MAX_BYTES
_MEDIA = tuple(brand.CONTACT_MEDIA)


def _general_media(cid: str) -> dict:
    # The Generals' files ship in the build under `public/hq/`; relative to the app's base.
    return {"poster": f"hq/{cid}.jpg", "webm": f"hq/{cid}.webm", "mp4": f"hq/{cid}.mp4"}


def _brand_media(b: brand.Brand, cid: str) -> dict:
    portrait = brand_html.contact_media_url(b, cid, "portrait")
    loop = brand_html.contact_media_url(b, cid, "loop")
    a = b.assets.get(brand.contact_asset(cid, "loop"))
    return {
        "poster": portrait,
        "webm": loop if a is not None and a.mime == "video/webm" else None,
        "mp4": loop if a is not None and a.mime == "video/mp4" else None,
    }


def _editable(b: brand.Brand) -> bool:
    return b.edition == brand.WHITELABEL and not b.managed


def roster_view(b: brand.Brand | None = None) -> dict:
    b = b or brand.current()
    raw = prefs.get_hq_contact_raw()
    contacts = hq_contacts.roster(b)
    return {
        "contacts": [
            {
                "id": c.id,
                "name": c.name,
                "role": c.role or hq_contacts.region(c.id),
                "builtin": c.builtin,
                "media": _general_media(c.id) if c.builtin else _brand_media(b, c.id),
                "voice_group": c.voice_group or "woman",
                "call_style": c.call_style,
                "call_speed": c.call_speed,
            }
            for c in contacts
        ],
        # Random's order, one contact per UTC day (the client picks `cycle[day % len]`).
        "cycle": list(hq_contacts.random_cycle(tuple(c.id for c in contacts))),
        # The brand this roster was read from: a page files the answer under it, so an answer that
        # lands after the brand moved on is never shown as another brand's roster (#2660).
        "brand_hash": b.hash,
        "generals": b.hq_generals,
        "editable": _editable(b),
        # The pref names a contact that is gone or hidden: it reads as Off, and the page says why.
        "chosen_removed": (
            b.edition == brand.WHITELABEL
            and hq_contacts.is_contact_id(raw)
            and not hq_contacts.known(raw)
        ),
    }


def editor_view(b: brand.Brand | None = None) -> dict:
    b = b or brand.current()
    # Where each contact comes from is part of the loaded snapshot: a read never opens a layer.
    sources = b.hq_sources
    return {
        "contacts": [
            {
                **brand_store.contact_document(c),
                "media": _brand_media(b, c.id),
                "source": "state" if sources.get(c.id, "state") == "state" else "pack",
                # A pack's contact with in-app changes: DELETE resets it to the pack's.
                "overridden": sources.get(c.id) == "override",
            }
            for c in b.hq_contacts
        ],
        "generals": b.hq_generals,
        "editable": _editable(b),
        "managed": b.managed,
        "pack_id": b.id if b.managed else "",
        "default_personality": hq_contacts.DEFAULT_PERSONALITY,
        "limits": brand_store.limits(),
    }


def _guard_editable() -> None:
    b = brand.current()
    if b.edition != brand.WHITELABEL:
        raise api_error(404, "errors.hqContacts.fixedInEdition")
    if b.managed:
        raise api_error(409, "errors.hqContacts.managedBy", pack=b.id)


def _refuse(e: Exception, request: Request) -> HTTPException:
    if isinstance(e, hq_contacts.ContactError):
        # The message in the reader's language (#2614 L2 F); the field stays its path.
        detail = {"field": e.field, "message": e.message}
        return HTTPException(
            status_code=e.status, detail=view_text.localize(detail, request_language(request))
        )
    if isinstance(e, brand_store.Managed):
        return api_error(409, "errors.hqContacts.managedBy", pack=e.pack_id)
    if isinstance(e, brand.BrandError):
        return HTTPException(status_code=422, detail={"field": e.field, "message": e.message})
    raise e


def _saved(saved: brand_store.Saved, **extra) -> JSONResponse:
    body = {**extra, "roster": roster_view(saved.brand), "editor": editor_view(saved.brand)}
    if saved.install_error:
        body["install_error"] = saved.install_error  # committed; the next start loads it
        return JSONResponse(body, status_code=500, headers=_NO_STORE)
    return JSONResponse(body, headers=_NO_STORE)


async def _json_body(request: Request) -> object:
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > brand_store.DOC_MAX_BYTES:
        raise api_error(413, "errors.hqContacts.tooLarge")
    try:
        return await request.json()
    except ValueError:
        raise api_error(422, "errors.hqContacts.bodyNotJson") from None


async def _contact_form(request: Request) -> tuple[dict, dict[str, bytes | None]]:
    """``(fields, media)`` from a multipart contact write."""
    declared = request.headers.get("content-length")
    if not (declared and declared.isdigit()):
        raise api_error(411, "errors.hqContacts.lengthRequired")
    if int(declared) > _WRITE_MAX + _FORM_OVERHEAD:
        raise api_error(413, "errors.hqContacts.tooLarge")
    if not request.headers.get("content-type", "").startswith("multipart/form-data"):
        raise api_error(415, "errors.hqContacts.notMultipart")
    media: dict[str, bytes | None] = {}
    try:
        async with request.form(
            max_files=len(_MEDIA), max_fields=1, max_part_size=brand.LOOP_MAX_BYTES + 1
        ) as form:
            raw = form.get("document")
            if not isinstance(raw, str):
                raise api_error(422, "errors.hqContacts.noDocument")
            try:
                fields = json.loads(raw)
            except ValueError:
                raise api_error(422, "errors.hqContacts.documentNotJson") from None
            if not isinstance(fields, dict):
                raise api_error(422, "errors.hqContacts.documentNotObject")
            for key in form:
                if key != "document" and key not in _MEDIA:
                    raise api_error(422, "errors.hqContacts.unexpectedField", field=key)
            for kind in _MEDIA:
                part = form.get(kind)
                if part is None or isinstance(part, str):
                    continue
                cap = brand.CONTACT_MEDIA[kind][1]
                data = await part.read(cap + 1)
                if len(data) > cap:
                    big = said(
                        f"is larger than {cap // 2**20} MB",
                        "errorsHq.contacts.mediaTooLarge",
                        mb=str(cap // 2**20),
                    )
                    detail = {"field": kind, "message": big}
                    raise HTTPException(
                        status_code=422,
                        detail=view_text.localize(detail, request_language(request)),
                    )
                media[kind] = data
    except (MultiPartException, FormParserError, ValueError):
        raise api_error(400, "errors.hqContacts.malformedMultipart") from None
    remove = fields.pop("remove", [])
    if not (isinstance(remove, list) and all(r in _MEDIA for r in remove)):
        raise api_error(422, "errors.hqContacts.removeInvalid")
    for kind in remove:
        media.setdefault(kind, None)
    return fields, media


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.get("/api/hq/contacts")
    async def get_roster(_user: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(roster_view), headers=_NO_STORE)

    @app.get("/api/hq/contacts/editor")
    async def get_editor(_user: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(editor_view), headers=_NO_STORE)

    async def run(request: Request, fn, *args, **extra) -> JSONResponse:
        try:
            out = await asyncio.to_thread(fn, *args)
        except (brand.BrandError, brand_store.Managed, hq_contacts.ContactError) as e:
            raise _refuse(e, request) from None
        if isinstance(out, tuple):
            saved, cid = out
            return _saved(saved, id=cid)
        return _saved(out, **extra)

    @app.post("/api/hq/contacts")
    async def create_contact(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        _guard_editable()
        fields, media = await _contact_form(request)
        media = {k: v for k, v in media.items() if v is not None}
        return await run(request, hq_contacts.create, fields, media)

    @app.patch("/api/hq/contacts/{contact_id}")
    async def patch_contact(
        contact_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        _guard_editable()
        fields, media = await _contact_form(request)
        return await run(request, hq_contacts.patch, contact_id, fields, media)

    @app.delete("/api/hq/contacts/{contact_id}")
    async def delete_contact(
        contact_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        _guard_editable()
        return await run(request, hq_contacts.delete, contact_id)

    @app.post("/api/hq/contacts/order")
    async def order_contacts(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        _guard_editable()
        body = await _json_body(request)
        ids = body.get("ids") if isinstance(body, dict) else None
        return await run(request, hq_contacts.reorder, ids)

    @app.put("/api/hq/contacts/generals")
    async def set_generals(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        _guard_editable()
        body = await _json_body(request)
        on = body.get("enabled") if isinstance(body, dict) else None
        return await run(request, hq_contacts.set_generals, on)
