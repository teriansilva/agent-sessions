"""Fixed native actions. Never provide login data to a webview endpoint."""

import asyncio
import json
import os
import re
import socket
import sys
import time
from pathlib import Path

# The whole input is the verb. No channel name ever crosses from Windows.
CHANNELS = {"channel-stable": "stable", "channel-main": "main"}


def healthy():
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(2)
        sock.connect("/run/user/1000/battlelab/app.sock")
        sock.sendall(
            b"GET /healthz HTTP/1.1\r\nHost: battlelab.localhost\r\nConnection: close\r\n\r\n"
        )
        return sock.makefile("rb").readline(128).startswith(b"HTTP/1.1 200 ")


def main():
    directory = Path(os.environ["AGENT_SESSIONS_HOME"]) / "homefree"
    action = sys.argv[1]
    if action == "health":
        for _ in range(150):
            try:
                if healthy():
                    return
            except OSError:
                pass
            time.sleep(0.3)
        raise SystemExit("BattleLab service did not start")
    if action == "login":
        name = (directory / "console_name").read_text().strip()
        password = (directory / "access_key").read_text().strip()
        if not re.fullmatch(r"[a-z0-9-]{1,64}", name) or not re.fullmatch(
            "[a-z2-7]{32,128}", password
        ):
            raise SystemExit("Missing or invalid login")
        print(
            f"https://battlelabos.com/connect\n\nConsole key   {name}\nAccess password   {password}"
        )
        return
    if action in CHANNELS:
        # Only after `prepare` wrote the env file: a file made here would hold nothing but the
        # channel, and the installer would then never generate the install's secrets.
        env = Path(os.environ["AGENT_SESSIONS_HOME"]) / "env"
        if not env.is_file():
            raise SystemExit("The runtime is not prepared")
        os.environ["AGENT_SESSIONS_ENV_FILE"] = str(env)
        from agent_sessions import update

        # The same writer Settings → System → Updates uses, read back from the file.
        if update.set_settings(channel=CHANNELS[action])["channel"] != CHANNELS[action]:
            raise SystemExit("The update channel was not saved")
        return
    if action not in ("status", "disconnect-all"):
        raise SystemExit(2)
    from agent_sessions.homefree.control import request

    configured = (directory / "access_key").is_file()
    info = {"online": False, "viewers": []}
    if configured or action != "status":
        try:
            info = asyncio.run(request(directory, action))
        except (OSError, EOFError):
            if action != "status":
                raise
    if "error" in info:
        raise SystemExit(1)
    print(json.dumps({"configured": configured, **info}))


if __name__ == "__main__":
    main()
