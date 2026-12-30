"""Permanent ownership of source histories by structured clients (#1277).

This is identity metadata, never a message/event or credential store. A creation intent precedes
the native handoff; a native id is bound once and never released by archive, disable or restart.
Domain callers validate request metadata and must never include messages or credentials.

Mutation and actual console admission callers already hold the plugin launch lock. Binding
nonblockingly acquires the plugin worker fence and relevant console writer locks before its
short ledger transaction; it never waits for those locks or performs an RPC. Discovery reads
need no launch lock. Every process sharing native stores must share the ledger, admission and
runtime/lock directories; external SSH CLIs do not honor these locks.

Initialization publishes a durable sentinel before the database. A missing/corrupt initialized
database is unavailable, never a fresh empty ledger. No release or pending-clear API exists;
`discharge` is the only way an unbound intent goes, under #1278's conditions. `unbind_unused`
is the one exception to a permanent binding: a history its agent never stored.
"""

from __future__ import annotations

import contextlib
import functools
import hashlib
import json
import logging
import math
import os
import re
import sqlite3
import stat
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

from .error_text import said
from .plugins import kinds, provenance, storage
from .plugins.manifest import MAX_NATIVE_ID_LEN, compile_id_pattern

SCHEMA_VERSION = 1
MAX_DATABASE_BYTES = 32 * 1024 * 1024
MAX_RECORDS = 50_000
MAX_REQUEST_BYTES = 16 * 1024
MAX_RUNTIME_ENTRIES = 50_000
_APP_KEY = re.compile(r"[a-z][a-z0-9-]{1,23}:[0-9a-f-]{36}")
_SOURCE_LAYOUTS = frozenset(value[0] for value in kinds.API_SOURCE_KINDS.values())
_DATABASE_LAYOUTS = frozenset({"opencode-sqlite", "opencode2-sqlite"})
_UNAVAILABLE = "native history ownership is unavailable; console access was refused"

log = logging.getLogger("agent_sessions.native_ownership")
#: One journal line per distinct cause per window: a damaged ledger fails every read.
_LOG_EVERY_S = 30.0
_LOGGED: dict[str, float] = {}


class OwnershipError(RuntimeError):
    def __init__(self, code: str, detail: str):
        super().__init__(detail)
        self.code, self.detail = code, detail


@dataclass(frozen=True)
class SourceIdentity:
    layout: str
    canonical_path: str
    key: str
    id_pattern: str


@dataclass(frozen=True)
class SourceOwnership:
    bound_native_ids: frozenset[str] = frozenset()
    pending: bool = False


@dataclass(frozen=True)
class Intent:
    app_session_key: str
    operation_id: str
    source: SourceIdentity
    owner_token: str
    request: dict
    native_id: str | None
    created_at: float
    bound_at: float | None

    @property
    def state(self) -> str:
        return "pending" if self.native_id is None else "bound"


def _source_key(layout: str, path: str) -> str:
    return hashlib.sha256(json.dumps([layout, path], separators=(",", ":")).encode()).hexdigest()


@functools.lru_cache(maxsize=64)
def _pattern(value: str):
    # Manifests replace their final '$' with '\\Z' after validating the bounded grammar.
    # Cached: every ledger row carries its source's pattern and is validated twice per read, and
    # the grammar walk cost two thirds of a snapshot, held inside the read transaction (#2647).
    # A refused pattern raises and is not cached, so it is refused again on every use.
    raw = value[:-2] + "$" if value.endswith(r"\Z") else value
    return compile_id_pattern(raw)


def source_identity(prov) -> SourceIdentity | None:
    """Derive identity from the registered source shape, never a client path or engine alias."""
    manifest = getattr(prov, "manifest", None)
    if (
        manifest is None
        or manifest.runtime != "pty"
        or manifest.identity.kind != "agent"
        or manifest.store is None
        or manifest.store.layout not in _SOURCE_LAYOUTS
    ):
        return None
    try:
        # A history store that is ONE database (opencode) is identified by that database, as
        # its console provider resolves it (`store.path_env` first): two providers reading one
        # file fence each other on its `ses_*` ids, whatever root each declares (#1312).
        root = (
            prov.store_path("db")
            if manifest.store.layout in _DATABASE_LAYOUTS
            else prov.store_root()
        )
        if root is None or not Path(root).is_absolute():
            raise ValueError
        path = str(Path(root).resolve(strict=False))
        if not path or "\x00" in path or len(path) > 4096:
            raise ValueError
        pattern = manifest.session_id.pattern.pattern
        _pattern(pattern)
        layout = manifest.store.layout
        return SourceIdentity(layout, path, _source_key(layout, path), pattern)
    except (
        OSError,
        ValueError,
        TypeError,
        AttributeError,
        RuntimeError,
        provenance.ProvenanceError,
    ):
        raise OwnershipError(
            "unavailable", said(_UNAVAILABLE, "errorsApiSessions.ownership.unavailable")
        ) from None


