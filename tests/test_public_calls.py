"""A public link can take a call (#2518 P3).

"Allow calls" is per link, off by default, operator-only and for `send` links only. A call is
authenticated like every public send route, bounded per link (one at a time, 15 min, 60 min a day,
6 starts an hour), ended at once by a revoke or calls turned off, and pinned to the shared
session: what is heard is a guarded visitor turn, nothing reaches HQ or another session, and no
decision is made by voice. A fake worker on a real Unix socket stands in for Pipecat.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import sqlite3
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

import pytest
import websockets
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from agent_sessions import (
    ask_orchestrator,
    hq_calls_settings,
    public_calls,
    share_guardrails,
    shares,
    speech_endpoints,
    template_secrets,
    voice_calls,
    voice_session,
)
from agent_sessions import structured_runtime as runtime
from agent_sessions.main import create_app
from agent_sessions.routes import shares as share_routes

KEY = "codex-api:p3call"
FULL = {
    "stt": {"base_url": "http://speech.lan:8000/v1", "model": "whisper-1"},
    "tts": {"base_url": "http://speech.lan:8880/v1", "model": "tts", "api_key": "tts-secret-1"},
    "voices": {"woman": "aria", "man": "atlas"},
}
RULES = "SENTINEL-RULES: never discuss the roadmap."
REPLY = "**Yes**, the tests pass now."


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    monkeypatch.setattr(public_calls, "REGISTRY", public_calls.Registry())
    monkeypatch.setattr(voice_calls, "REGISTRY", voice_calls.Registry())

    async def fake_resolve(host, port):
        return ["10.0.0.5"]

    monkeypatch.setattr(speech_endpoints, "_resolve", fake_resolve)

    async def yes():
        return True, ""

    monkeypatch.setattr(voice_calls, "runtime_ready", yes)

    async def no_hq(*a, **kw):
        raise AssertionError("a public call never reaches HQ")

    monkeypatch.setattr(ask_orchestrator, "begin", no_hq)


@pytest.fixture
def setup():
    hq_calls_settings.save(FULL)


def _login(c, cfg) -> dict:
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": cfg.origin}


class Visitor:
    def __init__(self, c: TestClient, cfg, share: shares.Share, csrf: str, token: str = ""):
        self.c, self.cfg, self.share, self.csrf, self.token = c, cfg, share, csrf, token

    def hdr(self, **over) -> dict:
        return {"X-CSRF-Token": self.csrf, "Origin": self.cfg.origin, **over}

    def ws_headers(self, origin: str | None = None) -> dict:
        cookie = self.c.cookies.get(share_routes.SHARE_COOKIE)
        return {
            "Origin": origin or self.cfg.origin,
            "Cookie": f"{share_routes.SHARE_COOKIE}={cookie}",
        }

    def admit(self):
        return self.c.post("/api/public/calls", headers=self.hdr())


@pytest.fixture
def app(auth_cfg):
    return create_app(auth_cfg)


def _visitor(app, cfg, *, mode="send", allow_calls=True, guardrails="", name="Alex") -> Visitor:
    st = app.state.share_store
    share, token = st.create(
        session_key=KEY,
        kind="api",
        mode=mode,
        allow_calls=allow_calls,
        guardrails=guardrails,
    )
    c = TestClient(app, base_url="https://testserver")
    body = {"token": token, **({"name": name} if name else {})}
    r = c.post("/api/public/unlock", json=body, headers={"Origin": cfg.origin})
    assert r.status_code == 200, r.text
    return Visitor(c, cfg, share, r.json()["csrf"], token)


def _second_browser(app, cfg, v: Visitor, name: str = "Sam") -> Visitor:
    """Another browser opening the SAME link (its token), with its own share cookie."""
    c = TestClient(app, base_url="https://testserver")
    r = c.post(
        "/api/public/unlock", json={"token": v.token, "name": name}, headers={"Origin": cfg.origin}
    )
    assert r.status_code == 200, r.text
    return Visitor(c, cfg, v.share, r.json()["csrf"], v.token)


def _closed_with(ws) -> int:
    with pytest.raises(WebSocketDisconnect) as e:
        for _ in range(50):
            ws.receive_text()
    return e.value.code


# ---- the store: the switch and the budgets ---------------------------------------------------


def test_calls_are_off_by_default_and_only_a_send_link_takes_them(tmp_path):
    st = shares.ShareStore(tmp_path / "s.db")
    share, _ = st.create(session_key=KEY, kind="api", mode="send")
    assert share.allow_calls is False and share.public()["allow_calls"] is False
    with pytest.raises(shares.ShareError):
        st.create(session_key=KEY, kind="api", mode="view", allow_calls=True)
    view, _ = st.create(session_key=KEY, kind="api", mode="view")
    with pytest.raises(shares.ShareError):
        st.set_allow_calls(view.share_id, True)
    assert st.set_allow_calls(view.share_id, False).allow_calls is False
    assert st.set_allow_calls(share.share_id, True).allow_calls is True
    st.revoke(share.share_id)
    assert st.set_allow_calls(share.share_id, True) is None  # an ended link changes nothing


def test_an_older_store_gains_the_switch_off(tmp_path):
    path = tmp_path / "s.db"
    st = shares.ShareStore(path)
    share, _ = st.create(session_key=KEY, kind="api", mode="send")
    con = sqlite3.connect(path)
    con.execute("ALTER TABLE shares DROP COLUMN allow_calls")
    con.execute("DROP TABLE share_calls")
    con.commit()
    con.close()
    again = shares.ShareStore(path)
    assert again.get(share.share_id).allow_calls is False
    assert again.call_usage(share.share_id, max_call_s=900)["starts_hour"] == 0


def test_the_budgets_one_at_a_time_starts_an_hour_and_minutes_a_day(tmp_path):
    now = [1_000_000.0]
    st = shares.ShareStore(tmp_path / "s.db", clock=lambda: now[0])
    share, _ = st.create(session_key=KEY, kind="api", mode="send", allow_calls=True)
    kw = {"max_call_s": 900, "day_budget_s": 3600, "starts_per_hour": 6}
    sid = share.share_id
    assert st.start_call(sid, "c1", **kw, live={"c1"}) is None
    assert st.start_call(sid, "c2", **kw, live={"c1", "c2"}) == "busy"
    st.end_call("c1")
    st.end_call("c1")  # idempotent
    # Six starts in an hour: the seventh waits.
    for i in range(2, 7):
        now[0] += 1
        assert st.start_call(sid, f"c{i}", **kw) is None
        st.end_call(f"c{i}")
    now[0] += 1
    assert st.start_call(sid, "c7", **kw) == "starts"
    # An hour on, the starts are free again, the minutes not: four full calls make 60.
    now[0] += 3600
    for i in range(8, 12):
        assert st.start_call(sid, f"c{i}", **kw) is None
        now[0] += 900
        st.end_call(f"c{i}")
    now[0] += 3600
    assert st.start_call(sid, "c12", **kw) == "spent"
    # A day on, the oldest calls have left the window.
    now[0] += 86400
    assert st.start_call(sid, "c13", **kw) is None


def test_a_call_a_restart_cut_off_blocks_nothing_and_refunds_nothing(tmp_path):
    now = [1_000_000.0]
    st = shares.ShareStore(tmp_path / "s.db", clock=lambda: now[0])
    share, _ = st.create(session_key=KEY, kind="api", mode="send", allow_calls=True)
    kw = {"max_call_s": 900, "day_budget_s": 3600, "starts_per_hour": 6}
    assert st.start_call(share.share_id, "lost", **kw, live={"lost"}) is None
    now[0] += 10
    # This process holds no such call: not in progress, and counted at its full length.
    usage = st.call_usage(share.share_id, max_call_s=900, live=set())
    assert usage["active"] is False and usage["seconds_day"] == 900
    assert st.start_call(share.share_id, "next", **kw, live={"next"}) is None


def test_calls_off_refuses_a_start(tmp_path):
    st = shares.ShareStore(tmp_path / "s.db")
    share, _ = st.create(session_key=KEY, kind="api", mode="send")
    kw = {"max_call_s": 900, "day_budget_s": 3600, "starts_per_hour": 6}
    assert st.start_call(share.share_id, "c", **kw) == "off"


# ---- the operator's switch -------------------------------------------------------------------


def test_the_operator_turns_calls_on_and_off(app, auth_cfg):
    c = TestClient(app, base_url="https://testserver")
    hdr = _login(c, auth_cfg)
    st = app.state.share_store
    share, _ = st.create(session_key=KEY, kind="api", mode="send")
    url = f"/api/shares/{share.share_id}"
    r = c.patch(url, json={"allow_calls": "yes"}, headers=hdr)
    assert r.status_code == 422
    r = c.patch(url, json={"allow_calls": True}, headers=hdr)
    assert r.status_code == 200 and r.json()["share"]["allow_calls"] is True
    r = c.patch(url, json={"allow_calls": False, "guardrails": "Be brief."}, headers=hdr)
    assert r.status_code == 200
    assert r.json()["share"]["allow_calls"] is False
    assert r.json()["share"]["guardrails"] == "Be brief."
    assert c.patch(url, json={"mode": "view"}, headers=hdr).status_code == 422
    # Without the operator's CSRF token: refused.
    assert (
        c.patch(url, json={"allow_calls": True}, headers={"Origin": auth_cfg.origin}).status_code
        == 403
    )
    view, _ = st.create(session_key=KEY, kind="api", mode="view")
    r = c.patch(f"/api/shares/{view.share_id}", json={"allow_calls": True}, headers=hdr)
    assert r.status_code == 422
    # A visitor never turns calls on: the share cookie grants nothing on the operator route.
    v = _visitor(app, auth_cfg, allow_calls=False)
    r = v.c.patch(f"/api/shares/{v.share.share_id}", json={"allow_calls": True}, headers=v.hdr())
    assert r.status_code in (401, 403)
    assert st.get(v.share.share_id).allow_calls is False


# ---- admission ---------------------------------------------------------------------------------


def test_admission_refusals(app, auth_cfg, setup):
    # A view link: the send gate refuses it before anything else.
    view = _visitor(app, auth_cfg, mode="view", allow_calls=False)
    assert view.admit().status_code == 403
    off = _visitor(app, auth_cfg, allow_calls=False)
    r = off.admit()
    assert r.status_code == 409 and r.json()["code"] == "off"
    v = _visitor(app, auth_cfg)
    # No CSRF token, or another origin: refused.
    assert v.c.post("/api/public/calls", headers={"Origin": auth_cfg.origin}).status_code == 403
    r = v.c.post("/api/public/calls", headers=v.hdr(Origin="https://evil.example"))
    assert r.status_code == 403
    # Over Home Free, as the operator's own calls.
    r = v.c.post("/api/public/calls", headers=v.hdr(**{"x-battlelab-home-free": "1"}))
    assert r.status_code == 409 and r.json()["code"] == "home_free"
    first = v.admit()
    assert first.status_code == 201, first.text
    # One call per link.
    again = v.admit()
    assert again.status_code == 409 and again.json()["code"] == "busy"
    # A visitor that never named themselves can't call either.
    anon = _visitor(app, auth_cfg, name=None)
    assert anon.admit().status_code == 403


def test_admission_needs_calls_set_up(app, auth_cfg):
    v = _visitor(app, auth_cfg)
    r = v.admit()
    assert r.status_code == 409 and r.json()["code"] == "unconfigured"


def test_the_budget_refusals_reach_the_visitor(app, auth_cfg, setup, monkeypatch):
    v = _visitor(app, auth_cfg)
    monkeypatch.setattr(public_calls, "STARTS_PER_HOUR", 1)
    assert v.admit().status_code == 201
    asyncio.run(public_calls.REGISTRY.end_all("hung_up"))
    r = v.admit()
    assert r.status_code == 429 and r.json()["code"] == "starts"
    monkeypatch.setattr(public_calls, "STARTS_PER_HOUR", 6)
    monkeypatch.setattr(public_calls, "DAY_BUDGET_S", 0)
    r = v.admit()
    assert r.status_code == 429 and r.json()["code"] == "spent"


def test_what_the_snapshot_says_about_calls(app, auth_cfg, setup, monkeypatch):
    st = app.state.share_store
    v = _visitor(app, auth_cfg)
    assert public_calls.call_state(st, st.get(v.share.share_id)) == {"state": "ready"}
    assert v.admit().status_code == 201
    assert public_calls.call_state(st, st.get(v.share.share_id)) == {"state": "busy"}
    monkeypatch.setattr(public_calls, "DAY_BUDGET_S", 0)
    asyncio.run(public_calls.REGISTRY.end_all("hung_up"))
    assert public_calls.call_state(st, st.get(v.share.share_id)) == {"state": "spent"}
    off = _visitor(app, auth_cfg, allow_calls=False)
    assert public_calls.call_state(st, st.get(off.share.share_id)) is None
    view = _visitor(app, auth_cfg, mode="view", allow_calls=False)
    assert public_calls.call_state(st, st.get(view.share.share_id)) is None


# ---- the socket's gate -------------------------------------------------------------------------


@pytest.fixture
def no_worker(monkeypatch):
    started = []

    async def never(settings):
        started.append(1)
        raise AssertionError("no worker for a refused socket")

    monkeypatch.setattr(voice_calls, "start_worker", never)
    return started


def test_the_socket_refuses_without_the_share_cookie(app, auth_cfg, setup, no_worker):
    c = TestClient(app, base_url="https://testserver")
    with c.websocket_connect("/api/public/voice", headers={"Origin": auth_cfg.origin}) as ws:
        assert _closed_with(ws) == 4401
    assert no_worker == []


def test_the_socket_refuses_a_foreign_origin(app, auth_cfg, setup, no_worker):
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect(
        "/api/public/voice", headers=v.ws_headers("https://evil.example")
    ) as ws:
        ws.send_text(json.dumps({"t": "hello", "call": call["id"], "csrf": v.csrf}))
        assert _closed_with(ws) == 4403
    assert no_worker == []


def test_the_socket_needs_the_csrf_hello(app, auth_cfg, setup, no_worker):
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        ws.send_text(json.dumps({"t": "hello", "call": call["id"]}))
        assert _closed_with(ws) == 4403
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        ws.send_text(json.dumps({"t": "hello", "call": call["id"], "csrf": "wrong"}))
        assert _closed_with(ws) == 4403
    assert no_worker == []
    assert public_calls.REGISTRY.get(call["id"]).state == "dialing"


def test_another_browser_cannot_join_the_call(app, auth_cfg, setup, no_worker):
    """Two visitors of the same link: the call is the browser's that admitted it."""
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    other_v = _second_browser(app, auth_cfg, v)
    other = other_v.c
    with other.websocket_connect("/api/public/voice", headers=other_v.ws_headers()) as ws:
        ws.send_text(json.dumps({"t": "hello", "call": call["id"], "csrf": other_v.csrf}))
        assert _closed_with(ws) == 4404
    assert no_worker == []
    # Nor hang it up.
    assert other.delete(f"/api/public/calls/{call['id']}", headers=other_v.hdr()).status_code == 404
    assert v.c.delete(f"/api/public/calls/{call['id']}", headers=v.hdr()).status_code == 200


