"""A webhook delivery that did not end in its effect is still owed (#2481).

Read `docs/invariants/webhook-recovery.md`. The launch is faked at the seam the runner calls; what
is real here is the route, the inbox, the store, the queue and the scheduler's tick. The same
cases over real workers of every API client are in `test_webhook_recovery_native.py`.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import sqlite3
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent_sessions import (
    automation_loop,
    automation_queue,
    automation_runner,
    headless_dispatch,
    mission_structured,
    notifications,
    webhook_events,
    webhooks,
)
from agent_sessions import automations as model
from agent_sessions import automations_store as store
from agent_sessions import templates as tstore
from agent_sessions.routes import automations as routes
from agent_sessions.routes import hooks as hook_routes

ENGINE = "claude-api"
SHA_A, SHA_B, SHA_C = "a" * 40, "b" * 40, "c" * 40
ONCE = ["repository.full_name", "pull_request.number", "pull_request.head.sha"]
WHEN = [{"path": "action", "op": "one_of", "value": ["opened", "synchronized"]}]


class Prov:
    engine_id = ENGINE


class World:
    """What reached an agent (`briefed`), and how the next launches go (`fail`)."""

    def __init__(self, folder) -> None:
        self.folder = folder
        self.briefed: list[str] = []
        self.fail: list[object] = []
        self.client: TestClient | None = None
        self.now = time.time()

    def heads(self) -> list[str]:
        return [b.split("\n")[0].split()[-1] for b in self.briefed]


@pytest.fixture(autouse=True)
def world(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_WEBHOOK_INBOX", str(tmp_path / "inbox"))
    folder = tmp_path / "shop"
    folder.mkdir()
    w = World(folder)
    monkeypatch.setattr(automation_runner.engines, "get", lambda _e: Prov())
    monkeypatch.setattr(mission_structured, "is_api", lambda _p: True)
    for name, answer in (
        ("client_settings_state", (True, "")),
        ("target_state", (True, "")),
        ("folder_ok", (True, "")),
        ("webhook_target_api", True),
    ):
        monkeypatch.setattr(automation_runner, name, lambda _a, answer=answer: answer)
    monkeypatch.setattr(
        automation_queue, "launch_slot", lambda _r: automation_queue.LaunchHold(key=None)
    )

    async def start(**kw):
        key = f"{ENGINE}:{mission_structured.automation_ids(kw['run_id'])[0]}"
        out = headless_dispatch.Dispatch(key=key, engine=ENGINE, native="", cwd="")
        how = w.fail.pop(0) if w.fail else None
        if isinstance(how, BaseException):
            raise how
        kw["on_key"](key)
        ok, why = kw["check"]()  # the launch fence, where the create asks it
        if not ok:
            out.reason = why
            return out
        if how == "unknown":  # launched; whether the brief landed is not known
            out.launched, out.seed_outcome, out.reason = True, "unknown", "could not be confirmed"
            return out
        w.briefed.append(kw["brief"])
        out.launched = out.started = out.briefed = True
        out.seed_outcome = "delivered"
        return out

    monkeypatch.setattr(mission_structured, "automation_start", start)
    for d in (automation_runner._TASKS, automation_runner._FROM_QUEUE, automation_runner._QUEUED):
        d.clear()
    hook_routes.reset_for_tests()
    app = FastAPI()
    hook_routes.register(app, registry=None)
    with TestClient(app) as c:
        w.client = c
        yield w
    automation_runner._TASKS.clear()


@pytest.fixture
def at(world, monkeypatch):
    """Sets the app's clock to a time of day (UTC, today), from where it runs on. A test of the
    daily cap says when it plays: near midnight it would be two days' cap."""
    real = time.time

    def set_to(hour: int, minute: int = 0) -> None:
        now = real()
        ahead = hour * 3600 + minute * 60 - now % 86400
        monkeypatch.setattr(time, "time", lambda: real() + ahead)
        world.now = time.time()

    return set_to


def refused(why="the client is not ready"):
    return headless_dispatch.DispatchError(why)


_TEMPLATE = {
    "name": "review a PR",
    "body": "Review {{repo}}#{{pr_number}} at {{head_sha}}",
    "fields": [{"name": "repo"}, {"name": "pr_number"}, {"name": "head_sha"}],
}


def _template() -> str:
    return tstore.create_template(_TEMPLATE)["id"]


def _made(world, *, policy=None, once=ONCE, when=WHEN) -> tuple[str, str, str]:
    wh, secret = webhooks.create("ci")
    cfg = {
        "name": "Review PRs",
        "trigger": {
            "kind": "webhook",
            "webhook_id": wh["id"],
            "when": when,
            **({"once_per": once} if once else {}),
        },
        "action": {
            "kind": "start_session",
            "engine": ENGINE,
            "folder": str(world.folder),
            "message": {
                "template_id": _template(),
                "values": {},
                "from_delivery": {
                    "repo": {"path": "repository.full_name", "type": "text"},
                    "pr_number": {"path": "pull_request.number", "type": "number"},
                    "head_sha": {"path": "pull_request.head.sha", "type": "text"},
                },
            },
        },
        "policy": {"concurrency": "allow", "max_concurrent": 3, **(policy or {})},
    }
    aid = routes._create(cfg)["id"]
    _approve(aid)
    return aid, wh["id"], secret


def _approve(aid: str) -> None:
    pub = routes.public(store.get(aid))
    routes._enable(
        aid, {"revision": pub["revision"], "consent": True, "scope_digest": pub["scope_digest"]}
    )


