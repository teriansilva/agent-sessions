"""First-class project entities (#361): the sidecar store + THE shared resolver.

A *project* is an organizational grouping — pure app-side metadata, decoupled from
the working directory a session launches in. A *folder* (cwd) stays the launch
location. Entities live in ``~/.config/agent-sessions/projects.json``
(``AGENT_SESSIONS_PROJECTS`` override), same conventions as ``metadata.json``:
exclusive ``flock`` for read-modify-write, fail-soft reads, rewrite-in-place under
the lock. Engine stores are never touched — the opencode/codex read-only guarantee
holds.

Assignment resolution is centralized in :func:`resolve` so every row-shaping /
facet / filter / archive-membership path agrees (same lesson as #335's shared
visibility resolver):

1. explicit per-session ``project_id`` (sidecar metadata) — wins always; a dangling
   id (deleted project) falls through, never errors;
2. boundary-aware longest-prefix match of the session cwd against adopted folders
   (``/a/b`` matches a project owning ``/a``, ``/a-foo`` doesn't; the most specific
   owning folder wins);
3. fallback: an implicit *folder ref* — exactly the pre-#361 grouping.
"""

from __future__ import annotations

import fcntl
import json
import logging
import os
import re
import secrets
import time
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from pathlib import Path

from . import error_text
from .error_text import said

# Same file-locking discipline as the metadata sidecar — shared helpers, not a copy,
# so the two stores can't drift on lock/rewrite semantics.
from .metadata import _exclusive, _rewrite_in_place, validate_color

log = logging.getLogger(__name__)

# Reserved top-level flag: the one-shot project_alias → entity migration ran (#361).
_MIGRATED_KEY = "alias_migration_done"

# The synthetic "Default" project (#445): a SURFACE-ONLY catch-all for sessions whose cwd no
# project has adopted (the ``kind=="folder"`` fallback rows). It is NOT a stored entity and is
# never returned by :func:`resolve` — `resolve` still yields a folder ref for unadopted cwds so
# the visibility/curation rules (`_visible`, `prefs.project_visible`) are unchanged. Default is
# materialized only in the project-facing surfaces (`/api/sessions` facets + filter, the overview
# graph, the sidebar dropdown), where folders are presented as a sub-property of projects. The
# ``__``-prefix keeps it disjoint from generated ids (``p-<hex>``) and from folder-conflict checks.
DEFAULT_PROJECT_ID = "__default__"
DEFAULT_PROJECT_NAME = "Default"


class ProjectError(Exception):
    """Validation / conflict error with an HTTP status the route layer passes through."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class Project:
    id: str
    name: str
    color: str = ""
    folders: tuple[str, ...] = ()
    archived: bool = False
    created_at: float = 0.0
    # The project's DEFAULT launch folder (#448): where new sessions start unless overridden.
    # Always one of ``folders`` (auto-adopted on create/update). Required for NEW projects at the
    # API; legacy entities may have "" and fall back to ``folders[0]`` on read (see ``_from_raw``).
    default_folder: str = ""
    # What a NEW session in this project starts with (#1508): any of ``engine``, ``model``,
    # ``effort``, ``bypass``; an absent key follows the global ``agent_defaults``. Only ever a
    # PRESELECTION — on the New session form, and as an Ask/call session card's starting value
    # (bypass through `bypass_preselection`, #2351; model and effort through
    # `model_preselection`). No unattended launch path reads it (pinned by a test), and every
    # launch still sends what the operator confirmed.
    launch_defaults: dict = field(default_factory=dict)
    # What HQ sends here (#2728, epic #2494 P2): the Commander's own words, read by HQ's routing.
    # Written only by the Commander (the PATCH refuses in-process requests). "" = says nothing.
    handles: str = ""
    # Topics learned from the Commander's answers to HQ's routing question (#2728): each
    # ``{"id", "about", "at"}``, newest first, at most ``LEARNED_MAX``. Only an answer writes one
    # (`learn`); the Commander removes one with ``forget_learned``.
    learned: tuple[dict, ...] = ()

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "color": self.color,
            "folders": list(self.folders),
            "default_folder": self.default_folder,
            "archived": self.archived,
            "created_at": self.created_at,
            "launch_defaults": dict(self.launch_defaults),
            "handles": self.handles,
            "learned": [dict(e) for e in self.learned],
        }


@dataclass(frozen=True)
class Ref:
    """What a session resolves to: a project entity or the implicit folder group."""

    kind: str  # "project" | "folder"
    id: str  # project id, or the cwd for a folder ref
    name: str
    color: str = ""

    def as_dict(self) -> dict:
        d = {"kind": self.kind, "id": self.id, "name": self.name}
        if self.kind == "project":
            d["color"] = self.color
        return d


def _default_path() -> Path:
    return Path(
        os.environ.get(
            "AGENT_SESSIONS_PROJECTS",
            str(Path.home() / ".config" / "agent-sessions" / "projects.json"),
        )
    )


def _normalize_folder(folder: object) -> str:
    """Canonical adopted-folder form: absolute path, no trailing slash (except ``/``).

    No realpath — adopted folders may not exist on this host (a project can adopt a
    folder whose sessions came from another machine's scan)."""
    if not isinstance(folder, str) or not folder.strip():
        raise ProjectError(
            said("folders must be non-empty strings", "errorsSessions.projects.foldersNotStrings"),
            status=422,
        )
    f = folder.strip()
    if not f.startswith("/"):
        raise ProjectError(
            said(
                f"folder must be an absolute path: {f!r}",
                "errorsSessions.projects.folderNotAbsolute",
                folder=repr(f),
            ),
            status=422,
        )
    while len(f) > 1 and f.endswith("/"):
        f = f[:-1]
    return f


def _validate_color(color: object) -> str:
    """Write-path validator (#571). Delegates to the shared ``metadata.validate_color``
    so the project-color rule and the per-session-color rule can never drift apart —
    the rule lives in exactly one place (``metadata.validate_color``).

    A ``ValueError`` from the shared validator becomes a ``ProjectError`` here (the
    existing exception the route layer translates into HTTP responses).
    """
    try:
        return validate_color(color)
    except ValueError as e:
        raise ProjectError(error_text.of(e), status=422) from None


LAUNCH_DEFAULT_KEYS = ("engine", "model", "effort", "bypass")

#: What HQ sends here (#2728): the longest declaration, and the learned topics kept per project.
HANDLES_MAX = 500
LEARNED_MAX = 12
ABOUT_MAX = 60
_LEARNED_ID = re.compile(r"lr-[0-9a-f]{12}")
#: The learn log (#2728): which routing answers were applied and which topics the Commander forgot,
#: kept apart from the removable, capped ``learned`` entries so that settling an answer again can
#: neither apply it twice nor bring back a topic forgotten since. Each list keeps the newest
#: ``LEARN_LOG_MAX``; ``floor`` is the newest time ever dropped from either, and an unknown answer
#: at or before it is refused (it can no longer be told apart from one already applied).
LEARN_LOG_KEY = "learn_log"
LEARN_LOG_MAX = 256
_ANSWER_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}$")
#: What :func:`learn` did with an answer.
LEARNED, ALREADY, SUPERSEDED, UNKNOWN = "learned", "already", "superseded", "unknown"
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def validate_handles(raw: object) -> str:
    """The declaration as stored: whitespace runs folded to one space, trimmed, at most
    :data:`HANDLES_MAX` characters. Control characters (other than whitespace) are refused,
    never stripped: the Commander sees exactly what HQ reads."""
    if not isinstance(raw, str):
        raise ProjectError(
            said("handles must be a string", "errorsSessions.projects.handlesNotString"), status=422
        )
    if _CONTROL.search(raw):
        raise ProjectError(
            said("handles must be plain text", "errorsSessions.projects.handlesNotPlain"),
            status=422,
        )
    text = " ".join(raw.split())
    if len(text) > HANDLES_MAX:
        raise ProjectError(
            said(
                f"handles is longer than {HANDLES_MAX} characters",
                "errorsSessions.projects.handlesTooLong",
                max=HANDLES_MAX,
            ),
            status=422,
        )
    return text


