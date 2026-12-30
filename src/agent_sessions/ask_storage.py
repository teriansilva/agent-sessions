"""HQ files into the Commander's Nextcloud (#2875, epic #2494 P5): upload a file, make a folder,
move or rename, and the Commander's Undo of each; save over a file, and delete.

**Approved on #2875** (``kinds.STORAGE_WRITE_APPROVED``). Switched off there, the tool is not
offered and refuses, and no write gets the credential.

**Model output picks, the server resolves.** HQ names a connector by its index, a folder or a file
by a ref a connector tool returned in THIS turn, and a file to upload by its place in this
message's files. It writes only the new name. Anywhere the account may write will do, while the
connector is on (``store.writable``), asked when the entry is staged, when it runs and at the
token fetch.

**An upload or a move never overwrites**: the transport's own rule (``connector_http.WRITES``); a
taken name is an answer HQ passes on. **Saving over a file and deleting are steps of their own**
(*destructive* in the Authority block), bound to the id and version of what HQ saw, checked again
right before the request. BattleLab has no Undo for them; Nextcloud's own versions and Deleted files
may hold what was there. An Undo of an upload or a new
folder moves it into :data:`UNDONE` in the same folder.

**Undo works from the entry's own record** (``made``: the path, the file's id and version, and the
account it was made in), written when the server confirmed the step. Nothing HQ says reaches it. A
step whose answer was lost has no record, so it offers none: someone else may have made the same
thing at that moment.

**The account is named** on every entry and outcome: a file written with a helper account lands in
that account's own space, and the server still reports success.
"""

from __future__ import annotations

import asyncio
import os
from dataclasses import replace
from functools import partial
from typing import TYPE_CHECKING

from . import asgi_call, ask_attachments, card_text, connector_http, prompts
from .connectors import hq as connector_hq
from .connectors import kinds, service, store
from .connectors.adapters import nextcloud
from .connectors.adapters.common import SEGMENT_MAX, valid_path

if TYPE_CHECKING:
    from .ask_operations import Operation

GROUP = "storage"
TOOL = "propose_storage"
UPLOAD, FOLDER, MOVE, UNDO = "storage.upload", "storage.folder", "storage.move", "storage.undo"
REPLACE, DELETE = "storage.replace", "storage.delete"
ACTIONS = {
    "upload": UPLOAD,
    "make_folder": FOLDER,
    "move": MOVE,
    "replace": REPLACE,
    "delete": DELETE,
}
#: Where Undo puts what HQ made, inside the folder it was made in.
UNDONE = "HQ undone"
#: The longest path an entry stores (`ask_store.OP_SUMMARY_MAX` cuts a longer value), and how much
#: of one a sentence shows.
PATH_FILED_MAX = 300
PATH_SHOWN_MAX = 110

NOT_YET = "refused: HQ can't file into {user}'s storage on this installation"
NO_FOLDER_DELETE = (
    "refused: a whole folder can't be deleted, because Nextcloud would also delete what someone "
    "put into it meanwhile. Delete its files one by one, or move the folder aside and say that "
    "the last step, deleting it, is done in Nextcloud"
)
#: Why nothing changed, by the transport's or the adapter's code.
FAILED_SAID = {
    "exists": "something with that name is already there",
    "changed": "it changed since it was read",
    "not_found": "it isn't there any more",
    "no_folder": "the folder isn't there any more",
    "forbidden": "the server doesn't allow it there",
    "too_large": "the server says the file is too large",
    "no_space": "the account has no space left",
    "locked": "someone has it open or locked right now",
    "same_place": "that is where it already is, or inside itself",
    "write_disabled": "HQ may not file through this connector now",
    "stale": "the connector changed",
    "not_empty": "something else was put into that folder since",
    "no_undone_folder": f"“{UNDONE}” can't be used there",
}


class Refused(Exception):
    def __init__(self, message: str, code: str = "bad_arguments"):
        super().__init__(message)
        self.code = code


def offered() -> bool:
    return kinds.STORAGE_WRITE_APPROVED


