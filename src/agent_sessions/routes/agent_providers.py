"""Agent provider routes (#2591). All are the signed-in admin's, and every one is a POST/PUT/DELETE
with the CSRF token: even a read starts the agent's own server process (like the account status
check), so a cross-site navigation can never spawn one.

* ``POST   /api/agent-providers/{engine}`` — connected providers and their keys (never a key
  value), every provider on offer, the models on offer and the default model.
* ``POST   /api/agent-providers/{engine}/integrations/{integration}`` — one provider's connect
  methods and the fields each asks for.
* ``POST   /api/agent-providers/{engine}/integrations/{integration}/key``
  ``{key, label?, answers?}`` — connect with a key. Answers the fresh overview.
* ``POST   /api/agent-providers/{engine}/integrations/{integration}/signin``
  ``{method, label?, answers?}`` — start a sign-in: ``{attempt, url, instructions, mode,
  expires_at}``. Supersedes the agent's previous sign-in.
* ``POST   /api/agent-providers/{engine}/signin/status`` ``{attempt}`` — pending/complete/failed.
* ``POST   /api/agent-providers/{engine}/signin/complete`` ``{attempt, code}`` — a pasted code.
* ``POST   /api/agent-providers/{engine}/signin/cancel`` ``{attempt}``.
* ``POST   /api/agent-providers/{engine}/credentials/{credential}/activate`` — make a key active.
* ``DELETE /api/agent-providers/{engine}/credentials/{credential}`` — remove a key.
* ``PUT    /api/agent-providers/{engine}/default-model`` ``{model}`` — the default for new sessions.
* ``POST   /api/agent-providers/{engine}/custom`` ``{name, base_url, models, key?}`` — add an
  OpenAI-compatible provider (#2865). ``models`` is ``[{id, context?, output?}]``.
* ``POST   /api/agent-providers/{engine}/custom-models`` ``{base_url, key?, provider?}`` — the
  model ids that server lists; ``provider`` reuses that provider's saved key at its own origin.
* ``PUT    /api/agent-providers/{engine}/custom/{provider}``
  ``{name, base_url, models, key_action, key?}`` — ``keep`` / ``replace`` / ``remove`` the key.
* ``DELETE /api/agent-providers/{engine}/custom/{provider}``.

An agent whose manifest declares no ``providers.kind`` answers 404 on every route. The attempt
token travels in bodies only, never in a URL (access logs).
"""

from __future__ import annotations

import json

from fastapi import Depends, FastAPI, Request

from .. import agent_providers
from ..api_errors import api_error, from_said
from ..engines import registry

MAX_BODY = 16 * 1024
MAX_CUSTOM_BODY = 128 * 1024  # up to 200 models with their limits


def _provider(engine: str):
    prov = registry.get(engine)
    if prov is None or getattr(prov.manifest, "providers_kind", "none") == "none":
        raise api_error(404, "errors.agentProviders.noProviders")
    return prov


async def _body(
    request: Request,
    *,
    required: set[str],
    optional: frozenset = frozenset(),
    limit: int = MAX_BODY,
):
    data = await request.body()
    if len(data) > limit:
        raise api_error(413, "errors.agentProviders.tooLarge")
    try:
        value = json.loads(data or b"{}")
    except (ValueError, UnicodeError):
        raise api_error(422, "errors.agentProviders.invalidRequest") from None
    if not isinstance(value, dict) or not required <= set(value) <= required | optional:
        raise api_error(422, "errors.agentProviders.unexpectedFields")
    return value


