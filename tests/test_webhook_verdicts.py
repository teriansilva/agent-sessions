# ruff: noqa: F811 — `world` is the shared fixture imported below
"""A session that ended without its verdict runs again, boundedly, on positive evidence only
(#2481 PR B). Read `docs/invariants/webhook-recovery.md`. The launch and the session's snapshot are
faked; the route, the inbox, the store, the queue and the scheduler's tick are real. Real workers
of every API client: `test_webhook_recovery_native.py`.
"""

from __future__ import annotations

import json
import time

import pytest

from agent_sessions import (
    automation_runner,
    structured_runtime,
    webhook_channel,
    webhook_events,
    webhook_inbox,
    webhooks,
)
from agent_sessions import automations as model
from agent_sessions import (
    automations_store as store,
)
from agent_sessions.routes import automations as routes
from agent_sessions.routes import hooks as hook_routes
from test_webhook_recovery import (
    ONCE,
    SHA_A,
    SHA_B,
    _approve,
    _bells,
    _made,
    _pr,
    _restart,
    _runs,
    _send,
    _tick,
    refused,
    world,  # noqa: F401
)

BOT = "review-bot"
DONE = {
    "when": [
        {
            "path": "review.type",
            "op": "one_of",
            "value": ["pull_request_review_approved", "pull_request_review_rejected"],
        },
        {"path": "sender.login", "op": "is", "value": BOT},
    ],
    "same": ONCE,
}


class Sessions:
    """Every session's snapshot: ``ended`` (its brief is over), ``open`` or anything set."""

    def __init__(self) -> None:
        self.default = "ended"
        self.by_key: dict[str, str] = {}

    async def snapshot(self, key, **_kw):
        how = self.by_key.get(key, self.default)
        if how == "gone":
            raise structured_runtime.StructuredError(404, "unavailable", "gone")
        if how == "unreadable":
            raise structured_runtime.StructuredError(503, "unavailable", "busy")
        turn = {"turn_id": "t1", "state": "running" if how == "open" else "completed"}
        turns = [turn, {"turn_id": "t2", "state": "completed"}] if how == "taken" else [turn]
        return {
            "state": "running" if how == "open" else "idle",
            "turns": turns,
            "active_turn": "t1" if how == "open" else None,
            "pending_requests": [{"request_id": "r"}] if how == "asking" else [],
            "native": {"background_active": how == "background"},
            "revision": 1,
        }


@pytest.fixture(autouse=True)
def sessions(world, monkeypatch):
    s = Sessions()
    monkeypatch.setattr(structured_runtime, "snapshot", s.snapshot)
    webhook_channel.reset_for_tests()
    yield s
    webhook_channel.reset_for_tests()


def _watching(world, **policy) -> tuple[str, str, str]:
    """A review automation that expects a verdict, over a webhook that has delivered one before."""
    aid, wid, secret = _made(world, policy={"max_runs_per_day": 48, **policy})
    cfg = store.get(aid)["config"]
    cfg = {**cfg, "trigger": {**cfg["trigger"], "done_when": DONE}}
    store.mutate(aid, lambda _r: {"config": cfg})
    _approve(aid)
    _send(world, wid, secret, _verdict(number=1, sha="f" * 40))  # proves the channel
    _tick(world, 1)  # the receiver's first beat
    return aid, wid, secret


def _verdict(number=41, sha=SHA_A, *, by=BOT, how="approved", at=None) -> dict:
    return {
        **_pr(sha, number, action="reviewed", at=at),
        "review": {"type": f"pull_request_review_{how}", "content": "text"},
        "sender": {"login": by},
    }


def _idle(world, n=20, step=60) -> None:
    for _ in range(n):
        _tick(world, step)


# ---- the rule and its consent -------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad",
    [
        {"when": [], "same": ONCE},
        {"when": DONE["when"], "same": []},
        {"when": DONE["when"], "same": ["pull_request.title"]},
        {"when": DONE["when"], "same": [ONCE[0], ONCE[0]]},
        {"when": DONE["when"]},
        "yes",
    ],
)
def test_the_rule_is_strict(bad):
    with pytest.raises(model.AutomationError):
        model.validate_trigger(
            {"kind": "webhook", "webhook_id": "w", "once_per": ONCE, "done_when": bad}
        )