def _source(source: SourceIdentity) -> None:
    if not isinstance(source, SourceIdentity) or (
        not isinstance(source.layout, str)
        or source.layout not in _SOURCE_LAYOUTS
        or not isinstance(source.canonical_path, str)
        or not os.path.isabs(source.canonical_path)
        or os.path.normpath(source.canonical_path) != source.canonical_path
        or "\x00" in source.canonical_path
        or len(source.canonical_path) > 4096
        or source.key != _source_key(source.layout, source.canonical_path)
    ):
        raise OwnershipError("invalid", "invalid native source identity")
    try:
        _pattern(source.id_pattern)
    except (ValueError, TypeError, AttributeError):
        raise OwnershipError("invalid", "invalid native source identity") from None


def _uuid(value: object, name: str) -> str:
    try:
        if not isinstance(value, str) or str(uuid.UUID(value)) != value:
            raise ValueError
    except (ValueError, AttributeError):
        raise OwnershipError("invalid", f"{name} must be a canonical UUID") from None
    return value


def _app_key(value: object) -> str:
    if not isinstance(value, str) or not _APP_KEY.fullmatch(value):
        raise OwnershipError("invalid", "invalid structured session key")
    _uuid(value.split(":", 1)[1], "session id")
    return value


def _request(value: object) -> str:
    try:
        if not isinstance(value, dict):
            raise ValueError
        encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
        if len(encoded.encode()) > MAX_REQUEST_BYTES:
            raise ValueError

        # Require JSON values without coercing integer keys, tuples or custom subclasses.
        def keys(item, depth=0):
            if depth > 32:
                return False
            if type(item) is dict:
                return all(type(k) is str and keys(v, depth + 1) for k, v in item.items())
            if type(item) is list:
                return all(keys(v, depth + 1) for v in item)
            return item is None or type(item) in (str, int, float, bool)

        if not keys(value):
            raise ValueError
        return encoded
    except (TypeError, ValueError, RecursionError):
        raise OwnershipError(
            "invalid", "creation metadata must be bounded JSON without secrets"
        ) from None


def _paths() -> tuple[Path, Path]:
    root = storage.root()
    return root / "native-ownership.initialized.json", root / "native-ownership" / "ownership.db"


def _private(path: Path, *, missing: bool = False):
    try:
        fd, st = provenance.open_verified(str(path), canonicalize=False)
    except FileNotFoundError:
        if missing:
            return None
        raise
    try:
        if (
            not stat.S_ISREG(st.st_mode)
            or st.st_uid != os.geteuid()
            or st.st_mode & 0o077
            or st.st_nlink != 1
            or st.st_size > MAX_DATABASE_BYTES
        ):
            raise ValueError("ownership file is not private and bounded")
        return st
    finally:
        os.close(fd)


def _sidecars(db: Path, *, database_exists: bool = True) -> None:
    for suffix in ("-journal", "-wal", "-shm"):
        found = _private(db.with_name(db.name + suffix), missing=True)
        if found is not None and (not database_exists or suffix != "-journal"):
            raise ValueError("unexpected ownership journal mode")


_SCHEMA = """
CREATE TABLE identity (ledger_id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE ownership (
 app_session_key TEXT PRIMARY KEY NOT NULL,
 operation_id TEXT UNIQUE NOT NULL,
 source_key TEXT NOT NULL,
 source_layout TEXT NOT NULL,
 source_path TEXT NOT NULL,
 source_pattern TEXT NOT NULL,
 owner_token TEXT NOT NULL,
 request_json TEXT NOT NULL,
 native_id TEXT,
 created_at REAL NOT NULL,
 bound_at REAL,
 UNIQUE(source_key,native_id)
);
CREATE INDEX source_ownership ON ownership(source_key);
"""


#: SQLite busy timeouts. Reads stay short (one slow reader must never hide every source session,
#: #1312). A writer (`reserve` / `bind`, under launch admission) waits longer: in this rollback
#: journal its COMMIT needs every concurrent reader to finish, and at 0.25 s a burst of discovery
#: reads failed a skip start with a 503 that Start again then passed (#1647). `reserve`, `bind`
#: and `discharge` write; every other transaction is a read. A launch's own `lookup` waits like a
#: writer (#2877): giving up there fails the start for good. SQLite's own busy handler does the
#: retrying, so only BUSY/LOCKED waits; any other error is terminal as before.
READ_BUSY_TIMEOUT = 0.25
WRITE_BUSY_TIMEOUT = 2.0


