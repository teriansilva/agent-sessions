"""The browser HQ opens websites with (#2909): fetched, checked and installed. Invariant:
`hq-browser.md`.

One build of Chromium's headless shell is pinned here, per machine, by version, size and SHA-256. A
newer one comes with a new version of the app, never by itself. It is fetched only for a caller that
says it is wanted (`hq_web_settings.on`: approved, and switched on), asked again for every piece, so
switching off ends a running download.

``$AGENT_SESSIONS_HOME/browser/``: ``<version>/`` is an installed build, complete as soon as it has
its name; ``<version>.part`` a download that stopped half-way and goes on where it was, also after a
restart. The archive is unpacked only when all of it matches the pin. One instance fetches at a time
(a lock file); older versions go once the new one is there.
"""

from __future__ import annotations

import contextlib
import errno
import fcntl
import hashlib
import logging
import os
import platform
import re
import shutil
import tempfile
import threading
import time
import zipfile
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger(__name__)

BINARY = "chrome-headless-shell"
VERSION = "159.0.8154.112"
_BASE = "https://storage.googleapis.com/chrome-for-testing-public"


@dataclass(frozen=True)
class Pin:
    platform: str
    sha256: str
    size: int

    @property
    def url(self) -> str:
        return f"{_BASE}/{VERSION}/{self.platform}/{BINARY}-{self.platform}.zip"


PINS = {
    "x86_64": Pin(
        "linux64", "698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802", 131970436
    ),
    "aarch64": Pin(
        "linux-arm64", "c9133d3f2ab193c266b6b5611e65d30813c8168896e15d00440df4030757bd00", 130065932
    ),
}
#: What the archive may unpack to.
UNPACKED_MAX = 1024 * 1024 * 1024
#: No byte for this long is a broken connection. There is no limit for the whole: a slow line needs
#: half an hour.
READ_TIMEOUT_S = 60.0
#: Attempts without any progress before it gives up, and the wait between two.
ATTEMPTS = 5
RETRY_S = 5.0
_VERSION_RE = re.compile(r"\A\d+(?:\.\d+){3}\Z")

#: Why there is no browser: codes the interface has words for.
ERRORS = ("network", "checksum", "space", "failed")


class InstallError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class _Unwanted(Exception):
    """Switched off meanwhile."""


_lock = threading.Lock()
_thread: threading.Thread | None = None
_done = 0
_error = ""


def pin() -> Pin | None:
    """This machine's build, or None when there is none for it."""
    return PINS.get(platform.machine()) if platform.system() == "Linux" else None


def root() -> Path:
    prefix = os.environ.get("AGENT_SESSIONS_HOME") or "~/.local/share/agent-sessions"
    return Path(prefix).expanduser() / "browser"


def folder() -> Path:
    """Where the pinned build is, once it is installed."""
    return root() / VERSION


def installed() -> bool:
    return os.access(folder() / BINARY, os.X_OK)


def running() -> bool:
    return _thread is not None and _thread.is_alive()


def status() -> dict:
    """``state``: ``none``, ``downloading``, ``ready``, ``failed`` (with ``error``) or
    ``unsupported`` (no build for this machine). Blocking."""
    p = pin()
    if p is None:
        state = "unsupported"
    elif installed():
        state = "ready"
    elif running():
        state = "downloading"
    else:
        state = "failed" if _error else "none"
    return {
        "version": VERSION,
        "state": state,
        "size": p.size if p else 0,
        "done": min(_done, p.size) if p and state == "downloading" else 0,
        "error": _error if state == "failed" else "",
    }


def _part() -> Path:
    return root() / f"{VERSION}.part"


def _arrived() -> int:
    """Bytes a stopped download left."""
    try:
        return _part().stat().st_size
    except OSError:
        return 0


def fetch(wanted: Callable[[], bool]) -> bool:
    """Start the download in the background unless the browser is there, it already runs, or it
    isn't ``wanted``. Whether it runs now. Blocking for a moment."""
    global _thread, _error, _done
    p = pin()
    if p is None or not wanted() or installed():
        return False
    with _lock:
        if running():
            return True
        _error, _done = "", _arrived()
        _thread = threading.Thread(
            target=_run, args=(p, wanted), name="hq-browser-fetch", daemon=True
        )
        _thread.start()
    return True


