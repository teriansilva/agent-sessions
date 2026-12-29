"""HQ on its own: standing instructions, the switch and the optional stricter row (#2726, epic
#2494 P13: I1, I2, I7–I9 of #2494 comment 162291, approved in 162430; R1–R13 of comment 162544,
which replace I3–I6).

One document, ``<ask store>/initiative.json`` (0600, atomic replace, one lock), written ONLY by
the Commander through ``routes/hq_initiative.py`` (login, CSRF, Origin; an in-process request,
which is how every HQ operation reaches a route, is refused). HQ reads it; it can never write it.

* **settings** — ``enabled`` (the switch *HQ acts on its own*, off by default; turning it on is the
  consent), ``strict`` (R2: off by default, so a turn HQ starts itself uses the Commander's own
  Authority block; on, it uses ``classes``, the stricter row: :data:`CLASSES`, with external,
  widens and runs commands never stored and never acting), ``digest_at`` (R10: the optional daily
  digest's time, ``None`` = no digest), ``consent`` (``{"fingerprint", "at"}``, set when the
  switch turns on) and ``revision``. Budgets are not here: R8's sliding windows belong to the
  safeguard layer (Lane G of #2494).
* **instructions** — at most :data:`INSTRUCTIONS_MAX`: ``id``, ``title``, ``text`` (what HQ
  should do, in the Commander's words), ``triggers`` (I2), ``projects`` (what it watches and
  routes to, I1; with the stricter row on, the only projects it may act in), ``paused``,
  ``revision``, ``created_at``, ``updated_at``.

**Consent (I7).** A self-started turn has no login behind it. It runs on the instruction's
consent: the instruction's revision, this document's settings revision, the Commander's
``hq_authority`` revision, and the password the switch was turned on under. The last is kept as
an HMAC of the password hash under the app's secret (:func:`fingerprint`), never the hash itself;
a password change makes :func:`consent_valid` false, so nothing starts and nothing acts until the
Commander turns the switch on again.

**Fail closed.** A missing document reads as the defaults (off). One that can't be parsed, or whose
settings, instructions or triggers don't match the schema exactly, is unreadable: it reads as off
for every reader and refuses every write (503), so a damaged file is never overwritten by a save.
Text passes ``ask_store.shown_text``: known secrets redacted.

Nothing here starts a turn: the trigger loop and the self-started turn are slice 2 of #2726.
"""

from __future__ import annotations

import contextlib
import hmac
import json
import re
import secrets
import time
from collections.abc import Callable
from pathlib import Path

from . import ask_store
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said, said_with

ASK, ACT = "ask", "act"
#: The stricter row's classes (R2, optional, off by default). External, widens and runs commands
#: are locked on it: always a card while the row is on, never stored here.
CLASSES = ("reversible", "starts", "destructive")
LOCKED = ("external", "widens", "runs_commands")
#: The stricter row's values when it is turned on: reversible and starts act, destructive asks.
DEFAULT_CLASSES = {"reversible": ACT, "starts": ACT, "destructive": ASK}
_SETTINGS_KEYS = {"enabled", "strict", "classes", "digest_at", "consent", "revision"}
_INSTRUCTION_KEYS = {
    "id",
    "title",
    "text",
    "triggers",
    "projects",
    "paused",
    "revision",
    "created_at",
    "updated_at",
}
INSTRUCTIONS_MAX = 20
TITLE_MAX = 80
TEXT_MAX = 2_000
TRIGGERS_MAX = 4
PROJECTS_MAX = 8
#: The trigger kinds (I2). ``follow_up`` is P14's and watched sources wait for #2603 P6.
#: ``mail`` (#2869): new mail in one folder the Commander ticked, ``{connector, folder}``.
TRIGGER_KINDS = ("schedule", "session_finished", "session_needs_you", "notification", "mail")
EVERY = ("day", "weekday", "week", "month", "hours")
_HHMM = re.compile(r"\A([01][0-9]|2[0-3]):([0-5][0-9])\Z")
_ID = re.compile(r"\Ain_[0-9a-f]{12}\Z")
_CONNECTOR_ID = re.compile(r"\Ac_[0-9a-f]{12}\Z")
_PROJECT_ID = re.compile(r"\A[A-Za-z0-9_.:-]{1,128}\Z")
#: The consent's fingerprint as :func:`fingerprint` writes it.
_FINGERPRINT = re.compile(r"\A[0-9a-f]{32}\Z")
#: Whether this version starts turns on its own (#2726 slice 2: `hq_initiative_turns`). False keeps
#: the switch, the row and the instructions and starts nothing.
RUNS = True
#: Why a credential-shaped instruction is refused (it would be withheld whole, `ask_store`).


