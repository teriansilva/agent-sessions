"""The gate between applying a shared Library update and a launch that reads mirrors (#2128).

A shared item travels with its dependency closure (a playbook with the skills its roles name),
and one mirrored skill can serve several dependents. An update is applied as ONE closure, under
an apply journal (``library_sync``): readers must never run a closure half written. So:

* the apply holds this gate **exclusively** for the whole closure, from before its first write to
  after its commit record (or its rollback);
* a launch that resolves any mirror (a specialist's pinned skills, built into its skill bundle by
  ``skill_bundles``) holds it **shared** while it reads them. It WAITS for an apply in progress,
  at most :data:`WAIT_S`, and then is refused as *a shared item is updating* (a transient
  refusal: nothing was launched, and trying again is safe).

It is one advisory ``flock`` beside the Library stores (``<AGENT_SESSIONS_HOME>/
library-mirrors.lock``), so it orders processes, not only threads; a holder that dies releases
it. A launch that reads no mirror never touches it.

**The marker** (``library-mirrors.applying``, beside the lock) is up from before an apply's first
write until its commit record or its complete rollback. A crash, or a rollback that fails,
leaves it up: a reader that gets the gate while it is up is refused as *updating* all the same,
and no apply starts, until ``library_sync.recover`` has undone what was written and takes it
down. So no reader sees an uncommitted closure even when the gate was released early.
"""

from __future__ import annotations

import contextlib
import fcntl
import os
import time
from collections.abc import Iterator
from pathlib import Path

LOCK_NAME = "library-mirrors.lock"
MARK_NAME = "library-mirrors.applying"
#: How long a launch waits for an apply in progress before it is refused (the P0 board's
#: "nothing launched after 20 seconds").
WAIT_S = 20.0
#: How long an apply waits for launches that are reading mirrors right now.
APPLY_WAIT_S = 30.0
_POLL_S = 0.05
UPDATING = "a shared item is updating; nothing was started, try again in a moment"


class Updating(RuntimeError):
    """The gate could not be had in time: an update is being applied (or a launch reads)."""

    def __init__(self, detail: str = UPDATING) -> None:
        super().__init__(detail)


def path() -> Path:
    home = os.environ.get("AGENT_SESSIONS_HOME") or "~/.local/share/agent-sessions"
    return Path(home).expanduser().absolute() / LOCK_NAME


def _mark_path() -> Path:
    return path().with_name(MARK_NAME)


def mark() -> None:
    """Raise the marker, durably, before an apply's first write."""
    p = _mark_path()
    p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, b"applying\n")
        os.fsync(fd)
    finally:
        os.close(fd)
    dfd = os.open(p.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def unmark() -> None:
    """Take the marker down after a commit record or a complete rollback."""
    try:
        os.unlink(_mark_path())
    except FileNotFoundError:
        pass


def marked() -> bool:
    return os.path.lexists(_mark_path())


def _open() -> int:
    p = path()
    p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    return os.open(p, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)


@contextlib.contextmanager
def _held(mode: int, timeout: float) -> Iterator[None]:
    fd = _open()
    try:
        deadline = time.monotonic() + timeout
        while True:
            try:
                fcntl.flock(fd, mode | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise Updating() from None
                time.sleep(_POLL_S)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


@contextlib.contextmanager
def reading(timeout: float = WAIT_S) -> Iterator[None]:
    """Shared: a launch reading mirrors. Raises :class:`Updating` past ``timeout``, and while
    the marker says an apply is not settled."""
    with _held(fcntl.LOCK_SH, timeout):
        if marked():
            raise Updating()
        yield


def applying(timeout: float = APPLY_WAIT_S) -> contextlib.AbstractContextManager[None]:
    """Exclusive: one closure apply (or its rollback). Raises :class:`Updating` past
    ``timeout``."""
    return _held(fcntl.LOCK_EX, timeout)
