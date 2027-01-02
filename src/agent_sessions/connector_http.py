"""THE outbound site for connectors (#1746 D2, #1750): every connector request goes through
`_request`, the one call inventoried in ``tests/test_prompts_registry.py``.

**The adapter never sees the token.** An adapter supplies a `Bound` (the instance id, its
generation, its origin — no secret) and a path under that origin. This module reads the token from
the store for exactly that generation (`store.token_for`: a changed instance answers ``stale``)
and attaches ``Authorization: <scheme> <token>`` itself.

**Transport rules** (the AI endpoint's and the speech endpoints', ``net_vetting``):

* the origin's host is resolved ONCE; a link-local, metadata, multicast, unspecified or reserved
  address is refused; the connection goes to the VETTED address, with the Host header and the TLS
  server name kept on the configured hostname, so the certificate is still verified against it;
* a token travels over ``https`` only — ``http`` only when the origin resolves to loopback, where
  it never leaves this machine (``net_vetting.TOKEN_HTTPS_OR_LOOPBACK``);
* no ambient proxies (``trust_env=False``), no redirects (one could carry the token elsewhere);
* only methods that READ, per kind (`METHODS`: GET; WebDAV's PROPFIND for `nextcloud`, its body
  fixed here in `PROPFIND_BODIES`), on a path the adapter KIND allows (`PATHS`), built by the
  adapter from validated parts;
* request headers fixed per kind (`HEADERS`), never supplied by an adapter;
* a bounded body (``BODY_MAX``), identity encoding, connect / read / total deadlines;
* errors are short codes with a content-free detail: never the token, never the reply body.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import socket
import xml.etree.ElementTree as ET  # noqa: S405 — parsed only after `_parse_xml` refuses DTDs
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from urllib.parse import unquote, urlsplit
from xml.parsers import expat  # noqa: S410 — used only to REFUSE declarations (`_parse_xml`)
from xml.sax.saxutils import escape as xml_escape

import httpx

from . import error_text, net_vetting, pim_text
from .error_text import said

BODY_MAX = 1024 * 1024
CONNECT_TIMEOUT_S = 5.0
READ_TIMEOUT_S = 10.0
TOTAL_TIMEOUT_S = 20.0
#: Which paths each adapter kind may request (#1826): anchored, and checked BEFORE the token is
#: fetched. A kind with no row reads nothing. Writes stay impossible whatever the path: every
#: method in `METHODS` only reads.
PATHS = {
    "forgejo-api": re.compile(r"/api/v1/[A-Za-z0-9._~%/-]*"),
    "github-rest": re.compile(r"/(?:user|search|repos)(?:/[A-Za-z0-9._~%/-]*)?"),
    "nextcloud": re.compile(
        r"/remote\.php/dav/files/[A-Za-z0-9._~%-]+(?:/[A-Za-z0-9._~%/-]*)?"
        r"|/ocs/v2\.php/(?:cloud/user|search/providers/files/search)"
    ),
    # Calendars and contacts (#2881), Nextcloud's own fixed places: who the account is, its two
    # homes, a calendar or an address book in them, and one entry.
    "caldav": re.compile(
        r"/ocs/v2\.php/cloud/user"
        r"|/remote\.php/dav/(?:calendars|addressbooks/users)/[A-Za-z0-9._~%-]+/"
        r"(?:[A-Za-z0-9._~%-]+/(?:[A-Za-z0-9._~%-]+)?)?"
    ),
    # Telegram (#1832): the method only; the transport prefixes `/bot<token>` after vetting.
    # `getFile` and `/file/…` (#2739): a file the Commander sent HQ, read only on the inbound
    # fence (`for_notify="inbound"`); the transport puts `/bot<token>` after `/file`.
    "telegram-bot": re.compile(
        r"/(?:getMe|getUpdates|getFile|file/[A-Za-z0-9_.-]{1,64}/[A-Za-z0-9_.-]{1,128})"
    ),
    # Matrix (#1832): who the bot is, its rooms, and per room its name, encryption and members.
    # `sync`, a room's `messages` (a gap's backfill) and a media download (#2739): the Commander's
    # messages and files, inbound fence only.
    "matrix-cs": re.compile(
        r"/_matrix/client/v3/(?:account/whoami|joined_rooms|sync"
        r"|rooms/[A-Za-z0-9._~%-]+/(?:state/m\.room\.(?:name|encryption)|joined_members|messages))"
        r"|/_matrix/client/v1/media/download/[A-Za-z0-9.:-]{1,255}/[A-Za-z0-9_-]{1,255}"
    ),
}
#: The methods a READ may send (#1829). PUT, DELETE, MOVE, COPY, MKCOL, PROPPATCH, POST: never
#: here. A storage write (#2875) goes through `_write_once` and its own table, `WRITES`.
METHODS = {
    "forgejo-api": frozenset({"GET"}),
    "github-rest": frozenset({"GET"}),
    "nextcloud": frozenset({"GET", "PROPFIND"}),
    "caldav": frozenset({"GET", "PROPFIND", "REPORT"}),
    "telegram-bot": frozenset({"GET"}),
    "matrix-cs": frozenset({"GET"}),
}
#: The ONE `sync` a connector may ask outside the inbound fence: the bot's open invitations. Every
#: joined room's messages and state are filtered out on the server, so no message is ever read.
MX_INVITES = {
    "timeout": "0",
    "set_presence": "offline",
    "filter": json.dumps(
        {
            "presence": {"types": []},
            "account_data": {"types": []},
            "room": {
                "timeline": {"limit": 1, "types": []},
                "state": {"types": []},
                "ephemeral": {"types": []},
                "account_data": {"types": []},
            },
        },
        separators=(",", ":"),
    ),
}
#: The writes a storage kind may send (#2875). A closed table: COPY, PROPPATCH and every other
#: method have no row. What makes something new carries the header that makes the SERVER refuse to
#: replace anything; what replaces or removes a file, a calendar entry or a contact (#2881) goes
#: only under the version named in ``If-Match``, which those rows REQUIRE (`_write_once`). Nextcloud
#: checks no version of a folder and its LOCK is a stub, so there is no row that deletes one.
WRITES = {
    "nextcloud": {
        "upload": ("PUT", {"If-None-Match": "*"}),
        "mkdir": ("MKCOL", {}),
        "move": ("MOVE", {"Overwrite": "F"}),
        "replace": ("PUT", {}),
        "delete": ("DELETE", {}),
    },
    "caldav": {
        "add": ("PUT", {"If-None-Match": "*"}),
        "change": ("PUT", {}),
        "remove": ("DELETE", {}),
    },
}
#: Which steps carry bytes, which need a version, and the statuses that say it happened as meant.
#: Any other 2xx would mean something else was replaced.
_CARRIES = frozenset({"upload", "replace", "add", "change"})
_NEEDS_VERSION = frozenset({"change", "remove", "replace", "delete"})
_WRITTEN = dict.fromkeys(("change", "remove", "replace", "delete"), frozenset({200, 204}))
#: An entity tag as it may stand in ``If-Match``: one strong or weak tag, nothing else.
ETAG_RE = re.compile(r'(?:W/)?"[!#-~]{1,120}"')
#: The PROPFIND bodies, fixed per kind and named by the adapter; it never supplies one.
PROPFIND_BODIES = {
    "nextcloud": {
        "entries": (
            b'<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop>'
            b"<d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/>"
            b"</d:prop></d:propfind>"
        ),
        # What a write needs to know of one path (#2875): which file it is and which content.
        "facts": (
            b'<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"'
            b' xmlns:oc="http://owncloud.org/ns"><d:prop>'
            b"<d:resourcetype/><d:getcontentlength/><d:getetag/><oc:fileid/>"
            b"</d:prop></d:propfind>"
        ),
    },
    # One calendar or address book as the page shows it (#2881): what it holds, whether this
    # account may write, and the properties that say whose it is and who else sees it.
    "caldav": {
        "collections": (
            b'<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"'
            b' xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"'
            b' xmlns:oc="http://owncloud.org/ns"><d:prop><d:resourcetype/><d:displayname/>'
            b"<d:current-user-privilege-set/><c:supported-calendar-component-set/>"
            b"<d:owner/><oc:owner-principal/><oc:invite/><cs:publish-url/></d:prop></d:propfind>"
        ),
    },
}
#: The two questions a REPORT may ask (#2881). The words come from here; the values are checked in
#: `_report_body`. ``expand`` makes the server work out repeats.
_EVENTS_REPORT = (
    '<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:"'
    ' xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data>'
    '<c:expand start="{start}" end="{end}"/></c:calendar-data></d:prop><c:filter>'
    '<c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">'
    '<c:time-range start="{start}" end="{end}"/></c:comp-filter></c:comp-filter></c:filter>'
    "</c:calendar-query>"
)
_CONTACT_PROPS = ("VERSION", "UID", "FN", "ORG", "TEL", "EMAIL", "ADR", "NOTE")
_CONTACT_FINDS = ("FN", "NICKNAME", "ORG", "TEL", "EMAIL")
_CONTACTS_REPORT = (
    '<?xml version="1.0" encoding="utf-8"?><c:addressbook-query xmlns:d="DAV:"'
    ' xmlns:c="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><c:address-data>'
    + "".join(f'<c:prop name="{n}"/>' for n in _CONTACT_PROPS)
    + '</c:address-data></d:prop><c:filter test="anyof">'
    + "".join(
        f'<c:prop-filter name="{n}"><c:text-match collation="i;unicode-casemap"'
        ' match-type="contains">{text}</c:text-match></c:prop-filter>'
        for n in _CONTACT_FINDS
    )
    + "</c:filter><c:limit><c:nresults>{limit}</c:nresults></c:limit></c:addressbook-query>"
)
_UTC_RE = re.compile(r"[0-9]{8}T[0-9]{6}Z")
#: Larger answers than `BODY_MAX`, per kind: a busy quarter with its repeats worked out.
BODY_MAXES = {"caldav": 2 * 1024 * 1024}
#: Reply kinds `_request` returns: parsed JSON, a parsed XML element, or the raw bytes.
REPLIES = frozenset({"json", "xml", "text"})
#: Extra request headers per kind, fixed here (an adapter cannot add one).
HEADERS = {
    "github-rest": {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    },
    # Nextcloud's OCS routes refuse a request without it (CSRF protection); WebDAV ignores it.
    "nextcloud": {"OCS-APIRequest": "true"},
    "caldav": {"OCS-APIRequest": "true"},
}
#: A Telegram FILE download (#2739): `/file/<dir>/<name>`, the bot token put after `/file`. Only
#: on the inbound fence, and with its own larger cap and deadline (`FILE_MAX`, `FILE_TIMEOUT_S`).
_TG_FILE_RE = re.compile(r"/file/[A-Za-z0-9_.-]{1,64}/[A-Za-z0-9_.-]{1,128}")
#: A Matrix media download (#2739): the same fence, cap and deadline as a Telegram file.
_MX_MEDIA_RE = re.compile(r"/_matrix/client/v1/media/download/.+")
#: The largest file read (#2739): the HQ attachment cap, `ask_attachments.MAX_FILE_BYTES`.
FILE_MAX = 10 * 1024 * 1024
FILE_TIMEOUT_S = 60.0
#: Reply headers a caller may ask for (`_request(headers_out=…)`); everything else stays here.
REPLY_HEADERS = frozenset({"x-oauth-scopes", "etag"})

#: A Telegram token as it appears in a request URL (#1832).
_BOT_PATH_RE = re.compile(r"/bot[0-9]{1,20}:[A-Za-z0-9_-]+")


#: The notify fences a message may leave on (beside a plain send): a copy, HQ's answer in the
#: Commander's chat (#2739), HQ's answer in a room they picked (#2991, `hq_rooms`).
REPLIES_ON = ("send", "reply", "room-reply")


class _RedactBotPaths(logging.Filter):
    """httpx logs every request's URL at INFO (``HTTP Request: GET https://…/bot<token>/getMe``),
    and a Telegram URL holds the bot token. This filter, on httpx's own logger, rewrites the token
    out of the record before any handler sees it, whatever level the app logs at (#1832: a test
    caught the token in the captured log)."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:  # noqa: BLE001 — a malformed record is not ours to fix
            return True
        if "/bot" in msg:
            record.msg = _BOT_PATH_RE.sub("/bot<redacted>", msg)
            record.args = ()
        return True


