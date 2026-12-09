# ruff: noqa: F811 — fixtures imported from the other federation / voice test modules
"""#2518 P4 — calling a session a peer shares: the remote party leg, and the owner's ``call``.

Pinned here:

* **the owner** — ``input.send``'s ``call`` is only ever ``true``; a call send binds the
  spoken-answer note (`shared_call`) into the turn's agent-only note at its first admission and
  answers the turn's id; a plain send's answer is unchanged; a view or suggest grant sends nothing
  by call either; the snapshot offers ``call``;
* **the guest's route** — ``call`` passes through, and the answer must name exactly one turn when
  (and only when) it was asked for;
* **admission** — only a listed API grant at ``send`` whose owner offers ``call``; never a
  put-through from HQ; no voice pick is written for a remote key;
* **the leg** — ONE send per utterance with ONE client key and ``call: true``; the reply of THAT
  turn is spoken and no other; an unknown outcome says "isn't confirmed" and is never resent; a
  refusal says so; a prompt is announced once and never answered by voice; no Stop, no
  call-back, no Back to HQ;
* **the share decides** — revoked or downgraded, the call says so and ends; an unreadable
  listing ends nothing;
* **two real instances** — beta's call send reaches alpha's agent with the spoken note and comes
  back with the turn's id, which beta's snapshot shows.
"""

from __future__ import annotations

import asyncio
import uuid

import pytest

from agent_sessions import asgi_call, hq_calls_settings, prompts, shares, voice_calls, voice_peer
from agent_sessions import structured_runtime as runtime
from agent_sessions import voice_session as vs
from agent_sessions.federation import channel as ch
from agent_sessions.federation import remote, uploads, verbs
from test_federation_grants import api_key, live  # noqa: F401 — `live` is a fixture
from test_federation_inputs import Owner, held, msg, owner, ref, submits  # noqa: F401
from test_federation_routes import two_instances  # noqa: F401 — a fixture
from test_federation_sharing import FakeRuntime
from test_native_runtime import host, project  # noqa: F401 — fixtures
from test_voice_session_call import _call, _heard, _settle, _until

PEER = "p" * 32
GRANT = "g" * 26


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(voice_calls, "REGISTRY", voice_calls.Registry())
    monkeypatch.setattr(vs, "FOLLOW_POLL_S", 0.01)
    monkeypatch.setattr(vs, "EVENTS_WAIT_S", 0.0)
    monkeypatch.setattr(vs, "SESSION_FIRST_PROGRESS_S", 0.0)
    monkeypatch.setattr(vs, "SESSION_PROGRESS_GAP_S", 0.0)
    monkeypatch.setattr(voice_peer, "RECHECK_S", 0.01)


def _key() -> str:
    return remote.key(PEER, "claude-api", "11111111-2222-4333-8444-555555555555")


# ── the owner ─────────────────────────────────────────────────────────
@pytest.fixture
def notes(monkeypatch, submits):
    """The agent-only note each submit was handed."""
    seen: list = []
    plain = submits.submit_turn

    async def spy(key, **kw):
        seen.append(kw.get("preamble"))
        return await plain(key, **kw)

    monkeypatch.setattr(runtime, "submit_turn", spy)
    return seen


@pytest.fixture
def fake(monkeypatch):
    return FakeRuntime().install(monkeypatch)


SPOKEN = prompts.effective("shared_call")


@pytest.mark.anyio
async def test_a_call_send_binds_the_spoken_note_and_names_its_turn(owner, fake, submits, notes):
    made = owner.grant("send")
    answer = await owner.call("input.send", msg(made, call=True))
    ((_key_, op, _text),) = submits.delivered
    assert answer == {"operation_id_known": True, "handoff": "sent", "turn_id": op}
    assert SPOKEN in notes[0]
    plain = await owner.call("input.send", msg(made))
    assert set(plain) == {"operation_id_known", "handoff"}  # what an older guest expects
    assert SPOKEN not in notes[1]


@pytest.mark.anyio
async def test_a_retried_call_send_is_the_same_turn_with_its_first_note(
    owner, fake, submits, notes
):
    made = owner.grant("send")
    first = msg(made, call=True)
    a = await owner.call("input.send", first)
    b = await owner.call("input.send", first)  # a lost answer, retried with the same key
    assert a["turn_id"] == b["turn_id"] and len(submits.delivered) == 1
    assert notes[0] == notes[1] and SPOKEN in notes[1]


