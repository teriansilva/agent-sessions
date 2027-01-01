"""The `caldav` adapter (#2881): calendars over CalDAV and address books over CardDAV, in a
Nextcloud, whose paths are fixed. Exactly these requests, each on a binding for one collection:

* ``GET /ocs/v2.php/cloud/user`` and one ``PROPFIND Depth:1`` of each home — the test and the page
* ``REPORT`` — appointments in a period (repeats worked out by the server), contacts by search
* ``GET`` — one entry, with the version it has
* ``PUT`` new (``If-None-Match: *``), ``PUT`` changed and ``DELETE``, both only under the version
  read (``If-Match``)

**Incomplete is never empty.** Every list says ``complete``; a limit, an entry that can't be read or
an answer cut by the server makes it False.

**A write** is one at a time per connector, under one deadline, checked by reading back, never
repeated. It answers as `nextcloud`'s writes do: ``done`` (checked, and HQ's own: only this may
offer Undo), ``present`` (the answer was lost and what HQ wanted stands there), ``failed`` (nothing
changed), ``unconfirmed``. A `ConnectorError` raised instead means that nothing was sent.
"""

from __future__ import annotations

import asyncio
import re
from dataclasses import replace
from datetime import UTC, datetime, timedelta, tzinfo
from urllib.parse import quote, unquote, urlsplit

from ... import connector_http, pim_text
from ...connector_http import Bound, ConnectorError
from ...error_text import said
from .common import COLLECTION_RE, text
from .nextcloud import DAV, OC, _ocs_data, _prop, _Sent

CAL = "{urn:ietf:params:xml:ns:caldav}"
CARD = "{urn:ietf:params:xml:ns:carddav}"
CS = "{http://calendarserver.org/ns/}"

PERIOD_MAX = timedelta(days=92)
EVENTS_MAX = 200
CONTACTS_MAX = 20
OPERATION_TIMEOUT_S = 30.0
_BUSY: set[str] = set()
#: An entry's own name on the server, as listed.
ENTRY_RE = re.compile(r"(?!\.{1,2}\Z)[A-Za-z0-9_.@~+=:, -]{1,250}")


def _quoted(path: str) -> str:
    return quote(path, safe="/")


def _home(bound: Bound, kind: str) -> str:
    place = "calendars" if kind == "calendars" else "addressbooks/users"
    if not bound.principal or "/" in bound.principal:
        raise ConnectorError(
            "needs_test",
            said(
                "test the connector first: its user is not known",
                "errorsConnectorAdapters.shared.testFirst",
            ),
        )
    return f"/remote.php/dav/{place}/{bound.principal}/"


def _entry(bound: Bound, name: str) -> str:
    if not ENTRY_RE.fullmatch(name):
        raise ConnectorError("refused", "not an entry's name")
    return _quoted(connector_http.collection_path(bound) + name)


def _multistatus(root_el):
    if root_el.tag != f"{DAV}multistatus":
        raise ConnectorError(
            "bad_reply",
            said(
                "the server did not answer as a calendar server does",
                "errorsConnectorAdapters.caldav.notCalendar",
            ),
        )
    return root_el


def _under(response, root: str) -> str | None:
    """The one path segment of a response's href below ``root``, or None: a reply can't steer a
    request elsewhere."""
    try:
        said = unquote(urlsplit(response.findtext(f"{DAV}href") or "").path, errors="strict")
    except (UnicodeDecodeError, ValueError):
        return None
    name = said.removeprefix(root).removesuffix("/")
    return name if said.startswith(root) and name and "/" not in name else None


async def probe(bound: Bound) -> dict:
    """Who the account is, and how many calendars and address books it has."""
    me = await connector_http._request(bound, "GET", "/ocs/v2.php/cloud/user", {"format": "json"})
    uid = _ocs_data(me).get("id")
    if not isinstance(uid, str) or not uid or "/" in uid or len(uid) > 64:
        raise ConnectorError(
            "bad_reply",
            said(
                "the address did not answer as Nextcloud does",
                "errorsConnectorAdapters.shared.notNextcloud",
            ),
        )
    return {"login": uid, "repos": len(await collections(replace(bound, principal=uid)))}


async def own_address(bound: Bound) -> str:
    """The account's own mail address, lower case, or "" when it has none."""
    me = await connector_http._request(bound, "GET", "/ocs/v2.php/cloud/user", {"format": "json"})
    said = _ocs_data(me).get("email")
    return said.strip().lower() if isinstance(said, str) and len(said) <= 254 else ""


# ---- calendars and address books ----------------------------------------------------------------


