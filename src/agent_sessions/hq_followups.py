"""Follow-ups HQ leaves itself (#2792, epic #2494 P14; N1–N7 of #2494 comment 163551, approved by
the Commander in their own comment 164571).

When HQ tells the Commander it will look at something again, it leaves itself a follow-up: what,
why (HQ's own note), its next look and the projects it is about. At its next look, while HQ on
its own (#2726) is on, the P13 loop starts ONE self-started turn on it (`hq_initiative_turns`),
under the same switch, pause, safeguards and Authority block as a standing instruction.

**One document, `<ask store>/followups.json`** (0600, atomic replace under a sidecar lock), read
strictly: a document that exists and doesn't match the schema exactly reads as unknown
(``load`` returns None), so nothing fires and every write is refused (503). A save never replaces
what it could not read.

**Data, never settings (N3).** HQ writes follow-ups through its own tools (`ask_followups`); no
function here writes the switch, the pause, a standing instruction or the Authority block. The
Commander cancels one through ``DELETE /api/hq/followups/{id}``.

**Bounded by the server.** At most :data:`OPEN_MAX` open follow-ups, a title of
:data:`TITLE_MAX` and a note of :data:`WHY_MAX` characters, a next look within
:data:`AHEAD_MAX_S`; closed rows are kept :data:`RETAIN_S`, then removed. ``why`` passes
``ask_store.shown_text`` (known secrets redacted).

**At most one launch per look.** :func:`claim` records ``{due, revision, at}`` on the row, durably,
before the turn is begun, and a due row with a claim never fires. :func:`settle` ends the look:

* the turn finished and HQ did not move the next look: the follow-up is done (one look), or, for
  a repeat, its next look is the repeat's next time;
* HQ moved the next look or closed it in that turn: that stands;
* the turn stopped or failed: the follow-up stays open with no next look (``last`` says why),
  until HQ sets one or the Commander cancels it.

A claim no running turn holds after a restart is :func:`recover`'s: ``last`` = interrupted, no
next look, never started again by itself. Every such row is shown on the list and counted in the
daily digest (``needs_look``).

**A repeat (phase 2)** is ``{"every_days": N, "at": "HH:MM"}`` or ``{"weekdays": [...], "at":
"HH:MM"}``, in the host's time zone (`automations.host_timezone`, read again at every advance, so
a zone change takes effect at the next one), at most once a day. A repeating follow-up is never
done by a look: whatever the look's outcome (done, stopped, failed or interrupted), if HQ left
its next look as it was, the next look moves to the repeat's first time strictly after now
(:func:`next_time`). Missed times are one late look, never a burst. A local time the clock skips
is the next valid minute, and one that occurs twice is its first occurrence
(`automations._local_instant`, the automations' own rule).
"""

from __future__ import annotations

import contextlib
import json
import re
import secrets
import time
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

from . import ask_store
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said

OPEN_MAX = 50
TITLE_MAX = 120
WHY_MAX = 500
PROJECTS_MAX = 8
#: The furthest ahead a next look may be set.
AHEAD_MAX_S = 366 * 86400
#: How long a cancelled or done follow-up is kept before it is removed.
RETAIN_S = 30 * 86400
#: A look is "late" when it starts this long after its time (HQ was off, paused or down).
LATE_S = 120.0

OPEN, DONE, CANCELLED = "open", "done", "cancelled"
STATES = (OPEN, DONE, CANCELLED)
#: How the last look ended.
OUTCOMES = ("done", "stopped", "failed", "interrupted")
#: A repeat's days: every N days, N in 1..EVERY_DAYS_MAX (so at most once a day), or weekdays.
EVERY_DAYS_MAX = 90
WEEKDAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
_HHMM = re.compile(r"\A([01][0-9]|2[0-3]):([0-5][0-9])\Z")

_ID = "fu_"
_ROW_KEYS = {
    "id",
    "title",
    "why",
    "next_look",
    "repeat",
    "projects",
    "origin",
    "state",
    "last",
    "claim",
    "revision",
    "by_turn",
    "created_at",
    "updated_at",
}
#: ``mail`` (#2869) is there only when it is true: written where mail was read.
_ORIGIN_KEYS = {"cid", "turn_id", "tainted"}


