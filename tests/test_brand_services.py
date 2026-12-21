"""Settings → About → Services (#2551 W6): each row comes from the call its feature makes, so the
list never claims a service the feature doesn't use; trust files are named with their
fingerprints, and a pack the service user could change gets the note."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import test_brand_endpoints as tbe
from agent_sessions import brand, brand_services
from agent_sessions.main import create_app

REPO = "northwind/ops"
RELAY = "wss://relay.northwind.example/relay/ws"
COLLECTOR = "https://stats.northwind.example/api/send"


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.delenv("AGENT_SESSIONS_REPO", raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield
    brand.reset()


def _rows(b=None) -> dict[str, dict]:
    return {r["key"]: r for r in brand_services.services(b)["services"]}


def _full_pack(tmp_path):
    toml = tbe.RENAMED + tbe._eps(
        relay=RELAY,
        plugin_feed=tbe.FEED,
        freshness=tbe.FRESH,
        updates_repo=REPO,
        analytics=COLLECTOR,
        analytics_website_id="site-1",
    )
    trust = {
        "feed-signers": tbe.signers("plugin-feed"),
        "freshness-signers": tbe.signers("freshness@nw", 1),
        "release-signers": tbe.signers("release@nw", 2),
    }
    return tbe._pack(tmp_path / "pack", toml, trust)


def test_the_stock_edition_lists_battlelabs_services():
    rows = _rows()
    assert {r["state"] for r in rows.values()} == {"battlelab"}
    assert all(r["trust"] == [] for r in rows.values())
    assert brand_services.services()["trust_note"] is False


def test_a_renamed_deck_without_services_lists_them_off(tmp_path, monkeypatch):
    pack = tbe._pack(tmp_path / "pack", tbe.RENAMED)
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    rows = _rows()
    assert rows["relay"]["state"] == "install"  # only the unit can name one; the app can't see it
    for key in ("plugin_feed", "freshness", "updates_repo", "gallery", "analytics"):
        assert rows[key]["state"] == "off", key
        assert rows[key]["url"] is None


def test_a_brand_service_names_its_url_and_trust_files(tmp_path, monkeypatch):
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(_full_pack(tmp_path)))
    b = brand.current()
    rows = _rows()
    assert rows["relay"] == {
        "key": "relay",
        "name": brand.SERVICE_NAMES["relay"],
        "state": "brand",
        "url": RELAY,
        "trust": [],
    }
    assert rows["plugin_feed"]["url"] == tbe.FEED
    assert rows["plugin_feed"]["trust"] == [
        {"file": "trust/feed-signers", "fingerprint": b.trust["feed-signers"].fingerprint}
    ]
    assert rows["freshness"]["trust"][0]["file"] == "trust/freshness-signers"
    assert rows["updates_repo"]["state"] == "brand" and rows["updates_repo"]["url"] == REPO
    assert rows["updates_repo"]["trust"][0]["fingerprint"] == b.trust["release-signers"].fingerprint
    assert rows["analytics"] == {
        "key": "analytics",
        "name": brand.SERVICE_NAMES["analytics"],
        "state": "brand",
        "url": COLLECTOR,
        "trust": [],
    }
    assert rows["gallery"]["state"] == "off"
    # The test pack belongs to the test user, not root: the service user could change it.
    assert brand_services.services()["trust_note"] is True


def test_an_installs_own_repo_reads_as_the_installs(tmp_path, monkeypatch):
    pack = tbe._pack(tmp_path / "pack", tbe.RENAMED)
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    monkeypatch.setenv("AGENT_SESSIONS_REPO", "https://git.northwind.example/ops/deck.git")
    row = _rows()["updates_repo"]
    assert row["state"] == "install" and row["url"] == "https://git.northwind.example/ops/deck.git"


def test_a_root_owned_pack_needs_no_note(tmp_path, monkeypatch):
    pack = _full_pack(tmp_path)
    real_lstat, real_fstat = brand.os.lstat, brand.os.fstat

    def as_root(st):
        fields = {k: getattr(st, k) for k in dir(st) if k.startswith("st_")}
        return SimpleNamespace(**{**fields, "st_uid": 0})

    def lstat(p, *a, **k):
        st = real_lstat(p, *a, **k)
        return as_root(st) if str(p).startswith(str(pack)) else st

    def fstat(fd):
        return as_root(real_fstat(fd))

    monkeypatch.setattr(brand.os, "lstat", lstat)
    monkeypatch.setattr(brand.os, "fstat", fstat)
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    b = brand.current()
    assert all(t.protected for t in b.trust.values())
    assert brand_services.services()["trust_note"] is False


def test_the_route_is_the_operators_and_read_only(auth_cfg):
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    assert client.get("/api/brand/services").status_code == 401
    client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    r = client.get("/api/brand/services")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    assert [row["key"] for row in r.json()["services"]] == [
        "relay",
        "plugin_feed",
        "freshness",
        "updates_repo",
        "manual",
        "gallery",
        "analytics",
    ]
