"""The one way out of HQ's contained browser (#2909, epic #2494 P9): a small HTTP proxy on a socket
file. Invariant: `hq-browser.md`.

The browser has no network of its own (`hq_browser`). Whatever it loads, a page, a frame, a script,
a picture, a download, a redirect's next address or a WebSocket, it asks this proxy for, and the
proxy applies one rule to every connection:

* only ports 80 and 443;
* the host is looked up HERE, once per connection, and EVERY address it has must be public
  (:func:`public_ip`): not loopback, not private, not link-local, not a translated form of one;
* not this BattleLab: its own names and every address they have, the addresses of this computer,
  and the networks it is attached to (an IPv6 home network has public addresses,
  :class:`Own`);
* the connection goes to the address that was checked, never to the name again, so a name that
  changes its address between the check and the connection (DNS rebinding) gains nothing.

While a saved password is on a page (:meth:`Proxy.hold`), one host is reached and no other.

`net_vetting` is not that rule: it lets loopback and the local network through on purpose, because
self-hosted services live there. A website never does.

The proxy sees host names and byte counts, never what an https page carries. It keeps no log.
"""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import os
import re
import socket
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from . import net_vetting

PORTS = frozenset({80, 443})
#: One errand's budget: connections open at once, bytes in both directions, one request's headers.
CONNECTIONS_MAX = 128
BYTES_MAX = 300 * 1024 * 1024
HEAD_MAX = 64 * 1024
CONNECT_S = 10.0
RESOLVE_S = 10.0
HEAD_S = 30.0
_CHUNK = 64 * 1024
#: How many of a host's addresses are tried before it counts as unreachable.
ADDRESSES_MAX = 4
REFUSALS_KEPT = 200

_HOST_RE = re.compile(r"\A[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,251}[A-Za-z0-9_])?\.?\Z")
_REQUEST_RE = re.compile(rb"\A([A-Z]{1,20}) (\S{1,16000}) HTTP/1\.[01]\Z")
#: Never passed on: they are between the browser and this proxy, or name the connection.
_HOP_HEADERS = frozenset(
    {b"proxy-connection", b"proxy-authorization", b"connection", b"keep-alive", b"host"}
)

Resolve = Callable[[str, int], Awaitable[list[str]]]


class Refused(Exception):
    """The connection isn't made. ``code``: ``port``, ``address``, ``private``, ``own``,
    ``unreachable``, ``limit``, ``held``."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def public_ip(ip: net_vetting.IP) -> bool:
    """Whether ``ip`` is a public internet address. An IPv4 address inside an IPv6 one (mapped,
    6to4, NAT64) must be public itself."""
    embedded = net_vetting.embedded_ipv4(ip)
    if embedded is not None:
        return public_ip(embedded)
    return ip.is_global and not ip.is_multicast and not net_vetting.unsafe_ip(ip)


async def resolve_host(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return list(dict.fromkeys(str(i[4][0]) for i in infos))


# ---- what belongs to this BattleLab --------------------------------------------------------------

#: IPv6 networks are widened to this: a provider hands a home a whole block, not one network.
_V6_HOME_PREFIX = 56


def _attached_v4(route: str, trie: str) -> set[ipaddress.IPv4Network]:
    """The networks this computer is attached to (``/proc/net/route``: a route with no gateway)
    and its own addresses (``/proc/net/fib_trie``: LOCAL entries)."""
    out: set[ipaddress.IPv4Network] = set()
    for line in route.splitlines()[1:]:
        f = line.split()
        if len(f) < 8 or f[2] != "00000000" or f[1] == "00000000":
            continue
        dest, mask = (int.from_bytes(bytes.fromhex(f[i])[::-1], "big") for i in (1, 7))
        out.add(ipaddress.IPv4Network((dest & mask, mask.bit_count())))
    for m in re.finditer(r"\|-- ([0-9.]+)\n\s*/32 host LOCAL", trie):
        out.add(ipaddress.IPv4Network(m.group(1)))
    return out


def _attached_v6(if_inet6: str) -> set[ipaddress.IPv6Network]:
    out: set[ipaddress.IPv6Network] = set()
    for line in if_inet6.splitlines():
        f = line.split()
        if len(f) < 4:
            continue
        ip = ipaddress.IPv6Address(int(f[0], 16))
        prefix = min(int(f[2], 16), _V6_HOME_PREFIX)
        if ip.is_global:
            out.add(ipaddress.IPv6Network((ip, prefix), strict=False))
    return out


def attached_networks(proc: Path = Path("/proc/net")) -> list:
    """The networks this computer is attached to, its own addresses included. Raises when they
    can't be read: then nobody knows what is "at home", and nothing starts."""
    nets: set = _attached_v4((proc / "route").read_text(), (proc / "fib_trie").read_text())
    with contextlib.suppress(FileNotFoundError):  # a kernel without IPv6 has no such file
        nets |= _attached_v6((proc / "if_inet6").read_text())
    return sorted(nets, key=str)