def _connect(db: Path, *, timeout: float = READ_BUSY_TIMEOUT) -> sqlite3.Connection:
    before = _private(db)
    _sidecars(db)
    con = sqlite3.connect(db.as_uri() + "?mode=rw", uri=True, timeout=timeout, isolation_level=None)
    try:
        after = _private(db)
        if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
            raise ValueError("ownership database changed while opening")
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA trusted_schema=OFF")
        con.execute("PRAGMA synchronous=FULL")
        if con.execute("PRAGMA journal_mode").fetchone()[0] != "delete":
            raise ValueError("unsupported ownership journal mode")
        # SQLite must refuse growth inside the transaction, leaving existing ownership usable.
        # A size check after commit would instead strand an otherwise valid ledger over its cap.
        page_size = con.execute("PRAGMA page_size").fetchone()[0]
        max_pages = MAX_DATABASE_BYTES // page_size
        if max_pages < 1 or con.execute("PRAGMA page_count").fetchone()[0] > max_pages:
            raise ValueError("ownership database exceeds its capacity")
        con.execute(f"PRAGMA max_page_count={max_pages}")
        return con
    except BaseException:
        con.close()
        raise


def _initialize(marker: Path, db: Path) -> dict:
    identity = {"version": SCHEMA_VERSION, "ledger_id": str(uuid.uuid4())}
    storage.write(marker, identity)
    with storage.directory(db.parent) as dfd:
        fd = os.open(db.name, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=dfd)
        os.close(fd)
        con = _connect(db)
        try:
            con.execute("BEGIN IMMEDIATE")
            for statement in _SCHEMA.split(";"):
                if statement.strip():
                    con.execute(statement)
            con.execute("INSERT INTO identity VALUES (?)", (identity["ledger_id"],))
            con.execute("PRAGMA user_version=1")
            con.execute("COMMIT")
            os.fsync(dfd)
        finally:
            con.close()
    return identity


# The last database generation that passed `quick_check`. The check scans the whole file, so
# repeating it on every read made each session-list scan cost O(ledger) (#1277 review).
_VERIFIED: tuple | None = None


@contextlib.contextmanager
def _ledger(*, initialize: bool = False, wait: bool = False):
    """No launch lock: callers must never acquire one while holding this short transaction.

    ``wait`` (and ``initialize``) selects the longer SQLite busy timeout, for a writer and for a
    launch's own read; it changes no locking (#1647).

    Initialization and creation intents serialize on the ledger's own lock. Reads (and `bind`,
    whose caller already holds launch admission, which also orders every `reserve`) use a plain
    SQLite read transaction instead: an exclusive lock on every discovery read made one slow
    reader hide every source session behind a lock timeout.
    """
    try:
        if initialize:
            with storage.locked("native-ownership"), _open(initialize=True) as con:
                yield con
            return
        busy = WRITE_BUSY_TIMEOUT if wait else READ_BUSY_TIMEOUT
        try:
            with _open(initialize=False, busy=busy) as con:
                yield con
        except _Initializing:
            # Initialization writes the marker before the database. A reader in that one-time
            # window waits for the initializer instead of reporting initialized state missing.
            with (
                storage.locked("native-ownership"),
                _open(initialize=False, locked=True, busy=busy) as con,
            ):
                yield con
    except OwnershipError:
        raise
    except (
        OSError,
        ValueError,
        sqlite3.Error,
        provenance.ProvenanceError,
        storage.StateError,
    ) as exc:
        # The caller only ever learns "unavailable"; the journal keeps the cause, so a refused
        # launch under load ("database is locked", a busy lock) can be told from damage (#2647).
        _log_unavailable(exc)
        raise OwnershipError(
            "unavailable", said(_UNAVAILABLE, "errorsApiSessions.ownership.unavailable")
        ) from None


def _log_unavailable(exc: BaseException) -> None:
    cause = f"{type(exc).__name__}: {exc}"[:300]
    now = time.monotonic()
    if now - _LOGGED.get(cause, -_LOG_EVERY_S) < _LOG_EVERY_S:
        return
    if len(_LOGGED) > 256:
        _LOGGED.clear()
    _LOGGED[cause] = now
    log.warning("native ownership ledger unavailable: %s", cause)


class _Initializing(Exception):
    pass


