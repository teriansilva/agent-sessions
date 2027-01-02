"""One Save of the canvas: what it would change, and the change itself (#3033, #2981 P2c).

A draft holds at most one playbook and any number of automations. Nothing about it is stored.

* :func:`review` says what each object's change is, in the owners' own words, and gives one digest
  of the draft, what every automation in it would be allowed to do, and which starts it holds.
* :func:`save` takes the same draft and that digest. It looks at every object first and writes
  nothing when one of them is no longer what was reviewed.

**No write of its own.** An automation goes through the automation routes' create, change and
delete, a playbook through `playbooks.store.update_playbook`, each with its revision check, its
locks and its consent.

**It never switches an automation on.** A new one is off. One that is on and would be allowed more
needs the operator's answer: ``keep`` (their consent, to exactly the scope shown) or ``off``.

**Automations first, the playbook last, and the first refusal ends it.** An automation can only be
checked against a project whose playbook is up to date, which it no longer is once the steps are
saved (`mission_procedures._deployment`).

**Repeating a save finishes it.** The operation records what it was given before its first write,
and each automation's write commits a receipt with it (`automations_store.begin_save`,
``receipt=``). A repeat leaves alone what has a receipt, whatever became of it since: one the
operator switched off or deleted stays so. What has none is written only while it is still at the
revision and the scope that were reviewed.

The playbook is files, so its receipt can't commit with it. Under the playbook store's own lock the
operation claims the very directory it replaces, and notes when that is done. After a stop between
the two a repeat writes only while that directory is still in place: content that is back at what
was reviewed may be the operator's revert (`automations_store.claim_playbook`).

After `automations_store.SAVES_KEEP_S` a repeat is refused.

**What is stale when a save begins writes nothing.** An edit that lands between that look and an
object's own write is caught by the object's revision check: the save stops there, and says what
was already written.

BLOCKING. Read `docs/invariants/flow-canvas.md` first.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import sqlite3
import time
from dataclasses import dataclass, field

from . import automation_runner, error_text
from . import automations as model
from . import automations_store as store
from .error_text import said
from .playbooks import deployments, schema
from .playbooks import store as playbooks
from .playbooks.tree import Tree
from .routes import automations as owner

log = logging.getLogger(__name__)

ANSWERS = ("keep", "off")
_KEYS = ("name", "trigger", "action", "policy")
_REF_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")
_OP_RE = re.compile(r"\A[A-Za-z0-9-]{16,64}\Z")
_FAILED = (model.AutomationError, model.PinsUnavailable, store.StoreError, playbooks.StoreError)
_BROKEN = (sqlite3.Error, OSError)


def _bad() -> model.AutomationError:
    return model.AutomationError(
        said("these changes can’t be read", "errorsAutomations.changes.badDraft")
    )


class Changed(model.AutomationError):
    """Not what was reviewed, or an answer is missing: nothing was written. Carries the review."""

    def __init__(self, seen: dict) -> None:
        super().__init__(
            said(
                "something changed since you reviewed this; look at it again",
                "errorsAutomations.changes.reviewAgain",
            ),
            status=409,
            code="review_again",
            review=seen,
        )


@dataclass
class _Item:
    """One object of the draft and how it stands now."""

    kind: str  # "playbook" | "automation"
    op: str  # "create" | "change" | "remove"
    ref: str  # its id; for a new automation the draft's own key
    name: str
    #: ``open`` (to be written), ``saved`` (it is as the draft says), ``changed`` (somebody else
    #: changed or removed it), ``refused`` (it can't be saved: ``why``).
    state: str = "open"
    why: str = ""
    aid: str = ""
    row: dict | None = None
    body: dict = field(default_factory=dict)
    scope: dict | None = None
    enabled: bool = False
    #: Every way it would exceed what was approved. Only for one that is on.
    widened: list[str] = field(default_factory=list)
    #: Saved switched off, without a question: the same save holds it.
    forced_off: bool = False
    view: dict = field(default_factory=dict)


# ---- the draft ----------------------------------------------------------------------------------


def _draft(raw: object) -> dict:
    """The draft, its shape checked. What each object holds is its owner's to check."""
    if not isinstance(raw, dict) or not {"playbook", "automations"} >= set(raw):
        raise _bad()
    pb, autos = raw.get("playbook"), raw.get("automations") or []
    if pb is not None and (
        not isinstance(pb, dict)
        or set(pb) != {"id", "revision", "files"}
        or not all(isinstance(pb[k], str) for k in ("id", "revision"))
    ):
        raise _bad()
    if not isinstance(autos, list) or not (pb or autos):
        raise _bad()
    need = {
        "create": {"op", "key", "config"},
        "change": {"op", "id", "revision", "config"},
        "remove": {"op", "id", "revision"},
    }
    seen: set[str] = set()
    for a in autos:
        op = a.get("op") if isinstance(a, dict) else None
        if not isinstance(op, str) or set(a) != need.get(op):
            raise _bad()
        ref = a["key"] if op == "create" else a["id"]
        if not isinstance(ref, str) or not _REF_RE.match(ref) or ref in seen:
            raise _bad()
        seen.add(ref)
        if op != "create" and (not isinstance(a["revision"], int) or a["revision"] is True):
            raise _bad()
        if op != "remove" and (
            not isinstance(a["config"], dict) or not set(a["config"]) <= set(_KEYS)
        ):
            raise _bad()
    return {"playbook": pb, "automations": autos}


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def _new_id(operation: str, key: str) -> str:
    """The id a new automation gets: the same for the same operation, so a repeat finds it."""
    return hashlib.sha256(f"flow-change:{operation}:{key}".encode()).hexdigest()[:16]


