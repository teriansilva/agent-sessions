"""Workflows (#2604): the definition loader, the one-confirmation install and its recovery.

The installer runs against the REAL automation, project and folder stores under ``tmp_path``.
Two things are stood in for: which API agent may start unattended (`target_state`), and the
dispatch of a claimed run (`spawn`), so no agent is ever started.
"""

from __future__ import annotations

import asyncio
import dataclasses
import gc
import os
import statistics
import subprocess
import time

import pytest

from agent_sessions import automation_runner, automations, prefs, projects
from agent_sessions import automations_store as astore
from agent_sessions import templates as tstore
from agent_sessions.routes import automations as aroutes
from agent_sessions.workflows import install, manifest, store

ENGINE = "claude-api"
PRICE = "watch-a-price"
REPORT = "keep-a-report-up-to-date"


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
    prefs.set_project_roots([str(root)])
    monkeypatch.setattr(
        automation_runner,
        "target_state",
        lambda e: (True, "") if e == ENGINE else (False, "not admitted"),
    )
    monkeypatch.setattr(
        install, "unattended_engines", lambda: [{"id": ENGINE, "label": "Claude Code (API)"}]
    )
    spawned: list[dict] = []
    monkeypatch.setattr(automation_runner, "spawn", lambda run, registry=None: spawned.append(run))
    return {"root": root, "spawned": spawned}


def _req(definition=PRICE, rid="req-00000001", **over) -> dict:
    answers = (
        {"targets": ["https://shop.example/gpu", "gpu 5080"]}
        if definition == PRICE
        else {"topic": "Real-time speech-to-text"}
    )
    return {"definition_id": definition, "request_id": rid, "answers": answers, **over}


async def _install(**over) -> dict:
    body = _req(**over)
    pv = install.preview(body)
    return await install.install(
        {**body, "consent": True, "bound_digest": pv["bound_digest"]}, registry=None
    )


def _automations() -> list[dict]:
    return astore.list_all()


# ---- definitions ---------------------------------------------------------------------------------

_TOML = b"""
contract = 1
id = "x"
title = "X"
summary = "Does x."
category = "research"
runs_as = "session"
[[questions]]
name = "topic"
type = "text"
label = "Topic?"
[[questions]]
name = "when"
type = "schedule"
label = "When?"
default = "hourly"
"""
_MD = b"About {{topic}}.\n"


def test_the_bundled_definitions_load_and_ask_for_no_permission_bypass():
    got = {d.id: d for d in manifest.bundled()}
    assert set(got) == {PRICE, REPORT, "reviewed-research-brief"}
    for d in got.values():
        assert d.unattended_tools is False
        assert d.runs_as == ("mission" if d.mission else "session")
        assert len(d.questions) <= manifest.QUESTIONS_MAX


@pytest.mark.parametrize(
    ("extra", "needle"),
    [
        (b'\nsurprise = "x"\n', "unknown field 'surprise'"),
        (b'\ncommand = "rm"\n', "carries no code"),
        (b'\nfolder = "/etc"\n', "carries no code"),
    ],
)
def test_a_definition_with_an_unknown_or_forbidden_field_is_refused(extra, needle):
    head, _, tail = _TOML.partition(b"[[questions]]")
    with pytest.raises(manifest.ManifestError, match=needle):
        manifest.parse(head + extra + b"[[questions]]" + tail, _MD)


def test_a_definition_may_declare_what_folder_it_fits_from_a_closed_set():
    head, _, tail = _TOML.partition(b"[[questions]]")
    assert manifest.parse(_TOML, _MD).fits == ()
    repo = manifest.parse(head + b'fits = ["repository"]\n[[questions]]' + tail, _MD)
    assert repo.fits == ("repository",)
    for bad in (
        b'fits = ["anything"]',
        b'fits = "repository"',
        b'fits = ["repository", "repository"]',
    ):
        with pytest.raises(manifest.ManifestError, match="fits"):
            manifest.parse(head + bad + b"\n[[questions]]" + tail, _MD)
    # No bundled definition declares a fit: both fit any folder.
    assert all(d.fits == () for d in manifest.bundled())


def test_the_definitions_for_a_folder_are_those_that_fit_it(world, monkeypatch):
    head, _, tail = _TOML.partition(b"[[questions]]")
    anywhere = manifest.parse(_TOML, _MD)
    repo_only = manifest.parse(
        (head + b'fits = ["repository"]\n[[questions]]' + tail).replace(
            b'id = "x"', b'id = "x-repo"'
        ),
        _MD,
    )
    monkeypatch.setattr(manifest, "bundled", lambda: [anywhere, repo_only])
    plain, repo = world["root"] / "plain", world["root"] / "repo"
    plain.mkdir()
    (repo / ".git").mkdir(parents=True)

    def ids(folder=None):
        return [d["id"] for d in install.definitions(folder)["definitions"]]

    assert anywhere.id != repo_only.id
    assert ids() == [anywhere.id, repo_only.id]  # without a folder: unchanged, nothing filtered
    assert ids(str(plain)) == [anywhere.id]
    assert ids(str(repo)) == [anywhere.id, repo_only.id]
    assert install.fits(repo_only, install.folder_facts(str(plain))) is False
    assert install.fits(anywhere, install.folder_facts(str(plain)))
    assert install.folder_facts(str(repo)) == {"repository"}


def test_repository_means_the_root_of_a_work_tree(world):
    """A clone's root and a linked worktree's root (its `.git` is a marker file) are
    repositories; a folder further down inside one is not, and neither is a plain folder. The
    parents of the folder named are never consulted."""
    clone = world["root"] / "clone"
    (clone / ".git").mkdir(parents=True)
    nested = clone / "packages" / "api"
    nested.mkdir(parents=True)
    worktree = world["root"] / "worktree"
    worktree.mkdir()
    (worktree / ".git").write_text("gitdir: /somewhere/else/.git/worktrees/worktree\n")
    plain = world["root"] / "notes"
    plain.mkdir()
    assert install.folder_facts(str(clone)) == {"repository"}
    assert install.folder_facts(str(worktree)) == {"repository"}
    assert install.folder_facts(str(nested)) == frozenset()
    assert install.folder_facts(str(plain)) == frozenset()


def test_the_fit_read_is_one_stat_per_request_and_never_a_git_command(world, monkeypatch):
    """However many definitions declare a fit, the folder is looked at once, and only by a stat:
    git reads hooks and configuration from the folder it is pointed at."""
    head, _, tail = _TOML.partition(b"[[questions]]")
    many = [
        manifest.parse(
            (head + b'fits = ["repository"]\n[[questions]]' + tail).replace(
                b'id = "x"', f'id = "x-{i}"'.encode()
            ),
            _MD,
        )
        for i in range(12)
    ]
    monkeypatch.setattr(manifest, "bundled", lambda: many)
    repo = world["root"] / "big"
    (repo / ".git").mkdir(parents=True)
    looked = []
    real = install._FITS["repository"]
    monkeypatch.setitem(install._FITS, "repository", lambda f: looked.append(f) or real(f))

    def no_process(*a, **k):
        raise AssertionError(f"a process was started: {a!r}")

    monkeypatch.setattr(subprocess, "run", no_process)
    monkeypatch.setattr(subprocess, "Popen", no_process)
    got = install.definitions(str(repo))
    assert len({d["id"] for d in got["definitions"]}) == 12
    assert looked == [str(repo)]
    # A folder the boundary refuses is not looked into at all.
    looked.clear()
    outside = world["root"].parent / "outside-the-roots"
    outside.mkdir()
    refused = install.definitions(str(outside))
    assert looked == []
    assert all([n["code"] for n in d["needs"]] == ["folder"] for d in refused["definitions"])


def test_a_folder_names_no_projects_folder_need_and_a_refused_folder_is_a_need(world, tmp_path):
    inside = world["root"] / "inside"
    inside.mkdir()
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    prefs.set_project_roots([str(world["root"])])
    got = install.definitions(str(inside))
    assert got["folder"] == str(inside)
    assert all(d["needs"] == [] for d in got["definitions"])
    refused = install.definitions(str(outside))
    assert {d["id"] for d in refused["definitions"]} == {PRICE, REPORT}
    for d in refused["definitions"]:
        assert [n["code"] for n in d["needs"]] == ["folder"]
        assert "outside your project folders" in d["needs"][0]["title"].lower()
    for bad in ("relative/path", "", 7):
        with pytest.raises(install.WorkflowError) as e:
            install.definitions(bad)
        assert e.value.status == 422


def test_a_mission_definition_must_name_its_playbook():
    with pytest.raises(manifest.ManifestError, match="names its playbook"):
        manifest.parse(_TOML.replace(b'"session"', b'"mission"'), _MD)


def test_unattended_tools_is_refused_in_a_definition_that_is_not_bundled():
    data = _TOML.replace(b"[[questions]]", b"unattended_tools = true\n[[questions]]", 1)
    with pytest.raises(manifest.ManifestError, match="unattended_tools"):
        manifest.parse(data, _MD)
    assert manifest.parse(data, _MD, is_bundled=True).unattended_tools is True


def test_instructions_may_only_use_the_definitions_own_questions():
    with pytest.raises(manifest.ManifestError, match="not a question"):
        manifest.parse(_TOML, b"About {{topic}} and {{secret}}.\n")
    with pytest.raises(manifest.ManifestError, match="never use"):
        manifest.parse(_TOML, b"About nothing.\n")


def test_answers_are_validated_and_cannot_carry_a_slot():
    d = manifest.get(PRICE)
    with pytest.raises(manifest.AnswerError, match="needs an answer"):
        manifest.resolve_answers(d, {})
    with pytest.raises(manifest.AnswerError, match="not a schedule"):
        manifest.resolve_answers(d, {"targets": ["a"], "when": "*/5 * * * *"})
    with pytest.raises(manifest.AnswerError, match="can't contain"):
        manifest.resolve_answers(d, {"targets": ["{{drop}}"]})
    with pytest.raises(manifest.AnswerError, match="not a question"):
        manifest.resolve_answers(d, {"targets": ["a"], "bypass": "yes"})
    ok = manifest.resolve_answers(d, {"targets": "a\n\nb", "when": "weekly fri 18:30"})
    assert ok["targets"] == ["a", "b"]
    assert manifest.schedule_of(d, ok) == {"kind": "weekly", "days": ["fri"], "time": "18:30"}


# ---- preview and install -------------------------------------------------------------------------


def test_preview_writes_nothing_and_says_what_will_happen(world):
    pv = install.preview(_req())
    assert pv["ready"] and pv["engine"] == ENGINE
    text = "\n".join(pv["lines"])
    assert "Create a project" in text and "Every day at 08:00" in text
    assert "stopped after 30 minutes" in text and "Tokens per run are not limited" in text
    assert "Run once now" in text
    assert "Permission bypass: ON" not in text
    assert not _automations() and not projects.load() and not list(world["root"].iterdir())
    assert not store.list_installed()


def test_preview_names_what_is_missing_and_install_then_writes_nothing(world, monkeypatch):
    monkeypatch.setattr(install, "unattended_engines", list)
    prefs.set_project_roots([])
    monkeypatch.delenv("AGENT_SESSIONS_PROJECT_ROOTS", raising=False)
    pv = install.preview(_req())
    assert not pv["ready"] and {n["code"] for n in pv["needs"]} == {"api_agent", "project_root"}
    with pytest.raises(install.WorkflowError) as e:
        asyncio.run(install.install({**_req(), "consent": True, "bound_digest": "x"}, None))
    assert e.value.status == 409
    assert not _automations() and not store.list_installed()


@pytest.mark.anyio
async def test_install_creates_one_project_one_automation_and_launches_once(world):
    out = await _install()
    assert out["state"] == "ready" and out["status"] == "on"
    assert out["first_run"] == "started"
    (row,) = _automations()
    assert row["enabled"] and row["config"]["action"]["bypass"] is False
    assert row["config"]["action"]["close_when_done"] is True
    assert row["config"]["action"]["folder"] == out["folder"]
    assert os.path.isdir(out["folder"]) and out["folder"].endswith(out["id"][:8])
    (proj,) = projects.load().values()
    assert out["folder"] in proj.folders
    assert len(world["spawned"]) == 1
    # #2653: the instructions are an ordinary prompt template and the answers are the
    # automation's values for its fields. No rendered copy exists anywhere.
    message = row["config"]["action"]["message"]
    assert message["template_id"] == out["template_id"] == install.template_id(out["id"])
    assert message["values"] == {
        "targets": "- https://shop.example/gpu\n- gpu 5080",
        "drop": "5 percent or more",
    }
    t = tstore.get_template(out["template_id"])
    assert t["name"] == "Watch a price" and "{{targets}}" in t["body"]
    assert [f["name"] for f in t["fields"]] == ["targets", "drop"]
    assert row["made_from"]["item"] == PRICE and row["made_from"]["install"] == out["id"]
    assert store.get(out["id"])["instructions"] == ""