@contextlib.contextmanager
def _open(*, initialize: bool, locked: bool = False, busy: float | None = None):
    global _VERIFIED
    marker, db = _paths()
    _private(marker, missing=True)
    identity = storage.read(marker)
    present = _private(db, missing=True)
    _sidecars(db, database_exists=present is not None)
    if identity is None and present is None:
        if not initialize:
            yield None
            return
        identity = _initialize(marker, db)
    elif identity is not None and present is None and not (initialize or locked):
        raise _Initializing
    elif identity is None or present is None:
        raise ValueError("initialized ownership state is missing")
    if set(identity) != {"version", "ledger_id"} or (
        type(identity["version"]) is not int or identity["version"] != SCHEMA_VERSION
    ):
        raise ValueError("ownership initialization marker is invalid")
    try:
        _uuid(identity["ledger_id"], "ledger id")
    except OwnershipError:
        raise ValueError("ownership initialization marker is invalid") from None
    if busy is None:
        busy = WRITE_BUSY_TIMEOUT if initialize else READ_BUSY_TIMEOUT
    con = _connect(db, timeout=busy)
    try:
        if con.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
            raise ValueError("unsupported ownership schema")
        con.execute("BEGIN IMMEDIATE" if initialize else "BEGIN")
        try:
            # Inside the transaction, so the generation checked is the one this caller reads.
            con.execute("SELECT COUNT(*) FROM identity").fetchone()
            st = os.stat(db)
            generation = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, identity["ledger_id"])
            if generation != _VERIFIED:
                if con.execute("PRAGMA quick_check(1)").fetchone()[0] != "ok":
                    raise ValueError("ownership integrity check failed")
            ids = con.execute("SELECT ledger_id FROM identity LIMIT 2").fetchall()
            if len(ids) != 1 or ids[0][0] != identity["ledger_id"]:
                raise ValueError("ownership database does not match its marker")
            _VERIFIED = generation
            yield con
            _private(db)
            _sidecars(db)
            con.execute("COMMIT")
        except BaseException:
            con.execute("ROLLBACK")
            raise
    finally:
        con.close()


#: What `_intent` reads, in the order `source_snapshot` packs it.
_COLUMNS = (
    "app_session_key",
    "operation_id",
    "source_key",
    "source_layout",
    "source_path",
    "source_pattern",
    "owner_token",
    "request_json",
    "native_id",
    "created_at",
    "bound_at",
)


def _intent(row) -> Intent:
    try:
        source = SourceIdentity(
            row["source_layout"], row["source_path"], row["source_key"], row["source_pattern"]
        )
        _source(source)
        _app_key(row["app_session_key"])
        _uuid(row["operation_id"], "operation id")
        _uuid(row["owner_token"], "owner token")
        request = json.loads(row["request_json"])
        if _request(request) != row["request_json"]:
            raise ValueError
        native = row["native_id"]
        if native is not None:
            _native(source, native)
        if (native is None) != (row["bound_at"] is None):
            raise ValueError
        created_at, bound_at = row["created_at"], row["bound_at"]
        if not isinstance(created_at, int | float) or not math.isfinite(created_at):
            raise ValueError
        if bound_at is not None and (
            not isinstance(bound_at, int | float) or not math.isfinite(bound_at)
        ):
            raise ValueError
        return Intent(
            row["app_session_key"],
            row["operation_id"],
            source,
            row["owner_token"],
            request,
            native,
            float(created_at),
            bound_at,
        )
    except (ValueError, TypeError, KeyError, OwnershipError):
        raise OwnershipError(
            "unavailable", said(_UNAVAILABLE, "errorsApiSessions.ownership.unavailable")
        ) from None


def _native(source: SourceIdentity, native: object) -> str:
    if (
        not isinstance(native, str)
        or not 0 < len(native) <= MAX_NATIVE_ID_LEN
        or (native.startswith("-") or _pattern(source.id_pattern).fullmatch(native) is None)
    ):
        raise OwnershipError(
            "invalid",
            said(
                "native history id does not match its captured source",
                "errorsApiSessions.ownership.nativeHistoryIdDoes",
            ),
        )
    return native


