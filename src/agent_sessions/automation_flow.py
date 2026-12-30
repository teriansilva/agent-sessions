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


#: The newest entries of what happened a run shows.
HISTORY = 200


def _nothing(source: str, reason: str | None = None) -> dict:
    return {
        "source": source,
        "steps": [],
        "objectives": [],
        "mission": None,
        "reason": reason,
        "history": [],
        "history_omitted": 0,
    }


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
        return {**_nothing("run"), **_history(run, [])}
    try:
        board = mission_steps.view_sync(mid)
        ran = missions.step_runs(mid)
    except missions.MissionError as e:
        return {**_nothing("run", str(e)), **_history(run, [])}
    return {
        "source": "run",
        "steps": [
            {**{k: s[k] for k in _STEP}, "returned_by": _returned_by(s["id"], board["steps"], ran)}
            for s in board["steps"]
        ],
        **_history(run, ran),
        "objectives": board.get("objectives") or [],
        "mission": {
            "id": mid,
            "title": board.get("title"),
            "state": board.get("mission_state"),
            "revision": board["revision"],
        },
        "reason": None,
    }


def _returned_by(step_id: str, steps: list[dict], ran: list[dict]) -> str | None:
    """The step whose rework sent the work back to `step_id` for its newest run, by the record
    that run carries (`rework_ref`), or None. A later step that runs again because of the same
    rework is reached along the ordinary arrows, so it is not "returned"."""
    mine = [r for r in ran if r["step_id"] == step_id]
    ref = (mine[-1]["rework_ref"] if mine else None) or ""
    by = ref.rpartition("#")[0]
    edge = next((s["rework_edge"] for s in steps if s["id"] == by), None)
    return by if edge and edge["to"] == step_id else None


def _history(run: dict, ran: list[dict]) -> dict:
    """What happened, oldest first, from records only: the run's own steps and each mission step's
    runs. Names and times; never a detail text, which may quote a message or a folder."""
    out = [
        {"at": float(s["at"]), "step": None, "event": s["step"], "episode": None}
        for s in run.get("steps") or []
    ]
    for r in ran:
        entry = {"step": r["step_id"], "episode": r["episode"]}
        if r["state"] != "refused":  # a refused start started nothing
            out.append({"at": float(r["created_at"]), "event": "started", **entry})
        if r["state"] not in ("claimed", "running"):
            at = r["ended_at"] if r["ended_at"] is not None else r["updated_at"]
            out.append({"at": float(at), "event": r["state"], **entry})
    out.sort(key=lambda e: e["at"])  # stable: a tie keeps the order the records were written in
    return {"history": out[-HISTORY:], "history_omitted": max(0, len(out) - HISTORY)}
