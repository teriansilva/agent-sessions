"""Mission launches follow the operator's permission setting (#3022, replacing #1613 D8).

`agent_defaults.bypass` is the operator's grant for new sessions AND missions (#1215); a project may
set its own. `mission_dispatch.run` reads it at every launch and again inside the fence, an agent
that can't skip asks, and a mission an automation started always asks. Reads fail closed. Fakes
stand at the structured door (`test_mission_structured_dispatch.py` runs a real session). Nothing
here spawns a process.
"""

from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import subprocess
import sys
import textwrap
import time

import pytest

from agent_sessions import (
    ask_proposals,
    automations_store,
    handoff,
    headless_dispatch,
    mission_dispatch,
    mission_structured,
    missions,
    prefs,
    projects,
    session_input,
)

UUID = "11111111-2222-3333-4444-555555555555"
ENGINE = "claude-api"
KEY = f"{ENGINE}:{UUID}"
EPOCH = "epoch-under-test"


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_MISSIONS_DB", str(tmp_path / "m.db"))
    missions.reset_schema_cache_for_test()
    handoff.reset_for_tests()
    # Pinned per test, never the conftest default alone: this module writes the grant.
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(tmp_path / "prefs.json"))
    yield tmp_path
    handoff.reset_for_tests()
    missions.reset_schema_cache_for_test()


def _claimed():
    m = missions.create_mission("ship it", cwd="/repo")
    missions.set_state(m["id"], "draft", "planned")
    plan = missions.put_plan(m["id"], project_id="prj_a", cwd="/repo", engine=ENGINE, brief="go")
    return m["id"], missions.claim_plan(m["id"], plan["plan_id"])


def _launcher(monkeypatch, *, key=KEY, before_authorize=None):
    """The structured door, behaving like the real one around the fence: key first, then
    `authorize` inside the fence, then the create, refused if `authorize` says so. Records every
    keyword it was handed."""
    seen: dict = {}

    async def fake(**kw):
        seen["kw"] = kw
        kw["on_key"](key)
        if before_authorize is not None:
            before_authorize()
        why = kw["authorize"](EPOCH)
        seen["refusal"] = why
        out = headless_dispatch.Dispatch(key=key, engine=ENGINE, native=key.split(":")[1], cwd="")
        if why is not None:
            out.reason = why
            out.refusal = "policy"
            return out
        out.launched = out.started = out.briefed = True
        out.seed_outcome = "delivered"
        return out

    monkeypatch.setattr(mission_structured, "dispatch", fake)
    return seen


def _run(mid, claimed, **kw):
    return asyncio.run(
        mission_dispatch.run(mid, claimed, registry=object(), policy_epoch=EPOCH, **kw)
    )


def _settlement(mid) -> dict:
    for e in missions.get_mission(mid)["events"]:  # newest first
        meta = e.get("meta") or {}
        if e["kind"] == "state" and meta.get("from") == "dispatching":
            return e
    raise AssertionError("no settlement event")


def _assert_posture(seen, mid, bypass: bool):
    assert seen["kw"].get("bypass", False) is bypass
    ev = _settlement(mid)
    assert ev["meta"]["bypass"] is bypass
    assert f"permission bypass {'on' if bypass else 'off'}" in ev["meta"]["detail"]


@pytest.mark.parametrize(
    "grant,expected",
    [(None, True), (True, True), (False, False)],
    ids=["default", "granted", "withheld"],
)
def test_a_mission_launch_follows_the_operators_setting(store, monkeypatch, grant, expected):
    if grant is not None:
        prefs.set_agent_defaults({"bypass": grant})
    seen = _launcher(monkeypatch)
    mid, claimed = _claimed()
    out = _run(mid, claimed)
    assert out["outcome"] == "started", out
    _assert_posture(seen, mid, expected)


