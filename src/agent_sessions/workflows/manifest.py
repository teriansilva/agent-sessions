"""A workflow definition: data only, a closed set of fields (#2604).

One TOML file plus one instruction file per definition (`first_party/<id>.toml`, `<id>.md`). The
TOML is validated the way an action manifest is (`actions/manifest.py`): unknown fields refuse it,
fields that would carry behaviour are refused by name, every enum is a closed set. The instruction
file is prompt text whose ``{{name}}`` slots are the definition's own questions and nothing else.

A definition never names an agent, a folder, an address or a command. What a workflow runs is an
ordinary automation the installer builds from it (`install`).
"""

from __future__ import annotations

import functools
import hashlib
import re
import tomllib
from dataclasses import dataclass
from importlib import resources

from .. import brand, view_text
from ..error_text import said

CONTRACT_CURRENT = 1
MANIFEST_MAX_BYTES = 16 * 1024
INSTRUCTIONS_MAX_BYTES = 12 * 1024
QUESTIONS_MAX = 5
CHOICES_MAX = 8
TITLE_MAX = 60
SUMMARY_MAX = 200
LABEL_MAX = 80
HINT_MAX = 160
#: An answer's bounds. A workflow's answers end up in one automation message (16,000 characters).
TEXT_ANSWER_MAX = 500
LINES_MAX = 20
LINE_MAX = 300

CATEGORIES = frozenset({"development", "research", "monitoring", "mail-files"})
#: P1a runs a workflow as one session per run. ``mission`` arrives with #2603 P4.
RUNS_AS = frozenset({"session", "mission"})
#: What a workflow needs before it can be set up: the action registry's requirement names.
REQUIREMENTS = frozenset({"api_agent"})
#: What a folder must be for a workflow to fit it (#2624): the picker after New project lists only
#: the definitions that fit the project's folder. Absent or empty: it fits any folder. A closed
#: set like every other field; `install.fits` holds the test for each member.
FITS = frozenset({"repository"})
QUESTION_TYPES = frozenset({"text", "lines", "choice", "schedule"})

ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
SLOT_RE = re.compile(r"\{\{\s*([a-z][a-z0-9_]{0,31})\s*\}\}")
#: A schedule answer: ``hourly``, ``daily HH:MM`` or ``weekly <day> HH:MM``.
SCHEDULE_RE = re.compile(
    r"^(?:hourly|daily (?P<dt>[01]\d|2[0-3]):(?P<dm>[0-5]\d)"
    r"|weekly (?P<day>mon|tue|wed|thu|fri|sat|sun) (?P<wt>[01]\d|2[0-3]):(?P<wm>[0-5]\d))$"
)

#: Field names that would carry behaviour, refused by name at every level.
FORBIDDEN_FIELDS = frozenset(
    {
        "argv",
        "cmd",
        "code",
        "command",
        "endpoint",
        "entrypoint",
        "exec",
        "folder",
        "function",
        "module",
        "path",
        "program",
        "script",
        "url",
        "url_template",
    }
)
#: What a label, title or hint may not contain: an address, a slot or a shell substitution.
_SUSPECT_TEXT = re.compile(r"://|\{|\}|\$\(|`|<|>|\\")

_TOP = frozenset(
    {
        "contract",
        "id",
        "title",
        "summary",
        "category",
        "runs_as",
        "requires",
        "fits",
        "first_run",
        "unattended_tools",
        "questions",
        "limits",
        "specialist",
        "mission",
    }
)
_TOP_REQUIRED = frozenset(
    {"contract", "id", "title", "summary", "category", "runs_as", "questions"}
)
_QUESTION = frozenset({"name", "type", "label", "hint", "required", "default", "choices"})
_QUESTION_REQUIRED = frozenset({"name", "type", "label"})
#: The optional specialist block (#2653): the role a run works as, and the bundled skills it brings.
#: It never names an agent or a model: those are the operator's, picked at setup.
_SPECIALIST = frozenset({"title", "summary", "skills", "capacity"})
_SPECIALIST_REQUIRED = frozenset({"title", "summary"})
SPECIALIST_SKILLS_MAX = 3
SKILL_MAX_BYTES = 16 * 1024
SKILL_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
#: A mission item (#2653): the deployed playbook and the procedure each run starts. It installs
#: nothing: the playbook is the one the operator deployed in the project they pick.
_MISSION = frozenset({"playbook", "flow", "title"})
MISSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
_LIMITS = frozenset({"max_runs_per_day", "pause_after_failures", "max_run_minutes"})

