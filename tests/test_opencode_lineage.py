"""BattleLab's opencode lineage evidence (#2718): the plugin's install and removal, the registry
reader behind ``OpenCodeProvider.session_pids``, and attribution of an opencode child through it."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

from agent_sessions import lineage, lineage_attribution, opencode_lineage, start_evidence
from agent_sessions.engines.opencode import OpenCodeProvider
from agent_sessions.scanner import Session

SES_A = "ses_d7f08bc34ffeU1ZnORsC47oky8"
SES_B = "ses_d79f37541ffe0vVUplbfHiP2xR"


@pytest.fixture
def dirs(tmp_path, monkeypatch):
    plugin = tmp_path / "xdg" / "opencode" / "plugin"
    pids = tmp_path / "pids"
    monkeypatch.setenv("AGENT_SESSIONS_OPENCODE_PLUGIN_DIR", str(plugin))
    monkeypatch.setenv("AGENT_SESSIONS_OPENCODE_PIDS_DIR", str(pids))
    return plugin, pids


def _entry(pids: Path, pid: int, sid: str, started: str, *, age: float = 0.0, **extra) -> Path:
    pids.mkdir(parents=True, exist_ok=True)
    p = pids / f"{pid}.json"
    if "pid_" in extra:
        extra["pid"] = extra.pop("pid_")
    p.write_text(json.dumps({"v": 1, "pid": pid, "procStart": started, "sessionID": sid, **extra}))
    if age:
        t = time.time() - age
        os.utime(p, (t, t))
    return p


def _me() -> tuple[int, str]:
    pid = os.getpid()
    state, started = start_evidence.proc_start_state(pid)
    assert state == start_evidence.PROC_LIVE and started
    return pid, started


# --- the plugin file ----------------------------------------------------------------------------


def test_render_bakes_in_the_registry_path_as_json_and_starts_with_the_marker(tmp_path):
    weird = tmp_path / 'a "quoted" dir'
    text = opencode_lineage.render(weird)
    assert text.startswith(opencode_lineage.MARKER + "\n")
    assert f"const DIR = {json.dumps(str(weird))}" in text
    # The plugin records only these four fields, once, and never spawns or fetches.
    for banned in ("child_process", "fetch(", "Bun.spawn", "http"):
        assert banned not in text
    assert "if (recorded) return" in text and '"chat.message"' in text


def test_ensure_writes_once_and_rewrites_only_when_the_text_changes(dirs, monkeypatch):
    plugin, pids = dirs
    assert opencode_lineage.ensure_plugin() == "written"
    target = plugin / opencode_lineage.PLUGIN_NAME
    assert target.read_text() == opencode_lineage.render(pids)
    assert oct(target.stat().st_mode & 0o777) == "0o644"
    before = target.stat().st_ino
    assert opencode_lineage.ensure_plugin() == "current"
    assert target.stat().st_ino == before  # untouched, not rewritten
    monkeypatch.setenv("AGENT_SESSIONS_OPENCODE_PIDS_DIR", str(pids.parent / "elsewhere"))
    assert opencode_lineage.ensure_plugin() == "written"
    assert str(pids.parent / "elsewhere") in target.read_text()
    assert [p.name for p in plugin.iterdir()] == [opencode_lineage.PLUGIN_NAME]  # no temp left


def test_a_foreign_file_of_our_name_is_never_overwritten_or_removed(dirs):
    plugin, _ = dirs
    plugin.mkdir(parents=True)
    target = plugin / opencode_lineage.PLUGIN_NAME
    target.write_text("// the operator's own plugin\n")
    assert opencode_lineage.ensure_plugin() == "foreign"
    assert opencode_lineage.remove_plugin() == "foreign"
    assert target.read_text() == "// the operator's own plugin\n"


def test_a_symlink_at_our_name_is_foreign(dirs, tmp_path):
    plugin, _ = dirs
    plugin.mkdir(parents=True)
    real = tmp_path / "real.js"
    real.write_text(opencode_lineage.render(tmp_path))
    (plugin / opencode_lineage.PLUGIN_NAME).symlink_to(real)
    assert opencode_lineage.ensure_plugin() == "foreign"
    assert real.read_text() == opencode_lineage.render(tmp_path)


def test_opt_out_removes_our_plugin_and_our_entries_only(dirs):
    plugin, pids = dirs
    assert opencode_lineage.sync(True) == "written"
    other = plugin / "opencodeuler.ts"
    other.write_text("// someone else's")
    _entry(pids, 4242, SES_A, "1")
    (pids / "notes.txt").write_text("not ours")
    assert opencode_lineage.sync(False) == "removed"
    assert not (plugin / opencode_lineage.PLUGIN_NAME).exists()
    assert other.exists() and (pids / "notes.txt").exists()
    assert not (pids / "4242.json").exists()
    assert opencode_lineage.sync(False) == "absent"


def test_the_lineage_loop_installs_the_plugin_before_its_first_sweep(dirs, monkeypatch):
    import asyncio

    plugin, _ = dirs

    async def stop(_s):
        raise asyncio.CancelledError

    monkeypatch.setattr(lineage_attribution.asyncio, "sleep", stop)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(lineage_attribution.run())
    assert (plugin / opencode_lineage.PLUGIN_NAME).exists()


def test_the_lineage_loop_removes_the_plugin_when_attribution_is_off(dirs, monkeypatch):
    import asyncio

    plugin, _ = dirs
    opencode_lineage.ensure_plugin()
    monkeypatch.setenv("AGENT_SESSIONS_LINEAGE_ATTRIBUTION", "0")

    async def stop(_s):
        raise asyncio.CancelledError

    monkeypatch.setattr(lineage_attribution.asyncio, "sleep", stop)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(lineage_attribution.run())
    assert not (plugin / opencode_lineage.PLUGIN_NAME).exists()


# --- the registry ------------------------------------------------------------------------------


def test_a_live_entry_answers_its_pid_and_others_are_left_out(dirs):
    _, pids = dirs
    pid, started = _me()
    _entry(pids, pid, SES_A, started)
    assert opencode_lineage.session_pids([SES_A, SES_B]) == {SES_A: [pid]}
    assert OpenCodeProvider().session_pids([SES_A]) == {SES_A: [pid]}
    assert opencode_lineage.session_pids([SES_B]) == {}


def test_a_missing_registry_is_empty_and_an_unlistable_one_is_unknown(dirs):
    _, pids = dirs
    assert opencode_lineage.session_pids([SES_A]) == {}
    pids.write_text("a file, not a directory")
    assert opencode_lineage.session_pids([SES_A]) is None


def test_a_reused_pid_never_answers_and_its_entry_is_pruned(dirs):
    _, pids = dirs
    pid, started = _me()
    p = _entry(pids, pid, SES_A, str(int(started) + 1))
    assert opencode_lineage.session_pids([SES_A]) == {}
    assert not p.exists()


def test_a_dead_process_entry_is_pruned(dirs, monkeypatch):
    _, pids = dirs
    p = _entry(pids, 4_000_000, SES_A, "123")  # above any pid_max: never a live process
    assert opencode_lineage.session_pids([SES_A]) == {}
    assert not p.exists()


@pytest.mark.parametrize(
    "mutate",
    [
        {"pid_": 1},  # names another process than its file
        {"sessionID": "not-a-session"},
        {"sessionID": "ses_" + "a" * 65},
        {"procStart": 12},
        {"procStart": "12x"},
        {"v": 2},
    ],
)
def test_a_malformed_entry_never_answers_and_is_pruned_once_old(dirs, mutate):
    _, pids = dirs
    pid, started = _me()
    p = _entry(pids, pid, SES_A, started, **mutate)
    assert opencode_lineage.session_pids([SES_A, "not-a-session"]) == {}
    assert p.exists()  # young: it may still be someone's write in flight
    t = time.time() - 120
    os.utime(p, (t, t))
    assert opencode_lineage.session_pids([SES_A]) == {}
    assert not p.exists()


def test_an_oversized_or_non_regular_entry_never_answers(dirs, tmp_path):
    _, pids = dirs
    pid, started = _me()
    pids.mkdir(parents=True)
    big = pids / f"{pid}.json"
    big.write_text(
        json.dumps(
            {
                "v": 1,
                "pid": pid,
                "procStart": started,
                "sessionID": SES_A,
                "pad": "x" * opencode_lineage.MAX_ENTRY_BYTES,
            }
        )
    )
    assert opencode_lineage.session_pids([SES_A]) == {}
    big.unlink()
    real = tmp_path / "real.json"
    real.write_text(json.dumps({"v": 1, "pid": pid, "procStart": started, "sessionID": SES_A}))
    (pids / f"{pid}.json").symlink_to(real)
    assert opencode_lineage.session_pids([SES_A]) == {}
    os.mkfifo(pids / "77.json")  # a FIFO must not block the read
    assert opencode_lineage.session_pids([SES_A]) == {}


def test_an_unreadable_wanted_process_makes_the_answer_unknown_and_keeps_the_entry(
    dirs, monkeypatch
):
    _, pids = dirs
    pid, started = _me()
    p = _entry(pids, pid, SES_A, started)
    monkeypatch.setattr(
        start_evidence, "proc_start_state", lambda _p: (start_evidence.PROC_UNREADABLE, None)
    )
    assert opencode_lineage.session_pids([SES_A]) is None
    assert p.exists()
    # Unwanted: an unreadable process of another session does not block this answer.
    assert opencode_lineage.session_pids([SES_B]) == {}


def _fake_proc(monkeypatch, live: set[int]):
    """`/proc` for a crowd of pids: each call still does one real `/proc` read (the cost), then
    answers LIVE with start "1" for ``live`` and GONE for the rest."""
    real = start_evidence.proc_start_state
    me = os.getpid()

    def fake(pid):
        real(me)
        return (start_evidence.PROC_LIVE, "1") if pid in live else (start_evidence.PROC_GONE, None)

    monkeypatch.setattr(start_evidence, "proc_start_state", fake)


def _crowd(pids: Path, live: int, stale: int) -> set[int]:
    pids.mkdir(parents=True, exist_ok=True)
    live_pids = set(range(100_000, 100_000 + live))
    for pid in [*live_pids, *range(200_000, 200_000 + stale)]:
        (pids / f"{pid}.json").write_text(
            json.dumps({"v": 1, "pid": pid, "procStart": "1", "sessionID": f"ses_x{pid}"})
        )
    return live_pids


def test_the_whole_call_stays_within_its_budget_at_the_envelope(dirs, monkeypatch):
    _, pids = dirs
    live = _crowd(pids, 2000, 5000)
    _fake_proc(monkeypatch, live)
    # The bound is on the call's own work (MAX_SCAN names read, validated and pruned), so it is
    # measured in this process's CPU time: on a shared, overloaded runner the wall clock also
    # counts the time spent waiting for a core, which failed this test at 2.0-2.6 s (#2819).
    # The call itself costs about 1.9 s of CPU on an idle agent host and 2.6 s on a busy runner,
    # so the bound leaves headroom: what it must catch is unbounded or quadratic work over
    # MAX_SCAN entries, which is far past 6 s.
    t0 = time.process_time()
    got = opencode_lineage.session_pids(["ses_x100000", "ses_x100001"])
    took = time.process_time() - t0
    assert got == {"ses_x100000": [100000], "ses_x100001": [100001]}
    assert len(os.listdir(pids)) == 2000  # every stale entry pruned in that one call
    assert took <= 6.0, f"registry read took {took:.2f}s of CPU"


def test_an_oversized_registry_answers_unknown_until_bounded_pruning_drains_it(dirs, monkeypatch):
    _, pids = dirs
    live = _crowd(pids, 1500, 12_000)
    _fake_proc(monkeypatch, live)
    rounds = 0
    while (got := opencode_lineage.session_pids(["ses_x100000"])) is None:
        rounds += 1
        assert rounds < 5
    assert rounds >= 1  # it did not pretend to have read everything on the first pass
    assert got == {"ses_x100000": [100000]}
    assert len(os.listdir(pids)) == 1500


def test_more_live_entries_than_the_envelope_is_unknown(dirs, monkeypatch):
    _, pids = dirs
    live = _crowd(pids, opencode_lineage.MAX_LIVE + 1, 0)
    _fake_proc(monkeypatch, live)
    assert opencode_lineage.session_pids(["ses_x100000"]) is None


def test_a_dead_writers_temp_file_is_pruned_once_old(dirs):
    _, pids = dirs
    pids.mkdir(parents=True)
    tmp = pids / ".4242.tmp"
    tmp.write_text("{")
    assert opencode_lineage.session_pids([SES_A]) == {}
    assert tmp.exists()
    t = time.time() - 120
    os.utime(tmp, (t, t))
    opencode_lineage.session_pids([SES_A])
    assert not tmp.exists()


# --- attribution through the hook --------------------------------------------------------------

PARENT = "codex-api:b06c770e-d3cb-4620-8fab-ac527cdce472"


def _walk(monkeypatch, *, child_mtime: float):
    child = Session(
        engine="opencode",
        uuid=SES_A,
        cwd="/home/u/w",
        last_mtime=child_mtime,
        first_user_message="BattleLab #2683 · perf-hq-input",
        archived=False,
    )
    parent = Session(
        engine="codex-api",
        uuid=PARENT.split(":", 1)[1],
        cwd="/home/u/w",
        last_mtime=child_mtime,
        first_user_message="implement the performance improvements",
        archived=False,
    )
    monkeypatch.setattr(lineage_attribution.engines, "scan_all_cached", lambda: [child, parent])


def test_an_opencode_child_in_its_parents_unit_is_linked_without_any_environment(dirs, monkeypatch):
    """The cgroup alone proves it: the parent scrubbed `BATTLELAB_SESSION` (the 2026-12-16
    workers did) and the child sits in the parent's bound unit."""
    _, pids = dirs
    pid, started = _me()
    _entry(pids, pid, SES_A, started)
    lineage.bind_scope("battlelab-native-test.service", PARENT)
    monkeypatch.setattr(lineage_attribution, "_unit_of", lambda p: "battlelab-native-test.service")
    monkeypatch.setattr(lineage_attribution, "_env_value", lambda p: None)
    _walk(monkeypatch, child_mtime=time.time())
    lineage_attribution.sweep()
    link = lineage.read_checked()["links"][f"opencode:{SES_A}"]
    assert link["parent"] == PARENT and link["source"] == "process"


