"""Every notification names its source, and workflow runs raise their own (#2627, #2603 P7).

Against the REAL bell, automation, workflow and notify-route code under ``tmp_path``. A workflow
is installed for real (as `test_workflows.py` does); what is stood in for is which agent may
start unattended, the dispatch of a run and the push transport.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
import statistics
import threading
import time

import pytest

from agent_sessions import (
    agent_reports,
    automation_runner,
    hq_dispatch,
    mission_runner,
    missions,
    needs_you_notify,
    notifications,
    notify_routes,
    notify_source,
    prefs,
    template_secrets,
    webpush,
)
from agent_sessions import automations_store as astore
from agent_sessions.workflows import install, notices, store

ENGINE = "claude-api"
PRICE = "watch-a-price"
SESSION = "claude-api:11111111-1111-4111-8111-111111111111"
PLAIN = "claude:22222222-2222-4222-8222-222222222222"
MISSION = "msn_" + "ab" * 16
#: The real reader: the fixture below answers "no mission" for every other test.
REAL_MEMBERS = missions.membership_sources


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def world(tmp_path, monkeypatch):
    root = tmp_path / "projects"
    root.mkdir()
    monkeypatch.setenv("AGENT_SESSIONS_FS_ROOT", str(tmp_path))
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(tmp_path / "prefs.json"))
    monkeypatch.setenv("AGENT_SESSIONS_PROJECTS", str(tmp_path / "projects.json"))
    monkeypatch.setenv("AGENT_SESSIONS_AGENT_REPORTS", str(tmp_path / "agent-reports.json"))
    prefs.set_project_roots([str(root)])
    monkeypatch.setattr(
        automation_runner,
        "target_state",
        lambda e: (True, "") if e == ENGINE else (False, "not admitted"),
    )
    monkeypatch.setattr(
        install, "unattended_engines", lambda: [{"id": ENGINE, "label": "Claude Code (API)"}]
    )
    monkeypatch.setattr(automation_runner, "spawn", lambda run, registry=None: None)
    monkeypatch.setattr(missions, "membership_sources", lambda *_a, **_k: {})
    # One subscribed device, and the transport captured: every push is a decoded payload here.
    sent: list[dict] = []
    monkeypatch.setattr(notifications, "list_subscriptions", lambda path=None: [{"id": "d1"}])
    monkeypatch.setattr(
        notifications, "_read_strict", _subs_or(notifications._read_strict, [{"id": "d1"}])
    )
    monkeypatch.setattr(webpush, "send", lambda sub, payload, **k: sent.append(json.loads(payload)))
    return {"root": root, "sent": sent}


def _subs_or(real, subs):
    def read(path):
        return subs if path == notifications._subs_path() else real(path)

    return read


async def _install(rid="req-00000001") -> dict:
    body = {
        "definition_id": PRICE,
        "request_id": rid,
        "answers": {"targets": ["https://shop.example/gpu"]},
        "run_now": False,
    }
    pv = install.preview(body)
    return await install.install(
        {**body, "consent": True, "bound_digest": pv["bound_digest"]}, registry=None
    )


def _run(aid: str, rid: str, session_key: str | None = None) -> str:
    """One finished run of ``aid`` on record; with ``session_key`` it launched that session."""
    with astore._tx() as con:
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, slot, state, outcome, "
            "reason, scope, inputs, counts, created_at, finished_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (rid, aid, "schedule", rid, "done", "ok", "", "{}", "{}", 1, time.time(), time.time()),
        )
    if session_key:
        astore.link(rid, session_key=session_key)
    return rid


def _rename(wid: str, title: str) -> None:
    with store._tx() as con:
        con.execute("UPDATE workflows SET title=? WHERE id=?", (title, wid))


def _rows() -> list[dict]:
    return notifications.listing()["notifications"]


def _row(action_prefix: str) -> dict:
    (row,) = [r for r in _rows() if str(r.get("action_id") or "").startswith(action_prefix)]
    return row


def _failed(aid: str, rid: str, *, paused: bool = False, n: int = 1, first: str = "") -> dict:
    """What `automations_store.finish_run` hands `automation_runner.notify` for a failed run."""
    auto = {**astore.get(aid), "consecutive_failures": n}
    key = f"automation:{aid}:{first or rid}"
    return {
        "run": {"id": rid, "automation_id": aid, "outcome": "failed", "reason": "no agent"},
        "automation": {**auto, "failure_episode": key},
        "episode": None if first else ("open", key),
        "paused": paused,
        "alert": None,
        "settled": True,
    }


def _ok(aid: str, rid: str, episode: str = "") -> dict:
    return {
        "run": {"id": rid, "automation_id": aid, "outcome": "ok", "reason": ""},
        "automation": astore.get(aid),
        "episode": ("close", episode) if episode else None,
        "paused": False,
        "alert": None,
        "settled": True,
    }


# ---- each producer names its source -------------------------------------------------------------


@pytest.mark.anyio
async def test_each_kind_of_row_names_its_source(monkeypatch):
    out = await _install()
    wid, aid = out["id"], out["automation_id"]
    _run(aid, "a" * 32, SESSION)
    monkeypatch.setattr(
        missions,
        "membership_sources",
        lambda *_a, **_k: {
            PLAIN: {"id": MISSION, "title": "Ship the importer", "state": "running"}
        },
    )

    def add(**kw):
        base = {"title": "t", "project": "p", "session_id": "", "engine": "", "reason": "r"}
        return notifications.add(**{**base, **kw})["source"]

    # A session a workflow run started is the workflow's, whatever raised the row.
    assert add(session_id=SESSION, engine="claude-api", action_id="x1") == {
        "kind": "workflow",
        "id": wid,
        "name": "Watch a price",
    }
    assert add(session_id=PLAIN, engine="claude", action_id="x2") == {
        "kind": "mission",
        "id": MISSION,
        "name": "Ship the importer",
    }
    assert add(session_id="claude:other", engine="claude", action_id="x3")["kind"] == "session"
    assert add(action_id=f"automation:{aid}:{'b' * 32}")["kind"] == "workflow"
    assert add(action_id=f"automsg:{aid}:{'b' * 32}")["id"] == wid
    assert add(action_id="x4", hq_conversation="ask_" + "0" * 32) == notify_source.make("hq")
    assert add(action_id="peer-note:grant1")["kind"] == "instance"
    assert add(action_id="usage:claude:5h:90")["kind"] == "battlelab"
    # A producer that knows passes it, and what it passed is what is stored.
    assert add(
        action_id="mission-refusal:ap1:c1", source={"kind": "mission", "id": MISSION, "name": "M"}
    ) == {"kind": "mission", "id": MISSION, "name": "M"}
    # A kind outside the closed set is not a source: it is derived instead.
    assert add(action_id="x5", source={"kind": "root", "name": "x"})["kind"] == "battlelab"


@pytest.mark.anyio
async def test_a_plain_automation_is_named_as_an_automation():
    out = await _install()
    with astore._tx() as con:
        cols = [c[1] for c in con.execute("PRAGMA table_info(automations)")]
        row = dict(zip(cols, con.execute("SELECT * FROM automations").fetchone(), strict=True))
        row.update(id="plain0001", name="Nightly sync")
        con.execute(
            f"INSERT INTO automations VALUES ({','.join('?' * len(cols))})",  # noqa: S608
            [row[c] for c in cols],
        )
    src = notify_source.resolve(action_id=f"automation:plain0001:{'c' * 32}")
    assert src == {"kind": "automation", "id": "plain0001", "name": "Nightly sync"}
    assert notify_source.resolve(action_id=f"automation:{out['automation_id']}:x")["kind"] == (
        "workflow"
    )


def test_a_mission_notice_names_its_mission(monkeypatch):
    monkeypatch.setattr(mission_runner, "_retract_older", lambda *a, **k: None)
    mission_runner._notify(
        MISSION,
        "Ship the importer",
        "build",
        {"new": True, "approval_id": "ap_1", "change": "sha256:" + "d" * 40, "reasons": []},
    )
    row = _row("mission-refusal:")
    assert row["source"]["kind"] == "mission" and row["source"]["name"] == "Ship the importer"
    assert row["source"]["link"] == f"/mission?m={MISSION}"


@pytest.mark.anyio
async def test_the_needs_you_sync_announces_a_workflow_runs_session_as_the_workflows(
    world, monkeypatch
):
    out = await _install()
    _run(out["automation_id"], "a" * 32, SESSION)
    from agent_sessions.routes import pulse as pulse_routes

    def needs_you(_days, strict=False):
        rows = [
            {
                "id": sid,
                "title": title,
                "engine": sid.split(":")[0],
                "project": {"name": "prices"},
                "kind": "question",
            }
            for sid, title in ((SESSION, "Price watch run"), (PLAIN, "Refactor billing"))
        ]
        return {"rows": rows, "needs_you_ids": [SESSION, PLAIN]}

    monkeypatch.setattr(pulse_routes, "build_needs_you", needs_you)
    monkeypatch.setattr(hq_dispatch, "announce", lambda *a, **k: None)
    monkeypatch.setattr(hq_dispatch, "reserve", lambda *a, **k: None)
    assert needs_you_notify.sync_once()["opened"] == 2
    by = {r["session_id"]: r for r in _rows()}
    assert by[SESSION]["source"]["kind"] == "workflow"
    assert by[SESSION]["source"]["link"] == f"/workflows/{out['id']}"
    assert by[SESSION]["reason"] == "Asks you a question"  # the fixed kind label, as before
    assert by[PLAIN]["source"]["kind"] == "session" and by[PLAIN]["source"]["link"] == ""
    # ONE notification per episode: a second pass opens nothing and pushes nothing.
    pushes = {p["title"]: p["body"] for p in world["sent"]}
    assert pushes == {
        "Price watch run": "Workflow · Watch a price",
        "Refactor billing": "Session · prices",
    }
    assert needs_you_notify.sync_once()["opened"] == 0 and len(world["sent"]) == 2
    # ...and it is still taken back when the session stops needing the operator.
    monkeypatch.setattr(
        pulse_routes, "build_needs_you", lambda _d, strict=False: {"rows": [], "needs_you_ids": []}
    )
    assert needs_you_notify.sync_once()["closed"] == 2
    assert [r for r in _rows() if r.get("needs_you")] == []


# ---- what a workflow run raises ------------------------------------------------------------------


@pytest.mark.anyio
async def test_a_failing_workflow_pushes_once_for_the_failure_and_once_for_the_pause(world):
    out = await _install()
    wid, aid = out["id"], out["automation_id"]
    first = "a" * 32
    automation_runner.notify(_failed(aid, first))
    row = _row(f"automation:{aid}:")
    assert row["title"] == "Workflow failed: Watch a price"
    assert row["source"] == {
        "kind": "workflow",
        "id": wid,
        "name": "Watch a price",
        "label": "Workflow",
        "link": f"/workflows/{wid}",
        "gone": False,
    }
    assert row["dispatch"] == f"automation:{aid}:{first}"  # the automation's own tag, unchanged
    # The same episode: a second and a third failure add nothing until the pause.
    automation_runner.notify(_failed(aid, "b" * 32, n=2, first=first))
    assert len(world["sent"]) == 1
    automation_runner.notify(_failed(aid, "c" * 32, n=3, first=first, paused=True))
    paused = _row(f"workflow:{wid}:paused:")
    assert paused["title"] == "Workflow paused: Watch a price"
    assert paused["reason"] == "Paused after 3 failed runs in a row. Resume it on its page."
    # Its own tag (#2801): a notify route that ticked "workflow trouble" forwards it; HQ gets no
    # line for it (`tests/test_notify_sources.py`).
    assert paused["dispatch"] == f"wf:{wid}:paused:{'c' * 32}"
    assert notifications._link(paused) == f"/workflows/{wid}"
    assert [(p["title"], p["body"], p["url"]) for p in world["sent"]] == [
        (
            "Workflow failed: Watch a price",
            "Workflow · Watch a price",
            f"/mission/automations/{aid}",
        ),
        ("Workflow paused: Watch a price", "Workflow · Watch a price", f"/workflows/{wid}"),
    ]
    # A replayed settle of the pausing run announces nothing again.
    automation_runner.notify(_failed(aid, "c" * 32, n=3, first=first, paused=True))
    assert len(world["sent"]) == 2 and len(_rows()) == 2
    # A run that succeeds takes both back.
    automation_runner.notify(_ok(aid, "d" * 32, episode=f"automation:{aid}:{first}"))
    assert _rows() == []


@pytest.mark.anyio
async def test_a_plain_automations_failure_is_unchanged_and_never_gets_a_pause_notice(world):
    out = await _install()
    aid = out["automation_id"]
    store.update(out["id"], automation_id=None)  # the automation belongs to no workflow
    automation_runner.notify(_failed(aid, "a" * 32, paused=True, n=3))
    (row,) = _rows()
    assert row["title"].startswith("Automation failed: ") and row["source"]["kind"] == "automation"
    assert [p["body"] for p in world["sent"]] == [f"Automation · {astore.get(aid)['name']}"]


async def _stop_sweep(monkeypatch, aid: str, runs: list[str], now: float) -> int:
    open_runs = [
        {"id": r, "automation_id": aid, "session_key": f"claude-api:{r}", "created_at": now - 3600}
        for r in runs
    ]
    monkeypatch.setattr(astore, "runs_to_close", lambda **_k: open_runs)

    async def stop(key):
        return {"session_key": key, "containment": "gone"}

    monkeypatch.setattr(install, "_stop_session", stop)
    return await install.sweep_once(now=now)


@pytest.mark.anyio
async def test_a_stopped_run_is_announced_once_and_a_streak_of_stops_pushes_once(
    world, monkeypatch
):
    out = await _install()
    wid, aid, now = out["id"], out["automation_id"], time.time()
    assert await _stop_sweep(monkeypatch, aid, ["r1"], now) == 1
    row = _row(f"workflow:{wid}:stopped:")
    assert row["title"] == "Workflow run stopped: Watch a price"
    assert row["reason"] == (
        "Stopped after 30 minutes, its time limit. The session and its files are kept."
    )
    assert row["source"]["kind"] == "workflow" and row["action_id"].endswith(":r1")
    assert len(world["sent"]) == 1 and world["sent"][0]["body"] == "Workflow · Watch a price"
    # The sweep replayed, and a second overrun while the notice is open: nothing more.
    assert await _stop_sweep(monkeypatch, aid, ["r1"], now) == 0
    assert await _stop_sweep(monkeypatch, aid, ["r1", "r2"], now + 60) == 1
    assert len(world["sent"]) == 1 and len(_rows()) == 1
    assert store.unnoticed_stops(now=now + 60) == []  # the covered stop is settled too
    # A stop is not a failed run: no failure episode, nothing counted toward the pause.
    auto = astore.get(aid)
    assert auto["failure_episode"] == "" and auto["consecutive_failures"] == 0
    # A run that finishes ends the streak: the stop notice goes, and the next stop speaks again.
    key = "claude-api:done-1"
    _run(aid, "e" * 32, key)
    notices.report_done({"state": "done", "session_key": key, "phys_key": key})
    assert [r["action_id"].split(":")[2] for r in _rows()] == ["finished"]
    assert await _stop_sweep(monkeypatch, aid, ["r3"], now + 120) == 1
    assert len(world["sent"]) == 2
    # The other reset: the operator dismisses the notice. The next stop is told again, while
    # r3's own notice, already announced, never returns.
    notifications.dismiss([_row(f"workflow:{wid}:stopped:")["id"]])
    assert await _stop_sweep(monkeypatch, aid, ["r3", "r4"], now + 180) == 1
    assert _row(f"workflow:{wid}:stopped:")["action_id"].endswith(":r4")
    assert len(world["sent"]) == 3


@pytest.mark.anyio
async def test_a_restart_between_a_recorded_stop_and_its_notice_announces_it_once(
    world, monkeypatch
):
    out = await _install()
    wid, aid, now = out["id"], out["automation_id"], time.time()
    real, calls = notices.stopped, []

    def crash(wf, run_id, detail):
        calls.append(run_id)
        raise OSError("the bell could not be written")

    monkeypatch.setattr(notices, "stopped", crash)
    assert await _stop_sweep(monkeypatch, aid, ["r1"], now) == 1
    assert store.stopped(["r1"]) == {"r1"} and _rows() == []  # stopped, on record, unannounced
    assert [s["run_id"] for s in store.unnoticed_stops(now=now)] == ["r1"]
    # The next pass (the process restarted, or the bell is back) announces it: once.
    monkeypatch.setattr(notices, "stopped", real)
    assert await _stop_sweep(monkeypatch, aid, [], now + 60) == 0
    assert _row(f"workflow:{wid}:stopped:")["action_id"].endswith(":r1")
    assert store.unnoticed_stops(now=now + 60) == [] and len(world["sent"]) == 1
    # The mark was lost after the bell took the row (a crash exactly there): replaying the
    # announcement is admitted once by the bell, and two passes at once are one notice.
    with store._tx() as con:
        con.execute("UPDATE run_stops SET notice_at=NULL")
    notifications.dismiss()
    await asyncio.gather(
        asyncio.to_thread(install._announce_stops, now + 61),
        asyncio.to_thread(install._announce_stops, now + 61),
    )
    assert _rows() == [] and len(world["sent"]) == 1
    # A stop nobody could announce for a day is dropped, not announced late.
    with store._tx() as con:
        con.execute("UPDATE run_stops SET notice_at=NULL")
    assert store.unnoticed_stops(now=now + store.STOP_NOTICE_WINDOW_S + 1) == []


@pytest.mark.anyio
async def test_a_finished_run_leaves_one_quiet_row_per_workflow_and_never_pushes(world):
    out = await _install()
    wid, aid = out["id"], out["automation_id"]
    _run(aid, "a" * 32, SESSION)
    agent_reports._changed(
        {"state": "done", "summary": "AGENT WORDS", "session_key": SESSION, "phys_key": SESSION}
    )
    row = _row(f"workflow:{wid}:finished:")
    assert row["title"] == "Workflow finished: Watch a price"
    assert row["reason"] == "Its run reported a result. Open the workflow to read it."
    assert "AGENT WORDS" not in json.dumps(row)  # the report's words never reach a row
    assert world["sent"] == [] and notifications.listing()["unread"] == 0  # quiet: no badge
    agent_reports._changed({"state": "done", "session_key": SESSION, "phys_key": SESSION})
    assert len(_rows()) == 1  # the same run reporting again
    second = "claude-api:33333333-3333-4333-8333-333333333333"
    _run(aid, "b" * 32, second)
    agent_reports._changed({"state": "done", "session_key": second, "phys_key": second})
    (only,) = _rows()
    assert only["action_id"] == f"workflow:{wid}:finished:{'b' * 32}" and world["sent"] == []
    # `progress` says nothing, and neither does a session no workflow started.
    agent_reports._changed({"state": "progress", "session_key": second, "phys_key": second})
    agent_reports._changed({"state": "done", "session_key": PLAIN, "phys_key": PLAIN})
    assert len(_rows()) == 1


@pytest.mark.anyio
async def test_a_workflow_removed_while_its_row_is_open_keeps_its_name_and_loses_its_link(world):
    out = await _install()
    wid, aid = out["id"], out["automation_id"]
    automation_runner.notify(_failed(aid, "a" * 32))
    install.remove(wid)
    row = _row(f"automation:{aid}:")
    assert row["title"] == "Workflow failed: Watch a price"  # the row stays, as it was written
    assert row["source"]["name"] == "Watch a price"
    assert row["source"]["gone"] is True and row["source"]["link"] == ""
    # Nothing is raised for a workflow that no longer runs.
    _run(aid, "b" * 32, SESSION)
    assert notices.report_done({"state": "done", "session_key": SESSION}) is None
    assert len(_rows()) == 1


# ---- names on the way out -----------------------------------------------------------------------


@pytest.mark.anyio
@pytest.mark.parametrize(
    "name",
    [
        "Watch password=hunter2 prices",  # credential-shaped
        "x" * 70 + " tok-9f8e7d6c5b4a3f2e1d0c",  # a stored secret that crosses the 80-char cut
    ],
)
async def test_a_name_the_text_boundary_would_change_never_leaves(world, name):
    template_secrets.register_typed(["tok-9f8e7d6c5b4a3f2e1d0c"])
    out = await _install()
    wid, aid = out["id"], out["automation_id"]
    _rename(wid, name)
    automation_runner.notify(_failed(aid, "a" * 32, paused=True, n=3))
    failed, paused = _row(f"automation:{aid}:"), _row(f"workflow:{wid}:paused:")
    # The kind stays, the name goes: in the source, in the titles, in both complete pushes.
    assert failed["source"]["name"] == "" and failed["title"] == "Workflow failed"
    assert paused["title"] == "Workflow paused"
    wire = json.dumps(world["sent"])
    assert len(world["sent"]) == 2 and "hunter2" not in wire and "tok-9f" not in wire
    assert {p["body"] for p in world["sent"]} == {"Workflow"}
    # ...and in the complete forwarded message.
    stored = {k: v for k, v in failed.items() if k != "source"} | {
        "source": notify_source.valid(failed["source"])
    }
    snap = notify_routes._snapshot(stored, notify_routes.CLASS_AUTOMATION)
    text = notify_routes.compose([("t", snap)], set(), [], "https://battlelab.example")
    assert text == (
        f"BattleLab · 1 event\n• Workflow failed — https://battlelab.example"
        f"/mission/automations/{aid}"
    )
    assert "hunter2" not in text and "tok-9f" not in text


def test_a_secret_registered_after_the_row_was_written_is_dropped_on_the_way_out(world):
    row = {
        "title": "t",
        "project": "",
        "reason": "Asks you a question",
        "ts": 1.0,
        "source": {"kind": "workflow", "id": "0" * 16, "name": "Deploy with tok-late-1234567890"},
    }
    assert notifications.push_body(row) == "Workflow · Deploy with tok-late-1234567890"
    template_secrets.register_typed(["tok-late-1234567890"])
    assert notifications.push_body(row) == "Workflow"
    assert (
        notify_routes._label(row, notify_routes.CLASS_NEEDS_YOU) == "Asks you a question · Workflow"
    )


def test_a_forwarded_copy_names_the_source_and_never_a_sessions_title():
    def label(cls, source, reason="Asks you a question"):
        row = {"title": "SECRET SESSION TITLE", "reason": reason, "source": source}
        out = notify_routes._label(row, cls)
        assert len(out) <= notify_routes.LABEL_MAX and "SECRET" not in out
        return out

    wf = {"kind": "workflow", "id": "0" * 16, "name": "Watch a price"}
    ny, esc, auto = (
        notify_routes.CLASS_NEEDS_YOU,
        notify_routes.CLASS_ESCALATION,
        notify_routes.CLASS_AUTOMATION,
    )
    assert label(ny, wf) == "Asks you a question · Workflow Watch a price"
    assert label(auto, wf) == "Workflow failed · Watch a price"
    assert label(esc, {"kind": "mission", "id": MISSION, "name": "Ship the importer"}) == (
        "Mission escalation · Ship the importer"
    )
    assert label(ny, {"kind": "mission", "id": MISSION, "name": "Ship it"}) == (
        "Asks you a question · Mission Ship it"
    )
    assert label(auto, {"kind": "automation", "id": "a1", "name": "Nightly sync"}) == (
        "Automation failed · Nightly sync"
    )
    assert label(ny, {"kind": "session", "id": "", "name": "ignored"}) == (
        "Asks you a question · Session"
    )
    assert label(ny, None) == "Asks you a question"  # a row from before sources existed
    long = label(ny, {**wf, "name": "N" * 80})
    assert long.endswith("…") and len(long) == notify_routes.LABEL_MAX
    # The label is still a member snapshot the route ledger reads.
    snap = notify_routes._snapshot(
        {"reason": "Asks you a question", "ts": 1.0, "source": wf, "session_id": SESSION,
         "engine": "claude-api"},
        ny,
    )  # fmt: skip
    assert notify_routes._valid_snap(snap)


def test_a_push_names_each_kind_and_a_row_without_a_source_keeps_its_project():
    def body(source, project="billing"):
        return notifications.push_body({"project": project, "source": source})

    assert body({"kind": "workflow", "id": "0" * 16, "name": "Watch a price"}) == (
        "Workflow · Watch a price"
    )
    assert body({"kind": "mission", "id": MISSION, "name": "Ship the importer"}) == (
        "Mission · Ship the importer"
    )
    assert body({"kind": "session", "id": "", "name": ""}) == "Session · billing"
    assert body({"kind": "session", "id": "", "name": ""}, project="") == "Session"
    assert body({"kind": "hq", "id": "", "name": ""}) == "billing"
    assert body(None) == "billing"
    # The payload is still three strings and a link.
    payload = json.loads(
        webpush.build_payload(title="t", project=body(None), url="/s/claude/1", tag="")
    )
    assert set(payload) == {"title", "body", "url"}


# ---- the lookup: bounded reads, one deadline, never in the way -----------------------------------


@pytest.mark.anyio
async def test_a_row_written_before_sources_existed_is_named_from_its_own_ids():
    out = await _install()
    _run(out["automation_id"], "a" * 32, SESSION)
    p = notifications._notifications_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    legacy = [
        {"id": "1", "ts": 3.0, "title": "old", "session_id": SESSION, "engine": "claude-api"},
        {"id": "2", "ts": 2.0, "title": "old", "session_id": "", "action_id": "usage:x"},
        {"id": "3", "ts": 1.0, "title": "old", "session_id": PLAIN, "engine": "claude"},
    ]
    p.write_text(json.dumps(legacy))
    assert [(r["source"]["kind"], r["source"]["label"]) for r in _rows()] == [
        ("workflow", "Workflow"),
        ("battlelab", "BattleLab"),
        ("session", "Session"),
    ]
    assert "source" not in json.loads(p.read_text())[0]  # a listing never writes a source back


@pytest.mark.anyio
async def test_one_lookup_reads_each_store_once_however_many_rows(monkeypatch):
    out = await _install()
    aid = out["automation_id"]
    rows = []
    for i in range(200):
        key = f"claude-api:{i:032x}"
        _run(aid, f"{i:032x}", key if i % 2 else None)
        rows.append({"session_id": key, "action_id": f"automation:other{i % 7}:r"})
    monkeypatch.setattr(
        missions, "membership_sources", lambda *_a, **_k: {rows[0]["session_id"]: {
            "id": MISSION, "title": "M", "state": "running"}},
    )  # fmt: skip
    look = notify_source.Lookup(rows)
    assert look.reads == 4
    kinds = [look.resolve(session_id=r["session_id"])["kind"] for r in rows]
    assert kinds.count("workflow") == 100 and kinds[0] == "mission" and look.reads == 4
    # Rows that carry a stored source ask nothing; only a workflow's is asked whether it is gone.
    stored = [{"source": notify_source.make("session")}] * 50
    assert notify_source.Lookup(stored).reads == 0
    wf = notify_source.make("workflow", out["id"], "Watch a price")
    assert notify_source.Lookup([*stored, {"source": wf}]).reads == 1


@pytest.mark.anyio
async def test_a_store_that_cannot_be_read_costs_the_name_and_never_the_row(monkeypatch):
    out = await _install()
    aid = out["automation_id"]
    _run(aid, "a" * 32, SESSION)
    store.db_path().write_bytes(b"this is not a database")
    rec = notifications.add(title="t", project="p", session_id=SESSION, engine="e", action_id="a1")
    assert rec["source"] == notify_source.make("session")
    rec = notifications.add(
        title="t", project="", session_id="", engine="", action_id=f"automation:{aid}:x"
    )
    assert rec["source"]["kind"] == "automation"  # what is still known

    def locked(*_a, **_k):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(astore, "origins_for", locked)
    monkeypatch.setattr(missions, "membership_sources", locked)
    rec = notifications.add(title="t", project="p", session_id=SESSION, engine="e", action_id="a2")
    assert rec["source"] == notify_source.make("session") and len(_rows()) == 3


def test_every_read_waits_inside_one_deadline_and_the_rest_are_skipped(monkeypatch):
    """A locked store is waited for at most what is left of the lookup's deadline; once it is
    spent nothing more is read, and the row falls back to what is known."""
    given: list[float] = []

    def slow(*_a, timeout, **_k):
        given.append(timeout)
        time.sleep(1.2)
        return None  # could not be read in time

    monkeypatch.setattr(astore, "origins_for", slow)
    monkeypatch.setattr(store, "sources_for", slow)
    monkeypatch.setattr(astore, "names_for", slow)

    monkeypatch.setattr(missions, "membership_sources", slow)
    row = {"session_id": SESSION, "action_id": "automation:a1:r"}
    t0 = time.monotonic()
    look = notify_source.Lookup([row], deadline_s=2.0)
    took = time.monotonic() - t0
    # Two reads fit; the deadline is spent during the second, so the last two never start.
    assert look.reads == 2 and took < 4.0
    assert all(0 < t <= 2.0 for t in given) and given == sorted(given, reverse=True)
    assert look.resolve(session_id=SESSION) == notify_source.make("session")
    assert notify_source.Lookup([row], deadline_s=0).reads == 0
    assert notify_source.DEADLINE_S == 0.5


@pytest.mark.anyio
async def test_the_listing_meets_its_budget_with_a_full_bell_of_rows_to_derive():
    """p95 under 300 ms for a full bell (200 rows, every one without a stored source) over 100
    workflows with 50 retained runs each. As in `test_workflows`, the gate is the reading
    thread's CPU time; the wall figure is printed beside it."""
    first = await _install()
    wid, aid = first["id"], first["automation_id"]
    with astore._tx() as con:
        cols = [c[1] for c in con.execute("PRAGMA table_info(automations)")]
        src = dict(zip(cols, con.execute("SELECT * FROM automations").fetchone(), strict=True))
        aids = [aid]
        for i in range(99):
            row = {**src, "id": f"clone{i:03d}{'0' * 8}"}
            con.execute(
                f"INSERT INTO automations VALUES ({','.join('?' * len(cols))})",  # noqa: S608
                [row[c] for c in cols],
            )
            aids.append(row["id"])
    with store._tx() as con:
        cols = [c[1] for c in con.execute("PRAGMA table_info(workflows)")]
        src = dict(zip(cols, con.execute("SELECT * FROM workflows").fetchone(), strict=True))
        for i, a in enumerate(aids[1:]):
            row = {**src, "id": f"{i:016x}", "request_id": f"req-clone-{i:03d}", "automation_id": a}
            con.execute(
                f"INSERT INTO workflows VALUES ({','.join('?' * len(cols))})",  # noqa: S608
                [row[c] for c in cols],
            )
    with astore._tx() as con:
        for a in aids:
            for n in range(50):
                rid, key = f"{a}-{n}", f"claude-api:{a}-{n}"
                con.execute(
                    "INSERT INTO automation_runs (id, automation_id, trigger, slot, state, "
                    "outcome, reason, scope, inputs, session_key, counts, created_at, "
                    "finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (rid, a, "schedule", f"s{n}", "done", "ok", "", "{}", "{}", key, 1, 1.0, 2.0),
                )
                con.execute(
                    "INSERT INTO automation_origins (key, kind, automation_id, automation_name, "
                    "run_id, created_at) VALUES (?,?,?,?,?,?)",
                    (key, "session", a, "n", rid, 1.0),
                )
    legacy = [
        {
            "id": f"n{i}",
            "ts": float(i),
            "read": True,
            "title": "t",
            "session_id": f"claude-api:{aids[i % 100]}-{i % 50}",
            "engine": "claude-api",
            "action_id": "",
        }
        for i in range(notifications.NOTIFY_MAX)
    ]
    p = notifications._notifications_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(legacy))
    cold0 = time.thread_time()
    out = notifications.listing()["notifications"]  # cold
    cold = time.thread_time() - cold0
    assert len(out) == 200 and all(r["source"]["kind"] == "workflow" for r in out)
    assert {r["source"]["id"] for r in out} >= {wid}
    cpu, wall = [], []
    for _ in range(20):
        c0, w0 = time.thread_time(), time.perf_counter()
        notifications.listing()
        cpu.append(time.thread_time() - c0)
        wall.append(time.perf_counter() - w0)
    p95 = statistics.quantiles(cpu, n=20)[18]
    print(
        f"bell listing: cold {cold * 1000:.1f} ms CPU, p95 {p95 * 1000:.1f} ms CPU, "
        f"{statistics.quantiles(wall, n=20)[18] * 1000:.1f} ms wall, over {len(cpu)} reads"
    )
    assert cold < 0.3 and p95 < 0.3, f"cold {cold * 1000:.0f} ms, p95 {p95 * 1000:.0f} ms"