def test_call_is_only_ever_true():
    validator = verbs.PEER["input.send"].validate
    base = {"grant_id": GRANT, "revision": 1, "client_key": str(uuid.uuid4()), "text": "hi"}
    assert validator(base)["call"] is False
    assert validator({**base, "call": True})["call"] is True
    assert validator({**base, "call": False})["call"] is False
    for bad in (1, "true", None, {}):
        with pytest.raises(ch.BadArgs):
            validator({**base, "call": bad})


@pytest.mark.anyio
async def test_a_view_or_suggest_grant_sends_nothing_by_call(owner, fake, submits):
    for level in ("view", "suggest"):
        made = owner.grant(level)
        assert await owner.refused("input.send", msg(made, call=True)) == "no_grant"
    assert submits.delivered == []


def test_the_owner_offers_call():
    assert "call" in uploads.TOOLS


def test_the_call_path_addresses_a_peers_share_as_the_mirror_does():
    key = _key()
    assert voice_peer.PREFIX == remote.PREFIX and voice_peer.is_remote(key)
    assert not voice_peer.is_remote("claude-api:11111111-2222-4333-8444-555555555555")


# ── the guest's answer check ──────────────────────────────────────────
def test_the_guest_takes_a_turn_id_only_when_it_asked_for_one():
    plain = {"operation_id_known": True, "handoff": "sent"}
    named = {**plain, "turn_id": str(uuid.uuid4())}
    assert remote.check_sent(plain) == plain
    assert remote.check_sent(named, call=True) == named
    with pytest.raises(remote.Invalid):
        remote.check_sent(named)  # more than it asked for
    with pytest.raises(remote.Invalid):
        remote.check_sent(plain, call=True)  # an owner that names no turn
    with pytest.raises(remote.Invalid):
        remote.check_sent({**plain, "turn_id": "../x"}, call=True)


# ── the guest: the remote leg, against this instance's own routes ─────
class RemoteRoutes:
    """This instance's federation routes, as `asgi_call.call` reaches them in process: one peer
    sharing one API session at ``send``."""

    def __init__(self) -> None:
        self.level = "send"
        self.kind = "api"
        self.listed = True
        self.listing_ok = True
        self.tools = ["send_now", "upload", "call"]
        self.turns: list[dict] = []
        self.pending: list[dict] = []
        self.posted: list[dict] = []
        self.other: list[tuple[str, str]] = []
        #: What the next send answers: (status, body) or an exception to raise.
        self.answer: object = None

    @property
    def base(self) -> str:
        return f"/api/federation/remote/{PEER}/{GRANT}"

    def row(self) -> dict:
        return {
            "key": _key(),
            "peer_id": PEER,
            "peer_name": "GPU box",
            "grant_id": GRANT,
            "engine": "claude-api",
            "title": "docs-refresh",
            "kind": self.kind,
            "level": self.level,
        }

    async def call(self, app, operator, method, path, body, *, query="", **kw):
        R = asgi_call.Response
        if method == "GET" and path == "/api/federation/remote":
            if not self.listing_ok:
                return R(503, {"detail": "store"})
            return R(200, {"remote": [self.row()] if self.listed else []})
        if method == "GET" and path == f"{self.base}/snapshot":
            return R(
                200,
                {
                    "turns": [dict(t) for t in self.turns],
                    "event_cursor": len(self.posted),
                    "pending_requests": list(self.pending),
                    "tools": list(self.tools),
                    "can_send": False,
                },
            )
        if method == "GET" and path == f"{self.base}/events":
            await asyncio.sleep(0)
            return R(200, {"events": [], "next_cursor": 0})
        if method == "POST" and path == f"{self.base}/turns":
            self.posted.append(body)
            answer, self.answer = self.answer, None
            if isinstance(answer, BaseException):
                raise answer
            if answer is not None:
                return R(*answer)
            turn_id = str(uuid.uuid4())
            self.turns.append({"turn_id": turn_id, "state": "running", "reply": None})
            return R(202, {"operation_id_known": True, "handoff": "sent", "turn_id": turn_id})
        self.other.append((method, path))
        return R(404, {"detail": "no such route"})


@pytest.fixture
def routes(monkeypatch):
    fake = RemoteRoutes()
    monkeypatch.setattr(asgi_call, "call", fake.call)
    return fake


BLOCK = {"tts_voices": ["aria", "sol", "atlas"], "voices": {"woman": "aria", "man": "atlas"}}


async def _remote_leg():
    return await vs.resolve(None, None, _key(), BLOCK, "aria", remote_ok=True)


