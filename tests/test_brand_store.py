"""Saving the in-app brand (#2551 W2): the strict candidate, the pointer swap and its recovery,
import and export, and the Settings → Brand routes.

What is pinned (the W2 issue's acceptance list): a rejected candidate leaves disk and memory
unchanged (fields, files, import); an interrupted save at each step; concurrent saves; a same-hash
save never deletes the directory the pointer names; a failed in-memory install after the pointer
replace is reported and the next start loads the new brand; only one brand remains over 50 swaps
(disk and RSS recorded); the largest valid brand saves in time; every archive rule; 409 from every
mutation route under a managed pack.
"""

from __future__ import annotations

import base64
import contextlib
import io
import os
import resource
import stat
import threading
import time
import zipfile
from pathlib import Path

import httpx
import pytest

from agent_sessions import brand, brand_store

SOURCE = "https://git.northwind.example/ops"
MARK = (
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
    b'<rect width="32" height="32" fill="#2ec4b6"/></svg>'
)
LOCKUP = (
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 64">'
    b'<rect width="64" height="64" fill="#2ec4b6"/></svg>'
)
#: The PNG signature plus a real IHDR (512 × 512): the loader refuses a PNG it can't size.
PNG_HEAD = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x02\x00\x00\x00\x02\x00"
PNG = PNG_HEAD + b"\x00" * 64


def _doc(**over) -> dict:
    doc = {
        "id": "northwind",
        "name": "Northwind Ops",
        "short_name": "Northwind",
        "tagline": "Operations, under control.",
        "links": {"site": "", "docs": "", "support": "", "source_url": SOURCE},
        "wording": {"style": "neutral"},
        "hq": {"generals": True, "default_contact": "random"},
    }
    doc.update(over)
    return doc


@pytest.fixture
def state(tmp_path, monkeypatch) -> Path:
    sdir = tmp_path / "state"
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(sdir))
    brand.reset()
    yield sdir
    brand.reset()


def _pack(root: Path, toml: str) -> Path:
    root.mkdir(mode=0o700, parents=True)
    (root / "brand.toml").write_text(toml, encoding="utf-8")
    return root


def _snapshots(sdir: Path) -> list[str]:
    snaps = sdir / brand.SNAPSHOTS
    return sorted(p.name for p in snaps.iterdir()) if snaps.is_dir() else []


def _pointer(sdir: Path) -> str:
    return (sdir / brand.POINTER).read_text().strip()


# ---- the transaction ------------------------------------------------------------------------


def test_a_save_commits_through_the_pointer_and_installs(state):
    saved = brand_store.save(_doc(), {"mark": MARK})
    assert not saved.install_error
    assert brand.current() is saved.brand
    assert saved.brand.name == "Northwind Ops" and "mark" in saved.brand.assets
    assert _snapshots(state) == [_pointer(state)]
    root = state / brand.SNAPSHOTS / _pointer(state)
    assert (root / "kit" / "mark.svg").is_file()
    assert stat.S_IMODE(root.stat().st_mode) == 0o700
    # The next start reads the same brand from disk.
    assert brand.load().hash == saved.brand.hash


@pytest.mark.parametrize(
    ("doc", "files", "field"),
    [
        (_doc(links={"source_url": "javascript:alert(1)"}), {}, "links.source_url"),
        (_doc(links={"source_url": ""}), {}, "links.source_url"),
        (_doc(colors={"light": {"accent": "#2ec4b"}}), {}, "colors.light.accent"),
        (_doc(colors={"light": {"accent_text": "#d9e36b"}}), {}, "colors.light.accent_text"),
        (_doc(managed=False), {}, "managed"),
        (_doc(), {"mark": b"<html><script>alert(1)</script></html>"}, "mark"),
        (_doc(), {"og": MARK}, "og"),
        (_doc(), {"mark": b"RIFF\x00\x00\x00\x00WEBPVP8 "}, "mark"),
    ],
)
def test_a_rejected_candidate_changes_nothing_on_disk_or_in_memory(state, doc, files, field):
    first = brand_store.save(_doc(), {"mark": MARK}).brand
    before = (_pointer(state), _snapshots(state))
    with pytest.raises(brand.BrandError) as e:
        brand_store.save(doc, files)
    assert e.value.field == field
    assert (_pointer(state), _snapshots(state)) == before
    assert brand.current() is first


