"""THE place mail is read (#2869): a mailbox connector's ONE transport, separately reviewed (mail
is not HTTP, so it never goes through `connector_http`, and never around it). It is
`connector_smtp`'s twin: the same vetting, TLS and deadline rules, for IMAP.

**Nothing in the mailbox can change.** `COMMANDS` is the closed list of what this client can say,
and `_Client.command` refuses anything else. A folder is opened with ``EXAMINE`` (read-only on
the server) and a message is fetched with ``BODY.PEEK`` (it stays unread). There is no
``SELECT``, ``STORE``, ``COPY``, ``MOVE``, ``APPEND``, ``EXPUNGE`` or ``CREATE`` in this module.

**Transport rules** (`connector_smtp`'s):

* the origin is ``imaps://host[:993]`` (implicit TLS) or ``imap://host[:143]`` (STARTTLS, which
  MUST succeed); the host is resolved ONCE and vetted, the socket goes to the VETTED address, and
  TLS verifies the certificate against the configured NAME;
* TLS before anything else: no plaintext fallback, and the password only on a TLS socket. Bytes
  the server sent before the handshake are dropped, never read as an answer after it;
* every socket operation has a timeout, the whole session a deadline (`_Watch`), and a session
  reads at most `SESSION_BYTES`; a line, a literal and the nesting of an answer are bounded too;
* the adapter never sees the password: it is read from the store for exactly the bound generation,
  right before use, and only while reading is enabled (`store.token_for`);
* errors are short codes with a content-free detail: never the password, never a server's words.

**Whose folders.** Every folder of the connected mailbox (#3039); the Commander limits it with the
account he connects. `_credential` is the one gate: the connector reads NOW, which is its main
switch, asked before a connection is made.

**A message is ``(folder, UIDVALIDITY, UID)``.** A folder whose UIDVALIDITY moved answers
``gone``, so an old name never reads another message.

**The mail itself is parsed in a process of its own** (`mail_parse`): hostile MIME can cost that
process its time limit, never this one's.
"""

from __future__ import annotations

import asyncio
import base64
import json
import re
import socket
import ssl
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from . import connector_smtp, error_text, mail_parse
from .connector_http import Bound, ConnectorError
from .error_text import said

COMMAND_TIMEOUT_S = 20.0
DEFAULT_PORTS = {"imaps": 993, "imap": 143}
#: Everything this client can say. Reviewed: none of it changes a mailbox.
COMMANDS = frozenset(
    {"CAPABILITY", "STARTTLS", "LOGIN", "AUTHENTICATE", "LIST", "EXAMINE", "UID SEARCH",
     "UID FETCH", "LOGOUT"}
)  # fmt: skip
#: The largest message fetched whole. An attachment for a session is at most 10 MB, which base64
#: grows by a third.
MESSAGE_MAX = 16 * 1024 * 1024
SESSION_BYTES = MESSAGE_MAX + 4 * 1024 * 1024
LINE_MAX = 1024 * 1024
NEST_MAX = 20
#: Folders a list names. A search looks through the ones past it too.
FOLDERS_MAX = 10_000
FOLDER_NAME_MAX = 200
LIST_MAX = 20
#: A search: how long it may take in all once signed in, how many matches it shows of one folder
#: among several, and how many in all.
SEARCH_S = 20.0
SEARCH_EACH, SEARCH_ROWS = 5, 60
HEADERS_MAX = 64 * 1024
TOO_LONG_BLOCK = f"Subject: {mail_parse.TOO_LONG}\r\n\r\n".encode()
QUERY_MAX = 200
PARSE_TIMEOUT_S = 20.0
#: Parsed bytes a child may answer with: an attachment, or a page of JSON.
PARSED_MAX = 20 * 1024 * 1024

#: Test seam, as `connector_smtp._CA_FILE`: a CA the fake server is signed by. Verification is
#: never off.
_CA_FILE: str | None = None

