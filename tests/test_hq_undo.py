"""Undo of an action HQ ran itself (#2768, #2494 N1).

Pinned here: a done act with an exact inverse offers Undo; Undo is the Commander's own tap on the
inverse (staged and confirmed through the catalog, the same route), recorded on both entries (the
act reads undone only once its inverse settled done), and runs once; a rename someone changed again
since, even between the check and the staging, is not undone; a card the Commander tapped, a failed
act and an act with no inverse offer none; HQ can never call the route.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import time

from agent_sessions import asgi_call, ask_operations, ask_store, ask_undo, hq_authority, projects
from test_ask_operations import (  # noqa: F401 — fixtures are used by name
    _confirm,
    _project,
    _propose_project,
    _result,
    ai,
    answer,
    app,
    call,
    calls,
    live,
)
from test_hq_authority import _operator, _set


def _cards(a, cid) -> list[dict]:
    return [p for t in a.get(cid)["turns"] for p in t["proposals"]]


def _undo(a, aid):
    return a.c.post(f"/api/ask/proposals/{aid}/undo", json={}, headers=a.hdr)


def _settled(a, cid, n: int, timeout: float = 10.0) -> list[dict]:
    end = time.monotonic() + timeout
    while True:
        cards = _cards(a, cid)
        if (len(cards) >= n and all(c["state"] != "deciding" for c in cards)) or (
            time.monotonic() > end
        ):
            return cards
        time.sleep(0.05)


def _undone(a, cid, timeout: float = 10.0) -> list[dict]:
    """The cards once the act reads undone (written after its inverse settled done)."""
    end = time.monotonic() + timeout
    while True:
        cards = _settled(a, cid, 2)
        if cards[0].get("undone") or time.monotonic() > end:
            return cards
        time.sleep(0.05)


def _console() -> None:
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "console"})


def _renamed_by_hq(a, ai) -> tuple[str, str, dict]:
    _console()
    pid = _project(a, "scratch")
    cid, got = _propose_project(a, ai, "rename", name="tidy")
    assert _result(got["script"])["ran"] == "done"
    assert projects.load()[pid].name == "tidy"
    (card,) = _cards(a, cid)
    return pid, cid, card


def test_an_act_with_an_inverse_offers_undo_and_undo_runs_it_once(live, ai):
    pid, cid, card = _renamed_by_hq(live, ai)
    assert card["decided_by"] == "hq" and card["can_undo"] is True and card["line"] is True
    r = _undo(live, card["action_id"])
    assert r.status_code == 202, r.text
    original, inverse = _undone(live, cid)
    assert projects.load()[pid].name == "scratch"
    assert original["undone"] is True and "can_undo" not in original
    assert inverse["undo_of"] is True and inverse["state"] == "done" and inverse["line"] is True
    assert "decided_by" not in inverse  # the Commander's tap, not HQ's
    entries = {e["id"]: e for e in ask_store.read_proposals(cid)}
    assert entries[card["action_id"]]["undone_by"] == inverse["action_id"]
    assert entries[inverse["action_id"]]["undo_of"] == card["action_id"]
    # A second Undo runs nothing.
    again = _undo(live, card["action_id"])
    assert again.status_code == 409 and len(_cards(live, cid)) == 2
    assert projects.load()[pid].name == "scratch"


def test_a_rename_changed_again_since_is_not_undone(live, ai):
    pid, cid, card = _renamed_by_hq(live, ai)
    r = live.c.patch(f"/api/projects/{pid}", json={"name": "mine"}, headers=live.hdr)
    assert r.status_code == 200, r.text
    r = _undo(live, card["action_id"])
    assert r.status_code == 409 and r.json()["detail"] == ask_undo.CHANGED_SINCE
    assert projects.load()[pid].name == "mine" and len(_cards(live, cid)) == 1


def test_an_advanced_act_keeps_its_card_and_offers_no_undo(live, ai):
    _set("standard")
    _project(live, "scratch")
    cid, got = _propose_project(live, ai, "rename", name="tidy")
    assert _result(got["script"])["ran"] == "done"
    (card,) = _cards(live, cid)
    assert card["decided_by"] == "hq" and "line" not in card and "can_undo" not in card
    assert _undo(live, card["action_id"]).status_code == 422


def test_a_tapped_card_offers_no_undo(live, ai):
    _set("ask_first")
    pid = _project(live, "scratch")
    cid, _got = _propose_project(live, ai, "rename", name="tidy")
    (card,) = _cards(live, cid)
    assert _confirm(live, card["action_id"]).status_code == 202
    (card,) = _settled(live, cid, 1)
    assert card["state"] == "done" and "can_undo" not in card
    assert _undo(live, card["action_id"]).status_code == 422
    assert projects.load()[pid].name == "tidy"


def test_hq_can_never_undo(live, ai):
    _pid, cid, card = _renamed_by_hq(live, ai)
    r = asyncio.run(
        asgi_call.call(
            live.app, _operator(live), "POST", f"/api/ask/proposals/{card['action_id']}/undo", {}
        )
    )
    assert r.status == 403 and len(_cards(live, cid)) == 1


def test_only_a_done_act_with_an_exact_inverse_offers_undo():
    row = {"kind": "operation", "decided_by": "hq", "state": "done", "op": "project.rename",
           "facts": {"name": "scratch"}, "fields": {"name": "tidy"},
           "act_mode": "console"}  # fmt: skip
    assert ask_undo.offers(row)
    assert not ask_undo.offers({**row, "act_mode": None})  # an Advanced act keeps its card
    assert not ask_undo.offers({**row, "state": "failed"})
    assert not ask_undo.offers({**row, "decided_by": None})
    assert not ask_undo.offers({**row, "undone_by": "x"})
    assert not ask_undo.offers({**row, "undo_of": "x"})
    assert not ask_undo.offers({**row, "facts": {}})  # no old name to go back to
    assert not ask_undo.offers({**row, "op": "project.delete"})
    assert not ask_undo.offers({**row, "op": "session.review"})
    # Every inverse is a catalog entry.
    from agent_sessions import ask_operations

    for op, (inv, _f) in ask_undo.INVERSE.items():
        assert op in ask_operations.CATALOG and inv in ask_operations.CATALOG, op
    assert hq_authority.view()["mode"] in hq_authority.MODES


def test_a_change_between_the_check_and_the_staging_is_never_overwritten(live, ai, monkeypatch):
    """Hermes on #2778: the inverse is bound to its own staging read, which is checked too."""
    pid, cid, card = _renamed_by_hq(live, ai)
    real = ask_operations.stage

    async def edited_first(**kw):
        await asyncio.to_thread(projects.update, pid, name="mine")
        return await real(**kw)

    monkeypatch.setattr(ask_operations, "stage", edited_first)
    r = _undo(live, card["action_id"])
    assert r.status_code == 409 and r.json()["detail"] == ask_undo.CHANGED_SINCE
    assert projects.load()[pid].name == "mine"
    original, inverse = _settled(live, cid, 2)
    assert inverse["state"] == "stale" and inverse["undo_of"] is True
    assert "undone" not in original and original["can_undo"] is True