async def _run(coro):
    try:
        return await coro
    except agent_providers.ProvidersError as exc:
        raise from_said(exc.status, exc.detail) from None  # in the reader's language (#2614 L2 F)


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    write = [Depends(logged_in), Depends(csrf_guard)]
    base = "/api/agent-providers/{engine}"

    @app.post(base, dependencies=write)
    async def providers_overview(engine: str):
        return await _run(agent_providers.overview(_provider(engine)))

    @app.post(base + "/integrations/{integration}", dependencies=write)
    async def provider_integration(engine: str, integration: str):
        return await _run(agent_providers.integration(_provider(engine), integration))

    @app.post(base + "/integrations/{integration}/key", dependencies=write)
    async def provider_connect_key(engine: str, integration: str, request: Request):
        prov = _provider(engine)
        b = await _body(request, required={"key"}, optional=frozenset({"label", "answers"}))
        return await _run(
            agent_providers.connect_key(
                prov, integration, b["key"], b.get("label"), b.get("answers")
            )
        )

    @app.post(base + "/integrations/{integration}/signin", dependencies=write)
    async def provider_begin_signin(engine: str, integration: str, request: Request):
        prov = _provider(engine)
        b = await _body(request, required={"method"}, optional=frozenset({"label", "answers"}))
        return await _run(
            agent_providers.begin_oauth(
                prov, integration, b["method"], b.get("answers"), b.get("label")
            )
        )

    @app.post(base + "/signin/status", dependencies=write)
    async def provider_signin_status(engine: str, request: Request):
        prov = _provider(engine)
        b = await _body(request, required={"attempt"})
        return await _run(agent_providers.oauth_status(prov, b["attempt"]))

    @app.post(base + "/signin/complete", dependencies=write)
    async def provider_signin_complete(engine: str, request: Request):
        prov = _provider(engine)
        b = await _body(request, required={"attempt", "code"})
        return await _run(agent_providers.complete_oauth(prov, b["attempt"], b["code"]))

    @app.post(base + "/signin/cancel", dependencies=write)
    async def provider_signin_cancel(engine: str, request: Request):
        prov = _provider(engine)
        b = await _body(request, required={"attempt"})
        await _run(agent_providers.cancel_oauth(prov, b["attempt"]))
        return {"ok": True}

    @app.post(base + "/credentials/{credential}/activate", dependencies=write)
    async def provider_activate(engine: str, credential: str):
        return await _run(agent_providers.activate(_provider(engine), credential))

    @app.delete(base + "/credentials/{credential}", dependencies=write)
    async def provider_remove(engine: str, credential: str):
        return await _run(agent_providers.remove(_provider(engine), credential))

    @app.put(base + "/default-model", dependencies=write)
    async def provider_default_model(engine: str, request: Request):
        prov = _provider(engine)
        b = await _body(request, required={"model"})
        return await _run(agent_providers.set_default_model(prov, b["model"]))

    @app.post(base + "/custom", dependencies=write)
    async def provider_custom_create(engine: str, request: Request):
        prov = _provider(engine)
        b = await _body(
            request,
            required={"name", "base_url", "models"},
            optional=frozenset({"key"}),
            limit=MAX_CUSTOM_BODY,
        )
        return await _run(
            agent_providers.create_custom(prov, b["name"], b["base_url"], b.get("key"), b["models"])
        )

    @app.post(base + "/custom-models", dependencies=write)
    async def provider_custom_models(engine: str, request: Request):
        prov = _provider(engine)
        b = await _body(request, required={"base_url"}, optional=frozenset({"key", "provider"}))
        return await _run(
            agent_providers.load_custom_models(prov, b["base_url"], b.get("key"), b.get("provider"))
        )

    @app.put(base + "/custom/{provider}", dependencies=write)
    async def provider_custom_update(engine: str, provider: str, request: Request):
        prov = _provider(engine)
        b = await _body(
            request,
            required={"name", "base_url", "models", "key_action"},
            optional=frozenset({"key"}),
            limit=MAX_CUSTOM_BODY,
        )
        return await _run(
            agent_providers.update_custom(
                prov, provider, b["name"], b["base_url"], b["key_action"], b.get("key"), b["models"]
            )
        )

    @app.delete(base + "/custom/{provider}", dependencies=write)
    async def provider_custom_remove(engine: str, provider: str):
        return await _run(agent_providers.remove_custom(_provider(engine), provider))
