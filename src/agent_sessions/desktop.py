"""The local Windows channel. Only the attached bridge can add the desktop marker."""

from __future__ import annotations

import asyncio
import contextlib
import os
import re
import sys
from pathlib import Path

from .homefree.appproxy import DESKTOP_HEADER, HOME_FREE_HEADER, AppProxyTarget
from .homefree.mux import Mux, Stream

ORIGIN = "https://battlelab.localhost"
#: The turns whose progress the page shows live. The Windows webview hands the page a response only
#: once it is complete, so these cross the page's own channel instead. `desktop/app/src/wire.rs`
#: (`live_turn`) and `desktop/app/bridge.js` name the same paths.
LIVE_TURN = re.compile(r"/api/(?:ask/conversations|missions)/[A-Za-z0-9_-]+/message/stream")


def desktop_mode() -> bool:
    value = os.getenv("AGENT_SESSIONS_DESKTOP", "0")
    if value not in ("0", "1"):
        raise ValueError("Invalid AGENT_SESSIONS_DESKTOP")
    return value == "1"


def socket_path() -> Path:
    return Path(f"/run/user/{os.getuid()}/battlelab/app.sock")


def is_desktop(request) -> bool:
    return (
        desktop_mode()
        and request.headers.getlist(DESKTOP_HEADER) == ["1"]
        and HOME_FREE_HEADER not in request.headers
    )


class DesktopTarget(AppProxyTarget):
    """Use the same proxy framing but never accept either trust marker from a client."""

    def __init__(self, path: Path) -> None:
        super().__init__(app_port=None, app_socket=str(path), app_origin=ORIGIN)

    def _streams(self, method: str, path: str) -> bool:
        return method == "POST" and LIVE_TURN.fullmatch(path) is not None

    def _rewrite_headers(self, headers: object) -> dict[str, str]:
        result = super()._rewrite_headers(headers)
        result.pop(HOME_FREE_HEADER)
        return {
            **{
                k: v
                for k, v in result.items()
                if k.lower() not in ("accept-encoding", "content-length")
            },
            DESKTOP_HEADER: "1",
            "Accept-Encoding": "identity",
        }


async def pump(reader: asyncio.StreamReader, output, path: Path) -> None:
    target = DesktopTarget(path)
    active: set[asyncio.Task] = set()

    def opened(stream: Stream) -> None:
        if len(active) >= 96:
            stream.reset()
            return
        task = asyncio.create_task(target.serve(stream))
        active.add(task)
        task.add_done_callback(done)

    def done(task):
        active.discard(task)
        if not task.cancelled():
            task.exception()

    def send(frame):
        output.write(frame)
        output.flush()

    mux = Mux(is_initiator=False, on_send=send, on_stream=opened)
    try:
        while True:
            header = await reader.readexactly(8)
            size = int.from_bytes(header[5:], "big")
            if size > 65536:
                raise ValueError("Oversized desktop frame")
            mux.feed(header + await reader.readexactly(size))
    except asyncio.IncompleteReadError as exc:
        if exc.partial:
            raise
    finally:
        mux.close()
        for task in active:
            task.cancel()
        await asyncio.gather(*active, return_exceptions=True)


async def bridge(output):
    if not desktop_mode() or os.getuid() == 0:
        raise SystemExit("Expected the desktop user")
    reader = asyncio.StreamReader()
    loop = asyncio.get_running_loop()
    pipe, _ = await loop.connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer
    )
    try:
        await pump(reader, output, socket_path())
    finally:
        pipe.close()


if __name__ == "__main__":
    with os.fdopen(os.dup(1), "wb") as channel, contextlib.redirect_stdout(sys.stderr):
        os.dup2(2, 1)
        asyncio.run(bridge(channel))
