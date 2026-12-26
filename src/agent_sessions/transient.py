"""Is this failure "not right now" (#2479)? One answer, from types and codes, never from words.

A store that is locked, or a file that cannot be read this moment, says nothing about what was
asked of it. A caller that consumes something on an answer (an automation's delivery) must wait and
ask again instead of settling it. A schema from a newer build, a missing row, a real drift or a
programming error is an answer, not a wait.
"""

from __future__ import annotations

import errno
import sqlite3

#: SQLite primary result codes of a database that may answer later.
_SQLITE = frozenset(
    {
        5,  # SQLITE_BUSY
        6,  # SQLITE_LOCKED
        10,  # SQLITE_IOERR
        13,  # SQLITE_FULL
        14,  # SQLITE_CANTOPEN
        15,  # SQLITE_PROTOCOL
    }
)
_ERRNO = frozenset(
    {
        errno.EAGAIN,
        errno.EBUSY,
        errno.EINTR,
        errno.EIO,
        errno.EMFILE,
        errno.ENFILE,
        errno.ENOMEM,
        errno.ENOSPC,
        errno.ESTALE,
        errno.ETIMEDOUT,
    }
)


def is_transient(exc: BaseException) -> bool:
    """Whether ``exc`` may be over soon. An exception type that knows carries ``transient``."""
    known = getattr(exc, "transient", None)
    if isinstance(known, bool):
        return known
    if isinstance(exc, sqlite3.OperationalError):
        code = getattr(exc, "sqlite_errorcode", None)
        return code is None or (code & 0xFF) in _SQLITE
    if isinstance(exc, TimeoutError):
        return True
    return isinstance(exc, OSError) and exc.errno in _ERRNO
