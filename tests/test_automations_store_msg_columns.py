"""`automations.db` v10 (#2614 L2 T2): the message columns beside the stored English sentences.

Built and checked against a fixture at the PREVIOUS schema (v9) holding rows in every table that
gains a column; the store path is the conftest sandbox, never a live store. Pins:

* the v9 → v10 step only adds nullable ``*_msg`` columns: every old value reads back unchanged and
  every new column is NULL;
* `rollback_schema(9)` changes ``user_version`` and nothing else, after which a v9 build's own
  writes (named columns) work on the file, and opening it with this build again converges;
* a fresh store has exactly the columns an upgraded one has;
* every ``INSERT`` into a converted table names its columns (what keeps a rolled-back build safe);
* no reader puts a ``*_msg`` into what it returns: a message never reaches a run record, a scope,
  HQ or a response unless a later conversion renders it on purpose.
"""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path

import pytest

from agent_sessions import automations_store as store
from agent_sessions import cli, webhooks

SRC = Path(store.__file__).resolve().parent
TABLES = sorted({t for t, _ in store.MSG_COLUMNS})
NOW = 1_800_000_000.0


def _v9_fixture(p: Path) -> None:
    """The v9 schema exactly as a v9 build leaves it (its base DDL plus its ladder to 9), with a
    row in every table v10 touches, written the way a v9 build writes them."""
    p.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(p, isolation_level=None)
    try:
        for stmt in store._SCHEMA.split(";"):
            if stmt.strip():
                con.execute(stmt)
        for v in range(1, 9):
            store._MIGRATIONS[v](con)
        con.execute(
            "INSERT INTO automations (id, name, config, pins, revision, paused, paused_reason, "
            "needs_reapproval, reapproval_reason, check_note, created_at, updated_at) "
            "VALUES ('a1', 'Nightly', '{}', '{}', 3, 1, 'paused: the folder is gone', 1, "
            "'its folder changed', 'the template has no secrets', ?, ?)",
            (NOW, NOW),
        )
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, state, outcome, reason, "
            "scope, created_at) VALUES ('r1', 'a1', 'schedule', 'done', 'refused', "
            "'refused: the folder is outside your roots', '{}', ?)",
            (NOW,),
        )
        con.execute(
            "INSERT INTO automation_run_steps (run_id, seq, at, step, detail) "
            "VALUES ('r1', 1, ?, 'refused', 'the folder is outside your roots')",
            (NOW,),
        )
        con.execute(
            "INSERT INTO webhooks (id, name, last_event, last_note, created_at, updated_at) "
            "VALUES ('w1', 'Forge', 'push', 'unsigned: no signature header', ?, ?)",
            (NOW, NOW),
        )
        con.execute("PRAGMA user_version=9")
    finally:
        con.close()


def _contents(p: Path) -> dict[str, list[tuple]]:
    """Every row of every table, by column NAME, without the v10 columns."""
    con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        new = {(t, c) for t, c in store.MSG_COLUMNS}
        out: dict[str, list[tuple]] = {}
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


def _columns(p: Path) -> dict[str, list[tuple]]:
    con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    try:
        return {
            t: [tuple(r) for r in con.execute(f"PRAGMA table_info({t})")]  # noqa: S608
            for t in TABLES
        }
    finally:
        con.close()


def _version(p: Path) -> int:
    con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    try:
        return int(con.execute("PRAGMA user_version").fetchone()[0])
    finally:
        con.close()


@pytest.fixture
def v9() -> Path:
    p = store.db_path()
    store.reset_schema_cache_for_test()
    _v9_fixture(p)
    return p


def test_v10_only_adds_nullable_message_columns(v9):
    before = _contents(v9)
    assert store.get("a1")["paused_reason"] == "paused: the folder is gone"  # opens → migrates
    assert _version(v9) == store.SCHEMA_VERSION
    assert _contents(v9) == {**before, "automation_saves": []}  # v11's table (#3033), empty
    con = sqlite3.connect(v9)
    try:
        for table, column in store.MSG_COLUMNS:
            info = {r[1]: r for r in con.execute(f"PRAGMA table_info({table})")}  # noqa: S608
            assert column in info, (table, column)
            _cid, _name, kind, notnull, default, _pk = info[column]
            assert (kind, notnull, default) == ("TEXT", 0, None)
            filled = f"SELECT COUNT(*) FROM {table} WHERE {column} IS NOT NULL"  # noqa: S608
            assert con.execute(filled).fetchone()[0] == 0
    finally:
        con.close()
    # The file as it was, beside it, before the step.
    assert len(list(v9.parent.glob("automations.db.bak-v9-*"))) == 1


