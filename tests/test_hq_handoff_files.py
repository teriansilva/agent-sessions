# ruff: noqa: F811 — `host` / `project` are the shared native fixtures imported below
"""Files travel with HQ handoffs (#2572, epic #2494 P1).

A file the Commander shared in an HQ message goes along when HQ starts an API session or sends one
a message: selected by place in THIS message's files, bound on the card, copied into the upload
store at the effect boundary inside the conversation's attachments fence, and carried as the
turn's `attachments` (pictures inline, other files as paths to read).

Unit tests drive `hq_handoff_files` against a real conversation store under `tmp_path`; the start
tests run the real path (`ask_proposals.decide` → `_launch_api` → `mission_structured.hq_start` →
the native worker over the fake child); the send tests run an HQ turn over the scripted endpoint.
"""

from __future__ import annotations

import asyncio
import os
import stat
import threading
import time
import types
import uuid

import pytest

from agent_sessions import (
    ask_attachments,
    ask_orchestrator,
    ask_proposals,
    ask_store,
    automation_runner,
    hq_handoff_files,
    mission_structured,
    mission_targets,
    prefs,
)
from agent_sessions import structured_runtime as runtime
from agent_sessions.routes import upload
from drive_harness import card, drive_from, fleet, new_session, result  # noqa: F401
from test_ask_api_sessions import BRIEF, CLAUDE, _card, _key, _tap
from test_ask_orchestrator import ai, answer, app, call  # noqa: F401
from test_ask_sessions import world  # noqa: F401 — a fixture, used by name
from test_hq_authority import _set
from test_native_runtime import host, project, settle  # noqa: F401

PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(64))
PDF = b"%PDF-1.4 utility contract body\n" * 4
TEXT = b"meter 1: 04711 kWh\n"


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _publish(cid: str, name: str, data: bytes, *, secret: bool = False) -> dict:
    return ask_attachments.publish(cid, ask_attachments.new_aid(), name, data, secret=secret)


def _files(cid: str, *items: tuple[str, bytes]) -> list[dict]:
    """Publish ``items`` in ``cid`` and select them all, as a card binds them."""
    shared = [_publish(cid, n, d) for n, d in items]
    return hq_handoff_files.select(shared, list(range(len(shared))))


def _uploads() -> list[str]:
    try:
        return sorted(n for n in os.listdir(upload.uploads_dir()) if not n.startswith("."))
    except FileNotFoundError:
        return []


# ---- selection ----------------------------------------------------------------------------------


def _shared(n: int = 3) -> list[dict]:
    return [
        {"id": uuid.uuid4().hex, "name": f"f{i}.pdf", "kind": "other", "size": 10 + i}
        for i in range(n)
    ]


def test_select_resolves_places_in_this_message_and_binds_no_more_than_the_card_shows():
    shared = _shared()
    got = hq_handoff_files.select(shared, [2, 0])
    assert [f["id"] for f in got] == [shared[2]["id"], shared[0]["id"]]
    assert set(got[0]) == {"id", "name", "kind", "size"}
    assert hq_handoff_files.select(shared, None) == [] == hq_handoff_files.select(shared, [])


@pytest.mark.parametrize(
    "indexes, code",
    [
        ([3], "bad_index"),
        ([-1], "bad_index"),
        ([True], "bad_index"),
        (["0"], "bad_index"),
        ([0, 0], "bad_arguments"),
        ([0, 1, 2, 0, 1], "bad_arguments"),
        (0, "bad_arguments"),
    ],
)
def test_select_refuses_anything_but_distinct_places_in_this_message(indexes, code):
    with pytest.raises(hq_handoff_files.Refused) as e:
        hq_handoff_files.select(_shared(), indexes)
    assert e.value.code == code


def test_a_file_shared_as_a_secret_is_never_selected():
    shared = _shared(1)
    shared[0]["secret"] = True
    with pytest.raises(hq_handoff_files.Refused) as e:
        hq_handoff_files.select(shared, [0])
    assert e.value.code == "secret" and "secret" in str(e.value)


