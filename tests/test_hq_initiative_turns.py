"""HQ on its own, slice 2 (#2726, epic #2494 P13): turns HQ starts itself.

Pinned here: a conversation started by HQ names its instruction, is titled by it, and its turns must
name it (closed shape); the grant of a self-started turn refuses every act once the switch, the
instruction, the Commander's Authority block or the password moved; by default (R2 of #2494 comment
162544) it follows the Commander's own Authority block with D4, and with the optional stricter row
on, the row decides and after untrusted text only reversible changes and starts act; no card of its
own (N1, approved in #2494 comment 164571); nothing starts while the safeguard
layer is paused, and each start takes a slot of its turn budget (`hq_safeguards`, #2740's
interface); schedules fire once, catch up at most once and only when recent, session and
notification edges start from a baseline; the loop does nothing while the switch is off, claims a
run durably before the turn begins, starts one at a time, holds at the turn budget and says so once
a day; and through a real turn, a reversible change runs (logged as HQ's own, naming its
instruction) while, with the stricter row on, one outside the instruction's projects, and always a
memory write and the screen, stay with the Commander.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import json
import time
import uuid
from types import SimpleNamespace

import pytest

from agent_sessions import (
    ask_orchestrator,
    ask_store,
    hq_acts,
    hq_authority,
    hq_identity,
    hq_initiative,
    hq_initiative_turns,
    hq_proactive,
    hq_safeguards,
    hq_tasks,
    notifications,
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

KNOWN = lambda: {"p1", "p2"}  # noqa: E731


@pytest.fixture
def pw(monkeypatch):
    """The live password holder `hq_identity` reads (#2739), bound for this test only."""
    box = {"hash": "pbkdf2_sha256$1$aa$bb"}
    cfg = SimpleNamespace(secret_key="k" * 32, password_hash=box["hash"])
    monkeypatch.setitem(hq_identity._AUTH, "cfg", cfg)
    monkeypatch.setitem(hq_identity._AUTH, "password", box)
    return box


def _instruction(projects_=("p1",), **over) -> dict:
    body = {
        "title": "Tidy the rent project",
        "text": "Keep the rent project tidy: rename and file what finished.",
        "triggers": [{"kind": "schedule", "every": "hours", "hours": 1}],
        "projects": list(projects_),
        **over,
    }
    return hq_initiative.create(body, known=lambda: set(projects_) | {"p1", "p2"})


def _on() -> dict:
    rev = hq_initiative.view()["revision"]
    return hq_initiative.update_settings({"revision": rev, "enabled": True})


def _strict() -> dict:
    rev = hq_initiative.view()["revision"]
    return hq_initiative.update_settings({"revision": rev, "strict": True})


def _preset(name: str) -> None:
    hq_authority.update({"revision": hq_authority.view()["revision"], "preset": name})


def _grant(iid: str, cid: str = "", stopped=None) -> hq_initiative_turns.InitiativeGrant:
    doc = hq_initiative.load()
    row = next(i for i in doc["instructions"] if i["id"] == iid)
    ctx = hq_initiative_turns.Context(
        instruction=iid,
        revision=row["revision"],
        settings_rev=doc["settings"]["revision"],
        authority_rev=hq_authority.snapshot().revision,
        projects=frozenset(row["projects"]),
        title=row["title"],
        trigger="schedule",
    )
    s = doc["settings"]
    return hq_initiative_turns.InitiativeGrant(
        ctx, hq_initiative_turns._snapshot(s), cid, stopped or (lambda: False), s["strict"]
    )


# ---- the store ----------------------------------------------------------------------------------


def test_a_conversation_started_by_hq_names_its_instruction_and_is_titled_by_it():
    ref = {"instruction": "in_0123456789ab", "revision": 2}
    cid = ask_store.create(initiative=ref, title="Tidy the rent project")
    (row,) = [c for c in ask_store.list_conversations() if c["id"] == cid]
    assert row["title"] == "Tidy the rent project"
    assert row["started_by_hq"] == {"instruction": "in_0123456789ab"}
    plain = ask_store.create()
    (other,) = [c for c in ask_store.list_conversations() if c["id"] == plain]
    assert "started_by_hq" not in other


@pytest.mark.parametrize(
    "ref",
    [
        {"instruction": "in_0123456789ab"},
        {"instruction": "nope", "revision": 1},
        {"instruction": "in_0123456789ab", "revision": True},
        {"instruction": "in_0123456789ab", "revision": 1, "extra": 1},
    ],
)
def test_a_malformed_instruction_reference_is_refused(ref):
    with pytest.raises(ValueError):
        ask_store.create(initiative=ref, title="x")


def test_only_a_self_started_turn_names_an_instruction():
    ref = {"instruction": "in_0123456789ab", "revision": 1, "trigger": "schedule"}
    cid = ask_store.create()
    base = {"type": "user", "turn_id": str(uuid.uuid4()), "text": "x", "qd": "0" * 64}
    base["contact"] = "off"
    with pytest.raises(ValueError):
        ask_store.append(cid, {**base, "initiative": ref})  # typed: never
    with pytest.raises(ValueError):
        ask_store.append(cid, {**base, "via": "initiative"})  # self-started: always
    with pytest.raises(ValueError):
        ask_store.append(cid, {**base, "via": "initiative", "initiative": {**ref, "trigger": "x"}})
    ask_store.append(cid, {**base, "via": "initiative", "initiative": ref})
    (user,) = [r for r in ask_store.read(cid) if r.get("type") == "user"]
    assert user["initiative"] == ref and user["via"] == "initiative"


# ---- the grant ----------------------------------------------------------------------------------


def test_by_default_the_grant_follows_the_commanders_authority_block(pw):
    row = _instruction()
    _on()
    _preset("standard")
    g = _grant(row["id"])
    assert g.strict is False and g.snapshot == hq_authority.snapshot()
    assert g.admits("reversible") == ""
    for klass in ("starts", "destructive", "external"):
        assert g.admits(klass) == "the Commander's Authority setting asks first for this"
    _preset("full")
    g = _grant(row["id"])
    # Full control: every class that can act does, as on a turn the Commander typed …
    for klass in hq_authority.CLASSES:
        assert (g.admits(klass) == "") is (klass in hq_authority.ACTABLE), klass
    # … and after untrusted text D4 holds the risky ones, as it does there.
    assert g.admits("starts", True) == hq_authority.TAINT_REASON
    assert g.admits("reversible", True) == ""


def test_the_grant_under_the_stricter_row_acts_only_while_everything_it_began_under_holds(pw):
    row = _instruction()
    _on()
    _strict()
    g = _grant(row["id"])
    assert g.strict is True
    assert g.admits("reversible") == "" and g.admits("starts") == ""
    assert g.admits("destructive") == hq_initiative_turns.ASKS_REASON
    for locked in ("external", "widens", "runs_commands"):
        assert g.admits(locked) == hq_initiative_turns.ASKS_REASON
    # After untrusted text only routing and filing act.
    hq_initiative.update_settings(
        {"revision": hq_initiative.view()["revision"], "classes": {"destructive": "act"}}
    )
    g = _grant(row["id"])
    assert g.admits("destructive") == ""
    assert g.admits("destructive", True) == hq_initiative_turns.TAINT_REASON
    assert g.admits("starts", True) == "" and g.admits("reversible", True) == ""
    # The instruction edited: its turn stops acting.
    hq_initiative.update(
        row["id"],
        {**{k: row[k] for k in ("title", "text", "triggers", "projects")}, "revision": 1,
         "text": "Something else."},
        known=KNOWN,
    )  # fmt: skip
    assert g.admits("reversible") == hq_initiative_turns.INSTRUCTION_REASON


def test_the_grant_refuses_after_pause_authority_change_password_change_and_stop(pw):
    row = _instruction()
    _on()
    g = _grant(row["id"])
    hq_authority.update({"revision": hq_authority.view()["revision"], "preset": "standard"})
    assert g.admits("reversible") == hq_initiative_turns.AUTHORITY_REASON
    g = _grant(row["id"])
    stop = {"on": False}
    g = _grant(row["id"], stopped=lambda: stop["on"])
    stop["on"] = True
    assert g.admits("reversible") == hq_initiative_turns.STOPPED_REASON
    g = _grant(row["id"])
    pw["hash"] = "pbkdf2_sha256$1$cc$dd"
    assert g.admits("reversible") == hq_initiative_turns.OFF_REASON
    pw["hash"] = "pbkdf2_sha256$1$aa$bb"
    assert g.admits("reversible") == ""
    hq_initiative.pause()
    assert g.admits("reversible") == hq_initiative_turns.OFF_REASON


def test_a_paused_instruction_stops_its_turn_acting(pw):
    row = _instruction()
    _on()
    g = _grant(row["id"])
    hq_initiative.update(
        row["id"],
        {**{k: row[k] for k in ("title", "text", "triggers", "projects")}, "revision": 1,
         "paused": True},
        known=KNOWN,
    )  # fmt: skip
    assert g.admits("reversible") == hq_initiative_turns.INSTRUCTION_REASON


def test_no_grant_without_a_running_self_started_turn(pw):
    _instruction()
    _on()
    assert hq_initiative_turns.grant_for("c" * 32) is None
    assert ask_orchestrator._act_grant("c" * 32, "initiative", None, None) is None


# ---- triggers -----------------------------------------------------------------------------------


def test_a_schedule_records_a_baseline_then_fires_once_and_catches_up_only_when_recent():
    row = {"triggers": [{"kind": "schedule", "every": "hours", "hours": 1}]}
    fired: dict = {}
    t0 = 1_800_000_000.0
    assert hq_initiative_turns.due_schedules(row, fired, t0) is False  # baseline
    assert hq_initiative_turns.due_schedules(row, fired, t0 + 60) is False
    assert hq_initiative_turns.due_schedules(row, fired, t0 + 3700) is True
    assert hq_initiative_turns.due_schedules(row, fired, t0 + 3710) is False  # once
    # Down for a day: the missed time is too old to catch up, and the clock moves on.
    late = t0 + 3710 + 86400
    assert hq_initiative_turns.due_schedules(row, fired, late) is False
    assert hq_initiative_turns.due_schedules(row, fired, late + 30) is False


def _card(key, pid, needs=False):
    return {
        "id": key,
        "project": {"kind": "project", "id": pid, "name": pid},
        "intervention_required": needs,
    }


def test_session_edges_start_from_a_baseline():
    sessions: dict = {}
    now = 1_800_000_000.0
    cards = [_card("claude:a", "p1"), {"id": "claude:b", "project": {"kind": "folder"}}]
    ev = hq_initiative_turns.session_events(cards, {"claude:a": now - 100}, sessions, now, 30)
    assert ev == [] and "claude:b" not in sessions  # first sight; no project: never watched
    # New output, still busy: nothing yet; once quiet, finished.
    ev = hq_initiative_turns.session_events(cards, {"claude:a": now + 5}, sessions, now + 10, 30)
    assert ev == []
    ev = hq_initiative_turns.session_events(cards, {"claude:a": now + 5}, sessions, now + 60, 30)
    assert ev == [{"kind": "session_finished", "key": "claude:a", "project": "p1", "at": now + 5}]
    ev = hq_initiative_turns.session_events(cards, {"claude:a": now + 5}, sessions, now + 90, 30)
    assert ev == []
    ev = hq_initiative_turns.session_events(
        [_card("claude:a", "p1", needs=True)], {"claude:a": now + 5}, sessions, now + 120, 30
    )
    assert ev == [{"kind": "session_needs_you", "key": "claude:a", "project": "p1", "at": now + 90}]


def _sources(monkeypatch, cards: dict, rows: list) -> hq_initiative_turns.Loop:
    """A loop whose session and bell reads are these (``cards["v"]``, ``rows``)."""
    loop = hq_initiative_turns.Loop(app=object())
    monkeypatch.setattr(loop, "_cards", lambda activity, now: cards["v"])
    monkeypatch.setattr(loop, "_bell_rows", lambda: list(rows))
    monkeypatch.setattr(loop, "_mission_projects", lambda: {})
    return loop


def _edit(iid: str, **over) -> dict:
    cur = next(i for i in hq_initiative.view()["instructions"] if i["id"] == iid)
    body = {k: cur[k] for k in ("title", "text", "triggers", "projects")}
    return hq_initiative.update(
        iid, {**body, **over, "revision": cur["revision"]}, known=lambda: {"p1", "p2"}
    )


def _backdate(iid: str, at: float) -> None:
    with hq_initiative._locked() as doc:
        next(i for i in doc["instructions"] if i["id"] == iid)["updated_at"] = at
        hq_initiative._save(doc)


def test_an_edit_drops_what_was_pending_for_the_old_revision(pw, monkeypatch):
    """Hermes on #2766: a trigger held behind a running turn belongs to the revision that watched
    it. Moving the instruction to another project drops it; the new revision never starts from
    an event it doesn't watch."""
    row = _instruction(("p1",), triggers=[{"kind": "notification"}])
    _on()
    rows: list = []
    loop = _sources(monkeypatch, {"v": [_card("claude:a", "p1")]}, rows)
    now = time.time()
    loop._gather(hq_initiative.load(), {}, now)  # the bell's baseline
    rows.append({"ts": now + 1, "source": {"kind": "session", "id": "claude:a"}})
    loop._gather(hq_initiative.load(), {}, now + 2)
    assert loop.pending[row["id"]]["events"][0]["key"] == "claude:a"
    _edit(row["id"], projects=["p2"])
    loop._gather(hq_initiative.load(), {}, now + 3)
    assert loop.pending == {}
    # Removing the trigger the same way: nothing pending, nothing new.
    rows.append({"ts": time.time() + 4, "source": {"kind": "session", "id": "claude:a"}})
    _edit(row["id"], triggers=[{"kind": "schedule", "every": "hours", "hours": 1}])
    loop._gather(hq_initiative.load(), {}, time.time() + 5)
    assert loop.pending == {}


def test_a_new_instruction_does_not_take_activity_from_before_it_was_saved(pw, monkeypatch):
    older = _instruction(("p1",), triggers=[{"kind": "session_finished"}])
    now = time.time()
    _backdate(older["id"], now - 1000)
    _on()
    loop = _sources(monkeypatch, {"v": [_card("claude:a", "p1")]}, [])
    loop._gather(hq_initiative.load(), {"claude:a": now - 200}, now - 150)  # baseline
    # The session finished at now - 50; the newer instruction is saved after that.
    newer = _instruction(("p1",), title="Newer", triggers=[{"kind": "session_finished"}])
    loop._gather(hq_initiative.load(), {"claude:a": now - 50}, time.time())
    assert set(loop.pending) == {older["id"]}
    assert newer["id"] not in loop.pending


def test_a_new_revision_starts_its_schedules_from_a_fresh_baseline(pw, monkeypatch):
    row = _instruction(("p1",))
    _on()
    loop = _sources(monkeypatch, {"v": []}, [])
    now = time.time()
    loop._gather(hq_initiative.load(), {}, now)  # baseline
    _edit(row["id"], text="Keep the rent project tidy, and say what you filed.")
    loop._gather(hq_initiative.load(), {}, now + 3700)
    assert loop.pending == {}  # the edit's revision only took its baseline
    loop._gather(hq_initiative.load(), {}, now + 3700 + 3700)
    assert loop.pending[row["id"]]["trigger"] == "schedule"


def test_notification_edges_count_only_known_sources_after_the_baseline():
    rows = [
        {"ts": 10.0, "source": {"kind": "session", "id": "claude:a"}},
        {"ts": 20.0, "source": {"kind": "session", "id": "claude:z"}},
        {"ts": 30.0, "source": {"kind": "mission", "id": "m1"}},
        {"ts": 40.0, "source": {"kind": "hq", "id": "initiative"}},
    ]
    ev, newest = hq_initiative_turns.notification_events(rows, None, {"claude:a": "p1"}, {})
    assert ev == [] and newest == 40.0
    ev, newest = hq_initiative_turns.notification_events(
        rows, 5.0, {"claude:a": "p1"}, {"m1": "p2"}
    )
    assert ev == [
        {"kind": "notification", "key": "claude:a", "project": "p1", "at": 10.0},
        {"kind": "notification", "key": "", "project": "p2", "at": 30.0},
    ]


# ---- the loop -----------------------------------------------------------------------------------


class _Task:
    def done(self) -> bool:
        return False

    def add_done_callback(self, fn) -> None:
        pass


@pytest.fixture
def begun(monkeypatch):
    """`ask_orchestrator.begin` recorded, never run; the operator identity always minted."""
    got: list[dict] = []

    async def fake_begin(cid, turn_id, text, **kw):
        got.append({"cid": cid, "turn_id": turn_id, "text": text, **kw})
        return _Task(), None

    monkeypatch.setattr(ask_orchestrator, "begin", fake_begin)
    monkeypatch.setattr(hq_identity, "mint", lambda: object())
    monkeypatch.setitem(hq_initiative_turns._RUNNING, "turn", None)
    monkeypatch.setattr(hq_initiative_turns, "_CONTEXTS", {})
    # `_Task` never ends, so nothing would take a proactive turn's grant back.
    monkeypatch.setattr(hq_proactive, "_GRANTS", {})
    return got


def _loop(now: float) -> hq_initiative_turns.Loop:
    clock = {"now": now}
    loop = hq_initiative_turns.Loop(app=object(), clock=lambda: clock["now"])
    loop.clock_box = clock  # type: ignore[attr-defined]
    return loop


def test_the_loop_does_nothing_while_the_switch_is_off(pw, begun):
    _instruction()
    loop = _loop(time.time())
    for _ in range(3):
        assert asyncio.run(loop.pass_once()) is None
        loop.clock_box["now"] += 7200
    assert begun == [] and hq_initiative_turns.runs() == []
    loop.release()


def test_the_loop_claims_then_starts_one_turn_naming_its_instruction(pw, begun):
    row = _instruction()
    _on()
    loop = _loop(time.time())
    assert asyncio.run(loop.pass_once()) is None  # the baseline
    loop.clock_box["now"] += 3700
    cid, turn_id = asyncio.run(loop.pass_once())
    (b,) = begun
    assert b["via"] == "initiative" and b["operator"] is not None
    assert b["initiative"] == {"instruction": row["id"], "revision": 1, "trigger": "schedule"}
    assert "not the Commander" in b["text"] and json.dumps(row["text"]) in b["text"]
    (run,) = hq_initiative_turns.runs()
    assert run["instruction"] == row["id"] and run["cid"] == cid and run["turn_id"] == turn_id
    (conv,) = [c for c in ask_store.list_conversations() if c["id"] == cid]
    assert conv["started_by_hq"] == {"instruction": row["id"]}
    # One at a time: while it runs, nothing else starts.
    loop.clock_box["now"] += 3700
    assert asyncio.run(loop.pass_once()) is None and len(begun) == 1
    # Once it is over, the same conversation takes the next one.
    hq_initiative_turns._RUNNING["turn"] = None
    loop.clock_box["now"] += 3700
    again = asyncio.run(loop.pass_once())
    assert again is not None and again[0] == cid
    loop.release()


def test_a_failed_claim_starts_nothing(pw, begun, monkeypatch):
    _instruction()
    _on()
    monkeypatch.setattr(hq_initiative_turns, "_claim", lambda row: False)
    loop = _loop(time.time())
    asyncio.run(loop.pass_once())
    loop.clock_box["now"] += 3700
    assert asyncio.run(loop.pass_once()) is None and begun == []
    loop.release()


def test_at_the_turn_budget_hq_holds_and_says_so_once(pw, begun, monkeypatch):
    _instruction()
    _on()
    _turn_limit(1)
    now = time.time()
    lt = time.localtime(now)
    # Noon today, so the passes below stay on one local day.
    noon = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 12, 0, 0, 0, 0, -1))
    loop = _loop(noon - 4 * 3700)
    asyncio.run(loop.pass_once())
    loop.clock_box["now"] += 3700
    assert asyncio.run(loop.pass_once()) is not None
    hq_initiative_turns._RUNNING["turn"] = None
    for _ in range(2):
        loop.clock_box["now"] += 3700
        assert asyncio.run(loop.pass_once()) is None
    assert len(begun) == 1
    held = [
        n
        for n in notifications.listing()["notifications"]
        if str(n.get("action_id", "")).startswith("hq-initiative-cap:")
    ]
    assert len(held) == 1 and "would have started itself" in held[0]["title"]
    assert "started 1 turns on its own in the last hour" in held[0]["reason"]


