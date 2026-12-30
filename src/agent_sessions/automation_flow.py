"""One automation as a flow (#2981 P1a): the steps behind "Run a playbook", for one read.

A flow is not stored anywhere. It is what an automation starts from, what it does, and the steps
of the mission its action runs. This module supplies the steps, from one of two sources:

* ``plan`` — no run was picked: the plan the deployed procedure gives NOW, with the team on the
  automation. Built by the sortie's own planner (`mission_sorties.preview`), so the picture is the
  plan a run would start with. Nothing is approved, stored or started.
* ``run`` — the mission that run started, from the mission board's own read
  (`mission_steps.view_sync`), so the flow and the mission page can't show different states.

Steps that can't be read are an empty list with the reason in the server's words: the rest of
the flow is still true and is still shown. BLOCKING.
"""

from __future__ import annotations

from . import mission_sorties as sorties
from . import mission_steps, missions

#: The newest runs a flow's page offers to look at.
RUNS = 20
#: What a step shows. The board's other fields (budget offers, folders, whether it can start)
#: belong to the mission page, where they can be acted on.
_STEP = (
    "id",
    "title",
    "actor",
    "objective",
    "after",
    "derived",
    "assignment",
    "why_not",
    "held",
    "hold_text",
    "refusal",
    "rework",
    "rework_edge",
    "runs",
)


def _nothing(source: str, reason: str | None = None) -> dict:
    return {"source": source, "steps": [], "objectives": [], "mission": None, "reason": reason}


def _playbook_inputs(config: dict | None) -> dict | None:
    action = (config or {}).get("action") or {}
    if action.get("kind") == "plugin" and action.get("plugin") == "run_playbook":
        return action["inputs"]
    return None


def _edge(rework: dict | None) -> dict | None:
    return None if rework is None else {k: rework[k] for k in ("to", "when", "max_rounds")}


def planned(config: dict | None) -> dict:
    """The steps a run would start with now. Empty for an automation that runs no playbook."""
    inputs = _playbook_inputs(config)
    if inputs is None:
        return _nothing("plan")
    try:
        doc, reason = sorties.preview(inputs["project_id"], inputs["flow_id"], inputs["team"])
    except (sorties.SortieError, missions.MissionError) as e:
        return _nothing("plan", str(e))
    steps = [
        {
            "id": s["id"],
            "title": s["title"],
            "actor": s["actor"],
            "objective": s["objective"],
            "after": list(s["after"]),
            "derived": "planned",
            "assignment": s["envelope"]["assignment"],
            "why_not": None,
            "held": False,
            "hold_text": None,
            "refusal": None,
            "rework": None,
            "rework_edge": _edge(s.get("rework")),
            "runs": [],
        }
        for s in doc["steps"]
    ]
    objectives = [
        {"id": o["id"], "title": o["procedure"]["title"], "after": list(o.get("after") or [])}
        for o in doc["objectives"]
    ]
    return {**_nothing("plan", reason), "steps": steps, "objectives": objectives}


def of_run(run: dict) -> dict:
    """The steps of the mission `run` started. Empty for a run that started none."""
    mid = run.get("mission_id")
    if not mid:
        return _nothing("run")
    try:
        board = mission_steps.view_sync(mid)
    except missions.MissionError as e:
        return _nothing("run", str(e))
    return {
        "source": "run",
        "steps": [{k: s[k] for k in _STEP} for s in board["steps"]],
        "objectives": board.get("objectives") or [],
        "mission": {
            "id": mid,
            "title": board.get("title"),
            "state": board.get("mission_state"),
            "revision": board["revision"],
        },
        "reason": None,
    }