# ---- one automation ------------------------------------------------------------------------------


def _row(aid: str) -> dict | None:
    try:
        return store.get(aid)
    except store.NotFound:
        return None


def _scope(item: _Item, config: dict) -> None:
    pins = model.compute_pins(config)
    item.scope = model.scope_of(config, pins)
    lines = owner.scope_lines(item.scope, config)
    old = item.row["config"] if item.row else None
    was = owner.scope_lines(model.scope_of(old, item.row["pins"]), old) if old else []
    item.view.update(
        lines=lines,
        added=[line for line in lines if line not in was] if old else [],
        removed=[line for line in was if line not in lines],
        scope_digest=owner.scope_digest(item.scope),
    )
    if old and old["name"] != config["name"]:
        item.view["renamed_from"] = old["name"]
    if item.enabled:
        item.widened = model.widened(item.row["consented_scope"], item.scope)


def _automation(a: dict, operation: str | None, written: frozenset[str]) -> _Item:
    op = a["op"]
    ref = a["key"] if op == "create" else a["id"]
    aid = ref if op != "create" else _new_id(operation, ref) if operation else ""
    row = _row(aid) if aid else None
    config = a.get("config") or {}
    name = config.get("name")
    item = _Item("automation", op, ref, name if isinstance(name, str) else "", aid=aid, row=row)
    if row is not None:
        item.name = item.name or row["name"]
        item.enabled = bool(row["enabled"])
    if ref in written:
        item.state = "saved"
        return item
    if op == "create":
        if row is not None:
            raise _bad()  # an id this operation did not write: never taken over
        item.body = config
        want = model.validate_config(config, now=time.time())
        automation_runner.check_save(want)
        _scope(item, want)
        return item
    if row is None or row["revision"] != a["revision"]:
        item.state = "changed"
        return item
    if op == "remove":
        return item
    if row["config"] is None:
        raise model.AutomationError(
            said(
                "this automation's stored settings can't be read; delete it and create it again",
                "errorsAutomations.route.storedUnreadableDelete",
            ),
            status=409,
        )
    # An unchanged trigger is not sent, so a one-time start that is over can still be renamed.
    norm = model.validate_config({k: config.get(k, row["config"][k]) for k in _KEYS})
    item.body = {k: v for k, v in config.items() if k == "policy" or norm[k] != row["config"][k]}
    _scope(item, owner._merged(row, item.body))
    return item


# ---- the playbook --------------------------------------------------------------------------------


def _steps(pb: dict | None, fid: str) -> dict[str, dict]:
    flow = ((pb or {}).get("flows") or {}).get(fid) or {}
    return {s["id"]: s for s in flow.get("steps") or []}


_FLOW_FILE_RE = re.compile(rf"\A{schema.FLOWS_DIR}/[^/]+\.toml\Z")


def _other_files(tree: Tree | None) -> dict[str, bytes]:
    """The files a parsed playbook does not show: its README, materials, runbooks, templates."""
    return {
        p: data
        for p, data in (tree.files if tree else {}).items()
        if p != schema.MANIFEST_NAME and not _FLOW_FILE_RE.match(p)
    }


def _besides_steps(flow: dict | None) -> dict:
    return {k: v for k, v in (flow or {}).items() if k != "steps"}


