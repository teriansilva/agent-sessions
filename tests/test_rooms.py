"""Rooms (#2527 P1): the store, mention routing, the durable dispatch and the operator API.

The dispatcher is driven by hand (`rooms.pass_once`); the session side is a fake of the two
`structured_runtime` calls a room makes (`submit_turn`, `snapshot`), so each test states exactly
what the session answered. Contract: `docs/invariants/rooms.md`.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sqlite3
import stat
import uuid

import pytest
from fastapi.testclient import TestClient

from agent_sessions import rooms, session_driver, structured_runtime
from agent_sessions.main import create_app

#: The real one: the `session` fixture replaces the module attribute with its fake.
_REAL_SUBMIT = structured_runtime.submit_turn


def _bot(rid: str, nick: str, key: str | None = None, **kw) -> dict:
    mid = rooms.reserve_bot(
        rid, op=str(uuid.uuid4()), nick=nick, engine="claude-api", cwd="/tmp",
        answers_to=kw.get("answers_to", rooms.EVERYONE), specialist=kw.get("specialist"),
    )["id"]  # fmt: skip
    return rooms.bind_session(mid, key or f"claude-api:{mid}")


class Session:
    """A fake API session side: records submits, answers as told."""

    def __init__(self, monkeypatch):
        self.submits: list[tuple[str, str, str]] = []
        self.turns: dict[str, dict[str, dict]] = {}
        self.answer = "sent"  # sent | queued | not_sent | lost | refuse | refuse_recorded
        self.unreadable = False
        self.window: int | None = None  # the snapshot's turn window; None = every turn
        self.budget: int | None = None  # one page's shared text budget; None = unlimited
        self.history_reads = 0
        self.guards: list = []
        self.files: dict[str, list[str] | None] = {}  # operation id → the files handed over
        self.native: dict[str, dict] = {}  # session key → the snapshot's `native` block
        monkeypatch.setattr(structured_runtime, "submit_turn", self.submit_turn)
        monkeypatch.setattr(structured_runtime, "snapshot", self.snapshot)
        monkeypatch.setattr(structured_runtime, "history", self.history)

    async def submit_turn(self, key, *, operation_id, text, execution_admission=None, **_kw):
        self.guards.append(execution_admission)
        self.files[operation_id] = _kw.get("attachments")
        held = self.turns.setdefault(key, {})
        if operation_id in held:  # a replay never delivers twice
            t = held[operation_id]
            return {"session_key": key, **t, "handoff": t.get("_handoff", "sent")}
        self.submits.append((key, operation_id, text))
        if self.answer == "lost":
            held[operation_id] = self._turn(operation_id, text, "running")
            raise RuntimeError("connection reset")
        if self.answer == "refuse":
            raise structured_runtime.StructuredError(409, "not sent: the bot left the room")
        if self.answer == "refuse_recorded":
            held[operation_id] = self._not_sent(operation_id, text)
            raise structured_runtime.StructuredError(409, "this turn was not sent: busy")
        if self.answer == "not_sent":
            held[operation_id] = self._not_sent(operation_id, text)
            return {"session_key": key, **held[operation_id], "handoff": "not_sent"}
        state = "queued" if self.answer == "queued" else "running"
        held[operation_id] = {**self._turn(operation_id, text, state), "_handoff": self.answer}
        return {"session_key": key, **held[operation_id], "handoff": self.answer}

    @staticmethod
    def _turn(op, text, state):
        return {"turn_id": op, "operation_id": op, "state": state, "text": text, "reply": None}

    def _not_sent(self, op, text):
        retry = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{op}:send-again"))
        return {
            **self._turn(op, text, "failed"),
            "reason": "the agent is signed out",
            "not_sent": {"code": "signed_out", "retry": retry, "retry_recorded": False},
        }

    async def snapshot(self, key, **_kw):
        if self.unreadable:
            raise structured_runtime.StructuredError(503, "journal unavailable")
        turns = list(self.turns.get(key, {}).values())
        native = {"native": self.native[key]} if key in self.native else {}
        if self.window is None or len(turns) <= self.window:
            return {"session_key": key, "turns": self._projected(turns), **native}
        shown = turns[-self.window :]
        return {
            "session_key": key,
            "turns": self._projected(shown),
            "history_before": shown[0]["turn_id"],
            **native,
        }

    def _projected(self, turns):
        """A display projection: ONE text budget for the page, spent newest first. A turn it did
        not reach keeps its state and loses its reply, as `structured_runtime._reply` does."""
        if self.budget is None:
            return [dict(t) for t in turns]
        left, out = self.budget, []
        for t in reversed(turns):
            reply = t.get("reply")
            if isinstance(reply, str):
                reply = reply if len(reply) <= left else ""
                left -= len(reply)
            out.append({**t, "reply": reply})
        return out[::-1]

    async def history(self, key, *, before, limit=50, **_kw):
        """The page just older than ``before``, as `structured_runtime.history` answers."""
        self.history_reads += 1
        if self.unreadable:
            raise structured_runtime.StructuredError(503, "journal unavailable")
        turns = list(self.turns.get(key, {}).values())
        at = next(i for i, t in enumerate(turns) if t["turn_id"] == before)
        size = min(self.window or limit, limit)
        page = turns[max(0, at - size) : at]
        more = page[0]["turn_id"] if page and at - size > 0 else None
        return {
            "session_key": key,
            "turns": self._projected(page),
            "before": more,
            "has_more": more is not None,
        }

    def finish(self, key, op, reply, state="completed"):
        self.turns[key][op].update(state=state, reply=reply)


@pytest.fixture
def session(monkeypatch):
    return Session(monkeypatch)


def _run(coro):
    return asyncio.run(coro)


def _states(rid):
    return [(d["state"], d["recorded"]) for d in rooms.page(rid)["dispatches"]]


# ---- the store ----------------------------------------------------------------------------------


def test_a_new_room_holds_only_the_operator_and_its_file_is_private():
    room = rooms.create("  Checkout   redesign ")
    assert room["title"] == "Checkout redesign"
    assert [m["kind"] for m in room["members"]] == ["operator"]
    assert stat.S_IMODE(os.stat(rooms.db_path()).st_mode) == 0o600
    assert rooms.page(room["id"]) == {
        "messages": [], "dispatches": [], "last_seq": 0, "more_before": False
    }  # fmt: skip


def test_reading_never_creates_the_store():
    assert rooms.list_rooms() == []
    assert rooms.bot_room("claude-api:x") is None
    assert rooms.bot_rooms() == {}
    assert rooms.session_archived("claude-api:x") == 0
    assert not rooms.db_path().exists()


def test_a_store_from_a_newer_build_is_refused_untouched():
    rooms.create("r")
    con = sqlite3.connect(rooms.db_path())
    con.execute(f"PRAGMA user_version={rooms.SCHEMA_VERSION + 1}")
    con.close()
    rooms.reset_schema_cache_for_test()
    before = rooms.db_path().read_bytes()
    with pytest.raises(rooms.StoreUnsupported) as e:
        rooms.create("again")
    assert e.value.status == 503
    assert rooms.db_path().read_bytes() == before


def test_a_room_works_for_people_alone(session):
    rid = rooms.create("humans")["id"]
    out = rooms.post(rid, "hello @nobody, this is just a note")
    assert out["dispatches"] == []
    assert _run(rooms.pass_once()) == 0 and session.submits == []


@pytest.mark.parametrize("bad", ["", "a b", "-x", "x" * 33, "HQ", "you", "Everyone", "é"])
def test_a_nickname_is_plain_and_not_reserved(bad):
    rid = rooms.create("r")["id"]
    with pytest.raises(rooms.RoomError):
        _bot(rid, bad)


def test_a_nickname_is_unique_among_the_bots_in_the_room_whatever_its_case():
    rid = rooms.create("r")["id"]
    first = _bot(rid, "Pixel")
    with pytest.raises(rooms.RoomError) as e:
        _bot(rid, "pixel")
    assert e.value.status == 409
    rooms.remove_bot(rid, first["id"])
    _bot(rid, "pixel")  # free again once the first one left


def test_adding_a_bot_is_idempotent_on_its_operation_id():
    rid = rooms.create("r")["id"]
    op = str(uuid.uuid4())
    kw = dict(op=op, nick="pixel", engine="claude-api", cwd="/tmp",
              answers_to="everyone", specialist=None)  # fmt: skip
    a = rooms.reserve_bot(rid, **kw)
    assert a["session_key"] is None
    assert a["id"] != op, "the member's id (the session's creation id) is the server's"
    assert rooms.reserve_bot(rid, **kw) == a
    with pytest.raises(rooms.RoomError) as e:
        rooms.reserve_bot(rid, **{**kw, "nick": "other"})
    assert e.value.status == 409


def test_a_bot_without_a_session_yet_is_not_addressed(session):
    rid = rooms.create("r")["id"]
    rooms.reserve_bot(rid, op=str(uuid.uuid4()), nick="pixel", engine="claude-api",
                      cwd="/tmp", answers_to="everyone", specialist=None)  # fmt: skip
    assert rooms.post(rid, "@pixel are you there?")["dispatches"] == []


# ---- mentions -----------------------------------------------------------------------------------


def test_mentions_are_whole_nicknames_each_once_in_order():
    text = "@Pixel and @quill, not mail@pixel.io nor @@pixel; again @pixel. (@ledger)"
    assert rooms.mentions(text) == ["pixel", "quill", "ledger"]


def test_one_message_addressing_two_bots_stores_one_dispatch_each_in_the_same_transaction(session):
    rid = rooms.create("r")["id"]
    a, b = _bot(rid, "pixel"), _bot(rid, "quill")
    out = rooms.post(rid, "@pixel @quill fix it and document it")
    assert [d["target"] for d in out["dispatches"]] == [a["id"], b["id"]]
    assert {d["state"] for d in out["dispatches"]} == {"pending"}
    assert session.submits == []  # posting submitted nothing
    _run(rooms.pass_once())
    assert sorted(k for k, _, _ in session.submits) == sorted([a["session_key"], b["session_key"]])


def test_a_room_takes_any_number_of_bots_and_one_message_can_address_them_all():
    rid = rooms.create("r")["id"]
    ids = [_bot(rid, f"b{i}")["id"] for i in range(60)]
    typed = rooms.post(rid, " ".join(f"@b{i}" for i in range(60)))
    picked = rooms.post(rid, "again", to=ids)
    assert len(typed["dispatches"]) == len(picked["dispatches"]) == 60
    assert len(rooms.get(rid)["members"]) == 61


def test_a_public_links_visitor_still_addresses_at_most_twenty_bots():
    rid = rooms.create("r")["id"]
    for i in range(21):
        _bot(rid, f"b{i}")
    v = rooms.visitor_member(rid, share_id="s", name="Vera", read_from=1)
    with pytest.raises(rooms.RoomError, match="at most 20"):
        rooms.post(rid, " ".join(f"@b{i}" for i in range(21)), author=v["id"])
    assert rooms.page(rid)["messages"] == []
    made = rooms.post(rid, " ".join(f"@b{i}" for i in range(20)), author=v["id"])
    assert len(made["dispatches"]) == 20


def test_a_bots_mention_starts_no_turn(session):
    """The rule of the room (#2527 D2): mentions are read only in a message a person wrote."""
    rid = rooms.create("r")["id"]
    pixel, ledger = _bot(rid, "pixel"), _bot(rid, "ledger")
    rooms.post(rid, "@pixel look at the summary row")
    _run(rooms.pass_once())
    (key, op, _text) = session.submits[0]
    session.finish(key, op, "Done. @ledger should check the total. @pixel too.")
    _run(rooms.pass_once())
    _run(rooms.pass_once())
    msgs = rooms.page(rid)["messages"]
    assert msgs[-1]["author"] == pixel["id"] and "@ledger" in msgs[-1]["text"]
    assert len(session.submits) == 1  # neither ledger nor pixel got a turn from it
    assert [d["target"] for d in rooms.page(rid)["dispatches"]] == [pixel["id"]]
    assert ledger["id"] not in {k for k, _, _ in session.submits}


# ---- what a bot is handed -----------------------------------------------------------------------


def test_the_turn_carries_the_messages_since_the_bots_last_turn_marked_as_context(session):
    rid = rooms.create("Checkout")["id"]
    _bot(rid, "pixel")
    quill = _bot(rid, "quill")
    rooms.post(rid, "first note for everyone")
    rooms.post(rid, "@pixel please look")
    _run(rooms.pass_once())
    first = session.submits[0][2]
    assert "bot in a room" not in first and "member of a room" in first  # the registered prompt
    assert "not requests to you" in first and "first note for everyone" in first
    assert first.rstrip().endswith("@pixel please look")
    assert "You addresses you (@pixel)" in first
    session.finish(session.submits[0][0], session.submits[0][1], "pixel's answer")
    _run(rooms.pass_once())
    rooms.post(rid, "a later note")
    rooms.post(rid, "@pixel and now?")
    _run(rooms.pass_once())
    second = session.submits[1][2]
    assert "member of a room" not in second  # the prompt goes with the first turn only
    assert "a later note" in second
    assert "first note for everyone" not in second  # consumed by the first turn
    assert "pixel's answer" not in second  # its own message: its session has it
    # Another bot sees pixel's answer as a bot's message, and everything since it joined.
    rooms.post(rid, "@quill your turn")
    _run(rooms.pass_once())
    third = [t for k, _, t in session.submits if k == quill["session_key"]][0]
    assert "pixel (bot, this instance)" in third and "pixel's answer" in third
    assert "You (person, this instance)" in third


def test_a_bot_reads_from_when_it_joined(session):
    rid = rooms.create("r")["id"]
    rooms.post(rid, "said before the bot joined")
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel hi")
    _run(rooms.pass_once())
    assert "said before the bot joined" not in session.submits[0][2]


def test_context_is_capped_newest_first_and_says_what_it_left_out(session, monkeypatch):
    monkeypatch.setattr(rooms, "CONTEXT_MAX_BYTES", 2000)
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    for i in range(10):
        rooms.post(rid, f"note {i} " + "x" * 400)
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    text = session.submits[0][2]
    assert "note 9" in text and "note 0" not in text
    assert "older messages left out" in text


def test_a_message_over_the_cap_is_refused():
    rid = rooms.create("r")["id"]
    with pytest.raises(rooms.RoomError) as e:
        rooms.post(rid, "x" * (rooms.MESSAGE_MAX_BYTES + 1))
    assert e.value.status == 413


# ---- the dispatch: receipts, the reply, restarts ------------------------------------------------


def test_the_answer_is_posted_once_whatever_is_observed_again(session):
    rid = rooms.create("r")["id"]
    pixel = _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    assert _states(rid) == [("sent", False)]
    key, op, _ = session.submits[0]
    session.finish(key, op, "first message\n\nthe final answer")
    for _ in range(3):
        _run(rooms.pass_once())
    msgs = rooms.page(rid)["messages"]
    assert [m["author"] for m in msgs] == [msgs[0]["author"], pixel["id"]]
    d = rooms.page(rid)["dispatches"][0]
    assert d["state"] == "answered" and d["reply_seq"] == msgs[-1]["seq"]
    assert msgs[-1]["dispatch"] == d["id"]
    # A second writer racing the same reply posts nothing.
    assert rooms.record_reply(d["id"], "again") is False


def test_a_queued_dispatch_waits_and_is_answered_when_its_turn_ends(session):
    session.answer = "queued"
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    assert _states(rid) == [("queued", False)]
    key, op, _ = session.submits[0]
    session.turns[key][op]["state"] = "awaiting_approval"
    _run(rooms.pass_once())
    d = rooms.page(rid)["dispatches"][0]
    assert (d["state"], d["turn_state"]) == ("sent", "awaiting_approval")
    session.finish(key, op, "ok")
    _run(rooms.pass_once())
    assert _states(rid) == [("answered", False)]


@pytest.mark.parametrize("end,state", [("interrupted", "interrupted"), ("failed", "failed")])
def test_a_turn_that_ends_without_an_answer_is_recorded_not_answered(session, end, state):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    key, op, _ = session.submits[0]
    session.finish(key, op, None, state=end)
    _run(rooms.pass_once())
    assert _states(rid) == [(state, False)]
    assert len(rooms.page(rid)["messages"]) == 1


def test_a_restart_between_store_and_submit_submits_once_for_each_of_two_bots(session):
    """The message and both dispatches are stored; the process dies before any submit. The next
    process's first pass submits each exactly once, with the stored text."""
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel"), _bot(rid, "quill")
    rooms.post(rid, "@pixel @quill go")
    rooms.reset_schema_cache_for_test()  # "restart"
    _run(rooms.pass_once())
    _run(rooms.pass_once())
    assert len(session.submits) == 2 and len({k for k, _, _ in session.submits}) == 2
    assert _states(rid) == [("sent", False), ("sent", False)]


def test_a_lost_answer_to_a_submit_is_uncertain_and_never_resubmitted(session):
    session.answer = "lost"
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel"), _bot(rid, "quill")
    rooms.post(rid, "@pixel @quill go")
    for _ in range(3):
        _run(rooms.pass_once())
    assert _states(rid) == [("uncertain", False), ("uncertain", False)]
    assert len(session.submits) == 2  # once each, and never again


def test_check_again_only_observes_an_uncertain_dispatch(session):
    session.answer = "lost"
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    did = rooms.page(rid)["dispatches"][0]["id"]
    session.unreadable = True
    assert _run(rooms.check_again(rid, did))["state"] == "uncertain"
    session.unreadable = False
    out = _run(rooms.check_again(rid, did))  # the session holds the turn: it WAS admitted
    assert out["state"] == "sent"
    assert len(session.submits) == 1  # looked, never sent
    key, op, _ = session.submits[0]
    session.finish(key, op, "made it")
    _run(rooms.pass_once())
    assert rooms.page(rid)["messages"][-1]["text"] == "made it"


def test_an_uncertain_dispatch_the_session_never_saw_stays_uncertain(session, monkeypatch):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")

    async def boom(*_a, **_k):
        raise RuntimeError("no answer")

    monkeypatch.setattr(structured_runtime, "submit_turn", boom)
    _run(rooms.pass_once())
    did = rooms.page(rid)["dispatches"][0]["id"]
    assert _run(rooms.check_again(rid, did))["state"] == "uncertain"
    assert _run(rooms.send_again(rid, did))["state"] == "uncertain"  # Send again is not offered


def test_a_restart_between_the_end_of_the_turn_and_the_reply_posts_it_once(session):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel"), _bot(rid, "quill")
    rooms.post(rid, "@pixel @quill go")
    _run(rooms.pass_once())
    for key, op, _ in session.submits:
        session.finish(key, op, f"answer from {key[-4:]}")
    rooms.reset_schema_cache_for_test()  # "restart" before any reply was posted
    _run(rooms.pass_once())
    _run(rooms.pass_once())
    assert len(rooms.page(rid)["messages"]) == 3
    assert _states(rid) == [("answered", False), ("answered", False)]


def test_an_answer_that_settled_behind_the_snapshot_window_is_still_posted(session):
    """Hermes on PR #2528: the snapshot shows only the newest turns. A turn that finished while
    the dispatcher was down, with more turns after it, is found in the session's history."""
    rid = rooms.create("r")["id"]
    key = _bot(rid, "pixel")["session_key"]
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    ((_, op, _),) = session.submits
    session.finish(key, op, "the old answer")
    for i in range(7):  # the operator went on in the bot's own session meanwhile
        session.turns[key][f"later-{i}"] = session._turn(f"later-{i}", "x", "completed")
    session.window = 3
    rooms.reset_schema_cache_for_test()  # the restart
    _run(rooms.pass_once())
    assert session.history_reads >= 1
    assert [m["text"] for m in rooms.page(rid)["messages"]] == ["@pixel go", "the old answer"]
    assert _states(rid) == [("answered", False)]


@pytest.mark.parametrize("window", [None, 3], ids=["in-the-snapshot", "behind-the-snapshot"])
def test_an_answer_the_pages_text_budget_did_not_reach_is_read_alone_not_posted_empty(
    session, window
):
    """Hermes on PR #2528 (review 9466): a snapshot or history page is a display projection
    whose turns share one text budget, newest first. An old turn is FOUND on such a page with an
    empty reply; settling from that posted "[The bot finished without a message.]" for good.
    The turn is read again alone before anything is settled."""
    rid = rooms.create("r")["id"]
    key = _bot(rid, "pixel")["session_key"]
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    ((_, op, _),) = session.submits
    session.finish(key, op, "the real answer")
    for i in range(7):  # later turns with replies that use the page's budget up
        session.turns[key][f"later-{i}"] = {
            **session._turn(f"later-{i}", "x", "completed"),
            "reply": "y" * 200,
        }
    session.window, session.budget = window, 400
    shown = _run(structured_runtime.snapshot(key))["turns"]
    assert all(t["reply"] != "the real answer" for t in shown), "the projection starves it"
    rooms.reset_schema_cache_for_test()  # the restart
    _run(rooms.pass_once())
    assert [m["text"] for m in rooms.page(rid)["messages"]] == ["@pixel go", "the real answer"]
    assert _states(rid) == [("answered", False)]


def test_the_sessions_newest_turn_needs_no_second_read(session):
    rid = rooms.create("r")["id"]
    key = _bot(rid, "pixel")["session_key"]
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    ((_, op, _),) = session.submits
    session.finish(key, op, "done")
    _run(rooms.pass_once())
    assert session.history_reads == 0
    assert rooms.page(rid)["messages"][-1]["text"] == "done"


def test_a_turn_no_page_of_history_holds_is_absent_only_after_the_whole_history(session):
    rid = rooms.create("r")["id"]
    key = _bot(rid, "pixel")["session_key"]
    session.turns[key] = {f"t{i}": session._turn(f"t{i}", "x", "completed") for i in range(8)}
    session.window = 3
    assert _run(rooms._turn_of(key, "t0"))[1]["turn_id"] == "t0"
    reads = session.history_reads
    assert _run(rooms._turn_of(key, "never")) == (True, None)
    assert session.history_reads - reads >= 2, "every older page was read before saying absent"
    session.unreadable = True
    assert _run(rooms._turn_of(key, "never")) == (False, None)


# ---- Send again ---------------------------------------------------------------------------------


def test_refused_before_any_claim_is_sent_again_under_the_same_id_with_the_same_text(session):
    session.answer = "refuse"
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    assert _states(rid) == [("not_sent", False)]
    did = rooms.page(rid)["dispatches"][0]["id"]
    _run(rooms.pass_once())
    assert len(session.submits) == 1  # nothing retries by itself
    session.answer = "sent"
    assert _run(rooms.send_again(rid, did))["state"] == "pending"
    _run(rooms.pass_once())
    (_, op1, text1), (_, op2, text2) = session.submits
    assert op1 == op2 == did and text1 == text2
    assert _states(rid) == [("sent", False)]


@pytest.mark.parametrize("how", ["not_sent", "refuse_recorded"])
def test_a_recorded_refusal_is_sent_again_under_the_sessions_successor_id(session, how):
    """A same-id submit would only replay the old receipt (`structured-clients.md`): Send again
    takes the server-derived `not_sent.retry`, stored under the SAME room dispatch, with the
    same frozen text and still one reply. Two tabs and a restart change nothing."""
    session.answer = how
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    assert _states(rid) == [("not_sent", True)]
    did = rooms.page(rid)["dispatches"][0]["id"]
    key, op1, text1 = session.submits[0]
    retry = session.turns[key][op1]["not_sent"]["retry"]
    session.answer = "sent"
    first = _run(rooms.send_again(rid, did))
    second = _run(rooms.send_again(rid, did))  # another tab
    assert first["state"] == second["state"] == "pending"
    rooms.reset_schema_cache_for_test()  # a restart before the dispatcher ran
    _run(rooms.pass_once())
    assert _run(rooms.send_again(rid, did))["state"] == "sent"  # a late repeat: nothing to do
    _run(rooms.pass_once())
    assert [(op, text) for _, op, text in session.submits] == [(op1, text1), (retry, text1)]
    session.finish(key, retry, "the one answer")
    _run(rooms.pass_once())
    page = rooms.page(rid)
    assert len(page["messages"]) == 2 and len(page["dispatches"]) == 1
    assert page["dispatches"][0]["state"] == "answered"


def test_a_chain_of_refusals_is_retried_at_its_newest_link(session):
    session.answer = "not_sent"
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    did = rooms.page(rid)["dispatches"][0]["id"]
    _run(rooms.send_again(rid, did))
    _run(rooms.pass_once())  # refused again, under the first successor
    assert _states(rid) == [("not_sent", True)]
    session.answer = "sent"
    _run(rooms.send_again(rid, did))
    _run(rooms.pass_once())
    ops = [op for _, op, _ in session.submits]
    key = session.submits[0][0]
    assert ops[1] == session.turns[key][ops[0]]["not_sent"]["retry"]
    assert ops[2] == session.turns[key][ops[1]]["not_sent"]["retry"]
    assert len(set(ops)) == 3


def test_a_not_sent_range_is_handed_over_again_by_the_next_dispatch(session):
    session.answer = "refuse"
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "a note the refused turn carried")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    session.answer = "sent"
    rooms.post(rid, "@pixel go again")
    _run(rooms.pass_once())
    assert "a note the refused turn carried" in session.submits[-1][2]


