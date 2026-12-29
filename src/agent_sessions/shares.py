"""Public share links (#1404): the grant store and the public authorization boundary.

A public link lets someone with no BattleLab account open ONE session — API sessions view-only or
"can send messages", terminal sessions view-only — optionally behind a password and an expiry the
operator sets when creating it. The rules this module holds are pinned in
``docs/invariants/public-shares.md``; the short form:

* **The token is never stored.** A link carries ``secrets.token_urlsafe(32)``; the row keeps
  ``template_secrets.keyed_digest("public-share", token)``. The digest is keyed by the
  template-secrets key file, and each row records that key's id: a replaced key ends every link,
  for a new unlock AND for a visitor already holding a cookie (fail closed). Because only the
  digest is kept, the URL is shown to the operator once, at creation.
* **A cookie never grants access on its own.** Unlocking trades the token (+ password) for a
  share cookie that names the ``share_id``; every public request re-reads the row through
  :meth:`ShareStore.active` (not revoked, not expired) before doing anything.
* **Archive ends a link, or does not happen.** Every archive path runs the provider's archive
  inside :func:`archiving`, which takes the session's lock, revokes its links (raising
  :class:`SharesUnavailable` when it cannot, so the archive aborts) and holds the lock until the
  move is done. The same step ends the session's federation grants (#2054), with the same rule.
  Creating a link takes the same lock and refuses an archived or unknown session, so no link can
  be minted in the window. Unarchiving does not revive a link.
* **Revoke is fenced against a racing send.** :meth:`ShareStore.fence` is a per-share lock that
  :meth:`ShareStore.revoke` takes too; the send routes (P2) re-check the share inside it at the
  mutation seam, so a revoke that wins blocks the effect.
* **Open streams hear about a revoke in-process** through :meth:`ShareStore.on_end`. This assumes
  one Uvicorn process, as the CLI and the systemd unit run it; a multi-worker deployment would
  need cross-process invalidation. The streams' periodic re-check is the fallback.

The store is a 0600 SQLite file (``AGENT_SESSIONS_SHARES_DB``), same discipline as ``missions.db``.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
import uuid
from collections.abc import Callable, Collection, Iterator
from dataclasses import asdict, dataclass
from pathlib import Path

from . import auth, metadata, share_guardrails, template_secrets
from .error_text import said
from .federation import store as federation_store

log = logging.getLogger("agent_sessions.shares")

MODES = ("view", "send")
#: ``room`` (#2527 P5): a link to a whole room, not a session. Its row's ``session_key`` is
#: :func:`room_key` of the room id, so the session lock, the fence, revoke and list work on it
#: unchanged; every session route refuses it (`routes/public_api._api_only` admits ``api`` only).
ROOM = "room"
KINDS = ("api", "terminal", ROOM)
ROOM_KEY_PREFIX = "room:"


def room_key(room_id: str) -> str:
    """The share store's key for a room's links (never an engine session key: no engine is
    named ``room``)."""
    return f"{ROOM_KEY_PREFIX}{room_id}"


DIGEST_LABEL = "public-share"
# A share id is public (it names the row in operator lists and in the share cookie); the token
# is the secret. Both are url-safe base64 from `secrets`.
_SHARE_ID_BYTES = 12
_TOKEN_BYTES = 32
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{20,128}$")
SHARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
MAX_TITLE = 200
MAX_PASSWORD = 256
# The longest a link may be set to live. Expiry itself is optional ("never"); this only bounds a
# picked date so a typo cannot mint a link for the year 9999 that sorts oddly in the list.
MAX_EXPIRY_S = 10 * 365 * 86400
# Revoked and expired rows are kept this long (for the operator's "why did my link stop"),
# then swept.
_SWEEP_GRACE_S = 7 * 86400
_BUSY_TIMEOUT_MS = 5000

_SCHEMA = """
CREATE TABLE IF NOT EXISTS shares (
  share_id        TEXT PRIMARY KEY,
  token_digest    TEXT NOT NULL UNIQUE,
  session_key     TEXT NOT NULL,
  kind            TEXT NOT NULL,
  mode            TEXT NOT NULL,
  title           TEXT NOT NULL DEFAULT '',
  password_hash   TEXT,
  expires_at      REAL,
  created_at      REAL NOT NULL,
  revoked_at      REAL,
  revoked_reason  TEXT,
  open_count      INTEGER NOT NULL DEFAULT 0,
  last_opened_at  REAL,
  -- The template-secrets key id the digest was made under. A row whose key is no longer the
  -- current one is dead: rotating the key ends every link, cookies included.
  key_id          TEXT NOT NULL DEFAULT '',
  -- The owner's guardrails for this link (#2518): agent-only, never in a visitor's answer.
  guardrails      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS shares_by_session ON shares(session_key);
-- Turns a visitor sent through a `send` link (#1404 P2): the operation id the SERVER minted for
-- them, the visitor's self-chosen name, and the client's retry key (so a retried send reuses the
-- same operation instead of sending twice). Kept after the link ends: attribution is history.
CREATE TABLE IF NOT EXISTS share_turns (
  operation_id  TEXT PRIMARY KEY,
  session_key   TEXT NOT NULL,
  share_id      TEXT NOT NULL,
  client_key    TEXT NOT NULL,
  author        TEXT NOT NULL,
  created_at    REAL NOT NULL,
  -- The agent-only note this turn was admitted with (#2518), bound at its first admission so a
  -- retry replays the same request even if the owner edited the guardrails since.
  preamble      TEXT,
  UNIQUE (share_id, client_key)
);
CREATE INDEX IF NOT EXISTS share_turns_by_session ON share_turns(session_key);
-- Reply links (#1956): one finished reply, sealed at share time (`reply_share.py`). The row holds
-- the ciphertext envelope only: the key is in the link's fragment and never here. A revoke drops
-- the envelope at once (secure_delete wipes the page); the row stays for the operator's list.
CREATE TABLE IF NOT EXISTS reply_shares (
  share_id        TEXT PRIMARY KEY,
  session_key     TEXT NOT NULL,
  turn_id         TEXT NOT NULL,
  agent           TEXT NOT NULL DEFAULT '',
  has_password    INTEGER NOT NULL DEFAULT 0,
  expires_at      REAL,
  created_at      REAL NOT NULL,
  revoked_at      REAL,
  revoked_reason  TEXT,
  envelope        TEXT,
  open_count      INTEGER NOT NULL DEFAULT 0,
  last_opened_at  REAL
);
CREATE INDEX IF NOT EXISTS reply_shares_by_session ON reply_shares(session_key);
-- Images a visitor uploaded through a link: the only uploads that visitor may attach.
CREATE TABLE IF NOT EXISTS share_uploads (
  share_id      TEXT NOT NULL,
  stored        TEXT NOT NULL,
  created_at    REAL NOT NULL,
  PRIMARY KEY (share_id, stored)
);
-- A send that names an unsent upload claims it (#2518) BEFORE the turn is submitted, keyed by the
-- request's client key: a claimed upload is never swept. The send's outcome settles the claim
-- (admitted: the upload is marked sent; refused: the claims it made are released). A claim whose
-- outcome was never learned (a timeout, a crash) is reconciled against the session later.
-- Calls a visitor placed through a link (#2518 P3): the budgets are counted from these rows, so a
-- restart never resets a link's day. `ended_at` NULL with `started_at` older than the longest call
-- counts as a call that ran its full length (a crash never refunds minutes).
CREATE TABLE IF NOT EXISTS share_calls (
  call_id       TEXT PRIMARY KEY,
  share_id      TEXT NOT NULL,
  started_at    REAL NOT NULL,
  ended_at      REAL
);
CREATE INDEX IF NOT EXISTS share_calls_by_share ON share_calls(share_id, started_at);
CREATE TABLE IF NOT EXISTS share_upload_claims (
  share_id      TEXT NOT NULL,
  stored        TEXT NOT NULL,
  claim_key     TEXT NOT NULL,
  claimed_at    REAL NOT NULL,
  PRIMARY KEY (share_id, stored, claim_key)
);
-- Who has read how far through a `send` link (#2866): one row per visitor name, and the owner's
-- ('' as reader). It ends with the link.
CREATE TABLE IF NOT EXISTS share_reads (
  share_id  TEXT NOT NULL,
  reader    TEXT NOT NULL,
  name      TEXT NOT NULL DEFAULT '',
  seq       INTEGER NOT NULL,
  at        REAL NOT NULL,
  PRIMARY KEY (share_id, reader)
);
CREATE TRIGGER IF NOT EXISTS share_reads_revoked AFTER UPDATE OF revoked_at ON shares
  WHEN NEW.revoked_at IS NOT NULL
  BEGIN DELETE FROM share_reads WHERE share_id = NEW.share_id; END;
CREATE TRIGGER IF NOT EXISTS share_reads_deleted AFTER DELETE ON shares
  BEGIN DELETE FROM share_reads WHERE share_id = OLD.share_id; END;
"""

#: Columns added after a store may already exist (#2518): ``(table, column, declaration,
#: backfill)``. `CREATE TABLE IF NOT EXISTS` leaves an existing table as it was, so each is added
#: on open; ``backfill`` (or None) runs in the same transaction as the add.
_ADDED_COLUMNS = (
    ("shares", "guardrails", "TEXT NOT NULL DEFAULT ''", None),
    # A public link can take a call (#2518 P3): off unless the owner turned it on, send links only.
    ("shares", "allow_calls", "INTEGER NOT NULL DEFAULT 0", None),
    # A room link (#2527 P5): the first room message its visitors may read (1 = all of them).
    ("shares", "room_read_from", "INTEGER NOT NULL DEFAULT 0", None),
    ("share_turns", "preamble", "TEXT", None),
    # Public uploads (#2518): each stored upload's size (the link's retained-byte budget), when a
    # turn first sent it, and when it was dropped unsent. An upload stored before these existed
    # counts as SENT: it may be in a transcript, and the unsent sweep must never delete it.
    ("share_uploads", "size", "INTEGER NOT NULL DEFAULT 0", None),
    (
        "share_uploads",
        "sent_at",
        "REAL",
        "UPDATE share_uploads SET sent_at = created_at WHERE stored NOT LIKE 'pending:%'",
    ),
    ("share_uploads", "dropped_at", "REAL", None),
    # Deletion in two steps (#2518): `dropping_at` first (no longer attachable, still charged),
    # `dropped_at` only once the file is confirmed gone. A failed or interrupted delete leaves
    # the row dropping, and every later sweep retries it.
    ("share_uploads", "dropping_at", "REAL", None),
    # The name a pending slot's file is linked under, written ONCE before the link (#2561): an
    # install whose booking never happened (a store error, a crash) stays findable. Recovery
    # metadata only: the row stays `pending:` (never attachable) until `fill_upload` books it.
    ("share_uploads", "journal", "TEXT", None),
)


def _add_columns(con: sqlite3.Connection) -> None:
    for table, column, decl, backfill in _ADDED_COLUMNS:
        if column in {r[1] for r in con.execute(f"PRAGMA table_info({table})")}:
            continue
        # The check, the add and its backfill are one write transaction: a concurrent opener
        # waits and then finds the column, and a crash never leaves it added but not backfilled.
        con.execute("BEGIN IMMEDIATE")
        try:
            if column not in {r[1] for r in con.execute(f"PRAGMA table_info({table})")}:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")
                if backfill:
                    con.execute(backfill)
            con.execute("COMMIT")
        except BaseException:
            con.execute("ROLLBACK")
            raise


class ShareError(Exception):
    """A refused create — the message is safe to show the operator."""


class UploadSpaceFull(Exception):
    """A link's uploads would pass its retained-byte budget (#2518). ``remaining`` bytes fit."""

    def __init__(self, remaining: int) -> None:
        super().__init__(f"{remaining} bytes of upload space left")
        self.remaining = remaining


class SharesUnavailable(Exception):
    """The share store could not end a session's links. An archive must not proceed past this."""


@dataclass(frozen=True)
class Share:
    share_id: str
    session_key: str
    kind: str  # "api" | "terminal" | "room"
    mode: str  # "view" | "send"
    title: str
    has_password: bool
    expires_at: float | None
    created_at: float
    revoked_at: float | None
    revoked_reason: str | None
    open_count: int
    last_opened_at: float | None
    key_id: str = ""
    #: The owner's guardrails (#2518). The operator's row carries them; a visitor's never does
    #: (`routes.shares.visitor_view` is an allowlist).
    guardrails: str = ""
    #: The owner let visitors call (#2518 P3): a call spends the owner's voice and AI.
    allow_calls: bool = False
    #: A room link's first readable message (#2527 P5); 0 on every other kind.
    room_read_from: int = 0

    @property
    def room_id(self) -> str | None:
        if self.kind != ROOM or not self.session_key.startswith(ROOM_KEY_PREFIX):
            return None
        return self.session_key[len(ROOM_KEY_PREFIX) :]

    def public(self) -> dict:
        """The operator-facing row. Never carries the token, its digest or the password hash."""
        out = asdict(self)
        out.pop("key_id", None)
        if self.kind == ROOM:
            out["room_id"] = self.room_id
        else:
            out.pop("room_read_from", None)
        return out


def db_path() -> Path:
    return Path(
        os.environ.get(
            "AGENT_SESSIONS_SHARES_DB",
            str(Path.home() / ".config" / "agent-sessions" / "shares.db"),
        )
    )


def _touch_0600(p: Path) -> None:
    """Create the file 0600 before sqlite3 can create it under the process umask (the
    ``missions.db`` rule): a password hash and a token digest are not for other local users."""
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return
    os.close(fd)


def marker_path(db: Path) -> Path:
    """The store's "was ever initialized" marker, written beside the database the first time it
    is opened. It tells "no link was ever made" (no database, no marker) from "the database went
    missing" (marker, no database) — the second must refuse an archive, or a restored database
    would bring back links that were never revoked (Hermes on #1414)."""
    return db.with_name(db.name + ".initialized")


def home_marker_path(db: Path) -> Path:
    """The SECOND initialized-marker, kept outside the store's own directory (Hermes on #1414:
    moving the directory took the co-located marker with it). It lives in the app home
    (``AGENT_SESSIONS_HOME``, where the env file is), one file per store path, named by the
    path's hash — so pointing ``AGENT_SESSIONS_SHARES_DB`` somewhere new starts a fresh store
    instead of tripping an old store's marker."""
    home = Path(os.environ.get("AGENT_SESSIONS_HOME") or "~/.local/share/agent-sessions")
    # `abspath`, not `resolve`: the name must be the same whether or not the database exists.
    tag = hashlib.sha256(os.path.abspath(db).encode()).hexdigest()
    return home.expanduser() / "shares-initialized" / tag[:32]


def _store_was_initialized(db: Path) -> bool:
    return marker_path(db).exists() or home_marker_path(db).exists()


def digest(token: str) -> str:
    return template_secrets.keyed_digest(DIGEST_LABEL, token)


class ShareStore:
    """The share rows plus the in-process pieces that hang off them (fences, end listeners).

    ``clock`` is injectable so tests drive expiry without sleeping. ``path=None`` reads
    ``AGENT_SESSIONS_SHARES_DB`` per connection, so the suite's env pin is enough."""

    def __init__(self, path: Path | None = None, *, clock: Callable[[], float] = time.time):
        self._path = path
        self._clock = clock
        self._fences: dict[str, threading.Lock] = {}
        self._session_locks: dict[str, threading.Lock] = {}
        self._fences_lock = threading.Lock()
        self._listeners: list[Callable[[str], None]] = []
        self._listeners_lock = threading.Lock()
        self._calls_lock = threading.Lock()
        self._schema_ready: set[str] = set()

    # -- connection --------------------------------------------------------------------

    @contextlib.contextmanager
    def _con(self) -> Iterator[sqlite3.Connection]:
        p = self._path or db_path()
        if not p.exists() and _store_was_initialized(p):
            # The store existed and went missing. Recreating it empty would let an archive
            # "revoke" nothing and a restored file bring the links back (#1414 independent
            # review): EVERY open refuses, so routes and archive fail closed alike.
            raise SharesUnavailable(
                said("the public-link store is missing", "errorsSessions.shares.storeMissing")
            )
        # Both markers first: a crash part-way never leaves a database without them.
        _touch_0600(home_marker_path(p))
        _touch_0600(marker_path(p))
        _touch_0600(p)
        con = sqlite3.connect(str(p), timeout=_BUSY_TIMEOUT_MS / 1000.0, isolation_level=None)
        try:
            con.row_factory = sqlite3.Row
            con.execute("PRAGMA journal_mode=WAL")
            con.execute("PRAGMA synchronous=FULL")
            con.execute(f"PRAGMA busy_timeout={_BUSY_TIMEOUT_MS}")
            # A revoked row's password hash must not linger in a freed page (set explicitly:
            # the default is a build option — see missions._connect).
            con.execute("PRAGMA secure_delete=ON")
            if str(p) not in self._schema_ready:
                con.executescript(_SCHEMA)
                _add_columns(con)
                self._schema_ready.add(str(p))
            yield con
        finally:
            con.close()

    @staticmethod
    def _row(r: sqlite3.Row) -> Share:
        return Share(
            share_id=r["share_id"],
            session_key=r["session_key"],
            kind=r["kind"],
            mode=r["mode"],
            title=r["title"] or "",
            has_password=bool(r["password_hash"]),
            expires_at=r["expires_at"],
            created_at=r["created_at"],
            revoked_at=r["revoked_at"],
            revoked_reason=r["revoked_reason"],
            open_count=int(r["open_count"] or 0),
            last_opened_at=r["last_opened_at"],
            key_id=r["key_id"] or "",
            guardrails=r["guardrails"] or "",
            allow_calls=bool(r["allow_calls"]),
            room_read_from=int(r["room_read_from"] or 0),
        )

    # -- create / list -----------------------------------------------------------------

    def create(
        self,
        *,
        session_key: str,
        kind: str,
        mode: str,
        title: str = "",
        password: str | None = None,
        password_hash: str | None = None,
        expires_at: float | None = None,
        guardrails: str = "",
        allow_calls: bool = False,
        room_read_from: int = 0,
    ) -> tuple[Share, str]:
        """Mint a link. Returns ``(share, token)`` — the ONLY time the token exists in the clear.

        ``password_hash`` (from :func:`hash_share_password`) lets a caller do the slow PBKDF2
        before it takes the session lock; ``password`` hashes here. A terminal link is view-only
        whatever was asked. This does NOT check that the session exists or is live — the route
        does that under :meth:`session_lock`, which an archive holds too."""
        if kind not in KINDS:
            raise ShareError(
                said(
                    "this session can't be shared publicly",
                    "errorsShares.shares.sessionSharedPublicly",
                )
            )
        if mode not in MODES:
            raise ShareError(
                said("access must be 'view' or 'send'", "errorsShares.shares.accessViewSend")
            )
        if kind == "terminal" and mode != "view":
            raise ShareError(
                said(
                    "terminal sessions can only be shared view only",
                    "errorsShares.shares.terminalSessionsSharedView",
                )
            )
        if allow_calls and mode != "send":
            raise ShareError(
                said(
                    "only a link that can send can take calls",
                    "errorsShares.shares.linkSendTakeCalls",
                )
            )
        if kind == ROOM:
            # A room's turns carry the ROOM's guardrails (#2605), and a room takes no calls.
            if not session_key.startswith(ROOM_KEY_PREFIX):
                raise ShareError(
                    said("a room link needs a room", "errorsShares.shares.roomLinkNeedsRoom")
                )
            if (guardrails or "").strip() or allow_calls:
                raise ShareError(
                    said(
                        "a room link takes no guardrails or calls of its own",
                        "errorsShares.shares.roomLinkTakesGuardrails",
                    )
                )
            if not isinstance(room_read_from, int) or room_read_from < 1:
                raise ShareError(
                    said(
                        "a room link needs its first readable message",
                        "errorsShares.shares.roomLinkNeedsFirst",
                    )
                )
        elif room_read_from:
            raise ShareError(
                said(
                    "only a room link has a first readable message",
                    "errorsShares.shares.roomLinkFirstReadable",
                )
            )
        now = self._clock()
        if expires_at is not None:
            if expires_at <= now:
                raise ShareError(
                    said("the expiry is in the past", "errorsShares.shares.expiryPast")
                )
            if expires_at > now + MAX_EXPIRY_S:
                raise ShareError(
                    said("the expiry is too far away", "errorsShares.shares.expiryTooFarAway")
                )
        pw_hash = password_hash if password_hash is not None else hash_share_password(password)
        token = secrets.token_urlsafe(_TOKEN_BYTES)
        share_id = secrets.token_urlsafe(_SHARE_ID_BYTES)
        title = (title or "").strip()[:MAX_TITLE]
        try:
            guardrails = share_guardrails.normalize(guardrails)
        except share_guardrails.GuardrailsError as e:
            raise ShareError(str(e)) from None
        token_digest = digest(token)  # creates the key file on first use, so read the id after
        kid = template_secrets.current_kid()
        with self._con() as con:
            con.execute(
                "INSERT INTO shares (share_id, token_digest, session_key, kind, mode, title,"
                " password_hash, expires_at, created_at, key_id, guardrails, allow_calls,"
                " room_read_from) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    share_id,
                    token_digest,
                    session_key,
                    kind,
                    mode,
                    title,
                    pw_hash,
                    expires_at,
                    now,
                    kid,
                    guardrails,
                    int(bool(allow_calls)),
                    int(room_read_from),
                ),
            )
        self.sweep()
        share = self.get(share_id)
        assert share is not None
        return share, token

    def get(self, share_id: str) -> Share | None:
        if not SHARE_ID_RE.match(share_id or ""):
            return None
        with self._con() as con:
            r = con.execute("SELECT * FROM shares WHERE share_id = ?", (share_id,)).fetchone()
        return self._row(r) if r else None

    def _live(self, share: Share | None) -> bool:
        if share is None or share.revoked_at is not None:
            return False
        if share.expires_at is not None and share.expires_at <= self._clock():
            return False
        # Made under a key that is no longer the current one: the operator replaced the
        # template-secrets key, which ends every link — already-unlocked visitors included.
        current = template_secrets.current_kid()
        if current in ("bad", template_secrets.NO_KEY_KID):
            return False  # no usable key now: nothing can be proven live
        return bool(share.key_id) and share.key_id == current

    def active(self, share_id: str) -> Share | None:
        """The share if it may be used RIGHT NOW (not revoked, not expired), else None. Every
        public request goes through this — a valid cookie for a dead share grants nothing."""
        share = self.get(share_id)
        return share if self._live(share) else None

    def list_active(self, session_key: str | None = None) -> list[Share]:
        with self._con() as con:
            if session_key is None:
                rows = con.execute("SELECT * FROM shares ORDER BY created_at DESC").fetchall()
            else:
                rows = con.execute(
                    "SELECT * FROM shares WHERE session_key = ? ORDER BY created_at DESC",
                    (session_key,),
                ).fetchall()
        return [s for s in (self._row(r) for r in rows) if self._live(s)]

    # -- unlock ------------------------------------------------------------------------

    def resolve_token(self, token: str) -> tuple[Share, str | None] | None:
        """``(share, password_hash)`` for a live link's token, else None. Unknown, revoked and
        expired all answer the same None, so the public route cannot tell them apart either."""
        if not TOKEN_RE.match(token or ""):
            return None
        try:
            d = digest(token)
        except template_secrets.SecretKeyUnavailable:
            log.warning("public share: template-secrets key unusable; refusing every link")
            return None
        with self._con() as con:
            r = con.execute("SELECT * FROM shares WHERE token_digest = ?", (d,)).fetchone()
        if r is None:
            return None
        share = self._row(r)
        if not self._live(share):
            return None
        return share, r["password_hash"]

    def note_open(self, share_id: str) -> None:
        with self._con() as con:
            con.execute(
                "UPDATE shares SET open_count = open_count + 1, last_opened_at = ?"
                " WHERE share_id = ?",
                (self._clock(), share_id),
            )

    # -- revoke ------------------------------------------------------------------------

    def session_lock(self, session_key: str) -> threading.Lock:
        """The per-SESSION lock that link creation and :func:`archiving` both take, so a link can
        never be minted between an archive's revoke and its move."""
        with self._fences_lock:
            lock = self._session_locks.get(session_key)
            if lock is None:
                lock = self._session_locks[session_key] = threading.Lock()
            return lock

    def fence(self, share_id: str) -> threading.Lock:
        """The per-share lock that revoke takes. A send path holds it across its re-check AND its
        effect, so a revoke cannot land between the two.

        **Take it only in a worker thread, never on the event loop.** A send holds it in a worker
        thread while its facade coroutine runs on the loop (``routes/public_api._fenced``), so
        anything on the loop that blocked on this lock would deadlock both. :meth:`revoke` takes
        it, so every revoke runs off the loop too (the routes and :func:`archiving` use
        ``asyncio.to_thread``)."""
        with self._fences_lock:
            lock = self._fences.get(share_id)
            if lock is None:
                lock = self._fences[share_id] = threading.Lock()
            return lock

    def revoke(self, share_id: str, *, reason: str = "revoked") -> bool:
        """End one link. True when it was live. Takes the share's fence, so it waits for an
        in-flight send to finish and blocks the next one."""
        with self.fence(share_id):
            with self._con() as con:
                cur = con.execute(
                    "UPDATE shares SET revoked_at = ?, revoked_reason = ?"
                    " WHERE share_id = ? AND revoked_at IS NULL",
                    (self._clock(), reason, share_id),
                )
                ended = cur.rowcount > 0
        if ended:
            self._notify(share_id)
        return ended

    def revoke_all(self, *, reason: str = "revoked") -> int:
        return sum(1 for s in self.list_active() if self.revoke(s.share_id, reason=reason))

    # -- reply links (#1956) -------------------------------------------------------------

    def _reply_row(self, r: sqlite3.Row) -> dict:
        now = self._clock()
        live = r["revoked_at"] is None and (r["expires_at"] is None or r["expires_at"] > now)
        return {
            "share_id": r["share_id"],
            "session_key": r["session_key"],
            "turn_id": r["turn_id"],
            "agent": r["agent"],
            "has_password": bool(r["has_password"]),
            "expires_at": r["expires_at"],
            "created_at": r["created_at"],
            "revoked_at": r["revoked_at"],
            "revoked_reason": r["revoked_reason"],
            "open_count": int(r["open_count"] or 0),
            "last_opened_at": r["last_opened_at"],
            "live": live,
        }

    def reply_create(
        self,
        *,
        share_id: str,
        session_key: str,
        turn_id: str,
        agent: str,
        has_password: bool,
        expires_at: float | None,
        envelope: str,
    ) -> dict:
        with self._con() as con:
            con.execute(
                "INSERT INTO reply_shares (share_id, session_key, turn_id, agent, has_password,"
                " expires_at, created_at, envelope) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    share_id,
                    session_key,
                    turn_id,
                    agent,
                    1 if has_password else 0,
                    expires_at,
                    self._clock(),
                    envelope,
                ),
            )
            row = con.execute(
                "SELECT share_id, session_key, turn_id, agent, has_password, expires_at,"
                " created_at, revoked_at, revoked_reason, open_count, last_opened_at"
                " FROM reply_shares WHERE share_id = ?",
                (share_id,),
            ).fetchone()
        return self._reply_row(row)

    def reply_list(self, session_key: str | None = None) -> list[dict]:
        """Every reply link not yet swept, newest first: live ones and recently ended ones."""
        p = self._path or db_path()
        if not p.exists() and not _store_was_initialized(p):
            return []
        with self._con() as con:
            rows = con.execute(
                "SELECT share_id, session_key, turn_id, agent, has_password, expires_at,"
                " created_at, revoked_at, revoked_reason, open_count, last_opened_at"
                " FROM reply_shares WHERE (? IS NULL OR session_key = ?)"
                " ORDER BY created_at DESC",
                (session_key, session_key),
            ).fetchall()
        return [self._reply_row(r) for r in rows]

    def reply_envelope(self, share_id: str) -> str | None:
        """The sealed envelope of a LIVE reply link (and count the open), else None — one answer
        for unknown, revoked and expired alike."""
        p = self._path or db_path()
        if not p.exists() and not _store_was_initialized(p):
            return None
        now = self._clock()
        with self._con() as con:
            row = con.execute(
                "SELECT envelope FROM reply_shares WHERE share_id = ? AND revoked_at IS NULL"
                " AND (expires_at IS NULL OR expires_at > ?) AND envelope IS NOT NULL",
                (share_id, now),
            ).fetchone()
            if row is None:
                return None
            con.execute(
                "UPDATE reply_shares SET open_count = open_count + 1, last_opened_at = ?"
                " WHERE share_id = ?",
                (now, share_id),
            )
        return row["envelope"]

    def reply_revoke(self, share_id: str, *, reason: str = "revoked") -> bool:
        """End one reply link and drop its ciphertext. True when it was live."""
        with self._con() as con:
            cur = con.execute(
                "UPDATE reply_shares SET revoked_at = ?, revoked_reason = ?, envelope = NULL"
                " WHERE share_id = ? AND revoked_at IS NULL",
                (self._clock(), reason, share_id),
            )
            return cur.rowcount > 0

    def reply_revoke_all(self, *, reason: str = "revoked", session_key: str | None = None) -> int:
        p = self._path or db_path()
        if not p.exists() and not _store_was_initialized(p):
            return 0
        with self._con() as con:
            return con.execute(
                "UPDATE reply_shares SET revoked_at = ?, revoked_reason = ?, envelope = NULL"
                " WHERE revoked_at IS NULL AND (? IS NULL OR session_key = ?)",
                (self._clock(), reason, session_key, session_key),
            ).rowcount

    def revoke_for_session(self, session_key: str, *, reason: str) -> int:
        """End every live link to ``session_key``.

        No database AND no initialized-marker means no link was ever made: answer 0 without
        creating either, so archiving doesn't start depending on a store the operator never used
        (#1414 independent review). A marker without its database means the store went missing:
        raise, so the archive refuses rather than completing with links nobody revoked (Hermes on
        #1414)."""
        p = self._path or db_path()
        if not p.exists() and not _store_was_initialized(p):
            return 0  # (a marker without its database raises in `_con` below)
        with self._con() as con:
            ids = [
                r["share_id"]
                for r in con.execute(
                    "SELECT share_id FROM shares WHERE session_key = ? AND revoked_at IS NULL",
                    (session_key,),
                ).fetchall()
            ]
        ended = sum(1 for sid in ids if self.revoke(sid, reason=reason))
        # A session's reply links end with it too (#1956): archiving a session stops sharing it,
        # the operator's expectation whatever kind of link points at it.
        return ended + self.reply_revoke_all(reason=reason, session_key=session_key)

    # -- visitor turns and uploads (P2) ------------------------------------------------

    def record_turn(
        self,
        *,
        share_id: str,
        session_key: str,
        client_key: str,
        author: str,
        preamble: Callable[[], str] | None = None,
    ) -> tuple[str, bool, str | None]:
        """The operation id for a visitor's send, minted HERE (never chosen by the visitor, so
        one can't claim an operator turn by reusing its id). ``client_key`` is the visitor's retry
        key: the same key on the same link returns the same operation id. Returns
        ``(operation_id, fresh, preamble)``. A retry under a different name keeps the first name.

        ``preamble`` builds the turn's agent-only note (#2518) from the link's guardrails as they
        are NOW; it is called only for a fresh turn, and what it returned is stored with the
        turn, so a retry replays the very same request whatever the owner edited since."""
        with self._con() as con:
            row = con.execute(
                "SELECT operation_id, session_key, preamble FROM share_turns"
                " WHERE share_id = ? AND client_key = ?",
                (share_id, client_key),
            ).fetchone()
            if row is not None:
                if row["session_key"] != session_key:
                    raise ShareError(
                        said(
                            "that retry key belongs to another session",
                            "errorsShares.shares.retryKeyBelongsAnother",
                        )
                    )
                return row["operation_id"], False, row["preamble"]
            op = str(uuid.uuid4())
            note = preamble() if preamble is not None else None
            con.execute(
                "INSERT INTO share_turns (operation_id, session_key, share_id, client_key, author,"
                " created_at, preamble) VALUES (?,?,?,?,?,?,?)",
                (op, session_key, share_id, client_key, author, self._clock(), note),
            )
            return op, True, note

    def set_guardrails(self, share_id: str, guardrails: str) -> Share | None:
        """Replace a link's guardrails (#2518). The next visitor turn is admitted with them;
        turns already admitted keep theirs. ``None`` for a link that is unknown or has ended."""
        try:
            text = share_guardrails.normalize(guardrails)
        except share_guardrails.GuardrailsError as e:
            raise ShareError(str(e)) from None
        with self._con() as con:
            cur = con.execute(
                "UPDATE shares SET guardrails = ? WHERE share_id = ? AND revoked_at IS NULL",
                (text, share_id),
            )
        if cur.rowcount != 1:
            return None
        share = self.get(share_id)
        return share if self._live(share) else None

    def set_allow_calls(self, share_id: str, on: bool) -> Share | None:
        """Turn a link's calls on or off (#2518 P3). Off ends a call in progress (the route asks
        the call registry). Only a `send` link can take calls. ``None`` for a link that is
        unknown or has ended."""
        share = self.get(share_id)
        if not self._live(share):
            return None
        if on and share.mode != "send":
            raise ShareError(
                said(
                    "only a link that can send can take calls",
                    "errorsShares.shares.linkSendTakeCalls",
                )
            )
        with self._con() as con:
            con.execute(
                "UPDATE shares SET allow_calls = ? WHERE share_id = ? AND revoked_at IS NULL",
                (int(bool(on)), share_id),
            )
        share = self.get(share_id)
        return share if self._live(share) else None

    # -- calls (#2518 P3) ----------------------------------------------------------------

    def call_usage(
        self,
        share_id: str,
        *,
        max_call_s: float,
        live: Collection[str] | None = None,
        now: float | None = None,
    ) -> dict:
        """What a link's calls have used: ``{"active": bool, "starts_hour": int, "seconds_day":
        float}`` (the last hour and the last 24 hours, rolling). A call with no end counts as
        ended at its full length when it is older than ``max_call_s`` or, given ``live`` (the
        ids of the calls this process holds), is not one of them — a call a restart cut off
        refunds nothing and blocks nothing. Otherwise it is in progress."""
        now = self._clock() if now is None else now
        with self._con() as con:
            rows = con.execute(
                "SELECT call_id, started_at, ended_at FROM share_calls"
                " WHERE share_id = ? AND started_at > ?",
                (share_id, now - 86400 - max_call_s),
            ).fetchall()
        active, starts, seconds = False, 0, 0.0
        for r in rows:
            start, end = r["started_at"], r["ended_at"]
            if end is None:
                if now - start < max_call_s and (live is None or r["call_id"] in live):
                    active = True
                    end = now
                else:
                    end = start + max_call_s
            end = min(end, start + max_call_s)
            if start > now - 3600:
                starts += 1
            # Only the part of the call inside the last 24 hours counts against the day.
            seconds += max(0.0, end - max(start, now - 86400))
        return {"active": active, "starts_hour": starts, "seconds_day": seconds}

    def start_call(
        self,
        share_id: str,
        call_id: str,
        *,
        max_call_s: float,
        day_budget_s: float,
        starts_per_hour: int,
        live: Collection[str] | None = None,
    ) -> str | None:
        """Record a call starting on a live link that takes calls, if its budgets allow. Returns
        None when it started, else the refusal: ``"off"`` (the link does not take calls, or has
        ended), ``"busy"`` (a call is in progress), ``"starts"`` (too many this hour), ``"spent"``
        (the day's minutes are used). The check and the insert run under one lock, so two taps
        can't both start a call (the store is one process's, like its fences)."""
        with self._calls_lock:
            share = self.get(share_id)
            if not self._live(share) or share.mode != "send" or not share.allow_calls:
                return "off"
            usage = self.call_usage(share_id, max_call_s=max_call_s, live=live)
            if usage["active"]:
                return "busy"
            if usage["starts_hour"] >= starts_per_hour:
                return "starts"
            if usage["seconds_day"] >= day_budget_s:
                return "spent"
            with self._con() as con:
                con.execute(
                    "INSERT INTO share_calls (call_id, share_id, started_at) VALUES (?, ?, ?)",
                    (call_id, share_id, self._clock()),
                )
        return None

    def end_call(self, call_id: str) -> None:
        """Record a call's end (idempotent: the first end stands)."""
        with self._con() as con:
            con.execute(
                "UPDATE share_calls SET ended_at = ? WHERE call_id = ? AND ended_at IS NULL",
                (self._clock(), call_id),
            )

    def exists(self) -> bool:
        """Whether this store's database is there. A sweep asks first, so it never creates one."""
        return (self._path or db_path()).exists()

    def authors(self, session_key: str) -> dict[str, dict]:
        """``{operation_id: {"name", "share_id"}}`` for every visitor turn of a session.

        A store that was never initialized has no visitor turns (``{}``, nothing created). A store
        that was initialized and went missing raises :class:`SharesUnavailable`: "no visitor turns"
        is a claim this can't make then, and the caller must show attribution as UNKNOWN rather
        than label every turn the operator's (Hermes on #1423)."""
        p = self._path or db_path()
        if not p.exists() and not _store_was_initialized(p):
            return {}
        with self._con() as con:
            rows = con.execute(
                "SELECT operation_id, author, share_id FROM share_turns WHERE session_key = ?",
                (session_key,),
            ).fetchall()
        return {r["operation_id"]: {"name": r["author"], "share_id": r["share_id"]} for r in rows}

    # -- who has read how far (#2866) --------------------------------------------------

    #: A link may be opened by anybody who has it: past this many names, further ones read
    #: without being recorded.
    READERS_MAX = 50
    _OWNER = ""
    _READABLE = (
        "SELECT share_id FROM shares WHERE kind = 'api' AND mode = 'send' AND revoked_at IS NULL"
        " AND (expires_at IS NULL OR expires_at > ?)"
    )

    def _mark_read(self, con, share_id: str, reader: str, name: str, seq: int) -> bool:
        now = self._clock()
        return (
            con.execute(
                "INSERT INTO share_reads (share_id, reader, name, seq, at)"  # noqa: S608 — fixed fragments
                f" SELECT share_id, ?, ?, ?, ? FROM ({self._READABLE} AND share_id = ?) WHERE true"
                " ON CONFLICT (share_id, reader) DO UPDATE SET seq = excluded.seq, at = excluded.at"
                " WHERE excluded.seq > share_reads.seq",
                (reader, name, seq, now, now, share_id),
            ).rowcount
            > 0
        )

    def mark_read(self, share_id: str, name: str, seq: int) -> bool:
        """The visitor called ``name`` on this link has seen the session up to ``seq`` (already
        capped). Forward only; an unchanged position writes nothing; a link that ended, or may
        only watch, records nothing (checked in the same statement)."""
        if seq <= 0:
            return False
        reader = hashlib.sha256(name.casefold().encode("utf-8")).hexdigest()[:24]
        with self._con() as con:
            rows = con.execute(
                "SELECT reader, seq FROM share_reads WHERE share_id = ? AND reader != ?",
                (share_id, self._OWNER),
            ).fetchall()
            held = next((r["seq"] for r in rows if r["reader"] == reader), None)
            if (held is not None and held >= seq) or (
                held is None and len(rows) >= self.READERS_MAX
            ):
                return False
            return self._mark_read(con, share_id, reader, name, seq)

    def mark_owner_read(self, session_key: str, seq: int) -> bool:
        """The owner has seen ``session_key`` up to ``seq``, for every live ``send`` link."""
        if seq <= 0 or not self.exists():
            return False
        with self._con() as con:
            behind = [
                r["share_id"]
                for r in con.execute(
                    f"SELECT s.share_id FROM ({self._READABLE} AND session_key = ?) s"  # noqa: S608 — fixed fragments
                    " LEFT JOIN share_reads r ON r.share_id = s.share_id AND r.reader = ?"
                    " WHERE r.seq IS NULL OR r.seq < ?",
                    (self._clock(), session_key, self._OWNER, seq),
                )
            ]
            moved = [self._mark_read(con, sid, self._OWNER, "", seq) for sid in behind]
        return any(moved)

    def owner_read(self, share_id: str) -> tuple[int, float | None]:
        """How far the owner has read, as this link may hear it: ``(0, None)`` for not yet."""
        with self._con() as con:
            row = con.execute(
                "SELECT seq, at FROM share_reads WHERE share_id = ? AND reader = ?",
                (share_id, self._OWNER),
            ).fetchone()
        return (row["seq"], row["at"]) if row else (0, None)

    def link_reads(self, session_key: str) -> list[dict]:
        """``[{share_id, readers: [{reader, name, seq, at}]}]`` for the session's live ``send``
        links. Reading creates nothing."""
        if not self.exists():
            return []
        with self._con() as con:
            out = {
                r["share_id"]: []
                for r in con.execute(
                    f"{self._READABLE} AND session_key = ?", (self._clock(), session_key)
                )
            }
            for sid, readers in out.items():
                readers += [
                    dict(r)
                    for r in con.execute(
                        "SELECT reader, name, seq, at FROM share_reads"
                        " WHERE share_id = ? AND reader != ?",
                        (sid, self._OWNER),
                    )
                ]
        return [{"share_id": sid, "readers": readers} for sid, readers in out.items()]

    def reserve_upload(
        self, share_id: str, cap: int, *, want: int = 0, budget: int | None = None
    ) -> str | None:
        """Take one of the link's ``cap`` upload slots BEFORE any byte is accepted; return the
        slot id, or None when the link has used them all. The count and the claim are one
        ``BEGIN IMMEDIATE`` transaction, so concurrent uploads serialize on the database and can't
        all see the old count (Hermes on #1423). The slot holds a placeholder name that can never
        match a stored upload, until :meth:`fill_upload` or :meth:`release_upload`.

        ``want`` bytes are reserved with the slot (#2518): with ``budget``, the link's retained
        uploads plus every slot still in flight plus ``want`` must fit it, or
        :class:`UploadSpaceFull` says how much is left. Concurrent uploads therefore can't
        overrun the budget together, and a fill only ever shrinks the reservation."""
        slot = f"pending:{uuid.uuid4()}"
        with self._con() as con:
            con.execute("BEGIN IMMEDIATE")
            try:
                # A slot a crashed upload never filled or released would count forever: an
                # upload finishes in seconds, so a pending slot this old is abandoned. Only an
                # UNJOURNALED one goes here (#2561): no file can exist for it. A journaled slot
                # may own a file, so it keeps its charge until the sweep confirms the delete,
                # under its own link's fence (`public_uploads.drop_journaled`).
                con.execute(
                    "DELETE FROM share_uploads WHERE stored LIKE 'pending:%' AND created_at < ?"
                    " AND journal IS NULL AND dropping_at IS NULL",
                    (self._clock() - PENDING_UPLOAD_TTL_S,),
                )
                (n,) = con.execute(
                    "SELECT COUNT(*) FROM share_uploads WHERE share_id = ?", (share_id,)
                ).fetchone()
                if n >= cap:
                    con.execute("ROLLBACK")
                    return None
                if budget is not None:
                    (held,) = con.execute(
                        "SELECT COALESCE(SUM(size), 0) FROM share_uploads"
                        " WHERE share_id = ? AND dropped_at IS NULL",
                        (share_id,),
                    ).fetchone()
                    if held + want > budget:
                        con.execute("ROLLBACK")
                        raise UploadSpaceFull(max(0, budget - held))
                con.execute(
                    "INSERT INTO share_uploads (share_id, stored, created_at, size)"
                    " VALUES (?,?,?,?)",
                    (share_id, slot, self._clock(), max(0, int(want))),
                )
                con.execute("COMMIT")
            except UploadSpaceFull:
                raise
            except BaseException:
                con.execute("ROLLBACK")
                raise
        return slot

    def journal_upload(self, share_id: str, slot: str, name: str) -> bool:
        """Write ``name``, the owned name the slot's file is about to be linked under, onto the
        pending slot ONCE, before the link (#2561). True when the slot is still pending and now
        journals exactly ``name``; False (nothing may be installed) when it is gone, is being
        dropped, or journals another name. Called under the link's fence, in the same fenced step
        as the link and :meth:`fill_upload`."""
        with self._con() as con:
            cur = con.execute(
                "UPDATE share_uploads SET journal = ? WHERE share_id = ? AND stored = ?"
                " AND stored LIKE 'pending:%' AND dropping_at IS NULL"
                " AND (journal IS NULL OR journal = ?)",
                (name, share_id, slot, name),
            )
            return cur.rowcount > 0

    def fill_upload(self, share_id: str, slot: str, stored: str, size: int | None = None) -> bool:
        """Record the stored name (and its real size) in the reserved slot, which books it and
        clears its journal. False when the slot is gone or being dropped — the caller must then
        remove the file it wrote, or it would sit on disk outside the cap."""
        with self._con() as con:
            cur = con.execute(
                "UPDATE share_uploads SET stored = ?, size = COALESCE(?, size), journal = NULL"
                " WHERE share_id = ? AND stored = ? AND dropping_at IS NULL",
                (stored, size, share_id, slot),
            )
            return cur.rowcount > 0

    def count_upload_rows(self, share_id: str) -> int:
        with self._con() as con:
            (n,) = con.execute(
                "SELECT COUNT(*) FROM share_uploads WHERE share_id = ?", (share_id,)
            ).fetchone()
        return int(n)

    def release_upload(self, share_id: str, slot: str) -> str | None:
        """Hand an unused slot back (the write failed or was refused). An unjournaled slot (no
        file can exist) goes at once, and None is returned. A JOURNALED one (#2561) may own a
        file: it is marked dropping instead, keeping its charge and its place, and its journaled
        name is returned for the caller to delete and confirm (`drop_journaled`). Call it under
        the link's fence when the slot may be journaled."""
        with self._con() as con:
            con.execute("BEGIN IMMEDIATE")
            try:
                row = con.execute(
                    "SELECT journal FROM share_uploads WHERE share_id = ? AND stored = ?",
                    (share_id, slot),
                ).fetchone()
                name = row["journal"] if row is not None else None
                if row is not None and name is None:
                    con.execute(
                        "DELETE FROM share_uploads WHERE share_id = ? AND stored = ?",
                        (share_id, slot),
                    )
                elif name is not None:
                    con.execute(
                        "UPDATE share_uploads SET dropping_at = COALESCE(dropping_at, ?)"
                        " WHERE share_id = ? AND stored = ?",
                        (self._clock(), share_id, slot),
                    )
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
        return name

    def journaled_slots(
        self, *, share_id: str | None = None, before: float | None = None
    ) -> list[tuple[str, str]]:
        """``[(share_id, slot)]`` of pending slots with a journaled name (#2561): every one of a
        link (``share_id``: its link ended), or, across links, every one already dropping or
        reserved before ``before`` (an install whose booking never happened)."""
        with self._con() as con:
            if share_id is not None:
                rows = con.execute(
                    "SELECT share_id, stored FROM share_uploads WHERE share_id = ?"
                    " AND stored LIKE 'pending:%' AND journal IS NOT NULL",
                    (share_id,),
                ).fetchall()
            else:
                rows = con.execute(
                    "SELECT share_id, stored FROM share_uploads WHERE stored LIKE 'pending:%'"
                    " AND journal IS NOT NULL AND (dropping_at IS NOT NULL OR created_at < ?)",
                    (before if before is not None else float("-inf"),),
                ).fetchall()
        return [(r["share_id"], r["stored"]) for r in rows]

    def forget_journaled(self, share_id: str, slot: str) -> bool:
        """The journaled slot's file is confirmed gone (#2561): the row goes, freeing its bytes
        and its place. It was never booked, so nobody holds its name and no send can name it."""
        with self._con() as con:
            cur = con.execute(
                "DELETE FROM share_uploads WHERE share_id = ? AND stored = ?"
                " AND stored LIKE 'pending:%' AND journal IS NOT NULL AND dropping_at IS NOT NULL",
                (share_id, slot),
            )
            return cur.rowcount > 0

    def note_upload(self, share_id: str, stored: str) -> None:
        with self._con() as con:
            con.execute(
                "INSERT OR IGNORE INTO share_uploads (share_id, stored, created_at) VALUES (?,?,?)",
                (share_id, stored, self._clock()),
            )

    def owns_upload(self, share_id: str, stored: str) -> bool:
        with self._con() as con:
            row = con.execute(
                "SELECT 1 FROM share_uploads WHERE share_id = ? AND stored = ?",
                (share_id, stored),
            ).fetchone()
        return row is not None

    def upload_state(self, share_id: str, stored: str) -> str | None:
        """``"held"`` for an upload this link stored and still has, ``"expired"`` for one it
        stored and that was dropped unsent (#2518), None for anything else."""
        if stored.startswith("pending:"):
            return None
        with self._con() as con:
            row = con.execute(
                "SELECT dropped_at, dropping_at FROM share_uploads"
                " WHERE share_id = ? AND stored = ?",
                (share_id, stored),
            ).fetchone()
        if row is None:
            return None
        held = row["dropped_at"] is None and row["dropping_at"] is None
        return "held" if held else "expired"

    def held_uploads(self, share_id: str) -> list[str]:
        """The stored names this link can still attach (#2518): stored, not dropped or dropping."""
        with self._con() as con:
            rows = con.execute(
                "SELECT stored FROM share_uploads WHERE share_id = ? AND dropped_at IS NULL"
                " AND dropping_at IS NULL AND stored NOT LIKE 'pending:%' ORDER BY created_at",
                (share_id,),
            ).fetchall()
        return [r["stored"] for r in rows]

    def retained_upload_bytes(self, share_id: str) -> int:
        with self._con() as con:
            (n,) = con.execute(
                "SELECT COALESCE(SUM(size), 0) FROM share_uploads"
                " WHERE share_id = ? AND dropped_at IS NULL",
                (share_id,),
            ).fetchone()
        return int(n)

    def claim_uploads(self, share_id: str, names: list[str], claim_key: str) -> tuple[list, list]:
        """Claim ``names`` for the send keyed ``claim_key`` (#2518), before its turn is submitted,
        so the unsent sweep keeps them while the outcome is open. All or nothing: returns
        ``(missing, claimed)``: the names this link no longer holds (and then claims none), and
        the claims THIS call made, which are the only ones a refusal of this attempt releases (a
        claim the same key already held, from an attempt whose outcome is unknown, stays).
        Called under the share's fence, as :meth:`begin_drop` is, so a sweep lands before a send
        (which is then refused) or after its claim (and keeps the upload)."""
        if not names:
            return [], []
        with self._con() as con:
            con.execute("BEGIN IMMEDIATE")
            try:
                rows = {
                    r["stored"]: r["sent_at"]
                    for r in con.execute(
                        "SELECT stored, sent_at FROM share_uploads WHERE share_id = ?"
                        " AND dropped_at IS NULL AND dropping_at IS NULL"
                        " AND stored NOT LIKE 'pending:%'",
                        (share_id,),
                    )
                }
                missing = [n for n in names if n not in rows]
                claimed: list[str] = []
                if not missing:
                    now = self._clock()
                    for n in dict.fromkeys(names):
                        if rows[n] is not None:
                            continue  # sent by an earlier turn: kept for good, nothing to claim
                        cur = con.execute(
                            "INSERT OR IGNORE INTO share_upload_claims"
                            " (share_id, stored, claim_key, claimed_at) VALUES (?, ?, ?, ?)",
                            (share_id, n, claim_key, now),
                        )
                        if cur.rowcount:
                            claimed.append(n)
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
        return missing, claimed

    def settle_sent(self, share_id: str, claim_key: str, names: list[str] | None = None) -> None:
        """The send keyed ``claim_key`` was admitted: mark ``names`` (else every upload it
        claimed) sent, kept for good, and drop its claims. Idempotent."""
        with self._con() as con:
            con.execute("BEGIN IMMEDIATE")
            try:
                if names is None:
                    names = [
                        r["stored"]
                        for r in con.execute(
                            "SELECT stored FROM share_upload_claims"
                            " WHERE share_id = ? AND claim_key = ?",
                            (share_id, claim_key),
                        )
                    ]
                con.executemany(
                    "UPDATE share_uploads SET sent_at = ? WHERE share_id = ? AND stored = ?"
                    " AND sent_at IS NULL",
                    [(self._clock(), share_id, n) for n in names],
                )
                con.execute(
                    "DELETE FROM share_upload_claims WHERE share_id = ? AND claim_key = ?",
                    (share_id, claim_key),
                )
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise

    def release_claims(self, share_id: str, claim_key: str, names: list[str] | None = None) -> None:
        """The send keyed ``claim_key`` was refused before admission (or, reconciled, never
        reached the session): release ``names`` (else every claim of that key). The uploads
        stay held, unsent, and fall to the unsent sweep or the link's end like any other. Never
        touches ``sent_at``: an upload an earlier turn sent stays kept."""
        with self._con() as con:
            if names is None:
                con.execute(
                    "DELETE FROM share_upload_claims WHERE share_id = ? AND claim_key = ?",
                    (share_id, claim_key),
                )
            else:
                con.executemany(
                    "DELETE FROM share_upload_claims"
                    " WHERE share_id = ? AND claim_key = ? AND stored = ?",
                    [(share_id, claim_key, n) for n in names],
                )

    def stale_claims(self, before: float) -> list[tuple[str, str]]:
        """``[(share_id, claim_key)]`` of claims made before ``before`` and still open: sends
        whose outcome was never learned (a timeout, a crash), for reconciliation."""
        with self._con() as con:
            rows = con.execute(
                "SELECT DISTINCT share_id, claim_key FROM share_upload_claims"
                " WHERE claimed_at < ?",
                (before,),
            ).fetchall()
        return [(r["share_id"], r["claim_key"]) for r in rows]

    def turn_operation(self, share_id: str, client_key: str) -> tuple[str, str] | None:
        """``(operation_id, session_key)`` recorded for this link's ``client_key``, else None
        (the send never got as far as recording its turn)."""
        with self._con() as con:
            row = con.execute(
                "SELECT operation_id, session_key FROM share_turns"
                " WHERE share_id = ? AND client_key = ?",
                (share_id, client_key),
            ).fetchone()
        return None if row is None else (row["operation_id"], row["session_key"])

    def unsent_uploads(self, *, share_id: str | None = None, before: float | None = None):
        """``[(share_id, stored)]`` of completed uploads no turn has sent or claimed and whose
        deletion is not confirmed: of one link (``share_id``), or every link's that is past
        ``before``, whose link has ended (revoked, expired, or swept away), or whose deletion
        began and did not finish (retried on every pass)."""
        with self._con() as con:
            if share_id is not None:
                rows = con.execute(
                    "SELECT u.share_id, u.stored FROM share_uploads u WHERE u.share_id = ?"
                    " AND u.stored NOT LIKE 'pending:%' AND u.sent_at IS NULL"
                    " AND u.dropped_at IS NULL AND NOT EXISTS (SELECT 1 FROM share_upload_claims c"
                    " WHERE c.share_id = u.share_id AND c.stored = u.stored)",
                    (share_id,),
                ).fetchall()
            else:
                rows = con.execute(
                    "SELECT u.share_id, u.stored FROM share_uploads u"
                    " LEFT JOIN shares s ON s.share_id = u.share_id"
                    " WHERE u.stored NOT LIKE 'pending:%' AND u.sent_at IS NULL"
                    " AND u.dropped_at IS NULL AND NOT EXISTS (SELECT 1 FROM share_upload_claims c"
                    " WHERE c.share_id = u.share_id AND c.stored = u.stored)"
                    " AND (u.dropping_at IS NOT NULL"
                    " OR u.created_at < ? OR s.share_id IS NULL OR s.revoked_at IS NOT NULL"
                    " OR (s.expires_at IS NOT NULL AND s.expires_at <= ?))",
                    (before if before is not None else float("-inf"), self._clock()),
                ).fetchall()
        return [(r["share_id"], r["stored"]) for r in rows]

    def begin_drop(self, share_id: str, stored: str) -> bool:
        """Start dropping an unsent, unclaimed upload (#2518); True when it is (now, or still
        from an earlier attempt) dropping, and the caller then deletes the file and calls
        :meth:`finish_drop`. From here a send that names it is refused as expired, but its bytes
        stay charged to the link until the file is confirmed gone."""
        with self._con() as con:
            con.execute(
                "UPDATE share_uploads SET dropping_at = ? WHERE share_id = ? AND stored = ?"
                " AND sent_at IS NULL AND dropped_at IS NULL AND dropping_at IS NULL"
                " AND NOT EXISTS (SELECT 1 FROM share_upload_claims c"
                " WHERE c.share_id = share_uploads.share_id AND c.stored = share_uploads.stored)",
                (self._clock(), share_id, stored),
            )
            row = con.execute(
                "SELECT 1 FROM share_uploads WHERE share_id = ? AND stored = ?"
                " AND dropping_at IS NOT NULL AND dropped_at IS NULL",
                (share_id, stored),
            ).fetchone()
        return row is not None

    def finish_drop(self, share_id: str, stored: str) -> bool:
        """The dropping upload's file is confirmed gone: mark it dropped, freeing its bytes. The
        row stays: it still counts against the link's upload count, and lets a send that names
        it be refused as expired."""
        with self._con() as con:
            cur = con.execute(
                "UPDATE share_uploads SET dropped_at = ? WHERE share_id = ? AND stored = ?"
                " AND dropping_at IS NOT NULL AND dropped_at IS NULL",
                (self._clock(), share_id, stored),
            )
            return cur.rowcount > 0

    # -- end listeners (open streams) --------------------------------------------------

    def on_end(self, fn: Callable[[str], None]) -> Callable[[], None]:
        """Register ``fn(share_id)`` to run when a link is revoked. Returns the unsubscribe.
        In-process only (see the module docstring)."""
        with self._listeners_lock:
            self._listeners.append(fn)

        def _off() -> None:
            with self._listeners_lock, contextlib.suppress(ValueError):
                self._listeners.remove(fn)

        return _off

    def _notify(self, share_id: str) -> None:
        with self._listeners_lock:
            listeners = list(self._listeners)
        for fn in listeners:
            try:
                fn(share_id)
            except Exception:  # a listener's failure must not undo or block the revoke
                log.exception("public share: end listener failed")

    # -- sweep -------------------------------------------------------------------------

    def sweep(self) -> int:
        """Delete rows that have been revoked or expired for longer than the grace period."""
        cutoff = self._clock() - _SWEEP_GRACE_S
        with self._con() as con:
            cur = con.execute(
                "DELETE FROM shares WHERE (revoked_at IS NOT NULL AND revoked_at < ?)"
                " OR (expires_at IS NOT NULL AND expires_at < ?)",
                (cutoff, cutoff),
            )
            # Reply links (#1956): an expired one's ciphertext goes at once; its row after the
            # same grace period as a session link's.
            con.execute(
                "UPDATE reply_shares SET envelope = NULL WHERE envelope IS NOT NULL"
                " AND expires_at IS NOT NULL AND expires_at <= ?",
                (self._clock(),),
            )
            cur2 = con.execute(
                "DELETE FROM reply_shares WHERE (revoked_at IS NOT NULL AND revoked_at < ?)"
                " OR (expires_at IS NOT NULL AND expires_at < ?)",
                (cutoff, cutoff),
            )
            # Who read an expired link (#2866) goes at its expiry, not after the grace period.
            con.execute(
                "DELETE FROM share_reads WHERE share_id IN (SELECT share_id FROM shares"
                " WHERE expires_at IS NOT NULL AND expires_at <= ?)",
                (self._clock(),),
            )
            # A link's call records (#2518 P3) are kept only as long as its budgets look back.
            con.execute(
                "DELETE FROM share_calls WHERE started_at < ?", (self._clock() - 2 * 86400,)
            )
            return cur.rowcount + cur2.rowcount


# The process's store. Routes and the archive hooks share it, so a revoke reaches the fences and
# listeners the public routes registered.
_STORE: ShareStore | None = None
_STORE_LOCK = threading.Lock()


def store() -> ShareStore:
    global _STORE
    with _STORE_LOCK:
        if _STORE is None:
            _STORE = ShareStore()
        return _STORE


def reset_for_tests() -> None:
    global _STORE
    with _STORE_LOCK:
        _STORE = None


def hash_share_password(password: str | None) -> str | None:
    """Validate and hash a link password (``None``/empty = no password). Slow (PBKDF2), so the
    create route runs it before taking the session lock."""
    if password is None or password == "":
        return None
    if len(password) > MAX_PASSWORD:
        raise ShareError(said("the password is too long", "errorsShares.shares.passwordTooLong"))
    return auth.hash_password(password)


def session_state(prov, native: str) -> str:
    """``live`` / ``archived`` / ``unknown`` / ``unreadable`` for a session a link or a federation
    grant would name.

    Stricter than the archive path's own precedence, because this is an authorization boundary
    (Hermes on #1414): the PROVIDER'S fresh scan must affirmatively list the session — a sidecar
    row alone proves nothing (the history may be gone) — and it is ``archived`` if EITHER the
    provider or the sidecar says so. A stale ``archived: false`` override cannot make a
    provider-archived session shareable (e.g. a move that landed while its stamp failed). An
    unreadable sidecar, or a scan that raises, decides nothing and refuses."""
    try:
        rows = [s for s in prov.scan() if getattr(s, "uuid", None) == native]
    except Exception:  # noqa: BLE001 — an unreadable engine store must not grant anything
        return "unreadable"
    if not rows:
        return "unknown"
    if any(getattr(s, "archived", False) for s in rows):
        return "archived"
    key = f"{prov.engine_id}:{native}"
    for k in dict.fromkeys((key, metadata.resolve_key(key))):
        state = metadata.archive_override_under_lock(k)
        if state == "unreadable":
            return "unreadable"
        if state == "archived":
            return "archived"
    return "live"


def _end_federation_grants(session_key: str) -> int:
    """End the federation grants of a session being archived (#2054). The process's own store
    (the environment's federation directory): no store means nothing was ever granted and nothing
    is created; a store that cannot be read or written raises, and the archive is refused.

    Each grant ends under its fence (#2057, ``federation/fence.py``): while a peer's delivery to
    this session is in flight the archive waits, and past the wait the store raises ``Busy``,
    nothing is ended and the archive is refused. The grants' pending suggestions are withdrawn
    in the same transaction; their bell rows are retracted here (best effort)."""
    st = federation_store.Store()
    ended = st.end_grants_for_session(session_key)
    if ended:
        from .federation import notices  # at call time: it imports modules that import this one

        notices.retract(st)
    return len(ended)


# How long an archive (or a create) waits for the session's lock before giving up. Holders keep
# it for a provider scan or a move, so anything longer is a wedge, not a queue.
SESSION_LOCK_TIMEOUT_S = 60


@contextlib.asynccontextmanager
async def archiving(session_key: str):
    """Wrap a provider's archive of ``session_key``: take the session's lock (off the event loop),
    end every link to it and every federation grant of it (#2054), yield for the move, release.

    Fail closed: when the links or the grants cannot be ended — or the lock cannot be had within
    ``SESSION_LOCK_TIMEOUT_S`` — this raises :class:`SharesUnavailable` and the body never runs,
    so the session is NOT archived while a link or a grant to it stays live. Holding the lock
    across the move is what stops a concurrent create from minting a link in between; the body
    must not ``await`` (it runs on the loop with a thread lock held).

    Cancellation-safe: if this coroutine is cancelled while the worker thread is still waiting,
    the thread's eventual acquisition is released by a done-callback, so a cancelled archive can
    never strand the lock (#1414 independent review)."""
    st = store()
    lock = await _take_session_lock(
        st,
        session_key,
        said("this session is busy — try again", "errorsSessions.shares.sessionBusy"),
    )
    try:
        await _end_links(st, session_key, "session")
        try:
            # The same step, the same rule: a peer's grant ends with the session, or the session
            # is not archived. Granting takes this session lock too (`federation/grants.py`).
            ended = await asyncio.to_thread(_end_federation_grants, session_key)
        except Exception as e:
            log.error("federation: could not end grants for a session being archived")
            raise SharesUnavailable(
                said(
                    "could not end this session's shares with peers",
                    "errorsSessions.shares.peerGrantsNotEnded",
                )
            ) from e
        if ended:
            log.info("federation: ended %d grant(s) for an archived session", ended)
        yield
    finally:
        lock.release()


async def _take_session_lock(st: ShareStore, key: str, busy: str) -> threading.Lock:
    """Acquire ``key``'s session lock off the loop, cancellation-safe (a cancelled wait's late
    acquisition is released by a done-callback). Raises :class:`SharesUnavailable` on timeout."""
    lock = st.session_lock(key)
    loop = asyncio.get_running_loop()
    fut = loop.run_in_executor(None, lock.acquire, True, SESSION_LOCK_TIMEOUT_S)
    try:
        got = await asyncio.shield(fut)
    except asyncio.CancelledError:
        fut.add_done_callback(lambda f: f.cancelled() or not f.result() or lock.release())
        raise
    if not got:
        raise SharesUnavailable(busy)
    return lock


async def _end_links(st: ShareStore, key: str, what: str) -> None:
    """End every link to ``key``, or raise :class:`SharesUnavailable` (fail closed)."""
    try:
        # Off the loop: `revoke` takes each link's fence, which a send holds in a worker
        # thread WHILE its facade call runs on the loop — taking it here, on the loop, would
        # deadlock the two (#1404 P2).
        n = await asyncio.to_thread(st.revoke_for_session, key, reason="archived")
    except Exception as e:
        log.error("public share: could not end links for a %s being archived", what)
        raise SharesUnavailable(
            said(
                f"could not end this {what}'s public links",
                "errorsSessions.shares.linksNotEnded",
                what=str(what),
            )
        ) from e
    if n:
        log.info("public share: ended %d link(s) for an archived %s", n, what)


@contextlib.asynccontextmanager
async def room_archiving(room_id: str):
    """Wrap archiving room ``room_id`` (#2527 P5), the same rule as :func:`archiving`: take the
    room's lock, end every link to the room, yield for the archive, release. Fail closed: when
    the links cannot be ended this raises :class:`SharesUnavailable` and the room is NOT
    archived. Link creation takes the same lock and reads the room inside it, so no link lands
    between the revoke and the archive. The body must not ``await``."""
    st = store()
    key = room_key(room_id)
    lock = await _take_session_lock(
        st, key, said("this room is busy — try again", "errorsSessions.shares.roomBusy")
    )
    try:
        await _end_links(st, key, "room")
        yield
    finally:
        lock.release()


# A reserved-but-unfilled upload slot older than this is abandoned (a crash between reserve and
# fill/release) and stops counting against the link's cap. It must stay far above the longest an
# upload request may run (`routes/public_api.UPLOAD_READ_TIMEOUT_S`): expiring a LIVE request's
# slot would let its file land outside the cap (Hermes on #1423). A test pins the margin.
PENDING_UPLOAD_TTL_S = 600

# ---- visitor names --------------------------------------------------------------------------

# A visitor on a `send` link types a name before they can send (#1404): their turns are
# attributed to it. It is SELF-CHOSEN — a label, not an identity — and it is rendered as text, so
# the rules only keep it short, printable and on one line.
MAX_VISITOR_NAME = 40


def clean_visitor_name(raw: object) -> str | None:
    """The name to store, or None when ``raw`` is not acceptable: not a string, empty after
    trimming, longer than ``MAX_VISITOR_NAME`` characters, or carrying a control, format or other
    non-printing character (a bidi override or zero-width joiner could disguise it as someone
    else's). Inner whitespace collapses to single spaces."""
    if not isinstance(raw, str):
        return None
    name = " ".join(unicodedata.normalize("NFC", raw).split())
    if not name or len(name) > MAX_VISITOR_NAME:
        return None
    if any(unicodedata.category(ch)[0] in ("C", "Z") and ch != " " for ch in name):
        return None
    return name


# ---- unlock throttle ----------------------------------------------------------------------

# Wrong-password budget: per (share, client IP) — 5 failures, then a 15-minute pause for that
# client; per share overall — 20 failures, then the share pauses for everyone for 15 minutes. The
# overall cap is what stops a botnet from spreading guesses across addresses.
PER_CLIENT_FAILS = 5
PER_SHARE_FAILS = 20
PAUSE_S = 15 * 60


class UnlockThrottle:
    """Attempts are RESERVED before the password is checked, so concurrent guesses cannot all pass
    the budget check while the slow PBKDF2 runs. A correct password hands its reservation back."""

    def __init__(self, *, clock: Callable[[], float] = time.time) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._client: dict[tuple[str, str], list[float]] = {}
        self._share: dict[str, list[float]] = {}

    def _window(self, ts: list[float], now: float) -> list[float]:
        return [t for t in ts if now - t < PAUSE_S]

    def _prune(self, now: float) -> None:
        for d in (self._client, self._share):
            for k in [k for k, ts in d.items() if not self._window(ts, now)]:
                d.pop(k, None)

    def _paused(self, share_id: str, ip: str, now: float) -> bool:
        c = self._window(self._client.get((share_id, ip), []), now)
        s = self._window(self._share.get(share_id, []), now)
        return len(c) >= PER_CLIENT_FAILS or len(s) >= PER_SHARE_FAILS

    def paused(self, share_id: str, ip: str) -> bool:
        now = self._clock()
        with self._lock:
            self._prune(now)
            return self._paused(share_id, ip, now)

    def reserve(self, share_id: str, ip: str) -> float | None:
        """Take one attempt from both budgets, atomically with the check. Returns the reservation
        (hand it to :meth:`release` or :meth:`succeed`), or None when paused."""
        now = self._clock()
        with self._lock:
            self._prune(now)
            if self._paused(share_id, ip, now):
                return None
            self._client[(share_id, ip)] = self._window(
                self._client.get((share_id, ip), []), now
            ) + [now]
            self._share[share_id] = self._window(self._share.get(share_id, []), now) + [now]
            return now

    def _drop(self, share_id: str, ip: str, stamp: float) -> None:
        for key, d in (((share_id, ip), self._client), (share_id, self._share)):
            ts = d.get(key)
            if ts and stamp in ts:
                ts.remove(stamp)

    def release(self, share_id: str, ip: str, stamp: float) -> None:
        """Give a reservation back without counting it (no password was offered)."""
        with self._lock:
            self._drop(share_id, ip, stamp)

    def succeed(self, share_id: str, ip: str, stamp: float) -> None:
        """A correct password: its reservation is returned and the client's count clears."""
        with self._lock:
            self._drop(share_id, ip, stamp)
            self._client.pop((share_id, ip), None)

    def tries_left(self, share_id: str, ip: str) -> int:
        now = self._clock()
        with self._lock:
            c = self._window(self._client.get((share_id, ip), []), now)
            return max(0, PER_CLIENT_FAILS - len(c))


# ---- log redaction ------------------------------------------------------------------------

# `/p/<token>` in any logged text becomes `/p/<redacted>`. The token is the whole credential for
# a password-less link, and access logs, error reports and proxy logs outlive any revoke.
# The same rule masks an artifact's view token, `/artifacts/v/<token>` (#1932), and the operator's
# viewer page under the same token, `/artifacts/o/<token>` (#2270): a signed bearer element in the
# path (a public artifact's `/artifacts/p/<id>` is covered by the `/p/` pattern).
_P_PATH = re.compile(r"/p/[A-Za-z0-9_-]+")
REDACTED_PATH = "/p/<redacted>"
_V_PATH = re.compile(r"/artifacts/([vo])/[A-Za-z0-9_.-]+")
REDACTED_VIEW_PATH = r"/artifacts/\1/<redacted>"
# A password-protected public artifact's unlock token, `/artifacts/p/<id>/~u/<token>/…`: the `/p/`
# rule masks the id, this one the token after it.
_U_PATH = re.compile(r"/~u/[A-Za-z0-9_.-]+")
REDACTED_UNLOCK_PATH = "/~u/<redacted>"


def redact(text: str) -> str:
    text = _P_PATH.sub(REDACTED_PATH, text)
    return _U_PATH.sub(REDACTED_UNLOCK_PATH, _V_PATH.sub(REDACTED_VIEW_PATH, text))


_P_UNREDACTED = re.compile(
    r"/p/(?!<redacted>)[A-Za-z0-9_-]+|/artifacts/[vo]/(?!<redacted>)[\w.-]+|/~u/(?!<redacted>)[\w.-]+"
)
_MARKERS = ("/p/", "/artifacts/v/", "/artifacts/o/", "/~u/")


class RedactShareTokens(logging.Filter):
    """Masks share tokens in a record WITHOUT changing its shape. uvicorn's ``AccessFormatter``
    unpacks ``record.args`` into five values, so the access line keeps its tuple and only the
    path entry is masked (#1414 independent review: nulling ``args`` turned every viewer hit
    into a logging traceback). Only when the path is split across the format string and its
    arguments (``"/p/%s" % token``) — which uvicorn's access line never does — is the message
    formatted first and stored whole."""

    @staticmethod
    def _mask(v):
        return redact(v) if isinstance(v, str) and any(m in v for m in _MARKERS) else v

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str) and any(m in record.msg for m in _MARKERS):
            record.msg = redact(record.msg)
        if isinstance(record.args, tuple):
            record.args = tuple(self._mask(a) for a in record.args)
        elif isinstance(record.args, dict):
            record.args = {k: self._mask(v) for k, v in record.args.items()}
        try:
            text = record.getMessage()
        except Exception:  # a malformed record is not ours to break; leave it to the handler
            return True
        if _P_UNREDACTED.search(text):
            record.msg = redact(text)
            record.args = ()
        return True


_FILTER = RedactShareTokens()
# The loggers that write a request path: uvicorn's access line and uvicorn's error logger (which
# reports invalid requests and protocol errors). The app's own code never logs a request path.
_REDACTED_LOGGERS = ("uvicorn.access", "uvicorn.error", "uvicorn")


def install_log_redaction() -> None:
    """Attach the filter — idempotent. A LOGGER filter survives uvicorn's ``dictConfig`` (which
    replaces handlers, not logger filters), so this can run in ``create_app`` before uvicorn
    configures logging. A logger filter sees only records logged on that logger, so each name
    gets its own; the root logger's handlers get it too, for anything that propagates there."""
    for name in _REDACTED_LOGGERS:
        lg = logging.getLogger(name)
        if _FILTER not in lg.filters:
            lg.addFilter(_FILTER)
    for h in logging.getLogger().handlers:
        if _FILTER not in h.filters:
            h.addFilter(_FILTER)
