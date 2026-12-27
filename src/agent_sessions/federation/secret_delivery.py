"""Secret variables delivered to a paired instance (#2500 P1): ONE explicitly granted scalar
secret, end to end.

**Delivery, not remote use.** An agent consumes a credential on the machine that runs it, so the
owner DELIVERS the value over the peer channel (end-to-end Noise between the two app processes)
and the receiver keeps it sealed and uses it in its own launches. Four verbs, each an ordinary
``Channel.call``:

* ``variable.deliver`` (owner → receiver): ``{grant_id, variable_uid, revision, renewal_seq,
  lease_seconds, value_b64, sent_at}``. ``value_b64`` is the base64 of the value's UTF-8 bytes,
  never a JSON string (``json.dumps``' ASCII escaping can triple escape-heavy text).
* ``variable.renew`` (owner → receiver): the same without the value. Metadata only.
* ``variable.ack`` (receiver → owner): ``{grant_id, revision}``, sent only AFTER durable
  application.
* ``variable.revoke`` (owner → receiver): ``{grant_id, variable_uid, revision}``; it answers once
  the copy is deleted and a terminal tombstone is written.

**The wire budget.** ``Channel.call`` refuses an OPEN over ``channel.OPEN_INFO_MAX`` (16 KiB)
before dispatch. A value is at most :data:`VALUE_MAX_BYTES` (8 KiB) of UTF-8, which is a fixed
10 924 bytes of base64, and :func:`admit` serializes the complete request exactly as
``Channel.call`` will and refuses it BEFORE sending when it would not fit. No admitted value can
be refused in transit.

**Binding and replay fence.** A delivered record is bound to the AUTHENTICATED owner peer (the
channel's, never the payload's), its ``grant_id`` and its ``variable_uid``, and stored under the
namespaced id ``peer-<peer8>-<uid>``; never under a payload-chosen name. Revisions are monotonic
(see :func:`apply_deliver`); a renewal applies only at the committed, visible revision with a
strictly greater ``renewal_seq``; a revoke leaves a terminal tombstone.

**The lease.** Every copy carries a lease, sent as a DURATION and turned into ``lease_until`` on
the receiver's own clock at durable application. The receiver enforces a latest-apply deadline AT
the durable mutation boundary (inside its store lock, immediately before the row is written):
at most :data:`APPLY_WINDOW_S` on its monotonic clock since the handler received the frame, and
the owner's ``sent_at`` within :data:`SKEW_TOLERANCE_S` of its own clock. A caller's timeout is
never treated as cancellation: the owner shows the latest deletion time as the maximum over every
frame it SENT, acknowledged or not, of ``sent_at + lease + APPLY_WINDOW_S + SKEW_TOLERANCE_S``.

**Crash consistency, revision-specific.** ``federation.db`` and the sealed value files are not
one transaction, so every apply and revoke runs under ONE lock (a thread lock plus an ``flock``
beside the store) in a fixed order: (1) the sealed value is written under ``(mirror id, grant,
revision)`` as ``.pending`` (invisible); (2) the mirror row is written with that committed
revision and its lease; (3) that revision's file is renamed visible (``.bin``) and every other
file of the mirror is destroyed; (4) only then the revision is acknowledged. Launch resolution
uses a value only when its file is the row's committed revision and visible, and the row is live,
unexpired and untombstoned. :func:`reconcile` (start-up and every round) destroys every file that
is not a live row's committed visible value and marks a row whose value is missing as needing
repair, which the next same-revision ``deliver`` repairs.

**The secret contract** (``docs/invariants/template-secrets.md``): a value is never returned,
logged or put in an error. Every value file is in the redaction inventory while it exists
(:func:`secret_values_checked`), and every destroyed value is retired into the redaction set
first. On the receiver, a project binding and ``agent_access`` are explicit and off by default;
a delivered secret can never be granted onward (a grant names a 32-hex library id, and a mirror
is not a library record).

These are cooperative application guarantees: the receiving host's administrator can copy a
value the app delivered.

Everything here that touches a store blocks: call it off the event loop.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import fcntl
import hashlib
import json
import logging
import math
import os
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from .. import template_secrets, variable_names
from ..error_text import said
from . import channel as ch
from . import identity, store

log = logging.getLogger(__name__)

KIND = "variable"
LEVEL = "use"
#: The largest scalar secret P1 delivers, in UTF-8 bytes. Its base64 is 10 924 bytes, which
#: leaves the rest of the 16 KiB OPEN for the envelope (:func:`admit` proves it per request).
VALUE_MAX_BYTES = 8 * 1024
VALUE_B64_MAX = 4 * math.ceil(VALUE_MAX_BYTES / 3)
#: #2500 P3: the largest secret FILE delivered (the library's own cap, ``vault_files.MAX_BYTES``).
#: A file never rides in an OPEN: ``variable.deliver`` names its size and SHA-256, and the
#: receiver fetches the bytes with ``variable.fetch``, chunked like #2128's transfers.
FILE_MAX_BYTES = 256 * 1024
#: The raw bytes of one ``variable.fetch`` chunk before it is measured: #2128's transfer rule
#: (``library.fit_chunk``: an answer that would not fit ``library.BUDGET`` with the channel's own
#: serializer is halved).
FETCH_CHUNK_BYTES = 144 * 1024
SHA256_RE = re.compile(r"\A[0-9a-f]{64}\Z")
#: The receiver's latest-apply deadline: seconds on its monotonic clock between the frame's
#: receipt and the durable commit. A handler held past it (gated, slow, or outliving the caller's
#: timeout and RESET) refuses to commit.
APPLY_WINDOW_S = 30.0
#: How far the owner's ``sent_at`` may be from the receiver's wall clock, either way. Clocks
#: further apart fail closed: the frame is refused and the copy lapses at its lease.
SKEW_TOLERANCE_S = 120.0
#: How long the copy may outlive the last frame's lease at the very latest.
DELETION_SLACK_S = APPLY_WINDOW_S + SKEW_TOLERANCE_S
LEASE_DEFAULT_S = 24 * 3600
LEASE_MIN_S = 60
LEASE_MAX_S = 7 * 86400
EXPIRY_DEFAULT_S = 7 * 86400
EXPIRY_MIN_S = 60
EXPIRY_MAX_S = 30 * 86400
#: Live variable grants one peer may hold.
GRANTS_PER_PEER_MAX = 200
#: Tombstones one peer may leave here. A revoke past it is refused (``busy``) unless it ends a
#: copy this instance holds; tombstones are never evicted (they are the terminal fence).
TOMBSTONES_PER_PEER_MAX = 10_000
#: A delivered copy is renewed once this fraction of its lease has passed since the last frame.
RENEW_FRACTION = 0.5
#: Peers delivering at once, over all of them.
PEERS_DELIVERING_MAX = 4
#: What one peer's delivery may hold in memory at once. One request is in flight per peer and a
#: value is read from the store when its frame is built, never queued, so this bounds a frame
#: (at most ``OPEN_INFO_MAX``) far below the cap; the check stays as the stated invariant.
PEER_BUFFER_MAX = 1024 * 1024
BACKOFF_MIN_S = 2.0
BACKOFF_MAX_S = 300.0
CALL_TIMEOUT_S = ch.CALL_TIMEOUT_S
ACK_TIMEOUT_S = 10.0
LOCK_WAIT_S = 10.0
VALUES_DIR = "variable-values"
LOCK_FILE = "variables.lock"
UID_RE = re.compile(r"\A[0-9a-f]{32}\Z")
MIRROR_RE = re.compile(r"\Apeer-[a-z2-7]{8}-[0-9a-f]{32}\Z")
_FILE_RE = re.compile(
    r"\A(peer-[a-z2-7]{8}-[0-9a-f]{32})\.([A-Za-z0-9_-]{16,64})\.([1-9][0-9]{0,15})\.(pending|bin)\Z"
)
#: The refusal the owner answers for every failed ``variable.ack`` check (the one code).
NO_GRANT = "no_grant"
#: Shown before the operator confirms a grant; a grant exists only once their request carried
#: ``accept_risk: true``.
RISK = (
    "The other instance receives this secret's value. Its operator can bind it to projects and"
    " let agents there use it, and that host's administrator can copy it: this cannot be undone."
    " Revoking deletes the copy when the other instance acknowledges, or at the latest when its"
    " lease ends, up to 2.5 minutes after the lease or the grant's expiry."
)

#: Clocks, replaceable by tests: the receiver's monotonic clock (the apply window) and the wall
#: clock (``sent_at``, leases, expiry).
_monotonic: Callable[[], float] = time.monotonic
_wall: Callable[[], float] = time.time
#: A test hook called at each application step: ``after_pending``, ``before_commit`` (inside the
#: lock, right before step 2), ``after_row``, ``after_flip`` and ``after_cleanup``. Raising from
#: it is a crash at that point: nothing after it runs.
_step_hook: Callable[[str], None] | None = None


class Refusal(Exception):
    """A frame this side will not apply. ``code`` goes on the wire; the reason stays local."""

    def __init__(self, code: str, reason: str = "") -> None:
        super().__init__(code)
        self.code = code
        self.reason = reason


class DeliveryError(Exception):
    """An operator request the owner or receiver rules refuse. ``status`` is the HTTP status."""

    def __init__(self, code: str, detail: str, status: int = 422) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.status = status


class TooLarge(Exception):
    """A request that would not fit the OPEN frame: refused before it is sent."""


def _step(name: str) -> None:
    if _step_hook is not None:
        _step_hook(name)


# ── the wire ──────────────────────────────────────────────────────────


def encode_value(value: str) -> str:
    """``value_b64``: the base64 of the value's UTF-8 bytes. :class:`TooLarge` past the cap."""
    raw = value.encode("utf-8")
    if len(raw) > VALUE_MAX_BYTES:
        raise TooLarge()
    return base64.b64encode(raw).decode("ascii")


def admit(verb: str, args: dict) -> int:
    """The admission rule: serialize the COMPLETE request exactly as ``Channel.call`` does and
    refuse it (:class:`TooLarge`) before sending when it exceeds the OPEN limit. Returns its
    size in bytes."""
    size = len(json.dumps({"verb": verb, "args": args or {}}, separators=(",", ":")).encode())
    if size > ch.OPEN_INFO_MAX:
        raise TooLarge()
    return size


def _only(args: dict, *allowed: str) -> None:
    if set(args) != set(allowed):
        raise ch.BadArgs("arguments")


def _grant_id(args: dict) -> str:
    from . import grants

    value = args.get("grant_id")
    if not grants.valid_grant_id(value):
        raise ch.BadArgs("grant")
    return value


def _count(args: dict, name: str, low: int, high: int) -> int:
    value = args.get(name)
    if type(value) is not int or not low <= value <= high:
        raise ch.BadArgs(name)
    return value


def _uid(args: dict) -> str:
    value = args.get("variable_uid")
    if not isinstance(value, str) or not UID_RE.fullmatch(value):
        raise ch.BadArgs("variable_uid")
    return value


def _sent_at(args: dict) -> float:
    value = args.get("sent_at")
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ch.BadArgs("sent_at")
    value = float(value)
    if not math.isfinite(value) or value <= 0:
        raise ch.BadArgs("sent_at")
    return value


