"""White-label "Make it yours" (#2636, #2551 W5): `brand_wizard_due` in `/api/config` and the
`brand_wizard_seen` pref behind it — due only on a white-label install until acknowledged, the
first acknowledgement kept, and the write guarded like every other `/api/prefs` key."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from agent_sessions import brand, brand_store, prefs
from agent_sessions.main import create_app


def _client(cfg):
    return TestClient(create_app(cfg), base_url="https://testserver")


def _login(c, cfg) -> str:
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return c.get("/api/config").json()["csrf"]


def _post(c, cfg, csrf, payload, **headers):
    h = {"X-CSRF-Token": csrf, "Origin": cfg.origin, **headers}
    return c.post("/api/prefs", json=payload, headers=h)


def _stored(path: Path) -> object:
    return json.loads(path.read_text()).get("brand_wizard_seen") if path.exists() else None


@pytest.fixture
def prefs_path(tmp_home, monkeypatch):
    p = tmp_home / ".config" / "as" / "prefs.json"
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(p))
    return p


@pytest.fixture
def edition(tmp_path, monkeypatch):
    """Sets the edition (and an empty brand state) for one test; the brand snapshot is reset."""
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "brand-state"))

    def use(name: str | None) -> None:
        if name is None:
            monkeypatch.delenv(brand.EDITION_ENV, raising=False)
        else:
            monkeypatch.setenv(brand.EDITION_ENV, name)
        brand.reset()

    yield use
    brand.reset()


@pytest.mark.parametrize("name", [None, "battlelab"])
def test_the_stock_edition_is_never_due(prefs_path, auth_cfg, edition, name):
    edition(name)
    c = _client(auth_cfg)
    _login(c, auth_cfg)
    assert c.get("/api/config").json()["brand_wizard_due"] is False


def test_a_white_label_install_is_due_until_acknowledged_then_never_again(
    prefs_path, auth_cfg, edition
):
    edition("whitelabel")
    c = _client(auth_cfg)
    csrf = _login(c, auth_cfg)
    assert c.get("/api/config").json()["brand_wizard_due"] is True

    r = _post(c, auth_cfg, csrf, {"brand_wizard_seen": True})
    assert r.status_code == 200, r.text
    first = r.json()["brand_wizard_seen"]
    assert first == _stored(prefs_path)
    assert first.endswith("+00:00")  # the server's own UTC time, never the client's
    assert c.get("/api/config").json()["brand_wizard_due"] is False

    # A second device (a fresh login) reads the server pref, and a replay's acknowledgement keeps
    # the first timestamp.
    c2 = _client(auth_cfg)
    csrf2 = _login(c2, auth_cfg)
    assert c2.get("/api/config").json()["brand_wizard_due"] is False
    again = _post(c2, auth_cfg, csrf2, {"brand_wizard_seen": True})
    assert again.status_code == 200 and again.json()["brand_wizard_seen"] == first


def test_a_managed_pack_is_still_due_the_wizard_shows_read_only_guidance(
    tmp_path, prefs_path, auth_cfg, edition, monkeypatch
):
    edition("whitelabel")
    pack = tmp_path / "pack"
    pack.mkdir(mode=0o700)
    doc = {
        "id": "northwind",
        "name": "Northwind Ops",
        "links": {"source_url": "https://e.test/src"},
    }
    text = brand_store.to_toml({**doc, "managed": True})
    (pack / "brand.toml").write_text(text, encoding="utf-8")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    brand.reset()
    c = _client(auth_cfg)
    _login(c, auth_cfg)
    cfg = c.get("/api/config").json()
    assert cfg["brand"]["edition"] == "whitelabel"
    assert cfg["brand_wizard_due"] is True
    assert c.get("/api/brand").json()["editable"] is False


@pytest.mark.parametrize("value", [False, None, 1, "true", "2026-12-16T00:00:00+00:00", {}])
def test_only_true_acknowledges_and_a_refusal_writes_nothing(prefs_path, auth_cfg, edition, value):
    edition("whitelabel")
    c = _client(auth_cfg)
    csrf = _login(c, auth_cfg)
    r = _post(c, auth_cfg, csrf, {"brand_wizard_seen": value})
    assert r.status_code == 422
    assert _stored(prefs_path) is None
    # Validated with the whole payload before any of it is written.
    r = _post(c, auth_cfg, csrf, {"theme": "light", "brand_wizard_seen": value})
    assert r.status_code == 422
    assert not prefs_path.exists() or "theme" not in json.loads(prefs_path.read_text())
    assert c.get("/api/config").json()["brand_wizard_due"] is True


def test_the_write_needs_a_login_the_csrf_token_and_the_origin(prefs_path, auth_cfg, edition):
    edition("whitelabel")
    anon = _client(auth_cfg)
    assert anon.post(
        "/api/prefs", json={"brand_wizard_seen": True}, headers={"Origin": auth_cfg.origin}
    ).status_code in (401, 403)
    c = _client(auth_cfg)
    csrf = _login(c, auth_cfg)
    assert _post(c, auth_cfg, "not-the-token", {"brand_wizard_seen": True}).status_code == 403
    assert (
        _post(
            c, auth_cfg, csrf, {"brand_wizard_seen": True}, Origin="https://evil.example"
        ).status_code
        == 403
    )
    assert _stored(prefs_path) is None
    assert c.get("/api/config").json()["brand_wizard_due"] is True


def test_the_store_keeps_the_first_acknowledgement(tmp_path):
    p = tmp_path / "prefs.json"
    assert prefs.get_brand_wizard_seen(p) is None
    first = prefs.set_brand_wizard_seen(p)
    assert prefs.get_brand_wizard_seen(p) == first
    assert prefs.set_brand_wizard_seen(p) == first
    p.write_text(json.dumps({"brand_wizard_seen": ""}))
    assert prefs.get_brand_wizard_seen(p) is None  # an empty value is unset, not seen
