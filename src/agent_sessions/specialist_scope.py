"""A specialist's scope (#2715): which MCP servers and which of its agent's built-in tool classes a
launch of it gets. Capability selection, not a sandbox.

A scope is part of the immutable specialist version (`specialists.check_draft` writes it,
`specialists_store` keeps it). It is optional; absent means unconfined (the behaviour before it):

    {"mcp_servers": ["forgejo", "battlelab_hq"],        # optional allowlist
     "tools": {"deny": ["shell", "file_write", "web"]}}  # or {"allow": [...]}; optional

* ``mcp_servers`` — registry server names and BattleLab's own tools by their server name. Present
  (even empty), every server not listed is off: BattleLab's own ones, the project's, and the
  agent's OWN configured servers (the launch is strict). The specialist's own skills
  (``battlelab_skills``) are always carried. The list only ever NARROWS what the launch would get
  today: a listed server that isn't enabled, checked or delivered for the project is not added,
  and one that no longer exists is simply absent — never a fallback to every server.
* ``tools`` — exactly one of ``allow`` / ``deny`` over the closed `CLASSES`. Either way the agent
  is given an ALLOWLIST of built-in tools (the neutral ones plus the allowed classes' tools), so a
  built-in this module hasn't classified is unavailable whenever a tools scope is set. The two
  modes differ only for a class added here later (``allow``: off, ``deny``: on).

**Enforcement is asked of the manifest's ``tools.mcp`` kind** (`ENFORCING_KINDS`), never of an
engine name: an agent whose kind can't carry it is refused with `UNENFORCEABLE`, at save and at
every launch (fail closed). The compile is launch-only and bounded: it reads the stored scope and
the server list the launch already built; no CLI discovery, no registry scan.

Dependency-light on purpose: the API worker imports it.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence

from . import brand
from .error_text import said

#: The closed code a refusal names: this agent cannot enforce a declared scope.
UNENFORCEABLE = "scope_unenforceable"

#: The engine-neutral tool classes, in display order.
CLASSES = ("shell", "file_read", "file_write", "web", "subagents")  # kind-data: tool classes

#: BattleLab's own MCP servers a scope may allow by name (`agent_tools`' server names). The
#: skills tool is not among them: it is always carried for the specialist's own skills.
BUILTIN_SERVERS = (
    "battlelab_memory",
    "battlelab_secrets",
    "battlelab_hq",
    "battlelab_shelf",
    "battlelab_artifacts",
)
SKILLS_SERVER = "battlelab_skills"
RESERVED_PREFIX = "battlelab_"
#: `mcp_registry.NAME_RE` (pinned equal by tests/test_specialist_scope.py), repeated here so the
#: worker can check a scope without importing the registry.
NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{1,31}$")
#: `mcp_registry.SERVERS_MAX` plus the built-ins (pinned by the same test).
SERVERS_MAX = 64 + len(BUILTIN_SERVERS)

#: The `tools.mcp` kinds that can enforce a scope. ``claude-mcp-config-flag`` is Claude Code's,
#: in the terminal and in its stream-json API client alike: `--strict-mcp-config` + `--mcp-config`
#: with only the allowed servers, `--tools` (an allowlist of built-ins) and `--disallowedTools`.
#: Measured on claude 2.1.318: the `system/init` event lists exactly the `--tools` set (unknown
#: names ignored) and no MCP server but the config's, under `bypassPermissions` too.
CLAUDE_FLAG = "claude-mcp-config-flag"
ENFORCING_KINDS = frozenset({CLAUDE_FLAG})

#: Claude Code's built-in tools per class, one class per tool. Claude's own `Skill` tool can run
#: commands embedded in a skill, so it counts as shell.
CLAUDE_TOOLS: dict[str, tuple[str, ...]] = {
    "shell": (  # kind-data: the tool class, not the shell engine
        "Bash",
        "BashOutput",
        "KillShell",
        "KillBash",
        "Monitor",
        "PowerShell",
        "TaskStop",
        "TaskOutput",
        "Skill",
    ),
    "file_read": ("Read", "Glob", "Grep", "LS", "NotebookRead", "LSP"),
    "file_write": (
        "Edit",
        "MultiEdit",
        "Write",
        "NotebookEdit",
        "EnterWorktree",
        "ExitWorktree",
    ),
    "web": ("WebFetch", "WebSearch"),
    "subagents": (
        "Task",
        "Agent",
        "SendMessage",
        "ListAgents",
        "Workflow",
        "CronCreate",
        "CronDelete",
        "CronList",
    ),
}
#: Built-ins that reach nothing outside the conversation: always in the `--tools` allowlist.
#: `ToolSearch` loads deferred MCP tools, so allowed MCP servers stay usable.
CLAUDE_NEUTRAL = (
    "ToolSearch",
    "TodoWrite",
    "AskUserQuestion",
    "ExitPlanMode",
    "EnterPlanMode",
    "ScheduleWakeup",
    "PushNotification",
    "ReportFindings",
    "TaskCreate",
    "TaskGet",
    "TaskUpdate",
    "TaskList",
)
assert set(CLAUDE_TOOLS) == set(CLASSES)


class ScopeRefused(ValueError):
    """A scope that is malformed, or that this agent cannot enforce. ``code`` is closed."""

    def __init__(self, detail: str, code: str = "invalid_scope") -> None:
        super().__init__(detail)
        self.detail = detail
        self.code = code


def _classes(value: object, key: str) -> list[str]:
    if not isinstance(value, list):
        raise ScopeRefused(
            said(
                f"scope.tools.{key} must be a list of tool classes",
                "errorsLibrary.scope.scopeToolsListTool",
                key=str(key),
            )
        )
    out: list[str] = []
    for c in value:
        if not isinstance(c, str) or c not in CLASSES:
            raise ScopeRefused(
                said(
                    f"scope.tools.{key}: unknown tool class (one of {', '.join(CLASSES)})",
                    "errorsLibrary.scope.scopeToolsUnknownTool",
                    key=str(key),
                    list=str(", ".join(CLASSES)),
                )
            )
        if c in out:
            raise ScopeRefused(
                said(
                    f"scope.tools.{key}: {c} is listed twice",
                    "errorsLibrary.scope.scopeToolsListedTwice",
                    key=str(key),
                    c=str(c),
                )
            )
        out.append(c)
    return sorted(out, key=CLASSES.index)


def _servers(value: object) -> list[str]:
    if not isinstance(value, list):
        raise ScopeRefused(
            said(
                "scope.mcp_servers must be a list of server names",
                "errorsLibrary.scope.scopeMcpServersList",
            )
        )
    if len(value) > SERVERS_MAX:
        raise ScopeRefused(
            said(
                f"scope.mcp_servers lists at most {SERVERS_MAX} servers",
                "errorsLibrary.scope.scopeMcpServersLists",
                serversMax=SERVERS_MAX,
            )
        )
    out: set[str] = set()
    for name in value:
        if not isinstance(name, str) or not NAME_RE.fullmatch(name):
            raise ScopeRefused(
                said(
                    "scope.mcp_servers: a server name is malformed",
                    "errorsLibrary.scope.scopeMcpServersServer",
                )
            )
        if name == SKILLS_SERVER:
            continue  # always carried; listing it changes nothing
        if name.startswith(RESERVED_PREFIX) and name not in BUILTIN_SERVERS:
            raise ScopeRefused(
                said(
                    f"scope.mcp_servers: {name} is not one of {brand.current().name}'s tools",
                    "errorsLibrary.scope.scopeMcpServersOne",
                    name=str(name),
                    name2=str(brand.current().name),
                )
            )
        if name in out:
            raise ScopeRefused(
                said(
                    f"scope.mcp_servers: {name} is listed twice",
                    "errorsLibrary.scope.scopeMcpServersListed",
                    name=str(name),
                )
            )
        out.add(name)
    return sorted(out)


def check(value: object) -> dict | None:
    """The canonical scope ``value`` becomes, or None for no scope (None or ``{}``), or
    `ScopeRefused`. Shape only: registry names and the agent are checked by `check_draft`."""
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ScopeRefused(said("scope must be an object", "errorsLibrary.scope.scopeObject"))
    unknown = set(value) - {"mcp_servers", "tools"}
    if unknown:
        raise ScopeRefused(
            said(
                f"scope: unknown field(s): {', '.join(sorted(unknown))}",
                "errorsLibrary.scope.scopeUnknownField",
                list=str(", ".join(sorted(unknown))),
            )
        )
    out: dict = {}
    if "mcp_servers" in value:
        out["mcp_servers"] = _servers(value["mcp_servers"])
    if "tools" in value:
        tools = value["tools"]
        if not isinstance(tools, dict) or len(tools) != 1 or set(tools) - {"allow", "deny"}:
            raise ScopeRefused(
                said(
                    "scope.tools is {allow: [...]} or {deny: [...]}",
                    "errorsLibrary.scope.scopeToolsAllowDeny",
                )
            )
        ((mode, classes),) = tools.items()
        out["tools"] = {mode: _classes(classes, mode)}
    return out or None


def is_canonical(value: object) -> bool:
    """A stored scope is exactly what `check` writes (a damaged row otherwise)."""
    try:
        return value is not None and check(value) == value
    except ScopeRefused:
        return False


def allowed_classes(scope: Mapping | None) -> tuple[str, ...] | None:
    """The tool classes a launch may use, or None when tools are not restricted."""
    tools = (scope or {}).get("tools")
    if not tools:
        return None
    if "allow" in tools:
        return tuple(c for c in CLASSES if c in tools["allow"])
    return tuple(c for c in CLASSES if c not in tools["deny"])


def enforceable(kind: object) -> bool:
    """Whether an agent whose manifest declares ``tools.mcp`` = ``kind`` can enforce a scope."""
    return kind in ENFORCING_KINDS


def require(scope: Mapping | None, kind: object, agent: str = "this agent") -> None:
    """`ScopeRefused` (`UNENFORCEABLE`) when a scope is declared and ``kind`` can't enforce it.
    The detail starts with the closed code, so every surface that relays a refusal's words (a
    terminal close reason, an API 4xx, a mission or webhook run record) carries it verbatim."""
    if scope and not enforceable(kind):
        raise ScopeRefused(
            said(
                f"{UNENFORCEABLE}: {agent} cannot enforce a specialist's scope",
                "errorsLibrary.scope.cannotEnforceSpecialist",
                unenforceable=UNENFORCEABLE,
                agent=str(agent),
            ),
            UNENFORCEABLE,
        )


def filter_servers(servers: Sequence, scope: Mapping | None) -> list:
    """``servers`` (objects with ``.name``) narrowed to the scope's allowlist; the skills tool is
    always kept. Unrestricted (no ``mcp_servers``) → unchanged. Never adds anything."""
    if not scope or "mcp_servers" not in scope:
        return list(servers)
    allowed = set(scope["mcp_servers"]) | {SKILLS_SERVER}
    return [s for s in servers if s.name in allowed]


def claude_flags(scope: Mapping | None) -> tuple[str, ...]:
    """The argv a Claude Code launch adds for ``scope`` BEFORE its `--mcp-config` (every flag
    here takes values; each ends the previous one's list, and `--mcp-config` stays last):
    `--strict-mcp-config` when MCP is restricted, and for a tools scope `--tools` (the allowlist)
    plus `--disallowedTools` (the denied classes, belt and braces). Empty for no scope."""
    if not scope:
        return ()
    out: list[str] = []
    if "mcp_servers" in scope:
        out.append("--strict-mcp-config")
    allowed = allowed_classes(scope)
    if allowed is not None:
        tools = [*CLAUDE_NEUTRAL, *(t for c in allowed for t in CLAUDE_TOOLS[c])]
        denied = [t for c in CLASSES if c not in allowed for t in CLAUDE_TOOLS[c]]
        out += ["--tools", ",".join(tools)]
        if denied:
            out += ["--disallowedTools", ",".join(denied)]
    return tuple(out)


def strict_mcp(scope: Mapping | None) -> bool:
    """Whether a launch must pass an MCP config even when no server survives (an empty one)."""
    return bool(scope) and "mcp_servers" in scope


def summary(scope: Mapping | None) -> str:
    """One plain line for logs and the session view."""
    if not scope:
        return "unrestricted"
    parts = []
    if "mcp_servers" in scope:
        parts.append("MCP: " + (", ".join(scope["mcp_servers"]) or "none"))
    allowed = allowed_classes(scope)
    if allowed is not None:
        parts.append("tools: " + (", ".join(allowed) or "none"))
    return " · ".join(parts)
