"""The `nextcloud` adapter (#1829, writing #2875): the Commander's own files, exactly these requests
under the instance's origin.

* ``GET /ocs/v2.php/cloud/user`` and one ``PROPFIND Depth:1`` of the root — the probe
* ``PROPFIND Depth:1 /remote.php/dav/files/<id>/<path>/`` — a folder
* ``GET /ocs/v2.php/search/providers/files/search?term=`` — search by name
* ``PROPFIND Depth:0`` then ``GET /remote.php/dav/files/<id>/<path>`` — one text file
* ``PROPFIND Depth:0`` and ``Depth:1`` for the page where the Commander chooses folders: names,
  and whether others see a folder
* writing, only inside folders the Commander chose (`store.writable`): ``PUT`` with
  ``If-None-Match: *``, ``MKCOL``, ``MOVE`` with ``Overwrite: F``, and the ``PROPFIND Depth:0`` and
  ``GET`` that check them

``<id>`` is the user ID Nextcloud names in the probe, which can differ from the login name the
app password signs in with (LDAP, e-mail logins); it is kept as ``tested.login`` and reaches the
adapter as ``Bound.principal``.

**A reply cannot steer a read elsewhere.** Every ``href`` is decoded and normalised, and must lie
under the account's own DAV root, or the entry is dropped. Paths are validated with
`common.valid_path` both when listed and again when a ref is used. A read sends only GET
and PROPFIND for this kind, with the PROPFIND body fixed there, and parses XML only after refusing
any document type or entity.
"""

from __future__ import annotations

import asyncio
import hashlib
import xml.etree.ElementTree as ET
from dataclasses import replace
from email.utils import parsedate_to_datetime
from urllib.parse import unquote, urlsplit

from ... import connector_http
from ...connector_http import Bound, ConnectorError
from ...error_text import said
from .common import DIR_MAX, FILE_MAX_BYTES, SEARCH_LIMIT, seg, text, valid_path

DAV = "{DAV:}"
DAV_ROOT = "/remote.php/dav/files/"
#: Content types read as text. Anything else is refused before the GET; the bytes are checked
#: again after it (no NUL, valid UTF-8).
TEXT_TYPES = frozenset(
    {
        "application/json",
        "application/xml",
        "application/x-yaml",
        "application/yaml",
        "application/toml",
        "application/javascript",
        "application/x-sh",
        "application/x-shellscript",
        "application/sql",
    }
)


def _root(principal: str) -> str:
    if not principal or "/" in principal:
        raise ConnectorError(
            "needs_test",
            said(
                "test the connector first: its user is not known",
                "errorsConnectorAdapters.shared.testFirst",
            ),
        )
    return DAV_ROOT + seg(principal)


def _dav_path(principal: str, path: str, *, folder: bool) -> str:
    if not valid_path(path):
        raise ConnectorError(
            "refused",
            said("not a path in your files", "errorsConnectorAdapters.nextcloud.notInFiles"),
        )
    base = _root(principal)
    if path == "":
        return base + "/"
    return base + "/" + "/".join(seg(s) for s in path.split("/")) + ("/" if folder else "")


def _is_text(content_type: str) -> bool:
    kind = content_type.split(";", 1)[0].strip().lower()
    return kind.startswith("text/") or kind in TEXT_TYPES


def _prop(response, name: str, ns: str = DAV):
    """``<d:prop>/<name>`` from the 200 propstat of one ``<d:response>``, or None."""
    for stat in response.findall(f"{DAV}propstat"):
        status = stat.findtext(f"{DAV}status") or ""
        if " 200 " not in f"{status} ":
            continue
        prop = stat.find(f"{DAV}prop")
        if prop is not None:
            found = prop.find(f"{ns}{name}")
            if found is not None:
                return found
    return None


def _modified(value: str | None) -> str:
    if not value:
        return ""
    try:
        return parsedate_to_datetime(value).isoformat()
    except (TypeError, ValueError):
        return ""