def test_only_a_started_session_is_run_again(world):
    with pytest.raises(model.AutomationError, match="only a session"):
        model.validate_config(
            {
                "name": "x",
                "trigger": {
                    "kind": "webhook",
                    "webhook_id": "w",
                    "once_per": ONCE,
                    "done_when": DONE,
                },
                "action": {"kind": "tell_hq", "message": {"text": "hi"}},
            }
        )


def test_the_consent_discloses_it_and_without_it_the_scope_is_unchanged(world):
    aid, _wid, _secret = _made(world)
    row = store.get(aid)
    before = model.scope_of(row["config"], row["pins"])
    assert "done_when" not in before
    cfg = {**row["config"], "trigger": {**row["config"]["trigger"], "done_when": DONE}}
    scope = model.scope_of(cfg, row["pins"])
    assert model.widened(before, scope) == ["when it runs again without a verdict changed"]
    text = "\n".join(model.describe(scope))
    assert "Runs again, up to 2 more times" in text and f"sender.login is “{BOT}”" in text
    other = json.loads(json.dumps(cfg))
    other["trigger"]["done_when"]["when"][1]["value"] = "mallory"
    again = model.scope_of(other, row["pins"])
    assert model.describe(again) != model.describe(scope)
    assert routes.scope_digest(again) != routes.scope_digest(scope)


# ---- the watch ----------------------------------------------------------------------------------


def test_a_verdict_ends_the_watch_and_nothing_runs_again(world):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    _send(world, wid, secret, _verdict())
    _idle(world)
    assert world.heads() == [SHA_A]
    (run,) = _runs(aid)
    assert "verdict" in [s["step"] for s in store.get_run(run["id"])["steps"]]
    assert store.recovery_candidates() == []


def test_a_session_that_ended_without_a_verdict_runs_again_twice_then_rings_once(world):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    _tick(world, 30)
    _tick(world, 120)
    assert len(world.briefed) == 1, "its verdict has its grace"
    _idle(world, 90)
    assert len(world.briefed) == 3
    bells = [b for b in _bells(f"automation:{aid}:") if b["title"].startswith("No verdict seen")]
    assert len(bells) == 1
    assert store.recovery_candidates() == []


def test_a_verdict_while_the_next_try_waits_cancels_it(world):
    _aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    _idle(world, 4)  # ended, its grace over: the re-run is queued, 60 s from now
    assert any(r["queue_capacity"] == "retry" for r in _runs(_aid))
    _send(world, wid, secret, _verdict())
    _idle(world)
    assert len(world.briefed) == 1


def test_a_receipt_that_came_before_the_run_was_recorded_counts(world, monkeypatch):
    """The session published, and only then did the app record that it started."""
    _aid, wid, secret = _watching(world)
    real = store.finish_run
    key = webhook_events.done_key(DONE, _verdict())

    def late(rid, *a, **k):
        store.note_receipt(_aid, key, body="b1", source=wid, received_at=time.time())
        return real(rid, *a, **k)

    with monkeypatch.context() as m:
        m.setattr(store, "finish_run", late)
        _send(world, wid, secret, _pr())
    _idle(world)
    assert len(world.briefed) == 1


@pytest.mark.parametrize(
    "payload",
    [
        _verdict(by="mallory"),
        _verdict(how="comment"),
        _verdict(sha=SHA_B),
        _verdict(number=42),
    ],
    ids=["another account", "a comment", "another head", "another pull request"],
)
def test_only_the_reviewers_verdict_on_that_head_counts(world, payload):
    _aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    _send(world, wid, secret, payload)
    _idle(world, 5)
    assert len(world.briefed) == 2


# ---- what is never run again ---------------------------------------------------------------------


