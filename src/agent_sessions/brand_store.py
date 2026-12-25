"""Saving the in-app brand (#2551 W2): Settings → Brand, its import, and (W3/W5) the contacts and
the wizard all write the brand's **state layer** through :func:`save`, one transaction.

**Strict, not the start-up fallback.** :func:`brand.load` keeps an instance running when a stored
brand stops validating. A save may not store one: the candidate is checked by the same field,
asset and contrast rules (:func:`brand.with_state` over the real lower layers) and any problem
raises, leaving disk and memory exactly as they were.

**The swap.** Each saved brand is a directory ``<state>/brand.d/<digest>/`` (``brand.toml`` and
its files; the digest is of its contents), and ``<state>/brand.current`` names the active one::

    1. write  brand.d/.stage-*/      (the carried-over files + the new ones + brand.toml)
    2. validate it strictly           (raises → the stage is removed, nothing else changed)
    3. fsync it, rename it to brand.d/<digest>/
    4. replace the pointer            (os.replace: atomic) ← the save commits here
    5. install the snapshot in memory
    6. delete the previous directory  (one active brand: nothing accumulates)

A crash before 4 leaves the old pointer, and :func:`recover` (start-up) deletes the stray
directory. A crash after 4 starts with the new brand, which is already valid. If 5 fails, the
caller reports it and the next start loads the new brand. A save whose digest is the active one
changes nothing and deletes nothing. One ``flock`` (``brand.lock``) serialises the whole
read-merge-validate-write, across threads and processes.

**Import** (:func:`read_pack`) is the same transaction fed from a ``.zip`` in the pack format,
after the archive rules: size and entry caps, relative normalised names only, no links or
devices, sizes checked from the central directory and again while reading.
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import io
import os
import posixpath
import shutil
import stat
import tempfile
import tomllib
import zipfile
from collections import ChainMap
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path

from . import brand

LOCK = "brand.lock"
STAGE_PREFIX = ".stage-"
DOC = "brand.toml"
#: The document itself is a few lines; this only bounds a hostile one.
DOC_MAX_BYTES = 64 * 1024
IMPORT_MAX_BYTES = 45 * 1024 * 1024
IMPORT_MAX_ENTRIES = 64

#: Role → the files that can hold it (one at a time; writing one removes the others).
ROLE_FILES: Mapping[str, tuple[str, ...]] = {
    **{role: (f"{stem}.svg", f"{stem}.png") for role, (stem, _lo, _hi) in brand.KIT_ROLES.items()},
    "og": (f"{brand.OG_STEM}.png", f"{brand.OG_STEM}.jpg"),
}
FILE_NAMES: frozenset[str] = frozenset(n for names in ROLE_FILES.values() for n in names)
#: Directories a pack may contain besides each contact's ``hq/<id>/``.
DIR_NAMES: frozenset[str] = frozenset({"kit", brand.HQ_DIR})


def contact_files(key: str) -> tuple[str, ...] | None:
    """The file names that can hold the contact media ``key`` (``hq/<id>/portrait``, as
    :func:`brand.contact_asset` makes it), or None when ``key`` is not one."""
    parts = key.split("/")
    if len(parts) != 3 or parts[0] != brand.HQ_DIR or not brand.CONTACT_ID.match(parts[1]):
        return None
    kind = brand.CONTACT_MEDIA.get(parts[2])
    if kind is None:
        return None
    return tuple(f"{key}.{ext}" for ext in kind[0].values())


def _role_files(key: str) -> tuple[str, ...]:
    names = ROLE_FILES.get(key) or contact_files(key)
    if names is None:
        raise brand.BrandError(key, "is not a brand file")
    return names


class Managed(Exception):
    """The brand pack sets ``managed = true``: nothing in the app may change the brand."""

    def __init__(self, pack_id: str):
        super().__init__(f"managed by {pack_id}")
        self.pack_id = pack_id


class Refused(brand.BrandError):
    """An import refused for one or more archive rules; ``reasons`` lists every one."""

    def __init__(self, reasons: list[str]):
        super().__init__("import", "; ".join(reasons))
        self.reasons = reasons


@dataclass(frozen=True)
class Saved:
    brand: brand.Brand
    #: Set when the save committed on disk but installing it in memory failed (step 5).
    install_error: str = ""


def limits() -> dict[str, int]:
    """The loader's limits, the one contract the form shows."""
    return {
        "name_max": brand.NAME_MAX,
        "tagline_max": brand.TAGLINE_MAX,
        "svg_max_bytes": brand.SVG_MAX_BYTES,
        "raster_max_bytes": brand.RASTER_MAX_BYTES,
        "brand_max_bytes": brand.BRAND_MAX_BYTES,
        "import_max_bytes": IMPORT_MAX_BYTES,
        "import_max_entries": IMPORT_MAX_ENTRIES,
        "contacts_max": brand.CONTACTS_MAX,
        "contact_name_max": brand.CONTACT_NAME_MAX,
        "contact_role_max": brand.CONTACT_ROLE_MAX,
        "personality_max": brand.PERSONALITY_MAX,
        "portrait_max_bytes": brand.PORTRAIT_MAX_BYTES,
        "loop_max_bytes": brand.LOOP_MAX_BYTES,
        "call_speed_min": brand.CALL_SPEED_MIN,  # type: ignore[dict-item]
        "call_speed_max": brand.CALL_SPEED_MAX,  # type: ignore[dict-item]
    }