def test_uncovered_is_the_range_minus_what_is_held():
    assert rooms.uncovered(1, 10, []) == [(1, 10)]
    assert rooms.uncovered(1, 10, [(3, 4), (8, 12)]) == [(1, 2), (5, 7)]
    assert rooms.uncovered(1, 10, [(0, 20)]) == []
    assert rooms.uncovered(5, 4, []) == []
    assert rooms.uncovered(1, 6, [(2, 2), (2, 3), (6, 6)]) == [(1, 1), (4, 5)]


def test_two_quick_posts_the_first_refused_the_second_admitted_the_gap_is_handed_over(session):
    """#2527 review: B froze its range AFTER pending A. A is then refused and B admitted. What
    only A carried lies BELOW B's range, and the next dispatch must still hand it over, without
    repeating what B did deliver and without touching B's frozen text."""
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "note only A carried")
    rooms.post(rid, "@pixel A")  # pending
    rooms.post(rid, "note B carried")
    rooms.post(rid, "@pixel B")  # pending too: frozen after A's range
    a, b = [d["id"] for d in rooms.page(rid)["dispatches"]]
    rooms._settle(a, ("pending",), state="not_sent", recorded=0, reason="refused")
    _run(rooms.pass_once())  # B is admitted
    assert _states(rid) == [("not_sent", False), ("sent", False)]
    b_text = session.submits[0][2]
    assert "note B carried" in b_text and "note only A carried" not in b_text
    rooms.post(rid, "@pixel C")
    _run(rooms.pass_once())
    c_text = session.submits[1][2]
    assert "note only A carried" in c_text  # the gap below B
    assert "@pixel A" in c_text  # the refused addressing message itself is context now
    assert "note B carried" not in c_text and "@pixel B" not in c_text  # B delivered those
    assert c_text.rstrip().endswith("@pixel C")
    # Sending A again still sends A's own frozen bytes.
    session.answer = "sent"
    _run(rooms.send_again(rid, a))
    _run(rooms.pass_once())
    assert session.submits[2][1] == a and "note only A carried" in session.submits[2][2]


