"""A domain exception's words in the reader's language (#2614 L2, step F): `error_text`,
`api_errors.from_exception` / `from_said`, the sessions, system and library routes that use them
(templates, variables, specialists, mission plans, prompts), and the
ratchet on the exception text those route modules still pass on as English.

The identity test walks every ``said(...)`` / ``said_with(...)`` site of the converted modules:
the English a site passes is the literal (or f-string) it raised before, kept in place, and the
message must render to exactly it, value for value."""

from __future__ import annotations

import ast
import builtins
import importlib
import itertools
import json
import os
import re
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent_sessions import (
    api_errors,
    asgi_call,
    automations,
    error_text,
    i18n,
    mcp_check,
    mcp_oauth,
    mcp_registry,
    mcp_updates,
    missions,
    projects,
    runs_text,
    runtime_freeze,
    shares,
    view_text,
)
from agent_sessions import template_vars as vstore
from agent_sessions.error_text import said
from agent_sessions.main import create_app
from agent_sessions.notify_text import Msg
from agent_sessions.plugins import kinds

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / "src" / "agent_sessions"
LOCALES = REPO / "web" / "src" / "locales"
NAMESPACES = (
    "errorsSessions",
    "errorsSystem",
    "errorsLibrary",
    "errorsMcp",
    "errorsAgents",
    "errorsAutomations",
    "errorsWorkflows",
    "errorsFiles",
    "errorsGitOutcome",
    "errorsFederation",
    "errorsShares",
    "errorsMissions",
    "errorsMissionsTeam",
    "errorsPlaybooks",
    "errorsPlaybookDeploy",
    "errorsPlaybookFormat",
    "errorsGallery",
    "errorsApiSessions",
    "errorsChat",
    "errorsMemory",
    "errorsConnectors",
    "errorsVoice",
    "errorsAiReview",
    "errorsHqSettings",
    "errorsHq",
    "errorsHqCards",
    "errorsConnectorAdapters",
)
BASELINE = Path(__file__).with_name("error_text_sites.baseline.json")

#: Every module whose exceptions reach a `detail` in routes/sessions.py or routes/system.py.
CONVERTED = (
    "projects",
    "project_dirs",
    "fsbrowse",
    "lineage",
    "archive",
    "freeze_lock",
    "metadata",
    "shares",
    "runtime_freeze",
    "runtime_cleanup",
    "missions",
    "prefs",
    "ai_providers",
    "resource_limits",
    "specialist_capacity",
    "model_grades",
    "authfence",
    "session_input",
    "routes.sessions",
    # The library (#2614 L2 F): templates, variables, secrets, specialists, mission plans.
    "templates",
    "template_vars",
    "template_secrets",
    "template_suggest",
    "template_send",
    "variables",
    "vault_files",
    "variable_types",
    "variable_document",
    "specialists",
    "specialists_store",
    "specialist_scope",
    "mission_plan_library",
    "prompts",
    "routes.templates",
    # MCP servers (#2614 L2 F): registry, sign-in, link reviews, installs, jobs, updates.
    "mcp_registry",
    "mcp_oauth",
    "mcp_gitsource",
    "mcp_install",
    "mcp_gotool",
    "mcp_jobs",
    "mcp_updates",
    "routes.mcp",
    # Agents and plugins (#2614 L2 F): accounts, providers, the catalog, installs, models.
    "agent_accounts",
    "agent_account_store",
    "agent_account_adopt",
    "agent_provider_config",
    "agent_providers",
    "agent_catalog",
    "agent_autoupdate",
    "chat_config",
    "model_choice",
    "plugins.signin_callback",
    "plugins.signin",
    "plugins.manager",
    "plugins.jobs",
    "plugins.storage",
    "plugins.feed",
    "plugins.feed_client",
    "plugins.npm_closure",
    "plugins.artifacts",
    "plugins.budget",
    "plugins.provenance",
    "routes.plugins",
    # Automations and workflows (#2614 L2 F): config, store, runs, webhooks, actions, workflows.
    "automations",
    "automations_store",
    "automation_runner",
    "webhooks",
    "webhook_inbox",
    "mission_sorties",
    "maintenance_schedule",
    "actions.call_webhook",
    "actions.close_session",
    "actions.destination_secrets",
    "actions.executors",
    "actions.plugins",
    "actions.publish_artifact",
    "actions.run_command",
    "actions.run_local",
    "actions.run_playbook",
    "actions.run_script",
    "actions.send_message",
    "actions.write_memory",
    "workflows.install",
    "workflows.manifest",
    "workflows.store",
    "routes.automations",
    "routes.workflows",
    "routes.webhooks",
    "routes.actions",
    # Files and git (#2614 L2 F): the file panel, the editor, uploads, the shelf, the git panel.
    "files",
    "fileedit",
    "filewrite",
    "mission_shelf",
    "mission_shelf_git",
    "gitpanel",
    "gitwrite",
    "routes.fileupload",
    "routes.files",
    "routes.mission_shelf",
    # Federation, rooms and shares (#2614 L2 F): pairing, grants, the library, rooms, links,
    # share bundles, artifacts and repositories.
    "federation.service",
    "federation.identity",
    "federation.grants",
    "federation.repos",
    "federation.rooms_fed",
    "federation.inputs",
    "federation.together",
    "federation.continue_here",
    "federation.library",
    "federation.library_edit",
    "federation.library_sync",
    "federation.secret_delivery",
    "federation.store",
    "rooms",
    "reply_share",
    "artifact_store",
    "artifact_relay",
    "sharebundle.format",
    "sharebundle.service",
    "sharebundle.state",
    "sharebundle.template_kinds",
    "sharebundle.memory_kinds",
    "sharebundle.kinds",
    "sharebundle.plan_kinds",
    "routes.federation",
    "routes.federation_library",
    "routes.federation_rooms",
    "routes.federation_secrets",
    "routes.rooms",
    "routes.artifacts",
    "routes.repos",
    "routes.share_bundles",
    # Missions (#2614 L2 F): the plan, procedures, steps, the team, approvals and the debrief.
    "mission_plan_document",
    "mission_procedures",
    "mission_steps",
    "mission_team",
    "mission_approval",
    "mission_debrief",
    "grants",
    "routes.missions",
    "routes.mission_steps",
    "routes.pulse",
    # Playbooks and the gallery (#2614 L2 F): the store, deployment, git and the bundle format.
    "gallery.files",
    "gallery.gallery_client",
    "gallery.library",
    "gallery.origins",
    "gallery.repo_origin",
    "gallery.skills",
    "gallery.storage",
    "gallery.trust",
    "playbooks.apply",
    "playbooks.authoring",
    "playbooks.binding",
    "playbooks.binding_inverse",
    "playbooks.clone_ops",
    "playbooks.deployment_state",
    "playbooks.deployments",
    "playbooks.destination",
    "playbooks.errors",
    "playbooks.fleet",
    "playbooks.flow_document",
    "playbooks.instructions",
    "playbooks.lifecycle",
    "playbooks.loader",
    "playbooks.material_write",
    "playbooks.materials",
    "playbooks.mutation_plan",
    "playbooks.publication",
    "playbooks.remove",
    "playbooks.replay_plan",
    "playbooks.repo_bundle",
    "playbooks.repo_git",
    "playbooks.review",
    "playbooks.secret_files",
    "playbooks.step_prompts",
    "playbooks.store",
    "playbooks.targets",
    "playbooks.tomlw",
    "playbooks.tree",
    "playbooks.validate",
    "playbooks.verify",
    "routes.gallery",
    "routes.playbooks",
    "native_runtime",
    "structured_runtime",
    "native_ownership",
    "native_state",
    "session_driver",
    "chat_runtime",
    "chat_edits",
    "session_clusters",
    "profile_avatar",
    "memory",
    "memory_service",
    "memory_settings",
    "routes.structured",
    "routes.clusters",
    "connectors.store",
    "connectors.secrets",
    "connectors.service",
    "connectors.candidates",
    "connector_http",
    "notify_routes",
    "routes.connectors",
    "hq_calls_settings",
    "speech_endpoints",
    "routes.voice",
    "review",
    "hq_authority",
    "hq_initiative",
    "hq_proactive",
    "hq_safeguards",
    "routes.hq_initiative",
    "routes.hq_safeguards",
    "routes.memory",
    # HQ's own refusals and the connector adapters' (#2614 L2 F).
    "ask_store",
    "ask_orchestrator",
    "hq_routing",
    "ask_attachments",
    "ask_mission",
    "routes.ask",
    "ask_proposals",
    "ask_messages",
    "hq_shell",
    "ask_undo",
    "ask_operations",
    "ask_secrets",
    "hq_followups",
    "hq_learning",
    "hq_contacts",
    "routes.hq_contacts",
    "connectors.adapters.caldav",
    "connectors.adapters.forgejo",
    "connectors.adapters.github",
    "connectors.adapters.matrix",
    "connectors.adapters.nextcloud",
    "connectors.adapters.telegram",
    "connector_imap",
    "connector_smtp",
)


def _catalog(lang: str) -> dict[str, str]:
    return {
        f"{ns}.{k}": v
        for ns in NAMESPACES
        for k, v in json.loads((LOCALES / lang / f"{ns}.json").read_text("utf-8")).items()
    }


EN, DE = _catalog("en"), _catalog("de")


@pytest.fixture
def strict(monkeypatch):
    monkeypatch.setattr(runs_text, "STRICT", True)


# ---- the identity: every converted site renders the English it raised before -------------


class _V:
    """A stand-in for an object a site reads one attribute or key of (``exc.detail``,
    ``row.label``, ``owner['mission_id']``): every read gives ``v``."""

    def __init__(self, v):
        self.v = v

    def __getattr__(self, k):
        return self.v

    def __getitem__(self, k):
        return self.v

    def get(self, k, d=None):
        return self.v

    def __str__(self):
        return str(self.v)


_TEXT = ["", "x", "a'b", "{n}", "it's {x}", "ünï 🎉", "/home/u/p"]
_OURS = [
    view_text.msg("errorsSessions.projects.unknown"),
    view_text.msg("errorsSessions.folders.notCreated", error="[Errno 13] denied"),
]
_STATES = sorted(missions.RESERVED_ARCHIVE_STATES)
_POOLS = {
    "what": ["archive", "unarchive", "session", "room", "other"],
    "scope": ["session", "mission", "other"],
    "timeout": [0.5, 3, 10.0],
    "over": [["answer"], ["a", "b"]],
    "unknown": [{"a"}, {"b", "a"}],
    "owner": [_V(s) for s in _STATES],
    "row": [_V("Anthropic"), _V("a'b")],
    "result": [_V("leaked"), _V("")],
    "listing": [_V("timeout")],
    "containment": ["leaked", "", None],
    "exc": [_V("boom"), _V("a'b")],
    "e": [OSError(13, "Permission denied"), ValueError("x")],
    "low": [1, 256],
    "high": [64, 16384],
    "lo": [1, 5],
    "hi": [60],
    "k": ["interval_minutes"],
    "model": ["gpt", 3],
    "effort": ["high", 2],
    "limit": [1, 32],
    "new_base": ["https://x.example/v1", "", "not a url"],
    "new_origin": ["https://x:443", None],
    "base_url": ["https://y.example "],
    "cfg": [{"provider": "custom", "base_url": "https://h.example/v1"}],
    "why": [*_OURS, "plain words"],
    # The library's (#2614 L2 F).
    "fields": [_V("api_key"), _V("a'b")],
    "rec": [_V("text"), _V("secret")],
    "b": [_V("api_key")],
    "f": [_V("Token"), _V("")],
}
_ROUTE_POOLS = {
    "e": [runtime_freeze.FreezeFailed(p) for p in [*_OURS, "plain"]]
    + [shares.SharesUnavailable(p) for p in [*_OURS, "plain"]]
}
_LIBRARY_OURS = [
    view_text.msg("errorsLibrary.variables.needsReEntry"),
    view_text.msg(
        "errorsLibrary.secrets.templateSecretsKeyUnreadable", strerror="Permission denied"
    ),
]


#: The names a module's sites read that mean something else there.
def _row(**kv: object) -> dict:
    """A store row a site indexes: the keys it names, ``"x"`` for any other."""
    return {
        **dict.fromkeys(("id", "state", "mission_id", "project_id", "holder", "reason"), "x"),
        **kv,
    }


_STEP = [_row(id="o1.build"), _row(id="o1.it's")]
#: The missions' rows (#2614 L2 F): what a refusal quotes from a mission, step, pin or plan.
_MISSION_POOLS = {
    "st": [_row(state="running")],
    "m": [_row(state="planned", project_id="p1")],
    "state_row": [_row(state="done")],
    "held": [_row(holder="archive")],
    "busy": [
        _row(archive_state=k, mission_id="m1")
        for k in (
            "pending",
            "in_progress",
            "done",
            "already_archived",
            "restoring",
            "restore_failed",
        )
    ],
    "cur": [None, _row(state="draft")],
    "unresolved": [_row(turn_id="t1")],
    "restart": [_row(reason="its session is gone")],
    "o": [_row(id="o1")],
    "s": _STEP,
    "a": [_row(specialist=_row(id="sp1", version=2))],
    "dep": [_row(reason="the deployment changed")],
    "apin": [_row(id="sp1")],
    "want": [_row(id="o1.build")],
    "pin": [_row(id="sp1", version=3)],
    "step": _STEP,
    "run": [_row(state="succeeded")],
    "assignment": [_row(specialist=_row(id="sp1"))],
    "latest": [_row(revision=4)],
    "op": [_row(expected_revision=3)],
    "body": [_row(revision=3)],
    "extra": [["bogus"]],
    "bound": [1, 2],
}


