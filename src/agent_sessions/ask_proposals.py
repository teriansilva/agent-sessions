"""Ask's session proposals: a session the operator starts with one tap (#1443 Phase 3a).

``propose_session`` (``ask_orchestrator``) stages one: the project and agent the model picked BY
INDEX, resolved here to the project's id and folder and the engine's id, plus the brief, normalized
the way delivery normalizes it. The entry lives in ``proposals/<cid>.json`` (``ask_store``'s
sidecar, through the same store boundary) and the conversation gets a card. A card is what is
SHOWN; the entry is what a tap launches, so the client can never supply what starts.

**The tap** is ``POST /api/ask/proposals/{id}/decide`` with ``start`` or ``dismiss``:

* **Idempotent and durable.** Only a ``pending`` entry can be decided; any other state is returned
  as it is. ``deciding`` is written (fsynced) BEFORE anything is spawned and the session key is
  recorded before the spawn (``headless_dispatch``'s ``on_key``), so a crash leaves a record that
  names what may have started. The conversation's decide lock is held for the whole launch; a
  ``deciding`` entry whose lock is free is one nobody is still deciding, and it becomes
  ``interrupted`` — never replayed.
* **Attended, and the bypass is the operator's.** The card's starting value is the project's
  own bypass preselection, else ``agent_defaults.bypass`` — the New session form's resolution
  (#2351) — never ``unattended_bypass_granted``; ``False`` for an agent that can't skip prompts
  (``can_bypass``). The tap (or a call's spoken confirmation, which says when it skips prompts)
  carries the value the operator saw; an absent value is ``False``. The resolved default is
  compared again INSIDE the launch fence, where a change to it commits either before (the card
  asks again) or after the spawn (``session_input.launch_fence``; a project's under the project
  store's flock, held across the spawn).
* **Re-checked before and inside the fence:** session assistance on, the agent still startable,
  the project still the one shown with the same folder, the folder still inside the roots and
  outside the exclusions. Any of those failing is ``stale`` — "out of date", nothing started.
* **Honest outcomes.** ``started`` means the engine's own store knows the session AND it was
  briefed (``Dispatch.ok``). A launch that may be running but was not proved is ``unconfirmed``
  — never reported as started, never retried. ``failed`` says nothing is running.

The launch is ``headless_dispatch.dispatch``, the one launcher every unattended start uses, for a
terminal agent. An API client (#2014: ``runtime: "api"``, pinned when the card was shown) starts
through ``mission_structured.hq_start`` instead: a structured create and the brief as its first
turn, both under an ATTENDED guard whose fenced check re-reads scope, project, folder and brief,
with ids derived from the proposal so a replayed tap never makes a second session. It skips
permission prompts only when the operator confirmed that (#2351) and its adapter can: the create
is guarded as every other, then the session is switched through the operator's own
``enable_bypass`` path before the brief (`mission_structured.hq_start`). The bypass default is
compared at the create's admission, before any record exists. The decision runs as a server
task so a launch's evidence wait (up to minutes) does not hold a request.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import re
import time

from . import ask_store, card_text, prompts, session_capacity
from .error_text import said

log = logging.getLogger(__name__)

PENDING, DECIDING = "pending", "deciding"
STARTED, UNCONFIRMED, FAILED = "started", "unconfirmed", "failed"
STALE, DISMISSED, INTERRUPTED = "stale", "dismissed", "interrupted"

#: How long shutdown waits for launches in flight. Past it a launch is cancelled; its entry stays
#: ``deciding`` and reads ``interrupted`` on the next look.
DECIDE_SHUTDOWN_WAIT_S = 30.0

INTERRUPTED_REASON = (
    "the server stopped while this was starting — it may be running; check your sessions. "
    "It is not retried."
)
DEFAULT_CHANGED = "your default for permission bypass changed since this was proposed"
#: A tap asking an API card to skip permission prompts (#2014): never offered on one.
API_NO_BYPASS = (
    "an API session HQ starts always asks before it acts; it can't skip permission prompts"
)
#: What a card's kind is called where it is said (#2014): the read-back and HQ's card list.
KIND_WORDS = {"api": "API session", "pty": "terminal session"}
PROJECT_BUSY = "the project was being changed just then, so nothing was started — try again"
#: How long the spawn may wait for the project store's flock — tried, never waited on, because it
#: is ordered OUTSIDE the launch fence this is held under (`projects.try_locked_index`).
PROJECT_LOCK_WAIT_S = 2.0
_PID_RE = re.compile(r"^[0-9a-f]{32}$")

#: Launches in flight in this process: ``{proposal id: task}``.
_TASKS: dict[str, asyncio.Task] = {}


class ProposalError(Exception):
    """A refusal the route turns into an HTTP status, with the entry's view when there is one."""

    def __init__(self, status: int, detail: str, view: dict | None = None):
        super().__init__(detail)
        self.status = status
        self.detail = detail
        self.view = view


def valid_pid(value: object) -> bool:
    return isinstance(value, str) and _PID_RE.fullmatch(value) is not None


# ---- what may be started -----------------------------------------------------------------------


def scope_refusal() -> str:
    """Why session assistance does not allow an Ask launch now, or "". Read-only, and safe inside
    the launch fence (``prefs.get_automation_policy``)."""
    from . import prefs

    cfg = prefs.get_automation_policy("session")
    if not cfg.get("enabled") or cfg.get("autonomy") not in ("suggest", "yolo"):
        return "session assistance is off or observe-only"
    return ""


def is_api(engine: str) -> bool:
    """Whether ``engine`` is a native API client (asked of its manifest, never named)."""
    from . import engines, handoff

    prov = engines.get(engine)
    return prov is not None and handoff.is_api_target(prov)


def start_state(engine: str) -> tuple[bool, str]:
    """Whether a card may start ``engine`` right now (#2014). Blocking: it may probe readiness.

    An API client takes its brief as its first structured turn, so it answers the handoff-target
    question: its kind is ready for a first turn (`kinds.API_HANDOFF_READY`) and it can start here
    (`registry.can_start`, the New session form's answer). A terminal agent answers the console
    launcher's question (`automation_runner.engine_state`) as before. Missions and automations
    keep their own, narrower answers."""
    from . import automation_runner, engines, handoff

    prov = engines.get(engine)
    if prov is None or not handoff.is_api_target(prov):
        return automation_runner.engine_state(engine)
    if engines.is_retiring(prov):
        return False, engines.REMOVED_REASON
    try:
        present = handoff.target_present(prov)
        ok, why = handoff.handoff_target_state(prov, present=present)
    except Exception:  # noqa: BLE001 — a client that can't answer is not startable
        ok, why = False, ""
    return (True, "") if ok else (False, why or f"{engine} cannot be started right now")


def can_bypass(engine: str) -> bool:
    """Whether a card for ``engine`` may start it skipping permission prompts: a terminal agent
    always can; an API client only when its adapter maps skip-permissions (``API_BYPASS_KINDS``,
    the New session form's ``can_bypass``). Asked of the manifest, never named."""
    from . import engines, handoff
    from .plugins import kinds

    prov = engines.get(engine)
    if prov is None or not handoff.is_api_target(prov):
        return True
    m = engines.manifest_of(prov)
    return m is not None and m.api is not None and m.api.kind in kinds.API_BYPASS_KINDS


def bypass_default(project_id: str = "", *, engine: str = "", index: dict | None = None) -> bool:
    """A card's starting value for permission bypass (#2351): the PROJECT's own preselection
    (`projects.bypass_preselection`) when it sets one, else ``agent_defaults.bypass`` — the New
    session form's resolution, so a card starts where that form would. ``False`` for an agent
    that can't skip prompts (``can_bypass``). Never the unattended grant: an Ask launch is
    attended, decided on the card or confirmed on a call. ``index``: a project store the caller
    already holds under its flock (the spawn fence), else it is read fresh. Blocking."""
    from . import prefs, projects

    if engine and not can_bypass(engine):
        return False
    if project_id:
        try:
            entity = (projects.load() if index is None else index).get(project_id)
        except Exception:  # noqa: BLE001 — unreadable: the global default, as the form falls back
            entity = None
        own = projects.bypass_preselection(entity) if entity is not None else None
        if own is not None:
            return own
    return bool(prefs.get_agent_defaults()["bypass"])


