"""A deployed playbook for the sortie tests (#2221 P3), through the REAL lifecycle.

One format-5 playbook with a reviewable procedure whose every agent step binds a role (so #1951
can enumerate it), a branch a pull request may pick, and one procedure no approval can cover.
"""

from __future__ import annotations

import shutil

from agent_sessions import mission_team, missions, projects
from agent_sessions.playbooks import apply, lifecycle, review, store
from mission_team_fixture import context as team_context
from mission_team_fixture import spec as team_spec
from test_playbook_review import KEY

PB = "review-demo"
REPO = "org/app"
ORIGIN = "https://forge.example"
REPO_URL = f"{ORIGIN}/{REPO}"

MANIFEST = """format = 5
[identity]
id = "review-demo"
name = "Review playbook"
publisher = "Example"
version = "1.0.0"
domain = "development"
summary = "Procedures for the sortie tests."
[[variables]]
name = "repo"
required = true
[[variables]]
name = "work_branch"
required = true
[[materials]]
path = "RULES.md"
disposition = "managed"
template = true
"""

REVIEW = """format = 5
title = "Review a pull request"
[[steps]]
id = "review"
title = "Review"
actor = { kind = "agent" }
role = { skills = ["code-review"], min_grade = "strong" }
[[steps.checklist]]
key = "pr_open"
title = "The pull request is open"
probe = "forge_pr"
probe_args = { repo = "{{repo}}", branch = "{{work_branch}}" }
[[steps.checklist]]
key = "review_written"
title = "The review is written"
probe = "supervisor_judged"
[[steps]]
id = "fix"
title = "Fix what the review found"
actor = { kind = "agent" }
role = { skills = ["forgejo-pr-flow"], min_grade = "strong" }
after = ["review"]
distinct_from = [{ step = "review", constraint = "specialist" }]
[[steps.checklist]]
key = "fixed"
title = "The findings are fixed"
probe = "supervisor_judged"
[[steps]]
id = "merge"
title = "Merge"
actor = { kind = "operator" }
after = ["fix"]
[[steps.checklist]]
key = "merge_ok"
title = "Operator confirms the merge"
probe = "none"
"""

#: An agent step that binds no role: no approval can enumerate it, so no sortie can run it.
NOTES = """format = 5
title = "Write it down"
[[steps]]
id = "write"
title = "Write"
actor = { kind = "agent" }
[[steps.checklist]]
key = "written"
title = "A finding is written down"
probe = "supervisor_judged"
required = false
"""

BINDINGS = [
    {"name": "repo", "kind": "text", "value": REPO},
    {"name": "work_branch", "kind": "text", "value": "feature/x"},
]
LIBRARY = {"code-review": "r1", "forgejo-pr-flow": "r1"}
TEAM = {"o1.fix": {"id": "fixer", "version": 1}, "o1.review": {"id": "reviewer", "version": 1}}


def files() -> dict:
    return {
        "playbook.toml": MANIFEST,
        "template/RULES.md": "Work on {{repo}}.\n",
        "flows/review.toml": REVIEW,
        "flows/notes.toml": NOTES,
    }


def write_bundle(contents: dict) -> str:
    tree = store.tree_from_files(contents)
    root = store.local_root() / PB
    shutil.rmtree(root, ignore_errors=True)
    for relative, data in tree.files.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return tree.digest()


def deploy(folder, tmp_path, monkeypatch, contents: dict | None = None, *, op: str = "10000"):
    """Review, bind and apply the bundle to a new project; a fresh missions store. Returns the
    project entity."""
    revision = write_bundle(contents or files())
    monkeypatch.setenv("AGENT_SESSIONS_MISSIONS_DB", str(tmp_path / "missions.db"))
    missions.reset_schema_cache_for_test()
    entity = projects.create("Demo", folders=[str(folder)], default_folder=str(folder))
    inputs = {
        "destination": str(folder),
        "revision": revision,
        "bindings": BINDINGS,
        "project_id": entity.id,
    }
    plan = review.build(PB, inputs, key=KEY)
    receipt = review.confirm(plan, plan.public["digest"], [], key=KEY)["receipt"]
    bound = lifecycle.bind(entity.id, PB, inputs, receipt, f"bind-op-{op}", key=KEY)
    apply.apply(entity.id, f"apply-op-{op}", bound["receipt"], key=KEY)
    return entity


def pool(**over) -> list[dict]:
    specs = {
        "reviewer": team_spec("reviewer", "sonnet", ["code-review"]),
        "fixer": team_spec("fixer", "sonnet", ["forgejo-pr-flow"]),
    }
    specs.update(over)
    return [s for s in specs.values() if s is not None]


def team_state(monkeypatch, **over) -> dict:
    """The team's context as a pool of two specialists on one ready client; `state["ctx"]` can be
    replaced to move the world."""
    state = {"ctx": team_context(specs=pool(**over), library=LIBRARY)}
    monkeypatch.setattr(mission_team, "load_context", lambda doc: state["ctx"])
    return state
