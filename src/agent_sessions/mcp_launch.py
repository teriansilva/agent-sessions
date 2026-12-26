"""The launcher every project MCP server starts through (#2163): ``python -I -m
agent_sessions.mcp_launch <server-id>``.

An agent CLI starts this as one of its MCP servers. Its argv and env hold only the server id and
the launch's secrets capability PATHS (`agent_tools.project_server`) — never a setting value. It
asks the secrets broker (op ``mcp``) for the server's resolved settings, which arrive as a private
0600 file on RAM-backed storage; it reads and removes that file, then:

- **stdio** (an installed package): ``exec``s the server with the resolved environment added to a
  whitelisted base (``PATH``, ``HOME``, ``LANG``). The capability paths are NOT passed on: the
  third-party process never holds this launch's broker token.
- **http** (a remote server): relays newline-delimited JSON-RPC on stdio to the server's
  streamable-HTTP endpoint, adding the configured headers. TLS verification is always on, a
  redirect is refused (the URL is fixed at registration), and nothing the server sends back is
  logged here.

A refusal exits 1 with one line on stderr the CLI shows (*"nextcloud: credentials unavailable for
this project"*); the agent's launch itself is never failed for it. Shell-free: literal argv only.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import sys
import threading
import time

ID_RE = re.compile(r"^[0-9a-f]{16}$")
SERVER_ENV = "BATTLELAB_MCP_SERVER"
PROTOCOL_VERSION = "2025-06-18"
#: The largest JSON-RPC message relayed either way (a tool result can be large; never unbounded).
MESSAGE_MAX = 16 * 1024 * 1024
SETTINGS_MAX = 256 * 1024

#: Why a server did not start, in words (the broker's codes never carry more).
REASONS = {
    "credentials_missing": "credentials unavailable for this project",
    "check_required": "it needs a passing check for this project's settings",
    "not_enabled": "it is not enabled for this project",
    "server_disabled": "it is disabled in the Library",
    "server_unknown": "it was removed from the Library",
    "server_changed": "it changed while it was being checked",
    "not_installed": "it is not installed",
    "no_project": "this session has no project",
    "project_changed": "this session moved to another project",
    "launch_ended": "this session's launch ended",
    "sign_in_required": "it needs a new sign-in in the Library (the provider refused the renewal)",
    "sign_in_unavailable": "its sign-in could not be renewed just now",
}


class Refused(Exception):
    """``code`` is the broker's refusal code, or "" when the broker itself could not be asked."""

    def __init__(self, message: str, code: str = "") -> None:
        super().__init__(message)
        self.code = code


#: Refusals that say nothing about PERMISSION: the broker or the provider could not be asked just
#: now. Every other refusal withdraws the server from this launch for good (#2472).
TRANSIENT = frozenset(
    {
        "",
        "sign_in_unavailable",
        "store_unavailable",
        "audit_unavailable",
        "storage_unavailable",
        "launch_unconfirmed",
    }
)


def _fail(name: str, reason: str) -> int:
    sys.stderr.write(f"{name}: {reason}\n")
    sys.stderr.flush()
    return 1


def fetch_settings(server_id: str, env: dict[str, str]) -> dict:
    """The resolved settings for ``server_id`` from the broker; the private copy is removed once
    read. Raises `Refused` with words."""
    from . import secrets_mcp

    try:
        reply = secrets_mcp.request("mcp", server_id, env=env)
    except secrets_mcp.Unavailable:
        raise Refused(f"{secrets_mcp.PRODUCT}'s secrets broker is not answering", "") from None
    if not reply.get("ok"):
        code = str(reply.get("error") or "")
        raise Refused(REASONS.get(code, f"refused ({code or 'unknown'})"), code or "refused")
    path = reply.get("path")
    if not isinstance(path, str) or not path.startswith("/"):
        raise Refused("the broker's reply was malformed")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            data = os.read(fd, SETTINGS_MAX + 1)
        finally:
            os.close(fd)
    except OSError:
        raise Refused("the settings copy could not be read") from None
    with contextlib.suppress(OSError):
        os.unlink(path)  # read once; the broker's reconcile accounts for the empty directory
    if len(data) > SETTINGS_MAX:
        raise Refused("the settings copy is too large")
    try:
        settings = json.loads(data)
    except ValueError:
        raise Refused("the settings copy is malformed") from None
    if not isinstance(settings, dict) or settings.get("transport") not in ("stdio", "http"):
        raise Refused("the settings copy is malformed")
    return settings


def _base_env() -> dict[str, str]:
    env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
    env.setdefault("PATH", "/usr/local/bin:/usr/bin:/bin")
    return env


def exec_stdio(settings: dict) -> None:
    command = settings.get("command")
    args = settings.get("args") or []
    extra = settings.get("env") or {}
    if not isinstance(command, str) or not command.startswith("/"):
        raise Refused("it has no installed command")
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        raise Refused("the settings copy is malformed")
    if not isinstance(extra, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in extra.items()
    ):
        raise Refused("the settings copy is malformed")
    os.execve(command, [command, *args], {**_base_env(), **extra})  # noqa: S606 - literal argv


