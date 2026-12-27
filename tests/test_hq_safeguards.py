"""HQ's backstops (#2740, epic #2494 N5/N6 of comment 163551): Stop, the runaway pause and the
"Ask me before …" list.

Pinned here: the settings document (defaults, compare-and-set, validation, an unreadable document
is never overwritten, a secret never enters the list) and its routes (HQ can never write them,
stop or resume itself); only HQ's own turns are counted (the Commander's never); each limit trips
the pause with exactly one notice, 0 turns a limit off, Resume starts the counts over; the pause
refuses at the gate and at every admission; Stop pauses, runs the lanes' hooks and stops every
turn; the stop word; and the turn path end to end: the list rides the request as data, a paused
own act does not run and HQ is told why, with no new card.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import json
import time

import pytest

from agent_sessions import (
    asgi_call,
    ask_orchestrator,
    ask_store,
    hq_acts,
    hq_safeguards,
    notifications,
    projects,
    prompts,
    template_secrets,
)
from test_ask_operations import (  # noqa: F401 — fixtures are used by name
    _card,
    _project,
    _result,
    ai,
    answer,
    app,
    call,
    calls,
    live,
)
from test_hq_authority import _operator, _set

OWN = "initiative"  # a turn HQ started itself: its own work


def _rename(name="new") -> dict:
    return {"id": "p3", "kind": "operation", "op": "project.rename", "target": "x",
            "fields": {"name": name}, "state": "pending"}  # fmt: skip


def _message(text="hello") -> dict:
    return {"id": "p1", "kind": "message", "instance_id": "i1", "connector": "Mail",
            "recipient": {"id": "r1", "label": "Alice", "kind": "user"}, "text": text}  # fmt: skip


def _limits(**kw) -> dict:
    return hq_safeguards.update({"revision": hq_safeguards.view()["revision"], "limits": kw})


@pytest.fixture
def notices(monkeypatch):
    seen: list[dict] = []

    def add(**kw):
        seen.append(kw)
        return None

    monkeypatch.setattr(notifications, "add", add)
    return seen


# ---- the document --------------------------------------------------------------------------------


def test_defaults_are_the_documented_limits_an_empty_list_and_no_pause():
    v = hq_safeguards.view()
    assert v["revision"] == 0 and v["unreadable"] is False
    assert v["limits"] == {"turns_hour": 10, "sends_hour": 20, "starts_hour": 10,
                           "acts_10min": 30, "repeats_hour": 3, "model_calls_day": 400}  # fmt: skip
    assert v["ask_before"] == [] and v["paused"] is None
    assert hq_safeguards.ask_before_note() == ""


def test_update_is_a_compare_and_set_and_validates():
    v = hq_safeguards.update({"revision": 0, "limits": {"sends_hour": 5, "acts_10min": 0}})
    assert v["revision"] == 1 and v["limits"]["sends_hour"] == 5 and v["limits"]["acts_10min"] == 0
    assert v["limits"]["starts_hour"] == 10
    with pytest.raises(hq_safeguards.SafeguardsError) as e:
        hq_safeguards.update({"revision": 0, "limits": {"sends_hour": 6}})
    assert e.value.status == 409
    for bad in (
        {"revision": 1},
        {"revision": 1, "limits": {"nope": 1}},
        {"revision": 1, "limits": {"sends_hour": -1}},
        {"revision": 1, "limits": {"sends_hour": True}},
        {"revision": 1, "limits": {"sends_hour": hq_safeguards.LIMIT_MAX + 1}},
        {"revision": 1, "ask_before": "deleting files"},
        {"revision": 1, "ask_before": [""]},
        {"revision": 1, "ask_before": ["x" * (hq_safeguards.ASK_BEFORE_CHARS + 1)]},
        {"revision": 1, "ask_before": ["a"] * (hq_safeguards.ASK_BEFORE_MAX + 1)},
        {"revision": "1", "ask_before": []},
        {"revision": 1, "ask_before": [], "other": 1},
    ):
        with pytest.raises(hq_safeguards.SafeguardsError) as e:
            hq_safeguards.update(bad)
        assert e.value.status == 422, bad
    items = ["  sending to people  outside ", "deleting files", "deleting files"]
    v = hq_safeguards.update({"revision": 1, "ask_before": items})
    assert v["ask_before"] == ["sending to people outside", "deleting files"]


def test_the_list_never_holds_a_stored_secret():
    template_secrets.register_typed(["hunter2-correct-horse"])
    with pytest.raises(hq_safeguards.SafeguardsError) as e:
        hq_safeguards.update({"revision": 0, "ask_before": ["password=hunter2-correct-horse"]})
    assert e.value.status == 422 and hq_safeguards.view()["ask_before"] == []


def test_an_unreadable_document_fails_closed_and_is_never_overwritten():
    ask_store.root().mkdir(parents=True, exist_ok=True)
    hq_safeguards.path().write_text("{not json")
    v = hq_safeguards.view()
    assert v["unreadable"] is True and v["limits"] == hq_safeguards.LIMITS
    with pytest.raises(hq_safeguards.SafeguardsError) as e:
        hq_safeguards.update({"revision": 0, "ask_before": ["x"]})
    assert e.value.status == 503 and hq_safeguards.path().read_text() == "{not json"
    # HQ's own acts and model calls are refused; the Commander's own still go.
    assert hq_safeguards.take_act(_rename(), OWN) == hq_safeguards.UNREADABLE_REASON
    assert hq_safeguards.take_model_call(OWN) == hq_safeguards.UNREADABLE_REASON
    assert hq_safeguards.take_act(_rename(), None) == ""
    assert hq_safeguards.ask_before_note() == prompts.for_model(hq_safeguards.ASK_BEFORE_UNREADABLE)


def test_an_unreadable_pause_reads_as_paused():
    ask_store.root().mkdir(parents=True, exist_ok=True)
    hq_safeguards.pause_path().write_text("[1, 2")
    assert hq_safeguards.paused()["by"] == "unreadable"
    assert hq_safeguards.take_act(_rename(), OWN) == hq_safeguards.PAUSE_REASON
    hq_safeguards.resume()
    assert hq_safeguards.paused() is None


def test_routes_read_write_and_never_from_hq(live, monkeypatch):
    r = live.c.get("/api/hq/safeguards")
    assert r.status_code == 200 and r.json()["revision"] == 0
    r = live.c.put("/api/hq/safeguards", json={"revision": 0, "ask_before": ["deleting files"]},
                   headers=live.hdr)  # fmt: skip
    assert r.status_code == 200 and r.json()["ask_before"] == ["deleting files"]
    r = live.c.put("/api/hq/safeguards", json={"revision": 0, "ask_before": []}, headers=live.hdr)
    assert r.status_code == 409
    no_csrf = {k: v for k, v in live.hdr.items() if k != "X-CSRF-Token"}
    for method, url in (("PUT", "/api/hq/safeguards"), ("POST", "/api/hq/stop"),
                        ("POST", "/api/hq/resume")):  # fmt: skip
        r = live.c.request(method, url, json={"revision": 1, "ask_before": []}, headers=no_csrf)
        assert r.status_code in (401, 403), url
    # HQ's own in-process request, with the operator's valid identity, is refused: it can't edit
    # the list or the limits, stop itself or resume itself.
    hq_safeguards._pause("a test pause", "guard")
    for method, url, body in (
        ("PUT", "/api/hq/safeguards", {"revision": 1, "ask_before": []}),
        ("POST", "/api/hq/stop", {}),
        ("POST", "/api/hq/resume", {}),
    ):
        r = asyncio.run(asgi_call.call(live.app, _operator(live), method, url, body))
        assert r.status == 403, url
    v = hq_safeguards.view()
    assert v["ask_before"] == ["deleting files"] and v["paused"]["by"] == "guard"
    r = live.c.post("/api/hq/resume", json={}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["paused"] is None


# ---- the runaway guard ---------------------------------------------------------------------------


def test_the_commanders_own_turns_are_never_counted(notices):
    _limits(acts_10min=1, repeats_hour=1, model_calls_day=1)
    for via in (None, "call", "card", "telegram", "matrix"):
        for _ in range(5):
            assert hq_safeguards.take_act(_rename(), via) == ""
            assert hq_safeguards.take_model_call(via) == ""
    assert hq_safeguards.usage()["acts_10min"] == 0 and notices == []


@pytest.mark.parametrize(
    ("limit", "rows"),
    [
        ("acts_10min", [_rename(f"n{i}") for i in range(4)]),
        ("repeats_hour", [_rename()] * 4),
        ("sends_hour", [_message(f"m{i}") for i in range(4)]),
        ("starts_hour", [{"kind": "session", "brief": f"b{i}"} for i in range(4)]),
    ],
)
def test_each_limit_pauses_hq_once_with_one_notice(notices, limit, rows):
    _limits(**{"acts_10min": 100, "repeats_hour": 100, limit: 3})
    for row in rows[:3]:
        assert hq_safeguards.take_act(row, OWN) == ""
    why = hq_safeguards.take_act(rows[3], OWN)
    assert why == hq_safeguards.TRIPS[limit].format(n=3) + ", so it paused itself"
    assert hq_safeguards.paused()["by"] == "guard"
    # Paused: every later act and model call of HQ's own is refused, and no second notice.
    assert hq_safeguards.take_act(_rename("later"), OWN) == hq_safeguards.PAUSE_REASON
    assert hq_safeguards.take_model_call(OWN) == hq_safeguards.PAUSE_REASON
    (n,) = notices
    assert n["title"] == "HQ paused itself" and n["action_id"].startswith("hq-pause:")
    assert hq_safeguards.TRIPS[limit].format(n=3) in n["reason"] and n["once"] is True
    # Resume: the counts start over, so it doesn't trip again at once.
    hq_safeguards.resume()
    assert hq_safeguards.paused() is None
    assert hq_safeguards.take_act(rows[3], OWN) == ""


def test_the_daily_model_calls_pause_hq(notices):
    _limits(model_calls_day=2)
    assert hq_safeguards.take_model_call(OWN) == "" and hq_safeguards.take_model_call(OWN) == ""
    assert hq_safeguards.take_model_call(OWN).startswith("HQ made 2 model calls")
    assert len(notices) == 1 and hq_safeguards.paused() is not None


def test_zero_turns_a_limit_off(notices):
    _limits(acts_10min=0, repeats_hour=0)
    for _ in range(50):
        assert hq_safeguards.take_act(_rename(), OWN) == ""
    assert notices == [] and hq_safeguards.usage()["repeats_hour"] == 50


def _seed(**windows) -> None:
    ask_store.root().mkdir(parents=True, exist_ok=True)
    hq_safeguards.ledger_path().write_text(json.dumps(windows))


def test_every_accepted_limit_is_counted_exactly_at_the_top_of_the_range(notices):
    """#2776 review: the ledger keeps LEDGER_MAX entries a window, so no limit Settings accepts
    may be above it, or the limit never engages."""
    top = hq_safeguards.LIMIT_MAX
    assert hq_safeguards.LEDGER_MAX >= top
    now = time.time() - 1
    _limits(model_calls_day=top)
    _seed(model_calls_day=[now] * top)
    assert hq_safeguards.usage()["model_calls_day"] == top
    assert hq_safeguards.take_model_call(OWN).startswith(f"HQ made {top} model calls")
    assert hq_safeguards.paused() is not None and len(notices) == 1
    hq_safeguards.resume()
    _limits(acts_10min=top, repeats_hour=0)
    _seed(acts_10min=[now] * top)
    assert hq_safeguards.take_act(_rename(), OWN).startswith(f"HQ acted on its own {top} times")
    hq_safeguards.resume()
    _limits(turns_hour=top)
    _seed(turns_hour=[now] * top)
    assert hq_safeguards.take("turn").startswith(f"HQ already started {top} turns")


def test_a_stored_limit_above_the_range_loads_as_the_most_it_can_count(notices):
    ask_store.root().mkdir(parents=True, exist_ok=True)
    doc = {"revision": 3, "limits": {"model_calls_day": 6000}}
    hq_safeguards.path().write_text(json.dumps(doc))
    assert hq_safeguards.view()["limits"]["model_calls_day"] == hq_safeguards.LIMIT_MAX
    _seed(model_calls_day=[time.time() - 1] * hq_safeguards.LIMIT_MAX)
    assert hq_safeguards.take_model_call(OWN) != "" and hq_safeguards.paused() is not None


def test_a_full_loop_check_fails_closed_rather_than_forget_an_act(notices):
    """The loop check keeps every act of the hour in one list. Full while the repeats limit is
    on: the next act trips instead of pushing out an act still in its hour."""
    now = time.time() - 1
    full = [[now, f"{i:064x}"] for i in range(hq_safeguards.LEDGER_MAX)]
    _limits(acts_10min=0)
    _seed(repeats_hour=full)
    why = hq_safeguards.take_act(_rename(), OWN)
    n = hq_safeguards.LEDGER_MAX
    assert why == hq_safeguards.TRIPS["repeats_full"].format(n=n) + ", so it paused itself"
    assert len(notices) == 1
    hq_safeguards.resume()
    _limits(repeats_hour=0)
    _seed(repeats_hour=full)
    assert hq_safeguards.take_act(_rename(), OWN) == "" and notices[1:] == []


def test_a_lane_takes_its_turn_budget_and_is_held_without_a_pause(notices):
    """`take("turn")` (#2726's self-started turns): over the limit it holds and the lane says so;
    it neither pauses nor notifies. Paused, unreadable or an unknown kind: held (no allow stub)."""
    _limits(turns_hour=2)
    assert hq_safeguards.take("turn") == "" and hq_safeguards.take("turn") == ""
    assert hq_safeguards.take("turn") == (
        "HQ already started 2 turns on its own in the last hour, its limit"
    )
    assert hq_safeguards.paused() is None and notices == []
    assert hq_safeguards.usage()["turns_hour"] == 2
    assert hq_safeguards.take("initiative_turn").startswith("HQ has no limit called")
    _limits(turns_hour=0)
    assert hq_safeguards.take("turn") == ""
    hq_safeguards._pause("a test pause", "guard")
    assert hq_safeguards.take("turn") == hq_safeguards.PAUSE_REASON
    hq_safeguards.resume()
    hq_safeguards.path().write_text("{")
    assert hq_safeguards.take("turn") == hq_safeguards.UNREADABLE_REASON


def test_the_pause_is_read_again_at_every_admission():
    act = hq_acts.Act(_Grant(), {"via": OWN})
    assert act.admits(_rename()) == ""
    hq_safeguards._pause("a test pause", "guard")
    assert act.admits(_rename()) == hq_safeguards.PAUSE_REASON
    # The Commander's own act runs while HQ is paused.
    assert hq_acts.Act(_Grant(), {"via": None}).admits(_rename()) == ""
    assert hq_safeguards.admits(None) == ""


class _Grant:
    def admits(self, klass, tainted=False):
        return ""


# ---- Stop ----------------------------------------------------------------------------------------


def test_stop_pauses_runs_every_hook_and_stops_every_turn(monkeypatch, notices):
    ran: list[str] = []

    async def stop_all():
        ran.append("turns")
        return {"stopped": 2, "withdrawn": 1}

    async def lane():
        ran.append("lane")

    def broken():
        raise RuntimeError("x")

    monkeypatch.setattr(ask_orchestrator, "stop_all", stop_all)
    monkeypatch.setattr(hq_safeguards, "_STOP_HOOKS", [])
    hq_safeguards.register_stop_hook(broken)
    hq_safeguards.register_stop_hook(lane)
    hq_safeguards.register_stop_hook(lane)
    out = asyncio.run(hq_safeguards.stop("messenger"))
    assert ran == ["lane", "turns"]
    assert out["stopped"] == 2 and out["paused"]["reason"] == "you stopped HQ from a messenger"
    assert hq_safeguards.take_act(_rename(), OWN) == hq_safeguards.PAUSE_REASON
    # The Commander stopped it: no "paused itself" notice.
    assert notices == []
    # Idempotent: a second Stop keeps the first pause.
    again = asyncio.run(hq_safeguards.stop("app"))
    assert again["paused"]["at"] == out["paused"]["at"]


def test_stop_still_stops_the_running_work_when_the_pause_cannot_be_saved(live, monkeypatch):
    """#2776 review: a full disk or a read-only store must not keep Stop from stopping."""
    ran: list[str] = []

    async def stop_all():
        ran.append("turns")
        return {"stopped": 1, "withdrawn": 0}

    def no_disk(reason, by):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(ask_orchestrator, "stop_all", stop_all)
    monkeypatch.setattr(hq_safeguards, "_STOP_HOOKS", [])
    monkeypatch.setattr(hq_safeguards, "_pause", no_disk)
    hq_safeguards.register_stop_hook(lambda: ran.append("lane"))
    out = asyncio.run(hq_safeguards.stop("app"))
    assert ran == ["lane", "turns"]
    assert out["paused"] is None and out["pause_failed"] is True and out["stopped"] == 1
    ran.clear()
    r = live.c.post("/api/hq/stop", json={}, headers=live.hdr)
    assert r.status_code == 503 and r.json()["detail"] == hq_safeguards.PAUSE_FAILED
    assert r.json()["pause_failed"] is True and ran == ["lane", "turns"]


def test_the_stop_route_stops(live, monkeypatch):
    async def stop_all():
        return {"stopped": 0, "withdrawn": 0}

    monkeypatch.setattr(ask_orchestrator, "stop_all", stop_all)
    r = live.c.post("/api/hq/stop", json={}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["paused"]["reason"] == "you stopped HQ"
    assert r.json()["pause_failed"] is False
    assert live.c.get("/api/hq/safeguards").json()["paused"]["by"] == "app"


@pytest.mark.parametrize(
    ("text", "yes"),
    [("stop", True), ("Stop!", True), (" STOPP. ", True), ("halt", True), ("stop  HQ", True),
     ("Cancel all", True), ("stop the build", False), ("don't stop", False), ("", False),
     (None, False), ("stop" * 20, False)],
)  # fmt: skip
def test_the_stop_word_is_the_whole_message(text, yes):
    assert hq_safeguards.is_stop_word(text) is yes


# ---- Ask me before … and the turn path -----------------------------------------------------------


def test_the_list_rides_hqs_request_as_the_commanders_words(live, ai):
    hq_safeguards.update({"revision": 0, "ask_before": ["sending to people outside"]})
    script = ai(answer("Sure."))
    cid = live.new()
    live.ask(cid, "hi")
    sent = json.dumps(script.bodies[0]["messages"])
    assert "ask_me_before" in sent and "- sending to people outside" in sent
    # It is data after the Commander's words, never a system prompt.
    systems = [m for m in script.bodies[0]["messages"] if m["role"] == "system"]
    assert all("sending to people outside" not in str(m["content"]) for m in systems)


def test_an_own_act_while_paused_does_not_run_and_hq_is_told_why(live, ai, monkeypatch):
    # A typed turn stands in for HQ's own turn here: only the via decides what is counted.
    monkeypatch.setattr(hq_safeguards, "COMMANDER_VIAS", frozenset())
    # The turn's own model calls go on (that check has its own test); the act's gate refuses.
    monkeypatch.setattr(hq_safeguards, "take_model_call", lambda via: "")
    _set("standard")
    pid = _project(live, "scratch")
    hq_safeguards._pause("a test pause", "guard")
    script = ai(
        calls(("list_projects", {})),
        call("propose_project_change", {"action": "rename", "project_index": 0, "name": "t2"},
             cid="p"),
        answer("HQ is paused."),
    )  # fmt: skip
    cid = live.new()
    live.ask(cid, "rename it")
    assert projects.load()[pid].name == "scratch"
    result = _result(script)
    assert result["ran"] is False and result["why_not"] == hq_safeguards.PAUSE_REASON
    assert hq_acts.recent() == []
    # The staged entry is the one the tool already made; nothing new was added for it.
    assert len(ask_store.read_proposals(cid)) == 1


def test_an_own_turn_ends_at_its_model_call_while_paused(live, ai, monkeypatch):
    monkeypatch.setattr(hq_safeguards, "COMMANDER_VIAS", frozenset())
    hq_safeguards._pause("a test pause", "guard")
    script = ai(answer("never"))
    cid = live.new()
    live.ask(cid, "hi")
    assert script.bodies == []
