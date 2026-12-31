"""Shared pytest fixtures.

Tests don't touch the real Claude Code session history or the real sidecar —
every fixture sets up isolated paths.
"""

from __future__ import annotations

import contextlib
import os
import pwd
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import types
from collections.abc import Iterable, Mapping
from pathlib import Path

import pytest

# --- No test may reach the operator's real stores ------------------------------------------------
#
# Measured, not hypothetical: a mid-test `monkeypatch.undo()` also undid the autouse pins below, so
# `_db_path()` fell back to `Path.home()/.config/agent-sessions/missions.db` — the LIVE store of the
# app running on the CI host — and a schema-30 branch migrated it in place (#1097), breaking the
# running service. Two layers stop that class of leak, independently of whether the per-test pins
# survive:
#
# 1. **Backstop.** Every store path the app reads from the environment is pinned at process start
#    to a session sandbox by writing `os.environ` directly. A `monkeypatch` restores what it saw,
#    so an `undo()` (or a fixture that forgot one) lands in the sandbox, never `$HOME`. Done at
#    conftest IMPORT, before `agent_sessions` is imported, because some modules capture a path at
#    import (`scrollback._SCROLLBACK_DIR`); `pytest_configure` re-asserts it. Engine transcript
#    stores (`~/.claude`, `~/.codex`, …) are deliberately not pinned: they follow `$HOME`, which is
#    the sandbox for the whole session (#2423) and a tmp dir in the tests that move it.
# 2. **Tripwire.** An audit hook refuses any open / sqlite connect / mkdir / rename / unlink under
#    the REAL app store directories, resolved from the passwd entry (never `$HOME`, which tests
#    move). It raises at the call site AND is reported by an autouse fixture, so a leak fails the
#    test even when the app code swallows the exception as a fail-soft read.
#
# Both layers live in THIS process only, so two more cover the child processes a test starts
# (#2423, below): the session's `$HOME` is the sandbox too, and the tripwire also judges every
# process start's environment. Build a child's `env=` with `child_env()`.

# The real home, from the passwd database — `$HOME` is monkeypatched all over the suite.
_REAL_HOME = pwd.getpwuid(os.getuid()).pw_dir
# The `$HOME` the run was STARTED with, recorded once in the environment (#2423): `$HOME` becomes
# the sandbox below, and an xdist worker (or any nested pytest) inherits the controller's sandbox
# `$HOME`. Every process of the run must protect the operator's home, never a sandbox.
_STARTED_HOME = os.environ.setdefault(
    "BATTLELAB_TEST_STARTED_HOME", os.environ.get("HOME") or _REAL_HOME
)
# pip's download cache follows `$HOME`, so the sandbox `$HOME` would make every `pip install` a
# test runs (install.sh's end-to-end tests) download from scratch. Keep the cache the run started
# with: a download cache, not app state, and exactly what those children used before #2423.
os.environ.setdefault(
    "PIP_CACHE_DIR",
    os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.join(_STARTED_HOME, ".cache"), "pip"),
)

# A suite run INSIDE a BattleLab session with shared memory on inherits that session's memory
# variables (#1471); the app scrubs them at `create_app`, but tests that never build an app would
# see them. They are never the suite's own.
for _k in (
    "BATTLELAB_MEMORY",
    "BATTLELAB_MEMORY_INBOX",
    "BATTLELAB_MEMORY_SPECIALIST",  # #1693 S3
    "BATTLELAB_MEMORY_SPECIALIST_INBOX",
):
    os.environ.pop(_k, None)

# Store env var → sub-path under the sandbox (mirroring the production default layout). Values
# derived from `AGENT_SESSIONS_HOME` (the env file, `2fa.json`, plugins, update progress) are
# covered by pinning that one and are NOT pinned separately: tests that move the app home expect
# them to follow it.
STORE_ENV_PATHS: dict[str, str] = {
    "AGENT_SESSIONS_MISSIONS_DB": ".config/agent-sessions/missions.db",
    "AGENT_SESSIONS_AUTOMATIONS_DB": ".config/agent-sessions/automations.db",  # #1201
    "AGENT_SESSIONS_WORKFLOWS_DB": ".config/agent-sessions/workflows.db",  # #2604
    "AGENT_SESSIONS_WEBHOOK_INBOX": ".config/agent-sessions/webhook-inbox",  # #2481
    "AGENT_SESSIONS_SPECIALISTS_DB": ".config/agent-sessions/specialists.db",  # #1693
    "AGENT_SESSIONS_MISSION_PLANS_DB": ".config/agent-sessions/mission-plans.db",  # #1924
    "AGENT_SESSIONS_ROOMS_DB": ".config/agent-sessions/rooms.db",  # #2527 rooms
    "AGENT_SESSIONS_SHARES_DB": ".config/agent-sessions/shares.db",  # #1404 public links
    "AGENT_SESSIONS_FEDERATION_DIR": ".config/agent-sessions/federation",  # #1246 peers
    "AGENT_SESSIONS_ARTIFACTS_DB": ".config/agent-sessions/artifact_store.db",  # #1932 artifacts
    "AGENT_SESSIONS_ARTIFACTS_DIR": ".local/share/agent-sessions/artifacts",  # #1932 their bytes
    "AGENT_SESSIONS_PREFS": ".config/agent-sessions/prefs.json",
    "AGENT_SESSIONS_METADATA": ".config/agent-sessions/metadata.json",
    "AGENT_SESSIONS_PROJECTS": ".config/agent-sessions/projects.json",
    "AGENT_SESSIONS_NOTIFICATIONS": ".config/agent-sessions/notifications.json",
    "AGENT_SESSIONS_PUSH_SUBS": ".config/agent-sessions/push-subscriptions.json",
    "AGENT_SESSIONS_ORCHESTRATOR_LEDGER": ".config/agent-sessions/orchestrator-ledger.jsonl",
    "AGENT_SESSIONS_AGENT_USAGE": ".config/agent-sessions/agent-usage.json",
    "AGENT_SESSIONS_HQ_USAGE": ".config/agent-sessions/hq-usage.json",  # #1531 footer telemetry
    "AGENT_SESSIONS_HQ_DISPATCHES": ".config/agent-sessions/hq-dispatches.json",  # #1837
    "AGENT_SESSIONS_NOTIFY_ROUTES_PATH": ".config/agent-sessions/notify-routes.json",  # #1841
    "AGENT_SESSIONS_TEMPLATES": ".config/agent-sessions/templates.json",
    "AGENT_SESSIONS_TEMPLATE_VARS": ".config/agent-sessions/template-variables.json",
    "AGENT_SESSIONS_TEMPLATE_SECRETS_KEY": ".config/agent-sessions/template-secrets.key",
    "AGENT_SESSIONS_CONNECTORS_STORE": ".config/agent-sessions/connectors.json",  # #1750
    "AGENT_SESSIONS_PLAYBOOKS_DIR": ".config/agent-sessions/playbooks",  # #1191 local playbooks
    "AGENT_SESSIONS_PLAYBOOK_SECRETS": ".config/agent-sessions/playbook-secrets",  # #1191
    "AGENT_SESSIONS_MEMORY_DIR": ".config/agent-sessions/memory",  # #1441
    "AGENT_SESSIONS_ACCOUNTS_DIR": ".config/agent-sessions/agent-accounts",  # #1820 login homes
    "AGENT_SESSIONS_SECRETS_RUNTIME": "srt",  # #1786 agents' secret copies (never the host's)
    "AGENT_SESSIONS_ASK_DIR": ".config/agent-sessions/ask",  # #1443 Ask conversations
    "AGENT_SESSIONS_WORK_RECAP": ".config/agent-sessions/work-recap.json",  # #1086
    "AGENT_SESSIONS_NEEDS_YOU_DISMISSED": ".config/agent-sessions/needs-you-dismissed.json",
    "AGENT_SESSIONS_AGENT_REPORTS": ".config/agent-sessions/agent-reports.json",  # #1882
    "AGENT_SESSIONS_SESSION_SKILLS": ".config/agent-sessions/session-skills.json",  # #2849
    "AGENT_SESSIONS_SESSION_DRIVER": ".config/agent-sessions/session-driver.json",  # #2397
    "AGENT_SESSIONS_CLUSTERS": ".config/agent-sessions/clusters.json",  # #1997
    "AGENT_SESSIONS_FLOW_LAYOUTS": ".config/agent-sessions/flow-layouts.json",  # #3013
    "AGENT_SESSIONS_LINEAGE": ".config/agent-sessions/lineage.json",  # #2325
    # #2718: BattleLab's opencode plugin and the registry it writes. The plugin dir defaults to
    # `$XDG_CONFIG_HOME/opencode/plugin`; pinned anyway, so no test can install into a real one.
    "AGENT_SESSIONS_OPENCODE_PLUGIN_DIR": ".config/opencode/plugin",
    "AGENT_SESSIONS_OPENCODE_PIDS_DIR": ".agent-sessions/opencode-pids",
    "AGENT_SESSIONS_SESSION_INDEX": ".config/agent-sessions/session-index.db",  # #2373
    "AGENT_SESSIONS_VOICE_CALLBACKS": ".config/agent-sessions/voice-callbacks.json",  # #2341
    "AGENT_SESSIONS_VAPID_KEYS": ".config/agent-sessions/vapid.json",
    "AGENT_SESSIONS_PROFILE_DIR": ".config/agent-sessions/profile",  # #1931 operator avatar
    "AGENT_SESSIONS_HOME": ".local/share/agent-sessions",
    "AGENT_SESSIONS_OPENCODE_DB": ".local/share/opencode/opencode.db",
    "AGENT_SESSIONS_CHAT_DIR": ".local/share/agent-sessions/chat",  # the API agent's store (#1209)
    "AGENT_SESSIONS_CODEX_API_DIR": ".local/share/agent-sessions/native/codex-api",  # #1311
    "AGENT_SESSIONS_CLAUDE_API_DIR": ".local/share/agent-sessions/native/claude-api",  # #1311
    "AGENT_SESSIONS_OPENCODE_API_DIR": ".local/share/agent-sessions/native/opencode-api",  # #1312
    "AGENT_SESSIONS_OPENCODE2_DIR": ".local/share/agent-sessions/agents/opencode2",  # #1986
    "AGENT_SESSIONS_RUNTIME_DIR": "rt",  # short: AF_UNIX sockets live here (see below)
    "AGENT_SESSIONS_LOCK_DIR": ".agent-sessions/locks",
    "AGENT_SESSIONS_EDIT_RECOVERY": ".agent-sessions/edit-recovery",
    "AGENT_SESSIONS_SCROLLBACK_DIR": ".agent-sessions/scrollback",
}

