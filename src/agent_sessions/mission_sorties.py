"""A sortie: one mission an automation run starts from a deployed procedure (#2221 P3).

"Run a playbook" (`actions/run_playbook.py`) is an automation action. Each run creates ONE bounded
mission from one deployed procedure of one project, with the team the operator's consent pinned.
This module builds the two things that action needs and adds no launch path of its own:

* **the template** (`template`): the plan the procedure gives, with the pinned team on it, and
  #1951's own pins of that plan (`mission_approval.pins`) with their digest and the approval
  card's lines (`mission_approval.lines`). It is computed before any mission exists, at save, at
  enable and at every drift check, and it is what the automation's consent shows and binds.
* **the launch** (`launch`): create the mission, apply the procedure (`mission_procedures`, the
  operator's own apply), write the pinned team, and move it to `planned`. Then either stop (the
  operator approves each sortie on its card) or, for an `unattended` sortie, write the approval
  and a standing consent on it. The runner (`mission_runner`) then starts each step through the
  ONE seam with `Authority("consent", consent_id)`, so every launch and every gate re-checks
  every pin and the consent (`mission_approval.admit(…, "consent")`).

**Nothing is approved that was not consented.** An unattended launch computes the pins of the
mission it just planned and compares them with the consented ones (the plan revision aside): any
difference approves nothing and the automation asks for its approval again.

**The install's switch.** Unattended runs are available on every install (operator decision,
2026-12-29). `AGENT_SESSIONS_SORTIES_UNATTENDED=0` turns them off for an install: `unattended` is
then refused at save, at enable and at every run. Any value but `1` reads as off.

**Tool prompts are unchanged.** A sortie's agents never skip permission prompts (#1613 D8): a
request no saved rule allows waits in its session for the operator. The floor and the playbook's
operator steps (merge, deploy) stay the operator's.

**Its automation's authority is re-read by the runner** (`authority`): turned off, deleted,
edited, expired or waiting for approval revokes the sortie's standing consent, so no further step
starts and no gate takes effect; a pause holds its steps and revokes nothing.

Read `docs/invariants/sorties.md` first. Every function here is BLOCKING.
"""

from __future__ import annotations

import copy
import logging
import os
import time
import uuid
from urllib.parse import urlsplit

from . import brand, error_text, mission_approval, mission_procedures, mission_team, missions
from . import mission_plan_document as plan_doc
from .error_text import said

log = logging.getLogger(__name__)

RELEASE_ENV = "AGENT_SESSIONS_SORTIES_UNATTENDED"
NOT_RELEASED = (
    "unattended playbook runs are switched off on this {product}: choose “you approve each run”"
)


def not_released() -> str:
    """:data:`NOT_RELEASED` with the current brand's name, as our message (#2614 L2 F)."""
    return said(
        brand.named(NOT_RELEASED),
        "errorsAutomations.sortie.notReleased",
        product=brand.current().name,
    )


STARTS = missions.SORTIE_STARTS
ITEM_KINDS = ("pull_request", "issue")
ITEM_WORDS = {"pull_request": "pull request", "issue": "issue"}
#: The reason on every assignment a sortie's plan carries: its team is the consent's, not a
#: choice made for this mission.
TEAM_REASON = "pinned by the automation's consent"
#: The fixed namespace the approval's and the consent's operation ids derive from (uuid5 of the
#: run), so a repeated launch of one run replays its own records and never writes a second.
_OPS = uuid.UUID("6e1f6a53-7d1c-4f0e-9a43-2b1e5f0c2221")


class SortieError(Exception):
    """A sortie that can't be built or launched, in the server's words. `drift` says the world
    moved away from what was consented (the automation needs its approval again); `transient`
    says something could not be READ right now, which is never a drift."""

    def __init__(self, text: str, *, drift: bool = False, transient: bool = False) -> None:
        super().__init__(text)
        self.drift = drift and not transient
        self.transient = transient


def unattended_released() -> bool:
    """Whether this install lets a sortie start without the operator's tap on its plan: yes unless
    its switch says otherwise. Read at save, at enable and at every run. A value that is not `1`
    (`0`, empty, a typo) is off: whoever set the switch meant to restrict."""
    return os.getenv(RELEASE_ENV, "1") == "1"


# ---- the item ------------------------------------------------------------------------------------


def parse_repo(url: object) -> tuple[str, str]:
    """`(origin, repo)` of a repository address `https://host[:port]/owner/name`, or `SortieError`.
    The address is an operator-approved choice; a delivery only ever matches one."""
    if not isinstance(url, str):
        raise SortieError(
            said("a repository is its web address", "errorsAutomations.sortie.repoAddress")
        )
    parts = urlsplit(url)
    path = parts.path.strip("/").removesuffix(".git")
    segs = path.split("/")
    if (
        parts.scheme not in ("https", "http")
        or not parts.hostname
        or parts.username
        or parts.password
        or parts.query
        or parts.fragment
        or len(segs) < 2
        or not all(segs)
    ):
        raise SortieError(
            said(
                "a repository is its web address, like https://forge.example/owner/name",
                "errorsAutomations.sortie.repoAddressLike",
            )
        )
    return f"{parts.scheme}://{parts.netloc.lower()}", path