def test_an_uncertain_dispatch_that_turns_out_refused_gives_its_messages_back(session):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "note the uncertain turn carried")
    session.answer = "lost"
    rooms.post(rid, "@pixel A")
    _run(rooms.pass_once())
    session.answer = "sent"
    rooms.post(rid, "@pixel B")  # while A is uncertain: A's messages count as handed over
    _run(rooms.pass_once())
    assert "note the uncertain turn carried" not in session.submits[1][2]
    key, op_a, _ = session.submits[0]
    session.turns[key][op_a] = session._not_sent(op_a, "x")  # the session says: not sent
    a = rooms.page(rid)["dispatches"][0]["id"]
    assert _run(rooms.check_again(rid, a))["state"] == "not_sent"
    rooms.post(rid, "@pixel C")
    _run(rooms.pass_once())
    assert "note the uncertain turn carried" in session.submits[2][2]


def test_the_floor_keeps_the_cursor_read_bounded_and_never_passes_an_open_turn(session):
    rid = rooms.create("r")["id"]
    pixel = _bot(rid, "pixel")

    def floor():
        con = sqlite3.connect(rooms.db_path())
        try:
            return con.execute("SELECT floor FROM members WHERE id = ?", (pixel["id"],)).fetchone()[
                0
            ]
        finally:
            con.close()

    for i in range(3):
        rooms.post(rid, f"@pixel {i}")
        _run(rooms.pass_once())
        key, op, _ = session.submits[-1]
        session.finish(key, op, f"answer {i}")
        _run(rooms.pass_once())
    rooms.post(rid, "@pixel open")  # seq 7; its turn stays open
    _run(rooms.pass_once())
    assert floor() == 6  # everything before it is held by finished turns
    rooms.post(rid, "@pixel after")  # seq 8
    assert floor() == 6  # an open turn may still be refused: the floor waits for it
    text = rooms._one(rooms.page(rid)["dispatches"][-1]["id"])["text"]
    assert "@pixel open" not in text  # held by the open turn, so not repeated


# ---- removal, archive, the driver ---------------------------------------------------------------