# --------------------------------------------------------------------------------------------
# The document as TOML: a closed schema (strings, numbers, booleans, lists of strings, tables two
# deep and ``[[hq.contacts]]``), so a few lines of writer, not a dependency. A string is a TOML
# basic string: UTF-8 as it is, with only the backslash, the quote and the control characters
# escaped. (JSON's ``\uXXXX`` is not enough: it writes a character outside the BMP, an emoji, as
# two surrogate escapes, which TOML refuses.)


def _value(v: object) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, str):
        return _basic_string(v)
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float) and v == v and v not in (float("inf"), float("-inf")):
        return repr(v)
    if isinstance(v, list) and all(isinstance(x, str) for x in v):
        return "[" + ", ".join(_basic_string(x) for x in v) + "]"
    raise brand.BrandError("document", f"unsupported value {type(v).__name__}")


_ESCAPES = {
    "\\": "\\\\",
    '"': '\\"',
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\f": "\\f",
    "\r": "\\r",
}


def _basic_string(s: str) -> str:
    out = []
    for ch in s:
        o = ord(ch)
        if ch in _ESCAPES:
            out.append(_ESCAPES[ch])
        elif o < 0x20 or o == 0x7F:
            out.append(f"\\u{o:04X}")
        elif 0xD800 <= o <= 0xDFFF:
            raise brand.BrandError("document", "contains a lone UTF-16 surrogate")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def _key(k: object) -> str:
    if not (isinstance(k, str) and k and k.replace("_", "").isalnum() and k.isascii()):
        raise brand.BrandError("document", f"unsupported key {k!r}")
    return k


def to_toml(doc: Mapping[str, object]) -> str:
    lines: list[str] = []
    tables: list[tuple[str, Mapping]] = []
    for k, v in doc.items():
        if isinstance(v, Mapping):
            if k == "colors":
                tables += [(f"colors.{_key(t)}", tv) for t, tv in v.items()]
            else:
                tables.append((_key(k), v))
        else:
            lines.append(f"{_key(k)} = {_value(v)}")
    for name, table in tables:
        if not isinstance(table, Mapping):
            raise brand.BrandError(name, "must be a table")
        lines += ["", f"[{name}]"]
        arrays: list[tuple[str, list]] = []
        for k, v in table.items():
            if isinstance(v, list) and v and all(isinstance(x, Mapping) for x in v):
                arrays.append((f"{name}.{_key(k)}", v))
            else:
                lines.append(f"{_key(k)} = {_value(v)}")
        for aname, entries in arrays:
            for entry in entries:
                lines += ["", f"[[{aname}]]"]
                lines += [f"{_key(k)} = {_value(v)}" for k, v in entry.items()]
    return "\n".join(lines) + "\n"


def contact_document(c: brand.HqContact) -> dict:
    """One contact as its ``[[hq.contacts]]`` entry."""
    return {
        "id": c.id,
        "name": c.name,
        "role": c.role,
        "personality": c.personality,
        "voice_group": c.voice_group,
        "voice": c.voice,
        "call_style": c.call_style,
        "call_speed": c.call_speed,
    }