def test_nothing_starts_while_the_safeguards_are_paused(pw, begun, monkeypatch):
    _instruction()
    _on()
    monkeypatch.setattr(hq_safeguards, "paused", lambda: {"by": "app"})
    loop = _loop(time.time())
    asyncio.run(loop.pass_once())
    loop.clock_box["now"] += 3700
    assert asyncio.run(loop.pass_once()) is None and begun == []
    loop.release()
    loop.release()


def test_only_one_process_runs_the_loop(pw, begun):
    _instruction()
    _on()
    a, b = _loop(time.time()), _loop(time.time())
    asyncio.run(a.pass_once())
    assert a._fd is not None
    asyncio.run(b.pass_once())
    assert b._fd is None
    a.release()


# ---- the orchestrator hooks ---------------------------------------------------------------------


def test_a_self_started_turn_is_offered_no_memory_or_screen_tools():
    names = {t["function"]["name"] for t in ask_orchestrator.tool_specs("initiative")}
    typed = {t["function"]["name"] for t in ask_orchestrator.tool_specs(None)}
    refused = {
        n
        for n, t in ask_orchestrator.TOOLS.items()
        if t.kind in ask_orchestrator.INITIATIVE_REFUSED_KINDS
    }
    assert refused and not (names & refused) and names < typed
    assert not names & ask_orchestrator.INITIATIVE_REFUSED_TOOLS and "withdraw_card" not in names