def default_model(project_id: str, engine: str) -> dict:
    """The model (and effort level) a plain card starts on when HQ named none: what the New
    session form would preselect for this project and agent. The project's own model, while its
    own agent is ``engine`` (`projects.model_preselection`), else the operator's defaults for an
    API client (`agent_defaults.session_defaults`). Only while the agent still lists the model
    (its whole cached list, `ask_specialists.offered_models`, never the capped list HQ is
    shown): one it stopped offering, or a list that
    cannot be read, preselects nothing, and a level the model no longer lists is dropped, as on
    the form (`resolveSessionDefault`). A terminal agent takes no level. ``{}`` for the agent's
    own default. The card shows what it returns and the operator confirms it. Blocking."""
    from . import ask_specialists, model_choice, prefs, projects

    saved: dict = {}
    if project_id:
        try:
            entity = projects.load().get(project_id)
        except Exception:  # noqa: BLE001 — unreadable: the operator's defaults, as the form falls back
            entity = None
        if entity is not None:
            saved = projects.model_preselection(entity, engine)
    api = is_api(engine)
    if not saved and api:
        saved = dict(prefs.get_agent_defaults()["session_defaults"].get(engine) or {})
    if not saved.get("model"):
        return {}
    efforts = next(
        (
            levels
            for mid, _label, levels in ask_specialists.offered_models(engine)
            if mid == saved["model"] and mid != model_choice.DEFAULT
        ),
        None,
    )
    if efforts is None:
        return {}
    out = {"model": saved["model"]}
    if api and saved.get("effort") and saved["effort"] in efforts:
        out["effort"] = saved["effort"]
    return out


def _row_default(row: dict, index: dict | None = None) -> bool:
    """``bypass_default`` for a stored card, read now."""
    return bypass_default(str(row.get("project_id") or ""), engine=row["engine"], index=index)


def _real(cwd: str) -> str:
    return os.path.realpath(cwd)


def _folder_refusal(row: dict) -> str:
    """The folder still exists, resolves to the SAME place it did when the card was shown
    (``real``, stored at proposal time), and is inside the boundary."""
    from . import automation_runner

    real = _real(row["cwd"])
    if real != row["real"]:
        return "the project folder moved since this was proposed"
    ok, why = automation_runner.folder_ok(real)
    return "" if ok else why


def _project_refusal(row: dict, index: dict | None = None) -> str:
    """The project still exists, is not archived, and still has the folder the card showed.
    ``index`` is a store read under its own flock (the spawn's hold), else it is read fresh."""
    from . import mission_targets

    project, why = mission_targets.resolve_chosen_project(row["project_id"], index=index)
    if project is None:
        return why
    if project["cwd"] != row["cwd"]:
        return "the project's folder changed since this was proposed"
    return ""


def _brief_refusal(brief: str) -> str:
    """The brief, against the secrets known NOW, under the registration fence: a secret registered
    after the card was shown is caught here — the brief is never launched altered, and never
    launched carrying it. Blocking."""
    from . import template_secrets

    with template_secrets.registration_fence():
        try:
            same = ask_store.shown_text(brief, ask_store.BRIEF_MAX) == brief
        except ask_store.StoreRefused:
            return "secrets could not be checked just now, so nothing was started"
    return "" if same else ask_store.BRIEF_NOW_SECRET


def _specialist_refusal(row: dict) -> str:
    """A card started from a specialist (#1910) starts the version it SHOWED, and only while that
    is still the specialist's current, unarchived version on the card's agent: an edit, an archive
    or a move to another agent since the card was shown makes it out of date. Blocking."""
    pinned = row.get("specialist")
    if not pinned:
        return ""
    from . import specialists_store

    try:
        spec = specialists_store.get(pinned["id"])
    except specialists_store.NotFound:
        return "that specialist no longer exists"
    except specialists_store.StoreError as e:
        return f"the specialist could not be read just now ({e})"
    if spec["archived"]:
        return "that specialist was archived since this was proposed"
    cur = spec["current"]
    if cur["version"] != pinned["version"] or cur["engine"] != row["engine"]:
        return "that specialist was edited since this was proposed — ask HQ again"
    # A skill it carries changed in the Library while the card waited: the launch's bundle build
    # would refuse it, so the card is out of date now rather than a failed start later. Read the
    # way the Specialists page reads it (`library_revisions`): a specialist with no skills has
    # nothing to prove (Hermes on #1912), and a library that can't be read just now flags nothing
    # rather than spending the card, because the bundle build stays the last word at launch.
    pins = cur.get("skills") or []
    if pins:
        from . import specialists

        try:
            library = specialists.library_revisions()
        except Exception:  # noqa: BLE001 — unreadable: flag nothing, as the page does
            library = None
        if library is not None:
            moved = [p["id"] for p in pins if library.get(p.get("id")) != p.get("revision")]
            if moved:
                return (
                    f"a skill that specialist carries ({', '.join(moved)}) changed in the "
                    "Library since this was proposed"
                )
    return ""


def _skills_refusal(row: dict) -> str:
    """A skill the card gives its session (#2849) left the Library since: out of date. A Library
    that can't be read flags nothing; the launch stays the last word. Blocking."""
    if not row.get("skills"):
        return ""
    from . import session_skills

    try:
        session_skills.check(row["skills"])
    except session_skills.Refused as e:
        return "" if e.transient else e.detail
    return ""


def specialist_launch_args(row: dict, *, api: bool = False) -> dict:
    """The dispatch arguments a card started from a specialist adds: the pinned ``(id, version)``
    and that version's model (`None` for the agent's default). Empty for a plain session.

    ``api``: an API card's create (`mission_structured.hq_start`) also carries the version's
    effort, because the create re-checks model AND effort against the version
    (`specialist_launch.check_api`); without it every card of a specialist pinned to a level was
    refused (#2453). A terminal launch takes no level."""
    pinned = row.get("specialist")
    if not pinned:
        return {}
    from . import model_grades, specialists_store

    version = specialists_store.version(pinned["id"], pinned["version"])
    model = version["model"]
    out = {
        "specialist": (pinned["id"], pinned["version"]),
        "model": None if model == model_grades.DEFAULT_MODEL else model,
    }
    if api:
        out["effort"] = version["effort"]
    return out


def plain_launch_args(row: dict, *, api: bool = False) -> dict:
    """The model (and, for an API card, the effort level) a plain card showed, for its launch.
    Empty for the agent's defaults. Re-validated by the launch against the agent's list as it is
    then (`model_choice.select`, `select_api_choice`): one no longer offered fails the start,
    never falls back. A terminal launch takes no level; its card never carries one (a terminal
    agent's models list none). Pure."""
    out = {"model": row["model"]} if row.get("model") else {}
    if api and out and row.get("effort"):
        out["effort"] = row["effort"]
    if row.get("skills"):
        out["skills"] = list(row["skills"])  # Library skills HQ gave it (#2849)
    return out


def precheck(row: dict) -> str:
    """Everything a start depends on, before ``deciding`` is written. Returns the stale reason, or
    "". Blocking."""
    why = scope_refusal()
    if why:
        return why
    ok, why = start_state(row["engine"])
    if not ok:
        return why
    if (row.get("runtime") == "api") != is_api(row["engine"]):
        # The kind the card showed is the kind that starts, never a silent switch (#2014).
        return "this agent's kind of session changed since this was proposed"
    return (
        _project_refusal(row)
        or _folder_refusal(row)
        or _brief_refusal(row["brief"])
        or _specialist_refusal(row)
        or _skills_refusal(row)
    )


