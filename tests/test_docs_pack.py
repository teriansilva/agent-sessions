"""The in-app manual from a brand pack's ``docs/`` (#2551 W6, `docs/invariants/hq-manual.md`): a
renamed instance answers from its pack's manual or has none, never BattleLab's; the folder is
pinned at import, walked and indexed lazily within its caps, transcludes nothing and never follows
a link."""

from __future__ import annotations

import asyncio
import os
from dataclasses import replace
from pathlib import Path

import pytest

import test_brand_endpoints as tbe
from agent_sessions import ask_docs, brand, brand_services, docs_index

DOCS_LINK = "https://help.northwind.example/manual"
WITH_LINK = tbe.RENAMED + f'docs = "{DOCS_LINK}/"\n'


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    monkeypatch.setattr(docs_index, "_INDEX", None)
    monkeypatch.setattr(docs_index, "_REFUSED", None, raising=False)
    brand.reset()
    yield
    brand.reset()


def _page(root: Path, rel: str, text: str) -> Path:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    return p


def _mount(monkeypatch, pack: Path) -> brand.Brand:
    """Start an instance on ``pack``: the brand loads it and the manual pins its ``docs/``."""
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    monkeypatch.setattr(docs_index, "_PACK", docs_index.resolve_pack())
    monkeypatch.setattr(docs_index, "_INDEX", None)
    brand.reset()
    return brand.init()


@pytest.fixture
def pack(tmp_path):
    root = tbe._pack(tmp_path / "pack", WITH_LINK)
    _page(
        root,
        "docs/guide/shifts.md",
        "# Shifts\n\n## Hand over a shift\n\nOpen **Rota → Hand over** and pick the next lead.\n",
    )
    _page(root, "docs/index.md", "# Northwind Ops manual\n\nWelcome aboard.\n")
    return root


# ---- which manual --------------------------------------------------------------------------------


def test_the_stock_edition_reads_the_release_manual():
    src = docs_index.source()
    assert isinstance(src, docs_index.Source) and src.kind == "release"
    assert src.base == docs_index.PUBLIC


def test_a_pack_with_docs_answers_from_them_and_links_to_the_brands_site(monkeypatch, pack):
    _mount(monkeypatch, pack)
    hits = docs_index.search("hand over a shift")
    assert hits and hits[0]["page"] == "guide/shifts"
    assert hits[0]["link"] == f"{DOCS_LINK}/guide/shifts#hand-over-a-shift"
    # Nothing of BattleLab's manual is in it.
    assert docs_index.search("Home Free pairing relay") == []
    assert all("battlelabos" not in c.link for c in docs_index._INDEX.chunks.values())


def test_a_pack_manual_without_a_docs_link_names_pages_without_links(monkeypatch, tmp_path):
    root = tbe._pack(tmp_path / "p", tbe.RENAMED)
    _page(root, "docs/shifts.md", "# Shifts\n\n## Hand over\n\nPick the next lead.\n")
    _mount(monkeypatch, root)
    hit = docs_index.search("next lead")[0]
    assert hit["link"] == ""
    assert ask_docs.not_covered() == (
        "The manual installed with this Northwind Ops doesn't cover that."
    )
    chunk = docs_index.read(hit["id"])
    answer = {"covered": True, "answer": "Pick the next lead.", "cites": [hit["id"]]}
    out = ask_docs._cited(answer, {hit["id"]: {}}, None)
    assert out.endswith("From the manual:\n- Shifts → Hand over") and "](" not in out
    assert chunk.base == ""


