# `specialist_scope_probe.py` — #2715 real-CLI evidence

Run 2026-12-17 on the agent host, claude **2.1.318**, `.venv/bin/python -I tests/fixtures/specialist_scope_probe.py`.
Scope under test: `{"mcp_servers": ["battlelab_hq"], "tools": {"allow": ["file_read"]}}` (battlelab_hq is
not delivered in the probe, so the allowed config is empty). The folder's `.mcp.json` offers an `outside`
server and `--settings {"enableAllProjectMcpServers": true}` enables it for every run.

| Run | permissionMode | MCP servers | Built-in tools |
|---|---|---|---|
| control (no scope) | default | `outside` | Bash, CronCreate, CronDelete, CronList, DesignSync, Edit, EnterWorktree, ExitWorktree, ListAgents, Monitor, NotebookEdit, PushNotification, Read, ReportFindings, ScheduleWakeup, SendMessage, Skill, Task, TaskStop, ToolSearch, WebSearch, Workflow, Write |
| terminal suffix | default | — | Glob, Grep, PushNotification, Read, ReportFindings, ScheduleWakeup, TaskCreate, TaskGet, TaskList, TaskUpdate, ToolSearch |
| terminal suffix + `--dangerously-skip-permissions` | bypassPermissions | — | same as above |
| terminal `--resume` of the first run | default | — | same as above |
| API worker argv (`ClaudeCodec.argv`) | default | — | AskUserQuestion, EnterPlanMode, ExitPlanMode, Glob, Grep, PushNotification, Read, ReportFindings, ScheduleWakeup, TaskCreate, TaskGet, TaskList, TaskUpdate, ToolSearch |
| API worker argv, bypass | bypassPermissions | — | same as above |

`all_ok: true`. Unknown names in `--tools` are ignored by the CLI; tools it doesn't offer in a mode
(e.g. `AskUserQuestion` outside stream-json) simply don't appear.
