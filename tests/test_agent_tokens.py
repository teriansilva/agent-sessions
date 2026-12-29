"""Long-lived agent login tokens (#2515): sealed at rest, captured from the vendor's sign-in, handed
to launches on their login and nowhere else.

Fixture recipe, temporary homes and key file; no real CLI and no real login.
"""

from __future__ import annotations

import asyncio
import shutil
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_sessions import agent_account_signin as signin
from agent_sessions import agent_account_store as store
from agent_sessions import agent_accounts, agent_tokens, native_runtime, native_worker
from agent_sessions.plugins import kinds

pytestmark = pytest.mark.real_accounts

ENGINE = "agent"
RECIPE = {
    "home_env": "AGENT_HOME",
    "default_home": "~/.agent",
    "private": ("login.json",),
    "shared_dirs": ("sessions", "skills"),
    "shared_files": ("settings.json",),
    "clear_env": ("AGENT_API_KEY", "AGENT_TOKEN"),
    "login": ("login",),
    "status": ("login", "status"),
    "token_login": ("mint-token",),
    "token_env": "AGENT_TOKEN",
}
TOKEN = "sk-ant-oat01-" + "A1b2_C3-" * 12
OTHER = "sk-ant-oat01-" + "Z" * 90


@pytest.fixture
def pool(tmp_path, monkeypatch):
    monkeypatch.setitem(kinds.ACCOUNT_RECIPES, "fixture-token", RECIPE)
    monkeypatch.setenv(agent_accounts.ROOT_ENV, str(tmp_path / "accounts"))
    monkeypatch.setenv("AGENT_SESSIONS_TEMPLATE_SECRETS_KEY", str(tmp_path / "keys" / "k.key"))
    default = tmp_path / "default"
    (default / "sessions").mkdir(parents=True)
    monkeypatch.setenv("AGENT_HOME", str(default))
    for name in ("AGENT_API_KEY", "AGENT_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    return SimpleNamespace(
        engine_id=ENGINE,
        manifest=SimpleNamespace(accounts_kind="fixture-token", launch=None),
        entrypoint_path=lambda: str(tmp_path / "bin" / "agent"),
    )


# --- the store -----------------------------------------------------------------------------------


def test_a_token_is_sealed_beside_the_home_never_inside_it(pool):
    acc = store.add(pool, "Max 2")["id"]
    agent_tokens.save(ENGINE, acc, TOKEN)
    path = agent_tokens.path(ENGINE, acc)
    home = agent_accounts.home(ENGINE, acc)
    assert path.parent == home.parent and not path.is_relative_to(home)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert TOKEN.encode() not in path.read_bytes()  # sealed, never plain
    assert agent_tokens.load(ENGINE, acc) == TOKEN
    assert store.listing(pool)["accounts"][0]["token"] is True


def test_a_token_moved_to_another_login_does_not_open(pool):
    agent_tokens.save(ENGINE, "a-1", TOKEN)
    shutil.copy(agent_tokens.path(ENGINE, "a-1"), agent_tokens.path(ENGINE, "a-2"))
    assert agent_tokens.load(ENGINE, "a-2") is None
    shutil.copy(agent_tokens.path(ENGINE, "a-1"), agent_tokens.path(ENGINE, "default"))
    assert agent_tokens.load(ENGINE, "default") is None


def test_another_key_or_a_tampered_file_reads_as_no_token(pool, tmp_path, monkeypatch):
    agent_tokens.save(ENGINE, "a-1", TOKEN)
    path = agent_tokens.path(ENGINE, "a-1")
    blob = bytearray(path.read_bytes())
    blob[-1] ^= 1
    path.write_bytes(bytes(blob))
    assert agent_tokens.load(ENGINE, "a-1") is None
    agent_tokens.save(ENGINE, "a-1", TOKEN)
    monkeypatch.setenv("AGENT_SESSIONS_TEMPLATE_SECRETS_KEY", str(tmp_path / "keys" / "other.key"))
    assert agent_tokens.load(ENGINE, "a-1") is None


@pytest.mark.parametrize(
    "bad", ["", "sk-ant-api03-" + "A" * 90, "sk-ant-oat01-short", TOKEN + " x"]
)
def test_only_a_token_shaped_value_is_kept(pool, bad):
    with pytest.raises(agent_accounts.AccountError):
        agent_tokens.save(ENGINE, "a-1", bad)
    assert not agent_tokens.path(ENGINE, "a-1").exists()


def test_load_file_refuses_a_path_that_is_no_token_file(pool, tmp_path):
    agent_tokens.save(ENGINE, "a-1", TOKEN)
    stray = tmp_path / "elsewhere" / "a-1.token"
    stray.parent.mkdir()
    shutil.copy(agent_tokens.path(ENGINE, "a-1"), stray)
    assert agent_tokens.load_file(stray) is None
    assert agent_tokens.load_file("relative/a-1.token") is None
    assert agent_tokens.load_file(None) is None


