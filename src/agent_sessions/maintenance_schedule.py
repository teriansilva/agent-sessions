"""The opt-in maintenance schedule's persisted state (#993 increment 3, #1042).

One prefs block, ``maintenance.prune``, holds the operator's settings, the server-authored consent
receipt and the one retained run record. Every write is a merge under prefs' cross-process lock
(``prefs.mutate_block``), so a settings save, a run's start commit and a run's result never
overwrite one another from a stale snapshot.

**Consent is for the full scope.** A save that widens the CURRENT scope — enabling, adding a
category, turning compaction on, setting mission archival or lowering its age, lowering the
interval — needs ``consent: true`` and is refused without writing otherwise. Narrowing needs none.
A receipt that covered a broader scope earlier does not carry over: widening a narrowed schedule
asks again (#993's explicit widening list). A stored scope wider than its receipt (a hand-edited
file) is not authorized and never runs.

**The start boundary** (:func:`begin`) re-reads and re-validates the schedule under the same lock
and durably records the run's id, start time and authorized scope BEFORE any effect. A disable or
narrowing acknowledged before that commit therefore wins: the older, broader snapshot never
starts. Recording an outcome (:func:`record`) replaces only ``last_run`` and only for the same run
id; it never restores the configuration that authorized the run.

Blocking file I/O throughout — callers run it off the event loop.
"""

from __future__ import annotations

import copy
import math
import time
import uuid
from collections.abc import Callable

from . import maintenance, prefs
from .error_text import said

BLOCK = "maintenance"
FIELDS = frozenset(
    {
        "enabled",
        "interval_hours",
        "categories",
        "compact",
        "mission_archive_days",
        "session_archive_days",
    }
)
#: Added after the first release of the schedule (#2415): absent reads as ``None`` (off), so a
#: stored block, a receipt or a client from before it stays valid and authorizes no more.
OPTIONAL = {"session_archive_days": None}
INTERVAL_MAX = 168
DAYS_MAX = 3650
DEFAULT: dict = {
    "enabled": False,
    "interval_hours": 24,
    "categories": ["stale_sockets"],
    "compact": False,
    "mission_archive_days": None,
    "session_archive_days": None,
}
#: The steps of one run, in the order they execute. ``sessions`` is #2415's; a run recorded
#: before it existed reads that step as ``not_selected``.
STEPS = ("caches", "missions", "sessions", "compact")
_BASE_STEPS = frozenset({"caches", "missions", "compact"})
RUN_STATES = frozenset({"running", "done", "failed", "interrupted"})
STEP_STATES = frozenset(
    {
        "pending",
        "not_selected",
        "running",
        "done",
        "skipped",
        "failed",
        "interrupted",
        "not_started",
    }
)


class InvalidSchedule(ValueError):
    """The proposed settings are malformed."""


class ConsentRequired(InvalidSchedule):
    """The proposed settings widen the current scope and carry no ``consent: true``."""


class _Unchanged(Exception):
    """A locked re-check found nothing to write (aborts ``mutate_block`` before its write)."""


def scope(value: object) -> dict:
    """The strict full scope — used for incoming settings, stored settings and receipts alike."""
    if isinstance(value, dict):
        value = {**OPTIONAL, **value}
    if not isinstance(value, dict) or set(value) != FIELDS:
        raise InvalidSchedule(
            said(
                "Provide exactly the schedule settings.",
                "errorsAutomations.maintenance.exactSettings",
            )
        )
    if type(value["enabled"]) is not bool or type(value["compact"]) is not bool:
        raise InvalidSchedule(
            said("enabled and compact must be booleans.", "errorsAutomations.maintenance.booleans")
        )
    interval = value["interval_hours"]
    if type(interval) is not int or not 1 <= interval <= INTERVAL_MAX:
        raise InvalidSchedule(
            said(
                f"interval_hours must be an integer from 1 to {INTERVAL_MAX}.",
                "errorsAutomations.maintenance.intervalHours",
                intervalMax=INTERVAL_MAX,
            )
        )
    age = value["mission_archive_days"]
    if age is not None and (type(age) is not int or not 1 <= age <= DAYS_MAX):
        raise InvalidSchedule(
            said(
                f"mission_archive_days must be null or an integer from 1 to {DAYS_MAX}.",
                "errorsAutomations.maintenance.missionArchiveDays",
                daysMax=DAYS_MAX,
            )
        )
    idle = value["session_archive_days"]
    if idle is not None and (type(idle) is not int or not 1 <= idle <= DAYS_MAX):
        raise InvalidSchedule(
            said(
                f"session_archive_days must be null or an integer from 1 to {DAYS_MAX}.",
                "errorsAutomations.maintenance.sessionArchiveDays",
                daysMax=DAYS_MAX,
            )
        )
    cats = value["categories"]
    if (
        not isinstance(cats, list)
        or any(not isinstance(c, str) or c not in maintenance.CATEGORIES for c in cats)
        or len(set(cats)) != len(cats)
    ):
        raise InvalidSchedule(
            said(
                "categories must be distinct names from " + ", ".join(maintenance.CATEGORIES) + ".",
                "errorsAutomations.maintenance.categories",
                categories=", ".join(maintenance.CATEGORIES),
            )
        )
    return {
        "enabled": value["enabled"],
        "interval_hours": interval,
        "categories": [c for c in maintenance.CATEGORIES if c in cats],
        "compact": value["compact"],
        "mission_archive_days": age,
        "session_archive_days": idle,
    }