LIMIT_DEFAULTS = {"max_runs_per_day": 24, "pause_after_failures": 3, "max_run_minutes": 30}
_LIMIT_BOUNDS = {
    "max_runs_per_day": (1, 96),
    "pause_after_failures": (1, 10),
    "max_run_minutes": (5, 240),
}

_v = view_text.msg


class ManifestError(ValueError):
    """The definition is refused. The message names the field, never echoes a long value."""


class AnswerError(ValueError):
    """An answer is refused. The message names the question by its label."""


@dataclass(frozen=True)
class Question:
    name: str
    type: str
    label: str
    hint: str
    required: bool
    default: str
    choices: tuple[str, ...]

    def public(self) -> dict:
        out: dict = {
            "name": self.name,
            "type": self.type,
            "label": self.label,
            "required": self.required,
        }
        if self.hint:
            out["hint"] = self.hint
        if self.default:
            out["default"] = self.default
        if self.choices:
            out["choices"] = list(self.choices)
        return out


@dataclass(frozen=True)
class Definition:
    id: str
    title: str
    summary: str
    category: str
    runs_as: str
    requires: tuple[str, ...]
    fits: tuple[str, ...]
    first_run: bool
    unattended_tools: bool
    questions: tuple[Question, ...]
    limits: dict
    instructions: str
    digest: str
    #: ``{title, summary, capacity, skills: ((id, SKILL.md text), ...)}`` or None (#2653).
    specialist: dict | None = None
    #: ``{playbook, flow, title}`` for an item whose runs are missions, else None (#2653).
    mission: dict | None = None

    def blocks(self) -> list[dict]:
        """The ordinary building blocks a setup of this item creates (#2653), for its card: each
        with its kind, what it is called and one line about it. The project or folder is not
        listed: that is the operator's choice at setup, not part of the item."""
        if self.mission is not None:
            return [
                {
                    "kind": "automation",
                    "name": _v("consent.block.repeats"),
                    "detail": _v("consent.block.missionDetail"),
                },
                {
                    "kind": "playbook",
                    "name": self.mission["title"],
                    "detail": _v("consent.block.playbookDetail"),
                },
            ]
        variables = ", ".join(q.name for q in self.questions if q.type != "schedule")
        out = [
            {
                "kind": "automation",
                "name": _v("consent.block.repeats"),
                "detail": _v("consent.block.sessionDetail"),
            },
            {
                "kind": "template",
                "name": self.title,
                "detail": _v("consent.block.variables", names=variables),
            },
        ]
        if self.specialist is not None:
            title = self.specialist["title"]
            out.append(
                {
                    "kind": "specialist",
                    "name": title,
                    "detail": _v("consent.block.specialistDetail"),
                }
            )
            out.extend(
                {
                    "kind": "skill",
                    "name": sid,
                    "detail": _v("consent.block.skillDetail", title=title),
                }
                for sid, _text in self.specialist["skills"]
            )
        return out

    def public(self) -> dict:
        out = {
            "id": self.id,
            "title": self.title,
            "summary": self.summary,
            "category": self.category,
            "runs_as": self.runs_as,
            "first_run": self.first_run,
            "questions": [q.public() for q in self.questions],
            "limits": dict(self.limits),
            "blocks": self.blocks(),
        }
        if self.mission is not None:
            out["mission"] = dict(self.mission)
            out["note"] = _v("consent.block.noteMission")
        elif self.specialist is None:
            # Said on the card, so an item that is only two blocks does not look unfinished.
            out["note"] = _v("consent.block.noteTemplateOnly")
        return out


