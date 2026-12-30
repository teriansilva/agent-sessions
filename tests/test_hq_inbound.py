"""HQ from the Commander's messenger (#2739): Telegram messages in the notify route's private chat
become HQ turns, and HQ answers there once.

Against the real inbound store, the real connector store and notify route, the real HQ
orchestrator with a scripted model, and a fake Telegram that records every request. Every check
that decides whether a message is the Commander's own words is broken once here.
"""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest

from agent_sessions import (
    ask_orchestrator,
    ask_store,
    brand,
    connector_http,
    hq_identity,
    hq_inbound,
)
from agent_sessions.connectors import store
from test_ask_orchestrator import Script, answer, call
from test_notify_routes import (
    BOT,
    DM,
    EVE,
    ME,
    ORIGIN,
    TG_TOKEN,
    Providers,
    enable,
    mx_route,
    run,
    tg_route,
)

CHAT = 42
PHOTO = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64


class Telegram(Providers):
    """The notify fake, plus a bot inbox: `getUpdates` answers the queued updates from `offset`
    (and remembers the offsets it was asked), `getFile` and the file download serve `files`."""

    def __init__(self) -> None:
        super().__init__()
        self.inbox: list[dict] = []
        self.offsets: list[object] = []
        self.files: dict[str, bytes] = {}
        self.downloads: list[str] = []
        self.next_id = 1000
        # Matrix: the room's timeline, and every `since` a sync was asked with.
        self.timeline: list[dict] = []
        self.syncs: list[object] = []
        self.backfills: list[str] = []
        # `from` tokens whose backfill page is empty but goes on (a filter can leave one empty).
        self.empty_pages: set[str] = set()
        # A send's hook (a Matrix room changing between a send and its repeat).
        self.on_send = None

    def say(self, sender: str = ME, **content) -> str:
        eid = f"$in{len(self.timeline)}"
        self.timeline.append({
            "type": "m.room.message", "event_id": eid, "sender": sender,
            "origin_server_ts": int(time.time() * 1000) + 1000,
            "content": {"msgtype": "m.text", **content},
        })  # fmt: skip
        return eid

    def matrix(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/_matrix/client/v3/sync":
            if request.url.params["filter"] == connector_http.MX_INVITES["filter"]:
                return httpx.Response(200, json={"next_batch": "s0", "rooms": {}})  # invitations
            since = request.url.params.get("since")
            self.syncs.append(since)
            start = int(since[1:]) if since else 0
            limit = json.loads(request.url.params["filter"])["room"]["timeline"]["limit"]
            events = self.timeline[start:]
            tl: dict = {"events": events[-limit:]}
            if len(events) > limit:  # a limited timeline: the newest `limit`, and where they begin
                tl.update(limited=True, prev_batch=f"p{len(self.timeline) - limit}")
            return httpx.Response(200, json={
                "next_batch": f"s{len(self.timeline)}", "rooms": {"join": {DM: {"timeline": tl}}},
            })  # fmt: skip
        if path == f"/_matrix/client/v3/rooms/{DM}/messages":
            frm = request.url.params["from"]
            self.backfills.append(frm)
            if frm in self.empty_pages:
                return httpx.Response(200, json={"chunk": [], "end": frm + "e"})
            end = int(frm[1:].rstrip("e"))
            begin = max(0, end - int(request.url.params["limit"]))
            page: dict = {"chunk": self.timeline[begin:end][::-1]}  # newest first
            if begin > 0:
                page["end"] = f"p{begin}"
            return httpx.Response(200, json=page)
        if path.startswith("/_matrix/client/v1/media/download/"):
            name = path.rsplit("/", 1)[1]
            self.downloads.append(name)
            data = self.files.get(name)
            return httpx.Response(200, content=data) if data else httpx.Response(404)
        out = super().matrix(request)
        if "/send/m.room.message/" in path and self.on_send is not None:
            self.on_send()
        return out

    def push(self, **message) -> int:
        uid = self.next_id
        self.next_id += 1
        msg = {
            "message_id": uid,
            "date": int(time.time()),
            "chat": {"id": CHAT, "type": "private", "first_name": "Ada"},
            "from": {"id": CHAT, "is_bot": False, "first_name": "Ada"},
            **message,
        }
        self.inbox.append({"update_id": uid, "message": msg})
        return uid

    def telegram(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.startswith("/file/bot"):
            token, _, rest = path.removeprefix("/file/bot").partition("/")
            if token != TG_TOKEN:
                return httpx.Response(401, json={"ok": False})
            self.downloads.append(rest)
            data = self.files.get(rest)
            return httpx.Response(200, content=data) if data else httpx.Response(404)
        token, _, method = path.removeprefix("/bot").partition("/")
        if (
            method == "getUpdates"
            and "offset" in request.url.params
            or (method == "getUpdates" and "timeout" in request.url.params)
        ):
            if token != TG_TOKEN:
                return httpx.Response(401, json={"ok": False})
            off = request.url.params.get("offset")
            self.offsets.append(off)
            low = int(off) if off else 0
            self.inbox = [u for u in self.inbox if u["update_id"] >= low]  # acknowledged
            return httpx.Response(200, json={"ok": True, "result": list(self.inbox)})
        if method == "getFile":
            fid = request.url.params.get("file_id")
            path_ = f"photos/{fid}.jpg"
            if path_ not in self.files:
                return httpx.Response(400, json={"ok": False})
            return httpx.Response(
                200,
                json={"ok": True, "result": {"file_id": fid, "file_path": path_,
                                             "file_size": len(self.files[path_])}},
            )  # fmt: skip
        return super().telegram(request)


@pytest.fixture
def tg(monkeypatch, auth_cfg, tmp_path):
    from agent_sessions.main import create_app
    from test_notify_routes import _install

    p = Telegram()
    _install(monkeypatch, p)
    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", ORIGIN)
    monkeypatch.setenv("AGENT_SESSIONS_HQ_INBOUND_PATH", str(tmp_path / "hq-inbound.json"))
    app = create_app(auth_cfg)  # binds `hq_identity` to this config
    monkeypatch.setitem(hq_inbound._APP, "app", app)
    monkeypatch.setattr(hq_inbound, "_ROUTE_OF", {})
    monkeypatch.setattr(hq_inbound, "_STOP_MARK", {})
    yield p


@pytest.fixture
def model(monkeypatch):
    from agent_sessions import prefs, review
    from test_ask_orchestrator import BASE, KEY

    prefs.set_ai_review(
        {"egress_acknowledged": True, "enabled": True, "base_url": BASE, "api_key": KEY,
         "model": "m"}
    )  # fmt: skip

    def install(*replies) -> Script:
        script = Script(*replies)
        monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(script.handler))
        return script

    return install


def switch_on(iid: str) -> None:
    inst = next(i for i in store.read()["instances"] if i["id"] == iid)
    hq_inbound.set_switch(iid, True, inst["generation"])


async def settle() -> None:
    """Every HQ turn this process runs, to its end."""
    for _ in range(50):
        tasks = [r.task for r in ask_orchestrator._RUNNING.values()]
        if not tasks:
            return
        await asyncio.gather(*tasks, return_exceptions=True)


async def cycle(iid: str) -> None:
    await hq_inbound.poll_once(iid)
    await hq_inbound.work_once(time.time() + 10)
    await settle()
    await hq_inbound.work_once(time.time() + 10)


async def admit_only(key: str) -> None:
    """Admit one received message and run its turn to the end, without sending its reply."""
    await hq_inbound._admit_one([key], time.time() + 10)
    await settle()


def messages() -> dict:
    return hq_inbound.read_strict()["messages"]


def replies(p: Telegram) -> list[dict]:
    return [b for b in p.sends() if b.get("chat_id") == CHAT]


def route_doc(iid: str) -> dict:
    return hq_inbound.read_strict()["routes"][iid]


# ---- the switch ----------------------------------------------------------------------------------


def test_this_build_cant_turn_it_on_and_runs_no_loop(tg, monkeypatch):
    monkeypatch.setattr(hq_inbound, "ENABLEABLE", False)
    monkeypatch.setenv("AGENT_SESSIONS_HQ_INBOUND_LOOP", "1")  # only the build gate holds it
    iid = tg_route()
    inst = next(i for i in store.read()["instances"] if i["id"] == iid)
    with pytest.raises(hq_inbound.Refused) as e:
        hq_inbound.set_switch(iid, True, inst["generation"])
    assert e.value.code == "not_available"
    assert hq_inbound.eligible(inst) is not None
    # A switch written by some other build still reads nothing here.
    on = {"on": True, "destination": "42", "notify_since": inst["notify"]["since"],
          "fingerprint": hq_inbound.consent(), "at": 0.0, "conversation": "", "revision": 1,
          "off": None}  # fmt: skip
    assert hq_inbound.route_ok(on, inst) == "not_available"
    run(hq_inbound.run())  # returns at once: no owner lock, no poll
    assert not hq_inbound._path().with_name("hq-inbound.json.owner").exists()
    assert tg.offsets == []


def test_nothing_is_read_while_the_switch_is_off(tg):
    iid = tg_route()
    tg.push(text="hello")
    assert run(hq_inbound.poll_once(iid)) == -1
    assert tg.offsets == [] and messages() == {}


def test_the_switch_needs_a_notify_route_to_the_commanders_own_chat(tg):
    iid = tg_route()
    enable(iid, "42", enabled=False)
    inst = next(i for i in store.read()["instances"] if i["id"] == iid)
    with pytest.raises(hq_inbound.Refused) as e:
        hq_inbound.set_switch(iid, True, inst["generation"])
    assert e.value.code == "not_eligible"


@pytest.mark.parametrize("change", ["notify_off", "repinned", "password"])
def test_a_route_change_after_the_switch_stops_reading(tg, change):
    iid = tg_route()
    switch_on(iid)
    if change == "notify_off":
        enable(iid, "42", enabled=False)
    elif change == "repinned":
        enable(iid, "42", enabled=False)
        enable(iid, "42")  # a fresh pin: a new `since`
    else:
        hq_identity._AUTH["password"]["hash"] = "pbkdf2_sha256$1$00$00"
    inst = next(i for i in store.read()["instances"] if i["id"] == iid)
    assert hq_inbound.route_ok(route_doc(iid), inst) is not None
    tg.push(text="hello")
    assert run(hq_inbound.poll_once(iid)) == -1 and tg.offsets == []


def test_the_switch_route_refuses_hq_itself(tg):
    from agent_sessions import asgi_call

    iid = tg_route()
    gen = next(i for i in store.read()["instances"] if i["id"] == iid)["generation"]
    path = f"/api/connectors/instances/{iid}/hq-inbound"
    # A valid session of the admin, as HQ's own in-process request carries one.
    r = run(asgi_call.call(hq_inbound._APP["app"], hq_identity.mint(), "POST", path,
                           {"enabled": True, "generation": gen}))  # fmt: skip
    assert r.status == 403
    assert hq_inbound.read_strict()["routes"] == {}
    r = run(asgi_call.call(hq_inbound._APP["app"], hq_identity.mint(), "GET", path, None))
    assert r.status == 200 and r.body["enabled"] is False


# ---- the checks ----------------------------------------------------------------------------------


def _route() -> dict:
    return {"on": True, "destination": str(CHAT), "notify_since": 1.0, "fingerprint": "f",
            "at": 1000.0, "conversation": "", "revision": 1, "off": None}  # fmt: skip


def _update(**over) -> dict:
    msg = {
        "message_id": 5,
        "date": 2000,
        "text": "hi",
        "chat": {"id": CHAT, "type": "private"},
        "from": {"id": CHAT, "is_bot": False},
    }
    for k, v in over.items():
        if v is None:
            msg.pop(k, None)
        else:
            msg[k] = v
    return {"update_id": 9, "message": msg}


@pytest.mark.parametrize(
    ("over", "why"),
    [
        ({"chat": {"id": -100, "type": "supergroup"}}, "group"),
        ({"chat": {"id": CHAT, "type": "group"}}, "group"),
        ({"chat": {"id": 43, "type": "private"}}, "other_chat"),
        ({"from": {"id": 43, "is_bot": False}}, "other_sender"),
        ({"from": {"id": CHAT, "is_bot": True}}, "other_sender"),
        ({"from": None}, "other_sender"),
        ({"date": 999}, "before_switch"),
        ({"text": None}, "unsupported"),
    ],
)
def test_every_check_drops_a_message_that_is_not_the_commanders(over, why):
    got, kept = hq_inbound.check_message(_route(), _update(**over), 2000.0)
    assert got == why
    assert kept["text"] == "" and kept["files"] == []  # nothing of it is kept


def test_an_edit_is_dropped_and_a_message_from_the_pinned_person_passes():
    edited = {"update_id": 9, "edited_message": _update()["message"]}
    assert hq_inbound.check_message(_route(), edited, 2000.0)[0] == "unsupported"
    why, kept = hq_inbound.check_message(_route(), _update(), 2000.0)
    assert why is None and kept["text"] == "hi"


def test_a_dropped_message_is_logged_without_its_text_and_never_answered(tg, model):
    script = model(answer("unused"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="from a stranger", **{"from": {"id": 7, "is_bot": False}})
    tg.push(text="in a group", chat={"id": -1009, "type": "supergroup", "title": "crew"})
    run(cycle(iid))
    ms = list(messages().values())
    assert [m["reason"] for m in ms] == ["other_sender", "group"]
    assert all(m["state"] == "dropped" and m["text"] == "" for m in ms)
    assert "stranger" not in hq_inbound._path().read_text()
    assert replies(tg) == [] and script.bodies == []


# ---- arrival: once, across restarts --------------------------------------------------------------


def test_a_batch_is_stored_before_it_is_acknowledged_and_never_admitted_twice(tg):
    iid = tg_route()
    switch_on(iid)
    first = tg.push(text="one")
    run(hq_inbound.poll_once(iid))
    assert tg.offsets == [None]  # the first poll acknowledges nothing
    assert hq_inbound.read_strict()["cursor"][iid] == first + 1
    # The process died before the next poll acknowledged it: Telegram sends it again.
    n = hq_inbound.receive(iid, [{"update_id": first, "message": tg.inbox[0]["message"]}])
    assert n == 0 and len(messages()) == 1
    run(hq_inbound.poll_once(iid))
    assert tg.offsets[-1] == str(first + 1) and tg.inbox == []


def test_a_message_that_waited_too_long_is_not_run_and_says_so(tg, model):
    script = model(answer("unused"))
    iid = tg_route()
    switch_on(iid)
    # Sent after the switch, but seen more than STALE_S later (BattleLab was down).
    later = time.time() + hq_inbound.STALE_S + 60
    sent = _update(date=int(time.time()))["message"]
    hq_inbound.receive(iid, [{"update_id": 1, "message": sent}], now=later)
    run(hq_inbound.work_once())
    (m,) = messages().values()
    assert m["state"] == "done" and m["text"] == ""
    assert [b["text"] for b in replies(tg)] == [brand.named(hq_inbound.STALE_LINE)]
    assert script.bodies == []


def test_a_message_recorded_before_a_crash_is_admitted_after_it(tg, model):
    script = model(answer("Yes."))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="did the backup run?")
    run(hq_inbound.poll_once(iid))
    # Acknowledged with the next poll; the words are held until HQ has the turn.
    (m,) = messages().values()
    assert m["state"] == "received" and m["text"] == "did the backup run?"
    # The process died here. The next owner starts with nothing in memory.
    hq_inbound._ROUTE_OF.clear()
    assert hq_inbound.recover() == 0
    run(cycle(iid))
    (m,) = messages().values()
    assert m["state"] == "admitted" and m["text"] == ""
    assert len(script.bodies) == 1 and len(replies(tg)) == 1


def test_an_album_cut_short_by_a_crash_keeps_every_part(tg, model, monkeypatch):
    script = model(answer("Both filed."))
    tg.files["photos/p1.jpg"] = PHOTO
    tg.files["photos/p2.jpg"] = PHOTO
    iid = tg_route()
    switch_on(iid)
    tg.push(caption="two meters", media_group_id="g1",
            photo=[{"file_id": "p1", "file_size": len(PHOTO), "width": 9}])  # fmt: skip
    tg.push(media_group_id="g1", photo=[{"file_id": "p2", "file_size": len(PHOTO), "width": 9}])
    run(hq_inbound.poll_once(iid))

    async def dies(*a, **k):
        raise RuntimeError("the process died in begin")

    with monkeypatch.context() as mp:
        mp.setattr(ask_orchestrator, "begin", dies)
        run(hq_inbound.work_once(time.time() + 10))
    head, part = (messages()[k] for k in sorted(messages()))
    assert head["state"] == "admitting" and len(head["aids"]) == 2
    assert part["state"] == "joined" and part["files"]  # kept until the turn is admitted
    run(cycle(iid))
    head, part = (messages()[k] for k in sorted(messages()))
    turn = ask_orchestrator.turn_views(ask_store.read(head["cid"]))[0]
    assert turn["question"] == "two meters" and len(turn["attachments"]) == 2
    assert head["state"] == "admitted" and part["files"] == [] and head["text"] == ""
    assert len(script.bodies) == 1 and len(replies(tg)) == 1
    assert tg.downloads.count("photos/p1.jpg") == 1  # not fetched again


def test_a_full_route_takes_no_new_message_but_stop_still_runs_at_once(tg, model, monkeypatch):
    script = model(answer("one"), answer("two"))
    monkeypatch.setattr(hq_inbound, "PENDING_MAX", 2)
    stops: list[float] = []

    async def stop_all():
        stops.append(time.monotonic())
        return {"stopped": 0, "withdrawn": 0}

    monkeypatch.setattr(ask_orchestrator, "stop_all", stop_all)
    iid = tg_route()
    switch_on(iid)
    tg.push(text="one")
    tg.push(text="two")
    run(hq_inbound.poll_once(iid))  # two open, nothing admitted yet: the route is full
    tg.push(text="three")
    tg.push(text="stop")
    t0 = time.monotonic()
    run(hq_inbound.poll_once(iid))
    assert len(stops) == 1 and stops[0] - t0 < 1.0  # in the poll, before any work pass
    assert tg.inbox[-1]["message"]["text"] == "stop"  # read, so the next poll acknowledges it
    by_text = {m["mid"]: m for m in messages().values()}
    three = by_text[max(by_text) - 1]
    assert three["state"] == "done" and three["reply"]["why"] == hq_inbound.BUSY_LINE
    # "one" and "two" came before the stop: set aside, never turns. "three" was refused as busy.
    assert {m["reason"] for m in messages().values() if m["state"] == "dropped"} == {"stopped"}
    run(hq_inbound.work_once(time.time() + 10))  # the owed lines go out: the route has room
    tg.push(text="four")  # after the stop: an ordinary message again
    run(cycle(iid))
    assert len(script.bodies) == 1 and replies(tg)[-1]["text"].startswith("one")
    assert hq_inbound.BUSY_LINE in [b["text"] for b in replies(tg)]


def test_an_answered_message_is_pruned_after_its_reply(tg, model):
    model(answer("ok"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="hi")
    run(cycle(iid))
    hq_inbound.receive(iid, [], now=time.time() + hq_inbound.KEEP_S + 60)
    assert messages() == {}


# ---- a turn and its reply ------------------------------------------------------------------------


def test_a_message_becomes_an_hq_turn_and_is_answered_once(tg, model):
    script = model(answer("Rent came in: 2 of 3 flats."))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="how much rent came in?")
    run(cycle(iid))
    (m,) = messages().values()
    cid = m["cid"]
    turn = ask_orchestrator.turn_views(ask_store.read(cid))[0]
    assert turn["via"] == "telegram" and turn["question"] == "how much rent came in?"
    assert turn["status"] == "done" and m["text"] == ""  # the words live in HQ, not here
    assert ask_store.read(cid)[0].get("channel") == "telegram"
    (sent,) = replies(tg)
    assert sent["text"].startswith("Rent came in: 2 of 3 flats.")
    assert sent["text"].endswith(f"{ORIGIN}/hq/c/{cid}")
    assert m["reply"]["state"] == "sent"
    # Nothing more on later passes.
    run(hq_inbound.work_once(time.time() + 20))
    assert len(replies(tg)) == 1 and len(script.bodies) == 1
    # The next message continues the same conversation.
    tg.push(text="and last month?")
    run(cycle(iid))
    assert {m["cid"] for m in messages().values()} == {cid}
    assert len(ask_orchestrator.turn_views(ask_store.read(cid))) == 2


def test_a_retried_admission_is_the_same_turn(tg, model):
    script = model(answer("done"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="hello")
    run(hq_inbound.poll_once(iid))
    key = next(iter(messages()))
    run(admit_only(key))
    # As if the process died after `begin` and before `admitted` was written.
    hq_inbound._settle_msg(key, state="admitting")
    run(hq_inbound.work_once(time.time() + 10))
    run(settle())
    run(hq_inbound.work_once(time.time() + 10))
    m = messages()[key]
    assert len(ask_orchestrator.turn_views(ask_store.read(m["cid"]))) == 1
    assert len(script.bodies) == 1 and len(replies(tg)) == 1, m


def test_a_reply_a_dead_owner_left_sending_is_never_sent_again(tg, model):
    model(answer("done"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="hello")
    run(hq_inbound.poll_once(iid))
    key = next(iter(messages()))
    run(admit_only(key))
    assert replies(tg) == []
    # The owner armed the reply and died before it could tell how the send went.
    hq_inbound._settle_msg(key, reply={"state": "sending", "pid": 1, "at": 0})
    assert hq_inbound.recover() == 1
    run(hq_inbound.work_once(time.time() + 10))
    assert messages()[key]["reply"]["state"] == "unconfirmed" and replies(tg) == []


def test_a_reply_is_not_sent_once_the_route_changed(tg, model):
    model(answer("done"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="hello")
    run(hq_inbound.poll_once(iid))
    run(admit_only(next(iter(messages()))))
    enable(iid, "42", enabled=False)
    run(hq_inbound.work_once(time.time() + 10))
    (m,) = messages().values()
    assert m["reply"]["state"] == "failed" and replies(tg) == []


def test_a_reply_with_a_secret_in_it_sends_only_the_link(tg, model, monkeypatch):
    model(answer("the code word is pineapple"))
    monkeypatch.setattr(hq_inbound, "_clean", lambda text, cid="": "pineapple" not in text)
    iid = tg_route()
    switch_on(iid)
    tg.push(text="what is the key?")
    run(cycle(iid))
    (sent,) = replies(tg)
    assert "pineapple" not in sent["text"] and sent["text"].startswith(
        brand.named(hq_inbound.WITHHELD_LINE)
    )


def test_a_secret_past_the_cut_withholds_the_whole_reply(tg, model, monkeypatch):
    model(answer("a" * (hq_inbound.REPLY_MAX + 100) + " pineapple"))
    monkeypatch.setattr(hq_inbound, "_clean", lambda text, cid="": "pineapple" not in text)
    iid = tg_route()
    switch_on(iid)
    tg.push(text="the long one")
    run(cycle(iid))
    (sent,) = replies(tg)
    assert (
        sent["text"].startswith(brand.named(hq_inbound.WITHHELD_LINE))
        and "aaaa" not in sent["text"]
    )


def test_a_long_reply_is_cut_to_the_messenger_and_keeps_its_link(tg, model):
    model(answer("b" * (hq_inbound.REPLY_MAX + 500)))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="the long one")
    run(cycle(iid))
    (sent,) = replies(tg)
    (m,) = messages().values()
    assert len(sent["text"]) <= hq_inbound.REPLY_MAX
    assert sent["text"].endswith(f"{ORIGIN}/hq/c/{m['cid']}")


def test_new_starts_a_fresh_conversation(tg, model):
    model(answer("ok"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="first")
    run(cycle(iid))
    first = route_doc(iid)["conversation"]
    tg.push(text="/new")
    run(cycle(iid))
    assert route_doc(iid)["conversation"] == ""
    assert replies(tg)[-1]["text"] == hq_inbound.NEW_LINE
    tg.push(text="second")
    run(cycle(iid))
    assert route_doc(iid)["conversation"] not in ("", first)


# ---- files ---------------------------------------------------------------------------------------


def test_a_photo_arrives_as_an_hq_attachment_and_the_token_never_reaches_a_log(tg, model, caplog):
    model(answer("Filed."))
    tg.files["photos/abc.jpg"] = PHOTO
    iid = tg_route()
    switch_on(iid)
    tg.push(caption="meter reading", photo=[{"file_id": "abc", "file_size": len(PHOTO),
                                             "width": 90}])  # fmt: skip
    with caplog.at_level("DEBUG"):
        run(cycle(iid))
    (m,) = messages().values()
    turn = ask_orchestrator.turn_views(ask_store.read(m["cid"]))[0]
    assert turn["question"] == "meter reading"
    assert [(a["name"], a["kind"], a["size"]) for a in turn["attachments"]] == [
        ("photo.jpg", "image", len(PHOTO))
    ]
    assert tg.downloads == ["photos/abc.jpg"]
    assert TG_TOKEN not in caplog.text


def test_a_file_is_read_only_on_the_inbound_fence():
    bound = connector_http.Bound(
        instance_id="c_000000000001", generation=1, origin="https://api.telegram.org",
        auth_scheme="bot", label="Telegram", adapter="telegram-bot", for_read=False,
    )  # fmt: skip
    for path in ("/getFile", "/file/photos/a.jpg"):
        with pytest.raises(connector_http.ConnectorError) as e:
            run(connector_http._request(bound, "GET", path, reply="text"))
        assert e.value.code == "refused"


def test_the_inbound_token_fence_follows_the_route(tg):
    iid = tg_route()
    inst = next(i for i in store.read()["instances"] if i["id"] == iid)
    store.token_for(iid, inst["generation"], for_read=False, for_notify="inbound",
                    destination="42")  # fmt: skip
    with pytest.raises(store.Refused):
        store.token_for(iid, inst["generation"], for_read=False, for_notify="inbound",
                        destination="43")  # fmt: skip
    enable(iid, "42", enabled=False)
    with pytest.raises(store.Refused):
        store.token_for(iid, inst["generation"], for_read=False, for_notify="reply",
                        destination="42")  # fmt: skip


# ---- off and on again ----------------------------------------------------------------------------


def test_a_message_waiting_when_the_switch_went_off_and_on_is_never_admitted(tg, model):
    seen = model(answer("never"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="delete the old branches")
    run(hq_inbound.poll_once(iid))
    (key,) = messages()
    hq_inbound.set_switch(iid, False, 0)
    switch_on(iid)
    run(hq_inbound.work_once(time.time() + 10))
    run(settle())
    m = messages()[key]
    assert (m["state"], m["reason"], m["text"]) == ("dropped", "route_off", "")
    assert seen.bodies == [] and replies(tg) == []


def test_a_reply_parked_when_the_switch_went_off_and_on_is_never_sent(tg, model):
    model(answer("done"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="hello")
    run(hq_inbound.poll_once(iid))
    (key,) = messages()
    run(admit_only(key))
    hq_inbound.set_switch(iid, False, 0)
    switch_on(iid)
    run(hq_inbound.work_once(time.time() + 10))
    assert messages()[key]["reply"] == {"state": "failed", "code": "route_off"}
    assert replies(tg) == []


def test_a_new_message_after_off_and_on_is_answered_under_the_new_switch(tg, model):
    model(answer("hi again"))
    iid = tg_route()
    switch_on(iid)
    hq_inbound.set_switch(iid, False, 0)
    switch_on(iid)
    tg.push(text="hello")
    run(cycle(iid))
    (m,) = messages().values()
    assert m["rev"] == route_doc(iid)["revision"] == 3
    assert [r["text"] for r in replies(tg)][0].startswith("hi again")


# ---- the act grant -------------------------------------------------------------------------------


def test_a_messenger_turn_acts_on_the_commanders_authority_only_while_the_route_holds(tg, model):
    model(answer("ok"))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="hello")
    run(cycle(iid))
    (m,) = messages().values()
    op = hq_identity.mint()
    grant = ask_orchestrator._act_grant(m["cid"], "telegram", op, hq_inbound._APP["app"])
    assert grant is not None and grant.live() is True
    hq_inbound.set_switch(iid, False, 0)
    assert grant.live() is False
    switch_on(iid)  # a new consent: the old turn's grant stays ended
    assert grant.live() is False
    # Without the turn's identity, nothing acts.
    assert ask_orchestrator._act_grant(m["cid"], "telegram", None, None) is None


def test_the_store_is_read_strictly_and_never_rewritten(tg):
    p = hq_inbound._path()
    p.write_text(json.dumps({"version": 99}))
    with pytest.raises(hq_inbound.StoreUnreadable):
        hq_inbound.read_strict()
    assert run(hq_inbound.work_once()) == {"skipped": "store unreadable"}
    assert json.loads(p.read_text()) == {"version": 99}


# ---- the chat's one word: stop (R9, N6); no confirms (N1) ---------------------------------------


@pytest.mark.parametrize(
    ("text", "cmd"),
    [
        ("stop", "stop"), ("Stop!", "stop"), ("STOP.", "stop"), ("yes 1", ""), ("No 2", ""),
        ("cancel 1", ""), ("yes", ""), ("please stop that", ""), ("no", ""),
    ],
)  # fmt: skip
def test_stop_is_the_chats_only_word_and_a_yes_is_a_message(text, cmd):
    assert hq_inbound.parse_command(text) == cmd


def _session_card(cid: str, turn_id: str, *, bypass=False, brief="Check the backups.") -> str:
    import uuid as _uuid

    from agent_sessions import ask_proposals

    pid = _uuid.uuid4().hex
    ask_proposals.add(cid, {
        "id": pid, "turn_id": turn_id, "kind": "session", "state": ask_proposals.PENDING,
        "ts": time.time(), "engine": "claude-api", "agent": "Claude — API", "project_id": "p1",
        "project": "Infra", "cwd": "/work/infra", "real": "/work/infra", "brief": brief,
        "bypass_default": bypass, "bypass": None, **({} if bypass else {"runtime": "api"}),
    })  # fmt: skip
    ask_store.append(cid, {"type": "proposal", "turn_id": turn_id, "action_id": pid,
                           "kind": "session", "title": "Infra", "agent": "Claude — API",
                           "text": brief})  # fmt: skip
    return pid


def _turn_with_card(tg, iid: str, **card) -> tuple[str, str, dict]:
    """A Telegram message HQ answered with one session card; the reply that listed it is sent."""
    tg.push(text="check the backups")
    run(hq_inbound.poll_once(iid))
    key = next(k for k, m in messages().items() if m["state"] == "received")
    run(admit_only(key))
    m = messages()[key]
    pid = _session_card(m["cid"], m["turn_id"], **card)
    run(hq_inbound.work_once(time.time() + 10))
    return key, pid, messages()[key]


def test_a_card_that_waits_in_the_app_is_named_and_never_decided_from_the_chat(tg, model):
    from agent_sessions import ask_proposals

    script = model(answer("I can start a session for that."), answer("It waits in BattleLab."))
    iid = tg_route()
    switch_on(iid)
    _key, pid, m = _turn_with_card(tg, iid)
    (sent,) = replies(tg)
    assert (
        "Waiting for you in BattleLab:\nCard 1 · Start Claude — API session in Infra"
        in sent["text"]
    )
    assert "yes 1" not in sent["text"]
    tg.push(text="yes 1")  # an ordinary message to HQ, never a decision
    run(cycle(iid))
    assert ask_proposals._row(m["cid"], pid)["state"] == "pending"
    assert len(script.bodies) == 2
    assert script.bodies[1]["messages"][-1]["content"].startswith("yes 1")


def test_hqs_question_in_plain_words_is_answered_by_the_next_message(tg, model):
    ask = call("ask_operator", {"question": "Which project, Infra or Web?", "options": ["Infra",
               "Web"], "allow_text": True})  # fmt: skip
    script = model(ask, answer("Done in Infra."))
    iid = tg_route()
    switch_on(iid)
    tg.push(text="restart the backups")
    run(cycle(iid))
    first = replies(tg)[0]["text"]
    assert (
        "Which project, Infra or Web?\n1) Infra\n2) Web\nReply with a number or your own" in first
    )
    tg.push(text="1")
    run(cycle(iid))
    assert replies(tg)[-1]["text"].startswith("Done in Infra.")
    turns = ask_orchestrator.turn_views(ask_store.read(messages()[max(messages())]["cid"]))
    assert turns[-1]["answers"] == turns[0]["ask"]["question_id"]
    assert len(script.bodies) == 2


def test_stop_runs_in_the_poll_and_a_parked_admission_never_starts_after_it(tg, model, monkeypatch):
    script = model(answer("ok"))
    iid = tg_route()
    switch_on(iid)
    stops: list[float] = []
    real_stop_all = ask_orchestrator.stop_all

    async def stop_all():
        stops.append(time.monotonic())
        return await real_stop_all()

    monkeypatch.setattr(ask_orchestrator, "stop_all", stop_all)

    async def scenario() -> float:
        # A work pass parked in a slow file download of a message sent BEFORE the stop.
        gate = asyncio.Event()

        async def slow(*a, **k):
            await gate.wait()
            return ["att_1"], 0

        monkeypatch.setattr(hq_inbound, "_fetch_files", slow)
        tg.files["photos/big.jpg"] = PHOTO
        tg.push(photo=[{"file_id": "big", "file_size": 9, "width": 1}])
        await hq_inbound.poll_once(iid)
        busy = asyncio.create_task(hq_inbound.work_once(time.time() + 10))
        await asyncio.sleep(0.1)
        tg.push(text="stop")
        t0 = time.monotonic()
        await hq_inbound.poll_once(iid)
        stop_msg = next(m for m in messages().values() if m["command"] == "stop")
        assert stop_msg["state"] == "done"  # Stop finished while the download is still parked
        gate.set()  # the download comes back AFTER the stop
        await busy
        await settle()
        return t0

    t0 = run(scenario())
    assert len(stops) == 1 and stops[0] - t0 < 1.0
    photo = next(m for m in messages().values() if m["kind"] == "files")
    assert (photo["state"], photo["reason"]) == ("dropped", "stopped")
    assert script.bodies == [] and ask_orchestrator._RUNNING == {}
    run(hq_inbound.work_once(time.time() + 10))
    said = [b["text"] for b in replies(tg)]
    assert "Stopped HQ's work. 0 running, 0 waiting. Messages set aside: 1." in said
    tg.push(text="are you there?")  # a message after the stop is used as ever
    run(cycle(iid))
    assert len(script.bodies) == 1


def test_a_stop_during_begin_lets_it_resume_and_its_turn_never_reaches_the_model(
    tg, model, monkeypatch
):
    script = model(answer("never"))
    iid = tg_route()
    switch_on(iid)
    real_begin = ask_orchestrator.begin
    began: list[str] = []

    async def scenario() -> None:
        gate = asyncio.Event()
        entered = asyncio.Event()

        async def parked_begin(*a, **k):
            entered.set()
            await gate.wait()  # parked INSIDE the admission's begin, past its last check
            out = await real_begin(*a, **k)
            began.append(a[1])
            return out

        real_stop = ask_orchestrator.stop

        async def slow_stop(*a, **k):
            await asyncio.sleep(0.5)  # a stop that awaits leaves the turn time to reach the model
            return await real_stop(*a, **k)

        monkeypatch.setattr(ask_orchestrator, "begin", parked_begin)
        tg.push(text="restart the backups")
        await hq_inbound.poll_once(iid)
        busy = asyncio.create_task(hq_inbound.work_once(time.time() + 10))
        await asyncio.wait_for(entered.wait(), 5)
        tg.push(text="stop")
        await hq_inbound.poll_once(iid)  # the stop runs to its end while begin is parked
        monkeypatch.setattr(ask_orchestrator, "stop", slow_stop)
        gate.set()  # the parked begin resumes: it is not cancelled, and launches its turn
        await busy
        await settle()

    run(scenario())
    assert len(began) == 1  # the turn was launched after the stop...
    assert script.bodies == []  # ...and flagged before its first model request
    assert ask_orchestrator._RUNNING == {}
    msgs = hq_inbound.read_strict()["messages"].values()
    assert [v["reason"] for v in msgs if v["state"] == "dropped"] == ["stopped"]
    run(hq_inbound.work_once(time.time() + 10))
    said = [b["text"] for b in replies(tg)]
    assert not any(t.startswith("never") for t in said)


def test_an_off_and_on_while_an_admission_waits_on_a_download_starts_nothing(
    tg, model, monkeypatch
):
    script = model(answer("never"))
    iid = tg_route()
    switch_on(iid)

    async def scenario() -> None:
        gate = asyncio.Event()

        async def slow(*a, **k):
            await gate.wait()
            return ["att_1"], 0

        monkeypatch.setattr(hq_inbound, "_fetch_files", slow)
        tg.files["photos/big.jpg"] = PHOTO
        tg.push(photo=[{"file_id": "big", "file_size": 9, "width": 1}])
        await hq_inbound.poll_once(iid)
        busy = asyncio.create_task(hq_inbound.work_once(time.time() + 10))
        await asyncio.sleep(0.1)
        await asyncio.to_thread(hq_inbound.set_switch, iid, False, 0)
        await asyncio.to_thread(switch_on, iid)
        gate.set()
        await busy
        await settle()

    run(scenario())
    photo = next(m for m in messages().values() if m["kind"] == "files")
    assert (photo["state"], photo["reason"]) == ("dropped", "route_off")
    assert script.bodies == [] and replies(tg) == []


# ---- Matrix (slice 3) ----------------------------------------------------------------------------


def _mx_on() -> str:
    iid = mx_route()
    switch_on(iid)
    return iid


def mx_replies(p: Telegram) -> list[dict]:
    return [b for k, _p, b in p.requests if k == "send"]


def test_a_matrix_message_from_the_pinned_member_is_an_hq_turn_answered_in_the_room(tg, model):
    model(answer("Rent came in."))
    iid = _mx_on()
    tg.say(body="how much rent came in?")
    run(cycle(iid))
    (m,) = messages().values()
    turn = ask_orchestrator.turn_views(ask_store.read(m["cid"]))[0]
    assert turn["via"] == "matrix" and turn["question"] == "how much rent came in?"
    assert ask_store.read(m["cid"])[0].get("channel") == "matrix"
    (sent,) = mx_replies(tg)
    assert sent["body"].startswith("Rent came in.") and m["reply"]["state"] == "sent"
    # Its own reply comes back in the next sync and is never recorded.
    tg.timeline.append({"type": "m.room.message", "event_id": "$own", "sender": BOT,
                        "origin_server_ts": int(time.time() * 1000) + 2000,
                        "content": {"msgtype": "m.text", "body": sent["body"]}})  # fmt: skip
    run(cycle(iid))
    assert len(messages()) == 1 and len(mx_replies(tg)) == 1


def test_matrix_drops_another_sender_an_edit_and_a_room_whose_members_changed(tg, model):
    script = model(answer("unused"))
    iid = _mx_on()
    tg.say(sender=EVE, body="hi from eve")
    tg.say(body="* edited", **{"m.relates_to": {"rel_type": "m.replace", "event_id": "$x"}})
    run(cycle(iid))
    tg.members = [BOT, ME, EVE]
    tg.say(body="now with three people")
    run(cycle(iid))
    tg.members_status = 500
    tg.say(body="members can't be read")
    run(cycle(iid))
    ms = [messages()[k] for k in sorted(messages(), key=lambda k: int(k.split("|")[1]))]
    assert [m["reason"] for m in ms] == [
        "other_sender", "unsupported", "members_changed", "members_unknown"
    ]  # fmt: skip
    assert all(m["state"] == "dropped" and m["text"] == "" for m in ms)
    assert mx_replies(tg) == [] and script.bodies == []


def test_a_lost_matrix_token_reads_again_but_records_nothing_twice(tg, model):
    script = model(answer("one"))
    iid = _mx_on()
    tg.say(body="first")
    run(cycle(iid))

    def forget(d):
        del d["cursor"][f"{iid}#since"]

    hq_inbound._mutate(forget)
    run(cycle(iid))
    assert tg.syncs.count(None) == 2  # an initial sync again
    assert len(messages()) == 1 and len(script.bodies) == 1 and len(mx_replies(tg)) == 1


def test_a_matrix_reply_to_hqs_answer_is_read_without_its_quoted_fallback(tg, model):
    script = model(answer("Two backups ran."), answer("The second one is from 02:00."))
    iid = _mx_on()
    tg.say(body="did the backups run?")
    run(cycle(iid))
    (key,) = messages()
    first = messages()[key]["reply"]["message_id"]
    tg.say(body="> <@hq:example.org> Two backups ran.\n\nwhen was the second one?",
           **{"m.relates_to": {"m.in_reply_to": {"event_id": first}}})  # fmt: skip
    run(cycle(iid))
    assert script.bodies[1]["messages"][-1]["content"].startswith("when was the second one?")
    assert mx_replies(tg)[-1]["body"].startswith("The second one is from 02:00.")


def test_a_matrix_image_arrives_as_an_attachment_on_the_inbound_fence(tg, model):
    model(answer("Filed."))
    tg.files["abc123"] = PHOTO
    iid = _mx_on()
    tg.say(msgtype="m.image", body="meter.png", url="mxc://example.org/abc123",
           info={"size": len(PHOTO)})  # fmt: skip
    run(cycle(iid))
    (m,) = messages().values()
    turn = ask_orchestrator.turn_views(ask_store.read(m["cid"]))[0]
    assert [(a["name"], a["size"]) for a in turn["attachments"]] == [("meter.png", len(PHOTO))]
    assert tg.downloads == ["abc123"]
    bound = connector_http.Bound(
        instance_id="c_000000000001", generation=1, origin="https://matrix.example.org",
        auth_scheme="bearer", label="Matrix", adapter="matrix-cs", for_read=False,
    )  # fmt: skip
    for path in (
        "/_matrix/client/v3/sync",
        f"/_matrix/client/v3/rooms/{DM}/messages",
        "/_matrix/client/v1/media/download/a.org/b",
    ):
        with pytest.raises(connector_http.ConnectorError) as e:
            run(connector_http._request(bound, "GET", path, reply="text"))
        assert e.value.code == "refused"


@pytest.mark.parametrize(
    "between, sends, state",
    [("same", 2, "sent"), ("changed", 1, "unconfirmed"), ("unknown", 1, "unconfirmed")],
)
def test_a_matrix_repeat_after_an_unconfirmed_send_reads_the_room_again(
    tg, model, between, sends, state
):
    model(answer("done"))
    iid = _mx_on()
    tg.say(body="hello")
    run(hq_inbound.poll_once(iid))
    key = next(iter(messages()))
    run(admit_only(key))
    tg.send_status = 500  # the first send's end is unknown: Matrix may repeat it (same txn id)

    def change() -> None:
        tg.on_send = None
        tg.send_status = 200
        if between == "changed":
            tg.members = [BOT, ME, EVE]
        elif between == "unknown":
            tg.members_status = 500

    tg.on_send = change
    run(hq_inbound.work_once(time.time() + 10))
    assert len(mx_replies(tg)) == sends  # no repeat into a room that changed or can't be read
    assert messages()[key]["reply"]["state"] == state


def test_a_limited_matrix_sync_reads_its_gap_back_in_order_and_a_stop_in_it_runs(
    tg, model, monkeypatch
):
    from agent_sessions.connectors.adapters import matrix

    script = model(answer("Heating is at 19."))
    monkeypatch.setattr(matrix, "SYNC_LIMIT", 1)
    iid = _mx_on()
    tg.say(body="restart the backups")
    tg.say(body="stop")
    tg.say(body="what is the heating at?")
    run(cycle(iid))
    assert tg.backfills == ["p2", "p1"]  # the two the sync left out, read back
    ms = [messages()[k] for k in sorted(messages(), key=lambda k: int(k.split("|")[1]))]
    assert [m["kind"] for m in ms] == ["text", "command", "text"]  # in the room's order
    assert (ms[0]["state"], ms[0]["reason"]) == ("dropped", "stopped")
    assert ms[2]["state"] == "admitted" and len(script.bodies) == 1
    assert script.bodies[0]["messages"][-1]["content"].startswith("what is the heating at?")


@pytest.mark.parametrize("pages", [4, 1])
def test_an_empty_backfill_page_is_read_past_and_never_closes_the_gap(
    tg, model, monkeypatch, pages
):
    from agent_sessions.connectors.adapters import matrix

    script = model(answer("Heating is at 19."))
    monkeypatch.setattr(matrix, "SYNC_LIMIT", 1)
    monkeypatch.setattr(matrix, "BACKFILL_PAGES", pages)
    tg.empty_pages = {"p2"}
    iid = _mx_on()
    tg.say(body="restart the backups")
    tg.say(body="stop")
    tg.say(body="what is the heating at?")
    run(cycle(iid))
    ms = [messages()[k] for k in sorted(messages(), key=lambda k: int(k.split("|")[1]))]
    if pages == 4:  # read on past the empty page: the stop and what came before it are found
        assert tg.backfills == ["p2", "p2e", "p1"]
        assert [m["kind"] for m in ms] == ["text", "command", "text"]
        assert (ms[0]["state"], ms[0]["reason"]) == ("dropped", "stopped")
        assert ms[2]["state"] == "admitted" and len(script.bodies) == 1
    else:  # the budget ends on the empty page: the gap is open, so nothing from it runs
        assert tg.backfills == ["p2"]
        assert [(m["kind"], m["state"]) for m in ms] == [("text", "done")]
        assert script.bodies == []
        assert any(b["body"].startswith(hq_inbound.GAP_LINE) for b in mx_replies(tg))


def test_a_matrix_gap_that_cant_be_read_back_runs_nothing_but_its_stop(tg, model, monkeypatch):
    from agent_sessions.connectors.adapters import matrix

    script = model(answer("never"))
    monkeypatch.setattr(matrix, "SYNC_LIMIT", 1)
    monkeypatch.setattr(matrix, "BACKFILL_PAGES", 1)
    iid = _mx_on()
    for body in ("first", "second", "stop", "third"):
        tg.say(body=body)
    run(cycle(iid))
    assert tg.backfills == ["p3"]  # one page: "stop"; "first" and "second" are not reached
    ms = [messages()[k] for k in sorted(messages(), key=lambda k: int(k.split("|")[1]))]
    assert [(m["kind"], m["state"]) for m in ms] == [("command", "done"), ("text", "done")]
    assert ms[1]["text"] == "" and script.bodies == []
    (said,) = [b["body"] for b in mx_replies(tg) if b["body"].startswith("More messages")]
    assert said.startswith(hq_inbound.GAP_LINE)
    assert hq_inbound.read_strict()["cursor"][f"{iid}#since"] == "s4"  # the cursor moves on


def test_a_matrix_question_is_answered_while_hqs_own_work_is_paused(tg, model):
    from agent_sessions import hq_safeguards

    script = model(answer("Rent came in."))
    iid = _mx_on()
    run(hq_safeguards.stop("app"))  # HQ's own work paused
    assert hq_safeguards.paused() is not None
    tg.say(body="how much rent came in?")
    run(cycle(iid))
    assert len(script.bodies) == 1  # the Commander's own question still gets its model call
    assert mx_replies(tg)[-1]["body"].startswith("Rent came in.")
    assert hq_safeguards.usage()["model_calls_day"] == 0  # and is not counted as HQ's own
    assert hq_safeguards.take_model_call("self") != ""  # HQ's own work stays refused


def test_a_matrix_reply_is_not_sent_once_the_room_changed(tg, model):
    model(answer("done"))
    iid = _mx_on()
    tg.say(body="hello")
    run(hq_inbound.poll_once(iid))
    key = next(iter(messages()))
    run(admit_only(key))
    tg.members = [BOT, ME, EVE]
    run(hq_inbound.work_once(time.time() + 10))
    assert messages()[key]["reply"] == {"state": "failed", "code": "destination_changed"}
    assert mx_replies(tg) == []
