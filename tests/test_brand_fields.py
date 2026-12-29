"""The brand field reference, validator side (#2551 W7).

``brand.FIELDS`` is the one table of what ``brand.toml`` accepts: the validator reads its keys,
limits, schemes, choices and endpoint needs, and ``docs/whitelabel.md``'s reference is generated
from it. These tests drive EVERY row through the real loader (``brand.load`` over a pack on disk):
accepted at its limit, refused one past it naming the field, refused when its required-when
condition holds and it is absent. A new row without a case here fails
``test_every_field_has_a_case``, so the table and the loader can't agree while both leave out an
accepted behaviour. The file reference (kit, link preview, contact media, trust roots, the whole
pack) is driven the same way.
"""

from __future__ import annotations

import base64
import os
import subprocess
import sys
from pathlib import Path

import pytest

from agent_sessions import brand

SOURCE = "https://git.northwind.example/ops"
BASE: dict = {"id": "northwind", "name": "Northwind Ops", "links": {"source_url": SOURCE}}


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield
    brand.reset()


# --- a pack on disk -------------------------------------------------------------------------


def _toml_value(v: object) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int | float):
        return repr(v)
    if isinstance(v, str):
        return '"' + v.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'
    if isinstance(v, list):
        return "[" + ", ".join(_toml_value(x) for x in v) + "]"
    raise TypeError(v)


def _toml(doc: dict) -> str:
    """``doc`` as TOML: scalars, tables (any depth) and ``hq.contacts`` as an array of tables."""
    out: list[str] = []

    def table(prefix: str, d: dict) -> None:
        scalars = {k: v for k, v in d.items() if not isinstance(v, dict) and k != "contacts"}
        if prefix and (scalars or not d):
            out.append(f"[{prefix}]")
        for k, v in scalars.items():
            out.append(f"{k} = {_toml_value(v)}")
        for k, v in d.items():
            if isinstance(v, dict):
                table(f"{prefix}.{k}" if prefix else k, v)
        if "contacts" in d and isinstance(d["contacts"], list):
            for c in d["contacts"]:
                out.append(f"[[{prefix}.contacts]]")
                for k, v in c.items():
                    out.append(f"{k} = {_toml_value(v)}")

    table("", doc)
    return "\n".join(out) + "\n"


def _key(seed: int = 0) -> str:
    k = b"ssh-ed25519"
    blob = len(k).to_bytes(4, "big") + k + (32).to_bytes(4, "big") + bytes([seed]) * 32
    return f"ssh-ed25519 {base64.b64encode(blob).decode()}"


SIGNERS = f"signer@northwind {_key()}\n"


def _pack(root: Path, doc: dict, files: dict[str, bytes] | None = None) -> Path:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(root, 0o700)
    (root / "brand.toml").write_text(_toml(doc), encoding="utf-8")
    for rel, data in (files or {}).items():
        p = root / rel
        p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(p.parent, 0o700)
        p.write_bytes(data)
        os.chmod(p, 0o600)
    return root


def _load(tmp_path: Path, doc: dict, files: dict[str, bytes] | None = None) -> brand.Brand:
    pack = _pack(tmp_path / "pack", doc, files)
    return brand.load({brand.EDITION_ENV: "whitelabel", brand.BRAND_DIR_ENV: str(pack)})


def _refused(tmp_path: Path, doc: dict, files: dict[str, bytes] | None = None) -> brand.BrandError:
    with pytest.raises(brand.BrandError) as e:
        _load(tmp_path, doc, files)
    return e.value


def _merge(a: dict, b: dict) -> dict:
    out = dict(a)
    for k, v in b.items():
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


# --- one case per row -----------------------------------------------------------------------

CID = "c-ada"


def _contact(**over: object) -> dict:
    c: dict = {"id": CID, "name": "Ada", "personality": "You are {name}."}
    c.update(over)
    return {k: v for k, v in c.items() if v is not None}


def _with_contact(**over: object) -> dict:
    return {"hq": {"contacts": [_contact(**over)]}}


def _url(scheme: str, length: int) -> str:
    """A URL of exactly ``length`` characters on a host of the sample's domain."""
    head = f"{scheme}://n.northwind.example/"
    return head + "p" * (length - len(head))


