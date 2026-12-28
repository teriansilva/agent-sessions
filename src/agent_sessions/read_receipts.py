"""Who has read how far (#2866): the block every conversation's poll carries.

One position per reader and conversation, which only moves forward. A poll sends the ``tag`` of
the block it holds and gets the block again only when it differs, so an unchanged conversation
costs nothing. Each surface decides who is in it (`rooms.readers`); this module only bounds it.
"""

from __future__ import annotations

import hashlib
import json
import re

#: Names in one block; the rest is a count.
NAMES_MAX = 50
TAG_RE = re.compile(r"\A[0-9a-f]{0,16}\Z")


def block(people: list[dict], extra: dict | None = None) -> dict:
    """``{tag, people, more, …extra}``. ``people`` in the order they matter: the end is cut."""
    body = {"people": people[:NAMES_MAX], "more": max(0, len(people) - NAMES_MAX), **(extra or {})}
    return {"tag": tag_of(body), **body}


def tag_of(value: object) -> str:
    """The tag of any JSON value, as `block` makes one."""
    raw = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()[:16]


def valid_tag(raw: object) -> bool:
    return isinstance(raw, str) and TAG_RE.fullmatch(raw) is not None