# ---- the copy's name ----------------------------------------------------------------------------


@pytest.mark.parametrize(
    "name, kind, size, mime, want",
    [
        ("IMG_2041.jpg", "image", 2048, "image/jpeg", "IMG_2041.jpg"),
        ("photo.jpeg", "image", 2048, "image/jpeg", "photo.jpeg"),
        ("shot", "image", 2048, "image/png", "shot.png"),
        ("lies.jpg", "image", 2048, "image/png", "lies.png"),
        # A picture too large to ride inline goes as a file, never offered as an image.
        ("big.jpg", "image", 6 * 1024 * 1024, "image/jpeg", "big.jpg.file"),
        # A text file named like a picture goes as a file.
        ("notes.png", "text", 20, None, "notes.png.file"),
        ("utility contract (2).pdf", "other", 20, None, "utility_contract__2_.pdf"),
        ("..hidden", "other", 3, None, "hidden"),
    ],
)
def test_the_copy_suffix_follows_the_sniffed_kind_never_the_name(name, kind, size, mime, want):
    assert hq_handoff_files._stored_name(name, kind, size, mime) == want


def test_a_cut_long_name_keeps_the_suffix_it_was_given():
    got = hq_handoff_files._stored_name("x" * 200 + ".png", "text", 20, None)
    assert got.endswith(".png.file") and len(got) <= 80
    pic = hq_handoff_files._stored_name("y" * 200 + ".jpg", "image", 20, "image/jpeg")
    assert pic.endswith(".jpg") and len(pic) <= 80


# ---- copying ------------------------------------------------------------------------------------


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("AGENT_SESSIONS_ASK_DIR", str(tmp_path / "ask"))
    return ask_store.create()


def test_a_batch_is_copied_private_under_names_derived_from_the_card(store):
    files = _files(store, ("meter.png", PNG), ("contract.pdf", PDF), ("notes.txt", TEXT))
    pid = uuid.uuid4().hex
    out = hq_handoff_files.copy_for_session(store, files, pid=pid, claimed_at=1_765_000_000)
    prefix = hq_handoff_files.copy_names_prefix(pid, 1_765_000_000)
    assert out == [f"{prefix}0-meter.png", f"{prefix}1-contract.pdf", f"{prefix}2-notes.txt"]
    for stored, data in zip(out, (PNG, PDF, TEXT), strict=True):
        assert upload.STORED_RE.fullmatch(stored)
        path = upload.uploads_dir() / stored
        assert path.read_bytes() == data
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    # The HQ blobs stay in the chat.
    for f in files:
        fd, _size = ask_attachments.open_blob(store, f["id"])
        os.close(fd)


def test_a_replay_of_the_same_handoff_reuses_its_copies_and_changes_no_identity(store):
    files = _files(store, ("meter.png", PNG), ("contract.pdf", PDF))
    pid = uuid.uuid4().hex
    first = hq_handoff_files.copy_for_session(store, files, pid=pid, claimed_at=1_765_000_000)
    stamps = {s: os.stat(upload.uploads_dir() / s).st_ino for s in first}
    again = hq_handoff_files.copy_for_session(store, files, pid=pid, claimed_at=1_765_000_000)
    assert again == first
    assert {s: os.stat(upload.uploads_dir() / s).st_ino for s in again} == stamps
    assert _uploads() == sorted(first)


def test_a_name_held_by_different_bytes_is_refused_not_overwritten(store):
    files = _files(store, ("contract.pdf", PDF))
    pid = uuid.uuid4().hex
    (out,) = hq_handoff_files.copy_for_session(store, files, pid=pid, claimed_at=1_765_000_000)
    (upload.uploads_dir() / out).write_bytes(b"someone else")
    with pytest.raises(hq_handoff_files.Refused) as e:
        hq_handoff_files.copy_for_session(store, files, pid=pid, claimed_at=1_765_000_000)
    assert e.value.code == "conflict"
    assert (upload.uploads_dir() / out).read_bytes() == b"someone else"