def validate_about(raw: object) -> str:
    """A learned topic: one line of 1–:data:`ABOUT_MAX` characters, whitespace folded."""
    if not isinstance(raw, str) or _CONTROL.search(raw):
        raise ProjectError(
            said("the topic must be plain text", "errorsSessions.projects.topicNotPlain"),
            status=422,
        )
    text = " ".join(raw.split())
    if not text or len(text) > ABOUT_MAX:
        raise ProjectError(
            said(
                f"the topic must be 1–{ABOUT_MAX} characters",
                "errorsSessions.projects.topicLength",
                max=ABOUT_MAX,
            ),
            status=422,
        )
    return text


def _coerce_handles(raw: object) -> str:
    """Read-path: a hand-edited or damaged value degrades to "" (says nothing), never a 500."""
    try:
        return validate_handles(raw) if raw is not None else ""
    except ProjectError:
        return ""


def _coerce_learned(raw: object) -> tuple[dict, ...]:
    """Read-path: only well-formed entries, newest first, at most :data:`LEARNED_MAX`."""
    out: list[dict] = []
    seen: set[str] = set()
    for e in raw if isinstance(raw, list) else []:
        if not isinstance(e, dict) or not isinstance(e.get("id"), str):
            continue
        if not _LEARNED_ID.fullmatch(e["id"]) or e["id"] in seen:
            continue
        try:
            about = validate_about(e.get("about"))
        except ProjectError:
            continue
        at = e.get("at")
        if not isinstance(at, int | float) or isinstance(at, bool):
            at = 0.0
        seen.add(e["id"])
        out.append({"id": e["id"], "about": about, "at": float(at)})
    out.sort(key=lambda e: -e["at"])
    return tuple(out[:LEARNED_MAX])


def bypass_preselection(project: Project) -> bool | None:
    """The project's own permission-bypass PRESELECTION (#2351), or ``None`` when it follows the
    global default. Read by a session card (`ask_proposals.bypass_default`) as the value it starts
    from. A launch nobody confirms reads `bypass_grant` instead."""
    value = project.launch_defaults.get("bypass")
    return value if isinstance(value, bool) else None


def bypass_grant(pid: str, path: Path | None = None) -> bool | None:
    """The project's own permission setting as an unattended launch reads it (#3022,
    `mission_dispatch.bypass_for`): its boolean, or ``None`` when it sets none and the operator's
    default decides. Only a genuinely ABSENT value inherits: a store, an entry or a value that
    can't be read raises `ProjectsUnreadable`, because the default it would fall back to may grant
    what this project withheld. Blocking."""
    entry = _strict_entries(path or _default_path()).get(pid)
    if entry is None:
        return None
    if not isinstance(entry, dict):
        raise ProjectsUnreadable(f"project {pid!r} is not an object")
    if "launch_defaults" not in entry:
        return None
    block = entry["launch_defaults"]
    if not isinstance(block, dict):
        raise ProjectsUnreadable(f"project {pid!r} has unreadable launch defaults")
    if "bypass" not in block:
        return None
    if not isinstance(block["bypass"], bool):
        raise ProjectsUnreadable(f"project {pid!r} has an unreadable permission setting")
    return block["bypass"]


def _strict_entries(path: Path) -> dict:
    """The stored entries, raw, or `ProjectsUnreadable`; a missing or empty store has none. Every
    write truncates the file and rewrites it, and a reader inside the launch fence may not wait for
    the store's flock (`locked_index`), so a half-written read is tried again before it counts."""
    for attempt in range(5):
        if attempt:
            time.sleep(0.02)
        try:
            raw = json.loads(path.read_text())
            break
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as e:
            failure = str(e)
    else:
        raise ProjectsUnreadable(failure)
    if raw == {}:
        return {}
    entries = raw.get("projects") if isinstance(raw, dict) else None
    if not isinstance(entries, dict):
        raise ProjectsUnreadable("the projects index has no projects table")
    return entries


def _stored_bypass(raw: dict) -> object:
    """What an entry stores as its permission setting, literally; ``None`` when nothing."""
    block = raw.get("launch_defaults")
    return block.get("bypass") if isinstance(block, dict) else block


def _launch_fence(changes_grant: bool):
    """The fence a write that changes a project's permission setting commits inside (#3022), the
    one `prefs.set_agent_defaults` uses: a mission launch reads that setting, so the change either
    lands before the launch's last check or withdraws what it was admitted under. Agents already
    running keep going. Taken INSIDE the store's flock (`locked_index`: that one is outermost), and
    only for such a change. Raises `session_input.AuthorityFenceBusy` with nothing written."""
    if not changes_grant:
        return nullcontext()
    from . import session_input

    return session_input.policy_transaction("mission")


def engine_preselection(project: Project) -> str:
    """The project's own agent (#1508), or ``""`` when it follows the global default. Read by a
    session HQ starts when nobody named an agent (#2487), as the New session form starts from it."""
    return str(project.launch_defaults.get("engine") or "")


