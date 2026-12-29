"""No phone-home under a brand that names every service (#2551 W6): a recording wire under the
backend's HTTP transports, its sockets and its git, through every re-pointable client, on the
success paths AND the rejection paths (redirects, bad signatures, refusals, unreachable servers),
the update check and the installer's own signature check included.

The wire logs every attempted destination: each request a client sends (a redirect hop is a
request of its own, so one followed would be logged), every URL a client derives from a
publisher's answer (the gallery index and its signature, freshness statements), every TCP connect
and name lookup, and every URL handed to ``git`` (the update check, the changelog fetch and
``install.sh --verify-release``). The verdict is the same in every scenario: each attempt went to
a service the brand names, and none went to ``superstatus.io``, ``battlelabos.com`` or BattleLab's
GitHub. A renamed instance that names nothing makes no attempt at all."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
import socket
import stat
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

import test_brand_endpoints as tbe
import test_feed_freshness as tff
import test_install_verify as tiv
import test_plugin_feed as tpf
from agent_sessions import analytics, brand, changelog_feed, prefs, update
from agent_sessions.gallery import gallery_client
from agent_sessions.plugins import feed, feed_client, freshness, freshness_client

pytestmark = pytest.mark.skipif(
    not (shutil.which("git") and shutil.which("ssh-keygen")), reason="git + ssh-keygen required"
)

GALLERY = "https://gallery.northwind.example/v1"
FEED = "https://plugins.northwind.example/feed"
FRESH = "https://fresh.northwind.example/v1"
COLLECTOR = "https://stats.northwind.example/api/send"
REPO = "northwind/ops"
REPO_URL = f"https://github.com/{REPO}.git"
RELAY = "wss://relay.northwind.example/relay/ws"
BRAND_HOSTS = {
    "gallery.northwind.example",
    "plugins.northwind.example",
    "fresh.northwind.example",
    "stats.northwind.example",
    "github.com",  # only ever as github.com/northwind/ops: `_battlelab` below says whose
}
#: Where a hostile or broken publisher tries to send a client: each of BattleLab's.
BATTLELAB = (
    "https://relay.battlelab.superstatus.io/catalogs/freshness/v1/agents/current.json",
    "https://battlelabos.com/gallery/current.json",
    "https://github.com/teriansilva/agent-sessions/releases/latest",
    "https://release-assets.githubusercontent.com/github-production-release-asset/x",
)


def _battlelab(url: str) -> bool:
    host = (httpx.URL(url).host if "://" in url else "").lower()
    return brand.is_battlelab_url(url) or host.endswith(("superstatus.io", "battlelabos.com"))


class _Body(httpx.SyncByteStream, httpx.AsyncByteStream):
    def __init__(self, data: bytes) -> None:
        self.data = data

    def __iter__(self):
        yield self.data

    async def __aiter__(self):
        yield self.data


class Wire:
    """Every destination the backend attempts, and the answers the brand's services give."""

    def __init__(self) -> None:
        self.http: list[str] = []
        self.sockets: list[str] = []
        self.answers: dict[str, httpx.Response] = {}

    def respond(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        self.http.append(url)
        answer = self.answers.get(url)
        if answer is None:
            return httpx.Response(404, request=request)
        if isinstance(answer, Exception):
            raise answer
        # A real transport's body is a stream not yet read (clients read it raw, bounded).
        return httpx.Response(
            answer.status_code, headers=answer.headers, stream=_Body(answer.content)
        )

    def attempts(self) -> list[str]:
        return [*self.http, *self.sockets, *self.git_urls()]

    def assert_only_the_brand(self) -> None:
        """Every attempt went to a service the brand names; none to BattleLab's."""
        assert [u for u in self.attempts() if _battlelab(u)] == []
        for u in [*self.http, *self.git_urls()]:
            host = httpx.URL(u).host if "://" in u else ""
            if "://" in u:
                assert host in BRAND_HOSTS, u
            if host == "github.com":
                assert httpx.URL(u).path.removesuffix(".git") == f"/{REPO}", u
        assert self.sockets == []  # nothing left the process except through the transports


@pytest.fixture
def wire(monkeypatch, tmp_path):
    w = Wire()

    async def handle_async(_transport, request):
        return w.respond(request)

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", handle_async)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", lambda _t, r: w.respond(r))
    for mod in (gallery_client, feed_client, analytics):
        monkeypatch.setattr(mod, "_TRANSPORT", None)  # the real transports, recorded above

    # The backstop under every client: a TCP connect or a name lookup is logged and refused.
    real_connect = socket.socket.connect

    def connect(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            w.sockets.append(f"connect {address!r}")
            raise ConnectionRefusedError("the recording wire allows no network")
        return real_connect(sock, address)

    def getaddrinfo(host, *a, **k):
        w.sockets.append(f"lookup {host!r}")
        raise socket.gaierror("the recording wire allows no network")

    monkeypatch.setattr(socket.socket, "connect", connect)
    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)

    # git: a wrapper first on PATH logs every argument and serves the brand's repository from a
    # local remote. The URL it was asked for is what's recorded; any other remote fails as an
    # unreachable one would.
    real_git = shutil.which("git")
    bindir = tmp_path / "bin"
    bindir.mkdir()
    log = tmp_path / "git.log"
    remote = tmp_path / "remote"
    (bindir / "git").write_text(
        "#!/bin/sh\n"
        f"for a do printf '%s\\n' \"$a\" >> '{log}'; done\n"
        "for a do\n"
        "  shift\n"
        # Any other remote URL is refused here, so a test never reaches the real network.
        f"  case $a in '{REPO_URL}') a='{remote}' ;; *://*|git@*) exit 128 ;; esac\n"
        '  set -- "$@" "$a"\n'
        "done\n"
        f"exec '{real_git}' \"$@\"\n"
    )
    os.chmod(bindir / "git", 0o755)
    monkeypatch.setenv("PATH", f"{bindir}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")

    def git_urls() -> list[str]:
        if not log.exists():
            return []
        args = log.read_text().splitlines()
        return [a for a in args if "://" in a or a.startswith("git@")]

    w.remote = remote
    w.git_urls = git_urls
    return w


