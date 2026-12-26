"""Who has read how far in a shared API session (#2866 P3).

One position per reader, the session journal's own cursor: a message is read by everyone whose
position is at or past its turn's ``position``. The owner's side keeps two kinds of row, and both
go with the access they belong to:

* per public ``send`` link (`shares.share_reads`): each named visitor, and the owner;
* per live API grant (`federation.store.grant_reads`): the paired instance, and the owner.

Nobody hears of anyone but the people of their own conversation: the owner sees every named
visitor and every paired instance; a visitor and a paired instance see the owner only.
"""

from __future__ import annotations

import hashlib
import logging

from . import read_receipts, shares
from . import structured_runtime as runtime

log = logging.getLogger(__name__)

SEQ_MAX = 2**53


def valid_seq(raw: object) -> bool:
    return type(raw) is int and 0 <= raw <= SEQ_MAX


async def capped(session_key: str, seq: int) -> tuple[str, int]:
    """The session's own key, and ``seq`` no further than its journal: nobody has read a message
    that isn't there yet."""
    page = await runtime.events(session_key, after=0, limit=1)
    return page["session_key"], min(seq, int(page.get("revision") or 0))


def _reader(rid: str, kind: str, name: str | None, seq: int, at: float | None) -> dict:
    return {
        "id": rid,
        "kind": kind,
        "name": name,
        "seq": seq,
        "at": int(at) if seq and at else None,
        "from": 1,
        "left": False,
    }


def owner_block(fed_store, session_key: str) -> dict | None:
    """For the owner's own pane: every named visitor and paired instance that has read. None when
    the session is shared with nobody who could tell. ``audience`` names the set of live links and
    grants: a new one has not heard yet how far the owner has read."""
    links = shares.store().link_reads(session_key)
    grants = fed_store.grant_reads(session_key) if fed_store is not None else []
    if not links and not grants:
        return None
    people = [
        _reader(f"{g['grant_id']}", "peer", g["name"] or "", g["seen"], g["seen_at"])
        for g in grants
        if g["seen"]
    ]
    for link in links:
        people += [
            _reader(f"{link['share_id']}:{r['reader']}", "visitor", r["name"], r["seq"], r["at"])
            for r in link["readers"]
        ]
    people.sort(key=lambda p: (p["kind"] != "peer", -(p["at"] or 0), p["id"]))
    ids = sorted([link["share_id"] for link in links] + [g["grant_id"] for g in grants])
    audience = hashlib.sha256("\n".join(ids).encode()).hexdigest()[:16]
    return read_receipts.block(people, {"audience": audience})


def mark_owner(fed_store, session_key: str, seq: int) -> bool:
    """The owner has seen the session up to ``seq``: told to every live link and grant."""
    moved = shares.store().mark_owner_read(session_key, seq)
    if fed_store is not None:
        moved = fed_store.mark_owner_read(session_key, seq) or moved
    return moved


def _owner_only(seen: tuple[int, float | None], name: str | None) -> dict:
    seq, at = seen
    return read_receipts.block([_reader("host", "host", name, seq, at)] if seq else [])


def visitor_block(share_id: str, owner_name: str | None) -> dict:
    """For a named visitor of a ``send`` link: how far the owner has read."""
    return _owner_only(shares.store().owner_read(share_id), owner_name)


def peer_block(fed_store, grant_id: str) -> dict:
    """For a paired instance: how far the owner has read. It has its own name for the owner."""
    return _owner_only(fed_store.owner_read(grant_id), None)
