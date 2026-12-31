"""An encrypted room through the connector's own transport and adapter (#3016): the homeserver is
`test_matrix_crypto`'s, behind httpx, and the other people write with nio's machine."""

from __future__ import annotations

import asyncio
import json
import time
from urllib.parse import unquote

import httpx
import pytest
from nio.crypto import encrypt_attachment

from agent_sessions import connector_http, hq_inbound
from agent_sessions import matrix_crypto as mc
from agent_sessions.connectors.adapters import matrix
from test_matrix_crypto import ANN, BOT, ROOM, SAM, Client, Server, home  # noqa: F401

IID, IDEM = "c_0123456789ab", "k" * 32
PLAIN = "!open:x.org"


class Homeserver(Server):
    def __init__(self):
        super().__init__()
        self.members = {ROOM: [BOT, ANN], PLAIN: [BOT, ANN]}
        self.encrypted, self.device = {ROOM}, "HQ"
        self.timeline: list = []
        self.sent: list = []
        self.media: dict = {}
        self.lose = 0
        self.on_lost = lambda: None

    def handler(self, r: httpx.Request) -> httpx.Response:
        path = unquote(r.url.raw_path.decode().split("?")[0]).removeprefix("/_matrix/client/")
        ok = lambda o: httpx.Response(200, json=o)  # noqa: E731
        no = httpx.Response(404, json={"errcode": "M_NOT_FOUND"})
        body = json.loads(r.content or b"{}") if r.method != "GET" else {}
        for step, (method, tail) in connector_http.MX_KEYS.items():
            if path.startswith("v3/" + tail.split("{")[0]) and r.method == method:
                self.asked.append((step, body))
                return ok(getattr(self, step)(BOT, self.device, body))
        if path == "v3/account/whoami":
            return ok({"user_id": BOT, **({"device_id": self.device} if self.device else {})})
        if path == "v3/sync":
            events, self.timeline = self.timeline, []
            tl = {"join": {ROOM: {"timeline": {"events": events}}}}
            return ok({**self.sync(BOT, self.device), "next_batch": "s2", "rooms": tl})
        if path.startswith("v1/media/download/"):
            return httpx.Response(200, content=self.media[path.rpartition("/")[2]])
        for room, members in self.members.items():
            at = f"v3/rooms/{room}/"
            if path == at + "state/m.room.encryption":
                return ok({"algorithm": mc.ALGORITHM}) if room in self.encrypted else no
            if path == at + "joined_members":
                return ok({"joined": {u: {} for u in members}})
            if path.startswith(at + "send/") and r.method == "PUT":
                kind, txn = path.removeprefix(at + "send/").split("/")
                self.sent.append((room, kind, txn, body))
                if self.lose:
                    self.lose -= 1
                    self.on_lost()
                    raise httpx.ReadTimeout("lost")
                return ok({"event_id": f"${len(self.sent)}"})
        return no


@pytest.fixture
def hs(monkeypatch):
    got = Homeserver()

    async def resolve(host, port):
        return ["93.184.216.34"]

    monkeypatch.setattr(connector_http, "_resolve", resolve)
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(got.handler))
    monkeypatch.setattr(connector_http, "_credential", lambda bound: ("Bearer t", ""))
    monkeypatch.setattr(matrix, "_SESSION", {})
    return got


def bound(**kw):
    return connector_http.Bound(
        instance_id=IID, generation=kw.pop("generation", 1), origin="https://x.org",
        auth_scheme="Bearer", label="Matrix", adapter="matrix-cs", for_read=False, **kw,
    )  # fmt: skip


def send(text, room=ROOM, **kw):
    return asyncio.run(connector_http._send(bound(for_send=True), room, text, IDEM, **kw))


def poll(room=ROOM, saved=True):
    """One poll; ``saved``: what it read is in the inbound store (`matrix.recorded`)."""
    b = bound(for_notify="inbound", destination=room)

    async def go():
        events, _nb, _gap = await matrix.messages(b, room, "s1")
        events = await matrix.in_clear(b, room, events)
        if saved:
            await matrix.recorded(b, room, events)
        return events

    return asyncio.run(go())


def restart():
    for m in mc._OPEN.values():
        asyncio.run(mc._run(m.close))
    mc._OPEN.clear()


def as_event(hs, i=-1):
    _room, kind, _txn, content = hs.sent[i]
    return {"type": kind, "event_id": f"$x{i}", "sender": BOT,
            "origin_server_ts": int(time.time() * 1000), "content": content}  # fmt: skip


def ready(room=ROOM):
    return asyncio.run(matrix.room_facts(bound(for_send=True), room))


def test_hq_writes_and_reads_in_an_encrypted_room(hs, tmp_path):
    facts = ready()
    assert facts["encrypted"] and facts["unavailable"] is None
    ann = Client(hs, ANN, "PHONE", tmp_path / "a")
    assert send("the words")["outcome"] == "sent"
    assert "the words" not in json.dumps(hs.sent) and hs.sent[0][1] == "m.room.encrypted"
    assert ann.read(as_event(hs))["body"] == "the words"
    hs.timeline = [ann.say("and back")]
    (ev,) = poll()
    assert ev["type"] == "m.room.message" and ev["content"]["body"] == "and back"


def test_a_repeat_sends_the_same_bytes_and_never_clear_text(hs, tmp_path):
    Client(hs, ANN, "PHONE", tmp_path / "a")
    hs.lose = 1
    assert send("once")["outcome"] == "sent"
    assert len(hs.sent) == 2 and hs.sent[0] == hs.sent[1]
    hs.sent, hs.lose = [], 1
    hs.on_lost = lambda: hs.encrypted.add(PLAIN)  # encrypted between the two requests
    assert send("in clear", PLAIN)["outcome"] == "unconfirmed"
    assert [k for _, k, _, _ in hs.sent] == ["m.room.message"]