logging.getLogger("httpx").addFilter(_RedactBotPaths())

#: Test seams: tests mount an `httpx.MockTransport` and pin resolution.
_TRANSPORT: httpx.AsyncBaseTransport | None = None


class ConnectorError(Exception):
    """A connector request failed. ``code`` is stable and short; ``detail`` is safe to show."""

    def __init__(self, code: str, detail: str, *, status: int | None = None):
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.status = status


@dataclass(frozen=True)
class Bound:
    """One instance as a request is bound to it. It carries NO secret."""

    instance_id: str
    generation: int
    origin: str
    auth_scheme: str
    label: str
    #: The manifest's `adapter.kind`: selects the path rule and the fixed headers.
    adapter: str = "forgejo-api"
    #: The account's id on the service where paths name it (Nextcloud's DAV user id, #1829):
    #: taken from the instance's current test, never from model text.
    principal: str = ""
    #: A send (#1833): the token fetch checks SENDING, not reading (`store.token_for(for_send)`).
    for_send: bool = False
    #: An HQ read (True) needs read to be enabled AT THE TOKEN FETCH, not only when the tool
    #: began; the connection test (False) runs before read can be enabled.
    for_read: bool = True
    #: A notify route's copy (#1841): ``"send"`` is fenced on the route being on to
    #: ``destination``; ``"edit"`` (marking it resolved) on the generation and destination it was
    #: delivered under. Never `send`: a route sends without the send switch, and only to itself.
    #: HQ inbound (#2739): ``"inbound"`` reads the Commander's messages and files, ``"reply"``
    #: answers them; both fenced on the route being on, private, to ``destination``.
    #: ``"room-inbound"`` / ``"room-reply"`` (#2991): the same for a room the Commander picked,
    #: fenced on that room being on (`hq_rooms.open_for`).
    for_notify: str = ""
    destination: str = ""
    #: A write into storage (#2875): the paths it names, in the account's files. The token fetch
    #: asks `store.writable` for them, and a request for any other path is refused.
    for_write: tuple[str, ...] = ()
    #: One calendar or address book (#2881), as the store names it, and whether this changes it:
    #: the token fetch asks `store.collection_open`, and a request outside it is refused.
    collection: str = ""
    for_change: bool = False
    #: An issue or a comment on a forge (#2998): the token fetch asks `store.forge_writable`, and
    #: only `_forge_write` sends with it.
    for_forge: bool = False