@pytest.fixture
def northwind(tmp_path, monkeypatch, wire):
    """A renamed deck whose pack names every service, with real keys for every authority."""
    monkeypatch.delenv("AGENT_SESSIONS_REPO", raising=False)
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "brand-state"))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGIN_STATE_DIR", str(tmp_path / "pstate"))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGINS_DIR", str(tmp_path / "plugins"))
    home = tmp_path / "home"
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(home))
    monkeypatch.setenv("AGENT_SESSIONS_ANALYTICS", "1")
    # The bundled BattleLab keys exist and are pinned, so a fallback to them would show.
    keys = {n: tff._key(tmp_path, n) for n in ("bl-feed", "nw-feed", "nw-fresh")}
    (tmp_path / "git").mkdir()
    world = tiv.World(tmp_path / "git")
    shutil.copytree(world.remote, wire.remote, symlinks=True)
    bundled = tmp_path / "bundled-feed-signers"
    bundled.write_text(f"{feed.PRINCIPAL} {keys['bl-feed'].with_suffix('.pub').read_text()}")
    monkeypatch.setattr(feed, "SIGNERS", bundled)
    trust = {
        "feed-signers": f"{feed.PRINCIPAL} {keys['nw-feed'].with_suffix('.pub').read_text()}",
        "freshness-signers": (
            f"{freshness.PRINCIPAL} {keys['nw-fresh'].with_suffix('.pub').read_text()}"
        ),
        "release-signers": tiv._signer_line(world.k_new) + "\n",
    }
    toml = tbe.RENAMED + tbe._eps(
        relay=RELAY,
        gallery=GALLERY,
        plugin_feed=FEED,
        freshness=FRESH,
        updates_repo=REPO,
        analytics=COLLECTOR,
        analytics_website_id="0d6c1f3e-77aa-4b3c-9e21-5a8b0c4d2e11",
    )
    pack = tbe._pack(tmp_path / "pack", toml, trust)
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    brand.reset()
    brand.init()
    # An install layout: the installed release's own install.sh answers the signature check.
    (home / "current" / "src").mkdir(parents=True)
    shutil.copy(tiv.INSTALL_SH, home / "current" / "src" / "install.sh")
    monkeypatch.setattr(update, "get_version", lambda: "0.1.0")
    monkeypatch.setattr(analytics, "get_version", lambda: "0.21.0")

    class N:
        pass

    n = N()
    n.keys, n.world, n.wire = keys, world, wire

    def sign(key, data, namespace=feed.NAMESPACE):
        return tff._sign(keys[key], data, namespace)

    n.sign = sign
    n.retag = lambda: (
        shutil.rmtree(wire.remote),
        shutil.copytree(world.remote, wire.remote, symlinks=True),
    )
    yield n
    brand.reset()