def item_of(kind: str, delivered: dict) -> dict:
    """The item a delivery is about: `{origin, repo, kind, number}` from the typed values the
    automation maps (`repo`: one of its approved addresses; `number`: a positive whole number).
    `SortieError` when a value is not one."""
    origin, repo = parse_repo(delivered.get("repo"))
    raw = str(delivered.get("number") or "")
    try:
        n = float(raw)
    except ValueError:
        raise SortieError(
            said("number: expected a whole number", "errorsAutomations.sortie.numberWhole")
        ) from None
    if not n.is_integer() or not 1 <= n <= 2**53:
        raise SortieError(
            said(
                "number: expected a positive whole number",
                "errorsAutomations.sortie.numberPositive",
            )
        )
    return {"origin": origin, "repo": repo, "kind": kind, "number": int(n)}


def item_key(item: dict) -> str:
    """The item's canonical key: the FULL identity, so an issue and a pull request with one number,
    and one repository name on two forges, are different items."""
    return f"{item['origin']}/{item['repo']}#{item['kind']}:{item['number']}"


def item_label(item: dict) -> str:
    host = urlsplit(item["origin"]).netloc
    return f"{ITEM_WORDS[item['kind']]} #{item['number']} of {item['repo']} on {host}"


# ---- the template: the plan a sortie will have, before any mission exists -----------------------


def _snapshot(project_id: str, flow_id: str) -> tuple[dict, dict, dict, int]:
    """`(listing, record, bundle, index)` of the deployed procedure `flow_id` of `project_id`,
    from ONE snapshot. `SortieError(drift=True)` when it is not there, or not ready."""
    now, record, bundle = mission_procedures._project_listing(project_id, None)
    if now["reason"] is not None or record is None or bundle is None:
        # No record AND a reason other than "none deployed": the record could not be read.
        unread = record is None and now["reason"] != mission_procedures.NO_DEPLOYMENT
        raise SortieError(
            now["reason"] or mission_procedures.NO_DEPLOYMENT, drift=True, transient=unread
        )
    row = next((p for p in now["procedures"] if p["flow_id"] == flow_id), None)
    if row is None:
        raise SortieError(
            said(
                f"the deployed playbook has no procedure {flow_id!r}",
                "errorsAutomations.sortie.noProcedure",
                flowId=repr(flow_id),
            ),
            drift=True,
        )
    if not row["ready"]:
        raise SortieError(row["reason"], drift=True)
    return now, record, bundle, int(row["index"])


def _assignment(pick: dict) -> dict:
    return {
        "specialist": {"id": pick["id"], "version": pick["version"]},
        "override": None,
        "reason": TEAM_REASON,
        # A consent launch never switches to an alternate (`mission_approval.admit`), so a
        # sortie's plan names none.
        "alternates": [],
        "notes": [],
    }


def _plan(now: dict, record: dict, bundle: dict, index: int, team: dict | None) -> dict:
    """The one-objective plan document the procedure gives, with `team` (step id → `{id,
    version}`) on its agent steps. `SortieError` when the team does not name exactly them."""
    pid, procedure, inputs, _items, reason = mission_procedures._objective_parts(
        now, record, bundle, index, {}
    )
    objective = {"id": "o1", "project_id": pid, "procedure": procedure, "inputs": inputs}
    doc = plan_doc.build([objective], {"o1": reason})
    if team is None:
        return doc
    need = sorted(s["id"] for s in doc["steps"] if mission_team.assignable(s))
    if sorted(team) != need:
        raise SortieError(
            said(
                "the team must name exactly this procedure's agent steps: "
                + (", ".join(need) or "none"),
                "errorsAutomations.sortie.teamSteps",
                steps=", ".join(need) or "none",
            )
        )
    return plan_doc.build(
        [objective], {"o1": reason}, {sid: _assignment(pick) for sid, pick in team.items()}
    )


def preview(project_id: str, flow_id: str, team: dict) -> tuple[dict, str | None]:
    """`(plan document, why)`: the plan a run of this procedure would start with now, for showing
    only (#2981). When `team` no longer names the procedure's agent steps, the steps as they are
    now without a team, and the reason. `SortieError` when there is no procedure to show."""
    now, record, bundle, index = _snapshot(project_id, flow_id)
    try:
        return _plan(now, record, bundle, index, team), None
    except SortieError as e:
        return _plan(now, record, bundle, index, None), str(e)


def _procedure_pin(record: dict, bundle: dict, flow_id: str) -> dict:
    flow = bundle["flows"][flow_id]
    return {
        "playbook_id": record["playbook_id"],
        "playbook": bundle["identity"]["name"],
        "revision": record["applied_paths"]["revision"],
        "deployment": [record.get("id"), record.get("generation")],
        "flow_id": flow_id,
        "title": flow["title"],
        "digest": plan_doc.flow_digest(flow),
        # The reviewed targets of this procedure only: another procedure's are not its drift.
        "targets": mission_procedures._digest(
            mission_procedures._flow_targets(record["review_facts"], flow_id)
        ),
    }


