"""Close a session (#2489): a webhook closes the finished session an automation started for the same
item, through the one close path (`automation_runner.close_if_done`).

Read `docs/invariants/actions.md`.
"""

from __future__ import annotations

import asyncio
import copy
import json
import time
import uuid

import pytest

from agent_sessions import (
    automation_effect_lock,
    automation_runner,
    mission_structured,
    native_runtime,
    structured_runtime,
    webhook_actions,
    webhooks,
)
from agent_sessions import automations as model
from agent_sessions import automations_store as store
from agent_sessions import templates as tstore
from agent_sessions.routes import automations as routes
from agent_sessions.routes import sessions as session_routes

pytestmark = pytest.mark.anyio
SHA_A, SHA_B = "a" * 40, "b" * 40
ONCE = ["repository.full_name", "pull_request.number", "pull_request.head.sha"]
MATCH = {
    "repo": {"path": "repository.full_name", "type": "text"},
    "number": {"path": "pull_request.number", "type": "number"},
}
HEAD = {"sha": {"path": "pull_request.head.sha", "type": "text"}}
WHEN = [{"path": "review.user.login", "op": "is", "value": "reviewer"}]
WAIT = automation_runner.CLOSE_REQUEST_WAIT_S


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def world(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setattr(automation_effect_lock, "WRITER_WAIT_S", 0.3)
    folder = tmp_path / "work"
    folder.mkdir()

    class Prov:
        engine_id = "claude-api"

    class Manifest:
        runtime = "api"

    r = automation_runner
    monkeypatch.setattr(r.engines, "get", lambda _e: Prov())
    monkeypatch.setattr(r.engines, "manifest_of", lambda _e: Manifest())
    monkeypatch.setattr(mission_structured, "is_api", lambda _p: True)
    monkeypatch.setattr(r, "client_settings_state", lambda _a: (True, ""))
    monkeypatch.setattr(r, "target_state", lambda _e: (True, ""))
    monkeypatch.setattr(r, "folder_ok", lambda _f: (True, ""))
    r._TASKS.clear()
    w = {"folder": folder, "snaps": {}, "archived": [], "live": None, "declined": []}

    async def snapshot(key):
        snap = w["snaps"].get(key)
        if snap is None:
            raise structured_runtime.StructuredError(404, "unknown session")
        return snap

    async def archive_key(key, *, precondition=None):
        if precondition is not None and not await precondition():
            return False, "the session changed"
        w["archived"].append(key)
        w["snaps"].pop(key, None)
        return True, None

    async def decline(*a, **_k):
        w["declined"].append(a)

    monkeypatch.setattr(structured_runtime, "snapshot", snapshot)
    monkeypatch.setattr(session_routes, "archive_key", archive_key)
    monkeypatch.setattr(native_runtime, "_live_worker", lambda _n: w["live"])
    monkeypatch.setattr(native_runtime, "quiet_since", lambda _e, _n: time.time() - 3600)
    monkeypatch.setattr(r, "_decline_unanswered", decline)
    yield w
    r._TASKS.clear()


def _enable(aid: str) -> str:
    pub = routes.public(store.get(aid))
    routes._enable(
        aid, {"revision": pub["revision"], "consent": True, "scope_digest": pub["scope_digest"]}
    )
    return aid


def _source(world, *, close=False, once=ONCE, name="Review every pull request") -> str:
    t = tstore.create_template(
        {
            "name": f"r{uuid.uuid4().hex[:6]}",
            "body": "{{repo}} {{number}} {{sha}}",
            "fields": [{"name": "repo"}, {"name": "number"}, {"name": "sha"}],
        }
    )
    action = {
        "kind": "start_session",
        "engine": "claude-api",
        "folder": str(world["folder"]),
        "message": {"template_id": t["id"], "values": {}, "from_delivery": {**MATCH, **HEAD}},
    }
    if close:
        action["close_when_done"] = True
    wid = webhooks.create(f"w{uuid.uuid4().hex[:6]}")[0]["id"]
    trigger = {"kind": "webhook", "webhook_id": wid}
    if once:
        trigger["once_per"] = once
    return _enable(routes._create({"name": name, "trigger": trigger, "action": action})["id"])


def _closer_config(source: str, match=None, *, when=WHEN, trigger=None) -> dict:
    wid = webhooks.create(f"w{uuid.uuid4().hex[:6]}")[0]["id"]
    trig = trigger or {"kind": "webhook", "webhook_id": wid, "when": when}
    return {
        "name": "Close the review",
        "trigger": trig,
        "action": {
            "kind": "plugin",
            "plugin": "close_session",
            "version": 1,
            "inputs": {"automation_id": source},
            "from_delivery": MATCH if match is None else match,
        },
    }


def _closer(source: str, match=None) -> str:
    return _enable(routes._create(_closer_config(source, match))["id"])


def _turn(state="completed", kind="operator"):
    return {"kind": kind, "turn_id": "t", "state": state}


def _session(world, source: str, *, repo="o/shop", number="41", sha=SHA_A, age=0.0) -> dict:
    """One started session of ``source``, finished."""
    rid, row = uuid.uuid4().hex, store.get(source)
    key = f"claude-api:{uuid.uuid4()}"
    scope = {k: row[k] for k in ("config", "pins", "consented_scope", "consented_at", "revision")}
    inputs = {"event": "pr", "delivered": {"repo": repo, "number": number, "sha": sha}}
    with store._tx() as con:
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, state, outcome, scope, "
            "inputs, session_key, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
            (
                rid,
                source,
                "webhook",
                "done",
                "ok",
                json.dumps(scope),
                json.dumps(inputs),
                key,
                time.time() - age,
            ),
        )
    world["snaps"][key] = {
        "state": "idle",
        "turns": [_turn()],
        "pending_requests": [],
        "revision": 7,
        "native": {},
    }
    return store.get_run(rid)


