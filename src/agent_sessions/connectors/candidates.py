"""Recipient candidates (#1832): what a messenger's bot can reach NOW, and the snapshot a save is
checked against.

`list_candidates` asks the adapter WITHOUT the store lock (no network call ever holds it) and keeps
a bounded snapshot in memory, keyed by instance and generation. `store.set_recipients` then checks,
under the lock, that the instance is still at that generation and that every id is an eligible
candidate in that snapshot (or already allowed and not listed ineligible now). So the client can
only ever choose among what the server itself listed, and labels are always the server's.
"""

from __future__ import annotations

import asyncio
import threading
import time

from .. import connector_http
from ..error_text import said
from . import kinds, store
from . import manifest as manifest_mod
from .adapters import ADAPTERS

TTL_S = 600
SNAPSHOTS_MAX = 50
CANDIDATES_MAX = 50

_SNAP: dict[str, dict] = {}
_LOCK = threading.Lock()


def _bound(inst: dict) -> connector_http.Bound:
    m = manifest_mod.bundled()[inst["manifest_id"]]
    return connector_http.Bound(
        instance_id=inst["id"],
        generation=inst["generation"],
        origin=inst["origin"],
        auth_scheme=m.auth_scheme,
        label=m.label,
        adapter=m.adapter,
        for_read=False,
    )


def snapshot(iid: str) -> dict:
    """The live snapshot for ``iid``, or an empty one (generation None: any save is stale)."""
    with _LOCK:
        snap = _SNAP.get(iid)
        if snap is None or time.monotonic() - snap["at"] > TTL_S:
            return {"generation": None, "candidates": {}}
        return {"generation": snap["generation"], "candidates": dict(snap["candidates"])}


def _keep(iid: str, generation: int, rows: list[dict], invited: list[dict]) -> None:
    with _LOCK:
        _SNAP[iid] = {
            "generation": generation,
            "at": time.monotonic(),
            "invites": {r["id"]: r["inviter"] for r in invited},
            "candidates": {
                r["id"]: {
                    "label": r["label"],
                    "kind": r["kind"],
                    "eligible": not r.get("unavailable"),
                }
                for r in rows
            },
        }
        while len(_SNAP) > SNAPSHOTS_MAX:
            del _SNAP[min(_SNAP, key=lambda k: _SNAP[k]["at"])]


def forget(iid: str) -> None:
    with _LOCK:
        _SNAP.pop(iid, None)


async def reachable(inst: dict, offset: int = 0) -> tuple[list[dict], int | None]:
    """``(the chats or rooms this messenger's bot can see now, the offset of the next page or
    None)``, each fitted to the stored shape. Only Matrix has pages."""
    m = manifest_mod.bundled()[inst["manifest_id"]]
    adapter, after = ADAPTERS[m.adapter], None
    if m.adapter == "matrix-cs":
        found, after = await adapter.page(_bound(inst), offset)
    else:
        found = await adapter.candidates(_bound(inst))
    rows = []
    for r in found:
        fit = store.fit_recipient(r.get("id"), r.get("label"), r.get("kind"))
        if fit is not None:  # an id or kind the store can't hold is never offered
            r = {k: v for k, v in r.items() if k not in ("member_ids", "names")}  # stays here
            rows.append({**r, **fit})
        if len(rows) >= CANDIDATES_MAX:
            break
    return rows, after


async def list_candidates(iid: str) -> dict:
    """``{candidates: [{id, label, kind, members?, unavailable?, allowed}]}`` for a messenger. One
    whose bot is invited to rooms also has ``invites: [{id, name, inviter, encrypted}]``, or None
    when they couldn't be read, which never hides the rooms."""
    inst = await asyncio.to_thread(store.snapshot_for_test, iid)
    if not store.MESSENGER_KEYS <= set(inst):
        raise store.Refused(
            said(
                "this connector has no recipients", "errorsConnectors.service.connectorRecipients"
            ),
            "bad_body",
        )
    m = manifest_mod.bundled()[inst["manifest_id"]]
    if m.adapter in kinds.TYPED_RECIPIENTS:
        # Mail (#1836) has nothing to look up: its addresses are typed (`store.set_addresses`).
        raise store.Refused(
            said(
                "an email connector's addresses are typed, not listed",
                "errorsConnectors.service.emailConnectorAddressesTyped",
            ),
            "bad_body",
        )
    rows, _more = await reachable(inst)
    invited: list[dict] | None = []
    ask = getattr(ADAPTERS[m.adapter], "invites", None)
    if ask is not None:
        try:
            invited = await ask(_bound(inst))
        except connector_http.ConnectorError:
            invited = None
    _keep(iid, inst["generation"], rows, invited or [])
    allowed = {r["id"] for r in inst["recipients"]}
    return {
        **({"invites": invited} if ask is not None else {}),
        "candidates": [
            {k: v for k, v in {**r, "allowed": r["id"] in allowed}.items() if v is not None}
            for r in rows
        ],
    }


def _gone() -> store.Refused:
    return store.Refused(
        said(
            "that invitation changed or is gone; refresh the list",
            "errorsConnectors.service.inviteGone",
        ),
        "stale",
    )


async def answer_invite(iid: str, room_id: str, inviter: str, accept: bool) -> dict:
    """Accept or decline ONE invitation the page showed, then the fresh list. ``inviter`` is who
    the page named: it must match the snapshot at the current generation AND the invitation as it
    stands now, so neither another tab's refresh nor a new invitation from someone else is what
    gets answered. A room the bot is in already has no invitation, so a late Decline never leaves
    it (a change between that read and the request can't be ruled out)."""
    inst = await asyncio.to_thread(store.snapshot_for_test, iid)
    m = manifest_mod.bundled()[inst["manifest_id"]]
    ask = getattr(ADAPTERS[m.adapter], "invites", None)
    if ask is None:
        raise store.Refused(
            said("this connector has no invitations", "errorsConnectors.service.connectorInvites"),
            "bad_body",
        )
    with _LOCK:
        snap = _SNAP.get(iid)
        fresh = snap is not None and time.monotonic() - snap["at"] <= TTL_S
        shown = snap["invites"] if fresh and snap["generation"] == inst["generation"] else {}
    if room_id not in shown or shown[room_id] != inviter:
        raise _gone()
    bound = _bound(inst)
    if not any(r["id"] == room_id and r["inviter"] == inviter for r in await ask(bound)):
        raise _gone()
    await connector_http._answer_invite(bound, room_id, "accept" if accept else "decline")
    return await list_candidates(iid)