def _playbook(draft: dict, operation: str | None) -> _Item:
    pid = draft["id"]
    item = _Item("playbook", "change", pid, pid)
    playbooks.playbook_id(pid)
    tree = playbooks.tree_from_files(draft["files"])
    with playbooks.root_lock(exclusive=False) as root_fd:
        entry = playbooks.entry_for(root_fd, pid)
        mark = playbooks.dir_mark(root_fd, pid) if root_fd is not None else None
        ours = store.playbook_of(operation) if operation else None
    if entry is not None and entry.pb is not None:
        item.name = entry.pb["identity"]["name"]
    if ours and ours.get("done"):
        item.state = "saved"  # whatever became of it since
        return item
    if entry is None:
        item.state = "changed"
        return item
    if entry.revision == tree.digest():
        item.state = "saved"
        return item
    if entry.revision != draft["revision"] or (ours and ours["mark"] != mark):
        item.state = "changed"
        return item
    playbooks.require_writable(pid)
    playbooks._not_synced(pid)
    new = playbooks._validate(tree, pid)
    item.name = new["identity"]["name"]
    flows, said_all = [], True
    old_flows = (entry.pb or {}).get("flows") or {}
    for fid in sorted(set(old_flows) | set(new["flows"])):
        was, now = _steps(entry.pb, fid), _steps(new, fid)
        row = {
            "id": fid,
            "title": (new["flows"].get(fid) or old_flows.get(fid))["title"],
            "op": "create"
            if fid not in old_flows
            else "remove"
            if fid not in new["flows"]
            else "change",
            "added": [s["title"] for sid, s in now.items() if sid not in was],
            "changed": [s["title"] for sid, s in now.items() if sid in was and was[sid] != s],
            "removed": [s["title"] for sid, s in was.items() if sid not in now],
        }
        if old_flows.get(fid) == new["flows"].get(fid):
            continue
        flows.append(row)
        said_all = said_all and bool(row["added"] or row["changed"] or row["removed"])
        if row["op"] == "change":
            said_all = said_all and _besides_steps(old_flows[fid]) == _besides_steps(
                new["flows"][fid]
            )
    rest = (
        entry.pb is None
        or any(entry.pb.get(k) != new.get(k) for k in set(entry.pb) | set(new) if k != "flows")
        or _other_files(entry.tree) != _other_files(tree)
    )
    # Something else changed too (a name, a variable, a file): said, not listed.
    item.view.update(flows=flows, other=rest or not said_all or not flows)
    if entry.pb is not None and new["format"] > entry.pb["format"]:
        item.view["newer_format"] = new["format"]  # an older BattleLab refuses it
    return item


# ---- which automations start a playbook ----------------------------------------------------------


def _start_of(row: dict) -> tuple[str, str, str] | None:
    """``(playbook id, flow id, project id)`` of an automation that runs a playbook, by what its
    pins name."""
    action = (row["config"] or {}).get("action") or {}
    if action.get("kind") != "plugin" or action.get("plugin") != "run_playbook":
        return None
    procedure = ((row["pins"] or {}).get("plugin") or {}).get("procedure") or {}
    inputs = action["inputs"]
    pid = procedure.get("playbook_id")
    return (pid, inputs["flow_id"], inputs["project_id"]) if pid else None


def _projects(playbook_id: str) -> list[dict]:
    """The projects this playbook is applied to, and whether each can run it now."""
    from . import mission_procedures, projects

    names = {k: p.name for k, p in projects.load().items()}
    out = []
    with playbooks.root_lock(exclusive=False):
        applied = deployments.projects_running(playbook_id)
    for p in applied:
        pid = p["project_id"]
        now, _record, _bundle = mission_procedures._project_listing(pid, None)
        ready = now["reason"] is None and (now["playbook"] or {}).get("id") == playbook_id
        out.append(
            {
                "id": pid,
                "name": names.get(pid) or pid,
                "ready": ready,
                "reason": None if ready else now["reason"],
            }
        )
    return sorted(out, key=lambda p: (p["name"].casefold(), p["id"]))


