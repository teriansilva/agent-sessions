# ruff: noqa: F811 — pytest fixtures imported from test_native_runtime / test_api_session_accounts
"""#2588: switch an API session's account and its model + reasoning effort.

The real worker and the scripted agents of `test_native_runtime` run every generation. A switch
is never made mid-turn: a live worker is asked to stop only if idle, the change is committed under
the session's lifecycle lock once that generation is proved gone, and the NEXT message relaunches
the session on the new account and model, resuming its history. The model and effort are checked
against the list of the account the session will run on. Which client offers which half is
`kinds.API_SWITCH_MODEL` / `kinds.ACCOUNT_SWITCH`, declared only where the real-CLI proof passed.
"""

from __future__ import annotations

import asyncio
import json
import time

import pytest

from agent_sessions import agent_account_store as store
from agent_sessions import agent_accounts, native_ipc, native_runtime, native_state
from agent_sessions import structured_runtime as runtime
from agent_sessions.plugins import kinds
from test_api_session_accounts import (  # noqa: F401 — fixtures
    _assignments,
    _break,
    _pick,
    _source,
    configs,
    fresh_models,
)
from test_native_runtime import ENGINES, frames, host, ident, project, settle  # noqa: F401

pytestmark = pytest.mark.real_accounts


@pytest.fixture
def anyio_backend():
    return "asyncio"


async def _session(source: str, project, **kw) -> tuple[str, str]:
    """An API session that ran one turn (so it has history to resume), and its native id."""
    key = (await runtime.create_session(ENGINES[source], str(project), operation_id=ident(), **kw))[
        "session_key"
    ]
    turn = ident()
    await runtime.submit_turn(key, operation_id=turn, text="one")
    snap, done = await settle(key, turn)
    assert done["reply"] == "echo:one"
    return key, snap["native"]["native_id"]


async def _next_turn(key: str, text: str = "two") -> dict:
    turn = ident()
    await runtime.submit_turn(key, operation_id=turn, text=text)
    snap, done = await settle(key, turn)
    assert done["reply"] == f"echo:{text}"
    return snap


def _add(source: str, label: str) -> str:
    return store.add(_source(source), label)["id"]


async def _switch(key: str, **change) -> dict:
    """A switch decided on the view as it is now, unless the caller names the revision."""
    if "expected_revision" not in change:
        change["expected_revision"] = (await runtime.switch_view(key))["revision"]
    return await runtime.switch(key, **change)


# --- the declarations ----------------------------------------------------------------------------


def test_every_api_kind_and_every_account_kind_declares_whether_it_switches():
    assert set(kinds.API_SWITCH_MODEL) == set(kinds.API_KINDS)
    assert set(kinds.ACCOUNT_SWITCH) == set(kinds.ACCOUNT_RECIPES)
    # A refusal names why, for exactly the kinds that refuse.
    assert {k for k, ok in kinds.API_SWITCH_MODEL.items() if not ok} == set(
        kinds.API_SWITCH_MODEL_REFUSAL
    )
    assert {k for k, ok in kinds.ACCOUNT_SWITCH.items() if not ok} == set(
        kinds.ACCOUNT_SWITCH_REFUSAL
    )
    # Only the proved: Claude's config dir moved across logins on the real CLI (#2588 Phase 1).
    assert [k for k, ok in kinds.ACCOUNT_SWITCH.items() if ok] == ["claude-config-dir"]
    assert kinds.API_SWITCH_MODEL["copilot-acp"] is False


# --- the store: one write, every key -------------------------------------------------------------


def test_the_assignment_is_rewritten_under_every_key_of_the_session(host, configs):
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    prov = _source("claude")
    keys = ["claude-api:one", "claude:native-one"]
    store.for_launch(prov, keys[:1], new=True, base_env={})  # created on A, logical key only
    assert store.switch_session(prov, keys, b, expect=a, base_env={}) == {"id": b, "label": "B"}
    rows = _assignments()
    assert set(rows) == set(keys)
    assert {r["account"] for r in rows.values()} == {b}
    assert {r["from"] for r in rows.values()} == {a}
    # Every later launch, under either key, resolves the new account.
    for key in keys:
        assert store.for_launch(prov, [key], new=False, base_env={}).account_id == b


