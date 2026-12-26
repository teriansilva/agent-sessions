"""One current, in-scope batch for the sessions an HQ turn has already found or drives."""

from __future__ import annotations

import asyncio
import json
import uuid
from collections import Counter
from dataclasses import replace

import pytest

from agent_sessions import ask_orchestrator as ask
from agent_sessions import engines, lineage, metadata, prefs, pulse_chat, scanner, session_driver
from agent_sessions.engines import registry


@pytest.fixture
def fleet(tmp_path, monkeypatch):
    root = tmp_path / "work"
    (root / "hidden").mkdir(parents=True)
    monkeypatch.setenv("AGENT_SESSIONS_FS_ROOT", str(tmp_path))
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(tmp_path / "prefs.json"))
    prefs.set_project_roots([str(root)])
    prefs.set_folder_exclusions([str(root / "hidden")])
    provider = engines.get("claude")
    rows = {}
    counts = Counter()
    for i in range(12):
        row = scanner.Session("claude", str(uuid.uuid4()), str(root), i, f"task {i}", False)
        rows[engines.session_key(row)] = row

    def lookup(native):
        counts[native] += 1
        return rows.get(f"claude:{native}")

    def scan():
        counts["scan"] += 1
        return list(rows.values())

    monkeypatch.setattr(provider, "lookup", lookup)
    monkeypatch.setattr(registry, "present_providers", lambda: [provider])
    monkeypatch.setattr(engines, "scan_all", scan)
    monkeypatch.setattr(session_driver, "records", lambda: {})
    return rows, counts


def _carry(*keys, working=()):
    turn = ask._Turn(
        cid="this",
        turn_id="new",
        question="status",
        working_keys=set(working),
        progress=lambda *_: None,
    )
    history = [{"type": "assistant", "turn_id": "old", "matches": [{"id": k} for k in keys]}]
    asyncio.run(ask._carry_sessions(turn, history))
    return turn


def test_named_and_driven_share_fresh_lookups_but_never_fill_the_full_catalog(fleet, monkeypatch):
    rows, counts = fleet
    a, b, other, *_ = rows
    monkeypatch.setattr(
        session_driver,
        "records",
        lambda: {
            a: {"who": session_driver.HQ, "cid": "this"},
            b: {"who": session_driver.HQ, "cid": "this"},
            other: {"who": session_driver.HQ, "cid": "another"},
        },
    )
    phys = "claude:new-" + str(uuid.uuid4())
    index = {phys: metadata.SessionMeta(title="current")}
    monkeypatch.setattr(metadata, "load_checked", lambda **_: (index, {phys: a}, {}))
    turn = _carry(a, a, working=[phys])
    assert [s["key"] for s in turn.known_sessions] == [a, b]
    assert all(s["driven"] for s in turn.known_sessions)
    assert turn.known_sessions[0]["title"] == "current"
    assert turn.known_sessions[0]["state"] == "in_flight"
    assert counts == {rows[a].uuid: 1, rows[b].uuid: 1}
    assert len(asyncio.run(turn.catalog())) == len(rows)
    assert counts["scan"] == 1
    index[phys].title = "renamed"
    assert _carry(a).known_sessions[0]["title"] == "renamed"


def test_archive_exclusion_scope_and_parent_presence_match_a_full_walk(
    fleet, monkeypatch, tmp_path
):
    rows, counts = fleet
    a, b, c, d, child, parent, *_ = rows
    rows[a] = replace(rows[a], archived=True)
    rows[b] = replace(rows[b], cwd=str(tmp_path))
    rows[c] = replace(rows[c], cwd=str(tmp_path / "work" / "hidden"))
    index = {k: metadata.SessionMeta(review_excluded=True) for k in (d, parent)}
    monkeypatch.setattr(metadata, "load_checked", lambda **_: (index, {}, {}))
    monkeypatch.setattr(lineage, "links_snapshot", lambda: {child: {"parent": parent}})
    keys = [a, b, c, d, child]
    turn = _carry(*keys)
    assert not turn.keys
    assert counts["scan"] == 0 and counts[rows[parent].uuid] == 1
    assert {c["id"] for c in asyncio.run(turn.catalog())} & set(keys) == turn.keys
    index[parent].archived = True
    assert _carry(*keys).keys == {child}