def test_rollback_changes_only_the_version_and_an_old_build_runs_on_the_file(v9):
    store.get("a1")
    con = sqlite3.connect(v9)
    con.execute("UPDATE automation_runs SET reason_msg=? WHERE id='r1'", ('{"id":"x"}',))
    con.commit()
    con.close()
    before = _contents(v9)
    cols = _columns(v9)

    assert store.rollback_schema(9) == {"from": store.SCHEMA_VERSION, "to": 9}
    assert _version(v9) == 9
    assert _contents(v9) == before and _columns(v9) == cols  # nothing dropped, nothing copied
    assert len(list(v9.parent.glob("automations.db.bak-v*"))) == 1

    # A v9 build's own writes: every one names its columns, so the extra ones are invisible.
    con = sqlite3.connect(v9)
    con.execute(
        "INSERT INTO automation_run_steps (run_id, seq, at, step, detail) "
        "VALUES ('r1', 2, ?, 'note', 'written by the older build')",
        (NOW,),
    )
    con.execute("UPDATE automation_runs SET reason='rewritten by the older build' WHERE id='r1'")
    con.commit()
    con.close()

    # This build again: the idempotent step converges, nothing is added twice.
    store.reset_schema_cache_for_test()
    assert store.get("a1")["id"] == "a1"
    assert _version(v9) == store.SCHEMA_VERSION and _columns(v9) == cols
    run = store.get_run("r1")
    assert run["reason"] == "rewritten by the older build"
    assert [s["detail"] for s in run["steps"]][-1] == "written by the older build"


def test_rollback_refuses_what_it_cannot_do(v9):
    with pytest.raises(store.StoreError) as e:
        store.rollback_schema(5)
    assert e.value.status == 422
    with pytest.raises(store.StoreError) as e:  # still at 9: nothing to roll back
        store.rollback_schema(9)
    assert e.value.status == 409
    assert _version(v9) == 9


def test_the_cli_rolls_the_store_back(v9, capsys):
    store.get("a1")
    assert cli.main(["automations-schema", "rollback", "--to", "9"]) == 0
    assert f"schema {store.SCHEMA_VERSION} → 9" in capsys.readouterr().out
    assert _version(v9) == 9
    assert cli.main(["automations-schema", "rollback", "--to", "3"]) == 2


def test_a_fresh_store_has_the_columns_an_upgraded_one_has(v9, tmp_path, monkeypatch):
    store.get("a1")
    upgraded = _columns(v9)
    fresh = tmp_path / "fresh" / "automations.db"
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATIONS_DB", str(fresh))
    store.reset_schema_cache_for_test()
    assert store.list_all() == []
    assert _version(fresh) == store.SCHEMA_VERSION
    assert _columns(fresh) == upgraded


def test_every_insert_into_a_converted_table_names_its_columns():
    pattern = re.compile(
        r"INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(" + "|".join(TABLES) + r")\b(\s*\()?", re.IGNORECASE
    )
    seen = 0
    for path in SRC.rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        # String literals split across lines join into one statement.
        joined = re.sub(r'"\s*\n\s*(?:f)?"', "", text)
        for m in pattern.finditer(joined):
            seen += 1
            assert m.group(2), f"{path.name}: INSERT INTO {m.group(1)} without a column list"
    assert seen >= 4


def test_no_reader_returns_a_message_column(v9):
    store.get("a1")
    con = sqlite3.connect(v9)
    for table, column in store.MSG_COLUMNS:
        con.execute(f'UPDATE {table} SET {column}=\'{{"id":"consent.x"}}\'')  # noqa: S608
    con.commit()
    con.close()

    def keys(obj) -> set[str]:
        if isinstance(obj, dict):
            return set(obj) | {k for v in obj.values() for k in keys(v)}
        if isinstance(obj, list):
            return {k for v in obj for k in keys(v)}
        return set()

    row = store.get("a1")
    run = store.get_run("r1")
    hook = webhooks.get("w1", now=NOW)
    for got in (row, run, hook, store.list_all(), store.run_steps(["r1"], ("refused",))):
        assert not {k for k in keys(got) if k.endswith("_msg")}
    assert row["paused_reason"] == "paused: the folder is gone"
    assert row["reapproval_reason"] == "its folder changed"
    assert row["check_note"] == "the template has no secrets"
    assert run["reason"] == "refused: the folder is outside your roots"
    assert run["steps"][0]["detail"] == "the folder is outside your roots"
    assert hook["last_note"] == "unsigned: no signature header"