def reserve(
    app_session_key: str,
    source: SourceIdentity,
    *,
    operation_id: str,
    request: dict,
    owner_token: str,
) -> Intent:
    """Record intent before native creation under caller-held launch admission; repeats recover."""
    _app_key(app_session_key)
    _source(source)
    _uuid(operation_id, "operation id")
    _uuid(owner_token, "owner token")
    encoded = _request(request)
    with _ledger(initialize=True) as con:
        row = con.execute(
            "SELECT * FROM ownership WHERE app_session_key=? OR operation_id=?",
            (app_session_key, operation_id),
        ).fetchone()
        if row is not None:
            previous = _intent(row)
            if (
                previous.app_session_key,
                previous.operation_id,
                previous.source,
                previous.owner_token,
                row["request_json"],
            ) != (app_session_key, operation_id, source, owner_token, encoded):
                raise OwnershipError(
                    "conflict",
                    said(
                        "creation identity was already used for another request",
                        "errorsApiSessions.ownership.creationIdentityAlreadyUsed",
                    ),
                )
            return previous
        if con.execute("SELECT COUNT(*) FROM ownership").fetchone()[0] >= MAX_RECORDS:
            raise OwnershipError(
                "unavailable",
                said(
                    "native ownership capacity was reached",
                    "errorsApiSessions.ownership.nativeOwnershipCapacityReached",
                ),
            )
        con.execute(
            "INSERT INTO ownership VALUES (?,?,?,?,?,?,?,?,NULL,?,NULL)",
            (
                app_session_key,
                operation_id,
                source.key,
                source.layout,
                source.canonical_path,
                source.id_pattern,
                owner_token,
                encoded,
                time.time(),
            ),
        )
        return _intent(
            con.execute(
                "SELECT * FROM ownership WHERE app_session_key=?", (app_session_key,)
            ).fetchone()
        )


def _binding_request(current, operation_id: str, owner_token: str, native_id: str) -> Intent:
    if current is None:
        raise OwnershipError(
            "conflict",
            said(
                "native creation has no recorded intent",
                "errorsApiSessions.ownership.nativeCreationRecordedIntent",
            ),
        )
    if current.operation_id != operation_id or current.owner_token != owner_token:
        raise OwnershipError(
            "conflict",
            said(
                "native binding requires its original creation owner",
                "errorsApiSessions.ownership.nativeBindingRequiresOriginal",
            ),
        )
    _native(current.source, native_id)
    if current.native_id is not None and current.native_id != native_id:
        raise OwnershipError(
            "conflict",
            said(
                "native ownership is already bound to another history",
                "errorsApiSessions.ownership.nativeOwnershipAlreadyBound",
            ),
        )
    return current


@contextlib.contextmanager
def _binding_worker_guard():
    """Try only: an existing candidate owns this fence through process-tree cleanup.

    Candidate operations normally acquire worker before launch. Binding already owns launch,
    so waiting here would reverse that order; refusing immediately cannot form that deadlock.
    The native caller must not already hold worker itself. Retain this fence through commit,
    making later candidate process admission observe the permanent native ownership.
    """
    guard = storage.locked("worker", wait=0)
    try:
        guard.__enter__()
    except storage.StateError:
        raise OwnershipError(
            "busy",
            said(
                "native binding refused: plugin worker admission is busy or unavailable",
                "errorsApiSessions.ownership.nativeBindingRefusedPlugin",
            ),
        ) from None
    except (OSError, ValueError, provenance.ProvenanceError):
        raise OwnershipError(
            "unavailable", said(_UNAVAILABLE, "errorsApiSessions.ownership.unavailable")
        ) from None
    try:
        yield
    finally:
        guard.__exit__(None, None, None)


