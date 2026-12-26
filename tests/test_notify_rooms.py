"""A notify route to a Matrix ROOM (#2627 part 2): copies where other people read them.

The operator approved exactly this audience in their own comment on #2627: a Matrix room with
other members, picked per connection. These tests pin the fence around that grant: off by
default, on only with the member count the Commander was shown, Matrix only, a copy that is
smaller than a private one, a re-check before every send, and no copy that was claimed or
composed for one audience ever leaving for another.

The harness (fake Telegram and Matrix, the real ledger and stores) is `test_notify_routes`'s.
"""

# ruff: noqa: F811 — `prov` is the imported fixture and every test's argument
from __future__ import annotations

import asyncio
import json

import pytest

from agent_sessions import notify_routes
from agent_sessions.connectors import candidates, service, store
from test_hq_dispatch import announce_automation, announce_needs_you
from test_notify_routes import (
    BOT,
    DM,
    EVE,
    ME,
    MX_ORIGIN,
    MX_TOKEN,
    _settings,
    close_needs_you,
    only,
    pass_,
    prov,  # noqa: F401 — the providers fixture
    run,
    tg_route,
)

ROOM = DM  # the fake homeserver's one room; who is in it is what makes it a room
CREW = [BOT, ME, EVE]


def _inst(iid: str) -> dict:
    return next(i for i in store.read()["instances"] if i["id"] == iid)


def turn_on(iid: str, audience: str = "room", confirm: int | None = None, **kw) -> dict:
    """What the route handler does: check the body, pin from a fresh read, save."""
    s = _settings(ROOM, audience=audience, confirm_members=confirm, **kw)
    inst = _inst(iid)
    ident = run(service.notify_identity(inst, ROOM, s["audience"], s["confirm_members"]))
    return store.set_notify(iid, s, generation=inst["generation"], identity=ident)


def matrix(prov, members=CREW) -> str:
    """A tested Matrix connector with the room saved as a recipient; notify is still off."""
    prov.members = list(members)
    inst = store.add("matrix")
    store.patch(inst["id"], {"origin": MX_ORIGIN, "token": MX_TOKEN})
    assert run(service.run_test(inst["id"]))["status"] == "ok"
    run(candidates.list_candidates(inst["id"]))
    store.set_recipients(inst["id"], [ROOM], candidates.snapshot(inst["id"]))
    return inst["id"]


def room_route(prov, members=CREW, **kw) -> str:
    iid = matrix(prov, members)
    turn_on(iid, "room", len(members), **kw)
    return iid


# ---- off by default, and on only with what the Commander confirmed ------------------------------


def test_a_room_is_never_the_default_and_a_private_route_still_refuses_one(prov):
    iid = matrix(prov)
    with pytest.raises(store.Refused) as e:
        turn_on(iid, "private")
    assert "This room has 3 people" in str(e.value) and e.value.code == "not_private"
    assert not _inst(iid)["enabled"].get("notify")
    # A body without the two room fields is a private route, as every body was.
    assert _settings(ROOM)["audience"] == "private"
    prov.members = [BOT, ME]
    turn_on(iid, "private")
    inst = _inst(iid)
    assert "audience" not in inst["notify"] and store.notify_audience(inst) == "private"
    assert service.catalog()["instances"][0]["notify"]["audience"] == "private"


@pytest.mark.parametrize("confirm", [None, 2, 4])
def test_a_room_goes_on_only_with_the_member_count_that_was_shown(confirm, prov):
    iid = matrix(prov)
    with pytest.raises(store.Refused) as e:
        turn_on(iid, "room", confirm)
    assert e.value.code == "members_changed" and "3 people in it now" in str(e.value)
    assert not _inst(iid)["enabled"].get("notify") and "notify" not in _inst(iid)


def test_a_confirmed_room_is_recorded_as_a_room(prov):
    iid = room_route(prov)
    n = _inst(iid)["notify"]
    assert n["audience"] == "room" and n["include_line"] is False
    assert n["identity"] == {"id": ROOM, "label": "Marcus", "member": ""}
    view = service.catalog()["instances"][0]["notify"]
    assert view["enabled"] is True and view["audience"] == "room"


@pytest.mark.parametrize(
    ("change", "words"),
    [
        ({"encrypted": True}, "encrypted"),
        ({"members_status": 403}, "couldn't check who is in that room"),
        ({"members": None}, "couldn't check who is in that room"),
        ({"members": [ME, EVE, "@x:example.org"]}, "The bot isn't in that room"),
    ],
)
def test_a_room_that_cannot_be_read_or_is_encrypted_is_refused(change, words, prov):
    iid = matrix(prov)
    for k, v in change.items():
        setattr(prov, k, v)
    with pytest.raises(store.Refused) as e:
        turn_on(iid, "room", 3)
    assert words in str(e.value) and not _inst(iid)["enabled"].get("notify")


