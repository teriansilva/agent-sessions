"""Which accounts an agent has, which one each session runs on (#1820 P1a).

`agent_accounts` builds and checks one account's home; this module is the record around it:

* **the pool** — per agent, an ordered list of accounts the operator added (id, label, when);
* **the new-session pick** — which account a NEW session of that agent starts on. There is no
  ``default`` pick (#2499): with no pick, a new session is refused until the operator picks or
  adds an account;
* **assignments** — which account each session was started on, so its every relaunch uses the
  same login;
* **the legacy binding** (#2499) — the account the default login was adopted into. Sessions
  recorded as ``default``, and sessions with no record, resolve through it.

The rules (docs/invariants/agent-accounts.md):

* **An agent whose manifest declares no account kind never reads this store**, and its launch
  environment is byte-identical to one before accounts existed (`for_launch` returns None first).
* **A session's account is fixed when it is created**: a new session's choice is recorded. A
  resume uses its assignment; a session recorded as ``default`` (before #2499) or with none
  predates accounts and ran on the default login: it stays there until that login is adopted, and
  then resolves to the adopted account through the legacy binding (the same login file, moved).
  Changing an existing session's account is a cross-account resume (#2588): offered only for an
  account kind whose real-CLI proof passed (`kinds.ACCOUNT_SWITCH`), by `switch_session`, and only
  by a caller that has proved the session idle (`native_runtime.switch`).
* **Doubt refuses, never falls back.** An assignment to an account that was removed, a home that
  `agent_accounts.problems` rejects, or a store that cannot be read refuses the launch. Starting
  such a session on another login would bill the wrong account and could lose its history.
* **Removing an account forgets the record only.** Its home stays on disk: nothing here deletes
  inside a home, and the operator may still want what the vendor stored there.
* **Labels only.** The store holds the operator's own label for an account, never anything the
  vendor's CLI wrote. Whether an account is signed in is asked of the CLI by its exit status
  (`signed_in`); nothing it prints is read.

Stored at ``<accounts dir>/state.json`` (0600, in the 0700 accounts directory). A pool without
a pick has no ``new_sessions`` key; a store written before #2499 that says ``default`` reads as no
pick, and its first rewrite keeps a one-time copy of the old document (`BACKUP`, labels and ids
only). The document stays version 1 and every #2499 field is additive, so an older build still
reads it (a missing pick is its ``default``).
"""

from __future__ import annotations

import json
import os
import secrets
import signal
import subprocess
import time
import unicodedata
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

from . import agent_accounts, agent_tokens, error_text
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said

VERSION = 1
#: The one-time copy of a store written before #2499, kept by its first rewrite.
BACKUP = "state.json.pre-2499"
#: The operator expects two or three; five bounds the probe load P2 adds per account (#1820).
MAX_ACCOUNTS = 5
LABEL_MAX = 40
DEFAULT = "default"
#: Why a new session of an agent with no pick does not start (#2499). Labels only.
NO_PICK = (
    "no account is picked for new sessions of this agent: pick or add one in Settings → Agents → "
    "Accounts"
)
#: Why a legacy session (recorded as ``default`` or never assigned) does not start while an
#: adoption of the default login is unfinished.
ADOPTING = "adopting the default login did not finish: finish it in Settings → Agents → Accounts"
#: How long `signed_in` waits for a vendor's status command.
STATUS_TIMEOUT_S = 20


class AccountRefused(RuntimeError):
    """This launch must not start. ``detail`` is shown to the operator: labels, never paths."""

    def __init__(self, detail: str):
        super().__init__(detail)
        self.detail = detail


class StoreError(ValueError):
    """A change the operator asked for was refused. The message is safe to show."""


@dataclass(frozen=True)
class Launch:
    """A launch on one account: what its process environment must say."""

    engine: str
    account_id: str
    label: str
    recipe: agent_accounts.Recipe
    home: Path

    @property
    def token_file(self) -> Path:
        """Where this login's long-lived token is kept (#2515), stored or not."""
        return agent_tokens.path(self.engine, self.account_id)

    @property
    def is_default(self) -> bool:
        """The agent's default login (only a sign-in or a status check names it): its home is the
        vendor's own, which a launch never names in the home variable."""
        return self.account_id == DEFAULT

    def apply(self, env: dict[str, str]) -> None:
        """Edit ``env`` in place: the account's home set, outranking credentials removed, and its
        stored long-lived token (#2515) handed over."""
        fresh = agent_accounts.launch_env(
            self.recipe, self.home, env, agent_tokens.load_file(self.token_file)
        )
        env.clear()
        env.update(fresh)