@dataclass(frozen=True)
class Own:
    """What a website must never be: this BattleLab's names, their addresses, and the networks
    this computer is attached to."""

    hosts: frozenset[str] = frozenset()
    networks: tuple = ()

    def host(self, host: str) -> bool:
        return host.lower().rstrip(".") in self.hosts

    def address(self, ip: net_vetting.IP) -> bool:
        ip = net_vetting.embedded_ipv4(ip) or ip
        return any(ip.version == n.version and ip in n for n in self.networks)


async def own(urls: Iterable[str], *, resolve: Resolve = resolve_host) -> Own:
    """:class:`Own` for the addresses BattleLab is opened at (``urls``)."""
    hosts: set[str] = set()
    for url in urls:
        with contextlib.suppress(ValueError):
            if host := urlsplit(url).hostname:
                hosts.add(host.lower().rstrip("."))
    networks = await asyncio.to_thread(attached_networks)
    for host in sorted(hosts):
        # A name that doesn't resolve has no address to refuse; the name itself still is.
        with contextlib.suppress(OSError, ValueError, TimeoutError):
            for addr in await asyncio.wait_for(resolve(host, 443), RESOLVE_S):
                networks.append(ipaddress.ip_network(addr.split("%")[0]))
    return Own(frozenset(hosts), tuple(networks))


# ---- the proxy -----------------------------------------------------------------------------------


