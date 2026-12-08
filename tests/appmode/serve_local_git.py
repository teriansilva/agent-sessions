"""The real app, with ONE test-only change: git may clone a repository that is a path on disk.

For `web/e2e/appmode-new-project-clone.spec.ts` (#2519). The shipped transport allowlist
(`gitwrite.GIT_ALLOW_PROTOCOL`, https and ssh) refuses a local path, and a hermetic test has no
https or ssh remote it could reach. This launcher adds `file` to that allowlist in THIS process
only, exactly as the `local_transport` fixture in `tests/test_playbook_git.py` does, and then runs
the unchanged `agent-sessions serve`. Nothing in `src/` reads a switch for this: the product has no
way to turn the fence off.

    uv run python tests/appmode/serve_local_git.py --host 127.0.0.1 --port <port>
"""

from __future__ import annotations

import sys

from agent_sessions import gitwrite
from agent_sessions.cli import main

gitwrite.GIT_ALLOW_PROTOCOL = gitwrite.GIT_ALLOW_PROTOCOL + ":file"

if __name__ == "__main__":
    raise SystemExit(main(["serve", *sys.argv[1:]]))
