"""The installed workflows and their install journal (#2604): one SQLite file.

`~/.config/agent-sessions/workflows.db` (`AGENT_SESSIONS_WORKFLOWS_DB`), `0600`, versioned by
`user_version`; a file from a newer build is refused and never written.

Three tables:

* ``workflows``: one row per install. It remembers the definition, the answers and the ids of the
  ordinary objects the installer created (folder, project, automation). Those objects stay in
  their own stores; nothing here is authoritative about them.
* ``install_steps``: the install's write-ahead journal. A step's ``intent`` row is written BEFORE
  the step touches its target store and its ``done`` row after, with the created id. A step with
  intent and no outcome is the case the installer reconciles (`install._steps`). A step this
  install does not need is ``skipped``.
* ``run_stops``: the runs the duration sweep already stopped, so a run is stopped once.

Every write is one ``BEGIN IMMEDIATE`` transaction. Who may advance an install is NOT decided
here: that is the operation's ``flock`` (`install._locked`).
"""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import threading
import time
from pathlib import Path

from ..error_text import said

SCHEMA_VERSION = 4
#: At most this many installed (not removed) workflows. The automation store's own cap (200
#: automations) is the harder bound; this keeps the list one screenful of queries.
WORKFLOWS_MAX = 100

STATES = ("installing", "ready", "partial", "removed")
STEPS = (
    "folder",
    "project",
    "template",
    "skill",
    "specialist",
    "automation",
    "enable",
    "first_run",
)

_SCHEMA = """
CREATE TABLE workflows (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    inputs_digest TEXT NOT NULL,
    definition_id TEXT NOT NULL,
    definition_digest TEXT NOT NULL,
    title TEXT NOT NULL,
    answers TEXT NOT NULL,
    instructions TEXT NOT NULL,
    engine TEXT NOT NULL,
    limits TEXT NOT NULL,
    run_now INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    root TEXT NOT NULL,
    folder TEXT NOT NULL,
    project_id TEXT,
    automation_id TEXT,
    scope_digest TEXT NOT NULL DEFAULT '',
    config_digest TEXT NOT NULL DEFAULT '',
    first_run TEXT NOT NULL DEFAULT '',
    first_run_id TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX workflows_automation ON workflows (automation_id);
CREATE TABLE install_steps (
    workflow_id TEXT NOT NULL,
    step TEXT NOT NULL,
    state TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    intent_at REAL NOT NULL,
    done_at REAL,
    PRIMARY KEY (workflow_id, step)
);
CREATE TABLE run_stops (
    run_id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    at REAL NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
)
"""

#: v2 (#2627): when a recorded stop was ANNOUNCED. NULL is "not yet": the sweep announces it and
#: sets this, so a crash or a bell that can't be written between the stop and its notice is
#: picked up by the next pass. Stops recorded before this column existed are marked announced:
#: an upgrade never announces old stops.
_SCHEMA_V2 = (
    "ALTER TABLE run_stops ADD COLUMN notice_at REAL",
    "UPDATE run_stops SET notice_at = at",
    "CREATE INDEX run_stops_unnoticed ON run_stops (at) WHERE notice_at IS NULL",
)


#: v3 (#2653): the id of the specialist this install was confirmed WITH, or ``''`` for none. What
#: the operator read at the confirmation decides it, so a retry never adds a specialist to an
#: install that was confirmed without one (every install begun before this column is "none").
_SCHEMA_V3 = ("ALTER TABLE workflows ADD COLUMN specialist TEXT NOT NULL DEFAULT ''",)


#: v4 (#2653 C): when a ready install was handed over to its automation. From then on the
#: automation is the only thing a page reads or changes; the row stays as the install log.
_SCHEMA_V4 = ("ALTER TABLE workflows ADD COLUMN migrated_at REAL",)


class StoreError(RuntimeError):
    def __init__(self, message: str, status: int = 500, **extra) -> None:
        super().__init__(message)
        self.status = status
        self.extra = extra


