"""Adopt the agent's default login into a named account (#2499).

The operator removed the "default" login as a choice: every new session runs on an account they
picked. The login the CLI already has becomes such an account in one step, with no new sign-in:

* **Move, never copy.** The recipe's ``adopt_move`` entries (the vendor's refreshing credential:
  Claude's ``.credentials.json``, Codex's ``auth.json``) are moved from the default home into a
  freshly built account home with ``os.rename``. A copy would leave two holders of one rotating
  refresh token, and the first refresh would log the other out. Nothing here opens, reads or
  copies them; a different filesystem (``EXDEV``) is refused, never copied across. BattleLab's own
  sealed long-lived token for the default login (#2515), when one is stored, is re-sealed under the
  account (`agent_tokens.move`).
* **A journal, not a transaction.** Moving files and rewriting the JSON store cannot commit
  together, so the intent (``adopting: {id, label, at}``) is written first, every step is
  idempotent, and an interrupted adoption is finished by running it again. While the journal
  stands, legacy sessions and a default-login sign-in refuse (`agent_account_store.ADOPTING`).
* **Fenced against live writers.** A CLI that read the login and keeps running can refresh it
  after the move and invalidate the moved copy. So adoption refuses while any process of this user
  runs the agent on the default login, BattleLab's or not (`default_login_processes`), checked
  before the move and again after it; one that appeared meanwhile rolls the move back.
* **The legacy binding.** The commit sets the pool's ``legacy`` to the new account, so sessions
  recorded as ``default`` or never assigned resolve to it (`agent_account_store._resolve`). No
  historical row is read or rewritten.

docs/invariants/agent-accounts.md has the rules; ``tests/test_agent_account_adopt.py`` pins them,
including this module's syntax tree (rename and lstat inside a home, nothing that reads a file).
"""

from __future__ import annotations

import errno
import os
import secrets
import stat
import time
from pathlib import Path

from . import agent_account_store as store
from . import agent_accounts, agent_tokens, error_text
from .atomicjson import json_write_lock
from .error_text import said

#: Where process facts are read. Tests point it at a fake tree.
PROC_ROOT = Path("/proc")
#: The largest environment block read from one process.
_ENVIRON_MAX = 1 << 20


def _step(name: str) -> None:
    """A named point between two durable steps. Does nothing; tests make it raise to prove that
    an adoption interrupted there is finished by running it again."""


# --- the fence -----------------------------------------------------------------------------------


def _real(path: str | os.PathLike) -> str | None:
    try:
        return os.path.realpath(path)
    except (OSError, ValueError):
        return None


def _runs_binary(pid_dir: Path, binary: str, name: str) -> bool:
    """Whether this process is the agent's binary: its executable or one of its first two
    arguments resolves to it (a script binary runs under an interpreter), or its first argument
    is called like it (a process started before a version update runs an older file)."""
    try:
        exe = os.readlink(pid_dir / "exe")
    except OSError:
        exe = ""
    if exe and _real(exe) == binary:
        return True
    try:
        with open(pid_dir / "cmdline", "rb") as fh:
            argv = fh.read(8192).split(b"\0")[:2]
    except OSError:
        return False
    for i, raw in enumerate(argv):
        arg = os.fsdecode(raw)
        if not arg:
            continue
        if os.path.isabs(arg) and _real(arg) == binary:
            return True
        if i == 0 and os.path.basename(arg) == name:
            return True
    return False


def _home_of(pid_dir: Path, rec: agent_accounts.Recipe) -> str | None:
    """The home the process's agent uses, from exactly two variables of its environment: the
    recipe's home variable and ``HOME``. Every other variable (tokens included) is dropped here,
    unread past its name. None when the environment cannot be read."""
    try:
        with open(pid_dir / "environ", "rb") as fh:
            block = fh.read(_ENVIRON_MAX)
    except OSError:
        return None
    want = {rec.home_env.encode(): "", b"HOME": ""}
    for item in block.split(b"\0"):
        key, sep, value = item.partition(b"=")
        if sep and key in want:
            want[key] = os.fsdecode(value)
    configured, home = want[rec.home_env.encode()], want[b"HOME"]
    if configured:
        return configured
    if home:
        return str(Path(home) / rec.default_home.removeprefix("~/"))
    return None


