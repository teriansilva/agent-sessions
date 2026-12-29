"""A writable master can still return EAGAIN, even on a pinned duplicate (#630)."""

from __future__ import annotations

import asyncio
import errno
import fcntl
import json
import os
import resource
import threading
import uuid

import pytest

from agent_sessions import handoff, session_input, tty_health, webterm


class _ShortWrites:
    """Race the first and third writes, and let the kernel take only two bytes otherwise."""

    def __init__(self, demote=None):
        self.attempts = 0
        self.sent = bytearray()
        self.demote = demote

    def __getattr__(self, name):
        return getattr(os, name)

    def write(self, fd, data):
        self.attempts += 1
        if self.attempts in (1, 3):
            if self.demote:
                self.demote.set()
            raise BlockingIOError(errno.EAGAIN, "room consumed after the readiness check")
        n = os.write(fd, data[:2])
        self.sent.extend(data[:n])
        return n


@pytest.fixture
def master():
    fd, slave = os.openpty()
    try:
        os.set_blocking(fd, False)
        yield fd
    finally:
        os.close(fd)
        os.close(slave)


def test_handoff_retries_the_guarded_first_byte_and_keeps_the_partial_suffix(
    tmp_home, master, monkeypatch
):
    race = _ShortWrites()
    monkeypatch.setattr(webterm, "os", race)
    first = handoff.first_write_if_claimed
    checks = []

    def guarded(key, write):
        checks.append(key)
        return first(key, write)

    monkeypatch.setattr(handoff, "first_write_if_claimed", guarded)
    key = handoff.commit(
        handoff.create_handle("", "claude", "dispatch", "Seed", cwd="/tmp", guard_secrets=True)
    )["id"]
    try:
        assert webterm._deliver_seed(master, key, None)
        assert checks == [key, key]
        assert race.sent == session_input.bracketed_paste("Seed")
        assert not webterm._deliver_seed(master, key, None)
    finally:
        handoff.reset_for_tests()


@pytest.mark.parametrize("revoke", [False, True])
def test_shared_writer_rechecks_authority_until_byte_one_then_finishes_the_paste(
    tmp_home, master, monkeypatch, revoke
):
    race = _ShortWrites()
    monkeypatch.setattr(session_input, "os", race)
    monkeypatch.setattr(tty_health, "ensure_raw", lambda _: tty_health.Verdict(tty_health.UNKNOWN))
    key = f"claude:{uuid.uuid4()}"
    payload = session_input.bracketed_paste("Test")
    with session_input.writer_registered(key, master, threading.Lock(), "headless"):
        outcome = session_input.send_input(
            key,
            payload,
            require_quiet=False,
            # Revoke after a zero-byte attempt, or only after two bytes have committed.
            policy_fingerprint=lambda: race.attempts >= (1 if revoke else 2),
        )
    if revoke:
        assert outcome.state == "stale"
        assert not race.sent
    else:
        assert outcome.ok
        assert race.sent == payload


def test_a_large_descriptor_number_can_still_send_input(tmp_home, master, monkeypatch):
    # A busy installation can have descriptors above FD_SETSIZE. Force only the borrowed
    # duplicate high without opening a thousand files or changing the runner's limits.
    limit, _ = resource.getrlimit(resource.RLIMIT_NOFILE)
    if 0 < limit <= 1024:
        pytest.skip("soft fd limit below FD_SETSIZE + 1")

    class HighFd:
        def __getattr__(self, name):
            return getattr(os, name)

        def dup(self, fd):
            return fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 1024)

    monkeypatch.setattr(session_input, "os", HighFd())
    monkeypatch.setattr(tty_health, "ensure_raw", lambda _: tty_health.Verdict(tty_health.UNKNOWN))
    key = f"claude:{uuid.uuid4()}"
    with session_input.writer_registered(key, master, threading.Lock(), "attached"):
        assert session_input.send_input(key, b"Hello", require_quiet=False).ok


@pytest.mark.parametrize("demote", [False, True])
def test_websocket_retries_a_short_paste_in_order_only_while_still_owner(
    tmp_path, monkeypatch, demote
):
    gate = asyncio.Event()
    race = _ShortWrites(gate if demote else None)
    monkeypatch.setattr(webterm, "os", race)
    paste = b"\x1b[200~Paste\x1b[201~"

    class Viewer:
        def __init__(self):
            self.frames = iter(
                [
                    {"text": json.dumps({"t": "i", "d": paste.decode()})},
                    {"bytes": b"\r"},
                    {"type": "websocket.disconnect"},
                ]
            )

        async def receive(self):
            return next(self.frames)

        async def send_bytes(self, data):
            pass

        async def send_text(self, text):
            pass

        async def close(self, **kwargs):
            pass

    async def drive():
        await asyncio.wait_for(
            webterm.run(Viewer(), ["/bin/cat"], cwd=str(tmp_path), read_only_gate=gate), 5
        )

    asyncio.run(drive())
    assert race.attempts
    assert race.sent == (b"" if demote else paste + b"\r")


