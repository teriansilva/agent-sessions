"""Adopting the default login into a named account (#2499).

Everything runs on temporary homes and a fake ``/proc``: ``HOME``, the default home and
``AGENT_SESSIONS_ACCOUNTS_DIR`` are under ``tmp_path``. No real CLI, no real login, and nothing
here can reach the operator's own login files.
"""

from __future__ import annotations

import ast
import errno
import json
import os
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_sessions import agent_account_adopt as adopt
from agent_sessions import agent_account_store as store
from agent_sessions import agent_accounts, agent_tokens
from agent_sessions.plugins import kinds

pytestmark = pytest.mark.real_accounts

ENGINE = "agent"
RECIPE = {
    "home_env": "AGENT_HOME",
    "default_home": "~/.agent",
    "private": ("login.json", "config.json"),
    "shared_dirs": ("sessions",),
    "shared_files": ("settings.json",),
    "clear_env": ("AGENT_API_KEY", "AGENT_TOKEN"),
    "login": ("login",),
    "status": ("login", "status"),
    "token_login": ("setup-token",),
    "token_env": "AGENT_TOKEN",
    "adopt_move": ("login.json",),
}
TOKEN = "sk-ant-oat01-" + "A" * 60
LOGIN = b'{"refresh": "rotating"}'


@pytest.fixture
def env(tmp_path, monkeypatch):
    """A provider naming the fixture recipe; HOME, the default home, the accounts dir, the token
    key and the process table all under tmp."""
    monkeypatch.setitem(kinds.ACCOUNT_RECIPES, "fixture-adopt", RECIPE)
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("AGENT_HOME", raising=False)
    monkeypatch.setenv(agent_accounts.ROOT_ENV, str(tmp_path / "accounts"))
    monkeypatch.setenv("AGENT_SESSIONS_TEMPLATE_SECRETS_KEY", str(tmp_path / "keys" / "k.key"))
    default = home / ".agent"
    (default / "sessions").mkdir(parents=True)
    (default / "login.json").write_bytes(LOGIN)
    binary = tmp_path / "bin" / "agent"
    binary.parent.mkdir()
    binary.write_text("#!/bin/true\n")
    proc = tmp_path / "proc"
    proc.mkdir()
    monkeypatch.setattr(adopt, "PROC_ROOT", proc)
    prov = SimpleNamespace(
        engine_id=ENGINE,
        manifest=SimpleNamespace(accounts_kind="fixture-adopt", launch=None),
        entrypoint_path=lambda: str(binary),
    )
    return SimpleNamespace(prov=prov, default=default, binary=binary, proc=proc, home=home)


def _process(env, pid: int, environ: dict | None, *, exe=None, argv=None) -> None:
    d = env.proc / str(pid)
    d.mkdir()
    os.symlink(str(exe if exe is not None else env.binary), d / "exe")
    (d / "cmdline").write_bytes(b"\0".join(a.encode() for a in (argv or [str(env.binary)])) + b"\0")
    if environ is not None:
        block = b"".join(f"{k}={v}".encode() + b"\0" for k, v in environ.items())
        (d / "environ").write_bytes(block)


def _state() -> dict:
    path = agent_accounts.root() / "state.json"
    return json.loads(path.read_text()) if path.exists() else store._empty()


def _pool() -> dict:
    return _state()["engines"].get(ENGINE, {})


def _seed(key: str, account: str) -> None:
    def change(doc):
        doc["assignments"][key] = {"account": account, "at": 1}

    store._mutate(change)


# --- move, never copy ----------------------------------------------------------------------------