# The app's own state directories in the REAL home — and in the `$HOME` the run was started with,
# when that differs (a developer pointing the whole run at a sandbox home gets the same guarantee
# for it). The tripwire guards these. Tests that point `$HOME` at a tmp dir are unaffected.
PROTECTED_DIRS: tuple[str, ...] = tuple(
    dict.fromkeys(
        os.path.join(home, sub)
        for home in (_REAL_HOME, _STARTED_HOME)
        for sub in (
            ".config/agent-sessions",
            ".local/share/agent-sessions",
            ".agent-sessions",
            ".config/opencode/plugin",  # #2718: the operator's opencode plugins
        )
    )
)
# The same homes, resolved: a child's `$HOME` equal to one of them would resolve the real stores.
REAL_HOMES: frozenset[str] = frozenset(os.path.realpath(h) for h in (_REAL_HOME, _STARTED_HOME))

# `$HOME` and the XDG homes (#2423) → sub-path under the sandbox. `$HOME` IS the sandbox root, so a
# default built from `Path.home()` lands on exactly the path of its pin above. `XDG_CACHE_HOME` is
# left alone: `scanner.py` reads it, and tests that move `$HOME` expect `~/.cache` to follow.
SANDBOX_HOME_ENV: dict[str, str] = {
    "HOME": "",
    "XDG_CONFIG_HOME": ".config",
    "XDG_DATA_HOME": ".local/share",
    "XDG_STATE_HOME": ".local/state",
}

_STATE_MODULE = "_agent_sessions_test_isolation"  # one per process, even if conftest re-imports


def _state() -> types.ModuleType:
    mod = sys.modules.get(_STATE_MODULE)
    if mod is None:
        mod = types.ModuleType(_STATE_MODULE)
        mod.sandbox = None
        mod.violations = []
        mod.reported = 0
        mod.outside = []
        mod.hook_installed = False
        mod.pinned = {}  # var → the sandbox value `_pin_store_env` set (#2423's fast path)
        mod.pid = os.getpid()  # a forked child has another: it reports through `_FORKED`
        sys.modules[_STATE_MODULE] = mod
    return mod


def _pin_store_env() -> str:
    """Point every store env var, `$HOME` and the XDG homes at the process's session sandbox
    (idempotent)."""
    st = _state()
    if st.sandbox is None:
        st.sandbox = tempfile.mkdtemp(prefix="blsess-")
    for var, sub in {**STORE_ENV_PATHS, **SANDBOX_HOME_ENV}.items():
        os.environ[var] = st.pinned[var] = os.path.join(st.sandbox, sub) if sub else st.sandbox
    return st.sandbox


def _under_protected(raw: object) -> str | None:
    if isinstance(raw, int) or raw is None:
        return None  # a descriptor, or nothing: not a path we can judge
    try:
        path = os.fsdecode(raw)
    except TypeError:
        return None
    if path.startswith("file:"):  # sqlite URI form
        path = path[5:].split("?", 1)[0]
    if not path or path == ":memory:":
        return None
    if not os.path.isabs(path):
        path = os.path.join(os.getcwd(), path)
    path = os.path.normpath(path)
    for root in PROTECTED_DIRS:
        if path == root or path.startswith(root + os.sep):
            return path
    return None


class RealStoreTouched(RuntimeError):
    """Deliberately NOT an OSError, so a fail-soft `except OSError` in the app cannot eat it."""


# Audit event → indexes of its path arguments. A relative path with a `dir_fd` is not judged
# (it cannot be resolved without a syscall); every store in the app is opened by absolute path.
_AUDITED: dict[str, tuple[int, ...]] = {
    "open": (0,),
    "sqlite3.connect": (0,),
    "os.mkdir": (0,),
    "os.rename": (0, 1),
    "os.remove": (0,),
    "os.rmdir": (0,),
    "os.link": (0, 1),
    "os.symlink": (1,),
    "os.truncate": (0,),
    "os.chmod": (0,),
    "os.utime": (0,),
    "shutil.rmtree": (0,),
}


# --- Child processes (#2423) ---------------------------------------------------------------------
#
# The hook is not inherited by a child. Tests once built a child's env by dropping every
# `AGENT_SESSIONS_*` pin while `$HOME` stayed real, so the child's defaults were the operator's LIVE
# stores, and one migrated the live `automations.db` (2026-11-27). The sandbox `$HOME` closes the
# inherited case; this closes the explicit one. Process starts are judged by DESTINATION: a safe
# override (a test's own tmp `$HOME`, a pin moved to a tmp path) passes, and only an environment
# through which a child could resolve a protected store is refused.
#
# Audit event → index of its environment argument (`None` there: the child inherits `os.environ`).
# `os.exec` is the whole exec* family's event. `os.spawn*` and `pty.spawn` are fork + exec, so they
# arrive as `os.exec` in the forked child (where the refusal makes the exec fail). A relative HOME,
# XDG home or pin is resolved where the child runs: Popen's `cwd`, else this process's (which a
# forked child and a posix_spawn'd one keep).
_SPAWN_ENV_ARG: dict[str, int] = {"subprocess.Popen": 3, "os.posix_spawn": 2, "os.exec": 2}
_SPAWN_CWD_ARG: dict[str, int] = {"subprocess.Popen": 2}
# A forked child's memory is its own, so what it records is appended here, in the sandbox the fork
# shares, and `_real_store_tripwire` collects it into the owning test (#2423).
_FORKED = ".forked-violations"
_XDG_HOMES = ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME")
# What a child with no `$HOME` is refused for: a program that can run the app's code (an
# interpreter, a shell, a script beside this interpreter). The app's own hardened launches give
# fixed system tools a minimal env on purpose (`ssh-keygen -Y verify` with only PATH and LANG,
# `systemd-run` whose program gets its env through `env -i`); those never resolve an app store.
_SHELLS = frozenset({"sh", "bash", "dash", "zsh", "ksh"})
_INTERPRETER = re.compile(r"(?:python|pypy)[0-9.]*")
_OWN_BIN = os.path.dirname(os.path.abspath(sys.executable))
_OWN_EXE = os.path.realpath(sys.executable)


def _launch_env(env: object) -> Mapping[str, str] | None:
    if env is None:
        return os.environ
    try:
        items = env.items()
    except AttributeError:
        return None  # not a mapping we can judge
    if all(type(k) is str and type(v) is str for k, v in items):
        return env  # the usual case: judged as is, no copy
    out: dict[str, str] = {}
    for key, value in items:
        try:
            out[os.fsdecode(key)] = os.fsdecode(value)
        except TypeError:
            continue
    return out


def _home_near_protected(home: str) -> bool:
    h = os.path.normpath(home)
    return any(
        r == h or r.startswith(h.rstrip(os.sep) + os.sep) or h.startswith(r + os.sep)
        for r in PROTECTED_DIRS
    )


def _runs_app_code(program: object) -> bool:
    if program is None:
        return True  # unknown: judged as the worst case
    try:
        path = os.fsdecode(program)
    except TypeError:
        return True
    name = os.path.basename(path)
    if name in _SHELLS or _INTERPRETER.fullmatch(name):
        return True
    if os.sep not in path:
        return False  # a bare name other than an interpreter or a shell
    full = os.path.abspath(path)
    return os.path.dirname(full) == _OWN_BIN or os.path.realpath(full) == _OWN_EXE


def _child_dir(cwd: object) -> str:
    try:
        here = os.getcwd()
    except OSError:
        here = os.sep
    if cwd is None:
        return here
    try:
        return os.path.join(here, os.fsdecode(cwd))
    except TypeError:
        return here  # a descriptor: not resolvable without a syscall


def spawn_breach(env: object, program: object = None, cwd: object = None) -> str | None:
    """Why a child started with this environment could reach a protected store, or None.

    `env` is what the process start was given: a mapping, or None (the child inherits
    `os.environ`); `program` is what it runs (None: unknown); `cwd` is where it runs (None: here).
    A relative value is resolved in the child's directory, as the child itself would. A child with
    no `$HOME` falls back to the passwd entry, the real home, so it is refused when the program
    can run the app's code.

    It runs on every process start of the suite, so a value equal to the one `_pin_store_env`
    set (a path in this process's own sandbox, which is never protected) is not re-judged.
    """
    launch = _launch_env(env)
    if launch is None:
        return None
    pinned = _state().pinned
    where: list[str] = []

    def at(value: str) -> str:  # the child's own reading of a path value
        if os.path.isabs(value):
            return value
        if not where:
            where.append(_child_dir(cwd))
        return os.path.normpath(os.path.join(where[0], value))

    home = launch.get("HOME", "")
    if not home and _runs_app_code(program):
        return "the child has no HOME, so it falls back to the passwd entry (the real home)"
    if home and home != pinned.get("HOME"):
        home = at(home)
        if os.path.realpath(home) in REAL_HOMES:
            return f"the child's HOME {home!r} is protected (the passwd home or the started one)"
    for var in _XDG_HOMES:
        base = launch.get(var)
        if not base or base == pinned.get(var):
            continue
        hit = _under_protected(os.path.join(at(base), "agent-sessions"))
        if hit is not None:
            return f"{var}={base!r} puts the app's state dir in the real store {hit!r}"
    # A dropped pin's default (`<HOME>/<sub>`) can only be protected when HOME is above a
    # protected root or inside one; for any other HOME the per-pin judgement is skipped.
    near = bool(home) and _home_near_protected(home)
    for var, sub in STORE_ENV_PATHS.items():
        value = launch.get(var)
        if value:
            if value == pinned.get(var):
                continue
            hit = _under_protected(at(value))
            if hit is not None:
                return f"{var} is pinned at the real store {hit!r}"
        elif near:
            hit = _under_protected(os.path.join(home, sub))
            if hit is not None:
                return f"{var} is dropped, and its default under HOME is the real store {hit!r}"
    return None


# The reporter's own I/O, bound at import: a test that monkeypatches `os.rename` (or `os.open`) to
# fail must not break the reporting of its own item.
_IO = types.SimpleNamespace(
    open=os.open,
    read=os.read,
    write=os.write,
    close=os.close,
    rename=os.rename,
    remove=os.remove,
    getpid=os.getpid,
)


