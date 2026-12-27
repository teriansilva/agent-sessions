"""Signing in to a remote MCP server (#2472): the MCP authorization flow, as its client.

A remote server that follows the MCP authorization spec answers ``401`` and names an
authorization server. This module discovers it, registers BattleLab as a public client, runs the
authorization-code flow with PKCE in the operator's browser, and renews the access token from the
refresh grant. See ``docs/invariants/mcp-servers.md``.

**The supported subset** is authorization code + PKCE ``S256`` + dynamic client registration, as a
public client. Anything else is refused in words (`Refused`) that name what is missing.

**Every outbound request is admitted and connection-bound** (`_admit`, `_send`): ``https`` only,
no redirects, no ambient proxy or credentials, TLS verified against the NAME, a bounded body and
time, and the connection goes to exactly the addresses admission resolved, so there is no second
lookup for DNS to answer differently. A discovered endpoint must be public, unless it sits on the
host and port of the registered server URL itself (the operator typed that one).

**Nothing here stores a credential.** The grant document is built and parsed here; the caller
keeps it in Variables. Access tokens live in this process's memory only (`_tokens`).

**Renewal is single-flight per grant and never runs under a fence** (`renew`): one request per
grant id at a time, on its own thread, and every caller waits at most `RENEW_WAIT_S`. Ownership
assumes the one app process that owns the secrets broker.
"""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import logging
import re
import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from urllib.parse import urlencode, urlsplit, urlunsplit

from . import brand
from .error_text import said

log = logging.getLogger(__name__)

GRANT_VERSION = 1
#: One metadata document, registration or token reply. Never unbounded.
BODY_MAX = 256 * 1024
REQUEST_TIMEOUT_S = 8.0
#: Redeeming a code is the one request the operator is waiting on and cannot retry (the code is
#: single-use), so a slow authorization server gets longer than the metadata reads.
EXCHANGE_TIMEOUT_S = 25.0
#: How long any caller waits for a renewal, and how long a pending sign-in lives.
RENEW_WAIT_S = 10.0
PENDING_TTL_S = 600.0
PENDING_MAX = 32
#: A token this close to its end is renewed rather than handed out.
EXPIRY_MARGIN_S = 60.0
#: A reply without ``expires_in`` is treated as short-lived, so it is renewed rather than trusted.
DEFAULT_EXPIRES_S = 300.0
#: A token that lives less than this cannot be used before it ends: refused in words, not retried.
MIN_LIFETIME_S = 10.0
TOKEN_MAX = 16 * 1024
CLIENT_ID_MAX = 2048
URL_MAX = 2048
#: Where the provider sends the operator's browser back: a PAGE of the app, never an API route. A
#: GET must not change state, so the page reads ``code`` and ``state`` from its address and POSTs
#: them to `routes/mcp.py`'s callback, which passes the CSRF + Origin guard like any mutation.
CALLBACK_PATH = "/library/mcp/sign-in"

_CHALLENGE_RE = re.compile(r'resource_metadata\s*=\s*"([^"]{1,2048})"', re.IGNORECASE)
_STATE_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")

#: Test hook: called by the renewal thread before it talks to the token endpoint.
_before_renew: Callable[[str], None] | None = None


class Refused(Exception):
    """A sign-in step that cannot go on. The message is safe to show: it never carries a token."""


class NeedsSignIn(Refused):
    """The provider refused the grant (``invalid_grant``): only a new sign-in helps."""


class RenewUnavailable(Refused):
    """A renewal did not finish in time or the provider could not be reached. Try again."""


# ---- admission and the one outbound request -----------------------------------------------------


@dataclass(frozen=True)
class _Admitted:
    url: str
    host: str
    port: int
    scheme: str
    addrs: tuple[str, ...]


def _origin_of(url: str) -> tuple[str, int] | None:
    try:
        u = urlsplit(url)
        host = (u.hostname or "").rstrip(".").lower()
        port = u.port or (443 if u.scheme == "https" else 80)
    except ValueError:
        return None
    return (host, port) if host else None


def _public(addr: str) -> bool:
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return False
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    return bool(ip.is_global) and not ip.is_multicast