def test_file_two_of_three_taken_back_removes_file_one_and_names_the_file(store):
    files = _files(store, ("meter.png", PNG), ("bank.png", PNG + b"!"), ("contract.pdf", PDF))
    assert ask_attachments.discard(store, files[1]["id"])
    with pytest.raises(hq_handoff_files.Refused) as e:
        hq_handoff_files.copy_for_session(
            store, files, pid=uuid.uuid4().hex, claimed_at=time.time()
        )
    assert e.value.code == "gone" and "bank.png" in str(e.value)
    assert _uploads() == []


def test_a_file_made_secret_after_the_card_is_not_handed_over(store, monkeypatch):
    files = _files(store, ("contract.pdf", PDF))
    monkeypatch.setattr(ask_attachments, "read_secret", lambda _c, _a: True)
    with pytest.raises(hq_handoff_files.Refused) as e:
        hq_handoff_files.copy_for_session(
            store, files, pid=uuid.uuid4().hex, claimed_at=time.time()
        )
    assert e.value.code == "secret"
    assert _uploads() == []


def test_a_deleted_conversation_hands_nothing_over(store):
    files = _files(store, ("contract.pdf", PDF))
    ask_store.delete(store)
    with pytest.raises(hq_handoff_files.Refused):
        hq_handoff_files.copy_for_session(
            store, files, pid=uuid.uuid4().hex, claimed_at=time.time()
        )
    assert _uploads() == []


def _park_inside_fence(monkeypatch, at: int):
    """Make the copy wait INSIDE the fence just before file ``at``; returns (parked, release)."""
    parked, release = threading.Event(), threading.Event()
    real = hq_handoff_files._copy_one

    def copy_one(cid, f, prefix, i):
        if i == at:
            parked.set()
            assert release.wait(10)
        return real(cid, f, prefix, i)

    monkeypatch.setattr(hq_handoff_files, "_copy_one", copy_one)
    return parked, release


def test_a_delete_during_a_parked_copy_waits_for_the_fence_and_the_batch_is_refused_whole(
    store, monkeypatch
):
    """The cutoff: the batch re-checks the conversation and each file inside the fence. A delete
    that lands mid-batch waits for the fence before it removes any blob, and the files still to
    be checked see the conversation gone: the WHOLE batch is refused and file 1's copy removed."""
    files = _files(store, ("meter.png", PNG), ("contract.pdf", PDF))
    parked, release = _park_inside_fence(monkeypatch, at=1)
    box: dict = {}

    def run():
        try:
            box["out"] = hq_handoff_files.copy_for_session(
                store, files, pid=uuid.uuid4().hex, claimed_at=time.time()
            )
        except hq_handoff_files.Refused as e:
            box["refused"] = e

    t = threading.Thread(target=run)
    t.start()
    assert parked.wait(10)
    deleted = threading.Event()
    d = threading.Thread(target=lambda: (ask_store.delete(store), deleted.set()))
    d.start()
    assert not deleted.wait(0.5), "the delete must wait for the copy's fence"
    blob_dir = ask_attachments.attachments_dir(store)
    assert any(p.name == files[0]["id"] for p in blob_dir.iterdir())
    release.set()
    t.join(10)
    d.join(10)
    assert deleted.is_set()
    assert "refused" in box and box["refused"].code == "gone"
    assert _uploads() == []


def test_a_delete_after_the_last_file_was_checked_waits_and_the_copies_stand(store, monkeypatch):
    files = _files(store, ("contract.pdf", PDF))
    parked, release = threading.Event(), threading.Event()
    real_commit = upload.commit_staged_as

    def commit(staged, name):
        parked.set()
        assert release.wait(10)
        return real_commit(staged, name)

    monkeypatch.setattr(upload, "commit_staged_as", commit)
    box: dict = {}
    t = threading.Thread(
        target=lambda: box.update(
            out=hq_handoff_files.copy_for_session(
                store, files, pid=uuid.uuid4().hex, claimed_at=time.time()
            )
        )
    )
    t.start()
    assert parked.wait(10)
    d = threading.Thread(target=ask_store.delete, args=(store,))
    d.start()
    release.set()
    t.join(10)
    d.join(10)
    (stored,) = box["out"]
    assert (upload.uploads_dir() / stored).read_bytes() == PDF