def _entries(root_el, principal: str, folder: str) -> list[dict]:
    """A multistatus reply as ``[{name, type, path, size, modified, content_type}]``: only hrefs
    under this account's own root, never the folder itself, at most ``DIR_MAX`` (`listing` says
    whether that cap cut it)."""
    if root_el.tag != f"{DAV}multistatus":
        raise ConnectorError(
            "bad_reply",
            said(
                "the server did not answer as WebDAV does",
                "errorsConnectorAdapters.nextcloud.notWebdav",
            ),
        )
    prefix = DAV_ROOT + principal + "/"
    out: list[dict] = []
    for response in root_el.findall(f"{DAV}response"):
        href = response.findtext(f"{DAV}href") or ""
        try:
            decoded = unquote(urlsplit(href).path, errors="strict")
        except (UnicodeDecodeError, ValueError):
            continue
        if not decoded.startswith(prefix):
            continue  # outside the account's files: dropped, never followed
        rel = decoded[len(prefix) :].rstrip("/")
        if rel == folder.rstrip("/") or not valid_path(rel) or rel == "":
            continue
        is_dir = (
            (rt := _prop(response, "resourcetype")) is not None
            and rt.find(f"{DAV}collection") is not None
        )  # fmt: skip
        out.append(
            {
                "name": rel.rsplit("/", 1)[-1],
                "type": "dir" if is_dir else "file",
                "path": rel,
                "size": _size(response),
                "modified": _modified(_text_of(response, "getlastmodified")),
                "content_type": text(_text_of(response, "getcontenttype"), 100),
            }
        )
        if len(out) >= DIR_MAX:
            break
    return out


#: The longest size a reply may state, in digits (a petabyte has 16). A longer or non-decimal
#: `getcontentlength` is a malformed reply, never converted: Python refuses `int()` past 4300
#: digits, and that error must not escape the connector's own (Hermes on #1834).
SIZE_DIGITS_MAX = 16


def _size(response) -> int:
    el = _prop(response, "getcontentlength")
    raw = (el.text or "").strip() if el is not None else ""
    if raw == "":
        return 0
    if not (raw.isascii() and raw.isdigit()) or len(raw) > SIZE_DIGITS_MAX:
        raise ConnectorError(
            "bad_reply",
            said(
                "the server reported a file size that is not a size",
                "errorsConnectorAdapters.nextcloud.badSize",
            ),
        )
    return int(raw)


def _text_of(response, name: str) -> str:
    el = _prop(response, name)
    return (el.text or "").strip() if el is not None else ""


async def _propfind(bound: Bound, path: str, depth: str):
    return await connector_http._request(
        bound, "PROPFIND", path, propfind="entries", depth=depth, reply="xml"
    )


def _ocs_data(reply: object) -> dict:
    """An OCS reply's ``ocs.data`` object, or `bad_reply`: every level is type-checked before it
    is read, so a malformed envelope is a connector error, never an AttributeError and never an
    apparently empty answer (Hermes on #1834)."""
    ocs = reply.get("ocs") if isinstance(reply, dict) else None
    data = ocs.get("data") if isinstance(ocs, dict) else None
    if not isinstance(data, dict):
        raise ConnectorError(
            "bad_reply",
            said(
                "the address did not answer as Nextcloud does",
                "errorsConnectorAdapters.shared.notNextcloud",
            ),
        )
    return data


async def probe(bound: Bound) -> dict:
    """The user ID Nextcloud names for these credentials, and how many items the root holds."""
    me = await connector_http._request(bound, "GET", "/ocs/v2.php/cloud/user", {"format": "json"})
    data = _ocs_data(me)
    uid = data.get("id") if isinstance(data, dict) else None
    if not isinstance(uid, str) or not uid or "/" in uid or len(uid) > 64:
        raise ConnectorError(
            "bad_reply",
            said(
                "the address did not answer as Nextcloud does",
                "errorsConnectorAdapters.shared.notNextcloud",
            ),
        )
    entries = _entries(await _propfind(bound, _root(uid) + "/", "1"), uid, "")
    return {"login": uid, "repos": len(entries)}


async def list_folder(bound: Bound, path: str) -> dict:
    """``{entries, complete}``: ``complete`` is False when the folder held more than ``DIR_MAX``
    entries (a reply over the transport's 1 MiB cap is an error, ``too_large``, never a partial
    list)."""
    folder = path.rstrip("/")
    root_el = await _propfind(bound, _dav_path(bound.principal, folder, folder=True), "1")
    entries = _entries(root_el, bound.principal, folder)
    listed = len(root_el.findall(f"{DAV}response")) - 1  # the folder itself is one response
    return {"entries": entries, "complete": listed <= DIR_MAX}