@dataclass
class Proxy:
    """One errand's proxy. ``refused``: why the newest connection to a host was not made."""

    own: Own
    resolve: Resolve = resolve_host
    #: Test seam: opens the connection to an address :meth:`vet` returned.
    connect: Callable[[str, int], Awaitable] = field(default=None)  # type: ignore[assignment]
    refused: dict[str, str] = field(default_factory=dict)
    connections: int = 0
    bytes: int = 0
    _server: asyncio.Server | None = None
    #: The connections open now, and the host and port each one goes to.
    _open: dict = field(default_factory=dict)
    _held: tuple[str, int] | None = None

    def hold(self, host: str) -> None:
        """From now on only ``host`` over https: every other connection ends here and none is made,
        until :meth:`release`."""
        self._held = (host, 443)
        for task, to in list(self._open.items()):
            if to is not None and to != self._held:
                task.cancel()

    def release(self) -> None:
        self._held = None

    def _allowed(self, to: tuple[str, int]) -> None:
        if self._held is not None and to != self._held:
            raise Refused("held")

    async def start(self, path: Path) -> None:
        """Listen on the socket file ``path`` (its folder is private to this user)."""
        self._server = await asyncio.start_unix_server(self._serve, path=str(path), limit=HEAD_MAX)
        os.chmod(path, 0o600)

    async def close(self) -> None:
        if self._server is not None:
            self._server.close()
        for task in list(self._open):
            task.cancel()
        if self._open:
            await asyncio.wait(list(self._open), timeout=5)

    async def vet(self, host: str, port: int) -> list[str]:
        """The addresses a connection to ``host`` may go to, or :class:`Refused`. One look-up;
        one address that isn't allowed refuses the host."""
        if port not in PORTS:
            raise Refused("port")
        literal = host.strip("[]")
        try:
            addrs = [str(ipaddress.ip_address(literal))]
        except ValueError:
            if not _HOST_RE.match(host):
                raise Refused("address") from None
            if self.own.host(host):
                raise Refused("own") from None
            try:
                addrs = await asyncio.wait_for(self.resolve(host, port), RESOLVE_S)
            except (OSError, UnicodeError, TimeoutError):
                raise Refused("unreachable") from None
        out: list[str] = []
        for addr in addrs:
            try:
                ip = ipaddress.ip_address(addr)
            except ValueError:  # a zone index, or nothing an address is
                raise Refused("private") from None
            if not public_ip(ip):
                raise Refused("private")
            if self.own.address(ip):
                raise Refused("own")
            out.append(str(ip))
        if not out:
            raise Refused("unreachable")
        return out[:ADDRESSES_MAX]

    async def _dial(self, host: str, port: int):
        addrs = await self.vet(host, port)
        for addr in addrs:
            try:
                return await asyncio.wait_for(
                    (self.connect or asyncio.open_connection)(addr, port), CONNECT_S
                )
            except (OSError, TimeoutError):
                continue
        raise Refused("unreachable")

    def _note(self, host: str, code: str) -> None:
        self.refused.pop(host, None)
        self.refused[host] = code
        while len(self.refused) > REFUSALS_KEPT:
            self.refused.pop(next(iter(self.refused)))

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        self._open[task] = None
        self.connections += 1
        try:
            await self._request(reader, writer)
        except (OSError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, TimeoutError):
            pass  # the browser or the website went away
        finally:
            self._open.pop(task, None)
            writer.close()

    async def _request(self, reader, writer) -> None:
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), HEAD_S)
        first, *headers = head[:-4].split(b"\r\n")
        m = _REQUEST_RE.match(first)
        if m is None:
            await _answer(writer, 400, "request")
            return
        method, target = m.group(1), m.group(2).decode("latin-1")
        tunnel = method == b"CONNECT"
        try:
            parts = urlsplit(f"//{target}" if tunnel else target)
            host = parts.hostname or ""
            port = parts.port or (0 if tunnel else 80)
        except ValueError:
            host, port, parts = "", 0, None
        if parts is None or not host or (not tunnel and parts.scheme != "http"):
            await _answer(writer, 400, "request")
            return
        try:
            if len(self._open) > CONNECTIONS_MAX or self.bytes > BYTES_MAX:
                raise Refused("limit")
            # Named before the look-up, so a hold that begins meanwhile ends this one too.
            to = self._open[asyncio.current_task()] = (host.lower().rstrip("."), port)
            self._allowed(to)
            up_reader, up_writer = await self._dial(host, port)
        except Refused as e:
            self._note(host, e.code)
            status = {"unreachable": 502, "limit": 503}.get(e.code, 403)
            await _answer(writer, status, e.code)
            return
        self.refused.pop(host, None)
        try:
            if tunnel:
                writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
            else:
                # The browser's own headers, for exactly the host that was checked, one request
                # per connection: a second one could name another host.
                path = parts._replace(scheme="", netloc="").geturl() or "/"
                name = f"[{host}]" if ":" in host else host
                kept = [
                    h for h in headers if h.split(b":", 1)[0].strip().lower() not in _HOP_HEADERS
                ]
                up_writer.write(
                    b"\r\n".join(
                        [
                            method + b" " + path.encode("latin-1") + b" HTTP/1.1",
                            b"Host: " + (name if port == 80 else f"{name}:{port}").encode("ascii"),
                            b"Connection: close",
                            *kept,
                        ]
                    )
                    + b"\r\n\r\n"
                )
            await self._relay(reader, writer, up_reader, up_writer)
        finally:
            up_writer.close()

    async def _relay(self, reader, writer, up_reader, up_writer) -> None:
        async def pump(src, dst) -> None:
            while chunk := await src.read(_CHUNK):
                self.bytes += len(chunk)
                if self.bytes > BYTES_MAX:
                    return
                dst.write(chunk)
                await dst.drain()
            if dst.can_write_eof():
                dst.write_eof()

        up = asyncio.ensure_future(pump(reader, up_writer))
        down = asyncio.ensure_future(pump(up_reader, writer))
        try:
            await down  # the website is done, or the budget is spent: nothing more to wait for
        finally:
            for t in (up, down):
                t.cancel()
            await asyncio.gather(up, down, return_exceptions=True)


async def _answer(writer: asyncio.StreamWriter, status: int, code: str) -> None:
    """A refusal, in the proxy's own words. ``code`` is one of ours, never the website's text."""
    writer.write(
        f"HTTP/1.1 {status} Refused\r\nX-Refused: {code}\r\n"
        "Content-Length: 0\r\nConnection: close\r\n\r\n".encode("ascii")
    )
    with contextlib.suppress(OSError):
        await writer.drain()