def check_value(value: object) -> str:
    """A delivered value the receiver accepts: UTF-8 text of at most :data:`VALUE_MAX_BYTES`,
    at least ``template_secrets.SECRET_MIN`` characters, no edge whitespace (redaction could not
    recognize the trimmed form) and no NUL. Raises ``ValueError``; the value is never in it."""
    if not isinstance(value, str):
        raise ValueError("not text")
    if len(value.encode("utf-8")) > VALUE_MAX_BYTES:
        raise ValueError("too large")
    if len(value) < template_secrets.SECRET_MIN or value != value.strip() or "\x00" in value:
        raise ValueError("not a usable secret")
    return value


def _value(args: dict) -> str:
    raw = args.get("value_b64")
    if not isinstance(raw, str) or not raw or len(raw) > VALUE_B64_MAX or not raw.isascii():
        raise ch.BadArgs("value")
    try:
        data = base64.b64decode(raw, validate=True)
        value = data.decode("utf-8")
        return check_value(value)
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise ch.BadArgs("value") from None


def _file(args: dict) -> dict:
    """A secret file's description in ``variable.deliver`` (#2500 P3): its size, its SHA-256
    and its display name (validated as a library file name: printable, no path separator).
    Never its bytes: those come by ``variable.fetch``."""
    from .. import template_vars

    raw = args.get("file")
    if not isinstance(raw, dict) or set(raw) != {"size", "sha256", "name"}:
        raise ch.BadArgs("file")
    size, digest, name = raw["size"], raw["sha256"], raw["name"]
    if type(size) is not int or not 1 <= size <= FILE_MAX_BYTES:
        raise ch.BadArgs("file")
    if not isinstance(digest, str) or not SHA256_RE.fullmatch(digest):
        raise ch.BadArgs("file")
    try:
        clean = template_vars.file_name(name)
    except template_vars.VariableError:
        raise ch.BadArgs("file") from None
    if clean != name:
        raise ch.BadArgs("file")
    return {"size": size, "sha256": digest, "name": name}


def deliver_args(args: dict) -> dict:
    """``variable.deliver``'s validator. A scalar's value leaves as ``value`` (text); a secret
    file's description as ``file`` (its bytes are fetched, #2500 P3). Exactly one of the two."""
    base = set(DELIVER_FIELDS) - {"value_b64"}
    if set(args) not in (base | {"value_b64"}, base | {"file"}):
        raise ch.BadArgs("arguments")
    from . import grants

    out = {
        "grant_id": _grant_id(args),
        "variable_uid": _uid(args),
        "revision": _count(args, "revision", 1, grants.REVISION_MAX),
        "renewal_seq": _count(args, "renewal_seq", 1, grants.REVISION_MAX),
        "lease_seconds": _count(args, "lease_seconds", 1, LEASE_MAX_S),
        "sent_at": _sent_at(args),
    }
    if "file" in args:
        out["file"] = _file(args)
    else:
        out["value"] = _value(args)
    return out


def fetch_args(args: dict) -> dict:
    """``variable.fetch``'s validator (receiver → owner, #2500 P3): one chunk of the file of
    ``(grant, revision, sha256)`` from ``offset``."""
    _only(args, "grant_id", "revision", "sha256", "offset")
    from . import grants

    digest = args.get("sha256")
    if not isinstance(digest, str) or not SHA256_RE.fullmatch(digest):
        raise ch.BadArgs("sha256")
    return {
        "grant_id": _grant_id(args),
        "revision": _count(args, "revision", 1, grants.REVISION_MAX),
        "sha256": digest,
        "offset": _count(args, "offset", 0, FILE_MAX_BYTES - 1),
    }


def renew_args(args: dict) -> dict:
    """``variable.renew``'s validator: metadata only, a value is refused."""
    _only(args, *RENEW_FIELDS)
    from . import grants

    return {
        "grant_id": _grant_id(args),
        "variable_uid": _uid(args),
        "revision": _count(args, "revision", 1, grants.REVISION_MAX),
        "renewal_seq": _count(args, "renewal_seq", 1, grants.REVISION_MAX),
        "lease_seconds": _count(args, "lease_seconds", 1, LEASE_MAX_S),
        "sent_at": _sent_at(args),
    }


def revoke_args(args: dict) -> dict:
    _only(args, "grant_id", "variable_uid", "revision")
    from . import grants

    return {
        "grant_id": _grant_id(args),
        "variable_uid": _uid(args),
        "revision": _count(args, "revision", 0, grants.REVISION_MAX),
    }


def ack_args(args: dict) -> dict:
    _only(args, "grant_id", "revision")
    from . import grants

    return {
        "grant_id": _grant_id(args),
        "revision": _count(args, "revision", 1, grants.REVISION_MAX),
    }


DELIVER_FIELDS = (
    "grant_id",
    "variable_uid",
    "revision",
    "renewal_seq",
    "lease_seconds",
    "value_b64",
    "sent_at",
)
RENEW_FIELDS = ("grant_id", "variable_uid", "revision", "renewal_seq", "lease_seconds", "sent_at")


# ── sealed value files ────────────────────────────────────────────────


def mirror_id_for(peer_id: str, uid: str) -> str:
    """The namespaced id of the copy of ``uid`` delivered by ``peer_id``: never payload-chosen."""
    return f"peer-{peer_id[:8]}-{uid}"


def _values_dir(st: store.Store) -> Path:
    return st.directory / VALUES_DIR


def _aad(mirror_id: str, grant_id: str, revision: int) -> str:
    return f"fedvar:{mirror_id}:{grant_id}:{revision}"


def _file_name(mirror_id: str, grant_id: str, revision: int, *, visible: bool) -> str:
    return f"{mirror_id}.{grant_id}.{revision}.{'bin' if visible else 'pending'}"


def _ensure_dir(st: store.Store) -> Path:
    d = _values_dir(st)
    with contextlib.suppress(FileExistsError):
        os.mkdir(d, 0o700)
    return d


def _fsync_dir(d: Path) -> None:
    fd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write_pending(
    st: store.Store, mirror_id: str, grant_id: str, rev: int, value: str | bytes
) -> None:
    """Step 1: the sealed value (a scalar's UTF-8, a file's bytes) under ``(mirror, grant,
    revision)``, invisible to launches."""
    d = _ensure_dir(st)
    data = value.encode("utf-8") if isinstance(value, str) else value
    blob = template_secrets.seal_bytes(_aad(mirror_id, grant_id, rev), data)
    final = d / _file_name(mirror_id, grant_id, rev, visible=False)
    tmp = d / f".tmp-{os.urandom(6).hex()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        os.write(fd, blob)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, final)
    _fsync_dir(d)


def _flip(st: store.Store, mirror_id: str, grant_id: str, rev: int) -> None:
    """Step 3, first half: that revision's value becomes visible."""
    d = _values_dir(st)
    os.replace(
        d / _file_name(mirror_id, grant_id, rev, visible=False),
        d / _file_name(mirror_id, grant_id, rev, visible=True),
    )
    _fsync_dir(d)


def _open_file(path: Path, *, checked: bool = False) -> str | None:
    """A value file as text, or ``None`` (does not open, or a binary file)."""
    data = _open_bytes(path, checked=checked)
    if data is None:
        return None
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _open_bytes(path: Path, *, checked: bool = False) -> bytes | None:
    m = _FILE_RE.fullmatch(path.name)
    if m is None:
        return None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    try:
        blob = b""
        while chunk := os.read(fd, 65536):
            blob += chunk
            if len(blob) > FILE_MAX_BYTES + 4096:
                return None
    finally:
        os.close(fd)
    return template_secrets.open_bytes(
        _aad(m.group(1), m.group(2), int(m.group(3))), blob, checked=checked
    )


def _destroy(path: Path) -> None:
    """Retire a value into redaction (it may be in transcripts already), then truncate and
    unlink it. A file that does not open is removed unread."""
    value = _open_file(path)
    if value is not None:
        template_secrets.retire([value])
    with contextlib.suppress(FileNotFoundError):
        fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            os.ftruncate(fd, 0)
        finally:
            os.close(fd)
    with contextlib.suppress(FileNotFoundError):
        path.unlink()


def _files(st: store.Store) -> list[Path]:
    d = _values_dir(st)
    try:
        return [d / n for n in sorted(os.listdir(d))]
    except FileNotFoundError:
        return []


def _destroy_mirror_files(st: store.Store, mirror_id: str, keep: str | None = None) -> None:
    for path in _files(st):
        if path.name != keep and path.name.startswith(mirror_id + "."):
            _destroy(path)


def _visible(st: store.Store, row) -> bool:
    path = _values_dir(st) / _file_name(
        row["mirror_id"], row["grant_id"], row["revision"], visible=True
    )
    return path.is_file()


# ── the one lock ──────────────────────────────────────────────────────

_THREAD_LOCKS: dict[str, threading.Lock] = {}
_THREAD_LOCKS_GUARD = threading.Lock()


@contextlib.contextmanager
def _locked(st: store.Store, wait: float = LOCK_WAIT_S):
    """THE durable mutation boundary of delivered secrets: a thread lock per store directory and
    an ``flock`` beside the store (so another process over the same store waits too). Every
    apply, renew, revoke, reconcile and purge holds it. Past ``wait``: :class:`Refusal` busy."""
    with st._connect():
        pass  # the directory and the schema exist before the lock file is made
    # FIRST the writers' cross-process fence (`session_input.mutation_fence`, the one template
    # and variable edits take): a template send re-reads its delivered secrets' markers inside
    # it right before byte one (`template_send.snapshot`), so a revoke, unbind, access change or
    # rotation commits either before that re-read (the send refuses) or after the byte. Order:
    # this fence, then the delivery lock; nothing under the delivery lock takes the fence. The
    # receiver's peer revoke (`Store.revoke(inner=…)`) takes a grant's fence and THEN this one,
    # so no path may hold this fence and then a grant's fence (`fence.hold`): none does today.
    from .. import session_input

    try:
        with session_input.mutation_fence():
            with _delivery_lock(st, wait):
                yield
    except session_input.AuthorityFenceBusy:
        raise Refusal("busy", "the writers' fence is held") from None


