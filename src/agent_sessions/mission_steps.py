"""One API session per agent step: the ONE claim-and-launch seam (#1581 S1, #1613 D15).

Every step launch, whoever asks for it, goes through `start_step`, and `start_step` is the only
caller of `missions.claim_step`. Today the operator's tap is the only production caller
(`Authority("operator")`, the rule `operating-model.md` §6 keeps in force). #1951 slice B passes
`admit=mission_approval.admit` with `Authority("approval")` (or `"consent"`): it is asked off the
loop BEFORE the claim, and the approval it names is bound into the claim's transaction and
re-read inside the write fence at the create and again at the brief.

The order, and why each step is where it is:

1. **The fences every unattended launch carries** (orchestration on, autonomy not `off`, a host
   that can scope a session): read here, at the seam, so no caller can skip them.
2. **The launch facts, blocking, off the loop:** the latest plan revision (it must be the one the
   caller saw), the step and its objective, the assigned specialist VERSION (it must still exist
   and not be archived), the client (`mission_structured.admits`), the project's directory, and
   the server-written brief. Nothing here is trusted later: the claim re-checks the revision and
   the readiness in its own transaction, and the fence re-checks the run.
3. **The admission** (slice B), when given.
4. **The claim** (`missions.claim_step`): the run row, the dispatch row and `→ dispatching`,
   one transaction.
5. **The launch** (`mission_dispatch.run`), the same path the lead's dispatch and a spawn take:
   the launch fence, *alive is not started*, the shielded conclusion, settlement under the
   adoption fence and startup recovery. Its `extra_authorize` is `missions.step_launch_verdict`,
   asked INSIDE the write fence before the create and before the brief, so a plan edit, a Stop or
   a revoked approval after the claim refuses the effect.

A step session skips permission prompts only when the operator's setting says so
(`mission_dispatch.bypass_for`, #3022). It is created from its specialist version
(engine, model, effort and skills, with the capacity reserved per worker generation, #1693 S4b).
Read `docs/invariants/mission-steps.md` before changing this module.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass

from . import (
    error_text,
    mission_approval,
    mission_values,
    missions,
    model_grades,
    prefs,
    projects,
    runs_text,
    scopedspawn,
    session_input,
)
from .error_text import said, said_around

log = logging.getLogger(__name__)

#: The longest step instruction (`step_prompts.compose`) a brief carries; the whole brief must
#: still fit `mission_structured.STEP_BRIEF_MAX`.
INSTRUCTION_MAX = 6000
#: Checklist lines a brief lists (a step holds at most `schema` limits; this bounds the text).
CHECKLIST_MAX = 12
#: The qualification codes that let an approved alternate start instead of the pick (D6): its
#: client can't hold the role, or its usage is spent. Anything else is the plan's to fix.
SWITCH_CODES = frozenset({"engine_not_mission_ready", "usage_exhausted"})


class StepRefused(missions.StepRefused):
    """A launch refused BEFORE the claim (nothing was written). Same shape as the store's."""


@dataclass(frozen=True)
class Authority:
    """Who asked for the launch. `operator` (the tap) needs no admission; `approval` and
    `consent` are #1951 slice B's, and need `admit`."""

    kind: str = "operator"
    consent_id: str | None = None


@dataclass(frozen=True)
class Use:
    """Which specialist of the assignment launches: the pick, or an approved alternate (D6)."""

    kind: str = "primary"
    index: int | None = None
    reason: str = ""

    @classmethod
    def alternate(cls, index: int, reason: str) -> Use:
        return cls("alternate", index, reason)


OPERATOR = Authority()
PRIMARY = Use()
#: `mission_approval.admit`'s shape: ``(mission_id, step_id, boundary, *, consent_id, alternate)``
#: → ``{ok, reasons, approval_id, new, change}``.
Admit = Callable[..., dict]


# ---- the launch facts (blocking) ----------------------------------------------------------------


def resolve_dir(project_id: object) -> tuple[str, str]:
    """The project's id and its working directory's REAL path, SERVER-side, by the rule the
    dispatch route uses: an unknown, archived or folderless project refuses. Blocking."""
    if not isinstance(project_id, str) or not project_id:
        raise StepRefused(
            "project_unavailable",
            said("this objective names no project", "errorsMissions.steps.objectiveNamesProject"),
        )
    try:
        entity = projects.load().get(project_id)
    except Exception:  # noqa: BLE001 — an unreadable projects file refuses, never guesses
        raise StepRefused(
            "project_unavailable",
            said("could not read the projects", "errorsMissions.steps.couldReadProjects"),
            status=503,
        ) from None
    if entity is None:
        raise StepRefused(
            "project_unavailable",
            said(
                "this objective's project no longer exists",
                "errorsMissions.steps.objectiveProjectLongerExists",
            ),
        )
    if getattr(entity, "archived", False):
        raise StepRefused(
            "project_unavailable",
            said(
                "this objective's project is archived",
                "errorsMissions.steps.objectiveProjectArchived",
            ),
        )
    cwd = entity.default_folder or (entity.folders[0] if entity.folders else "")
    if not cwd:
        raise StepRefused(
            "project_unavailable",
            said(
                "this objective's project has no folder",
                "errorsMissions.steps.objectiveProjectFolder",
            ),
        )
    # THE RESOLVED FOLDER: the shared-folder rule compares these, so a trailing slash or a
    # symlinked second project naming the same directory is the same folder. The launch runs
    # there too, and the fence re-resolves it the same way.
    return entity.id, os.path.realpath(cwd)


def _version(pin: dict) -> dict:
    from . import specialists_store as store

    try:
        v = store.version(pin["id"], int(pin["version"]))
    except store.NotFound:
        raise StepRefused(
            "specialist_unavailable",
            said(
                f"{pin['id']} v{pin['version']} no longer exists",
                "errorsMissions.steps.longerExists",
                id=str(pin["id"]),
                version=str(pin["version"]),
            ),
        ) from None
    except store.StoreError as exc:
        raise StepRefused("specialist_unavailable", error_text.of(exc), status=503) from None
    try:
        archived = bool(store.get(pin["id"]).get("archived"))
    except store.StoreError:
        archived = True  # an unreadable specialist is not launchable
    if archived:
        raise StepRefused(
            "specialist_unavailable",
            said(f"{pin['id']} is archived", "errorsMissions.steps.archived", id=str(pin["id"])),
        )
    return v