def document(b: brand.Brand, *, contacts: bool = False) -> dict:
    """``b`` as a complete ``brand.toml`` document (export, and the form's starting values).
    Never ``managed`` or a signature-checked endpoint: those belong to the pack alone.
    ``contacts`` adds ``[[hq.contacts]]`` (export): Settings → Brand never carries them, HQ →
    Contacts owns them."""
    doc: dict = {
        "id": b.id,
        "name": b.name,
        "short_name": b.short_name,
        "tagline": b.tagline,
        "links": dict(b.links.__dict__),
        # Signature-checked endpoints belong to the pack, next to their trust roots (W6): a form
        # save or an export carries only what the in-app layer may set.
        "endpoints": {k: v for k, v in b.endpoints.items() if k not in brand.PACK_ONLY_ENDPOINTS},
        "wording": {"style": b.wording},
        "hq": {"generals": b.hq_generals, "default_contact": b.hq_default_contact},
    }
    if contacts and b.hq_contacts:
        doc["hq"]["contacts"] = [contact_document(c) for c in b.hq_contacts]
    colors = {t: dict(v) for t, v in b.colors.items() if v}
    if colors:
        doc["colors"] = colors
    return doc


# --------------------------------------------------------------------------------------------
# The directory side.


def _digest(root: Path) -> str:
    h = hashlib.sha256()
    for p in sorted(root.rglob("*")):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            h.update(rel.encode() + b"\0" + p.read_bytes() + b"\0")
    return h.hexdigest()[:16]


