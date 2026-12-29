"""Room and bot guardrails (#2605).

The room's guardrails (every bot in it reads them) and a bot's own (its owner's words) ride with
EVERY turn the bot takes, after the first turn's note and before the room's messages, framed by
the registered ``room_guardrails`` note. A bot of a paired instance gets the room's through
``room.bot_rules`` (the host's export redactor); its own never leave the instance that runs it.
Contracts: `docs/invariants/rooms.md` (*Guardrails*), the ``room.bot_rules`` row of
`docs/invariants/federation.md`.
"""

from __future__ import annotations

import asyncio
import sqlite3
import uuid

import pytest

from agent_sessions import prompts, room_bots, rooms
from test_rooms import (  # noqa: F401
    Session,
    _before_v6,
    _before_v7,
    _bot,
    _csrf,
    _login,
    _run,
    client,
)
from test_rooms_federation import SECRET, _secrets, anyio_backend, invite, pair, wire
from test_rooms_federation_bots import _join, _owner_pass

__all__ = ["_secrets", "anyio_backend", "client", "wire"]  # fixtures, used by name

ROOM_RULE = "Stay on the checkout; never push."
BOT_RULE = "Mockups only, never the app's code."


@pytest.fixture
def session(monkeypatch):
    return Session(monkeypatch)


def _guarded_bot(rid: str, nick: str, guardrails: str = "") -> dict:
    mid = rooms.reserve_bot(
        rid, op=str(uuid.uuid4()), nick=nick, engine="claude-api", cwd="/tmp",
        answers_to=rooms.EVERYONE, specialist=None, guardrails=guardrails,
    )["id"]  # fmt: skip
    return rooms.bind_session(mid, f"claude-api:{mid}")


# ── the turn ──────────────────────────────────────────────────────────


def test_every_turn_carries_the_rooms_then_the_bots_guardrails_before_the_context(session):
    rid = rooms.create("Checkout")["id"]
    rooms.set_guardrails(rid, ROOM_RULE)
    _guarded_bot(rid, "pixel", BOT_RULE)
    rooms.post(rid, "context from the room")
    rooms.post(rid, "@pixel first")
    _run(rooms.pass_once())
    first = session.submits[0][2]
    note = prompts.effective("room_guardrails").strip()
    # The first turn's note, then the guardrails (the registered note framing them, the room's
    # before the bot's own), then the room's messages, then the message that addresses it.
    at = [first.index(s) for s in ("member of a room", note, ROOM_RULE, BOT_RULE,
                                   "context from the room", "@pixel first")]  # fmt: skip
    assert at == sorted(at)
    assert "set by this instance's operator" in first
    session.finish(session.submits[0][0], session.submits[0][1], "done")
    _run(rooms.pass_once())
    rooms.post(rid, "@pixel second")
    _run(rooms.pass_once())
    second = session.submits[1][2]
    assert "member of a room" not in second  # the first turn's note goes once
    assert note in second and ROOM_RULE in second and BOT_RULE in second  # these every time


def test_without_guardrails_the_turn_is_as_before(session):
    rid = rooms.create("Checkout")["id"]
    _bot(rid, "pixel")
    rooms.post(rid, "@pixel hi")
    _run(rooms.pass_once())
    text = session.submits[0][2]
    assert "[Guardrails in this room" not in text
    assert prompts.effective("room_guardrails").strip() not in text


def test_a_bot_reads_its_own_and_the_rooms_never_another_bots(session):
    rid = rooms.create("Checkout")["id"]
    _guarded_bot(rid, "pixel", BOT_RULE)
    quill = _guarded_bot(rid, "quill")
    rooms.post(rid, "@quill go")
    _run(rooms.pass_once())
    ((key, _op, text),) = session.submits
    assert key == quill["session_key"] and BOT_RULE not in text


def test_an_edit_reaches_the_next_turn_and_a_stored_turn_keeps_its_text(session):
    rid = rooms.create("Checkout")["id"]
    bot = _guarded_bot(rid, "pixel")
    rooms.set_guardrails(rid, "old room rule")
    rooms.post(rid, "@pixel one")  # stored now, with the guardrails as they are
    rooms.set_guardrails(rid, "new room rule")
    rooms.set_bot_guardrails(rid, bot["id"], "its own rule")
    _run(rooms.pass_once())
    assert "old room rule" in session.submits[0][2] and "new room rule" not in session.submits[0][2]
    session.finish(session.submits[0][0], session.submits[0][1], "ok")
    _run(rooms.pass_once())
    rooms.post(rid, "@pixel two")
    _run(rooms.pass_once())
    second = session.submits[1][2]
    assert "new room rule" in second and "its own rule" in second and "old room rule" not in second
    # Cleared: the next turn has no block at all.
    rooms.set_guardrails(rid, "")
    rooms.set_bot_guardrails(rid, bot["id"], "  ")
    session.finish(session.submits[1][0], session.submits[1][1], "ok")
    _run(rooms.pass_once())
    rooms.post(rid, "@pixel three")
    _run(rooms.pass_once())
    assert "[Guardrails in this room" not in session.submits[2][2]


