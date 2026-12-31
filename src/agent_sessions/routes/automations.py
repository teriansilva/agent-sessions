"""Automation routes (#1201 Phase 1) — `/api/automations`.

* ``GET    /api/automations``                   — every automation (public shape) + loop status
* ``POST   /api/automations``                   — create (always OFF)
* ``GET    /api/automations/origins``           — ``{key: {automation_id, name, …}}`` for badges
* ``GET    /api/automations/runs/{run_id}``     — one run with its step timeline
* ``GET    /api/automations/{id}``              — one automation
* ``PATCH  /api/automations/{id}``              — edit, fenced by ``revision``; widening an
  approved automation needs ``consent: true`` + the ``scope_digest`` it was shown, else 422 with
  ``widened`` and nothing written
* ``DELETE /api/automations/{id}?revision=N``
* ``POST   /api/automations/{id}/enable``       — ``{revision, consent: true, scope_digest}``
* ``POST   /api/automations/{id}/disable|pause|resume``
* ``POST   /api/automations/{id}/run``          — Run now
* ``GET    /api/automations/{id}/runs``         — history, newest first, ``?limit&offset``
* ``GET    /api/automations/{id}/flow``         — the automation as a flow, ``?run=<id>`` for the
  mission one run started (#2981, `automation_flow`)

Reads need a session; every write needs the session AND ``csrf_guard`` (which carries the
Origin/Referer check). Every response is ``no-store``: a run record carries instructions. A client
can never write a consent receipt, a pin or a run result — those fields are not in any body this
module accepts, and an unknown field is a 422.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import sqlite3
import time

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import (
    automation_blocks,
    automation_flow,
    automation_loop,
    automation_runner,
    error_text,
    view_text,
)
from .. import automation_effect_lock as effect_lock
from .. import automations as model
from .. import automations_store as store
from ..error_text import said, said_around

NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
PREFIX = "/api/automations"
_CONFIG_KEYS = {"name", "trigger", "action", "policy"}
_WORST = ("failed", "skipped", "pending", "ok")
#: Largest request body these routes read. A config is a few KiB; anything past this is refused.
BODY_MAX = 64 * 1024


def _json(payload: object, status: int = 200) -> JSONResponse:
    # Consent lines in the request's language (#2614 L2 H, `view_text`).
    return JSONResponse(view_text.localize(payload), status_code=status, headers=NO_STORE)


def _err(e: Exception) -> JSONResponse:
    if isinstance(e, model.AutomationError):
        return _json({"detail": error_text.of(e), **e.extra}, e.status)
    if isinstance(e, store.StoreError):
        return _json({"detail": error_text.of(e)}, e.status)
    if isinstance(e, automation_runner.RunRefused):
        return _json({"detail": e.detail}, e.status)
    if isinstance(e, model.PinsUnavailable):
        detail = said_around(
            f"could not check the automation's inputs right now: {e}",
            "errorsAutomations.route.inputsUncheckable",
            "e",
            e,
        )
        return _json({"detail": detail}, 503)
    raise e


async def _body(request: Request) -> dict:
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and int(declared) > BODY_MAX:
        raise model.AutomationError(
            said("request body is too large", "errorsAutomations.route.bodyTooLarge"), status=413
        )
    # READ INCREMENTALLY: without a Content-Length (chunked), `request.body()` would buffer all of
    # it before any size check. Stop at the first chunk past the cap.
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > BODY_MAX:
            raise model.AutomationError(
                said("request body is too large", "errorsAutomations.route.bodyTooLarge"),
                status=413,
            )
        chunks.append(chunk)
    raw = b"".join(chunks)
    if not raw.strip():
        return {}
    try:
        payload = json.loads(raw)
    except (ValueError, UnicodeDecodeError, RecursionError):
        # RecursionError: a deeply nested document is malformed input, not a server fault.
        raise model.AutomationError(
            said("request body is not valid JSON", "errorsAutomations.route.bodyNotJson")
        ) from None
    if not isinstance(payload, dict):
        raise model.AutomationError(
            said("request body must be a JSON object", "errorsAutomations.route.bodyObject")
        )
    return payload


def _revision(raw: object) -> int:
    if not isinstance(raw, int) or isinstance(raw, bool):
        raise model.AutomationError(
            said(
                "revision is required and is the number you loaded",
                "errorsAutomations.route.revisionLoaded",
            )
        )
    return raw


def _count(raw: str | None, default: int, hi: int) -> int:
    """A non-negative ASCII integer query value (``"²".isdigit()`` is True), bounded."""
    if raw is None or raw == "":
        return default
    if not (raw.isascii() and raw.isdigit()) or len(raw) > 9:
        raise model.AutomationError(
            said("expected a whole number", "errorsAutomations.route.wholeNumber")
        )
    return min(int(raw), hi)


def _in_flight(got: bool) -> dict:
    """The honest contract: an acknowledged change WITHOUT ``in_flight`` means no later effect."""
    return {"in_flight": not got, "in_flight_detail": "" if got else effect_lock.IN_FLIGHT_DETAIL}


def scope_lines(
    scope: dict, config: dict | None, *, display_templates: dict[str, dict] | None = None
) -> list[str]:
    """The consent lines for ``scope``, with the template's rendered preview from ``config``."""
    return model.describe(scope, model.message_preview(config, display_templates=display_templates))


