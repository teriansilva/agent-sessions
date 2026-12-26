"""`native_state.read` serves an unchanged, already verified file version from memory.

Every list poll and background pass re-read every API session record (closed ones included) and
its worker's sidecars through a full verified open — the app's main steady CPU cost. A version is
served from the cache only while its identity (device, inode, size, mtime, ctime) is unchanged,
and only once it has settled; any rewrite, chmod or ACL change goes back through verification.
"""

from __future__ import annotations

import os
import uuid

import pytest

from agent_sessions import native_state
from agent_sessions.plugins import provenance, storage


@pytest.fixture(autouse=True)
def _fresh_cache(monkeypatch):
    monkeypatch.setattr(native_state, "_READ_CACHE", {})
    # A test's files are always younger than the real settle window; it has its own test.
    monkeypatch.setattr(native_state, "_READ_CACHE_SETTLE_S", 0.0)


@pytest.fixture
def counted(monkeypatch):
    calls = []
    real = storage.read

    def read(path, **kw):
        calls.append(path)
        return real(path, **kw)

    monkeypatch.setattr(storage, "read", read)
    return calls


def _record(doc: dict):
    sid = str(uuid.uuid4())
    native_state.write_session(sid, doc)
    return sid, native_state.session_path(sid)


def test_an_unchanged_version_is_verified_once(counted):
    sid, path = _record({"session_key": "claude-api:x", "closed": True})
    assert native_state.read_session(sid) == {"session_key": "claude-api:x", "closed": True}
    assert native_state.read_session(sid) == {"session_key": "claude-api:x", "closed": True}
    assert counted == [path]


def test_a_rewrite_is_read_again(counted):
    sid, path = _record({"closed": False})
    native_state.read_session(sid)
    native_state.write_session(sid, {"closed": True})
    assert native_state.read_session(sid) == {"closed": True}
    assert counted == [path, path]


def test_a_permission_change_goes_back_through_verification(counted):
    sid, path = _record({"closed": False})
    native_state.read_session(sid)
    os.chmod(path, 0o644)  # ctime moves: the cached version is not trusted any more
    with pytest.raises(native_state.StateError):
        native_state.read_session(sid)
    assert len(counted) == 2


def test_a_caller_cannot_change_what_the_next_one_reads():
    sid, _ = _record({"workers": ["a"]})
    first = native_state.read_session(sid)
    first["workers"].append("b")
    first["closed"] = True
    assert native_state.read_session(sid) == {"workers": ["a"]}


def test_a_version_younger_than_the_settle_window_is_never_cached(counted, monkeypatch):
    monkeypatch.setattr(native_state, "_READ_CACHE_SETTLE_S", 3600.0)
    sid, path = _record({"closed": False})
    native_state.read_session(sid)
    native_state.read_session(sid)
    assert counted == [path, path]


def test_a_missing_file_is_not_cached(counted):
    sid = str(uuid.uuid4())
    native_state.ensure_dir(native_state.root())
    assert native_state.read_session(sid) is None
    native_state.write_session(sid, {"closed": False})
    assert native_state.read_session(sid) == {"closed": False}


def test_a_symlinked_record_is_never_served_from_the_cache(counted, tmp_path):
    sid, path = _record({"closed": False})
    native_state.read_session(sid)
    target = tmp_path / "elsewhere.json"
    target.write_text('{"closed": true}')
    os.chmod(target, 0o600)
    os.replace(path, tmp_path / "moved.json")
    os.symlink(target, path)
    with pytest.raises((native_state.StateError, provenance.ProvenanceError)):
        native_state.read_session(sid)


@pytest.fixture
def fresh_root_check(monkeypatch):
    monkeypatch.setattr(storage, "_ROOT_CHECKED", None)


def test_a_changed_plugin_state_path_is_checked_at_once(fresh_root_check, monkeypatch, tmp_path):
    artifacts = tmp_path / "artifacts"
    monkeypatch.setenv("AGENT_SESSIONS_PLUGINS_DIR", str(artifacts))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGIN_STATE_DIR", str(tmp_path / "state"))
    assert storage.root() == (tmp_path / "state").absolute()
    monkeypatch.setenv("AGENT_SESSIONS_PLUGIN_STATE_DIR", str(artifacts / "state"))
    with pytest.raises(storage.StateError, match="outside the artifact directory"):
        storage.root()


def test_the_same_paths_are_checked_again_after_the_memo_expires(
    fresh_root_check, monkeypatch, tmp_path
):
    artifacts = tmp_path / "artifacts"
    (artifacts / "inside").mkdir(parents=True)
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setenv("AGENT_SESSIONS_PLUGINS_DIR", str(artifacts))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGIN_STATE_DIR", str(state))
    clock = [1000.0]
    monkeypatch.setattr(storage.time, "monotonic", lambda: clock[0])
    assert storage.root() == state.absolute()
    # The same configured path now resolves into the artifact directory.
    state.rmdir()
    state.symlink_to(artifacts / "inside")
    clock[0] += storage._ROOT_CHECK_TTL_S - 0.1
    assert storage.root() == state.absolute()  # within the memo: not resolved again
    clock[0] += 0.2
    with pytest.raises(storage.StateError, match="outside the artifact directory"):
        storage.root()