def _pins_of(doc: dict) -> tuple[dict, mission_team.Context, mission_approval.Facts]:
    ctx = mission_approval.context_for(doc)
    facts = mission_approval.read_facts(doc)
    _readable(doc, facts)
    try:
        return mission_approval.pins(doc, 0, ctx, facts), ctx, facts
    except mission_approval.ApprovalRefused as e:
        raise SortieError(error_text.of(e), drift=True) from None


def _readable(doc: dict, facts: mission_approval.Facts) -> None:
    """`SortieError(transient=True)` when a project's equipment could not be read now: not a
    change of it."""
    for pid in sorted({o["project_id"] for o in doc["objectives"]}):
        if (facts.projects.get(pid) or {}).get("equipment") is None:
            raise SortieError(
                said(
                    f"project {pid}'s equipment can't be read right now",
                    "errorsAutomations.sortie.equipmentUnreadable",
                    pid=str(pid),
                ),
                transient=True,
            )


def _standing_reasons(p: dict, doc: dict, ctx, facts) -> list[dict]:
    """Why the plan with pins `p` would not re-check clean now, a client's own state aside (out
    of usage, not mission-ready: `SWITCH_CAUSES` are waited for at the launch, never a change)."""
    fresh = {"pins": p, "digest": mission_approval.digest(p), "revoked_at": None}
    check = mission_approval.recheck(fresh, doc, 0, ctx, facts)
    reasons = [r for r in check["reasons"] if r.get("cause") not in mission_approval.SWITCH_CAUSES]
    assigned = mission_team.assignments_of(doc)
    for sid in assigned:
        reasons += mission_team.distinct_reasons(sid, doc, assigned, ctx)
    return reasons


def flat_lines(lines: dict) -> list[str]:
    """The approval card's lines (`mission_approval.lines`) as plain consent lines, in its order."""
    out: list[str] = []
    for group in lines["groups"]:
        for row in group["rows"]:
            what = "Step " + row["key"] if "." in row["key"] else row["key"].capitalize()
            bound = f" ({row['bound']})" if row.get("bound") else ""
            out.append(f"{what}: {row['text']}{bound}")
            for s in row.get("span") or []:
                out.append(f"  rework may run {s['text']} again: {s['role']}, {s['bound']}")
    out.append(lines["bounds"])
    out.append(lines["not_covered"])
    return out


def template(project_id: str, flow_id: str, team: dict) -> dict:
    """What a "Run a playbook" automation is bound to: `{procedure, plan}`.

    `procedure`: the deployed procedure's identity (playbook, revision, deployment, flow digest,
    reviewed targets). `plan`: `{pins, digest, lines}` — #1951's pins of the plan with `team` on
    it (plan revision 0: a sortie's own revision is compared apart), their digest, and the
    approval card's lines. `SortieError` when the procedure is not deployed and ready, the team
    does not fit, or the plan would not re-check clean."""
    now, record, bundle, index = _snapshot(project_id, flow_id)
    doc = _plan(now, record, bundle, index, team)
    p, ctx, facts = _pins_of(doc)
    reasons = _standing_reasons(p, doc, ctx, facts)
    if reasons:
        raise SortieError("; ".join(r["text"] for r in reasons), drift=True)
    return {
        "procedure": _procedure_pin(record, bundle, flow_id),
        "plan": {
            "pins": p,
            "digest": mission_approval.digest(p),
            "lines": flat_lines(mission_approval.lines(p, doc, ctx)),
        },
    }


def variables(project_id: str, flow_id: str) -> dict[str, list[str]]:
    """The procedure's choosable inputs (#1076: a `branch` argument's variable) and the reviewed
    repositories each narrows within: what a pull request's number may pick."""
    _now, record, bundle, _index = _snapshot(project_id, flow_id)
    rows = mission_procedures._choosable(flow_id, bundle["flows"][flow_id], record["review_facts"])
    return {var: sorted(row["repos"]) for var, row in sorted(rows.items())}