def scope_digest(scope: dict) -> str:
    return hashlib.sha256(json.dumps(scope, sort_keys=True).encode()).hexdigest()[:32]


def _consent(body: dict, scope: dict, receipt: dict | None, config: dict | None = None) -> bool:
    consent = body.get("consent", False)
    if not isinstance(consent, bool):
        raise model.AutomationError(
            said("consent must be true or false", "errorsAutomations.route.consentBool")
        )
    if consent and body.get("scope_digest") != scope_digest(scope):
        raise model.AutomationError(
            said(
                "what this automation would do changed since you read it — review it again",
                "errorsAutomations.route.changedReview",
            ),
            status=409,
            scope=scope,
            scope_lines=scope_lines(scope, config),
            scope_digest=scope_digest(scope),
            # What widens NOW against the approved receipt, so the dialog can say it.
            widened=model.widened(receipt, scope),
        )
    return consent


# ---- the public shape ---------------------------------------------------------------------------


def _state(row: dict, now: float, next_run) -> str:
    config = row["config"]
    if config is None:
        return "unreadable"
    if not row["enabled"]:
        return "off"
    if row["needs_reapproval"]:
        return "needs_reapproval"
    expires = config["policy"]["expires_at"]
    if expires is not None and now >= expires:
        return "expired"
    if config["trigger"]["kind"] == "once" and next_run is None:
        return "finished"
    if row["paused"]:
        return "paused"
    if row["consecutive_failures"]:
        return "erroring"
    return "enabled"


def _next_run(row: dict, activity: store.ActivityReader) -> dict | None:
    """The next UNCLAIMED slot: one in the past is due now (the next tick fires it)."""
    if not row["enabled"]:
        return None
    mark = activity.watermark(row["id"])
    base = max(float(row["active_since"] or 0), float(mark["fire_at"]) if mark else 0.0)
    nxt = model.next_slot(row["config"]["trigger"], base)
    return {"slot": nxt[0], "at": nxt[1]} if nxt else None


def public(row: dict, *, now: float | None = None, seen: dict | None = None) -> dict:
    """One detail response, with the same display reads as a single-row list. BLOCKING."""
    with store.activity_reader() as reader:
        return _public(row, activity=reader, seen=seen, now=now)