def test_adopting_moves_the_login_never_copies_it(env):
    before = os.stat(env.default / "login.json")
    acc = adopt.adopt(env.prov, "Main")
    home = agent_accounts.home(ENGINE, acc["id"])
    assert not os.path.lexists(env.default / "login.json")  # one holder: the account
    after = os.stat(home / "login.json")
    assert (after.st_ino, after.st_dev) == (before.st_ino, before.st_dev)  # the same file
    assert (home / "login.json").read_bytes() == LOGIN
    assert agent_accounts.problems(agent_accounts.recipe("fixture-adopt"), home, env.default) == []
    pool = _pool()
    assert pool["legacy"] == acc["id"] and pool["new_sessions"] == acc["id"]
    assert "adopting" not in pool
    assert [a.get("adopted") for a in pool["accounts"]] == [True]
    listing = store.listing(env.prov)
    assert listing["legacy"] == acc["id"] and listing["adopting"] is None
    assert listing["adopt"] == {"available": False, "reason": "the default login was adopted"}
    assert listing["accounts"][0]["adopted"] is True
    assert str(agent_accounts.root()) not in json.dumps(listing)


def test_an_existing_pick_is_kept_and_a_second_adoption_refused(env):
    other = store.add(env.prov, "Other")["id"]
    store.set_new_sessions(env.prov, other)
    adopt.adopt(env.prov, "Main")
    assert _pool()["new_sessions"] == other
    with pytest.raises(store.StoreError, match="already adopted"):
        adopt.adopt(env.prov, "Again")


def test_the_stored_default_token_is_resealed_under_the_account(env):
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    acc = adopt.adopt(env.prov, "Main")
    assert agent_tokens.load(ENGINE, acc["id"]) == TOKEN
    assert agent_tokens.load(ENGINE, store.DEFAULT) is None
    assert not agent_tokens.path(ENGINE, store.DEFAULT).exists()


def test_a_token_only_login_is_adopted_too(env):
    (env.default / "login.json").unlink()
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    acc = adopt.adopt(env.prov, "Main")
    assert agent_tokens.load(ENGINE, acc["id"]) == TOKEN


def test_nothing_to_adopt_a_link_and_a_label_clash_refuse(env):
    store.add(env.prov, "Main")
    with pytest.raises(store.StoreError, match="label"):
        adopt.adopt(env.prov, "main")
    (env.default / "login.json").unlink()
    assert store.listing(env.prov)["adopt"]["reason"] == "the default login is not signed in"
    with pytest.raises(store.StoreError, match="not signed in"):
        adopt.adopt(env.prov, "X")
    os.symlink(env.home / "elsewhere.json", env.default / "login.json")
    with pytest.raises(store.StoreError, match="not a regular file"):
        adopt.adopt(env.prov, "X")
    assert "adopting" not in _pool()


def test_another_filesystem_refuses_and_leaves_the_login(env, monkeypatch):
    real = os.rename

    def exdev(src, dst):
        if str(src).endswith("login.json"):
            raise OSError(errno.EXDEV, "Invalid cross-device link")
        return real(src, dst)

    monkeypatch.setattr(adopt.os, "rename", exdev)
    with pytest.raises(store.StoreError, match="another filesystem"):
        adopt.adopt(env.prov, "Main")
    assert (env.default / "login.json").read_bytes() == LOGIN
    assert "adopting" not in _pool()  # nothing of the login left in the account: intent cleared
    assert store.for_launch(env.prov, [f"{ENGINE}:old"], new=False) is None


# --- the legacy binding --------------------------------------------------------------------------


def test_legacy_sessions_follow_the_login_and_refuse_once_its_account_is_removed(env):
    _seed(f"{ENGINE}:recorded", store.DEFAULT)
    for key in (f"{ENGINE}:recorded", f"{ENGINE}:never"):
        assert store.for_launch(env.prov, [key], new=False) is None  # before: the default login
    assert store.session_account(env.prov, f"{ENGINE}:never")["account"] == store.DEFAULT
    acc = adopt.adopt(env.prov, "Main")
    for key in (f"{ENGINE}:recorded", f"{ENGINE}:never"):
        launch = store.for_launch(env.prov, [key], new=False)
        assert launch.account_id == acc["id"]
    # A recorded `default` session relaunched before it wrote history follows the login too.
    assert store.for_launch(env.prov, [f"{ENGINE}:recorded"], new=True).account_id == acc["id"]
    assert store.session_account(env.prov, f"{ENGINE}:never") == {
        "account": acc["id"],
        "label": "Main",
    }
    assert f"{ENGINE}:never" not in _state()["assignments"]  # no historical row is written
    with pytest.raises(store.StoreError, match="adopted"):
        store.for_signin(env.prov, store.DEFAULT)
    store.remove(env.prov, acc["id"])
    assert _pool()["legacy"] == acc["id"]  # final: never back to the default home
    with pytest.raises(store.AccountRefused, match="adopted into an account that was removed"):
        store.for_launch(env.prov, [f"{ENGINE}:never"], new=False)
    with pytest.raises(store.AccountRefused, match="no account is picked"):
        store.for_launch(env.prov, [f"{ENGINE}:new"], new=True)


