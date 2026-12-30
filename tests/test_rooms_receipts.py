"""Read receipts in rooms (#2866 P2): who has read how far. Contract: `docs/invariants/rooms.md`
(*Who has read how far*)."""

from __future__ import annotations

import sqlite3
import time

import pytest
from fastapi.testclient import TestClient

from agent_sessions import read_receipts, rooms
from agent_sessions.federation import remote, room_remote, rooms_fed
from agent_sessions.main import create_app
from test_rooms import Session, _before_v5, _csrf, _login
from test_rooms import _bot as _room_bot
from test_rooms_federation import SECRET, invite, key, pair, ref
from test_rooms_public_links import _enter, _link, _operator, _visitor


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def session(monkeypatch):
    return Session(monkeypatch)


@pytest.fixture
def links_app(auth_cfg):
    return create_app(auth_cfg)


@pytest.fixture
def client(links_app):
    return TestClient(links_app, base_url="https://testserver")


def _row(rid: str, mid: str) -> dict:
    con = sqlite3.connect(rooms.db_path())
    con.row_factory = sqlite3.Row
    try:
        return dict(con.execute("SELECT * FROM members WHERE id = ?", (mid,)).fetchone())
    finally:
        con.close()


def _me(rid: str) -> str:
    return next(m["id"] for m in rooms.get(rid)["members"] if m["kind"] == rooms.OPERATOR)


def _peer(rid: str, n: int = 0, *, history: bool = True) -> dict:
    return rooms.add_peer(
        rid, peer_id=f"{n:032x}", grant_id=f"{n + 1000:032x}", name=f"Peer {n}", history=history
    )


# ── the position ──────────────────────────────────────────────────────


def test_a_position_only_moves_forward_and_never_past_the_room(monkeypatch):
    rid = rooms.create("r")["id"]
    me = _me(rid)
    for n in range(3):
        rooms.post(rid, f"m{n}")
    assert rooms.mark_seen(rid, me, 2) is True
    assert rooms.mark_seen(rid, me, 1) is False
    assert _row(rid, me)["seen"] == 2
    # A forged position is the newest message that exists, so a later one is still unread.
    assert rooms.mark_seen(rid, me, 10**9) is True
    assert _row(rid, me)["seen"] == 3
    rooms.post(rid, "m3")
    assert rooms.mark_seen(rid, me, 4) is True
    # Several tabs share one position; repeating it opens no write transaction.
    monkeypatch.setattr(rooms, "_tx", lambda: pytest.fail("an unchanged position wrote"))
    assert rooms.mark_seen(rid, me, 4) is False
    assert rooms.mark_seen(rid, me, 3) is False


def test_a_bot_a_left_member_and_an_archived_room_move_nothing(session):
    rid = rooms.create("r")["id"]
    bot = _room_bot(rid, "pixel")
    gone = _peer(rid)
    rooms.post(rid, "hi")
    rooms.peers_left([gone["grant_id"]])
    assert rooms.mark_seen(rid, bot["id"], 1) is False
    assert rooms.mark_seen(rid, gone["id"], 1) is False
    assert rooms.mark_seen(rid, "nobody", 1) is False
    other = rooms.create("other")["id"]
    assert rooms.mark_seen(other, _me(rid), 1) is False  # another room's member
    rooms.set_archived(rid, True)
    assert rooms.mark_seen(rid, _me(rid), 1) is False


def test_a_reader_who_may_not_read_the_earlier_messages_has_read_none_of_them():
    rid = rooms.create("r")["id"]
    rooms.post(rid, "before")
    late = _peer(rid, history=False)
    rooms.mark_seen(rid, late["id"], 1)
    (r,) = rooms.room_readers(rid)
    assert r["seq"] == 0 and r["from"] == 2 and r["at"] is None


def test_someone_who_left_stays_listed_only_when_they_had_read():
    rid = rooms.create("r")["id"]
    rooms.post(rid, "one")
    read, never = _peer(rid, 1), _peer(rid, 2)
    rooms.mark_seen(rid, read["id"], 1)
    rooms.peers_left([read["grant_id"], never["grant_id"]])
    (r,) = rooms.room_readers(rid)
    assert r["id"] == read["id"] and r["left"] is True and r["seq"] == 1


def test_the_names_are_capped_and_everyone_who_counts_comes_first():
    rid = rooms.create("r")["id"]
    rooms.post(rid, "one")
    peers = {_peer(rid, n)["id"] for n in range(rooms.PEERS_MAX)}
    for n in range(40):
        v = rooms.visitor_member(rid, share_id="s", name=f"V{n}", read_from=1)
        rooms.mark_seen(rid, v["id"], 1)
    block = read_receipts.block(rooms.room_readers(rid))
    assert len(block["people"]) == 50 and block["more"] == rooms.PEERS_MAX + 40 - 50
    assert {p["id"] for p in block["people"][: rooms.PEERS_MAX]} == peers