def _launch_spec(v: dict) -> dict:
    model = v.get("model")
    return {
        "engine": v["engine"],
        "model": None if model in (None, model_grades.DEFAULT_MODEL) else model,
        "effort": v.get("effort"),
    }


def compose_brief(mission: dict, objective: dict, step: dict) -> str:
    """The step session's brief: server-written, nothing in it from a model.

    The mission's title and instruction, the objective's procedure and the step, the step's own
    instruction (`step_prompts.compose`: the retained brief, then its prompts, with the objective's
    input values and the snapshot's defaults; a missing value refuses), and its checklist."""
    from .playbooks import step_prompts
    from .plugins.manifest import ManifestError

    proc = objective["procedure"]
    flow_step = next((s for s in proc["flow"]["steps"] if s["id"] == step["procedure_step"]), None)
    if flow_step is None:  # the plan validator makes this impossible; fail closed anyway
        raise StepRefused(
            "unknown_step",
            said(
                f"step {step['id']} is not in its procedure",
                "errorsMissions.steps.stepProcedure",
                id=str(step["id"]),
            ),
        )
    declared = {v["name"]: v for v in proc.get("variables") or [] if isinstance(v, dict)}
    values: dict = {
        name: v["default"] for name, v in declared.items() if v.get("default") is not None
    }
    for row in objective.get("inputs") or []:
        if "value" in row:
            values[row["name"]] = row["value"]
    instruction = ""
    if flow_step.get("brief") or flow_step.get("prompts"):
        try:
            instruction = step_prompts.compose(flow_step, declared, values, limit=INSTRUCTION_MAX)
        except ManifestError as exc:
            raise StepRefused(
                "brief_refused",
                said_around(
                    f"step {step['id']}'s instruction can't be written: {exc}",
                    "errorsMissions.steps.stepInstructionWritten",
                    "exc",
                    exc,
                    id=str(step["id"]),
                ),
            ) from None
    title = str(mission.get("title") or "").strip()
    lines = [
        f"You are working ONE step of the mission “{title}”.",
        "",
        f"Objective {objective['id']}: {proc['title']}",
        f"Your step: {flow_step['title']} ({step['id']})",
    ]
    goal = str(mission.get("instruction") or "").strip()
    if goal:
        lines += ["", "The mission, in the operator's words:", goal[:2000]]
    if instruction:
        lines += ["", "How to do this step:", instruction]
    # The check on handed-over values is the server's, and has its own lines below.
    checks = [
        c
        for c in flow_step.get("checklist") or []
        if isinstance(c, dict) and c.get("probe") != missions.STEP_OUTPUT_PROBE
    ]
    if checks:
        lines += ["", "Done means (an independent judge checks each):"]
        lines += [f"- {c.get('title') or c.get('key')}" for c in checks[:CHECKLIST_MAX]]
    lines += mission_values.hand_over_brief(flow_step.get("gives") or [])
    lines += [
        "",
        "Work on this step only. When it is done, say what you did and stop; other steps run "
        "in their own sessions.",
    ]
    return "\n".join(lines)


def launch_facts(mission_id: str, step_id: str, *, revision: int, use: Use = PRIMARY) -> dict:
    """Everything the launch needs, read now, or `StepRefused`. Blocking (store, projects,
    specialists, a client's readiness): call it off the loop."""
    mission = missions.get_mission(mission_id, events_limit=1)
    if mission is None:
        raise missions.MissionError(
            said(
                f"unknown mission {mission_id}",
                "errorsMissions.common.unknownMission",
                missionId=str(mission_id),
            ),
            status=404,
        )
    latest = missions.plan_revision(mission_id)
    if latest is None:
        raise StepRefused(
            "no_plan",
            said(
                "this mission has no plan yet: apply a procedure first",
                "errorsMissions.common.missionPlanYetApply",
            ),
        )
    if latest["revision"] != revision:
        raise StepRefused(
            "revision_superseded",
            said(
                "the plan changed since you read it; read it again",
                "errorsMissions.common.planChangedSinceYou",
            ),
            latest_revision=latest["revision"],
        )
    doc = latest["document"]
    step = next((s for s in doc["steps"] if s["id"] == step_id), None)
    if step is None:
        raise StepRefused(
            "unknown_step",
            said(
                f"step {step_id} is not in this plan",
                "errorsMissions.common.stepPlan",
                stepId=str(step_id),
            ),
            status=404,
        )
    if step["actor"] != "agent":
        raise StepRefused(
            "not_agent",
            said(
                f"step {step_id} is the operator's; it launches no agent",
                "errorsMissions.common.stepOperatorLaunchesAgent",
                stepId=str(step_id),
            ),
        )
    assignment = step["envelope"]["assignment"]
    if assignment is None:
        raise StepRefused(
            "unassigned",
            said(
                f"step {step_id} has no specialist assigned",
                "errorsMissions.common.stepSpecialistAssigned",
                stepId=str(step_id),
            ),
        )
    objective = next(o for o in doc["objectives"] if o["id"] == step["objective"])
    from . import mission_team as team

    # THE TEAM'S ONE PREDICATE, at every start (P5's `qualify`, Hermes on #1581): a grade, model,
    # skill or client change after the assignment refuses an operator's start too, not only an
    # approval-bound one. The context reads the clients and their model lists: off the loop.
    ctx = team.load_context(doc)

    def verdict_of(pin: dict, *, own: bool) -> dict:
        v = team.version_of(ctx, pin)
        if v is None:
            raise StepRefused(
                "specialist_unavailable",
                said(
                    f"{pin['id']} v{pin['version']} no longer exists",
                    "errorsMissions.steps.longerExists",
                    id=str(pin["id"]),
                    version=str(pin["version"]),
                ),
            )
        eff = team.own_effective(v) if own else team.effective_of(assignment, v)
        return team.qualify(step, v, eff, ctx)

    def refuse(code: str, verdict: dict, hint: str = "") -> StepRefused:
        text = "; ".join(r["text"] for r in verdict["reasons"]) or "it does not qualify"
        return StepRefused(code, f"step {step_id}: {text}{hint}", reasons=verdict["reasons"])

    if use.kind == "primary":
        if assignment.get("override") is not None:
            # D-1581-9: a per-mission model override changes what the specialist version runs on,
            # and the create binds the version exactly (`specialist_launch.check_api`). Strictly
            # safer to refuse than to launch without the specialist's skills and capacity.
            raise StepRefused(
                "override_unsupported",
                said(
                    f"step {step_id} has a per-mission model override, which can't start from its "
                    "specialist yet; clear the override to start it",
                    "errorsMissions.steps.stepPerMissionModel",
                    stepId=str(step_id),
                ),
            )
        pin = assignment["specialist"]
        verdict = verdict_of(pin, own=False)
        if not verdict["ok"]:
            switch = {r["code"] for r in verdict["reasons"]} & SWITCH_CODES
            hint = (
                " (an approved alternate may start instead)"
                if switch and assignment["alternates"]
                else ""
            )
            raise refuse("not_qualified", verdict, hint)
        use_reason = ""
    elif use.kind == "alternate":
        alts = assignment["alternates"]
        if use.index is None or not 0 <= use.index < len(alts):
            raise StepRefused(
                "unknown_alternate",
                said(
                    f"step {step_id} has no such alternate",
                    "errorsMissions.steps.stepSuchAlternate",
                    stepId=str(step_id),
                ),
            )
        # D6: an alternate starts only when the pick's client can't (unavailable or out of
        # quota). A full pool is a reason to wait, never to switch.
        pick = verdict_of(assignment["specialist"], own=False)
        switch = [r for r in pick["reasons"] if r["code"] in SWITCH_CODES]
        if pick["ok"] or not switch:
            raise StepRefused(
                "alternate_not_needed",
                said(
                    f"{assignment['specialist']['id']} is not blocked by its client or its usage, "
                    "so its alternate does not start",
                    "errorsMissions.steps.blockedClientUsageSo",
                    id=str(assignment["specialist"]["id"]),
                ),
            )
        use_reason = switch[0]["text"]
        pin = alts[use.index]["specialist"]
        verdict = verdict_of(pin, own=True)
        if not verdict["ok"]:
            raise refuse("not_qualified", verdict)
    else:
        raise ValueError(f"unknown use {use.kind!r}")
    version = _version(pin)
    spec = _launch_spec(version)
    project_id, cwd = resolve_dir(objective["project_id"])
    return {
        "mission": mission,
        "revision": latest["revision"],
        "step": step,
        "objective": objective,
        "specialist": (pin["id"], int(pin["version"])),
        "title": str(version.get("title") or pin["id"]),
        "use_reason": use_reason,
        **spec,
        "project_id": project_id,
        "cwd": cwd,
        "brief": compose_brief(mission, objective, step),
    }


