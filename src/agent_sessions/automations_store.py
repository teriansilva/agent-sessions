"""`automations.db` — the ONE store for automations (#1201 round 3).

Configuration, consent receipts, slot claims, per-automation watermarks, runs and run steps live in
one SQLite file, so "read the consent, claim the slot, record the run" is ONE transaction
(`begin_run`) and there is no second store for that boundary to straddle.

* **Location** ``~/.config/agent-sessions/automations.db``, override
  ``AGENT_SESSIONS_AUTOMATIONS_DB``. Created ``0600`` before SQLite can create it under the umask.
* **Versioned by ``PRAGMA user_version``**, forward migrations only, with a backup copy taken before
  the first migration of an existing file. A file from a NEWER build is refused and never written.
* **Claims are not history.** ``automation_claims`` and ``automation_watermarks`` are never touched
  by retention, which prunes ``automation_runs`` (and their steps) only. Pruning history can never
  make an old slot fire again.
* **A run is written ``dispatching`` BEFORE its effect**, carrying the scope it runs under. A run
  still ``dispatching`` when an owner starts is ``interrupted``: outcome unknown, never replayed.
* **Clients never write receipts or results.** Every column here is written by this module from
  server-derived values; the routes validate a closed set of config fields and nothing else.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable, Iterable, Iterator
from pathlib import Path

from . import automations as model
from . import brand, error_text, runs_text, stored_text, webhook_events
from .error_text import said
from .sqlite_ids import id_batches

SCHEMA_VERSION = 11

#: The schemas `rollback_schema` may stamp the store down to: the previous build's.
ROLLBACK_TARGETS: frozenset[int] = frozenset({9, 10})

#: The claim's refusal when the consent receipt no longer equals the config's scope (a receipt from
#: before a scope field existed, or a hand edit). Never run; the due check and Run now both flag it
#: *needs re-approval* so the operator can approve the full scope.
RECEIPT_MISMATCH = runs_text.sentence(
    "runs.claim.receiptOutdated",
    "this automation's approval is out of date — the consent now shows everything it does; "
    "review it and approve it again",
)
BUSY_TIMEOUT_MS = 5000

#: Run history bounds (retention prunes runs only).
#: At least the daily cap's maximum, so pruning can never make room under a cap (#1201 review).
RUNS_KEEP_PER_AUTOMATION = 300
RUNS_KEEP_FLOOR = 288
#: Runs this recent are never pruned: the daily cap counts them (a local day is ≤ 25 h).
RUNS_PROTECTED_S = 26 * 3600
RUNS_MAX_AGE_S = 90 * 86400

#: Outcomes, and the class each one shows as on the success strip (worst of a day wins).
OUTCOME_CLASS = {
    "ok": "ok",
    "started": "pending",  # a mission was dispatched and has not concluded yet
    "review": "pending",  # the mission is waiting for the operator's review
    "failed": "failed",
    "refused": "failed",
    "interrupted": "failed",  # outcome unknown — never shown as a success
    "skipped": "skipped",
    # The operator turned it off, paused or changed it during the run: not a failure.
    "stopped": "skipped",
    # Text was typed into the session but not submitted (#1201 review): shown as a failure, but
    # it pauses the automation at once instead of counting toward pause_after_failures.
    "partial": "failed",
    # A delivery one of the automation's conditions refused (`record_ignored`, #2481).
    "ignored": "skipped",
    # Written only by the retired review loop (#2202, removed in #2222), and kept so its old runs
    # still classify: a revision past the item's review cap, and a verdict that could not reach
    # its session.
    "capped": "skipped",
    "undelivered": "failed",
}
PARTIAL_REASON = runs_text.sentence(
    "runs.send.partial", "text was typed but not submitted — check the terminal"
)
#: Outcomes that count toward `pause_after_failures` and open a failure episode. `interrupted` is
#: honest ignorance, not a failure the automation caused, so it does neither.
FAILURE_OUTCOMES = frozenset({"failed", "refused"})
#: Runs that hold a concurrency slot: in flight, or a mission that has not concluded.
ACTIVE_OUTCOMES = frozenset({"started"})

#: The step a mission run records BEFORE `create_mission`, so a crash between the create and the
#: link is reported as "a mission may exist" rather than as nothing.
MISSION_PENDING_STEP = "creating_mission"
MISSION_MAY_EXIST = (
    " A mission may have been created before the stop; it is not linked here because that "
    "could not be recorded."
)

#: A sortie run's step once its mission exists, is planned and is linked (#2221 P3): from here on
#: the run's outcome is known, whatever happens to the process.
SORTIE_STEP = "sortie_launched"
#: ``{product}`` renders where the reason is written (`brand.named`).
SORTIE_RECOVERED_REASON = "its mission was already started when {product} stopped; following it"
#: Why a delivery starts no sortie although its automation may run (the ledger's three answers).
SORTIE_BUSY_REASON = runs_text.sentence(
    "runs.sortie.busy", "skipped: a run for this item is still going; no second one is started"
)
SORTIE_UNKNOWN_REASON = runs_text.sentence(
    "runs.sortie.unknown",
    "skipped: the last run for this item was interrupted and its outcome is unknown; nothing is "
    "started for it again until you clear it",
)
SORTIE_PER_ITEM_REASON = "skipped: this item already had its {n} runs (per item, ever)"
LEDGER_STATES = ("open", "closed", "unknown")
#: How many ledger items a read returns (the newest first).
LEDGER_PAGE = 50

#: The automation queue (#2422). A run that would launch a session while a launch limit is full
#: (or a webhook delivery over its automation's `max_concurrent`) is ``queued``: no effect yet, its
#: claim and its one count toward the daily cap stand, and the owner's drain starts it when a slot
#: frees. It never counts toward `max_concurrent` or `pause_after_failures`.
QUEUE_MAX_WAIT_S = 6 * 3600.0
QUEUE_EXPIRED_REASON = runs_text.sentence("runs.queue.expired", "failed: no free slot for 6 h")
QUEUE_STORE_EXPIRED_REASON = runs_text.sentence(
    "runs.queue.storeExpired", "failed: what it needs to start could not be read for 6 h"
)
#: What a queued run waits for (`queue_capacity`). ``concurrency``: its own automation's previous
#: run (a webhook delivery over `max_concurrent`). ``store`` (#2479): no limit, but something its
#: start must read (a locked store, the skills library) could not answer; it is asked again.
QUEUE_STORE = "store"
QUEUE_CAPACITIES = (
    "session_limit",
    "pool",
    "specialist",
    "concurrency",
    QUEUE_STORE,
    "paused",
    "retry",
)
QUEUE_CONCURRENCY_DETAIL = runs_text.sentence(
    "runs.queue.concurrency", "this automation's previous run is still active"
)

#: Recovery (#2481, `automation_recovery.py`; `docs/invariants/webhook-recovery.md`). A webhook run
#: that starts a session and has not had its effect yet is ``recovery='open'``: the only rows the
#: recovery pass reads. ``settled`` is final; ``none`` is every other run (and every run from
#: before schema v6), which is never recovered.
RECOVERY_NONE, RECOVERY_OPEN, RECOVERY_SETTLED = "none", "open", "settled"
#: It can't run as it is: the operator has to be told which event (``tell``), and then it waits for
#: a change of what decides it (``blocked``), which decides it again.
RECOVERY_TELL, RECOVERY_BLOCKED = "tell", "blocked"
_LIVE_SQL = "recovery IN ('open','tell','blocked')"
#: How long before the 2nd run of one delivery, the 3rd, … and every later one. A delivery is owed
#: until it started: nothing about BattleLab's own state ends it, so the runs have no bound, only
#: their spacing has.
RECOVERY_DELAYS_S = (60.0, 900.0, 900.0, 900.0, 3600.0)
#: Failed tries before the operator is told (once); it goes on trying.
RECOVERY_TELL_AFTER = 3
#: How long an event may wait in the queue before that is told (once); it goes on waiting.
RECOVERY_TELL_S = 6 * 3600.0
#: An event whose session may have worked and can't be read: told, then looked at for this long.
UNKNOWN_TELL_S = 600.0
UNKNOWN_KEEP_S = 7 * 86400.0
#: Recorded inside the launch fence, before anything is created: a linked run without it has
#: created nothing (`automation_recovery.evidence`).
LAUNCHING_STEP = "launching"
#: Kept deliveries released per pass once their automation runs again.
PARKED_RELEASE_PER_PASS = 5
#: A webhook event past its automation's daily cap (#2481): held for the next day, told once.
CAP_DETAIL = runs_text.sentence(
    "runs.queue.cap", "the daily cap is reached; it runs when the next day starts"
)
PAUSED_BY_OPERATOR = runs_text.sentence("runs.auto.pausedByYou", "paused by you")
PARKED_DETAIL = runs_text.sentence(
    "runs.queue.kept", "kept while the automation is paused or waits for your approval"
)
RUNS_AGAIN_DETAIL = runs_text.sentence("runs.queue.runsAgain", "the automation runs again")
#: How long after its session ended a run's verdict may still be on its way.
VERDICT_GRACE_S = 180.0
#: A session with no verdict and no end this long after its run started is told (once), and looked
#: at until `VERDICT_KEEP_S`.
VERDICT_OPEN_S = 90 * 60.0
VERDICT_KEEP_S = 24 * 3600.0
#: ``"skipped: <clause>"``: a reader that strips the prefix keeps the clause's message
#: (`runs_text.clause`).
ANSWERED_REASON = runs_text.sentence(
    lambda: runs_text.skipped(runs_text.why("answered")), "skipped: its verdict arrived"
)
CHANGED_REASON = runs_text.sentence(
    lambda: runs_text.skipped(runs_text.why("changed")),
    "skipped: you changed which events it acts on; the event is decided again",
)
SUPERSEDED_REASON = runs_text.sentence(
    lambda: runs_text.skipped(runs_text.why("superseded")), "skipped: a newer event replaced it"
)
CLOSED_REASON = runs_text.sentence(
    lambda: runs_text.skipped(runs_text.why("closed")), "skipped: the item it was about is closed"
)
#: A queued run that can't start now whatever the launch limits say: kept through a pause, or not
#: due yet. It never holds back a newer run, and the drain never reads it.
_RUNNABLE_SQL = "queue_capacity!='paused' AND not_before<=?"

INTERRUPTED_REASON = runs_text.sentence(
    "runs.run.interrupted",
    "interrupted: outcome unknown — the app stopped while this run was starting, so it may or "
    "may not have started; it is never retried",
)

_SCHEMA = """
CREATE TABLE automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  config TEXT NOT NULL,
  pins TEXT NOT NULL,
  revision INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT NOT NULL DEFAULT '',
  needs_reapproval INTEGER NOT NULL DEFAULT 0,
  reapproval_reason TEXT NOT NULL DEFAULT '',
  consented_at REAL,
  consented_scope TEXT,
  active_since REAL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  failure_episode TEXT NOT NULL DEFAULT '',
  check_note TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE TABLE automation_claims (
  automation_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  fire_at REAL,
  claimed_at REAL NOT NULL,
  run_id TEXT NOT NULL,
  PRIMARY KEY (automation_id, slot)
);
CREATE TABLE automation_watermarks (
  automation_id TEXT PRIMARY KEY,
  slot TEXT NOT NULL,
  fire_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE TABLE automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  slot TEXT,
  fire_at REAL,
  catch_up INTEGER NOT NULL DEFAULT 0,
  covered INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL,
  inputs TEXT NOT NULL DEFAULT '{}',
  mission_id TEXT,
  session_key TEXT,
  counts INTEGER NOT NULL DEFAULT 1,
  owner TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL,
  finished_at REAL
);
CREATE INDEX automation_runs_by_automation ON automation_runs(automation_id, created_at);
CREATE TABLE automation_run_steps (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at REAL NOT NULL,
  step TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE automation_origins (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  automation_name TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_at REAL NOT NULL
);
"""

#: The review loop's tables (#2202, schema v2). The review loop was retired (#2222); the tables
#: stay so the migration chain runs on every file and `delete()` still cleans an old row's records.
#: A fresh file creates them with the v1 schema and then runs the v1 → v2 step like an existing
#: one, so both paths are the same SQL.
_SCHEMA_V2 = """
CREATE TABLE automation_hook_secrets (
  automation_id TEXT NOT NULL,
  gen INTEGER NOT NULL,
  envelope TEXT NOT NULL,
  created_at REAL NOT NULL,
  retire_at REAL,
  PRIMARY KEY (automation_id, gen)
);
CREATE TABLE automation_hook_stats (
  automation_id TEXT PRIMARY KEY,
  last_at REAL,
  last_event TEXT NOT NULL DEFAULT '',
  last_note TEXT NOT NULL DEFAULT '',
  unsigned_count INTEGER NOT NULL DEFAULT 0,
  unsigned_since REAL
);
CREATE TABLE automation_review_items (
  automation_id TEXT NOT NULL,
  item TEXT NOT NULL,
  reviews INTEGER NOT NULL DEFAULT 0,
  updated_at REAL NOT NULL,
  PRIMARY KEY (automation_id, item)
);
CREATE TABLE automation_review_records (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  item TEXT NOT NULL,
  revision TEXT NOT NULL,
  round INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  session_key TEXT,
  state TEXT NOT NULL,
  verdict TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL,
  accepted_at REAL
);
CREATE INDEX automation_review_records_by_item ON automation_review_records(automation_id, item);
"""


def _to_v2(con: sqlite3.Connection) -> None:
    for stmt in _SCHEMA_V2.split(";"):
        if stmt.strip():
            con.execute(stmt)


#: Webhooks as a list (#2221 P1, schema v3).
_SCHEMA_V3 = """
CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  legacy_automation TEXT UNIQUE,
  last_at REAL,
  last_event TEXT NOT NULL DEFAULT '',
  last_note TEXT NOT NULL DEFAULT '',
  last_shape TEXT,
  unsigned_count INTEGER NOT NULL DEFAULT 0,
  unsigned_since REAL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE TABLE webhook_secrets (
  webhook_id TEXT NOT NULL,
  gen INTEGER NOT NULL,
  envelope TEXT NOT NULL,
  aad TEXT NOT NULL,
  created_at REAL NOT NULL,
  retire_at REAL,
  PRIMARY KEY (webhook_id, gen)
);
"""


def _to_v3(con: sqlite3.Connection) -> None:
    """Webhooks become a list. Each #2202 review loop's own webhook moves in UNCHANGED: same id as
    its automation (`legacy_automation`), same secret envelopes with the AAD they were sealed
    under, same counters. The automation's configuration is not touched. (Since #2222 retired the
    review loop, such an automation loads unreadable and its address answers the uniform 404.)"""
    for stmt in _SCHEMA_V3.split(";"):
        if stmt.strip():
            con.execute(stmt)
    _adopt_legacy_webhooks(con)


def _adopt_legacy_webhooks(con: sqlite3.Connection) -> None:
    """Copy every #2202 review loop's own webhook (secret envelopes with their AAD, counters) into
    the webhook list. Idempotent: an automation that already has its row is left alone, so a
    re-run (or a restart mid-migration, which rolls back anyway) never duplicates or resets."""
    for a in con.execute("SELECT id, name, config, created_at FROM automations").fetchall():
        try:
            trig = (json.loads(a["config"]) or {}).get("trigger") or {}
        except (TypeError, ValueError):
            continue
        if trig.get("kind") != "webhook":
            continue
        aid = a["id"]
        if con.execute("SELECT 1 FROM webhooks WHERE id=?", (aid,)).fetchone():
            continue
        st = con.execute(
            "SELECT * FROM automation_hook_stats WHERE automation_id=?", (aid,)
        ).fetchone()
        con.execute(
            "INSERT INTO webhooks (id, name, revision, legacy_automation, last_at, last_event, "
            "last_note, unsigned_count, unsigned_since, created_at, updated_at) "
            "VALUES (?,?,1,?,?,?,?,?,?,?,?)",
            (
                aid,
                str(a["name"])[:60] or aid,
                aid,
                st["last_at"] if st else None,
                st["last_event"] if st else "",
                st["last_note"] if st else "",
                int(st["unsigned_count"]) if st else 0,
                st["unsigned_since"] if st else None,
                a["created_at"],
                a["created_at"],
            ),
        )
        for sec in con.execute(
            "SELECT * FROM automation_hook_secrets WHERE automation_id=?", (aid,)
        ).fetchall():
            con.execute(
                "INSERT INTO webhook_secrets (webhook_id, gen, envelope, aad, created_at, "
                "retire_at) VALUES (?,?,?,?,?,?)",
                (
                    aid,
                    sec["gen"],
                    sec["envelope"],
                    f"automation-webhook:{aid}:{sec['gen']}",
                    sec["created_at"],
                    sec["retire_at"],
                ),
            )


def _to_v4(con: sqlite3.Connection) -> None:
    """A webhook's relay address for a Home Free box (#2221 P1b)."""
    con.execute("ALTER TABLE webhooks ADD COLUMN relay_public_id TEXT")
    con.execute("ALTER TABLE webhooks ADD COLUMN relay_url TEXT")


def _to_v5(con: sqlite3.Connection) -> None:
    """The automation queue (#2422): which launch limit a ``queued`` run waits for, the
    automation's open "no free slot" episode, and the index the drain and expiry walk."""
    con.execute("ALTER TABLE automation_runs ADD COLUMN queue_capacity TEXT NOT NULL DEFAULT ''")
    con.execute("ALTER TABLE automations ADD COLUMN queue_episode TEXT NOT NULL DEFAULT ''")
    con.execute("CREATE INDEX automation_runs_by_state ON automation_runs(state, created_at, id)")


def _to_v6(con: sqlite3.Connection) -> None:
    """Recovery (#2481): what a run needs to be tried again, and the newest event per item."""
    for column in (
        "attempt INTEGER NOT NULL DEFAULT 1",
        "root TEXT NOT NULL DEFAULT ''",
        "not_before REAL NOT NULL DEFAULT 0",
        "subject TEXT NOT NULL DEFAULT ''",
        "recovery TEXT NOT NULL DEFAULT 'none'",
        "delivery TEXT NOT NULL DEFAULT ''",
    ):
        con.execute(f"ALTER TABLE automation_runs ADD COLUMN {column}")
    con.execute(
        "CREATE INDEX automation_runs_by_recovery ON automation_runs(recovery, created_at, id) "
        "WHERE recovery IN ('open','tell','blocked')"
    )
    con.execute(
        "CREATE TABLE webhook_redecide (delivery TEXT NOT NULL, automation_id TEXT NOT NULL, "
        "PRIMARY KEY (delivery, automation_id))"
    )
    con.execute(
        "CREATE TABLE automation_items (automation_id TEXT NOT NULL, subject TEXT NOT NULL, "
        "slot TEXT NOT NULL DEFAULT '', at REAL NOT NULL DEFAULT 0, "
        "received_at REAL NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0, "
        "PRIMARY KEY (automation_id, subject))"
    )


def _to_v7(con: sqlite3.Connection) -> None:
    """Verdicts (#2481 PR B): what finishes a run, the deliveries that did, and when this install
    could not have received one."""
    con.execute("ALTER TABLE automation_runs ADD COLUMN done_key TEXT NOT NULL DEFAULT ''")
    con.execute("ALTER TABLE automation_runs ADD COLUMN reruns INTEGER NOT NULL DEFAULT 0")
    con.execute(
        "CREATE TABLE automation_receipts (automation_id TEXT NOT NULL, key TEXT NOT NULL, "
        "body TEXT NOT NULL, webhook_id TEXT NOT NULL, at REAL NOT NULL, "
        "PRIMARY KEY (automation_id, key, body))"
    )
    con.execute(
        "CREATE TABLE webhook_gaps (from_at REAL NOT NULL, to_at REAL NOT NULL, "
        "why TEXT NOT NULL DEFAULT '')"
    )
    con.execute(
        "CREATE TABLE webhook_beat (one INTEGER PRIMARY KEY CHECK (one=1), at REAL NOT NULL)"
    )


def _to_v8(con: sqlite3.Connection) -> None:
    """The sortie ledger (#2221 P3): one row per item a "Run a playbook" automation ran for. See
    `begin_delivery(sortie=…)` and `_ledger_settle`."""
    con.execute(
        "CREATE TABLE automation_ledger (automation_id TEXT NOT NULL, item TEXT NOT NULL, "
        "label TEXT NOT NULL DEFAULT '', "
        "state TEXT NOT NULL CHECK(state IN ('open','closed','unknown')), "
        "sorties INTEGER NOT NULL DEFAULT 0, run_id TEXT NOT NULL DEFAULT '', mission_id TEXT, "
        "outcome TEXT NOT NULL DEFAULT '', opened_at REAL, closed_at REAL, "
        "updated_at REAL NOT NULL, told INTEGER NOT NULL DEFAULT 0, "
        "PRIMARY KEY (automation_id, item))"
    )
    con.execute("CREATE INDEX automation_ledger_by_run ON automation_ledger(run_id)")


