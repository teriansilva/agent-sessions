"""Agent-side reverse proxy: bridge each mux stream to the box's local app (#579 P2).

Decision 3a: the browser runs the real BattleLab SPA (served from our origin) and
routes only its private dynamic traffic — `/api` requests and the terminal `/ws` —
over the blind relay. On the agent side, each such request/socket is one mux stream
(P1); this module proxies it to the box's **own** local app.

Security — the target is FIXED (`127.0.0.1:<app-port>` from the agent's config),
never taken from the browser's request. The per-stream open-info carries only a
method/path/headers, and the path is validated to be a plain absolute path, so this
can never become a generic encrypted tunnel to arbitrary loopback services.

Auth — `AUTH_MODE=none` still mints a session cookie and enforces CSRF + Origin on
state-changing routes, so we pass the browser's `Cookie` + `X-CSRF-Token` through
unchanged and rewrite `Origin`/`Referer` to the app's own origin for the loopback hop.

Per-stream sub-protocol (over one mux stream):
  HTTP  open-info ``{"k":"http","method","path","headers"}``; the browser's DATA is
        the request body, its END closes it. The agent replies with
        ``u32 meta_len | meta_json | body…`` then END, where
        ``meta_json = {"status": int, "headers": [[k, v], …]}``.
  WS    open-info ``{"k":"ws","path","headers"}`` (headers carry Cookie/CSRF for the
        upgrade); each message is length-framed as
        ``type(u8) · len(u32) · payload`` (type 0 = text, 1 = binary), in both
        directions. The mux stream is a *byte* stream — DATA frames coalesce and
        fragment — so messages MUST be length-delimited, not read-boundary-delimited.
        On teardown the agent may send one **close frame** (type 2, agent→browser only:
        ``u16 code + utf8 reason``) carrying the app WebSocket's deliberate close code so
        the browser adapter can surface ``/ws/term`` rejects (4401/4403/4404/4500) instead
        of a generic close; a browser-initiated close just gets EOF (clean 1000).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import struct

import httpx
import websockets

from .mux import Stream, StreamReset

#: Marks a request that arrived through this proxy (#1397). Set here, stripped from input.
DESKTOP_HEADER = "x-battlelab-desktop"
HOME_FREE_HEADER = "X-BattleLab-Home-Free"

# Hop-by-hop headers must not be forwarded across a proxy (RFC 7230 §6.1).
#: Hard ceiling on one proxied request body, with headroom over the app's own 25 MiB per-file
#: upload cap for multipart framing (#807). Env-overridable for an operator with a larger need.
MAX_REQUEST_BODY = int(os.environ.get("HF_MAX_REQUEST_BODY") or 32 * 1024 * 1024)
#: Ceiling on one proxied `/api/files/raw` response (#1530). This proxy buffers a response whole
#: before it writes the envelope, so a raw file is the one response that could be arbitrarily
#: large; the SPA only asks for one up to its own 25 MiB cap (`FILE_BLOB_CAP`), so anything bigger
#: is refused here before it is accumulated, not after.
MAX_RAW_RESPONSE = int(os.environ.get("HF_MAX_RAW_RESPONSE") or 25 * 1024 * 1024)
_RAW_PREFIX = "/api/files/raw"
#: How long the app on a private socket may stay silent before a request is given up. A streamed
#: turn has no such limit: it is quiet for as long as its agent thinks.
APP_TIMEOUT = 120.0
#: The mission shelf's read path (#1740) streams file bytes too: the same ceiling, the same
#: streamed-and-counted handling. Matched exactly, ids included, so nothing else rides it.
_SHELF_RAW = re.compile(r"^/api/missions/msn_[0-9a-f]{32}/shelf/shf_[0-9a-f]{32}/raw(?:\?|$)")


def _is_raw(path: str) -> bool:
    """A response that carries a file's bytes: streamed upstream under `MAX_RAW_RESPONSE`."""
    return path.startswith(_RAW_PREFIX) or bool(_SHELF_RAW.match(path))


_HOP = frozenset(
    {
        "connection",
        "keep-alive",
        "transfer-encoding",
        "upgrade",
        "proxy-authorization",
        "te",
        "trailer",
        "host",
    }
)


# WS message-frame types (the `type` byte of `type·len·payload`). 0/1 are bidirectional
# data; 2 is an agent→browser CLOSE carrying the app WS close code (u16 BE + utf8 reason).
_WS_CLOSE = 2


