# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ in encrypted rooms of a REAL Synapse (#3016), with people who use the library Element itself
uses (`tests/matrix_client`): what `test_matrix_crypto.py` assumes about both, checked against a
disposable server made for the run (`scripts/connectors-real-servers`, CI only).

Ann's client is set to "exclude insecure devices": she writes only to, and reads only from, sessions
their account has confirmed. So HQ answering her proves its session is one."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import secrets
import select
import subprocess
import time
from pathlib import Path

import httpx
import pytest

from agent_sessions import ask_attachments, ask_orchestrator, ask_store, hq_inbound
from agent_sessions import matrix_crypto as mc
from agent_sessions.connectors import store
from agent_sessions.connectors.adapters import matrix
from test_ask_orchestrator import App, answer
from test_connectors_real_servers import BASE, SERVERS, servers  # noqa: F401
from test_hq_inbound import cycle, messages, model  # noqa: F401

pytestmark = pytest.mark.skipif(
    not SERVERS, reason="needs scripts/connectors-real-servers (CI only)"
)
CLIENT = Path(__file__).parent / "matrix_client" / "client.mjs"


def run(coro):
    return asyncio.run(coro)


class Person:
    """Somebody at their own client."""

    def __init__(self, origin: str, name: str, password: str, signed_only: bool):
        env = {**os.environ, "MATRIX_CLIENT": json.dumps([origin, name, password])}
        self.proc = subprocess.Popen(
            ["node", str(CLIENT)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env
        )
        self.id = self("start", signedOnly=signed_only)["user"]

    def __call__(self, what: str, **args) -> dict:
        self.proc.stdin.write(json.dumps({"do": what, **args}).encode() + b"\n")
        self.proc.stdin.flush()
        ready, _, _ = select.select([self.proc.stdout], [], [], 90)
        assert ready, f"no answer to {what}"
        got = json.loads(self.proc.stdout.readline())
        assert "ok" in got, (what, got)
        return got["ok"]


class Home:
    """The homeserver and BattleLab in front of it, as the Commander uses both."""

    def __init__(self, s: dict, app: App):
        self.s, self.app, self.people = s, app, []
        self.tag = secrets.token_hex(4)

    def register(self, name: str) -> tuple[str, str]:
        url, name = f"{self.s['origin']}/_synapse/admin/v1/register", f"{name}-{self.tag}"
        nonce, password = httpx.get(url).json()["nonce"], secrets.token_hex(12)
        what = "\0".join([nonce, name, password, "notadmin"]).encode()
        mac = hmac.new(self.s["secret"].encode(), what, hashlib.sha1).hexdigest()
        r = httpx.post(url, json={"nonce": nonce, "username": name, "password": password,
                                  "admin": False, "mac": mac}, timeout=60)  # fmt: skip
        assert r.status_code == 200, r.text
        return name, password

    def person(self, name: str, signed_only: bool = True) -> Person:
        p = Person(self.s["origin"], *self.register(name), signed_only)
        self.people.append(p)
        return p

    def do(self, method: str, url: str, **body) -> dict:
        r = self.app.c.request(method, BASE + url, json=body or None, headers=self.app.hdr)
        assert r.status_code in (200, 201), r.text
        return r.json()

    def bot(self) -> str:
        """Added and signed in over the page's own routes."""
        self.login = self.register("hq")
        iid = self.do("POST", "", manifest_id="matrix")["id"]
        got = self.sign_in(iid)
        assert (got["status"], got["encryption"]) == ("ok", "ready"), got
        return iid

    def sign_in(self, iid: str) -> dict:
        user, password = self.login
        return self.do("POST", f"/{iid}/sign-in", origin=self.s["origin"], user=user,
                       password=password)  # fmt: skip

    def inst(self, iid: str) -> dict:
        return next(i for i in store.read()["instances"] if i["id"] == iid)

    def join(self, iid: str, room: str, by: Person) -> None:
        self.do("GET", f"/{iid}/recipients/candidates")
        got = self.do("POST", f"/{iid}/invites", room=room, inviter=by.id, accept=True)
        (row,) = [c for c in got["candidates"] if c["id"] == room]
        assert not row.get("unavailable"), row

    def pick(self, iid: str, room: str, *people: Person) -> str:
        got = self.do(
            "POST", f"/{iid}/hq-rooms", room=room, enabled=True, guardrails="",
            people=[{"id": p.id, "guardrails": ""} for p in people],
            generation=self.inst(iid)["generation"],
        )  # fmt: skip
        assert got["room"]["enabled"] and got["room"]["holds"], got
        from agent_sessions import hq_rooms

        rid = hq_rooms.route_id(iid, room)
        run(hq_inbound.poll_once(rid))  # where reading starts
        return rid

    def answer(self, rid: str, want: int = 1) -> list[dict]:
        """Cycles until ``want`` messages have come in and were answered."""
        end = time.monotonic() + 60
        while True:
            run(cycle(rid))
            done = [m for m in messages().values() if m["reply"]["state"] == "sent"]
            if len(done) >= want or time.monotonic() > end:
                assert len(done) >= want, messages()
                return done


@pytest.fixture
def home(servers, auth_cfg, monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_SESSIONS_HQ_INBOUND_PATH", str(tmp_path / "hq-inbound.json"))
    monkeypatch.setattr(mc, "_OPEN", {})
    monkeypatch.setattr(matrix, "_SESSION", {})
    app = App(auth_cfg)
    monkeypatch.setitem(hq_inbound._APP, "app", app.app)
    got = Home(servers["matrix"], app)
    yield got
    for p in got.people:
        p.proc.kill()
        p.proc.wait()


def test_a_person_and_hq_talk_in_an_encrypted_room(home, model):
    model(answer("Two sessions run."), answer("Got the file."))
    iid, ann = home.bot(), home.person("ann")
    room = ann("room", invite=[f"@{home.login[0]}:{home.s['name']}"], encrypted=True)["room"]
    home.join(iid, room, ann)
    rid = home.pick(iid, room, ann)
    ann("members", room=room, count=2)

    t = time.monotonic()
    ann("say", room=room, text="what runs?")
    (m,) = home.answer(rid)
    got = ann("read", room=room, text="Two sessions run.")
    print(f"question to answer in an encrypted room: {time.monotonic() - t:.2f} s")
    assert ask_orchestrator.turn_views(ask_store.read(m["cid"]))[0]["question"] == "what runs?"
    assert got["wire"] == "m.room.encrypted" and "sessions" not in got["wireContent"]
    assert got["shield"] in (None, 0), got  # no warning beside HQ's message

    data = b"rent, paid\n" * 1000
    ann("file", room=room, name="rent.txt", base64=base64.b64encode(data).decode())
    home.answer(rid, 2)
    files = ask_orchestrator.turn_views(ask_store.read(m["cid"]))[1]["attachments"]
    assert list(ask_attachments.read_text_bodies(m["cid"], files).values()) == [data]
    ann("read", room=room, text="Got the file.")
    assert ann("unreadable", room=room)["count"] == 0

    t = time.monotonic()
    ann("say", room=room, text="stop")
    run(cycle(rid))
    got = ann("read", room=room, text="0 waiting.")
    print(f"stop to its confirmation: {time.monotonic() - t:.2f} s")
    assert got["wire"] == "m.room.encrypted"


def test_everyone_in_the_room_reads_hq_and_a_newcomer_reads_what_comes_next(home, model):
    model(answer("First answer."), answer("Second answer."))
    iid, ann, sam = home.bot(), home.person("ann"), home.person("sam", signed_only=False)
    bot = f"@{home.login[0]}:{home.s['name']}"
    room = ann("room", invite=[bot], encrypted=True)["room"]
    home.join(iid, room, ann)
    rid = home.pick(iid, room, ann)
    ann("members", room=room, count=2)
    ann("say", room=room, text=f"{bot} one")
    home.answer(rid)
    ann("read", room=room, text="First answer.")
    ann("invite", room=room, user=sam.id)
    sam("join", room=room)
    ann("members", room=room, count=3)
    ann("say", room=room, text=f"{bot} two")
    home.answer(rid, 2)
    for p in (ann, sam):
        assert p("read", room=room, text="Second answer.")["sender"] == bot


def test_a_new_session_goes_on_and_a_removed_connector_leaves_no_keys(home, model):
    model(answer("Before."), answer("After."))
    iid, ann = home.bot(), home.person("ann")
    room = ann("room", invite=[f"@{home.login[0]}:{home.s['name']}"], encrypted=True)["room"]
    home.join(iid, room, ann)
    rid = home.pick(iid, room, ann)
    ann("members", room=room, count=2)
    ann("say", room=room, text="one")
    home.answer(rid)
    ann("read", room=room, text="Before.")
    # The process ends and another takes over the keys on disk.
    mc._OPEN.pop(iid).close()
    matrix._SESSION.clear()
    # And the Commander signs the bot in again: the old session's keys are gone.
    got = home.sign_in(iid)
    assert (got["status"], got["encryption"]) == ("ok", "ready"), got
    run(hq_inbound.poll_once(rid))
    ann("say", room=room, text="two")
    home.answer(rid, 2)
    ann("read", room=room, text="After.")
    home.do("DELETE", f"/{iid}")
    assert not (mc.root() / iid).exists()


def test_a_wrong_password_changes_nothing(home):
    iid = home.bot()
    before = home.inst(iid)
    user, _ = home.login
    r = home.app.c.post(
        f"{BASE}/{iid}/sign-in", headers=home.app.hdr,
        json={"origin": home.s["origin"], "user": user, "password": "wrong"},
    )  # fmt: skip
    assert r.status_code == 502 and "didn't accept" in r.json()["detail"]
    assert home.inst(iid) == before