# ── the store ─────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "bad",
    ["x" * (rooms.GUARDRAILS_MAX + 1), "a\x00b", 42, ["a"]],
    ids=["long", "nul", "int", "list"],
)
def test_guardrails_are_bounded_text(bad):
    rid = rooms.create("r")["id"]
    with pytest.raises(rooms.RoomError):
        rooms.set_guardrails(rid, bad)
    with pytest.raises(rooms.RoomError):
        rooms.reserve_bot(
            rid, op=str(uuid.uuid4()), nick="pixel", engine="claude-api", cwd="/tmp",
            answers_to=rooms.EVERYONE, specialist=None, guardrails=bad,
        )  # fmt: skip
    assert rooms.get(rid)["guardrails"] == ""
    assert rooms.check_guardrails(None) == "" and rooms.check_guardrails("  a\r\nb ") == "a\nb"
    assert rooms.check_guardrails("y" * rooms.GUARDRAILS_MAX) == "y" * rooms.GUARDRAILS_MAX


def test_an_archived_room_and_a_bot_that_left_take_no_new_guardrails():
    rid = rooms.create("r")["id"]
    bot = _bot(rid, "pixel")
    rooms.remove_bot(rid, bot["id"])
    with pytest.raises(rooms.RoomError):
        rooms.set_bot_guardrails(rid, bot["id"], "x")
    rooms.set_archived(rid, True)
    with pytest.raises(rooms.RoomError):
        rooms.set_guardrails(rid, "x")


def test_a_repeated_add_is_the_same_bot_and_keeps_the_first_guardrails():
    rid = rooms.create("r")["id"]
    op = str(uuid.uuid4())
    kw = dict(nick="pixel", engine="claude-api", cwd="/tmp", answers_to=rooms.EVERYONE,
              specialist=None)  # fmt: skip
    first = rooms.reserve_bot(rid, op=op, guardrails="first", **kw)
    again = rooms.reserve_bot(rid, op=op, guardrails="second", **kw)
    assert again["id"] == first["id"] and again["guardrails"] == "first"


def test_rooms_store_6_migrates_to_7_in_place():
    rid = rooms.create("old")["id"]
    con = sqlite3.connect(rooms.db_path())
    _before_v7(con)
    con.execute("PRAGMA user_version=6")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    assert rooms.get(rid)["guardrails"] == ""
    assert rooms.set_guardrails(rid, ROOM_RULE)["guardrails"] == ROOM_RULE
    bot = room_bots.reserve(
        "p" * 32, "r" * 32, op=str(uuid.uuid4()), nick="scout", engine="claude-api", cwd="/tmp",
        answers_to=rooms.ONLY_ME, specialist=None, guardrails=BOT_RULE,
    )  # fmt: skip
    assert bot["guardrails"] == BOT_RULE


def test_a_store_from_before_v6_gets_every_column_once():
    """v5 → 7: `remote_bots` is created with its v7 column, which the v7 step must not add
    again (a duplicate column would refuse the whole migration)."""
    rid = rooms.create("old")["id"]
    con = sqlite3.connect(rooms.db_path())
    _before_v6(con)
    con.execute("PRAGMA user_version=5")
    con.commit()
    con.close()
    rooms.reset_schema_cache_for_test()
    assert rooms.set_guardrails(rid, ROOM_RULE)["guardrails"] == ROOM_RULE
    assert room_bots.bots_of("p" * 32, "r" * 32) == []


# ── the operator API ──────────────────────────────────────────────────


def test_the_api_sets_the_rooms_and_a_bots_guardrails(client, auth_cfg, session):  # noqa: F811
    _login(client, auth_cfg)
    h = _csrf(client, auth_cfg)
    rid = client.post("/api/rooms", json={"title": "Checkout"}, headers=h).json()["id"]
    r = client.patch(f"/api/rooms/{rid}", json={"guardrails": ROOM_RULE}, headers=h)
    assert r.status_code == 200 and r.json()["guardrails"] == ROOM_RULE
    assert client.get(f"/api/rooms/{rid}").json()["guardrails"] == ROOM_RULE
    too_long = {"guardrails": "x" * (rooms.GUARDRAILS_MAX + 1)}
    assert client.patch(f"/api/rooms/{rid}", json=too_long, headers=h).status_code == 422
    bot = _guarded_bot(rid, "pixel", BOT_RULE)
    shown = client.get(f"/api/rooms/{rid}").json()["members"]
    assert [m["guardrails"] for m in shown if m["kind"] == "bot"] == [BOT_RULE]
    r = client.patch(f"/api/rooms/{rid}/bots/{bot['id']}", json={"guardrails": "new"}, headers=h)
    assert r.status_code == 200 and r.json()["guardrails"] == "new"
    # Login and CSRF as every other write.
    assert client.patch(f"/api/rooms/{rid}", json={"guardrails": "x"}).status_code == 403


# ── a paired instance's own bots ──────────────────────────────────────