def apply_login(prov, account: Launch | None, env: dict[str, str]) -> None:
    """Edit a launch's ``env`` for the login it runs on: an account's home and token, or, on the
    default login (``account`` None), the default login's stored long-lived token if there is one,
    with the credentials that would outrank it removed (#2515, `default_token_env`). With no
    token, nothing at all."""
    if account is not None:
        account.apply(env)
        return
    found = agent_tokens.default_token(prov)
    if found is not None:
        fresh = agent_accounts.default_token_env(found[0], env, found[1])
        env.clear()
        env.update(fresh)


def _path() -> Path:
    return agent_accounts.root() / "state.json"


def _empty() -> dict:
    return {"version": VERSION, "engines": {}, "assignments": {}}


def _valid(doc: object) -> bool:
    if not isinstance(doc, dict) or doc.get("version") != VERSION:
        return False
    engines, assignments = doc.get("engines"), doc.get("assignments")
    if not isinstance(engines, dict) or not isinstance(assignments, dict):
        return False
    for pool in engines.values():
        if not isinstance(pool, dict) or not isinstance(pool.get("accounts"), list):
            return False
        if not isinstance(pool.get("new_sessions", DEFAULT), str):
            return False
        if not isinstance(pool.get("legacy", ""), str):
            return False
        journal = pool.get("adopting")
        if journal is not None and not (
            isinstance(journal, dict)
            and isinstance(journal.get("id"), str)
            and isinstance(journal.get("label"), str)
        ):
            return False
        for acc in pool["accounts"]:
            if not isinstance(acc, dict) or not isinstance(acc.get("id"), str):
                return False
            if not isinstance(acc.get("label"), str):
                return False
    return all(
        isinstance(row, dict) and isinstance(row.get("account"), str)
        for row in assignments.values()
    )


def _read() -> dict:
    """The stored document. Missing is empty; anything unreadable raises — callers refuse."""
    try:
        with _path().open(encoding="utf-8") as fh:
            doc = json.load(fh)
    except FileNotFoundError:
        return _empty()
    except (OSError, ValueError) as exc:
        raise AccountRefused(
            said("the account store cannot be read", "errorsAgents.accounts.storeUnreadable")
        ) from exc
    if not _valid(doc):
        raise AccountRefused(
            said("the account store cannot be read", "errorsAgents.accounts.storeUnreadable")
        )
    return doc


def _write(doc: dict) -> None:
    atomic_write_json(_path(), doc)


def _mutate(fn):
    """Read-modify-write under the store's lock. Every filesystem failure, taking the lock
    included, becomes a `StoreError` the caller turns into its own refusal (Hermes on #2122: an
    unwritable lock sidecar escaped as a raw `OSError`)."""
    try:
        agent_accounts.ensure_root()
    except agent_accounts.AccountError as exc:
        raise StoreError(error_text.of(exc)) from None
    try:
        with json_write_lock(_path()):
            try:
                doc = _read()
            except AccountRefused as exc:
                raise StoreError(exc.detail) from None
            _migrate(doc)
            out = fn(doc)
            _write(doc)
            return out
    except OSError as exc:
        raise StoreError(
            said("the account store cannot be written", "errorsAgents.accounts.storeUnwritable")
        ) from exc


def _migrate(doc: dict) -> None:
    """#2499: a pick of ``default`` becomes no pick. Before the first such rewrite the old document
    is copied once to `BACKUP` (0600, beside it): labels, ids and assignments, never a login."""
    stale = [p for p in doc["engines"].values() if p.get("new_sessions") == DEFAULT]
    if not stale:
        return
    backup = _path().with_name(BACKUP)
    if not os.path.lexists(backup):
        atomic_write_json(backup, json.loads(json.dumps(doc)))
    for p in stale:
        del p["new_sessions"]


def pick_of(pool: Mapping | None) -> str | None:
    """The account a new session of this pool starts on, or None: no pick, a pre-#2499 ``default``,
    or an account no longer in the pool."""
    if not pool:
        return None
    pick = pool.get("new_sessions")
    if not isinstance(pick, str) or pick == DEFAULT:
        return None
    return pick if any(a["id"] == pick for a in pool.get("accounts", [])) else None


