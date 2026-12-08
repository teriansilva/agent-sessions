"""Long-lived agent login tokens, sealed at rest (#2515).

Claude Code keeps a subscription login as a refresh token that rotates on every refresh. When many
processes share one login, which BattleLab does by design (dozens of sessions per account, some
alive for weeks), a refresh can lose a race. The CLI then blanks the stored login and every
session on it fails with "OAuth session expired and could not be refreshed"
(anthropics/claude-code#54443, closed by the vendor as not planned). Signing in again only lasts
until the next race, about a day.

The vendor's own answer for unattended use is a long-lived token (``claude setup-token``, valid
for a year, never refreshed), handed to the CLI in an environment variable. A recipe that names
one (``token_login`` / ``token_env`` in ``kinds.ACCOUNT_RECIPES``) makes BattleLab's sign-in mint
that token instead of a refreshing login (`agent_account_signin`). This module keeps it:

* **One sealed file per login**: ``<accounts dir>/<engine>/<account>.token``, beside the
  account's home and never inside it (`agent_accounts` never opens a file in a home), or
  ``default.token`` for the agent's default login. 0600, written atomically. Sealed with the store
  key (`template_secrets.seal_bytes`, AES-GCM) and bound to ``agent-token:<engine>:<account>``, so
  a file moved to another login does not open.
* **Undecryptable reads as absent.** A missing key, another key or a tampered file is "not
  stored": the launch runs as it did before tokens existed, and the operator signs in again.
* **The value goes to exactly one place**: the environment of a process launched on that login
  (`agent_accounts.launch_env`, `default_env`). Never a response, a log, a worker config (the
  worker is given the file's path and opens it itself) or the browser (the sign-in stream is cut
  before the vendor prints it).

The operator decided on storing it, reversing #1820's "BattleLab never stores a login"
(2026-12-07, #2515).
"""

from __future__ import annotations

import contextlib
import os
import re
from pathlib import Path

from . import agent_accounts, template_secrets

DEFAULT = "default"
#: The vendor's token shape. A sanity bound on what the sign-in capture accepts, never a parser of
#: anything else: ``sk-ant-oat01-`` and at least 40 more characters of its alphabet.
TOKEN_RE = re.compile(r"sk-ant-oat01-[A-Za-z0-9_\-]{40,400}")
_MAX_FILE = 4096


def _aad(engine: str, account_id: str) -> str:
    return f"agent-token:{engine}:{account_id}"


def _segment(value: object, what: str) -> str:
    """One path segment, by the rule `agent_accounts.home` applies; ``default`` too."""
    if value == DEFAULT:
        return value
    return agent_accounts._segment(value, what)


def path(engine: str, account_id: str) -> Path:
    """Where this login's token is kept. Pure: nothing is created or checked."""
    _segment(engine, "agent id")
    _segment(account_id, "account id")
    return agent_accounts.root() / engine / f"{account_id}.token"


def _identity(token_file: Path) -> tuple[str, str] | None:
    """(engine, account) a token file stands for, from its own path; None for any other path."""
    if token_file.suffix != ".token" or not token_file.is_absolute():
        return None
    engine, account_id = token_file.parent.name, token_file.stem
    try:
        if path(engine, account_id) != token_file:
            return None
    except agent_accounts.AccountError:
        return None
    return engine, account_id


def valid(token: object) -> bool:
    return isinstance(token, str) and TOKEN_RE.fullmatch(token) is not None


def save(engine: str, account_id: str, token: str) -> None:
    """Seal and keep ``token`` for this login, replacing any earlier one. Raises
    `agent_accounts.AccountError` (no path, no value in the message) when it cannot be kept."""
    if not valid(token):
        raise agent_accounts.AccountError("the sign-in did not produce a token")
    target = path(engine, account_id)
    try:
        sealed = template_secrets.seal_bytes(_aad(engine, account_id), token.encode("ascii"))
    except template_secrets.SecretKeyUnavailable as exc:
        raise agent_accounts.AccountError(f"the token cannot be sealed ({exc})") from None
    top = agent_accounts.ensure_root()
    engine_dir = top / engine
    try:
        os.mkdir(engine_dir, 0o700)
    except FileExistsError:
        pass
    except OSError as exc:
        raise agent_accounts.AccountError(f"{engine}: cannot be created ({exc.strerror})") from None
    tmp = target.with_name(f".{target.name}.{os.getpid()}.{os.urandom(6).hex()}.tmp")
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
        fd = os.open(tmp, flags, 0o600)
        try:
            view = memoryview(sealed)
            while view:
                view = view[os.write(fd, view) :]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, target)
    except OSError as exc:
        raise agent_accounts.AccountError(f"the token cannot be kept ({exc.strerror})") from None
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)


