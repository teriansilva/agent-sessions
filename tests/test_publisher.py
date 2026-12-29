"""The gallery, the plugin feed and freshness re-pointed by the brand (#2551 W6): each verifies
against the brand's own trust roots and never a bundled BattleLab key in a renamed instance, keeps
its evidence in a scope bound to (endpoint, trust fingerprints), and fetches only from the brand's
own origins. Real ssh-keygen signatures; every request goes through a recording transport."""

from __future__ import annotations

import asyncio
import hashlib
import json

import httpx
import pytest

import test_brand_endpoints as tbe
import test_feed_freshness as tff
from agent_sessions import brand, publisher
from agent_sessions.gallery import contract as gallery_contract
from agent_sessions.gallery import gallery_client
from agent_sessions.gallery import storage as gallery_storage
from agent_sessions.plugins import feed, feed_client, freshness, freshness_client, storage

NOW = tff.NOW
FEED = tbe.FEED
FRESH = tbe.FRESH
GALLERY = "https://gallery.northwind.example/v1"
BATTLELAB_HOSTS = ("superstatus.io", "battlelabos.com", "github.com", "githubusercontent.com")


@pytest.fixture
def world(tmp_path, monkeypatch):
    """BattleLab's bundled keys (pinned as today), the partner's keys, and a brand switch."""
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "brand-state"))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGIN_STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setenv("AGENT_SESSIONS_PLUGINS_DIR", str(tmp_path / "plugins"))
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path / "home"))
    keys = {n: tff._key(tmp_path, n) for n in ("bl-release", "bl-fresh", "nw-feed", "nw-fresh")}

    def line(principal, key):
        return f"{principal} {key.with_suffix('.pub').read_text()}"

    bundled_feed = tmp_path / "bundled-feed-signers"
    bundled_feed.write_text(line(feed.PRINCIPAL, keys["bl-release"]))
    bundled_fresh = tmp_path / "bundled-freshness-signers"
    bundled_fresh.write_text(line(freshness.PRINCIPAL, keys["bl-fresh"]))
    monkeypatch.setattr(feed, "SIGNERS", bundled_feed)
    monkeypatch.setattr(feed, "CATALOG_SIGNERS", tmp_path / "no-catalog-signers")
    monkeypatch.setattr(freshness, "SIGNERS", bundled_fresh)
    n = {"i": 0}

    class W:
        def sign(self, key, data, namespace=feed.NAMESPACE):
            return tff._sign(keys[key], data, namespace)

        def trust(self, *, feed_key="nw-feed", fresh_key="nw-fresh"):
            return {
                "feed-signers": line(feed.PRINCIPAL, keys[feed_key]),
                "freshness-signers": line(freshness.PRINCIPAL, keys[fresh_key]),
            }

        def use(self, toml=None, trust=None):
            if toml is None:
                monkeypatch.delenv(brand.EDITION_ENV, raising=False)
                monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
            else:
                n["i"] += 1
                pack = tbe._pack(tmp_path / f"pack{n['i']}", toml, trust)
                monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
                monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
            brand.reset()
            return brand.current()

    yield W()
    brand.reset()


FEED_TOML = tbe.RENAMED + tbe._eps(plugin_feed=FEED, freshness=FRESH)
GALLERY_TOML = tbe.RENAMED + tbe._eps(gallery=GALLERY, freshness=FRESH)


def _short_cut(sequence=1):
    return tff.cut(sequence, long=False)[0]


# --- whose keys -------------------------------------------------------------------------------


def test_the_stock_edition_verifies_with_the_bundled_keys_in_the_old_places(world):
    world.use(None)
    assert publisher.scope("plugin_feed") == "" and publisher.scope("gallery") == ""
    assert feed.signers()[0] == feed.SIGNERS
    assert feed.state_name() == "feed.json"
    data = _short_cut()
    feed.accept(data, world.sign("bl-release", data), now=NOW)
    assert (storage.root() / "feed.json").exists()


def test_a_brand_feed_verifies_with_its_own_key_and_never_battlelabs(world):
    world.use(FEED_TOML, world.trust())
    data = _short_cut()
    with pytest.raises(feed.FeedError, match="trusted plugin-feed signer"):
        feed.accept(data, world.sign("bl-release", data), now=NOW)
    snapshot = feed.accept(data, world.sign("nw-feed", data), now=NOW)
    assert feed.current(now=NOW).digest == snapshot.digest
    # The verifier read the brand's private copy, not the pack file and not the bundled file.
    release, catalog = feed.signers()
    assert release.parent == brand.state_dir() / "trust.d"
    assert release.read_bytes() == brand.current().trust["feed-signers"].data
    assert catalog.read_bytes() == b""  # no catalog-signers: catalog signatures are refused