class NotFound(StoreError):
    def __init__(self) -> None:
        super().__init__(
            said("unknown workflow", "errorsWorkflows.store.unknownWorkflow"), status=404
        )


def db_path() -> Path:
    return Path(
        os.environ.get(
            "AGENT_SESSIONS_WORKFLOWS_DB",
            str(Path.home() / ".config" / "agent-sessions" / "workflows.db"),
        )
    )


_schema_lock = threading.Lock()
_schema_done: set[str] = set()


def reset_schema_cache_for_test() -> None:
    with _schema_lock:
        _schema_done.clear()


def _raw_connect(p: Path) -> sqlite3.Connection:
    con = sqlite3.connect(str(p), timeout=15, isolation_level=None)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=15000")
    return con


def _backup(p: Path, version: int) -> Path | None:
    """Copy the store beside itself as ``<name>.bak-v<version>-<time>``, through SQLite's own
    backup so a write-ahead log is included. An existing copy of this second is kept as it is."""
    dest = p.with_name(f"{p.name}.bak-v{version}-{int(time.time())}")
    try:
        os.close(os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600))
    except FileExistsError:
        return None
    src = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    try:
        out = sqlite3.connect(str(dest))
        try:
            src.backup(out)
        finally:
            out.close()
    finally:
        src.close()
    return dest


def _migrate(p: Path) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.close(os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600))
    except FileExistsError:
        pass
    con = _raw_connect(p)
    try:
        con.execute("PRAGMA journal_mode=WAL")
        before = int(con.execute("PRAGMA user_version").fetchone()[0])
        if 0 < before < SCHEMA_VERSION:
            # A copy of the file as it was, before any step changes it (workflow §0: going back
            # to the build that wrote it stays possible by restoring this copy). Never removed
            # here.
            _backup(p, before)
        con.execute("BEGIN IMMEDIATE")
        try:
            version = int(con.execute("PRAGMA user_version").fetchone()[0])
            if version > SCHEMA_VERSION:
                raise StoreError(
                    said(
                        f"the workflows store is at schema {version}, newer than this build "
                        f"({SCHEMA_VERSION}); it is left untouched",
                        "errorsWorkflows.store.schemaNewer",
                        version=str(version),
                        schemaVersion=SCHEMA_VERSION,
                    ),
                    status=503,
                )
            if version == 0:
                for stmt in _SCHEMA.split(";"):
                    if stmt.strip():
                        con.execute(stmt)
            if version < 2:
                for stmt in _SCHEMA_V2:
                    con.execute(stmt)
            if version < 3:
                for stmt in _SCHEMA_V3:
                    con.execute(stmt)
            if version < 4:
                for stmt in _SCHEMA_V4:
                    con.execute(stmt)
            if version < SCHEMA_VERSION:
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
    if key not in _schema_done or not p.exists():
        with _schema_lock:
            _migrate(p)
            _schema_done.add(key)
    con = _raw_connect(p)
    if int(con.execute("PRAGMA user_version").fetchone()[0]) > SCHEMA_VERSION:
        con.close()
        raise StoreError(
            said(
                "the workflows store was written by a newer build",
                "errorsWorkflows.store.newerBuild",
            ),
            status=503,
        )
    return con


@contextlib.contextmanager
def _tx():
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            yield con
        except BaseException:
            con.execute("ROLLBACK")
            raise
        else:
            con.execute("COMMIT")
    finally:
        con.close()


@contextlib.contextmanager
def _read():
    con = _connect()
    try:
        yield con
    finally:
        con.close()


def _row(r: sqlite3.Row) -> dict:
    out = dict(r)
    out["answers"] = json.loads(out["answers"])
    out["limits"] = json.loads(out["limits"])
    out["run_now"] = bool(out["run_now"])
    return out