def _fields(table: object, where: str, allowed: frozenset[str], required: frozenset[str]) -> dict:
    if not isinstance(table, dict):
        raise ManifestError(
            said(f"{where} must be a table", "errorsWorkflows.manifest.table", where=str(where))
        )
    bad = sorted(set(table) & FORBIDDEN_FIELDS)
    if bad:
        raise ManifestError(
            said(
                f"{where} field {bad[0]!r}: a workflow definition carries no code, command, "
                "folder or address",
                "errorsWorkflows.manifest.fieldWorkflowDefinitionCarries",
                where=str(where),
                field=repr(bad[0]),
            )
        )
    unknown = sorted(set(table) - allowed)
    if unknown:
        raise ManifestError(
            said(
                f"unknown field {unknown[0]!r} in {where}",
                "errorsWorkflows.manifest.unknownField",
                field=repr(unknown[0]),
                where=str(where),
            )
        )
    missing = sorted(required - set(table))
    if missing:
        raise ManifestError(
            said(
                f"{where} is missing {missing[0]!r}",
                "errorsWorkflows.manifest.missing",
                where=str(where),
                field=repr(missing[0]),
            )
        )
    return table


def _text(value: object, field: str, cap: int, *, empty: bool = False) -> str:
    if not isinstance(value, str) or (not value.strip() and not empty):
        raise ManifestError(
            said(
                f"{field} must be a non-empty string",
                "errorsWorkflows.manifest.nonEmptyString",
                field=str(field),
            )
        )
    if len(value) > cap:
        raise ManifestError(
            said(
                f"{field} is longer than {cap} characters",
                "errorsWorkflows.manifest.longerCharacters",
                field=str(field),
                cap=str(cap),
            )
        )
    if not value.isprintable():
        raise ManifestError(
            said(
                f"{field} must be printable text",
                "errorsWorkflows.manifest.printableText",
                field=str(field),
            )
        )
    if _SUSPECT_TEXT.search(value):
        raise ManifestError(
            said(
                f"{field} must be plain words, never an address, template or command",
                "errorsWorkflows.manifest.plainWordsNeverAddress",
                field=str(field),
            )
        )
    return value.strip()


def _bool(value: object, field: str) -> bool:
    if not isinstance(value, bool):
        raise ManifestError(
            said(
                f"{field} must be true or false",
                "errorsWorkflows.manifest.trueFalse",
                field=str(field),
            )
        )
    return value


def _member(value: object, field: str, allowed) -> str:
    if not isinstance(value, str) or value not in allowed:
        raise ManifestError(
            said(
                f"{field} must be one of {sorted(allowed)}",
                "errorsWorkflows.manifest.one",
                field=str(field),
                choices=str(sorted(allowed)),
            )
        )
    return value