# ---- the seam -----------------------------------------------------------------------------------


def _launch_fences() -> None:
    """The fences every unattended launch carries (`routes.missions.dispatch_approved`), read at
    the seam so no caller can skip them."""
    cfg = prefs.get_mission_orchestration()
    if not cfg.get("enabled"):
        raise StepRefused(
            "orchestration_off",
            said(
                "orchestration is switched off, so nothing may be launched",
                "errorsMissions.common.orchestrationSwitchedOffSo",
            ),
        )
    if str(cfg.get("autonomy") or "") == prefs.ORCH_TIERS[0]:
        raise StepRefused(
            "autonomy_off",
            said(
                "autonomy is off — this instance watches and proposes, and may not start an agent",
                "errorsMissions.common.autonomyOffInstanceWatches",
            ),
        )
    if not (scopedspawn.enabled() and scopedspawn.available()):
        raise StepRefused(
            "no_scope",
            said(
                "this host cannot put a session in its own scope, so an agent could not be "
                "reliably "
                "stopped again; starting a step is refused",
                "errorsMissions.steps.hostCannotPutSession",
            ),
        )


def _grade_now(engine: str, model: str | None) -> str | None:
    """The model's grade in the operator's map right now (`specialists.md`: never cached)."""
    return model_grades.grade_of(engine, model, model_grades.get())


def fence_verdict(plan_id: str) -> str | None:
    """THE check inside the write fence, before the create and again before the brief: None, or
    why the effect is refused. The store's half (`missions.step_launch_verdict`: the run is still
    `claimed`, the revision still the latest, a bound approval or consent still in force), then the
    facts outside the store that can change in the window since the preflight: the specialist
    version still exists and is not archived, is still the CURRENT one when an approval is bound
    (D-P6-1), and its model still meets the step's minimum grade; with an approval bound, also its
    objective's project, procedure and deployment and the project's equipment (#1951 slice B).
    Cheap reads only (no client is asked). Fails closed."""
    from . import specialists_store as store

    why = missions.step_launch_verdict(plan_id)
    if why is not None:
        return why
    try:
        run = missions.step_run_by_plan(plan_id)
        # A SORTIE'S AUTOMATION, READ AGAIN AT THE EFFECT (#2221 P3): a pause keeps the standing
        # consent, so the store's half above still passes; the pause itself refuses here.
        if run.get("consent_id"):
            from . import mission_sorties

            held = mission_sorties.launch_hold(run["mission_id"], run["consent_id"])
            if held is not None:
                return held
        sid, n = run["specialist_id"], int(run["specialist_version"])
        version = store.version(sid, n)
        current = store.get(sid)
        latest = missions.plan_revision(run["mission_id"])
        step = next(x for x in latest["document"]["steps"] if x["id"] == run["step_id"])
        need = (step.get("role") or {}).get("min_grade")
        got = _grade_now(version["engine"], version.get("model")) if need else None
        moved: list[dict] = []
        if run["approval_id"] is not None:
            # EVERY OTHER MUTABLE PIN (#1951 slice B, Hermes 128628): the objective's project,
            # procedure and deployment, and the project's equipment, re-read at each effect,
            # against the pins of the approval the run was CLAIMED under (#2023), never whichever
            # is in force now. A missing record raises: fail closed.
            approval = missions.approval_by_id(run["mission_id"], run["approval_id"])
            moved = mission_approval.effect_reasons(approval, latest["document"], run["step_id"])
    except Exception:  # noqa: BLE001 — an unreadable fact is not permission
        return runs_text.said(
            "what this step starts as could not be re-read, so nothing was started",
            "missionsStored.launch.unreadable",
        )
    if moved:
        return (
            f"{mission_approval.class_text(moved)} while the step was being started "
            f"({moved[0]['text']}), so nothing was started"
        )
    if current.get("archived"):
        return runs_text.said(
            f"{sid} was archived while the step was being started, so nothing was started",
            "missionsStored.launch.specialistArchived",
            specialist=sid,
        )
    if (
        run["authority"] != "operator"
        and int((current.get("current") or {}).get("version") or 0) != n
    ):
        return runs_text.said(
            f"{sid} changed since the plan was approved, so nothing was started",
            "missionsStored.launch.specialistChanged",
            specialist=sid,
        )
    if need and model_grades.rank(got) < model_grades.rank(need):
        return runs_text.said(
            f"{sid}'s model no longer meets the step's minimum grade ({need}), "
            "so nothing was started",
            "missionsStored.launch.belowGrade",
            specialist=sid,
            grade=need,
        )
    return None


