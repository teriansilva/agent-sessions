"""A specialist's scope (#2715): validated on save, part of the immutable version, compiled into
its agent's flags at every launch seam, and refused (fail closed) where the agent can't enforce it.

Launch-path tests live beside each seam's own harness: the terminal LAUNCH and relaunch in
`test_specialist_launch.py`, the unattended dispatch in `test_headless_dispatch.py`, the API
create and every later generation (which mission steps and webhook sessions ride) in
`test_specialist_launch_api.py`. This file pins the rules they share.
"""

from __future__ import annotations

import json
import sys
from types import SimpleNamespace

import pytest

from agent_sessions import (
    agent_tools,
    mcp_registry,
    native_protocol,
    native_worker,
    specialist_launch,
    specialist_scope,
    specialists,
)
from agent_sessions import specialists_store as store

SCOPE = {"mcp_servers": ["battlelab_hq"], "tools": {"allow": ["file_read"]}}


def _body(**over):
    b = {
        "title": "Reviewer",
        "summary": "",
        "skills": [],
        "engine": "claude",
        "model": "default",
        "effort": None,
        "capacity": 2,
    }
    b.update(over)
    return b


# ---- shape ---------------------------------------------------------------------------------------


def test_the_shape_is_canonical_and_an_empty_scope_is_none():
    assert specialist_scope.check(None) is None
    assert specialist_scope.check({}) is None
    got = specialist_scope.check(
        {
            "mcp_servers": ["zeta", "battlelab_hq", "battlelab_skills"],
            "tools": {"deny": ["web", "shell"]},
        }
    )
    # Sorted, the always-carried skills tool dropped, classes in their own order.
    assert got == {"mcp_servers": ["battlelab_hq", "zeta"], "tools": {"deny": ["shell", "web"]}}
    assert specialist_scope.check({"mcp_servers": []}) == {"mcp_servers": []}


@pytest.mark.parametrize(
    "bad",
    [
        [],
        "shell",
        {"other": 1},
        {"mcp_servers": "forgejo"},
        {"mcp_servers": ["Bad Name"]},
        {"mcp_servers": ["battlelab_nope"]},
        {"mcp_servers": ["a1", "a1"]},
        {"mcp_servers": ["x" + str(i) for i in range(specialist_scope.SERVERS_MAX + 1)]},
        {"tools": {}},
        {"tools": {"allow": ["shell"], "deny": ["web"]}},
        {"tools": {"allow": ["sudo"]}},
        {"tools": {"deny": ["web", "web"]}},
        {"tools": ["shell"]},
    ],
)
def test_a_malformed_scope_is_refused_never_normalised_to_unconfined(bad):
    with pytest.raises(specialist_scope.ScopeRefused):
        specialist_scope.check(bad)
    assert not specialist_scope.is_canonical(bad)


def test_the_name_rule_and_limit_match_the_registry():
    assert specialist_scope.NAME_RE.pattern == mcp_registry.NAME_RE.pattern
    assert specialist_scope.RESERVED_PREFIX == mcp_registry.RESERVED_PREFIX
    assert specialist_scope.SERVERS_MAX == mcp_registry.SERVERS_MAX + len(
        specialist_scope.BUILTIN_SERVERS
    )


def test_the_builtin_names_are_agent_tools_own_servers():
    names = {
        agent_tools.SERVER_NAME,
        agent_tools.SECRETS_SERVER_NAME,
        agent_tools.HQ_SERVER_NAME,
        agent_tools.SHELF_SERVER_NAME,
        agent_tools.ARTIFACTS_SERVER_NAME,
    }
    assert set(specialist_scope.BUILTIN_SERVERS) == names
    assert specialist_scope.SKILLS_SERVER == agent_tools.SKILLS_SERVER_NAME


# ---- compile -------------------------------------------------------------------------------------


def _flag(flags, name):
    return flags[flags.index(name) + 1].split(",")


