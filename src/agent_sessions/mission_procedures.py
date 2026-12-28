"""Apply a procedure to a mission (#1777 S1b, #1613 P4; slice 2 #1797: another project, order).

An **objective** is one project, one procedure from that project's playbook, and that procedure's
inputs (#1613 §1). This module builds the two things the operator applies from:

* **the listing** — a project's DEPLOYED playbook and its procedures, by index, with a digest of
  exactly that list (`listing`): the mission's own project, or one chosen by index from the
  digest-bound project list (`project_list`, #1797 S2b). The client names a procedure only by
  its index plus that digest; a list that changed in between is a 409, never a different one.
* **a mission-local procedure** — a format-5 flow the operator wrote for this mission, validated
  by the bundle loader's own flow validator (`playbooks.validate.flow_document`). Never a bypass.

**Where every probe target comes from** (#1777 D-P4-2, #1076's principle):

* a deployed procedure: ONLY the deployment's recorded, reviewed targets (`review_facts`, written
  at apply from the review the operator confirmed, including any individually confirmed format-2
  default). Current bindings are not re-read, so nothing the operator did not review can become a
  target. The playbook's current revision must BE the deployed revision; otherwise the listing
  says "update the deployment first" — nothing is silently remapped;
* a mission-local procedure: the project's current bindings (`binding.resolve`), and a target
  that would come from a bundle DEFAULT is refused.

Either way each concrete argument passes `missions.validate_probe_args` at the store. An argument
that waits for an upstream step's output (`{{steps.<id>.<slot>}}`) is not a target yet: the row is
written as a required `none` gate carrying its real probe in `pending` (D-P4-3), which no runner
probes and `gate_tally` counts as unmet.

Every function here is BLOCKING (store reads, then one missions transaction); routes run them
through `missions.run_admitted`.
"""

from __future__ import annotations

import copy
import hashlib
import json
import tomllib

from . import mission_plan_document as plan_doc
from . import missions, template_vars
from .error_text import said, said_around
from .playbooks import PlaybookFormatError, binding, schema, store, validate
from .playbooks import deployment_state as state

#: The ONE reason that means "there is no deployment" — every other `_deployment` reason is a
#: deployment that exists but can't be used or read, and must never pass for an absent one.
NO_DEPLOYMENT = "this project has no deployed playbook"


class ProcedureError(missions.MissionError):
    """A refusal the route answers with its status (409: stale or not applicable; 422: invalid)."""


def _digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    ).hexdigest()[:32]


def _current_bundle(playbook_id: str) -> tuple[dict, str]:
    """The validated bundle at its current revision, or `StoreError`. The bundle also carries
    each flow AS AUTHORED (`_documents`), which is what a plan snapshot stores and the store
    re-validates (`mission_plan_document`); parsed from the same tree snapshot it was validated
    from, so the two cannot be different bytes."""
    store.playbook_id(playbook_id)
    with store.root_lock(exclusive=False) as root_fd:
        entry = store._find(store._all_entries(root_fd, strict=True), playbook_id)
    if entry.error or entry.pb is None or entry.revision is None or entry.tree is None:
        raise store.StoreError("the project's playbook is invalid", status=409)
    documents = {}
    for fid in entry.pb["flows"]:
        data = entry.tree.files.get(f"{schema.FLOWS_DIR}/{fid}.toml")
        if data is None:
            raise store.StoreError("the project's playbook is invalid", status=409)
        documents[fid] = tomllib.loads(data.decode("utf-8"))
    return {**entry.pb, "_documents": documents}, entry.revision


def _deployment(project_id: str) -> tuple[dict | None, dict | None, str | None]:
    """`(record, bundle, reason)`: the project's applied deployment and the bundle it deployed, or
    the reason there is none to apply from. Fail closed: a damaged, unsettled or out-of-date
    deployment is a reason, never an empty list that looks like "no playbook"."""
    try:
        record = state.active(project_id)
    except store.StoreError as e:
        return None, None, f"the project's deployment record cannot be read ({e})"
    if record is None:
        return None, None, NO_DEPLOYMENT
    if record["state"] != "applied" or state.pending(record):
        return record, None, "the project's deployment is not settled; finish or recover it first"
    facts = record.get("review_facts")
    deployed = (record.get("applied_paths") or {}).get("revision")
    if (
        not isinstance(facts, dict)
        or not isinstance(facts.get("targets"), list)
        or not isinstance(deployed, str)
        or (record.get("inputs") or {}).get("revision") != deployed
    ):
        return record, None, "the deployment has no recorded review; review and apply it again"
    try:
        bundle, current = _current_bundle(record["playbook_id"])
    except store.StoreError as e:
        return record, None, f"the project's playbook cannot be read ({e.detail})"
    if current != deployed:
        return (
            record,
            None,
            "the playbook changed since this project deployed it; update the deployment first",
        )
    return record, bundle, None