def procedures(project_id: str) -> dict:
    """The wizard's read: `project_id`'s deployed procedures, and for each ready one its choosable
    inputs and the team the pool would give it now (`mission_team.assemble`, P5) with the lines a
    consent to that team would show. Nothing is stored; the save checks the team again."""
    now, record, bundle = mission_procedures._project_listing(project_id, None)
    out: dict = {
        "project_id": project_id,
        "playbook": now["playbook"],
        "reason": now["reason"],
        "unattended": unattended_released(),
        "procedures": [],
    }
    if record is None or bundle is None:
        return out
    for row in now["procedures"]:
        entry: dict = {
            "flow_id": row["flow_id"],
            "title": row["title"],
            "description": row["description"],
            "ready": row["ready"],
            "reason": row["reason"],
            "variables": {},
            "team": None,
            "team_reason": None,
            "lines": [],
        }
        out["procedures"].append(entry)
        if not row["ready"]:
            continue
        fid = row["flow_id"]
        choosable = mission_procedures._choosable(fid, bundle["flows"][fid], record["review_facts"])
        entry["variables"] = {v: sorted(r["repos"]) for v, r in sorted(choosable.items())}
        try:
            doc = _plan(now, record, bundle, int(row["index"]), None)
            ctx = mission_team.load_context(doc)
            steps = [s for s in doc["steps"] if mission_team.assignable(s)]
            if steps:
                assembled = mission_team.apply_op(
                    doc, {"op": "assemble"}, ctx, mission_id="", revision=0
                )
                picked = mission_team.assignments_of(assembled)
                missing = [s["id"] for s in steps if picked.get(s["id"]) is None]
                if missing:
                    raise SortieError(
                        said(
                            "no specialist in your pool fits " + ", ".join(missing),
                            "errorsAutomations.sortie.noSpecialistFits",
                            steps=", ".join(missing),
                        )
                    )
                team = {s["id"]: dict(picked[s["id"]]["specialist"]) for s in steps}
            else:
                team = {}
            entry["team"] = team
            entry["lines"] = template(project_id, fid, team)["plan"]["lines"]
        except (SortieError, mission_team.TeamRefused, missions.MissionError) as e:
            entry["team"], entry["team_reason"] = None, str(e)
    return out


# ---- the launch ----------------------------------------------------------------------------------


def instruction(name: str, procedure: dict, item: dict | None) -> str:
    """A sortie mission's instruction: server-written, from the automation's name, the pinned
    procedure and the typed item. No text of a delivery is ever part of it."""
    text = (
        f"Run “{procedure['title']}” of playbook {procedure['playbook']} "
        f"for the automation “{name}”."
    )
    if item is not None:
        text += f" This run is about {item_label(item)} ({item['origin']}/{item['repo']})."
    return text


def _pick(mid: str, index: int, listing: str, variable: str, item: dict, remote_host: str) -> dict:
    """The server's own choice for `variable` that IS the item's pull request: found by number in
    the open pull requests of the deployment's reviewed repository (the bounded forge read of
    `mission_procedures.input_choices`). `SortieError` when it is not there."""
    if item["kind"] != "pull_request":
        raise SortieError(
            said("only a pull request picks a branch", "errorsAutomations.sortie.onlyPullRequest")
        )
    host = urlsplit(item["origin"]).hostname or ""
    # Kept English, this one and the last: they quote the item a webhook delivery named, and a
    # delivery's values never become a message value (#2614 L2 F).
    if remote_host and remote_host != host:
        raise SortieError(
            f"this item is on {host}, but the project's repository is on {remote_host}"
        )
    offered = mission_procedures.input_choices(mid, index, listing)
    rows = offered["inputs"].get(variable)
    if rows is None:
        raise SortieError(
            said(
                f"{variable} is not a choosable input of this procedure",
                "errorsAutomations.sortie.notChoosable",
                variable=str(variable),
            ),
            drift=True,
        )
    for c in rows:
        if c.get("source") == "pull_request" and c.get("number") == item["number"]:
            if c.get("repo") != item["repo"]:
                break
            return c
    raise SortieError(
        f"{item_label(item)} is not an open pull request of the repository this procedure was "
        "deployed for"
    )


def _op(run_id: str, what: str) -> str:
    return str(uuid.uuid5(_OPS, f"{run_id}:{what}"))


def launch(
    *,
    automation_id: str,
    run_id: str,
    name: str,
    project_id: str,
    cwd: str,
    flow_id: str,
    team: dict,
    start: str,
    stored: dict,
    item: dict | None,
    variable: str | None,
    expires_at: float | None,
    consented: dict | None = None,
    on_mission=lambda mid: None,
    on_planned=lambda mid: None,
    final=lambda: None,
    now: float | None = None,
) -> dict:
    """Create and plan ONE sortie. Returns `{mission_id, start, approval_id, consent_id}`.

    `stored` is the consented template (`pins["plugin"]`: `procedure`, `plan`); `consented` is
    the automation's consented scope the run was admitted under. `on_mission(mid)`
    is called once the mission exists (the run links it before anything else is written);
    `on_planned(mid)` once it is planned and marked as this run's sortie, before any approval
    (from there on the run's outcome is known: the mission exists and waits or runs);
    `final()` is the automation's last authority read, called immediately before the approval is
    written, and raises to stop it. `SortieError` (and `missions.MissionError`) refuse; a mission
    that already exists then is left `abandoned` with the reason, never deleted."""
    ts = time.time() if now is None else now
    if start not in STARTS:
        raise SortieError(
            said(
                f"unknown start {start!r}",
                "errorsAutomations.sortie.unknownStart",
                start=repr(start),
            )
        )
    if start == "unattended":
        if not unattended_released():
            raise SortieError(not_released())
        if expires_at is None or expires_at <= ts:
            raise SortieError(
                said(
                    "an unattended automation needs an expiry that is still ahead",
                    "errorsAutomations.sortie.unattendedExpiry",
                )
            )
    procedure = stored["procedure"]
    mid = missions.create_mission(
        instruction(name, procedure, item), title=name, project_id=project_id, cwd=cwd
    )["id"]
    on_mission(mid)
    try:
        return _plan_and_approve(
            mid,
            automation_id=automation_id,
            run_id=run_id,
            name=name,
            flow_id=flow_id,
            team=team,
            start=start,
            stored=stored,
            item=item,
            variable=variable,
            expires_at=expires_at,
            consented=consented,
            on_planned=on_planned,
            final=final,
            ts=ts,
        )
    except BaseException as e:
        why = str(e) if isinstance(e, SortieError | missions.MissionError) else type(e).__name__
        _abandon(mid, f"this run could not be prepared: {why}")
        raise