@pytest.mark.parametrize("cause", ["many", "missing", "unsupported", "invalid", "error"])
def test_one_complete_fallback_is_shared_with_subsequent_tools(fleet, monkeypatch, cause):
    rows, counts = fleet
    keys = list(rows)
    provider = engines.get("claude")
    if cause == "many":
        monkeypatch.setattr(
            session_driver,
            "records",
            lambda: {k: {"who": session_driver.HQ, "cid": "this"} for k in keys},
        )
    else:
        keys = keys[:2]

        def lookup(_native):
            if cause == "error":
                raise OSError()
            return None if cause == "missing" else rows[keys[1]]

        monkeypatch.setattr(provider, "lookup", None if cause == "unsupported" else lookup)
    turn = _carry(*keys)
    assert [s["key"] for s in turn.known_sessions] == keys[: ask.KNOWN_SESSIONS_MAX]
    assert len(asyncio.run(turn.catalog())) == len(rows)
    assert counts == {"scan": 1}


@pytest.mark.parametrize("many", [False, True])
def test_unreadable_evidence_carries_nothing(fleet, monkeypatch, many):
    rows, _ = fleet
    keys = list(rows) if many else list(rows)[:1]

    def broken(**kwargs):
        raise metadata.MetadataUnreadable("unreadable")

    with monkeypatch.context() as mp:
        mp.setattr(metadata, "load_checked", broken)
        assert not _carry(*keys).keys
    monkeypatch.setattr(lineage, "links_snapshot", lambda: None)
    assert not _carry(*keys).keys
    assert pulse_chat.known_cards(set(keys), working_keys=set()) == []


def test_real_sidecar_decodes_only_selected_rows_and_their_physical_aliases(
    fleet, monkeypatch, tmp_path
):
    rows, _ = fleet
    a, b, parent, *_ = rows
    path = tmp_path / "sidecar.json"
    monkeypatch.setenv("AGENT_SESSIONS_METADATA", str(path))
    phys = "claude:new-" + str(uuid.uuid4())
    data = {k: {"title": "irrelevant"} for k in rows}
    del data[a]
    data[b.split(":")[1]] = {"title": "legacy"}
    data[phys] = {"title": "via alias"}
    data["__aliases__"] = {phys: a}
    path.write_text(json.dumps(data))
    original = metadata._index_from_raw
    decoded = []

    def record(raw, **kwargs):
        decoded.append(set(raw))
        return original(raw, **kwargs)

    monkeypatch.setattr(metadata, "_index_from_raw", record)
    known = _carry(a, b).known_sessions
    assert [s["title"] for s in known] == ["via alias", "legacy"]
    assert decoded == [{phys, b}]
    monkeypatch.setattr(lineage, "links_snapshot", lambda: {b: {"parent": parent}})
    data[parent] = {"archived": "unknown"}
    data[phys] = "unknown"
    path.write_text(json.dumps(data))
    assert not _carry(a, b).keys
    assert decoded[-1] == {phys, b, parent}
    assert metadata.load_checked()[0].keys() >= set(rows) - {a}


def test_long_history_reads_recent_names_only_unless_an_older_key_must_fill_a_gap(
    fleet, monkeypatch
):
    monkeypatch.setattr(ask, "KNOWN_SESSIONS_MAX", 5)
    rows, counts = fleet
    keys = list(rows)
    turn = _carry(*keys)
    assert [s["key"] for s in turn.known_sessions] == keys[:5]
    assert counts["scan"] == 0 and sum(counts.values()) == 5
    rows[keys[0]] = replace(rows[keys[0]], archived=True)
    turn = _carry(*keys)
    assert [s["key"] for s in turn.known_sessions] == keys[1:6]
    assert counts["scan"] == 1