def _record(violation: str) -> None:
    st = _state()
    if _IO.getpid() == st.pid:
        st.violations.append(violation)
        return
    if st.sandbox is None:
        return
    try:  # one O_APPEND write per line: forked children never interleave a record
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT
        fd = _IO.open(os.path.join(st.sandbox, _FORKED), flags, 0o600)
        try:
            _IO.write(fd, (violation.replace("\n", " ") + "\n").encode(errors="replace"))
        finally:
            _IO.close(fd)
    except OSError:
        pass  # the refusal itself still stands in the child


def _collect_forked() -> None:
    """Move what forked children recorded into this process's list (#2423)."""
    st = _state()
    if st.sandbox is None:
        return
    path = os.path.join(st.sandbox, _FORKED)
    taken = f"{path}.{_IO.getpid()}"
    try:
        _IO.rename(path, taken)  # atomic: a child still writing starts a new file
    except FileNotFoundError:
        return
    fd = _IO.open(taken, os.O_RDONLY)
    try:
        chunks = []
        while chunk := _IO.read(fd, 65536):
            chunks.append(chunk)
    finally:
        _IO.close(fd)
    _IO.remove(taken)
    text = b"".join(chunks).decode("utf-8", errors="replace")
    st.violations.extend(line for line in text.splitlines() if line.strip())


def _audit(event: str, args: tuple) -> None:
    env_at = _SPAWN_ENV_ARG.get(event)
    if env_at is not None:
        cwd_at = _SPAWN_CWD_ARG.get(event)
        why = spawn_breach(
            args[env_at] if env_at < len(args) else None,
            args[0] if args else None,
            args[cwd_at] if cwd_at is not None and cwd_at < len(args) else None,
        )
        if why is not None:
            _record(f"{event} {why}")
            raise RealStoreTouched(
                f"test isolation breach: {event} refused, {why}. Build the child's env with "
                "conftest.child_env() (#2423)"
            )
        return
    idx = _AUDITED.get(event)
    if idx is None:
        return
    for i in idx:
        if i < len(args):
            hit = _under_protected(args[i])
            if hit is not None:
                _record(f"{event} {hit}")
                raise RealStoreTouched(
                    f"test isolation breach: {event} on the operator's real store {hit!r} — "
                    "a store path fell back to the real $HOME (a mid-test monkeypatch.undo()?)"
                )


def _install_tripwire() -> None:
    st = _state()
    if not st.hook_installed:  # audit hooks cannot be removed: install exactly once per process
        sys.addaudithook(_audit)
        st.hook_installed = True


def child_env(*, drop: Iterable[str] = (), **overrides: str | os.PathLike[str]) -> dict[str, str]:
    """The environment for a child process a test starts (#2423). Use it for every explicit `env=`.

    It starts from this process's environment, the sandbox `$HOME` and every store pin
    (`STORE_ENV_PATHS`) included, so by default a child resolves exactly what the test does.
    `overrides` set or replace variables (`HOME=tmp_path / "home"`, `AGENT_SESSIONS_FS_ROOT=root`).
    `drop` removes the named variables: e.g. `drop=STORE_ENV_PATHS` with a tmp `HOME`, for a child
    that resolves its own defaults under that home instead of sharing this process's stores.

    Never filter `os.environ` by hand (`not k.startswith("AGENT_SESSIONS_")`): with the real `$HOME`
    that sent children to the operator's live stores. The spawn tripwire judges the result when the
    child starts, so a `drop` or an override that routes a store into a protected root is refused.
    """
    env = dict(os.environ)
    for key in drop:
        env.pop(key, None)
    env.update({key: os.fspath(value) for key, value in overrides.items()})
    return env


_pin_store_env()

# The needs-you notification sync (#1086 Phase 4) runs from the app lifespan and WRITES the bell
# store on its first pass. A test that enters the lifespan would get rows it never asked for, at a
# moment it does not control. Its tests call `needs_you_notify.sync_once` directly instead.
os.environ.setdefault("AGENT_SESSIONS_NEEDS_YOU_LOOP", "0")
# HQ's Dispatches writer (#1837): a test drives `hq_dispatch.pass_once` itself.
os.environ.setdefault("AGENT_SESSIONS_HQ_DISPATCH_LOOP", "0")
# HQ's settle notification (#2103) is written a few seconds after a turn settles: a test that
# reads the bell would race it. `tests/test_hq_tasks.py` switches it on for itself.
os.environ.setdefault("AGENT_SESSIONS_HQ_TASK_NOTICES", "0")
# The notify-route worker (#1841): a test drives `notify_routes.pass_once` itself.
os.environ.setdefault("AGENT_SESSIONS_NOTIFY_ROUTES_LOOP", "0")
# HQ from the messenger (#2739): a test drives `hq_inbound.poll_once` / `work_once` itself.
os.environ.setdefault("AGENT_SESSIONS_HQ_INBOUND_LOOP", "0")
# The rooms dispatcher (#2527): a test drives `rooms.pass_once` itself.
os.environ.setdefault("AGENT_SESSIONS_ROOMS_LOOP", "0")
# The automation scheduler (#1201) fires unattended work from the lifespan. No test that merely
# enters the lifespan may start one; its tests drive `automation_loop.Scheduler.tick` directly and
# opt back in with `monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")`.
os.environ.setdefault("AGENT_SESSIONS_AUTOMATION_LOOP", "0")
# Catalog loop tests opt in explicitly; ordinary app lifespans never access GitHub.
os.environ.setdefault("AGENT_SESSIONS_CATALOG_LOOP", "0")
os.environ.setdefault("AGENT_SESSIONS_FEED_ALERTS_LOOP", "0")
# Shared project memory (#1441) ingests from the lifespan; its tests call `memory.ingest` directly.
os.environ.setdefault("AGENT_SESSIONS_MEMORY_LOOP", "0")
os.environ.setdefault("AGENT_SESSIONS_SPECIALIST_LOOP", "0")  # #1693 capacity reconcile
os.environ.setdefault("AGENT_SESSIONS_ARCHIVE_SWEEP_LOOP", "0")  # #2064 archived-frozen sweep
os.environ.setdefault("AGENT_SESSIONS_PRUNE_LOOP", "0")  # #1042 maintenance schedule
# The model-list warm-up (#1503) would spawn every API client's CLI from any lifespan; its tests
# call `models_loop.warm_once` directly.
os.environ.setdefault("AGENT_SESSIONS_MODELS_LOOP", "0")
_install_tripwire()


def pytest_configure(config) -> None:
    # Re-assert at session start (xdist workers run this too; each worker is its own process).
    _pin_store_env()
    _install_tripwire()


def pytest_unconfigure(config) -> None:
    st = _state()
    if st.sandbox is not None:
        shutil.rmtree(st.sandbox, ignore_errors=True)


def pytest_sessionfinish(session, exitstatus) -> None:
    st = _state()
    stray = st.outside + st.violations[st.reported :]
    if stray:  # touched outside any test (import, collection, a session fixture)
        sys.stderr.write("\n".join(["real-store isolation breaches:", *stray]) + "\n")
        session.exitstatus = pytest.ExitCode.TESTS_FAILED


@pytest.fixture(autouse=True)
def _no_turn_watcher_model(monkeypatch):
    """The turn watcher (#2136) asks the AI endpoint for its verdicts. A test that scripts the
    endpoint's replies must not have one taken by a watcher request, so by default it gives NO
    verdict (the turn goes on; the #2116 guard stays the fallback). `test_hq_watch*.py` drives
    the watcher with its own judge, and pins `judge_model` against a mock transport."""
    from agent_sessions import hq_watch

    async def no_verdict(_digest: str):
        return None

    async def no_notes(_request, _notes, _items):
        return []

    monkeypatch.setattr(hq_watch, "judge_model", no_verdict)
    # Remembering before dropping (#2136) asks the endpoint too: by default it writes nothing,
    # so the results are dropped exactly as before.
    monkeypatch.setattr(hq_watch, "summarise", no_notes)


@pytest.fixture(autouse=True)
def _public_links_as_shipped(monkeypatch):
    """`create_app` switches this module flag off for an app without a login. A test that builds
    one left it off for every later test in its worker, and four of them failed together."""
    from agent_sessions import artifact_store

    monkeypatch.setattr(artifact_store, "PUBLIC_AVAILABLE", True)


@pytest.fixture(autouse=True)
def _accounts_without_a_pick_stay_on_the_default_login(request, monkeypatch):
    """#2499 refuses a new session of an agent that declares accounts (Claude, Codex) while no
    account is picked, and the sandboxed store picks none. Tests that are not about accounts
    launch those agents by the hundred and assert what they did before, so by default a launch
    with nothing picked resolves as a legacy session does: the default login, nothing recorded.
    The account suites (`pytest.mark.real_accounts`) run the refusal as shipped."""
    if request.node.get_closest_marker("real_accounts") is not None:
        return
    from agent_sessions import agent_account_store

    monkeypatch.setattr(agent_account_store, "_no_pick", lambda engine: None)


@pytest.fixture(autouse=True)
def _authority_default_stays_advanced(request, monkeypatch):
    """#2768: an install with no Authority block reads console mode (N7, approved on #2494 in
    164571): every staged card acts at once. The HQ suites were written against the Advanced
    default (Ask first: a card waits for the Commander's tap) and assert exactly that by the
    hundred, so by default an absent block still reads Advanced here. The suites about the
    shipped default (`pytest.mark.shipped_authority`) run it as shipped; a test that wants
    console writes the mode itself."""
    if request.node.get_closest_marker("shipped_authority") is not None:
        return
    from agent_sessions import hq_authority

    monkeypatch.setattr(hq_authority, "DEFAULT_MODE", hq_authority.ADVANCED)


@pytest.fixture(autouse=True)
def _real_store_tripwire():
    """Fail the test that touched a real store, even if the app swallowed the exception."""
    st = _state()
    _collect_forked()
    st.outside.extend(st.violations[st.reported :])  # between tests: owned by no test
    start = st.reported = len(st.violations)
    yield
    _collect_forked()  # a forked child's refusal belongs to the test that forked it
    hits = st.violations[start:]
    st.reported = len(st.violations)
    if hits:
        pytest.fail("touched the operator's real store: " + "; ".join(hits), pytrace=False)


from agent_sessions import auth, privatedir  # noqa: E402  (after the env pins, deliberately)
from agent_sessions.auth import AuthConfig, hash_password  # noqa: E402