#: What a request is for, as the key of its words in each language (#2614 L2 F).
_WHATS = {
    "the server": "server",
    "the server's sign-in metadata": "signInMetadata",
    "the authorization server's metadata": "authMetadata",
    "the authorization server's registration": "registration",
    "the authorization server": "authServer",
}


def _what(what: str) -> str:
    return _WHATS.get(what, what)


def _admit(url: object, registered: str, what: str) -> _Admitted:
    """Admit one outbound URL and return the addresses the connection will be made to."""
    from . import gitwrite, mcp_registry

    if not isinstance(url, str) or not url or len(url) > URL_MAX:
        raise Refused(_unusable(what))
    try:
        u = urlsplit(url)
        host = (u.hostname or "").rstrip(".").lower()
        port = u.port or (443 if u.scheme == "https" else 80)
    except ValueError:
        raise Refused(_unusable(what)) from None
    if not host or u.username is not None or u.password is not None or u.fragment:
        raise Refused(_unusable(what))
    try:
        literal = str(ipaddress.ip_address(host))
    except ValueError:
        literal = None
    addrs = [literal] if literal else gitwrite.resolve_addresses(host)
    if not addrs:
        raise Refused(
            said(
                f"{what} ({host}) could not be resolved",
                "errorsMcp.signIn.unresolved",
                what=_what(what),
                host=host,
            )
        )
    loopback = all(ipaddress.ip_address(a).is_loopback for a in addrs)
    if u.scheme != "https" and not (
        u.scheme == "http" and mcp_registry._ALLOW_LOOPBACK_HTTP and loopback
    ):
        raise Refused(
            said(f"{what} must be an https address", "errorsMcp.signIn.notHttps", what=_what(what))
        )
    same = _origin_of(registered) == (host, port)
    fixture = mcp_registry._ALLOW_LOOPBACK_HTTP and loopback and (host, port) in _test_origins
    if not (same or fixture or all(_public(a) for a in addrs)):
        raise Refused(
            said(
                f"{what} ({host}) points at a private or local address, which is refused",
                "errorsMcp.signIn.privateAddress",
                what=_what(what),
                host=host,
            )
        )
    return _Admitted(url=url, host=host, port=port, scheme=u.scheme, addrs=tuple(addrs))


def _unusable(what: str) -> str:
    return said(
        f"{what} is not a usable address", "errorsMcp.signIn.unusableAddress", what=_what(what)
    )


#: Test hook: loopback origins (``host``, ``port``) a fixture authorization server may live on.
#: Only read while ``mcp_registry._ALLOW_LOOPBACK_HTTP`` is set, which the app never does.
_test_origins: set[tuple[str, int]] = set()


def _send(
    method: str,
    url: object,
    registered: str,
    what: str,
    *,
    form: dict[str, str] | None = None,
    body: dict | None = None,
    accept_statuses: tuple[int, ...] = (200,),
    timeout: float = REQUEST_TIMEOUT_S,
) -> tuple[int, dict[str, str], bytes]:
    """One admitted, connection-bound request. Returns ``(status, headers, body)`` for a status
    in ``accept_statuses``; anything else is `Refused` in words. Nothing received is logged."""
    import httpx

    adm = _admit(url, registered, what)
    u = urlsplit(adm.url)
    default = 443 if adm.scheme == "https" else 80
    host_header = adm.host if adm.port == default else f"{adm.host}:{adm.port}"
    headers = {"Host": host_header, "Accept": "application/json"}
    content: bytes | None = None
    if form is not None:
        content = urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        content = json.dumps(body, separators=(",", ":")).encode()
        headers["Content-Type"] = "application/json"
        headers["Accept"] = "application/json, text/event-stream"
    error = ""
    for addr in adm.addrs:
        shown = f"[{addr}]" if ":" in addr else addr
        target = urlunsplit((adm.scheme, f"{shown}:{adm.port}", u.path or "/", u.query, ""))
        try:
            with httpx.Client(
                verify=True, trust_env=False, follow_redirects=False, timeout=timeout
            ) as client:
                with client.stream(
                    method,
                    target,
                    content=content,
                    headers=headers,
                    extensions={"sni_hostname": adm.host},
                ) as reply:
                    if 300 <= reply.status_code < 400:
                        raise Refused(
                            said(
                                f"{what} answered with a redirect, which is refused",
                                "errorsMcp.signIn.redirect",
                                what=_what(what),
                            )
                        )
                    if reply.status_code not in accept_statuses:
                        raise _StatusRefused(reply.status_code, what, _bounded(reply))
                    return (
                        reply.status_code,
                        {k.lower(): v for k, v in reply.headers.items()},
                        _bounded(reply),
                    )
        except httpx.HTTPError as e:
            error = type(e).__name__
            continue
    if error:
        raise Refused(
            said(
                f"{what} could not be reached ({error})",
                "errorsMcp.signIn.unreachableBecause",
                what=_what(what),
                error=error,
            )
        )
    raise Refused(
        said(f"{what} could not be reached", "errorsMcp.signIn.unreachable", what=_what(what))
    )