def model_preselection(project: Project, engine: str) -> dict:
    """The project's own model PRESELECTION for ``engine`` (#1508): ``{model}`` plus ``effort``
    when it sets one, while the project's own agent is ``engine``; else ``{}`` (the New session
    form applies a project's model only beside its own agent). Read only by an ATTENDED session
    card (`ask_proposals.default_model`) as the value it starts from, shown on the card that the
    operator confirms, exactly as on the form. Never a launch grant on its own."""
    ld = project.launch_defaults
    if ld.get("engine") != engine or not ld.get("model"):
        return {}
    out = {"model": ld["model"]}
    if ld.get("effort"):
        out["effort"] = ld["effort"]
    return out


def _coerce_launch_defaults(raw: object) -> dict:
    """Lenient READ (#1508): shape only, never the roster — a hand-edited file or an engine
    removed since cannot 500 the SPA; the New session form, holding the roster and the model
    lists, decides what it can preselect. The dependency chain holds on read too: a model only
    beside an engine, an effort only beside a model."""
    if not isinstance(raw, dict):
        return {}
    from .prefs import _EFFORT_SHAPE, _ENGINE_ID_SHAPE, _model_id_re

    out: dict = {}
    engine = raw.get("engine")
    if isinstance(engine, str) and _ENGINE_ID_SHAPE.match(engine):
        out["engine"] = engine
        model = raw.get("model")
        if isinstance(model, str) and _model_id_re().fullmatch(model) and model != "default":
            out["model"] = model
            effort = raw.get("effort")
            if isinstance(effort, str) and _EFFORT_SHAPE.match(effort):
                out["effort"] = effort
    if isinstance(raw.get("bypass"), bool):
        out["bypass"] = raw["bypass"]
    return out


def validate_launch_defaults(raw: object, *, stored_engine: str | None = None) -> dict:
    """Strict WRITE (#1508), the same rules as the global defaults (``prefs``), raising 422.

    ``{}`` clears. ``engine`` is one that can start a new session — or the project's already
    stored engine, so saving an unrelated field never has to drop an absent agent (the global
    ``default_engine`` rule). ``model`` needs ``engine``: a model belongs to one agent, so a project
    model never floats free of it when the global default agent changes. A terminal agent's model
    is one it offers (manifest names, aliases or operator-added ids) and is stored canonical; an
    API client's is checked against its own list, read now, with its effort one of that model's
    levels; an engine that takes no model at launch refuses one. ``bypass`` is a real boolean.

    Blocking (it may ask an API client for its models): call it off the event loop, and BEFORE
    taking the project store's lock."""
    if not isinstance(raw, dict):
        raise ProjectError(
            said("launch_defaults must be an object", "errorsSessions.projects.launchNotObject"),
            status=422,
        )
    unknown = set(raw) - set(LAUNCH_DEFAULT_KEYS)
    if unknown:
        raise ProjectError(
            said(
                f"unknown launch_defaults fields: {sorted(unknown)}",
                "errorsSessions.projects.launchUnknownFields",
                fields=str(sorted(unknown)),
            ),
            status=422,
        )
    from . import engines, model_choice, native_models
    from .prefs import _EFFORT_SHAPE, _model_id_re

    out: dict = {}
    if "bypass" in raw and raw["bypass"] is not None:
        if not isinstance(raw["bypass"], bool):
            raise ProjectError(
                said(
                    "launch_defaults.bypass must be a boolean",
                    "errorsSessions.projects.launchBypassNotBool",
                ),
                status=422,
            )
        out["bypass"] = raw["bypass"]
    engine, model, effort = raw.get("engine"), raw.get("model"), raw.get("effort")
    if engine is None:
        if model is not None or effort is not None:
            raise ProjectError(
                said(
                    "launch_defaults: a model needs the project's own agent (engine)",
                    "errorsSessions.projects.launchModelNeedsEngine",
                ),
                status=422,
            )
        return out
    startable = set(engines.ids_where(lambda m: m.can("new")))
    if not isinstance(engine, str) or (engine not in startable and engine != stored_engine):
        raise ProjectError(
            said(
                "launch_defaults.engine must be an engine that can start a session",
                "errorsSessions.projects.launchEngineInvalid",
            ),
            status=422,
        )
    out["engine"] = engine
    if model is None:
        if effort is not None:
            raise ProjectError(
                said(
                    "launch_defaults: an effort needs a model",
                    "errorsSessions.projects.launchEffortNeedsModel",
                ),
                status=422,
            )
        return out
    if not isinstance(model, str) or not _model_id_re().fullmatch(model) or model == "default":
        raise ProjectError(
            said(
                "launch_defaults.model: invalid model id",
                "errorsSessions.projects.launchModelInvalid",
            ),
            status=422,
        )
    prov = engines.get(engine)
    if prov is None:
        raise ProjectError(
            said(
                f"launch_defaults: {engine!r} is not available",
                "errorsSessions.projects.launchEngineUnavailable",
                engine=repr(engine),
            ),
            status=422,
        )
    if prov.manifest.runtime == "api":
        listing = native_models.models(prov)
        if listing.status != "ok":
            raise ProjectError(
                said(
                    f"launch_defaults.model: {engine}'s model list is unavailable "
                    f"({listing.reason})",
                    "errorsSessions.projects.launchModelsUnavailable",
                    engine=str(engine),
                    reason=str(listing.reason),
                ),
                status=422,
            )
        offered = {m["id"]: m for m in listing.models}
        if model not in offered:
            raise ProjectError(
                said(
                    f"launch_defaults.model: {model!r} is not offered",
                    "errorsSessions.projects.launchModelNotOffered",
                    model=repr(model),
                ),
                status=422,
            )
        out["model"] = model
        if effort is not None:
            if not isinstance(effort, str) or effort not in offered[model]["efforts"]:
                raise ProjectError(
                    said(
                        f"launch_defaults.effort: {model!r} offers no effort {effort!r}",
                        "errorsSessions.projects.launchEffortNotOffered",
                        model=repr(model),
                        effort=repr(effort),
                    ),
                    status=422,
                )
            out["effort"] = effort
        return out
    if not model_choice.takes_model(prov.manifest):
        raise ProjectError(
            said(
                f"launch_defaults.model: {engine!r} does not take a model at launch",
                "errorsSessions.projects.launchNoModel",
                engine=repr(engine),
            ),
            status=422,
        )
    canonical = None
    for m in model_choice.offered(prov.manifest):
        if model == m["id"] or model in m["aliases"]:
            canonical = m["id"]
            break
    if canonical is None:
        raise ProjectError(
            said(
                f"launch_defaults.model: {model!r} is not offered",
                "errorsSessions.projects.launchModelNotOffered",
                model=repr(model),
            ),
            status=422,
        )
    out["model"] = canonical
    if effort is not None:
        # Levels are an API client's (#1407); a terminal agent has none to choose from.
        if not isinstance(effort, str) or not _EFFORT_SHAPE.match(effort):
            raise ProjectError(
                said(
                    "launch_defaults.effort: invalid effort",
                    "errorsSessions.projects.launchEffortInvalid",
                ),
                status=422,
            )
        raise ProjectError(
            said(
                f"launch_defaults.effort: {engine!r} offers no effort levels",
                "errorsSessions.projects.launchNoEfforts",
                engine=repr(engine),
            ),
            status=422,
        )
    return out