def test_at_most_two_handoffs_copy_at_once(store, monkeypatch):
    files = _files(store, ("contract.pdf", PDF))
    inside, peak, lock = [0], [0], threading.Lock()
    gate = threading.Event()
    real = hq_handoff_files._copy_one

    def copy_one(cid, f, prefix, i):
        with lock:
            inside[0] += 1
            peak[0] = max(peak[0], inside[0])
        gate.wait(0.3)
        try:
            return real(cid, f, prefix, i)
        finally:
            with lock:
                inside[0] -= 1

    monkeypatch.setattr(hq_handoff_files, "_copy_one", copy_one)
    # Separate conversations: the fence is per conversation, the limit is server-wide.
    convs = [store] + [ask_store.create() for _ in range(3)]
    batches = [files] + [_files(c, ("contract.pdf", PDF)) for c in convs[1:]]
    threads = [
        threading.Thread(
            target=hq_handoff_files.copy_for_session,
            args=(c, b),
            kwargs={"pid": uuid.uuid4().hex, "claimed_at": time.time()},
        )
        for c, b in zip(convs, batches, strict=True)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert peak[0] == hq_handoff_files.MAX_CONCURRENT == 2


# ---- the store ----------------------------------------------------------------------------------


def _entry(**extra) -> dict:
    return {
        "id": uuid.uuid4().hex,
        "turn_id": str(uuid.uuid4()),
        "kind": "session",
        "state": "pending",
        "engine": "claude-api",
        "project_id": "p1",
        "project": "WG",
        "cwd": "/srv/wg",
        "real": "/srv/wg",
        "brief": BRIEF,
        "bypass_default": False,
        "bypass": None,
        "runtime": "api",
        **extra,
    }


def test_a_card_binds_its_files_and_its_view_shows_names_never_ids(store):
    files = _files(store, ("meter.png", PNG), ("contract.pdf", PDF))
    entry = _entry(files=files)
    ask_proposals.add(store, entry)
    row = ask_proposals._row(store, entry["id"])
    assert row["files"] == files
    shown = ask_proposals.view(row)["files"]
    assert shown == [{"name": f["name"], "kind": f["kind"], "size": f["size"]} for f in files]
    assert not any("id" in f for f in shown)


@pytest.mark.parametrize(
    "files",
    [
        [{"id": "nothex", "name": "a", "kind": "other", "size": 1}],
        [{"id": "a" * 32, "name": "a", "kind": "script", "size": 1}],
        [{"id": "a" * 32, "name": "a", "kind": "other", "size": -1}],
        [{"id": "a" * 32, "name": "a", "kind": "other", "size": 1, "path": "/etc"}],
        [{"id": "a" * 32, "name": "a", "kind": "other", "size": 1}] * 2,
        [{"id": f"{i:032x}", "name": "a", "kind": "other", "size": 1} for i in range(5)],
    ],
)
def test_the_store_refuses_malformed_files(store, files):
    with pytest.raises(ValueError):
        ask_proposals.add(store, _entry(files=files))


def test_files_ride_only_on_an_api_card(store):
    entry = _entry(files=[{"id": "a" * 32, "name": "a.pdf", "kind": "other", "size": 1}])
    del entry["runtime"]
    with pytest.raises(ValueError, match="API sessions only"):
        ask_proposals.add(store, entry)


def test_only_a_send_operation_carries_files(store):
    op = {
        "id": uuid.uuid4().hex,
        "turn_id": str(uuid.uuid4()),
        "kind": "operation",
        "state": "pending",
        "op": "session.interrupt",
        "target": "codex-api:" + str(uuid.uuid4()),
        "binding": "0" * 64,
        "fields": {},
        "facts": {},
        "files": [{"id": "a" * 32, "name": "a.pdf", "kind": "other", "size": 1}],
    }
    with pytest.raises(ValueError, match="only a send"):
        ask_proposals.add(store, op)


# ---- the tools ----------------------------------------------------------------------------------


def _turn(shared: list[dict]) -> types.SimpleNamespace:
    return types.SimpleNamespace(attachments=shared)


@pytest.mark.anyio
async def test_a_terminal_session_with_files_is_refused_as_a_whole():
    with pytest.raises(ask_orchestrator._ToolRefused) as e:
        await ask_orchestrator._handoff_files(
            _turn(_shared(1)),
            {"attachment_indexes": [0]},
            {"id": "claude", "name": "Claude Code"},
            False,
        )
    assert e.value.code == "not_api"


@pytest.mark.anyio
async def test_a_client_that_takes_no_attachments_is_refused(monkeypatch):
    monkeypatch.setattr(runtime, "takes_attachments", lambda _e: False)
    with pytest.raises(ask_orchestrator._ToolRefused) as e:
        await ask_orchestrator._handoff_files(
            _turn(_shared(1)), {"attachment_indexes": [0]}, {"id": "x", "name": "Chat"}, True
        )
    assert e.value.code == "no_attachments"


@pytest.mark.anyio
async def test_no_indexes_is_no_files_even_for_a_terminal():
    for raw in (None, []):
        args = {} if raw is None else {"attachment_indexes": raw}
        assert await ask_orchestrator._handoff_files(_turn([]), args, {"name": "t"}, False) == []


def test_the_native_clients_take_attachments(host):
    assert runtime.takes_attachments(CLAUDE)


@pytest.mark.parametrize("name", ["propose_session", "spawn", "steer", "propose_session_change"])
def test_every_tool_that_hands_files_over_lets_the_model_name_them(name):
    """The tool specs refuse unknown properties, so a tool that reads attachment_indexes must
    declare it or the model can never pass it."""
    params = ask_orchestrator.TOOLS[name].spec["function"]["parameters"]
    assert params["additionalProperties"] is False
    prop = params["properties"]["attachment_indexes"]
    assert prop["type"] == "array" and prop["items"] == {"type": "integer"}


# ---- starting a session with files (the real path) ----------------------------------------------


@pytest.fixture
def api(host, project, tmp_path, monkeypatch):
    """`test_ask_api_sessions`' setting for a card start: the store under `tmp_path`, HQ allowed to
    propose, project p1 resolving to the fake child's work folder."""
    monkeypatch.setenv("AGENT_SESSIONS_ASK_DIR", str(tmp_path / "ask"))
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))
    prefs.set_orchestrator({"enabled": True, "autonomy": "suggest"})
    prefs.set_agent_defaults({"bypass": False})

    def resolve(pid, *, index=None):
        if pid == "p1":
            return {"id": "p1", "name": "WG", "cwd": str(project)}, ""
        return None, "the chosen project no longer exists"

    monkeypatch.setattr(mission_targets, "resolve_chosen_project", resolve)
    monkeypatch.setattr(automation_runner, "folder_ok", lambda _p: (True, ""))
    ask_proposals._TASKS.clear()
    yield
    ask_proposals._TASKS.clear()


