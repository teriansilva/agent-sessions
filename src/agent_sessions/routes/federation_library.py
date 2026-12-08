"""Library items shared with a paired instance (#2128 P1) — the operator's routes.

A session for reads; every write also needs ``csrf_guard`` (which carries the Origin/Referer
check). There is still no federation HTTP route on the wire: a peer reaches this instance only
through ``WS /ws/fed`` and the named verbs (``library.list``, ``library.fetch``,
``library.changed``).

The owner's side:

* ``GET  /api/federation/library/grants?peer=<peer_id>`` — the live library grants (to one peer),
  with each item's title as this instance shows it and how many items go along with it
* ``GET  /api/federation/library/preview?kind=&id=`` — what sharing that item would send (the item
  and its closure, by title), after the credential scan; shares nothing
* ``POST /api/federation/library/grants`` — ``{kind, id, peer_id, level?, expires_in?}``: share a
  skill or a playbook (with its closure) at ``use``; no expiry unless ``expires_in`` names one.
  The item passes the credential scan first (``422 refused`` names the place, never the value)
* ``POST /api/federation/library/grants/{grant_id}/revoke``

The receiving side (what peers share with this instance; the mirrors are local items):

* ``GET  /api/federation/library/shared`` — every shared item, its state and its waiting update,
  every local item a peer keeps in sync (``mirrored``), and whether this process serves
  federation (``owner``: only it can accept)
* ``GET  /api/federation/library/shared/{peer_id}/{grant_id}/update`` — the waiting update to
  review: per item a diff against the current mirror, and the local items pinning a revision it
  changes
* ``POST …/update/accept`` — ``{digest}``: apply exactly that update
* ``POST …/update/reject`` — ``{digest}``: drop it (not fetched again; a newer one is)
* ``POST …/apply-mode`` — ``{mode: review | auto}``: auto-apply is an explicit opt-in per share,
  and an update that changes a pinned revision still waits for review
* ``POST …/stop`` — *Stop syncing*: the copies stay as ordinary local items
"""

from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from ..federation import grants, identity, library, library_sync, store
from ..federation.service import Federation, FederationError
from ..sharebundle import kinds as bundle_kinds
from .federation import NO_STORE, PREFIX, _body

LIBRARY = f"{PREFIX}/library"


def _json(payload: object, status: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status, headers=NO_STORE)


def _held() -> set[str]:
    """The skills the library can send (a readable revision): read once per request."""
    return {k for k, rev in bundle_kinds.ids("skill").items() if rev is not None}


def _describe(kind: str, item_id: str, held: set[str] | None = None) -> tuple[str, list[str]]:
    """The item's title as THIS instance's operator sees it (never what a peer is sent), and the
    ``kind:id`` of each item that goes along with it (a playbook's role skills the library
    holds: the closure ``sharebundle.export`` carries). Read from the store, never exported or
    scanned, so a list of many grants stays cheap. Blocking."""
    try:
        data = bundle_kinds.export(kind, item_id)
    except Exception:  # noqa: BLE001 — a title that can't be read is the id
        return item_id, []
    title = data.get("title")
    deps = [d for d in data.get("depends_on") or () if isinstance(d, str) and ":" in d]
    if deps:
        held = _held() if held is None else held
        deps = [d for d in deps if d.split(":", 1)[1] in held]
    return (title if isinstance(title, str) and title else item_id), deps


def _title(kind: str, item_id: str) -> str:
    return _describe(kind, item_id)[0]


def _mirror_view(m: store.LibraryMirror, staged: store.LibraryStaged | None, names: dict) -> dict:
    return {
        "peer_id": m.peer_id,
        "peer_name": names.get(m.peer_id, m.peer_id[:8]),
        "grant_id": m.grant_id,
        "kind": m.item_kind,
        "owner_item_id": m.owner_item_id,
        "title": m.title,
        "level": m.level,
        "local_id": m.local_id,
        "state": m.state,
        "end_reason": m.end_reason,
        "apply_mode": m.apply_mode,
        "in_sync": m.state == "shared" and m.content is not None and m.content == m.applied,
        # The operator turned the owner's current revision down: nothing is fetched again until
        # the owner saves a newer one.
        "rejected": m.state == "shared" and m.content is not None and m.content == m.rejected,
        "update": (
            {
                "content": staged.content,
                "digest": staged.digest,
                "size": staged.size,
                "staged_at": staged.staged_at,
            }
            if staged is not None
            else None
        ),
    }


