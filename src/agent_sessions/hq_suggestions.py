"""HQ's own suggestions on its home page (#2850 P3): ideas for the Commander, at most three.

HQ writes them with ``suggest``, a tool only a turn that looks for ways to help is offered
(`hq_proactive`, #2738). A suggestion is an optional idea: it starts nothing, asks nothing and
grants nothing. The page puts its text into the composer; only the Commander sends it.

**One document**, ``<ask store>/proactive-suggestions.json`` (0600, atomic replace, its own lock).
It is not inside ``proactive.json``: a write there would move the settings revision a running
turn's grant is bound to. Each call of the tool replaces what is shown. A suggestion is shown for
:data:`SHOW_S`, and only while the switch is on under the consent it was written under; an
unreadable document shows nothing.

**A suggestion carries what its turn had read.** Its text may repeat something a stranger wrote,
and once sent it reads as the Commander's own words. So the record keeps the marks of the
conversation it was written in (untrusted text, `hq_taint`; mail, `hq_mail_limit`), the send names
the suggestion's id, and :func:`carry` puts them on the conversation it goes into before the turn is
written. They come from the record, never from the client. A suggestion that is no longer shown
keeps its marks for :data:`KEEP_S`; an id this store doesn't know, or can't read, counts as both.

**None from mail.** A conversation with the mail mark (it read mail, or a calendar or address book
others can write to), or that new mail started, suggests nothing.
"""

from __future__ import annotations

import json
import re
import time
import uuid
from collections.abc import Iterable
from pathlib import Path

from . import ask_store, hq_mail_limit, hq_proactive, hq_taint
from .atomicjson import atomic_write_json, json_write_lock

SHOWN_MAX = 3
TEXT_MAX = REASON_MAX = 120
SHOW_S = 24 * 3600
KEEP_S = 7 * 86400
KEEP_MAX = 200
#: Suggestions one message may name: the one tapped, and one more for each draft restored into it.
SENT_MAX = 8

MAIL_REASON = (
    "this conversation is about mail, or read a website, or appointments or contacts someone else "
    "can write, and what you read there makes no suggestions"
)
_ID = re.compile(r"\Asg_[0-9a-f]{16}\Z")


def path() -> Path:
    return ask_store.root() / "proactive-suggestions.json"


