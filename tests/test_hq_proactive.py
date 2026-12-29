"""HQ looks for ways to help (#2738, epic #2494 P16; R1, R2, R10, R13 of #2494 comment 162544).

Pinned here: the switch ships off, every write is a compare-and-set, turning it on records consent
under the live password and a password change voids it, an unreadable document reads off and is
never overwritten, and HQ can never write it; waking coalesces events over the settle time, takes
the next look HQ set itself or the quiet period, spends a next look with the wake, and the first
pass of a consent is a baseline; a wake is claimed durably before its turn and never replayed; the
grant reads the Commander's own Authority block and mode and refuses everything once the switch, its
settings or the Authority block moved;
`set_next_look` is bounded and guarded; and a rename runs through a real turn.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import time
import uuid
from types import SimpleNamespace

import pytest

from agent_sessions import (
    asgi_call,
    ask_orchestrator,
    ask_store,
    hq_acts,
    hq_authority,
    hq_identity,
    hq_initiative,
    hq_initiative_turns,
    hq_proactive,
    hq_safeguards,
    projects,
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
from test_hq_authority import _operator


@pytest.fixture
def pw(monkeypatch):
    """The live password holder `hq_identity` reads (#2739), bound for this test only."""
    box = {"hash": "pbkdf2_sha256$1$aa$bb"}
    cfg = SimpleNamespace(secret_key="k" * 32, password_hash=box["hash"])
    monkeypatch.setitem(hq_identity._AUTH, "cfg", cfg)
    monkeypatch.setitem(hq_identity._AUTH, "password", box)
    return box


def _on(**over) -> dict:
    return hq_proactive.update(
        {"revision": hq_proactive.view()["revision"], "enabled": True, **over}
    )


def _authority(**classes) -> None:
    rev = hq_authority.view()["revision"]
    hq_authority.update({"revision": rev, "classes": classes})


def _grant(cid: str = "", stopped=None) -> hq_proactive.ProactiveGrant:
    s = hq_proactive.load()
    return hq_proactive.ProactiveGrant(
        hq_authority.snapshot(), s["revision"], cid, stopped or (lambda: False)
    )


# ---- settings -----------------------------------------------------------------------------------


def test_it_ships_off_with_its_defaults(pw):
    v = hq_proactive.view()
    assert v["enabled"] is False and v["state"] == "off"
    assert (v["settle_min"], v["quiet_look_h"], v["turn_min"]) == (10, 4, 10)
    assert v["next_look"] is None and v["today"] == 0
    assert not hq_proactive.on()


def test_settings_are_a_compare_and_set_and_validated(pw):
    v = hq_proactive.update({"revision": 0, "settle_min": 5, "quiet_look_h": 6, "turn_min": 20})
    assert (v["revision"], v["settle_min"], v["quiet_look_h"], v["turn_min"]) == (1, 5, 6, 20)
    with pytest.raises(hq_proactive.ProactiveError) as e:
        hq_proactive.update({"revision": 0, "settle_min": 9})
    assert e.value.status == 409
    for bad in (
        {"revision": 1, "settle_min": 0},
        {"revision": 1, "settle_min": 121},
        {"revision": 1, "quiet_look_h": 49},
        {"revision": 1, "turn_min": 61},
        {"revision": 1, "turn_min": True},
        {"revision": 1, "enabled": "yes"},
        {"revision": 1},
        {"settle_min": 3},
        {"revision": 1, "other": 1},
    ):
        with pytest.raises(hq_proactive.ProactiveError) as e:
            hq_proactive.update(bad)
        assert e.value.status == 422, bad
    assert hq_proactive.view()["revision"] == 1


def test_the_switch_records_consent_and_a_password_change_voids_it(pw):
    v = _on()
    assert v["state"] == "on" and hq_proactive.on()
    assert pw["hash"] not in hq_proactive.path().read_text()  # a fingerprint, never the hash
    assert v["next_look"] is not None  # the quiet-period look counts from now
    pw["hash"] = "pbkdf2_sha256$1$cc$dd"
    assert hq_proactive.view()["state"] == "needs_consent" and not hq_proactive.on()
    v = hq_proactive.update({"revision": v["revision"], "enabled": False})
    assert hq_proactive.update({"revision": v["revision"], "enabled": True})["state"] == "on"


def test_pause_turns_it_off_whatever_the_revision(pw):
    _on()
    v = hq_proactive.pause()
    assert v["state"] == "off" and hq_proactive.load()["consent"] is None
    assert hq_proactive.pause()["revision"] == v["revision"]  # a second pause changes nothing


def test_an_unreadable_document_reads_off_and_is_never_overwritten(pw):
    _on()
    hq_proactive.path().write_text("{not json")
    assert hq_proactive.view()["unreadable"] is True and not hq_proactive.on()
    with pytest.raises(hq_proactive.ProactiveError) as e:
        hq_proactive.update({"revision": 1, "enabled": False})
    assert e.value.status == 503
    hq_proactive.pause()
    assert hq_proactive.path().read_text() == "{not json"


def test_the_routes_read_and_write_as_the_commander(live):
    r = live.c.get("/api/hq/proactive")
    assert r.status_code == 200 and r.json()["state"] == "off"
    r = live.c.put("/api/hq/proactive", json={"revision": 0, "enabled": True}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["state"] == "on"
    r = live.c.put("/api/hq/proactive", json={"revision": 0, "settle_min": 3}, headers=live.hdr)
    assert r.status_code == 409
    # P13's Pause now stops this too.
    r = live.c.post("/api/hq/initiative/pause", headers=live.hdr)
    assert r.status_code == 200 and live.c.get("/api/hq/proactive").json()["state"] == "off"


def test_pause_now_stops_the_running_turn_even_when_the_proactive_switch_cant_be_written(
    live, monkeypatch
):
    stopped = []

    def broken():
        raise OSError("disk full")

    monkeypatch.setattr(hq_proactive, "pause", broken)
    monkeypatch.setattr(hq_initiative_turns, "pause_running", lambda: stopped.append(True))
    r = live.c.post("/api/hq/initiative/pause", headers=live.hdr)
    assert r.status_code == 500 and "could not be switched off" in r.json()["detail"]
    assert stopped == [True]  # I5: the running turn stops whatever could be written


def test_hq_can_never_turn_itself_on(live):
    r = asyncio.run(
        asgi_call.call(
            live.app, _operator(live), "PUT", "/api/hq/proactive", {"revision": 0, "enabled": True}
        )
    )
    assert r.status == 403 and hq_proactive.view()["state"] == "off"


# ---- waking -------------------------------------------------------------------------------------


EV = {"kind": "session_finished", "key": "claude:a", "project": "p1"}


def test_events_coalesce_over_the_settle_time(pw):
    _on(settle_min=10)
    s, st = hq_proactive.load(), hq_proactive._read_state()
    w = hq_proactive.Waker()
    t0 = time.time()
    w.observe([EV], t0)
    w.observe([EV, {**EV, "key": "claude:b"}], t0 + 60)
    assert len(w.events) == 2 and w.first_at == t0
    assert w.due(s, st, t0 + 9 * 60) is None
    assert w.due(s, st, t0 + 10 * 60) == "event"


def test_a_burst_of_events_is_bounded():
    w = hq_proactive.Waker()
    w.observe([{**EV, "key": f"claude:{i}"} for i in range(200)], 0.0)
    assert len(w.events) == hq_proactive.PENDING_MAX


def test_the_next_look_hq_set_wins_and_is_spent_by_the_wake(pw):
    _on(quiet_look_h=4)
    s = hq_proactive.load()
    now = time.time()
    rec = hq_proactive.set_next_look({"in_minutes": 30, "reason": "check the deploy"}, now)
    st = hq_proactive._read_state()
    assert hq_proactive.next_look_at(s, st) == rec["at"]
    w = hq_proactive.Waker()
    assert w.due(s, st, rec["at"] - 1) is None and w.due(s, st, rec["at"]) == "next_look"
    # A wake (claimed) spends it: the clock restarts from that wake, never an at-once re-wake.
    assert hq_proactive._claim(
        {"ts": rec["at"] + 1, "trigger": "next_look", "cid": "", "turn_id": "t"}
    )
    st = hq_proactive._read_state()
    assert hq_proactive.next_look_at(s, st) == rec["at"] + 1 + 4 * 3600
    assert w.due(s, st, rec["at"] + 2) is None


def test_with_no_next_look_it_looks_after_the_quiet_period(pw):
    _on(quiet_look_h=2)
    s, st = hq_proactive.load(), hq_proactive._read_state()
    assert hq_proactive.next_look_at(s, st) == pytest.approx(st["last_wake"] + 2 * 3600)


def test_the_first_pass_of_a_consent_is_a_baseline(pw):
    w = hq_proactive.Waker()
    w.observe([EV], 1.0)
    assert w.arm(100.0) is False and w.events == []  # new consent: dropped, never replayed
    assert w.arm(100.0) is True
    w.off()
    assert w.armed_for is None and w.events == []


@pytest.mark.parametrize(
    "args",
    [
        {"in_minutes": 5, "reason": "x"},
        {"in_minutes": 25 * 60, "reason": "x"},
        {"in_minutes": 30},
        {"in_minutes": 30, "reason": "  "},
        {"in_minutes": 30, "at": "18:00", "reason": "x"},
        {"at": "25:00", "reason": "x"},
        {"in_minutes": True, "reason": "x"},
        {"in_minutes": 30, "reason": "x", "other": 1},
    ],
)
def test_set_next_look_is_bounded(pw, args):
    with pytest.raises(ValueError):
        hq_proactive.set_next_look(args, time.time())


def test_set_next_look_at_a_local_time_and_its_reason_is_guarded(pw):
    now = time.mktime((2026, 12, 18, 12, 0, 0, 0, 0, -1))
    rec = hq_proactive.set_next_look({"at": "18:00", "reason": "see " + "x" * 300}, now)
    assert time.localtime(rec["at"]).tm_hour == 18 and rec["at"] - now == 6 * 3600
    assert len(rec["reason"]) <= hq_proactive.REASON_MAX
    with pytest.raises(ValueError):  # 12:10 is 10 minutes away: the bound holds for `at` too
        hq_proactive.set_next_look({"at": "12:10", "reason": "x"}, now)
    secret = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
    rec = hq_proactive.set_next_look({"in_minutes": 60, "reason": secret}, now)
    assert secret not in rec["reason"]


def test_one_turn_budget_for_instruction_and_proactive_turns(pw):
    """#2740's real ledger: a wake and an instruction's turn take from the same `turns_hour`."""
    rev = hq_safeguards.view()["revision"]
    hq_safeguards.update({"revision": rev, "limits": {"turns_hour": 2}})
    assert hq_proactive.held() == ""  # a wake that may go takes a slot
    assert hq_safeguards.usage()["turns_hour"] == 1
    assert hq_safeguards.take("turn") == ""  # an instruction's turn takes the other
    assert "started 2 turns on its own" in hq_proactive.held()  # spent for both: the wake waits
    assert hq_safeguards.take("turn")  # and so does the next instruction turn
    assert hq_safeguards.usage()["turns_hour"] == 2


def test_a_budget_refusal_or_a_pause_holds_the_wake(pw, monkeypatch):
    seen = []
    monkeypatch.setattr(hq_safeguards, "take", lambda kind, ctx=None: seen.append(kind) or "over")
    assert hq_proactive.held() == "over" and seen == ["turn"]
    monkeypatch.setattr(hq_safeguards, "paused", lambda: object())
    assert hq_proactive.held() == hq_proactive.PAUSED_REASON and seen == ["turn"]  # none taken


def test_a_budget_that_cannot_be_read_holds_the_wake(pw, monkeypatch):
    with monkeypatch.context() as m:
        m.setattr(hq_safeguards, "take", lambda kind, ctx=None: 1 / 0)
        assert hq_proactive.held() == hq_proactive.BUDGET_UNREADABLE
    with monkeypatch.context() as m:
        m.setattr(hq_safeguards, "paused", lambda: 1 / 0)
        assert hq_proactive.held() == hq_proactive.BUDGET_UNREADABLE


def test_the_loop_runs_the_proactive_mode_with_p13s_switch_off(pw, monkeypatch):
    _on()
    assert hq_initiative.state_of(hq_initiative.load()["settings"]) != "on"
    seen = []

    async def fake_tick(loop, events, now):
        seen.append(list(events))

    monkeypatch.setattr(hq_proactive, "tick", fake_tick)
    loop = hq_initiative_turns.Loop(app=object(), clock=time.time)
    try:
        asyncio.run(loop.pass_once())
    finally:
        loop.release()
    assert seen == [[]]  # scanned and handed over, with no instruction and P13 off


def test_an_instructions_pass_still_hands_its_events_to_the_proactive_waker(pw, monkeypatch):
    """The scan advances its durable watermarks, so a pass whose instruction turn started must
    still hand over what it saw: the proactive turn wakes for it on a later pass."""
    _on(settle_min=1)
    monkeypatch.setattr(hq_initiative, "state_of", lambda settings: "on")
    feed = {"events": [], "started": None}

    def fake_gather(self, doc, activity, now, proactive_on):
        self.events = list(feed["events"])
        return {}

    async def fake_instruction_turn(self, doc, state, now):
        return feed["started"]

    began = []

    async def fake_begin(*a, **kw):
        began.append(kw)
        raise RuntimeError("recorded, never run")

    monkeypatch.setattr(hq_initiative_turns.Loop, "_gather", fake_gather)
    monkeypatch.setattr(hq_initiative_turns.Loop, "_instruction_turn", fake_instruction_turn)
    monkeypatch.setattr(ask_orchestrator, "begin", fake_begin)
    monkeypatch.setattr(hq_identity, "mint", lambda: object())
    clock = {"now": time.time()}
    loop = hq_initiative_turns.Loop(app=object(), clock=lambda: clock["now"])
    try:
        asyncio.run(loop.pass_once())  # the consent's baseline
        feed.update(events=[EV], started=("c_instr", "t_instr"))
        clock["now"] += 1
        assert asyncio.run(loop.pass_once()) == ("c_instr", "t_instr")
        assert loop.proactive.events == [EV] and began == []  # kept, the instruction went first
        feed.update(events=[], started=None)
        clock["now"] += 61
        asyncio.run(loop.pass_once())
    finally:
        loop.release()
    assert len(began) == 1 and began[0]["via"] == "initiative"


def test_tick_does_nothing_while_off_and_drops_what_it_saw(pw):
    loop = SimpleNamespace(proactive=hq_proactive.Waker(), app=None, registry=None)
    loop.proactive.observe([EV], 1.0)
    assert asyncio.run(hq_proactive.tick(loop, [EV], time.time())) is None
    assert loop.proactive.events == [] and hq_proactive.runs() == []


def test_tick_claims_once_and_a_crash_after_the_claim_never_replays(pw, monkeypatch):
    v = _on(settle_min=1)
    loop = SimpleNamespace(proactive=hq_proactive.Waker(), app=object(), registry=None)
    began = []

    async def fake_begin(*a, **kw):
        began.append(kw)
        raise RuntimeError("the process died here")

    monkeypatch.setattr(ask_orchestrator, "begin", fake_begin)
    monkeypatch.setattr(hq_identity, "mint", lambda: object())
    t0 = time.time()
    asyncio.run(hq_proactive.tick(loop, [EV], t0))  # baseline: dropped
    asyncio.run(hq_proactive.tick(loop, [EV], t0 + 1))
    assert asyncio.run(hq_proactive.tick(loop, [], t0 + 30)) is None  # still settling
    asyncio.run(hq_proactive.tick(loop, [], t0 + 62))
    assert len(began) == 1 and began[0]["via"] == "initiative"
    assert began[0]["initiative"] == {"proactive": True, "trigger": "event"}
    assert began[0]["event_keys"] == ("claude:a",)
    (run,) = hq_proactive.runs()
    assert run["trigger"] == "event" and v["state"] == "on"
    # The claim stands and the wake is spent: its events are dropped, the next look counts from
    # the claimed wake, and the next pass starts nothing.
    assert hq_proactive._read_state()["last_wake"] == run["ts"] and loop.proactive.events == []
    asyncio.run(hq_proactive.tick(loop, [], t0 + 92))
    assert len(began) == 1
    assert hq_proactive._GRANTS == {}


# ---- the grant ----------------------------------------------------------------------------------


def test_the_grant_reads_the_commanders_own_authority_block(pw):
    _on()
    _authority(reversible="act", starts="act")
    g = _grant()
    assert g.admits("reversible") == "" and g.admits("starts") == ""
    _authority(reversible="ask")
    assert g.admits("reversible") == hq_proactive.AUTHORITY_REASON  # it moved under the turn
    assert _grant().admits("reversible") == hq_proactive.ASKS_REASON


def test_the_grant_lets_through_what_the_commanders_block_does_and_no_less(pw):
    """#2494 N1: no floor and no draft of its own. Whatever the Commander's Authority block lets
    a typed turn do (a delete, a command, a send once it can act), a proactive turn does."""
    _on()
    _authority(**{c: "act" for c in hq_authority.CLASSES})
    g, snap = _grant(), hq_authority.snapshot()
    for klass in hq_authority.CLASSES:
        want = "" if hq_authority.acts(snap, klass) else hq_proactive.ASKS_REASON
        assert g.admits(klass) == want, klass
    assert g.admits("destructive") == "" and g.admits("runs_commands") == ""


def test_the_grant_refuses_once_anything_it_began_under_moved(pw):
    _on()
    _authority(reversible="act")
    g = _grant()
    hq_proactive.update({"revision": hq_proactive.view()["revision"], "settle_min": 3})
    assert g.admits("reversible") == hq_proactive.CHANGED_REASON
    g = _grant()
    _authority(starts="act")  # another class changed: the revision moved
    assert g.admits("reversible") == hq_proactive.AUTHORITY_REASON
    g = _grant()
    hq_proactive.pause()
    assert g.admits("reversible") == hq_proactive.OFF_REASON
    _on()
    g = _grant(stopped=lambda: True)
    assert g.admits("reversible") == hq_authority.STOPPED_REASON
    g = _grant(stopped=lambda: 1 / 0)
    assert g.admits("reversible") == hq_authority.STOPPED_REASON


def test_after_untrusted_text_the_commanders_own_rule_decides(pw):
    _on()
    _authority(reversible="act", starts="act")
    g = _grant()
    assert g.admits("reversible", tainted=True) == ""  # D4 never holds a reversible change
    snap = hq_authority.snapshot()
    want = hq_authority.TAINT_REASON if hq_authority.taint_blocks(snap, "starts", True) else ""
    assert g.admits("starts", tainted=True) == want


@pytest.mark.parametrize("change", ["off", "stop", "authority"])
def test_a_parked_proactive_nudge_is_refused_at_the_write_fence(pw, monkeypatch, change):
    """A proactive turn's direct send into a session carries its grant to byte one, as P13's does
    (`delivery_check`, #2766 reviews 10016/10139): a change while the send waits refuses it."""
    from test_hq_initiative_turns import _fence_says, _parked_nudge

    _on()
    _authority(reversible="act", starts="act")
    stop = {"v": False}
    got = _parked_nudge(monkeypatch, _grant(stopped=lambda: stop["v"]))
    assert got["attended"] is False  # nobody is behind a turn HQ started itself
    (ok, why), before = _fence_says(got)
    assert ok and why == "" and before == ""
    if change == "off":
        hq_proactive.pause()
    elif change == "stop":
        stop["v"] = True
    else:
        _authority(reversible="ask", starts="act")
    (ok, why), after = _fence_says(got)
    assert not ok and why and after != before


def test_a_taint_flag_that_cannot_be_read_counts_as_read(pw, monkeypatch):
    _on()
    _authority(starts="act")
    from agent_sessions import hq_taint

    snap = hq_authority.snapshot()
    with monkeypatch.context() as m:
        m.setattr(hq_taint, "tainted", lambda cid: 1 / 0)
        got = _grant(cid="ask_x").admits("starts")
    assert got == (
        hq_authority.TAINT_REASON if hq_authority.taint_blocks(snap, "starts", True) else ""
    )


def _turn(grant, *, tainted=False):
    async def cat():
        return []

    return SimpleNamespace(
        grant=grant, via="initiative", tainted=tainted, catalog=cat, commands=0, acts=0,
        question="", cid=ask_store.create(),
    )  # fmt: skip


def test_the_orchestrator_adds_no_card_of_its_own_on_a_proactive_turn(pw):
    """#2494 N1 (approved in comment 164571): a rename and a message act as the Commander's block
    allows, outside any instruction's projects; no draft, floor or hold of its own."""
    _on()
    _authority(reversible="act", starts="act", external="act", destructive="act")
    t = _turn(_grant())
    rename = {"kind": "operation", "op": "project.rename", "target": "p9", "fields": {"name": "x"}}
    assert asyncio.run(ask_orchestrator._act_refusal(t, rename)) == ""
    assert asyncio.run(ask_orchestrator._act_refusal(t, {"kind": "message"})) == ""
    for code in ("draft", "floor", "unreviewed"):
        assert code not in ask_orchestrator.ACT_WAITS


def test_a_proactive_turn_follows_the_commanders_mode(pw, monkeypatch):
    """#2494 N7 (approved in comment 164571, the default since #2778): in console mode a proactive
    turn acts as a typed turn does there; in advanced mode the grid decides (an "ask" class asks),
    and with console mode not approved a stored console reads advanced."""
    _on()
    _authority(reversible="act", starts="act", external="act", destructive="act")
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "console"})
    t = _turn(_grant())
    assert t.grant.snapshot.console
    assert asyncio.run(ask_orchestrator._act_refusal(t, {"kind": "message"})) == ""
    assert hq_authority.acts(t.grant.snapshot, "widens") and t.grant.admits("widens") == ""
    with monkeypatch.context() as m:
        m.setattr(hq_authority, "CONSOLE_APPROVED", False)
        t = _turn(_grant())
        assert not t.grant.snapshot.console and t.grant.admits("widens")
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "advanced"})
    t = _turn(_grant())
    assert not t.grant.snapshot.console
    assert not hq_authority.acts(t.grant.snapshot, "widens") and t.grant.admits("widens")


