"""Who has read how far in a shared API session (#2866 P3): positions per link and visitor and per
paired instance's grant, who hears of whom, and that a position ends with its access. The
session itself is `test_federation_sharing`'s scripted one."""

from __future__ import annotations

import asyncio
import contextlib
import sqlite3
import time

import pytest

from agent_sessions import session_reads, share_api, shares
from agent_sessions import structured_runtime as runtime
from agent_sessions.federation import grants, remote
from test_federation_grants import api_key, live  # noqa: F401 — `live` is a fixture
from test_federation_sharing import fake, op_turn, paired, ref, wire  # noqa: F401 — fixtures
from test_share_api import _visitor, env  # noqa: F401 — fixtures


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def st(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_SHARES_DB", str(tmp_path / "s" / "shares.db"))
    shares.reset_for_tests()
    yield shares.store()
    shares.reset_for_tests()


def _link(st, key, **over):
    return st.create(session_key=key, kind="api", **{"mode": "send", **over})[0]


def _people(block):
    return {p["name"]: p["seq"] for p in block["people"]}


# ── public links ──────────────────────────────────────────────────────


def test_a_visitors_position_only_moves_forward_and_one_name_is_one_reader(st):
    key = api_key()
    link = _link(st, key)
    assert st.mark_read(link.share_id, "Alex", 5) is True
    assert st.mark_read(link.share_id, "alex", 3) is False  # another tab, further back
    assert st.mark_read(link.share_id, "ALEX", 5) is False  # unchanged: nothing written
    assert st.mark_read(link.share_id, "Alex", 9) is True
    assert _people(session_reads.owner_block(None, key)) == {"Alex": 9}


def test_an_unchanged_position_takes_no_write_lock(st, tmp_path):
    key = api_key()
    link = _link(st, key)
    st.mark_read(link.share_id, "Alex", 5)
    st.mark_owner_read(key, 5)
    con = sqlite3.connect(tmp_path / "s" / "shares.db", isolation_level=None)
    con.execute("BEGIN IMMEDIATE")  # somebody else is writing
    try:
        began = time.monotonic()
        assert st.mark_read(link.share_id, "Alex", 5) is False
        assert st.mark_owner_read(key, 4) is False
        assert time.monotonic() - began < 1
    finally:
        con.execute("ROLLBACK")
        con.close()


def test_a_view_link_records_and_hears_nothing(st):
    key = api_key()
    link = _link(st, key, mode="view")
    assert st.mark_read(link.share_id, "Alex", 5) is False
    assert st.mark_owner_read(key, 5) is False
    assert session_reads.owner_block(None, key) is None


def test_a_revoked_link_takes_its_positions_with_it_and_records_no_more(st):
    key = api_key()
    link, other = _link(st, key), _link(st, key)
    for s in (link, other):
        st.mark_read(s.share_id, "Alex", 5)
    st.mark_owner_read(key, 5)
    st.revoke(link.share_id)
    assert st.mark_read(link.share_id, "Alex", 9) is False
    assert st.owner_read(link.share_id) == (0, None)
    assert st.owner_read(other.share_id)[0] == 5
    with st._con() as con:
        left = {r[0] for r in con.execute("SELECT share_id FROM share_reads")}
    assert left == {other.share_id}


def test_an_expired_link_records_no_more_and_the_sweep_drops_its_positions(tmp_path, st):
    now = [1000.0]
    timed = shares.ShareStore(tmp_path / "t" / "shares.db", clock=lambda: now[0])
    key = api_key()
    link = _link(timed, key, expires_at=1060)
    assert timed.mark_read(link.share_id, "Alex", 5) is True
    now[0] += 61
    assert timed.mark_read(link.share_id, "Alex", 9) is False
    assert timed.link_reads(key) == []
    timed.sweep()
    with timed._con() as con:
        assert con.execute("SELECT COUNT(*) FROM share_reads").fetchone()[0] == 0


def test_a_link_names_a_bounded_number_of_readers(st):
    key = api_key()
    link = _link(st, key)
    for i in range(st.READERS_MAX):
        assert st.mark_read(link.share_id, f"v{i}", 5) is True
    assert st.mark_read(link.share_id, "one more", 5) is False
    assert st.mark_read(link.share_id, "v0", 6) is True  # who is named still moves
    assert st.mark_owner_read(key, 6) is True  # and the owner is no visitor


@pytest.mark.anyio
async def test_the_visitor_route_moves_its_own_position_and_hears_of_the_owner_only(
    env,  # noqa: F811
    fake,  # noqa: F811
):
    key = api_key()
    fake.turns = [op_turn("hello", position=4)]
    v, share = await _visitor(env, key)
    w, _ = await _visitor(env, key, name="Bea")
    async with contextlib.aclosing(v), contextlib.aclosing(w):
        first = (await v.get("/api/public/session")).json()
        assert first["reads"]["people"] == [] and first["turns"][0]["position"] == 4
        # A forged position ends at the journal's end; no reader can be named.
        r = await v.post("/api/public/seen", json={"seq": 10**9})
        assert r.status_code == 200 and r.json() == {"moved": True}
        for bad in ({"seq": -1}, {"seq": True}, {"seq": "4"}, {}, {"seq": 4, "name": "Bea"}):
            assert (await v.post("/api/public/seen", json=bad)).status_code == 422, bad
        bare = env.client()
        assert (await bare.post("/api/public/seen", json={"seq": 4})).status_code == 401
        block = session_reads.owner_block(None, key)
        assert _people(block) == {"Alex": fake.cursor}
        shares.store()
        env.app.state.share_store.mark_owner_read(key, 4)
        seen = (await w.get("/api/public/session")).json()["reads"]
        assert [(p["kind"], p["seq"]) for p in seen["people"]] == [("host", 4)]  # never Alex
        assert "Alex" not in repr(seen)
        await asyncio.to_thread(env.app.state.share_store.revoke, share.share_id)
        assert (await v.post("/api/public/seen", json={"seq": 5})).status_code in (401, 404)


@pytest.mark.anyio
async def test_a_view_visitor_reports_nothing_and_gets_no_receipts(env, fake):  # noqa: F811
    v, _ = await _visitor(env, api_key(), mode="view", name=None)
    async with contextlib.aclosing(v):
        assert "reads" not in (await v.get("/api/public/session")).json()
        assert (await v.post("/api/public/seen", json={"seq": 5})).status_code == 403


@pytest.mark.anyio
async def test_the_owners_route_and_snapshot(env, fake):  # noqa: F811
    key = api_key()
    async with env.client() as op:
        await op.post("/login", data={"username": "marcus", "password": "hunter2"})
        op.headers["X-CSRF-Token"] = (await op.get("/api/config")).json()["csrf"]
        url = f"/api/structured/sessions/{key}"
        assert "reads" not in (await op.get(url)).json()  # shared with nobody
        st = env.app.state.share_store
        link = _link(st, key)
        first = (await op.get(url)).json()["reads"]
        assert first["people"] == [] and first["audience"]
        assert (await op.post(f"{url}/seen", json={"seq": 7})).json() == {"moved": True}
        assert (await op.post(f"{url}/seen", json={"seq": 7})).json() == {"moved": False}
        assert (await op.post(f"{url}/seen", json={"seq": 10**9})).json() == {"moved": True}
        assert st.owner_read(link.share_id)[0] == fake.cursor
        _link(st, key)  # a new link has heard nothing: the page reports again
        assert (await op.get(url)).json()["reads"]["audience"] != first["audience"]
        del op.headers["X-CSRF-Token"]
        assert (await op.post(f"{url}/seen", json={"seq": 9})).status_code == 403


# ── paired instances ──────────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_peer_reports_and_hears_of_the_owner_and_both_end_with_the_grant(
    tmp_path,
    monkeypatch,
    fake,  # noqa: F811
    live,  # noqa: F811
    st,
):
    fake.turns = [op_turn("hello", position=4)]
    async with paired(tmp_path, monkeypatch) as p:
        made = await p.grant()
        snap = await p.call("session.snapshot", ref(made))
        assert snap["reads"]["people"] == [] and snap["turns"][0]["position"] == 4
        assert remote.check_snapshot(snap) is snap

        assert await p.call("session.seen", ref(made, seq=10**9)) == {}
        (reader,) = session_reads.owner_block(p.a.store, made.session_key)["people"]
        assert (reader["kind"], reader["seq"]) == ("peer", fake.cursor)  # capped
        await p.call("session.seen", ref(made, seq=2))
        assert p.a.store.grant_reads(made.session_key)[0]["seen"] == fake.cursor

        # The owner reads on: a held wait answers at once, and only to a caller that asked.
        tag = snap["reads"]["tag"]
        parked = asyncio.create_task(
            p.call("session.events", ref(made, after=fake.cursor, wait=20, reads=tag), timeout=30)
        )
        await asyncio.sleep(0.2)
        await asyncio.to_thread(session_reads.mark_owner, p.a.store, made.session_key, 4)
        page = await asyncio.wait_for(parked, 5)
        assert [(r["kind"], r["seq"]) for r in page["reads"]["people"]] == [("host", 4)]
        assert remote.check_events(page) is page
        old = await p.call("session.events", ref(made, after=fake.cursor))
        assert set(old) == {"link", "revision", "next_cursor", "events"}
        same = await p.call(
            "session.events", ref(made, after=fake.cursor, reads=page["reads"]["tag"])
        )
        assert "reads" not in same

        await asyncio.to_thread(grants.revoke, p.a.store, made.grant_id)
        assert await p.refused("session.seen", ref(made, seq=5)) == "no_grant"
        assert p.a.store.owner_read(made.grant_id) == (0, None)
        assert p.a.store.mark_peer_read(made.grant_id, 9) is False
        assert session_reads.owner_block(p.a.store, made.session_key) is None