@contextlib.contextmanager
def _console_binding_guard(source: SourceIdentity, native_id: str, *, fresh_create: bool = False):
    """Under launch admission, refuse existing or unidentified source console writers.

    A new console master can hold a ``new-*`` writer lock before its socket or first transcript
    appears. Inspect lock names AND sockets, independent of transcript scans. Ordinary binding
    needs a durable same-source alias to another history to exempt such a master. Every matching
    provider alias counts, including retiring providers. A correlated native fresh-create response
    proves an unresolved console belongs to a different history; only that internal path exempts its
    writer lock and known-live socket. Unknown probes still refuse, as do all same-history writers.
    """
    from . import dirnames, metadata, ptybridge, sessionlock
    from .engines import base, registry

    try:
        with registry.snapshot_scope(fresh=True, require_current=True) as roster:
            if roster.retirement_problems or roster.problems:
                raise ValueError("console roster is not completely known")
            providers = {
                prov.manifest.id: prov
                for prov in (*roster.providers, *roster.retiring.values())
                if (identity := source_identity(prov)) is not None and identity.key == source.key
            }
        if not providers:
            raise ValueError("native source is no longer available")
        # Attribution never trusts the alias index to be complete (Hermes on #1277): it can be
        # absent, empty, nulled or recreated without an entry. The frame instead rests on an
        # invariant enforced at publication: only a `new-*` placeholder runtime is ever aliased,
        # so a concrete runtime id always writes its OWN history. Every placeholder writer is
        # inventoried below and refuses binding unless a readable alias proves it belongs to
        # another history; a lost alias therefore fails closed.
        _, aliases, _ = metadata.load_checked()
        keys = {f"{engine}:{native_id}" for engine in providers}
        unresolved = set()
        # Admission excludes publication of new aliases while this snapshot is used.
        for directory, suffix, separator in (
            (sessionlock.lock_dir(), ".lock", "_"),
            (ptybridge.runtime_dir(), ".sock", "-"),
        ):
            for index, name in enumerate(dirnames.names(directory)):
                if index >= MAX_RUNTIME_ENTRIES:
                    raise ValueError("console runtime inventory exceeds its bound")
                for engine in providers:
                    prefix = engine + separator
                    if not name.startswith(prefix) or not name.endswith(suffix):
                        continue
                    physical_native = name[len(prefix) : -len(suffix)]
                    if base._NEW_PLACEHOLDER_RE.fullmatch(physical_native) is None:
                        continue  # a concrete runtime writes its own history (see above)
                    key = f"{engine}:{physical_native}"
                    logical_engine, _, logical_native = aliases.get(key, "").partition(":")
                    if logical_engine in providers and providers[
                        logical_engine
                    ].manifest.session_id.accepts(logical_native):
                        if logical_native != native_id:
                            continue
                    else:
                        unresolved.add(key)
                    keys.add(key)
        # Include each physical alias, not merely the first alias engines.physical_key returns.
        for physical, logical in aliases.items():
            engine, sep, physical_native = physical.partition(":")
            logical_engine, _, logical_native = logical.partition(":")
            if logical_engine not in providers or logical_native != native_id:
                continue
            if (
                engine not in providers
                or not sep
                or not base._NEW_PLACEHOLDER_RE.fullmatch(physical_native)
            ):
                # A concrete runtime aliased to another history breaks the attribution frame.
                raise ValueError("source history has an invalid console alias")
            keys.add(physical)
        with contextlib.ExitStack() as stack:
            for key in sorted(keys):
                if fresh_create and key in unresolved:
                    engine, native = key.split(":", 1)
                    if ptybridge.probe_master(ptybridge.socket_path(engine, native)) not in (
                        ptybridge.ALIVE,
                        ptybridge.DEAD,
                    ):
                        raise OwnershipError(
                            "busy",
                            said(
                                "native binding refused: unresolved console state is unknown",
                                "errorsApiSessions.ownership.nativeBindingRefusedUnresolved",
                            ),
                        )
                    continue
                guard = sessionlock.acquire(key)
                if guard is None:
                    reason = (
                        said(
                            "unresolved console creation",
                            "errorsApiSessions.ownership.unresolvedCreation",
                        )
                        if key in unresolved
                        else said("console writer", "errorsApiSessions.ownership.consoleWriter")
                    )
                    raise OwnershipError(
                        "busy",
                        said(
                            f"native binding refused: {reason} is still active",
                            "errorsApiSessions.ownership.nativeBindingRefusedStill",
                            reason=reason,
                        ),
                    )
                stack.enter_context(guard)
                engine, native = key.split(":", 1)
                if ptybridge.probe_master(ptybridge.socket_path(engine, native)) != ptybridge.DEAD:
                    reason = (
                        said(
                            "unresolved console creation",
                            "errorsApiSessions.ownership.unresolvedCreation",
                        )
                        if key in unresolved
                        else said("console master", "errorsApiSessions.ownership.consoleMaster")
                    )
                    raise OwnershipError(
                        "busy",
                        said(
                            f"native binding refused: {reason} is not stopped",
                            "errorsApiSessions.ownership.nativeBindingRefusedStopped",
                            reason=reason,
                        ),
                    )
            yield
    except (OSError, ValueError, metadata.MetadataUnreadable, provenance.ProvenanceError):
        raise OwnershipError(
            "unavailable", said(_UNAVAILABLE, "errorsApiSessions.ownership.unavailable")
        ) from None