def _pr(sha=SHA_A, number=41, *, action="synchronized", at=None, state="open") -> dict:
    pr = {"number": number, "draft": False, "state": state, "head": {"sha": sha}}
    if at is not None:
        pr["updated_at"] = f"2026-12-02T10:{at:02d}:00Z"
    return {
        "action": action,
        "number": number,
        "repository": {"full_name": "example-org/shop"},
        "pull_request": pr,
    }


def _send(world, wid: str, secret: str, payload: dict) -> int:
    body = json.dumps(payload).encode()
    sig = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    r = world.client.post(f"/hooks/w/{wid}", content=body, headers={"X-Forgejo-Signature": sig})
    _quiet(world)
    return r.status_code


def _quiet(world) -> None:
    """Wait for the deliveries and the runs the app's loop holds."""

    async def wait():
        for _ in range(400):
            tasks = [t for t in (*hook_routes._TASKS, *automation_runner._TASKS) if not t.done()]
            if not tasks:
                return
            await asyncio.sleep(0.01)
        raise AssertionError("still working")

    world.client.portal.call(wait)


def _tick(world, after: float = 0.0) -> None:
    """One scheduler pass of a (new) owner, ``after`` seconds later, and the runs it started."""
    world.now += after
    sched = automation_loop.Scheduler(registry=None, clock=lambda: world.now, started_at=0.0)

    async def go():
        try:
            await sched.tick()
        finally:
            sched.release()

    world.client.portal.call(go)
    _quiet(world)


def _restart(monkeypatch) -> None:
    """The app process is gone: everything it only remembered is lost."""
    monkeypatch.setattr(store, "_OWNER", None)
    store.reset_schema_cache_for_test()
    with store._tx() as con:  # this process is the test's: say the owner it was is gone
        con.execute("UPDATE automation_runs SET owner='1:gone:x' WHERE state='dispatching'")
    for d in (automation_runner._TASKS, automation_runner._FROM_QUEUE, automation_runner._QUEUED):
        d.clear()
    automation_runner._UNSETTLED.clear()
    hook_routes._TASKS.clear()
    with __import__("contextlib").suppress(ImportError):
        from agent_sessions import webhook_inbox

        webhook_inbox._active.clear()


def _runs(aid: str) -> list[dict]:
    return store.list_runs(aid, limit=100)["runs"]


def _bells(prefix: str) -> list[dict]:
    rows = notifications.listing()["notifications"]
    return [n for n in rows if str(n.get("action_id") or "").startswith(prefix)]


# ---- a run that ended before its effect ---------------------------------------------------------


def test_a_refused_run_is_tried_again_and_starts(world):
    aid, wid, secret = _made(world)
    world.fail = [refused("database is locked")]
    assert _send(world, wid, secret, _pr()) == 202
    assert world.briefed == []
    _tick(world, 1)
    assert world.briefed == [], "not before its delay"
    _tick(world, 120)
    assert world.heads() == [SHA_A]
    for _ in range(3):
        _tick(world, 2000)
    assert world.heads() == [SHA_A], "once it started, nothing more is owed"
    assert store.get(aid)["consecutive_failures"] == 0


def test_a_start_that_keeps_failing_is_told_once_and_goes_on_until_it_starts(world):
    aid, wid, secret = _made(world, policy={"pause_after_failures": 10})
    world.fail = [refused() for _ in range(9)]
    _send(world, wid, secret, _pr())
    for _ in range(40):
        _tick(world, 1800)
    assert world.heads() == [SHA_A], "nothing about BattleLab's own state ends it"
    owed = [b for b in _bells(f"automation:{aid}:") if b["action_id"].endswith(":owed")]
    assert len(owed) == 1 and "example-org/shop · 41" in owed[0]["reason"], "told once, and which"
    assert store.get(aid)["consecutive_failures"] == 0


def test_a_start_that_keeps_failing_never_pauses_the_automation_by_itself(world):
    aid, wid, secret = _made(world, policy={"pause_after_failures": 2})
    world.fail = [refused() for _ in range(6)]
    _send(world, wid, secret, _pr())
    for _ in range(40):
        _tick(world, 1800)
    assert world.heads() == [SHA_A] and not store.get(aid)["paused"], "one delivery counts once"


def test_a_redelivery_while_a_try_waits_or_ran_starts_nothing_more(world):
    _aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr())
    _send(world, wid, secret, _pr())
    _tick(world)
    _send(world, wid, secret, _pr(at=9))
    _tick(world, 120)
    _send(world, wid, secret, _pr(at=10))
    _tick(world, 120)
    assert world.heads() == [SHA_A]


def test_an_unknown_first_turn_is_never_tried_again(world):
    aid, wid, secret = _made(world)
    world.fail = ["unknown"]
    _send(world, wid, secret, _pr())
    for _ in range(4):
        _tick(world, 3000)
    assert world.briefed == [] and len(_runs(aid)) == 1
    for _ in range(30):
        _tick(world, 30000)
    assert len(_runs(aid)) == 1
    assert len(_bells(f"automation:{aid}:{_runs(aid)[0]['id']}:owed")) == 1, "told, not re-run"
    assert store.recovery_candidates() == []


def test_a_value_that_cannot_be_read_is_held_told_once_and_decided_again_after_a_change(world):
    aid, wid, secret = _made(world)
    bad = _pr()
    bad["pull_request"]["number"] = "forty"
    _send(world, wid, secret, bad)
    for _ in range(3):
        _tick(world, 2000)
    assert [r["outcome"] for r in _runs(aid)] == ["refused"]
    (bell,) = [b for b in _bells(f"automation:{aid}:") if b["action_id"].endswith(":owed")]
    assert "example-org/shop" in bell["reason"] and "expected a number" in bell["reason"]
    cfg = json.loads(json.dumps(store.get(aid)["config"]))
    cfg["action"]["message"]["from_delivery"]["pr_number"]["type"] = "text"
    store.mutate(aid, lambda _r: {"config": cfg})
    _approve(aid)
    for _ in range(3):
        _tick(world, 60)
    assert world.heads() == [SHA_A], "decided again from the kept delivery"
    for _ in range(3):
        _tick(world, 60)
    assert len(world.briefed) == 1


