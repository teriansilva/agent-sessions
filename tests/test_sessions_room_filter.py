"""Room bots in the session list (#2527): a bot is an ordinary session row that carries its room,
its specialist and its runtime; `room=` / `specialist=` / `runtime=` filter the full scoped set
before paging; the three facets are computed before the filters; `q` finds a bot by nickname;
an unreadable room store is said, never read as "in no room".

The bots here are the `fake_jsonl` fixture's terminal sessions bound to a room member by key: the
list only asks the store which session key is a bot, whatever its agent."""

from __future__ import annotations

import uuid

import pytest
from fastapi.testclient import TestClient

from agent_sessions import rooms
from agent_sessions.main import create_app

_U1 = "11111111-1111-1111-1111-111111111111"
_U2 = "22222222-2222-2222-2222-222222222222"
_SPEC = {"id": "sp_design", "version": 3, "title": "Designer"}


@pytest.fixture
def c(auth_cfg, fake_jsonl):
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    r = client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert r.status_code == 303
    return client


def _bot(rid: str, nick: str, key: str, specialist: dict | None = None) -> None:
    mid = rooms.reserve_bot(
        rid, op=str(uuid.uuid4()), nick=nick, engine="claude", cwd="/tmp",
        answers_to=rooms.EVERYONE, specialist=specialist,
    )["id"]  # fmt: skip
    rooms.bind_session(mid, key)


@pytest.fixture
def two_rooms(c):
    a = rooms.create("Landing page")["id"]
    b = rooms.create("Billing")["id"]
    _bot(a, "pixel", f"claude:{_U1}", _SPEC)
    _bot(b, "quill", f"claude:{_U2}")
    return a, b


def _uuids(d: dict) -> set[str]:
    return {s["uuid"] for s in d["sessions"]}


def test_no_room_store_is_every_session_in_no_room_and_no_store_is_created(c):
    d = c.get("/api/sessions?limit=50").json()
    assert d["total"] == 4
    assert {s["room"] for s in d["sessions"]} == {None}
    assert {s["specialist"] for s in d["sessions"]} == {None}
    assert d["facets"]["rooms"] == [] and d["facets"]["specialists"] == []
    assert not rooms.db_path().exists(), "a list read must never create the room store"


def test_a_bot_row_carries_its_room_specialist_runtime_and_driver(c, two_rooms):
    a, _b = two_rooms
    d = c.get("/api/sessions?limit=50").json()
    row = next(s for s in d["sessions"] if s["uuid"] == _U1)
    assert row["room"] == {"id": a, "title": "Landing page", "nickname": "pixel"}
    assert row["specialist"] == {"id": "sp_design", "title": "Designer"}
    assert row["runtime"] == "pty"
    assert row["driver"] == {"who": "room"}
    other = next(s for s in d["sessions"] if s["uuid"] == _U2)
    assert other["specialist"] is None and other["room"]["nickname"] == "quill"
    # The pane's single read is the list's row.
    one = c.get(f"/api/sessions/claude:{_U1}").json()
    assert one["room"] == row["room"] and one["specialist"] == row["specialist"]


def test_room_filter_is_an_id_any_or_none(c, two_rooms):
    a, _b = two_rooms
    assert _uuids(c.get(f"/api/sessions?limit=50&room={a}").json()) == {_U1}
    assert _uuids(c.get("/api/sessions?limit=50&room=any").json()) == {_U1, _U2}
    none = c.get("/api/sessions?limit=50&room=none").json()
    assert none["total"] == 2 and not _uuids(none) & {_U1, _U2}
    assert c.get("/api/sessions?limit=50&room=nosuchroom").json()["total"] == 0


def test_specialist_and_runtime_filters(c, two_rooms):
    assert _uuids(c.get("/api/sessions?limit=50&specialist=sp_design").json()) == {_U1}
    assert c.get("/api/sessions?limit=50&runtime=pty").json()["total"] == 4
    assert c.get("/api/sessions?limit=50&runtime=api").json()["total"] == 0
    assert c.get("/api/sessions?limit=50&runtime=other").status_code == 422
    # The filters AND with each other.
    assert c.get("/api/sessions?limit=50&room=any&specialist=sp_design").json()["total"] == 1


