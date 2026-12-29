"""Recurring work HQ sets up from the gallery, and its Undo (#2792 phase 2, epic #2494 P14).

Pinned here: in console mode (N1, the Commander's own approval in #2494 comment 164571) HQ sets a
gallery item up itself through the one installer, with no card and no tap; what it sets up
records HQ as its origin (`made_from.by`, from HQ's own request id, which no browser may send),
while the Commander's own setup records none; the line offers Undo, which is the Commander's tap
on the automation's own delete with its template, only while both are exactly as the setup left
them (the automation's revision and the template's ``updated_at`` recorded when the setup
finished, the template's checked again by the delete itself); an edit, a switch off or a pause
since, a template edit since, or an automation already gone, is "not undone" and deletes nothing,
while the hand-over and other bookkeeping are not changes; runs, project and folder stay; a
second Undo runs nothing; and no HQ tool can stage the Undo itself.

The installer runs against the real stores under ``tmp_path`` (`test_ask_workflows.world`); no
agent is ever started.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import time

import pytest

from agent_sessions import asgi_call, ask_operations, ask_orchestrator, ask_workflows, hq_authority
from agent_sessions import automations_store as astore
from agent_sessions import templates as tstore
from agent_sessions.workflows import install, store
from test_ask_operations import _result, live  # noqa: F401
from test_ask_orchestrator import ai, answer, app, call, calls  # noqa: F401
from test_ask_workflows import _cards, _installed_by_form, _propose_install, world  # noqa: F401


def _console() -> None:
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "console"})


def _undo(a, pid: str):
    return a.c.post(f"/api/ask/proposals/{pid}/undo", json={}, headers=a.hdr)


def _until(a, cid: str, ok, timeout: float = 15.0) -> list[dict]:
    end = time.monotonic() + timeout
    while True:
        cards = _cards(a, cid)
        if ok(cards) or time.monotonic() > end:
            return cards
        time.sleep(0.05)


def _set_up_by_hq(a, ai) -> tuple[str, dict, dict]:
    _console()
    cid, script = _propose_install(a, ai, run_now=False)
    (card,) = _until(a, cid, lambda cs: cs and cs[0]["state"] not in ("pending", "deciding"))
    assert card["state"] == "done", card
    wf = store.get(card["workflow"]["id"])
    return cid, card, wf


def test_hq_sets_an_item_up_itself_and_records_itself_as_its_origin(live, ai, world):
    cid, card, wf = _set_up_by_hq(live, ai)
    assert card["decided_by"] == "hq" and card["line"] is True and card["can_undo"] is True
    assert wf["request_id"].startswith(install.HQ_REQUEST_PREFIX) and wf["state"] == "ready"
    row = astore.get(wf["automation_id"])
    assert row["enabled"] and row["made_from"]["by"] == "hq"
    assert row["made_from"]["install"] == wf["id"]
    # The page reads it the same way: the list the "Set up by HQ" view filters.
    listed = live.c.get("/api/automations").json()
    rows = listed["automations"] if isinstance(listed, dict) else listed
    assert [r["id"] for r in rows if (r.get("made_from") or {}).get("by") == "hq"] == [row["id"]]
    assert world["spawned"] == []


def test_the_commanders_own_setup_records_no_hq_origin(live, world):
    made = _installed_by_form(live, run_now=False)
    assert "by" not in astore.get(made["automation_id"])["made_from"]


def test_a_browser_may_not_send_hqs_request_id(live, world):
    body = {
        "definition_id": "watch-a-price",
        "request_id": install.HQ_REQUEST_PREFIX + "0" * 24,
        "answers": {"targets": ["x"], "when": "daily 09:30"},
    }
    pv = live.c.post("/api/workflows/preview", json=body, headers=live.hdr)
    assert pv.status_code == 200, pv.text  # a preview writes nothing
    r = live.c.post(
        "/api/workflows",
        json={**body, "consent": True, "bound_digest": pv.json()["bound_digest"]},
        headers=live.hdr,
    )
    assert r.status_code == 422 and "reserved for HQ" in r.json()["detail"]
    assert store.list_installed() == [] and astore.list_all() == []


def test_undo_deletes_the_automation_and_its_template_and_keeps_the_rest(live, ai, world):
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    tid = astore.get(aid)["config"]["action"]["message"]["template_id"]
    r = _undo(live, card["action_id"])
    assert r.status_code == 202, r.text
    original, inverse = _until(live, cid, lambda cs: len(cs) == 2 and cs[0].get("undone"))
    assert original["undone"] is True and inverse["state"] == "done"
    assert (
        "Undone: the automation HQ set up is deleted, with its prompt template."
        in (inverse["summary"])
    )
    assert astore.list_all() == []
    with pytest.raises(tstore.TemplateNotFound):
        tstore.get_template(tid)
    # The folder and the project stay; so does the install log.
    assert os.path.isdir(wf["folder"]) and store.get(wf["id"])["state"] == "ready"
    again = _undo(live, card["action_id"])
    assert again.status_code == 409 and len(_cards(live, cid)) == 2


def test_a_setup_changed_since_is_not_undone(live, ai, world):
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    rev = astore.get(aid)["revision"]
    r = live.c.patch(
        f"/api/automations/{aid}", json={"revision": rev, "name": "Mine now"}, headers=live.hdr
    )
    assert r.status_code == 200, r.text
    r = _undo(live, card["action_id"])
    assert r.status_code == 409 and r.json()["detail"] == ask_workflows.UNDO_CHANGED
    assert astore.get(aid)["name"] == "Mine now" and len(_cards(live, cid)) == 1


def _template_of(aid: str) -> str:
    return astore.get(aid)["config"]["action"]["message"]["template_id"]


def test_a_template_edited_since_is_not_undone_and_both_stay(live, ai, world):
    # Hermes on #2800: the edit was made in the template's own editor, not the automation's.
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    tid = _template_of(aid)
    t = tstore.get_template(tid)
    body = {k: t[k] for k in tstore.EDITABLE_KEYS if k in t}
    r = live.c.patch(
        f"/api/templates/{tid}",
        json={**body, "name": "My own words", "expected_updated_at": t["updated_at"]},
        headers=live.hdr,
    )
    assert r.status_code == 200, r.text
    r = _undo(live, card["action_id"])
    assert r.status_code == 409 and r.json()["detail"] == ask_workflows.UNDO_CHANGED
    assert astore.get(aid)["enabled"] and tstore.get_template(tid)["name"] == "My own words"
    assert len(_cards(live, cid)) == 1


@pytest.mark.parametrize("verb", ["disable", "pause"])
def test_a_setup_switched_off_or_paused_since_is_not_undone(live, ai, world, verb):
    # Hermes on #2800: a switch is a change; the setup is kept as the Commander left it.
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    r = live.c.post(f"/api/automations/{aid}/{verb}", json={}, headers=live.hdr)
    assert r.status_code == 200, r.text
    r = _undo(live, card["action_id"])
    assert r.status_code == 409 and r.json()["detail"] == ask_workflows.UNDO_CHANGED
    row = astore.get(aid)
    assert (not row["enabled"]) if verb == "disable" else row["paused"]
    tstore.get_template(_template_of(aid))  # still there
    assert len(_cards(live, cid)) == 1


def test_the_hand_over_and_a_check_note_are_not_changes(live, ai, world):
    # Bookkeeping that is not an edit bumps no revision (`set_run_limit`, `set_made_from`,
    # `set_check_note`): the setup is still as HQ left it.
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    install.migrate_records()
    astore.set_check_note(aid, "the source could not be read")
    assert store.get(wf["id"])["migrated_at"] is not None
    r = _undo(live, card["action_id"])
    assert r.status_code == 202, r.text
    _until(live, cid, lambda cs: len(cs) == 2 and cs[0].get("undone"))
    assert astore.list_all() == []


def test_a_setup_recorded_before_its_left_state_was_kept_is_not_undone(live, ai, world):
    # No record of what the setup left (an install from before #2792's fix): unknown, so no.
    cid, card, wf = _set_up_by_hq(live, ai)
    assert install.left_as(wf["id"])["revision"] == astore.get(wf["automation_id"])["revision"]
    store.done(wf["id"], "enable", "")
    assert install.left_as(wf["id"]) is None
    r = _undo(live, card["action_id"])
    assert r.status_code == 409 and r.json()["detail"] == ask_workflows.UNDO_CHANGED
    assert astore.get(wf["automation_id"])["enabled"]


def test_a_template_edit_racing_the_undo_deletes_nothing(live, ai, world, monkeypatch):
    # Hermes on #2800 (review 10239): the edit lands after Undo's last facts check, right
    # before the delete. The automation and the template go together or not at all.
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    tid = _template_of(aid)
    real = asgi_call.call

    async def edit_first(app, operator, method, path, body, **kw):
        if method == "DELETE" and path == f"/api/automations/{aid}":
            t = tstore.get_template(tid)
            fields = {k: v for k, v in t.items() if k in tstore.EDITABLE_KEYS}
            tstore.update_template(tid, {**fields, "name": "Edited meanwhile"}, t["updated_at"])
        return await real(app, operator, method, path, body, **kw)

    monkeypatch.setattr(asgi_call, "call", edit_first)
    r = _undo(live, card["action_id"])
    assert r.status_code in (202, 409), r.text
    cards = _until(live, cid, lambda cs: len(cs) == 2 and cs[1]["state"] not in ("deciding",))
    assert not cards[0].get("undone") and cards[1]["state"] != "done", cards
    assert astore.get(aid)["enabled"] and tstore.get_template(tid)["name"] == "Edited meanwhile"


def test_the_delete_with_a_template_revision_is_one_effect(live, ai, world):
    # The route's own precondition: a template edited after the `template_revision` it was given
    # is a 409 that keeps both; at that revision both go.
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    tid = _template_of(aid)
    left = tstore.get_template(tid)["updated_at"]
    body = {k: v for k, v in tstore.get_template(tid).items() if k in tstore.EDITABLE_KEYS}
    edited = tstore.update_template(tid, {**body, "name": "Edited meanwhile"}, left)
    rev = astore.get(aid)["revision"]
    url = f"/api/automations/{aid}?revision={rev}&template=1&template_revision="
    r = live.c.delete(url + repr(left), headers=live.hdr)
    assert r.status_code == 409, r.text
    assert "nothing was deleted" in r.json()["detail"]
    assert (
        astore.get(aid)["revision"] == rev
        and tstore.get_template(tid)["name"] == "Edited meanwhile"
    )
    assert live.c.delete(url + "nan", headers=live.hdr).status_code == 422
    r = live.c.delete(url + repr(edited["updated_at"]), headers=live.hdr)
    assert r.status_code == 200 and r.json()["template"] == "deleted", r.text
    assert astore.list_all() == []
    with pytest.raises(tstore.TemplateNotFound):
        tstore.get_template(tid)


class _FailingCommit:
    """A connection whose next COMMIT fails, as a full disk would (Hermes on #2800, 10242)."""

    def __init__(self, con, armed: list[bool]):
        self._con, self._armed = con, armed

    def execute(self, sql, *args):
        if sql == "COMMIT" and self._armed and self._armed[0]:
            self._armed[0] = False
            raise sqlite3.OperationalError("disk I/O error")
        return self._con.execute(sql, *args)

    def __getattr__(self, name):
        return getattr(self._con, name)


def test_a_failed_commit_keeps_the_automation_and_its_template(live, ai, world, monkeypatch):
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    tid = _template_of(aid)
    armed = [False]
    real = astore._raw_connect
    monkeypatch.setattr(astore, "_raw_connect", lambda p: _FailingCommit(real(p), armed))
    rev = astore.get(aid)["revision"]
    at = tstore.get_template(tid)["updated_at"]
    armed[0] = True
    r = live.c.delete(
        f"/api/automations/{aid}?revision={rev}&template=1&template_revision={at!r}",
        headers=live.hdr,
    )
    assert r.status_code == 503 and "nothing was deleted" in r.json()["detail"], r.text
    assert armed == [False]  # the commit was the one that failed
    assert astore.get(aid)["enabled"] and tstore.get_template(tid)["updated_at"] == at


def test_a_stop_after_the_commit_leaves_an_unused_template_never_a_broken_automation(
    live, ai, world, monkeypatch
):
    # The other side of the boundary: the automation's delete is durable, the library write
    # fails (or the process stops). What is left is a template nothing sends.
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    tid = _template_of(aid)
    real_write = tstore._write

    def failing_write(path, records):
        if all(r["id"] != tid for r in records):
            raise OSError("no space left on device")
        return real_write(path, records)

    monkeypatch.setattr(tstore, "_write", failing_write)
    r = _undo(live, card["action_id"])
    assert r.status_code == 202, r.text
    cards = _until(live, cid, lambda cs: len(cs) == 2 and cs[1]["state"] != "deciding")
    assert "could not be written" in cards[1]["summary"], cards[1]
    assert astore.list_all() == []
    tstore.get_template(tid)  # still there, and no automation sends it


def test_a_setup_already_deleted_is_not_undone(live, ai, world):
    cid, card, wf = _set_up_by_hq(live, ai)
    aid = wf["automation_id"]
    rev = astore.get(aid)["revision"]
    assert (
        live.c.delete(f"/api/automations/{aid}?revision={rev}", headers=live.hdr).status_code == 200
    )
    r = _undo(live, card["action_id"])
    assert r.status_code == 409 and "no longer exists" in r.json()["detail"]
    assert len(_cards(live, cid)) == 1


def test_the_undo_deletes_only_at_the_revision_it_read_and_only_unchanged(monkeypatch):
    op = ask_operations.CATALOG[ask_workflows.UNDO_ID]
    assert op.run is not None and op.target == "automation" and op.risk == "destructive"
    assert hq_authority.class_of(ask_workflows.UNDO_ID) == "destructive"
    sent: list = []

    async def fake_call(app, operator, method, path, body, *, query="", **kw):
        sent.append((method, path, body, query))
        return asgi_call.Response(200, {"deleted": "a1", "template": "deleted"})

    monkeypatch.setattr(asgi_call, "call", fake_call)
    got = asyncio.run(
        op.run("c", "a1", {"wid": "w"}, {"revision": 7, "unchanged": True}, None, None)
    )
    assert got["state"] == ask_operations.DONE
    assert sent == [("DELETE", "/api/automations/a1", None, "revision=7&template=1")]
    sent.clear()
    left = {"revision": 7, "unchanged": True, "template_at": repr(1797801880.5581234)}
    asyncio.run(op.run("c", "a1", {"wid": "w"}, left, None, None))
    assert sent == [
        (
            "DELETE",
            "/api/automations/a1",
            None,
            "revision=7&template=1&template_revision=1797801880.5581234",
        )
    ]
    assert tstore.parse_fence("1797801880.5581234") == 1797801880.5581234
    sent.clear()
    changed = asyncio.run(
        op.run("c", "a1", {"wid": "w"}, {"revision": 7, "unchanged": False}, None, None)
    )
    assert changed["state"] == ask_operations.STALE and sent == []


def test_no_hq_tool_stages_the_undo():
    specs = json.dumps(ask_orchestrator.tool_specs())
    assert ask_workflows.UNDO_ID not in specs
    # The gallery tool stages exactly the install; nothing else of the group is reachable.
    assert ask_operations.actions("workflow") == ["install", "undo"]