def starts(playbook_id: str) -> dict:
    """What starts this playbook's workflows: the automations that run it, by flow, and the
    projects it is applied to. ``unreadable`` counts automations whose settings can't be read:
    any of them may belong here. A start here is what the canvas draws; `GET /api/automations/{id}`
    has the rest, read when one is opened."""
    playbooks.playbook_id(playbook_id)
    rows, unreadable, now = [], 0, time.time()
    with store.activity_reader() as reader:
        for row in store.list_all():
            if row["config"] is None:
                unreadable += 1
                continue
            start = _start_of(row)
            if start and start[0] == playbook_id:
                rows.append(
                    {
                        "id": row["id"],
                        "name": row["name"],
                        "flow_id": start[1],
                        "project_id": start[2],
                        "revision": row["revision"],
                        "enabled": bool(row["enabled"]),
                        "state": owner._state(row, now, owner._next_run(row, reader)),
                        "reapproval_reason": row["reapproval_reason"],
                        "trigger": row["config"]["trigger"],
                    }
                )
    return {"starts": rows, "projects": _projects(playbook_id), "unreadable": unreadable}


def _held(playbook_id: str, draft: dict) -> list[dict]:
    """The automations that are on and stop until their project has the new version. Those the
    draft itself removes are not among them."""
    gone = {a["id"] for a in draft["automations"] if a["op"] == "remove"}
    out = []
    for row in store.list_all():
        start = _start_of(row)
        if start and start[0] == playbook_id and row["enabled"] and row["id"] not in gone:
            out.append({"id": row["id"], "name": row["name"], "project_id": start[2]})
    return out


# ---- review --------------------------------------------------------------------------------------


def _why(e: Exception) -> str:
    if isinstance(e, playbooks.StoreError):
        return e.detail
    if isinstance(e, _BROKEN):
        log.warning("flow changes: a store can't be used (%s)", type(e).__name__)
        return said(
            "this can’t be read or saved right now", "errorsAutomations.changes.unavailable"
        )
    return error_text.of(e)


def _look(
    draft: dict, operation: str | None, written: frozenset[str] = frozenset()
) -> tuple[list[_Item], dict]:
    """Every object of the draft as it stands now, in the order it is written, and the review."""
    items = []
    for a in draft["automations"]:
        ref = a["key"] if a["op"] == "create" else a["id"]
        try:
            items.append(_automation(a, operation, written))
        except (*_FAILED, *_BROKEN) as e:
            name = (a.get("config") or {}).get("name")
            items.append(
                _Item(
                    "automation",
                    a["op"],
                    ref,
                    name if isinstance(name, str) else "",
                    state="refused",
                    why=_why(e),
                )
            )
    held: list[dict] = []
    projects: list[dict] = []
    if draft["playbook"] is not None:
        pb = draft["playbook"]
        try:
            items.append(_playbook(pb, operation))
            projects = _projects(pb["id"])
            if items[-1].state == "open":
                held = _held(pb["id"], draft)
        except (*_FAILED, *_BROKEN, deployments.DeploymentsUnavailable) as e:
            items = [i for i in items if i.kind != "playbook"]
            items.append(
                _Item("playbook", "change", pb["id"], pb["id"], state="refused", why=_why(e))
            )
    holding = {h["id"] for h in held}
    # Those of the draft change with the save itself, and their revision is in the draft.
    others = sorted(holding - {i.aid for i in items})
    for i in items:
        i.forced_off = bool(i.widened) and i.aid in holding
    seen = {
        "items": [_shown(i) for i in items],
        "held": [h for h in held if not any(i.aid == h["id"] and i.forced_off for i in items)],
        "projects": projects,
        "digest": _digest([draft, [i.scope for i in items], others]),
    }
    return items, seen


def _shown(i: _Item) -> dict:
    return {
        "kind": i.kind,
        "op": i.op,
        "ref": i.ref,
        "id": i.aid or (i.ref if i.op != "create" else None),
        "name": i.name,
        "state": i.state,
        "why": i.why,
        "enabled": i.enabled,
        "widened": i.widened,
        # The operator must say whether it stays on: `answers[ref]`.
        "ask": i.state == "open" and bool(i.widened) and not i.forced_off,
        "forced_off": i.forced_off,
        **i.view,
    }


def review(raw: object) -> dict:
    """What a save of this draft would change. Writes nothing."""
    return _look(_draft(raw), None)[1]


# ---- save ----------------------------------------------------------------------------------------


def _claim(operation: str, mark: list[int] | None) -> None:
    if mark is None or not store.claim_playbook(operation, mark):
        raise playbooks.Conflict(
            said(
                "something changed since you reviewed this; look at it again",
                "errorsAutomations.changes.reviewAgain",
            )
        )


def _written(operation: str) -> None:
    try:
        store.playbook_written(operation)
    except (store.StoreError, *_BROKEN):
        # The write is made. A repeat finds the content it asked for, or another directory than the
        # one it claimed, and writes neither.
        log.warning("flow changes: a playbook write could not be noted")