#: What each endpoint needs beside it to load: its trust files and its partner endpoints.
_TRUST_FILES = {f"trust/{n}": SIGNERS.encode() for n in brand.TRUST_FILES}
_PARTNERS = {
    "plugin_feed": {"freshness": "https://fresh.northwind.example/"},
    "analytics": {"analytics_website_id": "northwind"},
    "analytics_website_id": {"analytics": "https://stats.northwind.example/"},
}

#: A colour each token accepts, per theme (WCAG AA against Nightjar's grounds).
_GOOD = {
    "dark": {
        "accent": "#2ec4b6",
        "on_accent": "#0b0b0d",
        "accent_text": "#2ec4b6",
        "hud": "#2ec4b6",
        "brand": "#2ec4b6",
        "brand_soft": "#2ec4b6",
        "badge_bg": "#13262a",
        "badge_fg": "#e8e9ec",
    },
    "light": {
        "accent": "#0f766e",
        "on_accent": "#14161a",
        "accent_text": "#0b5e58",
        "hud": "#0f766e",
        "brand": "#0b5e58",
        "brand_soft": "#0b5e58",
        "badge_bg": "#e6f4f2",
        "badge_fg": "#0b5e58",
    },
}


def _cases(spec: brand.FieldSpec) -> list[tuple[str, dict, dict, bool, str]]:
    """``(label, doc over BASE, files, accepted?, refused field)`` for one reference row."""
    k = spec.key
    out: list[tuple[str, dict, dict, bool, str]] = []

    def ok(label: str, doc: dict, files: dict | None = None) -> None:
        out.append((label, doc, files or {}, True, ""))

    def no(label: str, doc: dict, field: str, files: dict | None = None) -> None:
        out.append((label, doc, files or {}, False, field))

    if k.startswith("hq.contacts[]."):
        f = k.removeprefix("hq.contacts[].")
        field = f"hq.contacts.{CID}.{f}"
        if f == "id":
            m = spec.max
            ok("at the limit", _with_contact(id="c-" + "a" * (m - 2)))
            no("one past", _with_contact(id="c-" + "a" * (m - 1)), "hq.contacts.id")
            no("absent", _with_contact(id=None), "hq.contacts.id")
        elif spec.min is not None:  # call_speed
            ok("at the minimum", _with_contact(call_speed=spec.min))
            ok("at the maximum", _with_contact(call_speed=spec.max))
            no("below", _with_contact(call_speed=round(spec.min - 0.01, 2)), field)
            no("above", _with_contact(call_speed=round(spec.max + 0.01, 2)), field)
        elif spec.choices:
            for c in spec.choices:
                ok(f"choice {c}", _with_contact(**{f: c}))
            no("another value", _with_contact(**{f: "other"}), field)
        else:
            ok("at the limit", _with_contact(**{f: "a" * spec.max}))
            no("one past", _with_contact(**{f: "a" * (spec.max + 1)}), field)
            if spec.required == "always":
                no("absent", _with_contact(**{f: None}), field)
        return out
    if k.startswith("colors.<theme>."):
        tok = k.rsplit(".", 1)[1]
        for theme in brand.THEMES:
            good = _GOOD[theme][tok]
            ok(f"{theme} {good}", {"colors": {theme: {tok: good}}})
            no(
                f"{theme} not #rrggbb",
                {"colors": {theme: {tok: good[:-1]}}},
                f"colors.{theme}.{tok}",
            )
        return out
    if k.startswith("endpoints."):
        ep = k.removeprefix("endpoints.")
        partners = _PARTNERS.get(ep, {})
        trust = {f"{n}": _TRUST_FILES[n] for n in spec.needs if n.startswith("trust/")}
        if ep == "plugin_feed":
            trust["trust/freshness-signers"] = _TRUST_FILES["trust/freshness-signers"]
        if spec.schemes:
            at = _url(spec.schemes[0], spec.max)
            past = _url(spec.schemes[0], spec.max + 1)
            ok("at the limit", {"endpoints": {ep: at, **partners}}, trust)
            no("one past", {"endpoints": {ep: past, **partners}}, k, trust)
            wrong = "http" if spec.schemes[0] != "http" else "ftp"
            no("another scheme", {"endpoints": {ep: _url(wrong, 40), **partners}}, k, trust)
            no(
                "a BattleLab host",
                {"endpoints": {ep: "https://battlelabos.com/x", **partners}},
                k,
                trust,
            )
        elif ep == "updates_repo":
            m = spec.max
            ok("at the limit", {"endpoints": {ep: "a" * m + "/" + "b" * m}}, trust)
            no("one past", {"endpoints": {ep: "a" * (m + 1) + "/b"}}, k, trust)
            no("BattleLab's", {"endpoints": {ep: "teriansilva/agent-sessions"}}, k, trust)
        else:  # analytics_website_id
            ok("at the limit", {"endpoints": {ep: "a" * spec.max, **partners}})
            no("one past", {"endpoints": {ep: "a" * (spec.max + 1), **partners}}, k)
        for need in spec.needs:
            if need.startswith("trust/"):
                without = {n: d for n, d in trust.items() if n != need}
                doc = {
                    "endpoints": {
                        ep: _url(spec.schemes[0], 40) if spec.schemes else "nw/ops",
                        **partners,
                    }
                }
                no(f"without {need}", doc, k, without)
            else:
                doc = {"endpoints": {ep: _url(spec.schemes[0], 40) if spec.schemes else "x"}}
                no(f"without {need}", doc, k, trust)
        return out
    if spec.schemes:  # links.*
        f = k.removeprefix("links.")
        ok("at the limit", {"links": {f: _url(spec.schemes[0], spec.max)}})
        no("one past", {"links": {f: _url(spec.schemes[0], spec.max + 1)}}, k)
        no("another scheme", {"links": {f: _url("http", 40)}}, k)
        if "mailto" in spec.schemes:
            ok("mailto", {"links": {f: "mailto:help@northwind.example"}})
        if spec.required == "renamed":
            no("absent while renamed", {"links": {f: ""}}, k)
            ok("absent while BattleLab", {"name": "BattleLab", "links": {f: ""}})
        return out
    simple: dict[str, object] = {
        "id": "a",
        "name": "a",
        "short_name": "a",
        "tagline": "a",
        "hq.default_contact": "a",
    }
    if k in simple:
        parts = k.split(".")
        doc_at: dict = {}
        doc_past: dict = {}
        cur_at, cur_past = doc_at, doc_past
        for p in parts[:-1]:
            cur_at = cur_at.setdefault(p, {})
            cur_past = cur_past.setdefault(p, {})
        cur_at[parts[-1]] = "a" * spec.max
        cur_past[parts[-1]] = "a" * (spec.max + 1)
        ok("at the limit", doc_at)
        no("one past", doc_past, k)
        if spec.required == "always":
            no("empty", {k: ""}, k)
        return out
    if k == "managed":
        ok("true", {"managed": True})
        ok("false", {"managed": False})
        no("not a boolean", {"managed": "yes"}, k)
    elif k == "wording.style":
        for c in spec.choices:
            ok(c, {"wording": {"style": c}})
        no("another style", {"wording": {"style": "pirate"}}, k)
    elif k == "hq.generals":
        ok("on", {"hq": {"generals": True}})
        ok("off", {"hq": {"generals": False}})
        no("not a boolean", {"hq": {"generals": "no"}}, k)
    elif k == "hq.order":
        ok("ids, known or not", {"hq": {"order": [CID, "c-nobody"], "contacts": [_contact()]}})
    elif k == "hq.contacts":
        many = [_contact(id=f"c-{i}", name=f"N{i}") for i in range(spec.max)]
        ok("at the limit", {"hq": {"contacts": many}})
        no("one past", {"hq": {"contacts": [*many, _contact(id="c-x")]}}, k)
    elif k == "attribution.based_on":
        ok("true", {"attribution": {"based_on": True}})
        no("false", {"attribution": {"based_on": False}}, k)
    return out


