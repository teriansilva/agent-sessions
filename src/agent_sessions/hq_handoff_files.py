"""Files travel with HQ handoffs (#2572, epic #2494 P1).

A file the Commander shared in an HQ message (:mod:`ask_attachments`) can go along when HQ starts
an API session (``propose_session``, ``spawn``) or sends one a message (``propose_session_change
send``, ``steer``). The session gets real local copies through the path an API turn already has:
the upload store (:mod:`routes.upload`) and the turn's ``attachments``
(:mod:`native_attachments`). Images go inline and other files go as paths to read, as when the
Commander attaches files to an API turn by hand.

**Selection: indexes, never ids.** The model names ``attachment_indexes``, places in THIS
message's files (``turn.attachments``, 0 first). :func:`select` resolves them server-side. A
foreign conversation's blob or an older message's file cannot be named.

**Bound on the card.** The card entry stores ``files``: ``[{id, name, kind, size}]``. The card
shows them before anything starts.

**Copied at the effect boundary.** After the card's claim and before the create or send,
:func:`copy_for_session` re-checks each blob (conversation still there, not taken back, not
SECRET) and copies it into the upload store under a server-made stored name. The HQ blob is never
moved, so it keeps its conversation's lifecycle. The copy keeps the upload store's lifecycle, as
a file the Commander attached to an API turn does. A refusal names the file and copies nothing
more. Copies already made for that handoff are removed, so nothing is half-delivered.

**The copy's suffix follows the sniffed kind**, never the name. An ``image`` small enough to
ride inline (:data:`native_images.MAX_IMAGE_BYTES`) keeps its sniffed type's extension. Anything
else whose name claims an image extension gets :data:`FILE_SUFFIX`, so it is delivered as a path
and never offered to the image admission as a picture it is not.
"""

from __future__ import annotations

import contextlib
import hashlib
import os
import re
import threading
import time

from . import ask_attachments, ask_store, native_images
from .routes import upload

#: Files one handoff carries: a message's files (`ask_attachments.MAX_STAGED`), which is also what
#: one native turn carries (`native_attachments.MAX_ATTACHMENTS`).
MAX_FILES = ask_attachments.MAX_STAGED
#: Handoff copies running at once, server-wide: each streams 1 MiB at a time.
MAX_CONCURRENT = 2
_COPIES = threading.BoundedSemaphore(MAX_CONCURRENT)
#: Appended to a non-inline file whose name ends in an image extension.
FILE_SUFFIX = ".file"
#: The extension an inline image's copy gets, by sniffed MIME.
_IMAGE_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
}
_CHUNK = 1024 * 1024
#: The longest file name a card or a refusal repeats.
SHOWN_NAME_MAX = 120


class Refused(Exception):
    """Why these files can't go along. ``code`` is the tool refusal code."""

    def __init__(self, message: str, code: str = "bad_arguments") -> None:
        super().__init__(message)
        self.code = code


def _shown(name: object) -> str:
    return str(name or "file")[:SHOWN_NAME_MAX]


def select(attachments: list[dict], indexes: object) -> list[dict]:
    """The files ``indexes`` names in THIS message's files, as a card binds them:
    ``[{id, name, kind, size}]``. ``None`` or ``[]`` is no files. Raises :class:`Refused`."""
    if indexes is None:
        return []
    if not isinstance(indexes, list):
        raise Refused(
            "refused: attachment_indexes is a list of places in THIS message's files (0 is the "
            "first)"
        )
    if not indexes:
        return []
    if len(indexes) > MAX_FILES:
        raise Refused(f"refused: at most {MAX_FILES} files go with one session or message")
    out: list[dict] = []
    seen: set[int] = set()
    for idx in indexes:
        if isinstance(idx, bool) or not isinstance(idx, int) or not 0 <= idx < len(attachments):
            raise Refused(
                "refused: attachment_indexes names places in THIS message's files (0 is the "
                f"first; this message has {len(attachments)})",
                "bad_index",
            )
        if idx in seen:
            raise Refused("refused: the same file is named twice in attachment_indexes")
        seen.add(idx)
        a = attachments[idx]
        if a.get("secret"):
            raise Refused(
                f"refused: {_shown(a.get('name'))} was shared as a secret, and a secret file is "
                "never handed to a session. Store it in the Library with propose_secret "
                "store_attachment instead",
                "secret",
            )
        aid = a.get("id")
        if not ask_attachments.valid_aid(aid):
            raise Refused("refused: that file can't be handed on", "bad_index")
        out.append(
            {
                "id": aid,
                "name": ask_attachments.clean_name(a.get("name")),
                "kind": a.get("kind") if a.get("kind") in ask_attachments.KINDS else "other",
                "size": int(a.get("size") or 0),
            }
        )
    return out


#: The store keeps at most this many characters of a name (`routes.upload._safe_basename`).
_STORE_NAME_MAX = 80