def _cut(sequence=1, *, long=True) -> bytes:
    now = int(time.time())
    doc = tpf.document(sequence)
    doc["issued_at"] = now - 60
    doc["expires_at"] = now + (60 * 86400 if long else 86400)
    return feed.canonical(doc)


def _statement(data: bytes, sequence=1) -> bytes:
    now = int(time.time())
    doc = json.loads(data)
    return tff.stmt(data, doc, sequence=sequence, issued=now - 30, expires=now + 2 * 86400)


def _serve_statement(n, data: bytes, *, key="nw-fresh") -> None:
    s = _statement(data)
    digest = hashlib.sha256(s).hexdigest()
    sequence = json.loads(s)["statement_sequence"]
    base = f"{FRESH}/agents"
    n.wire.answers[f"{base}/current.json"] = httpx.Response(
        200, content=feed.canonical({"sequence": sequence, "digest": digest})
    )
    rel = f"{base}/releases/{sequence}-{digest}"
    n.wire.answers[f"{rel}/statement.json"] = httpx.Response(200, content=s)
    n.wire.answers[f"{rel}/statement.json.sig"] = httpx.Response(
        200, content=n.sign(key, s, freshness.NAMESPACE)
    )


def _serve_feed(n, data: bytes, *, key="nw-feed") -> None:
    n.wire.answers[f"{FEED}/plugin-feed.json"] = httpx.Response(200, content=data)
    n.wire.answers[f"{FEED}/plugin-feed.json.sig"] = httpx.Response(200, content=n.sign(key, data))


def _redirect(to: str) -> httpx.Response:
    return httpx.Response(302, headers={"location": to})


# ---- the plugin feed and its freshness statements ------------------------------------------------


def test_a_long_feed_cut_with_its_statement_comes_only_from_the_brand(northwind):
    data = _cut()
    _serve_feed(northwind, data)
    _serve_statement(northwind, data)
    got = asyncio.run(feed_client.refresh())
    assert got.sequence == 1
    assert northwind.wire.http == [
        f"{FEED}/plugin-feed.json",
        f"{FEED}/plugin-feed.json.sig",
        f"{FRESH}/agents/current.json",
        # Derived from the brand's own pointer: under the brand's origin, never another host.
        *[u for u in northwind.wire.http if "/agents/releases/" in u],
    ]
    assert len([u for u in northwind.wire.http if "/agents/releases/" in u]) == 2
    northwind.wire.assert_only_the_brand()


@pytest.mark.parametrize("to", BATTLELAB)
def test_a_feed_redirect_to_battlelab_is_never_followed(northwind, to):
    northwind.wire.answers[f"{FEED}/plugin-feed.json"] = _redirect(to)
    with pytest.raises(feed.FeedError, match="redirect"):
        asyncio.run(feed_client.refresh())
    assert northwind.wire.http == [f"{FEED}/plugin-feed.json"]
    northwind.wire.assert_only_the_brand()


@pytest.mark.parametrize("key", ["bl-feed", "nw-fresh"], ids=["battlelab-key", "freshness-key"])
def test_a_feed_cut_signed_by_another_key_is_refused_without_a_fallback(northwind, key):
    data = _cut(long=False)
    _serve_feed(northwind, data, key=key)
    with pytest.raises(feed.FeedError, match="trusted plugin-feed signer"):
        asyncio.run(feed_client.refresh())
    northwind.wire.assert_only_the_brand()
    assert northwind.wire.http == [f"{FEED}/plugin-feed.json", f"{FEED}/plugin-feed.json.sig"]