def _reviewed_items(flow_id: str, flow: dict, facts: dict) -> list[dict]:
    """The procedure's evidence with each target taken from the deployment's review, or the
    `ProcedureError` saying why this procedure cannot be applied from it."""
    targets = {t.get("id"): t for t in facts["targets"] if isinstance(t, dict)}
    items: list[dict] = []
    for step in flow["steps"]:
        for item in step["checklist"]:
            t = targets.get(f"flow:{flow_id}:{step['id']}:{item['key']}")
            if t is None or t.get("kind") != "probe" or t.get("probe") != item["probe"]:
                raise ProcedureError(
                    said(
                        "the deployment's review does not cover this procedure; review and apply "
                        "the deployment again",
                        "errorsMissions.procedures.deploymentReviewDoesCover",
                    ),
                    status=409,
                )
            args, pending = t.get("args"), t.get("pending")
            defaults = t.get("default_variables")
            if (
                not isinstance(args, dict)
                or not isinstance(pending, dict)
                or not isinstance(defaults, list)
            ):
                raise ProcedureError(
                    said(
                        "the deployment's review is damaged",
                        "errorsMissions.procedures.deploymentReviewDamaged",
                    ),
                    status=409,
                )
            # FAIL CLOSED ON A BUNDLE DEFAULT (the independent review on #1790). The review
            # record says which targets a bundle default would choose, but NOT which of them the
            # operator individually confirmed: a deployment applies with such targets left
            # unarmed. So a target derived from a default is never a mission's — concrete or
            # waiting — until the deployment records the confirmation itself (a follow-up).
            if defaults:
                raise ProcedureError(
                    said(
                        "a probe target in this procedure comes from a playbook default ("
                        + ", ".join(sorted(str(d) for d in defaults))
                        + "); bind a project value for it and apply the deployment again",
                        "errorsMissions.procedures.probeTargetDefaultApply",
                        list=", ".join(sorted(str(d) for d in defaults)),
                    ),
                    status=409,
                )
            items.append(_item(step, item, args, pending))
    return items


def _item(step: dict, item: dict, args: dict, pending: dict) -> dict:
    title = item["title"]
    if pending:
        # WAITING for an upstream step's output: a `none` gate until the bridge (S1c) turns it
        # into its real probe. It GATES even when the item is optional (Hermes on #1790): a row no
        # runner can probe must never let a mission settle around it. Its own `required` travels
        # in `pending.gate`, which the bridge restores. Unmet in `gate_tally`; probed by nothing.
        return {
            "step": step["id"],
            "key": item["key"],
            "title": title,
            "probe": "none",
            "probe_args": None,
            "pending": {
                "probe": item["probe"],
                "args": copy.deepcopy(args),
                "refs": copy.deepcopy(pending),
                "gate": bool(item["required"]),
            },
            "gate": True,
        }
    missions.validate_probe_args(item["probe"], args)
    return {
        "step": step["id"],
        "key": item["key"],
        "title": title,
        "probe": item["probe"],
        "probe_args": copy.deepcopy(args) or None,
        "pending": None,
        "gate": item["required"],
    }


def _ready_reason(flow_id: str, flow: dict, facts: dict) -> str | None:
    try:
        items = _reviewed_items(flow_id, flow, facts)
        for it in items:
            plan_doc.evidence_key("o99", it["key"])
    except missions.MissionError as e:
        return str(e).removeprefix("invalid plan: ")
    if len(items) > missions.OBJECTIVES_MAX:
        return f"this procedure has more evidence than a mission holds ({missions.OBJECTIVES_MAX})"
    return None


def _variables_used(flow: dict) -> list[str]:
    names: set[str] = set()
    for step in flow["steps"]:
        for item in step["checklist"]:
            for value in item["probe_args"].values():
                ref = validate._whole_var_ref(value)
                if ref is not None:
                    names.add(ref)
    return sorted(names)


def listing(mission_id: str, project: object = None) -> dict:
    """The procedures this mission can apply, by index, with the digest of exactly this list —
    from the mission's own project, or from the project chosen BY INDEX (#1797 S2b)."""
    return _listing(mission_id, _chosen_project(mission_id, project))[0]


# ---- the project chooser (#1797 S2b) ------------------------------------------------------------


def _project_rows() -> list[dict]:
    """Every non-archived project, SORTED BY ID, each with its resolved working folder (the rule
    a mission's cwd is resolved by). Folder-less projects are listed, not ready, with a reason."""
    from . import mission_probes, projects

    try:
        index = projects.load()
    except Exception:  # noqa: BLE001
        raise ProcedureError(
            said("the projects could not be read", "errorsMissions.procedures.projectsCouldRead"),
            status=503,
        ) from None
    rows = []
    for pid in sorted(index):
        entity = index[pid]
        if getattr(entity, "archived", False):
            continue
        folder = mission_probes.entity_checkout(entity)
        rows.append(
            {
                "project_id": pid,
                "name": entity.name,
                "folder": folder,
                "ready": bool(folder),
                "reason": None if folder else "that project has no folder to work in",
            }
        )
    return rows


def project_list(mission_id: str) -> dict:
    """The projects an objective may be chosen in, by index, with the digest of exactly this list.

    The digest binds what moves a position or an identity — each project's id, archived state
    (only unarchived are listed) and resolved working folder — and not its name: the list is not
    name-sorted, so a rename is not a stale list."""
    missions.procedure_scope(mission_id)  # 404 for an unknown mission
    rows = _project_rows()
    for i, row in enumerate(rows):
        row["index"] = i
    basis = [[r["project_id"], False, r["folder"]] for r in rows]
    return {
        "mission_id": mission_id,
        "projects": [
            {k: r[k] for k in ("index", "project_id", "name", "ready", "reason")} for r in rows
        ],
        "digest": _digest(basis),
    }


