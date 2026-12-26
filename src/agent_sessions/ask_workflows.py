"""HQ and the workflow gallery (#2731, epic #2603): read the gallery, propose one item on a card.

HQ (a model) reads the gallery the way its page does (``GET /api/workflows/definitions``, as the
asking operator) and proposes ONE thing: ``workflow.install`` sets a gallery item up with answers
HQ filled in. What a setup creates are ordinary building blocks (an automation, a prompt
template, a specialist, a skill; a mission item: one automation over a deployed playbook), and
afterwards the automation is the truth (#2653). So there is nothing here about what was set up:
no list of installed workflows, no runs, no results, and no change tool. HQ changes an
automation, a template or a specialist with the cards it already has.

**An adapter, never a second installer.** Staging IS the installer's preview (``POST
/api/workflows/preview``): what it refuses, HQ is told in its own words and no card is made. The
card's bound draft holds what the preview returned (the resolved answers, the building blocks
with new or reused, the server's lines, the project of a mission item, the engine, ``run_now``,
the request id and the ``bound_digest``), and the tap sends exactly that to the installer's own
route (``POST /api/workflows``) with ``consent: true``. Anything the digest covers that moved in
between is the installer's 409 and nothing is set up. One card is one request id, so a second
tap is the same install operation and never a second automation.

**Always the operator's tap.** The operation is *widens* (`hq_authority.CLASS_OF`) and card-only
(`ask_operations.card_only`), and a voice never confirms it (`voice_calls._voice_operation`).

**No agent-written text in the list.** `list_workflows` returns bundled definition text and
server facts: `ITEM_KEYS`, `QUESTION_KEYS`, `BLOCK_KEYS` and `PROJECT_KEYS` are the whole of it
(a test pins them). A project's name in a mission item's list is the operator's own. That is why
it is a read HQ may act after (`TRUSTED_READS`).

**A mission item runs only in a project the server offered.** ``project`` must be an id this
turn's `list_workflows` returned for that item; the installer then checks it again.

**A card proposed after untrusted text says so.** ``after_untrusted`` is set by the server at
staging from the turn's and the conversation's taint, inside the bound draft: the card shows a
note above the answers, and the model cannot clear it.

Ids: a definition must be one ``list_workflows`` returned in THIS turn
(`ask_orchestrator._Turn.workflows`).
"""

from __future__ import annotations

import asyncio
import re
import uuid
from typing import TYPE_CHECKING

from . import asgi_call
from .ask_library import Refused

if TYPE_CHECKING:
    from .ask_operations import Operation

GROUP = "workflow"
OP_ID = "workflow.install"
#: The inverse of a setup HQ ran itself (#2792): reached only through Undo (`ask_undo`), the
#: Commander's own tap; no HQ tool stages it.
UNDO_ID = "workflow.undo"
#: Everything `list_workflows` says about one gallery item.
ITEM_KEYS = frozenset(
    {"definition_id", "title", "summary", "can_run_once_now", "questions", "sets_up", "needs"}
)
#: … plus, on a mission item only, the projects the server offers for it.
MISSION_ITEM_KEYS = ITEM_KEYS | {"projects"}
#: One question. ``default`` and ``choices`` only where the definition has them.
QUESTION_KEYS = frozenset({"name", "type", "label", "required", "default", "choices"})
#: One building block of an item: which kind of object, and what it is called.
BLOCK_KEYS = frozenset({"kind", "name"})
#: One project a mission item may run in: ready, or the server's reason why not.
PROJECT_KEYS = frozenset({"id", "name", "ready", "reason"})
#: One block on the card: the preview's own row, as the setup form shows it.
CARD_BLOCK_KEYS = ("kind", "name", "detail", "new")
#: Characters of a definition's summary in the list.
SUMMARY_MAX = 300
#: Draft paths whose values the SERVER issued (the installer's preview), never model text: the
#: idempotency id, the digest the consent is bound to, the rendered lines, the blocks, the
#: project of a mission item and the engine.
TRUSTED_DRAFT_PATHS: frozenset[tuple[str, ...]] = frozenset(
    {
        ("request_id",),
        ("bound_digest",),
        ("lines",),
        ("blocks",),
        ("project",),
        ("engine",),
        ("definition_id",),
    }
)
#: A schedule the preview takes when a mission item's own question has no default: the read of
#: its projects must not depend on an answer.
_ANY_SCHEDULE = "daily 08:00"
CHANGED_SAID = "What this would set up or do changed since the card was made"


