"""#2821 Phase 1: single-session reads never walk every store, and every walk is coordinated.

* ``GET /api/sessions/<key>`` answers through the provider's own ``lookup`` (``lookup_listed``):
  no walk, the listing's row shape, the hard scope and the ownership filter unchanged, and a miss
  is authoritative (no invalidation, no re-walk).
* Membership read for an archive is a walk that STARTED after the request, never the sidebar's
  TTL snapshot.
* ``scan_all_checked`` is single-flight, but a caller only ever joins a walk that started after it
  asked, and a completed earlier result is never handed out.
"""

from __future__ import annotations

import threading
import time

import pytest

from agent_sessions import engines, perfstats, prefs, project_dirs
from agent_sessions.engines import registry
from agent_sessions.routes import sessions as sessions_routes
from agent_sessions.scanner import Session
from test_api import _client, _login
from test_native_deeplink import _own, stores  # noqa: F401 — `stores` is a fixture

_KEY = "claude:11111111-1111-1111-1111-111111111111"
_CWD = "/home/user/claude/repo-a"


@pytest.fixture
def open_scope(monkeypatch):
    monkeypatch.setattr(project_dirs, "effective_roots", lambda: [])
    monkeypatch.setattr(prefs, "get_folder_exclusions", lambda: [])


@pytest.fixture
def client(auth_cfg):
    c = _client(auth_cfg)
    _login(c, auth_cfg)
    return c


# --- single-session reads ------------------------------------------------------------------------


def test_opening_a_session_reads_it_by_lookup_and_walks_nothing(fake_jsonl, open_scope, client):
    perfstats.reset()
    r = client.get(f"/api/sessions/{_KEY}")
    assert r.status_code == 200
    assert r.json()["id"] == _KEY
    counts = perfstats.counts()
    assert counts["walk_plain"] == 0, "opening one session walked every store"
    assert counts["lookup_single"] >= 1
    assert counts["lookup_fallback"] == 0


def test_the_looked_up_row_is_the_listing_row(fake_jsonl, open_scope, client):
    """Parity (#867): every field the list row carries reads the same on the detail row. The
    detail-only facts (filled only by the lookup, `null` meaning "not read here" in the list) are
    named, so a new divergence fails here."""
    listed = {s["id"]: s for s in client.get("/api/sessions?limit=100").json()["sessions"]}
    row = client.get(f"/api/sessions/{_KEY}").json()
    detail_only = {"model_effective", "assessment", "memory_pressure", "agent_report"}
    shared = (set(listed[_KEY]) & set(row)) - detail_only
    assert {k: row[k] for k in shared} == {k: listed[_KEY][k] for k in shared}


def test_a_miss_is_authoritative_no_invalidation_and_no_walk(
    fake_jsonl, open_scope, client, monkeypatch
):
    """A lookup reads the store fresh, so its miss needs no re-walk to confirm it, even with the
    re-walk permit free."""
    monkeypatch.setattr(sessions_routes, "_last_miss_rewalk", 0.0)
    invalidations = []
    real = engines.invalidate_scan_cache
    monkeypatch.setattr(engines, "invalidate_scan_cache", lambda: (invalidations.append(1), real()))
    perfstats.reset()
    r = client.get("/api/sessions/claude:99999999-9999-9999-9999-999999999999")
    assert r.status_code == 404
    assert invalidations == []
    assert perfstats.counts()["walk_plain"] == 0


def test_a_session_that_lands_after_a_warm_snapshot_opens_at_once(fake_jsonl, open_scope, client):
    """Created outside the app after the sidebar's snapshot was taken: the lookup sees it, no
    re-walk needed (the case #867's miss re-walk existed for)."""
    engines.set_scan_cache_ttl(60)
    try:
        assert client.get("/api/sessions?limit=100").status_code == 200  # warms the snapshot
        proj = fake_jsonl / ".claude" / "projects" / "-home-user-claude-repo-a"
        late = proj / "66666666-6666-6666-6666-666666666666.jsonl"
        late.write_text('{"type":"user","message":{"content":"landed late"}}\n')
        r = client.get("/api/sessions/claude:66666666-6666-6666-6666-666666666666")
        assert r.status_code == 200
    finally:
        engines.set_scan_cache_ttl(0)