async def start_step(
    mission_id: str,
    step_id: str,
    *,
    revision: int,
    authority: Authority = OPERATOR,
    admit: Admit | None = None,
    use: Use = PRIMARY,
    expect_cwd: str | None = None,
    registry=None,
) -> dict:
    """Claim and launch one episode of ``step_id``. THE seam (module note). Raises
    `missions.StepRefused` (or `MissionError`) when nothing was written; otherwise returns the
    launch's outcome and the run as it settled: ``{outcome, reason, state, session_key, run}``.

    ``expect_cwd`` is the operator's comparand: the directory the view showed. ``admit`` is
    required for an `approval` / `consent` authority and refused for the operator's."""
    from . import mission_dispatch

    missions.validate_id(mission_id)
    missions.validate_step_id(step_id)
    if authority.kind not in missions.STEP_AUTHORITIES:
        raise ValueError(f"unknown authority {authority.kind!r}")
    if (authority.kind == "operator") != (admit is None):
        raise ValueError("an operator launch takes no admission; any other authority needs one")
    policy_epoch = session_input.policy_fingerprint()
    _launch_fences()
    await reconcile(mission_id)
    # THE ADMISSION FIRST (#1951 slice B): an approved launch is refused by the approval's own
    # re-check, recorded once per change with its closed codes, before the launch facts are read,
    # so no refusal of a launch nobody tapped goes unrecorded (a stale or archived specialist
    # would otherwise be refused by the team's predicate alone, silently).
    approval_id: str | None = None
    if admit is not None:
        boundary = "consent" if authority.kind == "consent" else "launch"
        # An approved alternate (D6) is admitted on ITS OWN pin, never the pick's (#1951 B).
        akw: dict = {}
        if authority.consent_id:
            akw["consent_id"] = authority.consent_id
        if use.kind == "alternate":
            akw["alternate"] = use.index
        verdict = await asyncio.to_thread(lambda: admit(mission_id, step_id, boundary, **akw))
        if not verdict.get("ok"):
            # Recorded by the admission itself, once per (step, what changed): nothing claimed.
            raise StepRefused(
                "admission_refused",
                "; ".join(r.get("text", "") for r in verdict.get("reasons") or [])
                or "the launch was not admitted",
                reasons=verdict.get("reasons") or [],
                new=bool(verdict.get("new")),
                change=verdict.get("change"),
                approval_id=verdict.get("approval_id"),
            )
        approval_id = verdict.get("approval_id")
    facts = await asyncio.to_thread(launch_facts, mission_id, step_id, revision=revision, use=use)
    if expect_cwd is not None and expect_cwd != facts["cwd"]:
        raise StepRefused(
            "cwd_moved",
            said(
                "that project now resolves somewhere else; read the steps again",
                "errorsMissions.steps.projectNowResolvesSomewhere",
            ),
        )

    def claim() -> dict:
        return missions.claim_step(
            mission_id,
            step_id,
            revision=facts["revision"],
            engine=facts["engine"],
            model=facts["model"],
            effort=facts["effort"],
            specialist=facts["specialist"],
            use=use.kind,
            alternate_index=use.index,
            use_reason=facts["use_reason"] or use.reason,
            project_id=facts["project_id"],
            cwd=facts["cwd"],
            brief=facts["brief"],
            authority=authority.kind,
            approval_id=approval_id,
            consent_id=authority.consent_id if authority.kind == "consent" else None,
        )

    async def claim_and_launch() -> tuple[str, dict]:
        plan = await missions.run_admitted(claim)
        plan_id = plan["plan_id"]
        out = await mission_dispatch.run(
            mission_id,
            plan,
            registry=registry,
            policy_epoch=policy_epoch,
            verify_cwd=lambda: resolve_dir(facts["project_id"])[1],
            extra_authorize=lambda: fence_verdict(plan_id),
        )
        return plan_id, out

    # THE CLAIM AND ITS LAUNCH ARE ONE PROTECTED TASK (Hermes on #2001). A request cancelled while
    # the claim's worker is in flight cancels only its await: the transaction can still commit,
    # and a claim whose launch never runs is a keyless `claimed` run and a `dispatching` mission
    # owned by a live process, which recovery rightly skips, holding a slot and a folder for the
    # life of the process. So the claim and `mission_dispatch.run` (which settles every outcome,
    # a cancellation included) run as one task the request cannot reach: shielded, joined to
    # completion on cancellation, and only then is the cancellation re-raised.
    task = asyncio.ensure_future(claim_and_launch())
    try:
        plan_id, out = await asyncio.shield(task)
    except asyncio.CancelledError:
        while not task.done():
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await asyncio.shield(task)
        raise
    run = await missions.run_admitted(lambda: missions.step_run_by_plan(plan_id))
    return {
        "outcome": out.get("outcome"),
        "reason": out.get("reason") or "",
        "state": out.get("state"),
        "session_key": out.get("session_key"),
        "run": public_run(run) if run else None,
    }


#: Why a step's session was not stopped. Plain text; a write passes `runs_text.upgrade(...)` so the
#: step run's detail gets the message (#2614 L2 T2).
_NOT_OURS = {
    "detached": runs_text.sentence(
        "missionsStored.stepStop.detached",
        "its session was detached from the mission, so it was not stopped",
    ),
    "elsewhere": runs_text.sentence(
        "missionsStored.stepStop.elsewhere",
        "its session is held by another mission, so it was not stopped",
    ),
    "member": runs_text.sentence(
        "missionsStored.stepStop.member",
        "the mission holds its session as another member, so it was not stopped",
    ),
}


def _and_not_ours(why: str, outcome: str) -> str:
    """A settled run's detail when its session was not ours to stop: ``"{why}; {not ours}"``."""
    english = f"{why}; {_NOT_OURS[outcome]}"
    if not runs_text.ours(why):
        return english
    return runs_text.said(
        english,
        "missionsStored.stepStop.notOurs",
        why=runs_text.upgrade(why),
        reason=runs_text.upgrade(_NOT_OURS[outcome]),
    )