def _event(*, repo="o/shop", number=41, sha=SHA_A, login="reviewer", n=0) -> dict:
    return {
        "action": "reviewed",
        "n": n,
        "repository": {"full_name": repo},
        "pull_request": {"number": number, "head": {"sha": sha}},
        "review": {"user": {"login": login}},
    }


async def _deliver(aid: str, payload: dict) -> dict:
    wid = store.webhook_of(aid)
    await webhook_actions.handle(aid, json.dumps(payload).encode(), {}, registry=None, source=wid)
    while automation_runner._TASKS:
        await asyncio.gather(*list(automation_runner._TASKS))
        # A real yield: a done task leaves the set in a callback the loop runs one turn later, and
        # awaiting a finished gather does not yield on Python 3.12 (this hung a CI run).
        await asyncio.sleep(0)
    runs = store.list_runs(aid)["runs"]
    return store.get_run(runs[0]["id"]) if runs else {}


async def _sweep(now=None) -> None:
    for run in await asyncio.to_thread(store.runs_to_close):
        await automation_runner.close_if_done(run, now=now)


def _steps(rid: str) -> dict:
    return {s["step"]: s["detail"] for s in store.get_run(rid)["steps"]}


# ---- what it closes -----------------------------------------------------------------------------


async def test_the_reviewers_event_closes_the_session_for_its_item(world):
    source = _source(world)
    mine, other = _session(world, source), _session(world, source, number="42")
    aid = _closer(source)
    run = await _deliver(aid, _event())
    assert (run["outcome"], run["reason"]) == ("ok", "closing 1 session once finished")
    assert run["inputs"]["item"] == {"number": "41", "repo": "o/shop"}
    assert [r["id"] for r in store.runs_to_close()] == [mine["id"]]
    await _sweep()
    assert world["archived"] == [mine["session_key"]]
    assert "session_closed" in _steps(mine["id"])
    assert _steps(run["id"])["session_closed"].startswith(mine["session_key"])
    assert store.runs_to_close() == [] and store.open_close_requests(mine["id"]) == {}
    assert _steps(other["id"]) == {}