def legacy_of(pool: Mapping | None) -> str | None:
    """The account the default login was adopted into (#2499), or None (not adopted)."""
    value = (pool or {}).get("legacy")
    return value if isinstance(value, str) and value else None


def _no_pick(engine: str) -> None:
    """A new session of ``engine`` while nothing is picked: refused (#2499), before anything is
    recorded. One function, so the test suite's conftest can keep the tests that are not about
    accounts on the pre-#2499 default login (it makes this return, and the launch then resolves
    like a legacy session); the account suites run it as it is."""
    raise AccountRefused(said(NO_PICK, "errorsAgents.accounts.noPick"))


def _pool(doc: dict, engine: str) -> dict:
    return doc["engines"].setdefault(engine, {"accounts": []})


def _label(value: object) -> str:
    if not isinstance(value, str):
        raise StoreError(said("a label is text", "errorsAgents.accounts.labelText"))
    label = " ".join(value.split())
    if not label or len(label) > LABEL_MAX:
        raise StoreError(
            said(
                f"a label is 1 to {LABEL_MAX} characters",
                "errorsAgents.accounts.labelLength",
                labelMax=LABEL_MAX,
            )
        )
    if any(unicodedata.category(ch).startswith("C") for ch in label):
        raise StoreError(
            said("a label holds no control characters", "errorsAgents.accounts.labelControl")
        )
    if label.casefold() == DEFAULT:
        raise StoreError(said("that label is reserved", "errorsAgents.accounts.labelReserved"))
    return label


def _find(pool: dict, account_id: str) -> dict:
    for acc in pool["accounts"]:
        if acc["id"] == account_id:
            return acc
    raise StoreError(said("no such account", "errorsAgents.accounts.noSuchAccount"))


# --- the pool ------------------------------------------------------------------------------------


def _recipe_for(prov) -> agent_accounts.Recipe:
    rec = agent_accounts.recipe(getattr(prov.manifest, "accounts_kind", "none"))
    if rec is None:
        raise StoreError(
            said("this agent does not hold several accounts", "errorsAgents.accounts.noAccounts")
        )
    return rec


def listing(prov) -> dict:
    """One agent's pool as the API shows it: labels, ids and health, never a path or a login."""
    rec = _recipe_for(prov)
    try:
        pool = _read()["engines"].get(prov.engine_id) or {"accounts": []}
    except AccountRefused as exc:
        return {"engine": prov.engine_id, "error": exc.detail, "accounts": []}
    from . import agent_account_adopt

    shared = agent_accounts.default_home(rec)
    rows = []
    for acc in pool["accounts"]:
        home = agent_accounts.home(prov.engine_id, acc["id"])
        rows.append(
            {
                "id": acc["id"],
                "label": acc["label"],
                "created_at": acc.get("created_at"),
                "problems": agent_accounts.problems(rec, home, shared),
                "token": agent_tokens.stored(prov.engine_id, acc["id"]),
                "adopted": bool(acc.get("adopted")),
            }
        )
    journal = pool.get("adopting")
    return {
        "engine": prov.engine_id,
        # #2499: an account id, or None (nothing picked: new sessions are refused).
        "new_sessions": pick_of(pool),
        "max_accounts": MAX_ACCOUNTS,
        "accounts": rows,
        # #2515: whether this agent's sign-in keeps a long-lived token. Boolean only.
        "token_signin": bool(rec.token_login),
        # #2499: the account the default login was adopted into, an unfinished adoption's label,
        # and whether the default login can be adopted now (with the reason when not).
        "legacy": legacy_of(pool),
        "adopting": {"label": journal["label"]} if journal else None,
        "adopt": agent_account_adopt.availability(prov, rec, pool),
    }


def usage_view(prov) -> dict | None:
    """What the usage sweep needs of one agent's pool (#2331): the recipe, the account new
    sessions start on, each account's id and label, and whether the default login is still asked
    (``default``: only until it is adopted, #2499). None for an agent without an account kind
    (before any read, as `for_launch`) or when the store cannot be read: the sweep then asks the
    default login only, exactly as before accounts existed. ``active`` is the pick; with none, the
    adopted account, and before any adoption the default login, which legacy sessions still run
    on."""
    rec = agent_accounts.recipe(getattr(prov.manifest, "accounts_kind", "none"))
    if rec is None:
        return None
    try:
        pool = _read()["engines"].get(prov.engine_id) or {}
    except AccountRefused:
        return None
    accounts = [{"id": a["id"], "label": a["label"]} for a in pool.get("accounts", [])]
    ids = {a["id"] for a in accounts}
    legacy = legacy_of(pool)
    active = pick_of(pool) or (legacy if legacy in ids else None) or DEFAULT
    return {"recipe": rec, "active": active, "accounts": accounts, "default": legacy is None}