@pytest.mark.parametrize("how", ["open", "asking", "background", "unreadable"])
def test_a_session_that_may_still_publish_is_never_run_again(world, sessions, how):
    aid, wid, secret = _watching(world)
    sessions.default = how
    _send(world, wid, secret, _pr())
    _idle(world, 60, 120)
    assert len(world.briefed) == 1
    assert len(_bells(f"automation:{aid}:{_runs(aid)[0]['id']}:open")) == 1
    _idle(world, 26, 3600)
    assert len(world.briefed) == 1 and store.recovery_candidates() == []


@pytest.mark.parametrize("how", ["taken", "gone"])
def test_a_session_the_operator_took_over_is_theirs_and_the_missing_verdict_is_told(
    world, sessions, how
):
    aid, wid, secret = _watching(world)
    sessions.default = how
    _send(world, wid, secret, _pr())
    _idle(world, 100, 120)
    assert len(world.briefed) == 1
    (bell,) = _bells(f"automation:{aid}:{_runs(aid)[0]['id']}:open")
    assert "you took its session over" in bell["reason"]
    _idle(world, 26, 3600)
    assert len(world.briefed) == 1 and store.recovery_candidates() == []


def test_a_session_the_close_sweep_archived_has_ended(world, sessions):
    _aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    run = _runs(_aid)[0]
    store.add_step(run["id"], "session_closed", automation_runner.CLOSED_BY_SWEEP)
    sessions.default = "gone"
    _idle(world, 5)
    assert len(world.briefed) == 2


def test_a_superseded_or_closed_head_is_not_run_again(world):
    _aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr(SHA_A, 41))
    _send(world, wid, secret, _pr(SHA_A, 42))
    _send(world, wid, secret, _pr(SHA_B, 41))
    _send(world, wid, secret, _pr(SHA_A, 42, action="closed", state="closed"))
    _send(world, wid, secret, _verdict(sha=SHA_B))
    _idle(world)
    assert len(world.briefed) == 3 and store.recovery_candidates() == []


def test_a_webhook_that_never_delivered_a_verdict_proves_nothing(world):
    aid, wid, secret = _watching(world)
    with store._tx() as con:
        con.execute("DELETE FROM automation_receipts")
    _send(world, wid, secret, _pr())
    _idle(world)
    assert len(world.briefed) == 1
    (bell,) = _bells(f"automation:{aid}:")
    assert "never delivered a verdict" in bell["reason"]


@pytest.mark.parametrize("how", ["restart", "refused", "relay", "stood still"])
def test_a_receiver_that_was_not_up_proves_nothing(world, monkeypatch, how):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    _tick(world, 30)
    if how == "restart":
        webhook_channel.reset_for_tests()
        _restart(monkeypatch)
    elif how == "refused":
        with monkeypatch.context() as m:
            m.setattr(webhook_inbox, "ENTRIES_MAX", 0)
            assert _send(world, wid, secret, _verdict()) == 503
    elif how == "relay":
        from agent_sessions import webhook_relay

        monkeypatch.setattr(webhook_relay, "_seen", ("b", 1))
        monkeypatch.setattr(webhook_relay, "_ok_at", world.now - 5)
        webhook_relay._channel({"attached": True, "boot": "b", "epoch": 2})
    _idle(world, 10, 600 if how == "stood still" else 60)
    assert len(world.briefed) == 1
    (bell,) = _bells(f"automation:{aid}:")
    assert "may have been missed" in bell["reason"]


def test_a_receipt_still_in_the_inbox_holds_the_decision(world, monkeypatch):
    _aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())

    async def busy(*_a, **_k):
        return False

    real = hook_routes.webhook_actions.handle
    monkeypatch.setattr(hook_routes.webhook_actions, "handle", busy)
    assert _send(world, wid, secret, _verdict()) == 202
    _idle(world, 15, 60)
    assert len(world.briefed) == 1, "its verdict is here, only not decided yet"
    monkeypatch.setattr(hook_routes.webhook_actions, "handle", real)
    _idle(world, 10, 60)
    assert len(world.briefed) == 1 and store.recovery_candidates() == []