class _StatusRefused(Refused):
    def __init__(self, status: int, what: str, body: bytes) -> None:
        super().__init__(
            said(
                f"{what} answered {status}",
                "errorsMcp.signIn.answered",
                what=_what(what),
                status=status,
            )
        )
        self.status = status
        self.body = body


def _bounded(reply) -> bytes:
    data = bytearray()
    for chunk in reply.iter_bytes():
        data += chunk
        if len(data) > BODY_MAX:
            raise Refused(
                said("the answer is too large to read", "errorsMcp.signIn.answerTooLarge")
            )
    return bytes(data)


def _json_object(data: bytes, what: str) -> dict:
    try:
        doc = json.loads(data)
    except ValueError:
        doc = None
    if not isinstance(doc, dict):
        raise Refused(
            said(
                f"{what} did not answer with a JSON object",
                "errorsMcp.signIn.notJson",
                what=_what(what),
            )
        )
    return doc


# ---- discovery ----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Facts:
    """What discovery pinned for one server. No secret."""

    resource: str
    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    registration_endpoint: str
    revocation_endpoint: str | None
    scope: str


def _same_resource(a: str, b: str) -> bool:
    return a.rstrip("/") == b.rstrip("/")


def resource_metadata_urls(server_url: str, challenge: str | None) -> list[str]:
    """Where the protected-resource metadata is read from, in order: the challenge's URL when the
    ``401`` carried one, otherwise the path-specific well-known location and then the root."""
    if challenge:
        return [challenge]
    u = urlsplit(server_url)
    base = urlunsplit((u.scheme, u.netloc, "", "", ""))
    path = u.path.rstrip("/")
    out = []
    if path:
        out.append(f"{base}/.well-known/oauth-protected-resource{path}")
    out.append(f"{base}/.well-known/oauth-protected-resource")
    return out


def issuer_metadata_urls(issuer: str) -> list[str]:
    """The authorization-server metadata locations for ``issuer``, in the spec's order: RFC 8414
    (the well-known segment goes BEFORE a path), then the OpenID Connect layouts."""
    u = urlsplit(issuer)
    base = urlunsplit((u.scheme, u.netloc, "", "", ""))
    path = u.path.rstrip("/")
    if not path:
        return [
            f"{base}/.well-known/oauth-authorization-server",
            f"{base}/.well-known/openid-configuration",
        ]
    return [
        f"{base}/.well-known/oauth-authorization-server{path}",
        f"{base}/.well-known/openid-configuration{path}",
        f"{base}{path}/.well-known/openid-configuration",
    ]


def probe(server_url: str) -> str | None:
    """The unauthenticated first contact. Returns the challenge's ``resource_metadata`` URL (or
    None when the ``401`` named none). `Refused` when the server does not ask for a sign-in."""
    hello = {
        "jsonrpc": "2.0",
        "id": 0,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "battlelab", "version": "1"},
        },
    }
    try:
        _status, headers, _body = _send(
            "POST", server_url, server_url, "the server", body=hello, accept_statuses=(401,)
        )
    except _StatusRefused as e:
        if 200 <= e.status < 300:
            raise Refused(
                said("this server does not ask for a sign-in", "errorsMcp.signIn.noSignInAsked")
            ) from None
        raise
    m = _CHALLENGE_RE.search(headers.get("www-authenticate", ""))
    return m.group(1) if m else None


