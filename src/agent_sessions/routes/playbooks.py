"""Playbook gallery + local authoring routes (#1191 PR 1) — `/api/playbooks`.

* ``GET    /api/playbooks``                    — every source's cards (fail-soft per bundle) +
  ``default``
* ``POST   /api/playbooks``                    — create a ``local`` playbook ``{files}`` → 201
* ``GET    /api/playbooks/authoring/schema``   — editor choices; no execution
* ``POST   /api/playbooks/authoring/copy``     — save supplied draft with fresh identities
* ``POST   /api/playbooks/authoring/prompts/import`` — retain a template in an unsaved prompt
* ``POST   /api/playbooks/authoring/prompts/compare`` — compare a retained template; no adoption
* ``GET    /api/playbooks/{pid}``              — detail: card, ``files``, ``documents``, README
* ``PUT    /api/playbooks/{pid}``              — replace a local playbook ``{revision, files}``
* ``DELETE /api/playbooks/{pid}?revision=…``   — delete a local playbook (refused while projects
  run it)
* ``POST   /api/playbooks/{pid}/duplicate``    — ``{revision?, id?, name?}`` → a new local one, 201
* ``PUT    /api/playbooks/{pid}/default``      — ``{revision, expect_default}`` → set the default
* ``DELETE /api/playbooks/{pid}/default``      — clear the default (only if it is ``pid``)
* ``POST   /api/playbooks/{pid}/review``       — resolve unsaved deployment inputs; no effects
* ``POST   /api/playbooks/{pid}/review/confirm`` — confirm named targets on the exact review
* ``POST   /api/playbooks/{pid}/review/create-target`` — ``{inputs, receipt}``: new-folder CREATE
* ``GET    /api/playbooks/{pid}/projects``     — fleet: every project running it, update available
* ``POST   /api/playbooks/{pid}/fleet/review`` — the combined update review (batchable or why not)
* ``POST   /api/playbooks/{pid}/fleet/update`` — ``{digest, operation_id}``: apply the batch
* ``GET    /api/playbooks/{pid}/fleet/{operation}`` — a fleet operation's per-project outcomes

Single-project deployment lifecycle (#1191), under ``/api/projects/{project}/playbook``:

* ``GET    …/playbook``              — deployment status (``interrupted`` lists each path's state)
* ``GET    …/playbook/verify``       — run the bundle's declared checks (read-only, never probes)
* ``POST   …/playbook/bind``         — ``{playbook_id, inputs, receipt, operation_id}``
* ``POST   …/playbook/apply``        — ``{receipt, operation_id}``; a same-id retry recovers
* ``POST   …/playbook/remove/plan``  — the removal dry run and the digest that authorizes it
* ``POST   …/playbook/remove``       — ``{digest, operation_id}``; a same-id retry recovers

Playbooks and git (#1196):

* ``POST   /api/playbooks/clone``                — ``{url, parent, name, auth?}``: clone, fresh
  folder; with ``operation_id`` it answers 202 and runs as an operation (#2519)
* ``GET    /api/playbooks/clone/{operation}``    — that operation: running, done or failed
* ``POST   /api/playbooks/discover``             — ``{path}``: the bundles committed at HEAD of
  that repository, read from git objects, bounded (#2519)
* ``POST   /api/playbooks/import-folder``        — ``{path, commit, dir, tree}``: add exactly that
  bundle to the Library; an identical one is returned, another with its id is refused
* ``POST   …/playbook/git/seed``                 — ``git init`` + commit exactly the applied paths
* ``POST   …/playbook/git/remote/plan``          — the forge target, shown first, and its digest
* ``POST   …/playbook/git/remote``               — ``{…plan inputs, digest, operation_id}``: create,
  add the remote, push; a same-id retry resumes and never duplicates; there is no delete route
* ``POST   …/playbook/git/publish/plan``         — approved base, branch, exact paths, the target
* ``POST   …/playbook/git/publish``              — ``{…plan inputs, digest, operation_id}``: commit,
  push the branch, open or adopt the PR; a same-id retry resumes
* ``GET    …/playbook/git/{operation}``          — a publication operation's recorded progress

Reads need a session; every write needs the session AND ``csrf_guard`` (which carries the
Origin/Referer check). Every response is ``no-store``. Each handler reads its own input — the path
id, and a body or ``revision`` query value it validates itself — so FastAPI binds nothing else from
the request (pinned by a route audit test). The store is blocking and owns its lock from acquire
to release on ONE worker thread, so a cancelled request never strands it.
"""

