"""Template routes (#905, P1) — the operator's library of reusable messages.

* ``GET    /api/templates``                 — the library, most recently used first, plus the bounds
* ``POST   /api/templates``                 — create; the server mints the id
* ``PATCH  /api/templates/{id}``            — whole-record replace of the editable fields, fenced by
  ``expected_updated_at``: a stale edit is 409 carrying the current record, and nothing is written
* ``DELETE /api/templates/{id}?expected_updated_at=…`` — the same fence
* ``POST   /api/templates/{id}/used``       — bump the usage counters (never ``updated_at``)
* ``GET    /api/templates/suggestions``      — the last AI suggestion analysis (#1090 Phase 3)
* ``POST   /api/templates/suggest``          — run one analysis now (never in the background)
* ``POST   /api/templates/suggestions/{sid}/dismiss`` — hide one suggestion for good
* ``POST   /api/templates/write``            — "write me a template for …": one draft, not stored
* ``POST   /api/templates/{id}/send``       — render + deliver server-side (#1090 Phase 2): the
  only path for a template with a secret field; answers with the MASKED text only

The variables library (#1090, Phase 1) — values a ``source: "library"`` field takes by name:

* ``GET    /api/template-variables``          — every variable, with the templates that use it
* ``POST   /api/template-variables``          — create ``{name, value}``
* ``PATCH  /api/template-variables/{name}``   — replace the value, fenced like a template; the
  name is the identity and cannot change (no rename)
* ``DELETE /api/template-variables/{name}?expected_updated_at=…`` — refused with 409 +
  ``dependants`` while any template still references it

Deliberately NOT on ``/api/config`` (see ``templates.py``). Auth matches every other settings
surface: the reads need a session, the writes need a session AND the CSRF guard (which also
carries the Origin/Referer check). Every rule on a body runs server-side in ``templates.validate``;
the editor's own checks are a courtesy, not the gate.

**Every response is ``no-store``, success and error alike** — a template body is verbatim
instructions, and a 409's ``current`` record carries one too. Applied at the outermost boundary
(a middleware, the ``routes/files.py`` shape) so the 401 that ``Depends(logged_in)`` raises before
any handler runs, and an exception that escapes a handler, are covered as well.
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from .. import (
    error_text,
    review,
    secretfence,
    session_input,
    template_secrets,
    template_send,
    template_suggest,
    view_text,
)
from .. import template_vars as vstore
from .. import templates as store
from ..api_errors import from_said
from ..error_text import said, said_around
from ..federation import library_gate, library_ids
from .upload import NO_STORE

#: What a PATCH body may carry beyond the editable fields. Unknown keys are refused rather than
#: ignored, so a server-owned field sent as input fails loudly.
_PATCH_EXTRA = frozenset({"expected_updated_at"})


async def _json_object(request: Request) -> dict:
    try:
        payload = await request.json()
    except Exception:
        raise _err(422, "invalid JSON body") from None
    if not isinstance(payload, dict):
        raise _err(422, "body must be an object")
    return payload


def _expected(value: object) -> float:
    if value is None:
        raise _err(422, "expected_updated_at is required")
    try:
        return store.parse_fence(value)
    except store.TemplateError as e:
        raise _err(422, error_text.of(e)) from None


def _conflict(exc: store.TemplateConflict, what: str = "template") -> JSONResponse:
    return JSONResponse(
        {"detail": f"{what} changed since you loaded it", "current": exc.current},
        status_code=409,
        headers=NO_STORE,
    )


def _json(payload: object, status_code: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status_code, headers=NO_STORE)


def _settled_read(read, mirrored):
    """``(read(), generation)``. When what it read holds a peer's shared template or variable
    (#2128 P4b) it is read again under the mirror gate, so the picker never renders a shared
    update half applied (or one interrupted and not yet recovered), and labelled with the
    mirrors' generation read under the same gate; else the generation is ``None``. The picker
    reads templates and variables in two requests: it uses them together only when both
    generations match (or either holds no mirror). Blocking."""
    out = read()
    if not mirrored(out):
        return out, None
    with template_send.mirrors_settled(True, _err):
        return read(), library_gate.generation()


def _mirrored_templates(rows: list[dict]) -> bool:
    return any(template_send.names_mirrors(t["id"], t) for t in rows)


def _mirrored_variables(rows: list[dict]) -> bool:
    return any(library_ids.is_mirror_shape(v["name"], "variable") for v in rows)


def _err(status_code: int, detail: str) -> HTTPException:
    # A domain sentence in the reader's language when it is one (#2614 L2 F), else as it is.
    return from_said(status_code, detail, headers=NO_STORE)


# Every store call below runs OFF the event loop (Hermes on #1105): a mutation waits on the write
# seam's cross-process fence (`session_input.mutation_fence`, up to its budget), and on the loop
# that wait would stall every terminal WebSocket and unrelated request behind it (#678).


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.middleware("http")
    async def _templates_are_never_cached(request: Request, call_next):
        path = request.url.path
        if not any(
            path == root or path.startswith(root + "/")
            for root in ("/api/templates", "/api/template-variables")
        ):
            return await call_next(request)
        try:
            response = await call_next(request)
        except session_input.AuthorityFenceBusy:
            # An edit waits on the write seam's fence while a send is at byte one; a fence busy
            # past its budget is a retryable refusal, never an unordered write (#1090).
            return JSONResponse(
                {"detail": "busy sending into a session — nothing was saved; try again"},
                status_code=503,
                headers=NO_STORE,
            )
        except secretfence.SecretWriteBusy:
            # A memory import holds the secret-inventory fence (#1501): refused, nothing written.
            return JSONResponse(
                {"detail": secretfence.SECRET_WRITE_BUSY}, status_code=503, headers=NO_STORE
            )
        except Exception:
            return JSONResponse(
                {"detail": "the template store failed"}, status_code=500, headers=NO_STORE
            )
        response.headers.update(NO_STORE)
        return response

    @app.get("/api/templates")
    async def list_templates(_user: str = Depends(logged_in)) -> JSONResponse:
        rows, generation = await asyncio.to_thread(
            _settled_read, store.list_templates, _mirrored_templates
        )
        return _json({"templates": rows, "limits": store.LIMITS, "library_generation": generation})

    @app.post("/api/templates", status_code=201)
    async def create_template(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        payload = await _json_object(request)
        try:
            rec = await asyncio.to_thread(store.create_template, payload)
        except store.TemplateInventoryIncomplete as e:
            raise _err(503, error_text.of(e)) from None
        except store.TemplateError as e:
            raise _err(422, error_text.of(e)) from None
        except store.TemplateStoreUnsupported as e:
            raise _err(409, error_text.of(e)) from None
        return _json(rec, 201)

    @app.patch("/api/templates/{tid}")
    async def update_template(
        tid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        payload = await _json_object(request)
        expected = _expected(payload.get("expected_updated_at"))
        fields = {k: v for k, v in payload.items() if k not in _PATCH_EXTRA}
        try:
            rec = await asyncio.to_thread(store.update_template, tid, fields, expected)
        except store.TemplateInventoryIncomplete as e:
            raise _err(503, error_text.of(e)) from None
        except store.TemplateMirrored as e:
            raise _err(409, error_text.of(e)) from None
        except store.TemplateError as e:
            raise _err(422, error_text.of(e)) from None
        except store.TemplateStoreUnsupported as e:
            raise _err(409, error_text.of(e)) from None
        except store.TemplateNotFound:
            raise _err(404, "unknown template") from None
        except store.TemplateConflict as e:
            return _conflict(e)
        return _json(rec)

    @app.delete("/api/templates/{tid}")
    async def delete_template(
        tid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> Response:
        expected = _expected(request.query_params.get("expected_updated_at"))
        try:
            await asyncio.to_thread(store.delete_template, tid, expected)
        except store.TemplateMirrored as e:
            raise _err(409, error_text.of(e)) from None
        except store.TemplateStoreUnsupported as e:
            raise _err(409, error_text.of(e)) from None
        except store.TemplateNotFound:
            raise _err(404, "unknown template") from None
        except store.TemplateConflict as e:
            return _conflict(e)
        return Response(status_code=204, headers=NO_STORE)

    # ---- AI suggestions (#1090, Phase 3) ------------------------------------------------------

    @app.get("/api/templates/suggestions")
    async def template_suggestions(_user: str = Depends(logged_in)) -> JSONResponse:
        """The last analysis minus dismissals (``null`` if never analysed), and whether the AI
        endpoint is configured — so the tab can say "set one up" before anyone presses Analyse."""
        result = await asyncio.to_thread(template_suggest.current)
        configured = True
        try:
            review._require_config()
        except review.NotConfiguredError:
            configured = False
        return _json({"result": result, "configured": configured})

    @app.post("/api/templates/suggest")
    async def suggest_templates(
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Run one analysis NOW (never in the background). A failure keeps the previous result."""
        try:
            return _json(await template_suggest.analyse())
        except template_suggest.AlreadyRunning:
            raise _err(409, "An analysis is already running") from None
        except review.NotConfiguredError:
            raise _err(409, "No AI endpoint is set up — add one in Settings → AI") from None
        except template_secrets.RedactionUnavailable as e:
            raise _err(
                503,
                said_around(
                    f"{e} — nothing was sent to the AI endpoint",
                    "errorsLibrary.suggest.redactionUnavailable",
                    "reason",
                    e,
                ),
            ) from None
        except template_suggest.StoreUnreadable as e:
            raise _err(
                503,
                said_around(
                    f"{e} — it was left as it is", "errorsLibrary.suggest.storeLeft", "reason", e
                ),
            ) from None
        except review.ReviewError as e:
            raise _err(
                502,
                said_around(
                    f"Analysis failed — {e}", "errorsLibrary.suggest.analysisFailed", "reason", e
                ),
            ) from None

    @app.post("/api/templates/write")
    async def write_template(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """ "Write me a template for …": one draft, returned and never stored."""
        try:
            body = await request.json()
        except ValueError:
            raise _err(422, "invalid JSON") from None
        text = body.get("request") if isinstance(body, dict) else None
        try:
            return _json({"template": await template_suggest.write(text)})
        except template_suggest.RequestRefused as e:
            raise _err(422, error_text.of(e)) from None
        except template_suggest.AlreadyRunning:
            raise _err(409, "A template is already being written") from None
        except review.NotConfiguredError:
            raise _err(409, "No AI endpoint is set up — add one in Settings → AI") from None
        except template_secrets.RedactionUnavailable as e:
            raise _err(
                503,
                said_around(
                    f"{e} — nothing was sent to the AI endpoint",
                    "errorsLibrary.suggest.redactionUnavailable",
                    "reason",
                    e,
                ),
            ) from None
        except template_suggest.DraftInvalid as e:
            raise _err(
                502,
                said_around(
                    f"The AI's draft was not a template this app can save ({e}) — try rephrasing",
                    "errorsLibrary.suggest.draftInvalid",
                    "reason",
                    e,
                ),
            ) from None
        except review.ReviewError as e:
            raise _err(
                502,
                said_around(
                    f"Writing failed — {e}", "errorsLibrary.suggest.writingFailed", "reason", e
                ),
            ) from None

    @app.post("/api/templates/suggestions/{sid}/dismiss")
    async def dismiss_suggestion(
        sid: str,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> Response:
        try:
            await asyncio.to_thread(template_suggest.dismiss, sid)
        except ValueError:
            raise _err(404, "unknown suggestion") from None
        except template_suggest.StoreUnreadable as e:
            raise _err(
                503,
                said_around(
                    f"{e} — it was left as it is", "errorsLibrary.suggest.storeLeft", "reason", e
                ),
            ) from None
        return Response(status_code=204, headers=NO_STORE)

    @app.post("/api/templates/{tid}/send")
    async def send_template(
        tid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Render and deliver a template SERVER-SIDE (#1090 Phase 2) — the path for any template
        with a secret field. The response carries only the masked text."""
        payload = await _json_object(request)
        try:
            out = await asyncio.to_thread(template_send.send, tid, payload)
        except template_send.SendRefused as e:
            raise _err(e.status, e.detail) from None
        except store.TemplateError as e:
            raise _err(422, error_text.of(e)) from None
        except store.TemplateStoreUnsupported as e:
            raise _err(409, error_text.of(e)) from None
        except store.TemplateNotFound:
            raise _err(404, "unknown template") from None
        return _json(out)

    @app.post("/api/templates/{tid}/used")
    async def mark_used(
        tid: str,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            rec = await asyncio.to_thread(store.mark_used, tid)
        except store.TemplateStoreUnsupported as e:
            raise _err(409, error_text.of(e)) from None
        except store.TemplateNotFound:
            raise _err(404, "unknown template") from None
        return _json(rec)

    # ---- the variables library (#1090) ---------------------------------------------------

    @app.get("/api/template-variables")
    async def list_variables(_user: str = Depends(logged_in)) -> JSONResponse:
        # Off the event loop: it reads and validates both stores (the whole template library,
        # bodies included), and a stall here would stall every terminal WebSocket (#678).
        variables, generation = await asyncio.to_thread(
            _settled_read, vstore.list_variables, _mirrored_variables
        )
        return _json(
            {"variables": variables, "limits": vstore.LIMITS, "library_generation": generation}
        )

    @app.post("/api/template-variables", status_code=201)
    async def create_variable(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        payload = await _json_object(request)
        try:
            rec = await asyncio.to_thread(vstore.create_variable, payload)
        except vstore.VariableInUse as e:
            raise _err(
                409,
                said_around(
                    f"{e} — repair the existing references before creating this name",
                    "errorsLibrary.variables.inUseRepair",
                    "reason",
                    e,
                ),
            ) from None
        except vstore.VariableRefsUnknown as e:
            raise _err(
                503,
                said_around(
                    f"{e} — nothing was written",
                    "errorsLibrary.variables.refsUnknownNotWritten",
                    "reason",
                    e,
                ),
            ) from None
        except vstore.VariableError as e:
            raise _err(422, error_text.of(e)) from None
        except vstore.VariableStoreUnsupported as e:
            raise _err(409, error_text.of(e)) from None
        except template_secrets.SecretKeyUnavailable as e:
            raise _err(
                409,
                said_around(
                    f"{e} — nothing was written",
                    "errorsLibrary.variables.keyNotWritten",
                    "reason",
                    e,
                ),
            ) from None
        except template_secrets.RedactionUnavailable:
            # A label check could not read the secret inventory (#1786): retryable, not a crash.
            raise _err(503, "the secret inventory could not be read; nothing was written") from None
        return _json(rec, 201)

    @app.patch("/api/template-variables/{name}")
    async def update_variable(
        name: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        payload = await _json_object(request)
        expected = _expected(payload.get("expected_updated_at"))
        fields = {k: v for k, v in payload.items() if k not in _PATCH_EXTRA}
        try:
            rec = await asyncio.to_thread(vstore.update_variable, name, fields, expected)
        except vstore.VariableMirrored as e:
            raise _err(409, error_text.of(e)) from None
        except vstore.VariableError as e:
            raise _err(422, error_text.of(e)) from None
        except vstore.VariableStoreUnsupported as e:
            raise _err(409, error_text.of(e)) from None
        except template_secrets.SecretKeyUnavailable as e:
            raise _err(
                409,
                said_around(
                    f"{e} — nothing was written",
                    "errorsLibrary.variables.keyNotWritten",
                    "reason",
                    e,
                ),
            ) from None
        except template_secrets.RedactionUnavailable:
            # A label check could not read the secret inventory (#1786): retryable, not a crash.
            raise _err(503, "the secret inventory could not be read; nothing was written") from None
        except vstore.VariableNotFound:
            raise _err(404, "unknown variable") from None
        except vstore.VariableConflict as e:
            return _conflict(e, "variable")
        return _json(rec)

    @app.delete("/api/template-variables/{name}")
    async def delete_variable(
        name: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> Response:
        expected = _expected(request.query_params.get("expected_updated_at"))
        try:
            await asyncio.to_thread(vstore.delete_variable, name, expected)
        except vstore.VariableMirrored as e:
            raise _err(409, error_text.of(e)) from None
        except vstore.VariableError as e:
            raise _err(422, error_text.of(e)) from None
        except vstore.VariableStoreUnsupported as e:
            raise _err(409, error_text.of(e)) from None
        except template_secrets.SecretKeyUnavailable as e:
            raise _err(
                409,
                said_around(
                    f"{e} — nothing was written",
                    "errorsLibrary.variables.keyNotWritten",
                    "reason",
                    e,
                ),
            ) from None
        except template_secrets.RedactionUnavailable:
            # A label check could not read the secret inventory (#1786): retryable, not a crash.
            raise _err(503, "the secret inventory could not be read; nothing was written") from None
        except vstore.VariableNotFound:
            raise _err(404, "unknown variable") from None
        except vstore.VariableConflict as e:
            return _conflict(e, "variable")
        except vstore.VariableRefsUnknown as e:
            raise _err(
                409,
                said_around(
                    f"{e} — nothing was deleted, because a template might still use it",
                    "errorsLibrary.variables.refsUnknownNotDeleted",
                    "reason",
                    e,
                ),
            ) from None
        except vstore.VariableInUse as e:
            t, p = len(e.dependants or []), len(e.projects or [])
            if t and p:
                detail = said(
                    f"{e.name} is still used by {t} {'template' if t == 1 else 'templates'} "
                    f"and {p} {'project' if p == 1 else 'projects'}",
                    "errorsLibrary.variables.stillUsedBoth",
                    name=e.name,
                    templates=t,
                    projects=p,
                )
            elif t:
                detail = said(
                    f"{e.name} is still used by {t} {'template' if t == 1 else 'templates'}",
                    "errorsLibrary.variables.stillUsedTemplates",
                    name=e.name,
                    templates=t,
                )
            elif p:
                detail = said(
                    f"{e.name} is still used by {p} {'project' if p == 1 else 'projects'}",
                    "errorsLibrary.variables.stillUsedProjects",
                    name=e.name,
                    projects=p,
                )
            else:
                detail = f"{e.name} is still used by "
            return _json(
                {
                    "detail": view_text.localize(detail),
                    "dependants": e.dependants,
                    # Projects whose binding records a ref to this global variable (#1191).
                    "projects": e.projects,
                },
                409,
            )
        return Response(status_code=204, headers=NO_STORE)