def test_removing_an_account_forgets_its_token(pool):
    acc = store.add(pool, "Max 2")["id"]
    agent_tokens.save(ENGINE, acc, TOKEN)
    store.remove(pool, acc)
    assert not agent_tokens.path(ENGINE, acc).exists()


# --- the launch ----------------------------------------------------------------------------------


def test_an_account_launch_gets_its_token_after_the_clearing(pool):
    acc = store.add(pool, "Max 2")["id"]
    store.set_new_sessions(pool, acc)
    launch = store.for_launch(pool, [f"{ENGINE}:s1"], new=True)
    env = {"AGENT_TOKEN": "inherited", "AGENT_API_KEY": "sk-app", "KEEP": "1"}
    launch.apply(env)
    assert "AGENT_TOKEN" not in env and "AGENT_API_KEY" not in env  # no token yet: cleared
    agent_tokens.save(ENGINE, acc, TOKEN)
    env = {"AGENT_TOKEN": "inherited", "KEEP": "1"}
    launch.apply(env)
    assert env == {"AGENT_TOKEN": TOKEN, "AGENT_HOME": str(launch.home), "KEEP": "1"}


def test_the_default_login_gets_only_its_token_never_the_home_variable(pool):
    env = {"KEEP": "1"}
    store.apply_login(pool, None, env)
    assert env == {"KEEP": "1"}  # no token: byte-identical
    agent_tokens.save(ENGINE, "default", TOKEN)
    store.apply_login(pool, None, env)
    assert env == {"KEEP": "1", "AGENT_TOKEN": TOKEN}


def test_the_default_logins_token_outranks_inherited_credentials(pool):
    """Hermes on #2516: an inherited API key or bearer would outrank the stored token (and bill
    another account), so a default-login launch with a token drops them, as an account launch
    does. The home variable stays as configured; without a token nothing changes."""
    inherited = {
        "KEEP": "1",
        "AGENT_API_KEY": "sk-app",
        "AGENT_TOKEN": "stale",
        "AGENT_HOME": "/cfg",
    }
    env = dict(inherited)
    store.apply_login(pool, None, env)
    assert env == inherited  # no token: byte-identical
    agent_tokens.save(ENGINE, "default", TOKEN)
    store.apply_login(pool, None, env)
    assert env == {"KEEP": "1", "AGENT_TOKEN": TOKEN, "AGENT_HOME": "/cfg"}
    config = native_runtime._account_config(None, pool)
    assert native_worker.account_environment({"account": config}, dict(inherited)) == env


def test_a_configured_default_home_is_kept_for_sign_in_and_status(pool, tmp_path, monkeypatch):
    """Hermes on #2516: an operator-configured home variable (CODEX_HOME=/custom) is where the
    default login's sessions run, so its sign-in and status use it too; an unset one is never
    introduced (covered above)."""
    from agent_sessions.plugins import process

    configured = tmp_path / "configured-home"
    configured.mkdir()
    monkeypatch.setenv("AGENT_HOME", str(configured))
    captured = []

    def wrapped(argv, cwd, unit, seconds, *, probe_kind=None, agent_env=None):
        captured.append(agent_env)
        raise process.ProcessError("stop before the spawn")

    monkeypatch.setattr(process, "_wrapped", wrapped)
    launch = store.for_signin(pool, "default")
    assert launch.home == configured

    async def go():
        async with process.spawn(pool, "account-signin", cwd=launch.home, account=launch):
            pass

    with pytest.raises(process.ProcessError, match="stop before"):
        asyncio.run(go())
    assert captured == [{"AGENT_HOME": str(configured)}]
    _fake_cli(tmp_path, f'[ "$AGENT_HOME" = "{configured}" ] && exit 0\nexit 1\n')
    assert store.signed_in(pool, "default") is True


def test_an_agent_without_a_token_recipe_gets_nothing(pool, monkeypatch):
    monkeypatch.setitem(
        kinds.ACCOUNT_RECIPES,
        "fixture-token",
        {k: v for k, v in RECIPE.items() if k not in ("token_login", "token_env")},
    )
    agent_tokens.save(ENGINE, "default", TOKEN)
    assert agent_tokens.default_token(pool) is None