def test_a_switch_whose_session_moved_meanwhile_writes_nothing(host, configs):
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    c = _add("claude", "C")
    prov = _source("claude")
    store.for_launch(prov, ["k"], new=True, base_env={})
    store.switch_session(prov, ["k"], b, expect=a, base_env={})
    before = _assignments()
    with pytest.raises(store.StoreError, match="changed meanwhile"):
        store.switch_session(prov, ["k"], c, expect=a, base_env={})  # checked against A
    assert _assignments() == before


@pytest.mark.parametrize("how", ["removed", "broken", "default", "foreign"])
def test_a_target_that_cannot_be_used_is_refused_and_nothing_written(host, configs, how):
    _a, _home = _pick("claude", "A")
    prov = _source("claude")
    store.for_launch(prov, ["k"], new=True, base_env={})
    before = _assignments()
    target = {"default": store.DEFAULT, "foreign": "a-00000000"}.get(how) or _add("claude", "B")
    if how == "removed":
        store.remove(prov, target)
    elif how == "broken":
        _break(agent_accounts.home(prov.engine_id, target))
    with pytest.raises(store.StoreError) as refused:
        store.switch_session(prov, ["k"], target, base_env={})
    assert "/" not in str(refused.value)  # a label, never a path
    assert _assignments() == before


def test_an_agent_without_a_proved_kind_never_switches(host, configs):
    _pick("codex", "A")
    b = _add("codex", "B")
    prov = _source("codex")
    store.for_launch(prov, ["k"], new=True, base_env={})
    before = _assignments()
    assert store.switchable(prov)[0] is False
    with pytest.raises(store.StoreError, match="not proved"):
        store.switch_session(prov, ["k"], b, base_env={})
    assert _assignments() == before


# --- the session: next generation on the new account and model, with its history ---------------


@pytest.mark.anyio
async def test_an_idle_session_moves_to_another_account_and_resumes_its_history(
    host, project, configs, fresh_models
):
    a, home_a = _pick("claude", "A")
    b = _add("claude", "B")
    home_b = agent_accounts.home("claude", b)
    key, native = await _session("claude", project)
    assert {f["account_home"] for f in frames(project)} == {str(home_a)}
    launched = len(host.launches)
    view = await _switch(
        key, operation_id=ident(), user="marcus", account=b, model=None, effort=None
    )
    assert view["account"]["current"]["id"] == b
    assert len(host.launches) == launched  # nothing launched: the next message does
    assert (await runtime.snapshot(key))["native"]["worker"] is None
    row = _assignments()[key]
    assert row["account"] == b and row["from"] == a
    snap = await _next_turn(key)
    assert snap["native"]["native_id"] == native  # the same history…
    assert configs[-1]["mode"] == "resume"
    assert f"--resume={native}" in frames(project)[-1]["argv"]
    assert frames(project)[-1]["account_home"] == str(home_b)  # …on the new login
    assert configs[-1]["account"]["home"] == str(home_b)


@pytest.mark.anyio
@pytest.mark.parametrize("source", ["claude", "codex"])
async def test_the_model_and_effort_switch_reaches_the_next_generation(
    host, project, configs, fresh_models, source
):
    _pick(source, "A")
    key, native = await _session(source, project)
    model, effort = {"claude": ("fake-opus", "max"), "codex": ("fake-large", "high")}[source]
    view = await _switch(key, operation_id=ident(), user="marcus", model=model, effort=effort)
    assert view["model"]["current"] == {"model": model, "effort": effort}
    snap = await runtime.snapshot(key)
    assert (snap["model_requested"], snap["effort_requested"]) == (model, effort)
    snap = await _next_turn(key)
    assert snap["native"]["native_id"] == native
    assert (configs[-1]["model"], configs[-1]["effort"]) == (model, effort)
    assert configs[-1]["mode"] == "resume"
    # The Create's own request is never rewritten: ownership and replay bind it.
    record = native_state.read_session(key.split(":", 1)[1])
    assert record["request"]["model"] is None and record["selection"]["model"] == model