# ---- the sidecar -------------------------------------------------------------------------------


def _find(rows: list[dict], pid: str) -> dict | None:
    return next((r for r in rows if r.get("id") == pid), None)


def add(cid: str, entry: dict) -> dict:
    """Store a NEW pending entry. Raises ask_store.Withheld / StoreRefused. Blocking."""
    with ask_store.proposals_lock(cid):
        rows = ask_store.read_proposals(cid)
        entry = card_text.with_msgs(entry)
        written = ask_store.write_proposals(cid, [*rows, entry], fresh=entry["id"])
    return written[-1]


def _resumes(row: dict, decision: object) -> bool:
    """A confirm of an ``unsettled`` operation its runner can resume (#1786's move)."""
    from . import ask_operations

    return (
        row.get("kind") == "operation" and decision == "confirm" and ask_operations._resumable(row)
    )


def _update(cid: str, pid: str, **changes) -> dict | None:
    """Re-read under the sidecar lock, apply ``changes`` to one entry, write. Blocking."""
    with ask_store.proposals_lock(cid):
        rows = ask_store.read_proposals(cid)
        row = _find(rows, pid)
        if row is None:
            return None
        row.update(card_text.with_msgs(changes))
        written = ask_store.write_proposals(cid, rows)
    return _find(written, pid)


def note_waits(cid: str, pid: str, reason: str) -> bool:
    """Say on a card why it waits for the Commander (#2494): only while it is still ``pending``,
    under the sidecar lock, so a tap's claim (which clears the reason in the same lock) always
    wins. Whether it was written. Blocking."""
    with ask_store.proposals_lock(cid):
        rows = ask_store.read_proposals(cid)
        row = _find(rows, pid)
        if row is None or row.get("state") != PENDING:
            return False
        row.update(card_text.with_msgs({"reason": reason}))  # a message never outlives its words
        ask_store.write_proposals(cid, rows)
    return True


def _row(cid: str, pid: str) -> dict | None:
    return _find(ask_store.read_proposals(cid), pid)


def locate(pid: str) -> str | None:
    """The conversation holding proposal ``pid``. Blocking."""
    with contextlib.suppress(FileNotFoundError):
        for name in sorted(os.listdir(ask_store.root() / "proposals")):
            cid = name[: -len(".json")] if name.endswith(".json") else ""
            if not ask_store.valid_cid(cid):
                continue
            try:
                if _row(cid, pid) is not None:
                    return cid
            except ask_store.SidecarUnreadable:
                continue
    return None


def recover(cid: str) -> None:
    """A ``deciding`` entry whose decide lock is free was abandoned by a stopped server: it is
    ``interrupted`` — reported, never replayed. Blocking."""
    try:
        rows = ask_store.read_proposals(cid)
    except (ask_store.SidecarUnreadable, ask_store.ConversationNotFound):
        return
    if not any(r.get("state") == DECIDING for r in rows):
        return
    fd = ask_store.try_decide_lock(cid)
    if fd is None:
        return  # a launch is running
    try:
        with ask_store.proposals_lock(cid):
            rows = ask_store.read_proposals(cid)
            changed = False
            for r in rows:
                if r.get("state") == DECIDING:
                    reason = INTERRUPTED_REASON
                    if r.get("kind") == "message":
                        from . import ask_messages

                        reason = ask_messages.interrupted_reason(r)
                    if r.get("kind") == "command":
                        from . import hq_shell

                        reason = hq_shell.interrupted_reason(r)
                    if r.get("kind") == "operation":
                        from . import ask_operations

                        reason = card_text.msg("cards.common.interrupted")
                        if ask_operations.resumes_after_a_stop(r):
                            # A move that had noted what it committed (#1786) is finished from
                            # there, never left half done: confirm again resumes it.
                            r.update(
                                card_text.with_msgs(
                                    {
                                        "state": ask_operations.UNSETTLED,
                                        "outcome": card_text.msg("cards.common.resumeAfterStop"),
                                        "settled_at": time.time(),
                                    }
                                )
                            )
                            changed = True
                            continue
                    adopted = _derived_key_if_exists(r)
                    if adopted:
                        # #2398: the session the claim created exists. It is reported and
                        # adopted into the record (its key), never created again.
                        reason = INTERRUPTED_EXISTS
                        r["session_key"] = adopted
                    # Its message beside the words (#2614 L2 C), as `_update` writes one.
                    r.update(
                        card_text.with_msgs(
                            {"state": INTERRUPTED, "reason": reason, "settled_at": time.time()}
                        )
                    )
                    changed = True
            if changed:
                ask_store.write_proposals(cid, rows)
    finally:
        os.close(fd)


INTERRUPTED_EXISTS = (
    "the server stopped while this was starting; the session it started exists and is linked "
    "here. It is not started again."
)


def _derived_key_if_exists(row: dict) -> str:
    """An interrupted API start (#2398): the key of the session its claim derived, when that
    session exists, else "". Never raises. Blocking."""
    if row.get("kind") != "session" or row.get("runtime") != "api":
        return ""
    try:
        from . import mission_structured, native_runtime

        session_id, _brief = mission_structured.hq_ids(row["id"])
        native_runtime._session(row["engine"], session_id, retiring_ok=True)
    except Exception:  # noqa: BLE001 — absent or unreadable: nothing to adopt
        return ""
    return f"{row['engine']}:{session_id}"


def view(row: dict) -> dict:
    """What the card may show and offer — nothing the decide route would refuse."""
    state = row.get("state")
    return {
        "state": state,
        "engine": row.get("engine") or "",
        # The kind of session a tap starts (#2014): pinned when the card was shown.
        "runtime": "api" if row.get("runtime") == "api" else "pty",
        "bypass_default": bool(row.get("bypass_default")),
        "bypass": row.get("bypass"),
        # The model and effort level it starts on, when HQ picked them; absent: the defaults.
        **{k: row[k] for k in ("model", "effort") if row.get(k)},
        # The Library skills it gives the session (#2849).
        **({"skills": list(row["skills"])} if row.get("skills") else {}),
        # Whether the card offers the bypass switch at all (#2351): the agent can skip prompts.
        "can_bypass": bool(row.get("bypass_default")) or _can_bypass_safe(row.get("engine")),
        # An interrupted start whose session exists is linked too (#2398: adopted, never re-made).
        "session_key": row.get("session_key")
        if state in (STARTED, UNCONFIRMED)
        or (state == INTERRUPTED and row.get("reason") == INTERRUPTED_EXISTS)
        else "",
        "reason": row.get("reason") or "",
        "notice": row.get("notice") or "",
        "can_start": state == PENDING,
        "can_dismiss": state == PENDING,
        # HQ started it on the Commander's Authority setting (#2391): "Started by HQ".
        **({"decided_by": "hq"} if row.get("decided_by") == "hq" and state != PENDING else {}),
        # A subagent's start (#2398): "Start a subagent" / "Started by HQ · subagent".
        **(
            {"subagent": row["subagent"]["handle"]} if isinstance(row.get("subagent"), dict) else {}
        ),
        # The files it hands to the session (#2572): names, kinds and sizes, never ids.
        **(
            {
                "files": [
                    {"name": f["name"], "kind": f["kind"], "size": f["size"]} for f in row["files"]
                ]
            }
            if row.get("files")
            else {}
        ),
    }


def _can_bypass_safe(engine: object) -> bool:
    try:
        return isinstance(engine, str) and bool(engine) and can_bypass(engine)
    except Exception:  # noqa: BLE001 — a roster that can't answer offers no switch
        return False