def _abandon(mid: str, why: str) -> None:
    """Leave a mission that could not be prepared `abandoned`, with the reason (never deleted)."""
    for state in ("planned", "draft"):
        try:
            missions.set_state(mid, state, "abandoned", outcome="abandoned", detail=why[:500])
            return
        except Exception:  # noqa: BLE001 — not in that state (or the store is busy): try the other
            log.debug("sortie mission %s is not %s", mid, state)
    log.warning("sortie mission %s could not be marked abandoned", mid)


def _plan_and_approve(
    mid: str,
    *,
    automation_id: str,
    run_id: str,
    name: str,
    flow_id: str,
    team: dict,
    start: str,
    stored: dict,
    item: dict | None,
    variable: str | None,
    expires_at: float | None,
    consented: dict | None,
    on_planned,
    final,
    ts: float,
) -> dict:
    listing = mission_procedures.listing(mid)
    if listing["reason"] is not None:
        raise SortieError(listing["reason"], drift=True)
    row = next((p for p in listing["procedures"] if p["flow_id"] == flow_id), None)
    if row is None or not row["ready"]:
        raise SortieError(
            (row or {}).get("reason")
            or said(
                f"the deployed playbook has no procedure {flow_id!r}",
                "errorsAutomations.sortie.noProcedure",
                flowId=repr(flow_id),
            ),
            drift=True,
        )
    picked = None
    if variable and item is not None:
        from . import mission_forge

        remote = mission_procedures._project_remote(mid, None)
        choice = _pick(
            mid, row["index"], listing["listing"], variable, item, mission_forge.remote_host(remote)
        )
        picked = {variable: choice}
    mission_procedures.apply_listed(
        mid, row["index"], listing["listing"], picked=picked, require_unplanned=True
    )
    latest = missions.plan_revision(mid)
    doc = copy.deepcopy(latest["document"])
    need = sorted(s["id"] for s in doc["steps"] if mission_team.assignable(s))
    if sorted(team) != need:
        raise SortieError(
            said(
                "the procedure's agent steps are not the ones you approved",
                "errorsAutomations.sortie.stepsNotApproved",
            ),
            drift=True,
        )
    for s in doc["steps"]:
        if s["id"] in team:
            s["envelope"]["assignment"] = _assignment(team[s["id"]])
    doc = plan_doc.validate_document(doc)
    if need:
        missions.commit_plan_op(
            mid,
            doc,
            operation_id=_op(run_id, "team"),
            author_kind="automation",
            request_digest=mission_approval.digest(team),
            expected_revision=latest["revision"],
            reason=f"team pinned by the automation “{name}”"[: plan_doc.REASON_MAX],
        )
    latest = missions.plan_revision(mid)
    doc, revision = latest["document"], latest["revision"]
    # THE PLAN OF THIS MISSION must be the plan that was consented: #1951's pins of it, the plan
    # revision aside, equal the consented ones, and re-check clean right now.
    ctx = mission_approval.context_for(doc)
    facts = mission_approval.read_facts(doc)
    _readable(doc, facts)
    try:
        p = mission_approval.pins(doc, revision, ctx, facts)
    except mission_approval.ApprovalRefused as e:
        raise SortieError(error_text.of(e), drift=True) from None
    if mission_approval.digest({**p, "revision": 0}) != stored["plan"]["digest"]:
        raise SortieError(
            said(
                "the plan this run would start is not the one you approved (the playbook, a "
                "specialist or the project's equipment changed)",
                "errorsAutomations.sortie.planNotApproved",
            ),
            drift=True,
        )
    # THE MISSION IS A SORTIE BEFORE ANY APPROVAL OF IT EXISTS: the runner's authority read
    # (`authority`) can then never take an approval this run writes for the operator's own.
    missions.record_sortie(
        mid,
        automation_id=automation_id,
        run_id=run_id,
        item=item_key(item) if item is not None else "",
        start=start,
        now=ts,
    )
    missions.set_state(mid, "draft", "planned")
    on_planned(mid)
    out = {"mission_id": mid, "start": start, "approval_id": None, "consent_id": None}
    if start == "approval":
        return out
    digest = mission_approval.digest(p)
    fresh = {"pins": p, "digest": digest, "revoked_at": None}
    check = mission_approval.recheck(fresh, doc, revision, ctx, facts)
    hard = [r for r in check["reasons"] if r.get("cause") not in mission_approval.SWITCH_CAUSES]
    if hard:
        raise SortieError("; ".join(r["text"] for r in hard), drift=True)
    final()
    approval = missions.commit_approval(
        mid,
        revision=revision,
        digest=digest,
        pins=p,
        operation_id=_op(run_id, "approval"),
        request_digest=mission_approval.digest([revision, digest]),
        now=ts,
    )
    scope = consent_scope(
        approval, name, automation_id=automation_id, run_id=run_id, consented=consented
    )
    consent = missions.commit_consent(
        mid,
        approval_id=approval["id"],
        approval_digest=approval["digest"],
        scope=scope,
        scope_digest=scope["digest"],
        # Never past the automation's own expiry, and never longer than #1951's standing consent.
        expires_at=min(float(expires_at or 0), ts + mission_approval.CONSENT_DAYS_MAX * 86400.0),
        operation_id=_op(run_id, "consent"),
        request_digest=mission_approval.digest([approval["id"], scope["digest"]]),
        now=ts,
    )
    missions.bind_sortie(mid, run_id, approval_id=approval["id"], consent_id=consent["id"])
    return {**out, "approval_id": approval["id"], "consent_id": consent["id"]}