# The production work factor, captured at conftest import — i.e. before ANY fixture (in
# particular _fast_pbkdf2 below) can patch the module constant. The dedicated guard test
# (test_password.py::test_production_kdf_iteration_count_is_not_silently_downgraded) pins
# this against the shipped 600k.
_PROD_PBKDF2_ITERS = auth._PBKDF2_ITERS


@pytest.fixture(scope="session")
def prod_pbkdf2_iters() -> int:
    return _PROD_PBKDF2_ITERS


@pytest.fixture(scope="session", autouse=True)
def _fast_pbkdf2():
    """Shrink the PBKDF2 work factor to 1,000 iterations for the test session (#699).

    At the production 600k (``auth._PBKDF2_ITERS``) every ``hash_password``/``verify_password``
    costs ~0.4–0.6 s — and the auth/2FA tests hash and verify *in-test* constantly (a single 2FA
    enrollment mints a full recovery-code set; recovery login scans every stored hash), which
    dominated the suite's wall clock. The patch is safe because the encoded hash is
    self-describing (``pbkdf2_sha256$<iters>$<salt>$<key>``) and ``verify_password`` derives with
    the iteration count parsed FROM the string, never the module constant — so test-minted
    ``$1000$`` hashes verify at 1,000 rounds while parsing, scheme rejection, the real PBKDF2
    derivation, and the constant-time compare all still execute unchanged. Production is
    structurally out of reach: only ``hash_password`` reads the constant at mint time, every real
    mint site (install.sh, change-password, recovery codes) runs in the server process, and
    ``tests/`` is never packaged into the wheel.

    The assertion below fails the WHOLE suite the moment the production work factor is
    weakened at the source; the dedicated #395 guard test in test_password.py additionally
    pins the exact value and round-trips one real 600k hash per suite."""
    assert auth._PBKDF2_ITERS >= 600_000, (
        f"production PBKDF2 work factor weakened: auth._PBKDF2_ITERS "
        f"is {auth._PBKDF2_ITERS}, expected >= 600_000"
    )
    orig = auth._PBKDF2_ITERS
    auth._PBKDF2_ITERS = 1_000
    yield
    auth._PBKDF2_ITERS = orig


@pytest.fixture(autouse=True)
def _isolate_scrollback(tmp_path, monkeypatch) -> None:
    """Point the persisted-scrollback cache (#206) at a per-test tmp dir and reset the
    in-memory ring state, so ``_buffer_append`` never writes to the real ``$HOME`` and no
    cache bytes leak between tests (``_SCROLLBACK_DIR`` is captured at import from
    ``Path.home()``, so setting ``$HOME`` later is not enough)."""
    from agent_sessions import placeholder_launch, webterm

    monkeypatch.setattr(webterm.scrollback, "_SCROLLBACK_DIR", tmp_path / "scrollback-cache")
    for d in (
        webterm._BUFFERS,
        webterm._TOTALS,
        webterm._LAST_OUTPUT_AT,
        webterm.scrollback._LAST_VISIBLE_OUTPUT_AT,
        webterm._SUPPRESS_OUTPUT_UNTIL,
        webterm.scrollback._MODES,
        webterm.scrollback._GEOM_MARK,
        webterm.scrollback._GEOM_POS,
        webterm.scrollback._MODE_CARRY,
        webterm.scrollback._READY,
        webterm.scrollback._READY_SOURCE,
        webterm.scrollback._SANITIZE_CARRY,
        placeholder_launch._TASKS,
        placeholder_launch._VIEWERS,
        placeholder_launch._STOPPED,
    ):
        d.clear()
    webterm._LOADED_FROM_DISK.clear()


@pytest.fixture(autouse=True)
def _fresh_tools_capability_memo(monkeypatch) -> None:
    """HQ remembers, per process, an endpoint that said it takes no tools (#2028). The suite's
    scripted endpoints share one base URL, model and key, so one test's refusal would otherwise
    send every later test straight down the no-tools path."""
    from agent_sessions import ask_orchestrator

    monkeypatch.setattr(ask_orchestrator, "_TOOLS_UNSUPPORTED", set())


@pytest.fixture(autouse=True)
def _no_clock_note(monkeypatch) -> None:
    """HQ's own request carries the server's clock (`ask_orchestrator._now_note`): a string that
    moves every minute. The suite compares requests verbatim, so by default the note is blank;
    the test that pins it puts the real one back."""
    from agent_sessions import ask_orchestrator

    monkeypatch.setattr(ask_orchestrator, "_now_note", lambda: "")


@pytest.fixture(autouse=True)
def _stock_brand(tmp_path, monkeypatch):
    """Every test starts as stock BattleLab (#2551 W0): no edition or brand pack inherited from the
    environment, in-app brand edits read from the test's own directory, and no snapshot left
    behind by an earlier test."""
    from agent_sessions import brand

    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "brand-state"))
    brand.reset()
    yield
    brand.reset()


@pytest.fixture(autouse=True)
def _no_usage_analytics(monkeypatch) -> None:
    """The suite never reports usage (#1009). Every config fetch would otherwise be a candidate
    report, so the server-wide switch is off for every test; the analytics tests turn it back on
    for themselves and swap in an ``httpx.MockTransport``, so none of them reaches the network."""
    from agent_sessions import analytics

    monkeypatch.setenv("AGENT_SESSIONS_ANALYTICS", "0")
    monkeypatch.setattr(analytics, "_TRANSPORT", None)
    monkeypatch.setattr(analytics, "_in_flight", False)
    monkeypatch.setattr(analytics, "_last_attempt", None)


@pytest.fixture(autouse=True)
def _no_model_window_reads(monkeypatch) -> None:
    """HQ reads the endpoint's model listing beside a turn for the model's window (#2137 P2). A
    suite's fake endpoint would see that extra GET in whichever test runs first, so it is off by
    default; the tests of the window itself (`test_hq_context.py`) turn it back on."""
    from agent_sessions import review

    async def _off() -> None:
        return None

    monkeypatch.setattr(review, "refresh_context_windows", _off)
    review._windows_cache.clear()
    review._windows_tried.clear()


@pytest.fixture(autouse=True)
def _no_tts_list_heal(monkeypatch) -> None:
    """A save or a call reads the TTS server's lists when none are saved. The suite's speech
    endpoints are fake hosts, so that read is off by default; `test_voice_list_heal.py` turns it
    back on with its own discovery."""
    from agent_sessions.routes import voice

    async def _off() -> bool:
        return False

    monkeypatch.setattr(voice, "heal_tts_lists", _off)


@pytest.fixture(autouse=True)
def _isolate_prefs(tmp_path, monkeypatch) -> None:
    """Point operator prefs (#465) at a per-test tmp file so a LIVE config on the machine running
    the suite can't leak in. ``prefs.get_project_roots()`` — read FIRST by
    ``project_dirs.effective_roots`` — otherwise returns the operator's real project roots (e.g. a
    runner whose owner has set ``/home/<user>`` as a root), and ``test_project_dirs``'s
    'no roots' / env-only cases fail against the live roots instead of the test's. ``_default_path``
    reads ``AGENT_SESSIONS_PREFS`` per call, so the env override is enough — no file is created, so
    ``_load`` sees an empty prefs and roots fall back to ``AGENT_SESSIONS_PROJECT_ROOTS``.

    Points at the CANONICAL ``~/.config/agent-sessions/prefs.json`` sub-path under the tmp dir so it
    coincides with what ``tmp_home`` already uses for METADATA/PROJECTS (and with the real default
    when ``$HOME`` is the tmp dir) — so a test that writes a legacy prefs file via the default path
    and reads it back through ``create_app`` (e.g. the migration test) still lines up."""
    monkeypatch.setenv(
        "AGENT_SESSIONS_PREFS", str(tmp_path / ".config" / "agent-sessions" / "prefs.json")
    )
    # The instruction-template library (#905) sits beside prefs.json and reads its override per
    # call the same way, so the same env pin keeps a live library out of the suite.
    monkeypatch.setenv(
        "AGENT_SESSIONS_TEMPLATES",
        str(tmp_path / ".config" / "agent-sessions" / "templates.json"),
    )
    # …and so does its variables library (#1090).
    monkeypatch.setenv(
        "AGENT_SESSIONS_TEMPLATE_VARS",
        str(tmp_path / ".config" / "agent-sessions" / "template-variables.json"),
    )
    # …and the key its secret variables are encrypted under (#1090 Phase 2): a test must never
    # create or read the operator's real key file.
    monkeypatch.setenv(
        "AGENT_SESSIONS_TEMPLATE_SECRETS_KEY",
        str(tmp_path / ".config" / "agent-sessions" / "template-secrets.key"),
    )
    # …and the local playbook store (#1191), which BattleLab writes whole bundle trees into.
    monkeypatch.setenv(
        "AGENT_SESSIONS_PLAYBOOKS_DIR", str(tmp_path / ".config" / "agent-sessions" / "playbooks")
    )
    # …and the plaintext secret reference files a deployment writes (#1191 format 3).
    monkeypatch.setenv(
        "AGENT_SESSIONS_PLAYBOOK_SECRETS",
        str(tmp_path / ".config" / "agent-sessions" / "playbook-secrets"),
    )
    # …and the shared project memory store (#1441), which agents' inbox files are ingested into.
    monkeypatch.setenv(
        "AGENT_SESSIONS_MEMORY_DIR", str(tmp_path / ".config" / "agent-sessions" / "memory")
    )
    # …and agents' secret copies and token files (#1786): never the host's runtime directory.
    monkeypatch.setenv("AGENT_SESSIONS_SECRETS_RUNTIME", str(tmp_path / "srt"))
    # …and Ask's durable conversations (#1443).
    monkeypatch.setenv(
        "AGENT_SESSIONS_ASK_DIR", str(tmp_path / ".config" / "agent-sessions" / "ask")
    )
    monkeypatch.setenv(
        "AGENT_SESSIONS_TEMPLATE_SUGGESTIONS",
        str(tmp_path / ".config" / "agent-sessions" / "template-suggestions.json"),
    )
    # The session sidecar (#1054's leak: authfence, maintenance-prune, kimi and nudge-harness
    # tests wrote the operator's real metadata.json), the projects store and the
    # VAPID identity all default under the real `$HOME` too, and `tmp_home` is opt-in. Same
    # canonical sub-path `tmp_home` uses, so a test that opts in still lines up.
    for var, name in (
        ("AGENT_SESSIONS_METADATA", "metadata.json"),
        ("AGENT_SESSIONS_PROJECTS", "projects.json"),
        ("AGENT_SESSIONS_VAPID_KEYS", "vapid.json"),
        # #1750: connector tokens join the redaction set, so EVERY AI call reads this store.
        ("AGENT_SESSIONS_CONNECTORS_STORE", "connectors.json"),
        # #1882: agents' HQ reports, and the report broker's capability DB beside them.
        ("AGENT_SESSIONS_AGENT_REPORTS", "agent-reports.json"),
        ("AGENT_SESSIONS_SESSION_SKILLS", "session-skills.json"),  # #2849
        ("AGENT_SESSIONS_SESSION_DRIVER", "session-driver.json"),  # #2397: who drives a session
        ("AGENT_SESSIONS_CLUSTERS", "clusters.json"),  # #1997
        ("AGENT_SESSIONS_FLOW_LAYOUTS", "flow-layouts.json"),  # #3013
        ("AGENT_SESSIONS_LINEAGE", "lineage.json"),  # #2325
        ("AGENT_SESSIONS_SESSION_INDEX", "session-index.db"),  # #2373
        ("AGENT_SESSIONS_VOICE_CALLBACKS", "voice-callbacks.json"),  # #2341 call me back
    ):
        monkeypatch.setenv(var, str(tmp_path / ".config" / "agent-sessions" / name))
    from agent_sessions import template_secrets

    template_secrets._reset_for_tests()