def add(prov, label: object) -> dict:
    """Add an account and build its home. The home is built before the record is written, so a
    record never names a home that does not exist; a home left by a failed record is harmless
    (nothing launches with an unrecorded account) and is reused by nothing."""
    rec = _recipe_for(prov)
    clean = _label(label)
    engine = prov.engine_id

    def change(doc):
        pool = _pool(doc, engine)
        if len(pool["accounts"]) >= MAX_ACCOUNTS:
            raise StoreError(
                said(
                    f"an agent holds at most {MAX_ACCOUNTS} accounts",
                    "errorsAgents.accounts.tooMany",
                    maxAccounts=MAX_ACCOUNTS,
                )
            )
        if any(a["label"].casefold() == clean.casefold() for a in pool["accounts"]):
            raise StoreError(
                said("another account already has that label", "errorsAgents.accounts.labelTaken")
            )
        taken = {a["id"] for a in pool["accounts"]}
        account_id = "a-" + secrets.token_hex(4)
        if account_id in taken:
            raise StoreError(said("try again", "errorsAgents.accounts.tryAgain"))
        home = agent_accounts.home(engine, account_id)
        if os.path.lexists(home):
            raise StoreError(
                said("try again", "errorsAgents.accounts.tryAgain")
            )  # an id whose home already exists is never adopted
        try:
            agent_accounts.build(rec, home, agent_accounts.default_home(rec))
        except agent_accounts.AccountError as exc:
            raise StoreError(error_text.of(exc)) from None
        acc = {"id": account_id, "label": clean, "created_at": round(time.time())}
        pool["accounts"].append(acc)
        return dict(acc)

    return _mutate(change)


def rename(prov, account_id: str, label: object) -> None:
    _recipe_for(prov)
    clean = _label(label)

    def change(doc):
        pool = _pool(doc, prov.engine_id)
        acc = _find(pool, account_id)
        if any(
            a["label"].casefold() == clean.casefold() and a["id"] != account_id
            for a in pool["accounts"]
        ):
            raise StoreError(
                said("another account already has that label", "errorsAgents.accounts.labelTaken")
            )
        acc["label"] = clean

    _mutate(change)


def reorder(prov, order: object) -> None:
    _recipe_for(prov)

    def change(doc):
        pool = _pool(doc, prov.engine_id)
        ids = [a["id"] for a in pool["accounts"]]
        if (
            not isinstance(order, list)
            or not all(isinstance(i, str) for i in order)
            or len(order) != len(ids)
            or set(order) != set(ids)
        ):
            raise StoreError(
                said(
                    "the order must name every account once",
                    "errorsAgents.accounts.orderEveryAccount",
                )
            )
        by_id = {a["id"]: a for a in pool["accounts"]}
        pool["accounts"] = [by_id[i] for i in order]

    _mutate(change)


def remove(prov, account_id: str) -> None:
    """Forget an account. Its home stays on disk, and sessions assigned to it refuse to launch
    rather than start on another login, for good: `add` never adopts an existing home or id, so a
    re-added label is a new account those sessions never resolve to. A new-session pick of it is
    cleared: new sessions refuse until the operator picks again (#2499), never the default login.
    A legacy binding to it stays, so the default login's old sessions refuse too, rather than
    falling back to the default home or to a later login."""
    _recipe_for(prov)

    def change(doc):
        pool = _pool(doc, prov.engine_id)
        _find(pool, account_id)
        pool["accounts"] = [a for a in pool["accounts"] if a["id"] != account_id]
        if pool.get("new_sessions") == account_id:
            del pool["new_sessions"]

    _mutate(change)
    # Its sessions refuse for good, so its token can open nothing any more (#2515).
    agent_tokens.remove(prov.engine_id, account_id)


