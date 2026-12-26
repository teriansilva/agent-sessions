"""A room's public link (#2527 P5).

A room link is a share row of kind ``room``. Its visitor reads the room through one projection
(redacted, opaque bot handles, nothing below the link's first readable message) and, on a ``send``
link once named, writes as a ``visitor`` member. A visitor's mention reaches only this instance's
own bots that answer everyone and don't skip approvals; every turn it starts is checked against
the live link at admission. Archiving the room ends its links first, or the room is not archived.
Contracts: `docs/invariants/rooms.md` (*Visitors through a public link*) and
`docs/invariants/public-shares.md` (*A room's link*).
"""

from __future__ import annotations

import re
import uuid

import pytest
from fastapi.testclient import TestClient

from agent_sessions import rooms, shares
from agent_sessions.federation import rooms_fed
from agent_sessions.main import create_app
from test_rooms import Session

ROOM_RULE = "Stay on the checkout; never push."
BOT_RULE = "Only mockups for this bot."
SECRET_CWD = "/home/u/secret-folder"


@pytest.fixture
def session(monkeypatch):
    return Session(monkeypatch)


@pytest.fixture
def app(auth_cfg):
    return create_app(auth_cfg)


def _operator(app, cfg) -> TestClient:
    c = TestClient(app, base_url="https://testserver")
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    c.headers.update({"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": cfg.origin})
    return c


def _visitor(app, cfg) -> TestClient:
    c = TestClient(app, base_url="https://testserver")
    c.headers.update({"Origin": cfg.origin})
    return c


def _token(url: str) -> str:
    m = re.search(r"/p/([A-Za-z0-9_-]+)$", url)
    assert m, url
    return m.group(1)


def _bot(rid: str, nick: str, *, answers_to=rooms.EVERYONE, skip=False, guardrails="") -> dict:
    mid = rooms.reserve_bot(
        rid, op=str(uuid.uuid4()), nick=nick, engine="claude-api", cwd=SECRET_CWD,
        answers_to=answers_to, specialist=None, skip=skip, guardrails=guardrails,
    )["id"]  # fmt: skip
    return rooms.bind_session(mid, f"claude-api:{mid}")


def _room(op: TestClient) -> str:
    rid = op.post("/api/rooms", json={"title": "Checkout"}).json()["id"]
    assert op.patch(f"/api/rooms/{rid}", json={"guardrails": ROOM_RULE}).status_code == 200
    return rid


def _link(op: TestClient, rid: str, **body) -> dict:
    if body.get("mode") == "send":
        body.setdefault("accept_risk", True)
    r = op.post("/api/shares", json={"room_id": rid, **body})
    assert r.status_code == 201, r.text
    return r.json()


def _enter(v: TestClient, made: dict, name: str | None = None) -> str:
    body = {"token": _token(made["url"])}
    if name:
        body["name"] = name
    r = v.post("/api/public/unlock", json=body)
    assert r.status_code == 200, r.text
    assert r.json()["share"]["kind"] == "room"
    csrf = r.json()["csrf"]
    v.headers["X-CSRF-Token"] = csrf
    return csrf


# ── creating a room's link ────────────────────────────────────────────


def test_a_room_link_is_made_for_a_live_room_only_and_takes_no_guardrails(app, auth_cfg):
    op = _operator(app, auth_cfg)
    rid = _room(op)
    made = _link(op, rid)
    share = made["share"]
    assert share["kind"] == "room" and share["room_id"] == rid and share["title"] == "Checkout"
    assert share["mode"] == "view" and "risk" not in made
    assert [s["share_id"] for s in op.get(f"/api/shares?room={rid}").json()["shares"]] == [
        share["share_id"]
    ]
    # Send needs the risk accepted, and the risk names what a visitor can start.
    r = op.post("/api/shares", json={"room_id": rid, "mode": "send"})
    assert r.status_code == 422 and "accept_risk" in r.json()["detail"]
    assert "start turns of your bots" in _link(op, rid, mode="send")["risk"]
    # A room's turns carry the ROOM's guardrails: a link has none of its own, and no calls.
    for extra in ({"guardrails": "x"}, {"allow_calls": True}, {"title": "t"}):
        assert op.post("/api/shares", json={"room_id": rid, **extra}).status_code == 422
    r = op.patch(f"/api/shares/{share['share_id']}", json={"guardrails": "x"})
    assert r.status_code == 422
    # No room, a bad id, or both a session and a room: refused.
    assert op.post("/api/shares", json={"room_id": "f" * 32}).status_code == 404
    assert op.post("/api/shares", json={"room_id": "../x"}).status_code == 404
    both = {"room_id": rid, "session": "claude:x"}
    assert op.post("/api/shares", json=both).status_code == 422
    assert op.post("/api/shares", json={"session": "claude:x", "history": True}).status_code == 422
    # An archived room can't be shared.
    assert op.patch(f"/api/rooms/{rid}", json={"archived": True}).status_code == 200
    assert op.post("/api/shares", json={"room_id": rid}).status_code == 409