def test_a_version_7_store_gains_the_columns_in_place():
    rid = rooms.create("old")["id"]
    rooms.post(rid, "kept")
    con = sqlite3.connect(rooms.db_path())
    con.execute("ALTER TABLE members DROP COLUMN seen")
    con.execute("ALTER TABLE members DROP COLUMN seen_at")
    con.execute("ALTER TABLE rooms DROP COLUMN send_now")  # v9
    con.execute("ALTER TABLE dispatches DROP COLUMN pushed")  # v9
    con.execute("PRAGMA user_version=7")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    assert rooms.mark_seen(rid, _me(rid), 1) is True
    assert rooms.page(rid)["messages"][0]["text"] == "kept"


def test_a_version_4_store_gains_them_too():
    rid = rooms.create("older")["id"]
    con = sqlite3.connect(rooms.db_path())
    _before_v5(con)
    con.execute("PRAGMA user_version=4")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    rooms.post(rid, "one")
    assert rooms.mark_seen(rid, _me(rid), 1) is True


# ── the host's page ───────────────────────────────────────────────────


def test_the_page_gets_the_readers_once_and_again_only_when_they_change(client, auth_cfg):
    rid = rooms.create("r")["id"]
    peer = _peer(rid)
    rooms.post(rid, "one")
    url = f"/api/rooms/{rid}"
    assert client.post(f"{url}/seen", json={"seq": 1}).status_code == 401
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    assert client.post(f"{url}/seen", json={"seq": 1}).status_code == 403
    for bad in ({}, {"seq": "1"}, {"seq": True}, {"seq": -1}, {"seq": 1, "member": peer["id"]}):
        assert client.post(f"{url}/seen", json=bad, headers=h).status_code == 422
    assert "reads" not in client.get(f"{url}/messages").json()
    got = client.get(f"{url}/messages?after=1&reads=").json()["reads"]
    assert [(p["id"], p["seq"]) for p in got["people"]] == [(peer["id"], 0)]
    again = f"{url}/messages?after=1&reads={got['tag']}"
    # The operator's own position is not in their own list, so it changes nothing there.
    assert client.post(f"{url}/seen", json={"seq": 1}, headers=h).json() == {"moved": True}
    assert "reads" not in client.get(again).json()
    rooms.mark_seen(rid, peer["id"], 1)
    moved = client.get(again).json()["reads"]
    assert moved["people"][0]["seq"] == 1 and moved["people"][0]["at"]


def test_the_poll_says_when_the_roster_moved(client, auth_cfg):
    """A paired instance's bot joins without a message: the open page must learn of it."""
    rid = rooms.create("r")["id"]
    peer = _peer(rid)
    url = f"/api/rooms/{rid}"
    _login(client, auth_cfg)
    held = client.get(url).json()["roster"]
    assert "roster" not in client.get(f"{url}/messages").json()  # only for a page that asks
    assert "roster" not in client.get(f"{url}/messages?after=0&roster={held}").json()
    rooms.add_peer_bot(
        rid, peer["id"], nick="scout", answers_to="everyone", key="scout-key-1", allowed=1
    )
    moved = client.get(f"{url}/messages?after=0&roster={held}").json()["roster"]
    shown = client.get(url).json()
    assert shown["roster"] == moved != held
    assert "scout" in [m["nickname"] for m in shown["members"]]


# ── paired instances ──────────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_peer_reports_through_its_grant_and_hears_who_else_read(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    rooms.post(rid, "before the invite")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        visitor = rooms.visitor_member(rid, share_id="s", name="Lea", read_from=1)
        rooms.mark_seen(rid, _me(rid), 1)
        rooms.post(rid, "after it")
        rooms.mark_seen(rid, visitor["id"], 2)
        got = await p.call("room.events", ref(rid, me, reads=""))
        (host,) = got["reads"]["people"]  # no visitor, not itself
        # The host's position is on a message the peer can't read: "nothing yet".
        assert (host["kind"], host["name"], host["seq"], host["from"]) == ("host", None, 0, 2)
        assert host["id"] == rooms_fed.handle(rid, _me(rid))
        tag = got["reads"]["tag"]
        assert "reads" not in await p.call("room.events", ref(rid, me, reads=tag))
        rooms.mark_seen(rid, _me(rid), 2)
        got = await p.call("room.events", ref(rid, me, reads=tag))
        assert got["reads"]["people"][0]["seq"] == 2
        assert await p.call("room.seen", ref(rid, me, seq=10**6)) == {}
        assert _row(rid, me["id"])["seen"] == 2
        for bad in ({"seq": -1}, {"seq": None}, {"seq": 1, "who": "x"}):
            assert await p.refused("room.seen", ref(rid, me, **bad)) != "no_grant"
        # Ended access: refused, and the position stays.
        rooms.post(rid, "third")
        rooms_fed.end(p.a.store, rid, me["access"]["grant_id"])
        assert await p.refused("room.seen", ref(rid, me, seq=3)) == "no_grant"
        assert _row(rid, me["id"])["seen"] == 2


