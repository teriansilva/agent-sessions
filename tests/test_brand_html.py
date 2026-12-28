"""The brand on server-rendered HTML and its public files (#2551 W1)."""

from __future__ import annotations

import json
import os
import re
import struct
from pathlib import Path

import pytest

from agent_sessions import brand, brand_html

SOURCE = "https://git.northwind.example/ops"
LOCKUP = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 64">'
    '<rect width="64" height="64" fill="#2ec4b6"/>'
    '<path d="M80 20 H300 V44 H80 Z" fill="#fff"/></svg>'
)
LOCKUP_LIGHT = LOCKUP.replace("#fff", "#111")
MARK = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
    '<rect width="32" height="32" fill="#2ec4b6"/></svg>'
)
#: A path from BattleLab's own lockup (the "B"): it must never reach a renamed page.
BL_LOCKUP_PATH = "M87.08 16.60000000000001H105.73599999999999"


def _png(w: int, h: int) -> bytes:
    return (
        b"\x89PNG\r\n\x1a\n"
        + struct.pack(">I", 13)
        + b"IHDR"
        + struct.pack(">II", w, h)
        + b"\0" * 9
    )


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield
    brand.reset()


def _use(tmp_path, monkeypatch, toml: str, files: dict[str, str | bytes] | None = None):
    root = tmp_path / "pack"
    root.mkdir(mode=0o700)
    os.chmod(root, 0o700)
    (root / "brand.toml").write_text(toml, encoding="utf-8")
    for rel, content in (files or {}).items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content.encode() if isinstance(content, str) else content)
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(root))
    return brand.init()


def _named(name: str = "Northwind Ops", extra: str = "") -> str:
    return f'id = "northwind"\nname = "{name}"\n{extra}[links]\nsource_url = "{SOURCE}"\n'


INDEX = """<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="theme-color" content="#0d0e10" />
    <title>BattleLab</title>
    <meta property="og:title" content="BattleLab — Command & Code" />
    <meta property="og:description" content="A self-hosted command deck." />
    <meta property="og:type" content="website" />
    <meta property="og:image" content="/og-image.png" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="BattleLab — Command & Code" />
    <meta name="twitter:description" content="A self-hosted command deck." />
    <meta name="twitter:image" content="/og-image.png" />
    <script>/* theme init: BattleLab */</script>
  <link rel="manifest" href="/manifest.webmanifest"></head>
  <body><div id="root"></div></body>
</html>
"""


# --- the stock brand: nothing changes ---------------------------------------------------------


def test_the_stock_brand_leaves_every_page_as_built():
    b = brand.init({})
    assert not brand_html.custom(b)
    assert brand_html.rebrand(INDEX, b) == INDEX
    assert brand_html.urls(b)["icon"] == "/favicon.svg"


# --- rebrand: head and slots ------------------------------------------------------------------


def test_a_renamed_head_carries_the_brand_and_no_battlelab_identity(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch, _named(extra='tagline = "Ops & more"\n'))
    out = brand_html.rebrand(INDEX, b)
    assert "<title>Northwind Ops</title>" in out
    assert 'content="Northwind Ops — Ops &amp; more"' in out
    assert 'property="og:description" content="Ops &amp; more"' in out
    # no link-preview image of its own: no image at all (never BattleLab's card), a small card
    assert "og-image.png" not in out and 'name="twitter:card" content="summary"' in out
    assert f'href="/brand/{b.hash}/icon.svg"' in out and "/favicon.svg" not in out
    assert "apple-touch-icon" not in out  # iOS has no SVG home-screen icon
    assert f'<link rel="manifest" href="/brand/{b.hash}/manifest.webmanifest">' in out
    # scripts are never touched (the CSP hashes the inline theme-init script)
    assert "<script>/* theme init: BattleLab */</script>" in out
    assert out.count("BattleLab") == 1


def test_a_custom_page_carries_its_identity_for_the_page_script(tmp_path, monkeypatch):
    """The public viewers have no config: the page tells them (``x-brand``), identity only, escaped
    as attribute data, and the stock page carries none."""
    import html as _html
    import re

    assert brand_html.BRAND_META not in brand_html.rebrand(INDEX, brand.init({}))
    b = _use(tmp_path, monkeypatch, _named(name='A & \\"B\\"'))
    out = brand_html.rebrand(INDEX, b)
    m = re.search(r'<meta name="x-brand" content="([^"]*)">\n</head>', out)
    assert m, out
    assert "<" not in m.group(1)  # attribute data, never markup
    ident = json.loads(_html.unescape(m.group(1)))
    assert ident == brand_html.public_identity(b)
    assert ident["name"] == 'A & "B"'
    assert set(ident) == {"name", "short_name", "tagline", "links", "attribution", "urls", "hash"}
    assert ident["urls"]["manifest"] == f"/brand/{b.hash}/manifest.webmanifest"
    assert ident["attribution"] == {"based_on": True}  # never the upstream's name