def _run(p: Pin, wanted: Callable[[], bool]) -> None:
    global _error
    try:
        install(p, wanted)
    except _Unwanted:
        log.info("hq browser: the download was ended, it isn't wanted any more")
    except InstallError as e:
        _error = e.code
        log.warning("hq browser: not installed (%s)", e.code)
    except OSError as e:
        _error = "space" if e.errno in (errno.ENOSPC, errno.EDQUOT) else "failed"
        log.warning("hq browser: not installed", exc_info=True)
    except Exception:  # noqa: BLE001 — a thread's end is said, never silent
        _error = "failed"
        log.warning("hq browser: not installed", exc_info=True)


@contextlib.contextmanager
def _only_one(wanted: Callable[[], bool]) -> Iterator[None]:
    """The one download on this computer. Another instance's is waited for."""
    fd = os.open(root() / ".lock", os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if not wanted():
                    raise _Unwanted from None
                time.sleep(1)
        yield
    finally:
        os.close(fd)


def install(p: Pin, wanted: Callable[[], bool]) -> None:
    """Fetch, check, unpack. Blocking, for minutes."""
    root().mkdir(parents=True, exist_ok=True, mode=0o700)
    with _only_one(wanted):
        if installed():
            return
        for old in root().glob("unpack-*"):  # a process that died while unpacking
            shutil.rmtree(old, ignore_errors=True)
        part = _part()
        try:
            _download(p, part, wanted)
        except _Unwanted:
            part.unlink(missing_ok=True)
            raise
        _unpack(part)
        part.unlink(missing_ok=True)
        _drop_others()


def _download(p: Pin, part: Path, wanted: Callable[[], bool]) -> None:
    global _done
    idle = 0
    while True:
        had = _arrived()
        if had > p.size:
            part.unlink()
            had = 0
        _done = had
        if had == p.size:
            break
        if not wanted():
            raise _Unwanted
        try:
            with part.open("ab") as out:
                for chunk in _fetch(p.url, had):
                    if had + len(chunk) > p.size:
                        break  # more than the pin says: the check below refuses it
                    out.write(chunk)
                    had += len(chunk)
                    _done = had
                    idle = 0
                    if not wanted():
                        raise _Unwanted
        except InstallError:
            pass
        if had < p.size:
            idle += 1
            if idle >= ATTEMPTS:
                raise InstallError("network")
            time.sleep(RETRY_S)
    digest = hashlib.sha256()
    with part.open("rb") as f:
        while block := f.read(1 << 20):
            digest.update(block)
    if digest.hexdigest() != p.sha256:
        part.unlink()
        raise InstallError("checksum")


def _fetch(url: str, offset: int) -> Iterator[bytes]:
    """The archive from ``offset`` on: one anonymous GET of a pinned address, TLS verified, no
    redirect, no ambient proxy. Its bytes are used only after the check of the whole."""
    import httpx

    headers = {"Range": f"bytes={offset}-"} if offset else {}
    try:
        with httpx.stream(
            "GET", url, headers=headers, follow_redirects=False, timeout=READ_TIMEOUT_S,
            trust_env=False,
        ) as r:  # fmt: skip
            if r.status_code != (206 if offset else 200):
                raise InstallError("network")
            yield from r.iter_bytes(1 << 18)
    except httpx.HTTPError:
        raise InstallError("network") from None


def _unpack(archive: Path) -> None:
    """The archive's one folder becomes ``<version>/``, in one rename."""
    work = Path(tempfile.mkdtemp(prefix="unpack-", dir=root()))
    try:
        with zipfile.ZipFile(archive) as z:
            if sum(i.file_size for i in z.infolist()) > UNPACKED_MAX:
                raise InstallError("failed")
            z.extractall(work / "x")  # keeps every name below the folder, and makes no links
        (top,) = (work / "x").iterdir()
        (top / BINARY).chmod(0o755)
        if folder().exists():  # there, but without a browser that can run
            shutil.rmtree(folder())
        top.rename(folder())
    except (zipfile.BadZipFile, ValueError, FileNotFoundError):
        raise InstallError("failed") from None
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _drop_others() -> None:
    """Other versions this module installed or began."""
    for other in root().iterdir():
        name = other.name.removesuffix(".part")
        if name != VERSION and _VERSION_RE.match(name):
            if other.is_dir() and not other.is_symlink():
                shutil.rmtree(other, ignore_errors=True)
            else:
                other.unlink(missing_ok=True)
