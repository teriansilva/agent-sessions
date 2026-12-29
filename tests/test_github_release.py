"""`.forgejo/scripts/github_release.py`: the newest signed stable mirror tag gets a GitHub Release.

`gh`, `git` and the `releases/latest` read are faked; the tag signatures are real (`ssh-keygen`,
throwaway keys), so the verification itself is exercised, not stubbed. No network.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / ".forgejo" / "scripts" / "github_release.py"
WF = ROOT / ".forgejo" / "workflows" / "agent-catalog-mirror.yml"

spec = importlib.util.spec_from_file_location("github_release", SCRIPT)
gr = importlib.util.module_from_spec(spec)
assert spec.loader
sys.modules[spec.name] = gr
spec.loader.exec_module(gr)

LS = "\n".join(
    f"{'0' * 40}\trefs/tags/{t}"
    for t in ["v0.9.0", "v0.19.4", "v0.20.0", "v0.20.1-rc.1", "v0.3.10", "vnext"]
)


def _keypair(tmp, name):
    key = tmp / name
    subprocess.run(
        ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", name, "-f", str(key)], check=True
    )
    return key


def _signed_tag(tmp, key, tag):
    """A real annotated tag object's (payload, signature, id), signed like `git tag -s`."""
    payload = (
        f"object {'a' * 40}\ntype commit\ntag {tag}\n"
        "tagger publisher <p@example.invalid> 1795639230 +0000\n\nrelease " + tag + "\n"
    )
    (tmp / "payload").write_text(payload)
    # `ssh-keygen -Y sign` won't overwrite an old signature, and still exits 0.
    (tmp / "payload.sig").unlink(missing_ok=True)
    subprocess.run(
        ["ssh-keygen", "-q", "-Y", "sign", "-f", str(key), "-n", "git", str(tmp / "payload")],
        check=True,
    )
    signature = (tmp / "payload.sig").read_text()
    raw = (payload + signature).encode()
    return payload, signature, hashlib.sha1(b"tag %d\0" % len(raw) + raw).hexdigest()


class World:
    def __init__(self, tmp, *, released=()):
        self.released = set(released)
        self.calls: list[list[str]] = []
        self.latest = "v0.20.0"
        trusted = _keypair(tmp, "trusted")
        self.signers = tmp / "release-signers"
        self.signers.write_text("release@agent-sessions " + trusted.with_suffix(".pub").read_text())
        self.tags = {}
        self.sign_with(tmp, trusted)

    def sign_with(self, tmp, key, *, name="v0.20.0", payload_tag=None):
        payload, signature, sha = _signed_tag(tmp, key, payload_tag or name)
        self.tags[name] = {"type": "tag", "sha": sha, "payload": payload, "signature": signature}

    def run(self, argv, *, check=True, stdin=None):
        self.calls.append(argv)
        out, err, code = "", "", 0
        if argv[0] == "ssh-keygen":
            return subprocess.run(argv, check=check, capture_output=True, text=True, input=stdin)
        if argv[:2] == ["git", "ls-remote"]:
            out = LS
        elif argv[:2] == ["gh", "api"] and "/git/ref/tags/" in argv[2]:
            t = self.tags[argv[2].rsplit("/", 1)[-1]]
            out = json.dumps({"object": {"type": t["type"], "sha": t["sha"]}})
        elif argv[:2] == ["gh", "api"] and "/git/tags/" in argv[2]:
            t = next(t for t in self.tags.values() if t["sha"] == argv[2].rsplit("/", 1)[-1])
            out = json.dumps({"verification": {k: t[k] for k in ("payload", "signature")}})
        elif argv[:2] == ["gh", "api"]:
            tag = argv[2].rsplit("/", 1)[-1]
            if tag in self.released:
                out = tag + "\n"
            else:
                err, code = "gh: Not Found (HTTP 404)", 1
        elif argv[:3] == ["gh", "release", "create"]:
            self.released.add(argv[3])
        if check and code:
            raise subprocess.CalledProcessError(code, argv, out, err)
        return subprocess.CompletedProcess(argv, code, out, err)

    def created(self):
        return [c for c in self.calls if c[:3] == ["gh", "release", "create"]]


