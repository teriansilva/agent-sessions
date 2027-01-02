"""HQ on the playbook canvas: what it sees there, the parts there are, and the starts it drafts
(#3047, #2981 P2d).

**A message may carry one canvas**: the playbook the operator has open, with what isn't saved. It is
checked like any draft, goes through the store's redaction whole, and lies beside the turn with the
conversation's drafts, so it goes when they go (:func:`keep`). Nothing else reads it.

**A change made from it is bound to exactly that canvas**: to the digest of the very text the page
sent, steps and starts, not only to the saved revision, which two unsaved canvases can share.

**HQ draws, the operator saves.** An edit made from unsaved changes, and every edit that holds a
start, is staged as ``playbook.draw``: a card with no Confirm, whose only way is the canvas
(`ask_operations.canvas_only`). A start here is a few chosen fields, never a whole automation: what
it starts for, which project and which webhook, each picked by index from this turn's lists and
checked with the automations' own rules. What HQ leaves open stays *Not finished* on the canvas.

Read `docs/invariants/flow-canvas.md` first.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import re
import uuid

from . import ask_library, ask_store, error_text
from . import automations as model
from .ask_library import Refused
from .error_text import said

#: As a library draft's (`ask_store.DRAFT_MAX_BYTES`).
CANVAS_MAX_BYTES = ask_store.DRAFT_MAX_BYTES
STARTS_MAX = 64
START_NAME_MAX = 120
PARTS_MAX = 40
OPS = ("create", "change", "remove")
_REF_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")
_CONFIG = {"name", "trigger", "action", "policy"}
_WHEN = {"kind", "cadence", "at", "tz"}


class BadCanvas(Exception):
    """The canvas a message carries can't be taken. ``detail`` is for the operator."""

    def __init__(self, detail: str) -> None:
        super().__init__(detail)
        self.detail = detail


def _bad() -> BadCanvas:
    return BadCanvas(
        said(
            "the canvas can't be read as it is; leave it out of the message",
            "errorsHq.canvas.unreadable",
        )
    )


# ---- what a message carries ----------------------------------------------------------------------


def _start(raw: object) -> dict:
    if not isinstance(raw, dict) or raw.get("op") not in OPS:
        raise _bad()
    op, ref, flow, name = (raw.get(k) for k in ("op", "ref", "flow", "name"))
    revision = raw.get("revision")
    if (
        not isinstance(ref, str)
        or not _REF_RE.match(ref)
        or not isinstance(flow, str)
        or not isinstance(name, str)
    ):
        raise _bad()
    if op != "create" and (not isinstance(revision, int) or isinstance(revision, bool)):
        raise _bad()
    out = {"op": op, "ref": ref, "flow": flow[:64], "name": name[:START_NAME_MAX]}
    if op != "create":
        out["revision"] = revision
    if op != "remove":
        config = raw.get("config")
        if not isinstance(config, dict) or not set(config) <= _CONFIG:
            raise _bad()
        out["config"] = config
        if isinstance(raw.get("needs"), str) and raw["needs"]:
            out["needs"] = raw["needs"][:300]
    return out


def _encoded_secret(files: dict, secrets: list[str]) -> bool:
    """A file kept as base64 holds a stored secret, which the text guard can't see."""
    for value in files.values():
        if not isinstance(value, dict):
            continue
        try:
            data = base64.b64decode(value.get("base64") or "", validate=True)
        except (binascii.Error, ValueError):
            return True
        text = data.decode("utf-8", "replace")
        if ask_library.guard_all(text, secrets) != text:
            return True
    return False