def _fsync(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | (os.O_DIRECTORY if path.is_dir() else 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _fsync_tree(root: Path) -> None:
    for p in root.rglob("*"):
        _fsync(p)
    _fsync(root)


@contextlib.contextmanager
def _locked(sdir: Path) -> Iterator[None]:
    sdir.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(sdir / LOCK, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)  # closing releases the lock


def _write_pointer(sdir: Path, name: str) -> None:
    tmp = sdir / f".{brand.POINTER}.tmp"
    tmp.write_text(name + "\n", encoding="ascii")
    _fsync(tmp)
    os.replace(tmp, sdir / brand.POINTER)
    _fsync(sdir)


def _legacy_files(sdir: Path) -> list[Path]:
    """The W0 layout's files directly in the state dir (only names a brand may hold)."""
    return [p for n in (DOC, *FILE_NAMES) if (p := sdir / n).is_file()]


def recover(sdir: Path | None = None) -> None:
    """Start-up: delete every ``brand.d`` entry the pointer doesn't name (an interrupted save)."""
    sdir = sdir or brand.state_dir()
    snaps = sdir / brand.SNAPSHOTS
    if not snaps.is_dir():
        return
    with _locked(sdir):
        try:
            active = brand.state_root(sdir)
        except brand.BrandError:
            return  # a corrupt pointer: keep everything for the operator to look at
        for p in snaps.iterdir():
            if p != active:
                shutil.rmtree(p, ignore_errors=True) if p.is_dir() else p.unlink(missing_ok=True)


def _file_name(role: str, data: bytes) -> str:
    """Where ``data`` for the kit role or contact media key ``role`` is written."""
    if contact_files(role) is None:
        return _kit_name(role, data)
    kind = role.rsplit("/", 1)[1]
    types, _cap = brand.CONTACT_MEDIA[kind]
    ext = types.get(brand.sniff(data) or "")
    if ext is None:
        allowed = " or ".join(e.upper() for e in types.values())
        raise brand.BrandError(
            f"hq.contacts.{role.split('/')[1]}.{kind}", f"is not a {allowed} file"
        )
    return f"{role}.{ext}"


def _kit_name(role: str, data: bytes) -> str:
    """The file a role's bytes go to, by what they are (the loader then checks them fully)."""
    mime = brand.sniff(data)
    if role == "og":
        ext = {"image/png": ".png", "image/jpeg": ".jpg"}.get(mime or "")
        if ext is None:
            raise brand.BrandError("og", "is not a PNG or JPEG image")
        return brand.OG_STEM + ext
    if role not in brand.KIT_ROLES:
        raise brand.BrandError(role, "is not a brand file")
    stem = brand.KIT_ROLES[role][0]
    if mime == "image/png":
        return stem + ".png"
    if mime is not None:
        raise brand.BrandError(role, "is not an SVG or PNG image")
    return stem + ".svg"  # anything else must pass the SVG sanitiser


def _check_lower(lower: brand.Lower) -> None:
    if lower.edition != brand.WHITELABEL:
        raise brand.BrandError(
            "edition", "the brand can only be changed in the white-label edition"
        )
    if lower.brand.managed:
        raise Managed(lower.brand.id)


def state_document(active: Path | None) -> dict:
    """The active state layer's own document ({} when nothing was saved)."""
    if active is None:
        return {}
    try:
        return tomllib.loads((active / DOC).read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError, UnicodeDecodeError) as e:
        raise brand.BrandError("state", f"the saved brand does not read ({e})") from None


def _contact_ids(doc: Mapping[str, object]) -> set[str]:
    hq = doc.get("hq")
    entries = hq.get("contacts") if isinstance(hq, Mapping) else None
    if not isinstance(entries, list):
        return set()
    return {c["id"] for c in entries if isinstance(c, Mapping) and isinstance(c.get("id"), str)}


def _active_root(sdir: Path) -> Path | None:
    """The active state layer for a write. A damaged pointer reads as none: the editor showed no
    in-app files and asked for a save, so that save is the repair. It writes a whole new layer and
    a good pointer; start-up's recover() then retires the older snapshots like any replaced one."""
    try:
        return brand.state_root(sdir)
    except brand.BrandError:
        return None


def _commit(
    lower: brand.Lower,
    sdir: Path,
    active: Path | None,
    doc: Mapping[str, object],
    files: Mapping[str, bytes | None],
    *,
    replace: bool,
) -> Saved:
    """Steps 1–6 of the module docstring. The caller holds the lock."""
    snaps = sdir / brand.SNAPSHOTS
    snaps.mkdir(mode=0o700, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=STAGE_PREFIX, dir=snaps))
    try:
        stage.chmod(0o700)
        (stage / "kit").mkdir(mode=0o700)
        if active is not None and not replace:
            for name in FILE_NAMES:
                if (active / name).is_file():
                    shutil.copyfile(active / name, stage / name)
            if (active / brand.HQ_DIR).is_dir():
                shutil.copytree(active / brand.HQ_DIR, stage / brand.HQ_DIR)
        for role, data in files.items():
            names = _role_files(role)
            for name in names:
                (stage / name).unlink(missing_ok=True)
            if data is not None:
                target_name = _file_name(role, data)
                (stage / target_name).parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                (stage / target_name).write_bytes(data)
        # A contact that is gone takes its media with it (its own, or this layer's override).
        keep = _contact_ids(doc) | {c.id for c in lower.brand.hq_contacts}
        hq = stage / brand.HQ_DIR
        if hq.is_dir():
            for d in hq.iterdir():
                if d.name not in keep or not any(d.iterdir()):
                    shutil.rmtree(d)
            if not any(hq.iterdir()):
                hq.rmdir()
        (stage / DOC).write_text(to_toml(doc), encoding="utf-8")
        candidate = brand.with_state(lower, stage)
        name = _digest(stage)
        target = snaps / name
        if active == target:
            shutil.rmtree(stage)
            return Saved(candidate)  # unchanged: nothing to swap, nothing to delete
        _fsync_tree(stage)
        if target.exists():
            shutil.rmtree(target)  # a stray from an interrupted save, never the active one
        os.rename(stage, target)
        _fsync(snaps)
        _write_pointer(sdir, name)
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise
    # Committed. The snapshot was built from the stage's bytes, which the target holds.
    saved = Saved(candidate)
    try:
        brand.install(candidate)
    except Exception as e:  # noqa: BLE001 - reported to the caller; the next start loads it
        saved = Saved(candidate, install_error=str(e) or type(e).__name__)
    if active is not None and active.parent == snaps:
        shutil.rmtree(active, ignore_errors=True)
    elif active == sdir:
        for p in _legacy_files(sdir):
            p.unlink(missing_ok=True)
    return saved


def save(
    doc: Mapping[str, object],
    files: Mapping[str, bytes | None] | None = None,
    *,
    replace: bool = False,
    environ: Mapping[str, str] | None = None,
) -> Saved:
    """Store ``doc`` (a complete state document) as the in-app brand.

    ``files`` maps a role (``lockup_dark``, ``lockup_light``, ``mark``, ``og``) to its new bytes,
    or to None to remove the in-app file for it. Roles not named carry over from the active state
    layer, unless ``replace`` (an import: the archive is the whole layer). So do the HQ contacts
    (``hq.contacts``, ``hq.order`` and their media) when ``doc`` doesn't name them: they are
    :func:`update`'s, through ``hq_contacts``. Raises :class:`brand.BrandError` for an invalid
    candidate and :class:`Managed` under a managed pack; either way nothing changed."""
    files = files or {}
    sdir = brand.state_dir()
    with _locked(sdir):
        # Under the lock (#2858): an edition switch commits under it too, so a save never builds
        # on, or installs, the edition a switch just replaced.
        lower = brand.lower_layers(environ)
        _check_lower(lower)
        active = _active_root(sdir)
        if not replace and active is not None:
            hq_in = doc.get("hq")
            if not (isinstance(hq_in, Mapping) and ("contacts" in hq_in or "order" in hq_in)):
                kept = state_document(active).get("hq")
                if isinstance(kept, dict):
                    carried = {k: kept[k] for k in ("contacts", "order") if k in kept}
                    if carried:
                        doc = {
                            **doc,
                            "hq": {**(hq_in if isinstance(hq_in, Mapping) else {}), **carried},
                        }
        return _commit(lower, sdir, active, doc, files, replace=replace)


def update(
    change,
    *,
    environ: Mapping[str, str] | None = None,
) -> Saved:
    """A read-modify-write of the state layer in ONE locked transaction: ``change(doc, lower)``
    gets the active state document (a copy; ``{}`` when nothing is saved) and the layers below,
    and returns ``(new document, files)`` for :func:`save`'s commit. A concurrent save can't land
    between the read and the write. Raises as :func:`save` does, and whatever ``change`` raises."""
    sdir = brand.state_dir()
    with _locked(sdir):
        lower = brand.lower_layers(environ)  # under the lock, as in save()
        _check_lower(lower)
        active = _active_root(sdir)
        doc, files = change(state_document(active), lower)
        return _commit(lower, sdir, active, doc, files, replace=False)


# --------------------------------------------------------------------------------------------
# The edition setting (#2858): Settings → About → Edition.


class EditionLocked(Exception):
    """The edition can't be changed in the app: ``environment`` (``AGENT_SESSIONS_EDITION`` is
    set, so the install decides) or ``pack`` (a mounted brand pack needs the white-label
    edition)."""

    def __init__(self, reason: str):
        super().__init__(f"the edition is locked ({reason})")
        self.reason = reason


def _pack_mounted(env: Mapping[str, str]) -> bool:
    return bool((env.get(brand.BRAND_DIR_ENV) or "").strip())


def _write_edition(sdir: Path, value: str) -> None:
    tmp = sdir / f".{brand.EDITION_FILE}.tmp"
    tmp.write_text(value + "\n", encoding="ascii")
    os.chmod(tmp, 0o600)
    _fsync(tmp)
    os.replace(tmp, sdir / brand.EDITION_FILE)
    _fsync(sdir)


def edition_state(environ: Mapping[str, str] | None = None, b: brand.Brand | None = None) -> dict:
    """What ``GET /api/brand/edition`` returns: the edition, where it comes from, why it can't be
    changed here (``None`` when it can), and whether the running brand is customised (switching
    to BattleLab would then change what the deck shows). Raises :class:`brand.BrandError` for an
    invalid environment value or stored setting."""
    env = os.environ if environ is None else environ
    b = b or brand.current()
    ed, source = brand.edition_source(env)
    if source == brand.SOURCE_ENVIRONMENT:
        locked = "environment"
    elif _pack_mounted(env):
        locked = "pack"
    else:
        locked = None
    return {
        "edition": ed,
        "source": source,
        "locked": locked,
        "customised": b.edition == brand.WHITELABEL and b.layers != ("builtin",),
        "renamed": b.renamed,
    }


def set_edition(value: object, *, environ: Mapping[str, str] | None = None) -> Saved:
    """Switch the edition in the app, one transaction under the brand lock:

    1. refuse what the app may not decide: an unknown value (:class:`brand.BrandError`), an
       edition the environment sets, BattleLab under a mounted pack (:class:`EditionLocked`);
    2. build the snapshot for the new edition with the start-up loader (raises → nothing changed);
    3. write ``<state>/edition`` and ``os.replace`` it into place ← the switch commits here;
    4. install the snapshot.

    The saved brand is never touched: the BattleLab edition doesn't read it, and switching back to
    white-label applies it again. A crash before 3 changes nothing; after it, the next start runs
    the new edition. If 4 fails, ``install_error`` says so and the next start loads it."""
    if not isinstance(value, str) or value not in brand.EDITIONS:
        raise brand.BrandError("edition", f"must be one of {', '.join(brand.EDITIONS)}")
    env = os.environ if environ is None else environ
    sdir = brand.state_dir()
    with _locked(sdir):
        now, source = brand.edition_source(env)
        if source == brand.SOURCE_ENVIRONMENT:
            raise EditionLocked("environment")
        if value == brand.BATTLELAB and _pack_mounted(env):
            raise EditionLocked("pack")
        running = brand.current()
        if now == value and running.edition == value:
            return Saved(running)  # nothing to switch, nothing written
        candidate = brand.load(ChainMap({brand.EDITION_ENV: value}, env))
        _write_edition(sdir, value)
        try:
            brand.install(candidate)
        except Exception as e:  # noqa: BLE001 - reported to the caller; the next start loads it
            return Saved(candidate, install_error=str(e) or type(e).__name__)
    return Saved(candidate)


# --------------------------------------------------------------------------------------------
# Import and export: the pack format as a .zip.


def _contact_entry(name: str) -> str | None:
    """The contact media key a pack entry holds (``hq/<id>/<kind>``), or None."""
    key, dot, _ext = name.rpartition(".")
    names = contact_files(key) if dot else None
    return key if names is not None and name in names else None


def _entry_cap(name: str) -> int:
    if name == DOC:
        return DOC_MAX_BYTES
    if name.endswith(".svg"):
        return brand.SVG_MAX_BYTES
    key = _contact_entry(name)
    if key is not None:
        return brand.CONTACT_MEDIA[key.rsplit("/", 1)[1]][1]
    return brand.RASTER_MAX_BYTES


def _pack_dir(name: str) -> bool:
    parts = name.rstrip("/").split("/")
    if len(parts) == 1:
        return parts[0] in DIR_NAMES
    return len(parts) == 2 and parts[0] == brand.HQ_DIR and bool(brand.CONTACT_ID.match(parts[1]))


def read_pack(data: bytes) -> tuple[dict, dict[str, bytes | None]]:
    """A ``.zip`` brand pack → ``(document, files by role)`` for :func:`save` with ``replace``.
    Raises :class:`Refused` listing every archive rule it breaks."""
    if len(data) > IMPORT_MAX_BYTES:
        raise Refused([f"the archive is larger than {IMPORT_MAX_BYTES // (1024 * 1024)} MB"])
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
        infos = zf.infolist()
    except (zipfile.BadZipFile, ValueError, OSError):
        raise Refused(["the file is not a .zip archive"]) from None
    reasons: list[str] = []
    if len(infos) > IMPORT_MAX_ENTRIES:
        raise Refused([f"the archive has {len(infos)} entries; at most {IMPORT_MAX_ENTRIES}"])
    seen: set[str] = set()
    wanted: list[zipfile.ZipInfo] = []
    total = 0
    for info in infos:
        name = info.filename
        mode = info.external_attr >> 16
        if "\\" in name or "\x00" in name:
            reasons.append(f"{name!r} has a backslash or NUL in its name")
            continue
        if name.startswith("/") or ".." in name.split("/"):
            reasons.append(f"{name} points outside the pack")
            continue
        if stat.S_ISLNK(mode):
            reasons.append(f"{name} is a symbolic link")
            continue
        if mode and not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
            reasons.append(f"{name} is not a regular file")
            continue
        if info.is_dir():
            if not _pack_dir(name):
                reasons.append(f"{name} is not a folder a brand pack has")
            continue
        if posixpath.normpath(name) != name:
            reasons.append(f"{name} is not a normalised path")
            continue
        if name != DOC and name not in FILE_NAMES and _contact_entry(name) is None:
            reasons.append(f"{name} is not a file a brand pack has")
            continue
        if name in seen:
            reasons.append(f"{name} appears twice")
            continue
        seen.add(name)
        cap = _entry_cap(name)
        if info.file_size > cap:
            reasons.append(
                f"{name} unpacks to {info.file_size // 1024} KB; the limit is {cap // 1024} KB"
            )
            continue
        total += info.file_size
        wanted.append(info)
    if total > brand.BRAND_MAX_BYTES:
        reasons.append(f"the pack unpacks to more than {brand.BRAND_MAX_BYTES // (1024 * 1024)} MB")
    if DOC not in seen:
        reasons.append(f"{DOC} is missing")
    if reasons:
        raise Refused(reasons)

    contents: dict[str, bytes] = {}
    for info in wanted:
        cap = _entry_cap(info.filename)
        try:
            with zf.open(info) as f:
                body = f.read(cap + 1)
        except (zipfile.BadZipFile, OSError, EOFError, RuntimeError):
            raise Refused([f"{info.filename} could not be read"]) from None
        if len(body) > cap:  # the header lied about the size
            raise Refused([f"{info.filename} is larger than its header says"])
        contents[info.filename] = body
    try:
        doc = tomllib.loads(contents.pop(DOC).decode("utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as e:
        raise Refused([f"{DOC} does not parse ({e})"]) from None
    if "managed" in doc:
        raise Refused(
            [f"{DOC} sets managed; only a pack your administrator installs can lock the brand"]
        )
    files: dict[str, bytes | None] = {}
    for role, names in ROLE_FILES.items():
        present = [n for n in names if n in contents]
        if len(present) > 1:
            raise Refused([f"{' and '.join(present)} both hold the {role}; keep one"])
        files[role] = contents[present[0]] if present else None
    media: dict[str, list[str]] = {}
    for name in contents:
        key = _contact_entry(name)
        if key is not None:
            media.setdefault(key, []).append(name)
    for key, present in sorted(media.items()):
        if len(present) > 1:
            raise Refused([f"{' and '.join(sorted(present))} both hold one file; keep one"])
        files[key] = contents[present[0]]
    return doc, files


def _ext(mime: str) -> str:
    return {
        "image/svg+xml": ".svg",
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/webp": ".webp",
        "video/webm": ".webm",
        "video/mp4": ".mp4",
    }[mime]


def export(b: brand.Brand) -> bytes:
    """``b`` as a brand pack ``.zip``: what :func:`read_pack` and ``AGENT_SESSIONS_BRAND_DIR``
    read. Fixed timestamps, so the same brand always exports the same bytes."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:

        def put(name: str, body: bytes) -> None:
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, body)

        put(DOC, to_toml(document(b, contacts=True)).encode("utf-8"))
        for role, asset in sorted(b.assets.items()):
            if contact_files(role) is not None:
                stem = role
            else:
                stem = brand.OG_STEM if role == "og" else brand.KIT_ROLES[role][0]
            put(stem + _ext(asset.mime), asset.data)
    return buf.getvalue()


def _beneath_roles() -> frozenset[str]:
    try:
        return frozenset(brand.lower_layers().brand.assets)
    except brand.BrandError:
        return frozenset()


def beneath(role: str) -> brand.Asset | None:
    """The file the layers below the in-app one hold for ``role``: what Save installs after the
    in-app file for it is removed. Settings → Brand previews a removal with it."""
    if role not in ROLE_FILES:
        return None
    return brand.lower_layers().brand.assets.get(role)


def editor(b: brand.Brand | None = None) -> dict:
    """What ``GET /api/brand`` returns: the values the form starts from, where the files come
    from, whether the brand can be changed here, and the limits."""
    b = b or brand.current()
    sdir = brand.state_dir()
    try:
        root = brand.state_root(sdir)
    except brand.BrandError:
        root = None
    own = {
        role: next((n for n in names if root is not None and (root / n).is_file()), None)
        for role, names in ROLE_FILES.items()
    }
    beneath = _beneath_roles()
    return {
        "document": document(b),
        "files": {
            role: {
                "present": role in b.assets,
                "source": ("state" if own[role] else "pack") if role in b.assets else None,
                "type": b.assets[role].mime if role in b.assets else None,
                "bytes": len(b.assets[role].data) if role in b.assets else 0,
                # The layers below hold a file for this role: removing the in-app one shows
                # that one again (``beneath``), not nothing.
                "beneath": role in beneath,
            }
            for role in ROLE_FILES
        },
        "editable": b.edition == brand.WHITELABEL and not b.managed,
        "managed": b.managed,
        "pack_id": b.id if b.managed else "",
        "layers": list(b.layers),
        "problem": b.problem,
        "limits": limits(),
    }
