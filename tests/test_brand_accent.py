"""A brand's accent family (#2551 W1): the Python port of the SPA's accent maths, the AA check that
refuses an unreadable brand, and the override sheet the server writes."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

import pytest

from agent_sessions import brand, brand_accent, brand_html

FIXTURE = Path(__file__).parent / "fixtures" / "accent_parity.json"
TOKENS = Path(__file__).parents[1] / "src/agent_sessions/static/nightjar/tokens.css"
SOURCE = "https://git.northwind.example/ops"


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield
    brand.reset()


def _use(tmp_path, monkeypatch, colors: str = "", name: str = "Northwind Ops"):
    root = tmp_path / "pack"
    root.mkdir(mode=0o700)
    os.chmod(root, 0o700)
    toml = f'id = "northwind"\nname = "{name}"\n[links]\nsource_url = "{SOURCE}"\n{colors}'
    (root / "brand.toml").write_text(toml, encoding="utf-8")
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(root))
    return brand.init()


# --- parity with web/src/theme/accent.ts --------------------------------------------------------


@pytest.mark.parametrize("accent", sorted(json.loads(FIXTURE.read_text())))
def test_the_port_matches_accent_ts(accent):
    """`accentParity.test.ts` writes what accent.ts derives; the port must derive the same."""
    want = json.loads(FIXTURE.read_text())[accent]
    assert brand_accent.on_accent_for(accent) == want["on_accent"]
    for theme in brand_accent.THEMES:
        assert brand_accent.accent_text_for(accent, theme) == want[f"accent_text_{theme}"]
        assert brand_accent.hud_line_for(accent, theme) == want[f"hud_{theme}"]


def test_the_stock_amber_derives_the_values_tokens_css_pins():
    tokens = TOKENS.read_text()
    light = tokens[tokens.index(':root[data-theme="light"]') :]
    pinned = lambda prop: re.search(rf"{prop}: (#[0-9a-f]{{6}});", light)[1]  # noqa: E731
    assert brand_accent.accent_text_for("#ffb000", "light") == pinned("--accent-text")
    assert brand_accent.hud_line_for("#ffb000", "light") == pinned("--hud")
    assert brand_accent.accent_text_for("#ffb000", "dark") == "#ffb000"


# --- the family and the AA check ----------------------------------------------------------------


def test_one_accent_gives_a_readable_family_in_both_themes():
    colors = {"dark": {"accent": "#2ec4b6"}}
    for theme in brand_accent.THEMES:
        fam = brand_accent.family(colors, theme)
        assert fam is not None and set(fam) == set(brand_accent.PROPS)
        assert fam["accent"] == "#2ec4b6"
        assert all(re.fullmatch(r"#[0-9a-f]{6}", v) for v in fam.values())
    brand_accent.check(colors)  # derived values always pass
    assert brand_accent.family({}, "dark") is None and brand_accent.sheet({}) is None


def test_a_dark_accent_still_gives_a_readable_wordmark():
    """Hermes on #2633: a black accent used to become a black ``--brand`` (1.09:1 on the page).
    The wordmark is text, so it is derived readable like ``accent_text`` and checked."""
    colors = {"dark": {"accent": "#000000"}}
    brand_accent.check(colors)
    for theme in brand_accent.THEMES:
        fam = brand_accent.family(colors, theme)
        _, grounds = brand_accent.ACCENT_TEXT_GROUNDS[theme]
        for key in ("brand", "brand_soft"):
            assert all(brand_accent.contrast(fam[key], g) >= 4.5 for g in grounds), (theme, key)


def test_the_stock_amber_keeps_its_wordmark():
    assert brand_accent.family({"dark": {"accent": "#ffb000"}}, "dark")["brand"] == "#ffb000"


def test_explicit_values_win_over_derived():
    fam = brand_accent.family({"light": {"accent": "#0f8b80", "brand": "#0a5c55"}}, "light")
    assert fam["accent"] == "#0f8b80" and fam["brand"] == "#0a5c55"


@pytest.mark.parametrize(
    "colors, field",
    [
        ({"dark": {"accent": "#2ec4b6", "on_accent": "#2ec4b6"}}, "colors.dark.on_accent"),
        ({"light": {"accent": "#0f8b80", "accent_text": "#ffffff"}}, "colors.light.accent_text"),
        ({"dark": {"accent": "#2ec4b6", "hud": "#0d0e10"}}, "colors.dark.hud"),
        ({"dark": {"accent": "#2ec4b6", "badge_fg": "#2a2310"}}, "colors.dark.badge_fg"),
        ({"dark": {"accent": "#000000", "brand": "#101010"}}, "colors.dark.brand"),
        ({"dark": {"accent": "#2ec4b6", "brand_soft": "#1a1c21"}}, "colors.dark.brand_soft"),
        ({"light": {"accent": "#0f8b80", "brand": "#f2f3f5"}}, "colors.light.brand"),
        ({"light": {"accent": "#0f8b80", "brand_soft": "#dddddd"}}, "colors.light.brand_soft"),
        # No explicit ink: the best one still falls short on a mid-grey accent.
        ({"dark": {"accent": "#787878"}}, "colors.dark.on_accent"),
    ],
)
def test_an_unreadable_brand_is_refused(colors, field):
    with pytest.raises(brand_accent.AccentError) as e:
        brand_accent.check(colors)
    assert e.value.field == field


def test_the_load_refuses_an_unreadable_brand(tmp_path, monkeypatch):
    with pytest.raises(brand.BrandError) as e:
        _use(tmp_path, monkeypatch, '[colors.dark]\naccent = "#2ec4b6"\non_accent = "#2ec4b6"\n')
    assert "colors.dark.on_accent" in str(e.value)


# --- the sheet ----------------------------------------------------------------------------------


def test_the_sheet_restates_the_family_under_the_three_selector_paths():
    css = brand_accent.sheet({"dark": {"accent": "#2ec4b6"}})
    assert css is not None
    assert ':root,\n:root[data-theme="dark"],\n[data-theme-scope="dark"] {' in css
    assert ':root[data-theme="light"],\n[data-theme-scope="light"] {' in css
    assert "@media (prefers-color-scheme: light) {\n  :root:not([data-theme]) {" in css
    assert css.count("--accent: #2ec4b6;") == 3
    # Nothing but the allowlisted properties and hex values: no url(), import or other selector.
    decls = re.findall(r"^\s*(--[a-z-]+): ([^;]+);$", css, re.M)
    assert {p for p, _ in decls} == set(brand_accent.PROPS.values())
    assert all(re.fullmatch(r"#[0-9a-f]{6}", v) for _, v in decls)
    assert "url(" not in css and "@import" not in css


def test_the_brand_serves_and_links_its_sheet(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch, '[colors.dark]\naccent = "#2ec4b6"\n')
    u = brand_html.urls(b)
    assert u["accent"] == f"/brand/{b.hash}/accent.css"
    data, mime = brand_html.files(b)["accent.css"]
    assert mime.startswith("text/css") and b"--accent: #2ec4b6;" in data
    page = brand_html.rebrand("<html><head><title>BattleLab</title></head></html>", b)
    assert f'<link rel="stylesheet" href="{u["accent"]}" data-brand-accent>' in page
    # Last stylesheet before the end of the head, after the page's own tokens.
    assert page.index("data-brand-accent") < page.index("</head>")


def test_no_colours_no_sheet(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch)
    assert brand_html.urls(b)["accent"] is None
    assert "accent.css" not in brand_html.files(b)
    assert "data-brand-accent" not in brand_html.rebrand("<html><head></head></html>", b)
    assert brand_html.urls(brand.init({}))["accent"] is None  # stock


def test_the_sheet_route(auth_cfg, monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from agent_sessions import main

    b = _use(tmp_path, monkeypatch, '[colors.dark]\naccent = "#2ec4b6"\n')
    c = TestClient(main.create_app(auth_cfg), base_url="https://testserver")
    r = c.get(f"/brand/{b.hash}/accent.css")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/css")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "immutable" in r.headers["cache-control"]