@pytest.mark.parametrize(
    "event",
    [
        {"repo": "o/other"},  # another repository's same number
        {"number": 42},
        {"login": "somebody"},  # a review (or a typed marker) by someone else: not its event
    ],
)
async def test_nothing_else_is_closed_and_that_is_no_failure(world, event):
    source = _source(world)
    mine = _session(world, source)
    aid = _closer(source)
    run = await _deliver(aid, _event(**event))
    if run:
        assert run["outcome"] in ("ok", "ignored")
        if run["outcome"] == "ok":
            assert run["reason"].startswith("nothing to close")
    row = store.get(aid)
    assert (row["consecutive_failures"], row["paused"], row["failure_episode"]) == (0, False, "")
    await _sweep()
    assert world["archived"] == [] and _steps(mine["id"]) == {}


async def test_another_installs_event_finds_nothing(world):
    """Two installs receive the same events: this one started nothing for it."""
    run = await _deliver(_closer(_source(world)), _event())
    assert (run["outcome"], run["reason"][:16]) == ("ok", "nothing to close")


async def test_only_that_automations_sessions_whatever_the_delivery_names(world):
    source, stranger = _source(world), _source(world, name="another one")
    foreign = _session(world, stranger)
    aid = _closer(source)
    payload = {**_event(), "session_key": foreign["session_key"], "automation_id": stranger}
    run = await _deliver(aid, payload)
    assert run["reason"].startswith("nothing to close")


@pytest.mark.parametrize("finished_first", [True, False])
async def test_a_late_review_of_an_older_head_never_stops_a_newer_session_at_work(
    world, finished_first
):
    """Its event carries the NEW head. A newer session that works stays; one that has finished is
    closed, which is the policy the consent states."""
    source = _source(world)
    newer = _session(world, source, sha=SHA_B)
    if not finished_first:
        world["snaps"][newer["session_key"]].update(state="running", turns=[_turn("running")])
    await _deliver(_closer(source, {**MATCH, **HEAD}), _event(sha=SHA_B))
    await _sweep()
    assert world["archived"] == ([newer["session_key"]] if finished_first else [])


async def test_the_commit_narrows_the_match(world):
    source = _source(world)
    old, new = _session(world, source, sha=SHA_A), _session(world, source, sha=SHA_B)
    await _deliver(_closer(source, {**MATCH, **HEAD}), _event(sha=SHA_B))
    await _sweep()
    assert world["archived"] == [new["session_key"]] and _steps(old["id"]) == {}


# ---- the same protections -----------------------------------------------------------------------


@pytest.mark.parametrize(
    "snap, why",
    [
        ({"state": "running", "turns": [_turn("running")]}, "still at work"),
        ({"native": {"background_active": True}}, "still at work"),
        ({"native": {"wakeup": {"at": 1}}}, "still at work"),
        ({"pending_requests": [{"request_id": "r", "turn_id": "t"}]}, "waits on a request"),
    ],
)
async def test_what_is_not_finished_is_waited_for_then_left_open_saying_why(world, snap, why):
    source = _source(world)
    mine = _session(world, source)
    world["snaps"][mine["session_key"]].update(snap)
    run = await _deliver(_closer(source), _event())
    asked = store.open_close_requests(mine["id"])[run["id"]]
    await _sweep(asked + WAIT - 1)
    assert store.open_close_requests(mine["id"]) and "session_left_open" not in _steps(run["id"])
    await _sweep(asked + WAIT)
    assert world["archived"] == [] and store.open_close_requests(mine["id"]) == {}
    assert why in _steps(run["id"])["session_left_open"]
    assert "session_left_open" not in _steps(mine["id"])  # only the request ended
    assert store.runs_to_close() == []  # a request-only source leaves the sweep
    # `close_when_done`'s consent (#2466), never a request's: nothing is refused for it.
    assert world["declined"] == []


async def test_a_turn_that_ends_within_two_minutes_is_closed(world):
    """The verdict is posted before the session's last reply."""
    source = _source(world)
    mine = _session(world, source)
    snap = world["snaps"][mine["session_key"]]
    snap.update(state="running", turns=[_turn("running")])
    run = await _deliver(_closer(source), _event())
    asked = store.open_close_requests(mine["id"])[run["id"]]
    await _sweep(asked + 60)
    snap.update(state="idle", turns=[_turn()])
    await _sweep(asked + 90)
    assert world["archived"] == [mine["session_key"]]