_DETAILS = {
    "tls_required": "the server does not offer TLS, so nothing is sent to it",
    "tls_failed": "the server's certificate could not be verified for its name",
    "no_auth": "the server offers no sign-in this connector uses (LOGIN or PLAIN)",
    "rejected": "the server rejected the account or password",
    "timeout": "the server did not answer in time",
    "unreachable": "the server could not be reached",
    "refused": "the server refused that",
    "bad_reply": "the server gave an answer that can't be read",
    "too_large": "that message is too large to read here",
    "gone": "that message is no longer there; list the folder again",
    "unreadable": "that message can't be read here",
}
#: The same words as the operator's page reads them (#2614 L2 F): a test's or a folder list's
#: refusal.
_WORDS = error_text.Words("errorsConnectorAdapters.imap.", _DETAILS)


class _Fail(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class _NoValidity(_Fail):
    """A folder whose messages have no name that lasts: it can't be read, the session goes on."""


# ---- folder names --------------------------------------------------------------------------------


def folder_shown(wire: str) -> str:
    """A folder's name for people: modified UTF-7 (RFC 3501 5.1.3) decoded, the wire name when it
    is not valid."""

    def part(m: re.Match) -> str:
        if not m.group(1):
            return "&"
        b64 = m.group(1).replace(",", "/")
        return base64.b64decode(b64 + "=" * (-len(b64) % 4), validate=True).decode("utf-16-be")

    try:
        out = re.sub(r"&([^-]*)-", part, wire)
    except (ValueError, UnicodeError):
        return wire
    return out if out.isprintable() else wire


def valid_folder(name: object) -> bool:
    """A wire name as the server lists it: printable ASCII, bounded."""
    return (
        isinstance(name, str)
        and 0 < len(name) <= FOLDER_NAME_MAX
        and name.isascii()
        and name.isprintable()
    )


# ---- the client ----------------------------------------------------------------------------------


def _quoted(value: str) -> bytes:
    """An IMAP quoted string. Only printable ASCII: nothing can end the string or the line."""
    if not value.isascii() or not value.isprintable():
        raise _Fail("refused")
    return b'"' + value.replace("\\", "\\\\").replace('"', '\\"').encode() + b'"'


class _Literal(bytes):
    """An argument sent as a synchronizing literal: any bytes, never read as syntax."""


class _Client:
    """A small IMAP4rev1 client: tagged commands from `COMMANDS`, answers as nested lists."""

    def __init__(self, sock: socket.socket) -> None:
        self.sock = sock
        self.buf = bytearray()
        self.left = SESSION_BYTES
        self.caps: set[str] = set()
        self.n = 0
        #: When everything asked of the server has to be done, by ``clock``; None: no such time.
        self.until: float | None = None
        self.clock = time.monotonic

    def _in_time(self) -> None:
        """Before every read and write: what is left until ``until`` is all it may take, so an
        answer that comes in drops ends then too."""
        if self.until is None:
            return
        left = self.until - self.clock()
        if left <= 0:
            raise TimeoutError
        self.sock.settimeout(min(COMMAND_TIMEOUT_S, left))

    # reading

    def _more(self) -> None:
        self._in_time()
        data = self.sock.recv(65536)
        if not data:
            raise _Fail("unreachable")
        self.left -= len(data)
        if self.left < 0:
            raise _Fail("too_large")
        self.buf += data

    def _line(self) -> bytes:
        start = 0
        while (at := self.buf.find(b"\n", start)) < 0:
            start = len(self.buf)
            if start > LINE_MAX:
                raise _Fail("bad_reply")
            self._more()
        line = bytes(self.buf[:at]).rstrip(b"\r")
        del self.buf[: at + 1]
        return line

    def _take(self, n: int) -> bytes:
        if n > self.left + len(self.buf):
            raise _Fail("too_large")
        while len(self.buf) < n:
            self._more()
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def response(self) -> list:
        """One response as tokens: ``bytes`` for atoms, strings and literals, ``list`` for
        parentheses. A status line's free text is dropped by whoever asked."""
        chunks: list[bytes | _Literal] = []
        while True:
            line = self._line()
            chunks.append(line)
            m = re.search(rb"\{(\d{1,10})\}$", line)
            if m is None:
                return _tokens(chunks)
            chunks[-1] = line[: m.start()]
            chunks.append(_Literal(self._take(int(m.group(1)))))

    # talking

    def command(self, verb: str, *args: bytes) -> list[list]:
        """Say one command and return its untagged responses. ``NO`` is ``refused``, ``BAD`` and
        anything unexpected ``bad_reply``."""
        if verb not in COMMANDS:
            raise _Fail("refused")
        self.n += 1
        tag = b"b%d" % self.n
        out = tag + b" " + verb.encode()
        for a in args:
            if isinstance(a, _Literal):
                self._in_time()
                self.sock.sendall(out + b" {%d}\r\n" % len(a))
                if self._until_ready(tag) is not None:
                    raise _Fail("refused")
                out = bytes(a)
            else:
                out += b" " + a
        self._in_time()
        self.sock.sendall(out + b"\r\n")
        got: list[list] = []
        while True:
            r = self.response()
            if not r:
                continue
            if r[0] == tag:
                return self._ended(r, got)
            if r[0] == b"*":
                if len(r) > 1 and r[1] == b"BYE" and verb != "LOGOUT":
                    raise _Fail("unreachable")
                got.append(r[1:])
            else:
                raise _Fail("bad_reply")

    def _until_ready(self, tag: bytes) -> list | None:
        while True:
            r = self.response()
            if r and r[0] == b"+":
                return None
            if r and r[0] == tag:
                return r
            if not r or r[0] != b"*":
                raise _Fail("bad_reply")

    @staticmethod
    def _ended(r: list, got: list[list]) -> list[list]:
        status = r[1] if len(r) > 1 else b""
        if status == b"OK":
            return got
        raise _Fail("refused" if status == b"NO" else "bad_reply")

    def capability(self) -> None:
        self.caps = set()
        for r in self.command("CAPABILITY"):
            if r and r[0] == b"CAPABILITY":
                self.caps = {c.decode("ascii", "replace").upper() for c in r[1:] if _atom(c)}


def _atom(v: object) -> bool:
    return isinstance(v, bytes)


#: No leading or trailing `\s*`, and `_tokens` stops at a quote that never closes: a server's long
#: line costs one pass, never one per character.
_TOKEN_RE = re.compile(rb'(?:(\()|(\))|"((?:[^"\\]|\\.)*)"|([^\s()"]+)|("))')


def _tokens(chunks: list) -> list:
    top: list = []
    stack = [top]
    for chunk in chunks:
        if isinstance(chunk, _Literal):
            stack[-1].append(bytes(chunk))
            continue
        for m in _TOKEN_RE.finditer(chunk):
            if m.group(1):
                if len(stack) > NEST_MAX:
                    raise _Fail("bad_reply")
                inner: list = []
                stack[-1].append(inner)
                stack.append(inner)
            elif m.group(2):
                if len(stack) > 1:
                    stack.pop()  # a stray one is a status line's free text
            elif m.group(3) is not None:
                stack[-1].append(re.sub(rb"\\(.)", rb"\1", m.group(3)))
            elif m.group(4) is not None:
                stack[-1].append(m.group(4))
            else:
                break  # an unclosed quote: a status line's free text, or nothing readable
    return top


# ---- the session ---------------------------------------------------------------------------------


def _target(origin: str) -> tuple[str, str, int]:
    parts = urlsplit(origin)
    if parts.scheme not in DEFAULT_PORTS or not parts.hostname:
        raise ConnectorError(
            "refused",
            said("not a mail server origin", "errorsConnectorAdapters.shared.notMailOrigin"),
        )
    return parts.scheme, parts.hostname, parts.port or DEFAULT_PORTS[parts.scheme]


def _open(watch, scheme: str, address: str, host: str, port: int, account: str, password: str):
    """Connect, TLS, sign in. No password before a verified TLS socket."""
    context = ssl.create_default_context(cafile=_CA_FILE)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    raw = socket.create_connection((address, port), COMMAND_TIMEOUT_S)
    try:
        watch.watch(raw)
        if scheme == "imaps":
            raw = context.wrap_socket(raw, server_hostname=host)
        c = _Client(raw)
        hello = c.response()
        if hello[:2] != [b"*", b"OK"]:
            raise _Fail("refused" if hello[:2] == [b"*", b"BYE"] else "bad_reply")
        if scheme == "imap":
            c.capability()
            if "STARTTLS" not in c.caps:
                raise _Fail("tls_required")
            try:
                c.command("STARTTLS")
            except _Fail as e:
                raise _Fail("tls_required" if e.code == "refused" else e.code) from None
            # What came in the clear after the answer is an injection, never the next answer.
            c.buf.clear()
            raw = c.sock = context.wrap_socket(raw, server_hostname=host)
        if not isinstance(c.sock, ssl.SSLSocket):
            raise _Fail("tls_required")
        c.capability()
        _sign_in(c, account, password)
        return c
    except BaseException:
        raw.close()
        raise


def _sign_in(c: _Client, account: str, password: str) -> None:
    if "LOGINDISABLED" not in c.caps:
        # A literal carries any password; LOGIN is what every server takes.
        verb, args = "LOGIN", (_quoted(account), _Literal(password.encode()))
    elif "AUTH=PLAIN" in c.caps:
        verb, args = "AUTHENTICATE", ()
    else:
        raise _Fail("no_auth")
    try:
        if verb == "LOGIN":
            c.command(verb, *args)
        else:
            _authenticate(c, base64.b64encode(f"\0{account}\0{password}".encode()))
    except _Fail as e:
        raise _Fail("rejected" if e.code == "refused" else e.code) from None


def _authenticate(c: _Client, blob: bytes) -> None:
    c.n += 1
    tag = b"b%d" % c.n
    c.sock.sendall(tag + b" AUTHENTICATE PLAIN\r\n")
    r = c._until_ready(tag)
    if r is not None:
        _Client._ended(r, [])
        raise _Fail("bad_reply")
    c.sock.sendall(blob + b"\r\n")
    while True:
        r = c.response()
        if r and r[0] == tag:
            _Client._ended(r, [])
            return
        if not r or r[0] != b"*":
            raise _Fail("bad_reply")


def _run(target, address: str, account: str, password: str, work):
    """One session in a worker thread: open, ``work(client)``, LOGOUT. Raises `ConnectorError`."""
    scheme, host, port = target
    watch = connector_smtp._Watch()
    watch.start()
    c = None
    try:
        c = _open(watch, scheme, address, host, port, account, password)
        out = work(c)
        try:
            c.command("LOGOUT")
        except (OSError, _Fail):
            pass
        return out
    except _Fail as e:
        code = "timeout" if watch.expired else e.code
    except ssl.SSLError:
        code = "timeout" if watch.expired else "tls_failed"
    except TimeoutError:
        code = "timeout"
    except OSError:
        code = "timeout" if watch.expired else "unreachable"
    finally:
        watch.cancel()
        if c is not None:
            c.sock.close()
    raise ConnectorError(code, _WORDS[code] if code in _WORDS else _DETAILS[code]) from None


def _credential(bound: Bound, *, for_read: bool) -> tuple[str, str]:
    """``(account, password)`` at THIS generation, and only while reading is on (``for_read``)."""
    from .connectors import store

    try:
        inst, password = store.token_for(bound.instance_id, bound.generation, for_read=for_read)
    except store.NotFound:
        raise ConnectorError(
            "stale", said("the connector was removed", "errorsConnectors.http.connectorRemoved")
        ) from None
    except store.Refused as e:
        raise ConnectorError(e.code, error_text.of(e)) from None
    except store.StoreUnreadable as e:
        raise ConnectorError("store_unreadable", error_text.of(e)) from None
    if inst["origin"] != bound.origin or "folders" not in inst:
        raise ConnectorError(
            "stale",
            said(
                "the connector changed since this was asked",
                "errorsConnectors.http.connectorChangedSinceAsked",
            ),
        )
    if not inst.get("account"):
        raise ConnectorError(
            "needs_account",
            said(
                "the connector's account needs to be entered",
                "errorsConnectors.http.connectorAccountNeedsEntered",
            ),
        )
    return inst["account"], password


async def _session(bound: Bound, work, *, for_read: bool = True, folders: tuple[str, ...] = ()):
    if bound.adapter != "imap":
        raise ConnectorError(
            "refused", said("not a mailbox connector", "errorsConnectorAdapters.imap.notMailbox")
        )
    if not all(map(valid_folder, folders)):
        raise ConnectorError("refused", "not a folder name")
    target = _target(bound.origin)
    address = await connector_smtp._vet(target[1], target[2])
    account, password = await asyncio.to_thread(_credential, bound, for_read=for_read)
    return await asyncio.to_thread(_run, target, address, account, password, work)


# ---- what it reads -------------------------------------------------------------------------------


#: The server's own marks for a folder (RFC 6154). Never guessed from a name.
_USES = {b"\\junk": "junk", b"\\trash": "trash", b"\\all": "all"}


def _every_folder(c: _Client) -> list[dict]:
    """``[{name, label, use}]``, Inbox first."""
    c.capability()  # what a server can do is often only said in full after the sign-in
    marks = (b"RETURN (SPECIAL-USE)",) if {"SPECIAL-USE", "LIST-EXTENDED"} <= c.caps else ()
    out: dict[str, dict] = {}
    for r in c.command("LIST", b'""', b'"*"', *marks):
        if len(r) < 4 or r[0] != b"LIST" or not isinstance(r[1], list) or not _atom(r[3]):
            continue
        flags = {f.lower() for f in r[1] if _atom(f)}
        name = r[3].decode("ascii", "replace")
        if b"\\noselect" in flags or b"\\nonexistent" in flags or not valid_folder(name):
            continue
        use = next((u for f, u in _USES.items() if f in flags), "")
        out[name] = {"name": name, "label": folder_shown(name), "use": use}
    return sorted(out.values(), key=lambda f: (f["name"].upper() != "INBOX", f["label"].lower()))


def _list_folders(c: _Client) -> dict:
    """``{folders: [{name, label, use}], cut}``: the first `FOLDERS_MAX`."""
    rows = _every_folder(c)
    return {"folders": rows[:FOLDERS_MAX], "cut": len(rows) > FOLDERS_MAX}


def _examine(c: _Client, folder: str) -> tuple[int, int]:
    """``(uidvalidity, how many messages)`` of a folder opened read-only."""
    validity, exists = 0, 0
    for r in c.command("EXAMINE", _quoted(folder)):
        if len(r) >= 2 and r[1] == b"EXISTS" and r[0].isdigit():
            exists = int(r[0])
        elif len(r) >= 3 and r[0] == b"OK" and r[1] == b"[UIDVALIDITY":
            digits = r[2].rstrip(b"]")
            validity = int(digits) if digits.isdigit() and len(digits) <= 10 else 0
    if not validity:
        raise _NoValidity("bad_reply")
    return validity, exists


def _search(c: _Client, *criteria: bytes) -> list[int]:
    out: list[int] = []
    for r in c.command("UID SEARCH", *criteria):
        if r and r[0] == b"SEARCH":
            out += [int(u) for u in r[1:] if _atom(u) and u.isdigit() and len(u) <= 10]
    return sorted(set(out))


def _fetch(c: _Client, uids: list[int], what: bytes) -> dict[int, dict[str, object]]:
    """``{uid: {item: value}}`` for the asked uids only: anything else a server adds is ignored."""
    rows: dict[int, dict[str, object]] = {}
    wanted = set(uids)
    for r in c.command("UID FETCH", ",".join(map(str, uids)).encode(), what):
        if len(r) < 3 or r[1] != b"FETCH" or not isinstance(r[2], list):
            continue
        items = r[2]
        row: dict[str, object] = {}
        i = 0
        while i + 1 < len(items):
            key = items[i]
            if not _atom(key):
                break
            name = key.decode("ascii", "replace").upper()
            if name.startswith("BODY["):
                # ``BODY[HEADER.FIELDS (FROM …)] {n}``: the name runs to its closing bracket.
                while i + 1 < len(items) and not (_atom(items[i]) and items[i].endswith(b"]")):
                    i += 1
                name = "BODY"
                if i + 1 >= len(items):
                    break
            row[name] = items[i + 1]
            i += 2
        uid = row.get("UID")
        if isinstance(uid, bytes) and uid.isdigit() and int(uid) in wanted:
            rows[int(uid)] = row
    return rows


def _size(row: dict[str, object]) -> int:
    v = row.get("RFC822.SIZE")
    return int(v) if isinstance(v, bytes) and v.isdigit() and len(v) <= 12 else 0


def _before(c: _Client, uid: int) -> list[int]:
    """The uids below ``uid``, at least one page of them when there are that many. The window
    grows, so a huge folder is never listed whole."""
    span = 2_000
    while True:
        low = max(1, uid - span)
        found = _search(c, b"UID %d:%d" % (low, uid - 1)) if uid > 1 else []
        found = [u for u in found if u < uid]  # `*`-like ranges answer the last message anyway
        if len(found) > LIST_MAX or low == 1:
            return found
        span *= 10


def _rows(c: _Client, folder: str, uids: list[int]) -> list[dict]:
    if not uids:
        return []
    got = _fetch(c, uids, b"(UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)])")
    rows = []
    for uid in reversed(uids):
        row = got.get(uid)
        block = row.get("BODY") if row else None
        if isinstance(block, bytes):
            # Never the start of a block: its last header would be half of one (`mail_parse`).
            raw = block if len(block) <= HEADERS_MAX else TOO_LONG_BLOCK
            rows.append({"folder": folder, "uid": uid, "size": _size(row), "raw": raw})
    return rows


def _page(c: _Client, folder: str, before: tuple[int, int] | None) -> dict:
    validity, exists = _examine(c, folder)
    if before is not None and before[0] != validity:
        raise _Fail("gone")
    if not exists:
        found: list[int] = []
    elif before is not None:
        found = _before(c, before[1])
    else:
        found = _search(c, b"%d:%d" % (max(1, exists - LIST_MAX), exists))
    shown = found[-LIST_MAX:]
    return {
        "validity": validity,
        "total": exists,
        "more_before": shown[0] if len(found) > len(shown) else None,
        "rows": _rows(c, folder, shown),
    }


def _places(c: _Client) -> list[list[str]]:
    """The folders a search looks through, in order, as groups: when the server has ONE folder
    that holds all mail, only that; the others when that one can't be opened. Junk and Trash
    are left out. Every folder counts here, also those a list doesn't name (`FOLDERS_MAX`)."""
    folders = _every_folder(c)
    whole = [f["name"] for f in folders if f["use"] == "all"]
    rest = [f["name"] for f in folders if not f["use"]]
    return [whole, rest] if len(whole) == 1 else [rest]


def _matches(c: _Client, only: str | None, query: str, clock=time.monotonic) -> dict:
    """The newest matches of each folder, or of ``only`` one, within `SEARCH_S` for all
    of it, the list of folders included. What was not looked through is counted, never passed over:
    ``unsearched``. A folder that was still being read when the time was up counts as that."""
    c.clock, c.until = clock, clock() + SEARCH_S
    each = LIST_MAX if only is not None else SEARCH_EACH
    rows: list[dict] = []
    complete, searched, unsearched, late = True, 0, 0, False
    for group in [[only]] if only is not None else _places(c):
        unsearched = 0
        for n, folder in enumerate(group):
            if late or c.until <= clock():
                late = True
                unsearched += len(group) - n
                break
            try:
                validity, exists = _examine(c, folder)
                found = _find(c, query) if exists else []
                room = min(each, SEARCH_ROWS - len(rows))
                complete = complete and len(found) <= room
                shown = found[-room:] if room > 0 else []
                rows += [{**r, "validity": validity} for r in _rows(c, folder, shown)]
            except TimeoutError:
                late = True
                unsearched += 1
                continue
            except _Fail as e:
                if only is not None or not (e.code == "refused" or isinstance(e, _NoValidity)):
                    raise
                unsearched += 1
                continue
            searched += 1
        if searched or late:
            break
    c.until = clock() + 1.0  # nothing more is asked of it but the goodbye
    if late and not searched:
        raise _Fail("timeout")
    if unsearched and not searched:
        raise _Fail("refused")
    return {"rows": rows, "complete": complete, "searched": searched, "unsearched": unsearched}


def _find(c: _Client, query: str) -> list[int]:
    if query.isascii():
        return _search(c, b"TEXT", _quoted(query))
    return _search(c, b"CHARSET UTF-8 TEXT", _Literal(query.encode()))


def _whole(c: _Client, folder: str, validity: int, uid: int) -> bytes:
    now, _ = _examine(c, folder)
    if now != validity:
        raise _Fail("gone")
    row = _fetch(c, [uid], b"(UID RFC822.SIZE)").get(uid)
    if row is None:
        raise _Fail("gone")
    if _size(row) > MESSAGE_MAX:
        raise _Fail("too_large")
    row = _fetch(c, [uid], b"(UID BODY.PEEK[])").get(uid)
    body = row.get("BODY") if row else None
    if not isinstance(body, bytes) or body == b"NIL":
        raise _Fail("gone")
    if len(body) > MESSAGE_MAX:
        raise _Fail("too_large")
    return body


# ---- the parser's process ------------------------------------------------------------------------


async def _parsed(raw: bytes, *argv: str) -> bytes:
    """`mail_parse` on ``raw``, in its own process: no environment, its own CPU and memory limits,
    and a wall clock here. Any failure reads as ``unreadable``."""
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-I", str(Path(mail_parse.__file__)), *argv,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env={"HOME": "/nonexistent"},
        cwd="/",
    )  # fmt: skip
    try:
        out, _ = await asyncio.wait_for(proc.communicate(raw), PARSE_TIMEOUT_S)
    except TimeoutError:
        raise ConnectorError("unreadable", _DETAILS["unreadable"]) from None
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    if proc.returncode != 0 or len(out) > PARSED_MAX:
        raise ConnectorError("unreadable", _DETAILS["unreadable"])
    return out


