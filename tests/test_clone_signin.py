"""An authenticated clone, and a clone as an operation (#2519 P1).

The sign-in tests run REAL git against a local HTTPS server that demands Basic auth and serves a
bare repository over the dumb protocol. Two things are mechanics only, and named where they are
set: the test host resolves to loopback (admission refuses loopback in production), and git is
told to trust the test's own certificate.
"""

from __future__ import annotations

import base64
import datetime
import http.server
import ipaddress
import json
import os
import ssl
import subprocess
import sys
import threading
import time
import tomllib
import urllib.parse
import uuid
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from agent_sessions import (
    git_askpass,
    gitpanel,
    gitwrite,
    prefs,
    secrets_broker,
    template_vars,
)
from agent_sessions.playbooks import clone_ops, repo_git, store

HOST = "forge.test"
USER = "acme-bot"
TOKEN = "tok-9f3b7c1d5e2a4860-clone-secret"
WRONG = "tok-0000000000000000-not-the-token"


def _git(cwd, *args) -> str:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(cwd),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_AUTHOR_NAME": "T",
        "GIT_AUTHOR_EMAIL": "t@example.test",
        "GIT_COMMITTER_NAME": "T",
        "GIT_COMMITTER_EMAIL": "t@example.test",
    }
    return subprocess.run(
        ["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True
    ).stdout


def _certificate(folder: Path) -> tuple[Path, Path]:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, HOST)])
    now = datetime.datetime.now(datetime.UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(hours=1))
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.DNSName(HOST), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    cert_file, key_file = folder / "cert.pem", folder / "key.pem"
    cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return cert_file, key_file


class Forge:
    """An HTTPS server: Basic auth on everything, one bare repository, one redirecting path."""

    def __init__(self, root: Path, cert: Path, key: Path) -> None:
        self.requests: list[tuple[str, str, str | None]] = []  # (Host, path, Authorization)
        forge = self
        expected = "Basic " + base64.b64encode(f"{USER}:{TOKEN}".encode()).decode()

        class Handler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *a) -> None:
                pass

            def _serve(self, head: bool) -> None:
                auth = self.headers.get("Authorization")
                forge.requests.append((self.headers.get("Host", ""), self.path, auth))
                if self.path.startswith("/moved.git/"):
                    self.send_response(302)
                    self.send_header(
                        "Location", f"https://127.0.0.1:{forge.port}/repo.git/info/refs"
                    )
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if auth != expected:
                    self.send_response(401)
                    self.send_header("WWW-Authenticate", 'Basic realm="forge"')
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if head:
                    super().do_HEAD()
                else:
                    super().do_GET()

            def do_GET(self) -> None:
                self._serve(False)

            def do_HEAD(self) -> None:
                self._serve(True)

        self._server = http.server.ThreadingHTTPServer(
            ("127.0.0.1", 0), lambda *a, **kw: Handler(*a, directory=str(root), **kw)
        )
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        self._server.socket = ctx.wrap_socket(self._server.socket, server_side=True)
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def url(self, repo: str = "repo.git") -> str:
        return f"https://{HOST}:{self.port}/{repo}"

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


@pytest.fixture
def roots(tmp_home, tmp_path, monkeypatch):
    monkeypatch.setattr(prefs, "get_project_roots", lambda: [str(tmp_path)])
    monkeypatch.delenv("AGENT_SESSIONS_FS_ROOT", raising=False)
    gitpanel.reset_flights_for_test()
    clone_ops.reset_for_test()
    yield tmp_path
    clone_ops.reset_for_test()


@pytest.fixture
def signin(roots, monkeypatch):
    """The sign-in plumbing in a test: a runtime folder under tmp, and the askpass program as a
    script that runs the shipped module with this interpreter."""
    runtime = roots / "runtime"
    monkeypatch.setenv(secrets_broker.RUNTIME_ENV, str(runtime))
    # MECHANICS ONLY: pytest's tmp is not tmpfs everywhere; the refusal has its own test below.
    monkeypatch.setattr(secrets_broker, "_ram_backed", lambda p: True)
    program = roots / "askpass-bin" / repo_git.ASKPASS_NAME
    program.parent.mkdir()
    program.write_text(
        f"#!{sys.executable}\nimport sys\nfrom agent_sessions.git_askpass import main\n"
        "sys.exit(main())\n"
    )
    program.chmod(0o700)
    monkeypatch.setattr(repo_git, "askpass_path", lambda: str(program))
    return runtime / "git-askpass"