def set_new_sessions(prov, account_id: object) -> None:
    """Which account new sessions of this agent start on: an account in its pool. Never
    ``default`` (#2499): the default login is adopted into an account, not picked."""
    _recipe_for(prov)
    if not isinstance(account_id, str) or account_id == DEFAULT:
        raise StoreError(said("name an account", "errorsAgents.accounts.nameAccount"))

    def change(doc):
        pool = _pool(doc, prov.engine_id)
        _find(pool, account_id)
        pool["new_sessions"] = account_id

    _mutate(change)


def _held(doc: dict, keys: Iterable[str]) -> str | None:
    """The account recorded under the first of ``keys`` that has a row (``default`` included), or
    None when none has."""
    rows = doc["assignments"]
    return next((rows[k]["account"] for k in keys if k in rows), None)


def _resolve(doc: dict, engine: str, held: str | None) -> str | None:
    """The account a recorded (or unrecorded) session runs on: its own account, or, for a session
    recorded as ``default`` or never assigned, the account the default login was adopted into
    (#2499). None: the default login, which only such a legacy session still runs on, and only
    until it is adopted. Raises :class:`AccountRefused` for a legacy session while an adoption is
    unfinished: its login may already have left the default home."""
    if held is not None and held != DEFAULT:
        return held
    pool = doc["engines"].get(engine) or {}
    if pool.get("adopting"):
        raise AccountRefused(said(ADOPTING, "errorsAgents.accounts.adopting"))
    return legacy_of(pool)


def session_account(prov, key: str) -> dict:
    """Which login a session runs on, for its Sign-in button (#2515): ``{"account", "label"}``.
    ``default`` for the default login, which only a legacy session (recorded as ``default`` or
    never assigned) still runs on, and only until it is adopted (#2499); after that, the account
    it was adopted into. An account that was removed answers a `StoreError`: its sessions refuse,
    and no other login is the right one to sign in. Labels and ids only."""
    _recipe_for(prov)
    try:
        doc = _read()
    except AccountRefused as exc:
        raise StoreError(exc.detail) from None
    held = _held(doc, [key]) if isinstance(key, str) and 0 < len(key) <= 200 else None
    try:
        account_id = _resolve(doc, prov.engine_id, held)
    except AccountRefused as exc:
        raise StoreError(exc.detail) from None
    if account_id is None:
        return {"account": DEFAULT, "label": "default login"}
    pool = doc["engines"].get(prov.engine_id) or {"accounts": []}
    acc = next((a for a in pool["accounts"] if a["id"] == account_id), None)
    if acc is None:
        raise StoreError(
            said(
                "this session's account was removed", "errorsAgents.accounts.sessionAccountRemoved"
            )
        )
    return {"account": acc["id"], "label": acc["label"]}


# --- moving a session to another account (#2588) -------------------------------------------------


def switchable(prov) -> tuple[bool, str | None]:
    """Can a session of this agent move to another of its accounts? ``(True, None)`` only for an
    account kind whose cross-account resume was proved on the real CLI (`kinds.ACCOUNT_SWITCH`),
    else ``(False, reason)``. Reads nothing."""
    from .plugins import kinds

    kind = getattr(prov.manifest, "accounts_kind", "none")
    if agent_accounts.recipe(kind) is None:
        return False, said("this agent holds one login", "errorsAgents.accounts.oneLogin")
    if not kinds.ACCOUNT_SWITCH.get(kind, False):
        refusal = kinds.ACCOUNT_SWITCH_REFUSAL.get(kind)
        if refusal is None:
            return False, said("not offered for this agent", "errorsAgents.accounts.notOffered")
        return False, said(refusal, "errorsAgents.accounts.switchUnproved")
    return True, None


def _email(engine: str, account_id: str) -> str | None:
    """The email the usage sweep last heard the account's CLI report (#2331), or None. Read only."""
    try:
        from . import agent_usage

        rep = agent_usage.load()["reports"].get(agent_usage.account_key(engine, account_id))
        return agent_usage.clean_email(rep.get("email")) if isinstance(rep, dict) else None
    except Exception:  # noqa: BLE001 — a missing or unreadable usage store names no email
        return None