def test_an_inverse_that_did_not_run_leaves_the_act_not_undone(live, ai, monkeypatch):
    """Hermes on #2778: an act reads undone only once its inverse settled done."""
    pid, cid, card = _renamed_by_hq(live, ai)
    real = ask_operations.decide_locked

    async def edited_before_the_run(*a, **kw):
        await asyncio.to_thread(projects.update, pid, name="mine")
        return await real(*a, **kw)

    monkeypatch.setattr(ask_operations, "decide_locked", edited_before_the_run)
    assert _undo(live, card["action_id"]).status_code == 202
    original, inverse = _settled(live, cid, 2)
    assert inverse["state"] == "stale", inverse
    assert projects.load()[pid].name == "mine"
    assert "undone" not in original and original["can_undo"] is True
    assert "undone_by" not in ask_store.read_proposals(cid)[0]
    # Its Undo is still offered, and still refuses to overwrite the later change.
    again = _undo(live, card["action_id"])
    assert again.status_code == 409 and again.json()["detail"] == ask_undo.CHANGED_SINCE


def _edited_at_the_write(monkeypatch, pid, **edit):
    """An operator's edit that lands after Undo's last read, right before the store's write."""
    real = projects.update

    def update(target, **kw):
        if kw.get("expect_name") is not None or kw.get("expect_color") is not None:
            real(target, **edit)
        return real(target, **kw)

    monkeypatch.setattr(projects, "update", update)


def test_a_rename_landing_at_the_write_wins_over_undo(live, ai, monkeypatch):
    """Hermes on #2778 (10097): the inverse carries the name it expects, compared under the
    project store's lock, so an edit after every read is never overwritten."""
    pid, cid, card = _renamed_by_hq(live, ai)
    _edited_at_the_write(monkeypatch, pid, name="mine")
    assert _undo(live, card["action_id"]).status_code == 202
    original, inverse = _settled(live, cid, 2)
    assert inverse["state"] != "done", inverse
    assert projects.load()[pid].name == "mine"
    assert "undone" not in original and original["can_undo"] is True


def test_a_colour_landing_at_the_write_wins_over_undo(live, ai, monkeypatch):
    _console()
    pid = _project(live, "scratch")
    cid, got = _propose_project(live, ai, "color", color="#336699")
    assert _result(got["script"])["ran"] == "done"
    assert projects.load()[pid].color == "#336699"
    (card,) = _cards(live, cid)
    assert card["can_undo"] is True
    _edited_at_the_write(monkeypatch, pid, color="#aa0000")
    assert _undo(live, card["action_id"]).status_code == 202
    original, inverse = _settled(live, cid, 2)
    assert inverse["state"] != "done", inverse
    assert projects.load()[pid].color == "#aa0000"
    assert "undone" not in original and original["can_undo"] is True


def test_the_project_route_refuses_a_stale_name_or_colour_and_writes_nothing(live):
    pid = _project(live, "scratch")
    url = f"/api/projects/{pid}"
    r = live.c.patch(url, json={"name": "x", "if_name": "other"}, headers=live.hdr)
    assert r.status_code == 409 and projects.load()[pid].name == "scratch"
    r = live.c.patch(url, json={"color": "#336699", "if_color": "#000000"}, headers=live.hdr)
    assert r.status_code == 409 and projects.load()[pid].color == ""
    ok = {"name": "x", "if_name": "scratch", "if_color": ""}
    r = live.c.patch(url, json=ok, headers=live.hdr)
    assert r.status_code == 200 and projects.load()[pid].name == "x"


def test_a_session_rename_offers_no_undo():
    row = {"kind": "operation", "decided_by": "hq", "state": "done", "op": "session.rename",
           "facts": {"title": "old"}, "fields": {"title": "new"},
           "act_mode": "console"}  # fmt: skip
    assert not ask_undo.offers(row)