def _to_v9(con: sqlite3.Connection) -> None:
    """Where an automation came from (#2653): the workflow gallery item whose setup created it.
    Server-written and outside ``config``, so it is no part of the consent scope. NULL for an
    automation the operator built."""
    con.execute("ALTER TABLE automations ADD COLUMN made_from TEXT")


#: v10 (#2614 L2 T2): a stored sentence's MESSAGE beside its English (``<column>_msg``: the
#: message id and its values, the bell's ``text`` shape), so the SPA can read it in the operator's
#: language. Nullable, no default, written only beside the English column, which stays the record
#: and is written exactly as before. A reader uses a message only when it renders back to that
#: English exactly, so a row an older build updated after a rollback reads its English. Nothing
#: here writes one yet; the conversions come area by area. Every projection here names its columns,
#: so no `*_msg` reaches a run record, a digest or a response by accident.
MSG_COLUMNS: tuple[tuple[str, str], ...] = (
    ("automations", "paused_reason_msg"),
    ("automations", "reapproval_reason_msg"),
    ("automations", "check_note_msg"),
    ("automation_runs", "reason_msg"),
    ("automation_run_steps", "detail_msg"),
    ("webhooks", "last_note_msg"),
)


def _to_v10(con: sqlite3.Connection) -> None:
    """Additive and idempotent: a store rolled back to 9 (`rollback_schema`) and opened by this
    build again already has the columns, and converges."""
    for table, column in MSG_COLUMNS:
        have = {row[1] for row in con.execute(f"PRAGMA table_info({table})")}
        if column not in have:
            con.execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT")


def _to_v11(con: sqlite3.Connection) -> None:
    """What one Save of the canvas wrote (#3033, `flow_changes`): its plan (``ref`` empty) and one
    row per automation, committed with that automation's own write. Additive and idempotent, as
    `_to_v10` is."""
    con.execute(
        "CREATE TABLE IF NOT EXISTS automation_saves (operation TEXT NOT NULL, ref TEXT NOT NULL, "
        "plan TEXT, at REAL NOT NULL, PRIMARY KEY (operation, ref))"
    )


#: The automation's own sentence columns: a write of one through `mutate` or `_settle` stores
#: its message beside it (`_with_msgs`).
_SENTENCE_COLUMNS = ("paused_reason", "reapproval_reason", "check_note")


def _m(said: object, written: object) -> str | None:
    """The message to store beside ``written``, the exact text its column gets (`stored_text`). A
    constant sentence written as its plain English gets its message (`runs_text.upgrade`)."""
    if not isinstance(written, str):
        return None
    return stored_text.pack(runs_text.upgrade(said), written)


#: A sentence of ours, as its message whose English is exactly the text (`runs_text.said`).
_s = runs_text.said
#: ``"skipped: <clause>"`` and ``"not tried again: <clause>"``, the clause ``runs.why.<key>``.
_skip, _again = runs_text.skip, runs_text.again


def _with_msgs(updates: dict) -> dict:
    """``updates`` with the message of every sentence column it sets. Setting the English always
    sets its message too (``None`` for plain text), so no message outlives its words."""
    out = dict(updates)
    for col in _SENTENCE_COLUMNS:
        if col in updates and f"{col}_msg" not in updates:
            out[f"{col}_msg"] = _m(updates[col], updates[col])
    return out


#: ``{from_version: step}`` — each step brings a file from that version to the next.
_MIGRATIONS: dict[int, Callable[[sqlite3.Connection], None]] = {
    1: _to_v2,
    2: _to_v3,
    3: _to_v4,
    4: _to_v5,
    5: _to_v6,
    6: _to_v7,
    7: _to_v8,
    8: _to_v9,
    9: _to_v10,
    10: _to_v11,
}


class StoreError(RuntimeError):
    def __init__(self, message: str, status: int = 500) -> None:
        super().__init__(message)
        self.status = status


class StoreUnsupported(StoreError):
    """The file was written by a newer build. Refused, never rewritten."""

    def __init__(self, message: str) -> None:
        super().__init__(message, status=503)


class NotFound(StoreError):
    def __init__(self, what: str = "automation") -> None:
        super().__init__(
            said(f"unknown {what}", "errorsAutomations.store.unknown", what=what), status=404
        )


#: What `Conflict` says by default, in the reader's language (#2614 L2 F).
CHANGED = "the automation changed since you loaded it"


class Conflict(StoreError):
    def __init__(self, message: str = CHANGED) -> None:
        if message == CHANGED:
            message = said(CHANGED, "errorsAutomations.store.changed")
        super().__init__(message, status=409)


# ---- path + connection --------------------------------------------------------------------------


def db_path() -> Path:
    return Path(
        os.environ.get(
            "AGENT_SESSIONS_AUTOMATIONS_DB",
            str(Path.home() / ".config" / "agent-sessions" / "automations.db"),
        )
    )


def _touch_0600(p: Path) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600)
    except FileExistsError:
        with contextlib.suppress(OSError):
            os.chmod(p, 0o600)
        return
    os.close(fd)


_schema_lock = threading.Lock()
_schema_done: set[str] = set()


def reset_schema_cache_for_test() -> None:
    with _schema_lock:
        _schema_done.clear()


def _raw_connect(p: Path) -> sqlite3.Connection:
    con = sqlite3.connect(str(p), timeout=BUSY_TIMEOUT_MS / 1000, isolation_level=None)
    con.row_factory = sqlite3.Row
    con.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
    return con


def _version_of(p: Path) -> int:
    """``user_version`` read WITHOUT creating or writing anything."""
    if not p.exists() or p.stat().st_size == 0:
        return 0
    con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    try:
        return int(con.execute("PRAGMA user_version").fetchone()[0])
    finally:
        con.close()


def _backup(p: Path, version: int) -> Path:
    # A random suffix: a store rolled back and opened again in the same second (or two processes
    # migrating at once) never collides on the name.
    dest = p.with_name(f"{p.name}.bak-v{version}-{int(time.time())}-{uuid.uuid4().hex[:6]}")
    src = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    try:
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600)
        os.close(fd)
        out = sqlite3.connect(str(dest))
        try:
            src.backup(out)
        finally:
            out.close()
    finally:
        src.close()
    return dest


def _migrate(p: Path) -> None:
    version = _version_of(p)
    if version > SCHEMA_VERSION:
        raise StoreUnsupported(
            said(
                f"automations store is at schema {version}, newer than this build "
                f"({SCHEMA_VERSION}); it is left untouched",
                "errorsAutomations.store.schemaNewer",
                version=str(version),
                schemaVersion=SCHEMA_VERSION,
            )
        )
    if version == SCHEMA_VERSION:
        return
    _touch_0600(p)
    if version > 0:
        # BEFORE the first migration of an existing file, a complete copy beside it.
        _backup(p, version)
    con = _raw_connect(p)
    try:
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("BEGIN IMMEDIATE")
        try:
            # Re-read under the write lock: a peer may have migrated it since the check above.
            now_v = int(con.execute("PRAGMA user_version").fetchone()[0])
            if now_v > SCHEMA_VERSION:
                raise StoreUnsupported(
                    said(
                        "automations store is newer than this build",
                        "errorsAutomations.store.storeNewer",
                    )
                )
            if now_v == 0:
                for stmt in _SCHEMA.split(";"):
                    if stmt.strip():
                        con.execute(stmt)
                now_v = 1
            for v in range(now_v, SCHEMA_VERSION):
                _MIGRATIONS[v](con)
            con.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
            con.execute("COMMIT")
        except BaseException:
            con.execute("ROLLBACK")
            raise
    finally:
        con.close()


def _connect() -> sqlite3.Connection:
    p = db_path()
    key = str(p)
    if key not in _schema_done:
        with _schema_lock:
            if key not in _schema_done:
                _migrate(p)
                _schema_done.add(key)
    if not p.exists():  # deleted under us (tests): rebuild once
        with _schema_lock:
            _schema_done.discard(key)
        return _connect()
    return _raw_connect(p)


def _refuse_newer(con: sqlite3.Connection) -> None:
    """A peer running a NEWER build may have migrated the file after this process cached its
    schema check. Asked on every connection — inside the write lock for a write — so this build
    never writes, or misreads, a schema it does not know."""
    version = int(con.execute("PRAGMA user_version").fetchone()[0])
    if version > SCHEMA_VERSION:
        raise StoreUnsupported(
            said(
                f"automations store is at schema {version}, newer than this build "
                f"({SCHEMA_VERSION}); it is left untouched",
                "errorsAutomations.store.schemaNewer",
                version=str(version),
                schemaVersion=SCHEMA_VERSION,
            )
        )


def rollback_schema(to: int) -> dict:
    """Take the store back to schema ``to`` for the previous build, deleting nothing (#2614 T2).

    A build refuses a store newer than itself, so rolling the app back past a schema bump needs
    the file stamped down first. v10 only ADDS nullable ``*_msg`` columns that a v9 build never
    names (every ``INSERT`` here names its columns, and every read projects named ones), so the
    way back is ``user_version`` set to ``to`` in one transaction, and nothing else: no column is
    dropped, nothing is copied. Opening the store with this build again re-runs the idempotent
    steps and converges. v11 only adds the table of the canvas's saves (#3033), which an older
    build never names. A message the older build left stale (it rewrote the English
    beside it) no longer renders to that English, so it is never shown."""
    if to not in ROLLBACK_TARGETS:
        raise StoreError(
            said(
                f"cannot roll the automations store back to schema {to}",
                "errorsAutomations.store.cannotRollBack",
                to=str(to),
            ),
            status=422,
        )
    p = db_path()
    if not p.exists():
        raise StoreError(
            said(
                "there is no automations store to roll back",
                "errorsAutomations.store.noStoreToRollBack",
            ),
            status=404,
        )
    with _schema_lock:
        con = _raw_connect(p)
        try:
            con.execute("BEGIN IMMEDIATE")
            try:
                version = int(con.execute("PRAGMA user_version").fetchone()[0])
                if version > SCHEMA_VERSION:
                    raise StoreUnsupported(
                        said(
                            f"automations store is at schema {version}, newer than this build "
                            f"({SCHEMA_VERSION}); it is left untouched",
                            "errorsAutomations.store.schemaNewer",
                            version=str(version),
                            schemaVersion=SCHEMA_VERSION,
                        )
                    )
                if version <= to:
                    raise StoreError(
                        said(
                            f"the automations store is at schema {version}; nothing to roll back",
                            "errorsAutomations.store.nothingToRollBack",
                            version=str(version),
                        ),
                        status=409,
                    )
                con.execute(f"PRAGMA user_version={int(to)}")
                con.execute("COMMIT")
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    con.execute("ROLLBACK")
                raise
        finally:
            con.close()
        _schema_done.discard(str(p))
    return {"from": version, "to": to}


@contextlib.contextmanager
def _tx():
    """One IMMEDIATE transaction: every read inside it sees exactly what its writes build on."""
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            _refuse_newer(con)
            yield con
        except BaseException:
            if con.in_transaction:  # `delete(also=)` may have committed before what raised
                con.execute("ROLLBACK")
            raise
        else:
            if con.in_transaction:
                con.execute("COMMIT")
    finally:
        con.close()


@contextlib.contextmanager
def _read():
    con = _connect()
    try:
        _refuse_newer(con)  # a clean refusal (503), never a crash on columns it does not know
        yield con
    finally:
        con.close()


# ---- run ownership -------------------------------------------------------------------------------
#
# A `dispatching` run belongs to the process that claimed it. Its token is `pid:start:instance`,
# where `start` is the process start time from /proc (so a recycled pid is not the same owner).
# Any owner's due check recovers `dispatching` runs whose owner is gone — and never touches a run
# whose owner is alive, which is what lets a peer's Run now finish on its own.

_OWNER: tuple[int, str] | None = None


def _proc_start(pid: int) -> str | None:
    try:
        raw = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return None
    # Field 22 (starttime), counted after the parenthesised command name, which may hold spaces.
    fields = raw.rsplit(")", 1)[-1].split()
    return fields[19] if len(fields) > 19 else None


def owner_token() -> str:
    global _OWNER
    pid = os.getpid()
    if _OWNER is None or _OWNER[0] != pid:
        _OWNER = (pid, f"{pid}:{_proc_start(pid) or '?'}:{uuid.uuid4().hex[:8]}")
    return _OWNER[1]


def owner_alive(token: str) -> bool:
    """Is the process that owns a run still the one running? Unparseable ⇒ not alive."""
    try:
        pid_s, start, _inst = token.split(":")
        pid = int(pid_s)
    except ValueError:
        return False
    if token == owner_token():
        return True
    if pid <= 0 or start == "?":
        return False
    return _proc_start(pid) == start


# ---- rows ---------------------------------------------------------------------------------------


def _loads(raw: object, default):
    try:
        v = json.loads(raw) if isinstance(raw, str) else default
    except ValueError:
        return default
    return v if v is not None else default


def _row(r: sqlite3.Row) -> dict:
    """A stored automation, read LENIENTLY: an unreadable config runs nothing (``config: None``)."""
    return {
        "id": r["id"],
        "name": r["name"],
        "config": model.coerce_config(_loads(r["config"], None)),
        "pins": _loads(r["pins"], {}),
        "revision": int(r["revision"]),
        "enabled": bool(r["enabled"]),
        "paused": bool(r["paused"]),
        "paused_reason": stored_text.shown(r["paused_reason"] or "", r["paused_reason_msg"]),
        "needs_reapproval": bool(r["needs_reapproval"]),
        "reapproval_reason": stored_text.shown(
            r["reapproval_reason"] or "", r["reapproval_reason_msg"]
        ),
        "consented_at": r["consented_at"],
        "consented_scope": _loads(r["consented_scope"], None),
        "active_since": r["active_since"],
        "consecutive_failures": int(r["consecutive_failures"]),
        "failure_episode": r["failure_episode"] or "",
        "check_note": stored_text.shown(r["check_note"] or "", r["check_note_msg"]),
        "made_from": _loads(r["made_from"], None),
        "created_at": r["created_at"],
        "updated_at": r["updated_at"],
    }


def _run(r: sqlite3.Row) -> dict:
    return {
        "id": r["id"],
        "automation_id": r["automation_id"],
        "trigger": r["trigger"],
        "slot": r["slot"],
        "fire_at": r["fire_at"],
        "catch_up": bool(r["catch_up"]),
        "covered": int(r["covered"]),
        "state": r["state"],
        "outcome": r["outcome"],
        "result_class": OUTCOME_CLASS.get(r["outcome"], "pending") if r["outcome"] else "pending",
        "reason": stored_text.shown(r["reason"], r["reason_msg"]),
        "scope": _loads(r["scope"], {}),
        "inputs": _loads(r["inputs"], {}),
        "mission_id": r["mission_id"],
        "session_key": r["session_key"],
        "counts": bool(r["counts"]),
        "created_at": r["created_at"],
        "finished_at": r["finished_at"],
        "queue_capacity": r["queue_capacity"] if "queue_capacity" in r.keys() else "",
        "attempt": int(r["attempt"]),
        "root": r["root"] or r["id"],
        "not_before": float(r["not_before"]),
        "subject": r["subject"],
        "recovery": r["recovery"],
        "delivery": r["delivery"],
        "done_key": r["done_key"],
        "reruns": int(r["reruns"]),
    }


#: An automation id: ASCII lowercase letters and digits (they are minted as 16 hex characters).
ID_RE = re.compile(r"[a-z0-9]{1,64}", re.ASCII)


def _get(con, aid: str) -> dict:
    if not isinstance(aid, str) or not ID_RE.fullmatch(aid):
        raise NotFound()  # malformed is simply unknown: 404, and never a lock file
    r = con.execute("SELECT * FROM automations WHERE id=?", (aid,)).fetchone()
    if r is None:
        raise NotFound()
    return _row(r)


# ---- automations --------------------------------------------------------------------------------


def _check_webhook_ref(con, config: dict | None) -> None:
    """A picked webhook must exist and be pickable — read INSIDE the writing transaction, so a
    concurrent `webhooks.delete` (which checks references inside its own) can never leave an
    automation pointing at nothing (#2221)."""
    trig = (config or {}).get("trigger") or {}
    wid = trig.get("webhook_id") if trig.get("kind") == "webhook" else None
    if not wid:
        return
    r = con.execute("SELECT legacy_automation FROM webhooks WHERE id=?", (wid,)).fetchone()
    if r is None or r["legacy_automation"]:
        raise StoreError(
            said(
                "that webhook doesn't exist (or can't be picked)",
                "errorsAutomations.store.noWebhook",
            ),
            422,
        )


def source_of(aid: str, config: dict | None) -> str | None:
    """The webhook a delivery for automation ``aid`` must have come through: the one it picked."""
    trig = (config or {}).get("trigger") or {}
    if trig.get("kind") != "webhook":
        return None
    return trig.get("webhook_id")


_AID_RE = re.compile(r"^[0-9a-f]{16}$")


#: How long a Save can be finished by repeating it. After that its receipts go and only its id
#: stays, so a late repeat is refused instead of being taken for a new Save.
SAVES_KEEP_S = 30 * 86400.0
_EXPIRED = "{}"


def _receipt(con: sqlite3.Connection, receipt: tuple[str, str] | None) -> None:
    """Record, inside the write's own transaction, that this Save made this write."""
    if receipt is not None:
        con.execute(
            "INSERT INTO automation_saves (operation, ref, at) VALUES (?,?,?)",
            (*receipt, time.time()),
        )


def begin_save(operation: str, plan: dict) -> dict:
    """Record what a Save was given, once; returns what the operation was FIRST given (empty: it
    expired)."""
    now = time.time()
    with _tx() as con:
        old = con.execute(
            "SELECT operation FROM automation_saves WHERE ref='' AND plan!=? AND at<?",
            (_EXPIRED, now - SAVES_KEEP_S),
        ).fetchall()
        for (late,) in old:
            con.execute("DELETE FROM automation_saves WHERE operation=? AND ref!=''", (late,))
            con.execute("UPDATE automation_saves SET plan=? WHERE operation=?", (_EXPIRED, late))
        con.execute(
            "INSERT OR IGNORE INTO automation_saves (operation, ref, plan, at) VALUES (?,'',?,?)",
            (operation, json.dumps(plan), now),
        )
        got = con.execute(
            "SELECT plan FROM automation_saves WHERE operation=? AND ref=''", (operation,)
        ).fetchone()
        return json.loads(got["plan"])


#: The playbook of a Save, beside its automations' ids (which hold no colon).
_PLAYBOOK = ":playbook"


def claim_playbook(operation: str, mark: list[int]) -> bool:
    """A Save is about to replace the playbook directory ``mark`` names. Called under the playbook
    store's exclusive lock. False: it claimed another one before, so it may already have written."""
    with _tx() as con:
        con.execute(
            "INSERT OR IGNORE INTO automation_saves (operation, ref, plan, at) VALUES (?,?,?,?)",
            (operation, _PLAYBOOK, json.dumps({"mark": mark}), time.time()),
        )
        got = con.execute(
            "SELECT plan FROM automation_saves WHERE operation=? AND ref=?", (operation, _PLAYBOOK)
        ).fetchone()
        return json.loads(got["plan"]) == {"mark": mark}


def playbook_written(operation: str) -> None:
    """The claimed playbook write was made (still under the playbook store's lock)."""
    with _tx() as con:
        con.execute(
            "UPDATE automation_saves SET plan=? WHERE operation=? AND ref=?",
            (json.dumps({"done": True}), operation, _PLAYBOOK),
        )


def playbook_of(operation: str) -> dict | None:
    """What a Save recorded of its playbook: ``{"mark"}`` (claimed), ``{"done"}`` or None."""
    with _read() as con:
        got = con.execute(
            "SELECT plan FROM automation_saves WHERE operation=? AND ref=?", (operation, _PLAYBOOK)
        ).fetchone()
    return json.loads(got["plan"]) if got else None


def save_of(operation: str) -> tuple[dict | None, frozenset[str]]:
    """What a Save was given (None: it never began, empty: it expired) and the automations it has
    written. Expiry is by age, not by whether anything has cleaned up since."""
    with _read() as con:
        rows = con.execute(
            "SELECT ref, plan, at FROM automation_saves WHERE operation=?", (operation,)
        ).fetchall()
    plan = next((r for r in rows if not r["ref"]), None)
    if plan is not None:
        late = plan["at"] < time.time() - SAVES_KEEP_S
        plan = {} if late else json.loads(plan["plan"])
    return plan, frozenset(r["ref"] for r in rows if r["ref"] not in ("", _PLAYBOOK))