def test_usage_stops_asking_the_default_login_once_adopted(env):
    store.add(env.prov, "Other")
    assert store.usage_view(env.prov)["default"] is True
    assert store.usage_view(env.prov)["active"] == store.DEFAULT
    acc = adopt.adopt(env.prov, "Main")
    view = store.usage_view(env.prov)
    assert view["default"] is False and view["active"] == acc["id"]


# --- the journal ---------------------------------------------------------------------------------


@pytest.mark.parametrize("step", ["journal", "moved:login.json", "token", "commit"])
def test_an_adoption_interrupted_anywhere_is_finished_by_running_it_again(env, monkeypatch, step):
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    _seed(f"{ENGINE}:old", store.DEFAULT)

    def crash(name):
        if name == step:
            raise KeyboardInterrupt(name)  # not an Exception: nothing on the way may swallow it

    monkeypatch.setattr(adopt, "_step", crash)
    with pytest.raises(KeyboardInterrupt):
        adopt.adopt(env.prov, "Main")
    journal = _pool()["adopting"]
    assert journal["label"] == "Main"
    # While it stands: legacy sessions and a default-login sign-in refuse; the UI offers Finish.
    with pytest.raises(store.AccountRefused, match="did not finish"):
        store.for_launch(env.prov, [f"{ENGINE}:old"], new=False)
    with pytest.raises(store.StoreError, match="did not finish"):
        store.for_signin(env.prov, store.DEFAULT)
    assert store.listing(env.prov)["adopting"] == {"label": "Main"}
    # Exactly one holder of the vendor file at the crash.
    home = agent_accounts.home(ENGINE, journal["id"])
    holders = [p for p in (env.default / "login.json", home / "login.json") if os.path.lexists(p)]
    assert len(holders) == 1

    monkeypatch.setattr(adopt, "_step", lambda name: None)
    acc = adopt.adopt(env.prov, "ignored")  # Finish: the journal's own label and id
    assert acc["id"] == journal["id"] and acc["label"] == "Main"
    assert (home / "login.json").read_bytes() == LOGIN
    assert not os.path.lexists(env.default / "login.json")
    assert agent_tokens.load(ENGINE, acc["id"]) == TOKEN
    assert not agent_tokens.path(ENGINE, store.DEFAULT).exists()
    assert "adopting" not in _pool()
    assert store.for_launch(env.prov, [f"{ENGINE}:old"], new=False).account_id == acc["id"]


def test_a_login_in_both_places_refuses_finish_and_keeps_the_journal(env, monkeypatch):
    monkeypatch.setattr(adopt, "_step", _crash_at("moved:login.json"))
    with pytest.raises(KeyboardInterrupt):
        adopt.adopt(env.prov, "Main")
    (env.default / "login.json").write_bytes(b'{"signed in": "again"}')  # a second login
    monkeypatch.setattr(adopt, "_step", lambda name: None)
    with pytest.raises(store.StoreError, match="both"):
        adopt.adopt(env.prov, "Main")
    assert _pool()["adopting"]["label"] == "Main"


def test_a_crashed_adoption_whose_finish_meets_a_live_process_keeps_its_journal(env, monkeypatch):
    monkeypatch.setattr(adopt, "_step", _crash_at("moved:login.json"))
    with pytest.raises(KeyboardInterrupt):
        adopt.adopt(env.prov, "Main")
    monkeypatch.setattr(adopt, "_step", lambda name: None)
    _process(env, 4242, {"HOME": str(env.home)})  # the plain CLI, on the default login
    with pytest.raises(store.StoreError, match="1 process runs"):
        adopt.adopt(env.prov, "Main")
    assert _pool()["adopting"]["label"] == "Main"  # never cleared with the login half-moved
    with pytest.raises(store.AccountRefused, match="did not finish"):
        store.for_launch(env.prov, [f"{ENGINE}:old"], new=False)


