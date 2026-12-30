"""Everything that can become a node in a flow (#3010, #2981 P2a): `GET /api/flows/nodes`.

The actions gallery (`actions/registry.gallery`) extended with more sources, never a second
registry. :data:`SOURCES` is the closed table of where nodes come from; each source asks the owner
of its records and keeps no list of its own, so an action manifest, a connected service, a tool, a
playbook or a specialist appears here because it exists.

**A node grants nothing.** It names a part and how a flow of today's formats would store it
(``saves_as``). Saving and running go through that part's own checks, which this read never
replaces. ``now`` holds the roles a flow can save today, ``later`` those that wait for format 6.

**As a playbook's step** (#3013) a node carries ``step``: the actor and role the playbook would
hold, and its own ``reason``, apart from ``ready`` (whether an automation could use it). A playbook
names skills and a grade, never a specialist or an agent, so a specialist whose agent isn't
installed here is still a good step.

**Nothing is left out silently.** A part that can't be used is a node with ``ready: False`` and a
closed ``reason``. A source that can't be read is reported as such and costs the others nothing.

**What a node never holds:** a secret, an address, a recipient, a room, a folder. A connected
service says which account it uses, as its Settings card does. A tool's name is the tool server's
own word (``outside: True``): plain text, never an instruction.

BLOCKING (it reads the stores). It asks no outside service.
"""

from __future__ import annotations

import logging
from collections.abc import Callable

from . import automations as model

log = logging.getLogger(__name__)

NODES_MAX = 500
LABEL_MAX = 120
DETAIL_MAX = 300
PROJECT_ID_MAX = 200

#: What a node can be in a flow: what starts it, what an automation does, a step of a mission, or a
#: part given to a step.
ROLES = ("start", "effect", "step", "attach")

#: Why a node can't be used now. The words are the SPA's; ``detail`` may add its owner's own.
REASONS = frozenset(
    {
        "needs_setup",  # an action's requirement does not hold
        "unavailable",  # its manifest is not in this release
        "needs_origin",
        "needs_token",
        "needs_test",
        "read_off",
        "send_off",
        "nothing_picked",  # no folder or calendar chosen
        "needs_recipient",
        "off",
        "needs_credentials",
        "check_required",
        "unreadable",
        "not_ready",  # a procedure its deployment can't run
        "archived",
        "agent_missing",
        "agent_unavailable",
        "skills_missing",
        "too_many_skills",  # more than a playbook's step may name
    }
)

#: Why a whole source has nothing to show.
SOURCE_REASONS = frozenset(
    {"needs_project", "project_unavailable", "no_playbook", "playbook_unavailable", "unreadable"}
)


