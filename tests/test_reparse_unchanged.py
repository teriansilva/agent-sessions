"""An unchanged sidecar or ledger is read on every call but parsed once (#2821)."""

import json
import os

import pytest

from agent_sessions import metadata
from agent_sessions import orchestrator_ledger as ledger


@pytest.fixture
def sidecar(tmp_path, monkeypatch):
    p = tmp_path / "metadata.json"
    monkeypatch.setenv("AGENT_SESSIONS_METADATA", str(p))
    metadata.invalidate_raw_cache()
    p.write_text(json.dumps({"claude:a": {"title": "one", "archived": True}}))
    yield p
    metadata.invalidate_raw_cache()


@pytest.fixture
def parses(monkeypatch):
    """How often JSON is parsed by either module."""
    seen = []
    real = json.loads
    monkeypatch.setattr(json, "loads", lambda s, *a, **k: (seen.append(s), real(s, *a, **k))[1])
    return seen


def test_strict_reads_of_an_unchanged_sidecar_parse_once(sidecar, parses):
    for _ in range(3):
        index, _, overrides = metadata.load_checked()
        assert index["claude:a"].title == "one" and overrides == {"claude:a": "archived"}
        assert metadata.archive_override_under_lock("claude:a") == "archived"
        with metadata.archive_state_held("claude:b", "claude:a") as state:
            assert state == "archived"
        with metadata.locked_index() as current:
            assert current()["claude:a"].archived is True
        assert metadata.load()["claude:a"].title == "one"
    assert len(parses) == 1


def test_an_edit_with_the_same_size_and_time_is_seen_by_strict_reads(sidecar):
    """The strict readers go by the bytes: a rewrite that keeps size and mtime cannot hide."""
    st = sidecar.stat()
    assert metadata.archive_override_under_lock("claude:a") == "archived"
    metadata.load_checked()
    body = sidecar.read_text().replace('"one"', '"two"').replace("claude:a", "claude:b")
    sidecar.write_text(body)
    os.utime(sidecar, ns=(st.st_atime_ns, st.st_mtime_ns))
    assert sidecar.stat().st_size == st.st_size
    index, _, overrides = metadata.load_checked()
    assert set(index) == {"claude:b"} and index["claude:b"].title == "two"
    assert overrides == {"claude:b": "archived"}
    assert metadata.archive_override_under_lock("claude:a") == "unset"


def test_damage_after_a_good_read_is_still_refused(sidecar):
    metadata.load_checked()
    good = sidecar.read_text()
    sidecar.write_text(good[:-1])
    for _ in range(2):
        with pytest.raises(metadata.MetadataUnreadable):
            metadata.load_checked()
        assert metadata.archive_override_under_lock("claude:a") == "unreadable"
    sidecar.write_text(good)
    assert metadata.archive_override_under_lock("claude:a") == "archived"


def test_a_caller_changing_its_rows_changes_nobody_elses(sidecar):
    mine = metadata.load()
    mine["claude:a"].title = "changed"
    del mine["claude:a"]
    assert metadata.load()["claude:a"].title == "one"
    assert metadata.load_checked()[0]["claude:a"].title == "one"


def test_patch_is_seen_at_once(sidecar):
    metadata.load_checked()
    metadata.patch("claude:a", title="new", archived=False)
    assert metadata.load()["claude:a"].title == "new"
    assert metadata.load_checked()[2] == {"claude:a": "active"}


def test_a_legacy_key_follows_the_roster_not_the_cache(sidecar, monkeypatch):
    bare = "0f1e2d3c-0000-4000-8000-000000000001"
    sidecar.write_text(json.dumps({bare: {"title": "old"}}))
    monkeypatch.setattr(metadata, "_legacy_bare_engine", lambda: None)
    assert set(metadata.load_checked()[0]) == {bare}
    monkeypatch.undo()
    monkeypatch.setenv("AGENT_SESSIONS_METADATA", str(sidecar))
    assert set(metadata.load_checked()[0]) == {f"claude:{bare}"}


def _line(**rec):
    return json.dumps(rec) + "\n"


def test_an_append_parses_only_its_own_line(tmp_path, parses):
    p = tmp_path / "ledger.jsonl"
    p.write_text(_line(id="a", state="proposed", ts=1) + _line(id="b", state="proposed", ts=2))
    ledger.latest_by_id(p)
    parses.clear()
    ledger.append({"id": "a", "state": "claimed"}, p)
    latest = ledger.latest_by_id(p)
    assert (latest["a"]["state"], latest["b"]["state"]) == ("claimed", "proposed")
    assert ledger.lookup("a", p)[1]["state"] == "claimed"
    assert ledger.live_actions(p) and len(parses) == 1


def test_a_torn_last_line_counts_once_it_is_complete(tmp_path):
    p = tmp_path / "ledger.jsonl"
    whole = _line(id="a", state="proposed", ts=1) + _line(id="b", state="delivered", ts=2)
    p.write_text(whole[:-10])
    assert set(ledger.latest_by_id(p)) == {"a"}
    p.write_text(whole)
    assert set(ledger.latest_by_id(p)) == {"a", "b"}


def test_a_rewritten_ledger_is_parsed_afresh(tmp_path):
    p = tmp_path / "ledger.jsonl"
    p.write_text(_line(id="a", state="proposed", ts=1) + _line(id="b", state="proposed", ts=2))
    ledger.latest_by_id(p)
    p.write_text(_line(id="b", state="expired", ts=3))
    assert {k: v["state"] for k, v in ledger.latest_by_id(p).items()} == {"b": "expired"}


def test_a_caller_changing_a_record_changes_nobody_elses(tmp_path):
    p = tmp_path / "ledger.jsonl"
    p.write_text(_line(id="a", state="proposed", ts=1))
    ledger.latest_by_id(p)["a"]["state"] = "hacked"
    ledger.read_all(p)[0]["state"] = "hacked"
    ledger.lookup("a", p)[1]["state"] = "hacked"
    assert ledger.latest_by_id(p)["a"]["state"] == "proposed"


def test_an_unreadable_ledger_is_never_answered_from_memory(tmp_path):
    p = tmp_path / "ledger.jsonl"
    p.write_text(_line(id="a", state="proposed", ts=1))
    assert ledger.lookup("a", p)[0] == "found"
    p.unlink()
    p.mkdir()
    assert ledger.lookup("a", p) == ("unreadable", None)
    assert ledger.latest_by_id_checked(p) == ("unreadable", {})