def test_the_proactive_tools_are_offered_only_on_a_proactive_turn():
    def names(via, proactive=False):
        return {
            t["function"]["name"] for t in ask_orchestrator.tool_specs(via, proactive=proactive)
        }

    for tool in ("set_next_look", "suggest"):
        assert tool in names("initiative", True)
        assert tool not in names("initiative") and tool not in names(None)
        assert tool not in names("call", True) and tool not in names("card", True)
    assert "set_next_look" in ask_orchestrator.TRUSTED_READS


def test_the_acts_log_marks_a_proactive_act():
    assert hq_acts.append(
        {"pid": "a1", "state": "deciding", "via": "initiative", "proactive": True}
    )
    assert hq_acts.append({"pid": "a2", "state": "deciding", "via": "initiative", "proactive": 1})
    rows = {r["pid"]: r for r in hq_acts._lines(hq_acts.path())}
    assert rows["a1"]["proactive"] is True and "proactive" not in rows["a2"]


# ---- the store ----------------------------------------------------------------------------------


def test_a_proactive_conversation_is_marked_and_its_turns_name_why_they_woke():
    cid = ask_store.create(initiative={"proactive": True}, title=hq_proactive.TITLE)
    (row,) = [c for c in ask_store.list_conversations() if c["id"] == cid]
    assert row["title"] == hq_proactive.TITLE and row["started_by_hq"] == {"proactive": True}
    base = {"type": "user", "turn_id": str(uuid.uuid4()), "text": "x", "qd": "0" * 64}
    base.update(contact="off", via="initiative")
    for bad in (
        {"proactive": True},
        {"proactive": True, "trigger": "schedule"},
        {"proactive": 1, "trigger": "event"},
        {"proactive": True, "trigger": "event", "instruction": "in_0123456789ab"},
    ):
        with pytest.raises(ValueError):
            ask_store.append(cid, {**base, "initiative": bad})
    ask_store.append(cid, {**base, "initiative": {"proactive": True, "trigger": "next_look"}})
    for bad in ({"proactive": True, "x": 1}, {"proactive": False}):
        with pytest.raises(ValueError):
            ask_store.create(initiative=bad, title="x")