def test_files_carry_over_are_replaced_by_format_and_removed(state):
    brand_store.save(_doc(), {"mark": MARK, "og": PNG})
    b = brand_store.save(_doc(tagline="Next")).brand
    assert {"mark", "og"} <= set(b.assets)
    b = brand_store.save(_doc(), {"mark": PNG}).brand
    root = state / brand.SNAPSHOTS / _pointer(state)
    assert (root / "kit" / "mark.png").is_file() and not (root / "kit" / "mark.svg").exists()
    assert b.assets["mark"].mime == "image/png"
    b = brand_store.save(_doc(), {"mark": None}).brand
    assert "mark" not in b.assets and "og" in b.assets


def test_a_same_hash_save_keeps_the_active_directory(state):
    brand_store.save(_doc(), {"mark": MARK})
    name = _pointer(state)
    brand_store.save(_doc(), {"mark": MARK})
    assert _pointer(state) == name and _snapshots(state) == [name]
    assert brand.load().name == "Northwind Ops"


def test_a_crash_before_the_pointer_keeps_the_old_brand_and_recovery_clears_it(state, monkeypatch):
    brand_store.save(_doc())
    old = _pointer(state)

    def die(*_a, **_k):
        raise KeyboardInterrupt  # the process dies here: nothing after this line runs

    monkeypatch.setattr(brand_store, "_write_pointer", die)
    with pytest.raises(KeyboardInterrupt):
        brand_store.save(_doc(tagline="Unsaved"))
    assert _pointer(state) == old
    assert len(_snapshots(state)) == 2  # the renamed directory nobody points at
    brand_store.recover()
    assert _snapshots(state) == [old]
    assert brand.load().tagline == "Operations, under control."


def test_a_crash_while_staging_leaves_nothing_behind(state, monkeypatch):
    brand_store.save(_doc())
    old = _pointer(state)
    monkeypatch.setattr(
        brand_store, "_fsync_tree", lambda _p: (_ for _ in ()).throw(OSError(5, "EIO"))
    )
    with pytest.raises(OSError):
        brand_store.save(_doc(tagline="Unsaved"))
    assert _snapshots(state) == [old]


def test_a_stage_left_by_a_killed_process_is_removed_at_start(state):
    brand_store.save(_doc())
    stray = state / brand.SNAPSHOTS / ".stage-killed"
    stray.mkdir()
    (stray / "brand.toml").write_text("name = 'x'")
    brand_store.recover()
    assert _snapshots(state) == [_pointer(state)]


def test_a_failed_install_after_the_pointer_is_reported_and_the_next_start_loads_it(
    state, monkeypatch
):
    first = brand_store.save(_doc()).brand

    def broken(_snapshot):
        raise RuntimeError("install failed")

    monkeypatch.setattr(brand, "install", broken)
    saved = brand_store.save(_doc(tagline="Committed"))
    assert saved.install_error == "install failed"
    assert brand.current() is first  # memory still has the old one
    assert brand.load().tagline == "Committed"  # disk has the new one
    assert len(_snapshots(state)) == 1


