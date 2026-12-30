"""Always send now for a room: a message that queues behind a bot's running turn is sent now,
whoever in the room wrote it. The operation is the bot session's own Send now
(`structured_runtime.send_now`); contracts: `docs/invariants/rooms.md` (*A dispatch*).
"""

from __future__ import annotations

import sqlite3
import uuid

import pytest

from agent_sessions import rooms, structured_runtime
from test_rooms import Session, _bot, _run, _states


class Busy(Session):
    """A bot session with one turn running: new messages queue, and Send now steers."""

    def __init__(self, monkeypatch):
        super().__init__(monkeypatch)
        self.answer = "queued"
        self.pressed: list[dict] = []
        self.refuse = False
        self.revision = 1
        self.extra: dict = {}
        monkeypatch.setattr(structured_runtime, "send_now", self.send_now)

    async def snapshot(self, key, **kw):
        out = await super().snapshot(key, **kw)
        active = next((t["turn_id"] for t in out["turns"] if t["state"] == "running"), None)
        return {
            **out,
            "active_turn": active,
            "revision": self.revision,
            "native": {"worker": "w", "send_now": "steer", "send_now_state": "ready", **self.extra},
        }

    async def send_now(self, key, **kw):
        self.pressed.append(kw)
        if self.refuse:
            raise structured_runtime.StructuredError(409, "busy")
        self.turns[key][kw["queued_turn_id"]].update(
            state="delivered", delivery_turn_id=kw["turn_id"]
        )
        return {}


@pytest.fixture
def session(monkeypatch):
    rooms._pressed.clear()
    return Busy(monkeypatch)


def _busy_room(session, *, on=True):
    """A room whose bot works on the first message."""
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    if on:
        assert rooms.set_send_now(rid, True)["send_now"] is True
    session.answer = "sent"
    rooms.post(rid, "@pixel first")
    _run(rooms.pass_once())
    session.answer = "queued"
    key, first, _ = session.submits[0]
    return rid, key, first


def test_off_a_message_to_a_busy_bot_waits(session):
    rid, _key, _first = _busy_room(session, on=False)
    assert rooms.get(rid)["send_now"] is False
    rooms.post(rid, "@pixel second")
    _run(rooms.pass_once())
    assert session.pressed == []
    assert _states(rid)[-1] == ("queued", False)


def test_on_it_is_sent_into_the_running_turn_and_the_one_answer_is_posted_once(session):
    rid, key, first = _busy_room(session)
    rooms.post(rid, "@pixel second")
    _run(rooms.pass_once())
    second = session.submits[1][1]
    assert [(p["turn_id"], p["queued_turn_id"]) for p in session.pressed] == [(first, second)]
    _run(rooms.pass_once())
    session.finish(key, first, "both done")
    _run(rooms.pass_once())
    page = rooms.page(rid)
    assert [m["text"] for m in page["messages"]] == ["@pixel first", "@pixel second", "both done"]
    assert [(d["state"], d["reply_seq"]) for d in page["dispatches"]] == [("answered", 3)] * 2


def test_switching_it_on_sends_the_message_that_waits_already(session):
    rid, _key, _first = _busy_room(session, on=False)
    rooms.post(rid, "@pixel second")
    _run(rooms.pass_once())
    rooms.set_send_now(rid, True)
    _run(rooms.pass_once())
    assert len(session.pressed) == 1


def test_only_the_first_waiting_message_goes(session):
    rid, key, _first = _busy_room(session)
    typed = str(uuid.uuid4())  # the operator's own message in the session, ahead of the room's
    session.turns[key][typed] = session._turn(typed, "typed there", "queued")
    rooms.post(rid, "@pixel second")
    _run(rooms.pass_once())
    assert session.pressed == []


def test_a_refusal_leaves_it_queued_and_is_retried_a_bounded_number_of_times(session):
    rid, _key, _first = _busy_room(session)
    session.refuse = True
    rooms.post(rid, "@pixel second")
    for _ in range(3):
        _run(rooms.pass_once())
    assert len(session.pressed) == 1  # nothing changed in the session: not asked again
    for _ in range(10):
        session.revision += 1
        _run(rooms.pass_once())
    assert len(session.pressed) == rooms.SEND_NOW_TRIES
    assert len({p["operation_id"] for p in session.pressed}) == 1  # always the same request
    assert _states(rid)[-1] == ("queued", False)


def test_it_never_stops_background_work(session):
    rid, _key, _first = _busy_room(session)
    session.extra = {"send_now_state": "would_stop_background"}
    rooms.post(rid, "@pixel second")
    _run(rooms.pass_once())
    assert session.pressed == []