def _question(raw: object, i: int) -> Question:
    where = f"questions[{i}]"
    t = _fields(raw, where, _QUESTION, _QUESTION_REQUIRED)
    kind = _member(t["type"], f"{where}.type", QUESTION_TYPES)
    name = t["name"]
    if not isinstance(name, str) or not NAME_RE.fullmatch(name):
        raise ManifestError(
            said(
                f"{where}.name must be a lowercase name",
                "errorsWorkflows.manifest.nameLowercaseName",
                where=str(where),
            )
        )
    choices: tuple[str, ...] = ()
    if kind == "choice":
        c = t.get("choices")
        if not isinstance(c, list) or not c or len(c) > CHOICES_MAX:
            raise ManifestError(
                said(
                    f"{where}.choices must list 1 to {CHOICES_MAX} values",
                    "errorsWorkflows.manifest.choicesListValues",
                    where=str(where),
                    choicesMax=CHOICES_MAX,
                )
            )
        choices = tuple(_text(v, f"{where}.choices", LABEL_MAX) for v in c)
        if len(set(choices)) != len(choices):
            raise ManifestError(
                said(
                    f"{where}.choices lists a value twice",
                    "errorsWorkflows.manifest.choicesListsValueTwice",
                    where=str(where),
                )
            )
    elif "choices" in t:
        raise ManifestError(
            said(
                f"{where}.choices go with a choice question only",
                "errorsWorkflows.manifest.choicesGoChoiceQuestion",
                where=str(where),
            )
        )
    default = ""
    if "default" in t:
        default = _text(t["default"], f"{where}.default", LABEL_MAX)
        if kind == "schedule" and not SCHEDULE_RE.fullmatch(default):
            raise ManifestError(
                said(
                    f"{where}.default is not a schedule",
                    "errorsWorkflows.manifest.defaultSchedule",
                    where=str(where),
                )
            )
        if kind == "choice" and default not in choices:
            raise ManifestError(
                said(
                    f"{where}.default is not one of its choices",
                    "errorsWorkflows.manifest.defaultOneChoices",
                    where=str(where),
                )
            )
        if kind == "lines":
            raise ManifestError(
                said(
                    f"{where}: a lines question takes no default",
                    "errorsWorkflows.manifest.linesQuestionTakesDefault",
                    where=str(where),
                )
            )
    required = _bool(t.get("required", False), f"{where}.required")
    if kind == "schedule" and not default:
        raise ManifestError(
            said(
                f"{where}: a schedule question needs a default",
                "errorsWorkflows.manifest.scheduleQuestionNeedsDefault",
                where=str(where),
            )
        )
    return Question(
        name=name,
        type=kind,
        label=_text(t["label"], f"{where}.label", LABEL_MAX),
        hint=_text(t.get("hint", ""), f"{where}.hint", HINT_MAX, empty=True),
        required=required,
        default=default,
        choices=choices,
    )


def _limits(raw: object) -> dict:
    t = _fields(raw, "limits", _LIMITS, frozenset())
    out = dict(LIMIT_DEFAULTS)
    for key, value in t.items():
        lo, hi = _LIMIT_BOUNDS[key]
        if not isinstance(value, int) or isinstance(value, bool) or not lo <= value <= hi:
            raise ManifestError(
                said(
                    f"limits.{key} must be a whole number from {lo} to {hi}",
                    "errorsWorkflows.manifest.limitsWholeNumber",
                    key=str(key),
                    lo=str(lo),
                    hi=str(hi),
                )
            )
        out[key] = value
    return out


def _specialist(raw: object, skills: dict[str, bytes] | None) -> dict | None:
    """The definition's specialist block. Every skill it names is a file shipped beside the
    definition (``skills``: id -> the bytes of its SKILL.md); a definition can never point at a
    skill it does not carry."""
    if raw is None:
        return None
    t = _fields(raw, "specialist", _SPECIALIST, _SPECIALIST_REQUIRED)
    ids = t.get("skills", [])
    if not isinstance(ids, list) or len(ids) > SPECIALIST_SKILLS_MAX or len(set(ids)) != len(ids):
        raise ManifestError(
            said(
                f"specialist.skills must list at most {SPECIALIST_SKILLS_MAX} distinct skills",
                "errorsWorkflows.manifest.specialistSkillsListMost",
                specialistSkillsMax=SPECIALIST_SKILLS_MAX,
            )
        )
    carried = []
    for sid in ids:
        if not isinstance(sid, str) or not SKILL_ID_RE.fullmatch(sid):
            raise ManifestError(
                said(
                    "specialist.skills must be lowercase skill ids",
                    "errorsWorkflows.manifest.specialistSkillsLowercaseSkill",
                )
            )
        data = (skills or {}).get(sid)
        if data is None:
            raise ManifestError(
                said(
                    f"the skill {sid!r} is not shipped with this definition",
                    "errorsWorkflows.manifest.skillShippedDefinition",
                    sid=repr(sid),
                )
            )
        if len(data) > SKILL_MAX_BYTES:
            raise ManifestError(
                said(
                    f"the skill {sid!r} is too large",
                    "errorsWorkflows.manifest.skillTooLarge",
                    sid=repr(sid),
                )
            )
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            raise ManifestError(
                said(
                    f"the skill {sid!r} is not UTF-8 text",
                    "errorsWorkflows.manifest.skillUtfText",
                    sid=repr(sid),
                )
            ) from None
        if not text.strip():
            raise ManifestError(
                said(
                    f"the skill {sid!r} is empty",
                    "errorsWorkflows.manifest.skillEmpty",
                    sid=repr(sid),
                )
            )
        carried.append((sid, text))
    capacity = t.get("capacity", 1)
    if not isinstance(capacity, int) or isinstance(capacity, bool) or not 1 <= capacity <= 4:
        raise ManifestError(
            said(
                "specialist.capacity must be a whole number from 1 to 4",
                "errorsWorkflows.manifest.specialistCapacityWholeNumber",
            )
        )
    return {
        "title": _text(t["title"], "specialist.title", TITLE_MAX),
        "summary": _text(t["summary"], "specialist.summary", SUMMARY_MAX),
        "capacity": capacity,
        "skills": tuple(carried),
    }