def test_an_excluded_folder_stays_unnameable_through_the_lookup(fake_jsonl, client, monkeypatch):
    """The hard boundary still applies to a looked-up row: excluded reads as unknown."""
    monkeypatch.setattr(project_dirs, "effective_roots", lambda: [])
    monkeypatch.setattr(prefs, "get_folder_exclusions", lambda: [])
    ok = client.get(f"/api/sessions/{_KEY}")
    assert ok.status_code == 200
    cwd = ok.json()["cwd"]
    monkeypatch.setattr(prefs, "get_folder_exclusions", lambda: [cwd])
    assert client.get(f"/api/sessions/{_KEY}").status_code == 404


def test_lookup_listed_keeps_an_owned_history_hidden(stores):  # noqa: F811 — the fixture
    """The listing's ownership filter applies to the single-key read: an API session's bound
    history is not listed, so it is not looked up either (the route then asks the ledger)."""
    native = "24c5e209-0000-4000-8000-0000000000aa"
    proj = stores / ".claude" / "projects" / "-work-proj"
    proj.mkdir(parents=True)
    (proj / f"{native}.jsonl").write_text('{"type":"user","message":{"content":"owned"}}\n')
    assert registry.lookup_listed("claude", native) is not None  # unowned: listed
    _own("claude", "claude-api", native)
    assert (proj / f"{native}.jsonl").exists()  # still on disk
    assert registry.lookup_listed("claude", native) is None  # but hidden, as in the list
    assert all(s.uuid != native for s in engines.scan_all_cached())


def test_lookup_listed_is_exact_and_lists_nothing_for_an_unknown_engine(fake_jsonl):
    assert registry.lookup_listed("claude", _KEY.partition(":")[2]).uuid == _KEY.partition(":")[2]
    assert registry.lookup_listed("claude", "99999999-9999-9999-9999-999999999999") is None
    assert registry.lookup_listed("no-such-engine", "x") is None


def test_a_raising_lookup_falls_back_to_the_snapshot(fake_jsonl, monkeypatch):
    """Display reads are fail-soft: a lookup that raises is answered from the coordinated
    snapshot, counted as a fallback."""
    prov = engines.get("claude")

    def boom(native):
        raise OSError("store went away")

    monkeypatch.setattr(prov, "lookup", boom)
    perfstats.reset()
    row = registry.lookup_listed("claude", _KEY.partition(":")[2])
    assert row is not None and row.uuid == _KEY.partition(":")[2]
    assert perfstats.counts()["lookup_fallback"] == 1


# --- archive membership is read fresh ------------------------------------------------------------


def _session(uuid: str, *, mtime: float, cwd: str = "/work/a") -> Session:
    return Session("claude", uuid, cwd, mtime, "x", False)


def test_archive_membership_never_comes_from_the_sidebar_snapshot(monkeypatch):
    """A session that appears between the preview and the action is in the action's set: the
    archive's read is a walk that started after it asked, not the warm TTL snapshot."""
    rows = [_session("aaaaaaaa-0000-4000-8000-000000000001", mtime=1.0)]
    monkeypatch.setattr(engines, "scan_all", lambda: list(rows))
    engines.set_scan_cache_ttl(60)
    try:
        engines.scan_all_cached()  # the sidebar's warm snapshot
        before = {s.uuid for s in sessions_routes.archive_older_candidates(cutoff=10.0)}
        rows.append(_session("aaaaaaaa-0000-4000-8000-000000000002", mtime=2.0))
        after = {s.uuid for s in sessions_routes.archive_older_candidates(cutoff=10.0)}
        assert len(after) == len(before) + 1
    finally:
        engines.set_scan_cache_ttl(0)


