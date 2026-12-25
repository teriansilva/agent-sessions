"""Info/settings routes (agent-sessions#265): healthz, auth-check, version, engines,
system, update check/apply, config, prefs. Moved verbatim from ``main.create_app``.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import socket
from functools import partial

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from .. import (
    aitasks,
    analytics,
    artifact_relay,
    brand,
    brand_html,
    changelog_feed,
    engines,
    handoff,
    i18n,
    mission_directions,
    mission_forge,
    missions,
    model_choice,
    model_grades,
    perfstats,
    prefs,
    profile_avatar,
    project_dirs,
    ptybridge,
    resource_limits,
    resource_usage,
    scancache,
    scopedspawn,
    session_capacity,
    session_input,
    sysinfo,
    telemetry,
    twofactor,
    update,
)
from ..auth import AuthConfig, current_csrf, session_uid
from ..desktop import is_desktop
from ..plugins import kinds
from ..version import get_version
from . import remote_access


def _model_select(m, added: list[str]) -> dict:
    """The launch-model block of an engine row (#1189), from THE resolver's own view."""
    return {
        "supported": model_choice.takes_model(m),
        "on_resume": bool(m.launch is not None and m.launch.model and m.launch.model.on_resume),
        "configured_elsewhere": m.models_configured_elsewhere,
        "offered": model_choice.offered(m, added),
    }


def _dtach_master_sock(parts: list[bytes]) -> str | None:
    """The socket path iff ``parts`` is a real ``dtach -c <sock> …`` master cmdline.

    Strict on purpose (Hermes #354): argv[0]'s basename must be the configured dtach
    binary's, and the socket must be the argument immediately after ``-c`` — dtach's
    own argv contract. Anything looser maps unrelated processes that merely carry a
    ``-c`` flag and a ``*.sock`` argument (e.g. ``python -c … foo.sock``) as masters,
    and the operator view would report a wrong pid/scope/footprint for the session.
    """
    if not parts or not parts[0]:
        return None
    want = os.path.basename(ptybridge.DTACH_BIN).encode()
    if os.path.basename(parts[0]) != want:
        return None
    try:
        i = parts.index(b"-c")
    except ValueError:
        return None
    if i + 1 >= len(parts) or not parts[i + 1].endswith(b".sock"):
        return None
    try:
        return parts[i + 1].decode()
    except UnicodeDecodeError:
        return None


def _preflight_prefs(payload: dict) -> None:
    """Validate EVERY key in a /api/prefs payload BEFORE any of them is written.

    Without this the handler validates and writes key by key, so a request whose *second* key
    is invalid returns 422 having already persisted the first — the caller is told the write
    failed while half of it survived. Demonstrated on `{"theme": "light", "accent": "BAD"}`,
    both of which long predate the terminal text size (#859); the flaw is the endpoint's shape,
    not any one key's, so it is fixed here for all of them rather than for the newest one.

    Checks run in the same order as the writes below, so the `detail` a mixed-invalid payload
    reports is unchanged. The per-key checks in the handler are deliberately left in place as
    defence in depth: this pass and those writes are edited by different people at different
    times, and a key added to one but not the other must still fail closed.
    """

    def bad(detail: str) -> HTTPException:
        return HTTPException(status_code=422, detail=detail)

    # Session defaults can be refused LATE — the cap is re-checked under the prefs lock (#1407) —
    # so they are saved on their own: a lock-held refusal then leaves nothing else half-written.
    ad = payload.get("agent_defaults")
    if isinstance(ad, dict) and "session_defaults" in ad and (len(payload) != 1 or len(ad) != 1):
        raise bad("save session defaults separately from other preferences")
    if "theme" in payload and payload["theme"] not in prefs.THEMES:
        raise bad("unknown theme")
    if "ui_language" in payload and not i18n.is_choice(payload["ui_language"]):
        raise bad("unknown ui_language")
    if "ui_language_effective" in payload and not i18n.is_shipped(payload["ui_language_effective"]):
        raise bad("unknown ui_language_effective")
    if "agent_defaults" in payload:
        err = prefs.validate_agent_defaults_patch(payload["agent_defaults"])
        if err is not None:
            raise bad(err)
    if "accent" in payload and not prefs.is_valid_accent(payload["accent"]):
        raise bad("invalid accent")
    if "term_font_size" in payload and not prefs.is_valid_term_font_size(payload["term_font_size"]):
        raise bad("invalid term_font_size")
    if "term_font_family" in payload and not prefs.is_valid_term_font_family(
        payload["term_font_family"]
    ):
        raise bad("invalid term_font_family")
    if "term_scheme" in payload and payload["term_scheme"] not in prefs.TERM_SCHEMES:
        raise bad("unknown term_scheme")
    if "api_look" in payload and not prefs.is_valid_api_look(payload["api_look"]):
        raise bad("invalid api_look")
    if "compose_default" in payload and payload["compose_default"] not in prefs.COMPOSE_DEFAULTS:
        raise bad("unknown compose_default")
    if (
        "session_list_order" in payload
        and payload["session_list_order"] not in prefs.SESSION_LIST_ORDERS
    ):
        raise bad("unknown session_list_order")
    if "projects_mode" in payload and payload["projects_mode"] not in prefs.PROJECT_MODES:
        raise bad("unknown projects_mode")
    # Grades can be refused LATE (the size caps are re-checked on the merged map under the prefs
    # lock), so they are saved on their own: that refusal then leaves nothing else half-written.
    if "pool_max_instances" in payload or "pool_reserved_automations" in payload:
        from .. import specialist_capacity

        limit = payload.get("pool_max_instances")
        if limit is not None:
            err = specialist_capacity.validate_max_instances(limit)
            if err is not None:
                raise bad(err)
        if "pool_reserved_automations" in payload:
            # Against the pool limit as it will be after this save (#2422).
            err = specialist_capacity.validate_reserved(
                payload["pool_reserved_automations"],
                limit if limit is not None else specialist_capacity.max_instances(),
            )
            if err is not None:
                raise bad(err)
    if "model_grades" in payload and len(payload) != 1:
        raise bad("save model grades separately from other preferences")
    if "model_grades" in payload:
        err = model_grades.validate_patch(payload["model_grades"])
        if err is not None:
            raise bad(err)
    if "hq_contact" in payload and not _known_hq_contact(payload["hq_contact"]):
        raise bad("unknown hq_contact")
    if "orchestrator" in payload:
        # The legacy combined orchestrator write was retired (#2179). Autonomy is written per
        # scope through `PATCH /api/automation/{scope}`, which checks the policy's revision.
        # Refused in the preflight, so a mixed payload persists nothing.
        raise bad(
            "orchestrator settings are saved with PATCH /api/automation/{scope}, "
            "and its prompt with PATCH /api/prompts/orchestrator_pass"
        )
    if "mission_playbooks" in payload:
        # Checklists were removed completely (#1653). Refused in the preflight, so a mixed payload
        # persists nothing; the block already in `prefs.json` stays there, unread.
        raise bad("checklists were removed; missions get their objectives from the instruction")
    for key in ("default_project", "default_project_id"):
        if key in payload and not isinstance(payload[key], str):
            raise bad(f"{key} must be a string")
    for key in (
        "overview_expanded",
        "projects_hidden",
        "projects_included",
        "project_roots",
        "folder_exclusions",
    ):
        if key in payload:
            v = payload[key]
            if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
                raise bad(f"{key} must be a list of strings")
    for key, validator in (
        ("ai_review", prefs.validate_ai_review_patch),
        ("forge", prefs.validate_forge_patch),
        ("mission_checks", mission_forge.validate_pick_patch),
        ("auto_sort", prefs.validate_auto_sort_patch),
        ("pulse", prefs.validate_pulse_patch),
        ("session_review", prefs.validate_session_review_patch),
        ("clusters", prefs.validate_clusters_patch),
    ):
        if key in payload:
            err = validator(payload[key])
            if err is not None:
                raise bad(err)
    # The key-origin policy (#956), checked up front too so a multi-block patch fails before
    # ANY block is written. `set_ai_review` re-checks inside its lock; that one is authoritative.
    if "ai_review" in payload:
        # The whole write rule (#1657): key origin, the provider's URL, and the egress gate.
        try:
            prefs.apply_ai_review_patch(prefs.get_ai_review(), payload["ai_review"])
        except prefs.KeyOriginError as e:
            raise bad(str(e)) from None
    if "project_names" in payload:
        v = payload["project_names"]
        if not isinstance(v, dict) or not all(
            isinstance(k, str) and isinstance(val, str) for k, val in v.items()
        ):
            raise bad("project_names must be an object of string→string")
    if "onboarded" in payload and not isinstance(payload["onboarded"], bool):
        raise bad("onboarded must be a boolean")
    if "analytics_consent" in payload and not isinstance(payload["analytics_consent"], bool):
        raise bad("analytics_consent must be a boolean")
    if "brand_wizard_seen" in payload and payload["brand_wizard_seen"] is not True:
        raise bad("brand_wizard_seen must be true")
    if "hq_reports" in payload and not isinstance(payload["hq_reports"], bool):
        raise bad("hq_reports must be a boolean")
    if "hq_route" in payload:
        try:
            prefs.validate_hq_route_patch(payload["hq_route"])
        except ValueError as e:
            raise bad(str(e)) from None
    if "hq_models" in payload:
        try:
            prefs.validate_hq_models_patch(payload["hq_models"])
        except ValueError as e:
            raise bad(str(e)) from None
    if "operator_name" in payload:
        v = payload["operator_name"]
        if not (v is None or v == "" or prefs.clean_operator_name(v) is not None):
            raise bad(
                "operator_name must be 1–40 printable characters (no control or invisible "
                "characters)"
            )
    if "whats_new_seen" in payload:
        if prefs.release_tuple(payload["whats_new_seen"]) is None:
            raise bad("whats_new_seen must be a release version like 0.20.0")
        _require_onboarded_for_whats_new(payload)


def _known_hq_contact(value: object) -> bool:
    """A contact in the roster now (#2634: a brand's own contacts included), random or off."""
    from .. import hq_contacts

    return isinstance(value, str) and value in hq_contacts.pref_values()


def _require_onboarded_for_whats_new(payload: dict) -> None:
    """Dismissed release notes must never be what marks setup done (#971).

    `/api/config` INFERS onboarding from whether prefs.json holds anything at all, so the first key
    written into an empty file ends the wizard. `whats_new_seen` is therefore only stored beside an
    explicit `onboarded: true` — already stored, or set in this same request. The SPA only shows
    the dialog once onboarding resolves true and always sends both keys, so for it this changes
    nothing; it is the fence for every other caller."""
    effective = payload["onboarded"] if "onboarded" in payload else prefs.get_onboarded()
    if effective is not True:
        raise HTTPException(
            status_code=409,
            detail="whats_new_seen needs onboarded=true — send it in the same request",
        )


def register(
    app: FastAPI,
    *,
    cfg: AuthConfig,
    logged_in,
    csrf_guard,
    must_change: dict,
) -> None:
    remote_access.register(app, logged_in, csrf_guard)

    @app.get("/healthz")
    async def healthz() -> dict:
        return {"ok": True}

    @app.get("/api/auth-check")
    async def auth_check(request: Request) -> Response:
        # nginx `auth_request` only cares about the status code. In `none` mode there
        # is no login → always 204. In single-user mode, 204 with a valid cookie, else 401.
        if cfg.auth_mode == "none":
            return Response(status_code=204)
        if session_uid(cfg, request) is None:
            raise HTTPException(status_code=401, detail="no session")
        return Response(status_code=204)

    @app.get("/api/version")
    async def app_version(_: str = Depends(logged_in)) -> JSONResponse:
        # Runtime version for the dashboard + the self-update flow (#65). Authed.
        return JSONResponse({"version": get_version()})

    @app.get("/api/engines")
    async def list_engines(_: str = Depends(logged_in)) -> JSONResponse:
        # The roster the SPA renders from (#853 P3): every engine the app knows, in display
        # order, with what its manifest declares and what this host can do with it. Nothing
        # client-side keeps its own copy of any of this. Authed; GET, so no CSRF.
        def row(p: engines.EngineProvider, added: dict[str, list[str]]) -> dict:
            # What a launch would exec (#853 P2) — the launcher's own answer, not a PATH probe.
            bin_path = engines.launchable_bin(p)
            # The launcher's own answer (#853 P2) — for a `chat` engine (#1209), "its endpoint is
            # configured", since it runs no binary. `present` follows the same rule for it.
            can_start = engines.registry.can_start(p)
            present = bin_path is not None or (p.manifest.runtime == "chat" and can_start)
            # A native API client (#1311) runs its source's binary through a contained worker:
            # it is "present" when that worker could start, and otherwise says why.
            api_reason = None
            if p.manifest.runtime == "api":
                api_reason = None if can_start else engines.registry.api_unavailable_reason(p)
                present = can_start
            # Handoff-target capability (#597): the ONE source both the modal's engine tiles and
            # the server-side prepare rejection consume, so a disabled tile can never disagree
            # with what the server would accept. `seed_reason` is the user-facing why-not.
            can_seed, seed_reason = handoff.handoff_target_state(p, present=present)
            retiring = engines.is_retiring(p)
            if retiring:
                can_seed, seed_reason = False, engines.REMOVED_REASON
            m = p.manifest
            return {
                "id": p.engine_id,
                "present": present,
                "supports_new": can_start,
                "supports_seed_start": can_seed,
                "seed_reason": seed_reason,
                "bin": bin_path,
                # --- from the manifest -------------------------------------------------------
                "label": m.identity.label,
                "kind": m.identity.kind,
                # The client family (#1728): an API client's `api.source`, else its own id.
                # Grouping only; the default is the `families` block's answer, never the SPA's.
                "family": m.family,
                # How a session of this engine runs (#853 §7). The SPA picks the session surface
                # from it; `pty` is the only runtime this build has.
                "runtime": m.runtime,
                # runtime "api" only (#1311): the protocol, the console agent it drives, and why it
                # cannot start right now (None when it can). `can_bypass` (#1339): whether its
                # adapter maps "Skip permission prompts" — the create route re-checks.
                "api": (
                    {
                        "kind": m.api.kind,
                        "source": m.api.source,
                        "unavailable_reason": api_reason,
                        "can_bypass": m.api.kind in kinds.API_BYPASS_KINDS,
                    }
                    if m.api is not None
                    else None
                ),
                "display": {
                    "name": m.display.name,
                    "badge": m.display.badge,
                    "accent": m.display.accent,
                    "id_prefix": m.display.id_prefix,
                    "order": m.display.order,
                },
                "capabilities": {c: m.can(c) for c in kinds.CAPABILITIES},
                "session_id": {"mint": m.session_id.mint},
                "models": [
                    {"id": x.id, "context_window": x.context_window, "aliases": list(x.aliases)}
                    for x in m.models
                ],
                # What a launch can choose (#1189): the manifest's models plus the operator's added
                # ids, `default` excluded (pickers put it first). Empty = `default` only — the
                # engine takes no model flag, or its model is configured elsewhere.
                "model_select": _model_select(m, added.get(m.id, [])),
                # Workspace-root instruction files the engine reads (#1189), bare names.
                "instructions": {"files": list(m.instructions)},
                # How its CLI takes BattleLab's memory tool for one launch (#1506), or None: the
                # Memory page's "Agent access" card says "memory tool" exactly when this is set.
                "tools": {"mcp": m.tools_mcp},
                "usage": {"source": m.usage.source},
                "terminal": {"repaint": m.terminal.repaint},
                # Lifecycle (#853 P3), distinct from `present` (which is about the binary):
                # `retiring` = its manifest is gone and its live sessions stay attachable (attach
                # only) until they exit.
                "status": "retiring" if retiring else "active",
                "status_reason": (
                    f"{engines.REMOVED_REASON} — its running sessions stay attachable "
                    "until they exit"
                    if retiring
                    else None
                ),
            }

        def rows_now() -> tuple[list[dict], list[dict]]:
            added = prefs.get_agent_defaults()["models"]
            rows = [
                row(p, added) for p in [*engines.all_providers(), *engines.retiring_providers()]
            ]
            # The family decision (#1728): which client a new session defaults to, and why, from
            # the SAME readiness answers the rows just computed (`supports_new` = `can_start`), so
            # a row and its family never disagree and no client is probed twice per read.
            ready = {r["id"]: r["supports_new"] for r in rows}
            return rows, engines.families_block(ready)

        rows, families = await asyncio.to_thread(rows_now)
        # Manifests that failed to load (#853 P4): diagnostics only, SEPARATE from `engines`, so
        # nothing that lists engines can ever offer one. First-party-only today, so a problem
        # here is a build defect in an in-tree manifest.
        problems = [
            {"source": k, "error": v}
            for k, v in sorted(engines.registry.current().problems.items())
        ]
        return JSONResponse({"engines": rows, "families": families, "problems": problems})

    @app.get("/api/engines/{engine_id}")
    async def engine_detail(engine_id: str, _: str = Depends(logged_in)) -> JSONResponse:
        # One engine, as its manifest declares it (#853 P4) — what the Agents detail page shows.
        # Read-only, and nothing a client sends becomes a path: the id is looked up in the
        # loaded roster and anything else is a 404. A RETIRING engine is listed, so its detail
        # resolves too (read-only: `get_any` grants no new work).
        prov = engines.get_any(engine_id)
        if prov is None:
            raise HTTPException(status_code=404, detail="unknown engine")

        def detail() -> dict:
            m = prov.manifest
            try:
                ep = prov.entrypoint()
                prov_state = (
                    {"state": ep.state, "via": ep.via, "path": ep.path, "note": ep.note or None}
                    if ep is not None
                    else {"state": "absent", "via": None, "path": None, "note": None}
                )
            except Exception as e:  # noqa: BLE001 — a refusal is a finding to SHOW, not a 500
                prov_state = {"state": "refused", "via": None, "path": None, "note": str(e)}
            store = m.store
            root = prov.store_root()
            return {
                "id": m.id,
                "label": m.identity.label,
                "publisher": m.identity.publisher,
                "version": m.identity.version,
                "contract": m.contract,
                "source": "in-tree" if prov.trust == "first-party" else "local",
                "kind": m.identity.kind,
                "runtime": m.runtime,
                "status": "retiring" if engines.is_retiring(prov) else "active",
                # A `chat` engine (#1209) runs no binary and launches nothing: both are null.
                "binary": (
                    {
                        "name": m.binary.name,
                        "env_var": m.binary.env_var,
                        "search_paths": list(m.binary.search_paths),
                    }
                    if m.binary is not None
                    else None
                ),
                "endpoint": {"kind": m.endpoint.kind} if m.endpoint is not None else None,
                "provenance": prov_state,
                # #2591: the agent's own provider configuration has a Providers section (its driver
                # kind, or None). A retiring engine gets none: it takes no new configuration.
                "providers": (
                    {"kind": m.providers_kind}
                    if m.providers_kind != "none" and not engines.is_retiring(prov)
                    else None
                ),
                "store": (
                    {
                        "root": store.root,
                        "resolved": str(root) if root is not None else None,
                        "layout": store.layout,
                        "read_only": store.read_only,
                    }
                    if store is not None
                    else None
                ),
                "launch": (
                    {
                        "resume": m.launch.resume.kind,
                        "new": m.launch.new.kind if m.launch.new else None,
                        "admission": m.launch.admission,
                    }
                    if m.launch is not None
                    else None
                ),
                "transcript": {"kind": m.transcript_kind, "strict": m.transcript_strict},
                "usage": {"source": m.usage.source, "kind": m.usage.kind},
                "capabilities": {c: m.can(c) for c in kinds.CAPABILITIES},
                "models": [
                    {"id": x.id, "context_window": x.context_window, "aliases": list(x.aliases)}
                    for x in m.models
                ],
                "model_select": _model_select(
                    m, prefs.get_agent_defaults()["models"].get(m.id, [])
                ),
                "instructions": {"files": list(m.instructions)},
                "tools": {"mcp": m.tools_mcp},
                "maintenance": list(m.maintenance),
            }

        return JSONResponse(await asyncio.to_thread(detail))

    @app.get("/api/ai/activity")
    async def ai_activity(_: str = Depends(logged_in)) -> JSONResponse:
        # Shared AI-task surface (#441 Phase 1): what AI work is running right now (Pulse
        # scans, AI-review/auto-sort sweeps + their on-demand runs) plus the last run per
        # kind. Read-only; the Settings "AI activity" panel polls it. Cheap (in-process
        # registry, no I/O), GET so no CSRF.
        return JSONResponse(aitasks.snapshot())

    @app.get("/api/perf")
    async def perf_probes(reset: bool = False, _: str = Depends(logged_in)) -> JSONResponse:
        # #652 measurement scaffold: p50/p95/p99 for the hot paths the perf umbrella
        # optimizes — `attach_prep_ms` (accept→attach: open_action probe + scan_all),
        # `attach_payload_build_ms` (replay/redraw payload build), and `api_sessions_ms`
        # (the whole /api/sessions pipeline). Admin-gated, in-process, no persistence.
        # `?reset=1` returns the current window THEN clears it, so a before/after run is
        # reset → exercise → snapshot. GET (read + optional in-memory clear), so no CSRF.
        snap = perfstats.snapshot()
        # The walk memo's hit rate (#1048) rides along, because a `scan_all_ms` that looks healthy
        # says nothing about WHY — a cold walk and a fully memoised one are the same number with a
        # different denominator. Fail-soft: a measurement must not be able to fail the route.
        with contextlib.suppress(Exception):
            snap = {**snap, "scan_memo": scancache.stats()}
        # How much work the walks did (#2821): walks started and joined, single-key reads, and the
        # API-journal locks and fsyncs. `scan_memo.misses` above is the parsed-files count.
        snap = {**snap, "scan_counters": perfstats.counts()}
        if reset:
            perfstats.reset()
            with contextlib.suppress(Exception):
                scancache.clear()
        return JSONResponse(snap)

    @app.get("/api/telemetry")
    async def live_telemetry(_: str = Depends(logged_in)) -> JSONResponse:
        """The NIGHTJAR footer's readout (#1531): host CPU %, RAM, and HQ's token use. Behind the
        login like ``/api/system`` (the same host facts, live); the CPU sample is cached, so many
        polling tabs cost one /proc/stat read per interval."""
        return JSONResponse(await telemetry.collect(), headers={"Cache-Control": "no-store"})

    @app.get("/api/system")
    async def system_info(_: str = Depends(logged_in)) -> JSONResponse:
        # Host/system info for the Settings "System" section. Stdlib only, every field
        # fail-soft (omitted on error / non-Linux). No network interfaces / IPs. Authed.
        return JSONResponse(sysinfo.collect())

    @app.get("/api/system/sessions")
    async def system_sessions(_: str = Depends(logged_in)) -> JSONResponse:
        # Per-session isolation view (#346 Phase C; feeds #279's operator surface).
        # One /proc walk maps every live `dtach -c <sock>` master to its pid, then the
        # scope unit + cgroup footprint are read back from the kernel — stateless, so
        # it stays correct across broker restarts and reports pre-scopes masters as
        # scope: null. Off the sidebar hot path on purpose (operator-priced, not
        # poll-priced); the walk runs in the thread pool to keep the event loop clean.
        def _collect() -> list[dict]:
            masters: dict[str, int] = {}
            for name in os.listdir("/proc"):
                if not name.isdigit():
                    continue
                try:
                    with open(f"/proc/{name}/cmdline", "rb") as fh:
                        parts = fh.read().split(b"\0")
                except OSError:
                    continue
                sock_arg = _dtach_master_sock(parts)
                if sock_arg is not None:
                    with contextlib.suppress(ValueError):
                        masters[sock_arg] = int(name)
            rows = []
            for sock in sorted(ptybridge.runtime_dir().glob("*.sock")):
                if ptybridge.is_broker_socket(sock.name):
                    continue
                pid = masters.get(str(sock))
                row: dict = {"sock": sock.name, "pid": pid, "scope": None}
                if pid is not None:
                    row["scope"] = scopedspawn.scope_of(pid)
                    stats = scopedspawn.scope_stats(pid)
                    if stats:
                        row.update(stats)
                rows.append(row)
            return rows

        return JSONResponse({"sessions": await asyncio.to_thread(_collect)})

    def _resource_settings() -> dict:
        settings = resource_limits.settings()
        # The count the Session limit card reads (#1819). Unreadable is None, never a healthy zero.
        try:
            settings["running"] = session_capacity.count()
        except OSError:
            settings["running"] = None
        return settings

    @app.get("/api/system/resources")
    async def resources_get(usage: bool = True, _: str = Depends(logged_in)) -> JSONResponse:
        def collect():
            result = {"settings": _resource_settings()}
            if usage:
                result["usage"] = resource_usage.collect()
            return result

        return JSONResponse(await asyncio.to_thread(collect))

    @app.post("/api/system/resources")
    async def resources_set(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        data = bytearray()
        async for chunk in request.stream():
            data.extend(chunk)
            if len(data) > 4096:
                raise HTTPException(status_code=413, detail="resource settings body too large")
        try:
            body = json.loads(data)
        except (ValueError, UnicodeError):
            raise HTTPException(status_code=400, detail="invalid JSON body") from None
        try:
            await asyncio.to_thread(resource_limits.save, body)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
        except OSError:
            raise HTTPException(status_code=503, detail="could not save resource limits") from None
        return JSONResponse({"settings": await asyncio.to_thread(_resource_settings)})

    @app.get("/api/update/check")
    async def update_check(_: str = Depends(logged_in)) -> JSONResponse:
        # Compare the running version to the channel's latest on the remote (#65 Phase 5).
        # The remote compare is a blocking `git ls-remote` (up to 15 s) → worker thread.
        # #538: additive `auto_update` + `last_auto` fields; the pre-#538 fields keep their
        # names and semantics (the SPA's manual-check flow depends on them).
        info = await asyncio.to_thread(update.check)
        info["auto_update"] = update.auto_update_enabled()
        info["last_auto"] = update.last_auto()
        return JSONResponse(info)

    @app.get("/api/changelog")
    async def changelog(request: Request, to: str, _: str = Depends(logged_in)) -> JSONResponse:
        # What build `to` brought over `from` (#2013), from the cached changelog. A due refresh
        # is a bounded `git fetch` (≤ 5 s) → worker thread. `from` is a Python keyword, so it is
        # read from the query string directly.
        frm = request.query_params.get("from") or None
        if not changelog_feed.valid_ref(to) or (
            frm is not None and not changelog_feed.valid_ref(frm)
        ):
            raise HTTPException(status_code=422, detail="from/to must be 7-40 lowercase hex")
        return JSONResponse(await asyncio.to_thread(changelog_feed.read_range, to, frm))

    @app.get("/api/update/settings")
    async def update_settings_get(_: str = Depends(logged_in)) -> JSONResponse:
        # Cheap read (no network) for the Settings card mount (#538) — `check` would hit
        # the remote, which the card must not do on every Settings visit.
        out = update.settings()
        out["last_auto"] = update.last_auto()
        return JSONResponse(out)

    @app.post("/api/update/settings")
    async def update_settings_set(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        # Persist the auto-update opt-in + release channel (#538). Strictly the two fixed
        # env-file keys — bool/enum validated here, never raw user input into the env file.
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="invalid JSON body") from None
        if not isinstance(body, dict):
            raise HTTPException(status_code=422, detail="expected {auto_update?, channel?}")
        auto_update = body.get("auto_update")
        channel = body.get("channel")
        if auto_update is None and channel is None:
            raise HTTPException(status_code=422, detail="expected {auto_update?, channel?}")
        if auto_update is not None and not isinstance(auto_update, bool):
            raise HTTPException(status_code=422, detail="auto_update must be a boolean")
        if channel is not None and channel not in update.CHANNELS:
            raise HTTPException(
                status_code=422, detail=f"channel must be one of {list(update.CHANNELS)}"
            )
        try:
            out = update.set_settings(auto_update=auto_update, channel=channel)
        except OSError:
            raise HTTPException(status_code=503, detail="could not persist settings") from None
        out["last_auto"] = update.last_auto()
        return JSONResponse(out)

    @app.get("/api/update/progress")
    async def update_progress(_: str = Depends(logged_in)) -> JSONResponse:
        # The running (or last) self-update, read from the installer's progress record (#1085).
        # Read-only, no remote call; the record is validated and labelled server-side.
        return JSONResponse(await asyncio.to_thread(update.progress))

    @app.post("/api/update/apply")
    async def update_apply(
        _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        # Update to the channel's latest — no user-supplied ref/command. Re-runs the
        # installer detached (atomic release + flip + restart + health-check + rollback).
        # Single-flight with the scheduled auto-update pass (#538).
        # Off the event loop: the release-signature check (#832) fetches the tag and may walk
        # several candidates, each a subprocess with a timeout — on the loop thread that froze
        # every other request and WebSocket until it returned (Hermes on #1206).
        status = await asyncio.to_thread(update.apply_manual)
        if status == "blocked":
            # Release verification refused (#612 manifest / #832 signature). The reason is also
            # on /api/update/check's `blocked`, which is where the Settings card reads it.
            raise HTTPException(status_code=422, detail=update.check_blocked() or "update refused")
        if status == "unavailable":
            raise HTTPException(status_code=503, detail="self-update unavailable (not an install)")
        if status == "busy":
            raise HTTPException(status_code=409, detail="an update is already in progress")
        return JSONResponse({"status": "updating"}, status_code=202)

    @app.get("/api/config")
    async def app_config(request: Request, _: str = Depends(logged_in)) -> JSONResponse:
        # SPA bootstrap (#64): the CSRF token for mutations + which engines can start a
        # new session (present + supports_new) + the terminal backend. Authed-only.
        # First-run onboarding flag (#463): an explicit pref wins. The installer now owns
        # that pref (#675) — it seeds onboarded=false on a genuine fresh install and true on
        # an upgrade — so the explicit branch is the normal path and the inference below is a
        # fallback for hand-rolled states (manual install, restored config, older installs
        # from before #675). Inference: a fresh state (no prefs, no scanned sessions) shows
        # the wizard, while any pref already set or ≥1 scanned session is treated as onboarded
        # so an upgrade never regresses into onboarding. Fail-safe to onboarded on a scan error
        # so a transient fault can't trap a returning user in the wizard.
        # Which engines can start a new session: the launcher's own answer (#853 P2), resolved
        # OFF the loop because provenance walks directories.
        new_session_engines = await asyncio.to_thread(
            lambda: [p.engine_id for p in engines.all_providers() if engines.registry.can_start(p)]
        )
        # Native API clients that cannot start, with why (#1311): the picker lists them disabled
        # instead of dropping them. Display data only — create re-checks readiness.
        unavailable_clients = await asyncio.to_thread(engines.registry.unavailable_api_clients)
        hq_state = prefs.get_hq_contact_state()  # one read: contact + its revision (#1525)
        onboarded_explicit = prefs.get_onboarded()
        if onboarded_explicit is not None:
            onboarded_val = onboarded_explicit
        elif prefs.has_any_prefs():
            onboarded_val = True
        else:
            try:
                # OFF THE LOOP (#1048). The defect is that a full store walk ran in the
                # coroutine every terminal WebSocket shares; that is what moves.
                #
                # It stays on the UNCACHED `scan_all`, deliberately, unlike the two routes #1048
                # also moves. This asks a different question — "does this install have ANY
                # session at all" — on a path only a prefs-less install reaches (the installer has
                # owned the `onboarded` pref since #675, so the explicit branch above is the normal
                # one). Joining the shared snapshot would let this probe WARM the walk that
                # `/api/sessions`'s paging pin is minted from, which is a change to #1007 Phase 3's
                # walk accounting for no benefit on a first-run-only path. Measured: routing it
                # through `scan_all_cached` turns 11 of `test_scan_snapshot.py`'s walk-count
                # assertions red, because an unrelated request now supplies the walk.
                onboarded_val = await asyncio.to_thread(
                    lambda: any(True for _ in engines.scan_all())
                )
            except Exception:
                onboarded_val = True
        # Usage analytics (#1009): an operator fetched the config, so today's report starts if one
        # is due. Returns at once and never raises — the response does not wait on the report.
        analytics.note_active()
        # The grade map and its commit revision from ONE read (#1693), so they always agree.
        grades = model_grades.get_versioned()
        return JSONResponse(
            {
                **({"desktop": True} if is_desktop(request) else {}),
                "csrf": current_csrf(cfg, request) or "",
                # First-run onboarding wizard gate (#463) — see the inference above.
                "onboarded": onboarded_val,
                # What's new (#971): the newest release notes the operator dismissed, or null.
                # Always present, so the SPA can tell "never seen" from a server without the key.
                "whats_new_seen": prefs.get_whats_new_seen(),
                # The operator's avatar (#1931): its version for `?v=`, or null when none is set.
                "avatar": await asyncio.to_thread(profile_avatar.version),
                # The operator's display name (#1942), or null: shown to share-link visitors.
                "operator_name": prefs.get_operator_name(),
                # The edition and the brand (#2551 W0): identity, links and switches from the
                # snapshot, never its files; `battlelab_services` false: BattleLab-run features off.
                "brand": {**brand.current().public(), "urls": brand_html.urls(brand.current())},
                # "Make it yours" (#2636): due on a white-label install until acknowledged. From the
                # snapshot and one pref, so a stock or acknowledged install pays nothing for it.
                "brand_wizard_due": brand.current().edition == brand.WHITELABEL
                and prefs.get_brand_wizard_seen() is None,
                # Usage analytics (#1009): the decision and whether this server allows it at all.
                # Never the install id or the day's budget.
                "analytics": analytics.public_state(),
                "new_session_engines": new_session_engines,
                "unavailable_clients": unavailable_clients,
                "terminal_backend": "ws",
                "must_change_password": must_change["v"],
                # "single-user" | "none" — lets the SPA hide login/logout UI when there
                # is no login (#13 / #32 Phase 3).
                "auth_mode": cfg.auth_mode,
                # Home Free (#2190): no login here, but a public artifact link can be a copy
                # hosted on the BattleLab relay. Lets the share dialog say so before any request.
                "artifact_relay": artifact_relay.available(),
                # The operator's LOGIN NAME, for the corner tile (#1058). Not a credential — it is
                # the name they type at the login form, and this route is already `logged_in`. The
                # password hash, the secret key and the TOTP secret are not in this payload and are
                # not being added: only the name. `None` under `auth_mode: "none"`, where there is
                # no login and so no operator to name — the same rule the Sign out button follows.
                "username": None if cfg.auth_mode == "none" else cfg.username,
                # Server hostname (#503): shown in the SPA's footer classbar so an operator can see
                # which machine a tab is pointed at. Cosmetic; the OS hostname, not a secret.
                "hostname": socket.gethostname(),
                # Per-user UI theme (#109). The SPA applies this at load so a non-default
                # choice carries across devices; localStorage is the device cache.
                "theme": prefs.get_theme(),
                # The instance's UI language (#2614): `auto` | a shipped code, and what the
                # operator's app last resolved `auto` to (null until one reports). The SPA
                # applies it at load; localStorage only picks the first paint.
                "ui_language": prefs.get_ui_language(),
                "ui_language_effective": prefs.get_ui_language_effective(),
                # What a NEW session starts with (#853 P4): the default engine (or null) and the
                # permission-bypass default. Starting values only; the form may still differ.
                "agent_defaults": prefs.get_agent_defaults(),
                # The operator's model → grade map (#1693, D18). Ships empty; a specialist's grade
                # is derived from it at read.
                "model_grades": grades["map"],
                "model_grades_rev": grades["rev"],
                # Whether mission launches run with permission bypass: never, since missions run
                # only API sessions (#1902, #1613 D8), whatever `agent_defaults.bypass` says.
                "mission_bypass": False,
                # Brand accent (#211 Phase 2): #rrggbb driving --accent + the xterm cursor.
                # Applied at load like the theme; localStorage is the device cache. `null`
                # when the operator never chose one, so a brand's accent applies (#2551).
                "accent": prefs.get_accent_choice(),
                # Terminal text size in px (#859). Seeds a device that has no local choice
                # yet; localStorage is the device cache and WINS over this, which is what
                # keeps a phone at 10 px while the desktop stays at 13 px.
                "term_font_size": prefs.get_term_font_size(),
                # Terminal font FAMILY (#866). Same seeding contract as the size above: the
                # device cache wins, this only seeds a device that has never chosen.
                "term_font_family": prefs.get_term_font_family(),
                # Terminal colour scheme (#1494 P2). Same seeding contract as the font: the device
                # cache wins, this only seeds a device that has never chosen.
                "term_scheme": prefs.get_term_scheme(),
                # The API-session look (#1494 P3), coerced per field. Same seeding contract.
                "api_look": prefs.get_api_look(),
                # Compose box default state on load: auto (device heuristic) | open | collapsed.
                # Per-user; the terminal applies it when mounting Compose.
                "compose_default": prefs.get_compose_default(),
                # Session-list sort order (#506): recent_activity (newest update first, default)
                # or created_at (stable, newest-created first). Server-side sort key; the SPA's
                # Appearance toggle writes it and the list refetches.
                "session_list_order": prefs.get_session_list_order(),
                # The primary HQ contact (#1525): a contact id | "random" | "off", default
                # "random"; an unknown or removed id reads as the default. Follows the operator
                # across devices; the client resolves "random" to the day's pick.
                # One snapshot: the contact and its write revision, which a client orders its own
                # unconfirmed write against, must come from the same read.
                "hq_contact": hq_state[0],
                "hq_contact_rev": hq_state[1],
                # Settings → HQ → "Sessions can report to HQ" (#1882): off by default (#1889);
                # governs whether NEW pty launches get the report tool.
                "hq_reports": prefs.get_hq_reports(),
                # Settings → AI → HQ → Question routing (#2028): on/off, model ("" = the turn's
                # own) and thinking for the one call that decides whether a message needs a
                # session search when HQ's endpoint takes no tools.
                "hq_route": prefs.get_hq_route(),
                "hq_models": prefs.get_hq_models(),
                # Session Overview view-state (#144): expanded cluster cwds (default collapsed).
                # Per-user.
                "overview_expanded": prefs.get_overview_expanded(),
                # Hidden project cwds (#174) — NOT a global hide (#615). Withholds every folder
                # as a launch location (picker); additionally hides an UNADOPTED folder's
                # sessions (sidebar + map). An adopted folder's sessions are exempt — archive
                # the project instead. See `prefs.get_projects_hidden` for the full contract.
                # The legacy `overview_excluded` alias is retired (#357 Phase 2) — old on-disk
                # values are union-merged into `projects_hidden` once at startup.
                "projects_hidden": prefs.get_projects_hidden(),
                # Project-visibility model (#335): mode (all|included) + the `included`-mode
                # allowlist. `all` (default) keeps the legacy hide-list behavior unchanged; the
                # client applies the same mode-exclusive rule as the server's `project_visible`.
                "projects_mode": prefs.get_projects_mode(),
                "projects_included": prefs.get_projects_included(),
                # Preferred new-session PROJECT (#615 Phase 2), by entity id. The picker
                # pre-selects it; a deleted/archived id falls back to the first unarchived
                # project. Supersedes `default_project` below.
                "default_project_id": prefs.get_default_project_id(),
                # Legacy preferred new-session start dir (#335 Phase 2). Retained only as the
                # fallback for an operator whose start directory belongs to no project — with any
                # project selected, its own `default_folder` (#448) wins. Also seeds Onboarding.
                "default_project": prefs.get_default_project(),
                # Base dirs under which the UI may create a new project folder (#335 Phase 3) AND
                # the root scope for discovery (#465) — the merged effective list (prefs roots, else
                # the env fallback). Empty ⇒ the "New folder" affordance is hidden, the mkdir
                # endpoint is a no-op, and discovery is unscoped (today's behaviour).
                "project_roots": project_dirs.project_roots(),
                # Manual exclusion list (#465): boundary-aware path prefixes dropped from discovery
                # even when under a root (for ephemerals that slip past is_ephemeral_cwd).
                "folder_exclusions": prefs.get_folder_exclusions(),
                # Per-cwd custom project display names (#148).
                "project_names": prefs.get_project_names(),
                # Optional TOTP 2FA (#116): only the on/off bit for the Settings UI — never
                # the secret or recovery codes. In `none` mode 2FA is N/A → always false.
                "two_factor_enabled": cfg.auth_mode != "none" and twofactor.is_enabled(),
                # AI session review config (#356) — the PUBLIC view only: the API key is
                # write-only and surfaces here solely as `api_key_set` (never the value).
                "ai_review": prefs.public_ai_review(),
                # The model a typed HQ turn asks for now (#2850), resolved: a name, no secret.
                "hq_model": prefs.hq_model_in_use(),
                # Forge connection (#891) — where the objective probes look. PUBLIC view only:
                # the token is write-only and surfaces here solely as `token_set`.
                "forge": prefs.public_forge(),
                # Which forge connector mission checks read through (#2534): local state only —
                # names, hosts and switches, never a token, never a network test.
                "mission_checks_forge": mission_forge.status(),
                # AI auto-sort config (#424 Phase 6) — opt-in; holds no secret of its own,
                # `configured` mirrors the reused ai_review endpoint readiness.
                "auto_sort": prefs.public_auto_sort(),
                # The recent-work window (#1086; the scan's other settings retired, #2179) plus
                # `configured`, the ai_review endpoint readiness HQ and the mission views read.
                "pulse": prefs.public_pulse(),
                "session_review": prefs.get_session_review(),
                # Session clusters (#1997): on/off, the agent tool, the sweep interval; no secret.
                "clusters": prefs.public_clusters(),
                # Pulse orchestrator config (#726) — opt-in; holds no secret of its own,
                # `configured` mirrors the reused ai_review endpoint readiness. Carries
                # `auto_verbs_ceiling` so the UI can SHOW that choose/answer/dispatch always
                # need a tap, rather than implying the tier alone decides.
                "orchestrator": prefs.public_orchestrator(),
                "automation": prefs.public_automation(),
                # …and WHAT A PROBE TAKES, from `PROBE_ARG_SCHEMA` itself rather than a second
                # copy in the client. The editor uses it to offer the right fields per kind, so
                # an unknown argument is prevented rather than merely refused on save — and a
                # kind added to the schema gains its fields here without a client change. The
                # names are the schema's; the VALIDATION stays entirely server-side.
                "mission_probes": {
                    "kinds": sorted(missions.PROBE_KINDS),
                    "non_gating": sorted(missions.NON_GATING_PROBES),
                    "args": {
                        kind: {
                            "required": sorted(n for n, (req, _) in spec.items() if req),
                            # A SERVER-bound argument (`number`, #1777) is never an editor field.
                            "optional": sorted(
                                n
                                for n, (req, _) in spec.items()
                                if not req and n not in missions.SERVER_BOUND_ARGS
                            ),
                        }
                        for kind, spec in missions.PROBE_ARG_SCHEMA.items()
                    },
                    # …and the JSON TYPE of each one. Without it the editor can only ever send
                    # strings, and `http_status.expect_status` — which strictly requires an
                    # integer — is a field the UI offers and the server always refuses (#900
                    # review, finding 6). The names say WHICH arguments exist; these say what a
                    # well-formed value looks like. Validation is still entirely server-side.
                    "types": {
                        kind: {
                            n: t for n, t in types.items() if n not in missions.SERVER_BOUND_ARGS
                        }
                        for kind, types in missions.PROBE_ARG_TYPES.items()
                    },
                    # …and WHICH CHECKED FACTS a direction may name, per probe (#983 P2): the one
                    # placeholder table the renderer and the save validation use, so the editor's
                    # fact chips can never offer a placeholder the server would refuse.
                    "placeholders": mission_directions.placeholder_table(),
                },
            }
        )

    @app.patch("/api/automation/{scope}")
    async def set_automation(
        scope: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        if scope not in prefs.AUTOMATION_BLOCKS:
            raise HTTPException(status_code=404, detail="unknown automation scope")
        try:
            body = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise HTTPException(status_code=422, detail="invalid JSON") from None
        if (
            not isinstance(body, dict)
            or set(body) - {"revision", "policy"}
            or not isinstance(body.get("policy"), dict)
            or not isinstance(body.get("revision"), str)
        ):
            raise HTTPException(
                status_code=422, detail="policy and the revision you read are required"
            )
        try:
            saved = await asyncio.to_thread(
                prefs.set_automation_policy, scope, body["policy"], revision=body["revision"]
            )
        except prefs.PolicyConflict as e:
            raise HTTPException(status_code=409, detail=str(e)) from None
        except (prefs.PolicyStoreError, session_input.AuthorityFenceBusy) as e:
            raise HTTPException(status_code=503, detail=str(e)) from None
        except ValueError as e:
            raise HTTPException(status_code=422, detail=str(e)) from None
        return JSONResponse(
            {
                "version": prefs.AUTOMATION_VERSION,
                "scope": scope,
                "policy": prefs.public_automation_policy(scope, cfg=saved),
            }
        )

    @app.post("/api/prefs")
    async def set_prefs(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Persist UI preferences (#109 theme, #144 overview lists, #211 accent). Each
        # provided key is validated server-side (unknown value → 422, never silently coerced
        # on write); other persisted keys are preserved. At least one known key must be present.
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise HTTPException(status_code=422, detail="invalid JSON") from None
        if not isinstance(payload, dict):
            raise HTTPException(status_code=422, detail="expected a JSON object")
        # Validate the WHOLE payload before writing any of it (#859 review): a 422 must mean
        # nothing was persisted, not that the keys before the bad one already landed. Off the
        # loop (#1407): a `session_defaults` model is checked against the client's own list,
        # which may mean asking its CLI — that must never stall unrelated requests.
        await asyncio.to_thread(_preflight_prefs, payload)
        out: dict[str, object] = {}
        # The AI block commits FIRST (Hermes on #960). Its key-origin check runs again inside the
        # prefs lock and can refuse a patch the pre-check passed (another save landed in between);
        # committing it before any other block means that refusal leaves the whole patch unwritten.
        if "ai_review" in payload:
            # AI review config (#356): a REAL nested validator (URL shape, length caps,
            # interval floor, max_input_chars bounds, unknown-key rejection) — never a
            # nested pass-through. The api_key is masked-sentinel: ""/mask → unchanged,
            # null → cleared, anything else → replaced. The echo is the PUBLIC view.
            err = prefs.validate_ai_review_patch(payload["ai_review"])
            if err is not None:
                raise HTTPException(status_code=422, detail=err)
            try:
                prefs.set_ai_review(payload["ai_review"])
            except prefs.KeyOriginError as e:
                # Lost a race: the block changed between the pre-check and the lock.
                raise HTTPException(status_code=422, detail=str(e)) from None
            out["ai_review"] = prefs.public_ai_review()
        if "theme" in payload:
            if payload["theme"] not in prefs.THEMES:
                raise HTTPException(status_code=422, detail="unknown theme")
            out["theme"] = prefs.set_theme(payload["theme"])
        if "ui_language" in payload:
            # The instance's UI language (#2614): `auto` or a shipped code.
            try:
                out["ui_language"] = prefs.set_ui_language(payload["ui_language"])
            except ValueError:
                raise HTTPException(status_code=422, detail="unknown ui_language") from None
        if "ui_language_effective" in payload:
            # What the operator's own signed-in app resolved `auto` to (#2614): the language of
            # unattended work. Only this logged-in route writes it; public pages never report.
            try:
                out["ui_language_effective"] = prefs.set_ui_language_effective(
                    payload["ui_language_effective"]
                )
            except ValueError:
                detail = "unknown ui_language_effective"
                raise HTTPException(status_code=422, detail=detail) from None
        if "agent_defaults" in payload:
            # #853 P4: the default engine + permission-bypass default for NEW sessions — and,
            # since #1215, the bypass grant mission launches take. A bypass change commits inside
            # the launch fence, so it runs OFF THE LOOP like the orchestrator branch below.
            # Off the loop (#1407): a `session_defaults` model is checked against the client's
            # own list, which may mean asking its CLI.
            err = await asyncio.to_thread(
                prefs.validate_agent_defaults_patch, payload["agent_defaults"]
            )
            if err is not None:
                raise HTTPException(status_code=422, detail=err)
            try:
                out["agent_defaults"] = await asyncio.to_thread(
                    prefs.set_agent_defaults, payload["agent_defaults"]
                )
            except session_input.AuthorityFenceBusy:
                raise HTTPException(
                    status_code=503,
                    detail="the authorization fence is busy; retry",
                ) from None
            except prefs.AgentDefaultsRefused as e:
                raise HTTPException(status_code=422, detail=str(e)) from None
        if "accent" in payload:
            if not prefs.is_valid_accent(payload["accent"]):
                raise HTTPException(status_code=422, detail="invalid accent")
            out["accent"] = prefs.set_accent(payload["accent"])
        if "term_font_size" in payload:
            # Strict on write, lenient on read (#859) — the same split as accent's
            # is_valid_accent / coerce_accent. Rejecting rather than clamping keeps this
            # endpoint's stated contract ("unknown value → 422, never silently coerced on
            # write") and means a client bug surfaces instead of being silently rounded away.
            if not prefs.is_valid_term_font_size(payload["term_font_size"]):
                raise HTTPException(status_code=422, detail="invalid term_font_size")
            out["term_font_size"] = prefs.set_term_font_size(payload["term_font_size"])
        if "term_font_family" in payload:
            # Strict on write, lenient on read (#866), exactly as for the size above. The
            # write gate also carries the security boundary: the value lands in a CSS
            # declaration and in xterm's font strings, so a forbidden character is a 422
            # rather than something the read path quietly drops.
            if not prefs.is_valid_term_font_family(payload["term_font_family"]):
                raise HTTPException(status_code=422, detail="invalid term_font_family")
            out["term_font_family"] = prefs.set_term_font_family(payload["term_font_family"])
        if "term_scheme" in payload:
            if payload["term_scheme"] not in prefs.TERM_SCHEMES:
                raise HTTPException(status_code=422, detail="unknown term_scheme")
            out["term_scheme"] = prefs.set_term_scheme(payload["term_scheme"])
        if "api_look" in payload:
            # Strict on write (the custom stacks land in CSS), lenient per field on read.
            if not prefs.is_valid_api_look(payload["api_look"]):
                raise HTTPException(status_code=422, detail="invalid api_look")
            out["api_look"] = prefs.set_api_look(payload["api_look"])
        if "compose_default" in payload:
            if payload["compose_default"] not in prefs.COMPOSE_DEFAULTS:
                raise HTTPException(status_code=422, detail="unknown compose_default")
            out["compose_default"] = prefs.set_compose_default(payload["compose_default"])
        if "session_list_order" in payload:
            if payload["session_list_order"] not in prefs.SESSION_LIST_ORDERS:
                raise HTTPException(status_code=422, detail="unknown session_list_order")
            out["session_list_order"] = prefs.set_session_list_order(payload["session_list_order"])
        if "hq_contact" in payload:
            # The primary HQ contact (#1525): a closed set, strict on write like the keys above.
            if not _known_hq_contact(payload["hq_contact"]):
                raise HTTPException(status_code=422, detail="unknown hq_contact")
            out["hq_contact"], out["hq_contact_rev"] = prefs.set_hq_contact_versioned(
                payload["hq_contact"]
            )
        if "pool_max_instances" in payload or "pool_reserved_automations" in payload:
            # The pool's limit (#1693 S4): how many specialist instances may run at once, and how
            # many of them are reserved for automation steps (#2422), each validated against the
            # other as it will be after this save. Lowering the limit or raising the reserve
            # stops nothing that runs; new launches wait until the pool is under it.
            from .. import specialist_capacity

            try:
                out.update(
                    await asyncio.to_thread(
                        partial(
                            specialist_capacity.set_limits,
                            limit=payload.get("pool_max_instances"),
                            reserved=payload.get("pool_reserved_automations"),
                        )
                    )
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None
        if "model_grades" in payload:
            # The model → grade map (#1693): a PATCH of rows, merged under the prefs lock, `null`
            # clearing one. Specialists' grades are derived from it at read.
            # Off the loop: the merge waits on the prefs file lock and writes the file.
            err = await asyncio.to_thread(model_grades.validate_patch, payload["model_grades"])
            if err is not None:
                raise HTTPException(status_code=422, detail=err)
            try:
                committed = await asyncio.to_thread(
                    model_grades.apply_patch, payload["model_grades"]
                )
                out["model_grades"] = committed["map"]
                # The commit's revision: a client shows the highest-revision map it has seen.
                out["model_grades_rev"] = committed["rev"]
            except model_grades.GradesRefused as e:
                raise HTTPException(status_code=422, detail=str(e)) from None
        if "projects_mode" in payload:
            # Project-visibility mode (#335): all|included.
            if payload["projects_mode"] not in prefs.PROJECT_MODES:
                raise HTTPException(status_code=422, detail="unknown projects_mode")
            out["projects_mode"] = prefs.set_projects_mode(payload["projects_mode"])
        if "default_project" in payload:
            # Preferred new-session cwd (#335 Phase 2); "" clears it. Stored verbatim — the picker
            # validates pickability on read, so a stale value just falls back, never errors.
            v = payload["default_project"]
            if not isinstance(v, str):
                raise HTTPException(status_code=422, detail="default_project must be a string")
            out["default_project"] = prefs.set_default_project(v)
        if "default_project_id" in payload:
            # Preferred new-session project (#615 Phase 2); "" clears it. Stored verbatim, NOT
            # checked against the store: an entity can be deleted or archived after the fact, and
            # the picker already falls back to the first unarchived project. Validating here would
            # only move that fallback earlier while adding a 422 the UI can't act on.
            v = payload["default_project_id"]
            if not isinstance(v, str):
                raise HTTPException(status_code=422, detail="default_project_id must be a string")
            out["default_project_id"] = prefs.set_default_project_id(v)
        for key, setter in (
            ("overview_expanded", prefs.set_overview_expanded),
            # `projects_hidden` is the only hide-list key (#174); the legacy
            # `overview_excluded` write alias is retired (#357 Phase 2).
            ("projects_hidden", prefs.set_projects_hidden),
            # `included`-mode allowlist (#335).
            ("projects_included", prefs.set_projects_included),
            # Discovery root scope + manual exclusion list (#465). Same list-of-strings shape.
            ("project_roots", prefs.set_project_roots),
            ("folder_exclusions", prefs.set_folder_exclusions),
        ):
            if key in payload:
                v = payload[key]
                if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
                    raise HTTPException(status_code=422, detail=f"{key} must be a list of strings")
                if key in ("project_roots", "folder_exclusions"):
                    # These two take the write seam's cross-process fence (#1090): off the loop,
                    # so a contended fence never stalls every terminal stream behind it.
                    try:
                        stored = await asyncio.to_thread(setter, v)
                    except session_input.AuthorityFenceBusy:
                        raise HTTPException(
                            status_code=503,
                            detail="busy sending into a session — nothing was saved; try again",
                        ) from None
                else:
                    stored = setter(v)
                # For `project_roots` echo the EFFECTIVE (merged, normalized, existing-dir-only)
                # list so the client sees what actually took effect (#465); others echo the raw
                # stored value.
                out[key] = project_dirs.project_roots() if key == "project_roots" else stored
        if "forge" in payload:
            # The forge connection the objective probes read (#891). Same masked-sentinel
            # contract as the AI key — ""/mask preserve, null clears — so a form that round-trips
            # the masked value cannot silently erase a working credential. The echo is the PUBLIC
            # view: the token never comes back out.
            err = prefs.validate_forge_patch(payload["forge"])
            if err is not None:
                raise HTTPException(status_code=422, detail=err)
            # OFF THE LOOP, exactly like the orchestrator branch below (#983 review 4871). A forge
            # save moves the revision a pending supervisor nudge's facts were fetched under, so
            # `set_forge` commits inside the byte-one fence — a registry lock plus a `flock` poll
            # with a budget in seconds. Waiting on it on the event loop stalls every request.
            try:
                await asyncio.to_thread(prefs.set_forge, payload["forge"])
            except session_input.AuthorityFenceBusy:
                raise HTTPException(
                    status_code=503,
                    detail="the authorization fence is busy; retry",
                ) from None
            out["forge"] = prefs.public_forge()
            out["mission_checks_forge"] = mission_forge.status()
        if "mission_checks" in payload:
            # The Mission checks connector pick (#2534), used when several forge connectors reach
            # one forge. Off the loop: it moves the forge revision inside the byte-one fence.
            try:
                await asyncio.to_thread(
                    mission_forge.set_pick, payload["mission_checks"]["connector_id"]
                )
            except session_input.AuthorityFenceBusy:
                raise HTTPException(
                    status_code=503,
                    detail="the authorization fence is busy; retry",
                ) from None
            out["mission_checks_forge"] = mission_forge.status()
        if "auto_sort" in payload:
            # AI auto-sort opt-in (#424 Phase 6): enable + interval, server-validated
            # (unknown-key rejection, interval bounds). Holds no secret — it reuses the
            # ai_review endpoint. The echo is the PUBLIC view (adds `configured`).
            err = prefs.validate_auto_sort_patch(payload["auto_sort"])
            if err is not None:
                raise HTTPException(status_code=422, detail=err)
            prefs.set_auto_sort(payload["auto_sort"])
            out["auto_sort"] = prefs.public_auto_sort()
        if "pulse" in payload:
            # The recent window (#1086), server-validated: unknown keys — the retired scan
            # fields included (#2179) — are a 422. The echo is the PUBLIC view (adds `configured`).
            err = prefs.validate_pulse_patch(payload["pulse"])
            if err is not None:
                raise HTTPException(status_code=422, detail=err)
            prefs.set_pulse(payload["pulse"])
            out["pulse"] = prefs.public_pulse()
        if "session_review" in payload:
            # Session review depth (#1086 Phase 2): prompt recognition + decision context.
            # Its own block (never inside `ai_review`, which carries the key); no secret.
            err = prefs.validate_session_review_patch(payload["session_review"])
            if err is not None:
                raise HTTPException(status_code=422, detail=err)
            out["session_review"] = prefs.set_session_review(payload["session_review"])
        if "clusters" in payload:
            # Session clusters (#1997): on/off, the agent tool, the sweep interval. No secret.
            err = prefs.validate_clusters_patch(payload["clusters"])
            if err is not None:
                raise HTTPException(status_code=422, detail=err)
            prefs.set_clusters(payload["clusters"])
            out["clusters"] = prefs.public_clusters()
        if "project_names" in payload:
            v = payload["project_names"]
            if not isinstance(v, dict) or not all(
                isinstance(k, str) and isinstance(val, str) for k, val in v.items()
            ):
                raise HTTPException(
                    status_code=422, detail="project_names must be an object of string→string"
                )
            out["project_names"] = prefs.set_project_names(v)
        if "onboarded" in payload:
            # First-run onboarding flag (#463): the wizard POSTs {onboarded: true} on
            # completion (or skip). Boolean only; preserves other keys.
            v = payload["onboarded"]
            if not isinstance(v, bool):
                raise HTTPException(status_code=422, detail="onboarded must be a boolean")
            out["onboarded"] = prefs.set_onboarded(v)
        if "brand_wizard_seen" in payload:
            # White-label "Make it yours" (#2636): acknowledged by Done, Later, close or the
            # first-run brand step. Only `true`: the server records when; there is no un-seeing
            # (the operator menu replays it without touching the pref).
            if payload["brand_wizard_seen"] is not True:
                raise HTTPException(status_code=422, detail="brand_wizard_seen must be true")
            out["brand_wizard_seen"] = prefs.set_brand_wizard_seen()
        if "analytics_consent" in payload:
            # Usage analytics (#1009): the operator's own decision, from the wizard or Settings.
            # A JSON boolean only — `1`, "true" and null are not a decision anyone made.
            v = payload["analytics_consent"]
            if not isinstance(v, bool):
                raise HTTPException(status_code=422, detail="analytics_consent must be a boolean")
            out["analytics"] = analytics.set_consent(v)
        if "hq_reports" in payload:
            # Settings → HQ → "Sessions can report to HQ" (#1882). New launches only.
            v = payload["hq_reports"]
            if not isinstance(v, bool):
                raise HTTPException(status_code=422, detail="hq_reports must be a boolean")
            out["hq_reports"] = prefs.set_hq_reports(v)
        if "hq_route" in payload:
            # Settings → AI → HQ → Question routing (#2028). Validated in the preflight; a
            # partial patch merges under the prefs lock.
            try:
                out["hq_route"] = prefs.set_hq_route(payload["hq_route"])
            except ValueError as e:
                raise HTTPException(status_code=422, detail=str(e)) from None
        if "hq_models" in payload:
            try:
                out["hq_models"] = prefs.set_hq_models(payload["hq_models"])
            except ValueError as e:
                raise HTTPException(status_code=422, detail=str(e)) from None
        if "whats_new_seen" in payload:
            # What's new (#971). The store keeps the numeric maximum, so the response carries the
            # value actually kept — which is newer than the request's when another device got there.
            v = payload["whats_new_seen"]
            if prefs.release_tuple(v) is None:
                raise HTTPException(
                    status_code=422, detail="whats_new_seen must be a release version like 0.20.0"
                )
            _require_onboarded_for_whats_new({"onboarded": prefs.get_onboarded()})
            out["whats_new_seen"] = prefs.set_whats_new_seen(v)
        if "operator_name" in payload:
            # The display name share-link visitors see instead of "Operator" (#1942). Validated
            # in the preflight; "" / null clear it.
            out["operator_name"] = prefs.set_operator_name(payload["operator_name"])
        if not out:
            raise HTTPException(status_code=422, detail="no known preference key")
        return JSONResponse(out)