# ---- words --------------------------------------------------------------------------------------


def shown(path: str) -> str:
    """A path as a sentence shows it: whole, or its start and its end."""
    said = path.replace("/", " / ")
    if len(said) <= PATH_SHOWN_MAX:
        return said
    half = (PATH_SHOWN_MAX - 3) // 2
    return f"{said[:half]} … {said[-half:]}"


def _parent(path: str) -> str:
    return path.rpartition("/")[0]


def _name(path: str) -> str:
    return path.rpartition("/")[2]


def _where(facts: dict) -> str:
    return f"account “{facts.get('account')}” on {facts.get('host')}"


def _why(code: str, detail: str = "") -> str:
    return FAILED_SAID.get(code) or detail or "the server refused it"


_c = card_text.msg


def _at(facts: dict) -> dict:
    """The account and server a sentence names (`_where`), as message values."""
    return {"account": str(facts.get("account")), "host": str(facts.get("host"))}


def _failed(step: str, code: object, detail: str = "", *, said: bool = False) -> str:
    """``<step not done>: <why>.``: ``step`` is a code (filed, folder, renamed, moved, replaced,
    deleted, undone, added, cancelled, changed), the why is the code's own words (`FAILED_SAID`),
    else the server's ``detail``, else "the server refused it". ``said``: the detail is the why
    itself."""
    why = "detail" if said else code if code in FAILED_SAID else "detail" if detail else "refused"
    extra = {"detail": detail} if why == "detail" else {}
    return _c("cards.storage.failed", step=step, why=why, **extra)


# ---- the connector, as it is now ----------------------------------------------------------------


def _instance(iid: str) -> dict | None:
    return next((i for i in store.read()["instances"] if i["id"] == iid), None)


def _connection(inst: dict) -> int:
    """Which account on which server this is: another one since makes an entry out of date."""
    from .ask_operations import _digest

    login = (inst["tested"] or {}).get("login", "")
    return _digest([f"origin {inst['origin']}", f"account {inst.get('account')}", f"id {login}"])


def _place(inst: dict, paths: tuple[str, ...]) -> dict:
    return {
        "account": store.account_shown(inst),
        "host": connector_hq._host(inst["origin"]),
        "connection": _connection(inst),
        "chosen": store.writable(inst, paths),
    }


def _paths(op_id: str, fields: dict) -> tuple[str, ...]:
    return (fields["path"], fields["to"]) if op_id == MOVE else (fields["path"],)


def _act_of(cid: str, pid: str) -> dict | None:
    """The settled act an Undo names, or None: a confirmed step of HQ's in this conversation."""
    from . import ask_proposals

    row = ask_proposals._row(cid, pid)
    if row is None or row.get("op") not in (UPLOAD, FOLDER, MOVE):
        return None
    return row if row.get("state") == "done" and isinstance(row.get("made"), dict) else None


async def facts(op: Operation, target: str, fields: dict, *, cid: str) -> dict | None:
    """Where an entry would write, read from the store now: the account, the server, and whether
    HQ may still file through it. No request is made; the server's own state is checked
    by the write itself. None when the connector, or the act an Undo names, is gone."""

    def read() -> dict | None:
        if op.id == UNDO:
            act = _act_of(cid, target)
            inst = _instance(act["target"]) if act is not None else None
            if inst is None:
                return None
            made = act["made"]
            place = _place(inst, (made["path"],))
            if place["connection"] != made["connection"]:
                return None
            return place
        inst = _instance(target)
        return None if inst is None else _place(inst, _paths(op.id, fields))

    return await asyncio.to_thread(read)


# ---- what HQ asks for ---------------------------------------------------------------------------


def _new_name(value: object) -> str:
    name = value.strip() if isinstance(value, str) else ""
    if (
        not name
        or "/" in name
        or name.startswith(".")
        or len(name) > SEGMENT_MAX
        or not valid_path(name)
    ):
        raise Refused(
            "refused: name is one plain file or folder name, without a slash and not starting "
            "with a dot"
        )
    return name