def test_the_token_intermediate_state_recovers_deterministically(env, monkeypatch):
    """Both sealed files present (crash after the new one is durable, before the old one is
    removed), and a target sealed under something else: Finish ends with exactly one, the
    account's, readable."""
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    monkeypatch.setattr(adopt, "_step", _crash_at("moved:login.json"))
    with pytest.raises(KeyboardInterrupt):
        adopt.adopt(env.prov, "Main")
    account_id = _pool()["adopting"]["id"]
    agent_tokens.save(ENGINE, account_id, TOKEN)  # the new file durable, the old one not removed
    assert agent_tokens.move(ENGINE, store.DEFAULT, account_id) is True  # a retry of the move
    assert agent_tokens.load(ENGINE, account_id) == TOKEN
    assert not agent_tokens.path(ENGINE, store.DEFAULT).exists()
    # A target that does not open (another key, tampered) is re-sealed from the source.
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    agent_tokens.path(ENGINE, account_id).write_bytes(b"tampered")
    monkeypatch.setattr(adopt, "_step", lambda name: None)
    adopt.adopt(env.prov, "Main")
    assert agent_tokens.load(ENGINE, account_id) == TOKEN
    assert not agent_tokens.path(ENGINE, store.DEFAULT).exists()


def _crash_at(step):
    def crash(name):
        if name == step:
            raise KeyboardInterrupt(name)

    return crash


# --- the fence -----------------------------------------------------------------------------------


def test_a_default_login_process_refuses_before_anything_moves(env):
    _process(env, 100, {"HOME": str(env.home), "AGENT_TOKEN": TOKEN})
    with pytest.raises(store.StoreError) as refused:
        adopt.adopt(env.prov, "Main")
    assert "1 process runs" in str(refused.value) and TOKEN not in str(refused.value)
    assert (env.default / "login.json").read_bytes() == LOGIN
    assert "adopting" not in _pool() and _pool().get("accounts", []) == []


def test_the_census_counts_what_runs_on_the_default_login_only(env, tmp_path):
    rec = agent_accounts.recipe("fixture-adopt")
    other = tmp_path / "bin" / "other"
    other.write_text("")
    _process(env, 1, {"HOME": str(env.home), "AGENT_HOME": "/x/accounts/agent/a-1"})  # an account
    _process(env, 2, {"HOME": str(env.home)}, exe=other, argv=[str(other)])  # not the agent
    _process(env, 3, {"HOME": str(env.home), "AGENT_HOME": str(env.default)})  # configured default
    assert adopt.default_login_processes(env.prov, rec) == 1
    _process(env, 4, None)  # an environment that cannot be read counts (fail closed)
    assert adopt.default_login_processes(env.prov, rec) == 2
    # An older version of the CLI (another file), started before an update: named like it.
    _process(env, 5, {"HOME": str(env.home)}, exe=other, argv=["agent", "--resume"])
    assert adopt.default_login_processes(env.prov, rec) == 3


def test_a_process_appearing_during_the_move_rolls_this_calls_move_back(env, monkeypatch):
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    answers = iter([0, 1])
    monkeypatch.setattr(adopt, "default_login_processes", lambda prov, rec: next(answers))
    with pytest.raises(store.StoreError, match="process runs"):
        adopt.adopt(env.prov, "Main")
    assert (env.default / "login.json").read_bytes() == LOGIN
    assert agent_tokens.load(ENGINE, store.DEFAULT) == TOKEN
    assert "adopting" not in _pool()  # a verified complete rollback clears the intent
    assert _pool().get("accounts", []) == []