def test_a_brand_without_a_tagline_drops_the_description(tmp_path, monkeypatch):
    out = brand_html.rebrand(INDEX, _use(tmp_path, monkeypatch, _named()))
    assert "description" not in out and 'content="Northwind Ops"' in out


def test_the_link_preview_image_and_a_raster_mark(tmp_path, monkeypatch):
    b = _use(
        tmp_path,
        monkeypatch,
        _named(),
        {"og.png": _png(1200, 630), "kit/mark.png": _png(512, 512)},
    )
    out = brand_html.rebrand(INDEX, b)
    assert f'property="og:image" content="/brand/{b.hash}/og.png"' in out
    assert 'name="twitter:card" content="summary_large_image"' in out
    assert f'<link rel="apple-touch-icon" href="/brand/{b.hash}/mark.png" />' in out
    assert brand_html.manifest(b)["icons"] == [
        {
            "src": f"/brand/{b.hash}/mark.png",
            "sizes": "512x512",
            "type": "image/png",
            "purpose": "any",
        }
    ]


def test_names_are_escaped_everywhere(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch, _named(name='A & B \\"Ops\\"'))
    out = brand_html.rebrand(INDEX, b)
    assert "<title>A &amp; B &quot;Ops&quot;</title>" in out
    slot = brand_html.rebrand(
        "<h1><!-- brand:lockup-notag-dark -->x<!-- /brand:lockup-notag-dark --></h1>", b
    )
    assert '<span class="brand-wordmark">A &amp; B &quot;Ops&quot;</span>' in slot


def test_a_lockup_slot_without_a_kit_is_the_wordmark_and_the_glyph_is_empty(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch, _named())
    page = (
        "<!-- brand:lockup-notag-dark --><svg>BL</svg><!-- /brand:lockup-notag-dark -->"
        "<p><!-- brand:glyph --><svg>g</svg><!-- /brand:glyph --> Sign in</p>"
    )
    out = brand_html.rebrand(page, b)
    assert '<span class="brand-wordmark">Northwind Ops</span>' in out
    assert "<!-- brand:glyph --><!-- /brand:glyph --> Sign in" in out
    assert "<svg>" not in out


def test_a_kit_is_inlined_sanitised_with_the_slot_role(tmp_path, monkeypatch):
    b = _use(
        tmp_path,
        monkeypatch,
        _named(),
        {"kit/lockup-dark.svg": LOCKUP, "kit/lockup-light.svg": LOCKUP_LIGHT, "kit/mark.svg": MARK},
    )
    page = (
        "<!-- brand:lockup-notag-dark -->x<!-- /brand:lockup-notag-dark -->"
        "<!-- brand:glyph -->y<!-- /brand:glyph -->"
    )
    out = brand_html.rebrand(page, b)
    assert (
        'class="brand-lockup brand-custom brand-on-dark" role="img" aria-label="Northwind Ops"'
        in out
    )
    assert 'class="brand-lockup brand-custom brand-on-light"' in out
    assert 'class="brand-glyph brand-custom" aria-hidden="true" focusable="false"' in out
    assert "#2ec4b6" in out and "<?xml" not in out


# --- files ------------------------------------------------------------------------------------


def test_the_generated_icon_is_the_initial_on_nightjars_plate(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch, _named(name="northwind"))
    icon = brand_html.generated_icon(b).decode()
    assert ">N</text>" in icon and brand_html.DEFAULT_ACCENT in icon
    assert "M18 17 L33 32 L18 47" not in icon  # BattleLab's chevron, never on a renamed icon


def test_the_manifest_keeps_the_app_identity(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch, _named(extra='short_name = "Northwind"\n'))
    m = brand_html.manifest(b)
    assert (m["name"], m["short_name"], m["description"]) == (
        "Northwind Ops",
        "Northwind",
        "Northwind Ops",
    )
    assert (m["id"], m["scope"], m["start_url"]) == ("/", "/", "/hq")
    assert m["icons"][0]["src"] == f"/brand/{b.hash}/icon.svg"


# --- through the app ----------------------------------------------------------------------------