def _made_at(path: str) -> str:
    """Where a new file or folder goes. Never the folder Undo puts things into, nor inside one: Undo
    could not move it there."""
    if any(p.casefold() == UNDONE.casefold() for p in path.split("/")):
        raise Refused(
            f"refused: “{UNDONE}” is the folder Undo puts files into, so nothing new is made "
            "there; pick another folder or name",
            "undone_folder",
        )
    return _filed(path)


def _filed(path: str) -> str:
    if len(path) > PATH_FILED_MAX or not valid_path(path):
        raise Refused("refused: that path is too long to file into", "too_long")
    return path


async def _source(turn, listed: dict, path: str) -> dict:
    try:
        bound = await asyncio.to_thread(connector_hq._bound_now, listed)
        got = await nextcloud.facts(bound, path)
    except connector_http.ConnectorError as e:
        raise connector_hq._error(e) from None
    if got is None:
        raise Refused(f"refused: {FAILED_SAID['not_found']}", "not_available")
    return got


def _version(got: dict) -> int:
    """Which file, and which content of it, HQ means: a folder counts by its id alone."""
    from .ask_operations import _digest

    tag = "" if got["dir"] else got["etag"]
    return _digest([f"id {got['file_id']}", f"tag {tag}"])


async def prepare(
    turn, args: dict, attachments: list[dict], from_mail: set[str], from_web: set[str] = frozenset()
) -> dict:
    """What `propose_storage` stages: ``{op, target, title, fields, files, ref}``. ``turn`` is the
    turn's connectors; ``from_mail`` the ids of the files this turn took from a mail, ``from_web``
    of those it saved from a website (#2909), the server's own record
    (`ask_orchestrator._connector_take_file`, `ask_web`). Raises ``Refused``."""
    if not offered():
        raise Refused(prompts.for_model(NOT_YET), "not_available")
    op_id = ACTIONS.get(args.get("action"))  # type: ignore[arg-type]
    if op_id is None:
        raise Refused(f"refused: action is one of {', '.join(ACTIONS)}")
    idx, listed = connector_hq._listed(turn, args)
    if listed["category"] != "storage":
        raise Refused("refused: that connector holds no files", "bad_arguments")

    def ref(key: str, allowed: tuple[str, ...]) -> tuple[str, str]:
        kind, parts = connector_hq._ref(turn, idx, {"item_ref": args.get(key)}, allowed)
        return kind, parts["path"]

    def attached() -> list[dict]:
        from . import hq_handoff_files

        made = {"mail": from_mail, "web": from_web}
        try:
            got = hq_handoff_files.select(attachments, [args.get("attachment_index")])
        except hq_handoff_files.Refused as e:
            raise Refused(
                str(e).replace("attachment_indexes", "attachment_index"), e.code
            ) from None
        return [{**f, **{k: True for k, ids in made.items() if f["id"] in ids}} for f in got]

    files: list[dict] = []
    is_dir = op_id == FOLDER
    if op_id == MOVE:
        kind, path = ref("item_ref", ("doc", "folder"))
        if not path:
            raise Refused("refused: the top of the files can't be moved")
        if args.get("folder_ref") is None and args.get("name") is None:
            raise Refused("refused: a move needs folder_ref, name or both")
        into = (
            _parent(path) if args.get("folder_ref") is None else ref("folder_ref", ("folder",))[1]
        )
        name = _name(path) if args.get("name") is None else _new_name(args["name"])
        to = _filed(f"{into}/{name}".lstrip("/"))
        fields: dict = {"path": _filed(path), "to": to}
    elif op_id in (REPLACE, DELETE):
        kind, path = ref("item_ref", ("doc",) if op_id == REPLACE else ("doc", "folder"))
        if kind == "folder":
            raise Refused(NO_FOLDER_DELETE)
        if op_id == REPLACE:
            files = attached()
        name = _name(path)
        to = _filed(path)
        fields = {"path": to}
    else:
        _kind, into = ref("folder_ref", ("folder",))
        if op_id == UPLOAD:
            files = attached()
        named = args.get("name")
        name = _new_name(files[0]["name"] if files and named is None else named)
        to = _made_at(f"{into}/{name}".lstrip("/"))
        fields = {"path": to}

    def allowed() -> bool:
        inst = _instance(listed["id"])
        return inst is not None and store.writable(inst, _paths(op_id, fields))

    if not await asyncio.to_thread(allowed):
        raise Refused(
            "refused: HQ can't file through that connector now; list again",
            "not_available",
        )
    if op_id in (MOVE, REPLACE, DELETE):
        got = await _source(turn, listed, path)
        if op_id != MOVE and got["dir"]:
            raise Refused(
                NO_FOLDER_DELETE if op_id == DELETE else "refused: that is a folder, not a file"
            )
        if op_id == DELETE and not (got["file_id"] and got["etag"]):
            raise Refused("refused: the server names no version of that", "not_available")
        fields["version"] = _version(got)
        is_dir = got["dir"]
    return {
        "op": op_id,
        "target": listed["id"],
        "title": name if op_id != MOVE else _name(path),
        "fields": fields,
        "files": files,
        "index": idx,
        "ref": "" if op_id == DELETE else f"folder:{to}/" if is_dir else f"doc:{to}",
    }