def test_the_rule_changed_since_is_never_guessed(world):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    cfg = json.loads(json.dumps(store.get(aid)["config"]))
    cfg["trigger"]["done_when"]["when"][1]["value"] = "other-bot"
    store.mutate(aid, lambda _r: {"config": cfg})
    _approve(aid)
    _idle(world)
    assert len(world.briefed) == 1


def test_paused_meanwhile_the_next_try_is_kept_and_runs_on_resume(world):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    routes._simple(aid, "pause")
    _idle(world)
    assert len(world.briefed) == 1
    routes._simple(aid, "resume")
    _tick(world, 60)
    _tick(world, 60)
    assert len(world.briefed) == 2


def test_the_daily_cap_bounds_the_next_tries_too(world):
    _aid, wid, secret = _watching(world, max_runs_per_day=1)
    _send(world, wid, secret, _pr())
    _idle(world, 10, 60)
    assert len(world.briefed) == 1


def test_a_restart_between_every_two_steps_of_the_watch_changes_nothing(world, monkeypatch):
    """Every step re-derived: each tick here is a new owner with nothing remembered but the store.
    The receiver's gap is cleared, so only the steps are tested, not the (conservative) evidence."""
    _aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    for _ in range(60):
        _restart(monkeypatch)
        _tick(world, 60)
        with store._tx() as con:
            con.execute("DELETE FROM webhook_gaps")
    assert len(world.briefed) == 3


# ---- the run id a session echoes ----------------------------------------------------------------


def _marked(run_id: str, **kw) -> dict:
    v = _verdict(**kw)
    v["review"]["content"] = f"Looks right.\n\n<!-- battlelab-run: {run_id} -->"
    return v


def _run_for(aid: str, sha: str) -> dict:
    return next(r for r in _runs(aid) if r["inputs"]["delivered"]["head_sha"] == sha)


def test_the_brief_asks_for_the_mark_only_where_a_verdict_is_awaited(world):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    assert world.briefed[0].endswith(f"<!-- battlelab-run: {_runs(aid)[0]['id']} -->")
    _other, wid2, secret2 = _made(world)
    _send(world, wid2, secret2, _pr())
    assert "battlelab-run" not in world.briefed[1]


def test_a_verdict_is_one_event_on_exactly_the_run_it_names(world, sessions):
    aid, wid, secret = _watching(world)
    sessions.default = "open"
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid, secret, _pr(SHA_B))
    a, b = _run_for(aid, SHA_A), _run_for(aid, SHA_B)
    _send(world, wid, secret, _marked(b["id"], sha=SHA_B))
    _send(world, wid, secret, _marked(b["id"], sha=SHA_B))  # redelivered
    assert store.verdict_at(b["id"]) is not None and store.verdict_at(a["id"]) is None
    steps = [s["step"] for s in store.get_run(b["id"])["steps"]]
    assert steps.count("verdict") == 1, "at once, not at the next pass"


def test_the_older_heads_late_verdict_names_its_own_run_and_the_new_head_is_reviewed(
    world, sessions
):
    aid, wid, secret = _watching(world)
    sessions.default = "open"
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid, secret, _pr(SHA_B))
    a, b = _run_for(aid, SHA_A), _run_for(aid, SHA_B)
    _send(world, wid, secret, _marked(a["id"], sha=SHA_B))  # A's, on what is B's head by then
    assert store.verdict_at(b["id"]) is None
    sessions.default = "ended"
    _idle(world, 6)
    assert world.heads()[2:] == [SHA_B], "B's own is missing, so B is run again"


@pytest.mark.parametrize("who", ["another account", "another install"])
def test_a_mark_counts_only_from_the_reviewer_and_only_for_a_run_of_this_install(world, who):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    run = _runs(aid)[0]
    forged = _marked(run["id"], by="mallory") if who == "another account" else _marked("a" * 32)
    _send(world, wid, secret, forged)
    assert store.verdict_at(run["id"]) is None
    _idle(world, 6)
    assert len(world.briefed) == 2, "it finished nothing here"


def test_a_mark_of_another_pull_requests_run_counts_for_nothing_here(world):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr(SHA_A, 41))
    _send(world, wid, secret, _pr(SHA_B, 42))
    other = _run_for(aid, SHA_B)
    _send(world, wid, secret, _marked(other["id"], sha=SHA_A, number=41))
    assert store.verdict_at(other["id"]) is None
    assert store.verdict_at(_run_for(aid, SHA_A)["id"]) is None