def _chosen_project(mission_id: str, project: object) -> str | None:
    """The objective's project: the mission's own when `project` is None, else the one at
    `project.index` of the project list whose digest `project.projects` echoes (409 when it moved,
    422 when the index is out of range, 409 when that project is not ready)."""
    if project is None:
        return None
    if not isinstance(project, dict) or set(project) != {"index", "projects"}:
        raise ProcedureError(
            said("project is {index, projects}", "errorsMissions.common.projectIndexProjects"),
            status=422,
        )
    index, digest = project["index"], project["projects"]
    if type(index) is not int or index < 0 or not isinstance(digest, str) or not digest:
        raise ProcedureError(
            said("project is {index, projects}", "errorsMissions.common.projectIndexProjects"),
            status=422,
        )
    now = project_list(mission_id)
    if now["digest"] != digest:
        raise ProcedureError(
            said(
                "the project list changed; read it again",
                "errorsMissions.procedures.projectListChangedRead",
            ),
            status=409,
        )
    if index >= len(now["projects"]):
        raise ProcedureError(
            said("no project has that index", "errorsMissions.procedures.projectIndex"), status=422
        )
    row = now["projects"][index]
    if not row["ready"]:
        raise ProcedureError(row["reason"], status=409)
    return row["project_id"]


def _flow_targets(facts: dict, fid: str) -> list:
    """The reviewed targets of one flow, in a stable order: part of what a listing digest binds."""
    prefix = f"flow:{fid}:"
    rows = [t for t in facts.get("targets", []) if isinstance(t, dict)]
    return sorted(
        (t for t in rows if str(t.get("id", "")).startswith(prefix)),
        key=lambda t: str(t.get("id")),
    )


def _listing(
    mission_id: str, project_id: str | None = None
) -> tuple[dict, dict | None, dict | None]:
    """`(listing, record, bundle)`: the listing AND the one deployment snapshot it was built from.

    The digest binds that snapshot — the deployment's identity and generation, the deployed
    revision, each flow's digest AND each flow's reviewed targets (Hermes on #1790) — and an apply
    builds its rows from this same snapshot, never from a second read. So the targets written are
    exactly the ones the operator's `{index, listing}` was chosen against, and a re-applied
    deployment with other targets is a different listing."""
    scope = missions.procedure_scope(mission_id)
    out, record, bundle = _project_listing(scope["project_id"], project_id)
    return {"mission_id": mission_id, **out}, record, bundle


def project_listing(project_id: str) -> dict:
    """The procedures a NEW mission in ``project_id`` could apply, by index, with the digest of
    exactly this list (#1950: HQ's draft-mission card picks one before the mission exists).

    The same builder as a mission's own listing, with that project as the primary: the digest
    binds the project, never a mission, so the listing a draft created in this project reads
    afterwards has the same digest while nothing about the deployment moved. BLOCKING."""
    return _project_listing(project_id, None)[0]


def _project_listing(
    primary: str | None, project_id: str | None = None
) -> tuple[dict, dict | None, dict | None]:
    # A project OTHER than the mission's needs the mission to have its own (its primary) first.
    pid = (project_id or primary) if primary else None
    out: dict = {
        "project_id": pid,
        "primary_project_id": primary,
        "playbook": None,
        "reason": None,
        "procedures": [],
    }
    basis: dict = {"project": pid, "primary": primary, "playbook": None, "flows": []}
    record = bundle = None
    if not pid:
        out["reason"] = "the mission has no project; every objective names one (choose it first)"
    else:
        record, bundle, reason = _deployment(pid)
        out["reason"] = reason
        if bundle is not None and record is not None:
            revision = record["applied_paths"]["revision"]
            out["playbook"] = {
                "id": record["playbook_id"],
                "name": bundle["identity"]["name"],
                "revision": revision,
            }
            basis["playbook"] = [
                record["playbook_id"],
                revision,
                record.get("id"),
                record.get("generation"),
            ]
            for index, (fid, flow) in enumerate(sorted(bundle["flows"].items())):
                why = _ready_reason(fid, flow, record["review_facts"])
                out["procedures"].append(
                    {
                        "index": index,
                        "flow_id": fid,
                        "title": flow["title"],
                        "description": flow["description"],
                        "steps": len(flow["steps"]),
                        "default": fid == bundle["default_flow"],
                        "ready": why is None,
                        "reason": why,
                    }
                )
                basis["flows"].append(
                    [fid, plan_doc.flow_digest(flow), _flow_targets(record["review_facts"], fid)]
                )
    out["listing"] = _digest(basis)
    return out, record, bundle


def procedure_flow(project_id: str, index: int) -> dict:
    """The deployed procedure at ``index`` of ``project_id``'s listing, from ONE snapshot (#2152):
    `{listing, flow_id, flow, playbook}`, for HQ's `mission.plan` card to SHOW its steps and roles.
    Display only; the apply names it by `{index, listing}` and re-checks. `ProcedureError` when
    the index is not a ready procedure. BLOCKING."""
    now, record, bundle = _project_listing(project_id, None)
    if now["reason"] is not None or bundle is None:
        raise ProcedureError(now["reason"] or "the project has no deployed playbook", status=409)
    if type(index) is not int or not 0 <= index < len(now["procedures"]):
        raise ProcedureError(
            said("no procedure has that index", "errorsMissions.procedures.procedureIndex"),
            status=422,
        )
    row = now["procedures"][index]
    if not row["ready"]:
        raise ProcedureError(row["reason"], status=409)
    return {
        "listing": now["listing"],
        "flow_id": row["flow_id"],
        "flow": copy.deepcopy(bundle["flows"][row["flow_id"]]),
        "playbook": (now.get("playbook") or {}).get("name") or "",
    }


