"""Run a playbook (#2221 P3): each run starts ONE mission from a deployed procedure — a sortie.

``inputs = {project_id, flow_id, team, start, close?, item?, variable?, per_item?, wake_when?,
bypass?}``:

* ``project_id`` / ``flow_id`` — one deployed, ready procedure of one project. Never the delivery's
  choice.
* ``team`` — ``{step id: {id, version}}``: the specialist version for each agent step, proposed
  from the specialist pool by the wizard's read (`mission_sorties.procedures`) and checked at save
  with #1951's own predicate. Exactly the procedure's agent steps, no alternates.
* ``start`` — ``"approval"`` (the default): each run prepares its mission, plan and team, and the
  operator approves it on its card before any agent starts. ``"unattended"``: the run writes the
  approval and a standing consent itself, from THIS automation's consent. Refused when this
  install switched it off (`mission_sorties.unattended_released`) or unless the automation
  has an expiry at most 30 days ahead.
* ``item`` — ``"pull_request"`` or ``"issue"``: each run is about one item, named by the typed
  values ``from_delivery`` maps (``repo``: a choice of operator-approved repository addresses;
  ``number``: a number; optionally ``revision``: a text such as the head commit). One item has at
  most one run going, and at most ``per_item`` runs ever (`automations_store.begin_delivery`).
* ``variable`` — a choosable input of the procedure (#1076, a ``branch`` argument's variable) the
  item's pull request picks: the server finds that number among the open pull requests of the
  reviewed repository and takes its head branch. No text of the delivery reaches the plan.

* ``wake_when`` — conditions on a delivery (the trigger's own closed grammar). A delivery they
  hold for is WAKE-ONLY: it never starts a run, whatever the trigger's conditions say. When a run
  is going for its item, that run's mission gets an early supervisor pass, which reads its
  evidence again; otherwise nothing happens. An event for an item whose run is going (a new
  push) wakes it the same way.
* ``close`` — ``"operator"`` (the default): a finished mission waits in review for the operator.
  ``"routine"``: the mission closes itself once it is in review with every gate met, every step
  done and nothing waiting for the operator, while this automation's consent stands
  (`mission_sorties.routine_close`).
* ``bypass`` — true: the mission's agents skip permission prompts (#3022), consented as the
  scope's own ``bypass``. Left out, they ask, whatever the default for new sessions says.

Pinned at consent: the project's folder, the deployed procedure (playbook, revision, deployment,
flow digest, reviewed targets) and #1951's pins of the plan with this team (their digest and the
approval card's lines). Everything here is in the consent's target, compared for equality: any
change is a new approval. Nothing here merges.

Read `docs/invariants/sorties.md` first.
"""

from __future__ import annotations

import hashlib
import json
import re
import time

from .. import automations as model
from .. import error_text, runs_text, view_text
from .. import mission_sorties as sorties
from ..error_text import said, said_around
from . import plugins

ID = "run_playbook"
LABEL = "Run a playbook"
WEBHOOK = True
MESSAGE = False
SECRET_REFUSAL = "running a playbook carries no message"  # noqa: S105 — words, not a secret
TARGET_WORDS = {
    "project_id": "a different project",
    "cwd": "the project's folder changed",
    "playbook": "a different playbook",
    "playbook_name": "the playbook's name changed",
    "revision": "the playbook was deployed again",
    "deployment": "the playbook was deployed again",
    "flow_id": "a different procedure",
    "procedure": "the procedure's title changed",
    "procedure_digest": "the procedure changed",
    "targets": "what the procedure checks changed",
    "team": "a different team",
    "plan": "the plan changed (a specialist, the project's equipment or the steps)",
    "plan_lines": "what the plan's approval covers changed",
    "start": "who approves each run",
    "item": "a different kind of item",
    "variable": "a different input the item picks",
    "repos": "the repositories an item may come from changed",
    "within": "the repository the procedure was reviewed for changed",
    "per_item": "a different number of runs per item",
    "wake_when": "which events only wake a run",
    "close": "who closes each mission",
}
_INPUTS = {
    "project_id",
    "flow_id",
    "team",
    "start",
    "close",
    "item",
    "variable",
    "per_item",
    "wake_when",
    "bypass",
}
CLOSES = ("operator", "routine")
_MAPPED = {"repo", "number", "revision"}
_ID_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z")
TEAM_MAX = 32
PER_ITEM_DEFAULT = 4
PER_ITEM_MAX = 20
#: An unattended automation's expiry is at most this far ahead (#1951's standing consent).
UNATTENDED_DAYS_MAX = 30
NO_ITEM = runs_text.sentence(
    "runs.playbook.noItem",
    "this run carries no item: an automation that runs per item starts from its webhook",
)