def test_a_rerun_is_settled_by_a_verdict_that_names_either_of_its_sessions(world):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    first = _runs(aid)[0]
    _idle(world, 6)
    assert len(world.briefed) == 2
    _send(world, wid, secret, _marked(first["id"]))
    _idle(world, 30)
    assert len(world.briefed) == 2 and store.recovery_candidates() == []


def test_an_issues_verdict_is_the_reviewers_comment(world):
    from agent_sessions import webhooks
    from test_webhook_recovery import ENGINE

    wh, secret = webhooks.create("ci")
    once = ["repository.full_name", "issue.number", "issue.title", "issue.body"]
    done = {
        "when": [
            {"path": "action", "op": "is", "value": "created"},
            {"path": "comment", "op": "exists"},
            {"path": "issue.pull_request", "op": "missing"},
            {"path": "sender.login", "op": "is", "value": BOT},
        ],
        "same": once,
    }
    cfg = {
        "name": "Review issues",
        "trigger": {
            "kind": "webhook",
            "webhook_id": wh["id"],
            "when": [{"path": "comment", "op": "missing"}],
            "once_per": once,
            "done_when": done,
        },
        "action": {
            "kind": "start_session",
            "engine": ENGINE,
            "folder": str(world.folder),
            "message": {"text": "look"},
        },
    }
    aid = routes._create(cfg)["id"]
    _approve(aid)
    issue = {"number": 7, "title": "T", "body": "B", "state": "open"}
    base = {"repository": {"full_name": "example-org/shop"}, "issue": issue}
    _send(world, wh["id"], secret, {**base, "action": "opened", "sender": {"login": "dev"}})
    (run,) = _runs(aid)
    said = {**base, "action": "created", "comment": {"id": 1, "body": "fine"}}
    _send(world, wh["id"], secret, {**said, "sender": {"login": "dev"}})
    assert store.verdict_at(run["id"]) is None
    _send(world, wh["id"], secret, {**said, "sender": {"login": BOT}})
    assert store.verdict_at(run["id"]) is not None


def test_a_start_that_failed_is_no_rerun(world):
    _aid, wid, secret = _watching(world)
    world.fail = [refused()]
    _send(world, wid, secret, _pr())
    _idle(world, 90)
    assert len(world.briefed) == 3, "one start failed; then one review and two re-runs"


def test_a_late_verdict_of_the_older_head_is_told_and_never_counted(world, sessions):
    """Head B was pushed while A's review ran; A's session publishes late, on what is B's head by
    then. B's own session ended without a verdict. Counting it would lose B's review in silence;
    running B again could double it. It is told."""
    aid, wid, secret = _watching(world)
    sessions.default = "open"
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid, secret, _pr(SHA_B))
    run_b = next(r for r in _runs(aid) if r["inputs"]["delivered"]["head_sha"] == SHA_B)
    _send(world, wid, secret, _verdict(sha=SHA_B))  # A's, arriving as B's
    sessions.by_key[run_b["session_key"]] = "ended"
    _idle(world, 20)
    assert len(world.briefed) == 2
    (bell,) = _bells(f"automation:{aid}:{run_b['id']}:verdict")
    assert "older revision's session" in bell["reason"] and SHA_B in bell["reason"]


def test_how_many_unmarked_verdicts_came_is_no_proof_of_whose_they_are(world, sessions):
    """Hermes on #2490: A's session publishes twice while B's is open; B never does."""
    aid, wid, secret = _watching(world)
    sessions.default = "open"
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid, secret, _pr(SHA_B))
    run_b = _run_for(aid, SHA_B)
    _send(world, wid, secret, _verdict(sha=SHA_B))
    _send(world, wid, secret, _verdict(sha=SHA_B, how="rejected"))
    assert store.verdict_at(run_b["id"]) is None
    sessions.by_key[run_b["session_key"]] = "ended"
    _idle(world, 10)
    assert store.verdict_at(run_b["id"]) is None and len(world.briefed) == 2
    (bell,) = _bells(f"automation:{aid}:{run_b['id']}:verdict")
    assert "older revision's session" in bell["reason"]