def test_a_long_cut_whose_statement_is_signed_by_the_feed_key_is_refused(northwind):
    data = _cut()
    _serve_feed(northwind, data)
    _serve_statement(northwind, data, key="nw-feed")
    with pytest.raises(feed.FeedError):
        asyncio.run(feed_client.refresh())
    northwind.wire.assert_only_the_brand()


@pytest.mark.parametrize("to", BATTLELAB[:2])
def test_a_freshness_pointer_redirect_or_an_unreachable_service_asks_nobody_else(northwind, to):
    data = _cut()
    _serve_feed(northwind, data)
    northwind.wire.answers[f"{FRESH}/agents/current.json"] = _redirect(to)
    with pytest.raises(feed.FeedError):
        asyncio.run(feed_client.refresh())
    northwind.wire.answers[f"{FRESH}/agents/current.json"] = httpx.ConnectError("down")
    with pytest.raises(feed.FeedError):
        asyncio.run(feed_client.refresh())
    northwind.wire.assert_only_the_brand()
    assert to not in northwind.wire.http


def test_an_unreachable_feed_server_is_not_replaced_by_github(northwind):
    northwind.wire.answers[f"{FEED}/plugin-feed.json"] = httpx.ConnectError("down")
    with pytest.raises(feed.FeedError, match="transport failed"):
        asyncio.run(feed_client.refresh())
    for status in (404, 500, 503):
        northwind.wire.answers[f"{FEED}/plugin-feed.json"] = httpx.Response(status)
        with pytest.raises(feed.FeedError):
            asyncio.run(feed_client.refresh())
    assert set(northwind.wire.http) == {f"{FEED}/plugin-feed.json"}
    northwind.wire.assert_only_the_brand()


# ---- the gallery ---------------------------------------------------------------------------------


def _serve_gallery(n, index: bytes, signature: bytes) -> str:
    digest = hashlib.sha256(index).hexdigest()
    n.wire.answers[f"{GALLERY}/current.json"] = httpx.Response(
        200, content=feed.canonical({"sequence": 7, "digest": digest})
    )
    url = f"{GALLERY}/releases/7-{digest}/gallery-index.json"
    n.wire.answers[url] = httpx.Response(200, content=index)
    n.wire.answers[url + ".sig"] = httpx.Response(200, content=signature)
    return url


@pytest.mark.parametrize("key", ["bl-feed", "nw-fresh"], ids=["battlelab-key", "freshness-key"])
def test_the_gallery_reads_its_derived_index_from_the_brand_and_refuses_a_foreign_key(
    northwind, key
):
    index = b'{"contract": 1}'
    url = _serve_gallery(northwind, index, northwind.sign(key, index))
    with pytest.raises(gallery_client.contract.GalleryError):
        asyncio.run(gallery_client.refresh())
    assert northwind.wire.http == [f"{GALLERY}/current.json", url, url + ".sig"]
    northwind.wire.assert_only_the_brand()


@pytest.mark.parametrize("to", BATTLELAB)
def test_a_gallery_redirect_to_battlelab_is_never_followed(northwind, to):
    northwind.wire.answers[f"{GALLERY}/current.json"] = _redirect(to)
    with pytest.raises(gallery_client.Unreachable):
        asyncio.run(gallery_client.refresh())
    northwind.wire.answers[f"{GALLERY}/current.json"] = httpx.ConnectError("down")
    with pytest.raises(gallery_client.Unreachable):
        asyncio.run(gallery_client.refresh())
    assert set(northwind.wire.http) == {f"{GALLERY}/current.json"}
    northwind.wire.assert_only_the_brand()