def _lower(before: int | None, after: int | None) -> bool:
    """Setting an age, or lowering it, reaches more — null is off."""
    return after is not None and (before is None or after < before)


def wider(before: dict, after: dict) -> bool:
    """Does ``after`` authorize anything ``before`` did not?"""
    return bool(
        (after["enabled"] and not before["enabled"])
        or not set(after["categories"]).issubset(before["categories"])
        or (after["compact"] and not before["compact"])
        or _lower(before["mission_archive_days"], after["mission_archive_days"])
        or _lower(before.get("session_archive_days"), after.get("session_archive_days"))
        or after["interval_hours"] < before["interval_hours"]
    )


def _timestamp(value: object) -> bool:
    return type(value) in (int, float) and math.isfinite(value) and 0 < value < 1e12


def _block(raw: object) -> dict:
    block = raw.get("prune") if isinstance(raw, dict) else None
    return block if isinstance(block, dict) else {}


def _merge(raw: object, block: dict) -> dict:
    return {**(raw if isinstance(raw, dict) else {}), "prune": block}


def _valid_run(run: object) -> bool:
    if not isinstance(run, dict):
        return False
    steps = run.get("steps")
    return (
        isinstance(run.get("id"), str)
        and _timestamp(run.get("started_at"))
        and (run.get("finished_at") is None or _timestamp(run.get("finished_at")))
        and run.get("state") in RUN_STATES
        and isinstance(steps, dict)
        and _BASE_STEPS <= set(steps) <= set(STEPS)
        and all(isinstance(s, dict) and s.get("state") in STEP_STATES for s in steps.values())
    )


def view(raw: object) -> dict:
    """The stored block as the app reads it. Anything malformed reads as OFF, never as on."""
    block = _block(raw)
    error = None
    if any(k in block for k in FIELDS):
        try:
            cfg = scope({k: block.get(k) for k in FIELDS})
        except InvalidSchedule:
            cfg = copy.deepcopy(DEFAULT)
            error = "The stored schedule settings are invalid, so automatic maintenance is off."
    else:
        cfg = copy.deepcopy(DEFAULT)
    try:
        receipt = scope(block.get("consented_scope"))
    except InvalidSchedule:
        receipt = None
    stamp = block.get("consented_at")
    stamp = stamp if _timestamp(stamp) else None
    run = block.get("last_run")
    if run is not None and not _valid_run(run):
        run = None
        error = "The stored run record is invalid; confirm the schedule again before it runs."
    if run is not None:
        run = copy.deepcopy(run)
        steps = run["steps"]
        run["steps"] = {name: steps.get(name, {"state": "not_selected"}) for name in STEPS}
        run.setdefault("scope", {})
    return {
        **cfg,
        "consented_at": stamp,
        "consented_scope": receipt,
        "consent_valid": bool(receipt and stamp and not wider(receipt, cfg)),
        "last_run": copy.deepcopy(run),
        "error": error,
    }


def get() -> dict:
    return view(prefs.read_block(BLOCK))


def due(cfg: dict) -> float | None:
    """When the next run is due, or ``None`` when nothing is authorized to run.

    The last run's ACTUAL start plus the interval — missed intervals collapse into one run. Before
    any run, the consent time plus the interval. Disable/re-enable keeps the historical cadence.
    """
    if not cfg["enabled"] or not cfg["consent_valid"] or cfg["error"]:
        return None
    start = cfg["last_run"]["started_at"] if cfg["last_run"] else cfg["consented_at"]
    return start + cfg["interval_hours"] * 3600


