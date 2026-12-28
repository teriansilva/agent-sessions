"""The connector API's operations that are more than one store call (#1750): the catalog view and
the generation-fenced test.

**The test is fenced on the generation it probed.** It reads the instance (generation ``G``) under
the lock, probes WITHOUT the lock (a slow forge must not hold every other connector write), then
settles under the lock only if the generation is still ``G`` (`store.settle_test`). Otherwise the
answer is ``stale`` and nothing is recorded, so a probe of an old origin or token can never mark a
newer configuration tested.
"""

from __future__ import annotations

import asyncio
from dataclasses import replace

from .. import connector_http, prefs
from ..error_text import said
from . import candidates, store
from . import manifest as manifest_mod
from .adapters import ADAPTERS, common, matrix


def disclosure() -> str:
    """What the Commander is told before enabling read: where HQ sends what it reads."""
    try:
        origin = prefs.endpoint_origin(prefs.get_ai_review().get("base_url"))
    except Exception:  # noqa: BLE001 — unreadable prefs: say so rather than name nothing
        origin = None
    where = origin or "your AI endpoint (none is configured yet)"
    return (
        f"What HQ reads through a connector is sent to your AI endpoint ({where}) as part of "
        "HQ's conversation. Read stays off until you enable it."
    )


def catalog() -> dict:
    from .. import notify_routes

    bundled = manifest_mod.bundled()
    doc = store.read()
    # The names of every limited route's picked sources (#2801): ONE read for the whole response,
    # and none when no route is limited.
    sources = notify_routes.read_sources(doc["instances"])
    return {
        "catalog": [m.public() for m in bundled.values()],
        "instances": [store.public(i, bundled, sources) for i in doc["instances"]],
        "disclosure": disclosure(),
    }


def _bound(inst: dict) -> connector_http.Bound:
    """The connection test's binding: it runs before read can be enabled (``for_read=False``)."""
    m = manifest_mod.bundled()[inst["manifest_id"]]
    return connector_http.Bound(
        instance_id=inst["id"],
        generation=inst["generation"],
        origin=inst["origin"],
        auth_scheme=m.auth_scheme,
        label=m.label,
        adapter=m.adapter,
        for_read=False,
    )


def _safe_login(login: object, adapter: str = "forgejo-api") -> str:
    """The forge's account name as stored and shown: a plain username that the redaction guard
    leaves unchanged, or empty (Hermes on #1782: a forge can echo the token back as the login)."""
    from .. import ask_store, template_secrets

    # A forge login is a plain name; a Nextcloud user id may also hold '@', "'" and inner spaces
    # (e-mail and LDAP ids, #1829), the store's account shape. It names the DAV root, so an id
    # the guard would change is refused rather than shown or used.
    name_re = (
        store.ACCOUNT_RE
        if adapter in ("nextcloud", "smtp", "imap", "caldav")
        else matrix.USER_ID_RE
        if adapter == "matrix-cs"
        else common.NAME_RE
    )
    if not isinstance(login, str) or not name_re.fullmatch(login):
        return ""
    try:
        guarded = ask_store.shown_text(
            login, len(login), secrets=template_secrets.redaction_values()
        )
    except (ask_store.StoreRefused, template_secrets.RedactionUnavailable):
        return ""
    return login if guarded == login and len(login) <= store.LOGIN_MAX else ""


