"""A paired instance's own bots in a room hosted here (#2597, #2527 P4).

Alpha hosts the room; beta is the peer and owns the bot, which runs on beta (`room_bots`). Both
share one ``rooms.db`` in these tests (one ``AGENT_SESSIONS_HOME``): the host's tables
(``members``, ``dispatches``) and the owner's (``remote_bots``, ``remote_dispatches``) never
overlap. Contracts: `docs/invariants/rooms.md` (*A peer's own bots*) and the room rows of
`docs/invariants/federation.md`.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import uuid

import pytest

from agent_sessions import room_bots, rooms
from agent_sessions.federation import channel as ch
from agent_sessions.federation import grants, remote, room_remote, rooms_fed
from test_rooms import _before_v6
from test_rooms_federation import SECRET, _secrets, anyio_backend, invite, pair, session, wire

__all__ = ["_secrets", "anyio_backend", "session", "wire"]  # fixtures, used by name


async def _join(p, rid: str, nick: str = "scout", *, answers_to: str = rooms.EVERYONE) -> dict:
    """Beta adds its bot the way the operator route does: record, join on the host, bind."""
    assert await room_remote.refresh(p.b, p.a.peer_id)
    op = str(uuid.uuid4())
    bot = await asyncio.to_thread(
        lambda: room_bots.reserve(
            p.a.peer_id, rid, op=op, nick=nick, engine="claude-api", cwd="/tmp",
            answers_to=answers_to, specialist=None,
        )
    )  # fmt: skip
    out = await room_remote.write(
        p.b, p.a.peer_id, rid, "room.bot_join",
        {"client_key": room_bots.key_of(op), "nickname": nick, "answers_to": answers_to},
    )  # fmt: skip
    bot = await asyncio.to_thread(room_bots.joined, bot["id"], out["bot"])
    return await asyncio.to_thread(room_bots.bind, bot["id"], f"claude-api:{bot['id']}")


def _peer_bot(rid: str) -> dict:
    (m,) = [
        m for m in rooms.get(rid)["members"] if m["kind"] == rooms.PEER_BOT and m["left"] is None
    ]
    return m


def _live_peer_bots(rid: str) -> list[dict]:
    return [
        m for m in rooms.get(rid)["members"] if m["kind"] == rooms.PEER_BOT and m["left"] is None
    ]


async def _owner_pass(p) -> None:
    await room_bots.pass_once(p.b, force=True)


# ── the vertical slice ────────────────────────────────────────────────


@pytest.mark.anyio
async def test_join_addressed_turn_answer_leave(tmp_path, monkeypatch, session, wire):
    rid = rooms.create("Checkout")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        bot = await _join(p, rid)
        member = _peer_bot(rid)
        assert member["nickname"] == "scout" and member.get("session_key") is None
        # The host operator addresses it: the host's own dispatcher never submits it.
        rooms.post(rid, f"@scout check the cart, token {SECRET}")
        await rooms.pass_once()
        assert session.submits == []
        # The owner pulls it, freezes the turn and submits it in ITS session.
        await _owner_pass(p)
        ((key, op, text),) = session.submits
        assert key == bot["session_key"]
        assert "check the cart" in text and SECRET not in text
        assert "(person, the room's host)" in text
        # A message the host operator wrote is not this operator's: the turn is unattended.
        assert session.guards[-1].attended is False
        session.finish(key, op, "the cart is fine")
        await _owner_pass(p)  # observes the answer
        await _owner_pass(p)  # reports it
        page = rooms.page(rid)
        answer = page["messages"][-1]
        assert answer["author"] == member["id"] and answer["text"] == "the cart is fine"
        assert [d["state"] for d in page["dispatches"]] == ["answered"]
        # The owner's session never travels to the host.
        sent = b"".join(wire)
        for leak in (bot["session_key"], bot["id"], "/tmp"):
            assert leak.encode() not in sent, leak
        # Taken out on the owner: the host is told with the next pass.
        await asyncio.to_thread(room_bots.remove, bot["id"])
        await _owner_pass(p)
        assert _live_peer_bots(rid) == []


@pytest.mark.anyio
async def test_a_message_this_operator_wrote_is_an_attended_turn(tmp_path, monkeypatch, session):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        bot = await _join(p, rid)
        out = await room_remote.post(
            p.b, p.a.peer_id, rid, client_key=uuid.uuid4().hex, text="@scout go", to=[]
        )
        assert out["seq"] == 1
        await _owner_pass(p)
        ((key, _op, text),) = session.submits
        assert key == bot["session_key"] and "go" in text
        assert session.guards[-1].attended is True


@pytest.mark.anyio
async def test_only_me_answers_its_owner_and_nobody_else(tmp_path, monkeypatch, session):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid, answers_to=rooms.ONLY_ME)
        rooms.post(rid, "@scout from the host")  # a mention of it is plain text
        assert rooms.page(rid)["dispatches"] == []
        handle = rooms_fed.handle(rid, _peer_bot(rid)["id"])
        with pytest.raises(rooms.RoomError):
            rooms.post(rid, "picked", to=[handle])
        await room_remote.post(
            p.b, p.a.peer_id, rid, client_key=uuid.uuid4().hex, text="mine", to=[handle]
        )
        (d,) = rooms.page(rid)["dispatches"]
        assert d["target"] == _peer_bot(rid)["id"]


# ── the allowance ─────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_no_bots_by_default_and_lowering_only_refuses_new_ones(tmp_path, monkeypatch):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid)
        assert me["access"]["bots"] == 0
        with pytest.raises(remote.ReadError) as exc:
            await _join(p, rid)
        assert exc.value.code == "conflict"
        await asyncio.to_thread(rooms_fed.set_bots, p.a.store, rid, me["access"]["grant_id"], 1)
        await _join(p, rid, "first")
        await asyncio.to_thread(rooms_fed.set_bots, p.a.store, rid, me["access"]["grant_id"], 0)
        # The bot already in stays; a new one is refused.
        assert _peer_bot(rid)["nickname"] == "first"
        with pytest.raises(remote.ReadError) as exc:
            await _join(p, rid, "second")
        assert exc.value.code == "conflict"


def test_the_allowance_is_none_one_or_three():
    with pytest.raises(grants.GrantError):
        rooms_fed._bots(2)
    with pytest.raises(grants.GrantError):
        rooms_fed._bots(True)
    assert [rooms_fed._bots(n) for n in (0, 1, 3)] == [0, 1, 3]


# ── an older host ─────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_host_without_the_bot_verbs_is_asked_once_per_connection(monkeypatch):
    calls: list[str] = []

    class Channel:
        async def call(self, verb, *_a, **_k):
            calls.append(verb)
            raise ch.CallError("refused")

    class Fed:
        room_bots_unsupported: set = set()

        def channel_for(self, _pid):
            return Channel()

    class Row:
        revision = 1

    fed = Fed()
    fed.store = type("S", (), {"get_remote_room": staticmethod(lambda *_a: Row())})()
    monkeypatch.setattr(room_bots, "_rooms_with_bots", lambda: [("p" * 32, "r" * 32)])
    monkeypatch.setattr(room_bots, "_rows", lambda *_a, **_k: [])
    monkeypatch.setattr(room_bots, "bots_of", lambda *_a: [{"handle": "h" * 16, "synced": 1}])
    monkeypatch.setattr(room_bots, "_cursor", {}, raising=False)
    for _ in range(3):
        await room_bots.pass_once(fed, force=True)
    assert "p" * 32 in fed.room_bots_unsupported
    assert len(calls) <= 1  # one refusal, then nothing until a reconnect


# ── what fits on the wire ─────────────────────────────────────────────


@pytest.mark.parametrize("ch_text", ["a", "日", "😀", "\x01"])
def test_an_answer_is_cut_to_fit_one_request_and_says_so(ch_text):
    base = {"room_id": "r" * 32, "revision": 1, "dispatch": str(uuid.uuid4()),
            "client_key": "k" * 32, "tools": {"count": 3, "more": False}}  # fmt: skip
    long = ch_text * 40_000
    out = room_bots.fit_answer(base, long)
    info = {"verb": "room.bot_answer", "args": {**base, "text": out}}
    assert len(json.dumps(info, separators=(",", ":")).encode()) <= ch.OPEN_INFO_MAX
    assert out.endswith(room_bots.CUT_NOTE.format(n=len(long)))
    assert len(out) > 500  # a useful start survives even for 12-byte characters
    # One more character would not fit (the cut is the longest start).
    kept = len(out) - len(room_bots.CUT_NOTE.format(n=len(long)))
    bigger = {**info["args"], "text": long[: kept + 1] + room_bots.CUT_NOTE.format(n=len(long))}
    raw = json.dumps({"verb": "room.bot_answer", "args": bigger}, separators=(",", ":"))
    assert len(raw.encode()) > ch.OPEN_INFO_MAX
    # Short answers are sent as they are.
    assert room_bots.fit_answer(base, "fine") == "fine"


@pytest.mark.anyio
async def test_a_cut_answer_is_posted_and_a_resend_is_the_same_bytes(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout write a lot")
        await _owner_pass(p)
        ((key, op, _text),) = session.submits
        session.finish(key, op, "日本" * 20_000)
        await _owner_pass(p)
        await _owner_pass(p)
        answer = rooms.page(rid)["messages"][-1]
        assert answer["text"].startswith("日本") and "Cut to fit the room" in answer["text"]
        # The frozen text: what a re-send would carry.
        (row,) = room_bots._rows("SELECT posted, reported FROM remote_dispatches")
        assert row["posted"] == answer["text"] and row["reported"] == "answered"


@pytest.mark.anyio
async def test_an_addressing_message_over_the_budget_is_cut_and_the_bot_is_told(
    tmp_path, monkeypatch, session
):
    monkeypatch.setattr(rooms_fed, "BUDGET", 6 * 1024)
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout " + "😀" * 2000)
        await _owner_pass(p)
        ((_key, _op, text),) = session.submits
        assert "The host cut the last" in text and "characters to fit" in text


# ── ends ──────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_end_of_access_takes_the_bots_out_and_ends_what_waited(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid, bots=1)
        bot = await _join(p, rid)
        rooms.post(rid, "@scout wait for me")
        await asyncio.to_thread(rooms_fed.end, p.a.store, rid, me["access"]["grant_id"])
        assert _live_peer_bots(rid) == []
        # Never taken by the owner: never will be.
        (d,) = rooms.page(rid)["dispatches"]
        assert (d["state"], d["reason"]) == ("not_sent", "left")
        # The owner learns it with its next pass: nothing submitted, the bot is gone there too.
        await _owner_pass(p)
        assert session.submits == []
        assert (await asyncio.to_thread(room_bots.get, bot["id"]))["left"] is not None


@pytest.mark.anyio
async def test_a_turn_admitted_before_the_end_runs_and_its_answer_is_not_posted(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout start")
        await _owner_pass(p)  # taken and submitted on the owner
        await _owner_pass(p)  # reported `sent`
        ((key, op, _text),) = session.submits
        assert [d["state"] for d in rooms.page(rid)["dispatches"]] == ["sent"]
        await asyncio.to_thread(rooms_fed.end, p.a.store, rid, me["access"]["grant_id"])
        (d,) = rooms.page(rid)["dispatches"]
        assert (d["state"], d["reason"]) == ("failed", "the bot left the room")
        # The turn ends on the owner; its answer stays there, never in the room.
        session.finish(key, op, "too late")
        await _owner_pass(p)
        await _owner_pass(p)
        assert "too late" not in [m["text"] for m in rooms.page(rid)["messages"]]
        (row,) = room_bots._rows("SELECT state FROM remote_dispatches")
        assert row["state"] == "answered"


# ── the store ─────────────────────────────────────────────────────────


def test_rooms_store_5_migrates_to_6_in_place():
    rid = rooms.create("old")["id"]
    con = sqlite3.connect(rooms.db_path())
    _before_v6(con)
    con.execute("PRAGMA user_version=5")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    out = rooms.post(rid, "after the migration", client_key="k" * 10)
    assert out["message"]["seq"] == 1
    assert room_bots.bots_of("p" * 32, "r" * 32) == []


# ── recovery, row by row (the issue's table) ──────────────────────────


def _owner_rows() -> list[dict]:
    return room_bots._rows("SELECT * FROM remote_dispatches ORDER BY created")


@pytest.mark.anyio
async def test_stored_before_submit_is_submitted_once_after_a_stop(tmp_path, monkeypatch, session):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout one")
        real = room_bots._submit

        async def stop(_d):  # the owner stops between storing and submitting
            return None

        monkeypatch.setattr(room_bots, "_submit", stop)
        await _owner_pass(p)
        (row,) = _owner_rows()
        assert row["state"] == "pending" and row["text"]
        monkeypatch.setattr(room_bots, "_submit", real)
        room_bots._cursor.clear()  # a restart reads the host's list from the start
        await _owner_pass(p)
        await _owner_pass(p)
        assert len(session.submits) == 1 and len(_owner_rows()) == 1
        assert session.submits[0][1] == row["attempt"]


@pytest.mark.anyio
async def test_a_lost_submit_is_read_again_never_resubmitted_never_not_sent(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout one")
        session.answer = "lost"
        await _owner_pass(p)
        (row,) = _owner_rows()
        assert row["state"] in ("uncertain", "sent")  # read again, never "not sent"
        for _ in range(3):
            await _owner_pass(p)
        assert len(session.submits) == 1
        assert [d["state"] for d in rooms.page(rid)["dispatches"]] != ["not_sent"]
        ((key, op, _t),) = session.submits
        session.finish(key, op, "made it")
        await _owner_pass(p)
        await _owner_pass(p)
        assert rooms.page(rid)["messages"][-1]["text"] == "made it"
        assert len(session.submits) == 1


@pytest.mark.anyio
async def test_a_lost_answer_acknowledgement_resends_the_same_key_and_posts_nothing_new(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout one")
        await _owner_pass(p)
        ((key, op, _t),) = session.submits
        session.finish(key, op, "once")
        await _owner_pass(p)
        await _owner_pass(p)
        before = len(rooms.page(rid)["messages"])
        (row,) = _owner_rows()
        # The host stored it; the acknowledgement never arrived (and the owner restarted).
        con = sqlite3.connect(rooms.db_path())
        con.execute("UPDATE remote_dispatches SET reported = NULL")
        con.commit()
        con.close()
        room_bots._cursor.clear()
        await _owner_pass(p)
        assert len(rooms.page(rid)["messages"]) == before
        assert _owner_rows()[0]["reported"] == "answered"
        # The same key with another text is refused, never a second answer.
        with pytest.raises(remote.ReadError) as exc:
            await room_remote.write(
                p.b, p.a.peer_id, rid, "room.bot_answer",
                {"dispatch": row["dispatch"], "client_key": row["reply_key"], "text": "twice"},
            )  # fmt: skip
        assert exc.value.code == "key_reused"
        assert len(rooms.page(rid)["messages"]) == before


@pytest.mark.anyio
async def test_a_refused_turn_is_final_and_never_sent_again(tmp_path, monkeypatch, session):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout one")
        session.answer = "not_sent"
        await _owner_pass(p)
        await _owner_pass(p)
        (d,) = rooms.page(rid)["dispatches"]
        assert d["state"] == "not_sent"
        session.answer = "sent"
        await _owner_pass(p)
        assert len(session.submits) == 1
        with pytest.raises(rooms.RoomError):
            await rooms.send_again(rid, d["id"])


# ── bounds ────────────────────────────────────────────────────────────


async def _drain(p, session, rid: str, n: int, passes: int = 30) -> None:
    for _ in range(passes):
        await _owner_pass(p)
        for key, op, _t in session.submits:
            if session.turns[key][op]["state"] == "running":
                session.finish(key, op, f"re {op[:8]}")
        if sum(1 for d in rooms.page(rid)["dispatches"] if d["state"] == "answered") == n:
            return


@pytest.mark.anyio
async def test_a_backlog_over_one_page_is_read_in_order_without_a_gap(
    tmp_path, monkeypatch, session
):
    n = rooms.WORK_MAX + 12
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        for i in range(n):  # posted while the owner was away
            rooms.post(rid, f"@scout item {i:03d}")
        # One pass with room for all: two pages, in order.
        monkeypatch.setattr(room_bots, "PREFETCH_MAX", n + 10)
        await _owner_pass(p)
        texts = [t for _k, _o, t in session.submits]
        assert len(texts) == n
        order = [int(t.split("item ")[1][:3]) for t in texts]
        assert order == list(range(n))


@pytest.mark.anyio
async def test_the_owner_takes_at_most_its_prefetch_and_the_rest_later(
    tmp_path, monkeypatch, session
):
    n = room_bots.PREFETCH_MAX + 7
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        for i in range(n):
            rooms.post(rid, f"@scout item {i:03d}")
        await _owner_pass(p)
        assert len(session.submits) == room_bots.PREFETCH_MAX
        assert sum(1 for d in rooms.page(rid)["dispatches"] if d["state"] == "pending") >= 7
        await _drain(p, session, rid, n)
        assert len(session.submits) == n
        assert len({op for _k, op, _t in session.submits}) == n


@pytest.mark.anyio
async def test_lowering_the_allowance_keeps_a_late_answer(tmp_path, monkeypatch, session):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid, bots=1)
        bot = await _join(p, rid)
        rooms.post(rid, "@scout one")
        await _owner_pass(p)
        await asyncio.to_thread(rooms_fed.set_bots, p.a.store, rid, me["access"]["grant_id"], 0)
        ((key, op, _t),) = session.submits
        session.finish(key, op, "late but welcome")
        await _owner_pass(p)
        await _owner_pass(p)
        assert rooms.page(rid)["messages"][-1]["text"] == "late but welcome"
        # A removal still works under the lowered allowance.
        await asyncio.to_thread(room_bots.remove, bot["id"])
        await _owner_pass(p)
        assert _live_peer_bots(rid) == []


# ── fail closed, the driver, archive ──────────────────────────────────


@pytest.mark.anyio
async def test_redaction_unavailable_on_the_owner_posts_nothing_until_it_runs(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout one")
        await _owner_pass(p)
        ((key, op, _t),) = session.submits
        session.finish(key, op, f"the key is {SECRET}")
        real = room_bots._redact

        def broken(_text):
            raise RuntimeError("secret store unreadable")

        monkeypatch.setattr(room_bots, "_redact", broken)
        await _owner_pass(p)
        await _owner_pass(p)
        assert all(m["author"] != _peer_bot(rid)["id"] for m in rooms.page(rid)["messages"])
        assert "redaction could not run" in _owner_rows()[0]["reason"]
        monkeypatch.setattr(room_bots, "_redact", real)
        await _owner_pass(p)
        text = rooms.page(rid)["messages"][-1]["text"]
        assert SECRET not in text and "the key is" in text


@pytest.mark.anyio
async def test_redaction_unavailable_on_the_host_hands_out_no_turn(tmp_path, monkeypatch, session):
    from agent_sessions import template_secrets

    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout one")

        def unavailable():
            raise template_secrets.RedactionUnavailable("locked")

        monkeypatch.setattr(template_secrets, "redaction_values", unavailable)
        await _owner_pass(p)
        assert session.submits == [] and _owner_rows() == []


@pytest.mark.anyio
async def test_the_bots_session_is_driven_by_the_room_and_archiving_it_leaves(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        bot = await _join(p, rid)
        assert rooms.bot_room(bot["session_key"]) == rooms.remote_room_id(p.a.peer_id, rid)
        assert rooms.bot_rooms()[bot["session_key"]]["id"] == f"peer/{p.a.peer_id}/{rid}"
        # One room per session: it can't also join a room here.
        mid = rooms.reserve_bot(
            rid, op=str(uuid.uuid4()), nick="local", engine="claude-api", cwd="/tmp",
            answers_to=rooms.EVERYONE, specialist=None,
        )["id"]  # fmt: skip
        with pytest.raises(rooms.RoomError):
            rooms.bind_session(mid, bot["session_key"])
        rooms.session_archived(bot["session_key"])
        assert rooms.bot_room(bot["session_key"]) is None
        await _owner_pass(p)
        assert _live_peer_bots(rid) == []


# ── the operator routes ───────────────────────────────────────────────


@pytest.fixture
def client(auth_cfg):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    return TestClient(create_app(auth_cfg), base_url="https://your-domain.example")


def test_the_owner_bot_routes_need_a_login_and_csrf_and_check_shapes(client, auth_cfg):
    from test_rooms import _csrf, _login

    base = f"/api/federation/remote-rooms/{'a' * 32}/{'b' * 32}/bots"
    assert client.get(base).status_code == 401
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    body = {"operation_id": str(uuid.uuid4()), "nickname": "scout", "engine": "claude-api",
            "cwd": "/tmp", "answers_to": "everyone"}  # fmt: skip
    assert client.post(base, json=body).status_code == 403  # no CSRF
    assert client.patch(f"{base}/x", json={"answers_to": "everyone"}).status_code == 403
    assert client.delete(f"{base}/x").status_code == 403
    assert client.post(base, json={**body, "skip_approvals": True}, headers=h).status_code == 422
    # A room this instance was never invited into: one refusal, nothing recorded.
    r = client.post(base, json=body, headers=h)
    assert r.status_code == 404 and r.json()["code"] == "no_grant"
    assert room_bots.bots_of("a" * 32, "b" * 32) == []
    assert client.patch(f"{base}/x", json={"answers_to": "only_me"}, headers=h).status_code == 404
    assert client.patch(f"{base}/x", json={"nope": 1}, headers=h).status_code == 422


def test_the_host_sets_their_bots_with_a_login_csrf_and_a_known_grant(client, auth_cfg):
    from agent_sessions.federation import store
    from test_federation_grants import trusted
    from test_rooms import _csrf, _login

    st = store.Store()
    peer = trusted(st, "lab")
    rid = rooms.create("r")["id"]
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    offer = client.get(f"/api/rooms/{rid}/peers").json()
    assert offer["bots_choices"] == [0, 1, 3]
    r = client.post(f"/api/rooms/{rid}/peers", json={"peer_id": peer.peer_id, "bots": 2}, headers=h)
    assert r.status_code == 422
    member = client.post(
        f"/api/rooms/{rid}/peers", json={"peer_id": peer.peer_id, "bots": 1}, headers=h
    ).json()
    assert member["access"]["bots"] == 1
    url = f"/api/rooms/{rid}/peers/{member['access']['grant_id']}/bots"
    assert client.patch(url, json={"bots": 3}).status_code == 403
    assert client.patch(url, json={"bots": 3}, headers=h).json()["bots"] == 3
    assert client.patch(url, json={"bots": 2}, headers=h).status_code == 422
    other = f"/api/rooms/{rid}/peers/{'0' * 32}/bots"
    assert client.patch(other, json={"bots": 0}, headers=h).status_code == 404


# ── review 9688 ───────────────────────────────────────────────────────


def _third_party(p, rid: str) -> dict:
    """Another paired instance's operator in the same room (alpha's side only: it never calls)."""
    from test_federation_grants import trusted

    other = trusted(p.a.store, "Ilse's lab")
    return rooms_fed.invite(
        p.a.store, room_id=rid, peer_id=other.peer_id, expires_in=None, history=False
    )


@pytest.mark.anyio
async def test_a_request_from_someone_whose_access_ended_is_never_handed_out(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        ilse = await asyncio.to_thread(_third_party, p, rid)
        rooms.post(rid, "@scout from ilse", author=ilse["id"])
        # The grant ends in the federation store first; the rooms store has not caught up (a
        # crash between): the host's work boundary checks the author's grant itself.
        await asyncio.to_thread(p.a.store.revoke_room_grant, ilse["access"]["grant_id"])
        await _owner_pass(p)
        assert session.submits == [] and _owner_rows() == []
        # Then the member leaves: its request is withdrawn, never left pending.
        rooms.peers_left([ilse["access"]["grant_id"]])
        (d,) = rooms.page(rid)["dispatches"]
        assert (d["state"], d["reason"]) == ("not_sent", "the person who wrote it left")
        await _owner_pass(p)
        assert session.submits == []


@pytest.mark.anyio
async def test_narrowing_a_peer_bot_withdraws_what_others_asked_it(tmp_path, monkeypatch, session):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        bot = await _join(p, rid)
        rooms.post(rid, "@scout from the host")
        await room_remote.post(
            p.b, p.a.peer_id, rid, client_key=uuid.uuid4().hex, text="@scout mine", to=[]
        )
        await asyncio.to_thread(room_bots.set_answers, bot["id"], rooms.ONLY_ME)
        await _owner_pass(p)  # tells the host, then pulls
        await _owner_pass(p)
        texts = [t for _k, _o, t in session.submits]
        assert len(texts) == 1 and "mine" in texts[0]
        states = {d["reason"] for d in rooms.page(rid)["dispatches"] if d["state"] == "not_sent"}
        assert "this bot answers only its owner now" in states


@pytest.mark.anyio
async def test_a_late_answer_after_access_ended_is_reported_not_posted_on_the_owner(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("r")["id"]
    async with pair(tmp_path, monkeypatch) as p:
        me = await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout start")
        await _owner_pass(p)
        await _owner_pass(p)
        ((key, op, _t),) = session.submits
        await asyncio.to_thread(rooms_fed.end, p.a.store, rid, me["access"]["grant_id"])
        await _owner_pass(p)  # learns the end while the turn still runs
        session.finish(key, op, "too late")
        for _ in range(4):
            await _owner_pass(p)
        (row,) = _owner_rows()
        assert (row["state"], row["reported"]) == ("answered", "refused")
        assert row["reason"] == "not posted: your access to the room ended"
        assert "too late" not in [m["text"] for m in rooms.page(rid)["messages"]]


def test_the_room_bot_cap_counts_both_kinds_in_either_order():
    rid = rooms.create("r")["id"]
    peer = rooms.add_peer(rid, peer_id="p" * 32, grant_id="g" * 32, name="lab", history=False)
    rooms.add_peer_bot(
        rid, peer["id"], key=uuid.uuid4().hex, nick="theirs", answers_to=rooms.EVERYONE,
        allowed=3,
    )  # fmt: skip
    for i in range(rooms.BOTS_MAX - 1):
        rooms.reserve_bot(
            rid, op=str(uuid.uuid4()), nick=f"b{i}", engine="claude-api", cwd="/tmp",
            answers_to=rooms.EVERYONE, specialist=None,
        )  # fmt: skip
    with pytest.raises(rooms.RoomError):
        rooms.reserve_bot(
            rid, op=str(uuid.uuid4()), nick="one-too-many", engine="claude-api", cwd="/tmp",
            answers_to=rooms.EVERYONE, specialist=None,
        )  # fmt: skip
    with pytest.raises(rooms.RoomError):
        rooms.add_peer_bot(
            rid, peer["id"], key=uuid.uuid4().hex, nick="theirs2", answers_to=rooms.EVERYONE,
            allowed=3,
        )  # fmt: skip