class _Found(dict):
    """A stand-in for what a site reads as a regex match AND as a row (``m.group(0)``,
    ``m['target']``)."""

    def group(self, i: int) -> str:
        return "{{secret_path:api}}"


#: The playbooks' and the gallery's (#2614 L2 F): what a refusal quotes from a bundle, a change
#: or a record (plain values), and the sentences of ours a frame nests.
_PLAYBOOK_POOLS = {
    "change": [_V("notes/a.md"), _V("a'b")],
    "var": [_row(name="api_key")],
    "pb": [{"identity": {"id": "demo"}}],
    "e": [_V("notes/a.md"), _V("a'b")],
    "err": [
        ValueError("x"),
        ValueError(view_text.msg("errorsPlaybookFormat.tomlw.documentCannotBeWritten")),
    ],
    "facts": [_row(repository="owner/repo")],
    "report": [_row(id="demo", library_version="1.0.0", version="1.1.0")],
    "record": [_row(secret_root="/srv/secrets")],
    "clash": [["notes"]],
    "missing": [["a.txt"], ["a", "b"]],
    "unknown": [["extra"], ["a", "b"]],
    "owner": [dict.fromkeys(("notes/a.md", "a'b"), s) for s in ("bundled", "local", "mirror")],
    "m": [_Found(target="a.md"), _Found(target="a'b")],
    "ritual": [_row(name="daily", runbook="weekly")],
    "v": [_row(type="text")],
    "step": [_row(id="build")],
    "slot": ["head_sha"],
    "rw": [_row(to="review", when="tests")],
    "when": [_row(probe="file_exists")],
    "d": [_row(step="review")],
    "item": [_row(probe="file_exists", key="tests")],
    "s": [_row(id="build")],
    "pid": ["p1"],
    "top": ["/srv/secrets"],
    "what": [
        view_text.msg("errorsPlaybooks.request.save"),
        view_text.msg("errorsPlaybooks.request.clone"),
        "plain",
        "commit",
        "tree",
        "a submodule",
        "a symbolic link",
        "mirrored skill",
        "shared skill",
    ],
    "held": [view_text.msg("errorsFiles.git.indexBusy"), "plain"],
    "blocked": [view_text.msg("errorsFiles.git.inProgress", op="merge"), "plain"],
    "field": ["playbook.toml: steps[0].title", "a'b"],
    "reason": [view_text.msg("errorsPlaybookFormat.tree.fifo"), "plain words"],
}


_MODULE_POOLS = {
    "routes.sessions": _ROUTE_POOLS,
    **{
        m: _PLAYBOOK_POOLS
        for m in (
            "playbooks.apply",
            "playbooks.binding",
            "playbooks.errors",
            "playbooks.loader",
            "playbooks.publication",
            "playbooks.repo_git",
            "playbooks.store",
            "playbooks.validate",
            "routes.playbooks",
        )
    },
    "playbooks.secret_files": {**_PLAYBOOK_POOLS, "name": ["api_key"]},
    "gallery.skills": {"what": ["mirrored skill", "shared skill"]},
    "playbooks.repo_bundle": {**_PLAYBOOK_POOLS, "e": [*_PLAYBOOK_POOLS["e"], _V(b"commit")]},
    **{
        m: _MISSION_POOLS
        for m in (
            "missions",
            "mission_plan_document",
            "mission_steps",
            "mission_team",
            "mission_approval",
            "routes.missions",
            "routes.mission_steps",
        )
    },
    # #2614 L2 F (API sessions, chat, memory): a local import is the module itself; a worker's
    # lifecycle file is read by key; a drive refusal nests one of ours.
    "native_runtime": {
        "session_skills": [importlib.import_module("agent_sessions.session_skills")],
        "life": [_V("exited"), _V("")],
    },
    "memory": {"brand": [importlib.import_module("agent_sessions.brand")]},
    "routes.structured": {"detail": _OURS},
    "specialists": {"e": [_V(p) for p in [*_LIBRARY_OURS, "plain"]]},
    "routes.templates": {
        "e": [ValueError(p) for p in [*_LIBRARY_OURS, "plain", "a'b {x}"]]
        + [vstore.VariableInUse("api_key", [{"id": "t"}], ["p1"])],
        "t": [1, 2],
        "p": [1, 3],
    },
    "prompts": {"p": [_V(4000)]},
    "mission_plan_library": {"i": [0, 3], "unused": [["p2"], ["p3", "p4"]]},
    # MCP servers' (#2614 L2 F).
    "mcp_registry": {
        "what": [*mcp_registry._FIELDS, "the value of API_KEY"],
        "s": [{"variable": "api_key"}],
        "other": [{"name": "github"}],
        "foreign": [["api_key"], ["a", "b"]],
        "r": [_V(["API_KEY"]), _V(["A", "B"])],
    },
    "mcp_oauth": {"what": list(mcp_oauth._WHATS)},
    "mcp_gitsource": {
        "one": [{"manifest": "package.json", "package": "", "version": ""}],
        "link_id": [("github.com", "o", "r")],
        "named": [[("gitlab.com", "x", "y")]],
        "reply": [_V(404), _V(503)],
    },
    "mcp_install": {
        "what": [view_text.msg("errorsMcp.step.resolveNpm"), "reading go.mod"],
        "refused": [["proxy.example"]],
        "key": [("example.com/m", "v1.0.0")],
        "timeout": [300, 600],
    },
    "mcp_gotool": {"reply": [_V(404)]},
    "mcp_jobs": {"op": [_V("resolve"), _V("review"), _V("install")]},
    "mcp_updates": {"kind": ["npm", "pypi", "go"], "reply": [_V(404)]},
    # Agents and plugins' (#2614 L2 F).
    "agent_accounts": {
        "path": [Path("/h/.claude"), Path("/h/a'b")],
        "top": [Path("/h/accounts")],
        "exc": [OSError(13, "Permission denied")],
        "what": ["agent id", "account id"],
        "thing": ["the shared directory", "the shared link"],
    },
    "agent_account_adopt": {
        "path": [Path("/h/.claude.json")],
        "exc": [OSError(13, "Permission denied")],
        "n": [1, 2],
        "back": [[".credentials.json"]],
    },
    "agent_account_store": {
        "refusal": list(kinds.ACCOUNT_SWITCH_REFUSAL.values()),
        "acc": [{"label": "Work"}, {"label": "a'b"}],
        "found": [[view_text.msg("errorsAgents.accounts.homeMissing")], ["plain words"]],
    },
    "agent_provider_config": {"where": [_V("api.example.com")]},
    "agent_providers": {"what": ["provider", "credential", "model"], "status": [500, 503]},
    "model_choice": {"prov": [_V("claude")], "requested": ["gpt-5", 3]},
    "specialists_store": {
        "spec": [{"current": {"title": "Reviewer"}}],
        "mine": [1, 2],
        "capacity": [1, 2],
        "total": [4],
        "others": [3],
        "keep": [1],
        "max_instances": [4],
    },
    "plugins.feed": {"manifest": [_V("api")]},
    "plugins.artifacts": {"response": [_V(404)]},
    "plugins.provenance": {"m": [_V(_V("CLAUDE_BIN"))]},
    # Automations and workflows' (#2614 L2 F).
    "automations": {"kind": list(automations.RESERVED_TRIGGERS)},
    "automations_store": {"what": ["automation", "run", "item", "webhook"]},
    "automation_runner": {"pin": [{"engine": "codex"}, {"engine": None}]},
    "actions.run_local": {
        "what": ["the program", "the interpreter", "args[1]"],
        "real": ["/usr/bin/x", "/h/a'b"],
        "name": ["API_KEY", "TOKEN_2"],
    },
    "actions.run_playbook": {"inp": [{"variable": "branch"}]},
    "actions.send_message": {"inst": [{"manifest_id": "telegram"}, {"manifest_id": "a'b"}]},
    "workflows.install": {
        "part": ["schedule", "instructions", "automation"],
        "wf": [{"title": "Daily digest"}, {"title": "a'b {x}"}],
        "labels": [_V("Topic")],
        "name": ["topic"],
        "value": ["x" * 9000],
        "e": [OSError(13, "Permission denied"), ValueError("x"), _V("the agent is unknown")],
    },
    "workflows.manifest": {
        "bad": [["command"]],
        "unknown": [["extra"], ["a'b", "z"]],
        "missing": [["title"]],
        "unused": [["topic"]],
        "q": [_V("Topic")],
        "entry": [_V("digest.toml")],
    },
    "routes.webhooks": {"e": [_V("timeout"), _V("http_502")]},
    # Files and git's (#2614 L2 F).
    "filewrite": {
        "total": [3 * 2**20, 10],
        "size": [3 * 2**20],
        "st": [_V(5 * 2**20)],
        "self": [_V("/home/u/p/a.txt")],
    },
    "gitwrite": {
        "what": ["branch", "remote", "start point"],
        "ambiguous": [["a.txt"], ["it's {x}"]],
        "missing": [["a.txt"], ["it's {x}"]],
        "extra": [[], ["b.txt"]],
        "absent": [["a.txt"]],
        "hit": [["a.txt"]],
        "conflicted": [["a.txt"]],
        "immediate": [b"refs/heads/main"],
        "resolved": [b"refs/heads/topic"],
        "spot": ["password", "userinfo", "query", "fragment"],
        "verb": ["stage", "discard", "commit"],
        "subject": ["the set of uncommitted changes", "the staged set"],
        "op": ["merge", "cherryPick", "revert"],
        "m": [re.match(r"(?P<label>(origin)/main)", "origin/main")],
        "lone": ["a.txt"],
        "renamed": [{"a.txt": "b.txt"}],
        "odd": [("a", "dirFile"), ("b", "submodule"), ("c", "symlink"), ("d", "mode")],
        "res": [_V(view_text.msg("errorsFiles.git.conflictLeft", path="'a'")), _V("plain")],
        "n": [1, 2],
        "again_n": [1, 2],
        "still_n": [1, 3],
        "fresh_n": [1, 2],
        "last_n": [1, 2],
        "carried_n": [1, 2],
        "held": [view_text.msg("errorsFiles.git.indexBusy"), "plain"],
        "refs": [view_text.msg("errorsFiles.git.refBusy", ref="HEAD"), "plain"],
        "blocked": [view_text.msg("errorsFiles.git.inProgress", op="merge"), "plain"],
        "failed": [view_text.msg("errorsFiles.git.undoDetached"), "plain"],
        "on": ["main", None],
        "landed": ["main", None],
        "scheme": ["ftp", ""],
    },
    # Federation, rooms and shares' (#2614 L2 F).
    "federation.grants": {"level": ["view", "send"], "longest": [7 * 86400, 5 * 3600]},
    "federation.repos": {
        "level": ["read", "contribute"],
        "longest": [30 * 86400, 5 * 3600],
        "new_level": ["read", "contribute"],
    },
    "federation.library_edit": {"p": [_V("applied"), _V("withdrawn")]},
    "federation.library_sync": {
        "it": [_V("api_key")],
        "view": [{"kind": "text", "kind_now": "secret"}],
    },
    "rooms": {"elsewhere": [[{"nick": "helper"}]]},
    "sharebundle.format": {
        "what": [view_text.msg("errorsShares.bundleMember.symbolicLink"), "plain"],
        "undeclared": [["skill:a/x.md"]],
        "clash": [["notes"]],
        "key": ["skill:a"],
        "dep": ["skill:b"],
        "item": [_V("skill:a")],
    },
    "sharebundle.service": {
        "unknown": [["skill:a"], ["it's {x}"]],
        "item_id": ["helper"],
        "reason": [view_text.msg("errorsShares.bundleKinds.pinMissing", sid="a"), "plain"],
        "by_key": [{"skill:a": _V("a")}],
        "dep": ["skill:a"],
    },
    "sharebundle.memory_kinds": {"found": [{"withheld": 2}]},
    # Connectors, voice, AI review and HQ's settings (#2614 L2 F).
    "connectors.store": {
        "want": [
            view_text.msg("errorsConnectors.store.httpOrigin"),
            view_text.msg("errorsConnectors.store.mailOrigin", secure="smtps", plain="smtp"),
        ]
    },
    "review": {"r": [_V(401), _V(503)], "subject": ["review endpoint", "the endpoint", "endpoint"]},
    "hq_calls_settings": {"name": ["stt", "tts"], "why": _OURS},
    "hq_initiative": {
        "what": [
            view_text.msg("errorsHqSettings.initiative.whatName"),
            view_text.msg("errorsHqSettings.initiative.whatText"),
        ]
    },
    # HQ's own refusals and the connector adapters' (#2614 L2 F).
    "ask_store": {"path": [_V("proposals"), _V("it's {x}")]},
    "ask_undo": {"ask_workflows": [importlib.import_module("agent_sessions.ask_workflows")]},
    "ask_operations": {"entity": [_V("Site"), _V("a'b")]},
    "ask_secrets": {"vault_files": [importlib.import_module("agent_sessions.vault_files")]},
    "hq_contacts": {"brand": [importlib.import_module("agent_sessions.brand")]},
    "hq_followups": {"row": [{"state": "done"}, {"state": "cancelled"}]},
    "routes.hq_contacts": {"cap": [8 * 2**20, 2**20]},
    "connectors.service": {"m": [_V("Nextcloud"), _V("a'b")]},
}