@pytest.fixture
def forge(signin, roots, monkeypatch):
    served = roots / "served"
    work = served / "work"
    work.mkdir(parents=True)
    _git(work, "init", "-q", "-b", "main")
    (work / "README.md").write_text("storefront\n")
    _git(work, "add", "README.md")
    _git(work, "commit", "-q", "-m", "first")
    _git(served, "clone", "-q", "--bare", str(work), "repo.git")
    _git(served / "repo.git", "update-server-info")
    cert, key = _certificate(roots)
    server = Forge(served, cert, key)
    # MECHANICS ONLY: the test host is loopback, which admission refuses in production.
    monkeypatch.setattr(gitwrite, "resolve_addresses", lambda h: ["127.0.0.1"])
    monkeypatch.setattr(gitwrite, "host_is_local", lambda *a, **kw: False)
    calls: list[tuple[list[str], dict[str, str]]] = []
    real = gitwrite._run_argv

    def recording(argv, child_env, cwd, timeout, **kw):
        calls.append((list(argv), dict(child_env)))
        # MECHANICS ONLY: trust the test's own certificate.
        return real(argv, {**child_env, "GIT_SSL_CAINFO": str(cert)}, cwd, timeout, **kw)

    monkeypatch.setattr(gitwrite, "_run_argv", recording)
    server.calls = calls
    yield server
    server.close()


def _body(forge, name="cloned", **auth):
    body = {"url": forge.url(), "parent": str(forge.parent), "name": name}
    if auth:
        body["auth"] = {"kind": "token", **auth}
    return body


@pytest.fixture
def cloning(forge, roots):
    forge.parent = roots
    return forge


def _staged(folder: Path) -> list[str]:
    return [p.name for p in folder.iterdir() if p.name.startswith(".battlelab-clone-")]


# --- sign-in, with real git ------------------------------------------------------------------


def test_a_private_repository_clones_with_a_typed_token_that_appears_nowhere(cloning, signin):
    out = repo_git.clone(_body(cloning, username=USER, token=TOKEN))
    target = Path(out["path"])
    assert (target / "README.md").read_text() == "storefront\n" and out["branch"] == "main"
    # Nowhere: no command line, no environment VALUE, not the result, not the clone's config.
    assert TOKEN not in json.dumps(out)
    for argv, env in cloning.calls:
        assert not any(TOKEN in a for a in argv)
        assert not any(TOKEN in v for v in env.values())
    config = (target / ".git" / "config").read_text()
    assert TOKEN not in config and USER not in config
    assert f"url = {cloning.url()}" in config
    # The credential file lived for the clone and is gone; only the network clone was told of it.
    assert list(signin.iterdir()) == []
    told = [argv for argv, env in cloning.calls if git_askpass.ENV_FILE in env]
    assert len(told) == 1 and "clone" in told[0]
    # The server asked first and was answered once it had: git never volunteers the credential.
    assert cloning.requests[0][2] is None
    assert any(auth is not None for _, _, auth in cloning.requests)


def test_without_a_sign_in_a_private_repository_is_refused_as_a_sign_in_failure(cloning):
    with pytest.raises(store.StoreError) as e:
        repo_git.clone(_body(cloning))
    assert e.value.extra["kind"] == "auth"
    assert not (cloning.parent / "cloned").exists() and _staged(cloning.parent) == []
    assert all(auth is None for _, _, auth in cloning.requests)


def test_a_wrong_token_fails_as_a_sign_in_failure_and_is_not_in_what_is_reported(cloning, signin):
    with pytest.raises(store.StoreError) as e:
        repo_git.clone(_body(cloning, username=USER, token=WRONG))
    assert e.value.extra["kind"] == "auth"
    assert WRONG not in e.value.detail and WRONG not in json.dumps(e.value.extra)
    assert list(signin.iterdir()) == []
    assert not (cloning.parent / "cloned").exists() and _staged(cloning.parent) == []


def test_a_saved_secret_is_read_by_name_at_the_moment_of_the_clone(cloning, signin):
    template_vars.create_variable({"name": "forge_token", "kind": "secret", "value": TOKEN})
    out = repo_git.clone(_body(cloning, username=USER, variable="forge_token"))
    assert (Path(out["path"]) / "README.md").is_file()
    assert not any(TOKEN in a for argv, _ in cloning.calls for a in argv)
    assert list(signin.iterdir()) == []


def test_a_missing_saved_secret_refuses_before_anything_is_touched(cloning, signin):
    with pytest.raises(store.Conflict, match="no saved secret is named nope") as e:
        repo_git.clone(_body(cloning, username=USER, variable="nope"))
    assert e.value.extra["kind"] == "auth"
    assert cloning.requests == [] and cloning.calls == []
    assert not signin.exists() or list(signin.iterdir()) == []


def test_a_redirect_to_another_host_never_receives_the_credential(cloning, signin):
    body = _body(cloning, username=USER, token=TOKEN)
    body["url"] = cloning.url("moved.git")
    with pytest.raises(store.StoreError):
        repo_git.clone(body)
    # The redirect names a host that answers and whose certificate is valid, so following it
    # would show up here as a request. It was not followed, and no request carried the credential.
    assert any(path.startswith("/moved.git/") for _, path, _ in cloning.requests)
    assert all(host.startswith(HOST) for host, _, _ in cloning.requests)
    assert all(auth is None for _, _, auth in cloning.requests)
    assert list(signin.iterdir()) == []


