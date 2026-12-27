"""A domain exception's words in the reader's language (#2614 L2, step F).

A store or validator raises its exception with :func:`said` instead of an English string:
``raise ProjectError(said("unknown project", "errorsSessions.projects.unknown"), status=404)``.
As a string the message IS that English, so ``str(e)``, a log line, a test and every in-process
reader (HQ's model, a stored record) read exactly the words they read before. A message only
replaces English it renders to byte for byte (`runs_text.said`); anything else stays the plain
text it was.

The route that turns the exception into a response raises
``api_errors.from_exception(status, e)``: an :class:`api_errors.ApiError` rendered in the
request's language when the exception carries one of these messages (:func:`of`), else the plain
``HTTPException`` with the old English. What another program wrote (an OS error, a third-party
library, an engine's text) is a value of the message at most, never translated.

No package imports at module level: the domain modules that raise these (`prefs`, `projects`,
`ai_providers`) sit under `i18n`'s own imports.
"""

from __future__ import annotations

from typing import Any


def said(english: str, msg_id: str, **values: Any) -> str:
    """``english`` as message ``msg_id`` (``errorsSessions.*`` / ``errorsSystem.*``) when it
    renders to exactly that text, else ``english`` itself (`runs_text.said`)."""
    from . import runs_text

    return runs_text.said(english, msg_id, **values)


def said_with(english: str, msg_id: str, name: str, part: object, **values: Any) -> str:
    """:func:`said` for a sentence that embeds another (``part``, as the value ``name``): a
    message only when ``part`` is one of ours that nests nothing (`runs_text.said_with`)."""
    from . import runs_text

    return runs_text.said_with(english, msg_id, name, part, **values)


def of(exc: BaseException) -> str:
    """What ``exc`` says: the message it was raised with when that is one of ours and still its
    whole text, else ``str(exc)`` (plain English)."""
    from . import view_text

    text = str(exc)
    first = exc.args[0] if len(exc.args) == 1 else None
    if view_text._ours(first) and str.__str__(first) == text:
        return first
    return text


def reason(exc: BaseException) -> str:
    """``exc.reason`` (a `runtime_freeze.FreezeFailed`), kept as its message when it is one."""
    from . import view_text

    value = getattr(exc, "reason", None)
    if view_text._ours(value):
        return value
    return str(value)


def said_around(english: str, msg_id: str, name: str, exc: BaseException, **values: Any) -> str:
    """:func:`said` for a lead-in of ours around what ``exc`` says (``"Writing failed — {e}"``):
    its message nested when it is one of ours, else its text as a plain value (an endpoint's or
    another program's words, never translated)."""
    from . import runs_text

    part = of(exc)
    if runs_text.ours(part):
        return said_with(english, msg_id, name, part, **values)
    return said(english, msg_id, **{name: str(part)}, **values)