def test_the_daily_cap_holds_an_event_for_the_next_day_and_is_told_once(world, at):
    at(12)
    aid, wid, secret = _made(world, policy={"max_runs_per_day": 1})
    for n, sha in ((41, SHA_A), (42, SHA_B), (43, SHA_C)):
        _send(world, wid, secret, _pr(sha, n))
    _send(world, wid, secret, _pr(SHA_B, 42))  # redelivered: it is held already
    assert world.heads() == [SHA_A]
    for _ in range(5):
        _tick(world, 60)
    assert world.heads() == [SHA_A], "the cap holds for the rest of the day"
    (bell,) = _bells(f"automation:{aid}:cap")
    assert bell["reason"].startswith("2 events kept")
    assert store.get(aid)["consecutive_failures"] == 0
    # Just past ONE midnight: 26 h from 22:00 UTC on would cross two (the cap's day is UTC's).
    _start, midnight = model.day_bounds(world.now, None)
    while world.now < midnight + 1800:
        _tick(world, 3600)
    assert sorted(world.heads()) == [SHA_A, SHA_B], "one a day"
    for _ in range(24):
        _tick(world, 3600)
    assert sorted(world.heads()) == [SHA_A, SHA_B, SHA_C]


def test_a_bulk_edit_past_the_cap_loses_nothing(world, at):
    """60 issues edited at once over a cap of 48."""
    at(12)
    _aid, wid, secret = _made(world, policy={"max_runs_per_day": 48})
    for n in range(60):
        _send(world, wid, secret, _pr(SHA_A, 100 + n))
    for _ in range(40):
        _tick(world, 30)
    assert len(world.briefed) == 48
    for _ in range(40):
        _tick(world, 3600)
    assert len(world.briefed) == 60


def test_a_bulk_edit_before_midnight_runs_each_once(world, at):
    """The day (UTC) ends between them: the rest runs in the new day's cap, nothing twice."""
    at(23, 50)
    _aid, wid, secret = _made(world, policy={"max_runs_per_day": 48})
    for n in range(60):
        _send(world, wid, secret, _pr(SHA_A, 100 + n))
    _tick(world, 60)
    assert len(world.briefed) == 48
    for _ in range(40):
        _tick(world, 30)
    assert len(world.briefed) == len(set(world.briefed)) == 60


def test_a_newer_revision_replaces_one_the_cap_holds(world):
    _aid, wid, secret = _made(world, policy={"max_runs_per_day": 1})
    _send(world, wid, secret, _pr(SHA_C, 7))
    _send(world, wid, secret, _pr(SHA_A, 41))
    _send(world, wid, secret, _pr(SHA_B, 41))
    for _ in range(26):
        _tick(world, 3600)
    assert world.heads() == [SHA_C, SHA_B]


# ---- a restart between every two steps ----------------------------------------------------------


class Crash(BaseException):
    """The app process dies here: nothing may catch it."""


def test_killed_between_the_202_and_the_decision(world, monkeypatch):
    aid, wid, secret = _made(world)

    async def died(*_a, **_k):
        raise Crash

    with monkeypatch.context() as m:
        m.setattr(hook_routes.webhook_actions, "handle", died)
        assert _send(world, wid, secret, _pr()) == 202
    _restart(monkeypatch)
    assert _runs(aid) == []
    _tick(world, 60)
    assert world.heads() == [SHA_A]
    _tick(world, 60)
    assert world.heads() == [SHA_A] and len(_runs(aid)) == 1


def test_killed_between_the_admission_and_the_start(world, monkeypatch):
    _aid, wid, secret = _made(world)
    with monkeypatch.context() as m:
        m.setattr(automation_runner, "spawn", lambda *_a, **_k: None)
        assert _send(world, wid, secret, _pr()) == 202
    _restart(monkeypatch)
    _tick(world, 60)
    _tick(world, 120)
    assert world.heads() == [SHA_A]


def test_killed_between_the_refusal_and_the_retry(world, monkeypatch):
    _aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr())
    _restart(monkeypatch)
    _tick(world)
    _restart(monkeypatch)
    _tick(world, 120)
    assert world.heads() == [SHA_A]


def test_killed_inside_the_inbox_removal_decides_once(world, monkeypatch):
    aid, wid, secret = _made(world)
    from agent_sessions import webhook_inbox

    with monkeypatch.context() as m:
        m.setattr(webhook_inbox, "decided", lambda _n: None)
        _send(world, wid, secret, _pr())
    _restart(monkeypatch)
    _tick(world, 60)
    assert world.heads() == [SHA_A] and len(_runs(aid)) == 1
    _tick(world, 60)
    assert list(webhook_inbox.root().iterdir()) == []


# ---- a locked store -----------------------------------------------------------------------------


def test_a_locked_store_never_loses_an_acknowledged_delivery(world, monkeypatch):
    aid, wid, secret = _made(world)
    with monkeypatch.context() as m:
        m.setattr(store, "BUSY_TIMEOUT_MS", 50)
        con = sqlite3.connect(store.db_path(), isolation_level=None)
        con.execute("BEGIN IMMEDIATE")
        try:
            assert _send(world, wid, secret, _pr()) == 202
        finally:
            con.execute("ROLLBACK")
            con.close()
    assert world.briefed == []
    _tick(world, 60)
    assert world.heads() == [SHA_A] and len(_runs(aid)) == 1


