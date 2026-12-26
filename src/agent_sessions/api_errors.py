"""API error details in the reader's language (#2614 L2, step E).

A route raises :func:`api_error` with a catalog id (``errors<Area>.<key>``) and the values the
message names, instead of an English literal. The text is chosen when the response is written,
from the request: an operator route speaks the operator's effective language
(:func:`i18n.effective_language`), a public route (a share, a reply link, a hosted artifact)
speaks the VISITOR's browser language and never the operator's (:func:`i18n.visitor_language`).

A call BattleLab makes into its own routes (``asgi_call``: HQ's cards and drives, the mission
relay) is answered in English whatever the operator reads: its detail is read by the HQ model or
kept in a record, and text written for the model or stored stays English (#2614 L2 decisions).

The response keeps the shape every client already reads, ``{"detail": "<text>"}``, so no SPA
error path changes; a ``code`` rides beside it when the route names one. The English in the
catalog is the literal the route held before, so an English reader sees no change. Messages live
in the server's catalogs (`web/src/lib/i18n/serverNamespaces.json`), which the browser build never
ships; their budget is the server's own.

``tests/test_api_errors.py`` holds the literal ratchet: the English ``HTTPException`` /
``JSONResponse`` details left in route modules may only go down.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from . import asgi_call, i18n

#: Paths a visitor reaches without the operator's sign-in: their errors speak the visitor's
#: browser language. Prefixes, matched on the request path.
PUBLIC_PREFIXES = ("/api/public/", "/p/", "/r/", "/artifacts/")


class ApiError(HTTPException):
    """An HTTP error whose detail is a catalog message, rendered for the request that gets it."""

    def __init__(
        self,
        status_code: int,
        msg_id: str,
        values: Mapping[str, Any] | None = None,
        *,
        code: str | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        self.msg_id = msg_id
        self.values = dict(values or {})
        self.code = code
        # `detail` is the English, for anything that reads the exception itself (a log line, a
        # test, a caller that re-raises); the response is rendered by `_handle`.
        super().__init__(
            status_code=status_code,
            detail=i18n.t(i18n.SOURCE, msg_id, self.values),
            headers=dict(headers) if headers else None,
        )


def api_error(
    status_code: int,
    msg_id: str,
    *,
    code: str | None = None,
    headers: Mapping[str, str] | None = None,
    **values: Any,
) -> ApiError:
    """The error to ``raise`` (or return, where a route builds one): ``msg_id`` is
    ``errors<Area>.<key>``, ``values`` the message's placeholders."""
    return ApiError(status_code, msg_id, values, code=code, headers=headers)


def request_language(request: Request) -> str:
    """The language an error for ``request`` is written in: English for an in-process call, the
    visitor's browser on a public path, the operator's effective language everywhere else."""
    if asgi_call.in_process(request.scope):
        return i18n.SOURCE
    if request.url.path.startswith(PUBLIC_PREFIXES):
        return i18n.visitor_language(request.headers.get("accept-language"))
    return i18n.effective_language()


async def _handle(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, ApiError)
    try:
        lang = request_language(request)
    except Exception:  # noqa: BLE001 — an unreadable pref never turns an error into a 500
        lang = i18n.SOURCE
    body: dict[str, Any] = {"detail": i18n.t(lang, exc.msg_id, exc.values)}
    if exc.code is not None:
        body["code"] = exc.code
    return JSONResponse(body, status_code=exc.status_code, headers=exc.headers)


def register(app: FastAPI) -> None:
    """Render :class:`ApiError` for every route of ``app``."""
    app.add_exception_handler(ApiError, _handle)