@pytest.fixture(autouse=True)
def _fresh_grant_sweep():
    """The equipment boot sweep runs once per PROCESS (#1951, `grants.ensure_swept`); each test is
    its own boot, so its once-flag and lock never leak from one test's loop into the next."""
    from agent_sessions import grants

    grants.reset_for_test()
    yield
    grants.reset_for_test()


@pytest.fixture(autouse=True)
def _isolate_opencode_db(tmp_path, monkeypatch) -> None:
    """Maintenance now measures this store too; no test may open the operator's database.

    The explicit opencode_db fixture overrides this with its populated disposable store.
    """
    monkeypatch.setenv(
        "AGENT_SESSIONS_OPENCODE_DB", str(tmp_path / ".local/share/opencode/opencode.db")
    )


@pytest.fixture(autouse=True)
def _isolate_lock_dir(tmp_path, monkeypatch) -> None:
    """Point the shared lock directory (#910) — the per-session `dtach` locks AND the cross-process
    authorization fence (`authfence.hold`, a `flock` on `locks/authorization.lock`) — at a per-test
    tmp dir.

    Measured, not hypothetical: ``sessionlock.lock_dir()`` defaults to ``~/.agent-sessions/locks``
    and ``tmp_home`` is opt-in, so every test that did not request it took the fence in the REAL
    directory — the one the live ``agent-sessions`` service on the same host and every concurrent
    CI job on the runner also use. Whenever another process held it, a test's
    ``session_transaction`` waited on the 10 s mutation budget and either timed out
    (``AuthorityFenceBusy … held elsewhere for more than 10s``) or outlasted its own bound
    ("never completed after the fence was released"). That was the whole "flaky under load"
    story for the ``*_is_ordered_against_*`` tests: load was when two jobs overlapped. The fence
    keeps its exact cross-process semantics — it is still a real ``flock`` — on a file that is the
    test's own. Autouse so no test can reach the production fence by forgetting to override."""
    monkeypatch.setenv("AGENT_SESSIONS_LOCK_DIR", str(tmp_path / "locks"))


@pytest.fixture(autouse=True)
def _isolate_runtime_dir(tmp_path, monkeypatch) -> None:
    """Point the app's runtime dir at a per-test tmp dir, and declare that dir the trust root.

    **Both halves are required**, which is why #1006 spells it out. ``AGENT_SESSIONS_HOME`` does
    not reach ``ptybridge.runtime_dir()``: that helper reads ``AGENT_SESSIONS_RUNTIME_DIR`` and
    otherwise falls back to ``Path.home()/".agent-sessions"/"pty"``. So a test that pinned only the
    app home would create ``hooks-void`` in the operator's **real** runtime dir — on this host, the
    one the live ``agent-sessions`` service and every concurrent CI job also use. Autouse so no
    test can reach it by forgetting, exactly like the lock dir and the edit-recovery store above.

    The second half is the ``/tmp`` exception. :mod:`agent_sessions.privatedir` refuses a subtree
    anchored in shared temp, and pytest's ``tmp_path`` is precisely that
    (``/tmp/pytest-of-<user>/...``), so without a declared test root every git-write test would be
    refused. It is injected **here, in the harness**, and has no production spelling — no
    environment variable, no route, no pref, no config key (pinned by
    ``tests/test_privatedir.py``). A path outside the declared root is still judged by the
    production rules, which is what lets the default-home positive test assert the real policy.

    ``AGENT_SESSIONS_HOME`` is pinned alongside it at the same sub-path ``tmp_home`` would produce,
    so the two agree wherever a test uses both.

    **The runtime dir deliberately does NOT live under ``tmp_path``, and that is a hard kernel
    limit rather than a preference.** ``AF_UNIX`` caps ``sun_path`` at 108 bytes, and pytest's
    ``tmp_path`` already spends ~90 of them on a long test name. MEASURED: pointing the runtime dir
    at ``tmp_path`` made the socket for ``test_teardown_reaps_the_master_not_just_the_client``
    **146 bytes**, so ``dtach`` could not bind it and the test failed with "the dtach master never
    came up" — a failure with no mention of paths anywhere in it. A short ``mkdtemp`` keeps the
    same socket at ~65 bytes. Both that directory and ``tmp_path`` are declared trust roots,
    because the suite verifies paths under each."""
    runtime = tempfile.mkdtemp(prefix="blrt-")  # short on purpose — see the AF_UNIX note above
    monkeypatch.setenv("AGENT_SESSIONS_RUNTIME_DIR", runtime)
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path / ".local" / "share" / "agent-sessions"))
    privatedir.set_policy_for_test(privatedir.TrustPolicy(test_roots=(str(tmp_path), runtime)))
    yield
    privatedir.set_policy_for_test(None)
    shutil.rmtree(runtime, ignore_errors=True)


@pytest.fixture(autouse=True)
def _isolate_edit_recovery(tmp_path, monkeypatch) -> None:
    """Point the editor's recovery store (#950) at a per-test tmp dir.

    ``fileedit.recovery_dir()`` defaults to ``~/.agent-sessions/edit-recovery`` — on the CI runner,
    the live app's own store — and it is created by a READ too (the same-filesystem check needs
    it), not just by a save. Autouse so no test can reach the real store by forgetting."""
    monkeypatch.setenv("AGENT_SESSIONS_EDIT_RECOVERY", str(tmp_path / "edit-recovery"))


@pytest.fixture(autouse=True)
def _pin_playbook_instruction_roster(monkeypatch) -> None:
    """Playbook review derives an instruction alias per PRESENT engine (#1191 §11).

    Presence follows the host's real agent binaries, so a review's materials (and its digest)
    would depend on which agents the machine running the test has installed (the CI runner is not
    this laptop). Pin an empty roster; tests that exercise the derivation set a fixture roster."""
    from agent_sessions.playbooks import instructions

    monkeypatch.setattr(instructions, "present", lambda: {})


@pytest.fixture(autouse=True)
def _isolate_agent_usage(tmp_path, monkeypatch) -> None:
    """Point the per-agent usage store (#839) at a per-test tmp file.

    Same reason as prefs and the bell: on a machine with a live install the real store holds this
    operator's actual plan percentages, and a test asserting "nothing reported yet" would pass or
    fail depending on whose laptop ran it. Autouse so no test can reach the real file by
    forgetting to override the env var."""
    monkeypatch.setenv(
        "AGENT_SESSIONS_AGENT_USAGE",
        str(tmp_path / ".config" / "agent-sessions" / "agent-usage.json"),
    )


@pytest.fixture(autouse=True)
def _isolate_notifications(tmp_path, monkeypatch) -> None:
    """Point the notification bell and the push-subscription store at per-test tmp files.

    Measured, not hypothetical: running the orchestrator suite on a machine with a live install
    wrote 15 rows into the operator's real ``~/.config/agent-sessions/notifications.json`` —
    `first` / `first message` from the session fixtures, project `/a`, session ids like
    ``claude:cccccccc-…`` — which then rendered in their bell alongside real escalations. Any
    test that reaches ``notifications.add`` does it, and the orchestrator ones do so readily
    (``notify: escalations`` announces on every ``escalated`` record, which is exactly what
    those tests produce).

    ``tmp_home`` fixes ``$HOME`` but is **opt-in**, and ``_store_path`` resolves ``Path.home()``
    per call — so every test that does not request ``tmp_home`` writes to the real store. The
    other stores (prefs, metadata, projects) already have their env overrides pinned; these two
    were simply missed.

    ``AGENT_SESSIONS_PUSH_SUBS`` is the load-bearing half. ``add`` fans out to every stored
    subscription when push is configured, so an unisolated run does not merely write a file —
    it can send a real Web Push to the operator's actual devices from a test fixture.

    ``AGENT_SESSIONS_ORCHESTRATOR_LEDGER`` was missed for the same reason and bites in the
    opposite direction: :func:`notifications.listing` reconciles against the ledger and retires
    any row whose action has already settled, so an unisolated test *reads* operator state and
    lets it decide the test's outcome. Measured on this host: the real ledger held three
    ``action_id: "act-A"`` records in the terminal ``delivered`` state — a synthetic id that
    only a test could have written — which silently retired the row
    ``test_re_linking_does_not_make_a_read_row_look_new`` had just created, leaving ``listing``
    empty and the test failing with ``IndexError`` on every run, locally and in CI alike. Two
    sibling files already pinned this env var per-file; putting it here makes the guarantee
    structural instead of something each new test file has to remember."""
    monkeypatch.setenv(
        "AGENT_SESSIONS_NOTIFICATIONS",
        str(tmp_path / ".config" / "agent-sessions" / "notifications.json"),
    )
    monkeypatch.setenv(
        "AGENT_SESSIONS_PUSH_SUBS",
        str(tmp_path / ".config" / "agent-sessions" / "push-subscriptions.json"),
    )
    monkeypatch.setenv(
        "AGENT_SESSIONS_ORCHESTRATOR_LEDGER",
        str(tmp_path / ".config" / "agent-sessions" / "orchestrator-ledger.jsonl"),
    )
    # #1086: the RECENT WORK summary cache. A test that generates one must never overwrite the
    # operator's, and a stale real cache must never decide what a test reads.
    monkeypatch.setenv(
        "AGENT_SESSIONS_WORK_RECAP",
        str(tmp_path / ".config" / "agent-sessions" / "work-recap.json"),
    )
    # #1837: HQ's Dispatches store — every notification producer enqueues into it.
    monkeypatch.setenv(
        "AGENT_SESSIONS_HQ_DISPATCHES",
        str(tmp_path / ".config" / "agent-sessions" / "hq-dispatches.json"),
    )
    # #1841: the notify-route ledger — the Dispatches read joins it.
    monkeypatch.setenv(
        "AGENT_SESSIONS_NOTIFY_ROUTES_PATH",
        str(tmp_path / ".config" / "agent-sessions" / "notify-routes.json"),
    )


