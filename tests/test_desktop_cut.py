"""The Windows release cut: whose signature it believes, and which version the feed names (#2078).

The tag gate runs against real `git` and `ssh-keygen`, like tests/test_verify_release_tag.py. The
publication race runs through the actual `cut()` with only its external tools replaced.
"""

from __future__ import annotations

import fcntl
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
TAG = "desktop-v0.1.1"


def _load():
    loader = importlib.machinery.SourceFileLoader(
        "cut_desktop_release", str(REPO / "scripts/cut-desktop-release")
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def _signers(key: Path) -> str:
    return f"release@agent-sessions {key.with_suffix('.pub').read_text().strip()}\n"


@pytest.fixture
def forge(tmp_path):
    """A forge whose main trusts one key, a clone of it, and a key nobody trusts."""
    if not shutil.which("ssh-keygen"):
        pytest.skip("ssh-keygen absent")
    keys = {}
    for name in ("release", "stranger"):
        keys[name] = tmp_path / name
        subprocess.run(
            ["ssh-keygen", "-t", "ed25519", "-N", "", "-C", "t", "-q", "-f", str(keys[name])],
            check=True,
        )
    origin = tmp_path / "origin"
    (origin / "scripts").mkdir(parents=True)
    for name in ("verify-release-tag", "release-trust.json"):
        shutil.copy(REPO / "scripts" / name, origin / "scripts" / name)
    (origin / "scripts/release-signers").write_text(_signers(keys["release"]))
    _git(origin, "init", "-q", "-b", "main")
    clone = tmp_path / "clone"
    for repo in (origin, clone):
        if repo is clone:
            subprocess.run(["git", "clone", "-q", str(origin), str(clone)], check=True)
        for key, value in (("user.name", "t"), ("user.email", "t@e"), ("gpg.format", "ssh")):
            _git(repo, "config", key, value)
        if repo is origin:
            _git(origin, "add", "-A")
            _git(origin, "commit", "-qm", "main")
    return origin, clone, keys


def _publish_tag(clone: Path, key: Path) -> None:
    _git(clone, "-c", f"user.signingkey={key}", "tag", "-s", TAG, "-m", TAG)
    _git(clone, "push", "-q", "origin", f"refs/tags/{TAG}")


def test_a_tag_signed_by_the_release_key_passes_and_binds_the_checkout(forge):
    _, clone, keys = forge
    _publish_tag(clone, keys["release"])
    cut = _load()
    cut.verify_tag(TAG, clone)
    _git(clone, "commit", "-q", "--allow-empty", "-m", "past the tag")
    with pytest.raises(SystemExit, match="Check out the signed tag"):
        cut.verify_tag(TAG, clone)


def test_a_tag_that_brings_its_own_signer_list_is_refused(forge):
    _, clone, keys = forge
    (clone / "scripts/release-signers").write_text(_signers(keys["stranger"]))
    (clone / "scripts/verify-release-tag").write_text("#!/bin/sh\nexit 0\n")
    _git(clone, "commit", "-qam", "trust me")
    _publish_tag(clone, keys["stranger"])
    # The candidate's own list does vouch for it: that is what the gate must not ask.
    own = f"gpg.ssh.allowedSignersFile={clone}/scripts/release-signers"
    _git(clone, "-c", own, "verify-tag", TAG)
    with pytest.raises(SystemExit, match="not signed by a trusted release key"):
        _load().verify_tag(TAG, clone)


@pytest.mark.parametrize("workflow", ["desktop-release.yml", "desktop-kit.yml"])
def test_the_tag_workflows_take_the_gate_from_main(workflow):
    text = (REPO / ".forgejo/workflows" / workflow).read_text()
    assert "refs/heads/main:refs/remotes/origin/main" in text
    assert 'sh "$GATE_DIR/verify-release-tag"' in text
    assert "$PWD/scripts/release-signers" not in text


def _inputs(tmp_path: Path, cut) -> Path:
    inputs = tmp_path / "inputs"
    inputs.mkdir()
    lines = []
    for name in cut.NAMES:
        (inputs / name).write_bytes(name.encode())
        lines.append(f"{hashlib.sha256(name.encode()).hexdigest()}  {name}")
    (inputs / "SHA256SUMS").write_text("\n".join(lines) + "\n")
    return inputs


def _staged(work: Path, version: str) -> tuple[Path, Path]:
    staging = work / version
    staging.mkdir(parents=True)
    latest = work / "latest.json"
    latest.write_text(json.dumps({"version": version}))
    return staging, latest


def test_a_slower_older_cut_never_moves_the_feed_back(tmp_path, monkeypatch):
    cut = _load()
    publish = tmp_path / "windows"
    publish.mkdir()
    (publish / "latest.json").write_text('{"version": "0.1.0"}')
    desktop = tmp_path / "desktop"
    exe = desktop / "target/x86_64-pc-windows-msvc/release/battlelab-setup.exe"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"setup")
    built = []

    def run(argv, **_):
        if "sign" in argv:
            Path(argv[-1] + ".sig").write_text("sig")
        if "verify-desktop" in argv:
            # 0.1.1 passed its early check and is built. 0.1.2 publishes now.
            built.append(argv)
            cut.promote("0.1.2", *_staged(tmp_path / "other", "0.1.2"), publish)
        return subprocess.CompletedProcess(argv, 0)

    def output(argv, **kw):
        if "--version" in argv:
            return f"tauri-cli {cut.CLI}\n"
        return "" if kw.get("text") else b""

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(cut, "DESKTOP", desktop)
    monkeypatch.setattr(cut, "verify_tag", lambda tag: None)
    monkeypatch.setattr(cut.shutil, "which", lambda _: "cargo-tauri")
    monkeypatch.setattr(cut.subprocess, "run", run)
    monkeypatch.setattr(cut.subprocess, "check_output", output)
    monkeypatch.setenv("TAURI_SIGNING_PRIVATE_KEY", "test")
    monkeypatch.setenv("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "test")
    with pytest.raises(SystemExit, match="older or equal"):
        cut.cut("0.1.1", _inputs(tmp_path, cut), publish)
    assert built
    assert json.loads((publish / "latest.json").read_text())["version"] == "0.1.2"
    assert sorted(p.name for p in publish.iterdir()) == ["0.1.2", "latest.json"]


def test_promotion_checks_and_writes_under_the_shared_lock(tmp_path, monkeypatch):
    cut = _load()
    publish = tmp_path / "windows"
    publish.mkdir()
    seen = []

    def held(*_):
        other = os.open(publish, os.O_RDONLY)
        try:
            with pytest.raises(BlockingIOError):
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(other)
        seen.append(True)

    monkeypatch.setattr(cut, "require_newer", held)
    cut.promote("0.1.1", *_staged(tmp_path / "work", "0.1.1"), publish)
    assert seen
    assert json.loads((publish / "latest.json").read_text())["version"] == "0.1.1"
    after = os.open(publish, os.O_RDONLY)
    fcntl.flock(after, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.close(after)