@pytest.mark.parametrize("own", [True, False])
def test_the_projects_own_setting_wins(store, monkeypatch, own):
    prefs.set_agent_defaults({"bypass": not own})
    _project_store(monkeypatch, store, {"prj_a": {"launch_defaults": {"bypass": own}}})
    seen = _launcher(monkeypatch)
    mid, claimed = _claimed()
    _run(mid, claimed)
    _assert_posture(seen, mid, own)


def _project_store(monkeypatch, tmp, entries):
    """The mission's project store: ``entries``, or a literal document when it is a string."""
    path = tmp / "projects.json"
    path.write_text(entries if isinstance(entries, str) else json.dumps({"projects": entries}))
    monkeypatch.setenv("AGENT_SESSIONS_PROJECTS", str(path))
    return path


@pytest.mark.parametrize(
    "entries",
    [
        {"prj_a": {"launch_defaults": {"bypass": "no"}}},
        {"prj_a": {"launch_defaults": {"bypass": 1}}},
        {"prj_a": {"launch_defaults": {"bypass": None}}},
        {"prj_a": {"launch_defaults": None}},
        {"prj_a": {"launch_defaults": [False]}},
        {"prj_a": "gone"},
        "{not json",
        "",
        "[]",
        '{"projects": []}',
    ],
)
def test_an_unreadable_project_setting_never_inherits_the_default(store, monkeypatch, entries):
    """#3024 review: a damaged project setting is not an absent one, so the agent asks."""
    prefs.set_agent_defaults({"bypass": True})
    _project_store(monkeypatch, store, entries)
    seen = _launcher(monkeypatch)
    mid, claimed = _claimed()
    _run(mid, claimed)
    _assert_posture(seen, mid, False)


@pytest.mark.parametrize(
    "entries",
    ["{}", {}, {"prj_a": {"name": "A"}}, {"prj_a": {"launch_defaults": {"engine": ENGINE}}}],
)
@pytest.mark.parametrize("default", [True, False])
def test_a_project_without_a_setting_inherits_the_default(store, monkeypatch, entries, default):
    prefs.set_agent_defaults({"bypass": default})
    _project_store(monkeypatch, store, entries)
    mid, _claim = _claimed()
    assert mission_dispatch.bypass_for(mid, "prj_a", ENGINE) is default


def test_a_project_store_read_while_it_is_rewritten_is_read_again(store, monkeypatch):
    path = _project_store(monkeypatch, store, "")
    whole = json.dumps({"projects": {"prj_a": {"launch_defaults": {"bypass": True}}}})
    monkeypatch.setattr(projects.time, "sleep", lambda _s: path.write_text(whole))
    assert projects.bypass_grant("prj_a") is True


def test_a_projects_permission_change_commits_inside_the_launch_fence(store, monkeypatch):
    """The same ordering as the operator's default, and only for that field."""
    monkeypatch.setenv("AGENT_SESSIONS_PROJECTS", str(store / "projects.json"))
    pid = projects.create("A").id
    epoch = session_input.current_policy_epoch("mission")

    def moved(**kw) -> bool:
        nonlocal epoch
        before, _ = epoch, projects.update(pid, **kw)
        epoch = session_input.current_policy_epoch("mission")
        return epoch != before

    assert moved(launch_defaults={"bypass": False})
    assert not moved(launch_defaults={"bypass": False})
    assert not moved(name="B")
    assert moved(launch_defaults={"bypass": True})
    assert moved(launch_defaults={})
    assert not moved(launch_defaults={})
    assert moved(launch_defaults={"bypass": True})
    projects.delete(pid)
    assert session_input.current_policy_epoch("mission") == epoch + 1


