"""Run one claimed automation run through the EXISTING paths (#1201 Phase 1).

There is no second launcher here. Each action goes through the path a manual start uses:

* ``start_mission`` → ``missions.create_mission`` + the background producer the create route runs
  (objectives). A DRAFT only (#2152): HQ plans missions, so the operator plans it with HQ. The
  dispatch autonomies are refused at save, and a stored one's runs are refused before any draft.
* ``start_session`` → ``headless_dispatch.dispatch``. The run records the dispatch's own facts —
  launched → started → briefed (→ bound) — never a summary of them. The engine must pass
  ``engines.unattended_start_state`` at save AND here.
* ``send_to_session`` → ``session_input.send_input`` (single writer, ``require_quiet``,
  ``precondition`` + ``final_guard``) for text, ``template_send.send`` for a template (the only
  path a secret travels). Its ``Outcome`` becomes the run outcome.
* ``tell_hq`` (#2221) → one bell row through the same ``_announce`` every automation notice uses,
  tagged ``automsg:<id>:<run>`` for HQ's Dispatches. The row's reason is the rendered message
  (display, for the operator); HQ's facts are the class and the automation's name only, never the
  message or a delivered value. HQ may write its one line about it; it never acts on it.

**API targets are structured (#1901).** The target client's ``manifest.runtime`` picks the
transport, above every PTY check. An API client is admitted (``target_state``) by
``mission_structured.admits`` at save, enable and run. It starts through
``mission_structured.automation_start`` (one create and one guarded first turn, ids derived from
the run) and is sent to through ``automation_send`` (one guarded turn, on the loop under the
effect lock, never ``is_live`` or the PTY send lock). Its
binding is ``automation:<id>:<run>``. Never permission-bypassed, and never a secret: a template
that carries one is refused for an API target until a structured secret sink exists (#1989).

**Boundary at run time.** Roots + ``folder_exclusions`` (the terminal's hard scope) for the target
folder or session, a present non-retiring engine, a live target for a send. A failed check is a run
REFUSED with its reason — never a fallback to some other target.

**Pinned inputs.** Before any effect the template the operator approved is compared with
what is stored now; a difference marks the automation *needs re-approval*, pauses it and refuses the
run. Library text values are data and are re-read at every run.

**Secrets.** A mission brief never carries one (refused at save, and the resolved template's field
kinds are checked again immediately before the mission is created). A send renders a secret only
inside ``template_send``; the run records the MASKED text it returns.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import time
import uuid
from functools import partial

from . import automation_effect_lock as effect_lock
from . import (
    automation_queue,
    engines,
    error_text,
    fsbrowse,
    handoff,
    headless_dispatch,
    hq_dispatch,
    missions,
    notifications,
    prefs,
    project_dirs,
    runs_text,
    session_capacity,
    session_input,
    template_send,
    template_vars,
)
from . import automations as model
from . import automations_store as store
from . import templates as tstore
from .error_text import said
from .notify_text import Msg, msg
from .plugins import kinds
from .transient import is_transient

log = logging.getLogger(__name__)

#: A sentence of ours a run stores, as its message whose English is exactly the text (#2614 L2 T2,
#: `runs_text.said`); a module constant is registered with `runs_text.sentence`.
_s = runs_text.said
_sentence = runs_text.sentence

#: How long shutdown waits for runs already started before recording them interrupted.
DRAIN_TIMEOUT_S = 30.0

_TASKS: set[asyncio.Task] = set()
#: Runs whose EFFECT has already happened: ``{run_id: (outcome, reason)}``. Anything that fails
#: afterwards is bookkeeping, and must never turn a delivered run into a `failed` one (#1201).
_DELIVERED: dict[str, tuple[str, str]] = {}


#: A mission run's outcome now that the one-agent planner is retired (#2152): the run creates the
#: draft, and the operator plans it with HQ. A `dispatch` automation therefore starts nothing.
HQ_PLANS_RUN = _sentence(
    "runs.mission.draft",
    "mission created as a draft — HQ plans missions now: open it and choose Plan with HQ",
)
#: Why a `start_mission` automation that may dispatch is refused (#2152): nothing can plan its draft
#: unattended any more, so it would leave a draft behind on every run and start nothing. Refused at
#: save for a new or edited automation, and at run time — BEFORE any draft — for a stored one.
HQ_PLANS_DISPATCH = _sentence(
    "runs.mission.draftsOnly",
    "HQ plans missions now — this automation can only create drafts (autonomy: propose)",
)


def _delivered(run_id: str, outcome: str, reason: str) -> None:
    _DELIVERED[run_id] = (outcome, reason)


class RunRefused(Exception):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


def loop_enabled() -> bool:
    """Kill switch. ``AGENT_SESSIONS_AUTOMATION_LOOP=0`` stops every trigger, Run now included."""
    return (os.environ.get("AGENT_SESSIONS_AUTOMATION_LOOP", "1") or "1") != "0"


# ---- boundary checks ----------------------------------------------------------------------------


def scope_ok(cwd: str | None) -> bool:
    """Roots + ``folder_exclusions``, the terminal's hard scope. ``None`` fails closed wherever a
    boundary is configured — the same rule ``template_send`` and the terminal ATTACH use."""
    roots, exclusions = project_dirs.effective_roots(), prefs.get_folder_exclusions()
    if cwd is None:
        return not (roots or exclusions)
    return project_dirs.in_scope(cwd, roots=roots, exclusions=exclusions)


def folder_ok(folder: str) -> tuple[bool, str]:
    if not fsbrowse.is_browsable_dir(folder):
        return False, _s(
            "that folder does not exist or is outside your home directory", "runs.folder.missing"
        )
    if not scope_ok(folder):
        return False, _s("that folder is outside your project folders", "runs.folder.outside")
    return True, ""


#: What the picker and a refused save say about an API client that is not admitted (#1901).
NOT_ADMITTED = _sentence(
    "runs.target.notAdmitted", "this agent's API client can't run unattended yet"
)


def _structured():
    # At call time: `mission_structured` reaches the native runtime, whose import graph passes
    # through the routes package (the same cycle `mission_dispatch` avoids this way).
    from . import mission_structured

    return mission_structured


def target_state(engine: str) -> tuple[bool, str]:
    """Whether ``engine`` may be an automation's target right now: checked at save, enable and run.

    An API client is admitted exactly as a mission role is (#1901): its kind's
    `kinds.API_MISSION_READY` bit and `registry.can_start` (`mission_structured.admits`; its
    presence is `can_start`'s, never `is_present`). A console client answers `engine_state`."""
    prov = engines.get(engine)
    ms = _structured()
    if prov is None or engines.is_retiring(prov) or not ms.is_api(prov):
        return engine_state(engine)
    try:
        ok, why = ms.admits(prov)
    except Exception:  # noqa: BLE001 — a client that can't answer is not admitted
        ok, why = False, ms.NOT_MISSION_READY
    if not ok:
        return False, NOT_ADMITTED if why in (None, ms.NOT_MISSION_READY) else why
    return True, ""


def engine_state(engine: str) -> tuple[bool, str]:
    """Whether ``engine`` may be started UNATTENDED through `headless_dispatch` right now (the
    console launcher): an automation's console target, and Ask HQ's sessions and specialists, which
    launch only there. An API client is refused here, by `seed_start_state` — an automation asks
    `target_state` instead."""
    prov = engines.get(engine)
    if prov is None:
        return False, engines.removed_reason(engine) or _s(
            f"unknown agent {engine!r}", "runs.target.unknown", agent=repr(engine)
        )
    if engines.is_retiring(prov):
        return False, engines.REMOVED_REASON
    try:
        present = bool(prov.is_present())
    except Exception:  # noqa: BLE001 — an engine that cannot answer is not present
        present = False
    ok, why = handoff.seed_start_state(prov, present=present)
    if not ok:
        return False, why or _s(
            f"{engine} cannot be started with a first message", "runs.target.noBrief", agent=engine
        )
    ok, why = engines.unattended_start_state(prov)
    if not ok:
        return False, why or _s(
            f"{engine} cannot be started unattended", "runs.target.notUnattended", agent=engine
        )
    return True, ""


def client_settings_state(action: dict) -> tuple[bool, str]:
    """An API client target's own settings, checked at save (#1728 "Switch to API client").

    A switch is a fresh consent, never the terminal grant carried over, so what it saves must be
    something that client can honour: its model is the client's default (an automation's consent
    covers no model yet, #1189). "Skip permission prompts" is accepted when the client can skip
    them at all (`kinds.API_BYPASS_KINDS`): it is the operator's consented choice (#2405), and the
    session is switched through the operator's own path before its guarded brief. Asked of the
    manifest; a console target answers ``(True, "")`` here and keeps its existing checks (and its
    consented bypass)."""
    m = engines.manifest_of(action["engine"])
    if m is None or m.runtime != "api":
        return True, ""
    label = m.identity.label
    if action.get("model") is not None:
        return False, f"{label} runs its own default model in an automation; choose no model"
    if action.get("bypass") and (m.api is None or m.api.kind not in kinds.API_BYPASS_KINDS):
        return False, f"{label} can't skip permission prompts; save it asking before each request"
    return True, ""


#: What a webhook delivery may start or message (#2221 P2): an API session only. A delivery is
#: unattended, third-party-triggered work, and unattended work runs on API clients (operating model
#: §7), whose structured turns run under the #1897 guard.
WEBHOOK_API_ONLY = "a webhook starts or messages an API session only; pick an API agent"


def webhook_target_api(action: dict) -> bool:
    """Whether a webhook-started action's target is an API client (asked of the engine, never
    named): the new session's agent, or the session's own."""
    if action["kind"] == "start_session":
        prov = engines.get(action["engine"])
    else:
        try:
            prov, _native = engines.parse_key(action["session_key"])
        except Exception:  # noqa: BLE001 — not addressable: not an API session
            return False
    return prov is not None and bool(_structured().is_api(prov))


#: A template carrying a secret has no structured sink yet (#1901): refused for an API target.
NO_API_SINK = _sentence(
    "runs.template.noApiSink", "a template with a secret can't be sent to an API session yet"
)


#: A specialist's session is a structured one (#2222): its skills and grants are bundled at create.
SPECIALIST_API_ONLY = _sentence(
    "runs.specialist.apiOnly",
    "a specialist runs on an API agent; pick the specialist's own API agent",
)


def _check_specialist(action: dict) -> None:
    """A "Start a session" that runs AS a specialist (#2222): that version exists and can launch,
    it runs on an API client, and the action names the same agent, so the consent's "Agent" line
    is what runs."""
    try:
        pin = model.specialist_pin(action["specialist"])
    except model.PinsUnavailable as e:
        raise model.AutomationError(error_text.of(e), status=503) from None
    if pin.get("missing"):
        raise model.AutomationError(
            runs_text.said_with(
                f"that specialist can't be used: {pin['missing']}",
                "errorsAutomations.runner.specialistUnusable",
                "why",
                pin["missing"],
            )
        )
    if pin.get("engine") != action["engine"]:
        raise model.AutomationError(
            said(
                f"that specialist runs on {pin.get('engine')}; pick that agent for the session",
                "errorsAutomations.runner.specialistEngine",
                engine=str(pin.get("engine")),
            )
        )
    if not _structured().is_api(engines.get(action["engine"])):
        raise model.AutomationError(runs_text.upgrade(SPECIALIST_API_ONLY))


def check_save(config: dict) -> None:
    """Save-time checks that need the world (templates, engines, folders). Raises
    ``AutomationError``; blocking — run off the event loop."""
    template = model.check_template(config)
    action = config["action"]
    trig = config["trigger"]
    if trig["kind"] == "webhook" and trig.get("webhook_id"):
        from . import webhooks

        if not webhooks.exists_pickable(trig["webhook_id"]):
            raise model.AutomationError(
                said(
                    "that webhook doesn't exist (or can't be picked)",
                    "errorsAutomations.runner.noWebhook",
                )
            )
    if action["kind"] == "start_mission" and action.get("autonomy") != "propose":
        raise model.AutomationError(runs_text.upgrade(HQ_PLANS_DISPATCH))
    if (
        trig["kind"] == "webhook"
        and action["kind"] in ("start_session", "send_to_session")
        and not webhook_target_api(action)
    ):
        raise model.AutomationError(
            said(WEBHOOK_API_ONLY, "errorsAutomations.runner.webhookApiOnly")
        )
    if action["kind"] == "start_session":
        ok, why = client_settings_state(action)
        if not ok:
            raise model.AutomationError(why)
        ok, why = target_state(action["engine"])
        if not ok:
            raise model.AutomationError(why)
        ok, why = folder_ok(action["folder"])
        if not ok:
            raise model.AutomationError(why)
        if action.get("specialist"):
            _check_specialist(action)
    elif action["kind"] == "send_to_session":
        try:
            prov, native = engines.parse_key(action["session_key"])
        except Exception:
            raise model.AutomationError(
                said(
                    "not a session id this app can address", "errorsAutomations.runner.notSessionId"
                )
            ) from None
        if _structured().is_api(prov):
            # An API session takes a structured turn, so its client must be admitted now (#1901),
            # or the automation would be saved only to be refused at every run.
            ok, why = target_state(prov.engine_id)
            if not ok:
                raise model.AutomationError(why)
            if template is not None and model.template_has_secret(template):
                raise model.AutomationError(runs_text.upgrade(NO_API_SINK))
        # The boundary is checked here too WHEN the target can be resolved now; a session that is
        # not running yet is checked at run time, where the send refuses it just the same.
        try:
            row = engines.resolve_session(prov.engine_id, native)
        except Exception:  # noqa: BLE001 — unresolvable now: the run-time check decides
            row = None
        cwd = getattr(row, "cwd", None) if row is not None else None
        if cwd and not scope_ok(cwd):
            raise model.AutomationError(
                said(
                    "that session is outside your project folders",
                    "errorsAutomations.runner.sessionOutside",
                )
            )
    elif action["kind"] == "plugin":
        # #2248 P2: the plugin's own world checks (connector, destination, folder, memory).
        from .actions import plugins

        plugins.check_save(config)
    elif action["kind"] == "start_mission":
        from .routes import missions as mroutes

        try:
            _pid, cwd = mroutes._resolve_cwd(action["project_id"])
        except missions.MissionError as e:
            raise model.AutomationError(error_text.of(e), status=e.status) from None
        if not scope_ok(cwd):
            raise model.AutomationError(
                said(
                    "that project's folder is outside your project folders",
                    "errorsAutomations.runner.folderOutside",
                )
            )


# ---- rendering ----------------------------------------------------------------------------------


#: Why a plain render refuses a template that has a secret now.
NEVER_CARRIED = _sentence(
    "runs.template.neverCarried", "the template now has a secret, which this action can never carry"
)


def _render_plain(
    config: dict, pins: dict, *, carried_refusal: str = NEVER_CARRIED
) -> tuple[str, dict]:
    """``(text, inputs)`` for a mission or new-session message, which may NEVER carry a secret.

    Re-reads the template and the library at run time, and re-checks every field kind here — the
    last moment before the text goes anywhere (#1201 round 2)."""
    msg = model.message_of(config["action"])
    if "text" in msg:
        return msg["text"], {"message": msg["text"]}
    try:
        t = tstore.get_template(msg["template_id"])
    except tstore.TemplateNotFound:
        raise RunRefused(409, _template_deleted()) from None
    if not template_send.names_mirrors(msg["template_id"], t):
        return _render_plain_read(msg, t, pins, carried_refusal)
    # A peer's shared template or variable (#2128 P4b): read and rendered under the mirror gate,
    # never between the writes of a shared update (or after an interrupted one).
    with template_send.mirrors_settled(True, RunRefused):
        try:
            t = tstore.get_template(msg["template_id"])
        except tstore.TemplateNotFound:
            raise RunRefused(409, _template_deleted()) from None
        return _render_plain_read(msg, t, pins, carried_refusal)


def _template_deleted() -> str:
    return _s("the template was deleted", "runs.template.deleted")


def _render_plain_read(msg: dict, t: dict, pins: dict, carried_refusal: str) -> tuple[str, dict]:
    if (pins.get("template") or {}).get("digest") != model.template_digest(t):
        raise RunRefused(
            409,
            _s(
                "the template was edited since you approved this automation", "runs.template.edited"
            ),
        )
    try:
        secret_names = set(template_vars.secret_state())
    except template_vars.ResolutionUnavailable as exc:
        raise RunRefused(503, error_text.of(exc)) from None
    for f in t["fields"]:
        if f["kind"] == "secret" or (f["source"] == "library" and f["name"] in secret_names):
            raise RunRefused(409, carried_refusal)
    try:
        rendered = template_send.render(
            t, msg["values"], library=template_vars.values(), secrets={}, secret_state={}
        )
    except template_vars.ResolutionUnavailable as exc:
        raise RunRefused(503, error_text.of(exc)) from None
    except (tstore.TemplateError, template_send.SendRefused) as e:
        raise RunRefused(409, getattr(e, "detail", None) or error_text.of(e)) from None
    return rendered.text, {"message": rendered.masked, "template_id": t["id"]}


# ---- authority ----------------------------------------------------------------------------------

#: Effects of ONE automation are serialised: under `concurrency: allow` overlapping runs WAIT for
#: each other's effect (up to `RUNNER_WAIT_S`) rather than act in parallel; one that waited too long
#: is skipped — never a failure, never a notification.
LOCK_BUSY = _sentence("runs.run.lockBusy", "skipped: previous run still in its effect")
#: A run whose approved inputs could not be resolved now.
NOT_CHECKED = "skipped: could not check the approved inputs right now ({why})"
#: A webhook run waiting for the one before it to finish starting (#2481), and how long until it
#: asks again (the wait for the effect lock itself is `effect_lock.RUNNER_WAIT_S`).
LOCK_WAIT = _sentence("runs.queue.lockWait", "another run of this automation is still at work")
LOCK_WAIT_S = 15.0
SEND_BUSY = _sentence("runs.send.busy", "skipped: another send to that session is in progress")
SEND_LOCK_UNAVAILABLE = "skipped: " + template_send.SEND_LOCK_UNAVAILABLE


def authority(run: dict) -> tuple[bool, str, str]:
    """The FINAL authority read: ``(ok, why, kind)``. Called under the effect lock, right before
    the effect, and again inside every launch fence and write guard.

    ``kind`` says WHO stopped the run, because only an operator's own action is ``stopped``:

    * ``stopped`` — turned off, or any write by the operator since the claim (every writer bumps
      the revision): not a failure, no notification;
    * ``halted`` — the automation stopped itself (auto-paused after another run's failures, or
      flagged for re-approval) or expired while this run waited: ``skipped``;
    * ``unreadable`` — the store could not answer: ``refused``;
    * ``unavailable`` — it could not answer RIGHT NOW (#2479): ``refused`` too wherever an effect
      stands, but a launch that has not begun waits in the queue (`_start_session`).
    """
    try:
        row = store.get(run["automation_id"])
    except Exception as e:  # noqa: BLE001 — unreadable authority never permits an effect
        kind = "unavailable" if is_transient(e) else "unreadable"
        return False, _s("the automation could not be re-read", "runs.authority.unreadable"), kind
    scope = run.get("scope") or {}
    if not row["enabled"]:
        return (
            False,
            _s("stopped: you turned it off during the run", "runs.authority.off"),
            "stopped",
        )
    expires = ((row["config"] or {}).get("policy") or {}).get("expires_at")
    if expires is not None and time.time() >= expires:
        return False, _s("skipped: expired while waiting", "runs.authority.expired"), "halted"
    if row["needs_reapproval"]:
        return (
            False,
            runs_text.skip("skipped: it needs your approval again", "needsApproval"),
            "halted",
        )
    if row["consented_scope"] != scope.get("consented_scope") or row["revision"] != scope.get(
        "revision"
    ):
        if run["trigger"] != "manual" and row["paused"]:
            return (
                False,
                _s("stopped: you paused it during the run", "runs.authority.paused"),
                "stopped",
            )
        return (
            False,
            _s("stopped: you changed it during the run", "runs.authority.changed"),
            "stopped",
        )
    if run["trigger"] != "manual" and row["paused"]:
        # Paused WITHOUT an operator write since the claim: the automation's own auto-pause.
        return (
            False,
            _s("skipped: it was paused after failed runs", "runs.authority.autoPaused"),
            "halted",
        )
    return True, "", ""


def binding(run: dict) -> str:
    """The #1897 guard binding of a run's structured effects: ``automation:<id>:<run>``."""
    return f"automation:{run['automation_id']}:{run['id']}"


def _still_authorized(run: dict) -> tuple[bool, str]:
    ok, why, _kind = authority(run)
    return ok, why


def _authority_outcome(run: dict) -> tuple[str, str] | None:
    ok, why, kind = authority(run)
    if ok:
        return None
    return {"stopped": "stopped", "halted": "skipped"}.get(kind, "refused"), why


#: Runs whose own drift check flagged re-approval: the drift refused them, not an operator stop.
_FLAGGED: set[str] = set()


def _flag(run: dict, why: str) -> None:
    _FLAGGED.add(run["id"])
    with contextlib.suppress(Exception):
        store.flag_reapproval(
            run["automation_id"], why, observed_revision=(run.get("scope") or {}).get("revision")
        )


def _identity_drift(pinned: dict, path: str | None) -> str:
    """Why ``path`` is no longer the approved directory (name, realpath, device and inode). Raises
    `PinsUnavailable` when it could not be looked at now: that is no drift (#2479)."""
    if not path or not pinned.get("real"):
        return _folder_changed()
    if model.folder_identity(path) != pinned:
        return _folder_changed()
    return ""


def _folder_changed() -> str:
    return _s(
        "the working folder changed since you approved this automation", "runs.folder.changed"
    )


def _needs_approval(drift: str) -> str:
    """A refusal for a drift: ``"<drift> — it needs your approval again"``."""
    return runs_text.said_with(
        f"{drift} — it needs your approval again", "runs.run.driftRefused", "drift", drift
    )


def _real_still_pinned(pinned: dict) -> str:
    """At the launch boundary: the pinned REAL path is still exactly that directory — no symlink in
    its place, same device and inode. (A same-UID swap-and-restore around the launcher's own
    directory open is the documented residual.)"""
    real = pinned.get("real") or ""
    try:
        st = os.stat(real)
    except OSError:
        return _s("the working folder is gone", "runs.folder.gone")
    if os.path.realpath(real) != real or (st.st_dev, st.st_ino) != (
        pinned.get("dev"),
        pinned.get("ino"),
    ):
        return _s(
            "the working folder changed while the launch was being authorised",
            "runs.folder.movedAtLaunch",
        )
    return ""


# ---- actions ------------------------------------------------------------------------------------


async def _start_mission(run: dict, config: dict, pins: dict, *, registry) -> tuple[str, str]:
    from .routes import missions as mroutes

    rid = run["id"]
    action = config["action"]
    if action["autonomy"] != "propose":
        # A stored config from before #2152 is kept as the operator saved it, never rewritten;
        # its runs are refused here, before the effect lock and before any draft exists.
        return "refused", HQ_PLANS_DISPATCH
    pinned = pins.get("cwd") or {}
    # THE EFFECT LOCK is held from the final authority read through create → plan → dispatch, so
    # an operator's disable/pause/edit either lands first (and this refuses) or reports in_flight.
    async with effect_lock.runner(run["automation_id"]) as held:
        if not held:
            return "skipped", LOCK_BUSY
        stop = await asyncio.to_thread(_authority_outcome, run)
        if stop:
            return stop
        try:
            project_id, cwd = await asyncio.to_thread(mroutes._resolve_cwd, action["project_id"])
        except missions.MissionError as e:
            return "refused", str(e)
        try:
            drift = await asyncio.to_thread(_identity_drift, pinned, cwd)
        except model.PinsUnavailable as e:
            return "skipped", NOT_CHECKED.format(why=e)
        if drift:
            await asyncio.to_thread(_flag, run, drift)
            return "refused", _needs_approval(drift)
        if not await asyncio.to_thread(scope_ok, cwd):
            return "refused", _s(
                "the project's folder is outside your project folders", "runs.folder.projectOutside"
            )
        # Before the mission and its planner call exist: a run refused at the session limit must
        # not leave a model call and another planned mission behind on every schedule (#1819).
        try:
            await asyncio.to_thread(session_capacity.check)
        except session_capacity.SessionLimitReached as e:
            return "refused", str(e)
        try:
            text, inputs = await asyncio.to_thread(_render_plain, config, pins)
        except RunRefused as e:
            return "refused", e.detail
        await asyncio.to_thread(store.set_inputs, rid, inputs)
        # THE INTENT IS RECORDED BEFORE THE MISSION EXISTS: a crash between the create and the
        # link below leaves a run that says a mission may exist, never one that invents or omits it.
        await asyncio.to_thread(store.add_step, rid, store.MISSION_PENDING_STEP, project_id or "")
        row = await missions.run_admitted(
            lambda: missions.create_mission(
                text,
                title=config["name"],
                project_id=project_id,
                cwd=cwd,
            )
        )
        mid = row["id"]
        await asyncio.to_thread(store.link, rid, mission_id=mid)
        await asyncio.to_thread(store.add_step, rid, "mission_created", mid)
        # The create route's own background producers, awaited here because the run needs them.
        await mroutes._produce_for_new_mission(mid)
        plan = await missions.run_admitted(lambda: missions.get_plan(mid))
        mission = await missions.run_admitted(lambda: missions.get_mission(mid))
        objectives = (mission or {}).get("objectives") or []
        await asyncio.to_thread(
            store.add_step,
            rid,
            "planned" if plan else "not_planned",
            _s(
                f"engine {plan.get('engine')}, {len(objectives)} objectives",
                "runs.mission.planned",
                agent=str(plan.get("engine")),
                n=len(objectives),
            )
            if plan
            else _s(
                f"planning: {(mission or {}).get('plan_state') or 'unknown'}",
                "runs.mission.planning",
                state=str((mission or {}).get("plan_state") or "unknown"),
            ),
        )
        # Only `propose` gets here (a dispatch mode is refused above): the draft waits for the
        # operator's Plan with HQ (#2152). A new draft never holds a one-agent plan.
        _delivered(rid, "ok", HQ_PLANS_RUN)
        return _DELIVERED[rid]


def _specialist_still_pinned(action: dict, spec: dict) -> str:
    """Why the specialist no longer matches the pin this run was admitted with, or ``""``. Read
    inside the launch fence, so the last word before the launch is the store, not the snapshot.
    Raises `PinsUnavailable` when the store can't answer."""
    live = model.specialist_pin(action["specialist"])
    if live.get("missing"):
        return f"the specialist can't be used: {live['missing']}"
    if live != spec:
        return _s(
            "the specialist changed since you approved this automation", "runs.specialist.changed"
        )
    return ""


def _specialist_launch(spec: dict) -> dict:
    """The launch arguments a pinned specialist names: its model, effort and ``(id, version)``."""
    model_id = spec.get("model")
    return {
        "model": None if model_id in (None, "default") else str(model_id),
        "effort": spec.get("effort"),
        "specialist": (str(spec["id"]), int(spec["version"])),
    }


#: Added to the brief of a run whose verdict is awaited (#2481), disclosed by the consent: fixed
#: words and the run's id, which its published verdict echoes (`webhook_events.run_marks`).
RUN_MARK = (
    "When you publish your verdict, end it with this exact line, so it is matched to this session:"
    "\n"
    "<!-- battlelab-run: {rid} -->"
)


def session_cwd_drift(pinned: dict, folder: str) -> str:
    """Why the session folder no longer resolves to the approved directory, or ``""``."""
    if _identity_drift(pinned, folder):
        return _s(
            "the session folder changed since you approved this automation",
            "runs.folder.sessionChanged",
        )
    return ""


#: A run that has had no effect yet (#2479): what it could not READ sends it back to the queue. A
#: "Start a session" leaves it just before its launch (`_start_held`'s `on_key`), a delivery's other
#: actions before they begin; from there nothing is ever run again.
_NO_EFFECT_YET: set[str] = set()
#: Reads of one thing inside the launch fence, when it answers "not right now" (#2479), and the
#: pause between them: the fence is held meanwhile, so it stays short.
FENCE_READS = 3
FENCE_PAUSE_S = 0.2


def _wait_for_store(rid: str, what: str) -> tuple[str, str]:
    return _queue(rid, store.QUEUE_STORE, automation_queue.store_detail(what))


def _stop_before_launch(run: dict) -> tuple[str, str] | None:
    """`_authority_outcome` for a launch that has not begun: an automation that can't be re-read
    RIGHT NOW is no refusal."""
    ok, why, kind = authority(run)
    if not ok and kind == "unavailable":
        return _wait_for_store(run["id"], why)
    return None if ok else _authority_outcome(run)


async def _start_session(run: dict, config: dict, pins: dict, *, registry) -> tuple[str, str]:
    rid = run["id"]
    action = config["action"]
    pinned = pins.get("cwd") or {}
    async with effect_lock.runner(run["automation_id"]) as held:
        if not held:
            return "skipped", LOCK_BUSY
        stop = await asyncio.to_thread(_stop_before_launch, run)
        if stop:
            return stop
        ok, why = await asyncio.to_thread(target_state, action["engine"])
        if not ok:
            return "refused", why
        drift = await asyncio.to_thread(session_cwd_drift, pinned, action["folder"])
        if drift:
            await asyncio.to_thread(_flag, run, drift)
            return "refused", _needs_approval(drift)
        real = pinned["real"]
        ok, why = await asyncio.to_thread(folder_ok, real)
        if not ok:
            return "refused", why
        try:
            text, inputs = await asyncio.to_thread(_render_plain, config, pins)
        except RunRefused as e:
            if e.status == 503:  # the template library could not be read now (#2479)
                return _wait_for_store(
                    rid, _s("the template's values could not be read", "runs.queue.valuesUnread")
                )
            return "refused", e.detail
        if (config.get("trigger") or {}).get("done_when"):
            text = f"{text}\n\n{RUN_MARK.format(rid=rid)}"
        await asyncio.to_thread(store.set_inputs, rid, inputs)
        structured = _structured().is_api(engines.get(action["engine"]))
        if registry is None and not structured:
            return "refused", _s(
                "the session runner isn't available in this process", "runs.session.noRunner"
            )
        spec = pins.get("specialist") if action.get("specialist") else None
        if spec is not None:
            # Re-read at run time by the authority check (`pins_drift`); this is the last word on
            # what the pin itself says (#2222).
            if spec.get("missing"):
                return "refused", f"the specialist can't be used: {spec['missing']}"
            if not structured or spec.get("engine") != action["engine"]:
                return "refused", SPECIALIST_API_ONLY

        # THE AUTOMATION QUEUE'S GATE (#2422), the last thing before anything is created: hold
        # every launch slot this step needs (origin automation), or wait in the queue. A run the
        # drain started brings the slots it already holds; a new one never jumps a waiter.
        from_queue = rid in _FROM_QUEUE
        hold = _FROM_QUEUE.pop(rid, None)
        if hold is None:
            if not from_queue and await asyncio.to_thread(store.queue_waiting, run):
                return await asyncio.to_thread(_queue_behind, rid)
            try:
                got = await automation_queue.acquire(run)
            except specialist_launch_refused() as e:
                return "refused", f"the specialist can't be used: {e.detail}"
            if isinstance(got, automation_queue.Blocked):
                return _queue(rid, got.capacity, got.detail)
            hold = got
        try:
            return await _start_held(
                run, rid, action, real, pinned, text, structured, spec, hold, registry=registry
            )
        finally:
            hold.release()


def specialist_launch_refused() -> type[Exception]:
    from . import specialist_launch

    return specialist_launch.Refused


#: A run the queue's drain started, with the launch slots it already holds (#2422). Popped by
#: `_start_session`; anything left when the run ends is released by `execute`.
_FROM_QUEUE: dict[str, automation_queue.LaunchHold | None] = {}
#: A run whose launch a limit refused before anything existed: ``{run_id: (capacity, detail)}``.
_QUEUED: dict[str, tuple[str, str]] = {}
#: The launch limits a typed refusal may name (the queue's `capacity`).
LAUNCH_CAPACITIES = frozenset({"session_limit", "pool", "specialist"})


def _queue(rid: str, capacity: str, detail: str) -> tuple[str, str]:
    _QUEUED[rid] = (capacity, detail)
    return "queued", detail


def _queue_behind(rid: str) -> tuple[str, str]:
    """Older runs already wait: this run queues BEHIND them, so it never takes a slot an older
    waiter is owed (#2422 rule 4). The drain, woken at once, decides in line order."""
    head = store.queued_page(None, 1)
    capacity = (head[0].get("queue_capacity") if head else "") or "session_limit"
    if capacity in ("concurrency", store.QUEUE_STORE):
        capacity = "session_limit"
    return _queue(
        rid,
        capacity,
        _s("waiting behind earlier steps in the automation queue", "runs.queue.behind"),
    )


async def _start_held(
    run: dict,
    rid: str,
    action: dict,
    real: str,
    pinned: dict,
    text: str,
    structured: bool,
    spec: dict | None,
    hold: automation_queue.LaunchHold,
    *,
    registry,
) -> tuple[str, str]:
    """`_start_session` from the moment its launch slots are held: the create uses exactly
    those, and a launch a limit still refused before anything existed goes back to the queue."""

    #: What the fence could not read when it last refused (#2479), or nothing.
    unread: list[str] = []
    launching: list[bool] = []

    def on_key(key: str) -> None:
        # BEFORE anything is spawned: a record naming a session that never came to be is
        # honest, one missing a session that did is not.
        if not structured:
            _NO_EFFECT_YET.discard(rid)  # a terminal's id is minted per launch: never run again
        store.link(rid, session_key=key)
        _NO_EFFECT_YET.discard(rid)

    def authorize(_epoch) -> str | None:
        unread.clear()
        for left in reversed(range(FENCE_READS)):
            try:
                why, gone = _authorize()
            except model.PinsUnavailable as e:
                why, gone = str(e), e.transient
            except Exception as e:
                if not is_transient(e):
                    raise
                why = _s("what it was approved with could not be read", "runs.authority.pinsUnread")
                gone = True
            if not gone:
                return why
            if left:
                time.sleep(FENCE_PAUSE_S)
        unread.append(why)
        return why

    def _authorize() -> tuple[str | None, bool]:
        """``(why not, could not be read right now)``."""
        # INSIDE the launch fence, immediately before the spawn: still authorized, and the
        # approved directory is still exactly itself and inside the boundary. The launch uses
        # the pinned REAL path, so a repointed symlink cannot redirect it.
        ok, why, kind = authority(run)
        if not ok:
            return why, kind == "unavailable"
        moved = _real_still_pinned(pinned)
        if moved:
            return moved, False
        if spec is not None:
            # The specialist as it is NOW, not as admitted (#2222 review): an edit, archive
            # or delete between the drift check and this launch refuses it, so a version the
            # operator never approved never starts.
            drift = _specialist_still_pinned(action, spec)
            if drift:
                return drift, False
        ok, why = folder_ok(real)
        if not ok:
            return why, False
        if structured and not launching:
            # The LAST write before anything is created (#2481): a linked run without this step
            # created nothing, whatever became of its session's records; with it, only those
            # records can say. A store that can't take it refuses the launch.
            try:
                store.add_step(rid, store.LAUNCHING_STEP, run["id"])
            except Exception as exc:  # noqa: BLE001 — nothing was created yet
                return _s("the launch could not be recorded", "runs.session.notRecorded"), (
                    is_transient(exc)
                )
            launching.append(True)
        return None, False

    def fenced() -> tuple[bool, str]:
        why = authorize(None)
        return why is None, why or ""

    try:
        if structured:
            # AN API CLIENT STARTS STRUCTURED (#1901): one create and one guarded first turn,
            # ids derived from this run. Bypassed only when the stored, consented action
            # asks for it (#2405) and the client can skip prompts (`client_settings_state`).
            out = await _structured().automation_start(
                binding=binding(run),
                run_id=rid,
                engine=action["engine"],
                cwd=real,
                brief=text,
                on_key=on_key,
                check=fenced,
                # The STORED, consented action's choice (#2405), never a delivery's.
                bypass=action.get("bypass") is True,
                hold=hold,
                # The CONSENTED scope's choice, as `runs_to_close` reads it (#2466): its worker
                # idles out within a minute of the brief, so the session closes within minutes.
                close_when_done=store.close_chosen(run),
                **(_specialist_launch(spec) if spec is not None else {}),
            )
        else:
            out = await headless_dispatch.dispatch(
                engine=action["engine"],
                cwd=real,
                brief=text,
                registry=registry,
                bypass=bool(action["bypass"]),
                on_key=on_key,
                authorize=authorize,
                capacity_hold=hold.take_session(),
            )
    except headless_dispatch.DispatchError as e:
        return "refused", str(e)
    if not out.launched and out.capacity in LAUNCH_CAPACITIES:
        # A launch limit refused it BEFORE anything was created (typed, never read from the
        # words): back to the queue, never a failure (#2422 rule 2).
        return _queue(
            rid, out.capacity, out.reason or _s("a launch limit is full", "runs.queue.limitFull")
        )
    if structured and unread and not out.launched:
        # The create's fence could not read what it checks, so it refused before anything was
        # created (the fence is the create's first step) and nothing runs (#2479).
        return _wait_for_store(rid, unread[0])
    if out.ok:
        _delivered(rid, "ok", _s("session started and briefed", "runs.session.started"))
    for fact in ("launched", "started", "briefed"):
        if getattr(out, fact):
            await asyncio.to_thread(store.add_step, rid, fact, out.key)
    if structured and out.teardown:
        # The worker a refused first turn left behind was stopped (or could not be).
        await asyncio.to_thread(
            store.add_step,
            rid,
            "worker_stopped" if out.teardown == "stopped" else "stop_failed",
            out.key,
        )
    if out.bound is True:
        await asyncio.to_thread(store.add_step, rid, "bound", out.bound_key)
        await asyncio.to_thread(store.link, rid, session_key=out.bound_key)
    if out.ok:
        return _DELIVERED[rid]
    reason = out.reason or _s(
        f"the session reached {out.state}", "runs.session.reached", state=str(out.state)
    )
    if structured and out.seed_outcome == "zero_write" and out.teardown == "stopped":
        # The first turn was refused before any claim and its worker is PROVED stopped: nothing
        # reached the agent and nothing is left running, so this is a refusal, not a failure.
        return "refused", runs_text.said_with(
            f"{reason}; its worker was stopped", "runs.session.workerStopped", "reason", reason
        )
    return ("failed" if out.launched else "refused"), reason


#: The words stay the plain English (`runs_text.sentence`): their message is given at the write.
_DELIVERED_WORDS = _sentence("runs.send.delivered", "delivered")
_NOT_LIVE = _sentence(
    "runs.send.notLive", "the session isn't running — nothing was started instead"
)
_BUSY = _sentence("runs.send.sessionBusy", "the session was busy")
_SEND_OUTCOME = {
    "delivered": ("ok", _DELIVERED_WORDS),
    "not_live": ("refused", _NOT_LIVE),
    "stale": ("refused", _sentence("runs.send.stale", "something changed before sending")),
    "refused": ("refused", _BUSY),
    "failed": ("failed", _sentence("runs.send.failed", "nothing reached the session")),
    "timeout": ("failed", _sentence("runs.send.timeout", "the write timed out")),
    # Part of the paste may be in front of the agent: typed, not submitted.
    "aborted": ("partial", store.PARTIAL_REASON),
}


def _send_text(run: dict, phys: str, cwd: str | None, text: str) -> tuple[str, str]:
    def guard() -> tuple[bool, str]:
        if not scope_ok(cwd):
            return False, _session_outside()
        return _still_authorized(run)

    # ONE write (the paste and its Enter together), but it still takes the session's send lock so
    # it can never land between another sender's clear / paste / Enter.
    try:
        with template_send.session_send_lock(phys):
            out = session_input.send_input(
                phys,
                session_input.bracketed_paste(text),
                precondition=guard,
                final_guard=guard,
                require_quiet=True,
            )
    except template_send.SendRefused as e:
        if e.busy:
            return "skipped", SEND_BUSY
        if e.lock_unavailable:
            return "skipped", SEND_LOCK_UNAVAILABLE
        raise
    outcome, words = _SEND_OUTCOME.get(out.state, ("failed", out.state))
    if outcome in ("ok", "partial") or not out.detail:
        return outcome, runs_text.upgrade(words)
    english = f"{words}: {out.detail}"
    if not runs_text.ours(words):
        return outcome, english
    return outcome, runs_text.said_with(
        english, "runs.send.because", "detail", out.detail, words=runs_text.upgrade(words)
    )


def _session_outside() -> str:
    return _s("the session is outside your project folders", "runs.session.outside")


def _masked_template(template_id: str, values: dict) -> str:
    """The message as the operator may see it — secrets as ``[secret: name]`` — computed WITHOUT
    reading any secret, so it can be recorded before a byte is sent. Under the mirror gate when
    the template reads a peer's shared item (#2128 P4b), as the send itself is."""
    t = tstore.get_template(template_id)
    mirrored = template_send.names_mirrors(template_id, t)
    with template_send.mirrors_settled(mirrored, template_send.SendRefused):
        if mirrored:
            t = tstore.get_template(template_id)
        names = [f["name"] for f in t["fields"] if f["kind"] == "secret"]
        return template_send.render(
            t,
            values,
            library=template_vars.values(),
            secrets={n: template_send.mask(n) for n in names},
            secret_state=dict.fromkeys(names, "ok"),
        ).masked


def _send(run: dict, config: dict, pins: dict) -> tuple[str, str]:
    """BLOCKING — the whole send, off the event loop, under the effect lock."""
    with effect_lock.runner_sync(run["automation_id"]) as held:
        if not held:
            return "skipped", LOCK_BUSY
        return _send_locked(run, config, pins)


def _send_locked(run: dict, config: dict, pins: dict) -> tuple[str, str]:
    rid = run["id"]
    action = config["action"]
    key = action["session_key"]
    msg = action["message"]
    stop = _authority_outcome(run)
    if stop:
        return stop
    try:
        phys, cwd = template_send.resolve_target(key)
    except template_send.SendRefused as e:
        return "refused", e.detail
    # Linked for the run record, never as an ORIGIN: typing into a session did not start it.
    store.link(rid, session_key=key, origin=False)
    if not session_input.is_live(phys):
        return "refused", _NOT_LIVE
    if "text" in msg:
        store.set_inputs(rid, {"message": msg["text"]})  # recorded BEFORE the bytes
        outcome, reason = _send_text(run, phys, cwd, msg["text"])
        if outcome == "ok":
            _delivered(rid, outcome, reason)
        return outcome, reason
    tpin = pins.get("template") or {}
    try:
        masked = _masked_template(msg["template_id"], msg["values"])
    except tstore.TemplateNotFound:
        return "refused", _template_deleted()
    except (
        tstore.TemplateError,
        template_send.SendRefused,
        template_vars.ResolutionUnavailable,
    ) as e:
        return "refused", str(getattr(e, "detail", None) or e)
    # MASKED — `[secret: name]` — is all a run record ever holds, and it is recorded BEFORE the
    # delivery so nothing after the bytes can fail the run.
    store.set_inputs(rid, {"message": masked, "template_id": msg["template_id"]})
    stop = _authority_outcome(run)
    if stop:
        return stop
    try:
        template_send.send(
            msg["template_id"],
            {
                "session": key,
                "values": msg["values"],
                "expected_updated_at": tpin.get("updated_at"),
            },
            # Defence in depth: the automation's authority, re-checked as EVERY write's guards.
            extra_guard=lambda: _still_authorized(run),
        )
    except template_send.SendRefused as e:
        if e.busy:
            return "skipped", SEND_BUSY
        if e.lock_unavailable:
            return "skipped", SEND_LOCK_UNAVAILABLE
        if getattr(e, "partial", False):
            return "partial", store.PARTIAL_REASON
        return ("failed" if e.status >= 500 else "refused"), e.detail
    except tstore.TemplateNotFound:
        return "refused", _template_deleted()
    except tstore.TemplateError as e:
        return "refused", str(e)
    _delivered(rid, "ok", _DELIVERED_WORDS)
    return "ok", _DELIVERED_WORDS


#: An API send's delivery code → the run's outcome (#1899's mapping, #1901).
_API_SEND_OUTCOME = {
    "sent": "ok",
    "queued": "ok",
    "refused": "refused",
    "gone": "refused",
    # It may have reached the agent: never retried, never reported delivered.
    "uncertain": "failed",
}


async def _send_structured(
    run: dict, config: dict, pins: dict, *, keep_inputs: dict | None = None
) -> tuple[str, str]:
    """A send into an API session (#1901): ONE guarded turn, on the loop under the effect lock.

    Never through `session_input.is_live` or the PTY send lock, which no API session has. The
    target's cwd is its native record's; the run refuses a session that is not idle, has a pending
    request or whose worker is not live — an automation never relaunches an agent."""
    rid = run["id"]
    key = config["action"]["session_key"]
    ms = _structured()
    async with effect_lock.runner(run["automation_id"]) as held:
        if not held:
            return "skipped", LOCK_BUSY
        stop = await asyncio.to_thread(_authority_outcome, run)
        if stop:
            return stop
        prov, _native = engines.parse_key(key)
        ok, why = await asyncio.to_thread(target_state, prov.engine_id)
        if not ok:
            return "refused", why
        target = await ms.automation_target(key)
        if target.get("gone"):
            return "refused", _s(
                "the API session no longer exists — nothing was started instead",
                "runs.session.apiGone",
            )
        if "unreadable" in target:
            return (
                "refused",
                f"the session could not be read, so nothing was sent ({target['unreadable']})",
            )
        cwd = target.get("cwd")
        if not await asyncio.to_thread(scope_ok, cwd):
            return "refused", _session_outside()
        # Linked for the run record, never as an ORIGIN: typing into a session did not start it.
        await asyncio.to_thread(store.link, rid, session_key=key, origin=False)
        if target.get("read_only"):
            return "refused", f"the session takes no new messages ({target['read_only']})"
        if not target.get("live"):
            return "refused", _NOT_LIVE
        if target.get("pending"):
            return "refused", _s(
                "the session is waiting on an approval or a question", "runs.session.pending"
            )
        state = target.get("state")
        if state in ("queued", "running", "delivering", "delivered", "awaiting_approval"):
            return "refused", _BUSY
        if state != "idle":
            # The last operator turn ended without completing (failed, interrupted, uncertain):
            # an automatic send waits for an idle session, as a mission's does.
            return "refused", _s(
                f"the session's last message did not complete ({state}); "
                "an automation sends only into an idle session",
                "runs.session.notIdle",
                state=str(state),
            )
        try:
            # Text, or a template with NO secret, rendered exactly like a new session's brief.
            text, inputs = await asyncio.to_thread(
                partial(_render_plain, config, pins, carried_refusal=NO_API_SINK)
            )
        except RunRefused as e:
            return "refused", e.detail
        # Recorded BEFORE the turn. A caller's journal (`keep_inputs`) is kept beside it: recovery
        # reads those facts after a crash mid-send.
        await asyncio.to_thread(store.set_inputs, rid, {**(keep_inputs or {}), **inputs})
        stop = await asyncio.to_thread(_authority_outcome, run)
        if stop:
            return stop

        def check() -> tuple[bool, str]:
            # INSIDE the write fence (`session_input.admit_native`): the boundary and the
            # automation's own authority, read where every withdrawal commits.
            if not scope_ok(cwd):
                return False, _session_outside()
            return _still_authorized(run)

        code, detail = await ms.automation_send(
            binding=binding(run), run_id=rid, key=key, text=text, check=check
        )
    outcome = _API_SEND_OUTCOME.get(code, "failed")
    if outcome == "ok":
        _delivered(rid, "ok", detail)
        return _DELIVERED[rid]
    if code == "uncertain":
        return "failed", f"{detail}; it is never sent again"
    return outcome, detail


async def _send_to_session(run: dict, config: dict, pins: dict, *, registry) -> tuple[str, str]:
    if await asyncio.to_thread(_structured().is_api_key, config["action"]["session_key"]):
        return await _send_structured(run, config, pins)
    return await asyncio.to_thread(_send, run, config, pins)


#: A "Tell HQ" run's bell row (#2221): its title names the automation
#: (`notifications.automations.messageForYou`), its reason is the message.
TELL_HQ_DONE = _sentence(
    "runs.tellHq.done", "put in your notifications; HQ was told a message arrived"
)
#: Why a template that has a secret now is refused: the message would sit in the bell.
TELL_HQ_CARRIES = _sentence(
    "runs.tellHq.carries", "the template now has a secret, which a message to HQ can never carry"
)


def tell_hq_tag(run: dict) -> str:
    """A "Tell HQ" run's action key AND dispatch tag: ``automsg:<automation id>:<run id>``. Fixed
    from ids before the row write, one per run, so a second run never dedupes into the first and a
    reconcile pass derives the same tag again (`notifications.DISPATCH_TAG_RES`)."""
    return f"automsg:{run['automation_id']}:{run['id']}"


def tell_hq_reason(text: str) -> str:
    """The rendered message as the bell row's reason: whitespace collapsed to one line, capped to
    what `notifications.add` keeps (`BODY_MAX`), with an ellipsis rather than a silent cut. The
    run's recorded inputs keep the whole message."""
    line = " ".join(text.split())
    cap = notifications.BODY_MAX
    return line if len(line) <= cap else line[: cap - 1].rstrip() + "…"


async def _tell_hq(run: dict, config: dict, pins: dict, *, registry) -> tuple[str, str]:
    """A message for the operator, filed as an HQ dispatch (#2221). The effect is ONE bell row,
    written under the effect lock after the final authority read, like every other effect.

    **The whole effect runs on ONE worker thread** under `effect_lock.runner_sync`
    (`_tell_hq_sync`), like a send: a cancellation of this coroutine cannot release the lock
    while the row is being written, so a disable acknowledged without ``in_flight`` is never
    followed by a message (the effect-lock contract). On cancellation the worker is JOINED before
    the cancellation goes on, so a written row is recorded as delivered (`_DELIVERED`), never as
    interrupted.

    **The facts contract holds** (`hq_dispatch`): the row's reason is the rendered message (text,
    or a template with its fixed and delivered values), for the operator only. HQ's facts are
    ``CLASS_AUTOMATION_MESSAGE``, the automation's own name and the age. HQ writes its usual line
    about the event; nothing here proposes or does anything on HQ's behalf."""
    task = asyncio.ensure_future(asyncio.to_thread(_tell_hq_sync, run, config, pins))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # Join the worker however often we are cancelled meanwhile (`effect_lock._try_owned`): the
        # lock is released, and its outcome recorded in `_DELIVERED`, only when it is done.
        while not task.done():
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.shield(task)
        raise


def _tell_hq_sync(run: dict, config: dict, pins: dict) -> tuple[str, str]:
    """BLOCKING: the final authority read and the bell row, in one critical section."""
    rid = run["id"]
    with effect_lock.runner_sync(run["automation_id"]) as held:
        if not held:
            return "skipped", LOCK_BUSY
        stop = _authority_outcome(run)
        if stop:
            return stop
        try:
            # Text, or a template with NO secret: the message lands in a notification row.
            text, inputs = _render_plain(config, pins, carried_refusal=TELL_HQ_CARRIES)
        except RunRefused as e:
            return "refused", e.detail
        reason = tell_hq_reason(text)
        if not reason:
            return "refused", _s(
                "the message is empty, so nothing was put in your notifications",
                "runs.tellHq.empty",
            )
        # Recorded BEFORE the row: a crash after it leaves an honest record, never a replay.
        store.set_inputs(rid, inputs)
        stop = _authority_outcome(run)
        if stop:
            return stop
        key = tell_hq_tag(run)
        name = str(config.get("name") or "automation")
        try:
            rec = _announce(
                msg("notifications.automations.messageForYou", name=name),
                reason,
                key,
                dispatch_tag=key,
                # The class and the automation's own name: never `text`, never a delivered value.
                facts={"class": hq_dispatch.CLASS_AUTOMATION_MESSAGE, "automation": name},
                priority="info",
            )
        except Exception as e:  # noqa: BLE001 — the bell could not be written: nothing reached you
            log.warning("automation run %s: the bell row was not written", rid, exc_info=True)
            return (
                "failed",
                _s(
                    f"the message could not be put in your notifications ({type(e).__name__})",
                    "runs.tellHq.notWrittenBecause",
                    error=type(e).__name__,
                ),
            )
        if rec is None:
            return "failed", _s(
                "the message could not be put in your notifications", "runs.tellHq.notWritten"
            )
        _delivered(rid, "ok", TELL_HQ_DONE)
        return _DELIVERED[rid]


async def _plugin(run: dict, config: dict, pins: dict, *, registry) -> tuple[str, str]:
    """A plugin action (#2248 P2): the whole effect on one worker thread under the effect lock,
    joined on cancellation (`actions.plugins.run`)."""
    from .actions import plugins

    return await plugins.run(run, config, pins, registry=registry)


_ACTIONS = {
    "start_mission": _start_mission,
    "start_session": _start_session,
    "send_to_session": _send_to_session,
    "tell_hq": _tell_hq,
    "plugin": _plugin,
}


# ---- execution ----------------------------------------------------------------------------------


async def _execute(run: dict, *, registry) -> tuple[str, str]:
    scope = run.get("scope") or {}
    config, pins = scope.get("config"), scope.get("pins") or {}
    if not config:
        return "refused", _s("this run's approved scope could not be read", "runs.run.noScope")
    kind = config["action"]["kind"]
    if kind == "start_session" or run["trigger"] == "webhook":
        _NO_EFFECT_YET.add(run["id"])  # no effect yet: what can't be read now is waited for
    # THE APPROVED INPUTS, compared before any effect (#1201 round 2).
    try:
        current = await asyncio.to_thread(model.compute_pins, config)
    except model.PinsUnavailable as e:
        # Could not RESOLVE the inputs now: skipped with its reason and noted, never a
        # re-approval and never a failure — the next run checks again.
        with contextlib.suppress(Exception):
            await asyncio.to_thread(store.set_check_note, run["automation_id"], f"not checked: {e}")
        if run["trigger"] == "webhook" and e.transient:
            # A delivery has no next run (#2479): it waits, with its claim and its values.
            return _wait_for_store(run["id"], str(e))
        return "skipped", NOT_CHECKED.format(why=e)
    drift = model.pins_drift(pins, current)
    if drift:
        await asyncio.to_thread(_flag, run, drift)
        return "refused", _needs_approval(drift)
    try:
        config = with_delivered(config, run)
    except RunRefused as e:
        return "refused", e.detail
    if kind != "start_session":
        _NO_EFFECT_YET.discard(run["id"])
    return await _ACTIONS[kind](run, config, pins, registry=registry)


def with_delivered(config: dict, run: dict) -> dict:
    """The approved config with the values its webhook delivery filled (#2221 P2): exactly the
    mapped fields, typed when the delivery was admitted (`webhook_actions`), merged into the
    template's values for this run only. Anything else — a missing value, an unmapped one — is
    refused: nothing is partly filled."""
    action = config["action"]
    if action["kind"] not in ("start_session", "send_to_session", "tell_hq", "plugin"):
        return config
    mapped = model.mapping_of(action)
    delivered = (run.get("inputs") or {}).get("delivered") or {}
    if not mapped:
        if delivered:
            raise RunRefused(
                409,
                _s(
                    "this run carries delivery values its automation does not map",
                    "runs.delivery.unmapped",
                ),
            )
        return config
    if set(delivered) != set(mapped) or not all(isinstance(v, str) for v in delivered.values()):
        raise RunRefused(
            409,
            _s(
                "this run's delivery values don't match what its automation maps",
                "runs.delivery.mismatch",
            ),
        )
    if action["kind"] == "plugin":
        from .actions import plugins

        return {**config, "action": plugins.fill(action, delivered)}
    msg = action["message"]
    values = {**msg["values"], **delivered}
    filled = {k: v for k, v in msg.items() if k != "from_delivery"}
    filled["values"] = dict(sorted(values.items()))
    return {**config, "action": {**action, "message": filled}}


async def execute(run: dict, *, registry) -> dict:
    """Run a claimed ``dispatching`` run to an outcome. Never raises for an ordinary failure.

    A run whose launch a limit refused before anything was created goes back to the automation
    queue (``queued``, #2422): not an outcome, nothing counted, nothing announced."""
    rid = run["id"]
    try:
        outcome, reason = await _execute(run, registry=registry)
    except asyncio.CancelledError:
        _release_left(rid)
        _QUEUED.pop(rid, None)
        _NO_EFFECT_YET.discard(rid)
        # Shutdown reached a run mid-effect: whatever it started keeps running on its own, and the
        # record says honestly that the outcome is unknown. Never retried.
        done = _DELIVERED.pop(rid, None)
        outcome, reason = done or ("interrupted", store.INTERRUPTED_REASON)
        with contextlib.suppress(Exception):
            await asyncio.shield(asyncio.to_thread(store.finish_run, rid, outcome, reason))
        raise
    except Exception as e:  # noqa: BLE001 — a crash in one run must not take the loop down
        done = _DELIVERED.get(rid)
        if done is not None:
            # THE EFFECT HAPPENED. What failed is recording its details; reporting `failed` here
            # would count a delivery toward pause-after-failures and invite a retry that repeats it.
            log.warning("automation run %s: delivered, bookkeeping failed", rid, exc_info=True)
            outcome, reason = (
                done[0],
                runs_text.said_with(
                    f"{done[1]}; recording details failed: {type(e).__name__}",
                    "runs.run.recordingFailed",
                    "reason",
                    done[1],
                    error=type(e).__name__,
                ),
            )
        elif rid in _NO_EFFECT_YET and is_transient(e):
            # Its launch never began: a store that can't answer right now settles nothing (#2479).
            log.warning("automation run %s: waits, %s", rid, type(e).__name__)
            outcome, reason = _wait_for_store(
                rid,
                _s("something it needs to start could not be read", "runs.queue.needsUnread"),
            )
        elif isinstance(e, missions.MissionError):
            outcome, reason = "refused", str(e)
        else:
            log.warning("automation run %s failed", rid, exc_info=True)
            outcome, reason = (
                "failed",
                _s(
                    f"the run failed ({type(e).__name__})",
                    "runs.run.crashed",
                    error=type(e).__name__,
                ),
            )
    _release_left(rid)
    _NO_EFFECT_YET.discard(rid)
    if outcome == "skipped" and reason == LOCK_BUSY and run.get("trigger") == "webhook":
        # A webhook event is OWED (#2481): an action that takes its time must never cost an
        # unrelated event its run. Nothing was done (the lock is asked first, by every action), so
        # it waits in the queue, its claim kept. A schedule has a next slot.
        outcome, reason = _queue(rid, "concurrency", LOCK_WAIT)
    waiting = _QUEUED.pop(rid, None)
    if outcome == "queued":
        return await _back_to_queue(run, *(waiting or ("session_limit", reason)))
    automation_queue.store_done(rid)
    if outcome in ("refused", "failed") and rid not in _DELIVERED and rid not in _FLAGGED:
        # THE OPERATOR STOPPED IT: a refusal caused by their own disable/pause/edit is `stopped`,
        # never a failure that counts toward pausing or raises "Automation failed".
        with contextlib.suppress(Exception):
            stop = await asyncio.to_thread(_authority_outcome, run)
            if stop and stop[0] == "stopped":
                outcome, reason = stop
    _DELIVERED.pop(rid, None)
    _FLAGGED.discard(rid)
    res = await finish(rid, outcome, reason)
    if res is not None:
        await asyncio.to_thread(notify, res)
    # A run that ends frees its automation's `max_concurrent` (and maybe a launch slot): a step
    # waiting for either may start now.
    automation_queue.wake()
    return res or {"run": {"id": rid, "outcome": outcome, "reason": reason}}


def _release_left(rid: str) -> None:
    """Launch slots a dequeued run still holds once it ends (it stopped before its launch)."""
    hold = _FROM_QUEUE.pop(rid, None)
    if hold is not None:
        hold.release()


async def _back_to_queue(run: dict, capacity: str, detail: str) -> dict:
    """``dispatching`` → ``queued`` (#2422), retried like an outcome: a store that refuses now
    is asked again each tick, so the run never stays `dispatching` under a live owner."""
    rid = run["id"]
    later = time.time() + LOCK_WAIT_S if detail == LOCK_WAIT else 0.0
    for delay in (*FINISH_BACKOFF_S, None):
        try:
            await asyncio.to_thread(partial(store.requeue, rid, capacity, detail, not_before=later))
        except Exception:  # noqa: BLE001 — retried, then parked for the next tick
            if delay is None:
                log.warning("automation run %s: not queued yet", rid, exc_info=True)
                _UNQUEUED[rid] = (capacity, detail)
                break
            await asyncio.sleep(delay)
            continue
        break
    automation_queue.queued()
    if capacity == store.QUEUE_STORE:
        # Nothing was released for it to take, and asking again at once would spin (#2479).
        automation_queue.store_wait(rid)
    else:
        automation_queue.wake()
    return {"run": {"id": rid, "state": "queued", "outcome": "", "reason": detail}}


#: Runs to put back in the queue whose write the store refused: ``{run_id: (capacity, detail)}``.
_UNQUEUED: dict[str, tuple[str, str]] = {}


#: Retry schedule for recording an outcome (a busy or locked store is transient).
FINISH_BACKOFF_S = (0.05, 0.2, 0.5, 1.0, 2.0)
#: Outcomes that could not be recorded yet: ``{run_id: (outcome, reason)}``. Retried every tick
#: until they land, so a live owner never leaves its own run `dispatching` for ever.
_UNSETTLED: dict[str, tuple[str, str]] = {}


async def finish(rid: str, outcome: str, reason: str) -> dict | None:
    for delay in (*FINISH_BACKOFF_S, None):
        try:
            res = await asyncio.to_thread(store.finish_run, rid, outcome, reason)
        except Exception:  # noqa: BLE001 — retried, then parked for the next tick
            if delay is None:
                log.warning("automation run %s: outcome not recorded yet", rid, exc_info=True)
                _UNSETTLED[rid] = (outcome, reason)
                return None
            await asyncio.sleep(delay)
            continue
        _UNSETTLED.pop(rid, None)
        if res.get("settled") is False:
            # An earlier attempt COMMITTED and only its acknowledgement was lost. The store did the
            # accounting once; what may be missing is the announcement that should follow it.
            return _lost_ack(res, rid)
        return res
    return None  # pragma: no cover


async def retry_unsettled() -> None:
    for rid, (capacity, detail) in list(_UNQUEUED.items()):
        try:
            await asyncio.to_thread(store.requeue, rid, capacity, detail)
        except Exception:  # noqa: BLE001 — next tick
            log.debug("automation run %s: still not queued", rid, exc_info=True)
            continue
        _UNQUEUED.pop(rid, None)
    for rid, (outcome, reason) in list(_UNSETTLED.items()):
        try:
            res = await asyncio.to_thread(store.finish_run, rid, outcome, reason)
        except Exception:  # noqa: BLE001 — next tick
            log.debug("automation run %s: outcome still not recorded", rid, exc_info=True)
            continue
        _UNSETTLED.pop(rid, None)
        if res.get("settled") is False:
            res = _lost_ack(res, rid)
        await asyncio.to_thread(notify, res)


_NOT_FROM_QUEUE = object()


def spawn(run: dict, *, registry, hold=_NOT_FROM_QUEUE) -> asyncio.Task:
    """Start ``run``. ``hold``: the queue's drain started it (#2422), with the launch slots it
    already holds (None when its gate could not be asked; the run asks again)."""
    if hold is not _NOT_FROM_QUEUE:
        _FROM_QUEUE[run["id"]] = hold
    task = asyncio.get_running_loop().create_task(
        execute(run, registry=registry), name=f"automation-run:{run['id']}"
    )
    _TASKS.add(task)

    def _done(t: asyncio.Task) -> None:
        _TASKS.discard(t)
        if not t.cancelled() and t.exception() is not None:
            log.warning("automation run %s ended with %s", run["id"], type(t.exception()).__name__)

    task.add_done_callback(_done)
    return task


async def drain(timeout: float = DRAIN_TIMEOUT_S) -> None:
    """Shutdown: wait for runs already started; cancel (→ interrupted) what outlives ``timeout``."""
    pending = [t for t in _TASKS if not t.done()]
    if not pending:
        return
    _done, still = await asyncio.wait(pending, timeout=timeout)
    for t in still:
        t.cancel()
    for t in still:
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await t


async def run_now(aid: str, *, registry) -> dict:
    """Run once, now. Refused for a never-approved automation; on a paused one it runs ONCE without
    resuming, after the same consent, expiry and daily-cap checks as every other trigger."""
    if not loop_enabled():
        raise RunRefused(
            409,
            said(
                "automations are switched off on this server",
                "errorsAutomations.runner.switchedOff",
            ),
        )
    kind = None
    with contextlib.suppress(Exception):  # unreadable here: begin_run below says why
        row = await asyncio.to_thread(store.get, aid)
        kind = ((row.get("config") or {}).get("trigger") or {}).get("kind")
    if kind == "webhook":
        # It acts on a delivery (a session on the values a delivery fills, #2221): Run now has
        # none.
        raise RunRefused(
            409,
            said(
                "a webhook automation runs only when its webhook delivers an event",
                "errorsAutomations.runner.webhookOnly",
            ),
        )
    res = await asyncio.to_thread(
        store.begin_run, aid, trigger="manual", slot=f"manual:{uuid.uuid4().hex}", fire_at=None
    )
    if not res["claimed"]:
        if res["reason"] == store.RECEIPT_MISMATCH:
            # Flag it now, not only on the next tick: the refusal and the "Review and approve"
            # the list offers must say the same thing (#1252 review).
            with contextlib.suppress(Exception):
                row = await asyncio.to_thread(store.get, aid)
                await asyncio.to_thread(
                    store.flag_reapproval,
                    aid,
                    store.RECEIPT_MISMATCH,
                    observed_revision=row["revision"],
                    receipt_mismatch=True,
                )
        raise RunRefused(409, res["reason"])
    run = res["run"]
    if run["state"] == "dispatching":
        spawn(run, registry=registry)
    return run


# ---- notifications ------------------------------------------------------------------------------


def _in_bell(key: str) -> bool:
    try:
        return any(
            r.get("action_id") == key for r in notifications.listing().get("notifications") or []
        )
    except Exception:  # noqa: BLE001 — unknown ⇒ announce (fail toward telling the operator)
        return False


def _lost_ack(res: dict, rid: str) -> dict:
    """The announcement a committed-but-unacknowledged settle still owes, and nothing more."""
    run = res.get("run") or {}
    try:
        auto = store.get(run.get("automation_id") or "")
    except Exception:  # noqa: BLE001
        return res
    out = {**res, "automation": auto}
    key = f"automation:{auto['id']}:{rid}"
    if auto["failure_episode"] == key and not _in_bell(key):
        out["episode"] = ("open", key)
    if run.get("outcome") == "partial" and not _in_bell(f"{key}:partial"):
        out["alert"] = f"{key}:partial"
    return out


def _announce(
    title: str | Msg,
    reason: str | Msg,
    key: str,
    *,
    dispatch_tag: str | None = None,
    facts: dict | None = None,
    once: bool = False,
    source: dict | None = None,
    priority: str,
) -> dict | None:
    # Every automation row is an `automation` row; its caller says how much it asks (#2745).
    # HQ's Dispatches (#1837): the row's write, its push and its hand-off all run inside the
    # in-flight fence (in memory, cannot fail or wait). The fence is up BEFORE the row can be read
    # (Hermes 7678), so a reconcile pass never sees an unfenced row, however long the write takes.
    # The persisted reservation is only queued for a background worker, so the fanout never waits
    # for it. The hand-off comes after the fanout, on its own. A row without a tag does none of it.
    with hq_dispatch.flight([{"dispatch": dispatch_tag}]):
        rec = notifications.add(
            title=title,
            project="",
            session_id="",
            engine="",
            reason=reason,
            action_id=key,
            dispatch_tag=dispatch_tag,
            once=once,
            source=source,
            category="automation",
            priority=priority,
        )
        hq_dispatch.reserve([rec])
        if rec and notifications.list_subscriptions():
            with contextlib.suppress(Exception):
                notifications.fanout(rec)
        hq_dispatch.announce(rec, facts)
    return rec


def notify(result: dict) -> None:
    """One bell entry per failure EPISODE; retracted when the automation recovers.

    The episode key is ``automation:<id>:<first failed run id>`` — server-derived, no model text —
    and it is persisted with the automation in the same transaction that opened it, so a restart or
    a second failure never announces the same episode twice. Best-effort: the bell is another store.
    """
    auto = result.get("automation") or {}
    run = result.get("run") or {}
    name = auto.get("name") or "automation"
    _notify_workflow(result)
    alert = result.get("alert")
    if alert:
        # A PARTIAL send: one notification of its own. The automation is already paused.
        try:
            _announce(
                msg("notifications.automations.partialTitle", name=str(name)),
                msg("notifications.automations.partialReason"),
                alert,
                priority="problem",
            )
        except Exception:  # noqa: BLE001
            log.warning("automation notification for %s failed", alert, exc_info=True)
    ep = result.get("episode")
    if not ep:
        return
    kind, key = ep
    # A workflow's automation speaks as the workflow (#2627): the row names it, and so does its
    # source. Anything else about the episode (its key, its dispatch tag, its retraction) is the
    # automation's own, unchanged.
    wf = _workflow(auto)
    try:
        if kind == "open":
            # The failure episode carries its action id as its dispatch tag (#1837); the partial-
            # send alert above carries none. HQ's facts are the automation's own name and the
            # store's outcome — never `run.reason`, which is in the row's reason only.
            _announce(
                (
                    _workflow_failed(wf)
                    if wf
                    else msg("notifications.automations.failed", name=str(name))
                ),
                f"{run.get('outcome')}: {run.get('reason') or ''}",
                key,
                dispatch_tag=key,
                priority="problem",
                facts={
                    "class": hq_dispatch.CLASS_AUTOMATION,
                    "automation": str(auto.get("name") or ""),
                    "outcome": run.get("outcome"),
                },
            )
        else:
            notifications.dismiss_for_action(key)
    except Exception:  # noqa: BLE001 — the run is recorded; the bell must not undo that
        log.warning("automation notification for %s failed", key, exc_info=True)


def _workflow_failed(wf: dict) -> Msg:
    """The failure row's title for a workflow's automation. The name is the guarded one, as in the
    row's source: a name the text boundary would change is left out."""
    from . import notify_source

    name = notify_source.safe_name(wf.get("title"))
    if name:
        return msg("notifications.workflows.failedNamed", name=name)
    return msg("notifications.workflows.failed")


def _workflow(auto: dict) -> dict | None:
    """The workflow that owns this automation, or ``None``. Best-effort: unknown is "none"."""
    try:
        from . import notify_source

        return notify_source.workflow_of_automation(str(auto.get("id") or ""))
    except Exception:  # noqa: BLE001
        return None


def _notify_workflow(result: dict) -> None:
    """A workflow's own notices for one settled run of its automation (`workflows/notices.py`):
    paused after failed runs, and the recovery that takes its notices back. Never raises."""
    auto = result.get("automation") or {}
    if not auto or not result.get("settled", True):
        return
    try:
        wf = _workflow(auto)
        if wf is None:
            return
        from .workflows import notices

        run = result.get("run") or {}
        if result.get("paused") and not result.get("alert"):
            notices.paused(wf, str(run.get("id") or ""), int(auto.get("consecutive_failures") or 0))
        elif run.get("outcome") == "ok":
            notices.recovered(wf)
    except Exception:  # noqa: BLE001 — the run is recorded; the bell must not undo that
        log.warning("workflow notification failed", exc_info=True)


def announce_no_slot(group: dict) -> None:
    """ONE bell row per automation and "no free slot" episode (#2422 rule 7): its queued steps
    waited `QUEUE_MAX_WAIT_S` and failed. Not a failure episode: it pauses nothing."""
    name = group.get("name") or "automation"
    n = len(group.get("runs") or [])
    key = group["episode"]
    try:
        _announce(
            msg("notifications.automations.noSlotTitle", name=str(name)),
            msg("notifications.automations.noSlotReason", n=n),
            key,
            dispatch_tag=key,
            priority="problem",
            facts={
                "class": hq_dispatch.CLASS_AUTOMATION,
                "automation": str(name),
                "outcome": "failed",
            },
        )
    except Exception:  # noqa: BLE001 — the runs are recorded; the bell must not undo that
        log.warning("automation notification for %s failed", key, exc_info=True)


def tell_unknown_items() -> None:
    """ONE bell row per item whose playbook run was interrupted (#2221 P3): its outcome is
    unknown, nothing is replayed, and nothing starts for it again until the operator clears it.
    The key is server-derived (`store.unknown_key`); clearing the item retracts the row."""
    try:
        items = store.unknown_to_tell()
    except Exception:  # noqa: BLE001 — asked again next tick
        log.debug("automations: unknown items not read", exc_info=True)
        return
    for it in items:
        aid = it["automation_id"]
        try:
            _announce(
                msg("notifications.automations.unknownTitle", name=str(it["name"])),
                msg(
                    "notifications.automations.unknownReason"
                    if it["label"]
                    else "notifications.automations.unknownReasonOne",
                    item=str(it["label"] or ""),
                ),
                store.unknown_key(aid, it["run_id"]),
                priority="act",
            )
            store.unknown_told(aid, it["item"])
        except Exception:  # noqa: BLE001 — told on a later tick
            log.warning("automation %s: unknown item not announced", aid, exc_info=True)


def retract(key: str) -> None:
    if key:
        with contextlib.suppress(Exception):
            notifications.dismiss_for_action(key)


# ---- close the session when it's done (#2405) -------------------------------------------------

#: The `session_closed` step of a session THIS sweep archived (one it found gone says otherwise).
CLOSED_BY_SWEEP = _sentence("runs.close.archived", "archived after its first message was done")

#: A finished brief: the session reads as one of these and asks nothing.
_DONE_SESSION = frozenset({"idle", "failed", "interrupted"})
_DONE_TURN = frozenset({"completed", "failed", "interrupted"})


#: A brief whose outcome nothing can settle any more: its worker died in the middle of it.
_LOST_TURN = "uncertain"
#: How long a finished close-when-done session is held by what only the process floor sees (#2479):
#: a stray helper process, or a scan that can't say. Counted from the session's newest journal
#: record of conversation or engine activity (`native_runtime.quiet_since`), never from a look.
CLOSE_CEILING_S = 300.0
#: A Close a session automation asked for it (#2489): how long it must have been quiet, instead, and
#: how long the request waits for its work to end.
CLOSE_AFTER_REQUEST_S = 30.0
CLOSE_REQUEST_WAIT_S = 120.0
#: The run's steps about it: what held the session, once, and what its close stopped, before the
#: archive. Program names only, never a command line.
_LEFT_RUNNING, _STOPPED = "session_close_waiting", "session_processes_stopped"
#: A worker that does not answer the conditional stop decides nothing, so one silence stops nothing:
#: it must still be silent, at the SAME revision, this long after the first (persisted, with the
#: revision it was seen at). A worker that is merely slow journals what it has within that time
#: (`native_worker.FLUSH_INTERVAL`), which moves the revision and starts this again.
CLOSE_UNANSWERED_S = 60.0
_UNANSWERED = "session_close_unanswered"


def _left_running(native: dict) -> str:
    """What the live worker's own process floor last listed: program names only."""
    listed = native.get("stop_inventory") or {}
    names = sorted(str(p.get("comm") or "?") for p in listed.get("processes") or ())
    more = listed.get("more") or 0
    unlisted = listed.get("scan") == "unknown"
    parts = [", ".join(names)] if names else []
    if more:
        parts.append(f"{more} more")
    if unlisted:
        parts.append("processes it can't list")
    english = " and ".join(parts) or "its agent"
    # Which of the three parts it has picks the message's case: the names are data, the rest ours.
    shape = ("n" if names else "") + ("m" if more else "") + ("u" if unlisted else "")
    return _s(
        english,
        "runs.close.leftRunning",
        shape=shape or "none",
        names=", ".join(names),
        more=more if isinstance(more, int) and not isinstance(more, bool) else str(more),
    )


#: How long a request in a close-when-done session waits for the operator before the close sweep
#: refuses it (#2466): an unattended brief must not hold its session (and its slot) forever.
REQUEST_DECLINE_AFTER_S = 600.0
#: The only effects (`structured_runtime.decision_effect`) the close sweep may ever send: it
#: refuses, it never approves, answers or grants anything.
_DECLINE_EFFECTS = frozenset({"decline", "stop"})
#: Derives the close sweep's decision ids, so a retried refusal is the same decision.
_DECLINE_NAMESPACE = uuid.UUID("5b0e8a52-3c1d-4f4e-9a57-24664e0c2466")


def _request_mark(req: dict) -> str:
    """The exact request, as the `request_waiting` step names it: its id, its turn and the digest
    of its payload (request ids repeat; the digest tells one request from another)."""
    return (
        f"request {req.get('request_id')} of turn {req.get('turn_id')}, "
        f"payload {req.get('payload_digest') or '-'}"
    )


#: A refusal's run steps (#2466), each naming its decision id: the INTENT, written before the
#: decision is sent (a write-ahead record: a crash or a lost response after the worker accepted
#: it is reconciled from the session's journal), and its outcome, written exactly once.
_REFUSING, _REFUSED, _NOT_REFUSED = "request_refusing", "request_declined", "request_not_refused"
_DECISION_IN = re.compile(r"\(decision ([0-9a-f-]{36})\)$")


def _open_intents(rid: str) -> list[dict]:
    """The run's refusal intents that have no outcome yet, oldest first."""
    steps = store.get_run(rid)["steps"]
    settled = {
        m.group(1)
        for st in steps
        if st["step"] in (_REFUSED, _NOT_REFUSED)
        and (m := _DECISION_IN.search(st["detail"])) is not None
    }
    out = []
    for st in steps:
        if st["step"] != _REFUSING:
            continue
        try:
            intent = json.loads(st["detail"])
        except ValueError:
            continue
        if isinstance(intent, dict) and intent.get("decision_id") not in settled:
            out.append(intent)
    return out


#: A request this sweep saw waiting is no longer pending and was not refused by it: someone
#: answered it, or its turn ended. Written once per request, so a reader can tell a request that
#: still waits from one that waited earlier in the run (`request_waits`).
_SETTLED = "request_settled"


def request_waits(steps: list[dict]) -> tuple[float | None, float | None]:
    """From a run's request steps, oldest first: ``(since when a request still waits, when one was
    last refused)``. A `request_waiting` step waits until the SAME request has a later outcome:
    refused, settled otherwise, or `_SETTLED`. The steps are append-only, so "was ever seen
    waiting" says nothing about now."""
    open_at: dict[str, float] = {}
    refused = None
    for st in steps:
        step, detail = st["step"], st["detail"]
        if step == "request_waiting":
            open_at.setdefault(detail, st["at"])
        elif step == _SETTLED:
            open_at.pop(detail, None)
        elif step in (_REFUSED, _NOT_REFUSED):
            for mark in [m for m in open_at if detail.startswith(f"{m}: ")]:
                del open_at[mark]
            if step == _REFUSED:
                refused = st["at"]
    return (min(open_at.values()) if open_at else None), refused


async def _settle_answered(run: dict, pending: list) -> None:
    """Record `_SETTLED` for every request the run was seen waiting on that is no longer pending
    and has no outcome of its own. A refusal in flight (an intent with no outcome) is left to
    `_reconcile_refusals`."""
    rid = run["id"]
    steps = (await asyncio.to_thread(store.get_run, rid))["steps"]
    still = {_request_mark(r) for r in pending}
    in_flight = {i.get("mark") for i in await asyncio.to_thread(_open_intents, rid)}
    done: set[str] = set()
    waiting: list[str] = []
    for st in steps:
        step, detail = st["step"], st["detail"]
        if step == "request_waiting" and detail not in waiting:
            waiting.append(detail)
        elif step == _SETTLED:
            done.add(detail)
        elif step in (_REFUSED, _NOT_REFUSED):
            done.update(m for m in waiting if detail.startswith(f"{m}: "))
    for mark in waiting:
        if mark not in done and mark not in still and mark not in in_flight:
            await asyncio.to_thread(store.add_step, rid, _SETTLED, mark)


#: The brief's own turn ended in a failure (the agent's client refused it or stopped with an
#: error: a usage limit, a lost sign-in, a crash). Recorded once per run. The run's outcome stays
#: ``ok`` (the session WAS started and briefed), so this step is what tells a page that nothing
#: came of it.
BRIEF_FAILED = "brief_failed"
_FAILED_SAID_MAX = 240


def _said(turn: dict) -> str:
    """What the failed turn's client said, as one bounded line. It is text from outside (an
    agent's or its provider's words): shown as text, never interpreted."""
    text = " ".join(str(turn.get("reply") or turn.get("reason") or "").split())
    return text if len(text) <= _FAILED_SAID_MAX else text[: _FAILED_SAID_MAX - 1] + "…"


#: The receipt that a failed brief's workflow notice is on the bell (`notifications.add`'s
#: ``recorded`` / ``after``). Until it exists the session is not closed, so a later look retries.
_FAILED_NOTICED = "brief_failed_noticed"


def _owning_workflow(aid: str) -> dict | None:
    """The workflow that owns automation ``aid``, or ``None`` only when the workflows store says
    it has none. Raises when the store can't be read: an unknown owner is not an absent one, and
    reading it as absent would close the run with its notice never sent (review 9853). Not
    `notify_source.workflow_of_automation` or `_workflow`: both read "unknown" as "none"."""
    if not aid:
        return None
    from .workflows import store as wstore

    rows = wstore.sources_for([], [aid], timeout=_OWNER_READ_S)
    if rows is None:
        raise RuntimeError("the workflows store can't be read")
    return next((w for w in rows if w.get("automation_id") == aid), None)


#: How long one look waits for the workflows store before it tries again on the next look.
_OWNER_READ_S = 5.0


async def _note_failed_brief(run: dict, turn: dict) -> bool:
    """Record that the brief failed, once, and announce it for its workflow, once.

    Returns True when nothing is owed any more: the failure is recorded and, for a workflow's
    run, its receipt says the notice is on the bell. Returns False after any failure, and the
    caller then keeps the session open, so the next look tries again: the close settles the run
    and no sweep looks at a settled run, so closing first could lose the notice for good.

    The notice is announced ``once`` with the run step `_FAILED_NOTICED` as its durable receipt,
    written in the bell's own write (`notifications.add`, ``recorded`` / ``after``): a retry after
    a crash, a lost write or two looks at once ends with one row and one push."""
    rid = run["id"]
    try:
        if not await asyncio.to_thread(store.has_step, rid, BRIEF_FAILED):
            await asyncio.to_thread(store.add_step, rid, BRIEF_FAILED, _said(turn))
        if await asyncio.to_thread(store.has_step, rid, _FAILED_NOTICED):
            return True
        wf = await asyncio.to_thread(_owning_workflow, str(run.get("automation_id") or ""))
        if wf is None:
            return True
        from .workflows import notices

        await asyncio.to_thread(
            notices.failed,
            wf,
            rid,
            recorded=lambda: store.has_step(rid, _FAILED_NOTICED),
            after=lambda: store.add_step(rid, _FAILED_NOTICED, ""),
        )
        # Only the receipt proves the notice is on the bell. `notifications.add` returns normally
        # when it could not read the receipt (it writes nothing then) and when the receipt write
        # after the bell row failed (review 9860): both leave it missing, and the run waits.
        return await asyncio.to_thread(store.has_step, rid, _FAILED_NOTICED)
    except Exception:  # noqa: BLE001 — kept open; the next look tries again
        log.warning("automations: the failed brief of %s is not announced yet", rid, exc_info=True)
        return False


async def _record_refused(run: dict, intent: dict) -> None:
    """A refusal the worker accepted: the bell (idempotent on its own, `once`), then its step."""
    mins = int(REQUEST_DECLINE_AFTER_S // 60)
    what = "refused and its turn stopped" if intent["decision"] == "cancel" else "refused"
    await asyncio.to_thread(_announce_declined, run, mins)
    await asyncio.to_thread(
        store.add_step,
        run["id"],
        _REFUSED,
        f"{intent['mark']}: unanswered for {mins} min, {what} (decision {intent['decision_id']})",
    )


async def _reconcile_refusals(run: dict, key: str, pending: list) -> None:
    """Finish recording every refusal whose intent has no outcome and whose request is no longer
    pending (#2466): the session's journal says whether this run's decision reached the agent.
    A request still pending is left to `_decline_unanswered`, which replays the same decision."""
    from . import structured_runtime  # at call time, as `_structured` explains

    still = {(r.get("turn_id"), r.get("request_id"), r.get("payload_digest")) for r in pending}
    for intent in await asyncio.to_thread(_open_intents, run["id"]):
        if (intent["turn_id"], intent["request_id"], intent["digest"]) in still:
            continue
        try:
            record = await structured_runtime.decision_record(
                key, turn_id=intent["turn_id"], request_id=intent["request_id"]
            )
        except structured_runtime.StructuredError as exc:
            if exc.status != 404:
                continue  # unreadable now: looked at again on the next tick
            record = []
        if any(
            d.get("decision_id") == intent["decision_id"] and d.get("handoff") == "sent"
            for d in record
        ):
            await _record_refused(run, intent)
        else:
            await asyncio.to_thread(
                store.add_step,
                run["id"],
                _NOT_REFUSED,
                f"{intent['mark']}: settled otherwise, not refused "
                f"(decision {intent['decision_id']})",
            )


async def _decline_unanswered(
    run: dict, key: str, requests: list, revision: object, now: float
) -> None:
    """Refuse a request the close-when-done session's brief has waited on for
    `REQUEST_DECLINE_AFTER_S` (#2466). The wait is counted from the first sweep that SAW the
    request (`request_waiting`, persisted, so a restart never shortens it), never from when the
    agent raised it. Once it has waited long enough: ``cancel`` (refuse AND stop the turn, so
    nothing else runs unattended in it) or, where the request offers no stop, ``reject``, which
    refuses that one request only: the turn goes on, and a further request waits its own window.

    The decision is fenced at the worker by the journal ``revision`` the sweep observed (a message
    someone sent since moves it: refused, and the next look leaves the session open), bound to the
    observed payload digest, and its id derives from the run and the exact request, so a retry
    replays it. Its intent is recorded first (`_REFUSING`); its outcome once the worker accepted
    it, or later by `_reconcile_refusals`. Only a decline-effect decision is ever sent, at most
    one per look. Never raises for a refusal."""
    from . import structured_runtime  # at call time, as `_structured` explains

    rid = run["id"]
    for req in requests:
        turn_id, request_id = req.get("turn_id"), req.get("request_id")
        if not (
            isinstance(turn_id, str) and turn_id and isinstance(request_id, str) and request_id
        ):
            continue
        mark = _request_mark(req)
        since = await asyncio.to_thread(store.step_at, rid, "request_waiting", mark)
        if since is None:
            await asyncio.to_thread(store.add_step, rid, "request_waiting", mark)
            continue
        if now - since < REQUEST_DECLINE_AFTER_S:
            continue
        choices = req.get("choices") or ()
        decision = "cancel" if "cancel" in choices else "reject" if "reject" in choices else None
        if decision is None or structured_runtime.decision_effect(decision) not in _DECLINE_EFFECTS:
            continue  # nothing this sweep may send: the request stays the operator's
        if not isinstance(revision, int) or isinstance(revision, bool):
            return  # no revision to fence the decision on: nothing is sent
        digest = req.get("payload_digest")
        intent = {
            "decision_id": str(uuid.uuid5(_DECLINE_NAMESPACE, f"{rid}\n{mark}")),
            "decision": decision,
            "turn_id": turn_id,
            "request_id": request_id,
            "digest": digest,
            "mark": mark,
        }
        open_ids = {i.get("decision_id") for i in await asyncio.to_thread(_open_intents, rid)}
        if intent["decision_id"] not in open_ids:
            await asyncio.to_thread(
                store.add_step, rid, _REFUSING, json.dumps(intent, sort_keys=True)
            )
        try:
            await structured_runtime.decide(
                key,
                turn_id=turn_id,
                request_id=request_id,
                decision_id=intent["decision_id"],
                decision=decision,
                user=binding(run),
                expected_revision=revision,
                **({"expected_digest": digest} if isinstance(digest, str) and digest else {}),
            )
        except structured_runtime.StructuredError as exc:
            # Settled first (by the operator), or the conversation moved: looked at next tick,
            # where a request still pending replays this decision and a gone one is reconciled.
            log.info("automations: refusing %s in %s: %s", request_id, key, exc.detail)
            return
        await _record_refused(run, intent)
        return  # the decision moved the journal: one decision per look


def _announce_declined(run: dict, mins: int) -> None:
    """ONE bell row per run whose unattended session had a request refused (#2466), however often
    it is called (`notifications.add(once=True)`). Fixed text and the automation's own name:
    nothing the agent wrote."""
    try:
        name = store.get(run["automation_id"]).get("name") or "automation"
    except Exception:  # noqa: BLE001 — the name is only a label
        name = "automation"
    key = f"automation:{run['automation_id']}:{run['id']}:declined"
    try:
        _announce(
            msg("notifications.automations.declinedTitle", name=str(name)),
            msg("notifications.automations.declinedReason", mins=mins),
            key,
            once=True,
            priority="problem",
        )
    except Exception:  # noqa: BLE001 — the step is recorded; the bell must not undo that
        log.warning("automation notification for %s failed", key, exc_info=True)


async def close_if_done(run: dict, *, now: float | None = None) -> str:
    """One look at closing ``run``'s session (`_close_look`), and what became of it for the Close a
    session automations that asked (#2489). A request is waited for `CLOSE_REQUEST_WAIT_S` from its
    first time: a session that is still at work then, or can't be closed, stays open and the request
    ends, saying why. One that is finished and only settling goes on."""
    now = time.time() if now is None else now
    asked = await asyncio.to_thread(store.open_close_requests, run["id"])
    verdict, why = await _close_look(
        run,
        now=now,
        # What only processes hold goes sooner once somebody asked for it.
        ceiling=CLOSE_AFTER_REQUEST_S if asked else CLOSE_CEILING_S,
        # Refusing an unanswered request is `close_when_done`'s consent (#2466), never a request's.
        chosen=await asyncio.to_thread(store.close_chosen, run),
    )
    if verdict in ("closed", "left_open"):
        return verdict
    over = [r for r, at in asked.items() if now - at >= CLOSE_REQUEST_WAIT_S]
    if over and verdict != "settling":
        await asyncio.to_thread(store.end_close_requests, run["id"], over, why)
    return "waiting" if verdict == "settling" else verdict


def _at_work() -> str:
    return _s("it is still at work", "runs.close.atWork")


async def _close_look(run: dict, *, now: float, ceiling: float, chosen: bool) -> tuple[str, str]:
    """Archive the session ``run`` started once its brief is finished (#2405). Only for a run whose
    CONSENTED scope says so (`automations_store.runs_to_close` selects them), only an API
    session, and only when the brief is the session's ONE operator turn: a session someone wrote
    into is left open (and recorded so), and only once its worker has idled out, or once nothing
    but processes the agent does not report has held it for `CLOSE_CEILING_S` (#2479). Archiving
    is the archive route's own server-side entry (`routes.sessions.archive_key`), conditional on the
    observation still holding under its exclusive freeze, so a message that arrives meanwhile is
    never stopped. It keeps the transcript. Returns ``closed``, ``left_open``, ``waiting``,
    ``settling`` (finished; only its quiet time or a silent worker is waited for) or ``refused``,
    with why; a refusal is recorded once and tried again on the next tick.

    A request the brief has waited on unanswered for `REQUEST_DECLINE_AFTER_S` is refused
    (`_decline_unanswered`, #2466), so an unattended session never holds its slot forever; a
    session someone wrote into is left open first and never has a request refused for it."""
    key = str(run.get("session_key") or "")
    rid = run["id"]
    manifest = engines.manifest_of(key.split(":", 1)[0]) if ":" in key else None
    if manifest is None or manifest.runtime != "api":
        why = _s("only an API session is closed when done", "runs.close.apiOnly")
        await asyncio.to_thread(store.settle_close, rid, "session_left_open", why)
        return "left_open", why
    from . import structured_runtime  # at call time, as `_structured` explains

    try:
        snap = await structured_runtime.snapshot(key)
    except structured_runtime.StructuredError as exc:
        if exc.status == 404:
            why = _s("the session was already archived or gone", "runs.close.gone")
            await asyncio.to_thread(store.settle_close, rid, "session_closed", why)
            return "closed", why
        return "waiting", _s("the session could not be read", "runs.close.unreadable")
    # A refusal accepted before a crash or a lost response is recorded first (#2466).
    await _reconcile_refusals(run, key, list(snap.get("pending_requests") or ()))
    await _settle_answered(run, list(snap.get("pending_requests") or ()))
    operator_turns = [t for t in snap.get("turns") or [] if t.get("kind") != "agent"]
    if len(operator_turns) > 1 or snap.get("omitted_turns"):
        why = _s("someone else wrote in the session", "runs.close.written")
        await asyncio.to_thread(store.settle_close, rid, "session_left_open", why)
        return "left_open", why
    if (
        len(operator_turns) == 1
        and operator_turns[0].get("state") == "failed"
        and not await _note_failed_brief(run, operator_turns[0])
    ):
        return "waiting", _s("its failed run is not announced yet", "runs.close.notAnnounced")
    if snap.get("pending_requests") and len(operator_turns) == 1:
        if chosen:
            await _decline_unanswered(
                run, key, list(snap["pending_requests"]), snap.get("revision"), now
            )
        return "waiting", _s("it waits on a request", "runs.close.request")
    nat = snap.get("native") or {}
    turn = operator_turns[0].get("state") if len(operator_turns) == 1 else None
    if (
        # Still the brief's own work: a turn, or work or a timer the agent itself reports (a task
        # or a turn it started). `state` ignores the latter; archiving would stop it
        # (`fence_idle._idle`).
        snap.get("active_turn")
        or nat.get("background_active")
        or nat.get("background_turn")
        or nat.get("wakeup")
        or any(
            t.get("source") == "engine" and t.get("state") == "running"
            for t in nat.get("background_tasks") or ()
        )
        or (nat.get("stop_inventory") or {}).get("overflow")
        or snap.get("pending_requests")
        or turn not in (_DONE_TURN | {_LOST_TURN})
        or snap.get("state") not in (_DONE_SESSION | {_LOST_TURN})
    ):
        return "waiting", _at_work()
    # A later message must never be lost to the close. With no live worker it needs a RELAUNCH,
    # which takes the freeze fence the archive holds exclusively, so it waits and then finds the
    # session archived (#2405, Hermes on #2407). This session's worker exits a minute after its
    # brief (`native_runtime.CLOSE_WHEN_DONE_IDLE_TIMEOUT`, #2466). A LIVE worker that only
    # processes hold (#2479) is asked, under that fence, to stop only if nothing came first: it
    # decides under the lock its messages take (`native_runtime.stop_finished`).
    from . import native_runtime  # at call time, as `_structured` explains

    engine, native = key.split(":", 1)
    live = await asyncio.to_thread(native_runtime._live_worker, native)
    over = False
    if live is not None or turn == _LOST_TURN or snap.get("state") == _LOST_TURN:
        since = await asyncio.to_thread(native_runtime.quiet_since, engine, native)
        over = since is not None and now - since >= ceiling
        if live is not None and turn == _LOST_TURN:
            return "waiting", _s("its turn may still settle", "runs.close.turnSettling")
        named = over or bool((nat.get("stop_inventory") or {}).get("processes"))
        if live is not None and named:
            # Also the record of what a crash right after the worker's stop would leave unnamed.
            if not await asyncio.to_thread(store.has_step, rid, _LEFT_RUNNING):
                await asyncio.to_thread(
                    store.add_step,
                    rid,
                    _LEFT_RUNNING,
                    runs_text.said_with(
                        f"{_left_running(nat)} still running; closed after at most "
                        f"{int(ceiling)} s",
                        "runs.close.stillRunning",
                        "what",
                        _left_running(nat),
                        seconds=int(ceiling),
                    ),
                )
        if not over:
            if since is None:
                return "waiting", _s("its journal could not be read", "runs.close.journalUnread")
            return "settling", _s("it has not been quiet long enough", "runs.close.notQuiet")
    observed = snap.get("revision")
    if over and (not isinstance(observed, int) or isinstance(observed, bool)):
        # No revision to fence the stop on: nothing is stopped.
        return "waiting", _s("its journal has no revision", "runs.close.noRevision")
    changed: list[str] = []
    said_why: list[str] = []

    async def same() -> bool:
        try:
            seen = await structured_runtime.snapshot(key)
        except structured_runtime.StructuredError:
            return False
        return observed is not None and seen.get("revision") == observed

    async def unchanged() -> bool:
        # Run under the archive's EXCLUSIVE freeze, before anything is stopped: the conversation
        # is exactly the one observed above, and there is no live worker — or, past the ceiling,
        # the live one took a stop that loses to everything else.
        ok = await same()
        if ok and await asyncio.to_thread(native_runtime._live_worker, native) is not None:
            ok = over and await finish()
        if not ok:
            changed.append(said_why[-1] if said_why else "moved")
        return ok

    async def finish() -> bool:
        said = await native_runtime.stop_finished(engine, native, expected_revision=observed)
        if said == "unreachable":
            current = await asyncio.to_thread(native_runtime._live_worker, native)
            mark = f"worker {current} did not answer at revision {observed}"
            first = await asyncio.to_thread(store.step_at, rid, _UNANSWERED, mark)
            said_why.append("silent")
            if first is None:
                await asyncio.to_thread(store.add_step, rid, _UNANSWERED, mark)
                return False
            # Silent for all of it, and nothing of it, of the operator or of the agent reached the
            # conversation: its unit is stopped by the freeze, which pins it.
            if now - first < CLOSE_UNANSWERED_S or not await same():
                return False
        elif said not in ("stopped", "gone"):
            said_why.append(said)
            return False
        if said != "gone":
            # Before the archive: a restart from here still says what was stopped.
            await asyncio.to_thread(
                store.add_step,
                rid,
                _STOPPED,
                runs_text.said_with(
                    f"{_left_running(nat)} (left running by a finished session)",
                    "runs.close.stopped",
                    "what",
                    _left_running(nat),
                ),
            )
        return True

    from .routes import sessions as session_routes  # at call time: routes import this module

    ok, why = await session_routes.archive_key(key, precondition=unchanged)
    if ok:
        await asyncio.to_thread(store.settle_close, rid, "session_closed", CLOSED_BY_SWEEP)
        return "closed", CLOSED_BY_SWEEP
    if changed:
        # It moved between the look and the fence, or its worker did not agree: looked at again.
        if changed[-1] == "silent":
            return "settling", _s("its worker does not answer", "runs.close.silent")
        if changed[-1] == "unsupported":
            return "waiting", _s("its worker is of an older release", "runs.close.olderWorker")
        return "waiting", _at_work()
    if not await asyncio.to_thread(store.has_step, rid, "session_close_refused"):
        await asyncio.to_thread(
            store.add_step, rid, "session_close_refused", f"{why or 'refused'}; trying again"
        )
    return "refused", why or "refused"
