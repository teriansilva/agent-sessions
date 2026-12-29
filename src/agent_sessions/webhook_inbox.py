"""The webhook inbox (#2481): a verified delivery is on disk before its sender gets a 2xx, and stays
until everything it started is settled.

Read `docs/invariants/webhook-recovery.md` before changing anything here.

`routes/hooks.py` writes one entry per verified delivery that some automation listens for, answers
202 and hands it to each of them (`webhook_actions.handle`). Event-driven: at once, at startup and
at the scheduler's ticks for what a crash, a locked store or an automation that kept changing left
undecided (`drain`). Nothing asks the forge. Deciding twice is safe: the claim in `automations.db`
is unique.

* **Files, not SQLite**: a locked `automations.db` must not lose a delivery. Each entry is written
  to a temp file, fsynced, renamed into place and the directory fsynced, all before the 202.
* **Sealed** with the store key (`template_secrets.seal_bytes`), bound to its entry id and webhook;
  ``0600`` in a ``0700`` directory. No route reads it.
* **Bound at acceptance**: the entry names the automations it was for. No other ever acts on it;
  each decides under its own configuration and consent as they are when it decides.
* **Kept while it is owed.** Decided by all of them and still needed by a run that is not settled,
  it becomes ``.held``: if the operator changes what decides it, it is decided again from this body
  (`automations_store._redecide`). Nothing needs it any more → it is removed.
* **Bounded** by `ENTRIES_MAX` and `BYTES_MAX` (else the sender is refused), and per drain by
  `DRAIN_MAX` entries and `DRAIN_BUDGET_S`. Age removes nothing: an entry undecided for
  `TELL_AGE_S` rings once.
* **No silent loss**: an entry that can't be opened is cut down to a marker (webhook id, time,
  reason; never a value) until its note and its one bell row are written.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path

from . import automations_store as store
from . import runs_text, template_secrets, webhooks
from .error_text import said

log = logging.getLogger("agent_sessions.webhook_inbox")

ENTRIES_MAX = 2000
BYTES_MAX = 256 * 1024 * 1024
#: An entry undecided for this long is told (once). It stays, and is tried again.
TELL_AGE_S = 3600.0
DRAIN_MAX = 50
DRAIN_BUDGET_S = 5.0
#: An entry younger than this may still be being decided by the process that accepted it.
SETTLE_S = 30.0

UNDECIDED = "it can't be decided (the store is busy, or the automation keeps changing)"
UNREADABLE = runs_text.sentence(
    "runs.webhook.unreadable", "its saved copy can't be read (the key or the file changed)"
)

#: ``<received ms, 15 digits>-<32 hex>-<webhook id>.(entry|held|lost)``
_NAME_RE = re.compile(
    r"\A(?P<ms>[0-9]{15})-(?P<id>[0-9a-f]{32})-(?P<wid>[a-z0-9]{1,64})\.(?P<kind>entry|held|lost)\Z"
)

_lock = threading.Lock()
#: Entries this process is deciding right now.
_active: set[str] = set()
#: Where the next pass of `drain` goes on: entries (and decisions owed) that can't be decided never
#: hold back the ones behind them, however many passes it takes.
_after = ""
_after_again: tuple[str, str] = ("", "")


class InboxFull(RuntimeError):
    """The delivery can't be kept. The sender is told (503), and nothing was acknowledged."""


def root() -> Path:
    raw = os.environ.get("AGENT_SESSIONS_WEBHOOK_INBOX")
    return Path(raw) if raw else Path.home() / ".config" / "agent-sessions" / "webhook-inbox"


def _aad(entry: str, wid: str) -> str:
    return f"webhook-inbox:v1:{entry}:{wid}"


def _entries(d: Path) -> list[os.DirEntry]:
    try:
        with os.scandir(d) as it:
            return sorted((e for e in it if _NAME_RE.match(e.name)), key=lambda e: e.name)
    except FileNotFoundError:
        return []


def _write(d: Path, name: str, data: bytes) -> None:
    tmp = d / f".{name}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, d / name)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    _sync_dir(d)


