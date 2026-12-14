"""The installed workflows and their install journal (#2604): one SQLite file.

`~/.config/agent-sessions/workflows.db` (`AGENT_SESSIONS_WORKFLOWS_DB`), `0600`, versioned by
`user_version`; a file from a newer build is refused and never written.

Three tables:

* ``workflows``: one row per install. It remembers the definition, the answers and the ids of the
  ordinary objects the installer created (folder, project, automation). Those objects stay in
  their own stores; nothing here is authoritative about them.
* ``install_steps``: the install's write-ahead journal. A step's ``intent`` row is written BEFORE
  the step touches its target store and its ``done`` row after, with the created id. A step with
  intent and no outcome is the case the installer reconciles (`install._steps`).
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

SCHEMA_VERSION = 1
#: At most this many installed (not removed) workflows. The automation store's own cap (200
#: automations) is the harder bound; this keeps the list one screenful of queries.
WORKFLOWS_MAX = 100

STATES = ("installing", "ready", "partial", "removed")
STEPS = ("folder", "project", "automation", "enable", "first_run")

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


class StoreError(RuntimeError):
    def __init__(self, message: str, status: int = 500, **extra) -> None:
        super().__init__(message)
        self.status = status
        self.extra = extra


class NotFound(StoreError):
    def __init__(self) -> None:
        super().__init__("unknown workflow", status=404)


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


def _migrate(p: Path) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.close(os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600))
    except FileExistsError:
        pass
    con = _raw_connect(p)
    try:
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("BEGIN IMMEDIATE")
        try:
            version = int(con.execute("PRAGMA user_version").fetchone()[0])
            if version > SCHEMA_VERSION:
                raise StoreError(
                    f"the workflows store is at schema {version}, newer than this build "
                    f"({SCHEMA_VERSION}); it is left untouched",
                    status=503,
                )
            if version == 0:
                for stmt in _SCHEMA.split(";"):
                    if stmt.strip():
                        con.execute(stmt)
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
        raise StoreError("the workflows store was written by a newer build", status=503)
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
                    "this setup was already started with other answers; start a new one",
                    status=409,
                )
            return _row(got), False
        n = con.execute("SELECT COUNT(*) FROM workflows WHERE state != 'removed'").fetchone()[0]
        if n >= WORKFLOWS_MAX:
            raise StoreError(f"at most {WORKFLOWS_MAX} workflows", status=409)
        con.execute(
            "INSERT INTO workflows (id, request_id, inputs_digest, definition_id, "
            "definition_digest, title, answers, instructions, engine, limits, run_now, state, "
            "root, folder, scope_digest, created_at, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,'installing',?,?,?,?,?)",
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


# ---- the install journal ------------------------------------------------------------------------


def steps(wid: str) -> dict[str, dict]:
    with _read() as con:
        return {
            r["step"]: dict(r)
            for r in con.execute("SELECT * FROM install_steps WHERE workflow_id=?", (wid,))
        }


def intend(wid: str, step: str, *, now: float | None = None) -> bool:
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
            "INSERT INTO install_steps (workflow_id, step, state, intent_at) VALUES (?,?,?,?)",
            (wid, step, "intent", ts),
        )
        return True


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


def mark_stopped(run_id: str, wid: str, detail: str, *, now: float | None = None) -> bool:
    """Record that the sweep stops this run. ``False`` when it was recorded before."""
    ts = time.time() if now is None else now
    with _tx() as con:
        cur = con.execute(
            "INSERT OR IGNORE INTO run_stops (run_id, workflow_id, at, detail) VALUES (?,?,?,?)",
            (run_id, wid, ts, detail[:300]),
        )
        return cur.rowcount == 1