@pytest.fixture
def world(monkeypatch, tmp_path):
    w = World(tmp_path)
    monkeypatch.setattr(gr, "run", w.run)
    monkeypatch.setattr(gr, "latest_tag", lambda: w.latest)
    monkeypatch.setattr(gr, "SIGNERS", w.signers)
    return w


def test_the_highest_stable_tag_wins_numerically_and_prereleases_never_count():
    assert gr.highest_stable(LS) == "v0.20.0"
    assert gr.highest_stable("") is None


def test_a_tag_without_a_release_gets_one_marked_latest_after_its_signature_verifies(world):
    assert gr.main() == 0
    (create,) = world.created()
    assert create[:4] == ["gh", "release", "create", "v0.20.0"]
    assert "--latest" in create and "--verify-tag" in create
    verify = next(i for i, c in enumerate(world.calls) if c[:3] == ["ssh-keygen", "-Y", "verify"])
    assert verify < world.calls.index(create)  # verified before anything is created


def test_a_tag_that_already_has_a_release_is_left_alone(world):
    world.released.add("v0.20.0")
    assert gr.main() == 0
    assert world.created() == []
    assert not any(c[0] == "ssh-keygen" for c in world.calls)


@pytest.mark.parametrize("case", ["untrusted-key", "lightweight", "other-tag-name", "tampered"])
def test_a_tag_that_does_not_verify_fails_and_nothing_is_created(world, tmp_path, case):
    if case == "untrusted-key":
        world.sign_with(tmp_path, _keypair(tmp_path, "stranger"))
    elif case == "lightweight":
        world.tags["v0.20.0"]["type"] = "commit"
    elif case == "other-tag-name":  # a genuine signature, but over v0.19.4's tag object
        world.sign_with(tmp_path, tmp_path / "trusted", payload_tag="v0.19.4")
    else:  # bytes that don't hash to the tag object GitHub named
        world.tags["v0.20.0"]["payload"] += "x"
    with pytest.raises(RuntimeError, match="not signed|another tag name"):
        gr.main()
    assert world.created() == []


def test_a_github_error_other_than_not_found_fails_instead_of_creating(world, monkeypatch):
    def broken(argv, *, check=True, stdin=None):
        if argv[:2] == ["gh", "api"]:
            return subprocess.CompletedProcess(argv, 1, "", "HTTP 502")
        return world.run(argv, check=check, stdin=stdin)

    monkeypatch.setattr(gr, "run", broken)
    with pytest.raises(RuntimeError, match="could not ask"):
        gr.main()
    assert world.created() == []


def test_waiting_for_latest_is_bounded(monkeypatch):
    monkeypatch.setattr(gr, "latest_tag", lambda: "v0.19.4")
    now = [0.0]
    sleeps = []

    def sleep(s):
        sleeps.append(s)
        now[0] += s

    assert gr.wait_for_latest("v0.20.0", sleep=sleep, clock=lambda: now[0]) is False
    assert now[0] >= gr.WAIT_SECONDS and len(sleeps) <= gr.WAIT_SECONDS // gr.POLL_SECONDS + 1


def test_the_workflow_runs_it_before_the_catalog_mirror_on_main_only():
    (job,) = yaml.safe_load(WF.read_text())["jobs"].values()
    runs = [str(s.get("run", "")) for s in job["steps"]]
    mine = next(i for i, r in enumerate(runs) if "github_release.py" in r)
    mirror = next(i for i, r in enumerate(runs) if "catalog_mirror.py" in r)
    assert mine < mirror
    step = job["steps"][mine]
    assert step["if"] == "github.event_name == 'schedule' || github.ref == 'refs/heads/main'"
    assert "unset GITHUB_TOKEN" in step["run"]


def test_the_script_never_uses_a_shell():
    text = SCRIPT.read_text()
    for banned in ("shell=True", "os.system", "os.popen"):
        assert banned not in text