def create(
    config: dict,
    pins: dict,
    *,
    now: float | None = None,
    aid: str | None = None,
    made_from: dict | None = None,
    check: Callable[[dict], None] | None = None,
    receipt: tuple[str, str] | None = None,
) -> dict:
    """``aid`` lets a caller choose the id, so it can find what it created after a crash (a
    workflow install, #2610). An id that exists is refused: the caller looks first.

    ``made_from`` names the gallery item whose setup creates it (#2653), written once here.

    ``check(config)`` runs INSIDE the writing transaction and raises to refuse: what the config
    references must still exist at the commit (`unless_referenced` is the other half)."""
    ts = time.time() if now is None else now
    if aid is None:
        aid = uuid.uuid4().hex[:16]
    elif not _AID_RE.fullmatch(aid):
        raise ValueError(f"not an automation id: {aid!r}")  # a bug
    with _tx() as con:
        _check_webhook_ref(con, config)
        if check is not None:
            check(config)
        if con.execute("SELECT 1 FROM automations WHERE id=?", (aid,)).fetchone() is not None:
            raise StoreError(
                said(
                    "an automation with this id already exists", "errorsAutomations.store.idExists"
                ),
                status=409,
            )
        con.execute(
            "INSERT INTO automations (id, name, config, pins, revision, made_from, created_at, "
            "updated_at) VALUES (?,?,?,?,1,?,?,?)",
            (
                aid,
                config["name"],
                json.dumps(config),
                json.dumps(pins),
                json.dumps(made_from) if made_from else None,
                ts,
                ts,
            ),
        )
        _receipt(con, receipt)
        return _get(con, aid)


def get(aid: str) -> dict:
    with _read() as con:
        return _get(con, aid)


@contextlib.contextmanager
def standing(aid: str):
    """Hold this store's WRITE lock and yield the automation as it is under it (#2221 P3).

    Every way an operator withdraws an automation's authority (pause, turn off, edit, approve
    again, delete) and every pause the app writes itself is a write to this store, so none of them
    can commit while the block runs: each either committed before it (and the row yielded here
    says so) or waits until it is over. A caller does the ONE short write that authority allows
    inside the block and nothing else; nothing inside may write this store. Raises
    :class:`NotFound` for a deleted automation; a peer holding the lock longer than the busy
    timeout is `sqlite3.OperationalError`, as for any write."""
    with _tx() as con:
        yield _get(con, aid)


def list_all(*, aids: list[str] | None = None) -> list[dict]:
    """All automations by creation time, optionally just the IDs linked by workflows."""
    if aids is not None and not aids:
        return []
    with _read() as con:
        if aids is None:
            return [_row(r) for r in con.execute("SELECT * FROM automations ORDER BY created_at")]
        rows = []
        for batch in id_batches(con, aids):
            marks = ",".join("?" * len(batch))
            rows.extend(
                con.execute(f"SELECT rowid, * FROM automations WHERE id IN ({marks})", batch)  # noqa: S608
            )
        # Match the unfiltered order even across batches with the same creation time.
        rows.sort(key=lambda r: (r["created_at"], r["rowid"]))
        return [_row(r) for r in rows]


_JSON_COLUMNS = ("config", "pins", "consented_scope")


def mutate(
    aid: str,
    fn: Callable[[dict], dict | None],
    *,
    expect_revision: int | None = None,
    check: Callable[[dict], None] | None = None,
    receipt: tuple[str, str] | None = None,
) -> dict:
    """Read-modify-write one automation under ONE transaction.

    ``fn(row)`` returns the columns to set (``None`` = nothing). A stale ``expect_revision`` is a
    :class:`Conflict`, and nothing is written. ``check(config)`` as for `create`, for a write
    that sets the config."""
    with _withdrawing(aid) as con:
        row = _get(con, aid)
        if expect_revision is not None and row["revision"] != expect_revision:
            raise Conflict()
        updates = fn(row)
        if not updates:
            return row
        updates = _with_msgs(updates)
        if "config" in updates:
            _check_webhook_ref(con, updates["config"])
            if check is not None:
                check(updates["config"])
        enc = {
            k: (json.dumps(v) if k in _JSON_COLUMNS and v is not None else v)
            for k, v in updates.items()
        }
        enc["revision"] = row["revision"] + 1
        enc["updated_at"] = time.time()
        cols = ", ".join(f"{k}=?" for k in enc)
        con.execute(f"UPDATE automations SET {cols} WHERE id=?", (*enc.values(), aid))  # noqa: S608
        _receipt(con, receipt)
        return _get(con, aid)


def unless_referenced(refers: Callable[[dict], bool], effect: Callable[[], None]) -> bool:
    """Run ``effect`` only while NO automation satisfies ``refers``, both inside one writing
    transaction (#2653). No automation can be created or changed between the look and the
    effect, and one committed afterwards is refused by its own ``check`` (`create`, `mutate`),
    which reads inside its transaction too. ``False``: something refers to it, nothing was done.
    An unreadable config counts as referring: unknown is never "unused"."""
    with _tx() as con:
        for r in con.execute("SELECT * FROM automations"):
            row = _row(r)
            if row["config"] is None or refers(row):
                return False
        effect()
        return True


def delete(
    aid: str,
    *,
    expect_revision: int | None = None,
    also: Callable[[dict, list[dict], Callable[[], None]], None] | None = None,
    receipt: tuple[str, str] | None = None,
) -> None:
    """Delete one automation and what belongs to it, in ONE transaction.

    ``also(row, others, commit)`` (HQ's Undo of a setup, #2792) runs inside it, last, after every
    refusal above, with every OTHER automation as read in it. An exception it raises before it
    calls ``commit`` rolls the whole delete back. It calls ``commit`` itself, under its own lock,
    right before an effect outside this database (the setup's template), so that effect is made
    only after this delete is durable: a failed commit leaves both, and a stop between the two
    leaves an unused template, never an automation whose template is gone. Without a call the
    delete commits as usual."""
    with _withdrawing(aid) as con:
        row = _get(con, aid)
        if expect_revision is not None and row["revision"] != expect_revision:
            raise Conflict()
        active = con.execute(
            "SELECT COUNT(*) FROM automation_runs WHERE automation_id=? AND state='dispatching'",
            (aid,),
        ).fetchone()[0]
        if active:
            raise StoreError(
                said(
                    "a run of this automation is starting — try again in a moment",
                    "errorsAutomations.store.runStarting",
                ),
                409,
            )
        # The id is random and never reused, so its claims can go with it; ORIGINS stay, so work it
        # started is still marked as automated after the automation is gone.
        con.execute(
            "DELETE FROM automation_run_steps WHERE run_id IN "
            "(SELECT id FROM automation_runs WHERE automation_id=?)",
            (aid,),
        )
        # A #2202 review loop's OWN webhook (migrated into the list) goes with it, secrets included;
        # a shared webhook it merely picked stays.
        for legacy in con.execute(
            "SELECT id FROM webhooks WHERE legacy_automation=?", (aid,)
        ).fetchall():
            con.execute("DELETE FROM webhook_secrets WHERE webhook_id=?", (legacy["id"],))
            con.execute("DELETE FROM webhooks WHERE id=?", (legacy["id"],))
        for table in (
            "automation_runs",
            "automation_claims",
            "automation_watermarks",
            "automation_hook_secrets",
            "automation_hook_stats",
            "automation_review_items",
            "automation_review_records",
            "automation_items",
            "webhook_redecide",
            "automation_receipts",
            "automation_ledger",
        ):
            con.execute(f"DELETE FROM {table} WHERE automation_id=?", (aid,))  # noqa: S608
        con.execute("DELETE FROM automations WHERE id=?", (aid,))
        _receipt(con, receipt)
        if also is not None:
            # Last, after every refusal above: what it deletes outside this database is never
            # gone while the automation stays.
            others = [_row(r) for r in con.execute("SELECT * FROM automations")]
            also(row, others, lambda: con.execute("COMMIT"))


class ActivityReader:
    """Display-only queries on one schema-checked connection for a list or detail response.

    Each call finishes its SELECT before returning. There is no open transaction across
    rows and only the current row's run history is materialized.
    """

    def __init__(self, con: sqlite3.Connection):
        self._con = con

    def watermark(self, aid: str) -> dict | None:
        con = self._con
        r = con.execute(
            "SELECT slot, fire_at FROM automation_watermarks WHERE automation_id=?", (aid,)
        ).fetchone()
        return {"slot": r["slot"], "fire_at": r["fire_at"]} if r else None

    def runs_since(self, aid: str, since: float) -> list[dict]:
        con = self._con
        return [
            _run(r)
            for r in con.execute(
                "SELECT * FROM automation_runs WHERE automation_id=? AND created_at>=? "
                "ORDER BY created_at",
                (aid, since),
            )
        ]

    def last_run(self, aid: str) -> dict | None:
        con = self._con
        r = con.execute(
            "SELECT * FROM automation_runs WHERE automation_id=? ORDER BY created_at DESC LIMIT 1",
            (aid,),
        ).fetchone()
        return with_queue(con, _run(r)) if r else None


@contextlib.contextmanager
def activity_reader():
    with _read() as con:
        yield ActivityReader(con)


def watermark(aid: str) -> dict | None:
    with activity_reader() as reader:
        return reader.watermark(aid)


def watermarks() -> dict[str, dict]:
    """Every automation's :func:`watermark`, in one read, for the scheduler's look at all of them.
    It may be a moment old: the claim re-reads the row's own inside its transaction."""
    with _read() as con:
        rows = con.execute("SELECT * FROM automation_watermarks").fetchall()
    return {r["automation_id"]: dict(r) for r in rows}


# ---- the claim ----------------------------------------------------------------------------------


def _held(row: dict, now: float) -> bool:
    """Whether an automation keeps its deliveries for later (#2481): consented, on and not expired,
    but paused, or waiting for its approval. Off, deleted, expired or never approved keeps none."""
    config = row["config"]
    if (
        config is None
        or row["consented_at"] is None
        or row["consented_scope"] is None
        or not row["enabled"]
    ):
        return False
    expires = config["policy"]["expires_at"]
    if expires is not None and now >= expires:
        return False
    return bool(
        row["paused"]
        or row["needs_reapproval"]
        or row["consented_scope"] != model.scope_of(config, row["pins"])
    )


def _eligibility(
    con,
    row: dict,
    *,
    manual: bool,
    now: float,
    queue_concurrency: bool = False,
    hold: bool = False,
) -> tuple[str, str]:
    """``(verdict, reason)``, read INSIDE the claim transaction. ``verdict`` is ``run``,
    ``skip`` (claim the slot, record a skipped run) or ``no`` (no claim, no record).
    ``queue_concurrency`` (#2422, a webhook delivery that launches a session): over
    ``max_concurrent`` is ``queue`` instead of ``skip``. ``hold`` (#2481, the same deliveries): a
    paused automation, or one waiting for approval, answers ``hold``: the delivery is kept."""
    config = row["config"]
    if hold and _held(row, now):
        return "hold", PARKED_DETAIL
    if config is None:
        return "no", _s(
            "this automation's stored configuration can't be read", "runs.claim.unreadable"
        )
    if row["consented_at"] is None or row["consented_scope"] is None:
        return "no", _s("this automation has never been approved", "runs.claim.neverApproved")
    if row["needs_reapproval"]:
        return "no", row["reapproval_reason"] or _s(
            "this automation needs re-approval", "runs.claim.needsReapproval"
        )
    if not row["enabled"]:
        return "no", _s("this automation is turned off", "runs.claim.off")
    if not manual and row["paused"]:
        # Run now on a PAUSED automation runs once without resuming; a schedule does not.
        return "no", _s("this automation is paused", "runs.claim.paused")
    if row["consented_scope"] != model.scope_of(config, row["pins"]):
        # The config and the receipt disagree — possible only through a hand edit or a bug. Never
        # run a scope nobody approved.
        return "no", RECEIPT_MISMATCH
    policy = config["policy"]
    if policy["expires_at"] is not None and now >= policy["expires_at"]:
        return "no", _s("this automation has expired", "runs.claim.expired")
    start, end = model.day_bounds(now, model.trigger_tz(config))
    fired = con.execute(
        "SELECT COUNT(*) FROM automation_runs WHERE automation_id=? AND counts=1 "
        "AND created_at>=? AND created_at<?",
        (row["id"], start, end),
    ).fetchone()[0]
    if fired >= policy["max_runs_per_day"]:
        return "skip", _s("skipped: daily cap reached", "runs.claim.capReached")
    active = con.execute(
        # In flight, or a dispatched mission that has not concluded (`ACTIVE_OUTCOMES`).
        "SELECT COUNT(*) FROM automation_runs WHERE automation_id=? AND "
        "(state='dispatching' OR outcome='started')",
        (row["id"],),
    ).fetchone()[0]
    if active >= policy["max_concurrent"]:
        if queue_concurrency:
            return "queue", QUEUE_CONCURRENCY_DETAIL
        return "skip", _s("skipped: previous run still active", "runs.claim.stillActive")
    return "run", ""


def _stale_claim(con, row: dict, slot: str, now: float, expect_revision: int) -> str:
    """Why a scheduled claim no longer matches the CURRENT row, or ``""``: a different revision
    than the one the due check read, or a slot that is not the due slot of the current trigger."""
    if row["revision"] != expect_revision:
        return _s("the automation changed after its due check", "runs.claim.changedAfterCheck")
    config = row["config"]
    if config is None:
        return _s("this automation's stored configuration can't be read", "runs.claim.unreadable")
    mark = con.execute(
        "SELECT fire_at FROM automation_watermarks WHERE automation_id=?", (row["id"],)
    ).fetchone()
    base = max(
        float(row["active_since"] or row["consented_at"] or now),
        float(mark["fire_at"]) if mark else float("-inf"),
    )
    due = model.due_slots(config["trigger"], base, now)
    if not due["count"] or due["last"][0] != slot:
        return _s("that slot is not due under the current schedule", "runs.claim.notDue")
    return ""


def begin_run(
    aid: str,
    *,
    trigger: str,
    slot: str,
    fire_at: float | None,
    catch_up: bool = False,
    covered: int = 1,
    now: float | None = None,
    force_skip: str = "",
    expect_revision: int | None = None,
) -> dict:
    """Claim ``(aid, slot)`` and record the run — ONE transaction (#1201 round 2).

    The consent, pause, expiry, cap and concurrency checks are re-read HERE, under the store's write
    lock, and the run is recorded ``dispatching`` with the scope it runs under before any effect. A
    disable or narrowing committed before this transaction therefore stops the run; one committed
    after it is acknowledged after the start record (the barrier, #1042).

    Returns ``{"run": dict | None, "claimed": bool, "reason": str}``. ``claimed`` is False when the
    slot was already claimed (a restart or a peer instance) — nothing is written then."""
    ts = time.time() if now is None else now
    manual = trigger == "manual"
    with _tx() as con:
        row = _get(con, aid)
        if con.execute(
            "SELECT 1 FROM automation_claims WHERE automation_id=? AND slot=?", (aid, slot)
        ).fetchone():
            return {
                "run": None,
                "claimed": False,
                "reason": _s("this slot has already run", "runs.claim.alreadyRan"),
            }
        if not manual and expect_revision is not None:  # the scheduler's claim
            stale = _stale_claim(con, row, slot, ts, expect_revision)
            if stale:
                # The scheduler decided on an older row. Claim NOTHING; the next tick re-decides
                # on the current configuration.
                return {"run": None, "claimed": False, "reason": stale, "stale": True}
        verdict, reason = _eligibility(con, row, manual=manual, now=ts)
        if verdict == "run" and force_skip:
            verdict, reason = "skip", force_skip
        if verdict == "no":
            return {"run": None, "claimed": False, "reason": reason}
        run_id = uuid.uuid4().hex
        con.execute(
            "INSERT INTO automation_claims (automation_id, slot, fire_at, claimed_at, run_id) "
            "VALUES (?,?,?,?,?)",
            (aid, slot, fire_at, ts, run_id),
        )
        if not manual and fire_at is not None:
            con.execute(
                "INSERT INTO automation_watermarks (automation_id, slot, fire_at, updated_at) "
                "VALUES (?,?,?,?) ON CONFLICT(automation_id) DO UPDATE SET "
                "slot=excluded.slot, fire_at=excluded.fire_at, updated_at=excluded.updated_at "
                "WHERE excluded.fire_at >= automation_watermarks.fire_at",
                (aid, slot, fire_at, ts),
            )
        scope = {
            "config": row["config"],
            "pins": row["pins"],
            "consented_scope": row["consented_scope"],
            "consented_at": row["consented_at"],
            "revision": row["revision"],
        }
        run = verdict == "run"
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, slot, fire_at, catch_up, "
            "covered, state, outcome, reason, reason_msg, scope, counts, owner, created_at, "
            "finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                run_id,
                aid,
                trigger,
                slot,
                fire_at,
                int(catch_up),
                int(covered),
                "dispatching" if run else "done",
                "" if run else "skipped",
                reason,
                _m(reason, reason),
                json.dumps(scope),
                1 if run else 0,
                owner_token() if run else "",
                ts,
                None if run else ts,
            ),
        )
        _step(con, run_id, "claimed" if run else "skipped", reason or _claim_detail(slot, covered))
        return {
            "run": _run(
                con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
            ),
            "claimed": True,
            "reason": reason,
        }


def _claim_detail(slot: str, covered: int) -> str:
    if covered > 1:
        return _s(
            f"catch-up run for {covered} missed slots, the latest {slot}",
            "runs.claim.catchUp",
            n=covered,
            slot=slot,
        )
    return _s(f"slot {slot}", "runs.claim.slot", slot=slot)


# ---- run progress -------------------------------------------------------------------------------


def _step(con, run_id: str, step: str, detail: str = "", *, now: float | None = None) -> None:
    seq = con.execute(
        "SELECT COALESCE(MAX(seq), 0) + 1 FROM automation_run_steps WHERE run_id=?", (run_id,)
    ).fetchone()[0]
    written = str(detail)[:1000]
    con.execute(
        "INSERT INTO automation_run_steps (run_id, seq, at, step, detail, detail_msg) "
        "VALUES (?,?,?,?,?,?)",
        (run_id, seq, time.time() if now is None else now, step[:64], written, _m(detail, written)),
    )


def add_step(run_id: str, step: str, detail: str = "", *, now: float | None = None) -> None:
    with _tx() as con:
        _step(con, run_id, step, detail, now=now)


#: What a run's ADMISSION wrote into its inputs (`begin_delivery`: the event label and the typed
#: delivered values). Written once, at admission, and never replaced by an action's record: a run
#: the automation queue puts back (`requeue`, #2422) is executed again from this row, and its
#: delivered values are what `automation_runner.with_delivered` fills the step with.
ADMISSION_INPUTS = ("event", "delivered", "item")