def test_the_worker_config_names_the_token_file_never_the_token(pool):
    acc = store.add(pool, "Max 2")["id"]
    store.set_new_sessions(pool, acc)
    agent_tokens.save(ENGINE, acc, TOKEN)
    agent_tokens.save(ENGINE, "default", OTHER)
    launch = store.for_launch(pool, [f"{ENGINE}:s1"], new=True)
    on_account = native_runtime._account_config(launch, pool)
    on_default = native_runtime._account_config(None, pool)
    for config in (on_account, on_default):
        assert TOKEN not in repr(config) and OTHER not in repr(config)
    assert on_account == {
        "kind": "fixture-token",
        "home": str(launch.home),
        "token": str(agent_tokens.path(ENGINE, acc)),
    }
    default_file = str(agent_tokens.path(ENGINE, "default"))
    assert on_default == {"kind": "fixture-token", "token": default_file}
    base = {"KEEP": "1", "AGENT_TOKEN": "inherited"}
    assert native_worker.account_environment({"account": on_account}, dict(base)) == {
        "KEEP": "1",
        "AGENT_HOME": str(launch.home),
        "AGENT_TOKEN": TOKEN,
    }
    assert native_worker.account_environment({"account": on_default}, {"KEEP": "1"}) == {
        "KEEP": "1",
        "AGENT_TOKEN": OTHER,
    }


def test_the_default_login_without_a_token_writes_the_config_it_always_did(pool):
    assert native_runtime._account_config(None, pool) is None


@pytest.mark.parametrize(
    "value",
    [
        {"kind": "fixture-token"},
        {"kind": "fixture-token", "token": "relative.token"},
        {"kind": "fixture-token", "home": "/h", "token": "/t\n"},
        {"kind": "fixture-token", "home": "/h", "token": "/t", "extra": 1},
    ],
)
def test_the_worker_refuses_a_malformed_account(pool, value):
    with pytest.raises(native_worker.WorkerError):
        native_worker.account_environment({"account": value}, {})


# --- the sign-in ---------------------------------------------------------------------------------


def test_a_token_signin_runs_the_token_login_and_the_default_names_no_home(pool, monkeypatch):
    from agent_sessions.plugins import process

    acc = store.add(pool, "Max 2")["id"]
    captured = []

    def wrapped(argv, cwd, unit, seconds, *, probe_kind=None, agent_env=None):
        captured.append((argv, agent_env))
        raise process.ProcessError("stop before the spawn")

    monkeypatch.setattr(process, "_wrapped", wrapped)

    async def go(launch):
        async with process.spawn(pool, "account-signin", cwd=launch.home, account=launch):
            pass

    with pytest.raises(process.ProcessError, match="stop before"):
        asyncio.run(go(store.for_signin(pool, acc)))
    # No home configured for the app: the default login's sign-in must not invent one.
    monkeypatch.delenv("AGENT_HOME")
    default = store.for_signin(pool, "default")
    default.home.mkdir(parents=True, exist_ok=True)
    with pytest.raises(process.ProcessError, match="stop before"):
        asyncio.run(go(default))
    (on_account, env_account), (on_default, env_default) = captured
    assert on_account == [pool.entrypoint_path(), "mint-token"] == on_default
    assert env_account == {"AGENT_HOME": str(agent_accounts.home(ENGINE, acc))}
    assert "AGENT_HOME" not in env_default


SUCCESS = (
    b"\x1b[2K\x1b[1A\x1b[32m\xe2\x9c\x94 Long-lived authentication token created\x1b[0m\n\n"
    b"Your OAuth token (valid for 1 year):\n\x1b[33m"
    + TOKEN[:60].encode()
    + b"\x1b[0m\n\x1b[33m"
    + TOKEN[60:].encode()
    + b"\x1b[0m\n\nStore this token securely. You won't be able to see it again.\n"
)


def test_the_token_is_joined_back_across_the_renderers_wrap():
    assert signin.extract_token(SUCCESS) == TOKEN
    assert signin.extract_token(b"no token here") is None


def test_nothing_from_the_success_marker_on_reaches_the_browser(pool):
    capture = signin.TokenCapture(ENGINE, "default")
    sent = b""
    # Split mid-marker and mid-token: the browser still never sees either.
    for i in range(0, len(SUCCESS), 7):
        sent += capture.feed((b"Paste code here > " if i == 0 else b"") + SUCCESS[i : i + 7])
    sent += capture.finish(0)
    assert b"Paste code here > " in sent
    assert b"Long-lived" not in sent and TOKEN[:20].encode() not in sent
    assert TOKEN[60:].encode() not in sent
    assert b"Signed in" in sent
    assert capture.saved and agent_tokens.load(ENGINE, "default") == TOKEN


def test_a_prompt_is_never_held_back():
    capture = signin.TokenCapture(ENGINE, "default")
    assert capture.feed(b"Paste code here if prompted > ") == b"Paste code here if prompted > "
    assert capture.feed(b"...Lo") == b"..."  # could begin the marker: held
    assert capture.feed(b"ading\n") == b"Loading\n"  # it did not: released


