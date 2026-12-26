"""A notification's words in the reader's language (#2614 L2, step D).

A producer that writes fixed words passes ``title=msg("notifications.<area>.<key>", **values)``
(and the same for ``reason``) to `notifications.add` instead of an English string. The row still
stores the English, rendered once at write, so everything that reads a row's ``title`` /
``reason`` (the dedupe keys, HQ's dispatch snapshot, the HQ model's tools) reads exactly what it
read before. Beside it the row keeps ``text``: the message id and its values. The bell renders
that in the operator's language when it is read, and a push renders it in the operator's
effective language when it is sent. Old rows, and rows whose words are data (a session's title,
a model's rationale), carry no ``text`` and are shown as they were written.

The values are data, not words: a session's, mission's or workflow's name, a count, an id. They
are stored as text, each capped, and never translated. A message id the running catalogs no
longer know falls back to the stored English, never to the bare id.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from . import i18n

#: The namespace every notification message lives in (`web/src/locales/<lang>/notifications.json`,
#: a server namespace: the browser build never ships it).
NAMESPACE = "notifications"
_ID_RE = re.compile(r"notifications\.[A-Za-z][A-Za-z0-9]{0,40}\.[A-Za-z][A-Za-z0-9]{0,60}")
_VALUE_RE = re.compile(r"[a-z][A-Za-z0-9]{0,30}")
#: The most values one message stores, and the longest one: the row's own text is capped at
#: `notifications.BODY_MAX`, so a value can never need more.
VALUES_MAX = 8
VALUE_MAX = 240
#: The row fields a message may stand for.
FIELDS = ("title", "reason")


class Msg(str):
    """One message: its catalog id and its values (data, never words). As a string it IS its
    English, so every reader of a producer's title or reason (a test's fake, a log line, a dedupe
    key, ``json.dumps``) sees exactly the words it saw before. Only `notifications.add` looks
    past that, at ``id`` and ``values``.

    Slicing, concatenating or formatting one gives a plain ``str``, and the message is gone: pass
    it to ``add`` whole (``add`` caps the text itself). `tests/test_notify_text.py` pins that no
    producer does otherwise."""

    __slots__ = ("_id", "_values")

    def __new__(cls, msg_id: str, values: Mapping[str, str | int | float] | None = None) -> Msg:
        vals = dict(values or {})
        self = super().__new__(cls, i18n.t(i18n.SOURCE, msg_id, vals))
        self._id, self._values = msg_id, vals
        return self

    @property
    def id(self) -> str:
        return self._id

    @property
    def values(self) -> dict[str, str | int | float]:
        return dict(self._values)

    def english(self) -> str:
        """The text stored on the row: what every reader of ``title`` / ``reason`` sees."""
        return str.__str__(self)

    def stored(self) -> dict:
        return {"id": self._id, "values": dict(self._values)}

    def __reduce__(self):  # pickles and copies keep the message, not just the words
        return (Msg, (self._id, dict(self._values)))


def msg(msg_id: str, **values: Any) -> Msg:
    """The message ``msg_id`` with ``values``. Raises ``ValueError`` on an id outside the
    namespace or a value that is not a short string or a number: a producer's bug, found by its
    tests, never at a reader."""
    if not _ID_RE.fullmatch(msg_id):
        raise ValueError(f"not a notification message id: {msg_id!r}")
    if len(values) > VALUES_MAX:
        raise ValueError("too many values")
    out: dict[str, str | int | float] = {}
    for k, v in values.items():
        if not _VALUE_RE.fullmatch(k):
            raise ValueError(f"bad value name: {k!r}")
        if isinstance(v, bool) or not isinstance(v, str | int | float):
            raise ValueError(f"value {k!r} must be text or a number")
        out[k] = v[:VALUE_MAX] if isinstance(v, str) else v
    return Msg(msg_id, out)


def _valid(entry: object) -> Msg | None:
    """A stored ``text`` entry, or ``None`` for anything that is not one exactly."""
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


def render(row: dict, field_name: str, lang: str, cap: int) -> str:
    """``row``'s ``field_name`` in ``lang``: its message rendered and capped, else the stored
    text."""
    stored = str(row.get(field_name) or "")
    text = row.get("text")
    m = _valid(text.get(field_name)) if isinstance(text, dict) else None
    if m is None or lang == i18n.SOURCE:
        return stored
    try:
        return i18n.t(lang, m.id, dict(m.values))[:cap]
    except Exception:  # noqa: BLE001 — a row always shows its stored words rather than nothing
        return stored


def localized(row: dict, lang: str, *, title_max: int, reason_max: int) -> dict:
    """A copy of ``row`` with its title and reason in ``lang``, and without ``text``."""
    if not isinstance(row, dict):
        return row
    out = {k: v for k, v in row.items() if k != "text"}
    if "text" in row:
        out["title"] = render(row, "title", lang, title_max)
        out["reason"] = render(row, "reason", lang, reason_max)
    return out