# ---- validation and save ------------------------------------------------------------------------


def _team(raw: object) -> dict:
    if not isinstance(raw, dict) or len(raw) > TEAM_MAX:
        raise model.AutomationError(
            said(
                f"team is an object of at most {TEAM_MAX} steps",
                "errorsAutomations.runPlaybook.teamTooMany",
                teamMax=TEAM_MAX,
            )
        )
    out: dict = {}
    for step, pick in raw.items():
        if not isinstance(step, str) or not step or len(step) > 160:
            raise model.AutomationError(
                said("team: each key is a step id", "errorsAutomations.runPlaybook.teamKeys")
            )
        p = model._obj(pick, f"team {step}", {"id", "version"}, {"id", "version"})
        sid, n = p["id"], p["version"]
        if not isinstance(sid, str) or not _ID_RE.match(sid):
            raise model.AutomationError(
                said(
                    f"team {step}: id must be a specialist id",
                    "errorsAutomations.runPlaybook.teamId",
                    step=str(step),
                )
            )
        if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 10**6:
            raise model.AutomationError(
                said(
                    f"team {step}: version must be a specialist version",
                    "errorsAutomations.runPlaybook.teamVersion",
                    step=str(step),
                )
            )
        out[step] = {"id": sid, "version": n}
    return dict(sorted(out.items()))


def validate_inputs(inputs: dict, mapped: dict) -> dict:
    model._obj(inputs, "a run_playbook action's inputs", _INPUTS, {"project_id", "flow_id", "team"})
    pid, fid = inputs["project_id"], inputs["flow_id"]
    if not isinstance(pid, str) or not pid or len(pid) > 200:
        raise model.AutomationError(
            said("project_id must be a project id", "errorsAutomations.runPlaybook.projectId")
        )
    if not isinstance(fid, str) or not _ID_RE.match(fid):
        raise model.AutomationError(
            said("flow_id must be a procedure id", "errorsAutomations.runPlaybook.flowId")
        )
    start = inputs.get("start", "approval")
    if start not in sorties.STARTS:
        raise model.AutomationError(
            said(
                f"start must be one of {list(sorties.STARTS)}",
                "errorsAutomations.runPlaybook.startOneOf",
                starts=str(list(sorties.STARTS)),
            )
        )
    out: dict = {"project_id": pid, "flow_id": fid, "team": _team(inputs["team"]), "start": start}
    close = inputs.get("close")
    if close is not None:
        if close not in CLOSES:
            raise model.AutomationError(
                said(
                    f"close must be one of {list(CLOSES)}",
                    "errorsAutomations.runPlaybook.closeOneOf",
                    closes=str(list(CLOSES)),
                )
            )
        if close == "routine":
            out["close"] = close  # the default is stored as absent: older records read the same
    if model._bypass(inputs.get("bypass", False)):
        out["bypass"] = True  # stored only when chosen, as `close`
    item = inputs.get("item")
    if item is None:
        if mapped:
            raise model.AutomationError(
                said(
                    "from_delivery names an item: say which kind (item)",
                    "errorsAutomations.runPlaybook.itemKind",
                )
            )
        for name in ("variable", "per_item", "wake_when"):
            if inputs.get(name) is not None:
                raise model.AutomationError(
                    said(
                        f"{name} goes with an item",
                        "errorsAutomations.runPlaybook.goesWithItem",
                        name=str(name),
                    )
                )
        return out
    if item not in sorties.ITEM_KINDS:
        raise model.AutomationError(
            said(
                f"item must be one of {list(sorties.ITEM_KINDS)}",
                "errorsAutomations.runPlaybook.itemOneOf",
                kinds=str(list(sorties.ITEM_KINDS)),
            )
        )
    if not {"repo", "number"} <= set(mapped) <= _MAPPED:
        raise model.AutomationError(
            said(
                "from_delivery must say where the item's repo and number are (and may name its "
                "revision); nothing else is taken from a delivery",
                "errorsAutomations.runPlaybook.deliverySayWhereItem",
            )
        )
    repo = mapped["repo"]
    if repo["type"] != "choice":
        raise model.AutomationError(
            said(
                "from_delivery repo: a choice of the repository addresses you approve",
                "errorsAutomations.runPlaybook.repoChoice",
            )
        )
    for url in repo["choices"]:
        try:
            sorties.parse_repo(url)
        except sorties.SortieError as e:
            raise model.AutomationError(
                said_around(
                    f"from_delivery repo: {e}", "errorsAutomations.runPlaybook.deliveryRepo", "e", e
                )
            ) from None
    if mapped["number"]["type"] != "number":
        raise model.AutomationError(
            said(
                "from_delivery number: its type must be number",
                "errorsAutomations.runPlaybook.numberType",
            )
        )
    if "revision" in mapped and mapped["revision"]["type"] != "text":
        raise model.AutomationError(
            said(
                "from_delivery revision: its type must be text",
                "errorsAutomations.runPlaybook.revisionType",
            )
        )
    out["item"] = item
    per = inputs.get("per_item", PER_ITEM_DEFAULT)
    out["per_item"] = model._int(per, "per_item", 1, PER_ITEM_MAX)
    variable = inputs.get("variable")
    if variable is not None:
        if not isinstance(variable, str) or not _ID_RE.match(variable):
            raise model.AutomationError(
                said(
                    "variable must be one of the procedure's inputs",
                    "errorsAutomations.runPlaybook.variableInput",
                )
            )
        if item != "pull_request":
            raise model.AutomationError(
                said(
                    "only a pull request picks an input (a branch)",
                    "errorsAutomations.runPlaybook.onlyPullRequest",
                )
            )
        out["variable"] = variable
    wake = inputs.get("wake_when")
    if wake is not None:
        from .. import webhook_events

        try:
            conditions = webhook_events.validate_conditions(wake)
        except webhook_events.EventError as e:
            raise model.AutomationError(
                said_around(f"wake_when: {e}", "errorsAutomations.runPlaybook.wakeWhen", "e", e)
            ) from None
        if not conditions:
            raise model.AutomationError(
                said(
                    "wake_when needs at least one condition (or leave it out)",
                    "errorsAutomations.runPlaybook.wakeNeedsCondition",
                )
            )
        out["wake_when"] = conditions
    return out