def test_removal_before_admission_refuses_and_after_it_the_answer_still_lands(session):
    rid = rooms.create("r")["id"]
    gone, stays = _bot(rid, "gone"), _bot(rid, "stays")
    rooms.post(rid, "@gone @stays go")
    rooms.remove_bot(rid, gone["id"])  # before the dispatcher ran
    _run(rooms.pass_once())
    by = {d["target"]: d for d in rooms.page(rid)["dispatches"]}
    assert (by[gone["id"]]["state"], by[gone["id"]]["reason"]) == ("not_sent", "left")
    assert by[stays["id"]]["state"] == "sent"
    assert [k for k, _, _ in session.submits] == [stays["session_key"]]
    rooms.remove_bot(rid, stays["id"])  # after admission: the turn runs to its end
    key, op, _ = session.submits[0]
    session.finish(key, op, "finished anyway")
    _run(rooms.pass_once())
    last = rooms.page(rid)["messages"][-1]
    assert (last["author"], last["text"]) == (stays["id"], "finished anyway")
    with pytest.raises(rooms.RoomError) as e:
        _run(rooms.send_again(rid, by[gone["id"]]["id"]))
    assert e.value.status == 409


def test_the_admission_check_is_what_the_guard_runs_and_it_fails_closed(session, monkeypatch):
    rid = rooms.create("r")["id"]
    pixel = _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    did = rooms.page(rid)["dispatches"][0]["id"]
    assert rooms.admits(did) == (True, "")
    _run(rooms.pass_once())
    guard = session.guards[0]
    assert guard.binding == f"room:{rid}" and guard.attended is True and callable(guard.admit)
    rooms.remove_bot(rid, pixel["id"])
    assert rooms.admits(did) == (False, "the bot left the room")
    monkeypatch.setattr(rooms, "_one", lambda _d: (_ for _ in ()).throw(sqlite3.Error("x")))
    assert rooms.admits(did)[0] is False


def test_an_archived_room_takes_no_message_and_submits_nothing(session):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    rooms.set_archived(rid, True)
    _run(rooms.pass_once())
    assert session.submits == [] and _states(rid) == [("not_sent", False)]
    with pytest.raises(rooms.RoomError) as e:
        rooms.post(rid, "more")
    assert e.value.status == 409
    with pytest.raises(rooms.RoomError):
        rooms.delete(rooms.create("open")["id"])  # only an archived room is deleted
    rooms.delete(rid)
    assert [r["title"] for r in rooms.list_rooms()] == ["open"]


def test_archiving_a_bots_session_makes_it_leave_its_rooms(session):
    rid = rooms.create("r")["id"]
    pixel = _bot(rid, "pixel")
    assert rooms.bot_room(pixel["session_key"]) == rid
    assert rooms.session_archived(pixel["session_key"]) == 1
    assert rooms.bot_room(pixel["session_key"]) is None
    assert rooms.post(rid, "@pixel still there?")["dispatches"] == []


def test_a_rooms_bot_is_the_rooms_and_neither_hq_nor_a_mission_takes_it(monkeypatch):
    from agent_sessions import missions

    rid = rooms.create("Checkout")["id"]
    key = _bot(rid, "pixel")["session_key"]
    monkeypatch.setattr(missions, "all_active_memberships", lambda: {})
    view = session_driver.view(key)
    assert (view["who"], view["room_id"]) == ("room", rid)
    assert session_driver.views([key, "claude-api:other"])[key]["who"] == "room"
    assert session_driver.row_fact(None, False, True) == {"who": "room"}
    ok, why = session_driver.check(key, {"cid": "c", "generation": 0, "verb": "send"})
    assert (ok, why) == (False, session_driver.ROOM_HELD)
    for take in (
        lambda: session_driver.adopt(key, cid="c", generation=0, title="t"),
        lambda: session_driver.hand_back(key, 0),
    ):
        with pytest.raises(session_driver.DriverError) as e:
            take()
        assert e.value.args[:2] == (409, session_driver.ROOM_HELD) or "room" in str(e.value)
    with pytest.raises(missions.MissionError) as e:
        session_driver.refuse_room_bot(key)
    assert e.value.status == 409
    # A mission's hold still comes first in what is shown.
    monkeypatch.setattr(missions, "all_active_memberships", lambda: {key: "m1"})
    assert session_driver.view(key)["who"] == "mission"
    # Once it left the room it is an ordinary session again.
    monkeypatch.setattr(missions, "all_active_memberships", lambda: {})
    rooms.session_archived(key)
    assert session_driver.view(key)["who"] == "commander"
    session_driver.refuse_room_bot(key)


def test_an_archived_rooms_bot_stays_the_rooms_so_restore_never_meets_a_mission(
    session, monkeypatch
):
    """Hermes on PR #2528: archive → mission adoption → restore → dispatch. Archiving ends no
    membership, so the adoption is refused while the room is archived; and the admission reads
    the mission's hold itself, so a hold that got in any other way still admits nothing."""
    from agent_sessions import missions

    rid = rooms.create("Checkout")["id"]
    key = _bot(rid, "pixel")["session_key"]
    rooms.set_archived(rid, True)
    assert rooms.bot_room(key) == rid and rooms.bot_rooms()[key]["archived"] is True
    with pytest.raises(missions.MissionError) as e:
        session_driver.refuse_room_bot(key)
    assert e.value.status == 409
    assert session_driver.view(key)["who"] == "room"
    rooms.set_archived(rid, False)
    did = rooms.post(rid, "@pixel go")["dispatches"][0]["id"]
    assert rooms.admits(did) == (True, "")
    # A mission's hold that exists anyway: the room's turn is not admitted into it.
    monkeypatch.setattr(missions, "all_active_memberships", lambda: {key: "m1"})
    assert rooms.admits(did) == (False, "a mission holds this session")
    monkeypatch.setattr(
        missions, "all_active_memberships", lambda: (_ for _ in ()).throw(sqlite3.Error("x"))
    )
    assert rooms.admits(did)[0] is False


def test_a_session_somebody_else_drives_or_another_rooms_bot_is_not_bound(monkeypatch):
    """Hermes on PR #2528: binding checks ownership inside the session's fence, and a session is
    a bot in at most one room (the store's own index says so too)."""
    from agent_sessions import missions

    a, b = rooms.create("a")["id"], rooms.create("b")["id"]

    def reserve(rid, nick):
        return rooms.reserve_bot(
            rid, op=str(uuid.uuid4()), nick=nick, engine="claude-api", cwd="/tmp",
            answers_to=rooms.EVERYONE, specialist=None,
        )["id"]  # fmt: skip

    key = "claude-api:11111111-1111-4111-8111-111111111111"
    first = reserve(a, "pixel")
    monkeypatch.setattr(missions, "all_active_memberships", lambda: {key: "m1"})
    with pytest.raises(rooms.RoomError) as e:
        rooms.bind_session(first, key)
    assert (e.value.status, str(e.value)) == (409, "a mission holds this session")
    monkeypatch.setattr(missions, "all_active_memberships", lambda: {})
    monkeypatch.setattr(session_driver, "record", lambda _k: {"who": session_driver.HQ})
    with pytest.raises(rooms.RoomError) as e:
        rooms.bind_session(first, key)
    assert (e.value.status, str(e.value)) == (409, "HQ drives this session")
    monkeypatch.setattr(session_driver, "record", lambda _k: (_ for _ in ()).throw(OSError("disk")))
    with pytest.raises(rooms.RoomError) as e:
        rooms.bind_session(first, key)
    assert e.value.status == 503
    assert rooms.bot(a, first)["session_key"] is None, "a refused bind stored nothing"
    monkeypatch.setattr(session_driver, "record", lambda _k: None)
    assert rooms.bind_session(first, key)["session_key"] == key
    assert rooms.bind_session(first, key)["session_key"] == key  # the same bind again
    # The same session in a second room, also an archived first room, is refused.
    second = reserve(b, "quill")
    for archived in (False, True):
        rooms.set_archived(a, archived)
        with pytest.raises(rooms.RoomError) as e:
            rooms.bind_session(second, key)
        assert (e.value.status, str(e.value)) == (409, "this session is already a bot in a room")
    with pytest.raises(rooms.RoomError, match="UNIQUE"), rooms._tx() as con:  # the index itself
        con.execute("UPDATE members SET session_key = ? WHERE id = ?", (key, second))
    # Once the first bot left, the session is free for another room.
    rooms.set_archived(a, False)
    rooms.remove_bot(a, first)
    assert rooms.bind_session(second, key)["session_key"] == key


def test_a_repeated_or_refused_bind_withdraws_no_authority(monkeypatch):
    """Hermes on PR #2528 (review 9466): two Add-a-bot requests for the same bot both reach
    `bind_session`. The first takes the session (its authority is withdrawn before the bind
    commits); the operator posts and a turn is admitted; the late second bind changes nothing
    and must not withdraw that turn's authority. Neither must a bind that is refused."""
    from agent_sessions import missions, native_authority, session_input

    withdrawn: list[str] = []
    real = session_input._withdraw_native_locked

    def withdraw(keys):
        withdrawn.extend(keys)
        real(keys)

    monkeypatch.setattr(session_input, "_withdraw_native_locked", withdraw)
    rid = rooms.create("r")["id"]
    mid = rooms.reserve_bot(
        rid, op=str(uuid.uuid4()), nick="pixel", engine="claude-api", cwd="/tmp",
        answers_to=rooms.EVERYONE, specialist=None,
    )["id"]  # fmt: skip
    key = f"claude-api:{mid}"
    rooms.bind_session(mid, key)  # the first request's bind: an actual change
    assert withdrawn == [key]
    epoch = session_input._epochs.get(key)
    did = rooms.post(rid, "@pixel go")["dispatches"][0]["id"]
    # A turn is admitted in between, through the room's own guard: a real authority token.
    tokens = session_input.admit_native(key, lambda: rooms.admits(did))
    assert native_authority.current(mid, tokens)
    rooms.bind_session(mid, key)  # the slower request's bind: the same answer, nothing moved
    assert withdrawn == [key] and session_input._epochs.get(key) == epoch
    assert native_authority.current(mid, tokens), "the worker's token is still usable"
    # A refused bind (another room wants the same session; a mission holds a new one) neither.
    other = rooms.reserve_bot(
        rooms.create("b")["id"], op=str(uuid.uuid4()), nick="quill", engine="claude-api",
        cwd="/tmp", answers_to=rooms.EVERYONE, specialist=None,
    )["id"]  # fmt: skip
    with pytest.raises(rooms.RoomError):
        rooms.bind_session(other, key)
    monkeypatch.setattr(missions, "all_active_memberships", lambda: {"claude-api:held": "m1"})
    with pytest.raises(rooms.RoomError):
        rooms.bind_session(other, "claude-api:held")
    assert withdrawn == [key] and session_input._epochs.get(key) == epoch
    assert native_authority.current(mid, tokens)
    # The positive control: a real change of who may write does withdraw it.
    rooms.remove_bot(rid, mid)
    assert not native_authority.current(mid, tokens)