# ---- running it ---------------------------------------------------------------------------------


def _blob(cid: str, f: dict) -> bytes:
    """The file's bytes, read at the effect: still there, never one shared as a secret."""
    if ask_attachments.read_secret(cid, f["id"]):
        raise ask_attachments.AttachmentRefused(
            "it was shared as a secret file, and those stay here"
        )
    fd, size = ask_attachments.open_blob(cid, f["id"])
    with os.fdopen(fd, "rb") as src:
        if size > connector_http.FILE_MAX:
            raise ask_attachments.AttachmentRefused("that file is too large to file")
        data = src.read(connector_http.FILE_MAX + 1)
    if len(data) != size:
        raise ask_attachments.AttachmentRefused("that file changed while it was read")
    return data


def _bound(iid: str, connection: int) -> connector_http.Bound:
    inst = _instance(iid)
    if inst is None or _connection(inst) != connection:
        raise connector_http.ConnectorError("stale", "the connector changed")
    return replace(service._bound(inst), principal=(inst["tested"] or {}).get("login", ""))


class _NotAdmitted(Exception):
    """HQ's act is no longer allowed right before its request; nothing was sent."""


def _gate():
    """Asked right before each write leaves: HQ's grant, the pause and the mail limit as they are
    then (`asgi_call.RUNNER_ADMIT`). Unset on a tap of the Commander's."""
    admit = asgi_call.RUNNER_ADMIT.get()

    def gate() -> None:
        why = admit() if admit is not None else ""
        if why:
            raise _NotAdmitted(why)

    return gate


async def _settle(work, facts: dict, *, did: str, failed: str, there: str) -> dict:
    """Run one step and say how it ended. ``did`` when the server confirmed it, ``there`` when its
    answer was lost but the result stands; ``failed`` names the step for the failure sentence
    (a code, `_failed`)."""
    from . import ask_operations as ops

    try:
        got = await work
    except _NotAdmitted as e:
        return {"state": ops.PENDING, "reason": str(e)}
    except connector_http.ConnectorError as e:
        return {"state": ops.FAILED, "outcome": _failed(failed, e.code, e.detail)}
    except ask_attachments.AttachmentRefused as e:
        return {"state": ops.FAILED, "outcome": _failed(failed, "", e.detail, said=True)}
    if got["outcome"] == "failed":
        return {"state": ops.FAILED, "outcome": _failed(failed, got["code"])}
    if got["outcome"] == "unconfirmed":
        return {"state": ops.UNCONFIRMED, "outcome": _c("cards.storage.unconfirmed", **_at(facts))}
    out = {"state": ops.DONE, "outcome": did if got["outcome"] == "done" else there}
    if got["outcome"] == "done":
        out["got"] = got
    return out