def _validate_name(name: object) -> str:
    if not isinstance(name, str) or not name.strip():
        raise ProjectError(
            said("name required", "errorsSessions.projects.nameRequired"), status=422
        )
    return name.strip()[:120]


def _nested(a: str, b: str) -> bool:
    """True when one path is a boundary-aware ancestor of the other (or equal)."""
    return a == b or a.startswith(b.rstrip("/") + "/") or b.startswith(a.rstrip("/") + "/")


def _check_folder_conflicts(folders: list[str], data: dict, self_id: str | None) -> None:
    """A folder belongs to at most one project — enforced on write (#361).

    Conflicts 409 on an exact duplicate AND on a folder nested under (or above)
    another project's folder: two projects must never both own a point on one
    folder path, or which one "wins" would depend on resolver depth instead of
    explicit user intent. Releasing a folder (PATCH with it removed) frees it.
    The same project MAY own nested folders — resolution inside it is moot.
    """
    for fid, raw in data.items():
        if fid == self_id or fid.startswith("__") or not isinstance(raw, dict):
            continue
        for theirs in raw.get("folders") or []:
            if not isinstance(theirs, str):
                continue
            for ours in folders:
                if _nested(ours, theirs):
                    raise ProjectError(
                        said(
                            f"folder {ours!r} conflicts with {theirs!r} "
                            f"already adopted by project {fid}",
                            "errorsSessions.projects.folderConflict",
                            folder=repr(ours),
                            other=repr(theirs),
                            project=str(fid),
                        ),
                        status=409,
                    )


def _from_raw(pid: str, raw: dict) -> Project:
    folders = tuple(
        sorted({_safe_folder(f) for f in raw.get("folders") or [] if isinstance(f, str)} - {""})
    )
    # Default launch folder (#448): the stored value if it's still one of the folders, else a
    # deterministic read-time fallback to the first (sorted) folder so legacy projects with folders
    # but no recorded default still launch sensibly. Folderless legacy projects stay "" (the
    # Settings UI prompts to set one; new-session disables launching into them).
    stored_default = _safe_folder(raw.get("default_folder") or "")
    default_folder = (
        stored_default if stored_default in folders else (folders[0] if folders else "")
    )
    return Project(
        id=pid,
        name=str(raw.get("name", "") or ""),
        # Read-path color normalization (#571): any stored value that isn't a valid
        # ``#rgb``/``#rrggbb`` hex degrades to ``""`` (no color) instead of poisoning the
        # sidebar. Mirrors the discipline ``validate_color`` brings to the session sidecar
        # and to the write path — hand-edited ``projects.json`` can never 500 the SPA.
        color=validate_color(raw.get("color", ""), fail_soft=True),
        folders=folders,
        default_folder=default_folder,
        launch_defaults=_coerce_launch_defaults(raw.get("launch_defaults")),
        handles=_coerce_handles(raw.get("handles")),
        learned=_coerce_learned(raw.get("learned")),
        archived=bool(raw.get("archived", False)),
        created_at=(
            float(raw["created_at"])
            if isinstance(raw.get("created_at"), int | float)
            and not isinstance(raw.get("created_at"), bool)
            else 0.0
        ),
    )


def _safe_folder(folder: str) -> str:
    """Fail-soft normalization for READS: never raise on hand-edited data."""
    f = folder.strip()
    if not f.startswith("/"):
        return ""
    while len(f) > 1 and f.endswith("/"):
        f = f[:-1]
    return f


class ProjectsUnreadable(Exception):
    """The projects index exists but cannot be read or parsed (`load(strict=True)` only)."""


def load(path: Path | None = None, *, strict: bool = False) -> dict[str, Project]:
    """Read the store; missing/corrupt files yield ``{}`` (fail-soft, like metadata).

    ``strict`` (#1932, artifact activation): a MISSING index is still ``{}`` — genuinely no
    projects — but one that exists and cannot be read, parsed or has the wrong shape raises
    `ProjectsUnreadable` instead of reading as empty. A caller whose fallback GRANTS something
    (artifacts default to on) must tell "no project" from "the index is broken"."""
    path = path or _default_path()
    if not path.exists():
        return {}
    try:
        with path.open() as fh:
            raw = json.load(fh)
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as e:
        if strict:
            raise ProjectsUnreadable(str(e)) from None
        return {}
    if not isinstance(raw, dict):
        if strict:
            raise ProjectsUnreadable("the projects index is not an object")
        return {}
    projects = raw.get("projects")
    if projects is None and strict and not raw:
        return {}  # an empty document is a store with no projects yet
    if not isinstance(projects, dict):
        if strict:
            raise ProjectsUnreadable("the projects index has no projects table")
        return {}
    out: dict[str, Project] = {}
    for pid, val in projects.items():
        if strict:
            _check_ownership(pid, val)
        if isinstance(pid, str) and isinstance(val, dict):
            out[pid] = _from_raw(pid, val)
    return out


def _check_ownership(pid: object, val: object) -> None:
    """Strict reads (#1932): everything that decides WHICH project owns a folder must be what the
    write path stores, or the read raises `ProjectsUnreadable` — never a silently dropped row or
    folder (which would lose that project's settings). Cosmetic fields (name, colour, created_at)
    stay fail-soft."""
    if not isinstance(pid, str) or not pid or not isinstance(val, dict):
        raise ProjectsUnreadable("a project entry is not an object")
    folders = val.get("folders", [])
    if not isinstance(folders, list) or not all(
        isinstance(f, str) and _safe_folder(f) for f in folders
    ):
        raise ProjectsUnreadable(f"project {pid!r} has an unreadable folder list")
    if "archived" in val and not isinstance(val["archived"], bool):
        raise ProjectsUnreadable(f"project {pid!r} has an unreadable archived flag")