@pytest.mark.anyio
async def test_a_replayed_switch_changes_nothing_twice(host, project, configs, fresh_models):
    _pick("claude", "A")
    key, _native = await _session("claude", project)
    op = ident()
    await _switch(key, operation_id=op, user="marcus", model="fake-opus", effort="max")
    first = native_state.read_session(key.split(":", 1)[1])["selection"]
    await _switch(key, operation_id=op, user="marcus", model="fake-opus", effort="max")
    assert native_state.read_session(key.split(":", 1)[1])["selection"] == first


@pytest.mark.anyio
async def test_an_old_switch_replayed_after_a_newer_one_never_reverts_it(
    host, project, configs, fresh_models
):
    """Hermes on #2588: a lost response retried after the operator switched again. The same id
    is a replay; the same id for another change refuses."""
    _pick("claude", "A")
    key, _native = await _session("claude", project)
    old = ident()
    first = {"model": "fake-opus", "effort": "max", "expected_revision": 0}
    await _switch(key, operation_id=old, user="marcus", **first)
    await _switch(key, operation_id=ident(), user="marcus", model="fake-opus", effort="low")
    view = await _switch(key, operation_id=old, user="marcus", **first)
    assert view["revision"] == 2
    assert view["model"]["current"] == {"model": "fake-opus", "effort": "low"}
    with pytest.raises(runtime.StructuredError) as reused:
        await _switch(key, operation_id=old, user="marcus", model=None, effort=None)
    assert reused.value.status == 409 and str(reused.value) == native_runtime.SWITCH_REUSED
    await _next_turn(key)
    assert (configs[-1]["model"], configs[-1]["effort"]) == ("fake-opus", "low")


@pytest.mark.anyio
async def test_a_retry_whose_id_was_forgotten_refuses_on_its_stale_revision(
    host, project, configs, fresh_models
):
    """Hermes on #2588: past the remembered ids, the original request is not recognised as a
    replay; it was decided on revision 0 and refuses rather than overwriting the latest choice."""
    _pick("claude", "A")
    key, _native = await _session("claude", project)
    old = ident()
    first = {"model": "fake-opus", "effort": "max", "expected_revision": 0}
    await _switch(key, operation_id=old, user="marcus", **first)
    for i in range(native_runtime.SWITCH_LOG):
        level = ("low", "max")[i % 2 == 1]
        await _switch(key, operation_id=ident(), user="marcus", model="fake-opus", effort=level)
    record = native_state.read_session(key.split(":", 1)[1])
    assert old not in {e["operation_id"] for e in record["switches"]}  # forgotten
    latest = record["selection"]
    with pytest.raises(runtime.StructuredError) as stale:
        await _switch(key, operation_id=old, user="marcus", **first)
    assert stale.value.status == 409 and str(stale.value) == native_runtime.SWITCH_STALE
    assert native_state.read_session(key.split(":", 1)[1])["selection"] == latest


@pytest.mark.anyio
async def test_a_switch_decided_on_a_session_switched_meanwhile_is_refused(
    host, project, configs, fresh_models
):
    """Two switches checked against the same state: the first commits, the second refuses
    rather than silently replacing a choice it never saw."""
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    c = _add("claude", "C")
    key, _native = await _session("claude", project)
    await runtime.stop(key)
    engine, sid = key.split(":", 1)
    keep = native_runtime._KEEP
    one = native_runtime._switch_prepare(engine, sid, keep, "fake-opus", "max")
    two = native_runtime._switch_prepare(engine, sid, keep, "fake-opus", "low")
    native_runtime._switch_locked(engine, sid, one, ident(), "d1", "marcus", 0)
    with pytest.raises(native_runtime.NativeError) as refused:
        native_runtime._switch_locked(engine, sid, two, ident(), "d2", "marcus", 0)
    assert refused.value.status == 409
    to_b = native_runtime._switch_prepare(engine, sid, b, "fake-opus", "max")
    to_c = native_runtime._switch_prepare(engine, sid, c, "fake-opus", "max")
    native_runtime._switch_locked(engine, sid, to_b, ident(), "d3", "marcus", 1)
    with pytest.raises(native_runtime.NativeError) as refused:
        native_runtime._switch_locked(engine, sid, to_c, ident(), "d4", "marcus", 1)
    assert refused.value.status == 409 and "meanwhile" in str(refused.value)
    assert _assignments()[key] == {**_assignments()[key], "account": b, "from": a}
    record = native_state.read_session(sid)
    assert [e["pending"] for e in record["switches"]] == [False, False]


