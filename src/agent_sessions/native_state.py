"""Private shared state for native API sessions and their worker generations (#1278).

Everything lives under ``<plugin state>/native/``, which every app instance sharing the source
stores must share (with the lock and runtime directories, see ``native-ownership.md``). Files
are private JSON written atomically; a per-session flock serializes every lifecycle change.

* ``<uuid>.json`` — the session record: adapter, source, cwd, requested model, the private
  creation owner token, the bound native id, the CURRENT worker generation and the closed gate.
* ``workers/<worker_id>/config.json`` — the one private document a worker reads at start: its
  capability and the reviewed launch inputs. Nothing in it is accepted from a browser.
* ``workers/<worker_id>/lifecycle.json`` — launch intent, the pinned systemd invocation and the
  worker's own phase reports.

A generation is launched at most once. The session record names exactly one current generation;
a worker that starts and finds itself not current (or the gate closed) exits before it creates
any native child, so a late start of an old generation can never produce a second writer.
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import stat
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Iterator
from pathlib import Path

from . import dirnames
from .error_text import said
from .plugins import storage

MAX_RECORD_BYTES = 256 * 1024
_LOCK_WAIT = 10.0


class StateError(RuntimeError):
    pass


class LockBusy(StateError):
    """Transient lifecycle contention; no admission decision has been made yet."""


def _uuid(value: object, name: str = "identity") -> str:
    try:
        parsed = uuid.UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        raise StateError(f"invalid native {name}") from None
    if str(parsed) != value:
        raise StateError(f"invalid native {name}")
    return value


def root() -> Path:
    return storage.root() / "native"


def record_paths(directory: Path | None = None) -> list[Path]:
    """Every session record's path. A store that was never created holds none; one that can't be
    listed raises ``OSError``, never reads as empty."""
    try:
        return dirnames.paths(root() if directory is None else directory, ".json")
    except FileNotFoundError:
        return []


def session_path(session_id: str) -> Path:
    return root() / f"{_uuid(session_id, 'session id')}.json"


def worker_dir(worker_id: str) -> Path:
    return root() / "workers" / _uuid(worker_id, "worker id")


def ensure_dir(path: Path) -> None:
    """Create/verify a private directory chain (descriptor-relative, no symlinks)."""
    try:
        with storage.directory(path):
            pass
    except (OSError, ValueError, storage.StateError) as exc:
        raise StateError(
            said(
                f"native state directory is unavailable: {exc}",
                "errorsApiSessions.state.nativeStateDirectoryUnavailable",
                error=str(exc),
            )
        ) from None


@contextlib.contextmanager
def session_lock(session_id: str, *, wait: float = _LOCK_WAIT) -> Iterator[None]:
    """The per-session lifecycle fence: launch, close and recovery all hold it.

    Holding it while a launch runs is what makes "closed AND drained" a single observation:
    a closer that acquired this lock knows no launch of that session is outstanding.
    """
    _uuid(session_id, "session id")
    directory = root() / "locks"
    ensure_dir(directory)
    fd = os.open(
        directory / f"{session_id}.lock",
        os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o600,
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
                said(
                    "native session lock is not private",
                    "errorsApiSessions.state.nativeSessionLockPrivate",
                )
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
                            "another native lifecycle operation is busy",
                            "errorsApiSessions.state.anotherNativeLifecycleOperation",
                        )
                    ) from None
                time.sleep(0.02)
        yield
    finally:
        os.close(fd)


#: Verified reads, by path: ``(identity, document as JSON)``. Every list poll and background pass
#: re-reads every session record and its worker's sidecars, and closed sessions' records are never
#: removed, so most of those reads see a file that has not changed since the last pass. A verified
#: open walks and checks the whole directory chain (~9x a plain read), which made these passes the
#: app's main steady CPU cost. A file whose identity is unchanged is the bytes that were verified.
_READ_CACHE: OrderedDict[str, tuple[tuple, str]] = OrderedDict()
_READ_CACHE_LOCK = threading.Lock()
_READ_CACHE_MAX = 4096
#: At most 64 MiB of ASCII JSON, plus keys, identities and container overhead. An unusually
#: large config still reads through the normal verification path, without displacing small ones.
_READ_CACHE_ENTRY_BYTES = 16 * 1024
#: Under pressure admit one in eight different misses, or an immediate repeat. Retain at
#: most seven names, never their payloads. A scan just above capacity otherwise evicts
#: each record right before it is read again (#2680).
_READ_MISSES: set[str] = set()
_READ_ADMIT_EVERY = 8
#: A file changed this recently is never cached: timestamps can be coarse, so a newer version, or a
#: recycled inode, could otherwise carry the identity of the cached one (git's "racy" rule).
_READ_CACHE_SETTLE_S = 2.0


def _identity(path: Path) -> tuple | None:
    """Identify a verified regular file without following a final symlink. Compare access
    attributes directly as well. A chmod can share a timestamp tick with the original write."""
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    return (
        st.st_dev,
        st.st_ino,
        st.st_size,
        st.st_mtime_ns,
        st.st_ctime_ns,
        st.st_mode,
        st.st_uid,
        st.st_gid,
        st.st_nlink,
    )


def read(path: Path) -> dict | None:
    """The record at ``path``, as `storage.read` verifies it. A version already read through that
    verification is served from `_READ_CACHE` while its identity is unchanged, parsed afresh, so no
    caller can alter what the next one reads."""
    key = str(path)
    before = _identity(path)
    if before is not None:
        with _READ_CACHE_LOCK:
            hit = _READ_CACHE.get(key)
        if hit is not None and hit[0] == before:
            return json.loads(hit[1])
    try:
        doc = storage.read(path, max_bytes=MAX_RECORD_BYTES)
    except (OSError, storage.StateError) as exc:
        raise StateError(
            said(
                f"native state is unreadable: {exc}",
                "errorsApiSessions.state.nativeStateUnreadable",
                error=str(exc),
            )
        ) from None
    after = _identity(path)
    settled = after is not None and time.time_ns() - after[4] > _READ_CACHE_SETTLE_S * 1e9
    payload = None
    if doc is not None and after == before and settled and after[2] <= _READ_CACHE_ENTRY_BYTES:
        # Count the actual cached representation too: e.g. non-ASCII text expands when escaped.
        payload = json.dumps(doc)
    with _READ_CACHE_LOCK:
        if payload is None or len(payload) > _READ_CACHE_ENTRY_BYTES:
            _READ_CACHE.pop(key, None)
            _READ_MISSES.discard(key)
            return doc
        if key not in _READ_CACHE and len(_READ_CACHE) >= _READ_CACHE_MAX:
            if key not in _READ_MISSES:
                if len(_READ_MISSES) < _READ_ADMIT_EVERY - 1:
                    _READ_MISSES.add(key)
                    return doc
                _READ_MISSES.clear()
            _READ_CACHE.popitem(last=False)
        _READ_MISSES.discard(key)
        _READ_CACHE[key] = (after, payload)
    return doc


def write(path: Path, doc: dict) -> None:
    ensure_dir(path.parent)
    try:
        storage.write(path, doc, max_bytes=MAX_RECORD_BYTES)
    except (OSError, ValueError, storage.StateError) as exc:
        raise StateError(
            said(
                f"native state could not be written: {exc}",
                "errorsApiSessions.state.nativeStateCouldWritten",
                error=str(exc),
            )
        ) from None


def read_session(session_id: str) -> dict | None:
    return read(session_path(session_id))


def write_session(session_id: str, doc: dict) -> None:
    write(session_path(session_id), doc)


def read_config(worker_id: str) -> dict | None:
    return read(worker_dir(worker_id) / "config.json")


def write_config(worker_id: str, doc: dict) -> None:
    write(worker_dir(worker_id) / "config.json", doc)


def read_lifecycle(worker_id: str) -> dict:
    return read(worker_dir(worker_id) / "lifecycle.json") or {}


def update_lifecycle(worker_id: str, **fields) -> dict:
    """Merge fields under the worker's own sidecar lock (worker and web both report here)."""
    path = worker_dir(worker_id) / "lifecycle.json"
    ensure_dir(path.parent)
    fd = os.open(
        path.parent / "lifecycle.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600
    )
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        doc = read(path) or {}
        doc.update(fields)
        write(path, doc)
        return doc
    finally:
        os.close(fd)