def test_a_locked_store_never_keeps_the_sender_waiting(world, monkeypatch):
    """A forge gives up after a few seconds and sends nothing again: what is kept is answered."""
    _aid, wid, secret = _made(world)
    con = sqlite3.connect(store.db_path(), isolation_level=None)
    con.execute("BEGIN IMMEDIATE")
    body = json.dumps(_pr()).encode()
    sig = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    try:
        t0 = time.monotonic()
        r = world.client.post(f"/hooks/w/{wid}", content=body, headers={"X-Forgejo-Signature": sig})
        took = time.monotonic() - t0
    finally:
        con.execute("ROLLBACK")
        con.close()
    assert r.status_code == 202 and took < 4
    world.client.portal.call(asyncio.sleep, 0.2)
    for _ in range(3):
        _quiet(world)
        _tick(world, 60)
    assert world.heads() == [SHA_A]


def test_a_write_the_app_died_in_is_swept(world):
    import os

    from agent_sessions import webhook_inbox

    _aid, wid, secret = _made(world)
    _send(world, wid, secret, _pr())
    tmp = webhook_inbox.root() / ".x.entry.tmp"
    tmp.write_bytes(b"half")
    _tick(world, 60)
    assert tmp.exists(), "it may still be being written"
    os.utime(tmp, (1, 1))
    _tick(world, 60)
    assert not tmp.exists()


def test_an_inbox_that_cannot_take_it_refuses_the_sender(world, monkeypatch):
    aid, wid, secret = _made(world)
    from agent_sessions import webhook_inbox

    monkeypatch.setattr(webhook_inbox, "ENTRIES_MAX", 0)
    assert _send(world, wid, secret, _pr()) == 503
    assert _runs(aid) == [] and world.briefed == []


def test_an_unreadable_entry_is_reported_and_an_undecided_one_waits_and_is_told_once(
    world, monkeypatch
):
    _aid, wid, secret = _made(world)
    from agent_sessions import webhook_inbox

    async def never(*_a, **_k):
        return False

    with monkeypatch.context() as m:
        m.setattr(hook_routes.webhook_actions, "handle", never)
        _send(world, wid, secret, _pr(SHA_A))
        _send(world, wid, secret, _pr(SHA_B, 42))
        files = sorted(webhook_inbox.root().iterdir())
        assert len(files) == 2 and all(f.stat().st_mode & 0o777 == 0o600 for f in files)
        assert b"example-org" not in b"".join(f.read_bytes() for f in files), "sealed"
        files[0].write_bytes(b"BLSF1\nnot this key")
        _tick(world, 60)
        assert len(_bells(f"webhook:{wid}:")) == 1
        for _ in range(5):
            _tick(world, 25 * 3600)
        assert len(_bells(f"webhook:{wid}:")) == 2, "waits, told once"
    _tick(world, 60)
    assert world.heads() == [SHA_B], "and was never dropped"
    _tick(world, 60)
    _tick(world, 60)
    assert list(webhook_inbox.root().iterdir()) == []


@pytest.mark.parametrize("slow", [False, True], ids=["failing", "slow"])
def test_entries_that_cannot_be_decided_never_starve_the_ones_behind_them(world, monkeypatch, slow):
    """Hermes on #2485: 50 undecidable entries, and a healthy one behind them."""
    from agent_sessions import webhook_inbox

    monkeypatch.setattr(webhook_inbox, "_after", "")
    if slow:
        monkeypatch.setattr(webhook_inbox, "DRAIN_BUDGET_S", -1.0)  # one entry a pass
    n = 3 if slow else webhook_inbox.DRAIN_MAX
    for i in range(n):
        webhook_inbox.release(webhook_inbox.put("w1", b"{}", "e", ["broken"], now=1000.0 + i))
    webhook_inbox.release(webhook_inbox.put("w1", b"{}", "e", ["healthy"], now=2000.0))
    tried: list[str] = []

    async def handle(aid, *_a, **_k):
        tried.append(aid)
        return aid == "healthy"

    for _ in range(n + 1 if slow else 2):
        asyncio.run(webhook_inbox.drain(handle, registry=None, notify=lambda *_a: None, now=3000.0))
    assert "healthy" in tried
    left = [p for p in webhook_inbox.root().iterdir()]
    assert len(left) == n, "the healthy one is done; the others still wait"
    tried.clear()
    for _ in range(n):
        asyncio.run(webhook_inbox.drain(handle, registry=None, notify=lambda *_a: None, now=3000.0))
    assert tried.count("broken") >= n, "and go on being tried"


def test_an_undecided_delivery_is_decided_under_the_rule_in_force_and_for_nobody_new(
    world, monkeypatch
):
    aid, wid, secret = _made(world)
    off, _w, _s = _made(world)
    cfg_off = json.loads(json.dumps(store.get(off)["config"]))
    cfg_off["trigger"]["webhook_id"] = wid
    store.mutate(off, lambda _r: {"config": cfg_off, "enabled": 0})

    async def never(*_a, **_k):
        return False

    with monkeypatch.context() as m:
        m.setattr(hook_routes.webhook_actions, "handle", never)
        _send(world, wid, secret, _pr(SHA_A, 41))
        _send(world, wid, secret, _pr(SHA_B, 42))
    cfg = json.loads(json.dumps(store.get(aid)["config"]))
    cfg["trigger"]["when"].append({"path": "number", "op": "is", "value": 42})
    store.mutate(aid, lambda _r: {"config": cfg})
    _approve(aid)
    _approve(off)  # listens since after they arrived
    _tick(world, 60)
    _tick(world, 60)
    assert world.heads() == [SHA_B]
    assert _runs(off) == []


# ---- paused, then resumed -----------------------------------------------------------------------