# ---- the grant is Matrix rooms, and nothing wider -----------------------------------------------


def test_telegram_and_mail_are_refused_at_the_read_and_under_the_lock(prov):
    iid = tg_route()
    inst = _inst(iid)
    # A group is not even a destination a route may use; a private chat is, but never as a room.
    for dest, words in (("-1009", "private chat"), ("42", "Matrix room only")):
        with pytest.raises(store.Refused) as e:
            run(service.notify_identity(inst, dest, "room", 5))
        assert e.value.code == "not_private" and words in str(e.value)
        # Even with a pin that claims to be a room's: the store's own check refuses the adapter.
        forged = {"id": dest, "label": "Release crew", "member": "", "audience": "room"}
        s = {**_settings(dest), "audience": "room", "confirm_members": 5}
        with pytest.raises(store.Refused) as e:
            store.set_notify(iid, s, generation=inst["generation"], identity=forged)
        assert e.value.code == "not_private" and words in str(e.value)
    assert store.notify_audience(_inst(iid)) == "private"
    assert _inst(iid)["notify"]["destination"] == "42"
    assert not store.room_audience_ok({"manifest_id": "smtp"}, {"kind": store.EMAIL_KIND})
    assert not store.room_audience_ok(inst, {"kind": "group"})
    assert not store.room_audience_ok(inst, {"kind": "room"})  # a room, but not Matrix's


def test_a_pin_made_for_one_audience_never_switches_on_the_other(prov):
    iid = matrix(prov, [BOT, ME])
    inst = _inst(iid)
    private_pin = run(service.notify_identity(inst, ROOM))
    room = _settings(ROOM, audience="room", confirm_members=2)
    with pytest.raises(store.Refused) as e:
        store.set_notify(iid, room, generation=inst["generation"], identity=private_pin)
    assert e.value.code == "identity_unchecked"
    room_pin = run(service.notify_identity(inst, ROOM, "room", 2))
    with pytest.raises(store.Refused) as e:
        store.set_notify(iid, _settings(ROOM), generation=inst["generation"], identity=room_pin)
    assert e.value.code == "identity_unchecked" and not _inst(iid)["enabled"].get("notify")


@pytest.mark.parametrize(
    "patch",
    [
        {"audience": "channel", "confirm_members": 3},
        {"audience": "room", "confirm_members": 0},
        {"audience": "room", "confirm_members": True},
        {"audience": "room", "confirm_members": "3"},
        {"audience": "room", "confirm_members": 3, "include_line": True},
    ],
)
def test_the_room_fields_of_the_body_are_checked(patch):
    with pytest.raises(store.Refused) as e:
        _settings(ROOM, **patch)
    assert e.value.code == "bad_audience"


def test_a_lone_room_field_is_not_a_body():
    with pytest.raises(store.Refused) as e:
        _settings(ROOM, audience="room")
    assert e.value.code == "bad_body"


@pytest.mark.parametrize(
    "damage",
    [{"audience": "everyone"}, {"audience": "private"}, {"include_line": True}],
)
def test_a_hand_edited_room_block_is_unreadable_not_obeyed(damage, prov):
    room_route(prov)
    path = store.store_path()
    doc = json.loads(path.read_text())
    doc["instances"][0]["notify"].update(damage)
    path.write_text(json.dumps(doc))
    with pytest.raises(store.StoreUnreadable):
        store.read()


# ---- what a room copy carries -------------------------------------------------------------------


def test_a_room_copy_holds_the_label_the_source_and_the_link_only(prov, monkeypatch):
    iid = room_route(prov)
    announce_needs_you(monkeypatch, title="the session's secret title", project="payroll")
    announce_automation(rid="r1", name="nightly docs", reason="the agent's own words")
    pass_()
    body = "\n".join(s["body"] for s in prov.sends())
    assert "Asks you a question · Session" in body and "Automation failed" in body
    assert "https://battlelab.example/" in body
    for never in ("secret title", "payroll", "the agent's own words", "nightly docs", "HQ ("):
        assert never not in body
    rows = notify_routes.deliveries(iid)
    assert rows and all(r["audience"] == "room" for r in rows)
    assert all(d["audience"] == "room" for d in notify_routes.read_strict()["deliveries"].values())


