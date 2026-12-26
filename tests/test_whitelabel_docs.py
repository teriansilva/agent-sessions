"""The white-label guide and the Northwind sample pack, docs side (#2551 W7).

- ``docs/whitelabel.md``'s field and file reference is exactly what the loader's own table
  generates (``brand.reference_markdown``), and names every accepted key with its type, limit and
  conditional requirement. ``tests/test_brand_fields.py`` is the other side: every row driven
  through the loader.
- The sample pack in ``docs/whitelabel/example-pack/`` loads through the production loader and the
  installer's entry point (``python -m agent_sessions.brand check``), with every service endpoint
  disabled, so it can't rot.
"""

from __future__ import annotations

import os
import re
import shutil
import stat
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

from agent_sessions import brand

REPO = Path(__file__).resolve().parent.parent
GUIDE = REPO / "docs" / "whitelabel.md"
SAMPLE = REPO / "docs" / "whitelabel" / "example-pack"
SITE_PAGE = REPO / "docs" / "site" / "guide" / "white-label.md"
BEGIN, END = "<!-- brand-reference:begin -->\n", "<!-- brand-reference:end -->"


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield
    brand.reset()


def _reference_block() -> str:
    text = GUIDE.read_text(encoding="utf-8")
    assert BEGIN in text and END in text, "docs/whitelabel.md lost its reference markers"
    return text[text.index(BEGIN) + len(BEGIN) : text.index(END)]


# --- the reference --------------------------------------------------------------------------


def test_the_guides_reference_is_the_generated_one():
    assert _reference_block() == brand.reference_markdown(), (
        "docs/whitelabel.md's reference differs from the loader's field table: replace the block "
        "between the brand-reference markers with `python -m agent_sessions.brand fields`"
    )


def _rows() -> dict[str, list[str]]:
    rows: dict[str, list[str]] = {}
    for line in _reference_block().splitlines():
        m = re.match(r"^\| `([^`]+)`", line)
        if m:
            cells = [c.strip() for c in re.split(r"(?<!\\)\|", line)[1:-1]]
            rows[m.group(1)] = cells
    return rows


@pytest.mark.parametrize("spec", brand.FIELDS, ids=lambda f: f.key)
def test_every_accepted_field_is_in_the_reference_with_its_rules(spec):
    rows = _rows()
    assert spec.key in rows, f"{spec.key} is missing from docs/whitelabel.md"
    key, typ, limits, required, default, notes = rows[spec.key]
    assert typ == spec.type
    if spec.max is not None:
        assert str(spec.max) in limits, (spec.key, limits)
    if spec.min is not None:
        assert str(spec.min) in limits
    for s in spec.schemes:
        assert f"`{s}:`" in limits
    for c in spec.choices:
        assert f"`{c}`" in limits
    if spec.required == "always":
        assert required.startswith("yes")
    elif spec.required == "renamed":
        assert "`name` is not BattleLab" in required
    by = [f.key for f in brand.FIELDS if spec.key in f.needs]
    for k in by:  # a conditional requirement: required when another field is set
        assert f"`{k}`" in required, (spec.key, required)
    for need in spec.needs:
        assert f"`{need}`" in notes
    if not (spec.required or by):
        assert required == "no"


def test_every_file_and_trust_root_is_in_the_reference():
    block = _reference_block()
    for stem, lo, hi in brand.KIT_ROLES.values():
        assert f"`{stem}.svg` or `{stem}.png`" in block
        assert f"{lo} to {hi}" in block
    assert f"`{brand.OG_STEM}.png` or `{brand.OG_STEM}.jpg`" in block
    for kind in brand.CONTACT_MEDIA:
        assert f"`{brand.HQ_DIR}/<id>/{kind}.*`" in block
    for name in brand.TRUST_FILES:
        row = next(ln for ln in block.splitlines() if ln.startswith(f"| `trust/{name}`"))
        for k in (f.key for f in brand.FIELDS if f"trust/{name}" in f.needs):
            assert f"`{k}`" in row
    assert f"at most {brand.BRAND_MAX_BYTES // (1024 * 1024)} MB" in block


def test_the_guide_covers_the_pack_format_and_the_licence():
    text = GUIDE.read_text(encoding="utf-8")
    for part in ("brand.toml", "kit/", "og.png", "hq/", "docs/", "trust/"):
        assert part in text, part
    for heading in (
        "## The two editions",
        "## What you can change, and what stays Nightjar",
        "## Install a white-label deck",
        "### Managed packs",
        "## Endpoints and trust roots",
        "## What stays BattleLab-named, and why",
        "## Licence duties",
    ):
        assert heading in text, heading
    assert "AGPL-3.0 §13" in text and "with your changes" in text
    # W6's minimum and its stronger recommendation are two different things, said apart.
    assert "**The minimum the loader enforces.**" in text
    assert "**The stronger setup we recommend.**" in text
    # The sample's addresses an operator must replace are named.
    for key in ("links.source_url", "links.site", "links.docs", "links.support"):
        assert f"`{key}`" in text.split("**Before you go live, replace:**")[1]