@pytest.mark.parametrize("how", ["by hand", "after failures", "needs approval"])
def test_events_during_a_pause_are_kept_and_the_newest_per_item_runs_on_resume(world, how):
    aid, wid, secret = _made(world, policy={"pause_after_failures": 1})
    if how == "by hand":
        routes._simple(aid, "pause")
    elif how == "after failures":
        world.fail = [refused()]
        _send(world, wid, secret, _pr("d" * 40, 7))
        assert store.get(aid)["paused"]
    else:
        store.mutate(aid, lambda _r: {"needs_reapproval": 1, "reapproval_reason": "x", "paused": 1})
    _send(world, wid, secret, _pr(SHA_A, 41))
    _send(world, wid, secret, _pr(SHA_B, 41))
    _send(world, wid, secret, _pr(SHA_C, 42))
    for _ in range(3):
        _tick(world, 3600 * 3)
    assert world.briefed == [], "nothing runs while it is paused, and nothing expires in 9 h"
    if how == "needs approval":
        _approve(aid)
    else:
        routes._simple(aid, "resume")
    _tick(world, 60)
    _tick(world, 60)
    _tick(world, 60)
    want = [SHA_B, SHA_C] + (["d" * 40] if how == "after failures" else [])
    assert sorted(world.heads()) == sorted(want)
    _tick(world, 60)
    assert len(world.briefed) == len(want)


def test_turned_off_keeps_nothing_and_off_while_kept_drops_it(world):
    aid, wid, secret = _made(world)
    routes._simple(aid, "pause")
    _send(world, wid, secret, _pr(SHA_A))
    routes._simple(aid, "disable")
    _send(world, wid, secret, _pr(SHA_B, 42))
    _tick(world, 60)
    _approve(aid)
    _tick(world, 60)
    assert world.briefed == []
    assert [r["outcome"] for r in _runs(aid)] == ["skipped"]


def test_a_kept_event_never_holds_back_a_runnable_one(world):
    aid, wid, secret = _made(world)
    other, wid2, secret2 = _made(world)
    routes._simple(aid, "pause")
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid2, secret2, _pr(SHA_B, 42))
    assert world.heads() == [SHA_B]


def test_a_kept_event_whose_conditions_changed_is_decided_again_under_them(world):
    """Accepted under one rule, run under none but the rule in force — from its own kept body."""
    aid, wid, secret = _made(world)
    routes._simple(aid, "pause")
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid, secret, _pr(SHA_B, 42))
    cfg = json.loads(json.dumps(store.get(aid)["config"]))
    cfg["trigger"]["once_per"] = ONCE[:2]
    cfg["trigger"]["when"].append({"path": "number", "op": "is", "value": 42})
    store.mutate(aid, lambda _r: {"config": cfg})
    _approve(aid)
    for _ in range(4):
        _tick(world, 60)
    assert world.heads() == [SHA_B], "41 is not an event it acts on any more"


def test_killed_between_releasing_a_claim_and_deciding_it_again(world, monkeypatch):
    aid, wid, secret = _made(world)
    routes._simple(aid, "pause")
    _send(world, wid, secret, _pr(SHA_A))
    cfg = json.loads(json.dumps(store.get(aid)["config"]))
    cfg["trigger"]["once_per"] = ONCE[:2]
    store.mutate(aid, lambda _r: {"config": cfg})
    _approve(aid)
    store.settle_invalid_queued()
    assert world.briefed == []
    _restart(monkeypatch)
    for _ in range(3):
        _tick(world, 60)
    assert world.heads() == [SHA_A]


def test_turning_it_off_is_the_operators_cancel_for_what_it_kept(world):
    from agent_sessions import webhook_inbox

    aid, wid, secret = _made(world)
    routes._simple(aid, "pause")
    _send(world, wid, secret, _pr(SHA_A))
    assert [p.suffix for p in webhook_inbox.root().iterdir()] == [".held"]
    routes._simple(aid, "disable")
    _tick(world, 60)
    _tick(world, 60)
    assert list(webhook_inbox.root().iterdir()) == []


def test_kept_events_are_told_once_unless_the_operator_paused_it(world):
    aid, wid, secret = _made(world)
    routes._simple(aid, "pause")
    _send(world, wid, secret, _pr(SHA_A))
    _tick(world, 60)
    assert _bells(f"automation:{aid}:held") == []
    routes._simple(aid, "resume")
    store.mutate(
        aid,
        lambda _r: {
            "paused": 1,
            "needs_reapproval": 1,
            "reapproval_reason": "it changed",
        },
    )
    _send(world, wid, secret, _pr(SHA_B, 42))
    for _ in range(3):
        _tick(world, 60)
    (bell,) = _bells(f"automation:{aid}:held")
    assert "it changed" in bell["reason"]


def test_a_burst_of_kept_events_is_released_a_few_at_a_time(world):
    aid, wid, secret = _made(world, policy={"max_runs_per_day": 48})
    routes._simple(aid, "pause")
    for n in range(12):
        _send(world, wid, secret, _pr(SHA_A, 100 + n))
    routes._simple(aid, "resume")
    waiting = [len([r for r in _runs(aid) if r["queue_capacity"] == "paused"])]
    for _ in range(8):
        _tick(world, 30)
        waiting.append(len([r for r in _runs(aid) if r["queue_capacity"] == "paused"]))
    assert waiting[:4] == [12, 7, 2, 0], "at most 5 a pass"
    assert len(world.briefed) == 12


# ---- superseded, duplicate and out-of-order deliveries ------------------------------------------


def test_a_superseded_head_is_never_tried_again(world):
    _aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid, secret, _pr(SHA_B))  # a push, before the retry
    _tick(world, 60)
    _tick(world, 120)
    assert world.heads() == [SHA_B]


