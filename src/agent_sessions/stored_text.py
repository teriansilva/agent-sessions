"""A stored sentence's message beside its English (#2614 L2 T2): the ``*_msg`` columns.

`automations.db` keeps an automation's and its runs' sentences (why it is paused, why a run was
refused, what a step did) as English, and since v10 the message each was built from beside it
(``<column>_msg``). The English column stays the record: it is written exactly as before and is
what every reader that does not know the message reads (HQ's model, exports, a run record, a
digest). The message only lets the SPA read the sentence in the operator's language:

* :func:`pack` is asked at the WRITE, with the exact text the column gets. It returns the message
  as JSON only when ``said`` is a message of ours (`view_text.msg`, `view_text.joined`) whose
  English IS that text; anything else (plain text, a slice, a sentence another module wrote, a
  capped one) stores no message. Its values are the ones already in the English: data, never
  parsed as words.
* :func:`shown` is asked at the READ, with the column's English and its stored message. It gives
  the message back (a `notify_text.Msg`, which as a string IS its English, so nothing changes for
  an in-process reader) only when that message renders back to exactly the English beside it.
  Otherwise, the English. A row an older build rewrote after a rollback (new English, the message
  left stale), a message this build can't read, a brand renamed since: all read their English.

The route that sends the row to the SPA renders it (`view_text.localize`, English for an
in-process call).
"""

from __future__ import annotations

import json

from . import view_text
from .notify_text import Msg

#: A stored message's JSON, at most. A longer one is not a message of ours.
PACKED_MAX = 4000


def _encode(x: object) -> object:
    if isinstance(x, view_text.Joined):
        return {"joined": [_encode(p) for p in x.parts], "sep": x.sep}
    if isinstance(x, Msg):
        return {"id": x.id, "values": {k: _encode(v) for k, v in x.values.items()}}
    if isinstance(x, bool) or not isinstance(x, str | int | float):
        raise ValueError("not a stored value")
    return str.__str__(x) if isinstance(x, str) else x


def _decode(x: object, depth: int = 0) -> object:
    if isinstance(x, dict) and set(x) == {"joined", "sep"}:
        parts, sep = x["joined"], x["sep"]
        if depth > 1 or not isinstance(parts, list) or not isinstance(sep, str):
            raise ValueError("bad joined")
        # A list is not a level: its parts sit where the list does (weekdays in a schedule).
        return view_text.joined([_decode(p, depth) for p in parts], sep)
    if isinstance(x, dict) and set(x) == {"id", "values"}:
        if depth > 1 or not isinstance(x["id"], str) or not isinstance(x["values"], dict):
            raise ValueError("bad message")
        return view_text.msg(x["id"], **{k: _decode(v, depth + 1) for k, v in x["values"].items()})
    if isinstance(x, bool) or not isinstance(x, str | int | float):
        raise ValueError("not a stored value")
    return x


def pack(said: object, written: str) -> str | None:
    """The message to store beside ``written`` (the exact text its column gets), or ``None``."""
    if not isinstance(said, Msg | view_text.Joined) or not isinstance(written, str):
        return None
    if str.__str__(said) != written:
        return None
    try:
        out = json.dumps(_encode(said), ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        _decode(json.loads(out))  # what is stored must read back
    except (ValueError, TypeError):
        return None
    return out if len(out) <= PACKED_MAX else None


def shown(english: str, packed: object) -> str:
    """``english`` as a reader gets it: its stored message when that renders back to exactly
    this English, else the English itself."""
    if not isinstance(packed, str) or not packed or len(packed) > PACKED_MAX:
        return english
    try:
        said = _decode(json.loads(packed))
    except Exception:  # noqa: BLE001 — an unreadable message reads its English
        return english
    if not isinstance(said, Msg | view_text.Joined) or str.__str__(said) != english:
        return english
    return said