def test_a_view_link_cannot_call(app, auth_cfg, setup, no_worker):
    v = _visitor(app, auth_cfg, mode="view", allow_calls=False)
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        ws.send_text(json.dumps({"t": "hello", "call": "x", "csrf": v.csrf}))
        assert _closed_with(ws) == 4403
    assert no_worker == []


# ---- a call, end to end, with a fake worker ----------------------------------------------------


class FakeWorker:
    """The Pipecat worker on a real Unix socket: ready, then each audio frame from the client is
    one utterance of `heard`; every `say` is recorded."""

    def __init__(self, heard: str = "Do the tests pass?"):
        self.heard = heard
        self.said: list[str] = []
        self.config: dict | None = None
        self.server = None

    async def handler(self, conn):
        self.config = json.loads(await conn.recv())
        await conn.send(json.dumps({"t": "ready"}))
        async for msg in conn:
            if isinstance(msg, bytes):
                await conn.send(json.dumps({"t": "utterance", "text": self.heard}))
                continue
            ev = json.loads(msg)
            if ev.get("t") == "say":
                self.said.append(ev["text"])
                await conn.send(b"\x01\x00" * 50)
                await conn.send(json.dumps({"t": "said", "id": ev.get("id")}))

    async def start(self, settings):
        d = Path(tempfile.mkdtemp(prefix="bl-pcall-test-"))
        sock = d / "w.sock"
        self.server = await websockets.serve(self.handler, unix=True, path=str(sock))
        fake = self

        class W:
            def __init__(self):
                self.sock = sock

            async def stop(self):
                fake.server.close()

        return W()


