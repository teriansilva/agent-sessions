"""HQ reads ONE session's card by key, not from a walk of every engine (#2788)."""

from __future__ import annotations

import asyncio
from dataclasses import replace

import pytest

from agent_sessions import ask_orchestrator as ask
from agent_sessions import engines, lineage, metadata
from test_ask_carry_batch import fleet  # noqa: F401 — the fixture: 12 sessions, counted reads


def _turn(*keys):
    turn = ask._Turn(
        cid="this", turn_id="new", question="status", working_keys=set(), progress=lambda *_: None
    )
    turn.keys.update(keys)
    return turn


def _catalog_card(key):
    """What the whole catalog holds for ``key`` (a fresh turn, so a fresh walk)."""
    return next((c for c in asyncio.run(_turn().catalog()) if c["id"] == key), None)


def test_a_card_by_key_is_the_catalogs_card_and_walks_nothing(fleet):  # noqa: F811
    rows, counts = fleet
    key = list(rows)[3]
    card = asyncio.run(_turn(key).card(key))
    assert counts == {rows[key].uuid: 1}  # one lookup, no walk
    assert card == _catalog_card(key)
    assert card["title"] == "task 3"


def test_a_loaded_catalog_answers_without_a_lookup(fleet):  # noqa: F811
    rows, counts = fleet
    key = list(rows)[0]
    turn = _turn(key)
    cards = asyncio.run(turn.catalog())
    counts.clear()
    assert asyncio.run(turn.card(key)) == next(c for c in cards if c["id"] == key)
    assert not counts


@pytest.mark.parametrize("why", ["archived", "outside", "excluded_folder", "review_excluded"])
def test_a_session_the_catalog_leaves_out_is_left_out(fleet, monkeypatch, tmp_path, why):  # noqa: F811
    rows, counts = fleet
    key = list(rows)[5]
    if why == "archived":
        rows[key] = replace(rows[key], archived=True)
    elif why == "outside":
        rows[key] = replace(rows[key], cwd=str(tmp_path))
    elif why == "excluded_folder":
        rows[key] = replace(rows[key], cwd=str(tmp_path / "work" / "hidden"))
    else:
        index = {key: metadata.SessionMeta(review_excluded=True)}
        monkeypatch.setattr(metadata, "load_checked", lambda **_: (index, {}, {}))
    assert asyncio.run(_turn(key).card(key)) is None
    assert _catalog_card(key) is None


def test_a_child_of_an_active_parent_is_left_out_as_the_catalog_does(fleet, monkeypatch):  # noqa: F811
    rows, counts = fleet
    child, parent, *_ = rows
    monkeypatch.setattr(lineage, "links_snapshot", lambda: {child: {"parent": parent}})
    assert asyncio.run(_turn(child).card(child)) is None
    assert _catalog_card(child) is None
    # The parent itself is a main session: read by key, no walk.
    counts.clear()
    assert asyncio.run(_turn(parent).card(parent)) == _catalog_card(parent)


@pytest.mark.parametrize("cause", ["unsupported", "error", "missing"])
def test_the_catalog_answers_when_the_lookup_cannot(fleet, monkeypatch, cause):  # noqa: F811
    rows, counts = fleet
    key = list(rows)[2]
    provider = engines.get("claude")

    def lookup(_native):
        if cause == "error":
            raise OSError("unreadable")
        return None

    monkeypatch.setattr(provider, "lookup", None if cause == "unsupported" else lookup)
    turn = _turn(key)
    card = asyncio.run(turn.card(key))
    assert card is not None and card["id"] == key
    assert counts["scan"] == 1  # the one full walk, kept for the rest of the turn
    assert asyncio.run(turn.card(key)) == card
    assert counts["scan"] == 1


def test_session_status_reads_its_session_by_key(fleet, monkeypatch):  # noqa: F811
    rows, counts = fleet
    key = list(rows)[4]
    monkeypatch.setattr(ask, "_session_facts", lambda k: ("$ ok", None))
    monkeypatch.setattr(ask, "_live_decision", lambda k: None)

    async def structured(turn, k):
        return {}

    monkeypatch.setattr(ask, "_structured_status", structured)
    out, meta = asyncio.run(ask._session_status(_turn(key), {"key": key}))
    assert out["key"] == key and out["title"] == "task 4"
    assert meta["keys"] == [key]
    assert counts["scan"] == 0


def test_a_child_whose_parent_is_gone_is_a_main_session_in_both(fleet, monkeypatch):  # noqa: F811
    rows, counts = fleet
    child = list(rows)[7]
    gone = "claude:00000000-0000-4000-8000-000000000000"
    monkeypatch.setattr(lineage, "links_snapshot", lambda: {child: {"parent": gone}})
    card = asyncio.run(_turn(child).card(child))
    assert card is not None and card == _catalog_card(child)


def test_unreadable_lineage_shows_nothing_in_both(fleet, monkeypatch):  # noqa: F811
    rows, _ = fleet
    key = list(rows)[1]
    monkeypatch.setattr(lineage, "links_snapshot", lambda: None)
    assert asyncio.run(_turn(key).card(key)) is None
    assert _catalog_card(key) is None


def test_unreadable_metadata_raises_in_both(fleet, monkeypatch):  # noqa: F811
    rows, _ = fleet
    key = list(rows)[1]

    def broken(**_):
        raise metadata.MetadataUnreadable("unreadable")

    monkeypatch.setattr(metadata, "load_checked", broken)
    with pytest.raises(metadata.MetadataUnreadable):
        asyncio.run(_turn(key).card(key))
    with pytest.raises(metadata.MetadataUnreadable):
        _catalog_card(key)


def test_many_misses_walk_every_engine_once(fleet, monkeypatch):  # noqa: F811
    rows, counts = fleet
    monkeypatch.setattr(engines.get("claude"), "lookup", lambda _native: None)
    keys = list(rows)[:5]
    turn = _turn(*keys)
    for key in keys:
        assert asyncio.run(turn.card(key))["id"] == key
    assert counts["scan"] == 1
