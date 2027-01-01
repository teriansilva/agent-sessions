"""Automations — the model: validation, cadence, consent scope and pinned inputs (#1201 Phase 1).

An automation runs a mission or a session with nobody watching. This module owns what one IS and
what the operator agreed to; the store (`automations_store`), the runner (`automation_runner`) and
the scheduler (`automation_loop`) own what happens to it. Read `docs/invariants/automations.md`
before changing anything here.

**Strict writes, lenient reads.** `validate_config` refuses anything it does not understand (422,
nothing written). `coerce_config` reads a stored document and degrades a part it cannot read to
something that runs NOTHING (an unknown trigger is `manual`), never to something broader.

**A fixed cadence vocabulary, never a cron string** (#863): every N minutes (floor 5) or hours,
daily at HH:MM, weekly on days + time, monthly on a day + time, in an IANA timezone. Interval
cadences are elapsed time (slots aligned to the UTC epoch, so a DST change neither adds nor drops
one); calendar cadences are **local calendar slots**: a local time the clock skips runs once, at
the next valid minute, and a local time that occurs twice runs once (its first occurrence). The
slot id is the nominal local time either way, which is what makes it single-fire.

**Consent is a scope, compared field by field.** `scope_of` derives what an automation may do;
`widened` names every way a new scope exceeds an old one. Widening needs fresh consent, narrowing
does not. Content (the instruction, the template's pinned revision) is part of the scope: a
changed instruction is a different grant. A record approved before checklists were removed (#1653)
keeps its checklist fields in its scope, inert, so its receipt still matches.

The loop trigger is Phase 2: a reserved name here, and saving one is refused. A webhook trigger
names a webhook from the list (#2221); its conditions and its typed mapping are in
`webhook_events`. Read `docs/invariants/webhooks.md`. The bespoke review loop (#2202) and its own
per-automation webhook were retired (#2222): a stored one no longer validates, so it loads with no
config, runs nothing and can still be deleted.
"""

from __future__ import annotations

import calendar
import hashlib
import json
import math
import os
import re
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from . import error_text, variable_names, view_text, webhook_events
from .error_text import said, said_around

NAME_MAX = 80
TEXT_MAX = 16000
VALUE_MAX = 4000
VALUES_MAX = 32

#: What a policy number may be at all: a value every form and store carries exactly, not a rule
#: about how much an automation may do (#2994). The operator picks that, and consents to it.
COUNT_BOUND = 1_000_000
INTERVAL_MIN_MINUTES = 1  # the cadence's own unit; the loop looks every 30 s
INTERVAL_MAX_MINUTES = 1440
INTERVAL_MAX_HOURS = 168
MAX_RUNS_PER_DAY_DEFAULT = 48
PAUSE_AFTER_FAILURES_DEFAULT = 3
#: Where the editor starts to say what a value costs (#2994). Never checked here: these are the old
#: ceilings, kept as advice. A short interval uses the plan up fast; many runs a day or at once
#: start as many agents; many failures let a broken automation go on.
WARN = {"interval_minutes": 5, "runs_per_day": 288, "concurrent": 3, "failures": 20}
EXPIRES_MAX = 253402300799  # 9999-12-31T23:59:59Z

TRIGGER_KINDS = ("once", "schedule", "manual", "webhook")
#: Reserved for later phases. Accepted as a NAME so the refusal can say why; never stored.
RESERVED_TRIGGERS = {"loop": "Phase 2"}
ACTION_KINDS = (
    "start_mission",
    "start_session",
    "send_to_session",
    "tell_hq",
    # The registry's plugin actions (#2248 P2): ONE stored kind, `{kind: "plugin", plugin, version,
    # inputs, from_delivery?}`; `actions/plugins.py` is the authority for which plugins exist.
    "plugin",
)
#: The actions a webhook delivery may start (#2221 P2). `tell_hq` (#2221) puts a message in the
#: bell and tells HQ that an automation reported: HQ learns the class and the automation's name,
#: never the message or any delivered value (`hq_dispatch.CLASS_AUTOMATION_MESSAGE`).
#: A plugin action (#2248 P2) may be webhook-started only when its plugin says so (`WEBHOOK`).
WEBHOOK_ACTIONS = ("start_session", "send_to_session", "tell_hq", "plugin")
#: Mission autonomy, ranked. `propose` creates the mission and its plan and stops for the operator
#: to dispatch; `dispatch` dispatches the plan through the manual dispatch route's own fences;
#: `dispatch_auto_choose` also turns on the per-mission menu-answer opt-in (#1060), which the
#: mission-orchestration tier still gates. None of them can raise that tier (#1019).
AUTONOMY = ("propose", "dispatch", "dispatch_auto_choose")
WEEKDAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
CONCURRENCY = ("skip", "allow")

_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_AT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$")
_FIELD_RE = variable_names.VARIABLE_NAME_RE  # a template value key is a variable name (#2511)


class AutomationError(ValueError):
    """A request the model refuses. ``status`` is the HTTP status; nothing was written."""

    def __init__(self, message: str, status: int = 422, **extra) -> None:
        super().__init__(message)
        self.status = status
        self.extra = extra


# ---- small validators ---------------------------------------------------------------------------


def _word(raw: object, what: str) -> str:
    """A scalar string, checked BEFORE it is hashed or compared against a set (#1201 review):
    `{"kind": []}` must be a 422, never an unhashable-type 500."""
    if not isinstance(raw, str):
        raise AutomationError(
            said(f"{what} must be a string", "errorsAutomations.config.string", what=str(what))
        )
    return raw


def _obj(raw: object, what: str, allowed: set[str], required: set[str] = frozenset()) -> dict:
    if not isinstance(raw, dict):
        raise AutomationError(
            said(f"{what} must be an object", "errorsAutomations.config.object", what=str(what))
        )
    unknown = sorted(set(raw) - allowed)
    if unknown:
        raise AutomationError(
            said(
                f"{what} does not take {', '.join(unknown)}",
                "errorsAutomations.config.doesTake",
                what=str(what),
                list=str(", ".join(unknown)),
            )
        )
    missing = sorted(required - set(raw))
    if missing:
        raise AutomationError(
            said(
                f"{what} needs {', '.join(missing)}",
                "errorsAutomations.config.needs",
                what=str(what),
                list=str(", ".join(missing)),
            )
        )
    return raw


def _int(raw: object, what: str, lo: int, hi: int) -> int:
    # `isinstance(True, int)` is True: booleans are refused on TYPE, like every strict route here.
    if not isinstance(raw, int) or isinstance(raw, bool) or not lo <= raw <= hi:
        raise AutomationError(
            said(
                f"{what} must be a whole number from {lo} to {hi}",
                "errorsAutomations.config.wholeNumber",
                what=str(what),
                lo=str(lo),
                hi=str(hi),
            )
        )
    return raw


def _text(raw: object, what: str, max_len: int, *, multiline: bool = False) -> str:
    if not isinstance(raw, str):
        raise AutomationError(
            said(f"{what} must be a string", "errorsAutomations.config.string", what=str(what))
        )
    bad = [c for c in raw if ord(c) < 32 and not (multiline and c in "\n\t")] + [
        c for c in raw if ord(c) == 127
    ]
    if bad:
        # ESC could end a bracketed paste early and smuggle key input into a session (#618).
        raise AutomationError(
            said(
                f"{what} contains control characters",
                "errorsAutomations.config.containsControlCharacters",
                what=str(what),
            )
        )
    if len(raw) > max_len:
        raise AutomationError(
            said(
                f"{what} is longer than {max_len} characters",
                "errorsAutomations.config.longerCharacters",
                what=str(what),
                maxLen=str(max_len),
            )
        )
    return raw


def host_timezone() -> str:
    """The host's IANA zone name, or ``UTC``. From the environment and ``/etc``, never guessed."""
    tz = os.environ.get("TZ", "").lstrip(":")
    if tz and _valid_tz(tz):
        return tz
    with _suppress():
        name = Path("/etc/timezone").read_text().strip()
        if name and _valid_tz(name):
            return name
    with _suppress():
        target = os.path.realpath("/etc/localtime")
        if "/zoneinfo/" in target:
            name = target.split("/zoneinfo/", 1)[1]
            if _valid_tz(name):
                return name
    return "UTC"


class _suppress:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return exc[0] is not None and issubclass(exc[0], Exception)


def _valid_tz(name: object) -> bool:
    if not isinstance(name, str) or not name or len(name) > 64 or ".." in name:
        return False
    try:
        ZoneInfo(name)
    except Exception:  # noqa: BLE001 — any failure to load is "not a zone"
        return False
    return True


def _tz(raw: object) -> str:
    if raw is None:
        return host_timezone()
    if not _valid_tz(raw):
        raise AutomationError(
            said(
                "tz must be an IANA timezone name such as Europe/Berlin",
                "errorsAutomations.config.tzIanaTimezoneName",
            )
        )
    return str(raw)


# ---- trigger ------------------------------------------------------------------------------------