def views(cid: str) -> tuple[str, dict[str, dict]]:
    """``("ok", {id: view})``, or ``("unknown", {})`` when the sidecar cannot be read. Settles
    abandoned launches first. Blocking."""
    recover(cid)
    try:
        rows = ask_store.read_proposals(cid)
    except (ask_store.SidecarUnreadable, ask_store.ConversationNotFound):
        return "unknown", {}
    by_id = {r["id"]: r for r in rows if isinstance(r.get("id"), str)}
    out = {pid: _any_view(r) for pid, r in by_id.items()}
    for pid, r in by_id.items():
        old = by_id.get(r.get("replaces") or "")
        if old is not None:
            # What changed against the card it replaced (#2251 G5), read from the two stored
            # entries: the trace the old card leaves once it is no longer drawn.
            out[pid]["changes"] = changes(old, r)
    return "ok", out


#: The most changes a card lists, and the longest value it quotes.
CHANGES_MAX = 6
CHANGE_VALUE_MAX = 80


def _short(value: object) -> str:
    text = " ".join(str(value).split())
    return text if len(text) <= CHANGE_VALUE_MAX else text[: CHANGE_VALUE_MAX - 1] + "…"


def changes(old: dict, new: dict) -> list[dict]:
    """``[{field, from, to}]`` between a replaced card and its replacement: display fields only,
    as stored (each already through the store boundary), each value cut short. A long text
    (a brief, a message) is named, not quoted. Pure."""
    out: list[dict] = []

    def add(name: str, a: object, b: object, quote: bool = True) -> None:
        if a == b or len(out) >= CHANGES_MAX:
            return
        if quote:
            out.append({"field": name, "from": _short(a or ""), "to": _short(b or "")})
        else:
            out.append({"field": name, "from": "", "to": ""})

    def file_names(row: dict) -> str:
        return ", ".join(str(f.get("name") or "") for f in row.get("files") or [])

    kind = new.get("kind")
    if kind == "session":
        add("project", old.get("project"), new.get("project"))
        add("folder", old.get("cwd"), new.get("cwd"))
        add("agent", old.get("agent"), new.get("agent"))
        add("model", old.get("model") or "default", new.get("model") or "default")
        add("effort", old.get("effort") or "default", new.get("effort") or "default")
        add("skills", ", ".join(old.get("skills") or []), ", ".join(new.get("skills") or []))
        add("brief", old.get("brief"), new.get("brief"), quote=False)
        add("files", file_names(old), file_names(new))  # #2572
    elif kind == "message":
        add("recipient", (old.get("recipient") or {}).get("label"),
            (new.get("recipient") or {}).get("label"))  # fmt: skip
        add("text", old.get("text"), new.get("text"), quote=False)
    elif kind == "command":
        add("command", old.get("command"), new.get("command"))
        add("folder", old.get("cwd"), new.get("cwd"))
        add("file", old.get("path"), new.get("path"))
        add("timeout", old.get("timeout"), new.get("timeout"))
        add("content", old.get("content"), new.get("content"), quote=False)
    else:
        add("action", old.get("op"), new.get("op"))
        add("target", old.get("title"), new.get("title"))
        a, b = old.get("fields") or {}, new.get("fields") or {}
        for k in sorted(set(a) | set(b)):
            va, vb = a.get(k), b.get(k)
            if isinstance(va, str | int | bool | None) and isinstance(vb, str | int | bool | None):
                add(k, "" if va is None else va, "" if vb is None else vb)
        add("files", file_names(old), file_names(new))  # #2572: a send's files
        if not out and old.get("binding") != new.get("binding"):
            # Only what the card binds changed (a Library draft's files, say): named, not quoted.
            add("content", "x", "y", quote=False)
    return out


def _any_view(row: dict) -> dict:
    from . import ask_messages, ask_operations

    if row.get("kind") == "operation":
        out = ask_operations.view(row)
    elif row.get("kind") == "message":
        out = ask_messages.view(row)
    elif row.get("kind") == "command":
        from . import hq_shell

        out = hq_shell.view(row)
    else:
        out = view(row)
    for key in ("replaced_by", "replaces"):  # the card that replaced it, or it replaced (#2120)
        if row.get(key):
            out[key] = row[key]
    return out


# ---- the decision ------------------------------------------------------------------------------


#: How long a tap waits for the conversation's decide lock before answering 409: a launch that
#: just returned its card to `pending` writes that state a moment before it lets the lock go.
DECIDE_LOCK_WAIT_S = 2.0
#: How long a command's Stop waits for its card to settle (#2404).
STOP_WAIT_S = 15.0


async def _decide_lock(cid: str) -> int | None:
    deadline = time.monotonic() + DECIDE_LOCK_WAIT_S
    while True:
        fd = await asyncio.to_thread(ask_store.try_decide_lock, cid)
        if fd is not None or time.monotonic() >= deadline:
            return fd
        row_states = await asyncio.to_thread(_states, cid)
        if DECIDING in row_states:
            return None  # a launch is genuinely running: answer at once
        await asyncio.sleep(0.05)


def _states(cid: str) -> set[str]:
    try:
        return {str(r.get("state")) for r in ask_store.read_proposals(cid)}
    except ask_store.SidecarUnreadable:
        return set()