def test_a_retry_already_waiting_is_dropped_when_a_newer_head_arrives(world):
    _aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr(SHA_A))
    _tick(world)
    _send(world, wid, secret, _pr(SHA_B))
    _tick(world, 120)
    assert world.heads() == [SHA_B]


def test_a_closed_item_is_never_tried_again_and_a_reopened_one_is(world):
    _aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr(SHA_A, at=1))
    _send(world, wid, secret, _pr(SHA_A, action="closed", at=2, state="closed"))
    _tick(world, 120)
    _tick(world, 120)
    assert world.briefed == []


def test_closing_while_paused_drops_the_kept_event(world):
    aid, wid, secret = _made(world)
    routes._simple(aid, "pause")
    _send(world, wid, secret, _pr(SHA_A, at=1))
    _send(world, wid, secret, _pr(SHA_A, action="closed", at=2, state="closed"))
    routes._simple(aid, "resume")
    _tick(world, 60)
    _tick(world, 60)
    assert world.briefed == []


def test_an_older_event_after_the_closing_starts_nothing_and_a_reopening_does(world):
    _aid, wid, secret = _made(world)
    _send(world, wid, secret, _pr(SHA_A, at=1))
    _send(world, wid, secret, _pr(SHA_A, action="closed", at=5, state="closed"))
    _send(world, wid, secret, _pr(SHA_B, at=3))  # sent before the closing, arrived after it
    assert world.heads() == [SHA_A]
    _send(world, wid, secret, _pr(SHA_C, at=7))  # reopened and pushed
    _tick(world, 60)
    assert world.heads() == [SHA_A, SHA_C]


def test_concurrent_senders_at_the_inbox_bound_are_kept_or_refused_never_lost(world, monkeypatch):
    import threading

    from agent_sessions import webhook_inbox

    monkeypatch.setattr(webhook_inbox, "ENTRIES_MAX", 5)
    kept: list[str] = []
    full: list[int] = []

    def put():
        try:
            kept.append(webhook_inbox.put("w1", b"{}", "e", ["a"]))
        except webhook_inbox.InboxFull:
            full.append(1)

    threads = [threading.Thread(target=put) for _ in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(kept) == 5 and len(full) == 7
    assert sorted(p.name for p in webhook_inbox.root().iterdir()) == sorted(kept)


def test_an_out_of_order_older_head_never_displaces_the_newer_one(world):
    _aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr(SHA_B, at=9))  # the newer head arrived first, and was refused
    _send(world, wid, secret, _pr(SHA_A, at=3))  # the older one, late
    _tick(world)
    _tick(world, 120)
    assert world.heads() == [SHA_A, SHA_B], "the late one ran as it arrived; the newer is retried"


def test_a_redelivered_old_head_never_displaces_the_newer_one(world):
    _aid, wid, secret = _made(world)
    _send(world, wid, secret, _pr(SHA_A))
    world.fail = [refused()]
    _send(world, wid, secret, _pr(SHA_B))
    _send(world, wid, secret, _pr(SHA_A))  # pressed Redeliver on the first
    _tick(world)
    _tick(world, 120)
    assert world.heads() == [SHA_A, SHA_B]


# ---- a new version of the specialist or the template mid-run ------------------------------------


def test_a_drift_refusal_is_owed_until_the_new_version_is_approved(world, monkeypatch):
    aid, wid, secret = _made(world)
    tid = store.get(aid)["config"]["action"]["message"]["template_id"]
    tpl = tstore.get_template(tid)
    tstore.update_template(tid, {**_TEMPLATE, "name": "review a PR (v2)"}, tpl["updated_at"])
    _send(world, wid, secret, _pr())
    row = store.get(aid)
    assert row["needs_reapproval"] and world.briefed == []
    _tick(world, 120)
    assert world.briefed == []
    pub = routes.public(store.get(aid))
    _approve(aid)
    assert pub["id"] == aid
    _tick(world, 120)
    _tick(world, 120)
    assert world.heads() == [SHA_A], "it ran under the version the operator approved"


# ---- every way a claimed run ends without its effect --------------------------------------------


def test_a_slow_launch_never_costs_an_unrelated_event_its_run(world, monkeypatch):
    """2026-12-02: while one pull request's session was still launching, the delivery of another
    one waited 30 s for the automation's effect lock and was recorded `skipped: previous run still
    in its effect`, its claim kept. That head could never be reviewed."""
    aid, wid, secret = _made(world)
    real = automation_runner.effect_lock.runner

    class Busy:
        async def __aenter__(self):
            return False

        async def __aexit__(self, *_a):
            return False

    with monkeypatch.context() as m:
        m.setattr(automation_runner.effect_lock, "runner", lambda _aid: Busy())
        _send(world, wid, secret, _pr(SHA_A, 41))
        (run,) = _runs(aid)
        for _ in range(5):
            _tick(world, 60)
        assert world.briefed == []
    assert automation_runner.effect_lock.runner is real
    _tick(world, 60)
    _tick(world, 60)
    assert world.heads() == [SHA_A]
    assert len(_runs(aid)) == 1 and _runs(aid)[0]["id"] == run["id"], "it waited; no try was spent"


def test_a_busy_automation_never_costs_any_webhook_action_its_event(world, monkeypatch):
    wh, secret = webhooks.create("ci")
    cfg = {
        "name": "Tell HQ",
        "trigger": {"kind": "webhook", "webhook_id": wh["id"]},
        "action": {"kind": "tell_hq", "message": {"text": "a push arrived"}},
    }
    aid = routes._create(cfg)["id"]
    _approve(aid)
    real = automation_runner._ACTIONS["tell_hq"]
    busy = [True, True]

    async def tell(run, config, pins, *, registry):
        if busy:
            busy.pop()
            return "skipped", automation_runner.LOCK_BUSY
        return await real(run, config, pins, registry=registry)

    monkeypatch.setitem(automation_runner._ACTIONS, "tell_hq", tell)
    _send(world, wh["id"], secret, _pr())
    for _ in range(4):
        _tick(world, 60)
    assert [r["outcome"] for r in _runs(aid)] == ["ok"]