def set_inputs(run_id: str, inputs: dict) -> None:
    """The resolved inputs, as the operator may see them — MASKED text only (`[secret: name]`).

    Replaces the action's record; the admission's keys (`ADMISSION_INPUTS`) are kept as they were
    written, in the same transaction."""
    with _tx() as con:
        r = con.execute("SELECT inputs FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        old = _loads(r["inputs"], {}) if r is not None else {}
        if not isinstance(old, dict):
            old = {}
        kept = {k: old[k] for k in ADMISSION_INPUTS if k in old}
        con.execute(
            "UPDATE automation_runs SET inputs=? WHERE id=?",
            (json.dumps({**inputs, **kept}), run_id),
        )


def link(
    run_id: str,
    *,
    mission_id: str | None = None,
    session_key: str | None = None,
    origin: bool = True,
) -> None:
    """Attach what a run touched. ``origin`` also marks it as automated work (the origin badge) —
    true for a mission or session the run STARTED, false for a session it only typed into."""
    with _tx() as con:
        r = con.execute(
            "SELECT r.automation_id, a.name FROM automation_runs r JOIN automations a "
            "ON a.id=r.automation_id WHERE r.id=?",
            (run_id,),
        ).fetchone()
        if r is None:
            return
        marks: list[tuple[str, str]] = []
        if mission_id:
            con.execute("UPDATE automation_runs SET mission_id=? WHERE id=?", (mission_id, run_id))
            marks.append((f"mission:{mission_id}", "mission"))
        if session_key:
            con.execute(
                "UPDATE automation_runs SET session_key=? WHERE id=?", (session_key, run_id)
            )
            marks.append((session_key, "session"))
        if not origin:
            return
        for key, kind in marks:
            con.execute(
                "INSERT OR IGNORE INTO automation_origins "
                "(key, kind, automation_id, automation_name, run_id, created_at) "
                "VALUES (?,?,?,?,?,?)",
                (key, kind, r["automation_id"], r["name"], run_id, time.time()),
            )


def finish_run(run_id: str, outcome: str, reason: str = "", *, now: float | None = None) -> dict:
    """Record a run's outcome and settle the automation's failure accounting. ONE transaction.

    Returns ``{"run", "automation", "episode", "paused", "settled"}``, where ``episode`` is
    ``("open"|"close", key)`` or None, so the caller can notify OUTSIDE the transaction (the
    bell is a different store).

    **Settles ONCE.** Only a run still ``dispatching`` is settled (``WHERE state='dispatching'``):
    a second finish — a retry whose first attempt did land, a parked outcome replayed by a tick —
    neither double-counts a failure nor opens a second episode, and a late finish never overwrites
    a run already recorded ``interrupted``. Such a call returns the run as stored, ``settled:
    False``, with no episode."""
    if outcome not in OUTCOME_CLASS:
        raise ValueError(f"unknown outcome {outcome!r}")
    ts = time.time() if now is None else now
    with _tx() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if r is None:
            raise NotFound("run")
        cur = con.execute(
            "UPDATE automation_runs SET state='done', outcome=?, reason=?, reason_msg=?, "
            "finished_at=? WHERE id=? AND state='dispatching'",
            (outcome, reason[:1000], _m(reason, reason[:1000]), ts, run_id),
        )
        if cur.rowcount != 1:
            return {
                "run": _run(r),
                "automation": None,
                "episode": None,
                "paused": False,
                "settled": False,
            }
        _step(con, run_id, outcome, reason)
        # A sortie's item (#2221 P3) is written back in THIS transaction: the run's end and its
        # item's ledger state can never disagree.
        _ledger_settle(con, run_id, outcome, ts)
        return {**_settle(con, r["automation_id"], run_id, outcome), "settled": True}


def _settle(con, aid: str, run_id: str, outcome: str) -> dict:
    episode = None
    paused = False
    row_r = con.execute("SELECT * FROM automations WHERE id=?", (aid,)).fetchone()
    run = _run(con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone())
    if row_r is None:
        return {"run": run, "automation": None, "episode": None, "paused": False, "alert": None}
    row = _row(row_r)
    updates: dict = {}
    alert = None
    if outcome == "partial":
        # Never retried, never counted: paused at once, and announced once (its own key).
        if not row["paused"]:
            updates["paused"] = 1
            updates["paused_reason"] = PARTIAL_REASON
            paused = True
        alert = f"automation:{aid}:{run_id}:partial"
    elif outcome in FAILURE_OUTCOMES and run["attempt"] > 1:
        pass  # a later try of one delivery (#2481): its first try already counted and announced
    elif outcome in FAILURE_OUTCOMES:
        n = row["consecutive_failures"] + 1
        updates["consecutive_failures"] = n
        if not row["failure_episode"]:
            # The episode key is server-derived only — never model-authored text (#1086).
            key = f"automation:{aid}:{run_id}"
            updates["failure_episode"] = key
            episode = ("open", key)
        limit = (
            (row["config"] or {})
            .get("policy", {})
            .get("pause_after_failures", model.PAUSE_AFTER_FAILURES_DEFAULT)
        )
        if n >= limit and not row["paused"]:
            updates["paused"] = 1
            updates["paused_reason"] = _s(
                f"paused after {n} failed runs in a row", "runs.auto.pausedAfterFailures", n=n
            )
            paused = True
    elif outcome == "ok":
        if row["consecutive_failures"]:
            updates["consecutive_failures"] = 0
        if row["failure_episode"]:
            episode = ("close", row["failure_episode"])
            updates["failure_episode"] = ""
    if updates:
        updates = _with_msgs(updates)
        cols = ", ".join(f"{k}=?" for k in updates)
        con.execute(
            f"UPDATE automations SET {cols}, updated_at=? WHERE id=?",  # noqa: S608
            (*updates.values(), time.time(), aid),
        )
        row = _row(con.execute("SELECT * FROM automations WHERE id=?", (aid,)).fetchone())
    return {"run": run, "automation": row, "episode": episode, "paused": paused, "alert": alert}


def conclude(run_id: str, outcome: str, reason: str) -> dict | None:
    """Move a ``started``/``review`` mission run to its conclusion. Idempotent."""
    with _tx() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if r is None or r["outcome"] not in ("started", "review") or r["outcome"] == outcome:
            return None
        con.execute(
            "UPDATE automation_runs SET outcome=?, reason=?, reason_msg=?, finished_at=? "
            "WHERE id=?",
            (outcome, reason[:1000], _m(reason, reason[:1000]), time.time(), run_id),
        )
        _step(con, run_id, outcome, reason)
        # The sortie's close (#2221 P3): the run's conclusion and its item's ledger state commit
        # together, or neither does.
        _ledger_settle(con, run_id, outcome, time.time())
        if outcome in ("ok", "failed"):
            return _settle(con, r["automation_id"], run_id, outcome)
        return None


def pending_missions() -> list[dict]:
    with _read() as con:
        return [
            _run(r)
            for r in con.execute(
                "SELECT * FROM automation_runs WHERE outcome IN ('started','review') "
                "AND mission_id IS NOT NULL"
            )
        ]


#: The run steps that settle "close the session when it's done" (#2405): once one is recorded the
#: run's session is never looked at again.
CLOSE_SETTLED_STEPS = ("session_closed", "session_left_open")
#: How long after its run a session is still closed when done. Older ones are left alone.
CLOSE_WINDOW_S = 7 * 24 * 3600.0


def runs_to_close(*, now: float | None = None, run_ids: list[str] | None = None) -> list[dict]:
    """Runs whose consented scope says "close the session when it's done" (#2405), or whose session
    a Close a session automation asked to close and is still waited for (#2489), that started
    their session (`ok`) within `CLOSE_WINDOW_S`, and whose closing is not settled yet. The scope
    is the one the run was admitted under, so a later edit never closes an older run's session.
    Workflows pass the displayed run IDs. Sweeps omit the filter and see all open runs."""
    if run_ids is not None and not run_ids:
        return []
    ts = time.time() if now is None else now
    sql = (
        "SELECT * FROM automation_runs r WHERE r.outcome='ok' AND r.session_key IS NOT NULL "
        "AND r.created_at >= ? AND NOT EXISTS (SELECT 1 FROM automation_run_steps s "
        "WHERE s.run_id=r.id AND s.step IN (?,?))"
    )
    args = (ts - CLOSE_WINDOW_S, *CLOSE_SETTLED_STEPS)
    with _read() as con:
        if run_ids is None:
            rows = con.execute(sql, args).fetchall()
        else:
            rows = []
            for batch in id_batches(con, run_ids, reserved=len(args)):
                marks = ",".join("?" * len(batch))
                rows.extend(con.execute(f"{sql} AND r.id IN ({marks})", (*args, *batch)))
        asked = _requests_by_run(con, (r["id"] for r in rows))
    return [run for run in map(_run, rows) if asked.get(run["id"]) or close_chosen(run)]


# ---- a Close a session automation's requests (#2489) --------------------------------------------
#
# One step on the SOURCE run per requesting run, its detail that run's id. Open: asked for and not
# ended by the same requesting run. What settles a source run says so on each requesting run too, in
# the same transaction, so neither can be recorded without the other.

CLOSE_REQUESTED, CLOSE_REQUEST_ENDED = "close_requested", "close_request_ended"
#: MATCHING runs read per request, and sessions one delivery may ask to close.
CLOSE_LOOKUP_MAX, CLOSE_REQUESTS_MAX = 200, 10


def _requests_by_run(con, run_ids: Iterable[str]) -> dict[str, dict[str, float]]:
    """Replay by source run and requesting run. A later request can reopen a pair."""
    out: dict[str, dict[str, float]] = {}
    for s in _step_rows(con, run_ids, (CLOSE_REQUESTED, CLOSE_REQUEST_ENDED)):
        pending = out.setdefault(s["run_id"], {})
        if s["step"] == CLOSE_REQUESTED:
            pending.setdefault(s["detail"], float(s["at"]))
        else:
            pending.pop(s["detail"], None)
    return out


def _open_requests(con, run_id: str) -> dict[str, float]:
    """``{requesting run: first asked at}`` of ``run_id``'s open requests."""
    return _requests_by_run(con, [run_id]).get(run_id, {})


def open_close_requests(run_id: str) -> dict[str, float]:
    with _read() as con:
        return _open_requests(con, run_id)


def request_closes(
    requester: str,
    source_aid: str,
    item: dict[str, str],
    *,
    unchanged: Callable[[dict | None], bool],
    now: float | None = None,
) -> dict:
    """Ask the close sweep to close automation ``source_aid``'s open sessions whose delivered
    values equal ``item``. ONE transaction, which compares the source automation again
    (``unchanged``). ``{"drift", "requested", "left"}``. Idempotent: a request this run made
    already stays as it was."""
    if not item:
        raise ValueError("a close request needs its item")
    ts = time.time() if now is None else now
    with _tx() as con:
        a = con.execute("SELECT * FROM automations WHERE id=?", (source_aid,)).fetchone()
        if not unchanged(_row(a) if a is not None else None):
            return {"drift": True, "requested": 0, "left": 0}
        # The item is matched HERE, before any limit: an open session behind hundreds of other
        # items' runs is still found (Hermes on #2491). Names are `webhook_events.FIELD_RE`'s.
        fields = sorted(item.items())
        match = " AND ".join("json_extract(r.inputs, ?) = ?" for _ in fields)
        rows = con.execute(
            "SELECT * FROM automation_runs r WHERE r.automation_id=? AND r.outcome='ok' "  # noqa: S608 — placeholders only
            "AND r.session_key IS NOT NULL AND r.created_at >= ? AND NOT EXISTS (SELECT 1 FROM "
            "automation_run_steps s WHERE s.run_id=r.id AND s.step IN (?,?)) "
            f"AND json_valid(r.inputs) AND {match} "
            "ORDER BY r.created_at DESC, r.id DESC LIMIT ?",
            (
                source_aid,
                ts - CLOSE_WINDOW_S,
                *CLOSE_SETTLED_STEPS,
                *(x for name, value in fields for x in (f'$.delivered."{name}"', value)),
                CLOSE_LOOKUP_MAX,
            ),
        ).fetchall()
        hits = [
            r
            for r in rows
            if ((_loads(r["scope"], {}).get("config") or {}).get("action") or {}).get("kind")
            == "start_session"
        ]
        for r in hits[:CLOSE_REQUESTS_MAX]:
            if con.execute(
                "SELECT 1 FROM automation_run_steps WHERE run_id=? AND step=? AND detail=?",
                (r["id"], CLOSE_REQUESTED, requester),
            ).fetchone():
                continue
            _step(con, r["id"], CLOSE_REQUESTED, requester)
            _step(con, requester, CLOSE_REQUESTED, r["session_key"])
        return {
            "drift": False,
            "requested": min(len(hits), CLOSE_REQUESTS_MAX),
            "left": max(0, len(hits) - CLOSE_REQUESTS_MAX),
        }


def settle_close(run_id: str, step: str, detail: str) -> None:
    """``run_id``'s session was closed or left open, for good: its step, and on every run that had
    asked for it what became of it. ONE transaction, once."""
    if step not in CLOSE_SETTLED_STEPS:
        raise ValueError(f"not a settling step: {step!r}")
    with _tx() as con:
        r = con.execute("SELECT session_key FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if (
            r is None
            or con.execute(
                "SELECT 1 FROM automation_run_steps WHERE run_id=? AND step IN (?,?)",
                (run_id, *CLOSE_SETTLED_STEPS),
            ).fetchone()
        ):
            return
        for requester in _open_requests(con, run_id):
            _step(con, requester, step, _for_session(r["session_key"], detail))
            _step(con, run_id, CLOSE_REQUEST_ENDED, requester)
        _step(con, run_id, step, detail)


def end_close_requests(run_id: str, requesters: list[str], why: str) -> None:
    """These requests waited long enough; the session stays as it is. ONE transaction."""
    with _tx() as con:
        r = con.execute("SELECT session_key FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        still = _open_requests(con, run_id)
        for requester in requesters:
            if r is None or requester not in still:
                continue
            _step(con, run_id, CLOSE_REQUEST_ENDED, requester)
            _step(con, requester, "session_left_open", _for_session(r["session_key"], why))


def _for_session(key: object, detail: str) -> str:
    """What became of another run's session, as the requesting run's step: ``<key>: <detail>``."""
    english = f"{key}: {detail}"
    if not isinstance(key, str):
        return english
    return runs_text.said_with(english, "runs.close.forSession", "detail", detail, session=key)


def close_chosen(run: dict) -> bool:
    """Whether ``run`` was admitted under a consent that says "close the session when it's
    done": the CONSENTED scope stored with the run (`begin_run`'s ``consented_scope``), never
    its config."""
    consented = (run.get("scope") or {}).get("consented_scope")
    return isinstance(consented, dict) and consented.get("close_when_done") is True


def step_at(run_id: str, step: str, detail: str) -> float | None:
    """When ``run_id`` first recorded ``step`` with exactly ``detail``, or None (#2466)."""
    with _read() as con:
        row = con.execute(
            "SELECT MIN(at) FROM automation_run_steps WHERE run_id=? AND step=? AND detail=?",
            (run_id, step[:64], str(detail)[:1000]),
        ).fetchone()
    return None if row is None or row[0] is None else float(row[0])


def has_step(run_id: str, step: str) -> bool:
    with _read() as con:
        return (
            con.execute(
                "SELECT 1 FROM automation_run_steps WHERE run_id=? AND step=? LIMIT 1",
                (run_id, step),
            ).fetchone()
            is not None
        )


def recover_interrupted(*, now: float | None = None) -> list[str]:
    """Every run left ``dispatching`` by an owner that is GONE becomes ``interrupted`` — never
    resumed, never replayed. A run whose owner process is alive is never touched."""
    ts = time.time() if now is None else now
    with _tx() as con:
        rows = con.execute(
            "SELECT id, owner, mission_id FROM automation_runs WHERE state='dispatching'"
        ).fetchall()
        ids = []
        for r in rows:
            if owner_alive(r["owner"] or ""):
                continue
            pending = (
                r["mission_id"] is None
                and con.execute(
                    "SELECT 1 FROM automation_run_steps WHERE run_id=? AND step=?",
                    (r["id"], MISSION_PENDING_STEP),
                ).fetchone()
            )
            if (
                r["mission_id"] is not None
                and con.execute(
                    "SELECT 1 FROM automation_run_steps WHERE run_id=? AND step=?",
                    (r["id"], SORTIE_STEP),
                ).fetchone()
            ):
                # A sortie whose launch was RECORDED before the stop (#2221 P3): its mission
                # exists and is planned, so nothing about it is unknown. The run follows its
                # mission like any started one, and its item stays open.
                recovered = _s(brand.named(SORTIE_RECOVERED_REASON), "runs.sortie.recovered")
                con.execute(
                    "UPDATE automation_runs SET state='done', outcome='started', reason=?, "
                    "reason_msg=?, finished_at=? WHERE id=?",
                    (recovered, _m(recovered, recovered), ts, r["id"]),
                )
                _step(con, r["id"], "started", recovered)
                _ledger_settle(con, r["id"], "started", ts)
                continue
            reason = (
                _s(INTERRUPTED_REASON + MISSION_MAY_EXIST, "runs.run.interruptedMission")
                if pending
                else INTERRUPTED_REASON
            )
            con.execute(
                "UPDATE automation_runs SET state='done', outcome='interrupted', reason=?, "
                "reason_msg=?, finished_at=? WHERE id=?",
                (reason, _m(reason, reason), ts, r["id"]),
            )
            _step(con, r["id"], "interrupted", reason)
            # A sortie's item becomes `unknown` with it: never replayed, it asks (#2221 P3).
            _ledger_settle(con, r["id"], "interrupted", ts)
            ids.append(r["id"])
        return ids


def flag_reapproval(
    aid: str, reason: str, *, observed_revision: int | None, receipt_mismatch: bool = False
) -> dict:
    """Mark an automation *needs re-approval* and pause it — but only if the drift that was
    observed is STILL true: the row still has ``observed_revision`` and its consented pins still
    differ from the inputs as they are NOW. A consent (or an edit) that landed after the
    observation makes this a no-op, so a stale observation can never revoke newer consent."""

    def fn(row: dict) -> dict | None:
        if row["needs_reapproval"] or row["config"] is None:
            return None
        if observed_revision is not None and row["revision"] != observed_revision:
            return None
        if receipt_mismatch:
            # The receipt no longer matches its own config (a receipt from before a scope field
            # was added): still true under the lock, or this is a no-op.
            if row["consented_scope"] == model.scope_of(row["config"], row["pins"]):
                return None
            return {"needs_reapproval": 1, "reapproval_reason": reason, "paused": 1}
        try:
            current = model.compute_pins(row["config"])
        except model.PinsUnavailable:
            return None  # cannot tell now: not a drift
        if not model.pins_drift(row["pins"], current):
            return None
        return {"needs_reapproval": 1, "reapproval_reason": reason, "paused": 1}

    return mutate(aid, fn)


def set_check_note(aid: str, note: str) -> None:
    """Why the last due check could not decide (a transient resolution failure), or ``""``.
    Written WITHOUT a revision bump: it is an observation, not an edit."""
    with _tx() as con:
        con.execute(
            "UPDATE automations SET check_note=?, check_note_msg=? WHERE id=?",
            (note[:500], _m(note, note[:500]), aid),
        )


def set_made_from(aid: str, made_from: dict) -> bool:
    """Record where an existing automation came from (#2653), once: a row that already names an
    origin keeps it. No revision bump, it is not an edit. True when this call wrote it."""
    with _tx() as con:
        cur = con.execute(
            "UPDATE automations SET made_from=? WHERE id=? AND made_from IS NULL",
            (json.dumps(made_from), aid),
        )
        return cur.rowcount == 1


def set_run_limit(aid: str, minutes: int) -> bool:
    """Give an automation the run limit its install record held (#2653), once: one that has a
    ``policy.max_run_minutes`` keeps it. **No revision bump**, like `set_made_from`: it is not an
    edit. A run in dispatch checks that its automation's revision is the one it started under
    (`automation_runner.authority`), so a bump here would stop that run as "changed during the
    run". The limit is outside the consent scope, so nothing approved moves. True when this call
    wrote it; False for a row that has one, whose settings can't be read, or whose action the
    limit is not enforced for (`automations.limit_applies`: an automation edited to keep its
    session open is valid WITHOUT a limit and would be unreadable with one). What is written is
    read back through the lenient reader first: nothing unreadable is ever stored here."""
    with _tx() as con:
        got = con.execute("SELECT config FROM automations WHERE id=?", (aid,)).fetchone()
        if got is None:
            raise NotFound()
        config = _loads(got["config"], None)
        policy = config.get("policy") if isinstance(config, dict) else None
        if not isinstance(policy, dict) or "max_run_minutes" in policy:
            return False
        action = config.get("action")
        if not isinstance(action, dict) or not model.limit_applies(action):
            return False
        config = {**config, "policy": {**policy, "max_run_minutes": int(minutes)}}
        if model.coerce_config(config) is None:
            return False
        con.execute("UPDATE automations SET config=? WHERE id=?", (json.dumps(config), aid))
        return True


def made_from_all() -> dict[str, dict | None]:
    """``automation id -> made_from`` (None for one built by hand) for every automation: what the
    workflow gallery counts "in use" from (#2653). One read of two columns, no config parsed."""
    with _read() as con:
        return {
            r["id"]: _loads(r["made_from"], None)
            for r in con.execute("SELECT id, made_from FROM automations")
        }


# ---- reads --------------------------------------------------------------------------------------


def list_runs(aid: str, *, limit: int = 50, offset: int = 0) -> dict:
    limit = max(1, min(200, int(limit)))
    offset = max(0, int(offset))
    with _read() as con:
        total = con.execute(
            "SELECT COUNT(*) FROM automation_runs WHERE automation_id=?", (aid,)
        ).fetchone()[0]
        rows = con.execute(
            "SELECT * FROM automation_runs WHERE automation_id=? "
            "ORDER BY created_at DESC, id LIMIT ? OFFSET ?",
            (aid, limit, offset),
        ).fetchall()
        return {"runs": [with_queue(con, _run(r)) for r in rows], "total": int(total)}


def runs_since(aid: str, since: float) -> list[dict]:
    with activity_reader() as reader:
        return reader.runs_since(aid, since)


def last_run(aid: str) -> dict | None:
    with activity_reader() as reader:
        return reader.last_run(aid)


def last_runs(aids: list[str]) -> dict[str, dict]:
    """Newest run per automation, one query per ID batch. Rows only, no queue position."""
    if not aids:
        return {}
    out = {}
    with _read() as con:
        for batch in id_batches(con, aids):
            # Use automation_runs_by_automation to seek the maximum for each ID. Keep
            # every tie, with the last matching row winning as in the grouped join.
            values = ",".join("(?)" for _ in batch)
            rows = con.execute(
                f"WITH requested(aid) AS (VALUES {values}) "  # noqa: S608
                "SELECT r.* FROM requested a JOIN automation_runs r ON r.automation_id=a.aid "
                "AND r.created_at=(SELECT MAX(created_at) FROM automation_runs "
                "WHERE automation_id=a.aid)",
                batch,
            )
            out.update((r["automation_id"], _run(r)) for r in rows)
    return out


def _step_rows(con, run_ids: Iterable[str], steps: tuple[str, ...]) -> Iterator[sqlite3.Row]:
    """Read each run's selected events in journal order, including repeated events."""
    kinds = ",".join("?" * len(steps))
    for batch in id_batches(con, run_ids, reserved=len(steps)):
        marks = ",".join("?" * len(batch))
        yield from con.execute(
            "SELECT run_id, step, detail, detail_msg, at FROM automation_run_steps "  # noqa: S608
            f"WHERE run_id IN ({marks}) AND step IN ({kinds}) ORDER BY run_id, seq",
            (*batch, *steps),
        )


def run_steps(run_ids: list[str], steps: tuple[str, ...]) -> dict[str, list[dict]]:
    """Named steps, oldest first, for several runs in one query per ID batch."""
    if not run_ids or not steps:
        return {}
    out: dict[str, list[dict]] = {}
    with _read() as con:
        for r in _step_rows(con, run_ids, steps):
            out.setdefault(r["run_id"], []).append(
                {
                    "step": r["step"],
                    "detail": stored_text.shown(r["detail"], r["detail_msg"]),
                    "at": float(r["at"]),
                }
            )
    return out


def get_run(run_id: str) -> dict:
    with _read() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if r is None:
            raise NotFound("run")
        out = with_queue(con, _run(r))
        out["steps"] = [
            {
                "seq": s["seq"],
                "at": s["at"],
                "step": s["step"],
                "detail": stored_text.shown(s["detail"], s["detail_msg"]),
            }
            for s in con.execute(
                "SELECT * FROM automation_run_steps WHERE run_id=? ORDER BY seq", (run_id,)
            )
        ]
        return out


def origins() -> dict[str, dict]:
    with _read() as con:
        rows = con.execute(
            "SELECT o.key, o.kind, o.automation_id, o.run_id, "
            "COALESCE(a.name, o.automation_name) AS name, a.id IS NOT NULL AS present "
            "FROM automation_origins o LEFT JOIN automations a ON a.id=o.automation_id"
        ).fetchall()
        return {
            r["key"]: {
                "kind": r["kind"],
                "automation_id": r["automation_id"],
                "name": r["name"],
                "run_id": r["run_id"],
                "deleted": not r["present"],
            }
            for r in rows
        }


# ---- the automation queue (#2422) ---------------------------------------------------------------
#
# A queued run has NO effect yet: it was claimed (dedupe, daily cap) and admitted, and stopped at
# the step that would launch a session because a launch limit was full. It keeps its claim and
# its inputs; nothing but this section moves it. Its place in line is derived at read time
# (`(created_at, id)` among queued runs, across every automation), never stored.


def requeue(
    run_id: str,
    capacity: str,
    detail: str,
    *,
    now: float | None = None,
    not_before: float = 0.0,
) -> bool:
    """``dispatching`` → ``queued``: the run's launch was refused by a limit BEFORE anything was
    created (the caller holds that proof). Only this process's own run, and only once: a run a
    recovery already recorded ``interrupted`` stays so. Counts nothing toward the pause."""
    if capacity not in QUEUE_CAPACITIES:
        raise ValueError(f"unknown queue capacity {capacity!r}")
    with _tx() as con:
        cur = con.execute(
            "UPDATE automation_runs SET state='queued', owner='', reason=?, reason_msg=?, "
            "queue_capacity=?, not_before=? WHERE id=? AND state='dispatching' AND owner=?",
            (detail[:1000], _m(detail, detail[:1000]), capacity, not_before, run_id, owner_token()),
        )
        if cur.rowcount != 1:
            return False
        _step(con, run_id, "queued", detail)
        return True


def note_waiting_many(notes: list[tuple[str, str, str]]) -> None:
    """``[(run_id, capacity, detail)]``: the limit each still-queued run waits for NOW, as one
    drain pass found it. ONE write transaction; a row already saying so is left untouched."""
    with _tx() as con:
        con.executemany(
            "UPDATE automation_runs SET reason=?, reason_msg=?, queue_capacity=? WHERE id=? "
            "AND state='queued' AND (reason!=? OR queue_capacity!=?)",
            [(d[:1000], _m(d, d[:1000]), c, rid, d[:1000], c) for rid, c, d in notes],
        )


def queue_length() -> int:
    with _read() as con:
        return int(
            con.execute(
                "SELECT COUNT(*) FROM automation_runs WHERE state='queued' "
                "AND queue_capacity!='paused'"
            ).fetchone()[0]
        )


def queue_waiting(run: dict) -> bool:
    """Whether a run OLDER than ``run`` waits in the queue: ``run`` then queues behind it and
    never takes a slot that waiter is owed (#2422 rule 4). A newer waiter (a delivery queued
    behind this run's own `max_concurrent`) never holds it back."""
    with _read() as con:
        return (
            con.execute(
                "SELECT 1 FROM automation_runs WHERE state='queued' AND "  # noqa: S608
                f"{_RUNNABLE_SQL} AND (created_at < ? OR (created_at = ? AND id < ?)) LIMIT 1",
                (time.time(), run["created_at"], run["created_at"], run["id"]),
            ).fetchone()
            is not None
        )


def queued_page(
    after: tuple[float, str] | None = None, limit: int = 50, *, now: float | None = None
) -> list[dict]:
    """The next ``limit`` queued runs that may start now, in line order ``(created_at, id)``, after
    ``after`` (keyset paging through the ``(state, created_at, id)`` index). One kept through a
    pause, or not due yet (#2481), is not among them."""
    ts = time.time() if now is None else now
    with _read() as con:
        if after is None:
            rows = con.execute(
                "SELECT * FROM automation_runs WHERE state='queued' "  # noqa: S608
                f"AND {_RUNNABLE_SQL} ORDER BY created_at, id LIMIT ?",
                (ts, limit),
            ).fetchall()
        else:
            rows = con.execute(
                "SELECT * FROM automation_runs WHERE state='queued' "  # noqa: S608
                f"AND {_RUNNABLE_SQL} AND "
                "(created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at, id LIMIT ?",
                (ts, after[0], after[0], after[1], limit),
            ).fetchall()
        return [_run(r) for r in rows]


def _position(con, created_at: float, run_id: str) -> int:
    (ahead,) = con.execute(
        "SELECT COUNT(*) FROM automation_runs WHERE state='queued' AND "
        "(created_at < ? OR (created_at = ? AND id < ?))",
        (created_at, created_at, run_id),
    ).fetchone()
    return int(ahead) + 1


def with_queue(con, run: dict) -> dict:
    """``run`` with ``queue`` — its place in line (derived now), since when, and what it waits
    for — when it is queued; ``queue: None`` otherwise."""
    if run["state"] != "queued":
        return {**run, "queue": None}
    return {
        **run,
        "queue": {
            "position": _position(con, run["created_at"], run["id"]),
            "since": run["created_at"],
            "capacity": run.get("queue_capacity") or "",
            "detail": run.get("reason") or "",
        },
    }


#: `claim_queued` verdicts.
CLAIM_RUN, CLAIM_GONE, CLAIM_NOT_FIRST, CLAIM_CONCURRENCY, CLAIM_SETTLED = (
    "run",
    "gone",
    "not_first",
    "concurrency",
    "settled",
)


def _queued_consent(
    row: dict | None, run: sqlite3.Row, now: float, receipt_ok: bool | None = None
) -> str:
    """Why a queued run may no longer start (its automation as it is NOW), or ``""``.
    ``receipt_ok``: whether the row's receipt equals its config's scope, when the caller already
    knows (one answer per automation, not per run)."""
    if row is None:
        return _skip("skipped: the automation was deleted while it waited", "deleted")
    scope = _loads(run["scope"], {})
    if row["config"] is None:
        return _skip("skipped: the automation can't be read any more", "unreadable")
    if not row["enabled"]:
        return _skip("skipped: you turned it off while it waited", "turnedOff")
    if row["needs_reapproval"]:
        return _skip("skipped: it needs your approval again", "needsApproval")
    if run["trigger"] != "manual" and row["paused"]:
        return _skip("skipped: it was paused while it waited", "paused")
    if row["consented_scope"] != scope.get("consented_scope") or row["revision"] != scope.get(
        "revision"
    ):
        return _skip("skipped: you changed it while it waited", "changedWhileWaiting")
    if receipt_ok is None:
        receipt_ok = row["consented_scope"] == model.scope_of(row["config"], row["pins"])
    if not receipt_ok:
        english = "skipped: " + RECEIPT_MISMATCH
        return runs_text.said_with(english, "runs.skip.because", "why", RECEIPT_MISMATCH)
    expires = (row["config"].get("policy") or {}).get("expires_at")
    if expires is not None and now >= expires:
        return _skip("skipped: it expired while it waited", "expired")
    return ""


def settle_invalid_queued(*, now: float | None = None) -> list[str]:
    """Every queued run whose automation may no longer start it (turned off, deleted, paused,
    edited, needing re-approval, expired) → ``skipped`` with that reason, in ONE transaction,
    WHATEVER the launch limits say (Hermes on #2425): consent is reconciled before the drain
    asks any limit and before expiry, so a run the operator withdrew is never left waiting behind
    a full gate nor later recorded as a capacity failure. Counts nothing toward the pause. The
    walk is bounded by the queued rows (the daily caps bound them); each automation is read once.
    Returns the settled run ids."""
    ts = time.time() if now is None else now
    with _tx() as con:
        rows = con.execute(
            "SELECT * FROM automation_runs WHERE state='queued' ORDER BY created_at, id"
        ).fetchall()
        autos: dict[str, tuple[dict | None, bool]] = {}
        settled = []
        released = 0
        for r in rows:
            aid = r["automation_id"]
            if aid not in autos:
                a = con.execute("SELECT * FROM automations WHERE id=?", (aid,)).fetchone()
                row = _row(a) if a is not None else None
                ok = (
                    row is not None
                    and row["config"] is not None
                    and row["consented_scope"] == model.scope_of(row["config"], row["pins"])
                )
                autos[aid] = (row, ok)
            row, ok = autos[aid]
            why = _queued_consent(row, r, ts, receipt_ok=ok)
            if why and r["recovery"] == RECOVERY_OPEN:
                # A webhook event is OWED (#2481): a pause keeps it, and a change that leaves what
                # decided it untouched rebinds it to the consent the operator gave since.
                verdict = _recover_verdict(row, r, ts)
                if verdict == "park":
                    _park(con, r)
                    continue
                if verdict == "rebind":
                    _rebind(con, row, r)
                    why = ""
                elif verdict == "changed":
                    _redecide(con, r, ts)
                    settled.append(r["id"])
                    continue
            if not why:
                if r["queue_capacity"] != "paused":
                    continue
                if released < PARKED_RELEASE_PER_PASS:
                    released += _release(con, r, ts)
                continue
            _settle_queued(con, r["id"], why, ts)
            settled.append(r["id"])
        return settled


def _settle_queued(con, run_id: str, why: str, ts: float) -> None:
    con.execute(
        "UPDATE automation_runs SET state='done', outcome='skipped', reason=?, reason_msg=?, "
        "recovery=CASE recovery WHEN 'open' THEN 'settled' ELSE recovery END, "
        "finished_at=? WHERE id=? AND state='queued'",
        (why, _m(why, why), ts, run_id),
    )
    _step(con, run_id, "skipped", why)
    _ledger_settle(con, run_id, "skipped", ts)


def _redecide(con, r: sqlite3.Row, ts: float) -> None:
    """What decided this event changed: it is decided again from its kept body (`webhook_inbox`)
    under the automation as it is now. Its claim is released in the same transaction, so deciding it
    again can take it; a crash in between leaves the row that says it is still to be done."""
    con.execute(
        "DELETE FROM automation_claims WHERE automation_id=? AND slot=? AND run_id=?",
        (r["automation_id"], r["slot"], r["id"]),
    )
    if r["state"] == "queued":
        con.execute(
            "UPDATE automation_runs SET state='done', outcome='skipped', reason=?, reason_msg=?, "
            "finished_at=? WHERE id=?",
            (CHANGED_REASON, _m(CHANGED_REASON, CHANGED_REASON), ts, r["id"]),
        )
    con.execute("UPDATE automation_runs SET recovery='settled' WHERE id=?", (r["id"],))
    _step(con, r["id"], "recovery", runs_text.clause(CHANGED_REASON))
    if r["delivery"]:
        con.execute(
            "INSERT OR IGNORE INTO webhook_redecide (delivery, automation_id) VALUES (?,?)",
            (r["delivery"], r["automation_id"]),
        )


def deciding(config: dict | None) -> str:
    """What decided a delivery (#2481): the webhook, the conditions, "once per", the mapping and
    the action's kind, as one digest. A kept delivery runs under a newer consent only while this
    is unchanged: then its typed values and its claim mean exactly what they meant."""
    trig = (config or {}).get("trigger") or {}
    action = (config or {}).get("action") or {}
    if trig.get("kind") != "webhook" or not action:
        return ""
    blob = json.dumps(
        [
            trig.get("webhook_id"),
            trig.get("when") or [],
            trig.get("once_per") or [],
            webhook_events.mapping_lines(model.mapping_of(action)),
            action.get("kind"),
        ],
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(blob.encode()).hexdigest()


def _recover_verdict(row: dict | None, r: sqlite3.Row, now: float) -> str:
    """``park`` (keep it: the automation is paused or waits for approval), ``rebind`` (it may run
    under the automation as it is now), ``changed`` (what decided it is not what it was) or ``off``
    (turned off, deleted or expired: the operator's word for every event of it)."""
    if row is None or row["config"] is None or not row["enabled"]:
        return "off"
    expires = (row["config"].get("policy") or {}).get("expires_at")
    if expires is not None and now >= expires:
        return "off"
    if deciding(row["config"]) != deciding((_loads(r["scope"], {}) or {}).get("config")):
        return "changed"
    return "park" if _held(row, now) else "rebind"


def _scope_json(row: dict) -> str:
    return json.dumps(
        {
            "config": row["config"],
            "pins": row["pins"],
            "consented_scope": row["consented_scope"],
            "consented_at": row["consented_at"],
            "revision": row["revision"],
        }
    )


def _done_key(row: dict, r: sqlite3.Row) -> str:
    """The run's ``done_key`` under ``row``: its own while the rule is the one it was read under,
    else none — then it is never watched, because what would finish it can't be known."""
    old = ((_loads(r["scope"], {}) or {}).get("config") or {}).get("trigger") or {}
    new = (row["config"] or {}).get("trigger") or {}
    return r["done_key"] if old.get("done_when") == new.get("done_when") else ""


def _rebind(con, row: dict, r: sqlite3.Row) -> None:
    con.execute(
        "UPDATE automation_runs SET scope=?, done_key=? WHERE id=? AND state='queued'",
        (_scope_json(row), _done_key(row, r), r["id"]),
    )


#: The step that says when a run's session was first seen ended.
SESSION_ENDED_STEP = "session_ended"
#: The operator wrote in the run's session, or closed it: theirs from then on, whatever becomes of
#: it.
SESSION_TAKEN_STEP = "session_taken"


def _answered(con, r: sqlite3.Row) -> str:
    """Whether the delivery that finishes this run came: ``yes``, ``unsure`` or ``""``. ``yes``: one
    named this very run (or another of its chain), or one came for its revision since its first run
    was admitted and no OTHER revision of the item ever had a session here. With one, an unnamed
    verdict is unsure: that session may publish late, more than once, or after the operator took it
    up again, on what is then the newest revision. Nothing it was seen to do earlier rules that out;
    only a run's id does."""
    if not r["done_key"]:
        return ""
    root = r["root"] or r["id"]
    if con.execute(
        "SELECT 1 FROM automation_receipts WHERE automation_id=? AND key IN "
        "(SELECT 'run:' || id FROM automation_runs WHERE id=? OR root=?) LIMIT 1",
        (r["automation_id"], root, root),
    ).fetchone():
        return "yes"
    first = con.execute("SELECT created_at FROM automation_runs WHERE id=?", (root,)).fetchone()
    got = con.execute(
        "SELECT 1 FROM automation_receipts WHERE automation_id=? AND key=? AND at>=? LIMIT 1",
        (r["automation_id"], r["done_key"], float((first or r)["created_at"])),
    ).fetchone()
    if got is None:
        return ""
    if not r["subject"]:
        return "yes"
    older = con.execute(
        # A run from before schema v6 does not say its item: it may have been this one's.
        "SELECT 1 FROM automation_runs WHERE automation_id=? AND slot!=? AND session_key IS NOT "
        "NULL AND (subject=? OR (subject='' AND recovery='none' AND created_at>?)) LIMIT 1",
        (r["automation_id"], r["slot"], r["subject"], float(r["created_at"]) - 7 * 86400.0),
    ).fetchone()
    return "yes" if older is None else "unsure"


#: THE VERDICT EVENT: this step on a run, at the time its verdict was received (`verdict_at`).
#: Written in the transaction that records the receipt, on exactly one run, once.
VERDICT_STEP = "verdict"


def _mark_verdicts(con, aid: str, rows: list[sqlite3.Row], at: float) -> list[str]:
    """Write the verdict event on the newest STARTED run of each chain a receipt answers."""
    out = []
    for r in rows:
        if _answered(con, r) != "yes":
            continue
        root = r["root"] or r["id"]
        run = con.execute(
            "SELECT id FROM automation_runs WHERE automation_id=? AND (id=? OR root=?) "
            "AND session_key IS NOT NULL ORDER BY created_at DESC, id LIMIT 1",
            (aid, root, root),
        ).fetchone()
        if (
            run is None
            or con.execute(
                "SELECT 1 FROM automation_run_steps WHERE run_id=? AND step=?",
                (run["id"], VERDICT_STEP),
            ).fetchone()
        ):
            continue
        _step(con, run["id"], VERDICT_STEP, _s("its verdict arrived", "runs.why.answered"), now=at)
        out.append(run["id"])
    return out


def mark_verdict(run_id: str, *, now: float) -> None:
    """The event for a verdict that came before its run was recorded started. Idempotent."""
    with _tx() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if r is not None:
            _mark_verdicts(con, r["automation_id"], [r], now)


def verdict_at(run_id: str) -> float | None:
    """When this run's verdict was received, or None: the one internal event "verdict received for
    run X", durable, for any reader (the close sweep, #2479)."""
    with _read() as con:
        r = con.execute(
            "SELECT MIN(at) FROM automation_run_steps WHERE run_id=? AND step=?",
            (run_id, VERDICT_STEP),
        ).fetchone()
    return None if r is None or r[0] is None else float(r[0])


def _park(con, r: sqlite3.Row) -> None:
    if r["queue_capacity"] == "paused":
        return
    con.execute(
        "UPDATE automation_runs SET queue_capacity='paused', reason=?, reason_msg=? WHERE id=? "
        "AND state='queued'",
        (PARKED_DETAIL, _m(PARKED_DETAIL, PARKED_DETAIL), r["id"]),
    )
    _step(con, r["id"], "kept", PARKED_DETAIL)


def _release(con, r: sqlite3.Row, ts: float) -> int:
    """A kept delivery's automation runs again: it joins the line NOW, unless a newer event for
    the same item came meanwhile (then `claim_queued` settles it, like any other)."""
    con.execute(
        "UPDATE automation_runs SET queue_capacity='retry', reason=?, reason_msg=?, created_at=?, "
        "not_before=0 WHERE id=? AND state='queued' AND queue_capacity='paused'",
        (RUNS_AGAIN_DETAIL, _m(RUNS_AGAIN_DETAIL, RUNS_AGAIN_DETAIL), ts, r["id"]),
    )
    kept = f"{max(0.0, ts - float(r['created_at'])):.0f}"
    _step(con, r["id"], "released", _s(f"kept for {kept} s", "runs.queue.keptFor", seconds=kept))
    return 1


def _superseded(con, r: sqlite3.Row) -> str:
    """Why a run's item has moved past it (a newer event, or it is closed), or ``""``."""
    if not r["subject"]:
        return ""
    item = con.execute(
        "SELECT slot, closed FROM automation_items WHERE automation_id=? AND subject=?",
        (r["automation_id"], r["subject"]),
    ).fetchone()
    if item is None:
        return ""
    if item["closed"]:
        return CLOSED_REASON
    if item["slot"] and item["slot"] != r["slot"]:
        return SUPERSEDED_REASON
    return ""


def concurrency_full(aid: str) -> bool:
    """Whether automation ``aid`` already runs as many as its ``max_concurrent`` (an advisory
    read for the drain, so it takes no launch slot for a run that can't start; `claim_queued`
    decides in its own transaction)."""
    with _read() as con:
        a = con.execute("SELECT config FROM automations WHERE id=?", (aid,)).fetchone()
        if a is None:
            return False
        config = model.coerce_config(_loads(a["config"], None))
        if config is None:
            return False
        (active,) = con.execute(
            "SELECT COUNT(*) FROM automation_runs WHERE automation_id=? AND "
            "(state='dispatching' OR outcome='started')",
            (aid,),
        ).fetchone()
        return active >= config["policy"]["max_concurrent"]


def claim_queued(run_id: str, *, passed: frozenset[str] | set[str] = frozenset(), now=None) -> dict:
    """``queued`` → ``dispatching`` — ONE transaction (#2422 admission rule 3).

    Inside it: the run must still be queued (another drainer did not take it); every OLDER queued
    run must be one the caller's walk found blocked (``passed``), so the run is the oldest
    ELIGIBLE one; consent is re-read (turned off, deleted, paused, edited, needing re-approval or
    expired → ``skipped`` with that reason, which counts toward nothing); and the automation's
    ``max_concurrent`` must have room. Only then is the run ``dispatching`` under this process,
    from where a crash is ``interrupted: outcome unknown`` and never retried. Takes no new claim
    and counts nothing toward the daily cap again: its original claim stands.

    Returns ``{"verdict", "run"}``."""
    ts = time.time() if now is None else now
    with _tx() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if r is None or r["state"] != "queued":
            return {"verdict": CLAIM_GONE, "run": None}
        older = con.execute(
            "SELECT id FROM automation_runs WHERE state='queued' AND "  # noqa: S608
            f"{_RUNNABLE_SQL} AND (created_at < ? OR (created_at = ? AND id < ?))",
            (ts, r["created_at"], r["created_at"], run_id),
        ).fetchall()
        if any(o["id"] not in passed for o in older):
            return {"verdict": CLAIM_NOT_FIRST, "run": None}
        a = con.execute("SELECT * FROM automations WHERE id=?", (r["automation_id"],)).fetchone()
        row = _row(a) if a is not None else None
        why = _queued_consent(row, r, ts)
        if why and r["recovery"] == RECOVERY_OPEN:
            verdict = _recover_verdict(row, r, ts)
            if verdict == "park":
                _park(con, r)
                return {"verdict": CLAIM_GONE, "run": None}
            if verdict == "rebind":
                _rebind(con, row, r)
                why = ""
            elif verdict == "changed":
                _redecide(con, r, ts)
                got = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
                return {"verdict": CLAIM_SETTLED, "run": _run(got)}
        if not why and r["recovery"] == RECOVERY_OPEN:
            why = _superseded(con, r) or (ANSWERED_REASON if _answered(con, r) else "")
        if why:
            _settle_queued(con, run_id, why, ts)
            got = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
            return {"verdict": CLAIM_SETTLED, "run": _run(got)}
        (active,) = con.execute(
            "SELECT COUNT(*) FROM automation_runs WHERE automation_id=? AND "
            "(state='dispatching' OR outcome='started')",
            (r["automation_id"],),
        ).fetchone()
        if active >= row["config"]["policy"]["max_concurrent"]:
            return {"verdict": CLAIM_CONCURRENCY, "run": None}
        if not _counted(con, r):
            # Never counted (kept through a pause, or skipped by the cap): it counts today, or
            # waits for a day that has room.
            start, end = model.day_bounds(ts, model.trigger_tz(row["config"]))
            (fired,) = con.execute(
                "SELECT COUNT(*) FROM automation_runs WHERE automation_id=? AND counts=1 "
                "AND created_at>=? AND created_at<?",
                (r["automation_id"], start, end),
            ).fetchone()
            if fired >= row["config"]["policy"]["max_runs_per_day"]:
                con.execute(
                    "UPDATE automation_runs SET not_before=?, queue_capacity='retry', reason=?, "
                    "reason_msg=? WHERE id=? AND state='queued'",
                    (end, CAP_DETAIL, _m(CAP_DETAIL, CAP_DETAIL), run_id),
                )
                return {"verdict": CLAIM_GONE, "run": None}
            # It counts on the day it starts, so the cap bounds what starts, whenever it arrived.
            con.execute(
                "UPDATE automation_runs SET counts=1, created_at=? WHERE id=?", (ts, run_id)
            )
        con.execute(
            "UPDATE automation_runs SET state='dispatching', owner=? WHERE id=? AND state='queued'",
            (owner_token(), run_id),
        )
        waited = f"{max(0.0, ts - float(r['created_at'])):.0f}"
        _step(
            con, run_id, "dequeued", _s(f"waited {waited} s", "runs.queue.waited", seconds=waited)
        )
        if a is not None and a["queue_episode"]:
            # A run of this automation starts again: its "no free slot" episode is over.
            con.execute("UPDATE automations SET queue_episode='' WHERE id=?", (r["automation_id"],))
        got = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        return {"verdict": CLAIM_RUN, "run": _run(got)}


def _counted(con, r: sqlite3.Row) -> bool:
    """Whether this run's delivery already counted toward a day's cap: by itself, or by an earlier
    try. A run the recovery does not own is always counted at its admission."""
    if r["counts"] or r["recovery"] != RECOVERY_OPEN:
        return True
    root = r["root"] or r["id"]
    return (
        con.execute(
            "SELECT 1 FROM automation_runs WHERE counts=1 AND (id=? OR root=?) LIMIT 1",
            (root, root),
        ).fetchone()
        is not None
    )


def expire_queued(*, now: float | None = None, max_wait_s: float | None = None) -> list[dict]:
    """Every queued run older than `QUEUE_MAX_WAIT_S` → ``failed: no free slot for 6 h`` (#2422
    rule 7; a ``store`` wait has its own words, #2479). A separate indexed update, never bounded by
    the drain, so a long blocked line can't stop it. It counts NOTHING toward
    `pause_after_failures` (a full limit or a locked store is not the automation's fault), and opens
    at most ONE "no free slot" episode per automation until one of its runs starts again. Returns
    ``[{"automation_id", "name", "runs", "episode"}]`` — ``episode`` is the bell key to announce, or
    ``""`` when that automation's episode is already open."""
    ts = time.time() if now is None else now
    cutoff = ts - (QUEUE_MAX_WAIT_S if max_wait_s is None else max_wait_s)
    with _tx() as con:
        rows = con.execute(
            "SELECT id, automation_id, queue_capacity FROM automation_runs "
            "WHERE state='queued' AND created_at < ? "
            # A webhook event is owed until it started (#2481): it waits, and that is told instead.
            "AND recovery='none' ORDER BY created_at, id",
            (cutoff,),
        ).fetchall()
        if not rows:
            return []
        by_aid: dict[str, list[str]] = {}
        for r in rows:
            reason = (
                QUEUE_STORE_EXPIRED_REASON
                if r["queue_capacity"] == QUEUE_STORE
                else QUEUE_EXPIRED_REASON
            )
            con.execute(
                "UPDATE automation_runs SET state='done', outcome='failed', reason=?, "
                "reason_msg=?, finished_at=? WHERE id=? AND state='queued'",
                (reason, _m(reason, reason), ts, r["id"]),
            )
            _step(con, r["id"], "failed", reason)
            _ledger_settle(con, r["id"], "failed", ts)
            by_aid.setdefault(r["automation_id"], []).append(r["id"])
        out = []
        for aid, ids in by_aid.items():
            a = con.execute(
                "SELECT name, queue_episode FROM automations WHERE id=?", (aid,)
            ).fetchone()
            episode = ""
            if a is not None and not a["queue_episode"]:
                episode = f"automation:{aid}:noslot:{ids[0]}"
                con.execute("UPDATE automations SET queue_episode=? WHERE id=?", (episode, aid))
            out.append(
                {
                    "automation_id": aid,
                    "name": a["name"] if a is not None else "automation",
                    "runs": ids,
                    "episode": episode,
                }
            )
        return out


def launched_session_keys() -> set[str]:
    """Every session key an automation LAUNCHED (#2422): ``automation_origins`` rows of kind
    ``session``. Written only by a launch (`link(..., origin=True)`, before anything is spawned)
    and never deleted — not by pruning, not by deleting the automation — so the session-limit
    census can tell an automation's running session from any other after its launch slot is gone
    and across restarts. A session an automation only messaged has no such row.

    **A read that never writes.** The session-limit census asks this from every process that
    launches (a peer instance, a helper process), so it opens the file READ-ONLY and never through
    `_connect`: it never creates, migrates or backs up the store, whatever schema it is at (#2422:
    a process holding a store path it did not mean to have must not upgrade a live store). A file
    that is missing or unreadable, or lacks the table, answers empty (every session then counts as
    ``other``, the conservative side)."""
    p = db_path()
    if not p.exists():
        return set()
    try:
        con = sqlite3.connect(f"{p.resolve().as_uri()}?mode=ro", uri=True, timeout=1.0)
    except sqlite3.Error:
        return set()
    try:
        rows = con.execute("SELECT key FROM automation_origins WHERE kind='session'").fetchall()
    except sqlite3.Error:
        return set()
    finally:
        con.close()
    return {r[0] for r in rows}


def _read_only(timeout: float) -> sqlite3.Connection | None:
    """A read-only connection that never creates, migrates or backs up. ``timeout`` seconds is
    the whole budget of what is read through it: the wait for a locked store AND the query's own
    work (a progress handler interrupts a query that is still running when it is spent). ``None``
    when the store can't be opened."""
    until = time.monotonic() + max(0.0, timeout)
    try:
        con = sqlite3.connect(
            f"{db_path().resolve().as_uri()}?mode=ro", uri=True, timeout=max(0.0, timeout)
        )
    except sqlite3.Error:
        return None
    con.set_progress_handler(lambda: time.monotonic() > until, 2000)
    return con


def origins_for(keys, *, timeout: float = 1.0) -> dict[str, dict] | None:
    """``session key -> {"automation_id", "run_id"}`` for those of ``keys`` an automation launched
    (#2627): what a notification's source is decided from. ``None`` when the store exists but can't
    be read within ``timeout``. The same read-only, one-probe-per-key query as
    :func:`launched_among`, so the cost follows the keys asked and never the table's history."""
    wanted = list(dict.fromkeys(k for k in keys if isinstance(k, str) and k))
    if not wanted or not db_path().exists():
        return {}
    con = _read_only(timeout)
    if con is None:
        return None
    try:
        rows = con.execute(
            "SELECT o.key, o.automation_id, o.run_id FROM json_each(?) AS j "
            "CROSS JOIN automation_origins AS o ON o.key = j.value WHERE o.kind = 'session'",
            (json.dumps(wanted),),
        ).fetchall()
        return {r[0]: {"automation_id": r[1], "run_id": r[2]} for r in rows}
    except sqlite3.Error:
        return None
    finally:
        con.close()


def names_for(ids, *, timeout: float = 1.0) -> dict[str, str] | None:
    """``automation id -> name`` for those of ``ids`` that exist (#2627): one primary-key probe
    per id asked, read-only. ``None`` when the store can't be read within ``timeout``."""
    wanted = list(dict.fromkeys(i for i in ids if isinstance(i, str) and i))
    if not wanted or not db_path().exists():
        return {}
    con = _read_only(timeout)
    if con is None:
        return None
    try:
        rows = con.execute(
            "SELECT a.id, a.name FROM json_each(?) AS j CROSS JOIN automations AS a "
            "ON a.id = j.value",
            (json.dumps(wanted),),
        ).fetchall()
        return {r[0]: r[1] or "" for r in rows}
    except sqlite3.Error:
        return None
    finally:
        con.close()


def route_sources(automation_ids, workflow_ids, *, timeout: float = 1.0):
    """Which of the sources a notify route is limited to exist NOW, and their names (#2801):
    ``{("automation", <id>): name, ("workflow", <workflow id>): name}`` for those that do.

    An automation exists while its row does. A workflow exists while an automation says it was
    made by that install (``made_from.install``, written when the install creates or hands over
    its automation): the automation is the truth about a workflow, the install record only a log.
    Its name is that automation's name. ``None`` when the store can't be read within ``timeout``:
    unknown, never "gone". ONE read-only query: a primary-key probe per automation id asked, and
    one pass over the rows that carry an origin for the workflow ids."""
    aids = list(dict.fromkeys(i for i in automation_ids if isinstance(i, str) and i))
    wids = list(dict.fromkeys(i for i in workflow_ids if isinstance(i, str) and i))
    if not (aids or wids) or not db_path().exists():
        return {}
    con = _read_only(timeout)
    if con is None:
        return None
    try:
        rows = con.execute(
            "SELECT 'automation', a.id, a.name FROM json_each(?) AS j CROSS JOIN automations AS a "
            "ON a.id = j.value "
            "UNION ALL "
            "SELECT 'workflow', json_extract(a.made_from, '$.install'), a.name FROM automations "
            "AS a WHERE a.made_from IS NOT NULL "
            "AND json_extract(a.made_from, '$.kind') = 'workflow_gallery' "
            "AND json_extract(a.made_from, '$.install') IN (SELECT value FROM json_each(?))",
            (json.dumps(aids), json.dumps(wids)),
        ).fetchall()
        return {(r[0], r[1]): r[2] or "" for r in rows}
    except sqlite3.Error:
        return None
    finally:
        con.close()


def _origins_ro(sql: str, arg: str) -> dict[str, str] | None:
    """``session key -> automation id`` from ``automation_origins``, through :func:`_read_only`
    (never `_connect`, for the reasons :func:`launched_session_keys` gives). ``{}`` when the store
    file does not exist, ``None`` when it cannot be read."""
    if not db_path().exists():
        return {}
    con = _read_only(1.0)
    if con is None:
        return None
    try:
        return {r[0]: r[1] for r in con.execute(sql, (arg,)).fetchall()}
    except sqlite3.Error:
        return None
    finally:
        con.close()


def mission_bypass(mission_id: str) -> bool | None:
    """Whether the agents of a mission an automation started skip permission prompts (#3022):
    ``None`` when no automation started it (its origin row is written by `link` before the mission
    can launch anything). Else ``True`` only when the operator approved that choice BOTH for the run
    that started it and for the automation as it stands now: once the choice is taken back or the
    automation deleted, its agents ask. Turning the automation off changes what it starts, not
    this. A store that can't be read is ``False``. Read-only, so it may run in the launch fence."""
    if not db_path().exists():
        return None
    con = _read_only(1.0)
    if con is None:
        return False
    try:
        con.row_factory = sqlite3.Row
        row = con.execute(
            "SELECT r.scope AS run_scope, a.config, a.pins, a.consented_scope "
            "FROM automation_origins o "
            "LEFT JOIN automation_runs r ON r.id = o.run_id "
            "LEFT JOIN automations a ON a.id = o.automation_id "
            "WHERE o.key = ? AND o.kind = 'mission'",
            (f"mission:{mission_id}",),
        ).fetchone()
        if row is None:
            return None
        admitted = (_loads(row["run_scope"], None) or {}).get("consented_scope")
        return _skips(admitted) and _skips(_approved_scope(row))
    except Exception:  # noqa: BLE001 — an unreadable consent is not a grant
        return False
    finally:
        con.close()


def _skips(scope: object) -> bool:
    return isinstance(scope, dict) and scope.get("bypass") is True


def _approved_scope(row: sqlite3.Row) -> dict | None:
    """The automation's consented scope while it still equals what its config does, else None."""
    config, scope = _loads(row["config"], None), _loads(row["consented_scope"], None)
    if config is None or scope is None:
        return None
    return scope if scope == model.scope_of(config, _loads(row["pins"], None) or {}) else None


@contextlib.contextmanager
def _withdrawing(aid: str):
    """`_tx` for a write that may take back an automation's approval. When its mission agents may
    skip permission prompts (#3022), the write commits inside the launch fence, as a change of the
    operator's own setting does (`prefs.set_agent_defaults`): a mission's launch reads that approval
    there, so the change lands before the launch's last check or withdraws what it was admitted
    under. The fence is taken first, as by a launch that records its step inside it."""
    from . import session_input

    def grants(con: sqlite3.Connection) -> bool:
        r = con.execute("SELECT consented_scope FROM automations WHERE id=?", (aid,)).fetchone()
        scope = _loads(r["consented_scope"], None) if r is not None else None
        return _skips(scope) and scope.get("action") != "start_session"

    fenced = False
    while True:
        try:
            with (
                session_input.policy_transaction("mission") if fenced else contextlib.nullcontext(),
                _tx() as con,
            ):
                if fenced or not grants(con):
                    yield con
                    return
        except session_input.AuthorityFenceBusy as e:
            raise StoreError(error_text.of(e), 503) from e
        fenced = True


def launchers_of(keys) -> dict[str, str] | None:
    """``session key -> the automation that LAUNCHED it`` for those of ``keys`` an automation
    launched (#2626: a page of reports names where each came from). ONE query, one bound parameter;
    the cost follows the keys asked (see :func:`launched_among` for the join order). ``None`` =
    could not tell."""
    wanted = list(dict.fromkeys(k for k in keys if isinstance(k, str) and k))
    if not wanted:
        return {}
    return _origins_ro(
        "SELECT o.key, o.automation_id FROM json_each(?) AS j CROSS JOIN automation_origins AS o "
        "ON o.key = j.value WHERE o.kind = 'session'",
        json.dumps(wanted),
    )


def launched_by(aids) -> dict[str, str] | None:
    """``session key -> automation id`` for every session one of ``aids`` launched (#2626: the
    Artifacts list's source filter). ONE query; it reads the origins once, whatever the number of
    automations. ``None`` = could not tell."""
    wanted = list(dict.fromkeys(a for a in aids if isinstance(a, str) and a))
    if not wanted:
        return {}
    return _origins_ro(
        "SELECT key, automation_id FROM automation_origins WHERE kind = 'session' "
        "AND automation_id IN (SELECT value FROM json_each(?))",
        json.dumps(wanted),
    )


def launched_among(keys) -> set[str] | None:
    """Which of ``keys`` an automation LAUNCHED (#2437): the ``automation_origins`` rows of kind
    ``session`` among them. The session list asks this once per request with the keys it has in
    scope, so the cost follows the scoped rows and never the table's history, which is never
    pruned.

    Unlike :func:`launched_session_keys`, it tells "none" from "unknown": ``set()`` when the store
    file does not exist (no automation ever ran), ``None`` when it exists but cannot be opened or
    read, or has no ``automation_origins`` table. A caller must not read ``None`` as "none of
    these" — the list then says it could not tell.

    **A read that never writes**, for the same reason as :func:`launched_session_keys`: read-only
    URI, a bounded wait, never ``_connect`` (no create, migrate or backup)."""
    wanted = list(dict.fromkeys(k for k in keys if isinstance(k, str) and k))
    p = db_path()
    if not p.exists():
        return set()
    try:
        con = sqlite3.connect(f"{p.resolve().as_uri()}?mode=ro", uri=True, timeout=1.0)
    except sqlite3.Error:
        return None
    try:
        has = con.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_origins'"
        ).fetchone()
        if has is None:
            return None
        # ONE bound parameter (a JSON array), never SQL built from the keys. `CROSS JOIN` pins the
        # loop order (SQLite never reorders it): the wanted keys outside, one primary-key probe
        # each inside, so the cost follows the keys asked and never the table's history. A plain
        # `key IN (SELECT value FROM json_each(?))` let the planner scan the whole table instead
        # (measured: 359 ms against 3 ms at 100,000 rows).
        rows = con.execute(
            "SELECT o.key FROM json_each(?) AS j CROSS JOIN automation_origins AS o "
            "ON o.key = j.value WHERE o.kind = 'session'",
            (json.dumps(wanted),),
        ).fetchall()
        out = {r[0] for r in rows}
        return out
    except sqlite3.Error:
        return None
    finally:
        con.close()


# ---- retention ----------------------------------------------------------------------------------


def prune_runs(
    *, now: float | None = None, keep: int | None = None, max_age_s: float | None = None
) -> int:
    """Drop run HISTORY past its bounds. Claims and watermarks are never touched here, and
    neither is a run still waiting in the automation queue (#2422): it has not happened yet."""
    ts = time.time() if now is None else now
    # A floor, not a default. The daily cap's own evidence is what `RUNS_PROTECTED_S` keeps, however
    # many runs a day the operator allows (#2994).
    keep = max(RUNS_KEEP_PER_AUTOMATION if keep is None else keep, RUNS_KEEP_FLOOR)
    max_age = RUNS_MAX_AGE_S if max_age_s is None else max_age_s
    with _tx() as con:
        doomed = [
            r["id"]
            for r in con.execute(
                "SELECT id FROM ("
                "  SELECT id, created_at, state, outcome, recovery, ROW_NUMBER() OVER ("
                "    PARTITION BY automation_id ORDER BY created_at DESC) AS rn"
                "  FROM automation_runs)"
                " WHERE state NOT IN ('dispatching','queued') AND recovery NOT IN "
                "('open','tell','blocked')"
                " AND outcome NOT IN ('started','review')"
                " AND (rn>? OR created_at<?) AND created_at<?",
                (keep, ts - max_age, ts - RUNS_PROTECTED_S),
            )
        ]
        for rid in doomed:
            con.execute("DELETE FROM automation_run_steps WHERE run_id=?", (rid,))
            con.execute("DELETE FROM automation_runs WHERE id=?", (rid,))
        return len(doomed)


# ---- the automation's webhook (#2221) ----------------------------------------------------------
#
# An automation listens on the webhook its trigger picked from the list; the secrets and counters
# are the webhook's own (`webhooks.py`). Never a secret here.


def webhook_of(aid: str) -> str | None:
    """The webhook automation ``aid`` listens on (the one its trigger picked), or None when it is
    not a webhook automation (or its config can't be read)."""
    with _read() as con:
        row = _get(con, aid)
    trig = (row["config"] or {}).get("trigger") or {}
    return trig.get("webhook_id") if trig.get("kind") == "webhook" else None


def hook_state(aid: str, *, now: float | None = None) -> dict:
    """The automation's webhook as its panel shows it. Never a secret."""
    from . import webhooks

    wid = webhook_of(aid)
    if not wid:
        return {"secret_set": False, "unsigned_24h": 0, "last_delivery_at": None}
    try:
        pub = webhooks.get(wid, now=now)
    except NotFound:
        return {"secret_set": False, "unsigned_24h": 0, "last_delivery_at": None}
    pub.pop("last_shape", None)
    return {**pub, "webhook_id": wid}


def note_delivery(aid: str, event: str, note: str, *, now: float | None = None) -> None:
    """A signed delivery reached automation ``aid``: noted on its webhook."""
    from . import webhooks

    wid = webhook_of(aid)
    if wid:
        webhooks.note_delivery(wid, event, note, now=now)


def record_delivery(
    aid: str,
    *,
    slot: str,
    outcome: str,
    reason: str,
    inputs: dict,
    source: str | None = None,
    expect_revision: int | None = None,
    now: float | None = None,
    delivery: str = "",
) -> dict | None:
    """A signed delivery that becomes a FINISHED run without an effect (``rejected`` → refused,
    ``ignored``) — ONE transaction (Hermes on #2225).

    Inside it: the automation must still listen on ``source`` (the webhook the delivery came
    through), be eligible like any run (`_eligibility`), and ``slot`` must be unclaimed. Only then
    are the claim, the run and its failure accounting (`_settle`) written — together, so a switch
    to another webhook can never charge a failure to the newly approved configuration. Returns the
    run, or None when nothing was recorded."""
    ts = time.time() if now is None else now
    with _tx() as con:
        row = _get(con, aid)
        if expect_revision is not None and row["revision"] != expect_revision:
            # Decided against a configuration that has since changed (#2221 P2): nothing is
            # claimed or counted; the caller decides again against the current one.
            return {"stale_config": True}
        if source is not None and source_of(aid, row["config"]) != source:
            return None  # the automation no longer listens on that webhook: not its delivery
        if con.execute(
            "SELECT 1 FROM automation_claims WHERE automation_id=? AND slot=?", (aid, slot)
        ).fetchone():
            return None
        launches = ((row["config"] or {}).get("action") or {}).get("kind") == "start_session"
        verdict, _why = _eligibility(con, row, manual=False, now=ts, hold=launches)
        # A paused automation still has to say it could not read an event (#2481), and nothing
        # else: no failure is counted against it.
        if verdict not in ("run", "hold"):
            return None
        run_id = uuid.uuid4().hex
        scope = {
            "config": row["config"],
            "pins": row["pins"],
            "consented_scope": row["consented_scope"],
            "consented_at": row["consented_at"],
            "revision": row["revision"],
        }
        con.execute(
            "INSERT INTO automation_claims (automation_id, slot, fire_at, claimed_at, run_id) "
            "VALUES (?,?,?,?,?)",
            (aid, slot, None, ts, run_id),
        )
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, slot, fire_at, catch_up, "
            "covered, state, outcome, reason, reason_msg, scope, inputs, counts, owner, "
            "created_at, finished_at, recovery, delivery) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                run_id,
                aid,
                "webhook",
                slot,
                None,
                0,
                1,
                "done",
                outcome,
                reason[:1000],
                _m(reason, reason[:1000]),
                json.dumps(scope),
                json.dumps(inputs),
                0,
                "",
                ts,
                ts,
                # It can never be read: never tried again, and told which event it was (#2481).
                RECOVERY_TELL if launches and outcome == "refused" else RECOVERY_NONE,
                delivery if launches and outcome == "refused" else "",
            ),
        )
        _step(con, run_id, outcome, reason)
        if outcome in FAILURE_OUTCOMES and verdict == "run":
            _settle(con, aid, run_id, outcome)
        got = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        return _run(got)


