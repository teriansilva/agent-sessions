"""What runs INSIDE HQ's browser container, before and beside Chromium (#2909). Standard library
only: it is mounted as this one file and run with ``python -I``, never imported by the app (which
only reads its path). Invariant: `hq-browser.md`.

1. It reads its settings, one JSON object ended by a NUL byte, from stdin.
2. **It checks the container from the inside** (:func:`check`) and stops at the first thing that
   is reachable and must not be. A browser switch or a launch option is never taken as proof.
3. It starts Chromium with the control pipe (stdin and stdout, handed on as descriptors 3 and 4) and
   passes connections from an address on the container's own empty loopback to the proxy's socket
   file, because Chromium takes a proxy as an address only.
4. It waits until a page process runs with Chromium's own sandbox on (:func:`sandboxed`) and says
   so. The app opens no address before that.

It reports on stderr, one JSON object per line: ``{"at": "checked"}``, ``{"at": "sandboxed"}`` or
``{"failed": "<code>"}``.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import socket
import subprocess
import sys

PROXY = "/run/battlelab/proxy.sock"
BROWSER = "/browser"
SANDBOX_S = 15.0
SETTINGS_MAX = 64 * 1024


def say(**what) -> None:
    os.write(2, (json.dumps(what) + "\n").encode())


def settings() -> dict:
    """The settings object. Read byte by byte: what follows it on stdin is Chromium's."""
    raw = bytearray()
    while len(raw) < SETTINGS_MAX:
        b = os.read(0, 1)
        if not b:
            break
        if b == b"\0":
            return json.loads(raw)
        raw += b
    raise ValueError("no settings")


def _connects(family: int, address) -> bool:
    with contextlib.suppress(OSError), socket.socket(family, socket.SOCK_STREAM) as s:
        s.settimeout(2)
        s.connect(address)
        return True
    return False


def _proxy_refuses(target: str) -> bool:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(5)
        s.connect(PROXY)
        s.sendall(f"CONNECT {target} HTTP/1.1\r\n\r\n".encode())
        return s.recv(64).startswith(b"HTTP/1.1 403 ")


def check(want: dict) -> str:
    """The first thing that is wrong with this container, or "". ``want``: the host's network
    namespace, a loopback port and an abstract socket the app listens on right now, and paths that
    exist outside and must not exist here."""
    if os.readlink("/proc/self/ns/net") == want["netns"]:
        return "network"
    with open("/proc/net/dev") as f:
        if {line.split(":")[0].strip() for line in f.readlines()[2:]} - {"lo"}:
            return "network"
    with open("/proc/net/route") as f:
        if f.readlines()[1:]:
            return "network"
    if _connects(socket.AF_INET, ("127.0.0.1", want["port"])):
        return "loopback"
    if _connects(socket.AF_UNIX, "\0" + want["abstract"]):
        return "sockets"
    if not want["paths"] or any(os.path.lexists(p) for p in want["paths"]):
        return "files"
    try:
        if not all(_proxy_refuses(t) for t in (f"127.0.0.1:{want['port']}", "127.0.0.1:80")):
            return "proxy"
    except OSError:
        return "proxy"
    return ""


def _status(pid: str) -> dict:
    with open(f"/proc/{pid}/status") as f:
        return {k: v.strip() for k, _, v in (line.partition(":") for line in f)}


def sandboxed() -> bool:
    """Whether there is a page process and every one runs under Chromium's sandbox: a system-call
    filter and a process namespace of its own, below this one."""
    ours = len(_status("self")["NSpid"].split())
    found = False
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                # Chromium writes over its argument list: one string, split by blanks.
                if b"--type=renderer" not in f.read().replace(b"\0", b" ").split(b" "):
                    continue
            status = _status(pid)
        except (OSError, KeyError):
            continue  # gone meanwhile
        if status.get("Seccomp") != "2" or len(status.get("NSpid", "").split()) <= ours:
            return False
        found = True
    return found


async def _relay(reader, writer) -> None:
    async def pump(src, dst) -> None:
        with contextlib.suppress(OSError):
            while chunk := await src.read(65536):
                dst.write(chunk)
                await dst.drain()
        dst.close()

    try:
        up_reader, up_writer = await asyncio.open_unix_connection(PROXY)
    except OSError:
        writer.close()
        return
    await asyncio.gather(pump(reader, up_writer), pump(up_reader, writer))


async def run(want: dict) -> int:
    """Chromium, with the control pipe already on descriptors 3 and 4, until it ends."""
    server = await asyncio.start_server(_relay, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    argv = [
        f"{BROWSER}/{want['binary']}", *want["switches"],
        f"--proxy-server=http://127.0.0.1:{port}", "about:blank",
    ]  # fmt: skip
    # The app's own literal argv: nothing a page or HQ wrote is in it.
    child = subprocess.Popen(argv, stdin=0, stdout=1, stderr=1, pass_fds=(3, 4))  # noqa: S603
    os.close(3)  # so that Chromium sees the app go away, and the app sees Chromium go
    os.close(4)
    now = asyncio.get_running_loop().time
    deadline = now() + SANDBOX_S
    good = False
    while child.poll() is None:
        if not good:
            # A page process is unprotected for a moment after it starts, before it has loaded
            # anything: only one that stays so fails.
            good = sandboxed()
            if good:
                say(at="sandboxed")
            elif now() > deadline:
                child.kill()
                break
        await asyncio.sleep(0.2 if good else 0.05)
    if not good:
        say(failed="sandbox")
        return 1
    return 0


def main() -> int:
    try:
        want = settings()
        wrong = check(want)
    except Exception as e:  # noqa: BLE001 — a check that can't be made has failed
        wrong = f"check:{type(e).__name__}"
    if wrong:
        say(failed=wrong)
        return 1
    # Chromium's control pipe is descriptors 3 (commands) and 4 (answers). They are set before
    # anything else is opened here, the event loop included, so nothing can hold those numbers.
    os.dup2(0, 3)
    os.dup2(1, 4)
    null = os.open(os.devnull, os.O_RDWR)
    os.dup2(null, 0)
    os.dup2(null, 1)
    say(at="checked")
    return asyncio.run(run(want))


if __name__ == "__main__":
    sys.exit(main())
