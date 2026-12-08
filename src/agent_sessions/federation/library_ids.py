"""The reserved id shape of a mirrored Library item (#2128).

A Library item another instance shares with this one is kept in the normal store under a
**reserved, namespaced id**: ``peer-<the first 8 characters of the owner's peer id>-<the owner's
item id>``, shortened with a digest suffix where the kind's id length requires it. So:

* a mirror can never collide with a local item: a local item can never be CREATED in that shape
  (the skill, playbook and specialist stores refuse it outside the mirror-apply path, and a share
  bundle's importer plans around it, :func:`local_base`);
* a mirror never takes a local item's id: when the shape is already occupied (an item made before
  this rule, or a detached copy of an earlier share), the next candidate is minted instead.

Titles and bundle names never identify a mirror: the mirror map in ``federation.db`` does
(``library_mirror_items``). This module is pure: no store, no I/O, importable from the stores.
"""

from __future__ import annotations

import hashlib
import re

PREFIX = "peer-"
#: A peer id is base32 (``A-Z2-7``); its first 8 characters, lowercased, name the peer here.
PEER_PART = 8
_SHAPE_RE = re.compile(r"\Apeer-[a-z2-7]{8}-")
#: The longest id each mirrored kind's store accepts.
MAX_LEN = {"skill": 64, "playbook": 48, "specialist": 48}
_DIGEST = 8


def is_mirror_shape(value: object) -> bool:
    """Whether ``value`` is in the reserved shape (a local item can't be created in it)."""
    return isinstance(value, str) and _SHAPE_RE.match(value) is not None


def mirror_id(kind: str, peer_id: str, owner_id: str, attempt: int = 0) -> str:
    """The local id a mirror of ``owner_id`` (shared by ``peer_id``) takes. ``attempt`` > 0
    mints the next candidate, for a shape a local item already occupies. Always valid for the
    kind's id rules (lowercase letters, digits and ``-``; the kind's length)."""
    limit = MAX_LEN[kind]
    head = f"{PREFIX}{peer_id[:PEER_PART].lower()}-"
    plain = head + owner_id
    if attempt == 0 and len(plain) <= limit:
        return plain
    digest = hashlib.sha256(f"{peer_id}\0{kind}\0{owner_id}\0{attempt}".encode()).hexdigest()
    tail = f"-{digest[:_DIGEST]}"
    keep = limit - len(head) - len(tail)
    return head + owner_id[:keep].rstrip("-") + tail


def local_base(value: str) -> str:
    """The id a share bundle's importer starts from for an item whose id is in the reserved
    shape (a copy exported from a mirror elsewhere): the part after the prefix. The import makes
    an unlinked local copy, never a second mirror, so it never plans into the shape."""
    if not is_mirror_shape(value):
        return value
    rest = value[len(PREFIX) + PEER_PART + 1 :]
    return rest or "shared"