def test_both_modes_give_an_allowlist_of_built_ins_and_deny_the_rest():
    for scope in (
        {"tools": {"allow": ["file_read"]}},
        {"tools": {"deny": ["shell", "file_write", "web", "subagents"]}},
    ):
        flags = specialist_scope.claude_flags(scope)
        tools, denied = _flag(flags, "--tools"), _flag(flags, "--disallowedTools")
        assert "Read" in tools and "ToolSearch" in tools
        for t in ("Bash", "Monitor", "Skill", "Write", "Edit", "WebFetch", "Task", "Agent"):
            assert t not in tools and t in denied
        # No MCP restriction asked: the agent's servers are not cut.
        assert "--strict-mcp-config" not in flags


def test_an_mcp_allowlist_is_strict_and_tools_unrestricted_add_no_tool_flag():
    flags = specialist_scope.claude_flags({"mcp_servers": []})
    assert flags == ("--strict-mcp-config",)
    assert specialist_scope.strict_mcp({"mcp_servers": []})
    assert specialist_scope.claude_flags(None) == () and not specialist_scope.strict_mcp(None)


def test_every_class_has_tools_and_no_tool_is_in_two_places():
    seen = list(specialist_scope.CLAUDE_NEUTRAL)
    for c in specialist_scope.CLASSES:
        assert specialist_scope.CLAUDE_TOOLS[c]
        seen += specialist_scope.CLAUDE_TOOLS[c]
    assert len(seen) == len(set(seen))


def test_the_filter_only_narrows_and_always_keeps_the_skills_tool():
    servers = [SimpleNamespace(name=n) for n in ("battlelab_memory", "battlelab_skills", "forgejo")]
    names = [s.name for s in specialist_scope.filter_servers(servers, {"mcp_servers": []})]
    assert names == ["battlelab_skills"]
    names = [
        s.name
        for s in specialist_scope.filter_servers(servers, {"mcp_servers": ["forgejo", "gone"]})
    ]
    assert names == ["battlelab_skills", "forgejo"]  # a listed server that isn't there stays absent
    assert specialist_scope.filter_servers(servers, {"tools": {"deny": ["web"]}}) == servers


@pytest.mark.parametrize("kind", sorted(agent_tools.kinds.MCP_KINDS))
def test_only_claudes_kind_enforces_a_scope(kind):
    assert specialist_scope.enforceable(kind) is (kind == agent_tools.CLAUDE_FLAG)
    if kind != agent_tools.CLAUDE_FLAG:
        with pytest.raises(specialist_scope.ScopeRefused) as e:
            specialist_scope.require(SCOPE, kind)
        assert e.value.code == specialist_scope.UNENFORCEABLE
        assert e.value.detail.startswith("scope_unenforceable:")
    specialist_scope.require(None, kind)  # no scope: nothing to enforce


# ---- the terminal seam ---------------------------------------------------------------------------


@pytest.fixture
def memory_env(tmp_path, monkeypatch):
    from agent_sessions import memory

    monkeypatch.setattr(sys, "executable", "/usr/bin/python3")
    return {k: str(tmp_path / k) for k in memory.ENV_KEYS}


def _claude():
    return SimpleNamespace(tools_mcp=agent_tools.CLAUDE_FLAG)


def test_terminal_launch_with_an_empty_allowlist_is_still_strict(memory_env):
    # Memory on, no skills, `mcp_servers: []`: nothing survives, and the launch still shuts the
    # agent's own servers out with an explicit EMPTY config — never the unmodified launch.
    out = agent_tools.terminal_launch(_claude(), memory_env, {}, scope={"mcp_servers": []})
    suffix = list(out.suffix)
    assert suffix[-2:] == ["--mcp-config", json.dumps({"mcpServers": {}})]
    assert "--strict-mcp-config" in suffix
    # Without a scope the same launch carries the memory tool and no strict flag.
    plain = list(agent_tools.terminal_launch(_claude(), memory_env, {}).suffix)
    assert "--strict-mcp-config" not in plain
    assert "battlelab_memory" in json.loads(plain[-1])["mcpServers"]