def default_login_processes(prov, rec: agent_accounts.Recipe) -> int:
    """How many processes of this user run the agent on its DEFAULT login right now, BattleLab's
    sessions, workers, probes and sign-ins and the plain CLI in a terminal alike. A process whose
    environment cannot be read counts: it might be one. Only a count leaves this function."""
    try:
        entry = prov.entrypoint_path()
    except Exception as exc:  # noqa: BLE001 — a provider without a binary cannot be fenced
        raise store.StoreError(
            said("the agent's program cannot be found", "errorsAgents.accounts.programNotFound")
        ) from exc
    binary = _real(entry)
    default = _real(agent_accounts.default_home(rec))
    if not binary or not default:
        raise store.StoreError(
            said("the agent's program cannot be found", "errorsAgents.accounts.programNotFound")
        )
    name = os.path.basename(str(entry))
    uid, me = os.geteuid(), os.getpid()
    count = 0
    try:
        pids = [p for p in os.listdir(PROC_ROOT) if p.isdigit() and int(p) != me]
    except OSError as exc:
        raise store.StoreError(
            said("running processes cannot be listed", "errorsAgents.accounts.processesUnlistable")
        ) from exc
    for pid in pids:
        pid_dir = PROC_ROOT / pid
        try:
            if os.stat(pid_dir).st_uid != uid:
                continue
        except OSError:
            continue  # it exited
        if not _runs_binary(pid_dir, binary, name):
            continue
        home = _home_of(pid_dir, rec)
        if home is None or _real(home) == default:
            count += 1
    return count


def _fence(prov, rec: agent_accounts.Recipe) -> None:
    n = default_login_processes(prov, rec)
    if n:
        raise store.StoreError(
            said(
                f"{n} {'process runs' if n == 1 else 'processes run'} this agent on its default "
                "login (a session, a sign-in, or the CLI in a terminal): stop them, then adopt "
                "again",
                "errorsAgents.accounts.defaultLoginInUse",
                n=n,
            )
        )


# --- the move ------------------------------------------------------------------------------------


def _lstat(path: Path) -> os.stat_result | None:
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise store.StoreError(
            said(
                f"{path.name}: cannot be examined ({exc.strerror})",
                "errorsAgents.accounts.cannotExamine",
                name=str(path.name),
                strerror=str(exc.strerror),
            )
        ) from None