def _read_locked(fh) -> dict:
    try:
        text = fh.read()
        data = json.loads(text) if text.strip() else {}
    except json.JSONDecodeError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    if not isinstance(data.get("projects"), dict):
        data["projects"] = {}
    data["version"] = 1
    return data


@contextmanager
def try_locked_index(timeout: float, path: Path | None = None):
    """:func:`locked_index` for a caller ALREADY holding an inner lock, which must therefore never
    wait on this OUTERMOST flock: it is tried without blocking until ``timeout`` and the block gets
    ``None`` when it stays busy, so the lock order can never close into a deadlock. Hold it only
    around a short synchronous section; nothing inside may mutate projects."""
    path = path or _default_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.touch(exist_ok=True)
    fh = path.open("r+")
    try:
        deadline = time.monotonic() + timeout
        while True:
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    yield None
                    return
                time.sleep(0.02)
        try:
            fh.seek(0)
            data = _read_locked(fh)
            yield {
                pid: _from_raw(pid, raw)
                for pid, raw in data["projects"].items()
                if isinstance(pid, str) and isinstance(raw, dict)
            }
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    finally:
        fh.close()


@contextmanager
def locked_index(path: Path | None = None):
    """Hold the store's OWN write lock and yield its entities, read under that lock (#967).

    The fence for "check a project, then commit something that depends on it". `create`,
    `update` (rename, folders, archive) and `delete` all take this same exclusive `flock`, so none
    of them can land while it is held. A caller that resolves a project from the yielded index
    and commits before leaving the block commits against the project exactly as it read it. No
    second lock was invented for this: the store's mutex already is the thing every project
    mutation waits on, and it is shared across instances because it is a file lock.

    **Lock order: this flock is OUTERMOST.** This module takes the launch fence inside it, for a
    change to a project's permission setting (`_launch_fence`), and a project's delete its memory
    locks (`ensure_alias_migration` releases it before touching the metadata sidecar). A
    caller holding it may take the missions store's `_write_lock` and its SQLite write lock
    inside, and no code path takes those first and this second — mission code reads projects
    through the lockless `load()`. Hold it only around a short synchronous write, off the event
    loop: never across a model call or an await, and never call `create` / `update` / `delete`
    inside it (the flock is per open file, so that would wait on itself).
    """
    path = path or _default_path()
    with _exclusive(path) as fh:
        data = _read_locked(fh)
        yield {
            pid: _from_raw(pid, raw)
            for pid, raw in data["projects"].items()
            if isinstance(pid, str) and isinstance(raw, dict)
        }


def _new_id(existing: dict) -> str:
    while True:
        pid = f"p-{secrets.token_hex(4)}"
        if pid not in existing:
            return pid


def _expect_dir(expect_dir: object, folder_list: list[str], owned: object = ()) -> None:
    """``if_dir`` (#1692): a precondition, checked under the store's lock — the folder is one this
    write NEWLY adopts (in `folder_list`, not among the folders the project already `owned`) and
    is, at this moment, a real directory (not a symlink). A spoken confirmation named an EXISTING
    folder; one removed or replaced since is never saved as the project's."""
    if expect_dir is None:
        return
    if not isinstance(expect_dir, str):
        raise ProjectError(
            said("if_dir must be a folder", "errorsSessions.projects.ifDirNotFolder"), status=422
        )
    f = _normalize_folder(expect_dir)
    if f not in folder_list or f in owned:
        raise ProjectError(
            said(
                "if_dir must be a folder this change adopts",
                "errorsSessions.projects.ifDirNotAdopted",
            ),
            status=422,
        )
    if os.path.islink(f) or not os.path.isdir(f):
        raise ProjectError(
            said("that folder is no longer there", "errorsSessions.projects.folderGone"), status=409
        )


def create(
    name: str,
    *,
    color: object = None,
    folders: object = None,
    default_folder: object = None,
    launch_defaults: object = None,
    expect_dir: object = None,
    path: Path | None = None,
) -> Project:
    """Create an entity. Creating "from a folder" is just ``folders=[cwd]``.

    ``default_folder`` (#448) is the project's default launch folder; when given it is
    auto-adopted into ``folders``. It's optional at this layer (legacy/back-compat), but the
    UI requires one on create (the folder picker)."""
    name = _validate_name(name)
    color_v = _validate_color(color)
    # Before the lock: it may ask an API client for its models (#1508).
    launch_v = validate_launch_defaults(launch_defaults) if launch_defaults is not None else {}
    folder_list = [_normalize_folder(f) for f in (folders or [])]
    if len(set(folder_list)) != len(folder_list):
        raise ProjectError(
            said("duplicate folder in request", "errorsSessions.projects.duplicateFolder"),
            status=422,
        )
    default_v = ""
    if default_folder is not None and str(default_folder).strip():
        default_v = _normalize_folder(default_folder)
        if default_v not in folder_list:
            folder_list.append(default_v)  # the default folder is always an adopted folder (#448)
    path = path or _default_path()
    with _exclusive(path) as fh:
        data = _read_locked(fh)
        _check_folder_conflicts(folder_list, data["projects"], None)
        _expect_dir(expect_dir, folder_list)
        pid = _new_id(data["projects"])
        entity = {
            "name": name,
            "color": color_v,
            "folders": sorted(folder_list),
            "default_folder": default_v,
            "archived": False,
            "created_at": time.time(),
        }
        if launch_v:
            entity["launch_defaults"] = launch_v
        data["projects"][pid] = entity
        _rewrite_in_place(fh, data)
        return _from_raw(pid, entity)


