"""A git write's outcome reasons in the reader's language (#2614 L2): ``index_reason`` and
``worktree_reason`` are messages of `errorsGitOutcome` whose English is the text they always had;
the git write routes render them at the response (`routes.files._said_json`)."""

from __future__ import annotations

import json
import subprocess

import pytest

from agent_sessions import files, gitpanel, gitwrite, i18n, view_text
from agent_sessions.error_text import said
from agent_sessions.routes import files as files_routes


@pytest.fixture()
def repo(tmp_path, monkeypatch):
    root = tmp_path / "home"
    root.mkdir()
    monkeypatch.setenv("AGENT_SESSIONS_FS_ROOT", str(root))
    files.reset_capabilities_for_test()
    r = root / "proj"
    r.mkdir()
    for args in (
        ["init", "-q", "-b", "main"],
        ["config", "user.email", "t@t"],
        ["config", "user.name", "t"],
    ):
        subprocess.run(["git", "-C", str(r), *args], check=True)
    (r / "a.txt").write_text("one\n")
    subprocess.run(["git", "-C", str(r), "add", "a.txt"], check=True)
    subprocess.run(["git", "-C", str(r), "commit", "-qm", "init"], check=True)
    yield r
    files.reset_capabilities_for_test()


def test_an_index_reason_is_its_english_and_reads_german(repo):
    blob = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD:a.txt"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    entry = ("100644", blob)
    _done, _left, reason = gitwrite._index_cas(
        gitwrite.resolve_repo(str(repo)), {"a.txt": (entry, entry)}, "elsewhere"
    )
    assert reason == "the checkout is no longer on `elsewhere`, so its index was left alone"
    assert view_text.localize({"index_reason": reason}, "de") == {
        "index_reason": "Der Checkout ist nicht mehr auf `elsewhere`, deshalb wurde sein Index "
        "nicht angefasst"
    }


def test_a_reason_around_a_sentence_of_ours_renders_both_parts():
    blocked = said(
        "a merge is in progress in this repository", "errorsFiles.git.inProgress", op="merge"
    )
    reason = gitwrite._index_left(blocked)
    assert reason == "a merge is in progress in this repository, so the index was left alone"
    de = view_text.render(reason, "de")
    assert de.endswith(", deshalb wurde der Index nicht angefasst")
    assert de.startswith(str(view_text.render(blocked, "de")))
    assert str(view_text.render(blocked, "de")) != str(blocked)


def test_an_exceptions_words_stay_as_they_are_inside_ours():
    reason = gitwrite._index_update_failed(OSError("disk on fire"))
    assert reason == "the index could not be updated (disk on fire)"
    assert (
        view_text.render(reason, "de") == "Der Index ließ sich nicht aktualisieren (disk on fire)"
    )


def test_english_is_unchanged_for_an_english_reader():
    reason = gitwrite._index_update_failed(OSError("x"))
    assert view_text.localize({"r": reason}, i18n.SOURCE) == {"r": reason}


# Through a whole revert and the route's own serialisation (Hermes on #2968): a reason that is
# already a message around a message, then the working tree's clause, reads German in every part.


def _git(repo, *args) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def _revert_with(repo, monkeypatch, act, *, after: bool) -> dict:
    """Revert a commit that changed a.txt, running ``act`` just before or just after the
    revert's own ``update-ref`` (the publication), as `test_git_revert` does."""
    (repo / "a.txt").write_text("two\n")
    _git(repo, "commit", "-qam", "change")
    target = _git(repo, "rev-parse", "HEAD")
    (repo / "z.txt").write_text("later\n")
    _git(repo, "add", "z.txt")
    _git(repo, "commit", "-qm", "later")
    real = gitwrite.run_git_write
    fired: list = []

    def spy(r, args, *a, **kw):
        boundary = bool(args) and args[0] == "update-ref" and not fired
        if boundary and not after:
            fired.append(act())
        out = real(r, args, *a, **kw)
        if boundary and after:
            fired.append(act())
        return out

    monkeypatch.setattr(gitwrite, "run_git_write", spy)
    monkeypatch.setattr(gitwrite, "INDEX_LOCK_WAIT_S", 0.2)
    gitpanel.reset_flights_for_test()
    result = gitwrite.git_revert(
        str(repo), target, _git(repo, "rev-parse", "HEAD"), "refs/heads/main"
    )
    assert fired
    return result


def _german(monkeypatch, payload: dict) -> dict:
    monkeypatch.setattr(files_routes, "request_language", lambda _request: "de")
    return json.loads(files_routes._said_json(None, payload).body)


def test_a_busy_head_after_the_revert_is_published_reads_german_in_every_part(repo, monkeypatch):
    lock = repo / ".git" / "HEAD.lock"
    r = _revert_with(repo, monkeypatch, lambda: lock.write_bytes(b"someone else's\n"), after=True)
    lock.unlink()
    assert r["index"] == "pending" and r["worktree"] == "pending", r
    english = (
        "git is busy in this repository right now (HEAD is locked), so the index was left alone "
        "The working tree was left alone."
    )
    assert r["index_reason"] == english and r["worktree_reason"] == english
    de = _german(monkeypatch, r)
    busy = str(
        view_text.render(
            said(
                "git is busy in this repository right now (HEAD is locked)",
                "errorsFiles.git.refBusy",
                ref="HEAD",
            ),
            "de",
        )
    )
    want = (
        f"{busy}, deshalb wurde der Index nicht angefasst "
        "Das Arbeitsverzeichnis wurde nicht angefasst."
    )
    assert busy != "git is busy in this repository right now (HEAD is locked)"
    assert de["index_reason"] == want and de["worktree_reason"] == want


def test_a_checkout_detached_as_the_revert_publishes_reads_german_in_every_part(repo, monkeypatch):
    r = _revert_with(
        repo,
        monkeypatch,
        lambda: _git(repo, "update-ref", "--no-deref", "HEAD", _git(repo, "rev-parse", "HEAD")),
        after=False,
    )
    assert r["worktree"] == "pending", r
    reason = r["worktree_reason"]
    assert reason.startswith("this checkout moved to a detached HEAD just as the commit was")
    assert reason.endswith("The index was left alone. The working tree was left alone.")
    de = _german(monkeypatch, r)["worktree_reason"]
    assert "einen losgelösten HEAD" in de, de
    assert de.endswith("Das Arbeitsverzeichnis wurde nicht angefasst.")
    assert "left alone" not in de and "just as the commit" not in de