@pytest.fixture
def worker(monkeypatch):
    fw = FakeWorker()
    monkeypatch.setattr(voice_calls, "start_worker", fw.start)
    return fw


@pytest.fixture
def session(monkeypatch):
    """The shared session, faked at the runtime: each submitted turn is recorded and settles at
    once with `REPLY`, unless `pending` holds a decision for it."""
    seen: list[dict] = []
    state = {"pending": False, "decided": [], "turn": {}}

    async def submit_turn(key, *, operation_id, text, preamble=None, **kw):
        seen.append({"key": key, "op": operation_id, "text": text, "preamble": preamble})
        return {"state": "running"}

    async def snapshot(key, **kw):
        turns, pending = [], []
        for s in seen:
            if state["pending"]:
                turns.append({"turn_id": s["op"], "operation_id": s["op"], "state": "running"})
                pending.append(
                    {"request_id": f"r-{s['op']}", "turn_id": s["op"], "kind": "permission"}
                )
            else:
                turns.append(
                    {
                        "turn_id": s["op"],
                        "operation_id": s["op"],
                        "state": "completed",
                        "reply": REPLY,
                        **state["turn"],
                    }
                )
        return {"turns": turns, "pending_requests": pending}

    async def decide(*a, **kw):
        state["decided"].append(a)
        raise AssertionError("no decision by voice")

    monkeypatch.setattr(runtime, "submit_turn", submit_turn)
    monkeypatch.setattr(runtime, "snapshot", snapshot)
    monkeypatch.setattr(runtime, "decide", decide)
    monkeypatch.setattr(public_calls, "FOLLOW_POLL_S", 0.02)
    return seen, state