async def decide(
    pid: str,
    decision: str,
    *,
    bypass: bool,
    registry,
    operator=None,
    app=None,
    inputs=None,
    bare: bool = True,
    in_process: bool = False,
) -> tuple[int, dict]:
    """Decide one proposal. Returns ``(HTTP status, view)``; raises ProposalError.

    An HQ operation (#1559, ``kind: "operation"``) is handed to ``ask_operations`` with the decide
    lock, the tapping ``operator`` (``asgi_call.Operator``) and the ``app`` it runs through."""
    from . import ask_operations

    if decision not in ("start", "dismiss", "confirm", "send", "stop"):
        raise ProposalError(
            422,
            said(
                "decision must be start, confirm, send, stop or dismiss",
                "errorsHqCards.decide.decisionInvalid",
            ),
        )
    cid = await asyncio.to_thread(locate, pid)
    if cid is None:
        raise ProposalError(404, said("no such proposal", "errorsChat.edits.suchProposal"))
    if decision == "stop":
        # A running command's own Stop (#2404): it never takes the decide lock (the run holds
        # it); the run's unit is stopped and the card settles `stopped`.
        from . import hq_shell

        row = await asyncio.to_thread(_row, cid, pid)
        if row is None:
            raise ProposalError(404, said("no such proposal", "errorsChat.edits.suchProposal"))
        if row.get("kind") != "command" or not bare:
            raise ProposalError(
                422,
                said(
                    'only a running command takes {"decision": "stop"}',
                    "errorsHqCards.decide.stopOnlyCommand",
                ),
            )
        hq_shell.stop_card(pid)
        t = hq_shell._TASKS.get(pid)
        if t is not None:
            with contextlib.suppress(Exception):
                await asyncio.wait({t}, timeout=STOP_WAIT_S)
        row = await asyncio.to_thread(_row, cid, pid)
        return 200, hq_shell.view(row or {})
    fd = await _decide_lock(cid)
    if fd is None:
        row = await asyncio.to_thread(_row, cid, pid)
        if row is None:
            raise ProposalError(404, said("no such proposal", "errorsChat.edits.suchProposal"))
        if row.get("state") != PENDING and not _resumes(row, decision):
            # The same tap again, while it runs or after.
            return 200, _any_view(row)
        raise ProposalError(
            409,
            said(
                "another session from this conversation is still starting — try again shortly",
                "errorsHqCards.decide.sessionStarting",
            ),
        )
    handed = False
    try:
        row = await asyncio.to_thread(_row, cid, pid)
        if row is None:
            raise ProposalError(404, said("no such proposal", "errorsChat.edits.suchProposal"))
        if row.get("kind") == "message":
            # A message (#1833) is decided by exactly `{"decision": "send" | "dismiss"}`: the
            # stored entry is what is sent, so nothing else a request carries is read.
            if not bare or decision not in ("send", "dismiss"):
                raise ProposalError(
                    422,
                    said(
                        'a message takes exactly {"decision": "send" | "dismiss"}',
                        "errorsHqCards.decide.messageDecisions",
                    ),
                )
            from . import ask_messages

            handed = True  # `decide_locked` owns the lock from here, whatever happens
            return await ask_messages.decide_locked(cid, row, fd, decision)
        if row.get("kind") == "command":
            # HQ's command or file write (#2404): exactly `{"decision": "confirm" | "dismiss"}`;
            # the stored entry is what runs.
            if not bare or decision not in ("confirm", "dismiss"):
                raise ProposalError(
                    422,
                    said(
                        'a command takes exactly {"decision": "confirm" | "dismiss"}',
                        "errorsHqCards.decide.commandDecisions",
                    ),
                )
            if decision == "confirm" and in_process:
                # Never by HQ's own in-process calls (a call's voice included): a command is
                # confirmed on the Commander's screen, or run under their Authority setting.
                raise ProposalError(
                    403, prompts.for_model("a command is confirmed on {user}'s screen")
                )
            from . import hq_shell

            handed = True  # `decide_locked` owns the lock from here, whatever happens
            return await hq_shell.decide_locked(cid, row, fd, decision)
        if decision == "send":
            raise ProposalError(
                422, said("only a message is sent", "errorsHqCards.decide.sendOnlyMessage")
            )
        if row.get("kind") == "operation":
            if row.get("state") != PENDING and not _resumes(row, decision):
                return 200, ask_operations.view(row)
            if operator is None or app is None:
                raise ProposalError(
                    503,
                    said(
                        "operations can't run in this process", "errorsHqCards.decide.noOperations"
                    ),
                )
            handed = True  # `decide_locked` owns the lock from here, whatever happens
            return await ask_operations.decide_locked(
                cid, row, fd, decision, operator=operator, app=app, inputs=inputs
            )
        if row.get("state") != PENDING:
            return 200, view(row)
        if decision == "confirm":
            raise ProposalError(
                422,
                said(
                    "a session proposal is started or dismissed",
                    "errorsHqCards.decide.sessionDecisions",
                ),
            )
        if (
            bypass
            and decision == "start"
            and not await asyncio.to_thread(can_bypass, row["engine"])
        ):
            raise ProposalError(422, said(API_NO_BYPASS, "errorsHqCards.decide.apiNoBypass"))
        if decision == "dismiss":
            row = await asyncio.to_thread(
                _update, cid, pid, state=DISMISSED, notice="", settled_at=time.time()
            )
            return 200, view(row or {})
        status, out, task = await _start_locked(cid, row, fd, registry, bool(bypass))
        handed = task is not None
        return status, out
    finally:
        if not handed:
            os.close(fd)


async def _start_locked(
    cid: str, row: dict, fd: int, registry, bypass: bool, act=None
) -> tuple[int, dict, asyncio.Task | None]:
    """A session card's start, under the conversation's decide lock ``fd``, shared by the tap and
    HQ's act (#2391): the same re-checks, the same durable ``deciding`` write, the same launch.
    Returns ``(status, view, task)``; the task owns ``fd`` when there is one. ``act``
    (`hq_acts.Act`): the grant is asked right before the ``deciding`` write (raises
    ``hq_acts.Waits``, nothing written), the write records ``decided_by: "hq"``, the claim is
    logged (fail closed), and the launch re-checks the grant at the create and at the first turn."""
    from . import hq_acts

    pid = row["id"]
    api = row.get("runtime") == "api"
    why = await asyncio.to_thread(precheck, row)
    if why:
        row = await asyncio.to_thread(
            _update, cid, pid, state=STALE, reason=why, notice="", settled_at=time.time()
        )
        return 200, view(row or {}), None
    current = await asyncio.to_thread(_row_default, row)
    if current != row["bypass_default"]:
        if act is not None:
            raise hq_acts.Waits(DEFAULT_CHANGED)
        # Re-confirm: the card shows the new starting value and the operator taps again.
        row = await asyncio.to_thread(
            _update, cid, pid, bypass_default=current, notice="default_changed"
        )
        raise ProposalError(
            409, said(DEFAULT_CHANGED, "errorsHqCards.decide.defaultChanged"), view(row or {})
        )
    # WHAT THE OPERATOR APPROVED is what launches: the brief and folder as read before the
    # `deciding` write, never a copy that write re-admitted (and may have scrubbed).
    approved = {
        k: row[k]
        for k in ("id", "turn_id", "engine", "cwd", "real", "brief", "project_id", "project")
    }
    approved["bypass_default"] = row["bypass_default"]
    approved["kind"] = "session"  # its effective class is read off it at every boundary (#2391)
    if api:
        approved["runtime"] = "api"
    if row.get("specialist"):
        # The specialist version the card showed (#1910): part of what was approved.
        approved["specialist"] = dict(row["specialist"])
    if row.get("skills"):
        approved["skills"] = list(row["skills"])  # the Library skills it gives (#2849)
    for k in ("model", "effort"):
        if row.get(k):
            # The model and effort level the card showed: part of what was approved.
            approved[k] = row[k]
    if row.get("files"):
        # The files the card showed (#2572): part of what was approved.
        approved["files"] = [dict(f) for f in row["files"]]
    approved["decided_at"] = decided_at = time.time()
    by_hq: dict = {}
    if act is not None:
        # The last check before the claim, after the awaits (#2391): nothing is written on a no.
        why = act.admits({**row, "bypass": bool(bypass)})
        if why:
            raise hq_acts.Waits(why)
        by_hq = {"decided_by": "hq", "authority_rev": act.revision}
    # DURABLE BEFORE ANYTHING IS SPAWNED: from here on a crash leaves `deciding`, which the
    # next read settles as `interrupted`.
    claimed = await asyncio.to_thread(
        _update,
        cid,
        pid,
        state=DECIDING,
        bypass=bool(bypass),
        notice="",
        reason="",
        decided_at=decided_at,
        **by_hq,
    )
    if claimed is None:
        if act is not None:
            raise hq_acts.Waits("the card is no longer tracked")
        raise ProposalError(404, said("no such proposal", "errorsChat.edits.suchProposal"))
    if act is not None and not await asyncio.to_thread(
        act.claimed, claimed, cid, op=ACT_OP, label=ACT_LABEL, title=row.get("project") or ""
    ):
        await asyncio.to_thread(_back_to_pending, cid, pid, "")
        raise hq_acts.Waits("the acts log could not be written, so HQ did not run it")
    launch = _launch_api if api else _launch
    approved["bypass"] = bool(bypass)
    if act is not None:
        task = asyncio.create_task(launch(cid, approved, fd, registry, act=act))
    else:
        task = asyncio.create_task(launch(cid, approved, fd, registry))
    _TASKS[pid] = task
    return 202, view(claimed), task


#: How an HQ session start is named in the acts log (#2391).
ACT_OP, ACT_LABEL = "session.start", "Start a session"
#: How long a turn waits for a session HQ started itself (create and first turn) before it says
#: "starting" and lets the card and the follower report the end (#2391). Chosen before measuring.
ACT_START_WAIT_S = 45.0


def _back_to_pending(cid: str, pid: str, reason: str, notice: str = "") -> dict | None:
    """An act refused before any effect (#2391): the card is the Commander's again, as it was,
    with why. ``notice``: a capacity refusal at the create (#2398) says so, as a tap's does.
    Blocking."""
    return _update(
        cid,
        pid,
        state=PENDING,
        bypass=None,
        session_key="",
        notice=notice,
        decided_at=None,
        decided_by=None,
        authority_rev=None,
        reason=reason,
        # A card the Commander has again carries no copies: the next start makes its own.
        copies=None,
    )