async def search(bound: Bound, query: str) -> dict:
    """``{entries: [{name, type, path}], complete}`` from Nextcloud's unified search (the files
    provider). A result names its file by ``attributes.path``, a path relative to the user's
    files (``/Documents/plan.txt``); its ``resourceUrl`` is a web link and is never used. A result
    without a path that `common.valid_path` accepts (``..``, ``.``, empty or control characters)
    is dropped, so only a path under the account's own DAV root is ever minted. ``complete`` is
    False when Nextcloud said more results exist (``isPaginated`` with a ``cursor``) or the page
    was full."""
    got = await connector_http._request(
        bound,
        "GET",
        "/ocs/v2.php/search/providers/files/search",
        {"term": query, "limit": SEARCH_LIMIT, "format": "json"},
    )
    data = _ocs_data(got)
    rows = data.get("entries")
    if not isinstance(rows, list):
        raise ConnectorError("bad_reply", "the address did not answer as Nextcloud search does")
    out: list[dict] = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        attrs = row.get("attributes") if isinstance(row.get("attributes"), dict) else {}
        raw = attrs.get("path")
        if not isinstance(raw, str):
            continue
        rel = raw.strip("/")
        if not rel or not valid_path(rel):
            continue
        icon = text(row.get("icon"), 200).lower()
        out.append(
            {
                "name": rel.rsplit("/", 1)[-1],
                "type": "dir" if "folder" in icon else "file",
                "path": rel,
            }
        )
    more = (
        isinstance(data, dict) and bool(data.get("isPaginated")) and data.get("cursor") is not None
    )
    full = isinstance(rows, list) and len(rows) >= SEARCH_LIMIT
    return {"entries": out[:SEARCH_LIMIT], "complete": not (more or full)}


async def read_file(bound: Bound, path: str) -> dict:
    if path == "":
        raise ConnectorError("refused", "not a file path")
    meta = _entries_self(
        await _propfind(bound, _dav_path(bound.principal, path, folder=False), "0")
    )
    if meta["dir"]:
        raise ConnectorError("refused", "that path is a folder; list it instead")
    if meta["size"] > FILE_MAX_BYTES:
        raise ConnectorError("too_large", "that file is too large to read here")
    if not _is_text(meta["content_type"]):
        raise ConnectorError("binary", "that file is not text; only text is read")
    raw = await connector_http._request(
        bound, "GET", _dav_path(bound.principal, path, folder=False), reply="text"
    )
    if not isinstance(raw, bytes) or len(raw) > FILE_MAX_BYTES:
        raise ConnectorError("too_large", "that file is too large to read here")
    if b"\x00" in raw:
        raise ConnectorError("binary", "that file is binary; only text is read")
    try:
        decoded = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ConnectorError("binary", "that file is not UTF-8 text; only text is read") from None
    return {
        "path": path,
        "size": len(raw),
        "modified": meta["modified"],
        "content_type": meta["content_type"],
        "text": decoded,
    }


def _entries_self(root_el) -> dict:
    """A Depth:0 reply: the one resource's own properties."""
    if root_el.tag != f"{DAV}multistatus":
        raise ConnectorError(
            "bad_reply",
            said(
                "the server did not answer as WebDAV does",
                "errorsConnectorAdapters.nextcloud.notWebdav",
            ),
        )
    response = root_el.find(f"{DAV}response")
    if response is None:
        raise ConnectorError("not_found", "no such file")
    rt = _prop(response, "resourcetype")
    size = _size(response)
    return {
        "dir": rt is not None and rt.find(f"{DAV}collection") is not None,
        "size": size,
        "modified": _modified(_text_of(response, "getlastmodified")),
        "content_type": text(_text_of(response, "getcontenttype"), 100),
    }


# ---- writing (#2875) ----------------------------------------------------------------------------
#
# NEVER OVERWRITES: the server refuses, through the request's own precondition; the look before it
# only makes the answer clearer (and catches a server that ignores the precondition). NEVER
# DELETES: there is no such request. NEVER REPEATS: an ambiguous end is settled by looking.
#
# Every function answers ``{outcome, code, …}``:
#   ``done``         the server said HQ made it, and it was checked. Only this may offer Undo.
#   ``present``      the server's answer was lost, and what HQ wanted stands there. Someone else may
#                    have made the same thing at that moment, so it is never HQ's to undo.
#   ``failed``       nothing changed.
#   ``unconfirmed``  not known: say so; the Commander looks.
# A `ConnectorError` raised instead means that nothing was sent.

