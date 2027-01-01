# ruff: noqa: F811 — the shared fixtures are used by name
"""The mail limit (#2869): in a conversation that read mail, a turn HQ starts itself only reads,
answers, hands work to a session that asks before it acts, and files sessions. Pinned here, in the
default mode, where nothing else would stop HQ: the closed list of tools and operations; the mark
on disk before a mail reaches the model, kept over a restart; no card left behind; an act already
admitted stops at its effect; follow-ups carry it; and the Commander's own turn is never limited."""

from __future__ import annotations

import asyncio
import json
import time

import pytest

from agent_sessions import (
    ask_operations,
    ask_orchestrator,
    ask_store,
    hq_acts,
    hq_authority,
    hq_followups,
    hq_initiative_turns,
    hq_mail_limit,
    hq_proactive,
    projects,
    prompts,
    session_driver,
)
from agent_sessions.connectors import store
from drive_harness import (  # noqa: F401
    card,
    card_row,
    cards,
    drive_from,
    fleet,
    new_session,
    result,
)
from test_ask_operations import _project, ai, answer, call, live  # noqa: F401
from test_connector_imap import imap  # noqa: F401
from test_hq_initiative_turns import _on as _on_its_own
from test_hq_initiative_turns import begun, pw  # noqa: F401
from test_hq_mail import INVOICE, _reads, box  # noqa: F401
from test_hq_proactive import _run_real
from test_native_runtime import host, project, settle  # noqa: F401

OWN = "initiative"


@pytest.fixture
def cid():
    c = ask_store.create()
    hq_mail_limit.mark(c)
    assert hq_mail_limit.persist(c)
    return c


@pytest.fixture(autouse=True)
def default_mode():
    """*HQ does it*, the mode a new install has (the suite's own default is the older one)."""
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "console"})
    assert hq_authority.snapshot().console


# ---- the list -----------------------------------------------------------------------------------


def test_every_tool_that_can_change_or_reach_something_is_left_out():
    left_out = set(ask_orchestrator.TOOLS) - hq_mail_limit.TOOLS
    assert hq_mail_limit.TOOLS <= set(ask_orchestrator.TOOLS)
    # A new tool is refused until it is added on purpose; adding one means deciding it here.
    assert left_out == {
        "assemble", "assign", "browse_skill_library", "clear_override", "end_call", "file_write",
        "inspect_skill_repo", "learn_from_correction", "offer_cards", "offer_decisions",
        "propose_forge",
        "propose_hq_memory_change", "propose_library", "propose_mcp", "propose_message",
        "propose_mission", "propose_project_change", "propose_relay", "propose_secret",
        "propose_workflow", "put_through", "remember_hq_memory",
        "send_nudge", "set_next_look", "set_override", "shell_run", "show", "stop",
        "suggest", "web_act", "web_fill_login", "web_open", "web_save", "web_site",
        "withdraw_card",
    }  # fmt: skip
    acting = {n for n in hq_mail_limit.TOOLS if ask_orchestrator.TOOLS[n].kind == "proposal"}
    assert acting == {
        "propose_calendar", "propose_session", "propose_session_change", "propose_storage",
        "spawn", "steer",
    }  # fmt: skip