def _ops():
    from . import ask_operations

    return ask_operations


def install_mod():
    from .workflows import install

    return install


# ---- reads ---------------------------------------------------------------------------------------


def _question_row(q: dict) -> dict:
    out = {
        "name": str(q.get("name") or ""),
        "type": str(q.get("type") or ""),
        "label": str(q.get("label") or ""),
        "required": bool(q.get("required")),
    }
    if q.get("default"):
        out["default"] = str(q["default"])
    if q.get("choices"):
        out["choices"] = [str(c) for c in q["choices"]]
    return out


def _need_said(n: dict) -> str:
    """One thing a definition still needs, in the installer's own words."""
    return " ".join(str(n.get(k) or "").strip() for k in ("title", "detail")).strip()


def _project_row(p: dict) -> dict:
    return {
        "id": str(p.get("id") or ""),
        "name": str(p.get("name") or "")[:120],
        "ready": bool(p.get("ready")),
        "reason": str(p.get("reason") or "")[:300],
    }


async def _offered(app, operator, d: dict) -> list[dict]:
    """The projects the server offers for a mission item: those that have its playbook deployed,
    each ready or with the reason. The definitions route does not carry them, so this asks the
    installer's preview (which writes nothing) exactly as the setup form does."""
    answers = {
        str(q["name"]): str(q.get("default") or _ANY_SCHEDULE)
        for q in d.get("questions") or []
        if isinstance(q, dict) and q.get("type") == "schedule" and q.get("name")
    }
    body = {"definition_id": d["id"], "answers": answers, "request_id": uuid.uuid4().hex[:16]}
    r = await asgi_call.call(app, operator, "POST", "/api/workflows/preview", body)
    if r.status != 200 or not isinstance(r.body, dict):
        return []
    return [
        _project_row(p)
        for p in r.body.get("projects") or []
        if isinstance(p, dict) and isinstance(p.get("id"), str) and p["id"]
    ]


def _item_row(d: dict) -> dict:
    return {
        "definition_id": d["id"],
        "title": str(d.get("title") or "")[:120],
        "summary": str(d.get("summary") or "")[:SUMMARY_MAX],
        "can_run_once_now": bool(d.get("first_run")),
        "questions": [_question_row(q) for q in d.get("questions") or [] if isinstance(q, dict)],
        # The ordinary objects a setup of this item creates: which kinds, and their names.
        "sets_up": [
            {"kind": str(b.get("kind") or ""), "name": str(b.get("name") or "")[:120]}
            for b in d.get("blocks") or []
            if isinstance(b, dict)
        ],
        # What is missing before it can be set up; empty when it is ready.
        "needs": [_need_said(n)[:300] for n in d.get("needs") or [] if isinstance(n, dict)],
    }


async def list_workflows(app, operator, args: dict | None = None) -> tuple[dict, dict]:
    """The gallery as the model may see it. Returns ``(result, known)`` with ``known = {id:
    {"title", "mission", "projects": {project id: name}}}``: what a card of this turn may name.

    Nothing about what was set up: no automation, run or result. Bundled text and server facts
    only (`ITEM_KEYS`)."""
    r = await asgi_call.call(app, operator, "GET", "/api/workflows/definitions", None)
    if r.status != 200 or not isinstance(r.body, dict):
        raise Refused("refused: the workflow gallery could not be read just now", "not_available")
    items: list[dict] = []
    known: dict = {}
    for d in r.body.get("definitions") or []:
        if not isinstance(d, dict) or not isinstance(d.get("id"), str):
            continue
        row = _item_row(d)
        mission = isinstance(d.get("mission"), dict)
        projects: dict[str, str] = {}
        if mission:
            row["projects"] = await _offered(app, operator, d)
            projects = {p["id"]: p["name"] for p in row["projects"]}
        known[d["id"]] = {"title": row["title"], "mission": mission, "projects": projects}
        items.append(row)
    return {"items": items}, known


