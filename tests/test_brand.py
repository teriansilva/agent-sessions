"""The brand contract (#2551 W0): editions, layers, validation, and the no-phone-home switch."""

from __future__ import annotations

import ast
import base64
import os
from pathlib import Path

import pytest

from agent_sessions import brand

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / "src" / "agent_sessions"
KIT = REPO / "web" / "src" / "brand"

SOURCE = "https://git.northwind.example/ops"
MARK = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
    '<rect width="32" height="32" fill="#2ec4b6"/></svg>'
)
LOCKUP = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 64">'
    '<rect width="64" height="64" fill="#2ec4b6"/></svg>'
)


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield
    brand.reset()


def _pack(root: Path, toml: str, files: dict[str, str | bytes] | None = None) -> Path:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(root, 0o700)
    (root / "brand.toml").write_text(toml, encoding="utf-8")
    for rel, content in (files or {}).items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content.encode() if isinstance(content, str) else content)
    return root


def _wl(pack: Path | None = None) -> dict[str, str]:
    env = {brand.EDITION_ENV: "whitelabel"}
    if pack is not None:
        env[brand.BRAND_DIR_ENV] = str(pack)
    return env


RENAMED = f'id = "northwind"\nname = "Northwind Ops"\n[links]\nsource_url = "{SOURCE}"\n'


# --- editions -----------------------------------------------------------------------------


def test_stock_edition_is_battlelab_as_it_ships():
    b = brand.load({})
    assert b.edition == "battlelab"
    assert (b.name, b.short_name, b.tagline) == ("BattleLab", "BattleLab", "Command & Code")
    assert b.links.source_url == "https://github.com/teriansilva/agent-sessions"
    assert b.battlelab_services and not b.renamed
    assert b.hq_generals and b.hq_default_contact == "random" and b.wording == "battlelab"
    assert b.layers == ("builtin",) and dict(b.assets) == {}
    assert b.public()["attribution"]["based_on"] is False


def test_the_hash_is_stable_and_follows_the_content(tmp_path):
    assert brand.load({}).hash == brand.load({}).hash
    assert brand.load({}).hash != brand.load(_wl()).hash  # the edition is part of it
    renamed = brand.load(_wl(_pack(tmp_path / "p", RENAMED)))
    assert renamed.hash != brand.load(_wl()).hash


def test_an_unknown_edition_refuses():
    with pytest.raises(brand.BrandError) as e:
        brand.load({brand.EDITION_ENV: "enterprise"})
    assert e.value.field == "edition"


def test_a_pack_without_the_whitelabel_edition_refuses_to_start(tmp_path):
    pack = _pack(tmp_path / "p", RENAMED)
    with pytest.raises(brand.BrandError) as e:
        brand.load({brand.BRAND_DIR_ENV: str(pack)})
    assert "whitelabel" in e.value.message


def test_whitelabel_with_nothing_customised_keeps_battlelab_defaults():
    b = brand.load(_wl())
    assert b.edition == "whitelabel"
    assert b.name == "BattleLab" and b.tagline == "Command & Code"
    assert b.battlelab_services  # the stock identity may still use BattleLab's services


# --- layers -------------------------------------------------------------------------------


def test_a_renamed_pack_inherits_none_of_battlelabs_identity(tmp_path):
    b = brand.load(_wl(_pack(tmp_path / "p", RENAMED)))
    assert b.name == "Northwind Ops" and b.short_name == "Northwind Ops"
    assert b.tagline == ""
    assert (b.links.site, b.links.docs, b.links.support) == ("", "", "")
    assert b.links.source_url == SOURCE
    assert b.renamed and not b.battlelab_services
    assert b.public()["attribution"] == {"based_on": True, "upstream": "BattleLab"}


def test_any_mounted_pack_turns_battlelab_services_off_even_unrenamed(tmp_path):
    b = brand.load(_wl(_pack(tmp_path / "p", 'id = "x"\n[colors.dark]\naccent = "#2ec4b6"\n')))
    assert b.name == "BattleLab" and not b.battlelab_services