#: Ignored deliveries kept in an automation's history (the newest).
IGNORED_KEEP = 50


def record_ignored(
    aid: str, *, slot: str, reason: str, inputs: dict, source: str, now: float | None = None
) -> None:
    """A delivery that is the kind of event this automation acts on, and that ONE of its other
    conditions refused (#2481): in its history with that condition, so a push that starts nothing
    is never silent. Claims nothing, counts nothing, and the newest `IGNORED_KEEP` are kept."""
    ts = time.time() if now is None else now
    with _tx() as con:
        row = _get(con, aid)
        if source_of(aid, row["config"]) != source or not row["enabled"]:
            return
        if con.execute(
            "SELECT 1 FROM automation_runs WHERE automation_id=? AND slot=? "
            "AND outcome='ignored' LIMIT 1",
            (aid, slot),
        ).fetchone():
            return
        run_id = uuid.uuid4().hex
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, slot, fire_at, catch_up, "
            "covered, state, outcome, reason, reason_msg, scope, inputs, counts, owner, "
            "created_at, finished_at) "
            "VALUES (?,?,'webhook',?,NULL,0,1,'done','ignored',?,?,?,?,0,'',?,?)",
            (
                run_id,
                aid,
                slot,
                reason[:1000],
                _m(reason, reason[:1000]),
                _scope_json(row),
                json.dumps(inputs),
                ts,
                ts,
            ),
        )
        _step(con, run_id, "ignored", reason)
        for old in con.execute(
            "SELECT id FROM automation_runs WHERE automation_id=? AND outcome='ignored' "
            "ORDER BY created_at DESC, id LIMIT -1 OFFSET ?",
            (aid, IGNORED_KEEP),
        ).fetchall():
            con.execute("DELETE FROM automation_run_steps WHERE run_id=?", (old["id"],))
            con.execute("DELETE FROM automation_runs WHERE id=?", (old["id"],))