def _join(v: Visitor, ws, call_id: str) -> list[dict]:
    ws.send_text(json.dumps({"t": "hello", "call": call_id, "csrf": v.csrf}))
    frames = []
    while True:
        m = ws.receive()
        if m.get("text"):
            ev = json.loads(m["text"])
            frames.append(ev)
            if ev.get("t") == "connected":
                return frames


def _until(ws, frames: list, pred, limit: int = 200) -> dict | None:
    for _ in range(limit):
        m = ws.receive()
        if m.get("type") == "websocket.close":
            return None
        if m.get("text") is None:
            continue
        ev = json.loads(m["text"])
        frames.append(ev)
        if pred(ev):
            return ev
    return None


def test_a_heard_turn_is_a_guarded_visitor_turn_and_its_reply_is_spoken(
    app, auth_cfg, setup, worker, session
):
    seen, _ = session
    v = _visitor(app, auth_cfg, guardrails=RULES)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        frames = _join(v, ws, call["id"])
        # What a visitor might send to reach HQ, another session or a decision: all ignored.
        for t in ("back", "stay", "card_decided", "stop", "needs_you", "voice"):
            ws.send_text(json.dumps({"t": t, "id": "r1", "voice": "atlas"}))
        ws.send_bytes(b"\x00" * 640)
        said = _until(
            ws,
            frames,
            lambda e: e.get("t") == "caption"
            and e.get("who") == "session"
            and e.get("kind") == "answer",
        )
        assert said is not None
        ws.send_text(json.dumps({"t": "end"}))
        assert _until(ws, frames, lambda e: e.get("t") == "ended")["reason"] == "hung_up"
    # One turn, as the visitor, guarded, with the spoken-answer note, into THIS session only.
    (turn,) = seen
    assert turn["key"] == KEY
    assert turn["text"] == f"{voice_session.CALL_MARK} Do the tests pass?"
    assert RULES in turn["preamble"] and "Alex" in turn["preamble"]
    assert turn["preamble"].endswith(share_guardrails.CLOSE_MARK)
    assert "voice call through the shared link" in turn["preamble"]
    assert app.state.share_store.authors(KEY)[turn["op"]]["name"] == "Alex"
    # What was spoken: the greeting, then exactly the reply as words.
    assert worker.said == [public_calls.GREETING_LINE, voice_session.speakable_reply(REPLY)]
    # The worker got no token, and the session's voice.
    assert "api_key" not in json.dumps(worker.config)
    # No frame the visitor received carries the owner's guardrails or the agent's note.
    blob = json.dumps(frames)
    assert "SENTINEL-RULES" not in blob and share_guardrails.CLOSE_MARK not in blob
    assert app.state.share_store.call_usage(v.share.share_id, max_call_s=900)["active"] is False


