"""The connector API (#1750): add, configure, test, enable and remove a connector instance.

Login on every route; CSRF and Origin on every mutation (`csrf_guard`); strict, bounded JSON
bodies; fixed operations only. No response ever carries a token or an envelope (`store.public`),
and every response is ``no-store``. An unreadable store refuses every route (503) and is never
rewritten.
"""

from __future__ import annotations

import asyncio
import functools
import json
from collections.abc import Awaitable, Callable

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import (
    asgi_call,
    brand,
    connector_http,
    error_text,
    hq_inbound,
    hq_rooms,
    notify_routes,
    template_secrets,
    view_text,
)
from ..api_errors import request_language
from ..connectors import candidates, service, store
from ..connectors.adapters import matrix
from ..error_text import said

NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
PREFIX = "/api/connectors"
BODY_MAX = 8 * 1024


class _BadRequest(Exception):
    def __init__(self, detail: str, status: int = 422, code: str = "bad_body") -> None:
        super().__init__(detail)
        self.detail = detail
        self.status = status
        self.code = code


def _json(payload: object, status: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status, headers=NO_STORE)


def _said(request: Request, payload: dict, status: int = 200) -> JSONResponse:
    """``payload`` with its words in the reader's language: English for HQ's in-process
    requests, the operator's language for the page (#2614 L2 F)."""
    return _json(view_text.localize(payload, request_language(request)), status)


async def _body(request: Request) -> dict:
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and int(declared) > BODY_MAX:
        raise _BadRequest(
            said("request body is too large", "errorsAutomations.route.bodyTooLarge"), 413
        )
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > BODY_MAX:
            raise _BadRequest(
                said("request body is too large", "errorsAutomations.route.bodyTooLarge"), 413
            )
        chunks.append(chunk)
    try:
        payload = json.loads(b"".join(chunks) or b"{}")
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise _BadRequest(
            said("request body is not valid JSON", "errorsAutomations.route.bodyNotJson")
        ) from None
    if not isinstance(payload, dict):
        raise _BadRequest(
            said("request body must be a JSON object", "errorsAutomations.route.bodyObject")
        )
    return payload


async def _run(fn: Callable, *args):
    try:
        return await asyncio.to_thread(fn, *args)
    except store.NotFound:
        raise _BadRequest(
            said("no such connector", "errorsConnectors.route.suchConnector"), 404, "not_found"
        ) from None
    except store.Refused as e:
        raise _BadRequest(error_text.of(e), 409 if e.code in _CONFLICTS else 422, e.code) from None


async def _rooms(inst: dict, work) -> dict:
    """Run one read or change of a Matrix connector's HQ rooms (#2991), its refusals as answers."""
    if hq_inbound._adapter(inst) != "matrix-cs" or not store.tested_current(inst):
        work.close()
        raise _BadRequest("this needs a tested Matrix connector", 409, "not_eligible")
    try:
        return await work
    except hq_inbound.Refused as e:
        raise _BadRequest(e.detail, 422 if e.code == "bad_body" else 409, e.code) from None
    except hq_inbound.StoreUnreadable:
        raise _BadRequest(
            said(
                "HQ's messenger store can't be read; nothing was changed",
                "errorsConnectors.route.hqMessengerStoreNothingChanged",
            ),
            503,
            "inbound_unreadable",
        ) from None
    except connector_http.ConnectorError as e:
        raise _BadRequest(e.detail, 502, e.code) from None


_CONFLICTS = frozenset(
    {
        "origin_needs_token", "needs_test", "needs_token", "needs_origin", "too_large", "stale",
        "recipients_unbound", "not_private", "identity_unchecked", "members_changed",
    }
)  # fmt: skip


def _instance(iid: str) -> dict:
    return store._find(store.read(), iid)


def _public_one(inst: dict) -> dict:
    from ..connectors import manifest

    # A limited route's picked sources are named from one read (#2801); none when not limited.
    return store.public(inst, manifest.bundled(), notify_routes.read_sources([inst]))