def test_a_busy_fence_saves_no_project_permission_change(store, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_PROJECTS", str(store / "projects.json"))
    pid = projects.create("A", launch_defaults={"bypass": True}).id

    def busy(scope=None):
        raise session_input.AuthorityFenceBusy("busy")

    monkeypatch.setattr(session_input, "policy_transaction", busy)
    with pytest.raises(session_input.AuthorityFenceBusy):
        projects.update(pid, launch_defaults={"bypass": False})
    with pytest.raises(session_input.AuthorityFenceBusy):
        projects.delete(pid)
    assert projects.bypass_grant(pid) is True


def test_a_project_switched_to_asking_mid_launch_starts_nothing(store, monkeypatch):
    path = _project_store(monkeypatch, store, {"prj_a": {"launch_defaults": {"bypass": True}}})
    seen = _launcher(
        monkeypatch,
        before_authorize=lambda: projects.update(
            "prj_a", launch_defaults={"bypass": False}, path=path
        ),
    )
    mid, claimed = _claimed()
    assert _run(mid, claimed)["outcome"] == "refused"
    assert "permission prompts changed" in seen["refusal"]


@pytest.mark.parametrize("ceiling,expected", [(True, True), (False, False), (None, True)])
def test_a_caller_ceiling_only_lowers(store, monkeypatch, ceiling, expected):
    """An automation passes its bypass-off ceiling (#1201)."""
    prefs.set_agent_defaults({"bypass": True})
    seen = _launcher(monkeypatch)
    mid, claimed = _claimed()
    assert _run(mid, claimed, bypass_ceiling=ceiling)["outcome"] == "started"
    _assert_posture(seen, mid, expected)


def test_a_ceiling_never_raises_a_setting_that_is_off(store, monkeypatch):
    prefs.set_agent_defaults({"bypass": False})
    seen = _launcher(monkeypatch)
    mid, claimed = _claimed()
    _run(mid, claimed, bypass_ceiling=True)
    _assert_posture(seen, mid, False)


def test_an_agent_that_cannot_skip_asks(store, monkeypatch):
    monkeypatch.setattr(ask_proposals, "can_bypass", lambda _engine: False)
    seen = _launcher(monkeypatch)
    mid, claimed = _claimed()
    assert _run(mid, claimed)["outcome"] == "started"
    _assert_posture(seen, mid, False)


@pytest.mark.parametrize("by", ["sortie", "origin", "origin-unreadable"])
def test_a_mission_whose_automation_approved_nothing_asks(store, monkeypatch, by):
    """Whose choice it is can't be told, or nobody made it: the operator's default never decides."""
    prefs.set_agent_defaults({"bypass": True})
    mid, claimed = _claimed()
    if by == "sortie":
        missions.record_sortie(mid, automation_id="a1", run_id="r1", item="i", start="approval")
    elif by == "origin":
        db = store / "automations.db"
        con = sqlite3.connect(db)
        con.execute("CREATE TABLE automation_origins (key TEXT, kind TEXT, automation_id TEXT)")
        con.execute(
            "INSERT INTO automation_origins VALUES (?, 'mission', 'a1')", (f"mission:{mid}",)
        )
        con.commit()
        con.close()
        monkeypatch.setattr(automations_store, "db_path", lambda: db)
        assert automations_store.mission_bypass("another") is False, "an old or damaged store"
    else:
        db = store / "automations.db"
        db.write_text("not a database at all, and long enough to be read as one" * 40)
        monkeypatch.setattr(automations_store, "db_path", lambda: db)
        assert automations_store.mission_bypass(mid) is False
    seen = _launcher(monkeypatch)
    _run(mid, claimed)
    _assert_posture(seen, mid, False)


def test_a_setting_switched_off_mid_launch_starts_nothing(store, monkeypatch):
    prefs.set_agent_defaults({"bypass": True})
    seen = _launcher(
        monkeypatch, before_authorize=lambda: prefs.set_agent_defaults({"bypass": False})
    )
    mid, claimed = _claimed()
    out = _run(mid, claimed)
    assert out["outcome"] != "started" and seen["refusal"]
    assert missions.get_mission(mid)["state"] == "planned"


def test_a_setting_switched_on_mid_launch_is_not_picked_up(store, monkeypatch):
    prefs.set_agent_defaults({"bypass": False})
    seen = _launcher(
        monkeypatch, before_authorize=lambda: prefs.set_agent_defaults({"bypass": True})
    )
    mid, claimed = _claimed()
    assert _run(mid, claimed)["outcome"] == "started"
    _assert_posture(seen, mid, False)


def test_an_unreadable_setting_launches_an_agent_that_asks(store, monkeypatch):
    (store / "prefs.json").write_text('{"agent_defaults": {"bypass": "yes"}}')
    seen = _launcher(monkeypatch)
    mid, claimed = _claimed()
    _run(mid, claimed)
    _assert_posture(seen, mid, False)


def test_an_unreadable_grant_is_no_grant(store, monkeypatch):
    """Fail closed for the UNATTENDED grant, without changing the interactive default: a corrupt
    document still reads `bypass: True` for the new-session form, and grants nothing here."""
    path = store / "prefs.json"
    path.write_text("{not json")
    assert prefs.get_agent_defaults()["bypass"] is True
    assert prefs.unattended_bypass_granted() is False
    path.write_text('{"agent_defaults": {"bypass": "yes"}}')
    assert prefs.unattended_bypass_granted() is False
    path.write_text('{"agent_defaults": []}')
    assert prefs.unattended_bypass_granted() is False
    path.write_text('{"agent_defaults": null}')
    assert prefs.unattended_bypass_granted() is False, "a stored null is not an absent block"
    path.write_text('{"agent_defaults": {}}')
    assert prefs.unattended_bypass_granted() is True, "absent is the approved default"
    path.unlink()
    assert prefs.unattended_bypass_granted() is True, "nothing stored is the approved default"
    path.write_text('{"agent_defaults": {"bypass": false}}')
    assert prefs.unattended_bypass_granted() is False

    def boom(*a, **kw):
        raise OSError("prefs unreadable")

    monkeypatch.setattr(prefs, "_read_policy_doc", boom)
    assert prefs.unattended_bypass_granted() is False


def test_a_spawn_follows_it_too(store, monkeypatch):
    """A sub-agent spawn runs through `mission_dispatch.run` too, for a spawn claim."""
    _launcher(monkeypatch)
    mid, claimed = _claimed()
    assert _run(mid, claimed)["outcome"] == "started"
    assert missions.get_mission(mid)["state"] == "running"
    spawn = missions.claim_spawn(
        mid, parent_key=KEY, engine=ENGINE, cwd="/repo", brief="help", project_id="prj_a"
    )
    child = f"{ENGINE}:22222222-3333-4444-5555-666666666666"
    seen = _launcher(monkeypatch, key=child)
    _run(mid, spawn)
    assert seen["kw"]["bypass"] is True


def test_a_bypass_change_commits_inside_the_launch_fence(store):
    """`policy_transaction("mission")` is what orders it against a launch; its epoch bump is the
    observable proof the write went through it. A default-engine-only change does not."""
    before = session_input.current_policy_epoch("mission")
    prefs.set_agent_defaults({"bypass": False})
    assert session_input.current_policy_epoch("mission") == before + 1
    assert prefs.get_agent_defaults()["bypass"] is False
    prefs.set_agent_defaults({"default_engine": None})
    assert session_input.current_policy_epoch("mission") == before + 1


@pytest.mark.parametrize(
    "stored",
    [
        '{"agent_defaults": {"bypass": "yes"}}',
        '{"agent_defaults": {"bypass": 1}}',
        '{"agent_defaults": []}',
        '{"agent_defaults": null}',
        '{"agent_defaults": {"bypass": null}}',
        '{"agent_defaults": {"bypass": false}}',
    ],
)
@pytest.mark.parametrize("patch", [{"default_engine": None}, {}, {"models": {"claude": ["extra"]}}])
def test_a_save_that_does_not_name_bypass_never_enables_the_grant(store, stored, patch):
    """#1215 issue review 2: the lenient coercion turned a malformed value into `True`, so an
    engine-only save — outside the fence — would have granted unattended bypass. It must leave
    the grant exactly as it was, and still hand the form its lenient block. PR review 1: a stored
    `null` block reached the merge as the same `None` an absent key does, and was dropped into
    the approved absent default — so `null` is in the matrix, as is an empty patch."""
    path = store / "prefs.json"
    path.write_text(stored)
    assert prefs.unattended_bypass_granted() is False
    before = session_input.current_policy_epoch("mission")
    out = prefs.set_agent_defaults(patch)
    assert isinstance(out["bypass"], bool)
    assert prefs.unattended_bypass_granted() is False, stored
    assert session_input.current_policy_epoch("mission") == before


@pytest.mark.parametrize(
    "stored",
    [None, "{}", '{"agent_defaults": {}}', '{"agent_defaults": {"default_engine": null}}'],
    ids=["no-file", "no-block", "empty-block", "no-value"],
)
@pytest.mark.parametrize("patch", [{"default_engine": None}, {}, {"models": {"claude": ["extra"]}}])
def test_an_engine_only_save_keeps_an_absent_grant_absent(store, stored, patch):
    """The other half of the null case: a block or value that is genuinely ABSENT is the approved
    default, and an engine-only save keeps it absent — granted, with the epoch unchanged."""
    import json

    path = store / "prefs.json"
    if stored is None:
        path.unlink(missing_ok=True)
    else:
        path.write_text(stored)
    assert prefs.unattended_bypass_granted() is True
    before = session_input.current_policy_epoch("mission")
    prefs.set_agent_defaults(patch)
    assert "bypass" not in json.loads(path.read_text())["agent_defaults"]
    assert prefs.unattended_bypass_granted() is True
    assert session_input.current_policy_epoch("mission") == before


def test_the_strict_grant_never_reads_a_malformed_value_as_granted(store):
    """The strict reading (`prefs.unattended_bypass_granted`, reported to Ask HQ) never takes the
    form's lenient default over a malformed value."""
    (store / "prefs.json").write_text('{"agent_defaults": {"bypass": "yes"}}')
    assert prefs.get_agent_defaults()["bypass"] is True
    assert prefs.unattended_bypass_granted() is False


def _sibling(script: str, env_over: dict) -> subprocess.Popen:
    env = dict(os.environ)
    env.update(env_over)
    env["PYTHONPATH"] = "src"
    return subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(script)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def test_a_revocation_waits_for_a_SIBLING_PROCESS_launch_in_its_fence(store, tmp_path, monkeypatch):
    """Cross-process ordering, with a real `flock` (#1215 issue review 2). A sibling instance holds
    the launch fence and reads the grant inside it, as `authorize` does just before a spawn. A
    revocation here must WAIT for that fence — it cannot land between the sibling's read and its
    spawn — and a launch fenced after the revocation must see it."""
    lockdir = tmp_path / "locks"
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(lockdir))
    env = {
        "AGENT_SESSIONS_LOCK_DIR": str(lockdir),
        "AGENT_SESSIONS_PREFS": str(store / "prefs.json"),
    }
    launch = """
        import time
        from agent_sessions import prefs, session_input
        with session_input.launch_fence():
            print("held", flush=True)
            first = prefs.unattended_bypass_granted()
            time.sleep(1.0)
            print("authorised", first, prefs.unattended_bypass_granted(), flush=True)
    """
    sibling = _sibling(launch, env)
    assert sibling.stdout.readline().strip() == "held", sibling.stderr.read()
    t0 = time.monotonic()
    prefs.set_agent_defaults({"bypass": False})
    waited = time.monotonic() - t0
    line = sibling.stdout.readline().strip()
    sibling.wait(timeout=10)
    # The sibling saw the grant unchanged for the whole of its fenced window…
    assert line == "authorised True True", line
    # …because the revocation waited for the fence rather than landing inside it.
    assert waited >= 0.5, f"the revocation did not wait for the sibling's fence ({waited:.2f}s)"

    after = _sibling(launch, env)
    assert after.stdout.readline().strip() == "held"
    assert after.stdout.readline().strip() == "authorised False False"
    after.wait(timeout=10)
