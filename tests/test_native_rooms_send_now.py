"""Always send now for a room, over the real runtime and worker: only the vendor CLI and the
service manager are substituted. The room's rules are in `test_rooms_send_now.py`."""

import asyncio
import signal

import pytest

import test_native_runtime as rt
from agent_sessions import native_ipc, rooms
from agent_sessions import structured_runtime as runtime
from test_rooms import _bot

host, project = rt.host, rt.project
ENGINES, frames, ident = rt.ENGINES, rt.frames, rt.ident


@pytest.fixture
def anyio_backend():
    return "asyncio"


async def _until(rid, want):
    """Run the dispatcher until the messages' states are ``want``."""
    for _ in range(300):
        await rooms.pass_once()
        got = [d["state"] for d in rooms.page(rid)["dispatches"]]
        if got == want:
            return
        await asyncio.sleep(0.02)
    raise AssertionError(got)


def _heard(project, words):
    return sum(1 for f in frames(project) if words in str(f["frame"]))


@pytest.mark.anyio
@pytest.mark.parametrize("source", ["codex", "claude"])
async def test_a_message_to_a_busy_bot_reaches_the_agent_while_its_turn_runs(host, project, source):
    rooms._pressed.clear()
    key = (await runtime.create_session(ENGINES[source], str(project), operation_id=ident()))[
        "session_key"
    ]
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel", key)
    active = ident()  # typed in the session itself: the turn that keeps the bot busy
    await runtime.submit_turn(key, operation_id=active, text="HANG")
    rooms.post(rid, "@pixel urgent guidance")
    await _until(rid, ["queued"])
    for _ in range(5):
        await rooms.pass_once()
    assert _heard(project, "urgent guidance") == 0  # off: it waits
    rooms.set_send_now(rid, True)
    if source == "codex":  # steered into the running turn, which goes on
        await _until(rid, ["sent"])
        assert rooms.page(rid)["dispatches"][0]["turn"] == active
    else:  # the running turn is stopped, and the message has its own
        await _until(rid, ["answered"])
        turns = (await runtime.snapshot(key))["turns"]
        assert next(t for t in turns if t["turn_id"] == active)["state"] == "interrupted"
    assert _heard(project, "urgent guidance") == 1


@pytest.mark.anyio
async def test_off_names_a_hand_over_the_worker_has_not_answered(host, project, monkeypatch):
    """The worker stands still after the request reached it: the client gives up, and the running
    turn is stopped only later. Off takes effect at once and never claims that nothing is left."""
    rooms._pressed.clear()
    key = (await runtime.create_session(ENGINES["claude"], str(project), operation_id=ident()))[
        "session_key"
    ]
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel", key)
    await runtime.submit_turn(key, operation_id=ident(), text="HANG")
    rooms.post(rid, "@pixel urgent guidance")
    await _until(rid, ["queued"])
    rooms.set_send_now(rid, True)

    call, encode, asked = rt.native_runtime._call, native_ipc.encode_request, []

    def encode_request(binding, request_id, action, params):
        frame = encode(binding, request_id, action, params)
        if action == "send_now":  # it accepted the connection; the request is written next
            asked.append(action)
            for p in host.procs.values():
                p.send_signal(signal.SIGSTOP)
        return frame

    async def short(gen, action, params, **kw):
        return await call(gen, action, params, **({"timeout": 0.5} if action == "send_now" else kw))

    monkeypatch.setattr(native_ipc, "encode_request", encode_request)
    monkeypatch.setattr(rt.native_runtime, "_call", short)
    try:
        await rooms.pass_once()
        assert asked == ["send_now"]
        off = rooms.set_send_now(rid, False)
        assert (off["send_now"], off["on_the_way"]) == (False, 1)
    finally:
        for p in host.procs.values():
            p.send_signal(signal.SIGCONT)
    await _until(rid, ["answered"])  # it did go in, after off: what the answer said
    assert rooms.set_send_now(rid, False)["on_the_way"] == 0
    assert _heard(project, "urgent guidance") == 1
