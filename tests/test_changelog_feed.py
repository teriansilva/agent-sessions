"""The changelog an install reads (#2013 Phase 2): source, bounded refresh, validated ranges."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from agent_sessions import changelog_feed as feed
from agent_sessions import changelog_schema as cs


def sha(n: int) -> str:
    return f"{n:040x}"


M2, M5 = "a2" * 20, "a5" * 20  # mirror commits


def entry(n: int, category: str = "new", **over) -> dict:
    e = {
        "seq": n,
        "merged_at": "2026-11-20T10:00:00Z",
        "pr": 1000 + n,
        "forgejo_sha": sha(n),
        "mirror_sha": None,
        "category": category,
        "title": f"Change {n}",
        "detail": None,
    }
    e.update(over)
    return e


def slide(i: int) -> dict:
    return {"id": f"s{i}", "eyebrow": "New", "title": f"Slide {i}", "body": "", "action": "none"}


def release(version: str, tag: str) -> dict:
    return {
        "version": version,
        "tag_sha": tag,
        "date": "2026-11-21",
        "summary": [f"Release {version}"],
        "slides": [slide(1), slide(2), slide(3)],
    }


def doc(**over) -> dict:
    # Forgejo builds: tip 2 covers 1-2, tip 3 covers 3, tip 5 covers 4-5.
    d = cs.empty_doc()
    d["entries"] = [entry(1), entry(2, "fixed"), entry(3, "internal"), entry(5, "improved")]
    d["builds"]["forgejo"] = [
        {"forgejo_tip": sha(2), "covers": [sha(1), sha(2)]},
        {"forgejo_tip": sha(3), "covers": [sha(3)]},
        {"forgejo_tip": sha(5), "covers": [sha(4), sha(5)]},
    ]
    d["builds"]["mirror"] = [
        {"forgejo_tip": sha(2), "mirror_sha": M2, "covers": [sha(1), sha(2)]},
        {"forgejo_tip": sha(5), "mirror_sha": M5, "covers": [sha(3), sha(4), sha(5)]},
    ]
    d.update(over)
    return cs.validate_doc(d)


# ------------------------------------------------------------------------------------ source


@pytest.mark.parametrize(
    "url",
    [
        "https://github.com/teriansilva/agent-sessions.git",
        "https://github.com/teriansilva/agent-sessions",
        "https://github.com/TerianSilva/agent-sessions/",
        "git@github.com:teriansilva/agent-sessions.git",
        "ssh://git@github.com/teriansilva/agent-sessions.git",
    ],
)
def test_the_code_mirror_reads_the_public_changelog_repo_and_the_mirror_chain(url):
    assert feed.source(url) == (feed.CHANGELOG_MIRROR, "mirror")


@pytest.mark.parametrize(
    "url",
    [
        "https://forge.example.invalid/org/agent-sessions.git",
        "https://github.com/someone/agent-sessions.git",  # a fork: its own branch, if any
        "https://github.com/teriansilva/agent-sessions-changelog.git",
        "/srv/agent-sessions",
    ],
)
def test_any_other_repo_reads_its_own_branch_and_the_forgejo_chain(url):
    assert feed.source(url) == (url, "forgejo")


# ------------------------------------------------------------------------------------ ranges


def titles(r: dict) -> list[str]:
    return [e["title"] for e in r["entries"]]


def test_a_range_is_the_covers_after_from_up_to_to_newest_first_without_internal():
    r = feed.changes(doc(), "forgejo", sha(5), sha(2))
    assert r["state"] == "ok" and r["from_known"] is True
    assert titles(r) == ["Change 5"]  # 3 is internal: never shown
    assert r["without_notes"] == 1  # merge 4 has no entry yet: counted, never invented
    assert r["entries"][0] == {
        "id": sha(5),
        "category": "improved",
        "title": "Change 5",
        "detail": None,
        "pr": 1005,
        "merged_at": "2026-11-20T10:00:00Z",
    }


def test_an_unknown_from_shows_only_the_target_builds_own_covers():
    r = feed.changes(doc(), "forgejo", sha(2), "deadbee")
    assert r["state"] == "ok" and r["from_known"] is False
    assert titles(r) == ["Change 2", "Change 1"]


def test_no_from_is_the_target_build_alone():
    assert titles(feed.changes(doc(), "forgejo", sha(5))) == ["Change 5"]


def test_an_unknown_to_is_unknown_and_lists_nothing():
    r = feed.changes(doc(), "forgejo", "abcdef1", sha(2))
    assert r["state"] == "unknown" and r["entries"] == []


def test_a_downgrade_lists_nothing():
    r = feed.changes(doc(), "forgejo", sha(2), sha(5))
    assert r["state"] == "downgrade" and r["entries"] == [] and r["without_notes"] == 0


def test_the_same_build_lists_nothing():
    r = feed.changes(doc(), "forgejo", sha(3), sha(3))
    assert r["state"] == "ok" and r["entries"] == []


def test_the_mirror_chain_is_keyed_by_the_mirror_commit():
    r = feed.changes(doc(), "mirror", M5[:12], M2[:12])
    assert r["state"] == "ok" and titles(r) == ["Change 5"] and r["without_notes"] == 1
    # A Forgejo tip is not a mirror build.
    assert feed.changes(doc(), "mirror", sha(5))["state"] == "unknown"


def test_an_ambiguous_prefix_is_unknown_not_a_guess():
    d = doc()
    d["builds"]["forgejo"].append({"forgejo_tip": "abcdef1" + "0" * 33, "covers": []})
    d["builds"]["forgejo"].append({"forgejo_tip": "abcdef1" + "1" * 33, "covers": []})
    assert feed.changes(d, "forgejo", "abcdef1")["state"] == "unknown"


def test_crossed_releases_are_listed_newest_first():
    d = doc(
        releases=[release("0.20.0", sha(4)), release("0.20.1", sha(5)), release("0.19.0", sha(1))]
    )
    r = feed.changes(d, "forgejo", sha(5), sha(3))
    assert [x["version"] for x in r["releases"]] == ["0.20.1", "0.20.0"]
    assert set(r["releases"][0]) == {"version", "date", "summary"}  # slides come with Phase 4


def test_no_document_is_unavailable():
    assert feed.changes(None, "forgejo", sha(5))["state"] == "unavailable"


@pytest.mark.parametrize("ref", ["abc", "ABCDEF1", "g" * 7, "a" * 41, "abcdef1;x", ""])
def test_refs_are_7_to_40_lowercase_hex(ref):
    assert not feed.valid_ref(ref)


# ----------------------------------------------------------------------------------- refresh


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=cwd, check=True, capture_output=True, text=True
    ).stdout.strip()


@pytest.fixture
def remote(tmp_path, monkeypatch):
    """A repo with a `changelog` branch, an install home with `current`, and the feed's state
    reset. Returns a function that commits a new `changelog.json`."""
    repo = tmp_path / "remote"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.email", "t@example.invalid")
    git(repo, "config", "user.name", "t")
    git(repo, "commit", "-q", "--allow-empty", "-m", "main")
    git(repo, "checkout", "-q", "--orphan", "changelog")
    home = tmp_path / "home"
    (home / "current").mkdir(parents=True)
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(home))
    monkeypatch.setenv("AGENT_SESSIONS_REPO", str(repo))
    monkeypatch.setattr(feed, "_LAST_TRY", None)
    monkeypatch.setattr(feed, "_PARSED", None)

    def put(content: bytes) -> None:
        (repo / "changelog.json").write_bytes(content)
        git(repo, "add", "changelog.json")
        git(repo, "commit", "-q", "-m", "changelog")

    return put


def test_refresh_fetches_the_branch_into_the_cache_and_leaves_no_repo_behind(remote):
    remote(cs.dumps(doc()).encode())
    assert feed.refresh(force=True) is True
    assert feed.load() == doc()
    assert feed.read_range(sha(5), sha(2))["entries"][0]["title"] == "Change 5"
    leftovers = [p.name for p in feed._home().iterdir() if p.name.startswith(".changelog-fetch-")]
    assert leftovers == []


def test_a_refused_document_keeps_the_last_good_copy(remote):
    remote(cs.dumps(doc()).encode())
    assert feed.refresh(force=True)
    remote(b'{"schema": "changelog/9"}')
    assert feed.refresh(force=True) is False
    assert feed.load() == doc()


def test_an_oversized_file_is_not_read(remote, monkeypatch):
    remote(cs.dumps(doc()).encode())
    monkeypatch.setattr(cs, "MAX_BYTES", 100)
    assert feed.refresh(force=True) is False
    assert not feed.cache_path().exists()


def test_a_failed_fetch_keeps_the_last_good_copy(remote, monkeypatch, tmp_path):
    remote(cs.dumps(doc()).encode())
    assert feed.refresh(force=True)
    monkeypatch.setenv("AGENT_SESSIONS_REPO", str(tmp_path / "gone"))
    assert feed.refresh(force=True) is False
    assert feed.load() == doc()


DEEP = b"[" * 200_000 + b"]" * 200_000  # under the 512 KB cap, far past the decoder's depth


def test_a_too_deeply_nested_fetch_is_refused_and_the_last_good_copy_kept(remote):
    """Hermes on #2411: this raised RecursionError out of refresh and read_range."""
    remote(cs.dumps(doc()).encode())
    assert feed.refresh(force=True)
    remote(DEEP)
    assert feed.refresh(force=True) is False
    assert feed.load() == doc()
    assert feed.read_range(sha(5), sha(2))["state"] == "ok"