def test_a_room_that_says_it_is_no_longer_encrypted_gets_nothing(hs, tmp_path):
    Client(hs, ANN, "PHONE", tmp_path / "a")
    assert send("1")["outcome"] == "sent"
    hs.encrypted.clear()
    assert send("2")["code"] == "downgraded" and len(hs.sent) == 1
    assert "says it isn't" in ready()["unavailable"]


def test_a_refusal_during_the_key_exchange_sends_nothing(hs, tmp_path):
    Client(hs, ANN, "PHONE", tmp_path / "a")
    ready()

    def withdrawn(fenced):
        if any(s == "claim" for s, _ in hs.asked):
            raise connector_http.ConnectorError("send_disabled", "off now")

    out = send("no", final_check=withdrawn)
    assert (out["outcome"], out["code"]) == ("failed", "send_disabled")
    assert not hs.sent and "to_device" not in {s for s, _ in hs.asked}


def test_a_token_without_its_own_session_keeps_the_other_rooms(hs, tmp_path):
    Client(hs, BOT, "HQ", tmp_path / "element")
    assert "another program" in ready()["unavailable"]
    assert send("x")["code"] == "crypto_foreign_keys"
    assert ready(PLAIN)["unavailable"] is None and send("x", PLAIN)["outcome"] == "sent"
    assert poll(PLAIN) == []
    hs.device = ""
    matrix._SESSION.clear()
    assert "session of its own" in ready()["unavailable"]


def test_clear_text_in_an_encrypted_room_is_nobodys_words(hs, tmp_path):
    ready()
    now = int(time.time() * 1000)
    words = {"msgtype": "m.text", "body": "rm"}
    hs.timeline = [{"type": "m.room.message", "event_id": "$1", "sender": ANN,
                    "origin_server_ts": now, "content": words}]  # fmt: skip
    assert poll() == []


def test_a_message_waits_for_its_key_across_a_restart_then_counts_as_unread(
    hs, tmp_path, monkeypatch
):
    ready()
    ann = Client(hs, ANN, "PHONE", tmp_path / "a")
    hs.timeline = [ann.say("late")]
    key = hs.box.pop((BOT, "HQ"))
    (ev,) = poll()
    assert (ev["type"], ev["content"], ev["sender"]) == (mc.WAITING, {}, ANN)
    restart()
    hs.box[(BOT, "HQ")] = key
    # Read, but not recorded: it comes again, also after a restart, until it is.
    for _ in range(2):
        assert [e["content"]["body"] for e in poll(saved=False)] == ["late"]
    restart()
    assert [e["content"]["body"] for e in poll()] == ["late"]
    assert poll() == []
    sam = Client(hs, SAM, "PC", tmp_path / "s2")
    hs.timeline = [sam.say("lost")]
    hs.box.clear()
    assert [e["type"] for e in poll()] == [mc.WAITING]
    monkeypatch.setattr(mc, "WAIT_S", 0.0)
    (ev,) = poll()
    assert (ev["type"], ev["content"], ev["sender"]) == (mc.UNREADABLE, {}, SAM)
    assert poll() == []


def test_a_file_is_checked_and_opened(hs):
    data = b"\x89PNG" + bytes(range(256)) * 40
    sealed, keys = encrypt_attachment(data)
    hs.media["abc"] = sealed
    ref = matrix.file_ref({"file": {**keys, "url": "mxc://x.org/abc"}})
    b = bound(for_notify="inbound", destination=ROOM)
    assert asyncio.run(matrix.media(b, ref, 1 << 20)) == data
    hs.media["abc"] = sealed[:-1] + bytes([sealed[-1] ^ 1])
    with pytest.raises(connector_http.ConnectorError):
        asyncio.run(matrix.media(b, ref, 1 << 20))
    assert matrix.file_ref({"file": {"url": "mxc://x.org/abc"}}) == ""


def test_an_unread_message_is_said_once(monkeypatch):
    now = time.time()
    ev = {"type": mc.UNREADABLE, "sender": ANN, "event_id": "$1", "content": {},
          "origin_server_ts": now * 1000}  # fmt: skip
    route = {"at": now - 60}
    assert hq_inbound.check_event(route, ev, ANN, "same", now)[0] == "unreadable"
    assert hq_inbound.check_event(route, ev, SAM, "same", now)[0] == "unsupported"


@pytest.mark.parametrize(
    ("room", "ok"),
    [("!31hneApxJ_1o-63DmFrpeqnkFfWppnzWso1JvH3ogLM", True), ("!r:x.org:8448", True),
     ("!short", False), ("!31hneApxJ_1o/63DmFrpeqnkFfWppnzWso1JvH3ogLM", False),
     ("!a/../b", False), (None, False)],
)  # fmt: skip
def test_a_room_of_version_12_has_no_server_in_its_id(room, ok):
    assert matrix.valid_room(room) is ok
    assert room is None or bool(connector_http._MX_ROOM_RE.fullmatch(room)) is ok


def test_the_first_message_after_a_room_became_encrypted_is_read(hs, tmp_path):
    hs.encrypted.clear()
    assert asyncio.run(matrix.set_up(bound(for_send=True))) == "ready"  # the connection test
    assert poll() == []  # an ordinary room so far
    hs.encrypted.add(ROOM)
    ann = Client(hs, ANN, "PHONE", tmp_path / "a")
    hs.timeline = [ann.say("now encrypted")]
    (ev,) = poll()
    assert ev["content"].get("body") == "now encrypted"