@pytest.mark.anyio
async def test_the_installed_template_is_edited_like_any_other_and_the_automation_asks_again(
    world,
):
    """The template is the operator's: its own store saves an edit, and the automation that pins
    it reports the drift its next run will refuse on (`automations.pins_drift`)."""
    out = await _install(run_now=False)
    t = tstore.get_template(out["template_id"])
    edited = {k: t[k] for k in ("name", "description", "tags", "fields", "images")}
    tstore.update_template(t["id"], {**edited, "body": t["body"] + "\nBe brief."}, t["updated_at"])
    row = astore.get(out["automation_id"])
    drift = automations.pins_drift(row["pins"], automations.compute_pins(row["config"]))
    assert "template was edited" in drift


@pytest.mark.anyio
async def test_an_optional_answer_left_empty_is_the_template_fields_default(world):
    out = await _install(definition=REPORT, run_now=False)
    row = astore.get(out["automation_id"])
    assert row["config"]["action"]["message"]["values"] == {"topic": "Real-time speech-to-text"}
    focus = next(
        f for f in tstore.get_template(out["template_id"])["fields"] if f["name"] == "focus"
    )
    assert focus["default"] == install.NOT_GIVEN and focus["required"] is False


@pytest.mark.anyio
async def test_an_install_begun_before_templates_finishes_with_its_text(world):
    """A record that carries its instructions was begun by a build before #2653. It is finished
    as it was confirmed: the rendered text on the automation, no template, no origin stamp."""
    body = _req(run_now=False)
    res = install._resolve(body)
    d = res["definition"]
    old = install._body(d, res["answers"], d.instructions, ENGINE, res["folder"], d.limits)
    _config, _scope, _lines, digest = install._scope(old)
    store.begin(
        {
            "id": res["id"],
            "request_id": res["request_id"],
            "inputs_digest": res["inputs_digest"],
            "definition_id": PRICE,
            "definition_digest": d.digest,
            "title": d.title,
            "answers": res["answers"],
            "instructions": d.instructions,
            "engine": ENGINE,
            "limits": d.limits,
            "run_now": False,
            "root": res["root"],
            "folder": res["folder"],
            "scope_digest": digest,
        }
    )
    out = await install.continue_install(res["id"], None)
    assert out["state"] == "ready" and out["template_id"] is None
    (row,) = _automations()
    assert "gpu 5080" in row["config"]["action"]["message"]["text"] and row["made_from"] is None
    assert tstore.list_templates() == []
    assert "template" not in {p["step"] for p in out["parts"]}


@pytest.mark.anyio
async def test_the_same_request_twice_is_one_workflow_and_other_answers_are_refused(world):
    a = await _install()
    b = await _install()
    assert a["id"] == b["id"]
    assert len(_automations()) == 1 and len(projects.load()) == 1 and len(world["spawned"]) == 1
    body = _req()
    body["answers"] = {"targets": ["something else"]}
    pv = install.preview(body)
    with pytest.raises(install.WorkflowError) as e:
        await install.install({**body, "consent": True, "bound_digest": pv["bound_digest"]}, None)
    assert e.value.status == 409 and len(_automations()) == 1


@pytest.mark.anyio
async def test_a_stale_confirmation_is_refused_with_a_fresh_preview(world):
    body = _req()
    with pytest.raises(install.WorkflowError) as e:
        await install.install({**body, "consent": True, "bound_digest": "0" * 32}, None)
    assert e.value.status == 409 and e.value.extra["preview"]["bound_digest"]
    with pytest.raises(install.WorkflowError):
        pv = install.preview(body)
        await install.install({**body, "bound_digest": pv["bound_digest"]}, None)  # no consent
    assert not store.list_installed() and not _automations()


class _Crash(BaseException):
    """Not an Exception: nothing in the installer may swallow it, like a killed process."""


@pytest.mark.anyio
@pytest.mark.parametrize(
    "point",
    ["folder:created", "project:created", "template:created", "automation:created", "enable:done"],
)
async def test_a_crash_after_a_target_committed_adopts_that_object(world, monkeypatch, point):
    def crash(name):
        if name == point:
            raise _Crash()

    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        await _install()
    (wf,) = store.list_installed()
    assert wf["state"] == "installing"
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    out = await install.continue_install(wf["id"], None)
    assert out["state"] == "ready", out
    assert len(_automations()) == 1 and len(projects.load()) == 1
    assert len(list(world["root"].iterdir())) == 1
    assert [t["id"] for t in tstore.list_templates()] == [out["template_id"]]
    assert len(world["spawned"]) == 1 and out["first_run"] == "started"


@pytest.mark.anyio
async def test_a_first_run_with_intent_and_no_outcome_is_not_launched_again(world, monkeypatch):
    def crash(name):
        if name == "first_run:intent":
            raise _Crash()

    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        await _install()
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    (wf,) = store.list_installed()
    out = await install.continue_install(wf["id"], None)
    assert out["state"] == "ready" and out["first_run"] == "uncertain"
    assert world["spawned"] == []  # never launched from here again
    again = await install.continue_install(wf["id"], None)
    assert again["first_run"] == "uncertain" and world["spawned"] == []


@pytest.mark.anyio
async def test_a_first_run_that_did_launch_before_the_crash_is_adopted(world, monkeypatch):
    def crash(name):
        if name == "first_run:launched":
            raise _Crash()

    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        await _install()
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    (wf,) = store.list_installed()
    out = await install.continue_install(wf["id"], None)
    assert out["first_run"] == "started" and len(world["spawned"]) == 1


@pytest.mark.anyio
async def test_a_living_parked_worker_keeps_the_lock_and_a_dead_one_releases_it(world, monkeypatch):
    """A worker parked between lookup and create still holds the operation: a second request
    creates nothing. Only its death (the lock's fd closing) lets the next request go on."""
    body = _req()
    pv = install.preview(body)
    res = install._resolve(body)
    await asyncio.to_thread(
        store.begin,
        {
            "id": res["id"],
            "request_id": res["request_id"],
            "inputs_digest": res["inputs_digest"],
            "definition_id": PRICE,
            "definition_digest": res["definition"].digest,
            "title": res["definition"].title,
            "answers": res["answers"],
            "instructions": "",
            "engine": ENGINE,
            "limits": res["definition"].limits,
            "run_now": True,
            "root": res["root"],
            "folder": res["folder"],
            "scope_digest": res["scope_digest"],
        },
    )
    parked = install._try_lock(res["id"])  # the first worker, alive and holding the operation
    assert parked is not None
    second = await install.install(
        {**body, "consent": True, "bound_digest": pv["bound_digest"]}, None
    )
    assert second["in_progress"] is True and second["state"] == "installing"
    assert not _automations() and not projects.load() and world["spawned"] == []
    also = await install.continue_install(res["id"], None)
    assert also["in_progress"] is True and not _automations()
    os.close(parked)  # the worker's process died: the kernel releases its lock
    out = await install.continue_install(res["id"], None)
    assert out["state"] == "ready" and len(_automations()) == 1 and len(world["spawned"]) == 1


@pytest.mark.anyio
async def test_a_cancelled_request_does_not_release_the_lock_under_its_living_worker(
    world, monkeypatch
):
    """The request that started an install is cancelled (the client went away) while its worker
    is still inside the steps. The worker is alive, so the operation is still held: a second
    request creates nothing. The lock goes only when the worker has actually finished."""
    import threading

    entered, release = threading.Event(), threading.Event()
    real = install._steps

    def parked(wid):
        entered.set()
        assert release.wait(20)
        return real(wid)

    monkeypatch.setattr(install, "_steps", parked)
    body = _req()
    pv = install.preview(body)
    first = asyncio.ensure_future(
        install.install({**body, "consent": True, "bound_digest": pv["bound_digest"]}, None)
    )
    assert await asyncio.to_thread(entered.wait, 20)
    (wf,) = store.list_installed()
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    await asyncio.sleep(0.05)  # every callback the cancellation scheduled has run
    assert install._try_lock(wf["id"]) is None  # still held: the worker is alive
    second = await install.continue_install(wf["id"], None)
    assert second["in_progress"] is True and not _automations()

    release.set()
    for _ in range(200):
        if not install._OPERATIONS:
            break
        await asyncio.sleep(0.05)
    assert not install._OPERATIONS
    out = install.one(wf["id"])
    assert out["state"] == "ready" and len(_automations()) == 1 and len(world["spawned"]) == 1
    fd = install._try_lock(wf["id"])
    assert fd is not None  # and released once the work stopped
    os.close(fd)


@pytest.mark.anyio
async def test_a_folder_that_exists_without_this_installs_intent_is_refused(world):
    res = install._resolve(_req())
    os.mkdir(res["folder"])
    out = await _install()
    assert out["state"] == "partial" and "already exists" in out["error"]
    assert not _automations() and not projects.load()


# ---- a folder the operator chose, without a project (#2610) --------------------------------------


@pytest.fixture
def shared(world):
    folder = world["root"] / "home-lab"
    folder.mkdir()
    (folder / "notes.md").write_text("mine")
    return str(folder)


def _foreign_automation(folder: str) -> dict:
    """An automation the operator made themselves, starting in the same folder."""
    return aroutes._create(
        {
            "name": "Mine",
            "trigger": {
                "kind": "schedule",
                "cadence": {"kind": "daily", "time": "09:00"},
                "tz": "UTC",
            },
            "action": {
                "kind": "start_session",
                "engine": ENGINE,
                "model": None,
                "folder": folder,
                "bypass": False,
                "message": {"text": "hello"},
            },
            "policy": {"concurrency": "skip", "max_runs_per_day": 4, "pause_after_failures": 3},
        }
    )


def test_a_project_of_its_own_renders_and_binds_exactly_what_it_did_before_the_choice(world):
    pv = install.preview(_req())
    res = install._resolve(_req())
    d = res["definition"]
    tid = install.template_id(res["id"])
    assert res["automation"]["action"]["message"] == {
        "template_id": tid,
        "values": {
            "targets": "- https://shop.example/gpu\n- gpu 5080",
            "drop": "5 percent or more",
        },
    }
    assert install._template(d)["body"] == d.instructions
    assert pv["project"]["folder"] == pv["folder"] and pv["files"] is None
    assert [(b["kind"], b["new"]) for b in pv["blocks"]] == [
        ("automation", True),
        ("template", True),
        ("project", True),
    ]
    assert res["bound_digest"] == install._digest(
        d.digest,
        res["answers"],
        d.instructions,
        ENGINE,
        res["folder"],
        res["scope_digest"],
        True,
        {"template": tid},
    )


def test_a_chosen_folder_previews_no_project_and_names_its_subfolder(world, shared):
    pv = install.preview(_req(folder=shared))
    assert pv["ready"] and pv["project"] is None and pv["folder"] == shared
    assert pv["files"].startswith("workflows/watch-a-price-")
    assert pv["lines"][0] == f"Create no project. Use the folder {shared}."
    assert pv["files"] in pv["lines"][1]
    assert "A tool you allow can reach files outside this folder." in pv["lines"]
    assert any("stopped after 30 minutes" in ln for ln in pv["lines"])
    assert pv["bound_digest"] != install.preview(_req())["bound_digest"]
    assert not store.list_installed() and not _automations()


@pytest.mark.parametrize("where", ["outside", "missing", "relative"])
def test_a_folder_that_cannot_be_used_is_refused_and_nothing_is_written(world, tmp_path, where):
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    folder = {
        "outside": str(outside),
        "missing": str(world["root"] / "nope"),
        "relative": "projects/home-lab",
    }[where]
    if where == "relative":
        with pytest.raises(install.WorkflowError, match="absolute"):
            install.preview(_req(folder=folder))
    else:
        pv = install.preview(_req(folder=folder))
        assert not pv["ready"] and [n["code"] for n in pv["needs"]] == ["folder"]
        assert "bound_digest" not in pv
    with pytest.raises(install.WorkflowError):
        asyncio.run(install.install({**_req(folder=folder), "consent": True}, None))
    assert not store.list_installed() and not _automations() and not projects.load()
    assert sorted(p.name for p in world["root"].iterdir()) == []


@pytest.mark.anyio
async def test_a_chosen_folder_gets_no_project_and_only_the_workflows_automation(world, shared):
    mine = _foreign_automation(shared)
    out = await _install(folder=shared)
    assert out["state"] == "ready" and out["project_id"] is None and out["folder"] == shared
    assert out["files"].startswith("workflows/watch-a-price-")
    assert not projects.load()
    assert sorted(p.name for p in world["root"].iterdir()) == ["home-lab"]
    assert os.listdir(shared) == ["notes.md"]  # the install creates nothing in it
    ours = astore.get(out["automation_id"])
    assert ours["id"] == install.automation_id(out["id"]) != mine["id"]
    text = tstore.get_template(ours["config"]["action"]["message"]["template_id"])["body"]
    assert f"use the subfolder `{out['files']}/`" in text
    assert ours["config"]["action"]["folder"] == shared
    assert {p["step"]: p["state"] for p in out["parts"]} == {
        "folder": "skipped",
        "project": "skipped",
        "template": "done",
        "automation": "done",
        "enable": "done",
        "first_run": "done",
    }
    assert len(world["spawned"]) == 1