def test_every_field_has_a_case():
    missing = [f.key for f in brand.FIELDS if not _cases(f)]
    assert not missing, f"add a loader case for {missing} to tests/test_brand_fields.py"


_ALL = [
    pytest.param(spec, label, doc, files, accepted, field, id=f"{spec.key}: {label}")
    for spec in brand.FIELDS
    for label, doc, files, accepted, field in _cases(spec)
]


@pytest.mark.parametrize("spec, label, doc, files, accepted, field", _ALL)
def test_each_row_is_what_the_loader_does(tmp_path, spec, label, doc, files, accepted, field):
    full = _merge(BASE, doc)
    if accepted:
        _load(tmp_path, full, files)
    else:
        e = _refused(tmp_path, full, files)
        assert e.field == field, (e.field, e.message)


# --- the table is the accepted set ----------------------------------------------------------


def _tables() -> list[str]:
    seen: dict[str, None] = {"": None}
    for f in brand.FIELDS:
        parts = f.key.split(".")
        for i in range(1, len(parts)):
            seen[".".join(parts[:i])] = None
    return list(seen)


@pytest.mark.parametrize("table", _tables())
def test_a_key_the_table_does_not_list_is_refused(tmp_path, table):
    """Every table of ``brand.toml`` refuses a key the reference doesn't list, so nothing the
    loader accepts can be missing from the table."""
    if table == "hq.contacts[]":
        doc = _with_contact(colour="teal")
        field = f"hq.contacts.{CID}.colour"
    elif table == "hq.contacts":
        pytest.skip("a list, not a table: its entries are hq.contacts[]")
    else:
        concrete = table.replace("<theme>", "dark")
        doc: dict = {}
        cur = doc
        for p in [p for p in concrete.split(".") if p]:
            cur = cur.setdefault(p, {})
        cur["bogus"] = "x"
        field = f"{concrete}.bogus" if concrete else "bogus"
    e = _refused(tmp_path, _merge(BASE, doc))
    assert e.field == field