async def _resolve(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


def _status_error(status: int, host: str, headers: httpx.Headers | None = None) -> ConnectorError:
    remaining = (headers or {}).get("x-ratelimit-remaining")
    if status in (403, 429) and (remaining == "0" or status == 429):
        # GitHub answers an exhausted rate limit with 403 (or 429): not a bad token (#1826).
        return ConnectorError(
            "rate_limited",
            said(
                f"{host} says this token's rate limit is used up for now",
                "errorsConnectors.http.saysTokenRateLimit",
                host=str(host),
            ),
            status=status,
        )
    if status in (401, 403):
        return ConnectorError(
            "rejected",
            said(
                f"{host} rejected the token ({status})",
                "errorsConnectors.http.rejectedToken",
                host=str(host),
                status=str(status),
            ),
            status=status,
        )
    if status == 404:
        return ConnectorError(
            "not_found",
            said(
                f"{host} has no such item (404)", "errorsConnectors.http.suchItem", host=str(host)
            ),
            status=status,
        )
    if 300 <= status < 400:
        return ConnectorError(
            "redirect",
            said(
                f"{host} answered with a redirect, which is not followed",
                "errorsConnectors.http.answeredRedirectWhichFollowed",
                host=str(host),
            ),
            status=status,
        )
    return ConnectorError(
        "failed",
        said(
            f"{host} answered {status}",
            "errorsConnectors.http.answered",
            host=str(host),
            status=str(status),
        ),
        status=status,
    )


#: A Telegram bot token as it may stand in a URL path (`<digits>:<base64url>`): anything else is
#: refused before it can change what the path means.
_PATH_TOKEN_RE = re.compile(r"[0-9]{1,20}:[A-Za-z0-9_-]{20,100}")


def _credential(bound: Bound) -> tuple[str | None, str]:
    """``(Authorization value, path prefix)`` for ``bound``, from the store at THIS generation.
    A `path-token` (Telegram, #1832) has no header: its token is the URL's first path segment,
    `/bot<token>`, so the returned prefix is a secret and must never reach an error or a log."""
    token, account = _token(bound)
    if bound.auth_scheme == "bot":
        if not _PATH_TOKEN_RE.fullmatch(token):
            raise ConnectorError(
                "invalid_token",
                said("that is not a Telegram bot token", "errorsConnectors.http.telegramBotToken"),
            )
        return None, f"/bot{token}"
    if bound.auth_scheme != "Basic":
        return f"{bound.auth_scheme} {token}", ""
    if not account:
        raise ConnectorError(
            "needs_account",
            said(
                "the connector's account needs to be entered",
                "errorsConnectors.http.connectorAccountNeedsEntered",
            ),
        )
    basic = base64.b64encode(f"{account}:{token}".encode()).decode("ascii")
    return f"Basic {basic}", ""


#: An XML declaration's encoding, if it names one.
_XML_ENCODING_RE = re.compile(rb"""^\s*<\?xml[^>]*\bencoding\s*=\s*["']([A-Za-z0-9._-]+)["']""")


class _Refused(Exception):
    """Raised from inside the parser when a document type or entity is declared."""


def _parse_xml(raw: bytes, host: str) -> ET.Element:
    """A reply's XML: UTF-8 only, and no document type or entity declared at all, so nothing can
    be expanded or fetched. Two layers (Hermes on #1834: a UTF-16 document hid its `<!ENTITY>`
    from a byte scan):

    1. the bytes must BE UTF-8 — no UTF-16/32 byte-order mark, no NUL byte, no declared encoding
       other than UTF-8/ASCII, a strict decode — and the decoded text must hold no `<!DOCTYPE` /
       `<!ENTITY`;
    2. the parser itself refuses any document-type or entity declaration it meets, whatever the
       encoding, so the first layer is not the only one."""
    bad = ConnectorError(
        "bad_reply",
        said(
            f"{host} answered XML with a document type",
            "errorsConnectors.http.answeredXmlDocumentType",
            host=str(host),
        ),
    )
    if raw.startswith((b"\xfe\xff", b"\xff\xfe", b"\x00\x00\xfe\xff", b"\xff\xfe\x00\x00")):
        raise bad
    if b"\x00" in raw:
        raise bad
    declared = _XML_ENCODING_RE.match(raw)
    if declared and declared.group(1).lower() not in (b"utf-8", b"utf8", b"us-ascii", b"ascii"):
        raise bad
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ConnectorError(
            "bad_reply",
            said(
                f"{host} did not answer UTF-8 XML",
                "errorsConnectors.http.didAnswerUtfXml",
                host=str(host),
            ),
        ) from None
    upper = text.upper()
    if "<!DOCTYPE" in upper or "<!ENTITY" in upper:
        raise bad

    def refuse(*_args) -> None:
        raise _Refused()

    # The second layer: a bare expat pass whose declaration handlers refuse, BEFORE ElementTree
    # (whose C parser exposes no handlers) ever sees the bytes. Nothing is expanded on this pass:
    # it stops at the first declaration.
    scan = expat.ParserCreate()
    scan.StartDoctypeDeclHandler = refuse
    scan.EntityDeclHandler = refuse
    scan.UnparsedEntityDeclHandler = refuse
    scan.ExternalEntityRefHandler = refuse
    try:
        scan.Parse(raw, True)
    except _Refused:
        raise bad from None
    except expat.ExpatError:
        raise ConnectorError(
            "bad_reply",
            said(
                f"{host} did not answer XML", "errorsConnectors.http.didAnswerXml", host=str(host)
            ),
        ) from None
    try:
        return ET.fromstring(raw)  # noqa: S314 — no declaration got past both layers above
    except ET.ParseError:
        raise ConnectorError(
            "bad_reply",
            said(
                f"{host} did not answer XML", "errorsConnectors.http.didAnswerXml", host=str(host)
            ),
        ) from None


def _token(bound: Bound) -> tuple[str, str]:
    from .connectors import store

    try:
        inst, token = store.token_for(
            bound.instance_id,
            bound.generation,
            for_read=bound.for_read,
            for_send=bound.for_send,
            for_notify=bound.for_notify,
            destination=bound.destination,
            for_write=bound.for_write,
            collection=bound.collection,
            for_change=bound.for_change,
            for_forge=bound.for_forge,
        )
    except store.NotFound:
        raise ConnectorError(
            "stale", said("the connector was removed", "errorsConnectors.http.connectorRemoved")
        ) from None
    except store.Refused as e:
        raise ConnectorError(e.code, error_text.of(e)) from None
    except store.StoreUnreadable as e:
        raise ConnectorError("store_unreadable", error_text.of(e)) from None
    if inst["origin"] != bound.origin:
        raise ConnectorError(
            "stale",
            said(
                "the connector changed since this was asked",
                "errorsConnectors.http.connectorChangedSinceAsked",
            ),
        )
    return token, inst.get("account") or ""


async def _request(
    bound: Bound,
    method: str,
    path: str,
    params: dict | None = None,
    *,
    headers_out: dict[str, str] | None = None,
    propfind: str | None = None,
    depth: str | None = None,
    report: tuple[str, dict] | None = None,
    reply: str = "json",
) -> object:
    """THE outbound call (inventoried). ``<method> <origin><path>?<params>``; the reply as asked
    (`REPLIES`): parsed JSON (default), a parsed XML element, or the raw bytes.

    ``headers_out``, when given, receives the reply headers named in `REPLY_HEADERS` (lowercase
    keys) and nothing else. A ``PROPFIND`` names its body (``propfind``, from `PROPFIND_BODIES`)
    and its ``depth`` (``"0"`` or ``"1"``); nothing else may carry either. A
    ``REPORT`` names its question and values (``report``, `_report_body`)."""
    if method not in METHODS.get(bound.adapter, ()):
        raise ConnectorError(
            "refused", said("connectors only read", "errorsConnectors.http.connectorsRead")
        )
    tg_file = bound.adapter == "telegram-bot" and _TG_FILE_RE.fullmatch(path) is not None
    mx_media = bound.adapter == "matrix-cs" and _MX_MEDIA_RE.fullmatch(path) is not None
    if bound.adapter == "telegram-bot" and path in ("/getFile", "/getUpdates") or tg_file:
        # The Commander's own messages and files (#2739) are read on the INBOUND fence only;
        # recipient discovery (`getUpdates` without an offset) is the one other reader.
        if path != "/getUpdates" and bound.for_notify != "inbound":
            raise ConnectorError(
                "refused",
                said("not a path this connector reads", "errorsConnectors.http.pathConnectorReads"),
            )
    mx_inbound = path.endswith("/messages") or (
        path == "/_matrix/client/v3/sync" and params != MX_INVITES
    )
    if (
        bound.adapter == "matrix-cs"
        and (mx_media or mx_inbound)
        and bound.for_notify not in ("inbound", "room-inbound")
    ):
        raise ConnectorError(
            "refused",
            said("not a path this connector reads", "errorsConnectors.http.pathConnectorReads"),
        )
    if bound.for_write:
        _own_path(bound, path)
    if bound.adapter == "caldav":
        _own_collection(bound, method, path)
    # A file just uploaded is read back whole (#2875), up to the size an upload may have.
    big = tg_file or mx_media or (bool(bound.for_write) and method == "GET")
    if big and reply != "text":
        raise ConnectorError(
            "refused", said("a file is read as bytes", "errorsConnectors.http.fileReadBytes")
        )
    body_max = FILE_MAX if big else BODY_MAXES.get(bound.adapter, BODY_MAX)
    if reply not in REPLIES:
        raise ConnectorError(
            "refused",
            said("not a reply this transport reads", "errorsConnectors.http.replyTransportReads"),
        )
    body: bytes | None = None
    if method == "PROPFIND":
        body = PROPFIND_BODIES.get(bound.adapter, {}).get(propfind or "")
        if body is None or depth not in ("0", "1"):
            raise ConnectorError(
                "refused",
                said(
                    "not a PROPFIND this connector sends",
                    "errorsConnectors.http.propfindConnectorSends",
                ),
            )
    elif propfind is not None or depth is not None:
        raise ConnectorError(
            "refused",
            said("only a PROPFIND carries a body", "errorsConnectors.http.propfindCarriesBody"),
        )
    if (method == "REPORT") != (report is not None):
        raise ConnectorError(
            "refused",
            said("not a REPORT this connector sends", "errorsConnectors.http.reportConnectorSends"),
        )
    if report is not None:
        body, depth = _report_body(*report), "1"
    rule = PATHS.get(bound.adapter)
    if (
        rule is None
        or not rule.fullmatch(path)
        or "//" in path
        or "/../" in f"{path}/"
        or "/./" in path
    ):
        raise ConnectorError(
            "refused",
            said("not a path this connector reads", "errorsConnectors.http.pathConnectorReads"),
        )
    clean: dict[str, str] = {}
    for k, v in (params or {}).items():
        if not isinstance(k, str) or not isinstance(v, str | int) or isinstance(v, bool):
            raise ConnectorError(
                "refused", said("bad query parameter", "errorsConnectors.http.badQueryParameter")
            )
        clean[k] = str(v)
    url = f"{bound.origin}{path}"
    host = urlsplit(url).netloc
    try:
        # ONE budget for everything: resolving (a stalled resolver must not hold an HQ tool),
        # the token fetch, connecting, and reading the body.
        async with asyncio.timeout(FILE_TIMEOUT_S if big else TOTAL_TIMEOUT_S):
            dest = await net_vetting.vet(
                url,
                resolve=_resolve,
                error=ConnectorError,
                policy=net_vetting.TOKEN_HTTPS_OR_LOOPBACK,
            )
            # The token is fetched AFTER vetting and right before sending, under the read check:
            # a read disabled while the name was resolving sends nothing.
            credential, prefix = await asyncio.to_thread(_credential, bound)
            host = dest.host_header
            # The kind's fixed headers first, so they can set `Accept` but never the credential,
            # the Host pin or the identity encoding, which are written after them.
            headers = {
                "Accept": "application/json",
                **HEADERS.get(bound.adapter, {}),
                **({"Authorization": credential} if credential else {}),
                "Host": dest.host_header,
                "Accept-Encoding": "identity",
            }
            extensions = {"sni_hostname": dest.sni} if dest.sni else None
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(READ_TIMEOUT_S, connect=CONNECT_TIMEOUT_S),
                transport=_TRANSPORT,
                trust_env=False,
                follow_redirects=False,
            ) as client:
                if body is not None:
                    headers["Depth"] = depth or "0"
                    headers["Content-Type"] = "application/xml; charset=utf-8"
                target = dest.url
                if prefix:
                    parts = urlsplit(dest.url)
                    if tg_file:  # `/file/bot<token>/<dir>/<name>` (#2739)
                        new = "/file" + prefix + parts.path.removeprefix("/file")
                    else:
                        new = prefix + parts.path
                    target = parts._replace(path=new).geturl()
                req = client.build_request(
                    method,
                    target,
                    params=clean,
                    headers=headers,
                    content=body,
                    extensions=extensions,
                )
                resp = await client.send(req, stream=True)
                try:
                    if not 200 <= resp.status_code < 300:
                        raise _status_error(resp.status_code, host, resp.headers)
                    if headers_out is not None:
                        for name in REPLY_HEADERS:
                            if name in resp.headers:
                                headers_out[name] = resp.headers[name][:500]
                    encoding = resp.headers.get("content-encoding", "identity").strip().lower()
                    if encoding not in ("", "identity"):
                        raise ConnectorError(
                            "bad_reply",
                            said(
                                f"{host} answered compressed",
                                "errorsConnectors.http.answeredCompressed",
                                host=str(host),
                            ),
                        )
                    buf = bytearray()
                    async for chunk in resp.aiter_bytes():  # identity only (checked above)
                        buf += chunk
                        if len(buf) > body_max:
                            raise ConnectorError(
                                "too_large",
                                said(
                                    f"{host} answered too much",
                                    "errorsConnectors.http.answeredTooMuch",
                                    host=str(host),
                                ),
                            )
                finally:
                    await resp.aclose()
    except ConnectorError:
        raise
    except TimeoutError:
        raise ConnectorError(
            "timeout",
            said(
                f"{host} did not answer in time",
                "errorsAgents.providers.noAnswerInTime",
                host=str(host),
            ),
        ) from None
    except httpx.TimeoutException:
        # `from None` everywhere here: an httpx error can carry the request URL, and a Telegram
        # URL holds the bot token (#1832). The short code is all a caller ever needs.
        raise ConnectorError(
            "timeout",
            said(
                f"{host} did not answer in time",
                "errorsAgents.providers.noAnswerInTime",
                host=str(host),
            ),
        ) from None
    except httpx.HTTPError:
        raise ConnectorError(
            "unreachable",
            said(
                f"{host} could not be reached", "errorsAgents.providers.unreachable", host=str(host)
            ),
        ) from None
    if reply == "text":
        return bytes(buf)
    if reply == "xml":
        return _parse_xml(bytes(buf), host)
    try:
        return json.loads(bytes(buf))
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise ConnectorError(
            "bad_reply",
            said(
                f"{host} did not answer JSON", "errorsConnectors.http.didAnswerJson", host=str(host)
            ),
        ) from None