#: The actions a generic webhook delivery starts through `begin_delivery` (#2221 P2), and the
#: message to HQ (#2221).
DELIVERY_ACTIONS = ("start_session", "send_to_session", "tell_hq", "plugin")


def _note_item(con, aid: str, item: dict, slot: str, received: float, *, known: bool) -> None:
    """The newest event of one item (#2481). An event older than the newest one (by its own time
    where both say one, else by when it arrived) never displaces it; neither does a redelivery of a
    slot already claimed whose time does not say it is newer. A closed item stays closed until an
    open event newer than the closing one."""
    subject, at = str(item["subject"]), float(item.get("at") or 0)
    closed = bool(item.get("closed"))
    old = con.execute(
        "SELECT * FROM automation_items WHERE automation_id=? AND subject=?", (aid, subject)
    ).fetchone()
    if old is not None:
        if at and old["at"]:
            if at < old["at"] or (at == old["at"] and known and old["slot"] != slot):
                return
            if at == old["at"] and received < old["received_at"]:
                return
        elif received < old["received_at"] or (known and old["slot"] != slot):
            return
    con.execute(
        "INSERT INTO automation_items (automation_id, subject, slot, at, received_at, closed) "
        "VALUES (?,?,?,?,?,?) ON CONFLICT(automation_id, subject) DO UPDATE SET "
        "slot=CASE WHEN excluded.slot='' THEN automation_items.slot ELSE excluded.slot END, "
        "at=excluded.at, received_at=excluded.received_at, closed=excluded.closed",
        (aid, subject, slot, at, received, int(closed)),
    )


