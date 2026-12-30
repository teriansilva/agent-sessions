"""Rooms over federation (#2594, #2527 P3): a paired instance's operator as a room member.

Alpha hosts the room; beta is the peer (`test_federation_sharing.paired`: two real services
joined in memory). Contracts: `docs/invariants/rooms.md` (*People on paired instances*) and the
room rows of `docs/invariants/federation.md`.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
import threading
import time
import uuid

import pytest

from agent_sessions import rooms, template_secrets
from agent_sessions.federation import channel as ch
from agent_sessions.federation import fence, remote, room_remote, rooms_fed, store
from agent_sessions.homefree import mux as hf_mux
from test_federation_grants import trusted
from test_federation_sharing import paired
from test_rooms import Session, _before_v5, _bot

SECRET = "s3cr3t-Value-0123456789abcdef"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def session(monkeypatch):
    return Session(monkeypatch)


@pytest.fixture
def wire(monkeypatch):
    """Every answer body a channel wrote, as bytes."""
    bodies: list[bytes] = []
    real = hf_mux.Stream.write

    async def write(self, data):
        bodies.append(bytes(data))
        return await real(self, data)

    monkeypatch.setattr(hf_mux.Stream, "write", write)
    return bodies


@pytest.fixture(autouse=True)
def _secrets(monkeypatch):
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: [SECRET])


@contextlib.asynccontextmanager
async def pair(tmp_path, monkeypatch):
    """`paired`, with the app's own store (a bot turn's admission reads it) = alpha's."""
    async with paired(tmp_path, monkeypatch) as p:
        monkeypatch.setenv("AGENT_SESSIONS_FEDERATION_DIR", str(p.a.store.directory))
        yield p


async def invite(p, rid: str, *, history: bool = False, expires_in=None, bots: int = 0) -> dict:
    return await asyncio.to_thread(
        rooms_fed.invite,
        p.a.store,
        room_id=rid,
        peer_id=p.b.peer_id,
        expires_in=expires_in,
        history=history,
        bots=bots,
    )


def ref(rid: str, member: dict, **extra) -> dict:
    return {"room_id": rid, "revision": member["access"]["revision"], **extra}


def key() -> str:
    return uuid.uuid4().hex


# ── the store ─────────────────────────────────────────────────────────


def test_schema_14_adds_room_grants_that_a_peer_revoke_ends_in_the_same_transaction(tmp_path):
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    g = st.create_room_grant(room_id="a" * 32, peer_id=peer.peer_id, expires_at=time.time() + 60)
    with pytest.raises(store.Conflict):
        st.create_room_grant(room_id="a" * 32, peer_id=peer.peer_id, expires_at=time.time() + 60)
    st.swap_remote_rooms(
        peer.peer_id,
        [{"room_id": "b" * 32, "title": "t", "nick": "n", "expires_at": time.time() + 60,
          "revision": 1}],
    )  # fmt: skip
    assert st.list_remote_rooms()
    st.revoke(peer.peer_id)
    assert st.get_room_grant(g.grant_id).state == "revoked"
    assert st.get_room_grant(g.grant_id).end_reason == "peer_revoked"
    assert st.list_remote_rooms() == []
    events = [e["event"] for e in st.room_grant_events(g.grant_id)]
    assert events == ["granted", "peer_revoked"]
    con = sqlite3.connect(st.db_path)
    with pytest.raises(sqlite3.DatabaseError):
        con.execute("DELETE FROM room_grant_events")


def test_rooms_store_4_migrates_to_5_in_place():
    rid = rooms.create("old")["id"]
    con = sqlite3.connect(rooms.db_path())
    _before_v5(con)
    con.execute("PRAGMA user_version=4")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    out = rooms.post(rid, "after the migration", client_key="k" * 10)
    assert out["message"]["seq"] == 1
    assert rooms.peer_read(rid, read_from=1)["mark"] == 0


# ── pairing, invite and the list ──────────────────────────────────────


@pytest.mark.anyio
async def test_pairing_alone_gives_nothing(tmp_path, monkeypatch):
    rid = rooms.create("private")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        assert await p.call("room.list") == {"rooms": []}
        assert await p.refused("room.events", {"room_id": rid, "revision": 1}) == "no_grant"
        args = {"room_id": rid, "revision": 1, "client_key": key(), "text": "hi"}
        assert await p.refused("room.post", args) == "no_grant"
        assert rooms.page(rid)["messages"] == []