def test_the_state_layer_wins_over_the_pack(tmp_path, monkeypatch):
    pack = _pack(tmp_path / "p", RENAMED)
    _pack(tmp_path / "state", 'tagline = "Operations, under control."\n')
    b = brand.load(_wl(pack))
    assert b.layers == ("builtin", "pack", "state")
    assert (b.name, b.tagline) == ("Northwind Ops", "Operations, under control.")


def test_a_managed_pack_ignores_in_app_edits(tmp_path):
    # `managed` is a top-level key: it goes before the [links] table.
    pack = _pack(tmp_path / "p", "managed = true\n" + RENAMED)
    _pack(
        tmp_path / "state", 'name = "Something Else"\n[links]\nsource_url = "https://x.example"\n'
    )
    b = brand.load(_wl(pack))
    assert b.name == "Northwind Ops" and b.managed and b.layers == ("builtin", "pack")


def test_the_state_layer_may_not_set_managed(tmp_path):
    _pack(tmp_path / "state", "managed = false\n")
    b = brand.load(_wl())
    assert b.problem.startswith("managed") and not b.battlelab_services


def test_a_broken_saved_brand_never_bricks_but_keeps_services_off(tmp_path):
    _pack(tmp_path / "state", 'name = "Renamed without a source"\n')
    b = brand.load(_wl())
    assert b.name == "BattleLab" and b.layers == ("builtin",)
    assert b.problem.startswith("links.source_url")
    assert not b.battlelab_services
    assert b.public()["problem"] == b.problem


MALFORMED = 'id = "x"\nname = "X"\n[links]\nsource_url = "https://git.x.example/x"\nsite = "https://[oops/"\n'


def test_a_malformed_url_in_a_pack_is_a_field_error(tmp_path):
    with pytest.raises(brand.BrandError) as e:
        brand.load(_wl(_pack(tmp_path / "p", MALFORMED)))
    assert e.value.field == "links.site"


def test_a_malformed_url_in_the_saved_brand_falls_back(tmp_path):
    _pack(tmp_path / "state", MALFORMED)
    b = brand.load(_wl())
    assert b.layers == ("builtin",) and b.problem.startswith("links.site")
    assert not b.battlelab_services


def test_an_invalid_pack_refuses_start(tmp_path):
    with pytest.raises(brand.BrandError):
        brand.load(_wl(_pack(tmp_path / "p", 'name = "No source"\n')))


# --- fields -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "toml, field",
    [
        ('name = "X"\n', "links.source_url"),
        ('name = "X"\n[links]\nsource_url = "http://x.example"\n', "links.source_url"),
        ('name = "X"\n[links]\nsource_url = "https://u:p@x.example"\n', "links.source_url"),
        ('name = "X"\n[links]\nsource_url = "javascript:alert(1)"\n', "links.source_url"),
        (f'name = "<b>X</b>"\n[links]\nsource_url = "{SOURCE}"\n', "name"),
        (f'name = "X\\u0007"\n[links]\nsource_url = "{SOURCE}"\n', "name"),
        (f'name = "{"x" * 49}"\n[links]\nsource_url = "{SOURCE}"\n', "name"),
        ('id = "Bad Id"\n', "id"),
        ("unknown = 1\n", "unknown"),
        ('[links]\nsupport = "ftp://x.example"\n', "links.support"),
        ('[endpoints]\nrelay = "https://relay.example/ws"\n', "endpoints.relay"),
        ('[endpoints]\nupdates_repo = "https://github.com/a/b"\n', "endpoints.updates_repo"),
        ('[colors.dark]\nbg_0 = "#000000"\n', "colors.dark.bg_0"),
        ('[colors.dark]\naccent = "teal"\n', "colors.dark.accent"),
        ('[colors.sepia]\naccent = "#000000"\n', "colors.sepia"),
        ('[wording]\nstyle = "pirate"\n', "wording.style"),
        ('[hq]\ngenerals = "no"\n', "hq.generals"),
        ('[hq]\ndefault_contact = "../x"\n', "hq.default_contact"),
        ("[attribution]\nbased_on = false\n", "attribution.based_on"),
    ],
)
def test_fields_are_validated(tmp_path, toml, field):
    with pytest.raises(brand.BrandError) as e:
        brand.load(_wl(_pack(tmp_path / "p", toml)))
    assert e.value.field == field