def test_an_unreadable_rooms_store_refuses_an_adoption(monkeypatch):
    from agent_sessions import missions

    monkeypatch.setattr(rooms, "bot_room", lambda _k: (_ for _ in ()).throw(sqlite3.Error("x")))
    with pytest.raises(missions.MissionError) as e:
        session_driver.refuse_room_bot("claude-api:x")
    assert e.value.status == 503
    assert session_driver.check("claude-api:x", {"verb": "send"})[0] is False


# ---- the operator API ---------------------------------------------------------------------------


@pytest.fixture
def client(auth_cfg):
    return TestClient(create_app(auth_cfg), base_url="https://your-domain.example")


def _login(c, cfg):
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": cfg.origin},
        follow_redirects=False,
    )
    assert r.status_code == 303, r.text


def _csrf(c, cfg) -> dict:
    return {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": cfg.origin}


def test_the_operator_api_needs_a_login_csrf_and_the_origin(client, auth_cfg):
    assert client.get("/api/rooms").status_code == 401
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    assert client.post("/api/rooms", json={"title": "r"}).status_code == 403
    bad = {**h, "Origin": "https://evil.example"}
    assert client.post("/api/rooms", json={"title": "r"}, headers=bad).status_code == 403
    assert client.post("/api/rooms", json={"title": "r"}, headers=h).status_code == 201


def test_a_room_through_the_api_post_page_poll_rename_archive_delete(client, auth_cfg, session):
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    rid = client.post("/api/rooms", json={"title": "Checkout"}, headers=h).json()["id"]
    assert client.post("/api/rooms", json={"title": "x", "extra": 1}, headers=h).status_code == 422
    pixel = _bot(rid, "pixel")
    r = client.post(f"/api/rooms/{rid}/messages", json={"text": "@pixel go"}, headers=h)
    assert r.status_code == 201 and r.json()["dispatches"][0]["state"] == "pending"
    _run(rooms.pass_once())
    room = client.get(f"/api/rooms/{rid}").json()
    assert [m["nickname"] for m in room["members"]] == ["You", "pixel"]
    assert room["dispatches"][0]["state"] == "sent"
    key, op, _ = session.submits[0]
    session.finish(key, op, "done")
    _run(rooms.pass_once())
    poll = client.get(f"/api/rooms/{rid}/messages?after=1").json()
    assert [m["text"] for m in poll["messages"]] == ["done"] and poll["open"] == []
    assert client.get(f"/api/rooms/{rid}/messages?after=x").status_code == 422
    older = client.get(f"/api/rooms/{rid}/messages?before=2&limit=1").json()
    assert [m["seq"] for m in older["messages"]] == [1] and older["more_before"] is False
    assert client.get("/api/rooms?q=PIX").json()["rooms"][0]["id"] == rid
    assert client.get("/api/rooms?q=nothing").json()["rooms"] == []
    r = client.patch(
        f"/api/rooms/{rid}/bots/{pixel['id']}", json={"answers_to": "only_me"}, headers=h
    )
    assert r.json()["answers_to"] == "only_me"
    r = client.patch(f"/api/rooms/{rid}/bots/{pixel['id']}", json={"answers_to": "x"}, headers=h)
    assert r.status_code == 422
    assert client.delete(f"/api/rooms/{rid}/bots/{pixel['id']}", headers=h).json()["left"]
    assert (
        client.patch(f"/api/rooms/{rid}", json={"title": "New"}, headers=h).json()["title"] == "New"
    )
    assert client.delete(f"/api/rooms/{rid}", headers=h).status_code == 409
    assert client.patch(f"/api/rooms/{rid}", json={"archived": True}, headers=h).json()["archived"]
    assert client.get("/api/rooms").json()["rooms"] == []
    assert client.get("/api/rooms?archived=1").json()["rooms"][0]["id"] == rid
    assert client.delete(f"/api/rooms/{rid}", headers=h).json() == {"deleted": True}
    assert client.get(f"/api/rooms/{rid}").status_code == 404
    assert client.get("/api/rooms/not-an-id").status_code == 404


def test_adding_a_bot_creates_a_guarded_api_session_and_a_repeat_completes_the_same_one(
    client, auth_cfg, monkeypatch, tmp_path
):
    """`ask` only (#2527): the create never carries a bypass, and the request has no field for
    one. The caller's operation id finds the same bot again; the session's creation id is the
    member's id, made by the server, so a caller cannot aim a bot at an existing session by
    naming its creation id (Hermes on PR #2528)."""
    from agent_sessions.routes import rooms as routes

    created = []

    async def create_session(engine, cwd, *, operation_id, bypass=False, specialist=None, **kw):
        created.append((engine, cwd, operation_id, bypass, specialist))
        if len(created) == 1:
            raise structured_runtime.StructuredError(503, "the agent did not come up")
        return {"session_key": f"{engine}:{operation_id}"}

    monkeypatch.setattr(structured_runtime, "create_session", create_session)
    monkeypatch.setattr(routes, "_folder", lambda cwd: cwd)
    monkeypatch.setattr(routes, "_launch_of", lambda body: (body["engine"], None, None, None, None))
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    rid = client.post("/api/rooms", json={"title": "r"}, headers=h).json()["id"]
    op = str(uuid.uuid4())
    body = {"operation_id": op, "nickname": "pixel", "engine": "claude-api", "cwd": str(tmp_path)}
    r = client.post(f"/api/rooms/{rid}/bots", json={**body, "bypass": True}, headers=h)
    assert r.status_code == 422 and created == []  # no such field
    r = client.post(f"/api/rooms/{rid}/bots", json=body, headers=h)
    assert r.status_code == 503 and r.json()["member"]["session_key"] is None
    mid = r.json()["member"]["id"]
    assert mid != op
    r = client.post(f"/api/rooms/{rid}/bots", json=body, headers=h)  # the same request again
    assert r.status_code == 201 and r.json()["session_key"] == f"claude-api:{mid}"
    assert [c[2:4] for c in created] == [(mid, False), (mid, False)]
    r = client.post(f"/api/rooms/{rid}/bots", json=body, headers=h)  # and once it is complete
    assert r.status_code == 201 and len(created) == 2
    bots = [m for m in client.get(f"/api/rooms/{rid}").json()["members"] if m["kind"] == "bot"]
    assert len(bots) == 1


def test_a_bots_folder_and_agent_are_checked_before_anything_is_stored(client, auth_cfg, tmp_path):
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    rid = client.post("/api/rooms", json={"title": "r"}, headers=h).json()["id"]
    r = client.post(
        f"/api/rooms/{rid}/bots",
        json={"nickname": "pixel", "engine": "claude-api", "cwd": "/definitely/not/here"},
        headers=h,
    )
    assert r.status_code == 422 and "folder" in r.json()["detail"]
    assert [m["kind"] for m in client.get(f"/api/rooms/{rid}").json()["members"]] == ["operator"]


def test_the_dispatcher_does_not_run_when_switched_off(monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_ROOMS_LOOP", "0")
    _run(asyncio.wait_for(rooms.run(), timeout=1))  # returns at once


def test_a_rooms_members_are_found_by_index_in_a_new_and_in_an_upgraded_store():
    rid = rooms.create("r")["id"]
    plan = "EXPLAIN QUERY PLAN SELECT * FROM members WHERE room = ? ORDER BY joined, id"

    def uses_index() -> bool:
        con = sqlite3.connect(rooms.db_path())
        try:
            return "members_room" in str(con.execute(plan, (rid,)).fetchall())
        finally:
            con.close()

    assert uses_index()
    con = sqlite3.connect(rooms.db_path())
    con.execute("DROP INDEX members_room")
    con.execute("PRAGMA user_version=9")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    assert rooms.get(rid)["id"] == rid
    assert uses_index()


# ── Skip approvals (#2527; the operator's approval: issue 2527 comment 153259) ──────────────


def _before_v7(con: sqlite3.Connection) -> None:
    """Strip the v7 shape (#2605: the room's and each bot's guardrails) off a fresh store."""
    # v8 (#2866): read positions.
    con.execute("ALTER TABLE members DROP COLUMN seen")
    con.execute("ALTER TABLE members DROP COLUMN seen_at")
    con.execute("DROP INDEX members_room")  # v10
    con.execute("ALTER TABLE rooms DROP COLUMN send_now")  # v9
    con.execute("ALTER TABLE dispatches DROP COLUMN pushed")  # v9
    for stmt in (
        "ALTER TABLE rooms DROP COLUMN guardrails",
        "ALTER TABLE members DROP COLUMN guardrails",
        "ALTER TABLE remote_bots DROP COLUMN guardrails",
    ):
        con.execute(stmt)


def _before_v6(con: sqlite3.Connection) -> None:
    """Strip the v6 shape (#2597: a paired instance's bots here, and this instance's bots in
    rooms hosted elsewhere) off a fresh store, so a test can write an older one."""
    _before_v7(con)
    for stmt in (
        "DROP TABLE remote_dispatches",
        "DROP TABLE remote_bots",
        "ALTER TABLE members DROP COLUMN owner",
    ):
        con.execute(stmt)


def _before_v5(con: sqlite3.Connection) -> None:
    """Strip the v5 shape (#2594: peer members, message keys, the dispatch change counter) off a
    fresh store, so a test can write an older one."""
    _before_v6(con)
    for stmt in (
        "DROP TRIGGER dispatches_mark_new",
        "DROP TRIGGER dispatches_mark_moved",
        "DROP INDEX dispatches_mark",
        "DROP TABLE change_seq",
        "DROP INDEX messages_client_key",
        "DROP INDEX members_grant",
        "ALTER TABLE dispatches DROP COLUMN mark",
        "ALTER TABLE messages DROP COLUMN client_key",
        "ALTER TABLE messages DROP COLUMN client_digest",
        "ALTER TABLE members DROP COLUMN peer",
        "ALTER TABLE members DROP COLUMN grant_id",
    ):
        con.execute(stmt)


def test_a_store_written_by_the_first_build_gains_the_skip_choice_and_keeps_its_rows():
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    con = sqlite3.connect(rooms.db_path())
    con.execute("ALTER TABLE members DROP COLUMN skip")
    for table, col in (
        ("messages", "addressed"), ("messages", "attachments"), ("dispatches", "attachments"),
        ("dispatches", "turn"), ("messages", "tools"),
    ):  # fmt: skip
        con.execute(f"ALTER TABLE {table} DROP COLUMN {col}")
    _before_v5(con)
    con.execute("PRAGMA user_version=1")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    old = next(m for m in rooms.get(rid)["members"] if m["kind"] == "bot")
    assert old["nickname"] == "pixel" and old["skip_approvals"] is False
    new = rooms.reserve_bot(
        rid, op=str(uuid.uuid4()), nick="quill", engine="claude-api", cwd="/tmp",
        answers_to=rooms.EVERYONE, specialist=None, skip=True,
    )  # fmt: skip
    assert new["skip_approvals"] is True


def test_the_skip_choice_is_part_of_the_operation_a_repeat_must_match():
    rid = rooms.create("r")["id"]
    op = str(uuid.uuid4())
    kw = dict(op=op, nick="pixel", engine="claude-api", cwd="/tmp", specialist=None)
    first = rooms.reserve_bot(rid, answers_to=rooms.EVERYONE, skip=True, **kw)
    assert rooms.reserve_bot(rid, answers_to=rooms.EVERYONE, skip=True, **kw)["id"] == first["id"]
    with pytest.raises(rooms.RoomError) as e:
        rooms.reserve_bot(rid, answers_to=rooms.EVERYONE, skip=False, **kw)
    assert e.value.status == 409
    with pytest.raises(rooms.RoomError):
        rooms.reserve_bot(
            rid, answers_to=rooms.EVERYONE, skip="yes", **{**kw, "op": str(uuid.uuid4())}
        )


@pytest.fixture
def skipping(client, auth_cfg, monkeypatch, tmp_path):
    """The bot routes over a recorded runtime: what was created, what was switched, and which
    sessions skip prompts now."""
    from agent_sessions.routes import rooms as routes

    seen = {"created": [], "switched": [], "bypass": set(), "fail_switch": 0, "can": True}

    async def create_session(engine, cwd, *, operation_id, bypass=False, **kw):
        seen["created"].append((operation_id, bypass))
        return {"session_key": f"{engine}:{operation_id}"}

    async def enable_bypass(key, *, operation_id, user):
        if seen["fail_switch"]:
            seen["fail_switch"] -= 1
            raise structured_runtime.StructuredError(503, "session tools may still be running")
        seen["switched"].append((key, operation_id, user))
        seen["bypass"].add(key)
        return {}

    monkeypatch.setattr(structured_runtime, "create_session", create_session)
    monkeypatch.setattr(structured_runtime, "enable_bypass", enable_bypass)
    monkeypatch.setattr(session_driver, "bypass_now", lambda key: key in seen["bypass"])
    monkeypatch.setattr(routes, "_folder", lambda cwd: cwd)
    monkeypatch.setattr(routes, "_launch_of", lambda body: (body["engine"], None, None, None, None))
    monkeypatch.setattr(routes, "_can_skip", lambda engine: seen["can"])
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    rid = client.post("/api/rooms", json={"title": "r"}, headers=h).json()["id"]
    body = {"nickname": "pixel", "engine": "claude-api", "cwd": str(tmp_path)}
    return client, h, rid, body, seen


def test_a_bot_added_with_skip_approvals_is_created_guarded_then_switched_once(skipping):
    client, h, rid, body, seen = skipping
    op = str(uuid.uuid4())
    req = {**body, "operation_id": op, "skip_approvals": True}
    r = client.post(f"/api/rooms/{rid}/bots", json=req, headers=h)
    assert r.status_code == 201 and r.json()["skip_approvals"] is True
    mid, key = r.json()["id"], r.json()["session_key"]
    assert seen["created"] == [(mid, False)]  # never a bypass creation
    assert [(k, u) for k, _op, u in seen["switched"]] == [(key, "marcus")]
    r = client.post(f"/api/rooms/{rid}/bots", json=req, headers=h)  # the same request again
    assert r.status_code == 201 and len(seen["created"]) == 1 and len(seen["switched"]) == 1
    bot = next(m for m in client.get(f"/api/rooms/{rid}").json()["members"] if m["kind"] == "bot")
    assert bot["skip_approvals"] is True


def test_a_bot_added_without_the_choice_asks_and_nothing_is_switched(skipping):
    client, h, rid, body, seen = skipping
    r = client.post(f"/api/rooms/{rid}/bots", json=body, headers=h)
    assert r.status_code == 201 and r.json()["skip_approvals"] is False
    assert seen["switched"] == []


@pytest.mark.parametrize("bad", ["true", 1, None, "yes"])
def test_skip_approvals_is_a_real_boolean_or_nothing_is_stored(skipping, bad):
    client, h, rid, body, seen = skipping
    r = client.post(f"/api/rooms/{rid}/bots", json={**body, "skip_approvals": bad}, headers=h)
    assert r.status_code == 422 and seen["created"] == []
    assert len(client.get(f"/api/rooms/{rid}").json()["members"]) == 1


def test_an_agent_that_cannot_skip_is_refused_before_anything_is_stored(skipping):
    client, h, rid, body, seen = skipping
    seen["can"] = False
    r = client.post(f"/api/rooms/{rid}/bots", json={**body, "skip_approvals": True}, headers=h)
    assert r.status_code == 422 and seen["created"] == []
    assert len(client.get(f"/api/rooms/{rid}").json()["members"]) == 1


def test_a_switch_that_fails_leaves_a_bot_that_asks_and_the_same_request_finishes_it(skipping):
    client, h, rid, body, seen = skipping
    seen["fail_switch"] = 1
    req = {**body, "operation_id": str(uuid.uuid4()), "skip_approvals": True}
    r = client.post(f"/api/rooms/{rid}/bots", json=req, headers=h)
    assert r.status_code == 503
    assert r.json()["member"]["session_key"] and r.json()["member"]["skip_approvals"] is False
    r = client.post(f"/api/rooms/{rid}/bots", json=req, headers=h)
    assert r.status_code == 201 and r.json()["skip_approvals"] is True
    assert len(seen["created"]) == 1 and len(seen["switched"]) == 1


def test_the_owner_turns_skip_approvals_on_later_and_it_cannot_be_turned_off_here(skipping):
    client, h, rid, body, seen = skipping
    mid = client.post(f"/api/rooms/{rid}/bots", json=body, headers=h).json()["id"]
    url = f"/api/rooms/{rid}/bots/{mid}"
    for bad in (False, "true", 1, None):
        assert client.patch(url, json={"skip_approvals": bad}, headers=h).status_code == 422
    assert seen["switched"] == []
    r = client.patch(url, json={"skip_approvals": True}, headers=h)
    assert r.status_code == 200 and r.json()["skip_approvals"] is True
    assert len(seen["switched"]) == 1
    r = client.patch(url, json={"skip_approvals": True}, headers=h)  # already on: nothing more
    assert r.status_code == 200 and len(seen["switched"]) == 1
    # Answers-to still changes alone, and reports what the session says now.
    r = client.patch(url, json={"answers_to": "only_me"}, headers=h)
    assert r.json()["answers_to"] == "only_me" and r.json()["skip_approvals"] is True


def test_a_bot_that_left_or_whose_session_cannot_be_read_is_not_switched(skipping, monkeypatch):
    client, h, rid, body, seen = skipping
    mid = client.post(f"/api/rooms/{rid}/bots", json=body, headers=h).json()["id"]

    def unreadable(key):
        raise OSError("no record")

    monkeypatch.setattr(session_driver, "bypass_now", unreadable)
    bot = next(m for m in client.get(f"/api/rooms/{rid}").json()["members"] if m["kind"] == "bot")
    assert bot["skip_approvals"] is None  # unknown is said, never "asks first"
    monkeypatch.setattr(session_driver, "bypass_now", lambda key: False)
    rooms.remove_bot(rid, mid)
    r = client.patch(f"/api/rooms/{rid}/bots/{mid}", json={"skip_approvals": True}, headers=h)
    assert r.status_code == 409 and seen["switched"] == []


# ── To addressing and files (#2547) ────────────────────────────────────────────────────────────


def _upload(name: str, data: bytes = b"hello") -> str:
    from agent_sessions.routes.upload import uploads_dir

    uploads_dir().mkdir(parents=True, exist_ok=True)
    stored = f"20261208-101500-{name}"
    (uploads_dir() / stored).write_bytes(data)
    return stored


def test_a_store_written_before_the_to_row_gains_its_columns_and_keeps_its_messages(session):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel hi")
    con = sqlite3.connect(rooms.db_path())
    for table, col in (
        ("messages", "addressed"), ("messages", "attachments"), ("dispatches", "attachments"),
        ("dispatches", "turn"), ("messages", "tools"),
    ):  # fmt: skip
        con.execute(f"ALTER TABLE {table} DROP COLUMN {col}")
    _before_v5(con)
    con.execute("PRAGMA user_version=2")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    old = rooms.page(rid)["messages"][0]
    assert old["text"] == "@pixel hi" and old["addressed"] is None and old["attachments"] == []
    _run(rooms.pass_once())  # the dispatch stored by the older build is still sent as it was
    assert [t for _k, _o, t in session.submits] and session.files[session.submits[0][1]] is None


def test_a_bot_picked_in_to_is_addressed_without_a_typed_mention(session):
    rid = rooms.create("r")["id"]
    a, b = _bot(rid, "pixel"), _bot(rid, "quill")
    out = rooms.post(rid, "what do you think?", to=[b["id"]])
    assert [d["target"] for d in out["dispatches"]] == [b["id"]]
    assert out["message"]["addressed"] == [b["id"]]
    assert rooms.page(rid)["messages"][0]["addressed"] == [b["id"]]
    _run(rooms.pass_once())
    assert [k for k, _o, _t in session.submits] == [b["session_key"]]
    assert a["session_key"] not in session.turns


def test_to_and_a_mention_of_the_same_bot_start_one_turn_to_first_then_mentions(session):
    rid = rooms.create("r")["id"]
    a, b = _bot(rid, "pixel"), _bot(rid, "quill")
    out = rooms.post(rid, "@quill and @pixel: go", to=[a["id"]])
    assert [d["target"] for d in out["dispatches"]] == [a["id"], b["id"]]
    assert out["message"]["addressed"] == [a["id"], b["id"]]


def test_a_message_with_nobody_in_to_and_no_mention_is_a_note(session):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    out = rooms.post(rid, "note to self", to=[])
    assert out["dispatches"] == [] and out["message"]["addressed"] is None


@pytest.mark.parametrize("how", ["left", "no_session", "other_room", "unknown"])
def test_a_to_entry_that_is_not_a_bot_with_a_session_here_refuses_the_whole_message(session, how):
    rid = rooms.create("r")["id"]
    ok = _bot(rid, "pixel")
    if how == "left":
        gone = _bot(rid, "quill")
        rooms.remove_bot(rid, gone["id"])
        bad = gone["id"]
    elif how == "no_session":
        bad = rooms.reserve_bot(
            rid, op=str(uuid.uuid4()), nick="quill", engine="claude-api", cwd="/tmp",
            answers_to=rooms.EVERYONE, specialist=None,
        )["id"]  # fmt: skip
    elif how == "other_room":
        bad = _bot(rooms.create("other")["id"], "quill")["id"]
    else:
        bad = str(uuid.uuid4())
    with pytest.raises(rooms.RoomError) as e:
        rooms.post(rid, "hi", to=[ok["id"], bad])
    assert e.value.status == 409
    assert rooms.page(rid)["messages"] == [] and _states(rid) == []


@pytest.mark.parametrize("bad", ["pixel", [1], [None], ["not-a-uuid"], {"a": 1}])
def test_to_is_a_list_of_member_ids(bad):
    rid = rooms.create("r")["id"]
    with pytest.raises(rooms.RoomError):
        rooms.post(rid, "hi", to=bad)


def test_to_names_each_bot_once():
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    with pytest.raises(rooms.RoomError):
        rooms.post(rid, "hi", to=[a["id"], a["id"]])


def test_files_go_to_each_addressed_bot_with_the_turn_and_are_named_on_the_message(session):
    rid = rooms.create("r")["id"]
    a, b = _bot(rid, "pixel"), _bot(rid, "quill")
    f1, f2 = _upload("plan.pdf", b"one"), _upload("shot.png", b"two")
    out = rooms.post(rid, "look at these", to=[a["id"], b["id"]], attachments=[f1, f2])
    assert out["message"]["attachments"] == [
        {"stored": f1, "name": "plan.pdf"},
        {"stored": f2, "name": "shot.png"},
    ]
    _run(rooms.pass_once())
    assert len(session.submits) == 2
    assert all(session.files[op] == [f1, f2] for _k, op, _t in session.submits)


def test_a_message_without_files_submits_the_call_it_always_was(session):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel hi")
    _run(rooms.pass_once())
    assert session.files[session.submits[0][1]] is None


def test_a_message_with_files_needs_no_text_and_one_without_either_is_refused(session):
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    out = rooms.post(rid, "", to=[a["id"]], attachments=[_upload("a.txt")])
    assert out["message"]["text"] == "" and len(out["dispatches"]) == 1
    with pytest.raises(rooms.RoomError):
        rooms.post(rid, "  ", to=[a["id"]])


@pytest.mark.parametrize(
    "bad",
    [
        "20261208-101500-a.txt",
        ["../etc/passwd"],
        ["/etc/passwd"],
        ["20261208-101500-missing.txt"],
        [7],
        ["x"] * 5,
    ],
)
def test_attachments_are_existing_uploads_by_stored_name_at_most_four(bad):
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    with pytest.raises(rooms.RoomError):
        rooms.post(rid, "hi", to=[a["id"]], attachments=bad)
    assert rooms.page(rid)["messages"] == []


def test_a_files_name_keeps_a_leading_number_and_a_letter_of_any_script_blocks_a_mention():
    # Hermes on #2571: the same two rules on the server as in `roomModel.ts`.
    assert rooms._file_names([{"stored": "20261208-101500-123-plan.pdf"}]) == ["123-plan.pdf"]
    assert rooms._file_names([{"stored": "20261208-101500-plan.pdf"}]) == ["plan.pdf"]
    assert rooms.mentions("café@pixel и@quill") == []
    assert rooms.mentions("café @pixel") == ["pixel"]


def test_a_file_is_attached_once():
    rid = rooms.create("r")["id"]
    f = _upload("a.txt")
    with pytest.raises(rooms.RoomError):
        rooms.post(rid, "hi", attachments=[f, f])


@pytest.mark.parametrize("how", ["changed", "gone"])
def test_a_file_that_changed_since_it_was_posted_is_not_handed_over(session, how):
    from agent_sessions.routes.upload import uploads_dir

    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    f = _upload("plan.pdf", b"as posted")
    rooms.post(rid, "read it", to=[a["id"]], attachments=[f])
    if how == "changed":
        (uploads_dir() / f).write_bytes(b"something else")
    else:
        (uploads_dir() / f).unlink()
    _run(rooms.pass_once())
    assert session.submits == []
    d = rooms.page(rid)["dispatches"][0]
    assert d["state"] == rooms.NOT_SENT and "plan.pdf" in d["reason"]


def test_a_dispatch_whose_stored_file_list_was_altered_is_not_sent(session):
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    f, other = _upload("plan.pdf", b"one"), _upload("other.pdf", b"two")
    rooms.post(rid, "read it", to=[a["id"]], attachments=[f])
    con = sqlite3.connect(rooms.db_path())
    row = json.loads(con.execute("SELECT attachments FROM dispatches").fetchone()[0])
    row[0]["stored"] = other
    con.execute("UPDATE dispatches SET attachments = ?", (json.dumps(row),))
    con.commit()
    con.close()
    _run(rooms.pass_once())
    assert session.submits == [] and [st for st, _r in _states(rid)] == [rooms.NOT_SENT]


def test_files_reach_only_the_addressed_bot_and_are_named_in_the_context_of_the_next(session):
    rid = rooms.create("r")["id"]
    a, b = _bot(rid, "pixel"), _bot(rid, "quill")
    f = _upload("plan.pdf")
    rooms.post(rid, "read it", to=[a["id"]], attachments=[f])
    out = rooms.post(rid, "and you?", to=[b["id"]])
    _run(rooms.pass_once())
    turn = next(t for k, _o, t in session.submits if k == b["session_key"])
    assert "[attached: plan.pdf]" in turn
    op = next(o for k, o, _t in session.submits if k == b["session_key"])
    assert session.files[op] is None and out["message"]["attachments"] == []


def test_a_dispatch_names_the_turn_it_is_in_the_bots_session(session):
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    rooms.post(rid, "hi", to=[a["id"]])
    _run(rooms.pass_once())
    d = rooms.page(rid)["dispatches"][0]
    assert d["attempt"] == session.submits[0][1]


def test_the_message_route_takes_to_and_attachments(client, auth_cfg, session):
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    f = _upload("a.txt")
    r = client.post(
        f"/api/rooms/{rid}/messages",
        json={"text": "", "to": [a["id"]], "attachments": [f]},
        headers=h,
    )
    assert r.status_code == 201, r.text
    assert r.json()["message"]["addressed"] == [a["id"]]
    r = client.post(f"/api/rooms/{rid}/messages", json={"text": "x", "to": "pixel"}, headers=h)
    assert r.status_code == 422
    r = client.post(f"/api/rooms/{rid}/messages", json={"text": "x", "other": 1}, headers=h)
    assert r.status_code == 422


@pytest.mark.parametrize("how", ["refuse", "not_sent"])
def test_send_again_hands_over_the_same_files(session, how):
    session.answer = how
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    f = _upload("plan.pdf")
    rooms.post(rid, "read it", to=[a["id"]], attachments=[f])
    _run(rooms.pass_once())
    did = rooms.page(rid)["dispatches"][0]["id"]
    session.answer = "sent"
    _run(rooms.send_again(rid, did))
    _run(rooms.pass_once())
    (_, op1, text1), (_, op2, text2) = session.submits
    assert text1 == text2 and session.files[op1] == session.files[op2] == [f]


@pytest.mark.parametrize("change", [True, False])
def test_a_file_changed_after_the_rooms_check_is_refused_by_the_sessions_own_admission(
    session, monkeypatch, change
):
    # Hermes on #2571: the room's own hash check and the session's admission are two reads of
    # the file. The frozen hashes cross that boundary, so a change in between is refused by the
    # REAL `submit_turn` before the adapter is asked to submit anything.
    import types

    from agent_sessions import handoff
    from agent_sessions.routes.upload import uploads_dir

    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    f = _upload("plan.pdf", b"as posted")
    rooms.post(rid, "read it", to=[a["id"]], attachments=[f])
    frozen = hashlib.sha256(b"as posted").hexdigest()
    handed = []

    class Adapter(structured_runtime._NativeAdapter):
        async def submit(self, engine, native, tid, text, **kw):
            handed.append(kw.get("attachments"))
            raise RuntimeError("stop here: the adapter was reached")

    real_check = rooms._changed

    def check_then_change(files):
        why = real_check(files)
        if change:
            (uploads_dir() / f).write_bytes(b"something else")
        return why

    async def not_archived(_engine, _native):
        return None

    monkeypatch.setattr(rooms, "_changed", check_then_change)
    monkeypatch.setattr(structured_runtime, "submit_turn", _REAL_SUBMIT)
    monkeypatch.setattr(structured_runtime, "_key", lambda key: tuple(key.split(":", 1)))
    monkeypatch.setattr(structured_runtime, "_adapter", lambda _e, _o: Adapter())
    monkeypatch.setattr(structured_runtime, "_refuse_archived", not_archived)
    monkeypatch.setattr(
        structured_runtime, "describe", lambda *_a, **_k: types.SimpleNamespace(images=True)
    )
    monkeypatch.setattr(handoff, "api_blocks", lambda *_a: False)
    _run(rooms.pass_once())
    d = rooms.page(rid)["dispatches"][0]
    if change:
        assert handed == []
        assert d["state"] == rooms.NOT_SENT and "changed since it was posted" in d["reason"]
    else:
        assert [[x["sha256"] for x in h] for h in handed] == [[frozen]]


def test_a_file_that_changes_between_two_bots_reaches_only_the_bot_submitted_before(session):
    from agent_sessions.routes.upload import uploads_dir

    rid = rooms.create("r")["id"]
    a, b = _bot(rid, "pixel"), _bot(rid, "quill")
    f = _upload("plan.pdf", b"as posted")
    rooms.post(rid, "read it", to=[a["id"], b["id"]], attachments=[f])
    real = session.submit_turn

    async def submit_then_change(key, **kw):
        out = await real(key, **kw)
        (uploads_dir() / f).write_bytes(b"something else")  # changed after the first handoff
        return out

    session.submit_turn = submit_then_change
    structured_runtime.submit_turn = submit_then_change
    _run(rooms.pass_once())
    _run(rooms.pass_once())
    assert len(session.submits) == 1
    by = {d["target"]: d for d in rooms.page(rid)["dispatches"]}
    first = session.submits[0][0]
    got, missed = (a, b) if first == a["session_key"] else (b, a)
    assert by[got["id"]]["state"] == rooms.SENT
    assert by[missed["id"]]["state"] == rooms.NOT_SENT and "plan.pdf" in by[missed["id"]]["reason"]


def test_send_again_does_not_hand_over_a_file_that_changed_since_it_was_posted(session):
    from agent_sessions.routes.upload import uploads_dir

    session.answer = "refuse"
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    f = _upload("plan.pdf", b"as posted")
    rooms.post(rid, "read it", to=[a["id"]], attachments=[f])
    _run(rooms.pass_once())
    did = rooms.page(rid)["dispatches"][0]["id"]
    (uploads_dir() / f).write_bytes(b"something else")
    session.answer = "sent"
    _run(rooms.send_again(rid, did))
    _run(rooms.pass_once())
    assert len(session.submits) == 1  # only the refused first try
    d = rooms.page(rid)["dispatches"][0]
    assert d["state"] == rooms.NOT_SENT and "plan.pdf" in d["reason"]


def test_a_message_steered_into_the_running_turn_names_that_turn_and_takes_its_answer(session):
    """Send now moves a queued message into the turn that is running (`delivery_turn_id`): the
    dispatch says which turn carries it, so the room shows that turn and no other."""
    session.answer = "queued"
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    key, op, _ = session.submits[0]
    assert rooms.page(rid)["dispatches"][0]["turn"] == op  # its own turn until it is moved
    running = str(uuid.uuid4())
    session.turns[key][running] = session._turn(running, "earlier work", "running")
    session.turns[key][op].update(state="delivered", delivery_turn_id=running)
    _run(rooms.pass_once())
    d = rooms.page(rid)["dispatches"][0]
    assert (d["state"], d["attempt"], d["turn"]) == ("sent", op, running)
    session.finish(key, running, "done, both")
    _run(rooms.pass_once())
    assert _states(rid) == [("answered", False)]
    assert rooms.page(rid)["messages"][-1]["text"] == "done, both"


def test_send_again_names_the_new_attempt_as_the_turn(session):
    session.answer = "not_sent"
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    _run(rooms.pass_once())
    did = rooms.page(rid)["dispatches"][0]["id"]
    session.answer = "sent"
    again = _run(rooms.send_again(rid, did))
    assert again["turn"] == again["attempt"] != did


def test_a_bots_answer_keeps_how_many_commands_and_tools_its_turn_ran(session):
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    rooms.post(rid, "go", to=[a["id"]])
    _run(rooms.pass_once())
    key, op, _ = session.submits[0]
    session.turns[key][op].update(
        tools=[{"id": "1"}, {"id": "2"}, {"id": "3"}], tools_truncated=True
    )
    session.finish(key, op, "done")
    _run(rooms.pass_once())
    mine, answer = rooms.page(rid)["messages"]
    assert mine["tools"] is None
    assert answer["text"] == "done" and answer["tools"] == {"count": 3, "more": True}


_BG = {"background": True}


@pytest.mark.parametrize(
    ("native", "tools", "want"),
    [
        ({"worker": "w1", "background_tasks": [{"task_id": "t"}]}, 2, {"count": 2, **_BG}),
        ({"worker": "w1", "background_active": True}, 0, {"count": 0, **_BG}),
        # No live worker: its last word about background work is history, not work.
        ({"worker": None, "background_active": True}, 0, None),
        ({"worker": "w1", "background_tasks": [], "background_active": False}, 1, {"count": 1}),
    ],
)
def test_an_answer_says_whether_its_session_still_had_background_work(session, native, tools, want):
    # #2547: the room page watches a bot's session after its answer only when the session said
    # background work was running as the answer was read.
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    rooms.post(rid, "go", to=[a["id"]])
    _run(rooms.pass_once())
    key, op, _ = session.submits[0]
    session.turns[key][op].update(tools=[{"id": str(i)} for i in range(tools)])
    session.native[key] = native
    session.finish(key, op, "done")
    _run(rooms.pass_once())
    got = rooms.page(rid)["messages"][-1]["tools"]
    assert got == (want and {"more": False, **want})


def test_an_answer_from_a_turn_without_tools_says_nothing_about_tools(session):
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    rooms.post(rid, "go", to=[a["id"]])
    _run(rooms.pass_once())
    key, op, _ = session.submits[0]
    session.finish(key, op, "done")
    _run(rooms.pass_once())
    assert rooms.page(rid)["messages"][-1]["tools"] is None


def test_a_store_from_before_the_tools_count_gains_it_and_keeps_its_answers(session):
    rid = rooms.create("r")["id"]
    a = _bot(rid, "pixel")
    rooms.post(rid, "go", to=[a["id"]])
    _run(rooms.pass_once())
    key, op, _ = session.submits[0]
    session.finish(key, op, "done")
    _run(rooms.pass_once())
    con = sqlite3.connect(rooms.db_path())
    con.execute("ALTER TABLE messages DROP COLUMN tools")
    _before_v5(con)
    con.execute("PRAGMA user_version=3")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    old = rooms.page(rid)["messages"][-1]
    assert old["text"] == "done" and old["tools"] is None


@pytest.mark.parametrize("how", ["skips", "unreadable"])
def test_every_room_response_shows_what_the_session_says_never_the_add_time_choice(
    skipping, monkeypatch, how
):
    """Ask → skip → rename / archive / restore / list: each response the page can install as
    the room says what the bot's session says now (Hermes on #2546)."""
    client, h, rid, body, seen = skipping
    r = client.post(
        f"/api/rooms/{rid}/bots", json={**body, "operation_id": str(uuid.uuid4())}, headers=h
    )
    mid = r.json()["id"]
    assert r.json()["skip_approvals"] is False
    r = client.patch(f"/api/rooms/{rid}/bots/{mid}", json={"skip_approvals": True}, headers=h)
    assert r.status_code == 200 and r.json()["skip_approvals"] is True
    want = True
    if how == "unreadable":

        def cannot(key):
            raise RuntimeError("state unreadable")

        monkeypatch.setattr(session_driver, "bypass_now", cannot)
        want = None  # unknown is said; never "asks first"

    def bot_of(room):
        return next(m for m in room["members"] if m["id"] == mid)["skip_approvals"]

    assert bot_of(client.get(f"/api/rooms/{rid}").json()) is want
    renamed = client.patch(f"/api/rooms/{rid}", json={"title": "renamed"}, headers=h)
    assert renamed.status_code == 200 and bot_of(renamed.json()) is want
    archived = client.patch(f"/api/rooms/{rid}", json={"archived": True}, headers=h)
    assert archived.status_code == 200 and bot_of(archived.json()) is want
    listed = client.get("/api/rooms?archived=1").json()["rooms"]
    assert bot_of(next(x for x in listed if x["id"] == rid)) is want
    restored = client.patch(f"/api/rooms/{rid}", json={"archived": False}, headers=h)
    assert restored.status_code == 200 and bot_of(restored.json()) is want