def test_a_rollback_that_fails_keeps_the_journal(env, monkeypatch):
    answers = iter([0, 1])
    monkeypatch.setattr(adopt, "default_login_processes", lambda prov, rec: next(answers))
    real = os.rename

    def no_way_back(src, dst):
        if str(dst).startswith(str(env.default)):
            raise OSError(errno.EACCES, "Permission denied")
        return real(src, dst)

    monkeypatch.setattr(adopt.os, "rename", no_way_back)
    with pytest.raises(store.StoreError, match="could not be undone"):
        adopt.adopt(env.prov, "Main")
    assert _pool()["adopting"]["label"] == "Main"


def test_a_login_rewritten_into_the_default_home_during_the_move_refuses(env, monkeypatch):
    """A writer read the login before the move, wrote a refreshed one after it and exited between
    the scans: the moved copy may be stale, so nothing commits and the journal stands."""

    def rewrite(name):
        if name == "token":
            (env.default / "login.json").write_bytes(b'{"refresh": "rotated"}')

    monkeypatch.setattr(adopt, "_step", rewrite)
    with pytest.raises(store.StoreError, match="written into the default home"):
        adopt.adopt(env.prov, "Main")
    assert _pool()["adopting"]["label"] == "Main" and _pool().get("legacy") is None


# --- durability (Hermes on #2524) -------------------------------------------------------------


def test_a_directory_that_cannot_be_synced_raises(env):
    with pytest.raises(store.StoreError, match="cannot be made durable"):
        adopt._sync_dir(env.home / "missing")


def test_a_failed_durability_barrier_after_the_move_keeps_the_journal(env, monkeypatch):
    """The rename happened, but its directory could not be synced: nothing commits, the journal
    stands (the login is in the account, unconfirmed on disk), and Finish completes it."""
    real = adopt._sync_dir
    armed = {"on": True}

    def flaky(path):
        if armed["on"] and path.name.startswith("a-"):
            if (path / "login.json").exists():  # the account home, after the move
                raise store.StoreError(f"{path.name}: cannot be made durable (Input/output error)")
        return real(path)

    monkeypatch.setattr(adopt, "_sync_dir", flaky)
    with pytest.raises(store.StoreError, match="cannot be made durable"):
        adopt.adopt(env.prov, "Main")
    pool = _pool()
    assert pool["adopting"]["label"] == "Main" and pool.get("legacy") is None
    with pytest.raises(store.AccountRefused, match="did not finish"):
        store.for_launch(env.prov, [f"{ENGINE}:old"], new=False)
    # Finish while the failure is still there: the move is already done, so this run renames
    # nothing, and must still refuse rather than commit an unconfirmed move.
    with pytest.raises(store.StoreError, match="cannot be made durable"):
        adopt.adopt(env.prov, "Main")
    assert _pool()["adopting"]["label"] == "Main" and _pool().get("legacy") is None
    armed["on"] = False
    acc = adopt.adopt(env.prov, "Main")
    assert _pool()["legacy"] == acc["id"] and "adopting" not in _pool()


def test_a_source_token_that_cannot_be_removed_keeps_the_journal(env, monkeypatch):
    """Both sealed files would stay readable: the move is not a success, nothing commits, and
    Finish removes the earlier one once it can."""
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    real = os.unlink
    armed = {"on": True}

    def no_unlink(p, *a, **k):
        if armed["on"] and str(p).endswith("default.token"):
            raise OSError(errno.EACCES, "Permission denied")
        return real(p, *a, **k)

    monkeypatch.setattr(agent_tokens.os, "unlink", no_unlink)
    with pytest.raises(store.StoreError, match="earlier token cannot be removed"):
        adopt.adopt(env.prov, "Main")
    journal = _pool()["adopting"]
    assert _pool().get("legacy") is None
    assert agent_tokens.load(ENGINE, store.DEFAULT) == TOKEN  # still fenced by the journal
    armed["on"] = False
    acc = adopt.adopt(env.prov, "Main")
    assert acc["id"] == journal["id"]
    assert agent_tokens.load(ENGINE, acc["id"]) == TOKEN
    assert not agent_tokens.path(ENGINE, store.DEFAULT).exists()


