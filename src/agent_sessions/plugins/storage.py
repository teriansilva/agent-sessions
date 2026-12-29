"""Operator-owned plugin state outside all artifact trees (#1259).

Directory traversal is descriptor-relative and refuses symlinks and foreign write access.
Stable sidecar locks serialize mutations; atomicjson supplies fsync + atomic replacement.
Read/write bounds use the same formatted representation; the manager reserves a bounded
extension for revocation and bounded outcomes while ordinary writes retain the default limit.
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import stat
import time
from collections.abc import Iterator
from pathlib import Path

from ..atomicjson import atomic_write_json
from ..error_text import said
from . import plugin_state_home, plugins_home, provenance

MAX_STATE_BYTES = 8 * 1024 * 1024


#: What a busy plugin store refuses as (#2934): the setup flow waits its turn on it.
OPERATION_BUSY = "operation_busy"


class StateError(ValueError):
    #: What was refused, by name, for a page that acts on it; ``None`` for most.
    refusal: str | None = None


class LockBusy(StateError):
    """Transient lock contention, distinct from an invalid or unreadable state."""

    refusal = OPERATION_BUSY


#: Set once, for the whole process, by a process that must leave shared state exactly as it found
#: it: the release-skew admission helper (#2165), whose parent already holds the ``launch`` lock.
_PERSIST_NOTHING = False


def persist_nothing() -> None:
    """From now on this process takes no plugin-state lock and writes no plugin state: either
    raises `StateError`, and a roster save is refused too (`roster_state.save`). One way only."""
    global _PERSIST_NOTHING
    _PERSIST_NOTHING = True


def persists_nothing() -> bool:
    return _PERSIST_NOTHING


@contextlib.contextmanager
def directory(path: Path) -> Iterator[int]:
    path = path.absolute()
    if ".." in path.parts:
        raise StateError(
            said(
                "plugin directories must be normalized",
                "errorsAgents.state.pluginDirectoriesNormalized",
            )
        )
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        parts = path.parts[1:]
        provenance._check_dir_st(os.fstat(fd), fd, "/", last=not parts)
        for index, part in enumerate(parts):
            try:
                os.mkdir(part, mode=0o700, dir_fd=fd)
                os.fsync(fd)
            except FileExistsError:
                pass
            child = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd
            )
            os.close(fd)
            fd = child
            provenance._check_dir_st(os.fstat(fd), fd, str(path), last=index == len(parts) - 1)
        yield fd
    finally:
        os.close(fd)


#: `root`'s separation verdict for the newest (state, artifacts) pair, and when it was reached.
#: Every native-state path is built through `root`, hundreds of times per list poll, and the two
#: `realpath` resolutions were most of that cost. A configuration guard, not the read boundary:
#: every open is still verified component by component (`provenance.open_verified`).
_ROOT_CHECKED: tuple[tuple[Path, Path], float] | None = None
_ROOT_CHECK_TTL_S = 5.0


def root() -> Path:
    global _ROOT_CHECKED
    state, artifacts = plugin_state_home().absolute(), plugins_home().absolute()
    checked = _ROOT_CHECKED
    now = time.monotonic()
    if (
        checked is not None
        and checked[0] == (state, artifacts)
        and now - checked[1] < _ROOT_CHECK_TTL_S
    ):
        return state
    if os.path.commonpath(
        [os.path.realpath(state), os.path.realpath(artifacts)]
    ) == os.path.realpath(artifacts):
        raise StateError(
            said(
                "plugin state must be outside the artifact directory",
                "errorsAgents.state.pluginStateOutsideArtifact",
            )
        )
    _ROOT_CHECKED = ((state, artifacts), now)
    return state


@contextlib.contextmanager
def locked(name: str, *, wait: float = 2) -> Iterator[Path]:
    if not name or any(c not in "abcdefghijklmnopqrstuvwxyz0123456789-." for c in name):
        raise StateError(said("invalid state name", "errorsAgents.state.invalidStateName"))
    if _PERSIST_NOTHING:
        raise StateError(
            said(
                "this process takes no plugin-state lock",
                "errorsAgents.state.processTakesPluginState",
            )
        )
    path = root() / name
    with directory(path.parent) as dfd:
        fd = os.open(
            name + ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dfd
        )
        try:
            st = os.fstat(fd)
            if (
                not stat.S_ISREG(st.st_mode)
                or st.st_uid != os.geteuid()
                or st.st_nlink != 1
                or st.st_mode & 0o077
            ):
                raise StateError(
                    said("plugin lock is not private", "errorsAgents.state.pluginLockPrivate")
                )
            deadline = time.monotonic() + wait
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise LockBusy(
                            said(
                                "another plugin operation is busy",
                                "errorsAgents.manager.operationBusy",
                            )
                        ) from None
                    time.sleep(0.02)
            yield path
        finally:
            os.close(fd)


def read(path: Path, *, max_bytes: int | None = None) -> dict | None:
    limit = MAX_STATE_BYTES if max_bytes is None else max_bytes
    try:
        fd, _ = provenance.open_verified(str(path), canonicalize=False)
    except FileNotFoundError:
        return None
    try:
        st = os.fstat(fd)
        # Atomic replacement can unlink this already verified open snapshot. Zero links is
        # safe for a read-only descriptor; multiple links still violate private-state ownership.
        if st.st_uid != os.geteuid() or st.st_nlink > 1 or st.st_mode & 0o077:
            raise StateError(
                said("plugin state is not private", "errorsAgents.state.pluginStatePrivate")
            )
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise StateError(
                said("plugin state is too large", "errorsAgents.state.pluginStateTooLarge")
            )
        doc = json.loads(data)
        if not isinstance(doc, dict):
            raise ValueError
        return doc
    except (ValueError, UnicodeError):
        raise StateError(
            said(
                "plugin state is unreadable; it was left untouched",
                "errorsAgents.state.pluginStateUnreadableLeft",
            )
        ) from None
    finally:
        os.close(fd)


def write(path: Path, doc: dict, *, max_bytes: int | None = None) -> None:
    # Called only while locked() owns the already verified parent and stable sidecar.
    # Match atomic_write_json exactly, including indentation, ordering and UTF-8 encoding.
    if _PERSIST_NOTHING:
        raise StateError(
            said(
                "this process writes no plugin state",
                "errorsAgents.state.processWritesPluginState",
            )
        )
    limit = MAX_STATE_BYTES if max_bytes is None else max_bytes
    if len(json.dumps(doc, indent=2, sort_keys=True).encode("utf-8")) > limit:
        raise StateError(
            said("plugin state is too large", "errorsAgents.state.pluginStateTooLarge")
        )
    atomic_write_json(path, doc)