def _sync_dir(d: Path) -> None:
    dfd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def put(wid: str, body: bytes, event: str, targets: list[str], *, now: float | None = None) -> str:
    """Keep one verified delivery for ``targets`` (automation ids). Returns
    the entry's name, which this process now owns (`done` / `release`). Raises `InboxFull`."""
    ts = time.time() if now is None else now
    d = root()
    try:
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
        entry = uuid.uuid4().hex
        data = template_secrets.seal_bytes(
            _aad(entry, wid),
            json.dumps(
                {
                    "v": 1,
                    "received_at": ts,
                    "event": event,
                    "targets": targets,
                    "body": base64.b64encode(body).decode("ascii"),
                }
            ).encode(),
        )
        name = f"{int(ts * 1000):015d}-{entry}-{wid}.entry"
        with _lock:
            held = _entries(d)
            size = 0
            for e in held:
                with contextlib.suppress(OSError):  # decided and removed meanwhile
                    size += e.stat().st_size
            if len(held) >= ENTRIES_MAX or size + len(data) > BYTES_MAX:
                raise InboxFull(said("the webhook inbox is full", "errorsAutomations.inbox.full"))
            _active.add(name)
            try:
                _write(d, name, data)
            except BaseException:
                _active.discard(name)
                raise
        return name
    except InboxFull:
        raise
    except (OSError, ValueError, template_secrets.SecretKeyUnavailable) as e:
        raise InboxFull(
            said(
                f"the webhook inbox can't be written ({type(e).__name__})",
                "errorsAutomations.inbox.notWritten",
                error=str(type(e).__name__),
            )
        ) from e


def base(name: str) -> str:
    """An entry's identity, whatever its state: what a run's ``delivery`` holds."""
    return name.rsplit(".", 1)[0]


def decided(name: str) -> None:
    """Every target decided: kept (``.held``) while a run still needs it, else gone."""
    d = root()
    keep = base(name) in store.live_deliveries()
    with contextlib.suppress(FileNotFoundError):
        if keep:
            os.replace(d / name, d / f"{base(name)}.held")
        else:
            os.unlink(d / name)
    _active.discard(name)


def release(name: str) -> None:
    """Not decided yet: left for `drain`."""
    _active.discard(name)


def waiting(wid: str, *, before: float) -> bool:
    """Whether a delivery of webhook ``wid`` received before ``before`` is still undecided."""
    for e in _entries(root()):
        m = _NAME_RE.match(e.name)
        if m and m["wid"] == wid and m["kind"] == "entry" and int(m["ms"]) / 1000 <= before:
            return True
    return False


def _open(d: Path, name: str, m: re.Match) -> dict | None:
    """The entry's contents, or None when it can't be opened for good."""
    blob = template_secrets.open_bytes(_aad(m["id"], m["wid"]), (d / name).read_bytes())
    if blob is None:
        return None
    try:
        doc = json.loads(blob)
        body = base64.b64decode(doc["body"], validate=True)
        targets = [str(k) for k in list(doc["targets"])]
        return {
            "received_at": float(doc["received_at"]),
            "event": str(doc["event"]),
            "targets": targets,
            "body": body,
        }
    except (KeyError, TypeError, ValueError):
        return None


def _mark_lost(d: Path, name: str, why: str) -> str:
    """Cut an entry down to a marker: no value survives, and the loss is still reported."""
    lost = f"{base(name)}.lost"
    _write(d, lost, json.dumps({"why": why}).encode())
    with contextlib.suppress(FileNotFoundError):
        os.unlink(d / name)
    return lost


def _report(d: Path, name: str, m: re.Match, notify) -> bool:
    """Write a marker's note and bell row, then drop it. False: the store can't take it yet."""
    try:
        why = str(json.loads((d / name).read_bytes()).get("why") or UNREADABLE)
    except (OSError, ValueError, AttributeError):
        why = UNREADABLE
    try:
        note = runs_text.said_with(f"a delivery was lost: {why}", "runs.webhook.lost", "why", why)
        webhooks.note_delivery(m["wid"], "delivery", note)
        notify(m["wid"], m["id"], why, True)
    except Exception:  # noqa: BLE001 — reported on a later pass
        log.debug("webhook inbox: %s not reported yet", m["id"], exc_info=True)
        return False
    with contextlib.suppress(FileNotFoundError):
        os.unlink(d / name)
    return True