def update(
    pid: str,
    *,
    name: object = None,
    color: object = None,
    folders: object = None,
    default_folder: object = None,
    archived: object = None,
    launch_defaults: object = None,
    handles: object = None,
    forget_learned: object = None,
    expect_folders: object = None,
    expect_dir: object = None,
    expect_name: object = None,
    expect_color: object = None,
    path: Path | None = None,
) -> Project:
    """Patch an entity: rename / recolor / adopt+release folders / set the default launch folder /
    set the archive flag.

    ``expect_folders`` (#1559) is a precondition: when given, the project's folder set must equal
    it UNDER the store's lock, else 409 and nothing is written — so a caller that read the folders
    and sends a whole new list never silently drops a concurrent change.

    ``None`` means "leave unchanged" for every field (clear color with ``""``). The default folder
    (#448) is reconciled with the (possibly patched) folder set: setting one auto-adopts it; a
    ``folders`` patch that would drop the project's current explicit default folder is rejected
    unless the same request sets a new default (the default must always be one of the folders)."""
    path = path or _default_path()
    handles_v = validate_handles(handles) if handles is not None else None
    if forget_learned is not None and not (
        isinstance(forget_learned, str) and _LEARNED_ID.fullmatch(forget_learned)
    ):
        raise ProjectError(
            said(
                "forget_learned must be a learned topic's id", "errorsSessions.projects.forgetNotId"
            ),
            status=422,
        )
    launch_v: dict | None = None
    if launch_defaults is not None:
        # Before the lock: it may ask an API client for its models (#1508). The stored engine is
        # read only to keep an absent agent writable; the write below replaces the whole block.
        cur = load(path).get(pid)
        launch_v = validate_launch_defaults(
            launch_defaults,
            stored_engine=cur.launch_defaults.get("engine") if cur is not None else None,
        )
    with _exclusive(path) as fh:
        data = _read_locked(fh)
        raw = data["projects"].get(pid)
        if not isinstance(raw, dict):
            raise ProjectError(
                said("unknown project", "errorsSessions.projects.unknown"), status=404
            )
        if expect_folders is not None:
            if not isinstance(expect_folders, list) or not all(
                isinstance(f, str) for f in expect_folders
            ):
                raise ProjectError(
                    said(
                        "if_folders must be a list of folders",
                        "errorsSessions.projects.ifFoldersNotList",
                    ),
                    status=422,
                )
            stored = sorted(
                f
                for f in (_safe_folder(x) for x in raw.get("folders") or [] if isinstance(x, str))
                if f
            )
            if sorted(_normalize_folder(f) for f in expect_folders) != stored:
                raise ProjectError(
                    said(
                        "its folders changed since they were read",
                        "errorsSessions.projects.foldersChanged",
                    ),
                    status=409,
                )
        # #2768: a write that was decided on a name or colour it read (an Undo, a staged card)
        # states it; another change since wins and nothing is written, checked under this lock.
        if expect_name is not None and raw.get("name") != expect_name:
            raise ProjectError(
                said("it was renamed since it was read", "errorsSessions.projects.renamed"),
                status=409,
            )
        if expect_color is not None and (raw.get("color") or "") != expect_color:
            raise ProjectError(
                said(
                    "its colour changed since it was read", "errorsSessions.projects.colourChanged"
                ),
                status=409,
            )
        if name is not None:
            raw["name"] = _validate_name(name)
        if color is not None:
            raw["color"] = _validate_color(color)

        # Reconcile folders + default_folder together (#448) so "the default is always one of the
        # folders" holds. new_default: None = leave, "" = clear, else the normalized path.
        new_default: str | None = None
        if default_folder is not None:
            new_default = _normalize_folder(default_folder) if str(default_folder).strip() else ""
        if folders is not None:
            if not isinstance(folders, list):
                raise ProjectError(
                    said("folders must be a list", "errorsSessions.projects.foldersNotList"),
                    status=422,
                )
            folder_list = [_normalize_folder(f) for f in folders]
        else:
            folder_list = [
                f
                for f in (_safe_folder(x) for x in raw.get("folders") or [] if isinstance(x, str))
                if f
            ]
        cur_default = _safe_folder(raw.get("default_folder") or "")
        eff_default = new_default if new_default is not None else cur_default
        if eff_default and eff_default not in folder_list:
            if new_default is not None:
                folder_list.append(eff_default)  # setting a default adopts it
            else:
                raise ProjectError(
                    said(
                        f"cannot release {eff_default!r}: it is the project's default folder — "
                        "set a different default_folder in the same request",
                        "errorsSessions.projects.releaseDefault",
                        folder=repr(eff_default),
                    ),
                    status=409,
                )
        if folders is not None or new_default is not None:
            if len(set(folder_list)) != len(folder_list):
                raise ProjectError(
                    said("duplicate folder in request", "errorsSessions.projects.duplicateFolder"),
                    status=422,
                )
            _check_folder_conflicts(folder_list, data["projects"], pid)
            owned = {
                f
                for f in (_safe_folder(x) for x in raw.get("folders") or [] if isinstance(x, str))
                if f
            }
            _expect_dir(expect_dir, folder_list, owned)
            raw["folders"] = sorted(folder_list)
        if new_default is not None:
            raw["default_folder"] = eff_default
        if expect_dir is not None and folders is None and new_default is None:
            raise ProjectError(
                said(
                    "if_dir must be a folder this change adopts",
                    "errorsSessions.projects.ifDirNotAdopted",
                ),
                status=422,
            )

        if archived is not None:
            if not isinstance(archived, bool):
                raise ProjectError(
                    said("archived must be a boolean", "errorsSessions.projects.archivedNotBool"),
                    status=422,
                )
        if archived is True or folders is not None:
            deployed = _deployed_destination(pid)
            if deployed is not None:
                if archived is True and not raw.get("archived"):
                    raise ProjectError(
                        said(
                            "remove the project's playbook deployment before archiving",
                            "errorsSessions.projects.deploymentBeforeArchive",
                        ),
                        status=409,
                    )
                if folders is not None and deployed not in folder_list:
                    raise ProjectError(
                        said(
                            "the project's playbook deployment uses that folder; remove it first",
                            "errorsSessions.projects.deploymentUsesFolder",
                        ),
                        status=409,
                    )
        if archived is not None:
            raw["archived"] = archived
        stored_bypass = _stored_bypass(raw)
        if launch_v is not None:
            if launch_v:
                raw["launch_defaults"] = launch_v
            else:
                raw.pop("launch_defaults", None)
        if handles_v is not None:
            if handles_v:
                raw["handles"] = handles_v
            else:
                raw.pop("handles", None)
        if forget_learned is not None:
            # Removing an entry that is already gone changes nothing: a repeated Forget is fine.
            learned = _coerce_learned(raw.get("learned"))
            kept = [e for e in learned if e["id"] != forget_learned]
            for gone in (e for e in learned if e["id"] == forget_learned):
                # Logged (#2728), so an answer older than this Forget never brings it back.
                log = _learn_log(data)
                _log_add(log, "forgets", {"about": gone["about"].casefold(), "at": time.time()})
                data[LEARN_LOG_KEY] = log
            if kept:
                raw["learned"] = kept
            else:
                raw.pop("learned", None)
        data["projects"][pid] = raw
        # `is not`: a stored 1 is not True, and replacing it changes the grant.
        with _launch_fence(_stored_bypass(raw) is not stored_bypass):
            _rewrite_in_place(fh, data)
        return _from_raw(pid, raw)