def _report_body(name: str, values: dict) -> bytes:
    if name == "events" and set(values) == {"start", "end"}:
        if all(isinstance(v, str) and _UTC_RE.fullmatch(v) for v in values.values()):
            return _EVENTS_REPORT.format(**values).encode()
    if name == "contacts" and set(values) == {"text", "limit"}:
        text, limit = values["text"], values["limit"]
        if isinstance(text, str) and 2 <= len(text) <= 100 and text.isprintable():
            if isinstance(limit, int) and 1 <= limit <= 100:
                return _CONTACTS_REPORT.format(text=xml_escape(text), limit=limit).encode()
    raise ConnectorError(
        "refused",
        said("not a REPORT this connector sends", "errorsConnectors.http.reportConnectorSends"),
    )


def collection_path(bound: Bound) -> str:
    """The DAV path of the binding's calendar or address book, decoded."""
    kind, _, name = bound.collection.partition("/")
    home = {"calendars": "calendars", "books": "addressbooks/users"}.get(kind)
    if home is None or not name or "/" in name or not bound.principal or "/" in bound.principal:
        raise ConnectorError(
            "refused",
            said("not a calendar or address book", "errorsConnectors.http.calendarAddressBook"),
        )
    return f"/remote.php/dav/{home}/{bound.principal}/{name}/"


def _own_collection(bound: Bound, method: str, path: str) -> None:
    """Without a collection only the account and its two homes are read (the test and the page).
    With one, only it and the entries directly in it."""
    unquoted = unquote(path)
    if not bound.collection:
        homes = {
            f"/remote.php/dav/{h}/{bound.principal}/" for h in ("calendars", "addressbooks/users")
        }
        if (method, path) != ("GET", "/ocs/v2.php/cloud/user") and not (
            method == "PROPFIND" and bound.principal and unquoted in homes
        ):
            raise ConnectorError(
                "refused",
                said(
                    "name a calendar or address book first",
                    "errorsConnectors.http.nameCalendarAddressBook",
                ),
            )
        return
    root = collection_path(bound)
    name = unquoted.removeprefix(root)
    if not unquoted.startswith(root) or "/" in name or name in (".", ".."):
        raise ConnectorError(
            "refused",
            said(
                "outside that calendar or address book",
                "errorsConnectors.http.outsideCalendarAddressBook",
            ),
        )
    if (method in ("PROPFIND", "REPORT")) != (name == ""):
        raise ConnectorError(
            "refused",
            said(
                "outside that calendar or address book",
                "errorsConnectors.http.outsideCalendarAddressBook",
            ),
        )