def test_linkless_citations_name_every_section_once(monkeypatch, tmp_path):
    # Without a docs site every link is "": citations are told apart by their section, so two
    # pages are two lines (not the first twice over), and two parts of one section are one.
    root = tbe._pack(tmp_path / "p", tbe.RENAMED)
    long = "Rotate the pager weekly. " * 400  # longer than one chunk: two parts, one section
    _page(root, "docs/shifts.md", f"# Shifts\n\n## Hand over\n\n{long}\n")
    _page(root, "docs/rota.md", "# Rota\n\n## Swap a day\n\nAsk the lead to swap.\n")
    _mount(monkeypatch, root)
    parts = [c for c in docs_index._index().chunks.values() if c.page == "shifts"]
    rota = docs_index.search("swap a day")[0]
    assert len(parts) > 1 and rota["page"] == "rota"
    ids = [parts[0].id, parts[1].id, rota["id"]]
    answer = {"covered": True, "answer": "Rotate, or swap.", "cites": ids}
    out = ask_docs._cited(answer, dict.fromkeys(ids, {}), None)
    assert out.endswith("From the manual:\n- Shifts → Hand over\n- Rota → Swap a day")
    call = ask_docs._cited(answer, dict.fromkeys(ids, {}), "call")
    assert call.endswith("That's from the manual: Shifts → Hand over; Rota → Swap a day.")


def test_a_pack_page_over_a_megabyte_is_indexed_not_dropped(monkeypatch, tmp_path):
    # The release manual's 1 MB per-file limit is not a pack's: a page the walk accepted (within
    # the pack's 6 MiB) is in the index, and About's count matches what search can find.
    root = tbe._pack(tmp_path / "p", tbe.RENAMED)
    filler = ("Lorem ipsum dolor sit amet. " * 40 + "\n\n") * 1000
    body = f"# Everything\n\n## All of it\n\n{filler}\n## The end\n\nzanzibarquill closes it.\n"
    assert docs_index.FILE_MAX < len(body.encode()) < docs_index.PACK_BYTES_MAX
    _page(root, "docs/everything.md", body)
    _mount(monkeypatch, root)
    assert docs_index.status()["pages"] == 1 and docs_index.status()["problem"] is None
    hits = docs_index.search("zanzibarquill")
    assert hits and hits[0]["page"] == "everything"


def test_a_renamed_instance_without_a_pack_manual_has_none(monkeypatch, tmp_path):
    _mount(monkeypatch, tbe._pack(tmp_path / "p", tbe.RENAMED))
    assert docs_index.source() is None
    assert docs_index.search("pairing") is None
    assert ask_docs.not_installed() == (
        "The Northwind Ops manual isn't installed with this Northwind Ops, so I can't look that up."
    )


def test_an_in_app_rename_turns_battlelabs_manual_off():
    stock = brand.current()
    assert isinstance(docs_index.source(), docs_index.Source)
    brand.install(replace(stock, edition=brand.WHITELABEL, name="Northwind Ops"))
    assert docs_index.source() is None
    assert docs_index.search("pairing") is None


def test_the_stock_replies_are_unchanged():
    assert ask_docs.not_covered() == (
        "The manual installed with this BattleLab doesn't cover that. The full manual is at "
        "https://docs.battlelabos.com."
    )
    assert ask_docs.not_installed() == (
        "The BattleLab manual isn't installed with this BattleLab, so I can't look that up."
    )
    assert ask_docs.note().startswith("manual text from the BattleLab release that is running")


def test_the_pack_replies_name_the_brand_and_its_site(monkeypatch, pack):
    _mount(monkeypatch, pack)
    assert ask_docs.not_covered() == (
        f"The manual installed with this Northwind Ops doesn't cover that. The full manual is at "
        f"{DOCS_LINK}."
    )
    assert "Northwind Ops ships" in ask_docs.note() and "BattleLab" not in ask_docs.note()


# ---- pinned, lazy, capped ------------------------------------------------------------------------


def test_the_pack_folder_is_pinned_when_resolved(monkeypatch, tmp_path):
    """A pack mounted through a ``current`` link: switching the link after start changes nothing
    a running process reads."""
    for v, word in (("v1", "lighthouse"), ("v2", "submarine")):
        root = tbe._pack(tmp_path / v, tbe.RENAMED)
        _page(root, "docs/a.md", f"# A\n\n## Word\n\n{word}\n")
    (tmp_path / "current").symlink_to(tmp_path / "v1")
    _mount(monkeypatch, tmp_path / "current")
    (tmp_path / "current").unlink()
    (tmp_path / "current").symlink_to(tmp_path / "v2")
    assert docs_index.search("lighthouse") and docs_index.search("submarine") == []