def test_the_validator_reads_the_table():
    assert brand._keys("") == (
        "id",
        "name",
        "short_name",
        "tagline",
        "managed",
        "links",
        "endpoints",
        "colors",
        "wording",
        "hq",
        "attribution",
    )
    assert brand._keys("links") == tuple(brand.Links.__dataclass_fields__)
    assert brand._keys("colors") == brand.THEMES
    assert brand._keys("colors.<theme>") == brand.COLOR_TOKENS
    assert brand.ENDPOINT_NEEDS == {
        f.key.removeprefix("endpoints."): f.needs for f in brand.FIELDS if f.needs
    }
    assert set(brand.SERVICE_NAMES) <= set(brand._keys("endpoints"))


# --- the files ------------------------------------------------------------------------------

KIB, MIB = 1024, 1024 * 1024


def _svg(w: float, h: float, size: int | None = None) -> bytes:
    head = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}">'
        '<rect width="1" height="1"/><desc>'
    )
    tail = "</desc></svg>"
    body = head + tail
    if size is not None:
        body = head + "x" * (size - len(head) - len(tail)) + tail
    return body.encode()


def _png(size: int) -> bytes:
    head = b"\x89PNG\r\n\x1a\n" + b"\0\0\0\x0dIHDR" + (64).to_bytes(4, "big") * 2
    return head + b"\0" * (size - len(head))


@pytest.mark.parametrize("role", list(brand.KIT_ROLES))
def test_kit_svg_ratio_window_and_size(tmp_path, role):
    stem, lo, hi = brand.KIT_ROLES[role]
    for w, accepted in (
        (lo * 100, True),
        (hi * 100, True),
        (lo * 100 - 1, False),
        (hi * 100 + 1, False),
    ):
        files = {f"{stem}.svg": _svg(w, 100)}
        if accepted:
            _load(tmp_path / f"{w}", BASE, files)
        else:
            with pytest.raises(brand.BrandError) as e:
                _load(tmp_path / f"{w}", BASE, files)
            assert e.value.field == role
    w = lo * 100
    _load(tmp_path / "at", BASE, {f"{stem}.svg": _svg(w, 100, brand.SVG_MAX_BYTES)})
    with pytest.raises(brand.BrandError) as e:
        _load(tmp_path / "past", BASE, {f"{stem}.svg": _svg(w, 100, brand.SVG_MAX_BYTES + 1)})
    assert e.value.field == role
    _load(tmp_path / "png", BASE, {f"{stem}.png": _png(brand.RASTER_MAX_BYTES)})
    with pytest.raises(brand.BrandError) as e:
        _load(tmp_path / "png-past", BASE, {f"{stem}.png": _png(brand.RASTER_MAX_BYTES + 1)})
    assert e.value.field == role


def test_the_link_preview_size(tmp_path):
    _load(tmp_path / "at", BASE, {"og.png": _png(brand.RASTER_MAX_BYTES)})
    with pytest.raises(brand.BrandError) as e:
        _load(tmp_path / "past", BASE, {"og.png": _png(brand.RASTER_MAX_BYTES + 1)})
    assert e.value.field == "og"