# ---- the store ----------------------------------------------------------------------------------


def test_a_schema_1_store_gains_the_notice_column_and_announces_nothing_old(tmp_path, monkeypatch):
    db = tmp_path / "old-workflows.db"
    monkeypatch.setenv("AGENT_SESSIONS_WORKFLOWS_DB", str(db))
    store.reset_schema_cache_for_test()
    con = sqlite3.connect(db)
    for stmt in store._SCHEMA.split(";"):
        if stmt.strip():
            con.execute(stmt)
    con.execute("INSERT INTO run_stops (run_id, workflow_id, at, detail) VALUES ('r0','w',5.0,'')")
    con.execute("PRAGMA user_version=1")
    con.commit()
    con.close()
    assert store.unnoticed_stops(now=10.0) == []  # the old stop is marked announced
    assert store.mark_stopped("r1", "w", "stopped after 30 minutes", now=11.0)
    assert [s["run_id"] for s in store.unnoticed_stops(now=12.0)] == ["r1"]
    assert store.mark_stop_noticed("r1") and not store.mark_stop_noticed("r1")
    con = sqlite3.connect(db)
    assert con.execute("PRAGMA user_version").fetchone()[0] == store.SCHEMA_VERSION >= 2
    con.close()
    store.reset_schema_cache_for_test()