class FollowupError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def path() -> Path:
    return ask_store.root() / "followups.json"


def valid_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) == 15
        and value.startswith(_ID)
        and all(c in "0123456789abcdef" for c in value[3:])
    )


# ---- reading ------------------------------------------------------------------------------------


def _num(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and value >= 0


def _text(value: object, cap: int, *, empty: bool = False) -> bool:
    return isinstance(value, str) and len(value) <= cap and (empty or bool(value.strip()))


def valid_repeat(rep: object) -> bool:
    """A stored repeat: None, or exactly one of the two canonical shapes."""
    if rep is None:
        return True
    if (
        not isinstance(rep, dict)
        or not isinstance(rep.get("at"), str)
        or not _HHMM.match(rep["at"])
    ):
        return False
    if set(rep) == {"every_days", "at"}:
        n = rep["every_days"]
        return isinstance(n, int) and not isinstance(n, bool) and 1 <= n <= EVERY_DAYS_MAX
    if set(rep) == {"weekdays", "at"}:
        days = rep["weekdays"]
        return (
            isinstance(days, list)
            and bool(days)
            and all(d in WEEKDAYS for d in days)
            and days == sorted(set(days), key=WEEKDAYS.index)
        )
    return False


def _stored_row(r: object) -> bool:
    if isinstance(r, dict) and "repeat" not in r:
        r = {**r, "repeat": None}  # a row written before repeats existed (phase 1)
    if not isinstance(r, dict) or set(r) != _ROW_KEYS:
        return False
    origin, last, claim = r["origin"], r["last"], r["claim"]
    return (
        valid_id(r["id"])
        and _text(r["title"], TITLE_MAX)
        and _text(r["why"], WHY_MAX, empty=True)
        and (r["next_look"] is None or _num(r["next_look"]))
        and valid_repeat(r["repeat"])
        and isinstance(r["projects"], list)
        and len(r["projects"]) <= PROJECTS_MAX
        and all(_text(p, 128) for p in r["projects"])
        and isinstance(origin, dict)
        and set(origin) - {"mail", "web"} == _ORIGIN_KEYS
        and all(origin.get(k, True) is True for k in ("mail", "web"))
        and (origin["cid"] == "" or ask_store.valid_cid(origin["cid"]))
        and (origin["turn_id"] == "" or ask_store.valid_turn_id(origin["turn_id"]))
        and isinstance(origin["tainted"], bool)
        and r["state"] in STATES
        and (
            last is None
            or (
                isinstance(last, dict)
                and set(last) == {"outcome", "at"}
                and last["outcome"] in OUTCOMES
                and _num(last["at"])
            )
        )
        and (
            claim is None
            or (
                isinstance(claim, dict)
                and set(claim) == {"due", "revision", "at"}
                and _num(claim["due"])
                and _num(claim["at"])
                and isinstance(claim["revision"], int)
                and not isinstance(claim["revision"], bool)
            )
        )
        and isinstance(r["revision"], int)
        and not isinstance(r["revision"], bool)
        and r["revision"] > 0
        and (r["by_turn"] == "" or ask_store.valid_turn_id(r["by_turn"]))
        and _num(r["created_at"])
        and _num(r["updated_at"])
    )


def _load_strict() -> list[dict]:
    unreadable = FollowupError(
        503, said("HQ's follow-ups could not be read", "errorsHq.followups.unreadable")
    )
    try:
        data = path().read_bytes()
    except FileNotFoundError:
        return []
    except OSError:
        raise unreadable from None
    try:
        raw = json.loads(data)
    except ValueError:
        raise unreadable from None
    if not isinstance(raw, dict) or set(raw) != {"followups"}:
        raise unreadable
    rows = raw["followups"]
    if not isinstance(rows, list) or not all(_stored_row(r) for r in rows):
        raise unreadable
    if len({r["id"] for r in rows}) != len(rows):
        raise unreadable
    if sum(1 for r in rows if r["state"] == OPEN) > OPEN_MAX:
        raise unreadable
    for r in rows:
        r.setdefault("repeat", None)
    return rows


def load() -> list[dict] | None:
    """Every follow-up as stored, or None when the document can't be read (nothing fires).
    Blocking."""
    try:
        return _load_strict()
    except FollowupError:
        return None


def get(fid: str) -> dict | None:
    rows = load()
    return None if rows is None else next((r for r in rows if r["id"] == fid), None)


def needs_look(rows: list[dict]) -> list[dict]:
    """Open follow-ups with no next look: a look was interrupted, stopped or failed."""
    return [r for r in rows if r["state"] == OPEN and r["next_look"] is None]


def due(rows: list[dict], now: float) -> list[dict]:
    """Open follow-ups whose next look has come and that no look holds, oldest first."""
    out = [
        r
        for r in rows
        if r["state"] == OPEN
        and r["claim"] is None
        and r["next_look"] is not None
        and r["next_look"] <= now
    ]
    return sorted(out, key=lambda r: (r["next_look"], r["created_at"], r["id"]))


def view(now: float | None = None) -> dict:
    """What the Commander's list shows. ``unreadable`` when the document can't be read."""
    rows = load()
    if rows is None:
        return {"unreadable": True, "followups": [], "open_max": OPEN_MAX}
    now = time.time() if now is None else now
    shown = sorted(
        (r for r in rows if r["state"] == OPEN),
        key=lambda r: (r["next_look"] is not None, r["next_look"] or 0, r["created_at"]),
    )
    return {
        "unreadable": False,
        "open_max": OPEN_MAX,
        "followups": [
            {
                "id": r["id"],
                "title": r["title"],
                "why": r["why"],
                "next_look": r["next_look"],
                "repeat": r["repeat"],
                "late": r["next_look"] is not None and r["next_look"] + LATE_S < now,
                "projects": list(r["projects"]),
                "cid": r["origin"]["cid"] or None,
                "tainted": r["origin"]["tainted"],
                "last": r["last"],
                "looking": r["claim"] is not None,
                "revision": r["revision"],
                "created_at": r["created_at"],
            }
            for r in shown
        ],
    }


# ---- writing ------------------------------------------------------------------------------------


@contextlib.contextmanager
def _locked():
    ask_store.root().mkdir(parents=True, exist_ok=True, mode=0o700)
    with json_write_lock(path()):
        yield _load_strict()


def _save(rows: list[dict], now: float, admit: Callable[[], str] | None = None) -> None:
    """``admit``: asked here, inside the lock and right before the write (#2876); a reason saves
    nothing."""
    why = admit() if admit is not None else ""
    if why:
        raise FollowupError(403, why)
    kept = [
        r for r in rows if r["state"] == OPEN or now - float(r["updated_at"]) < RETAIN_S
    ]  # closed rows go after RETAIN_S, with their claims
    atomic_write_json(path(), {"followups": kept}, mode=0o600)


def _guarded(value: object, cap: int, what: str, *, required: bool = True) -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str) or (required and not value.strip()):
        raise FollowupError(422, f"{what} is required")
    text = " ".join(value.split())
    if len(text) > cap:
        raise FollowupError(422, f"{what} is at most {cap} characters")
    if not text:
        return ""
    try:
        return ask_store.shown_text(text, cap)
    except ask_store.StoreRefused:
        raise FollowupError(503, "the text could not be checked for secrets just now") from None