def _learn_log(data: dict) -> dict:
    """The store's learn log, read strictly enough to trust and never raising: a damaged entry is
    dropped and raises the floor to now, so nothing older is applied on a guess."""
    raw = data.get(LEARN_LOG_KEY)
    raw = raw if isinstance(raw, dict) else {}
    floor = raw.get("floor")
    floor = float(floor) if isinstance(floor, int | float) and not isinstance(floor, bool) else 0.0
    damaged = LEARN_LOG_KEY in data and not isinstance(data.get(LEARN_LOG_KEY), dict)

    def entries(name: str, key: str, check) -> list[dict]:
        nonlocal damaged
        out = []
        items = raw.get(name, [])
        if not isinstance(items, list):
            damaged = True
            items = []
        for e in items:
            at = e.get("at") if isinstance(e, dict) else None
            if not (isinstance(at, int | float) and not isinstance(at, bool)) or not check(
                e.get(key)
            ):
                damaged = True
                continue
            out.append({key: e[key], "at": float(at)})
        return out

    log = {
        "answers": entries("answers", "id", lambda v: isinstance(v, str) and _ANSWER_ID.match(v)),
        "forgets": entries(
            "forgets", "about", lambda v: isinstance(v, str) and 0 < len(v) <= ABOUT_MAX
        ),
        "floor": floor,
    }
    if damaged:
        log["floor"] = max(floor, time.time())
    return log


def _log_add(log: dict, name: str, entry: dict) -> None:
    """Add one entry, keeping the newest ``LEARN_LOG_MAX``; what drops raises the floor."""
    items = sorted([*log[name], entry], key=lambda e: -e["at"])
    for gone in items[LEARN_LOG_MAX:]:
        log["floor"] = max(log["floor"], gone["at"])
    log[name] = items[:LEARN_LOG_MAX]


def learn(
    pid: str,
    about: object,
    *,
    answer_id: str,
    at: float | None = None,
    path: Path | None = None,
) -> str:
    """Remember that the Commander picked ``pid`` for items like ``about`` (#2728): the one writer
    of ``learned``, called only once the Commander's answer to HQ's routing question is durable.

    ``answer_id`` (``<conversation>:<turn>``) names the answer and ``at`` is its own time (default
    now). The answer is recorded in the store's learn log in the same write as its effect, so it
    is applied at most once: settled again, it returns :data:`ALREADY` and changes nothing, even
    after a Forget. The newest event wins: an answer older than the topic's entry on any project,
    or than a Forget of the topic, changes nothing (:data:`SUPERSEDED`). An unknown answer at or
    before the log's floor is refused (:data:`UNKNOWN`, nothing written). Otherwise the topic is
    removed from any other project and an existing entry here moves to the top with its id kept
    (:data:`LEARNED`). At most :data:`LEARNED_MAX` per project; the oldest drops. An unknown or
    archived project is refused (nothing written)."""
    about_v = validate_about(about)
    if not (isinstance(answer_id, str) and _ANSWER_ID.match(answer_id)):
        raise ValueError("malformed answer id")
    key = about_v.casefold()
    path = path or _default_path()
    with _exclusive(path) as fh:
        data = _read_locked(fh)
        log = _learn_log(data)
        if any(e["id"] == answer_id for e in log["answers"]):
            return ALREADY
        now = time.time() if at is None else float(at)
        if now <= log["floor"]:
            return UNKNOWN
        raw = data["projects"].get(pid)
        if not isinstance(raw, dict):
            raise ProjectError(
                said("that project no longer exists", "errorsSessions.projects.gone"), status=404
            )
        if raw.get("archived"):
            raise ProjectError(
                said("that project is archived", "errorsSessions.projects.archived"), status=409
            )
        newer = any(e["about"] == key and e["at"] >= now for e in log["forgets"]) or any(
            e["about"].casefold() == key and e["at"] > now
            for other in data["projects"].values()
            if isinstance(other, dict)
            for e in _coerce_learned(other.get("learned"))
        )
        _log_add(log, "answers", {"id": answer_id, "at": now})
        data[LEARN_LOG_KEY] = log
        if newer:
            _rewrite_in_place(fh, data)
            return SUPERSEDED
        for other_id, other in data["projects"].items():
            if other_id == pid or not isinstance(other, dict) or "learned" not in other:
                continue
            kept = [
                e for e in _coerce_learned(other.get("learned")) if e["about"].casefold() != key
            ]
            if kept:
                other["learned"] = kept
            else:
                other.pop("learned", None)
        mine = list(_coerce_learned(raw.get("learned")))
        same = next((e for e in mine if e["about"].casefold() == key), None)
        entry = {
            "id": same["id"] if same else f"lr-{secrets.token_hex(6)}",
            "about": about_v,
            "at": now,
        }
        mine = [entry, *(e for e in mine if e is not same)][:LEARNED_MAX]
        raw["learned"] = mine
        data["projects"][pid] = raw
        _rewrite_in_place(fh, data)
        return LEARNED


def _deployed_destination(pid: str) -> str | None:
    """The folder a playbook deployment holds in this project, under the caller's index flock.

    Deleting or archiving the project, or releasing that folder, would strand the deployment's
    record and its source playbook (#1191). An unreadable record refuses too (fail closed).
    """
    from .playbooks import deployment_state
    from .playbooks import store as playbook_store

    try:
        record = deployment_state.active(pid)
    except (playbook_store.StoreError, OSError):
        raise ProjectError(
            said(
                "the project's playbook deployment record cannot be read; nothing was changed",
                "errorsSessions.projects.deploymentUnreadable",
            ),
            status=409,
        ) from None
    if record is None:
        return None
    return str((record.get("destination") or {}).get("path") or "")