def test_the_store_keeps_room_links_apart_from_session_links(tmp_path):
    st = shares.ShareStore(tmp_path / "shares.db")
    with pytest.raises(shares.ShareError):
        st.create(session_key="claude:x", kind="room", mode="view", room_read_from=1)
    with pytest.raises(shares.ShareError):
        st.create(session_key=shares.room_key("a" * 32), kind="room", mode="view")
    with pytest.raises(shares.ShareError):
        st.create(session_key="claude:x", kind="api", mode="view", room_read_from=3)
    share, _token_ = st.create(
        session_key=shares.room_key("a" * 32), kind="room", mode="send", room_read_from=4
    )
    assert share.room_id == "a" * 32 and share.room_read_from == 4
    assert (
        "room_read_from"
        not in st.create(session_key="claude:x", kind="api", mode="view")[0].public()
    )


# ── what a visitor reads ──────────────────────────────────────────────


def test_a_visitor_reads_from_the_links_first_message_and_sees_no_session_facts(
    app, auth_cfg, session
):
    op = _operator(app, auth_cfg)
    rid = _room(op)
    _bot(rid, "manni", guardrails=BOT_RULE)
    _bot(rid, "rita", answers_to=rooms.ONLY_ME)
    rooms.post(rid, "before the link")
    fresh = _link(op, rid)
    everything = _link(op, rid, history=True)
    rooms.post(rid, "after the link")
    v = _visitor(app, auth_cfg)
    _enter(v, fresh)
    room = v.get("/api/public/room").json()
    assert room["title"] == "Checkout" and room["mode"] == "view"
    assert room["can_send"] is False and room["name_required"] is False
    bots = {m["name"]: m for m in room["members"] if m["kind"] == "bot"}
    assert bots["manni"]["answers_you"] is True and bots["rita"]["answers_you"] is False
    texts = [m["text"] for m in v.get("/api/public/room/messages").json()["messages"]]
    assert texts == ["after the link"]
    # Nothing of a session, a folder or a guardrail reaches a visitor.
    raw = v.get("/api/public/room").text + v.get("/api/public/room/messages").text
    for secret in (SECRET_CWD, BOT_RULE, ROOM_RULE, "claude-api:"):
        assert secret not in raw
    # A link made with the earlier messages reads them all.
    w = _visitor(app, auth_cfg)
    _enter(w, everything)
    texts = [m["text"] for m in w.get("/api/public/room/messages").json()["messages"]]
    assert texts == ["before the link", "after the link"]
    # The session routes refuse a room's link.
    assert v.get("/api/public/session").status_code == 404


def test_a_forward_read_says_where_its_page_ended_so_a_reader_misses_nothing(app, auth_cfg):
    op = _operator(app, auth_cfg)
    rid = _room(op)
    made = _link(op, rid)
    for n in range(7):
        rooms.post(rid, f"m{n}")
    v = _visitor(app, auth_cfg)
    _enter(v, made)
    first = v.get("/api/public/room/messages", params={"limit": 3}).json()
    assert [m["text"] for m in first["messages"]] == ["m4", "m5", "m6"]
    assert first["through"] == first["last_seq"]
    # A reader that was away: each page after `through` ends where `through` says, short of the
    # room's newest (`last_seq`), until the last one.
    after, seen = first["messages"][0]["seq"] - 5, []  # just before m0
    while True:
        page = v.get("/api/public/room/messages", params={"after": after, "limit": 2}).json()
        seen += [m["text"] for m in page["messages"]]
        assert page["through"] == (page["messages"][-1]["seq"] if page["messages"] else after)
        if page["through"] >= page["last_seq"]:
            break
        after = page["through"]
    assert seen == [f"m{n}" for n in range(7)]
    # Caught up: an empty page's `through` is the room's end.
    empty = v.get("/api/public/room/messages", params={"after": first["last_seq"]}).json()
    assert empty["messages"] == [] and empty["through"] == empty["last_seq"]