@pytest.mark.anyio
async def test_a_build_that_never_asks_gets_no_new_field_and_reads_cant_tell(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    rooms.post(rid, "hi")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid, history=True)
        (r,) = rooms.room_readers(rid)
        assert r["seq"] == 0  # never opened: nothing yet
        got = await p.call("room.events", ref(rid, me))
        assert "reads" not in got  # an older build refuses a page with a field it doesn't know
        (r,) = rooms.room_readers(rid)
        assert r["seq"] is None
        # It updates: its first report replaces "can't tell".
        await p.call("room.seen", ref(rid, me, seq=0))
        (r,) = rooms.room_readers(rid)
        assert r["seq"] == 0


@pytest.mark.anyio
async def test_the_receiving_side_reports_and_asks_only_a_host_that_can(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    rooms.post(rid, f"hi {SECRET}")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid, history=True)
        host = p.a.peer_id
        assert await room_remote.refresh(p.b, host)

        async def events(**kw):
            return await room_remote.events(p.b, host, rid, after=None, since=None, limit=50, **kw)

        got = await events(reads="")
        assert [x["kind"] for x in got["reads"]["people"]] == ["host"]
        assert _row(rid, me["id"])["seen"] == 0  # finding out moved no position
        assert await room_remote.seen(p.b, host, rid, 1) is True
        assert _row(rid, me["id"])["seen"] == 1
        assert "reads" not in await events(reads=got["reads"]["tag"])

        # A host whose build has no such verb: asked once on this connection, then left alone.
        room_remote._reports.clear()
        calls = []

        async def refused(_fed, _peer, _room, verb, _args):
            calls.append(verb)
            raise remote.ReadError("refused")

        monkeypatch.setattr(room_remote, "write", refused)
        for _ in range(3):
            assert "reads" not in await events(reads="")
            assert await room_remote.seen(p.b, host, rid, 1) is False
        assert calls == ["room.seen"]


@pytest.mark.parametrize(
    "bad",
    [
        {"tag": "nope!", "people": [], "more": 0},
        {"tag": "ab", "people": [], "more": 0, "extra": 1},
        {"tag": "ab", "people": [{"id": "x"}], "more": 0},
        {"tag": "ab", "people": [{}] * 51, "more": 0},
        {"tag": "ab", "people": [{"id": "0" * 16, "kind": "visitor", "name": "x", "seq": 1,
                                  "at": None, "from": 1, "left": False}], "more": 0},
    ],
)  # fmt: skip
def test_what_a_host_says_about_readers_is_checked(bad):
    with pytest.raises(room_remote.Invalid):
        room_remote._reads(bad)


def test_the_receiving_route_needs_csrf_and_a_whole_number(client, auth_cfg):
    base = f"/api/federation/remote-rooms/{'a' * 32}/{'b' * 32}"
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    assert client.post(f"{base}/seen", json={"seq": 1}).status_code == 403
    for bad in ({}, {"seq": "1"}, {"seq": True}, {"seq": 1, "x": 1}):
        assert client.post(f"{base}/seen", json=bad, headers=h).status_code == 422
    r = client.post(f"{base}/seen", json={"seq": 1}, headers=h)
    assert r.status_code == 404 and r.json()["code"] == "no_grant"
    assert client.get(f"{base}/events?reads=nope!").status_code == 422


# ── a public link ─────────────────────────────────────────────────────