def _cadence(raw: object) -> dict:
    c = _obj(raw, "cadence", {"kind", "every", "unit", "time", "days", "day"}, {"kind"})
    kind = _word(c["kind"], "cadence kind")
    if kind == "interval":
        _obj(c, "an interval cadence", {"kind", "every", "unit"}, {"every", "unit"})
        if _word(c["unit"], "unit") == "minutes":
            n = _int(
                c["every"],
                "every (minutes)",
                INTERVAL_MIN_MINUTES,
                INTERVAL_MAX_MINUTES,
            )
        elif c["unit"] == "hours":
            n = _int(c["every"], "every (hours)", 1, INTERVAL_MAX_HOURS)
        else:
            raise AutomationError(
                said("unit must be minutes or hours", "errorsAutomations.config.unitMinutesHours")
            )
        return {"kind": "interval", "every": n, "unit": c["unit"]}
    if kind == "daily":
        _obj(c, "a daily cadence", {"kind", "time"}, {"time"})
        return {"kind": "daily", "time": _hhmm(c["time"])}
    if kind == "weekly":
        _obj(c, "a weekly cadence", {"kind", "days", "time"}, {"days", "time"})
        days = c["days"]
        if (
            not isinstance(days, list)
            or not all(isinstance(d, str) for d in days)
            or not days
            or any(d not in WEEKDAYS for d in days)
            or len(set(days)) != len(days)
        ):
            raise AutomationError(
                said(
                    f"days must be a non-empty list of distinct {list(WEEKDAYS)}",
                    "errorsAutomations.config.daysNonEmptyList",
                    days=str(list(WEEKDAYS)),
                )
            )
        ordered = [d for d in WEEKDAYS if d in days]
        return {"kind": "weekly", "days": ordered, "time": _hhmm(c["time"])}
    if kind == "monthly":
        _obj(c, "a monthly cadence", {"kind", "day", "time"}, {"day", "time"})
        return {"kind": "monthly", "day": _int(c["day"], "day", 1, 31), "time": _hhmm(c["time"])}
    raise AutomationError(
        said(
            "cadence kind must be interval, daily, weekly or monthly (no cron)",
            "errorsAutomations.config.cadenceKindIntervalDaily",
        )
    )


def _hhmm(raw: object) -> str:
    if not isinstance(raw, str) or not _TIME_RE.match(raw):
        raise AutomationError(
            said("time must be HH:MM (24-hour)", "errorsAutomations.config.timeHhMmHour")
        )
    return raw


def validate_trigger(raw: object, *, now: float | None = None) -> dict:
    t = _obj(
        raw,
        "trigger",
        {"kind", "at", "tz", "cadence", "webhook_id", "when", "once_per", "done_when"},
        {"kind"},
    )
    kind = _word(t["kind"], "trigger kind")
    if kind in RESERVED_TRIGGERS:
        raise AutomationError(
            said(
                f"the {kind} trigger is not available yet ({RESERVED_TRIGGERS[kind]} of #1201)",
                "errorsAutomations.config.triggerAvailableYet",
                kind=str(kind),
                phase=str(RESERVED_TRIGGERS[kind]),
            )
        )
    if kind == "manual":
        _obj(t, "a manual trigger", {"kind"})
        return {"kind": "manual"}
    if kind == "webhook":
        # A webhook picked from the list (#2221). The retired review loop's own (`scheme`, #2202)
        # is no longer a trigger: a stored one fails here, so its automation loads unreadable.
        _obj(
            t,
            "a webhook trigger",
            {"kind", "webhook_id", "when", "once_per", "done_when"},
            {"webhook_id"},
        )
        wid = t["webhook_id"]
        if not isinstance(wid, str) or not _ID_RE.match(wid):
            raise AutomationError(
                said(
                    "webhook_id must be a webhook id", "errorsAutomations.config.webhookIdWebhookId"
                )
            )
        # Which events it acts on (#2221 P2), and which values make a run's claim (#2222): each
        # only when chosen, so a stored trigger without them keeps its exact shape (and receipt).
        try:
            when = webhook_events.validate_conditions(t.get("when"))
            once = webhook_events.validate_once_per(t.get("once_per"))
            done = webhook_events.validate_done_when(t.get("done_when"), once)
        except webhook_events.EventError as e:
            raise AutomationError(error_text.of(e)) from None
        return {
            "kind": "webhook",
            "webhook_id": wid,
            **({"when": when} if when else {}),
            **({"once_per": once} if once else {}),
            **({"done_when": done} if done else {}),
        }
    if kind == "once":
        _obj(t, "a once trigger", {"kind", "at", "tz"}, {"at"})
        at = t["at"]
        if not isinstance(at, str) or not _AT_RE.match(at):
            raise AutomationError(
                said(
                    "at must be a local time YYYY-MM-DDTHH:MM",
                    "errorsAutomations.config.localTimeYyyyMm",
                )
            )
        try:
            datetime.strptime(at, "%Y-%m-%dT%H:%M")
        except ValueError:
            raise AutomationError(
                said("at is not a real date and time", "errorsAutomations.config.realDateTime")
            ) from None
        out = {"kind": "once", "at": at, "tz": _tz(t.get("tz"))}
        if now is not None and _once_fire_at(out) <= now:
            raise AutomationError(
                said("that time has already passed", "errorsAutomations.config.timeAlreadyPassed")
            )
        return out
    if kind == "schedule":
        _obj(t, "a schedule trigger", {"kind", "cadence", "tz"}, {"cadence"})
        return {"kind": "schedule", "cadence": _cadence(t["cadence"]), "tz": _tz(t.get("tz"))}
    raise AutomationError(
        said(
            "trigger kind must be once, schedule, manual or webhook",
            "errorsAutomations.config.triggerKindOnceSchedule",
        )
    )


# ---- action -------------------------------------------------------------------------------------


def _specialist_ref(raw: object, what: str) -> dict:
    """``{specialist_id, version}``: one specialist, pinned to one saved version."""
    r = _obj(raw, what, {"specialist_id", "version"}, {"specialist_id", "version"})
    sid = r["specialist_id"]
    if not isinstance(sid, str) or not _ID_RE.match(sid):
        raise AutomationError(
            said(
                f"{what}.specialist_id must be a specialist id",
                "errorsAutomations.config.specialistIdSpecialistId",
                what=str(what),
            )
        )
    return {"specialist_id": sid, "version": _int(r["version"], f"{what}.version", 1, 999_999)}


def validate_message(raw: object, what: str) -> dict:
    m = _obj(raw, what, {"text", "template_id", "values", "from_delivery"})
    if ("text" in m) == ("template_id" in m):
        raise AutomationError(
            said(
                f"{what} is either {{text}} or {{template_id, values}}",
                "errorsAutomations.config.textOrTemplate",
                what=str(what),
            )
        )
    if "text" in m:
        if "values" in m or "from_delivery" in m:
            raise AutomationError(
                said(
                    f"{what}: values go with a template",
                    "errorsAutomations.config.valuesGoTemplate",
                    what=str(what),
                )
            )
        text = _text(m["text"], f"{what} text", TEXT_MAX, multiline=True)
        if not text.strip():
            raise AutomationError(
                said(f"{what} text is empty", "errorsAutomations.config.textEmpty", what=str(what))
            )
        return {"text": text}
    tid = m["template_id"]
    if not isinstance(tid, str) or not tid or len(tid) > 200:
        raise AutomationError(
            said(
                f"{what}: template_id must be a template id",
                "errorsAutomations.config.templateIdTemplateId",
                what=str(what),
            )
        )
    values = m.get("values") or {}
    if not isinstance(values, dict) or len(values) > VALUES_MAX:
        raise AutomationError(
            said(
                f"{what}: values must be an object of at most {VALUES_MAX} fields",
                "errorsAutomations.config.valuesObjectMostFields",
                what=str(what),
                valuesMax=VALUES_MAX,
            )
        )
    clean: dict[str, str] = {}
    for k, v in values.items():
        if not isinstance(k, str) or not _FIELD_RE.fullmatch(k):
            raise AutomationError(
                said(
                    f"{what}: {k!r} is not a field name",
                    "errorsAutomations.config.fieldName",
                    what=str(what),
                    k=repr(k),
                )
            )
        clean[k] = _text(v, f"{what} value {k}", VALUE_MAX, multiline=True)
    # Template fields filled from each webhook delivery, typed (#2221 P2). Only when some are.
    try:
        mapped = webhook_events.validate_mapping(m.get("from_delivery"))
    except webhook_events.EventError as e:
        raise AutomationError(
            said_around(f"{what}: {e}", "errorsAutomations.config.forWhat", "e", e, what=str(what))
        ) from None
    both = sorted(set(mapped) & set(clean))
    if both:
        raise AutomationError(
            said(
                f"{what}: {both} has a fixed value and a value from the delivery",
                "errorsAutomations.config.fixedValueValueDelivery",
                what=str(what),
                both=str(both),
            )
        )
    out = {"template_id": tid, "values": dict(sorted(clean.items()))}
    return {**out, "from_delivery": mapped} if mapped else out


def _bypass(raw: object) -> bool:
    if not isinstance(raw, bool):
        raise AutomationError(
            said("bypass must be true or false", "errorsAutomations.config.bypassTrueFalse")
        )
    return raw