@pytest.mark.anyio
async def test_a_switch_interrupted_between_its_writes_is_finished_by_the_next_launch(
    host, project, configs, fresh_models, monkeypatch
):
    """The session record took the switch (model and a pending move); the process died before
    the account store did. The next generation applies the move first: never the new model on
    the old account."""
    _a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    key, native = await _session("claude", project)
    real = store.switch_session

    def die(*_a, **_k):
        raise KeyboardInterrupt  # the process ends here: nothing catches it

    monkeypatch.setattr(store, "switch_session", die)
    with pytest.raises(KeyboardInterrupt):
        await _switch(
            key, operation_id=ident(), user="marcus", account=b, model="fake-opus", effort="max"
        )
    monkeypatch.setattr(store, "switch_session", real)
    (entry,) = native_state.read_session(key.split(":", 1)[1])["switches"]
    assert entry["pending"] is True and entry["account"] == b
    assert _assignments()[key]["account"] != b
    snap = await _next_turn(key)
    assert snap["native"]["native_id"] == native
    assert frames(project)[-1]["account_home"] == str(agent_accounts.home("claude", b))
    assert (configs[-1]["model"], configs[-1]["effort"]) == ("fake-opus", "max")
    assert _assignments()[key]["account"] == b
    (entry,) = native_state.read_session(key.split(":", 1)[1])["switches"]
    assert entry["pending"] is False


async def _interrupted_move(key: str, target: str, monkeypatch) -> None:
    """A switch to ``target`` whose process died between its record write and its store write."""
    real = store.switch_session

    def die(*_a, **_k):
        raise KeyboardInterrupt

    monkeypatch.setattr(store, "switch_session", die)
    with pytest.raises(KeyboardInterrupt):
        await _switch(
            key, operation_id=ident(), user="marcus", account=target, model=None, effort=None
        )
    monkeypatch.setattr(store, "switch_session", real)


@pytest.mark.anyio
async def test_a_model_switch_after_an_interrupted_move_is_checked_on_the_moved_to_account(
    host, project, configs, fresh_models, monkeypatch
):
    """Hermes on #2589: A → B interrupted, then a model-only switch. The move is finished first,
    so the model is checked against B's list (A's own model refused) and runs on B."""
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    key, native = await _session("claude", project)
    await _interrupted_move(key, b, monkeypatch)
    assert _assignments()[key]["account"] == a  # the store never took it
    view = await runtime.switch_view(key)
    assert view["account"]["current"]["id"] == b  # shown as what the next launch runs on
    assert view["model"]["for_account"] == b
    with pytest.raises(runtime.StructuredError) as refused:
        await _switch(key, operation_id=ident(), user="marcus", model=f"fake-on-{a}", effort="high")
    assert refused.value.status == 422
    await _switch(key, operation_id=ident(), user="marcus", model=f"fake-on-{b}", effort="high")
    snap = await _next_turn(key)
    assert snap["native"]["native_id"] == native
    assert frames(project)[-1]["account_home"] == str(agent_accounts.home("claude", b))
    assert (configs[-1]["model"], configs[-1]["effort"]) == (f"fake-on-{b}", "high")
    assert [e["pending"] for e in native_state.read_session(key.split(":", 1)[1])["switches"]] == [
        False,
        False,
    ]


