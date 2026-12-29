"""A playbook committed in a repository: discovery and import from git objects (#2519 P2)."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from agent_sessions import files, gitpanel, gitwrite, prefs
from agent_sessions.playbooks import loader, repo_bundle, schema, store


def bundle(pid: str, version: str = "1.0.0", *, rules: str = "Rules.\n", required=False) -> dict:
    variable = '[[variables]]\nname = "deploy_host"\nrequired = true\n' if required else ""
    return {
        "playbook.toml": f"""format = 2
[identity]
id = "{pid}"
name = "{pid.title()}"
publisher = "Example"
version = "{version}"
domain = "development"
summary = "A playbook in a repository."
{variable}[[materials]]
path = "RULES.md"
disposition = "managed"
""",
        "template/RULES.md": rules,
    }


def _git(repo, *args) -> str:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(repo),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_AUTHOR_NAME": "T",
        "GIT_AUTHOR_EMAIL": "t@example.test",
        "GIT_COMMITTER_NAME": "T",
        "GIT_COMMITTER_EMAIL": "t@example.test",
    }
    return subprocess.run(
        ["git", "-C", str(repo), *args], env=env, check=True, capture_output=True, text=True
    ).stdout


def put(repo: Path, folder: str, contents: dict) -> None:
    for rel, text in contents.items():
        path = repo / folder / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(text, bytes):
            path.write_bytes(text)
        else:
            path.write_text(text)


def commit(repo: Path, message: str = "c") -> str:
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "--allow-empty", "-m", message)
    return _git(repo, "rev-parse", "HEAD").strip()


@pytest.fixture
def repo(tmp_home, tmp_path, monkeypatch):
    monkeypatch.setattr(loader, "BUNDLED_ROOT", tmp_path / "no-bundled")
    monkeypatch.setattr(prefs, "get_project_roots", lambda: [str(tmp_path)])
    monkeypatch.delenv("AGENT_SESSIONS_FS_ROOT", raising=False)
    files.reset_capabilities_for_test()
    gitpanel.reset_flights_for_test()
    folder = tmp_path / "storefront"
    folder.mkdir()
    _git(folder, "init", "-q", "-b", "main")
    (folder / "README.md").write_text("storefront\n")
    yield folder
    gitpanel.reset_flights_for_test()
    files.reset_capabilities_for_test()


def found(repo: Path) -> dict:
    return repo_bundle.discover({"path": str(repo)})


def by_dir(report: dict) -> dict[str, dict]:
    return {c["dir"]: c for c in report["candidates"]}


def library_ids() -> set[str]:
    return {c["id"] for c in store.list_playbooks()["playbooks"]}


# --- discovery -------------------------------------------------------------------------------


def test_bundles_are_found_at_head_the_recommended_place_first(repo):
    put(repo, "ops/release-train", bundle("release-train", "2.0.0"))
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery", "1.4.0", required=True))
    head = commit(repo)
    report = found(repo)
    assert report["commit"] == head and not report["partial"] and report["more"] == 0
    assert [c["dir"] for c in report["candidates"]] == [
        ".battlelab/playbooks/delivery",
        "ops/release-train",
    ]
    first = report["candidates"][0]
    assert first["valid"] and first["examined"] and first["library"] == "absent"
    assert (first["id"], first["version"], first["files"]) == ("delivery", "1.4.0", 2)
    assert first["inputs_required"] == 1 and first["flows"] == 0
    assert first["tree"] == _git(repo, "rev-parse", "HEAD:.battlelab/playbooks/delivery").strip()
    assert report["candidates"][1]["inputs_required"] == 0
    # Looking changes nothing.
    assert library_ids() == set()


def test_nothing_committed_is_nothing_found(repo):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    assert found(repo) == {
        "commit": None,
        "partial": False,
        "candidates": [],
        "more": 0,
        "skipped": 0,
    }


def test_a_head_that_cannot_be_read_is_an_error_not_an_empty_answer(repo):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    commit(repo)
    (repo / ".git" / "HEAD").write_text("1" * 40 + "\n")  # detached at an object that is not there
    with pytest.raises(store.Conflict, match="HEAD of that repository cannot be read"):
        found(repo)


def _loose(repo: Path, oid: str) -> Path:
    return repo / ".git" / "objects" / oid[:2] / oid[2:]


def test_a_candidate_whose_objects_are_missing_fails_alone(repo):
    put(repo, "books/broken", bundle("broken", rules="only here\n"))
    put(repo, "books/whole", bundle("whole"))
    commit(repo)
    _loose(repo, _git(repo, "rev-parse", "HEAD:books/broken/template/RULES.md").strip()).unlink()
    got = by_dir(found(repo))
    assert got["books/whole"]["valid"]
    assert not got["books/broken"]["valid"] and got["books/broken"]["examined"]
    assert "could not be read" in got["books/broken"]["problem"]
    assert "status" not in got["books/broken"]
    with pytest.raises(store.StoreError, match="could not be read") as refused:
        _import(repo, got["books/broken"], found(repo)["commit"])
    assert refused.value.status == 409 and library_ids() == set()


def test_a_partial_clone_never_fetches_what_it_is_missing(repo, monkeypatch):
    """A promisor remote would let git fetch a missing object on a read. No transport is allowed
    on these reads, so git fails at once instead: the candidate is unreadable, nothing is asked
    of any remote."""
    put(repo, "books/lazy", bundle("lazy", rules="fetched on demand\n"))
    commit(repo)
    remote = repo.parent / "promisor.git"
    _git(repo, "clone", "-q", "--bare", str(repo), str(remote))
    _git(repo, "remote", "add", "origin", str(remote))
    _git(repo, "config", "remote.origin.promisor", "true")
    _git(repo, "config", "remote.origin.partialclonefilter", "blob:none")
    _git(repo, "config", "extensions.partialclone", "origin")
    _loose(repo, _git(repo, "rev-parse", "HEAD:books/lazy/template/RULES.md").strip()).unlink()
    seen = []
    real = gitwrite.run_git_bytes

    def watched(repo_, args, **kw):
        seen.append(kw.get("allow_protocol"))
        return real(repo_, args, **kw)

    monkeypatch.setattr(gitwrite, "run_git_bytes", watched)
    got = by_dir(found(repo))["books/lazy"]
    assert not got["valid"] and "could not be read" in got["problem"]
    assert seen and set(seen) == {"none"}
    # Nothing was fetched from the remote that has the object.
    assert not any((repo / ".git" / "objects" / "pack").glob("*.promisor"))


def test_a_replace_ref_cannot_stand_in_for_what_was_examined(repo):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery", rules="Reviewed rules.\n"))
    head = commit(repo)
    one = found(repo)["candidates"][0]
    original = _git(repo, "rev-parse", "HEAD:.battlelab/playbooks/delivery/template/RULES.md")
    (repo / "swap.txt").write_text("Other rules!!!!\n")  # the same length as the original
    other = _git(repo, "hash-object", "-w", "swap.txt").strip()
    _git(repo, "replace", original.strip(), other)
    assert found(repo)["candidates"][0]["revision"] == one["revision"]
    _import(repo, one, head)
    files = store.get_playbook("delivery")["files"]
    assert files["template/RULES.md"] == "Reviewed rules.\n"


def test_only_committed_bytes_count_the_worktree_changes_nothing(repo):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery", "1.0.0"))
    head = commit(repo)
    before = found(repo)
    # After the commit: edit a file, add an uncommitted bundle, delete one, swap in a symlink.
    (repo / ".battlelab/playbooks/delivery/template/RULES.md").write_text("EDITED\n")
    put(repo, ".battlelab/playbooks/sneaky", bundle("sneaky"))
    elsewhere = repo.parent / "outside"
    put(elsewhere, "", bundle("delivery", "9.9.9", rules="FROM OUTSIDE\n"))
    (repo / ".battlelab/playbooks/delivery/playbook.toml").unlink()
    (repo / ".battlelab/playbooks/delivery/playbook.toml").symlink_to(elsewhere / "playbook.toml")
    assert found(repo) == before
    one = before["candidates"][0]
    out = repo_bundle.import_folder(
        {"path": str(repo), "commit": head, "dir": one["dir"], "tree": one["tree"]}
    )
    assert out == {"id": "delivery", "revision": one["revision"], "imported": True}
    got = store.get_playbook("delivery")
    assert got["files"]["template/RULES.md"] == "Rules.\n" and got["version"] == "1.0.0"
    assert library_ids() == {"delivery"}


def test_a_symlinked_bundle_folder_is_not_a_bundle(repo):
    elsewhere = repo.parent / "outside"
    put(elsewhere, "delivery", bundle("delivery"))
    (repo / ".battlelab/playbooks").mkdir(parents=True)
    (repo / ".battlelab/playbooks/delivery").symlink_to(elsewhere / "delivery")
    commit(repo)
    assert found(repo)["candidates"] == []


@pytest.mark.parametrize("kind", ["symlink", "submodule"])
def test_an_entry_that_is_not_a_regular_file_makes_its_bundle_invalid(repo, kind):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    if kind == "symlink":
        (repo / ".battlelab/playbooks/delivery/template/link.md").symlink_to("/etc/hostname")
        commit(repo)
    else:
        sha = commit(repo)
        _git(
            repo,
            "update-index",
            "--add",
            "--cacheinfo",
            f"160000,{sha},.battlelab/playbooks/delivery/template/sub",
        )
        _git(repo, "commit", "-q", "-m", "gitlink")
    one = found(repo)["candidates"][0]
    assert one["examined"] and not one["valid"]
    assert "regular files only" in one["problem"]
    with pytest.raises(store.StoreError, match="regular files only"):
        repo_bundle.import_folder(
            {
                "path": str(repo),
                "commit": _git(repo, "rev-parse", "HEAD").strip(),
                "dir": one["dir"],
                "tree": one["tree"],
            }
        )
    assert library_ids() == set()


def test_a_bundle_is_judged_against_the_bundle_limits_before_it_is_read(repo, monkeypatch):
    big = bundle("delivery")
    big["template/RULES.md"] = b"x" * (schema.MAX_FILE_BYTES + 1)
    put(repo, ".battlelab/playbooks/delivery", big)
    commit(repo)
    read: list[list[str]] = []
    real = gitwrite.run_git_bytes

    def recording(repo_, args, **kw):
        read.append(args)
        return real(repo_, args, **kw)

    monkeypatch.setattr(gitwrite, "run_git_bytes", recording)
    one = found(repo)["candidates"][0]
    assert not one["valid"] and "larger than" in one["problem"]
    assert not any(a[0] == "cat-file" for a in read)


def test_a_bundle_folder_carries_its_id_and_a_broken_one_says_why(repo):
    put(repo, "tools/renamed", bundle("delivery"))
    broken = bundle("docs-flow")
    broken["stray.txt"] = "not part of the format\n"
    put(repo, "tools/docs-flow", broken)
    put(repo, "tools/empty", {"playbook.toml": ""})
    commit(repo)
    got = by_dir(found(repo))
    assert "the playbook's id is delivery" in got["tools/renamed"]["problem"]
    assert "not part of the bundle format" in got["tools/docs-flow"]["problem"]
    assert not got["tools/empty"]["valid"] and got["tools/empty"]["problem"]


def test_the_root_and_folders_too_deep_or_oddly_named_are_not_candidates(repo):
    put(repo, "", bundle("storefront"))  # the repository root is never a bundle
    put(repo, "a/b/c/d/e/f/deep", bundle("deep"))  # 7 levels
    put(repo, "a/b/c/d/e/fine", bundle("fine"))  # 6 levels
    put(repo, "odd name/delivery", bundle("delivery"))
    put(repo, "-dash/delivery", bundle("delivery"))
    commit(repo)
    report = found(repo)
    assert list(by_dir(report)) == ["a/b/c/d/e/fine"]
    # The three it does not look at are counted, never passed off as absent.
    assert report["skipped"] == 3


def test_no_more_than_the_candidate_limit_is_looked_at(repo):
    for i in range(repo_bundle.MAX_CANDIDATES + 3):
        put(repo, f"books/pb-{i:02d}", bundle(f"pb-{i:02d}"))
    commit(repo)
    report = found(repo)
    assert len(report["candidates"]) == repo_bundle.MAX_CANDIDATES and report["more"] == 3
    assert all(c["valid"] for c in report["candidates"])


def test_the_byte_budget_covers_the_whole_search(repo, monkeypatch):
    for i in range(4):
        put(repo, f"books/pb-{i}", bundle(f"pb-{i}", rules="r" * 40_000))
    commit(repo)
    monkeypatch.setattr(repo_bundle, "TOTAL_BYTES", 100_000)
    report = found(repo)
    examined = [c["examined"] for c in report["candidates"]]
    assert examined == [True, True, False, False]
    late = report["candidates"][-1]
    assert not late["valid"] and "problem" not in late and late["tree"]


def test_the_time_budget_covers_listings_and_blob_reads(repo, monkeypatch):
    for i in range(3):
        put(repo, f"books/pb-{i}", bundle(f"pb-{i}"))
    commit(repo)
    # Out of time before the first listing: nothing is known, so nothing is reported as absent.
    monkeypatch.setattr(repo_bundle, "BUDGET_S", 0.0)
    with pytest.raises(store.Busy, match="took too long"):
        found(repo)
    # Out of time while the second candidate's blobs are read: it and the rest are not examined.
    monkeypatch.setattr(repo_bundle, "BUDGET_S", 10.0)
    real = gitwrite.run_git_bytes
    calls = {"cat": 0}

    def slow(repo_, args, **kw):
        if args[0] == "cat-file":
            calls["cat"] += 1
            if calls["cat"] == 2:
                raise gitpanel.GitError("git took too long and was stopped", status=504)
        return real(repo_, args, **kw)

    monkeypatch.setattr(gitwrite, "run_git_bytes", slow)
    assert [c["examined"] for c in found(repo)["candidates"]] == [True, False, False]


def test_a_whole_tree_too_slow_to_list_keeps_what_the_recommended_place_holds(repo, monkeypatch):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    put(repo, "elsewhere/other", bundle("other"))
    commit(repo)
    real = gitwrite.run_git_bytes

    def slow(repo_, args, **kw):
        if args[0] == "ls-tree" and "--" not in args and args[-1] == found_head[0]:
            raise gitpanel.GitError("git took too long and was stopped", status=504)
        return real(repo_, args, **kw)

    found_head = [_git(repo, "rev-parse", "HEAD").strip()]
    monkeypatch.setattr(gitwrite, "run_git_bytes", slow)
    report = found(repo)
    assert report["partial"] and list(by_dir(report)) == [".battlelab/playbooks/delivery"]
    assert report["candidates"][0]["valid"]


def test_a_listing_cut_off_by_the_cap_is_reported_as_partial(repo, monkeypatch):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    for i in range(400):
        put(repo, f"src/pkg{i:03d}", {"module.py": "x = 1\n"})
    put(repo, "zz/late", bundle("late"))
    commit(repo)
    monkeypatch.setattr(repo_bundle, "_LISTING_CAP", 8_000)
    monkeypatch.setattr(gitwrite, "_MAX_STDOUT", 8_000)
    report = found(repo)
    # The recommended place is listed by itself, so it is found however large the rest is.
    assert report["partial"] and [c["dir"] for c in report["candidates"]] == [
        ".battlelab/playbooks/delivery"
    ]
    assert report["candidates"][0]["valid"]


# --- the folder ------------------------------------------------------------------------------


def test_the_folder_must_be_a_repository_top_inside_the_project_roots(repo, monkeypatch):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    commit(repo)
    with pytest.raises(store.Conflict, match="not the top of a git repository"):
        found(repo / ".battlelab")
    plain = repo.parent / "plain"
    plain.mkdir()
    with pytest.raises(store.StoreError) as e:
        found(plain)
    assert e.value.status == 404
    link = repo.parent / "link"
    link.symlink_to(repo)
    with pytest.raises(store.StoreError, match="symbolic link"):
        found(link)
    for bad in ("relative/path", "", 7, None):
        with pytest.raises(store.StoreError):
            repo_bundle.discover({"path": bad})
    with pytest.raises(store.StoreError):
        repo_bundle.discover({"path": str(repo), "extra": 1})
    monkeypatch.setattr(prefs, "get_project_roots", lambda: [str(repo.parent / "roots")])
    (repo.parent / "roots").mkdir()
    with pytest.raises(store.StoreError) as outside:
        found(repo)
    assert outside.value.status == 403


# --- import ----------------------------------------------------------------------------------


def _import(repo: Path, candidate: dict, head: str) -> dict:
    return repo_bundle.import_folder(
        {"path": str(repo), "commit": head, "dir": candidate["dir"], "tree": candidate["tree"]}
    )


def test_the_same_playbook_is_not_imported_twice_and_a_different_one_is_refused(repo):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery", "1.0.0"))
    first = commit(repo)
    one = found(repo)["candidates"][0]
    assert _import(repo, one, first)["imported"] is True
    again = found(repo)["candidates"][0]
    assert again["library"] == "same"
    assert _import(repo, again, first) == {
        "id": "delivery",
        "revision": one["revision"],
        "imported": False,
    }
    # The repository moves on; the Library still has the first.
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery", "2.0.0", rules="New.\n"))
    second = commit(repo)
    moved = found(repo)["candidates"][0]
    assert moved["library"] == "different" and moved["library_version"] == "1.0.0"
    with pytest.raises(store.Conflict, match="Nothing was imported or replaced") as e:
        _import(repo, moved, second)
    assert e.value.extra == {
        "id": "delivery",
        "library_version": "1.0.0",
        "found_version": "2.0.0",
    }
    assert store.get_playbook("delivery")["revision"] == one["revision"]
    # The first commit's bundle is still importable by its own tree: it is the one in the Library.
    assert _import(repo, one, first)["imported"] is False


def test_an_import_names_exactly_the_tree_that_was_found(repo):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery", "1.0.0"))
    first = commit(repo)
    one = found(repo)["candidates"][0]
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery", "2.0.0"))
    second = commit(repo)
    # The tree of the first commit, asked of the second: refused, nothing imported.
    with pytest.raises(store.Conflict, match="not what was found there"):
        _import(repo, one, second)
    with pytest.raises(store.Conflict, match="not what was found there"):
        repo_bundle.import_folder(
            {"path": str(repo), "commit": first, "dir": "nowhere/delivery", "tree": one["tree"]}
        )
    unknown = "0" * 40
    with pytest.raises(store.Conflict, match="that commit is not in the repository"):
        repo_bundle.import_folder(
            {"path": str(repo), "commit": unknown, "dir": one["dir"], "tree": one["tree"]}
        )
    # A tree id is not a commit, even when the folder would resolve under it.
    root_tree = _git(repo, "rev-parse", f"{first}^{{tree}}").strip()
    with pytest.raises(store.Conflict, match="that commit is not in the repository"):
        repo_bundle.import_folder(
            {"path": str(repo), "commit": root_tree, "dir": one["dir"], "tree": one["tree"]}
        )
    assert library_ids() == set()


@pytest.mark.parametrize(
    "change",
    [
        {"commit": "HEAD"},
        {"commit": "--upload-pack=x"},
        {"tree": "main"},
        {"dir": "../outside"},
        {"dir": "-x/delivery"},
        {"dir": ".battlelab/playbooks/delivery:playbook.toml"},
        {"dir": "a/b/c/d/e/f/g"},
        {"dir": ""},
        {"dir": 7},
    ],
)
def test_an_import_takes_object_ids_and_a_plain_folder(repo, change):
    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    head = commit(repo)
    one = found(repo)["candidates"][0]
    body = {"path": str(repo), "commit": head, "dir": one["dir"], "tree": one["tree"], **change}
    with pytest.raises(store.StoreError) as e:
        repo_bundle.import_folder(body)
    assert e.value.status == 422 and library_ids() == set()


# --- routes ------------------------------------------------------------------------------------


def test_the_routes_need_a_session_and_csrf_and_answer_no_store(repo, auth_cfg):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app
    from agent_sessions.routes import playbooks as routes

    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    head = commit(repo)
    c = TestClient(create_app(auth_cfg), base_url=auth_cfg.origin)
    discover, importer = routes.PREFIX + "/discover", routes.PREFIX + "/import-folder"
    assert c.post(discover, json={"path": str(repo)}).status_code == 401
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    assert r.status_code == 303
    hdr = {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": auth_cfg.origin}
    assert c.post(discover, json={"path": str(repo)}).status_code == 403
    assert c.post(importer, json={}).status_code == 403
    r = c.post(discover, json={"path": str(repo)}, headers=hdr)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    one = r.json()["candidates"][0]
    body = {"path": str(repo), "commit": head, "dir": one["dir"], "tree": one["tree"]}
    created = c.post(importer, json=body, headers=hdr)
    assert created.status_code == 201 and created.json()["imported"] is True
    assert created.headers["cache-control"] == "no-store"
    again = c.post(importer, json=body, headers=hdr)
    assert again.status_code == 200 and again.json()["imported"] is False
    assert c.post(importer, json={**body, "tree": "0" * 40}, headers=hdr).status_code == 409
    assert c.post(discover, json={"path": "nope"}, headers=hdr).status_code == 422


def test_an_import_published_but_not_flushed_says_so(repo, auth_cfg, monkeypatch):
    """The store reports a failed directory flush after the rename as `durable: false`; the
    import route carries it instead of answering an unqualified success."""
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app
    from agent_sessions.routes import playbooks as routes

    put(repo, ".battlelab/playbooks/delivery", bundle("delivery"))
    put(repo, ".battlelab/playbooks/second", bundle("second"))
    head = commit(repo)
    c = TestClient(create_app(auth_cfg), base_url=auth_cfg.origin)
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    assert r.status_code == 303
    hdr = {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": auth_cfg.origin}
    found = {
        one["id"]: one
        for one in c.post(
            routes.PREFIX + "/discover", json={"path": str(repo)}, headers=hdr
        ).json()["candidates"]
    }

    def body(pid):
        return {
            "path": str(repo),
            "commit": head,
            "dir": found[pid]["dir"],
            "tree": found[pid]["tree"],
        }

    real, real_rename, armed = store._fsync_dir, store.renameat.renameat2, {"on": False}

    def rename(*a):
        out = real_rename(*a)
        armed["on"] = True
        return out

    def eio(fd):
        if armed["on"]:
            armed["on"] = False
            raise OSError(5, "Input/output error")
        return real(fd)

    with monkeypatch.context() as m:
        m.setattr(store.renameat, "renameat2", rename)
        m.setattr(store, "_fsync_dir", eio)
        r = c.post(routes.PREFIX + "/import-folder", json=body("delivery"), headers=hdr)
    out = r.json()
    assert r.status_code == 201 and out["imported"] is True
    assert out["durable"] is False and "flushed" in out["durable_reason"]
    assert "delivery" in library_ids()  # published: a write that happened never answers "failed"
    # Controls: a flushed import and an already-present one carry no warning.
    clean = c.post(routes.PREFIX + "/import-folder", json=body("second"), headers=hdr).json()
    assert clean["imported"] is True and "durable" not in clean
    again = c.post(routes.PREFIX + "/import-folder", json=body("delivery"), headers=hdr)
    assert again.status_code == 200 and "durable" not in again.json()