def test_begin_refuses_a_self_started_turn_without_its_instruction():
    cid = ask_store.create()
    for kw in (
        {"via": "initiative"},
        {"via": None, "initiative": {"instruction": "in_0123456789ab", "revision": 1}},
        {"via": "initiative", "initiative": {"instruction": "in_0123456789ab", "revision": 1}},
    ):
        with pytest.raises(ask_orchestrator.TurnError) as e:
            asyncio.run(ask_orchestrator.begin(cid, "t1", "x", working_keys=set(), **kw))
        assert e.value.status == 422


def _turn(grant, *, catalog=(), tainted=False):
    async def cat():
        return list(catalog)

    return SimpleNamespace(
        grant=grant, via="initiative", tainted=tainted, catalog=cat, commands=0, acts=0,
        cid=ask_store.create(), question="Keep the rent project tidy.",
    )  # fmt: skip


def test_by_default_a_change_anywhere_and_a_message_act(pw):
    row = _instruction(("p1",))
    _on()
    _preset("full")
    g = _grant(row["id"])
    t = _turn(g, catalog=[_card("claude:a", "p2")])
    elsewhere = {
        "kind": "operation",
        "op": "project.rename",
        "target": "p2",
        "fields": {"name": "x"},
    }
    assert asyncio.run(ask_orchestrator._act_refusal(t, elsewhere)) == ""
    # N1 (#2494 comment 163551, approved in 164571): no card of its own; a message acts as the
    # Commander's block says.
    assert asyncio.run(ask_orchestrator._act_refusal(t, {"kind": "message"})) == ""
    # D4 after untrusted text, as on a typed turn.
    tainted = _turn(g, catalog=[_card("claude:a", "p2")], tainted=True)
    start = {"kind": "session", "runtime": "api", "project_id": "p2"}
    assert asyncio.run(ask_orchestrator._act_refusal(tainted, start)) == "taint"
    assert asyncio.run(ask_orchestrator._act_refusal(_turn(g), start)) == ""


