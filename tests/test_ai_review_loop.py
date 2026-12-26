"""Periodic AI review loop (#356 Phase 2) against a MOCKED endpoint (httpx.MockTransport
— no real network in CI).

The load-bearing guarantees: change-detection runs BEFORE any endpoint call (an unchanged
session never costs a request), excluded/archived sessions are skipped, the prefs
``enabled`` flag is re-read per sweep, the env kill-switch keeps the task from sweeping at
all, a failed review persists nothing (so the session is retried), endpoint calls are
capped + serialized per sweep, and the run loop honors the prefs interval with backoff on
consecutive all-failure sweeps.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import threading

import httpx
import pytest

from agent_sessions import ai_review_loop, metadata, prefs, prompts, review, webterm

SECRET = "sk-review-secret-31337"  # noqa: S105 — test fixture value
BASE = "https://ai.test/v1"
SID = "claude:11111111-1111-1111-1111-111111111111"  # exists in fake_jsonl
LIVE_ONLY_SID = "claude:99999999-9999-9999-9999-999999999999"  # no jsonl on disk


@pytest.fixture(autouse=True)
def _reset_review(monkeypatch):
    monkeypatch.setattr(review, "_TRANSPORT", None)
    review._models_cache.clear()
    yield
    review._models_cache.clear()


@pytest.fixture
def ai_prefs(tmp_home, monkeypatch):
    """Point prefs at tmp and store a configured + ENABLED ai_review block."""
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(tmp_home / "prefs.json"))
    prefs.set_ai_review(
        {
            "egress_acknowledged": True,
            "enabled": True,
            "base_url": BASE,
            "api_key": SECRET,
            "model": "test-model",
        }
    )
    return tmp_home


def _chat_transport(calls: list, *, status=200, recap_ok=True):
    summary = {
        "summary": "Editing tests",
        "title": "Fix the tests",
        "intervention_required": False,
        "reason": "",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        # Each review makes TWO calls (#481): the tail summary, then the whole-session recap —
        # answered differently (keyed on the recap prompt) so the loop genuinely persists a recap.
        # ``recap_ok=False`` makes ONLY the recap call return a shape-invalid body, so the summary
        # persists but the recap fails (fail-soft) — exercising the recap retry/backfill path.
        payload = json.loads(request.content)
        is_recap = "returning to a coding-agent session" in payload["messages"][0]["content"]
        if is_recap:
            body = {"recap": "Cloned repo.\nFixed tests."} if recap_ok else {"no_recap_key": True}
        else:
            body = summary
        return httpx.Response(
            status,
            json={"choices": [{"message": {"content": json.dumps(body)}}]},
        )

    return httpx.MockTransport(handler)


class _FakeRegistry:
    def __init__(self, rows):
        self._rows = rows

    def snapshot(self):
        return list(self._rows)


def _row(key, *, engine="claude"):
    return {"id": key, "engine": engine, "sid": key.split(":", 1)[-1], "attached": False}


def _sweep(reg):
    return asyncio.run(ai_review_loop.sweep(reg))


# ---- sweep: selection + change detection ---------------------------------------------


def test_sweep_reviews_changed_session(ai_prefs, fake_jsonl, monkeypatch):
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    reviewed, failures = _sweep(_FakeRegistry([_row(SID)]))
    assert reviewed == [SID]
    assert failures == 0
    assert len(calls) == 2  # one summary call + one recap call (#481)
    m = metadata.get(SID)
    assert m.ai_summary == "Editing tests"
    assert m.ai_recap == "Cloned repo.\nFixed tests."
    assert m.reviewed_at is not None
    assert m.review_fingerprint
    assert m.recap_fingerprint


def test_sweep_skips_unchanged_without_calling_endpoint(ai_prefs, fake_jsonl, monkeypatch):
    # The issue's change-detection requirement: across two sweeps with unchanged content the
    # session is reviewed EXACTLY once — the second pass is fingerprint-only, local. One review
    # is two calls (#481): the summary + the recap.
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    reg = _FakeRegistry([_row(SID)])
    assert _sweep(reg) == ([SID], 0)
    assert _sweep(reg) == ([], 0)  # unchanged → skipped before any network I/O
    assert len(calls) == 2


def test_sweep_reviews_again_when_content_changes(ai_prefs, fake_jsonl, monkeypatch):
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    reg = _FakeRegistry([_row(SID)])
    assert _sweep(reg) == ([SID], 0)
    webterm._buffer_append(SID, b"fresh terminal output moves the fingerprint\r\n")
    assert _sweep(reg) == ([SID], 0)
    assert len(calls) == 4  # two reviews × (summary + recap) (#481)


def test_sweep_retries_recap_when_summary_fresh_but_recap_failed(ai_prefs, fake_jsonl, monkeypatch):
    # #481 (Hermes #482): summary succeeds but the recap call fails → review_fingerprint advances
    # while recap_fingerprint stays empty. The next sweep, with UNCHANGED content, must STILL
    # re-review to retry the recap — it must NOT skip on the summary fingerprint alone (otherwise
    # a failed/absent recap is stranded until the tail changes; same gap as legacy summary-only
    # sessions needing recap backfill).
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls, recap_ok=False))
    reg = _FakeRegistry([_row(SID)])
    assert _sweep(reg) == ([SID], 0)
    m = metadata.get(SID)
    assert m.review_fingerprint  # summary persisted
    assert m.ai_recap == ""  # recap failed → not persisted
    assert not m.recap_fingerprint
    # Unchanged content, but the recap is still stale → re-reviewed, not skipped.
    assert _sweep(reg) == ([SID], 0)
    assert len(calls) == 3  # only the recap retried
    retry = metadata.get(SID)
    assert retry.recap_failed_at is not None
    assert retry.reviewed_at == m.reviewed_at and retry.review_fingerprint == m.review_fingerprint
    assert retry.ai_summary == m.ai_summary and retry.review_failed_at is None


@pytest.mark.parametrize(
    ("tail_due", "recap_due", "expected"),
    [
        (False, False, []),
        (True, False, ["tail_review"]),
        (False, True, ["session_recap"]),
        (True, True, ["tail_review", "session_recap"]),
    ],
)
def test_stable_sweep_only_runs_due_passes_off_loop(
    ai_prefs, fake_jsonl, monkeypatch, tail_due, recap_due, expected
):
    """Count real reads, including those used to rank, and compare the two exact payloads."""
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    cfg = prefs.get_ai_review()
    tail, tail_fp = review.gather_review_input(SID, cfg["max_input_chars"], {})
    recap, recap_fp = review.gather_recap_input(SID, review.recap_input_chars(cfg), {})
    metadata.patch(
        SID,
        reviewed_at=42.0,
        ai_summary="Previous",
        review_fingerprint="prior" if tail_due else tail_fp,
        recap_fingerprint="prior" if recap_due else recap_fp,
    )
    counts = {"_turns": 0, "_index_from_raw": 0, "patch": 0}
    on_loop = []

    def observe(module, name):
        original = getattr(module, name)

        def measured(*args, **kwargs):
            counts[name] += 1
            if threading.current_thread() is threading.main_thread():
                on_loop.append(name)
            return original(*args, **kwargs)

        scoped.setattr(module, name, measured)

    with monkeypatch.context() as scoped:
        # Keep setup and verification reads out of the measured interval.
        observe(review, "_turns")
        observe(metadata, "_index_from_raw")
        observe(metadata, "patch")
        assert _sweep(_FakeRegistry([_row(SID)])) == ([SID] if expected else [], 0)
    assert not on_loop
    assert counts["_turns"] == (2 if tail_due else 1)
    assert counts["_index_from_raw"] <= (6 if expected else 1)
    assert counts["patch"] == len(expected)
    payloads = [json.loads(c.content)["messages"] for c in calls]
    assert [p[0]["content"] for p in payloads] == [prompts.effective(name) for name in expected]
    assert [p[1]["content"] for p in payloads] == [
        tail if name == "tail_review" else recap for name in expected
    ]
    row = metadata.get(SID)
    assert (row.review_fingerprint, row.recap_fingerprint) == (tail_fp, recap_fp)
    if not tail_due:
        assert row.reviewed_at == 42 and row.ai_summary == "Previous"


def test_prepared_review_keeps_the_exact_evidence_sources(ai_prefs, monkeypatch):
    from agent_sessions import transcript

    calls = []
    operator = "Keep the deployment on hold"
    draft = "Unsent request to deploy now"
    turns = [transcript.Turn("user", operator, ts=123.0)]
    monkeypatch.setattr(review, "_turns", lambda *args: turns)
    metadata.patch(SID, draft={"text": draft})

    def handler(request):
        calls.append(request)
        if len(calls) == 1:
            body = {
                "summary": "Waiting",
                "intervention_required": False,
                "assessment": {
                    "current_state": "On hold",
                    "evidence_refs": [
                        {"source": "operator", "quote": operator},
                        {"source": "operator", "quote": draft},
                    ],
                },
            }
        else:
            body = {"recap": "Deployment paused."}
        return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(body)}}]})

    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))
    assert _sweep(_FakeRegistry([_row(SID)])) == ([SID], 0)
    row = metadata.get(SID)
    rec = row.ai_assessment
    assert len(calls) == 2 and rec["source_fingerprint"] == row.review_fingerprint
    assert rec["latest_source_at"] == 123 and rec["coverage"]["refs_dropped"] == 1
    assert [ref["quote"] for ref in rec["evidence_refs"]] == [operator]


def test_manual_review_still_forces_a_current_tail(ai_prefs, fake_jsonl, monkeypatch):
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    assert _sweep(_FakeRegistry([_row(SID)])) == ([SID], 0)
    calls.clear()
    asyncio.run(review.run_review(SID))
    assert len(calls) == 1
    assert json.loads(calls[0].content)["messages"][0]["content"] == prompts.effective(
        "tail_review"
    )


def test_sweep_skips_excluded(ai_prefs, fake_jsonl, monkeypatch):
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    metadata.patch(SID, review_excluded=True)
    assert _sweep(_FakeRegistry([_row(SID)])) == ([], 0)
    assert calls == []


def test_sweep_skips_archived(ai_prefs, fake_jsonl, monkeypatch):
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    metadata.patch(SID, archived=True)
    assert _sweep(_FakeRegistry([_row(SID)])) == ([], 0)
    assert calls == []


def test_sweep_skips_unreviewable_session(ai_prefs, fake_jsonl, monkeypatch):
    # No transcript + no live output → gather fails soft, no endpoint call, no crash.
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    reg = _FakeRegistry([_row("claude:88888888-8888-8888-8888-888888888888")])
    assert _sweep(reg) == ([], 0)
    assert calls == []


# ---- sweep: gating -------------------------------------------------------------------


def test_sweep_disabled_flag_makes_no_calls(ai_prefs, fake_jsonl, monkeypatch):
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    prefs.set_ai_review({"enabled": False})
    assert _sweep(_FakeRegistry([_row(SID)])) == ([], 0)
    assert calls == []
    # Re-enabling takes effect at the very next sweep — no restart, prefs re-read live.
    prefs.set_ai_review({"enabled": True})
    assert _sweep(_FakeRegistry([_row(SID)])) == ([SID], 0)
    assert len(calls) == 2  # summary + recap (#481)


def test_sweep_unconfigured_makes_no_calls(tmp_home, fake_jsonl, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(tmp_home / "prefs.json"))
    prefs.set_ai_review(
        {"egress_acknowledged": True, "enabled": True, "base_url": BASE}
    )  # no API key stored
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    assert _sweep(_FakeRegistry([_row(SID)])) == ([], 0)
    assert calls == []


def test_kill_switch_run_never_sweeps(ai_prefs, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_AI_REVIEW_LOOP", "0")
    assert ai_review_loop.loop_enabled() is False
    swept = []

    async def fake_sweep(reg):
        swept.append(reg)
        return [], 0

    monkeypatch.setattr(ai_review_loop, "sweep", fake_sweep)
    # run() returns immediately — the task is effectively never started.
    asyncio.run(ai_review_loop.run(_FakeRegistry([_row(SID)])))
    assert swept == []


def test_kill_switch_defaults_on(monkeypatch):
    monkeypatch.delenv("AGENT_SESSIONS_AI_REVIEW_LOOP", raising=False)
    assert ai_review_loop.loop_enabled() is True


# ---- sweep: failure semantics --------------------------------------------------------


def test_failed_review_persists_nothing_and_is_retried(ai_prefs, fake_jsonl, monkeypatch):
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls, status=500))
    reg = _FakeRegistry([_row(SID)])
    assert _sweep(reg) == ([], 1)
    m = metadata.get(SID)
    assert m.reviewed_at is None  # failure never masquerades as a fresh review
    assert not m.review_fingerprint  # ...so the session stays "changed"
    assert _sweep(reg) == ([], 1)  # and IS retried next sweep
    assert len(calls) == 2


# ---- sweep: cap + serialization ------------------------------------------------------


def test_sweep_caps_and_spaces_endpoint_calls(ai_prefs, fake_jsonl, monkeypatch):
    # `shell:` keys throughout the cap/order tests: their screen IS their evidence, whereas a
    # screen-only claude session is one the sweep deliberately waits on (no first turn yet).
    # 5 changed sessions, cap 4: exactly SWEEP_CAP SESSIONS reviewed (each = 2 endpoint calls,
    # summary + recap, #481), reviewed strictly one session at a time with CALL_SPACING_S between
    # sessions — a sweep can't stampede the endpoint.
    keys = [f"shell:aaaaaaa{i}-0000-0000-0000-00000000000{i}" for i in range(5)]
    for k in keys:
        webterm._buffer_append(k, f"agent output for {k}\r\n".encode())
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    sleeps = []
    real_sleep = asyncio.sleep

    async def recording_sleep(delay):
        sleeps.append(delay)
        await real_sleep(0)

    monkeypatch.setattr(ai_review_loop.asyncio, "sleep", recording_sleep)
    reviewed, failures = _sweep(_FakeRegistry([_row(k) for k in keys]))
    assert len(reviewed) == ai_review_loop.SWEEP_CAP
    assert len(calls) == 2 * ai_review_loop.SWEEP_CAP  # each review = summary + recap (#481)
    assert failures == 0
    # Spacing between consecutive calls only (none before the first).
    spacing = [d for d in sleeps if d == ai_review_loop.CALL_SPACING_S]
    assert len(spacing) == ai_review_loop.SWEEP_CAP - 1


# ---- run loop: interval + backoff ----------------------------------------------------


class _StopLoop(Exception):
    pass


def test_run_honors_interval_and_backs_off_on_failures(ai_prefs, monkeypatch):
    prefs.set_ai_review({"interval_minutes": 2})
    timeouts = []

    # The interval is now the timeout on the wake-wait (so a kick can cut it short). With no
    # kick, the wait always times out → a sweep runs; we record the timeout to assert backoff.
    async def fake_wait_for(awaitable, timeout):
        timeouts.append(timeout)
        if asyncio.iscoroutine(awaitable):
            awaitable.close()  # we never actually await the event in this test
        if len(timeouts) >= 4:
            raise _StopLoop
        raise TimeoutError  # interval elapsed, no kick → proceed to sweep

    monkeypatch.setattr(ai_review_loop.asyncio, "wait_for", fake_wait_for)
    outcomes = iter([([], 1), ([], 1), ([SID], 0)])

    async def fake_sweep(reg):
        return next(outcomes)

    monkeypatch.setattr(ai_review_loop, "sweep", fake_sweep)
    with pytest.raises(_StopLoop):
        asyncio.run(ai_review_loop.run(_FakeRegistry([])))
    # 120s prefs interval; ×2 then ×4 after consecutive all-failure sweeps; a successful
    # sweep resets the cadence.
    assert timeouts == [120, 240, 480, 120]


# ---- run loop: early wake on new-session kick (#413) ---------------------------------


def test_request_review_soon_is_noop_before_loop_armed(monkeypatch):
    # Before run() arms the loop (or under the kill-switch), a kick must be a harmless no-op.
    monkeypatch.setattr(ai_review_loop, "_wake", None)
    ai_review_loop.request_review_soon()  # must not raise


def test_kick_wakes_loop_before_the_interval(ai_prefs, monkeypatch):
    # A real (minutes-long) interval means a sweep this quickly can ONLY come from the kick.
    monkeypatch.setattr(ai_review_loop, "KICK_GRACE_S", 0.0)

    async def scenario():
        swept = []
        done = asyncio.Event()

        async def fake_sweep(reg):
            swept.append(reg)
            done.set()
            return [], 0

        monkeypatch.setattr(ai_review_loop, "sweep", fake_sweep)
        task = asyncio.create_task(ai_review_loop.run(_FakeRegistry([_row(SID)])))
        await asyncio.sleep(0.05)  # let run() arm the wake event and start waiting
        assert swept == []  # interval is minutes away — nothing yet
        ai_review_loop.request_review_soon()  # the new-session kick
        await asyncio.wait_for(done.wait(), timeout=2.0)
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        assert len(swept) == 1

    asyncio.run(scenario())


# ---- #611: fair sweep order + the first-send kick ---------------------------------------


def test_never_reviewed_session_is_not_starved_by_noisy_older_ones(
    ai_prefs, fake_jsonl, monkeypatch
):
    """`snapshot()` is insertion-ordered and SWEEP_CAP bounds ATTEMPTS. An agent that is
    actively working changes its frame every sweep, so in insertion order the first SWEEP_CAP
    busy sessions consumed the whole budget forever and anything behind them was starved —
    a brand-new session sat at `(untitled)` indefinitely. Ordering by `reviewed_at` makes the
    cap a fair rotation."""
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))

    noisy = [f"shell:{i}{i}{i}{i}{i}{i}{i}{i}-1111-1111-1111-111111111111" for i in range(1, 6)]
    for i, key in enumerate(noisy):
        webterm._buffer_append(key, f"busy agent {i} output\r\n".encode())
        # Already reviewed a moment ago, and still changing (their frames differ every sweep).
        metadata.patch(key, reviewed_at=1000.0 + i, review_fingerprint="stale")
    assert len(noisy) > ai_review_loop.SWEEP_CAP

    fresh = "shell:99999999-9999-9999-9999-999999999999"
    webterm._buffer_append(fresh, b"the user just sent their first message\r\n")
    assert metadata.get(fresh).reviewed_at is None

    # Registry order puts the never-reviewed session LAST, exactly as insertion order would.
    reviewed, failures = _sweep(_FakeRegistry([_row(k) for k in [*noisy, fresh]]))
    assert failures == 0
    assert fresh in reviewed, "a never-reviewed session must win the first sweep, not starve"
    assert len(reviewed) == ai_review_loop.SWEEP_CAP


def test_sweep_rotates_through_the_stalest_sessions(ai_prefs, fake_jsonl, monkeypatch):
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    keys = [f"shell:{i}{i}{i}{i}{i}{i}{i}{i}-2222-2222-2222-222222222222" for i in range(1, 6)]
    for i, key in enumerate(keys):
        webterm._buffer_append(key, f"output {i}\r\n".encode())
        metadata.patch(key, reviewed_at=2000.0 + i, review_fingerprint="stale")

    # Present them FRESHEST-first, so insertion order is the exact opposite of staleness order.
    reviewed, _ = _sweep(_FakeRegistry([_row(k) for k in reversed(keys)]))
    # The four stalest (lowest reviewed_at) go first — not the four first in the registry.
    assert set(reviewed) == set(keys[: ai_review_loop.SWEEP_CAP])


def test_sweep_waits_for_the_first_turn_of_a_transcript_engine(ai_prefs, fake_jsonl, monkeypatch):
    """The screenshot bug: the launch kick swept a just-created opencode session ~3 s in, before
    the user's first message existed and before its placeholder had an alias. All the model had
    was the agent's splash spinner, so it wrote a brief about its own missing input ("no prior
    context available") — and that brief stood through the whole first task, because a session
    reviewed a moment ago sorts LAST in the rotation. An engine that keeps a transcript is not
    reviewable by the sweep until that transcript has a turn."""
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    splash = [
        "opencode:new-abb97165-f018-4b38-a778-3d0a3f946f57",  # unreconciled placeholder
        "claude:99999999-9999-9999-9999-999999999999",  # claude writes no JSONL before a turn
    ]
    for key in splash:
        webterm._buffer_append(key, b"\xe2\x96\x88\xe2\x96\x88 loading\r\n")
    reviewed, failures = _sweep(_FakeRegistry([_row(k, engine=k.split(":")[0]) for k in splash]))
    assert (reviewed, failures) == ([], 0)
    assert calls == []
    assert all(metadata.get(k).reviewed_at is None for k in splash)

    # Once the conversation has a turn, the same session is reviewed.
    webterm._buffer_append(SID, b"working\r\n")
    assert _sweep(_FakeRegistry([_row(SID)])) == ([SID], 0)


def test_sweep_still_reviews_a_shell_on_its_screen(ai_prefs, fake_jsonl, monkeypatch):
    """`shell` keeps no transcript (#636): its screen is its evidence and the gate never
    applies to it."""
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    key = "shell:12345678-1234-1234-1234-123456789abc"
    webterm._buffer_append(key, b"$ make test\r\n3 failed\r\n")
    assert _sweep(_FakeRegistry([_row(key, engine="shell")])) == ([key], 0)


def test_candidates_orders_never_reviewed_before_stalest(ai_prefs, fake_jsonl):
    a, b, c = (
        "claude:aaaaaaaa-1111-1111-1111-111111111111",
        "claude:bbbbbbbb-1111-1111-1111-111111111111",
        "claude:cccccccc-1111-1111-1111-111111111111",
    )
    metadata.patch(a, reviewed_at=500.0)
    metadata.patch(b, reviewed_at=100.0)
    # c: never reviewed
    order = [k for k, _ in ai_review_loop._candidates(_FakeRegistry([_row(a), _row(b), _row(c)]))]
    assert order == [c, b, a]


def test_first_submit_kicks_the_review_loop_once(monkeypatch):
    kicks = []
    monkeypatch.setattr(ai_review_loop, "request_review_soon", lambda: kicks.append(1))
    key = "claude:dddddddd-1111-1111-1111-111111111111"
    webterm.scrollback._SUBMITTED.discard(key)

    webterm.scrollback.note_user_submit(key)
    webterm.scrollback.note_user_submit(key)
    webterm.scrollback.note_user_submit(key)
    assert len(kicks) == 1  # edge-triggered: later submits ride the interval


def test_submit_detection_distinguishes_typing_from_sending(monkeypatch):
    seen = []
    monkeypatch.setattr(webterm.scrollback, "note_user_submit", lambda k: seen.append(k))
    key = "claude:eeeeeeee-1111-1111-1111-111111111111"

    webterm._note_submit(key, b"deploy the thing")  # typed, not sent
    assert seen == []
    webterm._note_submit(key, b"\r")  # Enter
    assert seen == [key]
    webterm._note_submit(key, b"more\n")  # LF also counts
    assert seen == [key, key]
    webterm._note_submit(None, b"\r")  # no session key
    webterm._note_submit(key, b"")  # nothing typed
    assert seen == [key, key]


def test_first_submit_kick_does_not_re_review_an_unchanged_fingerprint(
    ai_prefs, fake_jsonl, monkeypatch
):
    """Hermes: the extra wake must not double-review what the first-output kick already did.
    The sweep's fingerprint gate is what makes a redundant kick free."""
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _chat_transport(calls))
    webterm._buffer_append(SID, b"agent banner\r\n")

    reviewed, _ = _sweep(_FakeRegistry([_row(SID)]))
    assert reviewed == [SID]
    before = len(calls)

    # A submit kick with no new content: the sweep runs and skips without an endpoint call.
    webterm.scrollback._SUBMITTED.discard(SID)
    webterm.scrollback.note_user_submit(SID)
    reviewed2, _ = _sweep(_FakeRegistry([_row(SID)]))
    assert reviewed2 == []
    assert len(calls) == before