def bind(
    app_session_key: str,
    *,
    operation_id: str,
    owner_token: str,
    native_id: str,
    fresh_create: bool = False,
) -> Intent:
    """Bind under caller-held launch admission, holding console guards through the commit.

    The caller must NOT already hold the plugin worker fence or a console writer lock: this
    method tries them without waiting and releases them before returning. The future native
    worker acquires its lifetime writer lock after this permanent exclusion has committed and
    before submitting any turn. Exact bound repeats only observe metadata and remain readable
    after source removal.

    ``fresh_create`` is internal to the worker's correlated thread/start or session/new reply:
    never a guessed/pre-created id, load/resume, or caller-supplied HTTP/IPC field. The reservation
    precedes that request and excludes console adoption until binding; permanent ownership then
    excludes it afterwards. An already running unresolved console cannot own that new history.
    Ordinary binding stays conservative when an alias is missing.
    """
    _app_key(app_session_key)
    _uuid(operation_id, "operation id")
    _uuid(owner_token, "owner token")
    current = _binding_request(
        lookup(app_session_key, wait=True), operation_id, owner_token, native_id
    )
    if current.native_id is not None:
        return current
    with (
        _binding_worker_guard(),
        _console_binding_guard(current.source, native_id, fresh_create=fresh_create),
        _ledger(wait=True) as con,
    ):
        if con is None:
            raise OwnershipError(
                "unavailable", said(_UNAVAILABLE, "errorsApiSessions.ownership.unavailable")
            )
        row = con.execute(
            "SELECT * FROM ownership WHERE app_session_key=?", (app_session_key,)
        ).fetchone()
        checked = _binding_request(
            None if row is None else _intent(row), operation_id, owner_token, native_id
        )
        if checked.native_id is not None:
            return checked
        if checked.source != current.source:
            raise OwnershipError(
                "conflict",
                said(
                    "native creation source changed",
                    "errorsApiSessions.ownership.nativeCreationSourceChanged",
                ),
            )
        try:
            con.execute(
                "UPDATE ownership SET native_id=?,bound_at=? WHERE app_session_key=?",
                (native_id, time.time(), app_session_key),
            )
        except sqlite3.IntegrityError:
            raise OwnershipError(
                "conflict",
                said(
                    "that native history already belongs to another API session",
                    "errorsApiSessions.ownership.nativeHistoryAlreadyBelongs",
                ),
            ) from None
        return _intent(
            con.execute(
                "SELECT * FROM ownership WHERE app_session_key=?", (app_session_key,)
            ).fetchone()
        )


def discharge(app_session_key: str, *, operation_id: str, owner_token: str) -> bool:
    """Release an UNBOUND creation intent under caller-held launch admission (#1278).

    The only recovery for a reservation: the native runtime calls it after proving the owning
    worker's exact containment gone AND that no turn was ever claimed for the session. A bound
    history is permanent and is never discharged; a mismatched owner refuses. Returns whether
    a pending row was removed (an already-discharged intent is an idempotent no-op).
    """
    _app_key(app_session_key)
    _uuid(operation_id, "operation id")
    _uuid(owner_token, "owner token")
    with _ledger(wait=True) as con:
        if con is None:
            return False
        row = con.execute(
            "SELECT * FROM ownership WHERE app_session_key=?", (app_session_key,)
        ).fetchone()
        if row is None:
            return False
        current = _intent(row)
        if current.operation_id != operation_id or current.owner_token != owner_token:
            raise OwnershipError(
                "conflict",
                said(
                    "only the original creation owner may discharge it",
                    "errorsApiSessions.ownership.originalCreationOwnerMay",
                ),
            )
        if current.native_id is not None:
            raise OwnershipError(
                "owned",
                said(
                    "a bound native history is permanent",
                    "errorsApiSessions.ownership.boundNativeHistoryPermanent",
                ),
            )
        con.execute(
            "DELETE FROM ownership WHERE app_session_key=? AND native_id IS NULL",
            (app_session_key,),
        )
        return True


def unbind_unused(
    app_session_key: str, *, operation_id: str, owner_token: str, native_id: str
) -> None:
    """Return a binding to a PENDING intent, under caller-held launch admission.

    For a native history that never came to exist: Codex and Copilot answer a create with an id
    but store nothing until the first turn, so a generation that ended before one leaves an id no
    resume can find. The native runtime calls this only after it proved every generation gone, no
    message handed to the agent, and nothing in the agent's store. The row stays the same owner's
    reservation throughout, so the source is never unguarded; the successor's correlated create
    reply binds it again. A repeat on an already pending row does nothing."""
    _app_key(app_session_key)
    _uuid(operation_id, "operation id")
    _uuid(owner_token, "owner token")
    with _ledger(wait=True) as con:
        row = (
            None
            if con is None
            else con.execute(
                "SELECT * FROM ownership WHERE app_session_key=?", (app_session_key,)
            ).fetchone()
        )
        current = _binding_request(
            None if row is None else _intent(row), operation_id, owner_token, native_id
        )
        if current.native_id is None:
            return
        con.execute(
            "UPDATE ownership SET native_id=NULL,bound_at=NULL"
            " WHERE app_session_key=? AND native_id=?",
            (app_session_key, native_id),
        )


def lookup(app_session_key: str, *, wait: bool = False) -> Intent | None:
    """``wait``: the caller is a launch, which fails for good on a refused read, so it waits out
    another transaction as a writer does instead of giving up after a discovery read's 0.25 s."""
    _app_key(app_session_key)
    with _ledger(wait=wait) as con:
        row = (
            None
            if con is None
            else con.execute(
                "SELECT * FROM ownership WHERE app_session_key=?", (app_session_key,)
            ).fetchone()
        )
        return None if row is None else _intent(row)