def _turn_limit(n: int) -> None:
    rev = hq_safeguards.view()["revision"]
    hq_safeguards.update({"revision": rev, "limits": {"turns_hour": n}})


def test_a_self_started_turn_takes_hq_s_own_turn_budget(pw, begun):
    """#2740's real ledger: each self-started start takes one slot of `turns_hour`, HQ's own
    work (`via="initiative"` is not one of the Commander's vias)."""
    _instruction()
    _on()
    assert hq_safeguards.is_own("initiative")
    assert hq_safeguards.usage()["turns_hour"] == 0
    loop = _loop(time.time())
    asyncio.run(loop.pass_once())
    loop.clock_box["now"] += 3700
    assert asyncio.run(loop.pass_once()) is not None and len(begun) == 1
    assert begun[0]["via"] == "initiative"
    assert hq_safeguards.usage()["turns_hour"] == 1
    loop.release()


def test_in_console_mode_a_self_started_message_acts_even_after_untrusted_text(pw, monkeypatch):
    """N1 (#2494 comment 163551, approved in 164571): in console mode a self-started turn follows
    the Commander's block like a typed turn: a message acts, and D4 makes no card."""
    monkeypatch.setattr(hq_authority, "CONSOLE_APPROVED", True)
    row = _instruction(("p1",))
    _on()
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "console"})
    g = _grant(row["id"])
    assert g.snapshot.console
    tainted = _turn(g, catalog=[_card("claude:a", "p2")], tainted=True)
    assert asyncio.run(ask_orchestrator._act_refusal(tainted, {"kind": "message"})) == ""


