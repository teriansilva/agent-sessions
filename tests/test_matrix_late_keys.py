# ruff: noqa: F811 — the shared fixtures are used by name
"""Messages whose key arrives late (#3016), through the real inbound store, poll and stop: they keep
the place they came in at, are never lost between the two stores, and are never silently dropped.
Only the cryptography is a stand-in: an event opens once its id is in ``keys``."""

from __future__ import annotations

import time

import pytest

from agent_sessions import hq_inbound
from agent_sessions import matrix_crypto as mc
from agent_sessions.connectors.adapters import matrix
from test_ask_orchestrator import answer
from test_hq_inbound import _mx_on, cycle, messages, model, mx_replies, tg  # noqa: F401
from test_hq_rooms import ANN, connect, pick
from test_notify_routes import BOT, DM, ME, run


class Disk:
    """What a machine keeps on disk for messages that wait, without its keys."""

    waiting, wait = mc.Machine.waiting, mc.Machine.wait
    meta = {"signed": True}
    take = upload_body = lambda *_a: None  # its own keys: not what is tested here

    def __init__(self, iid):
        self.iid, self.dir = iid, mc.root() / iid
        self.dir.mkdir(parents=True, exist_ok=True)


@pytest.fixture
def keys(tg, monkeypatch):
    got: set[str] = set()

    async def crypto(bound, *_a, **_kw):
        return Disk(bound.instance_id), None

    async def decrypt(_m, _room, ev, _ask):
        if ev["event_id"] not in got:
            raise mc.CryptoError("no_key")
        return {**ev, "type": "m.room.message", "content": ev["content"]["clear"]}

    async def plain(*_a):
        return False

    monkeypatch.setattr(matrix, "crypto", crypto)
    monkeypatch.setattr(mc, "decrypt", decrypt)
    monkeypatch.setattr(matrix, "is_encrypted", plain)
    return got


def say(tg, keys, body: str, sender: str = ME, key: bool = True) -> str:
    eid = tg.say(sender=sender, body=body)
    ev = tg.timeline[-1]
    ev.update(type="m.room.encrypted", content={"clear": ev["content"]})
    ev["origin_server_ts"] = int(time.time() * 1000)
    if key:
        keys.add(eid)
    return eid


@pytest.fixture(params=["private", "room"])
def chat(request, tg, keys):
    """``(route, who writes)``: the Commander's own chat, and a room of three."""
    if request.param == "private":
        return _mx_on(), ME
    return pick(connect(tg, (BOT, ME, ANN)), {ANN: ""}), ANN


def texts() -> list[tuple[str, str]]:
    return [(m["state"], m["reason"]) for m in messages().values()]


def test_a_request_from_before_a_stop_never_runs_when_its_key_comes_later(tg, keys, model, chat):
    script = model(answer("After."))
    rid, who = chat
    late = say(tg, keys, "@hq delete it all", who, key=False)
    run(cycle(rid))
    assert script.bodies == []
    say(tg, keys, "stop" if who == ME else "@hq stop", who)
    run(cycle(rid))
    keys.add(late)
    run(cycle(rid))
    run(cycle(rid))
    assert script.bodies == []
    # What is written after the stop runs, late key or not.
    after = say(tg, keys, "@hq and now?", who, key=False)
    run(cycle(rid))
    keys.add(after)
    run(cycle(rid))
    assert len(script.bodies) == 1 and "and now?" in str(script.bodies[0]["messages"][-1])
    assert "delete it all" not in str(hq_inbound.read_strict())


def test_a_stop_in_the_same_batch_ends_only_what_came_before_it(tg, keys, model, chat):
    script = model(answer("Two."))
    rid, who = chat
    one = say(tg, keys, "@hq one", who, key=False)
    say(tg, keys, "stop" if who == ME else "@hq stop", who)
    two = say(tg, keys, "@hq two", who, key=False)
    run(cycle(rid))
    keys.update({one, two})
    run(cycle(rid))
    assert len(script.bodies) == 1 and "two" in str(script.bodies[0]["messages"][-1])


def test_a_late_message_survives_a_failure_before_it_is_recorded(
    tg, keys, model, chat, monkeypatch
):
    script = model(answer("Here."))
    rid, who = chat
    late = say(tg, keys, "@hq hello", who, key=False)
    run(cycle(rid))
    keys.add(late)

    def full(*_a, **_kw):
        raise OSError("disk full")

    with monkeypatch.context() as m:
        m.setattr(hq_inbound, "receive_matrix", full)
        with pytest.raises(OSError):
            run(hq_inbound.poll_once(rid))
    run(cycle(rid))
    assert len(script.bodies) == 1
    # Handed on once, and nothing of it waits any longer.
    run(cycle(rid))
    assert len(script.bodies) == 1 and Disk(rid_iid(rid)).waiting() == {}


def rid_iid(rid: str) -> str:
    return rid if rid.startswith("c_") else hq_inbound.read_strict()["routes"][rid]["iid"]


def test_recorded_but_not_yet_let_go_is_not_run_twice(tg, keys, model, chat, monkeypatch):
    script = model(answer("Once."))
    rid, who = chat
    late = say(tg, keys, "@hq hello", who, key=False)
    run(cycle(rid))
    keys.add(late)

    async def crash(*_a):
        raise mc.CryptoError("busy")

    with monkeypatch.context() as m:
        m.setattr(mc, "let_go", crash)
        run(cycle(rid))
    assert len(script.bodies) == 1 and DM in Disk(rid_iid(rid)).waiting()
    run(cycle(rid))
    assert len(script.bodies) == 1 and Disk(rid_iid(rid)).waiting() == {}


def test_an_unreadable_message_is_said_once_also_in_a_larger_room(
    tg, keys, model, chat, monkeypatch
):
    model(answer("unused"))
    rid, who = chat
    say(tg, keys, "@hq one", who, key=False)
    say(tg, keys, "@hq two", who, key=False)
    say(tg, keys, "somebody not picked", "@zoe:example.org", key=False)
    run(cycle(rid))
    assert mx_replies(tg) == []
    monkeypatch.setattr(mc, "WAIT_S", 0.0)
    run(cycle(rid))
    run(cycle(rid))
    (line,) = mx_replies(tg)
    assert "couldn't read" in line["body"]
    assert len(messages()) == 2 + (who == ME)  # in a room, nothing of anyone not picked


def test_words_not_meant_for_hq_leave_nothing_once_readable(tg, keys, model):
    script = model(answer("unused"))
    rid = pick(connect(tg, (BOT, ME, ANN)), {ANN: ""})
    late = say(tg, keys, "lunch at noon?", ANN, key=False)
    run(cycle(rid))
    (m,) = messages().values()
    assert (m["state"], m["text"]) == ("dropped", "")
    keys.add(late)
    run(cycle(rid))
    assert messages() == {} and script.bodies == [] and mx_replies(tg) == []