@pytest.mark.anyio
async def test_a_peer_reads_from_its_invite_on_redacted_and_never_learns_a_session(
    tmp_path, monkeypatch, session, wire
):
    rid = rooms.create("Checkout")["id"]
    pixel = _bot(rid, "pixel")
    quiet = _bot(rid, "quill", answers_to=rooms.ONLY_ME)
    rooms.post(rid, "before the invite")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        assert me["kind"] == rooms.PEER and me["read_from"] == 2
        rooms.post(rid, f"the token is {SECRET} @pixel")
        (listed,) = (await p.call("room.list"))["rooms"]
        assert listed["room_id"] == rid and listed["title"] == "Checkout"
        assert listed["nick"] == me["nickname"] and listed["read_from"] == 2
        got = await p.call("room.events", ref(rid, me))
        assert [m["seq"] for m in got["messages"]] == [2]
        (msg,) = got["messages"]
        assert SECRET not in msg["text"] and "[secret]" in msg["text"]
        assert msg["author"] == {"kind": "host", "name": None, "mine": False}
        bots = {m["name"]: m for m in got["members"] if m["kind"] == "bot"}
        assert bots["pixel"]["answers_everyone"] and not bots["quill"]["answers_everyone"]
        assert msg["to"] == [bots["pixel"]["handle"]]
        (d,) = got["dispatches"]
        assert d["bot"] == bots["pixel"]["handle"] and d["state"] == "queued"
        sent = b"".join(wire)
        for leak in (pixel["session_key"], quiet["session_key"], pixel["id"], "/tmp", SECRET):
            assert leak.encode() not in sent, leak
        assert b"before the invite" not in sent
        # The history page stops at read_from as well.
        older = await p.call("room.history", ref(rid, me, before=2))
        assert older["messages"] == [] and older["more_before"] is False


@pytest.mark.anyio
async def test_sharing_the_earlier_messages_reads_from_the_first(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    rooms.post(rid, "one")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid, history=True)
        got = await p.call("room.events", ref(rid, me))
        assert [m["text"] for m in got["messages"]] == ["one"]


# ── posting ───────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_peer_addresses_only_the_bots_that_answer_everyone(tmp_path, monkeypatch, session):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    _bot(rid, "quill", answers_to=rooms.ONLY_ME)
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        members = (await p.call("room.events", ref(rid, me)))["members"]
        h = {m["name"]: m["handle"] for m in members if m["kind"] == "bot"}
        # Picked in To: refused, nothing stored.
        args = ref(rid, me, client_key=key(), text="hi", to=[h["quill"]])
        assert await p.refused("room.post", args) == "conflict"
        assert rooms.page(rid)["messages"] == []
        # Mentioned: plain text.
        out = await p.call("room.post", ref(rid, me, client_key=key(), text="@quill @pixel go"))
        page = rooms.page(rid)
        (d,) = page["dispatches"]
        assert out["seq"] == 1 and d["target"] != h["quill"]
        stored = page["messages"][0]
        assert stored["author"] == me["id"]
        # The turn names the paired instance.
        await rooms.pass_once()
        (_key, _op, text) = session.submits[0]
        assert "(a person on a paired instance) addresses you (@pixel)" in text


@pytest.mark.anyio
async def test_a_guest_can_read_a_room_larger_than_its_build_lists(tmp_path, monkeypatch):
    """A guest's build refuses a whole page over 200 members or 50 addressed bots (`room_remote`).
    The host sends no more: the guest, the host and the bots the page is about come first."""
    rid = rooms.create("r")["id"]
    ids = [_bot(rid, f"b{i}")["id"] for i in range(230)]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)  # joins last, after every bot
        rooms.post(rid, "to the last ones", to=ids[-60:])
        got = await p.call("room.events", ref(rid, me, after=0))
        page = room_remote.clean_events({k: v for k, v in got.items() if k != "expires_at"})
        assert len(page["members"]) == rooms_fed.MEMBERS_SHOWN
        assert len(page["messages"][0]["to"]) == rooms_fed.TO_SHOWN
        kinds = [m["kind"] for m in page["members"]]
        assert "host" in kinds and any(m.get("mine") for m in page["members"])
        assert {f"b{i}" for i in range(170, 230)} <= {m.get("name") for m in page["members"]}
        # A bot that is not listed is still addressed by its name.
        unlisted = next(f"b{i}" for i in range(230)
                        if f"b{i}" not in {m.get("name") for m in page["members"]})  # fmt: skip
        await p.call("room.post", ref(rid, me, client_key=key(), text=f"@{unlisted} go"))
        (d,) = [d for d in rooms.page(rid)["dispatches"] if d["seq"] == 2]
        assert d["target"] == ids[int(unlisted[1:])]