def permission_facts(row: dict) -> dict:
    """Whether the session HQ just started asks before it acts, and why when the Commander's
    setting is to skip prompts but it asks (#2487): said to HQ, so a setting is never dropped
    silently. Blocking."""
    if row.get("bypass") is True:
        return {"skips_permission_prompts": True}
    out: dict = {"skips_permission_prompts": False}
    if row.get("bypass_default"):
        why = str(row.get("guarded_why") or "it may not skip them now")
        out["permission_note"] = (
            "The default is to skip permission prompts, but this session asks before it acts: "
            f"{why}. Say so."
        )
    elif not _can_bypass_safe(row.get("engine")) and bypass_default(
        str(row.get("project_id") or "")
    ):
        out["permission_note"] = (
            "The default is to skip permission prompts, but this agent can't skip them, so "
            "this session asks before it acts. Say so."
        )
    return out


async def act_start(cid: str, row: dict, fd: int, act, registry=None) -> asyncio.Task | dict:
    """HQ starts a session card itself (#2391): the card's own start (`_start_locked`), with the
    permission setting the card starts from (#2487: the project's own, else the Commander's
    default), as the tap would. Skipping prompts is *widens*; where the Commander's Authority
    keeps that class on a card, an API session starts asking instead, and HQ says so
    (`permission_facts`). Outside console mode (#2768 N1) a terminal card stays a card (#1613
    D17: no new unattended starts for terminals). The grant is asked again at every boundary, on
    the class of the mode chosen here. Returns the launch task (it owns ``fd``), or the entry
    settled stale; raises ``hq_acts.Waits`` when it stays a card."""
    from . import hq_acts

    terminal = row.get("runtime") != "api"
    if terminal and not getattr(act, "console", False):
        raise hq_acts.Waits(
            "a terminal session is always started on its card; HQ starts API sessions itself"
        )
    if terminal and registry is None:
        raise hq_acts.Waits("the session runner isn't available in this process")
    bypass = bool(row.get("bypass_default"))
    if bypass and not terminal:
        why = await asyncio.to_thread(act.admits, {**row, "bypass": True})
        bypass = not why
        if why != str(row.get("guarded_why") or ""):
            await asyncio.to_thread(_update, cid, row["id"], guarded_why=why)
    status, out, task = await _start_locked(
        cid, row, fd, registry if terminal else None, bypass, act=act
    )
    if task is None:
        return await asyncio.to_thread(_row, cid, row["id"]) or out
    return task


async def _launch(cid: str, row: dict, fd: int, registry, act=None) -> None:
    """Run the launch and write its outcome — whatever happened. Owns ``fd`` (the decide lock).
    ``act`` (`hq_acts.Act`, console mode, #2768): HQ started this terminal card itself; the grant
    is asked again INSIDE the launch fence (`authorize`), so immediately before the spawn. Refused
    there: nothing was spawned and the card is the Commander's again (``pending``, with why)."""
    from . import headless_dispatch

    pid = row["id"]
    recorded = {"key": ""}
    fenced = {"why": "", "grant": ""}

    def on_key(key: str) -> None:
        # BEFORE the spawn: a record naming a session that never came to be is honest, one
        # missing a session that did is not. A refusal here (raised) stops the launch.
        if _update(cid, pid, session_key=key) is None:
            raise RuntimeError("the proposal is gone")
        recorded["key"] = key

    held: dict = {"active": False, "index": None}

    @contextlib.contextmanager
    def spawn_fence():
        # HELD ACROSS `authorize` AND THE SPAWN, inside the launch fence: what the check reads
        # stays true until the process exists. The project store's flock is OUTERMOST, so it is
        # TRIED here, never waited on (`projects.try_locked_index`); the registration fence keeps
        # a secret from becoming known between the brief's check and the spawn.
        from . import projects, template_secrets

        with (
            projects.try_locked_index(PROJECT_LOCK_WAIT_S) as index,
            template_secrets.registration_fence(),
        ):
            held.update(active=True, index=index)
            try:
                yield
            finally:
                held.update(active=False, index=None)

    def authorize(_epoch) -> str | None:
        # INSIDE the launch fence. A change to session assistance or to the bypass default
        # commits under the same fence, so it lands before this read (and refuses) or after the
        # spawn. Under `spawn_fence` (the spawn itself) the project is read from the index held
        # under its flock and the brief under the registration fence, both kept until the
        # process exists. Outside it (an engine's preflight probe) they are read fresh.
        why = scope_refusal()
        if (
            not why
            and _row_default(row, held["index"] if held["active"] else None)
            != row["bypass_default"]
        ):
            why = DEFAULT_CHANGED
        if not why and held["active"] and held["index"] is None:
            why = PROJECT_BUSY
        why = (
            why
            or _project_refusal(row, held["index"] if held["active"] else None)
            or _folder_refusal(row)
            or _brief_refusal(row["brief"])
        )
        if not why and act is not None:
            # HQ's own start (#2768): its grant, asked here, inside the fence, before the spawn.
            why = fenced["grant"] = act.admits(row)
        fenced["why"] = why
        return why or None

    outcome: dict
    try:
        try:
            # A plain card takes no thread hop here: nothing may suspend between the tap and the
            # dispatch's `on_key` that a plain launch did not suspend at before (#1910).
            try:
                extra = (
                    await asyncio.to_thread(specialist_launch_args, row)
                    if row.get("specialist")
                    else plain_launch_args(row)
                )
            except Exception:  # noqa: BLE001 — the version was checked at precheck; gone since
                raise headless_dispatch.DispatchError(
                    "the specialist could not be read just now"
                ) from None
            out = await headless_dispatch.dispatch(
                engine=row["engine"],
                cwd=row["real"],
                brief=row["brief"],
                registry=registry,
                bypass=bool(row["bypass"]),
                on_key=on_key,
                authorize=authorize,
                spawn_fence=spawn_fence,
                # The delivery checks the brief again as it is typed (`handoff.claim_seed_guarded`).
                guard_secrets=True,
                # From a specialist (#1910): its version, its model, its skills. Re-validated by
                # the dispatch itself against the engine and model it resolves.
                **extra,
            )
        except headless_dispatch.DispatchError as e:
            outcome = {"state": FAILED, "reason": f"{e} — nothing was started"}
        else:
            outcome = _outcome(out, fenced["why"])
            if fenced["grant"] and not out.launched and outcome.get("reason") == fenced["grant"]:
                outcome = {"state": PENDING, "reason": fenced["grant"]}
    except asyncio.CancelledError:
        # Shutdown: the entry stays `deciding` and reads `interrupted` once this lock is gone.
        os.close(fd)
        _TASKS.pop(pid, None)
        raise
    except Exception as e:  # noqa: BLE001 — a decision must always settle
        log.warning("ask launch failed (%s)", type(e).__name__)
        outcome = (
            {
                "state": UNCONFIRMED,
                "reason": "the launch stopped unexpectedly — it may be running; check your "
                "sessions. It is not retried.",
            }
            if recorded["key"]
            else {"state": FAILED, "reason": "the launch failed before anything was started"}
        )
    try:
        if outcome.get("state") == PENDING:
            await asyncio.to_thread(_back_to_pending, cid, pid, outcome["reason"])
        elif outcome.pop("retry", False):
            # Nothing was spawned and nothing about the card changed: it can be tapped again.
            notice = outcome.pop("notice", "busy")
            await asyncio.to_thread(
                _update, cid, pid, state=PENDING, bypass=None, session_key="", notice=notice
            )
        elif outcome.pop("reconfirm", False):
            current = await asyncio.to_thread(_row_default, row)
            await asyncio.to_thread(
                _update,
                cid,
                pid,
                state=PENDING,
                bypass=None,
                session_key="",
                bypass_default=current,
                notice="default_changed",
            )
        else:
            await asyncio.to_thread(_update, cid, pid, settled_at=time.time(), **outcome)
            if outcome.get("state") == STARTED and outcome.get("session_key"):
                # A session Ask started is FOLLOWED from its conversation (#1443 Phase 4).
                await asyncio.to_thread(_follow_started, cid, outcome["session_key"], row)
        if act is not None:
            # The settled line (#2768): ``pending`` when it went back to the Commander.
            await asyncio.to_thread(
                act.settled, pid, cid, op=ACT_OP, label=ACT_LABEL,
                title=str(row.get("project") or ""),
                state=str(outcome.get("state") or PENDING),
                outcome=str(outcome.get("reason") or outcome.get("session_key") or ""),
            )  # fmt: skip
    except Exception as e:  # noqa: BLE001 — the entry stays `deciding` → `interrupted`
        log.warning("ask launch outcome not recorded (%s)", type(e).__name__)
    finally:
        os.close(fd)
        _TASKS.pop(pid, None)