def discover(server_url: str) -> Facts:
    """Discovery as the MCP authorization spec orders it. `Refused` names what is missing."""
    challenge = probe(server_url)
    prm = None
    for url in resource_metadata_urls(server_url, challenge):
        try:
            _s, _h, data = _send("GET", url, server_url, "the server's sign-in metadata")
        except _StatusRefused:
            continue
        prm = _json_object(data, "the server's sign-in metadata")
        break
    if prm is None:
        raise Refused(
            said("this server publishes no sign-in metadata", "errorsMcp.signIn.noMetadata")
        )
    resource = prm.get("resource")
    if not isinstance(resource, str) or not _same_resource(resource, server_url):
        raise Refused(
            said(
                "the server's sign-in metadata describes a different address",
                "errorsMcp.signIn.metadataOtherAddress",
            )
        )
    servers = prm.get("authorization_servers")
    if (
        not isinstance(servers, list)
        or not servers
        or not isinstance(servers[0], str)
        or len(servers[0]) > URL_MAX
    ):
        raise Refused(
            said(
                "the server's sign-in metadata names no authorization server",
                "errorsMcp.signIn.metadataNoAuthServer",
            )
        )
    issuer = servers[0]
    meta = None
    for url in issuer_metadata_urls(issuer):
        try:
            _s, _h, data = _send("GET", url, server_url, "the authorization server's metadata")
        except _StatusRefused:
            continue
        meta = _json_object(data, "the authorization server's metadata")
        break
    if meta is None:
        raise Refused(
            said(
                "the authorization server publishes no metadata", "errorsMcp.signIn.authNoMetadata"
            )
        )
    # RFC 8414 §3.3: the document's issuer is the identifier the URL was built from.
    if meta.get("issuer") != issuer:
        raise Refused(
            said(
                "the authorization server's metadata names a different issuer",
                "errorsMcp.signIn.authOtherIssuer",
            )
        )
    methods = meta.get("code_challenge_methods_supported")
    if not isinstance(methods, list) or "S256" not in methods:
        raise Refused(
            said(
                "this server's sign-in does not offer PKCE (S256), which is required",
                "errorsMcp.signIn.noPkce",
            )
        )
    grants = meta.get("grant_types_supported")
    if isinstance(grants, list) and "authorization_code" not in grants:
        raise Refused(
            said(
                "this server's sign-in does not offer the authorization-code flow",
                "errorsMcp.signIn.noCodeFlow",
            )
        )
    endpoints = {}
    for key in ("authorization_endpoint", "token_endpoint"):
        value = meta.get(key)
        if not isinstance(value, str) or len(value) > URL_MAX:
            raise Refused(
                said(
                    "the authorization server's metadata is incomplete",
                    "errorsMcp.signIn.authMetadataIncomplete",
                )
            )
        endpoints[key] = value
    registration = meta.get("registration_endpoint")
    if not isinstance(registration, str) or len(registration) > URL_MAX:
        raise Refused(
            said(
                brand.named(
                    "this server's sign-in needs a client registered by hand, which {product} does "
                    "not support yet"
                ),
                "errorsMcp.signIn.manualClient",
                product=brand.current().name,
            )
        )
    revocation = meta.get("revocation_endpoint")
    if not isinstance(revocation, str) or len(revocation) > URL_MAX:
        revocation = None
    scopes = prm.get("scopes_supported")
    scope = (
        " ".join(s for s in scopes if isinstance(s, str) and re.fullmatch(r"[\x21-\x7e]+", s))
        if isinstance(scopes, list)
        else ""
    )[:512]
    # The authorization endpoint is opened by the operator's browser, never by this process, so
    # it is held to https and a plain shape only.
    a = urlsplit(endpoints["authorization_endpoint"])
    from . import mcp_registry

    if (a.scheme != "https" and not mcp_registry._ALLOW_LOOPBACK_HTTP) or not a.hostname:
        raise Refused(
            said(
                "the authorization server's sign-in page must be an https address",
                "errorsMcp.signIn.pageNotHttps",
            )
        )
    if a.username is not None or a.fragment:
        raise Refused(
            said(
                "the authorization server's sign-in page is not a usable address",
                "errorsMcp.signIn.pageNotUsable",
            )
        )
    return Facts(
        resource=server_url,
        issuer=issuer,
        authorization_endpoint=endpoints["authorization_endpoint"],
        token_endpoint=endpoints["token_endpoint"],
        registration_endpoint=registration,
        revocation_endpoint=revocation,
        scope=scope,
    )