# ---- Hermes on PR #618: a FAILING session must not monopolise the cap either --------------


def _failing_transport(calls: list):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(500, json={"error": "endpoint down"})

    return httpx.MockTransport(handler)


def test_sweep_insufficient_reply_is_neither_a_review_nor_a_failure(
    ai_prefs, fake_jsonl, monkeypatch
):
    """`{"insufficient": true}` (prompts.INSUFFICIENT_CLAUSE): nothing is persisted, and the
    sweep does not count it as a failure — failures drive the loop's backoff, and the endpoint
    answered fine."""

    def handler(request: httpx.Request) -> httpx.Response:
        content = json.dumps({"insufficient": True})
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})

    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))
    assert _sweep(_FakeRegistry([_row(SID)])) == ([], 0)
    m = metadata.get(SID)
    assert m.reviewed_at is None and not m.ai_summary and not m.ai_recap


def test_insufficient_sessions_do_not_starve_a_reviewed_session_with_new_work(
    ai_prefs, fake_jsonl, monkeypatch
):
    """Hermes on #1131: `SWEEP_CAP` idle shells whose every review comes back
    `{"insufficient": true}` persist nothing, so they stay never-reviewed. With the attempt only a
    TIE-BREAK they sorted first on every sweep and took every attempt; a session reviewed earlier
    that then did new work was never reached. It must be reached within a bounded number."""
    ai_review_loop._LAST_ATTEMPT.clear()
    monkeypatch.setattr(ai_review_loop, "CALL_SPACING_S", 0)
    idle = [f"shell:{i}{i}{i}{i}{i}{i}{i}{i}-3333-3333-3333-333333333333" for i in range(1, 5)]
    assert len(idle) == ai_review_loop.SWEEP_CAP
    for key in idle:
        webterm._buffer_append(key, b"$ \r\n")
    busy = "shell:99999999-3333-3333-3333-333333333333"
    webterm._buffer_append(busy, b"$ make test\r\n3 failed\r\n")
    metadata.patch(busy, reviewed_at=1000.0, review_fingerprint="stale")

    attempted: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        user = json.loads(request.content)["messages"][1]["content"]
        if "3 failed" in user:
            attempted.append(busy)
            body = {"summary": "Tests failing", "title": "t", "intervention_required": False}
            if (
                "returning to a coding-agent session"
                in json.loads(request.content)["messages"][0]["content"]
            ):
                body = {"recap": "**Ran** `make test`."}
        else:
            body = {"insufficient": True}
        return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(body)}}]})

    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(handler))
    reg = _FakeRegistry([_row(k, engine="shell") for k in [*idle, busy]])
    for _ in range(2):
        _sweep(reg)
    assert busy in attempted, "a reviewed session with new work was starved by idle ones"
    assert metadata.get(busy).ai_summary == "Tests failing"


