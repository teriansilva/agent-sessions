"""Project MCP server routes (#2163): the Library's registry, per-project enablement and checks.

Every route is authenticated; every mutation also passes the CSRF + Origin guard. No response
ever carries a credential value: a server record holds only variable NAMES, and a check's
details passed `mcp_check.withhold` before they were stored.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from collections.abc import Callable

from fastapi import Depends, FastAPI, Query, Request, Response
from fastapi.responses import JSONResponse

from .. import (
    brand,
    error_text,
    mcp_check,
    mcp_gitsource,
    mcp_install,
    mcp_jobs,
    mcp_oauth,
    mcp_registry,
    mcp_updates,
    projects,
    template_vars,
    view_text,
)
from ..error_text import said
from .templates import _err, _expected, _json_object
from .templates import _json as _plain_json
from .upload import NO_STORE

#: One part of the list (`?from=`), in bytes and rows: half of what an in-process read keeps
#: (`asgi_call.RESPONSE_MAX`), so HQ reads any number of servers of any size.
PART_BYTES_MAX = 512 * 1024
PART_ROWS_MAX = 100

_check_locks: dict[tuple[str, str], asyncio.Lock] = {}


def _json(payload: object, status: int = 200) -> JSONResponse:
    """`templates._json` with the sentences of ours in it in the reader's language (#2614 L2 F):
    a refusal, an operation's error, a check's steps, an update's error. English for HQ."""
    return _plain_json(view_text.localize(payload), status)


def _error(e: mcp_registry.RegistryError) -> JSONResponse:
    status = (
        404
        if isinstance(e, mcp_registry.NotFound)
        else 409
        if isinstance(e, mcp_registry.Conflict)
        else 422
    )
    # The refusal's sentence in the reader's language (#2614 L2 F); English for HQ. A page that
    # acts on what was refused reads its ``code`` (and ``concerns``), never the words (#2933).
    body: dict = {"detail": error_text.of(e)}
    if e.refusal:
        body["code"] = e.refusal
        if e.concerns:
            body["concerns"] = e.concerns
    return JSONResponse(view_text.localize(body), status_code=status, headers=NO_STORE)


async def _run(fn: Callable, *args):
    try:
        return await asyncio.to_thread(fn, *args)
    except mcp_registry.RegistryError as e:
        return _error(e)


def _project_ids() -> list[str]:
    return [pid for pid, p in projects.load().items() if not getattr(p, "archived", False)]


def _wants_sign_in(st: dict) -> bool:
    """A signed-in server (#2472) that is signed out, or whose provider refused the renewal."""
    signed = st.get("sign_in")
    return signed is not None and (not signed["signed_in"] or bool(signed.get("needs_sign_in")))


def _summary(
    rec: dict,
    project: str | None = None,
    *,
    updates: dict | None = None,
    ids: list[str] | None = None,
    now: mcp_registry.Reading | None = None,
) -> dict:
    """An index row: the record plus what the list shows (tools, projects, state).

    With ``project`` (a project page's read, #2163 P2) the row also carries ``project``: that one
    project's status row, computed by the same ``mcp_registry.status`` as the server page's.
    A list passes the projects and one reading of the stores for all its rows."""
    ids = _project_ids() if ids is None else ids
    now = now or mcp_registry.reading()
    st = mcp_registry.status(rec, ids, now=now)
    rows = st["projects"]
    extra: dict = {}
    if project is not None:
        mine = next((r for r in rows if r["project_id"] == project), None)
        if mine is None:  # an archived project: not in the live set, still has a page
            mine = mcp_registry.status(rec, [project], now=now)["projects"][0]
        extra["project"] = mine
    enabled = [r for r in rows if r["enabled"]]
    tools = 0
    for c in reversed(now.checks.get(rec["id"], [])):
        if c["outcome"] == "passed" and c["rev"] == rec["rev"]:
            tools = len(c["tools"])
            break
    if not rec["enabled"]:
        state = {"kind": "disabled"}
    elif any(r["check"] == "failed" for r in enabled):
        failing = [r["project_id"] for r in enabled if r["check"] == "failed"]
        state = {"kind": "failing", "projects": failing}
    elif enabled and _wants_sign_in(st):
        # #2472: one sign-in per server, so this is the server's state, not a project's.
        state = {"kind": "needs_sign_in"}
    elif any(r["credentials"] == "missing" for r in enabled):
        state = {
            "kind": "needs_credentials",
            "projects": [r["project_id"] for r in enabled if r["credentials"] == "missing"],
        }
    elif any(r["check"] in ("stale", "not_run") for r in enabled):
        state = {
            "kind": "needs_check",
            "projects": [r["project_id"] for r in enabled if r["check"] in ("stale", "not_run")],
        }
    elif enabled:
        state = {"kind": "ready"}
    else:
        state = {"kind": "not_enabled"}
    return {
        **mcp_registry.public(rec),
        "tool_count": tools,
        "enabled_projects": [r["project_id"] for r in enabled],
        "project_count": len(ids),
        "state": state,
        # #2431: "newer version available", from the cache only (never a network read here).
        "update": mcp_updates.shown(mcp_updates.view(rec, store=updates)),
        **extra,
    }