@pytest.mark.anyio
async def test_a_listed_send_share_whose_owner_offers_call_is_a_party(routes):
    before = hq_calls_settings.get().get("session_voices")
    leg = await _remote_leg()
    assert leg.remote == voice_peer.RemoteRef(PEER, GRANT)
    assert leg.title == "docs-refresh" and leg.project == "GPU box" and leg.voice != "aria"
    assert leg.public()["remote"] is True
    # A remote key is no local session: nothing is kept for it.
    assert hq_calls_settings.get().get("session_voices") == before


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("setup", "why"),
    [
        (lambda r: setattr(r, "listed", False), "not_shared"),
        (lambda r: setattr(r, "level", "suggest"), "not_send"),
        (lambda r: setattr(r, "level", "view"), "not_send"),
        (lambda r: setattr(r, "kind", "terminal"), "not_send"),
        (lambda r: setattr(r, "tools", ["send_now", "upload"]), "no_call"),  # an older owner
        (lambda r: setattr(r, "listing_ok", False), "unavailable"),
    ],
)
async def test_anything_else_is_no_party(routes, setup, why):
    setup(routes)
    with pytest.raises(vs.Unavailable) as e:
        await _remote_leg()
    assert e.value.why == why and e.value.line


@pytest.mark.anyio
async def test_hq_never_puts_the_commander_through_to_a_peers_share(routes):
    with pytest.raises(vs.Unavailable) as e:
        await vs.resolve(None, None, _key(), BLOCK, "aria")
    assert e.value.why == "remote"
    call, wire = _call()
    call.settings = BLOCK
    await call.put_through(_key())
    assert call.leg is None and routes.posted == []
    assert wire.said() == [vs.unavailable_line("That session")]


@pytest.mark.anyio
async def test_words_are_one_call_send_and_only_that_turns_reply_is_spoken(routes):
    leg = await _remote_leg()
    call, wire = _call(leg)
    await _heard(call, "run the tests please", 1)
    await _until(lambda: routes.posted and leg.running)
    (body,) = routes.posted
    assert body["text"] == f"{vs.CALL_MARK} run the tests please" and body["call"] is True
    assert str(uuid.UUID(body["client_key"])) == body["client_key"]
    # Another turn of this grant (typed in the pane) settles first: not this call's, not spoken.
    routes.turns.insert(0, {"turn_id": str(uuid.uuid4()), "state": "completed", "reply": "Nope."})
    await _settle()
    assert "Nope." not in wire.said()
    routes.turns[-1].update(state="completed", reply="All **green**.")
    await _until(lambda: "All green." in wire.said())
    assert routes.other == []  # no decision, no interrupt, nothing else written


@pytest.mark.anyio
@pytest.mark.parametrize(
    "answer",
    [
        TimeoutError(),
        (504, {"code": "timeout"}),
        (502, {"code": "peer_lost"}),
        (202, {"operation_id_known": True, "handoff": "uncertain", "turn_id": str(uuid.uuid4())}),
        (202, {"operation_id_known": True, "handoff": "sent"}),
    ],
)
async def test_an_unknown_outcome_is_said_and_never_resent(routes, answer):
    leg = await _remote_leg()
    call, wire = _call(leg)
    routes.answer = answer
    await _heard(call, "deploy it", 1)
    await _until(lambda: voice_peer.unconfirmed_line("docs-refresh") in wire.said())
    await _settle()
    assert len(routes.posted) == 1 and leg.running == []


@pytest.mark.anyio
@pytest.mark.parametrize(
    "answer",
    [
        (403, {"code": "no_grant"}),
        (409, {"code": "held"}),
        (202, {"operation_id_known": True, "handoff": "not_sent", "turn_id": str(uuid.uuid4())}),
    ],
)
async def test_a_refusal_is_said(routes, answer):
    leg = await _remote_leg()
    call, wire = _call(leg)
    routes.answer = answer
    await _heard(call, "deploy it", 1)
    await _until(lambda: vs.refused_line("docs-refresh") in wire.said())
    assert len(routes.posted) == 1 and leg.running == []


@pytest.mark.anyio
async def test_a_prompt_is_announced_once_and_never_answered_by_voice(routes):
    leg = await _remote_leg()
    call, wire = _call(leg)
    await _heard(call, "run the migration", 1)
    await _until(lambda: leg.running)
    turn_id = leg.running[0]
    routes.pending = [
        {"request_id": "r1", "turn_id": turn_id, "kind": "permission", "choices": ["approve"]}
    ]
    line = voice_peer.decision_line("docs-refresh")
    await _until(lambda: line in wire.said())
    await _settle()
    assert wire.said().count(line) == 1 and leg.decision is None
    await _heard(call, "yes allow it", 2)  # words, never an answer to the owner's prompt
    await _until(lambda: len(routes.posted) == 2)
    assert routes.other == []