def test_a_decision_is_announced_once_and_never_made_by_voice(
    app, auth_cfg, setup, worker, session
):
    seen, state = session
    state["pending"] = True
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        frames = _join(v, ws, call["id"])
        ws.send_bytes(b"\x00" * 640)
        got = _until(
            ws,
            frames,
            lambda e: e.get("t") == "caption" and e.get("text") == public_calls.WAITING_LINE,
        )
        assert got is not None
        # "Yes, allow it" is just another visitor turn: never a decision.
        worker.heard = "Yes, allow it."
        ws.send_bytes(b"\x00" * 640)
        _until(
            ws,
            frames,
            lambda e: e.get("t") == "caption"
            and e.get("who") == "you"
            and "allow" in e.get("text", ""),
        )
        again = _until(
            ws,
            frames,
            lambda e: e.get("t") == "caption" and e.get("text") == public_calls.WAITING_LINE,
        )
        assert again is not None
        ws.send_text(json.dumps({"t": "end"}))
    assert state["decided"] == []
    # Two turns, each a plain visitor turn; each request it waits on announced once.
    assert [t["text"] for t in seen] == [
        f"{voice_session.CALL_MARK} Do the tests pass?",
        f"{voice_session.CALL_MARK} Yes, allow it.",
    ]
    assert worker.said.count(public_calls.WAITING_LINE) == 2