def _mine(response, me: str) -> bool:
    """Whether this account owns it. Nextcloud names a calendar's owner twice and an address book's
    only in the WebDAV field; each one it names has to be this account."""
    said = _prop(response, "owner-principal", OC)
    owners = [] if said is None else [said.text]
    owner = _prop(response, "owner")
    if owner is not None:
        owners.append(owner.findtext(f"{DAV}href"))
    return bool(owners) and all(
        unquote((o or "").strip()).rstrip("/").endswith(f"principals/users/{me}") for o in owners
    )


def _alone(response, me: str) -> bool:
    """Whether nobody else sees it: this account owns it, the list of people and groups it is
    shared with is there and empty, and it has no public link. Anything missing counts as shared."""
    invite, link = _prop(response, "invite", OC), _prop(response, "publish-url", CS)
    return _mine(response, me) and invite is not None and len(invite) == 0 and link is None


def _writable(response) -> bool:
    rights = _prop(response, "current-user-privilege-set")
    granted = set() if rights is None else {e.tag for p in rights for e in p}
    return bool(granted & {f"{DAV}all", f"{DAV}write", f"{DAV}write-content"})


def _own_words(response, me: str) -> bool:
    """Whether only this account puts entries there: it owns it and may write to it (one it may
    only read is filled by the server or an app, such as birthdays or recent mail contacts), it is
    no subscription, and everyone it is shared with may only read. Anything missing or unknown
    counts as someone else's."""
    rt, invite = _prop(response, "resourcetype"), _prop(response, "invite", OC)
    if not _mine(response, me) or not _writable(response) or rt is None or invite is None:
        return False
    if rt.find(f"{CS}subscribed") is not None:
        return False
    for who in invite:
        access = who.findall(f"{OC}access")
        if who.tag != f"{OC}user" or len(access) != 1:
            return False
        if [a.tag for a in access[0]] != [f"{OC}read"]:
            return False
    return True


def _collection(response, bound: Bound, kind: str, name: str) -> dict | None:
    rt = _prop(response, "resourcetype")
    is_kind = f"{CAL}calendar" if kind == "calendars" else f"{CARD}addressbook"
    path = f"{kind}/{name}"
    if rt is None or not COLLECTION_RE.fullmatch(path):
        return None
    subscribed = rt.find(f"{CS}subscribed") is not None
    if rt.find(is_kind) is None or subscribed:
        return None
    holds = _prop(response, "supported-calendar-component-set", CAL)
    if kind == "calendars" and holds is not None:
        if "VEVENT" not in {c.get("name") for c in holds}:
            return None  # a task list
    shown = _prop(response, "displayname")
    label = "".join(c for c in text(shown.text if shown is not None else "") if c.isprintable())
    if len(label) > 200:
        label = ""  # never its start: the guard needs a name whole
    return {
        "path": path,
        "name": label.strip() or name,
        "write": _writable(response),
        "shared": not _alone(response, bound.principal),
    }


async def _listed(bound: Bound, kind: str) -> dict:
    """``{path: response}`` of everything in the account's calendar or address book home.

    Asked of the home, never of one calendar: Nextcloud names the owner only in this list."""
    home = _home(bound, kind)
    root_el = await connector_http._request(
        replace(bound, collection="", for_change=False), "PROPFIND", _quoted(home),
        propfind="collections", depth="1", reply="xml",
    )  # fmt: skip
    out: dict = {}
    for response in _multistatus(root_el).findall(f"{DAV}response"):
        name = _under(response, home)
        if name:
            path = f"{kind}/{name}"
            out[path] = None if path in out else response  # two answers for one: none is believed
    return out


async def account(bound: Bound) -> tuple[list[dict], dict[str, ConnectorError]]:
    """``([{path, name, write, shared}], {kind: why it is missing})``: the account's calendars, then
    its address books. Raises when the server answered for neither. A server that has no such place
    (Nextcloud without its Contacts app) has none of that kind, once it answered for the other."""
    out: list[dict] = []
    missing: dict[str, ConnectorError] = {}
    for kind in ("calendars", "books"):
        try:
            found = await _listed(bound, kind)
        except ConnectorError as e:
            missing[kind] = e
            continue
        for path, response in found.items():
            if response is not None:
                row = _collection(response, bound, kind, path.partition("/")[2])
                if row:
                    out.append(row)
    if len(missing) == 2:
        raise missing["calendars"]
    return out, {k: e for k, e in missing.items() if e.code != "not_found"}


async def collections(bound: Bound) -> list[dict]:
    """`account`'s rows, whole or not at all: for the connection test and the Commander's page."""
    rows, missing = await account(bound)
    if missing:
        raise next(iter(missing.values()))
    return rows