def mappable(_inputs: dict) -> None:
    return None  # checked by `validate_inputs`: repo, number and revision, typed


def fill(action: dict, delivered: dict) -> dict:
    return {**action, "inputs": {**action["inputs"], "delivered": dict(sorted(delivered.items()))}}


def _repos(action: dict) -> list[str]:
    """The approved repositories as `origin/owner/name`, sorted."""
    repo = plugins.mapping_of(action).get("repo") or {}
    return sorted("/".join(sorties.parse_repo(u)) for u in repo.get("choices") or [])


def _unavailable(e: Exception) -> model.PinsUnavailable:
    return model.PinsUnavailable(
        said_around(
            f"the playbook run could not be checked ({e})",
            "errorsAutomations.runPlaybook.notChecked",
            "e",
            e,
        )
    )


def pins(action: dict) -> dict:
    """What a run is bound to: the folder, the deployed procedure, and #1951's pins of the plan
    with this team. ``{"missing": why}`` when it can't be one now; `PinsUnavailable` when a store
    could not be read (never a drift)."""
    from .. import missions

    inp = action["inputs"]
    cwd = model.resolve_mission_cwd(inp["project_id"])
    if cwd.get("missing"):
        return {"missing": cwd["missing"]}
    try:
        t = sorties.template(inp["project_id"], inp["flow_id"], inp["team"])
        within = sorties.variables(inp["project_id"], inp["flow_id"]) if "variable" in inp else {}
    except sorties.SortieError as e:
        if e.transient:
            raise _unavailable(e) from None
        return {"missing": str(e)}
    except missions.MissionError as e:
        if e.status >= 500:
            raise _unavailable(e) from None
        return {"missing": str(e)}
    except Exception as e:  # noqa: BLE001 — an unreadable store is a retry, never a drift
        raise model.PinsUnavailable(
            said(
                f"the playbook run could not be checked ({type(e).__name__})",
                "errorsAutomations.runPlaybook.notCheckedType",
                error=str(type(e).__name__),
            )
        ) from None
    out = {
        "cwd": cwd,
        "procedure": t["procedure"],
        "plan": {"digest": t["plan"]["digest"], "lines": t["plan"]["lines"]},
    }
    if "variable" in inp:
        if inp["variable"] not in within:
            return {"missing": f"{inp['variable']} is not an input this procedure lets you pick"}
        out["within"] = within[inp["variable"]]
    return out