async def run_test(iid: str) -> dict:
    inst = await asyncio.to_thread(store.snapshot_for_test, iid)
    generation = inst["generation"]
    m = manifest_mod.bundled()[inst["manifest_id"]]
    adapter = ADAPTERS[m.adapter]
    try:
        found = await adapter.probe(_bound(inst))
    except connector_http.ConnectorError as e:
        settled = await asyncio.to_thread(
            store.settle_test, iid, generation, ok=False, code=e.code[:40]
        )
        if not settled:
            return {"status": "stale", "generation": generation}
        return {"status": "failed", "code": e.code, "detail": e.detail, "generation": generation}
    login = await asyncio.to_thread(_safe_login, found["login"], m.adapter)
    if (
        m.adapter in ("nextcloud", "telegram-bot", "matrix-cs", "smtp", "imap", "caldav")
        and not login
    ):
        # Every later read names its paths by this id: without it nothing could be read.
        settled = await asyncio.to_thread(
            store.settle_test, iid, generation, ok=False, code="bad_reply"
        )
        if not settled:
            return {"status": "stale", "generation": generation}
        bad = said(
            f"{m.label} named an account this connector cannot use",
            "errorsConnectorAdapters.test.badAccount",
            label=m.label,
        )
        return {"status": "failed", "code": "bad_reply", "generation": generation, "detail": bad}
    settled = await asyncio.to_thread(
        store.settle_test,
        iid,
        generation,
        ok=True,
        code=None,
        login=login,
        repos=found["repos"],
    )
    if not settled:
        return {"status": "stale", "generation": generation}
    out = {"status": "ok", "login": login, "repos": found["repos"], "generation": generation}
    if isinstance(found.get("warning"), str):
        warning = found["warning"]  # adapter-written text, never the forge's
        out["warning"] = warning if len(warning) <= 300 else warning[:300]
    return out


async def mail_folders(iid: str) -> list[dict]:
    """Every folder of a tested mailbox (#2869), ``[{name, label}]``, read now without the store
    lock. For the Commander's page; HQ is only ever shown ticked ones."""
    inst = await asyncio.to_thread(lambda: store._find(store.read(), iid))
    if "folders" not in inst or inst["manifest_id"] not in manifest_mod.bundled():
        raise store.Refused(
            said(
                "this connector has no mail folders",
                "errorsConnectors.service.connectorMailFolders",
            ),
            "no_folders",
        )
    if not store.tested_current(inst):
        raise store.Refused(
            said("test this connector first", "errorsConnectors.service.testConnectorFirst"),
            "needs_test",
        )
    return await ADAPTERS["imap"].folders(_bound(inst))


async def collections(iid: str) -> list[dict]:
    """Every calendar and address book of the tested account (#2881), ``[{path, name, write,
    shared}]``, read now without the store lock. For the Commander's page."""
    inst = await asyncio.to_thread(lambda: store._find(store.read(), iid))
    if "collections" not in inst or inst["manifest_id"] not in manifest_mod.bundled():
        raise store.Refused(
            said("this connector has no calendars", "errorsConnectors.service.connectorCalendars"),
            "no_collections",
        )
    if not store.tested_current(inst):
        raise store.Refused(
            said("test this connector first", "errorsConnectors.service.testConnectorFirst"),
            "needs_test",
        )
    bound = replace(_bound(inst), principal=(inst["tested"] or {}).get("login", ""))
    return await ADAPTERS["caldav"].collections(bound)


async def _storage(iid: str) -> tuple[dict, connector_http.Bound]:
    inst = await asyncio.to_thread(lambda: store._find(store.read(), iid))
    if not store._writes_files(inst, manifest_mod.bundled()):
        raise store.Refused(
            said(
                "HQ files nothing through this connector",
                "errorsConnectors.service.hqFilesNothingThrough",
            ),
            "no_folders",
        )
    if not store.tested_current(inst):
        raise store.Refused(
            said("test this connector first", "errorsConnectors.service.testConnectorFirst"),
            "needs_test",
        )
    return inst, replace(_bound(inst), principal=(inst["tested"] or {}).get("login", ""))


async def write_folders(iid: str, path: str) -> dict:
    """One open folder of a storage connector (#2875), for the page where the Commander chooses:
    its subfolders and whether others see them, read now without the store lock."""
    _inst, bound = await _storage(iid)
    if not common.valid_path(path):
        raise store.Refused(
            said("not a folder of these files", "errorsConnectors.service.folderTheseFiles"),
            "bad_body",
        )
    return {"path": path, **await ADAPTERS["nextcloud"].subfolders(bound, path)}


#: Chosen folders looked at together: each look is up to one request per level.
LOOKS = 4


async def write_folder_states(iid: str, paths: list[str] | None = None) -> list[dict]:
    """``[{path, gone, shared}]`` for the chosen folders, or for ``paths``."""
    inst, bound = await _storage(iid)
    room = asyncio.Semaphore(LOOKS)

    async def look(path: str) -> dict:
        async with room:
            return {"path": path, **await ADAPTERS["nextcloud"].folder_state(bound, path)}

    paths = list(inst.get("write_folders") or []) if paths is None else paths
    return list(await asyncio.gather(*(look(p) for p in paths)))