def test_an_unavailable_opencode_record_is_reopened_and_a_finished_one_settles(dirs, monkeypatch):
    lineage.record_attribution(f"opencode:{SES_A}", "unavailable")
    _walk(monkeypatch, child_mtime=time.time() - 3600)
    lineage_attribution.sweep()
    assert lineage.read_checked()["attribution"][f"opencode:{SES_A}"]["state"] == "none-final"


def test_an_unreadable_process_with_an_old_transcript_is_retried_then_linked(dirs, monkeypatch):
    _, pids = dirs
    pid, started = _me()
    _entry(pids, pid, SES_A, started)
    lineage.bind_scope("battlelab-native-test.service", PARENT)
    monkeypatch.setattr(lineage_attribution, "_unit_of", lambda p: "battlelab-native-test.service")
    monkeypatch.setattr(lineage_attribution, "_env_value", lambda p: None)
    _walk(monkeypatch, child_mtime=time.time() - 3600)  # idle for an hour: "stale" if absent
    real = start_evidence.proc_start_state
    monkeypatch.setattr(
        start_evidence, "proc_start_state", lambda _p: (start_evidence.PROC_UNREADABLE, None)
    )
    t0 = time.time()
    lineage_attribution.sweep(now=t0)
    rec = lineage.read_checked()["attribution"][f"opencode:{SES_A}"]
    assert rec["state"] == "unknown"  # never none-final at once
    monkeypatch.setattr(start_evidence, "proc_start_state", real)
    lineage_attribution.sweep(now=rec["next_at"] + 1)
    assert lineage.read_checked()["links"][f"opencode:{SES_A}"]["parent"] == PARENT