def switch_view(prov, keys: list[str], *, base_env: Mapping[str, str] | None = None) -> dict:
    """What a session runs on and which accounts it may move to (#2588): ``current`` (id, label,
    email; ``default`` for a legacy session still on the default login; None for a removed
    account) and ``options`` (every pool account, with ``usable`` and its first problem). Raises
    `StoreError` for an unreadable store or an unfinished adoption. Labels and ids only."""
    rec = _recipe_for(prov)
    engine = prov.engine_id
    try:
        doc = _read()
    except AccountRefused as exc:
        raise StoreError(exc.detail) from None
    keys = [k for k in dict.fromkeys(keys) if k]
    try:
        account_id = _resolve(doc, engine, _held(doc, keys))
    except AccountRefused as exc:
        raise StoreError(exc.detail) from None
    pool = doc["engines"].get(engine) or {"accounts": []}
    shared = agent_accounts.default_home(rec, base_env)
    options = []
    for acc in pool["accounts"]:
        found = agent_accounts.problems(rec, agent_accounts.home(engine, acc["id"]), shared)
        options.append(
            {
                "id": acc["id"],
                "label": acc["label"],
                "email": _email(engine, acc["id"]),
                "usable": not found,
                "problem": found[0] if found else None,
            }
        )
    if account_id is None:
        current = {"id": DEFAULT, "label": "default login", "email": _email(engine, DEFAULT)}
    else:
        current = next(
            ({k: o[k] for k in ("id", "label", "email")} for o in options if o["id"] == account_id),
            None,
        )
    return {"current": current, "options": options}


def target(prov, account_id: object, *, base_env: Mapping[str, str] | None = None) -> Launch:
    """The account a session would be moved to, as a launch would use it: in the pool, its home
    sound. Raises `StoreError` (labels only). Records nothing; synchronous file I/O."""
    rec = _recipe_for(prov)
    if not isinstance(account_id, str) or account_id == DEFAULT:
        raise StoreError(said("name an account", "errorsAgents.accounts.nameAccount"))
    try:
        doc = _read()
    except AccountRefused as exc:
        raise StoreError(exc.detail) from None
    try:
        return _usable(
            rec,
            prov.engine_id,
            account_id,
            doc,
            base_env,
            removed=said("that account was removed", "errorsAgents.accounts.accountRemoved"),
        )
    except AccountRefused as exc:
        raise StoreError(exc.detail) from None


_ANY = object()


def switch_session(
    prov,
    keys: list[str],
    account_id: str,
    *,
    expect: object = _ANY,
    base_env: Mapping[str, str] | None = None,
) -> dict:
    """Move a session to ``account_id`` (#2588): its assignment rewritten under EVERY key in
    ``keys`` (the session's identities, logical first), in one write under the store's lock, so
    every later launch of it, under any of its keys, resolves the new account. ``expect`` is the
    account the caller checked the session against (an id, or None for the default login): if the
    session's record moved meanwhile, nothing is written. Refused (`StoreError`, labels only) for
    an agent whose kind has no cross-account proof, an account not in the pool or whose home
    `problems()` rejects, an unfinished adoption, or an unwritable store. The caller must have
    proved the session idle: this only changes the record. The row keeps where it came from."""
    ok, why = switchable(prov)
    if not ok:
        raise StoreError(
            why or said("not offered for this agent", "errorsAgents.accounts.notOffered")
        )
    rec = _recipe_for(prov)
    engine = prov.engine_id
    keys = [k for k in dict.fromkeys(keys) if k]
    if not keys:
        raise StoreError(said("name the session", "errorsAgents.accounts.nameSession"))

    def change(doc):
        acc = _find(_pool(doc, engine), account_id) if account_id != DEFAULT else None
        if acc is None:
            raise StoreError(said("name an account", "errorsAgents.accounts.nameAccount"))
        home = agent_accounts.home(engine, account_id)
        found = agent_accounts.problems(rec, home, agent_accounts.default_home(rec, base_env))
        if found:
            raise StoreError(
                said(
                    f"account {acc['label']!r} cannot be used: {found[0]}",
                    "errorsAgents.accounts.accountUnusable",
                    label=repr(acc["label"]),
                    problem=found[0],
                )
            )
        try:
            now_on = _resolve(doc, engine, _held(doc, keys))
        except AccountRefused as exc:
            raise StoreError(exc.detail) from None
        if expect is not _ANY and now_on != expect:
            raise StoreError(
                said(
                    "this session's account changed meanwhile; look again",
                    "errorsAgents.accounts.sessionAccountChanged",
                )
            )
        at = round(time.time())
        for key in keys:
            doc["assignments"][key] = {
                "account": account_id,
                "at": at,
                "from": now_on if now_on is not None else DEFAULT,
            }
        return {"id": acc["id"], "label": acc["label"]}

    return _mutate(change)