def validate_action(raw: object) -> dict:
    if isinstance(raw, dict) and raw.get("kind") == "plugin":
        # #2248 P2: the registry's plugin actions validate through their own reviewed module.
        from .actions import plugins

        return plugins.validate(raw)
    a = _obj(
        raw,
        "action",
        {
            "kind",
            "project_id",
            "instruction",
            "checklist_id",
            "autonomy",
            "engine",
            "model",
            "folder",
            "bypass",
            "message",
            "session_key",
            "specialist",
            "close_when_done",
        },
        {"kind"},
    )
    kind = _word(a["kind"], "action kind")
    if kind == "start_mission":
        _obj(
            a,
            "a start_mission action",
            {"kind", "project_id", "instruction", "checklist_id", "autonomy", "bypass"},
            {"project_id", "instruction"},
        )
        pid = a["project_id"]
        if not isinstance(pid, str) or not pid or len(pid) > 200:
            raise AutomationError(
                said(
                    "project_id must be a project id", "errorsAutomations.config.projectIdProjectId"
                )
            )
        # Still accepted, so a record approved before checklists were removed (#1653) loads and its
        # receipt (`scope_of` reads it) still matches. Nothing uses it to build the mission.
        checklist = a.get("checklist_id")
        if checklist is not None and (
            not isinstance(checklist, str) or not (checklist == ":none" or _ID_RE.match(checklist))
        ):
            raise AutomationError(
                said(
                    'checklist_id must be a checklist id, ":none" or null',
                    "errorsAutomations.config.checklistIdChecklistId",
                )
            )
        autonomy = _word(a.get("autonomy", "propose"), "autonomy")
        if autonomy not in AUTONOMY:
            raise AutomationError(
                said(
                    f"autonomy must be one of {list(AUTONOMY)}",
                    "errorsAutomations.config.autonomyOne",
                    choices=str(list(AUTONOMY)),
                )
            )
        return {
            "kind": kind,
            "project_id": pid,
            "instruction": validate_message(a["instruction"], "instruction"),
            "checklist_id": checklist,
            "autonomy": autonomy,
            # Stored only when chosen (#3022), so an action without it keeps its exact shape.
            **({"bypass": True} if _bypass(a.get("bypass", False)) else {}),
        }
    if kind == "start_session":
        _obj(
            a,
            "a start_session action",
            {
                "kind",
                "engine",
                "model",
                "folder",
                "bypass",
                "message",
                "specialist",
                "close_when_done",
            },
            {"engine", "folder", "message"},
        )
        engine = a["engine"]
        if not isinstance(engine, str) or not _ID_RE.match(engine):
            raise AutomationError(
                said("engine must be an engine id", "errorsAutomations.config.engineEngineId")
            )
        if a.get("model") is not None:
            # Launches can take a model since #1189, but an automation's consent does not cover
            # one yet: what a stored consent means when the model it named is later removed or
            # renamed is its own decision (a follow-up), and a field accepted here and ignored by
            # the runner would be consent to something that never runs. Null only, until then.
            raise AutomationError(
                said(
                    "choosing a model for an automation is not available yet",
                    "errorsAutomations.config.choosingModelAutomationAvailable",
                )
            )
        folder = _text(a["folder"], "folder", 4096)
        if not folder.startswith("/"):
            raise AutomationError(
                said(
                    "folder must be an absolute path", "errorsAutomations.config.folderAbsolutePath"
                )
            )
        bypass = _bypass(a.get("bypass", False))
        out = {
            "kind": kind,
            "engine": engine,
            "model": None,
            "folder": os.path.normpath(folder),
            "bypass": bypass,
            "message": validate_message(a["message"], "message"),
        }
        # The session runs AS a specialist (#2222), pinned to one version: its instructions,
        # skills, model and effort. Only when one was chosen, so a stored action without it keeps
        # its exact shape (and its consent receipt).
        if a.get("specialist") is not None:
            # A specialist's session may skip permission prompts when the operator approves the
            # automation so (#2405): the bypass is its own consented scope field either way.
            out["specialist"] = _specialist_ref(a["specialist"], "specialist")
        close = a.get("close_when_done", False)
        if not isinstance(close, bool):
            raise AutomationError(
                said(
                    "close_when_done must be true or false",
                    "errorsAutomations.config.closeWhenDoneTrue",
                )
            )
        if close:
            # Stored only when chosen, so an action without it keeps its exact shape (#2405).
            out["close_when_done"] = True
        return out
    if kind == "send_to_session":
        _obj(a, "a send_to_session action", {"kind", "session_key", "message"}, {"session_key"})
        key = a["session_key"]
        if not isinstance(key, str) or not key or len(key) > 300 or ":" not in key:
            raise AutomationError(
                said(
                    "session_key must be an engine-qualified session id",
                    "errorsAutomations.config.sessionKeyEngineQualified",
                )
            )
        if "message" not in a:
            raise AutomationError(
                said(
                    "a send_to_session action needs message",
                    "errorsAutomations.config.sendSessionActionNeeds",
                )
            )
        return {
            "kind": kind,
            "session_key": key,
            "message": validate_message(a["message"], "message"),
        }
    if kind == "tell_hq":
        # A message for the operator (#2221): a bell row whose reason is the rendered message, and
        # an HQ dispatch about it whose facts are the class and this automation's name only.
        _obj(a, "a tell_hq action", {"kind", "message"}, {"message"})
        return {"kind": kind, "message": validate_message(a["message"], "message")}
    raise AutomationError(
        said(
            f"action kind must be one of {list(ACTION_KINDS)}",
            "errorsAutomations.config.actionKindOne",
            kinds=str(list(ACTION_KINDS)),
        )
    )


def validate_policy(raw: object) -> dict:
    p = _obj(
        {} if raw is None else raw,
        "policy",
        {
            "concurrency",
            "max_concurrent",
            "max_runs_per_day",
            "pause_after_failures",
            "expires_at",
            "max_run_minutes",
        },
    )
    concurrency = _word(p.get("concurrency", "skip"), "concurrency")
    if concurrency not in CONCURRENCY:
        raise AutomationError(
            said(
                "concurrency must be skip or allow", "errorsAutomations.config.concurrencySkipAllow"
            )
        )
    if concurrency == "skip":
        if "max_concurrent" in p and p["max_concurrent"] != 1:
            raise AutomationError(
                said(
                    "max_concurrent goes with concurrency: allow",
                    "errorsAutomations.config.maxConcurrentGoesConcurrency",
                )
            )
        max_concurrent = 1
    else:
        max_concurrent = _int(p.get("max_concurrent", 2), "max_concurrent", 1, COUNT_BOUND)
    expires = p.get("expires_at")
    if expires is not None and (
        not isinstance(expires, int | float)
        or isinstance(expires, bool)
        # Compared BEFORE any float(): a huge JSON integer overflows the conversion, and `1e999`
        # parses as infinity, which `nan`-style comparisons would otherwise wave through.
        or not 0 < expires <= EXPIRES_MAX
        or not math.isfinite(expires)
    ):
        raise AutomationError(
            said(
                "expires_at must be a unix time before the year 10000, or null",
                "errorsAutomations.config.expiresUnixTimeBefore",
            )
        )
    out = {
        "concurrency": concurrency,
        "max_concurrent": max_concurrent,
        "max_runs_per_day": _int(
            p.get("max_runs_per_day", MAX_RUNS_PER_DAY_DEFAULT),
            "max_runs_per_day",
            1,
            COUNT_BOUND,
        ),
        "pause_after_failures": _int(
            p.get("pause_after_failures", PAUSE_AFTER_FAILURES_DEFAULT),
            "pause_after_failures",
            1,
            COUNT_BOUND,
        ),
        "expires_at": float(expires) if expires is not None else None,
    }
    # How long one run's session may stay open before it is stopped (#2653). Stored only when
    # set, so every policy without it keeps its exact shape. It is NOT part of the consent scope
    # (`scope_of` names the policy fields it covers): it starts nothing and reaches nothing, it
    # only ends a run, so setting it never asks for approval and never holds a running automation.
    if p.get("max_run_minutes") is not None:
        out["max_run_minutes"] = _int(p["max_run_minutes"], "max_run_minutes", 1, COUNT_BOUND)
    return out


def validate_name(raw: object) -> str:
    name = _text(raw, "name", NAME_MAX).strip()
    if not name:
        raise AutomationError(said("name is required", "errorsAutomations.config.nameRequired"))
    return name


_CONFIG = {"name", "trigger", "action"}