def register(app: FastAPI, *, federation: Federation, logged_in, csrf_guard) -> None:
    def guarded(fn, status: int = 200):
        async def run(*args, **kwargs):
            try:
                return _json(await fn(*args, **kwargs), status)
            except FederationError as exc:
                return _json({"detail": exc.detail, "code": exc.code}, exc.status)
            except library.LibraryError as exc:
                return _json({"detail": exc.detail, "code": exc.code}, exc.status)
            except library_sync.Held as exc:
                return _json(
                    {"detail": exc.detail, "code": exc.code, "pinned": exc.pinned}, exc.status
                )
            except library_sync.SyncError as exc:
                return _json({"detail": exc.detail, "code": exc.code}, exc.status)
            except store.StoreBusy as exc:
                return _json({"detail": str(exc), "code": "busy"}, exc.status)
            except store.StoreError as exc:
                return _json({"detail": str(exc), "code": "store"}, exc.status)

        return run

    def _names() -> dict[str, str]:
        return {p.peer_id: p.name for p in federation.store.list_peers()}

    # ── the owner's side ──────────────────────────────────────────────
    @app.get(f"{LIBRARY}/grants", dependencies=[Depends(logged_in)])
    async def library_grants(peer: str = "") -> JSONResponse:
        async def run() -> dict:
            if peer and not identity.PEER_ID_RE.fullmatch(peer):
                raise FederationError("not_found", "unknown peer", status=404)

            def read() -> dict:
                rows = federation.store.list_library_grants(peer_id=peer or None)
                out = []
                held = _held() if rows else set()
                for g in rows:
                    title, along = _describe(g.item_kind, g.item_id, held)
                    out.append({**library.public(g), "title": title, "along": len(along)})
                return {"grants": out}

            return await asyncio.to_thread(read)

        return await guarded(run)()

    @app.get(f"{LIBRARY}/preview", dependencies=[Depends(logged_in)])
    async def library_preview(kind: str = "", id: str = "") -> JSONResponse:  # noqa: A002
        """What a share of ``(kind, id)`` would send: the item and every item that goes along,
        by title, after the same credential scan a grant runs (``422 refused`` names the place,
        never the value). Shares nothing (#2128 P2, the share dialog)."""

        async def run() -> dict:
            def read() -> dict:
                k, item_id = library.shareable(kind, id)
                built = library.build(k, item_id)
                return {
                    "kind": k,
                    "id": item_id,
                    "title": built.title,
                    "items": [
                        {"kind": ik, "id": iid, "title": _title(ik, iid)}
                        for ik, iid, _rev in built.items
                    ],
                }

            return await asyncio.to_thread(read)

        return await guarded(run)()

    @app.post(f"{LIBRARY}/grants", dependencies=[Depends(logged_in), Depends(csrf_guard)])
    async def library_grant_create(request: Request) -> JSONResponse:
        async def run() -> dict:
            body = await _body(request)
            grant = await asyncio.to_thread(
                lambda: library.grant_item(
                    federation.store,
                    kind=body.get("kind"),
                    item_id=body.get("id"),
                    peer_id=body.get("peer_id"),
                    level=body.get("level", library.DEFAULT_LEVEL),
                    expires_in=body.get("expires_in"),
                )
            )
            federation.hint_library(grant.peer_id)
            return library.public(grant)

        return await guarded(run, 201)()

    @app.post(
        f"{LIBRARY}/grants/{{grant_id}}/revoke",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def library_grant_revoke(grant_id: str) -> JSONResponse:
        async def run() -> dict:
            grant = await asyncio.to_thread(library.revoke_grant, federation.store, grant_id)
            federation.hint_library(grant.peer_id)
            return library.public(grant)

        return await guarded(run)()

    # ── the receiving side ────────────────────────────────────────────
    @app.get(f"{LIBRARY}/shared", dependencies=[Depends(logged_in)])
    async def library_shared() -> JSONResponse:
        async def run() -> dict:
            def read() -> dict:
                names = _names()
                staged = {(s.peer_id, s.grant_id): s for s in federation.store.library_staged_all()}
                return {
                    "shared": [
                        _mirror_view(m, staged.get((m.peer_id, m.grant_id)), names)
                        for m in federation.store.library_mirrors()
                    ],
                    # Every local item a peer keeps in sync right now (shared roots and the
                    # skills that came along), so a Library screen can mark it read-only.
                    "mirrored": [
                        {
                            "peer_id": i["peer_id"],
                            "peer_name": names.get(i["peer_id"], i["peer_id"][:8]),
                            "kind": i["item_kind"],
                            "local_id": i["local_id"],
                            "owner_item_id": i["owner_item_id"],
                        }
                        for i in federation.store.library_mirror_items()
                    ],
                }

            out = await asyncio.to_thread(read)
            # Whether THIS process serves federation: only it can accept an update.
            out["owner"] = bool(federation.owner)
            for row in out["shared"]:
                row["owner_online"] = (
                    None
                    if not federation.owner
                    else federation.channel_for(row["peer_id"]) is not None
                )
                # When this process last read the owner's whole list (None: not since it
                # started, or another process serves federation).
                row["checked_at"] = federation.library_checked_at.get(row["peer_id"])
            return out

        return await guarded(run)()

    def _ids(peer_id: str, grant_id: str) -> None:
        """Shapes first: anything else is not a shared item this instance could hold."""
        if not identity.PEER_ID_RE.fullmatch(peer_id) or not grants.valid_grant_id(grant_id):
            raise FederationError("not_found", "unknown shared item", status=404)

    @app.get(f"{LIBRARY}/shared/{{peer_id}}/{{grant_id}}/update", dependencies=[Depends(logged_in)])
    async def library_update(peer_id: str, grant_id: str) -> JSONResponse:
        async def run() -> dict:
            _ids(peer_id, grant_id)
            return await asyncio.to_thread(library_sync.review, federation.store, peer_id, grant_id)

        return await guarded(run)()

    def _owner_only() -> None:
        if not federation.owner:
            raise FederationError(
                "not_owner",
                "another BattleLab process on this store is running federation",
                status=409,
            )

    @app.post(
        f"{LIBRARY}/shared/{{peer_id}}/{{grant_id}}/update/accept",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def library_update_accept(peer_id: str, grant_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            _ids(peer_id, grant_id)
            _owner_only()
            body = await _body(request)
            digest = body.get("digest")
            if not library.valid_content(digest):
                raise FederationError("invalid", "name the update by its digest")
            return await library_sync.apply(federation, peer_id, grant_id, digest, reviewed=True)

        return await guarded(run)()

    @app.post(
        f"{LIBRARY}/shared/{{peer_id}}/{{grant_id}}/update/reject",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def library_update_reject(peer_id: str, grant_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            _ids(peer_id, grant_id)
            body = await _body(request)
            await asyncio.to_thread(
                library_sync.reject, federation.store, peer_id, grant_id, body.get("digest")
            )
            return {"rejected": True}

        return await guarded(run)()

    @app.post(
        f"{LIBRARY}/shared/{{peer_id}}/{{grant_id}}/apply-mode",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def library_apply_mode(peer_id: str, grant_id: str, request: Request) -> JSONResponse:
        async def run() -> dict:
            _ids(peer_id, grant_id)
            body = await _body(request)
            mode = body.get("mode")
            if mode not in store.LIBRARY_APPLY_MODES:
                raise FederationError("invalid", "the apply mode is review or auto")
            try:
                m = await asyncio.to_thread(
                    federation.store.set_library_apply_mode, peer_id, grant_id, mode
                )
            except store.NotFound as exc:
                raise FederationError("not_found", str(exc), status=404) from None
            if mode == "auto":
                federation.library_hint(peer_id)  # a waiting update may apply now
            return _mirror_view(m, None, await asyncio.to_thread(_names))

        return await guarded(run)()

    @app.post(
        f"{LIBRARY}/shared/{{peer_id}}/{{grant_id}}/stop",
        dependencies=[Depends(logged_in), Depends(csrf_guard)],
    )
    async def library_stop(peer_id: str, grant_id: str) -> JSONResponse:
        async def run() -> dict:
            _ids(peer_id, grant_id)
            try:
                m = await asyncio.to_thread(federation.store.stop_library_mirror, peer_id, grant_id)
            except store.NotFound as exc:
                raise FederationError("not_found", str(exc), status=404) from None
            return _mirror_view(m, None, await asyncio.to_thread(_names))

        return await guarded(run)()