def _detail(sid: str) -> dict:
    rec = mcp_registry.get(sid)
    return {
        "server": _summary(rec),
        "status": mcp_registry.status(rec, _project_ids()),
        "checks": [mcp_check.shown(c) for c in mcp_registry.checks(sid)[::-1]],
    }


async def _checked(sid: str, scope: str) -> dict | None:
    """One check of server ``sid`` for ``scope``, under that pair's lock: the settled row, or None
    when a check of the same pair is already running."""
    lock = _check_locks.setdefault((sid, scope), asyncio.Lock())
    if lock.locked():
        return None
    async with lock:
        return await mcp_check.run_check(sid, scope)


def _unchecked_projects(sid: str) -> list[str]:
    """The projects server ``sid`` is enabled for that hold its credentials but have no passing
    check for their current set: a launch there does not get the server."""
    rows = mcp_registry.status(mcp_registry.get(sid), _project_ids())["projects"]
    return [
        r["project_id"]
        for r in rows
        if r["enabled"] and r["credentials"] != "missing" and r["check"] != "passed"
    ]


async def _check_after_sign_in(sid: str) -> bool:
    """Check a server that was just signed in to. A new sign-in is a new grant, so every passing
    check went stale with it, and no launch gets the server until a check passes again. Waiting
    for the operator to press Check left every session started in between without it, silently.
    So the sign-in runs the checks Check all would: the shared scope, then each enabled project
    still without a passing check. True when the shared check passed and no enabled project is
    left without one."""
    try:
        shared = await _checked(sid, mcp_registry.SHARED)
        for pid in await asyncio.to_thread(_unchecked_projects, sid):
            await _checked(sid, pid)
        left = await asyncio.to_thread(_unchecked_projects, sid)
    except mcp_registry.RegistryError:
        return False
    return shared is not None and shared["outcome"] == "passed" and not left


def _started(op: mcp_jobs.Operation) -> JSONResponse:
    return JSONResponse(view_text.localize(op.view()), status_code=202, headers=NO_STORE)