# ---- facts ---------------------------------------------------------------------------------------


async def facts(op: Operation, target: str, fields: dict, app, operator) -> dict | None:
    """What a gallery card binds besides its draft: nothing. It has no target yet, and what it
    would DO is bound by the installer's own digest, checked by its route at the tap.

    An Undo of a setup (`UNDO_ID`, #2792) binds the automation that setup made: its name, its
    revision (the delete's compare-and-set) and whether it is still exactly as the setup left it
    (``unchanged``): the setup is finished, its record still names this automation and the
    automation names the setup, the automation is at the revision the setup left
    (`install.left_as`: an edit, a switch off, a pause or a held re-approval since each moved it;
    a run did not), and the template it made is at the ``updated_at`` it left
    (``template_at``, which the delete checks again). The setup's record is read in the
    installer's store, never through a `/api/workflows` route. None when the automation is
    gone."""
    if op.id != UNDO_ID:
        return {}
    from . import templates as tstore
    from .ask_operations import TITLE_MAX

    wid = str(fields.get("wid") or "")
    a = await asgi_call.call(app, operator, "GET", f"/api/automations/{target}", None)
    if a.status != 200 or not isinstance(a.body, dict):
        return None
    left = await asyncio.to_thread(install_mod().left_as, wid)
    origin = a.body.get("made_from") if isinstance(a.body.get("made_from"), dict) else {}
    revision = a.body.get("revision")
    unchanged = (
        left is not None
        and left["automation_id"] == target
        and origin.get("install") in (None, wid)  # a mission item gets its origin at hand-over
        and isinstance(revision, int)
        and revision == left["revision"]
    )
    template_at = None
    if unchanged and left["template"] is not None:
        tid, template_at = left["template"]

        def _template_unchanged() -> bool:
            try:
                return tstore.get_template(tid)["updated_at"] == template_at
            except Exception:  # noqa: BLE001 — gone or unreadable: not as the setup left it
                return False

        unchanged = await asyncio.to_thread(_template_unchanged)
    return {
        "name": str(a.body.get("name") or "")[:TITLE_MAX],
        "revision": revision if isinstance(revision, int) else 0,
        "unchanged": bool(unchanged),
        # A fact is a string, an int or a bool (`ask_store._admit_values`): the exact float, as
        # its shortest repr, which the route reads back as an exact decimal (`parse_fence`).
        "template_at": repr(template_at) if template_at is not None else None,
    }


# ---- the catalog ---------------------------------------------------------------------------------


def _content(fields: dict) -> dict:
    c = fields.get("_content")
    if not isinstance(c, dict):
        raise ValueError("a workflow card runs only with its bound draft")
    return c


def _install_route(target: str, f: dict, x: dict):
    c = _content(f)
    project = c.get("project") if isinstance(c.get("project"), dict) else None
    return (
        "POST",
        "/api/workflows",
        {
            "definition_id": c["definition_id"],
            "answers": c["answers"],
            "request_id": c["request_id"],
            "run_now": c["run_now"],
            # A mission item names its project and no agent; every other item the agent the
            # preview resolved, so the tap confirms the one the card's lines were made for.
            **({"project_id": project["id"]} if project else {"engine": c["engine"]}),
            "consent": True,
            "bound_digest": c["bound_digest"],
        },
    )


def _undo_route(target: str, f: dict, x: dict):
    # Documents the route the Undo ends on; `_undo_run` calls it with its revision and template.
    return "DELETE", f"/api/automations/{target}", None