class SourceUnavailable(Exception):
    """A source has nothing to list, for one of :data:`SOURCE_REASONS`."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _cut(text: object, cap: int) -> str:
    """One bounded line without control characters."""
    line = "".join(c if c.isprintable() else " " for c in str(text or ""))
    return " ".join(line.split())[:cap]


def _node(
    source: str,
    nid: str,
    label: object,
    *,
    group: str,
    icon: str,
    op: str | None = None,
    detail: object = "",
    now: tuple[str, ...] = (),
    later: tuple[str, ...] = (),
    inputs: list[dict] | None = None,
    outputs: list[dict] | None = None,
    effect: str | None = None,
    reason: str | None = None,
    fix: dict | None = None,
    saves_as: dict | None = None,
    depends_on: list[str] | None = None,
    step: dict | None = None,
    outside: bool = False,
) -> dict:
    """The one descriptor. ``op`` is a closed word of its owner's that the SPA names in the
    reader's language. ``inputs``/``outputs`` ``None`` means the source doesn't record them, which
    is not the same as having none. ``ready`` means nothing it needs is known to be missing;
    ``depends_on`` names what can only be checked once the operator has chosen (which project,
    which session), so unknown never reads as checked."""
    return {
        "type": f"{source}:{nid}",
        "source": source,
        "group": _cut(group, LABEL_MAX),
        "label": _cut(label, LABEL_MAX),
        "op": op,
        "detail": _cut(detail, DETAIL_MAX),
        "icon": icon,
        "now": list(now),
        "later": list(later),
        "inputs": inputs,
        "outputs": outputs,
        "effect": effect,
        "ready": reason is None,
        "reason": reason,
        "depends_on": depends_on or [],
        "fix": fix if reason is not None or (step and step["reason"]) else None,
        "saves_as": saves_as if now else None,
        "step": step,
        "outside": outside,
    }


# ---- the sources --------------------------------------------------------------------------------


def _step(actor: str, role: dict | None = None, reason: str | None = None) -> dict:
    """What a playbook would hold for a node placed as its step."""
    return {"actor": {"kind": actor}, "role": role, "reason": reason}


def _steps(_pid: str | None) -> list[dict]:
    """The kinds of step a playbook can hold."""
    from .playbooks import schema

    return [
        _node(
            "step",
            kind,
            "",
            op=kind,
            group="step",
            icon="step",
            now=("step",),
            step=_step(kind, {"skills": []} if kind == schema.ACTOR_AGENT else None),
        )
        for kind in (
            schema.ACTOR_AGENT,
            schema.ACTOR_OPERATOR,
            schema.ACTOR_EXTERNAL,
            schema.ACTOR_NONE,
        )
    ]


def _starts(_pid: str | None) -> list[dict]:
    """What starts an automation, but for webhooks, which are parts of their own."""
    return [
        _node(
            "start",
            kind,
            "",
            op=kind,
            group="start",
            icon="start",
            now=("start",),
            inputs=[],
            outputs=[],
            saves_as={"trigger": {"kind": kind}},
        )
        for kind in model.TRIGGER_KINDS
        if kind != "webhook"
    ]


def _webhooks(_pid: str | None) -> list[dict]:
    from . import webhooks

    return [
        _node(
            "webhook",
            w["id"],
            w["name"],
            group="start",
            icon="webhook",
            now=("start",),
            inputs=[],
            saves_as={"trigger": {"kind": "webhook", "webhook_id": w["id"]}},
        )
        for w in webhooks.pickable()
    ]


def _actions(_pid: str | None) -> list[dict]:
    from .actions import registry

    out = []
    for a in registry.gallery()["actions"]:
        failing = next((r for r in a["requires"] if r["ok"] is False), None)
        setup = (failing or {}).get("setup")
        out.append(
            _node(
                "action",
                a["id"],
                a["label"],
                group=a["category"],
                icon="action",
                detail=(failing["detail"] or failing["words"]) if failing else a["description"],
                now=("effect",),
                later=("step",),
                inputs=a["inputs"],
                outputs=a["outputs"],
                effect=a["effect"],
                reason="needs_setup" if failing else None,
                fix={"page": "settings", "id": setup} if setup else None,
                saves_as={"action": a["id"]},
                depends_on=[r["id"] for r in a["requires"] if r["ok"] is None],
            )
        )
    return out


def _connectors(_pid: str | None) -> list[dict]:
    from .actions import registry
    from .connectors import manifest, store

    bundled = manifest.bundled()
    send = registry.get("send_message")
    out = []
    for inst in store.read()["instances"]:
        iid, m = inst["id"], bundled.get(inst["manifest_id"])
        fix = {"page": "connector", "id": iid}
        if m is None:
            out.append(
                _node(
                    "connector",
                    iid,
                    inst["manifest_id"],
                    group="connector",
                    icon="connector",
                    reason="unavailable",
                    fix=fix,
                )
            )
            continue
        state = store.status(inst, bundled)
        not_set_up = None if state == "ready" else state
        unpicked = any(k in inst and not inst[k] for k in ("folders", "collections"))
        for op in m.reads:
            why = not_set_up
            if why is None and not store.readable(inst, bundled):
                why = "read_off"
            out.append(
                _node(
                    "connector",
                    f"{iid}/read/{op}",
                    m.label,
                    op=op,
                    group=m.category,
                    icon="connector",
                    detail=store.account_shown(inst),
                    later=("step",),
                    effect="read",
                    reason=why or ("nothing_picked" if unpicked else None),
                    fix=fix,
                )
            )
        for op in m.sends:
            why = not_set_up
            if why is None and not store.sendable(inst, bundled):
                why = "send_off"
            if why is None and not store.sendable_saved(inst, bundled):
                why = "needs_recipient"
            out.append(
                _node(
                    "connector",
                    f"{iid}/send/{op}",
                    m.label,
                    op=op,
                    group=m.category,
                    icon="connector",
                    detail=store.account_shown(inst),
                    now=("effect",),
                    later=("step",),
                    # What the send action asks for, less the connector this node already names.
                    inputs=[
                        i for i in send.manifest.public()["inputs"] if i["type"] != "connector"
                    ],
                    outputs=send.manifest.public()["outputs"],
                    effect=send.manifest.effect,
                    reason=why,
                    fix=fix,
                    saves_as={"action": "send_message", "inputs": {"connector": iid}},
                )
            )
    return out


def _project_folder(pid: str | None) -> str:
    """The project, or why its sources have nothing: none chosen, unknown, or out of scope."""
    from . import automation_runner

    if pid is None:
        raise SourceUnavailable("needs_project")
    try:
        cwd = model.resolve_mission_cwd(pid)
    except model.PinsUnavailable:
        raise SourceUnavailable("project_unavailable") from None
    if cwd.get("missing") or not automation_runner.scope_ok(cwd.get("real")):
        raise SourceUnavailable("project_unavailable")
    return pid


def _tools(pid: str | None) -> list[dict]:
    from . import mcp_registry

    out = []
    for server in mcp_registry.project_tools(_project_folder(pid)):
        reason = None if server["state"] == "ready" else server["state"]
        common = {
            "group": server["name"],
            "icon": "tool",
            "later": ("step", "attach"),
            "reason": reason,
            "fix": {"page": "mcp", "id": server["id"]},
        }
        out += [
            _node("tool", f"{server['id']}/{name}", name, outside=True, **common)
            for name in server["tools"]
        ]
        if not server["tools"]:  # nothing recorded yet: the server itself holds the place
            out.append(_node("tool", server["id"], server["name"], **common))
    return out


def _automations(_pid: str | None) -> list[dict]:
    from . import automations_store

    return [
        _node(
            "automation",
            a["id"],
            a["name"],
            group="automation",
            icon="automation",
            # Today one automation names another only to close the session that one started.
            now=("attach",),
            later=("step",),
            inputs=[],
            outputs=[],
            reason=None if a.get("config") else "unreadable",
            fix={"page": "automation", "id": a["id"]},
            saves_as={"action": "close_session", "inputs": {"automation_id": a["id"]}},
        )
        for a in automations_store.list_all()
    ]


def _playbooks(pid: str | None) -> list[dict]:
    from . import mission_procedures

    pid = _project_folder(pid)
    listing, _record, bundle = mission_procedures._project_listing(pid, None)
    if bundle is None:
        none = listing["reason"] == mission_procedures.NO_DEPLOYMENT
        raise SourceUnavailable("no_playbook" if none else "playbook_unavailable")
    return [
        _node(
            "playbook",
            f"{pid}/{row['flow_id']}",
            row["title"],
            group=listing["playbook"]["name"],
            icon="playbook",
            detail=row["description"] if row["ready"] else row["reason"],
            now=("effect",),
            later=("step",),
            effect="write-battlelab",
            reason=None if row["ready"] else "not_ready",
            fix={"page": "project-playbook", "id": pid},
            saves_as={
                "action": "run_playbook",
                "inputs": {"project_id": pid, "flow_id": row["flow_id"]},
            },
        )
        for row in listing["procedures"]
    ]


def _skills_reason(spec: dict, library: dict[str, str] | None) -> str | None:
    skills = spec["current"].get("skills") or []
    if skills and library is None:
        return "unreadable"  # whether it still has them is unknown, and unknown is not ready
    if any(s.get("id") not in library for s in skills):
        return "skills_missing"
    return None


def _as_step(spec: dict, library: dict[str, str] | None, grades: dict) -> dict:
    """The role this specialist fills: its skills and its grade, never its agent."""
    from . import model_grades
    from .playbooks import schema

    cur = spec["current"]
    skills = [s["id"] for s in cur.get("skills") or []]
    grade = model_grades.grade_of(cur.get("engine", ""), cur.get("model"), grades)
    reason = "archived" if spec.get("archived") else _skills_reason(spec, library)
    if reason is None and len(skills) > schema.MAX_SKILLS:
        reason = "too_many_skills"
    role = {"skills": skills, **({"min_grade": grade} if grade else {})}
    return _step(schema.ACTOR_AGENT, role, reason)


def _specialist_reason(
    spec: dict, library: dict[str, str] | None, startable: Callable
) -> str | None:
    cur = spec["current"]
    if spec.get("archived"):
        return "archived"
    state = startable(cur.get("engine"))
    if state is not None:
        return state
    return _skills_reason(spec, library)


def _specialists(_pid: str | None) -> list[dict]:
    from . import engines, model_grades, specialists, specialists_store

    try:
        library = specialists.library_revisions()
    except Exception:  # noqa: BLE001 — only the specialists that need a skill are held by it
        library = None
    asked: dict[object, str | None] = {}

    def startable(engine: object) -> str | None:
        if engine not in asked:
            prov = engines.get(engine) if isinstance(engine, str) else None
            if prov is None:
                asked[engine] = "agent_missing"
            else:
                asked[engine] = None if engines.registry.can_start(prov) else "agent_unavailable"
        return asked[engine]

    grades = model_grades.get()
    rows = {s["id"]: s for s in specialists_store.list_all()}
    out = []
    for sid in specialists_store.ids():
        spec, fix = rows.get(sid), {"page": "specialist", "id": sid}
        common = {"group": "specialist", "icon": "specialist", "fix": fix}
        if spec is None:  # `list_all` skips a damaged row; here it keeps its place
            out.append(
                _node("specialist", sid, sid, later=("step",), reason="unreadable", **common)
            )
            continue
        cur = spec["current"]
        out.append(
            _node(
                "specialist",
                sid,
                cur["title"],
                detail=cur.get("summary"),
                now=("attach", "step"),
                inputs=[],
                outputs=[],
                reason=_specialist_reason(spec, library, startable),
                saves_as={
                    "action": "start_session",
                    "inputs": {"specialist": {"specialist_id": sid, "version": cur["version"]}},
                },
                step=_as_step(spec, library, grades),
                **common,
            )
        )
    return out


#: Where nodes come from, in the order a palette lists them. A new source is a row here; a new PART
#: of a source needs no change at all.
SOURCES: dict[str, Callable[[str | None], list[dict]]] = {
    "step": _steps,
    "start": _starts,
    "webhook": _webhooks,
    "action": _actions,
    "connector": _connectors,
    "tool": _tools,
    "playbook": _playbooks,
    "specialist": _specialists,
    "automation": _automations,
}


def nodes(project_id: str | None = None) -> dict:
    """``{sources: [{id, ok, reason, total}], nodes: [...]}``. ``total`` counts what the source
    has; at most :data:`NODES_MAX` of them are listed."""
    sources, out = [], []
    for sid, read in SOURCES.items():
        found: list[dict] = []
        reason = None
        try:
            found = read(project_id)
        except SourceUnavailable as e:
            reason = e.reason
        except Exception as e:  # noqa: BLE001 — a store that can't be read costs the others nothing
            log.warning("flow catalog: %s can't be read (%s)", sid, type(e).__name__)
            reason = "unreadable"
        sources.append({"id": sid, "ok": reason is None, "reason": reason, "total": len(found)})
        out += found[:NODES_MAX]
    return {"project_id": project_id, "sources": sources, "nodes": out}