async def stop_step(mission_id: str, step_id: str, episode: int) -> dict:
    """Stop a step's session (the operator's Stop; it only reduces an effect, so it needs no
    admission). Always through `mission_fence.fenced_step_stop`, which picks what to do from the
    session's MEMBERSHIP, never from the run's state: `stopped` only when the worker was PROVED
    gone (this mission's step member, or an orphan nobody holds); a session the operator detached
    or that is held as another member or by another mission is never stopped (`failed` with why);
    an unproved stop leaves `unknown`, which keeps the slot and the folder. A settled `unknown`
    run also discharges its kept dispatch record, in the same fence. Returns the run as it now
    is."""
    from . import mission_fence

    missions.validate_id(mission_id)
    missions.validate_step_id(step_id)
    run = await missions.run_admitted(lambda: missions.step_run(mission_id, step_id, episode))
    if run is None:
        raise missions.MissionError(
            said("no such step run", "errorsMissions.steps.suchStepRun"), status=404
        )
    if run["state"] == "claimed":
        raise StepRefused(
            "launch_in_flight",
            said(
                "this step is still being started; try again",
                "errorsMissions.steps.stepStillBeingStarted",
            ),
        )
    if run["state"] not in ("running", "unknown"):
        raise StepRefused(
            "not_open",
            said(
                f"this step run is {run['state']}; nothing to stop",
                "errorsMissions.steps.stepRunNothingStop",
                state=str(run["state"]),
            ),
        )
    was = run["state"]

    def settle(outcome: str) -> None:
        if outcome == "stopped":
            to = "stopped"
            detail = runs_text.said("the operator stopped it", "missionsStored.stepStop.byYou")
        elif outcome in _NOT_OURS:
            to, detail = "failed", runs_text.upgrade(_NOT_OURS[outcome])
        elif was == "running":
            to = "unknown"
            detail = runs_text.said(
                "the session could not be proved stopped", "missionsStored.stepStop.unproved"
            )
        else:
            return  # still unknown: the slot, the folder and the record stay
        if (
            missions.finish_step_run(mission_id, step_id, episode, to=to, detail=detail, expect=was)
            and was == "unknown"
        ):
            # The kept dispatch record goes with it: the mission can launch again now.
            missions.clear_dispatch(mission_id, expect_plan=run["plan_id"], stopped=to == "stopped")

    key = run.get("session_key")
    if key:
        await mission_fence.fenced_step_stop(mission_id, key, settle)
    else:
        await missions.run_admitted(lambda: settle("stopped"))  # nothing was ever started
    settled = await missions.run_admitted(lambda: missions.step_run(mission_id, step_id, episode))
    return public_run(settled)


# ---- the mission's controls (S4) ----------------------------------------------------------------


async def _settled_or_claimed(mission_id: str, wait_s: float) -> list[dict]:
    """The runs, after waiting up to ``wait_s`` for every launch still in flight (`claimed`) to
    settle: a brief can be handed over just before a pause commits, and its run stays `claimed`
    until the settlement adopts the session (Hermes on #2007). Holds no lock while it waits."""
    import time as _time

    deadline = _time.monotonic() + wait_s
    while True:
        runs = await missions.run_admitted(lambda: missions.step_runs(mission_id))
        if not any(r["state"] == "claimed" for r in runs) or _time.monotonic() >= deadline:
            return runs
        await asyncio.sleep(0.25)


async def pause(mission_id: str, *, interrupt: bool = False) -> dict:
    """Pause new steps: no step starts and no automatic turn is admitted until Continue. Steps
    already running finish their current turn, or (``interrupt``) have it interrupted: they stay
    running and take the operator's messages. A launch still settling is waited for (bounded);
    one that has not settled is reported as NOT interrupted, never skipped silently. Returns
    ``{budget, interrupted, not_interrupted}``."""
    from . import structured_runtime as runtime

    missions.validate_id(mission_id)
    budget = await missions.run_admitted(lambda: missions.set_pause(mission_id, paused=True))
    interrupted: list[str] = []
    pending: list[str] = []
    if interrupt:
        for r in await _settled_or_claimed(mission_id, SETTLE_WAIT_S):
            key = r.get("session_key")
            if r["state"] == "claimed":
                pending.append(r["step_id"])
                continue
            if r["state"] != "running" or not key:
                continue
            try:
                snap = await runtime.snapshot(key)
                turn = snap.get("active_turn")
                if turn:
                    await runtime.interrupt(key, operation_id=str(uuid.uuid4()), turn_id=turn)
                    interrupted.append(r["step_id"])
            except Exception:  # noqa: BLE001 — an interrupt only reduces an effect
                log.info("mission %s: step %s not interrupted", mission_id, r["step_id"])
                pending.append(r["step_id"])
    return {"budget": budget, "interrupted": interrupted, "not_interrupted": pending}


async def resume(mission_id: str) -> dict:
    """Continue: lift the operator's pause. Nothing starts by itself; Start is still a tap."""
    missions.validate_id(mission_id)
    return {
        "budget": await missions.run_admitted(lambda: missions.set_pause(mission_id, paused=False))
    }


#: How long Pause (with interrupt) and Stop mission wait for a launch already in flight to settle
#: before answering. Short, so a proxied request does not time out; a Stop is recorded anyway and
#: finished by the reconcile pass (`stopping`).
SETTLE_WAIT_S = 10.0


async def stop_all(mission_id: str) -> dict:
    """Stop the mission's steps. The request is RECORDED first (`mission_budgets.stopping`, with
    the operator's hold): nothing new starts, a launch not yet past its effects is refused at
    them, and the reconcile pass stops every open run as soon as it can, a launch that settles
    later included, until Continue. Then, after waiting briefly for launches in flight, every open
    run is stopped now through the fence. Returns ``{stopped, pending}``: `pending` are launches
    still settling, which the recorded stop will finish (Hermes on #2007: never reported as done).
    Steps that never started stay unstarted. The mission is closed by the operator's controls."""
    missions.validate_id(mission_id)
    try:
        await missions.run_admitted(
            lambda: missions.set_pause(mission_id, paused=True, stopping=True)
        )
    except missions.MissionError:
        pass  # no budget yet: nothing has started, so nothing can be in flight either
    out, pending = [], []
    for r in await _settled_or_claimed(mission_id, SETTLE_WAIT_S):
        if r["state"] == "claimed":
            pending.append(
                {
                    **public_run(r),
                    "note": "still being started; it is stopped as soon as its launch settles",
                }
            )
        elif r["state"] in ("running", "unknown"):
            try:
                out.append(await stop_step(mission_id, r["step_id"], r["episode"]))
            except missions.MissionError as exc:
                # The run moved between the read and the stop (reconcile settled it): say so.
                now = await missions.run_admitted(
                    lambda r=r: missions.step_run(mission_id, r["step_id"], r["episode"])
                )
                if now is not None:
                    out.append({**public_run(now), "note": str(exc)})
    return {"stopped": out, "pending": pending}


