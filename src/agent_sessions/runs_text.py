"""The sentences an automation's runs store, as messages (#2614 L2 T2).

A run's reason, its steps' details, why an automation is paused or needs re-approval, its check
note and its webhook's last note are written as English, and since schema v10 with the message
each was built from beside it (`stored_text`). This module builds those messages so the English
can never change:

* :func:`said` is given the exact English a write has always had and the message it is. It
  returns the message only when that message's English IS that text, else the text itself. A
  value the message can't take (a ``None``, a message nesting another) reads its English too.
* :func:`said_with` is the same for a sentence that embeds another sentence (``"{reason}; …"``):
  only one of OURS goes in, as a message one level deep. Another module's words (an exception, a
  check's ``why``) leave the whole sentence as plain English.
* :func:`sentence` names a module constant's message without rendering anything at import. The
  constant stays the plain English its importers compare with; :func:`upgrade` gives a write of
  exactly that text its message (`automations_store._m`, `webhooks.note_delivery`).

``"skipped: {why}"`` / ``"not tried again: {why}"`` keep their clause apart (:func:`skipped`), so a
reader that strips the prefix keeps the clause's message (:func:`clause`).
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any

from . import view_text
from .notify_text import Msg

log = logging.getLogger(__name__)

#: Raise instead of falling back to the English when a message does not render to it (tests).
STRICT = False

_KNOWN: dict[str, Callable[[], Msg]] = {}


def _plain(x: object) -> str:
    return str.__str__(x) if isinstance(x, str) else str(x)


def _guarded(english: str, msg_id: str, values: dict[str, Any]) -> tuple[Msg, bool]:
    """The T2 guard: message ``msg_id`` built from ``values`` (`view_text.msg`'s checks: the id's
    namespace, at most 8 values, each text, a number or one level of message) and whether it
    renders to exactly ``english``. Raises ``ValueError`` / ``TypeError`` on a value it refuses."""
    m = view_text.msg(msg_id, **values)
    return m, str.__str__(m) == _plain(english)


def said(english: str, msg_id: str, **values: Any) -> str:
    """``english`` as message ``msg_id`` with ``values`` when it renders to exactly ``english``;
    otherwise ``english`` itself (plain text)."""
    try:
        m, same = _guarded(english, msg_id, values)
    except (ValueError, TypeError):
        if STRICT:
            raise
        return english
    if not same:
        if STRICT:
            raise AssertionError(f"{msg_id} renders {str.__str__(m)!r}, not {_plain(english)!r}")
        log.warning("runs_text: %s does not render its English; kept as plain text", msg_id)
        return english
    return m


def admit(english: str, msg_id: str, **values: Any) -> Msg | None:
    """:func:`said`'s guard, asked quietly: the message when it passes, else ``None``. For a
    reader that tries several ids against one text (`error_text.recognize`), where a miss is the
    normal answer, not a builder's bug."""
    try:
        m, same = _guarded(english, msg_id, values)
    except (ValueError, TypeError):
        return None
    return m if same else None


def ours(part: object) -> bool:
    """Whether ``part`` is a message of ours that may go into another one (it nests none)."""
    part = upgrade(part)
    return (
        isinstance(part, Msg)
        and view_text._ours(part)
        and not any(isinstance(v, Msg | view_text.Joined) for v in part.values.values())
    )


def said_with(english: str, msg_id: str, name: str, part: object, **values: Any) -> str:
    """:func:`said` for a sentence that embeds the sentence ``part`` as the value ``name``: a
    message only when ``part`` is one of ours (:func:`ours`), else ``english`` as plain text."""
    if not ours(part):
        return english
    return said(english, msg_id, **{name: upgrade(part)}, **values)


def sentence(msg_id: str | Callable[[], Msg], english: str) -> str:
    """Register the constant ``english`` as ``msg_id`` (or as what a factory builds) and return
    ``english`` unchanged."""
    make = msg_id if callable(msg_id) else (lambda mid=msg_id: view_text.msg(mid))
    _KNOWN[english] = make
    return english


def upgrade(text: object) -> object:
    """``text`` as its message when it is exactly a registered constant (:func:`sentence`), else
    ``text`` as it is."""
    if not isinstance(text, str) or isinstance(text, Msg | view_text.Joined):
        return text
    make = _KNOWN.get(str.__str__(text))
    if make is None:
        return text
    try:
        m = make()
    except (ValueError, TypeError):
        if STRICT:
            raise
        return text
    return m if str.__str__(m) == str.__str__(text) else text


def known() -> dict[str, Callable[[], Msg]]:
    """Every registered constant and its message (tests)."""
    return dict(_KNOWN)


# ---- "skipped: …" and its clause ----------------------------------------------------------------


def why(key: str) -> Msg:
    """A clause of ours (``runs.why.<key>``): what a skip or a settled recovery says."""
    return view_text.msg(f"runs.why.{key}")


def skipped(clause: Msg) -> Msg:
    """``"skipped: <clause>"``."""
    return view_text.msg("runs.skip.because", why=clause)


def not_again(clause: Msg) -> Msg:
    """``"not tried again: <clause>"``."""
    return view_text.msg("runs.skip.notAgain", why=clause)


def skip(english: str, key: str) -> str:
    """``english`` (``"skipped: <clause>"``): :func:`skipped` with ``runs.why.<key>``."""
    return said_with(english, "runs.skip.because", "why", why(key))


def again(english: str, key: str) -> str:
    """``english`` (``"not tried again: <clause>"``): :func:`not_again` with ``runs.why.<key>``."""
    return said_with(english, "runs.skip.notAgain", "why", why(key))


def clause(reason: object, prefix: str = "skipped: ") -> object:
    """``reason`` without ``prefix``: its clause's message when it is :func:`skipped` (or a
    constant registered as one), else the plain text with the prefix removed."""
    said_ = upgrade(reason)
    if isinstance(said_, Msg) and said_.id == "runs.skip.because":
        part = said_.values.get("why")
        if isinstance(part, Msg):
            return part
    return _plain(reason).removeprefix(prefix)