def test_a_too_deeply_nested_cache_reads_as_unavailable(remote):
    feed.cache_path().write_bytes(DEEP)
    assert feed.load() is None
    assert feed.read_range(sha(5))["state"] == "unavailable"


def test_whatever_the_parser_raises_the_document_is_refused(monkeypatch):
    def boom(_raw):
        raise MemoryError

    monkeypatch.setattr(cs, "parse_doc", boom)
    doc_, why = feed._parse(b"{}")
    assert doc_ is None and why[0].rule == "unreadable"


def test_a_bad_record_is_dropped_on_read_and_the_rest_kept(remote):
    d = doc()
    raw = json.loads(cs.dumps(d))
    raw["entries"][0]["title"] = "<b>markup</b>‮"
    remote(json.dumps(raw).encode())
    assert feed.refresh(force=True)
    assert [e["forgejo_sha"] for e in feed.load()["entries"]] == [sha(2), sha(3), sha(5)]


def test_outside_an_update_check_refresh_runs_at_most_once_per_interval(remote, monkeypatch):
    remote(cs.dumps(doc()).encode())
    calls = []
    real = feed._fetch
    monkeypatch.setattr(feed, "_fetch", lambda url, git: calls.append(url) or real(url, git))
    assert feed.refresh() is True
    assert feed.refresh() is False and len(calls) == 1
    assert feed.refresh(force=True) is True and len(calls) == 2  # an update check forces it