def test_inputs_that_cannot_be_checked_right_now_are_checked_again(world, monkeypatch):
    aid, wid, secret = _made(world)

    def broken(_config):
        raise automation_runner.model.PinsUnavailable("the store is locked")

    with monkeypatch.context() as m:
        m.setattr(automation_runner.model, "compute_pins", broken)
        _send(world, wid, secret, _pr())
        for _ in range(5):
            _tick(world, 1000)
        assert world.briefed == []
    for _ in range(4):
        _tick(world, 1000)
    assert world.heads() == [SHA_A] and store.get(aid)["consecutive_failures"] == 0


@pytest.mark.parametrize(
    "outcome, reason",
    [
        ("skipped", "skipped: it was paused after failed runs"),
        ("skipped", "skipped: it needs your approval again"),
        ("skipped", "skipped: previous run still in its effect"),
        ("skipped", "skipped: could not check the approved inputs right now (x)"),
        ("stopped", "stopped: you changed it during the run"),
        ("stopped", "stopped: you paused it during the run"),
        ("refused", "the session limit could not be read"),
        ("refused", "the automation could not be re-read"),
        ("refused", "the specialist can't be used: it was edited"),
        ("failed", "the run failed (OperationalError)"),
        ("failed", store.QUEUE_EXPIRED_REASON),
        ("interrupted", store.INTERRUPTED_REASON),
    ],
)
def test_no_end_short_of_its_effect_settles_a_claimed_run(world, monkeypatch, outcome, reason):
    _aid, wid, secret = _made(world)
    with monkeypatch.context() as m:
        m.setattr(automation_runner, "spawn", lambda *_a, **_k: None)
        _send(world, wid, secret, _pr())
    (run,) = _runs(_aid)
    store.finish_run(run["id"], outcome, reason)
    for _ in range(4):
        _tick(world, 1000)
    assert world.heads() == [SHA_A]


def test_six_hours_without_a_slot_is_told_and_goes_on_waiting(world, monkeypatch):
    aid, wid, secret = _made(world)
    full = automation_queue.Blocked("pool", automation_queue.GATE_POOL, "the pool is full")
    with monkeypatch.context() as m:
        m.setattr(automation_queue, "launch_slot", lambda _r: full)
        _send(world, wid, secret, _pr())
        for _ in range(30):
            _tick(world, 3600)
        assert world.briefed == []
        assert len(_bells(f"automation:{aid}:{_runs(aid)[0]['id']}:owed")) == 1
    _tick(world, 60)
    assert world.heads() == [SHA_A]


# ---- which events, and what makes a revision ----------------------------------------------------

REVISION = [*ONCE, "pull_request.title", "pull_request.body", "pull_request.base.ref"]


def _full(**changes) -> dict:
    p = _pr(SHA_A, action=changes.pop("action", "opened"))
    p["pull_request"] |= {"title": "Fix", "body": "b" * 5000, "base": {"ref": "main"}}
    for k, v in changes.items():
        if k == "base":
            p["pull_request"]["base"] = {"ref": v}
        elif k == "sha":
            p["pull_request"]["head"] = {"sha": v}
        else:
            p["pull_request"][k] = v
    return p


def test_every_change_of_a_pull_request_is_its_own_revision_and_a_repeat_is_not(world):
    preset = next(c for c in webhook_events._CATALOGUE if c[0] == "pr_opened_or_pushed")
    _aid, wid, secret = _made(world, once=REVISION, when=preset[3], policy={"max_runs_per_day": 48})
    ran = []
    for payload in [
        _full(draft=True),
        _full(action="edited"),  # draft to ready: a title edit, no push
        _full(action="edited", title="Fix it"),
        _full(action="edited", title="Fix it", body="c" * 5000),
        _full(action="edited", title="Fix it", body="c" * 5000, base="release"),
        _full(action="synchronized", sha=SHA_B, title="Fix it", body="c" * 5000, base="release"),
        _full(action="reopened", sha=SHA_B, title="Fix it", body="c" * 5000, base="release"),
        _full(action="label_updated", sha=SHA_C),
        _full(action="assigned", sha=SHA_C),
        _full(action="milestoned", sha=SHA_C),
        _full(action="closed", state="closed", sha=SHA_C),
        {**_full(action="reviewed", sha=SHA_C), "review": {"type": "x"}},
    ]:
        before = len(world.briefed)
        assert _send(world, wid, secret, payload) == 202
        ran.append(len(world.briefed) - before)
    assert ran == [0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0]


def test_every_change_of_an_issue_is_its_own_revision_and_a_comment_is_not(world):
    preset = next(c for c in webhook_events._CATALOGUE if c[0] == "issue_opened_or_edited")
    wh, secret = webhooks.create("ci")
    cfg = {
        "name": "Review issues",
        "trigger": {
            "kind": "webhook",
            "webhook_id": wh["id"],
            "when": preset[3],
            "once_per": ["repository.full_name", "issue.number", "issue.title", "issue.body"],
        },
        "action": {
            "kind": "start_session",
            "engine": ENGINE,
            "folder": str(world.folder),
            "message": {"text": "look"},
        },
        "policy": {"concurrency": "allow", "max_concurrent": 3, "max_runs_per_day": 48},
    }
    _approve(routes._create(cfg)["id"])

    def issue(action="opened", title="T", body="", **more) -> dict:
        return {
            "action": action,
            "repository": {"full_name": "example-org/shop"},
            "issue": {"number": 7, "title": title, "body": body, "state": "open"},
            **more,
        }

    ran = []
    for payload in [
        issue(),
        issue("edited", title="T2"),
        issue("edited", title="T2", body="x" * 9000),
        issue("reopened", title="T2", body="x" * 9000),
        issue("edited", title="T2", body="x" * 9000),
        issue("label_updated", title="T3"),
        issue("created", title="T3", comment={"body": "hi"}),
        issue("closed", title="T3"),
    ]:
        before = len(world.briefed)
        _send(world, wh["id"], secret, payload)
        ran.append(len(world.briefed) - before)
    assert ran == [1, 1, 1, 0, 0, 0, 0, 0]


