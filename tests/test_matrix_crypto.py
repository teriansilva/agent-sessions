"""The Matrix connector's encryption (#3016): two parties over a homeserver made of dicts. The
other party is nio's machine used directly, so the engine isn't only tested against itself."""

from __future__ import annotations

import ast
import asyncio
import copy
import json
import re
import time
from pathlib import Path

import pytest
from nio import Api, KeysClaimResponse, KeysQueryResponse, KeysUploadResponse
from nio.crypto import Olm
from nio.events import MegolmEvent, OlmEvent
from nio.store import SqliteStore

from agent_sessions import matrix_crypto as mc

BOT, ANN, SAM, ROOM = "@hq:x.org", "@ann:x.org", "@sam:x.org", "!r:x.org"


class Server:
    def __init__(self):
        self.devices: dict = {}
        self.otk: dict = {}
        self.master: dict = {}
        self.box: dict = {}
        self.asked: list = []
        self.down: set = set()

    def ask_as(self, user: str, device: str):
        async def ask(step, body, txn=""):
            assert step in mc.STEPS
            self.asked.append((step, copy.deepcopy(body)))
            if step in self.down:
                raise OSError("no answer")
            return json.loads(json.dumps(getattr(self, step)(user, device, body)))

        return ask

    def upload(self, user, device, body):
        if "device_keys" in body:
            self.devices.setdefault(user, {})[device] = copy.deepcopy(body["device_keys"])
        mine = self.otk.setdefault((user, device), {})
        mine.update(body.get("one_time_keys") or {})
        return {"one_time_key_counts": {"signed_curve25519": len(mine)}}

    def query(self, _u, _d, body):
        return {
            "device_keys": {u: self.devices.get(u, {}) for u in body["device_keys"]},
            "master_keys": {u: k for u, k in self.master.items() if u in body["device_keys"]},
            "failures": {},
        }

    def claim(self, _u, _d, body):
        out: dict = {}
        for u, ds in body["one_time_keys"].items():
            for d in ds:
                if self.otk.get((u, d)):
                    k, v = self.otk[(u, d)].popitem()
                    out.setdefault(u, {})[d] = {k: v}
        return {"one_time_keys": out, "failures": {}}

    def signing(self, user, _d, body):
        self.master[user], self.signing_keys = body["master_key"], body
        return {}

    def signatures(self, user, _d, body):
        for d, keys in body[user].items():
            for u, sigs in keys["signatures"].items():
                self.devices[user][d]["signatures"].setdefault(u, {}).update(sigs)
        return {"failures": {}}

    def to_device(self, user, _d, body):
        for u, ds in body["messages"].items():
            for d, content in ds.items():
                e = {"type": "m.room.encrypted", "sender": user, "content": content}
                self.box.setdefault((u, d), []).append(e)
        return {}

    def sync(self, user, device):
        """A sync answer; reading it deletes the key messages, as a homeserver does."""
        return {
            "to_device": {"events": self.box.pop((user, device), [])},
            "device_one_time_keys_count": {
                "signed_curve25519": len(self.otk.get((user, device), {}))
            },
        }


class Client:
    """Somebody's Element."""

    def __init__(self, srv: Server, user: str, device: str, at: Path):
        at.mkdir(parents=True, exist_ok=True)
        self.srv, self.user, self.device = srv, user, device
        self.olm = Olm(user, device, SqliteStore(user, device, str(at), "k.db", "p"))
        body = json.loads(json.dumps(self.olm.share_keys()))
        self.olm.handle_response(KeysUploadResponse.from_dict(srv.upload(user, device, body)))

    def learn(self, users):
        q = self.srv.query("", "", {"device_keys": dict.fromkeys(users)})
        self.olm.handle_response(KeysQueryResponse.from_dict(json.loads(json.dumps(q))))

    def say(self, text, users=(BOT,)):
        self.learn(users)
        want = self.olm.get_missing_sessions(list(users))
        if want:
            got = self.srv.claim("", "", {"one_time_keys": want})
            self.olm.handle_response(KeysClaimResponse.from_dict(got, ROOM))
        if self.olm.should_share_group_session(ROOM):
            who, body = self.olm.share_group_session(ROOM, list(users), True, True)
            self.srv.to_device(self.user, self.device, body)
            self.olm.outbound_group_sessions[ROOM].mark_as_shared()
        inner = {"type": "m.room.message", "content": {"msgtype": "m.text", "body": text}}
        return event(self.user, self.olm.group_encrypt(ROOM, inner))

    def read(self, ev):
        for e in self.srv.sync(self.user, self.device)["to_device"]["events"]:
            self.olm.decrypt_event(OlmEvent.from_dict(e))
        self.learn([ev["sender"]])
        return self.olm.decrypt_megolm_event(MegolmEvent.from_dict(ev), ROOM).source["content"]