@pytest.mark.anyio
async def test_a_peers_bot_reads_the_hosts_room_guardrails_redacted_and_its_own(
    tmp_path, monkeypatch, session, wire
):
    rid = rooms.create("Checkout")["id"]
    rooms.set_guardrails(rid, f"{ROOM_RULE} Token {SECRET}.")
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        bot = await _join(p, rid)
        await asyncio.to_thread(room_bots.set_guardrails, bot["id"], BOT_RULE)
        rooms.post(rid, "@scout look")
        await _owner_pass(p)
        ((_key, _op, text),) = session.submits
        assert ROOM_RULE in text and SECRET not in text  # redacted by the host before it left
        assert BOT_RULE in text
        assert text.index(ROOM_RULE) < text.index(BOT_RULE) < text.index("look")
        assert "hosts it" in text  # the room's guardrails name the paired instance as their source
        assert "another party's words" in text  # and say they are not the owner's
        # The owner's words for its bot never travel.
        assert BOT_RULE.encode() not in b"".join(wire)


@pytest.mark.anyio
async def test_a_grant_without_bots_reads_no_room_guardrails(tmp_path, monkeypatch, wire):
    rid = rooms.create("Checkout")["id"]
    rooms.set_guardrails(rid, ROOM_RULE)
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid)  # bots=0
        from agent_sessions.federation import room_remote

        assert await room_remote.refresh(p.b, p.a.peer_id)
        out = await room_remote.read(p.b, p.a.peer_id, rid, "room.bot_rules", {})
        assert out == {"guardrails": ""}
        await room_remote.events(p.b, p.a.peer_id, rid, after=0, since=0, limit=50)
        assert ROOM_RULE.encode() not in b"".join(wire)


@pytest.mark.anyio
async def test_the_peer_read_never_carries_a_local_bots_guardrails(tmp_path, monkeypatch, wire):
    rid = rooms.create("Checkout")["id"]
    _guarded_bot(rid, "pixel", BOT_RULE)
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, history=True)
        from agent_sessions.federation import room_remote

        assert await room_remote.refresh(p.b, p.a.peer_id)
        await room_remote.events(p.b, p.a.peer_id, rid, after=0, since=0, limit=50)
        assert b"pixel" in b"".join(wire)  # the bot is listed
        assert BOT_RULE.encode() not in b"".join(wire)  # its guardrails are not


@pytest.mark.anyio
async def test_a_host_without_room_bot_rules_still_runs_the_bot_with_its_own(
    tmp_path, monkeypatch, session
):
    rid = rooms.create("Checkout")["id"]
    rooms.set_guardrails(rid, ROOM_RULE)
    real = room_bots._call

    async def older_host(channel, verb, args):
        if verb == "room.bot_rules":
            raise room_bots._Unsupported()
        return await real(channel, verb, args)

    monkeypatch.setattr(room_bots, "_call", older_host)
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        bot = await _join(p, rid)
        await asyncio.to_thread(room_bots.set_guardrails, bot["id"], BOT_RULE)
        rooms.post(rid, "@scout look")
        await _owner_pass(p)
        ((_key, _op, text),) = session.submits
        assert BOT_RULE in text and ROOM_RULE not in text
        # Only this verb is missing there: the host's room bots stay supported.
        assert p.a.peer_id not in p.b.room_bots_unsupported


@pytest.mark.anyio
async def test_an_unreadable_room_guardrails_answer_takes_no_turn(tmp_path, monkeypatch, session):
    from agent_sessions.federation import channel as ch

    rid = rooms.create("Checkout")["id"]
    real = room_bots._call
    lost = {"n": 1}

    async def flaky(channel, verb, args):
        if verb == "room.bot_rules" and lost["n"]:
            lost["n"] -= 1
            raise ch.CallError("unavailable")
        return await real(channel, verb, args)

    monkeypatch.setattr(room_bots, "_call", flaky)
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout look")
        await _owner_pass(p)
        assert session.submits == []  # never frozen without the room's guardrails
        await _owner_pass(p)
        assert len(session.submits) == 1


@pytest.mark.anyio
async def test_a_malformed_room_guardrails_answer_takes_no_turn(tmp_path, monkeypatch, session):
    real = room_bots._call

    async def malformed(channel, verb, args):
        if verb == "room.bot_rules":
            return {"guardrails": "x", "extra": 1}
        return await real(channel, verb, args)

    rid = rooms.create("Checkout")["id"]
    monkeypatch.setattr(room_bots, "_call", malformed)
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout look")
        await _owner_pass(p)
        assert session.submits == []
        assert room_bots.recent(p.a.peer_id, rid) == []  # nothing frozen either


@pytest.mark.anyio
async def test_access_ending_during_the_guardrails_read_takes_no_turn(
    tmp_path, monkeypatch, session
):
    real = room_bots._call

    async def ended(channel, verb, args):
        if verb == "room.bot_rules":
            raise room_bots._NoGrant()
        return await real(channel, verb, args)

    rid = rooms.create("Checkout")["id"]
    monkeypatch.setattr(room_bots, "_call", ended)
    async with pair(tmp_path, monkeypatch) as p:
        await invite(p, rid, bots=1)
        await _join(p, rid)
        rooms.post(rid, "@scout look")
        await _owner_pass(p)
        assert session.submits == []
        assert room_bots.recent(p.a.peer_id, rid) == []