def consent_scope(
    approval: dict, title: str, *, automation_id: str, run_id: str, consented: dict | None
) -> dict:
    """The standing consent a sortie's run writes on its approval: #1951's own scope lines, plus
    whose consent it is: the automation's, as the digest of the scope the operator consented to
    (`scope`). The consent stands only while the automation's consented scope is that one."""
    base = mission_approval.consent_scope(approval, title)
    scope = {
        "approval_id": base["approval_id"],
        "approval_digest": base["approval_digest"],
        "lines": [
            *base["lines"],
            f"Given by your approval of the automation {automation_id} (run {run_id}).",
        ],
        "automation": {
            "id": automation_id,
            "run": run_id,
            "scope": mission_approval.digest(consented),
        },
    }
    return {**scope, "digest": mission_approval.digest(scope)}


# ---- the runner's read: under whose authority does this mission's next step start? --------------


def automation_state(
    automation_id: str, given: str | None = None, *, now: float | None = None
) -> tuple[str, str]:
    """`(state, why)` of a sortie's automation now: `ok`; `hold` (paused: nothing new starts, and
    nothing is revoked); `revoked` (off, deleted, waiting for approval, expired, or its consented
    scope is no longer the one with digest `given`, the one this sortie was started under: any
    edit, and any new approval); `unknown` (its store can't answer: fail closed for this pass,
    revoke nothing)."""
    from . import automations_store as store

    try:
        row = store.get(automation_id)
    except store.NotFound:
        return "revoked", "its automation was deleted"
    except Exception:  # noqa: BLE001 — unreadable now is not a withdrawal
        return "unknown", "its automation could not be read"
    return _state_of(row, given, time.time() if now is None else now)


def _state_of(row: dict, given: str | None, ts: float) -> tuple[str, str]:
    """`automation_state` of one automation row as it was read (by `store.get`, or under the
    store's write lock by `store.standing`)."""
    from . import automations as model

    config = row["config"]
    if config is None:
        return "revoked", "its automation can't be read any more"
    if not row["enabled"]:
        return "revoked", "you turned its automation off"
    if row["needs_reapproval"]:
        return "revoked", "its automation needs your approval again"
    expires = config["policy"]["expires_at"]
    if expires is not None and ts >= expires:
        return "revoked", "its automation has expired"
    try:
        scope = model.scope_of(config, row["pins"])
    except Exception:  # noqa: BLE001
        return "unknown", "its automation could not be checked"
    if row["consented_scope"] != scope:
        return "revoked", "its automation changed since you approved it"
    if given is not None and mission_approval.digest(row["consented_scope"]) != given:
        return "revoked", "its automation was changed or approved again since this run started"
    if row["paused"]:
        return "hold", "its automation is paused"
    return "ok", ""


def authority(mission_id: str, approval_id: str | None) -> tuple[str, str | None, str]:
    """Under whose authority the runner may start a step of `mission_id`, whose approval in force
    is `approval_id`: `("approval", None, "")` for any mission that is not an unattended sortie
    under the approval its run wrote (the operator's own approval, as before); `("consent",
    consent_id, "")` for one; `("hold", None, why)` when nothing may start in this pass.

    A sortie whose automation no longer stands (`automation_state` = `revoked`) has its standing
    consent revoked here, once: the seam's admission then refuses every launch and every gate."""
    row = missions.sortie(mission_id)
    if row is None or row["start"] != "unattended" or not approval_id:
        return "approval", None, ""
    if row["approval_id"] != approval_id:
        # Another approval than the one this sortie is bound to. The operator's own (they approved
        # the mission themselves) is theirs. One this sortie's run wrote and never finished
        # binding (the process stopped between the approval and the consent) authorises nothing.
        own = missions.approval_operation(mission_id, approval_id) == _op(row["run_id"], "approval")
        if not own:
            return "approval", None, ""
        return "hold", None, "this run's approval was never completed; approve the plan yourself"
    state, why = automation_state(row["automation_id"], _given(mission_id, row["consent_id"]))
    if state == "unknown" or state == "hold":
        return "hold", None, why
    if state == "revoked":
        revoke(mission_id, row["consent_id"], why)
    # Revoked or not, a sortie's step is only ever offered under its consent: the admission
    # refuses a revoked or expired one, records it once and notifies once.
    return "consent", row["consent_id"], ""