def test_loading_the_brand_neither_walks_nor_counts_the_manual(monkeypatch, pack):
    monkeypatch.setattr(brand, "BRAND_MAX_BYTES", 4096)
    _page(pack, "docs/big.md", "# Big\n\n" + "words " * 2000)
    for n in range(docs_index.PACK_PAGES_MAX + 5):
        _page(pack, f"docs/many/p{n}.md", f"# P{n}\n")

    def no_walk(*_a, **_k):
        raise AssertionError("the brand load walked the manual")

    monkeypatch.setattr(docs_index, "_pack_pages", no_walk)
    _mount(monkeypatch, pack)  # loads: docs/ is neither walked nor counted against the kit cap
    assert docs_index._INDEX is None


@pytest.mark.parametrize(
    ("cap", "value", "code"),
    [
        ("PACK_PAGES_MAX", 3, "too_many_pages"),
        ("PACK_BYTES_MAX", 100, "too_large"),
        ("PACK_ENTRIES_MAX", 4, "too_many_files"),
    ],
)
def test_a_pack_manual_over_a_cap_is_refused_whole(monkeypatch, pack, cap, value, code):
    for n in range(4):
        _page(pack, f"docs/more/p{n}.md", f"# Page {n}\n\n## Shift notes\n\nhand over {n}\n")
    _mount(monkeypatch, pack)
    monkeypatch.setattr(docs_index, cap, value)
    assert docs_index.search("hand over") is None
    assert docs_index.status()["problem"] == code
    row = {r["key"]: r for r in brand_services.services()["services"]}["manual"]
    assert (row["state"], row["problem"]) == ("off", code)


def test_the_real_caps():
    assert (docs_index.PACK_PAGES_MAX, docs_index.PACK_BYTES_MAX) == (500, 6 * 1024 * 1024)


def test_a_pack_manual_that_shrinks_back_under_its_cap_is_read_again(monkeypatch, pack):
    _mount(monkeypatch, pack)
    monkeypatch.setattr(docs_index, "PACK_PAGES_MAX", 2)
    extra = _page(pack, "docs/extra.md", "# Extra\n")
    assert docs_index.search("hand over") is None
    extra.unlink()
    assert docs_index.search("hand over")


def test_a_refused_rebuild_drops_the_previous_index(monkeypatch, pack):
    _mount(monkeypatch, pack)
    assert docs_index.search("hand over")
    monkeypatch.setattr(docs_index, "PACK_PAGES_MAX", 2)
    _page(pack, "docs/extra.md", "# Extra\n")
    assert docs_index.search("hand over") is None
    assert docs_index._INDEX is None


# ---- what the pack's manual may contain ----------------------------------------------------------


def test_links_and_hidden_names_are_not_the_manual(monkeypatch, pack, tmp_path):
    outside = tmp_path / "outside"
    _page(outside, "secret.md", "# Secret\n\n## Keys\n\nzebracode\n")
    _page(outside, "sub/more.md", "# More\n\n## Keys\n\nzebracode\n")
    (pack / "docs" / "linked.md").symlink_to(outside / "secret.md")
    _page(pack, "docs/.vitepress/cache.md", "# Cache\n\n## Keys\n\nzebracode\n")
    _page(pack, "docs/.hidden.md", "# Hidden\n\n## Keys\n\nzebracode\n")
    _page(pack, "docs/notes.txt", "zebracode\n")
    _mount(monkeypatch, pack)
    # The brand load refuses a symlink anywhere else in the pack; inside docs/ it is skipped.
    (pack / "docs" / "sub").symlink_to(outside / "sub", target_is_directory=True)
    assert docs_index.search("zebracode") == []
    assert sorted(p for p, _ in docs_index.pages(docs_index.source())) == ["guide/shifts", "index"]


def test_a_symlinked_docs_folder_refuses_the_pack(monkeypatch, tmp_path):
    root = tbe._pack(tmp_path / "p", tbe.RENAMED)
    _page(tmp_path, "elsewhere/a.md", "# A\n")
    (root / "docs").symlink_to(tmp_path / "elsewhere", target_is_directory=True)
    with pytest.raises(brand.BrandError, match="docs is a symlink"):
        _mount(monkeypatch, root)