def test_without_an_install_nothing_is_fetched(remote, monkeypatch):
    (feed._home() / "current").rmdir()
    monkeypatch.setattr(feed, "_fetch", lambda *_a: pytest.fail("fetched without an install"))
    assert feed.refresh(force=True) is False


def test_a_concurrent_refresh_is_not_stacked(remote, monkeypatch):
    monkeypatch.setattr(feed, "_fetch", lambda *_a: pytest.fail("stacked a second fetch"))
    assert feed._LOCK.acquire(blocking=False)
    try:
        assert feed.refresh(force=True) is False
    finally:
        feed._LOCK.release()


def test_location_variables_never_reach_git(monkeypatch):
    monkeypatch.setenv("GIT_DIR", "/elsewhere")
    monkeypatch.setenv("GIT_CONFIG_PARAMETERS", "'core.hookspath'='/x'")
    monkeypatch.setenv("GIT_SSH_COMMAND", "ssh -i k")
    env = feed._git_env()
    assert "GIT_DIR" not in env and "GIT_CONFIG_PARAMETERS" not in env
    assert env["GIT_SSH_COMMAND"] == "ssh -i k" and env["GIT_TERMINAL_PROMPT"] == "0"


def test_an_update_check_refreshes_and_survives_a_refresh_failure(monkeypatch):
    from agent_sessions import update

    monkeypatch.setattr(update, "latest_ref", lambda *_a: None)
    seen = []

    def boom(force=False):
        seen.append(force)
        raise RuntimeError("x")

    monkeypatch.setattr(feed, "refresh", boom)
    assert "update_available" in update.check()
    assert seen == [True]


# ------------------------------------------------------------------------------------- route


def test_the_route_serves_a_range_and_needs_a_login(auth_cfg, fake_jsonl, monkeypatch):
    from test_api import _client, _login

    got = []
    monkeypatch.setattr(feed, "read_range", lambda to, frm: got.append((to, frm)) or {"state": "x"})
    c = _client(auth_cfg)
    assert c.get(f"/api/changelog?to={sha(5)}", follow_redirects=False).status_code in (401, 403)
    _login(c, auth_cfg)
    assert c.get(f"/api/changelog?to={sha(5)}&from={sha(2)[:7]}").json() == {"state": "x"}
    assert c.get(f"/api/changelog?to={sha(5)}").status_code == 200
    assert got == [(sha(5), sha(2)[:7]), (sha(5), None)]
    for bad in ("to=XYZ", f"to={sha(5)}&from=..%2Fx", "from=abcdef1"):
        assert c.get(f"/api/changelog?{bad}").status_code == 422
    assert len(got) == 2