@pytest.mark.anyio
async def test_no_stop_no_call_back_no_hq_on_a_peers_share(routes):
    leg = await _remote_leg()
    call, wire = _call(leg)
    await _heard(call, "keep going", 1)
    await _until(lambda: leg.running)
    await _heard(call, "stop", 2)
    await _until(lambda: voice_peer.NO_STOP_LINE in wire.said())
    await _heard(call, "call me back", 3)
    await _until(lambda: voice_peer.NO_CALL_BACK_LINE in wire.said())
    await _heard(call, "back to HQ", 4)
    await _until(lambda: voice_peer.NO_HQ_LINE in wire.said())
    assert call.leg is leg and call.state != "ended"
    assert len(routes.posted) == 1 and routes.other == []


@pytest.mark.anyio
@pytest.mark.parametrize(
    "change",
    [
        lambda r: setattr(r, "listed", False),  # revoked, left, expired
        lambda r: setattr(r, "level", "view"),  # downgraded
        lambda r: setattr(r, "level", "suggest"),
    ],
)
async def test_the_call_ends_when_the_share_stops_sending(routes, change):
    leg = await _remote_leg()
    call, wire = _call(leg)
    await vs.attach(call, leg)
    await _settle()
    assert call.state != "ended"
    change(routes)
    await _until(lambda: voice_peer.share_ended_line("docs-refresh") in wire.said())
    if call.hang_up is not None:  # the line played out in the browser: that ends it
        await call.on_played(call.hang_up["say_id"])
    await _until(lambda: call.state == "ended")
    assert call.ended_reason == "share_ended"


@pytest.mark.anyio
async def test_an_unreadable_listing_ends_nothing(routes):
    leg = await _remote_leg()
    call, _wire = _call(leg)
    await vs.attach(call, leg)
    routes.listing_ok = False
    for _ in range(5):
        await _settle()
    assert call.state != "ended"


# ── two real instances ────────────────────────────────────────────────
def test_two_real_instances_a_call_send_carries_the_spoken_note_and_names_its_turn(
    two_instances, host, project, monkeypatch
):
    """Beta's call send (as its call leg makes it, through beta's own route) reaches alpha's
    agent with alpha's spoken-answer note bound, and comes back naming the turn that beta's
    snapshot then shows."""
    from types import SimpleNamespace

    from agent_sessions.federation import notices, sharing
    from test_federation_inputs import TITLE, _pair_instances, _wait
    from test_native_runtime import ENGINES, ident, settle

    a, b = two_instances
    a_id, b_id = _pair_instances(a, b)
    monkeypatch.setattr(shares, "session_state", lambda prov, native: "live")
    monkeypatch.setattr(notices, "_session_title", lambda key: TITLE)
    loop = a.server.servers[0].get_loop()

    def on_a(coro):
        return asyncio.run_coroutine_threadsafe(coro, loop).result(60)

    key = on_a(runtime.create_session(ENGINES["codex"], str(project), operation_id=ident()))[
        "session_key"
    ]
    _engine, _, native = key.partition(":")
    monkeypatch.setattr(
        sharing,
        "_session_rows",
        lambda _engine: {
            native: SimpleNamespace(uuid=native, archived=False, first_user_message="")
        },
    )
    made = a.post(
        "/grants", {"session_key": key, "peer_id": b_id, "level": "send", "accept_risk": True}
    )
    assert made.status_code == 201, made.text
    grant = made.json()["grant"]
    rows = lambda: b.http.get("/api/federation/remote", headers=b.read).json()["remote"]  # noqa: E731
    _wait(lambda: rows())
    base = f"/api/federation/remote/{a_id}/{grant['grant_id']}"
    assert "call" in b.http.get(f"{base}/snapshot", headers=b.read).json()["tools"]

    bad = {"client_key": str(uuid.uuid4()), "text": "hi", "call": "yes"}
    assert b.http.post(f"{base}/turns", json=bad, headers=b.write).status_code == 422

    message = {"client_key": str(uuid.uuid4()), "text": f"{vs.CALL_MARK} hello", "call": True}
    sent = b.http.post(f"{base}/turns", json=message, headers=b.write, timeout=60)
    assert sent.status_code == 202, sent.text
    op = a.fed.store.get_peer_turn(grant["grant_id"], message["client_key"])["operation_id"]
    assert sent.json()["turn_id"] == op
    assert SPOKEN in a.fed.store.peer_turn_preamble(op)
    on_a(settle(key, op))
    (turn,) = b.http.get(f"{base}/snapshot", headers=b.read).json()["turns"]
    assert turn["turn_id"] == op and turn["mine"] is True
    assert SPOKEN not in str(turn)  # the note is the agent's, never the peer's to read