def test_a_file_named_docs_is_no_manual(monkeypatch, tmp_path):
    root = tbe._pack(tmp_path / "p", tbe.RENAMED)
    (root / "docs").write_text("not a folder")
    _mount(monkeypatch, root)
    assert docs_index.search("folder") is None
    assert docs_index.status() == {
        "source": "pack",
        "pages": None,
        "problem": "not_a_folder",
        "base": "",
    }


def test_a_pack_page_transcludes_nothing(monkeypatch, pack):
    # INSTALL.md is in INCLUDES for the release; inside a pack's manual no include is followed.
    _page(pack, "docs/INSTALL.md", "# Install\n\n## Steps\n\nquartzmarker\n")
    _page(pack, "docs/setup.md", "# Setup\n\n<!--@include: ./INSTALL.md-->\n\n## Intro\n\nHello.\n")
    _mount(monkeypatch, pack)
    ids = [h["page"] for h in docs_index.search("quartzmarker")]
    assert ids == ["INSTALL"]  # found on its own page, never inside setup


def test_a_page_swapped_for_a_link_after_the_walk_is_not_read(tmp_path):
    target = _page(tmp_path, "secret.md", "secret\n")
    page = _page(tmp_path, "page.md", "# Page\n")
    page.unlink()
    page.symlink_to(target)
    assert docs_index._read_regular(page) is None
    assert docs_index._read_regular(target) == "secret\n"


def test_crlf_pages_read_like_text_mode(tmp_path):
    page = tmp_path / "p.md"
    page.write_bytes(b"# T\r\n\r\n## H\r\nbody\r\n")
    assert docs_index._read_regular(page) == "# T\n\n## H\nbody\n"


# ---- About → Services --------------------------------------------------------------------------


def _manual_row() -> dict:
    return {r["key"]: r for r in brand_services.services()["services"]}["manual"]


def test_about_lists_the_release_manual_in_the_stock_edition():
    row = _manual_row()
    assert (row["state"], row["url"], row["problem"]) == ("battlelab", docs_index.PUBLIC, None)
    assert row["pages"] > 20  # the real manual this checkout ships
    keys = [r["key"] for r in brand_services.services()["services"]]
    assert keys.index("manual") == keys.index("updates_repo") + 1


def test_about_lists_the_pack_manual_with_its_page_count(monkeypatch, pack):
    _mount(monkeypatch, pack)
    row = _manual_row()
    assert row == {
        "key": "manual",
        "name": "The in-app manual",
        "state": "brand",
        "url": DOCS_LINK,
        "trust": [],
        "pages": 2,
        "problem": None,
    }
    assert docs_index._INDEX is None  # counting pages built no index


def test_about_lists_the_manual_off_in_a_renamed_instance_without_one(monkeypatch, tmp_path):
    _mount(monkeypatch, tbe._pack(tmp_path / "p", tbe.RENAMED))
    row = _manual_row()
    assert (row["state"], row["url"], row["pages"], row["problem"]) == ("off", None, None, None)


def test_the_hq_tools_read_the_pack_manual(monkeypatch, pack):
    from types import SimpleNamespace

    _mount(monkeypatch, pack)
    turn = SimpleNamespace(doc_refs=set())
    out, meta = asyncio.run(ask_docs.search(turn, {"query": "hand over a shift"}))
    assert out["installed"] and meta == {"count": len(out["hits"])}
    assert "Northwind Ops ships" in out["note"]
    cid = out["hits"][0]["id"]
    view, _ = asyncio.run(ask_docs.read(turn, {"id": cid}))
    assert "Rota → Hand over" in view["manual_text"]
    assert view["link"].startswith(DOCS_LINK)


def test_the_release_root_and_the_pack_resolve_independently(tmp_path):
    assert docs_index.resolve_pack("") is None
    assert docs_index.resolve_pack(str(tmp_path / "missing")) is None
    root = tbe._pack(tmp_path / "p", tbe.RENAMED)
    (root / "docs").mkdir()
    assert docs_index.resolve_pack(str(root)) == Path(os.path.realpath(root)) / "docs"