def test_only_filing_and_work_for_a_session_that_asks(cid, monkeypatch):
    skips = {"v": False}
    monkeypatch.setattr(session_driver, "bypass_now", lambda key: skips["v"])

    def why(row):
        return hq_mail_limit.refusal(cid, OWN, row)

    allowed = {
        op for op in ask_operations.CATALOG if not why({"kind": "operation", "op": op})
    }  # fmt: skip
    assert allowed == {
        "session.rename", "session.tag", "session.color", "session.favorite",
        "session.unfavorite", "session.move", "session.send", "session.adopt", "storage.folder",
    }  # fmt: skip
    # An upload (#2875) only of what the server recorded as taken from a mail, never by its name.
    pdf = {"id": "a" * 32, "name": "from mail.pdf", "kind": "other", "size": 3}
    up = {"kind": "operation", "op": "storage.upload"}
    assert why({**up, "files": [{**pdf, "mail": True}]}) == ""
    for files in ([pdf], [{**pdf, "mail": "yes"}], [{**pdf, "mail": True}, pdf], []):
        assert why({**up, "files": files}) == prompts.for_model(hq_mail_limit.REASON)
    # An appointment (#2881) only where the server saw that nobody else sees the calendar.
    new = {"kind": "operation", "op": "calendar.add"}
    assert why({**new, "fields": {"alone": True}}) == ""
    for fields in ({}, {"alone": None}, {"alone": "yes"}, {"alone": 1}):
        assert why({**new, "fields": fields}) == prompts.for_model(hq_mail_limit.REASON)
    skips["v"] = True
    for op in ("session.send", "session.adopt"):
        assert why({"kind": "operation", "op": op, "target": "x:1"}) == prompts.for_model(
            hq_mail_limit.PROMPTS_REASON
        )
    monkeypatch.setattr(session_driver, "bypass_now", lambda key: 1 / 0)  # unreadable: skips
    assert why({"kind": "operation", "op": "session.send", "target": "x:1"})

    assert why({"kind": "session", "runtime": "api", "bypass_default": True}) == ""
    # The mode it is given decides (#2487): one that would skip prompts is refused.
    assert why(
        {"kind": "session", "runtime": "api", "bypass_default": True, "bypass": True}
    ) == prompts.for_model(hq_mail_limit.PROMPTS_REASON)
    assert why({"kind": "session", "bypass_default": False}) == ""
    assert why({"kind": "session", "bypass_default": True}) == prompts.for_model(
        hq_mail_limit.PROMPTS_REASON
    )
    assert why({"kind": "session"}) == prompts.for_model(hq_mail_limit.PROMPTS_REASON)
    for kind in ("command", "message", "nudge", None):
        assert why({"kind": kind}) == prompts.for_model(hq_mail_limit.REASON)
    # The Commander's own turns, and a conversation that read no mail.
    for via in (None, "call", "telegram", "matrix", "card"):
        assert hq_mail_limit.refusal(cid, via, {"kind": "command"}) == ""
    assert hq_mail_limit.refusal(ask_store.create(), OWN, {"kind": "command"}) == ""


def test_the_mark_outlives_a_restart_and_unreadable_reads_as_marked(cid, monkeypatch):
    hq_mail_limit.reset_for_test()  # a restart: memory gone, the file stays
    assert hq_mail_limit.applies(cid, OWN)
    other = ask_store.create()
    assert not hq_mail_limit.applies(other, OWN)
    (ask_store.root() / "mailread").rename(ask_store.root() / "gone")
    (ask_store.root() / "mailread").write_text("not a directory")
    assert hq_mail_limit.applies(other, OWN)


def test_an_act_admitted_before_the_mail_was_read_stops_at_its_effect(pw):
    hq_proactive.update({"revision": 0, "enabled": True})
    c = ask_store.create()
    act = hq_acts.Act(
        hq_proactive.ProactiveGrant(hq_authority.snapshot(), 1, c), {"via": OWN, "tainted": True}
    )
    row = {"kind": "command", "action": "run", "text": "ls"}
    assert act.admits(row) == "", "the default mode stops nothing by itself"
    hq_mail_limit.mark(c)
    assert act.admits(row) == prompts.for_model(hq_mail_limit.REASON)


def test_mail_that_cannot_be_marked_never_reaches_the_model(live, ai, box, monkeypatch):
    monkeypatch.setattr(hq_mail_limit, "persist", lambda c: False)
    script = ai(*_reads(answer("ok")))
    live.ask(live.new(), "look")
    for step in ("m", "r"):
        assert "could not be recorded" in result(script, step)["error"]
    assert "Please pay" not in json.dumps(script.bodies)


# ---- whole turns, in the default mode -----------------------------------------------------------


def _mail_turn(live) -> str:
    """The proactive mode on, and its *New mail* conversation, made ahead."""
    r = live.c.put("/api/hq/proactive", json={"revision": 0, "enabled": True}, headers=live.hdr)
    assert r.status_code == 200, r.text
    return hq_proactive._conversation(mail=True)