def register(facts: Facts, redirect_uri: str) -> str:
    """Register BattleLab as a public client (RFC 7591) with one redirect URI. Returns the
    client id."""
    _s, _h, data = _send(
        "POST",
        facts.registration_endpoint,
        facts.resource,
        "the authorization server's registration",
        body={
            "client_name": brand.current().name,
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        },
        accept_statuses=(200, 201),
    )
    doc = _json_object(data, "the authorization server's registration")
    client_id = doc.get("client_id")
    if not isinstance(client_id, str) or not client_id or len(client_id) > CLIENT_ID_MAX:
        raise Refused(
            said(
                "the authorization server's registration returned no client id",
                "errorsMcp.signIn.noClientId",
            )
        )
    if doc.get("client_secret"):
        raise Refused(
            said(
                brand.named(
                    "this server's sign-in registers clients with a secret, which {product} does "
                    "not "
                    "support yet"
                ),
                "errorsMcp.signIn.clientSecret",
                product=brand.current().name,
            )
        )
    return client_id


# ---- a pending sign-in --------------------------------------------------------------------------


@dataclass
class Pending:
    state: str
    server_id: str
    server_rev: int
    session: str
    verifier: str
    facts: Facts
    client_id: str
    redirect_uri: str
    #: `mcp_registry.grant_basis` as read when this sign-in STARTED (the server's sign-out
    #: generation, the grant holder's identity and revision). The callback's write must still
    #: find exactly that, so a sign-out or a newer sign-in in between makes this one write nothing.
    basis: tuple = ()
    created: float = field(default_factory=time.monotonic)


_pending: dict[str, Pending] = {}
_pending_lock = threading.Lock()


def redirect_uri(origin: str) -> str:
    """BattleLab's callback, built from the instance's configured public origin only."""
    o = urlsplit(origin or "")
    if o.scheme not in ("https", "http") or not o.netloc or o.path not in ("", "/"):
        raise Refused(
            said(
                brand.named(
                    "{product}'s public address is not set, so a sign-in cannot come back to it"
                ),
                "errorsMcp.signIn.noOrigin",
                product=brand.current().name,
            )
        )
    return f"{o.scheme}://{o.netloc}{CALLBACK_PATH}"


def begin(
    server_id: str,
    server_rev: int,
    server_url: str,
    session: str,
    origin: str,
    basis: tuple = (),
) -> str:
    """Discover, register and stage one sign-in. Returns the URL the operator's browser opens."""
    back = redirect_uri(origin)
    facts = discover(server_url)
    client_id = register(facts, back)
    verifier = secrets.token_urlsafe(64)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )
    state = secrets.token_urlsafe(32)
    now = time.monotonic()
    with _pending_lock:
        for key in [k for k, p in _pending.items() if now - p.created > PENDING_TTL_S]:
            del _pending[key]
        # One pending sign-in per server: a second start replaces the first.
        for key in [k for k, p in _pending.items() if p.server_id == server_id]:
            del _pending[key]
        if len(_pending) >= PENDING_MAX:
            raise Refused(
                said(
                    "too many sign-ins are waiting; finish or wait for one",
                    "errorsMcp.signIn.tooManyWaiting",
                )
            )
        _pending[state] = Pending(
            state=state,
            server_id=server_id,
            server_rev=server_rev,
            session=session,
            verifier=verifier,
            facts=facts,
            client_id=client_id,
            redirect_uri=back,
            basis=basis,
        )
    query = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": back,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "resource": facts.resource,
    }
    if facts.scope:
        query["scope"] = facts.scope
    sep = "&" if urlsplit(facts.authorization_endpoint).query else "?"
    return facts.authorization_endpoint + sep + urlencode(query)