async def _undo_run(cid: str, target: str, fields: dict, facts: dict, app, operator) -> dict:
    """The Undo's one effect: the automation's own delete with ``template=1``, at the revision
    read at the tap (the binding check before this already made a revision that moved since the
    Undo was staged ``stale``), so a change landing in between is the route's 409. Only while
    the setup is exactly as HQ left it."""
    ops = _ops()
    if not facts.get("unchanged"):
        return {"state": ops.STALE, "outcome": UNDO_CHANGED + "."}
    r = await asgi_call.call(
        app,
        operator,
        "DELETE",
        f"/api/automations/{target}",
        None,
        query=f"revision={int(facts['revision'])}&template=1"
        + (
            f"&template_revision={facts['template_at']}"
            if isinstance(facts.get("template_at"), str)
            and _NUMBER_RE.fullmatch(facts["template_at"])
            else ""
        ),
    )
    if 200 <= r.status < 300:
        state, said = _undone_said(r.status, r.body, facts)
        return {"state": state, "outcome": said}
    return {"state": ops.FAILED, "outcome": _not_undone(r.status, str(r.detail or ""), facts)}


_NUMBER_RE = re.compile(r"[0-9][0-9.e+-]{0,40}")

#: Why an Undo of a setup did nothing: the Commander (or anyone) changed it since.
UNDO_CHANGED = (
    "Not undone: you changed it since HQ set it up. Its automation is as you left it; delete it "
    "there if you want it gone"
)


def _undone_said(status: int, body: object, facts: dict) -> tuple[str, str]:
    ops = _ops()
    if not 200 <= status < 300 or not isinstance(body, dict):
        return ops.FAILED, ""
    kept = ""
    if body.get("template") == "kept":
        why = str(body.get("template_reason") or "").strip()
        kept = f" Its prompt template stays{f': {why}' if why else ''}."
    return ops.DONE, (
        "Undone: the automation HQ set up is deleted"
        + (", with its prompt template." if body.get("template") == "deleted" else ".")
        + kept
        + " Runs it already made, and its project, folder, specialist and skills, stay."
    )


def _not_undone(status: int, detail: str, facts: dict) -> str:
    if status in (404, 409):
        return UNDO_CHANGED + "."
    return f"Not undone: {detail or 'refused'}. Nothing was deleted."


def _installed_said(status: int, body: object, facts: dict) -> tuple[str, str]:
    ops = _ops()
    if not 200 <= status < 300 or not isinstance(body, dict):
        return ops.FAILED, ""
    state = body.get("state")
    if state == "ready":
        first = body.get("first_run")
        if first == "started":
            return ops.DONE, "Set up and switched on. Its first run started."
        if first == "uncertain":
            return ops.DONE, (
                "Set up and switched on. Whether its first run started is not known; the "
                "automation's page says so, and Run now starts one."
            )
        if first in ("refused", "failed"):
            return ops.DONE, (
                "Set up and switched on. Its first run did not start; Run now on the "
                "automation's page tries again."
            )
        return ops.DONE, "Set up and switched on. It runs on its schedule."
    if state == "installing":
        return ops.UNCONFIRMED, "Its setup is still running. Open the setup to see it finish."
    error = str(body.get("error") or "").strip()
    return ops.PARTLY_DONE, (
        f"Its setup stopped part-way{f': {error}' if error else ''}. What exists so far is kept; "
        "Continue setup finishes it."
    )


def _not_installed(status: int, detail: str, facts: dict) -> str:
    if status == 409:
        # The installer's digest no longer matches what the card showed (or the item now needs
        # something): the same answer the setup form gets.
        return f"{CHANGED_SAID}. Nothing was set up. Ask HQ to propose it again."
    return f"Not set up: {detail or 'refused'}. Nothing was set up."


def _describe(f: dict, x: dict) -> str:
    if f.get("mission"):
        # What each run then does (a mission that waits for approval) is in the server's own
        # lines on the card; nothing about it is worded here.
        return (
            "Sets up one automation over the playbook deployed in the project below, within "
            "exactly what is listed. It creates nothing else."
        )
    return (
        "Sets up the building blocks below with your answers and turns the automation on. From "
        "then it starts an agent by itself, within exactly what is listed."
        + (" It also runs once now." if f.get("run_now") else "")
    )