# ---- reconcile, read ----------------------------------------------------------------------------


def _settled_runs(mission_id: str) -> list[tuple[dict, str]]:
    """The `running` runs whose step the evidence now says is `done` or `failed`. Blocking."""
    from . import mission_plan_document as plan_doc

    runs = [r for r in missions.step_runs(mission_id) if r["state"] == "running"]
    if not runs:
        return []
    latest = missions.plan_revision(mission_id)
    if latest is None:
        return []
    states = plan_doc.step_states(latest["document"], missions.objectives(mission_id))
    return [
        (r, states[r["step_id"]]) for r in runs if states.get(r["step_id"]) in ("done", "failed")
    ]


async def _observe(key: str):
    """The session's pre-fence observation, awaited on the MAIN loop (`fence_idle.observe`,
    #2232): its snapshot is never taken inside the fence."""
    from . import fence_idle

    return await fence_idle.observe(key)


def _idle(key: str, obs=None) -> bool:
    """Is ``key``'s session between turns, with no background task running, as observed before
    the fence and unchanged since? Asked INSIDE the fence (`fenced_step_stop(idle=…)`), where no
    guarded turn can be admitted: lock-free and `asyncio`-free (`fence_idle.validate`, #2232).
    False while a turn or task runs (evidence can land mid-turn, Hermes on #1581), when it moved
    since the observation, and when it can't be read: the next pass looks again."""
    from . import fence_idle

    return fence_idle.validate(obs) is not None


async def finish_recorded_stops() -> int:
    """Stop every open run of every mission whose Stop is recorded. Runs on every supervisor tick
    whether or not supervision is enabled (a recorded stop is the operator's, and it only
    reduces an effect). Never raises."""
    try:
        mids = await missions.run_admitted(missions.stopping_missions)
    except Exception:  # noqa: BLE001 — retried by the next tick
        return 0
    n = 0
    for mid in mids:
        try:
            runs = await missions.run_admitted(lambda m=mid: missions.step_runs(m))
            for r in runs:
                if r["state"] in ("running", "unknown") and r.get("session_key"):
                    with contextlib.suppress(missions.MissionError):
                        await stop_step(mid, r["step_id"], r["episode"])
                        n += 1
        except Exception:  # noqa: BLE001 — one mission must not stop the others
            log.debug("mission %s: recorded stop not finished", mid, exc_info=True)
    return n


async def reconcile(mission_id: str) -> int:
    """Settle `running` runs whose step the evidence now says is `done` or `failed` (D-1581-6).

    Derived state stays the authority; this records it, with one thread row. The step's session
    is stopped once it is IDLE, under the adoption fence, and the run settles in that same fence
    only on a PROVED stop (or when the operator detached the session, or another mission holds
    it: nothing is stopped then). So the concurrency slot and the folder come back only when
    nothing of that step still runs; a session mid-turn is left for the next pass. Settling also
    releases the session from the roster, so nothing the mission automates sends into it again.
    Never raises (the supervisor calls it every pass)."""
    from . import mission_fence

    # THE WALL CLOCK, between turns (#1581 S3): a step-mode mission whose running time is used up
    # is held here, so no new step or automatic turn starts; turns already running finish.
    try:
        await missions.run_admitted(lambda: missions.hold_if_spent(mission_id))
    except Exception:  # noqa: BLE001 — retried by the next pass
        log.debug("mission %s: budget clock not read", mission_id, exc_info=True)
    # A RECORDED STOP (Stop mission) is finished here: every open run that has settled is stopped
    # through the fence, a launch that settled after the request included.
    try:
        b = await missions.run_admitted(lambda: missions.budget(mission_id))
        if b and b.get("stopping"):
            runs = await missions.run_admitted(lambda: missions.step_runs(mission_id))
            for r in runs:
                if r["state"] in ("running", "unknown") and r.get("session_key"):
                    with contextlib.suppress(missions.MissionError):
                        await stop_step(mission_id, r["step_id"], r["episode"])
    except Exception:  # noqa: BLE001 — retried by the next pass
        log.debug("mission %s: recorded stop not finished", mission_id, exc_info=True)
    # BOUNDED REWORK (#1951 §4): a review that asked for changes consumes one round of its edge,
    # once, and makes its target ready again as a new episode (or asks, past the bound). It
    # launches nothing: the runner, or the operator's Start, does.
    from . import mission_rework

    await mission_rework.sweep(mission_id)
    try:
        todo = await missions.run_admitted(lambda: _settled_runs(mission_id))
    except Exception:  # noqa: BLE001 — retried by the next pass
        log.debug("mission %s: step reconcile could not read", mission_id, exc_info=True)
        return 0
    n = 0
    for run, derived in todo:
        try:
            why = (
                runs_text.said("its evidence is met", "missionsStored.stepStop.evidenceMet")
                if derived == "done"
                else runs_text.said("its evidence failed", "missionsStored.stepStop.evidenceFailed")
            )
            settled: list[bool] = []

            def settle(outcome: str, r=run, d=derived, w=why, out=settled) -> None:
                if outcome in ("leaked", "busy"):
                    return  # still working, or not proved: the slot and the folder stay held
                detail = w if outcome == "stopped" else _and_not_ours(w, outcome)
                out.append(
                    missions.finish_step_run(
                        mission_id,
                        r["step_id"],
                        r["episode"],
                        to=d,
                        detail=detail,
                        expect="running",
                    )
                    is not None
                )

            key = run.get("session_key")
            if not key:
                await missions.run_admitted(lambda s=settle: s("stopped"))
            else:
                obs = await _observe(key)  # on this loop, BEFORE the fence (#2232)
                await mission_fence.fenced_step_stop(
                    mission_id, key, settle, idle=lambda k=key, o=obs: _idle(k, o)
                )
            n += 1 if any(settled) else 0
        except Exception:  # noqa: BLE001 — one run must not stop the others
            log.debug(
                "mission %s: step %s not reconciled", mission_id, run["step_id"], exc_info=True
            )
    return n


