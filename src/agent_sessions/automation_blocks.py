"""The building blocks an automation uses (#2653): the ordinary objects its own config names.

An automation is put together from things the operator already has: a prompt template, a
specialist with its skills, a project folder, a webhook, a playbook. This module lists them for
ONE automation so its page can link each to the place it is edited. It is derived on every read
from the automation's config and its approved pins. Nothing is stored for it, so it is as true
for an automation the operator built by hand as for one the workflow gallery set up.

BLOCKING (reads the project, specialist and webhook stores). A block that can't be read is still
listed, by its id, with ``missing``: the list never fails a read of the automation.

**Reads are bounded.** A caller that lists many automations passes one ``seen`` dict to every
call: the projects are then read once, and each distinct specialist version and webhook once,
however many automations there are.
"""

from __future__ import annotations

import contextlib
import hashlib

from . import automations as model

#: The kinds, in the order a page lists them.
KINDS = ("template", "specialist", "skill", "playbook", "webhook", "project", "folder")


def _projects(seen: dict) -> dict:
    """Every project, read once per ``seen``. Empty when they can't be read."""
    if "projects" not in seen:
        from . import projects

        seen["projects"] = {}
        with contextlib.suppress(Exception):
            seen["projects"] = dict(projects.load())
    return seen["projects"]


def _project_of(folder: str, seen: dict) -> tuple[str, str] | None:
    """``(id, name)`` of the project that owns ``folder``, if one does."""
    for pid, p in _projects(seen).items():
        if folder in p.folders:
            return pid, p.name
    return None


def _project(pid: str, seen: dict) -> dict:
    p = _projects(seen).get(pid)
    if p is not None:
        return {"kind": "project", "id": pid, "name": p.name, "detail": p.default_folder}
    return {"kind": "project", "id": pid, "name": pid, "detail": "", "missing": True}


def _where(folder: str, seen: dict) -> dict:
    owner = _project_of(folder, seen)
    if owner is None:
        return {"kind": "folder", "id": folder, "name": folder, "detail": ""}
    return {"kind": "project", "id": owner[0], "name": owner[1], "detail": folder}


def templates_for_display(seen: dict) -> dict[str, dict] | None:
    """Readable templates by id, shared by a response's pins, previews and blocks. None when the
    library can't be read: a block then shows what the automation's approval pinned."""
    if "templates" not in seen:
        from . import templates as tstore

        try:
            seen["templates"] = {t["id"]: t for t in tstore.list_templates()}
        except Exception:  # noqa: BLE001 — an unreadable library never fails an automation's read
            seen["templates"] = None
    return seen["templates"]


def _template(msg: dict, pins: dict, seen: dict) -> dict:
    """The template as it is NOW: a rename shows at once, and one that was deleted since the
    approval is marked, so no link leads into nothing. The pins only fill in when the library
    can't be read."""
    pin = pins.get("template") or {}
    now = templates_for_display(seen)
    values = msg.get("values") or {}
    mapped = msg.get("from_delivery") or {}
    parts = [f"{k} = {v}".replace("\n", " ") for k, v in values.items()]
    parts += [f"{k} from the delivery" for k in mapped]
    out = {
        "kind": "template",
        "id": msg["template_id"],
        "name": (now or {}).get(msg["template_id"], {}).get("name")
        or pin.get("name")
        or msg["template_id"],
        "detail": " · ".join(parts),
    }
    if pin.get("missing") if now is None else msg["template_id"] not in now:
        out["missing"] = True
    return out


def _specialist(ref: dict, pins: dict, seen: dict) -> list[dict]:
    sid, n = ref["specialist_id"], int(ref["version"])
    # The pinned name is part of the key: a row that has no pin for it (a playbook's team) must
    # not decide what a row that has one shows when the version can't be read.
    key = ("specialist", sid, n, (pins.get("specialist") or {}).get("name") or "")
    if key not in seen:
        seen[key] = _specialist_read(sid, n, pins)
    return [dict(b) for b in seen[key]]