async def test_a_finished_session_that_only_settles_goes_on_past_two_minutes(world, monkeypatch):
    source = _source(world)
    mine = _session(world, source)
    world["live"] = "w1"
    run = await _deliver(_closer(source), _event())
    asked = store.open_close_requests(mine["id"])[run["id"]]
    quiet = asked + WAIT - 5  # it answered its last word just before the bound
    monkeypatch.setattr(native_runtime, "quiet_since", lambda _e, _n: quiet)

    async def stopped(*_a, **_k):
        return "stopped"

    monkeypatch.setattr(native_runtime, "stop_finished", stopped)
    await _sweep(asked + WAIT + 5)
    assert world["archived"] == [] and store.open_close_requests(mine["id"])
    await _sweep(quiet + automation_runner.CLOSE_AFTER_REQUEST_S)
    assert world["archived"] == [mine["session_key"]]


async def test_a_session_someone_wrote_into_stays_open(world):
    source = _source(world)
    mine = _session(world, source)
    world["snaps"][mine["session_key"]]["turns"] = [_turn(), _turn()]
    run = await _deliver(_closer(source), _event())
    await _sweep()
    assert world["archived"] == []
    assert "someone else wrote" in _steps(run["id"])["session_left_open"]


async def test_a_message_that_lands_before_the_stop_wins(world, monkeypatch):
    source = _source(world)
    mine = _session(world, source)
    world["live"] = "w1"

    async def refused(*_a, **_k):
        return "refused"

    monkeypatch.setattr(native_runtime, "stop_finished", refused)
    await _deliver(_closer(source), _event())
    await _sweep()
    assert world["archived"] == [] and store.open_close_requests(mine["id"])


async def test_a_close_when_done_source_keeps_its_own_fallback(world):
    source = _source(world, close=True)
    mine = _session(world, source)
    world["snaps"][mine["session_key"]].update(state="running", turns=[_turn("running")])
    run = await _deliver(_closer(source), _event())
    await _sweep(store.open_close_requests(mine["id"])[run["id"]] + WAIT)
    assert "session_left_open" in _steps(run["id"])
    assert [r["id"] for r in store.runs_to_close()] == [mine["id"]]
    world["snaps"][mine["session_key"]].update(state="idle", turns=[_turn()])
    await _sweep()
    assert world["archived"] == [mine["session_key"]]


# ---- a request's life ---------------------------------------------------------------------------


async def test_a_redelivered_body_renews_nothing_and_a_later_event_may_ask_again(world):
    source = _source(world)
    mine = _session(world, source)
    world["snaps"][mine["session_key"]].update(state="running", turns=[_turn("running")])
    aid = _closer(source)
    first = await _deliver(aid, _event())
    before = store.open_close_requests(mine["id"])
    await _deliver(aid, _event())  # the same body: the claim
    assert (
        store.open_close_requests(mine["id"]) == before and len(store.list_runs(aid)["runs"]) == 1
    )
    await _sweep(before[first["id"]] + WAIT)
    assert store.open_close_requests(mine["id"]) == {}
    second = await _deliver(aid, _event(n=1))  # another event for the same item
    assert set(store.open_close_requests(mine["id"])) == {second["id"]} != {first["id"]}
    world["snaps"][mine["session_key"]].update(state="idle", turns=[_turn()])
    await _sweep()
    assert "session_closed" in _steps(second["id"]) and "session_closed" not in _steps(first["id"])


async def test_a_restart_between_the_request_and_the_close_changes_nothing(world):
    source = _source(world)
    mine = _session(world, source)
    await _deliver(_closer(source), _event())
    store.reset_schema_cache_for_test()  # a new process: only the ledger is left
    await _sweep()
    assert world["archived"] == [mine["session_key"]]


