"""Usage analytics re-pointed by the brand (#2551 W6): the stock edition reports to BattleLab's own
Umami, a brand that names a collector reports to it under its own name, a renamed instance that
names none sends nothing, and a decision belongs to the recipient it was given for. No test reaches
the network: every send goes through an ``httpx.MockTransport``."""

from __future__ import annotations

import json
import os

import httpx
import pytest

from agent_sessions import analytics, brand, prefs

TODAY = "2026-09-16"
COLLECTOR = "https://stats.northwind.example/api/send"
SITE = "0d6c1f3e-77aa-4b3c-9e21-5a8b0c4d2e11"
RENAMED = (
    'id = "northwind"\nname = "Northwind Ops"\n'
    '[links]\nsource_url = "https://git.northwind.example/ops"\n'
)


def _eps(url: str = COLLECTOR, site: str = SITE) -> str:
    return f'[endpoints]\nanalytics = "{url}"\nanalytics_website_id = "{site}"\n'


@pytest.fixture
def sent(monkeypatch):
    requests: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"cache": "x", "sessionId": "s", "visitId": "v"})

    monkeypatch.setenv("AGENT_SESSIONS_ANALYTICS", "1")
    monkeypatch.setattr(analytics, "_TRANSPORT", httpx.MockTransport(answer))
    monkeypatch.setattr(prefs, "utc_today", lambda: TODAY)
    monkeypatch.setattr(analytics, "get_version", lambda: "0.21.0")
    monkeypatch.setattr(analytics, "os_name", lambda: "Linux")
    return requests


@pytest.fixture
def use_brand(tmp_path, monkeypatch):
    """Switch the running brand: ``None`` is the stock edition, else a pack with this TOML."""
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "brand-state"))
    n = {"i": 0}

    def switch(toml: str | None) -> brand.Brand:
        if toml is None:
            monkeypatch.delenv(brand.EDITION_ENV, raising=False)
            monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
        else:
            n["i"] += 1
            root = tmp_path / f"pack{n['i']}"
            root.mkdir(mode=0o700)
            os.chmod(root, 0o700)
            (root / "brand.toml").write_text(toml, encoding="utf-8")
            monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
            monkeypatch.setenv(brand.BRAND_DIR_ENV, str(root))
        brand.reset()
        return brand.current()

    yield switch
    brand.reset()


def _block() -> dict:
    return prefs.analytics_state()


# --- where it goes ----------------------------------------------------------------------------


def test_the_stock_edition_keeps_battlelabs_collector(sent, use_brand):
    use_brand(None)
    assert analytics.recipient() is analytics.STOCK
    assert analytics.public_state() == {
        "enabled": False,
        "decided": False,
        "available": True,
        "collector_host": None,
        "off": None,
    }
    analytics.set_consent(True)
    assert analytics.send_once() == "recorded"
    (req,) = sent
    assert str(req.url) == analytics.UMAMI_SEND_URL
    assert json.loads(req.content)["payload"]["website"] == analytics.WEBSITE_ID
    assert req.headers["user-agent"] == "BattleLab/0.21.0 (Linux)"
    # A stock decision records no recipient: the block reads exactly as it did before W6.
    assert "recipient" not in _block()


def test_a_brand_collector_gets_the_report_under_the_brands_name(sent, use_brand):
    use_brand(RENAMED + _eps())
    state = analytics.public_state()
    assert state["available"] is True and state["decided"] is False
    assert state["collector_host"] == "stats.northwind.example"
    analytics.set_consent(True)
    install_id = _block()["install_id"]

    assert analytics.send_once() == "recorded"
    (req,) = sent
    assert str(req.url) == COLLECTOR
    assert req.headers["user-agent"] == "NorthwindOps/0.21.0 (Linux)"
    assert json.loads(req.content) == {
        "type": "event",
        "payload": {
            "website": SITE,
            "id": install_id,
            "hostname": "northwind-app",
            "url": "/0.21.0",
            "title": "Northwind Ops",
            "os": "Linux",
        },
    }
    assert "BattleLab" not in req.content.decode() + req.headers["user-agent"]


def test_a_renamed_instance_without_a_collector_sends_nothing(sent, use_brand):
    use_brand(None)
    analytics.set_consent(True)  # decided while stock
    use_brand(RENAMED)
    assert analytics.recipient() is None
    state = analytics.public_state()
    assert state["available"] is False and state["off"] == "no_collector"
    assert analytics.send_once() == "not-due"
    analytics.note_active()
    assert sent == []


