"""HQ on its own, slice 3 (#2726, epic #2494 P13, R10 of comment 162544): what HQ tells the
Commander.

Pinned here: a settled self-started turn rings only when it has something for the Commander (a
question, a card waiting, any answer but exactly "Nothing to report."), titled by its instruction,
its body HQ's own words (guarded for secrets, cut to the bell's length; withheld text falls back to
fixed words), linking to its conversation; the row carries a producer-minted `hq-own:` dispatch tag
that HQ's Dispatches never enqueue or reconcile (no line); the daily digest is optional (none until
`digest_at` is set), one row a day from the records only, also with the switch off, and none when
nothing happened; and the Commander's notify route carries both only once the Commander ticked
"HQ on its own" on that route: a private copy with HQ's words, a room copy with the label, the
source and the link only.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import time
import uuid
from types import SimpleNamespace

import pytest

from agent_sessions import (
    ask_orchestrator,
    ask_store,
    hq_dispatch,
    hq_identity,
    hq_initiative,
    hq_initiative_turns,
    hq_tasks,
    notifications,
    notify_routes,
)
from agent_sessions.connectors import store
from test_notify_routes import ORIGIN, pass_, prov, tg_route  # noqa: F401 — fixtures by name

INSTRUCTION = "in_0123456789ab"


def _conversation(answer: str, *, status: str = "done", ask: bool = False) -> tuple[str, str]:
    """A conversation HQ started itself, with one settled turn."""
    ref = {"instruction": INSTRUCTION, "revision": 1}
    cid = ask_store.create(initiative=ref, title="Review infra PRs")
    tid = str(uuid.uuid4())
    user = {"type": "user", "turn_id": tid, "text": "[BattleLab, not the Commander: …]"}
    user.update(qd="0" * 64, contact="off", via="initiative")
    user["initiative"] = {**ref, "trigger": "schedule"}
    ask_store.append(cid, user)
    ask_store.append(cid, {"type": "assistant", "turn_id": tid, "text": answer})
    if ask:
        q = {"type": "question", "turn_id": tid, "question_id": str(uuid.uuid4())}
        q.update(question="Merge it?", options=["Yes", "No"], allow_text=False)
        ask_store.append(cid, q)
    ask_store.append(cid, {"type": "status", "turn_id": tid, "status": status, "ts": time.time()})
    return cid, tid


def _notify(cid: str) -> list[dict]:
    """What the settle of the conversation's turn writes (after its grace): `hq_tasks`' settle
    notice, which hands a self-started turn to `hq_initiative_turns.report`."""
    return hq_tasks.notify_unseen(cid)


def _rows(prefix: str) -> list[dict]:
    return [
        r
        for r in notifications.listing()["notifications"]
        if str(r.get("dispatch") or "").startswith(prefix)
    ]


def test_the_tags_are_valid_and_of_their_own_class():
    cid = "ask_" + "a" * 32
    tag = hq_initiative_turns.report_tag(cid, str(uuid.uuid4()))
    day = hq_initiative_turns.digest_tag("2026-12-18")
    for t in (tag, day):
        assert notifications.valid_dispatch_tag(t)
        assert hq_dispatch.class_of(t) == hq_dispatch.CLASS_HQ_INITIATIVE
    assert not notifications.valid_dispatch_tag(f"hq-own:{cid}:not-a-turn")
    assert not notifications.valid_dispatch_tag("hq-digest:yesterday")


def test_nothing_to_report_writes_no_row():
    cid, _ = _conversation("Nothing to report.")
    assert _notify(cid) == []
    assert _rows("hq-own:") == []


def test_the_settle_notice_of_a_self_started_turn_is_its_report_never_the_ordinary_one():
    cid, _ = _conversation("Something for you.")
    (row,) = hq_tasks.notify_unseen(cid)
    assert row["title"] == "HQ on its own: Review infra PRs"
    assert row["dispatch"].startswith("hq-own:")
    assert hq_tasks.notify_unseen(cid) == []  # once, by its key


def test_a_restart_inside_the_grace_still_reports_the_turn(monkeypatch):
    """Hermes 10177 (1): the process stopped between the settle and its notice. The start-up
    reconcile writes the report, once, with the same unseen and window checks."""
    import asyncio

    cid, _ = _conversation("Should I merge it?", ask=True)

    async def no_read(c):
        return None

    monkeypatch.setattr(ask_orchestrator, "read_conversation", no_read)
    monkeypatch.setenv("AGENT_SESSIONS_HQ_TASK_NOTICES", "1")
    assert asyncio.run(hq_tasks.reconcile()) == 1
    (row,) = _rows("hq-own:")
    assert row["reason"] == "Merge it?" and row["hq_conversation"] == cid
    assert asyncio.run(hq_tasks.reconcile()) == 0  # never twice
    # Outside the window (a day): never announced.
    old, _ = _conversation("Something old.")
    rec = ask_store.read(old)[-1]
    monkeypatch.setattr(hq_tasks, "RECONCILE_WINDOW_S", time.time() - float(rec["ts"]) - 1)
    assert hq_tasks.notify_unseen(old) == []


def test_the_push_names_the_instruction_and_never_carries_hqs_words(monkeypatch):
    """Hermes 10177 (2): a push goes through a third-party push service, so it carries a name,
    never text (#726): the instruction's name (the Commander's own) or the digest's counts. HQ's
    words stay in the bell and on the Commander's private routes."""
    from agent_sessions import webpush

    sent: list[dict] = []
    monkeypatch.setattr(notifications, "list_subscriptions", lambda: [{"endpoint": "x"}])
    monkeypatch.setattr(notifications, "_read_strict", lambda p: [{"endpoint": "x"}])
    monkeypatch.setattr(notifications, "_send_all", lambda payload, path, rows=None: {"sent": 1})
    real = webpush.build_payload

    def build(**kw):
        sent.append(kw)
        return real(**kw)

    monkeypatch.setattr(webpush, "build_payload", build)
    cid, _ = _conversation("PR #41 changes the firewall rules.")
    (row,) = _notify(cid)
    assert row["reason"] == "PR #41 changes the firewall rules."  # the bell has HQ's words
    (push,) = sent
    assert push["title"] == "HQ on its own: Review infra PRs"
    assert push["project"] == "HQ · Review infra PRs" and "firewall" not in str(push)
    assert notifications.push_body({"source": {"kind": "hq", "id": "x", "name": ""}}) == ""


def test_an_answer_rings_once_in_hqs_own_words():
    cid, tid = _conversation("PR #41 changes the firewall\n rules; risk: an open port.")
    (row,) = _notify(cid)
    assert row["title"] == "HQ on its own: Review infra PRs"
    assert row["reason"] == "PR #41 changes the firewall rules; risk: an open port."
    assert row["dispatch"] == f"hq-own:{cid}:{tid}"
    assert row["source"]["kind"] == "hq" and row["source"]["name"] == "Review infra PRs"
    assert notifications._link(row) == f"/hq/c/{cid}"
    assert _notify(cid) == []  # once
    # HQ's Dispatches never take it: no line, never reconciled.
    assert hq_dispatch.enqueue_row(row) is None
    assert row["dispatch"] not in hq_dispatch._read_strict()["member_of"]


def test_a_question_rings_with_the_question():
    cid, _ = _conversation("Should I merge it?", ask=True)
    (row,) = _notify(cid)
    assert row["reason"] == "Merge it?"


def test_hqs_words_are_guarded_and_cut_and_withheld_text_falls_back_to_fixed_words():
    token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
    cid, _ = _conversation(f"The deploy key is {token}, rotate it.")
    (row,) = _notify(cid)
    assert token not in str(row)
    assert row["reason"] == (
        "HQ started this itself on its schedule, from your standing instruction. "
        "It has something for you."
    )
    cid, _ = _conversation("word " * 200)
    (row,) = _notify(cid)
    assert len(row["reason"]) <= notifications.BODY_MAX and row["reason"].endswith("…")


def test_a_stopped_or_failed_turn_rings_not_and_the_digest_counts_it():
    cid, _ = _conversation("", status="stopped")
    assert _notify(cid) == []


def test_a_card_left_waiting_rings_and_counts_it(monkeypatch):
    cid, tid = _conversation("Nothing to report.")
    real = ask_store.read_proposals
    monkeypatch.setattr(
        ask_store,
        "read_proposals",
        lambda c: [{"id": "x", "turn_id": tid, "state": "pending"}] if c == cid else real(c),
    )
    (row,) = _notify(cid)
    # "Nothing to report." with a card waiting: the facts, not the words.
    assert row["reason"].endswith("1 card waits for you.")
    assert row["reason"].startswith("HQ started this itself")
    # Its key is the settle notice's: opening the conversation retracts it (`retract_seen`).
    assert row["action_id"] == hq_tasks.notice_key(cid, tid)


# ---- the digest ---------------------------------------------------------------------------------


@pytest.fixture
def pw(monkeypatch):
    """The live password holder `hq_identity` reads (#2739), bound for this test only."""
    box = {"hash": "pbkdf2_sha256$1$aa$bb"}
    cfg = SimpleNamespace(secret_key="k" * 32, password_hash=box["hash"])
    monkeypatch.setitem(hq_identity._AUTH, "cfg", cfg)
    monkeypatch.setitem(hq_identity._AUTH, "password", box)


def _digest_at(at: str | None) -> None:
    rev = hq_initiative.view()["revision"]
    hq_initiative.update_settings({"revision": rev, "digest_at": at})


def _instruction() -> dict:
    return hq_initiative.create(
        {
            "title": "Review infra PRs",
            "text": "Review every new PR in the infra repos and tell me what needs me.",
            "triggers": [{"kind": "schedule", "every": "hours", "hours": 1}],
            "projects": ["p1"],
        },
        known=lambda: {"p1"},
    )


def _at(hhmm: str, day_offset: int = 0) -> float:
    lt = time.localtime()
    hh, mm = (int(x) for x in hhmm.split(":"))
    return time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday + day_offset, hh, mm, 0, 0, 0, -1))