async def private(bound: Bound) -> bool:
    """Whether nobody else sees the binding's calendar, read now. Unknown is False."""
    found = (await _listed(bound, "calendars")).get(bound.collection)
    return found is not None and _alone(found, bound.principal)


async def own_words(bound: Bound, kind: str) -> set[str]:
    """The calendars or address books nobody else can put text into, read now. One that isn't in
    the answer is unknown, and so someone else's."""
    rows = await _listed(bound, kind)
    return {p for p, r in rows.items() if r is not None and _own_words(r, bound.principal)}


# ---- reading ------------------------------------------------------------------------------------


def _entries(root_el, bound: Bound, data: str) -> tuple[list[tuple[str, str, pim_text.Doc]], bool]:
    """``([(name, version, document)], complete)`` from a REPORT."""
    root, out, whole = connector_http.collection_path(bound), [], True
    for response in _multistatus(root_el).findall(f"{DAV}response"):
        name = _under(response, root)
        body, etag = _prop(response, *data.split(" ")), _prop(response, "getetag")
        if name is None or body is None or not ENTRY_RE.fullmatch(name):
            whole = False  # the server cut its answer here, or says something we can't use
            continue
        try:
            doc = pim_text.parse((body.text or "").encode())
        except pim_text.Unsupported:
            whole = False
            continue
        whole = whole and not doc.broken
        version = (etag.text or "").strip() if etag is not None else ""
        out.append((name, version, doc))
    return out, whole


async def appointments(bound: Bound, start: datetime, end: datetime) -> dict:
    """``{events, complete}`` between two instants, by their start. Each is what
    `pim_text.events` says, with the ``entry`` it stands in."""
    # Local days: a period in which the clocks go back is an hour longer.
    if not timedelta(0) < end - start <= PERIOD_MAX + timedelta(hours=1):
        raise ConnectorError("bad_period", f"ask for at most {PERIOD_MAX.days} days")
    span = {
        "start": f"{start.astimezone(UTC):%Y%m%dT%H%M%SZ}",
        "end": f"{end.astimezone(UTC):%Y%m%dT%H%M%SZ}",
    }
    root_el = await connector_http._request(
        bound, "REPORT", _quoted(connector_http.collection_path(bound)),
        report=("events", span), reply="xml",
    )  # fmt: skip
    found, whole = _entries(root_el, bound, f"calendar-data {CAL}")
    out = []
    for name, version, doc in found:
        got = pim_text.events(doc)
        # An entry the server named for this period and we can read no time from is one we miss.
        whole = whole and len(got) == len(doc.owners(*pim_text.EVENT)) and bool(got)
        out += [{**e, "entry": name, "version": version} for e in got]
    out.sort(key=lambda e: _key(e["start"]))
    return {"events": out[:EVENTS_MAX], "complete": whole and len(out) <= EVENTS_MAX}


def _key(w: pim_text.When, tz: tzinfo = UTC) -> str:
    """A start as text that sorts, in one zone."""
    if w.day is not None:
        return f"{w.day:%Y%m%d}"
    return f"{w.at if w.floating else w.at.astimezone(tz):%Y%m%dT%H%M%S}"


async def find_contacts(bound: Bound, words: str) -> dict:
    """``{contacts, complete}``: at most `CONTACTS_MAX` that hold ``words`` in their name, number,
    mail address or organisation."""
    said = " ".join(words.split())
    if not 2 <= len(said) <= 100 or not said.isprintable():
        raise ConnectorError("bad_query", "search with 2 to 100 characters")
    root_el = await connector_http._request(
        bound, "REPORT", _quoted(connector_http.collection_path(bound)),
        report=("contacts", {"text": said, "limit": CONTACTS_MAX + 1}), reply="xml",
    )  # fmt: skip
    found, whole = _entries(root_el, bound, f"address-data {CARD}")
    out = [{**pim_text.contact(doc), "entry": name, "version": v} for name, v, doc in found]
    return {"contacts": out[:CONTACTS_MAX], "complete": whole and len(out) <= CONTACTS_MAX}


async def read_entry(bound: Bound, name: str) -> dict | None:
    """``{raw, etag}`` of one entry, or None when it isn't there."""
    headers: dict[str, str] = {}
    try:
        raw = await connector_http._request(
            bound, "GET", _entry(bound, name), headers_out=headers, reply="text"
        )
    except ConnectorError as e:
        if e.code == "not_found":
            return None
        raise
    if len(raw) > pim_text.ENTRY_MAX:
        raise ConnectorError("too_large", "that entry is too large")
    etag = headers.get("etag", "")
    return {"raw": raw, "etag": etag if connector_http.ETAG_RE.fullmatch(etag) else ""}