def test_the_server_switch_wins_over_a_brand_collector(sent, use_brand, monkeypatch):
    use_brand(RENAMED + _eps())
    analytics.set_consent(True)
    monkeypatch.setenv("AGENT_SESSIONS_ANALYTICS", "0")
    assert analytics.public_state()["off"] == "server"
    assert analytics.send_once() == "not-due"
    assert sent == []


# --- a decision belongs to its recipient --------------------------------------------------------


def test_a_stock_decision_is_not_consent_for_a_brand_collector(sent, use_brand):
    use_brand(None)
    analytics.set_consent(True)
    stock_id = _block()["install_id"]
    use_brand(RENAMED + _eps())
    assert analytics.public_state()["decided"] is False
    assert analytics.send_once() == "not-due"
    assert sent == []
    # Asked again and saying yes: a new id, so the two collectors never share a visitor.
    analytics.set_consent(True)
    assert _block()["install_id"] != stock_id
    assert analytics.send_once() == "recorded"
    assert [str(r.url) for r in sent] == [COLLECTOR]


@pytest.mark.parametrize(
    "changed",
    [
        _eps(url="https://other.northwind.example/api/send"),
        _eps(site="9f1e2d3c-4b5a-4968-8776-655443322110"),
    ],
    ids=["url", "website-id"],
)
def test_a_changed_recipient_asks_again(sent, use_brand, changed):
    use_brand(RENAMED + _eps())
    analytics.set_consent(True)
    use_brand(RENAMED + changed)
    assert analytics.public_state() | {"collector_host": None} == {
        "enabled": False,
        "decided": False,
        "available": True,
        "collector_host": None,
        "off": None,
    }
    assert analytics.send_once() == "not-due"
    assert sent == []


def test_a_brand_decision_is_not_consent_for_battlelabs_collector(sent, use_brand):
    use_brand(RENAMED + _eps())
    analytics.set_consent(True)
    use_brand(None)
    assert analytics.public_state()["decided"] is False
    assert analytics.send_once() == "not-due"
    assert sent == []


def test_a_no_for_one_recipient_is_no_decision_for_the_next(sent, use_brand):
    use_brand(None)
    analytics.set_consent(False)
    use_brand(RENAMED + _eps())
    assert analytics.public_state()["decided"] is False


def test_a_recipient_change_between_claim_and_dispatch_sends_nothing(sent, use_brand, monkeypatch):
    use_brand(RENAMED + _eps())
    analytics.set_consent(True)
    monkeypatch.setattr(
        analytics, "_after_claim", lambda: use_brand(RENAMED + _eps(site="other-site"))
    )
    assert analytics.send_once() == "withdrawn"
    assert sent == []
    assert _block()["attempts"] == 1  # the budget only ever errs low


def test_a_recipient_change_during_the_post_is_not_settled(sent, use_brand, monkeypatch):
    use_brand(RENAMED + _eps())
    analytics.set_consent(True)

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        use_brand(None)
        analytics.set_consent(True)  # decided for the stock collector while the POST was out
        return httpx.Response(200, json={})

    monkeypatch.setattr(analytics, "_TRANSPORT", httpx.MockTransport(answer))
    assert analytics.send_once() == "recorded"
    assert "last_sent_day" not in _block()


def test_a_long_accepted_collector_url_still_records_both_choices(sent, use_brand):
    """The brand accepts a collector URL up to its 2048-character bound (a routing path or
    query); the stored recipient is a fixed-size digest, so neither choice can fail to save."""
    long_url = COLLECTOR + "?route=" + "a" * 1900
    use_brand(RENAMED + _eps(url=long_url))
    assert analytics.public_state()["available"] is True
    analytics.set_consent(False)
    assert analytics.public_state()["decided"] is True
    assert analytics.public_state()["enabled"] is False
    analytics.set_consent(True)
    assert analytics.public_state()["enabled"] is True
    assert len(_block()["recipient"]) <= 80
    assert analytics.send_once() == "recorded"
    (req,) = sent
    assert str(req.url) == long_url


def test_a_stored_recipient_is_bounded(tmp_path):
    path = tmp_path / "prefs.json"
    path.write_text(
        json.dumps({"analytics": {"consent": True, "recipient": "x" * 10_000}}), encoding="utf-8"
    )
    assert "recipient" not in prefs.analytics_state(path)
    with pytest.raises(ValueError):
        prefs.set_analytics_consent(True, path, recipient="x" * 10_000)