def test_a_renamed_instance_without_trust_roots_refuses_even_battlelabs_signature(world):
    world.use(tbe.RENAMED)
    data = _short_cut()
    with pytest.raises(feed.FeedError, match="trusted plugin-feed signer"):
        feed.verify(data, world.sign("bl-release", data))
    s = tff.stmt(data, json.loads(data))
    with pytest.raises(freshness.FreshnessError, match="trusted freshness signer"):
        freshness.verify(s, world.sign("bl-fresh", s, freshness.NAMESPACE))


def test_each_brand_authority_verifies_only_its_own_kind(world):
    world.use(FEED_TOML, world.trust())
    data, doc = tff.cut()
    s = tff.stmt(data, doc)
    # The feed key signing a freshness statement, in either namespace, is refused.
    for signature in (
        world.sign("nw-feed", s, freshness.NAMESPACE),
        world.sign("nw-feed", s),
    ):
        with pytest.raises(freshness.FreshnessError, match="trusted freshness signer"):
            freshness.verify(s, signature)
    # The freshness key signing a content cut is refused.
    with pytest.raises(feed.FeedError, match="trusted plugin-feed signer"):
        feed.verify(data, world.sign("nw-fresh", data))
    # And the right pair admits a long cut.
    snapshot = feed.accept(
        data,
        world.sign("nw-feed", data),
        statement=(s, world.sign("nw-fresh", s, freshness.NAMESPACE), _pointer(s)),
        now=NOW,
    )
    assert feed.fresh(snapshot, now=NOW)


def _pointer(statement: bytes) -> dict:
    return {
        "sequence": json.loads(statement)["statement_sequence"],
        "digest": hashlib.sha256(statement).hexdigest(),
    }


# --- whose state ------------------------------------------------------------------------------


def test_stock_then_partner_starts_fresh_and_leaves_the_stock_evidence_alone(world):
    world.use(None)
    stock_cut = _short_cut(5)
    feed.accept(stock_cut, world.sign("bl-release", stock_cut), now=NOW)

    world.use(FEED_TOML, world.trust())
    assert feed.state_name() != "feed.json"
    assert feed.historical() is None  # nothing of BattleLab's read under the partner
    partner = _short_cut(1)  # a lower sequence than the stock floor: its own space
    feed.accept(partner, world.sign("nw-feed", partner), now=NOW)
    assert feed.current(now=NOW).sequence == 1

    world.use(None)
    assert feed.current(now=NOW).sequence == 5


def test_an_unchanged_brand_keeps_its_floor_across_a_reload(world):
    world.use(FEED_TOML, world.trust())
    scope = publisher.scope("plugin_feed")
    data = _short_cut(3)
    feed.accept(data, world.sign("nw-feed", data), now=NOW)
    brand.reset()  # what a restart does: the snapshot is built again from the same pack
    assert publisher.scope("plugin_feed") == scope
    older = _short_cut(2)
    with pytest.raises(feed.FeedError, match="backwards"):
        feed.accept(older, world.sign("nw-feed", older), now=NOW)


def test_rotating_the_freshness_key_alone_starts_a_new_scope(world):
    world.use(FEED_TOML, world.trust())
    first = publisher.scope("plugin_feed"), publisher.scope("gallery")
    world.use(FEED_TOML, world.trust(fresh_key="bl-fresh"))
    second = publisher.scope("plugin_feed"), publisher.scope("gallery")
    assert first[0] != second[0] and first[1] != second[1]


@pytest.mark.parametrize(
    "other",
    [
        tbe.RENAMED + tbe._eps(plugin_feed="https://other.northwind.example/feed", freshness=FRESH),
        tbe.RENAMED + tbe._eps(plugin_feed=FEED, freshness="https://other.northwind.example/f"),
    ],
    ids=["feed-endpoint", "freshness-endpoint"],
)
def test_another_endpoint_is_another_scope(world, other):
    world.use(FEED_TOML, world.trust())
    first = publisher.scope("plugin_feed")
    world.use(other, world.trust())
    assert publisher.scope("plugin_feed") != first


def test_the_feed_key_rotated_is_another_scope(world):
    world.use(FEED_TOML, world.trust())
    first = publisher.scope("plugin_feed")
    world.use(FEED_TOML, world.trust(feed_key="bl-release"))
    assert publisher.scope("plugin_feed") != first