def _made(out: dict, facts: dict, path: str, *, is_dir: bool, back: str = "") -> dict:
    """The entry's record Undo works from; none unless the server confirmed the step and named
    the file."""
    got = out.pop("got", None)
    if got and got["file_id"] and (is_dir or got["etag"]):
        out["made"] = {
            "path": path,
            "back": back,
            "file_id": got["file_id"],
            "etag": "" if is_dir else got["etag"],
            "dir": is_dir,
            "connection": facts["connection"],
        }
    return out


_LOST = "The server's answer was lost, so there is no Undo."


async def _upload(cid, target, fields, facts, app, operator) -> dict:
    path, f = fields["path"], fields["_files"][0]
    gate = _gate()

    async def work():
        data = await asyncio.to_thread(_blob, cid, f)
        bound = await asyncio.to_thread(_bound, target, facts["connection"])
        return await nextcloud.upload(bound, path, data, gate=gate)

    at = {"path": shown(path), **_at(facts)}
    out = await _settle(
        work(),
        facts,
        did=_c("cards.storage.filed", **at),
        failed="filed",
        there=_c("cards.storage.there", **at),
    )
    return _made(out, facts, path, is_dir=False)


async def _folder(cid, target, fields, facts, app, operator) -> dict:
    path, gate = fields["path"], _gate()

    async def work():
        bound = await asyncio.to_thread(_bound, target, facts["connection"])
        return await nextcloud.make_folder(bound, path, gate=gate)

    at = {"path": shown(path), **_at(facts)}
    out = await _settle(
        work(),
        facts,
        did=_c("cards.storage.folderMade", **at),
        failed="folder",
        there=_c("cards.storage.folderThere", **at),
    )
    return _made(out, facts, path, is_dir=True)


async def _move(cid, target, fields, facts, app, operator) -> dict:
    path, to, gate = fields["path"], fields["to"], _gate()
    was: dict = {}

    async def work():
        bound = await asyncio.to_thread(_bound, target, facts["connection"])
        now = await nextcloud.facts(replace(bound, for_write=(path,)), path)
        if now is None:
            return {"outcome": "failed", "code": "not_found"}
        if _version(now) != fields["version"]:
            return {"outcome": "failed", "code": "changed"}
        was.update(now)
        return await nextcloud.move(
            bound, path, to, file_id=now["file_id"], etag=now["etag"], gate=gate
        )

    renamed = _parent(path) == _parent(to)
    at = {"path": shown(to), **_at(facts)}
    out = await _settle(
        work(),
        facts,
        did=_c("cards.storage.renamed", name=_name(to), **at)
        if renamed
        else _c("cards.storage.moved", **at),
        failed="renamed" if renamed else "moved",
        there=_c("cards.storage.there", **at),
    )
    return _made(out, facts, to, is_dir=bool(was.get("dir")), back=path)


async def _as_seen(target: str, fields: dict, facts: dict):
    """``(binding, facts now)`` while it is what HQ saw, else ``(None, how it ends)``."""
    path = fields["path"]
    bound = await asyncio.to_thread(_bound, target, facts["connection"])
    now = await nextcloud.facts(replace(bound, for_write=(path,)), path)
    if now is None:
        return None, {"outcome": "failed", "code": "not_found"}
    if _version(now) != fields["version"]:
        return None, {"outcome": "failed", "code": "changed"}
    return bound, now


async def _replace(cid, target, fields, facts, app, operator) -> dict:
    path, f, gate = fields["path"], fields["_files"][0], _gate()

    async def work():
        data = await asyncio.to_thread(_blob, cid, f)
        bound, now = await _as_seen(target, fields, facts)
        if bound is None:
            return now
        return await nextcloud.replace_file(
            bound, path, data, file_id=now["file_id"], etag=now["etag"], gate=gate
        )

    at = {"path": shown(path), **_at(facts)}
    out = await _settle(
        work(),
        facts,
        did=_c("cards.storage.replaced", **at),
        failed="replaced",
        there=_c("cards.storage.there", **at),
    )
    out.pop("got", None)
    return out