def test_a_timeout_still_removes_the_credential_file(cloning, signin, monkeypatch):
    seen: list[list[str]] = []

    def stalls(*a, **kw):
        seen.append(os.listdir(signin))
        raise gitpanel.GitError("git took too long and was stopped", status=504)

    monkeypatch.setattr(repo_git, "_clone_into", stalls)
    with pytest.raises(store.StoreError) as e:
        repo_git.clone(_body(cloning, username=USER, token=TOKEN))
    assert e.value.status == 504
    assert len(seen[0]) == 1 and list(signin.iterdir()) == []
    assert _staged(cloning.parent) == []


def test_no_sign_in_is_handed_over_without_a_memory_backed_folder(cloning, monkeypatch):
    monkeypatch.setattr(secrets_broker, "_ram_backed", lambda p: False)
    with pytest.raises(store.StoreError) as e:
        repo_git.clone(_body(cloning, username=USER, token=TOKEN))
    assert e.value.status == 501 and cloning.requests == []
    assert not any(p.suffix == ".json" for p in (cloning.parent / "runtime").rglob("*"))


def test_the_credential_file_is_private_and_stale_ones_are_swept(signin, roots):
    request = repo_git.CloneRequest(f"https://{HOST}/x.git", str(roots), "x", "token", "", "typed")
    signin.mkdir(parents=True)
    orphan = signin / "orphan.json"
    orphan.write_text("{}")
    old = time.time() - repo_git.CREDENTIAL_STALE_S - 60
    os.utime(orphan, (old, old))
    with repo_git._credential(request, TOKEN) as env:
        path = Path(env[git_askpass.ENV_FILE])
        st = path.stat()
        assert st.st_mode & 0o777 == 0o600 and signin.stat().st_mode & 0o777 == 0o700
        data = json.loads(path.read_text())
        assert data == {
            "origin": [HOST, 443],
            "username": git_askpass.DEFAULT_USERNAME,
            "token": TOKEN,
        }
        assert set(env) == {"GIT_ASKPASS", git_askpass.ENV_FILE}
        assert not orphan.exists()
    assert list(signin.iterdir()) == []


def test_a_restart_removes_only_the_sign_in_files_of_processes_that_are_gone(signin):
    assert repo_git.sweep_credentials_at_startup() == 0  # no folder yet: nothing is created
    assert not signin.exists()
    signin.mkdir(parents=True)
    me = os.getpid()
    dead = signin / "4999999.1234.left-by-a-dead-process.json"  # past any pid this host gives out
    reused = signin / f"{me}.1.pid-now-belongs-to-another-process.json"
    mine = signin / repo_git._credential_leaf()
    unowned = signin / "no-owner-in-the-name.json"
    for path in (dead, reused, mine, unowned):
        path.write_text("{}")
    assert repo_git.sweep_credentials_at_startup() == 2
    # A live owner's file and one that names no owner stay; the age sweep bounds the latter.
    assert sorted(p.name for p in signin.iterdir()) == sorted([mine.name, unowned.name])


def test_a_peer_instance_starting_up_leaves_a_running_clones_sign_in_alone(signin, roots):
    """Hermes on #2520: the folder is shared by every instance on the host. Instance B's startup
    sweep, run for real in a second interpreter, must not take the file instance A's clone is
    using: the askpass still answers afterwards."""
    request = repo_git.CloneRequest(f"https://{HOST}/x.git", str(roots), "x", "token", "", "typed")
    with repo_git._credential(request, TOKEN) as env:
        path = Path(env[git_askpass.ENV_FILE])
        peer = subprocess.run(
            [
                sys.executable,
                "-c",
                "from agent_sessions.playbooks import repo_git;"
                "print(repo_git.sweep_credentials_at_startup())",
            ],
            env={**os.environ, secrets_broker.RUNTIME_ENV: str(signin.parent)},
            capture_output=True,
            text=True,
            check=True,
        )
        assert peer.stdout.strip() == "0"
        assert path.exists()
        credential = git_askpass._read(str(path))
        assert credential is not None
        assert git_askpass.answer(f"Password for 'https://{HOST}': ", credential) == TOKEN
    assert list(signin.iterdir()) == []