def test_valid_fields_are_normalised(tmp_path):
    toml = (
        RENAMED
        + 'support = "mailto:help@northwind.example"\n'
        + '[endpoints]\nrelay = "wss://relay.northwind.example/relay/ws"\nupdates_repo = "nw/ops"\n'
        + '[colors.dark]\naccent = "#2EC4B6"\n[colors.light]\naccent = "#0f8b80"\n'
        + '[wording]\nstyle = "neutral"\n[hq]\ngenerals = false\ndefault_contact = "off"\n'
    )
    # updates_repo is signature-checked (W6): its trust root comes with it.
    signers = (
        "release@northwind ssh-ed25519 "
        + base64.b64encode(b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + bytes(32)).decode()
    )
    pack = _pack(tmp_path / "p", toml, {"trust/release-signers": signers + "\n"})
    os.chmod(pack / "trust", 0o700)
    os.chmod(pack / "trust" / "release-signers", 0o600)
    b = brand.load(_wl(pack))
    assert b.links.support == "mailto:help@northwind.example"
    assert dict(b.endpoints) == {
        "relay": "wss://relay.northwind.example/relay/ws",
        "updates_repo": "nw/ops",
    }
    assert b.colors["dark"]["accent"] == "#2ec4b6"
    assert (b.wording, b.hq_generals, b.hq_default_contact) == ("neutral", False, "off")


def test_the_generals_are_always_on_in_the_stock_edition():
    assert brand.load({}).public()["hq"]["generals"] is True


# --- files --------------------------------------------------------------------------------


def test_svg_is_reduced_to_shapes_and_paint():
    hostile = (
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
        'viewBox="0 0 32 32" onload="alert(1)" style="background:url(https://x.example/t)">'
        "<script>alert(1)</script><foreignObject><div/></foreignObject>"
        '<style>@import url("https://x.example/a.css");</style>'
        '<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>'
        '<rect width="32" height="32" fill="url(#g)" onclick="x()" class="c"/>'
        '<rect width="1" height="1" fill="url(https://x.example/p)"/>'
        '<use href="#g"/><use xlink:href="https://x.example/s.svg#a"/>'
        '<a href="javascript:alert(1)"><path d="M0 0"/></a>'
        "</svg>"
    )
    out = brand.sanitize_svg("mark", hostile.encode()).decode()
    for gone in (
        "script",
        "foreignObject",
        "style",
        "onload",
        "onclick",
        "class=",
        "x.example",
        "javascript",
        "<a",
    ):
        assert gone not in out, gone
    assert 'fill="url(#g)"' in out and 'href="#g"' in out and "linearGradient" in out


@pytest.mark.parametrize(
    "data",
    [
        b'<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaa">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>',
        b"<html><body/></html>",
        b"<svg",
        b'<svg xmlns="http://www.w3.org/2000/svg">' + b" " * brand.SVG_MAX_BYTES + b"</svg>",
    ],
)
def test_svg_that_is_not_a_plain_document_is_refused(data):
    with pytest.raises(brand.BrandError):
        brand.sanitize_svg("mark", data)


def test_svg_element_count_and_depth_are_bounded():
    many = "".join('<rect width="1" height="1"/>' for _ in range(brand.SVG_MAX_ELEMENTS + 1))
    with pytest.raises(brand.BrandError, match="elements"):
        brand.sanitize_svg("mark", f'<svg xmlns="{brand._SVG_NS}">{many}</svg>'.encode())
    deep = "<g>" * (brand.SVG_MAX_DEPTH + 1) + "</g>" * (brand.SVG_MAX_DEPTH + 1)
    with pytest.raises(brand.BrandError, match="deeper"):
        brand.sanitize_svg("mark", f'<svg xmlns="{brand._SVG_NS}">{deep}</svg>'.encode())