def run_of_session(session_key: str) -> dict | None:
    """``{mission_id, step_id, episode, state}`` of the step run a session belongs to, or None.
    The lookup a gate settlement (#1951 slice B) uses to find the step a tool request is for."""
    run = missions.step_run_of_session(session_key)
    if run is None:
        return None
    return {k: run[k] for k in ("mission_id", "step_id", "episode", "state")}


_PUBLIC = (
    "step_id",
    "episode",
    "revision",
    "state",
    "session_key",
    "engine",
    "model",
    "effort",
    "use_kind",
    "alternate_index",
    "use_reason",
    "project_id",
    "cwd",
    "authority",
    "detail",
    "created_at",
    "updated_at",
    "ended_at",
)


#: Who started a run, in the board's words (server text).
STARTED_BY = {
    "operator": "started by you",
    "approval": "started by HQ under your approval",
    "consent": "started by an automation under your standing consent",
}


def public_run(run: dict) -> dict:
    out = {k: run.get(k) for k in _PUBLIC}
    out["specialist"] = {"id": run["specialist_id"], "version": int(run["specialist_version"])}
    out["started_by"] = STARTED_BY.get(str(run.get("authority") or ""), "")
    return out


def _answers(run: dict, at: float) -> bool:
    """Does `run` answer a refusal recorded at `at`? A run that started something (not `refused`)
    and is open now (a running step is never `refused`, whichever was written first: the race of
    the runner's admission with the operator's Start), or was written AFTER the refusal (claimed
    or ended since). EPISODE-AWARE (#2023): an earlier episode that ended before the refusal never
    hides it (a refused rework reopen, `bound_reached`)."""
    if run.get("state") == "refused":
        return False
    if run.get("state") in missions.OPEN_STEP_STATES:
        return True
    return max(float(run.get("created_at") or 0), float(run.get("ended_at") or 0)) > at


def _refusal_view(refusals: list[dict], runs: list[dict], state: str = "") -> dict | None:
    """A step's standing refusal under the approval in force (#1951 slice B, D-P6-8): the newest
    recorded one, unless a run answers it (`_answers`). Server text and the closed codes only."""
    if not refusals:
        return None
    last = refusals[-1]
    if any(_answers(r, float(last["created_at"])) for r in runs):
        return None
    reasons = [{k: r[k] for k in ("code", "text", "old", "new") if k in r} for r in last["reasons"]]
    codes = sorted({r["code"] for r in reasons})
    if "bound_reached" in codes:
        # Past the approved rework bound (#1951 §4): nothing changed that a new approval would fix
        # for HQ; the step is the operator's to start.
        remedy = "Start the step yourself if it should run again; HQ starts it no more."
    elif state in ("draft", "planned"):
        # The remedy by the mission's state: a plan can be approved again only before it runs.
        remedy = "Approve the plan again to let HQ go on, or start the step yourself."
    else:
        remedy = (
            "Start the step yourself, or stop the mission: a running mission's plan can't be "
            "approved again."
        )
    return {
        "boundary": last["boundary"],
        "at": last["created_at"],
        "codes": codes,
        "reasons": reasons,
        # Worded from the RECORDED reasons, whose `cause` and consent marks the public ones
        # drop: the board names what the bell row and the gate name (#2023).
        "text": f"Not started: {mission_approval.class_text(last['reasons'])}. Nothing was "
        "reserved, given or started. HQ asks once per change.",
        "remedy": remedy,
    }


def _why_not(
    mission: dict, step: dict, derived: str, runs: list[dict], open_n: int, cap: int
) -> str | None:
    if step["actor"] != "agent":
        return "the operator's step"
    if step["envelope"]["assignment"] is None:
        return "no specialist assigned"
    if any(r["state"] in missions.OPEN_STEP_STATES for r in runs):
        return "already running"
    if derived != "ready":
        return {"waiting": "waiting for an earlier step", "done": "done", "failed": "failed"}.get(
            derived, derived
        )
    if str(mission.get("state") or "") not in missions.STEP_LAUNCH_STATES:
        return f"the mission is {mission.get('state')}"
    if open_n >= cap:
        return f"{open_n} of {cap} steps are running"
    return None