def _own_path(bound: Bound, path: str) -> None:
    """A request on a write's binding is for one of the paths that binding names, exactly."""
    allowed = {f"/remote.php/dav/files/{bound.principal}/{p}" for p in bound.for_write}
    if not bound.principal or unquote(path).removesuffix("/") not in allowed:
        raise ConnectorError(
            "refused", said("not a path of this write", "errorsConnectors.http.pathWrite")
        )


# ---- writing into storage (#2875) ---------------------------------------------------------------


async def _write_once(
    bound: Bound,
    op: str,
    path: str,
    *,
    content: bytes | None = None,
    to: str | None = None,
    if_match: str | None = None,
    gate=None,
) -> dict:
    """ONE write (inventoried), never repeated here: ``{outcome, code, status}``. ``done`` only for
    201, the server's word that something NEW stands at the target (or `_WRITTEN`, for a change or
    removal bound to a version). ``failed`` when nothing can
    have happened (refused before a byte left, or a 3xx/4xx). ``unconfirmed`` otherwise, a
    2xx other than 201 included: that would mean something was replaced.

    The method and its precondition come from `WRITES`; an adapter names the step only. The
    binding's paths are checked against the request's (`_own_path`) and, at the token fetch,
    against the connector's switch NOW (`store.writable`). ``gate`` is the caller's own last word,
    asked after the name lookup and the token fetch, with nothing awaited before the request goes:
    what it raises stops the write."""
    row = WRITES.get(bound.adapter, {}).get(op)
    pim = bound.adapter == "caldav"
    if row is None or not (bound.collection and bound.for_change if pim else bound.for_write):
        raise ConnectorError(
            "refused",
            said("not a write this connector does", "errorsConnectors.http.writeConnectorDoes"),
        )
    method, fixed = row
    if (content is not None) != (op in _CARRIES) or (to is not None) != (op == "move"):
        raise ConnectorError(
            "refused",
            said("not a write this connector does", "errorsConnectors.http.writeConnectorDoes"),
        )
    if content is not None and len(content) > FILE_MAX:
        raise ConnectorError(
            "too_large",
            said("that file is too large to file", "errorsConnectors.http.fileTooLargeFile"),
        )
    versioned = op == "move" or op in _NEEDS_VERSION
    if if_match is not None and not (versioned and ETAG_RE.fullmatch(if_match)):
        raise ConnectorError(
            "refused",
            said(
                "not a version this connector checks",
                "errorsConnectors.http.versionConnectorChecks",
            ),
        )
    if op in _NEEDS_VERSION and (if_match is None or if_match.startswith("W/")):
        raise ConnectorError(
            "refused",
            said("that needs the version it was read at", "errorsConnectors.http.needsVersionRead"),
        )
    if pim and content is not None:
        try:  # the last look at the bytes: never guests, whom the server would mail (#2881)
            pim_text.check_outgoing(content)
        except pim_text.Unsupported as e:
            raise ConnectorError(e.code, error_text.of(e)) from None
    for p in (path, to):
        if p is not None:
            if pim:
                _own_collection(bound, method, p)
            else:
                _own_path(bound, p)
            if not PATHS[bound.adapter].fullmatch(p) or "//" in p:
                raise ConnectorError(
                    "refused",
                    said(
                        "not a path this connector writes",
                        "errorsConnectors.http.pathConnectorWrites",
                    ),
                )
    # Only a file is deleted: a folder would take along whatever was put into it since.
    if op == "delete" and path.endswith("/"):
        raise ConnectorError(
            "refused",
            said("not a write this connector does", "errorsConnectors.http.writeConnectorDoes"),
        )
    url = f"{bound.origin}{path}"
    host = urlsplit(url).netloc
    try:
        async with asyncio.timeout(FILE_TIMEOUT_S):
            dest = await net_vetting.vet(
                url,
                resolve=_resolve,
                error=ConnectorError,
                policy=net_vetting.TOKEN_HTTPS_OR_LOOPBACK,
            )
            credential, _prefix = await asyncio.to_thread(_credential, bound)
            headers = {
                **HEADERS.get(bound.adapter, {}),
                **fixed,
                **({"If-Match": if_match} if if_match is not None else {}),
                **({"Destination": f"{bound.origin}{to}"} if to is not None else {}),
                **({"Content-Type": _content_type(bound)} if content is not None else {}),
                **({"Authorization": credential} if credential else {}),
                "Host": dest.host_header,
                "Accept-Encoding": "identity",
            }
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(FILE_TIMEOUT_S, connect=CONNECT_TIMEOUT_S),
                transport=_TRANSPORT,
                trust_env=False,
                follow_redirects=False,
            ) as client:
                req = client.build_request(
                    method, dest.url, headers=headers, content=content,
                    extensions={"sni_hostname": dest.sni} if dest.sni else None,
                )  # fmt: skip
                if gate is not None:
                    gate()
                try:
                    resp = await client.send(req, stream=True)
                except _PRE_WRITE:
                    return {"outcome": "failed", "code": "unreachable", "status": None}
                status = resp.status_code
                await resp.aclose()  # the status says it all; the body is never read
    except ConnectorError as e:
        # Vetting or the credential refused it: no request was written.
        return {"outcome": "failed", "code": e.code[:40], "status": None}
    except (TimeoutError, httpx.HTTPError):
        return {"outcome": "unconfirmed", "code": "no_answer", "status": None}
    if status in _WRITTEN.get(op, {201}):
        return {"outcome": "done", "code": "", "status": status}
    if status == 507:
        return {"outcome": "failed", "code": "no_space", "status": status}
    if 300 <= status < 500:
        code = _WRITE_CODES.get(status) or _status_error(status, host).code
        if status == 412 and op in _NEEDS_VERSION:
            code = "changed"
        return {"outcome": "failed", "code": code, "status": status}
    code = "not_new" if 200 <= status < 300 else "server_error"
    return {"outcome": "unconfirmed", "code": code, "status": status}


def _content_type(bound: Bound) -> str:
    if bound.adapter != "caldav":
        return "application/octet-stream"
    kind = "calendar" if bound.collection.startswith("calendars/") else "vcard"
    return f"text/{kind}; charset=utf-8"


#: What a refused write means, by status: 405 and 412 are the server keeping what is there, 409 a
#: missing parent folder, 423 a lock. The rest as for a read (`_status_error`).
_WRITE_CODES = {403: "forbidden", 405: "exists", 409: "no_folder", 412: "exists", 413: "too_large",
                423: "locked"}  # fmt: skip


# ---- sending (#1833) ---------------------------------------------------------------------------