def test_terminal_launch_keeps_only_allowed_servers_and_adds_tool_flags(memory_env):
    scope = {"mcp_servers": ["battlelab_memory"], "tools": {"deny": ["shell"]}}
    suffix = list(agent_tools.terminal_launch(_claude(), memory_env, {}, scope=scope).suffix)
    assert suffix[-2] == "--mcp-config"
    assert list(json.loads(suffix[-1])["mcpServers"]) == ["battlelab_memory"]
    assert "Bash" in _flag(suffix, "--disallowedTools")
    assert "Bash" not in _flag(suffix, "--tools")


@pytest.mark.parametrize("kind", sorted(agent_tools.kinds.MCP_KINDS - {agent_tools.CLAUDE_FLAG}))
def test_terminal_launch_refuses_a_scope_its_agent_cannot_enforce(memory_env, kind):
    with pytest.raises(agent_tools.ScopeRefused) as e:
        agent_tools.terminal_launch(
            SimpleNamespace(tools_mcp=kind), memory_env, {}, scope={"mcp_servers": []}
        )
    assert "scope_unenforceable" in str(e.value)
    # Caught where every launch seam already catches a skills refusal.
    assert isinstance(e.value, agent_tools.SkillsRefused)


def test_terminal_launch_refuses_a_scope_on_an_agent_with_no_tool_channel(memory_env):
    with pytest.raises(agent_tools.ScopeRefused):
        agent_tools.terminal_launch(SimpleNamespace(tools_mcp=None), memory_env, {}, scope=SCOPE)


# ---- the worker seam -----------------------------------------------------------------------------


def _wcfg(adapter, scope, **over):
    cfg = {"adapter": adapter, "memory_env": {}, "memory_tool": None, "scope": scope}
    cfg.update(over)
    return cfg


def test_the_worker_refuses_a_malformed_or_unenforceable_scope_before_spawn():
    with pytest.raises(native_worker.WorkerError):
        native_worker.scope_of(_wcfg("claude-stream-json", {"tools": {"allow": ["sudo"]}}))
    with pytest.raises(native_worker.WorkerError):
        native_worker.scope_of(_wcfg("claude-stream-json", {"mcp_servers": ["b", "a"]}))  # order
    for adapter in ("codex-app-server", "opencode-acp", "opencode2-acp", "copilot-acp"):
        with pytest.raises(native_worker.WorkerError) as e:
            native_worker.scope_of(_wcfg(adapter, SCOPE))
        assert "scope_unenforceable" in str(e.value)
    assert native_worker.scope_of(_wcfg("codex-app-server", None)) is None
    assert native_worker.scope_of(_wcfg("claude-stream-json", SCOPE)) == SCOPE


def test_the_worker_with_no_bundle_and_an_empty_allowlist_carries_no_server(monkeypatch):
    monkeypatch.setattr(
        native_worker, "memory_tool", lambda c: SimpleNamespace(name="battlelab_memory")
    )
    monkeypatch.setattr(native_worker, "_tool_servers", lambda c: [native_worker.memory_tool(c)])
    assert native_worker.tool_servers(_wcfg("claude-stream-json", {"mcp_servers": []})) == []


def test_the_claude_codec_puts_scope_flags_before_the_config_bypass_or_not():
    sid = "6c51dd58-0000-4000-8000-000000000001"
    flags = specialist_scope.claude_flags(SCOPE)
    for bypass in (False, True):
        argv = native_protocol.ClaudeCodec.argv(
            "/usr/bin/claude",
            sid,
            bypass=bypass,
            mcp_config=agent_tools.claude_mcp_config([]),
            scope_flags=flags,
        )
        assert argv[-2:] == ["--mcp-config", '{"mcpServers": {}}']
        assert argv[-2 - len(flags) : -2] == list(flags)


# ---- the version ---------------------------------------------------------------------------------