def admitted(session_id: str, worker_id: str) -> bool:
    """Is this generation the session's current, open one? Read under the caller's lock."""
    record = read_session(session_id)
    return (
        record is not None
        and record.get("current_worker") == worker_id
        and record.get("closed") is not True
    )


LEASES = "native-leases"


def lease(release: Path | None, worker_id: str, *, remove: bool = False) -> None:
    """Hold (or drop) a generation's release lease under the installer's prune lock (#1278).

    `install.sh` prunes under ``<prefix>/.release-prune.lock`` and never removes a release
    with a lease, so a worker's code cannot disappear while it runs. Shared with the worker,
    which drops its own lease as its last act.
    """
    if release is None:
        return
    _uuid(worker_id, "worker id")
    lock = release.parent.parent / ".release-prune.lock"
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        leases = release / LEASES
        if remove:
            with contextlib.suppress(FileNotFoundError):
                (leases / worker_id).unlink()
            return
        if not release.is_dir():
            raise StateError(
                said(
                    "the installed release is no longer present",
                    "errorsApiSessions.state.installedReleaseLongerPresent",
                )
            )
        leases.mkdir(mode=0o700, exist_ok=True)
        entry = os.open(leases / worker_id, os.O_CREAT | os.O_WRONLY | os.O_CLOEXEC, 0o600)
        os.fsync(entry)
        os.close(entry)
        dfd = os.open(leases, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        os.close(fd)


def forget_config(worker_id: str) -> None:
    """A proved-gone generation's config (it holds the capability) has no further use."""
    with contextlib.suppress(FileNotFoundError):
        (worker_dir(worker_id) / "config.json").unlink()
