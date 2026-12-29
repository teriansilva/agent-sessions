"""Which events reach the scoped checks (#2072).

A selector is only as good as the events that run it: a full-suite rule for a path the workflow's
own `paths:` filter never admits is dead, and a "full backstop on main" that a path filter skips is
no backstop. So the triggers are pinned here, against the scopers' own full-run rules.
"""

from __future__ import annotations

import importlib.util
import re
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[1]
WF = REPO / ".forgejo" / "workflows"
sys.path.insert(0, str(REPO / ".forgejo" / "scripts"))
_spec = importlib.util.spec_from_file_location("e2e_scope", REPO / ".forgejo/scripts/e2e_scope.py")
e2e_scope = importlib.util.module_from_spec(_spec)
assert _spec.loader
_spec.loader.exec_module(e2e_scope)


def _on(name: str) -> dict:
    doc = yaml.safe_load((WF / name).read_text())
    return doc.get("on", doc.get(True))  # YAML 1.1 reads a bare `on` as True


def _admits(globs: list[str], path: str) -> bool:
    for g in globs:
        rx = re.escape(g).replace(r"\*\*", ".*").replace(r"\*", "[^/]*")
        if re.fullmatch(rx, path):
            return True
    return False


@pytest.mark.parametrize("name", ["pr-validate.yml", "web-ci.yml"])
def test_every_push_to_main_runs_unfiltered(name):
    push = _on(name)["push"]
    assert push["branches"] == ["main"]
    assert "paths" not in push and "paths-ignore" not in push


@pytest.mark.parametrize("name", ["pr-validate.yml", "web-ci.yml"])
def test_a_full_run_can_be_dispatched(name):
    # The supported way to force a full run on an already-open PR: dispatch on its branch.
    assert "workflow_dispatch" in _on(name)


def test_pr_validate_admits_every_pr():
    assert "paths" not in _on("pr-validate.yml")["pull_request"]


@pytest.mark.parametrize(
    "path",
    [
        ".forgejo/workflows/web-ci.yml",
        ".forgejo/scripts/e2e_scope.py",
        ".forgejo/scripts/pr_scope.py",
        ".forgejo/scripts/recheck.py",
        ".forgejo/scripts/sibling_watch.py",
        "scripts/e2e_slot_run",
        "scripts/e2e_port.sh",
        "web/src/app/App.tsx",
    ],
)
def test_web_ci_admits_the_paths_its_scoper_runs_everything_for(path):
    globs = _on("web-ci.yml")["pull_request"]["paths"]
    assert _admits(globs, path), path
    assert e2e_scope.decide([path], REPO / "web")[0] == "full"


def test_hermes_is_never_triggered_by_a_push_or_dispatch():
    doc = yaml.safe_load((WF / "pr-validate.yml").read_text())
    steps = doc["jobs"]["python"]["steps"]
    hermes = [s for s in steps if "Hermes" in s.get("name", "") or "pr-visual" in s.get("name", "")]
    assert len(hermes) == 3
    for s in hermes:
        assert "github.event_name == 'pull_request'" in str(s.get("if", "")), s["name"]


def _tracked(prefix: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", prefix], cwd=REPO, capture_output=True, text=True, check=True
    ).stdout
    return [line for line in out.splitlines() if line]


def test_every_file_the_e2e_job_runs_starts_web_ci_and_its_full_suite():
    """Not examples: every script web-ci.yml names, what those import, and every rule of the
    scoper's own full-run list that lives outside web/."""
    globs = _on("web-ci.yml")["pull_request"]["paths"]
    scripts = {p for p in _tracked(".forgejo/scripts/") if p.endswith((".py", ".sh"))}
    by_stem = {Path(p).stem: p for p in scripts}
    text = (WF / "web-ci.yml").read_text()
    ran = {p for p in scripts if p in text}
    todo = list(ran)
    while todo:  # a script's own imports from the same folder
        for m in re.findall(r"^(?:from|import) (\w+)", (REPO / todo.pop()).read_text(), re.M):
            if m in by_stem and by_stem[m] not in ran:
                ran.add(by_stem[m])
                todo.append(by_stem[m])
    assert {".forgejo/scripts/recheck.py", ".forgejo/scripts/pr_scope.py"} <= ran
    paths = [".forgejo/workflows/web-ci.yml", *sorted(ran)]
    paths += [p for p in _tracked("scripts/") if p.startswith("scripts/e2e_")]
    for p in paths:
        assert _admits(globs, p), f"web-ci never starts for {p}"
        assert e2e_scope.decide([p], REPO / "web")[0] == "full", p
    outside = [
        r for r in (*e2e_scope.FULL_FILES, *e2e_scope.FULL_PREFIXES) if not r.startswith("web/")
    ]
    for rule in outside:
        probe = rule if rule in e2e_scope.FULL_FILES else rule + "probe"
        assert _admits(globs, probe), f"the full-run rule {rule!r} is unreachable"


def test_the_shards_match_the_scoper_and_the_backstop_is_scheduled():
    doc = yaml.safe_load((WF / "web-ci.yml").read_text())
    assert _on("web-ci.yml")["schedule"] == [{"cron": "11 */4 * * *"}]
    e2e = doc["jobs"]["e2e"]
    assert e2e["strategy"]["matrix"]["shard"] == list(range(1, e2e_scope.SHARDS + 1))
    assert f'--shard="${{SHARD}}/{e2e_scope.SHARDS}"' in e2e["steps"][-1]["run"]


def test_app_mode_installs_python_from_the_host_cache():
    steps = yaml.safe_load((WF / "appmode-e2e.yml").read_text())["jobs"]["appmode"]["steps"]
    (sync,) = [s for s in steps if "uv sync" in s.get("run", "")]
    assert 'UV_CACHE_DIR="$HOME/.cache/uv" uv sync' in sync["run"]
    # Two shards on a host with a cold cache: one downloads, the other waits for it.
    assert int(sync["env"]["UV_LOCK_TIMEOUT"]) >= 1800


def test_a_scheduled_run_never_cancels_the_push_run_of_the_same_commit():
    group = yaml.safe_load((WF / "web-ci.yml").read_text())["concurrency"]["group"]
    assert "github.event_name" in group