# ---- the entry points ----------------------------------------------------------------------------


async def probe(bound: Bound) -> dict:
    """Save and test: connect, TLS, sign in, count the folders. No mail is read."""
    found = await _session(bound, _list_folders, for_read=False)
    return {"login": await asyncio.to_thread(_account, bound), "repos": len(found["folders"])}


def _account(bound: Bound) -> str:
    return _credential(bound, for_read=False)[0]


async def folders(bound: Bound) -> dict:
    """``{folders: [{name, label, use}], cut}``: every folder's name, Inbox first; ``cut`` when
    there are more than `FOLDERS_MAX`. For HQ only while reading is on (``bound.for_read``)."""
    return await _session(bound, _list_folders, for_read=bound.for_read)


async def _with_headers(rows: list[dict]) -> list[dict]:
    """Listing rows with their header blocks read by the parser's process."""
    if not rows:
        return []
    blocks = json.dumps([r.pop("raw").hex() for r in rows]).encode()
    shown = json.loads(await _parsed(blocks, "headers"))
    return [{**r, **h} for r, h in zip(rows, shown, strict=True)]


async def messages(bound: Bound, folder: str, before: tuple[int, int] | None = None) -> dict:
    """The newest `LIST_MAX` messages of a folder, or of those before
    ``(uidvalidity, uid)``. ``more_before``: the uid the next page is asked with, or None."""
    if not valid_folder(folder):
        raise ConnectorError("refused", "not a folder name")
    got = await _session(bound, lambda c: _page(c, folder, before), folders=(folder,))
    rows = await _with_headers(got.pop("rows"))
    return {**got, "messages": [{**r, "validity": got["validity"]} for r in rows]}