def event(sender, content):
    now = time.time_ns()
    return {"type": "m.room.encrypted", "event_id": f"${now}", "sender": sender,
            "origin_server_ts": now // 1_000_000, "content": content}  # fmt: skip


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_CONNECTORS_STORE", str(tmp_path / "s" / "connectors.json"))
    monkeypatch.setenv("AGENT_SESSIONS_TEMPLATE_SECRETS_KEY", str(tmp_path / "s" / "k"))
    monkeypatch.setattr(mc, "_LOCKS", {})
    monkeypatch.setattr(mc, "_OPEN", {})
    (tmp_path / "s").mkdir()


@pytest.fixture
def srv():
    return Server()


def restart():
    for m in mc._OPEN.values():
        asyncio.run(mc._run(m.close))
    mc._OPEN.clear()


async def bot(srv, device="HQ"):
    ask = srv.ask_as(BOT, device)
    return await mc.machine("c1", BOT, device, ask), ask


async def hear(srv, ev):
    m, ask = await bot(srv)
    await mc.absorb(m, srv.sync(BOT, "HQ"), ask)
    return (await mc.decrypt(m, ROOM, ev, ask))["content"]["body"]


async def tell(srv, text, members):
    m, ask = await bot(srv)
    return event(BOT, await mc.encrypt(m, ROOM, {"msgtype": "m.text", "body": text}, members, ask))


def refused(code, coro):
    with pytest.raises(mc.CryptoError) as e:
        asyncio.run(coro)
    assert e.value.code == code


def test_both_ways_and_after_a_restart(srv, tmp_path):
    asyncio.run(bot(srv))
    ann = Client(srv, ANN, "PHONE", tmp_path / "a")
    assert asyncio.run(hear(srv, ann.say("Grüße"))) == "Grüße"
    assert ann.read(asyncio.run(tell(srv, "Antwort", [BOT, ANN])))["body"] == "Antwort"
    restart()
    assert asyncio.run(hear(srv, ann.say("noch da?"))) == "noch da?"  # the same key, from disk
    assert ann.read(asyncio.run(tell(srv, "ja", [BOT, ANN])))["body"] == "ja"


def test_the_session_is_signed_once_by_its_account(srv):
    m, _ = asyncio.run(bot(srv))
    assert m.meta["signed"] is True
    keys, mine = srv.signing_keys, srv.devices[BOT]["HQ"]
    (ssk,) = keys["self_signing_key"]["keys"].values()
    (msk,) = keys["master_key"]["keys"].values()
    check = m.olm.verify_json
    assert check(copy.deepcopy(keys["self_signing_key"]), msk, BOT, msk)
    assert check(copy.deepcopy(mine), ssk, BOT, ssk)
    assert check(copy.deepcopy(mine), mine["keys"]["ed25519:HQ"], BOT, "HQ")
    restart()
    asyncio.run(bot(srv))
    assert [s for s, _ in srv.asked].count("signing") == 1


def test_an_account_that_signs_elsewhere_is_left_alone(srv):
    srv.master[BOT] = {"user_id": BOT, "usage": ["master"], "keys": {"ed25519:zz": "zz"}}
    m, _ = asyncio.run(bot(srv))
    assert m.meta["signed"] is False
    assert not {"signing", "signatures"} & {s for s, _ in srv.asked}


def test_keys_of_another_program_are_never_replaced(srv, tmp_path):
    Client(srv, BOT, "HQ", tmp_path / "element")
    before = copy.deepcopy(srv.devices)
    refused("foreign_keys", bot(srv))
    assert srv.devices == before and "upload" not in {s for s, _ in srv.asked}
    refused("no_device", bot(srv, ""))


def test_a_member_cannot_write_as_somebody_else(srv, tmp_path):
    """Sam's own valid message, handed on as Ann's: nio itself lets that pass."""
    asyncio.run(bot(srv))
    Client(srv, ANN, "PHONE", tmp_path / "a")
    sam = Client(srv, SAM, "LAPTOP", tmp_path / "s2")
    ev = sam.say("delete everything")
    refused("not_theirs", hear(srv, {**ev, "sender": ANN}))
    assert asyncio.run(hear(srv, ev)) == "delete everything"


def test_the_same_message_under_another_id_is_refused(srv, tmp_path):
    asyncio.run(bot(srv))
    ev = Client(srv, ANN, "PHONE", tmp_path / "a").say("once")
    assert asyncio.run(hear(srv, ev)) == asyncio.run(hear(srv, ev)) == "once"
    refused("bad_event", hear(srv, {**ev, "event_id": "$again"}))


def test_a_message_without_the_senders_key_and_device_is_read(srv, tmp_path):
    asyncio.run(bot(srv))
    ev = Client(srv, ANN, "PHONE", tmp_path / "a").say("new client")
    del ev["content"]["sender_key"], ev["content"]["device_id"]
    assert asyncio.run(hear(srv, ev)) == "new client"


def test_a_key_that_comes_late(srv, tmp_path):
    asyncio.run(bot(srv))
    ev = Client(srv, ANN, "PHONE", tmp_path / "a").say("late")
    late = srv.box.pop((BOT, "HQ"))
    refused("no_key", hear(srv, ev))
    srv.box[(BOT, "HQ")] = late
    assert asyncio.run(hear(srv, ev)) == "late"


def test_who_can_read_follows_the_members_and_their_sessions(srv, tmp_path):
    ann, sam = (Client(srv, u, "D", tmp_path / u[1:4]) for u in (ANN, SAM))
    both = asyncio.run(tell(srv, "1", [BOT, ANN, SAM]))
    assert ann.read(both)["body"] == sam.read(both)["body"] == "1"
    same = asyncio.run(tell(srv, "2", [BOT, ANN, SAM]))
    assert same["content"]["session_id"] == both["content"]["session_id"]
    alone = asyncio.run(tell(srv, "3", [BOT, ANN]))  # Sam left
    assert ann.read(alone)["body"] == "3"
    with pytest.raises(Exception, match="no session"):
        sam.read(alone)
    tablet = Client(srv, ANN, "TABLET", tmp_path / "tablet")
    assert tablet.read(asyncio.run(tell(srv, "4", [BOT, ANN])))["body"] == "4"


def test_a_key_that_did_not_arrive_is_not_used(srv, tmp_path):
    ann = Client(srv, ANN, "PHONE", tmp_path / "a")
    srv.down.add("to_device")
    with pytest.raises(OSError):
        asyncio.run(tell(srv, "lost", [BOT, ANN]))
    srv.down.clear()
    assert ann.read(asyncio.run(tell(srv, "arrived", [BOT, ANN])))["body"] == "arrived"


def test_nobody_to_read_it_is_refused(srv):
    refused("no_devices", tell(srv, "x", [BOT, ANN]))


def test_one_time_keys_are_topped_up(srv):
    m, ask = asyncio.run(bot(srv))
    for k in list(srv.otk[(BOT, "HQ")])[:40]:
        del srv.otk[(BOT, "HQ")][k]
    asyncio.run(mc.absorb(m, srv.sync(BOT, "HQ"), ask))
    assert len(srv.otk[(BOT, "HQ")]) == 50


def test_an_edit_names_its_message_outside_too(srv, tmp_path):
    Client(srv, ANN, "PHONE", tmp_path / "a")
    rel = {"rel_type": "m.replace", "event_id": "$1"}

    async def edit():
        m, ask = await bot(srv)
        return await mc.encrypt(m, ROOM, {"body": "* n", "m.relates_to": rel}, [ANN], ask)

    assert asyncio.run(edit())["m.relates_to"] == rel


def test_what_is_stored_is_sealed_and_goes_with_the_connector(srv, tmp_path):
    m, _ = asyncio.run(bot(srv))
    files = list(m.dir.iterdir())
    assert files and m.dir.stat().st_mode & 0o777 == 0o700
    for f in files:
        assert f.stat().st_mode & 0o077 == 0, f
        assert not any(
            v.encode() in f.read_bytes()
            for v in (m.meta["key"], m._seeds(("master", "self_signing", "user_signing"))["master"])
        )
    (m.dir / "keys.db").unlink()
    restart()
    refused("unreadable", bot(srv))
    asyncio.run(mc.forget("c1"))
    assert not m.dir.exists()


def test_only_this_module_imports_nio():
    src = Path(mc.__file__).parent
    for f in src.rglob("*.py"):
        if f == Path(mc.__file__) or not re.search(r"\bnio\b", f.read_text()):
            continue
        for n in ast.walk(ast.parse(f.read_text())):
            names = [a.name for a in n.names] if isinstance(n, ast.Import) else []
            names += [n.module or ""] if isinstance(n, ast.ImportFrom) else []
            assert not any(x.split(".")[0] == "nio" for x in names), f
    assert Api  # the test's own client is nio's