def check(raw: object) -> dict:
    """The canvas as it is kept: ``raw`` is the page's own JSON text, so its digest is the same on
    both sides. ``{id, name, revision, files, starts, digest}``; ``digest`` is empty when a stored
    secret was taken out, and no change can then be made from it. Raises :class:`BadCanvas`.
    Blocking."""
    from . import template_secrets
    from .playbooks import store

    if not isinstance(raw, str):
        raise _bad()
    data = raw.encode("utf-8", "surrogatepass")
    if len(data) > CANVAS_MAX_BYTES:
        raise BadCanvas(
            said(
                f"this canvas is larger than {CANVAS_MAX_BYTES // 1024} KiB; leave it out of the "
                "message",
                "errorsHq.canvas.tooLarge",
                kib=str(CANVAS_MAX_BYTES // 1024),
            )
        )
    try:
        body = json.loads(raw)
    except (ValueError, RecursionError):
        raise _bad() from None
    if not isinstance(body, dict) or set(body) != {"id", "revision", "files", "starts"}:
        raise _bad()
    revision, starts = body["revision"], body["starts"]
    if revision is not None and not isinstance(revision, str):
        raise _bad()
    if not isinstance(starts, list) or len(starts) > STARTS_MAX:
        raise _bad()
    starts = [_start(s) for s in starts]
    if len({s["ref"] for s in starts}) != len(starts) or (starts and revision is None):
        raise _bad()
    try:
        tree = store.tree_from_files(body["files"])
        pid = store._identity_id(tree)
        files, documents = store._files_of(tree)
    except store.StoreError:
        raise _bad() from None
    if revision is not None:
        # A canvas of a saved playbook is that playbook's, and one the operator may change.
        try:
            saved = store.get_playbook(body["id"])
        except store.StoreError:
            raise _bad() from None
        if pid != body["id"] or not saved.get("editable"):
            raise _bad()
    try:
        secrets = template_secrets.redaction_values()
    except template_secrets.RedactionUnavailable as e:
        raise BadCanvas(error_text.of(e)) from None
    identity = (documents.get("playbook.toml") or {}).get("identity") or {}
    content = {"name": str(identity.get("name") or pid), "files": files, "starts": starts}
    clean = ask_library.guard_all(content, secrets)
    hidden = _encoded_secret(files, secrets)
    if hidden:
        clean["files"] = {p: v for p, v in clean["files"].items() if isinstance(v, str)}
    return {
        "id": pid,
        "revision": revision,
        "digest": "" if hidden or clean != content else hashlib.sha256(data).hexdigest(),
        **clean,
    }


def keep(cid: str, turn_id: str, canvas: dict) -> None:
    """Beside the turn, before the turn is written. Raises ``ask_store.StoreRefused``. Blocking."""
    ask_store.keep_canvas(cid, turn_id, json.dumps(canvas, ensure_ascii=False).encode())


def read(cid: str, turn_id: str) -> dict | None:
    """The canvas this turn's message carried, or None. Blocking."""
    try:
        canvas = json.loads(ask_store.read_canvas(cid, turn_id))
    except (OSError, ValueError):
        return None
    return canvas if isinstance(canvas, dict) else None


NOTE = (
    "[{product}, not {user}: this message was sent from the canvas of the playbook {name} "
    "(id {id}). flow_on_canvas reads it as it is there now, with what isn't saved.]"
)


# ---- the flow HQ reads ---------------------------------------------------------------------------


def _trigger_of(start: dict) -> dict:
    trigger = (start.get("config") or {}).get("trigger")
    return trigger if isinstance(trigger, dict) else {}


def _project_of(start: dict) -> str:
    action = (start.get("config") or {}).get("action") or {}
    inputs = action.get("inputs") if isinstance(action, dict) else None
    return str((inputs or {}).get("project_id") or "") if isinstance(inputs, dict) else ""


def _starts(read: dict, canvas: dict | None) -> list[dict]:
    """What starts the playbook as the canvas has it: the saved ones, less what was removed there,
    with what was changed or added there. Its own order, so an index means one thing all turn."""
    edits = {s["ref"]: s for s in (canvas or {}).get("starts") or []}
    out = []
    for s in read.get("starts") or []:
        e = edits.pop(s["id"], None)
        if e and e["op"] == "remove":
            continue
        out.append(
            {
                "ref": s["id"],
                "revision": e["revision"] if e else s["revision"],
                "name": e["name"] if e else s["name"],
                "flow": s["flow_id"],
                "project": _project_of(e) if e else s["project_id"],
                "trigger": _trigger_of(e) if e else s["trigger"],
                "state": "changed here, not saved" if e else "on" if s["enabled"] else "off",
                **({"needs": e["needs"]} if e and e.get("needs") else {}),
            }
        )
    out += [
        {
            "ref": e["ref"],
            "revision": None,
            "name": e["name"],
            "flow": e["flow"],
            "project": _project_of(e),
            "trigger": _trigger_of(e),
            "state": "new here, not saved",
            **({"needs": e["needs"]} if e.get("needs") else {}),
        }
        for e in edits.values()
        if e["op"] == "create"
    ]
    return out


async def flow_on_canvas(app, operator, canvas: dict | None, pid: str, path: str = ""):
    """``(what the model reads, what this turn remembers)``. The canvas the message carried when it
    is that playbook's (or none is named), else the saved playbook as the canvas would open it."""
    here = canvas if canvas and pid in ("", canvas["id"]) else None
    if here is None and not pid:
        raise Refused(
            "this message carries no canvas; pass the id of a playbook list_playbooks returned",
            "no_canvas",
        )
    pid = pid or here["id"]
    saved, starts = None, {"starts": [], "projects": []}
    if here is None or here["revision"] is not None:
        saved = await ask_library._get(app, operator, f"/api/playbooks/{pid}", "that playbook")
        starts = await ask_library._get(app, operator, f"/api/flows/starts/{pid}", "its starts")
    unsaved = here is not None and (
        saved is None
        or saved.get("revision") != here["revision"]
        or bool(here["starts"])
        or not await asyncio.to_thread(ask_library._same_playbook, here["files"], saved)
    )
    base = here if unsaved else saved
    files = base.get("files") if isinstance(base.get("files"), dict) else {}
    secrets = await asyncio.to_thread(ask_library._secrets)
    shown = await asyncio.to_thread(ask_library._files_for_model, files, secrets, path)
    rows = _starts(starts, here)
    projects = starts.get("projects") or []
    names = {p["id"]: p["name"] for p in projects}
    known = {
        "id": pid,
        "unsaved": unsaved,
        "digest": here["digest"] if unsaved else "",
        "revision": str((here["revision"] if unsaved else saved.get("revision")) or ""),
        "editable": True if unsaved else bool(saved.get("editable")),
        "files": files,
        "name": str(base.get("name") or pid),
        "whole": {p for p in shown["files"] if p not in shown["cut"]},
        "starts": rows,
        "projects": projects,
    }
    short = ask_library._short
    out = {
        "id": pid,
        "name": short(base.get("name"), 120, secrets),
        "saved": not unsaved,
        "editable": known["editable"],
        "starts": [
            {
                "start_index": i,
                "name": short(s["name"], START_NAME_MAX, secrets),
                "workflow": s["flow"],
                "when": s["trigger"],
                "project": short(names.get(s["project"], ""), 120, secrets),
                "state": s["state"],
                **({"needs": short(s["needs"], 300, secrets)} if s.get("needs") else {}),
            }
            for i, s in enumerate(rows)
        ],
        "projects": [
            {
                "project": i,
                "name": short(p["name"], 120, secrets),
                **({} if p["ready"] else {"has_other_steps": True}),
            }
            for i, p in enumerate(projects)
        ],
    }
    if starts.get("unreadable"):
        out["starts_unreadable"] = starts["unreadable"]
    # Whole, not field by field: a webhook's conditions are free text too. The files are guarded.
    return {**ask_library.guard_all(out, secrets), **shown}, known


# ---- the parts there are -------------------------------------------------------------------------


async def read_parts(app, operator, project_id: str | None) -> dict:
    return await ask_library._get(
        app,
        operator,
        "/api/flows/nodes" + (f"?project_id={project_id}" if project_id else ""),
        "the list of parts",
    )


def _part(node: dict, index: int, secrets: list[str]) -> dict:
    short = ask_library._short
    label = short(node["label"] or node["op"], 120, secrets)
    step = node.get("step") or {}
    out = {
        "index": index,
        "group": node["source"],
        "untrusted_name" if node.get("outside") else "name": label,
        **({"does": node["op"]} if node["op"] and node["label"] else {}),
        **({"about": about} if (about := short(node["detail"], 160, secrets)) else {}),
        "use": node["now"] or ["not in a flow yet"],
        **({"not_ready": node["reason"]} if node["reason"] else {}),
    }
    if step and not step.get("reason"):
        # What a playbook's step holds for it, to write as it stands.
        out["step"] = {"actor": step["actor"], **({"role": r} if (r := step.get("role")) else {})}
    return out


def parts(body: dict, seen: dict[str, int], query: str, group: str) -> dict:
    """At most `PARTS_MAX` rows, best match first, and how many more there are. ``seen`` gives every
    part one index for the whole turn. Blocking."""
    nodes = body.get("nodes") or []
    sources = [s["id"] for s in body.get("sources") or []]
    if group and group not in sources:
        raise Refused(f"group must be one of {', '.join(sources)}")
    words = [w for w in re.findall(r"\w+", query.casefold()) if len(w) > 1]
    found = []
    for at, n in enumerate(nodes):
        if group and n["source"] != group:
            continue
        name = f"{n['label']} {n['op'] or ''}".casefold()
        about = f"{n['group']} {n['source']} {n['detail']}".casefold()
        score = sum(3 * (w in name) + (w in about) for w in words)
        if words and not score:
            continue
        found.append((-score, at, n))
    found.sort(key=lambda f: f[:2])
    secrets = ask_library._secrets()
    rows = []
    for _score, _at, n in found[:PARTS_MAX]:
        rows.append(_part(n, seen.setdefault(n["type"], len(seen)), secrets))
    out: dict = {
        "parts": rows,
        "groups": {s["id"]: s["total"] for s in body.get("sources") or [] if s["ok"]},
    }
    if away := {s["id"]: s["reason"] for s in body.get("sources") or [] if not s["ok"]}:
        out["not_listed"] = away
    if more := len(found) - len(rows):
        out["more"] = f"{more} more not shown; narrow with query or group"
    return ask_library.guard_all(out, secrets)


# ---- the starts HQ drafts ------------------------------------------------------------------------


def _index(raw: object, rows: list, name: str) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or not 0 <= raw < len(rows):
        raise Refused(f"{name} must be an index flow_on_canvas returned in this turn", "bad_index")
    return raw


def _webhook(raw: object, seen: dict[str, int], body: dict | None) -> tuple[str, str]:
    """``(id, name)`` of the webhook an index of this turn's flow_parts names."""
    kind = next((t for t, i in seen.items() if i == raw and not isinstance(raw, bool)), "")
    if not kind.startswith("webhook:"):
        raise Refused("webhook_index must be a webhook's index flow_parts returned", "bad_index")
    node = next((n for n in (body or {}).get("nodes") or [] if n["type"] == kind), None)
    if node is None:
        raise Refused("that webhook no longer exists", "not_available")
    return kind.removeprefix("webhook:"), str(node["label"])


def _when(raw: object, webhook: object, seen: dict[str, int], body: dict | None):
    """``(trigger, webhook name)``. A webhook HQ doesn't name is left open."""
    if not isinstance(raw, dict) or not set(raw) <= _WHEN:
        raise Refused(
            "when is {kind: schedule, cadence, tz?}, {kind: once, at, tz?}, {kind: manual} or "
            "{kind: webhook}"
        )
    if raw.get("kind") == "webhook":
        wid, name = ("", "") if webhook is None else _webhook(webhook, seen, body)
        return {"kind": "webhook", "webhook_id": wid}, name
    if webhook is not None:
        raise Refused("webhook_index goes with when {kind: webhook}")
    import time

    try:
        return model.validate_trigger(raw, now=time.time()), ""
    except model.AutomationError as e:
        raise Refused(f"when is not valid: {error_text.of(e)}", "invalid") from None


def starts(raw: object, flow: dict, flows: dict, seen: dict[str, int], body: dict | None) -> list:
    """`propose_library`'s ``starts`` as the draft holds them. ``flows``: the workflows of the
    playbook as the change leaves it. Blocking."""
    if not isinstance(raw, list) or not 0 < len(raw) <= STARTS_MAX:
        raise Refused(f"starts must be a list of 1 to {STARTS_MAX}")
    if not flow["revision"]:
        raise Refused(
            "refused: a playbook that was never saved has no starts yet; save it, add it to a "
            "project, then add what starts it",
            "not_saved",
        )
    out, touched = [], set()
    keys = {"op", "start_index", "workflow", "name", "when", "webhook_index", "project"}
    for s in raw:
        if not isinstance(s, dict) or not set(s) <= keys:
            raise Refused(f"a start takes only {', '.join(sorted(keys))}")
        op = s.get("op")
        if op not in ("add", "change", "remove"):
            raise Refused("a start's op must be add, change or remove")
        row: dict = {"op": op}
        if op == "add":
            flow_id = s.get("workflow") or (next(iter(flows)) if len(flows) == 1 else None)
            if flow_id not in flows:
                raise Refused(f"workflow must be one of {', '.join(flows)}")
            name = s.get("name")
            row.update(ref=str(uuid.uuid4()), flow=flow_id, name=name)
            if s.get("when") is None:
                raise Refused("a new start needs when")
        else:
            i = _index(s.get("start_index"), flow["starts"], "start_index")
            if i in touched:
                raise Refused("each start is named once")
            touched.add(i)
            at = flow["starts"][i]
            row.update(ref=at["ref"], flow=at["flow"], name=at["name"], revision=at["revision"])
            if at["flow"] not in flows and op == "change":
                raise Refused("that start's workflow is removed by this change; remove it too")
            if s.get("workflow") not in (None, at["flow"]):
                raise Refused("a start keeps its workflow; remove it and add one")
            if op == "change" and s.get("name") is not None:
                row["new_name"] = s["name"]
        for k in ("name", "new_name"):
            v = row.get(k)
            if k in row and (not isinstance(v, str) or not v.strip() or len(v) > START_NAME_MAX):
                raise Refused(f"a start's name is a short text of at most {START_NAME_MAX}")
        if op != "remove":
            if s.get("when") is not None:
                trigger, hook = _when(s["when"], s.get("webhook_index"), seen, body)
                row.update(trigger=trigger, **({"webhook": hook} if hook else {}))
            elif s.get("webhook_index") is not None:
                raise Refused("webhook_index goes with when {kind: webhook}")
            if s.get("project") is not None:
                p = flow["projects"][_index(s["project"], flow["projects"], "project")]
                row.update(project_id=p["id"], project=p["name"])
            if op == "change" and not {"new_name", "trigger", "project_id"} & set(row):
                raise Refused("a changed start names what changes: name, when or project")
        out.append(row)
    return out


async def prepare_edit(
    args: dict, flow: dict, *, seen: dict[str, int], parts_body: dict | None, outside: bool
) -> dict:
    """`playbook.edit` made from what flow_on_canvas read: on the unsaved canvas, or with starts.
    What `ask_library.prepare` stages. Raises :class:`Refused`."""
    from .ask_operations import CATALOG

    pid = flow["id"]
    if not flow["editable"]:
        raise Refused(
            "refused: that playbook is read-only (bundled or from the gallery); duplicate it "
            "first, then edit the copy",
            "read_only",
        )
    if flow["unsaved"] and not flow["digest"]:
        raise Refused(
            "refused: this canvas holds a stored secret, so no change can be made from it; the "
            "operator has to take it out first",
            "credential",
        )
    current = flow["files"]
    merged = ask_library._merge(
        current,
        ask_library._text_files(args.get("files") or {}, "files"),
        ask_library._removals(args.get("remove")),
        flow["whole"],
    )
    ident = await asyncio.to_thread(ask_library._validate_playbook, merged)
    if ident["id"] != pid:
        raise Refused("refused: an edit keeps the playbook's identity.id")
    diff = ask_library._diff(current, merged)
    drafted = []
    if args.get("starts") is not None:
        flows = await asyncio.to_thread(_flows, merged)
        drafted = await asyncio.to_thread(starts, args["starts"], flow, flows, seen, parts_body)
    if not diff and not drafted:
        raise Refused("that edit changes nothing")
    counts = ask_library._edit_counts(diff)
    draft = {
        "files": merged,
        "before": {d["path"]: current.get(d["path"]) for d in diff},
        "revision": flow["revision"],
        "canvas": flow["digest"],
        "starts": drafted,
        **({"outside": True} if outside else {}),
    }
    return ask_library._staged(
        CATALOG["playbook.draw"],
        "",
        flow["name"],
        {"changed": counts["changed"], "starts": len(drafted)},
        draft,
    )


def _flows(files: dict) -> dict:
    """The workflow ids of a valid bundle, in the playbook's order."""
    from .playbooks import store

    tree = store.tree_from_files(files)
    return store._validate(tree, store._identity_id(tree))["flows"]
