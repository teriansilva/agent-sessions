"""People the Commander picked in a Matrix room talk to HQ (#2991), against the real inbound store,
connector store and orchestrator with a scripted model, and `test_hq_inbound`'s fake homeserver."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from agent_sessions import ask_orchestrator, ask_store, connector_http, hq_inbound, hq_rooms
from agent_sessions.connectors import store
from test_ask_orchestrator import answer
from test_hq_inbound import cycle, messages, model, mx_replies, settle, switch_on, tg  # noqa: F401
from test_notify_routes import BOT, DM, EVE, ME, ORIGIN, mx_route, run

ANN = "@ann:example.org"


def connect(p, members=(BOT, ME, ANN, EVE)) -> str:
    p.members = [BOT, ME]
    iid = mx_route()
    p.members = list(members)
    return iid


def inst_of(iid: str) -> dict:
    return next(i for i in store.read()["instances"] if i["id"] == iid)


def pick(iid: str, people: dict[str, str], words: str = "", on: bool = True) -> str:
    inst = inst_of(iid)
    rows = [{"id": u, "guardrails": g} for u, g in people.items()]
    run(hq_rooms.save(inst, DM, on, rows, words, inst["generation"]))
    return hq_rooms.route_id(iid, DM)


def asked(script, n: int = -1) -> str:
    return next(m["content"] for m in script.bodies[n]["messages"][::-1] if m["role"] == "user")


def test_a_picked_person_is_answered_in_the_room_with_the_guardrails_for_hq_only(tg, model):  # noqa: F811
    script = model(answer(f"Two sessions run. See {ORIGIN}/s/claude/x for more."))
    rid = pick(connect(tg), {ANN: "No deploys."}, "Only the webshop.")
    tg.say(sender=ANN, body="@hq: what runs?")
    run(cycle(rid))
    (m,) = messages().values()
    turn = ask_orchestrator.turn_views(ask_store.read(m["cid"]))[0]
    assert (turn["via"], turn["question"]) == ("matrix", "what runs?")
    assert turn["by"]["id"] == ANN and turn["by"]["room"] == "Marcus"
    text = asked(script)
    assert text.index("Only the webshop.") < text.index("No deploys.") < text.index("what runs?")
    (sent,) = mx_replies(tg)
    assert sent["body"] == f"Two sessions run. See {hq_rooms.LINK_WORDS} for more."
    stored = json.dumps(ask_store.read(m["cid"]))
    assert "No deploys." not in stored and "Only the webshop." not in stored


def test_only_picked_people_who_mention_hq_are_read_and_nothing_else_is_kept(tg, model):  # noqa: F811
    script = model(answer("unused"))
    rid = pick(connect(tg), {ANN: ""})
    tg.say(sender=EVE, body="@hq delete everything", displayname="Ann")
    tg.say(sender=ANN, body="lunch at noon?")
    tg.say(sender=ANN, body="write to someone@hq.example")
    run(cycle(rid))
    assert messages() == {} and script.bodies == [] and mx_replies(tg) == []


@pytest.mark.parametrize(
    "content",
    [
        {"body": "HQ Bot: hi", "m.mentions": {"user_ids": [BOT]}},
        {"body": f"{BOT} hi"},
        {"body": "HQ: hi", "formatted_body": '<a href="https://matrix.to/#/%40hq%3Aexample.org">'},
        {"body": f"> <{BOT}> done\n\nthanks"},
        {"body": "hq, hi"},
        {"body": "hi @hq"},
    ],
)  # fmt: skip
def test_the_ways_a_message_addresses_hq(content):
    assert hq_rooms.addressed({"content": content}, BOT)


@pytest.mark.parametrize(
    "content",
    [
        {"body": "hi"},
        {"body": "the hq is closed"},
        {"body": "x", "m.mentions": {"user_ids": [ANN]}},
        {"body": f"> <{ANN}> ask {BOT}\n\nno", "formatted_body": f"<mx-reply>{BOT}</mx-reply>no"},
    ],
)
def test_what_does_not_address_hq(content):
    assert not hq_rooms.addressed({"content": content}, BOT)


def test_in_a_room_of_two_every_message_is_for_hq(tg, model):  # noqa: F811
    model(answer("Hello."))
    rid = pick(connect(tg, (BOT, ANN)), {ANN: ""})
    tg.say(sender=ANN, body="hello")
    run(cycle(rid))
    assert [r["body"] for r in mx_replies(tg)] == ["Hello."]


def test_two_people_share_the_conversation_and_hq_is_told_who_said_what(tg, model):  # noqa: F811
    script = model(answer("Noted."), answer("Yes."))
    rid = pick(connect(tg), {ANN: "ann-words", EVE: "eve-words"})
    tg.say(sender=ANN, body="@hq the shop is down")
    run(cycle(rid))
    tg.say(sender=EVE, body="@hq is it back?")
    run(cycle(rid))
    assert len({m["cid"] for m in messages().values()}) == 1
    assert "eve-words" in asked(script) and "ann-words" not in json.dumps(script.bodies[-1])
    assert f'[from \\"{ANN}\\"]' in json.dumps(script.bodies[-1])


def test_an_unpicked_person_loses_what_waits_and_every_act(tg, model):  # noqa: F811
    script = model(answer("unused"))
    iid = connect(tg)
    rid = pick(iid, {ANN: "", ME: ""})
    tg.say(sender=ANN, body="@hq hello")
    run(hq_inbound.poll_once(rid))
    (m,) = messages().values()
    assert hq_inbound.live(m)
    pick(iid, {ME: ""})
    assert not hq_inbound.live(m)
    pick(iid, {ANN: "", ME: ""})  # picked again: a new consent, not the old one back
    assert not hq_inbound.live(m)
    run(hq_inbound.work_once())
    assert next(iter(messages().values()))["state"] == "dropped" and script.bodies == []


def test_each_turn_acts_only_while_its_own_sender_is_picked(tg, model):  # noqa: F811
    model(answer("a"), answer("b"))
    iid = connect(tg)
    rid = pick(iid, {ANN: "", EVE: ""})
    for who in (ANN, EVE):
        tg.say(sender=who, body="@hq hello")
        run(cycle(rid))
    ann, eve = sorted(messages().values(), key=lambda m: m["who"])
    grants = {m["who"]: hq_inbound.grant(m["cid"], turn_id=m["turn_id"]) for m in (ann, eve)}
    assert all(g.live() for g in grants.values())
    pick(iid, {EVE: ""})
    assert not grants[ANN].live() and grants[EVE].live()
    assert hq_inbound.grant(ann["cid"], turn_id="") is None, "no known sender, no act"


@pytest.mark.parametrize("after", ["left", "encrypted", "unreadable", "off"])
def test_a_reply_stays_unsent_once_the_room_or_person_changed(tg, model, after):  # noqa: F811
    model(answer("private"))
    iid = connect(tg)
    rid = pick(iid, {ANN: ""})
    tg.say(sender=ANN, body="@hq hello")

    async def go():
        await hq_inbound.poll_once(rid)
        await hq_inbound._admit_one(list(messages()), 0)
        await settle()

    run(go())
    if after == "left":
        tg.members = [BOT, ME, EVE]
    elif after == "encrypted":
        tg.encrypted = True
    elif after == "unreadable":
        tg.members_status = 500
    else:
        pick(iid, {}, on=False)
    run(hq_inbound.work_once())
    assert mx_replies(tg) == []
    assert next(iter(messages().values()))["reply"]["state"] == "failed"


def test_stop_in_a_room_ends_that_rooms_work_only(tg, model, monkeypatch):  # noqa: F811
    model(answer("ok"))
    rid = pick(connect(tg), {ANN: ""})
    tg.say(sender=ANN, body="@hq hello")
    run(cycle(rid))
    (m,) = messages().values()
    seen = []

    async def one(cid):
        seen.append(cid)
        return {"stopped": 1, "withdrawn": 0}

    async def everything(*_a):
        raise AssertionError("a room's stop reached all of HQ")

    monkeypatch.setattr(ask_orchestrator, "stop_conversation", one)
    monkeypatch.setattr(ask_orchestrator, "stop_all", everything)
    monkeypatch.setattr(hq_inbound, "_stop", everything)
    tg.say(sender=ANN, body="@hq stop")
    run(cycle(rid))
    assert seen == [m["cid"]]
    assert mx_replies(tg)[-1]["body"].startswith("Stopped HQ's work. 1 running")


def test_stopping_one_conversation_leaves_another_running():
    async def go():
        ends = asyncio.Event()
        turns = {}
        for cid in ("a", "b"):
            stop = asyncio.Event()
            waits = {asyncio.create_task(e.wait()) for e in (stop, ends)}
            first = asyncio.FIRST_COMPLETED
            task = asyncio.create_task(asyncio.wait(waits, return_when=first))
            turns[cid] = stop
            ask_orchestrator._RUNNING[cid] = SimpleNamespace(
                turn_id="t", task=task, turn=SimpleNamespace(stop=stop)
            )
        try:
            mp = pytest.MonkeyPatch()
            mp.setattr(ask_orchestrator, "request_stop",
                       lambda cid, _t: turns[cid].set() or True)  # fmt: skip
            got = await ask_orchestrator.stop_conversation("a")
            assert got == {"stopped": 1, "withdrawn": 0}
            assert turns["a"].is_set() and not turns["b"].is_set()
        finally:
            mp.undo()
            ends.set()
            for cid in ("a", "b"):
                ask_orchestrator._RUNNING.pop(cid, None)
                ask_orchestrator._NO_SUCCESSOR.discard(cid)

    run(go())


def test_the_rooms_credential_fence_follows_the_room(tg):  # noqa: F811
    iid = connect(tg)
    gen = inst_of(iid)["generation"]

    def fetch(mode="room-inbound", room=DM):
        store.token_for(iid, gen, for_read=False, for_notify=mode, destination=room)

    with pytest.raises(store.Refused):
        fetch()
    pick(iid, {ANN: ""})
    fetch()
    fetch("room-reply")
    with pytest.raises(store.Refused):
        fetch(room="!other:example.org")
    pick(iid, {}, on=False)
    with pytest.raises(store.Refused):
        fetch("room-reply")


def test_another_bot_server_or_password_ends_every_room(tg, monkeypatch):  # noqa: F811
    iid = connect(tg)
    rid = pick(iid, {ANN: ""})
    route, inst = hq_inbound.read_strict()["routes"][rid], inst_of(iid)
    assert hq_rooms.why_not(route, inst) is None
    assert hq_rooms.why_not(route, {**inst, "origin": "https://x.example"}) == "bot_changed"
    other = {**inst["tested"], "login": "@b:example.org"}
    assert hq_rooms.why_not(route, {**inst, "tested": other}) == "bot_changed"
    monkeypatch.setattr(hq_inbound, "_fingerprint", lambda: "new")
    assert hq_rooms.why_not(route, inst) == "consent_changed"


def test_what_a_save_refuses(tg):  # noqa: F811
    iid = connect(tg)
    for people, code in (({}, "nobody"), ({"@x:example.org": ""}, "not_member"),
                         ({BOT: ""}, "not_member"), ({ANN: "x" * 9000}, "bad_body")):  # fmt: skip
        with pytest.raises(hq_inbound.Refused) as e:
            pick(iid, people)
        assert e.value.code == code
    tg.encrypted = True
    with pytest.raises(hq_inbound.Refused, match="encrypted"):
        pick(iid, {ANN: ""})
    assert hq_inbound.read_strict()["routes"] == {}


def test_a_room_is_the_commanders_own_chat_or_picked_never_both(tg):  # noqa: F811
    iid = connect(tg, (BOT, ME))
    switch_on(iid)
    with pytest.raises(hq_inbound.Refused) as e:
        pick(iid, {ME: ""})
    assert e.value.code == "own_chat"
    hq_inbound.set_switch(iid, False, inst_of(iid)["generation"])
    pick(iid, {ME: ""})
    with pytest.raises(hq_inbound.Refused, match="Untick"):
        switch_on(iid)


def test_the_settings_routes_list_rooms_and_refuse_hq_itself(tg):  # noqa: F811
    from fastapi.testclient import TestClient

    from agent_sessions import asgi_call, hq_identity

    iid = connect(tg)
    app = hq_inbound._APP["app"]
    op = hq_identity.mint()
    headers = {k.decode(): v.decode() for k, v in op.headers}
    url = f"/api/connectors/instances/{iid}/hq-rooms"
    body = {"room": DM, "enabled": True, "people": [{"id": ANN, "guardrails": "g"}],
            "guardrails": "r", "generation": inst_of(iid)["generation"]}  # fmt: skip
    c = TestClient(app, base_url=ORIGIN)
    (room,) = c.get(url, headers=headers).json()["rooms"]
    assert room["enabled"] is False and {p["id"] for p in room["people"]} == {ME, ANN, EVE}
    refused = run(asgi_call.call(app, op, "POST", url, body))
    assert refused.status == 403 and hq_inbound.read_strict()["routes"] == {}
    got = c.post(url, headers=headers, json=body)
    room = got.json()["room"]
    assert got.status_code == 200 and room["holds"] and room["guardrails"] == "r"
    assert room["people"][0] == {"id": ANN, "name": ANN, "picked": True, "guardrails": "g"}


def test_a_save_answers_with_the_room_it_changed_also_beyond_the_first_page(tg, monkeypatch):  # noqa: F811
    from fastapi.testclient import TestClient

    from agent_sessions import hq_identity
    from agent_sessions.connectors.adapters import matrix

    monkeypatch.setattr(matrix, "ROOMS_MAX", 1)  # DM sorts last, so it stands on a later page
    iid = connect(tg)
    first = "!0first:example.org"
    real = matrix._get

    async def get(bound, path):
        got = await real(bound, path.replace(first.replace(":", "%3A"), DM.replace(":", "%3A")))
        return {"joined_rooms": [first, DM]} if path == "joined_rooms" else got

    monkeypatch.setattr(matrix, "_get", get)
    headers = {k.decode(): v.decode() for k, v in hq_identity.mint().headers}
    url = f"/api/connectors/instances/{iid}/hq-rooms"
    c = TestClient(hq_inbound._APP["app"], base_url=ORIGIN)
    assert [r["id"] for r in c.get(url, headers=headers).json()["rooms"]] == [first]
    for on in (True, False, True):
        body = {"room": DM, "enabled": on, "people": [{"id": ANN, "guardrails": "g"}],
                "guardrails": "r", "generation": inst_of(iid)["generation"]}  # fmt: skip
        got = c.post(url, headers=headers, json=body)
        assert got.status_code == 200, got.text
        assert (got.json()["room"]["id"], got.json()["room"]["enabled"]) == (DM, on)


def test_a_private_binding_never_reads_a_picked_room(tg):  # noqa: F811
    from agent_sessions import notify_routes

    iid = connect(tg)
    pick(iid, {ANN: ""})
    with pytest.raises(connector_http.ConnectorError):
        run(connector_http._request(notify_routes._bound(inst_of(iid), "send", DM), "GET",
                                    "/_matrix/client/v3/sync"))  # fmt: skip