def test_a_signin_that_ends_without_a_token_says_so_and_keeps_nothing(pool):
    capture = signin.TokenCapture(ENGINE, "default")
    assert capture.feed(b"Login cancelled\n") == b"Login cancelled\n"
    assert b"no login was received" in capture.finish(0)
    assert not capture.saved and capture.error
    assert not agent_tokens.path(ENGINE, "default").exists()


def test_a_token_that_cannot_be_kept_is_reported(pool, monkeypatch):
    def refuse(*_a, **_k):
        raise agent_accounts.AccountError("the token cannot be sealed (no key)")

    monkeypatch.setattr(agent_tokens, "save", refuse)
    capture = signin.TokenCapture(ENGINE, "default")
    capture.feed(SUCCESS)
    out = capture.finish(0)
    assert b"could not be kept" in out and not capture.saved
    assert TOKEN.encode() not in out


# --- the status and the session lookup -----------------------------------------------------------


def _fake_cli(tmp_path: Path, body: str) -> None:
    exe = tmp_path / "bin" / "agent"
    exe.parent.mkdir(parents=True, exist_ok=True)
    exe.write_text("#!/bin/sh\n" + body)
    exe.chmod(0o755)


def test_the_status_check_asks_with_the_logins_token(pool, tmp_path):
    acc = store.add(pool, "Max 2")["id"]
    _fake_cli(tmp_path, f'[ "$AGENT_TOKEN" = "{TOKEN}" ] && exit 0\nexit 1\n')
    assert store.signed_in(pool, acc) is False
    assert store.signed_in(pool, "default") is False
    agent_tokens.save(ENGINE, acc, TOKEN)
    agent_tokens.save(ENGINE, "default", TOKEN)
    assert store.signed_in(pool, acc) is True
    assert store.signed_in(pool, "default") is True


def test_the_default_status_check_never_introduces_a_home(pool, tmp_path, monkeypatch):
    # No home configured for the app: the check must not invent one.
    monkeypatch.delenv("AGENT_HOME")
    store.for_signin(pool, "default").home.mkdir(parents=True, exist_ok=True)  # "started once"
    _fake_cli(tmp_path, '[ -n "${AGENT_HOME+x}" ] && exit 1\nexit 0\n')
    assert store.signed_in(pool, "default") is True


def test_a_session_names_the_login_its_sign_in_signs_in(pool):
    acc = store.add(pool, "Max 2")["id"]
    store.set_new_sessions(pool, acc)
    store.for_launch(pool, [f"{ENGINE}:s1"], new=True)
    assert store.session_account(pool, f"{ENGINE}:s1") == {"account": acc, "label": "Max 2"}
    assert store.session_account(pool, f"{ENGINE}:never") == {
        "account": "default",
        "label": "default login",
    }
    store.remove(pool, acc)
    # #2499: a removed account's sessions refuse; no other login is the one to sign in.
    with pytest.raises(store.StoreError, match="removed"):
        store.session_account(pool, f"{ENGINE}:s1")


def test_no_split_point_lets_any_of_the_token_through(pool):
    """Every place the vendor's output can be cut into two reads, marker and token included: the
    browser never receives a byte from the marker on, and the token is still captured whole."""
    stream = b"Paste code here if prompted > \r\n" + SUCCESS
    cut = stream.index(b"\x1b[32m\xe2\x9c\x94 Long-lived") + len(b"\x1b[32m\xe2\x9c\x94 ")
    for at in range(1, len(stream)):
        capture = signin.TokenCapture(ENGINE, "default")
        sent = capture.feed(stream[:at]) + capture.feed(stream[at:]) + capture.finish(0)
        assert sent.startswith(stream[:cut]), at
        assert b"Long-lived" not in sent and b"oat01" not in sent
        assert TOKEN[70:].encode() not in sent
        assert capture.saved, at
    assert agent_tokens.load(ENGINE, "default") == TOKEN


def test_a_disconnected_signin_replays_only_what_the_capture_let_through(pool):
    """The reader feeds the capture BEFORE `deliver`, so bytes held for a lost socket (and replayed
    on reattach) are already cut: the replay path cannot carry the token either."""
    from agent_sessions.plugins import signin as plugin_signin

    live = plugin_signin._Live()  # no socket: everything is held for the next attach
    capture = signin.TokenCapture(ENGINE, "default")

    async def pump():
        for i in range(0, len(SUCCESS), 5):
            data = capture.feed(SUCCESS[i : i + 5])
            if data:
                await live.deliver(data)
        await live.deliver(capture.finish(0))

    asyncio.run(pump())
    assert b"oat01" not in bytes(live.pending) and b"Long-lived" not in bytes(live.pending)
    assert b"Signed in" in bytes(live.pending)
