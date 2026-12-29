"""Specialists (#1693, #1613 P3) — what a specialist IS, and the checks every write passes.

A specialist is a job in the Commander's pool: a title, a summary, the skills it brings (pinned
``{id, revision}``), the agent and model it runs on (plus an effort level for an API client), and
how many may run at once. ``specialists_store`` keeps its immutable versions; this module decides
what a version may contain. It names no engine: what an agent can do is asked of its manifest.

* **Strict on write.** A draft names exactly the fields below. Unknown fields, a skill missing
  from the library or changed since it was loaded, an agent that cannot start, a model the agent
  does not offer, and skills on an agent with no tool channel are each refused, and nothing is
  written. An optional ``scope`` (#2715, `specialist_scope`) must be well formed, name only
  servers the Library has now (or BattleLab's own), and run on an agent that can enforce it.
* **Canonical at write.** An alias is stored as the model id it names, so a grade (derived at
  read through ``model_grades``) and a later launch both see one id.
* ``check_draft`` may ask an API client's CLI for its model list: call it OFF the event loop.
"""

from __future__ import annotations

import re
import unicodedata

from . import engines, error_text, model_choice, model_grades, specialist_scope
from .error_text import said
from .playbooks.schema import SKILL_REF_RE

FIELDS = ("title", "summary", "skills", "engine", "model", "effort", "capacity")
#: Optional fields (#2715): absent from a draft and from the stored body when not set, so every
#: version saved before them keeps its exact shape.
OPTIONAL_FIELDS = ("scope",)
TITLE_MAX = 60
SUMMARY_MAX = 280
SKILLS_MAX = 12
CAPACITY_MIN, CAPACITY_MAX = 1, 8
DEFAULT_MODEL = model_grades.DEFAULT_MODEL
_REVISION_RE = re.compile(r"\A[A-Za-z0-9._:-]{1,128}\Z")

#: The starters "New specialist" offers (#1693). A template prefills the JOB — title, summary,
#: suggested skills, the grade it is meant for — never the agent or model: those are the
#: operator's. The pool ships empty; nothing is created from these.
TEMPLATES: tuple[dict, ...] = (
    {
        "id": "intern",
        "title": "Intern",
        "summary": "Small, well-specified chores: renames, copy, dependency bumps.",
        "grade": "fast",
        "skills": [],
    },
    {
        "id": "implementer",
        "title": "Implementer",
        "summary": "Builds a phase to its acceptance criteria, red test first.",
        "grade": "strong",
        "skills": [],
    },
    {
        "id": "reviewer",
        "title": "Reviewer",
        "summary": "Independent second review of a change before it merges.",
        "grade": "frontier",
        "skills": [],
    },
    {
        "id": "bookkeeper",
        "title": "Bookkeeper",
        "summary": "Keeps ledgers, notes and release notes tidy.",
        "grade": "strong",
        "skills": [],
    },
    # HQ's web research (#1910): the skill carries the method; the agent must be one that can
    # search and read the web itself. Skills here are suggestions the editor offers, by id.
    {
        "id": "researcher",
        "title": "Researcher",
        "summary": "Researches a question on the web in steps, cross-checks sources and "
        "reports findings with every fact cited.",
        "grade": "strong",
        "skills": ["research-with-citations"],
    },
)


class DraftRefused(ValueError):
    def __init__(self, detail: str, status: int = 422) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status = status


def _text(value: object, field: str, limit: int, *, required: bool) -> str:
    if not isinstance(value, str):
        raise DraftRefused(
            said(f"{field} must be text", "errorsLibrary.specialists.text", field=str(field))
        )
    out = value.strip()
    if required and not out:
        raise DraftRefused(
            said(f"{field} is required", "errorsLibrary.specialists.required", field=str(field))
        )
    if len(out) > limit:
        raise DraftRefused(
            said(
                f"{field} is longer than {limit} characters",
                "errorsLibrary.specialists.longerCharacters",
                field=str(field),
                limit=str(limit),
            )
        )
    # Cs: a lone surrogate decodes from JSON (`"\\ud800"`) but can never be encoded back to
    # UTF-8, so a stored one would break every later read of the pool.
    if any(unicodedata.category(c) in ("Cc", "Cf", "Cs") for c in out):
        raise DraftRefused(
            said(
                f"{field} contains control or invalid characters",
                "errorsLibrary.specialists.containsControlInvalidCharacters",
                field=str(field),
            )
        )
    return out