async def _launch_api(cid: str, row: dict, fd: int, registry, act=None) -> None:
    """An API card's launch (#2014): `mission_structured.hq_start`, settled from the same facts as
    a terminal launch. Owns ``fd`` (the decide lock).

    ``act`` (`hq_acts.Act`, #2391): HQ started it on the Commander's Authority setting. The grant
    is asked again INSIDE the fenced check, so immediately before the create and again before the
    first turn. Refused before the create: nothing exists, and the card is the Commander's again
    (``pending``, with why). Refused at the first turn: the session was created and its first
    message is not sent; the worker is contained as for any refused first turn, both are said, and
    nothing is retried."""
    from . import headless_dispatch, hq_handoff_files, hq_rules, mission_structured

    pid = row["id"]
    recorded = {"key": ""}
    fenced = {"why": "", "grant": "", "admitted": False}
    #: The upload-store copies of the card's files (#2572), once made, and whether a first turn
    #: may have carried them (then they stay: the session may be reading them).
    copies: list[str] = []
    delivered = {"maybe": False}

    def on_key(key: str) -> None:
        if _update(cid, pid, session_key=key) is None:
            raise RuntimeError("the proposal is gone")
        recorded["key"] = key

    def check() -> tuple[bool, str]:
        # INSIDE the write fence (`session_input.admit_native`), at the create AND at the first
        # turn: a withdrawal commits entirely before this read (refused) or after the worker's
        # tokens were issued (refused at its claim). The brief is read under the registration
        # fence (`_brief_refusal`), as at the tap. The bypass default is compared at the
        # create's admission only (#2351) — the API card's spawn boundary, before any record
        # exists, so a card that asks again replays nothing. A change after that commits after
        # the spawn, as on a terminal card: the operator's confirmed value stands.
        why = (
            scope_refusal()
            or (
                DEFAULT_CHANGED
                if (act is None or row["bypass"])
                and not fenced["admitted"]
                and _row_default(row) != row["bypass_default"]
                else ""
            )
            or _project_refusal(row)
            or _folder_refusal(row)
            or _brief_refusal(row["brief"])
        )
        if not why and act is not None:
            # The act's grant, at this effect boundary (#2391): authority, logout, call, D4.
            why = fenced["grant"] = act.admits(row)
        fenced["why"] = why
        fenced["admitted"] = fenced["admitted"] or not why
        return (not why), why

    outcome: dict
    try:
        try:
            # HQ drives what it started (#2397): the record is ahead of the session, never behind
            # it, and is written inside the write fence like every driver change.
            await asyncio.to_thread(_record_driver, cid, row)
            try:
                extra = (
                    await asyncio.to_thread(specialist_launch_args, row, api=True)
                    if row.get("specialist")
                    else plain_launch_args(row, api=True)
                )
            except Exception:  # noqa: BLE001 — the version was checked at precheck; gone since
                raise headless_dispatch.DispatchError(
                    "the specialist could not be read just now"
                ) from None
            if row.get("files"):
                # Files travel with the handoff (#2572): copied now, after the claim and before
                # the create, each re-checked (still in the chat, not taken back, not secret).
                try:
                    copies[:] = await asyncio.to_thread(
                        lambda: hq_handoff_files.copy_for_session(
                            cid, row["files"], pid=pid, claimed_at=row["decided_at"]
                        )
                    )
                except hq_handoff_files.Refused as e:
                    raise headless_dispatch.DispatchError(str(e)) from None
                # Recorded on the claimed card before the create (#2572): what the turn carries.
                await asyncio.to_thread(_update, cid, pid, copies=list(copies))
            out = await mission_structured.hq_start(
                proposal_id=pid,
                engine=row["engine"],
                cwd=row["real"],
                brief=row["brief"],
                on_key=on_key,
                check=check,
                bypass=bool(row["bypass"]),
                attachments=list(copies) or None,
                # The Commander's standing rules ride with the brief (#2729), read right before
                # it is sent: an agent-only note, never part of the brief's text.
                preamble_of=lambda: hq_rules.handoff_preamble(row["engine"]),
                **extra,
            )
        except headless_dispatch.DispatchError as e:
            outcome = {"state": FAILED, "reason": f"{e} — nothing was started"}
        else:
            delivered["maybe"] = bool(out.launched) and (
                bool(out.briefed) or out.seed_outcome not in ("not_attempted", "zero_write")
            )
            if not out.launched and fenced["why"] == DEFAULT_CHANGED:
                outcome = {"reconfirm": True}  # the card shows the new starting value
            elif not out.launched and fenced["grant"]:
                # The act's grant refused it before the create (#2391): nothing exists, and the
                # card is the Commander's again.
                outcome = {"state": PENDING, "reason": fenced["grant"]}
            elif not out.launched and getattr(out, "capacity", ""):
                # The session limit or the specialist pool refused the create before anything
                # existed (#2398, as a terminal card's does, #1819): the card is not spent, it
                # goes back to pending with the notice, and a queued subagent back to its queue.
                outcome = {
                    "state": PENDING,
                    "reason": str(out.reason or "")[:400],
                    "notice": "session_limit"
                    if out.capacity == session_capacity.SESSION_LIMIT
                    else "capacity",
                }
            elif not out.launched and fenced["why"]:
                # Refused inside the fence before anything ran: the card is out of date.
                outcome = {"state": STALE, "reason": fenced["why"], "session_key": ""}
            else:
                outcome = _outcome(out, "")
                if fenced["grant"] and out.launched and not out.briefed:
                    # Created, then refused at the first turn (#2391): both are said, and the
                    # worker's containment (or not) is the launch's own fact.
                    outcome["reason"] = (
                        f"the session was created, but its first message was not sent "
                        f"({fenced['grant']}); {outcome.get('reason') or ''}"
                    )[:400]
    except asyncio.CancelledError:
        os.close(fd)
        _TASKS.pop(pid, None)
        raise
    except Exception as e:  # noqa: BLE001 — a decision must always settle
        log.warning("ask api launch failed (%s)", type(e).__name__)
        # A session that may exist may be reading its files: they stay.
        delivered["maybe"] = bool(recorded["key"])
        outcome = (
            {
                "state": UNCONFIRMED,
                "reason": "the launch stopped unexpectedly — it may be running; check your "
                "sessions. It is not retried.",
            }
            if recorded["key"]
            else {"state": FAILED, "reason": "the launch failed before anything was started"}
        )
    if copies and not delivered["maybe"]:
        # Nothing carried them (#2572): no create, or a first turn refused before any claim.
        await asyncio.to_thread(hq_handoff_files.discard_copies, copies)
    try:
        outcome.pop("retry", None)
        notice = outcome.pop("notice", "") if outcome.get("state") == PENDING else ""
        outcome.pop("notice", None)
        if outcome.pop("reconfirm", False):
            # The bypass default changed inside the launch (#2351): nothing ran, and the card
            # asks again with the new starting value.
            current = await asyncio.to_thread(_row_default, row)
            await asyncio.to_thread(
                _update,
                cid,
                pid,
                state=PENDING,
                bypass=None,
                session_key="",
                bypass_default=current,
                notice="default_changed",
                copies=None,
            )
            if act is not None:
                await asyncio.to_thread(
                    act.settled, pid, cid, op=ACT_OP, label=ACT_LABEL,
                    title=str(row.get("project") or ""), state=PENDING, outcome=DEFAULT_CHANGED,
                )  # fmt: skip
            return
        if outcome.get("state") == PENDING:
            await asyncio.to_thread(_back_to_pending, cid, pid, outcome["reason"], notice)
        else:
            await asyncio.to_thread(_update, cid, pid, settled_at=time.time(), **outcome)
        if outcome.get("state") == STARTED and outcome.get("session_key"):
            await asyncio.to_thread(_follow_started, cid, outcome["session_key"], row)
        if act is not None:
            await asyncio.to_thread(
                act.settled, pid, cid, op=ACT_OP, label=ACT_LABEL,
                title=str(row.get("project") or ""), state=str(outcome.get("state") or ""),
                outcome=str(outcome.get("reason") or outcome.get("session_key") or ""),
            )  # fmt: skip
    except Exception as e:  # noqa: BLE001 — the entry stays `deciding` → `interrupted`
        log.warning("ask api launch outcome not recorded (%s)", type(e).__name__)
    finally:
        os.close(fd)
        _TASKS.pop(pid, None)