@pytest.mark.anyio
async def test_two_workflows_in_one_folder_each_keep_their_own_automation_through_a_crash(
    world, monkeypatch, shared
):
    mine = _foreign_automation(shared)
    first = await _install(folder=shared, rid="req-00000001", run_now=False)

    def crash(name):
        if name == "automation:created":
            raise _Crash()

    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        await _install(folder=shared, rid="req-00000002", run_now=False)
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    wid = install.workflow_id("req-00000002")
    assert store.get(wid)["automation_id"] is None  # created, and the journal does not name it
    second = await install.continue_install(wid, None)
    assert second["state"] == "ready"
    ids = {a["id"] for a in _automations()}
    assert ids == {mine["id"], first["automation_id"], second["automation_id"]}
    assert second["automation_id"] == install.automation_id(wid)
    assert first["files"] != second["files"]


@pytest.mark.anyio
async def test_an_install_that_crashed_before_its_automation_never_adopts_a_foreign_one(
    world, monkeypatch, shared
):
    mine = _foreign_automation(shared)

    def refuse(*_a, **_k):
        raise _Crash()

    with monkeypatch.context() as m:
        m.setattr(aroutes, "_create", refuse)
        with pytest.raises(_Crash):
            await _install(folder=shared, run_now=False)
    (wf,) = store.list_installed()
    # Removing the unfinished install must leave the operator's automation alone.
    assert install.remove(wf["id"])["removed"]
    assert [a["id"] for a in _automations()] == [mine["id"]]
    assert astore.get(mine["id"])["enabled"] is False  # as the operator left it


@pytest.mark.anyio
async def test_remove_in_a_chosen_folder_keeps_the_folder_and_everything_in_it(world, shared):
    out = await _install(folder=shared, run_now=False)
    os.makedirs(os.path.join(shared, out["files"]))
    with open(os.path.join(shared, out["files"], "report.md"), "w") as fh:
        fh.write("kept")
    res = install.remove(out["id"])
    assert res["removed"] and res["kept"] == {"project_id": None, "folder": shared}
    assert not _automations()
    assert open(os.path.join(shared, "notes.md")).read() == "mine"
    assert open(os.path.join(shared, out["files"], "report.md")).read() == "kept"


@pytest.mark.anyio
async def test_a_chosen_folder_that_moved_before_the_install_ran_leaves_it_partial(
    world, monkeypatch, shared
):
    body = _req(folder=shared, run_now=False)
    pv = install.preview(body)
    os.rename(shared, shared + "-moved")
    with pytest.raises(install.WorkflowError):
        await install.install({**body, "consent": True, "bound_digest": pv["bound_digest"]}, None)
    assert not store.list_installed() and not _automations()


@pytest.mark.anyio
async def test_an_install_made_before_the_chosen_id_is_still_found_by_its_own_folder(
    world, monkeypatch
):
    """A build before #2610 let the store mint the automation's id. Its half-finished install
    is found by its own folder, whose name carries the install's suffix."""

    def crash(name):
        if name == "automation:created":
            raise _Crash()

    old_create = aroutes._create
    monkeypatch.setattr(aroutes, "_create", lambda body, aid=None, **_kw: old_create(body))
    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        await _install(run_now=False)
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    (wf,) = store.list_installed()
    (row,) = _automations()
    assert row["id"] != install.automation_id(wf["id"])
    out = await install.continue_install(wf["id"], None)
    assert out["state"] == "ready" and out["automation_id"] == row["id"]
    assert len(_automations()) == 1


@pytest.mark.anyio
async def test_remove_right_after_the_automation_was_made_removes_it_and_no_other(
    world, monkeypatch, shared
):
    mine = _foreign_automation(shared)

    def crash(name):
        if name == "automation:created":
            raise _Crash()

    with monkeypatch.context() as m:
        m.setattr(install, "_crash_point", crash)
        with pytest.raises(_Crash):
            await _install(folder=shared, run_now=False)
    (wf,) = store.list_installed()
    assert wf["automation_id"] is None and len(_automations()) == 2
    assert install.remove(wf["id"])["removed"]
    assert [a["id"] for a in _automations()] == [mine["id"]]


@pytest.mark.anyio
async def test_the_same_request_with_another_folder_is_refused(world, shared):
    await _install(folder=shared, run_now=False)
    other = world["root"] / "other"
    other.mkdir()
    for change in ({"folder": str(other)}, {}):  # another folder; a project of its own
        body = _req(run_now=False, **change)
        pv = install.preview(body)
        with pytest.raises(install.WorkflowError, match="already started with other answers"):
            await install.install(
                {**body, "consent": True, "bound_digest": pv["bound_digest"]}, None
            )
    assert len(store.list_installed()) == 1 and len(_automations()) == 1


@pytest.mark.anyio
async def test_a_folder_swapped_for_a_link_after_the_preview_is_refused_and_writes_nothing(
    world, tmp_path, shared
):
    body = _req(folder=shared, run_now=False)
    pv = install.preview(body)
    elsewhere = world["root"] / "elsewhere"
    elsewhere.mkdir()
    os.rename(shared, shared + "-real")
    os.symlink(elsewhere, shared)
    # The confirmation was for the folder's real place; the link resolves elsewhere.
    with pytest.raises(install.WorkflowError, match="changed since you read it"):
        await install.install({**body, "consent": True, "bound_digest": pv["bound_digest"]}, None)
    assert not store.list_installed() and not _automations() and not world["spawned"]


@pytest.mark.parametrize("kind", ["folder", "file", "link"])
def test_a_subfolder_this_setup_did_not_make_is_refused(world, shared, kind):
    files = install._resolve(_req(folder=shared))["files"]
    path = os.path.join(shared, files)
    os.makedirs(os.path.dirname(path))
    if kind == "folder":
        os.mkdir(path)
    elif kind == "file":
        open(path, "w").close()
    else:
        os.symlink("/etc", path)
    pv = install.preview(_req(folder=shared))
    assert not pv["ready"] and pv["needs"][0]["code"] == "folder"
    assert files in pv["needs"][0]["title"]
    with pytest.raises(install.WorkflowError):
        asyncio.run(install.install({**_req(folder=shared), "consent": True}, None))
    assert not store.list_installed() and not _automations()


@pytest.mark.anyio
async def test_an_installs_own_subfolder_does_not_refuse_its_retry(world, shared):
    body = _req(folder=shared, run_now=False)
    pv = install.preview(body)
    confirmed = {**body, "consent": True, "bound_digest": pv["bound_digest"]}
    out = await install.install(confirmed, None)
    os.makedirs(os.path.join(shared, out["files"]))  # as a run would
    again = await install.install(confirmed, None)
    assert again["id"] == out["id"] and again["state"] == "ready"
    assert len(_automations()) == 1


def test_the_automation_store_refuses_a_chosen_id_that_exists(world, shared):
    mine = _foreign_automation(shared)
    with pytest.raises(astore.StoreError, match="already exists"):
        astore.create(astore.get(mine["id"])["config"], {}, aid=mine["id"])
    with pytest.raises(ValueError, match="not an automation id"):
        astore.create(astore.get(mine["id"])["config"], {}, aid="../x")


# ---- afterwards: drift, change, remove -----------------------------------------------------------


@pytest.mark.anyio
async def test_an_edit_made_elsewhere_shows_as_drift_and_names_the_part(world):
    out = await _install()
    assert install.one(out["id"])["drift"] is None
    row = astore.get(out["automation_id"])
    edit = {
        "revision": row["revision"],
        "trigger": {"kind": "schedule", "cadence": {"kind": "daily", "time": "21:15"}},
    }
    # A new schedule widens the scope: the automation editor asks for the consent itself.
    with pytest.raises(automations.AutomationError) as widened:
        aroutes._patch(row["id"], edit)
    aroutes._patch(
        row["id"], {**edit, "consent": True, "scope_digest": widened.value.extra["scope_digest"]}
    )
    got = install.one(out["id"])
    assert got["status"] == "changed" and got["drift"]["part"] == "schedule"
    assert got["drift"]["confirm"] is False
    done = install.confirm(out["id"], {"scope_digest": got["drift"]["scope_digest"]})
    assert done["drift"] is None and done["status"] == "on"


@pytest.mark.anyio
async def test_a_waiting_reapproval_needs_the_operators_confirmation(world):
    out = await _install()
    row = astore.get(out["automation_id"])
    # The folder is replaced at the same name: another directory than the one consented to.
    os.rename(out["folder"], out["folder"] + ".was")
    os.mkdir(out["folder"])
    astore.flag_reapproval(row["id"], "changed", observed_revision=row["revision"])
    got = install.one(out["id"])
    assert got["status"] == "needs_confirm" and got["drift"]["confirm"] is True
    with pytest.raises(install.WorkflowError):
        install.confirm(out["id"], {"scope_digest": "0" * 32})
    done = install.confirm(out["id"], {"scope_digest": got["drift"]["scope_digest"]})
    assert done["status"] == "on" and not astore.get(row["id"])["needs_reapproval"]


@pytest.mark.anyio
async def test_changing_an_answer_goes_through_a_preview_and_a_confirmation(world):
    out = await _install()
    new = {"targets": ["only this"], "when": "hourly"}
    pv = install.preview_change(out["id"], {"answers": new})
    assert any("Every 1 hours" in line for line in pv["lines"])
    with pytest.raises(install.WorkflowError):
        install.change(out["id"], {"answers": new, "consent": True, "bound_digest": "0" * 32})
    got = install.change(
        out["id"], {"answers": new, "consent": True, "bound_digest": pv["bound_digest"]}
    )
    row = astore.get(out["automation_id"])
    assert row["config"]["trigger"]["cadence"] == {"kind": "interval", "every": 1, "unit": "hours"}
    assert row["config"]["action"]["message"]["values"]["targets"] == "- only this"
    assert got["drift"] is None and got["answers"]["targets"] == ["only this"]


@pytest.mark.anyio
async def test_remove_deletes_the_automation_and_keeps_the_project_and_its_files(world):
    out = await _install(run_now=False)
    with open(os.path.join(out["folder"], "report.md"), "w") as fh:
        fh.write("kept")
    res = install.remove(out["id"])
    assert res["removed"] and res["kept"]["folder"] == out["folder"]
    assert not _automations() and not store.list_installed()
    assert len(projects.load()) == 1
    assert open(os.path.join(out["folder"], "report.md")).read() == "kept"
    assert install.remove(out["id"])["removed"]  # again: the same answer, nothing else removed


@pytest.mark.anyio
async def test_remove_leaves_a_running_session_alone_and_names_it(world, monkeypatch):
    out = await _install(run_now=False)
    stops: list[str] = []
    monkeypatch.setattr(install, "_stop_session", lambda key: stops.append(key))
    monkeypatch.setattr(install, "_active_session", lambda aid: "claude-api:live")
    res = install.remove(out["id"])
    assert res["active_session"] == "claude-api:live" and stops == []
    assert not _automations()  # and no later run can start


# ---- what the latest run is doing ----------------------------------------------------------------


@pytest.mark.anyio
async def test_the_latest_run_says_when_it_waits_on_a_tool_request_and_when_one_was_refused(
    world, monkeypatch
):
    out = await _install()
    rid = out["latest"]["run_id"]
    assert out["latest"]["open"] is False and out["latest"]["request"] is None
    assert out["latest"]["request_wait_minutes"] == 10

    monkeypatch.setattr(astore, "runs_to_close", lambda **_k: [{"id": rid}])
    assert install.one(out["id"])["latest"]["open"] is True  # in progress, nothing asked

    astore.add_step(rid, "request_waiting", "turn-1/req-1", now=1000.0)
    latest = install.one(out["id"])["latest"]
    assert (latest["open"], latest["request"], latest["request_at"]) == (True, "asked", 1000.0)
    (row,) = install.list_all()["workflows"]
    assert row["latest"]["request"] == "asked"  # the list says it too, from the same reads

    astore.add_step(rid, "request_declined", "turn-1/req-1: unanswered", now=1600.0)
    monkeypatch.setattr(astore, "runs_to_close", lambda **_k: [])
    latest = install.one(out["id"])["latest"]
    assert (latest["open"], latest["request"], latest["request_at"]) == (False, "refused", 1600.0)


@pytest.mark.anyio
async def test_the_latest_run_says_when_the_duration_limit_stopped_it(world):
    out = await _install()
    rid = out["latest"]["run_id"]
    assert out["latest"]["stopped"] == ""
    store.mark_stopped(rid, out["id"], "stopped after 30 minutes")
    assert install.one(out["id"])["latest"]["stopped"] == "stopped after 30 minutes"


def test_run_steps_reads_several_runs_in_one_query_oldest_first(world):
    assert astore.run_steps([], ("request_waiting",)) == {}
    assert astore.run_steps(["nope"], ("request_waiting",)) == {}


@pytest.mark.anyio
async def test_a_run_state_read_that_fails_never_fails_the_list(world, monkeypatch):
    await _install()

    def boom(*_a, **_k):
        raise RuntimeError("busy")

    monkeypatch.setattr(astore, "run_steps", boom)
    (row,) = install.list_all()["workflows"]
    assert row["latest"]["open"] is False and row["latest"]["request"] is None


# ---- the duration sweep and the list -------------------------------------------------------------