def test_a_kit_svg_without_a_viewbox_is_refused(tmp_path):
    files = {"kit/mark.svg": f'<svg xmlns="{brand._SVG_NS}"><rect width="1" height="1"/></svg>'}
    with pytest.raises(brand.BrandError, match="viewBox"):
        brand.load(_wl(_pack(tmp_path / "p", RENAMED, files)))


def test_kit_roles_are_loaded_and_ratio_checked(tmp_path):
    files = {
        "kit/mark.svg": MARK,
        "kit/lockup-dark.svg": LOCKUP,
        "og.png": b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\xb0\0\0\x02\x76" + b"0" * 64,
    }
    b = brand.load(_wl(_pack(tmp_path / "p", RENAMED, files)))
    assert set(b.assets) == {"mark", "lockup_dark", "og"}
    assert b.assets["mark"].mime == "image/svg+xml" and b.assets["og"].mime == "image/png"

    with pytest.raises(brand.BrandError) as e:
        brand.load(_wl(_pack(tmp_path / "q", RENAMED, {"kit/mark.svg": LOCKUP})))
    assert e.value.field == "mark"


def test_rasters_are_sniffed_not_trusted_by_extension(tmp_path):
    jpeg_as_png = {"kit/mark.png": b"\xff\xd8\xff\xe0" + b"0" * 64}
    with pytest.raises(brand.BrandError):
        brand.load(_wl(_pack(tmp_path / "p", RENAMED, jpeg_as_png)))
    html_as_og = {"og.png": b"<html><script>alert(1)</script></html>"}
    with pytest.raises(brand.BrandError):
        brand.load(_wl(_pack(tmp_path / "q", RENAMED, html_as_og)))


def test_two_formats_of_one_role_are_ambiguous(tmp_path):
    files = {"kit/mark.svg": MARK, "kit/mark.png": b"\x89PNG\r\n\x1a\n0"}
    with pytest.raises(brand.BrandError):
        brand.load(_wl(_pack(tmp_path / "p", RENAMED, files)))


def test_the_builtin_kit_pin_matches_web_src_brand():
    shas = {brand.kit_fingerprint(p.read_bytes()) for p in KIT.glob("*.svg")}
    assert shas and shas == brand.BUILTIN_KIT_SHA256


def test_a_renamed_brand_may_not_carry_battlelabs_logo(tmp_path):
    mark = (KIT / "mark-amber.svg").read_bytes()
    with pytest.raises(brand.BrandError) as e:
        brand.load(_wl(_pack(tmp_path / "p", RENAMED, {"kit/mark.svg": mark})))
    assert "BattleLab" in e.value.message


def test_a_writable_or_foreign_brand_dir_is_refused(tmp_path):
    pack = _pack(tmp_path / "p", RENAMED)
    os.chmod(pack, 0o770)
    with pytest.raises(brand.BrandError) as e:
        brand.load(_wl(pack))
    assert "writable" in e.value.message


def test_symlinks_in_a_pack_are_refused(tmp_path):
    pack = _pack(tmp_path / "p", RENAMED)
    (pack / "kit").mkdir()
    (pack / "kit" / "mark.svg").symlink_to("/etc/hostname")
    with pytest.raises(brand.BrandError):
        brand.load(_wl(pack))


# --- the snapshot -------------------------------------------------------------------------


def test_init_installs_the_snapshot_and_current_reads_it(tmp_path):
    b = brand.init(_wl(_pack(tmp_path / "p", RENAMED)))
    assert brand.current() is b
    brand.reset()
    assert brand.current().name == "BattleLab"  # lazily loaded from the (clean) environment


# --- no phone-home ------------------------------------------------------------------------