# ---- procedure inputs picked by index (S1d, #1076) ----------------------------------------------

#: How many choices one input offers: the deployed value plus open pull requests.
MAX_CHOICES = 50
#: The arguments whose variable may be chosen per objective. `branch` only: it NARROWS a target
#: within the reviewed repository, never chooses one (`repo`/`url` stay deployment-reviewed).
CHOOSABLE_ARGS = frozenset({"branch"})


def _forge_client(remote: str = ""):
    """The read client for the forge a procedure's repository lives on, or None (#2534: the one
    resolver every forge read shares, `mission_forge.resolve`, from the project checkout's
    ``origin`` remote). Its credential stays inside the connector transport."""
    from . import mission_forge

    try:
        return mission_forge.client_for(mission_forge.resolve(remote))
    except Exception:  # noqa: BLE001 — fail-soft: no forge means the deployed value only
        return None


def _project_remote(mission_id: str, project: object) -> str:
    """The ``origin`` remote of the objective's project checkout (the mission's own project when
    `project` is None), or ``""``. Operator-controlled: a project folder, never model text."""
    from . import gitpanel, mission_probes

    try:
        pid = _chosen_project(mission_id, project)
        if pid is None:
            m = missions.get_mission(mission_id, events_limit=1) or {}
            pid = str(m.get("project_id") or "")
            cwd = mission_probes._project_checkout(pid) if pid else str(m.get("cwd") or "")
        else:
            cwd = mission_probes._project_checkout(pid)
        return str(gitpanel.remote_url(cwd) or "") if cwd else ""
    except Exception:  # noqa: BLE001 — no checkout: the resolver falls back to the operator's pick
        return ""


def _choosable(fid: str, flow: dict, facts: dict) -> dict[str, dict]:
    """`{variable: {deployed, repos}}` for each variable a `branch` argument of this procedure
    takes whole: its REVIEWED value and the reviewed repositories it narrows within."""
    targets = {t.get("id"): t for t in facts["targets"] if isinstance(t, dict)}
    out: dict[str, dict] = {}
    for step in flow["steps"]:
        for item in step["checklist"]:
            t = targets.get(f"flow:{fid}:{step['id']}:{item['key']}") or {}
            for arg, symbolic in item["probe_args"].items():
                var = validate._whole_var_ref(symbolic)
                if var is None or arg not in CHOOSABLE_ARGS:
                    continue
                deployed = (t.get("args") or {}).get(arg)
                if not isinstance(deployed, str) or not deployed:
                    continue
                row = out.setdefault(var, {"deployed": deployed, "repos": set()})
                if row["deployed"] != deployed:
                    row["conflict"] = True
                repo = (t.get("args") or {}).get("repo")
                if isinstance(repo, str) and repo and item["probe"].startswith("forge_"):
                    row["repos"].add(repo)
    return {k: v for k, v in out.items() if not v.get("conflict")}


def _choices_for(row: dict, remote: str = "") -> tuple[list[dict], str]:
    """`(choices, listed)`: the deployed value first, then the open, non-fork PRs' head branches
    of the ONE reviewed repository (#1076) in PR-number order, each shaped like a git ref name.
    `listed` says how far the PR list went — `complete`, `partial` (the page budget ran out) or
    `unavailable` (no forge, an unreachable one, or not exactly one reviewed repository), which
    leaves the deployed value alone."""
    choices = [{"index": 0, "value": row["deployed"], "source": "deployment"}]
    if len(row["repos"]) != 1:
        return choices, "unavailable"
    client = _forge_client(remote)
    if client is None:
        return choices, "unavailable"
    try:
        pulls, complete = client.open_pull_heads(next(iter(row["repos"])))
    except Exception:  # noqa: BLE001 — an unreachable forge degrades to the deployed value
        return choices, "unavailable"
    numbers: set[int] = set()
    for pr in sorted(pulls, key=lambda p: p["number"]):
        branch = pr["branch"]
        # One choice per PULL REQUEST (its number is its identity), not per branch: two open PRs
        # on one head (different bases) are two choices, and the deployed branch's own PR is a
        # numbered choice beside choice 0 (the branch, unbound).
        if pr["number"] in numbers:
            continue
        if not missions._SLOT_SHAPES["branch"].fullmatch(branch):
            continue
        if ".." in branch or len(choices) >= MAX_CHOICES:
            continue
        numbers.add(pr["number"])
        choices.append(
            {
                "index": len(choices),
                "value": branch,
                "source": "pull_request",
                "number": pr["number"],
                "title": pr["title"],
                "repo": next(iter(row["repos"])),
            }
        )
    return choices, "complete" if complete else "partial"