def test_a_visitors_send_is_acknowledged_and_read_back_like_any_message(app, auth_cfg):
    op = _operator(app, auth_cfg)
    rid = _room(op)
    v = _visitor(app, auth_cfg)
    _enter(v, _link(op, rid, mode="send"), name="Ada")
    r = v.post("/api/public/room/messages", json={"text": "hello"})
    assert r.status_code == 201, r.text
    ack = r.json()["message"]
    assert set(ack) == {"seq", "at"}  # not a message: the reader shows it from its next read
    page = v.get("/api/public/room/messages").json()
    mine = next(m for m in page["messages"] if m["seq"] == ack["seq"])
    assert mine["text"] == "hello" and mine["author"]["you"] is True


def test_a_view_link_writes_nothing(app, auth_cfg):
    op = _operator(app, auth_cfg)
    rid = _room(op)
    v = _visitor(app, auth_cfg)
    _enter(v, _link(op, rid), name="Ada")
    r = v.post("/api/public/room/messages", json={"text": "hi"})
    assert r.status_code == 403


# ── what a visitor writes ─────────────────────────────────────────────


def test_a_named_visitor_wakes_only_the_bots_that_answer_visitors(app, auth_cfg, session):
    op = _operator(app, auth_cfg)
    rid = _room(op)
    _bot(rid, "manni", guardrails=BOT_RULE)
    _bot(rid, "rita", answers_to=rooms.ONLY_ME)
    _bot(rid, "hans", skip=True)
    v = _visitor(app, auth_cfg)
    _enter(v, _link(op, rid, mode="send"))
    # Nobody writes anonymously.
    r = v.post("/api/public/room/messages", json={"text": "hi"})
    assert r.status_code == 403
    assert v.post("/api/public/name", json={"name": "Ada"}).status_code == 200
    room = v.get("/api/public/room").json()
    assert room["can_send"] is True and room["name"] == "Ada"
    r = v.post(
        "/api/public/room/messages",
        json={"text": "@manni @rita @hans please look", "client_key": "visit-0001"},
    )
    assert r.status_code == 201, r.text
    assert r.json()["woke"] == ["manni"] and r.json()["skipped"] == ["rita", "hans"]
    page = rooms.page(rid)
    assert len(page["dispatches"]) == 1
    # The operator sees a visitor member; the turn names the visitor and carries the room's
    # guardrails and the bot's own.
    shown = op.get(f"/api/rooms/{rid}").json()["members"]
    ada = next(m for m in shown if m["kind"] == "visitor")
    assert ada["nickname"] == "Ada" and page["messages"][-1]["author"] == ada["id"]
    import asyncio

    asyncio.run(rooms.pass_once())
    (_key, _op, text) = session.submits[0]
    assert "Ada (a visitor through the room's public link; the name is self-chosen)" in text
    assert ROOM_RULE in text and BOT_RULE in text
    # The same key again is the same message; the visitor's own messages are marked.
    again = v.post(
        "/api/public/room/messages",
        json={"text": "@manni @rita @hans please look", "client_key": "visit-0001"},
    )
    assert again.status_code == 201 and again.json()["message"]["seq"] == r.json()["message"]["seq"]
    mine = v.get("/api/public/room/messages").json()["messages"]
    assert [(m["author"]["kind"], m["author"]["you"]) for m in mine] == [("visitor", True)]
    # A bot that doesn't answer visitors, picked in To, refuses the message.
    rita = next(m["id"] for m in room["members"] if m["name"] == "rita")
    r = v.post("/api/public/room/messages", json={"text": "hi", "to": [rita]})
    assert r.status_code == 409
    r = v.post("/api/public/room/messages", json={"text": "hi", "to": ["nope"]})
    assert r.status_code == 409
    # An empty message names no member.
    assert v.post("/api/public/room/messages", json={"text": "  "}).status_code == 422


def test_a_visitor_never_wakes_a_paired_instances_bot():
    rid = rooms.create("r")["id"]
    peer_bot = {"kind": rooms.PEER_BOT, "answers_to": rooms.EVERYONE, "skip": 0, "owner": "o"}
    visitor = {"kind": rooms.VISITOR, "id": "v"}
    local = {"kind": rooms.BOT, "answers_to": rooms.EVERYONE, "skip": 0}
    assert rooms._answers(peer_bot, visitor) is False
    assert rooms._answers(local, visitor) is True
    assert rooms._answers({**local, "skip": 1}, visitor) is False
    assert rooms._answers({**local, "answers_to": rooms.ONLY_ME}, visitor) is False
    assert rid