def _specialist_read(sid: str, n: int, pins: dict) -> list[dict]:
    from . import specialists_store as sstore

    pin = pins.get("specialist") or {}
    head = {
        "kind": "specialist",
        "id": sid,
        "name": pin.get("name") or sid,
        "detail": f"version {n}",
    }
    out = [head]
    try:
        v = sstore.version(sid, n)
    except Exception:  # noqa: BLE001 — unreadable or gone: listed by id, never a failed read
        head["missing"] = True
        return out
    head["name"] = v.get("title") or head["name"]
    for skill in v.get("skills") or []:
        if isinstance(skill, dict) and isinstance(skill.get("id"), str):
            out.append(
                {
                    "kind": "skill",
                    "id": skill["id"],
                    "name": skill["id"],
                    "detail": f"through {head['name']}",
                }
            )
    return out


def _webhook(wid: str, seen: dict) -> dict:
    key = ("webhook", wid)
    if key not in seen:
        from . import webhooks

        seen[key] = {"kind": "webhook", "id": wid, "name": wid, "detail": "", "missing": True}
        with contextlib.suppress(Exception):
            seen[key] = {
                "kind": "webhook",
                "id": wid,
                "name": webhooks.get(wid)["name"],
                "detail": "",
            }
    return dict(seen[key])


def blocks_of(row: dict, seen: dict | None = None) -> list[dict]:
    """``[{kind, id, name, detail, missing?}]`` for a stored automation. Empty for one whose
    config can't be read. ``seen`` shares the store reads between the rows of one list."""
    seen = {} if seen is None else seen
    config = row.get("config")
    if not config:
        return []
    pins = row.get("pins") or {}
    action, trigger = config["action"], config["trigger"]
    out: list[dict] = []
    msg = model.message_of(action)
    if isinstance(msg, dict) and "template_id" in msg:
        out.append(_template(msg, pins, seen))
    if action["kind"] == "start_session":
        if action.get("specialist"):
            out += _specialist(action["specialist"], pins, seen)
        out.append(_where(action["folder"], seen))
    elif action["kind"] == "start_mission":
        out.append(_project(action["project_id"], seen))
    elif action["kind"] == "plugin" and action.get("plugin") == "run_playbook":
        inputs = action.get("inputs") or {}
        proc = (pins.get("plugin") or {}).get("procedure") or {}
        if proc.get("playbook_id"):
            out.append(
                {
                    "kind": "playbook",
                    "id": proc["playbook_id"],
                    "name": proc.get("playbook") or proc["playbook_id"],
                    "detail": proc.get("title") or "",
                }
            )
        team = inputs.get("team") if isinstance(inputs.get("team"), dict) else {}
        listed: set[tuple] = set()
        for member in team.values():
            # One block per specialist version, however many steps it takes.
            if not isinstance(member, dict) or (member.get("id"), member.get("version")) in listed:
                continue
            listed.add((member.get("id"), member.get("version")))
            with contextlib.suppress(KeyError, TypeError, ValueError):
                out += _specialist(
                    {"specialist_id": member["id"], "version": member["version"]}, {}, seen
                )
        if isinstance(inputs.get("project_id"), str):
            out.append(_project(inputs["project_id"], seen))
    if trigger["kind"] == "webhook" and trigger.get("webhook_id"):
        out.append(_webhook(trigger["webhook_id"], seen))
    return sorted(out, key=lambda b: KINDS.index(b["kind"]))


def own_template(made_from: object) -> str | None:
    """The id of the prompt template the workflow gallery made for an automation with this
    origin (#2653), or None for one built by hand. Derived, like the install derives it
    (`workflows.install.template_id`): nothing is read. The template may no longer exist, and
    the automation may send another one by now: the caller compares."""
    if not isinstance(made_from, dict) or made_from.get("kind") != "workflow_gallery":
        return None
    install = made_from.get("install")
    if not isinstance(install, str) or not install:
        return None
    return "wf-" + hashlib.sha256(f"template:{install}".encode()).hexdigest()[:16]