def test_the_manual_page_summarises_and_links_the_guide():
    page = SITE_PAGE.read_text(encoding="utf-8")
    assert "docs/whitelabel.md" in page
    assert "/guide/white-label" in (REPO / "docs/site/.vitepress/config.ts").read_text()


# --- the sample pack ------------------------------------------------------------------------


def _copy(tmp_path: Path) -> Path:
    """The sample as an operator installs it: a copy no one else can write (a checkout's modes
    follow the umask, and the loader refuses a group-writable pack)."""
    dst = tmp_path / "northwind"
    shutil.copytree(SAMPLE, dst)
    for p in [dst, *dst.rglob("*")]:
        mode = p.stat().st_mode
        p.chmod(stat.S_IMODE(mode) & ~(stat.S_IWGRP | stat.S_IWOTH))
    return dst


def test_the_sample_pack_loads_through_the_production_loader(tmp_path):
    pack = _copy(tmp_path)
    b = brand.load({brand.EDITION_ENV: "whitelabel", brand.BRAND_DIR_ENV: str(pack)})
    assert (b.name, b.id, b.layers) == ("Northwind Ops", "northwind", ("builtin", "pack"))
    assert b.renamed and not b.battlelab_services
    assert b.links.source_url.startswith("https://") and not b.managed
    assert set(b.assets) == {
        "lockup_dark",
        "lockup_light",
        "mark",
        "og",
        brand.contact_asset("c-ada", "portrait"),
        brand.contact_asset("c-tomas", "portrait"),
    }
    assert b.assets["og"].mime == "image/png" and brand.png_size(b.assets["og"].data) == (1200, 630)
    assert [c.id for c in b.hq_contacts] == ["c-ada", "c-tomas"]
    assert all(c.personality and c.role for c in b.hq_contacts)
    assert (b.hq_generals, b.hq_default_contact, b.wording) == (False, "c-ada", "neutral")
    assert dict(b.endpoints) == {} and dict(b.trust) == {}


def test_every_service_endpoint_of_the_sample_is_disabled_with_a_note():
    text = (SAMPLE / "brand.toml").read_text(encoding="utf-8")
    doc = tomllib.loads(text)
    assert doc.get("endpoints", {}) == {}
    section = text.split("[endpoints]", 1)[1].split("\n[", 1)[0]
    assert "DISABLED" in section
    for key in brand._keys("endpoints"):
        assert re.search(rf"^# {key} = ", section, re.M), f"no disabled line for {key}"
    assert not (SAMPLE / "trust").exists()


def test_the_sample_names_only_example_hosts(tmp_path):
    pack = _copy(tmp_path)
    b = brand.load({brand.EDITION_ENV: "whitelabel", brand.BRAND_DIR_ENV: str(pack)})
    flagged = {line.split(" ", 1)[0] for line in brand.sample_addresses(b)}
    assert flagged == {"links.site", "links.docs", "links.support", "links.source_url"}


def test_the_installers_entry_point_accepts_the_sample(tmp_path):
    pack = _copy(tmp_path)
    env = {k: v for k, v in os.environ.items() if not k.startswith("AGENT_SESSIONS_")}
    env[brand.STATE_DIR_ENV] = str(tmp_path / "state")
    r = subprocess.run(
        [sys.executable, "-m", "agent_sessions.brand", "check", "--", str(pack)],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout == "Northwind Ops\n"
    assert r.stderr.count("warning: ") == 4  # the four example addresses to replace


def test_the_sample_art_is_its_own_and_within_the_caps():
    for f in SAMPLE.rglob("*"):
        if f.is_file():
            assert not f.is_symlink()
    for role, (stem, _lo, _hi) in brand.KIT_ROLES.items():
        data = (SAMPLE / f"{stem}.svg").read_bytes()
        assert brand.kit_fingerprint(data) not in brand.BUILTIN_KIT_SHA256, role
        assert len(data) <= brand.SVG_MAX_BYTES
    total = sum(f.stat().st_size for f in SAMPLE.rglob("*") if f.is_file())
    assert total < brand.BRAND_MAX_BYTES // 20  # a sample stays small in the repository