def load_file(token_file: Path | str | None) -> str | None:
    """The token kept in ``token_file``, or None: no file, not a token file, unreadable, sealed
    under another key or for another login. Never raises."""
    if token_file is None:
        return None
    token_file = Path(token_file)
    who = _identity(token_file)
    if who is None:
        return None
    try:
        fd = os.open(token_file, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return None
    try:
        blob = os.read(fd, _MAX_FILE + 1)
    except OSError:
        return None
    finally:
        os.close(fd)
    if len(blob) > _MAX_FILE:
        return None
    data = template_secrets.open_bytes(_aad(*who), blob)
    if data is None:
        return None
    try:
        token = data.decode("ascii")
    except UnicodeDecodeError:
        return None
    return token if valid(token) else None


def load(engine: str, account_id: str) -> str | None:
    try:
        return load_file(path(engine, account_id))
    except agent_accounts.AccountError:
        return None


def stored(engine: str, account_id: str) -> bool:
    return load(engine, account_id) is not None


def remove(engine: str, account_id: str) -> None:
    """Forget this login's token (its account was removed). Never raises."""
    with contextlib.suppress(OSError, agent_accounts.AccountError):
        os.unlink(path(engine, account_id))


def default_token(prov) -> tuple[agent_accounts.Recipe, str] | None:
    """The agent's recipe and its DEFAULT login's stored long-lived token (#2515), or None (no
    token recipe, no token, unreadable). Never raises."""
    rec = agent_accounts.recipe(getattr(getattr(prov, "manifest", None), "accounts_kind", "none"))
    if rec is None or not rec.token_env:
        return None
    token = load(prov.engine_id, DEFAULT)
    return (rec, token) if token else None


def _sync_dir(path: Path) -> None:
    """Make an entry created or removed in ``path`` durable, or raise `AccountError`."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    except OSError as exc:
        raise agent_accounts.AccountError(f"the token cannot be kept ({exc.strerror})") from None
    try:
        os.fsync(fd)
    except OSError as exc:
        raise agent_accounts.AccountError(f"the token cannot be kept ({exc.strerror})") from None
    finally:
        os.close(fd)


def move(engine: str, source: str, target: str) -> bool:
    """Hand ``source``'s stored token to ``target`` (#2499: adopting the default login into an
    account, or putting it back when the adoption rolls back): re-sealed under ``target``'s own
    binding and kept DURABLY (the file and its directory entry), and only then ``source``'s file
    removed, that removal made durable, and its absence verified. Idempotent: run again after a
    crash between the steps, it finds the target kept and removes the source. A long-lived token
    is never refreshed, so the moment both files exist is no rotation hazard; the caller's journal
    fences it. True when ``source`` held a token. Strict, unlike `remove`: raises
    `agent_accounts.AccountError` when the target cannot be kept or the source cannot be removed
    (only an already-absent source is success), so the caller keeps its journal (Hermes on #2524).
    """
    token = load(engine, source)
    if token is None:
        return False
    kept = path(engine, target)
    if load(engine, target) != token:
        save(engine, target, token)
    _sync_dir(kept.parent)
    gone = path(engine, source)
    try:
        os.unlink(gone)
    except FileNotFoundError:
        pass
    except OSError as exc:
        raise agent_accounts.AccountError(
            f"the earlier token cannot be removed ({exc.strerror})"
        ) from None
    _sync_dir(gone.parent)
    if os.path.lexists(gone):
        raise agent_accounts.AccountError("the earlier token is still there")
    return True