def drift(stored: dict, current: dict) -> str | None:
    """Why the pins differ, or None when only the words of the plan's lines do (the digest, the
    folder and the procedure are what a run is bound to)."""
    s = runs_text.said
    if stored.get("cwd") != current.get("cwd"):
        return s(
            "the project's folder changed since you approved this automation",
            "runs.plugin.folderChanged",
        )
    was, now = stored.get("procedure") or {}, current.get("procedure") or {}
    if was != now:
        if was.get("revision") != now.get("revision") or was.get("deployment") != now.get(
            "deployment"
        ):
            return s(
                "the playbook was deployed again since you approved this automation",
                "runs.playbook.redeployed",
            )
        return s(
            "the procedure changed since you approved this automation",
            "runs.playbook.procedureChanged",
        )
    if (stored.get("plan") or {}).get("digest") != (current.get("plan") or {}).get("digest"):
        return s(
            "the plan a run would start changed since you approved this automation (a "
            "specialist, the project's equipment or the procedure's steps)",
            "runs.playbook.planChanged",
        )
    if stored.get("within") != current.get("within"):
        return s(
            "the repositories this procedure was reviewed for changed", "runs.playbook.reposChanged"
        )
    return None


def target(action: dict, pins_: dict) -> dict:
    inp = action["inputs"]
    pin = pins_.get("plugin") or {}
    proc = pin.get("procedure") or {}
    plan = pin.get("plan") or {}
    return {
        "project_id": inp["project_id"],
        "cwd": (pin.get("cwd") or {}).get("real"),
        "playbook": proc.get("playbook_id"),
        "playbook_name": proc.get("playbook"),
        "revision": proc.get("revision"),
        "deployment": proc.get("deployment"),
        "flow_id": inp["flow_id"],
        "procedure": proc.get("title"),
        "procedure_digest": proc.get("digest"),
        "targets": proc.get("targets"),
        "team": inp["team"],
        "plan": plan.get("digest"),
        "plan_lines": plan.get("lines"),
        "start": inp["start"],
        "item": inp.get("item"),
        "variable": inp.get("variable"),
        "repos": _repos(action) if inp.get("item") else None,
        "within": pin.get("within"),
        "per_item": inp.get("per_item"),
        **({"wake_when": inp["wake_when"]} if inp.get("wake_when") else {}),
        **({"close": inp["close"]} if inp.get("close") else {}),
    }


def data(_action: dict) -> dict:
    return {}


#: The consent line for each way a run starts (`inputs.start`).
_START_LINES = {
    "approval": "consent.playbook.startApproval",
    "unattended": "consent.playbook.startUnattended",
}


def _listed(v: object) -> str:
    return view_text.join(v) if isinstance(v, list) else str(v)


def lines(scope: dict) -> list[str]:
    t = scope.get("target") or {}
    team = t.get("team") if isinstance(t.get("team"), dict) else {}
    start = str(t.get("start"))
    picks = view_text.join(
        (
            f"{step}: {(pick or {}).get('id')} v{(pick or {}).get('version')}"
            for step, pick in sorted(team.items())
        ),
        "; ",
    )
    out = [
        view_text.msg(
            "consent.playbook.startsOne", project=str(t.get("project_id")), cwd=str(t.get("cwd"))
        ),
        view_text.msg(
            "consent.playbook.source",
            procedure=str(t.get("procedure")),
            flow=str(t.get("flow_id")),
            playbookName=str(t.get("playbook_name")),
            playbook=str(t.get("playbook")),
            revision=str(t.get("revision")),
            deployment=json.dumps(t.get("deployment")),
        ),
        view_text.msg(
            "consent.playbook.procedure",
            digest=str(t.get("procedure_digest")),
            targets=str(t.get("targets")),
        ),
        view_text.msg("consent.playbook.team", team=picks)
        if picks
        else view_text.msg("consent.playbook.teamNone")
        if isinstance(t.get("team"), dict)
        else view_text.msg("consent.playbook.team", team=str(t.get("team"))),
        view_text.msg(_START_LINES[start])
        if start in _START_LINES
        else view_text.msg("consent.playbook.start", start=start),
        view_text.msg("consent.playbook.plan", plan=str(t.get("plan"))),
    ]
    plan_lines = t.get("plan_lines")
    if isinstance(plan_lines, list):
        out.extend(f"  {line}" for line in plan_lines)
    else:
        out.append(f"  {plan_lines}")
    if t.get("item") is not None or t.get("repos") is not None or t.get("per_item") is not None:
        # The item's kind is a select on its code (`sorties.ITEM_WORDS`), never its English.
        item = str(t.get("item"))
        out.append(
            view_text.msg("consent.playbook.aboutOne", item=item, repos=_listed(t.get("repos")))
        )
        out.append(
            view_text.msg("consent.playbook.atMostOne", item=item, perItem=str(t.get("per_item")))
        )
    if t.get("variable") is not None or t.get("within") is not None:
        out.append(
            view_text.msg(
                "consent.playbook.variable",
                variable=str(t.get("variable")),
                within=_listed(t.get("within")),
            )
        )
    if t.get("wake_when") is not None:
        from .. import webhook_events

        wake = t.get("wake_when")
        try:
            said = view_text.joined((webhook_events.describe_condition(c) for c in wake), "; ")
        except Exception:  # noqa: BLE001 — a scope this build can't word is shown as it is
            said = json.dumps(wake, sort_keys=True)
        out.append(view_text.msg("consent.playbook.wake", conditions=said))
    if t.get("close") is not None:
        out.append(
            view_text.msg("consent.playbook.routineClose")
            if t.get("close") == "routine"
            else view_text.msg("consent.playbook.close", close=str(t.get("close")))
        )
    else:
        out.append(view_text.msg("consent.playbook.closeYours"))
    skips = scope.get("bypass") is True
    out.append(view_text.msg("consent.playbook.skips" if skips else "consent.playbook.asks"))
    return out