class InitiativeError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def path() -> Path:
    return ask_store.root() / "initiative.json"


# ---- the password the consent was given under (I7) ----------------------------------------------


def fingerprint() -> str:
    """The consent's binding: ``hq_identity.fingerprint("hq-initiative")``, an HMAC of the live
    password hash under the app secret, or "" when the auth is unbound or unreadable. Never the
    hash: the document holds nothing that verifies a password."""
    from . import hq_identity

    return hq_identity.fingerprint("hq-initiative")


# ---- reading ------------------------------------------------------------------------------------


def _default_settings() -> dict:
    return {
        "enabled": False,
        "strict": False,
        "classes": dict(DEFAULT_CLASSES),
        "digest_at": None,
        "consent": None,
        "revision": 0,
    }


def _whole(value: object, low: int, high: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high


def _time(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and value >= 0


def _stored_settings(raw: object) -> dict | None:
    """The settings exactly as this module writes them, or None."""
    if not isinstance(raw, dict) or set(raw) != _SETTINGS_KEYS:
        return None
    classes, at, consent = raw["classes"], raw["digest_at"], raw["consent"]
    if (
        not isinstance(raw["enabled"], bool)
        or not isinstance(raw["strict"], bool)
        or not isinstance(classes, dict)
        or set(classes) != set(CLASSES)
        or any(v not in (ASK, ACT) for v in classes.values())
        or not (at is None or (isinstance(at, str) and _HHMM.match(at)))
        or not _whole(raw["revision"], 0, 10**12)
    ):
        return None
    if consent is not None and not (
        isinstance(consent, dict)
        and set(consent) == {"fingerprint", "at"}
        and isinstance(consent["fingerprint"], str)
        and _FINGERPRINT.match(consent["fingerprint"])
        and _time(consent["at"])
    ):
        return None
    return {
        **raw,
        "classes": dict(classes),
        "consent": None if consent is None else dict(consent),
    }


def _stored_instruction(i: object) -> bool:
    """An instruction exactly as this module writes it: every field, every trigger valid."""
    if not isinstance(i, dict) or set(i) != _INSTRUCTION_KEYS:
        return False
    if not (
        isinstance(i["id"], str)
        and _ID.match(i["id"])
        and isinstance(i["title"], str)
        and 0 < len(i["title"]) <= TITLE_MAX
        and isinstance(i["text"], str)
        and 0 < len(i["text"]) <= TEXT_MAX
        and isinstance(i["paused"], bool)
        and _whole(i["revision"], 1, 10**12)
        and _time(i["created_at"])
        and _time(i["updated_at"])
        and isinstance(i["projects"], list)
        and 1 <= len(i["projects"]) <= PROJECTS_MAX
        and all(isinstance(p, str) and _PROJECT_ID.match(p) for p in i["projects"])
    ):
        return False
    try:
        return _triggers(i["triggers"]) == i["triggers"]
    except InitiativeError:
        return False


def _load_strict() -> dict:
    """The document, or the defaults when there is none. Raises :class:`InitiativeError` (503)
    when it exists and can't be read or doesn't match the schema exactly: a write must never
    replace what it could not read, nor drop a row it did not understand."""
    unreadable = InitiativeError(
        503,
        said(
            "HQ's standing instructions could not be read",
            "errorsHqSettings.initiative.hqStandingInstructionsCould",
        ),
    )
    try:
        data = path().read_bytes()
    except FileNotFoundError:
        return {"settings": _default_settings(), "instructions": []}
    except OSError:
        raise unreadable from None
    try:
        raw = json.loads(data)
    except ValueError:
        raise unreadable from None
    if not isinstance(raw, dict) or set(raw) != {"settings", "instructions"}:
        raise unreadable
    settings, rows = _stored_settings(raw["settings"]), raw["instructions"]
    if settings is None or not isinstance(rows, list) or len(rows) > INSTRUCTIONS_MAX:
        raise unreadable
    if not all(_stored_instruction(i) for i in rows):
        raise unreadable
    if len({i["id"] for i in rows}) != len(rows):
        raise unreadable
    return {"settings": settings, "instructions": rows}


def load() -> dict | None:
    """The document as stored, or None when it can't be read (every reader then treats HQ on its
    own as off). Blocking."""
    try:
        return _load_strict()
    except InitiativeError:
        return None


def consent_valid(settings: dict) -> bool:
    """Whether the switch's consent still holds: on, and given under the live password."""
    consent = settings.get("consent")
    if not settings.get("enabled") or not isinstance(consent, dict):
        return False
    live = fingerprint()
    return bool(live) and hmac.compare_digest(str(consent.get("fingerprint") or ""), live)


def state_of(settings: dict) -> str:
    """``off``, ``on`` or ``needs_consent`` (on, but the password changed since)."""
    if not settings.get("enabled"):
        return "off"
    return "on" if consent_valid(settings) else "needs_consent"


def acts(settings: dict, klass: str) -> bool:
    """Whether ``klass`` acts on a self-started turn under the stricter row (R2, used only while
    ``strict`` is on). Locked classes and anything unknown never do; nothing acts while the
    consent does not hold."""
    return (
        klass in CLASSES
        and settings.get("classes", {}).get(klass) == ACT
        and state_of(settings) == "on"
    )


def get(iid: str) -> dict | None:
    doc = load()
    if doc is None:
        return None
    return next((i for i in doc["instructions"] if i["id"] == iid), None)


# ---- schedules ----------------------------------------------------------------------------------


def _at(trigger: dict) -> tuple[int, int]:
    m = _HHMM.match(str(trigger.get("at") or "00:00"))
    return (int(m.group(1)), int(m.group(2))) if m else (0, 0)


def next_due(trigger: dict, after: float) -> float | None:
    """The first time strictly after ``after`` a schedule trigger falls due, in the host's local
    time, or None for a trigger that is not a schedule."""
    if trigger.get("kind") != "schedule":
        return None
    every = trigger.get("every")
    if every == "hours":
        step = int(trigger.get("hours") or 1) * 3600
        return (int(after) // step + 1) * step
    hour, minute = _at(trigger)
    base = time.localtime(after)
    for days in range(0, 400):
        y, mo, d = base.tm_year, base.tm_mon, base.tm_mday + days
        # Normalised by mktime: day 32 is the next month's first.
        ts = time.mktime((y, mo, d, hour, minute, 0, 0, 0, -1))
        if ts <= after:
            continue
        lt = time.localtime(ts)
        if every == "weekday" and lt.tm_wday >= 5:
            continue
        if every == "week" and lt.tm_wday != int(trigger.get("day") or 1) - 1:
            continue
        if every == "month" and lt.tm_mday != int(trigger.get("day") or 1):
            continue
        return ts
    return None


# ---- validation ---------------------------------------------------------------------------------


def _guarded(value: object, cap: int, what: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise InitiativeError(
            422,
            said_with(f"{what} is required", "errorsHqSettings.initiative.required", "what", what),
        )
    text = value.strip()
    if len(text) > cap:
        raise InitiativeError(
            422,
            said_with(
                f"{what} is at most {cap} characters",
                "errorsHqSettings.initiative.atMost",
                "what",
                what,
                cap=str(cap),
            ),
        )
    try:
        return ask_store.shown_text(text, cap)
    except ask_store.StoreRefused:
        raise InitiativeError(
            503,
            said(
                "the text could not be checked for secrets just now",
                "errorsHqSettings.initiative.textCouldCheckedSecrets",
            ),
        ) from None


def _trigger(raw: object) -> dict:
    if not isinstance(raw, dict) or raw.get("kind") not in TRIGGER_KINDS:
        raise InitiativeError(
            422,
            said(
                "a trigger's kind is one of " + ", ".join(TRIGGER_KINDS),
                "errorsHqSettings.initiative.triggerKinds",
                kinds=", ".join(TRIGGER_KINDS),
            ),
        )
    kind = raw["kind"]
    if kind == "mail":
        from .connector_imap import valid_folder

        if (
            set(raw) != {"kind", "connector", "folder"}
            or not isinstance(raw["connector"], str)
            or not _CONNECTOR_ID.match(raw["connector"])
            or not valid_folder(raw["folder"])
        ):
            raise InitiativeError(
                422,
                said(
                    "a mail trigger names a mailbox and one of its folders",
                    "errorsHqSettings.initiative.mailTriggerNamesMailbox",
                ),
            )
        return {"kind": kind, "connector": raw["connector"], "folder": raw["folder"]}
    if kind != "schedule":
        if set(raw) != {"kind"}:
            raise InitiativeError(
                422,
                said(
                    f"a {kind} trigger has no other fields",
                    "errorsHqSettings.initiative.triggerNoFields",
                    kind=str(kind),
                ),
            )
        return {"kind": kind}
    allowed = {"kind", "every", "at", "day", "hours"}
    if set(raw) - allowed or raw.get("every") not in EVERY:
        raise InitiativeError(
            422,
            said(
                "a schedule's every is one of " + ", ".join(EVERY),
                "errorsHqSettings.initiative.scheduleEvery",
                every=", ".join(EVERY),
            ),
        )
    every = raw["every"]
    out: dict = {"kind": "schedule", "every": every}
    if every == "hours":
        hours = raw.get("hours")
        if not isinstance(hours, int) or isinstance(hours, bool) or not 1 <= hours <= 24:
            raise InitiativeError(
                422,
                said(
                    "hours is a whole number from 1 to 24",
                    "errorsHqSettings.initiative.hoursWholeNumber",
                ),
            )
        out["hours"] = hours
        return out
    at = raw.get("at")
    if not isinstance(at, str) or not _HHMM.match(at):
        raise InitiativeError(
            422, said("at is a time like 09:00", "errorsHqSettings.initiative.timeLike")
        )
    out["at"] = at
    if every in ("week", "month"):
        top = 7 if every == "week" else 28
        day = raw.get("day")
        if not isinstance(day, int) or isinstance(day, bool) or not 1 <= day <= top:
            raise InitiativeError(
                422,
                said(
                    f"day is a whole number from 1 to {top}",
                    "errorsHqSettings.initiative.dayWholeNumber",
                    top=str(top),
                ),
            )
        out["day"] = day
    return out


def _triggers(raw: object) -> list[dict]:
    if not isinstance(raw, list) or not 1 <= len(raw) <= TRIGGERS_MAX:
        raise InitiativeError(
            422,
            said(
                f"name 1 to {TRIGGERS_MAX} triggers",
                "errorsHqSettings.initiative.nameTriggers",
                triggersMax=TRIGGERS_MAX,
            ),
        )
    out = [_trigger(t) for t in raw]
    if len({json.dumps(t, sort_keys=True) for t in out}) != len(out):
        raise InitiativeError(
            422, said("a trigger is named twice", "errorsHqSettings.initiative.triggerNamedTwice")
        )
    return out


def _mail_ok(triggers: list[dict], had: list[dict]) -> None:
    """A mail trigger names a folder that is ticked for HQ when it is saved (one the instruction
    already had stays: the check for new mail reads the tick each time)."""
    from . import hq_mail_watch

    for t in triggers:
        if t["kind"] == "mail" and t not in had:
            if not hq_mail_watch.ticked(t["connector"], t["folder"]):
                raise InitiativeError(
                    422,
                    said(
                        "tick that mail folder for HQ first, in Connectors",
                        "errorsHqSettings.initiative.tickMailFolderHq",
                    ),
                )


def _projects(raw: object, known: Callable[[], set[str]]) -> list[str]:
    if not isinstance(raw, list) or not 1 <= len(raw) <= PROJECTS_MAX:
        raise InitiativeError(
            422,
            said(
                f"name 1 to {PROJECTS_MAX} projects",
                "errorsHqSettings.initiative.nameProjects",
                projectsMax=PROJECTS_MAX,
            ),
        )
    if any(not isinstance(p, str) or not _PROJECT_ID.match(p) for p in raw):
        raise InitiativeError(
            422, said("a project is named by its id", "errorsHqSettings.initiative.projectNamedId")
        )
    if len(set(raw)) != len(raw):
        raise InitiativeError(
            422, said("a project is named twice", "errorsHqSettings.initiative.projectNamedTwice")
        )
    missing = [p for p in raw if p not in known()]
    if missing:
        raise InitiativeError(
            422,
            said(
                "no such project: " + ", ".join(missing),
                "errorsHqSettings.initiative.noSuchProject",
                projects=", ".join(missing),
            ),
        )
    return list(raw)


def _known_projects() -> set[str]:
    from . import projects

    return {pid for pid, p in projects.load().items() if not getattr(p, "archived", False)}


def _instruction_fields(body: dict, known: Callable[[], set[str]]) -> dict:
    return {
        "title": _guarded(
            body.get("title"), TITLE_MAX, said("a name", "errorsHqSettings.initiative.whatName")
        ),
        "text": _guarded(
            body.get("text"),
            TEXT_MAX,
            said("what HQ should do", "errorsHqSettings.initiative.whatText"),
        ),
        "triggers": _triggers(body.get("triggers")),
        "projects": _projects(body.get("projects"), known),
        "paused": body.get("paused") is True,
    }


def _revision(body: dict) -> int:
    rev = body.get("revision")
    if not isinstance(rev, int) or isinstance(rev, bool) or rev < 0:
        raise InitiativeError(
            422,
            said(
                "revision must be the revision you read",
                "errorsHqSettings.initiative.revisionRevisionYouRead",
            ),
        )
    return rev


# ---- writing ------------------------------------------------------------------------------------


@contextlib.contextmanager
def _locked():
    ask_store.root().mkdir(parents=True, exist_ok=True, mode=0o700)
    with json_write_lock(path()):
        yield _load_strict()


def _save(doc: dict) -> None:
    atomic_write_json(path(), doc, mode=0o600)


def view() -> dict:
    """What Settings shows. An unreadable document reads as off, said so."""
    doc = load()
    unreadable = doc is None
    doc = doc or {"settings": _default_settings(), "instructions": []}
    s = doc["settings"]
    now = time.time()
    rows = []
    for i in doc["instructions"]:
        dues = [d for t in i["triggers"] if (d := next_due(t, now)) is not None]
        rows.append({**i, "next_due": min(dues) if dues else None})
    return {
        "enabled": s["enabled"],
        "state": state_of(s),
        "strict": s["strict"],
        "classes": dict(s["classes"]),
        "locked": list(LOCKED),
        "digest_at": s["digest_at"],
        "revision": s["revision"],
        "unreadable": unreadable,
        # Whether this version starts turns on its own at all (#2726 slice 2: the triggers and
        # the self-started turn). Settings says so when it does not.
        "runs": RUNS,
        "instructions": rows,
        "limits": {
            "instructions": INSTRUCTIONS_MAX,
            "title": TITLE_MAX,
            "text": TEXT_MAX,
            "triggers": TRIGGERS_MAX,
            "projects": PROJECTS_MAX,
        },
    }


def update_settings(body: object) -> dict:
    """The Commander's settings write: ``{"revision"}`` plus any of ``enabled``, ``strict``,
    ``classes``, ``digest_at`` (a time, or None for no digest); a compare-and-set on the settings
    revision (409 when stale).
    Turning the switch on records the consent under the live password (I7); turning it off
    clears it. Blocking."""
    if not isinstance(body, dict) or set(body) - {
        "revision",
        "enabled",
        "strict",
        "classes",
        "digest_at",
    }:
        raise InitiativeError(
            422,
            said(
                "send revision with enabled, strict, classes or digest_at",
                "errorsHqSettings.initiative.sendRevisionEnabledStrict",
            ),
        )
    rev = _revision(body)
    if len(body) < 2:
        raise InitiativeError(
            422, said("send something to change", "errorsHqSettings.initiative.sendSomethingChange")
        )
    patch: dict = {}
    if "enabled" in body:
        if not isinstance(body["enabled"], bool):
            raise InitiativeError(
                422, said("enabled is true or false", "errorsMcp.registry.enabledBool")
            )
        patch["enabled"] = body["enabled"]
    if "strict" in body:
        if not isinstance(body["strict"], bool):
            raise InitiativeError(
                422, said("strict is true or false", "errorsHqSettings.initiative.strictTrueFalse")
            )
        patch["strict"] = body["strict"]
    if "classes" in body:
        raw = body["classes"]
        if (
            not isinstance(raw, dict)
            or not raw
            or set(raw) - set(CLASSES)
            or any(v not in (ASK, ACT) for v in raw.values())
        ):
            raise InitiativeError(
                422,
                said(
                    "classes maps " + ", ".join(CLASSES) + " to ask or act; the rest are locked",
                    "errorsHqSettings.initiative.classesMaps",
                    classes=", ".join(CLASSES),
                ),
            )
        patch["classes"] = dict(raw)
    if "digest_at" in body:
        at = body["digest_at"]
        if at is not None and (not isinstance(at, str) or not _HHMM.match(at)):
            raise InitiativeError(
                422,
                said(
                    "digest_at is a time like 08:00, or null for no digest",
                    "errorsHqSettings.initiative.digestTimeLikeNull",
                ),
            )
        patch["digest_at"] = at
    if patch.get("enabled") is True and not fingerprint():
        raise InitiativeError(
            503,
            said(
                "your login could not be read, so this can't be turned on",
                "errorsHqSettings.initiative.yourLoginCouldRead",
            ),
        )
    with _locked() as doc:
        s = doc["settings"]
        if s["revision"] != rev:
            raise InitiativeError(
                409,
                said(
                    "this was changed elsewhere; reload and choose again",
                    "errorsHqSettings.initiative.changedElsewhereReloadChoose",
                ),
            )
        if "classes" in patch:
            s["classes"] = {**s["classes"], **patch["classes"]}
        for k in ("strict", "digest_at"):
            if k in patch:
                s[k] = patch[k]
        if "enabled" in patch:
            s["enabled"] = patch["enabled"]
            s["consent"] = (
                {"fingerprint": fingerprint(), "at": time.time()} if patch["enabled"] else None
            )
        s["revision"] = rev + 1
        _save(doc)
    return view()


def pause() -> dict:
    """Pause now: the switch off and its consent cleared, whatever the revision. It only
    ever lowers, so it needs no compare-and-set. Blocking."""
    with _locked() as doc:
        s = doc["settings"]
        if s["enabled"] or s["consent"] is not None:
            s["enabled"] = False
            s["consent"] = None
            s["revision"] += 1
            _save(doc)
    return view()


def create(body: object, *, known: Callable[[], set[str]] = _known_projects) -> dict:
    """A new standing instruction from the Commander. Blocking."""
    if not isinstance(body, dict) or set(body) - {
        "title",
        "text",
        "triggers",
        "projects",
        "paused",
    }:
        raise InitiativeError(
            422,
            said(
                "send title, text, triggers and projects",
                "errorsHqSettings.initiative.sendTitleTextTriggers",
            ),
        )
    fields = _instruction_fields(body, known)
    _mail_ok(fields["triggers"], [])
    with _locked() as doc:
        if len(doc["instructions"]) >= INSTRUCTIONS_MAX:
            raise InitiativeError(
                409,
                said(
                    f"HQ keeps at most {INSTRUCTIONS_MAX} instructions",
                    "errorsHqSettings.initiative.hqKeepsMostInstructions",
                    instructionsMax=INSTRUCTIONS_MAX,
                ),
            )
        now = time.time()
        row = {
            "id": "in_" + secrets.token_hex(6),
            **fields,
            "revision": 1,
            "created_at": now,
            "updated_at": now,
        }
        doc["instructions"].append(row)
        _save(doc)
    return row


def update(iid: str, body: object, *, known: Callable[[], set[str]] = _known_projects) -> dict:
    """The Commander's edit: every field again plus ``revision`` (compare-and-set, 409 when
    stale). Each save is a new revision; a turn started on the old one stops acting (I7)."""
    if not isinstance(body, dict) or set(body) - {
        "revision",
        "title",
        "text",
        "triggers",
        "projects",
        "paused",
    }:
        raise InitiativeError(
            422,
            said(
                "send revision, title, text, triggers and projects",
                "errorsHqSettings.initiative.sendRevisionTitleText",
            ),
        )
    rev = _revision(body)
    fields = _instruction_fields(body, known)
    with _locked() as doc:
        row = next((i for i in doc["instructions"] if i["id"] == iid), None)
        if row is None:
            raise InitiativeError(
                404, said("no such instruction", "errorsHqSettings.initiative.suchInstruction")
            )
        if row["revision"] != rev:
            raise InitiativeError(
                409,
                said(
                    "this instruction was changed elsewhere; reload it",
                    "errorsHqSettings.initiative.instructionChangedElsewhereReload",
                ),
            )
        _mail_ok(fields["triggers"], row["triggers"])
        row.update(fields, revision=rev + 1, updated_at=time.time())
        _save(doc)
        return dict(row)


def delete(iid: str, revision: object) -> None:
    """Remove an instruction (compare-and-set). Its conversations stay. Blocking."""
    if not isinstance(revision, int) or isinstance(revision, bool):
        raise InitiativeError(
            422,
            said(
                "revision must be the revision you read",
                "errorsHqSettings.initiative.revisionRevisionYouRead",
            ),
        )
    with _locked() as doc:
        row = next((i for i in doc["instructions"] if i["id"] == iid), None)
        if row is None:
            raise InitiativeError(
                404, said("no such instruction", "errorsHqSettings.initiative.suchInstruction")
            )
        if row["revision"] != revision:
            raise InitiativeError(
                409,
                said(
                    "this instruction was changed elsewhere; reload it",
                    "errorsHqSettings.initiative.instructionChangedElsewhereReload",
                ),
            )
        doc["instructions"] = [i for i in doc["instructions"] if i["id"] != iid]
        _save(doc)