def test_hqs_line_is_never_read_for_a_room_even_if_the_switch_were_stored(prov, monkeypatch):
    room_route(prov)
    announce_automation(rid="r2")
    read = []
    monkeypatch.setattr(notify_routes, "_hq_lines", lambda *a: read.append(a) or [("HQ", "x", "b")])
    real = store.read

    def with_line():
        doc = real()
        for i in doc["instances"]:
            i["notify"]["include_line"] = True  # what the shape check refuses, forced here
        return doc

    monkeypatch.setattr(store, "read", with_line)
    pass_()
    (sent,) = prov.sends()
    assert read == [] and "HQ (" not in sent["body"]


def test_a_private_route_says_nothing_about_an_audience(prov, monkeypatch):
    iid = matrix(prov, [BOT, ME])
    turn_on(iid, "private")
    announce_automation(rid="r3")
    pass_()
    assert len(prov.sends()) == 1 and "audience" not in only()
    assert "audience" not in notify_routes.deliveries(iid)[0]


# ---- before every send --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("change", "state", "sends"),
    [
        ({"members": [BOT, ME, EVE, "@new:example.org"]}, "delivered_final", 1),  # someone joined
        ({"members": [BOT, EVE]}, "delivered_final", 1),  # someone left
        ({"encrypted": True}, "failed", 0),
        ({"members": [ME, EVE]}, "failed", 0),  # the bot is no longer in it
        ({"members_status": 403}, "held_unknown", 0),
        ({"members": None}, "held_unknown", 0),
    ],
)
def test_the_room_is_read_again_before_every_send(change, state, sends, prov):
    room_route(prov)
    for k, v in change.items():
        setattr(prov, k, v)
    announce_automation(rid="r4")
    pass_()
    assert len(prov.sends()) == sends and only()["state"] == state
    if state == "failed":
        assert only()["code"] == "destination_changed"


def test_a_room_copy_is_marked_resolved_by_an_edit(prov, monkeypatch):
    room_route(prov)
    announce_needs_you(monkeypatch)
    pass_()
    close_needs_you(monkeypatch)
    pass_()
    (edit,) = prov.edits()
    assert edit["m.new_content"]["body"].startswith("BattleLab · ✓ resolved")
    assert only()["state"] == "retracted" and only()["audience"] == "room"


# ---- a copy never leaves for an audience it was not made for ------------------------------------


@pytest.mark.parametrize(("first", "then"), [("private", "room"), ("room", "private")])
def test_an_audience_switched_after_the_claim_sends_nothing(first, then, prov, monkeypatch):
    iid = matrix(prov, [BOT, ME])
    turn_on(iid, first, 2)
    announce_automation(rid="r5")

    async def switch():
        await asyncio.to_thread(turn_on, iid, then, 2)

    monkeypatch.setattr(notify_routes, "_HOOK_BEFORE_SEND", switch)
    pass_()
    assert store.notify_audience(_inst(iid)) == then and store.notify_on(_inst(iid))
    assert prov.sends() == []
    assert only()["state"] == "failed" and only()["code"] == "destination_changed"


def test_a_claim_made_for_another_audience_is_dropped_before_composing(prov, monkeypatch):
    iid = matrix(prov, [BOT, ME])
    turn_on(iid, "private")
    announce_automation(rid="r6")
    real = notify_routes._deliver

    async def deliver(rb, now, *rest):
        await asyncio.to_thread(turn_on, iid, "room", 2)
        return await real(rb, now, *rest)

    monkeypatch.setattr(notify_routes, "_deliver", deliver)
    pass_()
    assert prov.sends() == [] and only()["code"] == "destination_changed"
    assert "audience" not in only()  # it was claimed as a private copy


def test_a_room_hears_nothing_from_before_it_was_confirmed(prov, monkeypatch):
    iid = matrix(prov, [BOT, ME])
    turn_on(iid, "private", window_s=600)
    announce_automation(rid="r7")
    pass_()  # joined a bundle that is still open
    assert prov.sends() == [] and notify_routes.read_strict()["deliveries"] == {}
    prov.members = CREW
    turn_on(iid, "room", 3, window_s=600)
    pass_(700)  # the bundle seals and is decided under the room route
    assert prov.sends() == []
    assert only()["state"] == "failed" and only()["code"] == "destination_changed"
    assert only()["audience"] == "room"
    announce_automation(rid="r8")  # after the confirmation: this one is the room's
    pass_(2)
    pass_(1400)
    assert len(prov.sends()) == 1


def _held(prov, monkeypatch) -> str:
    """A room copy that could not be sent: the members could not be read, so it is held."""
    iid = room_route(prov)
    announce_automation(rid="r20")
    prov.members_status = 403
    pass_()
    assert prov.sends() == [] and only()["state"] == "held_unknown"
    prov.members_status = 200
    return iid