def test_a_mark_resolves_what_counting_cannot(world, sessions):
    aid, wid, secret = _watching(world)
    sessions.default = "open"
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid, secret, _pr(SHA_B))
    run_b = _run_for(aid, SHA_B)
    _send(world, wid, secret, _verdict(sha=SHA_B))  # A's, unmarked
    _send(world, wid, secret, _marked(run_b["id"], sha=SHA_B))
    _tick(world, 60)
    assert store.verdict_at(run_b["id"]) is not None
    assert _bells(f"automation:{aid}:{run_b['id']}") == []


def test_a_session_once_taken_over_is_never_run_again_whatever_becomes_of_it(world, sessions):
    """Hermes on #2490: its brief ended, the operator wrote in it, then archived it."""
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    _tick(world, 30)  # seen ended
    sessions.default = "taken"
    _tick(world, 30)
    sessions.default = "gone"
    _idle(world, 100, 120)
    assert len(world.briefed) == 1
    assert len(_bells(f"automation:{aid}:{_runs(aid)[0]['id']}:open")) == 1


def test_a_session_found_gone_by_the_close_sweep_was_closed_by_someone_else(world, sessions):
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    _tick(world, 30)
    store.add_step(
        _runs(aid)[0]["id"], "session_closed", "the session was already archived or gone"
    )
    sessions.default = "gone"
    _idle(world, 100, 120)
    assert len(world.briefed) == 1


def test_a_late_verdict_of_any_session_of_the_chain_settles_it(world, sessions):
    """Hermes on #2490: the second of three sessions publishes late, with its own mark."""
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr())
    _idle(world, 13)
    assert len(world.briefed) == 3
    sessions.default = "open"
    middle = sorted(_runs(aid), key=lambda r: r["reruns"])[1]
    newest = sorted(_runs(aid), key=lambda r: r["reruns"])[2]
    _send(world, wid, secret, _marked(middle["id"]))
    assert store.verdict_at(newest["id"]) is not None
    _idle(world, 100, 60)
    assert len(world.briefed) == 3 and store.recovery_candidates() == []


def test_an_unreachable_relay_is_a_gap_at_once(world, monkeypatch):
    """Hermes on #2490: nothing is decided on silence while the relay can't be reached."""
    from agent_sessions import webhook_relay

    aid, wid, secret = _watching(world)
    webhooks.set_relay(wid, "a" * 26, "https://aaaaaaaaaaaaaaaaaaaaaaaaaa.hook.battlelabos.com/")
    monkeypatch.setattr(webhook_relay, "available", lambda: True)
    monkeypatch.setattr(webhook_relay, "_seen", ("b", 1))
    monkeypatch.setattr(webhook_relay, "_ok_at", world.now - 5)
    monkeypatch.setattr(webhook_relay, "_down_since", None)
    monkeypatch.setattr(webhook_relay, "_dirty", False)
    monkeypatch.setattr(webhook_relay, "_last_sync", webhook_relay._now())

    async def down(_msg):
        raise webhook_relay.RelayError("no_relay")

    monkeypatch.setattr(webhook_relay, "_ask", down)
    _send(world, wid, secret, _pr())
    world.client.portal.call(webhook_relay.poll)
    _idle(world, 10)
    assert len(world.briefed) == 1
    (bell,) = _bells(f"automation:{aid}:")
    assert "relay could not be reached" in bell["reason"]

    async def up(_msg):
        return {"attached": True, "boot": "b", "epoch": 1}

    monkeypatch.setattr(webhook_relay, "_ask", up)
    world.client.portal.call(webhook_relay.poll)
    assert webhook_relay._down_since is None and webhook_channel.pending()