def _input_choices(now: dict, record: dict, bundle: dict, index: int, remote: str = "") -> dict:
    row = now["procedures"][index]
    fid = row["flow_id"]
    choosable = _choosable(fid, bundle["flows"][fid], record["review_facts"])
    inputs: dict[str, list[dict]] = {}
    listed: dict[str, str] = {}
    for var in sorted(choosable):
        inputs[var], listed[var] = _choices_for(choosable[var], remote)
    # The digest binds what a pick MEANS — position, value, source and PR number — and not a
    # PR's title, so retitling a PR is not a stale list (the independent review on #1793).
    basis = {
        "listing": now["listing"],
        "index": index,
        "inputs": {
            var: [[c["index"], c["value"], c["source"], c.get("number")] for c in rows]
            for var, rows in inputs.items()
        },
    }
    return {
        "index": index,
        "listing": now["listing"],
        "inputs": inputs,
        "listed": listed,
        "deployed": {var: row["deployed"] for var, row in choosable.items()},
        "choices": _digest(basis),
    }


def input_choices(
    mission_id: str, index: object, listing_digest: object, project: object = None
) -> dict:
    """The server-built choices for each choosable input of the procedure at `index` (#1076).

    BLOCKING, and it may make the bounded forge read — run it off the event loop, never inside
    the missions write lock (it takes none)."""
    now, record, bundle = _checked_listing(mission_id, index, listing_digest, project)
    remote = _project_remote(mission_id, project)
    return _input_choices(now, record, bundle, index, remote)  # type: ignore[arg-type]


def _checked_listing(
    mission_id: str, index: object, listing_digest: object, project: object = None
):
    if type(index) is not int or index < 0:
        raise ProcedureError(
            said(
                "index must be a non-negative integer",
                "errorsMissions.procedures.indexNonNegativeInteger",
            ),
            status=422,
        )
    if not isinstance(listing_digest, str) or not listing_digest:
        raise ProcedureError(
            said(
                "listing is required: the digest of the list you chose from",
                "errorsMissions.procedures.listingRequiredDigestList",
            ),
            status=422,
        )
    now, record, bundle = _listing(mission_id, _chosen_project(mission_id, project))
    if now["listing"] != listing_digest:
        raise ProcedureError(
            said(
                "the procedure list changed; read it again",
                "errorsMissions.procedures.procedureListChangedRead",
            ),
            status=409,
        )
    if now["reason"] is not None:
        raise ProcedureError(now["reason"], status=409)
    if index >= len(now["procedures"]):
        raise ProcedureError(
            said("no procedure has that index", "errorsMissions.procedures.procedureIndex"),
            status=422,
        )
    if not now["procedures"][index]["ready"]:
        raise ProcedureError(now["procedures"][index]["reason"], status=409)
    return now, record, bundle


def _chosen(picks: object, choices_digest: object, offered: dict) -> dict[str, dict]:
    """`{variable: choice}` from the client's `{variable: {"choice": n}}` against the offered set.

    The shape carries a POSITION and nothing else: a value, a URL or a branch name in it is a
    422, so no caller — operator UI, or HQ in P5 — can put a target into this request."""
    if not isinstance(picks, dict) or not picks:
        raise ProcedureError(
            said(
                "inputs is {variable: {choice: n}}",
                "errorsMissions.procedures.inputsVariableChoice",
            ),
            status=422,
        )
    if offered["choices"] != choices_digest:
        raise ProcedureError(
            said(
                "the input choices changed (a pull request opened or closed, or the forge "
                "could not "
                "be read); read them again",
                "errorsMissions.procedures.inputChoicesChangedPull",
            ),
            status=409,
        )
    out: dict[str, dict] = {}
    for var, pick in picks.items():
        if var not in offered["inputs"]:
            raise ProcedureError(
                said(
                    f"{var} is not a choosable input of this procedure",
                    "errorsMissions.procedures.choosableInputProcedure",
                    var=str(var),
                ),
                status=422,
            )
        if not isinstance(pick, dict) or set(pick) != {"choice"}:
            raise ProcedureError(
                said(
                    "each input is {choice: n}: a position, never a value",
                    "errorsMissions.procedures.eachInputChoicePosition",
                ),
                status=422,
            )
        n = pick["choice"]
        if type(n) is not int or not 0 <= n < len(offered["inputs"][var]):
            raise ProcedureError(
                said(
                    f"{var}: no choice has that index",
                    "errorsMissions.procedures.choiceIndex",
                    var=str(var),
                ),
                status=422,
            )
        out[var] = offered["inputs"][var][n]
    return out


def resolve_picks(
    mission_id: str,
    index: object,
    listing_digest: object,
    inputs: object,
    choices: object,
    project: object = None,
) -> dict[str, dict]:
    """`{variable: choice}` for the client's positions, checked against a FRESH read of the
    offered choices (the bounded forge read). BLOCKING and possibly slow: run it off the event
    loop and outside the missions pool; it takes no missions lock."""
    now, record, bundle = _checked_listing(mission_id, index, listing_digest, project)
    remote = _project_remote(mission_id, project)
    offered = _input_choices(now, record, bundle, index, remote)  # type: ignore[arg-type]
    return _chosen(inputs, choices, offered)


