"""Console mode: HQ does everything directly, like a console agent (#2494 N1–N7, #2768 slice 2).

Pinned here:
- the mode is part of the Authority block: absent reads the default (``advanced`` until the
  Commander's approval of N7), a stored ``console`` reads console, anything else reads advanced;
  it is written by the Commander's own compare-and-set write only, and a preset or a class write
  keeps it;
- the one hard limit: HQ can never write it (the route refuses every in-process request);
- in console mode every class acts (external and widens included), the D4 card rule and the
  per-turn caps do not apply, and the always-a-card entries act: an operation's own card-only
  reason, a terminal start, runner-backed and follow-up entries; an input is picked by the server
  from the card's own choices, and a secret's value or file, or a folder with no single fit, is
  asked for in words;
- Stop, a changed revision and a logout still refuse; every act is in the acts log;
- a runner's grant withdrawn mid-run refuses its next effect, the secret move's release of the
  chat copy included (no in-process request, so it asks the grant itself under the fences);
- advanced mode is exactly as before.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio

import pytest

from agent_sessions import (
    asgi_call,
    ask_operations,
    ask_orchestrator,
    ask_proposals,
    ask_steps,
    hq_acts,
    hq_authority,
    projects,
)
from test_ask_operations import (  # noqa: F401 — fixtures are used by name
    _card,
    _confirm,
    _project,
    _propose_project,
    _result,
    _settled,
    live,
)
from test_ask_orchestrator import (  # noqa: F401 — fixtures are used by name
    _login,
    ai,
    answer,
    app,
    call,
    calls,
)
from test_ask_sessions import world  # noqa: F401
from test_hq_authority import _operator
from test_hq_authority_starts import _cards, _session_result, _start_turn

CID = "ask_" + "1" * 32


def _write(**body) -> dict:
    return hq_authority.update({"revision": hq_authority.view()["revision"], **body})


def _console() -> dict:
    return _write(mode="console")


# ---- the setting --------------------------------------------------------------------------------


def test_a_release_that_turns_console_off_makes_it_unavailable(monkeypatch, live):
    monkeypatch.setattr(hq_authority, "CONSOLE_APPROVED", False)
    v = hq_authority.view()
    assert v["console_available"] is False and v["mode"] == "advanced"
    with pytest.raises(hq_authority.AuthorityError) as e:
        _console()
    assert e.value.status == 422 and hq_authority.view()["revision"] == 0
    r = live.c.put("/api/hq/authority", json={"revision": 0, "mode": "console"}, headers=live.hdr)
    assert r.status_code == 422
    # A block someone stored as console reads advanced: nothing widens.
    monkeypatch.setattr(hq_authority, "CONSOLE_APPROVED", True)
    _console()
    monkeypatch.setattr(hq_authority, "CONSOLE_APPROVED", False)
    snap = hq_authority.snapshot()
    assert not snap.console and snap.preset == "ask_first"
    assert not hq_authority.acts(snap, "external") and hq_authority.view()["mode"] == "advanced"


@pytest.mark.shipped_authority
def test_console_mode_is_approved_and_the_default():
    """N7 (#2494, the Commander's own approval in 164571): console is available and an install
    with no Authority block reads it. Stored values and junk still read as before."""
    assert hq_authority.CONSOLE_APPROVED is True
    assert hq_authority.DEFAULT_MODE == "console"
    v = hq_authority.view()
    assert v["mode"] == "console" and v["default_mode"] == "console"
    assert v["console_available"] is True
    assert hq_authority.snapshot().console
    assert hq_authority._coerce_mode({}) == "console"
    assert hq_authority._coerce_mode({"mode": "advanced"}) == "advanced"
    for junk in ("Console", 1, True, [], {"a": 1}, "full"):
        assert hq_authority._coerce_mode({"mode": junk}) == "advanced", junk
    # An unreadable block is never console: nothing acts.
    assert not hq_authority.Snapshot(-1, (), (), "console").console


@pytest.mark.shipped_authority
def test_with_the_shipped_default_a_rename_acts_and_advanced_still_waits(live, ai):
    """A fresh install: HQ's staged rename runs at once with no write of the mode; choosing
    Advanced (its stored Ask first) brings the card back."""
    pid = _project(live, "scratch")
    cid, got = _propose_project(live, ai, "rename", name="tidy")
    assert _result(got["script"])["ran"] == "done"
    assert projects.load()[pid].name == "tidy" and _card(live, cid)["decided_by"] == "hq"
    _write(mode="advanced")
    cid, got = _propose_project(live, ai, "rename", name="again")
    assert "ran" not in _result(got["script"])
    assert projects.load()[pid].name == "tidy" and _card(live, cid)["state"] == "pending"


def test_the_mode_is_a_compare_and_set_write_of_its_own():
    v = _console()
    assert v["mode"] == "console" and v["preset"] == "ask_first" and v["revision"] == 1
    assert hq_authority.snapshot().preset == "console"
    # A preset or a class write keeps the mode; a mode write keeps the classes.
    v = _write(preset="standard")
    assert v["mode"] == "console" and v["classes"]["reversible"] == "act"
    v = _write(mode="advanced")
    assert v["mode"] == "advanced" and v["classes"]["reversible"] == "act"
    with pytest.raises(hq_authority.AuthorityError) as e:
        hq_authority.update({"revision": 0, "mode": "console"})
    assert e.value.status == 409
    for body in (
        {"revision": v["revision"], "mode": "free"},
        {"revision": v["revision"], "mode": "console", "preset": "full"},
    ):
        with pytest.raises(hq_authority.AuthorityError) as e:
            hq_authority.update(body)
        assert e.value.status == 422, body
    assert hq_authority.view()["mode"] == "advanced"


def test_hq_can_never_switch_itself_to_console(live):
    r = asyncio.run(
        asgi_call.call(
            live.app, _operator(live), "PUT", "/api/hq/authority",
            {"revision": 0, "mode": "console"},
        )
    )  # fmt: skip
    assert r.status == 403 and hq_authority.view()["mode"] == "advanced"
    # The Commander's own request through the route does.
    r = live.c.put("/api/hq/authority", json={"revision": 0, "mode": "console"}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["mode"] == "console"


def test_in_console_mode_every_class_acts_and_d4_keeps_nothing():
    _console()
    snap = hq_authority.snapshot()
    for c in hq_authority.CLASSES:
        assert hq_authority.acts(snap, c), c
        assert not hq_authority.taint_blocks(snap, c, True), c
    assert not hq_authority.acts(snap, "screen") and not hq_authority.acts(snap, "nonsense")
    grant = hq_authority.ActGrant.now(cid=CID)
    assert grant.admits("external", tainted=True) == "" and grant.admits("widens") == ""


@pytest.mark.parametrize("change", ["stop", "revision", "logout"])
def test_stop_a_changed_setting_and_a_logout_still_refuse(change):
    _console()
    stopped = [False]
    grant = hq_authority.ActGrant.now(cid=CID, stopped=lambda: stopped[0])
    if change == "stop":
        stopped[0] = True
        assert grant.admits("reversible") == hq_authority.STOPPED_REASON
    elif change == "revision":
        _write(mode="advanced")
        assert grant.admits("reversible")
    else:
        asyncio.run(hq_authority.logged_out())
        assert "signed out" in grant.admits("reversible")


# ---- which cards act ----------------------------------------------------------------------------


def _turn(**over) -> ask_orchestrator._Turn:
    turn = ask_orchestrator._Turn(
        cid=CID, turn_id="t", question="q", working_keys=set(), progress=lambda e: None
    )
    turn.grant = hq_authority.ActGrant.now(cid=CID)
    for k, v in over.items():
        setattr(turn, k, v)
    return turn


def _refusal(turn, row) -> str:
    return asyncio.run(ask_orchestrator._act_refusal(turn, row))


def test_in_console_mode_the_always_a_card_entries_act(monkeypatch):
    monkeypatch.setattr(ask_steps, "open_view", lambda cid: None)
    _console()
    t = _turn()
    for row in (
        {"kind": "operation", "op": "mcp.check"},  # external, a continuation would follow
        {"kind": "operation", "op": "secret.bind"},  # widens
        {"kind": "operation", "op": "mission.create"},  # runner-backed, a continuation follows
        {"kind": "operation", "op": "secret.store_attachment"},  # runner-backed, destructive
        {"kind": "operation", "op": "workflow.install"},  # its own card-only reason
        {"kind": "operation", "op": "mission.relay", "facts": {"api": False}},  # into a terminal
        {"kind": "session", "runtime": "terminal", "bypass_default": False},
        {"kind": "session", "runtime": "terminal"},  # with bypass: widens
    ):
        assert row.get("op") is None or row["op"] in ask_operations.CATALOG, row
        assert _refusal(t, row) == "", row
    # No per-turn caps, and no D4 card.
    rename = {"kind": "operation", "op": "project.rename"}
    assert _refusal(_turn(acts=ask_orchestrator.MAX_ACTS_PER_TURN), rename) == ""
    assert _refusal(_turn(tainted=True), {"kind": "session", "runtime": "api"}) == ""


def test_in_console_mode_a_secret_value_and_an_unclear_folder_are_asked_for(monkeypatch):
    monkeypatch.setattr(ask_steps, "open_view", lambda cid: None)
    _console()
    t = _turn()
    for op in ("secret.create", "secret.create_project", "secret.create_file"):
        assert _refusal(t, {"kind": "operation", "op": op}) == "console_input", op
    said = ask_orchestrator._act_wait_reason("console_input", {})
    assert "asks you in words" in said
    # A pick-from-project card: its one folder; with two it asks.
    monkeypatch.setattr(ask_operations, "_folder_choices", lambda row: ["/home/operator/a"])
    row = {"kind": "operation", "op": "project.default_folder", "target": "p"}
    assert ask_operations.console_inputs(row) == {"folder": "/home/operator/a"}
    assert _refusal(t, row) == ""
    monkeypatch.setattr(
        ask_operations, "_folder_choices", lambda row: ["/home/operator/a", "/home/operator/b"]
    )
    assert ask_operations.console_inputs(row) is None and _refusal(t, row) == "console_input"
    # A create or add-folder card: the existing folder a call would suggest, or it asks.
    add = {"kind": "operation", "op": "project.add_folder", "id": "x", "target": "p"}
    monkeypatch.setattr(ask_operations, "suggested_folder", lambda pid: None)
    assert ask_operations.console_inputs(add) is None
    monkeypatch.setattr(
        ask_operations, "suggested_folder", lambda pid: {"folder": "/home/operator/web"}
    )
    assert ask_operations.console_inputs(add) == {"folder": "/home/operator/web", "existing": True}
    assert ask_operations.console_inputs({"op": "project.rename"}) == {}


def test_advanced_mode_is_exactly_as_before(monkeypatch):
    monkeypatch.setattr(ask_steps, "open_view", lambda cid: None)
    _write(preset="full")
    t = _turn()
    assert _refusal(t, {"kind": "operation", "op": "mcp.check"}) == "asks"
    assert _refusal(t, {"kind": "operation", "op": "mission.create"}) == "card_only"
    assert _refusal(t, {"kind": "operation", "op": "project.add_folder"}) == "card_input"
    terminal = {"kind": "session", "runtime": "terminal", "bypass_default": False}
    assert _refusal(t, terminal) == "terminal"
    assert _refusal(_turn(tainted=True), {"kind": "session", "runtime": "api"}) == "taint"
    rename = {"kind": "operation", "op": "project.rename"}
    assert _refusal(_turn(acts=ask_orchestrator.MAX_ACTS_PER_TURN), rename) == "cap"


def test_a_terminal_start_acts_only_in_console_mode_with_the_cards_own_setting(monkeypatch):
    seen: list = []

    async def started(cid, row, fd, registry, bypass, act=None):
        seen.append((registry, bypass))
        return 202, {}, "task"

    monkeypatch.setattr(ask_proposals, "_start_locked", started)
    row = {"id": "p", "runtime": "terminal", "bypass_default": True}
    _write(preset="full")
    act = hq_acts.Act(hq_authority.ActGrant.now(cid=CID), {})
    with pytest.raises(hq_acts.Waits):
        asyncio.run(ask_proposals.act_start(CID, row, 3, act, registry=object()))
    _console()
    act = hq_acts.Act(hq_authority.ActGrant.now(cid=CID), {})
    assert act.console
    with pytest.raises(hq_acts.Waits):
        asyncio.run(ask_proposals.act_start(CID, row, 3, act, registry=None))
    reg = object()
    assert asyncio.run(ask_proposals.act_start(CID, row, 3, act, registry=reg)) == "task"
    assert seen == [(reg, True)], "the tap's own starting permission setting"
    api = {"id": "p", "runtime": "api", "bypass_default": True}
    asyncio.run(ask_proposals.act_start(CID, api, 3, act, registry=reg))
    assert seen[-1] == (None, False), "an API start never bypasses"


# ---- through a turn ------------------------------------------------------------------------------


def test_in_console_mode_an_external_change_runs_at_once_and_is_logged(live, ai, monkeypatch):
    sorted_: list = []
    real = asgi_call.call

    async def counted(app, operator, method, path, body=None, **kw):
        if path == "/api/projects/auto-sort":
            sorted_.append(path)
        return await real(app, operator, method, path, body, **kw)

    monkeypatch.setattr(asgi_call, "call", counted)
    _project(live, "scratch")
    _console()
    cid, got = _propose_project(live, ai, "auto_sort")
    result = _result(got["script"])
    assert result.get("ran"), result
    assert sorted_ == ["/api/projects/auto-sort"]
    card = _card(live, cid)
    assert card["decided_by"] == "hq" and card["state"] != "pending"
    (row,) = hq_acts.recent()
    # The route ran and its own answer settled it (auto-sort is off in a test home: failed).
    assert row["op"] == "projects.auto_sort" and row["state"] in ("done", "failed"), row
    # The log's own line names the mode the act ran under.
    import json

    lines = [json.loads(x) for x in hq_acts.path().read_text().splitlines() if x.strip()]
    assert {x.get("preset") for x in lines if x.get("op") == "projects.auto_sort"} == {"console"}


def test_in_console_mode_a_rename_acts_and_in_advanced_ask_first_it_waits(live, ai):
    pid = _project(live, "scratch")
    _console()
    cid, got = _propose_project(live, ai, "rename", name="tidy")
    assert _result(got["script"])["ran"] == "done"
    assert projects.load()[pid].name == "tidy"
    _write(mode="advanced")
    cid, got = _propose_project(live, ai, "rename", name="again")
    assert "ran" not in _result(got["script"])
    assert projects.load()[pid].name == "tidy" and _card(live, cid)["state"] == "pending"


# ---- a terminal start through a turn ------------------------------------------------------------


def test_in_console_mode_hq_starts_a_terminal_session_with_the_cards_setting(
    live, ai, world, monkeypatch
):
    monkeypatch.setattr(ask_proposals, "is_api", lambda engine: False)
    _console()
    script = _start_turn(ai)
    cid = live.new()
    assert live.ask(cid, "start a session in api that adds Polish").status_code == 200
    got = _session_result(script)
    assert got.get("ran") == "started" and got["session_key"].startswith("claude:"), got
    (card,) = _cards(live, cid)
    assert card["state"] == "started" and card["decided_by"] == "hq"
    assert [x["bypass"] for x in world["launches"]] == [False]  # the card's own setting
    assert world["spawned"] == [got["session_key"]]
    (row,) = hq_acts.recent()
    assert row["op"] == "session.start" and row["state"] == "started"


def test_a_console_terminal_start_refused_inside_the_fence_spawns_nothing(
    live, ai, world, monkeypatch
):
    monkeypatch.setattr(ask_proposals, "is_api", lambda engine: False)
    _console()
    world["on_fence"] = lambda: _write(mode="advanced")  # lowered just before the spawn
    script = _start_turn(ai)
    cid = live.new()
    live.ask(cid, "start a session in api")
    got = _session_result(script)
    assert got.get("ran") is not True and got.get("ran") != "started", got
    assert world["spawned"] == []
    (card,) = _cards(live, cid)
    assert card["state"] == "pending" and "decided_by" not in card
    assert "changed the Authority" in card["reason"], card
    assert hq_acts.recent() == []


# ---- a runner's effects -------------------------------------------------------------------------


def test_a_runner_step_after_a_revocation_is_never_dispatched(live):
    """`asgi_call.RUNNER_ADMIT` is asked before every state-changing in-process request."""
    state = {"why": ""}
    op = _operator(live)

    async def go():
        token = asgi_call.RUNNER_ADMIT.set(lambda: state["why"])
        try:
            first = await asgi_call.call(live.app, op, "POST", "/api/projects", {"name": "a"})
            state["why"] = "you changed the Authority setting"
            second = await asgi_call.call(live.app, op, "POST", "/api/projects", {"name": "b"})
            read = await asgi_call.call(live.app, op, "GET", "/api/projects", None)
        finally:
            asgi_call.RUNNER_ADMIT.reset(token)
        return first, second, read

    first, second, read = asyncio.run(go())
    assert first.status in (200, 201) and read.status == 200
    assert second.status == 409 and second.body["code"] == "act_refused"
    names = {p.name for p in projects.load().values()}
    assert "a" in names and "b" not in names


def test_a_runner_act_asks_the_grant_before_each_of_its_effects(live, ai, monkeypatch):
    """A runner-backed entry acts in console mode; the Authority changed between its two steps,
    so the second is refused before it is dispatched and the runner reports what landed."""
    import dataclasses

    pid = _project(live, "scratch")
    _console()
    seen: dict = {}

    async def run(cid, target, fields, facts, app, operator):
        seen["guarded"] = asgi_call.RUNNER_ADMIT.get() is not None
        first = await asgi_call.call(
            app, operator, "PATCH", f"/api/projects/{target}", {"color": "#336699"}
        )
        _write(preset="standard")  # the Commander changes Authority between the steps
        second = await asgi_call.call(
            app, operator, "PATCH", f"/api/projects/{target}", {"name": fields["name"]}
        )
        seen.update(first=first.status, second=second.status)
        return {"state": "partly_done", "outcome": "Colour set; the rename was refused."}

    op = ask_operations.CATALOG["project.rename"]
    monkeypatch.setitem(ask_operations.CATALOG, "project.rename", dataclasses.replace(op, run=run))
    cid, got = _propose_project(live, ai, "rename", name="tidy")
    result = _result(got["script"])
    assert seen == {"guarded": True, "first": 200, "second": 409}, (seen, result)
    project = projects.load()[pid]
    assert project.name == "scratch" and project.color == "#336699"
    card = _card(live, cid)
    assert card["state"] == "partly_done" and card["decided_by"] == "hq"


@pytest.mark.shipped_authority
def test_with_the_shipped_default_a_learned_note_keeps_its_own_line_and_undo(live, ai):
    """#2774's learn entries act in every mode; under the console default they still draw as
    their own learn line (its Undo forgets only that note), never the catalog's Undo."""
    import test_hq_learning as learning

    script = learning._learn(ai, {"as": "note", "title": "Upper flat water", "type": "finding"})
    cid = live.new()
    live.ask(cid, learning.SAID)
    assert learning._result(script).get("ran"), learning._result(script)
    (card,) = learning._cards(live, cid)
    assert card["state"] == "done" and card["decided_by"] == "hq"
    assert card["quote"] == learning.QUOTE and "can_undo" not in card


# ---- the production runners with the grant withdrawn mid-run (Hermes on #2777) ------------------


def _withdraw(how: str) -> None:
    if how == "authority":
        _write(preset="standard")  # the Commander changes the Authority setting
    else:
        hq_authority._LOGOUT_EPOCH["n"] += 1  # the Commander signs out


@pytest.mark.parametrize("how", ["authority", "logout"])
@pytest.mark.parametrize("where", ["after_the_upload", "under_the_fences"])
def test_a_secret_move_withdrawn_before_its_release_keeps_the_chat_copy(
    live, ai, monkeypatch, how, where
):
    """The move's release of the chat copy is no in-process request, so `asgi_call.call` never
    asked the grant before it: the grant is asked right before it, under the store's fences, and
    a withdrawal after the upload (or even after the verify) releases nothing."""
    from agent_sessions import ask_attachments, ask_secrets, template_vars
    from test_ask_secret_files import KEY, _blob, _shared_key, _vault_bytes

    _console()
    armed = {"on": False, "fired": 0}
    real_rev, real_bytes = ask_secrets._committed_rev, template_vars.file_bytes
    released: list = []
    real_release = ask_attachments.release_secret_held

    def committed_rev(vid):
        # The upload landed; the next effect is the release.
        if where == "after_the_upload":
            _withdraw(how)
            armed["fired"] += 1
        else:
            armed["on"] = True
        return real_rev(vid)

    def file_bytes(rec, **kw):
        if armed["on"]:  # the verify, under the fences: nothing awaits until the release
            armed["on"] = False
            _withdraw(how)
            armed["fired"] += 1
        return real_bytes(rec, **kw)

    def release(cid, aid):
        released.append(aid)
        return real_release(cid, aid)

    monkeypatch.setattr(ask_secrets, "_committed_rev", committed_rev)
    monkeypatch.setattr(template_vars, "file_bytes", file_bytes)
    monkeypatch.setattr(ask_attachments, "release_secret_held", release)
    cid, att, _script = _shared_key(live, ai)
    card = _settled(live, cid)
    assert armed["fired"] == 1, card
    assert card["decided_by"] == "hq", card
    assert released == [], "the grant was withdrawn: nothing is released"
    assert card["state"] == "unsettled", card
    assert "chat copy was kept" in card["summary"], card
    assert _blob(live, cid, att["id"], "?meta=1").status_code == 200  # still in the chat
    assert _vault_bytes("asc_api_key") == KEY  # what landed before stays, reported
    # The Commander's own tap finishes it from the note: released once, nothing duplicated.
    assert _confirm(live, card["action_id"]).status_code in (200, 202)
    done = _settled(live, cid)
    assert done["state"] == "done" and released == [att["id"]], done
    assert _blob(live, cid, att["id"], "?meta=1").status_code == 404


# ---- #2872: fewer small limits ------------------------------------------------------------------


def test_what_a_conversation_found_works_in_its_next_turn_and_no_other():
    def turn(cid):
        t = ask_orchestrator._Turn(
            cid=cid, turn_id="t", question="q", working_keys=set(), progress=lambda e: None
        )
        ask_orchestrator._Known.join(t)
        return t

    mid = "msn_" + "a" * 32
    first = turn("known-a")
    first.mission_ids.add(mid)
    first.connectors.listed = [{"id": "c1"}]
    first.connectors.mint(0, "repo:ops/app")
    first.connectors.recipients[0] = [{"id": "room"}]
    nxt = turn("known-a")
    assert ask_orchestrator._known_mission(nxt, {"mission_id": mid}) == mid
    assert "repo:ops/app" in nxt.connectors.refs[0] and nxt.connectors.listed == [{"id": "c1"}]
    assert nxt.connectors.recipients == {}, "who a message may go to is listed again every turn"
    other = turn("known-b")
    assert not other.mission_ids and not other.connectors.refs


def test_a_too_large_number_is_shortened_not_refused():
    from agent_sessions import hq_shell

    assert hq_shell._timeout(10**6) == hq_shell.TIMEOUT_MAX_S
    for bad in (0, -1, True, "60"):
        with pytest.raises(hq_shell.Refused):
            hq_shell._timeout(bad)