def test_a_token_cut_off_by_the_output_cap_is_still_redacted(tmp_home, tmp_path):
    """Hermes on #2520: git's stderr is capped before it gets here, so a token a remote echoes
    across the cap arrives as a prefix. No piece of it may leave."""
    token = "tok_" + "A1b2C3d4" * 6
    for piece in (token[:16], token[:6], token[-9:], token[5:20]):
        e = store.StoreError(f"remote: bad credential {piece}", status=409)
        detail = repo_git._redacted(e, token).detail
        assert piece not in detail and "[secret]" in detail, piece
    # Through the real bounded collector: the cap falls inside the echoed token.
    filler = gitwrite._MAX_STDERR - 16
    script = f"import sys; sys.stderr.write('x' * {filler} + {token!r} * 3); sys.exit(1)"
    with pytest.raises(gitwrite.GitExitError) as cut:
        gitwrite._run_argv(
            [sys.executable, "-c", script], {"HOME": os.environ["HOME"]}, str(tmp_path), 10
        )
    err = str(cut.value)
    assert token[:16] in err  # the runner's own text carries the echo, whole or cut
    detail = repo_git._redacted(store.StoreError(err, status=409), token).detail
    assert not any(token[i : i + 6] in detail for i in range(len(token) - 5))
    # Text that shares nothing with the token is left as it is.
    plain = store.StoreError("fatal: repository not found", status=409)
    assert repo_git._redacted(plain, token).detail == "fatal: repository not found"
    # A token shorter than a fragment is matched whole only.
    assert repo_git._redacted(store.StoreError("abc is not ab", status=409), "abc").detail


@pytest.mark.parametrize(
    "spelling",
    [
        lambda t: urllib.parse.quote(t, safe="")[:30],  # URL-encoded, cut by the output cap
        lambda t: urllib.parse.quote(t, safe=""),
        lambda t: base64.b64encode(f"bot:{t}".encode()).decode(),  # a Basic header echoed
        lambda t: base64.b64encode(f"bot:{t}".encode()).decode()[:20],
        lambda t: json.dumps(t)[1:18],
        lambda t: t[::-1],  # nothing a list of spellings would ever hold
        lambda t: t,
    ],
)
def test_what_git_reports_for_a_signed_in_clone_is_withheld_whatever_its_spelling(
    roots, monkeypatch, spelling
):
    """Hermes on #2520 (second round): a remote can echo the credential in any spelling, cut
    anywhere by the output cap. For a clone that signed in, git's text is not cleaned: it is
    withheld, and the kind (read from the full text first) carries what the wizard needs."""
    token = "t+k/9=" * 8  # its URL-encoded form has no six raw characters in a row
    echoed = spelling(token)

    def failing(req, tok):
        with repo_git.git_errors():
            raise gitwrite.GitExitError(f"remote: Authentication failed for {echoed}")

    monkeypatch.setattr(repo_git, "_clone", failing)
    request = repo_git.CloneRequest(f"https://{HOST}/x.git", str(roots), "x", "token", "", "typed")
    with pytest.raises(store.StoreError) as e:
        repo_git.run_clone(request, token)
    assert e.value.extra["kind"] == "auth"
    assert e.value.detail == "the repository refused the sign-in"
    assert echoed not in str(e.value.detail) and echoed not in json.dumps(e.value.extra)
    # Without a sign-in there is no credential to echo: git's own message is kept.
    public = repo_git.CloneRequest(f"https://{HOST}/x.git", str(roots), "x", None, "", None)
    with pytest.raises(store.StoreError) as plain:
        repo_git.run_clone(public, None)
    assert "Authentication failed" in plain.value.detail


@pytest.mark.parametrize(
    "stderr",
    [
        # Shaped like git's transport refusal, so `gitwrite._refused_transport` quotes the
        # "protocol" into a new message and returns a plain GitError (Hermes on #2520, round 3).
        "remote: transport '{echo}' not allowed",
        "fatal: Authentication failed for {echo}",
        "{echo}",
    ],
)
def test_a_signed_in_git_failure_stays_withheld_through_every_translation(
    signin, roots, monkeypatch, stderr
):
    """Through the REAL chain: a child's stderr → the bounded collector → `_run_unbound` (and its
    transport translation) → `git_errors` → `run_clone`. The mark is set where git ran with the
    sign-in, so a translation in between cannot lose it."""
    token = "t+k/9=" * 8
    echo = urllib.parse.quote(token, safe="")[:30]
    text = stderr.format(echo=echo)
    script = f"import sys; sys.stderr.write({text!r}); sys.exit(128)"

    def failing(req, tok):
        with repo_git._credential(req, tok) as sign_in, repo_git.git_errors():
            repo_git._run_unbound(["-c", script], str(roots), timeout=10, extra_env=sign_in)
        raise AssertionError("the child was meant to fail")

    # `_run_unbound` runs git; here "git" is this interpreter printing a remote's words.
    monkeypatch.setattr(repo_git.gitpanel, "git_bin", lambda: sys.executable)
    monkeypatch.setattr(repo_git, "_base_argv", lambda exe: [exe])
    monkeypatch.setattr(repo_git, "_clone", failing)
    request = repo_git.CloneRequest(f"https://{HOST}/x.git", str(roots), "x", "token", "", "typed")
    with pytest.raises(store.StoreError) as e:
        repo_git.run_clone(request, token)
    shown = e.value.detail + json.dumps(e.value.extra)
    assert echo not in shown and echo[:8] not in shown
    assert e.value.detail in {*repo_git._WITHHELD.values()}
    # The same failure without a sign-in keeps its text: the mark belongs to the signed-in run.
    with pytest.raises(store.StoreError) as plain, repo_git.git_errors():
        repo_git._run_unbound(["-c", script], str(roots), timeout=10)
    assert echo in plain.value.detail


