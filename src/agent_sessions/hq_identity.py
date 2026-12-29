"""A request identity for an HQ turn nobody's browser request carries (#2739).

A turn asked from the Commander's messenger (``hq_inbound``) has no login request behind it, yet
HQ's tools reach this app's own routes through ``asgi_call`` as the operator. :func:`mint` makes
that identity for ONE turn: a signed admin session with a fresh CSRF token, held by the turn in
memory and dropped with it; never stored, never logged, never sent anywhere (``asgi_call`` hands
it to this app's own ASGI callable, whose routes keep every guard of their own).

:func:`fingerprint` is what a consent is bound to: an HMAC of the live password hash under the
app secret, so a password change ends every consent given before it. Never the hash itself.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from urllib.parse import urlsplit

_AUTH: dict = {"cfg": None, "password": None}


def bind(cfg, password: dict | None = None) -> None:
    """The app's auth config (``auth.AuthConfig``) and the LIVE password holder (``main``'s
    ``_pw``, ``{"hash": …}``, which the password route updates), bound once at startup."""
    _AUTH["cfg"] = cfg
    _AUTH["password"] = password


def bound() -> bool:
    return _AUTH["cfg"] is not None


def mint():
    """An ``asgi_call.Operator`` for one turn, or None when the app's auth is not bound."""
    from . import asgi_call, auth

    cfg = _AUTH["cfg"]
    if cfg is None:
        return None
    csrf = secrets.token_urlsafe(32)
    token = auth._serializer(cfg).dumps({"uid": cfg.username, "csrf": csrf})
    origin = urlsplit(cfg.origin)
    host = origin.netloc or "localhost"
    port = origin.port or (443 if origin.scheme == "https" else 80)
    return asgi_call.Operator(
        headers=(
            (b"cookie", f"{auth._SESSION_COOKIE}={token}".encode("latin-1")),
            (b"x-csrf-token", csrf.encode("latin-1")),
            (b"origin", cfg.origin.encode("latin-1")),
            (b"host", host.encode("latin-1")),
        ),
        scheme=origin.scheme or "https",
        server=(origin.hostname or "localhost", port),
        client=("127.0.0.1", 0),
    )


def fingerprint(purpose: str) -> str:
    """An HMAC of the live password hash under the app secret, for ``purpose``; "" when the auth
    is not bound or the hash can't be read (no consent is then valid). Read each time from the
    live holder, so a change made by the password route counts at once."""
    cfg, holder = _AUTH["cfg"], _AUTH["password"]
    if cfg is None:
        return ""
    current = holder.get("hash") if isinstance(holder, dict) else cfg.password_hash
    if not isinstance(current, str):
        return ""
    key = cfg.secret_key.encode("utf-8")
    mac = hmac.new(key, f"{purpose}:".encode() + current.encode("utf-8"), hashlib.sha256)
    return mac.hexdigest()[:32]