def workflow_ops() -> tuple[Operation, ...]:
    Operation = _ops().Operation  # noqa: N806 — the dataclass, imported late (a cycle otherwise)
    return (
        Operation(
            OP_ID,
            GROUP,
            "install",
            "Set up workflow",
            "Set up",
            "external",
            "none",
            ("run_now", "mission", "wid", "automation_id"),
            _install_route,
            _describe,
            _installed_said,
            _not_installed,
            draft=True,
            verb_of=lambda f, x: "Set up and run now" if f.get("run_now") else "Set up",
        ),
        Operation(
            UNDO_ID,
            GROUP,
            "undo",
            "Undo a setup HQ made",
            "Undo",
            "destructive",
            "automation",
            ("wid",),
            _undo_route,
            lambda f, x: (
                f"Deletes the automation {x.get('name') or 'HQ set up'} and the prompt template "
                "that setup made, only while it is exactly as HQ left it. Runs it already made "
                "stay."
            ),
            _undone_said,
            _not_undone,
            run=_undo_run,
        ),
    )


# ---- staging -------------------------------------------------------------------------------------


def _derived_ids(request_id: str) -> tuple[str, str]:
    """``(setup id, automation id)`` the installer derives from this card's request id: where the
    settled card links to. The same ids its route returns (`install.workflow_id`,
    `install.automation_id`), known before the tap because one card is one operation."""
    from .workflows import install

    wid = install.workflow_id(request_id)
    return wid, install.automation_id(wid)


def _answers_arg(args: dict) -> dict:
    answers = args.get("answers")
    if answers is None:
        return {}
    if not isinstance(answers, dict) or not all(isinstance(k, str) for k in answers):
        raise Refused("answers is an object: question name → answer", "bad_arguments")
    return answers


def _refusal(r, fallback: str) -> Refused:
    """The installer's own refusal, said to HQ. A 4xx it explains is HQ's to correct (an answer
    the definition does not take); anything else is not available right now."""
    detail = str(r.detail or "").strip()
    code = "bad_arguments" if r.status in (400, 404, 422) else "not_available"
    return Refused(f"refused: {detail or fallback}", code)


def _labelled(questions: list, answers: dict) -> list[dict]:
    """``[{name, label, value}]`` in the definition's question order: what the card shows."""
    out = []
    for q in questions:
        if not isinstance(q, dict) or q.get("name") not in answers:
            continue
        out.append(
            {
                "name": str(q["name"]),
                "label": str(q.get("label") or q["name"]),
                "value": answers[q["name"]],
            }
        )
    return out


def _card_blocks(blocks: object) -> list[dict]:
    """The preview's building blocks as the card keeps them: kind, name, the server's one line
    and whether this setup makes it (``new``) or uses one that exists."""
    out = []
    for b in blocks if isinstance(blocks, list) else []:
        if not isinstance(b, dict):
            continue
        out.append(
            {
                "kind": str(b.get("kind") or ""),
                "name": str(b.get("name") or ""),
                "detail": str(b.get("detail") or ""),
                "new": b.get("new") is not False,
            }
        )
    return out