@pytest.mark.parametrize(
    "url, ours",
    [
        ("https://relay.battlelab.superstatus.io/catalogs/gallery/v1", True),
        ("wss://relay.battlelab.superstatus.io/relay/ws", True),
        ("https://analytics.superstatus.io/api/send", True),
        ("https://docs.battlelabos.com/guide", True),
        ("https://abc.hook.battlelabos.com/", True),
        ("https://github.com/teriansilva/agent-sessions.git", True),
        ("https://github.com/TerianSilva/agent-sessions/releases/latest", True),
        ("https://api.github.com/repos/teriansilva/agent-sessions", True),
        ("github.com/teriansilva/agent-sessions-changelog", True),
        # every git remote spelling (#2615 review): scp-like, ssh://, git://
        ("git@github.com:teriansilva/agent-sessions.git", True),
        ("git@github.com:/TerianSilva/agent-sessions", True),
        ("github.com:teriansilva/agent-sessions", True),
        ("ssh://git@github.com/teriansilva/agent-sessions.git", True),
        ("ssh://git@github.com:22/teriansilva/agent-sessions.git", True),
        ("git://github.com/teriansilva/agent-sessions.git", True),
        ("git@git.battlelabos.com:battlelab/agent-sessions.git", True),
        ("git@github.com:northwind/ops.git", False),
        ("git@git.northwind.example:ops/battlelab.git", False),
        # unparseable fails closed
        ("https://[not-an-ip/x", True),
        ("https://github.com/northwind/ops", False),
        ("https://api.github.com/repos/northwind/ops", False),
        ("https://notsuperstatus.io/", False),
        ("https://relay.northwind.example/", False),
    ],
)
def test_battlelab_urls_are_recognised(url, ours):
    assert brand.is_battlelab_url(url) is ours


def test_require_battlelab_service(tmp_path):
    brand.init({})
    brand.require_battlelab_service("gallery")  # stock: allowed
    brand.init(_wl(_pack(tmp_path / "p", RENAMED)))
    with pytest.raises(brand.ServiceOff) as e:
        brand.require_battlelab_service("gallery")
    assert e.value.service == "gallery"
    with pytest.raises(brand.ServiceOff):
        brand.require_battlelab_service(
            "updates", "https://github.com/teriansilva/agent-sessions.git"
        )
    brand.require_battlelab_service(
        "updates", "https://git.northwind.example/ops.git"
    )  # re-pointed


# Every module whose CODE (not a comment or docstring) names a BattleLab-run host. "guarded" ones
# connect to it and must ask brand first; "link" ones only show it and are W1's (brand.links).
HOST_MODULES: dict[str, str] = {
    "analytics.py": "guarded",
    "gallery/gallery_client.py": "guarded",
    "plugins/freshness_client.py": "guarded",
    "plugins/feed_client.py": "guarded",
    "update.py": "guarded",
    "changelog_feed.py": "guarded",
    "agent_catalog.py": "link",
    "docs_index.py": "link",
    "gallery/files.py": "link",
    "gallery/library.py": "link",
    "routes/plugins.py": "link",
    "artifact_store.py": "link",
}


def _host_literals(path: Path) -> list[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    docstrings = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Module | ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef):
            body = getattr(node, "body", [])
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant):
                docstrings.add(id(body[0].value))
    hits = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Constant)
            and isinstance(node.value, str)
            and id(node) not in docstrings
        ):
            v = node.value
            if any(h in v for h in ("superstatus.io", "battlelabos.com", "teriansilva")):
                hits.append(v)
    return hits


def test_every_module_naming_a_battlelab_host_is_classified():
    found = {
        str(p.relative_to(SRC))
        for p in SRC.rglob("*.py")
        if p.name != "brand.py" and _host_literals(p)
    }
    assert found == set(HOST_MODULES), (
        "A module names a BattleLab-run host. If it CONNECTS there, call "
        "brand.require_battlelab_service before it does and list it as guarded; if it only shows "
        "the link, list it as a link (W1 moves it to brand.links)."
    )


@pytest.mark.parametrize("rel", [m for m, kind in HOST_MODULES.items() if kind == "guarded"])
def test_guarded_modules_ask_brand_first(rel):
    text = (SRC / rel).read_text(encoding="utf-8")
    # `brand.endpoint(...)` is W6's seam: it raises ServiceOff where BattleLab's service may not be
    # used, and returns the brand's own service instead of BattleLab's when it names one.
    assert any(
        ask in text
        for ask in ("require_battlelab_service", "battlelab_services", "brand.endpoint(")
    )