@pytest.fixture(autouse=True)
def _drain_hq_dispatch_reservations():
    """#1837: HQ's Dispatches write hand-off reservations on a background worker. Every queued one
    is handled before the test's store paths go away, so none can land in the next test's store."""
    yield
    mod = sys.modules.get("agent_sessions.hq_dispatch")
    if mod is not None:
        mod._drain_reservations(10.0)


@pytest.fixture(autouse=True)
def _isolate_missions_db(tmp_path, monkeypatch) -> None:
    """Point the missions store (#846) at a per-test tmp file, never the operator's real one.

    Same rule as prefs / metadata / notifications: ``_db_path`` reads the env per call, so the
    override is enough and no file is created until something writes. The schema-migration cache
    is keyed by path and is process-global, so it is cleared here too — otherwise a second test
    reusing a path string would skip the migration for a file that no longer exists."""
    from agent_sessions import missions

    monkeypatch.setenv(
        "AGENT_SESSIONS_MISSIONS_DB",
        str(tmp_path / ".config" / "agent-sessions" / "missions.db"),
    )
    missions.reset_schema_cache_for_test()
    yield
    missions.reset_schema_cache_for_test()


@pytest.fixture(autouse=True)
def _isolate_automations_db(tmp_path, monkeypatch) -> None:
    """Point the automations store (#1201) at a per-test tmp file, like the missions store above.

    Its owner lock lives beside the file, so this isolates the scheduler's kernel lock too."""
    from agent_sessions import automations_store

    monkeypatch.setenv(
        "AGENT_SESSIONS_AUTOMATIONS_DB",
        str(tmp_path / ".config" / "agent-sessions" / "automations.db"),
    )
    automations_store.reset_schema_cache_for_test()
    yield
    automations_store.reset_schema_cache_for_test()


@pytest.fixture(autouse=True)
def _isolate_workflows_db(tmp_path, monkeypatch) -> None:
    """Point the workflows store (#2604) at a per-test tmp file, like the automations store."""
    from agent_sessions.workflows import store as workflows_store

    monkeypatch.setenv(
        "AGENT_SESSIONS_WORKFLOWS_DB",
        str(tmp_path / ".config" / "agent-sessions" / "workflows.db"),
    )
    workflows_store.reset_schema_cache_for_test()
    yield
    workflows_store.reset_schema_cache_for_test()


#: Suites whose every test ends with the grant audit (#1951 slice B): the mission, specialist and
#: broker suites, where grants are issued and settled. The same `grants.audit()` the per-path
#: tests assert, so the tripwire and the tests can never drift.
GRANT_AUDIT_SUITES = (
    "test_mission",
    "test_specialist",
    "test_grants",
    "test_secrets_broker",
    "test_native_runtime",
    "test_runtime_cleanup",
    "test_headless_dispatch",
    "test_ask_specialist",
)


@pytest.fixture(autouse=True)
def _isolate_specialists_db(request, tmp_path, monkeypatch) -> None:
    """Point the specialist pool (#1693) at a per-test tmp file, like the stores above. In the
    suites above, every test then ends with the grant audit: no grant outlives its session."""
    from agent_sessions import specialists_store

    monkeypatch.setenv(
        "AGENT_SESSIONS_SPECIALISTS_DB",
        str(tmp_path / ".config" / "agent-sessions" / "specialists.db"),
    )
    specialists_store.reset_schema_cache_for_test()
    yield
    problems: list[str] = []
    if request.module.__name__.rpartition(".")[2].startswith(GRANT_AUDIT_SUITES):
        from agent_sessions import grants

        try:
            problems = grants.audit()
        except specialists_store.StoreError:
            # The test left its store unreadable on purpose (a newer schema, a corrupt file):
            # there is no ledger to audit, and nothing could have been issued from it.
            problems = []
    specialists_store.reset_schema_cache_for_test()
    assert problems == [], f"grant audit (#1951): {problems}"


@pytest.fixture(autouse=True)
def _isolate_mission_plans_db(tmp_path, monkeypatch) -> None:
    """Point the mission-plan Library (#1924) at a per-test tmp file, like the stores above."""
    from agent_sessions import mission_plan_library

    monkeypatch.setenv(
        "AGENT_SESSIONS_MISSION_PLANS_DB",
        str(tmp_path / ".config" / "agent-sessions" / "mission-plans.db"),
    )
    mission_plan_library.reset_schema_cache_for_test()
    yield
    mission_plan_library.reset_schema_cache_for_test()


@pytest.fixture(autouse=True)
def _isolate_rooms_db(tmp_path, monkeypatch) -> None:
    """Point the rooms store (#2527) at a per-test tmp file, like the stores above."""
    from agent_sessions import rooms

    monkeypatch.setenv(
        "AGENT_SESSIONS_ROOMS_DB", str(tmp_path / ".config" / "agent-sessions" / "rooms.db")
    )
    rooms.reset_schema_cache_for_test()
    yield
    rooms.reset_schema_cache_for_test()


@pytest.fixture(autouse=True)
def _isolate_federation(tmp_path, monkeypatch) -> None:
    """Point the federation directory (#1246: identity key, peer store, owner lock) at a per-test
    tmp path, so one test's app never holds the owner lock the next test's app needs."""
    monkeypatch.setenv(
        "AGENT_SESSIONS_FEDERATION_DIR", str(tmp_path / ".config" / "agent-sessions" / "federation")
    )


@pytest.fixture(autouse=True)
def _isolate_shares_db(tmp_path, monkeypatch) -> None:
    """Point the public-share store (#1404) at a per-test tmp file and drop the process store, so
    one test's links, fences and revoke listeners never reach the next."""
    from agent_sessions import shares

    monkeypatch.setenv(
        "AGENT_SESSIONS_SHARES_DB", str(tmp_path / ".config" / "agent-sessions" / "shares.db")
    )
    shares.reset_for_tests()
    yield
    shares.reset_for_tests()


@pytest.fixture(autouse=True)
def _isolate_artifacts_store(tmp_path, monkeypatch) -> None:
    """Point the artifacts store (#1932) and its content directory at per-test tmp paths."""
    from agent_sessions import artifact_store

    monkeypatch.setenv(
        "AGENT_SESSIONS_ARTIFACTS_DB",
        str(tmp_path / ".config" / "agent-sessions" / "artifact_store.db"),
    )
    monkeypatch.setenv(
        "AGENT_SESSIONS_ARTIFACTS_DIR",
        str(tmp_path / ".local" / "share" / "agent-sessions" / "art"),
    )
    artifact_store.reset_for_tests()
    yield
    artifact_store.reset_for_tests()


@pytest.fixture(autouse=True)
def _isolate_scan_cache() -> None:
    """Disable + reset the ``/api/sessions`` scan snapshot cache (#561) for every test.

    The cache memoises ``engines.scan_all()`` for a short TTL keyed on ``Path.home()``. With it
    live, a test that mutates the tree (archive moves a JSONL) and re-queries within the TTL would
    read the pre-mutation snapshot — and many tests monkeypatch ``engines.scan_all`` then call the
    route twice expecting each call to re-run the patch. Setting the TTL to 0 makes every request
    re-walk (identical to pre-#561 behaviour); the dedicated cache tests opt back in with an
    explicit ``set_scan_cache_ttl``. Cleared on the way in and out so no snapshot leaks across
    tests (distinct ``$HOME``s already isolate the key, but a shared 0-key entry could otherwise
    survive a test that raised the TTL).

    The per-file walk memo (#1048) is cleared alongside it, for the same reason and one more: it is
    keyed on ``(path, dev, ino, size, mtime_ns)``, and a test that writes a transcript, reads it,
    and rewrites it inside one filesystem timestamp tick would otherwise be served the first
    version. Production cannot hit that — an agent's writes are not nanosecond-adjacent — but a
    test's are, so the fixture removes the question rather than relying on clock resolution."""
    from agent_sessions import engines, scancache

    engines.set_scan_cache_ttl(0.0)
    engines.invalidate_scan_cache()
    scancache.clear()
    yield
    engines.set_scan_cache_ttl(0.0)
    engines.invalidate_scan_cache()
    scancache.clear()


@pytest.fixture(autouse=True)
def _single_key_reads_follow_a_faked_walk(monkeypatch) -> None:
    """A test that fakes the walk also fakes single-key reads from the same rows (#2821).

    ``monkeypatch.setattr(engines, "scan_all", …)`` is the established seam for handing the routes
    a set of sessions. Since #2821 a single-session read (`GET /api/sessions/<key>`, lineage
    relatives) asks the provider's own ``lookup`` through ``engines.lookup_listed`` instead of
    walking, so a faked walk alone would no longer reach it. While ``engines.scan_all`` is faked,
    ``lookup_listed`` answers from the faked rows through the REAL ownership filter, exactly what
    the coordinated snapshot gave before. A test that does not fake the walk gets the real
    ``lookup_listed`` unchanged (its provider lookups read the tmp stores)."""
    from agent_sessions import engines
    from agent_sessions.engines import registry

    real = registry.lookup_listed

    def lookup_listed(engine_id: str, native: str):
        if engines.scan_all is registry.scan_all:
            return real(engine_id, native)
        from agent_sessions.native_discovery import filter_cached

        rows = filter_cached(list(engines.scan_all()))
        return next((s for s in rows if s.engine == engine_id and s.uuid == native), None)

    monkeypatch.setattr(engines, "lookup_listed", lookup_listed)


@pytest.fixture(autouse=True)
def _reset_engine_entrypoints() -> None:
    """Forget every live provider's resolved entrypoint before each test (#853 §2b).

    `PluginProvider` caches its resolution keyed on the env override and the install record —
    not on $HOME, which is constant in production. Tests move $HOME (`tmp_home`, `no_engine_bin`),
    so without this an entrypoint resolved under the operator's real `~/.local/bin` by an earlier
    test would keep launching in a later one: the pass/fail of a launch test would depend on
    test order and on what this host has installed.
    """
    from agent_sessions import engines

    for p in engines.all_providers():
        if hasattr(p, "_cached"):
            p._cached = None