#: One write at a time per connector, and one deadline for all of it: the looks, the write and the
#: read-back together (10 MB both ways fits a 2 Mbit/s line).
OPERATION_TIMEOUT_S = 120.0
_BUSY: set[str] = set()

OC = "{http://owncloud.org/ns}"


async def facts(bound: Bound, path: str) -> dict | None:
    """``{dir, size, etag, file_id}`` of one path, or None when nothing is there."""
    try:
        root_el = await connector_http._request(
            bound,
            "PROPFIND",
            _dav_path(bound.principal, path, folder=False),
            propfind="facts",
            depth="0",
            reply="xml",
        )
    except ConnectorError as e:
        if e.code == "not_found":
            return None
        raise
    if root_el.tag != f"{DAV}multistatus":
        raise ConnectorError(
            "bad_reply",
            said(
                "the server did not answer as WebDAV does",
                "errorsConnectorAdapters.nextcloud.notWebdav",
            ),
        )
    response = root_el.find(f"{DAV}response")
    if response is None:
        raise ConnectorError(
            "bad_reply",
            said(
                "the server did not answer as WebDAV does",
                "errorsConnectorAdapters.nextcloud.notWebdav",
            ),
        )
    rt = _prop(response, "resourcetype")
    is_dir = rt is not None and rt.find(f"{DAV}collection") is not None
    etag = _text_of(response, "getetag")
    fid = _prop(response, "fileid", OC)
    return {
        "dir": is_dir,
        "size": _size(response),
        "etag": etag if connector_http.ETAG_RE.fullmatch(etag) else "",
        "file_id": text((fid.text or "").strip() if fid is not None else "", 40),
    }


class _Sent(list):
    """Non-empty from the moment the write may have left. ``gate`` is asked right before the request
    goes (`connector_http._write_once`): it raises what stops it, and nothing is sent."""

    gate = None


async def _operation(bound: Bound, paths: tuple[str, ...], work, gate=None) -> dict:
    """Run ``work(bound, sent)`` on a binding for exactly ``paths``, alone on its connector and
    under the one deadline."""
    if not all(p and valid_path(p) for p in paths):
        raise ConnectorError(
            "refused",
            said("not a path in your files", "errorsConnectorAdapters.nextcloud.notInFiles"),
        )
    if bound.instance_id in _BUSY:
        raise ConnectorError("busy", "another file is being filed there right now")
    _BUSY.add(bound.instance_id)
    sent = _Sent()
    sent.gate = gate
    try:
        async with asyncio.timeout(OPERATION_TIMEOUT_S):
            return await work(replace(bound, for_write=paths, for_read=False), sent)
    except TimeoutError:
        if sent:
            return _end("unconfirmed", "no_answer")
        raise ConnectorError("timeout", "the server did not answer in time") from None
    finally:
        _BUSY.discard(bound.instance_id)


def _ours(got: dict) -> str:
    """What a checked result counts as: ``done`` only on the server's own 201 for HQ's request."""
    return "done" if got["outcome"] == "done" else "present"


async def _send(bound: Bound, sent: _Sent, op: str, path: str, **more) -> dict:
    sent.append(True)
    got = await connector_http._write_once(bound, op, path, gate=sent.gate, **more)
    if got["outcome"] == "failed":
        sent.clear()  # refused: nothing changed, however long the answer to "why" takes
    return got


def _end(outcome: str, code: str = "", **more) -> dict:
    return {"outcome": outcome, "code": code, **more}


async def upload(bound: Bound, path: str, data: bytes, *, gate=None) -> dict:
    """Put a NEW file at ``path`` and read it back: ``done`` with ``{sha256, size, etag,
    file_id}`` only when the server made it and the same bytes stand there."""
    return await _operation(bound, (path,), lambda b, sent: _upload(b, sent, path, data), gate)