def test_an_unconfirmed_token_removal_is_confirmed_before_any_finish_commits(env, monkeypatch):
    """The earlier token was unlinked but its directory could not be synced. Every later run,
    which finds no earlier token and so removes nothing, must still confirm that directory before
    it commits."""
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    engine_dir = agent_tokens.path(ENGINE, store.DEFAULT).parent
    armed = {"on": True}

    def failing(module_sync, error):
        def sync(path):
            if armed["on"] and path == engine_dir and not (path / "default.token").exists():
                raise error(f"{path.name}: cannot be made durable (Input/output error)")
            return module_sync(path)

        return sync

    monkeypatch.setattr(
        agent_tokens, "_sync_dir", failing(agent_tokens._sync_dir, agent_accounts.AccountError)
    )
    monkeypatch.setattr(adopt, "_sync_dir", failing(adopt._sync_dir, store.StoreError))
    for _ in range(2):  # the first run, then a Finish with the failure still armed
        with pytest.raises(store.StoreError, match="durable"):
            adopt.adopt(env.prov, "Main")
        assert _pool()["adopting"]["label"] == "Main" and _pool().get("legacy") is None
    armed["on"] = False
    acc = adopt.adopt(env.prov, "Main")
    assert agent_tokens.load(ENGINE, acc["id"]) == TOKEN and "adopting" not in _pool()


def test_a_token_rollback_that_cannot_remove_keeps_the_journal(env, monkeypatch):
    """The second fence finds a process; putting the token back fails to remove the account's
    copy: the journal stands instead of claiming a clean rollback."""
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    answers = iter([0, 1])
    monkeypatch.setattr(adopt, "default_login_processes", lambda prov, rec: next(answers))
    real = os.unlink

    def no_unlink(p, *a, **k):
        if str(p).endswith(".token") and not str(p).endswith("default.token"):
            raise OSError(errno.EACCES, "Permission denied")
        return real(p, *a, **k)

    monkeypatch.setattr(agent_tokens.os, "unlink", no_unlink)
    with pytest.raises(store.StoreError, match="process runs"):
        adopt.adopt(env.prov, "Main")
    assert _pool()["adopting"]["label"] == "Main"


def test_an_unconfirmed_token_rollback_keeps_the_journal_until_finish(env, monkeypatch):
    """The second fence finds a process; putting the token back restores `default.token` and
    unlinks the account's copy, but that removal cannot be synced. The rollback is unconfirmed,
    so the journal stays (legacy launches stay fenced) for as long as the fault does."""
    agent_tokens.save(ENGINE, store.DEFAULT, TOKEN)
    engine_dir = agent_tokens.path(ENGINE, store.DEFAULT).parent
    fence = {"answers": iter([0, 1])}
    monkeypatch.setattr(
        adopt, "default_login_processes", lambda prov, rec: next(fence["answers"], 0)
    )
    armed = {"on": True, "forward_done": False}
    monkeypatch.setattr(adopt, "_step", lambda name: armed.update(forward_done=name == "token"))

    def reverse_removal(path):
        account_tokens = [p for p in path.glob("a-*.token")] if path == engine_dir else []
        return (
            armed["on"]
            and armed["forward_done"]
            and path == engine_dir
            and (path / "default.token").exists()
            and not account_tokens
        )

    real_tokens_sync, real_adopt_sync = agent_tokens._sync_dir, adopt._sync_dir

    def tokens_sync(path):
        if reverse_removal(path):
            raise agent_accounts.AccountError("the token cannot be kept (Input/output error)")
        return real_tokens_sync(path)

    def adopt_sync(path):
        if reverse_removal(path):
            raise store.StoreError(f"{path.name}: cannot be made durable (Input/output error)")
        return real_adopt_sync(path)

    monkeypatch.setattr(agent_tokens, "_sync_dir", tokens_sync)
    monkeypatch.setattr(adopt, "_sync_dir", adopt_sync)
    with pytest.raises(store.StoreError, match="process runs"):
        adopt.adopt(env.prov, "Main")
    assert _pool()["adopting"]["label"] == "Main"
    with pytest.raises(store.AccountRefused, match="did not finish"):
        store.for_launch(env.prov, [f"{ENGINE}:old"], new=False)
    armed["on"] = False
    acc = adopt.adopt(env.prov, "Main")  # Finish, now that the fault is gone
    assert agent_tokens.load(ENGINE, acc["id"]) == TOKEN and "adopting" not in _pool()