def validate_config(raw: object, *, now: float | None = None) -> dict:
    """A whole automation from a create body (or a patch merged onto the stored one). STRICT."""
    c = _obj(raw, "automation", {*_CONFIG, "policy"}, _CONFIG)
    out = {
        "name": validate_name(c["name"]),
        "trigger": validate_trigger(c["trigger"], now=now),
        "action": validate_action(c["action"]),
        "policy": validate_policy(c.get("policy")),
    }
    # What a webhook may start (#2221 P2): a new session, a message to a session, a message for
    # you, or a plugin that allows it. A mission from a webhook is a playbook run (#2221 P3, the
    # `run_playbook` plugin), never "Start a mission".
    trig, kind = out["trigger"], out["action"]["kind"]
    hook = trig["kind"] == "webhook"
    if hook and (
        kind not in WEBHOOK_ACTIONS
        or (kind == "plugin" and not _plugins().webhook_ok(out["action"]))
    ):
        raise AutomationError(
            said(
                "a webhook can start a session, message a session or tell HQ",
                "errorsAutomations.config.webhookActions",
            )
            if kind != "plugin"
            else said(
                "a webhook can start a session, message a session or tell HQ, but not this action",
                "errorsAutomations.config.webhookActionsPlugin",
            )
        )
    if trig.get("when") and not trig.get("webhook_id"):
        raise AutomationError(
            said(
                "conditions go with a webhook from the list",
                "errorsAutomations.config.conditionsGoWebhookList",
            )
        )
    if trig.get("done_when") and kind != "start_session":
        raise AutomationError(
            said(
                "only a session that is started can be run again (done_when)",
                "errorsAutomations.config.sessionStartedRunAgain",
            )
        )
    if mapping_of(out["action"]) and not hook:
        raise AutomationError(
            said(
                "only a webhook delivery can fill a value from the delivery",
                "errorsAutomations.config.webhookDeliveryFillValue",
            )
        )
    if "max_run_minutes" in out["policy"] and not limit_applies(out["action"]):
        # The limit is enforced by the sweep that closes a session when it is done (it reads the
        # same open runs), so it is only accepted where that sweep looks: never advertised for a
        # run it would not stop.
        raise AutomationError(
            said(
                "a run time limit needs “Close the session when it’s done” on an automation that "
                "starts a session",
                "errorsAutomations.config.runTimeLimitNeeds",
            )
        )
    return out


def limit_applies(action: dict) -> bool:
    """Whether `policy.max_run_minutes` is enforced for this action (#2653)."""
    return action.get("kind") == "start_session" and action.get("close_when_done") is True


def coerce_config(raw: object) -> dict | None:
    """LENIENT read of a stored config. ``None`` = unreadable, which the caller treats as nothing
    to run. A stored document that no longer validates never runs."""
    try:
        return validate_config(raw)
    except (AutomationError, TypeError, KeyError, ValueError, OverflowError):
        return None


# ---- cadence arithmetic -------------------------------------------------------------------------


def _local_instant(d: date, hhmm: str, tz: ZoneInfo) -> float:
    """The UTC instant a local calendar slot fires at.

    A local time the clock SKIPS (spring forward) fires at the next valid minute; a local time that
    occurs TWICE (fall back) fires at its first occurrence (``fold=0``). Found by round-tripping
    each candidate minute, so no zone's rules are assumed."""
    hh, mm = (int(x) for x in hhmm.split(":"))
    naive = datetime(d.year, d.month, d.day, hh, mm)
    for step in range(0, 24 * 60):
        cand = naive + timedelta(minutes=step)
        aware = cand.replace(tzinfo=tz, fold=0)
        if aware.astimezone(UTC).astimezone(tz).replace(tzinfo=None) == cand:
            return aware.timestamp()
    return naive.replace(tzinfo=tz).timestamp()  # pragma: no cover — no zone skips a whole day


def _interval_s(cadence: dict) -> int:
    return int(cadence["every"]) * (60 if cadence["unit"] == "minutes" else 3600)


def _once_fire_at(trigger: dict) -> float:
    d = datetime.strptime(trigger["at"], "%Y-%m-%dT%H:%M")
    return _local_instant(d.date(), trigger["at"][11:], ZoneInfo(trigger["tz"]))


def _calendar_day_slot(cadence: dict, d: date) -> bool:
    kind = cadence["kind"]
    if kind == "daily":
        return True
    if kind == "weekly":
        return WEEKDAYS[d.weekday()] in cadence["days"]
    if kind == "monthly":
        last = calendar.monthrange(d.year, d.month)[1]
        # A day the month does not have runs on its last day, once.
        return d.day == min(int(cadence["day"]), last)
    return False


#: Bound on how far back a collapsed backlog is enumerated. The count saturates rather than walking
#: years of calendar; what matters is that the backlog is ONE run, not its exact size.
BACKLOG_SCAN_DAYS = 400


def due_slots(trigger: dict, after: float, until: float) -> dict:
    """The slots with ``after < fire_at <= until``: ``{count, first, last}`` (each ``(slot, at)``).

    ``count`` is 0 when nothing is due. Calendar slots are enumerated day by day (bounded by
    ``BACKLOG_SCAN_DAYS``); interval slots are counted arithmetically, so a year of 5-minute slots
    costs nothing."""
    empty = {"count": 0, "first": None, "last": None}
    kind = trigger.get("kind")
    if until <= after:
        return empty
    if kind == "once":
        at = _once_fire_at(trigger)
        if after < at <= until:
            slot = (trigger["at"], at)
            return {"count": 1, "first": slot, "last": slot}
        return empty
    if kind != "schedule":
        return empty
    cadence = trigger["cadence"]
    if cadence["kind"] == "interval":
        period = _interval_s(cadence)
        lo = math.floor(after / period) + 1
        hi = math.floor(until / period)
        if hi < lo:
            return empty
        return {
            "count": hi - lo + 1,
            "first": (_utc_slot(lo * period), float(lo * period)),
            "last": (_utc_slot(hi * period), float(hi * period)),
        }
    tz = ZoneInfo(trigger["tz"])
    start = max(after, until - BACKLOG_SCAN_DAYS * 86400)
    d = datetime.fromtimestamp(start, tz).date() - timedelta(days=1)
    end = datetime.fromtimestamp(until, tz).date() + timedelta(days=1)
    count, first, last = 0, None, None
    while d <= end:
        if _calendar_day_slot(cadence, d):
            at = _local_instant(d, cadence["time"], tz)
            if after < at <= until:
                slot = (f"{d.isoformat()}T{cadence['time']}", at)
                count += 1
                first = first or slot
                last = slot
        d += timedelta(days=1)
    return {"count": count, "first": first, "last": last}


def _utc_slot(ts: float) -> str:
    return datetime.fromtimestamp(ts, UTC).strftime("%Y-%m-%dT%H:%MZ")


def next_slot(trigger: dict, after: float) -> tuple[str, float] | None:
    """The first slot strictly after ``after``, or None (a spent once, a manual trigger)."""
    kind = trigger.get("kind")
    if kind == "once":
        at = _once_fire_at(trigger)
        return (trigger["at"], at) if at > after else None
    if kind != "schedule":
        return None
    cadence = trigger["cadence"]
    if cadence["kind"] == "interval":
        period = _interval_s(cadence)
        k = math.floor(after / period) + 1
        return _utc_slot(k * period), float(k * period)
    tz = ZoneInfo(trigger["tz"])
    d = datetime.fromtimestamp(after, tz).date() - timedelta(days=1)
    for _ in range(800):
        if _calendar_day_slot(cadence, d):
            at = _local_instant(d, cadence["time"], tz)
            if at > after:
                return f"{d.isoformat()}T{cadence['time']}", at
        d += timedelta(days=1)
    return None


def runs_per_week(trigger: dict) -> float:
    """How often a trigger fires — the comparand for "a shorter interval" widening."""
    kind = trigger.get("kind")
    if kind != "schedule":
        return 0.0
    c = trigger["cadence"]
    if c["kind"] == "interval":
        return 7 * 86400 / _interval_s(c)
    if c["kind"] == "daily":
        return 7.0
    if c["kind"] == "weekly":
        return float(len(c["days"]))
    return 7 / 30.44


def local_day(ts: float, tz_name: str | None) -> str:
    tz = ZoneInfo(tz_name) if tz_name and _valid_tz(tz_name) else UTC
    return datetime.fromtimestamp(ts, tz).date().isoformat()


def day_bounds(ts: float, tz_name: str | None) -> tuple[float, float]:
    """The local day ``ts`` falls in, as ``[start, end)`` UTC instants — the daily cap's window."""
    tz = ZoneInfo(tz_name) if tz_name and _valid_tz(tz_name) else UTC
    d = datetime.fromtimestamp(ts, tz).date()
    start = datetime(d.year, d.month, d.day, tzinfo=tz).timestamp()
    n = d + timedelta(days=1)
    return start, datetime(n.year, n.month, n.day, tzinfo=tz).timestamp()


def trigger_tz(config: dict) -> str | None:
    return config.get("trigger", {}).get("tz")


# ---- pinned inputs ------------------------------------------------------------------------------


def _digest(obj: object) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def template_digest(template: dict) -> str:
    """A template's CONTENT revision: body, fields and images. Usage counters are not content."""
    return _digest(
        {"body": template["body"], "fields": template["fields"], "images": template["images"]}
    )


def _library_kinds(template: dict) -> dict[str, str]:
    """``{name: text|secret|missing}`` for every library field — a kind change is re-approval."""
    from . import template_vars

    names = sorted({f["name"] for f in template["fields"] if f["source"] == "library"})
    if not names:
        return {}
    try:
        text = template_vars.values()
        secret = template_vars.secret_state()
    except template_vars.ResolutionUnavailable as exc:
        raise PinsUnavailable(error_text.of(exc)) from None
    return {n: ("secret" if n in secret else "text" if n in text else "missing") for n in names}


def _plugins():
    from .actions import plugins

    return plugins


def message_of(action: dict) -> dict:
    """The action's message. A plugin action's (#2248 P2) is its P2a message, or ``{}`` when it
    carries none."""
    if action["kind"] == "plugin":
        return _plugins().message_of(action)
    return action.get("instruction") if action["kind"] == "start_mission" else action["message"]