def launch_hold(mission_id: str, consent_id: str | None) -> str | None:
    """Why a launch under the standing consent `consent_id` must not take effect NOW, or None.

    THE AUTOMATION, READ AGAIN AT THE EFFECT. `authority` is read when the runner builds its
    offers; a pause that commits after that read keeps the consent (so Resume goes on), and so
    passes the consent's own admission. This is asked by the runner immediately before it hands a
    step to the seam, and inside the write fence before the create and again before the brief
    (`mission_steps.fence_verdict`): a pause committed before either read starts nothing.

    None for a consent that is not a sortie's. `hold` and `unknown` refuse and revoke nothing;
    `revoked` revokes the consent as `authority` does. Blocking; fails closed (an unreadable
    answer refuses)."""
    if not consent_id:
        return None
    try:
        row = missions.sortie(mission_id)
        if row is None or row["consent_id"] != consent_id:
            return None
        state, why = automation_state(row["automation_id"], _given(mission_id, consent_id))
    except Exception:  # noqa: BLE001 — unreadable is not permission
        log.warning("sortie %s: its automation could not be read at the launch", mission_id)
        return "its automation could not be read, so nothing was started"
    if state == "ok":
        return None
    if state == "revoked":
        revoke(mission_id, consent_id, why)
        return f"{why}, so nothing was started"
    return f"{why}, so nothing was started"


def open_unattended(automation_id: str) -> list[str]:
    """The missions of this automation's unattended sorties that have not ended. Blocking."""
    return [
        r["mission_id"]
        for r in missions.sorties_of(automation_id)
        if r["consent_id"] and r["state"] not in ("done", "failed", "abandoned")
    ]


def _given(mission_id: str, consent_id: str | None) -> str:
    """The digest of the automation scope a sortie's consent was given under (`""` when it can't
    be read, which no scope's digest equals: fail closed)."""
    try:
        c = missions.consent(mission_id, consent_id) if consent_id else None
    except missions.MissionError:
        c = None
    return str((((c or {}).get("scope") or {}).get("automation") or {}).get("scope") or "")


def revoke(mission_id: str, consent_id: str | None, why: str = "") -> bool:
    """Revoke one sortie's standing consent. Idempotent; never raises."""
    if not consent_id:
        return False
    log.info("sortie %s: its standing consent is withdrawn (%s)", mission_id, why or "asked")
    try:
        missions.revoke_consent(mission_id, consent_id)
        return True
    except missions.MissionError:
        return False  # already revoked, or gone with its mission
    except Exception:  # noqa: BLE001 — the runner's own read revokes it on its next pass
        log.warning("sortie %s: consent not revoked", mission_id, exc_info=True)
        return False


def sync_authority(automation_id: str) -> int:
    """After a write that withdraws an automation's authority (off, delete, edit): revoke the
    standing consent of each of its sorties that has not ended. Returns how many. Never raises."""
    n = 0
    try:
        rows = missions.sorties_of(automation_id)
    except Exception:  # noqa: BLE001 — the runner's read does it on its next pass
        log.warning("automation %s: its sorties could not be read", automation_id, exc_info=True)
        return 0
    for row in rows:
        if not row["consent_id"] or row["state"] in ("done", "failed", "abandoned"):
            continue
        state, why = automation_state(automation_id, _given(row["mission_id"], row["consent_id"]))
        if state == "revoked":
            n += int(revoke(row["mission_id"], row["consent_id"], why))
    return n


# ---- a wake: an event for an item whose run is going ---------------------------------------------

#: At most one wake per mission in this many seconds: a burst of events is one early pass.
WAKE_GAP_S = 60.0
_WAKES_MAX = 1024
_woken: dict[str, float] = {}


def wake(mission_id: str | None, *, now: float | None = None) -> bool:
    """Ask for an early supervisor pass on a sortie's mission, at most once per `WAKE_GAP_S`.
    True when it was asked. The pass is the ordinary one, with every gate it always had: it reads
    the mission's evidence again. A wake decides nothing and starts nothing. Never raises."""
    if not mission_id:
        return False
    t = time.monotonic() if now is None else now
    last = _woken.get(mission_id)
    if last is not None and t - last < WAKE_GAP_S:
        return False
    if len(_woken) >= _WAKES_MAX:
        for mid in [m for m, at in _woken.items() if t - at >= WAKE_GAP_S]:
            _woken.pop(mid, None)
        if len(_woken) >= _WAKES_MAX:
            return False  # bounded: the ordinary sweep reads it anyway
    _woken[mission_id] = t
    try:
        from . import mission_supervisor_loop

        mission_supervisor_loop.request_early_pass(mission_id)
    except Exception:  # noqa: BLE001 — a lost wake is read at the next sweep
        log.debug("sortie %s: wake not asked", mission_id, exc_info=True)
        return False
    return True


