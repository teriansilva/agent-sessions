"""Install, change and remove a workflow (#2604). Blocking unless a function is ``async``.

A workflow is installed in ONE confirmation that spans several stores. Nothing here stores or
validates an automation or a project itself: every object is created through its own store's
functions, the ones the Library pages call, so the installer cannot create something those pages
would refuse.

**The operation.** An install is identified by the client's ``request_id``. Its steps are
journaled in `store` (intent before effect, outcome after). One worker at a time advances it,
under an exclusive ``flock`` held from before a step's lookup until after its outcome row. The
kernel releases that lock only when the worker finishes or its process dies, so there is no lease
that could expire under a living worker.

**Finding an object again.** A crash between a target's commit and the outcome row leaves an
object the journal does not name. Each is found by a key only this install has: the folder's name
ends in the install's suffix, the project is the one that owns that folder, and the automation
carries an id derived from the operation (`automation_id`), which the install chooses before it
creates anything. The folder is never that key for an automation: a workflow can run in a folder
the operator chose (#2610), which other automations may use too.

**Where it runs.** By default the install creates a project with a folder of its own. With a
chosen ``folder`` it creates neither: the folder must already pass the automation boundary
(`automation_runner.folder_ok`), nothing in it is created or deleted by the install, and the
run's instructions name a subfolder for the workflow's own files.

**The first run** is launched at most once per install. A launch intent without an outcome is
looked up in the automation's runs; when none is found it is reported as ``uncertain`` and never
launched again from here.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import fcntl
import hashlib
import json
import logging
import os
import re
import sqlite3
import time

from .. import (
    automation_runner,
    automations_store,
    brand,
    error_text,
    mission_procedures,
    mission_sorties,
    missions,
    project_dirs,
    projects,
    runs_text,
    sessionlock,
    specialists,
    view_text,
)
from .. import automations as model
from .. import specialists_store as sstore
from .. import templates as tstore
from ..error_text import said, said_around
from ..playbooks import deployment_state
from ..playbooks import store as playbook_store
from . import manifest, notices, store

#: What the setup page shows (#2614 L2 H2): a message is its English as a string, so HQ, the
#: digests and every in-process reader see the same bytes; `/api/workflows` renders it.
_v = view_text.msg
_S = "consent.setup."
_P = "consent.setupPlan."

REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
#: The request ids HQ issues for a setup it sends itself (#2792, `ask_workflows`): the recorded
#: origin of what it set up (`made_from.by`). The install route refuses the prefix from any HTTP
#: client, so only HQ's in-process call can carry it (`routes/workflows.py`).
HQ_REQUEST_PREFIX = "hq-"
#: Words a client reads for a workflow whose automation is gone.
MISSING = "Its automation was deleted in Workflows → Automations."

log = logging.getLogger(__name__)


class WorkflowError(Exception):
    """A refusal with an HTTP status and optional fields for the client (a fresh preview)."""

    def __init__(self, message: str, status: int = 400, **extra) -> None:
        super().__init__(message)
        self.status = status
        self.extra = extra


def _crash_point(_name: str) -> None:
    """A named point between two effects. Tests replace it to stop an install exactly there."""


def _routes():
    # At call time: the routes package imports the app's wiring, which reaches this package.
    from ..routes import automations as aroutes

    return aroutes


def _digest(*parts: object) -> str:
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()[:32]


def workflow_id(request_id: str) -> str:
    return hashlib.sha256(request_id.encode()).hexdigest()[:16]


def automation_id(wid: str) -> str:
    """The id this install gives its automation. Derived from the operation, so a retry after a
    crash finds the automation it made and never one that merely starts in the same folder."""
    return hashlib.sha256(f"automation:{wid}".encode()).hexdigest()[:16]


def template_id(wid: str) -> str:
    """The id this install gives its prompt template (#2653). Derived from the operation, like
    the automation's, so a retry after a crash finds the template it made."""
    return "wf-" + hashlib.sha256(f"template:{wid}".encode()).hexdigest()[:16]


def specialist_id(definition_id: str, engine: str) -> str:
    """The id of the specialist a gallery item sets up on one agent (#2653). Derived from the
    item and the agent, not from the install: a second setup of the same item on the same agent
    finds the specialist the first one made and uses it, as it is now."""
    return "wf-" + hashlib.sha256(f"specialist:{definition_id}:{engine}".encode()).hexdigest()[:16]


def _slug(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:40] or "workflow"


def _files(title: str, wid: str) -> str:
    """Where a workflow keeps its own files inside a folder it shares (relative to it)."""
    return f"workflows/{_slug(title)}-{wid[:8]}"


def _files_of(wf: dict) -> str:
    """``""`` for a workflow with a folder of its own: its files are the folder's."""
    return "" if wf["root"] else _files(wf["title"], wf["id"])


#: Appended to the instructions of a workflow that runs in a folder the operator chose. The
#: bundled instructions name their files "in this folder"; a shared folder gets them in one
#: subfolder, so two workflows there never write the same `report.md`.
_SHARED_FOLDER = """

Where your files go:

This workflow shares the current folder with other work. Wherever the instructions above name a
file in this folder (for example `report.md`), use the subfolder `{files}/` instead, and create it
when it is missing. You may read the other files in the current folder. Do not create, change or
delete anything outside `{files}/`.
"""


# ---- the blocks an install creates (#2653) ------------------------------------------------------

#: What an optional question's variable holds when the operator left it empty. It is the
#: template field's DEFAULT, so the automation stores no value for it and the template's editor
#: shows where the words come from.
NOT_GIVEN = "(none given)"


def _template(defn: manifest.Definition, files: str = "") -> dict:
    """The prompt template a workflow's instructions are saved as: the definition's text with its
    ``{{slots}}`` left in, and one field per question that is not the schedule. The answers are
    NOT in it: they are the automation's values for these fields, so both stay editable where
    they always are."""
    # A definition may write `{{ name }}`; a template's token has no spaces.
    body = manifest.SLOT_RE.sub(lambda m: "{{" + m.group(1) + "}}", defn.instructions)
    if files:
        body += _SHARED_FOLDER.format(files=files)
    return {
        "name": defn.title,
        "description": f"Made by the workflow gallery for “{defn.title}”. An automation runs "
        "with this text; after you save a change it asks for your approval before its next run.",
        "tags": ["workflow"],
        "body": body,
        "fields": [
            {
                "name": q.name,
                # A question may be longer than a template field's label may be.
                "label": q.label[: tstore.LABEL_MAX],
                "required": q.required,
                "default": "" if q.required else NOT_GIVEN,
            }
            for q in defn.questions
            if q.type != "schedule"
        ],
    }


def _values(defn: manifest.Definition, answers: dict) -> dict:
    """The automation's values for the template's fields, from the answers. A list answer is
    written as the bullet list the instructions always showed; an empty optional answer is left
    out, so the field's default applies."""
    out = {}
    for q in defn.questions:
        if q.type == "schedule":
            continue
        value = answers.get(q.name)
        if isinstance(value, list):
            value = "\n".join(f"- {v}" for v in value)
        if value:
            out[q.name] = value
    return out


def _fits_values(defn: manifest.Definition, answers: dict) -> None:
    """Refuse an answer the automation could not hold as a template value, in the form's words.
    A list answer is one value once joined, and a value has a size limit of its own."""
    labels = {q.name: q.label for q in defn.questions}
    for name, value in _values(defn, answers).items():
        if len(value) > model.VALUE_MAX:
            raise WorkflowError(
                said(
                    f"“{labels[name]}” is too long: {len(value)} characters, "
                    f"at most {model.VALUE_MAX} in all",
                    "errorsWorkflows.install.valueTooLong",
                    label=str(labels[name]),
                    length=len(value),
                    max=model.VALUE_MAX,
                ),
                422,
            )


def _library_skills() -> dict[str, dict]:
    from ..gallery import skills

    return {s["id"]: s for s in skills.listing().get("skills", [])}


def _bundled_revision(text: str) -> str:
    """The Library revision a bundled skill has once this install adds it (its content digest)."""
    from ..gallery import files as skill_files

    return skill_files.tree({"SKILL.md": text}).digest()


def _specialist_plan(defn: manifest.Definition, engine: str, want: object) -> dict | None:
    """What this setup does about the item's specialist, decided from what exists right now.
    Writes nothing. ``None``: the item has no specialist block. Otherwise ``state`` is

    * ``new``: created at version 1 on the picked agent, with the item's skills (each one
      created, or the Library's own copy when that id exists already: never overwritten);
    * ``reused``: an earlier setup of this item on this agent made it; it is used at its current
      version, with whatever the operator made of it since;
    * ``off``: the operator asked for the item without it;
    * ``unavailable``: it cannot be carried here, with the reason. The setup then offers the
      item without it and says so in the lines the operator confirms."""
    spec = defn.specialist
    if spec is None:
        return None
    sid = specialist_id(defn.id, engine)
    base = {"id": sid, "title": spec["title"], "skills": [{"id": k} for k, _ in spec["skills"]]}
    if want is False:
        return {**base, "state": "off", "why": ""}

    def unavailable(why: str) -> dict:
        return {**base, "state": "unavailable", "why": why}

    try:
        got = sstore.get(sid)
    except sstore.NotFound:
        got = None
    except sstore.StoreError as e:
        return unavailable(f"your specialists can't be read right now ({e})")
    if got is not None:
        if got["archived"]:
            return unavailable(
                f"the specialist “{got['current'].get('title') or spec['title']}” an earlier "
                "setup made is archived (Library → Specialists)"
            )
        cur = got["current"]
        if cur.get("engine") != engine:
            return unavailable(
                f"your specialist “{cur.get('title') or spec['title']}” was moved to another agent"
            )
        return {
            **base,
            "state": "reused",
            "title": cur.get("title") or spec["title"],
            "version": int(cur["version"]),
            "skills": [
                {"id": k["id"], "new": False, "revision": str(k.get("revision") or "")}
                for k in cur.get("skills") or []
            ],
        }
    try:
        library = _library_skills()
    except Exception as e:  # noqa: BLE001 — an unreadable library is one answer here
        return unavailable(f"your skills library can't be read right now ({type(e).__name__})")
    skills = []
    for skid, text in spec["skills"]:
        have = library.get(skid)
        if have is not None and (have.get("error") or not isinstance(have.get("revision"), str)):
            return unavailable(f"the skill {skid} in your Library can't be read")
        # The exact content the specialist will pin: the Library's copy as it is now, or the
        # bundled text this install adds. The confirmation binds it (`_confirmed_skills`).
        revision = have["revision"] if have is not None else _bundled_revision(text)
        skills.append({"id": skid, "new": have is None, "revision": revision})
    try:
        on = specialists.runs_on(engine, None, None, has_skills=bool(skills))
    except specialists.DraftRefused as e:
        return unavailable(e.detail)
    return {
        **base,
        "state": "new",
        "version": 1,
        "skills": skills,
        # The pin the automation's scope will read once the specialist exists (`specialist_pin`).
        "pin": {"id": sid, "version": 1, "name": spec["title"], **on},
    }


def _confirmed_skills(plan: dict | None) -> dict[str, str]:
    """``{skill id: revision}`` the operator confirmed for a carried specialist: the content each
    skill is used at. Bound into the confirmation and checked again before the specialist is
    made, so a skill that appeared or changed in between is refused, never silently adopted.
    Content, not "added or reused": the install's own retry finds the skill it added itself."""
    if _carried(plan) is None:
        return {}
    return {k["id"]: k.get("revision") or "" for k in plan["skills"]}


def _carried(plan: dict | None) -> dict | None:
    """The automation's ``specialist`` reference for a plan, or None when it carries none."""
    if plan is None or plan["state"] not in ("new", "reused"):
        return None
    return {"specialist_id": plan["id"], "version": plan["version"]}


def _uses_template(wf: dict) -> bool:
    """Whether this install saves its instructions as a prompt template. An install begun before
    #2653 carries the text it rendered from; one begun since keeps none on its record."""
    return not wf["instructions"]


# ---- what a definition needs --------------------------------------------------------------------


def unattended_engines() -> list[dict]:
    """The API agents an automation may start right now, in roster order."""
    out = []
    ms = automation_runner._structured()
    for eid in automation_runner.engines.engine_ids():
        prov = automation_runner.engines.get(eid)
        if prov is None or not ms.is_api(prov):
            continue
        try:
            ok, _why = automation_runner.target_state(eid)
        except Exception:  # noqa: BLE001 — an agent that cannot answer is not offered
            ok = False
        if ok:
            label = getattr(getattr(prov.manifest, "identity", None), "label", eid)
            out.append({"id": eid, "label": label})
    return out


def needs(
    defn: manifest.Definition, engines: list[dict] | None = None, found: list[dict] | None = None
) -> list[dict]:
    """What is missing before this definition can be set up, each with where to fix it."""
    out = []
    if defn.mission is not None:
        # A mission item makes no folder and starts no session itself: its one need is a project
        # where its playbook is deployed and its procedure can start.
        found = mission_projects(defn) if found is None else found
        if not any(c["ready"] for c in found):
            title = defn.mission["title"]
            out.append(
                {
                    "code": "playbook",
                    "title": _v(f"{_S}playbookTitle", title=title),
                    # A project that has it and cannot start it says why, in its own words.
                    "detail": runs_text.said_with(
                        f"“{found[0]['name']}” has it deployed, but {found[0]['reason']}.",
                        "errorsWorkflows.install.deployedBut",
                        "why",
                        found[0]["reason"],
                        project=str(found[0]["name"]),
                    )
                    if found
                    else _v(f"{_S}playbookDetail"),
                    "fix": "playbooks",
                }
            )
        return out
    engines = unattended_engines() if engines is None else engines
    if "api_agent" in defn.requires and not engines:
        out.append(
            {
                "code": "api_agent",
                "title": _v(f"{_S}apiAgentTitle"),
                "detail": _v(f"{_S}apiAgentDetail"),
                "fix": "agents",
            }
        )
    if not project_dirs.project_roots():
        out.append(
            {
                "code": "project_root",
                "title": _v(f"{_S}rootsTitle"),
                "detail": _v(f"{_S}rootsDetail"),
                "fix": "project_roots",
            }
        )
    return out


#: How many projects a mission item's setup looks into. A read per project, so it is capped.
MISSION_PROJECTS_MAX = 100


def mission_projects(defn: manifest.Definition) -> list[dict]:
    """The projects a mission item can run in: those whose DEPLOYED playbook is the item's.

    ``[{id, name, folder, ready, reason, team, playbook}]``, by name. ``ready`` means the item's
    procedure can start there now with a team from the specialist pool
    (`mission_sorties.procedures`, the automation wizard's own read); ``reason`` says why not.
    Only the projects that name the playbook are looked into, at most `MISSION_PROJECTS_MAX`
    of THEM: the cap counts projects that have the playbook, so one that sorts after many
    unrelated projects is still offered.
    A project whose deployment cannot be read is left out: it is not a place to offer. Blocking."""
    want = defn.mission
    out: list[dict] = []
    try:
        entries = sorted(projects.load().values(), key=lambda p: (p.name.lower(), p.id))
    except (OSError, ValueError, projects.ProjectError):
        return out
    for project in entries:
        if len(out) >= MISSION_PROJECTS_MAX:
            break
        try:
            record = deployment_state.active(project.id)
        except playbook_store.StoreError:
            continue
        if record is None or record.get("playbook_id") != want["playbook"]:
            continue
        entry = {
            "id": project.id,
            "name": project.name,
            "folder": project.default_folder or "",
            "ready": False,
            "reason": "",
            "team": None,
            "playbook": want["title"],
        }
        out.append(entry)
        try:
            listing = mission_sorties.procedures(project.id)
        except (
            mission_sorties.SortieError,
            mission_procedures.ProcedureError,
            missions.MissionError,
            playbook_store.StoreError,
        ) as e:
            entry["reason"] = error_text.of(e)
            continue
        if isinstance(listing.get("playbook"), dict) and listing["playbook"].get("name"):
            entry["playbook"] = listing["playbook"]["name"]
        row = next((r for r in listing["procedures"] if r["flow_id"] == want["flow"]), None)
        if row is None:
            entry["reason"] = listing.get("reason") or said(
                "the deployed playbook has no such procedure", "errorsWorkflows.install.noProcedure"
            )
        elif not row["ready"]:
            entry["reason"] = row["reason"] or said(
                "its procedure cannot start yet", "errorsWorkflows.install.procedureNotReady"
            )
        elif row["team"] is None:
            entry["reason"] = row["team_reason"] or said(
                "no specialist in your pool fits its steps", "errorsWorkflows.install.noTeam"
            )
        else:
            entry["ready"], entry["team"] = True, row["team"]
            entry["procedure"] = row["title"]
    return out


def _is_repository(folder: str) -> bool:
    # "repository" means the ROOT of a work tree: the folder has its own `.git`, a directory (a
    # clone) or a file (a linked worktree or a submodule, whose `.git` is a one-line marker). A
    # folder further down inside a work tree is not one: answering that would mean walking up
    # the parents, out of the folder the operator named.
    #
    # One stat of the folder's own `.git`. Never a git command (git reads hooks and config from
    # the folder it is pointed at), never a walk of the tree: the cost does not grow with the
    # repository.
    return os.path.lexists(os.path.join(folder, ".git"))


#: The test behind each member of `manifest.FITS`.
_FITS = {"repository": _is_repository}


def folder_facts(folder: str) -> frozenset[str]:
    """Which members of `manifest.FITS` hold for ``folder``. Each test runs once per call, however
    many definitions are then compared with the answer."""
    return frozenset(name for name, test in _FITS.items() if test(folder))


def fits(defn: manifest.Definition, facts: frozenset[str]) -> bool:
    """Whether ``defn`` fits a folder with these facts: every fit it declares holds. None
    declared: it fits any folder."""
    return facts.issuperset(defn.fits)


def in_use() -> dict[str, int] | None:
    """``gallery item id -> how many automations were set up from it`` (#2653), for the cards.

    An automation says so itself (`made_from`). One set up before that stamp existed is counted
    through its install record instead, while its automation still exists. Two reads, whatever
    the number of items. ``None`` when a store cannot be read: the card then shows no count
    rather than "not set up yet"."""
    try:
        origins = automations_store.made_from_all()
        records = store.list_installed()
    except (automations_store.StoreError, store.StoreError, sqlite3.Error, OSError):
        # A store's own refusal, or the database itself (a file that is not one, a disk error):
        # the count is optional and the cards are not (review 9925).
        log.warning("workflows: the in-use counts can't be read", exc_info=True)
        return None
    out: dict[str, int] = {}
    for made in origins.values():
        if isinstance(made, dict) and made.get("kind") == "workflow_gallery":
            item = made.get("item")
            if isinstance(item, str):
                out[item] = out.get(item, 0) + 1
    for wf in records:
        aid = wf["automation_id"]
        if aid in origins and origins[aid] is None:
            out[wf["definition_id"]] = out.get(wf["definition_id"], 0) + 1
    return out


def _card(d: manifest.Definition, used: dict[str, int] | None) -> dict:
    out = d.public()
    if used is not None:
        out["in_use"] = used.get(d.id, 0)
    return out


def definitions(folder: str | None = None) -> dict:
    """The bundled definitions and what each still needs.

    With ``folder`` (the picker after New project, #2624) only the definitions that fit that
    folder are listed, and the projects-folder need does not apply: the workflow runs in the
    folder named. A folder the automation boundary refuses is a need on every definition, with
    the boundary's own reason; nothing about the folder beyond that reason is revealed. That is a
    different answer from "nothing fits" (an empty list, no need), and the two are never merged.

    The read is bounded: one boundary check and one stat per kind of fit, per request."""
    engines = unattended_engines()
    defs = manifest.bundled()
    used = in_use()
    if folder is None:
        return {
            "definitions": [{**_card(d, used), "needs": needs(d, engines)} for d in defs],
            "engines": engines,
        }
    if not isinstance(folder, str) or not os.path.isabs(folder) or "\x00" in folder:
        raise WorkflowError(
            said("folder must be an absolute path", "errorsWorkflows.install.folderAbsolute"), 422
        )
    folder = os.path.normpath(folder)
    ok, why = automation_runner.folder_ok(folder)
    # A refused folder is not looked into at all: nothing about it is read past the boundary.
    facts = folder_facts(folder) if ok else frozenset()
    refused = (
        []
        if ok
        else [
            {
                "code": "folder",
                "title": why[:1].upper() + why[1:],
                "detail": _v(f"{_S}folderOutside"),
                "fix": "project_roots",
            }
        ]
    )
    return {
        "definitions": [
            {
                **_card(d, used),
                "needs": [n for n in needs(d, engines) if n["code"] != "project_root"] + refused,
            }
            for d in defs
            # A mission item runs in the project that has its playbook, never in a folder named
            # here, so the picker after New project does not offer it.
            if d.mission is None and (not ok or fits(d, facts))
        ],
        "engines": engines,
        "folder": folder,
    }


# ---- the automation a workflow becomes -----------------------------------------------------------


def _mission_body(defn: manifest.Definition, answers: dict, project_id: str, team: dict) -> dict:
    """The automation of a mission item (#2653): the existing ``run_playbook`` action, started on
    the item's schedule. ``start`` is always ``approval``: each run prepares a mission and no
    agent starts until the operator approves it on its card. No run time limit: a run here is
    a mission, and missions are not stopped by the session sweep."""
    return {
        "name": defn.title,
        "trigger": {
            "kind": "schedule",
            "cadence": manifest.schedule_of(defn, answers),
            "tz": model.host_timezone(),
        },
        "action": {
            "kind": "plugin",
            "plugin": "run_playbook",
            "version": 1,
            "inputs": {
                "project_id": project_id,
                "flow_id": defn.mission["flow"],
                "team": team,
                "start": "approval",
            },
        },
        "policy": {
            "concurrency": "skip",
            "max_runs_per_day": defn.limits["max_runs_per_day"],
            "pause_after_failures": defn.limits["pause_after_failures"],
        },
    }


def _body(
    defn: manifest.Definition,
    answers: dict,
    instructions: str,
    engine: str,
    folder: str,
    limits: dict,
    files: str = "",
    tid: str = "",
    specialist: dict | None = None,
) -> dict:
    if tid:
        # #2653: the message is the install's prompt template and the answers are its values.
        message: dict = {"template_id": tid, "values": _values(defn, answers)}
    else:
        text = manifest.render(instructions, defn, answers)
        if files:
            text += _SHARED_FOLDER.format(files=files)
        message = {"text": text}
    return {
        "name": defn.title,
        "trigger": {
            "kind": "schedule",
            "cadence": manifest.schedule_of(defn, answers),
            "tz": model.host_timezone(),
        },
        "action": {
            "kind": "start_session",
            "engine": engine,
            "model": None,
            "folder": folder,
            # Off unless the bundled definition asks for it, which needs the operator's own
            # recorded approval for that definition (#2604). No bundled definition asks today.
            "bypass": bool(defn.unattended_tools),
            "message": message,
            # Only when the setup carries one, so an automation without it keeps its exact shape.
            **({"specialist": specialist} if specialist else {}),
            "close_when_done": True,
        },
        "policy": {
            "concurrency": "skip",
            "max_runs_per_day": limits["max_runs_per_day"],
            "pause_after_failures": limits["pause_after_failures"],
            # The run's time limit is the automation's own (#2653), not only the record's.
            "max_run_minutes": limits["max_run_minutes"],
        },
    }


def _wf_specialist(wf: dict, row: dict | None = None) -> dict | None:
    """The specialist reference of an installed workflow's automation. The automation is the
    truth once it exists (the operator may have picked another version or none there); before
    that it is the specialist the install was confirmed with, at its current version."""
    if row is not None and row.get("config") is not None:
        return row["config"]["action"].get("specialist")
    sid = wf.get("specialist")
    if not sid:
        return None
    try:
        return {"specialist_id": sid, "version": int(sstore.get(sid)["current"]["version"])}
    except sstore.NotFound:
        return {"specialist_id": sid, "version": 1}


def _wf_body(
    wf: dict,
    defn: manifest.Definition,
    answers: dict | None = None,
    row: dict | None = None,
) -> dict:
    """The automation an installed workflow asks for, from its record (and, for its specialist,
    from its automation ``row`` when it has one)."""
    if defn.mission is not None:
        return _mission_body(
            defn, wf["answers"] if answers is None else answers, wf["project_id"], _wf_team(wf, row)
        )
    return _body(
        defn,
        wf["answers"] if answers is None else answers,
        wf["instructions"],
        wf["engine"],
        wf["folder"],
        wf["limits"],
        _files_of(wf),
        template_id(wf["id"]) if _uses_template(wf) else "",
        _wf_specialist(wf, row),
    )


def _wf_team(wf: dict, row: dict | None) -> dict:
    """A mission item's team: the one its automation holds, or, before the automation exists, the
    one the pool gives the procedure now. A team that differs from the one the operator read is
    a different scope, so enabling it with the digest they confirmed is refused."""
    if row is not None and row.get("config"):
        inputs = row["config"]["action"].get("inputs") or {}
        if isinstance(inputs.get("team"), dict):
            return inputs["team"]
    defn = manifest.get(wf["definition_id"])
    for c in mission_projects(defn) if defn and defn.mission else []:
        if c["id"] == wf["project_id"] and c["ready"]:
            return c["team"]
    raise WorkflowError(
        said(
            "the playbook's procedure can no longer start in that project",
            "errorsWorkflows.install.procedureCannotStart",
        ),
        409,
    )


def _wf_template(wf: dict, defn: manifest.Definition) -> dict:
    return _template(defn, _files_of(wf))


def _scope(
    body: dict, template: dict | None = None, specialist: dict | None = None
) -> tuple[dict, dict, list[str], str]:
    """``(config, scope, lines, digest)`` for an automation body, without saving anything.

    ``template`` is the prompt template the message WILL be, before the install saved it. The
    scope then pins that content, so it equals the automation's own scope once the template is
    saved as given; a template that exists already is read as it is and ``template`` is unused.
    ``specialist`` is the same for a specialist the install WILL create: the pin its first
    version will have."""
    r = _routes()
    try:
        config = model.validate_config(body, now=time.time())
        pins = model.compute_pins(config)
        preview = None
        if template is not None and (pins.get("template") or {}).get("missing"):
            try:
                t = tstore.validate(template)
            except tstore.TemplateError as e:
                raise WorkflowError(
                    said_around(
                        f"the instructions can't be saved: {e}",
                        "errorsWorkflows.install.instructionsNotSaved",
                        "e",
                        e,
                    ),
                    409,
                ) from None
            message = config["action"]["message"]
            pins = {
                **pins,
                "template": {
                    "id": message["template_id"],
                    "digest": model.template_digest(t),
                    "library": {},
                    "name": t["name"],
                },
            }
            preview = t["body"]
            for f in t["fields"]:
                value = message["values"].get(f["name"], f["default"])
                preview = preview.replace("{{" + f["name"] + "}}", value)
        if specialist is not None and (pins.get("specialist") or {}).get("missing"):
            pins = {**pins, "specialist": specialist}
        if (pins.get("cwd") or {}).get("missing"):
            # Before the install made it, the folder is pinned as the path it WILL have. The
            # consent then matches the automation's own scope once the folder exists, and a
            # symlink planted at that name in between resolves elsewhere and is refused.
            folder = config["action"]["folder"]
            pins = {**pins, "cwd": {"path": folder, "real": os.path.realpath(folder)}}
        scope = model.scope_of(config, pins)
    except (model.AutomationError, model.PinsUnavailable) as e:
        raise WorkflowError(error_text.of(e), getattr(e, "status", 400)) from None
    if preview is not None:
        return config, scope, model.describe(scope, preview), r.scope_digest(scope)
    return config, scope, r.scope_lines(scope, config), r.scope_digest(scope)


def _limit_line(limits: dict) -> str:
    return view_text.msg("consent.workflow.limit", minutes=str(limits["max_run_minutes"]))


def _resolve_mission(body: dict, defn: manifest.Definition, rid: str, answers: dict) -> dict:
    """`_resolve` for a mission item: nothing is created but the automation, so all it settles
    is which project, and the team the pool gives the procedure there now."""
    wid = workflow_id(rid)
    pid = body.get("project_id")
    if pid is not None and (not isinstance(pid, str) or not pid or len(pid) > 200):
        raise WorkflowError(
            said("project_id must be a project id", "errorsWorkflows.install.projectId"), 422
        )
    for name in ("folder", "engine", "specialist"):
        if body.get(name) is not None:
            raise WorkflowError(
                said(
                    f"{name} does not go with this item",
                    "errorsWorkflows.install.notForItem",
                    name=str(name),
                ),
                422,
            )
    found = mission_projects(defn)
    ready = [c for c in found if c["ready"]]
    out: dict = {
        "definition": defn,
        "request_id": rid,
        "id": wid,
        "answers": answers,
        "run_now": False,
        "engines": [],
        "needs": needs(defn, found=found) if not ready else [],
        "chosen": None,
        "projects": [
            {"id": c["id"], "name": c["name"], "ready": c["ready"], "reason": c["reason"]}
            for c in found
        ],
    }
    if out["needs"]:
        return out
    if pid is None:
        if len(ready) != 1:
            out["needs"] = [
                {
                    "code": "project",
                    "title": _v(f"{_S}chooseProjectTitle"),
                    "detail": _v(f"{_S}chooseProjectDetail"),
                    "fix": "",
                }
            ]
            return out
        pick = ready[0]
    else:
        pick = next((c for c in found if c["id"] == pid), None)
        if pick is None:
            raise WorkflowError(
                said(
                    "that project does not have this playbook deployed",
                    "errorsWorkflows.install.notDeployed",
                ),
                422,
            )
        if not pick["ready"]:
            out["needs"] = [
                {
                    "code": "project",
                    "title": _v(f"{_S}cantStartTitle", name=pick["name"]),
                    "detail": pick["reason"][:1].upper() + pick["reason"][1:],
                    "fix": "playbooks",
                }
            ]
            return out
    automation = _mission_body(defn, answers, pick["id"], pick["team"])
    config, _scope_, lines, scope_digest = _scope(automation)
    out.update(
        engine="",
        root="",
        folder=pick["folder"],
        files="",
        project_id=pick["id"],
        project_name=pick["name"],
        automation=automation,
        config=config,
        scope_digest=scope_digest,
        specialist=None,
        blocks=[
            {
                "kind": "automation",
                "name": automation["name"],
                "detail": _v(f"{_P}missionAutomation"),
                "new": True,
            },
            {
                "kind": "playbook",
                "id": defn.mission["playbook"],
                "name": pick["playbook"],
                "detail": _v(
                    f"{_P}deployedIn",
                    name=pick["name"],
                    procedure=pick.get("procedure") or defn.mission["flow"],
                ),
                "new": False,
            },
            *(
                {
                    "kind": "specialist",
                    "id": member["id"],
                    "name": member["id"],
                    "detail": _v(
                        f"{_P}specialistForStep", version=str(member["version"]), step=step
                    ),
                    "new": False,
                }
                for step, member in sorted(pick["team"].items())
            ),
            {
                "kind": "project",
                "id": pick["id"],
                "name": pick["name"],
                "detail": _v(f"{_P}yours"),
                "new": False,
            },
        ],
        lines=[
            f"Create nothing but the automation. Use the playbook “{pick['playbook']}” "
            f"deployed in the project “{pick['name']}”, and your specialists as its team.",
            *lines,
            "Each run prepares a mission. No agent starts until you approve it on its card.",
        ],
        inputs_digest=_digest(defn.digest, answers, "mission", pick["id"]),
        bound_digest=_digest(defn.digest, answers, "mission", pick["id"], scope_digest),
    )
    return out


def _resolve(body: dict) -> dict:
    """Everything a preview and an install agree on, from the request alone. Writes nothing."""
    if not isinstance(body, dict):
        raise WorkflowError(said("expected an object", "errorsWorkflows.install.expectedObject"))
    defn = manifest.get(body.get("definition_id"))
    if defn is None:
        raise WorkflowError(
            said("unknown workflow", "errorsWorkflows.install.unknownWorkflow"), 404
        )
    rid = body.get("request_id")
    if not isinstance(rid, str) or not REQUEST_ID_RE.fullmatch(rid):
        raise WorkflowError(
            said(
                "request_id must be 8 to 64 letters, digits, - or _",
                "errorsWorkflows.install.requestId",
            )
        )
    try:
        answers = manifest.resolve_answers(defn, body.get("answers", {}))
    except manifest.AnswerError as e:
        raise WorkflowError(error_text.of(e), 422) from None
    _fits_values(defn, answers)
    run_now = body.get("run_now", defn.first_run)
    if not isinstance(run_now, bool):
        raise WorkflowError(
            said("run_now must be true or false", "errorsWorkflows.install.runNowBool")
        )
    if defn.mission is not None:
        return _resolve_mission(body, defn, rid, answers)
    engines = unattended_engines()
    missing = needs(defn, engines)
    wid = workflow_id(rid)
    chosen = body.get("folder")
    if chosen is not None:
        if not isinstance(chosen, str) or not os.path.isabs(chosen) or "\x00" in chosen:
            raise WorkflowError(
                said("folder must be an absolute path", "errorsWorkflows.install.folderAbsolute"),
                422,
            )
        chosen = os.path.normpath(chosen)
        ok, why = automation_runner.folder_ok(chosen)
        missing = [n for n in missing if n["code"] != "project_root"]
        if not ok:
            missing.append(
                {
                    "code": "folder",
                    "title": why[:1].upper() + why[1:],
                    "detail": _v(f"{_S}folderOutside"),
                    "fix": "project_roots",
                }
            )
        elif _taken(chosen, _files(defn.title, wid), wid):
            missing.append(
                {
                    "code": "folder",
                    "title": _v(f"{_S}folderTakenTitle", files=_files(defn.title, wid)),
                    "detail": _v(f"{_S}folderTakenDetail"),
                    "fix": "",
                }
            )
    out: dict = {
        "definition": defn,
        "request_id": rid,
        "id": wid,
        "answers": answers,
        "run_now": run_now and defn.first_run,
        "engines": engines,
        "needs": missing,
        "chosen": chosen,
    }
    if missing:
        return out
    engine = body.get("engine") or engines[0]["id"]
    if engine not in {e["id"] for e in engines}:
        raise WorkflowError(
            said(
                "that agent can't run a workflow right now",
                "errorsWorkflows.install.agentCannotRun",
            ),
            422,
        )
    if chosen is None:
        root = project_dirs.project_roots()[0]
        folder = os.path.join(root, f"{_slug(defn.title)}-{wid[:8]}")
        files = ""
        where = [f"Create a project “{defn.title}” in {folder}."]
    else:
        root, folder, files = "", chosen, _files(defn.title, wid)
        where = [
            f"Create no project. Use the folder {folder}.",
            f"Keep this workflow’s own files in {files}/ inside it.",
        ]
    tid = template_id(wid)
    template = _template(defn, files)
    want = body.get("specialist")
    if want is not None and not isinstance(want, bool):
        raise WorkflowError(
            said("specialist must be true or false", "errorsWorkflows.install.specialistBool"), 422
        )
    plan = _specialist_plan(defn, engine, want)
    automation = _body(
        defn, answers, defn.instructions, engine, folder, defn.limits, files, tid, _carried(plan)
    )
    config, _scope_, lines, scope_digest = _scope(automation, template, (plan or {}).get("pin"))
    if chosen is not None:
        # The folder is where the session starts, not a confinement.
        lines = [*lines, "A tool you allow can reach files outside this folder."]
    out.update(
        engine=engine,
        root=root,
        folder=folder,
        files=files,
        automation=automation,
        config=config,
        scope_digest=scope_digest,
        specialist=plan,
        blocks=_planned_blocks(defn, automation, template, tid, folder, chosen, plan),
        lines=[
            *where,
            f"Save the instructions as the prompt template “{template['name']}”.",
            *_specialist_lines(plan),
            *lines,
            _limit_line(defn.limits),
            *(["Run once now, then on its schedule."] if out["run_now"] else []),
        ],
        inputs_digest=_digest(
            defn.digest,
            answers,
            engine,
            out["run_now"],
            *_chosen(chosen),
            # Only when the operator declined it, so every other request keeps its digest.
            *(["no-specialist"] if want is False else []),
        ),
        bound_digest=_digest(
            defn.digest,
            answers,
            defn.instructions,
            engine,
            folder,
            scope_digest,
            out["run_now"],
            *_chosen(chosen),
            {"template": tid},
            # What the operator read about the specialist: which one, which version, or why not.
            # "new" and "reused" bind alike: an install's own retry finds the specialist it made.
            *(
                [
                    [
                        bool(_carried(plan)),
                        plan["id"],
                        plan.get("version"),
                        plan.get("why"),
                        sorted(_confirmed_skills(plan).items()),
                    ]
                ]
                if plan
                else []
            ),
        ),
    )
    return out


def _specialist_lines(plan: dict | None) -> list[str]:
    """What the confirmation says about the item's specialist. Never silent: an item set up
    without the specialist it is meant to run as says so, with the reason."""
    if plan is None:
        return []
    title = plan["title"]
    if plan["state"] == "off":
        return [f"Set up without the specialist “{title}”, as you chose."]
    if plan["state"] == "unavailable":
        return [f"Set up without the specialist “{title}”: {plan['why']}."]
    if plan["state"] == "reused":
        return [f"Use your specialist “{title}” (version {plan['version']}) as it is now."]
    out = [f"Create the specialist “{title}” in your Library, on this agent."]
    for skill in plan["skills"]:
        out.append(
            f"Add the skill {skill['id']} to your Library."
            if skill["new"]
            else f"Use the skill {skill['id']} already in your Library, unchanged."
        )
    return out


def _planned_blocks(
    defn: manifest.Definition,
    automation: dict,
    template: dict,
    tid: str,
    folder: str,
    chosen: str | None,
    plan: dict | None = None,
) -> list[dict]:
    """The ordinary objects this setup creates or uses, in the order the page lists them. Each
    names its kind, what it will be called, one line about it and whether it is new."""
    fields = ", ".join(f["name"] for f in template["fields"])
    carried = plan is not None and plan["state"] in ("new", "reused")
    out = [
        {
            "kind": "automation",
            "name": automation["name"],
            "detail": _v(f"{_P}sessionAutomation", specialist="yes" if carried else "no"),
            "new": True,
        },
        {
            "kind": "template",
            "id": tid,
            "name": template["name"],
            "detail": _v(f"{_P}instructionsVariables", fields=fields)
            if fields
            else _v(f"{_P}instructions"),
            "new": True,
        },
    ]
    if carried:
        new = plan["state"] == "new"
        out.append(
            {
                "kind": "specialist",
                "id": plan["id"],
                "name": plan["title"],
                "detail": _v(f"{_P}role")
                if new
                else _v(f"{_P}version", version=str(plan["version"])),
                "new": new,
            }
        )
        out.extend(
            {
                "kind": "skill",
                "id": k["id"],
                "name": k["id"],
                "detail": _v(f"{_P}skillNew") if k["new"] else _v(f"{_P}skillLibrary"),
                "new": k["new"],
            }
            for k in plan["skills"]
        )
    if chosen is None:
        out.append({"kind": "project", "name": defn.title, "detail": folder, "new": True})
    else:
        out.append({"kind": "folder", "name": folder, "detail": _v(f"{_P}yours"), "new": False})
    return out


def _taken(folder: str, files: str, wid: str) -> bool:
    """Whether the subfolder a workflow would keep its files in exists without this install
    having started: a file, a link or a folder somebody else put there. The install never writes
    into it, and never tells an agent to."""
    if not os.path.lexists(os.path.join(folder, files)):
        return False
    with contextlib.suppress(store.StoreError):
        store.get(wid)
        return False  # this install began earlier; its own runs may have made the subfolder
    return True


def _chosen(folder: str | None) -> tuple:
    """The digest parts a chosen folder adds. None for a project of its own, so the digests of
    an install made before the choice existed are unchanged."""
    return () if folder is None else ({"folder": folder},)


def _preview_public(res: dict) -> dict:
    defn = res["definition"]
    out = {
        "definition": defn.public(),
        "answers": res["answers"],
        "ready": not res["needs"],
        "needs": res["needs"],
        "engines": res["engines"],
        "run_now": res["run_now"],
    }
    if "projects" in res:
        # A mission item: the projects that have its playbook deployed, each ready or why not.
        out["projects"] = res["projects"]
    if not res["needs"] and defn.mission is not None:
        out.update(
            engine=None,
            project={"id": res["project_id"], "name": res["project_name"]},
            folder=res["folder"],
            files=None,
            lines=res["lines"],
            blocks=res["blocks"],
            bound_digest=res["bound_digest"],
        )
        return out
    if not res["needs"]:
        out.update(
            engine=res["engine"],
            project=None if res["chosen"] else {"name": defn.title, "folder": res["folder"]},
            folder=res["folder"],
            files=res["files"] or None,
            lines=res["lines"],
            blocks=res["blocks"],
            bound_digest=res["bound_digest"],
        )
        plan = res["specialist"]
        if plan is not None:
            # Whether the item's specialist is part of this setup, and why not when it is not.
            out["specialist"] = {
                "title": plan["title"],
                "state": plan["state"],
                **({"why": plan["why"]} if plan.get("why") else {}),
            }
    return out


def preview(body: dict) -> dict:
    """What setting this workflow up would create and do. Writes nothing."""
    return _preview_public(_resolve(body))


# ---- the operation's lock -----------------------------------------------------------------------


def _try_lock(wid: str) -> int | None:
    """The operation's exclusive lock, or ``None`` while another worker holds it."""
    path = sessionlock.lock_dir() / f"workflow-{wid}.lock"
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return None
    return fd


def _held(wid: str) -> bool:
    fd = _try_lock(wid)
    if fd is None:
        return True
    os.close(fd)
    return False


# ---- the steps ----------------------------------------------------------------------------------


def _find_project(folder: str) -> str | None:
    for pid, p in projects.load().items():
        if folder in p.folders:
            return pid
    return None


def _own_automation(wf: dict) -> dict | None:
    """The automation this install created, when it exists: the one that carries the id derived
    from the operation.

    An install started by a build before #2610 let the store mint the id. Such an install is
    found by the folder its action starts in, and only when that folder is exactly the one this
    operation names for a project of its own (`<root>/<slug>-<id prefix>`), which no other
    install is given. A chosen folder is never a key."""
    with contextlib.suppress(automations_store.StoreError):
        return automations_store.get(automation_id(wf["id"]))
    folder = wf["folder"]
    own = os.path.join(wf["root"], f"{_slug(wf['title'])}-{wf['id'][:8]}") if wf["root"] else ""
    if folder != own:
        return None
    for row in automations_store.list_all():
        action = (row.get("config") or {}).get("action") or {}
        if action.get("kind") == "start_session" and action.get("folder") == folder:
            return row
    return None


def _left_as(wf: dict, mission: bool) -> str:
    """What the setup left behind, kept on its `enable` step (#2792): the automation's revision
    once it is switched on, and the prompt template's ``updated_at`` when it made one. Every
    later edit, switch or pause bumps the automation's revision and every template edit its
    ``updated_at`` (a run, its claim, the hand-over and an observation bump neither), so these
    two say whether anything was changed since. JSON; ``""`` when they can't be read."""
    try:
        left: dict = {"revision": automations_store.get(wf["automation_id"])["revision"]}
        if not mission and _uses_template(wf):
            tid = template_id(wf["id"])
            left["template"] = [tid, tstore.get_template(tid)["updated_at"]]
    except Exception:  # noqa: BLE001 — unknown is recorded as unknown, and an Undo then refuses
        return ""
    return json.dumps(left)


def left_as(wid: str) -> dict | None:
    """What a finished setup left behind (`_left_as`), or None: not finished, or recorded before
    it was kept, or unreadable. ``{"automation_id", "revision", "template": (id, updated_at) |
    None}``. Blocking; read by HQ's Undo of a setup (`ask_workflows`)."""
    try:
        wf = store.get(wid)
        step = store.steps(wid).get("enable") or {}
        got = json.loads(step.get("ref") or "")
    except (store.StoreError, sqlite3.Error, OSError, ValueError):
        return None
    if wf["state"] != "ready" or not wf.get("automation_id") or step.get("state") != "done":
        return None
    rev = got.get("revision") if isinstance(got, dict) else None
    if not isinstance(rev, int) or isinstance(rev, bool):
        return None
    tpl = got.get("template")
    if tpl is not None and not (
        isinstance(tpl, list)
        and len(tpl) == 2
        and isinstance(tpl[0], str)
        and isinstance(tpl[1], int | float)
        and not isinstance(tpl[1], bool)
    ):
        return None
    return {
        "automation_id": wf["automation_id"],
        "revision": rev,
        "template": (tpl[0], float(tpl[1])) if tpl else None,
    }


def by_hq(wf: dict) -> bool:
    """Whether HQ sent this setup itself (#2792): its request id is HQ's own."""
    return str(wf.get("request_id") or "").startswith(HQ_REQUEST_PREFIX)


def _made_from(wf: dict) -> dict:
    """What the automation's row says about where it came from (`automations.made_from`). ``by``
    is ``"hq"`` for a setup HQ sent itself (#2792) and absent for the Commander's own."""
    return {
        "kind": "workflow_gallery",
        "item": wf["definition_id"],
        "title": wf["title"],
        "item_digest": wf["definition_digest"],
        "install": wf["id"],
        "at": wf["created_at"],
        **({"by": "hq"} if by_hq(wf) else {}),
    }


def _config_digest(row: dict) -> str:
    return _digest(row.get("config"))


class _SkillRefused(Exception):
    pass


#: How much of a refusal a setup keeps as its `error`.
ERROR_MAX = 300
#: The areas a setup's stored `error` may be a message of (#2614 L2 F): what the install's own
#: steps raise. Not `errorsSessions`' projects and folders: they quote a folder path, and an
#: answer HQ filled in (`ask_workflows`) can supply one. Not `errorsLibrary.specialists` either:
#: a setup stores a refused specialist only inside ``install.specialistRefused`` (`_steps`), and
#: read on its own a leading-value sentence of it (``{field} is required``) would swallow that
#: frame; it is read back as that frame's detail (:data:`_NESTED`).
_ERROR_IDS = (
    "errorsWorkflows.install.",
    "errorsWorkflows.store.",
    "errorsAutomations.config.",
    "errorsAutomations.store.",
    "errorsAutomations.runner.",
    "errorsAutomations.route.",
    "errorsLibrary.templates.",
)
#: Never read back: a frame of a leading value and a word or two (``{what}: {e}``) fits any
#: sentence with that word in it, ours from another area or none of ours, so what it caught
#: would be read as ours. Those stay the English they were stored as.
_FRAMES = frozenset(
    {
        "errorsAutomations.config.forWhat",
        "errorsAutomations.config.needs",
        "errorsAutomations.config.doesTake",
    }
)
#: The only arguments read back as sentences of ours (#2614 L2 F): a refused specialist's
#: detail (`specialists.DraftRefused`, whose ``errorsLibrary.specialists`` sentence a setup
#: stores inside ``install.specialistRefused``) and the reason a specialist can't be used
#: (`automation_runner._check_specialist`, whose one sentence is the pin's "version no longer
#: exists"). Every other argument (a name, a folder, a skill or template id, a count) is data and
#: stays the literal text it was written with, even when it reads like one of our sentences.
_NESTED = {
    ("errorsWorkflows.install.specialistRefused", "detail"): ("errorsLibrary.specialists.",),
    ("errorsAutomations.runner.specialistUnusable", "why"): (
        "errorsAutomations.config.specialistVersionGone",
    ),
}
_READ_IDS: tuple[str, ...] = ()


def _read_ids() -> tuple[str, ...]:
    """Every id under :data:`_ERROR_IDS` but the frames, each its own prefix (read once)."""
    global _READ_IDS
    if not _READ_IDS:
        from .. import i18n

        _READ_IDS = tuple(
            mid
            for mid in sorted(i18n._default().messages(i18n.SOURCE))
            if mid.startswith(_ERROR_IDS) and mid not in _FRAMES
        )
    return _READ_IDS


def shown_error(wf: dict) -> object:
    """A setup's stored `error` as the message of ours it is, rendered in the reader's language by
    the route; the stored row keeps its English (T2). A refusal cut at :data:`ERROR_MAX` stays
    plain: a cut sentence is not the one its message renders. The frames :data:`_NESTED` declares
    are tried first: read among the rest, a leading-value sentence of another area
    (``{key} is required``) would swallow the frame and the sentence inside it."""
    text = wf.get("error")
    if not isinstance(text, str) or len(text) >= ERROR_MAX:
        return text
    got = error_text.recognize(text, *(prefix for prefix, _arg in _NESTED), nested=_NESTED)
    if got is not text:
        return got
    return error_text.recognize(text, *_read_ids(), nested=_NESTED)


def _confirmed_from(step: dict | None, defn: manifest.Definition) -> dict[str, str]:
    """The skill revisions this install was confirmed with (`install` wrote them on the
    specialist step's intent). Without a readable record only the bundled content is accepted:
    the one outcome every confirmation of a new specialist allows."""
    try:
        got = json.loads((step or {}).get("ref") or "")
    except ValueError:
        got = None
    if isinstance(got, dict) and all(isinstance(v, str) and v for v in got.values()):
        return got
    return {k: _bundled_revision(text) for k, text in defn.specialist["skills"]}


def _check_adopted(found: dict, confirmed: dict[str, str]) -> None:
    """A specialist this install did not make (an earlier setup's, or one that won a concurrent
    create) is used only when it pins exactly the skills the operator read."""
    pinned = {
        k["id"]: str(k.get("revision") or "")
        for k in (found.get("current") or {}).get("skills") or []
    }
    if found.get("archived") or pinned != confirmed:
        raise _SkillRefused(
            said(
                "the specialist or its skills changed since you confirmed this setup; review it "
                "again",
                "errorsWorkflows.install.skillsChanged",
            )
        )


def _check_skills(have: dict[str, str], confirmed: dict[str, str], *, absent_ok: bool) -> None:
    """Refuse when a skill the specialist would pin is not the content the operator confirmed."""
    for skid, revision in confirmed.items():
        if skid not in have:
            if absent_ok:
                continue
            raise _SkillRefused(
                said(
                    f"the skill {skid} is no longer in your Library; set it up again",
                    "errorsWorkflows.install.skillGone",
                    skill=str(skid),
                )
            )
        if have[skid] != revision:
            raise _SkillRefused(
                said(
                    f"the skill {skid} in your Library changed since you confirmed this setup; "
                    "review it again",
                    "errorsWorkflows.install.skillChanged",
                    skill=str(skid),
                )
            )


def _create_skill(skill_id: str, text: str) -> None:
    """Add one bundled skill to the Library. An id that exists is left exactly as it is."""
    from ..gallery import contract, library
    from ..playbooks import store as pstore

    try:
        library.create_skill(skill_id, {"SKILL.md": text})
    except pstore.Conflict:
        return  # made between the look and the write: the Library's copy is used
    except (contract.GalleryError, pstore.StoreError, OSError) as e:
        raise _SkillRefused(
            said_around(
                f"the skill {skill_id} could not be added: {e}",
                "errorsWorkflows.install.skillNotAdded",
                "e",
                e,
                skill=str(skill_id),
            )
        ) from None


def _steps(wid: str) -> dict:
    """Advance the install through enablement. The caller holds the operation's lock. A refusal
    leaves the workflow ``partial`` with its reason; whatever already exists stays and is adopted
    by the next attempt."""
    wf = store.get(wid)
    if wf["state"] == "removed":
        raise WorkflowError(
            said("this workflow was removed", "errorsWorkflows.install.removed"), 409
        )
    if wf["state"] == "ready":
        return wf
    wf = store.update(wid, state="installing", error="")
    defn = manifest.get(wf["definition_id"])
    try:
        if defn is None:
            raise WorkflowError(
                said(
                    brand.named("this {product} no longer ships that workflow"),
                    "errorsWorkflows.install.noLongerShipped",
                    product=brand.current().name,
                ),
                409,
            )
        journal = store.steps(wid)
        r = _routes()

        folder = wf["folder"]
        own = bool(wf["root"])
        mission = defn.mission is not None
        if mission:
            # Nothing is made but the automation: the playbook, its project and the team exist.
            for step in ("folder", "project", "template", "skill", "specialist"):
                store.skip(wid, step)
        elif not own:
            # A folder the operator chose: no folder and no project is created. It is checked
            # again here, because it may have moved since the preview.
            ok, why = automation_runner.folder_ok(folder)
            if not ok:
                raise WorkflowError(why, 409)
            for step in ("folder", "project"):
                store.skip(wid, step)

        # 1. The folder. Its name carries the install's suffix, so it is this install's own.
        if own and journal.get("folder", {}).get("state") != "done":
            if "folder" not in journal:
                if os.path.lexists(folder):
                    # `create_project_dir` would reuse it. Without this install's intent row,
                    # nothing says the folder is ours.
                    raise WorkflowError(
                        said(
                            "a folder with this workflow's name already exists; start the setup "
                            "again",
                            "errorsWorkflows.install.folderExists",
                        ),
                        409,
                    )
                store.intend(wid, "folder")
            made = project_dirs.create_project_dir(wf["root"], os.path.basename(folder))
            _crash_point("folder:created")
            if made != folder:
                raise WorkflowError(
                    said(
                        "the projects folder moved during setup",
                        "errorsWorkflows.install.projectsMoved",
                    ),
                    409,
                )
            store.done(wid, "folder", folder)

        # 2. The project: found again by its folder (a folder has at most one project).
        if own and journal.get("project", {}).get("state") != "done":
            store.intend(wid, "project")
            pid = _find_project(folder)
            if pid is None:
                pid = projects.create(defn.title, default_folder=folder).id
            _crash_point("project:created")
            wf = store.update(wid, project_id=pid)
            store.done(wid, "project", pid)

        # 2b. The instructions, as a prompt template (#2653): found again by the id this install
        # chose for it. An install begun before then keeps its text on the automation.
        if mission:
            pass
        elif not _uses_template(wf):
            store.skip(wid, "template")
        elif journal.get("template", {}).get("state") != "done":
            tid = template_id(wid)
            store.intend(wid, "template")
            try:
                tstore.get_template(tid)
            except tstore.TemplateNotFound:
                tstore.create_template(_wf_template(wf, defn), tid=tid)
            _crash_point("template:created")
            store.done(wid, "template", tid)

        # 2c. The specialist the operator confirmed, and the skills it brings (#2653). Both are
        # found again by id: the specialist's is derived from the item and the agent, a skill's
        # is its own. A skill id the Library already holds is used as it is, never overwritten.
        sid = wf.get("specialist") or ""
        if mission:
            pass
        elif not sid or defn.specialist is None:
            for step in ("skill", "specialist"):
                store.skip(wid, step)
        elif journal.get("specialist", {}).get("state") != "done":
            confirmed = _confirmed_from(journal.get("specialist"), defn)
            try:
                found = sstore.get(sid)
                exists = True
            except sstore.NotFound:
                exists = False
            if exists:
                _check_adopted(found, confirmed)
            if not exists:
                if journal.get("skill", {}).get("state") != "done":
                    store.intend(wid, "skill")
                    have = specialists.library_revisions()
                    _check_skills(have, confirmed, absent_ok=True)
                    made = []
                    for skid, text in defn.specialist["skills"]:
                        if skid not in have:
                            _create_skill(skid, text)
                            made.append(skid)
                    _crash_point("skill:created")
                    # The ref names the skills THIS install added; a reused one is not in it.
                    store.done(wid, "skill", ",".join(made))
                store.intend(wid, "specialist")
                revisions = specialists.library_revisions()
                # Again, right before the specialist pins them: `_create_skill` leaves an id that
                # appeared meanwhile as it is, and a skill can be edited at any time.
                _check_skills(revisions, confirmed, absent_ok=False)
                draft = specialists.check_draft(
                    {
                        "title": defn.specialist["title"],
                        "summary": defn.specialist["summary"],
                        "skills": [
                            {"id": k, "revision": revisions.get(k, "")}
                            for k, _ in defn.specialist["skills"]
                        ],
                        "engine": wf["engine"],
                        "model": None,
                        "effort": None,
                        "capacity": defn.specialist["capacity"],
                    },
                    library=revisions,
                )
                try:
                    sstore.create(draft, sid=sid)
                except sstore.StoreError as e:
                    if e.status != 409:
                        raise
                    # Another setup of this item made it meanwhile: used under the same check
                    # as one found before (review 9906), never because the create lost.
                    _check_adopted(sstore.get(sid), confirmed)
            else:
                if "skill" not in journal:
                    store.skip(wid, "skill")
                store.intend(wid, "specialist")
            _crash_point("specialist:created")
            store.done(wid, "specialist", sid)

        # 3. The automation: found again by the id this install chose for it.
        if journal.get("automation", {}).get("state") != "done":
            store.intend(wid, "automation")
            row = _own_automation(wf)
            if row is None:
                made = r._create(
                    _wf_body(wf, defn),
                    aid=automation_id(wid),
                    made_from=_made_from(wf) if _uses_template(wf) else None,
                )
                row = automations_store.get(made["id"])
            _crash_point("automation:created")
            wf = store.update(wid, automation_id=row["id"], config_digest=_config_digest(row))
            store.done(wid, "automation", row["id"])

        # 4. Enabled, under the consent the operator gave for exactly this scope.
        if journal.get("enable", {}).get("state") != "done":
            store.intend(wid, "enable")
            row = automations_store.get(wf["automation_id"])
            if not row["enabled"]:
                r._enable(
                    row["id"],
                    {
                        "revision": row["revision"],
                        "consent": True,
                        "scope_digest": wf["scope_digest"],
                    },
                )
            _crash_point("enable:done")
            store.done(wid, "enable", _left_as(wf, mission))
    except (
        WorkflowError,
        model.AutomationError,
        automations_store.StoreError,
        projects.ProjectError,
        project_dirs.ProjectDirError,
        tstore.TemplateError,
        tstore.TemplateConflict,
        tstore.TemplateStoreUnsupported,
        sstore.StoreError,
    ) as e:
        # A template library this build can't read is a reason too, never a setup left
        # "installing" with nothing said.
        return store.update(wid, state="partial", error=str(e)[:ERROR_MAX])
    except specialists.DraftRefused as e:
        said_e = error_text.said_with(
            f"the specialist: {e.detail}",
            "errorsWorkflows.install.specialistRefused",
            "detail",
            e.detail,
        )
        return store.update(wid, state="partial", error=str(said_e)[:ERROR_MAX])
    except _SkillRefused as e:
        return store.update(wid, state="partial", error=str(e)[:ERROR_MAX])
    if not wf["run_now"]:
        return store.update(wid, state="ready")
    return store.get(wid)


async def _first_run(wid: str, registry) -> dict:
    """Launch the first run, at most once per install. The caller holds the operation's lock."""
    wf = await asyncio.to_thread(store.get, wid)
    journal = await asyncio.to_thread(store.steps, wid)
    st = journal.get("first_run")
    if st is None or st["state"] != "done":
        if st is not None:
            # An earlier worker meant to launch and recorded no outcome. Did it launch?
            runs = await asyncio.to_thread(
                automations_store.runs_since, wf["automation_id"], st["intent_at"] - 1
            )
            manual = [x for x in runs if x["trigger"] == "manual"]
            if manual:
                state, ref = "started", manual[-1]["id"]
            else:
                state, ref = "uncertain", ""
        else:
            await asyncio.to_thread(store.intend, wid, "first_run")
            _crash_point("first_run:intent")
            try:
                run = await automation_runner.run_now(wf["automation_id"], registry=registry)
                state, ref = "started", run["id"]
            except automation_runner.RunRefused as e:
                state, ref = "refused", e.detail[:200]
            except automations_store.StoreError as e:
                state, ref = "refused", str(e)[:200]
            _crash_point("first_run:launched")
        await asyncio.to_thread(store.done, wid, "first_run", ref)
        await asyncio.to_thread(
            lambda: store.update(
                wid, first_run=state, first_run_id=ref if state == "started" else None
            )
        )
    return await asyncio.to_thread(lambda: store.update(wid, state="ready"))


#: Operations in flight. An operation is its own task, never the request's: a client that goes
#: away cancels its request, not the install it started.
_OPERATIONS: set[asyncio.Task] = set()


async def _operate(wid: str, registry) -> bool:
    """One worker's turn at the install. False when another worker holds the operation.

    The lock is taken with no await between taking it and owning it, and it is released only
    when the work under it has actually stopped: `_steps` runs in a thread that a cancellation
    does not stop, so a cancelled operation hands the lock to that thread's completion instead of
    releasing it under a worker that is still creating things."""
    fd = _try_lock(wid)
    if fd is None:
        return False
    steps = asyncio.ensure_future(asyncio.to_thread(_steps, wid))
    try:
        wf = await asyncio.shield(steps)
        if wf["state"] == "installing" and wf["run_now"]:
            await _first_run(wid, registry)
    except BaseException:
        if not steps.done():
            held, fd = fd, None
            steps.add_done_callback(lambda _f: os.close(held))
        raise
    finally:
        if fd is not None:
            os.close(fd)
    return True


async def advance(wid: str, registry) -> dict:
    """Run the install as far as it goes. While another worker holds the operation it creates
    nothing and reports ``in_progress``."""
    task = asyncio.ensure_future(_operate(wid, registry))
    _OPERATIONS.add(task)
    task.add_done_callback(_OPERATIONS.discard)
    ran = await asyncio.shield(task)
    out = await asyncio.to_thread(one, wid)
    return out if ran else {**out, "in_progress": True}


async def install(body: dict, registry) -> dict:
    res = await asyncio.to_thread(_resolve, body)
    if res["needs"]:
        raise WorkflowError(
            said("this workflow can't be set up yet", "errorsWorkflows.install.notYet"),
            409,
            preview=_preview_public(res),
        )
    if body.get("consent") is not True or body.get("bound_digest") != res["bound_digest"]:
        raise WorkflowError(
            said(
                "what this workflow would do changed since you read it — review it again",
                "errorsWorkflows.install.changedReview",
            ),
            409,
            preview=_preview_public(res),
        )
    defn = res["definition"]
    try:
        wf, _created = await asyncio.to_thread(
            store.begin,
            {
                "id": res["id"],
                "request_id": res["request_id"],
                "inputs_digest": res["inputs_digest"],
                "definition_id": defn.id,
                "definition_digest": defn.digest,
                "title": defn.title,
                "answers": res["answers"],
                # None kept (#2653): the text is the prompt template the install creates.
                "instructions": "",
                "engine": res["engine"],
                "limits": {
                    k: v
                    for k, v in defn.limits.items()
                    if defn.mission is None or k != "max_run_minutes"
                },
                "run_now": res["run_now"],
                "root": res["root"],
                "folder": res["folder"],
                "scope_digest": res["scope_digest"],
                "specialist": (_carried(res["specialist"]) or {}).get("specialist_id", ""),
                # A mission item runs in a project that exists; nothing else has one yet.
                "project_id": res.get("project_id"),
            },
        )
        if _carried(res["specialist"]) is not None:
            confirmed = _confirmed_skills(res["specialist"])
            # The digest above just matched, so these ARE what the operator read. Kept on the
            # specialist step's intent; a later call finds the intent and changes nothing.
            await asyncio.to_thread(
                store.intend, wf["id"], "specialist", ref=json.dumps(confirmed, sort_keys=True)
            )
    except store.StoreError as e:
        raise WorkflowError(error_text.of(e), e.status) from None
    return await advance(wf["id"], registry)


async def continue_install(wid: str, registry) -> dict:
    wf = await asyncio.to_thread(store.get, wid)
    if wf["state"] == "removed":
        raise WorkflowError(
            said("this workflow was removed", "errorsWorkflows.install.removed"), 409
        )
    return await advance(wid, registry)


# ---- the public shape ----------------------------------------------------------------------------

_STEP_LABELS = {
    "folder": "Project folder",
    "project": "Project",
    "template": "Prompt template",
    "skill": "Skill",
    "specialist": "Specialist",
    "automation": "Automation",
    "enable": "Schedule switched on",
    "first_run": "First run",
}


def _parts(wf: dict, journal: dict) -> list[dict]:
    out = []
    for step in store.STEPS:
        if step == "first_run" and not wf["run_now"]:
            continue
        if step == "template" and not _uses_template(wf):
            continue
        if step in ("skill", "specialist") and not wf.get("specialist"):
            continue
        st = journal.get(step)
        if st and st["state"] == "skipped":
            state = "skipped"
        else:
            state = "done" if st and st["state"] == "done" else "started" if st else "todo"
        out.append({"step": step, "label": _STEP_LABELS[step], "state": state})
    return out


def _drift(wf: dict, row: dict | None, defn: manifest.Definition | None) -> dict | None:
    if row is None:
        return {
            "part": "automation",
            "detail": said(MISSING, "errorsWorkflows.install.automationDeleted"),
            "missing": True,
            "confirm": False,
        }
    if row.get("config") is None:
        return {
            "part": "automation",
            "detail": said(
                "Its automation's settings can't be read.",
                "errorsWorkflows.install.driftUnreadable",
            ),
            "missing": True,
            "confirm": False,
        }
    changed = _config_digest(row) != wf["config_digest"]
    if not changed and not row["needs_reapproval"]:
        return None
    part = "automation"
    if defn is not None and defn.mission is None:
        want = _wf_body(wf, defn, row=row)
        cfg = row["config"]
        if cfg["trigger"].get("cadence") != want["trigger"]["cadence"]:
            part = "schedule"
        elif cfg["action"].get("message") != want["action"]["message"]:
            part = "instructions"
    out = {
        "part": part,
        "detail": said(
            f"Its {part} was edited in Workflows → Automations.",
            "errorsWorkflows.install.driftEdited",
            part=part,
        ),
        "missing": False,
        # A waiting re-approval pauses new runs until the operator confirms the current scope.
        "confirm": bool(row["needs_reapproval"]),
    }
    r = _routes()
    with contextlib.suppress(model.PinsUnavailable, model.AutomationError):
        scope = model.scope_of(row["config"], model.compute_pins(row["config"]))
        out["lines"] = r.scope_lines(scope, row["config"])
        out["scope_digest"] = r.scope_digest(scope)
    return out


def _status(wf: dict, row: dict | None, drift: dict | None) -> str:
    if wf["state"] != "ready":
        return "setup_unfinished"
    if row is None or row.get("config") is None:
        return "missing"
    if row["needs_reapproval"]:
        return "needs_confirm"
    if not row["enabled"]:
        return "off"
    if row["paused"]:
        return "paused"
    if row["consecutive_failures"]:
        return "failing"
    return "changed" if drift else "on"


def _next_run(row: dict | None, now: float) -> float | None:
    if row is None or not row.get("config") or not row["enabled"] or row["paused"]:
        return None
    with contextlib.suppress(Exception):  # a schedule this build can't read has no next run
        nxt = model.next_slot(row["config"]["trigger"], max(now, float(row["active_since"] or 0)))
        return nxt[1] if nxt else None
    return None


#: The run steps the close sweep writes about a tool request nobody answered (#2466): the first
#: time it saw the request, and the refusal after `REQUEST_DECLINE_AFTER_S`.
_REQUEST_STEPS = ("request_waiting", "request_declined", "request_not_refused", "request_settled")
_STATE_STEPS = (*_REQUEST_STEPS, automation_runner.BRIEF_FAILED)


def _run_states(runs: list[dict]) -> dict[str, dict]:
    """What each of these runs is doing beyond its outcome, from a fixed number of reads: whether
    its session is still open, whether it waits on a tool request NOW or was refused one, and
    whether the duration sweep stopped it. A run's outcome is ``ok`` from the moment its session
    was briefed, so the outcome alone cannot tell a run in progress from a finished one, or a run
    that produced nothing because it was refused a tool.

    The request steps are append-only, so a request "waits" only while it has no later outcome
    (`automation_runner.request_waits`; the close sweep records the answer it observes), only
    while the session is open, and never once the run was stopped: a confirmed stop is final."""
    ids = [r["id"] for r in runs]
    if not ids:
        return {}
    try:
        open_ids = {r["id"] for r in automations_store.runs_to_close(run_ids=ids)}
        steps = automations_store.run_steps(ids, _STATE_STEPS)
        stops = store.stop_details(ids)
    except Exception:  # noqa: BLE001 — a result line is never worth failing the list over
        return {}
    out = {}
    for rid in ids:
        asked, refused = automation_runner.request_waits(steps.get(rid, []))
        stopped = stops.get(rid, "")
        if asked is not None and rid in open_ids and not stopped:
            request, at = "asked", asked
        elif refused is not None:
            request, at = "refused", refused
        else:
            request, at = None, None
        failed = [s for s in steps.get(rid, []) if s["step"] == automation_runner.BRIEF_FAILED]
        out[rid] = {
            "open": rid in open_ids,
            "request": request,
            "request_at": at,
            "stopped": stopped,
            # The agent stopped with an error before finishing: what it said, or None.
            "failed": failed[-1]["detail"] if failed else None,
        }
    return out


def _result(run: dict | None, notes: dict, artifacts: dict, states: dict) -> dict | None:
    if run is None:
        return None
    state = states.get(run["id"]) or {}
    out = {
        "run_id": run["id"],
        "at": run["created_at"],
        "result_class": run["result_class"],
        "reason": run["reason"] or "",
        "session_key": run["session_key"],
        "result": None,
        # Its session is still open: the run is in progress (or waits on a request).
        "open": bool(state.get("open")),
        # "asked": it asked to use a tool (at `request_at`); a request nobody answers within
        # `request_wait_minutes` is refused. "refused": one was, and its turn was stopped.
        "request": state.get("request"),
        "request_at": state.get("request_at"),
        "request_wait_minutes": int(automation_runner.REQUEST_DECLINE_AFTER_S // 60),
        # Why the duration sweep stopped it ("stopped after 45 minutes"), or "".
        "stopped": state.get("stopped") or "",
        # Its agent stopped with an error before finishing the task (a usage limit, a lost
        # sign-in): what its client said, as one line of untrusted text ("" when it said
        # nothing), or None when that did not happen.
        "agent_error": state.get("failed"),
    }
    key = run["session_key"]
    if run["result_class"] != "ok" or not key:
        return out
    note = notes.get(key)
    if note and note.get("state") == "done":
        out["result"] = {"kind": "report", "text": str(note.get("summary") or "")[:300]}
    art = artifacts.get(key)
    if art is not None:
        out["artifact"] = {"id": art.get("id"), "title": str(art.get("title") or "")[:200]}
        if out["result"] is None:
            out["result"] = {"kind": "artifact", "text": out["artifact"]["title"]}
    return out


def _public(
    wf: dict,
    row: dict | None,
    run: dict | None,
    notes: dict,
    artifacts: dict,
    states: dict,
    *,
    now: float,
    detail: bool = False,
) -> dict:
    defn = manifest.get(wf["definition_id"])
    drift = _drift(wf, row, defn) if wf["state"] == "ready" else None
    out = {
        "id": wf["id"],
        "definition_id": wf["definition_id"],
        "title": wf["title"],
        "state": wf["state"],
        "status": _status(wf, row, drift),
        "error": shown_error(wf),
        "engine": wf["engine"],
        "project_id": wf["project_id"],
        "automation_id": wf["automation_id"] if row is not None else None,
        # The prompt template its instructions are (#2653); null for an install from before.
        "template_id": template_id(wf["id"])
        if (_uses_template(wf) and not (defn and defn.mission)) or _sends_template(wf, row)
        else None,
        # #2653 C: handed over to its automation. A page then opens the automation, and every
        # change through this record is refused with where to make it instead.
        "migrated": bool(wf.get("migrated_at")),
        "folder": wf["folder"],
        # Where its own files are when it shares its folder (relative to it); null otherwise.
        "files": _files_of(wf) or None,
        "trigger": row["config"]["trigger"] if row and row.get("config") else None,
        "paused_reason": (row or {}).get("paused_reason") or "",
        "next_run_at": _next_run(row, now),
        "first_run": wf["first_run"],
        "latest": _result(run, notes, artifacts, states),
        "drift": drift,
        "limits": wf["limits"],
        "created_at": wf["created_at"],
    }
    if detail:
        # A template-backed install's answers are read from its automation (#2653): the record's
        # copy is what was typed at setup, and the automation's editor may have moved on.
        if _uses_template(wf) and not (defn and defn.mission):
            now_answers = _answers_now(wf, row, defn)
        elif row is not None and row.get("config") and not _form_fits(row["config"]):
            # Another kind of automation than the form writes (a mission item's playbook run, or
            # one changed in its own editor): that editor changes it.
            now_answers = None
        else:
            now_answers = wf["answers"]
        out["answers"] = wf["answers"] if now_answers is None else now_answers
        out["change_here"] = now_answers is not None
        out["definition"] = defn.public() if defn else None
        out["parts"] = _parts(wf, store.steps(wf["id"]))
        out["in_progress"] = wf["state"] == "installing" and _held(wf["id"])
    return out


def _sends_template(wf: dict, row: dict | None) -> bool:
    """Whether the automation sends this install's own prompt template: true for an older
    install after its text was moved into one, whose record still keeps the text."""
    action = ((row or {}).get("config") or {}).get("action") or {}
    message = action.get("message") if isinstance(action, dict) else None
    return isinstance(message, dict) and message.get("template_id") == template_id(wf["id"])


def _artifacts_by_session(keys: list[str]) -> dict[str, dict]:
    """The newest artifact per session, from ONE list call."""
    if not keys:
        return {}
    out: dict[str, dict] = {}
    try:
        from .. import artifact_store

        page = artifact_store.list_artifacts(owner=tuple(keys), limit=200)
    except Exception:  # noqa: BLE001 — a result line is never worth failing the list over
        return {}
    for item in page.get("items") or []:  # newest first
        for key in (item.get("session_key"), item.get("phys_key")):
            if key in keys and key not in out:
                out[key] = item
    return out


def _notes() -> dict:
    try:
        from .. import agent_reports

        return agent_reports.latest_notes()
    except Exception:  # noqa: BLE001 — as above
        return {}


def list_all() -> dict:
    """Every installed workflow with its schedule and latest result. A fixed number of reads,
    whatever the number of workflows: no transcript and no run history is read per row (what a
    run waits on comes from three batched reads, `_run_states`)."""
    now = time.time()
    wfs = store.list_installed()
    aids = [w["automation_id"] for w in wfs if w["automation_id"]]
    rows = {r["id"]: r for r in automations_store.list_all(aids=aids)}
    runs = automations_store.last_runs(list(rows))
    keys = [r["session_key"] for r in runs.values() if r["session_key"]]
    notes, arts = _notes(), _artifacts_by_session(keys)
    states = _run_states(list(runs.values()))
    return {
        "workflows": [
            _public(
                w,
                rows.get(w["automation_id"]),
                runs.get(w["automation_id"]),
                notes,
                arts,
                states,
                now=now,
            )
            for w in wfs
        ]
    }


def one(wid: str) -> dict:
    wf = store.get(wid)
    row = None
    if wf["automation_id"]:
        try:
            row = automations_store.get(wf["automation_id"])
        except automations_store.NotFound:
            row = None  # deleted: the one case the page says so
        except automations_store.StoreError as e:
            # Not readable right now is not "deleted": the page shows an error with Retry.
            raise WorkflowError(
                said(
                    "its automation can’t be read right now",
                    "errorsWorkflows.install.automationUnreadable",
                ),
                e.status,
            ) from None
    run = automations_store.last_run(row["id"]) if row else None
    keys = [run["session_key"]] if run and run["session_key"] else []
    return _public(
        wf,
        row,
        run,
        _notes(),
        _artifacts_by_session(keys),
        _run_states([run] if run else []),
        now=time.time(),
        detail=True,
    )


# ---- change, confirm, pause, run, remove ---------------------------------------------------------


#: Said when an install's Change form can no longer show its automation (#2653).
EDIT_THERE = (
    "It was changed in its own editors and no longer fits this form. Change it in "
    "Workflows → Automations and Library → Prompt Templates."
)


def _schedule_answer(trigger: dict) -> str | None:
    """The schedule answer a cadence reads as, or None for one the form cannot show."""
    if trigger.get("kind") != "schedule":
        return None
    c = trigger.get("cadence") or {}
    if c.get("kind") == "daily" and isinstance(c.get("time"), str):
        return f"daily {c['time']}"
    if c.get("kind") == "weekly" and isinstance(c.get("time"), str):
        days = c.get("days") or []
        return f"weekly {days[0]} {c['time']}" if len(days) == 1 else None
    if c.get("kind") == "interval" and c.get("every") == 1 and c.get("unit") == "hours":
        return "hourly"
    return None


def _form_fits(config: dict | None) -> bool:
    """Whether the Change form can write into this automation without replacing what it does: a
    session started on a schedule is all the form knows. Another action kind (Tell HQ, send to a
    session, a playbook) or another trigger kind is changed in the automation's own editor."""
    if not config:
        return False
    action, trigger = config.get("action") or {}, config.get("trigger") or {}
    return action.get("kind") == "start_session" and trigger.get("kind") == "schedule"


def _answers_now(wf: dict, row: dict | None, defn: manifest.Definition | None) -> dict | None:
    """The answers the AUTOMATION holds now, read back from its values and schedule (#2653).

    A template-backed install keeps its answers on the automation, where the operator edits them;
    the record's copy is only what was typed at setup. None when the automation no longer maps to
    this workflow's form: another template, a schedule the form cannot show, or a value the form
    could not have written."""
    if row is None or defn is None or not _form_fits(row.get("config")):
        return None
    config = row["config"]
    msg = config["action"].get("message") or {}
    if msg.get("template_id") != template_id(wf["id"]) or msg.get("from_delivery"):
        return None
    values = msg.get("values") or {}
    raw: dict = {}
    for q in defn.questions:
        if q.type == "schedule":
            when = _schedule_answer(config["trigger"])
            if when is None:
                return None
            raw[q.name] = when
            continue
        value = values.get(q.name, "")
        if q.type == "lines":
            lines = value.split("\n") if value else []
            if any(not ln.startswith("- ") for ln in lines):
                return None
            raw[q.name] = [ln[2:] for ln in lines]
        else:
            raw[q.name] = value
    if set(values) - {q.name for q in defn.questions}:
        return None
    try:
        answers = manifest.resolve_answers(defn, raw)
    except manifest.AnswerError:
        return None
    # Only a set of answers that writes back exactly what is there is "the same thing".
    return answers if _values(defn, answers) == values else None


def _ready(wid: str) -> tuple[dict, dict, manifest.Definition]:
    wf = store.get(wid)
    if wf["state"] != "ready":
        raise WorkflowError(
            said("finish this workflow's setup first", "errorsWorkflows.install.finishSetupFirst"),
            409,
        )
    defn = manifest.get(wf["definition_id"])
    if defn is None:
        raise WorkflowError(
            said(
                brand.named("this {product} no longer ships that workflow"),
                "errorsWorkflows.install.noLongerShipped",
                product=brand.current().name,
            ),
            409,
        )
    try:
        row = automations_store.get(wf["automation_id"])
    except automations_store.StoreError:
        raise WorkflowError(
            said(MISSING, "errorsWorkflows.install.automationDeleted"), 409
        ) from None
    return wf, row, defn


def _proposal(config: dict, built: dict) -> dict:
    """What Change saves: the automation AS IT IS NOW, with only what the answers write replaced:
    the message (its values, for a template-backed install) and the schedule's cadence (#2653).
    Everything else set in the automation's own editor stays: keeping the session open, the
    folder, the engine, the specialist, the time zone. A trigger or action of another kind than
    the form writes is never replaced: it is refused with ``EDIT_THERE`` (409), so a Tell HQ
    automation can never become a session launch through this form."""
    if not _form_fits(config):
        raise WorkflowError(said(EDIT_THERE, "errorsWorkflows.install.editThere"), 409)
    trigger = copy.deepcopy(config["trigger"])
    trigger["cadence"] = built["trigger"]["cadence"]
    action = copy.deepcopy(config["action"])
    if "template_id" in built["action"]["message"]:
        action["message"] = {**action["message"], "values": built["action"]["message"]["values"]}
    else:
        action["message"] = built["action"]["message"]
    return {**copy.deepcopy(config), "trigger": trigger, "action": action}


def _change(wid: str, body: dict) -> dict:
    wf, row, defn = _ready(wid)
    _not_migrated(wf)
    if _uses_template(wf) and _answers_now(wf, row, defn) is None:
        # The automation is the truth (#2653). This form could only overwrite what was done there.
        raise WorkflowError(said(EDIT_THERE, "errorsWorkflows.install.editThere"), 409)
    try:
        answers = manifest.resolve_answers(defn, body.get("answers", {}))
    except manifest.AnswerError as e:
        raise WorkflowError(error_text.of(e), 422) from None
    if _uses_template(wf):
        _fits_values(defn, answers)
    automation = _proposal(row["config"], _wf_body(wf, defn, answers, row))
    _config, _scope_, lines, scope_digest = _scope(automation)
    return {
        "wf": wf,
        "row": row,
        "answers": answers,
        "automation": automation,
        "scope_digest": scope_digest,
        "lines": [*lines, _limit_line(wf["limits"])],
        "bound_digest": _digest(
            wid,
            answers,
            wf["instructions"],
            automation["trigger"],
            automation["action"],
            scope_digest,
            row["revision"],
        ),
    }


def preview_change(wid: str, body: dict) -> dict:
    res = _change(wid, body)
    return {"answers": res["answers"], "lines": res["lines"], "bound_digest": res["bound_digest"]}


def change(wid: str, body: dict) -> dict:
    """New answers. The automation is edited through its own change path, so a change that widens
    what a run may do is consented there, with the scope the operator just read."""
    res = _change(wid, body)
    if body.get("consent") is not True or body.get("bound_digest") != res["bound_digest"]:
        raise WorkflowError(
            said(
                "what this workflow would do changed since you read it — review it again",
                "errorsWorkflows.install.changedReview",
            ),
            409,
            preview={k: res[k] for k in ("answers", "lines", "bound_digest")},
        )
    row, automation = res["row"], res["automation"]
    try:
        _routes()._patch(
            row["id"],
            {
                "revision": row["revision"],
                "trigger": automation["trigger"],
                "action": automation["action"],
                "consent": True,
                "scope_digest": res["scope_digest"],
            },
        )
    except (model.AutomationError, automations_store.StoreError) as e:
        raise WorkflowError(error_text.of(e), getattr(e, "status", 400)) from None
    new = automations_store.get(row["id"])
    store.update(
        wid,
        answers=res["answers"],
        scope_digest=res["scope_digest"],
        config_digest=_config_digest(new),
    )
    return one(wid)


# ---- the hand-over: an install's automation becomes the only thing a page reads (#2653 C) --------


def _schedule_off(e: Exception) -> str:
    """A removal that stopped after switching the schedule off: its reason, in the reader's
    language when it is one of ours that ends without a full stop (#2614 L2 F)."""
    why = error_text.of(e)
    if str.__str__(str(why)) == str(e).rstrip("."):
        return runs_text.said_with(
            f"{str(e).rstrip('.')}. Its schedule is off; choose Remove again in a moment.",
            "errorsWorkflows.install.scheduleOff",
            "why",
            why,
        )
    return said(
        f"{str(e).rstrip('.')}. Its schedule is off; choose Remove again in a moment.",
        "errorsWorkflows.install.scheduleOff",
        why=str(e).rstrip("."),
    )


def gone_to(wf: dict) -> str:
    return said(
        f"“{wf['title']}” is an ordinary automation now: change, pause, run or delete it on "
        "its own page under Workflows → Automations",
        "errorsWorkflows.install.goneTo",
        title=str(wf["title"]),
    )


def _not_migrated(wf: dict) -> None:
    """Refuse a change through the install record once its automation took over. The automation
    is the truth then, and a write from here could only overwrite what was done in its editor."""
    if wf.get("migrated_at"):
        raise WorkflowError(gone_to(wf), 409, automation_id=wf["automation_id"], migrated=True)


def migrate_records() -> int:
    """Hand every ready install over to its automation. Returns how many this call handed over.

    Per install, in this order, each step safe to repeat:

    1. the run's time limit is copied to the automation (`policy.max_run_minutes`) when it has
       none and its action is one the limit is enforced for (an automation since edited to keep
       its session open stays as it is: the limit never applied to it). Before anything is
       marked, so a stop between the steps repeats the copy and the limit is never lost;
    2. the automation is told where it came from (`made_from`, written only when empty);
    3. the record is marked.

    Nothing the automation was approved for changes: the limit and the origin are outside the
    consent scope, so it keeps running on its approved message without a gap. An install whose
    automation is gone or unreadable is left exactly as it is. No row is removed. Blocking."""
    done = 0
    for wf in store.unmigrated():
        aid = wf["automation_id"]
        try:
            row = automations_store.get(aid)
            if row["config"] is None:
                continue
            minutes = (wf["limits"] or {}).get("max_run_minutes")
            if row["config"]["action"].get("kind") != "start_session":
                minutes = None  # a run that is a mission is not stopped by the session sweep
            if isinstance(minutes, int) and not isinstance(minutes, bool):
                # Written without a revision bump: a run that is starting right now checks its
                # automation's revision, and this is not an edit of anything it was approved for.
                automations_store.set_run_limit(aid, minutes)
            _crash_point("migrate:limit")
            automations_store.set_made_from(aid, _made_from(wf))
            _crash_point("migrate:origin")
            after = automations_store.get(aid)
            if after["config"] is None:
                continue  # never marked over settings that can't be read
            store.update(wf["id"], config_digest=_config_digest(after))
            done += 1 if store.mark_migrated(wf["id"]) else 0
        except Exception:  # noqa: BLE001, S112 — one record that can't be handed over never
            continue  # holds up the others; the next pass tries it again, and nothing is half done
    return done


# ---- an older install's text becomes a prompt template (#2653 C) --------------------------------

NOTHING_TO_MOVE = (
    "its message was changed in the automation’s own editor, so there is nothing here to move; "
    "you can save that text as a prompt template there"
)


def _text_template(wf: dict, defn: manifest.Definition) -> tuple[dict, dict]:
    """``(template, values)`` for an install that carries its own instruction text: THAT text
    with its slots, and the saved answers as the automation's values, so the message a run gets
    afterwards is the one it got before, word for word.

    Both come from the SAVED text and the SAVED answers, never from today's questions (review
    9945): a slot the definition no longer asks about keeps its answer, under its name as its
    label. A slot is written as the template's token, without the spaces the old renderer
    allowed (`_template` does the same). A slot with no answer is an optional field whose
    default is what the old renderer wrote for it."""
    template = _template(defn, _files_of(wf))
    body = manifest.SLOT_RE.sub(lambda m: "{{" + m.group(1) + "}}", wf["instructions"])
    if _files_of(wf):
        body += _SHARED_FOLDER.format(files=_files_of(wf))
    known = {f["name"]: f for f in template["fields"]}
    names = list(dict.fromkeys(manifest.SLOT_RE.findall(wf["instructions"])))
    answers = wf["answers"] if isinstance(wf["answers"], dict) else {}
    values, fields = {}, []
    for n in names:
        value = answers.get(n)
        if isinstance(value, list):
            value = "\n".join(f"- {v}" for v in value)
        label = (known.get(n) or {}).get("label") or n
        if value and isinstance(value, str):
            values[n] = value
            fields.append({"name": n, "label": label, "required": False, "default": ""})
        else:
            fields.append({"name": n, "label": label, "required": False, "default": NOT_GIVEN})
    return {**template, "body": body, "fields": fields}, values


def _same_message(template: dict, values: dict, was: object) -> bool:
    """Whether the template with these values reads exactly as the message the automation sends
    now. Checked before anything is written: a move that would change one word is refused."""
    from .. import template_send

    filled = {f["name"]: values.get(f["name"], f["default"]) for f in template["fields"]}
    text = template_send.substitute(template["body"], template["fields"], filled)
    return isinstance(was, dict) and was.get("text") == text


def _move(wid: str) -> dict:
    """What moving an older install's instructions into a prompt template would do. Writes
    nothing. ``done`` when the automation already sends this install's template."""
    wf, row, defn = _ready(wid)
    tid = template_id(wid)
    config = row["config"]
    if config is None or config["action"]["kind"] != "start_session":
        raise WorkflowError(
            said(
                "its automation’s settings can’t be read",
                "errorsWorkflows.install.settingsUnreadable",
            ),
            409,
        )
    message = config["action"].get("message") or {}
    if message.get("template_id") == tid:
        return {"wf": wf, "row": row, "done": True}
    if _uses_template(wf):
        raise WorkflowError(
            said(
                "its instructions are a prompt template already",
                "errorsWorkflows.install.alreadyTemplate",
            ),
            409,
        )
    if message != _wf_body(wf, defn, row=row)["action"]["message"]:
        raise WorkflowError(
            said(
                NOTHING_TO_MOVE[:1].upper() + NOTHING_TO_MOVE[1:],
                "errorsWorkflows.install.nothingToMove",
            ),
            409,
        )
    template, values = _text_template(wf, defn)
    if not _same_message(template, values, message):
        raise WorkflowError(
            said(
                "its instructions can’t be moved without changing what a run is told; nothing was "
                "changed",
                "errorsWorkflows.install.cannotMove",
            ),
            409,
        )
    # Everything else is the automation as it is now: only its message changes.
    automation = {
        "name": config["name"],
        "trigger": config["trigger"],
        "action": {**config["action"], "message": {"template_id": tid, "values": values}},
        "policy": config["policy"],
    }
    _config, _scope_, lines, scope_digest = _scope(automation, template)
    return {
        "wf": wf,
        "row": row,
        "done": False,
        "template": template,
        "automation": automation,
        "scope_digest": scope_digest,
        "lines": [
            f"Save the instructions as the prompt template “{template['name']}”.",
            "The message a run gets stays the same text.",
            *lines,
        ],
        "bound_digest": _digest(wid, "template", scope_digest, row["revision"]),
    }


def preview_move(wid: str) -> dict:
    res = _move(wid)
    if res["done"]:
        return {"done": True, "template_id": template_id(wid)}
    return {"done": False, "lines": res["lines"], "bound_digest": res["bound_digest"]}


def move(wid: str, body: dict) -> dict:
    """Move the instructions into a prompt template, with the consent the operator just read.
    The template is found again by the id this install derives, so a retry makes no second one.
    The automation is changed through its own patch path."""
    res = _move(wid)
    tid = template_id(wid)
    wf, row = res["wf"], res["row"]
    if not res["done"]:
        if body.get("consent") is not True or body.get("bound_digest") != res["bound_digest"]:
            raise WorkflowError(
                said(
                    "what this would do changed since you read it — review it again",
                    "errorsWorkflows.install.changedReviewAgain",
                ),
                409,
                preview={"done": False, "lines": res["lines"], "bound_digest": res["bound_digest"]},
            )
        try:
            try:
                tstore.get_template(tid)
            except tstore.TemplateNotFound:
                tstore.create_template(res["template"], tid=tid)
            _crash_point("move:template")
            _routes()._patch(
                row["id"],
                {
                    "revision": row["revision"],
                    "action": res["automation"]["action"],
                    "consent": True,
                    "scope_digest": res["scope_digest"],
                },
            )
            _crash_point("move:patched")
        except (model.AutomationError, automations_store.StoreError, tstore.TemplateError) as e:
            raise WorkflowError(error_text.of(e), getattr(e, "status", 400)) from None
        row = automations_store.get(row["id"])
    if not _uses_template(wf):
        # The record keeps its text: it is the install log, and no column of it is emptied. The
        # automation's message says which of the two it sends.
        store.skip(wid, "template")
        store.done(wid, "template", tid)
        scope = model.scope_of(row["config"], model.compute_pins(row["config"]))
        store.update(
            wid,
            scope_digest=_routes().scope_digest(scope),
            config_digest=_config_digest(row),
        )
    automations_store.set_made_from(row["id"], _made_from(store.get(wid)))
    return {"done": True, "template_id": tid, "automation_id": row["id"]}


def confirm(wid: str, body: dict) -> dict:
    """Accept the automation as it is now. When a re-approval is waiting, this is the consent to
    the scope the workflow page just showed, given through the automation's own enable path."""
    wf, row, _defn = _ready(wid)
    _not_migrated(wf)
    r = _routes()
    try:
        scope = model.scope_of(row["config"], model.compute_pins(row["config"]))
    except (model.AutomationError, model.PinsUnavailable) as e:
        raise WorkflowError(error_text.of(e), getattr(e, "status", 409)) from None
    digest = r.scope_digest(scope)
    if body.get("scope_digest") != digest:
        raise WorkflowError(
            said(
                "what this workflow would do changed since you read it — review it again",
                "errorsWorkflows.install.changedReview",
            ),
            409,
        )
    if row["needs_reapproval"]:
        try:
            r._enable(
                row["id"], {"revision": row["revision"], "consent": True, "scope_digest": digest}
            )
        except (model.AutomationError, automations_store.StoreError) as e:
            raise WorkflowError(error_text.of(e), getattr(e, "status", 400)) from None
        row = automations_store.get(row["id"])
    store.update(wid, scope_digest=digest, config_digest=_config_digest(row))
    return one(wid)


def simple(wid: str, verb: str) -> dict:
    if verb not in ("pause", "resume"):
        raise ValueError(f"unknown workflow verb {verb!r}")  # a bug
    wf, row, _defn = _ready(wid)
    _not_migrated(wf)
    try:
        _routes()._simple(row["id"], verb)
    except (model.AutomationError, automations_store.StoreError) as e:
        raise WorkflowError(error_text.of(e), getattr(e, "status", 400)) from None
    return one(wid)


async def run(wid: str, registry) -> dict:
    wf, row, _defn = await asyncio.to_thread(_ready, wid)
    _not_migrated(wf)
    try:
        await automation_runner.run_now(row["id"], registry=registry)
    except automation_runner.RunRefused as e:
        raise WorkflowError(e.detail, e.status) from None
    except automations_store.StoreError as e:
        raise WorkflowError(error_text.of(e), e.status) from None
    return await asyncio.to_thread(one, wid)


def _active_session(aid: str) -> str | None:
    """The session of a run of this automation that is still open, if any."""
    with contextlib.suppress(Exception):
        for r in automations_store.runs_to_close():
            if r["automation_id"] == aid and r["session_key"]:
                return r["session_key"]
    return None


def remove(wid: str) -> dict:
    """Stop the workflow. The automation is switched off first (no new run can start) and then
    deleted. The project, its folder and files, its sessions and its artifacts are kept, and a run
    in progress is not stopped: its session is returned so the page can link to it."""
    wf = store.get(wid)
    if wf["state"] == "removed":
        return {"removed": True, "kept": {"project_id": wf["project_id"], "folder": wf["folder"]}}
    _not_migrated(wf)
    fd = _try_lock(wid)
    if fd is None:
        raise WorkflowError(
            said(
                "this workflow's setup is still running; try again in a moment",
                "errorsWorkflows.install.setupRunning",
            ),
            409,
        )
    try:
        active = None
        r = _routes()
        # An install that stopped before it recorded its automation may still have created one.
        row = _own_automation(wf) if not wf["automation_id"] else None
        aid = wf["automation_id"] or (row["id"] if row else None)
        if aid:
            try:
                automations_store.get(aid)
            except automations_store.StoreError:
                aid = None
        if aid:
            try:
                r._simple(aid, "disable")
                active = _active_session(aid)
                r._delete(aid, automations_store.get(aid)["revision"])
            except (model.AutomationError, automations_store.StoreError) as e:
                raise WorkflowError(
                    _schedule_off(e),
                    getattr(e, "status", 409),
                ) from None
        store.update(wid, state="removed", error="")
    finally:
        os.close(fd)
    return {
        "removed": True,
        "kept": {"project_id": wf["project_id"], "folder": wf["folder"]},
        "active_session": active,
    }


# ---- the duration sweep --------------------------------------------------------------------------

#: How often the sweep looks. A run is stopped at most this long (plus one stop call) after its
#: limit.
SWEEP_EVERY_S = 60.0


async def sweep_once(*, now: float | None = None) -> int:
    """Stop the session of every workflow run that is still open past its ``max_run_minutes``.
    Reads the ready workflows (one query) and the runs whose session is still open (the close
    sweep's own reader); it never reads a finished run. A run is recorded as stopped once its
    worker is proved gone."""
    ts = time.time() if now is None else now
    try:
        return await _stop_overdue(ts)
    finally:
        # After this pass's stops are on record, and on every pass: a stop whose notice a crash
        # or an unwritable bell left owed is announced now (#2627).
        with contextlib.suppress(Exception):
            await asyncio.to_thread(_announce_stops, ts)


def _announce_stops(now: float) -> int:
    """Announce every recorded stop that still owes its notice, then mark it. The stop is on
    record first and the mark comes last, so a failure in between repeats the announcement, which
    the bell admits once per run. A stop of a workflow that no longer exists is marked and not
    announced. Blocking."""
    said = 0
    for stop in store.unnoticed_stops(now=now):
        try:
            wf = store.get(stop["workflow_id"])
        except store.NotFound:
            wf = None
        if wf is not None and wf["state"] == "ready":
            try:
                said += 1 if notices.stopped(wf, stop["run_id"], stop["detail"]) else 0
            except Exception:  # noqa: BLE001, S112 — not marked, so the next pass tries again
                continue
        store.mark_stop_noticed(stop["run_id"], now=now)
    return said


def _run_limits(aids: list[str], wfs: dict[str, dict]) -> dict[str, int]:
    """``automation id -> minutes`` for the automations named: the automation's own
    `policy.max_run_minutes` (#2653), or, while it has none, the limit on its install record. A
    run's deadline is its start plus this, whichever of the two the number is read from, so a
    run already going when the limit moves to the automation keeps its deadline. Blocking."""
    out: dict[str, int] = {}
    for aid in aids:
        minutes = None
        with contextlib.suppress(automations_store.StoreError):
            config = automations_store.get(aid)["config"] or {}
            minutes = (config.get("policy") or {}).get("max_run_minutes")
        if minutes is None and aid in wfs and not wfs[aid].get("migrated_at"):
            # Only until the record is handed over. After that the automation is the truth, so
            # a limit the operator removed there is removed. A mission item's record has none.
            minutes = (wfs[aid]["limits"] or {}).get("max_run_minutes")
        if isinstance(minutes, int) and minutes > 0:
            out[aid] = minutes
    return out


async def _stop_overdue(ts: float) -> int:
    open_runs = [
        r for r in await asyncio.to_thread(automations_store.runs_to_close) if r["session_key"]
    ]
    if not open_runs:
        return 0
    wfs = await asyncio.to_thread(store.by_automation)
    # One read per automation that has an open run, never per automation that exists.
    limits = await asyncio.to_thread(
        _run_limits, sorted({r["automation_id"] for r in open_runs}), wfs
    )
    over = [
        r
        for r in open_runs
        if r["automation_id"] in limits
        and ts - float(r["created_at"]) > limits[r["automation_id"]] * 60
    ]
    if not over:
        return 0
    already = await asyncio.to_thread(store.stopped, [r["id"] for r in over])
    stopped = 0
    for r in over:
        if r["id"] in already:
            continue
        wf = wfs.get(r["automation_id"])
        try:
            result = await _stop_session(r["session_key"])
        except Exception:  # noqa: BLE001, S112 — not recorded, so the next sweep tries again
            continue
        if (result or {}).get("containment") != "gone":
            # The runtime could not prove the worker ended (`live`, `unknown`). Recording it
            # would exclude the run from every later sweep while it keeps running: it stays
            # unrecorded and is tried again for as long as its session is open.
            continue
        minutes = limits[r["automation_id"]]
        # An automation with a limit and no install record is stopped too; the stop is recorded
        # under no workflow, so it is never stopped twice.
        await asyncio.to_thread(
            store.mark_stopped,
            r["id"],
            wf["id"] if wf else "",
            f"stopped after {minutes} minutes",
        )
        stopped += 1
    return stopped


async def _stop_session(session_key: str) -> dict:
    """Stop the session's worker; the answer says whether it is proved gone (``containment``)."""
    from .. import structured_runtime

    return await structured_runtime.stop(session_key)


async def run_sweep() -> None:
    while True:
        # Before the first wait and on every pass (#2653 C): a ready install is handed over to
        # its automation. One small read when there is nothing left to hand over.
        with contextlib.suppress(Exception):
            await asyncio.to_thread(migrate_records)
        await asyncio.sleep(SWEEP_EVERY_S)
        with contextlib.suppress(Exception):
            await sweep_once()