def test_check_draft_stores_a_scope_only_when_set(monkeypatch):
    monkeypatch.setattr(specialists, "_runs_on", lambda e, m, f, s: (e, "default", None))
    plain = specialists.check_draft(_body(), library={}, servers=set())
    assert "scope" not in plain
    scoped = specialists.check_draft(_body(scope=SCOPE), library={}, servers=set())
    assert scoped["scope"] == SCOPE
    assert "scope" not in specialists.check_draft(_body(scope={}), library={}, servers=set())


def test_check_draft_names_servers_the_library_has(monkeypatch):
    monkeypatch.setattr(specialists, "_runs_on", lambda e, m, f, s: (e, "default", None))
    body = _body(scope={"mcp_servers": ["forgejo"]})
    with pytest.raises(specialists.DraftRefused, match="no MCP server named forgejo"):
        specialists.check_draft(body, library={}, servers={"github"})
    assert specialists.check_draft(body, library={}, servers={"forgejo"})["scope"] == {
        "mcp_servers": ["forgejo"]
    }
    monkeypatch.setattr(specialists, "registry_names", lambda: None)
    with pytest.raises(specialists.DraftRefused, match="can't be read"):
        specialists.check_draft(body, library={})


def test_check_draft_refuses_a_scope_on_an_agent_that_cannot_enforce_it(monkeypatch):
    monkeypatch.setattr(specialists, "_runs_on", lambda e, m, f, s: (e, "default", None))
    monkeypatch.setattr(specialist_scope, "ENFORCING_KINDS", frozenset())
    with pytest.raises(specialists.DraftRefused, match="scope_unenforceable"):
        specialists.check_draft(_body(scope=SCOPE), library={}, servers=set())


def test_the_scope_is_part_of_the_immutable_version():
    s = store.create(_body(scope=SCOPE))
    store.update(s["id"], _body(), expect_revision=s["revision"])
    assert store.version(s["id"], 1)["scope"] == SCOPE
    assert "scope" not in store.version(s["id"], 2)


def test_a_damaged_stored_scope_is_a_damaged_row_never_unconfined():
    import sqlite3

    s = store.create(_body(scope=SCOPE))
    con = sqlite3.connect(store.db_path())  # a hand edit, as a bad restore would leave it
    con.execute(
        "UPDATE specialist_versions SET body = ? WHERE id = ?",
        (json.dumps(_body(scope={"tools": {"allow": ["sudo"]}})), s["id"]),
    )
    con.commit()
    con.close()
    with pytest.raises(store.StoreError):
        store.version(s["id"], 1)


def test_a_launch_of_a_scope_its_agent_cannot_enforce_takes_no_slot(monkeypatch):
    s = store.create(_body(scope=SCOPE))
    monkeypatch.setattr(specialist_scope, "ENFORCING_KINDS", frozenset())
    for call in (
        lambda: specialist_launch.for_new("claude", "claude:x", s["id"], 1, model=None),
        lambda: specialist_launch.check_api("claude", s["id"], 1, model=None, effort=None),
        lambda: specialist_launch.for_generation("claude:y", {"id": s["id"], "version": 1}),
    ):
        with pytest.raises(specialist_launch.Refused) as e:
            call()
        assert e.value.code == specialist_scope.UNENFORCEABLE
    assert store.active() == []


def test_a_claim_carries_its_versions_scope():
    s = store.create(_body(scope=SCOPE))
    claim = specialist_launch.for_new(
        "claude", "claude:6c51dd58-0000-4000-8000-0000000000aa", s["id"], 1, model=None
    )
    try:
        assert claim.scope == SCOPE
    finally:
        specialist_launch.abandon(claim)


def test_a_scoped_specialist_does_not_travel_in_a_share():
    from agent_sessions.sharebundle import kinds as bundle_kinds

    s = store.create(_body(scope=SCOPE))
    with pytest.raises(bundle_kinds.ItemRefused, match="scope"):
        bundle_kinds.export("specialist", s["id"])