async def search(bound: Bound, folder: str | None, query: str) -> dict:
    """Messages that hold ``query``, newest first per folder: in ``folder``, or in every one but
    Junk and Trash. ``unsearched``: how many folders there was no time for or the server refused."""
    if not 0 < len(query) <= QUERY_MAX or not query.isprintable():
        raise ConnectorError("refused", "not a search this connector can use")
    named = () if folder is None else (folder,)
    got = await _session(bound, lambda c: _matches(c, folder, query), folders=named)
    rows = got.pop("rows")
    return {**got, "messages": await _with_headers(rows)}


def _news(c: _Client, folders: dict[str, tuple[int, int] | None]) -> dict[str, dict]:
    """Per folder: its UIDVALIDITY, its highest uid and the uids above the place named. Numbers
    only: no message is fetched. A folder the server refuses is left out."""
    out: dict[str, dict] = {}
    for folder, place in folders.items():
        try:
            validity, exists = _examine(c, folder)
        except _Fail as e:
            if e.code != "refused":
                raise
            continue
        if place is None or place[0] != validity:  # a first look, or numbered anew
            last = _search(c, b"%d:%d" % (exists, exists)) if exists else []
            out[folder] = {"validity": validity, "last": max(last, default=0), "new": []}
            continue
        after = place[1]
        new = [u for u in _search(c, b"UID %d:*" % (after + 1)) if u > after]
        out[folder] = {"validity": validity, "last": max(new, default=after), "new": new}
    return out


async def news(bound: Bound, folders: dict[str, tuple[int, int] | None]) -> dict[str, dict]:
    """``{folder: {validity, last, new}}`` for folders: the uids above the place named,
    ``(uidvalidity, uid)``. None, or a place that no longer holds: only the newest uid. What the
    new-mail check asks (`hq_mail_watch`)."""
    if not folders or not all(map(valid_folder, folders)):
        raise ConnectorError("refused", "not a folder name")
    return await _session(bound, lambda c: _news(c, folders), folders=tuple(folders))


async def message(bound: Bound, folder: str, validity: int, uid: int) -> dict:
    """One message: its claimed headers, its text and its attachments' names (`mail_parse.read`)."""
    raw = await _session(bound, lambda c: _whole(c, folder, validity, uid), folders=(folder,))
    return json.loads(await _parsed(raw, "read"))


async def attachment(
    bound: Bound, folder: str, validity: int, uid: int, index: int
) -> tuple[str, bytes]:
    """``(name, bytes)`` of one attachment."""
    raw = await _session(bound, lambda c: _whole(c, folder, validity, uid), folders=(folder,))
    name, _, data = (await _parsed(raw, "part", str(index))).partition(b"\n")
    return json.loads(name), data