def _sync_dir(path: Path) -> None:
    """Make an entry created, renamed or removed in ``path`` durable, or raise. A rename is atomic
    but not durable until its directory is synced: an adoption that went on to commit after a
    failed sync could, after a power loss, leave the store pointing legacy sessions at a login
    whose move never reached the disk, with no journal left to finish it (Hermes on #2524). So a
    failure here stops the adoption with its journal standing."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    except OSError as exc:
        raise store.StoreError(
            said(
                f"{path.name}: cannot be made durable ({exc.strerror})",
                "errorsAgents.accounts.notDurable",
                name=str(path.name),
                strerror=str(exc.strerror),
            )
        ) from None
    try:
        os.fsync(fd)
    except OSError as exc:
        raise store.StoreError(
            said(
                f"{path.name}: cannot be made durable ({exc.strerror})",
                "errorsAgents.accounts.notDurable",
                name=str(path.name),
                strerror=str(exc.strerror),
            )
        ) from None
    finally:
        os.close(fd)


def _signed_in_entries(rec: agent_accounts.Recipe, source: Path) -> list[str]:
    """The ``adopt_move`` entries present in the default home. Each must be a regular file: a link
    the operator made points somewhere this module must not move."""
    found = []
    for name in rec.adopt_move:
        st = _lstat(source / name)
        if st is None:
            continue
        if not stat.S_ISREG(st.st_mode):
            raise store.StoreError(
                said(
                    f"{name}: the default login's entry is not a regular file",
                    "errorsAgents.accounts.defaultEntryNotFile",
                    name=str(name),
                )
            )
        found.append(name)
    return found


def _move_entries(rec: agent_accounts.Recipe, source: Path, target: Path) -> list[str]:
    """Move every ``adopt_move`` entry still in ``source`` to ``target``; the names moved by THIS
    call. An entry already moved (only in ``target``) is skipped; one in both refuses."""
    moved = []
    for name in rec.adopt_move:
        src, dst = source / name, target / name
        src_st, dst_st = _lstat(src), _lstat(dst)
        if src_st is None:
            continue  # moved by an earlier run, or never there
        if dst_st is not None:
            raise store.StoreError(
                said(
                    f"{name}: a login is in both the default home and the adopted account; keep "
                    "one and sign the other out before finishing",
                    "errorsAgents.accounts.loginInBoth",
                    name=str(name),
                )
            )
        if not stat.S_ISREG(src_st.st_mode):
            raise store.StoreError(
                said(
                    f"{name}: the default login's entry is not a regular file",
                    "errorsAgents.accounts.defaultEntryNotFile",
                    name=str(name),
                )
            )
        try:
            os.rename(src, dst)
        except OSError as exc:
            if exc.errno == errno.EXDEV:
                raise store.StoreError(
                    said(
                        "the accounts directory is on another filesystem than the default home",
                        "errorsAgents.accounts.otherFilesystem",
                    )
                ) from None
            raise store.StoreError(
                said(
                    f"{name}: cannot be moved ({exc.strerror})",
                    "errorsAgents.accounts.cannotMove",
                    name=str(name),
                    strerror=str(exc.strerror),
                )
            ) from None
        _sync_dir(target)
        _sync_dir(source)
        moved.append(name)
        _step(f"moved:{name}")
    return moved


def _move_back(names: list[str], source: Path, target: Path) -> None:
    """Undo this call's moves: each entry back where it was, where nothing has taken its place."""
    for name in reversed(names):
        src, dst = source / name, target / name
        if _lstat(src) is None and _lstat(dst) is not None:
            try:
                os.rename(dst, src)
            except OSError as exc:
                raise store.StoreError(
                    said(
                        f"{name}: the move could not be undone ({exc.strerror}); finish "
                        "adopting once "
                        "nothing runs on the default login",
                        "errorsAgents.accounts.moveNotUndone",
                        name=str(name),
                        strerror=str(exc.strerror),
                    )
                ) from None
            _sync_dir(source)
            _sync_dir(target)


def _left_in_account(rec: agent_accounts.Recipe, engine: str, account_id: str) -> bool:
    target = agent_accounts.home(engine, account_id)
    return any(_lstat(target / n) is not None for n in rec.adopt_move) or agent_tokens.stored(
        engine, account_id
    )


# --- the listing's question and the adoption -----------------------------------------------------


def availability(prov, rec: agent_accounts.Recipe, pool: dict) -> dict:
    """Whether the default login can be adopted now, for the Accounts section: ``{"available",
    "reason"}``. Metadata only (``lstat`` of the entries, the token's presence); the process fence
    runs at adoption, not on every listing."""
    if not rec.adopt_move:
        return {"available": False, "reason": "this agent's login cannot be adopted"}
    if pool.get("adopting"):
        return {"available": True, "reason": None}  # finishing is always offered
    if store.legacy_of(pool) is not None:
        return {"available": False, "reason": "the default login was adopted"}
    if len(pool.get("accounts", [])) >= store.MAX_ACCOUNTS:
        full = f"an agent holds at most {store.MAX_ACCOUNTS} accounts"
        return {"available": False, "reason": full}
    try:
        present = _signed_in_entries(rec, agent_accounts.default_home(rec))
    except store.StoreError as exc:
        return {"available": False, "reason": str(exc)}
    if not present and not agent_tokens.stored(prov.engine_id, store.DEFAULT):
        return {"available": False, "reason": "the default login is not signed in"}
    return {"available": True, "reason": None}