def test_with_the_stricter_row_an_act_outside_the_instructions_projects_stays_a_card(pw):
    row = _instruction(("p1",))
    _on()
    _strict()
    g = _grant(row["id"])
    inside = {"kind": "operation", "op": "project.rename", "target": "p1", "fields": {"name": "x"}}
    outside = {**inside, "target": "p2"}
    move_out = {
        "kind": "operation",
        "op": "session.move",
        "target": "claude:a",
        "fields": {"project_id": "p2", "project_name": "b"},
    }
    on_session = {"kind": "operation", "op": "session.rename", "target": "claude:a",
                  "fields": {"title": "t"}}  # fmt: skip
    t = _turn(g, catalog=[_card("claude:a", "p1")])
    assert asyncio.run(ask_orchestrator._act_refusal(t, inside)) == ""
    assert asyncio.run(ask_orchestrator._act_refusal(t, outside)) == "outside"
    assert asyncio.run(ask_orchestrator._act_refusal(t, move_out)) == "outside"
    assert asyncio.run(ask_orchestrator._act_refusal(t, on_session)) == ""
    elsewhere = _turn(g, catalog=[_card("claude:a", "p2")])
    assert asyncio.run(ask_orchestrator._act_refusal(elsewhere, on_session)) == "outside"
    start = {"kind": "session", "runtime": "api", "project_id": "p1"}
    assert asyncio.run(ask_orchestrator._act_refusal(t, start)) == ""
    assert asyncio.run(ask_orchestrator._act_refusal(t, {**start, "project_id": ""})) == "outside"
    message = {"kind": "message"}
    assert asyncio.run(ask_orchestrator._act_refusal(t, message)) == "outside"
    assert "outside" in ask_orchestrator.ACT_WAITS