def test_a_message_that_may_no_longer_reach_the_bot_is_not_pushed(session, monkeypatch):
    rid, _key, _first = _busy_room(session)
    session.extra = {"send_now": None}
    rooms.post(rid, "@pixel second")
    _run(rooms.pass_once())
    session.extra = {}
    monkeypatch.setattr(rooms, "admits", lambda _did: (False, "the access ended"))
    _run(rooms.pass_once())
    assert session.pressed == []


def test_the_setting_is_refused_for_an_archived_room_and_a_non_boolean():
    rid = rooms.create("r")["id"]
    with pytest.raises(rooms.RoomError):
        rooms.set_send_now(rid, 1)
    rooms.set_archived(rid, True)
    with pytest.raises(rooms.RoomError):
        rooms.set_send_now(rid, True)


def test_a_store_from_before_the_setting_gains_it_switched_off():
    rid = rooms.create("r")["id"]
    con = sqlite3.connect(rooms.db_path())
    con.execute("DROP INDEX members_room")  # v10
    con.execute("ALTER TABLE rooms DROP COLUMN send_now")
    con.execute("ALTER TABLE dispatches DROP COLUMN pushed")
    con.execute("PRAGMA user_version=8")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    assert rooms.get(rid)["send_now"] is False


def _parked(session, rid):
    """A message that waits, as a pass that began with the switch on holds it."""
    rooms.post(rid, "@pixel second")
    _run(rooms.pass_once())
    rooms.set_send_now(rid, True)
    _todo, live = rooms._work()
    return next(d for d in live if d["state"] == "queued")


@pytest.mark.parametrize("off", [True, False])
@pytest.mark.parametrize("parked", ["snapshot", "admits"])
def test_switched_off_before_the_hand_over_nothing_is_sent_now(session, monkeypatch, parked, off):
    rid, _key, _first = _busy_room(session, on=False)
    waiting = _parked(session, rid)
    left = []

    def switch():
        if off:
            left.append(rooms.set_send_now(rid, False)["on_the_way"])

    if parked == "snapshot":
        real = structured_runtime.snapshot

        async def snapshot(key, **kw):
            switch()
            return await real(key, **kw)

        monkeypatch.setattr(structured_runtime, "snapshot", snapshot)
    else:
        real_admits = rooms.admits

        def admits(did):
            switch()
            return real_admits(did)

        monkeypatch.setattr(rooms, "admits", admits)
    _run(rooms._send_now(waiting))
    assert (len(session.pressed), left) == ((0, [0]) if off else (1, []))
    assert _states(rid)[-1] == ("queued", False)  # it keeps its place either way


def _off_during(session, monkeypatch, rid, waiting, then):
    """Switch off while the hand-over is outstanding, then end it with ``then``."""
    left = []

    async def send_now(_key, **kw):
        session.pressed.append(kw)
        left.append(rooms.set_send_now(rid, False)["on_the_way"])
        if then is not None:
            raise then
        return {}

    monkeypatch.setattr(structured_runtime, "send_now", send_now)
    _run(rooms._send_now(waiting))
    return left


@pytest.mark.parametrize("status", [None, 409, 503])
def test_switched_off_after_the_hand_over_says_so_until_the_outcome_is_known(
    session, monkeypatch, status
):
    """No answer is no proof that nothing happens: only a clear refusal, or the message leaving
    the queue, ends it."""
    rid, key, first = _busy_room(session, on=False)
    waiting = _parked(session, rid)
    lost = status and structured_runtime.StructuredError(status, "x")
    assert _off_during(session, monkeypatch, rid, waiting, lost) == [1]
    assert rooms.get(rid)["send_now"] is False  # off, whatever comes of that one
    assert rooms.set_send_now(rid, False)["on_the_way"] == (0 if status == 409 else 1)
    session.turns[key][waiting["attempt"]].update(state="delivered", delivery_turn_id=first)
    _run(rooms.pass_once())
    assert rooms.set_send_now(rid, False)["on_the_way"] == 0
    assert len(session.pressed) == 1


def test_a_refused_repeat_does_not_settle_the_first_request(session, monkeypatch):
    rid, _key, _first = _busy_room(session)
    replies = [503, 409]

    async def send_now(_key, **kw):
        raise structured_runtime.StructuredError(replies.pop(0), "x")

    monkeypatch.setattr(structured_runtime, "send_now", send_now)
    rooms.post(rid, "@pixel second")
    for _ in range(2):
        session.revision += 1
        _run(rooms.pass_once())
    assert replies == []
    assert rooms.set_send_now(rid, False)["on_the_way"] == 1