def test_a_visitor_reports_and_sees_only_the_host_and_their_own_bots(links_app, auth_cfg, session):
    op = _operator(links_app, auth_cfg)
    rid = op.post("/api/rooms", json={"title": "Checkout"}).json()["id"]
    _room_bot(rid, "manni")
    _peer(rid)
    other = rooms.visitor_member(rid, share_id="other", name="Tom", read_from=1)
    rooms.mark_seen(rid, other["id"], 0)
    made = _link(op, rid, mode="send")
    v = _visitor(links_app, auth_cfg)
    _enter(v, made, name="Lea")
    rooms.post(rid, "hello")
    # Reading names them in the room; the host sees how far.
    assert v.post("/api/public/room/seen", json={"seq": 1}).json() == {"moved": True}
    assert v.post("/api/public/room/seen", json={"seq": 1}).json() == {"moved": False}
    lea = next(r for r in rooms.room_readers(rid) if r["name"] == "Lea")
    assert lea["seq"] == 1 and lea["kind"] == rooms.VISITOR
    for bad in ({}, {"seq": "1"}, {"seq": 1, "name": "Tom"}):
        assert v.post("/api/public/room/seen", json=bad).status_code == 422

    sent = v.post(
        "/api/public/room/messages", json={"text": "@manni go", "client_key": key()}
    ).json()["message"]["seq"]
    got = v.get(f"/api/public/room/messages?after={sent}&reads=").json()["reads"]
    assert [(p["id"], p["seq"]) for p in got["people"]] == [("host", 0)]
    assert got["bots"] == [{"seq": sent, "started": 0, "of": 1}] and got["bots_from"] == 0
    rooms.mark_seen(rid, _me(rid), sent)
    (d,) = rooms.page(rid)["dispatches"]
    assert rooms._settle(d["id"], ("pending",), state="sent")
    got = v.get(f"/api/public/room/messages?after={sent}&reads={got['tag']}").json()["reads"]
    assert got["people"][0]["seq"] == sent and got["bots"][0]["started"] == 1
    assert "reads" not in v.get(f"/api/public/room/messages?reads={got['tag']}").json()
    assert v.get("/api/public/room/messages?reads=nope!").status_code == 422

    # An ended link moves nothing.
    rooms.post(rid, "later")
    op.delete(f"/api/shares/{made['share']['share_id']}")
    assert v.post("/api/public/room/seen", json={"seq": sent + 1}).status_code == 404
    lea = next(r for r in rooms.room_readers(rid) if r["name"] == "Lea")
    assert lea["seq"] == 1


def test_a_view_only_or_unnamed_reader_is_never_recorded(links_app, auth_cfg):
    op = _operator(links_app, auth_cfg)
    rid = op.post("/api/rooms", json={"title": "Checkout"}).json()["id"]
    rooms.post(rid, "hello")
    v = _visitor(links_app, auth_cfg)
    _enter(v, _link(op, rid))
    assert v.post("/api/public/room/seen", json={"seq": 1}).status_code == 403
    assert "reads" not in v.get("/api/public/room/messages?reads=").json()
    w = _visitor(links_app, auth_cfg)
    _enter(w, _link(op, rid, mode="send"))
    assert w.post("/api/public/room/seen", json={"seq": 1}).status_code == 403  # no name yet
    assert rooms.room_readers(rid) == []


def test_readers_never_take_the_places_of_people_who_want_to_write(
    links_app, auth_cfg, monkeypatch
):
    monkeypatch.setattr(rooms, "VISITOR_READERS_MAX", 1)
    op = _operator(links_app, auth_cfg)
    rid = op.post("/api/rooms", json={"title": "Checkout"}).json()["id"]
    rooms.post(rid, "hello")
    made = _link(op, rid, mode="send", history=True)
    first, second = _visitor(links_app, auth_cfg), _visitor(links_app, auth_cfg)
    _enter(first, made, name="Lea")
    _enter(second, made, name="Tom")
    assert first.post("/api/public/room/seen", json={"seq": 1}).json() == {"moved": True}
    assert second.post("/api/public/room/seen", json={"seq": 1}).json() == {"moved": False}
    r = second.post("/api/public/room/messages", json={"text": "hi", "client_key": key()})
    assert r.status_code == 201


# ── load: 20 readers ──────────────────────────────────────────────────


def test_twenty_readers_write_briefly_and_only_when_they_move():
    """The write each report costs, lock wait included, with 20 readers at once. The bound is
    generous on purpose (a shared runner); the run prints what it measured."""
    from concurrent.futures import ThreadPoolExecutor

    rid = rooms.create("r")["id"]
    people = [_peer(rid, n)["id"] for n in range(rooms.PEERS_MAX)]
    took: list[float] = []

    def report(mid: str, seq: int) -> bool:
        at = time.perf_counter()
        moved = rooms.mark_seen(rid, mid, seq)
        took.append((time.perf_counter() - at) * 1000)
        return moved

    with ThreadPoolExecutor(rooms.PEERS_MAX) as pool:
        for seq in range(1, 11):
            rooms.post(rid, f"m{seq}")
            assert all(pool.map(lambda m, s=seq: report(m, s), people))
            assert not any(pool.map(lambda m, s=seq: report(m, s), people))
    took.sort()
    p95 = took[int(len(took) * 0.95)]
    print(f"\n{len(took)} reports, p50 {took[len(took) // 2]:.1f} ms, p95 {p95:.1f} ms")
    assert p95 < 2500