def _files_card(project, *items: tuple[str, bytes]) -> tuple[str, str, list[dict]]:
    cid, pid = _card(project)
    files = _files(cid, *items)
    ask_proposals._update(cid, pid, files=files)
    return cid, pid, files


@pytest.mark.anyio
async def test_a_tap_starts_the_session_and_its_first_turn_carries_the_files(api, project):
    _cid, pid, files = _files_card(project, ("meter.png", PNG), ("contract.pdf", PDF))
    view = await _tap(pid)
    assert view["state"] == ask_proposals.STARTED, view
    assert [f["name"] for f in view["files"]] == ["meter.png", "contract.pdf"]
    key, brief_id = _key(pid)
    snap = await runtime.snapshot(key)
    first = next(t for t in snap["turns"] if t["turn_id"] == brief_id)
    _s, settled = await settle(key, brief_id)
    assert [(a["name"].split("-", 1)[1], a["mime"]) for a in first["attachments"]] == [
        ("meter.png", "image/png"),
        ("contract.pdf", "application/octet-stream"),
    ]
    # The picture went inline and the document as a path to read.
    assert settled["reply"].startswith("echo:IMAGES:1:")
    copies = [a["stored"] for a in first["attachments"]]
    assert str(upload.uploads_dir() / copies[1]) in settled["reply"]
    assert ask_proposals._row(_cid, pid)["copies"] == copies
    await runtime.stop(key)


