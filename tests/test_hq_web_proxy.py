"""The one way out of HQ's browser (#2909): public addresses only, looked up once and connected to
as looked up. The rule is pinned here; `test_hq_browser_contained.py` tries it with a real one."""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import tempfile
from pathlib import Path

import pytest

from agent_sessions import hq_web_proxy as web

LAN = str(ipaddress.ip_address(0xC0A80101))  # a home router
PUBLIC, OTHER, SIX = "93.184.215.14", "151.101.1.69", "2606:4700::6810:84e5"


def vet(host: str, port: int = 443, addrs=(PUBLIC,), own: web.Own | None = None):
    asked = []

    async def resolve(h, p):
        asked.append(h)
        if isinstance(addrs, Exception):
            raise addrs
        return list(addrs)

    got = asyncio.run(web.Proxy(own or web.Own(), resolve=resolve).vet(host, port))
    assert len(asked) <= 1, "one look-up, so the answer checked is the one used"
    return got


def refusal(*args, **kwargs) -> str:
    with pytest.raises(web.Refused) as e:
        vet(*args, **kwargs)
    return e.value.code


@pytest.mark.parametrize("addr", [
    "127.0.0.1", "127.8.9.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", LAN, "169.254.169.254",
    "100.64.0.1", "100.100.100.200", "192.0.0.8", "192.0.2.1", "198.18.0.1", "224.0.0.1",
    "255.255.255.255", "240.0.0.1", "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1",
    "::ffff:127.0.0.1", f"::ffff:{LAN}", "64:ff9b::7f00:1", "64:ff9b::c0a8:101",
    "2002:7f00:1::", "2002:c0a8:101::1", "2001:db8::1", "fe80::1%eth0", "nonsense",
])  # fmt: skip
def test_no_address_but_a_public_one(addr):
    assert refusal("site.example", addrs=[addr]) == "private"
    # One bad address refuses the name, wherever it stands: the browser would pick any of them.
    assert refusal("site.example", addrs=[PUBLIC, addr]) == "private"
    if "%" not in addr and addr != "nonsense":
        assert refusal(f"[{addr}]" if ":" in addr else addr) == "private", "written out, too"


def test_a_public_website_is_reached_at_the_address_that_was_checked():
    assert vet("site.example", addrs=[PUBLIC, SIX]) == [PUBLIC, SIX]
    assert vet(PUBLIC, 80) == [PUBLIC] and vet(f"[{SIX}]") == [SIX]


def test_only_the_normal_ports_and_only_names():
    for port in (0, 22, 25, 3402, 8080, 8443):
        assert refusal("site.example", port) == "port"
    for host in ("a b", "a\r\nb", "-x", "a/b", "x" * 300, "a@b"):
        assert refusal(host) == "address"
    assert refusal("site.example", addrs=OSError()) == "unreachable"
    assert refusal("site.example", addrs=[]) == "unreachable"


def test_battlelab_itself_is_no_website():
    async def resolve(host, port):
        return [PUBLIC]

    mine = asyncio.run(web.own(["https://Battle.example:8443/x", "http://[bad"], resolve=resolve))
    for name in ("battle.example", "BATTLE.example."):
        assert refusal(name, own=mine) == "own"
    # Another name for the same address, IPv4 written into IPv6 included.
    for addr in (PUBLIC, f"::ffff:{PUBLIC}"):
        assert refusal("alias.example", addrs=[addr], own=mine) == "own"
    assert vet("site.example", addrs=[OTHER], own=mine) == [OTHER]


