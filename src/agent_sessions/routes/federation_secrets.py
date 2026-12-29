"""Operator routes for secrets delivered to a paired instance (#2500 P1).

The minimal server surface P1 needs; the UI is P2. A session for reads; every write also needs
``csrf_guard`` (which carries the Origin check). There is still no federation HTTP route on the
wire: the peer reaches these features only through the verbs in ``federation/verbs.py``.

**Owner** (this instance shares a secret):

* ``GET  /api/federation/variable-grants[?peer=<peer_id>]`` — the variable grants with the peer
  copy's status (``pending``, ``delivered``, ``revoking`` until ``latest_deletion_at``,
  ``deleted``, ``lapsed``). Never a value or a digest.
* ``POST /api/federation/variable-grants`` — ``{variable_id, peer_id, expires_in?,
  lease_seconds?, accept_risk: true}``: share ONE global secret at level ``use``.
* ``POST /api/federation/variable-grants/{grant_id}/revoke`` — end it (narrows).
* ``GET  /api/federation/variable-grants/{grant_id}/events`` — its audit: deliveries,
  acknowledgements, renewals, revocations.

**Receiver** (a peer shared a secret with this instance):

* ``GET    /api/federation/shared-variables`` — the delivered copies, their state, lease and
  bindings, and per peer the last refusal the operator can act on (``clock_skew``,
  ``too_late``; in memory, cleared by the next frame applied). Never a value.
* ``PUT    /api/federation/shared-variables/{mirror_id}/bindings/{project_id}`` — ``{name,
  agent_access?}``: bind into one project; ``agent_access`` is off unless ``true``.
* ``DELETE /api/federation/shared-variables/{mirror_id}/bindings/{project_id}`` — unbind
  (narrows).
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import error_text
from ..error_text import said
from ..federation import identity, secret_delivery, store
from ..federation.service import Federation, FederationError
from . import federation as fed_routes

PREFIX = fed_routes.PREFIX


def register(app: FastAPI, *, federation: Federation, logged_in, csrf_guard) -> None:
    def guarded(fn, status: int = 200):
        async def run(*args, **kwargs):
            try:
                return fed_routes._json(await fn(*args, **kwargs), status)
            except FederationError as exc:
                return fed_routes._error(exc)
            except secret_delivery.DeliveryError as exc:
                return fed_routes._said_json({"detail": exc.detail, "code": exc.code}, exc.status)
            except secret_delivery.Refusal:
                busy = said("busy — try again", "errorsFederation.routeSecrets.busy")
                return fed_routes._said_json({"detail": busy, "code": "busy"}, 503)
            except store.StoreBusy as exc:
                return fed_routes._said_json(
                    {"detail": error_text.of(exc), "code": "busy"}, exc.status
                )
            except store.StoreError as exc:
                return fed_routes._said_json(
                    {"detail": error_text.of(exc), "code": "store"}, exc.status
                )

        return run

    def _kick(peer_id: str) -> None:
        if federation.channel_for(peer_id) is not None:
            federation.secrets.kick(peer_id)

    @app.get(f"{PREFIX}/variable-grants", dependencies=[Depends(logged_in)])
    async def variable_grants(peer: str = "") -> JSONResponse:
        def read() -> dict:
            if peer and not identity.PEER_ID_RE.fullmatch(peer):
                raise FederationError(
                    "not_found",
                    said("unknown peer", "errorsFederation.common.unknownPeer"),
                    status=404,
                )
            rows = secret_delivery.list_grants(federation.store, peer or None)
            now = secret_delivery._wall()
            return {
                "grants": [secret_delivery.public(g, now) for g in rows],
                "risk": secret_delivery.RISK,
                "level": secret_delivery.LEVEL,
                "value_max_bytes": secret_delivery.VALUE_MAX_BYTES,
                "default_expires_in": secret_delivery.EXPIRY_DEFAULT_S,
                "max_expires_in": secret_delivery.EXPIRY_MAX_S,
                "default_lease_seconds": secret_delivery.LEASE_DEFAULT_S,
                "max_lease_seconds": secret_delivery.LEASE_MAX_S,
                "deletion_slack_s": secret_delivery.DELETION_SLACK_S,
            }

        async def run() -> dict:
            return await asyncio.to_thread(read)

        return await guarded(run)()

    @app.post(f"{PREFIX}/variable-grants", dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def variable_grant_create(request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await fed_routes._body(request)
            unknown = set(body) - {
                "variable_id",
                "peer_id",
                "expires_in",
                "lease_seconds",
                "accept_risk",
            }
            if unknown:
                raise FederationError(
                    "invalid", said("unknown fields", "errorsFederation.routeSecrets.unknownFields")
                )
            grant = await asyncio.to_thread(
                lambda: secret_delivery.create_variable_grant(
                    federation.store,
                    variable_id=body.get("variable_id"),
                    peer_id=body.get("peer_id"),
                    expires_in=body.get("expires_in"),
                    lease_seconds=body.get("lease_seconds"),
                    accept_risk=body.get("accept_risk", False),
                )
            )
            _kick(grant.peer_id)
            return {"grant": secret_delivery.public(grant)}

        return await guarded(run, 201)()

    @app.post(
        f"{PREFIX}/variable-grants/{{grant_id}}/revoke",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def variable_grant_revoke(grant_id: str) -> JSONResponse:
        async def run() -> dict:
            grant = await asyncio.to_thread(
                secret_delivery.revoke_variable_grant, federation.store, grant_id
            )
            _kick(grant.peer_id)
            return {"grant": secret_delivery.public(grant)}

        return await guarded(run)()

    @app.get(f"{PREFIX}/variable-grants/{{grant_id}}/events", dependencies=[Depends(logged_in)])
    async def variable_grant_events(grant_id: str) -> JSONResponse:
        def read() -> dict:
            if secret_delivery.get_grant(federation.store, grant_id) is None:
                raise FederationError(
                    "not_found",
                    said("unknown grant", "errorsFederation.common.unknownGrant"),
                    status=404,
                )
            return {"events": secret_delivery.grant_events(federation.store, grant_id)}

        async def run() -> dict:
            return await asyncio.to_thread(read)

        return await guarded(run)()

    @app.get(f"{PREFIX}/shared-variables", dependencies=[Depends(logged_in)])
    async def shared_variables() -> JSONResponse:
        async def run() -> dict:
            rows = await asyncio.to_thread(secret_delivery.received, federation.store)
            return {"variables": rows, "refusals": secret_delivery.refusals(federation.store)}

        return await guarded(run)()

    @app.put(
        f"{PREFIX}/shared-variables/{{mirror_id}}/bindings/{{project_id}}",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def shared_variable_bind(mirror_id: str, project_id: str, request: Request):
        async def run() -> dict:
            body = await fed_routes._body(request)
            if set(body) - {"name", "agent_access"}:
                raise FederationError(
                    "invalid", said("unknown fields", "errorsFederation.routeSecrets.unknownFields")
                )
            view = await asyncio.to_thread(
                lambda: secret_delivery.bind(
                    federation.store,
                    mirror_id,
                    project_id,
                    name=body.get("name"),
                    agent_access=body.get("agent_access", False),
                )
            )
            federation.secrets_changed()
            return {"variable": view}

        return await guarded(run)()

    @app.delete(
        f"{PREFIX}/shared-variables/{{mirror_id}}/bindings/{{project_id}}",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def shared_variable_unbind(mirror_id: str, project_id: str) -> JSONResponse:
        async def run() -> dict:
            await asyncio.to_thread(secret_delivery.unbind, federation.store, mirror_id, project_id)
            federation.secrets_changed()
            return {}

        return await guarded(run)()