async def _delete(cid, target, fields, facts, app, operator) -> dict:
    path, gate = fields["path"], _gate()

    async def work():
        bound, now = await _as_seen(target, fields, facts)
        if bound is None:
            return now
        return await nextcloud.delete(
            bound, path, file_id=now["file_id"], etag=now["etag"], gate=gate
        )

    at = {"path": shown(path), **_at(facts)}
    out = await _settle(
        work(),
        facts,
        did=_c("cards.storage.deleted", **at),
        failed="deleted",
        there=_c("cards.storage.gone", **at),
    )
    out.pop("got", None)
    return out


async def _undo(cid, target, fields, facts, app, operator) -> dict:
    """The Commander's Undo of one recorded step: a move goes back, anything HQ made goes into
    :data:`UNDONE`. Paths, id and version come from the record."""
    from . import ask_operations as ops

    act = await asyncio.to_thread(_act_of, cid, target)
    if act is None:
        return {"state": ops.FAILED, "outcome": _c("cards.storage.undoGone")}
    made = act["made"]
    path, version = made["path"], {"file_id": made["file_id"], "etag": made["etag"]}
    landed: dict = {}

    async def work():
        bound = await asyncio.to_thread(_bound, act["target"], made["connection"])
        if made["back"]:
            landed["path"] = made["back"]
            return await nextcloud.move(bound, path, made["back"], **version)
        aside = f"{_parent(path)}/{UNDONE}".lstrip("/")
        got = await nextcloud.put_away(bound, path, aside, **version)
        landed["path"] = got.get("path", "")
        return got

    out = await _settle(work(), facts, did="", failed="undone", there="")
    out.pop("got", None)
    if out["state"] == ops.DONE:  # either way it stands where Undo puts it
        key = "cards.storage.undoneBack" if made["back"] else "cards.storage.undoneMoved"
        out["outcome"] = _c(key, path=shown(landed["path"]), **_at(facts))
    return out


# ---- the catalog --------------------------------------------------------------------------------


def _describe(op_id: str, fields: dict, facts: dict) -> str:
    at = _at(facts)
    if op_id == UNDO:
        return _c("cards.storage.undoDescribe", **at)
    path = fields["path"]
    if op_id == UPLOAD:
        return _c("cards.storage.uploadDescribe", name=_name(path), into=shown(_parent(path)), **at)
    if op_id == FOLDER:
        return _c("cards.storage.folderDescribe", path=shown(path), **at)
    if op_id == REPLACE:
        return _c("cards.storage.replaceDescribe", path=shown(path), **at)
    if op_id == DELETE:
        return _c("cards.storage.deleteDescribe", path=shown(path), **at)
    to = fields["to"]
    if _parent(path) == _parent(to):
        return _c("cards.storage.renameDescribe", path=shown(path), name=_name(to), **at)
    return _c("cards.storage.moveDescribe", path=shown(path), to=shown(to), **at)


def _no_route(*_a):
    raise RuntimeError("a storage operation runs its own steps")


def storage_ops() -> tuple[Operation, ...]:
    from .ask_operations import Operation

    rows = (
        (UPLOAD, "upload", "File a document", "File it", "storage", ("path",), _upload),
        (FOLDER, "make_folder", "Make a folder", "Make it", "storage", ("path",), _folder),
        (MOVE, "move", "Move or rename", "Move it", "storage", ("path", "to", "version"), _move),
        (
            REPLACE,
            "replace",
            "Save over a file",
            "Save over it",
            "storage",
            ("path", "version"),
            _replace,
        ),
        (
            DELETE,
            "delete",
            "Delete from storage",
            "Delete it",
            "storage",
            ("path", "version"),
            _delete,
        ),
        (UNDO, "undo", "Filing", "Undo", "storage", (), _undo),
    )
    return tuple(
        Operation(
            op_id,
            GROUP,
            action,
            label,
            verb,
            "reversible"
            if op_id == UNDO
            else "destructive"
            if op_id in (REPLACE, DELETE)
            else "external",
            target,
            fields,
            _no_route,
            partial(_describe, op_id),
            _no_route,
            run=run,
        )
        for op_id, action, label, verb, target, fields, run in rows
    )