def _mission(raw: object, runs_as: str) -> dict | None:
    if raw is None:
        if runs_as == "mission":
            raise ManifestError(
                said(
                    "an item that runs as a mission names its playbook (mission)",
                    "errorsWorkflows.manifest.itemRunsMissionNames",
                )
            )
        return None
    if runs_as != "mission":
        raise ManifestError(
            said(
                "mission goes with runs_as = mission",
                "errorsWorkflows.manifest.missionGoesRunsMission",
            )
        )
    m = _fields(raw, "mission", _MISSION, _MISSION)
    for key in ("playbook", "flow"):
        if not isinstance(m[key], str) or not MISSION_ID_RE.fullmatch(m[key]):
            raise ManifestError(
                said(
                    f"mission {key} must be an id",
                    "errorsWorkflows.manifest.missionId",
                    key=str(key),
                )
            )
    return {
        "playbook": m["playbook"],
        "flow": m["flow"],
        "title": _text(m["title"], "mission title", TITLE_MAX),
    }


def _instructions(data: bytes, questions: tuple[Question, ...]) -> str:
    if len(data) > INSTRUCTIONS_MAX_BYTES:
        raise ManifestError(
            said("the instructions are too large", "errorsWorkflows.manifest.instructionsTooLarge")
        )
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise ManifestError(
            said(
                "the instructions are not UTF-8 text",
                "errorsWorkflows.manifest.instructionsUtfText",
            )
        ) from None
    if not text.strip():
        raise ManifestError(
            said("the instructions are empty", "errorsWorkflows.manifest.instructionsEmpty")
        )
    slots = set(SLOT_RE.findall(text))
    names = {q.name for q in questions if q.type != "schedule"}
    unknown = sorted(slots - names)
    if unknown:
        raise ManifestError(
            said(
                f"the instructions use {unknown[0]!r}, which is not a question",
                "errorsWorkflows.manifest.instructionsUseWhichQuestion",
                name=repr(unknown[0]),
            )
        )
    unused = sorted(names - slots)
    if unused:
        raise ManifestError(
            said(
                f"the instructions never use the answer to {unused[0]!r}",
                "errorsWorkflows.manifest.instructionsNeverUseAnswer",
                name=repr(unused[0]),
            )
        )
    if "{{" in SLOT_RE.sub("", text):
        raise ManifestError(
            said(
                "the instructions hold a malformed {{slot}}",
                "errorsWorkflows.manifest.instructionsHoldMalformedSlot",
            )
        )
    return text.strip() + "\n"


