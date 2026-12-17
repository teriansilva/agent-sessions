"""Upload identities and descriptor-bound reads shared by HTTP routes and native workers.

Keep these primitives independent of the web application. Each native generation starts
in a fresh interpreter and needs to recheck attachments before handoff.
"""

from __future__ import annotations

import errno
import os
import re
import stat
from pathlib import Path

MAX_UPLOAD_BYTES = 25 * 1024 * 1024
#: The stored-basename shape — exactly what the route writes: ``<YYYYmmdd-HHMMSS>[-<n>]-<safe>``
#: with ``safe`` already reduced to ``[A-Za-z0-9._-]`` and capped at 80. One path component of
#: this shape is the only thing that can name an upload; a hand-placed ``manual.png`` is not an
#: upload and is never served or referenced (Hermes on #906: the earlier charset-only pattern
#: accepted any simple basename while claiming to be "the stored shape").
STORED_RE = re.compile(r"\d{8}-\d{6}(?:-\d+)?-[A-Za-z0-9._-]{1,80}")
#: The components below ``$HOME`` the uploads folder lives at — bound one at a time, never
#: followed (``open_uploads_dir``).
_UPLOAD_PARTS = (".agent-sessions", "uploads")
#: What ``GET /api/uploads/{stored}`` will serve, keyed by suffix. Anything else is 404: the route
#: is a picture viewer for the templates gallery, not a file reader. ``templates.IMAGE_SUFFIXES``
#: is the same set, so what a template may reference and what the gallery can show never drift.
IMAGE_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
}


def uploads_dir() -> Path:
    """The shared dir every upload lands in (``~/.agent-sessions/uploads/``).

    Exposed so other routes (e.g. compose-draft persistence, #477) can validate that a
    stored attachment path lives inside this namespace rather than re-deriving the path.
    """
    return Path.home() / ".agent-sessions" / "uploads"


def open_uploads_dir() -> int:
    """A directory descriptor on the uploads folder, bound WITHOUT following a symlink.

    ``uploads_dir().resolve()`` followed whatever ``~/.agent-sessions/uploads`` pointed at, so a
    same-UID process could replace the folder itself with a symlink and redirect the read-back
    into any directory it liked — the final-component ``O_NOFOLLOW`` never saw it (Hermes on
    #906, reproduced). ``$HOME`` is the trusted root; each component below it is opened relative
    to the previous descriptor with ``O_DIRECTORY | O_NOFOLLOW``, so what this returns is the
    real folder or an ``OSError`` (``ELOOP`` for a symlink at either level). A symlinked uploads
    folder is therefore NOT supported — it reads back as 404 and refuses uploads, by design;
    binding a mutable namespace by re-resolving it per request is the hole, not a feature.
    The write route, the read-back and the template validator all go through here, so "an
    upload" means one thing. The caller owns the descriptor.
    """
    fd = os.open(str(Path.home()), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for part in _UPLOAD_PARTS:
            nfd = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd
            )
            os.close(fd)
            fd = nfd
    except BaseException:
        os.close(fd)
        raise
    return fd


def open_upload(stored: str) -> tuple[int, os.stat_result]:
    """Open the upload named ``stored`` read-only through the bound folder and ``fstat`` it.

    One predicate for "an upload the gallery can read back", shared by the read-back route and
    ``templates.validate``: the folder bound by ``open_uploads_dir``, the entry opened
    ``O_NOFOLLOW`` relative to it, a regular file. Raises ``OSError`` — ``ELOOP`` for a symlink
    at the entry or at the folder, ``ENOENT`` when absent, ``EISDIR`` for anything that is not a
    regular file. The caller owns the descriptor on success.
    """
    dir_fd = open_uploads_dir()
    try:
        fd = os.open(stored, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)
    try:
        st = os.fstat(fd)
    except OSError:
        os.close(fd)
        raise
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        raise OSError(errno.EISDIR, "not a regular file", stored)
    return fd, st