def _sites():
    for mod in CONVERTED:
        tree = ast.parse((SRC / f"{mod.replace('.', '/')}.py").read_text("utf-8"))
        for call in ast.walk(tree):
            if not isinstance(call, ast.Call):
                continue
            f = call.func
            name = f.attr if isinstance(f, ast.Attribute) else getattr(f, "id", None)
            if name not in ("said", "said_with", "said_around"):
                continue
            if isinstance(f, ast.Attribute) and ast.unparse(f.value) != "error_text":
                continue
            yield mod, name, call


def test_every_converted_site_renders_the_english_it_raised(strict):
    sites = messages = 0
    for mod, name, call in _sites():
        module = importlib.import_module(f"agent_sessions.{mod}")
        env0 = dict(vars(module))
        mid = ast.literal_eval(call.args[1])
        assert mid in EN, mid
        part = call.args[3] if name in ("said_with", "said_around") else None
        nodes = [call.args[0], *(k.value for k in call.keywords), *([part] if part else [])]
        free = sorted(
            {n.id for node in nodes for n in ast.walk(node) if isinstance(n, ast.Name)}
            - set(env0)
            - set(dir(builtins))
        )
        pools = [_MODULE_POOLS.get(mod, {}).get(n) or _POOLS.get(n, _TEXT) for n in free]
        sites += 1
        ran = 0
        for combo in itertools.product(*pools):
            env = {**env0, **dict(zip(free, combo, strict=True))}

            def ev(node, env=env):
                return eval(compile(ast.Expression(node), "<site>", "eval"), env)

            try:
                english = ev(call.args[0])
                values = {k.arg: ev(k.value) for k in call.keywords}
                nested = (runs_text.said_with, error_text.said_around)[name == "said_around"]
                got = (
                    nested(english, mid, ast.literal_eval(call.args[2]), ev(part), **values)
                    if part
                    else runs_text.said(english, mid, **values)
                )
            except AttributeError:
                continue  # a stand-in this site can't read (a SharesUnavailable has no reason)
            ran += 1
            assert str.__str__(got) == str.__str__(english), (mod, mid, combo)
            if isinstance(got, Msg):
                messages += 1
                if DE[mid] != EN[mid]:
                    assert view_text.render(got, "de") != str.__str__(got), (mod, mid)
        assert ran, f"{mod}: {mid} never ran"
    assert sites >= 140 and messages > sites


def test_every_message_has_german_with_the_same_values():
    def args(src: str) -> set[str]:
        out: set[str] = set()

        def walk(tokens):
            for tok in tokens:
                if isinstance(tok, tuple) and tok[0] == "arg":
                    out.add(tok[1])
                elif isinstance(tok, tuple) and tok[0] in ("plural", "select"):
                    out.add(tok[1])
                    for body in tok[2].values():
                        walk(body)

        walk(i18n.compile_message(src))
        return out

    assert set(EN) == set(DE)
    for mid, en in EN.items():
        assert args(DE[mid]) == args(en), mid
        assert DE[mid] != en, mid
        assert not mid.endswith(i18n.NEUTRAL_SUFFIX), mid  # no rank in these sentences


def test_the_namespaces_are_server_only_and_view_text_renders_them():
    server = json.loads((REPO / "web/src/lib/i18n/serverNamespaces.json").read_text("utf-8"))
    for ns in NAMESPACES:
        assert ns in server and ns in view_text.NAMESPACES
        assert (SRC / "locales" / "de" / f"{ns}.json").is_file()


def test_plain_text_never_becomes_a_message():
    # Text that is not exactly the message's English stays plain, never a wrong translation.
    assert type(said("unknown project!", "errorsSessions.projects.unknown")) is str
    assert type(said("x", "errorsSessions.projects.handlesTooLong", max=None)) is str
    e = projects.ProjectError("unknown project")  # an old caller's plain English
    assert type(error_text.of(e)) is str and error_text.of(e) == "unknown project"
    m = said("unknown project", "errorsSessions.projects.unknown")
    assert isinstance(m, Msg) and error_text.of(projects.ProjectError(m)) is m
    assert type(error_text.of(ValueError(m, "two"))) is str  # not its whole text


def test_a_lead_in_nests_ours_and_keeps_other_words_as_a_value():
    ours = ValueError(said("needs re-entry", "errorsLibrary.variables.needsReEntry"))
    m = error_text.said_around(
        "needs re-entry — nothing was written",
        "errorsLibrary.variables.keyNotWritten",
        "reason",
        ours,
    )
    assert view_text.render(m, "de") == "muss neu eingegeben werden – nichts wurde geschrieben"
    other = ValueError("HTTP 500 from the endpoint")
    m = error_text.said_around(
        "Writing failed — HTTP 500 from the endpoint",
        "errorsLibrary.suggest.writingFailed",
        "reason",
        other,
    )
    assert str(m) == "Writing failed — HTTP 500 from the endpoint"
    assert view_text.render(m, "de") == "Schreiben fehlgeschlagen – HTTP 500 from the endpoint"


def test_an_exception_reads_exactly_as_before():
    with pytest.raises(projects.ProjectError) as raised:
        projects._normalize_folder("rel/path")
    e = raised.value
    assert str(e) == "folder must be an absolute path: 'rel/path'"
    assert e.args == ("folder must be an absolute path: 'rel/path'",)
    assert json.dumps({"r": e.args[0]}) == json.dumps({"r": str(e)})
    busy = missions.SessionBusy(
        "claude:x", said("a is changing it", "errorsSessions.reserve.holderChanging", holder="a")
    )
    assert str(busy) == "session claude:x: a is changing it" and busy.status == 409
    assert error_text.of(busy).values["why"].id == "errorsSessions.reserve.holderChanging"


# ---- the response: from_exception / from_said ----------------------------------------------


def _app() -> TestClient:
    app = FastAPI()
    api_errors.register(app)

    @app.get("/api/folder")
    def folder():
        try:
            projects._normalize_folder("rel")
        except projects.ProjectError as e:
            raise api_errors.from_exception(e.status, e) from None

    @app.get("/api/plain")
    def plain():
        raise api_errors.from_exception(409, projects.ProjectError("an old English sentence"))

    @app.get("/api/busy")
    def busy():
        why = said("mission m1 is using it", "errorsSessions.reserve.missionUsing", mission="m1")
        raise api_errors.from_exception(409, missions.SessionBusy("claude:x", why))

    @app.get("/api/composite")
    def composite():
        e = shares.SharesUnavailable(
            said("this session is busy — try again", "errorsSessions.shares.sessionBusy")
        )
        raise api_errors.from_said(
            503,
            error_text.said_with(
                f"{e} — not archived",
                "errorsSessions.archive.linksNotEnded",
                "reason",
                error_text.of(e),
            ),
        )

    return TestClient(app)


def test_english_detail_is_byte_identical(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "en")
    c = _app()
    assert c.get("/api/folder").json() == {"detail": "folder must be an absolute path: 'rel'"}
    assert c.get("/api/plain").json() == {"detail": "an old English sentence"}
    assert c.get("/api/busy").json() == {"detail": "session claude:x: mission m1 is using it"}
    assert c.get("/api/composite").json() == {
        "detail": "this session is busy — try again — not archived"
    }


def test_the_operators_language_reaches_each_level(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    c = _app()
    r = c.get("/api/folder")
    assert r.status_code == 422
    assert r.json() == {"detail": "der Ordner muss ein absoluter Pfad sein: 'rel'"}
    assert c.get("/api/plain").json() == {"detail": "an old English sentence"}
    assert c.get("/api/busy").json() == {"detail": "Sitzung claude:x: Mission m1 nutzt sie"}
    assert c.get("/api/composite").json() == {
        "detail": "diese Sitzung ist gerade beschäftigt – versuch es noch einmal – nicht archiviert"
    }


def test_an_in_process_call_reads_english(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    inner = _app().app

    async def marked(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, asgi_call.IN_PROCESS: True}
        await inner(scope, receive, send)

    r = TestClient(marked).get("/api/busy")
    assert r.json() == {"detail": "session claude:x: mission m1 is using it"}


# ---- the real routes -------------------------------------------------------------------------


def _client(cfg):
    return TestClient(create_app(cfg), base_url="https://testserver")


def _login(c, cfg):
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": cfg.origin}


@pytest.mark.parametrize(
    ("lang", "project", "prefs_detail"),
    [
        (
            "en",
            "folder must be an absolute path: 'relative/path'",
            "hq_route.enabled must be a boolean",
        ),
        (
            "de",
            "der Ordner muss ein absoluter Pfad sein: 'relative/path'",
            "hq_route.enabled muss ein Wahrheitswert sein",
        ),
    ],
)
def test_sessions_and_system_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, project, prefs_detail
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/projects", json={"name": "X", "folders": ["relative/path"]}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": project}
    r = c.post("/api/prefs", json={"hq_route": {"enabled": "yes"}}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": prefs_detail}


@pytest.mark.parametrize(
    ("lang", "reason"),
    [
        ("en", "session {key}: project-archive is changing it"),
        ("de", "Sitzung {key}: project-archive ändert sie gerade"),
    ],
)
def test_a_bulk_archive_reports_each_reason_in_the_operators_language(
    auth_cfg, fake_jsonl, monkeypatch, lang, reason
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    p = projects.create("Side", folders=["/home/user/claude/repo/a"])

    def busy(key, holder):
        why = said(
            f"{holder} is changing it", "errorsSessions.reserve.holderChanging", holder=holder
        )
        raise missions.SessionBusy(key, why)

    monkeypatch.setattr(missions, "reserve_session", busy)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post(f"/api/projects/{p.id}/archive", headers=h)
    assert r.status_code == 200, r.text
    rows = r.json()["sessions"]
    assert rows and all(x["result"] == "failed" for x in rows)
    assert {x["reason"] for x in rows} == {reason.format(key=x["id"]) for x in rows}


@pytest.mark.parametrize(
    ("lang", "template", "variable", "specialist", "plan"),
    [
        (
            "en",
            "tags must be a list",
            "a variable name is a lowercase letter followed by letters, digits or '_' "
            "(max 64 characters)",
            "unknown field(s): name",
            "unknown mission plan",
        ),
        (
            "de",
            "tags muss eine Liste sein",
            "ein Variablenname ist ein Kleinbuchstabe, gefolgt von Buchstaben, Ziffern oder '_' "
            "(max. 64 Zeichen)",
            "unbekannte(s) Feld(er): name",
            "unbekannter Missionsplan",
        ),
    ],
)
def test_library_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, template, variable, specialist, plan
):
    # An HTTPException detail (templates, variables) and a JSON body's (specialists, plans).
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/templates", json={"name": "x", "body": "y", "tags": "no"}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": template}
    r = c.post("/api/variables", json={"name": "Bad Name", "kind": "text"}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": variable}
    r = c.post("/api/specialists", json={"name": 5}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": specialist}
    r = c.get("/api/mission-plans/nope", headers=h)
    assert r.status_code == 404 and r.json() == {"detail": plan}


@pytest.mark.parametrize(
    ("lang", "detail"),
    [
        ("en", "revision must be the plan revision you are saving"),
        ("de", "revision muss die Planrevision sein, die du speicherst"),
    ],
)
def test_save_as_plan_refuses_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, detail
):
    # Save as plan is mounted under /api/missions, outside the Library's language boundary: its
    # refusal names its own request's language (Hermes, #2932).
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/missions/m-nope/plan/save-as-plan", json={}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": detail}, r.text


# ---- MCP servers: stored English read back as ours (#2614 L2 F) -----------------------------


def _check(*steps: tuple[str, bool, str]) -> dict:
    return {
        "server": "s1",
        "outcome": "failed",
        "steps": [{"step": s, "ok": ok, "detail": d} for s, ok, d in steps],
        "tools": [],
    }


def test_a_stored_check_step_reads_back_as_the_message_it_was():
    row = _check(
        ("settings", True, "resolved"),
        ("settings", False, "missing credentials: API_KEY, TOKEN"),
        ("timeout", False, f"no answer in {mcp_check.CHECK_TIMEOUT_S:.0f} s"),
        ("protocol", False, mcp_check.MALFORMED),
        ("sign-in", False, mcp_check.SIGN_IN_HINT),
        ("sign-in", False, "the authorization server's metadata answered 503"),
        ("installed", False, "resolving the npm package failed: the registry could not be reached"),
        ("tools", False, "no result"),
        ("probe", False, "the tool reported an error"),
        ("stderr", False, mcp_check.WITHHELD),
        ("handshake", True, mcp_registry.SUPERSEDED_DETAIL),
    )
    shown = mcp_check.shown(row)
    assert all(type(s["detail"]) is str for s in row["steps"])  # the stored row is untouched
    got = [s["detail"] for s in shown["steps"]]
    assert [str.__str__(m) for m in got] == [s["detail"] for s in row["steps"]]
    assert [m.id for m in got] == [
        "errorsMcp.check.resolved",
        "errorsMcp.check.missingCredentials",
        "errorsMcp.check.noAnswer",
        "errorsMcp.reply.malformed",
        "errorsMcp.check.signInHint",
        "errorsMcp.signIn.answered",
        "errorsMcp.install.failedHint",
        "errorsMcp.reply.noResult",
        "errorsMcp.reply.toolError",
        "errorsMcp.check.withheld",
        "errorsMcp.check.superseded",
    ]
    assert got[1].values == {"names": "API_KEY, TOKEN"}
    assert got[5].values == {"what": "authMetadata", "status": "503"}
    de = [view_text.render(m, "de") for m in got]
    assert (
        de[5] == "die Anfrage für die Metadaten des Autorisierungsservers wurde mit 503 beantwortet"
    )
    assert de[6] == (
        "das Auflösen des npm-Pakets ist fehlgeschlagen: die Registry war nicht erreichbar"
    )
    assert de[9] == "zurückgehalten: enthielt ein Zugangsdatum"


def test_a_servers_own_words_in_a_check_are_never_read_as_ours():
    # stderr, a handshake's serverInfo, a probe's answer and an error reply are the server's.
    ours = "the authorization server refused the sign-in"
    row = _check(
        ("stderr", False, "no answer in 60 s"),
        ("handshake", True, "the server exited"),
        ("probe", True, ours),
        ("probe", False, ours),
        ("tools", False, "missing credentials: x"),
    )
    assert [type(s["detail"]) for s in mcp_check.shown(row)["steps"]] == [str] * 5
    # What may stand in for a server's words is a whole sentence of ours with no value in it, so
    # a server's text (withheld or not) is never a message's value.
    for mid, src in EN.items():
        if any(mid.startswith(p) for p in mcp_check._REPLY):
            assert "{" not in src, mid


def test_a_name_that_equals_one_of_our_sentences_stays_the_name():
    # A credential variable may be named like a sentence of ours ("resolved" is
    # `errorsMcp.check.resolved`): an argument is data, read back as a sentence only where the
    # reader declared one (an install failure's step and hint), so the name stays the name.
    row = _check(
        ("settings", False, "missing credentials: resolved"),
        ("installed", False, "resolving the npm package failed: the registry could not be reached"),
    )
    names, install = (s["detail"] for s in mcp_check.shown(row)["steps"])
    assert names.id == "errorsMcp.check.missingCredentials"
    assert names.values == {"names": "resolved"} and type(names.values["names"]) is str
    assert view_text.render(names, "de") == "fehlende Zugangsdaten: resolved"
    # The declared slots still nest: the step and the hint are sentences of ours.
    assert install.id == "errorsMcp.install.failedHint"
    assert {k: v.id for k, v in install.values.items()} == {
        "what": "errorsMcp.step.resolveNpm",
        "hint": "errorsMcp.hint.registryUnreachable",
    }


def test_a_passing_tools_step_reads_back_as_our_count_and_a_failing_one_does_not():
    row = _check(("tools", True, "3 tools"), ("tools", False, "3 tools"))
    ok, failed = (s["detail"] for s in mcp_check.shown(row)["steps"])
    assert ok.id == "errorsMcp.check.tools" and view_text.render(ok, "de") == "3 Tools"
    assert type(failed) is str  # a failing tools step is the server's reply: never our count


def test_a_check_step_withheld_for_a_credential_reads_back_withheld():
    # (a) The read-back runs on the STORED text, after `withhold`: a step that carried a
    # credential is the whole WITHHELD sentence, and no language brings the credential back.
    secret = "s3cr3t-T0KEN-value"
    raw = f"auth failed: Bearer {secret} rejected"
    stored = mcp_check.withhold(raw, [secret])
    assert stored == mcp_check.WITHHELD
    row = _check(
        ("stderr", False, stored), ("handshake", False, stored), ("installed", False, stored)
    )
    for s in mcp_check.shown(row)["steps"]:
        assert s["detail"].id == "errorsMcp.check.withheld" and not s["detail"].values
        for lang in ("en", "de"):
            assert secret not in view_text.render(s["detail"], lang)


def test_only_the_stored_rows_readers_recognise_stored_text():
    # (a) `recognize` is asked only by the two readers of stored records, never on a server's
    # live output.
    callers = set()
    for path in SRC.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for fn in ast.walk(tree):
            if not isinstance(fn, ast.FunctionDef | ast.AsyncFunctionDef):
                continue
            for node in ast.walk(fn):
                if (
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute | ast.Name)
                    and getattr(node.func, "attr", getattr(node.func, "id", None)) == "recognize"
                ):
                    callers.add((path.relative_to(SRC).as_posix(), fn.name))
    assert callers == {
        ("error_text.py", "recognize"),  # its one level of nesting
        ("mcp_check.py", "shown"),
        ("mcp_updates.py", "shown"),
        ("plugins/manager.py", "shown"),  # a plugin operation's stored outcome (#2614 L2 F)
        ("workflows/install.py", "shown_error"),  # a setup's stored refusal (#2614 L2 F)
    }