def cancel_pending(server_id: str) -> None:
    """Forget every sign-in still waiting for ``server_id`` (a sign-out, or its removal)."""
    with _pending_lock:
        for key in [k for k, p in _pending.items() if p.server_id == server_id]:
            del _pending[key]


def take(state: object, session: str) -> Pending:
    """The pending sign-in ``state`` names, exactly once. A state that is unknown, expired, or was
    issued to another operator session is refused; a known one is consumed either way."""
    if not isinstance(state, str) or not _STATE_RE.fullmatch(state):
        raise Refused(
            said(
                brand.named("this sign-in is not one {product} started"),
                "errorsMcp.signIn.notOurs",
                product=brand.current().name,
            )
        )
    with _pending_lock:
        p = _pending.pop(state, None)
    if p is None or time.monotonic() - p.created > PENDING_TTL_S:
        raise Refused(
            said(
                "this sign-in expired or was already used; start it again",
                "errorsMcp.signIn.expired",
            )
        )
    if not secrets.compare_digest(p.session, session):
        raise Refused(
            said(
                "this sign-in was started in another browser session; start it again",
                "errorsMcp.signIn.otherBrowser",
            )
        )
    return p


def _token_reply(data: bytes) -> tuple[str, float, str | None]:
    doc = _json_object(data, "the authorization server")
    access = doc.get("access_token")
    kind = doc.get("token_type")
    if (
        not isinstance(access, str)
        or not access
        or len(access) > TOKEN_MAX
        or not isinstance(kind, str)
        or kind.lower() != "bearer"
        or re.search(r"[\x00-\x20\x7f]", access)
    ):
        raise Refused(
            said(
                "the authorization server did not hand out a bearer token",
                "errorsMcp.signIn.noBearer",
            )
        )
    expires = doc.get("expires_in")
    # A number in a sane range only: an arbitrary-precision integer must not overflow a float.
    lifetime = (
        float(expires)
        if isinstance(expires, int | float)
        and not isinstance(expires, bool)
        and 0 < expires <= 10**9
        else DEFAULT_EXPIRES_S
    )
    if lifetime < MIN_LIFETIME_S:
        raise Refused(
            said(
                brand.named(
                    "the authorization server hands out tokens that end too soon for {product} to "
                    "use"
                ),
                "errorsMcp.signIn.tokensTooShort",
                product=brand.current().name,
            )
        )
    refresh = doc.get("refresh_token")
    if refresh is not None and (
        not isinstance(refresh, str) or not refresh or len(refresh) > TOKEN_MAX
    ):
        raise Refused(
            said("the authorization server's reply is malformed", "errorsMcp.signIn.replyMalformed")
        )
    return access, time.time() + lifetime, refresh


def exchange(p: Pending, code: object) -> dict:
    """Redeem the authorization code. Returns the new grant document; its access token is cached."""
    if not isinstance(code, str) or not code or len(code) > TOKEN_MAX:
        raise Refused(said("the sign-in came back without a code", "errorsMcp.signIn.noCode"))
    form = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": p.redirect_uri,
        "client_id": p.client_id,
        "code_verifier": p.verifier,
        "resource": p.facts.resource,
    }
    try:
        _s, _h, data = _send(
            "POST",
            p.facts.token_endpoint,
            p.facts.resource,
            "the authorization server",
            form=form,
            timeout=EXCHANGE_TIMEOUT_S,
        )
    except _StatusRefused:
        raise Refused(
            said("the authorization server refused the sign-in", "errorsMcp.signIn.signInRefused")
        ) from None
    access, expires_at, refresh = _token_reply(data)
    if refresh is None:
        raise Refused(
            said(
                brand.named(
                    "the authorization server handed out no renewable sign-in, which {product} "
                    "needs"
                ),
                "errorsMcp.signIn.notRenewable",
                product=brand.current().name,
            )
        )
    grant = {
        "v": GRANT_VERSION,
        "grant_id": secrets.token_hex(16),
        "refresh_token": refresh,
        "client_id": p.client_id,
        "issuer": p.facts.issuer,
        "token_endpoint": p.facts.token_endpoint,
        "revocation_endpoint": p.facts.revocation_endpoint,
        "resource": p.facts.resource,
        "scope": p.facts.scope,
        "signed_in_at": time.time(),
    }
    put_token(grant["grant_id"], access, expires_at)
    return grant