def wake_item(automation_id: str, item: str) -> str:
    """Wake the run going for `item` of THIS automation, if one is. `"woke"`, `"recent"` (asked
    within the gap already), or `"none"` (no run is going for it: nothing happens). The ledger
    row is keyed by the automation and the full item identity, so an issue and a pull request
    with one number, one repository on two origins, and two automations on one webhook never
    wake each other's missions. Blocking."""
    from . import automations_store as store

    try:
        row = store.ledger_item(automation_id, item)
    except Exception:  # noqa: BLE001 — unreadable now: nothing is woken
        return "none"
    if row is None or row["state"] != "open" or not row["mission_id"]:
        return "none"
    return "woke" if wake(row["mission_id"]) else "recent"


# ---- a routine close ----------------------------------------------------------------------------


def routine_close(run: dict, *, now: float | None = None) -> tuple[bool, str]:
    """Close the mission of `run` (an automation run in `review`) under its automation's
    routine-close consent: `(closed, why not)`. BLOCKING; the caller holds the mission's write
    fence.

    Every one of these holds, read here and now, or nothing is closed and the mission waits in
    review for the operator:

    * the run's own consented scope says `close: routine` for this plugin;
    * the mission is this run's sortie;
    * the automation still stands under THAT scope (`automation_state` = `ok`: on, not paused,
      not expired, not edited or approved again since the run started);
    * nothing is waiting for the operator on the mission (`derive_needs_you`);
    * every step of the plan is done (an operator step the playbook keeps, such as a merge,
      that has not been done keeps the mission open);
    * and, in the closing transaction, every gate is met and none of them is a judge's reading
      (`missions.close_routine`).

    The automation's standing is read twice: first, so a withdrawn one costs nothing, and again
    under the automations store's write lock with the close written inside it, so a pause, an
    edit or a delete that lands while the reads above run can never be followed by the close."""
    mid = run.get("mission_id")
    scope = run.get("scope") or {}
    action = (scope.get("config") or {}).get("action") or {}
    inputs = action.get("inputs") or {}
    if not mid or action.get("plugin") != "run_playbook" or inputs.get("close") != "routine":
        return False, "its consent has no routine close"
    consented = scope.get("consented_scope")
    target = (consented or {}).get("target") or {}
    if target.get("plugin") != "run_playbook" or target.get("close") != "routine":
        return False, "the consent this run started under has no routine close"
    row = missions.sortie(mid)
    if (
        row is None
        or row["run_id"] != run.get("id")
        or row["automation_id"] != run.get("automation_id")
    ):
        return False, "the mission is not this run's"
    given = mission_approval.digest(consented)
    state, why = automation_state(run["automation_id"], given, now=now)
    if state != "ok":
        return False, why
    needs = (missions.derive_needs_you([mid]) or {}).get(mid) or {}
    if needs.get("needs_you"):
        return False, "something on the mission is waiting for you"
    from . import mission_steps

    view = mission_steps.view_sync(mid)
    if view.get("mission_state") != "review":
        return False, "the mission is not in review"
    pending = [s["id"] for s in view.get("steps") or [] if s.get("derived") != "done"]
    if not view.get("steps") or pending:
        return False, "not every step of its plan is done"
    # The mutation boundary. The reads above took time, and a pause, an edit or a delete may have
    # committed meanwhile; the mission's fence does not order those. So the authority is read
    # AGAIN under the automations store's write lock and the close is written while it is held:
    # a withdrawal either committed before this read (nothing closes) or waits until the mission
    # is closed. Whether the sortie waits for approval or runs unattended makes no difference.
    from . import automations_store as store

    try:
        with store.standing(run["automation_id"]) as held:
            state, why = _state_of(held, given, time.time() if now is None else now)
            if state != "ok":
                return False, why
            missions.close_routine(mid)
    except missions.MissionError as e:
        return False, str(e)
    except store.NotFound:
        return False, "its automation was deleted"
    except Exception:  # noqa: BLE001 — its store can't answer now: nothing closes in this pass
        log.debug("sortie %s: routine close could not hold its automation", mid, exc_info=True)
        return False, "its automation could not be read"
    log.info("sortie %s: closed under its automation's routine-close consent", mid)
    return True, ""


__all__ = [
    "ITEM_KINDS",
    "NOT_RELEASED",
    "RELEASE_ENV",
    "STARTS",
    "SortieError",
    "authority",
    "automation_state",
    "item_key",
    "item_label",
    "item_of",
    "launch",
    "launch_hold",
    "open_unattended",
    "parse_repo",
    "preview",
    "procedures",
    "routine_close",
    "sync_authority",
    "template",
    "unattended_released",
    "variables",
    "wake",
    "wake_item",
]