def test_failing_never_reviewed_sessions_do_not_starve_the_rest(ai_prefs, fake_jsonl, monkeypatch):
    """A failed review persists nothing (#356), so `reviewed_at` never advances and the same
    never-reviewed sessions sort first on every sweep. With SWEEP_CAP=4 and five failing
    candidates, session 5 would never be attempted. `_LAST_ATTEMPT` breaks the tie."""
    ai_review_loop._LAST_ATTEMPT.clear()
    calls = []
    monkeypatch.setattr(review, "_TRANSPORT", _failing_transport(calls))
    monkeypatch.setattr(ai_review_loop, "CALL_SPACING_S", 0)

    keys = [f"shell:{i}{i}{i}{i}{i}{i}{i}{i}-7777-7777-7777-777777777777" for i in range(1, 6)]
    for i, key in enumerate(keys):
        webterm._buffer_append(key, f"dirty output {i}\r\n".encode())
    assert len(keys) == ai_review_loop.SWEEP_CAP + 1
    reg = _FakeRegistry([_row(k) for k in keys])

    reviewed, failures = _sweep(reg)
    assert reviewed == [] and failures == ai_review_loop.SWEEP_CAP
    first_round = set(ai_review_loop._LAST_ATTEMPT)
    assert len(first_round) == ai_review_loop.SWEEP_CAP
    assert keys[4] not in first_round  # the fifth never got a turn in sweep 1

    # Second sweep: everyone still never-reviewed, but the four already-attempted yield.
    _sweep(reg)
    assert keys[4] in ai_review_loop._LAST_ATTEMPT, "the fifth session must be attempted eventually"