def test_a_signed_in_clone_git_cannot_classify_says_so_without_gits_text(roots, monkeypatch):
    def failing(req, tok):
        with repo_git.git_errors():
            raise gitwrite.GitExitError("fatal: unexpected thing dG9rZW4tcHJlZml4")

    monkeypatch.setattr(repo_git, "_clone", failing)
    request = repo_git.CloneRequest(f"https://{HOST}/x.git", str(roots), "x", "token", "", "typed")
    with pytest.raises(store.StoreError) as e:
        repo_git.run_clone(request, TOKEN)
    assert e.value.extra["kind"] == "other" and "withheld" in e.value.detail
    assert "dG9rZW4" not in e.value.detail


def test_a_saved_secret_that_cannot_be_a_token_never_becomes_a_clone_without_sign_in(
    cloning, signin, monkeypatch
):
    for value in ("", "two\nlines-of-secret"):
        monkeypatch.setattr(template_vars, "global_secret", lambda name, v=value: v)
        with pytest.raises(store.Conflict, match="cannot be used as a token") as e:
            repo_git.clone(_body(cloning, username=USER, variable="forge_token"))
        assert e.value.extra["kind"] == "auth"
    assert cloning.requests == [] and cloning.calls == []


def test_a_runtime_folder_that_cannot_be_made_is_the_same_refusal(cloning, monkeypatch):
    blocker = cloning.parent / "a-file"
    blocker.write_text("")
    monkeypatch.setenv(secrets_broker.RUNTIME_ENV, str(blocker / "runtime"))
    with pytest.raises(store.StoreError) as e:
        repo_git.clone(_body(cloning, username=USER, token=TOKEN))
    assert e.value.status == 501 and cloning.requests == []


def test_no_sign_in_when_the_two_url_parsers_disagree(signin, roots, monkeypatch):
    request = repo_git.CloneRequest(f"https://{HOST}/x.git", str(roots), "x", "token", "", "typed")
    monkeypatch.setattr(gitwrite, "url_host", lambda url: "elsewhere.test")
    with pytest.raises(store.StoreError, match="cannot be signed in to"):
        with repo_git._credential(request, TOKEN):
            raise AssertionError("no credential may be offered")
    assert not signin.exists() or list(signin.iterdir()) == []


def test_the_askpass_program_is_found_beside_the_interpreter_or_refused(roots, monkeypatch):
    # The REAL lookup: this test does not take the `signin` fixture's stand-in.
    monkeypatch.setenv(secrets_broker.RUNTIME_ENV, str(roots / "runtime"))
    monkeypatch.setattr(secrets_broker, "_ram_backed", lambda p: True)
    bin_dir = roots / "venv-bin"
    bin_dir.mkdir()
    monkeypatch.setattr(sys, "executable", str(bin_dir / "python"))
    request = repo_git.CloneRequest(f"https://{HOST}/x.git", str(roots), "x", "token", "", "typed")
    assert repo_git.askpass_path() is None
    with pytest.raises(store.StoreError) as e:
        with repo_git._credential(request, TOKEN):
            raise AssertionError("no credential may be offered")
    assert e.value.status == 501 and not (roots / "runtime" / "git-askpass").exists()
    program = bin_dir / repo_git.ASKPASS_NAME
    program.write_text("#!/bin/true\n")
    assert repo_git.askpass_path() is None  # there, but not executable
    program.chmod(0o700)
    assert repo_git.askpass_path() == str(program)


# --- the askpass program ---------------------------------------------------------------------

CRED = {"origin": [HOST, 8443], "username": USER, "token": TOKEN}


def test_askpass_answers_the_admitted_origin_and_only_it():
    assert git_askpass.answer(f"Username for 'https://{HOST}:8443': ", CRED) == USER
    assert git_askpass.answer(f"Password for 'https://{USER}@{HOST}:8443': ", CRED) == TOKEN
    assert git_askpass.answer(f"Password for 'https://{HOST}:8443': ", CRED) == TOKEN
    default_port = {**CRED, "origin": [HOST, 443]}
    assert git_askpass.answer(f"Username for 'https://{HOST}': ", default_port) == USER
    assert git_askpass.answer(f"Username for 'https://{HOST.upper()}:443': ", default_port) == USER