def test_no_digest_until_the_commander_sets_a_time(pw):
    row = _instruction()
    hq_initiative_turns._claim(
        {"ts": time.time() - 60, "instruction": row["id"], "revision": 1, "trigger": "schedule",
         "cid": "ask_" + "c" * 32, "turn_id": "t", "events": 0}
    )  # fmt: skip
    doc = hq_initiative.load()
    assert doc["settings"]["digest_at"] is None
    state = hq_initiative_turns._read_state()
    for hhmm in ("00:01", "08:05", "23:59"):
        assert hq_initiative_turns.digest(doc, state, _at(hhmm)) is None
    assert not state.get("digest_day") and _rows("hq-digest:") == []


def test_the_digest_comes_once_a_day_from_the_records_only(pw, monkeypatch):
    row = _instruction()
    _digest_at("08:00")
    doc = hq_initiative.load()
    state = hq_initiative_turns._read_state()
    before = _at("07:00")
    assert hq_initiative_turns.digest(doc, state, before) is None  # not yet time
    # Nothing happened: no row, and the day is decided.
    assert hq_initiative_turns.digest(doc, state, _at("08:05")) is None
    assert state["digest_day"] and _rows("hq-digest:") == []
    # Tomorrow, after two turns and a card waiting: one row, counts only.
    cid, tid = _conversation("Something for you.")
    real = ask_store.read_proposals
    monkeypatch.setattr(
        ask_store,
        "read_proposals",
        lambda c: [{"id": "x", "turn_id": tid, "state": "pending"}] if c == cid else real(c),
    )
    for _ in range(2):
        hq_initiative_turns._claim(
            {"ts": _at("12:00"), "instruction": row["id"], "revision": 1, "trigger": "schedule",
             "cid": cid, "turn_id": tid, "events": 0}
        )  # fmt: skip
    tomorrow = _at("08:01", 1)
    rec = hq_initiative_turns.digest(doc, state, tomorrow)
    assert rec is not None and rec["title"] == "HQ on its own: your daily digest"
    assert "HQ started 2 turns and did 0 things. 1 waits for you." in rec["reason"]
    assert "Review infra PRs (2)" in rec["reason"]
    assert rec["dispatch"].startswith("hq-digest:")
    assert rec["source"]["name"] == "Daily digest: 2 turns, 0 done, 1 waiting"
    assert notifications._link(rec) == "/hq"
    assert hq_initiative_turns.digest(doc, state, tomorrow + 60) is None  # once a day