def test_last_attempt_is_pruned_for_sessions_that_leave_the_registry(ai_prefs, fake_jsonl):
    ai_review_loop._LAST_ATTEMPT.clear()
    ai_review_loop._LAST_ATTEMPT["claude:gone-forever"] = 1.0
    ai_review_loop._candidates(_FakeRegistry([_row(SID)]))
    assert "claude:gone-forever" not in ai_review_loop._LAST_ATTEMPT


# ---- #1802: a sweep never freezes the event loop -------------------------------------------


def test_a_sweep_reads_the_metadata_sidecar_once_not_per_session(ai_prefs, fake_jsonl, monkeypatch):
    """Two full index builds per session (``metadata.get(metadata.resolve_key(key))``) froze the
    live app for ~100 s a sweep: 62 ms each on a real sidecar, for every live session."""
    loads = []
    real = metadata.load
    monkeypatch.setattr(metadata, "load", lambda *a, **k: loads.append(1) or real(*a, **k))
    keys = [f"shell:{i}{i}{i}{i}{i}{i}{i}{i}-7777-7777-7777-777777777777" for i in range(1, 9)]
    ai_review_loop._candidates(_FakeRegistry([_row(k) for k in keys]))
    assert len(loads) == 1


def test_the_sweeps_ranking_runs_in_a_worker_thread(ai_prefs, fake_jsonl, monkeypatch):
    """The API-store scan and the sidecar read happen off the event loop."""
    import threading

    seen = []
    real = metadata.load

    def load(*a, **k):
        seen.append(("load", threading.current_thread() is threading.main_thread()))
        return real(*a, **k)

    def api_sessions():
        seen.append(("api", threading.current_thread() is threading.main_thread()))
        return []

    monkeypatch.setattr(metadata, "load", load)
    monkeypatch.setattr(ai_review_loop, "_api_sessions", api_sessions)
    _sweep(_FakeRegistry([]))  # nothing to review: every read is the ranking's
    assert ("api", False) in seen and ("load", False) in seen
    assert all(not on_loop for _, on_loop in seen), seen


def test_a_cold_sidecar_is_never_read_on_the_event_loop(ai_prefs, fake_jsonl, monkeypatch):
    """Hermes 7430: the alias read ran on the loop before the ranking went to a worker, so the
    first sweep after a start or a metadata write parsed the whole sidecar there."""
    import threading

    metadata.patch(SID, title="t")  # a sidecar on disk
    metadata.invalidate_raw_cache()  # cold: the next read opens and parses it
    on_loop = []
    real = metadata._load_raw

    def load_raw(*a, **k):
        on_loop.append(threading.current_thread() is threading.main_thread())
        return real(*a, **k)

    monkeypatch.setattr(metadata, "_load_raw", load_raw)
    monkeypatch.setattr(ai_review_loop, "_api_sessions", lambda: [])
    _sweep(_FakeRegistry([]))
    assert on_loop and not any(on_loop), on_loop