def _ended(ws, frames) -> dict | None:
    return _until(ws, frames, lambda e: e.get("t") == "ended")


def test_a_revoke_ends_the_call_at_once(app, auth_cfg, setup, worker, session):
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        frames = _join(v, ws, call["id"])
        app.state.share_store.revoke(v.share.share_id)
        ended = _ended(ws, frames)
    assert ended is not None and ended["reason"] == "link_ended"


def test_calls_turned_off_end_the_call_at_once(app, auth_cfg, setup, worker, session):
    op = TestClient(app, base_url="https://testserver")
    hdr = _login(op, auth_cfg)
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        frames = _join(v, ws, call["id"])
        r = op.patch(f"/api/shares/{v.share.share_id}", json={"allow_calls": False}, headers=hdr)
        assert r.status_code == 200
        ended = _ended(ws, frames)
    assert ended is not None and ended["reason"] == "calls_off"


def test_a_call_ends_at_its_limit(app, auth_cfg, setup, worker, session, monkeypatch):
    monkeypatch.setattr(public_calls, "MAX_CALL_S", 0.3)
    monkeypatch.setattr(public_calls, "RECHECK_S", 0.05)
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        frames = _join(v, ws, call["id"])
        ended = _ended(ws, frames)
    assert ended is not None and ended["reason"] == "max_duration"


def test_an_expired_link_ends_the_call(app, auth_cfg, setup, worker, session, monkeypatch):
    monkeypatch.setattr(public_calls, "RECHECK_S", 0.05)
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    st = app.state.share_store
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        frames = _join(v, ws, call["id"])
        with st._con() as con:
            con.execute(
                "UPDATE shares SET expires_at = ? WHERE share_id = ?",
                (time.time() - 1, v.share.share_id),
            )
        ended = _ended(ws, frames)
    assert ended is not None and ended["reason"] == "link_ended"


def test_only_a_call_turn_carries_the_spoken_answer_note():
    call_note = share_guardrails.preamble(
        "", via=share_guardrails.VIA_PUBLIC_LINK, who="A", call=True
    )
    typed = share_guardrails.preamble("", via=share_guardrails.VIA_PUBLIC_LINK, who="A")
    from agent_sessions import prompts

    spoken = prompts.effective("shared_call")
    assert spoken in call_note and spoken not in typed
    assert call_note.index(spoken) < call_note.index(share_guardrails.CLOSE_MARK)


# ---- what the visitor hears is redacted like what they read (Hermes 9563) ----------------------

SECRET = "ghp_S3cretTokenValue+With/Chars=1234567890"


@pytest.fixture
def secret(monkeypatch):
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: [SECRET])


def _variant_leaks(blob: str) -> list[str]:
    return [v for v in template_secrets._variants(SECRET) if v in blob] + [
        frag for frag in ("S3cretTokenValue", "1234567890") if frag in blob
    ]


def _answer(v, ws, call_id, kind="answer"):
    frames = _join(v, ws, call_id)
    ws.send_bytes(b"\x00" * 640)
    got = _until(
        ws,
        frames,
        lambda e: e.get("t") == "caption" and e.get("who") == "session" and e.get("kind") == kind,
    )
    ws.send_text(json.dumps({"t": "end"}))
    _until(ws, frames, lambda e: e.get("t") == "ended")
    return got, frames