def test_continued_unknown_evidence_settles_on_the_existing_budget(dirs, monkeypatch):
    _, pids = dirs
    pid, started = _me()
    _entry(pids, pid, SES_A, started)
    _walk(monkeypatch, child_mtime=time.time() - 3600)
    monkeypatch.setattr(
        start_evidence, "proc_start_state", lambda _p: (start_evidence.PROC_UNREADABLE, None)
    )
    ts = time.time()
    for _ in range(lineage.MAX_TRIES):
        lineage_attribution.sweep(now=ts)
        rec = lineage.read_checked()["attribution"][f"opencode:{SES_A}"]
        ts = rec["next_at"] + 1
    assert rec["state"] == "none-final"


def test_never_tried_keys_are_attributed_before_a_backlog(dirs, monkeypatch):
    backlog = [
        Session(
            engine="opencode",
            uuid=f"ses_old{i:05d}",
            cwd="/w",
            last_mtime=time.time(),
            first_user_message="",
            archived=False,
        )
        for i in range(lineage_attribution.BATCH)
    ]
    for s in backlog:
        lineage.record_attribution(f"opencode:{s.uuid}", "unavailable")
    new = Session(
        engine="opencode",
        uuid=SES_A,
        cwd="/w",
        last_mtime=time.time(),
        first_user_message="",
        archived=False,
    )
    monkeypatch.setattr(lineage_attribution.engines, "scan_all_cached", lambda: [*backlog, new])
    seen: list[list[str]] = []
    monkeypatch.setattr(opencode_lineage, "session_pids", lambda ids: seen.append(list(ids)) or {})
    lineage_attribution.sweep()
    assert SES_A in seen[0]