@pytest.mark.parametrize(
    ("queue", "fault"),
    [
        (queue, fault)
        for queue in ("repair", "seed")
        for fault in ("cancel", "before_first", "zero", "error", "demote", "complete")
    ]
    + [("teardown", fault) for fault in ("full", "zero", "error", "complete")]
    + [("seed", "locked")],
)
def test_a_queued_enter_never_follows_abandoned_input(tmp_home, monkeypatch, queue, fault):
    """The client disappears after a paste and Enter have BOTH entered a hold.

    The master accepts two bytes, blocks, then would accept Enter during teardown.
    Only a complete paste can be followed by Enter, including on the cancellation flush.
    """
    paste = b"\x1b[200~draft\x1b[201~"
    frames = [b"draft" if fault == "locked" else paste, b"\r"]
    queued = asyncio.Event()
    blocked = threading.Event()
    gate = asyncio.Event()
    disconnected = asyncio.Event()
    sent = bytearray()

    class Writer:
        def __getattr__(self, name):
            return getattr(os, name)

        def write(self, fd, data):
            if queue == "teardown" and fault == "complete" and not sent:
                data = data[:2]  # the flush can still finish an immediately writable suffix
            if data != b"\r" and fault != "complete":
                if not sent and fault != "before_first":
                    data = data[:2]
                else:
                    blocked.set()
                    if fault == "zero":
                        return 0
                    if fault == "error":
                        raise OSError(errno.EIO, "PTY closed")
                    if fault == "demote":
                        gate.set()
                    raise BlockingIOError(errno.EAGAIN, "PTY full")
            n = os.write(fd, data)
            sent.extend(data[:n])
            return n

    class Viewer:
        async def receive(self):
            if frames:
                return {"bytes": frames.pop(0)}
            queued.set()
            await asyncio.Future()

        async def send_bytes(self, data):
            pass

        async def send_text(self, text):
            leave = queued.is_set() if queue == "teardown" else blocked.is_set()
            if json.loads(text)["t"] == "p" and leave:
                disconnected.set()
                raise ConnectionError("heartbeat failed")

        async def close(self):
            pass

    async def repair(_key):
        if queue == "teardown":
            await asyncio.Future()  # this queue first drains during cancellation
        if queue == "repair":
            await queued.wait()

    async def deliver(fd, _seed, _key, lock):
        os.close(fd)
        await queued.wait()
        if fault == "locked":
            # A competing writer holds the lock until just before replay cancellation.
            assert lock.acquire(blocking=False)
            unregister = session_input.unregister_writer

            def unlock(*args):
                lock.release()
                unregister(*args)

            monkeypatch.setattr(session_input, "unregister_writer", unlock)
            blocked.set()
        return True

    wait = webterm._wait_pty

    async def readiness(fd, *, writing=False, until=None):
        if writing and blocked.is_set() and not gate.is_set():
            await asyncio.Future()  # EAGAIN persists until the heartbeat cancels this write
        await wait(fd, writing=writing, until=until)

    def busy(*_args):
        # The complete case is cancelled between the two frames, during paste intake.
        blocked.set()
        return True

    monkeypatch.setattr(webterm, "os", Writer())
    monkeypatch.setattr(webterm, "_wait_pty", readiness)
    monkeypatch.setattr(webterm, "_repair_tty", repair)
    monkeypatch.setattr(webterm, "_deliver_seed_via_pool", deliver)
    monkeypatch.setattr(webterm.scrollback, "first_paint_seen", lambda *_: True)
    monkeypatch.setattr(webterm.scrollback, "has_mode", lambda *_: True)
    monkeypatch.setattr(tty_health, "agent_input", lambda *_: None)
    monkeypatch.setattr(tty_health, "agent_process", lambda *_: (1, 1))
    monkeypatch.setattr(tty_health, "agent_busy", busy)
    monkeypatch.setattr(webterm, "_SEED_SETTLE_S", 0)
    monkeypatch.setattr(webterm, "_SEED_QUIET_S", 0)
    monkeypatch.setattr(webterm, "_HEARTBEAT_INTERVAL_S", 0.01)
    monkeypatch.setattr(webterm, "_HELD_INPUT_TEARDOWN_S", 0.03)
    key = f"claude:{uuid.uuid4()}"

    async def drive():
        await asyncio.wait_for(
            webterm.run(
                Viewer(),
                ["/bin/cat"],
                cwd=str(tmp_home),
                buf_key=key,
                seed_key=key if queue == "seed" else None,
                read_only_gate=gate,
            ),
            5,
        )

    asyncio.run(drive())
    assert queued.is_set() and (queue == "teardown" or blocked.is_set())
    if queue == "teardown" or fault in {"cancel", "before_first", "locked", "complete", "demote"}:
        # Even a demoted tab must keep receiving output until its own disconnect.
        assert disconnected.is_set()
    if fault == "complete":
        assert sent == paste + b"\r"
    elif fault in {"before_first", "locked"}:
        assert not sent
    else:
        assert sent == paste[:2]
