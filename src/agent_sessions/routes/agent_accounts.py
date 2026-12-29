"""Agent account routes (#1820 P1a). All are the signed-in admin's; writes need the CSRF token.

* ``GET    /api/agent-accounts`` — every agent that holds several accounts, with its pool: ids,
  labels, the new-session pick and each home's problems. Never a path, never anything the vendor
  wrote, and nothing is spawned.
* ``POST   /api/agent-accounts/{engine}`` ``{label}`` — add an account and build its home.
* ``PATCH  /api/agent-accounts/{engine}/{account}`` ``{label}`` — rename it.
* ``DELETE /api/agent-accounts/{engine}/{account}`` — forget it. Its home stays on disk.
* ``PUT    /api/agent-accounts/{engine}/order`` ``{order}`` — the pool's order.
* ``PUT    /api/agent-accounts/{engine}/new-sessions`` ``{account}`` — an account id (never
  ``default``, #2499): what NEW sessions of this agent start on.
* ``POST   /api/agent-accounts/{engine}/adopt`` ``{label}`` — adopt the default login into a new
  account by moving its login file (#2499, `agent_account_adopt`); finishes an interrupted one.
  Answers the listing, the new account and a status check of it.
* ``GET    /api/agent-accounts/{engine}/session-account?key=`` — the login a session runs on
  (id + label, ``default`` for the default login), for its Sign-in button (#2515).
* ``POST   /api/agent-accounts/{engine}/{account}/status`` — ask the vendor's status command
  whether it is signed in (a subprocess: a POST, like the usage refresh).
* ``POST   /api/agent-accounts/{engine}/{account}/signin/cancel`` — end a running sign-in.
* ``POST   /api/agent-accounts/{engine}/{account}/signin/callback`` — deliver a loopback
  sign-in's callback address from this host (#2106).
* ``WS     /ws/agent-accounts/{engine}/{account}/signin`` — the vendor's own sign-in, on a PTY
  that is no session (`agent_account_signin`).

An agent whose manifest declares no account kind answers 404 on every per-agent route.
"""

from __future__ import annotations

import asyncio
import functools
import json

from fastapi import Depends, FastAPI, Request, WebSocket

from .. import agent_account_adopt, agent_account_signin, agent_account_store, view_text
from ..api_errors import api_error, from_exception
from ..auth import origin_matches, session_uid
from ..engines import registry
from ..plugins import signin_callback

MAX_BODY = 4096


def _provider(engine: str):
    prov = registry.get(engine)
    if (
        prov is None
        or agent_account_store.agent_accounts.recipe(
            getattr(prov.manifest, "accounts_kind", "none")
        )
        is None
    ):
        raise api_error(404, "errors.agentAccounts.noAccounts")
    return prov


async def _body(request: Request, *, required: set[str]) -> dict:
    data = await request.body()
    if len(data) > MAX_BODY:
        raise api_error(413, "errors.agentAccounts.tooLarge")
    try:
        value = json.loads(data or b"{}")
    except (ValueError, UnicodeError):
        raise api_error(422, "errors.agentAccounts.invalidRequest") from None
    if not isinstance(value, dict) or set(value) != required:
        raise api_error(422, "errors.agentAccounts.unexpectedFields")
    return value


async def _call(fn, *args):
    # A refusal, a listing's error and each home's problems in the reader's language (#2614 L2 F).
    try:
        return view_text.localize(await asyncio.to_thread(functools.partial(fn, *args)))
    except agent_account_store.StoreError as exc:
        raise from_exception(409, exc) from None