async def test_a_settlement_is_written_once_on_both_runs_or_on_neither(world, monkeypatch):
    source = _source(world)
    mine = _session(world, source)
    run = await _deliver(_closer(source), _event())
    real, calls = store._step, []

    def crash(con, rid, step, detail=""):
        calls.append(step)
        if len(calls) == 2:
            raise RuntimeError("the app went away")
        return real(con, rid, step, detail)

    monkeypatch.setattr(store, "_step", crash)
    with pytest.raises(RuntimeError):
        store.settle_close(mine["id"], "session_closed", "done")
    assert "session_closed" not in _steps(mine["id"]) and "session_closed" not in _steps(run["id"])
    monkeypatch.setattr(store, "_step", real)
    for _ in range(2):
        store.settle_close(mine["id"], "session_closed", "done")
    for rid in (mine["id"], run["id"]):
        assert [s["step"] for s in store.get_run(rid)["steps"]].count("session_closed") == 1


async def test_at_most_ten_sessions_and_it_says_more_are_left(world):
    source = _source(world)
    for i in range(13):
        _session(world, source, age=i)
    run = await _deliver(_closer(source), _event())
    assert run["reason"] == "closing 10 sessions once finished; at least 3 more left open"
    assert len(store.runs_to_close()) == 10


async def test_a_session_behind_hundreds_of_other_items_is_still_found(world):
    """Hermes on #2491: the read limit came before the match, so a request-only source's session was
    consumed as "nothing to close"."""
    source = _source(world)
    mine = _session(world, source, age=3600.0)
    with store._tx() as con:
        con.executemany(
            "INSERT INTO automation_runs (id, automation_id, trigger, state, outcome, scope, "
            "inputs, session_key, created_at) VALUES (?,?,'webhook','done','ok','{}',?,?,?)",
            [
                (
                    f"{i:032x}",
                    source,
                    json.dumps({"delivered": {"repo": "o/shop", "number": str(1000 + i)}}),
                    f"claude-api:{i}",
                    time.time(),
                )
                for i in range(3 * store.CLOSE_LOOKUP_MAX)
            ],
        )
    run = await _deliver(_closer(source), _event())
    assert run["reason"] == "closing 1 session once finished"
    assert set(store.open_close_requests(mine["id"])) == {run["id"]}


async def test_a_run_without_the_field_or_with_odd_inputs_never_matches(world):
    source = _source(world)
    odd = [_session(world, source) for _ in range(3)]
    with store._tx() as con:
        for r, raw in zip(
            odd, ("", '{"delivered": null}', '{"delivered": {"repo": "o/shop"}}'), strict=False
        ):
            con.execute("UPDATE automation_runs SET inputs=? WHERE id=?", (raw, r["id"]))
    run = await _deliver(_closer(source), _event())
    assert run["reason"].startswith("nothing to close")


async def test_a_busy_automation_queues_the_next_close_it_never_skips_it(world):
    """One item's close must not be lost to another's."""
    source = _source(world)
    _session(world, source)
    aid = _closer(source)
    res = store.begin_delivery(
        aid,
        slot="delivery:x",
        expect_revision=store.get(aid)["revision"],
        inputs={"event": "x", "delivered": {"repo": "o/z", "number": "9"}},
        source=store.webhook_of(aid),
    )
    assert res["run"]["state"] == "dispatching"
    run = await _deliver(aid, _event())
    assert run["state"] == "queued"


# ---- the configuration --------------------------------------------------------------------------


def _refused(cfg: dict, why: str) -> None:
    with pytest.raises(Exception) as e:
        routes._create(copy.deepcopy(cfg))
    assert why in str(getattr(e.value, "detail", e.value))


async def test_what_a_save_refuses(world):
    source = _source(world)
    _refused(_closer_config(source, HEAD), "the match must name the whole item")
    _refused(_closer_config(source, {"number": MATCH["number"]}), "repository.full_name is missing")
    _refused(
        _closer_config(source, {**MATCH, "other": {"path": "x.y", "type": "text"}}),
        "other is not a value",
    )
    _refused(
        _closer_config(
            source, {**MATCH, "number": {"path": "pull_request.number", "type": "text"}}
        ),
        "another type",
    )
    _refused(_closer_config(source, when=[]), "at least one condition")
    _refused(_closer_config(source, trigger={"kind": "manual"}), "webhook")
    _refused(_closer_config("0" * 12), "was deleted")
    _refused(_closer_config(_source(world, once=[])), "run once per")
    with pytest.raises(model.AutomationError, match="say which fields"):
        cfg = _closer_config(source)
        cfg["action"].pop("from_delivery")
        model.validate_action(cfg["action"])
    with pytest.raises(model.AutomationError):
        model.validate_action(
            {**_closer_config(source)["action"], "inputs": {"automation_id": "x", "session": "y"}}
        )