# ---- writing ------------------------------------------------------------------------------------


def _end(outcome: str, code: str = "", **more) -> dict:
    return {"outcome": outcome, "code": code, **more}


async def _operation(bound: Bound, work, gate) -> dict:
    if not bound.collection:
        raise ConnectorError("refused", "name a calendar or address book first")
    if bound.instance_id in _BUSY:
        raise ConnectorError("busy", "another change is being made there right now")
    _BUSY.add(bound.instance_id)
    sent = _Sent()
    sent.gate = gate
    try:
        async with asyncio.timeout(OPERATION_TIMEOUT_S):
            return await work(replace(bound, for_change=True), sent)
    except (ConnectorError, TimeoutError) as e:
        if sent:
            return _end("unconfirmed", getattr(e, "code", "timeout"))
        if isinstance(e, ConnectorError):
            raise
        raise ConnectorError("timeout", "the server did not answer in time") from None
    finally:
        _BUSY.discard(bound.instance_id)


async def _send(bound: Bound, sent: _Sent, op: str, name: str, **more) -> dict:
    # Its own look at the server first; what it returns is asked again right before the request.
    last = await sent.gate(bound) if sent.gate is not None else None
    sent.append(True)
    try:
        got = await connector_http._write_once(bound, op, _entry(bound, name), gate=last, **more)
    except ConnectorError:
        sent.clear()  # it raises only before a request is made (guests, a bad version)
        raise
    if got["outcome"] == "failed":
        sent.clear()  # the server refused, or no byte left: nothing changed
    return got


async def _settle(bound: Bound, name: str, raw: bytes, got: dict) -> dict:
    """Read back what now stands at ``name`` and compare it with what was sent."""
    if got["outcome"] == "failed":
        return got
    now = await read_entry(bound, name)
    if now is None or not now["etag"] or not pim_text.same(raw, now["raw"]):
        return _end("unconfirmed", got["code"] or "mismatch")
    # A 2xx that doesn't say "as asked" is no proof that HQ made it.
    ours = "done" if got["outcome"] == "done" else "present"
    return _end(ours, raw=now["raw"], etag=now["etag"])


async def add(bound: Bound, name: str, raw: bytes, *, gate=None) -> dict:
    """Put a NEW entry. ``done`` carries its bytes and version as the server keeps them."""

    async def work(b: Bound, sent: _Sent) -> dict:
        if await read_entry(b, name) is not None:
            return _end("failed", "exists")
        return await _settle(b, name, raw, await _send(b, sent, "add", name, content=raw))

    return await _operation(bound, work, gate)


async def change(bound: Bound, name: str, edit, *, etag: str, gate=None) -> dict:
    """Replace the entry that has version ``etag`` by ``edit(its bytes)``; ``before`` in the answer
    is what stood there. An ``edit`` that refuses raises, and nothing is sent."""

    async def work(b: Bound, sent: _Sent) -> dict:
        was = await read_entry(b, name)
        if was is None:
            return _end("failed", "not_found")
        if not was["etag"] or was["etag"] != etag:
            return _end("failed", "changed")
        try:
            pim_text.check_outgoing(was["raw"])  # its guests would be told of the change
            # Off the loop: it may keep the version before on disk.
            raw = await asyncio.to_thread(edit, was["raw"])
        except pim_text.Unsupported as e:
            raise ConnectorError(e.code, str(e)) from None
        got = await _send(b, sent, "change", name, content=raw, if_match=etag)
        return {**await _settle(b, name, raw, got), "before": was["raw"]}

    return await _operation(bound, work, gate)


async def remove(bound: Bound, name: str, *, etag: str, gate=None) -> dict:
    """Undo of an addition: delete the entry while it still has the version HQ made."""

    async def work(b: Bound, sent: _Sent) -> dict:
        was = await read_entry(b, name)
        if was is None:
            return _end("failed", "not_found")
        if not was["etag"] or was["etag"] != etag:
            return _end("failed", "changed")
        try:
            pim_text.check_outgoing(was["raw"])
        except pim_text.Unsupported as e:
            raise ConnectorError(e.code, str(e)) from None
        got = await _send(b, sent, "remove", name, if_match=etag)
        if got["outcome"] == "failed":
            return got
        if await read_entry(b, name) is not None:
            return _end("unconfirmed", got["code"] or "mismatch")
        return _end("done" if got["outcome"] == "done" else "present")

    return await _operation(bound, work, gate)