@pytest.fixture
def engine_bin(tmp_path, monkeypatch):
    """#853 P2: point engines' manifest `binary.env_var` at a provenance-acceptable fake agent.

    argv[0] resolves only from that env var or the manifest's `search_paths` under $HOME, never
    PATH and never `engines.base.*_BIN`. `engine_bin("claude", "codex")` wires the named engines
    (all seven when none is named) to one operator-owned `0755` file and returns argv[0] exactly as
    the launcher will see it — the real, symlink-free path.
    """
    from agent_sessions import engines

    b = tmp_path / "engine-bin" / "agent"

    def make(*engine_ids: str) -> str:
        if not b.exists():
            b.parent.mkdir(parents=True, exist_ok=True)
            # 0755 regardless of the runner's umask: provenance refuses a directory another user
            # could write, and whether a 0775 one counts depends on the host's group layout.
            b.parent.chmod(0o755)
            b.write_bytes(b"#!/bin/true\n")
            b.chmod(0o755)
        # Only engines that RUN a binary: a `chat` engine (#1209) has none to point anywhere.
        runs = [p.engine_id for p in engines.all_providers() if p.manifest.binary is not None]
        for e in engine_ids or runs:
            monkeypatch.setenv(engines.get(e).manifest.binary.env_var, str(b))
        return os.path.realpath(b)

    return make


@pytest.fixture
def no_engine_bin(tmp_path, monkeypatch):
    """#853 P2: make every engine's entrypoint unlaunchable — the replacement for the pre-P2 idiom
    of patching `base.*_BIN` to a bare name.

    The agent engines get no env override and a $HOME whose `search_paths` hold nothing, so their
    `launch_argv` raises `EngineError("<engine>: no binary found")`. `shell` searches the system
    `/bin` / `/usr/bin`, which a test cannot empty, so its override names a file that does not
    exist and provenance refuses it (`EngineError("shell: refusing to launch — …")`). A $HOME
    already under this test's tmp dir (e.g. `tmp_home`) is kept — it is empty of binaries.
    """
    from agent_sessions import engines

    for p in engines.all_providers():
        if p.manifest.binary is not None:  # a `chat` engine (#1209) runs no binary
            monkeypatch.delenv(p.manifest.binary.env_var, raising=False)
    monkeypatch.setenv(engines.get("shell").manifest.binary.env_var, str(tmp_path / "no-bash"))
    home = Path(os.environ.get("HOME", "/"))
    if not home.is_relative_to(tmp_path):
        home = tmp_path / "no-engine-home"
        home.mkdir(exist_ok=True)
        monkeypatch.setenv("HOME", str(home))
    return home


@pytest.fixture
def tmp_home(tmp_path, monkeypatch) -> Path:
    """Pretend the user's ``$HOME`` is an empty tmp dir."""
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv(
        "AGENT_SESSIONS_METADATA",
        str(tmp_path / ".config" / "agent-sessions" / "metadata.json"),
    )
    monkeypatch.setenv(
        "AGENT_SESSIONS_PROJECTS",
        str(tmp_path / ".config" / "agent-sessions" / "projects.json"),
    )
    return tmp_path


@pytest.fixture
def fake_jsonl(tmp_home) -> Path:
    """Lay down a couple of Claude Code-shaped JSONLs under tmp_home/.claude/projects/."""
    projects = tmp_home / ".claude" / "projects"
    proj1 = projects / "-home-user-claude-repo-a"
    proj2 = projects / "-tmp-other"
    proj1.mkdir(parents=True)
    proj2.mkdir(parents=True)
    (proj1 / "11111111-1111-1111-1111-111111111111.jsonl").write_text(
        '{"type":"user","message":{"content":"first message on repo-a"}}\n'
    )
    (proj1 / "22222222-2222-2222-2222-222222222222.jsonl").write_text(
        '{"type":"user","message":{"content":[{"type":"text","text":"second"}]}}\n'
    )
    (proj2 / "33333333-3333-3333-3333-333333333333.jsonl").write_text(
        '{"type":"user","message":{"content":"hello tmp"}}\n'
    )
    # A dotted-path project: the dir name is lossy (demoapp.io and
    # demoapp/io both encode to ...-demoapp-io), but the JSONL carries the
    # real cwd. The scanner must prefer the JSONL cwd over the decode.
    proj3 = projects / "-home-user-claude-demoapp-io"
    proj3.mkdir(parents=True)
    (proj3 / "55555555-5555-5555-5555-555555555555.jsonl").write_text(
        '{"type":"user","cwd":"/home/user/claude/demoapp.io",'
        '"message":{"content":"dotted path session"}}\n'
    )
    # An archived one — same shape, different root.
    archive = tmp_home / ".claude" / "projects-archive" / "-home-user-claude-old"
    archive.mkdir(parents=True)
    (archive / "44444444-4444-4444-4444-444444444444.jsonl").write_text(
        '{"type":"user","message":{"content":"archived session"}}\n'
    )
    return tmp_home


@pytest.fixture(scope="session")
def password_hash() -> str:
    """The encoded ``hunter2`` hash, computed ONCE per test session (#395). ``hash_password``
    runs production-strength PBKDF2 (600k iterations — ~0.6 s on a free core, multiple seconds
    under load); the function-scoped ``auth_cfg`` re-ran it on every construction across ~16
    modules, so the suite paid that KDF cost dozens of times and page-thrashed on a loaded CI
    runner (#393). Fixtures only need a *valid* hash, not a fresh one — the KDF scheme itself is
    covered by the dedicated auth/password unit tests. Byte-format-identical, zero API change."""
    return hash_password("hunter2")


@pytest.fixture
def auth_cfg(tmp_path, monkeypatch, password_hash) -> AuthConfig:
    monkeypatch.setenv("AGENT_SESSIONS_USERNAME", "marcus")
    monkeypatch.setenv("AGENT_SESSIONS_PASSWORD_HASH", password_hash)
    monkeypatch.setenv("AGENT_SESSIONS_SECRET_KEY", "x" * 64)
    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", "https://your-domain.example")
    # Isolate the 2FA store (#116) to a tmp path — otherwise twofactor.default_path()
    # resolves under the real HOME and the auth/login tests read the operator's real,
    # possibly-enabled 2fa.json, making the suite outcome host-dependent (Hermes #140).
    monkeypatch.setenv("AGENT_SESSIONS_2FA_FILE", str(tmp_path / "2fa.json"))
    return AuthConfig.from_env()


# opencode session ids in the fixture (≥1 top-level, 1 archived, 1 fork to skip,
# 1 ephemeral CI session to filter).
OC_TOP = "ses_aaaaaaaaaaaaaaaaaaaaaaaa"
OC_ARCHIVED = "ses_bbbbbbbbbbbbbbbbbbbbbbbb"
OC_FORK = "ses_ffffffffffffffffffffffff"
OC_ACT = "ses_cccccccccccccccccccccccc"
# An ephemeral CI workdir (nektos/act), recorded under a HOME that differs from
# the test's tmp_home — proving the ``.cache``/``act`` component match catches it
# regardless of the runtime cache env (#452).
OC_ACT_DIR = "/home/ci-runner/.cache/act/deadbeef0001/hostexecutor"


@pytest.fixture
def opencode_db(tmp_home, monkeypatch) -> Path:
    """A minimal opencode SQLite DB (only the columns OpenCodeProvider reads).

    Two top-level sessions (one archived) + one fork (``parent_id`` set, must be
    skipped) + one ephemeral CI session (``OC_ACT``, an ``~/.cache/act`` workdir
    that must be filtered, #452). ``time_updated`` is epoch **milliseconds**, like
    the real DB.
    """
    db = tmp_home / ".local" / "share" / "opencode" / "opencode.db"
    db.parent.mkdir(parents=True)
    con = sqlite3.connect(str(db))
    con.execute(
        "CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, title TEXT, "
        "time_created INTEGER, time_updated INTEGER, time_archived INTEGER)"
    )
    con.executemany(
        "INSERT INTO session "
        "(id, parent_id, directory, title, time_created, time_updated, time_archived) "
        "VALUES (?,?,?,?,?,?,?)",
        [
            # time_created < time_updated (ms), like the real DB (#506).
            (OC_TOP, None, "/home/user/claude", "OC top one", 1777400000000, 1777460564154, None),
            (
                OC_ARCHIVED,
                None,
                "/tmp/other",
                "OC archived",
                1777200000000,
                1777300000000,
                1777400000000,
            ),
            (
                OC_FORK,
                OC_TOP,
                "/home/user/claude",
                "OC fork skip",
                1777460564000,
                1777460564999,
                None,
            ),
            (OC_ACT, None, OC_ACT_DIR, "OC ephemeral CI", 1777460565000, 1777460565000, None),
        ],
    )
    con.commit()
    con.close()
    monkeypatch.setenv("AGENT_SESSIONS_OPENCODE_DB", str(db))
    return db


def pytest_collection_modifyitems(config, items):
    """Second, independent arm on the real-agent gate (#801) — a marker is not a gate.

    `tests/test_nudge_submit_real.py` launches real agent CLIs and spends real tokens. It was
    described as "opt-in twice over", but registering a `real_agent` marker in `pyproject.toml`
    only *names* it — pytest still collects and runs it. Review demonstrated the gap: a plain
    `pytest tests/test_nudge_submit_real.py` selected all 24 cases, and they skipped only
    because `AGENT_SESSIONS_REAL_AGENT` happened to be unset. Inherit that variable — from a
    shell that ran the matrix earlier, or a CI environment — and an ordinary run starts
    launching agents.

    So the second arm is enforced here: a `real_agent` test runs only when the `-m` expression
    *explicitly names it*. That composes with the environment gate in `nudge_harness` (both
    must hold) and, deliberately, does not fight the `-m "not e2e_install"` selections CI
    already uses — those do not mention `real_agent`, so they correctly deselect it.
    """
    # Match the IDENTIFIER, not a substring: `-m "not real_agent_extra"` contains the text
    # "real_agent" while selecting the real-agent cells, so a substring check let a routine run
    # launch the token-spending matrix whenever the env var happened to be inherited (review on
    # #858). Word boundaries around `_` do not work either — `\b` sees `_` as a word character —
    # so the lookaround is explicit.
    if re.search(r"(?<![0-9A-Za-z_])real_agent(?![0-9A-Za-z_])", config.option.markexpr or ""):
        return
    skip = pytest.mark.skip(
        reason="real-agent tests need an explicit `-m real_agent` (they launch agents and spend "
        "tokens); AGENT_SESSIONS_REAL_AGENT=1 is required in addition"
    )
    for item in items:
        if "real_agent" in item.keywords:
            item.add_marker(skip)


