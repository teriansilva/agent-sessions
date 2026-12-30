"""FastAPI app for agent-sessions.

Surface: the React SPA shell, login/auth-check, a flat paginated session list
(with title search + project/agent-engine filters and server-computed facets),
the self-owned ws terminal (``/ws/term/{sid}``: attach / resume / new-session),
rename, favorite/unfavorite, archive/unarchive, the project list, and upload. See agent-sessions#4
(sidebar UX), #8 (findable list), #49 (ws terminal), #64 (React SPA cutover).

``create_app`` is a thin assembler (agent-sessions#265): it builds cfg/registry/app +
mounts, the runtime credential state (``_pw`` / ``_must_change``) and the auth/forced-
change middlewares, then registers each route group from ``routes/`` in the order
FastAPI must match them (system → auth → sessions → scrollback → ws/term → upload →
SPA catch-all LAST).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import sys
from pathlib import Path

import markupsafe
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from . import (
    agent_autoupdate,
    agent_catalog_refresh,
    ai_review_loop,
    api_errors,
    artifact_broker,
    ask_follow,
    ask_messages,
    ask_operations,
    ask_orchestrator,
    ask_proposals,
    automation_loop,
    autosort_loop,
    brand,
    brand_html,
    brand_store,
    clusters_loop,
    engines,
    feed_alerts,
    grants,
    hq_dispatch,
    hq_identity,
    hq_inbound,
    hq_report_broker,
    hq_tasks,
    i18n,
    lineage_attribution,
    mcp_updates,
    memory,
    memory_broker,
    memory_capture,
    memory_index,
    memory_loop,
    metadata,  # noqa: F401 — compatibility: tests patch main.metadata.set_alias
    mission_archive,
    mission_dispatch_recover,
    mission_objectives,
    mission_supervisor_loop,
    missions,
    models_loop,
    native_models,
    native_runtime,
    needs_you_notify,
    notify_routes,
    orchestrator_loop,
    owner,
    prefs,
    projects,
    reaper,
    runtime_freeze,
    scrollback,
    secrets_broker,
    security_headers,
    session_stream,
    shares,
    shelf_broker,
    specialist_capacity,
    template_vars,
    update_loop,
    usage_loop,
    view_text,
    voice_calls,
    webhook_relay,
)
from . import (
    handoff as handoff_mod,
)
from .auth import (
    _SESSION_COOKIE,
    AuthConfig,
    current_csrf,
    decode_session_token,
    issue_session,
    require_csrf_and_origin,
    require_session,
    session_uid,
)
from .devicelink import DeviceLinkStore
from .federation.service import Federation
from .routes import actions as actions_routes
from .routes import ai_review as ai_review_routes
from .routes import artifacts as artifacts_routes
from .routes import ask as ask_routes
from .routes import auth as auth_routes
from .routes import automations as automations_routes
from .routes import brand as brand_routes
from .routes import chat as chat_routes
from .routes import clusters as clusters_routes
from .routes import federation as federation_routes
from .routes import federation_library as federation_library_routes
from .routes import federation_rooms as federation_rooms_routes
from .routes import federation_secrets as federation_secrets_routes
from .routes import files as files_routes
from .routes import flows as flows_routes
from .routes import handoff as handoff_routes
from .routes import history as history_routes
from .routes import hooks as hooks_routes
from .routes import hq_authority as hq_authority_routes
from .routes import hq_contacts as hq_contacts_routes
from .routes import hq_dispatches as hq_dispatches_routes
from .routes import hq_initiative as hq_initiative_routes
from .routes import hq_proactive as hq_proactive_routes
from .routes import hq_safeguards as hq_safeguards_routes
from .routes import hq_web as hq_web_routes
from .routes import link as link_routes
from .routes import maintenance as maintenance_routes
from .routes import memory as memory_routes
from .routes import mission_plans as mission_plans_routes
from .routes import mission_shelf as mission_shelf_routes
from .routes import mission_steps as mission_steps_routes
from .routes import missions as missions_routes
from .routes import playbooks as playbooks_routes
from .routes import prompts as prompts_routes
from .routes import public_api as public_api_routes
from .routes import pulse as pulse_routes
from .routes import repos as repos_routes
from .routes import rooms as rooms_routes
from .routes import scrollback as scrollback_routes
from .routes import sessions as sessions_routes
from .routes import shares as shares_routes
from .routes import spa as spa_routes
from .routes import specialists as specialists_routes
from .routes import structured as structured_routes
from .routes import system as system_routes
from .routes import templates as templates_routes
from .routes import terminal as terminal_routes
from .routes import upload as upload_routes
from .routes import usage as usage_routes
from .routes import variables as variables_routes
from .routes import voice as voice_routes
from .routes import webhooks as webhooks_routes
from .routes import workflows as workflows_routes

# Re-export the post-login redirect sanitizer (now owned by routes/auth.py) under its
# historical name here, so tests that call main._safe_next still resolve it (#265).
from .routes.auth import _safe_next as _safe_next

# Re-export the "working" window (now owned by routes/sessions.py) under its historical
# name here, so callers (and tests) that read agent_sessions.main._WORKING_WINDOW_S keep
# resolving the same value (#265).
from .routes.sessions import _WORKING_WINDOW_S as _WORKING_WINDOW_S

log = logging.getLogger("agent_sessions.main")

_HERE = Path(__file__).parent
_TEMPLATES = brand_html.BrandedTemplates(directory=str(_HERE / "templates"))
# Server pages read the brand snapshot as `brand()` (#2551 W0): a call, so a later save is seen.
_TEMPLATES.env.globals["brand"] = brand.current
# …and their language as `page_lang(request)` (#2614): the operator's explicit choice, else the
# visitor's Accept-Language among the shipped languages, else English.
_TEMPLATES.env.globals["page_lang"] = lambda request: i18n.page_language(
    request.headers.get("accept-language")
)
# …and their words as `t(lang, id, **values)` / `t_markup(lang, id, tags)` from the `server`
# catalogs (#2614 L2). `t` is text, escaped by the template; `t_markup` escapes itself and turns
# only the named `<n>` pairs into emphasis, so it is the one marked safe.
_TEMPLATES.env.globals["t"] = lambda lang, msg_id, **values: i18n.t(lang, msg_id, values)
_TEMPLATES.env.globals["t_markup"] = lambda lang, msg_id, tags: markupsafe.Markup(
    i18n.t_markup(lang, msg_id, tuple(tags))
)
_STATIC = _HERE / "static"
#: Requests the roster middleware does not pin (#2413): the two static mounts and the liveness
#: probes, none of which reads engine state. Exact paths and mount prefixes only.
_ROSTER_FREE_PREFIXES = ("/static/", "/assets/")
_ROSTER_FREE_PATHS = frozenset({"/healthz", "/api/auth-check"})


def _roster_free(path: str) -> bool:
    return path in _ROSTER_FREE_PATHS or path.startswith(_ROSTER_FREE_PREFIXES)


# Built React SPA (Vite → web/dist), the only UI. Repo layout: <repo>/web/dist; a
# packaged install overrides via AGENT_SESSIONS_WEB_DIST.
_WEB_DIST = Path(
    os.environ.get("AGENT_SESSIONS_WEB_DIST") or (_HERE.parent.parent / "web" / "dist")
)
# Paths the SPA catch-all must never shadow (handled by their own routes / network-only).
# ``link`` = the device-link QR sign-in routes (#650), server-rendered / JSON, not the SPA.
# ``p`` = the public share viewer (#1404), served by its own route from ``share.html``.
# ``r`` = the reply-link viewer (#1956), served by its own route from ``reply.html``.
_SPA_RESERVED = (
    "api", "ws", "login", "logout", "healthz", "static", "assets", "link", "p", "r", "artifacts",
    "brand",
)  # fmt: skip

# New-session reconcile tunables (#127/#315/#2097). Engines that mint their own id (opencode →
# ``ses_…`` in opencode.db; codex → ``rollout-…uuid.jsonl``; antigravity → ``<uuid>.db``) do not
# write that id until the first message/output, which may be >5 min after launch or after a WS
# reload/reconnect. While the placeholder's ``dtach`` master is alive, one server-owned task per
# physical key keeps polling (backing off after the fast window); when no master is alive (e.g. a
# direct unit-test call), ``_RECONCILE_MAX_POLLS`` bounds the poll loop.
_RECONCILE_INTERVAL_S = 0.5
_RECONCILE_SLOW_INTERVAL_S = 2.0
_RECONCILE_FAST_POLLS = 120
_RECONCILE_MAX_POLLS = 600
_RECONCILE_APPEAR_MARGIN_S = 3.0


async def _reconcile_new_session(
    ws, prov, placeholder: str, cwd: str, snapshot, *, keep_alive: bool = False
) -> str | None:
    """Discover a mint-its-own-id engine's real session id for a placeholder launch, persist
    the alias, converge subscribed viewers (#127 opencode / #315 codex / #2097). Engine-agnostic:
    drives any provider exposing ``reconcile_new_session``.

    ``ws`` may be ``None`` for a HEADLESS launch (#739) or a server-owned task whose viewers
    subscribe through ``placeholder_launch``. When a ``dtach`` master is live for the placeholder
    (or ``keep_alive=True`` during its spawn-appearance window), polling continues past
    ``_RECONCILE_MAX_POLLS`` (backing off to ``_RECONCILE_SLOW_INTERVAL_S`` after
    ``_RECONCILE_FAST_POLLS``) until:
      * exactly one new id → persist ``<engine>:<placeholder> → <engine>:<real>`` via
        ``admission.publish_alias``, remove the launch context file, and send
        ``{"t":"id","sid":"<engine>:<real>"}`` to all subscribed viewers (plus ``ws``).
      * ≥2 new ids (ambiguous) → mark ``reconcile_stopped = True`` in the launch context file
        (retaining ``cwd`` for ``ATTACH`` authorization) and stop without guessing.
      * permanent ``admission.publish_alias`` refusal → mark ``reconcile_stopped = True`` (retaining
        ``cwd``) and stop; transient errors keep the context file and retry while the master lives.
      * confirmed ``dtach`` master exit (``ptybridge.DEAD`` after the spawn-appearance window) →
        remove the launch context file and stop.
    """
    import time

    from . import placeholder_launch, ptybridge, webterm
    from .plugins import admission

    placeholder_key = f"{prov.engine_id}:{placeholder}"
    poll = 0
    seen_alive = False
    appear_deadline = time.monotonic() + webterm.SPAWN_TIMEOUT_S + _RECONCILE_APPEAR_MARGIN_S
    while True:
        if not seen_alive and not keep_alive and poll >= _RECONCILE_MAX_POLLS:
            return None
        interval = (
            _RECONCILE_INTERVAL_S
            if poll < _RECONCILE_FAST_POLLS or _RECONCILE_INTERVAL_S == 0
            else max(_RECONCILE_INTERVAL_S, _RECONCILE_SLOW_INTERVAL_S)
        )
        await asyncio.sleep(interval)
        poll += 1
        if await asyncio.to_thread(placeholder_launch.is_stopped, placeholder_key):
            return None
        try:
            sock = ptybridge.socket_path(prov.engine_id, placeholder)
            master_state = await asyncio.to_thread(ptybridge.probe_master, sock)
        except ptybridge.PtyBridgeError:
            master_state = ptybridge.DEAD
        except Exception:
            master_state = ptybridge.UNKNOWN
        if master_state == ptybridge.ALIVE:
            seen_alive = True
        elif master_state == ptybridge.DEAD:
            if seen_alive:
                await asyncio.to_thread(
                    placeholder_launch.remove_context, prov.engine_id, placeholder
                )
                return None
            if keep_alive and time.monotonic() >= appear_deadline and poll >= _RECONCILE_MAX_POLLS:
                await asyncio.to_thread(
                    placeholder_launch.remove_context, prov.engine_id, placeholder
                )
                return None
        result = await asyncio.to_thread(prov.reconcile_new_session, cwd, snapshot)
        if result is None:
            if (
                not seen_alive
                and poll >= _RECONCILE_MAX_POLLS
                and (not keep_alive or time.monotonic() >= appear_deadline)
            ):
                return None
            continue  # not written yet → keep polling while master lives
        if isinstance(result, list):
            # Ambiguous → keep `cwd` on disk for ATTACH authorization, stop automatic adoption.
            await asyncio.to_thread(placeholder_launch.mark_stopped, prov.engine_id, placeholder)
            return None
        real_key = f"{prov.engine_id}:{result}"
        # Persist the alias FIRST, and ONLY converge viewers if that write succeeds.
        try:
            await asyncio.to_thread(admission.publish_alias, prov, placeholder_key, real_key)
        except admission.Refused as exc:
            if str(exc) == admission.UNAVAILABLE and (seen_alive or poll < _RECONCILE_MAX_POLLS):
                continue  # transient launch-lock unavailability → retry on next tick
            # Permanent identity/ownership refusal → stop adoption, retain `cwd` for ATTACH.
            await asyncio.to_thread(placeholder_launch.mark_stopped, prov.engine_id, placeholder)
            return None
        except Exception:
            if seen_alive and (_RECONCILE_INTERVAL_S > 0 or poll < _RECONCILE_MAX_POLLS):
                continue  # transient storage error while master is live → retry on next tick
            return None  # alias not durable → never converge; keep serving under the placeholder
        await asyncio.to_thread(placeholder_launch.remove_context, prov.engine_id, placeholder)
        engines.invalidate_scan_cache()
        with contextlib.suppress(Exception):
            await asyncio.to_thread(handoff_mod.note_reconciled, placeholder_key, real_key)
        frame = json.dumps({"t": "id", "sid": real_key})
        for viewer in placeholder_launch.subscribers(placeholder_key, extra=ws):
            with contextlib.suppress(Exception):
                await viewer.send_text(frame)
        ai_review_loop.request_review_soon()
        return result


#: The served process's GIL switch interval (see the lifespan, #2435).
GIL_SWITCH_INTERVAL_S = 0.001


def create_app(cfg: AuthConfig | None = None) -> FastAPI:
    cfg = cfg or AuthConfig.from_env()
    # The edition and the brand (#2551 W0), validated and frozen once. An invalid pack raises
    # here, so the service refuses to start and names the field rather than serve a half-brand.
    brand_store.recover()  # an interrupted Settings → Brand save leaves a stray directory (W2)
    brand.init()
    # Shared project memory (#1441): the app itself never carries the memory variables, so no
    # child — a launch, an auth preflight, a provider probe — can inherit a stale or foreign path.
    # A launch is given them explicitly, and only when its project has memory on.
    memory.scrub_process_environment()
    # Nor a secrets capability (#1786): one is minted per launch, never inherited.
    secrets_broker.scrub_process_environment()
    # Nor an HQ report capability (#1882).
    hq_report_broker.scrub_process_environment()
    shelf_broker.scrub_process_environment()
    artifact_broker.scrub_process_environment()

    # One-time prefs migration (#357 Phase 2): union-merge any legacy `overview_excluded`
    # hide list into `projects_hidden` and drop the old key. A pure no-op once migrated
    # (or on a fresh install); best-effort — a bad prefs file must not block startup.
    with contextlib.suppress(Exception):
        prefs.migrate_overview_excluded()

    # One-time prefs migration (#615 Phase 2): seed `default_project_id` from the legacy
    # `default_project` cwd when a project has adopted that folder. `prefs` can't import
    # `projects` (import direction), so the owner resolver is injected here. Leaves the cwd
    # in place — it is still the fallback when the start directory belongs to no project.
    # No-op once migrated / when nothing to migrate; best-effort, like the one above.
    def _owner_id_for_cwd(cwd: str) -> str:
        owner_project = projects.owning_project(cwd, projects.load())
        return owner_project.id if owner_project else ""

    with contextlib.suppress(Exception):
        prefs.migrate_default_project_id(_owner_id_for_cwd)

    # One-time prefs migration (#1671): every non-loopback AI endpoint now needs the operator's
    # acknowledgement, so one configured before that is grandfathered with a `legacy` ack. Best
    # effort here; every outbound path retries it lazily and fails closed if it cannot be written.
    with contextlib.suppress(Exception):
        prefs.migrate_ai_review_egress()

    # Slice 2 of the session-stability foundation (#183): the registry is the
    # process-wide source of truth for every live dtach session. The lifespan
    # context discovers live sessions on startup (so the sidebar's working dot +
    # scrollback resume are accurate even before any browser attaches) and
    # tears the streams down on shutdown.
    # The reload boundary of #853 P3: reconcile the loaded engine roster with the recorded one, so
    # an engine whose manifest was removed RETIRES (its live masters stay attachable) instead of
    # vanishing. Best-effort: a state problem is logged by the pass and must not block startup.
    try:
        engines.registry.apply_retirement()
    except Exception:  # noqa: BLE001 — startup must not fail on it, but it must not be silent
        log.exception("engine retirement pass failed; removed engines are not attachable")

    registry = session_stream.SessionRegistry()

    # In-place saves (#950) hold a kernel write lease, and a lease break is delivered as SIGIO —
    # whose default action terminates the process. A no-op handler (installed here because
    # `signal.signal` only works on the main thread) makes the break observable instead of fatal.
    # Deliberately a handler, not SIG_IGN: an ignored disposition would be inherited by every agent
    # this app execs. If it cannot be installed, the editor reports why and stays read-only.
    from . import fileedit

    fileedit.install_lease_signal_handler()
    # Public share tokens (#1404) are masked in uvicorn's access and error logs. A logger filter
    # survives uvicorn's dictConfig, so installing here (before `uvicorn.run` configures logging)
    # holds; the lifespan installs again for the root handlers that exist by then.
    shares.install_log_redaction()

    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI):
        shares.install_log_redaction()
        from .plugins import manager as plugin_manager

        try:
            await asyncio.to_thread(plugin_manager.recover)
        except Exception:
            # A live worker keeps its ownership; corrupt records are preserved and surfaced by
            # the manager/roster APIs. Neither case is authority to replay installation work.
            log.warning("plugin operation recovery unavailable; no operation was replayed")

        # Cut over both policy scopes before any controller starts. A failed persist disables
        # automation reads for this process while the terminal and read-only surfaces remain up.
        try:
            await asyncio.to_thread(prefs.ensure_automation_policies)
        except Exception:
            log.exception("automation policy cutover failed; both controllers remain disabled")

        # The GIL switch interval (#2435). Every file a request reads releases the GIL for the
        # syscall and waits to take it back; with the app's other threads computing (hundreds of
        # session streams, the event loop), each wait could last a whole interval (5 ms by
        # default). A session-list walk makes thousands of such calls: on the operator's install,
        # with one other busy thread, 11.1 s at 5 ms, 3.9 s at 1 ms. A CPU-bound thread still
        # runs; it only yields sooner, so the I/O-bound request gets its fair share.
        switch_was = sys.getswitchinterval()
        sys.setswitchinterval(GIL_SWITCH_INTERVAL_S)
        # Deploy-hygiene guard (#434): the single-active-viewer take-over model is EXPERIMENTAL
        # and staging-only. It once leaked into the prod env file and made every non-active tab /
        # device blank, so surface it loudly at startup — an operator scanning the journal sees it
        # immediately instead of debugging a "blank terminal" report. No-op (and silent) when the
        # flag is absent/false, which is the default everywhere including all script installs.
        if owner.takeover_enabled():
            log.warning(
                "AGENT_SESSIONS_TAKEOVER is ON (instance=%s) — single-active-viewer take-over is "
                "EXPERIMENTAL / staging-only (#293/#434). Non-active viewers stream read-only. "
                "Unset AGENT_SESSIONS_TAKEOVER in the env file to restore the default behaviour.",
                owner.INSTANCE,
            )
        # Best-effort: a discovery error must not block the app from serving
        # (the existing /api/sessions HTTP path keeps working as fallback).
        with contextlib.suppress(Exception):
            await registry.discover()
        # The equipment boot sweep (#1951 D-P6-3): after discovery (liveness is judged against the
        # re-adopted sessions) and BEFORE every recovery, relaunch and trigger below, each of
        # which proceeds only once it COMPLETED (`grants.ensure_swept` / `wait_until_swept`), so
        # the order holds whatever starts first. Never raises; unknown liveness is revoked.
        with contextlib.suppress(Exception):
            await grants.ensure_swept()
        # Resolve any in-place save a crash left half-done (#950), off the event loop. Every
        # resolution action checks what exists first, and none removes the last name of bytes
        # that were displaced; a store that cannot be opened is reported by the next save.
        with contextlib.suppress(Exception):
            await asyncio.get_running_loop().run_in_executor(None, fileedit.startup_resolve)
        # Settle secret-file blobs an interrupted write left (#1786): a known orphan is retired
        # into redaction and destroyed, an unknown one quarantined. Best-effort, off the loop: a
        # failure leaves the files where they are, and the next file write sweeps again.
        try:
            await asyncio.get_running_loop().run_in_executor(None, template_vars.sweep_secret_files)
        except Exception as e:  # noqa: BLE001 — startup must not fail on it, but must not be silent
            log.warning("secret files: the startup sweep failed (%s)", type(e).__name__)
        # A clone's sign-in file (#2519) is removed when the clone ends. A process that died
        # mid-clone could not do that, and no clone of THIS process is running yet: empty the
        # folder. Best-effort, off the loop; the next authenticated clone sweeps again.
        try:
            from .playbooks import repo_git

            await asyncio.get_running_loop().run_in_executor(
                None, repo_git.sweep_credentials_at_startup
            )
        except Exception as e:  # noqa: BLE001 — startup must not fail on it, but must not be silent
            log.warning("clone sign-in files: the startup sweep failed (%s)", type(e).__name__)
        # HQ's browser (#2909): goes on with a download a restart cut off. Nothing while it is off.
        try:
            from . import hq_web_settings

            await asyncio.get_running_loop().run_in_executor(None, hq_web_settings.resume)
        except Exception as e:  # noqa: BLE001 — startup must not fail on it, but must not be silent
            log.warning("hq browser: the startup check failed (%s)", type(e).__name__)
        # Idle-session reaper (#279): tear down STALE (detached + long-idle) sessions so PTYs/
        # memory/tasks don't accumulate until the app slows. Disabled unless
        # AGENT_SESSIONS_REAP_IDLE_SECONDS > 0; defaults to dry-run (logs candidates, kills
        # nothing). Never reaps an attached or recently-active session.
        reaper_task = asyncio.create_task(reaper.run(registry))
        # The secrets broker (#1786): after `registry.discover()` above, so the startup pass
        # judges liveness against the re-adopted sessions — a live agent keeps its capability
        # across this restart, a dead launch's copies are removed. Then it serves the socket.
        secrets_task = asyncio.create_task(secrets_broker.serve())
        # The HQ report broker (#1882): the same ordering, for the same reason.
        hq_report_task = asyncio.create_task(hq_report_broker.serve())
        # The mission shelf's broker (#1740): mission sessions put results on the shelf through it.
        shelf_task = asyncio.create_task(shelf_broker.serve())
        # The artifacts broker (#1932): sessions with artifacts on publish through it.
        artifacts_task = asyncio.create_task(artifact_broker.serve())
        # Webhooks through the relay (#2221 P1b): a Home Free box tells its agent which webhooks
        # to relay, on startup and daily. Quiet without Home Free.
        webhook_relay_task = asyncio.create_task(webhook_relay.run_loop())
        # Periodic AI session review (#356 Phase 2): same reaper pattern. The task exits
        # immediately under the AGENT_SESSIONS_AI_REVIEW_LOOP=0 kill-switch; otherwise it
        # re-reads the ai_review prefs every sweep, so the Settings enable toggle governs
        # it live without a restart.
        review_task = asyncio.create_task(ai_review_loop.run(registry))
        # Periodic AI auto-sort (#424 Phase 6): same reaper pattern, gated on the
        # `auto_sort` opt-in + the env kill-switch, re-read per sweep.
        autosort_task = asyncio.create_task(autosort_loop.run())
        # HQ's session clustering (#1997): same reaper pattern, gated on the `clusters` prefs and
        # a configured endpoint, re-read per sweep.
        clusters_task = asyncio.create_task(clusters_loop.run())
        # Session lineage (#2325): proves which session started which, off the request path.
        lineage_task = asyncio.create_task(lineage_attribution.run())
        # The session search index (#2373): bounded incremental passes in the background, never
        # on a request path. A search before the first pass falls back to titles and details.
        from . import session_index

        search_index_task = asyncio.create_task(session_index.run())
        # No Pulse scan loop: the session scan was retired (#2179). `GET /api/pulse` builds its
        # cards live, and nothing else read the scan's cache.
        # Periodic Pulse orchestrator pass (#726 Phase 1): same reaper pattern, gated on the
        # `orchestrator.enabled` opt-in + the env kill-switch + change-detection, re-read per
        # sweep. Also performs one startup recovery of any action left mid-delivery by a
        # restart — moved to `indeterminate`, never auto-retried.
        orchestrator_task = asyncio.create_task(orchestrator_loop.run(registry))
        # The follow-through sweep (#885). Registered beside the orchestrator because it acts
        # THROUGH it — same master switch, same verb path — rather than as a second autonomy.
        supervisor_task = asyncio.create_task(mission_supervisor_loop.run(registry))
        # #1994: the retired switches move to their replacements once (the publisher pref → host
        # config, a catalog opt-out → Paused), before any loop reads them. Never fatal.
        await asyncio.to_thread(agent_autoupdate.migrate)
        # Daily in-app auto-update (#538): on unless paused (#1994). Gated per pass on the
        # env-file AGENT_SESSIONS_AUTOUPDATE key, so Pause/Resume apply without a restart.
        update_task = asyncio.create_task(update_loop.run())
        # MCP servers (#2431): a daily "newer version available" read of each installed
        # package's registry. A hint only: it never reviews or installs anything.
        mcp_updates_task = asyncio.create_task(mcp_updates.run())
        # The catalog check, and the unattended agent updates it hands over to (#1994).
        catalog_task = asyncio.create_task(agent_catalog_refresh.run())
        # Feed alerts (#1730, #1994): the publisher's warnings where host config says this install
        # publishes; everyone else hears only that agent updates are paused by a lapsed catalog.
        feed_alerts_task = asyncio.create_task(feed_alerts.run())
        # "Call me back" (#2341 §4): one notice when the session turn a call left settles.
        from . import voice_callbacks

        voice_callbacks_task = asyncio.create_task(voice_callbacks.run())
        # Rooms (#2527): submits a room's stored messages to its bots and posts their answers.
        from . import rooms

        rooms_task = asyncio.create_task(rooms.run())
        # Workflows (#2604): stops a workflow run's session once it is past its time limit.
        from .workflows import install as workflow_install

        workflows_task = asyncio.create_task(workflow_install.run_sweep())
        # This instance's own bots in rooms on paired instances (#2597): pulls what their hosts
        # hand them, runs the turns here, and reports back. Idles with no such bot.
        from . import room_bots

        room_bots_task = asyncio.create_task(room_bots.run(_app.state.federation))
        # Buffer-cap sweeper (#678): enforces the scrollback ring cap OFF the event loop
        # (periodic + kick-coalesced), so the byte pump never probes dtach sockets.
        cap_sweep_task = asyncio.create_task(scrollback.run_cap_sweeper())

        # Reconcile any mission archive OR unarchive a crash left half-applied, THEN prune (#846).
        # Both tear down or restore sessions, which are external effects that cannot be held in a
        # transaction — so the durable per-operation state is re-driven here rather than leaving a
        # mission stuck mid-flight with its agents still running. Idempotent by construction, and
        # bounded-retry rather than one shot: a transient store or provider error at boot would
        # otherwise fence the mission for the life of the process.
        #
        # **Sequenced, not concurrent.** Retention deletes closed missions, and a mission being
        # recovered is closed — run them together and the pruner can delete the very journal the
        # recovery pass is working from, taking the roster that named the agents it was about to
        # reap. The store refuses that either way (retention skips a mission with an operation
        # stamp), but ordering them means the two never even contend.
        #
        # A task, not an await, so a slow store never delays the app from serving.
        async def _mission_maintenance():
            await mission_archive.recover_with_retry()
            # A DISPATCH THAT OUTLIVED ITS PROCESS (#904 review 2). `dispatching` is a promise a
            # running process makes; killed mid-launch it leaves a mission stuck there, possibly
            # beside a live unattended agent nobody owns. FIRST among the mission passes,
            # because it is the one that can still ADOPT a session — retention and the scrub below
            # both act on closed missions, and this pass is what closes them. If the equipment
            # boot sweep is not complete it is DEFERRED (#1951) and the supervisor runs it after
            # the passes below; retention skips a mission with an operation stamp and the store
            # refuses contention, so that order is safe, only later.
            with contextlib.suppress(Exception):
                await mission_dispatch_recover.recover_once()
            # …and the API members of the missions still running (#1900): a worker the restart
            # ended is recorded as ended, its shelf capability and spawn slot released. Never a
            # relaunch: the operator's own message resumes it.
            with contextlib.suppress(Exception):
                await mission_dispatch_recover.rebind_api_members()
            # …and the projection of a late-bound adoption (#989): the store records where such a
            # session's runtime lives in the adopting commit, and the alias that lets everything
            # else find it is published after. A crash between the two is repaired here.
            with contextlib.suppress(Exception):
                await mission_dispatch_recover.repair_projections()
            # Objective production is a durable intent (#883): a crash between a mission's commit
            # and its model call leaves a checklist nobody will ever fill. Boot is the caller
            # that discharges it, exactly as it is for a half-finished archive above.
            with contextlib.suppress(Exception):
                await mission_objectives.recover_pending()
            # A one-agent planning attempt left `pending` from before the upgrade (#967) is
            # settled WITHOUT a model call (#2152): the planner is retired and HQ plans missions.
            # A stored legacy plan stays runnable; a mission without one offers Plan with HQ.
            with contextlib.suppress(Exception):
                await missions.run_admitted(missions.settle_pending_plans)
            # Discharge any scrub a busy reader left owed at the last shutdown. Sensitive text
            # sits on disk until this runs, so boot is the backstop for an obligation the
            # process that created it could not collect.
            with contextlib.suppress(Exception):
                await missions.run_admitted(missions.scrub_if_pending)
            # `instruction` / `brief` are verbatim operator text, so the window is a backstop on
            # how long any of it survives by default. Boot is the whole cadence in Phase 1 — the
            # app restarts on every auto-update — and a periodic pass rides the mission supervisor
            # when that lands (#840 Phase 5).
            try:
                await missions.run_admitted(missions.retention_pass)
            except missions.ScrubFailed as e:
                # The rows are gone; the log could not be truncated because something was reading
                # it. Logged rather than suppressed: the bytes are still on disk until the next
                # scrub, and silently swallowing that is the same "claimed a deletion that did not
                # happen" this pass exists to avoid. The next delete or boot completes it.
                log.warning("mission retention: %s", e)
            except Exception as e:  # noqa: BLE001 — never take the app down over housekeeping
                log.warning("mission retention failed: %s", type(e).__name__)

        # AGENT_SESSIONS_MISSION_MAINTENANCE=0 skips the boot passes (a test whose scripted model
        # replies the objective recovery would otherwise race for, #2152); a no-op task keeps the
        # shutdown list uniform.
        mission_task = asyncio.create_task(
            _mission_maintenance()
            if os.environ.get("AGENT_SESSIONS_MISSION_MAINTENANCE", "1") != "0"
            else asyncio.sleep(0)
        )

        # Per-agent usage (#839): asks each engine what it has spent, on an interval, off the
        # event loop. Env kill-switch AGENT_SESSIONS_USAGE_LOOP=0; nothing else gates it,
        # because reading a quota is not a model call and costs no tokens.
        usage_task = asyncio.create_task(usage_loop.run())
        # Needs-you notifications (#1086 Phase 4): one withdrawable notification per episode, synced
        # from the Ask page's NEEDS YOU read. Env kill-switch AGENT_SESSIONS_NEEDS_YOU_LOOP=0.
        needs_you_task = asyncio.create_task(needs_you_notify.run())
        # HQ's Dispatches (#1837): one line per bundle of notifications, written AFTER the rows and
        # pushes, once. Env kill-switch AGENT_SESSIONS_HQ_DISPATCH_LOOP=0.
        hq_dispatch_task = asyncio.create_task(hq_dispatch.run())
        # Notify routes (#1841): a copy of each bell event to the Commander's own Telegram chat,
        # Matrix DM or mail, marked resolved later. Kill-switch AGENT_SESSIONS_NOTIFY_ROUTES_LOOP=0.
        notify_routes_task = asyncio.create_task(notify_routes.run())
        # HQ from the Commander's messenger (#2739): reads the private chat of a notify route the
        # Commander switched on, and answers there. Kill-switch AGENT_SESSIONS_HQ_INBOUND_LOOP=0.
        hq_inbound_task = asyncio.create_task(hq_inbound.run(_app, registry))
        # Automations (#1201): the scheduler takes its kernel ownership lock before recovering or
        # firing anything. Env kill-switch AGENT_SESSIONS_AUTOMATION_LOOP=0 stops every trigger.
        automation_task = automation_loop.start(registry)
        # Shared project memory (#1441): inbox files → each project's store, every 30 s, for
        # projects with memory on. Env kill-switch AGENT_SESSIONS_MEMORY_LOOP=0.
        memory_task = asyncio.create_task(memory_loop.run())
        memory_index_task = asyncio.create_task(memory_index.run())
        memory_broker_task = asyncio.create_task(memory_broker.serve())
        memory_capture_task = asyncio.create_task(memory_capture.run())
        # Specialist capacity (#1693): reconcile reservations at boot and every minute, releasing
        # only those whose session is proven dead. Env kill-switch AGENT_SESSIONS_SPECIALIST_LOOP=0.
        capacity_task = asyncio.create_task(specialist_capacity.run())
        # Archived sessions are frozen (#2064): a boot pass, then every minute, stops anything still
        # running under an archived session (one archived before this shipped, or a runtime that
        # slipped past). Never on an unreadable state. AGENT_SESSIONS_ARCHIVE_SWEEP_INTERVAL=0 keeps
        # only the boot pass.
        archive_sweep_task = asyncio.create_task(runtime_freeze.run())
        # The opt-in maintenance schedule (#1042): off until the operator consents in Settings →
        # Maintenance; it takes its own ownership lock before recovering or running anything.
        # Env kill-switch AGENT_SESSIONS_PRUNE_LOOP=0.
        prune_task = asyncio.create_task(_app.state.prune_schedule.run())
        # Public-link uploads no turn sent (#2518): dropped after 24 h, or once their link ended.
        from . import public_uploads

        public_uploads_task = asyncio.create_task(public_uploads.run(_app.state.share_store))
        # API sessions answer at launch (#1505): a launch the previous process left `starting`
        # is settled from its worker's own lifecycle and liveness. A drained task, not an await.
        with contextlib.suppress(Exception):
            native_runtime.start_reconciliation()
        # Ask's follower (#1443 Phase 4): deterministic, no model call, no notification.
        ask_follow_task = asyncio.create_task(ask_follow.run(registry))
        # HQ on its own (#2726): the trigger loop of the Commander's standing instructions. It
        # does nothing while the switch is off (the default).
        # Env kill-switch AGENT_SESSIONS_HQ_INITIATIVE_LOOP=0.
        from . import hq_initiative_turns

        initiative_task = asyncio.create_task(
            hq_initiative_turns.Loop(app=_app, registry=registry).run()
        )
        # HQ's tasks (#2103): a turn the last process left queued reads "not started", and a
        # settled answer nobody saw whose bell row was never written gets it now. Once, at start.
        hq_tasks_task = asyncio.create_task(hq_tasks.reconcile())
        # API clients' model lists (#1503): warmed shortly after startup and re-probed before they
        # expire, one probe at a time on `native_models`' own refresher thread, never on the loop.
        # Env kill-switch AGENT_SESSIONS_MODELS_LOOP=0 (lists are then read on demand).
        native_models.start()
        models_task = asyncio.create_task(models_loop.run())
        # Federation (#1246): the dialer that keeps one channel per paired instance. It idles
        # (and creates nothing on disk) on an install that never paired.
        # Env kill-switch AGENT_SESSIONS_FEDERATION_LOOP=0 (inbound channels still work).
        if os.environ.get("AGENT_SESSIONS_FEDERATION_LOOP", "1") != "0":
            _app.state.federation.start()
        try:
            yield
        finally:
            sys.setswitchinterval(switch_was)
            with contextlib.suppress(Exception):
                await _app.state.federation.stop()
            # Automations stop FIRING first, then drain the runs already started (their outcome is
            # recorded honestly, `interrupted` when it cannot be known), while their paths are up.
            with contextlib.suppress(Exception):
                await hooks_routes.drain()
            with contextlib.suppress(Exception):
                await automation_loop.stop()
            # FIRST: a streamed mission turn whose reader has left belongs to no request, so the
            # server's wait for requests in flight does not cover it (#1224). Let it settle while
            # everything it uses is still up.
            with contextlib.suppress(Exception):
                await missions_routes.drain_turns()
            # …and the plan runner's step launches in flight (#1951): each claim is joined to its
            # launch; one cut short is settled by startup recovery, never re-sent.
            with contextlib.suppress(Exception):
                from . import mission_runner

                await mission_runner.drain()
            # A call in progress ends first (#1397): its worker is a child process of this one.
            with contextlib.suppress(Exception):
                await voice_calls.REGISTRY.end_all("server_stopping")
            # HQ on its own (#2726) starts nothing more before Ask's turns drain.
            initiative_task.cancel()
            with contextlib.suppress(BaseException):
                await initiative_task
            # …and Ask's (#1443), for the same reason: a turn whose reader left has no request.
            with contextlib.suppress(Exception):
                await ask_orchestrator.drain_turns()
                await hq_tasks.drain()
            # …and Ask's launches in flight (#1443 Phase 3a): one cut short reads `interrupted`.
            with contextlib.suppress(Exception):
                await ask_proposals.drain()
            # …and HQ's confirmed operations (#1559): one cut short reads `interrupted`.
            with contextlib.suppress(Exception):
                await ask_operations.drain()
            # …and HQ's messages being sent (#1833): one cut short reads `interrupted`, never
            # re-sent.
            with contextlib.suppress(Exception):
                await ask_messages.drain()
            # …and API sessions' background readiness waiters (#1505): cancelled WITHOUT settling.
            # A worker is its own unit and may still come up; the next start reconciles it.
            with contextlib.suppress(Exception):
                await native_runtime.drain_readiness()
            # A model probe in flight is a child process (#1503): stop queueing, and wait for it at
            # most its own deadline plus its kill — it persists nothing, so nothing is lost.
            models_task.cancel()
            with contextlib.suppress(Exception):
                await asyncio.to_thread(native_models.shutdown)
            # The schedule stops starting steps, interrupts its compaction and drains what started
            # (recording the rest `not_started`) before its ownership lock is released (#1042).
            with contextlib.suppress(Exception):
                await _app.state.prune_schedule.shutdown()
            # Interrupt compaction, then drain its actual SQLite worker before its task/runner
            # or launch-admission lock can be released.
            await _app.state.opencode_compaction.shutdown()
            await _app.state.plugin_jobs.shutdown()
            # #2591: an agent's provider sign-in owns a vendor server; end it with the app.
            from . import agent_providers

            with contextlib.suppress(Exception):
                await agent_providers.shutdown()
            for task in (
                reaper_task,
                secrets_task,
                hq_report_task,
                shelf_task,
                artifacts_task,
                webhook_relay_task,
                review_task,
                autosort_task,
                clusters_task,
                lineage_task,
                search_index_task,
                orchestrator_task,
                supervisor_task,
                update_task,
                mcp_updates_task,
                catalog_task,
                feed_alerts_task,
                voice_callbacks_task,
                rooms_task,
                workflows_task,
                room_bots_task,
                cap_sweep_task,
                mission_task,
                usage_task,
                needs_you_task,
                hq_dispatch_task,
                notify_routes_task,
                hq_inbound_task,
                automation_task,
                memory_task,
                memory_index_task,
                memory_broker_task,
                memory_capture_task,
                capacity_task,
                archive_sweep_task,
                prune_task,
                public_uploads_task,
                ask_follow_task,
                hq_tasks_task,
                models_task,
            ):
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
            with contextlib.suppress(Exception):
                from . import placeholder_launch

                await placeholder_launch.shutdown()
            with contextlib.suppress(Exception):
                await registry.stop_all()

    app = FastAPI(
        title="agent-sessions",
        openapi_url=None,
        docs_url=None,
        redoc_url=None,
        lifespan=lifespan,
    )
    app.state.session_registry = registry
    # API error details in the reader's language (#2614 L2): `api_errors.api_error(...)`.
    api_errors.register(app)
    # Consent lines and workflow blocks in the reader's language (#2614 L2 H): `view_text`.
    # …and the Library's refusals sent in a JSON body (#2614 L2 F): `error_text`.
    view_text.register(
        app,
        (
            "/api/automations",
            "/api/workflows",
            "/api/webhooks",
            "/api/maintenance",
            "/api/missions",
            "/api/pulse",
            "/api/template-variables",
            "/api/variables",
            "/api/variable-collections",
            "/api/specialists",
            "/api/mission-plans",
            "/api/mcp",
            "/api/plugins",
            "/api/agents",
            "/api/agent-accounts",
            "/api/engines",
            "/api/federation",
            "/api/rooms",
            "/api/share",
            "/api/shares",
            "/api/reply-shares",
            "/api/artifacts",
            "/api/repos",
        ),
    )

    @app.middleware("http")
    async def capture_engine_roster(request: Request, call_next):
        # Context propagates into the route's worker threads. A WebSocket is deliberately not
        # pinned for its lifetime: ATTACH retains its provider, while new work rechecks admission.
        # Static files and the two liveness probes read no engine state (#2413): no roster pin.
        if _roster_free(request.url.path):
            return await call_next(request)
        with engines.registry.snapshot_scope(fresh=True):
            return await call_next(request)

    if _STATIC.is_dir():
        app.mount("/static", StaticFiles(directory=str(_STATIC)), name="static")
    if (_WEB_DIST / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=str(_WEB_DIST / "assets")), name="assets")

    _logged_in = require_session(cfg)
    _csrf_guard = require_csrf_and_origin(cfg)

    # Runtime credential state: AuthConfig is frozen, but the admin password and the
    # first-run "must change password" flag change at runtime (forced first-login change /
    # the change endpoint). Login + the change flow (routes/auth.py) read/update these live
    # values by reference; the new hash is also persisted to the env file so it survives a
    # restart. ``_must_change`` is also read by the gate middleware below, the ws handler,
    # and /api/config — so it stays owned here and is passed to every consumer.
    _pw = {"hash": cfg.password_hash}
    # A messenger turn's per-turn identity and the consent it is bound to (#2739): the live hash.
    hq_identity.bind(cfg, _pw)
    _must_change = {
        # No password to change in `none` mode — the forced-change gate is always off.
        "v": cfg.auth_mode != "none"
        and os.environ.get("AGENT_SESSIONS_FORCE_PASSWORD_CHANGE", "")
        in {
            "1",
            "true",
            "yes",
        }
    }

    # Force the first-login password change "before anything else": while the flag is
    # set, a logged-in request to anything outside this allowlist is blocked — API/ws get
    # 403, page navigations are redirected to /change-password. (Unauthenticated requests
    # fall through to normal auth handling; ws is gated in its own handler.)
    _CHANGE_ALLOW = {
        "/change-password",
        "/api/password",
        "/api/config",
        "/api/auth-check",
        "/login",
        "/logout",
        "/healthz",
    }

    # `none` auth-mode (#13 / #32 Phase 3): no login at all. Before any route runs,
    # ensure every request carries a valid admin session cookie — auto-issue one when
    # absent so require_session / require_csrf_and_origin / current_csrf all behave as
    # if the single admin had logged in. We mint the signed cookie value, splice it
    # into the *request* cookies (so downstream deps decode a session this turn) and
    # set it on the *response* (so the browser keeps it). CSRF + Origin stay enforced:
    # they guard against cross-site requests, which matters even without auth.
    #
    # ONE stable session per app instance (#673): the SPA's boot wave is parallel and
    # cookie-less, and minting per request handed every response a DIFFERENT cookie —
    # each with its own embedded csrf. The browser / Home Free tunnel jar keeps whichever
    # Set-Cookie landed last (in practice /api/sessions, the slowest call), while the SPA
    # caches /api/config's csrf, so every mutation failed 403 "bad csrf" through the
    # relay. The token is cached on app state and every cookie-less request gets the SAME
    # cookie; the validate/mint/publish path is lock-serialized with a double-check so a
    # concurrent first wave can never mint twice, and an expired/invalid cached token
    # rotates under the same lock. A rotation RE-SIGNS the cookie but PINS the previous
    # csrf (Hermes on PR #674): the SPA caches /api/config's csrf once, so a rotated csrf
    # would re-create the 403s at every session_ttl expiry — the csrf is stable for the
    # app instance's lifetime instead. Per-PROCESS by design: the CLI and the systemd unit
    # run exactly one uvicorn worker — a multi-worker deployment would need a
    # process-independent stable-session design before relying on this.
    app.state.none_session = {"token": "", "set_cookie": "", "csrf": ""}
    app.state.none_mint_lock = asyncio.Lock()

    @app.middleware("http")
    async def _none_mode_autosession(request: Request, call_next):
        if cfg.auth_mode != "none":
            return await call_next(request)
        if session_uid(cfg, request) is None:
            cached = app.state.none_session
            if decode_session_token(cfg, cached["token"]) is None:
                async with app.state.none_mint_lock:
                    if decode_session_token(cfg, cached["token"]) is None:  # double-check
                        stub = Response()
                        cached["csrf"] = issue_session(cfg, stub, csrf=cached["csrf"] or None)
                        sc = stub.headers.get("set-cookie", "")
                        cached["token"] = sc.split(";", 1)[0].split("=", 1)[1] if "=" in sc else ""
                        cached["set_cookie"] = sc
            token, set_cookie = cached["token"], cached["set_cookie"]
            # Splice the cached cookie into this request so the route's session deps
            # see a valid session on this very turn.
            existing = request.headers.get("cookie", "")
            new_cookie = (
                f"{existing}; {_SESSION_COOKIE}={token}"
                if existing
                else (f"{_SESSION_COOKIE}={token}")
            )
            headers = [(k, v) for (k, v) in request.scope["headers"] if k.lower() != b"cookie"]
            headers.append((b"cookie", new_cookie.encode("latin-1")))
            request.scope["headers"] = headers
            # Drop Starlette's cached header/cookie parse so downstream deps re-read the
            # spliced cookie from the mutated scope.
            for attr in ("_headers", "_cookies"):
                if hasattr(request, attr):
                    delattr(request, attr)
            response = await call_next(request)
            response.headers.append("set-cookie", set_cookie)
            return response
        return await call_next(request)

    @app.middleware("http")
    async def _force_change_gate(request: Request, call_next):
        if _must_change["v"] and session_uid(cfg, request) is not None:
            path = request.url.path
            if path not in _CHANGE_ALLOW and not path.startswith(
                ("/static/", "/assets/", "/brand/")
            ):
                if path.startswith(("/api/", "/ws/")):
                    return JSONResponse({"detail": "password change required"}, status_code=403)
                return RedirectResponse("/change-password", status_code=303)
        return await call_next(request)

    # Browser containment headers (#612 P1). Registered LAST → outermost, so it stamps EVERY
    # response, including the gate's redirect/403 above. CSP resolved once (reads the built
    # index for the inline theme-init hash); ``setdefault`` lets a route override its own. WS
    # upgrades run in the websocket scope, not here, so the terminal socket is untouched.
    _headers = security_headers.base_headers(_WEB_DIST)

    # Public share surface (#1404): the token is in the `/p/<token>` path, so a same-origin
    # Referer would carry it, and nothing on either prefix may sit in a cache. Registered BEFORE
    # the containment middleware below (so inner): it assigns, and the outer `setdefault` keeps it.
    @app.middleware("http")
    async def _public_share_headers(request: Request, call_next):
        response = await call_next(request)
        if request.url.path.startswith(shares_routes.PUBLIC_PREFIXES):
            response.headers["Referrer-Policy"] = "no-referrer"
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.middleware("http")
    async def _containment_headers(request: Request, call_next):
        response = await call_next(request)
        for key, value in _headers.items():
            response.headers.setdefault(key, value)
        if security_headers.is_https(
            forwarded_proto=request.headers.get("x-forwarded-proto"),
            scheme=request.url.scheme,
        ):
            response.headers.setdefault("Strict-Transport-Security", security_headers.HSTS)
        return response

    # Route groups register in the order FastAPI must match them (registration order is
    # significant; the SPA catch-all MUST be last). All live in routes/ (agent-sessions#265).

    # Info/settings routes (healthz, auth-check, version, engines, system, update
    # check/apply, config, prefs).
    system_routes.register(
        app,
        cfg=cfg,
        logged_in=_logged_in,
        csrf_guard=_csrf_guard,
        must_change=_must_change,
    )

    # Account/auth routes (password change, 2FA, login/logout). ``_pw`` / ``_must_change``
    # are passed by reference so the change flow mutates the same live state the middleware
    # and /api/config read.
    auth_routes.register(
        app,
        cfg=cfg,
        logged_in=_logged_in,
        csrf_guard=_csrf_guard,
        templates=_TEMPLATES,
        pw=_pw,
        must_change=_must_change,
    )

    # QR cross-device sign-in (#650): a signed-in phone authorizes a new client. The
    # in-process challenge store is the source of truth (the session cookie is HttpOnly and
    # can't be encoded in a QR). No login in `none` mode → the routes 404 there. The session
    # a new client is granted is ordinary, so the forced-change gate above still applies to it.
    link_routes.register(app, cfg=cfg, store=DeviceLinkStore(), templates=_TEMPLATES)

    # Session-data routes (list/search + facets, projects, rename, favorite/unfavorite,
    # archive/unarchive, archive-older) live in routes/sessions.py; scrollback stats/clear in
    # routes/scrollback.py. Both register here, before the ws handler + SPA catch-all.
    sessions_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard, registry=registry)
    scrollback_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Settings → Maintenance (#993): cache prune + bulk mission archival. Registered BEFORE
    # missions_routes so `/api/missions/archive-older` is matched ahead of `/api/missions/{id}`.
    maintenance_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Settings → Brand (#2551 W2).
    brand_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    hq_contacts_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)

    # Paged transcript history for scroll-up lazy-load (#348 Phase 3). GET-only (no CSRF
    # surface); additive — the ws attach payload + delta-resume contract are untouched.
    history_routes.register(app, logged_in=_logged_in)
    # AI session review (#356 Phase 1): model-list proxy + manual review + exclude toggle.
    ai_review_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # API agents (#1209): conversations BattleLab holds itself, and each agent's endpoint.
    chat_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Structured clients (#1278): the transport-neutral facade, incl. contained native workers.
    structured_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Prompt catalog (#824): the one read/write surface for every AI system prompt.
    prompts_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Cross-engine handoff (#597): prepare (seed preview + handle) / commit (mint + bind).
    handoff_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Pulse — recent-work overview (#441 Phase 2): cached overview + manual scan. Needs the
    # registry for the live "in flight" overlay; the shared /api/ai/activity is in system.py.
    pulse_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard, registry=registry)
    # Ask's durable conversations (#1443): the sidebar's turns, owned by the server.
    ask_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard, registry=registry)
    # HQ's Dispatches (#1837): the lines HQ wrote about notifications, read only.
    hq_dispatches_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    hq_authority_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # HQ's backstops (#2740): Stop, the runaway pause and the Ask me before list. Every write
    # refuses HQ's own in-process calls.
    hq_safeguards_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # HQ on its own (#2726): standing instructions, the switch and its Authority row. Its consent
    # is bound to the live password hash through `hq_identity` (I7): a change voids it.
    hq_initiative_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # HQ looks for ways to help (#2738): its switch and settings (its turns start in the loop).
    hq_proactive_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    hq_web_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    clusters_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Calling HQ (#1397): speech endpoints, the call admission and the call socket. A call is an
    # HQ conversation spoken aloud, so it gets the same registry snapshot HQ turns get.
    voice_routes.register(
        app,
        cfg=cfg,
        logged_in=_logged_in,
        csrf_guard=_csrf_guard,
        must_change=_must_change,
        registry=registry,
    )
    # MISSION CONTROL (#846, Phase 1 of #840): the mission record — list/get/create/adopt/detach/
    # state/archive/objectives. No new decision endpoint; approve/reject stay on the pulse routes.
    missions_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard, registry=registry)
    # The mission shelf (#1740): manifest, verdict and the mission-bound read path.
    mission_shelf_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Artifacts (#1932): the operator API and the sandboxed hosting routes.
    artifacts_routes.register(
        app, cfg=cfg, logged_in=_logged_in, csrf_guard=_csrf_guard, web_dist=_WEB_DIST
    )
    # Shared artifact repositories (#2347 P1): the operator API, the same login + CSRF + Origin.
    repos_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    rooms_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Automations (#1201): same auth surface as missions; Run now dispatches with this registry.
    automations_routes.register(
        app, logged_in=_logged_in, csrf_guard=_csrf_guard, registry=registry
    )
    # Library → Actions (#2248 P1): the action gallery, read-only, same login as automations.
    actions_routes.register(app, logged_in=_logged_in)
    flows_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Workflows (#2604): one-step setup over the automation, project and folder stores.
    workflows_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard, registry=registry)
    # The webhook addresses (#2221): NO cookie, CSRF or Origin — each delivery authenticates
    # itself by the delivery's HMAC signature and answers one uniform 404 otherwise.
    hooks_routes.register(app, registry=registry)
    # The webhook list (#2221): same auth surface as the rest of the Library.
    webhooks_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # The specialist pool (#1693, #1613 P3): same auth surface; grades derived at read.
    specialists_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Federation (#1246): the operator's pairing API, and `WS /ws/fed`, which authenticates
    # another instance by the Noise handshake inside it and takes no cookie at all.
    app.state.federation = Federation(origin=cfg.origin)
    # An agent's repository tools (#2347 P4) reach peers' repositories through this service.
    artifact_broker.set_federation(app.state.federation)
    federation_routes.register(
        app, federation=app.state.federation, logged_in=_logged_in, csrf_guard=_csrf_guard
    )
    # Secrets shared with or by a paired instance (#2500 P1): the owner's grants and the
    # receiver's bindings.
    federation_secrets_routes.register(
        app, federation=app.state.federation, logged_in=_logged_in, csrf_guard=_csrf_guard
    )
    # Library items shared with a peer (#2128): the operator's side of library grants and mirrors.
    federation_library_routes.register(
        app, federation=app.state.federation, logged_in=_logged_in, csrf_guard=_csrf_guard
    )
    # Rooms a paired instance invited this one into (#2594): the receiving side.
    federation_rooms_routes.register(
        app, federation=app.state.federation, logged_in=_logged_in, csrf_guard=_csrf_guard
    )
    mission_plans_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    mission_steps_routes.register(
        app, logged_in=_logged_in, csrf_guard=_csrf_guard, registry=registry
    )

    from .routes import plugins as plugin_routes

    plugin_routes.register(
        app, logged_in=_logged_in, csrf_guard=_csrf_guard, cfg=cfg, must_change=_must_change
    )

    from .routes import agent_accounts as agent_account_routes

    agent_account_routes.register(
        app, logged_in=_logged_in, csrf_guard=_csrf_guard, cfg=cfg, must_change=_must_change
    )

    from .routes import agent_providers as agent_provider_routes

    agent_provider_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)

    # Web-terminal websocket (``/ws/term/{sid}``). ``_must_change`` gates new sessions;
    # ``_reconcile_new_session`` is passed in (it + its tunables stay module-level for tests).
    terminal_routes.register(
        app,
        cfg=cfg,
        registry=registry,
        must_change=_must_change,
        reconcile_new_session=lambda *a, **kw: _reconcile_new_session(*a, **kw),
    )

    # Upload route (save a pasted/dropped file to the shared uploads dir). Registered
    # before the SPA catch-all.
    upload_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # The operator's avatar (#1931): shown beside their messages and to API-link visitors.
    from .routes import profile as profile_routes

    profile_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Instruction templates (#905 P1): its own store off /api/config, images via /api/uploads.
    templates_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    variables_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Project MCP servers (#2163): the Library's registry, per-project enablement and checks.
    from .routes import mcp as mcp_routes

    mcp_routes.register(
        app,
        logged_in=_logged_in,
        csrf_guard=_csrf_guard,
        session_of=lambda request: current_csrf(cfg, request),
    )
    # HQ connectors (#1750): add, configure, test, enable and remove — never a token in a reply.
    from .routes import connectors as connectors_routes

    connectors_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Shared project memory (#1441): the Memory page's reads, toggle, edits, clear and export.
    memory_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)
    # Playbooks (#1191): the gallery across sources + versioned authoring of `local` playbooks.
    playbooks_routes.register(
        app, logged_in=_logged_in, csrf_guard=_csrf_guard, signing_key=cfg.secret_key
    )

    from .routes import gallery as gallery_routes

    gallery_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)

    # Outside skill libraries (#2849): reviewed public sources, read and imported as local copies.
    from .routes import skill_sources as skill_source_routes

    skill_source_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)

    # Share bundles (#1714): export a selection to one file; import through a bound preview.
    from .routes import share_bundles as share_bundle_routes

    share_bundle_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)

    # File panel (#783/#784): bounded directory listing, file read, git status/diff/branches — and
    # since #807 the upload routes and since #806 the git WRITE routes, all POST and therefore
    # CSRF-guarded. Containment lives in files.py, filewrite.py and gitpanel.discover_repo; all
    # three are security boundaries.
    files_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)

    # Per-agent usage + budgets (#839): the read is cheap and always available; probing the
    # agents is behind the explicit POST.
    usage_routes.register(app, logged_in=_logged_in, csrf_guard=_csrf_guard)

    # Public share links (#1404 P1): operator create/list/revoke, the `/p/<token>` viewer and the
    # unlock that mints the share cookie. Off (404) in `none` auth mode.
    shares_routes.register(
        app, cfg=cfg, logged_in=_logged_in, csrf_guard=_csrf_guard, web_dist=_WEB_DIST
    )
    # Reply links (#1956): one finished reply of an API session, sealed, read only.
    from .routes import reply_shares as reply_share_routes

    reply_share_routes.register(
        app, cfg=cfg, logged_in=_logged_in, csrf_guard=_csrf_guard, web_dist=_WEB_DIST
    )
    # …and what an API-session link shows and accepts (#1404 P2): the redacted projection, the
    # fenced send path, visitor images.
    public_api_routes.register(
        app, store=app.state.share_store, require_share=app.state.require_share
    )
    # …and a room's link (#2527 P5): the visitor reads the room and, on a `send` link, writes.
    from .routes import public_rooms as public_room_routes

    public_room_routes.register(
        app, store=app.state.share_store, require_share=app.state.require_share
    )
    # …and a call on a `send` link that allows one (#2518 P3): the visitor speaks turns into it.
    from .routes import public_voice as public_voice_routes

    public_voice_routes.register(
        app, cfg=cfg, store=app.state.share_store, require_share=app.state.require_share
    )

    # SPA shell + history fallback. The ``/{spa_path}`` catch-all is registered LAST so it
    # never shadows the API/ws/auth routes above. ``_WEB_DIST`` / ``_SPA_RESERVED`` stay
    # defined here so tests can monkeypatch ``main._WEB_DIST`` before create_app runs.
    brand_html.register(app)  # #2551 W1: the brand's public files, before the SPA fallback
    spa_routes.register(app, web_dist=_WEB_DIST, spa_reserved=_SPA_RESERVED)

    # Added LAST, so it is the outermost layer (#2518): a public upload's body crosses every
    # `@app.middleware` layer in ~1 MiB pieces, not one task group per socket read per layer.
    app.add_middleware(public_api_routes.CoalescedUploadBody)

    return app


app = (
    create_app()
    if (
        "AGENT_SESSIONS_USERNAME" in os.environ
        or os.environ.get("AGENT_SESSIONS_AUTH_MODE") == "none"
    )
    else None
)