def test_a_self_started_nudge_reaches_any_session_unless_the_stricter_row_is_on(pw):
    row = _instruction(("p1",))
    _on()
    _preset("standard")
    t = _turn(_grant(row["id"]))
    asyncio.run(ask_orchestrator._initiative_nudge_check(t, _card("claude:a", "p2")))
    _strict()
    g = _grant(row["id"])
    t = _turn(g)
    asyncio.run(ask_orchestrator._initiative_nudge_check(t, _card("claude:a", "p1")))
    for card in (_card("claude:a", "p2"), None, {"project": {"kind": "folder", "id": "p1"}}):
        with pytest.raises(ask_orchestrator._ToolRefused) as e:
            asyncio.run(ask_orchestrator._initiative_nudge_check(t, card))
        assert e.value.code == "outside"
    hq_initiative.pause()
    with pytest.raises(ask_orchestrator._ToolRefused) as e:
        asyncio.run(ask_orchestrator._initiative_nudge_check(t, _card("claude:a", "p1")))
    assert e.value.code == "initiative"


#: A session key that parses (`engines.parse_key`).
PARKED = "claude:11111111-2222-4333-8444-555555555555"


def _parked_nudge(monkeypatch, grant, *, interrupt=False, via="initiative", text=None) -> dict:
    """Run the real `_send_nudge` of a self-started turn up to `actuator.deliver`, which records
    what it was handed and delivers nothing: the delivery a test then holds parked."""
    from agent_sessions import actuator, orchestrator_ledger

    card = {
        **_card(PARKED, "p1"),
        "cwd": "/work/rent",
        "title": "rent",
        "engine": "claude",
        "_nudge": {
            "cfg": {"proposal_ttl_minutes": 30, "autonomy": "suggest"},
            "grant": {},
            "precondition": {},
            "supersede": [],
        },
    }

    async def cat():
        return [card]

    async def one(key):  # `_Turn.card` (#2788): one session's card, as the catalog holds it
        return card if key == card["id"] else None

    async def no_drive(*a, **k):
        return None

    async def appended(*a, **k):
        return None

    got: dict = {}

    async def deliver(action_id, **kw):
        got.update(kw)
        return {"id": action_id, "state": "delivered"}

    monkeypatch.setattr(ask_orchestrator, "_nudge_to_drive", no_drive)
    monkeypatch.setattr(ask_orchestrator, "_nudge_refusal", lambda *a, **k: None)
    monkeypatch.setattr(ask_orchestrator, "_append", appended)
    monkeypatch.setattr(
        orchestrator_ledger, "append_batch_for_free_sessions", lambda recs, **k: (recs, [])
    )
    monkeypatch.setattr(actuator, "deliver", deliver)
    turn = SimpleNamespace(
        grant=grant, via=via, tainted=False, catalog=cat, card=one, keys={PARKED},
        cid=ask_store.create(), turn_id="t1", app=None, matches={}, cards=0,
    )  # fmt: skip
    args = {"key": PARKED, "text": text or "File the finished rent notes."}
    if interrupt:
        args["interrupt"] = True
    asyncio.run(ask_orchestrator._send_nudge(turn, args))
    return got


def _fence_says(got: dict) -> tuple[tuple[bool, str], object]:
    return got["authority"]({"enabled": True, "autonomy": "suggest"}), got["extra_fingerprint"]()