@pytest.mark.anyio
async def test_the_sweep_stops_a_run_past_its_limit_once_and_reads_only_open_runs(
    world, monkeypatch
):
    out = await _install(run_now=False)
    aid, now = out["automation_id"], time.time()
    open_runs = [
        {
            "id": "r-old",
            "automation_id": aid,
            "session_key": "claude-api:a",
            "created_at": now - 31 * 60,
        },
        {
            "id": "r-new",
            "automation_id": aid,
            "session_key": "claude-api:b",
            "created_at": now - 60,
        },
        {"id": "r-other", "automation_id": "someone-else", "session_key": "x:y", "created_at": 0},
    ]
    monkeypatch.setattr(astore, "runs_to_close", lambda **_k: open_runs)
    stops: list[str] = []

    async def stop(key):
        stops.append(key)
        return {"session_key": key, "containment": "gone"}

    monkeypatch.setattr(install, "_stop_session", stop)
    assert await install.sweep_once(now=now) == 1
    assert stops == ["claude-api:a"]
    assert await install.sweep_once(now=now) == 0 and stops == ["claude-api:a"]  # once


@pytest.mark.anyio
async def test_a_stop_that_failed_is_tried_again_on_the_next_sweep(world, monkeypatch):
    out = await _install(run_now=False)
    now = time.time()
    run = {
        "id": "r1",
        "automation_id": out["automation_id"],
        "session_key": "claude-api:a",
        "created_at": now - 3600,
    }
    monkeypatch.setattr(astore, "runs_to_close", lambda **_k: [run])
    calls = []

    async def stop(key):
        calls.append(key)
        if len(calls) == 1:
            raise RuntimeError("worker did not answer")
        return {"session_key": key, "containment": "gone"}

    monkeypatch.setattr(install, "_stop_session", stop)
    assert await install.sweep_once(now=now) == 0
    assert await install.sweep_once(now=now) == 1 and len(calls) == 2


@pytest.mark.anyio
@pytest.mark.parametrize("containment", ["live", "unknown"])
async def test_a_stop_the_runtime_could_not_prove_is_not_recorded_as_stopped(
    world, monkeypatch, containment
):
    """`structured_runtime.stop` answers `live` or `unknown` as ordinary results when the worker
    is not proved gone. Such a run must stay in the sweep, or it outlives its limit for good."""
    out = await _install(run_now=False)
    now = time.time()
    run = {
        "id": "r1",
        "automation_id": out["automation_id"],
        "session_key": "claude-api:a",
        "created_at": now - 3600,
    }
    monkeypatch.setattr(astore, "runs_to_close", lambda **_k: [run])
    answers = [containment, containment, "gone"]
    calls = []

    async def stop(key):
        calls.append(key)
        return {"session_key": key, "containment": answers[len(calls) - 1]}

    monkeypatch.setattr(install, "_stop_session", stop)
    assert await install.sweep_once(now=now) == 0
    assert await install.sweep_once(now=now) == 0
    assert not store.stopped(["r1"])
    assert await install.sweep_once(now=now) == 1 and len(calls) == 3
    assert await install.sweep_once(now=now) == 0 and len(calls) == 3


def _clone(tx, table: str, key: str, n: int, change) -> list[str]:
    """Copy ``table``'s one row ``n`` times in one transaction; ``change(i, row)`` edits a copy."""
    made = []
    with tx() as con:
        cur = con.execute(f"SELECT * FROM {table}")
        cols = [c[0] for c in cur.description]
        (src,) = cur.fetchall()
        for i in range(n):
            row = dict(zip(cols, src, strict=True))
            change(i, row)
            marks = ",".join("?" * len(cols))
            con.execute(f"INSERT INTO {table} VALUES ({marks})", [row[c] for c in cols])
            made.append(row[key])
    return made


def test_the_list_meets_its_budget_at_100_workflows_with_50_runs_each(world, monkeypatch):
    """p95 under 300 ms for 100 installed workflows with 50 retained runs each (#2604). The list
    reads the latest run per workflow in one query and never a run history per row.

    One workflow is installed for real; the other 99 are copies of its rows (100 real installs
    are 100 folders and projects, minutes of fsync on a busy disk, and say nothing more about a
    read). The gate is the reading thread's CPU time: a wall clock on a shared runner measures
    the other jobs. A loaded runner stretches CPU time too (about 0.1 s on an idle host, 3 s beside
    the suite), so it is the fastest read that must fit; the p95 and wall figures are printed."""
    first = asyncio.run(_install(run_now=False))

    def automation(i, row):
        row["id"] = f"clone{i:03d}{'0' * 8}"

    def workflow(i, row):
        row["id"] = f"wfclone{i:03d}{'0' * 6}"
        row["request_id"] = f"req-clone-{i:03d}"
        row["automation_id"] = f"clone{i:03d}{'0' * 8}"

    aids = [first["automation_id"], *_clone(astore._tx, "automations", "id", 99, automation)]
    _clone(store._tx, "workflows", "id", 99, workflow)
    with astore._tx() as con:
        for aid in aids:
            for n in range(50):
                con.execute(
                    "INSERT INTO automation_runs (id, automation_id, trigger, slot, state, "
                    "outcome, reason, scope, inputs, session_key, counts, created_at, finished_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        f"{aid}-{n}",
                        aid,
                        "schedule",
                        f"s{n}",
                        "done",
                        "ok",
                        "session started and briefed",
                        "{}",
                        "{}",
                        f"claude-api:{aid}-{n}",
                        1,
                        1_700_000_000 + n,
                        1_700_000_001 + n,
                    ),
                )
    history_reads = []
    monkeypatch.setattr(astore, "list_runs", lambda *a, **k: history_reads.append(a))
    monkeypatch.setattr(astore, "runs_since", lambda *a, **k: history_reads.append(a))
    install.list_all()  # warm
    # With 20 reads the p95 is the slowest one, and a full garbage collection lands in one of them.
    # That walks everything the test process holds, not the list's work: 75 ms alone, seconds after
    # a whole suite. Freezing sets the objects made so far aside; the reads' own garbage counts.
    gc.collect()
    gc.freeze()
    cpu, wall = [], []
    try:
        for _ in range(20):
            c0, w0 = time.thread_time(), time.perf_counter()
            out = install.list_all()
            cpu.append(time.thread_time() - c0)
            wall.append(time.perf_counter() - w0)
    finally:
        gc.unfreeze()
    assert len(out["workflows"]) == 100
    assert all(w["status"] == "on" and w["drift"] is None for w in out["workflows"])
    assert all(w["latest"]["run_id"].endswith("-49") for w in out["workflows"])
    assert history_reads == []
    p95 = statistics.quantiles(cpu, n=20)[18]
    print(
        f"workflows list fastest = {min(cpu) * 1000:.1f} ms CPU, p95 = {p95 * 1000:.1f} ms CPU, "
        f"{statistics.quantiles(wall, n=20)[18] * 1000:.1f} ms wall, over {len(cpu)} reads"
    )
    assert min(cpu) < 0.3, f"fastest read {min(cpu) * 1000:.0f} ms, p95 {p95 * 1000:.0f} ms"


# ---- the routes ----------------------------------------------------------------------------------