def test_a_held_room_copy_is_sent_when_the_confirmation_has_not_changed(prov, monkeypatch):
    _held(prov, monkeypatch)
    pass_(5)
    assert len(prov.sends()) == 1 and only()["state"] == "delivered_final"


@pytest.mark.parametrize("via", ["off and on", "only me and back"])
def test_a_held_room_copy_never_survives_a_fresh_confirmation(via, prov, monkeypatch):
    iid = _held(prov, monkeypatch)
    since = _inst(iid)["notify"]["since"]
    if via == "off and on":
        store.set_notify(iid, {**_settings(ROOM), "enabled": False}, generation=0, identity=None)
    else:
        prov.members = [BOT, ME]
        turn_on(iid, "private")
        prov.members = CREW
    turn_on(iid, "room", 3)
    n = _inst(iid)["notify"]
    assert n["since"] > since and n["audience"] == "room" and store.notify_on(_inst(iid))
    pass_(5)
    pass_(10)
    assert prov.sends() == []  # the event is from before this confirmation
    assert only()["state"] == "failed" and only()["code"] == "destination_changed"
    announce_automation(rid="r21")  # what happens after it is the room's
    pass_(15)
    assert len(prov.sends()) == 1


def test_a_room_confirmed_again_while_a_copy_is_leaving_stops_that_copy(prov, monkeypatch):
    iid = room_route(prov)
    announce_automation(rid="r22")

    def again():
        store.set_notify(iid, {**_settings(ROOM), "enabled": False}, generation=0, identity=None)
        turn_on(iid, "room", 3)

    async def reconfirm():
        await asyncio.to_thread(again)

    monkeypatch.setattr(notify_routes, "_HOOK_BEFORE_SEND", reconfirm)
    pass_()
    assert store.notify_on(_inst(iid)) and store.notify_audience(_inst(iid)) == "room"
    assert prov.sends() == []
    assert only()["state"] == "failed" and only()["code"] == "destination_changed"


# ---- saving again, switching off, and the API ---------------------------------------------------


def test_saving_a_room_route_again_keeps_its_pin_and_off_keeps_the_audience(prov):
    iid = room_route(prov)
    since = _inst(iid)["notify"]["since"]
    prov.members = [*CREW, "@new:example.org"]
    turn_on(iid, "room", None, cap_per_hour=5)  # the same room, still on: nothing to confirm
    n = _inst(iid)["notify"]
    assert n["since"] == since and n["cap_per_hour"] == 5 and n["audience"] == "room"
    off = {**_settings(ROOM, include_line=True), "enabled": False}
    store.set_notify(iid, off, generation=0, identity=None)
    n = _inst(iid)["notify"]
    assert n["audience"] == "room" and n["include_line"] is False
    assert not store.notify_on(_inst(iid))
    # On again is a fresh confirmation, against the room as it is now.
    with pytest.raises(store.Refused) as e:
        turn_on(iid, "room", 3)
    assert e.value.code == "members_changed" and "4 people" in str(e.value)
    turn_on(iid, "room", 4)
    assert _inst(iid)["notify"]["since"] > since


def test_the_api_switches_a_room_on_only_with_the_shown_count(prov, auth_cfg):
    from test_ask_orchestrator import App

    a = App(auth_cfg)
    iid = matrix(prov)
    body = {"enabled": True, "destination_id": ROOM, "classes": ["automation failed"],
            "window_s": 0, "quiet": None, "cap_per_hour": 5, "include_line": False,
            "audience": "room", "confirm_members": 2}  # fmt: skip
    url = f"/api/connectors/instances/{iid}/notify"
    r = a.c.post(url, json=body, headers=a.hdr)
    assert r.status_code == 409 and r.json()["code"] == "members_changed"
    assert "3 people" in r.json()["detail"]
    r = a.c.post(url, json={**body, "include_line": True, "confirm_members": 3}, headers=a.hdr)
    assert r.status_code == 422 and r.json()["code"] == "bad_audience"
    r = a.c.post(url, json={**body, "confirm_members": 3}, headers=a.hdr)
    assert r.status_code == 200, r.text
    assert r.json()["notify"]["audience"] == "room" and r.json()["notify"]["enabled"] is True
    announce_automation(rid="r9")
    pass_()
    (row,) = a.c.get(f"/api/connectors/instances/{iid}/deliveries").json()["deliveries"]
    assert row["audience"] == "room" and row["state"] == "delivered_final"