def test_the_networks_this_computer_is_attached_to_are_home(tmp_path):
    (tmp_path / "route").write_text(
        "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n"
        "eth0\t00000000\t010F10CB\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
        "eth0\t000F10CB\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n"
    )
    (tmp_path / "fib_trie").write_text(
        "Main:\n  +-- 0.0.0.0/0 3 0 5\n     |-- 151.101.1.69\n        /32 host LOCAL\n"
        "     |-- 8.8.8.0\n        /24 link UNICAST\n"
    )
    (tmp_path / "if_inet6").write_text(
        "2a02081012345678000000000000abcd 02 40 00 00     eth0\n"
        "fe800000000000000000000000000001 02 40 20 80     eth0\n"
    )
    nets = web.attached_networks(tmp_path)
    assert set(map(str, nets)) == {"203.16.15.0/24", "151.101.1.69/32", "2a02:810:1234:5600::/56"}
    home = web.Own(networks=tuple(nets))
    # A home's IPv6 addresses are public ones: the neighbour in the next room must stay out.
    for addr in ("203.16.15.77", "151.101.1.69", "2a02:810:1234:5678::1", "2a02:810:1234:56ff::9"):
        assert ipaddress.ip_address(addr).is_global
        assert refusal("nas.example", addrs=[addr], own=home) == "own"
    assert vet("site.example", addrs=["203.16.16.1"], own=home)
    (tmp_path / "route").unlink()
    with pytest.raises(OSError):
        web.attached_networks(tmp_path)


# ---- over the socket -----------------------------------------------------------------------------


def through(request: bytes, *, names=None, reply=b"HTTP/1.1 200 OK\r\n\r\nhi", then=b"") -> tuple:
    """Send ``request`` through a proxy whose connections end at a server of this test. Returns
    what came back, what the server got, where it was dialled and why a host was refused."""

    async def go():
        got, dialled = bytearray(), []
        names_ = {k: list(v) for k, v in (names or {}).items()}

        async def resolve(host, port):
            answers = names_.get(host, [[PUBLIC]])
            return answers.pop(0) if len(answers) > 1 else answers[0]

        async def serve(reader, writer):
            got.extend(await reader.read(65536))
            writer.write(reply)
            await writer.drain()
            writer.close()

        server = await asyncio.start_server(serve, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]

        async def connect(addr, p):
            dialled.append((addr, p))
            return await asyncio.open_connection("127.0.0.1", port)

        with tempfile.TemporaryDirectory(prefix="hqp-") as d:
            proxy = web.Proxy(web.Own(), resolve=resolve, connect=connect)
            await proxy.start(Path(d) / "p.sock")
            assert (Path(d) / "p.sock").stat().st_mode & 0o777 == 0o600
            answers = []
            for _ in range(2 if then else 1):
                reader, writer = await asyncio.open_unix_connection(str(Path(d) / "p.sock"))
                writer.write(request)
                out = b""
                if request.startswith(b"CONNECT") and not then:
                    out = await reader.readuntil(b"\r\n\r\n")
                    writer.write(b"tunnelled")
                    writer.write_eof()
                out += await asyncio.wait_for(reader.read(), 5)
                writer.close()
                answers.append(out)
            await proxy.close()
            server.close()
        return b"|".join(answers), bytes(got), dialled, proxy.refused

    return asyncio.run(go())


def test_a_page_request_goes_to_the_checked_host_and_nothing_else_leaves():
    request = (
        b"GET http://site.example/a?b=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nProxy-Connection: x\r\n"
        b"Proxy-Authorization: secret\r\nAccept: */*\r\n\r\n"
    )
    out, got, dialled, _ = through(request)
    assert out.endswith(b"hi") and dialled == [(PUBLIC, 80)]
    assert got == (
        b"GET /a?b=1 HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\nAccept: */*\r\n\r\n"
    )


def test_a_tunnel_carries_bytes_unread():
    out, got, dialled, _ = through(b"CONNECT site.example:443 HTTP/1.1\r\n\r\n")
    assert out.startswith(b"HTTP/1.1 200 ") and out.endswith(b"hi")
    assert got == b"tunnelled" and dialled == [(PUBLIC, 443)]