@pytest.mark.parametrize("kind", list(brand.CONTACT_MEDIA))
def test_contact_media_sizes(tmp_path, kind):
    types, cap = brand.CONTACT_MEDIA[kind]
    if kind == "portrait":
        ext, make = "png", _png
    else:
        ext, make = "webm", lambda n: b"\x1a\x45\xdf\xa3" + b"\0" * (n - 4)
    doc = _merge(BASE, _with_contact())
    _load(tmp_path / "at", doc, {f"hq/{CID}/{kind}.{ext}": make(cap)})
    with pytest.raises(brand.BrandError) as e:
        _load(tmp_path / "past", doc, {f"hq/{CID}/{kind}.{ext}": make(cap + 1)})
    assert e.value.field == f"hq.contacts.{CID}.{kind}"


@pytest.mark.parametrize("name", brand.TRUST_FILES)
def test_trust_file_size(tmp_path, name):
    def body(size: int) -> bytes:
        pad = "#" * (size - len(SIGNERS) - 1) + "\n"
        return (pad + SIGNERS).encode()

    _load(tmp_path / "at", BASE, {f"trust/{name}": body(brand.TRUST_MAX_BYTES)})
    with pytest.raises(brand.BrandError) as e:
        _load(tmp_path / "past", BASE, {f"trust/{name}": body(brand.TRUST_MAX_BYTES + 1)})
    assert e.value.field == f"trust/{name}"


def test_the_whole_pack_size(tmp_path):
    def sparse(root: Path, size: int) -> Path:
        pack = _pack(root, BASE)
        total = size - (pack / "brand.toml").stat().st_size
        with open(pack / "filler", "wb") as f:  # sparse: costs no disk
            f.truncate(total)
        return pack

    env = {brand.EDITION_ENV: "whitelabel"}
    brand.load({**env, brand.BRAND_DIR_ENV: str(sparse(tmp_path / "at", brand.BRAND_MAX_BYTES))})
    with pytest.raises(brand.BrandError) as e:
        brand.load(
            {**env, brand.BRAND_DIR_ENV: str(sparse(tmp_path / "past", brand.BRAND_MAX_BYTES + 1))}
        )
    assert e.value.field == "pack"


# --- the entry points -----------------------------------------------------------------------


def _cli(*args: str, env: dict | None = None) -> subprocess.CompletedProcess:
    base = {k: v for k, v in os.environ.items() if not k.startswith("AGENT_SESSIONS_")}
    base.update(env or {})
    return subprocess.run(
        [sys.executable, "-m", "agent_sessions.brand", *args],
        capture_output=True,
        text=True,
        env=base,
        timeout=60,
    )


def test_fields_prints_the_generated_reference():
    r = _cli("fields")
    assert r.returncode == 0, r.stderr
    assert r.stdout == brand.reference_markdown()


def test_check_names_the_brand_and_the_refused_field(tmp_path):
    state = {brand.STATE_DIR_ENV: str(tmp_path / "state")}
    good = _pack(tmp_path / "good", BASE)
    r = _cli("check", "--", str(good), env=state)
    assert (r.returncode, r.stdout) == (0, "Northwind Ops\n"), r.stderr
    bad = _pack(tmp_path / "bad", {**BASE, "name": "x" * 49})
    r = _cli("check", "--", str(bad), env=state)
    assert r.returncode == 1 and r.stdout == ""
    assert r.stderr.startswith("name: is longer than 48 characters")
    r = _cli("check", env=state)  # no pack: the white-label edition branded in the app
    assert (r.returncode, r.stdout) == (0, "BattleLab\n"), r.stderr


def test_check_warns_about_the_sample_hosts(tmp_path):
    pack = _pack(tmp_path / "p", _merge(BASE, {"links": {"support": "mailto:a@northwind.example"}}))
    r = _cli("check", "--", str(pack), env={brand.STATE_DIR_ENV: str(tmp_path / "s")})
    assert r.returncode == 0
    assert "warning: links.source_url points at git.northwind.example" in r.stderr
    assert "warning: links.support points at northwind.example" in r.stderr
    own = _pack(
        tmp_path / "own", _merge(BASE, {"links": {"source_url": "https://git.acme.test/x"}})
    )
    r = _cli("check", "--", str(own), env={brand.STATE_DIR_ENV: str(tmp_path / "s")})
    assert r.returncode == 0 and "warning" not in r.stderr