def library_revisions() -> dict[str, str]:
    """``{skill_id: current_revision}`` of every readable skill in the local library."""
    from .gallery import skills

    return {
        s["id"]: s["revision"]
        for s in skills.listing().get("skills", [])
        if not s.get("error") and isinstance(s.get("revision"), str)
    }


def _skills(value: object, library: dict[str, str]) -> list[dict]:
    if not isinstance(value, list):
        raise DraftRefused(said("skills must be a list", "errorsLibrary.specialists.skillsList"))
    if len(value) > SKILLS_MAX:
        raise DraftRefused(
            said(
                f"a specialist carries at most {SKILLS_MAX} skills",
                "errorsLibrary.specialists.specialistCarriesMostSkills",
                skillsMax=SKILLS_MAX,
            )
        )
    out: list[dict] = []
    seen: set[str] = set()
    for ref in value:
        if not isinstance(ref, dict) or set(ref) != {"id", "revision"}:
            raise DraftRefused(
                said(
                    "each skill is {id, revision}", "errorsLibrary.specialists.eachSkillIdRevision"
                )
            )
        sid, rev = ref["id"], ref["revision"]
        if not isinstance(sid, str) or not SKILL_REF_RE.fullmatch(sid):
            raise DraftRefused(
                said("a skill id is malformed", "errorsLibrary.specialists.skillIdMalformed")
            )
        if not isinstance(rev, str) or not _REVISION_RE.fullmatch(rev):
            raise DraftRefused(
                said(
                    f"skill {sid}: the revision is malformed",
                    "errorsLibrary.specialists.skillRevisionMalformed",
                    sid=str(sid),
                )
            )
        if sid in seen:
            raise DraftRefused(
                said(
                    f"skill {sid} is listed twice",
                    "errorsLibrary.specialists.skillListedTwice",
                    sid=str(sid),
                )
            )
        seen.add(sid)
        if sid not in library:
            raise DraftRefused(
                said(
                    f"skill {sid} is not in your skills library",
                    "errorsLibrary.specialists.skillYourSkillsLibrary",
                    sid=str(sid),
                )
            )
        if library[sid] != rev:
            # Pinned revisions stay honest: the library keeps only its current tree, so a version
            # may only pin what is current right now.
            raise DraftRefused(
                said(
                    f"skill {sid} changed since you loaded it: reload and save again",
                    "errorsLibrary.specialists.skillChangedSinceYou",
                    sid=str(sid),
                )
            )
        out.append({"id": sid, "revision": rev})
    return out


def _runs_on(engine: object, model: object, effort: object, has_skills: bool) -> tuple:
    if not isinstance(engine, str) or not engine:
        raise DraftRefused(
            said("choose the agent it runs on", "errorsLibrary.specialists.chooseAgentRuns")
        )
    prov = engines.get(engine)
    manifest = getattr(prov, "manifest", None)
    if prov is None or manifest is None or manifest.identity.kind != "agent":
        raise DraftRefused(
            said(
                f"unknown agent {engine!r}",
                "errorsLibrary.specialists.unknownAgent",
                engine=repr(engine),
            )
        )
    if not engines.registry.can_start(prov):
        raise DraftRefused(
            said(
                f"{engine} cannot start a session on this host",
                "errorsLibrary.specialists.cannotStartSessionHost",
                engine=str(engine),
            )
        )
    if has_skills and manifest.tools_mcp is None:
        raise DraftRefused(
            said(
                f"{engine} cannot load skills: it has no tool channel",
                "errorsLibrary.specialists.cannotLoadSkillsTool",
                engine=str(engine),
            )
        )
    try:
        if manifest.runtime == "api":
            chosen, level = model_choice.select_api_choice(prov, model, effort)
        else:
            if effort is not None:
                raise DraftRefused(
                    said(
                        f"{engine} takes no effort level",
                        "errorsLibrary.specialists.takesEffortLevel",
                        engine=str(engine),
                    )
                )
            chosen, level = model_choice.select(prov, model).model, None
    except model_choice.ModelRefused as e:
        raise DraftRefused(e.detail) from None
    return engine, chosen or DEFAULT_MODEL, level


def runs_on(engine: object, model: object, effort: object, *, has_skills: bool) -> dict:
    """The canonical ``{engine, model, effort}`` a draft with these choices would store, or
    `DraftRefused` — exactly `check_draft`'s agent/model/effort check, for a caller that settles
    the choice before the skills exist here (a share-bundle preview, #1714 P2). Off the loop."""
    chosen = _runs_on(engine, model, effort, has_skills)
    return {"engine": chosen[0], "model": chosen[1], "effort": chosen[2]}