async def _asked(work: Awaitable):
    """What a connector's own server answers now, its refusals in words."""
    try:
        return await work
    except store.NotFound:
        raise _BadRequest(
            said("no such connector", "errorsConnectors.route.suchConnector"), 404, "not_found"
        ) from None
    except store.Refused as e:
        raise _BadRequest(error_text.of(e), 409, e.code) from None
    except connector_http.ConnectorError as e:
        raise _BadRequest(e.detail, 502, e.code) from None


def register(app: FastAPI, *, logged_in, csrf_guard) -> None:
    @app.middleware("http")
    async def _connectors_errors(request: Request, call_next):
        path = request.url.path
        if not (path == PREFIX or path.startswith(PREFIX + "/")):
            return await call_next(request)
        try:
            response = await call_next(request)
        except _BadRequest as e:
            return _said(request, {"detail": e.detail, "code": e.code}, e.status)
        except store.StoreUnreadable as e:
            return _said(request, {"detail": error_text.of(e), "code": "store_unreadable"}, 503)
        except template_secrets.SecretKeyUnavailable as e:
            return _said(request, {"detail": error_text.of(e), "code": "key_unavailable"}, 409)
        except Exception:
            failed = said("the connector store failed", "errorsConnectors.route.storeFailed")
            return _said(request, {"detail": failed, "code": "failed"}, 500)
        response.headers.update(NO_STORE)
        return response

    @app.get(PREFIX)
    async def get_connectors(_user: str = Depends(logged_in)):
        return _json(await asyncio.to_thread(service.catalog))

    @app.post(PREFIX + "/instances", status_code=201)
    async def add_instance(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ):
        body = await _body(request)
        if set(body) != {"manifest_id"} or not isinstance(body["manifest_id"], str):
            raise _BadRequest(
                said("send exactly {manifest_id}", "errorsConnectors.route.sendExactlyManifestId")
            )
        inst = await _run(store.add, body["manifest_id"])
        return _json(await asyncio.to_thread(_public_one, inst), 201)

    @app.patch(PREFIX + "/instances/{iid}")
    async def patch_instance(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        body = await _body(request)
        inst = await _run(store.patch, iid, body)
        notify_routes.poke()  # a new generation turns a route off; its copies settle (#1841)
        return _json(await asyncio.to_thread(_public_one, inst))

    @app.post(PREFIX + "/instances/{iid}/test")
    async def test_instance(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        if await _body(request):
            raise _BadRequest(
                said("a test takes an empty body", "errorsConnectors.route.testTakesEmptyBody")
            )
        try:
            out = await service.run_test(iid)
            notify_routes.poke()
            return _said(request, out)
        except store.NotFound:
            raise _BadRequest(
                said("no such connector", "errorsConnectors.route.suchConnector"), 404, "not_found"
            ) from None
        except store.Refused as e:
            raise _BadRequest(error_text.of(e), 409, e.code) from None

    @app.post(PREFIX + "/instances/{iid}/sign-in")
    async def sign_in(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Sign a Matrix bot in with its password, once (#3016): ``{origin, user, password}``;
        answers like a test. Only the Commander's own request, and the password is not kept."""
        if asgi_call.in_process(request.scope):
            raise _BadRequest("only you can change this, in Settings", 403, "locked_from_hq")
        body = await _body(request)
        if set(body) != {"origin", "user", "password"}:
            raise _BadRequest(
                said(
                    "send exactly {origin, user, password}",
                    "errorsConnectors.route.sendExactlySignIn",
                )
            )
        out = await _asked(service.sign_in(iid, body["origin"], body["user"], body["password"]))
        notify_routes.poke()
        return _said(request, out)

    @app.post(PREFIX + "/instances/{iid}/capabilities")
    async def set_capabilities(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        body = await _body(request)
        if set(body) == {"read"} and isinstance(body["read"], bool):
            inst = await _run(store.set_capability, iid, body["read"])
        elif set(body) == {"send"} and isinstance(body["send"], bool):
            # A messenger's send switch (#1832): on needs a test and recipients bound to this
            # bot and origin; off always succeeds, at once.
            inst = await _run(store.set_send, iid, body["send"])
        else:
            raise _BadRequest(
                said(
                    "send exactly {read: true|false} or {send: true|false}",
                    "errorsConnectors.route.sendExactlyReadTrue",
                )
            )
        return _json(await asyncio.to_thread(_public_one, inst))

    @app.get(PREFIX + "/instances/{iid}/recipients/candidates")
    async def recipient_candidates(iid: str, _user: str = Depends(logged_in)):
        """What the bot can reach now (#1832): read from the service WITHOUT the store lock, and
        kept as the snapshot a save is checked against."""
        try:
            return _json(await candidates.list_candidates(iid))
        except store.NotFound:
            raise _BadRequest(
                said("no such connector", "errorsConnectors.route.suchConnector"), 404, "not_found"
            ) from None
        except store.Refused as e:
            raise _BadRequest(error_text.of(e), 409, e.code) from None
        except connector_http.ConnectorError as e:
            raise _BadRequest(e.detail, 502, e.code) from None

    @app.post(PREFIX + "/instances/{iid}/invites")
    async def answer_invite(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Accept or decline a room invitation the list showed: ``{room, inviter, accept}``;
        answers with the fresh list. Only the Commander's own request: HQ never chooses the rooms
        it is in."""
        if asgi_call.in_process(request.scope):
            raise _BadRequest("only you can change this, in Settings", 403, "locked_from_hq")
        body = await _body(request)
        if (
            set(body) != {"room", "inviter", "accept"}
            or not isinstance(body["room"], str)
            or not isinstance(body["inviter"], str)
            or not isinstance(body["accept"], bool)
        ):
            raise _BadRequest(
                said(
                    "send exactly {room, inviter, accept}",
                    "errorsConnectors.route.sendExactlyRoomAccept",
                )
            )
        return _json(
            await _asked(
                candidates.answer_invite(iid, body["room"], body["inviter"], body["accept"])
            )
        )

    @app.get(PREFIX + "/instances/{iid}/folders")
    async def mail_folders(iid: str, _user: str = Depends(logged_in)):
        """Every folder of a mailbox (#2869), names only, read from its server now."""
        return _json({"folders": await _asked(service.mail_folders(iid))})

    @app.put(PREFIX + "/instances/{iid}/folders")
    async def put_mail_folders(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Which folders HQ may read (#2869): ``{folders: [{name, wake}], generation}``. A folder
        that isn't ticked yet must be in the mailbox now. Only the Commander's own request: HQ
        can never widen what it reads."""
        if asgi_call.in_process(request.scope):
            raise _BadRequest("only you can change this, in Settings", 403, "locked_from_hq")
        body = await _body(request)
        if set(body) != {"folders", "generation"}:
            raise _BadRequest(
                said(
                    "send exactly {folders: [{name, wake}], generation}",
                    "errorsConnectors.route.sendExactlyFoldersName",
                )
            )
        inst = await _run(_instance, iid)
        rows, listed = body["folders"], set()
        ticked = [f["name"] for f in inst.get("folders") or []]
        if isinstance(rows, list) and any(
            not isinstance(r, dict) or r.get("name") not in ticked for r in rows
        ):
            listed = {f["name"] for f in await _asked(service.mail_folders(iid))}
        out = await _run(store.set_folders, iid, rows, body["generation"], listed)
        return _json(await asyncio.to_thread(_public_one, out))

    @app.get(PREFIX + "/instances/{iid}/collections")
    async def collections(iid: str, _user: str = Depends(logged_in)):
        """Every calendar and address book of the account (#2881), read from its server now."""
        return _json({"collections": await _asked(service.collections(iid))})

    @app.put(PREFIX + "/instances/{iid}/collections")
    async def put_collections(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Which of them HQ reads and changes (#2881): ``{collections: [{path, write}],
        generation}``. One that is new, or newly for changes, must be in the account now. Only
        the Commander's own request."""
        if asgi_call.in_process(request.scope):
            raise _BadRequest("only you can change this, in Settings", 403, "locked_from_hq")
        body = await _body(request)
        if set(body) != {"collections", "generation"}:
            raise _BadRequest(
                said(
                    "send exactly {collections: [{path, write}], generation}",
                    "errorsConnectors.route.sendExactlyCollectionsPath",
                )
            )
        inst = await _run(_instance, iid)
        rows, listed = body["collections"], {}
        had = [{"path": r["path"], "write": r["write"]} for r in inst.get("collections") or []]
        less = [{**r, "write": False} for r in had]
        # Taking something back needs no server: it must work while that one is down.
        if isinstance(rows, list) and any(r not in had and r not in less for r in rows):
            listed = {c["path"]: c for c in await _asked(service.collections(iid))}
        out = await _run(store.set_collections, iid, rows, body["generation"], listed)
        return _json(await asyncio.to_thread(_public_one, out))

    @app.put(PREFIX + "/instances/{iid}/recipients")
    async def put_recipients(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """The allowlist (#1832): ids only. Each must be an eligible candidate of the snapshot
        the server took, at the instance's current generation; labels are the server's. An email
        connector (#1836) takes typed addresses instead: ``{addresses: [{address, label}],
        generation}``, each checked by `store.set_addresses`."""
        body = await _body(request)
        if set(body) == {"addresses", "generation"}:
            inst = await _run(store.set_addresses, iid, body["addresses"], body["generation"])
        elif set(body) == {"ids"}:
            inst = await _run(store.set_recipients, iid, body["ids"], candidates.snapshot(iid))
        else:
            raise _BadRequest(
                said(
                    "send exactly {ids: [...]} or {addresses: [...], generation}",
                    "errorsConnectors.route.sendExactlyIdsAddresses",
                )
            )
        notify_routes.poke()
        return _json(await asyncio.to_thread(_public_one, inst))

    @app.post(PREFIX + "/instances/{iid}/notify")
    async def set_notify(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """A messenger's notify route (#1841): every field validated, refusals in words. On
        pins the destination's identity from a fresh read (Telegram's candidate snapshot, the
        Matrix room's members) and sets `since` to now. A room audience (#2627 part 2, Matrix
        only) is switched on only with the member count the page showed."""
        settings = await _run(store.check_notify_body, await _body(request))
        inst = await _run(_instance, iid)
        identity = None
        if settings["enabled"]:
            try:
                identity = await service.notify_identity(
                    inst,
                    settings["destination"],
                    settings["audience"],
                    settings["confirm_members"],
                )
            except store.Refused as e:
                raise _BadRequest(
                    error_text.of(e), 409 if e.code in _CONFLICTS else 422, e.code
                ) from None
        out = await _run(
            functools.partial(
                store.set_notify, iid, settings, generation=inst["generation"], identity=identity
            )
        )
        notify_routes.poke()
        return _json(await asyncio.to_thread(_public_one, out))

    @app.get(PREFIX + "/instances/{iid}/deliveries")
    async def get_deliveries(iid: str, _user: str = Depends(logged_in)):
        """The route's newest deliveries (#1841): states, times, labels and links — never the
        message text. 503 in words when the route ledger can't be read."""
        await _run(_instance, iid)
        try:
            rows = await asyncio.to_thread(notify_routes.deliveries, iid)
        except notify_routes.StoreUnreadable:
            raise _BadRequest(
                said(
                    "the notification ledger can't be read, so nothing is sent until it can",
                    "errorsConnectors.route.notificationLedgerReadSo",
                ),
                503,
                "ledger_unreadable",
            ) from None
        return _json({"deliveries": rows})

    @app.get(PREFIX + "/instances/{iid}/hq-inbound")
    async def get_hq_inbound(iid: str, _user: str = Depends(logged_in)):
        """Talk to HQ from this chat (#2739): the switch, whether it holds now and why not,
        whether it can be turned on, and the newest messages (time, kind, outcome; never text)."""
        inst = await _run(_instance, iid)
        out = await asyncio.to_thread(hq_inbound.public, iid, inst)
        if not out.get("readable"):
            raise _BadRequest(
                said(
                    "HQ's messenger store can't be read, so nothing is read or answered until "
                    "it can",
                    "errorsConnectors.route.hqMessengerStoreUnreadable",
                ),
                503,
                "inbound_unreadable",
            )
        return _json(out)

    @app.post(PREFIX + "/instances/{iid}/hq-inbound")
    async def set_hq_inbound(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Turn talking to HQ from this chat on or off (#2739): ``{enabled, generation}``. Only
        the Commander's own request: HQ's in-process requests are refused, so it can never let
        a messenger drive it."""
        if asgi_call.in_process(request.scope):
            raise _BadRequest(
                brand.named("only you can change this, in {product}"), 403, "locked_from_hq"
            )
        body = await _body(request)
        if (
            set(body) != {"enabled", "generation"}
            or not isinstance(body["enabled"], bool)
            or not isinstance(body["generation"], int)
            or isinstance(body["generation"], bool)
        ):
            raise _BadRequest(
                said(
                    "send exactly {enabled, generation}",
                    "errorsConnectors.route.sendExactlyEnabledGeneration",
                )
            )
        try:
            await asyncio.to_thread(hq_inbound.set_switch, iid, body["enabled"], body["generation"])
        except hq_inbound.Refused as e:
            status = 404 if e.code == "not_found" else 409
            raise _BadRequest(e.detail, status, e.code) from None
        except hq_inbound.StoreUnreadable:
            raise _BadRequest(
                said(
                    "HQ's messenger store can't be read; nothing was changed",
                    "errorsConnectors.route.hqMessengerStoreNothingChanged",
                ),
                503,
                "inbound_unreadable",
            ) from None
        inst = await _run(_instance, iid)
        return _json(await asyncio.to_thread(hq_inbound.public, iid, inst))

    @app.get(PREFIX + "/instances/{iid}/hq-rooms")
    async def get_hq_rooms(iid: str, offset: int = 0, _user: str = Depends(logged_in)):
        """The Matrix rooms the bot is in, who is in each, and whom HQ answers there (#2991)."""
        inst = await _run(_instance, iid)
        return _json(await _rooms(inst, hq_rooms.listing(inst, max(0, min(offset, 100_000)))))

    @app.post(PREFIX + "/instances/{iid}/hq-rooms")
    async def set_hq_room(
        iid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ):
        """Whom HQ answers in one Matrix room, and the guardrails (#2991): ``{room, enabled,
        people: [{id, guardrails}], guardrails, generation}``. They get the Commander's own HQ,
        so only the Commander's own request may change it: HQ's in-process ones are refused."""
        if asgi_call.in_process(request.scope):
            raise _BadRequest(
                brand.named("only you can change this, in {product}"), 403, "locked_from_hq"
            )
        body = await _body(request)
        if (
            set(body) != {"room", "enabled", "people", "guardrails", "generation"}
            or not isinstance(body["room"], str)
            or not isinstance(body["enabled"], bool)
            or not isinstance(body["generation"], int)
            or isinstance(body["generation"], bool)
        ):
            raise _BadRequest("send exactly {room, enabled, people, guardrails, generation}")
        inst = await _run(_instance, iid)
        await _rooms(
            inst,
            hq_rooms.save(
                inst,
                body["room"],
                body["enabled"],
                body["people"],
                body["guardrails"],
                body["generation"],
            ),
        )
        return _json({"room": await _rooms(inst, hq_rooms.one(inst, body["room"]))})

    @app.delete(PREFIX + "/instances/{iid}")
    async def delete_instance(
        iid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ):
        await _run(store.remove, iid)
        await matrix.forget(iid)
        notify_routes.poke()  # its delivered copies settle `retract_lost` on the next pass
        return _json({"removed": iid})