async def notify_identity(
    inst: dict,
    destination: str,
    audience: str = store.AUDIENCE_PRIVATE,
    confirm_members: int | None = None,
) -> dict | None:
    """The identity a notify route is pinned to (#1841), read FRESH, without the store lock:
    ``{id, label, member}``, or None when the route is already on to that destination (it keeps
    its pin: re-pinning needs off, then on). `store.set_notify` checks the generation under the
    lock, so a pin read from an older configuration is refused there.

    Telegram: the private chat must be in the server's candidate snapshot at this generation
    (its id is the person's user id; the label is the name and @username Telegram showed).
    Matrix: the room's joined members must be exactly the bot and ONE other user, unencrypted;
    that user is pinned. Mail: the saved address is the identity (BattleLab can't verify who
    reads it).

    ``audience="room"`` (#2627 part 2, Matrix only; the grant is at `store.room_audience_ok`): the
    room is read fresh, must be unencrypted with the bot joined, and must hold exactly
    ``confirm_members`` people: the number the Commander was shown and confirmed. A room that
    changed since is refused with the new number, never switched on for an audience nobody saw.
    No single member is pinned (``member`` is ""); the pin says it was made for a room."""
    from .. import notify_routes

    rec = next((r for r in inst.get("recipients") or [] if r["id"] == destination), None)
    if rec is None:
        raise store.Refused(
            said(
                "choose one of your saved recipients", "errorsConnectors.service.chooseOneYourSaved"
            ),
            "unknown_recipient",
        )
    if not store.destination_kind_ok(inst, rec):
        raise store.Refused(
            said(
                "notifications go only to a private chat with the bot, a room of just you and the "
                "bot, or your own address",
                "errorsConnectors.service.notificationsGoPrivateChat",
            ),
            "not_private",
        )
    if (
        store.notify_on(inst)
        and inst["notify"]["destination"] == destination
        and store.notify_audience(inst) == audience
    ):
        return None
    m = manifest_mod.bundled()[inst["manifest_id"]]
    if audience == store.AUDIENCE_ROOM:
        if not store.room_audience_ok(inst, rec):
            raise store.Refused(
                said(
                    "sending to a room with other people is available for a Matrix room only",
                    "errorsConnectors.service.sendingRoomOtherPeople",
                ),
                "not_private",
            )
        facts = await matrix.room_facts(_bound(inst), destination)
        bot = inst["tested"]["login"] if inst["tested"] else ""
        count, why = notify_routes.matrix_room(facts, bot)
        if count is None:
            raise store.Refused(why, "not_private")
        if confirm_members != count:
            raise store.Refused(
                said(
                    f"That room has {count} {'person' if count == 1 else 'people'} in it now. "
                    "Look at the list again and confirm who will read these notifications.",
                    "errorsConnectors.service.roomMembersChanged",
                    count=str(count),
                    many="one" if count == 1 else "other",
                ),
                "members_changed",
            )
        return {
            "id": destination,
            "label": rec["label"],
            "member": "",
            "audience": store.AUDIENCE_ROOM,
            "members": count,
        }
    if m.adapter == "telegram-bot":
        snap = candidates.snapshot(inst["id"])
        current = snap["generation"] == inst["generation"]
        c = snap["candidates"].get(destination) if current else None
        if c is None or not c["eligible"] or c["kind"] != "private chat":
            raise store.Refused(
                said(
                    "that private chat isn't in the bot's recent chats: send the bot a "
                    "message, then "
                    "refresh the list and try again",
                    "errorsConnectors.service.privateChatBotRecent",
                ),
                "identity_unchecked",
            )
        return {"id": destination, "label": c["label"], "member": ""}
    if m.adapter == "matrix-cs":
        facts = await matrix.room_facts(_bound(inst), destination)
        bot = inst["tested"]["login"] if inst["tested"] else ""
        member, why = notify_routes.matrix_pin(facts, bot)
        if member is None:
            raise store.Refused(why, "not_private")
        return {"id": destination, "label": rec["label"], "member": member}
    return {"id": destination, "label": rec["label"], "member": ""}
