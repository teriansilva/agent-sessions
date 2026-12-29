"""What pins which version of a specialist (#2670): missions, automations and sessions.

READ ONLY, computed on every read from the stores that hold the pins. There is no reverse index
to drift. Updating a user goes through that user's own route (`PATCH /api/automations/{id}`,
`POST /api/missions/{id}/plan/ops` `assign`), never through this module: an update asks for the
automation's consent again and gives the mission a new plan revision to approve again.

A store that cannot be read makes ITS group ``unavailable`` with a reason. It is never an empty
list, which would read as "nothing uses it". Blocking: call off the event loop.
"""

from __future__ import annotations

import json
import logging

from . import specialists_store as store

log = logging.getLogger(__name__)

#: Why a running session is never updated (specialists.md: a relaunch re-reserves the SAME version).
SESSION_KEEPS = "a session keeps its version until it ends"


def _state_of_automation(row: dict) -> str:
    if row.get("config") is None:
        return "unreadable"
    if not row.get("enabled"):
        return "off"
    if row.get("needs_reapproval"):
        return "needs approval"
    if row.get("paused"):
        return "paused"
    return "on"


def _automation_pins(config: dict, sid: str) -> list[dict]:
    """Every place in one automation's config that pins ``sid``: ``{where, version}``."""
    action = config.get("action") or {}
    out = []
    spec = action.get("specialist")
    if action.get("kind") == "start_session" and isinstance(spec, dict):
        if spec.get("specialist_id") == sid and isinstance(spec.get("version"), int):
            out.append({"where": "start_session", "version": spec["version"]})
    if action.get("kind") == "plugin":
        team = (action.get("inputs") or {}).get("team")
        if isinstance(team, dict):
            for step, pick in sorted(team.items()):
                if (
                    isinstance(pick, dict)
                    and pick.get("id") == sid
                    and isinstance(pick.get("version"), int)
                ):
                    out.append({"where": f"team:{step}", "version": pick["version"]})
    return out


def automations(sid: str, current: int, archived: bool) -> tuple[list[dict], int]:
    """The automations pinning ``sid``, and how many automations could not be read (an unreadable
    config may pin it: the list is then incomplete, never a definite answer)."""
    from . import automations_store

    rows, skipped = [], 0
    for a in automations_store.list_all():
        config = a.get("config")
        if config is None:
            skipped += 1
            continue
        pins = _automation_pins(config, sid)
        if not pins:
            continue
        versions = sorted({p["version"] for p in pins})
        is_current = versions == [current]
        reason = ""
        if is_current:
            reason = "already on the current version"
        elif archived:
            reason = "the specialist is archived"
        rows.append(
            {
                "kind": "automation",
                "id": a["id"],
                "label": a.get("name") or a["id"],
                # The oldest pinned version, and every one: an automation whose playbook run names
                # the specialist for two steps may pin two versions.
                "version": versions[0],
                "versions": versions,
                "current": is_current,
                "where": [p["where"] for p in pins],
                "pins": pins,
                "state": _state_of_automation(a),
                "revision": a["revision"],
                "update": {"available": not reason, "reason": reason},
            }
        )
    return rows, skipped


def missions(sid: str, current: int, archived: bool) -> tuple[list[dict], int]:
    """One row per step pick (assigned or alternate) of ``sid`` in every open mission's latest plan
    revision, and how many missions' plans could not be read."""
    from . import missions as mstore

    rows, skipped = [], 0
    # The id as it is written in a plan document (a JSON string): SQLite keeps only the plans that
    # mention it; the pins are matched exactly below.
    for item in mstore.open_plans(json.dumps(sid)):
        if item.get("unreadable"):
            skipped += 1
            continue
        m, plan, approval = item["mission"], item.get("plan"), item.get("approval")
        if plan is None:
            continue
        doc = plan["document"] or {}
        approved_rev = (
            approval["revision"] if approval and approval.get("revoked_at") is None else None
        )
        for s in doc.get("steps") or []:
            a = (s.get("envelope") or {}).get("assignment")
            if not isinstance(a, dict):
                continue
            picks = [("assigned", a.get("specialist"))]
            picks += [("alternate", x.get("specialist")) for x in a.get("alternates") or []]
            for role, pick in picks:
                if not isinstance(pick, dict) or pick.get("id") != sid:
                    continue
                n = pick.get("version")
                if not isinstance(n, int):
                    continue
                reason = ""
                if n == current:
                    reason = "already on the current version"
                elif archived:
                    reason = "the specialist is archived"
                elif role == "alternate":
                    reason = "an alternate is changed on the mission's Team panel"
                elif m.get("state") not in mstore.TEAM_STATES:
                    reason = f"the mission is {m.get('state')}: its team can't change now"
                rows.append(
                    {
                        "kind": "mission",
                        "id": m["id"],
                        "label": m.get("title") or m["id"],
                        "step": s.get("id"),
                        "step_title": s.get("title") or s.get("id"),
                        "role": role,
                        "version": n,
                        "current": n == current,
                        "state": m.get("state"),
                        "plan_revision": plan["revision"],
                        "approved": approved_rev == plan["revision"],
                        # The revision the approval in force covers (None: none in force).
                        "approved_revision": approved_rev,
                        "override": a.get("override") is not None and role == "assigned",
                        "update": {"available": not reason, "reason": reason},
                    }
                )
    return rows, skipped


def sessions(sid: str, current: int) -> tuple[list[dict], int]:
    rows = []
    for r in store.active():
        if r["specialist_id"] != sid:
            continue
        rows.append(
            {
                "kind": "session",
                "id": r["session_key"],
                "label": r["session_key"],
                "version": r["version"],
                "current": r["version"] == current,
                "state": "held" if r["held_reason"] else r["state"],
                "update": {"available": False, "reason": SESSION_KEEPS},
            }
        )
    return rows, 0


def _group(name: str, fn, *args) -> dict:
    """``{rows}``, plus ``skipped`` (records that could not be read: the list may be incomplete) or
    ``unavailable`` (the store could not be read at all)."""
    try:
        rows, skipped = fn(*args)
        return {"rows": rows, **({"skipped": skipped} if skipped else {})}
    except Exception as e:  # noqa: BLE001 — one unreadable store must not hide the others
        log.warning("specialist usage: %s could not be read: %s", name, type(e).__name__)
        return {"rows": [], "unavailable": f"the {name} could not be read ({type(e).__name__})"}


def usage(sid: str) -> dict:
    """``{specialist, current_version, archived, groups: {missions, automations, sessions}}``.
    An unknown specialist raises the store's ``NotFound`` (404)."""
    spec = store.get(sid)
    current = int(spec["current"]["version"])
    archived = bool(spec.get("archived"))
    return {
        "specialist": sid,
        "current_version": current,
        "archived": archived,
        "groups": {
            "missions": _group("missions", missions, sid, current, archived),
            "automations": _group("automations", automations, sid, current, archived),
            "sessions": _group("sessions", sessions, sid, current),
        },
    }