@pytest.mark.parametrize("change", ["pause", "stop", "edit", "moved", "safeguards"])
def test_a_parked_self_started_nudge_is_refused_at_the_write_fence(pw, monkeypatch, change):
    """Hermes on #2766: the grant goes through the actuator's final guard AND its write-fence
    fingerprint, so a change while the send waits refuses it before byte one, not only before
    the waits."""
    row = _instruction(("p1",))
    _on()
    _preset("standard")
    if change == "moved":
        _strict()
    stop = {"v": False}
    project = {"id": "p1"}
    monkeypatch.setattr(hq_initiative_turns, "session_project", lambda key, cwd: project["id"])
    got = _parked_nudge(monkeypatch, _grant(row["id"], stopped=lambda: stop["v"]))
    assert got["attended"] is False  # nobody is behind a turn HQ started itself
    (ok, why), before = _fence_says(got)
    assert ok and why == "" and before == ""
    if change == "pause":
        hq_initiative.pause()
    elif change == "stop":
        stop["v"] = True
    elif change == "edit":
        cur = next(i for i in hq_initiative.view()["instructions"] if i["id"] == row["id"])
        body = {k: cur[k] for k in ("title", "text", "triggers", "projects")}
        hq_initiative.update(row["id"], {**body, "revision": cur["revision"]},
                             known=lambda: {"p1", "p2"})  # fmt: skip
    elif change == "safeguards":
        # #2740's runaway guard (or Stop) pauses HQ while the send waits (Hermes 10139).
        hq_safeguards._pause("a test pause", "guard")
    else:
        project["id"] = "p2"  # moved out of the instruction's projects while the send waited
    (ok, why), after = _fence_says(got)
    assert not ok and why and after != before


def _limit(**kw) -> None:
    rev = hq_safeguards.view()["revision"]
    hq_safeguards.update({"revision": rev, "limits": kw})


def test_a_direct_self_started_nudge_counts_against_hq_s_own_limits(pw, monkeypatch):
    """Hermes 10139: a send outside the drive takes #2740's act, repeat and session-send budgets
    like any act of HQ's own; at the Commander's limit it is refused, HQ pauses with one notice,
    and nothing is recorded or sent."""
    row = _instruction(("p1",))
    _on()
    _preset("standard")
    _limit(starts_hour=1)
    got = _parked_nudge(monkeypatch, _grant(row["id"]))
    assert got and hq_safeguards.usage()["starts_hour"] == 1
    assert hq_safeguards.usage()["acts_10min"] == 1 and hq_safeguards.usage()["repeats_hour"] == 1
    with pytest.raises(ask_orchestrator._ToolRefused) as e:
        _parked_nudge(monkeypatch, _grant(row["id"]), text="And the March notes.")
    assert e.value.code == "safeguards" and "paused itself" in str(e.value)
    assert hq_safeguards.paused() is not None and hq_safeguards.usage()["starts_hour"] == 1
    # Paused: the next self-started send is refused before anything is recorded.
    with pytest.raises(ask_orchestrator._ToolRefused) as e:
        _parked_nudge(monkeypatch, _grant(row["id"]), text="One more.")
    assert e.value.code == "safeguards"


def test_the_commanders_own_send_is_never_counted_or_fenced_by_the_safeguards(pw, monkeypatch):
    _limit(starts_hour=1)
    hq_safeguards._pause("a test pause", "guard")
    got = _parked_nudge(monkeypatch, None, via=None)
    assert got["attended"] is True and got["extra_fingerprint"] is None
    assert got["authority"] is ask_orchestrator._hq_authority
    assert hq_safeguards.usage()["starts_hour"] == 0


def test_a_self_started_nudge_never_stops_a_running_turn(pw, monkeypatch):
    row = _instruction(("p1",))
    _on()
    _preset("standard")
    with pytest.raises(ask_orchestrator._ToolRefused) as e:
        _parked_nudge(monkeypatch, _grant(row["id"]), interrupt=True)
    assert e.value.code == "initiative"


def test_the_acts_log_names_the_instruction_of_a_self_started_act():
    assert hq_acts.append(
        {"pid": "a1", "state": "deciding", "via": "initiative", "instruction": "in_0123456789ab"}
    )
    assert hq_acts.append({"pid": "a2", "state": "deciding", "via": "initiative",
                           "instruction": "../etc"})  # fmt: skip
    rows = {r["pid"]: r for r in hq_acts._lines(hq_acts.path())}
    assert rows["a1"]["via"] == "initiative" and rows["a1"]["instruction"] == "in_0123456789ab"
    assert "instruction" not in rows["a2"]
    assert hq_acts.append({"pid": "a3", "state": "deciding", "via": "anything"})
    assert hq_acts._lines(hq_acts.path())[-1]["via"] == "typed"


def test_a_self_started_turn_is_listed_by_its_instruction_and_rings_only_when_it_waits():
    ref = {"instruction": "in_0123456789ab", "revision": 1}
    cid = ask_store.create(initiative=ref, title="Tidy the rent project")
    now = time.time()
    user = {"type": "user", "text": "[BattleLab, not the Commander: …]", "qd": "0" * 64}
    user.update(contact="off", via="initiative", initiative={**ref, "trigger": "schedule"})
    tid = str(uuid.uuid4())
    ask_store.append(cid, {**user, "turn_id": tid})
    ask_store.append(cid, {"type": "status", "turn_id": tid, "status": "done", "ts": now})
    assert hq_tasks.notify_unseen(cid) == []
    rows = hq_tasks._conversation_rows(cid)
    assert rows[0]["question"] == "" and rows[0]["conversation"] == "Tidy the rent project"


# ---- a real turn --------------------------------------------------------------------------------


def _run_real(live, row: dict) -> tuple[str, str]:
    settings = hq_initiative.load()["settings"]

    async def go():
        return await hq_initiative_turns.start(row, settings, "schedule", [], app=live.app)

    got = live.c.portal.call(go)
    assert got is not None
    cid, turn_id = got
    end = time.monotonic() + 15
    while True:
        (t,) = [t for t in live.get(cid)["turns"] if t["turn_id"] == turn_id]
        if t["status"] != "pending" or time.monotonic() > end:
            return cid, turn_id
        time.sleep(0.05)