def register(app: FastAPI, *, logged_in, csrf_guard, cfg, must_change) -> None:
    read = [Depends(logged_in)]
    write = [Depends(logged_in), Depends(csrf_guard)]

    @app.get("/api/agent-accounts", dependencies=read)
    async def list_accounts():
        provs = [
            p
            for p in registry.present_providers()
            if agent_account_store.agent_accounts.recipe(
                getattr(p.manifest, "accounts_kind", "none")
            )
            is not None
        ]
        return {"agents": [await _call(agent_account_store.listing, p) for p in provs]}

    @app.get("/api/agent-accounts/{engine}/session-account", dependencies=read)
    async def session_account(engine: str, key: str):
        # #2515: the login a session's Sign-in button signs in. Id and label only.
        prov = _provider(engine)
        return await _call(agent_account_store.session_account, prov, key)

    @app.post("/api/agent-accounts/{engine}", dependencies=write)
    async def add_account(engine: str, request: Request):
        prov = _provider(engine)
        body = await _body(request, required={"label"})
        return await _call(agent_account_store.add, prov, body["label"])

    @app.post("/api/agent-accounts/{engine}/adopt", dependencies=write)
    async def adopt_default_login(engine: str, request: Request):
        # #2499: the default login becomes a named account, its login file moved, never copied.
        prov = _provider(engine)
        body = await _body(request, required={"label"})
        if agent_account_signin.running(prov.engine_id, agent_account_store.DEFAULT):
            raise api_error(409, "errors.agentAccounts.signinRunningDefault")
        acc = await _call(agent_account_adopt.adopt, prov, body["label"])
        signed = await _call(agent_account_store.signed_in, prov, acc["id"])
        listing = await _call(agent_account_store.listing, prov)
        return {**listing, "adopted": acc, "signed_in": signed}

    @app.put("/api/agent-accounts/{engine}/order", dependencies=write)
    async def reorder_accounts(engine: str, request: Request):
        prov = _provider(engine)
        body = await _body(request, required={"order"})
        await _call(agent_account_store.reorder, prov, body["order"])
        return await _call(agent_account_store.listing, prov)

    @app.put("/api/agent-accounts/{engine}/new-sessions", dependencies=write)
    async def set_new_sessions(engine: str, request: Request):
        prov = _provider(engine)
        body = await _body(request, required={"account"})
        await _call(agent_account_store.set_new_sessions, prov, body["account"])
        return await _call(agent_account_store.listing, prov)

    @app.patch("/api/agent-accounts/{engine}/{account}", dependencies=write)
    async def rename_account(engine: str, account: str, request: Request):
        prov = _provider(engine)
        body = await _body(request, required={"label"})
        await _call(agent_account_store.rename, prov, account, body["label"])
        return await _call(agent_account_store.listing, prov)

    @app.delete("/api/agent-accounts/{engine}/{account}", dependencies=write)
    async def remove_account(engine: str, account: str):
        prov = _provider(engine)
        if agent_account_signin.running(prov.engine_id, account):
            raise api_error(409, "errors.agentAccounts.signinRunning")
        await _call(agent_account_store.remove, prov, account)
        return await _call(agent_account_store.listing, prov)

    @app.post("/api/agent-accounts/{engine}/{account}/status", dependencies=write)
    async def account_status(engine: str, account: str):
        prov = _provider(engine)
        return {"signed_in": await _call(agent_account_store.signed_in, prov, account)}

    @app.post("/api/agent-accounts/{engine}/{account}/signin/cancel", dependencies=write)
    async def cancel_signin(engine: str, account: str):
        prov = _provider(engine)
        return {"closed": await agent_account_signin.close(prov.engine_id, account)}

    @app.post("/api/agent-accounts/{engine}/{account}/signin/callback", dependencies=write)
    async def signin_callback_route(engine: str, account: str, request: Request):
        # #2106: deliver a loopback sign-in's callback address to this account's running sign-in.
        prov = _provider(engine)
        body = await _body(request, required={"url"})
        try:
            status = await agent_account_signin.callback(prov.engine_id, account, body["url"])
        except signin_callback.CallbackError as exc:
            raise from_exception(422, exc) from None
        return {"delivered": True, "status": status}

    @app.websocket("/ws/agent-accounts/{engine}/{account}/signin")
    async def account_signin_socket(ws: WebSocket, engine: str, account: str):
        if session_uid(cfg, ws) != cfg.username or not origin_matches(cfg, ws) or must_change["v"]:
            await ws.close(code=4403)
            return
        prov = registry.get(engine)
        if (
            prov is None
            or agent_account_store.agent_accounts.recipe(
                getattr(prov.manifest, "accounts_kind", "none")
            )
            is None
        ):
            await ws.close(code=4404)
            return
        await ws.accept()
        await agent_account_signin.serve(ws, prov, account)