async def test_fewer_match_fields_or_another_automation_need_consent_again(world):
    source, other = _source(world), _source(world, name="Another")

    def scope(cfg):
        cfg = model.validate_config(cfg)
        return model.scope_of(cfg, model.compute_pins(cfg))

    wide, narrow = scope(_closer_config(source)), scope(_closer_config(source, {**MATCH, **HEAD}))
    assert "a different item match" in model.widened(narrow, wide)
    moved = scope(_closer_config(other))
    assert "sessions of a different automation" in model.widened(wide, moved)
    text = "\n".join(model.describe(wide))
    assert "Review every pull request" in text and "Only a finished session is closed" in text


@pytest.mark.parametrize("how", ["deleted", "renamed", "once_per"])
async def test_a_source_automation_that_changed_needs_approval_again(world, how):
    source = _source(world)
    mine = _session(world, source)
    aid = _closer(source)
    if how == "deleted":
        store.delete(source)
    else:
        cfg = copy.deepcopy(store.get(source)["config"])
        if how == "renamed":
            cfg["name"] = "Something else"
        else:
            cfg["trigger"]["once_per"] = ONCE[:2]
        with store._tx() as con:
            con.execute(
                "UPDATE automations SET name=?, config=? WHERE id=?",
                (cfg["name"], json.dumps(cfg), source),
            )
    run = await _deliver(aid, _event())
    assert run["outcome"] == "refused" and store.get(aid)["needs_reapproval"]
    assert store.open_close_requests(mine["id"]) == {}


async def test_a_change_between_the_check_and_the_write_writes_nothing(world, monkeypatch):
    source = _source(world)
    mine = _session(world, source)
    aid = _closer(source)
    real = store.request_closes

    def changed_first(*a, **k):
        with store._tx() as con:
            con.execute("UPDATE automations SET name='moved' WHERE id=?", (source,))
        return real(*a, **k)

    monkeypatch.setattr(store, "request_closes", changed_first)
    run = await _deliver(aid, _event())
    assert run["outcome"] == "refused" and "changed" in run["reason"]
    assert _steps(mine["id"]) == {}


# ---- what it costs ------------------------------------------------------------------------------


async def test_the_lookup_and_the_sweeps_selection_on_a_seven_day_ledger(world):
    """5000 runs of one automation over seven days, then a burst of 50 events."""
    source = _source(world)
    row = store.get(source)
    scope = json.dumps({k: row[k] for k in ("config", "pins", "consented_scope", "revision")})
    now = time.time()
    with store._tx() as con:
        con.executemany(
            "INSERT INTO automation_runs (id, automation_id, trigger, state, outcome, scope, "
            "inputs, session_key, created_at) VALUES (?,?,'webhook','done','ok',?,?,?,?)",
            [
                (
                    f"{i:032x}",
                    source,
                    scope,
                    json.dumps({"delivered": {"repo": "o/shop", "number": str(i), "sha": SHA_A}}),
                    f"claude-api:{i}",
                    now - i * 120,
                )
                for i in range(5000)
            ],
        )
    took = []
    for i in range(50):
        began = time.perf_counter()
        got = store.request_closes(
            f"req{i}", source, {"repo": "o/shop", "number": str(i)}, unchanged=lambda _r: True
        )
        took.append(time.perf_counter() - began)
        assert got["requested"] == 1
    p95 = sorted(took)[int(len(took) * 0.95)]
    print(f"LOOKUP p95 {p95 * 1000:.1f} ms")
    assert p95 < 0.5  # the target is 100 ms; a loaded runner gets room
    began = time.perf_counter()
    assert len(store.runs_to_close()) == 50
    print(f"SELECT {(time.perf_counter() - began) * 1000:.0f} ms")
