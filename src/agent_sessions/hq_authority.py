"""HQ's authority: what HQ does on its own and what it asks first (#2390, epic #2070 §1, A1).

One prefs block, ``hq_authority``: ``{"classes": {<class>: "ask" | "act"}, "revision": n}``,
written only by the Commander through ``PUT /api/hq/authority`` (login, CSRF, Origin, and never
from HQ's own in-process calls: ``asgi_call`` marks those, and the route refuses them). It is read
only at the write boundary, never from model output: a turn snapshots it when it starts
(:func:`snapshot`) and the act path re-reads it immediately before the claim and again immediately
before the route call (:func:`admits`).

**Classes.** Every catalog operation has exactly one class (:data:`CLASS_OF`, server-authored and
pinned against ``ask_operations.CATALOG``): the class of its EFFECTIVE action, the strongest of
what it sets in motion, so it may be stronger than the card's own ``risk`` stamp. Screen (#2102)
always acts and is not stored. An absent block, an unknown class or an unknown value reads as
``ask`` (fail closed); an upgrade therefore keeps Ask first (D1).

**What can act in this version** is :data:`ACTABLE` (A1: reversible; A1b, #2391: starts or
sends; A1c-destructive, #2396: destructive, RISKY). A stored ``act`` for another class is the
Commander's own configuration, kept and shown, and changes nothing until the child of #2070 that
adds its class here ships.

**The effective class** is the action's class when it runs (:func:`effective_class`): the catalog
table for an operation, except where the action's own facts decide it (an automation run now is
*external* when its approved scope reaches outside, *widens* when it starts a bypass session, and
*external* when its scope can't be read); a session start is *starts*, or *widens* when it
skips permission prompts (a terminal card by its starting value, an API start by the mode it is
really given, #2487); a connector message is *starts*; a drive send or adopt (#2397) is
*starts*, or *external* in a session that skips permission prompts. It is derived at staging, at the
claim and at the effect boundary, so a change in between can only make the act ask.

**D4, after untrusted text** (#2391): once a turn or its conversation read agent- or
outside-authored text (A1's recorded taint), a class in :data:`TAINT_GATED` asks first unless the
Commander switched that class's ``untrusted`` switch on (``{"untrusted": {"starts": true}}``, off
by default, RISKY). A missing, malformed or non-boolean value reads as off. Screen and reversible
act in a tainted turn (epic §1).

**Always acts** (:data:`ALWAYS_ACTS`, #2729, the Commander's N1–N7 on #2494): keeping the
Commander's own words as a standing rule or a note runs at once in every mode and after untrusted
text, shown as one line with Undo, never a card to confirm. Its class stays *starts* (shown and
logged); only the setting and D4 are not asked. Stop, a logout and an ended call still refuse it.

**Revocation.** A logout bumps an in-memory epoch (:func:`logged_out`, a logout hook): sessions
are stateless, so a cookie stays valid after a sign-out and the epoch is what refuses an act a
turn begun before it would still make. Nothing here survives a restart, and neither does a turn.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from . import i18n, prefs
from .error_text import said

KEY = "hq_authority"
ASK, ACT = "ask", "act"
#: The stored classes, in the order the Settings page shows them. Screen is not stored.
#: B3 (#2404) adds *runs commands*: HQ's shell, and a file write outside its workspace.
CLASSES = ("reversible", "starts", "destructive", "external", "widens", "runs_commands")
#: The classes labelled RISKY in Settings (D2): they may be set to act, with that label.
RISKY = frozenset({"destructive", "external", "widens", "runs_commands"})
#: The classes HQ can act on in this version (#2070 A1, A1b #2391, A1c-destructive #2396, B3
#: #2404). The other RISKY classes (external, widens) follow in their own children.
ACTABLE = frozenset({"reversible", "starts", "destructive", "runs_commands"})
#: The classes that ask first after HQ read untrusted text unless their switch is on (D4, #2391).
#: Screen and reversible act in a tainted turn (epic §1); every later class is gated.
TAINT_GATED = frozenset(CLASSES) - {"reversible"}
#: The classes whose "also after untrusted text" switch exists in this version: every gated class
#: that can act (#2391 starts, #2396 destructive, #2404 runs commands); external and widens add
#: theirs with their acting.
UNTRUSTED_SWITCHES = ("starts", "destructive", "runs_commands")
#: Why a gated class asks first in a tainted conversation (D4), said on the card and to HQ.
TAINT_REASON = "HQ read text from a session or connector in this conversation, so this asks first"
#: Each class in the words a card uses to say why it asks first (the Settings rows' own names).
CLASS_WORDS = {
    "reversible": "reversible changes",
    "starts": "starts or sends",
    "destructive": "destructive changes",
    "external": "external calls",
    "widens": "changes that widen access",
    "runs_commands": "running commands",
}
#: The modes (#2494 N1–N7, #2768). ``console``: HQ does everything directly, like a console
#: agent: every class acts, the D4 card rule and the per-turn caps do not apply, and the
#: always-a-card entries act too (`ask_orchestrator._act_refusal`). ``advanced``: the presets and
#: the per-class grid below, exactly as before. The one hard limit holds in both: HQ can never
#: write this block (`routes/hq_authority.py` refuses every in-process request).
CONSOLE, ADVANCED = "console", "advanced"
MODES = (CONSOLE, ADVANCED)
#: What an absent block, or one stored before the mode existed, reads as (N7: the default for
#: this install). An upgraded install with a stored Authority block and no mode therefore reads
#: console; the Commander can go back to Advanced in Settings, and the classes are kept.
DEFAULT_MODE = CONSOLE
#: Console mode is a broad grant (every class acts, no D4 card, unattended terminal starts). The
#: Commander approved it in their own comment on #2494 (164571, 2026-12-19, approving N1–N7 in
#: 163551). A release that sets this False makes console unavailable again: a ``console`` write
#: is 422 and a stored ``console`` reads ``advanced``.
CONSOLE_APPROVED = True
#: Operations HQ runs itself in every Authority mode and after untrusted text (#2729, N1–N7 on
#: #2494): what they keep is the Commander's own words, verbatim from the message of the turn they
#: began, and the line that shows it has Undo. Pinned in `tests/test_hq_learning.py`.
ALWAYS_ACTS = frozenset({"learn.rule", "learn.note"})
#: Presets set the classes together; any other mix reads as "custom". D10 (#2404): runs commands
#: asks under Ask first and Standard and acts under Full control. A block stored before B3 has no
#: runs_commands value, which reads ask: an upgraded Full control reads Custom until the Commander
#: picks Full control again, so an upgrade never grants HQ a shell.
PRESETS: dict[str, dict[str, str]] = {
    "ask_first": {c: ASK for c in CLASSES},
    "standard": {c: (ACT if c == "reversible" else ASK) for c in CLASSES},
    "full": {c: ACT for c in CLASSES},
}

#: Every catalog operation's class (the effective action, epic §1). Ambiguous entries take the
#: stronger class, so in A1 they stay cards. Pinned against the catalog in the tests.
CLASS_OF: dict[str, str] = {
    # sessions
    "session.rename": "reversible",
    "session.tag": "reversible",
    "session.color": "reversible",
    "session.favorite": "reversible",
    "session.unfavorite": "reversible",
    "session.move": "reversible",
    "session.unarchive": "reversible",
    "session.review_exclude": "reversible",
    "session.orchestration_exclude": "reversible",
    "session.archive": "destructive",  # stops its agent
    "session.close": "destructive",  # stops its agent / worker
    "sessions.archive_older": "destructive",
    "session.review": "external",  # its transcript goes to the AI endpoint
    "session.review_include": "external",  # …and keeps going there
    "session.orchestration_include": "widens",  # mission control may act on it again
    # driving an API session HQ drives (#2397): a turn, a stop, a queued turn taken back, and
    # taking over driving. A send or an adopt into a session that skips permission prompts is
    # *external* (`effective_class`: classed with what that session may do).
    "session.send": "starts",
    "session.interrupt": "starts",
    "session.withdraw": "starts",
    "session.adopt": "starts",
    # projects
    "project.rename": "reversible",
    "project.color": "reversible",
    "project.unarchive": "reversible",
    "project.default": "reversible",
    "project.create": "reversible",
    "project.add_folder": "reversible",
    "project.remove_folder": "reversible",
    "project.default_folder": "reversible",
    "project.archive": "destructive",  # stops its sessions' agents
    "project.delete": "destructive",
    "projects.auto_sort": "external",
    # the Library
    "playbook.create": "reversible",
    "playbook.duplicate": "reversible",
    "playbook.edit": "destructive",  # saves over the version it read
    # A change for the canvas (#3047). HQ never runs it, whatever this class is set to
    # (`ask_operations.canvas_only`): only the operator's Save there writes anything.
    "playbook.draw": "starts",
    "skill.create": "reversible",
    "skill.import": "reversible",
    "skill.edit": "reversible",  # saves a new copy
    "automation.create": "reversible",  # saved switched off
    "automation.edit": "starts",  # changes what an enabled automation's next runs tell agents
    # starts its approved action once now; its scope decides (`effective_class`, #2391)
    "automation.run_now": "starts",
    "automation.widen": "widens",
    "automation.enable": "widens",  # runs agents unattended
    "specialist.create": "reversible",
    "specialist.edit": "reversible",  # a new version
    "specialist.archive": "reversible",
    "specialist.unarchive": "reversible",
    "secret.create": "reversible",
    "secret.create_project": "reversible",
    "secret.create_file": "reversible",
    "secret.access_off": "reversible",
    "secret.access_on": "widens",
    "secret.bind": "widens",
    "secret.store_attachment": "destructive",  # removes the chat copy
    # missions (drafts; approving a plan stays the Commander's own)
    "team.assemble": "reversible",
    "team.assign": "reversible",
    "team.set_override": "reversible",
    "team.clear_override": "reversible",
    "mission.create": "reversible",
    "mission.create_local": "reversible",
    "mission.plan": "reversible",
    # types into a session the mission holds; the route keeps the mission's own guards (#2391)
    "mission.relay": "starts",
    # project memory
    "memory.edit": "starts",  # text the project's agents read
    "memory.delete": "destructive",
    # learning from a correction (#2729, I9 on #2494): a standing rule or a note changes what
    # HQ and the agents it briefs are told
    "learn.rule": "starts",
    "learn.note": "starts",
    # MCP servers
    "mcp.create": "widens",
    "mcp.install": "external",
    "mcp.check": "external",
    "mcp.enable": "widens",
    # a new server entry naming a library secret, like a create (#2430); enabled nowhere yet
    "mcp.duplicate": "widens",
    # the workflow gallery (#2731): setting an item up turns on an automation that starts agents
    # unattended. Also card-only (`ask_operations.card_only`).
    "workflow.install": "widens",
    # its Undo (#2792): deletes the automation that setup made. Only the Commander's Undo tap
    # stages it (`ask_undo`); no HQ tool names it.
    "workflow.undo": "destructive",
    # files in the Commander's Nextcloud (#2875), anywhere the account may write: these add or
    # move, and never replace
    "storage.upload": "external",
    "storage.folder": "external",
    "storage.move": "external",
    # saves over, or deletes, exactly the version HQ saw; no Undo of ours
    "storage.replace": "destructive",
    "storage.delete": "destructive",
    # its Undo: only his tap stages it (`ask_undo`)
    "storage.undo": "external",
    # an issue or a comment on the Commander's connected forge (#2998), under his account there
    "forge.issue": "external",
    "forge.comment": "external",
    # ... and a change to one: title, text, state, labels
    "forge.edit": "external",
    "forge.close": "external",
    "forge.reopen": "external",
    "forge.labels": "external",
    "forge.pull": "external",
    # into the branch it goes to, at the exact commit HQ read; no Undo
    "forge.merge": "destructive",
    # its Undo: only his tap stages it (`ask_undo`)
    "forge.undo": "external",
    # single entries in the Commander's own calendar and contacts (#2881), never one with guests,
    # only where he let HQ change things
    "calendar.add": "external",
    "calendar.change": "external",
    "calendar.cancel": "external",
    "calendar.contact_add": "external",
    "calendar.contact_change": "external",
    # its Undo: only his tap stages it (`ask_undo`)
    "calendar.undo": "external",
}


#: Every proposal kind's class (#2391), pinned against `ask_store.PROPOSAL_KINDS`. An operation's
#: is its catalog entry's (`CLASS_OF`); a nudge (`send_nudge`) keeps its own authority (#1960) and
#: never takes this path. The kinds' dynamic rule is `effective_class`.
KIND_CLASS: dict[str, str | None] = {
    "session": "starts",  # widens when it skips permission prompts
    "message": "starts",  # a connector message, to anyone its account reaches (#2494)
    "operation": None,  # the catalog entry's class
    "nudge": None,  # its own authority (#1960), not this setting
    # HQ's shell (#2404): runs commands; a file write inside HQ's own workspace is reversible
    # (`hq_shell.command_class`, re-derived at every boundary).
    "command": "runs_commands",
}
#: An automation's approved action kinds that stay inside BattleLab when run now (#2391). Anything
#: else (a plugin action: a webhook call, a push, a share), an unknown kind, or a scope that can't
#: be read is external.
_INSIDE_ACTIONS = frozenset({"start_session", "start_mission", "send_to_session", "tell_hq"})
#: Drive entries whose class the session's permission mode decides (#2397): *starts*, or
#: *external* in a session that skips permission prompts (the card's `bypass` fact, re-read at the
#: claim and at the boundary); a missing fact reads as the stronger class.
BYPASS_EXTERNAL = frozenset({"session.send", "session.adopt"})


def automation_reach(scope: object) -> str:
    """The class an automation's run now takes from its approved scope (`GET /api/automations/{id}`
    `scope`): *starts* for an action inside BattleLab, *widens* for a session it starts with
    permission bypass, *external* for anything else and for a missing or unreadable scope."""
    if not isinstance(scope, dict):
        return "external"
    action = scope.get("action")
    if not isinstance(action, str) or action not in _INSIDE_ACTIONS:
        return "external"
    if action == "start_session" and scope.get("bypass") is not False:
        return "widens"
    return "starts"


def effective_class(row: dict, facts: dict | None = None) -> str:
    """The class of what ``row`` (a sidecar entry) would do NOW (#2391, epic §1's effective-action
    rule). ``facts`` are an operation's facts as read at this boundary (its staged facts when
    omitted). Fails toward the stronger class: anything unrecognised is *widens*."""
    kind = row.get("kind")
    if kind == "operation":
        op_id = str(row.get("op") or "")
        if op_id == "automation.run_now":
            basis = facts if facts is not None else row.get("facts")
            reach = basis.get("reach") if isinstance(basis, dict) else None
            return reach if reach in ("starts", "external", "widens") else "external"
        if op_id in BYPASS_EXTERNAL:
            basis = facts if facts is not None else row.get("facts")
            bypass = basis.get("bypass") if isinstance(basis, dict) else None
            return class_of(op_id) if bypass is False else "external"
        return class_of(op_id)
    if kind == "session":
        # A start that skips permission prompts is widens. An API card says so once its start is
        # given that mode (`ask_proposals.act_start`, #2487), so every later check of the same
        # start asks for it too; a terminal card by its starting value.
        if row.get("runtime") == "api":
            return "widens" if row.get("bypass") is True else "starts"
        return "widens" if row.get("bypass_default") is not False else "starts"
    if kind == "message":
        return "starts"
    if kind == "command":
        from . import hq_shell

        return hq_shell.command_class(row)
    return "widens"


class AuthorityError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def always_acts(row: dict) -> bool:
    """Whether this entry runs at once whatever the Authority setting (:data:`ALWAYS_ACTS`)."""
    return row.get("kind") == "operation" and str(row.get("op") or "") in ALWAYS_ACTS


def class_of(op_id: str) -> str:
    """The class of a catalog operation; an unknown one is ``widens`` (never acts)."""
    return CLASS_OF.get(op_id, "widens")


def _coerce(raw: object) -> tuple[dict[str, str], int]:
    classes = {c: ASK for c in CLASSES}
    revision = 0
    if isinstance(raw, dict):
        stored = raw.get("classes")
        if isinstance(stored, dict):
            for c in CLASSES:
                if stored.get(c) == ACT:
                    classes[c] = ACT
        rev = raw.get("revision")
        if isinstance(rev, int) and not isinstance(rev, bool) and rev >= 0:
            revision = rev
    return classes, revision


def _coerce_untrusted(raw: object) -> dict[str, bool]:
    """The D4 switches (#2391). Fail closed: only a stored ``true`` is on; a missing block, a
    missing class, ``"true"``, ``1`` or any other value is off."""
    stored = raw.get("untrusted") if isinstance(raw, dict) else None
    return {c: isinstance(stored, dict) and stored.get(c) is True for c in UNTRUSTED_SWITCHES}


def _coerce_mode(raw: object) -> str:
    """The mode (#2768): a stored ``console`` or ``advanced``; absent reads `DEFAULT_MODE`; any
    other value reads ``advanced`` (fail closed: the grid, Ask first unless it says otherwise)."""
    stored = raw.get("mode") if isinstance(raw, dict) else None
    if stored is None:
        return DEFAULT_MODE
    return stored if stored in MODES else ADVANCED


def preset_of(classes: dict[str, str]) -> str:
    for name, values in PRESETS.items():
        if all(classes.get(c) == v for c, v in values.items()):
            return name
    return "custom"


@dataclass(frozen=True)
class Snapshot:
    """The authority a turn began under: its revision and the classes then."""

    revision: int
    classes: tuple[tuple[str, str], ...]
    #: The D4 switches then (#2391): ``(class, on)``. Off unless stored ``true``.
    untrusted: tuple[tuple[str, bool], ...] = ()
    #: The mode then (#2768): ``console`` or ``advanced``.
    mode: str = ADVANCED

    def setting(self, klass: str) -> str:
        return dict(self.classes).get(klass, ASK)

    def after_untrusted(self, klass: str) -> bool:
        return dict(self.untrusted).get(klass) is True

    @property
    def preset(self) -> str:
        return CONSOLE if self.console else preset_of(dict(self.classes))

    @property
    def console(self) -> bool:
        return self.mode == CONSOLE and self.revision >= 0 and CONSOLE_APPROVED


def snapshot(path: Path | None = None) -> Snapshot:
    """The block as stored now. An unreadable prefs file reads as Ask first. Blocking."""
    try:
        raw = prefs.read_block(KEY, path)
        classes, revision = _coerce(raw)
        untrusted = _coerce_untrusted(raw)
        mode = _coerce_mode(raw)
    except Exception:  # noqa: BLE001 — fail closed: nothing acts
        classes, revision = {c: ASK for c in CLASSES}, -1
        untrusted = {c: False for c in UNTRUSTED_SWITCHES}
        mode = ADVANCED
    return Snapshot(revision, tuple(classes.items()), tuple(untrusted.items()), mode)


def acts(snap: Snapshot, klass: str) -> bool:
    """Whether ``klass`` acts under ``snap`` in this version. In console mode every class does
    (#2768 N1); an unknown class never does."""
    if snap.console:
        return klass in CLASSES
    return klass in ACTABLE and snap.setting(klass) == ACT and snap.revision >= 0


def any_acts(snap: Snapshot) -> bool:
    """Whether any class acts under ``snap``: under Ask first every card is a card, and says
    nothing about why."""
    return any(acts(snap, c) for c in CLASSES)


def taint_blocks(snap: Snapshot, klass: str, tainted: bool) -> bool:
    """D4 (#2391): whether a tainted turn keeps ``klass`` on a card under ``snap``. Never in
    console mode (#2768 N7: no D4 card rule there)."""
    if snap.console:
        return False
    return bool(tainted) and klass in TAINT_GATED and not snap.after_untrusted(klass)


def view(path: Path | None = None) -> dict:
    snap = snapshot(path)
    classes = dict(snap.classes)
    return {
        "classes": classes,
        "preset": preset_of(classes),
        # #2768: console (HQ does everything directly) or advanced (the presets and the grid).
        "mode": CONSOLE if snap.console else ADVANCED,
        "default_mode": DEFAULT_MODE,
        # Whether console mode can be chosen on this install yet (`CONSOLE_APPROVED`).
        "console_available": CONSOLE_APPROVED,
        "revision": max(snap.revision, 0),
        "actable": [c for c in CLASSES if c in ACTABLE],
        "risky": [c for c in CLASSES if c in RISKY],
        # D4 (#2391): the "also after untrusted text" switches, and which classes have one.
        "untrusted": dict(snap.untrusted),
        "untrusted_classes": list(UNTRUSTED_SWITCHES),
        # B3 (#2404): whether HQ's shell can be contained on this host, and why not.
        "shell_host": _shell_state(),
    }


def _shell_state() -> dict:
    from . import hq_shell

    try:
        ok, why = hq_shell.available()
    except Exception:  # noqa: BLE001 — unknown reads unavailable
        ok, why = False, "it could not be checked"
    return {"available": ok, "reason": why}


def update(body: object, path: Path | None = None) -> dict:
    """Apply the Commander's write: ``{"revision", "preset"}``, ``{"revision", "classes"}``,
    ``{"revision", "untrusted": {<class>: bool}}`` (D4, #2391) or ``{"revision", "mode"}``
    (#2768), compare-and-set on the revision under the prefs lock. A preset sets the classes
    only; it never turns a D4 switch on or off, and neither changes the mode. Raises
    :class:`AuthorityError`."""
    keys = ("preset", "classes", "untrusted", "mode")
    if not isinstance(body, dict) or set(body) - {"revision", *keys}:
        raise AuthorityError(
            422,
            said(
                "send revision with preset, classes, untrusted or mode",
                "errorsHqSettings.authority.sendRevisionPresetClasses",
            ),
        )
    rev = body.get("revision")
    if not isinstance(rev, int) or isinstance(rev, bool) or rev < 0:
        raise AuthorityError(
            422,
            said(
                "revision must be the revision you read",
                "errorsHqSettings.authority.revisionRevisionYouRead",
            ),
        )
    if sum(k in body for k in keys) != 1:
        raise AuthorityError(
            422,
            said(
                "send one of preset, classes, untrusted or mode",
                "errorsHqSettings.authority.sendOnePresetClasses",
            ),
        )
    switches: dict[str, bool] = {}
    patch: dict[str, str] = {}
    mode: str | None = None
    if "mode" in body:
        if body["mode"] not in MODES:
            raise AuthorityError(
                422,
                said(
                    "mode must be console or advanced",
                    "errorsHqSettings.authority.modeConsoleAdvanced",
                ),
            )
        if body["mode"] == CONSOLE and not CONSOLE_APPROVED:
            raise AuthorityError(
                422,
                said(
                    "HQ does it is turned off in this release",
                    "errorsHqSettings.authority.hqDoesTurnedOff",
                ),
            )
        mode = body["mode"]
    elif "untrusted" in body:
        raw = body["untrusted"]
        if (
            not isinstance(raw, dict)
            or not raw
            or set(raw) - set(UNTRUSTED_SWITCHES)
            or any(not isinstance(v, bool) for v in raw.values())
        ):
            raise AuthorityError(
                422,
                said(
                    "untrusted maps " + ", ".join(UNTRUSTED_SWITCHES) + " to true or false",
                    "errorsHqSettings.authority.untrustedMaps",
                    switches=", ".join(UNTRUSTED_SWITCHES),
                ),
            )
        switches = dict(raw)
    elif "preset" in body:
        if not isinstance(body["preset"], str) or body["preset"] not in PRESETS:
            raise AuthorityError(
                422,
                said(
                    "preset must be ask_first, standard or full",
                    "errorsHqSettings.authority.presetAskFirstStandard",
                ),
            )
        patch = dict(PRESETS[body["preset"]])
    else:
        raw = body["classes"]
        if (
            not isinstance(raw, dict)
            or not raw
            or set(raw) - set(CLASSES)
            or any(v not in (ASK, ACT) for v in raw.values())
        ):
            raise AuthorityError(
                422,
                said(
                    "classes maps " + ", ".join(CLASSES) + " to ask or act",
                    "errorsHqSettings.authority.classesMaps",
                    classes=", ".join(CLASSES),
                ),
            )
        patch = dict(raw)
    stale = {"v": False}

    def merge(cur):
        classes, revision = _coerce(cur)
        if revision != rev:
            stale["v"] = True
            return cur
        untrusted = _coerce_untrusted(cur)
        classes.update(patch)
        untrusted.update(switches)
        out = {"classes": classes, "untrusted": untrusted, "revision": revision + 1}
        kept = mode if mode is not None else (cur.get("mode") if isinstance(cur, dict) else None)
        if kept in MODES:
            out["mode"] = kept  # a stored choice stays; none stored keeps following the default
        return out

    prefs.mutate_block(KEY, merge, path)
    if stale["v"]:
        raise AuthorityError(
            409,
            said(
                "authority was changed elsewhere; reload and choose again",
                "errorsHqSettings.authority.authorityChangedElsewhereReload",
            ),
        )
    return view(path)


# ---- revocation ---------------------------------------------------------------------------------

_LOGOUT_EPOCH = {"n": 0}


def logout_epoch() -> int:
    return _LOGOUT_EPOCH["n"]


async def logged_out() -> None:
    """A logout hook (`routes/auth.py`): every turn begun before it acts no more."""
    _LOGOUT_EPOCH["n"] += 1


def _always() -> bool:
    return True


def _never() -> bool:
    return False


#: Why an effect of a stopped task does not run (#2398 §5): the card waits for the Commander.
#: Said in the brand's wording style (`stopped_reason()`); this is the stock English.
STOPPED_REASON = i18n.t(i18n.SOURCE, "server.hq.stoppedTask", neutral=False)


def stopped_reason() -> str:
    """:data:`STOPPED_REASON` in the brand's wording style (#2551 W4): it is shown on the card."""
    return i18n.t(i18n.SOURCE, "server.hq.stoppedTask")


@dataclass(frozen=True)
class ActGrant:
    """What an act is admitted under (#2390): the authority the turn began under, the logout
    epoch then, and whether the channel it was asked on is still live (a call's own check; a
    typed turn has none). Held in memory only, by the turn. :meth:`admits` is the one check, run
    at the claim and again immediately before the effect; a later effect (A1b's background sends)
    reuses the same grant and check."""

    snapshot: Snapshot
    epoch: int
    live: Callable[[], bool] = field(default=_always)
    #: The conversation the task runs in (#2398 §6): its LIVE taint flag (`hq_taint`) is read at
    #: every admission, never cached at task start. "" reads no flag (a grant outside a turn).
    cid: str = ""
    #: The task's stop flag (#2398 §5): set, nothing more of the task runs.
    stopped: Callable[[], bool] = field(default=_never)

    @classmethod
    def now(
        cls,
        live: Callable[[], bool] | None = None,
        *,
        cid: str = "",
        stopped: Callable[[], bool] | None = None,
    ) -> ActGrant:
        return cls(snapshot(), logout_epoch(), live or _always, cid, stopped or _never)

    def admits(self, klass: str, tainted: bool = False, *, always: bool = False) -> str:
        """Empty when ``klass`` may act now, else why not (said to HQ; the card waits). ``tainted``:
        the turn read untrusted text (D4, #2391), OR'd with the conversation's live flag read now
        (#2398). The task's stop flag refuses too (#2398). ``always``: an :data:`ALWAYS_ACTS`
        entry, which asks neither the setting nor D4; Stop, a logout and an ended call still
        refuse it. Blocking but cheap: a flag, a stat and one small prefs read, so it can sit
        right before the effect with no await."""
        try:
            stopped = bool(self.stopped())
        except Exception:  # noqa: BLE001 — fail closed
            stopped = True
        if stopped:
            return stopped_reason()
        if always:
            return self._still_signed_in()
        if not tainted and self.cid:
            from . import hq_taint

            tainted = hq_taint.tainted(self.cid)
        if not acts(self.snapshot, klass):
            return i18n.t(i18n.SOURCE, "server.hq.authorityAsks")
        if taint_blocks(self.snapshot, klass, tainted):
            return TAINT_REASON
        now = snapshot()
        if now.revision != self.snapshot.revision or not acts(now, klass):
            return i18n.t(i18n.SOURCE, "server.hq.authorityChangedQuestion")
        if taint_blocks(now, klass, tainted):
            return TAINT_REASON
        return self._still_signed_in()

    def _still_signed_in(self) -> str:
        if logout_epoch() != self.epoch:
            return i18n.t(i18n.SOURCE, "server.hq.signedOut")
        try:
            live = bool(self.live())
        except Exception:  # noqa: BLE001 — fail closed
            live = False
        if not live:
            return "the call this was asked on has ended"
        return ""
