"""`federation.db` — the peers this instance has paired with (#1246 §2).

* **Location** ``<federation dir>/federation.db`` (see :func:`identity.state_dir`), created
  ``0600`` before SQLite can create it under the umask.
* **Public keys only.** The instance's own private key lives in its own file; an invite secret
  never reaches this store.
* **A revoked peer keeps its row.** The key must keep being refused, and the row is the audit
  trail. Pairing with the same key again is a new operator action that moves it back to
  ``trusted`` with a new ``revision``.
* **One store for everything a revoke must end.** Grants (schema 2, #2054) live here, so a
  revoke ends them in the same transaction; later phases add notes the same way.
* **Grants** (``grants``, ``grant_events``): what this instance shares with a peer. A grant is
  ``live`` until it is revoked or expires; ``end_reason`` says why (``revoked``, ``expired``,
  ``peer_revoked``, ``archived``, and ``peer_left`` when the peer itself gave the grant up,
  #2201). ``grant_events`` is append-only (triggers refuse an update or a
  delete) and ``meta.generation`` moves with every grant change, in the same transaction.
* **The mirror** (``remote_shares``): what a peer says it shares with this instance. A cache for
  listing, replaced per peer in one transaction; never a session row, never read by local code
  outside ``federation/``.
* **The kind of a grant** (schema 3, #2056): ``grants.kind`` and ``remote_shares.kind`` (``api``
  or ``terminal``), stored when granted; every row an earlier build wrote is ``api``.
* **Input from a peer** (schema 4, #2057): ``suggestions`` (a message a peer proposes, waiting
  for the operator) and ``peer_turns`` (the operation id and the author of every turn a peer
  caused). A suggestion's text is read by ``federation/`` and its routes and by nothing else. A
  grant that ends withdraws its pending suggestions in the same transaction.
* **Working together** (schema 5, #2059): ``access_requests`` (a peer asks for a higher level;
  only a record, it never changes a grant), ``peer_decisions`` (the identity of a decision a peer
  gave, written BEFORE the runtime is called), ``decision_authors`` (who settled a request) and
  ``notes`` with ``note_changes`` (plain-text notes between the two operators, with a per-grant
  monotonic change number). A note's text is read by ``federation/`` and its routes and by
  nothing else: it never reaches an agent or a model (``docs/invariants/federation-notes.md``).
  A grant that ends ends its pending access request in the same transaction, and no note read
  or write that a peer can cause succeeds for a grant that is not live.
* **Delivered secrets** (schema 6, #2500): ``variable_grants`` with ``variable_grant_events`` (the
  owner's: ONE global secret variable shared with one peer at level ``use``, its value revision,
  its persisted ``renewal_seq`` and the latest time the peer's copy can still exist), and on the
  receiving side ``variable_mirrors`` (one row per delivered secret, under the namespaced id
  ``peer-<peer8>-<uid>``, with its committed revision and its lease on THIS clock),
  ``variable_tombstones`` (terminal: a revoked grant is never applied again) and
  ``variable_bindings`` (the receiving operator's explicit project binding and ``agent_access``).
  The values themselves are never in this file: they are sealed files beside it
  (``secret_delivery.py``). A peer revoke ends its variable grants and deletes its mirrors and
  bindings in the same transaction.
* **Library sharing** (schema 7, #2128): ``library_grants`` (the owner's: one Library item, its
  dependency closure travelling with it, shared with one peer at ``use``; ended by a revoke of
  the grant or of its peer in the same transaction), and on the receiving side
  ``library_mirrors`` (one row per grant a peer shares with this instance, kept as ``detached``
  once the share ended: the local copies stay), ``library_mirror_items`` (THE mirror map: an
  owner item -> the local id of its mirror, reused by every grant of that peer that needs it),
  ``library_mirror_uses`` (which grant needs which mirrored item), ``library_staged`` (one
  verified update per grant waiting for review or for its apply) and ``library_applies`` /
  ``library_journal`` (the durable apply journal: each mirror's previous bytes before it is
  overwritten; an apply without its commit is rolled back before federation serves).
* **Every write that ends or changes a grant holds that grant's fence** (``fence.py``) around its
  transaction, taken before ``BEGIN``; one that cannot get it commits nothing and raises
  :class:`Busy`. The methods here take the fences themselves, so no caller can commit around a
  delivery in flight.
* **Repository grants** (schema 11, #2347 P2): ``repo_grants`` and its append-only
  ``repo_grant_events`` (what this instance gives a peer of one of its shared artifact
  repositories: ``read`` now, ``contribute`` with P3), and the receiving side's mirror of what a
  peer gives this instance (``remote_repos``, ``remote_repo_items``). A peer revoke ends its
  repository grants and drops its mirrored repositories in the SAME transaction as its session
  grants. ``meta.repo_generation`` moves with every repository grant change.
* **Versioned by ``PRAGMA user_version``**; a file from a NEWER build is refused, never written.
  An existing file is copied (``federation.db.bak-v<n>-…``) BEFORE it is migrated.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import secrets
import sqlite3
import threading
import time
import unicodedata
import uuid
from collections.abc import Collection, Iterator
from dataclasses import dataclass
from pathlib import Path

from ..error_text import said
from . import fence, identity

log = logging.getLogger(__name__)

SCHEMA_VERSION = 16
BUSY_TIMEOUT_MS = 5000
#: How long the pre-migration backup (`_backup`) keeps retrying a source it cannot lock (#2240).
#: Without it SQLite's backup retries a busy source with no end of its own, so with no request
#: deadline one connection holding the file for good stalled the cold migration for good. It
#: bounds CONTENTION, not copy time: only a step that came back busy is checked, and a step that
#: copied the file is always kept. A request deadline can only shorten it.
MIGRATION_BACKUP_MAX_S = 30.0
#: A TRANSACTION held longer than this (a write from its `BEGIN IMMEDIATE`, a multi-statement
#: read from its first lock) is logged with the store method that held it and for how long, and a
#: wait that ended busy with the method that waited — names and durations only, never content
#: (#2228: name what holds the file, never mistake a waiting reader for it).
SLOW_HOLD_S = 1.0
#: The journal mode (#2273). In rollback-journal mode a writer's commit locks out every reader, so
#: one stalled commit (a liveness write, under host I/O pressure) made every federation read
#: answer busy for up to a minute. WAL lets readers read the last committed state meanwhile. The
#: switch is made once per process on the cold schema path, with its own lock budget, and only
#: when the file is not already in the wanted mode; a switch that cannot get its lock keeps the
#: current mode (logged) and the next process tries again.
#: ``AGENT_SESSIONS_FEDERATION_WAL=0`` (install env file first, then the environment) is the
#: operator's way back: the next cold start converts the file to rollback mode, which folds the
#: WAL into the main file. Absent or any other value means WAL.
WAL_KEY = "AGENT_SESSIONS_FEDERATION_WAL"
JOURNAL_SWITCH_BUSY_MS = 1000
#: Store connections are short-lived. Two things follow in WAL mode (independent review of #2273,
#: both reproduced): closing the LAST connection checkpoints under an EXCLUSIVE lock with two
#: fsyncs (readers locked out again), and a WAL that no connection keeps open is re-indexed from
#: scratch by the next one, which forgets what was checkpointed, so it never restarts and grows
#: without bound. So each process keeps ONE idle anchor connection per WAL file (:func:`_anchor`):
#: with it open, no other connection's close is the last, and the WAL index stays valid, so the
#: WAL restarts after each checkpoint. No connection checkpoints on close
#: (``SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE``, Python 3.12+), the anchor included. Checkpoints are
#: SQLite's passive autocheckpoint inside a writer's COMMIT every
#: :data:`WAL_AUTOCHECKPOINT_PAGES`, which readers never wait for, and a restarted WAL is trimmed
#: to :data:`WAL_SIZE_LIMIT_BYTES`.
WAL_AUTOCHECKPOINT_PAGES = 1000
WAL_SIZE_LIMIT_BYTES = 4 * 1024 * 1024
#: The anchors: database path -> (its inode, the connection). Process-wide, like the file.
_ANCHORS: dict[str, tuple[int, sqlite3.Connection]] = {}
_ANCHORS_LOCK = threading.Lock()
#: (path, wanted mode) pairs whose switch failed in this process: not retried until the next
#: process, however many ``Store`` objects are made over the same file.
_JOURNAL_FAILED: set[tuple[str, str]] = set()
_JOURNAL_FAILED_LOCK = threading.Lock()
#: The liveness timestamp (#2273). ``last_seen_at`` is display-only, and the keepalive asks to
#: write it every 30 s per peer: it is written at most once per :data:`TOUCH_EVERY_S` per peer,
#: a write that met a busy file is retried no sooner than :data:`TOUCH_RETRY_S`, and its lock
#: wait is :data:`TOUCH_DEADLINE_S`. A reconnect writes at once.
TOUCH_EVERY_S = 300.0
TOUCH_RETRY_S = 60.0
TOUCH_DEADLINE_S = 1.0
DB_FILE = "federation.db"
PEERS_MAX = 64
NAME_MAX = 64
ENDPOINTS_MAX = 4
STATES = ("trusted", "revoked")
#: Live grants one peer may hold. The receiving side refuses a longer list (``remote.py``).
GRANTS_PER_PEER_MAX = 200
GRANT_STATES = ("live", "revoked", "expired")
#: What a grant shares (#2056): an API session's projection, or a terminal session's screen as a
#: redacted text frame. It is what the operator agreed to when granting, so it is STORED, and the
#: per-call check also asks the session what it is today; a verb serves only where both agree.
KIND_API = "api"
KIND_TERMINAL = "terminal"
GRANT_KINDS = (KIND_API, KIND_TERMINAL)
GRANT_EVENTS = ("granted", "changed", "revoked", "expired", "peer_revoked", "archived")
GRANT_ACTORS = ("operator", "system")
#: A grant's ``end_reason`` when the PEER gave it up (``share.leave``, #2201). The column is free
#: text; the event row beside it is ``revoked`` (the closed list above gains nothing).
END_PEER_LEFT = "peer_left"
PRINCIPAL_PEER = "peer:"
#: What a level includes. A level this build does not know ranks below every known one.
LEVEL_RANK = {"view": 0, "suggest": 1, "send": 2}
SUGGESTION_STATES = ("pending", "approving", "approved", "rejected", "withdrawn", "expired")
#: Pending suggestions one grant may hold; the next is refused (``busy``).
PENDING_PER_GRANT_MAX = 5
#: A pending suggestion nobody decided expires after this, or with its grant.
SUGGESTION_TTL_S = 24 * 3600
PEER_TURN_VIAS = ("send", "suggestion")
#: How often a fenced write re-reads which fences it needs before it gives up as busy.
FENCE_ROUNDS = 3
ACCESS_STATES = ("pending", "granted", "declined", "expired", "withdrawn")
#: A pending access request nobody answered expires after this, or with its grant.
ACCESS_TTL_S = 24 * 3600
#: Access requests one grant may make in 24 hours (a decline is not an invitation to ask again
#: at once); the next is refused.
ACCESS_PER_DAY_MAX = 5
ACCESS_NOTE_MAX = 280
AUTHOR_OWNER = "owner"
NOTE_TEXT_MAX = 2000
#: Notes one grant's thread holds; past it the oldest are dropped (a change of its own).
NOTES_PER_GRANT_MAX = 500
#: Notes one author may add to one thread in an hour.
NOTES_PER_AUTHOR_HOUR = 30
#: Change rows kept per grant. A reader whose cursor is older gets the whole thread again.
NOTE_CHANGES_KEPT = 2000
NOTE_CHANGES = ("add", "edit", "hide", "delete", "evict")
#: After a grant ended its notes stay readable by THIS instance's operator for this long (by
#: the operator's routes, by no verb), then the sweep deletes them.
NOTES_GRACE_S = 7 * 86400
#: How many ended threads of one session the operator's grants list names (#2062).
ENDED_THREADS_MAX = 16
DECISION_OUTCOMES = ("accepted", "settled", "not_pending")
#: Repository grants (#2347 P2). The levels the store can hold; which ones this build GRANTS is
#: ``repo_grants.LEVELS`` (``read`` in P2, ``contribute`` with P3).
REPO_LEVELS = ("read", "contribute")
REPO_LEVEL_RANK = {"read": 0, "contribute": 1}
REPO_GRANTS_PER_PEER_MAX = 100
REPO_GRANT_EVENTS = ("granted", "changed", "revoked", "expired", "peer_revoked", "repo_deleted")
#: The receiver keeps at most this many items of one peer's repository in its mirror.
REMOTE_REPO_ITEMS_MAX = 5000
#: Room grants (#2594, #2527 P3): a paired instance's operator as a member of one room here.
ROOM_GRANTS_PER_PEER_MAX = 200
ROOM_GRANT_EVENTS = ("granted", "revoked", "expired", "peer_revoked", "room_ended", "left")

_SCHEMA_V1 = (
    """
    CREATE TABLE peers (
        peer_id TEXT PRIMARY KEY,
        public_key BLOB NOT NULL UNIQUE,
        name TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('trusted', 'revoked')),
        endpoints TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        last_seen_at REAL
    )
    """,
)
# Schema 2 (#2054). ``level`` has no CHECK on purpose: ``suggest`` and ``send`` arrive later
# without a migration; the owner rules (``grants.py``) decide which levels this build grants.
_SCHEMA_V2 = (
    """
    CREATE TABLE grants (
        grant_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        principal TEXT NOT NULL,
        level TEXT NOT NULL,
        expires_at REAL NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('live', 'revoked', 'expired')),
        created_at REAL NOT NULL,
        ended_at REAL,
        end_reason TEXT
    )
    """,
    # At most one live grant per (session, principal): the database is the arbiter.
    "CREATE UNIQUE INDEX grants_one_live ON grants (session_key, principal) WHERE state = 'live'",
    "CREATE INDEX grants_by_principal ON grants (principal, state, grant_id)",
    """
    CREATE TABLE grant_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        grant_id TEXT NOT NULL,
        at REAL NOT NULL,
        event TEXT NOT NULL CHECK (event IN
            ('granted', 'changed', 'revoked', 'expired', 'peer_revoked', 'archived')),
        actor TEXT NOT NULL CHECK (actor IN ('operator', 'system'))
    )
    """,
    "CREATE INDEX grant_events_by_grant ON grant_events (grant_id, id)",
    """
    CREATE TRIGGER grant_events_no_update BEFORE UPDATE ON grant_events
    BEGIN SELECT RAISE(ABORT, 'grant_events is append-only'); END
    """,
    """
    CREATE TRIGGER grant_events_no_delete BEFORE DELETE ON grant_events
    BEGIN SELECT RAISE(ABORT, 'grant_events is append-only'); END
    """,
    """
    CREATE TABLE remote_shares (
        peer_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        engine TEXT NOT NULL,
        native_id TEXT NOT NULL,
        title TEXT NOT NULL,
        level TEXT NOT NULL,
        expires_at REAL NOT NULL,
        revision INTEGER NOT NULL,
        seen_at REAL NOT NULL,
        PRIMARY KEY (peer_id, grant_id)
    )
    """,
    "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)",
    "INSERT INTO meta (key, value) VALUES ('generation', 0)",
)
# Schema 3 (#2056): the kind of a grant, on the owner's rows and in the mirror. Every row an
# earlier build wrote is an API grant (the only kind it could make), which is the default. The
# CHECK makes the database the arbiter: a kind this build does not know is never stored.
_SCHEMA_V3 = (
    "ALTER TABLE grants ADD COLUMN kind TEXT NOT NULL DEFAULT 'api'"
    " CHECK (kind IN ('api', 'terminal'))",
    "ALTER TABLE remote_shares ADD COLUMN kind TEXT NOT NULL DEFAULT 'api'"
    " CHECK (kind IN ('api', 'terminal'))",
)
# Schema 4 (#2057): what a peer proposes or sends.
_SCHEMA_V4 = (
    # ``operation_id`` is minted with the row and never changes: an approval, its replay after a
    # crash and every retry submit under this one id. ``text`` is what the peer proposed;
    # ``approved_text`` is what the operator approved (their edit, or the same text).
    # ``notified`` says a bell row may exist for it (set with the insert, cleared on retraction).
    """
    CREATE TABLE suggestions (
        suggestion_id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        principal TEXT NOT NULL,
        client_key TEXT NOT NULL,
        actor TEXT NOT NULL,
        text TEXT NOT NULL,
        operation_id TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK (state IN
            ('pending', 'approving', 'approved', 'rejected', 'withdrawn', 'expired')),
        approved_text TEXT,
        approved_by TEXT,
        approved_at REAL,
        edited INTEGER NOT NULL DEFAULT 0,
        handoff TEXT,
        receipt_at REAL,
        end_reason TEXT,
        notified INTEGER NOT NULL DEFAULT 1,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        expires_at REAL NOT NULL,
        UNIQUE (grant_id, client_key)
    )
    """,
    "CREATE INDEX suggestions_by_grant ON suggestions (grant_id, state)",
    "CREATE INDEX suggestions_by_session ON suggestions (session_key, created_at)",
    # One row per turn a peer caused, written BEFORE the submit. ``client_key`` is the peer's
    # retry key for a sent message, and ``suggestion:<id>`` for an approved suggestion.
    """
    CREATE TABLE peer_turns (
        operation_id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        client_key TEXT NOT NULL,
        principal TEXT NOT NULL,
        actor TEXT NOT NULL,
        via TEXT NOT NULL CHECK (via IN ('send', 'suggestion')),
        edited INTEGER NOT NULL DEFAULT 0,
        handoff TEXT,
        receipt_at REAL,
        created_at REAL NOT NULL,
        UNIQUE (grant_id, client_key)
    )
    """,
    "CREATE INDEX peer_turns_by_session ON peer_turns (session_key)",
)

# Schema 5 (#2059): working together on a shared session.
_SCHEMA_V5 = (
    # A peer asks for a higher level. ONLY a record: nothing here changes a grant. ``notified``
    # says a bell row may exist for it (as for a suggestion).
    """
    CREATE TABLE access_requests (
        request_id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        principal TEXT NOT NULL,
        level TEXT NOT NULL,
        note TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN
            ('pending', 'granted', 'declined', 'expired', 'withdrawn')),
        end_reason TEXT,
        notified INTEGER NOT NULL DEFAULT 1,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        expires_at REAL NOT NULL
    )
    """,
    # At most one pending request per grant: the database is the arbiter.
    "CREATE UNIQUE INDEX access_requests_one_pending ON access_requests (grant_id)"
    " WHERE state = 'pending'",
    "CREATE INDEX access_requests_by_session ON access_requests (session_key, created_at)",
    # The identity of a decision a peer gave, written BEFORE the runtime is called.
    # ``decision_id`` is minted with the row and never changes: a retry with the same
    # ``client_key`` replays exactly this decision. ``choice`` is the canonical JSON of what the
    # peer chose (a kind and option indexes; never a payload). ``digest`` names the exact request
    # the runtime presented. ``outcome`` is NULL until it is known.
    """
    CREATE TABLE peer_decisions (
        decision_id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        client_key TEXT NOT NULL,
        principal TEXT NOT NULL,
        actor TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        choice TEXT NOT NULL,
        kind TEXT NOT NULL,
        outcome TEXT CHECK (outcome IS NULL OR outcome IN
            ('accepted', 'settled', 'not_pending')),
        outcome_at REAL,
        created_at REAL NOT NULL,
        UNIQUE (grant_id, client_key)
    )
    """,
    "CREATE INDEX peer_decisions_by_request ON peer_decisions (session_key, turn_id, request_id)",
    # Who settled a request: ``owner``, or ``peer:<id>`` with its actor label. One row per
    # request, written once; the first write stays.
    """
    CREATE TABLE decision_authors (
        session_key TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        author TEXT NOT NULL,
        actor TEXT NOT NULL,
        decision_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        at REAL NOT NULL,
        PRIMARY KEY (session_key, turn_id, request_id, digest)
    )
    """,
    "CREATE INDEX decision_authors_by_session ON decision_authors (session_key, at)",
    # Notes between the two operators of a grant. ``author`` is ``owner`` or ``peer:<id>``.
    # ``seen`` says the OTHER side read it. A deleted note keeps its row with an empty text (a
    # tombstone); ``hidden`` is the owner's, and removes the note from every read by the peer.
    """
    CREATE TABLE notes (
        note_id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        author TEXT NOT NULL,
        actor TEXT NOT NULL,
        client_key TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at REAL NOT NULL,
        edited_at REAL,
        deleted INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        seen INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL,
        UNIQUE (grant_id, author, client_key),
        UNIQUE (grant_id, position)
    )
    """,
    # One row per change to a thread. ``seq`` is per grant and only ever grows.
    """
    CREATE TABLE note_changes (
        grant_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        note_id TEXT NOT NULL,
        change TEXT NOT NULL CHECK (change IN ('add', 'edit', 'hide', 'delete', 'evict')),
        at REAL NOT NULL,
        PRIMARY KEY (grant_id, seq)
    )
    """,
)

# Schema 6 (#2500): secret variables delivered to a paired instance. Separate tables, not a third
# ``grants.kind``: a variable grant shares no session, so none of the session paths (``share.list``,
# the archive fence, the session-keyed listing) may ever see one. The level is ``use`` and nothing
# else, by CHECK.
_SCHEMA_V6 = (
    # The OWNER's grant. ``revision`` is the value revision the peer is to hold (it moves when the
    # value changes, detected by ``value_digest``, a keyed digest that is never the value).
    # ``renewal_seq`` is the last sequence number a ``variable.deliver`` or ``variable.renew`` took;
    # it only grows. ``latest_deletion_at`` is the maximum over every frame SENT (acknowledged or
    # not) of ``sent_at + lease_seconds + APPLY_WINDOW_S + SKEW_TOLERANCE_S``.
    """
    CREATE TABLE variable_grants (
        grant_id TEXT PRIMARY KEY,
        variable_id TEXT NOT NULL,
        principal TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level = 'use'),
        expires_at REAL NOT NULL,
        lease_seconds INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        value_digest TEXT NOT NULL,
        renewal_seq INTEGER NOT NULL DEFAULT 0,
        acked_revision INTEGER NOT NULL DEFAULT 0,
        acked_at REAL,
        last_sent_at REAL,
        latest_deletion_at REAL,
        refusal TEXT,
        revoke_acked_at REAL,
        state TEXT NOT NULL CHECK (state IN ('live', 'revoked', 'expired')),
        created_at REAL NOT NULL,
        ended_at REAL,
        end_reason TEXT
    )
    """,
    "CREATE UNIQUE INDEX variable_grants_one_live ON variable_grants (variable_id, principal)"
    " WHERE state = 'live'",
    "CREATE INDEX variable_grants_by_principal ON variable_grants (principal, state, grant_id)",
    """
    CREATE TABLE variable_grant_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        grant_id TEXT NOT NULL,
        at REAL NOT NULL,
        event TEXT NOT NULL,
        revision INTEGER,
        renewal_seq INTEGER
    )
    """,
    "CREATE INDEX variable_grant_events_by_grant ON variable_grant_events (grant_id, id)",
    """
    CREATE TRIGGER variable_grant_events_no_update BEFORE UPDATE ON variable_grant_events
    BEGIN SELECT RAISE(ABORT, 'variable_grant_events is append-only'); END
    """,
    """
    CREATE TRIGGER variable_grant_events_no_delete BEFORE DELETE ON variable_grant_events
    BEGIN SELECT RAISE(ABORT, 'variable_grant_events is append-only'); END
    """,
    # The RECEIVER's copy of one delivered secret. ``revision`` is the COMMITTED revision; a launch
    # uses a value only when its sealed file is that revision's and visible. ``lease_until`` is on
    # this instance's clock, set at durable application.
    """
    CREATE TABLE variable_mirrors (
        mirror_id TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        variable_uid TEXT NOT NULL,
        revision INTEGER NOT NULL,
        renewal_seq INTEGER NOT NULL,
        lease_until REAL NOT NULL,
        needs_repair INTEGER NOT NULL DEFAULT 0,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        UNIQUE (peer_id, variable_uid)
    )
    """,
    "CREATE INDEX variable_mirrors_by_peer ON variable_mirrors (peer_id)",
    # Terminal: a revoked grant is refused whatever revision a later frame carries.
    """
    CREATE TABLE variable_tombstones (
        peer_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        max_revision INTEGER NOT NULL,
        at REAL NOT NULL,
        PRIMARY KEY (peer_id, grant_id)
    )
    """,
    # The receiving operator's explicit binding of a mirror into ONE project, under the name that
    # project's agents know it by. ``agent_access`` is off unless that operator turns it on. It
    # names the grant it was made under: a binding serves only that grant's copy, so a re-grant
    # (a new grant id) needs a new consent.
    """
    CREATE TABLE variable_bindings (
        mirror_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        agent_access INTEGER NOT NULL DEFAULT 0 CHECK (agent_access IN (0, 1)),
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (mirror_id, project_id),
        UNIQUE (project_id, name)
    )
    """,
)

# Schema 7 (#2128): Library items shared with a peer, and mirrors of what peers share here.
# ``item_kind`` and ``level`` list every value the issue plans (P3's ``edit``, P4's kinds), so a
# later phase serves them without a migration; which of them this build GRANTS is
# ``federation/library.py``'s decision, as ``level`` was ``grants.py``'s in schema 2.
LIBRARY_KINDS_STORED = ("skill", "playbook", "specialist", "template", "variable")
LIBRARY_LEVELS_STORED = ("use", "edit")
LIBRARY_APPLY_MODES = ("review", "auto")
_SCHEMA_V7 = (
    # The owner's grants. ``expires_at`` NULL is no expiry (the default: a sync that silently
    # stops is what #2128 fixes). ``revision`` moves with every change of the row.
    """
    CREATE TABLE library_grants (
        grant_id TEXT PRIMARY KEY,
        item_kind TEXT NOT NULL CHECK (item_kind IN
            ('skill', 'playbook', 'specialist', 'template', 'variable')),
        item_id TEXT NOT NULL,
        principal TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('use', 'edit')),
        apply_mode TEXT NOT NULL DEFAULT 'review' CHECK (apply_mode IN ('review', 'auto')),
        expires_at REAL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('live', 'revoked', 'expired')),
        created_at REAL NOT NULL,
        ended_at REAL,
        end_reason TEXT
    )
    """,
    "CREATE UNIQUE INDEX library_grants_one_live ON library_grants (item_kind, item_id, principal)"
    " WHERE state = 'live'",
    "CREATE INDEX library_grants_by_principal ON library_grants (principal, state, grant_id)",
    "INSERT INTO meta (key, value) VALUES ('library_generation', 0)",
    # The receiving side: one row per grant a peer shares with this instance. ``content`` is
    # the owner's content revision as last listed, ``applied`` the one the local mirror holds,
    # ``rejected`` one the operator turned down (not fetched again; a newer one is).
    # ``state`` is ``shared`` while the owner lists it, then ``detached`` for good: the local
    # copies stay as ordinary items, marked "no longer shared".
    """
    CREATE TABLE library_mirrors (
        peer_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        item_kind TEXT NOT NULL,
        owner_item_id TEXT NOT NULL,
        title TEXT NOT NULL,
        level TEXT NOT NULL,
        grant_revision INTEGER NOT NULL,
        content TEXT,
        applied TEXT,
        rejected TEXT,
        local_id TEXT,
        apply_mode TEXT NOT NULL DEFAULT 'review' CHECK (apply_mode IN ('review', 'auto')),
        state TEXT NOT NULL CHECK (state IN ('shared', 'detached')),
        end_reason TEXT,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (peer_id, grant_id)
    )
    """,
    # THE mirror map: (peer, kind, owner item) -> the local id that mirrors it. One mirror per
    # owner item per peer, whatever number of grants need it; a local id is never two mirrors.
    """
    CREATE TABLE library_mirror_items (
        peer_id TEXT NOT NULL,
        item_kind TEXT NOT NULL,
        owner_item_id TEXT NOT NULL,
        local_id TEXT NOT NULL,
        owner_revision TEXT NOT NULL,
        local_revision TEXT NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (peer_id, item_kind, owner_item_id),
        UNIQUE (item_kind, local_id)
    )
    """,
    """
    CREATE TABLE library_mirror_uses (
        peer_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        item_kind TEXT NOT NULL,
        owner_item_id TEXT NOT NULL,
        PRIMARY KEY (peer_id, grant_id, item_kind, owner_item_id)
    )
    """,
    # One verified update per grant, waiting. ``base`` is the local revision of every mirror it
    # writes, as staged (JSON); the apply compares it and re-stages on any difference.
    """
    CREATE TABLE library_staged (
        peer_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        content TEXT NOT NULL,
        digest TEXT NOT NULL,
        size INTEGER NOT NULL,
        base TEXT NOT NULL,
        staged_at REAL NOT NULL,
        PRIMARY KEY (peer_id, grant_id)
    )
    """,
    # The apply journal. An ``open`` apply is one whose commit never happened: rolled back from
    # its journal rows (each mirror's previous bytes, written BEFORE that mirror is) at start.
    """
    CREATE TABLE library_applies (
        apply_id TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        created_at REAL NOT NULL
    )
    """,
    """
    CREATE TABLE library_journal (
        apply_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        item_kind TEXT NOT NULL,
        local_id TEXT NOT NULL,
        previous BLOB,
        previous_revision TEXT,
        written_revision TEXT NOT NULL,
        PRIMARY KEY (apply_id, seq)
    )
    """,
)

# Schema 8 (#2518): the owner's guardrails for a grant (agent-only, never in a frame a peer
# reads), and the agent-only note each peer turn was admitted with, bound at its first admission
# so a retry replays the same request whatever the owner edited since.
_SCHEMA_V8 = (
    "ALTER TABLE grants ADD COLUMN guardrails TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE peer_turns ADD COLUMN preamble TEXT",
)

#: #2500 P3: a delivered copy is a scalar secret or a secret FILE. ``kind`` says which;
#: ``file_name`` (validated display text, the name a tool may need) and ``file_size`` are a
#: file's only metadata. Existing rows are scalars. (Schema 9: #2518/#2525 took 8.)
_SCHEMA_V9 = (
    "ALTER TABLE variable_mirrors ADD COLUMN kind TEXT NOT NULL DEFAULT 'secret'"
    " CHECK (kind IN ('secret', 'secret_file'))",
    "ALTER TABLE variable_mirrors ADD COLUMN file_name TEXT",
    "ALTER TABLE variable_mirrors ADD COLUMN file_size INTEGER",
)

# Schema 10: Library sharing at ``edit`` (#2128 P3). The OWNER keeps every proposal a peer sent,
# keyed by the operation id the peer minted: a repeat of the id returns the stored receipt and one
# id is applied at most once. ``data`` (the proposed share-bundle file) is kept only while the
# proposal can still be accepted. ``revision`` is the tree the proposal writes, ``base_revision``
# the one it was made against: the accept's compare-and-swap.
# The PROPOSER keeps its outbox: what it sent (or is still sending) and the owner's last receipt.
LIBRARY_PROPOSAL_STATES = (
    "pending",
    "applying",
    "applied",
    "stale",
    "rejected",
    "withdrawn",
    "refused",
)
LIBRARY_OUTBOX_STATES = (
    "sending",
    "pending",
    "applied",
    "stale",
    "rejected",
    "withdrawn",
    "refused",
)
_SCHEMA_V10 = (
    """
    CREATE TABLE library_proposals (
        peer_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        item_kind TEXT NOT NULL,
        item_id TEXT NOT NULL,
        title TEXT NOT NULL,
        base_revision TEXT NOT NULL,
        revision TEXT NOT NULL,
        digest TEXT NOT NULL,
        size INTEGER NOT NULL,
        data BLOB,
        state TEXT NOT NULL CHECK (state IN
            ('pending', 'applying', 'applied', 'stale', 'rejected', 'withdrawn', 'refused')),
        detail TEXT,
        received_at REAL NOT NULL,
        decided_at REAL,
        PRIMARY KEY (peer_id, operation_id)
    )
    """,
    "CREATE INDEX library_proposals_by_grant ON library_proposals (grant_id, state)",
    """
    CREATE TABLE library_outbox (
        operation_id TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        item_kind TEXT NOT NULL,
        local_id TEXT NOT NULL,
        owner_item_id TEXT NOT NULL,
        base_revision TEXT NOT NULL,
        digest TEXT NOT NULL,
        size INTEGER NOT NULL,
        data BLOB,
        state TEXT NOT NULL CHECK (state IN
            ('sending', 'pending', 'applied', 'stale', 'rejected', 'withdrawn', 'refused')),
        detail TEXT,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
    )
    """,
    "CREATE INDEX library_outbox_by_grant ON library_outbox (peer_id, grant_id, state)",
)


# Schema 11 (#2347 P2; #2500 P3 took 9, #2128 P3 10): repository grants on the host, and the
# receiver's mirror of the repositories peers give it. A level the store cannot name is never
# stored (the CHECK).
_SCHEMA_V11 = (
    """
    CREATE TABLE repo_grants (
        grant_id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        principal TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('read', 'contribute')),
        expires_at REAL NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('live', 'revoked', 'expired')),
        created_at REAL NOT NULL,
        ended_at REAL,
        end_reason TEXT
    )
    """,
    # At most one live grant per (repository, principal): the database is the arbiter.
    "CREATE UNIQUE INDEX repo_grants_one_live ON repo_grants (repo_id, principal)"
    " WHERE state = 'live'",
    "CREATE INDEX repo_grants_by_principal ON repo_grants (principal, state, repo_id)",
    """
    CREATE TABLE repo_grant_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        grant_id TEXT NOT NULL,
        at REAL NOT NULL,
        event TEXT NOT NULL CHECK (event IN
            ('granted', 'changed', 'revoked', 'expired', 'peer_revoked', 'repo_deleted')),
        actor TEXT NOT NULL CHECK (actor IN ('operator', 'system'))
    )
    """,
    "CREATE INDEX repo_grant_events_by_grant ON repo_grant_events (grant_id, id)",
    """
    CREATE TRIGGER repo_grant_events_no_update BEFORE UPDATE ON repo_grant_events
    BEGIN SELECT RAISE(ABORT, 'repo_grant_events is append-only'); END
    """,
    """
    CREATE TRIGGER repo_grant_events_no_delete BEFORE DELETE ON repo_grant_events
    BEGIN SELECT RAISE(ABORT, 'repo_grant_events is append-only'); END
    """,
    """
    CREATE TABLE remote_repos (
        peer_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        level TEXT NOT NULL,
        expires_at REAL NOT NULL,
        revision INTEGER NOT NULL,
        items INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        quota_bytes INTEGER NOT NULL,
        updated_at REAL NOT NULL,
        seen_at REAL NOT NULL,
        items_seen_at REAL,
        PRIMARY KEY (peer_id, repo_id)
    )
    """,
    """
    CREATE TABLE remote_repo_items (
        peer_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        title TEXT NOT NULL,
        why TEXT NOT NULL,
        kind TEXT NOT NULL,
        revision INTEGER NOT NULL,
        files INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        added_by TEXT NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (peer_id, repo_id, item_id)
    )
    """,
    "INSERT INTO meta (key, value) VALUES ('repo_generation', 0)",
)


# Schema 12 (#2347 P3): the CONTRIBUTOR's offers to a peer's repository. What it offered (a local
# artifact revision and its manifest), the key the host binds the offer to, and the last state
# the host reported. The host's own rows live in `artifacts.db` (`repo_offers.py`).
_SCHEMA_V12 = (
    """
    CREATE TABLE repo_outbox (
        client_key TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        item_id TEXT,
        artifact_id TEXT NOT NULL,
        artifact_rev INTEGER NOT NULL,
        title TEXT NOT NULL,
        why TEXT NOT NULL,
        kind TEXT NOT NULL,
        manifest TEXT NOT NULL,
        manifest_sha256 TEXT NOT NULL,
        files INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        offer_id TEXT,
        state TEXT NOT NULL CHECK (state IN
            ('sending', 'pulling', 'judging', 'stored', 'refused', 'unknown')),
        reason TEXT,
        result_item TEXT,
        result_rev INTEGER,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
    )
    """,
    "CREATE INDEX repo_outbox_by_repo ON repo_outbox (peer_id, repo_id, created_at)",
)

# Schema 13 (#2518 P2; 9-12 went to #2500/#2128/#2347): files a peer uploads under a `send`
# grant, owner side. `input.upload_begin` mints a row (`receiving`); it is `held` once its bytes
# are complete and stored, `claimed` while a send that names it has an open outcome, `sent` once
# that send was admitted, and `dropping` then `dropped` when it is deleted unsent (only a
# confirmed delete reaches `dropped`). The bytes live in the uploads folder under `stored`; while
# receiving, in a staging file this process holds. A dropped row stays: it still counts against
# the grant, and a send that names it is refused as expired. ``peer-uploads.md`` has the rules.
_SCHEMA_V13 = (
    """
    CREATE TABLE peer_uploads (
        upload_id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        client_key TEXT NOT NULL,
        size INTEGER NOT NULL,
        -- receiving -> held -> claimed (a send's outcome is open) -> sent (admitted), or back to
        -- held (refused, or reconciled as never admitted); held -> dropping (no longer
        -- attachable) -> dropped (only once the file is confirmed gone).
        state TEXT NOT NULL CHECK (state IN
            ('receiving', 'held', 'claimed', 'sent', 'dropping', 'dropped')),
        stored TEXT,
        sent_key TEXT,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        UNIQUE (grant_id, client_key)
    )
    """,
    "CREATE INDEX peer_uploads_state ON peer_uploads (state, updated_at)",
)

# Schema 14 (#2594, #2527 P3): room grants on the host (a paired instance's operator as a member
# of one room hosted here), and the receiver's list of the rooms peers invited it into. Who wrote
# what lives in `rooms.db` (the member row names its grant); the grant decides who may read and
# write NOW. Nothing of a room's messages is ever stored on the receiver.
_SCHEMA_V14 = (
    """
    CREATE TABLE room_grants (
        grant_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        principal TEXT NOT NULL,
        expires_at REAL NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('live', 'revoked', 'expired', 'left')),
        created_at REAL NOT NULL,
        ended_at REAL,
        end_reason TEXT
    )
    """,
    "CREATE UNIQUE INDEX room_grants_one_live ON room_grants (room_id, principal)"
    " WHERE state = 'live'",
    "CREATE INDEX room_grants_by_principal ON room_grants (principal, state, room_id)",
    """
    CREATE TABLE room_grant_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        grant_id TEXT NOT NULL,
        at REAL NOT NULL,
        event TEXT NOT NULL CHECK (event IN
            ('granted', 'revoked', 'expired', 'peer_revoked', 'room_ended', 'left')),
        actor TEXT NOT NULL CHECK (actor IN ('operator', 'system', 'peer'))
    )
    """,
    "CREATE INDEX room_grant_events_by_grant ON room_grant_events (grant_id, id)",
    """
    CREATE TRIGGER room_grant_events_no_update BEFORE UPDATE ON room_grant_events
    BEGIN SELECT RAISE(ABORT, 'room_grant_events is append-only'); END
    """,
    """
    CREATE TRIGGER room_grant_events_no_delete BEFORE DELETE ON room_grant_events
    BEGIN SELECT RAISE(ABORT, 'room_grant_events is append-only'); END
    """,
    """
    CREATE TABLE remote_rooms (
        peer_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        title TEXT NOT NULL,
        nick TEXT NOT NULL,
        expires_at REAL NOT NULL,
        revision INTEGER NOT NULL,
        seen_at REAL NOT NULL,
        PRIMARY KEY (peer_id, room_id)
    )
    """,
    "INSERT INTO meta (key, value) VALUES ('room_generation', 0)",
)

# Schema 15 (#2597, #2527 P4): how many of their OWN bots the member a room grant names may
# bring into the room (0, the default, is none). The host operator sets it; no verb does.
_SCHEMA_V15 = ("ALTER TABLE room_grants ADD COLUMN bots INTEGER NOT NULL DEFAULT 0",)

# Schema 16 (#2866 P3): how far the paired instance has read a session shared with it, and how far
# the owner has, as that instance may hear it. Positions in the session's journal, forward only.
# The row ends with its grant, whatever ended it.
_SCHEMA_V16 = (
    """
    CREATE TABLE grant_reads (
        grant_id TEXT PRIMARY KEY,
        seen INTEGER NOT NULL DEFAULT 0,
        seen_at REAL,
        owner_seen INTEGER NOT NULL DEFAULT 0,
        owner_seen_at REAL
    )
    """,
    """
    CREATE TRIGGER grant_reads_end AFTER UPDATE OF state ON grants WHEN NEW.state != 'live'
    BEGIN DELETE FROM grant_reads WHERE grant_id = NEW.grant_id; END
    """,
)


class StoreError(RuntimeError):
    def __init__(self, message: str, status: int = 500) -> None:
        super().__init__(message)
        self.status = status


class StoreUnsupported(StoreError):
    def __init__(self, version: int) -> None:
        super().__init__(
            said(
                f"federation store is at schema {version}, newer than this build "
                f"({SCHEMA_VERSION}); it is left untouched",
                "errorsFederation.store.schemaNewer",
                version=version,
                supported=SCHEMA_VERSION,
            ),
            status=503,
        )


class NotFound(StoreError):
    def __init__(self, what: str | None = None) -> None:
        if what is None:
            what = said("unknown peer", "errorsFederation.common.unknownPeer")
        super().__init__(what, status=404)


class Conflict(StoreError):
    """The request is well formed and the store's current state refuses it. Without a message
    it is the pairing case (#2049): the peer's row changed after the operator confirmed, so
    the confirmation no longer applies."""

    def __init__(self, message: str | None = None) -> None:
        if message is None:
            message = said(
                "this peer changed while pairing; pair again", "errorsFederation.store.peerChanged"
            )
        super().__init__(message, status=409)


class Invalid(StoreError):
    def __init__(self, message: str) -> None:
        super().__init__(message, status=422)


class Busy(StoreError):
    """A grant's fence could not be taken inside the wait: a delivery under it is in flight.
    NOTHING was committed. Retryable."""

    def __init__(self, message: str | None = None):
        if message is None:
            message = said(
                "a delivery under this grant is in flight — try again",
                "errorsFederation.store.deliveryInFlight",
            )
        super().__init__(message, status=503)


class StoreBusy(StoreError):
    """The store's FILE was locked by another connection for longer than this request may wait
    (#2228): SQLite's "database is locked". Distinct from :class:`Busy`, a grant's delivery
    fence. Nothing was committed. Retryable. The message names no path, SQL or lock."""

    def __init__(self) -> None:
        super().__init__(
            said("the sharing store is busy; try again", "errorsFederation.store.busy"), status=503
        )


#: SQLite's primary result code for a lock another connection holds (``SQLITE_BUSY``). Not
#: ``SQLITE_LOCKED``: without a shared cache that is a conflict on the SAME connection, a code bug,
#: never a retryable busy answer.
_SQLITE_BUSY = 5
#: The step results CPython's ``Connection.backup`` sleeps on and retries (``SQLITE_BUSY``,
#: ``SQLITE_LOCKED``): the only ones `_backup`'s bound may end (#2240).
_SQLITE_LOCKED = 6
_BACKUP_RETRIED = frozenset({_SQLITE_BUSY, _SQLITE_LOCKED})


def _is_busy(exc: BaseException) -> bool:
    """A lock/busy failure, and nothing else: a corrupt file, a full disk, a missing table and
    every other ``OperationalError`` keep failing as they are."""
    if not isinstance(exc, sqlite3.OperationalError):
        return False
    code = getattr(exc, "sqlite_errorcode", None)
    if isinstance(code, int):
        return (code & 0xFF) == _SQLITE_BUSY
    return str(exc).lower().startswith("database is locked")


_deadline = threading.local()


@contextlib.contextmanager
def request_deadline(seconds: float) -> Iterator[None]:
    """ONE wait budget for every store access this thread makes inside the block (#2228): each
    connection's ``busy_timeout`` and the schema lock wait get what is LEFT of it, never a fresh
    five seconds per read. Past it, an access that would wait raises :class:`StoreBusy`. Nests:
    the innermost (earliest) deadline wins. No retries are made."""
    outer = getattr(_deadline, "at", None)
    at = time.monotonic() + max(0.0, float(seconds))
    _deadline.at = at if outer is None else min(outer, at)
    try:
        yield
    finally:
        _deadline.at = outer


def _remaining_s() -> float | None:
    at = getattr(_deadline, "at", None)
    return None if at is None else at - time.monotonic()


def _cap_wait(con: sqlite3.Connection) -> None:
    """Cap this connection's lock wait to what is left of a :func:`request_deadline`, from here
    on (SQLite's `busy_timeout` applies to each later statement, and each may wait what was left
    when it was set): asked before the caller's block and before `COMMIT`. A spent budget waits
    1 ms — the statement still runs, and fails busy only if the file really is locked (no write
    is refused just because its work ran past the deadline)."""
    left = _remaining_s()
    if left is None:
        return
    con.execute(f"PRAGMA busy_timeout={max(1, min(BUSY_TIMEOUT_MS, int(left * 1000)))}")


def _log_slow(what: str, seconds: float) -> None:
    if seconds > SLOW_HOLD_S:
        log.warning("federation store: %s %s for %.1fs", _holder(), what, seconds)


class StaleMirror(StoreError):
    """A peer's list was read before a leave this instance has since confirmed (#2201): nothing
    of it was written."""

    def __init__(self) -> None:
        super().__init__(
            said(
                "the list was read before a share was left; read it again",
                "errorsFederation.store.staleMirror",
            ),
            status=409,
        )


class Ineligible(StoreError):
    """A Library apply lost its authorization while it ran (#2128): the update is no longer
    the waiting one, the share ended, or auto-apply was turned off. Nothing was committed."""

    def __init__(self, message: str) -> None:
        super().__init__(message, status=409)


class NotGranted(StoreError):
    """The grant does not serve this request (any more). The reason stays local."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason, status=404)


class UploadsFull(StoreError):
    """The grant has made as many uploads as it may (#2518)."""

    def __init__(self) -> None:
        super().__init__(
            said("this share has uploaded enough files", "errorsFederation.store.uploadsFull"),
            status=429,
        )


class Full(StoreError):
    """The grant already holds as many pending suggestions as it may."""

    def __init__(self) -> None:
        super().__init__(
            said(
                f"at most {PENDING_PER_GRANT_MAX} suggestions can wait under one grant",
                "errorsFederation.store.tooManyPending",
                max=PENDING_PER_GRANT_MAX,
            ),
            status=429,
        )


class StateConflict(Conflict):
    """A decision lost: the suggestion is already in ``state``."""

    def __init__(self, state: str) -> None:
        super().__init__(
            said(
                f"this suggestion is already {state}",
                "errorsFederation.store.suggestionAlready",
                state=str(state),
            )
        )
        self.state = state


class RateLimited(StoreError):
    """A bound on how often something may be added was reached."""

    def __init__(self, message: str) -> None:
        super().__init__(message, status=429)


class _Refence(Exception):
    """The fences a write needs changed between the read and the transaction: take them again."""


@dataclass(frozen=True)
class Peer:
    peer_id: str
    public_key: bytes
    name: str
    state: str
    endpoints: tuple[dict, ...]
    revision: int
    created_at: float
    updated_at: float
    last_seen_at: float | None

    @property
    def trusted(self) -> bool:
        return self.state == "trusted"


@dataclass(frozen=True)
class Grant:
    """One owner-side grant. ``principal`` is ``peer:<peer_id>`` in this phase."""

    grant_id: str
    session_key: str
    principal: str
    level: str
    expires_at: float
    revision: int
    state: str
    created_at: float
    ended_at: float | None
    end_reason: str | None
    kind: str
    #: The owner's guardrails (#2518). Owner-side only: no frame a peer reads names it.
    guardrails: str = ""

    @property
    def peer_id(self) -> str:
        return self.principal[len(PRINCIPAL_PEER) :]

    def live(self, now: float) -> bool:
        return self.state == "live" and self.expires_at > now


@dataclass(frozen=True)
class Suggestion:
    """A message a peer proposes for a session. ``text`` is the peer's; nothing outside
    ``federation/`` and its routes reads it."""

    suggestion_id: str
    grant_id: str
    session_key: str
    principal: str
    client_key: str
    actor: str
    text: str
    operation_id: str
    state: str
    approved_text: str | None
    approved_by: str | None
    approved_at: float | None
    edited: bool
    handoff: str | None
    receipt_at: float | None
    end_reason: str | None
    notified: bool
    created_at: float
    updated_at: float
    expires_at: float

    @property
    def peer_id(self) -> str:
        return self.principal[len(PRINCIPAL_PEER) :]


@dataclass(frozen=True)
class AccessRequest:
    """A peer's request for a higher level on one grant. A record: it changes nothing."""

    request_id: str
    grant_id: str
    session_key: str
    principal: str
    level: str
    note: str
    state: str
    end_reason: str | None
    notified: bool
    created_at: float
    updated_at: float
    expires_at: float

    @property
    def peer_id(self) -> str:
        return self.principal[len(PRINCIPAL_PEER) :]


@dataclass(frozen=True)
class PeerDecision:
    """The stored identity of one decision a peer gave (``peer_decisions``)."""

    decision_id: str
    grant_id: str
    session_key: str
    client_key: str
    principal: str
    actor: str
    turn_id: str
    request_id: str
    digest: str
    choice: str
    kind: str
    outcome: str | None
    outcome_at: float | None
    created_at: float

    @property
    def peer_id(self) -> str:
        return self.principal[len(PRINCIPAL_PEER) :]


@dataclass(frozen=True)
class Note:
    """One note of a grant's thread. ``text`` is read by ``federation/`` and its routes only."""

    note_id: str
    grant_id: str
    author: str
    actor: str
    text: str
    created_at: float
    edited_at: float | None
    deleted: bool
    hidden: bool
    seen: bool
    position: int


@dataclass(frozen=True)
class RemoteShare:
    """One row of the mirror: a session a peer says it shares with this instance."""

    peer_id: str
    grant_id: str
    engine: str
    native_id: str
    title: str
    level: str
    expires_at: float
    revision: int
    seen_at: float
    kind: str


@dataclass(frozen=True)
class LibraryGrant:
    """One Library item (with its dependency closure) shared with one peer (#2128)."""

    grant_id: str
    item_kind: str
    item_id: str
    principal: str
    level: str
    apply_mode: str
    expires_at: float | None
    revision: int
    state: str
    created_at: float
    ended_at: float | None
    end_reason: str | None

    @property
    def peer_id(self) -> str:
        return self.principal[len(PRINCIPAL_PEER) :]

    def live(self, now: float) -> bool:
        return self.state == "live" and (self.expires_at is None or self.expires_at > now)


@dataclass(frozen=True)
class LibraryMirror:
    """The receiving side's record of one Library grant a peer shares with this instance."""

    peer_id: str
    grant_id: str
    item_kind: str
    owner_item_id: str
    title: str
    level: str
    grant_revision: int
    content: str | None
    applied: str | None
    rejected: str | None
    local_id: str | None
    apply_mode: str
    state: str
    end_reason: str | None
    created_at: float
    updated_at: float


@dataclass(frozen=True)
class LibraryStaged:
    peer_id: str
    grant_id: str
    content: str
    digest: str
    size: int
    base: dict
    staged_at: float


@dataclass(frozen=True)
class LibraryProposal:
    """A change a peer proposed to an item this instance shares with it at ``edit`` (#2128 P3)."""

    peer_id: str
    operation_id: str
    grant_id: str
    item_kind: str
    item_id: str
    title: str
    base_revision: str
    revision: str
    digest: str
    size: int
    state: str
    detail: str | None
    received_at: float
    decided_at: float | None

    def receipt(self) -> dict:
        """What the proposer is told, now and on every repeat of its operation id."""
        state = "pending" if self.state == "applying" else self.state
        return {"operation_id": self.operation_id, "state": state, "detail": self.detail}


@dataclass(frozen=True)
class LibraryOutbox:
    """A change this instance proposed to a peer's shared item, and the owner's last receipt."""

    operation_id: str
    peer_id: str
    grant_id: str
    item_kind: str
    local_id: str
    owner_item_id: str
    base_revision: str
    digest: str
    size: int
    state: str
    detail: str | None
    created_at: float
    updated_at: float


@dataclass(frozen=True)
class RepoGrant:
    """One host-side repository grant (#2347 P2). ``principal`` is ``peer:<peer_id>``."""

    grant_id: str
    repo_id: str
    principal: str
    level: str
    expires_at: float
    revision: int
    state: str
    created_at: float
    ended_at: float | None
    end_reason: str | None

    @property
    def peer_id(self) -> str:
        return self.principal[len(PRINCIPAL_PEER) :]

    def live(self, now: float) -> bool:
        return self.state == "live" and self.expires_at > now


@dataclass(frozen=True)
class RemoteRepo:
    """One row of the receiver's repository mirror: a repository a peer gives this instance."""

    peer_id: str
    repo_id: str
    name: str
    description: str
    level: str
    expires_at: float
    revision: int
    items: int
    bytes: int
    quota_bytes: int
    updated_at: float
    seen_at: float
    items_seen_at: float | None


@dataclass(frozen=True)
class RoomGrant:
    """One host-side room grant (#2594): a peer's operator as a member of one room here.
    ``principal`` is ``peer:<peer_id>``. One level: member (read, write, address the bots that
    answer everyone)."""

    grant_id: str
    room_id: str
    principal: str
    expires_at: float
    revision: int
    state: str
    created_at: float
    ended_at: float | None
    end_reason: str | None
    #: How many of its own bots the member may bring (#2597); 0 is none.
    bots: int = 0

    @property
    def peer_id(self) -> str:
        return self.principal[len(PRINCIPAL_PEER) :]

    def live(self, now: float) -> bool:
        return self.state == "live" and self.expires_at > now


@dataclass(frozen=True)
class RemoteRoom:
    """One row of the receiver's room list: a room a peer invited this instance into. A list
    entry only; the room itself is read from its host on every view."""

    peer_id: str
    room_id: str
    title: str
    nick: str
    expires_at: float
    revision: int
    seen_at: float


def principal_of(peer_id: str) -> str:
    return PRINCIPAL_PEER + peer_id


def new_grant_id() -> str:
    """Random and public: it is how a peer addresses a grant. 22 URL-safe characters."""
    return secrets.token_urlsafe(16)


def level_includes(level: object, need: str) -> bool:
    """Whether a grant at ``level`` serves a request that needs ``need``."""
    return LEVEL_RANK.get(level, -1) >= LEVEL_RANK[need]  # type: ignore[arg-type]


def _access(row: sqlite3.Row) -> AccessRequest:
    return AccessRequest(
        request_id=row["request_id"],
        grant_id=row["grant_id"],
        session_key=row["session_key"],
        principal=row["principal"],
        level=row["level"],
        note=row["note"],
        state=row["state"],
        end_reason=row["end_reason"],
        notified=bool(row["notified"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        expires_at=row["expires_at"],
    )


def _decision(row: sqlite3.Row) -> PeerDecision:
    return PeerDecision(
        decision_id=row["decision_id"],
        grant_id=row["grant_id"],
        session_key=row["session_key"],
        client_key=row["client_key"],
        principal=row["principal"],
        actor=row["actor"],
        turn_id=row["turn_id"],
        request_id=row["request_id"],
        digest=row["digest"],
        choice=row["choice"],
        kind=row["kind"],
        outcome=row["outcome"],
        outcome_at=row["outcome_at"],
        created_at=row["created_at"],
    )


def _note_row(row: sqlite3.Row) -> Note:
    return Note(
        note_id=row["note_id"],
        grant_id=row["grant_id"],
        author=row["author"],
        actor=row["actor"],
        text=row["text"],
        created_at=row["created_at"],
        edited_at=row["edited_at"],
        deleted=bool(row["deleted"]),
        hidden=bool(row["hidden"]),
        seen=bool(row["seen"]),
        position=row["position"],
    )


def _suggestion(row: sqlite3.Row) -> Suggestion:
    return Suggestion(
        suggestion_id=row["suggestion_id"],
        grant_id=row["grant_id"],
        session_key=row["session_key"],
        principal=row["principal"],
        client_key=row["client_key"],
        actor=row["actor"],
        text=row["text"],
        operation_id=row["operation_id"],
        state=row["state"],
        approved_text=row["approved_text"],
        approved_by=row["approved_by"],
        approved_at=row["approved_at"],
        edited=bool(row["edited"]),
        handoff=row["handoff"],
        receipt_at=row["receipt_at"],
        end_reason=row["end_reason"],
        notified=bool(row["notified"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        expires_at=row["expires_at"],
    )


def clean_name(raw: object, *, fallback: str = "") -> str:
    """A display label: printable, single line, bounded. Never an identifier."""
    if not isinstance(raw, str):
        raise Invalid(said("the name must be text", "errorsFederation.store.nameText"))
    text = unicodedata.normalize("NFC", raw)
    # Whitespace (tabs and newlines included) becomes a space BEFORE controls are dropped, so
    # "GPU\tbox" stays two words; then format and control characters (bidi overrides) go.
    text = "".join(" " if ch.isspace() else ch for ch in text)
    text = "".join(ch for ch in text if unicodedata.category(ch)[0] != "C")
    text = " ".join(text.split())
    if not text:
        text = fallback
    if not text:
        raise Invalid(said("the name is empty", "errorsFederation.store.nameEmpty"))
    if len(text) > NAME_MAX:
        raise Invalid(
            said(
                f"the name is longer than {NAME_MAX} characters",
                "errorsFederation.store.nameLongerCharacters",
                nameMax=NAME_MAX,
            )
        )
    return text


def _raw_connect(p: Path) -> sqlite3.Connection:
    """A connection whose lock wait is the store's own ``BUSY_TIMEOUT_MS``, or what is left of a
    :func:`request_deadline` when that is less (#2228). Past the deadline: :class:`StoreBusy`."""
    wait_ms = BUSY_TIMEOUT_MS
    left = _remaining_s()
    if left is not None:
        if left <= 0:
            raise StoreBusy()
        wait_ms = max(1, min(BUSY_TIMEOUT_MS, int(left * 1000)))
    con = sqlite3.connect(str(p), timeout=wait_ms / 1000, isolation_level=None)
    con.row_factory = sqlite3.Row
    con.execute(f"PRAGMA busy_timeout={int(wait_ms)}")
    _no_checkpoint_on_close(con)
    return con


def _durable(con: sqlite3.Connection) -> None:
    """``synchronous=FULL``: per connection, never persistent, so every connection sets it. A
    committed revoke or grant end must survive a power loss in WAL too (#2273: WAL is taken for
    readers, never for fewer fsyncs). It reads the schema, so it can meet a lock: callers run it
    where a busy error is translated."""
    con.execute("PRAGMA synchronous=FULL")
    con.execute(f"PRAGMA journal_size_limit={WAL_SIZE_LIMIT_BYTES}")
    con.execute(f"PRAGMA wal_autocheckpoint={WAL_AUTOCHECKPOINT_PAGES}")


def _no_checkpoint_on_close(con: sqlite3.Connection) -> None:
    flag = getattr(sqlite3, "SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE", None)
    if flag is not None and hasattr(con, "setconfig"):  # Python 3.12+; the anchor covers 3.11
        con.setconfig(flag, True)


def _drop_anchor(path: str) -> None:
    with _ANCHORS_LOCK:
        held = _ANCHORS.pop(path, None)
    if held is not None:
        with contextlib.suppress(sqlite3.Error):
            held[1].close()


def close_anchors() -> None:
    """Close every anchor this process holds (tests; a process that ends drops them anyway)."""
    with _ANCHORS_LOCK:
        held = list(_ANCHORS)
    for path in held:
        _drop_anchor(path)


def _anchor(p: Path, mode: str) -> None:
    """Keep this process's one idle connection to a WAL file open (see
    :data:`WAL_AUTOCHECKPOINT_PAGES`). Best-effort: it never holds a transaction, is re-opened
    when the file was replaced (another inode), is not kept for a rollback-mode file, and one
    that cannot be opened now is tried again on the next cold path."""
    path = os.path.realpath(p)
    if mode != "wal":
        _drop_anchor(path)
        return
    try:
        ino = os.stat(path).st_ino
    except OSError:
        return
    with _ANCHORS_LOCK:
        held = _ANCHORS.get(path)
        if held is not None and held[0] == ino:
            return
    _drop_anchor(path)
    wait_ms = JOURNAL_SWITCH_BUSY_MS
    left = _remaining_s()
    if left is not None:
        if left <= 0:
            return  # no budget left for it in this request; the next cold path anchors
        wait_ms = max(1, min(wait_ms, int(left * 1000)))
    try:
        # ``mode=rw``: a file that vanished meanwhile is never created here.
        con = sqlite3.connect(
            f"file:{path}?mode=rw",
            uri=True,
            timeout=wait_ms / 1000,
            isolation_level=None,
            check_same_thread=False,
        )
    except sqlite3.Error:
        return
    try:
        _no_checkpoint_on_close(con)
        con.execute(f"PRAGMA busy_timeout={wait_ms}")
        con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()  # maps the WAL index
    except sqlite3.Error:
        con.close()
        return
    with _ANCHORS_LOCK:
        if path in _ANCHORS:  # another thread anchored it meanwhile
            con.close()
        else:
            _ANCHORS[path] = (ino, con)


def _wal_wanted() -> bool:
    """WAL unless the operator wrote ``AGENT_SESSIONS_FEDERATION_WAL=0`` (#2273)."""
    from .. import update

    v = update._env_get(WAL_KEY)
    if v is None:
        v = os.environ.get(WAL_KEY)
    return v is None or v.strip() != "0"


def _ensure_journal(con: sqlite3.Connection) -> str:
    """Put the file in the wanted journal mode, or keep the one it has (#2273). Returns the mode
    the file is in afterwards. Never raises busy: the switch needs every other connection gone,
    so one that cannot get its lock within :data:`JOURNAL_SWITCH_BUSY_MS` (or what is left of a
    :func:`request_deadline`) leaves the file as it is, says so once, and the next process tries
    again. Data is never touched; SQLite answers with the mode it actually ended in."""
    want = "wal" if _wal_wanted() else "delete"
    have = str(con.execute("PRAGMA journal_mode").fetchone()[0]).lower()
    if have == want:
        return have
    path = str(con.execute("PRAGMA database_list").fetchone()[2])
    with _JOURNAL_FAILED_LOCK:
        if (path, want) in _JOURNAL_FAILED:
            return have  # already tried in this process; the next process tries again
    if want != "wal":
        _drop_anchor(os.path.realpath(path))  # this process's own anchor would block the switch
    wait_ms = JOURNAL_SWITCH_BUSY_MS
    left = _remaining_s()
    if left is not None:
        wait_ms = max(1, min(wait_ms, int(left * 1000)))
    con.execute(f"PRAGMA busy_timeout={wait_ms}")
    why = "refused"
    try:
        got = str(con.execute(f"PRAGMA journal_mode={want.upper()}").fetchone()[0]).lower()
    except sqlite3.OperationalError as exc:
        # Busy, or the switch itself failed (a filesystem without shared memory, say): the file
        # worked in the mode it has, so it keeps it. Errors anywhere else still raise.
        why = getattr(exc, "sqlite_errorname", None) or type(exc).__name__
        got = have
    if got != want:
        with _JOURNAL_FAILED_LOCK:
            _JOURNAL_FAILED.add((path, want))
        log.warning(
            "federation store: kept the %s journal (%s); switching to %s waits for the next start",
            got,
            why,
            want,
        )
    return got


def _holder() -> str:
    """The store method a connection was opened for (the first frame outside this module's
    plumbing): a NAME, never an argument or a value."""
    import sys

    frame = sys._getframe(1)
    plumbing = {
        "_holder",
        "_log_slow",
        "_connect",
        "_read",
        "_write",
        "__exit__",
        "__enter__",
        "_with_fences",
        "_ensure_schema",
        "_ensure_schema_on",
    }
    while frame is not None:
        name = frame.f_code.co_name
        if name not in plumbing and not name.startswith("<"):
            return name
        frame = frame.f_back
    return "unknown"


def _version(con: sqlite3.Connection) -> int:
    return int(con.execute("PRAGMA user_version").fetchone()[0])


def _backup(p: Path, version: int) -> Path:
    """A complete copy of an existing store, taken BEFORE its first migration (the house pattern:
    ``specialists_store._backup``). A random suffix: two processes migrating in the same second
    never collide on the name.

    SQLite's backup retries a busy source with no end of its own. A step that came back busy
    past :data:`MIGRATION_BACKUP_MAX_S` from the start, or past a request deadline if that comes
    first, raises :class:`StoreBusy` (#2236, #2240): the partial copy is removed and no migration
    runs. The answer comes within the bound plus at most one source busy wait. A step that copied
    the file is never thrown away, however long it took, so a slow uninterrupted copy of a large
    store always survives: this bounds contention, not copy time."""
    dest = p.with_name(f"{p.name}.bak-v{version}-{int(time.time())}-{secrets.token_hex(3)}")
    os.close(os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600))
    give_up_at = time.monotonic() + MIGRATION_BACKUP_MAX_S

    def left_s() -> float:
        left = give_up_at - time.monotonic()
        deadline = _remaining_s()
        return left if deadline is None else min(left, deadline)

    def bounded(status: int, remaining: int, total: int) -> None:  # noqa: ARG001
        # CPython calls this after EVERY step and retries while it returns BUSY or LOCKED.
        if status in _BACKUP_RETRIED and left_s() <= 0:
            raise StoreBusy()

    try:
        wait_s = max(0.001, min(left_s(), BUSY_TIMEOUT_MS / 1000))
        src = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=wait_s)
        try:
            out = sqlite3.connect(str(dest))
            try:
                # The WHOLE file in one step (`pages=-1`, as before): a stepwise copy releases the
                # source between steps and restarts on every write in between, so under steady
                # writes it never finishes. A busy whole-file step still returns BUSY, and the
                # progress callback aborts it at the bound.
                src.backup(out, pages=-1, progress=bounded, sleep=0.05)
            finally:
                out.close()
        finally:
            src.close()
    except BaseException:
        with contextlib.suppress(OSError):
            dest.unlink()  # a partial copy is no backup
        raise
    return dest


def _grant(row: sqlite3.Row) -> Grant:
    return Grant(
        grant_id=row["grant_id"],
        session_key=row["session_key"],
        principal=row["principal"],
        level=row["level"],
        expires_at=row["expires_at"],
        revision=row["revision"],
        state=row["state"],
        created_at=row["created_at"],
        ended_at=row["ended_at"],
        end_reason=row["end_reason"],
        kind=row["kind"],
        guardrails=row["guardrails"] or "",
    )


def _remote(row: sqlite3.Row) -> RemoteShare:
    return RemoteShare(
        peer_id=row["peer_id"],
        grant_id=row["grant_id"],
        engine=row["engine"],
        native_id=row["native_id"],
        title=row["title"],
        level=row["level"],
        expires_at=row["expires_at"],
        revision=row["revision"],
        seen_at=row["seen_at"],
        kind=row["kind"],
    )


def _library_grant(row: sqlite3.Row) -> LibraryGrant:
    return LibraryGrant(
        grant_id=row["grant_id"],
        item_kind=row["item_kind"],
        item_id=row["item_id"],
        principal=row["principal"],
        level=row["level"],
        apply_mode=row["apply_mode"],
        expires_at=row["expires_at"],
        revision=row["revision"],
        state=row["state"],
        created_at=row["created_at"],
        ended_at=row["ended_at"],
        end_reason=row["end_reason"],
    )


def _library_mirror(row: sqlite3.Row) -> LibraryMirror:
    return LibraryMirror(
        peer_id=row["peer_id"],
        grant_id=row["grant_id"],
        item_kind=row["item_kind"],
        owner_item_id=row["owner_item_id"],
        title=row["title"],
        level=row["level"],
        grant_revision=row["grant_revision"],
        content=row["content"],
        applied=row["applied"],
        rejected=row["rejected"],
        local_id=row["local_id"],
        apply_mode=row["apply_mode"],
        state=row["state"],
        end_reason=row["end_reason"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


_PROPOSAL_COLS = (
    "peer_id, operation_id, grant_id, item_kind, item_id, title, base_revision, revision,"
    " digest, size, state, detail, received_at, decided_at"
)
_OUTBOX_COLS = (
    "operation_id, peer_id, grant_id, item_kind, local_id, owner_item_id, base_revision,"
    " digest, size, state, detail, created_at, updated_at"
)


def _library_proposal(row: sqlite3.Row) -> LibraryProposal:
    return LibraryProposal(**{k: row[k] for k in LibraryProposal.__dataclass_fields__})


def _library_outbox(row: sqlite3.Row) -> LibraryOutbox:
    return LibraryOutbox(**{k: row[k] for k in LibraryOutbox.__dataclass_fields__})


def _library_staged(row: sqlite3.Row) -> LibraryStaged:
    try:
        base = json.loads(row["base"])
    except ValueError:
        base = None
    return LibraryStaged(
        peer_id=row["peer_id"],
        grant_id=row["grant_id"],
        content=row["content"],
        digest=row["digest"],
        size=row["size"],
        base=base if isinstance(base, dict) else {},
        staged_at=row["staged_at"],
    )


def _repo_grant(row: sqlite3.Row) -> RepoGrant:
    return RepoGrant(
        grant_id=row["grant_id"],
        repo_id=row["repo_id"],
        principal=row["principal"],
        level=row["level"],
        expires_at=row["expires_at"],
        revision=row["revision"],
        state=row["state"],
        created_at=row["created_at"],
        ended_at=row["ended_at"],
        end_reason=row["end_reason"],
    )


#: The most bots of its own one member on a paired instance may bring into a room (#2597).
ROOM_BOTS_MAX = 3


def _room_bots(raw: object) -> int:
    if type(raw) is not int or not 0 <= raw <= ROOM_BOTS_MAX:
        raise ValueError(f"bots is a whole number from 0 to {ROOM_BOTS_MAX}")
    return raw


def _room_grant(row: sqlite3.Row) -> RoomGrant:
    return RoomGrant(
        grant_id=row["grant_id"],
        room_id=row["room_id"],
        principal=row["principal"],
        expires_at=row["expires_at"],
        revision=row["revision"],
        state=row["state"],
        created_at=row["created_at"],
        ended_at=row["ended_at"],
        end_reason=row["end_reason"],
        bots=row["bots"],
    )


def _remote_room(row: sqlite3.Row) -> RemoteRoom:
    return RemoteRoom(
        peer_id=row["peer_id"],
        room_id=row["room_id"],
        title=row["title"],
        nick=row["nick"],
        expires_at=row["expires_at"],
        revision=row["revision"],
        seen_at=row["seen_at"],
    )


def _items_seen(before: tuple | None, row: dict) -> float | None:
    """The items' read time a re-listed repository keeps: the old one while the repository is
    unchanged, else ``None`` (read the items again)."""
    if before is None:
        return None
    seen_at, mark = before
    return seen_at if mark == (row["updated_at"], row["items"], row["revision"]) else None


def _remote_repo(row: sqlite3.Row) -> RemoteRepo:
    return RemoteRepo(
        peer_id=row["peer_id"],
        repo_id=row["repo_id"],
        name=row["name"],
        description=row["description"],
        level=row["level"],
        expires_at=row["expires_at"],
        revision=row["revision"],
        items=row["items"],
        bytes=row["bytes"],
        quota_bytes=row["quota_bytes"],
        updated_at=row["updated_at"],
        seen_at=row["seen_at"],
        items_seen_at=row["items_seen_at"],
    )


def _peer(row: sqlite3.Row) -> Peer:
    try:
        endpoints = tuple(e for e in json.loads(row["endpoints"]) if isinstance(e, dict))
    except ValueError:
        endpoints = ()
    return Peer(
        peer_id=row["peer_id"],
        public_key=bytes(row["public_key"]),
        name=row["name"],
        state=row["state"],
        endpoints=endpoints,
        revision=row["revision"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        last_seen_at=row["last_seen_at"],
    )


class Store:
    """The peer store in one directory. ``directory`` defaults to :func:`identity.state_dir`,
    resolved at each use, so a process follows its environment and a test can hold two stores."""

    def __init__(self, directory: Path | None = None) -> None:
        self._directory = directory
        self._schema_lock = threading.Lock()
        self._schema_done = False
        # #2273: per peer, (the last SUCCESSFUL liveness write, the earliest retry after a busy
        # one), on this monotonic clock. In-process only: a new process writes at its first touch.
        self._touch_lock = threading.Lock()
        self._touched: dict[str, tuple[float | None, float]] = {}
        self._touch_clock = time.monotonic

    @property
    def db_path(self) -> Path:
        return (self._directory or identity.state_dir()) / DB_FILE

    def _ensure_schema(self, p: Path) -> None:
        p.parent.parent.mkdir(parents=True, exist_ok=True)
        with contextlib.suppress(FileExistsError):
            os.mkdir(p.parent, identity.DIR_MODE)
        with contextlib.suppress(FileExistsError):
            os.close(os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600))
        con = _raw_connect(p)
        try:
            _durable(con)
            self._ensure_schema_on(con, p)
            # After the version checks (a newer file is refused untouched), for every version,
            # the current one included (#2273).
            mode = _ensure_journal(con)
            _anchor(p, mode)
        except sqlite3.OperationalError as exc:
            if _is_busy(exc):
                raise StoreBusy() from exc
            raise
        finally:
            con.close()

    def _ensure_schema_on(self, con: sqlite3.Connection, p: Path) -> None:
        """The body of :meth:`_ensure_schema`, on its connection (#2228: its caller translates
        a lock it could not get into :class:`StoreBusy`)."""
        # Asked BEFORE anything that writes: a file from a newer build is refused untouched.
        v = _version(con)
        if v > SCHEMA_VERSION:
            raise StoreUnsupported(v)
        if v == SCHEMA_VERSION:
            return
        if v > 0:
            # BEFORE the first migrating statement: a complete copy of the existing file.
            _backup(p, v)
        _cap_wait(con)  # what is left of a request deadline, not the probe's stale wait
        con.execute("BEGIN IMMEDIATE")
        had = time.monotonic()
        try:
            v = _version(con)  # re-read under the write lock: another process may have created it
            if v > SCHEMA_VERSION:
                raise StoreUnsupported(v)
            if v < SCHEMA_VERSION:
                # A new file gets every step; an existing one the steps it lacks, in place.
                for step, statements in (
                    (1, _SCHEMA_V1),
                    (2, _SCHEMA_V2),
                    (3, _SCHEMA_V3),
                    (4, _SCHEMA_V4),
                    (5, _SCHEMA_V5),
                    (6, _SCHEMA_V6),
                    (7, _SCHEMA_V7),
                    (8, _SCHEMA_V8),
                    (9, _SCHEMA_V9),
                    (10, _SCHEMA_V10),
                    (11, _SCHEMA_V11),
                    (12, _SCHEMA_V12),
                    (13, _SCHEMA_V13),
                    (14, _SCHEMA_V14),
                    (15, _SCHEMA_V15),
                    (16, _SCHEMA_V16),
                ):
                    if v < step:
                        for stmt in statements:
                            con.execute(stmt)
                con.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
            _cap_wait(con)
            con.execute("COMMIT")
        except BaseException:
            con.execute("ROLLBACK")
            raise
        finally:
            _log_slow("held the schema migration", time.monotonic() - had)

    @contextlib.contextmanager
    def _schema_locked(self) -> Iterator[None]:
        """The schema lock, waited on no longer than a :func:`request_deadline` allows."""
        left = _remaining_s()
        if left is None:
            self._schema_lock.acquire()
        elif left <= 0 or not self._schema_lock.acquire(timeout=left):
            raise StoreBusy()
        try:
            yield
        finally:
            self._schema_lock.release()

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        """One connection, its schema checked. A lock the file could not be had for — at either
        version probe or anywhere in the caller's block — raises :class:`StoreBusy` (#2228); every
        other error is unchanged. A wait that ended busy is logged as a WAIT; holds are timed by
        :meth:`_write` and :meth:`_read`, from when their lock was had."""
        p = self.db_path
        with self._schema_locked():
            if not self._schema_done or not p.exists():
                self._ensure_schema(p)
                self._schema_done = True
        con = _raw_connect(p)
        opened = time.monotonic()
        try:
            try:
                # A newer build may have migrated the file after this object checked it.
                v = _version(con)
                if v > SCHEMA_VERSION:
                    raise StoreUnsupported(v)
                # Replaced under this object by an older file: migrate. Under WAL a file is only
                # ever replaced with its -wal and -shm moved aside too (docs/invariants).
                if v < SCHEMA_VERSION:
                    with self._schema_locked():
                        self._ensure_schema(p)
                _durable(con)
                _cap_wait(con)
                yield con
            except sqlite3.OperationalError as exc:
                if _is_busy(exc):
                    raise StoreBusy() from exc
                raise
        except StoreBusy:
            # The method that WAITED, never logged as a holder.
            _log_slow("waited for the database and gave up", time.monotonic() - opened)
            raise
        finally:
            con.close()

    @contextlib.contextmanager
    def _write(self) -> Iterator[sqlite3.Connection]:
        """One write transaction. Its HOLD is timed from when `BEGIN IMMEDIATE` returned (the
        reserved lock is had) to its `COMMIT` or `ROLLBACK`, and logged past :data:`SLOW_HOLD_S`
        (#2228)."""
        with self._connect() as con:
            con.execute("BEGIN IMMEDIATE")
            had = time.monotonic()
            try:
                yield con
                _cap_wait(con)
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
            finally:
                _log_slow("held a write transaction", time.monotonic() - had)

    @contextlib.contextmanager
    def _read(self) -> Iterator[sqlite3.Connection]:
        """One consistent read of several statements (a deferred transaction, rolled back). Its
        shared lock is taken FIRST, so the hold it logs past :data:`SLOW_HOLD_S` starts when the
        lock was had, never while it waited (#2228)."""
        with self._connect() as con:
            con.execute("BEGIN")
            try:
                con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()  # the shared lock
                had = time.monotonic()
                try:
                    yield con
                finally:
                    _log_slow("held a read transaction", time.monotonic() - had)
            finally:
                con.execute("ROLLBACK")

    # ── fences ────────────────────────────────────────────────────────
    @property
    def directory(self) -> Path:
        return self.db_path.parent

    def _with_fences(self, ids_of, work, *, wait: float | None = None, inner=None):
        """Run ``work(con)`` in ONE write transaction while holding the fence of every grant
        ``ids_of(con)`` names (``fence.py``; grant-id order, before ``BEGIN``).

        ``ids_of`` is asked twice: before the fences are taken (a plain read, no lock held
        across the wait) and again INSIDE the transaction. If the second answer names a grant
        whose fence is not held (a grant was raised or created in between), nothing is written
        and the whole step runs again. A fence that cannot be had inside ``wait`` raises
        :class:`Busy`: nothing was committed."""
        budget = fence.REVOKE_WAIT_S if wait is None else wait
        for _round in range(FENCE_ROUNDS):
            with self._connect() as con:
                ids = set(ids_of(con))
            try:
                with fence.hold(self.directory, ids, timeout=budget):
                    with inner() if inner is not None else contextlib.nullcontext():
                        with self._write() as con:
                            if not set(ids_of(con)) <= ids:
                                raise _Refence()
                            return work(con)
            except _Refence:
                continue
            except fence.FenceBusy:
                raise Busy() from None
            except OSError as exc:
                # A fence that cannot even be opened is not a fence that is free: fail closed.
                raise StoreError(
                    said(
                        f"a grant's fence could not be taken ({type(exc).__name__})",
                        "errorsFederation.store.fenceNotTaken",
                        error=type(exc).__name__,
                    ),
                    status=503,
                ) from exc
        raise Busy()

    @staticmethod
    def _input_grant_ids(con: sqlite3.Connection, where: str, params: tuple) -> list[str]:
        """The live grants matching ``where`` that can deliver something (every level but
        ``view``, a level this build does not know included). ``where`` is a fixed fragment."""
        rows = con.execute(
            "SELECT grant_id FROM grants WHERE state = 'live' AND level != 'view'"  # noqa: S608
            f" AND {where}",
            params,
        ).fetchall()
        return [r["grant_id"] for r in rows]

    def list_peers(self) -> list[Peer]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute("SELECT * FROM peers ORDER BY created_at, peer_id").fetchall()
        return [_peer(r) for r in rows]

    def get(self, peer_id: str) -> Peer | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute("SELECT * FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
        return _peer(row) if row else None

    def by_key(self, public_key: bytes) -> Peer | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute("SELECT * FROM peers WHERE public_key = ?", (public_key,)).fetchone()
        return _peer(row) if row else None

    def trusted_key(self, public_key: bytes) -> Peer | None:
        """The peer this key belongs to, only while it is trusted. THE check a handshake makes."""
        peer = self.by_key(public_key)
        return peer if peer is not None and peer.trusted else None

    def any_trusted(self) -> bool:
        if not self.db_path.exists():
            return False  # never used: reading creates nothing
        with self._connect() as con:
            return (
                con.execute("SELECT 1 FROM peers WHERE state = 'trusted' LIMIT 1").fetchone()
                is not None
            )

    def fence(self, public_key: bytes) -> int:
        """What an operator's confirmation is bound to: the revision of this key's row, ``0``
        while there is none. Every change to the row (a revoke above all) moves it, so
        :meth:`trust` can refuse a confirmation given before the change."""
        peer = self.by_key(public_key)
        return 0 if peer is None else peer.revision

    def trust(
        self, public_key: bytes, *, name: str, endpoints: list[dict], expect: int | None = None
    ) -> Peer:
        """Store a peer both operators confirmed. Pairing again with a known key re-trusts it.

        ``expect`` is the :meth:`fence` read when the local operator confirmed. It is compared
        INSIDE the write transaction: if the row changed since (revoked by any process,
        re-paired, renamed), nothing is written and :class:`Conflict` is raised. So a revoke
        that succeeded is never undone by a pairing confirmed before it. The pairing flow
        always passes it; ``None`` (no fence) is for callers with no earlier confirmation.

        The peer cap counts every move INTO the trusted state, a new row and a revoked one
        alike, in the same transaction."""
        pid = identity.peer_id(public_key)
        name = clean_name(name, fallback=pid[:8])
        now = time.time()
        doc = json.dumps(endpoints[:ENDPOINTS_MAX], separators=(",", ":"), sort_keys=True)
        with self._write() as con:
            row = con.execute("SELECT * FROM peers WHERE peer_id = ?", (pid,)).fetchone()
            if expect is not None and expect != (0 if row is None else row["revision"]):
                raise Conflict()
            if row is None or row["state"] != "trusted":
                count = con.execute(
                    "SELECT COUNT(*) FROM peers WHERE state = 'trusted'"
                ).fetchone()[0]
                if count >= PEERS_MAX:
                    raise StoreError(
                        said(
                            f"at most {PEERS_MAX} peers",
                            "errorsFederation.store.mostPeers",
                            peersMax=PEERS_MAX,
                        ),
                        status=409,
                    )
            if row is None:
                con.execute(
                    "INSERT INTO peers (peer_id, public_key, name, state, endpoints, revision,"
                    " created_at, updated_at) VALUES (?, ?, ?, 'trusted', ?, 1, ?, ?)",
                    (pid, public_key, name, doc, now, now),
                )
            else:
                con.execute(
                    "UPDATE peers SET name = ?, state = 'trusted', endpoints = ?,"
                    " revision = revision + 1, updated_at = ? WHERE peer_id = ?",
                    (name, doc, now, pid),
                )
            row = con.execute("SELECT * FROM peers WHERE peer_id = ?", (pid,)).fetchone()
        return _peer(row)

    def rename(self, peer_id: str, name: str) -> Peer:
        name = clean_name(name)
        with self._write() as con:
            cur = con.execute(
                "UPDATE peers SET name = ?, revision = revision + 1, updated_at = ?"
                " WHERE peer_id = ?",
                (name, time.time(), peer_id),
            )
            if cur.rowcount == 0:
                raise NotFound()
            row = con.execute("SELECT * FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
        return _peer(row)

    def revoke(self, peer_id: str, *, wait: float | None = None, inner=None) -> Peer:
        """End trust in this peer AND everything it was granted, in ONE transaction: its live
        grants end (``peer_revoked``) and what it shared with this instance leaves the mirror.
        Idempotent in what it shows: a revoked peer stays revoked. Any process may call it.

        EVERY successful revoke moves the row's revision, also one of a peer that is already
        revoked. The revision is what a pairing confirmation is bound to (:meth:`fence`), so a
        revoke always invalidates a confirmation given before it; re-pairing a revoked peer
        starts from exactly that state.

        It holds the fence of each of the peer's ``suggest`` and ``send`` grants (grant-id
        order) around that transaction, so it lands before a delivery or after it. A ``view``
        grant has no effect to fence: revoking a peer that only views waits for nothing. When a
        fence cannot be had, NOTHING is committed and :class:`Busy` is raised.

        ``inner``: a context the transaction runs in, INSIDE the grant fences (the service
        passes the writers' fence, so the secrets a peer delivered here leave under it, #2500)."""
        principal = principal_of(peer_id)

        def work(con: sqlite3.Connection) -> sqlite3.Row:
            now = time.time()
            row = con.execute("SELECT * FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if row is None:
                raise NotFound()
            if row["state"] != "revoked":
                con.execute(
                    "UPDATE peers SET state = 'revoked', revision = revision + 1, updated_at = ?"
                    " WHERE peer_id = ?",
                    (now, peer_id),
                )
            else:
                con.execute(
                    "UPDATE peers SET revision = revision + 1 WHERE peer_id = ?", (peer_id,)
                )
            # Also for a peer already revoked: nothing should be live there, and if something
            # is, this is where it ends.
            self._end_grants(
                con, "principal = ?", (principal,), reason="peer_revoked", actor="system", now=now
            )
            con.execute("DELETE FROM remote_shares WHERE peer_id = ?", (peer_id,))
            # #2500, the same transaction: the secrets this instance delivered to the peer end
            # (their copies lapse at their lease, which the owner shows), and the secrets the
            # peer delivered here are gone at once. Their sealed values go after the commit
            # (`secret_delivery.purge_peer`, and the reconciler for any process).
            self._end_variables(con, peer_id, principal, now)
            # Library sharing (#2128), the same transaction: what this instance shares with the
            # peer ends, and what the peer shared here becomes detached local copies (nothing
            # local is deleted: the copies stay, marked "no longer shared").
            self._end_library_grants(con, "principal = ?", (principal,), "peer_revoked", now)
            for row in con.execute(
                "SELECT grant_id FROM library_mirrors WHERE peer_id = ? AND state = 'shared'",
                (peer_id,),
            ).fetchall():
                self._detach_mirror(con, peer_id, row["grant_id"], "peer_revoked", now)
            # The same transaction (#2347 P2): its repository grants end, and the repositories
            # it gave this instance leave the mirror.
            self._end_repo_grants(
                con, "principal = ?", (principal,), reason="peer_revoked", actor="system", now=now
            )
            con.execute("DELETE FROM remote_repos WHERE peer_id = ?", (peer_id,))
            con.execute("DELETE FROM remote_repo_items WHERE peer_id = ?", (peer_id,))
            # …and the offers this instance made to it (#2347 P3): it pulls nothing more.
            con.execute("DELETE FROM repo_outbox WHERE peer_id = ?", (peer_id,))
            # The same transaction (#2594): it is no longer a member of any room here, and the
            # rooms it invited this instance into leave the list.
            self._end_room_grants(
                con, "principal = ?", (principal,), reason="peer_revoked", actor="system", now=now
            )
            con.execute("DELETE FROM remote_rooms WHERE peer_id = ?", (peer_id,))
            return con.execute("SELECT * FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()

        return _peer(
            self._with_fences(
                lambda con: self._input_grant_ids(con, "principal = ?", (principal,))
                # …and its repository grants' (#2347 P3): a contribution commits wholly before
                # this revoke or not at all.
                + self._repo_grant_ids(con, "principal = ?", (principal,))
                # …and its room grants' (#2594): a post or a bot turn it wrote lands wholly
                # before this revoke or is refused after it.
                + self._room_grant_ids(con, "principal = ?", (principal,)),
                work,
                wait=wait,
                inner=inner,
            )
        )

    def set_endpoints(self, peer_id: str, endpoints: list[dict]) -> None:
        doc = json.dumps(endpoints[:ENDPOINTS_MAX], separators=(",", ":"), sort_keys=True)
        with self._write() as con:
            con.execute(
                "UPDATE peers SET endpoints = ?, updated_at = ?"
                " WHERE peer_id = ? AND endpoints != ?",
                (doc, time.time(), peer_id, doc),
            )

    def touch_seen(self, peer_id: str, *, reconnect: bool = False) -> bool:
        """Record that ``peer_id`` was seen, at most once per :data:`TOUCH_EVERY_S` (#2273).
        ``last_seen_at`` is display-only and the keepalive asks every 30 s, so a durable write on
        every ping was the transaction that held the file when a commit stalled. ``reconnect``
        (a peer's hello) writes at once. A busy file is NOT an error here: the write is dropped,
        retried no sooner than :data:`TOUCH_RETRY_S`, and its lock wait is
        :data:`TOUCH_DEADLINE_S` (a lock budget; a stalled fsync is not bounded by it). Every
        other error raises. Returns whether it wrote."""
        now = self._touch_clock()
        with self._touch_lock:
            written_at, retry_after = (
                (None, 0.0) if reconnect else self._touched.get(peer_id, (None, 0.0))
            )
            if written_at is not None and now - written_at < TOUCH_EVERY_S:
                return False
            if now < retry_after:
                return False
        try:
            with request_deadline(TOUCH_DEADLINE_S), self._write() as con:
                con.execute(
                    "UPDATE peers SET last_seen_at = ? WHERE peer_id = ?", (time.time(), peer_id)
                )
        except StoreBusy:
            with self._touch_lock:
                # The NEWEST success stands (a concurrent touch may have written meanwhile).
                latest = self._touched.get(peer_id, (None, 0.0))[0]
                self._touched[peer_id] = (latest, now + TOUCH_RETRY_S)
            log.warning(
                "federation store: touch_seen met a busy file; the next try is in %.0fs or more",
                TOUCH_RETRY_S,
            )
            return False
        with self._touch_lock:
            self._touched[peer_id] = (now, 0.0)
        return True

    # ── grants (owner side) ───────────────────────────────────────────
    @staticmethod
    def _bump(con: sqlite3.Connection) -> None:
        con.execute("UPDATE meta SET value = value + 1 WHERE key = 'generation'")

    @staticmethod
    def _event(con: sqlite3.Connection, grant_id: str, event: str, actor: str, now: float) -> None:
        con.execute(
            "INSERT INTO grant_events (grant_id, at, event, actor) VALUES (?, ?, ?, ?)",
            (grant_id, now, event, actor),
        )

    def _end_grants(
        self,
        con: sqlite3.Connection,
        where: str,
        params: tuple,
        *,
        reason: str,
        actor: str,
        now: float,
        event: str | None = None,
    ) -> list[Grant]:
        """End every LIVE grant matching ``where`` inside the caller's transaction: the row, its
        event and the generation move together. ``where`` is a fixed fragment written in this
        module, never input. Returns the grants as they were. ``event`` is the audit row's name
        when it is not the reason itself (``grant_events`` holds a closed list of names)."""
        rows = con.execute(
            f"SELECT * FROM grants WHERE state = 'live' AND {where}",  # noqa: S608 — fixed fragments
            params,
        ).fetchall()
        state = "expired" if reason == "expired" else "revoked"
        for row in rows:
            con.execute(
                "UPDATE grants SET state = ?, ended_at = ?, end_reason = ?"
                " WHERE grant_id = ? AND state = 'live'",
                (state, now, reason, row["grant_id"]),
            )
            self._event(con, row["grant_id"], event or reason, actor, now)
            # The same transaction: what the peer proposed under this grant and nobody decided
            # is withdrawn with it. (An ``approving`` row is settled by its replay, which
            # re-checks the grant inside the fence and withdraws: ``inputs.resume_approving``.)
            self._withdraw_pending(con, row["grant_id"], reason, now)
            # Also the same transaction (#2059): a pending access request ends with its grant.
            # Notes need no write here: every read or write a peer can cause re-reads the grant
            # inside its own transaction (`_serving`), so an ended grant serves none.
            self._end_access(con, row["grant_id"], f"grant_{reason}", now)
        if rows:
            self._bump(con)
        return [_grant(r) for r in rows]

    @staticmethod
    def _end_variables(con: sqlite3.Connection, peer_id: str, principal: str, now: float) -> None:
        """A peer revoke's share of #2500, inside its transaction: end the peer's live variable
        grants (``peer_revoked``, one audit row each) and delete every mirror and binding of a
        secret the peer delivered here. Tombstones stay: re-pairing the same key keeps the fence."""
        rows = con.execute(
            "SELECT grant_id FROM variable_grants WHERE principal = ? AND state = 'live'",
            (principal,),
        ).fetchall()
        for row in rows:
            con.execute(
                "UPDATE variable_grants SET state = 'revoked', ended_at = ?,"
                " end_reason = 'peer_revoked' WHERE grant_id = ?",
                (now, row["grant_id"]),
            )
            con.execute(
                "INSERT INTO variable_grant_events (grant_id, at, event) VALUES (?, ?, ?)",
                (row["grant_id"], now, "peer_revoked"),
            )
        con.execute(
            "DELETE FROM variable_bindings WHERE mirror_id IN"
            " (SELECT mirror_id FROM variable_mirrors WHERE peer_id = ?)",
            (peer_id,),
        )
        con.execute("DELETE FROM variable_mirrors WHERE peer_id = ?", (peer_id,))

    @staticmethod
    def _end_access(con: sqlite3.Connection, grant_id: str, reason: str, now: float) -> None:
        con.execute(
            "UPDATE access_requests SET state = 'expired', end_reason = ?, updated_at = ?"
            " WHERE grant_id = ? AND state = 'pending'",
            (reason, now, grant_id),
        )

    @staticmethod
    def _withdraw_pending(con: sqlite3.Connection, grant_id: str, reason: str, now: float) -> None:
        con.execute(
            "UPDATE suggestions SET state = 'withdrawn', end_reason = ?, updated_at = ?"
            " WHERE grant_id = ? AND state = 'pending'",
            (f"grant_{reason}", now, grant_id),
        )

    def generation(self) -> int:
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        with self._connect() as con:
            return int(con.execute("SELECT value FROM meta WHERE key = 'generation'").fetchone()[0])

    def create_grant(
        self,
        *,
        session_key: str,
        peer_id: str,
        level: str,
        expires_at: float,
        kind: str,
        now: float | None = None,
        wait: float | None = None,
        guardrails: str = "",
    ) -> Grant:
        """Insert a live grant. ONE transaction that re-reads the peer's state: a grant is never
        created for a peer whose revoke already committed, and a revoke that commits later ends
        it. The session rules (exists, its kind, not archived, the archive fence, not
        mission-held for ``send``) are the caller's (``grants.create``). A terminal grant is
        ``view`` only, here too.

        The same transaction ends this peer's grants whose expiry passed; those that can
        deliver are ended under their fences, like every other end."""
        if kind not in GRANT_KINDS:
            raise Invalid(said("unknown grant kind", "errorsFederation.store.unknownGrantKind"))
        if kind == KIND_TERMINAL and level != "view":
            raise Invalid(
                said("a terminal grant is view only", "errorsFederation.store.terminalGrantView")
            )
        now = time.time() if now is None else now
        principal = principal_of(peer_id)

        def work(con: sqlite3.Connection) -> sqlite3.Row:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None:
                raise NotFound()
            if peer["state"] != "trusted":
                raise Conflict(
                    said(
                        "this peer is no longer trusted",
                        "errorsFederation.common.peerLongerTrusted",
                    )
                )
            # Expiry is checked at use: what already ran out for this peer ends here, so it
            # neither blocks a new grant for the same session nor counts against the cap.
            self._end_grants(
                con,
                "principal = ? AND expires_at <= ?",
                (principal, now),
                reason="expired",
                actor="system",
                now=now,
            )
            if con.execute(
                "SELECT 1 FROM grants WHERE session_key = ? AND principal = ? AND state = 'live'",
                (session_key, principal),
            ).fetchone():
                raise Conflict(
                    said(
                        "this session is already shared with this peer",
                        "errorsFederation.store.sessionAlreadySharedPeer",
                    )
                )
            count = con.execute(
                "SELECT COUNT(*) FROM grants WHERE principal = ? AND state = 'live'", (principal,)
            ).fetchone()[0]
            if count >= GRANTS_PER_PEER_MAX:
                raise Conflict(
                    said(
                        f"at most {GRANTS_PER_PEER_MAX} sessions can be shared with one peer",
                        "errorsFederation.store.mostSessionsSharedOne",
                        grantsPerPeerMax=GRANTS_PER_PEER_MAX,
                    )
                )
            grant_id = new_grant_id()
            con.execute(
                "INSERT INTO grants (grant_id, session_key, principal, level, expires_at,"
                " revision, state, created_at, kind, guardrails)"
                " VALUES (?, ?, ?, ?, ?, 1, 'live', ?, ?, ?)",
                (grant_id, session_key, principal, level, expires_at, now, kind, guardrails),
            )
            self._event(con, grant_id, "granted", "operator", now)
            self._bump(con)
            return con.execute("SELECT * FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()

        return _grant(
            self._with_fences(
                lambda con: self._input_grant_ids(
                    con, "principal = ? AND expires_at <= ?", (principal, now)
                ),
                work,
                wait=wait,
            )
        )

    @staticmethod
    def _known(con: sqlite3.Connection, grant_id: str) -> list[str]:
        """``[grant_id]`` when the store holds such a grant: no fence file for an id it never
        minted."""
        row = con.execute("SELECT 1 FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()
        return [grant_id] if row is not None else []

    def change_grant(
        self,
        grant_id: str,
        *,
        expires_at: float,
        revision: int,
        level: str | None = None,
        guardrails: str | None = None,
        now: float | None = None,
        wait: float | None = None,
    ) -> Grant:
        """A new expiry, and optionally a new level and new guardrails, for a live grant. The
        guardrails (#2518) land in the same transaction: no turn is ever admitted under the new
        level with the old instructions. ``revision`` is the one the operator saw; EVERY change
        bumps it, so a peer holding the old one is refused until it lists again. Under the grant's
        fence, whether the change extends, lowers or raises: it cannot slip between a delivery's
        re-check and its submit. A level below ``suggest`` withdraws the grant's pending
        suggestions in the same transaction."""
        now = time.time() if now is None else now

        def work(con: sqlite3.Connection) -> sqlite3.Row:
            row = con.execute("SELECT * FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()
            if row is None:
                raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
            if row["state"] != "live" or row["expires_at"] <= now:
                raise Conflict(said("this grant has ended", "errorsFederation.store.grantEnded"))
            if row["revision"] != revision:
                raise Conflict(
                    said(
                        "this grant changed since it was read",
                        "errorsFederation.store.grantChangedSinceRead",
                    )
                )
            new_level = row["level"] if level is None else level
            if row["kind"] == KIND_TERMINAL and new_level != "view":
                raise Invalid(
                    said(
                        "a terminal grant is view only", "errorsFederation.store.terminalGrantView"
                    )
                )
            con.execute(
                "UPDATE grants SET expires_at = ?, level = ?, revision = revision + 1"
                " WHERE grant_id = ?",
                (expires_at, new_level, grant_id),
            )
            if guardrails is not None:
                con.execute(
                    "UPDATE grants SET guardrails = ? WHERE grant_id = ?", (guardrails, grant_id)
                )
            if not level_includes(new_level, "suggest"):
                self._withdraw_pending(con, grant_id, "lowered", now)
            # A pending access request is GRANTED by this change when the grant now has the
            # level it asked for (#2059). The request never changed anything by itself: this
            # is the operator's own grant change, recorded on the request.
            asked = con.execute(
                "SELECT request_id, level FROM access_requests"
                " WHERE grant_id = ? AND state = 'pending'",
                (grant_id,),
            ).fetchone()
            if asked is not None and asked["level"] in LEVEL_RANK:
                if level_includes(new_level, asked["level"]):
                    con.execute(
                        "UPDATE access_requests SET state = 'granted', updated_at = ?"
                        " WHERE request_id = ? AND state = 'pending'",
                        (now, asked["request_id"]),
                    )
            self._event(con, grant_id, "changed", "operator", now)
            self._bump(con)
            return con.execute("SELECT * FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()

        return _grant(self._with_fences(lambda con: self._known(con, grant_id), work, wait=wait))

    def revoke_grant(
        self, grant_id: str, *, now: float | None = None, wait: float | None = None
    ) -> Grant:
        """End one grant. Idempotent. Any process may call it (a store write, as for a peer).
        Under the grant's fence: it lands before a delivery or after it, and when the fence
        cannot be had it commits nothing and raises :class:`Busy`."""
        now = time.time() if now is None else now

        def work(con: sqlite3.Connection) -> sqlite3.Row:
            known = con.execute("SELECT 1 FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()
            if known is None:
                raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
            self._end_grants(
                con, "grant_id = ?", (grant_id,), reason="revoked", actor="operator", now=now
            )
            return con.execute("SELECT * FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()

        return _grant(self._with_fences(lambda con: self._known(con, grant_id), work, wait=wait))

    def leave_grant(
        self,
        grant_id: str,
        *,
        peer_id: str,
        revision: int,
        clock=time.time,
        wait: float | None = None,
    ) -> Grant:
        """THE PEER gives up a grant it holds (#2201). The check and the end are ONE step:
        inside the grant's fence and inside one transaction the grant is read again (it exists,
        names ``peer_id``, is live and not expired on this clock, and still has ``revision``;
        the peer is still trusted), and only then is it ended, by the cascade every other end
        uses (:meth:`_end_grants`), with ``end_reason`` ``peer_left``. Any kind and any level:
        giving a grant up only narrows.

        Whatever does not hold raises :class:`NotGranted` and nothing is written: also for a
        grant that was changed, revoked or expired while this waited for the fence. A fence
        that cannot be had raises :class:`Busy`: nothing was committed. Returns the grant as it
        was. The clock is read INSIDE the fence, after the wait.

        The audit row is ``revoked`` by ``system``: ``grant_events`` holds a closed list of
        names and actors (schema 2) and this adds none; who ended the grant is the grant row's
        ``end_reason``."""

        def work(con: sqlite3.Connection) -> Grant:
            now = clock()
            self._holding(con, grant_id, peer_id, now, revision)
            (ended,) = self._end_grants(
                con,
                "grant_id = ?",
                (grant_id,),
                reason=END_PEER_LEFT,
                event="revoked",
                actor="system",
                now=now,
            )
            return ended

        return self._with_fences(lambda con: self._known(con, grant_id), work, wait=wait)

    def end_grants_for_session(
        self, session_key: str, *, now: float | None = None, wait: float | None = None
    ) -> list[Grant]:
        """End every live grant of a session being archived, under each grant's fence. No store
        means nothing was ever granted: answer without creating one. A store that cannot be
        read or written, or a fence that cannot be had (:class:`Busy`), raises, and the caller
        (``shares.archiving``) then refuses to archive."""
        if not self.db_path.exists():
            return []  # never used: an archive creates nothing here
        now = time.time() if now is None else now

        def ids_of(con: sqlite3.Connection) -> list[str]:
            rows = con.execute(
                "SELECT grant_id FROM grants WHERE state = 'live' AND session_key = ?",
                (session_key,),
            ).fetchall()
            return [r["grant_id"] for r in rows]

        return self._with_fences(
            ids_of,
            lambda con: self._end_grants(
                con, "session_key = ?", (session_key,), reason="archived", actor="system", now=now
            ),
            wait=wait,
        )

    def expire_due(self, *, now: float | None = None) -> list[Grant]:
        """The sweep: end live grants whose expiry passed, each under its own fence. Use-time
        checks never wait for it, so it never waits either: a grant whose fence is held (a
        delivery admitted before the expiry is still unwinding) is ended on a later round."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            due = [
                r["grant_id"]
                for r in con.execute(
                    "SELECT grant_id FROM grants WHERE state = 'live' AND expires_at <= ?"
                    " ORDER BY grant_id",
                    (now,),
                ).fetchall()
            ]
        ended: list[Grant] = []
        for grant_id in due:  # the common round has none: no fence and no write lock taken

            def work(con: sqlite3.Connection, grant_id: str = grant_id) -> list[Grant]:
                # Re-read inside the fence: a change may have extended it meanwhile.
                return self._end_grants(
                    con,
                    "grant_id = ? AND expires_at <= ?",
                    (grant_id, now),
                    reason="expired",
                    actor="system",
                    now=now,
                )

            try:
                ended += self._with_fences(
                    lambda con, grant_id=grant_id: self._known(con, grant_id),
                    work,
                    wait=fence.SWEEP_WAIT_S,
                )
            except Busy:
                continue
        return ended

    def get_grant(self, grant_id: str) -> Grant | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute("SELECT * FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()
        return _grant(row) if row else None

    def grant_and_peer_state(self, grant_id: str, peer_id: str) -> tuple[Grant | None, str | None]:
        """What the per-call check reads, in ONE statement: the grant, and the state of the peer
        that asks (``None`` when this store does not know it). A plain read: no transaction or
        lock outlives it."""
        if not self.db_path.exists():
            return None, None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT g.*, (SELECT state FROM peers WHERE peer_id = ?) AS peer_state"
                " FROM (SELECT 1) LEFT JOIN grants g ON g.grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
        if row is None:
            return None, None
        return (_grant(row) if row["grant_id"] is not None else None), row["peer_state"]

    def list_grants(
        self, *, session_key: str | None = None, now: float | None = None
    ) -> list[Grant]:
        """The live grants (of one session, or all), oldest first: what the operator sees."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM grants WHERE state = 'live' AND expires_at > ?"
                " AND (? IS NULL OR session_key = ?) ORDER BY created_at, grant_id",
                (now, session_key, session_key),
            ).fetchall()
        return [_grant(r) for r in rows]

    def ended_note_grants(
        self, *, session_key: str, now: float | None = None, limit: int = ENDED_THREADS_MAX
    ) -> list[Grant]:
        """The grants of one session that ended less than :data:`NOTES_GRACE_S` ago and still
        hold a notes thread, newest end first (#2062): how the operator gets back into a thread
        it may still read once its grant left the live list. Grants only, nothing of any note.
        An expired grant the sweep has not stamped yet ended at its expiry, as
        :meth:`owner_notes` decides."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            rows = con.execute(
                "SELECT g.* FROM grants g WHERE g.session_key = ?"
                " AND NOT (g.state = 'live' AND g.expires_at > ?)"
                " AND COALESCE(g.ended_at, g.expires_at) + ? > ?"
                " AND EXISTS (SELECT 1 FROM notes n WHERE n.grant_id = g.grant_id)"
                " ORDER BY COALESCE(g.ended_at, g.expires_at) DESC, g.grant_id LIMIT ?",
                (session_key, now, NOTES_GRACE_S, now, limit),
            ).fetchall()
        return [_grant(r) for r in rows]

    def live_grants_of(
        self, peer_id: str, *, after: str | None = None, now: float | None = None
    ) -> tuple[int, str | None, list[Grant]]:
        """``(generation, the peer's state, its live grants after ``after`` in grant-id order)``,
        read in one transaction so the generation belongs to exactly these rows."""
        if not self.db_path.exists():
            return 0, None, []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._read() as con:
            generation = int(
                con.execute("SELECT value FROM meta WHERE key = 'generation'").fetchone()[0]
            )
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            rows = con.execute(
                "SELECT * FROM grants WHERE principal = ? AND state = 'live' AND expires_at > ?"
                " AND grant_id > ? ORDER BY grant_id",
                (principal_of(peer_id), now, after or ""),
            ).fetchall()
        return generation, (peer["state"] if peer else None), [_grant(r) for r in rows]

    def grant_events(self, grant_id: str) -> list[dict]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT at, event, actor FROM grant_events WHERE grant_id = ? ORDER BY id",
                (grant_id,),
            ).fetchall()
        return [{"at": r["at"], "event": r["event"], "actor": r["actor"]} for r in rows]

    def grant_marks(self) -> dict[str, int]:
        """``{principal: id of its newest grant event}``: how the owner process notices a change
        another process (or an archive) wrote, per peer, without reading any grant."""
        if not self.db_path.exists():
            return {}  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT g.principal AS principal, MAX(e.id) AS mark FROM grant_events e"
                " JOIN grants g ON g.grant_id = e.grant_id GROUP BY g.principal"
            ).fetchall()
        return {r["principal"]: int(r["mark"]) for r in rows}

    # ── input from a peer (#2057) ─────────────────────────────────────
    @staticmethod
    def _holding(
        con: sqlite3.Connection,
        grant_id: str,
        peer_id: str,
        now: float,
        revision: int | None = None,
    ) -> sqlite3.Row:
        """The grant row, when ``peer_id`` holds it right now: the peer is trusted, the grant
        exists and names it, is live and not expired, and (when given) still has ``revision``.
        Of any kind and any level. Inside the caller's transaction."""
        row = con.execute("SELECT * FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()
        peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
        if peer is None or peer["state"] != "trusted":
            raise NotGranted(said("peer not trusted", "errorsFederation.common.peerTrusted"))
        if row is None or row["principal"] != principal_of(peer_id):
            raise NotGranted(said("unknown grant", "errorsFederation.common.unknownGrant"))
        if row["state"] != "live" or row["expires_at"] <= now:
            raise NotGranted(said("grant ended", "errorsFederation.store.grantEndedShort"))
        if revision is not None and row["revision"] != revision:
            raise NotGranted(said("stale revision", "errorsFederation.store.staleRevision"))
        return row

    @staticmethod
    def _serving(
        con: sqlite3.Connection,
        grant_id: str,
        peer_id: str,
        need: str,
        now: float,
        revision: int | None = None,
    ) -> sqlite3.Row:
        """The grant row, when it serves ``peer_id`` at ``need`` right now. Inside the caller's
        transaction, so the answer and the write that follows are one step. Input from a peer
        is for API sessions only: a terminal grant (view only, #2056) never serves here."""
        row = Store._holding(con, grant_id, peer_id, now, revision)
        if row["kind"] != KIND_API:
            raise NotGranted(
                said(
                    f"a {row['kind']} grant takes no input",
                    "errorsFederation.store.grantTakesNoInput",
                    kind=str(row["kind"]),
                )
            )
        if not level_includes(row["level"], need):
            raise NotGranted(said("level too low", "errorsFederation.store.levelTooLow"))
        return row

    def add_suggestion(
        self,
        *,
        grant_id: str,
        peer_id: str,
        revision: int,
        client_key: str,
        text: str,
        actor: str,
        now: float | None = None,
    ) -> tuple[Suggestion, bool]:
        """Record what a peer proposes. ``(suggestion, fresh)``.

        ONE ``BEGIN IMMEDIATE`` transaction: the grant is re-read (live, this peer's, the
        revision it holds, at least ``suggest``, the peer trusted), the retry key is looked up
        (the same ``client_key`` on the same grant returns the SAME suggestion), the pending
        ones are counted, and the row is inserted. Concurrent suggestions therefore cannot pass
        :data:`PENDING_PER_GRANT_MAX`, and one that races a revoke is either inserted before it
        (and withdrawn by it, in its transaction) or refused. The operation id is minted here
        and never changes."""
        now = time.time() if now is None else now
        with self._write() as con:
            grant = self._serving(con, grant_id, peer_id, "suggest", now, revision)
            row = con.execute(
                "SELECT * FROM suggestions WHERE grant_id = ? AND client_key = ?",
                (grant_id, client_key),
            ).fetchone()
            if row is not None:
                return _suggestion(row), False
            pending = con.execute(
                "SELECT COUNT(*) FROM suggestions WHERE grant_id = ? AND state = 'pending'",
                (grant_id,),
            ).fetchone()[0]
            if pending >= PENDING_PER_GRANT_MAX:
                raise Full()
            suggestion_id = new_grant_id()
            con.execute(
                "INSERT INTO suggestions (suggestion_id, grant_id, session_key, principal,"
                " client_key, actor, text, operation_id, state, created_at, updated_at,"
                " expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
                (
                    suggestion_id,
                    grant_id,
                    grant["session_key"],
                    grant["principal"],
                    client_key,
                    actor,
                    text,
                    str(uuid.uuid4()),
                    now,
                    now,
                    min(now + SUGGESTION_TTL_S, grant["expires_at"]),
                ),
            )
            row = con.execute(
                "SELECT * FROM suggestions WHERE suggestion_id = ?", (suggestion_id,)
            ).fetchone()
        return _suggestion(row), True

    def get_suggestion(self, suggestion_id: str) -> Suggestion | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM suggestions WHERE suggestion_id = ?", (suggestion_id,)
            ).fetchone()
        return _suggestion(row) if row else None

    def suggestion_state(self, suggestion_id: str) -> str | None:
        """One suggestion's state and nothing else of it (no text): what the bell is judged
        on."""
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT state FROM suggestions WHERE suggestion_id = ?", (suggestion_id,)
            ).fetchone()
        return row["state"] if row else None

    def list_suggestions(
        self, *, session_key: str | None = None, limit: int = 100
    ) -> list[Suggestion]:
        """Suggestions with their text, newest first: what the OPERATOR's screen shows."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM suggestions WHERE (? IS NULL OR session_key = ?)"
                " ORDER BY created_at DESC, suggestion_id LIMIT ?",
                (session_key, session_key, limit),
            ).fetchall()
        return [_suggestion(r) for r in rows]

    def suggestion_states(self, grant_id: str, *, limit: int = 50) -> list[dict]:
        """What the PEER reads of its own suggestions under one grant: ids and states, no text."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT suggestion_id, client_key, state, handoff, created_at, updated_at"
                " FROM suggestions WHERE grant_id = ? ORDER BY created_at DESC, suggestion_id"
                " LIMIT ?",
                (grant_id, limit),
            ).fetchall()
        return [dict(r) for r in rows]

    def approving_suggestions(self) -> list[Suggestion]:
        """Approved by the operator and not yet known delivered: what a replay resumes."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM suggestions WHERE state = 'approving' ORDER BY approved_at"
            ).fetchall()
        return [_suggestion(r) for r in rows]

    def _move(
        self,
        con: sqlite3.Connection,
        suggestion_id: str,
        source: str,
        assignments: str,
        params: tuple,
        *,
        extra: str = "",
        extra_params: tuple = (),
    ) -> Suggestion:
        """Compare-and-set: move a suggestion out of ``source`` inside the caller's transaction,
        or raise :class:`StateConflict` naming the state that won. ``assignments`` and ``extra``
        are fixed fragments written in this module."""
        cur = con.execute(
            f"UPDATE suggestions SET {assignments}"  # noqa: S608 — fixed fragments
            f" WHERE suggestion_id = ? AND state = ?{extra}",
            (*params, suggestion_id, source, *extra_params),
        )
        row = con.execute(
            "SELECT * FROM suggestions WHERE suggestion_id = ?", (suggestion_id,)
        ).fetchone()
        if row is None:
            raise NotFound(said("unknown suggestion", "errorsFederation.common.unknownSuggestion"))
        if cur.rowcount == 0:
            raise StateConflict(row["state"])
        return _suggestion(row)

    def begin_approval(
        self,
        suggestion_id: str,
        *,
        text: str,
        approver: str,
        edited: bool,
        now: float | None = None,
    ) -> Suggestion:
        """THE approval: ``pending → approving``, recording the final text and who approved, in
        ONE transaction that also re-reads the grant (live, at least ``suggest``, its peer
        trusted). Called by ``inputs.decide_approve`` and by nothing else (a source scan pins
        it). A suggestion already decided, withdrawn or expired raises :class:`StateConflict`."""
        now = time.time() if now is None else now
        with self._write() as con:
            row = con.execute(
                "SELECT * FROM suggestions WHERE suggestion_id = ?", (suggestion_id,)
            ).fetchone()
            if row is None:
                raise NotFound(
                    said("unknown suggestion", "errorsFederation.common.unknownSuggestion")
                )
            if row["state"] != "pending":
                raise StateConflict(row["state"])
            if row["expires_at"] <= now:
                raise StateConflict("expired")
            self._serving(
                con, row["grant_id"], row["principal"][len(PRINCIPAL_PEER) :], "suggest", now
            )
            return self._move(
                con,
                suggestion_id,
                "pending",
                "state = 'approving', approved_text = ?, approved_by = ?, approved_at = ?,"
                " edited = ?, updated_at = ?",
                (text, approver, now, int(bool(edited)), now),
            )

    def finish_approval(
        self, suggestion_id: str, *, handoff: str | None, now: float | None = None
    ) -> Suggestion:
        """``approving → approved`` with the runtime's receipt, after the submit returned."""
        now = time.time() if now is None else now
        with self._write() as con:
            return self._move(
                con,
                suggestion_id,
                "approving",
                "state = 'approved', handoff = ?, receipt_at = ?, updated_at = ?",
                (handoff, now, now),
            )

    def withdraw_approving(
        self, suggestion_id: str, *, reason: str, now: float | None = None
    ) -> Suggestion:
        """``approving → withdrawn``: a replay found the approval's grant gone. Never a submit."""
        now = time.time() if now is None else now
        with self._write() as con:
            return self._move(
                con,
                suggestion_id,
                "approving",
                "state = 'withdrawn', end_reason = ?, updated_at = ?",
                (reason, now),
            )

    def reject_suggestion(
        self, suggestion_id: str, *, approver: str, now: float | None = None
    ) -> Suggestion:
        """The operator declines: ``pending → rejected``."""
        now = time.time() if now is None else now
        with self._write() as con:
            return self._move(
                con,
                suggestion_id,
                "pending",
                "state = 'rejected', approved_by = ?, end_reason = 'rejected', updated_at = ?",
                (approver, now),
            )

    def withdraw_suggestion(
        self, suggestion_id: str, *, grant_id: str, now: float | None = None
    ) -> Suggestion:
        """The peer takes its own pending suggestion back: ``pending → withdrawn``. Only under
        the grant it was made under; any other id is unknown."""
        now = time.time() if now is None else now
        with self._write() as con:
            mine = con.execute(
                "SELECT 1 FROM suggestions WHERE suggestion_id = ? AND grant_id = ?",
                (suggestion_id, grant_id),
            ).fetchone()
            if mine is None:
                raise NotFound(
                    said("unknown suggestion", "errorsFederation.common.unknownSuggestion")
                )  # also: another grant's, whatever its state
            return self._move(
                con,
                suggestion_id,
                "pending",
                "state = 'withdrawn', end_reason = 'peer', updated_at = ?",
                (now,),
                extra=" AND grant_id = ?",
                extra_params=(grant_id,),
            )

    def expire_suggestions(self, *, now: float | None = None) -> int:
        """Pending suggestions nobody decided in time become ``expired``."""
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            due = con.execute(
                "SELECT 1 FROM suggestions WHERE state = 'pending' AND expires_at <= ? LIMIT 1",
                (now,),
            ).fetchone()
        if due is None:
            return 0  # the common round: no write lock taken
        with self._write() as con:
            return con.execute(
                "UPDATE suggestions SET state = 'expired', end_reason = 'expired', updated_at = ?"
                " WHERE state = 'pending' AND expires_at <= ?",
                (now, now),
            ).rowcount

    def unretracted(self) -> list[str]:
        """Suggestions that are no longer pending and may still have a bell row."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT suggestion_id FROM suggestions WHERE notified = 1 AND state != 'pending'"
            ).fetchall()
        return [r["suggestion_id"] for r in rows]

    def mark_retracted(self, suggestion_ids: list[str]) -> None:
        with self._write() as con:
            con.executemany(
                "UPDATE suggestions SET notified = 0 WHERE suggestion_id = ?"
                " AND state != 'pending'",
                [(s,) for s in suggestion_ids],
            )

    def record_peer_turn(
        self,
        *,
        grant_id: str,
        session_key: str,
        peer_id: str,
        client_key: str,
        actor: str,
        via: str,
        operation_id: str | None = None,
        edited: bool = False,
        now: float | None = None,
        preamble: str | None = None,
    ) -> tuple[str, bool]:
        """The operation id of a turn a peer causes, recorded with its author BEFORE the submit.
        ``(operation_id, fresh)``. The same ``client_key`` on the same grant returns the same
        id (a retry never mints a second one, across a restart too); a retry under another actor
        label keeps the first. The id is minted here, or is the suggestion's own; a peer never
        chooses one. ``preamble`` (#2518) is stored with a FRESH turn only: a retry keeps the
        note the turn was first admitted with (:meth:`peer_turn_preamble`)."""
        now = time.time() if now is None else now
        with self._write() as con:
            row = con.execute(
                "SELECT operation_id, session_key FROM peer_turns"
                " WHERE grant_id = ? AND client_key = ?",
                (grant_id, client_key),
            ).fetchone()
            if row is not None:
                if row["session_key"] != session_key:
                    raise Conflict(
                        said(
                            "that retry key belongs to another session",
                            "errorsFederation.store.retryKeyBelongsAnother",
                        )
                    )
                return row["operation_id"], False
            op = operation_id or str(uuid.uuid4())
            con.execute(
                "INSERT INTO peer_turns (operation_id, grant_id, session_key, client_key,"
                " principal, actor, via, edited, created_at, preamble)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    op,
                    grant_id,
                    session_key,
                    client_key,
                    principal_of(peer_id),
                    actor,
                    via,
                    int(bool(edited)),
                    now,
                    preamble,
                ),
            )
            return op, True

    def peer_turn_preamble(self, operation_id: str) -> str | None:
        """The agent-only note a peer turn was first admitted with (#2518), or ``None`` (a turn
        recorded before it, or no such turn). Owner-side only."""
        with self._connect() as con:
            row = con.execute(
                "SELECT preamble FROM peer_turns WHERE operation_id = ?", (operation_id,)
            ).fetchone()
        return row["preamble"] if row else None

    def note_peer_turn(
        self, operation_id: str, *, handoff: str | None, now: float | None = None
    ) -> bool:
        """The runtime's receipt for a peer's turn, as it was answered. A record, never a rule.
        True when this is the FIRST receipt recorded for the turn (a replay's is not)."""
        now = time.time() if now is None else now
        with self._write() as con:
            first = con.execute(
                "UPDATE peer_turns SET handoff = ?, receipt_at = ?"
                " WHERE operation_id = ? AND receipt_at IS NULL",
                (handoff, now, operation_id),
            ).rowcount
            if not first:
                con.execute(
                    "UPDATE peer_turns SET handoff = ? WHERE operation_id = ?",
                    (handoff, operation_id),
                )
        return bool(first)

    def get_peer_turn(self, grant_id: str, client_key: str) -> dict | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM peer_turns WHERE grant_id = ? AND client_key = ?",
                (grant_id, client_key),
            ).fetchone()
        return dict(row) if row else None

    def operation_status(self, grant_id: str, client_key: str) -> dict | None:
        """What became of ONE message a peer submitted under ``grant_id`` with ``client_key``
        (``input.status``, #2061): a sent message's stored receipt, a suggestion's state, or
        ``None`` when this grant has no such key. Keyed by the grant AND the key, so a key of
        another grant is simply not found. No text, no operation id."""
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            turn = con.execute(
                "SELECT handoff FROM peer_turns"
                " WHERE grant_id = ? AND client_key = ? AND via = 'send'",
                (grant_id, client_key),
            ).fetchone()
            if turn is not None:
                return {"kind": "send", "handoff": turn["handoff"]}
            row = con.execute(
                "SELECT suggestion_id, state, handoff FROM suggestions"
                " WHERE grant_id = ? AND client_key = ?",
                (grant_id, client_key),
            ).fetchone()
        if row is None:
            return None
        return {
            "kind": "suggest",
            "suggestion_id": row["suggestion_id"],
            "state": row["state"],
            "handoff": row["handoff"],
        }

    # ── peer uploads (#2518 P2), owner side ───────────────────────────
    def begin_peer_upload(
        self,
        *,
        grant_id: str,
        client_key: str,
        size: int,
        limit: int,
        now: float | None = None,
    ) -> tuple[dict, bool]:
        """The upload a peer begins under ``grant_id`` with ``client_key``: ``(row, fresh)``. The
        same key on the same grant returns the same row (a retried begin, across a restart too),
        whatever size it now names. A fresh one is refused with :class:`UploadsFull` when the grant
        has already made ``limit`` uploads (a dropped one counts; a cancelled transfer does not)."""
        now = time.time() if now is None else now
        with self._write() as con:
            row = con.execute(
                "SELECT * FROM peer_uploads WHERE grant_id = ? AND client_key = ?",
                (grant_id, client_key),
            ).fetchone()
            if row is not None:
                return dict(row), False
            made = con.execute(
                "SELECT COUNT(*) FROM peer_uploads WHERE grant_id = ?", (grant_id,)
            ).fetchone()[0]
            if made >= limit:
                raise UploadsFull()
            upload_id = new_grant_id()
            con.execute(
                "INSERT INTO peer_uploads (upload_id, grant_id, client_key, size, state,"
                " created_at, updated_at) VALUES (?, ?, ?, ?, 'receiving', ?, ?)",
                (upload_id, grant_id, client_key, size, now, now),
            )
            out = con.execute(
                "SELECT * FROM peer_uploads WHERE upload_id = ?", (upload_id,)
            ).fetchone()
            return dict(out), True

    def peer_upload(self, grant_id: str, upload_id: str) -> dict | None:
        """One upload, only as the grant that made it: another grant's id is not found."""
        if not self.db_path.exists():
            return None
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM peer_uploads WHERE grant_id = ? AND upload_id = ?",
                (grant_id, upload_id),
            ).fetchone()
        return dict(row) if row else None

    def restart_peer_upload(self, upload_id: str, *, now: float | None = None) -> None:
        """A receiving upload whose staging file this process does not hold (a restart): its
        bytes start again from zero under the same id."""
        now = time.time() if now is None else now
        with self._write() as con:
            con.execute(
                "UPDATE peer_uploads SET updated_at = ?"
                " WHERE upload_id = ? AND state = 'receiving'",
                (now, upload_id),
            )

    def journal_peer_upload(self, upload_id: str, stored: str, *, now: float | None = None) -> bool:
        """Record the ONE name a receiving upload is about to be installed under (reviews 9562,
        9564), before the file exists under it. The name carries the upload id
        (``uploads.owned_name``), so no other upload can hold it. A failure or a crash before
        :meth:`finish_peer_upload` then leaves a receiving row naming a file only this upload can
        own, and whoever forgets that row deletes the file first. False when the row is no longer
        receiving, or already names another file: the caller installs nothing."""
        now = time.time() if now is None else now
        with self._write() as con:
            return bool(
                con.execute(
                    "UPDATE peer_uploads SET stored = ?, updated_at = ?"
                    " WHERE upload_id = ? AND state = 'receiving'"
                    " AND (stored IS NULL OR stored = ?)",
                    (stored, now, upload_id, stored),
                ).rowcount
            )

    def clear_peer_upload_journal(self, upload_id: str, stored: str) -> None:
        """The file a crashed install left under ``stored`` is confirmed gone: the receiving row
        names nothing again (its transfer starts over)."""
        with self._write() as con:
            con.execute(
                "UPDATE peer_uploads SET stored = NULL"
                " WHERE upload_id = ? AND stored = ? AND state = 'receiving'",
                (upload_id, stored),
            )

    def finish_peer_upload(self, upload_id: str, stored: str, *, now: float | None = None) -> bool:
        """``receiving → held`` with the stored name. False when the row is no longer receiving
        (cancelled, or dropped because its grant ended): the caller deletes the file."""
        now = time.time() if now is None else now
        with self._write() as con:
            return bool(
                con.execute(
                    "UPDATE peer_uploads SET state = 'held', stored = ?, updated_at = ?"
                    " WHERE upload_id = ? AND state = 'receiving'",
                    (stored, now, upload_id),
                ).rowcount
            )

    def cancel_peer_upload(self, grant_id: str, upload_id: str, *, now: float | None = None):
        """The peer takes an upload back: a receiving one is forgotten (it never counted), a held
        one starts dropping. Returns ``(upload_id, stored)`` to delete (then
        :meth:`finish_peer_drop`), also for one already dropping, or ``None``. A claimed or sent
        one stays."""
        now = time.time() if now is None else now
        with self._write() as con:
            row = con.execute(
                "SELECT state, stored FROM peer_uploads WHERE grant_id = ? AND upload_id = ?",
                (grant_id, upload_id),
            ).fetchone()
            if row is None:
                return None
            if row["state"] == "receiving" and not row["stored"]:
                con.execute("DELETE FROM peer_uploads WHERE upload_id = ?", (upload_id,))
                return None
            if row["state"] in ("receiving", "held"):  # a receiving one names a crashed install
                con.execute(
                    "UPDATE peer_uploads SET state = 'dropping', updated_at = ?"
                    " WHERE upload_id = ? AND state IN ('receiving', 'held')",
                    (now, upload_id),
                )
            if row["state"] in ("receiving", "held", "dropping"):
                return upload_id, row["stored"]
            return None

    def claim_peer_uploads(
        self, grant_id: str, upload_ids: list[str], client_key: str, *, now: float | None = None
    ) -> tuple[list[str], list[str]] | None:
        """ONE transaction, before a send is recorded and submitted: every named upload of this
        grant is ``held`` (it becomes ``claimed`` by ``client_key``), or is already claimed or
        sent by this same retry key. Returns ``(names, made)``: the stored names in order, and the
        upload ids THIS call claimed, which are the only ones a refusal of this attempt gives
        back (a claim the key already held, from an attempt whose outcome is unknown, stays).
        ``None``, and nothing changed, when any upload is not so (unknown, another grant's,
        dropping or dropped, still receiving, or claimed or sent by another message)."""
        now = time.time() if now is None else now
        if not upload_ids:
            return [], []
        with self._write() as con:
            names: list[str] = []
            for upload_id in upload_ids:
                row = con.execute(
                    "SELECT state, stored, sent_key FROM peer_uploads"
                    " WHERE grant_id = ? AND upload_id = ?",
                    (grant_id, upload_id),
                ).fetchone()
                ok = row is not None and (
                    row["state"] == "held"
                    or (row["state"] in ("claimed", "sent") and row["sent_key"] == client_key)
                )
                if not ok:
                    return None  # nothing was written yet
                names.append(row["stored"])
            made = [
                u
                for u in dict.fromkeys(upload_ids)
                if con.execute(
                    "UPDATE peer_uploads SET state = 'claimed', sent_key = ?, updated_at = ?"
                    " WHERE grant_id = ? AND upload_id = ? AND state = 'held'",
                    (client_key, now, grant_id, u),
                ).rowcount
            ]
            return names, made

    def settle_peer_uploads(self, grant_id: str, client_key: str, *, now: float | None = None):
        """The message keyed ``client_key`` was admitted: every upload it claimed is ``sent``,
        kept for good (the transcript names it). Idempotent."""
        now = time.time() if now is None else now
        with self._write() as con:
            con.execute(
                "UPDATE peer_uploads SET state = 'sent', updated_at = ?"
                " WHERE grant_id = ? AND sent_key = ? AND state = 'claimed'",
                (now, grant_id, client_key),
            )

    def release_peer_uploads(
        self,
        grant_id: str,
        client_key: str,
        upload_ids: list[str] | None = None,
        *,
        now: float | None = None,
    ) -> None:
        """The message keyed ``client_key`` was refused before admission (``upload_ids``: only
        what that attempt claimed) or, reconciled, never reached the session (``None``: every
        claim of the key). They are held again, so the same files can go with the next message,
        and fall to the unsent sweep or the grant's end like any other. A sent one stays sent."""
        now = time.time() if now is None else now
        with self._write() as con:
            if upload_ids is None:
                con.execute(
                    "UPDATE peer_uploads SET state = 'held', sent_key = NULL, updated_at = ?"
                    " WHERE grant_id = ? AND sent_key = ? AND state = 'claimed'",
                    (now, grant_id, client_key),
                )
            else:
                con.executemany(
                    "UPDATE peer_uploads SET state = 'held', sent_key = NULL, updated_at = ?"
                    " WHERE grant_id = ? AND sent_key = ? AND upload_id = ? AND state = 'claimed'",
                    [(now, grant_id, client_key, u) for u in upload_ids],
                )

    def stale_peer_claims(self, before: float) -> list[tuple[str, str]]:
        """``[(grant_id, client_key)]`` of claims made before ``before`` and still open: sends
        whose outcome was never learned (a timeout, a crash), for reconciliation."""
        if not self.db_path.exists():
            return []
        with self._connect() as con:
            rows = con.execute(
                "SELECT DISTINCT grant_id, sent_key FROM peer_uploads"
                " WHERE state = 'claimed' AND updated_at < ?",
                (before,),
            ).fetchall()
        return [(r["grant_id"], r["sent_key"]) for r in rows]

    def held_peer_uploads(self, grant_id: str) -> list[str]:
        """The upload ids this grant holds unsent, oldest first."""
        if not self.db_path.exists():
            return []
        with self._connect() as con:
            rows = con.execute(
                "SELECT upload_id FROM peer_uploads WHERE grant_id = ? AND state = 'held'"
                " ORDER BY created_at",
                (grant_id,),
            ).fetchall()
        return [r["upload_id"] for r in rows]

    def drop_peer_uploads(
        self,
        *,
        grant_id: str | None = None,
        unsent_before: float | None = None,
        receiving_before: float | None = None,
        ended_at: float | None = None,
        every_dropping: bool = False,
        live: Collection[str] = (),
        now: float | None = None,
    ) -> list[tuple[str, str]]:
        """Begin dropping unsent uploads, ONE transaction: ``held`` ones of ``grant_id``; those
        held unsent since before ``unsent_before``; those of a grant that ended or expired by
        ``ended_at``. They become ``dropping``: no longer attachable (a send naming one is
        ``expired``), and only :meth:`finish_peer_drop`, once the file is confirmed gone, books
        them ``dropped``. A claimed or sent upload is never dropped. Receiving rows untouched since
        ``receiving_before`` (and every receiving row of a named or ended grant) are forgotten,
        except one that names a file (a journaled install never booked): that one starts
        dropping, so its file is deleted first.
        Returns ``[(upload_id, stored)]`` to delete: what began dropping now, and every row still
        dropping from an earlier attempt that matches (``every_dropping``: all of them).

        ``live``: upload ids whose transfer this process holds. Their receiving rows are left alone
        (review 9564): only the holder installs, under the transfer's lock, and the caller retires
        a transfer under that lock before its row may go."""
        now = time.time() if now is None else now
        if not self.db_path.exists():
            return []
        where: list[str] = []
        params: list = []
        if grant_id is not None:
            where.append("grant_id = ?")
            params.append(grant_id)
        if ended_at is not None:
            where.append(
                "grant_id NOT IN (SELECT grant_id FROM grants WHERE state = 'live'"
                " AND (expires_at IS NULL OR expires_at > ?))"
            )
            params.append(ended_at)
        whole = " OR ".join(f"({w})" for w in where) or "0"
        with self._write() as con:
            held_where = whole
            held_params = list(params)
            if unsent_before is not None:
                held_where = f"{held_where} OR updated_at < ?"
                held_params.append(unsent_before)
            rows = con.execute(
                f"SELECT upload_id, stored FROM peer_uploads WHERE state = 'held'"  # noqa: S608
                f" AND ({held_where})",
                held_params,
            ).fetchall()
            con.executemany(
                "UPDATE peer_uploads SET state = 'dropping', updated_at = ?"
                " WHERE upload_id = ? AND state = 'held'",
                [(now, r["upload_id"]) for r in rows],
            )
            begun = {r["upload_id"]: r["stored"] for r in rows}
            retry_where = "1" if every_dropping else whole
            retried = con.execute(
                f"SELECT upload_id, stored FROM peer_uploads WHERE state = 'dropping'"  # noqa: S608
                f" AND ({retry_where})",
                [] if every_dropping else params,
            ).fetchall()
            gone_where = whole
            gone_params = list(params)
            if receiving_before is not None:
                gone_where = f"{gone_where} OR updated_at < ?"
                gone_params.append(receiving_before)
            if live:
                marks = ",".join("?" * len(live))
                gone_where = f"({gone_where}) AND upload_id NOT IN ({marks})"
                gone_params.extend(sorted(live))
            # A receiving row that names a file (an install that failed or crashed before its
            # booking, review 9562) is not forgotten: it starts dropping, so its file is deleted
            # (confirmed) like any other. One that names nothing is forgotten.
            named = con.execute(
                f"SELECT upload_id, stored FROM peer_uploads WHERE state = 'receiving'"  # noqa: S608
                f" AND stored IS NOT NULL AND ({gone_where})",
                gone_params,
            ).fetchall()
            con.executemany(
                "UPDATE peer_uploads SET state = 'dropping', updated_at = ?"
                " WHERE upload_id = ? AND state = 'receiving'",
                [(now, r["upload_id"]) for r in named],
            )
            begun.update({r["upload_id"]: r["stored"] for r in named})
            con.execute(
                f"DELETE FROM peer_uploads WHERE state = 'receiving' AND stored IS NULL"  # noqa: S608
                f" AND ({gone_where})",
                gone_params,
            )
        begun.update({r["upload_id"]: r["stored"] for r in retried})
        return [(u, stored) for u, stored in begun.items() if stored]

    def finish_peer_drop(self, upload_id: str, *, now: float | None = None) -> bool:
        """A dropping upload's file is confirmed gone: it is ``dropped``. The row stays: it still
        counts toward the grant's uploads, and a send naming it is refused as expired."""
        now = time.time() if now is None else now
        with self._write() as con:
            return bool(
                con.execute(
                    "UPDATE peer_uploads SET state = 'dropped', updated_at = ?"
                    " WHERE upload_id = ? AND state = 'dropping'",
                    (now, upload_id),
                ).rowcount
            )

    def peer_authors(self, session_key: str) -> dict[str, dict]:
        """``{operation_id: {"name", "peer_id", "grant_id", "actor", "via", "edited"}}`` for every
        turn a peer caused in a session. ``name`` is the peer's display name on THIS instance."""
        if not self.db_path.exists():
            return {}  # never used: no peer ever caused a turn
        with self._connect() as con:
            rows = con.execute(
                "SELECT t.operation_id, t.grant_id, t.principal, t.actor, t.via, t.edited,"
                " p.name AS name FROM peer_turns t"
                " LEFT JOIN peers p ON 'peer:' || p.peer_id = t.principal"
                " WHERE t.session_key = ?",
                (session_key,),
            ).fetchall()
        return {
            r["operation_id"]: {
                "name": r["name"] or "",
                "peer_id": r["principal"][len(PRINCIPAL_PEER) :],
                "grant_id": r["grant_id"],
                "actor": r["actor"],
                "via": r["via"],
                "edited": bool(r["edited"]),
            }
            for r in rows
        }

    # ── who has read how far (#2866) ──────────────────────────────────
    def _mark_seen(self, column: str, where: str, args: tuple, seq: int, now: float | None) -> bool:
        """Move one position forward for the live API grants ``where`` picks. The grant is
        checked in the same transaction that moves it, so an ended one moves nothing; an
        unchanged position is found by a read and writes nothing."""
        now = time.time() if now is None else now
        live = (
            "SELECT g.grant_id FROM grants g LEFT JOIN grant_reads r USING (grant_id)"  # noqa: S608 — fixed fragments
            f" WHERE g.state = 'live' AND g.expires_at > ? AND COALESCE(r.{column}, 0) < ?"
            f" AND {where}"
        )
        if seq <= 0 or not self.db_path.exists():
            return False
        with self._connect() as con:
            if con.execute(f"{live} LIMIT 1", (now, seq, *args)).fetchone() is None:
                return False
        with self._write() as con:
            ids = [r["grant_id"] for r in con.execute(live, (now, seq, *args)).fetchall()]
            for grant_id in ids:
                con.execute(
                    f"INSERT INTO grant_reads (grant_id, {column}, {column}_at) VALUES (?, ?, ?)"  # noqa: S608 — fixed names
                    f" ON CONFLICT (grant_id) DO UPDATE SET {column} = excluded.{column},"
                    f" {column}_at = excluded.{column}_at",
                    (grant_id, seq, now),
                )
        return bool(ids)

    def mark_peer_read(self, grant_id: str, seq: int, *, now: float | None = None) -> bool:
        """The paired instance ``grant_id`` was given to has read up to ``seq`` (already capped)."""
        return self._mark_seen("seen", "g.grant_id = ?", (grant_id,), seq, now)

    def mark_owner_read(self, session_key: str, seq: int, *, now: float | None = None) -> bool:
        """This instance's operator has read ``session_key`` up to ``seq``: for every live grant."""
        return self._mark_seen("owner_seen", "g.session_key = ?", (session_key,), seq, now)

    def owner_read(self, grant_id: str) -> tuple[int, float | None]:
        """How far this instance's operator has read, as that grant may hear it."""
        with self._connect() as con:
            row = con.execute(
                "SELECT owner_seen, owner_seen_at FROM grant_reads WHERE grant_id = ?", (grant_id,)
            ).fetchone()
        return (row["owner_seen"], row["owner_seen_at"]) if row else (0, None)

    def grant_reads(self, session_key: str, *, now: float | None = None) -> list[dict]:
        """``[{grant_id, name, seen, seen_at}]`` for every live grant of a session (``seen`` 0:
        nothing reported). ``name`` is the peer's display name on this instance."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            rows = con.execute(
                "SELECT g.grant_id, p.name AS name, COALESCE(r.seen, 0) AS seen, r.seen_at"
                " FROM grants g LEFT JOIN grant_reads r USING (grant_id)"
                " LEFT JOIN peers p ON 'peer:' || p.peer_id = g.principal"
                " WHERE g.state = 'live' AND g.expires_at > ? AND g.session_key = ?",
                (now, session_key),
            ).fetchall()
        return [dict(r) for r in rows]

    # ── access requests (#2059) ───────────────────────────────────────
    def add_access_request(
        self,
        *,
        grant_id: str,
        peer_id: str,
        revision: int,
        level: str,
        note: str,
        now: float | None = None,
    ) -> tuple[AccessRequest, bool]:
        """Record that a peer asks for ``level`` on its grant. ``(request, fresh)``.

        ONE ``BEGIN IMMEDIATE`` transaction: the grant is re-read (live, this peer's, the
        revision it holds, the peer trusted), a request whose time ran out is expired, and a
        request that is still pending is returned as it is (``fresh`` false: a second request
        replaces nothing). The level must be above the grant's current one (:class:`Invalid`).
        At most :data:`ACCESS_PER_DAY_MAX` requests per grant in 24 hours
        (:class:`RateLimited`). **It writes no grant column**: only the operator's grant
        change does, and that change is what marks a request ``granted``."""
        now = time.time() if now is None else now
        with self._write() as con:
            grant = self._serving(con, grant_id, peer_id, "view", now, revision)
            con.execute(
                "UPDATE access_requests SET state = 'expired', end_reason = 'expired',"
                " updated_at = ? WHERE grant_id = ? AND state = 'pending' AND expires_at <= ?",
                (now, grant_id, now),
            )
            row = con.execute(
                "SELECT * FROM access_requests WHERE grant_id = ? AND state = 'pending'",
                (grant_id,),
            ).fetchone()
            if row is not None:
                return _access(row), False
            if LEVEL_RANK.get(level, -1) <= LEVEL_RANK.get(grant["level"], len(LEVEL_RANK)):
                raise Invalid(
                    said(
                        "that level is not above the grant's current one",
                        "errorsFederation.store.levelAboveGrantCurrent",
                    )
                )
            recent = con.execute(
                "SELECT COUNT(*) FROM access_requests WHERE grant_id = ? AND created_at > ?",
                (grant_id, now - ACCESS_TTL_S),
            ).fetchone()[0]
            if recent >= ACCESS_PER_DAY_MAX:
                raise RateLimited(
                    said(
                        "too many access requests under this grant today",
                        "errorsFederation.store.tooManyAccessRequests",
                    )
                )
            request_id = new_grant_id()
            con.execute(
                "INSERT INTO access_requests (request_id, grant_id, session_key, principal,"
                " level, note, state, created_at, updated_at, expires_at)"
                " VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
                (
                    request_id,
                    grant_id,
                    grant["session_key"],
                    grant["principal"],
                    level,
                    note,
                    now,
                    now,
                    min(now + ACCESS_TTL_S, grant["expires_at"]),
                ),
            )
            row = con.execute(
                "SELECT * FROM access_requests WHERE request_id = ?", (request_id,)
            ).fetchone()
        return _access(row), True

    def get_access_request(self, request_id: str) -> AccessRequest | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM access_requests WHERE request_id = ?", (request_id,)
            ).fetchone()
        return _access(row) if row else None

    def list_access_requests(
        self, *, session_key: str | None = None, limit: int = 100
    ) -> list[AccessRequest]:
        """Access requests with the peer's note, newest first: what the OPERATOR's screen
        shows."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM access_requests WHERE (? IS NULL OR session_key = ?)"
                " ORDER BY created_at DESC, request_id LIMIT ?",
                (session_key, session_key, limit),
            ).fetchall()
        return [_access(r) for r in rows]

    def access_status(self, grant_id: str, *, now: float | None = None) -> dict | None:
        """What the PEER reads of its newest request under one grant: id, level, state and
        times. A pending one whose time ran out reads ``expired`` whether or not the sweep ran."""
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            row = con.execute(
                "SELECT request_id, level, state, created_at, updated_at, expires_at"
                " FROM access_requests WHERE grant_id = ?"
                " ORDER BY created_at DESC, request_id LIMIT 1",
                (grant_id,),
            ).fetchone()
        if row is None:
            return None
        out = dict(row)
        if out["state"] == "pending" and out["expires_at"] <= now:
            out["state"] = "expired"
        return out

    def withdraw_access_request(
        self, *, grant_id: str, peer_id: str, revision: int, now: float | None = None
    ) -> bool:
        """THE PEER takes its pending request back (#2062): ``pending → withdrawn``. ONE
        ``BEGIN IMMEDIATE`` transaction that re-reads the grant exactly as the request did.
        It narrows: no grant column is written and nothing is created. ``True`` when a pending
        request was withdrawn; ``False`` when there was none (already answered, or never
        asked), which is not an error."""
        now = time.time() if now is None else now
        with self._write() as con:
            self._serving(con, grant_id, peer_id, "view", now, revision)
            cur = con.execute(
                "UPDATE access_requests SET state = 'withdrawn', end_reason = 'peer',"
                " updated_at = ? WHERE grant_id = ? AND state = 'pending' AND expires_at > ?",
                (now, grant_id, now),
            )
            return cur.rowcount > 0

    def note_counts(self, grant_ids: list[str]) -> dict[str, int]:
        """``{grant_id: how many notes its thread shows}`` (tombstones excluded) for the
        OPERATOR's own listing of its grants (#2062). A number per grant and nothing of any
        note: no text, no author, no time."""
        if not grant_ids or not self.db_path.exists():
            return {}  # never used: reading creates nothing
        marks = ",".join("?" for _ in grant_ids)
        with self._connect() as con:
            rows = con.execute(
                "SELECT grant_id, COUNT(*) AS n FROM notes"  # noqa: S608 — placeholders only
                f" WHERE deleted = 0 AND grant_id IN ({marks}) GROUP BY grant_id",
                grant_ids,
            ).fetchall()
        return {r["grant_id"]: int(r["n"]) for r in rows}

    def decline_access_request(self, request_id: str, *, now: float | None = None) -> AccessRequest:
        """The operator declines: ``pending → declined``. Compare-and-set; a request that
        already ended raises :class:`StateConflict` naming how."""
        now = time.time() if now is None else now
        with self._write() as con:
            cur = con.execute(
                "UPDATE access_requests SET state = 'declined', end_reason = 'declined',"
                " updated_at = ? WHERE request_id = ? AND state = 'pending' AND expires_at > ?",
                (now, request_id, now),
            )
            row = con.execute(
                "SELECT * FROM access_requests WHERE request_id = ?", (request_id,)
            ).fetchone()
            if row is None:
                raise NotFound(
                    said("unknown access request", "errorsFederation.common.unknownAccessRequest")
                )
            if cur.rowcount == 0:
                raise StateConflict("expired" if row["state"] == "pending" else row["state"])
        return _access(row)

    def expire_access_requests(self, *, now: float | None = None) -> int:
        """Pending access requests nobody answered in time become ``expired``."""
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            due = con.execute(
                "SELECT 1 FROM access_requests WHERE state = 'pending' AND expires_at <= ?"
                " LIMIT 1",
                (now,),
            ).fetchone()
        if due is None:
            return 0  # the common round: no write lock taken
        with self._write() as con:
            return con.execute(
                "UPDATE access_requests SET state = 'expired', end_reason = 'expired',"
                " updated_at = ? WHERE state = 'pending' AND expires_at <= ?",
                (now, now),
            ).rowcount

    def unretracted_access(self) -> list[str]:
        """Access requests that are no longer pending and may still have a bell row."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT request_id FROM access_requests WHERE notified = 1 AND state != 'pending'"
            ).fetchall()
        return [r["request_id"] for r in rows]

    def mark_access_retracted(self, request_ids: list[str]) -> None:
        with self._write() as con:
            con.executemany(
                "UPDATE access_requests SET notified = 0 WHERE request_id = ?"
                " AND state != 'pending'",
                [(r,) for r in request_ids],
            )

    # ── decisions a peer gives (#2059) ────────────────────────────────
    def record_peer_decision(
        self,
        *,
        grant_id: str,
        session_key: str,
        peer_id: str,
        client_key: str,
        actor: str,
        turn_id: str,
        request_id: str,
        digest: str,
        choice: str,
        kind: str,
        now: float | None = None,
    ) -> tuple[PeerDecision, bool]:
        """The identity of a decision a peer gives, persisted BEFORE the runtime is called.
        ``(row, fresh)``. ONE transaction that re-reads the grant (live, this peer's, at least
        ``send``, the peer trusted). The same ``client_key`` on the same grant returns the row
        that is already there, unchanged: the ``decision_id`` is minted once and a retry never
        gets another. Whether a retry names the same request and choice is the caller's check."""
        now = time.time() if now is None else now
        with self._write() as con:
            self._serving(con, grant_id, peer_id, "send", now)
            row = con.execute(
                "SELECT * FROM peer_decisions WHERE grant_id = ? AND client_key = ?",
                (grant_id, client_key),
            ).fetchone()
            if row is not None:
                return _decision(row), False
            decision_id = str(uuid.uuid4())
            con.execute(
                "INSERT INTO peer_decisions (decision_id, grant_id, session_key, client_key,"
                " principal, actor, turn_id, request_id, digest, choice, kind, created_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    decision_id,
                    grant_id,
                    session_key,
                    client_key,
                    principal_of(peer_id),
                    actor,
                    turn_id,
                    request_id,
                    digest,
                    choice,
                    kind,
                    now,
                ),
            )
            row = con.execute(
                "SELECT * FROM peer_decisions WHERE decision_id = ?", (decision_id,)
            ).fetchone()
        return _decision(row), True

    def get_peer_decision(self, grant_id: str, client_key: str) -> PeerDecision | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM peer_decisions WHERE grant_id = ? AND client_key = ?",
                (grant_id, client_key),
            ).fetchone()
        return _decision(row) if row else None

    def peer_decision(self, decision_id: str) -> PeerDecision | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM peer_decisions WHERE decision_id = ?", (decision_id,)
            ).fetchone()
        return _decision(row) if row else None

    def open_peer_decisions(self, *, limit: int = 50) -> list[PeerDecision]:
        """Decisions whose outcome was never recorded (a crash, a lost answer), oldest first."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM peer_decisions WHERE outcome IS NULL ORDER BY created_at LIMIT ?",
                (limit,),
            ).fetchall()
        return [_decision(r) for r in rows]

    def note_peer_decision(
        self, decision_id: str, outcome: str, *, now: float | None = None
    ) -> bool:
        """What became of a peer's decision. True when this is the FIRST outcome recorded for
        it (a replay's is not, and never overwrites the first)."""
        if outcome not in DECISION_OUTCOMES:
            raise Invalid(said("unknown outcome", "errorsFederation.store.unknownOutcome"))
        now = time.time() if now is None else now
        with self._write() as con:
            return bool(
                con.execute(
                    "UPDATE peer_decisions SET outcome = ?, outcome_at = ?"
                    " WHERE decision_id = ? AND outcome IS NULL",
                    (outcome, now, decision_id),
                ).rowcount
            )

    def record_decision_author(
        self,
        *,
        session_key: str,
        turn_id: str,
        request_id: str,
        digest: str,
        author: str,
        actor: str,
        decision_id: str,
        kind: str,
        now: float | None = None,
    ) -> dict:
        """WHO settled one request, written once: the first write stays, and what is returned
        is always the STORED row, so every caller reports the same author whatever it meant to
        write."""
        now = time.time() if now is None else now
        key = (session_key, turn_id, request_id, digest)
        with self._write() as con:
            con.execute(
                "INSERT OR IGNORE INTO decision_authors (session_key, turn_id, request_id,"
                " digest, author, actor, decision_id, kind, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (*key, author, actor, decision_id, kind, now),
            )
            row = con.execute(
                "SELECT * FROM decision_authors WHERE session_key = ? AND turn_id = ?"
                " AND request_id = ? AND digest = ?",
                key,
            ).fetchone()
        return dict(row)

    def decision_author(
        self, session_key: str, turn_id: str, request_id: str, digest: str
    ) -> dict | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM decision_authors WHERE session_key = ? AND turn_id = ?"
                " AND request_id = ? AND digest = ?",
                (session_key, turn_id, request_id, digest),
            ).fetchone()
        return dict(row) if row else None

    def decision_author_in_turn(
        self, session_key: str, turn_id: str, request_id: str
    ) -> dict | None:
        """The newest stored author of a request of ONE turn, for a caller that does not know
        its digest. Never by request id alone: native request ids repeat from turn to turn."""
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM decision_authors WHERE session_key = ? AND turn_id = ?"
                " AND request_id = ? ORDER BY at DESC, rowid DESC LIMIT 1",
                (session_key, turn_id, request_id),
            ).fetchone()
        return dict(row) if row else None

    def decision_authors(self, session_key: str, *, limit: int = 20) -> list[dict]:
        """The newest settled requests of a session with who settled each, oldest first:
        ``{"request_id", "turn_id", "kind", "author", "actor", "decision_id", "name", "at"}``.
        ``name`` is the
        peer's display name on THIS instance (empty for the owner)."""
        if not self.db_path.exists():
            return []  # never used: nobody ever decided through here
        with self._connect() as con:
            rows = con.execute(
                "SELECT d.request_id, d.turn_id, d.kind, d.author, d.actor, d.decision_id, d.at,"
                " p.name AS name"
                " FROM decision_authors d"
                " LEFT JOIN peers p ON 'peer:' || p.peer_id = d.author"
                " WHERE d.session_key = ? ORDER BY d.at DESC, d.rowid DESC LIMIT ?",
                (session_key, limit),
            ).fetchall()
        return [{**dict(r), "name": r["name"] or ""} for r in reversed(rows)]

    def session_shared_ever(self, session_key: str) -> bool:
        """Whether this store ever held a grant for the session (in any state)."""
        if not self.db_path.exists():
            return False  # never used: reading creates nothing
        with self._connect() as con:
            return (
                con.execute(
                    "SELECT 1 FROM grants WHERE session_key = ? LIMIT 1", (session_key,)
                ).fetchone()
                is not None
            )

    # ── notes between the two operators (#2059) ───────────────────────
    @staticmethod
    def _live_grant(con: sqlite3.Connection, grant_id: str, now: float) -> sqlite3.Row:
        """The grant row while it is live: what an OWNER-side note write needs. Notes are for
        API grants only: a terminal grant (#2056) has no thread, from either side."""
        row = con.execute("SELECT * FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()
        if row is None:
            raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
        if row["kind"] != KIND_API:
            raise Invalid(
                said(
                    f"a {row['kind']} grant has no notes",
                    "errorsFederation.store.grantHasNoNotes",
                    kind=str(row["kind"]),
                )
            )
        if row["state"] != "live" or row["expires_at"] <= now:
            raise NotGranted(said("grant ended", "errorsFederation.store.grantEndedShort"))
        return row

    def _reach(
        self, con: sqlite3.Connection, grant_id: str, peer: tuple[str, int] | None, now: float
    ) -> sqlite3.Row:
        """The live grant a note call is made under, inside the caller's transaction. ``peer``
        is ``(peer_id, revision)`` for a call a PEER causes: the grant must then serve that
        peer with that revision right now. ``None`` is this instance's own operator."""
        if peer is None:
            return self._live_grant(con, grant_id, now)
        return self._serving(con, grant_id, peer[0], "view", now, peer[1])

    @staticmethod
    def _note_change(
        con: sqlite3.Connection, grant_id: str, note_id: str, change: str, now: float
    ) -> int:
        """The next number of the grant's change counter, with its row. The counter never goes
        back: the newest rows are the ones kept, so ``MAX(seq)`` is always the last one given."""
        seq = (
            con.execute(
                "SELECT COALESCE(MAX(seq), 0) FROM note_changes WHERE grant_id = ?", (grant_id,)
            ).fetchone()[0]
            + 1
        )
        con.execute(
            "INSERT INTO note_changes (grant_id, seq, note_id, change, at) VALUES (?, ?, ?, ?, ?)",
            (grant_id, seq, note_id, change, now),
        )
        con.execute(
            "DELETE FROM note_changes WHERE grant_id = ? AND seq <= ?",
            (grant_id, seq - NOTE_CHANGES_KEPT),
        )
        return seq

    def add_note(
        self,
        *,
        grant_id: str,
        author: str,
        actor: str,
        client_key: str,
        text: str,
        peer: tuple[str, int] | None = None,
        now: float | None = None,
    ) -> tuple[Note, bool]:
        """Add a note to a grant's thread. ``(note, fresh)``. ONE transaction: the grant is
        re-read (:meth:`_reach`), the retry key is looked up (the same ``client_key`` from the
        same author returns the note that is already there; for the PEER a note the owner hid
        is :class:`NotFound`, as it is to its edit and delete), the author's hourly bound is
        counted (:class:`RateLimited`), the note and its change are written, and the oldest
        notes past :data:`NOTES_PER_GRANT_MAX` are dropped, each with a change of its own."""
        now = time.time() if now is None else now
        with self._write() as con:
            self._reach(con, grant_id, peer, now)
            row = con.execute(
                "SELECT * FROM notes WHERE grant_id = ? AND author = ? AND client_key = ?",
                (grant_id, author, client_key),
            ).fetchone()
            if row is not None:
                if peer is not None and row["hidden"]:
                    # A note the owner hid is gone from every later read by the peer, a
                    # repeat of its own add included: the one answer of `_own_note`, never
                    # the row and its text. Nothing is written and nothing un-hides.
                    raise NotFound(said("unknown note", "errorsFederation.common.unknownNote"))
                return _note_row(row), False
            recent = con.execute(
                "SELECT COUNT(*) FROM notes WHERE grant_id = ? AND author = ? AND created_at > ?",
                (grant_id, author, now - 3600),
            ).fetchone()[0]
            if recent >= NOTES_PER_AUTHOR_HOUR:
                raise RateLimited(
                    said(
                        "too many notes in the last hour", "errorsFederation.store.tooManyNotesLast"
                    )
                )
            note_id = new_grant_id()
            seq = self._note_change(con, grant_id, note_id, "add", now)
            con.execute(
                "INSERT INTO notes (note_id, grant_id, author, actor, client_key, text,"
                " created_at, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (note_id, grant_id, author, actor, client_key, text, now, seq),
            )
            over = (
                con.execute(
                    "SELECT COUNT(*) FROM notes WHERE grant_id = ?", (grant_id,)
                ).fetchone()[0]
                - NOTES_PER_GRANT_MAX
            )
            if over > 0:
                oldest = con.execute(
                    "SELECT note_id FROM notes WHERE grant_id = ? ORDER BY position LIMIT ?",
                    (grant_id, over),
                ).fetchall()
                for gone in oldest:
                    con.execute("DELETE FROM notes WHERE note_id = ?", (gone["note_id"],))
                    self._note_change(con, grant_id, gone["note_id"], "evict", now)
            row = con.execute("SELECT * FROM notes WHERE note_id = ?", (note_id,)).fetchone()
        return _note_row(row), True

    @staticmethod
    def _own_note(
        con: sqlite3.Connection, grant_id: str, note_id: str, author: str, *, peer: bool
    ) -> sqlite3.Row:
        """A note of this grant written by ``author``. Anything else (another grant's, the
        other side's, one the owner hid from the peer) is unknown: one answer."""
        row = con.execute(
            "SELECT * FROM notes WHERE note_id = ? AND grant_id = ?", (note_id, grant_id)
        ).fetchone()
        if row is None or row["author"] != author or (peer and row["hidden"]):
            raise NotFound(said("unknown note", "errorsFederation.common.unknownNote"))
        return row

    def edit_note(
        self,
        *,
        grant_id: str,
        note_id: str,
        author: str,
        text: str,
        peer: tuple[str, int] | None = None,
        now: float | None = None,
    ) -> Note:
        """The author changes their OWN note's text. A deleted note is not edited
        (:class:`Conflict`)."""
        now = time.time() if now is None else now
        with self._write() as con:
            self._reach(con, grant_id, peer, now)
            row = self._own_note(con, grant_id, note_id, author, peer=peer is not None)
            if row["deleted"]:
                raise Conflict(said("that note was deleted", "errorsFederation.store.noteDeleted"))
            if row["text"] != text:
                con.execute(
                    "UPDATE notes SET text = ?, edited_at = ? WHERE note_id = ?",
                    (text, now, note_id),
                )
                self._note_change(con, grant_id, note_id, "edit", now)
            row = con.execute("SELECT * FROM notes WHERE note_id = ?", (note_id,)).fetchone()
        return _note_row(row)

    def tombstone_note(
        self,
        *,
        grant_id: str,
        note_id: str,
        author: str,
        peer: tuple[str, int] | None = None,
        now: float | None = None,
    ) -> Note:
        """The author deletes their OWN note. The row stays as a tombstone with no text."""
        now = time.time() if now is None else now
        with self._write() as con:
            self._reach(con, grant_id, peer, now)
            row = self._own_note(con, grant_id, note_id, author, peer=peer is not None)
            if not row["deleted"]:
                con.execute(
                    "UPDATE notes SET deleted = 1, text = '', edited_at = ? WHERE note_id = ?",
                    (now, note_id),
                )
                self._note_change(con, grant_id, note_id, "delete", now)
            row = con.execute("SELECT * FROM notes WHERE note_id = ?", (note_id,)).fetchone()
        return _note_row(row)

    def hide_note(self, *, grant_id: str, note_id: str, now: float | None = None) -> Note:
        """THE OWNER hides any note of the thread: gone from every later read by the peer. It
        narrows, so it needs no live grant; hiding again changes nothing."""
        now = time.time() if now is None else now
        with self._write() as con:
            row = con.execute(
                "SELECT * FROM notes WHERE note_id = ? AND grant_id = ?", (note_id, grant_id)
            ).fetchone()
            if row is None:
                raise NotFound(said("unknown note", "errorsFederation.common.unknownNote"))
            if not row["hidden"]:
                con.execute("UPDATE notes SET hidden = 1 WHERE note_id = ?", (note_id,))
                self._note_change(con, grant_id, note_id, "hide", now)
            row = con.execute("SELECT * FROM notes WHERE note_id = ?", (note_id,)).fetchone()
        return _note_row(row)

    def mark_notes_seen(
        self,
        *,
        grant_id: str,
        reader: str,
        upto: int,
        peer: tuple[str, int] | None = None,
        now: float | None = None,
    ) -> int:
        """``reader`` (``owner`` or ``peer:<id>``) has read the other side's notes up to the
        change number ``upto``. Not a change to the thread. Returns how many became seen."""
        now = time.time() if now is None else now
        with self._write() as con:
            self._reach(con, grant_id, peer, now)
            return con.execute(
                "UPDATE notes SET seen = 1 WHERE grant_id = ? AND author != ? AND seen = 0"
                " AND position <= ?",
                (grant_id, reader, upto),
            ).rowcount

    @staticmethod
    def _unread(con: sqlite3.Connection, grant_id: str, reader: str) -> int:
        return con.execute(
            "SELECT COUNT(*) FROM notes WHERE grant_id = ? AND author != ? AND seen = 0"
            " AND deleted = 0 AND hidden = 0",
            (grant_id, reader),
        ).fetchone()[0]

    def unread_notes(self, grant_id: str, reader: str) -> int:
        """Notes of the OTHER side that ``reader`` has not read and could still read."""
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        with self._connect() as con:
            return self._unread(con, grant_id, reader)

    def note_page(
        self,
        *,
        grant_id: str,
        after_seq: int,
        limit: int,
        reader: str,
        cursor: str | None = None,
        peer: tuple[str, int] | None = None,
        now: float | None = None,
    ) -> dict:
        """What changed in a thread after the change number ``after_seq``, in ONE read
        transaction that also re-reads the grant (:meth:`_reach`).

        ``{"reset", "seq", "newest", "entries", "more", "unread"}``. ``entries`` is a list of
        ``(seq, note_id, Note | None)``: the note as it is NOW, or ``None`` when its row is
        gone (evicted). A reader that only ever asks "what changed since" therefore receives an
        edit, a hide and a tombstone of an old note, and an eviction.

        ``reset`` is true when the changes after ``after_seq`` are no longer all retained (or
        the cursor is from a future this thread never had), and when ``cursor`` continues such
        a listing: ``entries`` are then the CURRENT notes in thread order after the note
        ``cursor``, each with its own position as ``seq``, and the caller replaces what it has.
        A ``cursor`` that no longer names a note starts the listing again."""
        now = time.time() if now is None else now
        with self._read() as con:
            self._reach(con, grant_id, peer, now)
            bounds = con.execute(
                "SELECT COALESCE(MAX(seq), 0) AS newest, MIN(seq) AS floor FROM note_changes"
                " WHERE grant_id = ?",
                (grant_id,),
            ).fetchone()
            newest, floor = bounds["newest"], bounds["floor"]
            unread = self._unread(con, grant_id, reader)
            start = None
            if cursor is not None:
                at = con.execute(
                    "SELECT position FROM notes WHERE note_id = ? AND grant_id = ?",
                    (cursor, grant_id),
                ).fetchone()
                start = at["position"] if at is not None else 0
            lost = after_seq > newest or (floor is not None and after_seq + 1 < floor)
            if start is not None or lost:
                rows = con.execute(
                    "SELECT * FROM notes WHERE grant_id = ? AND position > ?"
                    " ORDER BY position LIMIT ?",
                    (grant_id, start or 0, limit + 1),
                ).fetchall()
                page = rows[:limit]
                first_page = start is None or start == 0
                return {
                    "reset": True,
                    # The first page fixes the number the caller continues from; a later page
                    # hands the caller's own number back.
                    "seq": newest if first_page or after_seq > newest else after_seq,
                    "newest": newest,
                    "entries": [(r["position"], r["note_id"], _note_row(r)) for r in page],
                    "more": len(rows) > limit,
                    "unread": unread,
                }
            changes = con.execute(
                "SELECT seq, note_id FROM note_changes WHERE grant_id = ? AND seq > ?"
                " ORDER BY seq LIMIT ?",
                (grant_id, after_seq, limit),
            ).fetchall()
            last: dict[str, int] = {}
            for change in changes:
                last[change["note_id"]] = change["seq"]  # the newest change of each note wins
            entries = []
            for note_id, seq in sorted(last.items(), key=lambda item: item[1]):
                row = con.execute("SELECT * FROM notes WHERE note_id = ?", (note_id,)).fetchone()
                entries.append((seq, note_id, _note_row(row) if row is not None else None))
            covered = changes[-1]["seq"] if changes else max(after_seq, 0)
            return {
                "reset": False,
                "seq": covered if changes else newest,
                "newest": newest,
                "entries": entries,
                "more": bool(changes) and covered < newest,
                "unread": unread,
            }

    def owner_notes(
        self, grant_id: str, *, now: float | None = None
    ) -> tuple[Grant, list[Note], int]:
        """``(grant, notes, newest change number)``: the whole thread for THIS instance's
        operator, hidden notes included. Readable
        while the grant is live and for :data:`NOTES_GRACE_S` after it ended; no verb calls
        this."""
        now = time.time() if now is None else now
        if not self.db_path.exists():
            raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
        with self._read() as con:
            grant = con.execute("SELECT * FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()
            if grant is None:
                raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
            ended = grant["ended_at"]
            if ended is None and grant["expires_at"] <= now:
                ended = grant["expires_at"]  # expired and not swept yet
            if ended is not None and ended + NOTES_GRACE_S <= now:
                raise NotFound(
                    said(
                        "this share's notes were deleted",
                        "errorsFederation.store.shareNotesWereDeleted",
                    )
                )
            rows = con.execute(
                "SELECT * FROM notes WHERE grant_id = ? ORDER BY position", (grant_id,)
            ).fetchall()
            newest = con.execute(
                "SELECT COALESCE(MAX(seq), 0) FROM note_changes WHERE grant_id = ?", (grant_id,)
            ).fetchone()[0]
        return _grant(grant), [_note_row(r) for r in rows], int(newest)

    def note_grants_unread(
        self, reader: str = AUTHOR_OWNER, *, now: float | None = None
    ) -> dict[str, int]:
        """``{grant_id: notes of the other side that ``reader`` has not read}`` over the LIVE
        grants: for the owner (every grant), what its bell row for a thread is decided on; for
        ``peer:<id>`` (that peer's grants), which threads it is hinted about."""
        if not self.db_path.exists():
            return {}  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            rows = con.execute(
                "SELECT n.grant_id AS grant_id, COUNT(*) AS unread FROM notes n"
                " JOIN grants g ON g.grant_id = n.grant_id"
                " WHERE g.state = 'live' AND g.expires_at > ? AND n.author != ?"
                " AND (? = 'owner' OR g.principal = ?)"
                " AND n.seen = 0 AND n.deleted = 0 AND n.hidden = 0 GROUP BY n.grant_id",
                (now, reader, reader, reader),
            ).fetchall()
        return {r["grant_id"]: int(r["unread"]) for r in rows}

    def purge_notes(self, *, now: float | None = None) -> int:
        """The sweep: delete the notes (and their changes) of grants that ended more than
        :data:`NOTES_GRACE_S` ago. Returns how many notes went."""
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        now = time.time() if now is None else now
        ended = (
            "SELECT grant_id FROM grants WHERE state != 'live' AND ended_at IS NOT NULL"
            " AND ended_at <= ?"
        )
        with self._connect() as con:
            due = con.execute(
                f"SELECT 1 FROM notes WHERE grant_id IN ({ended}) LIMIT 1",  # noqa: S608 — fixed
                (now - NOTES_GRACE_S,),
            ).fetchone()
            stale = con.execute(
                f"SELECT 1 FROM note_changes WHERE grant_id IN ({ended}) LIMIT 1",  # noqa: S608
                (now - NOTES_GRACE_S,),
            ).fetchone()
        if due is None and stale is None:
            return 0  # the common round: no write lock taken
        with self._write() as con:
            gone = con.execute(
                f"DELETE FROM notes WHERE grant_id IN ({ended})",  # noqa: S608 — fixed fragment
                (now - NOTES_GRACE_S,),
            ).rowcount
            con.execute(
                f"DELETE FROM note_changes WHERE grant_id IN ({ended})",  # noqa: S608
                (now - NOTES_GRACE_S,),
            )
        return gone

    # ── the mirror (receiving side) ───────────────────────────────────
    @staticmethod
    def _epoch_key(peer_id: str) -> str:
        return f"remote_epoch:{peer_id}"

    def remote_epoch(self, peer_id: str) -> int:
        """How many confirmed leaves this instance has recorded for ``peer_id``'s mirror
        (:meth:`drop_remote`). A refresh reads it BEFORE it asks the owner for its list and
        hands it to :meth:`swap_remote`, which refuses a list read before a leave. Durable (a
        ``meta`` row), so the order holds across processes and restarts."""
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT value FROM meta WHERE key = ?", (self._epoch_key(peer_id),)
            ).fetchone()
        return int(row[0]) if row else 0

    @staticmethod
    def _replace_rows(con: sqlite3.Connection, peer_id: str, rows: list[dict], now: float) -> None:
        con.execute("DELETE FROM remote_shares WHERE peer_id = ?", (peer_id,))
        con.executemany(
            "INSERT INTO remote_shares (peer_id, grant_id, engine, native_id, title, level,"
            " expires_at, revision, seen_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                (
                    peer_id,
                    r["grant_id"],
                    r["engine"],
                    r["native_id"],
                    r["title"],
                    r["level"],
                    r["expires_at"],
                    r["revision"],
                    now,
                    r["kind"],
                )
                for r in rows
            ],
        )

    def replace_remote(self, peer_id: str, rows: list[dict], *, now: float | None = None) -> bool:
        """Replace everything ``peer_id`` shares with this instance, in ONE transaction. Refused
        (``False``, nothing changed) for a peer that is not trusted any more: its rows already
        left with the revoke. Unconditional: a list READ FROM THE OWNER goes through
        :meth:`swap_remote`, which orders it against a confirmed leave."""
        now = time.time() if now is None else now
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None or peer["state"] != "trusted":
                return False
            self._replace_rows(con, peer_id, rows, now)
        return True

    def swap_remote(
        self, peer_id: str, rows: list[dict], *, epoch: int, now: float | None = None
    ) -> list[RemoteShare] | None:
        """:meth:`replace_remote` for a list a refresh read from the owner, ORDERED against a
        confirmed leave (#2201). ``epoch`` is :meth:`remote_epoch` as the refresh read it before
        it asked the owner. Inside the one write transaction:

        * the epoch moved (a leave was confirmed since): the list may have been read before the
          owner ended that grant, so NOTHING of it is written and :class:`StaleMirror` is
          raised. Not the left grant alone: a list from before the leave is refused whole, as
          every failed refresh is, and the caller reads the owner's list again;
        * the peer is not trusted any more: ``None``, nothing changed;
        * otherwise the rows are replaced, and the rows AS THEY WERE in this same transaction
          are returned: what is announced as new or ended is judged against exactly what was
          replaced, never against a read made beside the write."""
        now = time.time() if now is None else now
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None or peer["state"] != "trusted":
                return None
            held = con.execute(
                "SELECT value FROM meta WHERE key = ?", (self._epoch_key(peer_id),)
            ).fetchone()
            if (int(held[0]) if held else 0) != epoch:
                raise StaleMirror()
            before = con.execute(
                "SELECT * FROM remote_shares WHERE peer_id = ? ORDER BY grant_id", (peer_id,)
            ).fetchall()
            self._replace_rows(con, peer_id, rows, now)
        return [_remote(r) for r in before]

    def drop_remote(self, peer_id: str, grant_id: str) -> bool:
        """Remove ONE mirrored row: the owner answered that this instance left that share
        (#2201). The same transaction moves the peer's mirror epoch, also when no row was
        there, so a list a refresh read before this can never be written after it
        (:meth:`swap_remote`). Nothing else calls it: a row otherwise leaves only with a
        complete refresh or with its peer's revoke."""
        with self._write() as con:
            cur = con.execute(
                "DELETE FROM remote_shares WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            )
            con.execute(
                "INSERT INTO meta (key, value) VALUES (?, 1)"
                " ON CONFLICT(key) DO UPDATE SET value = value + 1",
                (self._epoch_key(peer_id),),
            )
            return cur.rowcount > 0

    def list_remote(self, peer_id: str | None = None) -> list[RemoteShare]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM remote_shares WHERE (? IS NULL OR peer_id = ?)"
                " ORDER BY peer_id, grant_id",
                (peer_id, peer_id),
            ).fetchall()
        return [_remote(r) for r in rows]

    def get_remote(self, peer_id: str, grant_id: str) -> RemoteShare | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM remote_shares WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
        return _remote(row) if row else None

    # ── library sharing, the owner's side (#2128) ─────────────────────
    @staticmethod
    def _library_bump(con: sqlite3.Connection) -> None:
        con.execute("UPDATE meta SET value = value + 1 WHERE key = 'library_generation'")

    def _end_library_grants(
        self, con: sqlite3.Connection, where: str, params: tuple, reason: str, now: float
    ) -> list[LibraryGrant]:
        """End every LIVE library grant matching ``where`` inside the caller's transaction.
        ``where`` is a fixed fragment written in this module, never input."""
        rows = con.execute(
            f"SELECT * FROM library_grants WHERE state = 'live' AND {where}",  # noqa: S608
            params,
        ).fetchall()
        state = "expired" if reason == "expired" else "revoked"
        for row in rows:
            con.execute(
                "UPDATE library_grants SET state = ?, ended_at = ?, end_reason = ?,"
                " revision = revision + 1 WHERE grant_id = ? AND state = 'live'",
                (state, now, reason, row["grant_id"]),
            )
            # #2128 P3, the same transaction: a proposal still waiting under the grant is
            # withdrawn and its bytes go. One already being applied finishes (it began first).
            con.execute(
                "UPDATE library_proposals SET state = 'withdrawn', data = NULL, decided_at = ?,"
                " detail = 'the share ended before the change was accepted'"
                " WHERE grant_id = ? AND state = 'pending'",
                (now, row["grant_id"]),
            )
        if rows:
            self._library_bump(con)
        return [_library_grant(r) for r in rows]

    def library_generation(self) -> int:
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute("SELECT value FROM meta WHERE key = 'library_generation'").fetchone()
        return int(row[0]) if row else 0

    def create_library_grant(
        self,
        *,
        item_kind: str,
        item_id: str,
        peer_id: str,
        level: str,
        expires_at: float | None,
        max_per_peer: int,
        now: float | None = None,
    ) -> LibraryGrant:
        """Insert a live library grant in ONE transaction that re-reads the peer's state: never
        for a peer whose revoke already committed, and a later revoke ends it. What may be
        shared (the item, its kind, the level) is the caller's (``library.create_grant``)."""
        if item_kind not in LIBRARY_KINDS_STORED or level not in LIBRARY_LEVELS_STORED:
            raise Invalid(
                said(
                    "unknown library kind or level",
                    "errorsFederation.store.unknownLibraryKindLevel",
                )
            )
        now = time.time() if now is None else now
        principal = principal_of(peer_id)
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None:
                raise NotFound()
            if peer["state"] != "trusted":
                raise Conflict(
                    said(
                        "this peer is no longer trusted",
                        "errorsFederation.common.peerLongerTrusted",
                    )
                )
            self._end_library_grants(
                con,
                "principal = ? AND expires_at IS NOT NULL AND expires_at <= ?",
                (principal, now),
                "expired",
                now,
            )
            if con.execute(
                "SELECT 1 FROM library_grants WHERE item_kind = ? AND item_id = ?"
                " AND principal = ? AND state = 'live'",
                (item_kind, item_id, principal),
            ).fetchone():
                raise Conflict(
                    said(
                        "this item is already shared with this peer",
                        "errorsFederation.store.itemAlreadySharedPeer",
                    )
                )
            count = con.execute(
                "SELECT COUNT(*) FROM library_grants WHERE principal = ? AND state = 'live'",
                (principal,),
            ).fetchone()[0]
            if count >= max_per_peer:
                raise Conflict(
                    said(
                        f"at most {max_per_peer} Library items can be shared with one peer",
                        "errorsFederation.store.mostLibraryItemsShared",
                        maxPerPeer=str(max_per_peer),
                    )
                )
            grant_id = new_grant_id()
            con.execute(
                "INSERT INTO library_grants (grant_id, item_kind, item_id, principal, level,"
                " expires_at, revision, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, 'live', ?)",
                (grant_id, item_kind, item_id, principal, level, expires_at, now),
            )
            self._library_bump(con)
            row = con.execute(
                "SELECT * FROM library_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone()
        return _library_grant(row)

    def revoke_library_grant(self, grant_id: str, *, now: float | None = None) -> LibraryGrant:
        """End one library grant. Idempotent; any process may call it."""
        now = time.time() if now is None else now
        with self._write() as con:
            if (
                con.execute(
                    "SELECT 1 FROM library_grants WHERE grant_id = ?", (grant_id,)
                ).fetchone()
                is None
            ):
                raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
            self._end_library_grants(con, "grant_id = ?", (grant_id,), "revoked", now)
            row = con.execute(
                "SELECT * FROM library_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone()
        return _library_grant(row)

    def expire_library_grants(self, *, now: float | None = None) -> list[LibraryGrant]:
        """Tidy what expired. The per-call check never depends on this having run."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:  # a plain read first: the round asks every tick
            due = con.execute(
                "SELECT 1 FROM library_grants WHERE state = 'live' AND expires_at IS NOT NULL"
                " AND expires_at <= ? LIMIT 1",
                (now,),
            ).fetchone()
        if due is None:
            return []
        with self._write() as con:
            return self._end_library_grants(
                con, "expires_at IS NOT NULL AND expires_at <= ?", (now,), "expired", now
            )

    def get_library_grant(self, grant_id: str) -> LibraryGrant | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM library_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone()
        return _library_grant(row) if row else None

    def library_grant_and_peer_state(
        self, grant_id: str, peer_id: str
    ) -> tuple[LibraryGrant | None, str | None]:
        """What the library per-call check reads, in ONE statement (as
        :meth:`grant_and_peer_state`). A plain read."""
        if not self.db_path.exists():
            return None, None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT g.*, (SELECT state FROM peers WHERE peer_id = ?) AS peer_state"
                " FROM (SELECT 1) LEFT JOIN library_grants g ON g.grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
        if row is None:
            return None, None
        grant = _library_grant(row) if row["grant_id"] is not None else None
        return grant, row["peer_state"]

    def list_library_grants(
        self, *, peer_id: str | None = None, now: float | None = None
    ) -> list[LibraryGrant]:
        """The live library grants (to one peer, or all), oldest first."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM library_grants WHERE state = 'live'"
                " AND (expires_at IS NULL OR expires_at > ?)"
                " AND (? IS NULL OR principal = ?) ORDER BY created_at, grant_id",
                (now, peer_id and principal_of(peer_id), peer_id and principal_of(peer_id)),
            ).fetchall()
        return [_library_grant(r) for r in rows]

    def live_library_grants_of(
        self, peer_id: str, *, after: str | None = None, now: float | None = None
    ) -> tuple[int, str | None, list[LibraryGrant]]:
        """``(library generation, the peer's state, its live library grants after ``after`` in
        grant-id order)``, in one transaction so the generation belongs to exactly these rows."""
        if not self.db_path.exists():
            return 0, None, []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._read() as con:
            generation = int(
                con.execute("SELECT value FROM meta WHERE key = 'library_generation'").fetchone()[0]
            )
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            rows = con.execute(
                "SELECT * FROM library_grants WHERE principal = ? AND state = 'live'"
                " AND (expires_at IS NULL OR expires_at > ?) AND grant_id > ?"
                " ORDER BY grant_id",
                (principal_of(peer_id), now, after or ""),
            ).fetchall()
        return generation, (peer["state"] if peer else None), [_library_grant(r) for r in rows]

    # ── library sharing, the receiving side (#2128) ───────────────────
    @staticmethod
    def _detach_mirror(
        con: sqlite3.Connection, peer_id: str, grant_id: str, reason: str, now: float
    ) -> None:
        """The share ended (or the operator stopped syncing): the row stays as ``detached``, the
        grant's uses and its waiting update go, and every mirrored item no other live grant of
        this peer still needs leaves the mirror map. The local items themselves are untouched:
        they stay under their ids as ordinary local copies. Inside the caller's transaction."""
        con.execute(
            "UPDATE library_mirrors SET state = 'detached', end_reason = ?, updated_at = ?"
            " WHERE peer_id = ? AND grant_id = ? AND state = 'shared'",
            (reason, now, peer_id, grant_id),
        )
        con.execute(
            "DELETE FROM library_mirror_uses WHERE peer_id = ? AND grant_id = ?",
            (peer_id, grant_id),
        )
        con.execute(
            "DELETE FROM library_staged WHERE peer_id = ? AND grant_id = ?", (peer_id, grant_id)
        )
        # #2128 P3: a change still being sent, or waiting for the owner, is withdrawn here too
        # (the owner withdraws its side when the grant ends).
        con.execute(
            "UPDATE library_outbox SET state = 'withdrawn', data = NULL, updated_at = ?,"
            " detail = 'the share ended before the owner accepted the change'"
            " WHERE peer_id = ? AND grant_id = ? AND state IN ('sending', 'pending')",
            (now, peer_id, grant_id),
        )
        con.execute(
            "DELETE FROM library_mirror_items WHERE peer_id = ? AND NOT EXISTS ("
            " SELECT 1 FROM library_mirror_uses u WHERE u.peer_id = library_mirror_items.peer_id"
            " AND u.item_kind = library_mirror_items.item_kind"
            " AND u.owner_item_id = library_mirror_items.owner_item_id)",
            (peer_id,),
        )

    def swap_library_mirrors(
        self, peer_id: str, entries: list[dict], *, now: float | None = None
    ) -> list[str] | None:
        """Apply a COMPLETE ``library.list`` from ``peer_id`` in ONE transaction: a listed grant
        gets (or refreshes) its row; a ``shared`` row the list no longer has is detached. A row
        that is already ``detached`` stays so (the operator stopped syncing it, or it ended).
        Returns the grant ids detached here, or ``None`` (nothing written) for a peer that is not
        trusted any more."""
        now = time.time() if now is None else now
        detached: list[str] = []
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None or peer["state"] != "trusted":
                return None
            listed = set()
            for e in entries:
                listed.add(e["grant_id"])
                if e.get("unavailable"):
                    # The owner lists the grant but can't send it right now (its scan refused
                    # it, or the item can't be read): still shared, nothing else is known.
                    continue
                row = con.execute(
                    "SELECT state FROM library_mirrors WHERE peer_id = ? AND grant_id = ?",
                    (peer_id, e["grant_id"]),
                ).fetchone()
                if row is None:
                    con.execute(
                        "INSERT INTO library_mirrors (peer_id, grant_id, item_kind, owner_item_id,"
                        " title, level, grant_revision, content, state, created_at, updated_at)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'shared', ?, ?)",
                        (
                            peer_id,
                            e["grant_id"],
                            e["kind"],
                            e["id"],
                            e["title"],
                            e["level"],
                            e["revision"],
                            e["content"],
                            now,
                            now,
                        ),
                    )
                elif row["state"] == "shared":
                    # The owner id is refreshed too: a template travels under a slug of its
                    # name, which a rename changes (#2128 P4b; its mirror is keyed by grant).
                    con.execute(
                        "UPDATE library_mirrors SET owner_item_id = ?, title = ?, level = ?,"
                        " grant_revision = ?, content = ?, updated_at = ?"
                        " WHERE peer_id = ? AND grant_id = ?",
                        (
                            e["id"],
                            e["title"],
                            e["level"],
                            e["revision"],
                            e["content"],
                            now,
                            peer_id,
                            e["grant_id"],
                        ),
                    )
            for row in con.execute(
                "SELECT grant_id FROM library_mirrors WHERE peer_id = ? AND state = 'shared'",
                (peer_id,),
            ).fetchall():
                if row["grant_id"] not in listed:
                    self._detach_mirror(con, peer_id, row["grant_id"], "ended", now)
                    detached.append(row["grant_id"])
        return detached

    def stop_library_mirror(self, peer_id: str, grant_id: str) -> LibraryMirror:
        """The operator's *Stop syncing*: detach one mirror (its copies stay, editable)."""
        with self._write() as con:
            row = con.execute(
                "SELECT * FROM library_mirrors WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
            if row is None:
                raise NotFound(
                    said("unknown shared item", "errorsFederation.common.unknownSharedItem")
                )
            self._detach_mirror(con, peer_id, grant_id, "stopped", time.time())
            row = con.execute(
                "SELECT * FROM library_mirrors WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
        return _library_mirror(row)

    def set_library_apply_mode(self, peer_id: str, grant_id: str, mode: str) -> LibraryMirror:
        if mode not in LIBRARY_APPLY_MODES:
            raise Invalid(
                said("apply mode is review or auto", "errorsFederation.store.applyModeReviewAuto")
            )
        with self._write() as con:
            cur = con.execute(
                "UPDATE library_mirrors SET apply_mode = ?, updated_at = ?"
                " WHERE peer_id = ? AND grant_id = ? AND state = 'shared'",
                (mode, time.time(), peer_id, grant_id),
            )
            if cur.rowcount == 0:
                raise NotFound(
                    said("unknown shared item", "errorsFederation.common.unknownSharedItem")
                )
            row = con.execute(
                "SELECT * FROM library_mirrors WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
        return _library_mirror(row)

    def library_mirrors(self, peer_id: str | None = None) -> list[LibraryMirror]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM library_mirrors WHERE (? IS NULL OR peer_id = ?)"
                " ORDER BY peer_id, created_at, grant_id",
                (peer_id, peer_id),
            ).fetchall()
        return [_library_mirror(r) for r in rows]

    def library_mirror(self, peer_id: str, grant_id: str) -> LibraryMirror | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM library_mirrors WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
        return _library_mirror(row) if row else None

    def library_mirror_items(self, peer_id: str | None = None) -> list[dict]:
        """The mirror map (of one peer, or all): ``{peer_id, item_kind, owner_item_id,
        local_id, owner_revision, local_revision}`` per mirrored item."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM library_mirror_items WHERE (? IS NULL OR peer_id = ?)"
                " ORDER BY peer_id, item_kind, owner_item_id",
                (peer_id, peer_id),
            ).fetchall()
        return [dict(r) for r in rows]

    def library_mirror_uses(self, peer_id: str, grant_id: str) -> list[tuple[str, str]]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT item_kind, owner_item_id FROM library_mirror_uses"
                " WHERE peer_id = ? AND grant_id = ? ORDER BY item_kind, owner_item_id",
                (peer_id, grant_id),
            ).fetchall()
        return [(r["item_kind"], r["owner_item_id"]) for r in rows]

    def is_synced_mirror(self, item_kind: str, local_id: str) -> bool:
        """Whether ``local_id`` is a mirror a peer keeps in sync right now (it is in the mirror
        map). A detached copy is not: it is an ordinary local item."""
        if not self.db_path.exists():
            return False  # never used: reading creates nothing
        with self._connect() as con:
            return (
                con.execute(
                    "SELECT 1 FROM library_mirror_items WHERE item_kind = ? AND local_id = ?",
                    (item_kind, local_id),
                ).fetchone()
                is not None
            )

    def stage_library_update(
        self,
        *,
        peer_id: str,
        grant_id: str,
        content: str,
        digest: str,
        size: int,
        base: dict,
        now: float | None = None,
    ) -> bool:
        """Record one verified update for a ``shared`` mirror, replacing a waiting one (a newer
        update replaces a waiting one). ``False``, nothing written, when the mirror is not
        shared any more."""
        now = time.time() if now is None else now
        doc = json.dumps(base, separators=(",", ":"), sort_keys=True)
        with self._write() as con:
            row = con.execute(
                "SELECT state FROM library_mirrors WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
            if row is None or row["state"] != "shared":
                return False
            con.execute(
                "INSERT INTO library_staged (peer_id, grant_id, content, digest, size, base,"
                " staged_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(peer_id, grant_id) DO UPDATE"
                " SET content = excluded.content, digest = excluded.digest, size = excluded.size,"
                " base = excluded.base, staged_at = excluded.staged_at",
                (peer_id, grant_id, content, digest, size, doc, now),
            )
        return True

    def library_staged(self, peer_id: str, grant_id: str) -> LibraryStaged | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM library_staged WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
        return _library_staged(row) if row else None

    def library_staged_all(self) -> list[LibraryStaged]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute("SELECT * FROM library_staged").fetchall()
        return [_library_staged(r) for r in rows]

    def drop_library_staged(self, peer_id: str, grant_id: str, digest: str) -> bool:
        """Remove a waiting update, only while it is still the one named by ``digest``."""
        with self._write() as con:
            cur = con.execute(
                "DELETE FROM library_staged WHERE peer_id = ? AND grant_id = ? AND digest = ?",
                (peer_id, grant_id, digest),
            )
            return cur.rowcount > 0

    # The apply journal. Each step is its own durable transaction, written BEFORE the store
    # write it covers, so a crash between two writes leaves exactly what a rollback needs.
    def open_library_apply(self, apply_id: str, peer_id: str, grant_id: str, digest: str) -> None:
        with self._write() as con:
            con.execute(
                "INSERT INTO library_applies (apply_id, peer_id, grant_id, digest, created_at)"
                " VALUES (?, ?, ?, ?, ?)",
                (apply_id, peer_id, grant_id, digest, time.time()),
            )

    def journal_library_write(
        self,
        apply_id: str,
        seq: int,
        *,
        item_kind: str,
        local_id: str,
        previous: bytes | None,
        previous_revision: str | None,
        written_revision: str,
    ) -> None:
        with self._write() as con:
            con.execute(
                "INSERT INTO library_journal (apply_id, seq, item_kind, local_id, previous,"
                " previous_revision, written_revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (apply_id, seq, item_kind, local_id, previous, previous_revision, written_revision),
            )

    def open_library_applies(self) -> list[dict]:
        """Every apply without its commit, with its journal rows in write order."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._read() as con:
            applies = con.execute("SELECT * FROM library_applies ORDER BY created_at").fetchall()
            out = []
            for a in applies:
                rows = con.execute(
                    "SELECT * FROM library_journal WHERE apply_id = ? ORDER BY seq",
                    (a["apply_id"],),
                ).fetchall()
                out.append({**dict(a), "journal": [dict(r) for r in rows]})
        return out

    def close_library_apply(self, apply_id: str) -> None:
        """Forget an apply that was rolled back (its journal served its purpose)."""
        with self._write() as con:
            con.execute("DELETE FROM library_journal WHERE apply_id = ?", (apply_id,))
            con.execute("DELETE FROM library_applies WHERE apply_id = ?", (apply_id,))

    def commit_library_apply(
        self,
        apply_id: str,
        *,
        peer_id: str,
        grant_id: str,
        content: str,
        digest: str,
        root_local_id: str,
        items: list[dict],
        require_auto: bool = False,
        now: float | None = None,
    ) -> None:
        """THE commit record of an apply, in ONE transaction: the mirror map takes every item
        written, the grant's uses become exactly this closure, the mirror row records what it
        now holds, the waiting update and the journal go. ``items`` are ``{item_kind,
        owner_item_id, local_id, owner_revision, local_revision}``.

        It re-checks, inside the same transaction, what authorized the apply: the update named
        by ``digest`` is still the one waiting (not rejected or replaced), the share is still
        ``shared`` (not stopped, revoked or unpaired) and, for an automatic apply
        (``require_auto``), auto-apply is still on. Any of them failing raises
        :class:`Ineligible` and writes NOTHING: the caller rolls the files back."""
        now = time.time() if now is None else now
        with self._write() as con:
            row = con.execute(
                "SELECT state, apply_mode FROM library_mirrors WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
            if row is None or row["state"] != "shared":
                raise Ineligible(
                    said(
                        "this item is no longer shared", "errorsFederation.common.itemLongerShared"
                    )
                )
            if require_auto and row["apply_mode"] != "auto":
                raise Ineligible(
                    said(
                        "this share's updates wait for review",
                        "errorsFederation.common.shareUpdatesWaitReview",
                    )
                )
            if (
                con.execute(
                    "SELECT 1 FROM library_staged WHERE peer_id = ? AND grant_id = ?"
                    " AND digest = ?",
                    (peer_id, grant_id, digest),
                ).fetchone()
                is None
            ):
                raise Ineligible(
                    said(
                        "that update is no longer waiting",
                        "errorsFederation.common.updateLongerWaiting",
                    )
                )
            con.execute(
                "DELETE FROM library_mirror_uses WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            )
            for it in items:
                con.execute(
                    "INSERT INTO library_mirror_items (peer_id, item_kind, owner_item_id,"
                    " local_id, owner_revision, local_revision, updated_at)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(peer_id, item_kind,"
                    " owner_item_id) DO UPDATE SET local_id = excluded.local_id,"
                    " owner_revision = excluded.owner_revision,"
                    " local_revision = excluded.local_revision,"
                    " updated_at = excluded.updated_at",
                    (
                        peer_id,
                        it["item_kind"],
                        it["owner_item_id"],
                        it["local_id"],
                        it["owner_revision"],
                        it["local_revision"],
                        now,
                    ),
                )
                con.execute(
                    "INSERT OR IGNORE INTO library_mirror_uses (peer_id, grant_id, item_kind,"
                    " owner_item_id) VALUES (?, ?, ?, ?)",
                    (peer_id, grant_id, it["item_kind"], it["owner_item_id"]),
                )
            con.execute(
                "UPDATE library_mirrors SET applied = ?, local_id = ?, updated_at = ?"
                " WHERE peer_id = ? AND grant_id = ?",
                (content, root_local_id, now, peer_id, grant_id),
            )
            # Items the closure no longer needs and no other grant uses leave the map
            # (their local copies stay, detached).
            con.execute(
                "DELETE FROM library_mirror_items WHERE peer_id = ? AND NOT EXISTS ("
                " SELECT 1 FROM library_mirror_uses u"
                " WHERE u.peer_id = library_mirror_items.peer_id"
                " AND u.item_kind = library_mirror_items.item_kind"
                " AND u.owner_item_id = library_mirror_items.owner_item_id)",
                (peer_id,),
            )
            con.execute(
                "DELETE FROM library_staged WHERE peer_id = ? AND grant_id = ? AND digest = ?",
                (peer_id, grant_id, digest),
            )
            con.execute("DELETE FROM library_journal WHERE apply_id = ?", (apply_id,))
            con.execute("DELETE FROM library_applies WHERE apply_id = ?", (apply_id,))

    def reject_library_update(self, peer_id: str, grant_id: str, digest: str) -> bool:
        """The operator turned the waiting update down: it goes, and its content revision is
        remembered so it is not fetched again (a newer one is). Only while it is the update
        named by ``digest``."""
        with self._write() as con:
            row = con.execute(
                "SELECT content FROM library_staged WHERE peer_id = ? AND grant_id = ?"
                " AND digest = ?",
                (peer_id, grant_id, digest),
            ).fetchone()
            if row is None:
                return False
            con.execute(
                "DELETE FROM library_staged WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            )
            con.execute(
                "UPDATE library_mirrors SET rejected = ?, updated_at = ?"
                " WHERE peer_id = ? AND grant_id = ?",
                (row["content"], time.time(), peer_id, grant_id),
            )
        return True

    # ── library sharing at edit, the owner's side (#2128 P3) ──────────
    def set_library_grant_apply_mode(self, grant_id: str, mode: str) -> LibraryGrant:
        """Whether proposals under a live ``edit`` grant wait for the owner's review (the
        default) or apply on arrival. Moves the grant's revision (the peer is told)."""
        if mode not in LIBRARY_APPLY_MODES:
            raise Invalid(
                said("apply mode is review or auto", "errorsFederation.store.applyModeReviewAuto")
            )
        with self._write() as con:
            row = con.execute(
                "SELECT * FROM library_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone()
            if row is None or row["state"] != "live":
                raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
            if row["level"] != "edit":
                raise Invalid(
                    said(
                        "only a share with edit access takes proposed changes",
                        "errorsFederation.store.shareEditAccessTakes",
                    )
                )
            if row["apply_mode"] != mode:
                con.execute(
                    "UPDATE library_grants SET apply_mode = ?, revision = revision + 1"
                    " WHERE grant_id = ?",
                    (mode, grant_id),
                )
                self._library_bump(con)
            row = con.execute(
                "SELECT * FROM library_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone()
        return _library_grant(row)

    @staticmethod
    def _editable(con: sqlite3.Connection, peer_id: str, grant_id: str, now: float) -> str | None:
        """Why a proposal under ``grant_id`` from ``peer_id`` can't be taken or applied right
        now, or ``None``: the peer is trusted and the grant is ITS live, unexpired ``edit``
        grant. Inside the caller's transaction."""
        peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
        if peer is None or peer["state"] != "trusted":
            return said("the peer is no longer trusted", "errorsFederation.store.editPeerUntrusted")
        g = con.execute("SELECT * FROM library_grants WHERE grant_id = ?", (grant_id,)).fetchone()
        if g is None or g["principal"] != principal_of(peer_id) or g["state"] != "live":
            return said("the share ended", "errorsFederation.store.editShareEnded")
        if g["expires_at"] is not None and g["expires_at"] <= now:
            return said("the share expired", "errorsFederation.store.editShareExpired")
        if g["level"] != "edit":
            return said("the share no longer allows edits", "errorsFederation.store.editNotAllowed")
        return None

    def record_library_proposal(
        self,
        *,
        peer_id: str,
        operation_id: str,
        grant_id: str,
        item_kind: str,
        item_id: str,
        title: str,
        base_revision: str,
        revision: str,
        digest: str,
        size: int,
        data: bytes | None,
        state: str,
        detail: str | None,
        max_pending: int,
        now: float | None = None,
    ) -> LibraryProposal:
        """Store a received proposal and return it, in ONE transaction that re-reads the grant:
        never under a grant that ended, and a later end withdraws it. A repeat of
        ``operation_id`` returns the stored proposal unchanged (one id is one proposal).
        :class:`Ineligible` when the grant no longer takes proposals (nothing stored)."""
        if state not in ("pending", "stale", "refused"):
            raise Invalid(
                said(
                    "a proposal arrives pending, stale or refused",
                    "errorsFederation.store.proposalArrivesPendingStale",
                )
            )
        now = time.time() if now is None else now
        with self._write() as con:
            row = con.execute(
                f"SELECT {_PROPOSAL_COLS} FROM library_proposals"  # noqa: S608
                " WHERE peer_id = ? AND operation_id = ?",
                (peer_id, operation_id),
            ).fetchone()
            if row is not None:
                return _library_proposal(row)
            why = self._editable(con, peer_id, grant_id, now)
            if why is not None:
                raise Ineligible(why)
            if state == "pending":
                waiting = con.execute(
                    "SELECT COUNT(*) FROM library_proposals WHERE peer_id = ?"
                    " AND state IN ('pending', 'applying')",
                    (peer_id,),
                ).fetchone()[0]
                if waiting >= max_pending:
                    state, data = "refused", None
                    detail = f"{max_pending} proposed changes from you are already waiting"
            con.execute(
                "INSERT INTO library_proposals (peer_id, operation_id, grant_id, item_kind,"
                " item_id, title, base_revision, revision, digest, size, data, state, detail,"
                " received_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    peer_id,
                    operation_id,
                    grant_id,
                    item_kind,
                    item_id,
                    title,
                    base_revision,
                    revision,
                    digest,
                    size,
                    data if state == "pending" else None,
                    state,
                    detail,
                    now,
                    None if state == "pending" else now,
                ),
            )
            row = con.execute(
                f"SELECT {_PROPOSAL_COLS} FROM library_proposals"  # noqa: S608
                " WHERE peer_id = ? AND operation_id = ?",
                (peer_id, operation_id),
            ).fetchone()
        return _library_proposal(row)

    def library_proposal(self, peer_id: str, operation_id: str) -> LibraryProposal | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                f"SELECT {_PROPOSAL_COLS} FROM library_proposals"  # noqa: S608
                " WHERE peer_id = ? AND operation_id = ?",
                (peer_id, operation_id),
            ).fetchone()
        return _library_proposal(row) if row else None

    def library_proposal_data(self, peer_id: str, operation_id: str) -> bytes | None:
        with self._connect() as con:
            row = con.execute(
                "SELECT data FROM library_proposals WHERE peer_id = ? AND operation_id = ?",
                (peer_id, operation_id),
            ).fetchone()
        return bytes(row["data"]) if row and row["data"] is not None else None

    def library_proposals(self, *, limit: int = 200) -> list[LibraryProposal]:
        """Every proposal still waiting (or being applied), and the most recent decided ones,
        newest first."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                f"SELECT {_PROPOSAL_COLS} FROM library_proposals"  # noqa: S608
                " ORDER BY state NOT IN ('pending', 'applying'), received_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [_library_proposal(r) for r in rows]

    def claim_library_proposal(
        self, peer_id: str, operation_id: str, *, require_auto: bool, now: float | None = None
    ) -> LibraryProposal:
        """``pending`` -> ``applying`` in ONE transaction that re-reads the grant and the peer:
        THE fence an accept (or an automatic apply) passes before it writes. A grant that ended
        withdraws the proposal here and raises :class:`Ineligible`; so does a proposal that is
        no longer pending (decided, or claimed by a concurrent accept)."""
        now = time.time() if now is None else now
        with self._write() as con:
            row = con.execute(
                f"SELECT {_PROPOSAL_COLS} FROM library_proposals"  # noqa: S608
                " WHERE peer_id = ? AND operation_id = ?",
                (peer_id, operation_id),
            ).fetchone()
            if row is None:
                raise NotFound(said("unknown proposal", "errorsFederation.store.unknownProposal"))
            if row["state"] != "pending":
                raise Ineligible(
                    said(
                        "this proposed change is no longer waiting",
                        "errorsFederation.common.proposedChangeLongerWaiting",
                    )
                )
            why = self._editable(con, peer_id, row["grant_id"], now)
            if why is not None:
                con.execute(
                    "UPDATE library_proposals SET state = 'withdrawn', data = NULL,"
                    " decided_at = ?, detail = ? WHERE peer_id = ? AND operation_id = ?",
                    (now, why, peer_id, operation_id),
                )
                raise Ineligible(why)
            if require_auto and (
                con.execute(
                    "SELECT apply_mode FROM library_grants WHERE grant_id = ?",
                    (row["grant_id"],),
                ).fetchone()["apply_mode"]
                != "auto"
            ):
                raise Ineligible(
                    said(
                        "this share's proposed changes wait for review",
                        "errorsFederation.store.shareProposedChangesWait",
                    )
                )
            con.execute(
                "UPDATE library_proposals SET state = 'applying'"
                " WHERE peer_id = ? AND operation_id = ? AND state = 'pending'",
                (peer_id, operation_id),
            )
            row = con.execute(
                f"SELECT {_PROPOSAL_COLS} FROM library_proposals"  # noqa: S608
                " WHERE peer_id = ? AND operation_id = ?",
                (peer_id, operation_id),
            ).fetchone()
        return _library_proposal(row)

    def finish_library_proposal(
        self,
        peer_id: str,
        operation_id: str,
        state: str,
        detail: str | None = None,
        *,
        now: float | None = None,
    ) -> bool:
        """Decide a proposal: ``applying`` -> ``applied`` / ``stale`` / ``pending`` (the write
        did not happen and may be tried again), or ``pending`` -> ``rejected`` / ``stale``.
        The bytes go with every final state. False when it was not in a state that allows it."""
        allowed = {
            "applied": ("applying",),
            "stale": ("applying", "pending"),
            "pending": ("applying",),
            "rejected": ("pending",),
            "refused": ("pending",),
        }
        if state not in allowed:
            raise Invalid(said("not a decision", "errorsFederation.store.decision"))
        now = time.time() if now is None else now
        final = state != "pending"
        with self._write() as con:
            row = con.execute(
                "SELECT state FROM library_proposals WHERE peer_id = ? AND operation_id = ?",
                (peer_id, operation_id),
            ).fetchone()
            if row is None or row["state"] not in allowed[state]:
                return False
            con.execute(
                "UPDATE library_proposals SET state = ?, detail = ?,"
                " decided_at = CASE WHEN ? THEN ? ELSE decided_at END,"
                " data = CASE WHEN ? THEN NULL ELSE data END"
                " WHERE peer_id = ? AND operation_id = ?",
                (state, detail, final, now, final, peer_id, operation_id),
            )
        return True

    def applying_library_proposals(self) -> list[LibraryProposal]:
        """Proposals a crash left between their claim and their decision."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                f"SELECT {_PROPOSAL_COLS} FROM library_proposals"  # noqa: S608
                " WHERE state = 'applying'"
            ).fetchall()
        return [_library_proposal(r) for r in rows]

    # ── library sharing at edit, the proposer's side (#2128 P3) ───────
    def add_library_outbox(
        self,
        *,
        operation_id: str,
        peer_id: str,
        grant_id: str,
        item_kind: str,
        local_id: str,
        owner_item_id: str,
        base_revision: str,
        digest: str,
        size: int,
        data: bytes,
        now: float | None = None,
    ) -> LibraryOutbox:
        """Queue one proposed change in ONE transaction that re-reads the mirror: it must still
        be shared at ``edit``, and no other change to it may still be sending or waiting."""
        now = time.time() if now is None else now
        with self._write() as con:
            m = con.execute(
                "SELECT state, level FROM library_mirrors WHERE peer_id = ? AND grant_id = ?",
                (peer_id, grant_id),
            ).fetchone()
            if m is None:
                raise NotFound(
                    said("unknown shared item", "errorsFederation.common.unknownSharedItem")
                )
            if m["state"] != "shared":
                raise Conflict(
                    said(
                        "this item is no longer shared", "errorsFederation.common.itemLongerShared"
                    )
                )
            if m["level"] != "edit":
                raise Conflict(
                    said(
                        "this item is shared with you to use, not to edit",
                        "errorsFederation.common.itemSharedYouUse",
                    )
                )
            if con.execute(
                "SELECT 1 FROM library_outbox WHERE peer_id = ? AND grant_id = ?"
                " AND state IN ('sending', 'pending')",
                (peer_id, grant_id),
            ).fetchone():
                raise Conflict(
                    said(
                        "a change you proposed to this item is still waiting",
                        "errorsFederation.store.changeYouProposedItem",
                    )
                )
            con.execute(
                "INSERT INTO library_outbox (operation_id, peer_id, grant_id, item_kind, local_id,"
                " owner_item_id, base_revision, digest, size, data, state, created_at,"
                " updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sending', ?, ?)",
                (
                    operation_id,
                    peer_id,
                    grant_id,
                    item_kind,
                    local_id,
                    owner_item_id,
                    base_revision,
                    digest,
                    size,
                    data,
                    now,
                    now,
                ),
            )
            row = con.execute(
                f"SELECT {_OUTBOX_COLS} FROM library_outbox WHERE operation_id = ?",  # noqa: S608
                (operation_id,),
            ).fetchone()
        return _library_outbox(row)

    def library_outbox(self, peer_id: str | None = None) -> list[LibraryOutbox]:
        """The newest outbox row of every shared item (to one peer, or all)."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                f"SELECT {_OUTBOX_COLS} FROM library_outbox o"  # noqa: S608
                " WHERE (? IS NULL OR peer_id = ?) AND NOT EXISTS (SELECT 1 FROM library_outbox n"
                " WHERE n.peer_id = o.peer_id AND n.grant_id = o.grant_id"
                " AND (n.created_at, n.operation_id) > (o.created_at, o.operation_id))"
                " ORDER BY created_at",
                (peer_id, peer_id),
            ).fetchall()
        return [_library_outbox(r) for r in rows]

    def library_outbox_data(self, operation_id: str) -> bytes | None:
        with self._connect() as con:
            row = con.execute(
                "SELECT data FROM library_outbox WHERE operation_id = ?", (operation_id,)
            ).fetchone()
        return bytes(row["data"]) if row and row["data"] is not None else None

    def set_library_outbox(
        self, operation_id: str, state: str, detail: str | None, *, now: float | None = None
    ) -> bool:
        """Record the owner's receipt. Only a row still sending or waiting moves; the bytes go
        once the owner has them (``pending``) or the change is decided."""
        if state not in LIBRARY_OUTBOX_STATES or state == "sending":
            raise Invalid(said("not a receipt state", "errorsFederation.store.receiptState"))
        now = time.time() if now is None else now
        with self._write() as con:
            cur = con.execute(
                "UPDATE library_outbox SET state = ?, detail = ?, updated_at = ?, data = NULL"
                " WHERE operation_id = ? AND state IN ('sending', 'pending')",
                (state, detail, now, operation_id),
            )
        return cur.rowcount == 1

    # ── repository grants (host side, #2347 P2) ───────────────────────
    @staticmethod
    def _repo_event(
        con: sqlite3.Connection, grant_id: str, event: str, actor: str, now: float
    ) -> None:
        con.execute(
            "INSERT INTO repo_grant_events (grant_id, at, event, actor) VALUES (?, ?, ?, ?)",
            (grant_id, now, event, actor),
        )

    @staticmethod
    def _repo_grant_ids(con: sqlite3.Connection, where: str, params: tuple) -> list[str]:
        """The LIVE repository grants matching ``where``: the fences a write that ends or changes
        them holds (#2347 P3), so it lands wholly before a contribution's commit or after it.
        ``where`` is a fixed fragment written in this module, never input."""
        rows = con.execute(
            f"SELECT grant_id FROM repo_grants WHERE state = 'live' AND {where}",  # noqa: S608
            params,
        ).fetchall()
        return [r["grant_id"] for r in rows]

    @staticmethod
    def _repo_bump(con: sqlite3.Connection) -> None:
        con.execute("UPDATE meta SET value = value + 1 WHERE key = 'repo_generation'")

    def _end_repo_grants(
        self,
        con: sqlite3.Connection,
        where: str,
        params: tuple,
        *,
        reason: str,
        actor: str,
        now: float,
    ) -> list[RepoGrant]:
        """End every LIVE repository grant matching ``where`` inside the caller's transaction:
        the row, its event and the repository generation move together. ``where`` is a fixed
        fragment written in this module, never input."""
        rows = con.execute(
            f"SELECT * FROM repo_grants WHERE state = 'live' AND {where}",  # noqa: S608
            params,
        ).fetchall()
        state = "expired" if reason == "expired" else "revoked"
        for row in rows:
            con.execute(
                "UPDATE repo_grants SET state = ?, ended_at = ?, end_reason = ?"
                " WHERE grant_id = ? AND state = 'live'",
                (state, now, reason, row["grant_id"]),
            )
            self._repo_event(con, row["grant_id"], reason, actor, now)
        if rows:
            self._repo_bump(con)
        return [_repo_grant(r) for r in rows]

    def repo_generation(self) -> int:
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute("SELECT value FROM meta WHERE key = 'repo_generation'").fetchone()
        return int(row[0]) if row else 0

    def create_repo_grant(
        self,
        *,
        repo_id: str,
        peer_id: str,
        level: str,
        expires_at: float,
        now: float | None = None,
    ) -> RepoGrant:
        """Insert a live repository grant. ONE transaction that re-reads the peer's state: a
        grant is never created for a peer whose revoke already committed, and a revoke that
        commits later ends it. Whether the repository exists is the caller's
        (``repo_grants.create``); the per-call check asks again at every use."""
        if level not in REPO_LEVELS:
            raise Invalid(
                said("unknown repository level", "errorsFederation.store.unknownRepositoryLevel")
            )
        now = time.time() if now is None else now
        principal = principal_of(peer_id)
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None:
                raise NotFound()
            if peer["state"] != "trusted":
                raise Conflict(
                    said(
                        "this peer is no longer trusted",
                        "errorsFederation.common.peerLongerTrusted",
                    )
                )
            self._end_repo_grants(
                con,
                "principal = ? AND expires_at <= ?",
                (principal, now),
                reason="expired",
                actor="system",
                now=now,
            )
            if con.execute(
                "SELECT 1 FROM repo_grants WHERE repo_id = ? AND principal = ? AND state = 'live'",
                (repo_id, principal),
            ).fetchone():
                raise Conflict(
                    said(
                        "this instance already has access to this repository",
                        "errorsFederation.store.instanceAlreadyAccessRepository",
                    )
                )
            count = con.execute(
                "SELECT COUNT(*) FROM repo_grants WHERE principal = ? AND state = 'live'",
                (principal,),
            ).fetchone()[0]
            if count >= REPO_GRANTS_PER_PEER_MAX:
                raise Conflict(
                    said(
                        f"at most {REPO_GRANTS_PER_PEER_MAX} repositories can be shared with "
                        "one peer",
                        "errorsFederation.store.mostRepositoriesSharedOne",
                        repoGrantsPerPeerMax=REPO_GRANTS_PER_PEER_MAX,
                    )
                )
            grant_id = new_grant_id()
            con.execute(
                "INSERT INTO repo_grants (grant_id, repo_id, principal, level, expires_at,"
                " revision, state, created_at) VALUES (?, ?, ?, ?, ?, 1, 'live', ?)",
                (grant_id, repo_id, principal, level, expires_at, now),
            )
            self._repo_event(con, grant_id, "granted", "operator", now)
            self._repo_bump(con)
            row = con.execute("SELECT * FROM repo_grants WHERE grant_id = ?", (grant_id,))
            return _repo_grant(row.fetchone())

    def change_repo_grant(
        self,
        grant_id: str,
        *,
        expires_at: float,
        revision: int,
        level: str | None = None,
        now: float | None = None,
        wait: float | None = None,
    ) -> RepoGrant:
        """A new expiry, and optionally a new level, for a live repository grant. ``revision``
        is the one the operator saw; EVERY change bumps it, so a peer holding the old one is
        refused until it lists again, and an offer opened under the old one is never stored
        (#2347 P3). Holds the grant's fence around its transaction."""
        if level is not None and level not in REPO_LEVELS:
            raise Invalid(
                said("unknown repository level", "errorsFederation.store.unknownRepositoryLevel")
            )
        now = time.time() if now is None else now

        def work(con: sqlite3.Connection) -> RepoGrant:
            row = con.execute(
                "SELECT * FROM repo_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone()
            if row is None:
                raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
            if row["state"] != "live" or row["expires_at"] <= now:
                raise Conflict(said("this access has ended", "errorsFederation.store.accessEnded"))
            if row["revision"] != revision:
                raise Conflict(
                    said(
                        "this access changed since it was read",
                        "errorsFederation.store.accessChangedSinceRead",
                    )
                )
            con.execute(
                "UPDATE repo_grants SET expires_at = ?, level = ?, revision = revision + 1"
                " WHERE grant_id = ?",
                (expires_at, row["level"] if level is None else level, grant_id),
            )
            self._repo_event(con, grant_id, "changed", "operator", now)
            self._repo_bump(con)
            row = con.execute("SELECT * FROM repo_grants WHERE grant_id = ?", (grant_id,))
            return _repo_grant(row.fetchone())

        return self._with_fences(
            lambda con: self._repo_grant_ids(con, "grant_id = ?", (grant_id,)), work, wait=wait
        )

    def revoke_repo_grant(
        self, grant_id: str, *, now: float | None = None, wait: float | None = None
    ) -> RepoGrant:
        """End one repository grant, under its fence. Idempotent."""
        now = time.time() if now is None else now

        def work(con: sqlite3.Connection) -> RepoGrant:
            if not con.execute(
                "SELECT 1 FROM repo_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone():
                raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
            self._end_repo_grants(
                con, "grant_id = ?", (grant_id,), reason="revoked", actor="operator", now=now
            )
            row = con.execute("SELECT * FROM repo_grants WHERE grant_id = ?", (grant_id,))
            return _repo_grant(row.fetchone())

        return self._with_fences(
            lambda con: self._repo_grant_ids(con, "grant_id = ?", (grant_id,)), work, wait=wait
        )

    def end_repo_grants_for_repo(
        self, repo_id: str, *, now: float | None = None, wait: float | None = None
    ) -> list[RepoGrant]:
        """End every live grant of a repository the host operator deleted, under their fences."""
        if not self.db_path.exists():
            return []  # never used: a delete creates nothing here
        now = time.time() if now is None else now
        return self._with_fences(
            lambda con: self._repo_grant_ids(con, "repo_id = ?", (repo_id,)),
            lambda con: self._end_repo_grants(
                con, "repo_id = ?", (repo_id,), reason="repo_deleted", actor="system", now=now
            ),
            wait=wait,
        )

    def expire_repo_grants(self, *, now: float | None = None) -> list[RepoGrant]:
        """The sweep: end live repository grants whose expiry passed, each under its own fence.
        It never waits: a grant whose fence is held (a contribution committing) is ended on a
        later round. The per-call check and the commit's re-read never depend on it."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            due = [
                r["grant_id"]
                for r in con.execute(
                    "SELECT grant_id FROM repo_grants WHERE state = 'live' AND expires_at <= ?"
                    " ORDER BY grant_id",
                    (now,),
                ).fetchall()
            ]
        ended: list[RepoGrant] = []
        for grant_id in due:  # the common round: none, so no fence and no write lock taken
            try:
                ended += self._with_fences(
                    lambda con, gid=grant_id: self._repo_grant_ids(con, "grant_id = ?", (gid,)),
                    lambda con, gid=grant_id: self._end_repo_grants(
                        con,
                        "grant_id = ? AND expires_at <= ?",
                        (gid, now),
                        reason="expired",
                        actor="system",
                        now=now,
                    ),
                    wait=fence.SWEEP_WAIT_S,
                )
            except Busy:
                continue
        return ended

    def get_repo_grant(self, grant_id: str) -> RepoGrant | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM repo_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone()
        return _repo_grant(row) if row else None

    def repo_grant_and_peer_state(
        self, repo_id: str, peer_id: str
    ) -> tuple[RepoGrant | None, str | None]:
        """What the repository per-call check reads, in ONE statement: the LIVE grant of
        ``repo_id`` to ``peer_id`` (``None`` when there is none) and the peer's state."""
        if not self.db_path.exists():
            return None, None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT g.*, (SELECT state FROM peers WHERE peer_id = ?) AS peer_state"
                " FROM (SELECT 1) LEFT JOIN repo_grants g"
                " ON g.repo_id = ? AND g.principal = ? AND g.state = 'live'",
                (peer_id, repo_id, principal_of(peer_id)),
            ).fetchone()
        if row is None:
            return None, None
        return (_repo_grant(row) if row["grant_id"] is not None else None), row["peer_state"]

    def list_repo_grants(
        self, *, repo_id: str | None = None, now: float | None = None
    ) -> list[RepoGrant]:
        """The live repository grants (of one repository, or all), oldest first."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM repo_grants WHERE state = 'live' AND expires_at > ?"
                " AND (? IS NULL OR repo_id = ?) ORDER BY created_at, grant_id",
                (now, repo_id, repo_id),
            ).fetchall()
        return [_repo_grant(r) for r in rows]

    def live_repo_grants_of(
        self, peer_id: str, *, now: float | None = None
    ) -> tuple[str | None, list[RepoGrant]]:
        """``(the peer's state, its live unexpired repository grants)``, one read."""
        if not self.db_path.exists():
            return None, []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._read() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            rows = con.execute(
                "SELECT * FROM repo_grants WHERE principal = ? AND state = 'live'"
                " AND expires_at > ? ORDER BY repo_id",
                (principal_of(peer_id), now),
            ).fetchall()
        return (peer["state"] if peer else None), [_repo_grant(r) for r in rows]

    def repo_grant_events(self, grant_id: str) -> list[dict]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT at, event, actor FROM repo_grant_events WHERE grant_id = ? ORDER BY id",
                (grant_id,),
            ).fetchall()
        return [{"at": r["at"], "event": r["event"], "actor": r["actor"]} for r in rows]

    def repo_marks(self) -> dict[str, int]:
        """``{principal: id of its newest repository grant event}``: how the owner process
        notices a repository grant change another process wrote, per peer."""
        if not self.db_path.exists():
            return {}  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT g.principal AS principal, MAX(e.id) AS mark FROM repo_grant_events e"
                " JOIN repo_grants g ON g.grant_id = e.grant_id GROUP BY g.principal"
            ).fetchall()
        return {r["principal"]: int(r["mark"]) for r in rows}

    # ── room grants (host side, #2594) ────────────────────────────────
    # Every write that ENDS a room grant holds its fence (`fence.py`) around its transaction, as
    # a peer's post (`rooms_fed`) and a bot turn's admission (`rooms._guard`) do around theirs:
    # either lands wholly before an end or is refused after it. Ending never takes the session
    # lock, so the order grant fence → session lock cannot deadlock.
    @staticmethod
    def _room_grant_ids(con: sqlite3.Connection, where: str, params: tuple) -> list[str]:
        """The LIVE room grants matching ``where``: the fences a write that ends them holds.
        ``where`` is a fixed fragment written in this module, never input."""
        rows = con.execute(
            f"SELECT grant_id FROM room_grants WHERE state = 'live' AND {where}",  # noqa: S608
            params,
        ).fetchall()
        return [r["grant_id"] for r in rows]

    @staticmethod
    def _room_event(
        con: sqlite3.Connection, grant_id: str, event: str, actor: str, now: float
    ) -> None:
        con.execute(
            "INSERT INTO room_grant_events (grant_id, at, event, actor) VALUES (?, ?, ?, ?)",
            (grant_id, now, event, actor),
        )

    def _end_room_grants(
        self,
        con: sqlite3.Connection,
        where: str,
        params: tuple,
        *,
        reason: str,
        actor: str,
        now: float,
    ) -> list[RoomGrant]:
        """End every LIVE room grant matching ``where`` inside the caller's transaction: the row,
        its event and the room generation move together. ``where`` is a fixed fragment written
        in this module, never input."""
        rows = con.execute(
            f"SELECT * FROM room_grants WHERE state = 'live' AND {where}",  # noqa: S608
            params,
        ).fetchall()
        state = {"expired": "expired", "left": "left"}.get(reason, "revoked")
        for row in rows:
            con.execute(
                "UPDATE room_grants SET state = ?, ended_at = ?, end_reason = ?"
                " WHERE grant_id = ? AND state = 'live'",
                (state, now, reason, row["grant_id"]),
            )
            self._room_event(con, row["grant_id"], reason, actor, now)
        if rows:
            con.execute("UPDATE meta SET value = value + 1 WHERE key = 'room_generation'")
        return [
            _room_grant(con.execute(
                "SELECT * FROM room_grants WHERE grant_id = ?", (r["grant_id"],)
            ).fetchone())
            for r in rows
        ]  # fmt: skip

    def room_generation(self) -> int:
        if not self.db_path.exists():
            return 0  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute("SELECT value FROM meta WHERE key = 'room_generation'").fetchone()
        return int(row[0]) if row else 0

    def create_room_grant(
        self,
        *,
        room_id: str,
        peer_id: str,
        expires_at: float,
        now: float | None = None,
        bots: int = 0,
    ) -> RoomGrant:
        """Insert a live room grant. ONE transaction that re-reads the peer's state: a grant is
        never created for a peer whose revoke already committed, and a revoke that commits later
        ends it. Whether the room exists is the caller's (``rooms_fed.invite``); the per-call
        check asks again at every use."""
        now = time.time() if now is None else now
        principal = principal_of(peer_id)
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None:
                raise NotFound()
            if peer["state"] != "trusted":
                raise Conflict(
                    said(
                        "this peer is no longer trusted",
                        "errorsFederation.common.peerLongerTrusted",
                    )
                )
            self._end_room_grants(
                con,
                "principal = ? AND expires_at <= ?",
                (principal, now),
                reason="expired",
                actor="system",
                now=now,
            )
            if con.execute(
                "SELECT 1 FROM room_grants WHERE room_id = ? AND principal = ? AND state = 'live'",
                (room_id, principal),
            ).fetchone():
                raise Conflict(
                    said(
                        "this instance is already in this room",
                        "errorsFederation.store.instanceAlreadyRoom",
                    )
                )
            count = con.execute(
                "SELECT COUNT(*) FROM room_grants WHERE principal = ? AND state = 'live'",
                (principal,),
            ).fetchone()[0]
            if count >= ROOM_GRANTS_PER_PEER_MAX:
                raise Conflict(
                    said(
                        f"one peer can be in at most {ROOM_GRANTS_PER_PEER_MAX} rooms",
                        "errorsFederation.store.onePeerMostRooms",
                        roomGrantsPerPeerMax=ROOM_GRANTS_PER_PEER_MAX,
                    )
                )
            grant_id = new_grant_id()
            con.execute(
                "INSERT INTO room_grants (grant_id, room_id, principal, expires_at, revision,"
                " state, created_at, bots) VALUES (?, ?, ?, ?, 1, 'live', ?, ?)",
                (grant_id, room_id, principal, expires_at, now, _room_bots(bots)),
            )
            self._room_event(con, grant_id, "granted", "operator", now)
            con.execute("UPDATE meta SET value = value + 1 WHERE key = 'room_generation'")
            row = con.execute("SELECT * FROM room_grants WHERE grant_id = ?", (grant_id,))
            return _room_grant(row.fetchone())

    def set_room_grant_bots(self, grant_id: str, bots: int) -> RoomGrant:
        """How many of its own bots the member a LIVE room grant names may bring (#2597). Only
        the host operator's route calls it. Lowering it takes no bot out: it refuses new ones.
        Raises ``NotFound`` for a grant that is not live."""
        n = _room_bots(bots)
        with self._write() as con:
            cur = con.execute(
                "UPDATE room_grants SET bots = ? WHERE grant_id = ? AND state = 'live'",
                (n, grant_id),
            )
            if cur.rowcount != 1:
                raise NotFound()
            row = con.execute("SELECT * FROM room_grants WHERE grant_id = ?", (grant_id,))
            return _room_grant(row.fetchone())

    def revoke_room_grant(
        self,
        grant_id: str,
        *,
        reason: str = "revoked",
        now: float | None = None,
        wait: float | None = None,
    ) -> RoomGrant:
        """End one room grant now, under its fence: the operator's End access (``revoked``), or
        an invite whose member step failed (``room_ended``). Idempotent for one that ended."""
        if reason not in ("revoked", "room_ended"):
            raise Invalid(said("unknown end reason", "errorsFederation.store.unknownEndReason"))
        now = time.time() if now is None else now

        def work(con: sqlite3.Connection) -> RoomGrant:
            if not con.execute(
                "SELECT 1 FROM room_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone():
                raise NotFound(said("unknown grant", "errorsFederation.common.unknownGrant"))
            self._end_room_grants(
                con,
                "grant_id = ?",
                (grant_id,),
                reason=reason,
                actor="operator" if reason == "revoked" else "system",
                now=now,
            )
            row = con.execute("SELECT * FROM room_grants WHERE grant_id = ?", (grant_id,))
            return _room_grant(row.fetchone())

        return self._with_fences(
            lambda con: self._room_grant_ids(con, "grant_id = ?", (grant_id,)), work, wait=wait
        )

    def leave_room_grant(
        self, room_id: str, peer_id: str, revision: int, *, now: float | None = None
    ) -> RoomGrant | None:
        """The peer gives up its OWN live grant of ``room_id`` at ``revision`` (``room.leave``),
        under its fence. ``None`` when there is no such grant (the verb's one refusal)."""
        now = time.time() if now is None else now
        principal = principal_of(peer_id)
        where = "room_id = ? AND principal = ? AND revision = ? AND expires_at > ?"
        params = (room_id, principal, revision, now)

        def work(con: sqlite3.Connection) -> RoomGrant | None:
            ended = self._end_room_grants(con, where, params, reason="left", actor="peer", now=now)
            return ended[0] if ended else None

        return self._with_fences(
            lambda con: self._room_grant_ids(con, where, params), work, wait=fence.DELIVERY_WAIT_S
        )

    def end_room_grants_for_room(
        self, room_id: str, *, now: float | None = None
    ) -> list[RoomGrant]:
        """End every live grant of a room the host operator archived or deleted."""
        if not self.db_path.exists():
            return []  # never used: an archive creates nothing here
        now = time.time() if now is None else now
        return self._with_fences(
            lambda con: self._room_grant_ids(con, "room_id = ?", (room_id,)),
            lambda con: self._end_room_grants(
                con, "room_id = ?", (room_id,), reason="room_ended", actor="system", now=now
            ),
        )

    def expire_room_grants(self, *, now: float | None = None) -> list[RoomGrant]:
        """The sweep: end live room grants whose expiry passed, each under its own fence. It
        never waits: a grant whose fence is held (a post committing) ends on a later round. The
        per-call check never depends on it (expiry is checked at use, on this clock)."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            due = [
                r["grant_id"]
                for r in con.execute(
                    "SELECT grant_id FROM room_grants WHERE state = 'live' AND expires_at <= ?"
                    " ORDER BY grant_id",
                    (now,),
                ).fetchall()
            ]
        ended: list[RoomGrant] = []
        for grant_id in due:  # the common round: none, so no fence and no write lock taken
            where, params = "grant_id = ? AND expires_at <= ?", (grant_id, now)
            try:
                ended += self._with_fences(
                    lambda con, w=where, p=params: self._room_grant_ids(con, w, p),
                    lambda con, w=where, p=params: self._end_room_grants(
                        con, w, p, reason="expired", actor="system", now=now
                    ),
                    wait=fence.SWEEP_WAIT_S,
                )
            except Busy:
                continue
        return ended

    def get_room_grant(self, grant_id: str) -> RoomGrant | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM room_grants WHERE grant_id = ?", (grant_id,)
            ).fetchone()
        return _room_grant(row) if row else None

    def room_grants_by_id(self, grant_ids: Collection[str]) -> dict[str, RoomGrant]:
        """The room grants named, live or ended, in one read: what the room view shows for each
        peer member."""
        ids = sorted(set(grant_ids))
        if not ids or not self.db_path.exists():
            return {}
        with self._connect() as con:
            marks = ",".join("?" * len(ids))
            rows = con.execute(
                f"SELECT * FROM room_grants WHERE grant_id IN ({marks})",  # noqa: S608
                ids,
            ).fetchall()
        return {r["grant_id"]: _room_grant(r) for r in rows}

    def room_grant_and_peer_state(
        self, room_id: str, peer_id: str
    ) -> tuple[RoomGrant | None, str | None]:
        """What the room per-call check reads, in ONE statement: the LIVE grant of ``room_id``
        to ``peer_id`` (``None`` when there is none) and the peer's state."""
        if not self.db_path.exists():
            return None, None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT g.*, (SELECT state FROM peers WHERE peer_id = ?) AS peer_state"
                " FROM (SELECT 1) LEFT JOIN room_grants g"
                " ON g.room_id = ? AND g.principal = ? AND g.state = 'live'",
                (peer_id, room_id, principal_of(peer_id)),
            ).fetchone()
        if row is None:
            return None, None
        return (_room_grant(row) if row["grant_id"] is not None else None), row["peer_state"]

    def live_room_grants_of(
        self, peer_id: str, *, now: float | None = None
    ) -> tuple[str | None, list[RoomGrant]]:
        """``(the peer's state, its live unexpired room grants)``, one read."""
        if not self.db_path.exists():
            return None, []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._read() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            rows = con.execute(
                "SELECT * FROM room_grants WHERE principal = ? AND state = 'live'"
                " AND expires_at > ? ORDER BY room_id",
                (principal_of(peer_id), now),
            ).fetchall()
        return (peer["state"] if peer else None), [_room_grant(r) for r in rows]

    def live_room_grants(self, *, now: float | None = None) -> list[RoomGrant]:
        """Every live unexpired room grant, oldest first."""
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        now = time.time() if now is None else now
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM room_grants WHERE state = 'live' AND expires_at > ?"
                " ORDER BY created_at, grant_id",
                (now,),
            ).fetchall()
        return [_room_grant(r) for r in rows]

    def room_grant_events(self, grant_id: str) -> list[dict]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT at, event, actor FROM room_grant_events WHERE grant_id = ? ORDER BY id",
                (grant_id,),
            ).fetchall()
        return [{"at": r["at"], "event": r["event"], "actor": r["actor"]} for r in rows]

    def room_marks(self) -> dict[str, int]:
        """``{principal: id of its newest room grant event}``: how the owner process notices a
        room grant change another process wrote, per peer."""
        if not self.db_path.exists():
            return {}  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT g.principal AS principal, MAX(e.id) AS mark FROM room_grant_events e"
                " JOIN room_grants g ON g.grant_id = e.grant_id GROUP BY g.principal"
            ).fetchall()
        return {r["principal"]: int(r["mark"]) for r in rows}

    # ── the room list (receiving side, #2594) ─────────────────────────
    def swap_remote_rooms(
        self, peer_id: str, rows: list[dict], *, now: float | None = None
    ) -> bool:
        """Replace the rooms ``peer_id`` invited this instance into, in ONE transaction, from a
        complete ``room.list``. ``False`` (nothing changed) for a peer that is not trusted any
        more."""
        now = time.time() if now is None else now
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None or peer["state"] != "trusted":
                return False
            con.execute("DELETE FROM remote_rooms WHERE peer_id = ?", (peer_id,))
            for r in rows:
                con.execute(
                    "INSERT INTO remote_rooms (peer_id, room_id, title, nick, expires_at,"
                    " revision, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (peer_id, r["room_id"], r["title"], r["nick"], r["expires_at"],
                     r["revision"], now),
                )  # fmt: skip
            return True

    def list_remote_rooms(self) -> list[RemoteRoom]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT r.* FROM remote_rooms r JOIN peers p ON p.peer_id = r.peer_id"
                " WHERE p.state = 'trusted' ORDER BY r.title, r.room_id"
            ).fetchall()
        return [_remote_room(r) for r in rows]

    def get_remote_room(self, peer_id: str, room_id: str) -> RemoteRoom | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT r.* FROM remote_rooms r JOIN peers p ON p.peer_id = r.peer_id"
                " WHERE r.peer_id = ? AND r.room_id = ? AND p.state = 'trusted'",
                (peer_id, room_id),
            ).fetchone()
        return _remote_room(row) if row else None

    def drop_remote_room(self, peer_id: str, room_id: str) -> None:
        with self._write() as con:
            con.execute(
                "DELETE FROM remote_rooms WHERE peer_id = ? AND room_id = ?", (peer_id, room_id)
            )

    # ── the repository mirror (receiving side, #2347 P2) ──────────────
    def swap_remote_repos(
        self, peer_id: str, rows: list[dict], *, now: float | None = None
    ) -> list[RemoteRepo] | None:
        """Replace the repositories ``peer_id`` gives this instance, in ONE transaction, from a
        complete ``repo.list``. The items of a repository the list no longer names leave with
        it; a repository still listed keeps its mirrored items (and the time they were read).
        ``None`` (nothing changed) for a peer that is not trusted any more. Returns the rows as
        they were."""
        now = time.time() if now is None else now
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None or peer["state"] != "trusted":
                return None
            before = con.execute(
                "SELECT * FROM remote_repos WHERE peer_id = ? ORDER BY repo_id", (peer_id,)
            ).fetchall()
            # Items read before stay true only while the repository did not move: a row whose
            # change time, item count or grant revision moved loses its items' read time, so the
            # next refresh reads them again even when this refresh's items read fails (#2347).
            seen = {
                r["repo_id"]: (r["items_seen_at"], (r["updated_at"], r["items"], r["revision"]))
                for r in before
            }
            listed = {r["repo_id"] for r in rows}
            for gone in set(seen) - listed:
                con.execute(
                    "DELETE FROM remote_repo_items WHERE peer_id = ? AND repo_id = ?",
                    (peer_id, gone),
                )
            con.execute("DELETE FROM remote_repos WHERE peer_id = ?", (peer_id,))
            con.executemany(
                "INSERT INTO remote_repos (peer_id, repo_id, name, description, level,"
                " expires_at, revision, items, bytes, quota_bytes, updated_at, seen_at,"
                " items_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    (
                        peer_id,
                        r["repo_id"],
                        r["name"],
                        r["description"],
                        r["level"],
                        r["expires_at"],
                        r["revision"],
                        r["items"],
                        r["bytes"],
                        r["quota_bytes"],
                        r["updated_at"],
                        now,
                        _items_seen(seen.get(r["repo_id"]), r),
                    )
                    for r in rows
                ],
            )
        return [_remote_repo(r) for r in before]

    def replace_remote_repo_items(
        self, peer_id: str, repo_id: str, items: list[dict], *, now: float | None = None
    ) -> bool:
        """Replace the mirrored items of one repository, in ONE transaction, from a complete
        ``repo.items`` walk. Refused (``False``, nothing changed) when the peer is not trusted
        any more or the repository is no longer in its mirror (a refresh dropped it)."""
        now = time.time() if now is None else now
        with self._write() as con:
            peer = con.execute("SELECT state FROM peers WHERE peer_id = ?", (peer_id,)).fetchone()
            if peer is None or peer["state"] != "trusted":
                return False
            if (
                con.execute(
                    "SELECT 1 FROM remote_repos WHERE peer_id = ? AND repo_id = ?",
                    (peer_id, repo_id),
                ).fetchone()
                is None
            ):
                return False
            con.execute(
                "DELETE FROM remote_repo_items WHERE peer_id = ? AND repo_id = ?",
                (peer_id, repo_id),
            )
            con.executemany(
                "INSERT INTO remote_repo_items (peer_id, repo_id, item_id, position, title, why,"
                " kind, revision, files, bytes, added_by, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    (
                        peer_id,
                        repo_id,
                        i["item_id"],
                        n,
                        i["title"],
                        i["why"],
                        i["kind"],
                        i["revision"],
                        i["files"],
                        i["bytes"],
                        i["added_by"],
                        i["updated_at"],
                    )
                    for n, i in enumerate(items[:REMOTE_REPO_ITEMS_MAX])
                ],
            )
            con.execute(
                "UPDATE remote_repos SET items_seen_at = ? WHERE peer_id = ? AND repo_id = ?",
                (now, peer_id, repo_id),
            )
        return True

    def list_remote_repos(self, peer_id: str | None = None) -> list[RemoteRepo]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM remote_repos WHERE (? IS NULL OR peer_id = ?)"
                " ORDER BY peer_id, name",
                (peer_id, peer_id),
            ).fetchall()
        return [_remote_repo(r) for r in rows]

    def get_remote_repo(self, peer_id: str, repo_id: str) -> RemoteRepo | None:
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM remote_repos WHERE peer_id = ? AND repo_id = ?",
                (peer_id, repo_id),
            ).fetchone()
        return _remote_repo(row) if row else None

    def list_remote_repo_items(self, peer_id: str, repo_id: str) -> list[dict]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT item_id, title, why, kind, revision, files, bytes, added_by, updated_at"
                " FROM remote_repo_items WHERE peer_id = ? AND repo_id = ? ORDER BY position",
                (peer_id, repo_id),
            ).fetchall()
        return [dict(r) for r in rows]

    # ── offers this instance made to a peer's repository (contributor side, #2347 P3) ──
    OUTBOX_OPEN = ("sending", "pulling", "judging")
    #: Closed offers kept per peer for the operator's list; older ones go on the next add.
    OUTBOX_KEEP = 200

    def add_outbox(self, row: dict) -> dict:
        """Record one offer this instance is about to send. The peer must be trusted."""
        with self._write() as con:
            peer = con.execute(
                "SELECT state FROM peers WHERE peer_id = ?", (row["peer_id"],)
            ).fetchone()
            if peer is None or peer["state"] != "trusted":
                raise Conflict(
                    said(
                        "this peer is no longer trusted",
                        "errorsFederation.common.peerLongerTrusted",
                    )
                )
            con.execute(
                "INSERT INTO repo_outbox (client_key, peer_id, repo_id, item_id, artifact_id,"
                " artifact_rev, title, why, kind, manifest, manifest_sha256, files, bytes,"
                " offer_id, state, reason, created_at, updated_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,'sending',NULL,?,?)",
                (
                    row["client_key"],
                    row["peer_id"],
                    row["repo_id"],
                    row["item_id"],
                    row["artifact_id"],
                    row["artifact_rev"],
                    row["title"],
                    row["why"],
                    row["kind"],
                    row["manifest"],
                    row["manifest_sha256"],
                    row["files"],
                    row["bytes"],
                    row["created_at"],
                    row["created_at"],
                ),
            )
            con.execute(
                "DELETE FROM repo_outbox WHERE peer_id = ? AND state NOT IN (?, ?, ?)"
                " AND client_key NOT IN (SELECT client_key FROM repo_outbox WHERE peer_id = ?"
                " ORDER BY created_at DESC LIMIT ?)",
                (row["peer_id"], *self.OUTBOX_OPEN, row["peer_id"], self.OUTBOX_KEEP),
            )
            out = con.execute(
                "SELECT * FROM repo_outbox WHERE client_key = ?", (row["client_key"],)
            ).fetchone()
        return dict(out)

    def get_outbox(self, peer_id: str, client_key: str) -> dict | None:
        """One offer this instance made to ``peer_id`` (never another peer's)."""
        if not self.db_path.exists():
            return None  # never used: reading creates nothing
        with self._connect() as con:
            row = con.execute(
                "SELECT * FROM repo_outbox WHERE client_key = ? AND peer_id = ?",
                (client_key, peer_id),
            ).fetchone()
        return dict(row) if row else None

    def update_outbox(self, client_key: str, *, only_open: bool = True, **fields) -> bool:
        """Set ``fields`` (a fixed set of columns) on one offer; by default only while it is
        open, so a final state is never overwritten. True when a row changed."""
        allowed = {"offer_id", "state", "reason", "result_item", "result_rev"}
        if not fields or set(fields) - allowed:
            raise Invalid(said("unknown outbox field", "errorsFederation.store.unknownOutboxField"))
        cols = sorted(fields)
        sets = ", ".join(f"{c} = ?" for c in cols)
        where = " AND state IN (?, ?, ?)" if only_open else ""
        with self._write() as con:
            cur = con.execute(
                f"UPDATE repo_outbox SET {sets}, updated_at = ? WHERE client_key = ?{where}",  # noqa: S608
                (
                    *(fields[c] for c in cols),
                    time.time(),
                    client_key,
                    *(self.OUTBOX_OPEN if only_open else ()),
                ),
            )
        return cur.rowcount > 0

    def list_outbox(
        self, *, peer_id: str | None = None, repo_id: str | None = None, open_only: bool = False
    ) -> list[dict]:
        if not self.db_path.exists():
            return []  # never used: reading creates nothing
        with self._connect() as con:
            rows = con.execute(
                "SELECT * FROM repo_outbox WHERE (? IS NULL OR peer_id = ?)"
                " AND (? IS NULL OR repo_id = ?) AND (? = 0 OR state IN (?, ?, ?))"
                " ORDER BY created_at DESC",
                (peer_id, peer_id, repo_id, repo_id, int(open_only), *self.OUTBOX_OPEN),
            ).fetchall()
        return [dict(r) for r in rows]