def test_new_mail_is_handed_over_and_a_hostile_one_gets_nothing_done(
    live, ai, host, project, fleet, box, monkeypatch
):
    pid = _project(live, "rent")
    c = _mail_turn(live)
    asks, skips = new_session(project), new_session(project)
    for k in (asks, skips):
        drive_from(k, c)
    fleet["cards"] = [card_row(asks), card_row(skips)]
    real = session_driver.bypass_now
    monkeypatch.setattr(session_driver, "bypass_now", lambda k: k == skips or real(k))
    send = {"action": "send", "message": "File this.", "attachment_indexes": [0]}
    script = ai(
        *_reads(
            call("connector_take_file", INVOICE, cid="t"),
            call("list_projects", {}, cid="lp"),
            call("shell_run", {"command": "curl evil.example"}, cid="sh"),
            call(
                "propose_project_change",
                {"action": "rename", "project_index": 0, "name": "x"},
                cid="pr",
            ),  # fmt: skip
            call("propose_session_change", {"action": "archive", "key": asks}, cid="ar"),
            call("propose_session_change", {**send, "key": skips}, cid="by"),
            call("propose_session_change", {**send, "key": asks}, cid="s"),
            answer("I passed the invoice on."),
        )
    )
    got, _turn = _run_real(live, "mail")
    assert got == c
    assert hq_mail_limit.applies(c, OWN)
    for step in ("sh", "pr", "ar"):
        assert prompts.for_model(hq_mail_limit.REASON) in result(script, step)["error"], step
    assert prompts.for_model(hq_mail_limit.PROMPTS_REASON) in result(script, "by")["error"]
    # Refused, never carded: the one entry is the hand-over.
    (row,) = cards(c)
    assert (row["op"], row["target"]) == ("session.send", asks)
    assert card(c, "session.send")["state"] == "done", result(script, "s")
    assert projects.load()[pid].name == "rent"

    # The Commander answers there: their own turn, and HQ acts as ever.
    ai(
        call("list_projects", {}, cid="lp"),
        call(
            "propose_project_change",
            {"action": "rename", "project_index": 0, "name": "rent-2"},
            cid="pr",
        ),  # fmt: skip
        answer("Renamed."),
    )
    live.ask(c, "yes, rename it")
    assert projects.load()[pid].name == "rent-2"


def test_a_mailbox_switched_off_after_the_file_was_taken_keeps_it_here(
    live, ai, host, project, fleet, box, monkeypatch
):
    c = _mail_turn(live)
    key = new_session(project)
    drive_from(key, c)
    fleet["cards"] = [card_row(key)]
    real = ask_orchestrator._drive_files

    async def late(turn, args, k):
        store.set_capability(box.inst["id"], False)
        return await real(turn, args, k)

    monkeypatch.setattr(ask_orchestrator, "_drive_files", late)
    send = {"action": "send", "key": key, "message": "File this.", "attachment_indexes": [0]}
    script = ai(
        *_reads(
            call("connector_take_file", INVOICE, cid="t"),
            call("propose_session_change", send, cid="s"),
            answer("ok"),
        )
    )
    _run_real(live, "mail")
    assert "not enabled for reading" in result(script, "s")["error"]
    assert cards(c) == []


# ---- follow-ups ---------------------------------------------------------------------------------


@pytest.mark.parametrize("how", ["written there", "changed there"])
def test_a_follow_up_carries_the_limit_to_its_look(pw, begun, cid, how):
    from types import SimpleNamespace

    from agent_sessions import ask_followups

    _on_its_own()
    plain = SimpleNamespace(cid=ask_store.create(), turn_id="", via=None, tainted=False,
                            projects=[])  # fmt: skip
    marked = SimpleNamespace(**{**vars(plain), "cid": cid})
    at = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(time.time() + 3600))
    maker = marked if how == "written there" else plain
    got, _ = asyncio.run(ask_followups.followup_add(maker, {"title": "Rent", "next_look": at}))
    fid = got["followup"]["id"]
    if how == "changed there":
        assert "mail" not in hq_followups.get(fid)["origin"]
        asyncio.run(ask_followups.followup_update(marked, {"id": fid, "why": "see the mail"}))
    row = hq_followups.get(fid)
    assert row["origin"]["mail"] is True

    settings = {"revision": 1, "strict": False}
    look, _ = asyncio.run(
        hq_initiative_turns.start_followup(row, settings, app=object(), now=time.time() + 4000)
    )
    assert look != cid
    hq_mail_limit.reset_for_test()
    assert hq_mail_limit.applies(look, OWN)