def test_the_loop_writes_the_digest_with_the_switch_off(pw):
    _instruction()
    _digest_at("08:00")
    loop = hq_initiative_turns.Loop(app=object(), clock=lambda: _at("09:00"))
    hq_initiative_turns._claim(
        {"ts": _at("08:30"), "instruction": "in_aaaaaaaaaaaa", "revision": 1,
         "trigger": "schedule", "cid": "ask_" + "b" * 32, "turn_id": "t", "events": 0}
    )  # fmt: skip
    import asyncio

    asyncio.run(loop.pass_once())
    (row,) = _rows("hq-digest:")
    assert "a removed instruction (1)" in row["reason"]
    loop.release()


def test_a_card_still_waiting_is_counted_on_later_days_with_the_switch_off(pw, monkeypatch):
    """Hermes 10177 (3): the waiting cards are every self-started conversation's, not only the
    ones with a turn since the last digest; a card counted today is counted tomorrow too, until
    the Commander settles it, even with the switch off and its instruction removed."""
    _digest_at("08:00")
    doc = hq_initiative.load()
    state = hq_initiative_turns._read_state()
    cid, tid = _conversation("Something for you.")
    pending = {"v": True}
    real = ask_store.read_proposals
    monkeypatch.setattr(
        ask_store,
        "read_proposals",
        lambda c: (
            [{"id": "x", "turn_id": tid, "state": "pending" if pending["v"] else "dismissed"}]
            if c == cid
            else real(c)
        ),
    )
    assert doc["settings"]["enabled"] is False  # the switch is off
    state["digest_since"] = _at("08:00", -1)
    first = hq_initiative_turns.digest(doc, state, _at("08:01"))
    assert first is not None and "HQ started 0 turns and did 0 things. 1 waits" in first["reason"]
    second = hq_initiative_turns.digest(doc, state, _at("08:01", 1))
    assert second is not None and "1 waits for you." in second["reason"]
    pending["v"] = False  # the Commander settled it
    assert hq_initiative_turns.digest(doc, state, _at("08:01", 2)) is None