#: Each sending kind's ONE request, fixed here: the method, the path (with the recipient and the
#: idempotency key as encoded segments) and the body's shape. An adapter supplies only the
#: recipient id and the text; it never names a route.
SENDS = {
    "telegram-bot": ("POST", "/sendMessage"),
    "matrix-cs": ("PUT", "/_matrix/client/v3/rooms/{room}/send/m.room.message/{txn}"),
}
#: Marking a notify copy resolved (#1841): Telegram edits the message in place; Matrix sends an
#: ``m.replace`` event on the SAME send path (its txnId is the edit's own key).
EDITS = {
    "telegram-bot": ("POST", "/editMessageText"),
    "matrix-cs": SENDS["matrix-cs"],
}
_SEND_PATHS = {
    "telegram-bot": re.compile(r"/(?:sendMessage|editMessageText)"),
    "matrix-cs": re.compile(
        r"/_matrix/client/v3/rooms/[A-Za-z0-9._~%-]+/send/m\.room\.(?:message|encrypted)"
        r"/[A-Za-z0-9._~%-]+"
    ),
}
#: What HQ writes on a forge (#2998), one request each and nothing else: the method, the path with
#: its owner, repository and number, and the JSON fields it carries. No route deletes anything.
FORGE_WRITES = {
    "issue": ("POST", "/repos/{o}/{r}/issues", ("title", "body")),
    "comment": ("POST", "/repos/{o}/{r}/issues/{n}/comments", ("body",)),
    "title": ("PATCH", "/repos/{o}/{r}/issues/{n}", ("title",)),
    "text": ("PATCH", "/repos/{o}/{r}/issues/{n}", ("body",)),
    "title_text": ("PATCH", "/repos/{o}/{r}/issues/{n}", ("title", "body")),
    "state": ("PATCH", "/repos/{o}/{r}/issues/{n}", ("state",)),
    "labels": ("PUT", "/repos/{o}/{r}/issues/{n}/labels", ("labels",)),
    "pull": ("POST", "/repos/{o}/{r}/pulls", ("title", "body", "head", "base")),
    # A merge names the exact commit: the forge itself refuses a branch that moved on.
    "merge_forgejo": ("POST", "/repos/{o}/{r}/pulls/{n}/merge", ("Do", "head_commit_id")),
    "merge_github": ("PUT", "/repos/{o}/{r}/pulls/{n}/merge", ("merge_method", "sha")),
}
#: How a pull request can be merged, and which row does it on which forge. Its answer has no number
#: (Forgejo's is empty): whether it merged is read from the pull request afterwards.
FORGE_MERGE_METHODS = ("merge", "squash", "rebase")
FORGE_MERGES = {"forgejo-api": "merge_forgejo", "github-rest": "merge_github"}
#: The ones that change an item: their answer says how it stands now.
FORGE_CHANGES = frozenset({"title", "text", "title_text", "state", "labels"})
FORGE_BASES = {"forgejo-api": "/api/v1", "github-rest": ""}
_FORGE_PATH_RE = re.compile(
    r"(?:/api/v1)?/repos/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}"
    r"/(?:issues(?:/[1-9][0-9]{0,9}(?:/comments|/labels)?)?|pulls(?:/[1-9][0-9]{0,9}/merge)?)"
)
#: A branch of the repository itself: never another's (``owner:branch``), never a revision.
FORGE_BRANCH_RE = re.compile(r"(?!-)(?!.*(?:\.\.|@\{))[^\s:~^?*\[\\\x00-\x20\x7f]{1,250}")
#: A forge answers with what it stored, so its reply is as long as the text and more.
_FORGE_REPLY_MAX = 1024 * 1024
#: Encryption's own requests (#3016), by the step `matrix_crypto` names. Each passes the same
#: credential fence and final check as the message it is for.
MX_KEYS = {
    "upload": ("POST", "keys/upload"),
    "query": ("POST", "keys/query"),
    "claim": ("POST", "keys/claim"),
    "signing": ("POST", "keys/device_signing/upload"),
    "signatures": ("POST", "keys/signatures/upload"),
    "to_device": ("PUT", "sendToDevice/m.room.encrypted/{txn}"),
}
#: Before any byte of the request left: nothing was sent.
_PRE_WRITE = (
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.PoolTimeout,
    httpx.UnsupportedProtocol,
)


def _send_request(
    adapter: str, recipient_id: str, text: str, idem_key: str
) -> tuple[str, str, dict]:
    from urllib.parse import quote

    method, template = SENDS[adapter]
    if adapter == "telegram-bot":
        if not re.fullmatch(r"-?[0-9]{1,20}", recipient_id):
            raise ConnectorError(
                "refused", said("not a Telegram chat id", "errorsConnectors.http.telegramChatId")
            )
        body = {
            "chat_id": int(recipient_id),
            "text": text,
            "link_preview_options": {"is_disabled": True},
        }
        return method, template, body
    path = template.format(room=quote(recipient_id, safe=""), txn=quote(idem_key, safe=""))
    return method, path, {"msgtype": "m.text", "body": text}


def _edit_request(
    adapter: str, recipient_id: str, message_id: str, text: str, idem_key: str
) -> tuple[str, str, dict]:
    from urllib.parse import quote

    method, template = EDITS[adapter]
    if adapter == "telegram-bot":
        if not re.fullmatch(r"-?[0-9]{1,20}", recipient_id) or not re.fullmatch(
            r"[0-9]{1,12}", message_id
        ):
            raise ConnectorError(
                "refused",
                said(
                    "not a Telegram chat or message id",
                    "errorsConnectors.http.telegramChatMessageId",
                ),
            )
        body = {
            "chat_id": int(recipient_id),
            "message_id": int(message_id),
            "text": text,
            "link_preview_options": {"is_disabled": True},
        }
        return method, template, body
    if not re.fullmatch(r"\$[A-Za-z0-9._~+/=:-]{1,254}", message_id):
        raise ConnectorError(
            "refused", said("not a Matrix event id", "errorsConnectors.http.matrixEventId")
        )
    path = template.format(room=quote(recipient_id, safe=""), txn=quote(idem_key, safe=""))
    new = {"msgtype": "m.text", "body": text}
    return (
        method,
        path,
        {
            "msgtype": "m.text",
            "body": f"* {text}",
            "m.new_content": new,
            "m.relates_to": {"rel_type": "m.replace", "event_id": message_id},
        },
    )


#: Answering an invitation: accept or decline, both an empty body. Nothing else about a room.
_MX_ANSWERS = {"accept": "join", "decline": "leave"}
_MX_ROOM_RE = re.compile(
    r"![A-Za-z0-9._=+/-]{1,200}:[A-Za-z0-9.-]{1,200}(?::[0-9]{1,5})?" r"|![A-Za-z0-9_-]{43}"
)


async def _answer_invite(bound: Bound, room_id: str, answer: str) -> None:
    """ONE request that accepts or declines an invitation the Commander tapped. It returns only
    when the homeserver said yes. Never retried here: both answers are idempotent on the server,
    and the list read afterwards shows what is true."""
    from urllib.parse import quote

    verb = _MX_ANSWERS.get(answer)
    if bound.adapter != "matrix-cs" or verb is None or not _MX_ROOM_RE.fullmatch(room_id):
        raise ConnectorError(
            "refused",
            said("not a write this connector does", "errorsConnectors.http.writeConnectorDoes"),
        )
    path = f"/_matrix/client/v3/rooms/{quote(room_id, safe='')}/{verb}"
    out = await _send_once(bound, "POST", path, {})
    status = out.get("status")
    # A yes carries no message id, which `_send_once` calls unconfirmed.
    if out["code"] == "no_message_id":
        return
    host = urlsplit(bound.origin).netloc
    if status in (403, 404):  # the list was just read with this token: it is the invitation
        raise ConnectorError(
            "invite_refused",
            said(
                f"{host} refused that; the invitation may have been withdrawn",
                "errorsConnectors.http.inviteRefused",
                host=str(host),
            ),
        )
    if status is not None:
        raise _status_error(status, host)
    if out["code"] == "no_answer":
        raise ConnectorError(
            "timeout",
            said(
                f"{host} did not answer in time",
                "errorsAgents.providers.noAnswerInTime",
                host=str(host),
            ),
        )
    raise ConnectorError(
        out["code"],
        said(f"{host} could not be reached", "errorsAgents.providers.unreachable", host=str(host)),
    )


def _not_modified(adapter: str, status: int, raw: bytes) -> bool:
    """Telegram's answer to an edit that changes nothing: the copy already reads that way."""
    if adapter != "telegram-bot" or status != 400:
        return False
    try:
        reply = json.loads(raw)
    except (ValueError, UnicodeDecodeError, RecursionError):
        return False
    desc = reply.get("description") if isinstance(reply, dict) else None
    return isinstance(desc, str) and "message is not modified" in desc


def _message_id(adapter: str, reply: object) -> str:
    if adapter == "telegram-bot":
        res = reply.get("result") if isinstance(reply, dict) and reply.get("ok") is True else None
        mid = res.get("message_id") if isinstance(res, dict) else None
        return str(mid) if isinstance(mid, int) and not isinstance(mid, bool) else ""
    eid = reply.get("event_id") if isinstance(reply, dict) else None
    return eid[:255] if isinstance(eid, str) and eid.startswith("$") else ""