def runnable_here(*, has_skills: bool) -> bool:
    """Whether ANY registered agent here could hold a specialist: one that can start and, when it
    carries skills, has a tool channel. Asked of the manifests; no engine is named."""
    for prov in engines.all_providers():
        manifest = getattr(prov, "manifest", None)
        if manifest is None or manifest.identity.kind != "agent":
            continue
        if has_skills and manifest.tools_mcp is None:
            continue
        if engines.registry.can_start(prov):
            return True
    return False


def registry_names() -> set[str] | None:
    """The Library's MCP server names now, or None when the registry can't be read."""
    from . import mcp_registry

    try:
        return {s["name"] for s in mcp_registry.list_servers()}
    except Exception:  # noqa: BLE001 — an unreadable registry refuses the scope, never guesses
        return None


def _scope(value: object, engine: str, names: set[str] | None) -> dict | None:
    """The canonical scope (#2715), or `DraftRefused`: well formed, every named server in the
    Library now (or one of BattleLab's own), and an agent that can enforce it."""
    try:
        scope = specialist_scope.check(value)
    except specialist_scope.ScopeRefused as e:
        raise DraftRefused(e.detail) from None
    if scope is None:
        return None
    unknown = [
        n
        for n in scope.get("mcp_servers", [])
        if n not in specialist_scope.BUILTIN_SERVERS and (names is None or n not in names)
    ]
    if unknown and names is None:
        raise DraftRefused(
            said(
                "the MCP server list can't be read now: try again",
                "errorsLibrary.specialists.mcpServerListUnreadable",
            )
        )
    if unknown:
        raise DraftRefused(
            said(
                f"no MCP server named {', '.join(unknown)} in your Library",
                "errorsLibrary.specialists.mcpServerNamedYour",
                list=str(", ".join(unknown)),
            )
        )
    manifest = getattr(engines.get(engine), "manifest", None)
    try:
        specialist_scope.require(scope, getattr(manifest, "tools_mcp", None), engine)
    except specialist_scope.ScopeRefused as e:
        raise DraftRefused(
            error_text.said_with(
                f"{e.detail}: choose an agent that can, or remove the scope",
                "errorsLibrary.specialists.chooseAgentRemoveScope",
                "detail",
                e.detail,
            )
        ) from None
    return scope


def check_draft(
    draft: object,
    *,
    library: dict[str, str] | None = None,
    servers: set[str] | None = None,
) -> dict:
    """The version body a draft becomes, or `DraftRefused`. Off the loop (it may ask a CLI).
    ``servers``: the Library's MCP server names, read here when not given."""
    if not isinstance(draft, dict):
        raise DraftRefused(
            said(
                "expected a specialist object", "errorsLibrary.specialists.expectedSpecialistObject"
            )
        )
    unknown = set(draft) - set(FIELDS) - set(OPTIONAL_FIELDS)
    if unknown:
        raise DraftRefused(
            said(
                f"unknown field(s): {', '.join(sorted(unknown))}",
                "errorsLibrary.specialists.unknownField",
                list=str(", ".join(sorted(unknown))),
            )
        )
    missing = [f for f in FIELDS if f not in draft]
    if missing:
        raise DraftRefused(
            said(
                f"missing field(s): {', '.join(missing)}",
                "errorsLibrary.specialists.missingField",
                list=str(", ".join(missing)),
            )
        )
    title = _text(draft["title"], "title", TITLE_MAX, required=True)
    summary = _text(draft["summary"], "summary", SUMMARY_MAX, required=False)
    cap = draft["capacity"]
    if isinstance(cap, bool) or not isinstance(cap, int) or not CAPACITY_MIN <= cap <= CAPACITY_MAX:
        raise DraftRefused(
            said(
                f"capacity must be {CAPACITY_MIN}…{CAPACITY_MAX}",
                "errorsLibrary.specialists.capacity",
                capacityMin=CAPACITY_MIN,
                capacityMax=CAPACITY_MAX,
            )
        )
    skills = _skills(draft["skills"], library if library is not None else library_revisions())
    engine, model, effort = _runs_on(draft["engine"], draft["model"], draft["effort"], bool(skills))
    body = {
        "title": title,
        "summary": summary,
        "skills": skills,
        "engine": engine,
        "model": model,
        "effort": effort,
        "capacity": cap,
    }
    raw_scope = draft.get("scope")
    if raw_scope is not None:
        names = servers if servers is not None else registry_names()
        scope = _scope(raw_scope, engine, names)
        if scope is not None:
            body["scope"] = scope
    return body