# ---- usage analytics -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    "answer",
    [
        httpx.Response(200, json={"ok": True}),
        _redirect(BATTLELAB[1]),
        httpx.Response(500),
        httpx.ConnectError("down"),
    ],
    ids=["delivered", "redirect", "server-error", "unreachable"],
)
def test_a_report_goes_to_the_brands_collector_and_nowhere_else(northwind, monkeypatch, answer):
    monkeypatch.setattr(prefs, "utc_today", lambda: "2026-12-21")
    analytics.set_consent(True)
    northwind.wire.answers[COLLECTOR] = answer
    analytics.send_once()
    assert northwind.wire.http == [COLLECTOR]
    northwind.wire.assert_only_the_brand()


# ---- updates, the changelog and the installer ----------------------------------------------------


def test_the_update_path_and_the_installers_check_reach_only_the_brands_repository(northwind):
    w = northwind.world
    w.tag("v999.0.0", w.k_new)  # signed by the brand's release key
    northwind.retag()
    info = update.check()
    assert info["latest"] == "v999.0.0"
    tag, commit, why = update.select_signed_target(update._repo_url())
    assert (tag, why) == ("v999.0.0", "v999.0.0: signed by a trusted release key"), why
    assert commit
    changelog_feed.refresh(force=True)
    urls = northwind.wire.git_urls()
    assert urls and set(urls) == {REPO_URL}  # ls-remote, the installer's fetch, the changelog
    northwind.wire.assert_only_the_brand()


@pytest.mark.parametrize(
    ("key", "says"),
    [("k_old", "does not trust"), ("k_evil", "does not trust"), (None, "no signature")],
    ids=["battlelabs-key", "another-key", "unsigned"],
)
def test_a_refused_release_asks_no_other_repository(northwind, key, says):
    w = northwind.world
    if key is None:
        w.tag("v999.0.0", lightweight=True)
    else:
        w.tag("v999.0.0", getattr(w, key))
    northwind.retag()
    tag, commit, why = update.select_signed_target(update._repo_url())
    assert (tag, commit) == (None, None) and says in why, why
    assert set(northwind.wire.git_urls()) == {REPO_URL}
    northwind.wire.assert_only_the_brand()


def test_a_missing_brand_repository_is_not_replaced_by_battlelabs(northwind):
    shutil.rmtree(northwind.wire.remote)  # the brand's repository answers nothing
    assert update.check()["latest"] is None
    assert update.select_signed_target(update._repo_url())[0] is None
    assert set(northwind.wire.git_urls()) == {REPO_URL}
    northwind.wire.assert_only_the_brand()