def adopt(prov, label: object) -> dict:
    """Adopt the default login into a new account labelled ``label``; the account (``id``,
    ``label``, ``created_at``). With an unfinished adoption in the journal, finishes that one
    (its own label; ``label`` is not used). Raises `agent_account_store.StoreError` with a
    label-only reason on every refusal. Blocking file I/O: call it off the event loop."""
    rec = store._recipe_for(prov)
    if not rec.adopt_move:
        raise store.StoreError(
            said("this agent's login cannot be adopted", "errorsAgents.accounts.loginNotAdoptable")
        )
    engine = prov.engine_id
    try:
        agent_accounts.ensure_root()
    except agent_accounts.AccountError as exc:
        raise store.StoreError(error_text.of(exc)) from None
    source = agent_accounts.default_home(rec)
    try:
        with json_write_lock(store._path()):
            return _adopt_locked(prov, rec, engine, source, label)
    except OSError as exc:
        raise store.StoreError(
            said("the account store cannot be written", "errorsAgents.accounts.storeUnwritable")
        ) from exc


def _adopt_locked(prov, rec, engine: str, source: Path, label: object) -> dict:
    try:
        doc = store._read()
    except store.AccountRefused as exc:
        raise store.StoreError(exc.detail) from None
    store._migrate(doc)
    pool = store._pool(doc, engine)
    journal = pool.get("adopting")
    fresh = journal is None
    if fresh:
        clean = store._label(label)
        if store.legacy_of(pool) is not None:
            raise store.StoreError(
                said(
                    "the default login was already adopted", "errorsAgents.accounts.alreadyAdopted"
                )
            )
        if len(pool["accounts"]) >= store.MAX_ACCOUNTS:
            raise store.StoreError(
                said(
                    f"an agent holds at most {store.MAX_ACCOUNTS} accounts",
                    "errorsAgents.accounts.tooMany",
                    maxAccounts=str(store.MAX_ACCOUNTS),
                )
            )
        if any(a["label"].casefold() == clean.casefold() for a in pool["accounts"]):
            raise store.StoreError(
                said("another account already has that label", "errorsAgents.accounts.labelTaken")
            )
        present = _signed_in_entries(rec, source)
        if not present and not agent_tokens.stored(engine, store.DEFAULT):
            raise store.StoreError(
                said(
                    "the default login is not signed in", "errorsAgents.accounts.defaultNotSignedIn"
                )
            )
        try:
            same = os.stat(source).st_dev == os.stat(agent_accounts.root()).st_dev
        except OSError:
            same = False
        if present and not same:
            raise store.StoreError(
                said(
                    "the accounts directory is on another filesystem than the default home",
                    "errorsAgents.accounts.otherFilesystem",
                )
            )
        _fence(prov, rec)
        account_id = "a-" + secrets.token_hex(4)
        home = agent_accounts.home(engine, account_id)
        if account_id in {a["id"] for a in pool["accounts"]} or os.path.lexists(home):
            raise store.StoreError(
                said("try again", "errorsAgents.accounts.tryAgain")
            )  # an existing home is never adopted
        try:
            agent_accounts.build(rec, home, source)
        except agent_accounts.AccountError as exc:
            raise store.StoreError(error_text.of(exc)) from None
        # The new home, its links and its entries up to the accounts directory are durable
        # before the intent that names them is.
        for directory in (home, home.parent, home.parent.parent):
            _sync_dir(directory)
        for name in rec.adopt_move:
            if _lstat(home / name) is not None:
                raise store.StoreError(
                    said(
                        f"{name}: already exists in the new account's home",
                        "errorsAgents.accounts.existsInNewHome",
                        name=str(name),
                    )
                )
        journal = {"id": account_id, "label": clean, "at": round(time.time())}
        pool["adopting"] = journal
        store._write(doc)  # the intent is durable before anything moves
        _step("journal")
    else:
        if len(pool["accounts"]) >= store.MAX_ACCOUNTS:  # filled up while the journal stood
            raise store.StoreError(
                said(
                    f"an agent holds at most {store.MAX_ACCOUNTS} accounts: remove one, then "
                    "finish",
                    "errorsAgents.accounts.tooManyFinish",
                    maxAccounts=str(store.MAX_ACCOUNTS),
                )
            )
        _fence(prov, rec)
    account_id = journal["id"]
    home = agent_accounts.home(engine, account_id)

    def give_up(confirmed: bool) -> None:
        """Forget the intent, only once the default login is verifiably as it was: every undo
        this run attempted succeeded (``confirmed``), nothing of the login is left in the account,
        and the directories holding the entries and both token files sync. Anything less keeps
        the journal, so legacy sessions stay fenced until Finish completes (Hermes on #2524:
        never decide completion from file absence alone)."""
        if not confirmed or _left_in_account(rec, engine, account_id):
            return
        try:
            for directory in (source, home, home.parent):
                _sync_dir(directory)
        except store.StoreError:
            return
        del pool["adopting"]
        store._write(doc)

    try:
        moved = _move_entries(rec, source, home)
    except store.StoreError:
        give_up(True)
        raise
    try:
        token_moved = agent_tokens.move(engine, store.DEFAULT, account_id)
    except agent_accounts.AccountError as exc:
        undone = True
        try:
            _move_back(moved, source, home)
        except store.StoreError:
            undone = False
        give_up(undone)
        raise store.StoreError(error_text.of(exc)) from None
    _step("token")
    try:
        _fence(prov, rec)
    except store.StoreError as fenced:
        # A process started on the default login while the login moved, and may have read it
        # before it left. Put everything this call moved back, so that process keeps the only copy.
        # The intent goes only if every undo succeeded and is durable (`give_up`): a rollback that
        # fails, or an earlier call's move, keeps it, and Finish completes later.
        error, undone = fenced, True
        try:
            _move_back(moved, source, home)
        except store.StoreError as exc:
            error, undone = exc, False
        if token_moved:
            try:
                agent_tokens.move(engine, account_id, store.DEFAULT)
            except agent_accounts.AccountError:
                undone = False  # unconfirmed: the journal stands and Finish completes it
        give_up(undone)
        raise error from None
    # A writer that read the login before the move, wrote a refreshed one into the default home
    # after it and exited between the two scans: the moved copy may be stale. Two holders now;
    # which one to keep is the operator's call, so the journal stands.
    back = [n for n in rec.adopt_move if _lstat(source / n) is not None]
    if back:
        raise store.StoreError(
            said(
                f"{back[0]}: a login was written into the default home while it moved; keep one "
                "and sign the other out before finishing",
                "errorsAgents.accounts.loginWrittenMeanwhile",
                name=str(back[0]),
            )
        )
    # The barrier again, unconditionally, on every run that is about to commit: a Finish finds
    # earlier moves already done (an absent source, a removed default token) and does no rename or
    # unlink of its own, so without this it would commit while an earlier run's failed sync was
    # never confirmed (Hermes on #2524). Both token files live in the engine directory, the
    # account home's parent.
    for directory in (source, home, home.parent):
        _sync_dir(directory)
    _step("commit")
    acc = {
        "id": account_id,
        "label": journal["label"],
        "created_at": round(time.time()),
        "adopted": True,
    }
    pool["accounts"].append(acc)
    pool["legacy"] = account_id
    if store.pick_of(pool) is None:
        pool["new_sessions"] = account_id
    del pool["adopting"]
    store._write(doc)
    return {k: acc[k] for k in ("id", "label", "created_at")}