# ---- the grant document -------------------------------------------------------------------------

_GRANT_ID_RE = re.compile(r"^[0-9a-f]{32}$")


def dump_grant(grant: dict) -> bytes:
    return json.dumps(grant, sort_keys=True, separators=(",", ":")).encode()


def parse_grant(data: bytes | None) -> dict | None:
    """The grant document, or None when the bytes are not one (the setting then counts as
    missing). Every field is type-checked: the store's content is not trusted for its shape."""
    if not data or len(data) > BODY_MAX:
        return None
    try:
        doc = json.loads(data)
    except ValueError:
        return None
    if not isinstance(doc, dict) or doc.get("v") != GRANT_VERSION:
        return None
    gid = doc.get("grant_id")
    if not isinstance(gid, str) or not _GRANT_ID_RE.fullmatch(gid):
        return None
    for key in ("refresh_token", "client_id", "issuer", "token_endpoint", "resource"):
        if not isinstance(doc.get(key), str) or not doc[key]:
            return None
    if doc.get("revocation_endpoint") is not None and not isinstance(
        doc["revocation_endpoint"], str
    ):
        return None
    if not isinstance(doc.get("scope", ""), str):
        return None
    at = doc.get("signed_in_at")
    if not isinstance(at, int | float) or isinstance(at, bool):
        return None
    return doc


# ---- access tokens: the cache and single-flight renewal -----------------------------------------

_tokens: dict[str, tuple[str, float, float]] = {}
_refused: dict[str, float] = {}
_state_lock = threading.Lock()


def put_token(grant_id: str, access: str, expires_at: float) -> None:
    """Hold a fresh token. Its renewal margin comes from its OWN lifetime: `EXPIRY_MARGIN_S`, but
    never more than half of what it has left now, so a provider with short-lived tokens gets a
    usable window instead of a token that reads as expired the moment it arrives."""
    margin = min(EXPIRY_MARGIN_S, max(0.0, expires_at - time.time()) / 2)
    with _state_lock:
        _tokens[grant_id] = (access, expires_at, margin)
        _refused.pop(grant_id, None)


def cached_token(grant_id: str, *, now: float | None = None) -> tuple[str, float] | None:
    """A token for ``grant_id`` that is not about to end, or None."""
    now = time.time() if now is None else now
    with _state_lock:
        held = _tokens.get(grant_id)
        if held is None:
            return None
        if held[1] - now <= held[2]:
            return None
        return held[0], held[1]


def renew_at(grant_id: str) -> float | None:
    """When the held token should be replaced (its end minus its margin), or None."""
    with _state_lock:
        held = _tokens.get(grant_id)
    return held[1] - held[2] if held else None


def purge(grant_id: str) -> None:
    """Forget everything held for a grant: after a sign-out, a new sign-in, or a ``401``."""
    with _state_lock:
        _tokens.pop(grant_id, None)
        _refused.pop(grant_id, None)


def drop_token(grant_id: str) -> None:
    """Forget the access token only (the server answered ``401`` with it): the next delivery
    renews. What the provider said about the grant is kept."""
    with _state_lock:
        _tokens.pop(grant_id, None)


def held_tokens(grant_id: str) -> list[str]:
    """The access token held for a grant, for a check's withholding inventory."""
    with _state_lock:
        held = _tokens.get(grant_id)
    return [held[0]] if held else []


def refused_at(grant_id: str) -> float | None:
    """When the provider last refused this grant's renewal (this process's memory), or None."""
    with _state_lock:
        return _refused.get(grant_id)


class _Flight:
    def __init__(self) -> None:
        self.done = threading.Event()
        self.result: tuple[str, float] | None = None
        self.error: Refused | None = None