# ---- review round 1 (#2632): one write for the replacement, a real bound on the mission read ----


@pytest.mark.anyio
async def test_two_runs_finishing_at_once_leave_exactly_one_finished_row(monkeypatch):
    """Adding and then clearing in two steps let two runs each clear the other's row and leave
    none. The replacement is one write, so there is nothing to interleave: a caller that listed
    the finished rows after its own add would be held here until the other one had done the same,
    which is the order that lost both rows."""
    out = await _install()
    wf = notify_source.workflow_of_automation(out["automation_id"])
    prefix = f"workflow:{out['id']}:finished:"
    both = threading.Barrier(2, timeout=3)
    real = notifications.actions_with_prefix

    def listed(asked, path=None):
        if asked == prefix:
            with contextlib.suppress(threading.BrokenBarrierError):
                both.wait()
        return real(asked, path)

    monkeypatch.setattr(notifications, "actions_with_prefix", listed)
    for i in range(5):
        runs = [f"{i:031x}a", f"{i:031x}b"]
        threads = [threading.Thread(target=notices.finished, args=(wf, r)) for r in runs]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        mine = [r["action_id"] for r in _rows() if r["action_id"].startswith(prefix)]
        assert len(mine) == 1 and mine[0].rsplit(":", 1)[1] in runs
    # One after the other keeps the later one, and the same run again writes nothing.
    assert notices.finished(wf, "c" * 32) is not None and notices.finished(wf, "c" * 32) is None
    assert [r["action_id"] for r in _rows()] == [prefix + "c" * 32]