def parse(
    data: bytes,
    instructions: bytes,
    *,
    is_bundled: bool = False,
    skills: dict[str, bytes] | None = None,
) -> Definition:
    """Definition bytes → `Definition`, or `ManifestError`. ``skills`` are the skill files
    shipped beside the definition, by id."""
    if len(data) > MANIFEST_MAX_BYTES:
        raise ManifestError(
            said("the definition is too large", "errorsWorkflows.manifest.definitionTooLarge")
        )
    try:
        doc = tomllib.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as e:
        raise ManifestError(
            said(
                f"not valid TOML ({type(e).__name__})",
                "errorsWorkflows.manifest.validToml",
                error=str(type(e).__name__),
            )
        ) from None
    d = _fields(doc, "definition", _TOP, _TOP_REQUIRED)
    contract = d["contract"]
    if not isinstance(contract, int) or isinstance(contract, bool):
        raise ManifestError(
            said("contract must be an integer", "errorsWorkflows.manifest.contractInteger")
        )
    if contract > CONTRACT_CURRENT:
        raise ManifestError(
            said(
                brand.named("this workflow needs a newer {product} (contract too new)"),
                "errorsWorkflows.manifest.contractTooNew",
                product=brand.current().name,
            )
        )
    if contract != CONTRACT_CURRENT:
        raise ManifestError(
            said(
                "contract is not one this build reads",
                "errorsWorkflows.manifest.contractOneBuildReads",
            )
        )
    wid = d["id"]
    if not isinstance(wid, str) or not ID_RE.fullmatch(wid):
        raise ManifestError(
            said("id must be a lowercase id", "errorsWorkflows.manifest.idLowercaseId")
        )
    raw_q = d["questions"]
    if not isinstance(raw_q, list) or not raw_q or len(raw_q) > QUESTIONS_MAX:
        raise ManifestError(
            said(
                f"questions must list 1 to {QUESTIONS_MAX} questions",
                "errorsWorkflows.manifest.questionsListQuestions",
                questionsMax=QUESTIONS_MAX,
            )
        )
    questions = tuple(_question(r, i) for i, r in enumerate(raw_q))
    names = [q.name for q in questions]
    if len(set(names)) != len(names):
        raise ManifestError(
            said("two questions share a name", "errorsWorkflows.manifest.twoQuestionsShareName")
        )
    if sum(1 for q in questions if q.type == "schedule") != 1:
        # P1a: a workflow runs on a schedule, and the operator is asked for exactly one.
        raise ManifestError(
            said(
                "a workflow asks for exactly one schedule",
                "errorsWorkflows.manifest.workflowAsksExactlyOne",
            )
        )
    requires = d.get("requires", [])
    if not isinstance(requires, list) or len(set(requires)) != len(requires):
        raise ManifestError(
            said(
                "requires must be a list of distinct names",
                "errorsWorkflows.manifest.requiresListDistinctNames",
            )
        )
    fits = d.get("fits", [])
    if not isinstance(fits, list) or len(set(fits)) != len(fits):
        raise ManifestError(
            said(
                "fits must be a list of distinct names",
                "errorsWorkflows.manifest.fitsListDistinctNames",
            )
        )
    unattended = _bool(d.get("unattended_tools", False), "unattended_tools")
    if unattended and not is_bundled:
        # Running with permission prompts off is a grant only a bundled, reviewed definition may
        # ask for, and only once the operator approved it for that definition (#2604).
        raise ManifestError(
            said(
                "unattended_tools is not available to this definition",
                "errorsWorkflows.manifest.unattendedToolsAvailableDefinition",
            )
        )
    specialist = _specialist(d.get("specialist"), skills)
    runs_as = _member(d["runs_as"], "runs_as", RUNS_AS)
    mission = _mission(d.get("mission"), runs_as)
    if mission is not None:
        # A mission item names existing blocks and nothing else: no text of its own, no
        # specialist of its own, no run at setup (a run prepares a mission for approval).
        if len(questions) != 1:
            raise ManifestError(
                said(
                    "a mission item asks only for its schedule",
                    "errorsWorkflows.manifest.missionItemAsksSchedule",
                )
            )
        if specialist is not None or requires or fits or unattended:
            raise ManifestError(
                said(
                    "a mission item sets only its schedule and its limits",
                    "errorsWorkflows.manifest.missionItemSetsSchedule",
                )
            )
        if _bool(d.get("first_run", False), "first_run"):
            raise ManifestError(
                said(
                    "a mission item has no first run",
                    "errorsWorkflows.manifest.missionItemFirstRun",
                )
            )
        if instructions.strip():
            raise ManifestError(
                said(
                    "a mission item has no instructions: the playbook holds them",
                    "errorsWorkflows.manifest.missionItemInstructionsPlaybook",
                )
            )
    carried = hashlib.sha256()
    for sid, text in (specialist or {}).get("skills", ()):
        carried.update(b"\0" + sid.encode() + b"\0" + text.encode("utf-8"))
    return Definition(
        specialist=specialist,
        id=wid,
        title=_text(d["title"], "title", TITLE_MAX),
        summary=_text(d["summary"], "summary", SUMMARY_MAX),
        category=_member(d["category"], "category", CATEGORIES),
        runs_as=runs_as,
        mission=mission,
        requires=tuple(_member(r, "requires", REQUIREMENTS) for r in requires),
        fits=tuple(_member(f, "fits", FITS) for f in fits),
        first_run=_bool(d.get("first_run", False), "first_run"),
        unattended_tools=unattended,
        questions=questions,
        limits=_limits(d.get("limits", {})),
        instructions="" if mission is not None else _instructions(instructions, questions),
        # The skills join the digest only when there are any, so a definition without a
        # specialist keeps the digest it always had.
        digest=hashlib.sha256(
            data + b"\0" + instructions + (carried.digest() if specialist else b"")
        ).hexdigest()[:32],
    )