def _route_instruction(live, pids: list[str], *, strict: bool = True) -> dict:
    body = {"revision": 0, "enabled": True, "strict": strict}
    r = live.c.put("/api/hq/initiative", json=body, headers=live.hdr)
    assert r.status_code == 200, r.text
    body = {
        "title": "Tidy the rent project",
        "text": "Keep the rent project tidy.",
        "triggers": [{"kind": "schedule", "every": "hours", "hours": 1}],
        "projects": pids,
    }
    r = live.c.post("/api/hq/instructions", json=body, headers=live.hdr)
    assert r.status_code == 201, r.text
    return hq_initiative.get(r.json()["instruction"]["id"])


def test_a_real_self_started_turn_runs_a_rename_inside_its_project(live, ai):
    pid = _project(live, "a-rent")
    row = _route_instruction(live, [pid])
    ai(
        calls(("list_projects", {})),
        call(
            "propose_project_change",
            {"action": "rename", "project_index": 0, "name": "a-rent-2"},
            cid="p",
        ),  # fmt: skip
        answer("Renamed."),
    )
    cid, turn_id = _run_real(live, row)
    assert projects.load()[pid].name == "a-rent-2"
    (act,) = hq_acts.recent()
    assert act["state"] == "done" and act["via"] == "initiative"
    assert act["instruction"] == row["id"] and act["conversation"] == cid
    (t,) = [t for t in live.get(cid)["turns"] if t["turn_id"] == turn_id]
    assert t["via"] == "initiative" and t["status"] == "done"
    assert hq_initiative_turns.running() is None and hq_initiative_turns._CONTEXTS == {}


def test_a_real_self_started_turn_leaves_another_projects_change_on_a_card(live, ai):
    mine = _project(live, "a-rent")
    other = _project(live, "b-other")
    row = _route_instruction(live, [mine])
    script = ai(
        calls(("list_projects", {})),
        call(
            "propose_project_change",
            {"action": "rename", "project_index": 1, "name": "b-other-2"},
            cid="p",
        ),  # fmt: skip
        answer("It waits for the Commander."),
    )
    cid, _turn_id = _run_real(live, row)
    assert projects.load()[other].name == "b-other"
    result = json.loads(script.tool_results(2)[-1]["content"])
    assert result["ran"] is False and "outside the projects" in result["why_not"]
    (card,) = [p for t in live.get(cid)["turns"] for p in t["proposals"]]
    assert card["state"] == "pending"
    assert hq_acts.recent() == []


def test_a_real_self_started_turn_follows_the_commanders_block_by_default(live, ai):
    mine = _project(live, "a-rent")
    other = _project(live, "b-other")
    r = live.c.put("/api/hq/authority", json={"revision": 0, "preset": "standard"},
                   headers=live.hdr)  # fmt: skip
    assert r.status_code == 200, r.text
    row = _route_instruction(live, [mine], strict=False)
    ai(
        calls(("list_projects", {})),
        call(
            "propose_project_change",
            {"action": "rename", "project_index": 1, "name": "b-other-2"},
            cid="p",
        ),  # fmt: skip
        answer("Renamed."),
    )
    _run_real(live, row)
    # R2: a reversible change acts under Standard, like a turn the Commander typed, wherever it is.
    assert projects.load()[other].name == "b-other-2"
    (act,) = hq_acts.recent()
    assert act["via"] == "initiative" and act["instruction"] == row["id"]


def test_a_real_self_started_turn_after_pause_runs_nothing(live, ai, monkeypatch):
    pid = _project(live, "a-rent")
    row = _route_instruction(live, [pid])

    real = hq_initiative_turns.InitiativeGrant.admits

    def paused_first(self, klass, tainted=False):
        hq_initiative.pause()
        return real(self, klass, tainted)

    monkeypatch.setattr(hq_initiative_turns.InitiativeGrant, "admits", paused_first)
    ai(
        calls(("list_projects", {})),
        call(
            "propose_project_change",
            {"action": "rename", "project_index": 0, "name": "a-rent-2"},
            cid="p",
        ),  # fmt: skip
        answer("Done."),
    )
    _run_real(live, row)
    assert projects.load()[pid].name == "a-rent"


def test_a_real_self_started_turn_with_something_to_say_rings_once(live, ai, monkeypatch):
    monkeypatch.setattr(hq_tasks, "SETTLE_NOTIFY_GRACE_S", 0.0)
    monkeypatch.setenv("AGENT_SESSIONS_HQ_TASK_NOTICES", "1")
    pid = _project(live, "a-rent")
    row = _route_instruction(live, [pid])
    ai(answer("PR #41 waits for your review."))
    cid, turn_id = _run_real(live, row)
    end = time.monotonic() + 10
    while True:
        rows = [
            n
            for n in notifications.listing()["notifications"]
            if n.get("dispatch") == f"hq-own:{cid}:{turn_id}"
        ]
        if rows or time.monotonic() > end:
            break
        time.sleep(0.05)
    (rec,) = rows
    assert rec["title"] == "HQ on its own: Tidy the rent project"
    assert rec["reason"] == "PR #41 waits for your review."  # R10: in HQ's own words