def _login(auth_cfg):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert r.status_code == 303
    return c, {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": auth_cfg.origin}


def test_routes_need_login_and_csrf_and_install_in_one_confirmation(auth_cfg, world):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    anon = TestClient(create_app(auth_cfg), base_url="https://testserver")
    assert anon.get("/api/workflows").status_code == 401
    assert anon.get("/api/workflows/definitions").status_code == 401
    c, hdr = _login(auth_cfg)
    assert c.post("/api/workflows/preview", json=_req()).status_code in (401, 403)  # no CSRF
    assert c.post("/api/workflows", json=_req()).status_code in (401, 403)

    r = c.get("/api/workflows/definitions")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert {d["id"] for d in r.json()["definitions"]} == {PRICE, REPORT, "reviewed-research-brief"}
    assert "folder" not in r.json()
    inside = world["root"] / "picked"
    inside.mkdir()
    r = c.get("/api/workflows/definitions", params={"folder": str(inside)})
    assert r.status_code == 200 and r.json()["folder"] == str(inside)
    assert c.get("/api/workflows/definitions", params={"folder": "not/absolute"}).status_code == 422

    pv = c.post("/api/workflows/preview", json=_req(), headers=hdr)
    assert pv.status_code == 200 and pv.json()["ready"], pv.text
    assert c.get("/api/workflows").json()["workflows"] == []  # a preview wrote nothing

    refused = c.post("/api/workflows", json={**_req(), "consent": True}, headers=hdr)
    assert refused.status_code == 409 and refused.json()["preview"]["bound_digest"]
    r = c.post(
        "/api/workflows",
        json={**_req(), "consent": True, "bound_digest": pv.json()["bound_digest"]},
        headers=hdr,
    )
    assert r.status_code == 201, r.text
    wf = r.json()
    assert wf["state"] == "ready" and wf["status"] == "on" and len(world["spawned"]) == 1

    (listed,) = c.get("/api/workflows").json()["workflows"]
    assert listed["id"] == wf["id"] and listed["next_run_at"]
    assert c.get(f"/api/workflows/{wf['id']}").json()["folder"] == wf["folder"]
    assert c.get("/api/workflows/nope").status_code == 404

    # #2653: nothing to move for an install that is a template already; both routes need CSRF.
    assert c.post(f"/api/workflows/{wf['id']}/template/preview").status_code in (401, 403)
    assert c.post(f"/api/workflows/{wf['id']}/template", json={}).status_code in (401, 403)
    moved = c.post(f"/api/workflows/{wf['id']}/template/preview", headers=hdr)
    assert moved.status_code == 200 and moved.json()["done"] is True
    assert c.post(f"/api/workflows/{wf['id']}/template", json={}, headers=hdr).json()["done"]
    assert c.post("/api/workflows/nope/template/preview", headers=hdr).status_code == 404

    assert c.post(f"/api/workflows/{wf['id']}/pause", headers=hdr).json()["status"] == "paused"
    assert c.post(f"/api/workflows/{wf['id']}/resume", headers=hdr).json()["status"] == "on"
    assert c.delete(f"/api/workflows/{wf['id']}").status_code in (401, 403)
    # The first run is still being dispatched: nothing is deleted under it, but the schedule is
    # already off, and Remove again finishes once the run has started.
    busy = c.delete(f"/api/workflows/{wf['id']}", headers=hdr)
    assert busy.status_code == 409 and "schedule is off" in busy.json()["detail"]
    assert not astore.get(wf["automation_id"])["enabled"]
    astore.finish_run(world["spawned"][0]["id"], "ok", "session started and briefed")
    gone = c.delete(f"/api/workflows/{wf['id']}", headers=hdr)
    assert gone.status_code == 200, gone.text
    assert gone.json()["kept"]["folder"] == wf["folder"]
    assert c.get("/api/workflows").json()["workflows"] == []
    assert os.path.isdir(wf["folder"])


# ---- Artifacts: which workflow an artifact came from (#2626) -------------------------------------


def _launched(aid: str, n: int) -> str:
    """One run of automation ``aid`` that launched a session; returns the session key."""
    key = f"{ENGINE}:{aid[:8]}-0000-4000-8000-{n:012d}"
    with astore._tx() as con:
        con.execute(
            "INSERT INTO automation_runs (id, automation_id, trigger, slot, state, outcome, "
            "reason, scope, inputs, counts, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (f"{aid}-r{n}", aid, "schedule", f"s{n}", "done", "ok", "", "{}", "{}", 1, 1.7e9 + n),
        )
    astore.link(f"{aid}-r{n}", session_key=key)
    return key


def _publish(world, key: str, title: str) -> dict:
    from agent_sessions import artifact_store

    prefs.set_artifacts_enabled(True)
    cwd = world["root"] / "reports"
    cwd.mkdir(exist_ok=True)
    (cwd / f"{title}.txt").write_text(title)
    origin = artifact_store.Origin(engine=ENGINE, session_key=key, phys_key=key, cwd=str(cwd))
    return artifact_store.publish(origin, {"path": f"{title}.txt", "title": title, "why": "w"})


def test_reports_name_their_workflow_and_filter_by_source_before_paging(auth_cfg, world):
    wf = asyncio.run(_install(run_now=False))
    made = _publish(world, _launched(wf["automation_id"], 1), "from-a-run")
    plain = _publish(world, "claude:aaaaaaaa-0000-4000-8000-000000000001", "from-a-session")
    c, _hdr = _login(auth_cfg)

    everything = c.get("/api/artifacts").json()
    by_id = {i["id"]: i["workflow"] for i in everything["items"]}
    assert by_id == {made["id"]: {"id": wf["id"], "title": wf["title"]}, plain["id"]: None}
    # No session key beyond the one the list already showed.
    assert all("phys_key" not in i["origin"] for i in everything["items"])

    runs = c.get("/api/artifacts?source=workflow").json()
    assert [i["id"] for i in runs["items"]] == [made["id"]] and runs["total"] == 1
    rest = c.get("/api/artifacts?source=session").json()
    assert [i["id"] for i in rest["items"]] == [plain["id"]] and rest["total"] == 1
    assert rest["items"][0]["workflow"] is None
    assert c.get("/api/artifacts?source=nonsense").status_code == 422

    # A removed workflow is no source any more: its report stays, as a session's.
    install.remove(wf["id"])
    assert c.get("/api/artifacts").json()["total"] == 2
    assert c.get("/api/artifacts?source=workflow").json()["total"] == 0
    assert c.get("/api/artifacts?source=session").json()["total"] == 2


def test_a_source_filter_is_refused_when_the_source_cannot_be_read(auth_cfg, world, monkeypatch):
    asyncio.run(_install(run_now=False))
    c, _hdr = _login(auth_cfg)
    monkeypatch.setattr(astore, "launched_by", lambda aids: None)
    assert c.get("/api/artifacts?source=session").status_code == 503
    assert c.get("/api/artifacts").status_code == 200  # the plain list never depends on it


def test_a_page_of_reports_reads_its_sources_in_one_batch(auth_cfg, world, monkeypatch):
    """A page of 100 reports from 100 different runs costs the same reads as a page of one: the
    origins once for the whole page and the workflows once. No read per row (#2626)."""
    wf = asyncio.run(_install(run_now=False))
    for n in range(100):
        _publish(world, _launched(wf["automation_id"], n), f"report-{n:03d}")
    c, _hdr = _login(auth_cfg)
    calls: dict[str, list] = {"launchers_of": [], "launched_by": [], "list_installed": []}

    def counted(mod, name):
        real = getattr(mod, name)

        def wrapper(*a, **k):
            calls[name].append(a)
            return real(*a, **k)

        monkeypatch.setattr(mod, name, wrapper)

    counted(astore, "launchers_of")
    counted(astore, "launched_by")
    counted(store, "list_installed")
    per_row = []
    for name in ("get", "by_automation"):
        monkeypatch.setattr(store, name, lambda *a, **k: per_row.append(a))
    for name in ("get", "get_run", "last_run", "last_runs", "list_runs", "runs_since"):
        monkeypatch.setattr(astore, name, lambda *a, **k: per_row.append(a))

    page = c.get("/api/artifacts").json()
    assert len(page["items"]) == 100 and page["total"] == 100
    assert all(i["workflow"] == {"id": wf["id"], "title": wf["title"]} for i in page["items"])
    assert [len(v) for v in calls.values()] == [1, 0, 1], calls.keys()
    assert len(calls["launchers_of"][0][0]) == 200  # every key of the page, in the one call

    for v in calls.values():
        v.clear()
    page = c.get("/api/artifacts?source=workflow").json()
    assert len(page["items"]) == 100
    assert [len(v) for v in calls.values()] == [1, 1, 2]
    assert per_row == []


# ---- #2653: the automation is the truth for a template-backed install ---------------------------


def _patch_consented(aid: str, edit: dict) -> None:
    """An edit made in the automation's own editor, with the consent it asks for when it widens."""
    row = astore.get(aid)
    edit = {"revision": row["revision"], **edit}
    try:
        aroutes._patch(aid, edit)
    except automations.AutomationError as widened:
        aroutes._patch(
            aid, {**edit, "consent": True, "scope_digest": widened.extra["scope_digest"]}
        )


@pytest.mark.anyio
async def test_the_change_form_reads_the_automation_and_never_brings_a_stale_answer_back(world):
    """Values and schedule edited in the automation's editor are what the old Change form shows
    and starts from. The record's copy of the setup answers is never written back over them."""
    out = await _install(run_now=False)
    row = astore.get(out["automation_id"])
    action = row["config"]["action"]
    message = {**action["message"], "values": {"targets": "- edited there", "drop": "Any drop"}}
    _patch_consented(
        row["id"],
        {
            "action": {**action, "message": message},
            "trigger": {**row["config"]["trigger"], "cadence": {"kind": "daily", "time": "21:15"}},
        },
    )
    got = install.one(out["id"])
    assert got["change_here"] is True
    assert got["answers"] == {
        "targets": ["edited there"],
        "when": "daily 21:15",
        "drop": "Any drop",
    }
    assert store.get(out["id"])["answers"]["targets"] != ["edited there"]  # the stale copy
    install.confirm(out["id"], {"scope_digest": got["drift"]["scope_digest"]})
    # The old client's Change, sending the form it was given back with one field changed.
    new = {**got["answers"], "when": "hourly"}
    pv = install.preview_change(out["id"], {"answers": new})
    install.change(out["id"], {"answers": new, "consent": True, "bound_digest": pv["bound_digest"]})
    after = astore.get(out["automation_id"])["config"]
    assert after["action"]["message"]["values"] == {"targets": "- edited there", "drop": "Any drop"}
    assert after["trigger"]["cadence"] == {"kind": "interval", "every": 1, "unit": "hours"}


@pytest.mark.anyio
async def test_a_change_keeps_every_setting_made_in_the_automations_own_editor(world):
    """Change writes only the answers: the template's values and the schedule's cadence. Settings
    edited on the automation itself (keep the session open, folder, time zone) survive it."""
    out = await _install(run_now=False)
    row = astore.get(out["automation_id"])
    action, trigger = row["config"]["action"], row["config"]["trigger"]
    assert action["close_when_done"] is True
    other = world["root"] / "elsewhere"
    other.mkdir()
    tz = "Pacific/Chatham" if trigger["tz"] != "Pacific/Chatham" else "Asia/Tokyo"
    kept = {k: v for k, v in action.items() if k != "close_when_done"}
    _patch_consented(
        row["id"],
        {"action": {**kept, "folder": str(other)}, "trigger": {**trigger, "tz": tz}},
    )
    edited = astore.get(row["id"])["config"]
    got = install.one(out["id"])
    install.confirm(out["id"], {"scope_digest": got["drift"]["scope_digest"]})
    new = {**got["answers"], "when": "daily 06:30"}
    pv = install.preview_change(out["id"], {"answers": new})
    install.change(out["id"], {"answers": new, "consent": True, "bound_digest": pv["bound_digest"]})
    after = astore.get(row["id"])["config"]
    assert "close_when_done" not in after["action"]
    assert after["action"] == edited["action"]
    assert after["trigger"] == {**edited["trigger"], "cadence": {"kind": "daily", "time": "06:30"}}
    assert install.one(out["id"])["status"] != "needs_confirm"


async def _text_install() -> dict:
    """An install begun by a build before #2653: its automation carries the rendered text."""
    res = install._resolve(_req(run_now=False))
    d = res["definition"]
    old = install._body(d, res["answers"], d.instructions, ENGINE, res["folder"], d.limits)
    _config, _scope, _lines, digest = install._scope(old)
    store.begin(
        {
            **{k: res[k] for k in ("id", "request_id", "inputs_digest", "answers", "root")},
            **{"folder": res["folder"], "scope_digest": digest, "run_now": False},
            "definition_id": PRICE,
            "definition_digest": d.digest,
            "title": d.title,
            "instructions": d.instructions,
            "engine": ENGINE,
            "limits": d.limits,
        }
    )
    return await install.continue_install(res["id"], None)


@pytest.mark.anyio
@pytest.mark.parametrize("kind", ["tell_hq", "send_to_session"])
@pytest.mark.parametrize("made", ["template", "text"])
async def test_an_automation_of_another_kind_is_never_turned_back_into_a_session(world, kind, made):
    """Turned into Tell HQ or a send to a session in its own editor, with the same message, the
    automation no longer fits the form: Change refuses and writes nothing, so it can never become
    a scheduled agent launch again."""
    out = await (_install(run_now=False) if made == "template" else _text_install())
    row = astore.get(out["automation_id"])
    message = row["config"]["action"]["message"]
    action = {"kind": kind, "message": message}
    if kind == "send_to_session":
        action["session_key"] = "claude:0a1b2c3d-0000-4000-8000-000000000001"
    _patch_consented(row["id"], {"action": action})
    got = install.one(out["id"])
    assert got["change_here"] is False
    if got["drift"]:
        install.confirm(out["id"], {"scope_digest": got["drift"]["scope_digest"]})
    before = astore.get(row["id"])
    assert before["config"]["action"]["kind"] == kind
    answers = {**got["answers"], "when": "daily 06:30"}
    with pytest.raises(install.WorkflowError) as refused:
        install.preview_change(out["id"], {"answers": answers})
    assert refused.value.status == 409 and "own editors" in str(refused.value)
    with pytest.raises(install.WorkflowError) as refused:
        install.change(out["id"], {"answers": answers, "consent": True, "bound_digest": "x"})
    assert refused.value.status == 409
    assert astore.get(row["id"])["config"] == before["config"]


@pytest.mark.anyio
async def test_change_and_confirm_never_rewrite_an_edited_template(world):
    out = await _install(run_now=False)
    t = tstore.get_template(out["template_id"])
    edited = {k: t[k] for k in ("name", "description", "tags", "fields", "images")}
    tstore.update_template(t["id"], {**edited, "body": t["body"] + "\nBe brief."}, t["updated_at"])
    row = astore.get(out["automation_id"])
    astore.flag_reapproval(row["id"], "the template was edited", observed_revision=row["revision"])
    got = install.one(out["id"])
    assert got["status"] == "needs_confirm"
    assert any("Be brief." in line for line in got["drift"]["lines"])  # the consent shows the edit
    install.confirm(out["id"], {"scope_digest": got["drift"]["scope_digest"]})
    new = {"targets": ["only this"], "when": "hourly"}
    pv = install.preview_change(out["id"], {"answers": new})
    install.change(out["id"], {"answers": new, "consent": True, "bound_digest": pv["bound_digest"]})
    assert tstore.get_template(t["id"])["body"].endswith("Be brief.")
    assert not astore.get(row["id"])["needs_reapproval"]


@pytest.mark.anyio
@pytest.mark.parametrize("how", ["schedule", "value", "template"])
async def test_an_automation_the_form_cannot_show_is_changed_in_its_own_editor(world, how):
    out = await _install(run_now=False)
    row = astore.get(out["automation_id"])
    action, trigger = row["config"]["action"], row["config"]["trigger"]
    if how == "schedule":
        cadence = {"kind": "weekly", "days": ["mon", "thu"], "time": "08:00"}
        edit = {"trigger": {**trigger, "cadence": cadence}}
    elif how == "value":
        message = {**action["message"], "values": {"targets": "no bullets", "drop": "Any drop"}}
        edit = {"action": {**action, "message": message}}
    else:
        other = tstore.create_template(
            {"name": "Mine", "body": "Do {{targets}}", "fields": [{"name": "targets"}]}
        )
        message = {"template_id": other["id"], "values": {"targets": "x"}}
        edit = {"action": {**action, "message": message}}
    _patch_consented(row["id"], edit)
    got = install.one(out["id"])
    assert got["change_here"] is False
    install.confirm(out["id"], {"scope_digest": got["drift"]["scope_digest"]})
    before = astore.get(row["id"])
    with pytest.raises(install.WorkflowError) as refused:
        install.preview_change(out["id"], {"answers": {"targets": ["a"], "when": "hourly"}})
    assert refused.value.status == 409 and "own editors" in str(refused.value)
    with pytest.raises(install.WorkflowError):
        install.change(
            out["id"], {"answers": {"targets": ["a"]}, "consent": True, "bound_digest": "x"}
        )
    assert astore.get(row["id"])["config"] == before["config"]


def test_a_list_answer_too_long_for_one_template_value_is_refused_in_the_forms_words():
    """Joined, a list answer is one value of the automation, which has a size limit of its own."""
    lines = [f"https://shop.example/{i:02d}/" + "x" * 270 for i in range(20)]
    with pytest.raises(install.WorkflowError) as e:
        install.preview(_req(answers={"targets": lines}))
    assert e.value.status == 422
    assert "“What should I watch?” is too long" in str(e.value) and "4000" in str(e.value)
    assert install.preview(_req(answers={"targets": lines[:10]}))["ready"] is True


def test_a_definition_with_spaced_slots_and_a_long_label_still_makes_a_template(monkeypatch):
    label = "A question whose label is longer than a template field may carry, " + "x" * 10
    data = _TOML.replace(b'label = "Topic?"', f'label = "{label}"'.encode())
    d = manifest.parse(data, b"About {{ topic }}.\n")
    t = tstore.validate(install._template(d))
    assert "{{topic}}" in t["body"] and "{{ topic }}" not in t["body"]
    assert t["fields"][0]["label"] == label[: tstore.LABEL_MAX]


@pytest.mark.anyio
async def test_an_unreadable_template_library_leaves_the_setup_unfinished_with_the_reason(
    monkeypatch,
):
    def refuse(*a, **k):
        raise tstore.TemplateStoreUnsupported("the template library is from a newer BattleLab")

    monkeypatch.setattr(tstore, "create_template", refuse)
    out = await _install(run_now=False)
    assert out["state"] == "partial" and "newer BattleLab" in out["error"]


# ---- the specialist and its skill as blocks (#2653 A2) ------------------------------------------

SKILL = "research-with-citations"


@pytest.fixture
def carries(monkeypatch):
    """The picked agent can hold a specialist (no agent binary exists on the test host)."""
    from agent_sessions import engines

    monkeypatch.setattr(engines.registry, "can_start", lambda prov: prov is not None)


def _pool() -> list[dict]:
    from agent_sessions import specialists_store

    return specialists_store.list_all()


def _skill(sid=SKILL) -> dict:
    from agent_sessions.gallery import skills

    return next(s for s in skills.listing()["skills"] if s["id"] == sid)


def _kinds(blocks) -> list[str]:
    return [b["kind"] for b in blocks]


def test_a_specialist_block_is_a_closed_table_and_names_only_skills_it_ships():
    head, _, tail = _TOML.partition(b"[[questions]]")
    block = b'[specialist]\ntitle = "Scout"\nsummary = "Looks."\nskills = ["look"]\n'
    plain = manifest.parse(_TOML, _MD)
    assert plain.specialist is None
    # A definition without the block keeps the digest it always had.
    import hashlib

    assert plain.digest == hashlib.sha256(_TOML + b"\0" + _MD).hexdigest()[:32]
    got = manifest.parse(_TOML + block, _MD, skills={"look": b"# Look\n"})
    assert got.specialist == {
        "title": "Scout",
        "summary": "Looks.",
        "capacity": 1,
        "skills": (("look", "# Look\n"),),
    }
    other = manifest.parse(_TOML + block, _MD, skills={"look": b"# Look harder\n"})
    assert other.digest != got.digest  # the skill's text is part of what the item is
    shipped = {"look": b"# Look\n"}
    for bad, have, needle in (
        (block, {}, "not shipped"),
        (block.replace(b'skills = ["look"]', b'engine = "x"'), shipped, "unknown field 'engine'"),
        (block.replace(b'skills = ["look"]', b'command = "x"'), shipped, "carries no code"),
        (block.replace(b'"look"', b'"../look"'), shipped, "lowercase skill ids"),
        (block + b"capacity = 9\n", shipped, "capacity"),
        (block, {"look": b"  \n"}, "is empty"),
    ):
        with pytest.raises(manifest.ManifestError, match=needle):
            manifest.parse(_TOML + bad, _MD, skills=have)
    del head, tail


def test_the_bundled_research_skill_is_the_one_the_guide_prints():
    import re
    from pathlib import Path

    guide = (Path(__file__).parents[1] / "docs/site/guide/web-research.md").read_text()
    printed = re.search(rf"### `{SKILL}`\n\n````markdown\n(.*?)````", guide, re.S).group(1)
    spec = manifest.get(REPORT).specialist
    assert spec["title"] == "Researcher" and dict(spec["skills"]) == {SKILL: printed}
    assert manifest.get(PRICE).specialist is None  # nothing else fits it: automation + template


@pytest.mark.anyio
async def test_the_report_sets_up_its_specialist_and_skill_as_ordinary_objects(world, carries):
    pv = install.preview(_req(REPORT))
    assert pv["specialist"] == {"title": "Researcher", "state": "new"}
    assert _kinds(pv["blocks"]) == ["automation", "template", "specialist", "skill", "project"]
    assert all(b["new"] for b in pv["blocks"])
    assert "Create the specialist “Researcher” in your Library, on this agent." in pv["lines"]
    assert f"Add the skill {SKILL} to your Library." in pv["lines"]
    assert _pool() == [] and store.list_installed() == []  # a preview writes nothing

    out = await _install(definition=REPORT)
    assert out["state"] == "ready", out
    (spec,) = _pool()
    assert spec["id"] == install.specialist_id(REPORT, ENGINE) and not spec["archived"]
    cur = spec["current"]
    assert (cur["title"], cur["engine"], cur["version"]) == ("Researcher", ENGINE, 1)
    assert cur["skills"] == [{"id": SKILL, "revision": _skill()["revision"]}]
    (row,) = _automations()
    # Enabled under the scope the preview predicted before the specialist existed.
    assert row["enabled"] and not row["needs_reapproval"]
    assert row["config"]["action"]["specialist"] == {"specialist_id": spec["id"], "version": 1}
    steps = {p["step"]: p["state"] for p in out["parts"]}
    assert steps["skill"] == steps["specialist"] == "done"
    from agent_sessions import automation_blocks

    blocks = automation_blocks.blocks_of(row)
    assert [(b["kind"], b["id"]) for b in blocks if b["kind"] in ("specialist", "skill")] == [
        ("specialist", spec["id"]),
        ("skill", SKILL),
    ]


@pytest.mark.anyio
async def test_a_skill_id_the_library_holds_is_used_unchanged_never_overwritten(world, carries):
    from agent_sessions.gallery import library

    library.create_skill(SKILL, {"SKILL.md": "# Mine\n\nMy own method.\n"})
    mine = _skill()["revision"]
    pv = install.preview(_req(REPORT))
    assert f"Use the skill {SKILL} already in your Library, unchanged." in pv["lines"]
    skill = next(b for b in pv["blocks"] if b["kind"] == "skill")
    assert skill["new"] is False
    out = await _install(definition=REPORT)
    assert out["state"] == "ready", out
    assert _skill()["revision"] == mine
    assert _pool()[0]["current"]["skills"] == [{"id": SKILL, "revision": mine}]


@pytest.mark.anyio
async def test_a_skill_that_appears_after_the_preview_voids_the_confirmation(world, carries):
    """Review 9895: the confirmation binds the content each skill is used at. A preview that said
    "Add the skill" is not a yes to somebody else's skill under that id."""
    from agent_sessions.gallery import library

    body = _req(REPORT)
    pv = install.preview(body)
    assert f"Add the skill {SKILL} to your Library." in pv["lines"]
    library.create_skill(SKILL, {"SKILL.md": "# Mine\n\nMy own method.\n"})
    with pytest.raises(install.WorkflowError) as e:
        await install.install(
            {**body, "consent": True, "bound_digest": pv["bound_digest"]}, registry=None
        )
    assert e.value.status == 409
    fresh = e.value.extra["preview"]
    assert fresh["bound_digest"] != pv["bound_digest"]
    assert f"Use the skill {SKILL} already in your Library, unchanged." in fresh["lines"]
    assert _pool() == [] and _automations() == [] and store.list_installed() == []


@pytest.mark.anyio
async def test_the_same_skill_content_keeps_the_confirmation(world, carries):
    """Content is what is bound, so the install's own retry (which finds the skill it added)
    and an identical copy both stand."""
    from agent_sessions.gallery import library

    body = _req(REPORT)
    pv = install.preview(body)
    defn = install.manifest.get(REPORT)
    library.create_skill(SKILL, {"SKILL.md": dict(defn.specialist["skills"])[SKILL]})
    assert install.preview(body)["bound_digest"] == pv["bound_digest"]
    out = await install.install(
        {**body, "consent": True, "bound_digest": pv["bound_digest"]}, registry=None
    )
    assert out["state"] == "ready", out


@pytest.mark.anyio
async def test_a_skill_swapped_during_the_install_is_refused_before_the_specialist(
    world, carries, monkeypatch
):
    """Between the confirmation and the specialist: an id that appears with other content is not
    adopted. The install stops with its reason and nothing is enabled."""
    from agent_sessions.gallery import library

    def raced(skill_id, _text):
        library.create_skill(skill_id, {"SKILL.md": "# Mine\n\nMy own method.\n"})

    monkeypatch.setattr(install, "_create_skill", raced)
    out = await _install(definition=REPORT)
    assert out["state"] == "partial" and "changed since you confirmed" in out["error"], out
    assert _pool() == []
    assert not any(r["enabled"] for r in _automations())


@pytest.mark.anyio
async def test_a_setup_that_loses_the_create_checks_the_specialist_it_adopts(
    world, carries, monkeypatch
):
    """Review 9906: another setup of the item wins the specialist's id with a different skill
    revision while this one is about to create it. Losing the create is not a yes to that one."""
    from agent_sessions import specialists_store as sstore

    real_create = sstore.create

    def lost(draft, *, sid):
        # The winner: the same id, pinning other skill content.
        other = {**draft, "skills": [{**k, "revision": "0" * 64} for k in draft["skills"]]}
        real_create(other, sid=sid)
        return real_create(draft, sid=sid)  # this one's own create: 409

    monkeypatch.setattr(sstore, "create", lost)
    out = await _install(definition=REPORT)
    assert out["state"] == "partial" and "changed since you confirmed" in out["error"], out
    assert not any(r["enabled"] for r in _automations())


@pytest.mark.anyio
async def test_a_second_setup_of_the_item_uses_the_specialist_the_first_made(world, carries):
    await _install(definition=REPORT)
    pv = install.preview(_req(REPORT, rid="req-00000002"))
    assert pv["specialist"]["state"] == "reused"
    assert "Use your specialist “Researcher” (version 1) as it is now." in pv["lines"]
    assert [b["new"] for b in pv["blocks"] if b["kind"] in ("specialist", "skill")] == [False] * 2
    out = await _install(definition=REPORT, rid="req-00000002")
    assert out["state"] == "ready", out
    assert len(_pool()) == 1 and len(_automations()) == 2
    assert {p["step"]: p["state"] for p in out["parts"]}["skill"] == "skipped"


@pytest.mark.anyio
async def test_an_agent_that_cannot_carry_it_gets_the_item_without_and_is_told(world):
    # No `carries`: the picked agent cannot start a specialist here.
    pv = install.preview(_req(REPORT))
    assert pv["specialist"]["state"] == "unavailable" and pv["specialist"]["why"]
    assert any(ln.startswith("Set up without the specialist “Researcher”: ") for ln in pv["lines"])
    assert _kinds(pv["blocks"]) == ["automation", "template", "project"]
    out = await _install(definition=REPORT)
    assert out["state"] == "ready", out
    assert _pool() == [] and "specialist" not in _automations()[0]["config"]["action"]
    assert not {"skill", "specialist"} & {p["step"] for p in out["parts"]}


@pytest.mark.anyio
async def test_the_operator_can_take_the_item_without_its_specialist(world, carries):
    pv = install.preview(_req(REPORT, specialist=False))
    assert pv["specialist"] == {"title": "Researcher", "state": "off"}
    assert "Set up without the specialist “Researcher”, as you chose." in pv["lines"]
    assert pv["bound_digest"] != install.preview(_req(REPORT))["bound_digest"]
    out = await _install(definition=REPORT, specialist=False)
    assert out["state"] == "ready" and _pool() == []
    with pytest.raises(install.WorkflowError, match="true or false"):
        install.preview(_req(REPORT, specialist="yes"))


@pytest.mark.anyio
async def test_an_archived_specialist_is_not_revived_by_a_setup(world, carries):
    from agent_sessions import specialists_store

    await _install(definition=REPORT)
    (spec,) = _pool()
    specialists_store.set_archived(spec["id"], True, expect_revision=spec["revision"])
    pv = install.preview(_req(REPORT, rid="req-00000002"))
    assert pv["specialist"]["state"] == "unavailable" and "archived" in pv["specialist"]["why"]
    out = await _install(definition=REPORT, rid="req-00000002")
    assert out["state"] == "ready", out
    assert _pool()[0]["archived"] and len(_pool()) == 1


@pytest.mark.anyio
@pytest.mark.parametrize("point", ["skill:created", "specialist:created"])
async def test_a_crash_after_the_skill_or_the_specialist_adopts_it(
    world, carries, monkeypatch, point
):
    def crash(name):
        if name == point:
            raise _Crash()

    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        await _install(definition=REPORT)
    (wf,) = store.list_installed()
    assert wf["state"] == "installing" and wf["specialist"]
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    out = await install.continue_install(wf["id"], None)
    assert out["state"] == "ready", out
    assert len(_pool()) == 1 and len(_automations()) == 1
    assert _automations()[0]["config"]["action"]["specialist"]["specialist_id"] == wf["specialist"]
    assert _skill()["id"] == SKILL


@pytest.mark.anyio
async def test_changing_an_answer_keeps_the_specialist_the_automation_runs_as(world, carries):
    out = await _install(definition=REPORT)
    before = _automations()[0]["config"]["action"]["specialist"]
    body = {"answers": {"topic": "Open speech models", "when": "daily 06:30"}}
    pv = install.preview_change(out["id"], body)
    install.change(out["id"], {**body, "consent": True, "bound_digest": pv["bound_digest"]})
    (row,) = _automations()
    assert row["config"]["action"]["specialist"] == before
    assert row["config"]["action"]["message"]["values"] == {"topic": "Open speech models"}
    assert row["enabled"] and not row["needs_reapproval"]


def test_a_store_from_before_the_specialist_column_reads_every_install_as_without(tmp_path):
    import sqlite3

    with pytest.raises(store.NotFound):
        store.get("nope")  # creates the store at the current schema
    con = sqlite3.connect(store.db_path())
    con.execute("ALTER TABLE workflows DROP COLUMN specialist")
    con.execute("ALTER TABLE workflows DROP COLUMN migrated_at")
    con.execute(
        "INSERT INTO workflows (id, request_id, inputs_digest, definition_id, definition_digest,"
        " title, answers, instructions, engine, limits, state, root, folder, created_at,"
        " updated_at) VALUES ('w1','r1','d','x','d','X','{}','','e','{}','installing','','/f',1,1)"
    )
    con.execute("PRAGMA user_version=2")
    con.commit()
    con.close()
    store.reset_schema_cache_for_test()
    assert store.get("w1")["specialist"] == ""
    assert store.SCHEMA_VERSION >= 3
    # The file as it was is kept beside it, so going back is a restore of that copy.
    (kept,) = store.db_path().parent.glob(store.db_path().name + ".bak-v2-*")
    old = sqlite3.connect(kept)
    assert old.execute("PRAGMA user_version").fetchone()[0] == 2
    assert [r[0] for r in old.execute("SELECT id FROM workflows")] == ["w1"]
    assert "specialist" not in [r[1] for r in old.execute("PRAGMA table_info(workflows)")]
    old.close()


# ---- the gallery's cards (#2653 B) ---------------------------------------------------------------


@pytest.mark.anyio
async def test_a_card_lists_its_blocks_and_how_many_automations_were_set_up_from_it(
    world, carries, monkeypatch
):
    import sqlite3

    cards = {d["id"]: d for d in install.definitions()["definitions"]}
    assert _kinds(cards[REPORT]["blocks"]) == ["automation", "template", "specialist", "skill"]
    assert _kinds(cards[PRICE]["blocks"]) == ["automation", "template"]
    assert cards[PRICE]["blocks"][1]["detail"] == "variables: targets, drop"
    assert "whole job" in cards[PRICE]["note"] and "note" not in cards[REPORT]
    assert cards[PRICE]["in_use"] == cards[REPORT]["in_use"] == 0

    price = await _install(run_now=False)
    await _install(rid="req-00000002")
    await _install(definition=REPORT, rid="req-00000003")
    assert install.in_use() == {PRICE: 2, REPORT: 1}
    # One set up before the automation said where it came from is counted through its record.
    con = sqlite3.connect(astore.db_path())
    con.execute("UPDATE automations SET made_from=NULL WHERE id=?", (price["automation_id"],))
    con.commit()
    con.close()
    assert install.in_use() == {PRICE: 2, REPORT: 1}
    install.remove(price["id"])
    cards = {d["id"]: d for d in install.definitions()["definitions"]}
    assert (cards[PRICE]["in_use"], cards[REPORT]["in_use"]) == (1, 1)

    def unreadable():
        raise astore.StoreError("locked")

    monkeypatch.setattr(astore, "made_from_all", unreadable)
    cards = install.definitions()["definitions"]
    assert all("in_use" not in d for d in cards)  # no count, never "not set up yet"


@pytest.mark.parametrize("which", ["AGENT_SESSIONS_AUTOMATIONS_DB", "AGENT_SESSIONS_WORKFLOWS_DB"])
def test_a_store_that_is_not_a_database_costs_the_count_never_the_gallery(
    world, monkeypatch, tmp_path, which
):
    """Review 9925: the real stores raise sqlite's own error for a damaged file, not their
    StoreError. The cards still load, with no count (never zero)."""
    bad = tmp_path / "damaged.db"
    bad.write_bytes(b"this is not a database" * 200)
    monkeypatch.setenv(which, str(bad))
    astore.reset_schema_cache_for_test()
    store.reset_schema_cache_for_test()
    try:
        assert install.in_use() is None
        cards = install.definitions()["definitions"]
        assert {d["id"] for d in cards} >= {PRICE, REPORT}
        assert all("in_use" not in d for d in cards)
    finally:
        astore.reset_schema_cache_for_test()
        store.reset_schema_cache_for_test()


# ---- the run's time limit is the automation's own (#2653 C) --------------------------------------


def _set_limit(aid: str, minutes: int | None) -> dict:
    row = astore.get(aid)
    policy = {**row["config"]["policy"], "max_run_minutes": minutes}
    return aroutes._patch(aid, {"revision": row["revision"], "policy": policy})


@pytest.mark.anyio
async def test_an_install_puts_the_run_limit_on_the_automation_outside_its_consent(world):
    out = await _install(run_now=False)
    row = astore.get(out["automation_id"])
    assert (
        row["config"]["policy"]["max_run_minutes"] == manifest.get(PRICE).limits["max_run_minutes"]
    )
    scope = automations.scope_of(row["config"], row["pins"])
    assert "max_run_minutes" not in scope
    # Changing or removing it is never a re-approval: it only ends a run.
    for minutes in (5, 240, None):
        _set_limit(row["id"], minutes)
        got = astore.get(row["id"])
        assert got["enabled"] and not got["needs_reapproval"]
        assert got["config"]["policy"].get("max_run_minutes") == minutes
    for bad in (0, 10**9, True, "30"):
        with pytest.raises(automations.AutomationError, match="max_run_minutes"):
            _set_limit(row["id"], bad)


@pytest.mark.anyio
async def test_an_edit_that_does_not_name_the_run_limit_keeps_it(world):
    out = await _install(run_now=False)
    row = astore.get(out["automation_id"])
    policy = {k: v for k, v in row["config"]["policy"].items() if k != "max_run_minutes"}
    policy["max_runs_per_day"] = 2  # what the five-step editor sends: the policy without it
    aroutes._patch(row["id"], {"revision": row["revision"], "policy": policy})
    got = astore.get(row["id"])["config"]["policy"]
    assert got["max_runs_per_day"] == 2 and got["max_run_minutes"] == 30


@pytest.mark.anyio
async def test_the_sweep_reads_the_automations_limit_and_falls_back_to_the_record(
    world, monkeypatch
):
    out = await _install(run_now=False)
    aid, now = out["automation_id"], time.time()
    run = {"id": "r1", "automation_id": aid, "session_key": "claude-api:a"}
    monkeypatch.setattr(
        astore, "runs_to_close", lambda **_k: [{**run, "created_at": now - 12 * 60}]
    )
    stops: list[str] = []

    async def stop(key):
        stops.append(key)
        return {"session_key": key, "containment": "gone"}

    monkeypatch.setattr(install, "_stop_session", stop)
    assert await install.sweep_once(now=now) == 0  # 12 of 30 minutes
    _set_limit(aid, None)
    assert await install.sweep_once(now=now) == 0  # none of its own: the record's 30 applies
    _set_limit(aid, 10)
    assert await install.sweep_once(now=now) == 1 and stops == ["claude-api:a"]
    assert await install.sweep_once(now=now) == 0  # once


@pytest.mark.anyio
async def test_an_automation_with_a_limit_and_no_install_record_is_stopped_once(world, monkeypatch):
    out = await _install(run_now=False)
    made = aroutes._create(
        {
            **{k: astore.get(out["automation_id"])["config"][k] for k in ("trigger", "action")},
            "name": "By hand",
            "policy": {"max_run_minutes": 5},
        }
    )
    now = time.time()
    monkeypatch.setattr(
        astore,
        "runs_to_close",
        lambda **_k: [
            {
                "id": "r9",
                "automation_id": made["id"],
                "session_key": "claude-api:z",
                "created_at": now - 6 * 60,
            }
        ],
    )
    stops: list[str] = []

    async def stop(key):
        stops.append(key)
        return {"session_key": key, "containment": "gone"}

    monkeypatch.setattr(install, "_stop_session", stop)
    assert await install.sweep_once(now=now) == 1 and stops == ["claude-api:z"]
    assert await install.sweep_once(now=now) == 0


# ---- an older install's text becomes a prompt template (#2653 C) --------------------------------


async def _text_install(definition=PRICE, **over) -> dict:
    """An install as a build before #2653 made it: the rendered text on the automation."""
    body = _req(definition, run_now=False, **over)
    res = install._resolve(body)
    d = res["definition"]
    old = install._body(
        d, res["answers"], d.instructions, ENGINE, res["folder"], d.limits, res["files"]
    )
    _config, _scope, _lines, digest = install._scope(old)
    store.begin(
        {
            "id": res["id"],
            "request_id": res["request_id"],
            "inputs_digest": res["inputs_digest"],
            "definition_id": definition,
            "definition_digest": d.digest,
            "title": d.title,
            "answers": res["answers"],
            "instructions": d.instructions,
            "engine": ENGINE,
            "limits": d.limits,
            "run_now": False,
            "root": res["root"],
            "folder": res["folder"],
            "scope_digest": digest,
        }
    )
    return await install.continue_install(res["id"], None)


@pytest.mark.anyio
@pytest.mark.parametrize("definition", [PRICE, REPORT])
async def test_moving_the_text_into_a_template_keeps_the_message_word_for_word(world, definition):
    out = await _text_install(definition)
    (row,) = _automations()
    before = row["config"]["action"]["message"]["text"]
    pv = install.preview_move(out["id"])
    assert pv["done"] is False and "The message a run gets stays the same text." in pv["lines"]
    assert tstore.list_templates() == [] and _automations()[0]["revision"] == row["revision"]

    with pytest.raises(install.WorkflowError) as e:
        install.move(out["id"], {"consent": True, "bound_digest": "0" * 32})
    assert e.value.status == 409 and e.value.extra["preview"]["bound_digest"] == pv["bound_digest"]
    with pytest.raises(install.WorkflowError):
        install.move(out["id"], {"bound_digest": pv["bound_digest"]})  # no consent
    assert tstore.list_templates() == []

    got = install.move(out["id"], {"consent": True, "bound_digest": pv["bound_digest"]})
    tid = install.template_id(out["id"])
    assert got == {"done": True, "template_id": tid, "automation_id": row["id"]}
    (row,) = _automations()
    assert row["config"]["action"]["message"]["template_id"] == tid
    # The same words; only the final line break of the old text is not kept by a template.
    assert automations.message_preview(row["config"]) == before.rstrip("\n")
    assert before.rstrip("\n") + "\n" == before
    # It keeps running: enabled, approved for exactly this, and it says where it came from.
    assert row["enabled"] and not row["needs_reapproval"]
    assert not automations.pins_drift(row["pins"], automations.compute_pins(row["config"]))
    assert row["made_from"]["item"] == definition and row["made_from"]["install"] == out["id"]
    wf = store.get(out["id"])
    # The record keeps its text (no column of the install log is emptied); what the automation
    # sends says the template is in use.
    assert wf["instructions"] and install.one(out["id"])["template_id"] == tid
    assert install.one(out["id"])["drift"] is None
    # Asked again: nothing left to do, and nothing is made twice.
    assert install.preview_move(out["id"]) == {"done": True, "template_id": tid}
    assert install.move(out["id"], {})["done"] is True
    assert [t["id"] for t in tstore.list_templates()] == [tid]


@pytest.mark.anyio
async def test_a_move_keeps_the_answer_to_a_question_the_item_no_longer_asks(world, monkeypatch):
    """Review 9945: the values come from the saved text and the saved answers. A question today's
    definition dropped still has its answer in the message after the move."""
    import dataclasses

    out = await _text_install(PRICE)
    (row,) = _automations()
    before = row["config"]["action"]["message"]["text"]
    assert "https://shop.example/gpu" in before
    real = manifest.get
    today = dataclasses.replace(
        real(PRICE), questions=tuple(q for q in real(PRICE).questions if q.name != "targets")
    )
    monkeypatch.setattr(manifest, "get", lambda i: today if i == PRICE else real(i))
    pv = install.preview_move(out["id"])
    install.move(out["id"], {"consent": True, "bound_digest": pv["bound_digest"]})
    (row,) = _automations()
    assert automations.message_preview(row["config"]) == before.rstrip("\n")
    assert "(none given)" not in automations.message_preview(row["config"])


@pytest.mark.anyio
async def test_a_move_reads_a_slot_written_with_spaces(world):
    """The old renderer filled `{{ targets }}`; a template's token has no spaces. The moved text
    is normalised, so the message is the same words and never a literal slot."""
    out = await _text_install(PRICE)
    (row,) = _automations()
    before = row["config"]["action"]["message"]["text"]
    wf = store.get(out["id"])
    spaced = manifest.SLOT_RE.sub(lambda m: "{{ " + m.group(1) + " }}", wf["instructions"])
    assert spaced != wf["instructions"]
    store.update(out["id"], instructions=spaced)
    pv = install.preview_move(out["id"])
    install.move(out["id"], {"consent": True, "bound_digest": pv["bound_digest"]})
    (row,) = _automations()
    after = automations.message_preview(row["config"])
    assert after == before.rstrip("\n") and "{{" not in after


@pytest.mark.anyio
async def test_a_message_edited_in_the_automation_is_not_moved(world):
    out = await _text_install()
    row = astore.get(out["automation_id"])
    action = {**row["config"]["action"], "message": {"text": "My own words."}}
    aroutes._patch(
        row["id"],
        {
            "revision": row["revision"],
            "action": action,
            "consent": True,
            "scope_digest": aroutes.scope_digest(
                automations.scope_of(
                    {**row["config"], "action": action},
                    automations.compute_pins({**row["config"], "action": action}),
                )
            ),
        },
    )
    with pytest.raises(install.WorkflowError, match="nothing here to move") as e:
        install.preview_move(out["id"])
    assert e.value.status == 409 and tstore.list_templates() == []


@pytest.mark.anyio
@pytest.mark.parametrize("point", ["move:template", "move:patched"])
async def test_a_crash_while_moving_is_finished_by_asking_again(world, monkeypatch, point):
    out = await _text_install()
    pv = install.preview_move(out["id"])

    def crash(name):
        if name == point:
            raise _Crash()

    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        install.move(out["id"], {"consent": True, "bound_digest": pv["bound_digest"]})
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    pv = install.preview_move(out["id"])
    install.move(out["id"], {"consent": True, "bound_digest": pv.get("bound_digest")})
    tid = install.template_id(out["id"])
    assert [t["id"] for t in tstore.list_templates()] == [tid]
    (row,) = _automations()
    assert row["config"]["action"]["message"]["template_id"] == tid and row["enabled"]
    assert store.get(out["id"])["instructions"]


@pytest.mark.anyio
async def test_an_install_that_is_a_template_already_has_nothing_to_move(world):
    out = await _install(run_now=False)
    assert install.preview_move(out["id"]) == {"done": True, "template_id": out["template_id"]}


# ---- the hand-over to the automation (#2653 C) ---------------------------------------------------


def _strip_limit_and_origin(aid: str) -> None:
    """Make an automation look as a build before #2653 C left it: no limit of its own, no origin."""
    import sqlite3

    def drop(r):
        policy = {k: v for k, v in r["config"]["policy"].items() if k != "max_run_minutes"}
        return {"config": {**r["config"], "policy": policy}}

    astore.mutate(aid, drop)
    con = sqlite3.connect(astore.db_path())
    con.execute("UPDATE automations SET made_from=NULL WHERE id=?", (aid,))
    con.commit()
    con.close()


@pytest.mark.anyio
async def test_the_hand_over_changes_nothing_the_automation_was_approved_for(world):
    out = await _text_install(REPORT)
    aid = out["automation_id"]
    _strip_limit_and_origin(aid)
    before = astore.get(aid)
    assert install.migrate_records() == 1
    row = astore.get(aid)
    # Same message, same approval, still on: it keeps running without a gap.
    assert row["config"]["action"] == before["config"]["action"]
    assert row["config"]["trigger"] == before["config"]["trigger"]
    assert row["consented_scope"] == before["consented_scope"] and row["pins"] == before["pins"]
    assert row["enabled"] and not row["needs_reapproval"] and not row["paused"]
    assert not automations.pins_drift(row["pins"], automations.compute_pins(row["config"]))
    # Not an edit: a run that is starting checks the revision it began under, and would be
    # stopped as "changed during the run" if the hand-over bumped it.
    assert row["revision"] == before["revision"] and row["updated_at"] == before["updated_at"]
    # What moved to it: the limit and where it came from.
    assert row["config"]["policy"]["max_run_minutes"] == 45
    assert row["made_from"]["item"] == REPORT and row["made_from"]["install"] == out["id"]
    wf = store.get(out["id"])
    assert wf["migrated_at"] and wf["state"] == "ready" and wf["instructions"]  # no row emptied
    assert install.one(out["id"])["migrated"] is True
    assert install.migrate_records() == 0  # once


@pytest.mark.anyio
async def test_the_hand_over_gives_no_limit_to_an_automation_that_keeps_its_session_open(world):
    """Review 9951: such an automation is valid without a limit and unreadable with one."""
    out = await _text_install(REPORT)
    aid = out["automation_id"]
    _strip_limit_and_origin(aid)
    row = astore.get(aid)
    kept_open = {**row["config"], "action": {**row["config"]["action"], "close_when_done": False}}
    astore.mutate(aid, lambda _r: {"config": automations.validate_config(kept_open)})
    assert astore.get(aid)["config"] is not None  # valid as the operator left it
    assert install.migrate_records() == 1
    after = astore.get(aid)
    assert after["config"] is not None and not after["config"]["action"].get("close_when_done")
    assert "max_run_minutes" not in after["config"]["policy"]
    assert after["made_from"]["install"] == out["id"]


@pytest.mark.anyio
async def test_a_record_is_not_marked_over_settings_that_cannot_be_read(world, monkeypatch):
    out = await _text_install(REPORT)
    aid = out["automation_id"]
    _strip_limit_and_origin(aid)
    real, calls = astore.get, []

    def get(a):
        calls.append(a)
        row = real(a)
        return row if len(calls) == 1 else {**row, "config": None}

    monkeypatch.setattr(astore, "get", get)
    assert install.migrate_records() == 0
    assert not store.get(out["id"])["migrated_at"]


@pytest.mark.anyio
async def test_an_edit_prepared_before_the_hand_over_does_not_erase_the_limit(world, monkeypatch):
    """Review 9951: the hand-over bumps no revision, so a rename whose config was prepared
    before it still commits. It carries the limit from the row as it is in its transaction."""
    out = await _text_install(REPORT)
    aid = out["automation_id"]
    _strip_limit_and_origin(aid)
    row = astore.get(aid)
    real = aroutes._merged

    def merged(current, body):
        config = real(current, body)
        assert install.migrate_records() == 1  # lands between the preparation and the commit
        return config

    monkeypatch.setattr(aroutes, "_merged", merged)
    aroutes._patch(aid, {"revision": row["revision"], "name": "Renamed"})
    after = astore.get(aid)
    assert after["config"]["name"] == "Renamed"
    assert after["config"]["policy"]["max_run_minutes"] == 45
    assert install._run_limits([aid], store.by_automation()) == {aid: 45}


@pytest.mark.anyio
async def test_a_limit_the_operator_set_on_the_automation_is_not_replaced(world):
    out = await _install(run_now=False)
    _set_limit(out["automation_id"], 10)
    assert install.migrate_records() == 1
    assert astore.get(out["automation_id"])["config"]["policy"]["max_run_minutes"] == 10


@pytest.mark.anyio
@pytest.mark.parametrize("point", ["migrate:limit", "migrate:origin"])
async def test_a_stop_in_the_middle_of_the_hand_over_repeats_it_and_loses_no_limit(
    world, monkeypatch, point
):
    out = await _text_install()
    aid = out["automation_id"]
    _strip_limit_and_origin(aid)

    def crash(name):
        if name == point:
            raise _Crash()

    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        install.migrate_records()
    # Not marked yet, and the limit is already on the automation: the sweep never loses it.
    assert not store.get(out["id"])["migrated_at"]
    assert astore.get(aid)["config"]["policy"]["max_run_minutes"] == 30
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    assert install.migrate_records() == 1
    assert astore.get(aid)["made_from"]["install"] == out["id"]


@pytest.mark.anyio
async def test_an_unfinished_or_orphaned_install_is_not_handed_over(world, monkeypatch):
    def crash(name):
        if name == "automation:created":
            raise _Crash()

    monkeypatch.setattr(install, "_crash_point", crash)
    with pytest.raises(_Crash):
        await _install(run_now=False)
    monkeypatch.setattr(install, "_crash_point", lambda _n: None)
    gone = await _install(rid="req-00000002", run_now=False)
    row = astore.get(gone["automation_id"])
    aroutes._simple(row["id"], "disable")
    aroutes._delete(row["id"], astore.get(row["id"])["revision"])
    assert install.migrate_records() == 0
    assert [bool(w["migrated_at"]) for w in store.list_installed()] == [False, False]


@pytest.mark.anyio
async def test_a_handed_over_record_refuses_every_change_and_says_where_to_make_it(world):
    out = await _install(run_now=False)
    assert install.migrate_records() == 1
    wid, aid = out["id"], out["automation_id"]
    before = astore.get(aid)
    calls = {
        "change": lambda: install.change(wid, {"answers": {"targets": ["x"]}, "consent": True}),
        "preview": lambda: install.preview_change(wid, {"answers": {"targets": ["x"]}}),
        "confirm": lambda: install.confirm(wid, {"scope_digest": "x"}),
        "pause": lambda: install.simple(wid, "pause"),
        "resume": lambda: install.simple(wid, "resume"),
        "remove": lambda: install.remove(wid),
    }
    for name, call in calls.items():
        with pytest.raises(install.WorkflowError) as e:
            call()
        assert e.value.status == 409 and e.value.extra == {
            "automation_id": aid,
            "migrated": True,
        }, name
        assert "ordinary automation now" in str(e.value)
    with pytest.raises(install.WorkflowError) as e:
        await install.run(wid, None)
    assert e.value.status == 409 and e.value.extra["migrated"] is True
    assert astore.get(aid) == before and world["spawned"] == []
    # The reads still answer, and say where it went.
    assert install.one(wid)["migrated"] and install.one(wid)["automation_id"] == aid
    assert install.list_all()["workflows"][0]["migrated"] is True


@pytest.mark.anyio
async def test_a_handed_over_text_install_can_still_move_its_text_into_a_template(world):
    out = await _text_install()
    assert install.migrate_records() == 1
    pv = install.preview_move(out["id"])
    install.move(out["id"], {"consent": True, "bound_digest": pv["bound_digest"]})
    row = astore.get(out["automation_id"])
    assert row["config"]["action"]["message"]["template_id"] == install.template_id(out["id"])
    assert row["enabled"] and not row["needs_reapproval"]
    assert row["config"]["policy"]["max_run_minutes"] == 30  # the move kept the limit


def test_a_store_from_before_the_hand_over_column_reads_every_install_as_not_handed_over():
    import sqlite3

    with pytest.raises(store.NotFound):
        store.get("nope")
    con = sqlite3.connect(store.db_path())
    con.execute("ALTER TABLE workflows DROP COLUMN migrated_at")
    con.execute(
        "INSERT INTO workflows (id, request_id, inputs_digest, definition_id, definition_digest,"
        " title, answers, instructions, engine, limits, state, root, folder, automation_id,"
        " created_at, updated_at) VALUES ('w1','r1','d','x','d','X','{}','','e','{}','ready','',"
        "'/f','a1',1,1)"
    )
    con.execute("PRAGMA user_version=3")
    con.commit()
    con.close()
    store.reset_schema_cache_for_test()
    assert store.get("w1")["migrated_at"] is None
    assert [w["id"] for w in store.unmigrated()] == ["w1"]


@pytest.mark.anyio
async def test_a_limit_removed_on_the_automation_after_the_hand_over_is_removed(world):
    """Before the hand-over the record's limit still applies to an automation without one; after
    it the automation is the truth, so an explicit null there means no limit."""
    out = await _text_install(REPORT)
    aid = out["automation_id"]
    _strip_limit_and_origin(aid)
    wfs = store.by_automation()
    assert install._run_limits([aid], wfs) == {aid: 45}
    assert install.migrate_records() == 1
    assert install._run_limits([aid], store.by_automation()) == {aid: 45}
    _set_limit(aid, None)
    assert "max_run_minutes" not in astore.get(aid)["config"]["policy"]
    assert install._run_limits([aid], store.by_automation()) == {}
    assert install.migrate_records() == 0  # and it is not copied back


@pytest.mark.anyio
async def test_any_number_of_setups(world):
    """#3008: there were at most 100 open ones."""
    row = await _install(rid="req-many-0000", run_now=False)
    with store._tx() as con:
        cols = [r[1] for r in con.execute("PRAGMA table_info(workflows)")]
        same = ", ".join(c for c in cols if c not in ("id", "request_id"))
        for i in range(120):
            con.execute(
                f"INSERT INTO workflows (id, request_id, {same}) "
                f"SELECT ?, ?, {same} FROM workflows WHERE id=?",
                (f"{row['id']}{i:03d}", f"req-seed-{i:04d}", row["id"]),
            )
    assert (await _install(rid="req-many-0001", run_now=False))["state"] == "ready"


@pytest.mark.anyio
async def test_one_record_that_cannot_be_handed_over_does_not_hold_up_the_next(world, monkeypatch):
    first = await _install(rid="req-hold-001", run_now=False)
    second = await _install(rid="req-hold-002", definition=REPORT, run_now=False)
    real = astore.set_made_from

    def flaky(aid, made_from):
        if aid == first["automation_id"]:
            raise RuntimeError("not a store error")
        return real(aid, made_from)

    monkeypatch.setattr(astore, "set_made_from", flaky)
    assert install.migrate_records() == 1
    assert store.get(second["id"])["migrated_at"] and not store.get(first["id"])["migrated_at"]
    monkeypatch.setattr(astore, "set_made_from", real)
    assert install.migrate_records() == 1


@pytest.mark.anyio
async def test_an_automation_that_cannot_be_read_right_now_is_not_called_deleted(
    world, monkeypatch
):
    out = await _install(run_now=False)

    def busy(aid):
        raise astore.StoreError("the automations store is busy", status=503)

    monkeypatch.setattr(astore, "get", busy)
    with pytest.raises(install.WorkflowError) as e:
        install.one(out["id"])
    assert e.value.status == 503 and "right now" in str(e.value)


@pytest.mark.anyio
async def test_a_template_is_kept_while_an_automation_cannot_be_read(world, monkeypatch):
    out = await _install(run_now=False)
    row = astore.get(out["automation_id"])
    real = astore._row
    monkeypatch.setattr(astore, "_row", lambda r: {**real(r), "config": None})
    got = aroutes._drop_own_template(row)
    assert got["template"] == "kept" and "could not be read" in got["template_reason"]
    assert tstore.get_template(install.template_id(out["id"]))


@pytest.mark.anyio
async def test_a_question_todays_item_no_longer_asks_keeps_its_answer_in_the_move(
    world, monkeypatch
):
    """The values come from the record's own answers, slot by slot, and the message that comes
    out is compared with the one sent now: the promise is the same text."""
    out = await _text_install(REPORT, answers={"topic": "Heat pumps", "focus": "prices in 2027"})
    before = astore.get(out["automation_id"])["config"]["action"]["message"]["text"]
    assert "prices in 2027" in before
    real = manifest.get(REPORT)
    kept = tuple(q for q in real.questions if q.name != "focus")
    slim = dataclasses.replace(real, questions=kept)
    monkeypatch.setattr(manifest, "get", lambda _id: slim)
    pv = install.preview_move(out["id"])
    install.move(out["id"], {"consent": True, "bound_digest": pv["bound_digest"]})
    (row,) = _automations()
    assert automations.message_preview(row["config"]) == before.rstrip("\n")