def test_a_renamed_instance_without_endpoints_never_reads_the_stock_scope(world):
    world.use(tbe.RENAMED)
    assert publisher.scope("plugin_feed") not in ("", None)
    assert publisher.scope("gallery") not in ("", None)


def test_the_gallery_evidence_lives_in_its_publishers_scope(world):
    world.use(None)
    stock_root = gallery_storage.root()
    assert stock_root.name == "gallery-state"
    world.use(GALLERY_TOML, world.trust())
    scoped = gallery_storage.root()
    assert scoped.parent == stock_root and scoped.name == publisher.scope("gallery")


# --- where it fetches -------------------------------------------------------------------------


class Recorder:
    def __init__(self, answers: dict[str, httpx.Response] | None = None):
        self.urls: list[str] = []
        self.answers = answers or {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.urls.append(str(request.url))
        return self.answers.get(str(request.url), httpx.Response(404))

    def battlelab(self) -> list[str]:
        return [u for u in self.urls if any(h in httpx.URL(u).host for h in BATTLELAB_HOSTS)]


def test_the_brand_feed_is_read_from_its_own_base_without_redirects(world, monkeypatch):
    world.use(FEED_TOML, world.trust())
    data = _short_cut()
    rec = Recorder(
        {
            f"{FEED}/plugin-feed.json": httpx.Response(200, content=data),
            f"{FEED}/plugin-feed.json.sig": httpx.Response(
                200, content=world.sign("nw-feed", data)
            ),
        }
    )
    monkeypatch.setattr(feed_client, "_TRANSPORT", httpx.MockTransport(rec))

    async def go():
        async with feed_client.open_client() as client:
            return await feed_client.fetch_pair(client)

    tag, got, _sig = asyncio.run(go())
    assert (tag, got) == ("", data)
    assert rec.urls == [f"{FEED}/plugin-feed.json", f"{FEED}/plugin-feed.json.sig"]

    moved = Recorder(
        {
            f"{FEED}/plugin-feed.json": httpx.Response(
                302, headers={"location": "https://release-assets.githubusercontent.com/x"}
            )
        }
    )
    monkeypatch.setattr(feed_client, "_TRANSPORT", httpx.MockTransport(moved))
    with pytest.raises(feed.FeedError, match="redirect"):
        asyncio.run(go())
    assert moved.battlelab() == []


def test_a_brand_feed_failure_names_its_server_not_github(world, monkeypatch):
    world.use(FEED_TOML, world.trust())
    monkeypatch.setattr(feed_client, "_TRANSPORT", httpx.MockTransport(Recorder()))

    async def go():
        async with feed_client.open_client() as client:
            return await feed_client.fetch_pair(client)

    with pytest.raises(feed_client.Unavailable, match="plugin feed's server answered HTTP 404"):
        asyncio.run(go())


def test_a_renamed_instance_without_a_feed_makes_no_request(world, monkeypatch):
    world.use(tbe.RENAMED)
    rec = Recorder()
    monkeypatch.setattr(feed_client, "_TRANSPORT", httpx.MockTransport(rec))
    with pytest.raises(feed.FeedError, match="not available"):
        asyncio.run(feed_client.refresh())
    with pytest.raises(gallery_contract.GalleryError, match="not available"):
        gallery_client.base()
    client = httpx.AsyncClient(transport=httpx.MockTransport(rec))
    assert asyncio.run(freshness_client.fetch(client, "agents")) is None
    assert rec.urls == []


def test_freshness_statements_come_from_the_brands_service(world):
    world.use(GALLERY_TOML, world.trust())
    rec = Recorder()
    client = httpx.AsyncClient(transport=httpx.MockTransport(rec))
    assert asyncio.run(freshness_client.fetch(client, "gallery")) is None
    assert rec.urls == [f"{FRESH}/gallery/current.json"]


def test_the_gallery_reads_the_brands_origin(world, monkeypatch):
    world.use(GALLERY_TOML, world.trust())
    assert gallery_client.base() == GALLERY
    rec = Recorder()
    monkeypatch.setattr(gallery_client, "_TRANSPORT", httpx.MockTransport(rec))
    with pytest.raises(gallery_client.Unreachable):
        asyncio.run(gallery_client.refresh())
    assert rec.urls == [f"{GALLERY}/current.json"]
    world.use(None)
    assert gallery_client.base() == gallery_client.BASE
