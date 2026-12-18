"""Both PTY consumers under pressure, with real kernel descriptors (#630)."""

from __future__ import annotations

import asyncio
import errno
import json
import os
import sys
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest

from agent_sessions import session_input, session_stream, webterm


class _Viewer:
    def __init__(self):
        self.attached = asyncio.Event()
        self.output = bytearray()
        self.frames = []

    async def receive(self):
        self.attached.set()
        await asyncio.Future()

    async def send_text(self, text):
        self.frames.append(json.loads(text))

    async def send_bytes(self, data):
        self.output.extend(data)

    async def close(self):
        pass


def test_idle_pumps_leave_the_only_executor_thread_available_for_another_attach(
    tmp_home, monkeypatch
):
    """Make the #280 threshold one thread instead of starting dozens of children."""
    monkeypatch.setattr(session_stream.ptybridge, "attach_argv", lambda **kw: ["/bin/cat"])
    monkeypatch.setattr(webterm.scrollback, "_transcript_payload", lambda *a: (b"Transcript", 3))

    async def drive():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        stream = session_stream.SessionStream("claude", str(uuid.uuid4()))
        await stream.start()
        master = stream._master
        stop = asyncio.Event()
        live = _Viewer()
        viewer = asyncio.create_task(
            webterm.run(live, ["/bin/cat"], cwd=str(tmp_home), stop_event=stop)
        )
        try:
            assert master is not None
            await asyncio.wait_for(live.attached.wait(), 5)
            assert not stream.ended.is_set()
            assert not os.get_blocking(master)
            probe = _Viewer()
            await asyncio.wait_for(
                webterm.run(
                    probe,
                    ["/bin/echo", "Live output"],
                    cwd=str(tmp_home),
                    buf_key=f"claude:{uuid.uuid4()}",
                ),
                5,
            )
            assert b"Transcript" in probe.output
            assert b"Live output" in probe.output
        finally:
            stop.set()
            await stream.stop()
            await asyncio.wait_for(viewer, 5)
        assert not loop.remove_reader(master)
        assert not session_input.is_live(stream.key)

    asyncio.run(drive())


def test_a_departed_viewers_running_tty_probe_cannot_starve_reconnect(monkeypatch):
    # Cancelling an await cannot cancel a /proc walk that is already running.
    async def drive():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        started = asyncio.Event()
        release = threading.Event()

        def slow_probe(key):
            loop.call_soon_threadsafe(started.set)
            release.wait(10)

        monkeypatch.setattr(webterm.tty_health, "ensure_raw", slow_probe)
        task = asyncio.create_task(webterm._repair_tty(f"claude:{uuid.uuid4()}"))
        try:
            await asyncio.wait_for(started.wait(), 5)
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            assert await asyncio.wait_for(asyncio.to_thread(lambda: "render"), 2) == "render"
        finally:
            release.set()

    asyncio.run(drive())


def test_slow_websocket_backpressures_the_pty_until_each_send_completes(tmp_home, monkeypatch):
    """One bounded read in flight. Backpressure reaches the child through the kernel."""
    state = {}
    openpty, read = os.openpty, os.read
    reads = []

    def opened():
        master, slave = openpty()
        state["fd"] = master
        return master, slave

    def counted(fd, *args):
        if fd == state.get("fd") and len(reads) == 1 and not state.get("raced"):
            state["raced"] = True
            raise BlockingIOError(errno.EAGAIN, "readiness changed before read")
        data = read(fd, *args)
        if fd == state.get("fd") and data:
            reads.append(len(data))
        return data

    monkeypatch.setattr(os, "openpty", opened)
    monkeypatch.setattr(os, "read", counted)

    async def drive():
        stalled = asyncio.Event()
        resume = asyncio.Event()

        class SlowViewer(_Viewer):
            async def send_bytes(self, data):
                await super().send_bytes(data)
                stalled.set()
                await resume.wait()

        ws = SlowViewer()
        child = [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'x' * 262144)"]
        pump = asyncio.create_task(webterm.run(ws, child, cwd=str(tmp_home)))
        try:
            await asyncio.wait_for(stalled.wait(), 5)
            for _ in range(5):
                await asyncio.sleep(0)
            assert reads == [len(ws.output)]
            assert 0 < len(ws.output) <= 65536
            assert not os.get_blocking(state["fd"])
        finally:
            resume.set()
            await asyncio.wait_for(pump, 5)
        assert state["raced"]
        assert ws.output == b"x" * 262144
        assert not asyncio.get_running_loop().remove_reader(state["fd"])

    asyncio.run(drive())