@pytest.mark.anyio
async def test_a_file_taken_back_before_the_tap_fails_the_card_and_creates_nothing(api, project):
    cid, pid, files = _files_card(project, ("meter.png", PNG), ("bank.png", PNG + b"!"))
    assert ask_attachments.discard(cid, files[1]["id"])
    view = await _tap(pid)
    assert view["state"] == ask_proposals.FAILED, view
    assert "bank.png" in view["reason"] and "nothing was started" in view["reason"]
    key, _b = _key(pid)
    assert not await runtime.may_have_worker(key)
    assert _uploads() == []


@pytest.mark.anyio
async def test_a_first_turn_refused_after_the_create_says_both_and_discards_the_copies(
    api, project, monkeypatch
):
    """Created, then refused at the first turn: the card says the session exists and its first
    message was not sent; nothing carried the copies, so they go."""
    _cid, pid, _files_ = _files_card(project, ("contract.pdf", PDF))
    real_create = runtime.create_session

    async def create_then_withdraw(*a, **kw):
        out = await real_create(*a, **kw)
        prefs.set_orchestrator({"enabled": False, "autonomy": "suggest"})
        return out

    monkeypatch.setattr(runtime, "create_session", create_then_withdraw)
    view = await _tap(pid)
    assert view["state"] in (ask_proposals.FAILED, ask_proposals.STALE), view
    assert _uploads() == []


@pytest.mark.anyio
async def test_an_unknown_first_turn_keeps_its_copies_and_is_never_resent(
    api, project, monkeypatch
):
    _cid, pid, _files_ = _files_card(project, ("contract.pdf", PDF))

    async def lost(*_a, **_kw):
        raise runtime.StructuredError(504, "the answer was lost")

    monkeypatch.setattr(runtime, "submit_turn", lost)
    view = await _tap(pid)
    assert view["state"] == ask_proposals.UNCONFIRMED, view
    assert len(_uploads()) == 1
    key, _b = _key(pid)
    await runtime.stop(key)


@pytest.mark.anyio
async def test_the_same_launch_replayed_carries_the_same_copies(api, project):
    """Defence in depth under the claim: `hq_start` twice for one card with the same copies sends
    one first turn, bound to one attachment identity."""
    cid, pid, files = _files_card(project, ("contract.pdf", PDF))
    copies = await asyncio.to_thread(
        hq_handoff_files.copy_for_session, cid, files, pid=pid, claimed_at=1_765_000_000
    )
    again = await asyncio.to_thread(
        hq_handoff_files.copy_for_session, cid, files, pid=pid, claimed_at=1_765_000_000
    )
    assert again == copies
    kw = dict(
        proposal_id=pid,
        engine=CLAUDE,
        cwd=str(project),
        brief=BRIEF,
        on_key=lambda _k: None,
        check=lambda: (True, ""),
        attachments=copies,
    )
    first = await mission_structured.hq_start(**kw)
    second = await mission_structured.hq_start(**kw)
    assert first.briefed and second.key == first.key
    key, brief_id = _key(pid)
    snap = await runtime.snapshot(key)
    assert [t["turn_id"] for t in snap["turns"] if t.get("kind") != "agent"] == [brief_id]
    await runtime.stop(key)