async def drain(handle, *, registry, notify, now: float | None = None) -> dict:
    """Decide what is left, within the bounds, each pass going on where the last one stopped; decide
    again what the operator's change calls for; drop what nothing needs. Owner-only (the caller
    checks). ``handle`` is `webhook_actions.handle`; ``notify(wid, entry, why, lost)`` rings once
    per entry."""
    global _after
    ts = time.time() if now is None else now
    d = root()
    stats = {"decided": 0, "left": 0, "lost": 0, "again": 0, "dropped": 0}
    t0 = time.monotonic()
    all_entries = await asyncio.to_thread(_entries, d)
    todo = _rotated([e.name for e in all_entries if not e.name.endswith(".held")], _after)
    for n, name in enumerate(todo):
        if n >= DRAIN_MAX or (n and time.monotonic() - t0 > DRAIN_BUDGET_S):
            break
        _after = name  # before it is tried: a slow or failing one is behind the next pass
        m = _NAME_RE.match(name)
        if m["kind"] == "lost":
            stats["lost"] += await asyncio.to_thread(_report, d, name, m, notify)
            continue
        if name in _active or ts - int(m["ms"]) / 1000 < SETTLE_S:
            continue
        _active.add(name)
        try:
            try:
                doc = await asyncio.to_thread(_open, d, name, m)
            except FileNotFoundError:
                continue
            except OSError:
                stats["left"] += 1
                continue
            if doc is None:
                lost = await asyncio.to_thread(_mark_lost, d, name, UNREADABLE)
                lm = _NAME_RE.match(lost)
                stats["lost"] += await asyncio.to_thread(_report, d, lost, lm, notify)
                continue
            ok = True
            for aid in doc["targets"]:
                ok &= await _hand(handle, doc, aid, m["wid"], name, registry)
            if ok:
                await asyncio.to_thread(decided, name)
                stats["decided"] += 1
                continue
            stats["left"] += 1
            if ts - doc["received_at"] >= TELL_AGE_S:
                with contextlib.suppress(Exception):  # told again on a later pass
                    await asyncio.to_thread(notify, m["wid"], m["id"], UNDECIDED, False)
        finally:
            _active.discard(name)
    stats["again"] = await _redecide(handle, d, registry, notify)
    stats["dropped"] = await asyncio.to_thread(_drop_settled, d, all_entries)
    return stats


def _rotated(items: list, after) -> list:
    """``items`` (sorted) starting behind ``after``, wrapping round."""
    i = next((k for k, x in enumerate(items) if x > after), 0)
    return items[i:] + items[:i]


async def _hand(handle, doc: dict, aid: str, wid: str, name: str, registry) -> bool:
    return await handle(
        aid,
        doc["body"],
        {"x-forgejo-event": doc["event"]},
        registry=registry,
        source=wid,
        received_at=doc["received_at"],
        entry=base(name),
    )


async def _redecide(handle, d: Path, registry, notify) -> int:
    """Events whose automation changed since: decided again under it as it is now."""
    global _after_again
    n = 0
    t0 = time.monotonic()
    owed = _rotated(await asyncio.to_thread(store.to_redecide), _after_again)
    for k, (delivery, aid) in enumerate(owed):
        if k >= DRAIN_MAX or (k and time.monotonic() - t0 > DRAIN_BUDGET_S):
            break
        _after_again = (delivery, aid)
        doc, m = None, None
        for kind in ("held", "entry"):
            m = _NAME_RE.match(f"{delivery}.{kind}")
            if m is None:
                break
            try:
                doc = await asyncio.to_thread(_open, d, m.string, m)
                break
            except FileNotFoundError:
                continue
        if doc is None:
            if m is not None:
                await asyncio.to_thread(notify, m["wid"], m["id"], UNREADABLE, True)
        elif not await _hand(handle, doc, aid, m["wid"], m.string, registry):
            continue
        await asyncio.to_thread(store.redecided, delivery, aid)
        n += 1
    return n


def _drop_settled(d: Path, entries: list[os.DirEntry]) -> int:
    for tmp in d.glob(".*.tmp"):  # a write the app died in: never acknowledged
        with contextlib.suppress(OSError):
            if time.time() - tmp.stat().st_mtime > TELL_AGE_S:
                tmp.unlink()
    held = [e.name for e in entries if e.name.endswith(".held")]
    if not held:
        return 0
    live = store.live_deliveries()
    n = 0
    for name in held:
        if base(name) not in live:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(d / name)
                n += 1
    return n