def apply_listed(
    mission_id: str,
    index: object,
    listing_digest: object,
    *,
    inputs: object = None,
    choices: object = None,
    picked: dict[str, dict] | None = None,
    project: object = None,
    after: object = None,
    require_unplanned: bool = False,
) -> dict:
    """Apply the procedure at `index` of the listing whose digest the client echoes; optionally
    with per-objective inputs picked by index (`inputs` + `choices`, checked here, or `picked`
    already checked by `resolve_picks` — the route's split, so the forge read runs off the
    missions pool and the store write through it). The listing is re-checked either way."""
    order = _after(after)
    if picked is None and inputs is not None:
        picked = resolve_picks(mission_id, index, listing_digest, inputs, choices, project)
    now, record, bundle = _checked_listing(mission_id, index, listing_digest, project)
    assert record is not None and bundle is not None  # a listing with procedures has both
    return _apply_from(
        mission_id,
        now,
        record,
        bundle,
        index,
        picked or {},
        order,
        require_unplanned,  # type: ignore[arg-type]
    )


def _after(after: object) -> list[str] | None:
    """The objectives this one comes after (#1797 S2c): absent or `[]` is none; otherwise a list
    of objective ids, which the store checks against the plan inside the transaction. (The
    route refuses an explicit JSON `null`, as it does for `project`.)"""
    if after is None or after == []:
        return None
    if not isinstance(after, list) or not all(isinstance(a, str) for a in after):
        raise ProcedureError(
            said("after is a list of objective ids", "errorsMissions.common.afterListObjectiveIds"),
            status=422,
        )
    return list(after)


def _objective_parts(
    now: dict, record: dict, bundle: dict, index: int, picked: dict
) -> tuple[str, dict, list[dict], list[dict], str]:
    """`(project_id, procedure, inputs, items, reason)` for the procedure at `index` of ONE
    listing snapshot: what `_apply_from` writes, and what a "Run a playbook" automation builds its
    plan from before any mission exists (#2221 P3, `mission_sorties.template`). Writes nothing."""
    pid = now["project_id"]
    fid = now["procedures"][index]["flow_id"]
    flow = bundle["flows"][fid]
    revision = record["applied_paths"]["revision"]
    items = _reviewed_items(fid, flow, record["review_facts"])
    if picked:
        items = _with_picks(flow, items, picked)
    procedure = {
        "source": "playbook",
        "playbook_id": record["playbook_id"],
        "revision": revision,
        "flow_id": fid,
        "title": flow["title"],
        "flow": copy.deepcopy(flow),
        "digest": plan_doc.flow_digest(flow),
        "document": copy.deepcopy(bundle["_documents"][fid]),
        "variables": copy.deepcopy(bundle["variables"]),
        "manifest_format": bundle["format"],
    }
    # EVERY choosable variable records the value it took, picked or not, so applying with no
    # pick and picking choice 0 (the deployed value) are the same objective — a duplicate — and
    # never two (the independent review on #1793). Other variables record their source only.
    choosable = _choosable(fid, flow, record["review_facts"])
    inputs = []
    for n in _variables_used(flow):
        if n in picked:
            row = {"name": n, "source": picked[n]["source"], "value": picked[n]["value"]}
            if picked[n].get("number") is not None:
                # THE PR'S IDENTITY, not just its branch (Hermes on #1793): a branch reused by a
                # later PR, or two open PRs on one head, are different objectives.
                row["number"] = picked[n]["number"]
            inputs.append(row)
        elif n in choosable:
            inputs.append({"name": n, "source": "deployment", "value": choosable[n]["deployed"]})
        else:
            inputs.append({"name": n, "source": "deployment"})
    reason = f"applied {record['playbook_id']}@{revision[:12]} · {fid}"
    return pid, procedure, inputs, items, reason


def _apply_from(
    mission_id: str,
    now: dict,
    record: dict,
    bundle: dict,
    index: int,
    picked: dict,
    after: list[str] | None = None,
    require_unplanned: bool = False,
) -> dict:
    pid, procedure, inputs, items, reason = _objective_parts(now, record, bundle, index, picked)
    return missions.apply_procedure(
        mission_id,
        project_id=pid,
        procedure=procedure,
        inputs=inputs,
        items=items,
        reason=reason,
        primary_project_id=now["primary_project_id"],
        after=after,
        require_unplanned=require_unplanned,
    )