def test_facets_are_computed_before_the_filters(c, two_rooms):
    a, b = two_rooms
    whole = c.get("/api/sessions?limit=50").json()["facets"]
    assert whole["rooms"] == [
        {"id": b, "title": "Billing", "count": 1},
        {"id": a, "title": "Landing page", "count": 1},
    ]
    assert whole["specialists"] == [{"id": "sp_design", "title": "Designer", "count": 1}]
    assert whole["runtimes"] == {"pty": 4}
    for query in (f"room={a}", "room=none", "specialist=sp_design", "runtime=api", "q=pixel"):
        f = c.get(f"/api/sessions?limit=50&{query}").json()["facets"]
        assert (f["rooms"], f["specialists"], f["runtimes"]) == (
            whole["rooms"],
            whole["specialists"],
            whole["runtimes"],
        ), query


def test_the_filter_runs_before_paging(c, two_rooms):
    first = c.get("/api/sessions?limit=1&room=any").json()
    assert first["total"] == 2 and len(first["sessions"]) == 1 and first["next_offset"] == 1
    second = c.get("/api/sessions?limit=1&offset=1&room=any").json()
    assert _uuids(first) | _uuids(second) == {_U1, _U2}
    assert second["next_offset"] is None


def test_q_finds_a_bot_by_its_nickname_and_its_room(c, two_rooms):
    assert _uuids(c.get("/api/sessions?limit=50&q=pixel").json()) == {_U1}
    assert _uuids(c.get("/api/sessions?limit=50&q=billing").json()) >= {_U2}


def test_a_bot_that_left_or_an_archived_room_is_no_longer_stamped(c, two_rooms):
    a, b = two_rooms
    rooms.session_archived(f"claude:{_U1}")
    rooms.set_archived(b, True)
    d = c.get("/api/sessions?limit=50").json()
    assert {s["room"] for s in d["sessions"]} == {None}
    assert d["facets"]["rooms"] == []
    assert c.get(f"/api/sessions?limit=50&room={a}").json()["total"] == 0
    # An archived room still owns its bot (a mission cannot take it meanwhile); a bot that left
    # is an ordinary session again.
    by = {s["uuid"]: s["driver"]["who"] for s in d["sessions"]}
    assert (by[_U2], by[_U1]) == ("room", "commander")


def test_an_unreadable_room_store_is_unknown_not_no_room(c, two_rooms, monkeypatch):
    def boom():
        raise OSError("disk")

    monkeypatch.setattr(rooms, "bot_rooms", boom)
    d = c.get("/api/sessions?limit=50").json()
    assert d["total"] == 4
    assert all("room" not in s and "specialist" not in s for s in d["sessions"])
    assert "rooms" not in d["facets"] and "specialists" not in d["facets"]
    assert d["facets"]["runtimes"] == {"pty": 4}
    for query in ("room=none", "room=any", "specialist=sp_design"):
        out = c.get(f"/api/sessions?limit=50&{query}").json()
        assert out["room_filter_unavailable"] is True and out["sessions"] == [], query
    # Runtime does not depend on the room store.
    assert c.get("/api/sessions?limit=50&runtime=pty").json()["total"] == 4


# ── the list's default: a room's bots are the room's (#2598 follow-up) ────────────────────────


def test_hide_leaves_out_the_bots_of_open_rooms_and_a_room_pick_still_finds_them(c, two_rooms):
    a, _b = two_rooms
    d = c.get("/api/sessions?limit=50&room=hide").json()
    assert _U1 not in _uuids(d) and _U2 not in _uuids(d) and d["total"] == 2
    # The facets still offer the rooms (computed before the filters): picking one shows its bots.
    assert {r["id"] for r in d["facets"]["rooms"]} == set(two_rooms)
    assert _uuids(c.get(f"/api/sessions?limit=50&room={a}").json()) == {_U1}


def test_hide_shows_a_bot_again_once_it_left_or_its_room_is_archived(c, two_rooms):
    a, b = two_rooms
    (mid,) = [m["id"] for m in rooms.get(a)["members"] if m["kind"] == rooms.BOT]
    rooms.remove_bot(a, mid)
    rooms.set_archived(b, True)
    assert {_U1, _U2} <= _uuids(c.get("/api/sessions?limit=50&room=hide").json())


def test_hide_fails_open_when_the_room_store_is_unreadable(c, two_rooms, monkeypatch):
    def boom():
        raise OSError("disk")

    monkeypatch.setattr(rooms, "bot_rooms", boom)
    d = c.get("/api/sessions?limit=50&room=hide").json()
    assert d["total"] == 4 and "room_filter_unavailable" not in d