def _get(con: sqlite3.Connection, wid: str) -> dict:
    r = con.execute("SELECT * FROM workflows WHERE id=?", (wid,)).fetchone()
    if r is None:
        raise NotFound()
    return _row(r)


def get(wid: str) -> dict:
    with _read() as con:
        return _get(con, wid)


def list_installed() -> list[dict]:
    """Every workflow that is not removed, oldest first."""
    with _read() as con:
        rows = con.execute(
            "SELECT * FROM workflows WHERE state != 'removed' ORDER BY created_at, id"
        ).fetchall()
        return [_row(r) for r in rows]


def sources_for(workflow_ids, automation_ids, *, timeout: float = 1.0) -> list[dict] | None:
    """``id``, ``title``, ``state`` and ``automation_id`` of the workflows named by id or by their
    automation, removed ones included: what a notification's source is named from
    (`notify_source`). ``None`` when the store can't be read within ``timeout`` seconds.

    **Its own short read-only path**, never `_connect`: no create, no migrate, and not that
    connection's 15-second wait, because a notification is being written behind it. One probe per
    id asked (the primary key and `workflows_automation`), so the cost follows what is asked and
    never how many workflows were ever removed."""
    wids = list(dict.fromkeys(i for i in workflow_ids if isinstance(i, str) and i))
    aids = list(dict.fromkeys(i for i in automation_ids if isinstance(i, str) and i))
    p = db_path()
    if not (wids or aids) or not p.exists():
        return []
    until = time.monotonic() + max(0.0, timeout)
    try:
        con = sqlite3.connect(
            f"{p.resolve().as_uri()}?mode=ro", uri=True, timeout=max(0.0, timeout)
        )
    except sqlite3.Error:
        return None
    try:
        # The budget covers the query's own work too, not only the wait for a lock.
        con.set_progress_handler(lambda: time.monotonic() > until, 2000)
        con.row_factory = sqlite3.Row
        cols = "w.id, w.title, w.state, w.automation_id"
        rows = con.execute(
            f"SELECT {cols} FROM json_each(?) AS j CROSS JOIN workflows AS w ON w.id = j.value "  # noqa: S608
            f"UNION SELECT {cols} FROM json_each(?) AS j CROSS JOIN workflows AS w "
            "ON w.automation_id = j.value",
            (json.dumps(wids), json.dumps(aids)),
        ).fetchall()
        return [dict(r) for r in rows]
    except sqlite3.Error:
        return None
    finally:
        con.close()


def begin(row: dict, *, now: float | None = None) -> tuple[dict, bool]:
    """Record a new install, or return the one this ``request_id`` already started.

    ``(workflow, created)``. The same request with the same inputs is the same operation; the same
    request with other inputs is refused (409): a retry never changes what was asked for."""
    ts = time.time() if now is None else now
    with _tx() as con:
        got = con.execute(
            "SELECT * FROM workflows WHERE request_id=?", (row["request_id"],)
        ).fetchone()
        if got is not None:
            if got["inputs_digest"] != row["inputs_digest"]:
                raise StoreError(
                    said(
                        "this setup was already started with other answers; start a new one",
                        "errorsWorkflows.store.otherAnswers",
                    ),
                    status=409,
                )
            return _row(got), False
        # A record handed over to its automation (#2653) is a log entry, not an open workflow:
        # it can no longer be removed here, so it must not count against the limit for good.
        n = con.execute(
            "SELECT COUNT(*) FROM workflows WHERE state != 'removed' AND migrated_at IS NULL"
        ).fetchone()[0]
        if n >= WORKFLOWS_MAX:
            raise StoreError(
                said(
                    f"at most {WORKFLOWS_MAX} workflows",
                    "errorsWorkflows.store.tooMany",
                    workflowsMax=WORKFLOWS_MAX,
                ),
                status=409,
            )
        con.execute(
            "INSERT INTO workflows (id, request_id, inputs_digest, definition_id, "
            "definition_digest, title, answers, instructions, engine, limits, run_now, state, "
            "root, folder, scope_digest, specialist, project_id, created_at, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,'installing',?,?,?,?,?,?,?)",
            (
                row["id"],
                row["request_id"],
                row["inputs_digest"],
                row["definition_id"],
                row["definition_digest"],
                row["title"],
                json.dumps(row["answers"]),
                row["instructions"],
                row["engine"],
                json.dumps(row["limits"]),
                1 if row["run_now"] else 0,
                row["root"],
                row["folder"],
                row["scope_digest"],
                row.get("specialist", ""),
                row.get("project_id"),
                ts,
                ts,
            ),
        )
        return _get(con, row["id"]), True


