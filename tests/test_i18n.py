"""The UI language on the server (#2614): the resolver held to the browser's (the shared cases and
the Intl vector), Accept-Language, the `ui_language` / `ui_language_effective` prefs and their
route, the effective language, the pre-login pages' `lang`, and the server's copy of the list."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from agent_sessions import i18n, prefs
from agent_sessions.main import create_app

REPO = Path(__file__).resolve().parent.parent
LOCALES = REPO / "web" / "src" / "locales"
CASES = json.loads((LOCALES / ".cases.json").read_text(encoding="utf-8"))
VECTOR = json.loads((LOCALES / ".plural-vector.json").read_text(encoding="utf-8"))


@pytest.fixture
def prefs_path(tmp_home, monkeypatch):
    p = tmp_home / ".config" / "as" / "prefs.json"
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(p))
    return p


@pytest.fixture
def ship(monkeypatch):
    """Pretend the build ships these languages."""

    def use(*codes: str) -> None:
        monkeypatch.setattr(i18n, "shipped", lambda root=None: codes)

    return use


@pytest.fixture
def fixture_catalogs(tmp_path) -> i18n.Catalogs:
    for lang, namespaces in CASES["catalogs"].items():
        for ns, messages in namespaces.items():
            (tmp_path / lang).mkdir(exist_ok=True)
            (tmp_path / lang / f"{ns}.json").write_text(json.dumps(messages), encoding="utf-8")
    return i18n.Catalogs(tmp_path)


# ----------------------------------------------------------------------------------------------
# The resolver is the browser's


@pytest.mark.parametrize(
    "case", CASES["cases"], ids=lambda c: f"{c['lang']}:{c['id']}:{json.dumps(c['values'])}"
)
def test_the_shared_cases_resolve_as_lingui_does(fixture_catalogs, case):
    got = fixture_catalogs.t(
        case["lang"], case["id"], case["values"], neutral=case.get("neutral", False)
    )
    assert got == case["expect"]


@pytest.mark.parametrize("lang", sorted(VECTOR))
def test_plural_categories_and_numbers_match_intl(lang):
    for row in VECTOR[lang]:
        assert i18n.plural_category(lang, row["n"]) == row["category"], (lang, row)
        assert i18n.format_number(lang, row["n"]) == row["number"], (lang, row)


def test_a_message_that_does_not_parse_falls_back_to_english(tmp_path):
    (tmp_path / "en").mkdir()
    (tmp_path / "de").mkdir()
    (tmp_path / "en" / "x.json").write_text(json.dumps({"a": "Fine {n}"}))
    (tmp_path / "de" / "x.json").write_text(json.dumps({"a": "Kaputt {n, plural, one {x}}"}))
    assert i18n.Catalogs(tmp_path).t("de", "x.a", {"n": 2}) == "Fine 2"


def test_a_broken_catalog_file_is_english_never_an_error(tmp_path):
    (tmp_path / "en").mkdir()
    (tmp_path / "de").mkdir()
    (tmp_path / "en" / "x.json").write_text(json.dumps({"a": "Fine"}))
    (tmp_path / "de" / "x.json").write_text("{not json")
    assert i18n.Catalogs(tmp_path).t("de", "x.a") == "Fine"


def test_a_language_code_never_walks_the_filesystem(tmp_path):
    (tmp_path / "en").mkdir()
    (tmp_path / "en" / "x.json").write_text(json.dumps({"a": "Fine"}))
    (tmp_path / "secret").mkdir()
    (tmp_path / "secret" / "x.json").write_text(json.dumps({"a": "leaked"}))
    cats = i18n.Catalogs(tmp_path / "en" / "..")
    assert cats.t("../secret", "x.a") == "Fine"
    assert cats.messages("../secret") == {}


@pytest.mark.parametrize(
    "src",
    ["{n, number}", "{n, plural, offset:1 other {#}}", "{n, plural, one {x}}", "a } b", "{", "{ }"],
)
def test_the_subset_refuses_what_it_does_not_render(src):
    with pytest.raises(i18n.MessageError):
        i18n.compile_message(src)


def test_t_html_escapes_the_whole_text(fixture_catalogs, monkeypatch):
    monkeypatch.setattr(i18n, "_default", lambda: fixture_catalogs)
    assert i18n.t_html("en", "demo.hello", {"name": '<b>&"'}) == "Hello &lt;b&gt;&amp;&quot;"


# ----------------------------------------------------------------------------------------------
# Accept-Language and the pages before sign-in


def test_accept_language_is_ranked_and_bounded():
    assert i18n.parse_accept_language("de-AT,de;q=0.9,en;q=0.8") == ["de-AT", "de", "en"]
    assert i18n.parse_accept_language("en;q=0.1, fr;q=0.7, *;q=0.5, xx;q=0") == ["fr", "en"]
    assert i18n.parse_accept_language("da, en-gb;q=0.8, en;q=0.7") == ["da", "en-gb", "en"]
    assert i18n.parse_accept_language("bad tag!, en;q=abc, de") == ["de"]
    assert i18n.parse_accept_language("") == []
    assert i18n.parse_accept_language(None) == []
    long = ",".join(["en-GB"] * 200)
    assert len(i18n.parse_accept_language(long)) == 16
    assert i18n.parse_accept_language("a" * 10_000) == []


def test_best_match_prefers_exact_then_primary_then_a_regional_variant(ship):
    ship("en", "de", "pt-BR")
    assert i18n.best_match(["de-AT", "en"]) == "de"
    assert i18n.best_match(["pt"]) == "pt-BR"
    assert i18n.best_match(["PT-br"]) == "pt-BR"
    assert i18n.best_match(["fr", "ja"]) is None


def test_the_page_language_is_the_operators_choice_else_the_visitors_browser(prefs_path, ship):
    ship("en", "de")
    assert i18n.page_language("de-DE,de;q=0.9") == "en"  # unset reads as English (no seed)
    prefs.set_ui_language("auto")
    assert i18n.page_language("de-DE,de;q=0.9") == "de"
    assert i18n.page_language("fr") == "en"
    prefs.set_ui_language("en")
    assert i18n.page_language("de-DE,de;q=0.9") == "en"


def test_sign_in_page_carries_the_language(prefs_path, auth_cfg, ship):
    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    assert '<html lang="en">' in c.get("/login").text
    ship("en", "de")
    prefs.set_ui_language("auto")
    page = c.get("/login", headers={"Accept-Language": "de-CH, en;q=0.5"}).text
    assert '<html lang="de">' in page
    # a hostile header is a language tag or nothing: never markup
    page = c.get("/login", headers={"Accept-Language": '"><script>x</script>'}).text
    assert '<html lang="en">' in page and "<script>x" not in page


# ----------------------------------------------------------------------------------------------
# The prefs


def test_ui_language_defaults_to_english_and_validates(prefs_path, ship):
    ship("en")  # "de" ships since #2614 L0: here it stands for any language the build lacks
    assert prefs.get_ui_language() == "en"
    assert prefs.set_ui_language("auto") == "auto"
    assert prefs.get_ui_language() == "auto"
    for bad in ("de", "xx", "", None, 1, ["en"], "../en"):
        with pytest.raises(ValueError):
            prefs.set_ui_language(bad)
    assert prefs.get_ui_language() == "auto"
    prefs_path.write_text(json.dumps({"ui_language": "klingon"}))
    assert prefs.get_ui_language() == "en"


def test_the_installer_seed_never_replaces_a_choice(prefs_path):
    assert prefs.seed_ui_language("auto") == "auto"
    assert prefs.seed_ui_language("en") == "auto"
    prefs.set_ui_language("en")
    assert prefs.seed_ui_language("auto") == "en"
    with pytest.raises(ValueError):
        prefs.seed_ui_language("xx")


def test_effective_language(prefs_path, ship):
    ship("en", "de")
    assert i18n.effective_language() == "en"  # nothing chosen, nothing reported
    prefs.set_ui_language("auto")
    assert i18n.effective_language() == "en"  # no app has reported yet
    prefs.set_ui_language_effective("de")
    assert i18n.effective_language() == "de"
    prefs.set_ui_language("en")
    assert i18n.effective_language() == "en"  # an explicit choice always wins
    ship("en")
    prefs.set_ui_language("auto")
    assert i18n.effective_language() == "en"  # a reported language that no longer ships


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
    return c.post(
        "/api/prefs", json=payload, headers={"X-CSRF-Token": csrf, "Origin": cfg.origin, **headers}
    )


def test_config_carries_the_language_and_prefs_writes_it(prefs_path, auth_cfg, ship):
    c = _client(auth_cfg)
    csrf = _login(c, auth_cfg)
    cfg = c.get("/api/config").json()
    assert cfg["ui_language"] == "en" and cfg["ui_language_effective"] is None
    r = _post(c, auth_cfg, csrf, {"ui_language": "auto"})
    assert r.status_code == 200 and r.json()["ui_language"] == "auto"
    ship("en", "de")
    r = _post(c, auth_cfg, csrf, {"ui_language_effective": "de"})
    assert r.status_code == 200 and r.json()["ui_language_effective"] == "de"
    cfg = c.get("/api/config").json()
    assert cfg["ui_language"] == "auto" and cfg["ui_language_effective"] == "de"


@pytest.mark.parametrize(
    "payload",
    [
        {"ui_language": "xx"},
        {"ui_language": None},
        {"ui_language_effective": "auto"},
        {"ui_language_effective": "xx"},
        {"theme": "light", "ui_language": "xx"},
        {"ui_language": "auto", "ui_language_effective": "xx"},
    ],
)
def test_an_invalid_language_writes_nothing(prefs_path, auth_cfg, payload):
    c = _client(auth_cfg)
    csrf = _login(c, auth_cfg)
    before = prefs_path.read_text() if prefs_path.exists() else None
    assert _post(c, auth_cfg, csrf, payload).status_code == 422
    assert (prefs_path.read_text() if prefs_path.exists() else None) == before


def test_the_language_write_is_guarded(prefs_path, auth_cfg):
    c = _client(auth_cfg)
    r = c.post(
        "/api/prefs", json={"ui_language_effective": "en"}, headers={"Origin": auth_cfg.origin}
    )
    assert r.status_code in (401, 403)
    csrf = _login(c, auth_cfg)
    assert _post(c, auth_cfg, "wrong", {"ui_language": "auto"}).status_code == 403
    r = _post(c, auth_cfg, csrf, {"ui_language": "auto"}, Origin="https://evil.example")
    assert r.status_code == 403
    assert prefs.get_ui_language() == "en"


# ----------------------------------------------------------------------------------------------
# The server's copy


def test_the_server_ships_the_same_language_list_as_the_app():
    src = json.loads((LOCALES / "languages.json").read_text(encoding="utf-8"))
    pkg = REPO / "src" / "agent_sessions" / "locales" / "languages.json"
    assert json.loads(pkg.read_text(encoding="utf-8")) == src
    assert [r["code"] for r in src][0] == "en"
    assert i18n.shipped() == tuple(r["code"] for r in src)


# ----------------------------------------------------------------------------------------------
# {product} by default (#2551 W1)


@pytest.fixture
def product_catalogs(tmp_path) -> i18n.Catalogs:
    for lang, messages in {
        "en": {"hello": "Welcome to {product}", "plain": "No name here", "n": "{n} in {product}"},
        "de": {"hello": "Willkommen bei {product}"},
    }.items():
        (tmp_path / lang).mkdir()
        (tmp_path / lang / "demo.json").write_text(json.dumps(messages), encoding="utf-8")
    return i18n.Catalogs(tmp_path)


@pytest.fixture
def renamed_brand(tmp_path, monkeypatch):
    from agent_sessions import brand

    pack = tmp_path / "pack"
    pack.mkdir(mode=0o700)
    (pack / "brand.toml").write_text(
        'id = "northwind"\nname = "Northwind Ops"\n[links]\n'
        'source_url = "https://git.northwind.example/ops"\n',
        encoding="utf-8",
    )
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield brand.init()
    brand.reset()


@pytest.fixture
def stock_brand(tmp_path, monkeypatch):
    from agent_sessions import brand

    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield brand.current()
    brand.reset()


def test_product_defaults_to_the_stock_name(product_catalogs, stock_brand):
    assert product_catalogs.t("en", "demo.hello") == "Welcome to BattleLab"
    assert product_catalogs.t("de", "demo.hello") == "Willkommen bei BattleLab"
    assert product_catalogs.t("en", "demo.n", {"n": 3}) == "3 in BattleLab"


def test_product_defaults_to_a_renamed_brands_name(product_catalogs, renamed_brand):
    assert product_catalogs.t("en", "demo.hello") == "Welcome to Northwind Ops"
    assert product_catalogs.t("de", "demo.hello", None) == "Willkommen bei Northwind Ops"


def test_an_explicit_product_wins(product_catalogs, renamed_brand):
    assert product_catalogs.t("en", "demo.hello", {"product": "Acme"}) == "Welcome to Acme"
    assert product_catalogs.t("en", "demo.hello", {"product": ""}) == "Welcome to "


def test_a_message_without_product_never_reads_the_brand(product_catalogs, monkeypatch):
    def boom() -> str:
        raise AssertionError("read the brand for a message that does not name the product")

    monkeypatch.setattr(i18n, "product_name", boom)
    assert product_catalogs.t("en", "demo.plain") == "No name here"
    assert product_catalogs.t("en", "demo.missing") == "demo.missing"


def test_the_callers_values_are_not_changed(product_catalogs, stock_brand):
    values = {"n": 1}
    product_catalogs.t("en", "demo.n", values)
    assert values == {"n": 1}


def test_the_module_t_names_the_product_in_a_shipped_message(renamed_brand):
    assert i18n.t("en", "server.login.pageTitle") == "Northwind Ops — sign in"


def test_relay_copy_names_battlelabs_relay_unless_the_brand_runs_its_own():
    """W6: the server's relay error says BattleLab's relay by name only for BattleLab's service."""
    battlelab = i18n.t("en", "errors.artifacts.relayNoOptions", {"relay": "battlelab"})
    own = i18n.t("en", "errors.artifacts.relayNoOptions", {"relay": "own"})
    assert "hosted on the BattleLab relay (Home Free)" in battlelab
    assert "hosted on the relay (Home Free)" in own and "BattleLab" not in own
    assert i18n.t("en", "errors.artifacts.relayNoOptions") == battlelab
    assert "BattleLab" not in i18n.t("de", "errors.artifacts.relayNoOptions", {"relay": "own"})


DATES = json.loads((LOCALES / "dates.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("lang", sorted(DATES["cases"]))
def test_days_and_clocks_match_intl(lang):
    """`format_day` / `format_clock` say what the UI's Intl says (`scripts/date-patterns.mjs`)."""
    from datetime import date

    for iso, said in DATES["cases"][lang]["days"]:
        assert i18n.format_day(lang, date.fromisoformat(iso)) == said, (lang, iso)
    for clock, said in DATES["cases"][lang]["clocks"]:
        hour, minute = clock.split(":")
        assert i18n.format_clock(lang, int(hour), int(minute)) == said, (lang, clock)


def test_the_package_ships_the_date_patterns():
    shipped = Path(i18n.__file__).parent / "locales" / "dates.json"
    assert json.loads(shipped.read_text(encoding="utf-8")) == DATES