# --- the guarded clients, under a renamed brand -------------------------------------------


@pytest.fixture
def renamed(tmp_path, monkeypatch):
    pack = _pack(tmp_path / "renamed", RENAMED)
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    return brand.init()


def test_analytics_is_unavailable_when_renamed(renamed, monkeypatch):
    from agent_sessions import analytics

    monkeypatch.setenv("AGENT_SESSIONS_ANALYTICS", "1")
    assert analytics.available() is False
    assert analytics.public_state()["available"] is False


def test_analytics_stays_available_in_the_stock_edition(monkeypatch):
    from agent_sessions import analytics

    monkeypatch.setenv("AGENT_SESSIONS_ANALYTICS", "1")
    brand.init({})
    assert analytics.available() is True


def _no_network(*_a, **_k):
    raise AssertionError("a BattleLab-run service was contacted")


def test_the_update_check_never_reaches_battlelabs_repository(renamed, monkeypatch):
    from agent_sessions import changelog_feed, update

    monkeypatch.delenv("AGENT_SESSIONS_REPO", raising=False)
    monkeypatch.setattr(update, "latest_ref", _no_network)
    monkeypatch.setattr(changelog_feed, "refresh", _no_network)
    info = update.check()
    assert info["edition_off"] is True and info["update_available"] is False
    assert update.apply() is False


@pytest.mark.parametrize(
    "repo",
    [
        "https://github.com/teriansilva/agent-sessions.git",
        "ssh://git@github.com/teriansilva/agent-sessions.git",
        "git@github.com:teriansilva/agent-sessions.git",
    ],
)
def test_every_spelling_of_battlelabs_repository_is_blocked(renamed, monkeypatch, tmp_path, repo):
    from agent_sessions import changelog_feed, update

    monkeypatch.setenv("AGENT_SESSIONS_REPO", repo)
    monkeypatch.setattr(update, "latest_ref", _no_network)
    monkeypatch.setattr(update, "_main_update_verdict", _no_network)
    monkeypatch.setattr(changelog_feed, "_home", lambda: tmp_path)
    (tmp_path / "current").mkdir()
    monkeypatch.setattr(changelog_feed, "_fetch", _no_network)
    monkeypatch.setattr(changelog_feed, "_LAST_TRY", None)
    assert update.edition_blocks() is True
    assert update.check()["edition_off"] is True
    assert update.apply() is False
    assert changelog_feed.refresh(force=True) is False


def test_a_blocked_update_is_off_not_up_to_date_and_contacts_nothing(renamed, monkeypatch, caplog):
    """#2904: the daily pass answered "up-to-date" for an install it had not been able to check."""
    from agent_sessions import changelog_feed, update

    monkeypatch.delenv("AGENT_SESSIONS_REPO", raising=False)
    monkeypatch.setattr(update, "_SPAWNED_AT", None)
    monkeypatch.setattr(update, "latest_ref", _no_network)
    monkeypatch.setattr(update, "apply", _no_network)
    monkeypatch.setattr(changelog_feed, "refresh", _no_network)
    assert update.autoupdate() == "off"
    assert [r.levelname for r in caplog.records if "auto-update: off" in r.message] == ["WARNING"]


def test_a_repointed_update_repository_is_allowed(renamed, monkeypatch):
    from agent_sessions import update

    monkeypatch.setenv("AGENT_SESSIONS_REPO", "https://git.northwind.example/ops.git")
    assert update.edition_blocks() is False


def test_the_changelog_refresh_does_not_fetch(renamed, monkeypatch, tmp_path):
    from agent_sessions import changelog_feed

    monkeypatch.delenv("AGENT_SESSIONS_REPO", raising=False)
    monkeypatch.setattr(changelog_feed, "_home", lambda: tmp_path)
    (tmp_path / "current").mkdir()
    monkeypatch.setattr(changelog_feed, "_fetch", _no_network)
    monkeypatch.setattr(changelog_feed, "_LAST_TRY", None)
    assert changelog_feed.refresh(force=True) is False