def test_headless_eagain_then_natural_exit_preserves_delta_at_a_utf8_byte_boundary(
    tmp_home, monkeypatch
):
    # The first read was a false wakeup. Subsequent reads cover a multibyte stream longer
    # than a single PTY read. Reconnect with an offset inside a code point.
    stream = session_stream.SessionStream("claude", str(uuid.uuid4()))
    child = [sys.executable, "-c", "import sys; sys.stdout.buffer.write('λ'.encode() * 40000)"]
    monkeypatch.setattr(session_stream.ptybridge, "attach_argv", lambda **kw: child)
    read = os.read
    attempted = False

    def once(fd, *args):
        nonlocal attempted
        if fd == stream._master and not attempted:
            attempted = True
            raise BlockingIOError(errno.EAGAIN, "false wakeup")
        return read(fd, *args)

    monkeypatch.setattr(os, "read", once)

    async def drive():
        await stream.start()
        master = stream._master
        try:
            await asyncio.wait_for(stream.ended.wait(), 5)
            assert attempted
            assert not asyncio.get_running_loop().remove_reader(master)
            # Exercise the natural-end registry watcher, which owns close and reap.
            registry = session_stream.SessionRegistry()
            await asyncio.wait_for(registry._watch_end(stream.key, stream), 5)
            assert stream._master is None and stream._proc is None
            assert not session_input.is_live(stream.key)
            with pytest.raises(OSError):
                os.fstat(master)
        finally:
            await stream.stop()

        payload = "λ".encode() * 40000
        assert webterm._TOTALS[stream.key] == len(payload)
        ws = _Viewer()
        have = 17001
        await asyncio.wait_for(
            webterm.run(
                ws,
                ["/usr/bin/printf", "new"],
                cwd=str(tmp_home),
                buf_key=stream.key,
                cols=webterm.scrollback.ring_cols(stream.key),
                have=have,
            ),
            5,
        )
        assert ws.output == payload[have:] + b"new"
        assert {"t": "seq", "n": len(payload)} in ws.frames

    asyncio.run(drive())


@pytest.mark.parametrize("cause", ["stop", "demote", "disconnect", "heartbeat"])
def test_a_stalled_frame_releases_its_watcher_on_viewer_loss(tmp_home, monkeypatch, cause):
    """The child stops reading mid-frame. Even a disconnect behind it must tear down."""
    if cause == "disconnect":
        monkeypatch.setattr(webterm, "_OWNER_WRITE_STALL_S", 0.1)
    if cause == "heartbeat":
        monkeypatch.setattr(webterm, "_HEARTBEAT_INTERVAL_S", 0.05)
        monkeypatch.setattr(webterm, "_HELD_INPUT_TEARDOWN_S", 0.1)

    async def drive():
        loop = asyncio.get_running_loop()
        ready = asyncio.Event()
        waiting = asyncio.Event()
        stop = asyncio.Event()
        ping_failed = asyncio.Event()
        add_writer = loop.add_writer
        registered = set()

        def watch(fd, callback, *args):
            add_writer(fd, callback, *args)
            registered.add(fd)
            waiting.set()

        monkeypatch.setattr(loop, "add_writer", watch)

        class Writer(_Viewer):
            async def send_text(self, text):
                if cause == "heartbeat" and waiting.is_set() and json.loads(text)["t"] == "p":
                    ping_failed.set()
                    raise ConnectionError("viewer gone")

            async def send_bytes(self, data):
                ready.set()

            async def receive(self):
                await ready.wait()
                if self.attached.is_set():
                    return {"type": "websocket.disconnect"}
                self.attached.set()
                return {"bytes": b"x" * (256 * 1024)}

        # The child has a finite lifetime so a regression to a blocking write cannot wedge CI.
        script = "import os, time, tty; tty.setraw(0); os.write(1, b'ready'); time.sleep(8)"
        pump = asyncio.create_task(
            webterm.run(
                Writer(),
                [sys.executable, "-c", script],
                cwd=str(tmp_home),
                stop_event=stop if cause == "stop" else None,
                read_only_gate=stop if cause == "demote" else None,
            )
        )
        try:
            await asyncio.wait_for(waiting.wait(), 5)
            assert len(registered) == 1
            master = next(iter(registered))
            assert not os.get_blocking(master)
        finally:
            stop.set()
            await asyncio.wait_for(pump, 3)
        assert not loop.remove_writer(master)
        if cause == "heartbeat":
            assert ping_failed.is_set()

    asyncio.run(drive())
