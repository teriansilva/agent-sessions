"""The verified-read cache keeps hot files through full inventory scans (#2680)."""

import json
from collections import OrderedDict

import pytest

from agent_sessions import native_state as state


@pytest.fixture
def reads(monkeypatch):
    monkeypatch.setattr(state, "_READ_CACHE", OrderedDict())
    monkeypatch.setattr(state, "_READ_MISSES", set())
    monkeypatch.setattr(state, "_READ_CACHE_SETTLE_S", 0.0)
    verified = []
    read = state.storage.read

    def counted(path, **kwargs):
        verified.append(path)
        return read(path, **kwargs)

    monkeypatch.setattr(state.storage, "read", counted)
    return verified


def test_a_scan_just_past_capacity_does_not_evict_the_whole_inventory(tmp_path, reads):
    # No fsync storm: the files start already settled and read through real verification.
    paths = [tmp_path / f"{n}.json" for n in range(state._READ_CACHE_MAX + 104)]
    for path in paths:
        path.write_text('{"closed": true}')
        path.chmod(0o600)
        assert state.read(path) == {"closed": True}
    assert reads == paths
    for _ in range(3):
        reads.clear()
        for path in paths:
            assert state.read(path) == {"closed": True}
        assert len(reads) <= len(paths) // 4
        assert len(state._READ_CACHE) <= state._READ_CACHE_MAX


def test_a_new_hot_key_joins_a_full_cache_and_still_revalidates(tmp_path, reads, monkeypatch):
    monkeypatch.setattr(state, "_READ_CACHE_MAX", 8)
    for n in range(8):
        path = tmp_path / f"{n}.json"
        path.write_text("{}")
        path.chmod(0o600)
        state.read(path)
    hot = tmp_path / "hot.json"
    hot.write_text('{"workers": ["a"]}')
    hot.chmod(0o600)
    reads.clear()
    for _ in range(10):
        row = state.read(hot)
        assert row == {"workers": ["a"]}
        row["workers"].append("b")
    assert len(reads) <= 2
    assert len(state._READ_CACHE) == 8
    replacement = tmp_path / "replacement.json"
    replacement.write_text('{"workers": []}')
    replacement.chmod(0o600)
    replacement.replace(hot)
    assert state.read(hot) == {"workers": []}
    hot.unlink()
    assert state.read(hot) is None
    assert str(hot) not in state._READ_CACHE


@pytest.mark.parametrize("text", ["x" * 245_760, "😃" * 3000], ids=["large", "unicode"])
def test_large_or_expanded_payloads_do_not_evict_a_small_record(tmp_path, reads, monkeypatch, text):
    monkeypatch.setattr(state, "_READ_CACHE_MAX", 1)
    small = tmp_path / "small.json"
    small.write_text("{}")
    small.chmod(0o600)
    assert state.read(small) == {}
    large = tmp_path / "large.json"
    large.write_text(json.dumps({"text": text}, ensure_ascii=False))
    large.chmod(0o600)
    for _ in range(2):
        assert state.read(large) == {"text": text}
        assert state.read(small) == {}
    assert reads == [small, large, large]
    assert list(state._READ_CACHE) == [str(small)]
