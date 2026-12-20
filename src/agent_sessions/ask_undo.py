"""Undo of an action HQ ran itself (#2768, #2494 N1): the Commander's own tap on the action's exact
inverse, never HQ's.

A finished act shows as one line in its conversation; where the catalog has an exact inverse the
line offers Undo. Undo stages the inverse as an ordinary operation card of the same turn (the
catalog's `stage`: facts read as the operator, the binding computed) and confirms it at once as
the Commander's tap (`decide_locked`): the same route, checks and outcome as any tapped card. The
inverse entry carries ``undo_of``; the original gets ``undone_by`` once the inverse settled
``done``, so a second Undo runs nothing, and a refused inverse leaves the Undo offered.

A project's name or colour is undone only while it still shows what HQ set (a later change by
anyone wins, down to the store's lock); an archive only while the target is still archived.
Nothing here is reachable by HQ: the route refuses every in-process request, and HQ's tools never
name it.
"""

from __future__ import annotations

import asyncio
import os
import time
from collections.abc import Callable

from . import ask_operations, ask_proposals

#: The inverse of each act that has one: ``op -> (inverse op, its fields from the entry)``. The
#: fields come from the entry the act ran (its staged facts and fields), never from model text.
_SAME: Callable[[dict], dict] = lambda row: {}  # noqa: E731


def _was(name: str) -> Callable[[dict], dict]:
    """The value of ``name`` before the act: the fact the card was staged with."""
    return lambda row: {name: (row.get("facts") or {}).get(name)}


#: A project's name or colour is undone only through the store's own precondition (`if_name` /
#: `if_color`, compared under its lock), so a change landing after the last read still wins. A
#: session rename has no such precondition (and its old title may have been the AI's), so it
#: offers no Undo.
INVERSE: dict[str, tuple[str, Callable[[dict], dict]]] = {
    "session.archive": ("session.unarchive", _SAME),
    "project.archive": ("project.unarchive", _SAME),
    "session.favorite": ("session.unfavorite", _SAME),
    "session.unfavorite": ("session.favorite", _SAME),
    "session.review_exclude": ("session.review_include", _SAME),
    "session.review_include": ("session.review_exclude", _SAME),
    "session.orchestration_exclude": ("session.orchestration_include", _SAME),
    "session.orchestration_include": ("session.orchestration_exclude", _SAME),
    "project.rename": ("project.rename", _was("name")),
    "project.color": ("project.color", _was("color")),
}

#: What must still hold for an undo to run, read live as the operator: ``op -> (fact, value from
#: the entry)``. A rename or colour someone changed again since, or a target no longer archived,
#: is not undone.
_STILL: dict[str, tuple[str, Callable[[dict], object]]] = {
    "session.archive": ("archived", lambda row: True),
    "project.archive": ("archived", lambda row: True),
    "project.rename": ("name", lambda row: (row.get("fields") or {}).get("name")),
    "project.color": ("color", lambda row: (row.get("fields") or {}).get("color")),
}

CHANGED_SINCE = "it was changed again since HQ did it, so nothing was undone"


def offers(row: dict) -> bool:
    """Whether the line of this entry offers Undo: an operation HQ ran itself in console mode,
    settled ``done``, with an inverse, not undone yet, and not itself an undo."""
    if row.get("kind") != ask_operations.KIND or row.get("decided_by") != "hq":
        return False
    if row.get("act_mode") != "console":
        return False  # an Advanced act keeps its card exactly as before
    if row.get("state") != ask_operations.DONE or row.get("undone_by") or row.get("undo_of"):
        return False
    op = str(row.get("op") or "")
    if op not in INVERSE:
        return False
    _inv, fields = INVERSE[op]
    return all(isinstance(v, str) for v in fields(row).values())


def settled(cid: str, row: dict, state: str) -> None:
    """The inverse ``row`` settled (`ask_operations._run`): only ``done`` marks its act undone;
    a stale, failed or interrupted inverse leaves the act's Undo offered. Blocking."""
    of = row.get("undo_of")
    if isinstance(of, str) and of and state == ask_operations.DONE:
        ask_proposals._update(cid, of, undone_by=str(row["id"]))


async def undo(pid: str, *, operator, app) -> tuple[int, dict]:
    """Undo the act behind proposal ``pid`` as the Commander's tap. Returns ``(HTTP status, the
    inverse card's view)``; raises ``ask_proposals.ProposalError``."""
    from . import ask_orchestrator

    cid = await asyncio.to_thread(ask_proposals.locate, pid)
    if cid is None:
        raise ask_proposals.ProposalError(404, "no such proposal")
    fd = await ask_proposals._decide_lock(cid)
    if fd is None:
        raise ask_proposals.ProposalError(409, ask_operations.ACT_BUSY)
    handed = False
    try:
        row = await asyncio.to_thread(ask_proposals._row, cid, pid)
        if row is None:
            raise ask_proposals.ProposalError(404, "no such proposal")
        if row.get("undone_by"):
            raise ask_proposals.ProposalError(409, "this was undone already")
        if not offers(row):
            raise ask_proposals.ProposalError(422, "this action has no undo")
        inv_id, make = INVERSE[row["op"]]
        inv = ask_operations.CATALOG[inv_id]
        target = str(row.get("target") or "")
        try:
            fields = ask_operations.gate_fields(inv, make(row))
        except ask_operations.Refused as e:
            raise ask_proposals.ProposalError(422, str(e)) from None
        still = _STILL.get(row["op"])
        if still is not None:
            facts, _ = ask_operations.lift_display(
                await ask_operations.facts_for(inv, target, fields, app, operator, cid=cid)
            )
            if facts is None:
                raise ask_proposals.ProposalError(409, "it no longer exists, so nothing was undone")
            if facts.get(still[0]) != still[1](row):
                raise ask_proposals.ProposalError(409, CHANGED_SINCE)
        try:
            staged = await ask_operations.stage(
                cid=cid,
                turn_id=str(row.get("turn_id") or ""),
                op=inv,
                target=target,
                title=str(row.get("title") or ""),
                fields=fields,
                app=app,
                operator=operator,
                append_card=ask_orchestrator._append,
            )
        except ask_operations.Refused as e:
            raise ask_proposals.ProposalError(409, str(e)) from None
        new = staged["id"]
        inverse_row = await asyncio.to_thread(ask_proposals._update, cid, new, undo_of=pid)
        if inverse_row is None:
            raise ask_proposals.ProposalError(409, "the undo could not be recorded; nothing ran")
        if still is not None and (inverse_row.get("facts") or {}).get(still[0]) != still[1](row):
            # Changed between the check above and the staging read: the inverse is bound to the
            # facts that read saw, so it would overwrite that change. It settles out of date and
            # nothing runs; the act keeps its Undo.
            await asyncio.to_thread(
                ask_proposals._update,
                cid,
                new,
                state=ask_operations.STALE,
                reason=CHANGED_SINCE,
                settled_at=time.time(),
            )
            raise ask_proposals.ProposalError(409, CHANGED_SINCE)
        # The act reads "undone" only once the inverse settled done (`settled`), never before.
        handed = True  # `decide_locked` owns the lock from here, whatever happens
        return await ask_operations.decide_locked(
            cid, inverse_row, fd, "confirm", operator=operator, app=app
        )
    finally:
        if not handed:
            os.close(fd)