def register(app: FastAPI, *, logged_in, csrf_guard, session_of=None) -> None:
    def _session(request: Request) -> str:
        """What a pending sign-in is bound to: a digest of this browser session's own secret.
        Without one there is no sign-in."""
        raw = session_of(request) if session_of is not None else None
        if not raw:
            raise _err(
                401,
                said(
                    brand.named("sign in to {product} first"),
                    "errorsMcp.server.signInFirst",
                    product=brand.current().name,
                ),
            )
        return hashlib.sha256(("mcp-sign-in:" + raw).encode()).hexdigest()

    @app.post("/api/mcp/sign-in-probe")
    async def probe_sign_in(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Whether the remote server at ``url`` asks for a sign-in (#2472): one unauthenticated
        request to the address the operator typed, before anything is registered. The wizard
        uses the answer to offer a Sign in setting. Nothing is stored."""
        payload = await _json_object(request)
        if set(payload) != {"url"}:
            raise _err(422, 'send {"url": <the server\'s address>}')

        def run():
            url = mcp_registry.validate_url(payload["url"])
            try:
                mcp_oauth.probe(url)
            except mcp_oauth.Refused:
                return {"asks_for_sign_in": False}
            return {"asks_for_sign_in": True}

        result = await _run(run)
        return result if isinstance(result, Response) else _json(result)

    @app.post("/api/mcp/servers/{sid}/sign-in")
    async def start_sign_in(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Start signing in to a remote server (#2472): discovery, client registration and a
        staged PKCE request. The answer is the provider's page for the operator's browser; the
        sign-in is completed by `sign_in_callback`, from the page the provider returns to."""
        session = _session(request)

        def run():
            rec = mcp_registry.get(sid)
            if mcp_registry.sign_in_setting(rec) is None:
                raise mcp_registry.RegistryError(
                    said("this server has no sign-in setting", "errorsMcp.server.noSignInSetting")
                )
            origin = os.environ.get("AGENT_SESSIONS_ORIGIN") or ""
            try:
                url = mcp_oauth.begin(
                    sid,
                    rec["rev"],
                    rec["source"]["url"],
                    session,
                    origin,
                    mcp_registry.grant_basis(rec),
                )
            except mcp_oauth.Refused as e:
                raise mcp_registry.RegistryError(error_text.of(e)) from None
            return {"authorize_url": url}

        result = await _run(run)
        return result if isinstance(result, Response) else _json(result)

    @app.post("/api/mcp/oauth/callback")
    async def sign_in_callback(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Complete a sign-in (#2472). The provider sends the browser back to the app's own page
        (`mcp_oauth.CALLBACK_PATH`), which posts what its address carried: ``{state, code}`` or
        ``{state, error}``. A mutation like any other (CSRF + Origin), and the single-use
        ``state`` is bound to this browser session and to the server's revision. The answer is
        the server to show and a fixed outcome word; never the provider's text, never a value.

        A kept sign-in is checked before the answer (`_check_after_sign_in`): ``ok`` means the
        new grant passed and launches get the server again, ``unchecked`` that it is signed in
        but no launch gets it until a check passes."""
        payload = await _json_object(request)
        if not {"state"} <= set(payload) <= {"state", "code", "error"}:
            raise _err(422, 'send {"state": …, "code": …}')
        session = _session(request)

        def run() -> dict:
            try:
                pending = mcp_oauth.take(payload.get("state"), session)
            except mcp_oauth.Refused:
                return {"server_id": None, "outcome": "expired"}
            sid = pending.server_id
            if payload.get("error") or not payload.get("code"):
                return {"server_id": sid, "outcome": "declined"}
            try:
                grant = mcp_oauth.exchange(pending, payload.get("code"))
            except mcp_oauth.Refused:
                return {"server_id": sid, "outcome": "refused"}
            try:
                mcp_registry.store_grant(sid, pending.server_rev, grant, pending.basis)
            except Exception as e:
                # Nothing was kept: forget the token and give the grant back to the provider,
                # whatever went wrong (an unexpected error must not leave a live grant behind).
                mcp_oauth.purge(grant["grant_id"])
                mcp_oauth.revoke(grant)
                if isinstance(e, mcp_registry.GrantStoreBusy):
                    return {"server_id": sid, "outcome": "busy"}
                if isinstance(e, mcp_registry.RegistryError):
                    return {"server_id": sid, "outcome": "changed"}
                raise
            return {"server_id": sid, "outcome": "ok"}

        result = await asyncio.to_thread(run)
        if result["outcome"] == "ok" and not await _check_after_sign_in(result["server_id"]):
            result = {**result, "outcome": "unchecked"}
        return _json(result)

    @app.post("/api/mcp/servers/{sid}/sign-out")
    async def sign_out(
        sid: str,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """End a server's sign-in: cleared here first, then revoked at the provider, best
        effort. ``revoked`` says whether the provider confirmed."""

        def run():
            outcome = mcp_registry.sign_out(sid)
            return {**_detail(sid), **outcome}

        result = await _run(run)
        return result if isinstance(result, Response) else _json(result)

    @app.get("/api/mcp/servers")
    async def list_servers(
        project: str | None = None,
        name: str | None = None,
        start: int | None = Query(None, alias="from", ge=0),
        _user: str = Depends(logged_in),
    ):
        """Every server. ``name``: only the one with that name. ``from``: one part of the list from
        that place on, with the whole count and ``next_from`` while something is left."""

        def run():
            if project is not None and project not in projects.load():
                raise mcp_registry.NotFound(
                    said("No such project.", "errorsMcp.server.noSuchProject")
                )
            now, ids = mcp_registry.reading(), _project_ids()
            updates = mcp_updates.snapshot()
            recs = [r for r in now.servers if name is None or r["name"] == name]

            def row(rec: dict) -> dict:
                return _summary(rec, project, updates=updates, ids=ids, now=now)

            if start is None:
                return {"servers": [row(r) for r in recs]}
            rows, used = [], 0
            for rec in recs[start : start + PART_ROWS_MAX]:
                one = row(rec)
                used += len(json.dumps(one, ensure_ascii=False).encode("utf-8", "replace"))
                if rows and used > PART_BYTES_MAX:
                    break
                rows.append(one)
            after = start + len(rows)
            more = {"next_from": after} if after < len(recs) else {}
            return {"servers": rows, "total": len(recs), **more}

        result = await _run(run)
        return result if isinstance(result, Response) else _json(result)

    @app.post("/api/mcp/servers", status_code=201)
    async def create_server(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ):
        """Register a server. ``resolution_id`` (#2353) binds a link's server-held resolution:
        its source and display-only origin are persisted together, a different ``source`` is a
        409, and an unknown or expired id is a 404 (resolve the link again). ``origin`` itself is
        never accepted from a client (422)."""
        payload = await _json_object(request)
        if "origin" in payload:
            raise _err(422, "origin comes only from a resolved link: send its resolution_id")
        rid = payload.pop("resolution_id", None)

        def run():
            if rid is None:
                return mcp_registry.create(payload)
            bound = mcp_jobs.resolution(rid)
            rec = mcp_registry.create(payload, resolution=bound)
            mcp_jobs.consume(rid)
            return rec

        result = await _run(run)
        return result if isinstance(result, Response) else _json(_summary(result), 201)

    @app.post("/api/mcp/servers/{sid}/duplicate", status_code=201)
    async def duplicate_server(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """A copy of the server under a new name (#2430), each credential's variable optionally
        remapped to another Variables secret. Source, origin and install are copied server-side;
        projects, overrides and checks are not."""
        payload = await _json_object(request)
        expected = _expected(payload.pop("expected_updated_at", None))
        result = await _run(mcp_registry.duplicate, sid, payload, expected)
        return result if isinstance(result, Response) else _json(_summary(result), 201)

    @app.post("/api/mcp/servers/resolve-link")
    async def resolve_link(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ):
        """Start reading a repository link (#2353): the package its root declares, the published
        release, the registry's repository record matched to the link, then P1b's review of that
        release. A polled operation (`GET /api/mcp/operations/{request_id}`) that registers
        nothing; its result is the draft source, the origin and the facts, held server-side under
        its id for `create`'s ``resolution_id``."""
        payload = await _json_object(request)
        if set(payload) == {"server_id", "request_id"}:
            # Update from source (#2427): the link is the server's OWN recorded origin, never a
            # client's; the review is staged under that server's id.
            sid = payload["server_id"]
            try:
                rec = (
                    await asyncio.to_thread(mcp_registry.get, sid) if isinstance(sid, str) else None
                )
                if rec is None:
                    raise mcp_registry.NotFound(
                        said("No such MCP server.", "errorsMcp.server.noSuchServer")
                    )
                origin = rec.get("origin") or {}
                if not isinstance(origin.get("url"), str):
                    raise mcp_registry.RegistryError(
                        said(
                            "this server was not added from a repository link; update it by "
                            "version",
                            "errorsMcp.server.notFromLink",
                        )
                    )
                inst = rec.get("installed") or {}
                current = {
                    "source": rec["source"],
                    "origin": origin,
                    "installed": inst.get("source") == rec["source"],
                }
                op = mcp_jobs.start_resolve(
                    payload["request_id"], origin["url"], mcp_gitsource.run,
                    update_of=rec["id"], current=current,
                )  # fmt: skip
            except mcp_registry.RegistryError as e:
                return _error(e)
            return _started(op)
        url = payload.get("url")
        if set(payload) != {"url", "request_id"} or not isinstance(url, str):
            raise _err(422, "send the repository link (url) and a request_id (a UUID)")
        try:
            op = mcp_jobs.start_resolve(payload["request_id"], url.strip(), mcp_gitsource.run)
        except mcp_registry.RegistryError as e:
            return _error(e)
        return _started(op)

    @app.get("/api/mcp/servers/{sid}")
    async def get_server(sid: str, _user: str = Depends(logged_in)):
        result = await _run(_detail, sid)
        return result if isinstance(result, Response) else _json(result)

    @app.patch("/api/mcp/servers/{sid}")
    async def update_server(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Change a server. ``resolution_id`` (Update from source, #2427) applies a re-read of this
        server's own link: source and origin are replaced together (409 when the resolution is
        another server's, 404 when it is gone); the new source is installed and checked again."""
        payload = await _json_object(request)
        if "origin" in payload:
            raise _err(422, "origin comes only from a resolved link: send its resolution_id")
        expected = _expected(payload.pop("expected_updated_at", None))
        rid = payload.pop("resolution_id", None)

        def run():
            if rid is None:
                return mcp_registry.update(sid, payload, expected)
            bound = mcp_jobs.resolution(rid)
            rec = mcp_registry.update(sid, payload, expected, resolution=bound)
            mcp_jobs.consume(rid)
            return rec

        result = await _run(run)
        return result if isinstance(result, Response) else _json(_summary(result))

    @app.put("/api/mcp/servers/{sid}/projects")
    async def put_projects(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        payload = await _json_object(request)
        expected = _expected(payload.pop("expected_updated_at", None))
        if set(payload) != {"projects"}:
            raise _err(422, "send projects and expected_updated_at")
        result = await _run(mcp_registry.set_projects, sid, payload["projects"], expected)
        return result if isinstance(result, Response) else _json(_summary(result))

    @app.post("/api/mcp/servers/{sid}/check")
    async def check_server(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        payload = await _json_object(request)
        scope = payload.get("scope")
        if set(payload) != {"scope"} or not isinstance(scope, str):
            raise _err(422, 'send {"scope": "shared" | <project id>}')
        if scope != mcp_registry.SHARED and scope not in await asyncio.to_thread(_project_ids):
            raise _err(422, said("no such project", "errorsMcp.server.noProject"))
        try:
            row = await _checked(sid, scope)
        except mcp_registry.RegistryError as e:
            return _error(e)
        if row is None:
            raise _err(
                409,
                said(
                    "a check of this server for this scope is already running",
                    "errorsMcp.server.checkRunning",
                ),
            )
        return _json(mcp_check.shown(row))

    @app.post("/api/mcp/servers/{sid}/review")
    async def review_server(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Start resolving a package server's exact version into a lock (an operation; poll
        `GET /api/mcp/operations/{request_id}`). Installs nothing; the result is what would run."""
        payload = await _json_object(request)
        if set(payload) != {"request_id"}:
            raise _err(422, "send a request_id (a UUID)")
        try:
            rec = await asyncio.to_thread(mcp_registry.get, sid)
            if rec["source"]["kind"] not in ("npm", "pypi", "go"):
                raise mcp_registry.RegistryError(
                    said("only a package server is reviewed", "errorsMcp.server.packageOnly")
                )
            op = mcp_jobs.start(
                sid, "review", payload["request_id"], lambda: mcp_install.review(rec)
            )
        except mcp_registry.RegistryError as e:
            return _error(e)
        return _started(op)

    @app.post("/api/mcp/servers/{sid}/install")
    async def install_server(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Start installing exactly the reviewed lock ``review_id`` (an operation; poll
        `GET /api/mcp/operations/{request_id}`); its result is the server's summary."""
        payload = await _json_object(request)
        if set(payload) != {"request_id", "review_id"}:
            raise _err(422, "send the review_id of a review and a request_id (a UUID)")
        review_id = payload["review_id"]

        def run() -> dict:
            installed = mcp_install.install(mcp_registry.get(sid), review_id)
            return _summary(mcp_registry.set_installed(sid, installed))

        try:
            await asyncio.to_thread(mcp_registry.get, sid)
            op = mcp_jobs.start(sid, "install", payload["request_id"], run)
        except mcp_registry.RegistryError as e:
            return _error(e)
        return _started(op)

    @app.post("/api/mcp/operations/{op_id}/stop")
    async def stop_operation(
        op_id: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ):
        """Stop reading a link (#2353): the fetch is killed and the resolution fails as stopped."""
        try:
            return _json(mcp_jobs.stop(op_id).view())
        except mcp_registry.RegistryError as e:
            return _error(e)

    @app.get("/api/mcp/operations/{op_id}")
    async def mcp_operation(op_id: str, _user: str = Depends(logged_in)):
        """A review or install operation: ``running``, then ``done`` with its result or
        ``failed`` with the reason in words."""
        try:
            return _json(mcp_jobs.get(op_id).view())
        except mcp_registry.RegistryError as e:
            return _error(e)

    @app.post("/api/mcp/servers/{sid}/updates/check")
    async def check_updates(
        sid: str,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Check for updates (#2431): read this server's registry now, in the background. Answers
        at once with the cached view (``checking`` while the read runs; the page re-reads the
        server). A server read in the last 10 minutes is not read again. Never installs."""

        def run():
            rec = mcp_registry.get(sid)
            if mcp_updates.identity(rec) is None:
                raise mcp_registry.RegistryError(
                    said(
                        "this server has no installed package version to compare",
                        "errorsMcp.server.noVersion",
                    )
                )
            started = mcp_updates.start(sid) is not None
            return started, mcp_updates.view(mcp_registry.get(sid))

        result = await _run(run)
        if isinstance(result, Response):
            return result
        started, view = result
        return JSONResponse(
            {"started": started, "update": view_text.localize(mcp_updates.shown(view))},
            status_code=202 if started else 200,
            headers=NO_STORE,
        )

    @app.delete("/api/mcp/servers/{sid}", status_code=204)
    async def delete_server(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        expected = _expected(request.query_params.get("expected_updated_at"))
        result = await _run(mcp_registry.delete, sid, expected)
        if not isinstance(result, Response):
            await asyncio.to_thread(mcp_updates.forget, sid)
        return (
            result if isinstance(result, Response) else Response(status_code=204, headers=NO_STORE)
        )

    @app.put("/api/mcp/servers/{sid}/projects/{pid}/credentials")
    async def put_own_credentials(
        sid: str,
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """A project's OWN values for credentials server ``sid`` names (#2163 P1c, the server
        page's "Use own credentials"). Each is stored as that project's secret under the
        variable's name (`template_vars.bind_project`), which resolution prefers over a shared
        value. Only variables the server names are accepted, so this route cannot write any other
        variable. Write-only: the answer is the server's detail, never a value."""
        payload = await _json_object(request)
        values = payload.get("values")
        create_only = payload.get("create_only", False)
        if (
            not {"values"} <= set(payload) <= {"values", "create_only"}
            or not isinstance(create_only, bool)
            or not isinstance(values, dict)
            or not values
            or not all(isinstance(v, str) for v in values.values())
        ):
            raise _err(422, 'send {"values": {<variable name>: <value>}}')

        def run():
            rec = mcp_registry.get(sid)
            if pid not in _project_ids():
                raise mcp_registry.RegistryError(
                    said("no such project", "errorsMcp.server.noProject")
                )
            named = {s["variable"] for s in rec["settings"] if s["kind"] == "credential"}
            if not set(values) <= named:
                raise mcp_registry.RegistryError(
                    said(
                        "only the credentials this server names can be set here",
                        "errorsMcp.credentials.notNamed",
                    )
                )
            try:
                template_vars.bind_project(
                    pid,
                    [{"name": n, "kind": "secret", "value": v} for n, v in sorted(values.items())],
                    create_only=create_only,
                )
            except template_vars.BindingExists as e:
                raise mcp_registry.Conflict(error_text.of(e)) from None
            except template_vars.VariableError as e:
                raise mcp_registry.RegistryError(error_text.of(e)) from None
            return _detail(sid)

        result = await _run(run)
        return result if isinstance(result, Response) else _json(result)
