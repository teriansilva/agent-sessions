"""Follow-ups HQ leaves itself (#2792, epic #2494 P14, phase 1: one-shot follow-ups).

Pinned here: the store is strict (an unreadable or off-schema document reads as unknown, nothing
fires and every write is refused), bounded (open rows, text sizes, how far ahead, retention) and
never keeps a credential-shaped note; a look is claimed once per due time before its turn, ends
as the table in the issue says (one look closes it, HQ's own move stands, a stopped or failed
look leaves it open with no next look), and a claim nobody holds after a restart is interrupted,
never started again by itself; due rows go one at a time, oldest first, and a late one gets one
look; the look is a self-started turn whose reference names the follow-up and whose question
presents HQ's note as HQ's own words; its grant refuses once the follow-up is cancelled or changed
elsewhere, but not after HQ's own change in that turn; HQ's tools are offered only while HQ on its
own is on, write data only, take their projects from the turn (never wider on the stricter row)
and carry the turn's taint into the look; the Commander's Cancel is a compare-and-set HQ itself
can't call; and the digest counts follow-ups that need a new look.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from types import SimpleNamespace

import pytest

from agent_sessions import (
    ask_followups,
    ask_orchestrator,
    ask_store,
    hq_followups,
    hq_initiative,
    hq_initiative_turns,
    hq_safeguards,
    hq_taint,
    prompts,
)
from test_ask_operations import (  # noqa: F401 — fixtures are used by name
    _project,
    ai,
    answer,
    app,
    call,
    calls,
    live,
)
from test_hq_initiative_turns import _loop, _on, _strict, begun, pw  # noqa: F401

ORIGIN = {"cid": "", "turn_id": "", "tainted": False}


def _add(at: float, **over) -> dict:
    body = {
        "title": "Check the invoice export finished",
        "why": "The export session said it would finish overnight.",
        "next_look": at,
        "projects": ["p1"],
        "origin": ORIGIN,
        **over,
    }
    return hq_followups.add(**body)


# ---- the store ----------------------------------------------------------------------------------


def test_a_follow_up_is_stored_privately_and_listed_open():
    now = time.time()
    row = _add(now + 3600, now=now)
    assert hq_followups.valid_id(row["id"]) and row["state"] == "open" and row["revision"] == 1
    assert os.stat(hq_followups.path()).st_mode & 0o777 == 0o600
    (shown,) = hq_followups.view(now)["followups"]
    assert shown["id"] == row["id"] and shown["next_look"] == now + 3600
    assert shown["looking"] is False and shown["late"] is False


@pytest.mark.parametrize(
    "over, says",
    [
        ({"title": ""}, "title"),
        ({"title": "x" * 121}, "at most 120"),
        ({"why": "x" * 501}, "at most 500"),
        ({"next_look": "tomorrow"}, "a time"),
        ({"next_look": 1.0}, "in the past"),
        ({"next_look": time.time() + 400 * 86400}, "a year"),
    ],
)
def test_an_invalid_follow_up_is_refused(over, says):
    with pytest.raises(hq_followups.FollowupError, match=says) as e:
        _add(time.time() + 60, **over)
    assert e.value.status == 422
    assert hq_followups.load() == []


def test_a_credential_shaped_note_is_refused_never_stored():
    with pytest.raises(hq_followups.FollowupError, match="credential"):
        _add(time.time() + 60, why="the token is ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8")
    assert hq_followups.load() == []


def test_open_follow_ups_are_capped(monkeypatch):
    monkeypatch.setattr(hq_followups, "OPEN_MAX", 2)
    _add(time.time() + 60)
    _add(time.time() + 60)
    with pytest.raises(hq_followups.FollowupError, match="close one"):
        _add(time.time() + 60)


@pytest.mark.parametrize(
    "doc",
    [
        b"not json",
        b"[]",
        json.dumps({"followups": [{"id": "fu_0123456789ab"}]}).encode(),
        json.dumps({"followups": [], "extra": 1}).encode(),
    ],
)
def test_an_unreadable_document_fires_nothing_and_refuses_every_write(doc):
    ask_store.root().mkdir(parents=True, exist_ok=True)
    hq_followups.path().write_bytes(doc)
    assert hq_followups.load() is None
    assert hq_followups.view()["unreadable"] is True
    with pytest.raises(hq_followups.FollowupError) as e:
        _add(time.time() + 60)
    assert e.value.status == 503
    assert hq_followups.path().read_bytes() == doc  # never replaced


def test_closed_rows_are_kept_thirty_days_then_removed():
    old = time.time() - hq_followups.RETAIN_S - 10
    row = _add(old + 60, now=old)
    hq_followups.close(row["id"], "cancelled", now=old)
    _add(time.time() + 60)  # any later save drops it
    assert [r["id"] for r in hq_followups.load()] != [row["id"]]
    assert all(r["id"] != row["id"] for r in hq_followups.load())


def test_the_commanders_cancel_is_a_compare_and_set():
    row = _add(time.time() + 60)
    hq_followups.update(row["id"], why="moved")
    with pytest.raises(hq_followups.FollowupError) as e:
        hq_followups.close(row["id"], "cancelled", revision=row["revision"])
    assert e.value.status == 409
    hq_followups.close(row["id"], "cancelled", revision=row["revision"] + 1)
    assert hq_followups.get(row["id"])["state"] == "cancelled"


# ---- looks: claim, settle, recover --------------------------------------------------------------


def test_a_look_is_claimed_once_per_due_time():
    now = time.time()
    row = _add(now + 60, now=now)
    at = row["next_look"]
    assert hq_followups.claim(row["id"], 1, at) is True
    assert hq_followups.claim(row["id"], 1, at) is False  # already held
    assert hq_followups.due(hq_followups.load(), at + 1) == []  # a held row never fires


@pytest.mark.parametrize(
    "status, state, next_look",
    [("done", "done", None), ("stopped", "open", None), ("failed", "open", None)],
)
def test_a_look_that_left_it_as_it_was_ends_as_the_table_says(status, state, next_look):
    now = time.time()
    row = _add(now + 60, now=now)
    hq_followups.claim(row["id"], 1, row["next_look"])
    hq_followups.settle(row["id"], status)
    after = hq_followups.get(row["id"])
    assert after["state"] == state and after["next_look"] is next_look
    assert after["claim"] is None and after["last"]["outcome"] == status
    if state == "open":
        assert [r["id"] for r in hq_followups.needs_look(hq_followups.load())] == [row["id"]]


def test_hqs_own_new_look_in_that_turn_stands():
    now = time.time()
    row = _add(now + 60, now=now)
    hq_followups.claim(row["id"], 1, row["next_look"])
    hq_followups.update(row["id"], next_look=now + 86400, by_turn=str(uuid.uuid4()))
    hq_followups.settle(row["id"], "done")
    after = hq_followups.get(row["id"])
    assert after["state"] == "open" and after["next_look"] == now + 86400


def test_a_claim_nobody_holds_after_a_restart_is_interrupted_never_started_again():
    now = time.time()
    row = _add(now + 60, now=now)
    hq_followups.claim(row["id"], 1, row["next_look"])
    assert hq_followups.recover(set()) == 1
    after = hq_followups.get(row["id"])
    assert after["last"]["outcome"] == "interrupted" and after["next_look"] is None
    assert after["state"] == "open" and after["claim"] is None
    assert hq_followups.due(hq_followups.load(), now + 10**6) == []


# ---- the loop -----------------------------------------------------------------------------------


def test_due_follow_ups_start_one_at_a_time_oldest_first_and_late_says_so(pw, begun):
    _on()
    now = time.time()
    first = _add(now + 10, now=now, title="first")
    second = _add(now + 20, now=now, title="second")
    loop = _loop(now + 7200)  # both missed while the loop was not running: one look each
    got = asyncio.run(loop.pass_once())
    assert got is not None
    (b,) = begun
    assert b["via"] == "initiative"
    assert b["initiative"] == {"followup": first["id"], "revision": 1, "trigger": "followup"}
    assert "It is late" in b["text"] and "your words, not the Commander's" in b["text"]
    assert json.dumps(first["why"]) in b["text"]
    assert hq_followups.get(first["id"])["claim"] is not None
    # One at a time: the second waits while the first runs.
    assert asyncio.run(loop.pass_once()) is None and len(begun) == 1
    hq_initiative_turns._RUNNING["turn"] = None
    asyncio.run(loop.pass_once())
    assert begun[1]["initiative"]["followup"] == second["id"]
    (conv,) = [c for c in ask_store.list_conversations() if c["id"] == got[0]]
    assert conv["started_by_hq"] == {"instruction": "", "followup": first["id"]}
    assert conv["title"] == "first"
    looks = [r for r in hq_initiative_turns.runs() if r.get("followup")]
    assert [r["followup"] for r in looks] == [first["id"], second["id"]]
    loop.release()


def test_nothing_is_looked_at_while_the_switch_is_off(pw, begun):
    _add(time.time() + 10)
    loop = _loop(time.time() + 3600)
    assert asyncio.run(loop.pass_once()) is None and begun == []
    loop.release()


def test_a_look_takes_hqs_own_turn_budget_and_holds_at_it(pw, begun, monkeypatch):
    _on()
    _add(time.time() + 10)
    monkeypatch.setattr(hq_safeguards, "take", lambda what: "the turn limit was reached")
    loop = _loop(time.time() + 3600)
    assert asyncio.run(loop.pass_once()) is None and begun == []
    assert hq_followups.load()[0]["claim"] is None  # held before any claim
    loop.release()


def test_the_first_pass_recovers_claims_from_a_process_that_died(pw, begun):
    _on()
    now = time.time()
    row = _add(now + 10, now=now)
    hq_followups.claim(row["id"], 1, row["next_look"])
    loop = _loop(now + 3600)
    assert asyncio.run(loop.pass_once()) is None and begun == []
    assert hq_followups.get(row["id"])["last"]["outcome"] == "interrupted"
    loop.release()


def test_a_follow_up_made_after_untrusted_text_starts_its_look_tainted(pw, begun):
    _on()
    _add(time.time() + 10, origin={"cid": "", "turn_id": "", "tainted": True})
    loop = _loop(time.time() + 3600)
    cid, _turn = asyncio.run(loop.pass_once())
    assert hq_taint.tainted(cid) is True
    loop.release()


def test_a_tainted_turn_rewriting_a_clean_follow_up_taints_it_and_its_look(pw, begun):
    _on()
    row = _add(time.time() + 60)
    assert row["origin"]["tainted"] is False
    out, _ = asyncio.run(
        ask_followups.followup_update(_turn(tainted=True), {"id": row["id"], "why": "read a PR"})
    )
    assert hq_followups.get(row["id"])["origin"]["tainted"] is True
    # A later clean turn never clears it.
    asyncio.run(ask_followups.followup_update(_turn(), {"id": row["id"], "why": "again"}))
    assert hq_followups.get(row["id"])["origin"]["tainted"] is True
    hq_followups.update(row["id"], next_look=time.time() + 1, now=time.time())
    loop = _loop(time.time() + 3600)
    cid, _t = asyncio.run(loop.pass_once())
    assert hq_taint.tainted(cid) is True
    loop.release()


# ---- the conversation reference -----------------------------------------------------------------


@pytest.mark.parametrize(
    "ref",
    [
        {"followup": "fu_0123456789ab"},
        {"followup": "in_0123456789ab", "revision": 1},
        {"followup": "fu_0123456789ab", "revision": 1, "instruction": "in_0123456789ab"},
    ],
)
def test_a_malformed_follow_up_reference_is_refused(ref):
    with pytest.raises(ValueError):
        ask_store.create(initiative=ref, title="x")


def test_a_look_names_trigger_followup_and_nothing_else():
    cid = ask_store.create(initiative={"followup": "fu_0123456789ab", "revision": 1}, title="x")
    base = {"type": "user", "text": "x", "qd": "0" * 64, "contact": "off", "via": "initiative"}
    with pytest.raises(ValueError):
        ask_store.append(
            cid,
            {
                **base,
                "turn_id": str(uuid.uuid4()),
                "initiative": {"followup": "fu_0123456789ab", "revision": 1, "trigger": "schedule"},
            },
        )
    ask_store.append(
        cid,
        {
            **base,
            "turn_id": str(uuid.uuid4()),
            "initiative": {"followup": "fu_0123456789ab", "revision": 1, "trigger": "followup"},
        },
    )


# ---- the grant ----------------------------------------------------------------------------------


def _look_grant(row: dict, turn_id: str = "t") -> hq_initiative_turns.InitiativeGrant:
    doc = hq_initiative.load()
    ctx = hq_initiative_turns.Context(
        instruction="",
        revision=row["revision"],
        settings_rev=doc["settings"]["revision"],
        authority_rev=hq_initiative_turns.hq_authority.snapshot().revision,
        projects=frozenset(row["projects"]),
        title=row["title"],
        trigger="followup",
        followup=row["id"],
        turn_id=turn_id,
    )
    return hq_initiative_turns.InitiativeGrant(
        ctx, hq_initiative_turns._snapshot(doc["settings"]), "", lambda: False, False
    )


def test_a_looks_grant_refuses_once_the_follow_up_is_cancelled_or_changed_elsewhere(pw):
    _on()
    row = _add(time.time() + 60)
    me = str(uuid.uuid4())
    grant = _look_grant(row, me)
    hq_initiative_turns.hq_authority.update(
        {"revision": hq_initiative_turns.hq_authority.view()["revision"], "preset": "standard"}
    )
    grant = _look_grant(row, me)
    assert grant.admits("reversible") == ""
    # HQ's own new look in this turn keeps it.
    hq_followups.update(row["id"], next_look=time.time() + 3600, by_turn=me)
    assert grant.admits("reversible") == ""
    # Another turn's change voids it.
    hq_followups.update(row["id"], why="elsewhere", by_turn=str(uuid.uuid4()))
    assert grant.admits("reversible") == hq_initiative_turns.FOLLOWUP_REASON
    other = _add(time.time() + 60)
    g2 = _look_grant(other, me)
    hq_followups.close(other["id"], "cancelled")
    assert g2.admits("reversible") == hq_initiative_turns.FOLLOWUP_REASON


# ---- HQ's tools ---------------------------------------------------------------------------------


def _turn(**over):
    base = dict(
        cid=ask_store.create(),
        turn_id=str(uuid.uuid4()),
        via=None,
        tainted=False,
        projects=[{"id": "p1"}, {"id": "p2"}],
    )
    return SimpleNamespace(**{**base, **over})


def test_the_tools_are_offered_and_run_only_while_hq_on_its_own_is_on(pw):
    names = lambda: {s["function"]["name"] for s in ask_orchestrator.tool_specs()}  # noqa: E731
    assert not ask_followups.TOOL_NAMES & names()
    out, meta = asyncio.run(
        ask_followups.followup_add(_turn(), {"title": "x", "next_look": "2099-01-01T09:00"})
    )
    assert out["error"] == prompts.for_model(ask_followups.OFF) and hq_followups.load() == []
    _on()
    assert ask_followups.TOOL_NAMES <= names()


def test_followup_add_takes_projects_by_index_and_the_turns_taint(pw):
    _on()
    turn = _turn(tainted=True)
    when = time.strftime("%Y-%m-%dT%H:%M", time.localtime(time.time() + 86400))
    out, meta = asyncio.run(
        ask_followups.followup_add(
            turn,
            {
                "title": "Check CI",
                "why": "runners busy",
                "next_look": when,
                "project_indexes": [1],
            },  # fmt: skip
        )
    )
    row = hq_followups.get(meta["followup"])
    assert row["projects"] == ["p2"] and row["origin"]["tainted"] is True
    assert row["origin"]["cid"] == turn.cid and out["followup"]["title"] == "Check CI"
    bad, _ = asyncio.run(
        ask_followups.followup_add(turn, {"title": "x", "next_look": when, "project_indexes": [9]})
    )
    assert "no project at index" in bad["error"]


def test_on_the_stricter_row_a_looks_follow_up_names_only_its_own_projects(pw, monkeypatch):
    _on()
    _strict()
    turn = _turn(via="initiative")
    ctx = SimpleNamespace(projects=frozenset({"p1"}))
    monkeypatch.setattr(hq_initiative_turns, "context_of", lambda cid: ctx)
    when = time.strftime("%Y-%m-%dT%H:%M", time.localtime(time.time() + 86400))
    out, _ = asyncio.run(
        ask_followups.followup_add(turn, {"title": "x", "next_look": when, "project_indexes": [1]})
    )
    assert "only name the projects" in out["error"]
    out, meta = asyncio.run(ask_followups.followup_add(turn, {"title": "x", "next_look": when}))
    assert hq_followups.get(meta["followup"])["projects"] == ["p1"]


def test_update_close_and_list(pw):
    _on()
    turn = _turn()
    row = _add(time.time() + 60)
    when = time.strftime("%Y-%m-%dT%H:%M", time.localtime(time.time() + 7200))
    out, _ = asyncio.run(ask_followups.followup_update(turn, {"id": row["id"], "next_look": when}))
    assert out["followup"]["next_look"].startswith(when)
    assert hq_followups.get(row["id"])["by_turn"] == turn.turn_id
    listed, _ = asyncio.run(ask_followups.followup_list(turn, {}))
    assert [f["id"] for f in listed["followups"]] == [row["id"]]
    out, _ = asyncio.run(ask_followups.followup_close(turn, {"id": row["id"], "how": "done"}))
    assert out == {"closed": row["id"], "state": "done"}
    listed, _ = asyncio.run(ask_followups.followup_list(turn, {}))
    assert listed["followups"] == []


def test_a_continuation_after_a_card_writes_follow_ups_only_as_a_reversible_change():
    assert ask_orchestrator.CONTINUATION_CLASSES["followup"] == "reversible"
    assert ask_orchestrator._BUDGETS["followup"][1] == ask_followups.PER_TURN


# ---- the Commander's routes ---------------------------------------------------------------------


def test_the_list_and_the_commanders_cancel(live, pw):
    row = _add(time.time() + 60)
    r = live.c.get("/api/hq/followups")
    assert r.status_code == 200 and [f["id"] for f in r.json()["followups"]] == [row["id"]]
    r = live.c.delete(f"/api/hq/followups/{row['id']}?revision=7", headers=live.hdr)
    assert r.status_code == 409
    r = live.c.delete(f"/api/hq/followups/{row['id']}?revision=1", headers=live.hdr)
    assert r.status_code == 200 and hq_followups.get(row["id"])["state"] == "cancelled"
    r = live.c.delete("/api/hq/followups/nope?revision=1", headers=live.hdr)
    assert r.status_code == 404


def test_hq_itself_cant_cancel_through_the_commanders_route(live, pw):
    from agent_sessions import asgi_call
    from test_hq_initiative import _operator

    row = _add(time.time() + 60)
    path = f"/api/hq/followups/{row['id']}"
    r = asyncio.run(
        asgi_call.call(live.app, _operator(live), "DELETE", path, None, query="revision=1")
    )
    assert r.status == 403 and hq_followups.get(row["id"])["state"] == "open"


# ---- the digest ---------------------------------------------------------------------------------


def test_the_digest_counts_follow_ups_that_need_a_new_look():
    now = time.time()
    row = _add(now + 60, now=now)
    hq_followups.claim(row["id"], 1, row["next_look"])
    hq_followups.recover(set())
    facts = hq_initiative_turns.digest_facts(now - 3600, now + 60)
    assert facts["needs_look"] == 1


# ---- a real look --------------------------------------------------------------------------------


def _real_look(live, row: dict) -> tuple[str, str]:
    settings = hq_initiative.load()["settings"]

    async def go():
        return await hq_initiative_turns.start_followup(row, settings, app=live.app)

    got = live.c.portal.call(go)
    assert got is not None
    cid, turn_id = got
    end = time.monotonic() + 15
    while time.monotonic() < end:
        cur = hq_followups.get(row["id"])
        if cur["claim"] is None and hq_initiative_turns.running() is None:
            break
        time.sleep(0.05)
    return cid, turn_id


def test_a_real_look_that_closes_its_follow_up(live, ai):
    r = live.c.put("/api/hq/initiative", json={"revision": 0, "enabled": True}, headers=live.hdr)
    assert r.status_code == 200, r.text
    row = _add(time.time() + 1, projects=[])
    row = hq_followups.get(row["id"])
    ai(
        call("followup_close", {"id": row["id"], "how": "done"}, cid="c"),
        answer("Nothing to report."),
    )
    time.sleep(1.1)
    cid, turn_id = _real_look(live, row)
    after = hq_followups.get(row["id"])
    assert after["state"] == "done" and after["last"]["outcome"] == "done"
    (t,) = [t for t in live.get(cid)["turns"] if t["turn_id"] == turn_id]
    assert t["via"] == "initiative" and t["initiative"]["trigger"] == "followup"


def test_a_real_look_left_as_it_was_is_one_look(live, ai):
    r = live.c.put("/api/hq/initiative", json={"revision": 0, "enabled": True}, headers=live.hdr)
    assert r.status_code == 200, r.text
    row = _add(time.time() + 1, projects=[])
    row = hq_followups.get(row["id"])
    ai(answer("Still running. Nothing to report."))
    time.sleep(1.1)
    _real_look(live, row)
    after = hq_followups.get(row["id"])
    assert after["state"] == "done" and after["next_look"] is None