_UPDATABLE = frozenset(
    {
        "state",
        "error",
        "project_id",
        "automation_id",
        "scope_digest",
        "config_digest",
        "first_run",
        "first_run_id",
        "answers",
        "instructions",
        "engine",
    }
)


def update(wid: str, *, now: float | None = None, **fields) -> dict:
    unknown = set(fields) - _UPDATABLE
    if unknown:
        raise ValueError(f"not an updatable workflow field: {sorted(unknown)}")  # a bug
    if "answers" in fields:
        fields["answers"] = json.dumps(fields["answers"])
    ts = time.time() if now is None else now
    with _tx() as con:
        _get(con, wid)
        sets = ", ".join(f"{k}=?" for k in fields)
        con.execute(
            f"UPDATE workflows SET {sets}, updated_at=? WHERE id=?",  # noqa: S608 — closed key set
            (*fields.values(), ts, wid),
        )
        return _get(con, wid)


def unmigrated() -> list[dict]:
    """Every ready install not yet handed over to its automation, oldest first (#2653 C)."""
    with _read() as con:
        rows = con.execute(
            "SELECT * FROM workflows WHERE state='ready' AND migrated_at IS NULL "
            "AND automation_id IS NOT NULL ORDER BY created_at, id"
        ).fetchall()
        return [_row(r) for r in rows]


def mark_migrated(wid: str, *, now: float | None = None) -> bool:
    """Record the hand-over, once. True when this call wrote it. No row is removed or emptied."""
    ts = time.time() if now is None else now
    with _tx() as con:
        cur = con.execute(
            "UPDATE workflows SET migrated_at=?, updated_at=? WHERE id=? AND migrated_at IS NULL",
            (ts, ts, wid),
        )
        return cur.rowcount == 1


# ---- the install journal ------------------------------------------------------------------------


def steps(wid: str) -> dict[str, dict]:
    with _read() as con:
        return {
            r["step"]: dict(r)
            for r in con.execute("SELECT * FROM install_steps WHERE workflow_id=?", (wid,))
        }


def intend(wid: str, step: str, *, ref: str = "", now: float | None = None) -> bool:
    """Write the step's intent. ``True`` when this call wrote it, ``False`` when an intent (or an
    outcome) was already there: the caller is then RESUMING the step and must look its object up
    before it creates anything."""
    if step not in STEPS:
        raise ValueError(f"unknown install step {step!r}")  # a bug
    ts = time.time() if now is None else now
    with _tx() as con:
        got = con.execute(
            "SELECT 1 FROM install_steps WHERE workflow_id=? AND step=?", (wid, step)
        ).fetchone()
        if got is not None:
            return False
        con.execute(
            "INSERT INTO install_steps (workflow_id, step, state, ref, intent_at) "
            "VALUES (?,?,?,?,?)",
            (wid, step, "intent", ref, ts),
        )
        return True


def skip(wid: str, step: str, *, now: float | None = None) -> None:
    """Record that this install does not need the step (a chosen folder needs no folder and no
    project made). Written once; a step that has a row keeps it."""
    if step not in STEPS:
        raise ValueError(f"unknown install step {step!r}")  # a bug
    ts = time.time() if now is None else now
    with _tx() as con:
        con.execute(
            "INSERT OR IGNORE INTO install_steps (workflow_id, step, state, intent_at, done_at) "
            "VALUES (?,?,?,?,?)",
            (wid, step, "skipped", ts, ts),
        )