@pytest.mark.anyio
async def test_an_interrupted_move_to_an_account_removed_since_can_only_be_moved_again(
    host, project, configs, fresh_models, monkeypatch
):
    _a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    c = _add("claude", "C")
    key, native = await _session("claude", project)
    await _interrupted_move(key, b, monkeypatch)
    store.remove(_source("claude"), b)
    view = await runtime.switch_view(key)
    assert view["account"]["current"] is None and view["model"]["list"]["status"] == "unavailable"
    with pytest.raises(runtime.StructuredError) as refused:
        await _switch(key, operation_id=ident(), user="marcus", model="fake-opus", effort="max")
    assert refused.value.status == 409 and "another account" in str(refused.value)
    with pytest.raises(runtime.StructuredError):
        await runtime.submit_turn(key, operation_id=ident(), text="two")  # never on A instead
    await _switch(key, operation_id=ident(), user="marcus", account=c, model=None, effort=None)
    snap = await _next_turn(key)
    assert snap["native"]["native_id"] == native
    assert frames(project)[-1]["account_home"] == str(agent_accounts.home("claude", c))


@pytest.mark.anyio
async def test_a_refused_account_write_leaves_no_half_switch(
    host, project, configs, fresh_models, monkeypatch
):
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    key, _native = await _session("claude", project)

    def refuse(*_a, **_k):
        raise store.StoreError("this session's account changed meanwhile; look again")

    monkeypatch.setattr(store, "switch_session", refuse)
    with pytest.raises(runtime.StructuredError) as refused:
        await _switch(
            key, operation_id=ident(), user="marcus", account=b, model="fake-opus", effort="max"
        )
    assert refused.value.status == 409
    record = native_state.read_session(key.split(":", 1)[1])
    assert "selection" not in record and "switches" not in record
    assert _assignments()[key]["account"] == a


@pytest.mark.anyio
async def test_the_model_is_checked_against_the_target_accounts_list(
    host, project, configs, fresh_models
):
    """Account A lists `fake-on-A`, B lists `fake-on-B`. Moving to B with A's model is refused
    before anything stops; with B's own, the session runs it on B."""
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    key, _native = await _session("claude", project, model=f"fake-on-{a}", effort="high")
    worker = (await runtime.snapshot(key))["native"]["worker"]
    with pytest.raises(runtime.StructuredError) as refused:
        await _switch(
            key, operation_id=ident(), user="marcus", account=b, model=f"fake-on-{a}", effort="high"
        )
    assert refused.value.status == 422
    assert (await runtime.snapshot(key))["native"]["worker"] == worker  # nothing was stopped
    assert _assignments()[key]["account"] == a
    view = await runtime.switch_view(key, account=b)
    assert f"fake-on-{b}" in {m["id"] for m in view["model"]["list"]["models"]}
    assert view["model"]["for_account"] == b
    await _switch(
        key, operation_id=ident(), user="marcus", account=b, model=f"fake-on-{b}", effort="high"
    )
    await _next_turn(key)
    assert configs[-1]["model"] == f"fake-on-{b}"
    assert frames(project)[-1]["account_home"] == str(agent_accounts.home("claude", b))


@pytest.mark.anyio
async def test_an_unknown_model_or_level_is_refused(host, project, configs, fresh_models):
    _pick("claude", "A")
    key, _native = await _session("claude", project)
    for model, effort in (("no-such-model", None), ("fake-opus", "turbo")):
        with pytest.raises(runtime.StructuredError) as refused:
            await _switch(key, operation_id=ident(), user="marcus", model=model, effort=effort)
        assert refused.value.status == 422
    assert "selection" not in native_state.read_session(key.split(":", 1)[1])


# --- never mid-turn ------------------------------------------------------------------------------