def _bind_number(it: dict, picked: dict, branch_ref: object, var_steps: dict[str, set]) -> None:
    """Bind a PR-scoped forge item to ITS picked pull request's NUMBER (#1777 S1d).

    An item is about a picked variable when its symbolic `branch` is exactly that variable, or a
    step reference into a step whose branch-bearing items take it (the waiting `forge_review` on
    `{{steps.implement.head_branch}}`: the number rides in `pending.args`, and the bridge fills
    only the reference). Each item is bound to the ONE numbered pick it is about, so two picks in
    one apply bind their own evidence (Hermes on #1793). An item about none stays unbound — on
    another variable, or with no `branch` (the checkout's); binding it would make its gate unknown
    for ever. A step reference into a step that takes SEVERAL branch variables is left unbound
    too: whichever producer settles first names its output, so no single PR is meant."""
    probe = it["pending"]["probe"] if it["pending"] else it["probe"]
    if probe not in missions.PR_PROBES or not isinstance(branch_ref, str):
        return
    m = schema.STEP_TOKEN_RE.fullmatch(branch_ref)
    if m is not None and sum(m.group(1) in steps for steps in var_steps.values()) > 1:
        # The referenced step takes SEVERAL branch variables, picked or not: which PR its output
        # names is decided by whichever producer settles first, so no number is bound and the
        # item keeps branch resolution (the independent review on #1793).
        return
    about = []
    for var, pick in picked.items():
        if pick.get("number") is None:
            continue
        if branch_ref == "{{" + var + "}}" or (
            m is not None and m.group(1) in var_steps.get(var, set())
        ):
            about.append(pick)
    if len(about) != 1:  # a direct reference names one variable; a step token, one step's
        return
    pick = about[0]
    if isinstance(pick["number"], bool) or not isinstance(pick["number"], int):
        raise ProcedureError(
            said(
                "a picked pull request has a number",
                "errorsMissions.procedures.pickedPullRequestNumber",
            ),
            status=422,
        )
    if it["pending"]:
        args = it["pending"]["args"]
    else:
        if it["probe_args"] is None:
            it["probe_args"] = {}
        args = it["probe_args"]
    # A PR number belongs to ONE repository. An item that names another is left unbound; one that
    # names none (it would fall back to the checkout's origin, Hermes on #1793) is bound to the
    # pick's REVIEWED repository with the number — the authority the number was chosen within.
    if args.get("repo") not in (None, pick.get("repo")) or not pick.get("repo"):
        return
    args["repo"] = pick["repo"]
    args["number"] = pick["number"]
    if not it["pending"]:
        missions.validate_probe_args(it["probe"], args)


def _with_picks(flow: dict, items: list[dict], picked: dict) -> list[dict]:
    """The reviewed items with each chosen variable's `branch` arguments set to its choice."""
    symbolic = {
        (step["id"], item["key"]): item["probe_args"]
        for step in flow["steps"]
        for item in step["checklist"]
    }
    # Which steps take each variable as a branch: a step reference into one of them is about the
    # same pull request as the variable (`_bind_number`).
    var_steps: dict[str, set] = {}
    for step in flow["steps"]:
        for item in step["checklist"]:
            var = validate._whole_var_ref(item["probe_args"].get("branch"))
            if var is not None:
                var_steps.setdefault(var, set()).add(step["id"])
    out = []
    for it in items:
        it = copy.deepcopy(it)
        for arg, value in symbolic[(it["step"], it["key"])].items():
            var = validate._whole_var_ref(value)
            if var not in picked or arg not in CHOOSABLE_ARGS:
                continue
            value = picked[var].get("value")
            # RE-CHECKED HERE, not trusted from the caller (the independent review on #1793):
            # `picked` comes from `resolve_picks` today, and a later caller (HQ, P5) must not be
            # able to hand this a value the offered list could never have held.
            if not isinstance(value, str) or not missions._SLOT_SHAPES["branch"].fullmatch(value):
                raise ProcedureError(
                    said(
                        f"{var}: a picked value must be a branch name",
                        "errorsMissions.procedures.pickedValueBranchName",
                        var=str(var),
                    ),
                    status=422,
                )
            if ".." in value:
                raise ProcedureError(
                    said(
                        f"{var}: a picked value must be a branch name",
                        "errorsMissions.procedures.pickedValueBranchName",
                        var=str(var),
                    ),
                    status=422,
                )
            target = it["pending"]["args"] if it["pending"] else it["probe_args"]
            target[arg] = value
        _bind_number(it, picked, symbolic[(it["step"], it["key"])].get("branch"), var_steps)
        if not it["pending"]:
            missions.validate_probe_args(it["probe"], it["probe_args"])
        out.append(it)
    return out