def test_the_installer_alone_under_the_brands_signers_fetches_only_the_given_repository(
    northwind, tmp_path
):
    """What ``install.sh --verify-release --signers`` reaches, run as the app runs it, on a
    success and on each refusal (an untrusted signer, a symlinked or missing signer list)."""
    w = northwind.world
    w.tag("v1.0.0", w.k_new)
    w.tag("v1.1.0", w.k_old)
    northwind.retag()
    signers = tmp_path / "brand-release-signers"
    signers.write_text(tiv._signer_line(w.k_new) + "\n")
    link = tmp_path / "linked-signers"
    link.symlink_to(signers)
    inst = northwind.wire.remote.parent / "home" / "current" / "src" / "install.sh"
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(tmp_path),
        "LC_ALL": "C",
        "GIT_CONFIG_NOSYSTEM": "1",
        "AGENT_SESSIONS_REPO": REPO_URL,
    }
    results = {}
    for tag, path in (
        ("v1.0.0", signers),
        ("v1.1.0", signers),
        ("v1.0.0", link),
        ("v1.0.0", tmp_path / "missing"),
        ("v9.9.9", signers),  # no such tag on the brand's repository
    ):
        r = subprocess.run(
            ["sh", str(inst), "--verify-release", tag, "--signers", str(path)],
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        results[(tag, path.name)] = r.returncode
    assert results == {
        ("v1.0.0", "brand-release-signers"): 0,
        ("v1.1.0", "brand-release-signers"): 3,
        ("v1.0.0", "linked-signers"): 1,
        ("v1.0.0", "missing"): 1,
        ("v9.9.9", "brand-release-signers"): 1,
    }
    assert set(northwind.wire.git_urls()) == {REPO_URL}
    northwind.wire.assert_only_the_brand()


def test_the_installer_the_updater_spawns_is_told_only_the_brands_repository(
    northwind, monkeypatch
):
    w = northwind.world
    w.tag("v999.0.0", w.k_new)
    northwind.retag()
    spawned = []

    class Popen:
        def __init__(self, argv, env=None, **_k):
            spawned.append((argv, env))

        def poll(self):
            return None

    # Only the spawn is replaced: the checks before it run git and the installer for real.
    monkeypatch.setattr(
        update, "subprocess", SimpleNamespace(**{**vars(subprocess), "Popen": Popen})
    )
    monkeypatch.setattr(update, "_seed_progress", lambda _s: None)
    assert update.apply() is True
    ((argv, env),) = spawned
    assert env["AGENT_SESSIONS_REPO"] == REPO_URL
    assert Path(env[update.SIGNERS_ENV]).read_bytes() == (
        brand.current().trust["release-signers"].data
    )
    assert stat.S_IMODE(os.stat(env[update.SIGNERS_ENV]).st_mode) == 0o600
    # What the updater put in the installer's environment; the rest is the service's own (on a CI
    # runner, its GITHUB_* variables name the forge it runs on).
    told = {k: v for k, v in env.items() if os.environ.get(k) != v}
    assert "AGENT_SESSIONS_REPO" in told
    assert not [v for v in told.values() if _battlelab(v)]
    northwind.wire.assert_only_the_brand()


# ---- a renamed deck that names nothing -------------------------------------------------------


def test_a_renamed_deck_naming_no_service_attempts_nothing_anywhere(tmp_path, monkeypatch, wire):
    monkeypatch.delenv("AGENT_SESSIONS_REPO", raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "brand-state"))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGIN_STATE_DIR", str(tmp_path / "pstate"))
    home = tmp_path / "home"
    (home / "current" / "src").mkdir(parents=True)
    shutil.copy(tiv.INSTALL_SH, home / "current" / "src" / "install.sh")
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(home))
    monkeypatch.setenv("AGENT_SESSIONS_ANALYTICS", "1")
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(tbe._pack(tmp_path / "pack", tbe.RENAMED)))
    brand.reset()
    brand.init()
    try:
        with pytest.raises(feed.FeedError, match="not available"):
            asyncio.run(feed_client.refresh())
        with pytest.raises(gallery_client.contract.GalleryError, match="not available"):
            asyncio.run(gallery_client.refresh())
        client = httpx.AsyncClient()
        assert asyncio.run(freshness_client.fetch(client, "agents")) is None
        assert analytics.recipient() is None
        analytics.send_once()
        assert update.check()["edition_off"] is True
        assert update.apply() is False
        assert changelog_feed.refresh(force=True) is False
        assert wire.attempts() == [] and wire.git_urls() == []
    finally:
        brand.reset()


# ---- the wire itself ---------------------------------------------------------------------------


def test_the_wire_sees_battlelab_when_a_client_does_go_there(tmp_path, monkeypatch, wire):
    """The negative control: in the stock edition the same clients do reach BattleLab's
    services, and the wire records each attempt, so an empty verdict above means something."""
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.delenv("AGENT_SESSIONS_REPO", raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "brand-state"))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGIN_STATE_DIR", str(tmp_path / "pstate"))
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path / "home"))
    brand.reset()
    try:
        with pytest.raises(feed.FeedError):
            asyncio.run(feed_client.refresh())
        with pytest.raises(gallery_client.Unreachable):
            asyncio.run(gallery_client.refresh())
        update.latest_ref("stable", update._repo_url())
        assert feed_client.LATEST in wire.http
        assert f"{gallery_client.BASE}/current.json" in wire.http
        assert update._DEFAULT_REPO in wire.git_urls()
        with pytest.raises(AssertionError):
            wire.assert_only_the_brand()
        # And the socket backstop: a client that bypassed the transports is caught too.
        with pytest.raises(OSError):
            socket.create_connection(("battlelabos.com", 443), timeout=1)
        assert any("battlelabos.com" in a for a in wire.sockets)
    finally:
        brand.reset()