@pytest.mark.anyio
async def test_a_switch_mid_turn_is_refused_and_stops_nothing(host, project, configs, fresh_models):
    _a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    key, _native = await _session("claude", project)
    hang = ident()
    await runtime.submit_turn(key, operation_id=hang, text="HANG")
    await asyncio.sleep(0.3)
    before = _assignments()
    worker = (await runtime.snapshot(key))["native"]["worker"]
    for change in (
        {"account": b, "model": None, "effort": None},
        {"model": "fake-opus", "effort": "max"},
    ):
        with pytest.raises(runtime.StructuredError) as refused:
            await _switch(key, operation_id=ident(), user="marcus", **change)
        assert refused.value.status == 409
        assert str(refused.value) == native_runtime.SWITCH_BUSY
    snap = await runtime.snapshot(key)
    assert snap["native"]["worker"] == worker
    assert next(t for t in snap["turns"] if t["turn_id"] == hang)["state"] not in (
        "completed",
        "failed",
        "interrupted",
    )
    assert _assignments() == before
    assert "selection" not in native_state.read_session(key.split(":", 1)[1])
    await runtime.interrupt(key, operation_id=ident(), turn_id=hang)


# --- what a client does not offer ----------------------------------------------------------------


@pytest.mark.anyio
async def test_a_client_without_a_proved_account_switch_refuses_and_says_why(
    host, project, configs, fresh_models
):
    _pick("codex", "A")
    b = _add("codex", "B")
    key, _native = await _session("codex", project)
    view = await runtime.switch_view(key)
    assert view["account"]["supported"] is False
    assert view["account"]["reason"] == kinds.ACCOUNT_SWITCH_REFUSAL["codex-home"]
    assert view["account"]["options"] == []
    assert view["model"]["supported"] is True
    with pytest.raises(runtime.StructuredError) as refused:
        await _switch(key, operation_id=ident(), user="marcus", account=b, model=None, effort=None)
    assert refused.value.status == 422
    assert _assignments()[key]["account"] != b


@pytest.mark.anyio
async def test_copilot_switches_no_model_and_opencode_no_account(host, project, configs):
    key, _native = await _session("copilot", project)
    view = await runtime.switch_view(key)
    assert view["model"]["supported"] is False
    assert view["model"]["reason"] == kinds.API_SWITCH_MODEL_REFUSAL["copilot-acp"]
    with pytest.raises(runtime.StructuredError) as refused:
        await _switch(key, operation_id=ident(), user="marcus", model="gpt-x", effort=None)
    assert refused.value.status == 422
    key, _native = await _session("opencode", project)
    view = await runtime.switch_view(key)
    assert view["account"]["supported"] is False and view["model"]["supported"] is True
    with pytest.raises(runtime.StructuredError) as refused:
        await _switch(
            key, operation_id=ident(), user="marcus", account="a-00000000", model=None, effort=None
        )
    assert refused.value.status == 422


@pytest.mark.anyio
async def test_a_removed_target_account_is_refused_and_nothing_stops(
    host, project, configs, fresh_models
):
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    key, _native = await _session("claude", project)
    store.remove(_source("claude"), b)
    worker = (await runtime.snapshot(key))["native"]["worker"]
    with pytest.raises(runtime.StructuredError) as refused:
        await _switch(key, operation_id=ident(), user="marcus", account=b, model=None, effort=None)
    assert refused.value.status == 409 and "removed" in str(refused.value)
    assert (await runtime.snapshot(key))["native"]["worker"] == worker
    assert _assignments()[key]["account"] == a


@pytest.mark.anyio
async def test_a_session_whose_account_was_removed_can_be_moved_to_a_sound_one(
    host, project, configs, fresh_models, monkeypatch
):
    """Its own account gone, the session refuses to launch; moving it is how it runs again."""
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    key, native = await _session("claude", project)
    await runtime.stop(key)
    store.remove(_source("claude"), a)
    with pytest.raises(runtime.StructuredError):
        await runtime.submit_turn(key, operation_id=ident(), text="two")
    await _switch(key, operation_id=ident(), user="marcus", account=b, model=None, effort=None)
    snap = await _next_turn(key)
    assert snap["native"]["native_id"] == native
    assert frames(project)[-1]["account_home"] == str(agent_accounts.home("claude", b))


# --- the routes and the wire ---------------------------------------------------------------------