def _stored_name(name: str, kind: str, size: int, mime: str | None) -> str:
    """The basename the copy is stored under (before the store's stamp): the store's own charset,
    within its length, the suffix decided here kept whole (a cut never leaves an image suffix on
    a file that is not delivered as one)."""
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", name).lstrip(".") or "file"
    stem, ext = os.path.splitext(safe)
    if kind == "image" and mime in _IMAGE_EXT and size <= native_images.MAX_IMAGE_BYTES:
        if upload.IMAGE_TYPES.get(ext.lower()) != mime:
            ext = _IMAGE_EXT[mime]
    elif ext.lower() in upload.IMAGE_TYPES:
        ext += FILE_SUFFIX
    if len(ext) > 16:  # an "extension" that long is part of the name
        stem, ext = stem + ext, ""
    return (stem[: _STORE_NAME_MAX - len(ext)] or "file") + ext


def copy_names_prefix(pid: str, claimed_at: float) -> str:
    """``<stamp>-<n>``: what every copy one card's handoff makes is named after (#2572). The stamp
    is the card's claim time and the number comes from the card's id, so a replay of the same
    handoff derives the same names and finds its own copies. Never a client value."""
    if not (isinstance(pid, str) and len(pid) >= 8):
        raise ValueError("a handoff copy needs its card id")
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime(float(claimed_at)))
    return f"{stamp}-{int(pid[:8], 16)}"


def _sha256_upload(stored: str) -> str | None:
    try:
        fd, _st = upload.open_upload(stored)
    except OSError:
        return None
    digest = hashlib.sha256()
    with os.fdopen(fd, "rb") as fh:
        while chunk := fh.read(_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def _copy_one(cid: str, f: dict, prefix: str, i: int) -> tuple[str, bool]:
    """Copy one blob into the upload store under its deterministic name: ``(name, installed)``,
    ``installed`` False when this handoff's earlier attempt already holds it. The caller holds
    the conversation's attachments fence. Blocking."""
    name = _shown(f.get("name"))
    try:
        # Inside the fence: the conversation still exists and the file is not taken back.
        fd, size = ask_attachments.open_blob(cid, f["id"])
    except ask_attachments.AttachmentRefused:
        raise Refused(
            f"{name} was taken back from the chat before it could be handed over", "gone"
        ) from None
    staged = None
    try:
        # After the open: a removed file's sidecar is gone too, and reads as secret (fail closed).
        if ask_attachments.read_secret(cid, f["id"]):
            os.close(fd)
            raise Refused(f"{name} is a secret file now, so it was not handed over", "secret")
        with os.fdopen(fd, "rb") as fh:
            if size > ask_attachments.MAX_FILE_BYTES:
                raise Refused(f"{name} is larger than the file limit", "too_large")
            head = fh.read(16)
            mime = ask_attachments.image_mime(head)
            digest = hashlib.sha256(head)
            staged = upload.StagedUpload()
            staged.write(head)
            copied = len(head)
            while chunk := fh.read(_CHUNK):
                copied += len(chunk)
                if copied > ask_attachments.MAX_FILE_BYTES:
                    raise Refused(f"{name} is larger than the file limit", "too_large")
                digest.update(chunk)
                staged.write(chunk)
        if not copied:
            raise Refused(f"{name} is empty", "empty")
        stored = (
            f"{prefix}{i}-{_stored_name(str(f.get('name') or 'file'), f['kind'], copied, mime)}"
        )
        try:
            upload.commit_staged_as(staged, stored)
            return stored, True
        except FileExistsError:
            # This handoff's own earlier attempt (the name is the card's): reused when it holds
            # exactly these bytes, so a replay never changes what the turn is bound to.
            if _sha256_upload(stored) != digest.hexdigest():
                raise Refused(
                    f"{name} could not be handed over: its copy's name is taken", "conflict"
                ) from None
        return stored, False
    finally:
        if staged is not None:
            staged.discard()


def copy_for_session(cid: str, files: list[dict], *, pid: str, claimed_at: float) -> list[str]:
    """Copy a card's ``files`` into the upload store; return the stored names in order.

    The whole batch runs INSIDE the conversation's attachments fence, re-checking each file
    there: a delete or take-back lands before it (refused) or after all of it. At most
    :data:`MAX_CONCURRENT` batches copy at once. All or nothing: on a refusal the copies this
    call installed are removed, and :class:`Refused` says which file and why. Blocking: call it
    off the event loop."""
    out: list[str] = []
    fresh: list[str] = []
    prefix = copy_names_prefix(pid, claimed_at)
    with _COPIES:
        try:
            with ask_attachments.attachments_fence(cid):
                for i, f in enumerate(files):
                    stored, installed = _copy_one(cid, f, prefix, i)
                    out.append(stored)
                    if installed:
                        fresh.append(stored)
        except ask_store.ConversationNotFound:
            discard_copies(fresh)
            raise Refused("the chat the files were shared in is gone", "gone") from None
        except BaseException:
            discard_copies(fresh)
            raise
    return out


def discard_copies(stored: list[str]) -> None:
    """Remove copies a handoff made and did not deliver (nothing was created or sent)."""
    for s in stored:
        with contextlib.suppress(Exception):
            upload.remove_upload(s)


def names(files: list[dict]) -> list[str]:
    return [_shown(f.get("name")) for f in files]