async def prepare(
    args: dict,
    *,
    known: dict,
    app,
    operator,
    tainted: bool = False,
) -> dict:
    """What `propose_workflow` stages: ``{op, target, title, fields, draft}``. Raises ``Refused``.
    ``tainted``: the turn or its conversation read untrusted text; the card will say so."""
    op = _ops().CATALOG[OP_ID]
    given = _answers_arg(args)
    did = args.get("definition_id")
    item = known.get(did) if isinstance(did, str) else None
    if not isinstance(item, dict):
        raise Refused(
            "refused: use a definition_id list_workflows returned in this turn", "unknown_target"
        )
    # HQ's own request id (#2792): what it sets up records HQ as its origin (`made_from.by`).
    rid = install_mod().HQ_REQUEST_PREFIX + uuid.uuid4().hex[:24]
    body: dict = {"definition_id": did, "answers": given, "request_id": rid}
    if isinstance(args.get("run_now"), bool):
        body["run_now"] = args["run_now"]
    pid = args.get("project")
    if item.get("mission"):
        # Only a project the server offered for THIS item in this turn. The installer checks it
        # again (deployed there, ready now) and says why when it is not.
        if not isinstance(pid, str) or pid not in (item.get("projects") or {}):
            raise Refused(
                "refused: this item runs in a project that has its playbook deployed; pass "
                "project with an id list_workflows returned for it in this turn",
                "unknown_target",
            )
        body["project_id"] = pid
    elif pid is not None:
        raise Refused("project goes only with an item that lists projects", "bad_arguments")
    r = await asgi_call.call(app, operator, "POST", "/api/workflows/preview", body)
    if r.status != 200 or not isinstance(r.body, dict):
        raise _refusal(r, "that item can't be set up")
    pv = r.body
    defn = pv.get("definition") if isinstance(pv.get("definition"), dict) else {}
    if not pv.get("ready"):
        needs = "; ".join(_need_said(n) for n in pv.get("needs") or [] if isinstance(n, dict))
        raise Refused(
            f"refused: it can't be set up yet ({needs or 'something is missing'}). Say what is "
            "missing; the workflow gallery shows where to fix it",
            "not_available",
        )
    project = None
    if item.get("mission"):
        chosen = pv.get("project") if isinstance(pv.get("project"), dict) else {}
        if chosen.get("id") != pid:  # the preview is for another project than the one named
            raise Refused("refused: that project can't run this item just now", "not_available")
        project = {"id": pid, "name": str(chosen.get("name") or "")}
    title = str(defn.get("title") or did)
    wid, aid = _derived_ids(body["request_id"])
    draft = {
        "definition_id": did,
        "title": title,
        "answers": pv["answers"],
        "shown": _labelled(defn.get("questions") or [], pv["answers"]),
        # The preview's own block list ("What this sets up"), as the setup form shows it.
        "blocks": _card_blocks(pv.get("blocks")),
        # A mission item's project, as the installer resolved it; None for every other item.
        "project": project,
        "request_id": body["request_id"],
        "engine": str(pv.get("engine") or ""),
        "run_now": bool(pv.get("run_now")),
        "lines": [str(x) for x in pv.get("lines") or []],
        "bound_digest": str(pv.get("bound_digest") or ""),
        "after_untrusted": bool(tainted),
    }
    return {
        "op": op,
        "target": "",
        "title": title,
        "fields": {
            "run_now": draft["run_now"],
            "mission": project is not None,
            "wid": wid,
            "automation_id": aid,
        },
        "draft": draft,
    }


# ---- the card's content (GET /api/ask/proposals/{id}/content) ------------------------------------


def content_view(draft: dict) -> dict:
    """What a gallery card shows of its bound draft, for the operator's browser only (never the
    model): the answers by their questions, a mission item's project, the building blocks and the
    installer's own lines, and whether HQ had read untrusted text."""
    project = draft.get("project") if isinstance(draft.get("project"), dict) else None
    return {
        "kind": "workflow",
        "answers": [
            {"label": str(row.get("label") or ""), "value": row.get("value")}
            for row in draft.get("shown") or []
            if isinstance(row, dict)
        ],
        "project": {"name": str(project.get("name") or "")} if project else None,
        "blocks": [
            {k: b.get(k) for k in CARD_BLOCK_KEYS}
            for b in draft.get("blocks") or []
            if isinstance(b, dict)
        ],
        "lines": [str(x) for x in draft.get("lines") or []],
        "after_untrusted": bool(draft.get("after_untrusted")),
    }


def saved(row: dict) -> dict | None:
    """Where a settled card links to: the automation it set up, and the setup itself (which
    offers Continue setup while it is unfinished). Ids the installer derives from the card's
    request id, kept on the card at staging; never model text."""
    fields = row.get("fields") if isinstance(row.get("fields"), dict) else {}
    wid, aid = fields.get("wid"), fields.get("automation_id")
    if not isinstance(wid, str) or not isinstance(aid, str) or not wid or not aid:
        return None
    return {"id": wid, "automation_id": aid}


__all__ = [
    "BLOCK_KEYS",
    "GROUP",
    "ITEM_KEYS",
    "MISSION_ITEM_KEYS",
    "OP_ID",
    "PROJECT_KEYS",
    "QUESTION_KEYS",
    "TRUSTED_DRAFT_PATHS",
    "content_view",
    "facts",
    "list_workflows",
    "prepare",
    "saved",
    "workflow_ops",
]