def _safe_path(p: object) -> bool:
    """A plain absolute request path — not a full URL, not a scheme, not a host."""
    return isinstance(p, str) and p.startswith("/") and not p.startswith("//") and "://" not in p


async def _read_exact(stream: Stream, n: int) -> bytes | None:
    """Read exactly ``n`` bytes from the mux byte stream, or None at EOF before ``n``."""
    buf = bytearray()
    while len(buf) < n:
        part = await stream.read(n - len(buf))
        if not part:
            return None
        buf += part
    return bytes(buf)


class AppProxyTarget:
    """Reverse-proxies mux streams to one fixed local app."""

    def __init__(
        self,
        *,
        app_host: str = "127.0.0.1",
        app_port: int | None,
        app_socket: str | None = None,
        app_origin: str | None = None,
        client: httpx.AsyncClient | None = None,
        ws_connect=websockets.connect,
    ) -> None:
        if app_socket is None and app_port is None:
            raise ValueError("missing app endpoint")
        self._socket = app_socket
        authority = "battlelab.localhost" if app_socket is not None else f"{app_host}:{app_port}"
        self.http_base = f"http://{authority}"
        self.ws_base = f"ws://{authority}"
        # the origin the app expects on state-changing requests (its own origin)
        self.origin = app_origin or self.http_base
        self._client = client
        self._ws_connect = ws_connect

    async def serve(self, stream: Stream) -> None:
        """Handle one mux stream: parse its open-info and proxy HTTP or WS."""
        try:
            info = json.loads(bytes(stream.open_info) or b"{}")
            path = info.get("path", "")
            if not _safe_path(path):
                raise ValueError("unsafe path")
            kind = info.get("k")
            if kind == "http":
                await self._proxy_http(stream, info, path)
            elif kind == "ws":
                await self._proxy_ws(stream, info, path)
            else:
                raise ValueError("unknown stream kind")
        except (StreamReset, asyncio.CancelledError):
            raise
        except Exception:
            # Any proxy error (bad open-info, app down, disallowed path) aborts just
            # this stream — never the whole tunnel, never a crash.
            with contextlib.suppress(Exception):
                stream.reset()

    def _rewrite_headers(self, headers: object) -> dict[str, str]:
        pairs = headers.items() if isinstance(headers, dict) else (headers or [])
        out: dict[str, str] = {}
        for k, v in pairs:
            if (
                not isinstance(k, str)
                or not isinstance(v, str)
                or any(c in k or c in v for c in "\r\n\0")
            ):
                continue  # a CR/LF/NUL would smuggle extra header lines onto the WS hop (#1626)
            if k.lower() in _HOP or k.lower() in (
                HOME_FREE_HEADER.lower(),
                DESKTOP_HEADER.lower(),
                "origin",
            ):
                continue  # the marker below is ours alone; a client cannot set or clear it
            out[k] = v
        # Every request this proxy forwards says it came over Home Free (#1397: calls are not
        # offered on this path until its audio budget is measured). It can only RESTRICT: a
        # direct request that forges it merely makes its own calls unavailable.
        out[HOME_FREE_HEADER] = "1"
        # Normalize Origin/Referer to the app's own origin for the loopback hop;
        # Cookie + X-CSRF-Token pass through untouched so auth still works.
        out["Origin"] = self.origin
        for key in list(out):
            if key.lower() == "referer":
                out[key] = self.origin
        return out

    def _streams(self, method: str, path: str) -> bool:
        """Whether this response is relayed as it arrives instead of held until it is complete."""
        return False

    async def _send_meta(self, stream: Stream, status: int, payload: bytes) -> None:
        """Write one response envelope in the normal `meta_len | meta | body` frame shape.

        Used for the synthesized refusals below as well as the real proxied response, so a
        browser cannot tell the difference — which is the point: the caller gets a NAMED status,
        not a transport failure it has to guess at.
        """
        meta = json.dumps(
            {
                "status": status,
                "headers": [
                    ["content-type", "application/json"],
                    ["cache-control", "no-store"],
                ],
            }
        ).encode()
        await stream.write(struct.pack(">I", len(meta)) + meta)
        await stream.write(payload)
        await stream.end()

    async def _proxy_http(self, stream: Stream, info: dict, path: str) -> None:
        # The whole request body is accumulated before forwarding (this proxy speaks to a
        # loopback app that would happily have streamed it), so without a cap a hostile or buggy
        # stream balloons the AGENT's memory. #807 pushes the first real bytes through here, so
        # the cap lands with it.
        #
        # It is deliberately NOT the per-file cap: a 25 MiB file is a LARGER request once
        # multipart boundaries, part headers and the other fields are counted. HF_MAX_REQUEST_BODY
        # carries explicit headroom so a legitimate at-the-limit upload is never rejected by the
        # transport pretending to be the route.
        body = bytearray()
        while True:
            chunk = await stream.read()
            if not chunk:
                break
            body += chunk
            if len(body) > MAX_REQUEST_BODY:
                # NOT a reset. A reset does wake the browser's blocked writer, but the adapter
                # maps it to a generic network failure — exactly the unnamed error this must not
                # produce. Writing a real envelope instead lets `tunnel.fetch` (which now reads
                # concurrently with its write) observe a named 413 mid-upload and stop sending.
                await self._send_meta(
                    stream,
                    413,
                    json.dumps(
                        {"detail": f"request body is larger than {MAX_REQUEST_BODY} bytes"}
                    ).encode(),
                )
                # Having answered, this stream will never be read again — release it explicitly.
                # Simply returning left it in the mux's map holding roughly one flow-control
                # window of unread request bytes, and repeated rejected uploads accumulated them
                # for the life of the tunnel (#807).
                await stream.discard()
                return
        headers = self._rewrite_headers(info.get("headers", {}))
        method = info.get("method", "GET")

        async def too_large() -> None:
            await self._send_meta(
                stream,
                413,
                json.dumps(
                    {"detail": f"the file is larger than {MAX_RAW_RESPONSE} bytes over Home Free"}
                ).encode(),
            )

        async def do_raw(client: httpx.AsyncClient) -> None:
            # Streamed upstream and counted as it arrives: refused on its declared length, or as
            # soon as the bytes pass the ceiling — never after the whole body was held.
            async with client.stream(
                method, self.http_base + path, headers=headers, content=bytes(body)
            ) as resp:
                if int(resp.headers.get("content-length") or 0) > MAX_RAW_RESPONSE:
                    await too_large()
                    return
                held = bytearray()
                async for chunk in resp.aiter_bytes():
                    held += chunk
                    if len(held) > MAX_RAW_RESPONSE:
                        await too_large()
                        return
                meta = json.dumps(
                    {
                        "status": resp.status_code,
                        "headers": [
                            [k, v] for k, v in resp.headers.items() if k.lower() not in _HOP
                        ],
                    }
                ).encode()
                await stream.write(struct.pack(">I", len(meta)) + meta)
                await stream.write(bytes(held))
                await stream.end()

        async def do_stream(client: httpx.AsyncClient) -> None:
            async with client.stream(
                method,
                self.http_base + path,
                headers=headers,
                content=bytes(body),
                timeout=httpx.Timeout(APP_TIMEOUT, connect=5, read=None),
            ) as resp:
                # The page's script reads this envelope itself, so an HttpOnly cookie stays out.
                kept = [
                    [k, v]
                    for k, v in resp.headers.items()
                    if k.lower() not in _HOP and k.lower() != "set-cookie"
                ]
                meta = json.dumps({"status": resp.status_code, "headers": kept}).encode()
                await stream.write(struct.pack(">I", len(meta)) + meta)
                async for chunk in resp.aiter_bytes():
                    await stream.write(chunk)
                await stream.end()

        async def do(client: httpx.AsyncClient) -> None:
            if self._streams(method, path):
                await do_stream(client)
                return
            if _is_raw(path):
                await do_raw(client)
                return
            resp = await client.request(
                method, self.http_base + path, headers=headers, content=bytes(body)
            )
            meta = json.dumps(
                {
                    "status": resp.status_code,
                    "headers": [[k, v] for k, v in resp.headers.items() if k.lower() not in _HOP],
                }
            ).encode()
            await stream.write(struct.pack(">I", len(meta)) + meta)
            await stream.write(resp.content)
            await stream.end()

        async def run() -> None:
            if self._client is not None:
                await do(self._client)
            else:
                opts = {}
                if self._socket is not None:
                    opts = {
                        "transport": httpx.AsyncHTTPTransport(uds=self._socket),
                        "timeout": httpx.Timeout(APP_TIMEOUT, connect=5),
                    }
                async with httpx.AsyncClient(**opts) as client:
                    await do(client)

        # A browser that gives up RESETS its stream (an aborted fetch — Ask's New conversation,
        # leaving the page). The request must end with it: left running, the app never sees a
        # disconnect and holds whatever the request holds — for Ask, the one-question gate, so
        # the next question is refused with a 409 (#1171). Cancelling the upstream call closes
        # its connection, which the app sees as the client going away, exactly as it would on
        # a direct connection.
        work = asyncio.ensure_future(run())
        gone = asyncio.ensure_future(stream.wait_reset())
        try:
            await asyncio.wait({work, gone}, return_when=asyncio.FIRST_COMPLETED)
            if not work.done():
                work.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await work
                return
            work.result()
        finally:
            gone.cancel()
            if not work.done():
                work.cancel()
            # Reaped here, so no watcher outlives its request.
            await asyncio.gather(gone, work, return_exceptions=True)

    async def _proxy_ws(self, stream: Stream, info: dict, path: str) -> None:
        # Forward the browser's auth headers (Cookie / X-CSRF-Token) on the WS upgrade —
        # the local /ws/term route still needs the minted session cookie even under
        # AUTH_MODE=none. Origin is rewritten via the `origin=` param (below).
        headers = self._rewrite_headers(info.get("headers", {}))
        origin = headers.pop("Origin", self.origin)
        headers.pop("Referer", None)  # not needed on a WS upgrade
        uri = self.ws_base + path
        if self._socket is not None:
            connection = websockets.unix_connect(
                self._socket, uri=uri, origin=origin, additional_headers=headers
            )
        else:
            connection = self._ws_connect(uri, origin=origin, additional_headers=headers)
        async with connection as appws:

            async def upstream() -> None:  # browser → app
                # Each message is length-framed: type(u8) + len(u32) + payload. The mux
                # stream is a byte stream, so we read exact frame sizes — never rely on
                # read() boundaries (coalesced/fragmented DATA would corrupt messages).
                while True:
                    header = await _read_exact(stream, 5)
                    if header is None:
                        break
                    mtype = header[0]
                    (length,) = struct.unpack(">I", header[1:5])
                    payload = await _read_exact(stream, length) if length else b""
                    if payload is None:
                        break
                    await appws.send(payload if mtype == 1 else payload.decode())

            async def downstream() -> None:  # app → browser
                async for m in appws:
                    if isinstance(m, str):
                        data, mtype = m.encode(), 0
                    else:
                        data, mtype = bytes(m), 1
                    await stream.write(bytes([mtype]) + struct.pack(">I", len(data)) + data)
                await stream.end()

            up = asyncio.ensure_future(upstream())
            down = asyncio.ensure_future(downstream())
            try:
                # Whichever side ends first (browser closes → upstream EOF, or app closes
                # → downstream ends) tears down the other and closes the app socket — a
                # clean close on one leg must propagate, not leak the task/connection.
                await asyncio.wait({up, down}, return_when=asyncio.FIRST_COMPLETED)
            finally:
                up.cancel()
                down.cancel()
                await asyncio.gather(up, down, return_exceptions=True)
                # If the APP closed with a deliberate code (/ws/term rejects with
                # 4401/4403/4404/4500), serialize it as a CLOSE frame so the browser adapter
                # surfaces the reject to TermSocket (its NO_RETRY set) instead of a generic
                # 1000/1006 that would reconnect forever. A browser-initiated close leaves
                # appws still open here (close_code is None) → no frame, just the EOF below.
                with contextlib.suppress(Exception):
                    code = appws.close_code
                    if code is not None and code != 1000:
                        reason = (appws.close_reason or "")[:123].encode("utf-8", "replace")
                        payload = struct.pack(">H", code & 0xFFFF) + reason
                        frame = bytes([_WS_CLOSE]) + struct.pack(">I", len(payload)) + payload
                        await stream.write(frame)
                # Always half-close the mux stream back to the browser so its read side
                # gets EOF — a cancelled downstream() never reaches its own end(), which
                # would leave the browser adapter's socket half-open. (On errors, serve()
                # RESETs, which supersedes.) Exiting the `async with` closes appws too.
                with contextlib.suppress(Exception):
                    await stream.end()