def starts_sessions(_scope: dict) -> str:
    return view_text.msg("consent.playbook.bypassOff")


def check_save(config: dict) -> None:
    from .. import automation_runner as runner

    action, trigger, policy = config["action"], config["trigger"], config["policy"]
    inp = action["inputs"]
    if inp.get("item") and trigger["kind"] != "webhook":
        raise model.AutomationError(
            said(
                "a run per item needs a webhook: its delivery names the item",
                "errorsAutomations.runPlaybook.perItemNeedsWebhook",
            )
        )
    if inp["start"] == "unattended":
        if not sorties.unattended_released():
            raise model.AutomationError(sorties.not_released())
        expires = policy["expires_at"]
        if expires is None or expires > time.time() + UNATTENDED_DAYS_MAX * 86400.0:
            raise model.AutomationError(
                said(
                    "an unattended playbook run needs an expiry at most "
                    f"{UNATTENDED_DAYS_MAX} days ahead",
                    "errorsAutomations.runPlaybook.unattendedExpiry",
                    unattendedDaysMax=UNATTENDED_DAYS_MAX,
                )
            )
    try:
        pin = pins(action)
    except model.PinsUnavailable as e:
        raise model.AutomationError(error_text.of(e), status=503) from None
    if pin.get("missing"):
        raise model.AutomationError(pin["missing"])
    if not runner.scope_ok(pin["cwd"].get("real")):
        raise model.AutomationError(
            said(
                "that project's folder is outside your project folders",
                "errorsAutomations.runPlaybook.folderOutside",
            )
        )
    if "variable" in inp:
        reviewed = set(pin["within"])
        if len(reviewed) != 1:
            raise model.AutomationError(
                said(
                    f"{inp['variable']} can only be picked when the procedure was reviewed for "
                    "exactly one repository",
                    "errorsAutomations.runPlaybook.oneRepository",
                    variable=str(inp["variable"]),
                )
            )
        outside = sorted({r.split("/", 3)[-1] for r in _repos(action)} - reviewed)
        if outside:
            raise model.AutomationError(
                said(
                    "the pull request picks a branch of the repository the procedure was reviewed "
                    f"for ({', '.join(sorted(reviewed))}); {', '.join(outside)} is not it",
                    "errorsAutomations.runPlaybook.pullRequestPicksBranch",
                    list=str(", ".join(sorted(reviewed))),
                    list2=str(", ".join(outside)),
                )
            )


# ---- the delivery's admission -------------------------------------------------------------------


def admission(action: dict, delivered: dict) -> dict | None:
    """What a delivery's admission needs to know about its item (`webhook_actions`): ``{item,
    label, per_item, slot}``, or None for an automation without one. `AutomationError` when the
    delivered values name no item."""
    inp = action["inputs"]
    if not inp.get("item"):
        return None
    try:
        item = sorties.item_of(inp["item"], delivered)
    except sorties.SortieError as e:
        raise model.AutomationError(error_text.of(e)) from None
    key = sorties.item_key(item)
    out = {"item": key, "label": sorties.item_label(item), "per_item": inp["per_item"]}
    if "revision" in delivered:
        # One run per item AND revision, whatever else the body carries (a re-sent event with a
        # fresh timestamp claims nothing twice).
        blob = json.dumps([key, delivered["revision"]], separators=(",", ":"))
        out["slot"] = "sortie:" + hashlib.sha256(blob.encode()).hexdigest()
    return out