@pytest.mark.anyio
async def test_a_tap_and_an_hq_act_race_starts_one_session_with_one_copy_set(api, project):
    _cid, pid, _files_ = _files_card(project, ("contract.pdf", PDF))
    results = await asyncio.gather(
        ask_proposals.decide(pid, "start", bypass=False, registry=None),
        ask_proposals.decide(pid, "start", bypass=False, registry=None),
        return_exceptions=True,
    )
    task = ask_proposals._TASKS.get(pid)
    if task is not None:
        await task
    assert sum(1 for r in results if isinstance(r, tuple) and r[0] == 202) == 1, results
    assert len(_uploads()) == 1
    key, _b = _key(pid)
    await runtime.stop(key)


# ---- sending files to a driven session (an HQ turn) ---------------------------------------------


def test_a_send_with_files_carries_them_into_the_driven_session(app, ai, host, project, fleet):
    """A turn with shared files is untrusted (D4, #2398 §6), so its send acts only where the
    Commander let HQ act after untrusted text; the authority rules are unchanged."""
    from agent_sessions import hq_authority
    from drive_harness import card_row

    _set(reversible="act", starts="act")
    rev = hq_authority.view()["revision"]
    hq_authority.update({"revision": rev, "untrusted": {"starts": True}})
    key = new_session(project)
    cid = app.new()
    drive_from(key, cid)
    fleet["cards"] = [card_row(key)]
    pdf = _publish(cid, "contract.pdf", PDF)
    script = ai(
        call(
            "propose_session_change",
            {"action": "send", "key": key, "message": "File this.", "attachment_indexes": [0]},
            cid="s",
        ),
        answer("Sent."),
    )
    assert app.ask(cid, "file the contract", attachments=[pdf["id"]]).status_code == 200
    got = result(script, "s")
    row = card(cid, "session.send")
    assert got.get("ran") == "done", (row.get("reason"), row.get("outcome"))
    assert got["files"] == ["contract.pdf"]  # HQ reads back what travelled
    assert [f["name"] for f in row["files"]] == ["contract.pdf"]
    snap = asyncio.run(runtime.snapshot(key))
    (sent,) = [t for t in snap["turns"] if t.get("text") == "File this."]
    assert [a["stored"] for a in sent["attachments"]] == row["copies"]
    assert (upload.uploads_dir() / row["copies"][0]).read_bytes() == PDF


def test_hq_reads_back_the_names_of_the_files_its_start_card_hands_over(
    app, ai, world, monkeypatch
):
    """HQ's tool result names the files (#2572), not only the card."""
    from test_ask_orchestrator import calls
    from test_ask_sessions import BRIEF as START_BRIEF

    monkeypatch.setattr(ask_proposals, "is_api", lambda _e: True)
    monkeypatch.setattr(runtime, "takes_attachments", lambda _e: True)
    cid = app.new()
    pdf = _publish(cid, "contract.pdf", PDF)
    args = {"project_index": 0, "engine_index": 0, "brief": START_BRIEF, "attachment_indexes": [0]}
    script = ai(
        calls(("list_projects", {}), ("list_agents", {})),
        call("propose_session", args, cid="s"),
        answer("It waits for you."),
    )
    assert app.ask(cid, "start one with the contract", attachments=[pdf["id"]]).status_code == 200
    got = result(script, "s")
    assert got.get("proposed") is True, got
    assert got["files"] == ["contract.pdf"]


def _send_with_file(app, ai, project, fleet) -> tuple[str, str]:
    """An HQ send of one shared PDF that acts at once (D4's untrusted switch on)."""
    from agent_sessions import hq_authority
    from drive_harness import card_row

    _set(reversible="act", starts="act")
    rev = hq_authority.view()["revision"]
    hq_authority.update({"revision": rev, "untrusted": {"starts": True}})
    key = new_session(project)
    cid = app.new()
    drive_from(key, cid)
    fleet["cards"] = [card_row(key)]
    pdf = _publish(cid, "contract.pdf", PDF)
    ai(
        call(
            "propose_session_change",
            {"action": "send", "key": key, "message": "File this.", "attachment_indexes": [0]},
            cid="s",
        ),
        answer("Done."),
    )
    assert app.ask(cid, "file the contract", attachments=[pdf["id"]]).status_code == 200
    return key, cid