def bundled() -> list[Definition]:
    """The first-party definitions shipped in the package, in file-name order. A broken bundled
    definition is a release defect and raises. Read once: the package's files don't change
    under a running app, and a list of workflows asks for a definition per row."""
    return list(_bundled())


@functools.lru_cache(maxsize=1)
def _bundled() -> tuple[Definition, ...]:
    out: list[Definition] = []
    root = resources.files(__package__).joinpath("first_party")
    for entry in sorted(root.iterdir(), key=lambda e: e.name):
        if not entry.name.endswith(".toml"):
            continue
        text = root.joinpath(entry.name[: -len(".toml")] + ".md")
        # A mission item ships no text of its own; `parse` refuses a session item without any.
        words = text.read_bytes() if text.is_file() else b""
        d = parse(entry.read_bytes(), words, is_bundled=True, skills=_skills(root))
        if f"{d.id}.toml" != entry.name or any(o.id == d.id for o in out):
            raise ManifestError(
                said(
                    f"bundled definition {entry.name} is misnamed or duplicated",
                    "errorsWorkflows.manifest.bundledDefinitionMisnamedDuplicated",
                    name=str(entry.name),
                )
            )
        out.append(d)
    return tuple(out)


def _skills(root) -> dict[str, bytes]:
    """The skills shipped with the bundled definitions: ``first_party/skills/<id>/SKILL.md``."""
    out: dict[str, bytes] = {}
    folder = root.joinpath("skills")
    if not folder.is_dir():
        return out
    for entry in sorted(folder.iterdir(), key=lambda e: e.name):
        skill = entry.joinpath("SKILL.md")
        if entry.is_dir() and skill.is_file():
            out[entry.name] = skill.read_bytes()
    return out


def get(definition_id: object) -> Definition | None:
    for d in bundled():
        if d.id == definition_id:
            return d
    return None


# ---- answers ------------------------------------------------------------------------------------


def _answer_text(value: object, label: str, cap: int) -> str:
    if not isinstance(value, str):
        raise AnswerError(
            said(f"“{label}” needs text", "errorsWorkflows.manifest.needsText", label=str(label))
        )
    text = " ".join(value.split())
    if len(text) > cap:
        raise AnswerError(
            said(
                f"“{label}” is longer than {cap} characters",
                "errorsWorkflows.manifest.longerCharacters561",
                label=str(label),
                cap=str(cap),
            )
        )
    if not text.isprintable():
        raise AnswerError(
            said(
                f"“{label}” must be printable text",
                "errorsWorkflows.manifest.printableText563",
                label=str(label),
            )
        )
    if "{{" in text or "}}" in text:
        raise AnswerError(
            said(
                f"“{label}” can't contain {{{{ or }}}}",
                "errorsWorkflows.manifest.noDoubleBraces",
                label=str(label),
            )
        )
    return text