class _EverySession(set):
    """A membership set that contains every key — "some mission holds every session"."""

    def __contains__(self, key: object) -> bool:
        return True


@pytest.fixture
def every_session_held(monkeypatch) -> None:
    """Give every decision a surface, for tests of OTHER axes of the bell (#1057).

    Since #1049 a decision is only counted and pushed when a mission holds its session
    (`notifications.decision_surfaces`). Tests written about the ledger projection, retirement,
    dedupe or push plumbing predate that and use bare session ids; this keeps them testing what
    they were written for. The surface rule itself is pinned in `test_decision_surfaces.py`,
    which does NOT use this fixture.
    """
    from agent_sessions import notifications

    monkeypatch.setattr(notifications, "decision_surfaces", lambda: _EverySession())
    # …and the PUSH gate's membership (#1086 Phase 3 split it out as `mission_surfaces`): this
    # fixture means "some mission holds every session", which is the push rule's input too.
    monkeypatch.setattr(notifications, "mission_surfaces", lambda: _EverySession())


@pytest.fixture(autouse=True)
def _isolate_plugin_dirs(tmp_path, monkeypatch) -> None:
    """No test reads or writes the operator's real plugin or plugin-state directories (#853).

    The live providers read install/confirmation records from `plugin_state_home()`, which would
    otherwise be `~/.local/share/agent-sessions/plugin-state` on the host running the suite."""
    monkeypatch.setenv("AGENT_SESSIONS_PLUGINS_DIR", str(tmp_path / "_plugins"))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGIN_STATE_DIR", str(tmp_path / "_plugin-state"))
    # The live providers fixed their state dir when the registry was imported (at collection,
    # before this fixture ran), so point each of them here too — otherwise a record the host
    # happens to hold would decide a test's outcome (independent review of PR #1115).
    from agent_sessions import engines
    from agent_sessions.engines import registry

    prior = registry.capture()
    seen = registry._COMMIT_SEEN
    for p in engines.all_providers():
        if hasattr(p, "state_dir"):
            monkeypatch.setattr(p, "state_dir", tmp_path / "_plugin-state")
    yield
    # Manager changes publish automatically. Keep a test's committed candidates/retirements
    # from becoming another test's starting roster after its temporary state directory changes.
    if registry._COMMIT_SEEN != seen:
        with registry._ROSTER_LOCK:
            registry._PROVIDERS, registry._BY_ID = list(prior.providers), dict(prior.by_id)
            registry._RETIRING, registry._REMOVED = dict(prior.retiring), set(prior.removed)
            registry._BARE_ID_ENGINE = prior.bare_id_engine
            registry._GENERATION = prior.generation
            registry._COMMIT_SEEN = seen
            registry.LOAD_PROBLEMS.clear()
            registry.LOAD_PROBLEMS.update(prior.problems)
            registry.RETIREMENT_PROBLEMS[:] = prior.retirement_problems
            for name, view in prior.views.items():
                registry._VIEW_RESTORERS[name](view)


def _own_process_tree() -> set[int]:
    """This process and every live descendant, read from ``/proc/<pid>/stat`` parent links."""
    children: dict[int, list[int]] = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/stat", "rb") as fh:
                stat = fh.read()
        except OSError:
            continue  # exited mid-scan
        # `pid (comm) state ppid …` — comm may hold spaces or parens, so split after the LAST `)`.
        ppid = int(stat.rsplit(b")", 1)[1].split()[1])
        children.setdefault(ppid, []).append(int(name))
    tree: set[int] = set()
    todo = [os.getpid()]
    while todo:
        pid = todo.pop()
        if pid not in tree:
            tree.add(pid)
            todo.extend(children.get(pid, ()))
    return tree


@pytest.fixture(autouse=True)
def _transcript_probe_sees_only_this_test(monkeypatch) -> None:
    """The #631 ownership probe sees only THIS test's processes (#1124).

    `transcript_is_owned` matches `<uuid>.jsonl` by basename across every process on the host,
    and the fixtures share fixed ids (`11111111-…`). A sibling xdist worker, or another PR's job
    on the shared runner, holding its own copy made an archive here refuse with 409 or skip. The
    REAL probe still runs — over a `/proc` view holding symlinks to this process and its
    descendants — so an owner a test spawns is still found. An explicit `proc_root` passes
    through untouched, and a test that stubs the probe itself overrides this."""
    from agent_sessions import transcript_owner

    real = transcript_owner.transcript_is_owned

    def scoped(uuid: str, *, proc_root: str = "/proc") -> bool:
        if proc_root != "/proc":
            return real(uuid, proc_root=proc_root)
        view = Path(tempfile.mkdtemp(prefix="proc-view-"))
        try:
            for pid in _own_process_tree():
                (view / str(pid)).symlink_to(f"/proc/{pid}")
            return real(uuid, proc_root=str(view))
        finally:
            shutil.rmtree(view, ignore_errors=True)

    scoped.host_wide = real  # the unscoped probe, for the test that proves the collision
    monkeypatch.setattr(transcript_owner, "transcript_is_owned", scoped)


@pytest.fixture(autouse=True)
def _no_host_engine_binaries(tmp_path, monkeypatch) -> None:
    """No test may launch through the HOST's real agent binaries (#853 P2).

    Every engine's `binary.env_var` points at a path that does not exist, so a test that forgot
    `engine_bin` fails the same way here as on a CI runner — instead of passing locally because
    `~/.local/bin/claude` happens to resolve (twice a false green on PR #1115). `engine_bin` and
    `no_engine_bin` override this per test."""
    from agent_sessions import engines

    for p in engines.all_providers():
        var = getattr(getattr(getattr(p, "manifest", None), "binary", None), "env_var", None)
        if var:
            monkeypatch.setenv(var, str(tmp_path / "_no-host-binary" / var.lower()))


@pytest.fixture
def lift_console_cutoff(monkeypatch) -> None:
    """Lift ONLY #1902's send cutoff (`actuator.console_member_hold`), for a suite that pins the
    guards BENEATH it on a mission's terminal member: the scope, opt-out, render and auto-choose
    fences an automatic delivery still has to pass. Production refuses every automatic send into a
    mission's terminal session before those guards run, so without this such a test would pass
    without reaching them. They stay pinned as defence in depth under the one predicate, which is
    itself pinned by `tests/test_mission_console_cutoff.py`."""
    from agent_sessions import actuator

    monkeypatch.setattr(actuator, "console_member_hold", lambda rec: None)


# --- GnuPG homes: no agent outlives its test (#2045) ---------------------------------------------
#
# `gpg --quick-gen-key` / `git tag -s` autostart `gpg-agent --homedir <home> --daemon` (and on
# GnuPG 2.4 possibly `keyboxd` / `dirmngr`). Nothing stopped them: on the CI runners they outlived
# the run and held its pytest basetemp open, so the /ci tmpfs could not be reclaimed. A test that
# needs a GNUPGHOME takes `gnupg_home`, whose teardown stops that home's daemons through `gpgconf`
# on that home only (never by process name: the runner host is shared), then asserts none is left.


def gnupg_daemons(home: Path) -> list[int]:
    """Pids of live processes started for ``home``: gpg launches its daemons as
    ``<daemon> --homedir <home> …``. A zombie has an empty cmdline, so it never matches."""
    want = str(home)
    found: list[int] = []
    for entry in os.scandir("/proc"):
        if not entry.name.isdigit():
            continue
        try:
            argv = Path(entry.path, "cmdline").read_bytes().split(b"\0")
        except OSError:
            continue
        args = [a.decode(errors="replace") for a in argv]
        if any(
            (a == "--homedir" and i + 1 < len(args) and args[i + 1] == want)
            or a == f"--homedir={want}"
            for i, a in enumerate(args)
        ):
            found.append(int(entry.name))
    return found


def stop_gnupg(home: Path, timeout: float = 15.0) -> list[int]:
    """Stop every GnuPG daemon of ``home`` and remove its socket dir under /run/user; return the
    pids still alive after ``timeout`` (empty when all are gone)."""
    gpgconf = shutil.which("gpgconf")
    if gpgconf:
        for action in (["--kill", "all"], ["--remove-socketdir"]):
            subprocess.run(
                [gpgconf, "--homedir", str(home), *action],
                capture_output=True,
                timeout=30,
                check=False,
            )
    deadline = time.monotonic() + timeout
    while (left := gnupg_daemons(home)) and time.monotonic() < deadline:
        time.sleep(0.1)
    return left


@contextlib.contextmanager
def stopped_gnupg(home: Path):
    """Stop ``home``'s GnuPG daemons when the block ends, by an exception too; then assert none
    is left. Entered before anything can start one."""
    try:
        yield home
    finally:
        left = stop_gnupg(home)
        assert not left, f"GnuPG daemons of {home} outlived the test: pids {left}"


@pytest.fixture
def gnupg_home(tmp_path):
    """A fresh 0700 GNUPGHOME under ``tmp_path`` whose daemons are stopped at teardown."""
    home = tmp_path / "gnupg"
    home.mkdir(mode=0o700)
    with stopped_gnupg(home):
        yield home


@pytest.fixture(autouse=True)
def _close_federation_anchors():
    """The federation store keeps one idle connection per WAL file per process (#2273). A test's
    store lives under its own ``tmp_path``, so its anchor is closed when the test ends."""
    yield
    fed_store = sys.modules.get("agent_sessions.federation.store")
    if fed_store is not None:
        fed_store.close_anchors()


@pytest.fixture
def racy_by_mtime(monkeypatch):
    """For walk-memo tests that age a file with ``os.utime`` to get past the racy window: utime
    backdates the mtime but always sets the ctime to now, which no test can backdate. This judges
    the racy window by the mtime alone; the identity key still carries the ctime. The real
    rule (the later of mtime and ctime) is pinned on its own in `tests/test_scancache.py`."""
    from agent_sessions import scancache

    monkeypatch.setattr(scancache, "_changed_at", lambda mtime_ns, ctime_ns: mtime_ns)