def _record_driver(cid: str, row: dict) -> None:
    """The session this API card starts is HQ's to drive, from this conversation (#2397). Its key
    is derived from the proposal id (`mission_structured.hq_ids`), the one `hq_start` creates.
    Raises ``DispatchError`` when it cannot be recorded: nothing is started."""
    from . import headless_dispatch, hq_subagents, mission_structured, session_driver

    try:
        session_id, _brief = mission_structured.hq_ids(row["id"])
        # The task that started it (#2398): the badge's "HQ · task n". A label only.
        task = hq_subagents.task_ref(cid, str(row.get("turn_id") or ""))
        session_driver.record_start(
            f"{row['engine']}:{session_id}", cid, str(row.get("project") or ""), task
        )
    except Exception as e:  # noqa: BLE001 — unrecorded: never a session HQ can't account for
        raise headless_dispatch.DispatchError(
            f"who drives it could not be recorded ({type(e).__name__})"
        ) from None


def _follow_started(cid: str, key: str, row: dict) -> None:
    from . import ask_follow

    try:
        ask_follow.follow(
            cid,
            key,
            title=str(row.get("project") or ""),
            via="start",
            reason=row["id"],
            since=row.get("decided_at"),
        )
    except Exception as e:  # noqa: BLE001 — the follower's pass reconciles it later
        log.warning("ask follow not recorded yet (%s)", type(e).__name__)


def _outcome(out, fenced_why: str) -> dict:
    """The entry's settled state from the dispatch's own facts — never a summary of them."""
    if not out.ok and out.teardown in ("leaked", "spared", "error"):
        # A teardown that did not PROVE the boundary empty: something may be running, whatever
        # `launched` says (it stays false until the socket answers, after the spawn).
        return {
            "state": UNCONFIRMED,
            "reason": f"{out.reason or 'it was not confirmed'} — it may be running; check your "
            "sessions. It is not retried.",
            "session_key": out.adopt_key,
        }
    if not out.launched:
        if fenced_why and out.reason == fenced_why:
            if fenced_why == DEFAULT_CHANGED:
                return {"reconfirm": True}
            if fenced_why == PROJECT_BUSY:
                return {"retry": True}
            return {"state": STALE, "reason": fenced_why, "session_key": ""}
        if out.refusal == session_capacity.SESSION_LIMIT:
            # The operator archives a session and taps again (#1819): the card isn't spent.
            return {"retry": True, "notice": "session_limit"}
        return {
            "state": FAILED,
            "reason": f"{out.reason or 'the launch did not happen'} — nothing was started",
            "session_key": "",
        }
    if out.ok:
        return {"state": STARTED, "reason": "", "session_key": out.adopt_key}
    if out.teardown == "stopped":
        return {
            "state": FAILED,
            "reason": f"{out.reason or 'it did not start'} — it was stopped; nothing is running",
            "session_key": "",
        }
    return {
        "state": UNCONFIRMED,
        "reason": f"{out.reason or 'it was not confirmed'} — it may be running; check your "
        "sessions. It is not retried.",
        "session_key": out.adopt_key,
    }


def running(pid: str) -> bool:
    return pid in _TASKS


async def drain(timeout: float = DECIDE_SHUTDOWN_WAIT_S) -> None:
    """Let launches in flight settle before the app goes away; cancel what is still running."""
    pending = set(_TASKS.values())
    if not pending:
        return
    log.info("waiting for %d Ask launch(es) to settle", len(pending))
    _done, late = await asyncio.wait(pending, timeout=timeout)
    for t in late:
        t.cancel()
    if late:
        await asyncio.wait(late, timeout=5)


# ---- replacing and withdrawing a card (#2120) ---------------------------------------------------

#: What a replacement or a withdrawal can report about the card it named.
REPLACED, BUSY, MISSING = "replaced", "busy", "missing"


def replace_refusal(cid: str, pid: object, kind: str) -> str:
    """Why ``pid`` can't be named as the card a NEW ``kind`` card replaces, or ``""``. Checked
    before anything is staged, so a wrong id stages nothing. Only a card of this conversation's
    sidecar, and of the same kind, can be replaced; its state is NOT checked here — a card
    decided meanwhile still lets the new card stage, and the replacement reports what won.
    Blocking."""
    if not valid_pid(pid):
        return "replaces must be the action_id of a card you proposed in this conversation"
    try:
        row = _row(cid, str(pid))
    except ask_store.SidecarUnreadable:
        return "the cards of this conversation could not be read just now; nothing was proposed"
    if row is None:
        return "replaces names no card of this conversation; nothing was proposed"
    if row.get("kind") != kind:
        return f"replaces names a {row.get('kind')} card, not a {kind} card; nothing was proposed"
    return ""


async def supersede(cid: str, old: str, new: str) -> str:
    """Settle card ``old`` as replaced by the just-staged card ``new`` (#2120): ``pending →
    dismissed`` with ``replaced_by``, a compare-and-set under the conversation's decide lock AND
    its sidecar lock, so a tap, a spoken confirm or another replacement deciding the same card
    can't interleave. Returns ``"replaced"``, ``"busy"`` (a decision of this conversation is
    running; the old card stays as it is), ``"missing"``, or the old card's own state when
    something else got there first — that state is never relabelled. Nothing is undone."""
    fd = await _decide_lock(cid)
    if fd is None:
        return BUSY
    try:
        return await asyncio.to_thread(_supersede_locked, cid, old, new)
    finally:
        os.close(fd)


def _supersede_locked(cid: str, old: str, new: str) -> str:
    with ask_store.proposals_lock(cid):
        rows = ask_store.read_proposals(cid)
        row, repl = _find(rows, old), _find(rows, new)
        if row is None or repl is None:
            return MISSING
        state = str(row.get("state"))
        if state != PENDING:
            return state
        row.update(state=DISMISSED, replaced_by=new, settled_at=time.time())
        repl["replaces"] = old  # the call reads it back as "Changed: …"
        if row.get("kind") == "session":
            row["notice"] = ""  # as a tap's dismiss leaves it
        ask_store.write_proposals(cid, rows)
    return REPLACED