def save(payload: object, *, now: float | None = None) -> dict:
    """Store the complete proposed settings. Raises :class:`ConsentRequired` (nothing written)
    when they widen the current scope without ``consent: true``."""
    if not isinstance(payload, dict) or set(payload) - (FIELDS | {"consent"}):
        raise InvalidSchedule(
            said(
                "Unknown field: consent receipts and run results are the server's.",
                "errorsAutomations.maintenance.unknownField",
            )
        )
    consent = payload.get("consent", False)
    if type(consent) is not bool:
        raise InvalidSchedule(
            said("consent must be a boolean.", "errorsAutomations.maintenance.consentBoolean")
        )
    proposed = scope({k: v for k, v in payload.items() if k != "consent"})
    stamp = time.time() if now is None else now

    def merge(raw):
        current = view(raw)
        needs = wider(current, proposed) or (
            proposed["enabled"] and (not current["consent_valid"] or bool(current["error"]))
        )
        if needs and not consent:
            raise ConsentRequired(
                said(
                    "Confirm the full schedule scope before enabling or widening it.",
                    "errorsAutomations.maintenance.confirmScope",
                )
            )
        block = {**_block(raw), **proposed}
        if consent:
            block["consented_at"] = stamp
            block["consented_scope"] = copy.deepcopy(proposed)
            if current["error"] and current["last_run"] is None:
                # A fresh confirmation after unreadable history starts a fresh cadence. It does not
                # invent a start time, nor claim the lost outcome was rolled back.
                block["last_run"] = None
        return _merge(raw, block)

    return view(prefs.mutate_block(BLOCK, merge))


def begin(now: float, not_before: float, stopping: Callable[[], bool]) -> dict | None:
    """The durable start commit, or ``None`` when the re-check says the run may not start."""
    out: dict | None = None

    def merge(raw):
        nonlocal out
        cfg = view(raw)
        next_due = due(cfg)
        if (
            stopping()
            or next_due is None
            or now < max(next_due, not_before)
            or (cfg["last_run"] and cfg["last_run"]["state"] == "running")
        ):
            raise _Unchanged
        out = {
            "id": uuid.uuid4().hex,
            "state": "running",
            "started_at": now,
            "finished_at": None,
            "scope": {k: copy.deepcopy(cfg[k]) for k in FIELDS},
            "steps": {
                "caches": {"state": "pending" if cfg["categories"] else "not_selected"},
                "missions": {
                    "state": "pending"
                    if cfg["mission_archive_days"] is not None
                    else "not_selected"
                },
                "sessions": {
                    "state": "pending"
                    if cfg["session_archive_days"] is not None
                    else "not_selected"
                },
                "compact": {"state": "pending" if cfg["compact"] else "not_selected"},
            },
        }
        return _merge(raw, {**_block(raw), "last_run": copy.deepcopy(out)})

    try:
        prefs.mutate_block(BLOCK, merge)
    except _Unchanged:
        return None
    return copy.deepcopy(out)


class RunReplaced(RuntimeError):
    """The stored run is not this one any more; its record was left alone."""


def record(run: dict) -> None:
    """Replace ``last_run`` with ``run`` — only while it is still the same run."""

    def merge(raw):
        block = _block(raw)
        if (block.get("last_run") or {}).get("id") != run["id"]:
            raise RunReplaced(
                said(
                    "The maintenance run changed; its result was not overwritten.",
                    "errorsAutomations.maintenance.runChanged",
                )
            )
        return _merge(raw, {**block, "last_run": copy.deepcopy(run)})

    prefs.mutate_block(BLOCK, merge)


def recover(now: float) -> bool:
    """Mark a ``running`` record left by a dead owner ``interrupted``. Never resumes or replays.

    The caller MUST hold the scheduler ownership lock: a live peer's run is not crash recovery.
    """
    if (get()["last_run"] or {}).get("state") != "running":
        return False

    def merge(raw):
        run = view(raw)["last_run"]
        if not run or run["state"] != "running":
            raise _Unchanged
        run.update(state="interrupted", finished_at=now)
        for step in run["steps"].values():
            if step["state"] == "running":
                step.update(state="interrupted", detail="Its outcome was not recorded.")
            elif step["state"] == "pending":
                step["state"] = "not_started"
        return _merge(raw, {**_block(raw), "last_run": run})

    try:
        prefs.mutate_block(BLOCK, merge)
    except _Unchanged:
        return False
    return True