def wake_only(action: dict, payload: object) -> bool:
    """Whether this delivery is one that only wakes (`wake_when` holds): it never starts a run."""
    from .. import webhook_events

    wake = action["inputs"].get("wake_when")
    return bool(wake) and webhook_events.matches(wake, payload)


# ---- the run ------------------------------------------------------------------------------------


class _Stopped(Exception):
    def __init__(self, outcome: tuple[str, str]) -> None:
        super().__init__(outcome[1])
        self.outcome = outcome


def effect(run: dict, config: dict, pins_: dict) -> tuple[str, str]:
    """BLOCKING, under the effect lock, after the authority read."""
    from .. import automation_runner as runner
    from .. import automations_store as store
    from .. import missions, session_capacity
    from ..routes import missions as mroutes

    rid = run["id"]
    inp = config["action"]["inputs"]
    stored = pins_.get("plugin") or {}
    item = None
    if inp.get("item"):
        delivered = inp.get("delivered")
        if not delivered:
            return "refused", NO_ITEM
        try:
            item = sorties.item_of(inp["item"], delivered)
        except sorties.SortieError as e:
            return "refused", f"{e}; nothing started"
    try:
        project_id, cwd = mroutes._resolve_cwd(inp["project_id"])
    except missions.MissionError as e:
        return "refused", str(e)
    try:
        moved = runner._identity_drift(stored.get("cwd") or {}, cwd)
    except model.PinsUnavailable as e:
        return "skipped", runner.NOT_CHECKED.format(why=e)
    if moved:
        runner._flag(run, moved)
        return "refused", runner._needs_approval(moved)
    if not runner.scope_ok(cwd):
        return "refused", runs_text.said(
            "the project's folder is outside your project folders", "runs.folder.projectOutside"
        )
    # Before the mission exists: a run refused at the session limit leaves nothing behind.
    try:
        session_capacity.check()
    except session_capacity.SessionLimitReached as e:
        return "refused", str(e)
    shown = {"procedure": (stored.get("procedure") or {}).get("title"), "start": inp["start"]}
    if item is not None:
        shown["about"] = sorties.item_label(item)
    store.set_inputs(rid, shown)
    stop = plugins.final(run)
    if stop:
        return stop
    # THE INTENT IS RECORDED BEFORE THE MISSION EXISTS: a stop between the create and the link
    # leaves a run that says a mission may exist, never one that invents or omits it.
    store.add_step(rid, store.MISSION_PENDING_STEP, project_id or "")

    def on_mission(mid: str) -> None:
        store.link(rid, mission_id=mid)
        store.add_step(rid, "mission_created", mid)

    def on_planned(mid: str) -> None:
        # From here on nothing about this run is unknown: its mission exists, is planned and is
        # marked as its sortie. A stop after this line is recovered as a started run.
        store.add_step(rid, store.SORTIE_STEP, mid)

    def last_read() -> None:
        stop = plugins.final(run)
        if stop:
            raise _Stopped(stop)

    try:
        got = sorties.launch(
            automation_id=run["automation_id"],
            run_id=rid,
            name=config["name"],
            project_id=project_id,
            cwd=cwd,
            flow_id=inp["flow_id"],
            team=inp["team"],
            start=inp["start"],
            stored=stored,
            item=item,
            variable=inp.get("variable"),
            expires_at=config["policy"]["expires_at"],
            consented=(run.get("scope") or {}).get("consented_scope"),
            on_mission=on_mission,
            on_planned=on_planned,
            final=last_read,
        )
    except _Stopped as e:
        return e.outcome
    except sorties.SortieError as e:
        if e.transient:
            return "skipped", runner.NOT_CHECKED.format(why=e)
        if e.drift:
            runner._flag(run, str(e))
            return "refused", f"{e} — it needs your approval again"
        return "refused", f"{e}; nothing started"
    except missions.MissionError as e:
        return "refused", f"{e}; nothing started"
    if got["start"] == "unattended":
        why = runs_text.said(
            "the mission was started under this automation's standing consent",
            "runs.playbook.unattended",
        )
    else:
        why = runs_text.said(
            "the mission is planned and waits for your approval on its card",
            "runs.playbook.waits",
        )
    return plugins.delivered(run, "started", why)