def resolve_answers(defn: Definition, raw: object) -> dict:
    """The operator's answers, validated against the definition's questions and normalized.
    Unknown names are refused; a question left out takes its default."""
    if not isinstance(raw, dict):
        raise AnswerError(
            said("answers must be an object", "errorsWorkflows.manifest.answersObject")
        )
    unknown = sorted(set(raw) - {q.name for q in defn.questions})
    if unknown:
        raise AnswerError(
            said(
                f"{unknown[0]!r} is not a question of this workflow",
                "errorsWorkflows.manifest.questionWorkflow",
                name=repr(unknown[0]),
            )
        )
    out: dict = {}
    for q in defn.questions:
        value = raw.get(q.name)
        if q.type == "lines":
            if isinstance(value, str):
                value = value.splitlines()
            if value is None:
                value = []
            if not isinstance(value, list):
                raise AnswerError(
                    said(
                        f"“{q.label}” needs a list",
                        "errorsWorkflows.manifest.needsList",
                        label=str(q.label),
                    )
                )
            lines = [_answer_text(v, q.label, LINE_MAX) for v in value]
            lines = [v for v in lines if v]
            if len(lines) > LINES_MAX:
                raise AnswerError(
                    said(
                        f"“{q.label}” takes at most {LINES_MAX} lines",
                        "errorsWorkflows.manifest.takesMostLines",
                        label=str(q.label),
                        linesMax=LINES_MAX,
                    )
                )
            if q.required and not lines:
                raise AnswerError(
                    said(
                        f"“{q.label}” needs an answer",
                        "errorsWorkflows.manifest.needsAnswer",
                        label=str(q.label),
                    )
                )
            out[q.name] = lines
            continue
        if value is None or (isinstance(value, str) and not value.strip()):
            value = q.default
        text = _answer_text(value, q.label, TEXT_ANSWER_MAX)
        if q.required and not text:
            raise AnswerError(
                said(
                    f"“{q.label}” needs an answer",
                    "errorsWorkflows.manifest.needsAnswer",
                    label=str(q.label),
                )
            )
        if q.type == "choice" and text and text not in q.choices:
            raise AnswerError(
                said(
                    f"“{q.label}” must be one of its choices",
                    "errorsWorkflows.manifest.oneChoices",
                    label=str(q.label),
                )
            )
        if q.type == "schedule" and not SCHEDULE_RE.fullmatch(text):
            raise AnswerError(
                said(
                    f"“{q.label}” is not a schedule {brand.current().name} offers",
                    "errorsWorkflows.manifest.scheduleOffers",
                    label=str(q.label),
                    product=str(brand.current().name),
                )
            )
        out[q.name] = text
    return out


def schedule_of(defn: Definition, answers: dict) -> dict:
    """The automation cadence for the resolved schedule answer."""
    q = next(q for q in defn.questions if q.type == "schedule")
    m = SCHEDULE_RE.fullmatch(answers[q.name])
    if m is None:  # resolve_answers admitted it; a stored answer from another build
        raise AnswerError(
            said(
                f"“{q.label}” is not a schedule {brand.current().name} offers",
                "errorsWorkflows.manifest.scheduleOffers",
                label=str(q.label),
                product=str(brand.current().name),
            )
        )
    if m.group("dt"):
        return {"kind": "daily", "time": f"{m.group('dt')}:{m.group('dm')}"}
    if m.group("day"):
        return {
            "kind": "weekly",
            "days": [m.group("day")],
            "time": f"{m.group('wt')}:{m.group('wm')}",
        }
    return {"kind": "interval", "every": 1, "unit": "hours"}


def render(instructions: str, defn: Definition, answers: dict) -> str:
    """The run's first message: the instruction text with every slot filled from the answers."""

    def fill(m: re.Match) -> str:
        value = answers.get(m.group(1))
        if isinstance(value, list):
            return "\n".join(f"- {v}" for v in value) if value else "(none given)"
        return value if value else "(none given)"

    return SLOT_RE.sub(fill, instructions)