def test_a_name_that_moves_home_between_two_connections_is_refused_the_second_time():
    """DNS rebinding: public when it was checked first, this computer afterwards."""
    out, _got, dialled, refused = through(
        b"GET http://moves.example/ HTTP/1.1\r\n\r\n",
        names={"moves.example": [[PUBLIC], ["127.0.0.1"]]}, then=b"again",
    )  # fmt: skip
    first, second = out.split(b"|")
    assert first.endswith(b"hi") and second.startswith(b"HTTP/1.1 403 ")
    assert dialled == [(PUBLIC, 80)] and refused == {"moves.example": "private"}


@pytest.mark.parametrize("request_", [
    b"GET / HTTP/1.1", b"GET file:///etc/passwd HTTP/1.1", b"GET https://a.example/ HTTP/1.1",
    b"GET ftp://a.example/ HTTP/1.1", b"CONNECT a.example HTTP/1.1", b"nonsense",
    b"CONNECT a.example:22 HTTP/1.1", b"CONNECT 127.0.0.1:443 HTTP/1.1",
    b"GET http://a.example:3402/ HTTP/1.1", b"CONNECT [::1]:443 HTTP/1.1",
    b"CONNECT a.example:99999 HTTP/1.1",
])  # fmt: skip
def test_nothing_is_dialled_for_anything_else(request_):
    out, got, dialled, _ = through(request_ + b"\r\n\r\n", then=b"x")
    assert out.split(b" ")[1] in (b"400", b"403") and not got and not dialled


def test_an_errand_ends_at_its_budget(monkeypatch):
    monkeypatch.setattr(web, "BYTES_MAX", 100)
    out, *_ = through(b"GET http://a.example/ HTTP/1.1\r\n\r\n", reply=b"x" * 5000, then=b"x")
    first, second = out.split(b"|")
    assert len(first) <= 200 and second.startswith(b"HTTP/1.1 503 ")


def test_while_a_password_is_on_a_page_one_host_is_reached():
    """Every other connection ends at once, also one that is still being looked up."""

    async def go():
        slow = asyncio.Event()

        async def resolve(host, port):
            if host == "slow.example":
                await slow.wait()
            return [PUBLIC]

        async def serve(reader, writer):
            with contextlib.suppress(OSError):
                while data := await reader.read(100):
                    writer.write(data)
            writer.close()

        server = await asyncio.start_server(serve, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]

        async def connect(addr, p):
            return await asyncio.open_connection("127.0.0.1", port)

        with tempfile.TemporaryDirectory(prefix="hqp-") as d:
            proxy = web.Proxy(web.Own(), resolve=resolve, connect=connect)
            await proxy.start(Path(d) / "p.sock")

            async def tunnel(to: str):
                reader, writer = await asyncio.open_unix_connection(str(Path(d) / "p.sock"))
                writer.write(f"CONNECT {to} HTTP/1.1\r\n\r\n".encode())
                return reader, writer

            async def status(to: str) -> bytes:
                reader, writer = await tunnel(to)
                line = await asyncio.wait_for(reader.readline(), 5)
                writer.close()
                return line.split(b" ")[1]

            async def echo(pipe) -> bytes:
                pipe[1].write(b"ping")
                return await asyncio.wait_for(pipe[0].read(4), 5)

            home, other = await tunnel("Site.example.:443"), await tunnel("evil.example:443")
            for pipe in (home, other):
                await pipe[0].readuntil(b"\r\n\r\n")
                assert await echo(pipe) == b"ping"
            late = await tunnel("slow.example:443")
            await asyncio.sleep(0.05)
            proxy.hold("site.example")
            assert await echo(home) == b"ping"
            with contextlib.suppress(OSError):
                assert await echo(other) == b""
            slow.set()
            assert b" 200 " not in await asyncio.wait_for(late[0].read(), 5)
            assert await status("site.example:443") == b"200"
            assert await status("site.example:80") == b"403"
            assert await status("evil.example:443") == b"403"
            assert await status("a.site.example:443") == b"403"
            assert proxy.refused["evil.example"] == "held"
            proxy.release()
            assert await status("evil.example:443") == b"200"
            for pipe in (home, other, late):
                pipe[1].close()
            await proxy.close()
            server.close()

    asyncio.run(go())
