"""Signing a Matrix bot in (#3016): the password goes to the homeserver and stays nowhere, the
session is the bot's own, and only the Commander can do it."""

from __future__ import annotations

import asyncio
import json
import logging

import httpx
import pytest

from agent_sessions import asgi_call, connector_http, hq_identity
from agent_sessions import matrix_crypto as mc
from agent_sessions.connectors import service, store
from agent_sessions.connectors.adapters import matrix
from test_ask_orchestrator import App
from test_matrix_crypto import ANN, BOT, ROOM, Client, home  # noqa: F401
from test_matrix_encrypted_room import Homeserver

PASSWORD, ORIGIN = "correct-horse-sentinel-9", "https://x.org"


class SignIn(Homeserver):
    """Tokens are ``tok_<device>``; its signing keys need the password, as an old Synapse's do."""

    def __init__(self):
        super().__init__()
        self.device = ""
        self.logins: list = []
        self.status = 200
        self.reply: dict | None = None
        self.unauthorised: list = []

    def handler(self, r: httpx.Request) -> httpx.Response:
        if r.url.path == "/_matrix/client/v3/login":
            body = json.loads(r.content)
            self.logins.append((dict(r.headers), body))
            if self.status != 200:
                return httpx.Response(self.status, json={"errcode": "M_FORBIDDEN"})
            self.device = f"HQ{len(self.logins)}"
            token = f"tok_{self.device}_0123456789"
            got = {"user_id": BOT, "device_id": self.device, "access_token": token}
            return httpx.Response(200, json=self.reply or got)
        if r.headers.get("authorization") != f"Bearer tok_{self.device}_0123456789":
            self.unauthorised.append(r.url.path)
            return httpx.Response(401, json={"errcode": "M_UNKNOWN_TOKEN"})
        if r.url.path.endswith("/keys/device_signing/upload"):
            auth = json.loads(r.content).get("auth") or {}
            if auth.get("password") != PASSWORD:
                return httpx.Response(401, json={"session": "s", "flows": []})
        return super().handler(r)


@pytest.fixture
def hs(monkeypatch):
    got = SignIn()

    async def resolve(host, port):
        return ["93.184.216.34"]

    monkeypatch.setattr(connector_http, "_resolve", resolve)
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(got.handler))
    monkeypatch.setattr(matrix, "_SESSION", {})
    return got


def sign_in(iid, **kw):
    want = {"origin": ORIGIN, "user": "hq", "password": PASSWORD, **kw}
    return asyncio.run(service.sign_in(iid, *want.values()))


def one(iid):
    return next(i for i in service.catalog()["instances"] if i["id"] == iid)


def test_the_bot_gets_a_signed_session_and_the_password_stays_nowhere(hs, tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    iid = store.add("matrix")["id"]
    out = sign_in(iid)
    assert (out["status"], out["login"], out["encryption"]) == ("ok", BOT, "ready")
    headers, body = hs.logins[0]
    assert "authorization" not in headers and body["identifier"]["user"] == "hq"
    assert one(iid)["encryption"] == "ready" and one(iid)["token_set"]
    signatures = hs.devices[BOT]["HQ1"]["signatures"][BOT]
    assert any(k != "ed25519:HQ1" for k in signatures)  # by the account, not only by itself
    assert not hs.unauthorised
    asked = [b for s, b in hs.asked if s != "signing"]
    assert PASSWORD not in json.dumps([out, one(iid), asked]) + caplog.text
    for f in tmp_path.rglob("*"):
        if f.is_file():
            raw = f.read_bytes()
            assert PASSWORD.encode() not in raw and b"tok_HQ1_" not in raw, f


def test_signing_in_again_is_a_new_session_that_reads_new_messages(hs, tmp_path):
    iid = store.add("matrix")["id"]
    sign_in(iid)
    assert sign_in(iid)["encryption"] == "ready"
    assert set(hs.devices[BOT]) == {"HQ1", "HQ2"}
    ann = Client(hs, ANN, "PHONE", tmp_path / "a")
    inst = store.read()["instances"][0]
    b = service._bound(inst)

    async def read():
        async with mc.lock(iid):
            m, ask = await matrix.crypto(b)
            ev = ann.say("hello")
            await mc.absorb(m, hs.sync(BOT, "HQ2"), ask)
            return await mc.decrypt(m, ROOM, ev, ask)

    assert asyncio.run(read())["content"]["body"] == "hello"


def test_a_pasted_token_of_another_program_says_what_to_do(hs):
    iid = store.add("matrix")["id"]
    hs.device = "ELEMENT"
    hs.devices[BOT] = {"ELEMENT": {"keys": {"ed25519:ELEMENT": "x"}, "signatures": {}}}
    store.patch(iid, {"origin": ORIGIN, "token": "tok_ELEMENT_0123456789"})
    out = asyncio.run(service.run_test(iid))
    assert (out["status"], out["encryption"]) == ("ok", "foreign_keys")
    assert one(iid)["encryption"] == "foreign_keys"
    assert sign_in(iid)["encryption"] == "ready" == one(iid)["encryption"]


@pytest.mark.parametrize(
    ("status", "code"),
    [(403, "rejected"), (400, "no_password_login"), (429, "rate_limited"), (500, None)],
)
def test_a_refused_sign_in_changes_nothing(hs, status, code):
    iid = store.add("matrix")["id"]
    sign_in(iid)
    before, hs.status = store.read()["instances"], status
    with pytest.raises(connector_http.ConnectorError) as e:
        sign_in(iid)
    assert code is None or e.value.code == code
    assert PASSWORD not in e.value.detail and store.read()["instances"] == before


def test_a_reply_without_a_session_is_not_taken(hs):
    iid = store.add("matrix")["id"]
    hs.reply = {"user_id": BOT, "access_token": "tok_x"}
    with pytest.raises(connector_http.ConnectorError) as e:
        sign_in(iid)
    assert e.value.code == "bad_reply" and not one(iid)["token_set"]


@pytest.mark.parametrize("kw", [{"user": " "}, {"password": ""}, {"password": 5}, {"origin": "x"},
                                {"origin": "http://x.org"}])  # fmt: skip
def test_nothing_is_sent_for_an_incomplete_or_unsafe_sign_in(hs, kw):
    iid = store.add("matrix")["id"]
    with pytest.raises(store.Refused):
        sign_in(iid, **kw)
    assert hs.logins == []


def test_only_a_matrix_connector_signs_in(hs):
    with pytest.raises(store.Refused):
        sign_in(store.add("telegram")["id"])
    assert hs.logins == []


def test_hq_cannot_sign_the_bot_in_and_removing_it_removes_its_keys(hs, auth_cfg):
    page = App(auth_cfg)
    post = lambda b: page.c.post(url, json=b, headers=page.hdr)  # noqa: E731
    iid = store.add("matrix")["id"]
    url = f"/api/connectors/instances/{iid}/sign-in"
    body = {"origin": ORIGIN, "user": "hq", "password": PASSWORD}
    refused = asyncio.run(asgi_call.call(page.app, hq_identity.mint(), "POST", url, body))
    assert refused.status == 403 and hs.logins == []
    assert post({**body, "more": 1}).status_code == 422
    got = post(body)
    assert got.status_code == 200 and got.json()["encryption"] == "ready"
    assert PASSWORD not in got.text and "tok_" not in got.text
    assert (mc.root() / iid / "keys.db").exists()
    gone = page.c.delete(f"/api/connectors/instances/{iid}", headers=page.hdr)
    assert gone.status_code == 200
    assert not (mc.root() / iid).exists() and iid not in mc._OPEN