@pytest.mark.parametrize(
    "prompt",
    [
        f"Password for 'https://{USER}@evil.test:8443': ",  # another host
        f"Password for 'https://{USER}@{HOST}:9443': ",  # another port
        f"Password for 'https://{USER}@{HOST}': ",  # the default port is another port
        f"Password for 'https://{USER}@{HOST}.evil.test:8443': ",  # a name that starts with it
        f"Password for 'https://{USER}@evil{HOST}:8443': ",  # a name that ends with it
        f"Password for 'https://{HOST}:8443@evil.test:8443': ",  # the name as userinfo
        f"Password for 'https://{HOST}:8443@evil.test': ",
        f"Password for 'https://someone-else@{HOST}:8443': ",  # another username
        f"Password for 'http://{USER}@{HOST}:8443': ",  # not https
        f"Password for 'ssh://{USER}@{HOST}:8443': ",
        f"Passphrase for 'https://{USER}@{HOST}:8443': ",  # not a prompt it knows
        f"Password for https://{USER}@{HOST}:8443: ",  # unparsable
        f"Password for 'https://{USER}@{HOST}:8443' and 'https://evil.test': ",
        f"Password for 'https://{USER}@{HOST}:notaport': ",
        "",
    ],
)
def test_askpass_does_not_answer_any_other_prompt(prompt):
    assert git_askpass.answer(prompt, CRED) is None


def test_askpass_as_a_program_prints_one_line_or_nothing(tmp_path):
    cred = tmp_path / "c.json"
    cred.write_text(json.dumps(CRED))
    cred.chmod(0o600)

    def run(prompt, path=cred):
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": str(tmp_path),
            git_askpass.ENV_FILE: str(path),
        }
        return subprocess.run(
            [sys.executable, "-m", "agent_sessions.git_askpass", prompt],
            env=env,
            capture_output=True,
            text=True,
        )

    ok = run(f"Password for 'https://{USER}@{HOST}:8443': ")
    assert (ok.returncode, ok.stdout) == (0, TOKEN + "\n")
    other = run(f"Password for 'https://{USER}@evil.test:8443': ")
    assert other.returncode != 0 and other.stdout == "" and TOKEN not in other.stderr
    # A credential file other users could read is not a credential file.
    cred.chmod(0o644)
    loose = run(f"Password for 'https://{USER}@{HOST}:8443': ")
    assert loose.returncode != 0 and loose.stdout == ""
    assert run("x", tmp_path / "missing.json").returncode != 0


def test_the_askpass_program_is_a_declared_console_script():
    project = tomllib.loads((Path(__file__).parents[1] / "pyproject.toml").read_text())
    assert project["project"]["scripts"][repo_git.ASKPASS_NAME] == "agent_sessions.git_askpass:main"


# --- what a sign-in may be -------------------------------------------------------------------


@pytest.mark.parametrize(
    "auth, url",
    [
        ({"kind": "token", "token": TOKEN}, "git@forge.test:acme/x.git"),
        ({"kind": "token", "token": TOKEN}, "ssh://git@forge.test/acme/x.git"),
        ({"kind": "password", "token": TOKEN}, "https://forge.test/x.git"),
        ({"kind": "token"}, "https://forge.test/x.git"),
        ({"kind": "token", "token": TOKEN, "variable": "a"}, "https://forge.test/x.git"),
        ({"kind": "token", "token": TOKEN + "\nmore"}, "https://forge.test/x.git"),
        ({"kind": "token", "token": ""}, "https://forge.test/x.git"),
        ({"kind": "token", "token": TOKEN, "username": "a:b"}, "https://forge.test/x.git"),
        ({"kind": "token", "token": TOKEN, "username": "a b"}, "https://forge.test/x.git"),
        ({"kind": "token", "variable": "not a name"}, "https://forge.test/x.git"),
        ({"kind": "token", "token": TOKEN, "extra": 1}, "https://forge.test/x.git"),
        ("token", "https://forge.test/x.git"),
        # No UTF-8 encoding (a lone surrogate from a JSON escape): refused, never a 500 later.
        ({"kind": "token", "token": TOKEN + "\ud800"}, "https://forge.test/x.git"),
        ({"kind": "token", "token": TOKEN, "username": "a\ud800"}, "https://forge.test/x.git"),
        # More than 4096 BYTES, though fewer characters.
        ({"kind": "token", "token": "é" * 2049}, "https://forge.test/x.git"),
        # git percent-encodes such a host when it asks, so no answer could ever match it.
        ({"kind": "token", "token": TOKEN}, "https://bücher.test/x.git"),
        ({"kind": "token", "token": TOKEN}, "https://b%C3%BCcher.test/x.git"),
    ],
)
def test_a_malformed_sign_in_is_refused_without_echoing_it(roots, auth, url):
    with pytest.raises(store.StoreError) as e:
        repo_git.clone({"url": url, "parent": str(roots), "name": "x", "auth": auth})
    assert e.value.status == 422
    assert TOKEN not in e.value.detail and TOKEN not in json.dumps(e.value.extra)
    assert not (roots / "x").exists()