def view_sync(mission_id: str) -> dict:
    """The steps of the latest plan revision, their derived state, their runs, and whether each
    can start now (or why not), as far as a cheap read can tell: readiness, the cap, a held or
    shared folder, orchestration. The specialist's qualification (which may ask a client) is the
    start's preflight, so `can_start` is a hint the start re-checks, never a promise. Blocking;
    no reconcile here (a read has no side effects)."""
    from . import mission_plan_document as plan_doc

    mission = missions.get_mission(mission_id, events_limit=1)
    if mission is None:
        raise missions.MissionError(
            said(
                f"unknown mission {mission_id}",
                "errorsMissions.common.unknownMission",
                missionId=str(mission_id),
            ),
            status=404,
        )
    latest = missions.plan_revision(mission_id)
    runs = missions.step_runs(mission_id)
    if latest is None:
        return {"mission_id": mission_id, "revision": None, "steps": [], "concurrency": None}
    doc = latest["document"]
    states = plan_doc.step_states(doc, missions.objectives(mission_id))
    open_n = sum(1 for r in runs if r["state"] in missions.OPEN_STEP_STATES)
    cap = missions.step_concurrency()
    by_obj = {o["id"]: o for o in doc["objectives"]}
    folders = missions.open_step_folders()
    values = mission_values.states(mission_id, doc)
    too_large = mission_values.too_large(
        mission_id, doc, [sid for sid in values if states.get(sid) == "ready"]
    )
    cfg = prefs.get_mission_orchestration()
    switched_off = not cfg.get("enabled") or str(cfg.get("autonomy") or "") == prefs.ORCH_TIERS[0]
    budget = missions.budget(mission_id)
    held = "stopping" if (budget or {}).get("stopping") else (budget or {}).get("hold")
    # UNDER AN APPROVAL IN FORCE (#1951 slice B): who starts the ready steps, the operator's
    # per-step holds, and each step's standing refusal.
    approval = missions.approval(mission_id)
    if approval is not None and approval.get("revoked_at") is not None:
        approval = None
    holds = missions.step_holds(mission_id)
    from . import mission_rework

    rework = mission_rework.view(mission_id, doc)
    reopens = missions.open_reopens(mission_id, doc)
    refusals: dict[str, list[dict]] = {}
    if approval is not None:
        for r in missions.refusals(mission_id):
            if r["approval_id"] == approval["id"] and r["boundary"] != "gate":
                refusals.setdefault(r["step"], []).append(r)
    steps = []
    for s in doc["steps"]:
        mine = [r for r in runs if r["step_id"] == s["id"]]
        derived = states.get(s["id"], "waiting")
        cwd = None
        if s["actor"] == "agent":
            try:
                cwd = resolve_dir(by_obj[s["objective"]]["project_id"])[1]
            except StepRefused:
                cwd = None
        why = _why_not(mission, s, derived, mine, open_n, cap)
        if why is None and cwd is None:
            why = "the project has no folder"
        if why is None and cwd in folders:
            other = folders[cwd]
            why = (
                f"{other['step_id']} is working in the same folder"
                if other["mission_id"] == mission_id
                else f"a step of another mission is working in the same folder ({cwd})"
            )
        if why is None and s["id"] in too_large:
            why = "the values it gets are too large for a brief"
        if why is None and switched_off:
            why = "orchestration is off or its autonomy is off"
        if why is None and held:
            why = {
                "operator": "the mission is paused",
                "stopping": "the mission is being stopped",
            }.get(held, "the budget is spent")
        on_hold = s["id"] in holds
        # HQ STARTS EACH STEP ONCE under an approval (#1951; independent reviews of #2019): a step
        # that has run at all, whoever started it (the operator's Start included) and under
        # whichever approval, is never started again by the runner. A run that ended without its
        # evidence (a Stop, a failed launch, a lost session) is the operator's to restart. A
        # refused create started nothing and does not count. The claim enforces the same rule
        # (`already_ran`). A REWORK REOPEN (§4) no run has consumed yet is the only further
        # episode: the claim's own rule (`missions.open_reopens`), read from the record its first
        # run writes, never from clocks.
        ran = (
            approval is not None
            and s["id"] not in reopens
            and any(r["state"] != "refused" for r in mine)
        )
        refusal = _refusal_view(refusals.get(s["id"], []), mine, str(mission.get("state") or ""))
        # PAST THE APPROVED BOUND (§4): a standing `bound_reached` refusal is final under this
        # approval (its runs only grow), so the runner offers the step no more; the refusal
        # itself was the one decision and notice.
        bound_used = refusal is not None and "bound_reached" in refusal["codes"]
        steps.append(
            {
                "id": s["id"],
                "title": s["title"],
                "actor": s["actor"],
                "objective": s["objective"],
                "after": list(s["after"]),
                "derived": derived,
                "assignment": s["envelope"]["assignment"],
                "cwd": cwd,
                "can_start": why is None,
                "why_not": why,
                "held": on_hold,
                "hold_text": (
                    "Ready, and waiting for you: you asked to be asked before it starts."
                    if on_hold and why is None and approval is not None
                    else None
                ),
                "runner_done": ran or bound_used,
                "runner_text": (
                    "This step has run already, and HQ starts a step only once; start it again "
                    "yourself."
                    if ran
                    and derived not in ("done",)
                    and not any(r["state"] in missions.OPEN_STEP_STATES for r in mine)
                    else None
                ),
                "refusal": refusal,
                "rework": rework.get(s["id"]),
                # THE RULE ITSELF (#2795): where this step's rework sends work back to, on which
                # evidence, for how many rounds. The plan revision's own row, read-only; the
                # mission page's flow draws it and decides nothing from it.
                "rework_edge": (
                    None
                    if s.get("rework") is None
                    else {
                        "to": s["rework"]["to"],
                        "when": s["rework"]["when"],
                        "max_rounds": s["rework"]["max_rounds"],
                    }
                ),
                # What it hands over and gets (#3054): names and states, never a value.
                **({"values": values[s["id"]]} if s["id"] in values else {}),
                "runs": [public_run(r) for r in mine],
            }
        )
    runner = None
    from . import mission_runner  # at call time: it imports this module

    if approval is not None and not mission_runner.runs():
        # A host kill switch (`AGENT_SESSIONS_MISSION_RUNNER=0` or
        # `AGENT_SESSIONS_MISSION_SUPERVISOR=0`): only the runner is off, never the operator's
        # Start.
        runner = (
            "HQ starts no step: starting steps by itself is switched off on this host. Start "
            "steps yourself."
        )
    elif approval is not None and switched_off:
        runner = (
            "HQ starts no step while orchestration or its autonomy is off; start steps yourself, "
            "or turn orchestration on."
        )
    elif approval is not None:
        runner = (
            f"HQ starts each agent step of revision {latest['revision']} when it is ready, on its "
            "approved specialist, after checking the approval again. A step you hold waits for "
            "your Start."
            if int(approval["revision"]) == int(latest["revision"])
            else f"Your approval covers revision {approval['revision']}, and the plan is at "
            f"revision {latest['revision']}, so HQ starts no step. "
            + (
                "Approve it again to let HQ start steps."
                if mission.get("state") in ("draft", "planned")
                else "Start each step yourself; a running mission's plan can't be approved again."
            )
        )
    return {
        "mission_id": mission_id,
        "title": mission.get("title"),
        "mission_state": mission.get("state"),
        "revision": latest["revision"],
        "concurrency": {"open": open_n, "cap": cap},
        "budget": budget,
        "approval": None
        if approval is None
        else {"id": approval["id"], "revision": int(approval["revision"])},
        "runner": runner,
        # Each objective's title and order, from the same revision (#2795): the flow's headings.
        "objectives": [
            {
                "id": o["id"],
                "title": o["procedure"]["title"],
                "after": list(o.get("after") or []),
            }
            for o in doc["objectives"]
        ],
        "steps": steps,
    }


__all__ = [
    "OPERATOR",
    "PRIMARY",
    "Admit",
    "Authority",
    "StepRefused",
    "Use",
    "compose_brief",
    "launch_facts",
    "public_run",
    "fence_verdict",
    "reconcile",
    "resolve_dir",
    "run_of_session",
    "STARTED_BY",
    "start_step",
    "stop_step",
    "view_sync",
]