def test_a_value_read_back_passes_the_writers_guard(monkeypatch):
    # (b) A captured value is admitted through the same guard as a writer's (`runs_text.admit`,
    # `said`'s own checks and English equality), not by re-rendering alone.
    asked = []
    real = runs_text.admit

    def spy(english, msg_id, **values):
        asked.append((english, msg_id, values))
        return real(english, msg_id, **values)

    monkeypatch.setattr(runs_text, "admit", spy)
    text = "the value of API_KEY is one line of text"
    assert error_text.recognize(text, "errorsMcp.").id == "errorsMcp.registry.fieldOneLine"
    assert (text, "errorsMcp.registry.fieldOneLine", {"key": "API_KEY", "what": "other"}) in asked
    monkeypatch.setattr(runs_text, "admit", lambda *a, **k: None)
    assert type(error_text.recognize(text, "errorsMcp.")) is str
    # The guard is said's: the same value refused by a writer is refused on the way back.
    assert runs_text.admit("x", "errorsMcp.registry.fieldOneLine", what=True) is None


def test_a_stored_update_error_reads_back_as_the_message_it_was():
    view = {"state": "unknown", "error": "the PyPI answered 503", "checked_at": None}
    shown = mcp_updates.shown(view)
    assert view["error"] == "the PyPI answered 503" and type(view["error"]) is str
    assert shown["error"].id == "errorsMcp.update.answered"
    assert view_text.render(shown["error"], "de") == "PyPI hat mit 503 geantwortet"
    assert mcp_updates.shown(None) is None
    assert type(mcp_updates.shown({"error": "HTTP 503 from a proxy"})["error"]) is str


def test_a_recognised_message_renders_back_to_exactly_its_text():
    # Each English template under a prefix reads back from its own rendering.
    for text, mid in [
        ("the server URL is at most 512 characters", "errorsMcp.registry.fieldTooLong"),
        ("the value of API_KEY is one line of text", "errorsMcp.registry.fieldOneLine"),
        ("the review failed unexpectedly", "errorsMcp.jobs.failedUnexpectedly"),
    ]:
        m = error_text.recognize(text, "errorsMcp.")
        assert m.id == mid and str.__str__(m) == text
    assert (
        view_text.render(
            error_text.recognize("the value of API_KEY is one line of text", "errorsMcp."), "de"
        )
        == "der Wert von API_KEY muss eine einzelne Textzeile sein"
    )
    assert error_text.recognize("the server URL is text!", "errorsMcp.") == (
        "the server URL is text!"
    )
    assert error_text.recognize(None, "errorsMcp.") is None