def test_an_ignored_push_is_in_the_history_with_the_condition_that_refused_it(world):
    when = [
        *WHEN,
        {"path": "pull_request.draft", "op": "is_false"},
        {"path": "review", "op": "missing"},
        {"path": "sender.login", "op": "is_not", "value": "review-bot"},
    ]
    aid, wid, secret = _made(world, when=when)
    _send(world, wid, secret, {**_pr(), "sender": {"login": "review-bot"}})
    _send(world, wid, secret, {**_pr(), "sender": {"login": "review-bot"}})  # redelivered
    _send(world, wid, secret, {**_pr(action="label_updated"), "sender": {"login": "review-bot"}})
    _send(world, wid, secret, {**_pr(), "sender": {"login": "review-bot"}, "review": {"type": "x"}})
    (run,) = _runs(aid)
    assert run["outcome"] == "ignored"
    assert "sender.login is not “review-bot”" in run["reason"]
    assert run["inputs"]["item"].startswith("example-org/shop · 41")
    _send(world, wid, secret, {**_pr(), "sender": {"login": "dev"}})
    assert world.heads() == [SHA_A], "an ignored delivery claims nothing"
    for n in range(store.IGNORED_KEEP + 10):
        _send(world, wid, secret, {**_pr(number=100 + n), "sender": {"login": "review-bot"}})
    assert len([r for r in _runs(aid) if r["outcome"] == "ignored"]) == store.IGNORED_KEEP


# ---- a full pool --------------------------------------------------------------------------------


def test_a_retry_waits_for_a_slot_like_any_other_step(world, monkeypatch):
    _aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr())
    _tick(world)
    full = automation_queue.Blocked("pool", automation_queue.GATE_POOL, "the pool is full")
    with monkeypatch.context() as m:
        m.setattr(automation_queue, "launch_slot", lambda _r: full)
        _tick(world, 120)
        _tick(world, 3600)
        assert world.briefed == []
    _tick(world, 30)
    assert world.heads() == [SHA_A]


# ---- the store ----------------------------------------------------------------------------------


def test_runs_from_before_the_upgrade_are_never_recovered(world):
    aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr())
    with store._tx() as con:
        con.execute("UPDATE automation_runs SET recovery='none'")
    for _ in range(3):
        _tick(world, 600)
    assert world.briefed == [] and len(_runs(aid)) == 1


def test_a_manual_or_scheduled_run_is_never_recovered(world):
    aid = routes._create(
        {
            "name": "nightly",
            "trigger": {"kind": "manual"},
            "action": {
                "kind": "start_session",
                "engine": ENGINE,
                "folder": str(world.folder),
                "message": {"text": "go"},
            },
        }
    )["id"]
    _approve(aid)
    world.fail = [refused()]
    run = store.begin_run(aid, trigger="manual", slot="manual:1", fire_at=None)["run"]
    world.client.portal.call(lambda: automation_runner.execute(run, registry=None))
    for _ in range(3):
        _tick(world, 600)
    assert world.briefed == [] and len(_runs(aid)) == 1


def test_two_passes_at_once_make_one_retry(world):
    import threading

    _aid, wid, secret = _made(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr())
    (run,) = store.recovery_candidates()
    got: list[str] = []
    threads = [
        threading.Thread(target=lambda: got.append(store.retry_run(run["id"])["verdict"]))
        for _ in range(8)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(got) == ["gone"] * 7 + ["retried"]


def test_a_large_kept_backlog_keeps_acceptance_and_the_tick_fast(world):
    """Measured on this machine, asserted loosely (a loaded runner): 300 kept events."""
    aid, wid, secret = _made(world)
    _other, wid2, secret2 = _made(world, policy={"max_runs_per_day": 48})
    routes._simple(aid, "pause")
    rows = []
    for n in range(300):
        res = store.begin_delivery(
            aid,
            source=wid,
            slot=f"once:{n}",
            expect_revision=store.get(aid)["revision"],
            inputs={"event": "x", "delivered": {}},
            item={"subject": str(n), "at": 0.0, "closed": False},
        )
        rows.append(res["run"])
    assert store.parked_count(aid) == 300
    t0 = time.monotonic()
    _tick(world, 30)
    tick = time.monotonic() - t0
    took = []
    for n in range(20):
        body = json.dumps(_pr(SHA_B, 500 + n)).encode()
        sig = hmac.new(secret2.encode(), body, hashlib.sha256).hexdigest()
        t0 = time.monotonic()
        r = world.client.post(
            f"/hooks/w/{wid2}", content=body, headers={"X-Forgejo-Signature": sig}
        )
        took.append(time.monotonic() - t0)
        assert r.status_code == 202
        _quiet(world)
    p95 = sorted(took)[18]
    print(f"tick {tick * 1000:.0f} ms; acceptance p95 {p95 * 1000:.0f} ms")
    assert tick < 5 and p95 < 2.5
    for _ in range(8):
        _tick(world, 30)
    assert len(world.briefed) == 20