def delete(pid: str, path: Path | None = None) -> None:
    """Remove the entity and its shared memory (#1441). Member sessions keep their (now dangling)
    ``project_id`` and revert to folder grouping on the next resolve — session files are never
    touched.

    The memory goes FIRST, under this store's lock (the outer lock; the memory scope lock nests
    inside it): a crash between the two leaves a project without memory, never memory without a
    project, and a launch binding memory paths for this project either finishes before the scope
    is removed or finds no scope at all."""
    from . import memory

    path = path or _default_path()
    with _exclusive(path) as fh:
        data = _read_locked(fh)
        if pid not in data["projects"]:
            raise ProjectError(
                said("unknown project", "errorsSessions.projects.unknown"), status=404
            )
        if _deployed_destination(pid) is not None:
            raise ProjectError(
                said(
                    "remove the project's playbook deployment first",
                    "errorsSessions.projects.deploymentFirst",
                ),
                status=409,
            )
        if memory.valid_id(pid):  # an id no memory scope can have has nothing to remove
            try:
                memory.delete_scope(pid)
            except (memory.MemoryStoreError, OSError) as exc:
                raise ProjectError(
                    said(
                        f"could not remove the project's shared memory ({exc}) — nothing was "
                        "deleted; try again",
                        "errorsSessions.projects.memoryNotRemoved",
                        error=str(exc),
                    ),
                    status=500,
                ) from None
        # Its missions fall back to the operator's default.
        changes_grant = _stored_bypass(data["projects"][pid]) is not None
        del data["projects"][pid]
        with _launch_fence(changes_grant):
            _rewrite_in_place(fh, data)


# ---- resolution ----------------------------------------------------------------------


def owning_project(cwd: str, projects: dict[str, Project]) -> Project | None:
    """The project whose adopted folder is the most specific boundary-aware prefix of
    ``cwd`` (same semantics as ``web/src/lib/projectTree.ts``), or ``None``."""
    if not cwd:
        return None
    best: Project | None = None
    best_len = -1
    for p in projects.values():
        for f in p.folders:
            if (cwd == f or cwd.startswith(f.rstrip("/") + "/")) and len(f) > best_len:
                best, best_len = p, len(f)
    return best


def resolve(cwd: str, project_id: str, projects: dict[str, Project], *, alias: str = "") -> Ref:
    """THE assignment resolver (#361) — see the module docstring for the precedence.

    ``alias`` is the legacy per-session ``project_alias`` (#148 predecessor), kept ONE
    release as a read fallback for sessions the one-shot migration never saw: it only
    renames the implicit folder ref, it never creates identity.
    """
    if project_id:
        p = projects.get(project_id)
        if p is not None:
            return Ref(kind="project", id=p.id, name=p.name, color=p.color)
        # dangling id (deleted project): fall through, never an error
    p = owning_project(cwd, projects)
    if p is not None:
        return Ref(kind="project", id=p.id, name=p.name, color=p.color)
    # Folder-ref name: the legacy alias when present, else the full cwd — exactly the
    # pre-#361 `project_alias or cwd` string, so zero-entity rendering is unchanged
    # (clients shorten paths themselves, e.g. shortCwd/displayProjectName).
    return Ref(kind="folder", id=cwd, name=alias or cwd)


# ---- one-shot project_alias migration (#361) ------------------------------------------


def ensure_alias_migration(
    entries: list[tuple[str, str, str]],
    *,
    path: Path | None = None,
    metadata_path: Path | None = None,
) -> None:
    """Convert legacy per-session ``project_alias`` renames into project entities, once.

    ``entries`` is ``(session_key, cwd, alias)`` for every scanned session with a
    non-empty alias (the sidecar doesn't know cwds — the caller pairs them from the
    scan). Distinct ``(cwd → alias)`` pairs collapse into ONE entity adopting that
    folder, so today's "renamed projects" survive as visible entities. Guarded by a
    flag in the store, checked and set under the store's exclusive lock; before the
    migrated ``project_alias`` fields are stripped from ``metadata.json`` (the write
    path is retired), the file is backed up once (same precedent as the bare-UUID key
    migration). A one-shot summary is logged so rename-survival is observable.
    """
    path = path or _default_path()
    with _exclusive(path) as fh:
        data = _read_locked(fh)
        if data.get(_MIGRATED_KEY):
            return
        pairs: dict[tuple[str, str], list[str]] = {}
        for key, cwd, alias in entries:
            alias = (alias or "").strip()
            if not alias or not cwd:
                continue
            pairs.setdefault((_safe_folder(cwd) or cwd, alias), []).append(key)
        created: list[tuple[str, str]] = []
        skipped: list[tuple[str, str]] = []
        migrated_keys: list[str] = []
        for (cwd, alias), keys in sorted(pairs.items()):
            try:
                _check_folder_conflicts([cwd], data["projects"], None)
            except ProjectError:
                skipped.append((cwd, alias))  # folder already owned — entity wins
                continue
            pid = _new_id(data["projects"])
            data["projects"][pid] = {
                "name": alias,
                "color": "",
                "folders": [cwd],
                "archived": False,
                "created_at": time.time(),
            }
            created.append((cwd, alias))
            migrated_keys.extend(keys)
        data[_MIGRATED_KEY] = True
        _rewrite_in_place(fh, data)
    if migrated_keys:
        _strip_aliases(migrated_keys, metadata_path)
    if pairs:
        log.info(
            "project_alias migration: %d alias pair(s) found, %d entity(ies) created: %s%s",
            len(pairs),
            len(created),
            "; ".join(f"{alias!r} ← {cwd}" for cwd, alias in created) or "none",
            f"; skipped (folder already adopted): {skipped}" if skipped else "",
        )


def _strip_aliases(keys: list[str], metadata_path: Path | None) -> None:
    """Retire the migrated ``project_alias`` fields from the metadata sidecar, after a
    one-time backup so a botched migration is reversible. Unmigrated aliases (sessions
    not visible to the scan that triggered the migration) are left for the read
    fallback in :func:`resolve`."""
    from . import metadata

    mpath = metadata_path or metadata._default_path()
    if not mpath.exists():
        return
    with _exclusive(mpath) as fh:
        try:
            text = fh.read()
            data = json.loads(text) if text.strip() else {}
        except json.JSONDecodeError:
            return
        if not isinstance(data, dict):
            return
        bak = mpath.with_name(mpath.name + ".pre-projects.bak")
        if not bak.exists():
            bak.write_text(text)
        changed = False
        for key in keys:
            entry = data.get(key)
            if isinstance(entry, dict) and entry.get("project_alias"):
                entry["project_alias"] = ""
                changed = True
        if changed:
            _rewrite_in_place(fh, data)


__all__ = [
    "DEFAULT_PROJECT_ID",
    "DEFAULT_PROJECT_NAME",
    "Project",
    "ProjectError",
    "Ref",
    "load",
    "create",
    "update",
    "delete",
    "owning_project",
    "resolve",
    "ensure_alias_migration",
]