def test_concurrent_saves_serialise(state):
    errors: list[BaseException] = []

    def run(i: int) -> None:
        try:
            brand_store.save(_doc(tagline=f"Writer {i}"))
        except BaseException as e:  # noqa: BLE001
            errors.append(e)

    threads = [threading.Thread(target=run, args=(i,)) for i in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert _snapshots(state) == [_pointer(state)]
    assert brand.load().tagline.startswith("Writer ")


def test_the_w0_layout_is_read_then_replaced_by_the_first_save(state):
    state.mkdir(mode=0o700)
    (state / "brand.toml").write_text(
        f'id = "northwind"\nname = "Northwind Ops"\n[links]\nsource_url = "{SOURCE}"\n'
    )
    (state / "kit").mkdir()
    (state / "kit" / "mark.svg").write_bytes(MARK)
    assert brand.load().name == "Northwind Ops"
    b = brand_store.save(_doc(tagline="Moved")).brand
    assert "mark" in b.assets  # carried over from the old layout
    assert not (state / "brand.toml").exists() and not (state / "kit" / "mark.svg").exists()
    assert brand.load().tagline == "Moved"


def test_a_corrupt_pointer_falls_back_like_any_broken_saved_brand(state):
    brand_store.save(_doc())
    (state / brand.POINTER).write_text("../../etc\n")
    b = brand.load()
    assert b.name == "BattleLab" and "brand.current" in b.problem
    assert not b.battlelab_services


def test_a_save_repairs_a_corrupt_pointer(state):
    brand_store.save(_doc())
    (state / brand.POINTER).write_text("../../etc\n")
    assert brand.load().problem
    saved = brand_store.save(_doc(tagline="Repaired")).brand
    assert saved.tagline == "Repaired" and not saved.problem
    assert brand.load().tagline == "Repaired" and not brand.load().problem


def test_saves_are_refused_under_a_managed_pack_and_in_the_stock_edition(
    state, tmp_path, monkeypatch
):
    monkeypatch.setenv(brand.EDITION_ENV, "battlelab")
    with pytest.raises(brand.BrandError) as e:
        brand_store.save(_doc())
    assert e.value.field == "edition"
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    pack = _pack(
        tmp_path / "pack",
        f'id = "acme"\nname = "Acme"\nmanaged = true\n[links]\nsource_url = "{SOURCE}"\n',
    )
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    with pytest.raises(brand_store.Managed) as m:
        brand_store.save(_doc())
    assert m.value.pack_id == "acme"
    assert not (state / brand.SNAPSHOTS).exists()


def test_fifty_swaps_leave_one_brand_on_disk_and_memory_flat(state):
    """The W2 retirement check. RSS (``ru_maxrss``, KiB) and the state dir are recorded."""
    big = PNG_HEAD + os.urandom(1024 * 1024)
    sizes, rss = [], []
    for i in range(50):
        brand_store.save(_doc(tagline=f"Swap {i}"), {"og": big[:-1] + bytes([i])})
        sizes.append(sum(p.stat().st_size for p in state.rglob("*") if p.is_file()))
        rss.append(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
        assert len(_snapshots(state)) == 1
    print(f"state dir bytes: first {sizes[0]} last {sizes[-1]}; maxrss KiB {rss[0]} → {rss[-1]}")
    assert max(sizes) - min(sizes) < 4096
    assert rss[-1] - rss[10] < 32 * 1024  # no growth beyond noise after warm-up


def test_the_largest_valid_brand_saves_within_the_budget(state):
    """Every W2 file at its cap (W3's contacts add theirs). The budget is 1 s; the bound here is
    loose for a loaded CI runner, and the measured time is printed for the PR."""
    cap = brand.RASTER_MAX_BYTES
    png = PNG_HEAD + b"\x00" * (cap - len(PNG_HEAD))
    files = {"lockup_dark": png, "lockup_light": png, "mark": png, "og": png}
    t0 = time.perf_counter()
    brand_store.save(_doc(), files)
    took = time.perf_counter() - t0
    print(f"largest valid brand ({4 * cap // (1024 * 1024)} MiB) saved in {took:.3f} s")
    assert took < 5


# ---- import and export ----------------------------------------------------------------------


def _zip(entries: list[tuple[str, bytes, int]]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, body, mode in entries:
            info = zipfile.ZipInfo(name)
            info.external_attr = mode << 16
            zf.writestr(info, body)
    return buf.getvalue()


REG = stat.S_IFREG | 0o644
TOML = f'id = "northwind"\nname = "Northwind Ops"\n[links]\nsource_url = "{SOURCE}"\n'.encode()


def test_export_then_import_round_trips_the_brand(state):
    b = brand_store.save(
        _doc(colors={"dark": {"accent": "#2ec4b6"}}), {"mark": MARK, "og": PNG}
    ).brand
    pack = brand_store.export(b)
    assert brand_store.export(b) == pack  # deterministic
    names = zipfile.ZipFile(io.BytesIO(pack)).namelist()
    assert sorted(names) == ["brand.toml", "kit/mark.svg", "og.png"]
    brand_store.save(_doc(name="Other", tagline="x"), {"mark": None, "og": None})
    doc, files = brand_store.read_pack(pack)
    again = brand_store.save(doc, files, replace=True).brand
    assert again.hash == b.hash


def test_text_outside_the_bmp_saves_reloads_and_round_trips(state):
    # An emoji is two UTF-16 surrogates in JSON's \u escapes, which TOML refuses (#2659 review).
    doc = _doc(name="Northwind 🚀", short_name="NW 🚀", tagline="Ops 𝔘nder control ✓")
    b = brand_store.save(doc).brand
    assert (b.name, b.short_name, b.tagline) == ("Northwind 🚀", "NW 🚀", "Ops 𝔘nder control ✓")
    assert brand.load().name == "Northwind 🚀"
    pack = brand_store.export(b)
    brand_store.save(_doc(name="Other"))
    again = brand_store.save(*brand_store.read_pack(pack), replace=True).brand
    assert again.hash == b.hash and again.name == "Northwind 🚀"


@pytest.mark.parametrize(
    ("entries", "reason"),
    [
        ([("brand.toml", TOML, REG), ("../../hq/contacts.json", b"{}", REG)], "outside the pack"),
        ([("brand.toml", TOML, REG), ("/etc/passwd", b"x", REG)], "outside the pack"),
        ([("brand.toml", TOML, REG), ("kit\\mark.svg", MARK, REG)], "backslash"),
        (
            [("brand.toml", TOML, REG), ("kit/mark.svg", b"/etc/passwd", stat.S_IFLNK | 0o777)],
            "symbolic link",
        ),
        (
            [("brand.toml", TOML, REG), ("kit/mark.svg", b"", stat.S_IFCHR | 0o644)],
            "not a regular file",
        ),
        ([("brand.toml", TOML, REG), ("run.sh", b"#!/bin/sh", REG)], "not a file a brand pack has"),
        ([("brand.toml", TOML, REG), ("kit/./mark.svg", MARK, REG)], "not a normalised path"),
        ([("kit/mark.svg", MARK, REG)], "brand.toml is missing"),
        ([("brand.toml", b"managed = true\n" + TOML, REG)], "sets managed"),
        (
            [("brand.toml", TOML, REG), ("og.png", PNG + b"\x00" * brand.RASTER_MAX_BYTES, REG)],
            "the limit is",
        ),
    ],
)
def test_an_import_breaking_an_archive_rule_is_refused_and_changes_nothing(state, entries, reason):
    brand_store.save(_doc())
    before = (_pointer(state), _snapshots(state))
    with pytest.raises(brand_store.Refused) as e:
        doc, files = brand_store.read_pack(_zip(entries))
        brand_store.save(doc, files, replace=True)
    assert any(reason in r for r in e.value.reasons), e.value.reasons
    assert (_pointer(state), _snapshots(state)) == before


def test_an_import_lists_every_reason_at_once(state):
    entries = [("brand.toml", TOML, REG), ("../x", b"", REG), ("evil.exe", b"", REG)]
    with pytest.raises(brand_store.Refused) as e:
        brand_store.read_pack(_zip(entries))
    assert len(e.value.reasons) == 2


def test_an_import_with_a_lying_size_header_stops_at_the_cap(state):
    body = PNG + b"\x00" * (brand.RASTER_MAX_BYTES + 1024)
    raw = bytearray(_zip([("brand.toml", TOML, REG), ("og.png", body, REG)]))
    # Rewrite og.png's uncompressed size in the central directory to something small.
    cd = raw.rfind(b"PK\x01\x02")
    assert raw[cd + 46 : cd + 52] == b"og.png"
    raw[cd + 24 : cd + 28] = (1024).to_bytes(4, "little")
    with pytest.raises(brand_store.Refused) as e:
        brand_store.read_pack(bytes(raw))
    assert "og.png" in e.value.reasons[0]


def test_an_import_with_too_many_entries_or_not_a_zip_is_refused(state):
    many = [("brand.toml", TOML, REG)] + [(f"x{i}", b"", REG) for i in range(70)]
    with pytest.raises(brand_store.Refused, match="entries"):
        brand_store.read_pack(_zip(many))
    with pytest.raises(brand_store.Refused, match="not a .zip"):
        brand_store.read_pack(b"PK\x03\x04 not really")
    with pytest.raises(brand_store.Refused, match="larger than"):
        brand_store.read_pack(b"\x00" * (brand_store.IMPORT_MAX_BYTES + 1))


def test_the_document_writer_round_trips_through_the_loader(state):
    tricky = 'A "quoted" name\\ é 🚀 \t\x7f\x01'
    doc = _doc(
        tagline=tricky, colors={"dark": {"accent": "#2ec4b6"}, "light": {"accent": "#0f766e"}}
    )
    import tomllib

    assert tomllib.loads(brand_store.to_toml(doc)) == doc
    assert "🚀" in brand_store.to_toml(doc)  # UTF-8 as it is, not escaped
    with pytest.raises(brand.BrandError):
        brand_store.to_toml({"bad key": "x"})
    with pytest.raises(brand.BrandError, match="surrogate"):
        brand_store.to_toml({"name": "\ud83d"})


# ---- the routes -----------------------------------------------------------------------------


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _client(app, cfg) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://testserver",
        headers={"Origin": cfg.origin},
    )


async def _operator(app, cfg) -> httpx.AsyncClient:
    op = _client(app, cfg)
    r = await op.post("/login", data={"username": "marcus", "password": "hunter2"})
    assert r.status_code in (200, 303), r.text
    op.headers["X-CSRF-Token"] = (await op.get("/api/config")).json()["csrf"]
    return op


def _put(op: httpx.AsyncClient, doc: dict, **files: bytes):
    import json

    parts = {"document": (None, json.dumps(doc))}
    parts |= {role: (role, body, "application/octet-stream") for role, body in files.items()}
    return op.put("/api/brand", files=parts)


@pytest.mark.anyio
async def test_the_editor_saves_and_config_follows_at_once(auth_cfg, state):
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.get("/api/brand")
        assert r.status_code == 200
        ed = r.json()
        assert ed["editable"] and not ed["managed"]
        assert ed["limits"]["raster_max_bytes"] == brand.RASTER_MAX_BYTES
        assert ed["document"]["name"] == "BattleLab"
        r = await _put(op, {**_doc(), "remove": []}, mark=MARK)
        assert r.status_code == 200, r.text
        assert r.json()["brand"]["name"] == "Northwind Ops"
        assert r.json()["editor"]["files"]["mark"]["source"] == "state"
        cfg = (await op.get("/api/config")).json()
        assert cfg["brand"]["name"] == "Northwind Ops"
        r = await _put(op, _doc(links={"source_url": "ftp://x"}))
        assert r.status_code == 422 and r.json()["detail"]["field"] == "links.source_url"
        r = await op.get("/api/brand/export")
        assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
        assert 'filename="northwind-brand.zip"' in r.headers["content-disposition"]
        r = await op.post(
            "/api/brand/import",
            files={"file": ("p.zip", _zip([("../x", b"", REG)]), "application/zip")},
        )
        assert r.status_code == 422 and r.json()["detail"]["reasons"]
        r = await op.post(
            "/api/brand/import",
            files={"file": ("p.zip", _zip([("brand.toml", TOML, REG)]), "application/zip")},
        )
        assert r.status_code == 200 and r.json()["brand"]["tagline"] == ""


@pytest.mark.anyio
async def test_the_preview_is_the_servers_own_verdict(auth_cfg, state):
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.post("/api/brand/preview", json=_doc(colors={"dark": {"accent": "#2ec4b6"}}))
        body = r.json()
        assert r.status_code == 200 and body["problem"] is None
        assert body["themes"]["dark"]["family"]["accent"] == "#2ec4b6"
        assert body["themes"]["dark"]["on_accent_contrast"] >= 4.5
        r = await op.post("/api/brand/preview", json=_doc(colors={"light": {"accent": "#2ec4b"}}))
        assert r.json()["problem"]["field"] == "colors.light.accent"
        r = await op.post("/api/brand/preview", json=_doc(links={"support": "javascript:alert(1)"}))
        assert r.json()["problem"]["field"] == "links.support"
        # An unsaved name without a mark previews with the icon it will get: its initial.
        r = await op.post(
            "/api/brand/preview",
            json=_doc(name="kestrel & Co", colors={"dark": {"accent": "#2ec4b6"}}),
        )
        url = r.json()["generated_icon"]
        assert url.startswith("data:image/svg+xml;base64,")
        svg = base64.b64decode(url.split(",", 1)[1]).decode()
        assert ">K</text>" in svg and 'fill="#2ec4b6"' in svg


@pytest.mark.anyio
async def test_every_write_is_refused_under_a_managed_pack(auth_cfg, state, tmp_path, monkeypatch):
    from agent_sessions.main import create_app

    pack = _pack(
        tmp_path / "pack",
        f'id = "acme"\nname = "Acme"\nmanaged = true\n[links]\nsource_url = "{SOURCE}"\n',
    )
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        ed = (await op.get("/api/brand")).json()
        assert ed["managed"] and not ed["editable"] and ed["pack_id"] == "acme"
        r = await _put(op, _doc())
        assert r.status_code == 409 and "acme" in r.json()["detail"]
        r = await op.post(
            "/api/brand/import",
            files={"file": ("p.zip", _zip([("brand.toml", TOML, REG)]), "application/zip")},
        )
        assert r.status_code == 409
        assert (await op.get("/api/brand/export")).status_code == 200
    assert not (state / brand.SNAPSHOTS).exists()


@pytest.mark.anyio
async def test_the_stock_edition_has_no_editor_writes(auth_cfg, state, monkeypatch):
    from agent_sessions.main import create_app

    monkeypatch.setenv(brand.EDITION_ENV, "battlelab")
    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        assert not (await op.get("/api/brand")).json()["editable"]
        assert (await _put(op, _doc())).status_code == 404


@pytest.mark.anyio
async def test_writes_need_the_login_csrf_and_origin(auth_cfg, state):
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    async with _client(app, auth_cfg) as anon:
        assert (await anon.get("/api/brand")).status_code == 401
        assert (await _put(anon, _doc())).status_code in (401, 403)
        assert (await anon.get("/api/brand/export")).status_code == 401
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.put("/api/brand", data={"document": "{}"}, headers={"X-CSRF-Token": "nope"})
        assert r.status_code == 403
        r = await op.post(
            "/api/brand/preview", json=_doc(), headers={"Origin": "https://evil.example"}
        )
        assert r.status_code == 403
    assert not (state / brand.SNAPSHOTS).exists()


@pytest.mark.anyio
async def test_a_removal_previews_the_packs_file_that_save_installs(
    auth_cfg, state, tmp_path, monkeypatch
):
    # #2659 review: removing the in-app mark over a pack's mark brings the pack's back on Save,
    # so the preview of that removal must show the pack's file too, not the generated initial.
    from agent_sessions.main import create_app

    pack = _pack(
        tmp_path / "pack", f'id = "acme"\nname = "Acme"\n[links]\nsource_url = "{SOURCE}"\n'
    )
    (pack / "kit").mkdir()
    (pack / "kit" / "mark.svg").write_bytes(MARK.replace(b"#2ec4b6", b"#0f766e"))
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    brand.reset()
    brand_store.save(_doc(), {"mark": MARK})
    app = create_app(auth_cfg)
    async with contextlib.aclosing(_client(app, auth_cfg)) as anon:
        assert (await anon.get("/api/brand/beneath/mark")).status_code == 401
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        ed = (await op.get("/api/brand")).json()
        assert ed["files"]["mark"]["source"] == "state" and ed["files"]["mark"]["beneath"]
        assert not ed["files"]["og"]["beneath"]
        r = await op.get("/api/brand/beneath/mark")
        assert r.status_code == 200 and r.headers["content-type"].startswith("image/svg+xml")
        assert r.headers["x-content-type-options"] == "nosniff"
        assert "sandbox" in r.headers["content-security-policy"]
        assert r.headers["cache-control"] == "no-store"
        previewed = r.content
        assert b"#0f766e" in previewed
        assert (await op.get("/api/brand/beneath/og")).status_code == 404
        assert (await op.get("/api/brand/beneath/brand.toml")).status_code == 404
    saved = brand_store.save(_doc(), {"mark": None}).brand
    assert saved.assets["mark"].data == previewed