def _when(value: object, now: float) -> float:
    if not _num(value):
        raise FollowupError(422, "the next look is a time")
    at = float(value)  # type: ignore[arg-type]
    if at < now - 60:
        raise FollowupError(422, "the next look is in the past")
    if at > now + AHEAD_MAX_S:
        raise FollowupError(422, "the next look is more than a year ahead")
    return max(at, now)


def parse_repeat(value: object) -> dict | None:
    """A repeat as HQ writes it, canonical, or None for none. Raises :class:`FollowupError`
    (422). ``{"every_days": N, "at": "HH:MM"}`` or ``{"weekdays": ["mon", ...], "at": "HH:MM"}``."""
    if value is None or value == "none" or value == {}:
        return None
    bad = FollowupError(
        422,
        'a repeat is {"every_days": N, "at": "HH:MM"} or {"weekdays": ["mon", ...], "at": '
        '"HH:MM"}, or "none"',
    )
    if not isinstance(value, dict) or not isinstance(value.get("at"), str):
        raise bad
    at = value["at"].strip()
    if not _HHMM.match(at):
        raise FollowupError(422, "a repeat's at is a time of day, HH:MM")
    if set(value) == {"every_days", "at"}:
        n = value["every_days"]
        if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= EVERY_DAYS_MAX:
            raise FollowupError(
                422, f"every_days is 1 to {EVERY_DAYS_MAX}: a follow-up repeats at most once a day"
            )
        return {"every_days": n, "at": at}
    if set(value) == {"weekdays", "at"}:
        days = value["weekdays"]
        if not isinstance(days, list) or not days:
            raise bad
        names = {str(d).strip().lower()[:3] for d in days}
        if not names <= set(WEEKDAYS):
            raise FollowupError(422, "weekdays are mon, tue, wed, thu, fri, sat or sun")
        return {"weekdays": [d for d in WEEKDAYS if d in names], "at": at}
    raise bad