def _forge_id(what: str, reply: object) -> str:
    """The number of the issue a forge opened or changed, or the id of the comment it stored. The
    answer to new labels is their list, which has neither: "0"."""
    if what == "labels":
        return "0" if isinstance(reply, list) else ""
    got = reply.get("id" if what == "comment" else "number") if isinstance(reply, dict) else None
    return str(got) if type(got) is int and 0 < got < 10**15 else ""


def _forge_refusal(status: int, headers: httpx.Headers) -> dict:
    """Why a forge did not take a write. A spent rate limit is told apart from a missing
    permission: GitHub answers both with 403. A redirect (a renamed repository) isn't followed,
    and 408 says nothing about what was stored."""
    if status == 408:
        return {"outcome": "unconfirmed", "code": "no_answer", "message_id": "", "status": status}
    limited = status == 429 or (
        status == 403 and (headers.get("x-ratelimit-remaining") == "0" or "retry-after" in headers)
    )
    code = (
        "rate_limited"
        if limited
        else "moved"
        if status < 400
        else {401: "rejected", 403: "forbidden", 404: "not_found", 410: "issues_off",
              412: "blocked", 413: "too_large", 422: "invalid",
              423: "archived"}.get(status, "refused")
    )  # fmt: skip
    return {"outcome": "failed", "code": code, "message_id": "", "status": status}


#: ``final_check(fenced)`` raises `ConnectorError` when the request may no longer leave (#1833,
#: Hermes 7610): the recipient withdrawn, a secret now in the text. Called twice per request.
FinalCheck = Callable[[bool], None]


async def _send_once(
    bound: Bound,
    method: str,
    path: str,
    body: dict,
    final_check: FinalCheck | None = None,
    *,
    edit: bool = False,
    forge: str = "",
    answer: bool = False,
    bare: bool = False,
) -> dict:
    """ONE provider request. ``{outcome, code, message_id}``, where `failed` means it is PROVEN
    that nothing was sent (refused before any byte left, or the provider answered 4xx), `sent`
    needs the provider's own message id, and anything else is `unconfirmed`. ``answer`` (a step of
    `MX_KEYS`): a yes is `sent` with its JSON object as ``reply``. ``bare`` (`mx_login` only)
    carries no credential: there is none yet.

    THE FINAL CHECK runs at the outbound boundary, twice. First, after vetting and the token, in
    a worker thread under the caller's fence. Then again, with no fence, at the moment the first
    byte would be written, from httpcore's ``send_request_headers.started`` trace (a connect and
    a TLS handshake can take seconds; the check moves past them). A refusal at either point
    raises before anything was written, so it is `failed`, which is proven unsent. What is left is
    the interval from the last check's return to the end of the request's socket write: a change
    landing there is not caught. Leaving it open is the operator's decision
    (#1839, 2026-11-01; `docs/invariants/connectors.md`): closing it would mean holding the app-wide
    registration fence across network I/O."""
    url = f"{bound.origin}{path}"
    # A forge merges, and runs its hooks, before it answers.
    slow = forge in FORGE_MERGES.values()
    try:
        async with asyncio.timeout(FILE_TIMEOUT_S if slow else TOTAL_TIMEOUT_S):
            dest = await net_vetting.vet(
                url,
                resolve=_resolve,
                error=ConnectorError,
                policy=net_vetting.TOKEN_HTTPS_OR_LOOPBACK,
            )
            credential, prefix = (None, "") if bare else await asyncio.to_thread(_credential, bound)
            if final_check is not None:
                await asyncio.to_thread(final_check, True)
            headers = {
                "Accept": "application/json",
                **HEADERS.get(bound.adapter, {}),
                **({"Authorization": credential} if credential else {}),
                "Host": dest.host_header,
                "Accept-Encoding": "identity",
                "Content-Type": "application/json",
            }
            target = dest.url
            if prefix:
                parts = urlsplit(dest.url)
                target = parts._replace(path=prefix + parts.path).geturl()
            extensions: dict = {"sni_hostname": dest.sni} if dest.sni else {}
            if final_check is not None:

                async def trace(name: str, info: dict) -> None:
                    if name.endswith("send_request_headers.started"):
                        final_check(False)  # raises before the first byte is written

                extensions["trace"] = trace
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(
                    FILE_TIMEOUT_S if slow else READ_TIMEOUT_S, connect=CONNECT_TIMEOUT_S
                ),
                transport=_TRANSPORT,
                trust_env=False,
                follow_redirects=False,
            ) as client:
                req = client.build_request(
                    method, target, headers=headers, content=json.dumps(body).encode(),
                    extensions=extensions or None,
                )  # fmt: skip
                try:
                    resp = await client.send(req, stream=True)
                except _PRE_WRITE:
                    return {"outcome": "failed", "code": "unreachable", "message_id": ""}
                try:
                    status = resp.status_code
                    buf = bytearray()
                    async for chunk in resp.aiter_bytes():
                        buf += chunk
                        if len(buf) > (
                            BODY_MAX if answer else _FORGE_REPLY_MAX if forge else 64 * 1024
                        ):
                            break
                finally:
                    await resp.aclose()
    except ConnectorError as e:
        # Vetting or the credential refused it: no request was written.
        return {"outcome": "failed", "code": e.code[:40], "message_id": ""}
    except (TimeoutError, httpx.HTTPError):
        return {"outcome": "unconfirmed", "code": "no_answer", "message_id": ""}
    if edit and _not_modified(bound.adapter, status, bytes(buf)):
        return {"outcome": "sent", "code": "not_modified", "message_id": ""}
    if forge and 300 <= status < 500:
        return _forge_refusal(status, resp.headers)
    if 400 <= status < 500:
        code = (
            "rejected" if status in (401, 403) else "rate_limited" if status == 429 else "refused"
        )
        return {"outcome": "failed", "code": code, "message_id": "", "status": status}
    if not 200 <= status < 300:
        return {
            "outcome": "unconfirmed",
            "code": "server_error",
            "message_id": "",
            "status": status,
        }
    if forge in FORGE_MERGES.values():
        return {"outcome": "sent", "code": "", "message_id": ""}
    try:
        reply = json.loads(bytes(buf))
    except (ValueError, UnicodeDecodeError, RecursionError):
        reply = None
    if answer:
        if isinstance(reply, dict):
            return {"outcome": "sent", "code": "", "message_id": "", "reply": reply}
        return {"outcome": "unconfirmed", "code": "bad_reply", "message_id": ""}
    mid = _forge_id(forge, reply) if forge else _message_id(bound.adapter, reply)
    if not mid:
        return {"outcome": "unconfirmed", "code": "no_message_id", "message_id": ""}
    out = {"outcome": "sent", "code": "", "message_id": mid}
    return {**out, "reply": reply} if forge in FORGE_CHANGES else out


async def mx_login(origin: str, user: str, password: str, name: str) -> dict:
    """Sign the bot in once (#3016): ``{user_id, device_id, access_token}`` of a session of its
    own, called ``name``. The password goes to ``origin`` in this request (and once more in
    `mx_ask`, when that signs the session) and is kept nowhere."""
    bound = Bound("", 0, origin, "Bearer", "Matrix", adapter="matrix-cs", for_read=False)
    body = {**mx_password(user, password), "initial_device_display_name": name}
    out = await _send_once(
        bound, "POST", "/_matrix/client/v3/login", body, answer=True, bare=True
    )  # fmt: skip
    host = str(urlsplit(origin).netloc)
    if out["outcome"] == "sent":
        got = {k: out["reply"].get(k) for k in ("user_id", "device_id", "access_token")}
        if all(isinstance(v, str) and v for v in got.values()):
            return got
        out = {"code": "bad_reply"}
    status = out.get("status")
    if status in (401, 403):
        raise ConnectorError(
            "rejected",
            said(
                f"{host} didn't accept that user name and password",
                "errorsConnectors.http.signInRejected",
                host=host,
            ),
        )
    if status in (400, 404, 405):
        raise ConnectorError(
            "no_password_login",
            said(
                f"{host} doesn't offer signing in with a password: paste an access token instead",
                "errorsConnectors.http.signInNoPassword",
                host=host,
            ),
        )
    if status is not None:
        raise _status_error(status, host)
    if out["code"] == "no_answer":
        raise ConnectorError(
            "timeout",
            said(
                f"{host} did not answer in time",
                "errorsAgents.providers.noAnswerInTime",
                host=host,
            ),
        )
    if out["code"] == "bad_reply":
        raise ConnectorError(
            "bad_reply",
            said(
                "the address did not answer as a Matrix homeserver does",
                "errorsConnectorAdapters.matrix.notMatrix",
            ),
        )
    raise ConnectorError(
        out["code"],
        said(f"{host} could not be reached", "errorsAgents.providers.unreachable", host=host),
    )