async def _upload(bound: Bound, sent: _Sent, path: str, data: bytes) -> dict:
    want = hashlib.sha256(data).hexdigest()
    if await facts(bound, path) is not None:
        return _end("failed", "exists")
    dav = _dav_path(bound.principal, path, folder=False)
    got = await _send(bound, sent, "upload", dav, content=data)
    if got["outcome"] == "failed":
        return _end("failed", got["code"])
    try:
        raw = await connector_http._request(bound, "GET", dav, reply="text")
        now = await facts(bound, path)
    except ConnectorError as e:
        return _end("unconfirmed", got["code"] or e.code[:40])
    if now is None or not isinstance(raw, bytes) or hashlib.sha256(raw).hexdigest() != want:
        return _end("unconfirmed", "mismatch")
    if got["code"] == "not_new":
        return _end("unconfirmed", "not_new")  # it stands there, but something was replaced
    return _end(_ours(got), sha256=want, size=len(data), etag=now["etag"], file_id=now["file_id"])


async def make_folder(bound: Bound, path: str, *, gate=None) -> dict:
    """Make ONE new folder; its parent must exist."""
    return await _operation(bound, (path,), lambda b, sent: _make_folder(b, sent, path), gate)


async def _make_folder(bound: Bound, sent: _Sent, path: str) -> dict:
    if await facts(bound, path) is not None:
        return _end("failed", "exists")
    dav = _dav_path(bound.principal, path, folder=True)
    got = await _send(bound, sent, "mkdir", dav)
    if got["outcome"] == "failed":
        return _end("failed", got["code"])
    try:
        now = await facts(bound, path)
    except ConnectorError as e:
        return _end("unconfirmed", got["code"] or e.code[:40])
    if now is None or not now["dir"]:
        return _end("unconfirmed", got["code"] or "mismatch")
    return _end(_ours(got), etag=now["etag"], file_id=now["file_id"])


def _same(was: dict, file_id: str, etag: str) -> bool:
    """Whether what stands there is still the file, in the version, HQ means. A folder has no
    version of its own."""
    if not was["file_id"] or was["file_id"] != file_id:
        return False
    return was["dir"] or bool(was["etag"] and was["etag"] == etag)


async def move(bound: Bound, path: str, to: str, *, file_id: str, etag: str, gate=None) -> dict:
    """Move or rename the file or folder that ``path`` was when HQ read it (``file_id``, and
    ``etag`` for a file) to a place where nothing stands."""
    return await _operation(
        bound,
        (path, to),
        lambda b, sent: _move(b, sent, path, to, file_id=file_id, etag=etag),
        gate,
    )


async def _move(bound: Bound, sent: _Sent, path: str, to: str, *, file_id: str, etag: str) -> dict:
    if to == path or to.startswith(path + "/"):
        return _end("failed", "same_place")
    was = await facts(bound, path)
    if was is None:
        return _end("failed", "not_found")
    if not _same(was, file_id, etag):
        return _end("failed", "changed")
    if await facts(bound, to) is not None:
        return _end("failed", "exists")
    got = await _send(
        bound,
        sent,
        "move",
        _dav_path(bound.principal, path, folder=was["dir"]),
        to=_dav_path(bound.principal, to, folder=was["dir"]),
        # A folder has no version to check on the server; its file id was checked above.
        if_match=None if was["dir"] else was["etag"],
    )
    if got["outcome"] == "failed":
        if got["status"] != 412:
            return _end("failed", got["code"])
        # Either precondition refused it: the target got taken, or the file changed.
        try:
            return _end("failed", "changed" if await facts(bound, to) is None else "exists")
        except ConnectorError:
            return _end("failed", "exists")
    try:
        now, left = await facts(bound, to), await facts(bound, path)
    except ConnectorError as e:
        return _end("unconfirmed", got["code"] or e.code[:40])
    # What stands there must be what HQ read, whatever the server answered: a folder carries no
    # version the request could check, so another one put in its place just before goes along.
    if now is None or now["file_id"] != file_id or left is not None or got["code"] == "not_new":
        return _end("unconfirmed", got["code"] or "mismatch")
    return _end(_ours(got), etag=now["etag"], file_id=now["file_id"])


#: Names tried in the folder Undo uses: ``bill.pdf``, ``bill (2).pdf``, …
PUT_AWAY_NAMES = 10