def next_time(repeat: dict, after: float, base: float | None = None) -> float | None:
    """The repeat's first time strictly after ``after``. ``every_days`` counts from ``base`` (the
    look it follows) when given, else its first time is the next ``at`` after ``after``. In the
    host's time zone, read now. Blocking (zone data)."""
    from zoneinfo import ZoneInfo

    from . import automations

    tz = ZoneInfo(automations.host_timezone())
    at = repeat["at"]

    def instant(d) -> float:
        return automations._local_instant(d, at, tz)

    start = datetime.fromtimestamp(after, tz).date()
    if "every_days" in repeat:
        step = timedelta(days=int(repeat["every_days"]))
        if base is None:
            d = start - timedelta(days=1)
            for _ in range(3):
                if instant(d) > after:
                    return instant(d)
                d += timedelta(days=1)
            return None
        d = datetime.fromtimestamp(base, tz).date() + step
        if d < start - step:
            # Long missed: jump close to now instead of walking every step.
            d += step * ((start - d).days // step.days)
        for _ in range(EVERY_DAYS_MAX + 3):
            if instant(d) > after:
                return instant(d)
            d += step
        return None
    d = start - timedelta(days=1)
    for _ in range(9):
        if WEEKDAYS[d.weekday()] in repeat["weekdays"] and instant(d) > after:
            return instant(d)
        d += timedelta(days=1)
    return None


def describe(repeat: dict | None) -> str:
    """A repeat in plain words: "every day at 09:00", "every 3 days at 09:00", "on mon, thu at
    09:00", or "" for none."""
    if not repeat:
        return ""
    if "every_days" in repeat:
        n = repeat["every_days"]
        return f"every day at {repeat['at']}" if n == 1 else f"every {n} days at {repeat['at']}"
    return f"on {', '.join(repeat['weekdays'])} at {repeat['at']}"


def _next_day(ts: float) -> float:
    """The first instant of the local day after the one ``ts`` falls on (host zone, read now)."""
    from zoneinfo import ZoneInfo

    from . import automations

    tz = ZoneInfo(automations.host_timezone())
    day = datetime.fromtimestamp(ts, tz).date() + timedelta(days=1)
    return automations._local_instant(day, "00:00", tz)


def _repeat_after(row: dict, now: float) -> float:
    """Where a repeat's next time is looked for: after now, and never on the local day of the
    row's latest look (its claim's start, else its last outcome), so a repeat looks at most once
    a local day even when a late look ran before that day's own time (Hermes on #2799)."""
    looked = (row.get("claim") or {}).get("at") or (row.get("last") or {}).get("at")
    if not isinstance(looked, int | float) or isinstance(looked, bool):
        return now
    return max(now, _next_day(looked) - 0.001)


def _advance(row: dict, due: float, now: float, looked: float) -> None:
    """After a look (claimed at ``looked``) that left the row as it was: a repeat moves to its
    next time strictly after now and on a later local day than the look's; a one-shot has no
    next look."""
    rep = row.get("repeat")
    after = max(now, _next_day(looked) - 0.001)
    row["next_look"] = next_time(rep, after, base=due) if rep else None


def add(
    *,
    title: object,
    why: object,
    next_look: object,
    projects: list[str],
    origin: dict,
    repeat: object = None,
    now: float | None = None,
    admit: Callable[[], str] | None = None,
) -> dict:
    """A new open follow-up. Raises :class:`FollowupError` (422 invalid or over the limit, 503
    unreadable). With a repeat and no ``next_look``, its first look is the repeat's next time."""
    now = time.time() if now is None else now
    rep = parse_repeat(repeat)
    if next_look is None:
        if rep is None:
            raise FollowupError(422, "a next look is required (or a repeat)")
        next_look = next_time(rep, now)
    row = {
        "id": _ID + secrets.token_hex(6),
        "title": _guarded(title, TITLE_MAX, "a title"),
        "why": _guarded(why, WHY_MAX, "the note", required=False),
        "next_look": _when(next_look, now),
        "repeat": rep,
        "projects": list(dict.fromkeys(projects))[:PROJECTS_MAX],
        "origin": {
            "cid": str(origin.get("cid") or ""),
            "turn_id": str(origin.get("turn_id") or ""),
            "tainted": bool(origin.get("tainted")),
            **{k: True for k in ("mail", "web") if origin.get(k)},
        },
        "state": OPEN,
        "last": None,
        "claim": None,
        "revision": 1,
        "by_turn": str(origin.get("turn_id") or ""),
        "created_at": now,
        "updated_at": now,
    }
    if not _stored_row(row):
        raise FollowupError(422, "that follow-up is not valid")
    with _locked() as rows:
        if sum(1 for r in rows if r["state"] == OPEN) >= OPEN_MAX:
            raise FollowupError(
                422,
                f"HQ already keeps {OPEN_MAX} open follow-ups; close one before adding another",
            )
        rows.append(row)
        _save(rows, now, admit)
    return row


def _open_row(rows: list[dict], fid: object) -> dict:
    row = next((r for r in rows if r["id"] == fid), None)
    if row is None:
        raise FollowupError(404, said("no such follow-up", "errorsHq.followups.noSuch"))
    if row["state"] != OPEN:
        raise FollowupError(
            409,
            said(
                f"that follow-up is already {row['state']}",
                "errorsHq.followups.alreadyClosed",
                state=str(row["state"]),
            ),
        )
    return row


#: ``update``'s "leave the repeat as it is".
KEEP = object()


def update(
    fid: object,
    *,
    next_look: object = None,
    why: object = None,
    repeat: object = KEEP,
    by_turn: str = "",
    tainted: bool = False,
    mail: bool = False,
    web: bool = False,
    now: float | None = None,
    admit: Callable[[], str] | None = None,
) -> dict:
    """HQ moves the next look, rewrites its note and/or sets or clears the repeat. A new revision.
    A repeat set without a ``next_look`` moves the next look to the repeat's next time; a repeat
    cleared leaves the next look as it is. ``tainted``: the updating turn had read untrusted text;
    it is OR-ed into the origin's flag under the lock and never cleared, so the next look starts
    with that care. ``mail`` (#2869): its conversation had read mail, and
    ``web`` (#2909) a website, kept the same way."""
    now = time.time() if now is None else now
    if next_look is None and why is None and repeat is KEEP:
        raise FollowupError(422, "nothing to change")
    rep = KEEP if repeat is KEEP else parse_repeat(repeat)
    with _locked() as rows:
        row = _open_row(rows, fid)
        if rep is not KEEP:
            row["repeat"] = rep
            if rep is not None and next_look is None:
                row["next_look"] = next_time(rep, _repeat_after(row, now))
        if next_look is not None:
            when = _when(next_look, now)
            if row["repeat"] and when < _repeat_after(row, now):
                # A repeating follow-up looks at most once a local day, HQ's own times included.
                raise FollowupError(
                    422,
                    "a repeating follow-up looks at most once a day: it looked today, so its next "
                    "look can be tomorrow at the earliest",
                )
            row["next_look"] = when
        if why is not None:
            row["why"] = _guarded(why, WHY_MAX, "the note", required=False)
        if tainted:
            row["origin"] = {**row["origin"], "tainted": True}
        if mail:
            row["origin"] = {**row["origin"], "mail": True}
        if web:
            row["origin"] = {**row["origin"], "web": True}
        row["revision"] += 1
        row["by_turn"] = by_turn
        row["updated_at"] = now
        _save(rows, now, admit)
        return dict(row)


def close(
    fid: object,
    how: str,
    *,
    revision: object = None,
    by_turn: str = "",
    now: float | None = None,
    admit: Callable[[], str] | None = None,
) -> dict:
    """Close a follow-up: ``done`` (HQ: nothing more to look at) or ``cancelled`` (the Commander,
    or HQ). ``revision``: when given, a compare-and-set (409 when stale)."""
    if how not in (DONE, CANCELLED):
        raise FollowupError(422, "unknown way to close a follow-up")
    now = time.time() if now is None else now
    with _locked() as rows:
        row = _open_row(rows, fid)
        if revision is not None and revision != row["revision"]:
            raise FollowupError(
                409,
                said("that follow-up changed since; read it again", "errorsHq.followups.changed"),
            )
        row["state"] = how
        row["next_look"] = None
        row["revision"] += 1
        row["by_turn"] = by_turn
        row["updated_at"] = now
        _save(rows, now, admit)
        return dict(row)


# ---- looks (the P13 loop's owner only) ----------------------------------------------------------


def claim(fid: str, revision: int, due_at: float, now: float | None = None) -> bool:
    """Record the look's claim on the row, durably, before its turn is begun. False: nothing
    starts (gone, changed, closed, already claimed or the store can't be read/written)."""
    now = time.time() if now is None else now
    try:
        with _locked() as rows:
            row = next((r for r in rows if r["id"] == fid), None)
            if (
                row is None
                or row["state"] != OPEN
                or row["revision"] != revision
                or row["claim"] is not None
                or row["next_look"] != due_at
            ):
                return False
            row["claim"] = {"due": due_at, "revision": revision, "at": now}
            _save(rows, now)
        return True
    except (FollowupError, OSError):
        return False


def settle(fid: str, outcome: str, now: float | None = None) -> None:
    """End the look the row's claim holds (see the module docstring). Blocking."""
    if outcome not in OUTCOMES:
        outcome = "failed"
    now = time.time() if now is None else now
    with contextlib.suppress(FollowupError, OSError), _locked() as rows:
        row = next((r for r in rows if r["id"] == fid), None)
        if row is None or row["claim"] is None:
            return
        held = row["claim"]
        row["claim"] = None
        row["last"] = {"outcome": outcome, "at": now}
        row["updated_at"] = now
        if row["state"] == OPEN and row["next_look"] == held["due"]:
            # HQ neither closed it nor set another look in that turn.
            if outcome == "done" and not row["repeat"]:
                row["state"] = DONE
            _advance(row, held["due"], now, held["at"])
            row["revision"] += 1
            row["by_turn"] = ""
        _save(rows, now)


def recover(running: set[str], now: float | None = None) -> int:
    """A claim no running look holds (the last process died between the claim and the end of its
    turn): ``last`` = interrupted and no next look (a repeat: its next time after now), never
    started again by itself. Returns how many. Blocking."""
    now = time.time() if now is None else now
    n = 0
    with contextlib.suppress(FollowupError, OSError), _locked() as rows:
        for row in rows:
            if row["claim"] is None or row["id"] in running:
                continue
            held = row["claim"]
            row["claim"] = None
            row["last"] = {"outcome": "interrupted", "at": now}
            row["updated_at"] = now
            if row["state"] == OPEN and row["next_look"] == held["due"]:
                _advance(row, held["due"], now, held["at"])
                row["revision"] += 1
                row["by_turn"] = ""
            n += 1
        if n:
            _save(rows, now)
    return n