def test_a_relay_agent_that_is_gone_is_a_gap_too(world, monkeypatch):
    """Hermes on #2490: its socket is gone, so there is nothing to ask — and nothing arrives."""
    from agent_sessions import webhook_relay

    aid, wid, secret = _watching(world)
    webhooks.set_relay(wid, "a" * 26, "https://aaaaaaaaaaaaaaaaaaaaaaaaaa.hook.battlelabos.com/")
    monkeypatch.setattr(webhook_relay, "_down_since", None)
    monkeypatch.setattr(webhook_relay, "available", lambda: False)
    _send(world, wid, secret, _pr())
    for _ in range(3):
        world.client.portal.call(webhook_relay.poll)
        _tick(world, 60)
    with store._read() as con:
        assert con.execute("SELECT COUNT(*) FROM webhook_gaps").fetchone()[0] == 1, "one stretch"
    _idle(world, 8)
    assert len(world.briefed) == 1
    (bell,) = _bells(f"automation:{aid}:")
    assert "relay could not be reached" in bell["reason"]


def test_an_ended_older_session_the_operator_took_up_again_publishes_for_itself(world, sessions):
    """Hermes on #2490: A ended, the operator resumed A, B started, A published unmarked on B."""
    aid, wid, secret = _watching(world)
    _send(world, wid, secret, _pr(SHA_A))
    run_a = _run_for(aid, SHA_A)
    _tick(world, 30)  # A seen ended
    sessions.by_key[run_a["session_key"]] = "taken"
    sessions.default = "open"
    _send(world, wid, secret, _pr(SHA_B))
    _tick(world, 30)
    run_b = _run_for(aid, SHA_B)
    _send(world, wid, secret, _verdict(sha=SHA_B))
    assert store.verdict_at(run_b["id"]) is None
    sessions.by_key[run_b["session_key"]] = "ended"
    _idle(world, 8)
    assert store.verdict_at(run_b["id"]) is None and len(world.briefed) == 2
    assert len(_bells(f"automation:{aid}:{run_b['id']}:verdict")) == 1


def test_an_unreachable_relay_is_nothing_to_an_install_that_gets_nothing_through_it(
    world, monkeypatch
):
    from agent_sessions import webhook_relay

    monkeypatch.setattr(webhook_relay, "_dirty", False)
    monkeypatch.setattr(webhook_relay, "_last_sync", webhook_relay._now())

    async def down(_msg):
        raise webhook_relay.RelayError("no_relay")

    monkeypatch.setattr(webhook_relay, "_ask", down)
    world.client.portal.call(webhook_relay.poll)
    assert not webhook_channel.pending()


def test_the_old_heads_review_stops_unpublished_and_the_new_head_is_reviewed(world, sessions):
    aid, wid, secret = _watching(world)
    sessions.default = "open"
    _send(world, wid, secret, _pr(SHA_A))
    _send(world, wid, secret, _pr(SHA_B))
    sessions.default = "ended"  # A saw that its head is gone and stopped; B finished
    world.now = time.time()  # the passes' clock is the deliveries' here
    _tick(world, 0)
    _send(world, wid, secret, _marked(_run_for(aid, SHA_B)["id"], sha=SHA_B))
    _idle(world)
    assert world.heads() == [SHA_A, SHA_B] and store.recovery_candidates() == []
    assert _bells(f"automation:{aid}:") == []


def test_no_rule_no_watch(world):
    aid, wid, secret = _made(world)
    _send(world, wid, secret, _pr())
    _idle(world)
    assert len(world.briefed) == 1 and store.recovery_candidates() == []
    assert _bells(f"automation:{aid}:") == []


def test_receipts_are_bounded_to_their_automation_and_go_with_it(world):
    aid, wid, secret = _watching(world)
    other, wid2, _s = _made(world)
    store.note_receipt(aid, "k", body="b", source=wid2, received_at=1.0)  # not its webhook
    with store._read() as con:
        assert con.execute("SELECT COUNT(*) FROM automation_receipts").fetchone()[0] == 1
    store.delete(aid)
    with store._read() as con:
        assert con.execute("SELECT COUNT(*) FROM automation_receipts").fetchone()[0] == 0
    assert webhooks.get(wid)["id"] == wid and webhook_inbox.waiting(wid, before=1e12) is False