def mx_password(user: str, password: str) -> dict:
    return {
        "type": "m.login.password",
        "identifier": {"type": "m.id.user", "user": user},
        "password": password,
    }


def mx_ask(bound: Bound, final_check: FinalCheck | None = None, auth: dict | None = None):
    """What `matrix_crypto` asks the homeserver with: one step of `MX_KEYS`, once. ``auth``
    (`mx_password`, while signing in) goes with the account's signing keys and nothing else."""

    async def ask(step: str, body: dict, txn: str = "") -> dict:
        if auth is not None and step == "signing":
            body = {**body, "auth": auth}
        method, path = MX_KEYS[step]
        if txn and not re.fullmatch(r"[0-9a-f]{32}", txn):
            raise ConnectorError("refused", "not a transaction id")
        path = f"/_matrix/client/v3/{path.format(txn=txn)}"
        out = await _send_once(bound, method, path, body, final_check, answer=True)
        if out["outcome"] != "sent":
            raise ConnectorError(out["code"], "the homeserver did not take a key request")
        return out["reply"]

    return ask


async def _mx_sealed(
    bound: Bound, room: str, path: str, body: dict, final_check: FinalCheck | None
) -> tuple[str, dict]:
    """The request as it is, or encrypted when the room is (#3016). Decided HERE, live, whatever
    the caller read before; a room whose encryption can't be read raises. Nothing of the message
    has left when this raises."""
    from . import matrix_crypto
    from .connectors.adapters import matrix

    if not await matrix.is_encrypted(bound, room):
        return path, body
    members = await matrix.member_ids(bound, room)
    try:
        async with matrix_crypto.lock(bound.instance_id):
            m, ask = await matrix.crypto(bound, final_check)
            sealed = await matrix_crypto.encrypt(m, room, body, members, ask)
    except matrix_crypto.CryptoError as e:
        raise ConnectorError(f"crypto_{e.code}", "the message could not be encrypted") from None
    return path.replace("/send/m.room.message/", "/send/m.room.encrypted/"), sealed


async def _mx_same(bound: Bound, room: str, path: str) -> bool:
    """Whether what was prepared (encrypted or not) is still what the room asks for."""
    from .connectors.adapters import matrix

    try:
        return await matrix.is_encrypted(bound, room) == ("/send/m.room.encrypted/" in path)
    except ConnectorError:
        return False


async def _send(
    bound: Bound,
    recipient_id: str,
    text: str,
    idem_key: str,
    *,
    final_check: FinalCheck | None = None,
    recheck: Callable[[], Awaitable[bool]] | None = None,
) -> dict:
    """THE send site (#1833). One claim, one message: a non-idempotent provider (Telegram) gets
    exactly one request whatever happens; an idempotent one (Matrix, keyed by ``idem_key``) may be
    asked once more with the SAME key after an ambiguous end, within this one call only."""
    from .connectors import kinds

    if bound.adapter not in SENDS or not (bound.for_send or bound.for_notify in REPLIES_ON):
        return {"outcome": "failed", "code": "refused", "message_id": ""}
    try:
        method, path, body = _send_request(bound.adapter, recipient_id, text, idem_key)
    except ConnectorError as e:
        return {"outcome": "failed", "code": e.code, "message_id": ""}
    if bound.adapter == "matrix-cs":
        try:
            path, body = await _mx_sealed(bound, recipient_id, path, body, final_check)
        except ConnectorError as e:
            return {"outcome": "failed", "code": e.code[:40], "message_id": ""}
    if not _SEND_PATHS[bound.adapter].fullmatch(path):
        return {"outcome": "failed", "code": "refused", "message_id": ""}
    out = await _send_once(bound, method, path, body, final_check)
    if out["outcome"] == "unconfirmed" and bound.adapter in kinds.IDEMPOTENT_SENDS:
        # The same key again: the homeserver answers a repeat with the event it already stored.
        # Only a definite `sent` replaces the first outcome; any other answer to the repeat says
        # nothing about whether the FIRST request was stored, so it stays `unconfirmed`.
        # The repeat is a new request to a room that may have changed meanwhile (#1833, Hermes
        # 7612): ``recheck`` looks at it live again, and a room no longer eligible, or one that
        # can't be checked, gets no repeat. Nor does a clear text once the room is encrypted.
        if (recheck is None or await recheck()) and await _mx_same(bound, recipient_id, path):
            again = await _send_once(bound, method, path, body, final_check)
            if again["outcome"] == "sent":
                out = again
    return out


def _forge_value(key: str, value: object) -> bool:
    if key == "state":
        return value in ("open", "closed")
    if key == "labels":
        return isinstance(value, list) and all(type(v) in (int, str) and v for v in value)
    if key in ("Do", "merge_method"):
        return value in FORGE_MERGE_METHODS
    if key in ("head_commit_id", "sha"):
        return isinstance(value, str) and bool(re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", value))
    if key in ("head", "base"):
        return isinstance(value, str) and bool(FORGE_BRANCH_RE.fullmatch(value))
    return isinstance(value, str)


async def _forge_write(
    bound: Bound, what: str, at: dict[str, str], body: dict, final_check: FinalCheck
) -> dict:
    """THE forge write site (#2998): one member of `FORGE_WRITES`, in one request, never repeated.
    A forge has no key that would make a repeat harmless, so a lost answer stays `unconfirmed`."""
    method, path, keys = FORGE_WRITES[what]
    path = FORGE_BASES.get(bound.adapter, "") + path.format(**at)
    if (
        not bound.for_forge
        or bound.adapter not in FORGE_BASES
        or set(body) != set(keys)
        or (what in FORGE_MERGES.values() and what != FORGE_MERGES[bound.adapter])
        or not all(_forge_value(k, v) for k, v in body.items())
        or not _FORGE_PATH_RE.fullmatch(path)
    ):
        return {"outcome": "failed", "code": "refused", "message_id": ""}
    return await _send_once(bound, method, path, body, final_check, forge=what)


async def _edit(
    bound: Bound,
    recipient_id: str,
    message_id: str,
    text: str,
    idem_key: str,
    *,
    final_check: FinalCheck | None = None,
) -> dict:
    """Mark a delivered notify copy (#1841): ONE edit request, through the same request site and
    fences as a send. ``sent`` means the copy reads ``text`` now, including Telegram's "message is
    not modified"; a Matrix repeat of one edit reuses ``idem_key``, which the homeserver
    deduplicates. Fenced on the generation and destination the copy was delivered under."""
    if bound.adapter not in EDITS or bound.for_notify != "edit":
        return {"outcome": "failed", "code": "refused", "message_id": ""}
    try:
        method, path, body = _edit_request(bound.adapter, recipient_id, message_id, text, idem_key)
    except ConnectorError as e:
        return {"outcome": "failed", "code": e.code, "message_id": ""}
    if bound.adapter == "matrix-cs":
        try:
            path, body = await _mx_sealed(bound, recipient_id, path, body, final_check)
        except ConnectorError as e:
            return {"outcome": "failed", "code": e.code[:40], "message_id": ""}
    if not _SEND_PATHS[bound.adapter].fullmatch(path):
        return {"outcome": "failed", "code": "refused", "message_id": ""}
    return await _send_once(bound, method, path, body, final_check, edit=True)