def _write(i: _Item, draft: dict, operation: str, answer: str | None) -> dict:
    """Write one object through its owner. Returns what only this answer can say."""
    if i.kind == "playbook":
        pb = draft["playbook"]
        out = playbooks.update_playbook(
            pb["id"],
            pb["revision"],
            pb["files"],
            claim=lambda mark: _claim(operation, mark),
            written=lambda: _written(operation),
        )
        return {k: out[k] for k in ("durable", "durable_reason") if k in out}
    receipt = (operation, i.ref)
    if i.op == "remove":
        return owner._delete(i.ref, i.row["revision"], receipt=receipt)
    if i.op == "create":
        out = owner._create(i.body, aid=i.aid, receipt=receipt)
    else:
        body = {**i.body, "revision": i.row["revision"]}
        off = i.forced_off or answer == "off"
        if answer == "keep" and not off:
            body.update(consent=True, scope_digest=i.view["scope_digest"])
        out = owner._patch(i.ref, body, switch_off=off, receipt=receipt)
    # A signing secret is in this one answer and nowhere else (`_with_new_secret`).
    return {k: out[k] for k in ("destination_secret", "in_flight", "in_flight_detail") if k in out}


def _answers(raw: object) -> dict[str, str]:
    if raw is None:
        return {}
    if not isinstance(raw, dict) or not all(v in ANSWERS for v in raw.values()):
        raise _bad()
    return raw


def save(raw: object) -> dict:
    """Write the reviewed draft. ``{saved, items, held, projects}``; each item is ``saved``,
    ``failed`` with ``why``, or ``not_tried``. `Changed` (409) when it is not what was reviewed:
    then nothing was written by this call."""
    if not isinstance(raw, dict) or not {"digest", "operation_id"} <= set(raw):
        raise _bad()
    if set(raw) - {"digest", "operation_id", "answers", "playbook", "automations"}:
        raise _bad()
    operation = raw["operation_id"]
    if not isinstance(operation, str) or not _OP_RE.match(operation):
        raise _bad()
    answers = _answers(raw.get("answers"))
    draft = _draft({k: raw[k] for k in ("playbook", "automations") if k in raw})
    request = _digest([draft, answers, raw["digest"]])
    begun, written = store.save_of(operation)
    if begun == {}:
        raise model.AutomationError(
            said(
                "this save is too old to finish; load the page again to see what was saved",
                "errorsAutomations.changes.expired",
            ),
            status=409,
            code="expired",
        )
    items, seen = _look(draft, operation, written)
    left = [i for i in items if i.state != "saved"]
    if left:
        scopes = {i.ref: i.view.get("scope_digest") for i in items if i.kind == "automation"}
        unanswered = any(s["ask"] and s["ref"] not in answers for s in seen["items"])
        if unanswered or any(i.state != "open" for i in left):
            raise Changed(seen)
        if begun is None:
            if raw["digest"] != seen["digest"]:
                raise Changed(seen)
            begun = store.begin_save(operation, {"request": request, "scopes": scopes})
        # A repeat: the review it was given is the one that counts, for what is still to do.
        elif any(begun["scopes"].get(i.ref) != scopes.get(i.ref) for i in left):
            raise Changed(seen)
    if begun is not None and begun["request"] != request:
        raise _bad()  # one operation, one draft and its answers
    result = {**seen, "items": [dict(s) for s in seen["items"]]}
    stopped = False
    for i, shown in zip(items, result["items"], strict=True):
        if i.state == "saved":
            continue
        if stopped:
            shown["state"] = "not_tried"
            continue
        try:
            shown.update(_write(i, draft, operation, answers.get(i.ref)))
            shown["state"] = "saved"
        except (*_FAILED, *_BROKEN) as e:
            # The same save may have run twice at once: what counts is how the object stands.
            if _stands(i, draft, operation):
                shown["state"] = "saved"
                continue
            shown.update(state="failed", why=_why(e))
            stopped = True
    result.pop("digest")
    result["saved"] = not stopped
    if draft["playbook"] is not None and not stopped:
        try:
            result["projects"] = _projects(draft["playbook"]["id"])
        except (*_FAILED, *_BROKEN, deployments.DeploymentsUnavailable):
            log.warning("flow changes: the projects can't be read after a save")
    return result


def _stands(i: _Item, draft: dict, operation: str) -> bool:
    try:
        if i.kind == "playbook":
            return _playbook(draft["playbook"], operation).state == "saved"
        return i.ref in store.save_of(operation)[1]
    except (*_FAILED, *_BROKEN):
        return False