def _resolve_local(pid: str, flow_id: object, doc: object) -> tuple[dict, list[dict], list[dict]]:
    """`(procedure, inputs, items)` for a mission-local flow in project ``pid``, WRITING NOTHING:
    the bundle's own flow validator over the project's deployed declarations (or none), targets
    from the project's CURRENT bindings with bundle defaults refused, and the evidence bound.

    The one resolution :func:`apply_local` writes from and :func:`check_local` stages from
    (#2152, D6), so a card is never shown a flow the apply would refuse for a reason it could
    see."""
    _record, bundle, reason = _deployment(pid)
    if bundle is None and reason != NO_DEPLOYMENT:
        # The project HAS a playbook, and its declarations are what a mission-local procedure may
        # reference — but not while the deployment is unsettled or out of date.
        raise ProcedureError(reason or "the project's deployment is not usable", status=409)
    variables = list(bundle["variables"]) if bundle is not None else []
    if not isinstance(flow_id, str):
        raise ProcedureError(
            said("flow_id is required", "errorsMissions.procedures.flowIdRequired"), status=422
        )
    try:
        flow = validate.flow_document(doc, flow_id, variables)
    except PlaybookFormatError as e:
        raise ProcedureError(
            said_around(
                f"the procedure is invalid: {e}",
                "errorsMissions.procedures.procedureInvalid",
                "e",
                e,
            ),
            status=422,
        ) from None
    try:
        resolved = binding.resolve({"variables": variables}, pid, [])
        targets = binding.targets({"flows": {flow_id: flow}, "connections": []}, resolved)
    except (
        store.StoreError,
        missions.MissionError,
        template_vars.BindingUnusable,
        template_vars.ResolutionUnavailable,
        template_vars.VariableStoreUnsupported,
        template_vars.VariableError,
    ) as e:
        raise ProcedureError(
            said_around(
                f"the procedure's inputs cannot be bound: {e}",
                "errorsMissions.procedures.procedureInputsCannotBound",
                "e",
                e,
            ),
            status=409,
        ) from None
    defaulted = sorted({v for t in targets for v in t["default_variables"]})
    if defaulted:
        raise ProcedureError(
            said(
                "a probe target would come from a playbook default; bind a project value for "
                + ", ".join(defaulted)
                + " first",
                "errorsMissions.procedures.probeTargetDefaultBind",
                list=", ".join(defaulted),
            ),
            status=409,
        )
    by_id = {t["id"]: t for t in targets}
    items = []
    for step in flow["steps"]:
        for item in step["checklist"]:
            t = by_id[f"flow:{flow_id}:{step['id']}:{item['key']}"]
            items.append(_item(step, item, t["args"], t["pending"]))
    if len(items) > missions.OBJECTIVES_MAX:
        raise ProcedureError(
            said(
                "this procedure has more evidence than a mission holds",
                "errorsMissions.procedures.procedureMoreEvidenceMission",
            ),
            status=422,
        )
    for it in items:
        plan_doc.evidence_key("o99", it["key"])  # the store's key rule, checked before a write
    sources = {row["name"]: row.get("source") for row in resolved.public}
    procedure = {
        "source": "mission_local",
        "flow_id": flow_id,
        "title": flow["title"],
        "flow": copy.deepcopy(flow),
        "digest": plan_doc.flow_digest(flow),
        "document": copy.deepcopy(doc),
        "variables": copy.deepcopy(variables),
    }
    inputs = [
        {"name": n, "source": str(sources.get(n) or "missing")} for n in _variables_used(flow)
    ]
    return procedure, inputs, items


def check_local(project_id: str, flow_id: object, doc: object) -> dict:
    """Stage a mission-local flow for a project WITHOUT writing (#2152, D6): the full
    :func:`apply_local` resolution — the project's declarations and bindings, unusable
    deployments and default-derived targets refused, the evidence bounds — before any card exists.

    Returns the validated flow (`flow`, as the validator normalized it) and `digest`, a digest of
    everything the apply would write from it (the procedure, its inputs and every resolved target)
    plus the deployment it was resolved against. A card binds that digest, so a binding or a
    deployment that moves before the tap makes the card stale; `apply_local` runs again on confirm
    regardless. Raises `ProcedureError` (422 invalid, 409 not applicable). BLOCKING."""
    record, _bundle, _reason = _deployment(project_id)
    procedure, inputs, items = _resolve_local(project_id, flow_id, doc)
    basis = {
        "project": project_id,
        "deployment": [record.get("id"), record.get("generation")] if record else None,
        "procedure": procedure,
        "inputs": inputs,
        "items": items,
    }
    return {"flow": procedure["flow"], "digest": _digest(basis)}


def apply_local(
    mission_id: str,
    flow_id: object,
    doc: object,
    project: object = None,
    after: object = None,
    *,
    require_unplanned: bool = False,
) -> dict:
    """Apply a mission-local procedure the operator (or HQ's confirmed card, #2152) wrote: the
    bundle's own flow validator, and targets from the project's current bindings with bundle
    defaults refused. `require_unplanned` is `missions.apply_procedure`'s write-boundary fence."""
    order = _after(after)
    scope = missions.procedure_scope(mission_id)
    primary = scope["project_id"]
    if not primary:
        raise ProcedureError(
            said(
                "the mission has no project; every objective names one (choose it first)",
                "errorsMissions.common.missionProjectEveryObjective",
            ),
            status=409,
        )
    # In the chosen project (#1797 S2b): ITS deployed playbook's declarations and ITS bindings.
    pid = _chosen_project(mission_id, project) or primary
    procedure, inputs, items = _resolve_local(pid, flow_id, doc)
    return missions.apply_procedure(
        mission_id,
        project_id=pid,
        procedure=procedure,
        inputs=inputs,
        items=items,
        reason=f"mission-local procedure {flow_id} added by the operator",
        primary_project_id=primary,
        after=order,
        require_unplanned=require_unplanned,
    )


def plan(mission_id: str, revision: int | None = None) -> dict:
    """A plan revision plus each step's derived state (never stored), or `{"plan": None}`."""
    rev = missions.plan_revision(mission_id, revision)
    if rev is None:
        if revision is not None:
            raise ProcedureError(
                said("no such plan revision", "errorsMissions.procedures.suchPlanRevision"),
                status=404,
            )
        return {"mission_id": mission_id, "plan": None}
    latest = rev if revision is None else missions.plan_revision(mission_id)
    rows = missions.objectives(mission_id)
    return {
        "mission_id": mission_id,
        "plan": rev,
        # Derived from TODAY's evidence rows, on whichever revision was asked for.
        "step_states": plan_doc.step_states(rev["document"], rows),
        # Each objective's derived state (#1797 S2c): `done` once all its steps are done/notes.
        "objective_states": plan_doc.objective_states(rev["document"], rows),
        "is_latest": latest is not None and latest["revision"] == rev["revision"],
    }


__all__ = ["ProcedureError", "apply_listed", "apply_local", "check_local", "listing", "plan"]
