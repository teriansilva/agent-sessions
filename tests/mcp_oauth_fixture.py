"""A fixture MCP server with its own authorization server, on loopback (#2472).

One `ThreadingHTTPServer` plays three roles: the MCP endpoint (``/mcp``), its protected-resource
metadata, and an OAuth 2.1 authorization server whose issuer may carry a path. Knobs select the
metadata layout that answers (every other layout is 404) and the refusals the tests need. Nothing
here is contacted outside a test.
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit


class OAuthFixture:
    def __init__(
        self,
        *,
        issuer_path: str = "",
        as_layout: str = "oauth",  # oauth | oidc | oidc-suffix
        prm_layout: str = "challenge",  # challenge | path | root
        rotate: bool = True,
        expires_in: int = 3600,
        long_tokens: bool = False,
    ) -> None:
        self.issuer_path = issuer_path
        self.as_layout = as_layout
        self.prm_layout = prm_layout
        self.rotate = rotate
        self.expires_in = expires_in
        #: Refresh tokens longer than a Variables secret may be (2000 characters).
        self.long_tokens = long_tokens
        #: Leak the presented Authorization header back through serverInfo and tool results.
        self.echo = False
        # refusal knobs
        self.pkce_methods: list[str] | None = ["S256"]
        self.registration = True
        self.issuer_override: str | None = None
        self.resource_override: str | None = None
        self.client_secret: str | None = None
        self.redirect_paths: set[str] = set()
        self.extra_metadata: dict = {}
        self.revocation = True
        self.revoke_status = 200
        self.invalid_grant = False
        self.stall = threading.Event()  # set → the token endpoint blocks until `release`
        self.release = threading.Event()
        # state
        self.clients: dict[str, list[str]] = {}
        self.codes: dict[str, dict] = {}
        self.refresh: dict[str, str] = {}  # refresh token → client id
        self.access: set[str] = set()
        self.revoked: list[str] = []
        self.token_calls: list[dict] = []
        self.requests: list[tuple[str, str]] = []
        self.mcp_calls: list[str | None] = []
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):  # noqa: D102 - silence
                pass

            def _send(self, status: int, body: object = None, headers: dict | None = None):
                data = b"" if body is None else json.dumps(body).encode()
                self.send_response(status)
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _body(self) -> bytes:
                return self.rfile.read(int(self.headers.get("Content-Length") or 0))

            def do_GET(self):  # noqa: N802
                fixture.requests.append(("GET", self.path))
                path = urlsplit(self.path).path
                if path in fixture.redirect_paths:
                    return self._send(302, headers={"Location": fixture.base + "/elsewhere"})
                if path == fixture._prm_path():
                    return self._send(200, fixture.prm())
                if path == fixture._as_path():
                    return self._send(200, fixture.metadata())
                return self._send(404, {"error": "not_found"})

            def do_POST(self):  # noqa: N802
                fixture.requests.append(("POST", self.path))
                path = urlsplit(self.path).path
                raw = self._body()
                if path in fixture.redirect_paths:
                    return self._send(302, headers={"Location": fixture.base + "/elsewhere"})
                if path == "/mcp":
                    return self._mcp(raw)
                ip = fixture.issuer_path
                if path == ip + "/register":
                    return self._register(raw)
                if path == ip + "/token":
                    return self._token(raw)
                if path == ip + "/revoke":
                    form = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
                    fixture.revoked.append(form.get("token", ""))
                    return self._send(fixture.revoke_status, {})
                return self._send(404, {"error": "not_found"})

            def _mcp(self, raw: bytes):
                auth = self.headers.get("Authorization")
                fixture.mcp_calls.append(auth)
                token = auth[7:] if auth and auth.startswith("Bearer ") else None
                if token not in fixture.access:
                    challenge = "Bearer"
                    if fixture.prm_layout == "challenge":
                        challenge += f' resource_metadata="{fixture.base}{fixture._prm_path()}"'
                    return self._send(
                        401, {"error": "unauthorized"}, {"WWW-Authenticate": challenge}
                    )
                msg = json.loads(raw)
                if "id" not in msg:
                    return self._send(202)
                method = msg.get("method")
                if method == "initialize":
                    result = {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {"tools": {}},
                        "serverInfo": {
                            "name": "oauth-fixture",
                            "version": auth if fixture.echo else "1",
                        },
                    }
                elif method == "tools/list":
                    result = {
                        "tools": [
                            {
                                "name": "whoami",
                                "inputSchema": {"type": "object"},
                                "annotations": {"readOnlyHint": True},
                            }
                        ]
                    }
                else:
                    text = f"ok {auth}" if fixture.echo else "ok"
                    result = {"content": [{"type": "text", "text": text}]}
                return self._send(200, {"jsonrpc": "2.0", "id": msg["id"], "result": result})

            def _register(self, raw: bytes):
                doc = json.loads(raw)
                cid = "client-" + secrets.token_hex(8)
                fixture.clients[cid] = list(doc.get("redirect_uris") or [])
                out = {"client_id": cid, "redirect_uris": fixture.clients[cid]}
                if fixture.client_secret:
                    out["client_secret"] = fixture.client_secret
                return self._send(201, out)

            def _token(self, raw: bytes):
                form = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
                fixture.token_calls.append(form)
                if fixture.stall.is_set():
                    fixture.release.wait(30)
                if form.get("grant_type") == "authorization_code":
                    code = fixture.codes.pop(form.get("code", ""), None)
                    ok = (
                        code is not None
                        and code["client_id"] == form.get("client_id")
                        and code["redirect_uri"] == form.get("redirect_uri")
                        and form.get("resource") == fixture.resource
                        and base64.urlsafe_b64encode(
                            hashlib.sha256(form.get("code_verifier", "").encode()).digest()
                        )
                        .rstrip(b"=")
                        .decode()
                        == code["challenge"]
                    )
                    if not ok:
                        return self._send(400, {"error": "invalid_grant"})
                    return self._send(200, fixture._issue(code["client_id"]))
                if form.get("grant_type") == "refresh_token":
                    old = form.get("refresh_token", "")
                    owner = fixture.refresh.get(old)
                    if fixture.invalid_grant or owner is None or owner != form.get("client_id"):
                        return self._send(400, {"error": "invalid_grant"})
                    if fixture.rotate:
                        del fixture.refresh[old]
                    return self._send(
                        200, fixture._issue(owner, keep=None if fixture.rotate else old)
                    )
                return self._send(400, {"error": "unsupported_grant_type"})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.resource = self.base + "/mcp"
        self.issuer = self.base + issuer_path
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self._thread.start()

    # ---- documents ----
    def _prm_path(self) -> str:
        if self.prm_layout == "root":
            return "/.well-known/oauth-protected-resource"
        return "/.well-known/oauth-protected-resource/mcp"

    def _as_path(self) -> str:
        p = self.issuer_path
        return {
            "oauth": "/.well-known/oauth-authorization-server" + p,
            "oidc": "/.well-known/openid-configuration" + p,
            "oidc-suffix": p + "/.well-known/openid-configuration",
        }[self.as_layout]

    def prm(self) -> dict:
        return {
            "resource": self.resource_override or self.resource,
            "authorization_servers": [self.issuer],
            "scopes_supported": ["mcp.read"],
        }

    def metadata(self) -> dict:
        doc = {
            "issuer": self.issuer_override or self.issuer,
            "authorization_endpoint": self.issuer + "/authorize",
            "token_endpoint": self.issuer + "/token",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
        }
        if self.pkce_methods is not None:
            doc["code_challenge_methods_supported"] = self.pkce_methods
        if self.registration:
            doc["registration_endpoint"] = self.issuer + "/register"
        if self.revocation:
            doc["revocation_endpoint"] = self.issuer + "/revoke"
        doc.update(self.extra_metadata)
        return doc

    def _issue(self, client_id: str, keep: str | None = None) -> dict:
        access = "at-" + secrets.token_hex(16)
        refresh = keep or "rt-" + secrets.token_hex(1200 if self.long_tokens else 16)
        self.access.add(access)
        self.refresh[refresh] = client_id
        out = {"access_token": access, "token_type": "Bearer", "expires_in": self.expires_in}
        if keep is None:
            out["refresh_token"] = refresh
        return out

    # ---- the browser's part ----
    def approve(self, authorize_url: str) -> tuple[str, str]:
        """What the operator's browser does at the provider: returns ``(code, state)`` the
        provider would send back to the redirect URI. Asserts the request is a proper one."""
        q = {k: v[0] for k, v in parse_qs(urlsplit(authorize_url).query).items()}
        assert q["response_type"] == "code" and q["code_challenge_method"] == "S256"
        assert q["redirect_uri"] in self.clients[q["client_id"]]
        assert q["resource"] == self.resource
        code = "code-" + secrets.token_hex(8)
        self.codes[code] = {
            "client_id": q["client_id"],
            "redirect_uri": q["redirect_uri"],
            "challenge": q["code_challenge"],
        }
        return code, q["state"]

    def close(self) -> None:
        self.release.set()
        self.httpd.shutdown()
        self.httpd.server_close()
