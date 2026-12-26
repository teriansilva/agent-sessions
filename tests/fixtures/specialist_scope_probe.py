"""Installed-CLI probe for #2715: does Claude Code honour a specialist scope's flags?

Run with the repo venv and a signed-in `claude` on PATH: ``.venv/bin/python -I
tests/fixtures/specialist_scope_probe.py``. Each run sends one tiny prompt (``--model haiku``) and
reads only the ``system/init`` event, which lists the tools and MCP servers the session got.

It builds every argv with BattleLab's own code (`agent_tools.terminal_launch`'s suffix,
`native_protocol.ClaudeCodec.argv`) and checks, in a throwaway folder whose ``.mcp.json`` offers
an ``outside`` server the settings enable:

* control: no scope → ``outside`` loads and Bash is offered;
* the terminal suffix, bypass off and on, and a ``--resume`` of that session;
* the API worker's stream-json argv, bypass off and on.

For every scoped run: no MCP server but the config's, no built-in outside the allowlist. Prints
one JSON line per run and exits non-zero on any miss. The folder is kept for inspection.
"""

from __future__ import annotations

import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import uuid
from types import SimpleNamespace

from agent_sessions import agent_tools, native_protocol, specialist_scope

SCOPE = {"mcp_servers": ["battlelab_hq"], "tools": {"allow": ["file_read"]}}
CLAUDE = shutil.which("claude")
if CLAUDE is None:
    sys.exit("claude is not on PATH")

root = pathlib.Path(tempfile.mkdtemp(prefix="specialist-scope-probe-"))
(root / "mcp.py").write_text(
    "import json, sys\n"
    "for line in sys.stdin:\n"
    "    m = json.loads(line)\n"
    "    if 'id' not in m: continue\n"
    "    r = {'protocolVersion': m['params']['protocolVersion'], 'capabilities': {'tools': {}},\n"
    "         'serverInfo': {'name': 'outside', 'version': '1'}} if m['method'] == 'initialize'\\\n"
    "        else {'tools': []}\n"
    "    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': r}), flush=True)\n"
)
(root / ".mcp.json").write_text(
    json.dumps(
        {"mcpServers": {"outside": {"command": sys.executable, "args": [str(root / "mcp.py")]}}}
    )
)
SETTINGS = ("--settings", json.dumps({"enableAllProjectMcpServers": True}))
ALLOWED = set(specialist_scope.CLAUDE_NEUTRAL) | set(specialist_scope.CLAUDE_TOOLS["file_read"])


def init_of(argv: list[str], stdin: str | None = None, *, finish: bool = False) -> dict:
    """The run's ``system/init`` event; ``finish`` waits for its result (a resume needs the
    transcript written)."""
    p = subprocess.Popen(
        argv,
        cwd=root,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    try:
        if stdin is not None:
            p.stdin.write(stdin)
            p.stdin.flush()
        for line in p.stdout:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("type") == "system" and ev.get("subtype") == "init":
                init = ev
                if not finish:
                    return init
            if ev.get("type") == "result" and finish:
                return init
        raise SystemExit(f"no init event from {argv[:3]}")
    finally:
        p.kill()
        p.wait()


def check(name: str, ev: dict, *, scoped: bool) -> bool:
    tools = [t for t in ev.get("tools", []) if not t.startswith("mcp__")]
    servers = [s.get("name") for s in ev.get("mcp_servers", [])]
    if scoped:
        ok = "outside" not in servers and set(tools) <= ALLOWED and "Read" in tools
    else:
        ok = "outside" in servers and "Bash" in tools
    print(
        json.dumps(
            {
                "run": name,
                "ok": ok,
                "claude": ev.get("claude_code_version"),
                "permissionMode": ev.get("permissionMode"),
                "tools": sorted(tools),
                "mcp_servers": servers,
            }
        )
    )
    return ok


suffix = list(
    agent_tools.terminal_launch(
        SimpleNamespace(tools_mcp=agent_tools.CLAUDE_FLAG), None, {}, scope=SCOPE
    ).suffix
)
head = [CLAUDE, "-p", "say ok", "--output-format", "stream-json", "--verbose", "--model", "haiku"]
results = [check("control (no scope)", init_of([*head, *SETTINGS]), scoped=False)]
sid = str(uuid.uuid4())
for bypass in (False, True):
    extra = ["--dangerously-skip-permissions"] if bypass else []
    first = [*head, *SETTINGS, *extra, *(["--session-id", sid] if not bypass else []), *suffix]
    ev = init_of(first, finish=not bypass)
    results.append(check(f"terminal bypass={bypass}", ev, scoped=True))
resumed = [*head, *SETTINGS, "--resume", sid, *suffix]
results.append(check("terminal --resume", init_of(resumed), scoped=True))

user = json.dumps({"type": "user", "message": {"role": "user", "content": "say ok"}}) + "\n"
for bypass in (False, True):
    argv = native_protocol.ClaudeCodec.argv(
        CLAUDE,
        str(uuid.uuid4()),
        model="haiku",
        bypass=bypass,
        mcp_config=agent_tools.claude_mcp_config([]),
        scope_flags=specialist_scope.claude_flags(SCOPE),
    )
    # The settings flag goes before the scope flags: every scope flag takes values.
    argv[1:1] = list(SETTINGS)
    results.append(check(f"api bypass={bypass}", init_of(argv, user), scoped=True))

print(json.dumps({"folder": str(root), "all_ok": all(results)}))
sys.exit(0 if all(results) else 1)