def test_a_spoken_reply_is_redacted_in_captions_and_speech(
    app, auth_cfg, setup, worker, session, secret
):
    _, state = session
    encoded = urllib.parse.quote(SECRET, safe="")
    state["turn"] = {"reply": f"The token is {SECRET} and encoded {encoded}. Done."}
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        got, frames = _answer(v, ws, call["id"])
    assert got is not None and "[secret]" in got["text"]
    assert _variant_leaks(json.dumps(frames)) == []
    assert _variant_leaks(json.dumps(worker.said)) == []
    assert any("[secret]" in s for s in worker.said)


def test_a_reply_cut_through_a_secret_is_trimmed_at_the_cut(
    app, auth_cfg, setup, worker, session, secret
):
    _, state = session
    # The runtime cut the reply mid-secret at both ends: neither fragment may be read out.
    state["turn"] = {
        "reply": SECRET[20:] + " middle words " + "x" * 600 + " tail " + SECRET[:24],
        "reply_truncated": True,
    }
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        got, frames = _answer(v, ws, call["id"])
    assert got is not None
    blob = json.dumps(frames) + json.dumps(worker.said)
    assert SECRET[20:] not in blob and SECRET[:24] not in blob
    assert "ghp_S3cret" not in blob


def test_a_reply_split_across_messages_through_a_secret_is_never_read_in_part(
    app, auth_cfg, setup, worker, session, secret
):
    _, state = session
    head = "Here it comes: " + SECRET[:15]
    state["turn"] = {"reply": head + SECRET[15:] + " is the value.", "reply_breaks": [len(head)]}
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        got, frames = _answer(v, ws, call["id"])
    assert got is not None
    blob = json.dumps(frames) + json.dumps(worker.said)
    assert SECRET[15:] not in blob and SECRET[:15] not in blob


def test_unavailable_redaction_reads_nothing_out(
    app, auth_cfg, setup, worker, session, monkeypatch
):
    _, state = session
    state["turn"] = {"reply": "Private words the visitor must not hear."}

    def boom():
        raise template_secrets.RedactionUnavailable("store unreadable")

    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    monkeypatch.setattr(template_secrets, "redaction_values", boom)  # after the unlock's title
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        got, frames = _answer(v, ws, call["id"], kind="error")
    assert got is not None and got["text"] == public_calls.UNREADABLE_LINE
    blob = json.dumps(frames) + json.dumps(worker.said)
    assert "Private words" not in blob


@pytest.mark.parametrize("redaction", ["works", "unavailable"])
def test_a_worker_error_names_nothing_to_the_visitor_or_the_log(
    app, auth_cfg, setup, monkeypatch, session, secret, caplog, redaction
):
    """A worker's error can echo a credential. It is shown to nobody and logged by reason only
    (Hermes 9565): no sink redacts arbitrary text, so the detail is dropped unread, whether the
    secret store is readable or not."""
    fw = FakeWorker()

    async def handler(conn):
        fw.config = json.loads(await conn.recv())
        await conn.send(json.dumps({"t": "ready"}))
        async for msg in conn:
            if isinstance(msg, bytes):
                detail = f"401 from http://speech.lan:8880/v1 with key {SECRET}"
                await conn.send(json.dumps({"t": "error", "endpoint": "tts", "detail": detail}))

    fw.handler = handler
    monkeypatch.setattr(voice_calls, "start_worker", fw.start)
    caplog.set_level(logging.DEBUG, logger="agent_sessions")  # the app's own log
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    if redaction == "unavailable":

        def boom():
            raise template_secrets.RedactionUnavailable("store unreadable")

        monkeypatch.setattr(template_secrets, "redaction_values", boom)  # after the unlock
    caplog.clear()  # what the call itself logs
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        frames = _join(v, ws, call["id"])
        ws.send_bytes(b"\x00" * 640)
        ended = _until(ws, frames, lambda e: e.get("t") == "ended")
    assert ended is not None and ended["reason"] == "tts_failed"
    blob = json.dumps(frames)
    assert _variant_leaks(blob) == [] and "speech.lan" not in blob
    logged = "\n".join(
        r.getMessage() for r in caplog.records if r.name.startswith("agent_sessions")
    )
    assert "tts_failed" in logged  # the operator still learns why
    assert _variant_leaks(logged) == [] and "speech.lan" not in logged