def test_a_send_the_worker_took_but_never_acknowledged_keeps_its_files(
    app, ai, host, project, fleet, monkeypatch
):
    """The worker queues the turn, then the acknowledgement is lost (the native transport's 503
    "may still be applied"). The card never says nothing was sent, and the copies the queued
    turn points at stay, still admissible when the worker prepares it."""
    from agent_sessions import native_attachments

    real = runtime.submit_turn

    async def took_then_lost(key, **kw):
        await real(key, **kw)
        raise runtime.StructuredError(
            503, "the native worker connection was lost; the request may still be applied"
        )

    monkeypatch.setattr(runtime, "submit_turn", took_then_lost)
    key, cid = _send_with_file(app, ai, project, fleet)
    row = card(cid, "session.send")
    assert row["state"] == "unconfirmed", (row.get("reason"), row.get("outcome"))
    assert "Nothing was sent" not in (row.get("outcome") or "")
    assert "never sent twice" in row["outcome"]
    snap = asyncio.run(runtime.snapshot(key))
    (sent,) = [t for t in snap["turns"] if t.get("text") == "File this."]
    assert [a["stored"] for a in sent["attachments"]] == row["copies"]
    assert (upload.uploads_dir() / row["copies"][0]).read_bytes() == PDF
    # Still usable: the worker's preparation re-hashes the copy and hands the agent its path.
    text, _pictures = native_attachments.prepare(
        "File this.", native_attachments.admit(row["copies"], images=True)
    )
    assert str(upload.uploads_dir() / row["copies"][0]) in text


def test_a_send_the_worker_refused_removes_its_copies(app, ai, host, project, fleet, monkeypatch):
    """A refusal the worker answered (a 4xx) is proof nothing was taken: the copies go."""

    async def refused(key, **kw):
        raise runtime.StructuredError(409, "the session is not taking messages")

    monkeypatch.setattr(runtime, "submit_turn", refused)
    _key, cid = _send_with_file(app, ai, project, fleet)
    row = card(cid, "session.send")
    assert row["state"] == "failed", (row.get("reason"), row.get("outcome"))
    assert _uploads() == []


@pytest.fixture
def live(auth_cfg):
    """One event loop for the whole test, so the confirm's run outlives its POST."""
    from test_ask_sessions import Live

    a = Live(auth_cfg)
    try:
        yield a
    finally:
        a.close()


def test_a_send_whose_file_was_taken_back_fails_and_sends_nothing(live, ai, host, project, fleet):
    from drive_harness import card_row, users

    app = live

    _set(reversible="act", starts="act")  # D4: a turn with shared files stays a card
    key = new_session(project)
    cid = app.new()
    drive_from(key, cid)
    fleet["cards"] = [card_row(key)]
    pdf = _publish(cid, "contract.pdf", PDF)
    ai(
        call(
            "propose_session_change",
            {"action": "send", "key": key, "message": "File this.", "attachment_indexes": [0]},
            cid="s",
        ),
        answer("It waits for you."),
    )
    app.ask(cid, "file the contract", attachments=[pdf["id"]])
    row = card(cid, "session.send")
    assert row["state"] == "pending"
    # Taken back after the card, before the confirm (the tombstone is what a take-back writes).
    ask_attachments._tombstone(cid, pdf["id"]).touch()
    r = app.c.post(
        f"/api/ask/proposals/{row['id']}/decide",
        json={"decision": "confirm"},
        headers=app.hdr,
    )
    assert r.status_code in (200, 202), r.text
    end = time.monotonic() + 10
    # Read through the app (as `test_ask_operations._settled` does): the run settles on its loop.
    while (done := card(cid, "session.send"))["state"] == "deciding" and time.monotonic() < end:
        app.get(cid)
        time.sleep(0.05)
    assert done["state"] == "failed", done
    assert "contract.pdf" in done["outcome"] and "Nothing was sent" in done["outcome"]
    assert "File this." not in users(project)
    assert _uploads() == []