_flights: dict[str, _Flight] = {}
_flights_lock = threading.Lock()


def renew(grant: dict, commit: Callable[[dict], bool]) -> tuple[str, float]:
    """A current access token for ``grant``: the cached one, or one renewal shared by every caller
    for this grant id. Call it with NO fence held.

    ``commit(new_grant)`` stores a rotated refresh token and returns False when the stored grant
    is no longer the one this renewal read (a sign-out or a newer sign-in): the renewal then
    writes nothing, caches nothing and is `Refused`. Every caller waits at most `RENEW_WAIT_S`."""
    gid = grant["grant_id"]
    held = cached_token(gid)
    if held is not None:
        return held
    with _flights_lock:
        flight = _flights.get(gid)
        if flight is None:
            flight = _flights[gid] = _Flight()
            threading.Thread(
                target=_run_renewal, args=(dict(grant), commit, flight), daemon=True
            ).start()
    if not flight.done.wait(RENEW_WAIT_S):
        raise RenewUnavailable(
            said(
                "the sign-in could not be renewed in time; try again",
                "errorsMcp.signIn.renewTimeout",
            )
        )
    if flight.error is not None:
        raise flight.error
    assert flight.result is not None
    return flight.result


def _run_renewal(grant: dict, commit: Callable[[dict], bool], flight: _Flight) -> None:
    gid = grant["grant_id"]
    try:
        if _before_renew is not None:
            _before_renew(gid)
        form = {
            "grant_type": "refresh_token",
            "refresh_token": grant["refresh_token"],
            "client_id": grant["client_id"],
            "resource": grant["resource"],
        }
        try:
            _s, _h, data = _send(
                "POST",
                grant["token_endpoint"],
                grant["resource"],
                "the authorization server",
                form=form,
            )
        except _StatusRefused as e:
            if e.status in (400, 401) and _is_invalid_grant(e.body):
                with _state_lock:
                    _tokens.pop(gid, None)
                    _refused[gid] = time.time()
                raise NeedsSignIn(
                    said(
                        "the provider refused the renewal; sign in again",
                        "errorsMcp.signIn.renewalRefusedSignIn",
                    )
                ) from None
            raise RenewUnavailable(
                said(
                    "the authorization server refused the renewal",
                    "errorsMcp.signIn.renewalRefused",
                )
            ) from None
        access, expires_at, refresh = _token_reply(data)
        if refresh is not None and refresh != grant["refresh_token"]:
            if not commit({**grant, "refresh_token": refresh}):
                raise Refused(
                    said(
                        "the sign-in changed while it was being renewed",
                        "errorsMcp.signIn.changedWhileRenewing",
                    )
                )
        elif not commit(grant):
            raise Refused(
                said(
                    "the sign-in changed while it was being renewed",
                    "errorsMcp.signIn.changedWhileRenewing",
                )
            )
        put_token(gid, access, expires_at)
        flight.result = (access, expires_at)
    except Refused as e:
        flight.error = e
    except Exception:  # noqa: BLE001 - a renewal never takes its callers down
        log.warning("mcp sign-in: a renewal failed", exc_info=True)
        flight.error = RenewUnavailable("the sign-in could not be renewed")
    finally:
        with _flights_lock:
            if _flights.get(gid) is flight:
                del _flights[gid]
        flight.done.set()


def _is_invalid_grant(body: bytes) -> bool:
    try:
        doc = json.loads(body)
    except ValueError:
        return False
    return isinstance(doc, dict) and doc.get("error") == "invalid_grant"


def revoke(grant: dict, *, timeout: float = 5.0) -> bool:
    """Best-effort revocation at the provider (RFC 7009). False when it has no revocation
    endpoint, refused, or did not answer in time: a sign-out completes locally regardless."""
    endpoint = grant.get("revocation_endpoint")
    if not endpoint:
        return False
    try:
        _send(
            "POST",
            endpoint,
            grant["resource"],
            "the authorization server",
            form={
                "token": grant["refresh_token"],
                "token_type_hint": "refresh_token",
                "client_id": grant["client_id"],
            },
            timeout=timeout,
        )
    except Refused:
        return False
    return True