@pytest.mark.anyio
async def test_a_turn_a_peer_asked_for_is_unattended_and_consented_for_a_skipping_session(
    tmp_path, monkeypatch, session
):
    # A person on a paired instance is not the operator (`attended`), but the operator let this
    # bot answer everyone: a session that skips permission prompts takes the turn.
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        await p.call("room.post", ref(rid, me, client_key=key(), text="@pixel from the peer"))
        rooms.post(rid, "@pixel from the operator")
        await rooms.pass_once()
        attended = {
            ("peer" if "from the peer" in text else "operator"): (
                guard.attended,
                guard.consented_bypass,
            )
            for (_key, _op, text), guard in zip(session.submits, session.guards, strict=True)
        }
        assert attended == {"peer": (False, True), "operator": (True, False)}
        # A row that isn't there, or a store that can't be read, is not the operator's.
        assert rooms._operator_wrote("no-such-dispatch") is False
        did = next(d["id"] for d in rooms.page(rid)["dispatches"])
        monkeypatch.setattr(rooms, "_read", lambda: (_ for _ in ()).throw(rooms.RoomError("x")))
        assert rooms._operator_wrote(did) is False and rooms._peer_wrote(did) is False


@pytest.mark.anyio
async def test_a_message_key_stores_once_and_is_bound_to_its_text(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        k = key()
        first = await p.call("room.post", ref(rid, me, client_key=k, text="once"))
        again = await p.call("room.post", ref(rid, me, client_key=k, text="once"))
        assert first == again and len(rooms.page(rid)["messages"]) == 1
        assert await p.refused("room.post", ref(rid, me, client_key=k, text="other")) == (
            "key_reused"
        )
        assert await p.call("room.post_status", ref(rid, me, client_key=k)) == {
            "known": True,
            "seq": first["seq"],
        }
        assert await p.call("room.post_status", ref(rid, me, client_key=key())) == {
            "known": False,
            "seq": None,
        }


# ── one refusal code, every end ───────────────────────────────────────


@pytest.mark.anyio
async def test_every_ended_or_wrong_grant_is_the_same_refusal(tmp_path, monkeypatch, wire):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        good = ref(rid, me)
        assert await p.refused("room.events", {**good, "revision": 2}) == "no_grant"
        st = p.a.store
        await asyncio.to_thread(rooms_fed.end, st, rid, me["access"]["grant_id"])
        assert await p.refused("room.events", good) == "no_grant"
        assert rooms.get(rid)["members"][-1]["left"] is not None
        # Invited again, then the room is archived: refused, and its grant ended.
        me = await invite(p, rid)
        rooms.set_archived(rid, True)
        assert await p.refused("room.events", ref(rid, me)) == "no_grant"
        await asyncio.to_thread(rooms_fed.end_for_room, st, rid)
        assert st.get_room_grant(me["access"]["grant_id"]).end_reason == "room_ended"


@pytest.mark.anyio
async def test_an_expired_grant_refuses_at_use_on_the_hosts_clock(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid, expires_in=60)
        monkeypatch.setattr(rooms_fed, "_clock", lambda: time.time() + 120)
        assert await p.refused("room.events", ref(rid, me)) == "no_grant"


@pytest.mark.anyio
async def test_leave_ends_the_grant_and_a_repeat_is_refused(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        assert await p.call("room.leave", ref(rid, me)) == {"left": True}
        assert await p.refused("room.leave", ref(rid, me)) == "no_grant"
        grant = p.a.store.get_room_grant(me["access"]["grant_id"])
        assert grant.state == "left" and grant.end_reason == "left"
        assert rooms.get(rid)["members"][-1]["left"] is not None


# ── ordering across the two stores ────────────────────────────────────


def _hold(directory, grant_id: str, release: threading.Event, held: threading.Event) -> None:
    with fence.hold(directory, [grant_id], timeout=5):
        held.set()
        release.wait(10)


@pytest.mark.anyio
async def test_a_revoke_parked_behind_a_post_lands_after_it(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        gid = me["access"]["grant_id"]
        release, held = threading.Event(), threading.Event()
        holder = threading.Thread(target=_hold, args=(p.a.store.directory, gid, release, held))
        holder.start()
        held.wait(5)
        ended = asyncio.create_task(asyncio.to_thread(rooms_fed.end, p.a.store, rid, gid))
        await asyncio.sleep(0.3)
        assert not ended.done()  # parked on the fence
        assert p.a.store.get_room_grant(gid).state == "live"
        release.set()
        await ended
        holder.join()
        assert p.a.store.get_room_grant(gid).state == "revoked"
        # A post after the end is refused and stores nothing.
        args = ref(rid, me, client_key=key(), text="late")
        assert await p.refused("room.post", args) == "no_grant"
        assert rooms.page(rid)["messages"] == []


@pytest.mark.anyio
async def test_a_turn_a_peer_asked_for_is_not_sent_once_its_access_ended(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        await p.call("room.post", ref(rid, me, client_key=key(), text="@pixel hi"))
        (d,) = rooms.page(rid)["dispatches"]
        did = d["id"]
        assert rooms.admits(did) == (True, "")
        rooms.set_answers_to(rid, rooms.get(rid)["members"][1]["id"], rooms.ONLY_ME)
        assert rooms.admits(did)[0] is False
        rooms.set_answers_to(rid, rooms.get(rid)["members"][1]["id"], rooms.EVERYONE)
        # Expired on the host's clock: the member row still stands, the grant check alone refuses.
        real = rooms_fed._clock
        monkeypatch.setattr(rooms_fed, "_clock", lambda: real() + 40 * rooms_fed.DAY)
        assert rooms.admits(did) == (False, "the paired instance's access to this room ended")
        monkeypatch.setattr(rooms_fed, "_clock", real)
        assert rooms.admits(did) == (True, "")
        await asyncio.to_thread(rooms_fed.end, p.a.store, rid, me["access"]["grant_id"])
        ok, why = rooms.admits(did)
        assert not ok and ("access" in why or "left the room" in why)
        assert rooms._author_access(did)[1] == me["access"]["grant_id"]


def test_an_invite_whose_member_step_fails_leaves_no_live_grant(tmp_path, monkeypatch):
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    rid = rooms.create("r")["id"]

    def boom(*_a, **_k):
        raise rooms.RoomError("disk full", status=503)

    monkeypatch.setattr(rooms, "add_peer", boom)
    with pytest.raises(rooms.RoomError):
        rooms_fed.invite(st, room_id=rid, peer_id=peer.peer_id, expires_in=None, history=False)
    assert st.live_room_grants() == []


# ── cursors and the budget ────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_dispatch_that_settles_after_its_message_reaches_the_peer_by_since(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        rooms.post(rid, "@pixel go")
        first = await p.call("room.events", ref(rid, me))
        assert [d["state"] for d in first["dispatches"]] == ["queued"]
        await rooms.pass_once()  # submitted: working
        poll = await p.call(
            "room.events", ref(rid, me, after=first["next_after"], since=first["next_since"])
        )
        assert poll["messages"] == [] and [d["state"] for d in poll["dispatches"]] == ["working"]
        idle = await p.call(
            "room.events", ref(rid, me, after=poll["next_after"], since=poll["next_since"])
        )
        assert idle["dispatches"] == []


@pytest.mark.anyio
async def test_a_page_the_projection_withholds_still_moves_the_cursor(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        rooms.post(rid, "broken")
        con = sqlite3.connect(rooms.db_path())
        con.execute("UPDATE messages SET attachments = '{not json' WHERE room = ?", (rid,))
        con.commit()
        con.close()
        got = await p.call("room.events", ref(rid, me, after=0))
        assert got["messages"] == [] and got["withheld"] == 1 and got["next_after"] == 1
        rooms.post(rid, "fine")
        nxt = await p.call("room.events", ref(rid, me, after=got["next_after"]))
        assert [m["text"] for m in nxt["messages"]] == ["fine"]


@pytest.mark.anyio
async def test_a_long_room_is_read_whole_once_within_the_answer_budget(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        texts = [f"{i:03d} " + "x" * 30_000 for i in range(20)]
        for t in texts:
            rooms.post(rid, t)
        seen, after = [], 0
        for _ in range(40):
            got = await p.call("room.events", ref(rid, me, after=after, limit=100))
            assert rooms_fed.wire_size(got) <= rooms_fed.BUDGET
            seen += [m["text"] for m in got["messages"]]
            after = got["next_after"]
            if not got["more"]:
                break
        assert seen == texts


@pytest.mark.anyio
async def test_redaction_unavailable_sends_nothing(tmp_path, monkeypatch, wire):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        rooms.post(rid, "hello there")

        def boom():
            raise template_secrets.RedactionUnavailable("store unreadable")

        monkeypatch.setattr(template_secrets, "redaction_values", boom)
        assert await p.refused("room.events", ref(rid, me)) == "unavailable"
        assert b"hello there" not in b"".join(wire)


# ── the receiving side ────────────────────────────────────────────────


@pytest.mark.anyio
async def test_the_receiver_lists_reads_posts_and_leaves_through_the_host(tmp_path, monkeypatch):
    rid = rooms.create("Shared")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid)
        assert await room_remote.refresh(p.b, p.a.peer_id)
        (row,) = await asyncio.to_thread(room_remote.listing, p.b)
        assert row["room_id"] == rid and row["title"] == "Shared" and row["connected"]
        k = key()
        out = await room_remote.post(p.b, p.a.peer_id, rid, client_key=k, text="from beta", to=[])
        assert out["seq"] == 1
        assert await room_remote.post_status(p.b, p.a.peer_id, rid, k) == {"known": True, "seq": 1}
        got = await room_remote.events(p.b, p.a.peer_id, rid, after=None, since=None, limit=50)
        (m,) = got["messages"]
        assert m["text"] == "from beta" and m["author"]["mine"] is True
        assert await room_remote.leave(p.b, p.a.peer_id, rid) == {"left": True}
        assert await asyncio.to_thread(room_remote.listing, p.b) == []


@pytest.mark.anyio
async def test_concurrent_identical_polls_share_one_call(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid)
        assert await room_remote.refresh(p.b, p.a.peer_id)
        channel = p.b.channel_for(p.a.peer_id)
        calls = []
        real = channel.call

        async def counting(verb, args=None, **kw):
            if verb == "room.events":
                calls.append(args)
                await asyncio.sleep(0.2)
            return await real(verb, args, **kw)

        monkeypatch.setattr(channel, "call", counting)
        both = await asyncio.gather(
            *(
                room_remote.events(p.b, p.a.peer_id, rid, after=0, since=0, limit=50)
                for _ in range(5)
            )
        )
        assert len(calls) == 1 and all(b == both[0] for b in both)
        assert p.b.room_reads.in_flight() == 0


def test_the_receiver_refuses_a_malformed_host_answer():
    good = {
        "title": "t", "read_from": 1, "last_seq": 1, "messages": [], "withheld": 0,
        "dispatches": [], "members": [], "next_after": 1, "more": False, "next_since": 0,
        "more_dispatches": False,
    }  # fmt: skip
    assert room_remote.clean_events(good)["title"] == "t"
    for bad in (
        {**good, "extra": 1},
        {**good, "messages": [{"seq": 1, "ts": 1.0, "author": {"kind": "admin"}, "text": "x"}]},
        {**good, "members": [{"handle": "../etc", "kind": "bot"}]},
        {**good, "dispatches": [{"seq": 1, "bot": "a" * 16, "state": "hacked", "mark": 1}]},
    ):
        with pytest.raises(room_remote.Invalid):
            room_remote.clean_events(bad)


def test_an_old_peer_is_asked_for_its_rooms_once_per_connection():
    class Fed:
        def __init__(self):
            self.rooms_unsupported: set = set()
            self.room_list_epochs: dict = {}

        def channel_for(self, _pid):
            return self

        async def call(self, *_a, **_k):
            raise ch.CallError("refused")

    class Peer:
        peer_id, name, trusted = "p" * 32, "Office box", True

    fed = Fed()
    fed.store = type("S", (), {"list_peers": staticmethod(lambda: [Peer()])})()
    assert asyncio.run(room_remote.refresh(fed, "p" * 32)) is False
    assert "p" * 32 in fed.rooms_unsupported
    # The Rooms list says so, by the name this instance gave it.
    assert room_remote.unsupported(fed) == [{"peer_id": "p" * 32, "peer_name": "Office box"}]


def test_posting_text_is_bounded_on_the_host():
    args = {"room_id": "a" * 32, "revision": 1, "client_key": "k" * 10}
    with pytest.raises(ch.BadArgs):
        rooms_fed.post_args({**args, "text": "x" * (rooms_fed.TEXT_MAX_CHARS + 1)})
    with pytest.raises(ch.BadArgs):
        rooms_fed.post_args({**args, "text": "hi", "to": ["not-a-handle"]})
    assert json.dumps(rooms_fed.post_args({**args, "text": "hi"}))


def _stale(fed, peer_id: str, room_id: str) -> None:
    """The receiver's list row names a revision the host no longer has."""
    con = sqlite3.connect(fed.store.db_path)
    con.execute(
        "UPDATE remote_rooms SET revision = 99 WHERE peer_id = ? AND room_id = ?",
        (peer_id, room_id),
    )
    con.commit()
    con.close()


def _counting(monkeypatch, channel) -> list[str]:
    verbs: list[str] = []
    real = channel.call

    async def call(verb, args=None, **kw):
        verbs.append(verb)
        return await real(verb, args, **kw)

    monkeypatch.setattr(channel, "call", call)
    return verbs


@pytest.mark.anyio
async def test_a_refused_read_is_re_resolved_once_and_a_refused_write_is_sent_once(
    tmp_path, monkeypatch
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid)
        assert await room_remote.refresh(p.b, p.a.peer_id)
        verbs = _counting(monkeypatch, p.b.channel_for(p.a.peer_id))
        # A read: refused for the stale revision, the list read again, the read made once more.
        _stale(p.b, p.a.peer_id, rid)
        got = await room_remote.events(p.b, p.a.peer_id, rid, after=None, since=None, limit=50)
        assert got["title"] == "r"
        # (the service's own once-a-minute list refresh may run alongside: order, not count)
        reads = [i for i, v in enumerate(verbs) if v == "room.events"]
        assert len(reads) == 2 and "room.list" in verbs[reads[0] : reads[1]]
        # A write: refused once, never sent again; nothing stored on the host.
        verbs.clear()
        _stale(p.b, p.a.peer_id, rid)
        with pytest.raises(remote.ReadError) as err:
            await room_remote.post(p.b, p.a.peer_id, rid, client_key=key(), text="x", to=[])
        assert err.value.code == "no_grant"
        assert verbs.count("room.post") == 1
        assert rooms.page(rid)["messages"] == []


@pytest.mark.anyio
async def test_a_write_whose_answer_is_lost_is_peer_lost_and_not_sent_again(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid)
        assert await room_remote.refresh(p.b, p.a.peer_id)
        channel = p.b.channel_for(p.a.peer_id)
        sent: list[dict] = []
        real = channel.call

        async def lost(verb, args=None, **kw):
            if verb == "room.post":
                sent.append(args)
                await real(verb, args, **kw)  # it arrives; the answer does not come back
                raise ch.CallError("closed", dispatched=True)
            return await real(verb, args, **kw)

        monkeypatch.setattr(channel, "call", lost)
        k = key()
        with pytest.raises(remote.ReadError) as err:
            await room_remote.post(p.b, p.a.peer_id, rid, client_key=k, text="maybe", to=[])
        assert err.value.code == remote.PEER_LOST
        assert len(sent) == 1
        monkeypatch.setattr(channel, "call", real)
        assert await room_remote.post_status(p.b, p.a.peer_id, rid, k) == {"known": True, "seq": 1}


# ── the operator routes ───────────────────────────────────────────────


@pytest.fixture
def client(auth_cfg):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    return TestClient(create_app(auth_cfg), base_url="https://your-domain.example")


def test_the_host_routes_need_a_login_csrf_and_the_origin_and_end_what_they_invite(
    client, auth_cfg
):
    from test_rooms import _csrf, _login

    st = store.Store()
    peer = trusted(st, "Stephan's lab")
    rid = rooms.create("Checkout")["id"]
    peers = f"/api/rooms/{rid}/peers"
    assert client.get(peers).status_code == 401
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    offer = client.get(peers).json()
    assert offer["peers"] == [{"peer_id": peer.peer_id, "name": "Stephan's lab", "in_room": False}]
    body = {"peer_id": peer.peer_id}
    assert client.post(peers, json=body).status_code == 403  # no CSRF
    assert (
        client.post(peers, json=body, headers={**h, "Origin": "https://evil.example"}).status_code
        == 403
    )
    assert client.post(peers, json={**body, "extra": 1}, headers=h).status_code == 422
    assert client.post(peers, json={**body, "history": "yes"}, headers=h).status_code == 422
    assert client.post(peers, json={"peer_id": "f" * 32}, headers=h).status_code == 404
    r = client.post(peers, json=body, headers=h)
    assert r.status_code == 201
    member = r.json()
    assert member["kind"] == "peer" and member["access"]["state"] == "live"
    assert client.post(peers, json=body, headers=h).status_code == 409  # one live grant
    room = client.get(f"/api/rooms/{rid}").json()
    (shown,) = [m for m in room["members"] if m["kind"] == "peer"]
    assert shown["peer_name"] == "Stephan's lab" and shown["access"]["state"] == "live"
    grant_id = member["access"]["grant_id"]
    end = f"{peers}/{grant_id}/end"
    assert client.post(end).status_code == 403
    assert client.post(end, headers=h).json()["state"] == "revoked"
    assert client.post(f"{peers}/{'0' * 32}/end", headers=h).status_code == 404
    # Archiving the room ends a grant made since.
    grant_id = client.post(peers, json=body, headers=h).json()["access"]["grant_id"]
    client.patch(f"/api/rooms/{rid}", json={"archived": True}, headers=h)
    assert st.get_room_grant(grant_id).end_reason == "room_ended"
    assert client.post(peers, json=body, headers=h).status_code == 409  # archived


def test_the_receiving_routes_need_a_login_and_csrf_and_check_shapes(client, auth_cfg):
    from test_rooms import _csrf, _login

    base = f"/api/federation/remote-rooms/{'a' * 32}/{'b' * 32}"
    assert client.get("/api/federation/remote-rooms").status_code == 401
    assert client.get(f"{base}/events").status_code == 401
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    listed = client.get("/api/federation/remote-rooms").json()
    assert listed == {"rooms": [], "unsupported": []}
    msg = {"client_key": key(), "text": "hi"}
    assert client.post(f"{base}/messages", json=msg).status_code == 403
    assert client.post(f"{base}/leave").status_code == 403
    assert (
        client.post(f"{base}/messages", json={**msg, "client_key": "x"}, headers=h).status_code
        == 422
    )
    assert (
        client.post(f"{base}/messages", json={**msg, "to": ["nope"]}, headers=h).status_code == 422
    )
    assert client.post(f"{base}/messages", json={**msg, "extra": 1}, headers=h).status_code == 422
    assert client.get(f"{base}/events?after=x").status_code == 422
    # A room this instance was never invited into: one refusal, nothing sent anywhere.
    r = client.get(f"{base}/events")
    assert r.status_code == 404 and r.json()["code"] == "no_grant"
    r = client.post(f"{base}/messages", json=msg, headers=h)
    assert r.status_code == 404 and r.json()["code"] == "no_grant"


# ── review 9682 ───────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_the_final_check_wants_the_same_grant_not_a_new_one_at_the_same_revision(
    tmp_path, monkeypatch
):
    """An end and a re-invite between the two checks: the new grant is live at revision 1 too,
    but the answer was built for the old member's `read_from`, so it is refused."""
    rid = rooms.create("r")["id"]
    rooms.post(rid, "before")
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)  # reads from 2
        real = rooms_fed._events

        def build_then_swap(room_id, member, args):
            result = real(room_id, member, args)
            rooms_fed.end(p.a.store, rid, me["access"]["grant_id"])
            again = rooms_fed.invite(
                p.a.store, room_id=rid, peer_id=p.b.peer_id, expires_in=None, history=True
            )
            assert again["access"]["revision"] == me["access"]["revision"]
            return result

        monkeypatch.setattr(rooms_fed, "_events", build_then_swap)
        assert await p.refused("room.events", ref(rid, me)) == "no_grant"


def test_only_me_commits_inside_the_bots_session_fence_and_withdraws_only_when_narrowing(
    session, monkeypatch
):
    from agent_sessions import session_input

    rid = rooms.create("r")["id"]
    pixel = _bot(rid, "pixel")
    seen: list[tuple[str, bool]] = []
    real = session_input.session_claim

    @contextlib.contextmanager
    def claim(key):
        with real(key) as withdraw:
            called = []

            def recorded():
                called.append(True)
                withdraw()

            yield recorded
            seen.append((key, bool(called)))

    monkeypatch.setattr(session_input, "session_claim", claim)
    rooms.set_answers_to(rid, pixel["id"], rooms.ONLY_ME)
    rooms.set_answers_to(rid, pixel["id"], rooms.ONLY_ME)  # no change
    rooms.set_answers_to(rid, pixel["id"], rooms.EVERYONE)  # widening
    assert seen == [
        (pixel["session_key"], True),
        (pixel["session_key"], False),
        (pixel["session_key"], False),
    ]


def test_a_dispatch_change_between_the_rows_and_the_counter_is_not_skipped(session, monkeypatch):
    rid = rooms.create("r")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel go")
    (d,) = rooms.page(rid)["dispatches"]
    mark = rooms.peer_read(rid, read_from=1)["mark"]
    real = rooms._connect

    class Racing:
        """A connection whose counter read follows a write by another writer."""

        def __init__(self, con):
            self._con, self._done = con, False

        def execute(self, sql, *a):
            if sql.startswith("SELECT n FROM change_seq") and not self._done:
                self._done = True
                other = sqlite3.connect(rooms.db_path(), isolation_level=None)
                other.execute("UPDATE dispatches SET state = ? WHERE id = ?", (rooms.SENT, d["id"]))
                other.close()
            return self._con.execute(sql, *a)

        def __getattr__(self, name):
            return getattr(self._con, name)

    monkeypatch.setattr(rooms, "_connect", lambda: Racing(real()))
    got = rooms.peer_read(rid, read_from=1, since=mark)
    monkeypatch.setattr(rooms, "_connect", real)
    assert got["dispatches"] == [] and got["mark"] == mark  # one snapshot: the counter as read
    (later,) = rooms.peer_read(rid, read_from=1, since=got["mark"])["dispatches"]
    assert later["state"] == rooms.SENT


@pytest.mark.anyio
async def test_a_list_read_before_a_leave_never_brings_the_room_back(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid)
        assert await room_remote.refresh(p.b, p.a.peer_id)
        channel = p.b.channel_for(p.a.peer_id)
        real = channel.call
        held, release = asyncio.Event(), asyncio.Event()

        async def slow_list(verb, args=None, **kw):
            answer = await real(verb, args, **kw)
            if verb == "room.list":
                held.set()
                await release.wait()  # the list, read before the leave, is still on its way
            return answer

        monkeypatch.setattr(channel, "call", slow_list)
        stale = asyncio.create_task(room_remote.refresh(p.b, p.a.peer_id))
        await held.wait()
        monkeypatch.setattr(channel, "call", real)
        assert await room_remote.leave(p.b, p.a.peer_id, rid) == {"left": True}
        release.set()
        assert await stale is False
        assert await asyncio.to_thread(room_remote.listing, p.b) == []


@pytest.mark.anyio
async def test_a_malformed_status_or_number_is_a_bad_answer_never_a_crash(tmp_path, monkeypatch):
    with pytest.raises(room_remote.Invalid):
        room_remote.clean_entry(
            {"room_id": "a" * 32, "title": "t", "nick": "n", "read_from": 1,
             "expires_at": 10**400, "revision": 1}
        )  # fmt: skip
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid)
        assert await room_remote.refresh(p.b, p.a.peer_id)

        async def known_without_seq(*_a, **_k):
            return {"known": True}

        monkeypatch.setattr(room_remote, "read", known_without_seq)
        with pytest.raises(remote.ReadError) as err:
            await room_remote.post_status(p.b, p.a.peer_id, rid, key())
        assert err.value.code == "bad_answer"
