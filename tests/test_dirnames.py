"""One interpreter-lock release per few thousand entries, with `os.listdir`'s names and errors."""

from __future__ import annotations

import os
import sys

import pytest

from agent_sessions import dirnames, native_state

linux = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="getdents64 is Linux only")


def _fill(tmp_path, count):
    for n in range(count):
        (tmp_path / f"claude_{n:04d}.lock").touch()


def test_the_names_are_listdirs_names(tmp_path):
    _fill(tmp_path, 20)
    (tmp_path / ".hidden").touch()
    (tmp_path / "ein Verzeichnis ä").mkdir()
    (tmp_path / ("x" * 255)).touch()
    os.close(os.open(os.fsencode(tmp_path) + b"/not-utf8-\xff", os.O_CREAT | os.O_WRONLY, 0o600))
    assert sorted(dirnames.names(tmp_path)) == sorted(os.listdir(tmp_path))


def test_an_empty_directory_has_no_names(tmp_path):
    assert dirnames.names(tmp_path) == []


@linux
def test_a_directory_larger_than_one_buffer_is_read_whole(tmp_path, monkeypatch):
    monkeypatch.setattr(dirnames, "_BUFFER_BYTES", 1024)
    _fill(tmp_path, 300)
    assert sorted(dirnames.names(tmp_path)) == sorted(os.listdir(tmp_path))


@linux
def test_a_thousand_entries_take_two_kernel_calls_not_a_thousand(tmp_path, monkeypatch):
    """#2877: every call is one release of the interpreter lock, up to 5 ms each in a busy app."""
    _fill(tmp_path, 1000)
    calls = []
    real = dirnames._getdents64
    monkeypatch.setattr(dirnames, "_getdents64", lambda *a: calls.append(a) or real(*a))
    assert len(dirnames.names(tmp_path)) == 1000
    assert len(calls) == 2  # the entries, then the end of the directory


def test_missing_and_not_a_directory_raise_as_listdir_does(tmp_path):
    (tmp_path / "file").touch()
    with pytest.raises(FileNotFoundError):
        dirnames.names(tmp_path / "gone")
    with pytest.raises(NotADirectoryError):
        dirnames.names(tmp_path / "file")


@linux
def test_a_failing_kernel_call_raises_and_never_returns_a_partial_list(tmp_path, monkeypatch):
    _fill(tmp_path, 3)
    monkeypatch.setattr(dirnames, "_getdents64", lambda *a: -1)
    with pytest.raises(OSError):
        dirnames.names(tmp_path)


def test_without_getdents_it_is_listdir(tmp_path, monkeypatch):
    _fill(tmp_path, 5)
    monkeypatch.setattr(dirnames, "_getdents64", None)
    assert sorted(dirnames.names(tmp_path)) == sorted(os.listdir(tmp_path))


def test_paths_keeps_only_the_suffix(tmp_path):
    _fill(tmp_path, 2)
    (tmp_path / "claude-1.sock").touch()
    assert dirnames.paths(tmp_path, ".sock") == [tmp_path / "claude-1.sock"]


def test_a_record_store_never_created_is_empty_and_an_unlistable_one_raises(tmp_path, monkeypatch):
    assert native_state.record_paths(tmp_path / "gone") == []

    def denied(_path):
        raise PermissionError(13, "denied")

    monkeypatch.setattr(dirnames, "names", denied)
    with pytest.raises(PermissionError):
        native_state.record_paths(tmp_path)