def test_the_gallery_is_off(renamed):
    import asyncio

    from agent_sessions.gallery import contract, gallery_client

    with pytest.raises(contract.GalleryError, match="not available in this edition"):
        asyncio.run(gallery_client._get(object(), gallery_client.BASE + "/x", 10))


def test_freshness_statements_are_not_fetched(renamed):
    import asyncio

    from agent_sessions.plugins import freshness, freshness_client

    feed_name = next(iter(freshness.FEEDS))
    assert asyncio.run(freshness_client.fetch(object(), feed_name)) is None


def test_the_plugin_feed_is_off(renamed):
    import asyncio

    from agent_sessions.plugins import feed, feed_client

    with pytest.raises(feed.FeedError, match="not available in this edition"):
        asyncio.run(feed_client.fetch_pair(object()))


def test_the_authenticator_label_is_the_brand_name(renamed, tmp_path):
    from agent_sessions import twofactor

    out = twofactor.begin_enrollment("marcus", tmp_path / "2fa.json")
    assert "issuer=Northwind%20Ops" in out["otpauth_uri"]


def test_the_authenticator_label_stays_battlelab_in_stock(tmp_path):
    from agent_sessions import twofactor

    brand.init({})
    assert (
        "issuer=BattleLab"
        in twofactor.begin_enrollment("marcus", tmp_path / "2fa.json")["otpauth_uri"]
    )


# --- the app ------------------------------------------------------------------------------


def _app_client(cfg):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    return TestClient(create_app(cfg), base_url="https://testserver")


def _config(c, cfg):
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return c.get("/api/config").json()


def test_api_config_carries_the_stock_brand(auth_cfg):
    d = _config(_app_client(auth_cfg), auth_cfg)
    from agent_sessions import brand_html

    stock = brand.load({})
    assert d["brand"] == {**stock.public(), "urls": brand_html.urls(stock)}  # + file URLs (W1)


def test_api_config_carries_a_renamed_brand(auth_cfg, renamed):
    d = _config(_app_client(auth_cfg), auth_cfg)["brand"]
    assert d["edition"] == "whitelabel" and d["name"] == "Northwind Ops"
    assert d["battlelab_services"] is False
    assert d["attribution"]["based_on"] is True and d["links"]["source"] == SOURCE
    assert "assets" not in d  # identity and switches only, never files


def test_api_config_says_which_services_the_brand_runs_itself(auth_cfg, tmp_path, monkeypatch):
    """W6: the SPA names "the relay" for a brand's own relay and BattleLab's relay otherwise, so
    the config says which endpoints the brand set, as booleans only (never the URLs)."""
    from agent_sessions import brand_html

    stock = brand.load({})
    assert stock.public()["own_endpoints"] == {"relay": False, "analytics": False}
    toml = RENAMED + '[endpoints]\nrelay = "wss://relay.northwind.example"\n'
    pack = _pack(tmp_path / "own-relay", toml)
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    own = brand.init()
    assert own.public()["own_endpoints"] == {"relay": True, "analytics": False}
    d = _config(_app_client(auth_cfg), auth_cfg)["brand"]
    assert d["own_endpoints"] == {"relay": True, "analytics": False}
    assert "relay.northwind.example" not in str(d)
    assert "own_endpoints" not in brand_html.public_identity(own)  # a page's meta: identity only


def test_an_invalid_pack_refuses_to_build_the_app(auth_cfg, tmp_path, monkeypatch):
    from agent_sessions.main import create_app

    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(_pack(tmp_path / "bad", 'name = "No source"\n')))
    with pytest.raises(brand.BrandError, match="source_url"):
        create_app(auth_cfg)


def test_templates_can_read_the_brand():
    from agent_sessions.main import _TEMPLATES

    brand.init({})
    assert _TEMPLATES.env.from_string("{{ brand().name }}").render() == "BattleLab"