def _client(auth_cfg, monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from agent_sessions import main

    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text(INDEX, encoding="utf-8")
    (dist / "share.html").write_text(
        INDEX.replace("<title>BattleLab</title>", "<title>Shared session · BattleLab</title>"),
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "_WEB_DIST", dist)
    return TestClient(main.create_app(auth_cfg), base_url="https://testserver")


def test_stock_pages_are_served_as_built(auth_cfg, monkeypatch, tmp_path):
    c = _client(auth_cfg, monkeypatch, tmp_path)
    assert c.get("/").text == INDEX
    login = c.get("/login").text
    assert "<title>BattleLab — sign in</title>" in login and BL_LOCKUP_PATH in login
    for path in ("/login", "/change-password"):
        assert "page-based-on" not in c.get(path).text, path
    assert c.get("/brand/anything/icon.svg").status_code == 404


def test_renamed_pages_are_served_rebranded(auth_cfg, monkeypatch, tmp_path):
    b = _use(tmp_path, monkeypatch, _named())
    c = _client(auth_cfg, monkeypatch, tmp_path)
    for path in ("/", "/dashboard", "/s/claude/abc"):
        page = c.get(path).text
        assert "<title>Northwind Ops</title>" in page, path
        assert f"/brand/{b.hash}/manifest.webmanifest" in page
    assert "<title>Shared session · Northwind Ops</title>" in c.get("/p/sometoken").text
    for path in ("/login", "/change-password"):
        page = c.get(path).text
        assert BL_LOCKUP_PATH not in page, path
        # The upstream's name only in the attribution a renamed deck always carries (#2551 goal 10).
        attribution = re.search(r'<p class="page-attrib" data-testid="page-based-on">.*?</p>', page)
        assert attribution, path
        assert "BattleLab" not in page.replace(attribution[0], ""), path
        assert '<span class="brand-wordmark">Northwind Ops</span>' in page, path


def test_renamed_sign_in_pages_carry_the_attribution(auth_cfg, monkeypatch, tmp_path):
    """Goal 10 of #2551: "Name is based on BattleLab · Source" on the pages a visitor sees before
    signing in, its Source link the brand's own source. The stock pages carry none of it
    (`test_stock_pages_are_served_as_built`)."""
    _use(tmp_path, monkeypatch, _named())
    c = _client(auth_cfg, monkeypatch, tmp_path)
    for path in ("/login", "/change-password"):
        page = c.get(path).text
        assert (
            '<p class="page-attrib" data-testid="page-based-on">Northwind Ops is based on BattleLab'
            f' · <a href="{SOURCE}" target="_blank" rel="noopener noreferrer">Source</a></p>'
        ) in page, path


@pytest.mark.parametrize("name", ["login", "login_totp", "change_password", "link_approve"])
def test_every_sign_in_family_template_carries_the_attribution(monkeypatch, tmp_path, name):
    """The TOTP step and the device-link approval too, which need a pending sign-in to reach over
    HTTP: rendered as the routes render them, renamed and stock."""
    from types import SimpleNamespace

    from agent_sessions import main

    env = main._TEMPLATES.env
    request = SimpleNamespace(headers={}, query_params={})

    def render() -> str:
        return env.get_template(f"{name}.html").render(request=request, csrf="x", error=None)

    assert "page-based-on" not in render()
    _use(tmp_path, monkeypatch, _named())
    page = render()
    assert (
        '<p class="page-attrib" data-testid="page-based-on">Northwind Ops is based on BattleLab'
        f' · <a href="{SOURCE}" target="_blank" rel="noopener noreferrer">Source</a></p>'
    ) in page


def test_the_brand_files_route(auth_cfg, monkeypatch, tmp_path):
    b = _use(
        tmp_path, monkeypatch, _named(), {"kit/lockup-dark.svg": LOCKUP, "og.png": _png(1200, 630)}
    )
    c = _client(auth_cfg, monkeypatch, tmp_path)
    r = c.get(f"/brand/{b.hash}/lockup_dark.svg")  # no sign-in needed: the sign-in page uses it
    assert r.status_code == 200 and r.headers["content-type"] == "image/svg+xml"
    assert "immutable" in r.headers["cache-control"]
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "default-src 'none'" in r.headers["content-security-policy"]
    assert b"<script" not in r.content
    assert c.get(f"/brand/{b.hash}/og.png").headers["content-type"] == "image/png"
    m = c.get(f"/brand/{b.hash}/manifest.webmanifest")
    assert m.headers["content-type"].startswith("application/manifest+json")
    assert json.loads(m.content)["name"] == "Northwind Ops"
    stale = c.get(f"/brand/{'0' * 16}/icon.svg", follow_redirects=False)
    assert stale.status_code == 307 and stale.headers["location"] == f"/brand/{b.hash}/icon.svg"
    assert stale.headers["cache-control"] == "no-store"
    assert c.get(f"/brand/{b.hash}/mark.svg").status_code == 404  # a role it didn't bring
    assert c.get(f"/brand/{b.hash}/../brand.toml").status_code == 404


#: A PNG that passes the signature sniff but stops inside its IHDR chunk (no width / height).
TRUNCATED_PNG = _png(512, 512)[:18]


@pytest.mark.parametrize("rel", ["kit/mark.png", "og.png"])
def test_a_png_with_a_damaged_size_header_is_refused_at_load(tmp_path, monkeypatch, rel):
    with pytest.raises(brand.BrandError, match="damaged PNG"):
        _use(tmp_path, monkeypatch, _named(), {"kit/lockup-dark.svg": LOCKUP, rel: TRUNCATED_PNG})


@pytest.mark.parametrize(
    "data",
    [
        TRUNCATED_PNG,
        _png(0, 512),
        _png(512, 512)[:8] + b"\0\0\0\x0dIHDX" + _png(512, 512)[16:],
        b"",
    ],
)
def test_png_size_never_raises(data):
    assert brand.png_size(data) is None


def test_a_damaged_png_that_reaches_the_files_still_serves_every_file(
    auth_cfg, monkeypatch, tmp_path
):
    """Defence in depth (Hermes on #2618): if a damaged PNG ever got past the loader, the manifest
    falls back to ``sizes: any`` and every other file of the brand keeps being served."""
    import dataclasses

    b = _use(
        tmp_path, monkeypatch, _named(), {"kit/lockup-dark.svg": LOCKUP, "og.png": _png(1200, 630)}
    )
    bad = brand.Asset(TRUNCATED_PNG, "image/png", "0" * 64)
    # A hash of its own: files() caches by hash, and another test may have built b's files.
    damaged = dataclasses.replace(b, assets={**b.assets, "mark": bad}, hash="d" * 16)
    c = _client(auth_cfg, monkeypatch, tmp_path)
    monkeypatch.setattr(brand, "_current", damaged)  # after create_app, which loads the pack
    assert brand.current() is damaged and damaged.hash not in brand_html._FILES
    m = c.get(f"/brand/{damaged.hash}/manifest.webmanifest")
    assert m.status_code == 200
    assert json.loads(m.content)["icons"][0] == {
        "src": f"/brand/{damaged.hash}/mark.png",
        "sizes": "any",
        "type": "image/png",
        "purpose": "any",
    }
    assert c.get(f"/brand/{damaged.hash}/lockup_dark.svg").status_code == 200
    assert c.get(f"/brand/{damaged.hash}/og.png").status_code == 200


def test_api_config_lists_the_brand_files(auth_cfg, monkeypatch, tmp_path):
    b = _use(tmp_path, monkeypatch, _named(), {"kit/lockup-dark.svg": LOCKUP})
    c = _client(auth_cfg, monkeypatch, tmp_path)
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert r.status_code == 303
    urls = c.get("/api/config").json()["brand"]["urls"]
    assert urls == {
        "icon": f"/brand/{b.hash}/icon.svg",
        "lockup_dark": f"/brand/{b.hash}/lockup_dark.svg",
        "lockup_light": None,
        "og": None,
        "manifest": f"/brand/{b.hash}/manifest.webmanifest",
        "accent": None,  # no colours of its own
    }


def test_only_the_active_brands_files_are_held(tmp_path, monkeypatch):
    first = _use(tmp_path, monkeypatch, _named())
    brand_html.files(first)
    second = brand.init({brand.EDITION_ENV: "whitelabel"})
    brand_html.files(second)
    assert list(brand_html._FILES) == [second.hash]


def test_pages_that_show_the_product_name_read_it_from_the_brand():
    """The server pages' copy names the product through the brand, never as a literal."""
    templates = Path(brand.__file__).parent / "templates"
    for page in templates.glob("*.html"):
        text = page.read_text(encoding="utf-8")
        outside_slots = brand_html._SLOT.sub("", text)
        assert "BattleLab" not in outside_slots, page.name


# --- a brand that only changes HQ keeps the stock kit (#2551) ----------------------------------


def test_a_brand_that_only_sets_hq_keeps_the_stock_kit_and_pages(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch, "[hq]\ngenerals = true\n")
    assert brand_html.custom(b)  # its own files are still served (a contact's portrait)
    assert not brand_html.custom_look(b)
    assert brand_html.urls(b) == brand_html.urls(brand.init({}))
    assert brand_html.rebrand(INDEX, b) == INDEX


@pytest.mark.parametrize(
    "toml",
    [
        'tagline = "Ops deck"\n',
        '[colors.dark]\naccent = "#3366ff"\n',
        '[links]\nsite = "https://example.com/"\n',
    ],
)
def test_any_change_to_the_stock_look_gets_the_brands_kit(tmp_path, monkeypatch, toml):
    b = _use(tmp_path, monkeypatch, toml)
    assert brand_html.custom_look(b)
    assert brand_html.urls(b)["manifest"] == f"/brand/{b.hash}/manifest.webmanifest"


def test_a_stock_named_brand_with_its_own_mark_gets_its_kit(tmp_path, monkeypatch):
    b = _use(tmp_path, monkeypatch, "", {"kit/mark.svg": MARK})
    assert brand_html.custom_look(b)
    assert brand_html.urls(b)["icon"] == f"/brand/{b.hash}/mark.svg"