# ---- the HTTP relay ----------------------------------------------------------------------------


class Relay:
    """stdio ↔ MCP streamable HTTP for one server. Requests run concurrently (a long tool call
    never blocks a listing); ``initialize`` runs first and alone, because it sets the session."""

    def __init__(
        self,
        url: str,
        headers: dict[str, str],
        out=None,
        *,
        expires_at: float | None = None,
        renew_at: float | None = None,
        refetch=None,
    ) -> None:
        import httpx

        self.url = url
        self.headers = dict(headers)
        #: A signed-in server (#2472): when the delivered token ends, and how to ask the broker
        #: for the settings again. The relay never talks to a token endpoint itself.
        self.expires_at = expires_at
        #: When to ask for the next token: the broker's own margin for this token's lifetime.
        self.renew_at = renew_at if renew_at is not None else expires_at
        self.refetch = refetch
        #: Set once the broker WITHDREW this server from the launch (signed out, disabled, the
        #: project changed, …): the words to answer every later request with. Nothing is sent
        #: after that, and the token is dropped from this process.
        self.withdrawn: str | None = None
        self._auth_lock = threading.Lock()
        self.session_id: str | None = None
        self.protocol: str | None = None
        self.out = out if out is not None else sys.stdout.buffer
        self._out_lock = threading.Lock()
        self.client = httpx.Client(
            timeout=httpx.Timeout(30.0, read=600.0),
            follow_redirects=False,
            verify=True,
            trust_env=False,
        )

    def write(self, message: object) -> None:
        line = json.dumps(message, separators=(",", ":")).encode() + b"\n"
        with self._out_lock:
            self.out.write(line)
            self.out.flush()

    def _error(self, msg: dict, text: str) -> None:
        if "id" in msg and msg.get("id") is not None:
            self.write(
                {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32000, "message": text}}
            )

    def _renew(self, sent: dict[str, str] | None = None) -> str | None:
        """Ask the broker for the settings again and take its headers. ``sent`` is what a request
        that just got ``401`` carried: when another request already replaced those, nothing is
        asked. Returns None when the headers to use are (now) different, else the words to
        answer with."""
        with self._auth_lock:
            if self.withdrawn is not None:
                return self.withdrawn
            if sent is not None and sent != self.headers:
                return None
            try:
                settings = self.refetch()
            except Refused as e:
                if e.code not in TRANSIENT:
                    # An answer about permission, not about reachability: retire the credential
                    # here, so no request of this session carries it again.
                    self.withdrawn = str(e)
                    self.headers = {
                        k: v for k, v in self.headers.items() if k.lower() != "authorization"
                    }
                    self.expires_at = self.renew_at = None
                return str(e)
            headers = settings.get("headers")
            if not isinstance(headers, dict):
                return "the settings copy is malformed"
            new = {str(k): str(v) for k, v in headers.items()}
            changed = new != self.headers
            self.headers = new
            exp, renew = settings.get("expires_at"), settings.get("renew_at")
            self.expires_at = float(exp) if isinstance(exp, int | float) else None
            self.renew_at = float(renew) if isinstance(renew, int | float) else self.expires_at
            if sent is not None and not changed:
                return "the server refused this sign-in (HTTP 401)"
            return None

    def _fresh(self) -> str | None:
        """Before a request: replace a token that is about to end. Returns the words to answer
        with INSTEAD of sending, or None to go on.

        A refusal is an answer. When the broker withdrew the server (any refusal that is not
        `TRANSIENT`) nothing is sent, now or later. When it merely could not renew just now, the
        token in hand is used only while it has not ended; after that the request is refused too,
        never sent with a token known to be over."""
        if self.withdrawn is not None:
            return self.withdrawn
        if self.refetch is None or self.renew_at is None or time.time() < self.renew_at:
            return None
        words = self._renew()
        if words is None:
            return None
        if self.withdrawn is not None:
            return self.withdrawn
        if self.expires_at is not None and time.time() < self.expires_at:
            return None  # could not be renewed just now; the token in hand is still good
        return words

    def _headers(self) -> dict[str, str]:
        h = {
            **self.headers,
            "Accept": "application/json, text/event-stream",
            "Content-Type": "application/json",
        }
        if self.session_id:
            h["Mcp-Session-Id"] = self.session_id
        if self.protocol:
            h["MCP-Protocol-Version"] = self.protocol
        return h

    def _deliver(self, message: object, initialize: bool) -> None:
        for m in message if isinstance(message, list) else [message]:
            if (
                initialize
                and isinstance(m, dict)
                and isinstance(m.get("result"), dict)
                and isinstance(m["result"].get("protocolVersion"), str)
            ):
                self.protocol = m["result"]["protocolVersion"][:32]
            self.write(m)

    def _post(self, msg: dict, body: bytes) -> None:
        # A signed-in server answers 401 BEFORE it processes anything, so the one retry with a
        # renewed token never repeats an effect.
        if self._post_once(msg, body, retry=self.refetch is not None):
            self._post_once(msg, body, retry=False)

    def _post_once(self, msg: dict, body: bytes, *, retry: bool) -> bool:
        """One request. True when it got ``401`` and a renewed token is ready for one retry."""
        import httpx

        initialize = msg.get("method") == "initialize"
        host = httpx.URL(self.url).host
        words = self._fresh()
        if words is not None:
            self._error(msg, words)
            return False
        sent = dict(self.headers)
        try:
            with self.client.stream("POST", self.url, content=body, headers=self._headers()) as r:
                if 300 <= r.status_code < 400:
                    self._error(msg, f"{host} answered with a redirect, which is refused")
                    return False
                if r.status_code == 401 and retry:
                    words = self._renew(sent)
                    if words is None:
                        return True
                    self._error(msg, words)
                    return False
                if initialize and r.headers.get("mcp-session-id"):
                    self.session_id = r.headers["mcp-session-id"][:256]
                if r.status_code == 202:
                    return False
                if r.status_code >= 400:
                    self._error(msg, f"HTTP {r.status_code} from {host}")
                    return False
                ctype = r.headers.get("content-type", "").split(";")[0].strip().lower()
                if ctype == "text/event-stream":
                    self._sse(r, initialize)
                    return False
                data = b""
                for chunk in r.iter_bytes():
                    data += chunk
                    if len(data) > MESSAGE_MAX:
                        self._error(msg, f"the reply from {host} is too large")
                        return False
                if not data.strip():
                    return False
                try:
                    self._deliver(json.loads(data), initialize)
                except ValueError:
                    self._error(msg, f"{host} sent a reply that is not JSON")
        except httpx.HTTPError as e:
            self._error(msg, f"{host} could not be reached ({type(e).__name__})")
        return False

    def _sse(self, r, initialize: bool) -> None:
        data: list[str] = []
        size = 0
        for line in r.iter_lines():
            if line == "":
                if data:
                    with contextlib.suppress(ValueError):
                        self._deliver(json.loads("\n".join(data)), initialize)
                data, size = [], 0
                continue
            if line.startswith("data:"):
                piece = line[5:].lstrip(" ")
                size += len(piece)
                if size > MESSAGE_MAX:
                    data, size = [], 0
                    continue
                data.append(piece)
        if data:
            with contextlib.suppress(ValueError):
                self._deliver(json.loads("\n".join(data)), initialize)

    def _end_session(self) -> None:
        if not self.session_id:
            return
        with contextlib.suppress(Exception):
            self.client.delete(self.url, headers=self._headers())

    def handle_line(self, line: bytes, threads: list[threading.Thread]) -> None:
        if not line.strip():
            return
        if len(line) > MESSAGE_MAX:
            return
        try:
            msg = json.loads(line)
        except ValueError:
            self.write(
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}
            )
            return
        if not isinstance(msg, dict):
            return
        if msg.get("method") == "initialize":
            self._post(msg, line)
            return
        t = threading.Thread(target=self._post, args=(msg, line), daemon=True)
        t.start()
        threads.append(t)

    def run(self, stdin=None) -> int:
        stdin = stdin if stdin is not None else sys.stdin.buffer
        threads: list[threading.Thread] = []
        try:
            for line in stdin:
                self.handle_line(line, threads)
                threads[:] = [t for t in threads if t.is_alive()]
        finally:
            for t in threads:
                t.join(timeout=5)
            self._end_session()
            self.client.close()
        return 0


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1 or not ID_RE.fullmatch(argv[0]) or os.environ.get(SERVER_ENV) != argv[0]:
        return _fail("mcp-launch", "usage: python -I -m agent_sessions.mcp_launch <server-id>")
    server_id = argv[0]
    try:
        settings = fetch_settings(server_id, dict(os.environ))
    except Refused as e:
        return _fail(f"MCP server {server_id}", str(e))
    name = str(settings.get("name") or server_id)[:32]
    try:
        if settings["transport"] == "stdio":
            exec_stdio(settings)  # does not return
            return 1
        url, headers = settings.get("url"), settings.get("headers") or {}
        if not isinstance(url, str) or not isinstance(headers, dict):
            raise Refused("the settings copy is malformed")
        expires_at, renew_at = settings.get("expires_at"), settings.get("renew_at")
        signed_in = isinstance(expires_at, int | float)
        return Relay(
            url,
            {str(k): str(v) for k, v in headers.items()},
            expires_at=float(expires_at) if signed_in else None,
            renew_at=float(renew_at) if signed_in and isinstance(renew_at, int | float) else None,
            refetch=(lambda: fetch_settings(server_id, dict(os.environ))) if signed_in else None,
        ).run()
    except Refused as e:
        return _fail(name, str(e))
    except OSError as e:
        return _fail(name, f"could not be started ({e.strerror or type(e).__name__})")


if __name__ == "__main__":
    sys.exit(main())
