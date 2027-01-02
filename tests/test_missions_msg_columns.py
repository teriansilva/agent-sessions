"""`missions.db` v46 (#2614 L2 T2): the message columns beside the stored English sentences.

Checked against a fixture at the PREVIOUS schema (v45), with rows in every table that gains a
column. The fixture is a store this build made, with the v46 columns dropped and the header set
back, and its columns are checked equal to what a v45 build creates fresh. Pins:

* the v45 → v46 step only adds nullable ``*_msg`` columns: every old value reads back unchanged,
  every new column is NULL;
* `rollback_schema(45)` changes ``user_version`` and nothing else, a v45 build's own writes work
  on the file, and opening it with this build again converges;
* a fresh store has exactly the columns an upgraded one has, in the same order;
* every ``INSERT`` into a converted table names its columns;
* no projection returns a ``*_msg`` key, and a message that is not one of ours reads its English
  (`tests/test_missions_stored_text.py` pins what is rendered).
"""

from __future__ import annotations

import ast
import re
import sqlite3
from pathlib import Path

import pytest

from agent_sessions import missions

SRC = Path(missions.__file__).resolve().parent
TABLES = sorted({t for t, _ in missions.MSG_COLUMNS_V46})
NOW = 1_800_000_000.0


def _columns(db: Path) -> dict[str, list[tuple]]:
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        return {
            t: [tuple(r) for r in con.execute(f"PRAGMA table_info({t})")]  # noqa: S608
            for t in TABLES
        }
    finally:
        con.close()


def _contents(db: Path) -> dict[str, list[tuple]]:
    """Every row of every table, by column NAME, without the v46 columns."""
    new = set(missions.MSG_COLUMNS_V46)
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        out = {}
        for (table,) in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        ):
            rows = con.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()  # noqa: S608
            out[table] = [
                tuple(sorted((k, r[k]) for k in r.keys() if (table, k) not in new)) for r in rows
            ]
        return out
    finally:
        con.close()


def _version(db: Path) -> int:
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        return int(con.execute("PRAGMA user_version").fetchone()[0])
    finally:
        con.close()


def _v45_fresh(db: Path) -> None:
    """What a v45 build creates for a new store: its base schema, stamped 45."""
    con = sqlite3.connect(db)
    con.executescript(missions._SCHEMA)
    con.execute("PRAGMA user_version=45")
    con.commit()
    con.close()


@pytest.fixture
def v45(tmp_path) -> Path:
    db = tmp_path / "missions.sqlite3"
    m = missions.create_mission("ship the release notes", title="Release", path=db)
    con = sqlite3.connect(db)
    con.execute(
        "INSERT INTO mission_objectives (mission_id, key, ord, title, probe, gate, state, "
        "observed, source) VALUES (?, 'o1', 0, 'Notes merged', 'none', 1, 'pending', ?, "
        "'operator')",
        (m["id"], '{"note": "not yet"}'),
    )
    con.execute(
        "INSERT INTO mission_step_runs (mission_id, step_id, episode, revision, state, plan_id, "
        "engine, specialist_id, specialist_version, use_kind, cwd, authority, prior_state, "
        "detail, created_at, updated_at) VALUES (?, 's1', 1, 1, 'refused', 'p1', 'claude', "
        "'sp1', 1, 'primary', '/tmp/x', 'operator', 'draft', 'its folder is gone', ?, ?)",
        (m["id"], NOW, NOW),
    )
    con.execute(
        "INSERT INTO mission_budgets (mission_id, turns_cap, seconds_cap, started_at, hold, "
        "hold_detail, updated_at) VALUES (?, 10, 3600, ?, 'budget', 'the turn cap is reached', ?)",
        (m["id"], NOW, NOW),
    )
    for table, column in missions.MSG_COLUMNS_V46:
        con.execute(f"ALTER TABLE {table} DROP COLUMN {column}")
    con.execute("PRAGMA user_version=45")
    con.commit()
    con.close()
    missions.reset_schema_cache_for_test()
    # The fixture IS a v45 store: its columns are what a v45 build creates fresh.
    fresh = tmp_path / "fresh45.sqlite3"
    _v45_fresh(fresh)
    assert _columns(db) == _columns(fresh)
    return db