def test_a_request_holds_no_credential(roots):
    body = {
        "url": "https://forge.test/x.git",
        "parent": str(roots),
        "name": "x",
        "auth": {"kind": "token", "username": USER, "token": TOKEN},
    }
    request, typed = repo_git.parse_clone(body)
    assert typed == TOKEN and TOKEN not in repr(request)
    assert request.binding() == (
        "https://forge.test/x.git",
        str(roots),
        "x",
        "token",
        USER,
        "typed",
    )


# --- a clone as an operation -----------------------------------------------------------------


def _op() -> str:
    return str(uuid.uuid4())


def _wait(op_id: str, timeout: float = 20.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        got = clone_ops.status(op_id)
        if got["state"] != "running":
            return got
        time.sleep(0.02)
    raise AssertionError("the clone operation did not end")


class Held:
    """`repo_git._clone` replaced by one that waits, so the bookkeeping is deterministic."""

    def __init__(self, monkeypatch) -> None:
        self.release = threading.Event()
        self.started = threading.Semaphore(0)
        self.tokens: list[str | None] = []
        self.fail_tokens: set[str] = set()

        def clone(req, token):
            self.tokens.append(token)
            self.started.release()
            assert self.release.wait(20)
            if token in self.fail_tokens:
                raise store.StoreError(
                    f"fatal: Authentication failed for '{req.url}' ({token})", status=409
                )
            return {"path": os.path.join(req.parent, req.name), "branch": "main", "head": "abc"}

        monkeypatch.setattr(repo_git, "_clone", clone)


def _plain(roots, name="x", **auth):
    body = {"url": "https://forge.test/x.git", "parent": str(roots), "name": name}
    if auth:
        body["auth"] = {"kind": "token", **auth}
    return body


def test_an_operation_runs_and_reports_done_through_real_git(cloning, signin):
    op = _op()
    first = clone_ops.start(op, _body(cloning, username=USER, token=TOKEN))
    assert first == {"operation_id": op, "state": "running"}
    done = _wait(op)
    assert done["state"] == "done" and Path(done["result"]["path"], "README.md").is_file()
    assert TOKEN not in json.dumps(done) and TOKEN not in repr(clone_ops._operations[op])
    assert list(signin.iterdir()) == []


def test_two_posts_of_one_id_start_one_clone(roots, monkeypatch):
    held = Held(monkeypatch)
    op, body = _op(), _plain(roots)
    answers: list[dict] = []
    barrier = threading.Barrier(8)

    def post():
        barrier.wait()
        answers.append(clone_ops.start(op, dict(body)))

    threads = [threading.Thread(target=post) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert held.started.acquire(timeout=5)
    assert len(answers) == 8 and all(a["state"] == "running" for a in answers)
    held.release.set()
    assert _wait(op)["state"] == "done"
    assert len(held.tokens) == 1
    # Ended, the same id still answers with the same outcome and clones nothing.
    assert clone_ops.start(op, dict(body))["state"] == "done" and len(held.tokens) == 1


@pytest.mark.parametrize(
    "change",
    [
        {"url": "https://forge.test/other.git"},
        {"name": "elsewhere"},
        {"auth": {"kind": "token", "token": TOKEN}},
    ],
)
def test_an_id_reused_for_another_request_is_refused(roots, monkeypatch, change):
    held = Held(monkeypatch)
    held.release.set()
    op = _op()
    clone_ops.start(op, _plain(roots))
    assert _wait(op)["state"] == "done"
    with pytest.raises(store.Conflict, match="already names another clone"):
        clone_ops.start(op, {**_plain(roots), **change})
    assert len(held.tokens) == 1


def test_a_sign_in_selection_is_part_of_the_binding_and_the_token_value_is_not(roots, monkeypatch):
    held = Held(monkeypatch)
    held.release.set()
    op = _op()
    clone_ops.start(op, _plain(roots, username=USER, token=TOKEN))
    _wait(op)
    for other in ({"username": "someone", "token": TOKEN}, {"username": USER, "variable": "a"}):
        with pytest.raises(store.Conflict):
            clone_ops.start(op, _plain(roots, **other))
    assert clone_ops.start(op, _plain(roots, username=USER, token=WRONG))["state"] == "done"
    assert held.tokens == [TOKEN]


def test_a_corrected_token_needs_a_new_id_and_the_old_id_keeps_its_failure(roots, monkeypatch):
    held = Held(monkeypatch)
    held.release.set()
    held.fail_tokens = {WRONG}
    old = _op()
    clone_ops.start(old, _plain(roots, username=USER, token=WRONG))
    failed = _wait(old)
    assert failed["state"] == "failed" and failed["error"]["kind"] == "auth"
    assert WRONG not in json.dumps(failed)
    # The corrected token under the OLD id: the recorded failure, and nothing is cloned.
    again = clone_ops.start(old, _plain(roots, username=USER, token=TOKEN))
    assert again == failed and held.tokens == [WRONG]
    # Under a NEW id it clones.
    new = _op()
    clone_ops.start(new, _plain(roots, username=USER, token=TOKEN))
    assert _wait(new)["state"] == "done" and held.tokens == [WRONG, TOKEN]
    assert clone_ops.status(old) == failed


def test_a_third_clone_is_refused_at_once_and_nothing_waits(roots, monkeypatch):
    held = Held(monkeypatch)
    first, second, third = _op(), _op(), _op()
    clone_ops.start(first, _plain(roots, "a"))
    clone_ops.start(second, _plain(roots, "b", token=TOKEN))
    assert held.started.acquire(timeout=5) and held.started.acquire(timeout=5)
    began = time.monotonic()
    with pytest.raises(store.StoreError) as e:
        clone_ops.start(third, _plain(roots, "c", token=WRONG))
    assert e.value.status == 429 and e.value.extra["kind"] == "busy"
    assert time.monotonic() - began < 1.0
    with pytest.raises(store.StoreError) as sync:
        repo_git.clone(_plain(roots, "d"))
    assert sync.value.status == 429
    # Nothing was queued: the refused id is unknown, and its token went nowhere.
    with pytest.raises(store.StoreError) as unknown:
        clone_ops.status(third)
    assert unknown.value.status == 404 and WRONG not in held.tokens
    # The status of a held clone answers at once.
    began = time.monotonic()
    assert clone_ops.status(first)["state"] == "running"
    assert time.monotonic() - began < 1.0
    held.release.set()
    assert _wait(first)["state"] == "done" and _wait(second)["state"] == "done"
    # The places came back.
    after = _op()
    clone_ops.start(after, _plain(roots, "e"))
    assert _wait(after)["state"] == "done"


def test_a_running_operation_is_never_dropped_and_ended_ones_expire(roots, monkeypatch):
    held = Held(monkeypatch)
    running = _op()
    clone_ops.start(running, _plain(roots, "a"))
    assert held.started.acquire(timeout=5)
    monkeypatch.setattr(clone_ops, "RETAIN_MAX", 2)
    with clone_ops._lock:
        for i in range(5):
            clone_ops._operations[f"ended-{i}"] = clone_ops._Operation(
                ("x",), "done", ended=time.time() - 10 + i, result={}
            )
        clone_ops._operations["ancient"] = clone_ops._Operation(
            ("x",), "failed", ended=time.time() - clone_ops.RETAIN_S - 5, error={}
        )
        clone_ops._sweep(time.time())
        kept = set(clone_ops._operations)
    assert kept == {running, "ended-3", "ended-4"}
    with clone_ops._lock:
        clone_ops._sweep(time.time() + 10 * clone_ops.RETAIN_S)
        assert set(clone_ops._operations) == {running}
    held.release.set()
    assert _wait(running)["state"] == "done"


@pytest.mark.parametrize("bad", ["", "nope", "A0000000-0000-0000-0000-000000000000", 7, None])
def test_an_operation_id_is_a_uuid(roots, bad):
    with pytest.raises(store.StoreError) as e:
        clone_ops.start(bad, _plain(roots))
    assert e.value.status == 422
    with pytest.raises(store.StoreError):
        clone_ops.status(bad)


# --- routes ------------------------------------------------------------------------------------


def test_the_clone_routes_answer_202_then_the_operation_and_never_the_token(
    roots, auth_cfg, monkeypatch
):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app
    from agent_sessions.routes import playbooks as routes

    held = Held(monkeypatch)
    held.fail_tokens = {WRONG}
    c = TestClient(create_app(auth_cfg), base_url=auth_cfg.origin)
    op = _op()
    status_url = f"{routes.PREFIX}/clone/{op}"
    assert c.get(status_url).status_code == 401
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    assert r.status_code == 303
    hdr = {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": auth_cfg.origin}
    body = {**_plain(roots, username=USER, token=WRONG), "operation_id": op}
    assert c.post(routes.PREFIX + "/clone", json=body).status_code == 403
    assert c.get(status_url).status_code == 404

    # A validation error names the field, never the value.
    bad = c.post(
        routes.PREFIX + "/clone",
        json={**body, "auth": {"kind": "token", "token": WRONG + "\n"}},
        headers=hdr,
    )
    assert bad.status_code == 422 and WRONG not in bad.text

    r = c.post(routes.PREFIX + "/clone", json=body, headers=hdr)
    assert r.status_code == 202 and r.json() == {"operation_id": op, "state": "running"}
    assert r.headers["cache-control"] == "no-store" and WRONG not in r.text
    running = c.get(status_url)
    assert running.status_code == 200 and running.json()["state"] == "running"
    held.release.set()
    _wait(op)
    failed = c.get(status_url)
    assert failed.json()["state"] == "failed" and failed.json()["error"]["kind"] == "auth"
    assert WRONG not in failed.text and failed.headers["cache-control"] == "no-store"
    other = c.post(routes.PREFIX + "/clone", json={**body, "name": "elsewhere"}, headers=hdr)
    assert other.status_code == 409
    assert c.get(f"{routes.PREFIX}/clone/not-an-id").status_code == 422