def mapping_of(action: dict) -> dict:
    """What a webhook delivery fills (#2221 P2): the message's mapping for the five, the action's
    own ``from_delivery`` for a plugin action (#2248 P2)."""
    if action["kind"] == "plugin":
        return _plugins().mapping_of(action)
    return message_of(action).get("from_delivery") or {}


def _template_for(tid: str, display_templates: dict[str, dict] | None) -> dict:
    """A missing entry in a display snapshot stays missing. Save and run always read fresh."""
    from . import templates as tstore

    if display_templates is None:
        return tstore.get_template(tid)
    try:
        return display_templates[tid]
    except KeyError:
        raise tstore.TemplateNotFound(tid) from None


def compute_pins(config: dict, *, display_templates: dict[str, dict] | None = None) -> dict:
    """What the unattended input is bound to: the template's revision, its library variables'
    kinds and the working folder. Server-written; a client can never supply one."""
    from . import templates as tstore

    action = config["action"]
    pins: dict = {"template": None, "checklist": None}
    msg = message_of(action)
    if "template_id" in msg:
        try:
            t = _template_for(msg["template_id"], display_templates)
        except tstore.TemplateNotFound:
            pins["template"] = {"id": msg["template_id"], "missing": True}
        else:
            pins["template"] = {
                "id": t["id"],
                "updated_at": t["updated_at"],
                "digest": template_digest(t),
                "library": _library_kinds(t),
                "name": t.get("name"),
            }
    # No `checklist` pin any more: checklists were removed (#1653). A record approved before then
    # keeps its stored pin, read as-is by `scope_of`, and nothing compares it (`pins_drift`).
    if action["kind"] == "start_mission":
        pins["cwd"] = resolve_mission_cwd(action["project_id"])
    elif action["kind"] == "start_session":
        # The folder's IDENTITY, not its spelling: a symlink repointed after consent is a drift,
        # and the launch uses `real` (#1201 review).
        pins["cwd"] = folder_identity(action["folder"])
        if action.get("specialist"):
            pins["specialist"] = specialist_pin(action["specialist"])
    elif action["kind"] == "plugin":
        # What a plugin action is bound to beyond its config (#2248 P2): only when it has any, so
        # the five's pins keep their exact shape.
        extra = _plugins().pins(action)
        if extra is not None:
            pins["plugin"] = extra
    return pins


def _specialist_target(pins: dict) -> dict:
    """The pinned specialist as a consent target field: which one, which version, its effort."""
    spec = pins.get("specialist") or {}
    return {
        "id": spec.get("id"),
        "version": spec.get("version"),
        "name": spec.get("name"),
        "effort": spec.get("effort"),
    }


def specialist_pin(reviewer: dict) -> dict:
    """A specialist VERSION as it is now: what it runs on, and whether it can launch. A "Start a
    session" that runs as a specialist pins one (#2222 P2), and the launch fence reads it again
    (`automation_runner._specialist_still_pinned`). A specialist edited to a newer version,
    archived or deleted is a drift (re-approval)."""
    from . import specialists_store as sstore

    sid, n = reviewer["specialist_id"], int(reviewer["version"])
    try:
        v = sstore.version(sid, n)
    except sstore.NotFound:
        return {
            "id": sid,
            "version": n,
            "missing": said(
                "that specialist version no longer exists",
                "errorsAutomations.config.specialistVersionGone",
            ),
        }
    except sstore.StoreError as e:
        raise PinsUnavailable(
            said_around(
                f"the specialist could not be read ({e})",
                "errorsAutomations.config.specialistCouldRead",
                "e",
                e,
            ),
            transient=e.transient,
        ) from None
    try:
        current = sstore.get(sid)
    except sstore.StoreError as e:
        raise PinsUnavailable(
            said_around(
                f"the specialist could not be read ({e})",
                "errorsAutomations.config.specialistCouldRead",
                "e",
                e,
            ),
            transient=e.transient,
        ) from None
    out = {
        "id": sid,
        "version": n,
        "name": v.get("title") or sid,
        "engine": v.get("engine"),
        "model": v.get("model"),
        "effort": v.get("effort"),
    }
    if current.get("archived"):
        out["missing"] = "that specialist is archived"
    elif int((current.get("current") or {}).get("version") or n) != n:
        out["missing"] = "that specialist was edited to a newer version"
    return out


class PinsUnavailable(RuntimeError):
    """An input could not be RESOLVED right now (an unreadable store). Not a drift: the caller
    skips this check and retries, and nothing is paused for it. ``transient`` False (#2479): it
    will not resolve by waiting (a store from a newer build)."""

    def __init__(self, detail: str, *, transient: bool = True) -> None:
        super().__init__(detail)
        self.transient = transient


def folder_identity(path: str) -> dict:
    """``{path, real, dev, ino}`` — the directory's identity, so a folder replaced at the same
    name is a drift too. A path that no longer exists pins ``{path, missing}``."""
    real = os.path.realpath(path)
    try:
        st = os.stat(real)
    except FileNotFoundError:
        return {"path": path, "missing": "that folder no longer exists"}
    except OSError as e:
        raise PinsUnavailable(
            said(
                f"the folder could not be checked ({e.strerror})",
                "errorsAutomations.config.folderCouldChecked",
                strerror=str(e.strerror),
            )
        ) from None
    return {"path": path, "real": real, "dev": st.st_dev, "ino": st.st_ino}


def resolve_mission_cwd(project_id: str) -> dict:
    """The folder a mission for ``project_id`` would launch in NOW: ``{path, real}``, or
    ``{missing: reason}``. Pinned at consent, so a repointed project is a drift, not a new target
    the operator never saw (the manual route's "the path shown is the path launched")."""
    from . import missions
    from .routes import missions as mroutes

    try:
        _pid, cwd = mroutes._resolve_cwd(project_id)
    except missions.MissionError as e:
        if e.status >= 500:
            # The project store could not be READ: that is not "the project changed".
            raise PinsUnavailable(error_text.of(e)) from None
        return {"missing": error_text.of(e)}
    except Exception as e:  # noqa: BLE001 — an unreadable store is a retry, never a drift
        raise PinsUnavailable(
            said(
                f"the project could not be resolved ({type(e).__name__})",
                "errorsAutomations.config.projectCouldResolved",
                error=str(type(e).__name__),
            )
        ) from None
    if not cwd:
        return {"missing": "that project has no folder to work in"}
    return folder_identity(cwd)


def pins_drift(stored: dict, current: dict) -> str:
    """Why the current inputs differ from the approved ones, or ``""``."""
    st, ct = stored.get("template"), current.get("template")
    if (st or {}).get("digest") != (ct or {}).get("digest") or (st or {}).get("missing") != (
        ct or {}
    ).get("missing"):
        return "the template was edited since you approved this automation"
    if (st or {}).get("library") != (ct or {}).get("library"):
        return "a library variable the template uses changed kind or was removed"
    # The NAME and the saved revision are pinned too (#1252 review): the consent lines show the
    # name, and a send is fenced on the revision (`expected_updated_at`) — a rename with the same
    # content would otherwise be refused at every send with no approval ever offered.
    if (st or {}).get("name") != (ct or {}).get("name"):
        return "the template's name changed"
    if (st or {}).get("updated_at") != (ct or {}).get("updated_at"):
        return "the template was saved again since you approved this automation"
    # A stored `checklist` pin (approved before checklists were removed, #1653) is not compared:
    # the current pins never carry one, and the run no longer uses it.
    if stored.get("cwd") != current.get("cwd"):
        return "the working folder changed since you approved this automation"
    if stored.get("specialist") != current.get("specialist"):
        why = (current.get("specialist") or {}).get("missing")
        return why or "the specialist changed since you approved this automation"
    if "plugin" in stored or "plugin" in current:
        return _plugins().drift(stored, current)
    return ""


# ---- template checks ----------------------------------------------------------------------------


def template_has_secret(t: dict) -> bool:
    """Does template ``t`` carry a secret — a secret field, or a library variable that is one?"""
    return any(f["kind"] == "secret" for f in t["fields"]) or any(
        k == "secret" for k in _library_kinds(t).values()
    )


