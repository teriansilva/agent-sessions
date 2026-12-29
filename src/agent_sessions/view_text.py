"""Server sentences built for one response, in the reader's language (#2614 L2, step H).

An automation's consent lines (`automations.describe`, each action's ``lines``) and a
workflow's building blocks (`workflows.manifest.Definition.blocks`) are written fresh for every
request and never stored. A builder returns ``msg("consent.<area>.<key>", **values)`` instead of
an English string. As a string it IS its English, so every in-process reader (HQ's model, a card
it stages, a test, the scope digest's own checks) reads exactly the words it read before.

The routes that send them to the SPA render each message at the last moment
(:func:`localize`) in the language of the request (`api_errors.request_language`: English for
an in-process call). A value may itself be a message, one level deep (a weekday, a unit): it is
rendered in the same language first. Anything else (a name, a path, a count) is data, never
words of ours.
"""

from __future__ import annotations

import contextvars
import re
from collections.abc import Iterable, Mapping
from typing import Any

from . import i18n
from .notify_text import Msg

#: The server namespace these sentences live in (`web/src/locales/<lang>/consent.json`).
NAMESPACE = "consent"
#: Every namespace a message of this module may name: the per-request sentences (``consent``), the
#: sentences an automation's runs STORE beside their English (``runs``, #2614 L2 T2: see
#: `stored_text`), a domain exception's sentence (the ``errors<Area>`` namespaces, #2614 L2 F: see
#: `error_text`) and those a mission's thread, step runs, budget and observations store
#: (``missionsStored``, `missions.MSG_COLUMNS_V46`).
NAMESPACES = (
    NAMESPACE,
    "runs",
    "errorsSessions",
    "errorsSystem",
    "missionsStored",
    "errorsLibrary",
    "errorsMcp",
    "errorsAgents",
    "errorsAutomations",
    "errorsWorkflows",
    "errorsFiles",
    "errorsGitOutcome",
    "errorsFederation",
    "errorsShares",
    "errorsMissions",
    "errorsMissionsTeam",
    "errorsPlaybooks",
    "errorsPlaybookDeploy",
    "errorsPlaybookFormat",
    "errorsGallery",
    "errorsApiSessions",
    "errorsChat",
    "errorsMemory",
    "errorsConnectors",
    "errorsVoice",
    "errorsAiReview",
    "errorsHqSettings",
    "errorsHq",
    "errorsHqCards",
    "errorsConnectorAdapters",
)
_ID_RE = re.compile(
    r"(?:" + "|".join(NAMESPACES) + r")\.[A-Za-z][A-Za-z0-9]{0,40}\.[A-Za-z][A-Za-z0-9]{0,60}"
)
_VALUE_RE = re.compile(r"[a-z][A-Za-z0-9]{0,30}")
VALUES_MAX = 8

#: The language the current request's response is written in (set by :func:`register`'s
#: middleware for the paths that send these sentences; English everywhere else).
LANG: contextvars.ContextVar[str] = contextvars.ContextVar("view_text_lang", default=i18n.SOURCE)


def msg(msg_id: str, **values: Any) -> Msg:
    """The sentence ``msg_id`` with ``values``: a :class:`Msg` that is its English. Raises
    ``ValueError`` on an id outside the namespace or a value that is not text, a number or
    another message: a builder's bug, found by its tests."""
    if not _ID_RE.fullmatch(msg_id):
        raise ValueError(f"not a view message id: {msg_id!r}")
    if len(values) > VALUES_MAX:
        raise ValueError("too many values")
    for k, v in values.items():
        if not _VALUE_RE.fullmatch(k):
            raise ValueError(f"bad value name: {k!r}")
        if isinstance(v, bool) or not isinstance(v, str | int | float):
            raise ValueError(f"value {k!r} must be text, a number or a message")
        if isinstance(v, Msg) and any(isinstance(x, Msg | Joined) for x in v.values.values()):
            raise ValueError(f"value {k!r} nests a message more than one level deep")
    return Msg(msg_id, values)


def join(parts: Iterable[object], sep: str = ", ") -> str:
    """``parts`` joined as plain text: a list of names or values, never words of ours (for those,
    :func:`joined`)."""
    return sep.join(str.__str__(p) if isinstance(p, str) else str(p) for p in parts)


class Joined(str):
    """Words of ours in a list (weekdays, kinds), joined: as a string their English, joined; as a
    message's value, each part is rendered in the reader's language first (:func:`render`)."""

    __slots__ = ("parts", "sep")

    def __new__(cls, parts: Iterable[str], sep: str = ", ") -> Joined:
        items = list(parts)
        self = super().__new__(cls, sep.join(str.__str__(p) for p in items))
        self.parts, self.sep = items, sep
        return self


def joined(parts: Iterable[str], sep: str = ", ") -> Joined:
    """``parts`` (messages or plain text) as one value of a message, or as one line, rendered part
    by part."""
    return Joined(parts, sep)


def _ours(x: object) -> bool:
    return isinstance(x, Msg) and bool(_ID_RE.fullmatch(x.id))


def render(said: object, lang: str) -> object:
    """``said`` in ``lang`` when it is one of these messages, else ``said`` as it is. A render
    that fails reads its English rather than nothing."""
    if lang == i18n.SOURCE:
        return said
    if isinstance(said, Joined):
        return said.sep.join(str(render(p, lang)) for p in said.parts)
    if not _ours(said):
        return said
    assert isinstance(said, Msg)
    try:
        values = {k: render(v, lang) for k, v in said.values.items()}
        return i18n.t(lang, said.id, values)
    except Exception:  # noqa: BLE001 — a line always reads, in English if need be
        return str.__str__(said)


def localize(payload: object, lang: str | None = None) -> object:
    """A copy of ``payload`` (a route's JSON body) with every message in ``lang`` (default: the
    current request's)."""
    lang = LANG.get() if lang is None else lang
    if lang == i18n.SOURCE:
        return payload
    if isinstance(payload, Mapping):
        return {k: localize(v, lang) for k, v in payload.items()}
    if isinstance(payload, list | tuple):
        return [localize(v, lang) for v in payload]
    return render(payload, lang)


def register(app, prefixes: tuple[str, ...]) -> None:
    """Write responses under ``prefixes`` in the request's language (English for an in-process
    call, so what HQ reads and stages stays English)."""
    from .api_errors import request_language

    @app.middleware("http")
    async def _view_language(request, call_next):
        path = request.url.path
        if not any(path == p or path.startswith(p + "/") for p in prefixes):
            return await call_next(request)
        try:
            lang = request_language(request)
        except Exception:  # noqa: BLE001 — an unreadable pref reads English, never a 500
            lang = i18n.SOURCE
        token = LANG.set(lang)
        try:
            return await call_next(request)
        finally:
            LANG.reset(token)