# --- cost ----------------------------------------------------------------------------------------


def test_a_large_store_adopts_within_budget_and_its_assignments_are_untouched(env):
    """The legacy binding means no historical row is read or written: adoption rewrites the
    document twice (intent, commit), so its cost is the document's, not a per-row walk."""

    def seed(doc):
        for i in range(50_000):
            doc["assignments"][f"{ENGINE}:s{i}"] = {"account": store.DEFAULT, "at": i}

    store._mutate(seed)
    before = _state()["assignments"]
    started = time.monotonic()
    acc = adopt.adopt(env.prov, "Main")
    elapsed = time.monotonic() - started
    assert elapsed < 5.0, f"adoption took {elapsed:.2f}s on 50k rows"
    assert _state()["assignments"] == before
    assert store.for_launch(env.prov, [f"{ENGINE}:s49999"], new=False).account_id == acc["id"]


# --- the module itself ---------------------------------------------------------------------------


def test_the_module_only_renames_inside_a_home_and_reads_only_proc():
    """It moves login files by ``rename`` and examines them by ``lstat``; nothing opens, copies
    or deletes one. The only ``open`` calls read a process's facts under ``/proc``."""
    tree = ast.parse(Path(adopt.__file__).read_text())
    forbidden = {
        "read_text",
        "read_bytes",
        "write_text",
        "write_bytes",
        "copy",
        "copy2",
        "copyfile",
        "copytree",
        "move",
        "unlink",
        "remove",
        "rmdir",
        "rmtree",
        "replace",
    }
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        fn = node.func
        name = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", "")
        owner = ast.unparse(fn.value) if isinstance(fn, ast.Attribute) else ""
        if owner != "agent_tokens":  # BattleLab's own sealed token, re-sealed (`agent_tokens.move`)
            assert name not in forbidden, ast.unparse(node)
        if name == "open" and isinstance(fn, ast.Name):
            assert "pid_dir" in ast.unparse(node.args[0]), ast.unparse(node)
    imported = {a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}
    assert "shutil" not in imported and "subprocess" not in imported


# --- the route -----------------------------------------------------------------------------------


@pytest.fixture
def client(env, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from agent_sessions.routes import agent_accounts as routes

    monkeypatch.setattr(routes.registry, "get", lambda e: env.prov if e == ENGINE else None)
    monkeypatch.setattr(routes.registry, "present_providers", lambda: [env.prov])
    monkeypatch.setattr(store, "signed_in", lambda prov, account: True)
    app = FastAPI()
    calls = {"csrf": 0}

    def csrf():
        calls["csrf"] += 1

    routes.register(
        app,
        logged_in=lambda: "admin",
        csrf_guard=csrf,
        cfg=SimpleNamespace(username="admin"),
        must_change={"v": False},
    )
    return TestClient(app), calls


def test_the_adopt_route(client, monkeypatch):
    from agent_sessions import agent_account_signin

    c, calls = client
    url = f"/api/agent-accounts/{ENGINE}/adopt"
    assert c.post(url, json={"label": "Main", "path": "/x"}).status_code == 422
    monkeypatch.setattr(agent_account_signin, "running", lambda e, a: a == store.DEFAULT)
    assert c.post(url, json={"label": "Main"}).status_code == 409
    monkeypatch.setattr(agent_account_signin, "running", lambda e, a: False)
    r = c.post(url, json={"label": "Main"})
    assert r.status_code == 200 and calls["csrf"] >= 1
    body = r.json()
    assert body["adopted"]["label"] == "Main" and body["signed_in"] is True
    assert body["legacy"] == body["adopted"]["id"] == body["new_sessions"]
    assert c.post(url, json={"label": "Again"}).status_code == 409
    assert c.post("/api/agent-accounts/nope/adopt", json={"label": "x"}).status_code == 404