def pending_keys() -> list[str]:
    """The app session key of every unbound creation intent, for recovery discovery only (#2620).

    Read-only. A key is a CANDIDATE: the native runtime re-reads its session under the session
    lock and discharges through `discharge` alone, under #1278's conditions. Listing the ledger,
    rather than every session record, keeps the recovery pass's cost bounded by the (normally
    empty) set of pending rows. An unreadable ledger raises `OwnershipError`.
    """
    with _ledger() as con:
        if con is None:
            return []
        rows = con.execute(
            "SELECT * FROM ownership WHERE native_id IS NULL LIMIT ?", (MAX_RECORDS + 1,)
        ).fetchall()
        if len(rows) > MAX_RECORDS:
            raise OwnershipError(
                "unavailable", said(_UNAVAILABLE, "errorsApiSessions.ownership.unavailable")
            )
        return [_intent(row).app_session_key for row in rows]


def owner_of(source: SourceIdentity, native_id: str) -> str | None:
    """The API session that owns this source's native history, or None (#1405).

    Read-only and bound rows only: a pending reservation has no native id yet, so it can never
    answer. Used to resolve an old `/s/<source>/<native-id>` deep link to its owner; it never
    feeds console admission (`check_console` stays the only guard). An unreadable ledger raises
    `OwnershipError`, which the caller answers as "unknown", never as a guess.
    """
    _source(source)
    if not isinstance(native_id, str) or not native_id:
        return None
    with _ledger() as con:
        if con is None:
            return None
        row = con.execute(
            "SELECT * FROM ownership WHERE source_key=? AND native_id=?",
            (source.key, native_id),
        ).fetchone()
        if row is None:
            return None
        # Validated like every other read: a damaged row fails closed instead of naming an owner.
        return _intent(row).app_session_key


def source_snapshot(source: SourceIdentity) -> SourceOwnership:
    _source(source)
    with _ledger() as con:
        if con is None:
            return SourceOwnership()
        # As ONE row (#2877): sqlite3 releases the interpreter lock for every row it steps, and
        # in a busy app each release costs up to a switch interval. 800 rows held the shared lock
        # for seconds, and every launch committing meanwhile failed "database is locked".
        packed = con.execute(
            "SELECT json_group_array(json_array(app_session_key,operation_id,source_key,"
            "source_layout,source_path,source_pattern,owner_token,request_json,native_id,"
            "created_at,bound_at)) FROM (SELECT * FROM ownership WHERE source_key=? LIMIT ?)",
            (source.key, MAX_RECORDS + 1),
        ).fetchone()[0]
    # Validated AFTER the read transaction closed (#2647): the rows are already this
    # transaction's snapshot, and the ledger's own post-read checks have passed. Validating
    # hundreds of rows inside it kept the shared lock for that whole walk; on a busy app every
    # session-list scan doing so can starve a launch's `reserve`, whose commit must wait for all
    # readers (2 s), and the launch then fails "unavailable".
    rows = json.loads(packed)
    if len(rows) > MAX_RECORDS:
        raise OwnershipError(
            "unavailable", said(_UNAVAILABLE, "errorsApiSessions.ownership.unavailable")
        )
    intents = [_intent(dict(zip(_COLUMNS, row, strict=True))) for row in rows]
    return SourceOwnership(
        frozenset(i.native_id for i in intents if i.native_id is not None),
        any(i.native_id is None for i in intents),
    )


def check_console(prov, native_id: str | None = None, *, allow_pending: bool = False) -> None:
    """Guard under launch admission. Only a launch that can write no history may allow pending:
    an existing-master attachment, a sessionless sign-in or probe, and a candidate's `version`
    probe or login-subcommand sign-in (#2620)."""
    source = source_identity(prov)
    if source is None:
        return
    view = source_snapshot(source)
    # A pending creation's native id is not known yet, so only a launch that could ADOPT an
    # unknown history (a new console's placeholder reconciled later, or no id at all) is
    # refused. Resuming a concrete existing history cannot be that creation: binding itself
    # refuses a history with a live console writer or socket. Refusing every resume meant one
    # stuck creation took the whole source's console offline (#1277 review).
    concrete = isinstance(native_id, str) and _pattern(source.id_pattern).match(native_id)
    if view.pending and not allow_pending and not concrete:
        raise OwnershipError(
            "pending",
            said(
                "this source has an unresolved API creation; console launch was refused",
                "errorsApiSessions.ownership.sourceUnresolvedApiCreation",
            ),
        )
    if native_id in view.bound_native_ids:
        raise OwnershipError(
            "owned",
            said(
                "this native history belongs to an API session",
                "errorsApiSessions.ownership.nativeHistoryBelongsApi",
            ),
        )
