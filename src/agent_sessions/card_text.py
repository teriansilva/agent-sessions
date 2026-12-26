"""An HQ card's sentences in the operator's language (#2614 L2, step C).

A card's summary (``op.describe``), its outcome (``op.outcome`` / ``op.failure``) and its reason
(``op.stale``, an interrupted run) are server sentences with values in them. A builder that
writes one returns ``msg("cards.<area>.<key>", **values)`` instead of an English string. As a
string it IS its English, so everything that reads a card's ``text`` / ``outcome`` / ``reason``
today (HQ's model, the voice read-back, a messenger reply, the acts log, a test) reads exactly
the words it read before: the model's words stay English (#2662 decision 1).

Beside the English, the conversation record keeps ``text_msg`` and the card's sidecar entry
keeps ``outcome_msg`` / ``reason_msg``: the message id and its values. Both stores admit one
only when its English, rendered again, is exactly the stored text and the credential guard
leaves every value as it was; anything else is dropped and the card shows its stored English.
The SPA's routes render it at read (:func:`localize`) in the operator's language and never send
the ``*_msg`` keys. Old cards, and cards whose words are data (a brief, a message, a command),
carry none and read as they were written.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from typing import Any

from . import i18n
from .notify_text import Msg

#: The namespaces card sentences live in (`web/src/locales/<lang>/<namespace>.json`, server
#: namespaces: the browser build never ships them). Split so each stays within the server
#: catalogs' per-namespace cap: ``cards`` for the operation cards, ``cardsSteps`` for a step
#: list's outcomes and the command card; a card's module uses only one of them.
NAMESPACES = ("cards", "cardsSteps")
_ID_RE = re.compile(r"(?:cards|cardsSteps)\.[A-Za-z][A-Za-z0-9]{0,40}\.[A-Za-z][A-Za-z0-9]{0,60}")
_VALUE_RE = re.compile(r"[a-z][A-Za-z0-9]{0,30}")
VALUES_MAX = 8
#: A value is a title, a name, a count or a route's own short reason; the card itself is capped
#: at the store's summary cap, so no value needs more.
VALUE_MAX = 600
#: The stored text field → the key its message is kept under, on the record and the sidecar.
MSG_KEYS = {"text": "text_msg", "outcome": "outcome_msg", "reason": "reason_msg"}
#: A card view's field → its message key (`ask_operations.view`: ``summary`` is the outcome;
#: a step list's step, `ask_steps.public`, keeps its ``outcome``).
VIEW_KEYS = {
    "text": "text_msg",
    "summary": "summary_msg",
    "reason": "reason_msg",
    "outcome": "outcome_msg",
}


def msg(msg_id: str, **values: Any) -> str:
    """The card sentence ``msg_id`` with ``values``: a :class:`Msg`, or its English as plain text
    when a value is longer than :data:`VALUE_MAX` (a route's long reason). Raises ``ValueError``
    on an id outside the namespace or a value that is not a string or a number: a builder's bug,
    found by its tests, never at a reader."""
    if not _ID_RE.fullmatch(msg_id):
        raise ValueError(f"not a card message id: {msg_id!r}")
    if len(values) > VALUES_MAX:
        raise ValueError("too many values")
    out: dict[str, str | int | float] = {}
    for k, v in values.items():
        if not _VALUE_RE.fullmatch(k):
            raise ValueError(f"bad value name: {k!r}")
        if isinstance(v, bool) or not isinstance(v, str | int | float):
            raise ValueError(f"value {k!r} must be text or a number")
        out[k] = v
    said = Msg(msg_id, out)
    if any(isinstance(v, str) and len(v) > VALUE_MAX for v in out.values()):
        return str.__str__(said)  # its English, as plain text: a value that long is not stored
    return said


def stored(said: object) -> dict | None:
    """The message a card sentence carries, as it is stored, or ``None`` for plain text."""
    if isinstance(said, Msg) and _ID_RE.fullmatch(said.id):
        return said.stored()
    return None


def cap(said: str, limit: int) -> str:
    """``said`` cut to ``limit``: a message that fits stays a message, a cut one is plain text
    (its words were changed, so its id no longer stands for them)."""
    return said if len(said) <= limit else str.__str__(said)[:limit]


def with_msgs(changes: dict) -> dict:
    """``changes`` to a sidecar entry with each written ``outcome`` / ``reason`` carrying its
    message, or clearing the old one: a stored message never outlives the words it stood for."""
    out = dict(changes)
    for field_name in ("outcome", "reason"):
        if field_name in changes:
            out[MSG_KEYS[field_name]] = stored(changes[field_name])
    return out


def _valid(entry: object) -> Msg | None:
    if not isinstance(entry, dict) or set(entry) != {"id", "values"}:
        return None
    mid, values = entry["id"], entry["values"]
    if not isinstance(mid, str) or not _ID_RE.fullmatch(mid) or not isinstance(values, dict):
        return None
    if len(values) > VALUES_MAX:
        return None
    for k, v in values.items():
        if not isinstance(k, str) or not _VALUE_RE.fullmatch(k):
            return None
        if isinstance(v, bool) or not isinstance(v, str | int | float):
            return None
        if isinstance(v, str) and len(v) > VALUE_MAX:
            return None
    if not i18n.known(mid):
        return None
    return Msg(mid, values)


def admit(entry: object, english: str, guard: Callable[[str], str]) -> dict | None:
    """The message to store beside ``english``, or ``None``: only a well-formed message the
    running catalogs know, whose values the credential guard leaves unchanged and whose English
    is exactly ``english`` (what the model and every other reader see). Never raises."""
    m = _valid(entry)
    if m is None:
        return None
    try:
        for v in m.values.values():
            if isinstance(v, str) and guard(v) != v:
                return None
        if i18n.t(i18n.SOURCE, m.id, m.values) != english:
            return None
    except Exception:  # noqa: BLE001 — a message that can't be checked is not stored
        return None
    return m.stored()


def render(entry: object, english: str, lang: str) -> str:
    """``entry`` in ``lang``, else ``english`` (an unknown id, a malformed entry, a render that
    fails, or English itself)."""
    if lang == i18n.SOURCE:
        return english
    m = _valid(entry)
    if m is None:
        return english
    try:
        return i18n.t(lang, m.id, m.values)
    except Exception:  # noqa: BLE001 — a card always shows its stored words rather than nothing
        return english


def localize(payload: object, lang: str) -> object:
    """A copy of ``payload`` (a route's JSON body) with every card view's ``text`` / ``summary``
    / ``reason`` in ``lang`` and no ``*_msg`` key anywhere: what the SPA receives."""
    if isinstance(payload, list):
        return [localize(v, lang) for v in payload]
    if not isinstance(payload, Mapping):
        return payload
    msgs = set(VIEW_KEYS.values())
    out = {k: localize(v, lang) for k, v in payload.items() if k not in msgs}
    for field_name, key in VIEW_KEYS.items():
        if key in payload and isinstance(payload.get(field_name), str):
            out[field_name] = render(payload[key], payload[field_name], lang)
    return out