# --- the launch ----------------------------------------------------------------------------------


def for_launch(
    prov,
    keys: list[str],
    *,
    new: bool,
    base_env: Mapping[str, str] | None = None,
) -> Launch | None:
    """The account this launch runs on, or None for the default login (a legacy session's, until
    that login is adopted, #2499).

    ``keys`` are the session's identities, logical first (``engine:native``, then the runtime key
    where it differs); a new session's choice is recorded under each, so a placeholder-keyed
    launch and its later resume under the adopted id both find it. A new session with no pick is
    refused (`NO_PICK`) and records nothing. Raises :class:`AccountRefused` when the session must
    not start. Synchronous file I/O: call it off the event loop.
    """
    rec = agent_accounts.recipe(getattr(prov.manifest, "accounts_kind", "none"))
    if rec is None:
        return None  # before any read: an agent without accounts is untouched
    engine = prov.engine_id
    keys = [k for k in dict.fromkeys(keys) if k]
    held = _record_new(engine, keys) if new else _held(_read(), keys)
    doc = _read()
    account_id = _resolve(doc, engine, held)
    if account_id is None:
        return None  # a legacy session on the default login, not adopted yet
    legacy = held is None or held == DEFAULT
    return _usable(
        rec,
        engine,
        account_id,
        doc,
        base_env,
        removed=(
            said(
                "this session's login was adopted into an account that was removed; start a new "
                "session",
                "errorsAgents.accounts.adoptedAccountRemoved",
            )
            if legacy
            else said(
                "this session's account was removed; start a new session",
                "errorsAgents.accounts.sessionAccountRemovedNew",
            )
        ),
    )


def for_new_session(prov, *, base_env: Mapping[str, str] | None = None) -> Launch | None:
    """The account a NEW session of this agent would start on, recording nothing: for a read
    that must see what that session's login will see, such as an API client's model list (asked
    of the source agent's CLI, `native_models`). None only before any read for an agent without an
    account kind (as `for_launch`). Raises :class:`AccountRefused` where a create would refuse: an
    unreadable store, no pick (#2499), a home `problems()` rejects. Synchronous file I/O."""
    rec = agent_accounts.recipe(getattr(prov.manifest, "accounts_kind", "none"))
    if rec is None:
        return None
    doc = _read()
    pick = pick_of(doc["engines"].get(prov.engine_id))
    if pick is None:
        _no_pick(prov.engine_id)
        return None
    return _usable(
        rec,
        prov.engine_id,
        pick,
        doc,
        base_env,
        removed=said(
            "the new-session account was removed; pick another in Settings",
            "errorsAgents.accounts.newSessionAccountRemoved",
        ),
    )


def _usable(
    rec: agent_accounts.Recipe,
    engine: str,
    account_id: str,
    doc: dict,
    base_env: Mapping[str, str] | None,
    *,
    removed: str,
) -> Launch:
    """``account_id`` as a launch may use it, or :class:`AccountRefused` (labels only)."""
    pool = doc["engines"].get(engine) or {"accounts": []}
    acc = next((a for a in pool["accounts"] if a["id"] == account_id), None)
    if acc is None:
        raise AccountRefused(removed)
    home = agent_accounts.home(engine, account_id)
    found = agent_accounts.problems(rec, home, agent_accounts.default_home(rec, base_env))
    if found:
        raise AccountRefused(
            said(
                f"account {acc['label']!r} cannot be used: {found[0]}",
                "errorsAgents.accounts.accountUnusable",
                label=repr(acc["label"]),
                problem=found[0],
            )
        )
    return Launch(engine=engine, account_id=account_id, label=acc["label"], recipe=rec, home=home)


def _record_new(engine: str, keys: list[str]) -> str:
    """Fix a new session's account: the agent's new-session pick, recorded under every key in
    the same write that reads the pick, so a pick changed concurrently cannot split the two.

    Every choice is recorded and kept. A session's account is fixed only if its choice is
    durable: a session relaunched before it wrote history must not take whatever the pick had
    become meanwhile (Hermes on #2048 and #2122). So nothing here deletes a row by age, and a
    launch whose choice cannot be recorded is refused rather than started unrecorded. A key that
    already has an assignment keeps it, ``default`` included (a session created on the default
    login before #2499, resolved like any legacy session). With no pick (#2499) nothing is
    recorded and the launch is refused (`NO_PICK`)."""
    held = _held(_read(), keys)
    if held is not None:
        return held  # a new session relaunched before it wrote history keeps its first account

    def change(doc):
        held = _held(doc, keys)
        if held is not None:
            return held
        pick = pick_of(doc["engines"].get(engine))
        if pick is None:
            _no_pick(engine)
            return None
        now = round(time.time())
        for key in keys:
            doc["assignments"][key] = {"account": pick, "at": now}
        return pick

    try:
        return _mutate(change)
    except StoreError as exc:
        raise AccountRefused(error_text.of(exc)) from None