def test_a_text_longer_than_the_recognizer_reads_stays_plain_and_returns_at_once():
    # A record's text is matched only up to RECOGNIZE_MAX, so lazy groups between literal words
    # never backtrack over a long, adversarial stored detail: it stays the English it is.
    value = "API_KEY" * (error_text.RECOGNIZE_MAX // 7 + 1)
    text = f"the value of {value} is one line of text"
    assert len(text) > error_text.RECOGNIZE_MAX
    started = time.monotonic()
    got = error_text.recognize(text, "errorsMcp.")
    assert type(got) is str and got == text
    assert time.monotonic() - started < 0.5
    short = "the value of API_KEY is one line of text"
    assert error_text.recognize(short, "errorsMcp.").id == "errorsMcp.registry.fieldOneLine"


@pytest.mark.parametrize(
    ("lang", "project", "field", "steps"),
    [
        (
            "en",
            "No such project.",
            "unknown server field",
            ["resolved", "no answer in 60 s", "no answer in 60 s"],
        ),
        (
            "de",
            "Dieses Projekt gibt es nicht.",
            "unbekanntes Feld eines Servers",
            ["aufgelöst", "keine Antwort in 60 s", "no answer in 60 s"],
        ),
    ],
)
def test_mcp_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, tmp_path, monkeypatch, lang, project, field, steps
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    monkeypatch.setenv("AGENT_SESSIONS_MCP_SERVERS", str(tmp_path / "mcp-servers.json"))
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.get("/api/mcp/servers?project=nope", headers=h)
    assert r.status_code == 404 and r.json() == {"detail": project}
    r = c.post("/api/mcp/servers", json={"name": "demo", "nope": 1}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": field}
    rec = mcp_registry.create(
        {"name": "demo", "source": {"kind": "remote", "url": "https://mcp.example.test/x"}}
    )
    row = _check(
        ("settings", True, "resolved"),
        ("timeout", False, "no answer in 60 s"),
        ("stderr", False, "no answer in 60 s"),
    )
    monkeypatch.setattr(mcp_registry, "checks", lambda sid: [{**row, "server": sid}])
    r = c.get(f"/api/mcp/servers/{rec['id']}", headers=h)
    assert r.status_code == 200, r.text
    assert [s["detail"] for s in r.json()["checks"][0]["steps"]] == steps


# ---- the ratchet: exception text the route modules still pass on as English ---------------


def _is_exc_text(node: ast.AST | None) -> bool:
    """``str(e)`` / ``str(exc)``, or an f-string that formats an exception or its ``reason``."""
    if isinstance(node, ast.Call) and getattr(node.func, "id", None) == "str" and node.args:
        return isinstance(node.args[0], ast.Name)
    if isinstance(node, ast.JoinedStr):
        for v in node.values:
            if isinstance(v, ast.FormattedValue):
                x = v.value
                if isinstance(x, ast.Attribute):
                    x = x.value
                if isinstance(x, ast.Name) and x.id in ("e", "exc", "err", "error"):
                    return True
    return False


def _sites_in(tree: ast.AST) -> int:
    n = 0
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
            if name == "HTTPException":
                detail = node.args[1] if len(node.args) > 1 else None
                for kw in node.keywords:
                    if kw.arg == "detail":
                        detail = kw.value
                n += _is_exc_text(detail)
            elif name == "bad" and node.args:
                n += _is_exc_text(node.args[0])
            elif name == "_err" and len(node.args) > 1:  # a module's own HTTPException helper
                n += _is_exc_text(node.args[1])
        elif isinstance(node, ast.Dict):
            n += sum(
                isinstance(k, ast.Constant)
                and k.value in ("reason", "note", "detail")
                and _is_exc_text(v)
                for k, v in zip(node.keys, node.values, strict=True)
            )
    return n


def _site_counts() -> dict[str, int]:
    out: dict[str, int] = {}
    for f in sorted((SRC / "routes").rglob("*.py")):
        n = _sites_in(ast.parse(f.read_text("utf-8")))
        if n:
            out[f.relative_to(SRC).as_posix()] = n
    return out


def test_exception_text_passed_on_as_english_only_goes_down():
    now = _site_counts()
    if os.environ.get("ERROR_TEXT_BASELINE_WRITE") == "1":
        BASELINE.write_text(json.dumps(now, indent=2, sort_keys=True) + "\n", "utf-8")
        pytest.skip("baseline written")
    base = json.loads(BASELINE.read_text("utf-8"))
    grew = {f: (base.get(f, 0), n) for f, n in now.items() if n > base.get(f, 0)}
    assert not grew, (
        f"new exception text passed on as English (baseline, now): {grew}; raise the exception "
        "with error_text.said and the route with api_errors.from_exception"
    )
    stale = {f: (n, now.get(f, 0)) for f, n in base.items() if now.get(f, 0) < n}
    assert not stale, (
        f"fewer sites than the baseline (baseline, now): {stale}; lower it with "
        "ERROR_TEXT_BASELINE_WRITE=1"
    )
    # The two modules this step converted keep only what is not ours to translate.
    assert now.get("routes/sessions.py", 0) == 0
    # A plugin entrypoint's `note` is ours or its own words as a value (#2614 L2 F).
    assert now.get("routes/system.py", 0) == 0
    for f in ("templates", "variables", "specialists", "mission_plans"):  # the library's
        assert now.get(f"routes/{f}.py", 0) == 0, f
    assert now.get("routes/mcp.py", 0) == 0  # MCP servers' (#2614 L2 F)
    for f in ("agent_accounts", "agent_providers", "plugins", "usage"):  # agents and plugins'
        assert now.get(f"routes/{f}.py", 0) == 0, f
    # Automations and workflows' (#2614 L2 F).
    for f in ("automations", "workflows", "webhooks", "actions", "maintenance", "hooks"):
        assert now.get(f"routes/{f}.py", 0) == 0, f
    for f in ("files", "mission_shelf", "fileupload"):  # files and git's (#2614 L2 F)
        assert now.get(f"routes/{f}.py", 0) == 0, f
    for f in ("missions", "mission_steps", "pulse"):  # missions' (#2614 L2 F)
        assert now.get(f"routes/{f}.py", 0) == 0, f
    # Federation, rooms and shares' (#2614 L2 F). The public routes keep their English: a
    # visitor's page is not the operator's SPA (`public_rooms`, `public_api`).
    for f in (
        "federation",
        "federation_library",
        "federation_rooms",
        "federation_secrets",
        "rooms",
        "shares",
        "reply_shares",
        "share_bundles",
        "artifacts",
        "repos",
        "playbooks",
        "gallery",
    ):
        assert now.get(f"routes/{f}.py", 0) == 0, f
    # API sessions, chat, memory, clusters and the profile's (#2614 L2 F).
    for f in ("structured", "chat", "memory", "clusters", "profile"):
        assert now.get(f"routes/{f}.py", 0) == 0, f
    # Connectors, voice, AI review and HQ's settings (#2614 L2 F).
    for f in (
        "connectors",
        "voice",
        "ai_review",
        "hq_authority",
        "hq_initiative",
        "hq_proactive",
        "hq_safeguards",
    ):
        assert now.get(f"routes/{f}.py", 0) == 0, f
    # HQ's own refusals (#2614 L2 F): the conversation, turn, card and HQ routes.
    for f in ("ask", "hq_contacts", "hq_dispatches"):
        assert now.get(f"routes/{f}.py", 0) == 0, f


# ---- agents and plugins (#2614 L2 F) ---------------------------------------------------------


@pytest.mark.parametrize(
    ("lang", "account", "operation", "budgets", "note"),
    [
        (
            "en",
            "no such account",
            "invalid operation id",
            "unknown agent_budgets fields: ['bogus']",
            "the binary changed since it was resolved; resolve it again",
        ),
        (
            "de",
            "dieses Konto gibt es nicht",
            "ungültige Vorgangs-ID",
            "unbekannte Felder in agent_budgets: ['bogus']",
            "die Binärdatei hat sich seit der Auflösung geändert; löse sie erneut auf",
        ),
    ],
)
def test_agent_and_plugin_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, account, operation, budgets, note
):
    from agent_sessions.plugins import provenance
    from agent_sessions.plugins.provider import PluginProvider

    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.patch("/api/agent-accounts/claude/nope", json={"label": "x"}, headers=h)
    assert r.status_code == 409 and r.json() == {"detail": account}, r.text
    r = c.get("/api/plugins/operations/not-an-id", headers=h)
    assert r.status_code == 409 and r.json() == {"detail": operation}, r.text
    r = c.patch("/api/agents/budgets", json={"bogus": 1}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": budgets}, r.text

    def refused(self):
        raise provenance.ProvenanceError(
            said(
                "the binary changed since it was resolved; resolve it again",
                "errorsAgents.provenance.binaryChanged",
            )
        )

    monkeypatch.setattr(PluginProvider, "entrypoint", refused)
    r = c.get("/api/engines/claude", headers=h)
    assert r.status_code == 200, r.text
    assert r.json()["provenance"] == {"state": "refused", "via": None, "path": None, "note": note}


def test_an_entrypoints_own_words_stay_a_plain_note(auth_cfg, tmp_home, monkeypatch):
    # A refusal whose text is not ours (a path-bearing one, or a plugin's own code) is shown as
    # it was raised, in any language.
    from agent_sessions.plugins import provenance
    from agent_sessions.plugins.provider import PluginProvider

    monkeypatch.setattr(i18n, "effective_language", lambda: "de")

    def refused(self):
        raise provenance.ProvenanceError("/opt/x/claude is writable by other users")

    monkeypatch.setattr(PluginProvider, "entrypoint", refused)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.get("/api/engines/claude", headers=h)
    assert r.json()["provenance"]["note"] == "/opt/x/claude is writable by other users"


def _op(error):
    return {"id": "o1", "state": "failed", "error": error}


def test_a_stored_plugin_operation_error_reads_back_as_the_message_it_was():
    from agent_sessions.plugins import manager

    stored = "installation exceeded its total download limit"
    item = _op(stored)
    shown = manager.shown(item)
    assert item["error"] == stored and type(item["error"]) is str
    assert shown["error"].id == "errorsAgents.manager.downloadLimit"
    assert view_text.render(shown["error"], "de") == (
        "die Installation hat ihr Gesamtlimit für Downloads überschritten"
    )
    got = manager.shown(_op("artifact download returned HTTP 404"))["error"]
    assert got.id == "errorsAgents.artifacts.downloadHttp"
    assert view_text.render(got, "de") == "der Download des Artefakts antwortete mit HTTP 404"
    assert manager.shown(_op(None))["error"] is None


def test_text_that_is_not_a_plugin_outcome_stays_plain():
    from agent_sessions.plugins import manager

    # Not ours at all, and ours but from an area no operation writer produces (an account).
    for text in ("HTTP 503 from a proxy", "no such account", "sign-in expired!"):
        assert type(manager.shown(_op(text))["error"]) is str


def test_a_plugin_outcome_value_passes_the_writers_guard(monkeypatch):
    from agent_sessions.plugins import manager

    asked = []
    real = runs_text.admit

    def spy(english, msg_id, **values):
        asked.append((english, msg_id, values))
        return real(english, msg_id, **values)

    monkeypatch.setattr(runs_text, "admit", spy)
    text = "the offline closure is missing dependency left-pad"
    got = manager.shown(_op(text))["error"]
    assert got.id == "errorsAgents.npm.offlineClosureMissingDependency"
    assert (text, "errorsAgents.npm.offlineClosureMissingDependency", {"name": "left-pad"}) in (
        asked
    )
    monkeypatch.setattr(runs_text, "admit", lambda *a, **k: None)
    assert type(manager.shown(_op(text))["error"]) is str


def test_a_plugin_outcome_value_named_like_one_of_our_sentences_stays_the_name():
    from agent_sessions.plugins import manager

    # A runtime id or a dependency named like an outcome constant ("sign-in expired" is
    # `errorsAgents.outcome.signInExpired`) is data: no outcome slot is a sentence of ours.
    for text, mid, name in (
        (
            "a runtime sign-in expired agent installs no artifacts",
            "errorsAgents.feed.runtimeAgentInstallsArtifacts",
            "runtime",
        ),
        (
            "the offline closure is missing dependency sign-in expired",
            "errorsAgents.npm.offlineClosureMissingDependency",
            "name",
        ),
    ):
        got = manager.shown(_op(text))["error"]
        assert got.id == mid, text
        assert got.values == {name: "sign-in expired"} and type(got.values[name]) is str
        assert "sign-in expired" in view_text.render(got, "de")


def test_a_stored_catalog_refresh_error_reads_back_as_its_sentence():
    from agent_sessions import agent_catalog_refresh as refresh

    shown = refresh.shown({"error": refresh.FAILED, "automatic": True})
    assert shown["error"].id == "errorsAgents.catalog.refreshFailed" and shown["automatic"]
    assert view_text.render(shown["error"], "de").startswith("Das Update ließ sich nicht")
    assert type(refresh.shown({"error": "something else"})["error"]) is str
    assert refresh.shown({"error": None})["error"] is None


# ---- automations and workflows (#2614 L2 F) --------------------------------------------------


@pytest.mark.parametrize(
    ("lang", "automation", "webhook", "workflow", "schedule", "procedures"),
    [
        (
            "en",
            "request body must be a JSON object",
            "a new webhook takes only a name",
            "expected an object",
            "Unknown field: consent receipts and run results are the server's.",
            "project_id must be a project id",
        ),
        (
            "de",
            "der Anfragetext muss ein JSON-Objekt sein",
            "ein neuer Webhook nimmt nur einen Namen an",
            "ein Objekt erwartet",
            "Unbekanntes Feld: Zustimmungsbelege und Laufergebnisse gehören dem Server.",
            "project_id muss eine Projekt-ID sein",
        ),
    ],
)
def test_automation_and_workflow_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, automation, webhook, workflow, schedule, procedures
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/automations", json=[1], headers=h)
    assert r.status_code == 422 and r.json() == {"detail": automation}, r.text
    r = c.post("/api/webhooks", json={"name": "x", "bogus": 1}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": webhook}, r.text
    r = c.post("/api/workflows", json=[1], headers=h)
    assert r.status_code == 400 and r.json() == {"detail": workflow}, r.text
    r = c.post("/api/maintenance/prune/schedule", json={"bogus": 1}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": schedule}, r.text
    r = c.get("/api/actions/procedures", params={"project_id": "x" * 201}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": procedures}, r.text


def test_the_delivery_paths_uniform_404_is_the_same_bytes_in_every_language(
    auth_cfg, tmp_home, monkeypatch
):
    # One fixed answer for every refused delivery: no language, no hint (#2202, `webhooks.md`).
    from agent_sessions.routes import hooks

    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    bodies = set()
    for lang in ("en", "de"):
        monkeypatch.setattr(i18n, "effective_language", lambda lang=lang: lang)
        c = _client(auth_cfg)
        for path in ("/hooks/w/not-a-webhook", "/hooks/a/retired"):
            hooks.reset_for_tests()
            r = c.post(path, content=b"{}", headers={"Accept-Language": lang})
            assert r.status_code == 404, (path, r.text)
            bodies.add(r.content)
    assert bodies == {b'{"detail":"Not Found"}'}


def _setup(error):
    return {"id": "w1", "state": "partial", "error": error}


def test_a_stored_setup_error_reads_back_as_the_message_it_was():
    from agent_sessions.workflows import install

    stored = "this workflow's setup is still running; try again in a moment"
    wf = _setup(stored)
    got = install.shown_error(wf)
    assert wf["error"] == stored and type(wf["error"]) is str
    assert got.id == "errorsWorkflows.install.setupRunning"
    assert view_text.render(got, "de") == (
        "die Einrichtung dieses Workflows läuft noch; versuch es gleich noch einmal"
    )
    gone = "the skill digest-notes is no longer in your Library; set it up again"
    got = install.shown_error(_setup(gone))
    assert got.id == "errorsWorkflows.install.skillGone"
    assert view_text.render(got, "de") == (
        "der Skill digest-notes ist nicht mehr in deiner Bibliothek; starte die Einrichtung noch "
        "einmal"
    )
    assert install.shown_error(_setup("")) == ""
    assert install.shown_error(_setup(None)) is None


def test_text_that_is_not_a_setup_refusal_stays_plain():
    from agent_sessions.workflows import install

    # Not ours at all; and ours but from an area a setup's writer never stores (a session's, a
    # folder path an answer could supply, an action's).
    for text in (
        "database is locked",
        "folder must be an absolute path: relative/x",
        "project_id must be a project id: x",
        "destination must be an https address",
    ):
        assert type(install.shown_error(_setup(text))) is str, text


def test_a_setup_error_cut_at_its_limit_stays_plain():
    from agent_sessions.workflows import install

    # The writer keeps the first ERROR_MAX characters: a cut sentence is never read as ours, even
    # where a trailing value would swallow the cut.
    whole = "the instructions can't be saved: " + "x" * 400
    cut = whole[: install.ERROR_MAX]
    assert type(install.shown_error(_setup(cut))) is str
    short = "the instructions can't be saved: disk full"
    assert install.shown_error(_setup(short)).id == "errorsWorkflows.install.instructionsNotSaved"


def test_a_setup_error_value_passes_the_writers_guard(monkeypatch):
    from agent_sessions.workflows import install

    asked = []
    real = runs_text.admit

    def spy(english, msg_id, **values):
        asked.append((english, msg_id, values))
        return real(english, msg_id, **values)

    monkeypatch.setattr(runs_text, "admit", spy)
    text = "at most 50 automations"
    assert install.shown_error(_setup(text)).id == "errorsAutomations.store.tooMany"
    assert (text, "errorsAutomations.store.tooMany", {"automationsMax": "50"}) in asked
    monkeypatch.setattr(runs_text, "admit", lambda *a, **k: None)
    assert type(install.shown_error(_setup(text))) is str


def test_a_setup_error_value_named_like_one_of_our_sentences_stays_the_name():
    from agent_sessions.workflows import install

    # A skill name, or the text of a library's own refusal, that equals one of our sentences
    # ("at most 50 automations" is `errorsAutomations.store.tooMany`) is data: only the slots
    # `install._NESTED` declares are read back as sentences of ours.
    for text, mid, name, value in (
        (
            "the skill at most 50 automations is no longer in your Library; set it up again",
            "errorsWorkflows.install.skillGone",
            "skill",
            "at most 50 automations",
        ),
        (
            "the skill digest-notes could not be added: at most 50 automations",
            "errorsWorkflows.install.skillNotAdded",
            "e",
            "at most 50 automations",
        ),
        (
            "the instructions can't be saved: at most 50 automations",
            "errorsWorkflows.install.instructionsNotSaved",
            "e",
            "at most 50 automations",
        ),
        # A declared slot reads back only from its own area: a detail of another area's words.
        (
            "the specialist: at most 50 automations",
            "errorsWorkflows.install.specialistRefused",
            "detail",
            "at most 50 automations",
        ),
    ):
        got = install.shown_error(_setup(text))
        assert got.id == mid, text
        assert got.values[name] == value and type(got.values[name]) is str, text
        assert value in view_text.render(got, "de"), text


def test_a_refused_specialist_in_a_setup_error_reads_back_in_its_own_words():
    from agent_sessions.workflows import install

    got = install.shown_error(_setup("the specialist: title is required"))
    assert got.id == "errorsWorkflows.install.specialistRefused"
    assert got.values["detail"].id == "errorsLibrary.specialists.required"
    assert view_text.render(got, "de") == "der Spezialist: title ist erforderlich"
    got = install.shown_error(
        _setup("that specialist can't be used: that specialist version no longer exists")
    )
    assert got.id == "errorsAutomations.runner.specialistUnusable"
    assert got.values["why"].id == "errorsAutomations.config.specialistVersionGone"
    assert view_text.render(got, "de") == (
        "dieser Spezialist kann nicht genutzt werden: "
        "diese Version des Spezialisten gibt es nicht mehr"
    )


def test_reading_a_setup_error_back_writes_nothing(tmp_home, monkeypatch):
    # The read-back replaces a stored `*_msg` column: no schema change, and the reader is a pure
    # function of the row it is given (no store call, no write, no lock, `workflows.md`).
    from agent_sessions.workflows import install
    from agent_sessions.workflows import store as wstore

    wstore.begin(
        {
            "id": "w1",
            "request_id": "req-0001",
            "inputs_digest": "d",
            "definition_id": "digest",
            "definition_digest": "d",
            "title": "Daily digest",
            "answers": {},
            "instructions": "",
            "engine": "claude",
            "limits": {},
            "run_now": False,
            "root": "/r",
            "folder": "/r/x",
            "scope_digest": "s",
        }
    )
    row = wstore.update("w1", state="partial", error="at most 50 automations")
    path = wstore.db_path()
    before = (path.read_bytes(), wstore.get("w1"))
    version = int(wstore._raw_connect(path).execute("PRAGMA user_version").fetchone()[0])
    names = ("_tx", "_read", "_connect", "update", "get", "begin")
    real = {n: getattr(wstore, n) for n in names}
    for name in names:
        monkeypatch.setattr(wstore, name, lambda *a, **k: pytest.fail("the reader used the store"))
    snapshot = dict(row)
    shown = install.shown_error(row)
    assert shown.id == "errorsAutomations.store.tooMany"
    assert row == snapshot and type(row["error"]) is str
    for name, fn in real.items():
        monkeypatch.setattr(wstore, name, fn)
    assert (path.read_bytes(), wstore.get("w1")) == before
    assert int(wstore._raw_connect(path).execute("PRAGMA user_version").fetchone()[0]) == version


# ---- files and git (#2614 L2 F) --------------------------------------------------------------


@pytest.mark.parametrize(
    ("lang", "escapes", "expect", "message", "changed", "shelf"),
    [
        (
            "en",
            "path escapes the home root",
            "this stage did not say what it expected to find, so it was refused. Refresh the panel "
            "and try again.",
            "a commit message is required",
            "the file changed on disk while you were editing — nothing was saved and your edits "
            "are kept",
            "unknown mission",
        ),
        (
            "de",
            "der Pfad liegt außerhalb des Home-Verzeichnisses",
            "dieses Stagen hat nicht gesagt, was es vorzufinden erwartet, deshalb wurde es "
            "abgelehnt. Lade das Fenster neu und versuch es noch einmal.",
            "eine Commit-Nachricht ist erforderlich",
            "die Datei hat sich auf der Festplatte geändert, während du sie bearbeitet hast – "
            "nichts wurde gespeichert, deine Änderungen bleiben erhalten",
            "unbekannte Mission",
        ),
    ],
)
def test_file_and_git_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, escapes, expect, message, changed, shelf
):
    import subprocess

    from agent_sessions.routes import files as files_routes

    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    repo = tmp_home / "r"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    (repo / "a.txt").write_text("x")
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.get("/api/files/read", params={"path": "/etc/passwd"}, headers=h)
    assert r.status_code == 403 and r.json() == {"detail": escapes}, r.text
    assert r.headers["cache-control"] == "no-store"
    # A raw refusal keeps its own headers (`file-raw.md`): the sandbox CSP and no-store.
    r = c.get("/api/files/raw", params={"path": "/etc/passwd"}, headers=h)
    assert r.status_code == 403 and r.json() == {"detail": escapes}, r.text
    for k, v in files_routes._RAW_HEADERS.items():
        assert r.headers[k] == v, k
    r = c.post("/api/git/stage", json={"path": str(repo), "paths": ["a.txt"]}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": expect}, r.text
    r = c.post("/api/git/commit", json={"path": str(repo), "message": ""}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": message}, r.text
    # The editor's refusal keeps its structured fields beside the sentence.
    r = c.post(
        "/api/files/write",
        json={"path": str(repo / "a.txt"), "content": "y", "expect": "0" * 64},
        headers=h,
    )
    assert r.status_code == 409 and r.json()["detail"] == changed, r.text
    assert r.json()["reason"] == "changed" and r.json()["version"]
    r = c.get("/api/missions/msn_" + "0" * 32 + "/shelf", headers=h)
    assert r.status_code == 404 and r.json() == {"detail": shelf}, r.text


# ---- federation, rooms and shares (#2614 L2 F) -----------------------------------------------


def _render(mid: str, lang: str, **values) -> str:
    return view_text.render(view_text.msg(mid, **values), lang)


@pytest.mark.parametrize("lang", ["en", "de"])
def test_federation_room_and_share_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang
):
    from agent_sessions import brand

    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    product = brand.current().name
    r = c.post("/api/federation/pairings", json=[], headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {
        "detail": _render("errorsFederation.route.requestBodyJsonObject", lang),
        "code": "invalid",
    }
    # The refusal code is the wire's and stays a code; the sentence names the product.
    r = c.post("/api/federation/pairings", json={"invite": "garbage"}, headers=h)
    assert r.status_code == 422 and r.json()["code"] == "bad_invite", r.text
    assert r.json()["detail"] == _render(
        "errorsFederation.pairing.notAnInvite", lang, product=product
    )
    r = c.post("/api/repos", json={}, headers=h)
    assert r.status_code == 422 and r.json()["code"] == "repository_name", r.text
    assert r.json()["detail"] == _render("errorsShares.repo.repositoryName", lang)
    r = c.post("/api/share/export", json={"items": [], "include_secrets": True}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {"detail": _render("errorsShares.bundleRoute.exportNeverAddsSecret", lang)}
    r = c.post("/api/artifacts/" + "a" * 32 + "/share", json={"bogus": 1}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {
        "detail": _render("errorsShares.artifacts.unknownOption", lang, option="bogus")
    }
    english = (
        "request body must be a JSON object",
        f"this is not a {product} pairing invite",
        "the export never adds a secret variable's stored value; it travels as its definition",
        "unknown option: bogus",
    )
    if lang == "en":
        assert _render("errorsFederation.route.requestBodyJsonObject", lang) == english[0]
    else:
        assert not {_render("errorsFederation.route.requestBodyJsonObject", lang)} & set(english)


def _room_link(c, h) -> tuple[str, dict]:
    rid = c.post("/api/rooms", json={"title": "Checkout"}, headers=h).json()["id"]
    r = c.post("/api/shares", json={"room_id": rid, "mode": "send", "accept_risk": True}, headers=h)
    assert r.status_code == 201, r.text
    return rid, r.json()


def test_a_public_refusal_is_the_same_english_in_every_language(auth_cfg, tmp_home, monkeypatch):
    # A visitor's page is not the operator's SPA: what a public path refuses stays the English it
    # always was, whatever the operator's or the visitor's language (`public-shares.md`).
    import re

    bodies = set()
    for operator in ("en", "de"):
        monkeypatch.setattr(i18n, "effective_language", lambda lang=operator: lang)
        c = _client(auth_cfg)
        h = _login(c, auth_cfg)
        _rid, made = _room_link(c, h)
        token = re.search(r"/p/([A-Za-z0-9_-]+)$", made["url"]).group(1)
        for visitor in ("en", "de"):
            v = TestClient(c.app, base_url="https://testserver")
            v.headers.update({"Origin": auth_cfg.origin, "Accept-Language": visitor})
            r = v.post("/api/public/unlock", json={"token": token, "name": "Ada"})
            assert r.status_code == 200, r.text
            v.headers["X-CSRF-Token"] = r.json()["csrf"]
            r = v.post("/api/public/room/messages", json={"text": "hi", "to": ["nobody"]})
            assert r.status_code == 409, r.text
            bodies.add(r.content)
            r = v.post("/api/public/room/messages", json={"text": ""})
            assert r.status_code == 422, r.text
            bodies.add(r.content)
        # The operator's own refusal of a room reads in the operator's language.
        r = c.post("/api/rooms", json={}, headers=h)
        assert r.status_code == 422
        assert r.json()["detail"] == _render("errorsShares.rooms.roomNeedsTitle", operator)
    assert bodies == {
        b'{"detail":"a bot picked in To is not in this room any more"}',
        json.dumps(
            {"detail": EN["errorsShares.rooms.messageNeedsText"]}, separators=(",", ":")
        ).encode(),
    }, bodies


@pytest.mark.parametrize("lang", ["en", "de"])
def test_a_public_links_not_found_is_one_answer_whatever_the_reason(
    auth_cfg, tmp_home, monkeypatch, lang
):
    # Unknown, revoked or never a token: one answer, so a visitor learns nothing about why.
    import re

    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    _rid, made = _room_link(c, h)
    token = re.search(r"/p/([A-Za-z0-9_-]+)$", made["url"]).group(1)
    assert c.delete(f"/api/shares/{made['share']['share_id']}", headers=h).status_code == 200
    v = TestClient(c.app, base_url="https://testserver")
    v.headers.update({"Origin": auth_cfg.origin, "Accept-Language": lang})
    bodies = set()
    for body in ({"token": token}, {"token": "x" * 43}, {"token": 7}, {}):
        r = v.post("/api/public/unlock", json=body)
        assert r.status_code == 404, (body, r.text)
        bodies.add(r.content)
    assert len(bodies) == 1, bodies


@pytest.mark.parametrize("lang", ["en", "de"])
def test_no_grant_is_one_answer_whatever_the_reason(auth_cfg, tmp_home, monkeypatch, lang):
    # The owner says `no_grant` for every refusal (`federation.md`); the operator's page shows
    # one sentence for it, the same for a malformed address and for the peer's own `no_grant`.
    from agent_sessions.federation import remote, sharing
    from agent_sessions.routes import federation as fed_routes

    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    bodies = set()
    for path in (
        "/api/federation/remote/not-a-peer/not-a-grant/snapshot",
        "/api/federation/remote/not-a-peer/not-a-grant/events",
        "/api/federation/remote/not-a-peer/not-a-grant/history",
    ):
        r = c.get(path, headers=h)
        assert r.status_code == 404, (path, r.text)
        bodies.add(r.content)
    token = view_text.LANG.set(lang)
    try:
        answer = fed_routes._error(fed_routes._read_error(remote.ReadError(sharing.NO_GRANT)))
    finally:
        view_text.LANG.reset(token)
    assert answer.status_code == 404
    bodies.add(answer.body)
    assert len(bodies) == 1, bodies
    assert json.loads(bodies.pop())["code"] == "no_grant"


def test_the_wire_carries_codes_never_our_sentences():
    # What crosses `/ws/fed` is a code (`no_grant`, `unavailable`, …): no verb answer names a
    # message of ours, so a peer's reading never depends on this instance's language.
    for f in sorted((SRC / "federation").glob("*.py")):
        for node in ast.walk(ast.parse(f.read_text("utf-8"))):
            if not isinstance(node, ast.Call):
                continue
            name = getattr(node.func, "attr", None) or getattr(node.func, "id", None)
            if name in ("VerbError", "BadArgs", "HandshakeRefused"):
                for arg in [*node.args, *(k.value for k in node.keywords)]:
                    calls = {
                        getattr(n.func, "id", None) or getattr(n.func, "attr", None)
                        for n in ast.walk(arg)
                        if isinstance(n, ast.Call)
                    }
                    assert not calls & {"said", "said_with", "said_around", "msg", "of"}, (
                        f.name,
                        node.lineno,
                    )


def test_a_peers_words_stay_its_own_even_when_they_read_like_ours():
    # What a paired instance wrote arrives as JSON: plain text, never a message of ours, so the
    # reader's language never touches it, even where it is exactly one of our sentences.
    ours = said("unknown peer", "errorsFederation.common.unknownPeer")
    assert isinstance(ours, Msg)
    payload = {
        "detail": ours,
        "untrusted_title": "unknown peer",
        "items": [{"untrusted_name": "the share ended", "note": "the share expired"}],
    }
    got = view_text.localize(payload, "de")
    assert got["detail"] == DE["errorsFederation.common.unknownPeer"] != "unknown peer"
    assert got["untrusted_title"] == "unknown peer"
    assert got["items"] == [{"untrusted_name": "the share ended", "note": "the share expired"}]
    wire = json.loads(json.dumps(payload))  # what crosses the wire: our sentence as English
    assert wire["detail"] == "unknown peer"
    assert view_text.localize(wire, "de") == wire
    # A peer's text raised inside one of our exceptions stays its own words too.
    assert type(error_text.of(ValueError("the share ended"))) is str


def test_a_words_table_reads_each_code_as_its_message():
    from agent_sessions import brand, repo_store
    from agent_sessions.federation import repo_outbox, repo_remote
    from agent_sessions.routes import federation as fed_routes
    from agent_sessions.routes import federation_rooms as fed_rooms
    from agent_sessions.sharebundle import service as bundle_service

    tables = (
        repo_store.WORDS,
        repo_outbox.WORDS,
        repo_remote.COPY_WORDS,
        fed_routes._READ_DETAIL,
        fed_rooms._ROOM_DETAIL,
        fed_rooms._BOT_DETAIL,
        bundle_service._STALE,
    )
    for words in tables:
        assert isinstance(words, error_text.Words)
        for code in words:
            text = words[code]
            assert isinstance(text, Msg), (words.prefix, code)
            assert str.__str__(text) == brand.named(words.english(code))
            assert words.id(code) in EN and words.id(code) in DE
            assert view_text.render(text, "de") != str.__str__(text)
        assert words.get("not a code") is None
    assert repo_store.WORDS.id("unknown_repository") == "errorsShares.repo.unknownRepository"


@pytest.mark.parametrize(
    ("endpoint", "battlelab"),
    [
        (None, True),  # BattleLab's own relay
        ("https://relay.northwind.example", False),  # the brand's own
        ("off", False),  # a renamed instance without one
    ],
)
def test_the_relay_is_battlelab_s_by_name_only_when_it_is_in_every_language(
    monkeypatch, endpoint, battlelab
):
    """#2551 W6 (c.171984): the three relay refusals pick their words by whose relay it is, in
    German too. A brand's own relay, or none, never reads as BattleLab's."""
    from agent_sessions import artifact_relay, brand

    def fake(key, b=None):
        assert key == "relay"
        if endpoint == "off":
            raise brand.ServiceOff("relay")
        return endpoint

    monkeypatch.setattr(brand, "endpoint", fake)
    for code in ("refused", "no_relay", "artifacts_unavailable"):
        said_ = artifact_relay.RelayRefused(code).reason
        shown = {lang: str(view_text.render(said_, lang)) for lang in ("en", "de")}
        assert shown["de"] != shown["en"], (code, shown)  # ours, not English kept as a fallback
        for lang, text in shown.items():
            assert ("BattleLab" in text) is battlelab, (code, lang, text)
            assert "elay" in text, (code, lang, text)


# ---- missions (#2614 L2 F) -------------------------------------------------------------------

_MID = "msn_" + "0" * 32


@pytest.mark.parametrize("lang", ["en", "de"])
def test_mission_routes_answer_in_the_operators_language(auth_cfg, tmp_home, monkeypatch, lang):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/missions", json={"cwd": "/x"}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {"detail": _render("errorsMissions.route.cwdResolvedProjectServer", lang)}
    r = c.get("/api/missions/zz", headers=h)
    assert r.status_code == 404 and r.json() == {
        "detail": _render("errorsMissions.store.badMissionId", lang)
    }
    r = c.post(f"/api/missions/{_MID}/steps/pause", json={"interrupt": "yes"}, headers=h)
    assert r.status_code == 422 and r.json() == {
        "detail": _render("errorsMissions.routeSteps.interruptTrueFalse", lang)
    }
    # A closed code stays the code it was; only the sentence beside it (and in its reasons) is
    # in the reader's language.
    r = c.post(f"/api/missions/{_MID}/plan/approve", json={}, headers=h)
    text = _render(
        "errorsMissions.approval.takesExactly",
        lang,
        what="approve",
        list="digest, operation_id, revision",
    )
    assert r.status_code == 422, r.text
    assert r.json() == {
        "detail": text,
        "code": "invalid_request",
        "reasons": [{"code": "invalid_request", "text": text}],
    }
    r = c.post(f"/api/missions/{_MID}/plan/ops", json={}, headers=h)
    assert r.status_code == 422 and r.json()["code"] == "invalid_request", r.text
    assert r.json()["detail"] == _render(
        "errorsMissions.team.opOne", lang, list="assemble, assign, set_override, clear_override"
    )
    r = c.post("/api/pulse/orchestrate", headers=h)
    assert r.status_code == 409, r.text
    assert r.json() == {
        "detail": _render("errorsMissions.route.aiEndpointConfigured", lang),
        "configured": False,
    }
    english = (
        "cwd is resolved from the project server-side and is not accepted here",
        "bad mission id",
        "interrupt is true or false",
        "AI endpoint is not configured",
    )
    shown = {
        _render(m, lang)
        for m in (
            "errorsMissions.route.cwdResolvedProjectServer",
            "errorsMissions.store.badMissionId",
            "errorsMissions.routeSteps.interruptTrueFalse",
            "errorsMissions.route.aiEndpointConfigured",
        )
    }
    assert (shown == set(english)) if lang == "en" else not (shown & set(english))


def test_hq_reads_a_mission_refusal_in_english(tmp_home, monkeypatch):
    """What HQ's model reads stays English byte for byte, whatever the operator's language: its
    tool result quotes the refusal as text (`str`), never through a route's rendering."""
    from agent_sessions import ask_mission
    from agent_sessions.ask_operations import Refused

    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    token = view_text.LANG.set("de")
    try:
        with pytest.raises(Refused) as got:
            ask_mission.check_flow("p1", None, {})
    finally:
        view_text.LANG.reset(token)
    assert str(got.value) == "refused: flow_id is required. Nothing was written"
    assert type(str(got.value)) is str


def test_a_streamed_turns_error_line_is_in_the_readers_language():
    """The stream's one last line carries the same refusal `/message` answers with, in the
    request's language read when the stream started; English by default (in-process)."""
    import asyncio

    from agent_sessions import missions
    from agent_sessions.routes import missions as mroutes

    async def lines(lang=None):
        async def refuse():
            raise missions.MissionError(
                said("message is required", "errorsMissions.route.messageRequired"), status=422
            )

        task = asyncio.ensure_future(refuse())
        queue: asyncio.Queue = asyncio.Queue()
        args = (task, queue) if lang is None else (task, queue, lang)
        return [json.loads(ln) async for ln in mroutes._watch_turn(*args)]

    for lang in (None, "en", "de"):
        got = asyncio.run(lines(lang))
        assert got == [
            {
                "type": "error",
                "status": 422,
                "detail": _render("errorsMissions.route.messageRequired", lang or "en"),
            }
        ], (lang, got)
    assert asyncio.run(lines("de"))[0]["detail"] != "message is required"


def test_the_team_refusals_that_say_nothing_was_written_say_so_as_data():
    """`MissionTeamCard` adds "Nothing was written." unless the refusal says it already. It reads
    that from ``says_nothing_written`` (#2940), so these sentences are messages like the rest; no
    English constant saying it is left outside a message."""
    said_it = 0
    for name in ("mission_team.py", "routes/missions.py"):
        tree = ast.parse((SRC / name).read_text("utf-8"))
        wrapped = {
            id(n)
            for call in ast.walk(tree)
            if isinstance(call, ast.Call) and getattr(call.func, "id", None) == "said"
            for n in ast.walk(call.args[0])
        }
        found = [
            n
            for n in ast.walk(tree)
            if isinstance(n, ast.Constant)
            and isinstance(n.value, str)
            and "nothing was written" in n.value.lower()
            and not n.value.lstrip().startswith(("`", "#"))
            and len(n.value) < 200
        ]
        said_it += len([n for n in found if id(n) in wrapped])
        flagged = sum(
            isinstance(k, ast.keyword) and k.arg == "says_nothing_written" for k in ast.walk(tree)
        )
        assert flagged >= (1 if name.startswith("routes") else 2), name
    assert said_it >= 3
    for mid in (
        "errorsMissionsTeam.assemble.tooLarge",
        "errorsMissionsTeam.assemble.nothingAssignable",
        "errorsMissionsTeam.route.teamChanged",
    ):
        assert "nothing was written" in EN[mid].lower() and "nichts geschrieben" in DE[mid], mid


# ---- playbooks and the gallery (#2614 L2 F) ----------------------------------------------------


@pytest.mark.parametrize("lang", ["en", "de"])
def test_playbook_and_gallery_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/playbooks", json={}, headers=h)
    assert r.status_code == 422, r.text
    create = view_text.msg("errorsPlaybooks.request.create")
    assert r.json() == {
        "detail": _render("errorsPlaybooks.request.needs", lang, what=create, list="files")
    }
    # A bundle's own path is a plain value; the validator's sentence nests in the field's frame.
    r = c.post("/api/playbooks", json={"files": {"../x": "a"}}, headers=h)
    assert r.status_code == 422, r.text
    reason = view_text.msg("errorsPlaybookFormat.tree.pathSegmentAllowed", seg="'..'")
    assert r.json() == {
        "detail": _render("errorsPlaybookFormat.field.at", lang, field="../x", reason=reason)
    }
    r = c.post("/api/playbooks", content=b"{", headers={**h, "Content-Type": "application/json"})
    assert r.status_code == 422 and r.json() == {
        "detail": _render("errorsAutomations.route.bodyNotJson", lang)
    }
    r = c.post("/api/gallery/import", json={}, headers=h)
    assert r.status_code == 422 and r.json() == {
        "detail": _render("errorsGallery.route.unexpectedMissingGalleryRequest", lang)
    }
    english = (
        "create needs files",
        "../x: path segment '..' is not allowed",
        "Unexpected or missing gallery request fields.",
    )
    shown = {
        _render("errorsPlaybooks.request.needs", lang, what=create, list="files"),
        _render("errorsPlaybookFormat.field.at", lang, field="../x", reason=reason),
        _render("errorsGallery.route.unexpectedMissingGalleryRequest", lang),
    }
    assert (shown == set(english)) if lang == "en" else not (shown & set(english))


def test_hq_reads_a_playbook_refusal_in_english(tmp_home, monkeypatch):
    """HQ's library tools quote a playbook's or a skill's refusal as text (`str`), never through
    a route's rendering, so its model reads English whatever the operator's language."""
    from agent_sessions import ask_library

    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    token = view_text.LANG.set("de")
    try:
        with pytest.raises(ask_library.Refused) as got:
            ask_library._validate_playbook({"../x": "a"})
        with pytest.raises(ask_library.Refused) as empty:
            ask_library._validate_playbook({})
        with pytest.raises(ask_library.Refused) as skill:
            ask_library._validate_skill({})
    finally:
        view_text.LANG.reset(token)
    assert str(got.value) == "the playbook is not valid: ../x: path segment '..' is not allowed"
    assert (
        str(empty.value) == "the playbook is not valid: files is a non-empty object of path → file"
    )
    assert str(skill.value) == "the skill is not valid: Expected between 1 and 64 skill files."
    assert {type(str(e.value)) for e in (got, empty, skill)} == {str}


def test_a_playbook_format_error_reads_exactly_as_before():
    """`PlaybookFormatError` keeps the manifest's ``"<field>: <reason>"`` text, field and reason;
    only a reason of ours makes it a message, and a plain one stays the plain text."""
    from agent_sessions.playbooks.errors import PlaybookFormatError

    ours = said("is a FIFO", "errorsPlaybookFormat.tree.fifo")
    e = PlaybookFormatError("notes/a.md", ours)
    assert str(e) == "notes/a.md: is a FIFO" and e.field == "notes/a.md" and e.reason == ours
    shown = error_text.of(e)
    assert isinstance(shown, Msg) and view_text.render(shown, "de") != "notes/a.md: is a FIFO"
    assert "notes/a.md" in view_text.render(shown, "de")  # the editor finds the file in the text
    plain = PlaybookFormatError("notes/a.md", "is odd")
    assert str(plain) == "notes/a.md: is odd" and not isinstance(error_text.of(plain), Msg)
    bare = PlaybookFormatError("", ours)
    assert str(bare) == "is a FIFO" and error_text.of(bare) is ours


def test_a_signed_in_clone_keeps_its_message_only_when_nothing_was_cleaned():
    """A refusal of ours keeps its message through `_redacted` only while the token is in none of
    its text; git's own words while a token was in play are the fixed, withheld sentence."""
    from agent_sessions.playbooks import repo_git, store

    token = "s3cr3t-token-value"
    ours = said(
        "the destination folder is not yours", "errorsPlaybooks.repoGit.destinationFolderYours"
    )
    kept = repo_git._redacted(store.StoreError(ours, status=409), token)
    assert kept.detail is ours and kept.extra["kind"] == "other"
    leaked = store.StoreError(f"bad {token}", status=409)
    assert token not in repo_git._redacted(leaked, token).detail
    git = store.StoreError("fatal: Authentication failed for x", status=409)
    git.from_git_output = True
    withheld = repo_git._redacted(git, token)
    assert withheld.detail == "the repository refused the sign-in"
    assert isinstance(withheld.detail, Msg) and withheld.extra["kind"] == "auth"


# ---- API sessions, chat, memory, clusters and the profile (#2614 L2 F) ----------------------


@pytest.mark.parametrize("lang", ["en", "de"])
def test_api_session_chat_memory_and_cluster_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.get("/api/structured/sessions/not-a-key")
    assert r.status_code == 404, r.text
    assert r.json() == {
        "detail": _render("errorsApiSessions.structured.suchStructuredSession", lang)
    }
    r = c.post("/api/memory-search", json={}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {"detail": _render("errorsMemory.service.queryCharacters", lang)}
    r = c.patch("/api/clusters/nope", json={"title": "x"}, headers=h)
    assert r.status_code == 404, r.text
    assert r.json() == {"detail": _render("errorsChat.clusters.clusterNotHere", lang)}
    r = c.post("/api/profile/avatar", files={"file": ("a.png", b"", "image/png")}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {"detail": _render("errorsChat.profile.emptyImage", lang)}
    english = {
        "no such structured session",
        "query must be 1–200 characters",
        "that cluster isn't here",
        "empty image",
    }
    shown = {
        _render(m, lang)
        for m in (
            "errorsApiSessions.structured.suchStructuredSession",
            "errorsMemory.service.queryCharacters",
            "errorsChat.clusters.clusterNotHere",
            "errorsChat.profile.emptyImage",
        )
    }
    assert (shown == english) if lang == "en" else not (shown & english)


def test_hq_s_drive_requests_read_english(auth_cfg, tmp_home, monkeypatch):
    """HQ reaches an API session only in-process (#2397): every refusal it gets back, the route's
    own and a nested one, is English whatever the operator's language, and its words are stored
    on HQ's card as they are."""
    from agent_sessions.routes import structured as routes_structured

    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    inner = c.app

    async def marked(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, asgi_call.IN_PROCESS: True}
        await inner(scope, receive, send)

    hq = TestClient(marked, base_url="https://testserver", cookies=c.cookies)
    body = {"operation_id": "00000000-0000-4000-8000-000000000000", "text": "hi"}
    r = hq.post("/api/structured/sessions/claude-api:x/turns", json=body, headers=h)
    assert r.status_code == 403, r.text
    assert r.json() == {"detail": "HQ reaches an API session only through a drive request"}
    # A drive refusal nests the runtime's sentence; in-process, both are English.
    from starlette.requests import Request

    request = Request({"type": "http", "path": "/x", "headers": [], asgi_call.IN_PROCESS: True})
    why = said("HQ already drives this session", "errorsApiSessions.driver.hqAlreadyDrives")
    out = json.loads(routes_structured._refused(request, why, grant=False).body)
    assert out == {"detail": "not sent: HQ already drives this session", "reason": "driver"}
    # The Commander's own request reads the same refusal in their language.
    mine = Request({"type": "http", "path": "/x", "headers": []})
    out = json.loads(routes_structured._refused(mine, why, grant=False).body)
    assert out["detail"] == _render("errorsApiSessions.route.notSent", "de", reason=why)
    assert out["detail"] != "not sent: HQ already drives this session"
    assert out["reason"] == "driver"


def test_agent_facing_memory_and_edit_refusals_stay_english():
    """The memory tool, HQ and the chat agent's tool results read a refusal as `str(exc)`:
    plain English whatever the request's language; only a route renders it."""
    from agent_sessions import chat_edits, memory, memory_settings

    token = view_text.LANG.set("de")
    try:
        with pytest.raises(memory.MemoryStoreError) as got:
            memory_settings._patch({}, "not a patch")
        with pytest.raises(chat_edits.FsError) as edit:
            chat_edits._path(Path("/nonexistent"), "s", "../x")
    finally:
        view_text.LANG.reset(token)
    for exc, english in (
        (got.value, "send base_url, model and optional api_key"),
        (edit.value, "invalid proposal id"),
    ):
        assert str(exc) == english and type(str(exc)) is str
        assert isinstance(error_text.of(exc), Msg)
        assert view_text.render(error_text.of(exc), "de") != english


def test_the_refusals_the_pane_acts_on_carry_their_class_as_data():
    """The pane reads a record's error class from ``cause`` and a chat conflict from ``code``
    (#2942), never from the words, so those sentences are messages like the rest."""
    src = (SRC / "native_runtime.py").read_text("utf-8")
    assert "errorsApiSessions.runtime.recordUnwritable" in src and "cause=cause" in src
    chat = (SRC / "chat_runtime.py").read_text("utf-8")
    for mid in (
        "inFlight",
        "inFlightElsewhere",
        "alreadyDone",
        "awaitingDecision",
        "awaitingReply",
    ):
        assert f'"errorsChat.runtime.{mid}"' in chat, mid
    assert "Kept English" not in chat
    for cause, words in (
        ("disk_full", "disk full"),
        ("io_error", "I/O error"),
        ("other", "write failed"),
    ):
        values = {"cause": cause, "product": "BattleLab"}
        english = i18n.t("en", "errorsApiSessions.runtime.recordUnwritable", values)
        assert (
            english == f"BattleLab couldn't write this session's record ({words}); nothing was sent"
        )
        assert i18n.t("de", "errorsApiSessions.runtime.recordUnwritable", values) != english


# ---- connectors, voice, AI review and HQ's settings (#2614 L2 F) ------------------------------


@pytest.mark.parametrize("lang", ["en", "de"])
def test_connector_voice_ai_review_and_hq_settings_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    monkeypatch.setenv("AGENT_SESSIONS_CONNECTORS_STORE", str(tmp_home / "connectors.json"))
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/connectors/instances", json={}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {
        "detail": _render("errorsConnectors.route.sendExactlyManifestId", lang),
        "code": "bad_body",
    }
    r = c.post("/api/connectors/instances", json={"manifest_id": "nope"}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {
        "detail": _render("errorsConnectors.store.suchConnectorCatalog", lang),
        "code": "unknown_manifest",
    }
    r = c.post("/api/voice/settings", json={"bogus": 1}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {
        "detail": _render("errorsAgents.chat.unknownFields", lang, fields="['bogus']")
    }
    r = c.get("/api/ai-review/models")
    assert r.status_code == 400, r.text
    assert r.json() == {"detail": _render("errorsAiReview.review.aiReviewEndpointConfigured", lang)}
    r = c.put("/api/hq/authority", json={"revision": 0}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {"detail": _render("errorsHqSettings.authority.sendOnePresetClasses", lang)}
    r = c.put("/api/hq/safeguards", json={"revision": 0}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json() == {
        "detail": _render("errorsHqSettings.safeguards.sendRevisionLimitsAsk", lang)
    }
    english = {
        "send exactly {manifest_id}",
        "no such connector in the catalog",
        "unknown fields: ['bogus']",
        "AI review endpoint is not configured",
        "send one of preset, classes, untrusted or mode",
        "send revision with limits or ask_before",
    }
    shown = {
        _render("errorsConnectors.route.sendExactlyManifestId", lang),
        _render("errorsConnectors.store.suchConnectorCatalog", lang),
        _render("errorsAgents.chat.unknownFields", lang, fields="['bogus']"),
        _render("errorsAiReview.review.aiReviewEndpointConfigured", lang),
        _render("errorsHqSettings.authority.sendOnePresetClasses", lang),
        _render("errorsHqSettings.safeguards.sendRevisionLimitsAsk", lang),
    }
    assert (shown == english) if lang == "en" else not (shown & english)


def test_hq_reads_connector_and_settings_refusals_in_english(auth_cfg, tmp_home, monkeypatch):
    """HQ's in-process requests read every refusal in English whatever the operator's language,
    and what reaches its model (a connector tool's refusal, a review failure) is plain text."""
    from agent_sessions import connector_http, review
    from agent_sessions.connectors import hq as connector_hq
    from agent_sessions.connectors import store as connector_store

    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    monkeypatch.setenv("AGENT_SESSIONS_CONNECTORS_STORE", str(tmp_home / "connectors.json"))
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    inner = c.app

    async def marked(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, asgi_call.IN_PROCESS: True}
        await inner(scope, receive, send)

    hq = TestClient(marked, base_url="https://testserver", cookies=c.cookies)
    r = hq.post("/api/connectors/instances", json={"manifest_id": "nope"}, headers=h)
    assert r.json() == {"detail": "no such connector in the catalog", "code": "unknown_manifest"}
    r = hq.post("/api/voice/settings", json={"bogus": 1}, headers=h)
    assert r.json() == {"detail": "unknown fields: ['bogus']"}
    r = hq.get("/api/ai-review/models")
    assert r.json() == {"detail": "AI review endpoint is not configured"}
    r = hq.put("/api/hq/authority", json={"revision": 0}, headers=h)
    assert r.status_code == 403  # HQ never writes its own Authority; refused in English
    assert r.json()["detail"].isascii()
    # A connector tool's refusal: our message inside, plain English text for the model.
    e = connector_http.ConnectorError(
        "failed",
        said("h answered 500", "errorsConnectors.http.answered", host="h", status="500"),
    )
    assert view_text._ours(e.detail)
    refused = connector_hq._error(e)
    assert type(refused.args[0]) is str
    assert str(refused) == "the connector could not read that: h answered 500"
    try:
        connector_store.normalize_origin("ftp://x")
    except connector_store.Refused as exc:
        assert str(exc) == "origin must be an http(s) origin"
        assert view_text.render(error_text.of(exc), "de") != str(exc)
    err = review._transport_error(review.httpx.ConnectError("x"), {}, subject="the endpoint")
    assert str(err) == "the endpoint unreachable"
    assert f"{err}" == "the endpoint unreachable" and type(f"{err}") is str


# ---- HQ's own refusals and the connector adapters' (#2614 L2 F) -------------------------------


@pytest.mark.parametrize("lang", ["en", "de"])
def test_hq_routes_answer_in_the_operators_language(auth_cfg, tmp_home, monkeypatch, lang):
    import uuid

    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/ask/conversations", headers=h)
    assert r.status_code == 201, r.text
    cid = r.json()["id"]
    # No AI endpoint: the turn is refused, its flag kept beside the words.
    r = c.post(
        f"/api/ask/conversations/{cid}/message",
        json={"turn_id": str(uuid.uuid4()), "text": "hello"},
        headers=h,
    )
    assert r.status_code == 409, r.text
    assert r.json() == {
        "detail": _render("errorsMissions.route.aiEndpointConfigured", lang),
        "configured": False,
    }
    r = c.post(
        f"/api/ask/conversations/{cid}/attachments",
        content=b"x",
        headers={**h, "Content-Type": "text/plain"},
    )
    assert r.status_code == 422, r.text
    assert r.json() == {"detail": _render("errorsHq.upload.notMultipart", lang)}
    pid = "0" * 32
    r = c.post(f"/api/ask/proposals/{pid}/decide", json={"decision": "dismiss"}, headers=h)
    assert r.status_code == 404, r.text
    assert r.json() == {"detail": _render("errorsChat.edits.suchProposal", lang)}
    r = c.post(f"/api/ask/proposals/{pid}/undo", headers=h)
    assert r.status_code == 404, r.text
    assert r.json() == {"detail": _render("errorsChat.edits.suchProposal", lang)}
    r = c.delete("/api/hq/followups/fu_0123456789ab", headers=h)
    assert r.status_code == 404, r.text
    assert r.json() == {"detail": _render("errorsHq.followups.noSuch", lang)}
    r = c.post("/api/memory/hq/notes", json={"bogus": 1}, headers=h)
    assert r.status_code == 422, r.text
    assert r.json()["detail"] == _render("errorsHq.learning.sendFields", lang)
    english = {
        "AI endpoint is not configured",
        "this route takes a multipart upload",
        "no such proposal",
        "no such follow-up",
        "send title, body and type",
    }
    shown = {
        _render("errorsMissions.route.aiEndpointConfigured", lang),
        _render("errorsHq.upload.notMultipart", lang),
        _render("errorsChat.edits.suchProposal", lang),
        _render("errorsHq.followups.noSuch", lang),
        _render("errorsHq.learning.sendFields", lang),
    }
    assert (shown == english) if lang == "en" else not (shown & english)


def test_hq_reads_its_own_refusals_in_english(auth_cfg, tmp_home, monkeypatch):
    """HQ's in-process requests read every refusal in English whatever the operator's language,
    and what its model, a call and the inbound messenger read of a refusal is plain English."""
    import uuid

    from agent_sessions import ask_attachments, ask_orchestrator, ask_store

    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    inner = c.app

    async def marked(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, asgi_call.IN_PROCESS: True}
        await inner(scope, receive, send)

    hq = TestClient(marked, base_url="https://testserver", cookies=c.cookies)
    cid = c.post("/api/ask/conversations", headers=h).json()["id"]
    r = hq.post(
        f"/api/ask/conversations/{cid}/message",
        json={"turn_id": str(uuid.uuid4()), "text": "hello"},
        headers=h,
    )
    assert r.json() == {"detail": "AI endpoint is not configured", "configured": False}
    r = hq.post(f"/api/ask/proposals/{'0' * 32}/decide", json={"decision": "dismiss"}, headers=h)
    assert r.json() == {"detail": "no such proposal"}
    r = hq.post(f"/api/ask/proposals/{'0' * 32}/undo", headers=h)
    assert r.status_code == 403
    assert r.json() == {"detail": "only you can undo what HQ did"}
    # A refusal is our message as an exception, and the very same English as text: what a tool
    # result, the voice view, hq_inbound's stored `why` and a stored record read.
    e = ask_orchestrator.TurnError(
        409, said("that turn is still running in another process", "errorsHq.turn.runningElsewhere")
    )
    assert view_text._ours(e.detail)
    assert "another process" in e.detail  # hq_inbound's own check still reads it
    assert type(e.detail[:200]) is str and e.detail[:200] == str(e)
    refused = ask_attachments.AttachmentRefused(
        said("that file is gone", "errorsHq.attachments.fileGone"), status=404
    )
    tool = f"refused: {refused.detail}"
    assert type(tool) is str and tool == "refused: that file is gone"
    assert (
        json.dumps({"why": e.detail}) == '{"why": "that turn is still running in another process"}'
    )
    busy = ask_store.ConversationBusy(
        said("HQ is still answering in this conversation", "errorsHq.store.stillAnswering")
    )
    assert str(busy) == "HQ is still answering in this conversation"
    assert view_text.render(error_text.of(busy), "de") != str(busy)


def test_connector_adapter_words_are_ours_in_both_languages():
    from agent_sessions import brand, connector_imap, connector_smtp

    for words in (connector_imap._WORDS, connector_smtp._WORDS):
        assert isinstance(words, error_text.Words)
        for code in words:
            text = words[code]
            assert isinstance(text, Msg), (words.prefix, code)
            assert str.__str__(text) == brand.named(words.english(code))
            assert words.id(code) in EN and words.id(code) in DE
            assert view_text.render(text, "de") != str.__str__(text)
    # HQ's folder gate is the model's alone: not in the operator's table, its English as was.
    assert "folder_off" not in connector_imap._WORDS
    assert connector_smtp._detail("not a code") is None
    assert str(connector_smtp._detail("no_auth")) == brand.named(connector_smtp._DETAILS["no_auth"])