def check_template(config: dict) -> dict | None:
    """Refuse a template this action may not carry. Returns the template (or None for text).

    * A mission brief never carries a secret (#1090), so a mission action with a secret template
      is refused — at save, and again immediately before the mission is created.
    * A new session's brief is seeded through the launch path, which keeps the seed on disk; a
      secret template is refused there too. Only ``send_to_session`` delivers a secret, through the
      server-side ``template_send`` path.
    * A TYPED secret field would have to be stored here to be used unattended; it is refused (store
      it in the variable library instead).
    """
    from . import templates as tstore

    action = config["action"]
    msg = message_of(action)
    if "template_id" not in msg:
        return None
    try:
        t = tstore.get_template(msg["template_id"])
    except tstore.TemplateNotFound:
        raise AutomationError(
            said("unknown template", "errorsAutomations.config.unknownTemplate"), status=404
        ) from None
    fields = {f["name"]: f for f in t["fields"]}
    mapped = msg.get("from_delivery") or {}
    unknown = sorted((set(msg["values"]) | set(mapped)) - set(fields))
    if unknown:
        raise AutomationError(
            said(
                f"values for fields this template does not declare: {unknown}",
                "errorsAutomations.config.valuesFieldsTemplateDoes",
                unknown=str(unknown),
            )
        )
    for name in [*msg["values"], *mapped]:
        if fields[name]["source"] == "library":
            raise AutomationError(
                said(
                    f"{name} takes its value from the variable library",
                    "errorsAutomations.config.takesValueVariableLibrary",
                    name=str(name),
                )
            )
    for name in mapped:
        if fields[name]["kind"] == "secret":
            raise AutomationError(
                said(
                    f"{name} is a secret; a delivery never fills a secret",
                    "errorsAutomations.config.secretDeliveryNeverFills",
                    name=str(name),
                )
            )
    for f in t["fields"]:
        if f["kind"] == "secret" and f["source"] != "library":
            raise AutomationError(
                said(
                    f"{f['name']} is a typed secret, which an automation cannot keep; "
                    "store it in the variable library",
                    "errorsAutomations.config.typedSecretWhichAutomation",
                    name=str(f["name"]),
                )
            )
    secret = template_has_secret(t)
    if secret and action["kind"] == "plugin":
        raise AutomationError(_plugins().secret_refusal(action))
    if secret and action["kind"] == "start_mission":
        raise AutomationError(
            said(
                "a mission brief never carries a secret, so this template cannot start a mission",
                "errorsAutomations.config.missionBriefNeverCarries",
            )
        )
    if secret and action["kind"] == "start_session":
        raise AutomationError(
            said(
                "a template with a secret cannot be a new session's first message; "
                "use send to session instead",
                "errorsAutomations.config.templateSecretCannotNew",
            )
        )
    if secret and action["kind"] == "tell_hq":
        # The rendered message becomes a notification row's reason (#2221): a secret would sit in
        # the bell, its push and HQ's view of the row.
        raise AutomationError(
            said(
                "a template with a secret cannot be a message to HQ: it would be shown in your "
                "notifications",
                "errorsAutomations.config.templateSecretCannotMessage",
            )
        )
    return t


# ---- consent scope ------------------------------------------------------------------------------


def _content(action: dict) -> str:
    return _digest(message_of(action))


def action_bypass(action: dict) -> bool:
    """Whether the agents this action starts skip permission prompts: its own session, or the
    agents of the mission it starts (#3022). Nothing else starts an agent."""
    if action["kind"] == "plugin":
        return action.get("inputs", {}).get("bypass") is True
    return action["kind"] in ("start_session", "start_mission") and action.get("bypass") is True


def scope_of(config: dict, pins: dict) -> dict:
    """Everything the operator consents to, as one comparable document (#1201 §2)."""
    action, trigger, policy = config["action"], config["trigger"], config["policy"]
    target: dict = {}
    if action["kind"] == "start_mission":
        target = {
            "project_id": action["project_id"],
            "checklist_id": action.get("checklist_id"),
            "cwd": (pins.get("cwd") or {}).get("real"),
        }
    elif action["kind"] == "start_session":
        target = {"folder": action["folder"], "cwd": (pins.get("cwd") or {}).get("real")}
        if action.get("specialist"):
            # Only when one was chosen, so an existing receipt still matches its scope (#2222).
            target["specialist"] = _specialist_target(pins)
    elif action["kind"] == "tell_hq":
        # Nothing is started or typed into: the bell and HQ's dispatch are the whole effect.
        target = {}
    elif action["kind"] == "plugin":
        # #2248 P2: the destination, recipient or folder, as equality fields of the target.
        target = _plugins().target(action, pins)
    else:
        target = {"session_key": action["session_key"]}
    if action["kind"] == "start_session" and action.get("specialist"):
        # A specialist's session runs on what its pinned version names (#2222).
        engine = (pins.get("specialist") or {}).get("engine")
        model_id = (pins.get("specialist") or {}).get("model")
    else:
        engine, model_id = action.get("engine"), action.get("model")
    return {
        "version": 1,
        "action": action["kind"],
        "target": target,
        "engine": engine,
        "model": model_id,
        # For a mission (#3022): whether its agents skip, read at every launch of that mission
        # (`automations_store.mission_bypass`).
        "bypass": action_bypass(action),
        # #2405: present only when chosen, so every receipt written before it still matches.
        **(
            {"close_when_done": True}
            if action["kind"] == "start_session" and action.get("close_when_done") is True
            else {}
        ),
        "autonomy": action.get("autonomy"),
        "trigger": trigger["kind"],
        "cadence": trigger.get("cadence") or trigger.get("at"),
        "tz": trigger.get("tz"),
        "runs_per_week": round(runs_per_week(trigger), 6),
        "max_runs_per_day": policy["max_runs_per_day"],
        "concurrency": policy["concurrency"],
        "max_concurrent": policy["max_concurrent"],
        "pause_after_failures": policy["pause_after_failures"],
        "expires_at": policy["expires_at"],
        "content": _content(action),
        # What it sends, disclosed in the consent lines (`describe`): the text, or the template id
        # and its typed values. Never a secret — a typed secret cannot be stored.
        "message": message_of(action),
        "template_name": (pins.get("template") or {}).get("name"),
        "template": (pins.get("template") or {}).get("digest"),
        "template_library": (pins.get("template") or {}).get("library"),
        "checklist": (pins.get("checklist") or {}).get("digest"),
        "checklist_name": (pins.get("checklist") or {}).get("label")
        or (pins.get("checklist") or {}).get("id"),
        "checklist_default": bool((pins.get("checklist") or {}).get("default")),
        # Phase 3 fields, fixed here so a later phase widens against a real baseline.
        "webhook": trigger["kind"] == "webhook",
        # The template fields a delivery fills, typed (#2221 P2): a ladder — a new or changed
        # entry widens, a removed one narrows.
        "mapped": webhook_events.mapping_lines(mapping_of(action)),
        # Which webhook from the list (#2221): only for a webhook trigger, so the other triggers'
        # stored receipts (which have no such field) still equal their scope.
        **({"webhook_source": trigger["webhook_id"]} if trigger.get("webhook_id") else {}),
        # Which events it acts on (#2221 P2): an equality field, only when some were chosen.
        **({"when": trigger["when"]} if trigger.get("when") else {}),
        # What one run is claimed by (#2222): an equality field, only when some were chosen.
        **({"once_per": trigger["once_per"]} if trigger.get("once_per") else {}),
        # What says its work is done, so it runs again without it (#2481): only when chosen.
        **({"done_when": trigger["done_when"]} if trigger.get("done_when") else {}),
        # A plugin action's other inputs (#2248 P2): only for one, so the five's scopes keep their
        # exact shape and digest.
        **({"inputs": _plugins().data(action)} if action["kind"] == "plugin" else {}),
    }


#: The ONLY scope fields compared by direction (a ladder): narrowing them needs no consent. Every
#: other field is compared for EQUALITY, and a field the receipt lacks at all is a widening — so a
#: receipt that does not match the full current scope can only ever be replaced through consent
#: (#1252 review: a PATCH once refreshed a legacy receipt that predated `message`).
LADDER_FIELDS = (
    "bypass",
    "autonomy",
    "runs_per_week",
    "max_runs_per_day",
    "max_concurrent",
    "pause_after_failures",
    "expires_at",
    "webhook",
    "mapped",
)

#: How often a run may start again in all, retries included (`automations_store`'s tries less one).
RERUNS_MAX = 2

#: The operator's words for an equality field that changed (or that no receipt covers).
#: A field → the code of its "changed" sentence (`consent.changed.<code>`).
_CHANGED = {
    "action": "action",
    "target": "target",
    "engine": "agent",
    "model": "agent",
    "trigger": "trigger",
    "webhook_source": "webhook",
    "when": "when",
    "done_when": "doneWhen",
    "cadence": "schedule",
    "tz": "schedule",
    "concurrency": "concurrency",
    "content": "sends",
    "message": "sends",
    "inputs": "sends",
    "template": "template",
    "template_library": "template",
    "template_name": "template",
    "checklist": "checklist",
    "checklist_name": "checklist",
    "checklist_default": "checklist",
    "close_when_done": "closeWhenDone",
}

#: A name field and the content revision it names: a rename with the same revision is worded so.
_NAME_OF = {"template_name": "template", "checklist_name": "checklist"}
_NAME_WORD = {"template_name": "templateName", "checklist_name": "checklistName"}

#: A ladder field → the code of its sentence (`consent.widened.<code>`).
_LADDER_WORDS = {
    "bypass": "bypass",
    "autonomy": "autonomy",
    "runs_per_week": "runsPerWeek",
    "max_runs_per_day": "dailyCap",
    "max_concurrent": "concurrent",
    "pause_after_failures": "failures",
    "expires_at": "expires",
    "webhook": "webhookStarts",
    "mapped": "mapped",
}


def _num(v: object) -> float | None:
    return float(v) if isinstance(v, int | float) and not isinstance(v, bool) else None