def _public(
    row: dict, *, activity: store.ActivityReader, seen: dict | None, now: float | None = None
) -> dict:
    """The list shares only response-local reads across rows. Never used to authorize a run."""
    seen = {} if seen is None else seen
    display_templates = None
    ts = time.time() if now is None else now
    config = row["config"]
    tz = model.trigger_tz(config) if config else None
    next_run = None
    scope = None
    if config is not None:
        next_run = _next_run(row, activity)
        try:
            if "template_id" in model.message_of(config["action"]):
                display_templates = automation_blocks.templates_for_display(seen)
                if display_templates is None:
                    raise model.PinsUnavailable(
                        said(
                            "the template library could not be read",
                            "errorsAutomations.route.libraryUnreadable",
                        )
                    )
            scope = model.scope_of(
                config, model.compute_pins(config, display_templates=display_templates)
            )
        except model.PinsUnavailable:
            scope = None  # shown as "could not check"; a read never fails over it
    runs = activity.runs_since(row["id"], ts - 14 * 86400)
    counts = {"ok": 0, "failed": 0, "skipped": 0, "pending": 0}
    days: dict[str, str] = {}
    for r in runs:
        cls = r["result_class"]
        counts[cls] = counts.get(cls, 0) + 1
        d = model.local_day(r["created_at"], tz)
        prev = days.get(d)
        if prev is None or _WORST.index(cls) < _WORST.index(prev):
            days[d] = cls
    strip = [
        {"date": (d := model.local_day(ts - i * 86400, tz)), "worst": days.get(d)}
        for i in range(13, -1, -1)
    ]
    decided = counts["ok"] + counts["failed"]
    last = activity.last_run(row["id"])
    state = _state(row, ts, next_run)
    return {
        "id": row["id"],
        "name": row["name"],
        "trigger": config["trigger"] if config else None,
        "action": config["action"] if config else None,
        "policy": config["policy"] if config else None,
        "revision": row["revision"],
        "state": state,
        "enabled": row["enabled"],
        "paused": row["paused"],
        "paused_reason": row["paused_reason"],
        "needs_reapproval": row["needs_reapproval"],
        "reapproval_reason": row["reapproval_reason"],
        "consented_at": row["consented_at"],
        "consented_scope": row["consented_scope"],
        # What enabling (or a widening save) would approve NOW — the consent dialog's content.
        "scope": scope,
        "scope_lines": scope_lines(scope, config, display_templates=display_templates)
        if scope
        else [],
        "scope_digest": scope_digest(scope) if scope else None,
        "pins": row["pins"],
        "consecutive_failures": row["consecutive_failures"],
        "check_note": row.get("check_note", ""),
        "next_run": next_run if state in ("enabled", "erroring") else None,
        "last_run": _run_summary(last) if last else None,
        "stats": {
            **counts,
            "runs": len(runs),
            "success_rate": (counts["ok"] / decided) if decided else None,
        },
        "strip": strip,
        # The webhook it picked from the list (#2221): where the sender delivers, and what
        # arrived. Never a secret — that is shown once, on the webhook's own page.
        "webhook": (
            store.hook_state(row["id"], now=ts)
            if config and config["trigger"]["kind"] == "webhook"
            else None
        ),
        # "Call a webhook" (#2248 P2): its destination and whether its signing secret exists.
        "destination": _destination_state(row["id"], config),
        # "Run a playbook" per item (#2221 P3): the items it ran for, the ones that need the
        # operator first. None for every other automation.
        "ledger": _ledger(row["id"], config),
        # #2653: the workflow gallery item whose setup created it (null for one you built), and
        # the ordinary objects it uses, each linked from its page.
        "made_from": _origin(row.get("made_from")),
        "blocks": automation_blocks.blocks_of(row, seen),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _ledger(aid: str, config: dict | None) -> list[dict] | None:
    action = (config or {}).get("action") or {}
    if action.get("plugin") != "run_playbook" or not (action.get("inputs") or {}).get("item"):
        return None
    return store.ledger(aid)


def _clear_item(aid: str, body: dict) -> dict:
    """The operator looked at an item whose last run was interrupted and allows it again."""
    if set(body) != {"item"} or not isinstance(body["item"], str) or len(body["item"]) > 600:
        raise model.AutomationError(
            said(
                "clearing takes {item}: the item's key from the ledger",
                "errorsAutomations.route.clearingTakesItem",
            )
        )
    before = store.ledger_item(aid, body["item"])
    cleared = store.clear_item(aid, body["item"])
    if before is not None:
        automation_runner.retract(store.unknown_key(aid, before["run_id"]))
    return {"item": cleared, "ledger": store.ledger(aid)}


def _withdraw(aid: str) -> None:
    """After a write that may have withdrawn the automation's authority (off, edited, deleted):
    the standing consent of each unattended playbook run it started is revoked (#2221 P3). The
    mission runner reads the same on its next pass; this is the prompt half. Never raises."""
    from .. import mission_sorties

    with contextlib.suppress(Exception):
        mission_sorties.sync_authority(aid)


def _destination(config: dict | None) -> str | None:
    """A "Call a webhook" action's destination (#2248 P2), or None."""
    action = (config or {}).get("action") or {}
    if action.get("kind") == "plugin" and action.get("plugin") == "call_webhook":
        return action["inputs"]["destination"]
    return None


def _destination_state(aid: str, config: dict | None) -> dict | None:
    """Whether the destination has its signing secret, and when it was made. Never the secret."""
    from ..actions import destination_secrets

    dest = _destination(config)
    if dest is None:
        return None
    secret_set, made_at = destination_secrets.state(aid, dest)  # one read of the document
    return {"url": dest, "secret_set": secret_set, "secret_made_at": made_at}


def _stored_destination(aid: str):
    """The automation's destination AS STORED NOW, read by `destination_secrets` inside its write
    lock, so a secret is only ever made for the address the automation has at that moment."""

    def read() -> str | None:
        return _destination(store.get(aid)["config"])

    return read


def _with_new_secret(out: dict, aid: str, config: dict | None) -> dict:
    """After a save: a destination with no signing secret yet gets one, returned in THIS answer
    only (`destination_secret`), the way a webhook's secret is shown once (#2248 P2). Decided
    inside the secrets lock against the STORED destination, never this save's copy of it."""
    from ..actions import destination_secrets

    if _destination(config) is None:
        return out
    try:
        secret = destination_secrets.mint_if_missing(aid, _stored_destination(aid))
    except destination_secrets.SecretError as e:
        # Saved, but unsigned requests are never sent: say so, and let them make one later.
        return {**out, "destination_secret_error": error_text.of(e)}
    if secret is None:
        return out  # it already has one (or no longer calls a webhook)
    return {
        **out,
        "destination": _destination_state(aid, store.get(aid)["config"]),
        "destination_secret": secret,
    }


def _run_summary(r: dict) -> dict:
    return {
        k: r[k]
        for k in (
            "id",
            "trigger",
            "slot",
            "catch_up",
            "covered",
            "state",
            "outcome",
            "result_class",
            "reason",
            "mission_id",
            "session_key",
            "created_at",
            "finished_at",
        )
    } | {"queue": r.get("queue")}  # #2422: a queued run's place in line, derived at read


def public_run(r: dict) -> dict:
    """A run as a client may read it. ``inputs`` is already masked; the recorded scope is reduced
    to the consented scope (the config it ran under is the same data the automation shows)."""
    out = _run_summary(r)
    out["automation_id"] = r["automation_id"]
    out["fire_at"] = r["fire_at"]
    out["inputs"] = r["inputs"]
    out["scope"] = (r["scope"] or {}).get("consented_scope")
    if "steps" in r:
        out["steps"] = r["steps"]
    return out


def _flow(aid: str, run_id: str | None) -> dict:
    """One automation as a flow (#2981 P1a). BLOCKING. A run of another automation is not found."""
    row = store.get(aid)
    config = row["config"]
    run = None
    if run_id is not None:
        run = store.get_run(run_id)
        if run["automation_id"] != aid:
            raise store.NotFound("run")
    with store.activity_reader() as activity:
        next_run = _next_run(row, activity) if config else None
    recent = store.list_runs(aid, limit=automation_flow.RUNS)
    return {
        "automation": {
            "id": row["id"],
            "name": row["name"],
            "revision": row["revision"],
            "state": _state(row, time.time(), next_run),
            "trigger": _flow_trigger(config),
            "action": _flow_action(config),
            "blocks": automation_blocks.blocks_of(row),
        },
        "run": _run_summary(run) if run else None,
        "runs": [_run_summary(r) for r in recent["runs"]],
        "total_runs": recent["total"],
        **(automation_flow.of_run(run) if run else automation_flow.planned(config)),
    }


def _flow_trigger(config: dict | None) -> dict | None:
    """What starts it, without the conditions' values: the flow names the start, the automation's
    own page explains it."""
    if not config:
        return None
    return {k: v for k, v in config["trigger"].items() if k in ("kind", "at", "tz", "cadence")}


def _flow_action(config: dict | None) -> dict | None:
    """What it does, by kind and named target. Never a message, a value or an address.

    `id` and `label` are the actions gallery's own (`actions/registry`), so an action added there
    is named here without a change."""
    from ..actions import registry

    if not config:
        return None
    a = config["action"]
    aid = registry.action_id(a)
    known = registry.get(aid) if aid else None
    out = {"kind": a["kind"], "id": aid, "label": known.manifest.label if known else aid}
    for k in ("plugin", "engine", "session_key"):
        if a.get(k):
            out[k] = a[k]
    if a.get("close_when_done"):
        out["close_when_done"] = True
    if a.get("plugin") == "run_playbook":
        out["start"] = a["inputs"]["start"]
    return out


# ---- operations (blocking; each runs off the event loop) ----------------------------------------


def _create(
    body: dict,
    *,
    aid: str | None = None,
    made_from: dict | None = None,
    receipt: tuple[str, str] | None = None,
) -> dict:
    now = time.time()
    config = model.validate_config(body, now=now)
    automation_runner.check_save(config)
    row = store.create(
        config,
        model.compute_pins(config),
        now=now,
        aid=aid,
        made_from=made_from,
        check=_template_still_there,
        receipt=receipt,
    )
    return _with_new_secret(public(row), row["id"], config)


def _template_still_there(config: dict) -> None:
    """Inside the store's writing transaction: the prompt template this config sends exists now.
    The other half of `_drop_own_template`, which deletes a template only inside a transaction
    that saw no automation sending it: a save that commits after that delete is refused here,
    instead of leaving an automation that points at nothing."""
    from .. import templates as tstore

    tid = _sent_template({"config": config})
    if not tid:
        return
    try:
        tstore.get_template(tid)
    except tstore.TemplateNotFound:
        raise model.AutomationError(
            said(
                "that prompt template was deleted just now; pick another",
                "errorsAutomations.route.templateDeleted",
            ),
            status=409,
        ) from None


def _merged(row: dict, body: dict) -> dict:
    if row["config"] is None:
        raise model.AutomationError(
            said(
                "this automation's stored settings can't be read; delete it and create it again",
                "errorsAutomations.route.storedUnreadableDelete",
            ),
            status=409,
        )
    raw = {k: body.get(k, row["config"][k]) for k in _CONFIG_KEYS}
    had = (row["config"].get("policy") or {}).get("max_run_minutes")
    if had is not None and isinstance(raw.get("policy"), dict):
        applies = isinstance(raw.get("action"), dict) and model.limit_applies(raw["action"])
        if "max_run_minutes" not in raw["policy"] and applies:
            # The editor sends the policy in full and does not know this field (#2653): a change
            # of anything else keeps the run's time limit. Only an explicit null removes it.
            raw["policy"] = {**raw["policy"], "max_run_minutes": had}
        elif "policy" not in body and not applies:
            # The change moves the action to one the limit is not enforced for and says nothing
            # about the limit: it goes with the action it belonged to, so the page stops
            # promising it. A body that SENDS the limit for such an action is refused instead.
            raw["policy"] = {k: v for k, v in raw["policy"].items() if k != "max_run_minutes"}
    config = model.validate_config(raw, now=time.time() if "trigger" in body else None)
    automation_runner.check_save(config)
    return config


def _with_limit(config: dict, row: dict, body: dict) -> dict:
    """``config`` with the run limit the stored row has now, unless the change itself speaks
    about the limit (a number or an explicit null) or the limit is not enforced for its action."""
    sent = body.get("policy")
    if isinstance(sent, dict) and "max_run_minutes" in sent:
        return config
    has = ((row["config"] or {}).get("policy") or {}).get("max_run_minutes")
    if has is None or "max_run_minutes" in config["policy"]:
        return config
    if not model.limit_applies(config["action"]):
        return config
    return {**config, "policy": {**config["policy"], "max_run_minutes": has}}


def _patch(
    aid: str,
    body: dict,
    *,
    switch_off: bool = False,
    receipt: tuple[str, str] | None = None,
) -> dict:
    """``switch_off`` (the canvas's Save, #3033): the change and turning the automation off are one
    transaction, so what it was never allowed to do is stored only while it is off."""
    unknown = sorted(set(body) - _CONFIG_KEYS - {"revision", "consent", "scope_digest"})
    if unknown:
        raise model.AutomationError(
            said(
                f"a change does not take {', '.join(unknown)}",
                "errorsAutomations.route.changeDoesNotTake",
                fields=str(", ".join(unknown)),
            )
        )
    rev = _revision(body.get("revision"))
    current = store.get(aid)
    config = _merged(current, body)
    pins = model.compute_pins(config)
    new_scope = model.scope_of(config, pins)

    def fn(row: dict) -> dict:
        # `config` was prepared from a read BEFORE this transaction. The run limit can be
        # written without a revision bump in between (the hand-over of an install record,
        # `store.set_run_limit`), so it is carried from the row as it is NOW: the limit is
        # outside the consent scope and the pins, so nothing else prepared above moves.
        updates = {"name": config["name"], "config": _with_limit(config, row, body), "pins": pins}
        if not row["enabled"]:
            return updates  # off: nothing runs; enabling asks for consent anyway
        if switch_off:
            return {**updates, "enabled": 0, "paused": 0, "paused_reason": ""}
        if row["config"] is not None and row["config"]["trigger"] != config["trigger"]:
            # A NEW SCHEDULE COUNTS FROM NOW, exactly like enable and resume: a slot of the new
            # schedule that fell before this edit was never consented and must not fire as a
            # "catch-up" on the next tick.
            updates["active_since"] = time.time()
        widened = model.widened(row["consented_scope"], new_scope)
        if widened and not _consent(body, new_scope, row["consented_scope"], config):
            raise model.AutomationError(
                said(
                    "this change widens what the automation may do; confirm it again",
                    "errorsAutomations.route.widensConfirm",
                ),
                widened=widened,
                scope=new_scope,
                scope_lines=scope_lines(new_scope, config),
                scope_digest=scope_digest(new_scope),
            )
        # The receipt FOLLOWS the current scope — narrowing too — so a later widening of a narrowed
        # configuration needs consent even if an older receipt covered it (#1042).
        updates["consented_scope"] = new_scope
        if widened:
            updates["consented_at"] = time.time()
            updates["needs_reapproval"] = 0
            updates["reapproval_reason"] = ""
        return updates

    with effect_lock.writer(aid) as got:
        row = store.mutate(
            aid, fn, expect_revision=rev, check=_template_still_there, receipt=receipt
        )
        _withdraw(aid)
        # Under the same lock a rotation takes (`_new_destination_secret`), so the two are ordered.
        return _with_new_secret({**public(row), **_in_flight(got)}, aid, row["config"])


def _enable(aid: str, body: dict) -> dict:
    unknown = sorted(set(body) - {"revision", "consent", "scope_digest"})
    if unknown:
        raise model.AutomationError(
            said(
                f"enable does not take {', '.join(unknown)}",
                "errorsAutomations.route.enableDoesNotTake",
                fields=str(", ".join(unknown)),
            )
        )
    rev = _revision(body.get("revision"))
    row = store.get(aid)
    if row["config"] is None:
        raise model.AutomationError(
            said(
                "this automation's stored settings can't be read",
                "errorsAutomations.route.storedUnreadable",
            ),
            status=409,
        )
    config = row["config"]
    # Re-validated against the world NOW: a folder that left scope or an engine that lost its
    # unattended start since the save is refused here, not discovered at 03:00.
    model.validate_trigger(config["trigger"], now=time.time())
    automation_runner.check_save(config)
    pins = model.compute_pins(config)
    scope = model.scope_of(config, pins)
    if body.get("consent") is not True:
        raise model.AutomationError(
            said(
                "enabling needs your consent to its full scope",
                "errorsAutomations.route.enableNeedsConsent",
            ),
            scope=scope,
            scope_lines=scope_lines(scope, config),
            scope_digest=scope_digest(scope),
        )
    _consent(body, scope, row["consented_scope"], config)
    now = time.time()
    with effect_lock.writer(aid) as got:
        row = store.mutate(
            aid,
            lambda _r: {
                "enabled": 1,
                "paused": 0,
                "paused_reason": "",
                "needs_reapproval": 0,
                "reapproval_reason": "",
                "consented_at": now,
                "consented_scope": scope,
                "pins": pins,
                "active_since": now,
                "consecutive_failures": 0,
            },
            expect_revision=rev,
        )
    return {**public(row), **_in_flight(got)}


SIMPLE_VERBS = ("disable", "pause", "resume")


async def _settle_sorties(aid: str, out: dict) -> dict:
    """After a pause committed (#2221 P3): pass through the write fence of each of this
    automation's unattended missions that has not ended. A step effect already inside a fence
    finishes first; every later one reads the pause before its create and before its brief
    (`mission_sorties.launch_hold`). A fence that could not be passed is said, never hidden:
    `in_flight`. Changes nothing itself."""
    from .. import mission_fence, mission_sorties, missions

    try:
        mids = await asyncio.to_thread(mission_sorties.open_unattended, aid)
    except Exception:  # noqa: BLE001 — unreadable: say an effect may still complete
        return {"in_flight": True, "in_flight_detail": effect_lock.IN_FLIGHT_DETAIL}
    missed = False
    for mid in mids:
        try:
            await mission_fence.fenced_write(mid, lambda: None)
        except missions.MissionError:
            missed = True
    if missed and not out.get("in_flight"):
        return {"in_flight": True, "in_flight_detail": effect_lock.IN_FLIGHT_DETAIL}
    return {}


def _simple(aid: str, verb: str) -> dict:
    if verb not in SIMPLE_VERBS:
        raise ValueError(f"unknown automation verb {verb!r}")  # a bug, never a default
    now = time.time()

    def fn(row: dict) -> dict | None:
        if verb == "disable":
            return {"enabled": 0, "paused": 0, "paused_reason": ""} if row["enabled"] else None
        if not row["enabled"]:
            raise model.AutomationError(
                said(
                    "this automation is off; enable it first",
                    "errorsAutomations.route.offEnableFirst",
                ),
                status=409,
            )
        if verb == "pause":
            if row["paused"]:
                return None
            return {"paused": 1, "paused_reason": store.PAUSED_BY_OPERATOR}
        if verb != "resume":
            raise ValueError(f"unknown automation verb {verb!r}")
        if row["needs_reapproval"]:
            raise model.AutomationError(
                said(
                    "this automation needs your approval again — enable it with consent",
                    "errorsAutomations.route.needsApprovalAgain",
                ),
                status=409,
            )
        # Resuming never replays the SCHEDULE a pause skipped: slots count from now. Webhook events
        # kept through the pause (#2481) run as they were delivered.
        return {"paused": 0, "paused_reason": "", "consecutive_failures": 0, "active_since": now}

    store.get(aid)  # exists (and well-formed) BEFORE any lock file is created for it
    with effect_lock.writer(aid) as got:
        row = store.mutate(aid, fn)
    if verb == "disable":
        _withdraw(aid)
    return {**public(row), **_in_flight(got)}


def _origin(made_from: object) -> dict | None:
    """``made_from`` as a page reads it: with the id of the prompt template that setup made, so
    Delete can offer to remove it too."""
    if not isinstance(made_from, dict):
        return None
    tid = automation_blocks.own_template(made_from)
    return {**made_from, **({"template_id": tid} if tid else {})}


def _sent_template(row: dict) -> str | None:
    """The id of the prompt template an automation's message is, if it is one."""
    action = (row.get("config") or {}).get("action")
    if not isinstance(action, dict) or "kind" not in action:
        return None
    msg = model.message_of(action)
    return msg.get("template_id") if isinstance(msg, dict) else None


def _drop_own_template(row: dict) -> dict:
    """After its automation is gone: delete the prompt template the gallery made for it, when
    the operator asked and NOTHING uses it any more (#2653). Decided here, at deletion, never by
    the dialog: the template must be the one this automation's setup derived, the automation
    must have still sent it, and no automation that exists now may reference it. A list that
    cannot be read, or a template edited meanwhile, keeps it."""
    from .. import templates as tstore

    tid = automation_blocks.own_template(row.get("made_from"))
    if tid is None or _sent_template(row) != tid:
        return {"template": "kept", "template_reason": "it is not the one this setup made"}
    # The look and the delete are ONE transaction of the automations store (review 9945): no
    # automation can start sending this template in between, and a save that commits afterwards
    # is refused by `_template_still_there`.
    try:
        unused = store.unless_referenced(
            lambda a: _sent_template(a) == tid,
            lambda: tstore.delete_template(tid, tstore.get_template(tid)["updated_at"]),
        )
    except tstore.TemplateNotFound:
        return {"template": "gone"}
    except (tstore.TemplateError, tstore.TemplateConflict):
        return {"template": "kept", "template_reason": "it was edited meanwhile"}
    except (store.StoreError, sqlite3.Error, OSError):
        return {"template": "kept", "template_reason": "your automations could not be read"}
    if not unused:
        # Unreadable settings count as a use: that automation may be the one that sends it.
        return {
            "template": "kept",
            "template_reason": "another automation uses it, or one could not be read",
        }
    return {"template": "deleted", "template_id": tid}


#: Why HQ's Undo of a setup deleted nothing because of its template (#2792).
TEMPLATE_CHANGED = "its prompt template was changed since it was set up, so nothing was deleted"


def _with_own_template(expected: float, kept: dict):
    """The template step of HQ's Undo of a setup (#2792), run INSIDE the automation's delete
    transaction (`automations_store.delete(also=)`), last. The template the setup made goes with
    it only while it is still at the ``updated_at`` the setup left. Edited since, or gone: the
    whole delete is refused (409) and nothing is deleted. Found at that revision: under the
    template library's lock the automation's delete is committed first, and only then is the
    template removed, so an edit can't land in between, a failed commit keeps both, and a stop
    between the two leaves an unused template, never an automation without its template. Used
    by another automation, or not this automation's own: the automation goes and the template
    stays, as with every delete (``kept`` says so). Lock order is the ordinary delete's: the
    automations transaction, then the library's lock."""
    from .. import templates as tstore

    def also(row: dict, others: list[dict], commit) -> None:
        tid = automation_blocks.own_template(row.get("made_from"))
        if tid is None or _sent_template(row) != tid:
            kept.update(template="kept", template_reason="it is not the one this setup made")
            return
        if any(a["config"] is None or _sent_template(a) == tid for a in others):
            kept.update(
                template="kept",
                template_reason="another automation uses it, or one could not be read",
            )
            return
        committed: list[bool] = []

        def commit_first() -> None:
            commit()
            committed.append(True)

        try:
            tstore.delete_template(tid, expected, before=commit_first)
        except (tstore.TemplateConflict, tstore.TemplateNotFound):
            # Both are raised before `before`: the delete rolls back, nothing was deleted.
            raise model.AutomationError(
                said(TEMPLATE_CHANGED, "errorsAutomations.route.templateChanged"), status=409
            ) from None
        except Exception:
            if not committed:
                # A busy fence, an unreadable library or a failed commit: rolled back.
                raise model.AutomationError(
                    said(
                        "the prompt template could not be checked, so nothing was deleted; try "
                        "again",
                        "errorsAutomations.route.templateUncheckable",
                    ),
                    status=503,
                ) from None
            # The automation is gone; the library could not be written, so the template stays.
            kept.update(
                template="kept", template_reason="the template library could not be written"
            )
            return
        kept.update(template="deleted", template_id=tid)

    return also


def _delete(
    aid: str,
    rev: int,
    with_template: bool = False,
    template_at: float | None = None,
    receipt: tuple[str, str] | None = None,
) -> dict:
    row = store.get(aid)
    kept: dict = {}
    with effect_lock.writer(aid) as got:
        unknown = [i for i in store.ledger(aid, limit=500) if i["state"] == "unknown"]
        store.delete(
            aid,
            expect_revision=rev,
            also=_with_own_template(template_at, kept) if template_at is not None else None,
            receipt=receipt,
        )
    _withdraw(aid)
    for it in unknown:
        automation_runner.retract(store.unknown_key(aid, it["run_id"]))
    automation_runner.retract(row["failure_episode"])
    from ..actions import destination_secrets

    with contextlib.suppress(Exception):  # an orphaned envelope opens nothing: ids never repeat
        destination_secrets.drop(aid)
    out = _in_flight(got)
    if template_at is not None:
        out = {**out, **kept}
    elif with_template:
        out = {**out, **_drop_own_template(row)}
    return out


def _new_destination_secret(aid: str) -> dict:
    """A NEW signing secret for a "Call a webhook" automation's destination, shown once (#2248
    P2). The previous one stops signing at once: the receiver must take the new one."""
    from ..actions import destination_secrets

    not_a_webhook = model.AutomationError(
        said("this automation does not call a webhook", "errorsAutomations.route.notAWebhook"),
        status=409,
    )
    if _destination(store.get(aid)["config"]) is None:  # exists (404) before any lock file
        raise not_a_webhook
    # Ordered with every config write (the effect lock's writer side, which `_patch` holds through
    # its own mint), and the address is re-read from the row INSIDE the secrets lock: a rotation
    # that started on an older address makes the secret for the address stored now, or nothing.
    with effect_lock.writer(aid) as held:
        if not held:
            # Unlike withdrawing authority, a rotation must never commit past the fence: a run
            # still before its first byte holds the OLD secret and would send with it after the
            # rotation said the old one had stopped (Hermes on #2275). Nothing is minted; retry.
            raise model.AutomationError(
                said(
                    "a run of this automation is sending right now; rotate the secret again in a "
                    "moment",
                    "errorsAutomations.route.runSending",
                ),
                status=409,
            )
        try:
            secret = destination_secrets.mint(aid, current=_stored_destination(aid))
        except destination_secrets.SecretError as e:
            raise model.AutomationError(error_text.of(e), status=503) from None
        if secret is None:
            raise not_a_webhook
        row = store.get(aid)
    return {"secret": secret, "destination": _destination_state(aid, row["config"])}


def _unattended_engines() -> list[dict]:
    """Every engine in the roster with whether it may be started UNATTENDED right now, and why not.

    The editor offers only the ``ok`` ones and shows the reason beside the rest; the same
    ``target_state`` refuses the save and the run, so the offer is never wider than the check."""
    out = []
    for eid in automation_runner.engines.engine_ids():
        try:
            ok, why = automation_runner.target_state(eid)
        except Exception:  # noqa: BLE001 — an engine that cannot answer is not offered
            ok, why = False, "this agent could not be checked"
        out.append({"id": eid, "ok": ok, "reason": "" if ok else why})
    return out


def _list() -> dict:
    sched = automation_loop.SCHEDULER
    seen: dict = {}  # request-local templates, projects and specialists
    with store.activity_reader() as reader:
        rows = [_public(r, seen=seen, activity=reader) for r in store.list_all()]
    return {
        "automations": rows,
        # The automation queue (#2422): steps waiting for a free launch slot, across all of them.
        "queue": {"length": store.queue_length()},
        "engines": _unattended_engines(),
        "loop": {
            "enabled": automation_runner.loop_enabled(),
            "owner": bool(sched and sched.owner),
        },
        "limits": {
            "interval_min_minutes": model.INTERVAL_MIN_MINUTES,
            "warn": model.WARN,
            "triggers": list(model.TRIGGER_KINDS),
            "actions": list(model.ACTION_KINDS),
            "autonomy": list(model.AUTONOMY),
            "timezone": model.host_timezone(),
        },
    }


def register(app: FastAPI, *, logged_in, csrf_guard, registry=None) -> None:
    @app.middleware("http")
    async def _automations_are_never_cached(request: Request, call_next):
        path = request.url.path
        if not (path == PREFIX or path.startswith(PREFIX + "/")):
            return await call_next(request)
        try:
            response = await call_next(request)
        except Exception:
            return _json(
                {
                    "detail": said(
                        "the automations store failed", "errorsAutomations.route.storeFailed"
                    )
                },
                500,
            )
        response.headers.update(NO_STORE)
        return response

    async def _run(fn, *args):
        try:
            return await asyncio.to_thread(fn, *args)
        except (model.AutomationError, store.StoreError, model.PinsUnavailable) as e:
            return _err(e)

    @app.get(PREFIX)
    async def list_automations(_user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(_list)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(PREFIX)
    async def create_automation(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            body = await _body(request)
        except model.AutomationError as e:
            return _err(e)
        out = await _run(_create, body)
        return out if isinstance(out, JSONResponse) else _json(out, 201)

    @app.get(PREFIX + "/origins")
    async def automation_origins(_user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(store.origins)
        return out if isinstance(out, JSONResponse) else _json({"origins": out})

    @app.get(PREFIX + "/runs/{run_id}")
    async def automation_run(run_id: str, _user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(store.get_run, run_id)
        return out if isinstance(out, JSONResponse) else _json(public_run(out))

    @app.get(PREFIX + "/{aid}")
    async def get_automation(aid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(lambda: public(store.get(aid)))
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.get(PREFIX + "/{aid}/flow")
    async def automation_as_flow(
        aid: str, request: Request, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        out = await _run(_flow, aid, request.query_params.get("run"))
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.patch(PREFIX + "/{aid}")
    async def patch_automation(
        aid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            body = await _body(request)
        except model.AutomationError as e:
            return _err(e)
        out = await _run(_patch, aid, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.delete(PREFIX + "/{aid}")
    async def delete_automation(
        aid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        raw = request.query_params.get("revision")
        if raw is None or not (raw.isascii() and raw.isdigit()) or len(raw) > 12:
            return _err(
                model.AutomationError(
                    said("revision is required", "errorsAutomations.route.revisionRequired")
                )
            )
        # `template=1` (#2653): also delete the prompt template the workflow gallery made for
        # this automation, when nothing else uses it. The answer says what happened to it.
        with_template = request.query_params.get("template") == "1"
        # `template_revision` (#2792, HQ's Undo of a setup): the automation and the template it
        # made go together, in one transaction, only while the template is still at that
        # `updated_at`, the one the setup left; an edit since is a 409 and deletes nothing.
        at = request.query_params.get("template_revision")
        template_at = None
        if at is not None:
            from .. import templates as tstore

            try:
                template_at = tstore.parse_fence(at)
            except tstore.TemplateError as e:
                return _err(model.AutomationError(error_text.of(e)))
        out = await _run(_delete, aid, int(raw), with_template, template_at)
        return out if isinstance(out, JSONResponse) else _json({"deleted": aid, **out})

    @app.post(PREFIX + "/{aid}/enable")
    async def enable_automation(
        aid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            body = await _body(request)
        except model.AutomationError as e:
            return _err(e)
        out = await _run(_enable, aid, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    def _verb_route(verb: str):
        # The verb is bound in THIS closure, never as a handler parameter: FastAPI exposes every
        # parameter with a default as request input, so `?verb=resume` must have nothing to bind.
        async def _handler(
            aid: str,
            _user: str = Depends(logged_in),
            _csrf: None = Depends(csrf_guard),
        ) -> JSONResponse:
            out = await _run(_simple, aid, verb)
            if verb == "pause" and not isinstance(out, JSONResponse):
                out = {**out, **await _settle_sorties(aid, out)}
            return out if isinstance(out, JSONResponse) else _json(out)

        return _handler

    for verb in SIMPLE_VERBS:
        app.post(PREFIX + "/{aid}/" + verb, name=f"automation_{verb}")(_verb_route(verb))

    @app.post(PREFIX + "/{aid}/run")
    async def run_automation_now(
        aid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            run = await automation_runner.run_now(aid, registry=registry)
        except (automation_runner.RunRefused, store.StoreError) as e:
            return _err(e)
        return _json(public_run(run), 202)

    @app.post(PREFIX + "/{aid}/destination-secret")
    async def new_destination_secret(
        aid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        # "Call a webhook" (#2248 P2): makes a new signing secret and returns it ONCE.
        out = await _run(_new_destination_secret, aid)
        return out if isinstance(out, JSONResponse) else _json(out, 201)

    @app.post(PREFIX + "/{aid}/ledger/clear")
    async def clear_ledger_item(
        aid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # "Run a playbook" (#2221 P3): an item whose last run was interrupted starts nothing
        # again until the operator clears it here. Operator-only (HQ coverage `never`).
        try:
            body = await _body(request)
        except model.AutomationError as e:
            return _err(e)
        out = await _run(_clear_item, aid, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.get(PREFIX + "/{aid}/runs")
    async def automation_runs(
        aid: str, request: Request, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        qp = request.query_params

        def _page():
            store.get(aid)  # 404 for an unknown automation, not an empty page
            limit = _count(qp.get("limit"), 50, 200)
            offset = _count(qp.get("offset"), 0, 10**9)
            out = store.list_runs(aid, limit=limit, offset=offset)
            return {"runs": [public_run(r) for r in out["runs"]], "total": out["total"]}

        out = await _run(_page)
        return out if isinstance(out, JSONResponse) else _json(out)