def test_the_receiver_refuses_receipts_that_name_anybody_but_the_owner():
    host = {"id": "host", "kind": "host", "name": None, "seq": 4, "at": 1, "from": 1, "left": False}
    good = {"tag": "0" * 16, "people": [host], "more": 0}
    remote._owner_reads({"reads": good})
    remote._owner_reads({})  # an older owner
    for bad in (
        [],
        {**good, "tag": "x"},
        {**good, "more": 3},
        {**good, "extra": 1},
        {**good, "people": [host, host]},
        {**good, "people": [{**host, "kind": "visitor"}]},
        {**good, "people": [{**host, "name": "Alex"}]},
        {**good, "people": [{**host, "seq": -1}]},
        {**good, "people": [{**host, "at": 1.5}]},
    ):
        with pytest.raises(remote.Invalid):
            remote._owner_reads({"reads": bad})


@pytest.mark.anyio
async def test_a_store_that_cannot_be_read_never_takes_the_owners_view_down(
    env,  # noqa: F811
    fake,  # noqa: F811
    monkeypatch,
):
    def boom(*_a):
        raise shares.SharesUnavailable("gone")

    monkeypatch.setattr(session_reads, "owner_block", boom)
    async with env.client() as op:
        await op.post("/login", data={"username": "marcus", "password": "hunter2"})
        r = await op.get(f"/api/structured/sessions/{api_key()}")
        assert r.status_code == 200 and "reads" not in r.json()


def test_the_visitor_projection_carries_the_position_and_nothing_about_readers():
    turn = {**op_turn("hi", position=7), "turn_id": "t"}
    view = share_api.project({"turns": [turn]}, {}, share_api._Redactor([]), "s1")
    assert view["turns"][0]["position"] == 7 and "reads" not in view
    assert runtime._turn({**turn, "status": "completed", "turn_id": "t"})["position"] == 7