def _ladder_widens(key: str, old: object, new: object) -> bool:
    """Whether ``new`` is further up ``key``'s ladder than ``old``. An unreadable value widens."""
    if key in ("bypass", "webhook"):
        return bool(new) and not bool(old)
    if key == "autonomy":
        return new is not None and _rank(new) > _rank(old)
    if key == "mapped":
        if not isinstance(new, list):
            return True
        return bool(set(map(str, new)) - set(map(str, old if isinstance(old, list) else [])))
    if key == "expires_at":
        if old is None:
            return False  # an old grant without an end already covers any end
        if new is None:
            return True  # the end was removed
        o, n = _num(old), _num(new)
        return o is None or n is None or n > o
    o, n = _num(old), _num(new)
    if o is None or n is None:
        return True
    return n > o + (1e-9 if key == "runs_per_week" else 0)


#: Scope fields that only a record approved before checklists were removed (#1653) can carry.
_RETIRED_CHECKLIST_FIELDS = frozenset({"checklist", "checklist_name", "checklist_default"})
#: What an edit of such a record changes, in the consent dialog's words.
CHECKLIST_RETIRED = (
    "checklists were removed: its missions now get AI-written, supervisor-judged objectives "
    "instead of the approved checklist"
)


def widened(old: dict | None, new: dict) -> list[str]:
    """Every way ``new`` exceeds ``old``. Empty = equal or narrower (no fresh consent needed).

    Unreadable or missing ``old`` widens by definition: no receipt covers anything. Only the
    `LADDER_FIELDS` may narrow without consent; every other field must be EQUAL, and a field the
    receipt does not have is a widening."""
    if not isinstance(old, dict) or old.get("version") != 1:
        return [_v("consent.changed.nothingApproved")]
    out: list[str] = []

    def add(words: str) -> None:
        if words not in out:
            out.append(words)

    for key in sorted(set(old) | set(new)):
        if key == "version":
            continue
        # Checklists were removed (#1653): a record approved with one carries its fields, and an
        # edit recomputes them as empty. That CHANGES what its missions are checked against —
        # AI-written, supervisor-judged objectives instead of the approved checklist — so it asks
        # for consent, said as what it is rather than "the checklist changed". (An unchanged
        # record still runs: its receipt matches its stored pins.)
        if key in _RETIRED_CHECKLIST_FIELDS and key in old and key in new and not new[key]:
            if old[key]:
                add(_v("consent.changed.checklistRetired"))
            continue
        if key == "target" and isinstance(old.get(key), dict) and isinstance(new.get(key), dict):
            if old[key].get("checklist_id") and not new[key].get("checklist_id"):
                o = {k: v for k, v in old[key].items() if k != "checklist_id"}
                n = {k: v for k, v in new[key].items() if k != "checklist_id"}
                if o == n:
                    add(_v("consent.changed.checklistRetired"))
                    continue
        if (
            key == "target"
            and isinstance(old.get(key), dict)
            and isinstance(new.get(key), dict)
            and (old[key].get("plugin") or new[key].get("plugin"))
        ):
            if old[key] != new[key]:
                for words in _plugins().target_changes(old[key], new[key]):
                    add(words)
            continue
        if key in LADDER_FIELDS:
            if key not in old or key not in new:
                add(_v(f"consent.widened.{_LADDER_WORDS[key]}"))
            elif _ladder_widens(key, old[key], new[key]):
                add(_v(f"consent.widened.{_LADDER_WORDS[key]}"))
            continue
        if key not in old or key not in new or old[key] != new[key]:
            if key in _NAME_OF and key in old and old.get(_NAME_OF[key]) == new.get(_NAME_OF[key]):
                # Only the NAME moved (its content revision is the same): still a change the lines
                # show, so still consent — but said as what it is.
                add(_v(f"consent.changed.{_NAME_WORD[key]}"))
            elif key in _CHANGED:
                add(_v(f"consent.changed.{_CHANGED[key]}"))
            else:
                add(_v("consent.changed.other", field=key))
    return out


_v = view_text.msg


def _rank(autonomy: object) -> int:
    return AUTONOMY.index(autonomy) if autonomy in AUTONOMY else -1


_WEEKDAYS = frozenset({"mon", "tue", "wed", "thu", "fri", "sat", "sun"})


def _cadence_words(cadence: object, tz: object) -> str:
    """The EXACT schedule: every field the digest holds, in words."""
    zone = f" ({tz})" if tz else ""
    if isinstance(cadence, str):
        m = re.match(r"^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$", cadence)
        if m:
            return _v("consent.schedule.onceOn", date=m.group(1), time=m.group(2), zone=zone)
        return _v("consent.schedule.onceAt", at=cadence, zone=zone)
    if not isinstance(cadence, dict):
        return _v("consent.schedule.raw", raw=repr(cadence), zone=zone)
    kind = cadence.get("kind")
    if kind == "interval" and cadence.get("unit") in ("minutes", "hours"):
        return _v(
            "consent.schedule.every",
            every=str(cadence.get("every")),
            unit=str(cadence.get("unit")),
            zone=zone,
        )
    if kind == "daily":
        return _v("consent.schedule.daily", time=str(cadence.get("time")), zone=zone)
    if kind == "weekly":
        days = view_text.joined(
            _v(f"consent.day.{d}") if d in _WEEKDAYS else str(d) for d in cadence.get("days") or []
        )
        return _v("consent.schedule.weekly", days=days, time=str(cadence.get("time")), zone=zone)
    if kind == "monthly":
        return _v(
            "consent.schedule.monthly",
            day=str(cadence.get("day")),
            time=str(cadence.get("time")),
            zone=zone,
        )
    return _v("consent.schedule.raw", raw=json.dumps(cadence, sort_keys=True), zone=zone)


def _local_time(ts: float, tz: object) -> str:
    name = tz if _valid_tz(tz) else host_timezone()
    return f"{datetime.fromtimestamp(ts, ZoneInfo(name)).strftime('%Y-%m-%d %H:%M:%S')} ({name})"


def _message_lines(
    scope: dict, preview: str | None = None, *, none_if_empty: bool = False
) -> list[str]:
    """What it sends, in full: plain text verbatim, or the template, its revision and every value.
    Secrets never appear — a typed secret cannot be stored, and a library secret is named only."""
    msg = scope.get("message")
    word = "instruction" if scope.get("action") == "start_mission" else "message"
    out: list[str] = []
    if isinstance(msg, dict) and "text" in msg:
        out.append(_v("consent.message.plain", kind=word, text=str(msg["text"])))
    elif isinstance(msg, dict) and "template_id" in msg:
        name = scope.get("template_name") or msg.get("template_id")
        rev = str(scope.get("template") or "unknown")
        out.append(
            _v(
                "consent.message.template",
                kind=word,
                name=str(name),
                id=str(msg.get("template_id")),
                revision=rev,
            )
        )
        for k, v in sorted((msg.get("values") or {}).items()):
            out.append(f"  {k} = {v}")
        for k, m in sorted((msg.get("from_delivery") or {}).items()):
            if not isinstance(m, dict):
                out.append(_v("consent.message.fromDeliveryRaw", name=str(k), raw=repr(m)))
                continue
            kind = m.get("type")
            if kind == "choice":
                out.append(
                    _v(
                        "consent.message.fromDeliveryChoice",
                        name=str(k),
                        path=str(m.get("path")),
                        choices=", ".join(map(str, m.get("choices") or [])),
                    )
                )
                continue
            out.append(
                _v(
                    "consent.message.fromDelivery",
                    name=str(k),
                    path=str(m.get("path")),
                    type=str(kind),
                )
            )
        if preview is not None:
            # The template as it would be sent NOW: its body with these values and the library's
            # text values filled in, and every secret as `[secret: name]` (`message_preview`).
            out.append(_v("consent.message.preview", kind=word, preview=preview))
    elif msg is not None and not (none_if_empty and msg == {}):
        out.append(_v("consent.message.raw", kind=word, raw=repr(msg)))
    if not (isinstance(msg, dict) and "template_id" in msg):
        if scope.get("template_name"):
            out.append(_v("consent.message.templateName", name=str(scope["template_name"])))
        if scope.get("template"):
            out.append(_v("consent.message.templateRevision", revision=str(scope["template"])))
    lib = scope.get("template_library")
    if lib and not isinstance(lib, dict):
        out.append(_v("consent.message.libraryRaw", raw=repr(lib)))
    for k, kind in sorted((lib if isinstance(lib, dict) else {}).items()):
        if kind == "secret":
            out.append(_v("consent.message.librarySecret", name=str(k)))
        elif kind == "missing":
            out.append(_v("consent.message.libraryMissing", name=str(k)))
        elif kind == "text":
            out.append(_v("consent.message.libraryText", name=str(k)))
        else:
            out.append(_v("consent.message.libraryOther", name=str(k), kind=repr(kind)))
    # The content's own fingerprint — what the digest binds — so two contents never read the same.
    if scope.get("content"):
        out.append(_v("consent.message.fingerprint", fingerprint=str(scope["content"])))
    return out