def test_v46_only_adds_nullable_message_columns(v45):
    before = _contents(v45)
    missions._ready(v45).close()
    assert _version(v45) == missions.SCHEMA_VERSION
    assert _contents(v45) == before
    con = sqlite3.connect(v45)
    try:
        for table, column in missions.MSG_COLUMNS_V46:
            info = {r[1]: r for r in con.execute(f"PRAGMA table_info({table})")}  # noqa: S608
            _cid, _name, kind, notnull, default, _pk = info[column]
            assert (kind, notnull, default) == ("TEXT", 0, None)
            filled = f"SELECT COUNT(*) FROM {table} WHERE {column} IS NOT NULL"  # noqa: S608
            assert con.execute(filled).fetchone()[0] == 0
    finally:
        con.close()


def test_rollback_changes_only_the_version_and_an_old_build_runs_on_the_file(v45):
    missions._ready(v45).close()
    con = sqlite3.connect(v45)
    con.execute('UPDATE mission_events SET text_msg=\'{"id":"x"}\'')
    con.commit()
    con.close()
    before, cols = _contents(v45), _columns(v45)
    assert missions.rollback_schema(45, path=v45) == {"from": missions.SCHEMA_VERSION, "to": 45}
    assert _version(v45) == 45
    assert _contents(v45) == before and _columns(v45) == cols
    # A v45 build's own writes name their columns, so the extra ones are invisible to it.
    con = sqlite3.connect(v45)
    (mid,) = con.execute("SELECT id FROM missions").fetchone()
    con.execute(
        "INSERT INTO mission_events (mission_id, at, kind, text) VALUES (?, ?, 'note', ?)",
        (mid, NOW, "written by the older build"),
    )
    con.execute("UPDATE mission_budgets SET hold_detail='rewritten by the older build'")
    con.commit()
    con.close()
    missions.reset_schema_cache_for_test()
    missions._ready(v45).close()
    assert _version(v45) == missions.SCHEMA_VERSION and _columns(v45) == cols
    got = missions.get_mission(mid, path=v45)
    assert any(e["text"] == "written by the older build" for e in got["events"])


def test_a_fresh_store_has_the_columns_an_upgraded_one_has(v45, tmp_path):
    missions._ready(v45).close()
    fresh = tmp_path / "fresh46.sqlite3"
    missions._ready(fresh).close()
    assert _version(fresh) == missions.SCHEMA_VERSION
    assert _columns(fresh) == _columns(v45)


def _sql_strings(text: str):
    """Every SQL statement the source spells as a string (implicit concatenation is one literal;
    an f-string's literal parts are joined), never a docstring or a comment."""
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            yield node.value
        elif isinstance(node, ast.JoinedStr):
            yield "".join(v.value for v in node.values if isinstance(v, ast.Constant))


def test_every_insert_into_a_converted_table_names_its_columns():
    pattern = re.compile(
        r"^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(" + "|".join(TABLES) + r")\b(\s*\()?",
        re.IGNORECASE,
    )
    seen = 0
    for path in SRC.rglob("*.py"):
        for sql in _sql_strings(path.read_text(encoding="utf-8")):
            m = pattern.match(sql)
            if m:
                seen += 1
                assert m.group(2), f"{path.name}: INSERT INTO {m.group(1)} without a column list"
    assert seen >= len(TABLES)


def test_no_projection_returns_a_message_column(v45):
    missions._ready(v45).close()
    con = sqlite3.connect(v45)
    for table, column in missions.MSG_COLUMNS_V46:
        con.execute(f'UPDATE {table} SET {column}=\'{{"id":"x"}}\'')  # noqa: S608
    (mid,) = con.execute("SELECT id FROM missions").fetchone()
    con.commit()
    con.close()

    def keys(obj) -> set[str]:
        if isinstance(obj, dict):
            return set(obj) | {k for v in obj.values() for k in keys(v)}
        if isinstance(obj, list):
            return {k for v in obj for k in keys(v)}
        return set()

    got = missions.get_mission(mid, path=v45)
    runs = missions.step_runs(mid, path=v45) if hasattr(missions, "step_runs") else []
    budget = missions.budget(mid, path=v45)
    for obj in (got, runs, budget):
        assert not {k for k in keys(obj) if k.endswith("_msg")}
    (obj,) = got["objectives"]
    assert obj["observed"] == {"note": "not yet"}  # the evidence document is untouched