def _item(raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    if not (isinstance(raw.get("id"), str) and _ID.match(raw["id"])):
        return None
    if not all(isinstance(raw.get(k), str) for k in ("text", "reason")):
        return None
    if not all(
        isinstance(raw.get(k), int | float) and not isinstance(raw.get(k), bool)
        for k in ("at", "consent")
    ):
        return None
    return {
        "id": raw["id"],
        "text": raw["text"],
        "reason": raw["reason"],
        "at": float(raw["at"]),
        "consent": float(raw["consent"]),
        "shown": raw.get("shown") is True,
        # Anything but a stored false is a mark.
        "tainted": raw.get("tainted") is not False,
        "mail": raw.get("mail") is not False,
    }


def _read() -> list[dict]:
    """Every record kept. OSError or ValueError when the document can't be read."""
    try:
        raw = json.loads(path().read_bytes())
    except FileNotFoundError:
        return []
    if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
        raise ValueError("not a suggestions document")
    return [i for i in map(_item, raw["items"]) if i is not None]


def _write(items: list[dict]) -> None:
    atomic_write_json(path(), {"items": items}, mode=0o600, indent=None)


def current(now: float | None = None) -> list[dict]:
    """What the page shows: ``id``, ``text`` and ``reason``, in HQ's order. Blocking."""
    now = time.time() if now is None else now
    settings = hq_proactive.load()
    if hq_proactive.state_of(settings) != "on":
        return []
    consent = float(settings["consent"]["at"])
    try:
        items = _read()
    except (OSError, ValueError):
        return []
    return [
        {k: i[k] for k in ("id", "text", "reason")}
        for i in items
        if i["shown"] and i["consent"] == consent and 0 <= now - i["at"] < SHOW_S
    ][:SHOWN_MAX]


def _line(value: object, cap: int, what: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"each suggestion needs a {what}")
    line = " ".join(value.split())
    if len(line) > cap:
        raise ValueError(f"a {what} is at most {cap} characters")
    return ask_store.guard_text(line, cap)


def suggest(cid: str, args: object, *, tainted: bool, now: float | None = None) -> dict:
    """``suggest``: ``{"suggestions": [{"text", "reason"}, …]}``, at most :data:`SHOWN_MAX`, which
    replace the ones shown; an empty list clears them. Returns how many are shown now and how many
    were left out for looking like a credential. ValueError with a message the model reads.
    Blocking."""
    now = time.time() if now is None else now
    if not isinstance(args, dict) or set(args) != {"suggestions"}:
        raise ValueError("send suggestions, a list")
    given = args["suggestions"]
    if not isinstance(given, list) or len(given) > SHOWN_MAX:
        raise ValueError(f"send at most {SHOWN_MAX} suggestions")
    lines = []
    for g in given:
        if not isinstance(g, dict) or set(g) != {"text", "reason"}:
            raise ValueError("each suggestion has text and reason")
        lines.append((_line(g["text"], TEXT_MAX, "text"), _line(g["reason"], REASON_MAX, "reason")))
    kept = [pair for pair in lines if ask_store.WITHHELD not in pair]
    ask_store.root().mkdir(parents=True, exist_ok=True, mode=0o700)
    with json_write_lock(path()):
        # Asked again here, at the write: mail or a website read, or the switch moved meanwhile.
        if hq_mail_limit.limited(cid) or cid == hq_proactive.mail_conversation():
            raise ValueError(MAIL_REASON)
        settings = hq_proactive.load()
        if hq_proactive.state_of(settings) != "on":
            raise ValueError(hq_proactive.OFF_REASON)
        marks = {"tainted": tainted or hq_taint.tainted(cid), "mail": False}
        try:
            old = _read()
        except ValueError:
            old = []  # damaged: replaced. The marks it held read as unknown, so as both.
        new = [
            {
                "id": f"sg_{uuid.uuid4().hex[:16]}",
                "text": text,
                "reason": reason,
                "at": now,
                "consent": float(settings["consent"]["at"]),
                "shown": True,
                **marks,
            }
            for text, reason in kept
        ]
        rest = [{**i, "shown": False} for i in old if now - i["at"] < KEEP_S]
        _write([*new, *rest][:KEEP_MAX])
    return {"shown": len(new), "left_out": len(lines) - len(kept)}


def valid_sent(value: object) -> bool:
    """Whether a message's ``suggestions`` has the right shape. An unknown id is fine: it counts
    as both marks."""
    return (
        isinstance(value, list)
        and len(value) <= SENT_MAX
        and all(isinstance(v, str) and 0 < len(v) <= 64 for v in value)
    )


def carry(cid: str, ids: Iterable[str]) -> bool:
    """Put the marks of the suggestions ``ids`` on ``cid``, before the message that used them is
    written there. False when a mark is not on disk: the message must then not be admitted.
    Blocking."""
    ids = list(ids)
    if not ids:
        return True
    try:
        known = {i["id"]: i for i in _read()}
    except (OSError, ValueError):
        known = {}
    marks = [known.get(i) or {"tainted": True, "mail": True} for i in ids]
    done = True
    for key, flag in (("tainted", hq_taint), ("mail", hq_mail_limit)):
        if any(m[key] for m in marks):
            flag.mark(cid)
            done = flag.persist(cid) and done
    return done


def used(ids: Iterable[str]) -> None:
    """The Commander sent these: they are not shown again. Best effort. Blocking."""
    ids = set(ids)
    try:
        with json_write_lock(path()):
            items = _read()
            if any(i["shown"] and i["id"] in ids for i in items):
                _write([{**i, "shown": i["shown"] and i["id"] not in ids} for i in items])
    except (OSError, ValueError):
        pass
