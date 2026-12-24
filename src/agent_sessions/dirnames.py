"""The names in a directory, read without giving up the interpreter lock per entry (#2877).

``os.listdir`` and ``os.scandir`` release the interpreter lock around EVERY ``readdir(3)`` call. A
release costs nothing in an idle process. In a busy one another thread takes the lock each time and
keeps it for up to a switch interval (5 ms), so listing the ~12,000 lock files a long-lived install
holds took seconds, inside the launch admission lock. ``getdents64(2)`` returns thousands of
entries per call, and the lock is released once per call.

Same names and the same ``OSError`` as ``os.listdir``, in directory order. Anywhere but Linux, or
where the C library has no ``getdents64``, this IS ``os.listdir``.
"""

from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path

_BUFFER_BYTES = 256 * 1024
# struct linux_dirent64: u64 ino, s64 off, u16 reclen, u8 type, then the NUL-terminated name.
_RECLEN, _NAME = 16, 19


def _load():
    if not sys.platform.startswith("linux"):
        return None
    try:
        fn = ctypes.CDLL(None, use_errno=True).getdents64
    except (OSError, AttributeError):
        return None
    fn.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_size_t]
    fn.restype = ctypes.c_ssize_t
    return fn


_getdents64 = _load()


def names(path: str | os.PathLike) -> list[str]:
    """Every entry name of ``path`` except ``.`` and ``..``. Raises as ``os.listdir`` does."""
    if _getdents64 is None:
        return os.listdir(path)
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        buf = ctypes.create_string_buffer(_BUFFER_BYTES)
        out: list[str] = []
        while True:
            size = _getdents64(fd, buf, _BUFFER_BYTES)
            if size < 0:
                err = ctypes.get_errno()
                raise OSError(err, os.strerror(err), os.fspath(path))
            if size == 0:
                return out
            raw = ctypes.string_at(buf, size)
            at = 0
            while at < size:
                name = raw[at + _NAME : raw.index(b"\0", at + _NAME)]
                if name not in (b".", b".."):
                    out.append(os.fsdecode(name))
                at += int.from_bytes(raw[at + _RECLEN : at + _RECLEN + 2], sys.byteorder)
    finally:
        os.close(fd)


def paths(path: Path, suffix: str = "") -> list[Path]:
    """``path``'s entries whose name ends in ``suffix``, as paths. Filtering the names first keeps
    a directory of thousands of lock files from becoming thousands of ``Path`` objects."""
    return [path / name for name in names(path) if name.endswith(suffix)]


__all__ = ["names", "paths"]