def test_the_switch_route_needs_login_and_csrf_and_drives_a_switch(
    host, project, configs, fresh_models, auth_cfg
):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    _pick("claude", "A")
    with TestClient(create_app(auth_cfg), base_url="https://testserver") as c:
        key = f"{ENGINES['claude']}:{ident()}"
        body = {"operation_id": ident(), "expected_revision": 0, "model": None, "effort": None}
        assert c.get(f"/api/structured/sessions/{key}/switch").status_code == 401
        assert c.post(f"/api/structured/sessions/{key}/switch", json=body).status_code in (
            401,
            403,
        )
        r = c.post(
            "/login",
            data={"username": "marcus", "password": "hunter2"},
            follow_redirects=False,
            headers={"Origin": auth_cfg.origin},
        )
        assert r.status_code in (302, 303)
        assert c.post(f"/api/structured/sessions/{key}/switch", json=body).status_code == 403
        csrf = c.get("/api/config").json()["csrf"]
        c.headers.update({"X-CSRF-Token": csrf, "Origin": auth_cfg.origin})
        for bad in (
            {**body, "extra": 1},
            {"operation_id": ident(), "model": None, "effort": None},
            {**body, "expected_revision": True},
            {**body, "expected_revision": -1},
            {**body, "expected_revision": "0"},
            {**body, "model": 7},
            {**body, "account": 7},
        ):
            assert c.post(f"/api/structured/sessions/{key}/switch", json=bad).status_code == 422
        assert c.get(f"/api/structured/sessions/{key}/switch?account={'x' * 65}").status_code == 422
        created = c.post(
            "/api/structured/sessions",
            json={"engine": ENGINES["claude"], "cwd": str(project), "operation_id": ident()},
        )
        assert created.status_code == 201, created.text
        key = created.json()["session_key"]
        view = c.get(f"/api/structured/sessions/{key}/switch").json()
        assert view["revision"] == 0 and view["account"]["supported"] is True
        change = {"operation_id": ident(), "model": "fake-opus", "effort": "max"}
        for _ in range(100):  # a worker still starting is busy: the same switch, again
            sent = c.post(
                f"/api/structured/sessions/{key}/switch", json={**change, "expected_revision": 0}
            )
            if sent.status_code != 409:
                break
            assert sent.json()["detail"] == native_runtime.SWITCH_BUSY
            time.sleep(0.1)
        assert sent.status_code == 200, sent.text
        assert sent.json()["revision"] == 1
        assert sent.json()["model"]["current"] == {"model": "fake-opus", "effort": "max"}
        stale = c.post(
            f"/api/structured/sessions/{key}/switch",
            json={**change, "operation_id": ident(), "effort": "low", "expected_revision": 0},
        )
        assert stale.status_code == 409 and stale.json()["detail"] == native_runtime.SWITCH_STALE


@pytest.mark.parametrize(
    "params",
    [
        {"only_idle": True},  # an idle stop is a conditional stop
        {"only_finished": True, "only_idle": False},
        {"only_finished": True, "only_idle": "yes"},
    ],
)
def test_the_idle_stop_is_only_ever_a_confirmed_conditional_stop(params):
    value = {"operation_id": ident(), "expected_revision": 3, "target_worker_id": ident(), **params}
    with pytest.raises(native_ipc.IPCError):
        native_ipc._params("stop", value)


def test_the_idle_stop_is_not_part_of_a_stops_identity():
    value = {
        "operation_id": ident(),
        "expected_revision": 3,
        "target_worker_id": ident(),
        "only_finished": True,
        "only_idle": True,
    }
    assert native_ipc._params("stop", dict(value))["only_idle"] is True
    with pytest.raises(native_ipc.IPCError):
        native_ipc._params("stop", dict(value), immutable=True)


def test_the_assignment_rows_carry_ids_and_labels_only(host, configs):
    a, _home = _pick("claude", "A")
    b = _add("claude", "B")
    prov = _source("claude")
    store.for_launch(prov, ["k"], new=True, base_env={})
    store.switch_session(prov, ["k"], b, base_env={})
    text = json.dumps(_assignments())
    assert str(agent_accounts.root()) not in text and a in text