def test_one_member_per_link_and_name_and_a_taken_name_gets_a_suffix(tmp_path):
    rid = rooms.create("r")["id"]
    _bot(rid, "manni")
    a = rooms.visitor_member(rid, share_id="s1", name="Ada", read_from=1)
    assert rooms.visitor_member(rid, share_id="s1", name="ada", read_from=1)["id"] == a["id"]
    other = rooms.visitor_member(rid, share_id="s2", name="Ada", read_from=1)
    assert other["nickname"] == "Ada (2)"
    assert rooms.visitor_member(rid, share_id="s1", name="manni", read_from=1)["nickname"] == (
        "manni (2)"
    )
    assert rooms.find_visitor(rid, share_id="s1", name="Ada")["id"] == a["id"]
    assert rooms.find_visitor(rid, share_id="s3", name="Ada") is None


def test_visitors_are_named_to_peers_as_marked_people_and_not_listed(tmp_path):
    rid = rooms.create("r")["id"]
    ada = rooms.visitor_member(rid, share_id="s1", name="Ada", read_from=1)
    rooms.post(rid, "hello", author=ada["id"])
    raw = rooms.peer_read(rid, read_from=1)
    me = {"id": "peer-member", "read_from": 1}
    out = rooms_fed.project(rid, raw, me)
    assert out["messages"][0]["author"] == {"kind": "peer", "name": "Ada (visitor)", "mine": False}
    assert all(m.get("name") != "Ada" for m in out["members"])


# ── the link ending ───────────────────────────────────────────────────


def test_a_revoke_ends_the_visitor_and_every_turn_they_started(app, auth_cfg, session):
    op = _operator(app, auth_cfg)
    rid = _room(op)
    _bot(rid, "manni")
    made = _link(op, rid, mode="send")
    v = _visitor(app, auth_cfg)
    _enter(v, made, name="Ada")
    assert v.post("/api/public/room/messages", json={"text": "@manni hi"}).status_code == 201
    did = rooms.page(rid)["dispatches"][0]["id"]
    assert rooms.admits(did) == (True, "")
    assert op.delete(f"/api/shares/{made['share']['share_id']}").status_code == 200
    assert rooms.admits(did) == (False, "the link this visitor came in through has ended")
    assert v.get("/api/public/room").status_code == 404
    assert v.post("/api/public/room/messages", json={"text": "again"}).status_code == 404


def test_a_visitors_turn_is_admitted_under_the_links_fence(app, auth_cfg, session, monkeypatch):
    from agent_sessions import session_input

    op = _operator(app, auth_cfg)
    rid = _room(op)
    _bot(rid, "manni")
    made = _link(op, rid, mode="send")
    v = _visitor(app, auth_cfg)
    _enter(v, made, name="Ada")
    v.post("/api/public/room/messages", json={"text": "@manni hi"})
    d = rooms.page(rid)["dispatches"][0]
    held = []

    def admit_native(key, check):
        held.append(shares.store().fence(made["share"]["share_id"]).locked())
        return check()

    monkeypatch.setattr(session_input, "admit_native", admit_native)
    guard = rooms._guard(d["id"], rid, "claude-api:x")
    assert guard.attended is False  # a visitor is not the operator
    assert guard.admit() == (True, "")
    assert held == [True]
    # A link whose fence stays held (a revoke in progress) refuses rather than waiting forever.
    monkeypatch.setattr(rooms, "LINK_FENCE_WAIT_S", 0.01)
    fence = shares.store().fence(made["share"]["share_id"])
    fence.acquire()
    try:
        with pytest.raises(session_input.AuthorityRefused):
            guard.admit()
    finally:
        fence.release()


def test_archiving_the_room_ends_its_links_or_the_room_stays_open(app, auth_cfg, monkeypatch):
    op = _operator(app, auth_cfg)
    rid = _room(op)
    made = _link(op, rid, mode="send")
    v = _visitor(app, auth_cfg)
    _enter(v, made, name="Ada")

    def broken(*_a, **_k):
        raise RuntimeError("disk gone")

    real = shares.ShareStore.revoke_for_session
    monkeypatch.setattr(shares.ShareStore, "revoke_for_session", broken)
    r = op.patch(f"/api/rooms/{rid}", json={"archived": True})
    assert r.status_code == 503
    assert rooms.get(rid)["archived"] is None
    assert v.get("/api/public/room").status_code == 200
    monkeypatch.setattr(shares.ShareStore, "revoke_for_session", real)
    assert op.patch(f"/api/rooms/{rid}", json={"archived": True}).status_code == 200
    assert v.get("/api/public/room").status_code == 404
    assert op.get(f"/api/shares?room={rid}").json()["shares"] == []