from __future__ import annotations

import asyncio
import json
import re

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import error_text, template_secrets, template_vars, view_text
from ..api_errors import request_language
from ..error_text import said, said_with
from ..playbooks import (
    apply,
    authoring,
    clone_ops,
    fleet,
    lifecycle,
    publication,
    remove,
    repo_bundle,
    repo_git,
    review,
    store,
    targets,
    verify,
)

NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
PREFIX = "/api/playbooks"
DEPLOY = "/api/projects/{project}/playbook"
_DEPLOY_PATH = re.compile(r"/api/projects/[^/]+/playbook(?:/.*)?")
#: A bundle is at most 8 MiB of files; base64 and JSON escaping inflate that, so the body cap is
#: twice it. Anything past this is refused while it streams in, never buffered first.
BODY_MAX = 2 * 8 * 1024 * 1024


def _json(payload: object, status: int = 200) -> JSONResponse:
    """``payload`` in the request's language (#2614 L2 F): only our messages change; English, and
    every in-process call, reads exactly what it read before."""
    return JSONResponse(view_text.localize(payload), status_code=status, headers=NO_STORE)


def _err(e: store.StoreError) -> JSONResponse:
    return _json({"detail": e.detail, **e.extra}, e.status)


async def _body(request: Request) -> dict:
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and int(declared) > BODY_MAX:
        raise store.StoreError(
            said("request body is too large", "errorsAutomations.route.bodyTooLarge"), status=413
        )
    # READ INCREMENTALLY: a chunked body has no Content-Length, and `request.body()` would buffer
    # all of it before any size check. Stop at the first chunk past the cap.
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > BODY_MAX:
            raise store.StoreError(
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
        raise store.StoreError(
            said("request body is not valid JSON", "errorsAutomations.route.bodyNotJson")
        ) from None
    if not isinstance(payload, dict):
        raise store.StoreError(
            said("request body must be a JSON object", "errorsAutomations.route.bodyObject")
        )
    return payload


def _only(body: dict, allowed: set[str], required: set[str], what: str) -> None:
    unknown = sorted(set(body) - allowed)
    if unknown:
        raise store.StoreError(
            said_with(
                f"{what} does not take {', '.join(unknown)}",
                "errorsPlaybooks.request.doesNotTake",
                "what",
                what,
                list=", ".join(unknown),
            )
        )
    missing = sorted(required - set(body))
    if missing:
        raise store.StoreError(
            said_with(
                f"{what} needs {', '.join(missing)}",
                "errorsPlaybooks.request.needs",
                "what",
                what,
                list=", ".join(missing),
            )
        )


def _create(body: dict) -> dict:
    _only(body, {"files"}, {"files"}, said("create", "errorsPlaybooks.request.create"))
    return store.create_playbook(body["files"])


def _copy_draft(body: dict) -> dict:
    _only(body, {"files"}, {"files"}, said("copy draft", "errorsPlaybooks.request.copyDraft"))
    return store.copy_draft(body["files"])


def _update(pid: str, body: dict) -> dict:
    _only(
        body,
        {"revision", "files"},
        {"revision", "files"},
        said("a save", "errorsPlaybooks.request.save"),
    )
    return store.update_playbook(pid, store.revision(body["revision"]), body["files"])


def _revert_format(pid: str, body: dict) -> dict:
    _only(
        body,
        {"revision"},
        {"revision"},
        said("a format revert", "errorsPlaybooks.request.formatRevert"),
    )
    return store.revert_format(pid, store.revision(body["revision"]))


def _set_default(pid: str, body: dict) -> dict:
    _only(
        body,
        {"revision", "expect_default"},
        {"revision", "expect_default"},
        said("set default", "errorsPlaybooks.request.setDefault"),
    )
    return store.set_default(pid, store.revision(body["revision"]), body["expect_default"])


def _receipt(body: dict) -> str:
    """Bounded by the largest receipt `review.confirm` can sign, so a valid one is never refused."""
    value = body.get("receipt")
    if (
        not isinstance(value, str)
        or not value.isascii()
        or not 0 < len(value) <= review.RECEIPT_MAX
    ):
        raise store.StoreError(
            said(
                "receipt must be the token the server issued",
                "errorsPlaybooks.route.receiptTokenServerIssued",
            )
        )
    return value


def _digest(body: dict) -> str:
    value = body.get("digest")
    if not isinstance(value, str):
        raise store.StoreError(
            said(
                "digest must be the one the removal plan returned",
                "errorsPlaybooks.route.digestOneRemovalPlan",
            )
        )
    return store.revision(value)


def register(app: FastAPI, *, logged_in, csrf_guard, signing_key: str) -> None:
    @app.middleware("http")
    async def _playbooks_are_never_cached(request: Request, call_next):
        path = request.url.path
        if not (path == PREFIX or path.startswith(PREFIX + "/") or _DEPLOY_PATH.fullmatch(path)):
            return await call_next(request)
        try:
            lang = request_language(request)
        except Exception:  # noqa: BLE001 — an unreadable pref reads English, never a 500
            lang = view_text.i18n.SOURCE
        token = view_text.LANG.set(lang)
        try:
            response = await call_next(request)
        except Exception:
            return _json(
                {"detail": said("the playbook store failed", "errorsPlaybooks.route.storeFailed")},
                500,
            )
        finally:
            view_text.LANG.reset(token)
        response.headers.update(NO_STORE)
        return response

    async def _run(fn, *args):
        """Off the event loop. The store takes AND releases its lock on this one worker thread;
        if the request is cancelled the thread still runs to its `finally`."""
        try:
            return await asyncio.to_thread(fn, *args)
        except store.StoreError as e:
            return _err(e)
        except template_vars.VariableError as e:
            return _json({"detail": error_text.of(e)}, 422)
        except template_secrets.RedactionUnavailable:
            # A variables-store label check could not read the secret inventory (#1786).
            return _json(
                {
                    "detail": said(
                        "the secret inventory could not be read; nothing was written",
                        "errorsPlaybooks.route.secretInventoryUnreadable",
                    )
                },
                503,
            )

    async def _read_body(request: Request):
        try:
            return await _body(request)
        except store.StoreError as e:
            return _err(e)

    @app.get(PREFIX)
    async def list_playbooks(_user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(store.list_playbooks)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(PREFIX)
    async def create_playbook(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(_create, body)
        return out if isinstance(out, JSONResponse) else _json(out, 201)

    @app.get(PREFIX + "/authoring/schema")
    async def authoring_schema(_user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(authoring.vocabulary)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(PREFIX + "/authoring/copy")
    async def copy_draft(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(_copy_draft, body)
        return out if isinstance(out, JSONResponse) else _json(out, 201)

    @app.post(PREFIX + "/authoring/prompts/import")
    async def import_step_prompt(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(authoring.template_prompt, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(PREFIX + "/authoring/prompts/compare")
    async def compare_step_prompt(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(authoring.compare_template_prompt, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.get(PREFIX + "/{pid}")
    async def get_playbook(pid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(store.get_playbook, pid)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.put(PREFIX + "/{pid}")
    async def update_playbook(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # The SOURCE decides first: a bundled/catalog playbook is a 403 before its body is read.
        gate = await _run(store.require_writable, pid)
        if isinstance(gate, JSONResponse):
            return gate
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(_update, pid, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(PREFIX + "/{pid}/revert-format")
    async def revert_playbook_format(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # #1654: undo an explicit format 5 upgrade from the retained format ≤4 copy.
        gate = await _run(store.require_writable, pid)
        if isinstance(gate, JSONResponse):
            return gate
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(_revert_format, pid, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.delete(PREFIX + "/{pid}")
    async def delete_playbook(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        raw = request.query_params.get("revision")
        out = await _run(store.delete_playbook, pid, raw)
        # A committed delete is reported as one even when its state could not be flushed
        # (`state_durable: false` + the reason) — a write that happened never answers "failed".
        return out if isinstance(out, JSONResponse) else _json({"deleted": pid, **out})

    @app.post(PREFIX + "/{pid}/duplicate")
    async def duplicate_playbook(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(store.duplicate_playbook, pid, body)
        return out if isinstance(out, JSONResponse) else _json(out, 201)

    @app.put(PREFIX + "/{pid}/default")
    async def set_default_playbook(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(_set_default, pid, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.delete(PREFIX + "/{pid}/default")
    async def clear_default_playbook(
        pid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        out = await _run(store.clear_default, pid)
        return out if isinstance(out, JSONResponse) else _json(out)

    def _review(pid: str, body: dict, confirm: bool) -> dict:
        if not confirm:
            return review.build(pid, body, key=signing_key).public
        _only(
            body,
            {"inputs", "digest", "targets"},
            {"inputs", "digest", "targets"},
            said("confirmation", "errorsPlaybooks.request.confirmation"),
        )
        plan = review.build(pid, body["inputs"], key=signing_key)
        return review.confirm(plan, body["digest"], body["targets"], key=signing_key)

    @app.post(PREFIX + "/{pid}/review")
    async def review_playbook(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(_review, pid, body, False)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(PREFIX + "/{pid}/review/confirm")
    async def confirm_playbook_review(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(_review, pid, body, True)
        return out if isinstance(out, JSONResponse) else _json(out)

    # A body of exactly {"operation_id"} resumes the operation that id names (#2263). Only the
    # fields' ABSENCE means that: null, empty, malformed or partial requests refuse as before.
    def _resume(body: dict) -> bool:
        return set(body) == {"operation_id"}

    def _bind(project: str, body: dict) -> dict:
        if _resume(body):
            return lifecycle.bind(project, None, None, None, body["operation_id"], key=signing_key)
        fields = {"playbook_id", "inputs", "receipt", "operation_id"}
        _only(body, fields, fields, said("a bind", "errorsPlaybooks.request.bind"))
        return lifecycle.bind(
            project,
            body["playbook_id"],
            body["inputs"],
            _receipt(body),
            body["operation_id"],
            key=signing_key,
        )

    def _apply(project: str, body: dict) -> dict:
        if _resume(body):
            return apply.apply(project, body["operation_id"], None, key=signing_key)
        _only(
            body,
            {"receipt", "operation_id"},
            {"receipt", "operation_id"},
            said("an apply", "errorsPlaybooks.request.apply"),
        )
        return apply.apply(project, body["operation_id"], _receipt(body), key=signing_key)

    def _remove_plan(project: str, body: dict) -> dict:
        _only(body, set(), set(), said("a removal plan", "errorsPlaybooks.request.removalPlan"))
        return remove.plan(project, key=signing_key)

    def _remove(project: str, body: dict) -> dict:
        if _resume(body):
            return remove.remove(project, body["operation_id"], None, key=signing_key)
        _only(
            body,
            {"digest", "operation_id"},
            {"digest", "operation_id"},
            said("a removal", "errorsPlaybooks.request.removal"),
        )
        return remove.remove(project, body["operation_id"], _digest(body), key=signing_key)

    async def _write(fn, project: str, request: Request) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(fn, project, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.get(DEPLOY)
    async def deployment_status(project: str, _user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(apply.status, project)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(DEPLOY + "/bind")
    async def bind_deployment(
        project: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _write(_bind, project, request)

    @app.post(DEPLOY + "/apply")
    async def apply_deployment(
        project: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _write(_apply, project, request)

    @app.post(DEPLOY + "/remove/plan")
    async def plan_deployment_removal(
        project: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _write(_remove_plan, project, request)

    @app.post(DEPLOY + "/remove")
    async def remove_deployment(
        project: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _write(_remove, project, request)

    def _fleet_review(pid: str, body: dict) -> dict:
        _only(body, set(), set(), said("a fleet review", "errorsPlaybooks.request.fleetReview"))
        return fleet.plan(pid, key=signing_key)

    @app.get(PREFIX + "/{pid}/projects")
    async def playbook_projects(pid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(fleet.projects, pid)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(PREFIX + "/{pid}/fleet/review")
    async def review_fleet_update(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _write(_fleet_review, pid, request)

    def _fleet_update(pid: str, body: dict) -> dict:
        _only(
            body,
            {"digest", "operation_id"},
            {"digest", "operation_id"},
            said("a fleet update", "errorsPlaybooks.request.fleetUpdate"),
        )
        return fleet.update(pid, body["operation_id"], _digest(body), key=signing_key)

    @app.post(PREFIX + "/{pid}/fleet/update")
    async def update_fleet(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _write(_fleet_update, pid, request)

    @app.get(PREFIX + "/{pid}/fleet/{operation}")
    async def fleet_operation(
        pid: str, operation: str, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        out = await _run(fleet.operation, pid, operation)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.get(DEPLOY + "/verify")
    async def verify_deployment(project: str, _user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(verify.verify, project)
        return out if isinstance(out, JSONResponse) else _json(out)

    def _create_target(pid: str, body: dict) -> dict:
        _only(
            body,
            {"inputs", "receipt"},
            {"inputs", "receipt"},
            said("a new-folder create", "errorsPlaybooks.request.newFolderCreate"),
        )
        return targets.create(pid, body["inputs"], _receipt(body), key=signing_key)

    @app.post(PREFIX + "/{pid}/review/create-target")
    async def create_reviewed_target(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _write(_create_target, pid, request)

    # --- playbooks and git (#1196) ---------------------------------------------------------

    def _guarded(fn):
        def run(*args):
            with repo_git.git_errors():
                return fn(*args)

        return run

    @app.post(PREFIX + "/clone")
    async def clone_repository(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        if isinstance(body, dict) and "operation_id" in body:
            # As an operation (#2519): answered at once, asked about at the status route below.
            op = body.pop("operation_id")
            out = await _run(_guarded(clone_ops.start), op, body)
            return out if isinstance(out, JSONResponse) else _json(out, 202)
        out = await _run(_guarded(repo_git.clone), body)
        return out if isinstance(out, JSONResponse) else _json(out, 201)

    @app.post(PREFIX + "/discover")
    async def discover_playbooks(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        # Read-only, but a POST with the write guard: it takes a folder and spends server time.
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(repo_bundle.discover, body)
        return out if isinstance(out, JSONResponse) else _json(out)

    @app.post(PREFIX + "/import-folder")
    async def import_playbook_folder(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        body = await _read_body(request)
        if isinstance(body, JSONResponse):
            return body
        out = await _run(repo_bundle.import_folder, body)
        if isinstance(out, JSONResponse):
            return out
        return _json(out, 201 if out["imported"] else 200)

    @app.get(PREFIX + "/clone/{operation}")
    async def clone_status(operation: str, _user: str = Depends(logged_in)) -> JSONResponse:
        out = await _run(clone_ops.status, operation)
        return out if isinstance(out, JSONResponse) else _json(out)

    def _seed(project: str, body: dict) -> dict:
        return repo_git.seed(project, body)

    def _remote_plan(project: str, body: dict) -> dict:
        return publication.plan_remote(project, body, key=signing_key)

    def _remote_create(project: str, body: dict) -> dict:
        return publication.create_remote(project, body, key=signing_key)

    def _publish_plan(project: str, body: dict) -> dict:
        return publication.plan_update(project, body, key=signing_key)

    def _publish(project: str, body: dict) -> dict:
        return publication.publish_update(project, body, key=signing_key)

    def _git_write(fn):
        guarded = _guarded(fn)

        async def handler(
            project: str,
            request: Request,
            _user: str = Depends(logged_in),
            _csrf: None = Depends(csrf_guard),
        ) -> JSONResponse:
            return await _write(guarded, project, request)

        return handler

    for tail, fn, name in (
        ("/git/seed", _seed, "seed_repository"),
        ("/git/remote/plan", _remote_plan, "plan_remote_repository"),
        ("/git/remote", _remote_create, "create_remote_repository"),
        ("/git/publish/plan", _publish_plan, "plan_publication"),
        ("/git/publish", _publish, "publish_update"),
    ):
        app.post(DEPLOY + tail, name=name)(_git_write(fn))

    @app.get(DEPLOY + "/git/{operation}")
    async def publication_operation(
        project: str, operation: str, _user: str = Depends(logged_in)
    ) -> JSONResponse:
        out = await _run(_guarded(publication.operation), project, operation)
        return out if isinstance(out, JSONResponse) else _json(out)