def test_the_mission_read_never_waits_for_the_schema_lock_or_migrates(monkeypatch):
    """The real reader, a cold schema cache and the schema lock held by someone else: the lookup
    still answers inside its deadline, with the mission. `active_membership_rows` goes through
    `_ready`, which waits for that lock without a bound."""
    mission = missions.create_mission("Ship it", title="Ship the importer")
    missions.adopt(mission["id"], PLAIN)
    monkeypatch.setattr(missions, "membership_sources", REAL_MEMBERS)
    missions.reset_schema_cache_for_test()
    held, release = threading.Event(), threading.Event()

    def hold():
        with missions._schema_lock:
            held.set()
            release.wait(5)

    t = threading.Thread(target=hold)
    t.start()
    try:
        assert held.wait(2)
        t0 = time.monotonic()
        look = notify_source.Lookup([{"session_id": PLAIN, "action_id": ""}])
        took = time.monotonic() - t0
    finally:
        release.set()
        t.join(5)
    assert took < notify_source.DEADLINE_S
    assert look.resolve(session_id=PLAIN) == notify_source.named(
        "mission", mission["id"], "Ship the importer"
    )
    # Only the keys asked are read, a key no mission holds is simply absent, and nothing is made.
    assert REAL_MEMBERS([SESSION]) == {} and REAL_MEMBERS([]) == {}
    missing = missions._db_path().with_name("absent.db")
    assert REAL_MEMBERS([PLAIN], path=missing) == {} and not missing.exists()
    # A store without the tables (or not a database) is unknown, never an error.
    missing.write_bytes(b"this is not a database")
    assert REAL_MEMBERS([PLAIN], path=missing) is None


@pytest.mark.anyio
async def test_a_run_whose_agent_failed_is_announced_once_in_fixed_words(world):
    out = await _install()
    wf = store.get(out["id"])
    assert notices.failed(wf, "r9") is not None
    assert notices.failed(wf, "r9") is None  # the same run: once
    row = _row(f"workflow:{out['id']}:failed:")
    assert row["title"] == "Workflow run failed: Watch a price"
    assert row["reason"].startswith("Its agent stopped with an error before finishing")
    assert row["source"]["kind"] == "workflow"
    assert len(world["sent"]) == 1