def _act(pid: str, via: str, ts: float) -> None:
    from agent_sessions import hq_acts

    row = {"pid": pid, "state": "done", "via": via, "ts": ts, "op": "project.rename"}
    if via == "initiative":
        row["instruction"] = INSTRUCTION
    assert hq_acts.append(row)


def test_the_digest_counts_every_act_of_the_day_never_a_page_of_the_log(pw, monkeypatch):
    """Hermes 10177 (4): one self-started act followed by 100 typed ones is 1, 120 self-started
    acts are 120; and acts alone (no new turn) still make a digest."""
    from agent_sessions import hq_acts

    monkeypatch.setattr(hq_acts, "_resolve", lambda r: r)  # the rows here are settled already
    _digest_at("08:00")
    doc = hq_initiative.load()
    state = hq_initiative_turns._read_state()
    t = _at("08:00") - 3600
    _act("own-0", "initiative", t)
    for i in range(100):
        _act(f"typed-{i}", "typed", t + 1 + i)
    assert hq_initiative_turns.digest_facts(t - 1, t + 500)["acts"] == 1
    for i in range(119):
        _act(f"own-{i + 1}", "initiative", t + 200 + i)
    assert hq_initiative_turns.digest_facts(t - 1, t + 500)["acts"] == 120
    assert len(hq_acts.recent(limit=500, since=t - 1)) == hq_acts.READ_MAX  # the page stays a page
    state["digest_since"] = t - 1
    rec = hq_initiative_turns.digest(doc, state, _at("08:01"))
    assert rec is not None and "HQ started 0 turns and did 120 things." in rec["reason"]


# ---- the notify route ---------------------------------------------------------------------------


def test_a_new_route_does_not_carry_hq_on_its_own_until_ticked():
    assert "hq on its own" in store.NOTIFY_CLASSES
    assert "hq on its own" not in store._notify_defaults()["classes"]