def for_signin(prov, account_id: str) -> Launch:
    """The account a sign-in runs on: it must be in the pool and its home sound. ``default``
    (#2515) is the agent's default login, in the vendor's own home: only while legacy sessions
    still run on it, that is until it is adopted, and never during an unfinished adoption (a
    sign-in there would put a second login where the first may just have left, #2499)."""
    rec = _recipe_for(prov)
    if account_id == DEFAULT:
        try:
            pool = _read()["engines"].get(prov.engine_id) or {}
        except AccountRefused as exc:
            raise StoreError(exc.detail) from None
        if pool.get("adopting"):
            raise StoreError(said(ADOPTING, "errorsAgents.accounts.adopting"))
        if legacy_of(pool) is not None:
            raise StoreError(
                said(
                    "the default login was adopted into an account; sign in there",
                    "errorsAgents.accounts.adoptedSignInThere",
                )
            )
        return Launch(
            engine=prov.engine_id,
            account_id=DEFAULT,
            label="default login",
            recipe=rec,
            home=agent_accounts.default_home(rec),
        )
    try:
        pool = _read()["engines"].get(prov.engine_id) or {"accounts": []}
    except AccountRefused as exc:
        raise StoreError(exc.detail) from None
    acc = _find(pool, account_id)
    home = agent_accounts.home(prov.engine_id, account_id)
    found = agent_accounts.problems(rec, home, agent_accounts.default_home(rec))
    if found:
        raise StoreError(
            said(
                f"account {acc['label']!r} cannot be used: {found[0]}",
                "errorsAgents.accounts.accountUnusable",
                label=repr(acc["label"]),
                problem=found[0],
            )
        )
    return Launch(
        engine=prov.engine_id, account_id=account_id, label=acc["label"], recipe=rec, home=home
    )


# --- asking the CLI ------------------------------------------------------------------------------


def signed_in(prov, account_id: str) -> bool | None:
    """Ask the vendor's own status command, in the account's home, whether it is signed in.

    True on exit 0, False on exit 1 (both CLIs measured), None for anything else: a timeout, a
    missing binary, another code. Nothing it prints is read; its output goes nowhere. The process
    gets a minimal environment, never the app's, and its own process group, ended on timeout.
    """
    rec = _recipe_for(prov)
    if account_id == DEFAULT:
        home = agent_accounts.default_home(rec)
    else:
        home = agent_accounts.home(prov.engine_id, account_id)
        if agent_accounts.problems(rec, home, agent_accounts.default_home(rec)):
            return None
    try:
        binary = prov.entrypoint_path()
    except Exception:
        return None
    base = {
        "HOME": str(Path.home()),
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "LANG": "C.UTF-8",
    }
    token = agent_tokens.load(prov.engine_id, account_id)
    if account_id == DEFAULT:
        # The default login (#2515): its home variable only as the operator configured it (as its
        # sessions see it), never introduced; a stored token outranks nothing left behind.
        if os.environ.get(rec.home_env):
            base[rec.home_env] = os.environ[rec.home_env]
        env = agent_accounts.default_token_env(rec, base, token)
    else:
        env = agent_accounts.launch_env(rec, home, base, token)
    from .plugins.provider import forced_env

    try:
        env.update(forced_env(prov))  # the agent's own isolation, last, as at every spawn
    except Exception:
        return None
    try:
        proc = subprocess.Popen(  # noqa: S603 — literal argv from a reviewed recipe
            [binary, *rec.status],
            env=env,
            cwd=str(home),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError:
        return None
    try:
        code = proc.wait(timeout=STATUS_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        if proc.pid > 1:  # never killpg(1) (kill(-1)): a fake pid must not reach every process
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
        proc.wait()
        return None
    return {0: True, 1: False}.get(code)