def _numbered(name: str) -> list[str]:
    stem, dot, ext = name.rpartition(".")
    if not stem:
        stem, dot, ext = name, "", ""
    more = [f"{stem} ({n}){dot}{ext}" for n in range(2, PUT_AWAY_NAMES + 1)]
    return [n for n in (name, *more) if valid_path(n)]


async def put_away(bound: Bound, path: str, folder: str, *, file_id: str, etag: str) -> dict:
    """Undo of an upload or a new folder: move it into ``folder`` (made when it isn't there), under
    a number when its name is taken. ``path`` in the answer is where it went. A folder that holds
    something by now stays where it is."""
    names = [f"{folder}/{n}" for n in _numbered(path.rpartition("/")[2])]

    async def work(b: Bound, sent: _Sent) -> dict:
        was = await facts(b, path)
        if was is None:
            return _end("failed", "not_found")
        if not _same(was, file_id, etag):  # before the folder is made for nothing
            return _end("failed", "changed")
        if was["dir"] and (await list_folder(b, path))["entries"]:
            return _end("failed", "not_empty")
        there = await facts(b, folder)
        if there is None:
            await _make_folder(b, sent, folder)
            there = await facts(b, folder)
        if there is None or not there["dir"]:
            return _end("failed", "no_undone_folder")
        for to in names:
            got = await _move(b, sent, path, to, file_id=file_id, etag=etag)
            if (got["outcome"], got["code"]) != ("failed", "exists"):
                return {**got, "path": to}
        return _end("failed", "exists")

    return await _operation(bound, (path, folder, *names), work)


# ---- choosing folders (#2875) -------------------------------------------------------------------


def _seen_by_others(response) -> bool:
    """Whether a folder is shared: by the account itself, with it, or mounted from elsewhere."""
    types = _prop(response, "share-types", OC)
    perms = _prop(response, "permissions", OC)
    letters = (perms.text or "") if perms is not None else ""
    return (types is not None and len(types) > 0) or "S" in letters or "M" in letters


async def _look(bound: Bound, path: str, depth: str):
    root_el = await connector_http._request(
        bound,
        "PROPFIND",
        _dav_path(bound.principal, path, folder=True) if path else _root(bound.principal) + "/",
        propfind="folders",
        depth=depth,
        reply="xml",
    )
    if root_el.tag != f"{DAV}multistatus":
        raise ConnectorError(
            "bad_reply",
            said(
                "the server did not answer as WebDAV does",
                "errorsConnectorAdapters.nextcloud.notWebdav",
            ),
        )
    return root_el


async def folder_state(bound: Bound, path: str) -> dict:
    """``{gone, shared}`` of one folder. ``shared`` also when a folder above it is."""
    shared = False
    parts = path.split("/")
    for n in range(1, len(parts) + 1):
        try:
            root_el = await _look(bound, "/".join(parts[:n]), "0")
        except ConnectorError as e:
            if e.code == "not_found":
                return {"gone": True, "shared": False}
            raise
        response = root_el.find(f"{DAV}response")
        rt = _prop(response, "resourcetype") if response is not None else None
        if rt is None or rt.find(f"{DAV}collection") is None:
            return {"gone": True, "shared": False}
        shared = shared or _seen_by_others(response)
    return {"gone": False, "shared": shared}


async def subfolders(bound: Bound, path: str) -> dict:
    """``{shared, folders: [{path, name, shared}], complete}`` of one open folder."""
    shared = False
    if path:
        state = await folder_state(bound, path)
        if state["gone"]:
            raise ConnectorError(
                "not_found",
                said(
                    "that folder isn't there any more",
                    "errorsConnectorAdapters.nextcloud.folderGone",
                ),
            )
        shared = state["shared"]
    root_el = await _look(bound, path, "1")
    out = []
    for response in root_el.findall(f"{DAV}response"):
        one = ET.Element(root_el.tag)
        one.append(response)
        for e in _entries(one, bound.principal, path):
            if e["type"] == "dir":
                mine = shared or _seen_by_others(response)
                out.append({"path": e["path"], "name": e["name"], "shared": mine})
    out.sort(key=lambda f: f["name"].casefold())
    return {"shared": shared, "folders": out[:DIR_MAX], "complete": len(out) <= DIR_MAX}