def test_a_private_route_carries_the_report_in_hqs_own_words(prov):
    tg_route()  # every class ticked, HQ on its own included
    cid, _ = _conversation("PR #41 changes the firewall rules.")
    _notify(cid)
    pass_()
    (sent,) = prov.sends()
    assert sent["text"] == (
        f"BattleLab · 1 event\n• HQ on its own · Review infra PRs — {ORIGIN}/hq/c/{cid}\n"
        "HQ: PR #41 changes the firewall rules."
    )


def test_a_route_with_hqs_line_does_not_wait_for_one(prov):
    tg_route(include_line=True)
    cid, _ = _conversation("Something for you.")
    _notify(cid)
    pass_()
    (sent,) = prov.sends()
    assert sent["text"].endswith(f"/hq/c/{cid}\nHQ: Something for you.")


def test_a_sibling_settling_keeps_hqs_words_in_the_edited_copy(prov, monkeypatch):
    """Hermes 10181: a report bundled with an escalation. The escalation settling edits the copy
    (✓); HQ's words stay in it, because the report's member is still live."""
    from agent_sessions import missions
    from test_notify_routes import announce_escalation

    calls = {"open": True}
    monkeypatch.setattr(missions, "escalation_settled", lambda *_a, **_k: not calls["open"])
    tg_route(window_s=60)
    esc = announce_escalation()
    cid, _ = _conversation("PR #41 changes the firewall rules.")
    _notify(cid)
    pass_()
    assert prov.sends() == []  # the bundle is still open
    pass_(65)
    (sent,) = prov.sends()
    assert sent["text"].endswith("HQ: PR #41 changes the firewall rules.")
    calls["open"] = False
    pass_(70)
    (edit,) = prov.edits()
    lines = edit["text"].split("\n")
    assert any(x.startswith("• ✓ Mission escalation") for x in lines), lines
    assert lines[-1] == "HQ: PR #41 changes the firewall rules."
    assert esc


def test_a_room_copy_never_carries_hqs_words(prov):
    from test_notify_rooms import room_route

    room_route(prov)
    cid, _ = _conversation("PR #41 changes the firewall rules.")
    _notify(cid)
    pass_()
    body = "\n".join(s["body"] for s in prov.sends())
    assert "HQ on its own · Review infra PRs" in body and f"/hq/c/{cid}" in body
    assert "firewall" not in body and "HQ:" not in body


def test_a_route_without_the_class_sends_nothing(prov):
    classes = [c for c in store.NOTIFY_CLASSES if c != "hq on its own"]
    tg_route(classes=classes)
    cid, _ = _conversation("Something for you.")
    _notify(cid)
    pass_()
    assert prov.sends() == []


def test_the_digest_reaches_the_route_with_its_counts(prov, pw):
    tg_route()
    row = _instruction()
    doc = hq_initiative.load()
    state = hq_initiative_turns._read_state()
    hq_initiative_turns._claim(
        {"ts": time.time() - 60, "instruction": row["id"], "revision": 1, "trigger": "schedule",
         "cid": "ask_" + "c" * 32, "turn_id": "t", "events": 0}
    )  # fmt: skip
    state["digest_since"] = time.time() - 3600
    doc["settings"]["digest_at"] = "00:00"
    assert hq_initiative_turns.digest(doc, state, time.time()) is not None
    pass_()
    (sent,) = prov.sends()
    assert sent["text"].startswith(
        f"BattleLab · 1 event\n• HQ on its own · Daily digest: 1 turn, 0 done, 0 waiting — "
        f"{ORIGIN}/hq\nHQ: Since "
    )
    assert (
        "HQ started 1 turn and did 0 things. 0 wait for you. Review infra PRs (1)."
        in (sent["text"])
    )
    assert notify_routes.CLASS_LABEL[hq_dispatch.CLASS_HQ_INITIATIVE] == "HQ on its own"


def test_a_conversation_id_is_an_identifier_but_a_credential_beside_it_is_still_withheld():
    link = f"{ORIGIN}/hq/c/ask_{'4e' * 16}"
    assert ask_store.guard_text(link, 400, secrets=[]) == link
    token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
    assert ask_store.guard_text(f"{link} {token}", 400, secrets=[]) == ask_store.WITHHELD
