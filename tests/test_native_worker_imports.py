"""Fresh API workers must not pay for the web application and its routes (#2680)."""

import subprocess
import sys


def test_worker_and_attachment_helpers_do_not_boot_the_web_application(tmp_home):
    # The test runner already imports the application. Exercise the isolated interpreter
    # a real generation uses, including both paths for attachments.
    subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            """
import sys
from agent_sessions import native_images, native_attachments, native_worker

assert "agent_sessions.routes" not in sys.modules
assert "fastapi" not in sys.modules
""",
        ],
        cwd=tmp_home,
        check=True,
        timeout=30,
    )