def _closed_since(con, aid: str, item: dict) -> bool:
    """Whether the item was closed by an event newer than this one (an older event that arrived
    late never starts anything for it)."""
    if item.get("closed"):
        return False  # an automation may act on the closing itself
    r = con.execute(
        "SELECT closed FROM automation_items WHERE automation_id=? AND subject=?",
        (aid, str(item["subject"])),
    ).fetchone()
    return r is not None and bool(r["closed"])


def note_item(aid: str, item: dict, *, source: str, received_at: float) -> None:
    """An event the automation does not act on still says its item closed or reopened (#2481). Only
    an item a run of this automation is about is recorded."""
    with _tx() as con:
        row = _get(con, aid)
        if source_of(aid, row["config"]) != source:
            return
        if con.execute(
            "SELECT 1 FROM automation_items WHERE automation_id=? AND subject=?",
            (aid, item["subject"]),
        ).fetchone():
            _note_item(con, aid, item, "", received_at, known=False)


def _drop_superseded(con, aid: str, ts: float) -> None:
    """Keeping a delivery settles the kept ones it replaces."""
    for r in con.execute(
        "SELECT * FROM automation_runs WHERE automation_id=? AND state='queued' "
        "AND queue_capacity IN ('paused','retry') AND recovery='open'",
        (aid,),
    ).fetchall():
        why = _superseded(con, r)
        if why:
            _settle_queued(con, r["id"], why, ts)


# ---- recovery (#2481) ---------------------------------------------------------------------------


def recovery_candidates(limit: int = 50, *, after: tuple[float, str] | None = None) -> list[dict]:
    """Finished webhook runs whose effect is not settled yet, oldest first: the recovery pass's
    whole input, read through its partial index."""
    a_at, a_id = after if after is not None else (-1.0, "")
    with _read() as con:
        return [
            _run(r)
            for r in con.execute(
                f"SELECT * FROM automation_runs WHERE {_LIVE_SQL} "  # noqa: S608
                "AND state='done' AND "
                "(created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at, id LIMIT ?",
                (a_at, a_at, a_id, limit),
            )
        ]


def settle_recovery(run_id: str, why: str = "", *, state: str = RECOVERY_SETTLED) -> bool:
    """Nothing more is owed for this run (or, ``blocked``, nothing until what decides it changes).
    Idempotent."""
    with _tx() as con:
        cur = con.execute(
            f"UPDATE automation_runs SET recovery=? WHERE id=? AND {_LIVE_SQL} "  # noqa: S608
            "AND state='done' AND recovery!=?",
            (state, run_id, state),
        )
        if cur.rowcount == 1 and why:
            _step(con, run_id, "recovery", why)
        return cur.rowcount == 1


def retry_run(run_id: str, *, now: float | None = None, rerun: bool = False) -> dict:
    """The next run of a delivery PROVED to have had no effect (the caller holds that proof), or,
    with ``rerun``, of one whose session ended with no verdict (the caller holds THAT proof; at most
    `model.RERUNS_MAX`) — ONE transaction, so a crash leaves either the old state or exactly one
    new run.

    Inside it: the run is still unsettled and still the newest of its claim; the automation is on;
    and no newer event replaced it. Then the next one is ``queued`` (kept, while the automation is
    paused), the claim moves to it and the old run is settled. What decided the delivery changed →
    it is decided again. Returns ``{"verdict", "run"}``: ``retried`` | ``gone`` | ``settled`` (not
    owed, or decided again), and for a ``rerun`` ``exhausted`` | ``cap`` (nothing written)."""
    ts = time.time() if now is None else now
    with _tx() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if r is None or r["recovery"] != RECOVERY_OPEN or r["state"] != "done":
            return {"verdict": "gone", "run": None}
        aid = r["automation_id"]
        claim = con.execute(
            "SELECT run_id FROM automation_claims WHERE automation_id=? AND slot=?",
            (aid, r["slot"]),
        ).fetchone()

        def settle(why: str) -> dict:
            con.execute("UPDATE automation_runs SET recovery='settled' WHERE id=?", (run_id,))
            _step(con, run_id, "recovery", why)
            return {"verdict": "settled", "run": None}

        if claim is None:
            return settle(_again("not tried again: its claim is gone", "claimGone"))
        if claim["run_id"] != run_id:
            return settle(_again("not tried again: another run took this event", "taken"))
        a = con.execute("SELECT * FROM automations WHERE id=?", (aid,)).fetchone()
        row = _row(a) if a is not None else None
        verdict = _recover_verdict(row, r, ts)
        if verdict == "off":
            return settle(
                _again("not tried again: the automation was turned off, deleted or expired", "off")
            )
        why = _superseded(con, r)
        if why:
            part = runs_text.clause(why)
            return settle(
                runs_text.said_with(
                    f"not tried again: {why.removeprefix('skipped: ')}",
                    "runs.skip.notAgain",
                    "why",
                    part,
                )
            )
        if _answered(con, r):
            return settle(_again("not tried again: its verdict arrived", "answered"))
        if verdict == "changed" and not rerun:
            _redecide(con, r, ts)
            return {"verdict": "settled", "run": None}
        if rerun:
            if verdict == "changed" or not _done_key(row, r):
                return settle(
                    _s("not run again: what finishes it changed", "runs.retry.ruleChanged")
                )
            if int(r["reruns"]) >= model.RERUNS_MAX:
                return {"verdict": "exhausted", "run": _run(r)}
            # It starts a session again, so it counts again: the cap, decided here.
            start, end = model.day_bounds(ts, model.trigger_tz(row["config"]))
            (fired,) = con.execute(
                "SELECT COUNT(*) FROM automation_runs WHERE automation_id=? AND counts=1 "
                "AND created_at>=? AND created_at<?",
                (aid, start, end),
            ).fetchone()
            if fired >= row["config"]["policy"]["max_runs_per_day"]:
                return {"verdict": "cap", "run": None}
        root = r["root"] or run_id
        # Skipped or stopped before any launch is not a try: nothing was attempted.
        attempt = int(r["attempt"]) + (0 if r["outcome"] in ("skipped", "stopped") else 1)
        (runs,) = con.execute(
            "SELECT COUNT(*) FROM automation_runs WHERE id=? OR root=?", (root, root)
        ).fetchone()
        new_id = uuid.uuid4().hex
        delay = RECOVERY_DELAYS_S[0 if rerun else min(runs, len(RECOVERY_DELAYS_S)) - 1]
        park = verdict == "park"
        detail = (
            PARKED_DETAIL
            if park
            else _s(f"trying again (try {attempt})", "runs.retry.trying", n=attempt)
        )
        if rerun and not park:
            detail = _s("its session ended without a verdict; running it again", "runs.retry.rerun")
        inputs = _loads(r["inputs"], {})
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, slot, fire_at, catch_up, "
            "covered, state, outcome, reason, reason_msg, scope, inputs, counts, owner, "
            "created_at, finished_at, queue_capacity, attempt, root, not_before, subject, "
            "recovery, delivery, done_key, reruns) "
            "VALUES (?,?,?,?,NULL,0,1,'queued','',?,?,?,?,?,'',?,NULL,?,?,?,?,?,'open',?,?,?)",
            (
                new_id,
                aid,
                r["trigger"],
                r["slot"],
                detail,
                _m(detail, detail),
                r["scope"] if park else _scope_json(row),
                json.dumps({k: inputs[k] for k in ADMISSION_INPUTS if k in inputs}),
                int(rerun),
                ts,
                "paused" if park else "retry",
                attempt,
                root,
                ts + delay,
                r["subject"],
                r["delivery"],
                r["done_key"] if park else _done_key(row, r),
                int(r["reruns"]) + int(rerun),
            ),
        )
        con.execute(
            "INSERT INTO automation_claims (automation_id, slot, fire_at, claimed_at, run_id) "
            "VALUES (?,?,NULL,?,?) ON CONFLICT(automation_id, slot) "
            "DO UPDATE SET run_id=excluded.run_id",
            (aid, r["slot"], ts, new_id),
        )
        con.execute("UPDATE automation_runs SET recovery='settled' WHERE id=?", (run_id,))
        _step(
            con, run_id, "recovery", _s(f"tried again as run {new_id}", "runs.retry.as", run=new_id)
        )
        _step(
            con,
            new_id,
            "queued",
            runs_text.said_with(
                f"{detail}; the earlier run: {run_id}",
                "runs.retry.earlier",
                "detail",
                detail,
                run=run_id,
            ),
        )
        got = con.execute("SELECT * FROM automation_runs WHERE id=?", (new_id,)).fetchone()
        return {"verdict": "retried", "run": _run(got)}


def note_receipt(
    aid: str,
    key: str,
    *,
    body: str,
    source: str,
    received_at: float,
    subject: str = "",
    marks: list[str] | None = None,
) -> list[str]:
    """A delivery from the configured reviewer said a run's work is done (#2481). ``body`` is its
    fingerprint, so a redelivered verdict is one. ONE transaction, durable before the delivery
    counts as decided, idempotent; it writes the verdict event of the run it finishes.

    ``marks``: the run ids its text names. Named: it counts for exactly the one of them that is an
    unsettled run of this automation about this item, and for nothing here when none is (another
    install's: two may share a reviewer account). Unnamed: it counts for the revision (``key``).
    Returns the runs whose verdict this was."""
    with _tx() as con:
        row = _get(con, aid)
        if source_of(aid, row["config"]) != source:
            return []
        live = con.execute(
            f"SELECT * FROM automation_runs WHERE automation_id=? AND done_key!='' "  # noqa: S608
            f"AND {_LIVE_SQL} AND (?='' OR subject=?)",
            (aid, subject, subject),
        ).fetchall()
        if marks:
            # Any run of an unsettled chain may be the one that published: the newest, the first, or
            # one between whose session spoke late.
            chains = {r["root"] or r["id"]: r for r in live}
            hit = []
            for m in marks:
                named = con.execute(
                    "SELECT id, root FROM automation_runs WHERE id=? AND automation_id=?", (m, aid)
                ).fetchone()
                if named is not None and (named["root"] or named["id"]) in chains:
                    hit.append((m, chains[named["root"] or named["id"]]))
            if len(hit) != 1:
                return []
            key, rows = f"run:{hit[0][0]}", [hit[0][1]]
        else:
            rows = [r for r in live if r["done_key"] == key]
        con.execute(
            "INSERT OR IGNORE INTO automation_receipts (automation_id, key, body, webhook_id, at) "
            "VALUES (?,?,?,?,?)",
            (aid, key, body, source, received_at),
        )
        return _mark_verdicts(con, aid, rows, received_at)


def verdict_facts(run_id: str, *, now: float) -> dict:
    """What the store knows about a started run's verdict, in one read: ``answered`` (`_answered`),
    ``superseded`` (why, or ``""``), ``proven`` (this webhook has delivered a verdict to this
    automation before), ``gap`` (why a delivery since the run began may have been missed, or
    ``""``)."""
    with _read() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if r is None:
            raise NotFound("run")
        wid = source_of(r["automation_id"], ((_loads(r["scope"], {}) or {}).get("config")) or None)
        gap = con.execute(
            "SELECT why FROM webhook_gaps WHERE to_at>=? AND from_at<=? LIMIT 1",
            (float(r["created_at"]), now),
        ).fetchone()
        return {
            "answered": _answered(con, r),
            "superseded": _superseded(con, r),
            "proven": con.execute(
                "SELECT 1 FROM automation_receipts WHERE automation_id=? AND webhook_id=? LIMIT 1",
                (r["automation_id"], wid or ""),
            ).fetchone()
            is not None,
            "gap": (gap["why"] or "a delivery may have been missed") if gap else "",
            "webhook_id": wid or "",
        }