def message_preview(
    config: dict | None, *, display_templates: dict[str, dict] | None = None
) -> str | None:
    """A template action's message, rendered for the consent lines: the body with the automation's
    values and the library's TEXT values filled in, and every secret — typed or from the library —
    as ``[secret: name]``. No secret is read to build it. ``None`` for a plain-text message (its
    text is already in the lines) or an unreadable config; a template that cannot be rendered now
    says why instead."""
    if not config:
        return None
    msg = message_of(config["action"])
    if "template_id" not in msg:
        return None
    from . import template_send, template_vars
    from . import templates as tstore

    try:
        t = _template_for(msg["template_id"], display_templates)
        names = [f["name"] for f in t["fields"] if f["kind"] == "secret"]
        return template_send.render(
            t,
            msg["values"],
            library=template_vars.values(),
            secrets={n: template_send.mask(n) for n in names},
            secret_state=dict.fromkeys(names, "ok"),
        ).masked
    except tstore.TemplateNotFound:
        return _v("consent.message.templateGone")
    except (
        tstore.TemplateError,
        template_send.SendRefused,
        template_vars.ResolutionUnavailable,
    ) as e:
        return _v("consent.message.cantRender", why=str(getattr(e, "detail", None) or e))


#: The consent lines' message ids (`consent.json`, #2614 L2 H).
_A = "consent.automation."


def describe(scope: dict, preview: str | None = None) -> list[str]:
    """The scope in the operator's words — the consent dialog's lines, server-authored.

    **It discloses every field `scope_digest` covers** (#1201 PR B review): the consent dialog says
    "exactly this scope", so two scopes with different digests must never read the same. Pinned by
    `test_describe_discloses_every_field_the_digest_covers`, which mutates each field in turn — a
    new scope field that is not described here fails it."""
    lines: list[str] = []
    t = scope.get("target") or {}
    action = scope.get("action")
    mission = action == "start_mission"
    if mission:
        lines.append(
            _v(f"{_A}startsMission", project=str(t.get("project_id")), cwd=str(t.get("cwd")))
        )
    elif action == "start_session":
        where = str(t.get("folder"))
        if t.get("cwd") and t.get("cwd") != t.get("folder"):
            where = _v(f"{_A}resolvesTo", folder=where, cwd=str(t["cwd"]))
        lines.append(_v(f"{_A}startsSession", engine=str(scope.get("engine")), where=where))
        spec = t.get("specialist")
        if isinstance(spec, dict):
            values = {
                "name": str(spec.get("name") or spec.get("id")),
                "id": str(spec.get("id")),
                "version": str(spec.get("version")),
            }
            if spec.get("effort"):
                lines.append(_v(f"{_A}asSpecialist", effort=str(spec["effort"]), **values))
            else:
                lines.append(_v(f"{_A}asSpecialistDefault", **values))
    elif action == "send_to_session":
        lines.append(_v(f"{_A}typesInto", key=str(t.get("session_key"))))
        lines.append(_v(f"{_A}typesIntoRefused"))
    elif action == "plugin":
        lines.extend(_plugins().lines(scope))
    elif action == "tell_hq":
        lines.append(_v(f"{_A}tellsHq"))
        lines.append(_v(f"{_A}tellsHqNever"))
        if t:
            lines.append(_v(f"{_A}target", target=json.dumps(t, sort_keys=True)))
    else:
        lines.append(_v(f"{_A}action", action=str(action), target=json.dumps(t, sort_keys=True)))
    if mission and not scope.get("engine"):
        lines.append(_v(f"{_A}plannerChooses"))
    elif action != "start_session" and scope.get("engine"):
        lines.append(_v(f"{_A}agent", engine=str(scope["engine"])))
    if action == "start_session" or scope.get("model"):
        lines.append(
            _v(f"{_A}model", model=str(scope["model"]))
            if scope.get("model")
            else _v(f"{_A}modelDefault")
        )
    if scope.get("bypass"):
        lines.append(_v(f"{_A}bypassOn"))
    elif mission:
        lines.append(_v(f"{_A}bypassOffMission"))
    elif action == "start_session":
        lines.append(_v(f"{_A}bypassOff"))
    elif action == "plugin" and _plugins().starts_sessions(scope):
        # #2221 P3: a playbook run starts a mission's agents, so "starts no session" would lie.
        lines.append(_plugins().starts_sessions(scope))
    elif action in ("tell_hq", "plugin"):
        lines.append(_v(f"{_A}startsNone"))
    else:
        lines.append(_v(f"{_A}bypassUnchanged"))
    if scope.get("close_when_done"):
        # Its own line, after the bypass chain (#2405): never in place of one of its lines.
        lines.append(_v(f"{_A}closeWhenDone"))
    # A STORED checklist (approved before checklists were removed, #1653) is still disclosed, since
    # every digest field changes the consent lines, but as what it is now: removed and not used.
    # Nothing the run does comes from it, so these lines must never read as a promise.
    cid = t.get("checklist_id")
    if (
        scope.get("checklist_default")
        or cid
        or scope.get("checklist")
        or scope.get("checklist_name")
    ):
        name = scope.get("checklist_name")
        label: str
        if scope.get("checklist_default"):
            label = (
                _v(f"{_A}checklistWasDefault", name=str(name)) if name else _v(f"{_A}checklistNone")
            )
        elif cid == ":none":
            label = _v(f"{_A}checklistNone")
        elif name and cid and name != cid:
            label = f"{name} ({cid})"
        else:
            label = str(name or cid)
        lines.append(_v(f"{_A}checklist", label=label))
        if scope.get("checklist"):
            lines.append(_v(f"{_A}checklistRevision", revision=str(scope["checklist"])))
    if scope.get("autonomy") is not None:
        level = {
            "propose": "autonomyPropose",
            "dispatch": "autonomyDispatch",
            "dispatch_auto_choose": "autonomyChoose",
        }.get(str(scope.get("autonomy")))
        lines.append(
            _v(f"{_A}{level}")
            if level
            else _v(f"{_A}autonomy", autonomy=str(scope.get("autonomy")))
        )
    if action == "plugin":
        # A plugin without a message (#2248 P2) still discloses every message field the digest
        # holds; only the empty message itself is not a line.
        lines.extend(_message_lines(scope, preview, none_if_empty=True))
    else:
        lines.extend(_message_lines(scope, preview))
    trig = scope.get("trigger")
    if trig in ("schedule", "once"):
        lines.append(_cadence_words(scope.get("cadence"), scope.get("tz")))
    elif trig == "webhook" and scope.get("webhook_source"):
        from . import webhooks

        wid = str(scope["webhook_source"])
        lines.append(_v(f"{_A}webhookStarts", name=str(webhooks.name_of(wid)), id=wid))
        when = scope.get("when")
        if isinstance(when, list) and when:
            lines.append(_v(f"{_A}whenAll"))
            for c in when:
                if isinstance(c, dict):
                    lines.append(view_text.joined(("  ", webhook_events.describe_condition(c)), ""))
                else:
                    lines.append(f"  {c!r}")
        once = scope.get("once_per")
        if isinstance(once, list) and once:
            lines.append(_v(f"{_A}oncePer", fields=", ".join(str(p) for p in once)))
        done = scope.get("done_when")
        if isinstance(done, dict):
            lines.append(_v(f"{_A}doneWhen", n=str(RERUNS_MAX)))
            for c in done.get("when") or []:
                lines.append(
                    view_text.joined(("  ", webhook_events.describe_condition(c)), "")
                    if isinstance(c, dict)
                    else f"  {c!r}"
                )
            lines.append(
                _v(f"{_A}doneWhenSame", fields=", ".join(str(p) for p in done.get("same") or []))
            )
            lines.append(_v(f"{_A}doneWhenVerdict"))
    elif trig == "webhook":
        lines.append(_v(f"{_A}anyWebhook"))
    elif trig == "manual":
        lines.append(_v(f"{_A}manual"))
    else:
        lines.append(_v(f"{_A}trigger", trigger=str(trig)))
    if trig == "manual" and (scope.get("cadence") or scope.get("tz")):
        lines.append(
            _v(f"{_A}scheduleFields", cadence=repr(scope.get("cadence")), tz=str(scope.get("tz")))
        )
    rpw = scope.get("runs_per_week") or 0
    if rpw:
        lines.append(_v(f"{_A}runsPerWeek", n=f"{rpw:g}"))
    lines.append(_v(f"{_A}perDay", n=str(scope.get("max_runs_per_day"))))
    most = str(scope.get("max_concurrent"))
    if scope.get("concurrency") == "allow":
        lines.append(_v(f"{_A}concurrentAllow", n=most))
    elif scope.get("concurrency") != "skip":
        lines.append(_v(f"{_A}concurrentOther", mode=repr(scope.get("concurrency")), n=most))
    elif scope.get("max_concurrent") == 1:
        lines.append(_v(f"{_A}concurrentSkip"))
    else:
        lines.append(_v(f"{_A}concurrentSkipMax", n=most))
    lines.append(_v(f"{_A}pausesAfter", n=str(scope.get("pause_after_failures"))))
    exp = scope.get("expires_at")
    if isinstance(exp, int | float) and not isinstance(exp, bool):
        lines.append(_v(f"{_A}stopsOn", when=_local_time(float(exp), scope.get("tz"))))
    elif exp is None:
        lines.append(_v(f"{_A}runsUntilOff"))
    else:
        lines.append(_v(f"{_A}stopsAt", raw=repr(exp)))
    if scope.get("webhook") and trig != "webhook":
        lines.append(_v(f"{_A}webhookCan"))
    if scope.get("mapped"):
        lines.append(_v(f"{_A}webhookFills", fields=", ".join(map(str, scope["mapped"]))))
    return lines