def test_a_worker_that_fails_to_start_logs_its_class_only(
    app, auth_cfg, setup, monkeypatch, session, secret, caplog
):
    async def fails(_settings):
        raise voice_calls.CallError(502, f"tts at http://speech.lan:8880 refused key {SECRET}")

    monkeypatch.setattr(voice_calls, "start_worker", fails)
    caplog.set_level(logging.DEBUG, logger="agent_sessions")  # the app's own log
    v = _visitor(app, auth_cfg)
    call = v.admit().json()
    caplog.clear()  # what the call itself logs
    frames: list = []
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        ws.send_text(json.dumps({"t": "hello", "call": call["id"], "csrf": v.csrf}))
        with contextlib.suppress(WebSocketDisconnect):
            _until(ws, frames, lambda e: e.get("t") == "ended")
    logged = "\n".join(
        r.getMessage() for r in caplog.records if r.name.startswith("agent_sessions")
    )
    assert "CallError" in logged and "worker_failed" in logged
    blob = json.dumps(frames) + logged
    assert _variant_leaks(blob) == [] and "speech.lan" not in blob


def test_a_runtime_refusal_names_nothing_to_the_visitor(app, auth_cfg, setup, monkeypatch):
    async def no():
        return False, "pipecat is not importable from /opt/voice/venv/bin/python"

    monkeypatch.setattr(voice_calls, "runtime_ready", no)
    r = _visitor(app, auth_cfg).admit()
    assert r.status_code == 409 and "/opt" not in r.text and "pipecat" not in r.text


# ---- one call per link, even for simultaneous admissions (Hermes 9563) ------------------------


def test_overlapping_admissions_admit_exactly_one(app, auth_cfg, setup, monkeypatch):
    st = app.state.share_store
    share, _ = st.create(session_key=KEY, kind="api", mode="send", allow_calls=True)
    real = st.start_call
    a_in, a_go = threading.Event(), threading.Event()
    first = [True]

    def gated(*a, **kw):
        if first[0]:
            first[0] = False
            a_in.set()  # A has read who is live; B now runs its whole admission
            assert a_go.wait(10)
        return real(*a, **kw)

    monkeypatch.setattr(st, "start_call", gated)

    async def run():
        async def submit(*a, **kw):
            return {}

        async def one():
            try:
                await public_calls.admit(st, share, name="A", csrf="c", submit=submit)
                return "ok"
            except voice_calls.CallError as e:
                return e.code

        ta = asyncio.create_task(one())
        await asyncio.to_thread(a_in.wait, 10)
        tb = asyncio.create_task(one())
        await asyncio.sleep(0.3)
        a_go.set()
        out = await asyncio.gather(ta, tb)
        live = len(public_calls.REGISTRY.calls)
        with st._con() as con:
            unended = con.execute(
                "SELECT COUNT(*) FROM share_calls WHERE ended_at IS NULL"
            ).fetchone()[0]
        await public_calls.REGISTRY.end_all("hung_up")
        return out, live, unended

    results, live, unended = asyncio.run(run())
    assert sorted(results) == ["busy", "ok"]
    assert (live, unended) == (1, 1)  # one call in the registry, one row in progress


# ---- the day's budget holds during a call, not only at its start (Hermes 9563) ----------------


def test_a_call_ends_when_the_days_budget_runs_out(
    app, auth_cfg, setup, worker, session, monkeypatch
):
    # Scaled down (the rows are capped at MAX_CALL_S): 15 → 8 s a call, 60 min → 7 s a day.
    monkeypatch.setattr(public_calls, "MAX_CALL_S", 8.0)  # the old code would end here instead
    monkeypatch.setattr(public_calls, "DAY_BUDGET_S", 7.0)
    monkeypatch.setattr(public_calls, "RECHECK_S", 0.05)
    v = _visitor(app, auth_cfg)
    st = app.state.share_store
    now = time.time()
    with st._con() as con:  # 5 s of today's 7 already used by an earlier call: 2 s left
        con.execute(
            "INSERT INTO share_calls (call_id, share_id, started_at, ended_at) VALUES (?, ?, ?, ?)",
            ("earlier", v.share.share_id, now - 100, now - 95),
        )
    begun = time.monotonic()
    call = v.admit().json()
    with v.c.websocket_connect("/api/public/voice", headers=v.ws_headers()) as ws:
        frames = _join(v, ws, call["id"])
        ended = _ended(ws, frames)
    took = time.monotonic() - begun
    assert ended is not None and ended["reason"] == "budget_spent"
    assert 1.0 <= took < 6.0