# ---- a real turn --------------------------------------------------------------------------------


def _run_real(live, trigger="next_look") -> tuple[str, str]:
    async def go():
        return await hq_proactive.start(trigger, [], app=live.app)

    got = live.c.portal.call(go)
    assert got is not None
    cid, turn_id = got
    end = time.monotonic() + 15
    while True:
        (t,) = [t for t in live.get(cid)["turns"] if t["turn_id"] == turn_id]
        # The grant goes in the turn's done callback, just after its end is stored.
        over = t["status"] != "pending" and cid not in hq_proactive._GRANTS
        if over or time.monotonic() > end:
            return cid, turn_id
        time.sleep(0.05)


def _switch_on(live) -> None:
    r = live.c.put("/api/hq/proactive", json={"revision": 0, "enabled": True}, headers=live.hdr)
    assert r.status_code == 200, r.text
    r = live.c.put(
        "/api/hq/authority",
        json={"revision": hq_authority.view()["revision"], "classes": {"reversible": "act"}},
        headers=live.hdr,
    )
    assert r.status_code == 200, r.text


def test_a_real_proactive_turn_renames_inside_battlelab_and_sets_its_next_look(live, ai):
    pid = _project(live, "a-rent")
    _switch_on(live)
    ai(
        calls(("list_projects", {})),
        call(
            "propose_project_change",
            {"action": "rename", "project_index": 0, "name": "a-rent-2"},
            cid="p",
        ),  # fmt: skip
        call("set_next_look", {"in_minutes": 60, "reason": "see the rent project"}, cid="n"),
        answer("Renamed it."),
    )
    cid, turn_id = _run_real(live)
    assert projects.load()[pid].name == "a-rent-2"
    (act,) = hq_acts.recent()
    assert act["state"] == "done" and act["via"] == "initiative" and act.get("proactive") is True
    (t,) = [t for t in live.get(cid)["turns"] if t["turn_id"] == turn_id]
    assert t["via"] == "initiative" and t["initiative"] == {
        "proactive": True,
        "trigger": "next_look",
    }
    assert live.get(cid)["started_by_hq"] == {"proactive": True}
    nl = hq_proactive._read_state()["next_look"]
    assert nl["reason"] == "see the rent project"
    assert hq_initiative_turns.running() is None and hq_proactive._GRANTS == {}
    # Telling the Commander: P13's notice (R10), in HQ's own guarded words, named as this mode.
    from agent_sessions import hq_tasks

    (rec,) = hq_tasks.notify_unseen(cid, turn_id)
    assert rec["reason"] == "Renamed it."
    assert rec["source"]["id"] == "proactive" and rec["source"]["name"] == hq_proactive.TITLE


def test_turn_min_stops_the_running_proactive_turn_only(pw, monkeypatch):
    """Past ``turn_min`` the pass sets the turn's stop flag (`request_stop`, which also cancels
    the model request in flight, #2076); an instruction's turn is never stopped by it."""
    _on(turn_min=2)
    asked = []
    monkeypatch.setattr(ask_orchestrator, "request_stop", lambda *a, **k: asked.append(a) or True)
    live = SimpleNamespace(done=lambda: False)
    monkeypatch.setitem(hq_initiative_turns._RUNNING, "turn", ("ask_p", "t1", live))
    start = 1000.0
    with monkeypatch.context() as m:
        m.setitem(hq_proactive._GRANTS, "ask_p", (hq_authority.snapshot(), 1, start))
        assert hq_proactive.overdue(lambda: start + 119) is False and asked == []
        assert hq_proactive.overdue(lambda: start + 121) is True
        assert asked == [("ask_p", "t1")]
    asked.clear()  # not a proactive turn: turn_min doesn't apply
    assert hq_proactive.overdue(lambda: start + 10_000) is False and asked == []