def test_archive_reads_walk_once_per_request_even_with_a_warm_snapshot(monkeypatch):
    calls = []

    def walk():
        calls.append(1)
        return [_session("aaaaaaaa-0000-4000-8000-000000000003", mtime=1.0)]

    monkeypatch.setattr(engines, "scan_all", walk)
    engines.set_scan_cache_ttl(60)
    try:
        engines.scan_all_cached()
        assert len(calls) == 1
        sessions_routes.archive_older_candidates(cutoff=10.0)
        sessions_routes.project_members("nope", {})
        assert len(calls) == 3, "an archive read was served from the earlier snapshot"
    finally:
        engines.set_scan_cache_ttl(0)


# --- the checked walk: single-flight, post-request only ------------------------------------------


class _GatedChecked:
    """A stand-in for the checked walk: numbers each walk, records its start, and the first two
    walks each block until the test opens their gate."""

    def __init__(self):
        self.lock = threading.Lock()
        self.calls = 0
        self.starts: list[float] = []
        self.entered = [threading.Event(), threading.Event()]
        self.gate = [threading.Event(), threading.Event()]

    def __call__(self):
        with self.lock:
            self.calls += 1
            n = self.calls
            self.starts.append(time.monotonic())
        if n <= 2:
            self.entered[n - 1].set()
            assert self.gate[n - 1].wait(10), "the test never opened the gate"
        return [_session(f"bbbbbbbb-0000-4000-8000-00000000000{n}", mtime=float(n))], [f"walk {n}"]


def test_callers_arriving_during_a_walk_share_one_next_walk_never_the_running_one(monkeypatch):
    walk = _GatedChecked()
    monkeypatch.setattr(registry, "_scan_all_checked_walk", walk)
    first: list = []
    t1 = threading.Thread(target=lambda: first.append(engines.scan_all_checked()))
    t1.start()
    assert walk.entered[0].wait(5)

    arrivals = [0.0] * 4
    results: list = [None] * 4

    def late(i):
        arrivals[i] = time.monotonic()
        results[i] = engines.scan_all_checked()

    threads = [threading.Thread(target=late, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    time.sleep(0.3)  # let every late caller reach the wait before the first walk ends
    walk.gate[0].set()
    t1.join()
    assert walk.entered[1].wait(5)
    time.sleep(0.3)  # let the others wake and find the second walk running
    walk.gate[1].set()
    for t in threads:
        t.join()

    assert first[0][1] == ["walk 1"]
    assert walk.calls == 2, "late callers did not share one next walk"
    for i in range(4):
        rows, problems = results[i]
        assert problems == ["walk 2"], "a caller got a walk that started before it asked"
        assert walk.starts[1] >= arrivals[i]


def test_a_completed_checked_walk_is_never_reused(monkeypatch):
    """Back-to-back callers each get their own fresh walk: a store that just became unreadable is
    reported by the next call, never masked by the previous clean answer."""
    answers = iter([([], []), ([], ["claude: its session store could not be read (OSError)"])])
    monkeypatch.setattr(registry, "_scan_all_checked_walk", lambda: next(answers))
    assert engines.scan_all_checked() == ([], [])
    rows, problems = engines.scan_all_checked()
    assert problems == ["claude: its session store could not be read (OSError)"]


def test_a_failed_checked_walk_reaches_its_caller_and_the_next_call_walks_again(monkeypatch):
    calls = []

    def walk():
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("walk failed")
        return [], []

    monkeypatch.setattr(registry, "_scan_all_checked_walk", walk)
    with pytest.raises(RuntimeError):
        engines.scan_all_checked()
    assert engines.scan_all_checked() == ([], [])
    assert len(calls) == 2


def test_each_checked_caller_gets_its_own_lists(monkeypatch):
    monkeypatch.setattr(registry, "_scan_all_checked_walk", lambda: (["row"], ["problem"]))
    rows, problems = engines.scan_all_checked()
    rows.append("mutated")
    problems.clear()
    assert engines.scan_all_checked() == (["row"], ["problem"])