def done(wid: str, step: str, ref: str = "", *, now: float | None = None) -> None:
    ts = time.time() if now is None else now
    with _tx() as con:
        con.execute(
            "UPDATE install_steps SET state='done', ref=?, done_at=? "
            "WHERE workflow_id=? AND step=?",
            (ref, ts, wid, step),
        )


# ---- the duration sweep's ledger ----------------------------------------------------------------


def by_automation() -> dict[str, dict]:
    """``automation id -> workflow`` for every ready workflow: what the sweep reads, one query."""
    with _read() as con:
        rows = con.execute(
            "SELECT * FROM workflows WHERE state='ready' AND automation_id IS NOT NULL"
        ).fetchall()
        return {r["automation_id"]: _row(r) for r in rows}


def stopped(run_ids: list[str]) -> set[str]:
    if not run_ids:
        return set()
    with _read() as con:
        marks = ",".join("?" * len(run_ids))
        return {
            r["run_id"]
            for r in con.execute(
                f"SELECT run_id FROM run_stops WHERE run_id IN ({marks})",  # noqa: S608
                run_ids,
            )
        }


def stop_details(run_ids: list[str]) -> dict[str, str]:
    """Why the sweep stopped each run, one query per ID batch."""
    from ..sqlite_ids import id_batches

    if not run_ids:
        return {}
    out = {}
    with _read() as con:
        for batch in id_batches(con, run_ids):
            marks = ",".join("?" * len(batch))
            rows = con.execute(
                f"SELECT run_id, detail FROM run_stops WHERE run_id IN ({marks})",  # noqa: S608
                batch,
            )
            out.update((r["run_id"], r["detail"]) for r in rows)
    return out


def mark_stopped(run_id: str, wid: str, detail: str, *, now: float | None = None) -> bool:
    """Record that the sweep stops this run. ``False`` when it was recorded before."""
    ts = time.time() if now is None else now
    with _tx() as con:
        cur = con.execute(
            "INSERT OR IGNORE INTO run_stops (run_id, workflow_id, at, detail) VALUES (?,?,?,?)",
            (run_id, wid, ts, detail[:300]),
        )
        return cur.rowcount == 1


#: A recorded stop is announced within this long, or not at all: a bell that stays unwritable
#: must not leave a backlog that is announced days later.
STOP_NOTICE_WINDOW_S = 24 * 3600


def unnoticed_stops(*, now: float | None = None) -> list[dict]:
    """Recorded stops whose notice is still owed, oldest first: what the sweep announces. One
    query on the partial index of exactly those rows."""
    ts = time.time() if now is None else now
    with _read() as con:
        rows = con.execute(
            "SELECT run_id, workflow_id, at, detail FROM run_stops "
            "WHERE notice_at IS NULL AND at > ? ORDER BY at, run_id",
            (ts - STOP_NOTICE_WINDOW_S,),
        ).fetchall()
        return [dict(r) for r in rows]


def stop_noticed(run_id: str) -> bool:
    """Whether this stop's notice is settled: the durable receipt the bell asks for before it
    announces a stop a second time (`notifications.add(recorded=…)`)."""
    with _read() as con:
        r = con.execute("SELECT notice_at FROM run_stops WHERE run_id=?", (run_id,)).fetchone()
        return r is not None and r["notice_at"] is not None


def mark_stop_noticed(run_id: str, *, now: float | None = None) -> bool:
    """The stop's notice is settled (announced, or covered by one that is open)."""
    ts = time.time() if now is None else now
    with _tx() as con:
        cur = con.execute(
            "UPDATE run_stops SET notice_at=? WHERE run_id=? AND notice_at IS NULL", (ts, run_id)
        )
        return cur.rowcount == 1