#: Gaps are kept as long as a run may still be looked at.
GAP_KEEP_S = 8 * 86400.0
#: A beat later than this is a gap: the loop stood still, and so may the receiver have.
BEAT_LATE_S = 180.0


def beat(*, now: float, restarted: bool, missed: list[tuple[float, float, str]]) -> None:
    """The receiver is up (the owner's tick): what it can't have received since the last beat is
    recorded as a gap — the whole time since then after a restart or a long pause, and every
    ``missed`` window (a refused delivery, a relay that reconnected)."""
    with _tx() as con:
        r = con.execute("SELECT at FROM webhook_beat WHERE one=1").fetchone()
        last = float(r["at"]) if r is not None else None
        rows = list(missed)
        if last is not None and (restarted or now - last > BEAT_LATE_S):
            rows.append(
                (last, now, brand.named("{product} was not receiving deliveries for a while"))
            )
        for a, b, why in rows:
            # One row per stretch, however often it is said (a relay that is down: each poll).
            (lo, hi) = con.execute(
                "SELECT MIN(from_at), MAX(to_at) FROM webhook_gaps "
                "WHERE why=? AND to_at>=? AND from_at<=?",
                (why, a, b),
            ).fetchone()
            con.execute(
                "DELETE FROM webhook_gaps WHERE why=? AND to_at>=? AND from_at<=?", (why, a, b)
            )
            con.execute(
                "INSERT INTO webhook_gaps (from_at, to_at, why) VALUES (?,?,?)",
                (a if lo is None else min(a, lo), b if hi is None else max(b, hi), why),
            )
        con.execute("DELETE FROM webhook_gaps WHERE to_at<?", (now - GAP_KEEP_S,))
        con.execute(
            "INSERT INTO webhook_beat (one, at) VALUES (1, ?) "
            "ON CONFLICT(one) DO UPDATE SET at=excluded.at",
            (now,),
        )


def unblock(run_id: str, *, now: float | None = None) -> str:
    """A ``blocked`` event (its values can't be read): decided again once what decides it changed;
    settled once the automation is off or a newer event replaced it; else left. ONE transaction."""
    ts = time.time() if now is None else now
    with _tx() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        if r is None or r["recovery"] != RECOVERY_BLOCKED:
            return "gone"
        a = con.execute("SELECT * FROM automations WHERE id=?", (r["automation_id"],)).fetchone()
        verdict = _recover_verdict(_row(a) if a is not None else None, r, ts)
        if verdict == "changed":
            _redecide(con, r, ts)
            return "redecided"
        if verdict == "off" or _superseded(con, r):
            con.execute("UPDATE automation_runs SET recovery='settled' WHERE id=?", (run_id,))
            return "settled"
        return "blocked"


def superseded(run_id: str) -> str:
    with _read() as con:
        r = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        return "" if r is None else _superseded(con, r)


def live_deliveries() -> set[str]:
    """The inbox entries something still needs: a run that is not settled, or a decision owed."""
    with _read() as con:
        return {
            r[0]
            for r in con.execute(
                f"SELECT delivery FROM automation_runs WHERE {_LIVE_SQL} "  # noqa: S608
                "AND delivery!='' UNION SELECT delivery FROM webhook_redecide"
            )
        }


def to_redecide(limit: int = 5000) -> list[tuple[str, str]]:
    with _read() as con:
        return [
            (r["delivery"], r["automation_id"])
            for r in con.execute(
                "SELECT delivery, automation_id FROM webhook_redecide "
                "ORDER BY delivery, automation_id LIMIT ?",
                (limit,),
            )
        ]


def redecided(delivery: str, aid: str) -> None:
    with _tx() as con:
        con.execute(
            "DELETE FROM webhook_redecide WHERE delivery=? AND automation_id=?", (delivery, aid)
        )


def waiting_long(*, now: float, limit: int = 50) -> list[dict]:
    """Webhook events that have waited `RECOVERY_TELL_S` for a slot or a retry (a kept one waits for
    the operator, who is told separately)."""
    with _read() as con:
        return [
            _run(r)
            for r in con.execute(
                "SELECT * FROM automation_runs WHERE state='queued' AND recovery='open' "
                "AND queue_capacity!='paused' AND reason!=? AND created_at < ? "
                "ORDER BY created_at LIMIT ?",
                (CAP_DETAIL, now - RECOVERY_TELL_S, limit),
            )
        ]


def capped_automations() -> list[dict]:
    """``[{"id", "name", "events", "until"}]``: automations whose daily cap holds events back."""
    with _read() as con:
        return [
            dict(r)
            for r in con.execute(
                "SELECT a.id, a.name, COUNT(*) AS events, CAST(MIN(r.not_before) AS INTEGER) "
                "AS until FROM automation_runs r JOIN automations a ON a.id=r.automation_id "
                "WHERE r.state='queued' AND r.recovery='open' AND r.reason=? GROUP BY a.id",
                (CAP_DETAIL,),
            )
        ]


def held_automations() -> list[dict]:
    """``[{"id", "name", "events", "key"}]``: automations that keep events because they stopped by
    themselves (paused after failures, waiting for approval) — never one the operator paused."""
    with _read() as con:
        out = []
        for a in con.execute(
            "SELECT a.*, COUNT(*) AS events FROM automation_runs r JOIN automations a "
            "ON a.id=r.automation_id WHERE r.state='queued' AND r.queue_capacity='paused' "
            "GROUP BY a.id"
        ).fetchall():
            row = _row(a)
            if row["paused"] and row["paused_reason"] == PAUSED_BY_OPERATOR:
                continue
            out.append(
                {
                    "id": row["id"],
                    "name": row["name"],
                    "events": int(a["events"]),
                    "why": row["reapproval_reason"] or row["paused_reason"],
                    "key": f"automation:{row['id']}:held:{row['revision']}",
                }
            )
        return out


def parked_count(aid: str) -> int:
    with _read() as con:
        return int(
            con.execute(
                "SELECT COUNT(*) FROM automation_runs WHERE automation_id=? AND state='queued' "
                "AND queue_capacity='paused'",
                (aid,),
            ).fetchone()[0]
        )


# ---- the sortie ledger (#2221 P3) ----------------------------------------------------------------
#
# One row per item a "Run a playbook" automation ran for: `open` while its sortie is going, then
# `closed` with the outcome, or `unknown` when the run was interrupted before its launch was
# recorded. Read in the admission's transaction (`begin_delivery(sortie=…)`), written back in the
# transaction that ends the run (`_ledger_settle`). Server-owned structured state, never memory.


def _ledger_row(r: sqlite3.Row) -> dict:
    return {
        "item": r["item"],
        "label": r["label"],
        "state": r["state"],
        "sorties": int(r["sorties"]),
        "run_id": r["run_id"],
        "mission_id": r["mission_id"],
        "outcome": r["outcome"],
        "opened_at": r["opened_at"],
        "closed_at": r["closed_at"],
        "updated_at": r["updated_at"],
    }


def _ledger_settle(con, run_id: str, outcome: str, ts: float) -> None:
    """Write a run's end back to the item it was admitted for. Caller holds the transaction.

    * `started` / `review`: the sortie's mission is going; the item stays `open`, now naming it.
    * `interrupted`: outcome unknown. The item is `unknown`: nothing starts for it again until
      the operator clears it, and it is told once.
    * anything else ends it: `closed`, with that outcome. A run that started nothing through no
      fault of the item (`skipped`, `stopped`) gives its count back."""
    led = con.execute(
        "SELECT * FROM automation_ledger WHERE run_id=? AND state='open'", (run_id,)
    ).fetchone()
    if led is None:
        return
    key = (led["automation_id"], led["item"])
    if outcome in ("started", "review"):
        run = con.execute("SELECT mission_id FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        con.execute(
            "UPDATE automation_ledger SET mission_id=?, outcome=?, updated_at=? "
            "WHERE automation_id=? AND item=?",
            (run["mission_id"] if run is not None else None, outcome, ts, *key),
        )
        return
    if outcome == "interrupted":
        con.execute(
            "UPDATE automation_ledger SET state='unknown', outcome='interrupted', told=0, "
            "updated_at=? WHERE automation_id=? AND item=?",
            (ts, *key),
        )
        return
    back = 1 if outcome in ("skipped", "stopped") else 0
    con.execute(
        "UPDATE automation_ledger SET state='closed', outcome=?, closed_at=?, updated_at=?, "
        "sorties=MAX(0, sorties-?) WHERE automation_id=? AND item=?",
        (outcome, ts, ts, back, *key),
    )


def _ledger_current(con, aid: str, item: str, ts: float) -> sqlite3.Row | None:
    """The item's row, with an `open` one whose run has ended without a mission going settled
    first: a backstop for any settle path that did not write it back, so an item can never stay
    busy behind a run that is over."""
    led = con.execute(
        "SELECT * FROM automation_ledger WHERE automation_id=? AND item=?", (aid, item)
    ).fetchone()
    if led is None or led["state"] != "open":
        return led
    run = con.execute(
        "SELECT state, outcome FROM automation_runs WHERE id=?", (led["run_id"],)
    ).fetchone()
    if run is None:
        _ledger_settle(con, led["run_id"], "failed", ts)
    elif run["state"] == "done" and run["outcome"] not in ("started", "review"):
        _ledger_settle(con, led["run_id"], run["outcome"], ts)
    else:
        return led
    return con.execute(
        "SELECT * FROM automation_ledger WHERE automation_id=? AND item=?", (aid, item)
    ).fetchone()


def ledger(aid: str, *, limit: int = LEDGER_PAGE) -> list[dict]:
    """The items this automation ran for, the ones that need the operator first, then the newest."""
    with _read() as con:
        return [
            _ledger_row(r)
            for r in con.execute(
                "SELECT * FROM automation_ledger WHERE automation_id=? "
                "ORDER BY (state='unknown') DESC, (state='open') DESC, updated_at DESC, item "
                "LIMIT ?",
                (aid, int(limit)),
            )
        ]


def ledger_item(aid: str, item: str) -> dict | None:
    with _read() as con:
        r = con.execute(
            "SELECT * FROM automation_ledger WHERE automation_id=? AND item=?", (aid, item)
        ).fetchone()
        return None if r is None else _ledger_row(r)


def clear_item(aid: str, item: str, *, now: float | None = None) -> dict:
    """The operator looked at an `unknown` item and allows it again: `closed`, its count kept.
    Only an `unknown` item is cleared (409 otherwise); 404 for one this automation never ran."""
    ts = time.time() if now is None else now
    with _tx() as con:
        _get(con, aid)
        r = con.execute(
            "SELECT * FROM automation_ledger WHERE automation_id=? AND item=?", (aid, item)
        ).fetchone()
        if r is None:
            raise NotFound("item")
        if r["state"] != "unknown":
            raise Conflict(
                said("this item is not waiting for you", "errorsAutomations.store.itemNotWaiting")
            )
        con.execute(
            "UPDATE automation_ledger SET state='closed', outcome='cleared', closed_at=?, "
            "updated_at=? WHERE automation_id=? AND item=?",
            (ts, ts, aid, item),
        )
        r = con.execute(
            "SELECT * FROM automation_ledger WHERE automation_id=? AND item=?", (aid, item)
        ).fetchone()
        return _ledger_row(r)


def unknown_to_tell() -> list[dict]:
    """Every `unknown` item nobody was told about yet, with its automation's name."""
    with _read() as con:
        return [
            {**_ledger_row(r), "automation_id": r["automation_id"], "name": r["name"]}
            for r in con.execute(
                "SELECT l.*, a.name AS name FROM automation_ledger l JOIN automations a "
                "ON a.id = l.automation_id WHERE l.state='unknown' AND l.told=0 "
                "ORDER BY l.updated_at, l.item LIMIT 50"
            )
        ]


def unknown_told(aid: str, item: str) -> None:
    with _tx() as con:
        con.execute(
            "UPDATE automation_ledger SET told=1 WHERE automation_id=? AND item=? "
            "AND state='unknown'",
            (aid, item),
        )


def unknown_key(aid: str, run_id: str) -> str:
    """The bell row's action id for one unknown item: server-derived, no model text."""
    return f"automation:{aid}:unknown:{run_id}"


def begin_delivery(
    aid: str,
    *,
    slot: str,
    expect_revision: int,
    inputs: dict,
    source: str,
    now: float | None = None,
    item: dict | None = None,
    received_at: float | None = None,
    delivery: str = "",
    done_key: str = "",
    sortie: dict | None = None,
) -> dict:
    """A generic webhook delivery's admission (#2221 P2) — ONE transaction, before any effect.

    Bound to the configuration the delivery was matched against (``expect_revision``) and to the
    webhook it came through (``source``): either changed → nothing is claimed and the answer
    carries ``stale_config``, so the caller matches the delivery again. Then it claims ``slot``
    (the body's fingerprint: a redelivered or duplicate body claims nothing twice), re-reads the
    consent / pause / expiry / daily cap / concurrency like every run (`_eligibility`), and records
    the run ``dispatching`` with ``inputs`` (the event label and the typed delivered values). A
    daily-cap or concurrency SKIP records the run WITHOUT consuming the claim, so a redeliver can
    still run. Returns ``{"run", "claimed", "reason"}``.

    Recovery (#2481), a delivery that starts a session: a paused automation, or one that needs
    approval, KEEPS it (``queued``, capacity ``paused``, claimed, not counted). ``item``
    (`webhook_events.item_of`) names the thing it is about, whose newest event this records.

    ``sortie`` (#2221 P3, a "Run a playbook" delivery): ``{item, label, per_item}``. The item's
    ledger row is read HERE, in the same transaction as the cap and the claim: an item whose
    sortie is going starts no second (the answer names it under ``sortie``, so the caller can
    wake it); an ``unknown`` one starts nothing; one that had ``per_item`` sorties is skipped.
    None of those consumes the claim. An admitted run opens the item and counts it."""
    ts = time.time() if now is None else now
    received = ts if received_at is None else received_at
    with _tx() as con:
        row = _get(con, aid)
        config = row["config"] or {}
        if (
            row["revision"] != expect_revision
            or (config.get("action") or {}).get("kind") not in DELIVERY_ACTIONS
            or source_of(aid, row["config"]) != source
        ):
            return {
                "run": None,
                "claimed": False,
                "stale_config": True,
                "reason": _s(
                    "the automation changed while the delivery was being checked",
                    "runs.claim.changedWhileChecked",
                ),
            }
        claimed = con.execute(
            "SELECT 1 FROM automation_claims WHERE automation_id=? AND slot=?", (aid, slot)
        ).fetchone()
        if item is not None:
            _note_item(con, aid, item, slot, received, known=claimed is not None)
        if claimed:
            return {
                "run": None,
                "claimed": False,
                "reason": _s("this delivery was already handled", "runs.claim.handled"),
            }
        # A delivery that would launch a session over `max_concurrent` waits in the automation
        # queue instead of being skipped (#2422); every other action keeps its skip.
        launches = (config.get("action") or {}).get("kind") == "start_session"
        # Closing one item's session must not be lost to another item's close (#2489).
        closes = (config.get("action") or {}).get("plugin") == "close_session"
        verdict, reason = _eligibility(
            con, row, manual=False, now=ts, queue_concurrency=launches or closes, hold=launches
        )
        if verdict != "no" and item is not None and _closed_since(con, aid, item):
            return {"run": None, "claimed": False, "reason": CLOSED_REASON}
        if verdict == "no":
            return {"run": None, "claimed": False, "reason": reason}
        ledger_answer: dict | None = None
        if sortie is not None:
            led = _ledger_current(con, aid, sortie["item"], ts)
            if led is not None and led["state"] == "open":
                verdict, reason = "skip", SORTIE_BUSY_REASON
                ledger_answer = {
                    "state": "busy",
                    "run_id": led["run_id"],
                    "mission_id": led["mission_id"],
                }
            elif led is not None and led["state"] == "unknown":
                verdict, reason = "skip", SORTIE_UNKNOWN_REASON
                ledger_answer = {"state": "unknown"}
            elif led is not None and led["sorties"] >= int(sortie["per_item"]):
                n = int(led["sorties"])
                verdict, reason = (
                    "skip",
                    _s(SORTIE_PER_ITEM_REASON.format(n=n), "runs.sortie.perItem", n=n),
                )
                ledger_answer = {"state": "per_item"}
            if (
                ledger_answer is not None
                and con.execute(
                    "SELECT 1 FROM automation_runs WHERE automation_id=? AND slot=? "
                    "AND outcome='skipped' AND reason=? LIMIT 1",
                    (aid, slot, reason),
                ).fetchone()
            ):
                # The same event for the same answer is recorded once, not per redelivery.
                return {"run": None, "claimed": False, "reason": reason, "sortie": ledger_answer}
        run_id = uuid.uuid4().hex
        scope = {
            "config": row["config"],
            "pins": row["pins"],
            "consented_scope": row["consented_scope"],
            "consented_at": row["consented_at"],
            "revision": row["revision"],
        }
        # The daily cap never drops an event that would start a session (#2481): it is claimed and
        # waits for the next day.
        capped = launches and verdict == "skip"
        if capped:
            reason = CAP_DETAIL
        held = verdict == "hold"
        queued = verdict == "queue" or held or capped
        run = verdict == "run"
        if run or queued:
            con.execute(
                "INSERT INTO automation_claims (automation_id, slot, fire_at, claimed_at, run_id) "
                "VALUES (?,?,?,?,?)",
                (aid, slot, None, ts, run_id),
            )
        subject = str((item or {}).get("subject") or "")
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, slot, fire_at, catch_up, "
            "covered, state, outcome, reason, reason_msg, scope, inputs, counts, owner, "
            "created_at, finished_at, queue_capacity, subject, recovery, delivery, done_key) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                run_id,
                aid,
                "webhook",
                slot,
                None,
                0,
                1,
                "dispatching" if run else "queued" if queued else "done",
                "" if run or queued else "skipped",
                reason,
                _m(reason, reason),
                json.dumps(scope),
                json.dumps(inputs),
                1 if run or verdict == "queue" else 0,
                owner_token() if run else "",
                ts,
                None if run or queued else ts,
                "paused" if held else "retry" if capped else "concurrency" if queued else "",
                subject,
                RECOVERY_OPEN if launches else RECOVERY_NONE,
                delivery if launches else "",
                done_key if launches else "",
            ),
        )
        if capped:
            _start, end = model.day_bounds(ts, model.trigger_tz(row["config"]))
            con.execute("UPDATE automation_runs SET not_before=? WHERE id=?", (end, run_id))
        if held or capped:
            _drop_superseded(con, aid, ts)
        # Recorded, NOT claimed when skipped: the delivery may come again (redeliver) and then run.
        # A queued one IS claimed and counted once: it runs when its turn comes.
        _step(
            con,
            run_id,
            "claimed" if run or queued else "skipped",
            reason or _s("a webhook delivery", "runs.claim.delivery"),
        )
        if queued:
            _step(con, run_id, "kept" if held or capped else "queued", reason)
        if sortie is not None and (run or queued):
            # THE ITEM IS OPENED WITH THE CLAIM: one transaction, so two deliveries for one item
            # can never both be admitted.
            con.execute(
                "INSERT INTO automation_ledger (automation_id, item, label, state, sorties, "
                "run_id, mission_id, outcome, opened_at, closed_at, updated_at, told) "
                "VALUES (?,?,?,'open',1,?,NULL,'',?,NULL,?,0) "
                "ON CONFLICT(automation_id, item) DO UPDATE SET label=excluded.label, "
                "state='open', sorties=automation_ledger.sorties+1, run_id=excluded.run_id, "
                "mission_id=NULL, outcome='', opened_at=excluded.opened_at, closed_at=NULL, "
                "updated_at=excluded.updated_at, told=0",
                (aid, sortie["item"], str(sortie.get("label") or "")[:200], run_id, ts, ts),
            )
            ledger_answer = {"state": "opened"}
        got = con.execute("SELECT * FROM automation_runs WHERE id=?", (run_id,)).fetchone()
        out = {"run": _run(got), "claimed": run or queued, "reason": reason}
        return {**out, "sortie": ledger_answer} if sortie is not None else out