@contextlib.contextmanager
def _delivery_lock(st: store.Store, wait: float):
    key = str(st.directory)
    with _THREAD_LOCKS_GUARD:
        lock = _THREAD_LOCKS.setdefault(key, threading.Lock())
    if not lock.acquire(timeout=wait):
        raise Refusal("busy", "the delivery lock is held")
    try:
        fd = os.open(st.directory / LOCK_FILE, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
        try:
            deadline = time.monotonic() + wait
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise Refusal("busy", "the delivery lock is held") from None
                    time.sleep(0.02)
            yield
        finally:
            os.close(fd)
    finally:
        lock.release()


# ── the receiver ──────────────────────────────────────────────────────


def _fresh(sent_at: float, received: float) -> None:
    """The latest-apply deadline, checked at the durable mutation boundary. Fails closed."""
    if abs(_wall() - sent_at) > SKEW_TOLERANCE_S:
        raise Refusal("clock_skew", "sent_at is outside the skew tolerance")
    if _monotonic() - received > APPLY_WINDOW_S:
        raise Refusal("too_late", "past the apply window")


def _lease_until(now: float, a: dict) -> float:
    """The copy's lease end on THIS clock: the lease counted from durable application, and never
    later than ``sent_at + APPLY_WINDOW_S + lease``. The cap is what makes the owner's displayed
    latest deletion time (``sent_at + lease + APPLY_WINDOW_S + SKEW_TOLERANCE_S``) hold for every
    receiver clock within the skew contract, a slow one included: a receiver whose clock is up to
    ``SKEW_TOLERANCE_S`` behind cannot tell a delayed frame from a fresh one, so counting only
    from its own "now" could end the copy up to another ``SKEW_TOLERANCE_S`` late. The cap can
    only shorten a lease (by at most the skew plus the transit), never extend it."""
    return min(now + a["lease_seconds"], a["sent_at"] + APPLY_WINDOW_S + a["lease_seconds"])


def _receiver_rows(con, peer_id: str, mirror_id: str, grant_id: str):
    row = con.execute("SELECT * FROM variable_mirrors WHERE mirror_id = ?", (mirror_id,)).fetchone()
    tomb = con.execute(
        "SELECT max_revision FROM variable_tombstones WHERE peer_id = ? AND grant_id = ?",
        (peer_id, grant_id),
    ).fetchone()
    peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
    return row, tomb, (peer["state"] if peer is not None else None)


def _same_row(a, b) -> bool:
    if a is None or b is None:
        return a is None and b is None
    return tuple(a) == tuple(b)


def apply_deliver(st: store.Store, peer_id: str, a: dict, received: float) -> int:
    """Apply one ``variable.deliver`` from the AUTHENTICATED ``peer_id``. Returns the revision to
    acknowledge, which is always one that is committed AND visible here; raises :class:`Refusal`.

    * above the committed revision: the new value is applied (steps 1–3);
    * equal to it: acknowledged again if its value is visible (renewing too when the
      ``renewal_seq`` is greater), else REPAIRED (stored, flipped visible, then acknowledged),
      keeping the lease unless the ``renewal_seq`` is greater;
    * below it: changes nothing and acknowledges the committed revision;
    * a tombstoned grant: refused (``revoked``), whatever the revision;
    * another grant of the same variable (a re-grant): the older grant is tombstoned and its
      bindings go with its copy.
    """
    uid, grant_id, rev = a["variable_uid"], a["grant_id"], a["revision"]
    mirror_id = mirror_id_for(peer_id, uid)
    _fresh(a["sent_at"], received)
    with _locked(st):
        with st._read() as con:
            row, tomb, peer_state = _receiver_rows(con, peer_id, mirror_id, grant_id)
            tombs = con.execute(
                "SELECT COUNT(*) FROM variable_tombstones WHERE peer_id = ?", (peer_id,)
            ).fetchone()[0]
        if peer_state != "trusted":
            raise Refusal("revoked", "peer not trusted")
        if tomb is not None:
            raise Refusal("revoked", "tombstoned grant")
        if row is not None and row["peer_id"] != peer_id:
            raise Refusal("conflict", "another peer's copy holds this id")
        same = row is not None and row["grant_id"] == grant_id
        if row is not None and not same and tombs >= TOMBSTONES_PER_PEER_MAX:
            raise Refusal("busy", "too many tombstones")
        if same and rev < row["revision"]:
            return row["revision"]  # older: ignored, the committed revision acknowledged
        if same and rev == row["revision"] and not row["needs_repair"] and _visible(st, row):
            if a["renewal_seq"] > row["renewal_seq"]:
                _step("before_commit")
                with st._write() as con:
                    _fresh(a["sent_at"], received)
                    now_row, now_tomb, now_peer = _receiver_rows(con, peer_id, mirror_id, grant_id)
                    if now_tomb is not None or now_peer != "trusted":
                        raise Refusal("revoked", "ended meanwhile")
                    if not _same_row(row, now_row):
                        raise Refusal("busy", "the copy changed meanwhile")
                    now = _wall()
                    con.execute(
                        "UPDATE variable_mirrors SET lease_until = ?, renewal_seq = ?,"
                        " updated_at = ? WHERE mirror_id = ?",
                        (_lease_until(now, a), a["renewal_seq"], now, mirror_id),
                    )
            return rev
        # A new value, a repair of the committed one, or a first delivery.
        if "file" in a and not isinstance(a.get("data"), bytes):
            raise Refusal("busy", "the file was not fetched")
        _write_pending(st, mirror_id, grant_id, rev, a["data"] if "file" in a else a["value"])
        _step("after_pending")
        _step("before_commit")
        with st._write() as con:
            # The durable mutation boundary: nothing commits past the deadline.
            _fresh(a["sent_at"], received)
            now_row, now_tomb, now_peer = _receiver_rows(con, peer_id, mirror_id, grant_id)
            if now_tomb is not None or now_peer != "trusted":
                raise Refusal("revoked", "ended meanwhile")
            if not _same_row(row, now_row):
                raise Refusal("busy", "the copy changed meanwhile")
            now = _wall()
            if row is None or not same:
                lease_until, seq = _lease_until(now, a), a["renewal_seq"]
            elif a["renewal_seq"] > row["renewal_seq"]:
                lease_until, seq = _lease_until(now, a), a["renewal_seq"]
            else:
                lease_until, seq = row["lease_until"], row["renewal_seq"]  # a repair keeps it
            if row is not None and not same:
                con.execute(
                    "INSERT OR REPLACE INTO variable_tombstones (peer_id, grant_id,"
                    " max_revision, at) VALUES (?, ?, ?, ?)",
                    (peer_id, row["grant_id"], row["revision"], now),
                )
                con.execute(
                    "DELETE FROM variable_bindings WHERE mirror_id = ? AND grant_id != ?",
                    (mirror_id, grant_id),
                )
            kind, fname, fsize = (
                ("secret_file", a["file"]["name"], a["file"]["size"])
                if "file" in a
                else ("secret", None, None)
            )
            if now_row is not None and now_row["kind"] != kind:
                # A variable's kind never changes under one id: a frame that says otherwise is
                # not applied.
                raise Refusal("conflict", "the copy is of another kind")
            con.execute(
                "INSERT INTO variable_mirrors (mirror_id, peer_id, grant_id, variable_uid,"
                " revision, renewal_seq, lease_until, needs_repair, created_at, updated_at,"
                " kind, file_name, file_size)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)"
                " ON CONFLICT (mirror_id) DO UPDATE SET grant_id = excluded.grant_id,"
                " revision = excluded.revision, renewal_seq = excluded.renewal_seq,"
                " lease_until = excluded.lease_until, needs_repair = 0,"
                " updated_at = excluded.updated_at, file_name = excluded.file_name,"
                " file_size = excluded.file_size",
                (mirror_id, peer_id, grant_id, uid, rev, seq, lease_until, now, now)
                + (kind, fname, fsize),
            )
        _step("after_row")
        _flip(st, mirror_id, grant_id, rev)
        _step("after_flip")
        _destroy_mirror_files(
            st, mirror_id, keep=_file_name(mirror_id, grant_id, rev, visible=True)
        )
        _step("after_cleanup")
    return rev


def apply_renew(st: store.Store, peer_id: str, a: dict, received: float) -> None:
    """Apply one ``variable.renew``: only at the committed revision, with its value visible, and
    a ``renewal_seq`` strictly greater than the last applied one. Anything else is refused
    (``stale``) and changes nothing, so a delayed, duplicate or reordered renewal can neither
    shorten nor extend the lease. A tombstoned grant is ``revoked``."""
    uid, grant_id = a["variable_uid"], a["grant_id"]
    mirror_id = mirror_id_for(peer_id, uid)
    _fresh(a["sent_at"], received)
    with _locked(st):
        with st._read() as con:
            row, tomb, peer_state = _receiver_rows(con, peer_id, mirror_id, grant_id)
        if peer_state != "trusted" or tomb is not None:
            raise Refusal("revoked", "tombstoned grant or peer not trusted")
        if (
            row is None
            or row["peer_id"] != peer_id
            or row["grant_id"] != grant_id
            or row["revision"] != a["revision"]
            or row["needs_repair"]
            or not _visible(st, row)
            or a["renewal_seq"] <= row["renewal_seq"]
        ):
            raise Refusal("stale", "not the committed visible revision, or not a newer renewal")
        _step("before_commit")
        with st._write() as con:
            _fresh(a["sent_at"], received)
            now_row, now_tomb, now_peer = _receiver_rows(con, peer_id, mirror_id, grant_id)
            if now_tomb is not None or now_peer != "trusted":
                raise Refusal("revoked", "ended meanwhile")
            if not _same_row(row, now_row):
                raise Refusal("stale", "the copy changed meanwhile")
            now = _wall()
            con.execute(
                "UPDATE variable_mirrors SET lease_until = ?, renewal_seq = ?, updated_at = ?"
                " WHERE mirror_id = ?",
                (_lease_until(now, a), a["renewal_seq"], now, mirror_id),
            )


def apply_revoke(st: store.Store, peer_id: str, a: dict) -> None:
    """Apply one ``variable.revoke``: a terminal tombstone for the grant, and the copy and its
    bindings deleted when they belong to that grant. It narrows, so no freshness check refuses
    it. Idempotent."""
    uid, grant_id = a["variable_uid"], a["grant_id"]
    mirror_id = mirror_id_for(peer_id, uid)
    with _locked(st):
        with st._write() as con:
            row, tomb, _peer = _receiver_rows(con, peer_id, mirror_id, grant_id)
            owned = row is not None and row["peer_id"] == peer_id and row["grant_id"] == grant_id
            if tomb is None and not owned:
                count = con.execute(
                    "SELECT COUNT(*) FROM variable_tombstones WHERE peer_id = ?", (peer_id,)
                ).fetchone()[0]
                if count >= TOMBSTONES_PER_PEER_MAX:
                    raise Refusal("busy", "too many tombstones")
            top = max(a["revision"], row["revision"] if owned else 0, tomb[0] if tomb else 0)
            con.execute(
                "INSERT OR REPLACE INTO variable_tombstones (peer_id, grant_id, max_revision, at)"
                " VALUES (?, ?, ?, ?)",
                (peer_id, grant_id, top, _wall()),
            )
            # Only the CALLER's copy: `mirror_id` derives from the authenticated peer, so a revoke
            # naming another peer's grant id can never reach that peer's bindings.
            con.execute(
                "DELETE FROM variable_bindings WHERE mirror_id = ? AND grant_id = ?",
                (mirror_id, grant_id),
            )
            if owned:
                con.execute("DELETE FROM variable_mirrors WHERE mirror_id = ?", (mirror_id,))
        if owned:
            _destroy_mirror_files(st, mirror_id)


#: Value files whose sealed content was opened and found good, by path → (inode, size, mtime):
#: the periodic reconcile re-opens only a file that changed since (a tampered or replaced file is
#: a new signature). Per process.
_VERIFIED: dict[str, tuple[int, int, int]] = {}


def _verified(path: Path) -> bool:
    try:
        s = os.stat(path, follow_symlinks=False)
    except FileNotFoundError:
        return False
    sig = (s.st_ino, s.st_size, s.st_mtime_ns)
    if _VERIFIED.get(str(path)) == sig:
        return True
    if _open_bytes(path) is None:  # bytes: a secret FILE need not be text
        _VERIFIED.pop(str(path), None)
        return False
    _VERIFIED[str(path)] = sig
    return True


def reconcile(st: store.Store, *, now: float | None = None) -> dict:
    """Start-up and every round: a copy past its lease is deleted (its bindings stay, serving
    nothing until the same grant delivers again); every file that is not a live row's committed
    visible value is destroyed (retired first); a row whose committed value is missing or does
    not open is marked as needing repair. Returns counts. Blocking."""
    if not st.db_path.exists():
        return {"lapsed": 0, "destroyed": 0, "repair": 0}
    now = _wall() if now is None else now
    destroyed = repair = 0
    if not _files(st):
        with st._connect() as con:
            if con.execute("SELECT 1 FROM variable_mirrors LIMIT 1").fetchone() is None:
                return {"lapsed": 0, "destroyed": 0, "repair": 0}  # nothing held: no lock taken
    with _locked(st):
        with st._connect() as con:
            lapsed = con.execute(
                "SELECT mirror_id FROM variable_mirrors WHERE lease_until <= ?", (now,)
            ).fetchall()
        if lapsed:
            with st._write() as con:
                con.execute("DELETE FROM variable_mirrors WHERE lease_until <= ?", (now,))
        with st._connect() as con:
            rows = {
                r["mirror_id"]: r for r in con.execute("SELECT * FROM variable_mirrors").fetchall()
            }
        d = _values_dir(st)
        for path in _files(st):
            if path.name.startswith(".tmp-"):
                with contextlib.suppress(FileNotFoundError):
                    path.unlink()
                continue
            m = _FILE_RE.fullmatch(path.name)
            row = rows.get(m.group(1)) if m else None
            keep = (
                m is not None
                and row is not None
                and m.group(4) == "bin"
                and row["grant_id"] == m.group(2)
                and row["revision"] == int(m.group(3))
            )
            if keep and _verified(path):
                continue
            _destroy(path)
            destroyed += 1
        broken = [
            mid
            for mid, row in rows.items()
            if not row["needs_repair"]
            and not (d / _file_name(mid, row["grant_id"], row["revision"], visible=True)).is_file()
        ]
        if broken:
            with st._write() as con:
                for mid in broken:
                    con.execute(
                        "UPDATE variable_mirrors SET needs_repair = 1 WHERE mirror_id = ?", (mid,)
                    )
            repair = len(broken)
    return {"lapsed": len(lapsed), "destroyed": destroyed, "repair": repair}


def forget_peer(st: store.Store, peer_id: str) -> None:
    """The peer is no longer to be trusted with this instance (``peer.bye``: it revoked us):
    every copy it delivered goes now, with its bindings. Tombstones stay."""
    with _locked(st):
        with st._write() as con:
            con.execute(
                "DELETE FROM variable_bindings WHERE mirror_id IN"
                " (SELECT mirror_id FROM variable_mirrors WHERE peer_id = ?)",
                (peer_id,),
            )
            con.execute("DELETE FROM variable_mirrors WHERE peer_id = ?", (peer_id,))
    reconcile(st)


# ── launch resolution (local, never a round trip) ─────────────────────

_DEFAULT_STORES: dict[str, store.Store] = {}
_DEFAULT_STORES_LOCK = threading.Lock()


def default_store() -> store.Store:
    """THIS process's federation store at the configured directory, one object per directory
    (its schema is checked once, not on every launch)."""
    key = str(identity.state_dir())
    with _DEFAULT_STORES_LOCK:
        st = _DEFAULT_STORES.get(key)
        if st is None:
            st = _DEFAULT_STORES[key] = store.Store(Path(key))
    return st


class Unusable(Exception):
    """A binding a launch cannot use now. ``reason`` is a short code."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _usable_rows(con, project_id: str, now: float) -> list:
    return con.execute(
        "SELECT b.name, b.agent_access, b.grant_id AS bound_grant, b.mirror_id AS bound_mirror,"
        " m.*, p.state AS peer_state,"
        " (SELECT 1 FROM variable_tombstones t WHERE t.peer_id = m.peer_id"
        "  AND t.grant_id = m.grant_id) AS tombstoned"
        " FROM variable_bindings b LEFT JOIN variable_mirrors m ON m.mirror_id = b.mirror_id"
        " LEFT JOIN peers p ON p.peer_id = m.peer_id WHERE b.project_id = ? ORDER BY b.name",
        (project_id,),
    ).fetchall()


def _why_not(row, now: float) -> str | None:
    if row["mirror_id"] is None or row["grant_id"] != row["bound_grant"]:
        return "not_delivered"
    if row["peer_state"] != "trusted" or row["tombstoned"]:
        return "revoked"
    if row["lease_until"] <= now:
        return "lapsed"
    if row["needs_repair"]:
        return "needs_repair"
    return None


def _committed_bytes(st: store.Store, row) -> bytes | None:
    path = _values_dir(st) / _file_name(
        row["mirror_id"], row["grant_id"], row["revision"], visible=True
    )
    return _open_bytes(path)


def _committed_value(st: store.Store, row) -> str | None:
    """A committed SCALAR value as text; ``None`` for a file or a value that does not open."""
    if row["kind"] != "secret":
        return None
    data = _committed_bytes(st, row)
    try:
        return None if data is None else data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def resolve(st: store.Store, project_id: str, name: str, *, now: float | None = None) -> str:
    """THE launch resolution of a delivered secret bound into ``project_id`` as ``name``: the
    plaintext, SERVER-ONLY, or :class:`Unusable`. Only the row's committed revision, only while
    the row is live, unexpired and untombstoned, and only its visible value. Local reads only."""
    now = _wall() if now is None else now
    if not st.db_path.exists():
        raise Unusable("not_bound")
    with st._read() as con:
        rows = [r for r in _usable_rows(con, project_id, now) if r["name"] == name]
    if not rows:
        raise Unusable("not_bound")
    why = _why_not(rows[0], now)
    if why is not None:
        raise Unusable(why)
    if rows[0]["kind"] != "secret":
        raise Unusable("not_text")  # a delivered FILE reaches agents through the broker only
    value = _committed_value(st, rows[0])
    if value is None:
        raise Unusable("needs_repair")
    return value


def _holder(row, project_id: str) -> dict:
    """A holder dict for a usable binding row: what the broker, MCP resolution and template sends
    carry. No value. Its ``secret`` marker changes with the committed revision (and grant), so a
    copy, a check or a send bound to an older revision is not current."""
    return {
        "id": row["mirror_id"],
        "name": row["name"],
        "kind": row["kind"],
        "scope": "project",
        "project_id": project_id,
        "agent_access": bool(row["agent_access"]),
        "definition": {},
        "federated": True,
        "secret": {
            "mirror": row["mirror_id"],
            "grant": row["grant_id"],
            "revision": row["revision"],
        },
        # A file keeps its own name for the copy a tool may need (validated on receipt).
        **(
            {"file": {"name": row["file_name"], "size": row["file_size"]}}
            if row["kind"] == "secret_file"
            else {}
        ),
    }


def bound(
    st: store.Store, project_id: str, *, need_access: bool, now: float | None = None
) -> tuple[dict[str, dict], dict[str, str]]:
    """The delivered secrets bound into ``project_id`` that a use may take NOW:
    ``(usable, refused)`` keyed by binding name. ``need_access``: the use hands the value to an
    AGENT (the secrets broker, a template send into its terminal), so the binding's own
    ``agent_access`` must be on; ``False`` only for server-side use (an MCP server's credential),
    for which the binding itself is the receiving operator's consent. A holder carries no value."""
    now = _wall() if now is None else now
    out: dict[str, dict] = {}
    refused: dict[str, str] = {}
    if not st.db_path.exists():
        return out, refused
    with st._read() as con:
        rows = _usable_rows(con, project_id, now)
    for row in rows:
        why = _why_not(row, now)
        if why is not None:
            refused[row["name"]] = why
            continue
        if need_access and not row["agent_access"]:
            refused[row["name"]] = "access_off"
            continue
        out[row["name"]] = _holder(row, project_id)
    return out, refused


def offered(st: store.Store, project_id: str, *, now: float | None = None):
    """What the secrets broker may offer an agent of ``project_id`` (``secrets_broker._offered``):
    ``(offered, refused)`` keyed by binding name, ``agent_access`` required (:func:`bound`)."""
    return bound(st, project_id, need_access=True, now=now)


def marker(holder: dict | None) -> str:
    """A comparable marker of a :func:`bound` holder (``missing`` for none): the copy, its grant
    and its committed revision. Never a value or a digest of one."""
    if not holder:
        return "missing"
    m = holder.get("secret") or {}
    return f"{holder.get('id')}:{m.get('grant')}:{m.get('revision')}"


def value_for(st: store.Store, holder: dict, *, need_access: bool = True) -> bytes | None:
    """The bytes of a :func:`bound` holder, re-checked NOW against the holder's own copy, never
    against whatever holds its name today: the binding of THAT copy into the holder's project
    under the holder's name still exists, was made under the copy's current grant (and, with
    ``need_access``, has ``agent_access`` on); the copy is live, unexpired, untombstoned, its peer
    trusted, and its committed revision and grant are the holder's marker; its value is visible.
    ``None`` otherwise."""
    marker = holder.get("secret") or {}
    mirror_id, pid, name = holder.get("id"), holder.get("project_id"), holder.get("name")
    if not isinstance(mirror_id, str) or not MIRROR_RE.fullmatch(mirror_id):
        return None
    now = _wall()
    try:
        if not st.db_path.exists():
            return None
        with st._read() as con:
            rows = [
                r
                for r in _usable_rows(con, pid, now)
                if r["bound_mirror"] == mirror_id and r["name"] == name
            ]
    except (store.StoreError, OSError):
        return None
    if len(rows) != 1:
        return None
    row = rows[0]
    if _why_not(row, now) is not None or (need_access and not row["agent_access"]):
        return None
    if row["mirror_id"] != mirror_id or (row["grant_id"], row["revision"]) != (
        marker.get("grant"),
        marker.get("revision"),
    ):
        return None
    return _committed_bytes(st, row)


def text_for(st: store.Store, holder: dict, *, need_access: bool) -> str | None:
    """:func:`value_for` of a SCALAR as text; ``None`` for a file (a template send or an MCP
    credential never takes one). SERVER-ONLY."""
    if holder.get("kind") != "secret":
        return None
    raw = value_for(st, holder, need_access=need_access)
    try:
        return None if raw is None else raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def binding_names() -> set[str]:
    """Every name a delivered secret is bound under in some project of THIS instance, whatever
    its state: what a template's library secret field may name (``templates``). Names only;
    ``set()`` when the store cannot be read."""
    try:
        st = default_store()
        if not st.db_path.exists():
            return set()
        with st._read() as con:
            return {
                r["name"]
                for r in con.execute(
                    "SELECT b.name FROM variable_bindings b JOIN variable_mirrors m"
                    " ON m.mirror_id = b.mirror_id WHERE m.kind = 'secret'"
                )
            }
    except Exception:  # noqa: BLE001 — unreadable: no delivered name is offered
        return set()


def holds_local_rules(value: str, *, single_line: bool = False) -> bool:
    """Whether a delivered value would be accepted as a LOCAL secret's value: no control
    character (ESC would end a bracketed paste), no CR (it would submit a line), no lone
    surrogate, at most ``template_vars.VALUE_MAX`` characters. A line feed IS allowed by these
    rules (a multi-line secret pastes as one message), so a sink that must stay on one line (an
    MCP credential, a header or an environment value) passes ``single_line=True``, which
    refuses any LF too. The wire admits more (8 KiB, any text but NUL); the sinks that type or
    send a value as text take only a value that holds these rules (Hermes 9471, 9486)."""
    from .. import template_vars, templates

    try:
        checked = templates._text(
            {"value": value},
            "value",
            max_len=template_vars.VALUE_MAX,
            required=True,
            multiline=True,
        )
    except templates.TemplateError:
        return False
    return checked == value and not (single_line and "\n" in value)


def bound_or_none(project_id: str | None, *, need_access: bool) -> dict[str, dict]:
    """:func:`bound`'s usable holders on THIS process's store, or ``{}`` when there is no project
    or the store cannot be read (fail closed: nothing delivered is used)."""
    if not project_id:
        return {}
    try:
        return bound(default_store(), project_id, need_access=need_access)[0]
    except Exception:  # noqa: BLE001 — unreadable: nothing delivered is used
        log.warning("delivered secrets could not be read; none is used")
        return {}


# ── the receiving operator: list and bind ─────────────────────────────


def _mirror_view(row, bindings: list, now: float) -> dict:
    if row["lease_until"] <= now:
        state = "lapsed"
    elif row["needs_repair"]:
        state = "needs_repair"
    else:
        state = "live"
    return {
        "mirror_id": row["mirror_id"],
        "peer_id": row["peer_id"],
        "grant_id": row["grant_id"],
        "variable_uid": row["variable_uid"],
        "revision": row["revision"],
        "lease_until": row["lease_until"],
        "state": state,
        "kind": row["kind"],
        "file": (
            {"name": row["file_name"], "size": row["file_size"]}
            if row["kind"] == "secret_file"
            else None
        ),
        "bindings": [
            {
                "project_id": b["project_id"],
                "name": b["name"],
                "agent_access": bool(b["agent_access"]),
            }
            for b in bindings
            if b["mirror_id"] == row["mirror_id"] and b["grant_id"] == row["grant_id"]
        ],
    }


def received(st: store.Store, *, now: float | None = None) -> list[dict]:
    """The secrets peers delivered here, for this instance's operator. Never a value."""
    now = _wall() if now is None else now
    if not st.db_path.exists():
        return []
    with st._read() as con:
        rows = con.execute("SELECT * FROM variable_mirrors ORDER BY mirror_id").fetchall()
        bindings = con.execute("SELECT * FROM variable_bindings ORDER BY project_id").fetchall()
    return [_mirror_view(r, bindings, now) for r in rows]


def _project_names(project_id: str) -> set[str]:
    """The names ``project_id`` already uses in the local variables store (strict: a store that
    cannot be read in full refuses the binding)."""
    from .. import template_vars

    records = template_vars._read_strictly()
    return {
        r["name"]
        for r in records
        if r["scope"] == template_vars.SCOPE_PROJECT and r["project_id"] == project_id
    }


def bind(
    st: store.Store, mirror_id: object, project_id: object, *, name: object, agent_access: object
) -> dict:
    """The receiving operator binds a delivered secret into ONE project under ``name``, and says
    whether that project's agents may request it (``agent_access``, off unless ``True``). The
    binding serves only the grant the copy was delivered under. Blocking."""
    from .. import projects, template_vars

    if not isinstance(mirror_id, str) or not MIRROR_RE.fullmatch(mirror_id):
        raise DeliveryError(
            "not_found",
            said("no such shared secret", "errorsFederation.secrets.noSuchSharedSecret"),
            404,
        )
    try:
        pid = template_vars.project_id(project_id)
    except template_vars.VariableError:
        raise DeliveryError(
            "not_found", said("unknown project", "errorsFederation.secrets.unknownProject"), 404
        ) from None
    if pid not in projects.load():
        raise DeliveryError(
            "not_found", said("unknown project", "errorsFederation.secrets.unknownProject"), 404
        )
    if not isinstance(name, str) or not variable_names.VARIABLE_NAME_RE.fullmatch(name):
        raise DeliveryError(
            "invalid",
            said(
                f"a name is {variable_names.VARIABLE_NAME_RULE}",
                "errorsFederation.secrets.nameRule",
                max=variable_names.VARIABLE_NAME_MAX,
            ),
        )
    if agent_access is not None and not isinstance(agent_access, bool):
        raise DeliveryError(
            "invalid",
            said("agent_access is true or false", "errorsFederation.secrets.agentAccessTrueFalse"),
        )
    with _locked(st):
        # Read under the lock, right before the write: a project variable created meanwhile is
        # seen (the broker would prefer the project's own anyway; this makes the 409 exact).
        try:
            taken = _project_names(pid)
        except template_vars.ResolutionUnavailable:
            raise DeliveryError(
                "unavailable",
                said(
                    "the variables store can't be read right now",
                    "errorsFederation.secrets.variablesStoreReadRight",
                ),
                503,
            ) from None
        if name in taken:
            raise DeliveryError(
                "conflict",
                said(
                    "this project already has a variable of that name",
                    "errorsFederation.secrets.projectAlreadyVariableName",
                ),
                409,
            )
        with st._write() as con:
            row = con.execute(
                "SELECT * FROM variable_mirrors WHERE mirror_id = ?", (mirror_id,)
            ).fetchone()
            if row is None:
                raise DeliveryError(
                    "not_found",
                    said("no such shared secret", "errorsFederation.secrets.noSuchSharedSecret"),
                    404,
                )
            clash = con.execute(
                "SELECT mirror_id FROM variable_bindings WHERE project_id = ? AND name = ?",
                (pid, name),
            ).fetchone()
            if clash is not None and clash["mirror_id"] != mirror_id:
                raise DeliveryError(
                    "conflict",
                    said(
                        "this project already binds that name",
                        "errorsFederation.secrets.projectAlreadyBindsName",
                    ),
                    409,
                )
            now = _wall()
            con.execute(
                "INSERT INTO variable_bindings (mirror_id, grant_id, project_id, name,"
                " agent_access, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (mirror_id, project_id) DO UPDATE SET grant_id ="
                " excluded.grant_id, name = excluded.name, agent_access = excluded.agent_access,"
                " updated_at = excluded.updated_at",
                (mirror_id, row["grant_id"], pid, name, 1 if agent_access else 0, now, now),
            )
            bindings = con.execute(
                "SELECT * FROM variable_bindings WHERE mirror_id = ?", (mirror_id,)
            ).fetchall()
    return _mirror_view(row, bindings, _wall())


def unbind(st: store.Store, mirror_id: object, project_id: object) -> None:
    """Remove one binding. It narrows. Idempotent. Blocking."""
    if not isinstance(mirror_id, str) or not MIRROR_RE.fullmatch(mirror_id):
        raise DeliveryError(
            "not_found",
            said("no such shared secret", "errorsFederation.secrets.noSuchSharedSecret"),
            404,
        )
    if not isinstance(project_id, str) or len(project_id) > 64:
        raise DeliveryError(
            "not_found", said("unknown project", "errorsFederation.secrets.unknownProject"), 404
        )
    with _locked(st):
        with st._write() as con:
            con.execute(
                "DELETE FROM variable_bindings WHERE mirror_id = ? AND project_id = ?",
                (mirror_id, project_id),
            )


# ── redaction ─────────────────────────────────────────────────────────


def _default_values_dir() -> Path:
    return identity.state_dir() / VALUES_DIR


def signature() -> object:
    """What the redaction cache keys on: every value file's name, inode, size and mtime."""
    d = _default_values_dir()
    try:
        names = sorted(os.listdir(d))
    except FileNotFoundError:
        return "absent"
    out = []
    for n in names:
        with contextlib.suppress(FileNotFoundError):
            s = os.stat(d / n, follow_symlinks=False)
            out.append((n, s.st_ino, s.st_size, s.st_mtime_ns))
    return tuple(out)


def secret_values_checked(*, lenient: bool = False) -> list[str]:
    """Every delivered value held on this instance (pending and visible), for the redaction
    inventory. FAIL CLOSED: a value file that does not open raises, as an unreadable secret file
    does (``vault_files``); the reconciler removes such a file on its next pass. ``lenient`` (the
    label checks' inventory only, never a send) skips such a file instead."""
    d = _default_values_dir()
    try:
        names = sorted(os.listdir(d))
    except FileNotFoundError:
        return []
    out: list[str] = []
    for n in names:
        if n.startswith(".tmp-"):
            continue
        path = d / n
        if not path.exists():
            continue  # destroyed between the listing and the read
        data = _open_bytes(path, checked=not lenient)
        if data is None:
            if lenient or not path.exists():
                continue
            raise RuntimeError("a delivered secret's file could not be read")
        try:
            out.append(data.decode("utf-8"))
        except UnicodeDecodeError:
            continue  # a binary secret file contributes nothing (the documented residual)
    return out


# ── the owner ─────────────────────────────────────────────────────────


@dataclass(frozen=True)
class VariableGrant:
    grant_id: str
    variable_id: str
    principal: str
    level: str
    expires_at: float
    lease_seconds: int
    revision: int
    renewal_seq: int
    acked_revision: int
    acked_at: float | None
    last_sent_at: float | None
    latest_deletion_at: float | None
    refusal: str | None
    revoke_acked_at: float | None
    state: str
    created_at: float
    ended_at: float | None
    end_reason: str | None
    kind: str = KIND

    @property
    def peer_id(self) -> str:
        return self.principal[len(store.PRINCIPAL_PEER) :]


def _vgrant(row) -> VariableGrant:
    return VariableGrant(
        grant_id=row["grant_id"],
        variable_id=row["variable_id"],
        principal=row["principal"],
        level=row["level"],
        expires_at=row["expires_at"],
        lease_seconds=row["lease_seconds"],
        revision=row["revision"],
        renewal_seq=row["renewal_seq"],
        acked_revision=row["acked_revision"],
        acked_at=row["acked_at"],
        last_sent_at=row["last_sent_at"],
        latest_deletion_at=row["latest_deletion_at"],
        refusal=row["refusal"],
        revoke_acked_at=row["revoke_acked_at"],
        state=row["state"],
        created_at=row["created_at"],
        ended_at=row["ended_at"],
        end_reason=row["end_reason"],
    )


def grant_and_peer_state(
    st: store.Store, grant_id: str, peer_id: str
) -> tuple[VariableGrant | None, str | None]:
    """The variable grant and the asking peer's state in ONE statement (``grants.authorize``'s
    store read). A plain read."""
    if not st.db_path.exists():
        return None, None
    with st._connect() as con:
        row = con.execute(
            "SELECT g.*, (SELECT state FROM peers WHERE peer_id = ?) AS peer_state"
            " FROM (SELECT 1) LEFT JOIN variable_grants g ON g.grant_id = ?",
            (peer_id, grant_id),
        ).fetchone()
    if row is None:
        return None, None
    return (_vgrant(row) if row["grant_id"] is not None else None), row["peer_state"]


def _library_record(records: list[dict], uid: str) -> dict | None:
    for rec in records:
        if rec.get("id") == uid and rec.get("scope") == "global":
            return rec
    return None


_LIBRARY_CACHE: tuple[object, list[dict]] | None = None
_LIBRARY_LOCK = threading.Lock()


def _library_signature() -> object:
    from .. import template_vars

    try:
        s = os.stat(template_vars.store_path())
    except FileNotFoundError:
        return "absent"
    return (s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def _library() -> list[dict] | None:
    """One strict read of the variables library, or ``None`` when it cannot be read in full.
    A complete read is reused while the file is the same (inode, size, times): the store
    publishes by rename, so any write is a new signature. A failed read is never cached."""
    global _LIBRARY_CACHE
    from .. import template_vars

    sig = _library_signature()
    with _LIBRARY_LOCK:
        if _LIBRARY_CACHE is not None and _LIBRARY_CACHE[0] == sig:
            return _LIBRARY_CACHE[1]
    try:
        records = template_vars._read_strictly_full()
    except Exception:  # noqa: BLE001 — unreadable is not permission and not proof of deletion
        return None
    if _library_signature() == sig:
        with _LIBRARY_LOCK:
            _LIBRARY_CACHE = (sig, records)
    return records


@dataclass(frozen=True)
class FileValue:
    """A secret FILE's value as the owner delivers it (#2500 P3): its display name and bytes."""

    name: str
    data: bytes = field(repr=False)

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.data).hexdigest()


def variable_state(
    uid: str, records: list[dict] | None = None
) -> tuple[str, str | FileValue | None]:
    """``("ok", value)`` while ``uid`` is still a set, decryptable GLOBAL secret (text) or
    secret FILE (a :class:`FileValue`, #2500 P3) of the library; ``("gone", None)`` when it no
    longer exists or is no longer one of those (or is unset); ``("sign_in", None)`` when the file
    holds an MCP server's sign-in NOW (a login is never shared, whenever it became one: the grant
    ends); ``("unreadable", None)`` when the store or the MCP registry cannot be read in full or
    the value does not open (decides nothing: the caller neither sends nor ends the grant).
    Every owner-side use reads this: grant creation, ``grants.authorize``, ``prepare`` and each
    ``variable.fetch`` chunk. SERVER-ONLY."""
    from .. import template_vars

    if records is None:
        records = _library()
    if records is None:
        return "unreadable", None
    rec = _library_record(records, uid)
    if rec is None or rec.get("unset"):
        return "gone", None
    if rec.get("kind") == "secret_file":
        if "file" not in rec:
            return "gone", None
        login = _sign_in_state(rec.get("name", ""))
        if login != "no":
            return ("sign_in" if login == "yes" else "unreadable"), None
        data = template_vars.file_bytes(rec)
        if data is None:
            return "unreadable", None
        return "ok", FileValue(rec["file"]["name"], data)
    if rec.get("kind") != "secret" or "secret" not in rec:
        return "gone", None
    value = template_vars._decrypt(rec)
    if value is None:
        return "unreadable", None
    return "ok", value


def _sign_in_state(name: str) -> str:
    """``"yes"`` when a library secret file of ``name`` holds an MCP server's sign-in (a refresh
    token BattleLab renews for that server), ``"no"``, or ``"unknown"`` when the registry cannot
    be read. Such a file is never shared: it is a login, not a value an operator typed."""
    from .. import mcp_registry

    try:
        servers = mcp_registry.read()["servers"]
        held = any(
            (setting := mcp_registry.sign_in_setting(srv)) is not None
            and setting.get("variable") == name
            for srv in servers
        )
    except Exception:  # noqa: BLE001 — unknown, and the callers fail closed
        return "unknown"
    return "yes" if held else "no"


def _event(con, grant_id: str, event: str, now: float, revision=None, seq=None) -> None:
    con.execute(
        "INSERT INTO variable_grant_events (grant_id, at, event, revision, renewal_seq)"
        " VALUES (?, ?, ?, ?, ?)",
        (grant_id, now, event, revision, seq),
    )


def _digest(grant_id: str, value: str | FileValue) -> str:
    if isinstance(value, FileValue):
        # A file: its name and its bytes' SHA-256 (a rename re-delivers too), keyed as a scalar.
        return template_secrets.keyed_digest(
            f"fed-variable-file:{grant_id}", f"{value.name}\0{value.sha256}"
        )
    return template_secrets.keyed_digest(f"fed-variable:{grant_id}", value)


def _seconds(raw: object, *, default: int, low: int, high: int, what: str) -> int:
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        raise DeliveryError(
            "invalid",
            said(
                f"{what} must be a number of seconds",
                "errorsFederation.secrets.numberSeconds",
                what=str(what),
            ),
        )
    try:
        value = float(raw)
    except OverflowError:
        raise DeliveryError(
            "invalid",
            said(f"{what} is out of range", "errorsFederation.secrets.outRange", what=str(what)),
        ) from None
    if not math.isfinite(value) or not low <= value <= high:
        raise DeliveryError(
            "invalid",
            said(
                f"{what} must be between {low} and {high} seconds",
                "errorsFederation.secrets.betweenSeconds",
                what=str(what),
                low=str(low),
                high=str(high),
            ),
        )
    return int(value)


def create_variable_grant(
    st: store.Store,
    *,
    variable_id: object,
    peer_id: object,
    expires_in: object = None,
    lease_seconds: object = None,
    accept_risk: object = False,
) -> VariableGrant:
    """The owner shares ONE global secret variable with ONE trusted peer at level ``use``. Only
    on the operator's explicit word (``accept_risk: true`` in this request). A mirror delivered
    here is not a library record and can never be granted onward. Blocking."""
    if not isinstance(peer_id, str) or not identity.PEER_ID_RE.fullmatch(peer_id):
        raise DeliveryError(
            "not_found", said("unknown peer", "errorsFederation.common.unknownPeer"), 404
        )
    if not isinstance(variable_id, str) or not UID_RE.fullmatch(variable_id):
        raise DeliveryError(
            "not_found", said("unknown variable", "errorsFederation.secrets.unknownVariable"), 404
        )
    if accept_risk is not True:
        raise DeliveryError(
            "risk",
            said(
                f"{RISK} Send accept_risk: true to share it.", "errorsFederation.secrets.sendRisk"
            ),
        )
    expires = _seconds(
        expires_in, default=EXPIRY_DEFAULT_S, low=EXPIRY_MIN_S, high=EXPIRY_MAX_S, what="expires_in"
    )
    lease = _seconds(
        lease_seconds,
        default=LEASE_DEFAULT_S,
        low=LEASE_MIN_S,
        high=LEASE_MAX_S,
        what="lease_seconds",
    )
    state, value = variable_state(variable_id)
    if state == "unreadable":
        raise DeliveryError(
            "unavailable",
            said(
                "the variables store can't be read right now",
                "errorsFederation.secrets.variablesStoreReadRight",
            ),
            503,
        )
    if state == "sign_in":
        raise DeliveryError(
            "not_shareable",
            said(
                "an MCP server's sign-in is a login and is never shared",
                "errorsFederation.secrets.mcpSignInNeverShared",
            ),
            422,
        )
    if state != "ok" or value is None:
        raise DeliveryError(
            "not_shareable",
            said(
                "only a saved secret or secret file of the library can be shared",
                "errorsFederation.secrets.onlySavedSecrets",
            ),
            422,
        )
    if isinstance(value, FileValue):
        if len(value.data) > FILE_MAX_BYTES:
            raise DeliveryError(
                "too_large",
                said(
                    f"a shared secret file is at most {FILE_MAX_BYTES} bytes",
                    "errorsFederation.secrets.sharedSecretFileMost",
                    fileMaxBytes=FILE_MAX_BYTES,
                ),
                413,
            )
    elif len(value.encode("utf-8")) > VALUE_MAX_BYTES:
        raise DeliveryError(
            "too_large",
            said(
                f"a shared secret is at most {VALUE_MAX_BYTES} bytes",
                "errorsFederation.secrets.sharedSecretMostBytes",
                valueMaxBytes=VALUE_MAX_BYTES,
            ),
            413,
        )
    principal = store.principal_of(peer_id)
    now = _wall()
    grant_id = store.new_grant_id()
    digest = _digest(grant_id, value)
    with st._write() as con:
        peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
        if peer is None:
            raise DeliveryError(
                "not_found", said("unknown peer", "errorsFederation.common.unknownPeer"), 404
            )
        if peer["state"] != "trusted":
            raise DeliveryError(
                "conflict",
                said("this peer is no longer trusted", "errorsFederation.common.peerLongerTrusted"),
                409,
            )
        _end_due(con, now, "principal = ?", (principal,))
        if con.execute(
            "SELECT 1 FROM variable_grants WHERE variable_id = ? AND principal = ?"
            " AND state = 'live'",
            (variable_id, principal),
        ).fetchone():
            raise DeliveryError(
                "conflict",
                said(
                    "this secret is already shared with this peer",
                    "errorsFederation.secrets.secretAlreadySharedPeer",
                ),
                409,
            )
        count = con.execute(
            "SELECT COUNT(*) FROM variable_grants WHERE principal = ? AND state = 'live'",
            (principal,),
        ).fetchone()[0]
        if count >= GRANTS_PER_PEER_MAX:
            raise DeliveryError(
                "conflict",
                said(
                    f"at most {GRANTS_PER_PEER_MAX} secrets can be shared with one peer",
                    "errorsFederation.secrets.mostSecretsSharedOne",
                    grantsPerPeerMax=GRANTS_PER_PEER_MAX,
                ),
                409,
            )
        con.execute(
            "INSERT INTO variable_grants (grant_id, variable_id, principal, level, expires_at,"
            " lease_seconds, revision, value_digest, state, created_at)"
            " VALUES (?, ?, ?, 'use', ?, ?, 1, ?, 'live', ?)",
            (grant_id, variable_id, principal, now + expires, lease, digest, now),
        )
        _event(con, grant_id, "granted", now, revision=1)
        row = con.execute(
            "SELECT * FROM variable_grants WHERE grant_id = ?", (grant_id,)
        ).fetchone()
    return _vgrant(row)


def _end(con, grant_id: str, state: str, reason: str, now: float) -> None:
    con.execute(
        "UPDATE variable_grants SET state = ?, ended_at = ?, end_reason = ?"
        " WHERE grant_id = ? AND state = 'live'",
        (state, now, reason, grant_id),
    )
    _event(con, grant_id, reason, now)


def _end_due(con, now: float, where: str = "1", params: tuple = ()) -> int:
    rows = con.execute(
        "SELECT grant_id FROM variable_grants WHERE state = 'live' AND expires_at <= ?"  # noqa: S608
        f" AND {where}",
        (now, *params),
    ).fetchall()
    for r in rows:
        _end(con, r["grant_id"], "expired", "expired", now)
    return len(rows)


def revoke_variable_grant(st: store.Store, grant_id: object) -> VariableGrant:
    """The owner ends a grant. The peer's copy is deleted when it acknowledges the revoke, or at
    the latest at ``latest_deletion_at``. Idempotent. Blocking."""
    from . import grants

    if not grants.valid_grant_id(grant_id) or not st.db_path.exists():
        raise DeliveryError(
            "not_found", said("unknown grant", "errorsFederation.common.unknownGrant"), 404
        )
    now = _wall()
    with st._write() as con:
        row = con.execute(
            "SELECT * FROM variable_grants WHERE grant_id = ?", (grant_id,)
        ).fetchone()
        if row is None:
            raise DeliveryError(
                "not_found", said("unknown grant", "errorsFederation.common.unknownGrant"), 404
            )
        if row["state"] == "live":
            _end(con, grant_id, "revoked", "revoked", now)  # type: ignore[arg-type]
        row = con.execute(
            "SELECT * FROM variable_grants WHERE grant_id = ?", (grant_id,)
        ).fetchone()
    return _vgrant(row)


def sweep(st: store.Store, *, now: float | None = None) -> int:
    """End the variable grants whose expiry passed (each then has a revoke to deliver)."""
    if not st.db_path.exists():
        return 0
    now = _wall() if now is None else now
    with st._connect() as con:
        due = con.execute(
            "SELECT 1 FROM variable_grants WHERE state = 'live' AND expires_at <= ? LIMIT 1",
            (now,),
        ).fetchone()
    if due is None:
        return 0  # nothing to end: no write transaction every round
    with st._write() as con:
        return _end_due(con, now)


def status(g: VariableGrant, now: float) -> str:
    """What the owner's UI says about the peer's copy:

    * ``pending`` — live, the current revision not acknowledged yet;
    * ``delivered`` — live, the current revision acknowledged;
    * ``revoking`` — ended, the revoke not acknowledged: deleted when acknowledged, or at the
      latest at ``latest_deletion_at``;
    * ``deleted`` — ended and the revoke acknowledged (or nothing was ever sent);
    * ``lapsed`` — ended, never acknowledged, and ``latest_deletion_at`` has passed.
    """
    if g.state == "live":
        return "delivered" if g.acked_revision >= g.revision else "pending"
    if g.revoke_acked_at is not None or g.renewal_seq == 0:
        return "deleted"
    if g.latest_deletion_at is not None and g.latest_deletion_at <= now:
        return "lapsed"
    return "revoking"


def public(g: VariableGrant, now: float | None = None) -> dict:
    """A variable grant as the owner's operator API shows it. Never a value or a digest."""
    now = _wall() if now is None else now
    return {
        "grant_id": g.grant_id,
        "variable_id": g.variable_id,
        "peer_id": g.peer_id,
        "kind": KIND,
        "level": g.level,
        "expires_at": g.expires_at,
        "lease_seconds": g.lease_seconds,
        "revision": g.revision,
        "acked_revision": g.acked_revision,
        "acked_at": g.acked_at,
        "latest_deletion_at": g.latest_deletion_at,
        "refusal": g.refusal,
        "state": g.state,
        "status": status(g, now),
        "created_at": g.created_at,
        "ended_at": g.ended_at,
        "end_reason": g.end_reason,
    }


def list_grants(st: store.Store, peer_id: str | None = None) -> list[VariableGrant]:
    if not st.db_path.exists():
        return []
    with st._connect() as con:
        rows = con.execute(
            "SELECT * FROM variable_grants WHERE (? IS NULL OR principal = ?)"
            " ORDER BY created_at, grant_id",
            (
                None if peer_id is None else store.principal_of(peer_id),
                None if peer_id is None else store.principal_of(peer_id),
            ),
        ).fetchall()
    return [_vgrant(r) for r in rows]


def grant_events(st: store.Store, grant_id: str) -> list[dict]:
    if not st.db_path.exists():
        return []
    with st._connect() as con:
        rows = con.execute(
            "SELECT at, event, revision, renewal_seq FROM variable_grant_events"
            " WHERE grant_id = ? ORDER BY id",
            (grant_id,),
        ).fetchall()
    return [dict(r) for r in rows]


def get_grant(st: store.Store, grant_id: str) -> VariableGrant | None:
    if not st.db_path.exists():
        return None
    with st._connect() as con:
        row = con.execute(
            "SELECT * FROM variable_grants WHERE grant_id = ?", (grant_id,)
        ).fetchone()
    return _vgrant(row) if row is not None else None


def record_ack(st: store.Store, grant_id: str, peer_id: str, revision: int) -> None:
    """The peer acknowledged ``revision`` (after durable application there)."""
    now = _wall()
    with st._write() as con:
        row = con.execute(
            "SELECT acked_revision, revision FROM variable_grants WHERE grant_id = ?"
            " AND principal = ? AND state = 'live'",
            (grant_id, store.principal_of(peer_id)),
        ).fetchone()
        if row is None or revision > row["revision"]:
            return
        if revision > row["acked_revision"]:
            con.execute(
                "UPDATE variable_grants SET acked_revision = ?, acked_at = ?, refusal = NULL"
                " WHERE grant_id = ?",
                (revision, now, grant_id),
            )
        _event(con, grant_id, "acked", now, revision=revision)


def _record_refusal(st: store.Store, grant_id: str, code: str) -> None:
    now = _wall()
    with st._write() as con:
        # `stale`: the peer cannot renew what it holds (lost, lapsed, needs repair): deliver again.
        reset = ", acked_revision = 0" if code == "stale" else ""
        con.execute(
            f"UPDATE variable_grants SET refusal = ?{reset} WHERE grant_id = ?",  # noqa: S608
            (code, grant_id),
        )
        _event(con, grant_id, f"refused:{code}"[:40], now)


def _record_revoke_acked(st: store.Store, grant_id: str) -> None:
    now = _wall()
    with st._write() as con:
        con.execute(
            "UPDATE variable_grants SET revoke_acked_at = ? WHERE grant_id = ?"
            " AND revoke_acked_at IS NULL",
            (now, grant_id),
        )
        _event(con, grant_id, "revoke_acked", now)


def plan(st: store.Store, peer_id: str, *, now: float | None = None) -> list[tuple[str, str]]:
    """What one peer is owed, in order: revokes first, then deliveries of a revision it has not
    acknowledged (only the newest: the value is read when its frame is built), then renewals
    due. A changed value moves the grant's revision here (detected by its keyed digest)."""
    if not st.db_path.exists():
        return []
    now = _wall() if now is None else now
    principal = store.principal_of(peer_id)
    with st._connect() as con:
        peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
        rows = con.execute(
            "SELECT * FROM variable_grants WHERE principal = ? ORDER BY created_at, grant_id",
            (principal,),
        ).fetchall()
    if peer is None or peer["state"] != "trusted":
        return []
    revokes, delivers, renews = [], [], []
    records = _library() if any(r["state"] == "live" for r in rows) else []
    for row in rows:
        g = _vgrant(row)
        if g.state != "live":
            if g.revoke_acked_at is None and g.renewal_seq > 0:
                revokes.append(("revoke", g.grant_id))
            continue
        if g.refusal in ("revoked",):
            continue
        if g.acked_revision < g.revision or _value_changed(g, row["value_digest"], records):
            delivers.append(("deliver", g.grant_id))
        elif g.last_sent_at is None or now - g.last_sent_at >= g.lease_seconds * RENEW_FRACTION:
            renews.append(("renew", g.grant_id))
    return revokes + delivers + renews


#: ``(grant id, library signature) → the value's keyed digest``, so a round over an unchanged
#: library decrypts and digests nothing again. Cleared whenever the library changes.
_DIGESTS: dict[tuple[str, object], str] = {}


def _value_changed(g: VariableGrant, digest: str, records: list[dict] | None) -> bool:
    sig = _library_signature()
    key = (g.grant_id, sig)
    if key not in _DIGESTS:
        state, value = variable_state(g.variable_id, records)
        if state != "ok" or value is None:
            return state in ("gone", "sign_in")  # a send attempt ends the grant (`prepare`)
        if any(k[1] != sig for k in _DIGESTS):
            _DIGESTS.clear()
        _DIGESTS[key] = _digest(g.grant_id, value)
    return _DIGESTS[key] != digest


def prepare(
    st: store.Store, grant_id: str, peer_id: str, action: str
) -> tuple[str, dict, int] | None:
    """Build ONE frame for ``action`` (``deliver`` or ``renew``): ``(verb, args, size)``, or
    ``None`` when nothing may be sent. Passes ``grants.authorize`` (the variable branch) first.
    In ONE transaction it takes the next ``renewal_seq``, caps the lease at the grant's expiry,
    applies the admission rule and records the frame (``latest_deletion_at`` moves) BEFORE it is
    sent, so a crash after sending still counts it. The value is read now: only the newest
    revision is ever sent (coalescing). Blocking."""
    from . import grants

    g = grants.authorize(st, grant_id, peer_id, None, kind=KIND, need=LEVEL)
    if g is None:
        state, _ = variable_state(_variable_of(st, grant_id) or "")
        if state in ("gone", "sign_in"):
            reason = "variable_gone" if state == "gone" else "sign_in"
            with st._write() as con:
                _end(con, grant_id, "revoked", reason, _wall())
        return None
    state, value = variable_state(g.variable_id)
    if state != "ok" or value is None:
        return None
    now = _wall()
    digest = _digest(grant_id, value)
    with st._write() as con:
        row = con.execute(
            "SELECT * FROM variable_grants WHERE grant_id = ? AND state = 'live'", (grant_id,)
        ).fetchone()
        peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
        if row is None or peer is None or peer["state"] != "trusted":
            return None
        if row["principal"] != store.principal_of(peer_id):
            return None
        revision = row["revision"]
        if digest != row["value_digest"]:
            revision += 1
            con.execute(
                "UPDATE variable_grants SET revision = ?, value_digest = ? WHERE grant_id = ?",
                (revision, digest, grant_id),
            )
            _event(con, grant_id, "rotated", now, revision=revision)
        if action == "renew" and row["acked_revision"] != revision:
            action = "deliver"
        lease = int(min(row["lease_seconds"], math.floor(row["expires_at"] - now)))
        if lease < 1:
            _end(con, grant_id, "expired", "expired", now)
            return None
        seq = row["renewal_seq"] + 1
        args = {
            "grant_id": grant_id,
            "variable_uid": row["variable_id"],
            "revision": revision,
            "renewal_seq": seq,
            "lease_seconds": lease,
            "sent_at": now,
        }
        verb = "variable.renew"
        if action == "deliver":
            verb = "variable.deliver"
            if isinstance(value, FileValue):
                # #2500 P3: the description only; the receiver fetches the bytes
                # (`variable.fetch`, chunked), bound to this revision and digest.
                if len(value.data) > FILE_MAX_BYTES:
                    _event(con, grant_id, "refused:too_large", now, revision=revision)
                    return None
                args["file"] = {
                    "size": len(value.data),
                    "sha256": value.sha256,
                    "name": value.name,
                }
            else:
                try:
                    args["value_b64"] = encode_value(value)
                except TooLarge:
                    _event(con, grant_id, "refused:too_large", now, revision=revision)
                    return None
        try:
            size = admit(verb, args)
        except TooLarge:
            _event(con, grant_id, "refused:too_large", now, revision=revision)
            return None
        latest = max(row["latest_deletion_at"] or 0.0, now + lease + DELETION_SLACK_S)
        con.execute(
            "UPDATE variable_grants SET renewal_seq = ?, last_sent_at = ?,"
            " latest_deletion_at = ? WHERE grant_id = ?",
            (seq, now, latest, grant_id),
        )
        _event(
            con,
            grant_id,
            "delivered" if action == "deliver" else "renewed",
            now,
            revision=revision,
            seq=seq,
        )
    return verb, args, size


def _variable_of(st: store.Store, grant_id: str) -> str | None:
    g = get_grant(st, grant_id)
    return g.variable_id if g is not None else None


def _acked(st: store.Store, grant_id: str, revision: int) -> bool:
    g = get_grant(st, grant_id)
    return g is not None and g.acked_revision >= revision


def peers_with_work(st: store.Store) -> list[str]:
    if not st.db_path.exists():
        return []
    with st._connect() as con:
        rows = con.execute(
            "SELECT DISTINCT principal FROM variable_grants WHERE state = 'live'"
            " OR (revoke_acked_at IS NULL AND renewal_seq > 0)"
        ).fetchall()
    return [r["principal"][len(store.PRINCIPAL_PEER) :] for r in rows]


#: Codes a peer answers that say THIS frame will not be applied as sent: recorded on the grant
#: (shown to the operator), and the peer is retried after its backoff.
REFUSALS = frozenset({"clock_skew", "too_late", "revoked", "stale", "conflict"})


class Deliverer:
    """The owner's delivery loop for one :class:`service.Federation`. Per peer: one request in
    flight, nothing queued (the value is read when its frame is built: latest-revision
    coalescing), exponential backoff with a cap. Over all peers: at most
    :data:`PEERS_DELIVERING_MAX` delivering at once."""

    def __init__(self, fed) -> None:
        self.fed = fed
        self._sem: asyncio.Semaphore | None = None
        self._running: set[str] = set()
        self._again: set[str] = set()
        self._backoff: dict[str, tuple[float, float]] = {}
        #: Bytes of the request in flight per peer (one at a time; at most PEER_BUFFER_MAX).
        self.buffered: dict[str, int] = {}
        #: The most peers seen delivering at once (a measurement and a test's evidence).
        self.peak = 0

    def kick(self, peer_id: str) -> None:
        if self.fed._stopped:
            return
        if peer_id in self._running:
            self._again.add(peer_id)
            return
        self._running.add(peer_id)
        self.fed._spawn(self._run(peer_id))

    async def round(self) -> None:
        """The dialer round's share: the receiver's reconcile and lease sweep, the owner's
        expiry sweep, and a delivery pass for every connected peer owed something."""
        st = self.fed.store
        await asyncio.to_thread(reconcile, st)
        await asyncio.to_thread(sweep, st)
        now = time.monotonic()
        for peer_id in await asyncio.to_thread(peers_with_work, st):
            if self.fed.channel_for(peer_id) is None:
                continue
            if self._backoff.get(peer_id, (0.0, 0.0))[1] > now:
                continue
            self.kick(peer_id)

    def connected(self, peer_id: str) -> None:
        """A (re)connect: its backoff is forgotten and a pass starts now."""
        self._backoff.pop(peer_id, None)
        self.kick(peer_id)

    def _failed(self, peer_id: str) -> None:
        delay = min(BACKOFF_MAX_S, self._backoff.get(peer_id, (BACKOFF_MIN_S / 2, 0.0))[0] * 2)
        self._backoff[peer_id] = (delay, time.monotonic() + delay)

    async def _run(self, peer_id: str) -> None:
        try:
            if self._sem is None:
                self._sem = asyncio.Semaphore(PEERS_DELIVERING_MAX)
            async with self._sem:
                self.peak = max(self.peak, PEERS_DELIVERING_MAX - self._sem._value)
                while True:
                    self._again.discard(peer_id)
                    ok = await self._pass(peer_id)
                    if not ok or peer_id not in self._again:
                        break
        except Exception:
            log.exception("federation: delivering shared secrets failed")
            self._failed(peer_id)
        finally:
            self._running.discard(peer_id)
            self._again.discard(peer_id)

    async def _pass(self, peer_id: str) -> bool:
        st = self.fed.store
        work = await asyncio.to_thread(plan, st, peer_id)
        for action, grant_id in work:
            channel = self.fed.channel_for(peer_id)
            if channel is None:
                return False
            if action == "revoke":
                g = await asyncio.to_thread(get_grant, st, grant_id)
                if g is None:
                    continue
                try:
                    await channel.call(
                        "variable.revoke",
                        {
                            "grant_id": grant_id,
                            "variable_uid": g.variable_id,
                            "revision": g.revision,
                        },
                        timeout=CALL_TIMEOUT_S,
                    )
                except ch.CallError:
                    self._failed(peer_id)
                    return False
                await asyncio.to_thread(_record_revoke_acked, st, grant_id)
                continue
            prepared = await asyncio.to_thread(prepare, st, grant_id, peer_id, action)
            if prepared is None:
                continue
            verb, args, size = prepared
            if size > PEER_BUFFER_MAX:  # pragma: no cover — bounded by OPEN_INFO_MAX
                continue
            self.buffered[peer_id] = size
            try:
                await channel.call(verb, args, timeout=CALL_TIMEOUT_S)
            except ch.CallError as exc:
                if exc.code in REFUSALS:
                    await asyncio.to_thread(_record_refusal, st, grant_id, exc.code)
                self._failed(peer_id)
                return False
            finally:
                args.pop("value_b64", None)
                self.buffered[peer_id] = 0
            if verb == "variable.deliver" and not await asyncio.to_thread(
                _acked, st, grant_id, args["revision"]
            ):
                self._failed(peer_id)  # the ack was lost: the same revision goes again
                return False
        self._backoff.pop(peer_id, None)
        return True


# ── the receiver's last refusal per peer (the "clock skew" state) ─────

#: Refusals the receiving operator can act on: their clocks, or a frame held too long.
SHOWN_REFUSALS = frozenset({"clock_skew", "too_late"})
#: ``(store directory, peer id) → (code, at)``: this process's memory of the LAST deliver or
#: renew from that peer that was refused for a reason in :data:`SHOWN_REFUSALS`, cleared by the
#: next one applied. A fixed code and a time, never a value; lost on restart (a hint, not state).
_REFUSALS: dict[tuple[str, str], tuple[str, float]] = {}
_REFUSALS_LOCK = threading.Lock()


def _note(st: store.Store, peer_id: str, code: str | None) -> None:
    key = (str(st.db_path.parent), peer_id)
    with _REFUSALS_LOCK:
        if code is None:
            _REFUSALS.pop(key, None)
        elif code in SHOWN_REFUSALS:
            _REFUSALS[key] = (code, _wall())


def refusals(st: store.Store) -> dict[str, dict]:
    """``{peer_id: {code, at}}``: the last shown refusal per peer on this store (see
    :data:`_REFUSALS`), for the receiving operator's list."""
    d = str(st.db_path.parent)
    with _REFUSALS_LOCK:
        return {p: {"code": c, "at": at} for (k, p), (c, at) in _REFUSALS.items() if k == d}


# ── the verb handlers ─────────────────────────────────────────────────


async def _fetch_file(channel: ch.Channel, args: dict) -> bytes:
    """RECEIVER (#2500 P3). The bytes of the file ``args["file"]`` describes, fetched from the
    owner chunk by chunk (``variable.fetch``), every chunk bound to ``(grant, revision,
    sha256)``. Bounded by the announced size (itself at most :data:`FILE_MAX_BYTES`), and the
    assembled bytes must be exactly that size with that SHA-256, or nothing is applied. Any
    refusal or mismatch is a :class:`Refusal`; the owner tries again later."""
    want = args["file"]
    buf = bytearray()
    while len(buf) < want["size"]:
        try:
            r = await channel.call(
                "variable.fetch",
                {
                    "grant_id": args["grant_id"],
                    "revision": args["revision"],
                    "sha256": want["sha256"],
                    "offset": len(buf),
                },
                timeout=CALL_TIMEOUT_S,
            )
        except ch.CallError:
            raise Refusal("busy", "the file could not be fetched") from None
        if not isinstance(r, dict) or r.get("offset") != len(buf) or r.get("size") != want["size"]:
            raise Refusal("stale", "the file changed while it was fetched")
        raw = r.get("data")
        if not isinstance(raw, str) or not raw.isascii():
            raise Refusal("stale", "a chunk did not decode")
        try:
            part = base64.b64decode(raw, validate=True)
        except binascii.Error:
            raise Refusal("stale", "a chunk did not decode") from None
        if not part or len(buf) + len(part) > want["size"]:
            raise Refusal("stale", "a chunk did not fit the announced size")
        buf += part
    data = bytes(buf)
    if hashlib.sha256(data).hexdigest() != want["sha256"]:
        raise Refusal("stale", "the file's digest does not match")
    return data


def fetch_chunk(data: bytes, offset: int, *, limit: int | None = None) -> dict:
    """The answer for ``offset``: #2128's chunked transfer (``library.fit_chunk``), unchanged."""
    from . import library

    return library.fit_chunk(data, offset, {}, limit=FETCH_CHUNK_BYTES if limit is None else limit)


async def variable_fetch(channel: ch.Channel, args: dict) -> dict:
    """OWNER (#2500 P3). One chunk of a shared secret FILE, for the peer the grant names, at the
    grant's CURRENT revision and the file's current SHA-256 only: anything else is ``stale`` and
    the receiver gets the next delivery instead, so bytes of two revisions are never assembled.
    The variable branch of ``grants.authorize`` on arrival and as the last await; every refusal
    of the grant is the one code ``no_grant``."""
    from . import grants

    fed, peer_id = channel.context
    st = fed.store
    g = await asyncio.to_thread(
        grants.authorize, st, args["grant_id"], peer_id, args["revision"], kind=KIND, need=LEVEL
    )
    if g is None:
        raise ch.VerbError(NO_GRANT)
    state, value = await asyncio.to_thread(variable_state, g.variable_id)
    if state != "ok" or not isinstance(value, FileValue):
        raise ch.VerbError("stale")
    if g.revision != args["revision"] or value.sha256 != args["sha256"]:
        raise ch.VerbError("stale")
    if args["offset"] >= len(value.data):
        raise ch.VerbError("stale")
    result = fetch_chunk(value.data, args["offset"])
    again = await asyncio.to_thread(
        grants.authorize, st, args["grant_id"], peer_id, args["revision"], kind=KIND, need=LEVEL
    )
    if again is None:
        raise ch.VerbError(NO_GRANT)
    return result


async def variable_deliver(channel: ch.Channel, args: dict) -> dict:
    """RECEIVER. Apply, then acknowledge (``variable.ack``) the revision that is now committed
    and visible here, then answer. The handler's receipt time starts the apply window, which a
    secret file's fetch (#2500 P3) counts against too."""
    received_at = _monotonic()
    fed, peer_id = channel.context
    if "file" in args:
        try:
            args = {**args, "data": await _fetch_file(channel, args)}
        except Refusal as exc:
            log.info("federation: a shared secret file was not fetched (%s)", exc.reason)
            raise ch.VerbError(exc.code) from None
    try:
        revision = await asyncio.to_thread(apply_deliver, fed.store, peer_id, args, received_at)
    except Refusal as exc:
        log.info("federation: a shared secret was not applied (%s)", exc.reason or exc.code)
        _note(fed.store, peer_id, exc.code)
        raise ch.VerbError(exc.code) from None
    except template_secrets.SecretKeyUnavailable:
        raise ch.VerbError("unavailable") from None
    _note(fed.store, peer_id, None)
    fed.secrets_changed()
    with contextlib.suppress(ch.CallError):
        await channel.call(
            "variable.ack",
            {"grant_id": args["grant_id"], "revision": revision},
            timeout=ACK_TIMEOUT_S,
        )
    return {}


async def variable_renew(channel: ch.Channel, args: dict) -> dict:
    received_at = _monotonic()
    fed, peer_id = channel.context
    try:
        await asyncio.to_thread(apply_renew, fed.store, peer_id, args, received_at)
    except Refusal as exc:
        log.info("federation: a shared secret's renewal was refused (%s)", exc.reason or exc.code)
        _note(fed.store, peer_id, exc.code)
        raise ch.VerbError(exc.code) from None
    _note(fed.store, peer_id, None)
    return {}


async def variable_revoke(channel: ch.Channel, args: dict) -> dict:
    fed, peer_id = channel.context
    try:
        await asyncio.to_thread(apply_revoke, fed.store, peer_id, args)
    except Refusal as exc:
        raise ch.VerbError(exc.code) from None
    fed.secrets_changed()
    return {}


async def variable_ack(channel: ch.Channel, args: dict) -> dict:
    """OWNER. The per-call check (the variable branch of ``grants.authorize``) on arrival and as
    the last await; every refusal is the one code ``no_grant``."""
    from . import grants

    fed, peer_id = channel.context
    st = fed.store
    g = await asyncio.to_thread(
        grants.authorize, st, args["grant_id"], peer_id, args["revision"], kind=KIND, need=LEVEL
    )
    if g is None:
        raise ch.VerbError(NO_GRANT)
    await asyncio.to_thread(record_ack, st, args["grant_id"], peer_id, args["revision"])
    g = await asyncio.to_thread(
        grants.authorize, st, args["grant_id"], peer_id, args["revision"], kind=KIND, need=LEVEL
    )
    if g is None:
        raise ch.VerbError(NO_GRANT)
    return {}
