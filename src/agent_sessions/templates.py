"""Instruction templates (#905, P1) — the operator's library of reusable messages.

A template is a *message*, not a prompt: named instruction text, the reference images that
belong with it, and the ``{{field}}`` slots filled at send time. It is sent into a live session
through the composer as user-turn stdin — it never enters ``prompts.py``'s registry and never
becomes a system message. The gallery (P2) and the composer picker (P3) read this store; nothing
in the app acts on a template's content itself.

**Its own file, off the boot path.** ``~/.config/agent-sessions/templates.json`` beside
``prefs.json`` (override: ``AGENT_SESSIONS_TEMPLATES``), mode 0600, every write through
``atomicjson`` under the sidecar lock. Not a ``prefs.json`` block and not on ``/api/config``, for
the reason ``routes/prompts.py`` gives: a library of bodies is tens of KB that only the gallery
reads, and ``/api/config`` is the SPA's boot path.

**Lenient read, strict write, and a corrupt file is never overwritten in place.** A file that
cannot be parsed — or that carries a record the validator refuses — reads as the records that can
be trusted plus a ``damaged`` flag. The first accepted write after such a read **hard-links** the
damaged file to ``templates.json.corrupt-<timestamp>`` and only then publishes the replacement
by atomic rename of the original name. Ordering is the point (Hermes on #906): a rename-aside
*before* the publish left the library with no canonical file at all when the publish failed
(``ENOSPC`` mid-recovery) — the only copy was the quarantine. With the link first, a failed
publish leaves the original exactly where it was, a successful one leaves the bytes under both
names, and no lock-free reader ever sees an empty window. A refused mutation touches nothing.

**A newer store is refused, never rewritten.** ``version`` is checked on every read: a file
written by a later build reads as an empty library (logged) and every write raises
``TemplateStoreUnsupported`` — an older binary must not coerce records it does not understand,
drop the fields it cannot see, and publish the result as version 1.

**Version 2 (#1090, Phase 1) adds ``source`` to a field.** ``template`` (the default, and what
every v1 record reads as) is the field this template declares; ``library`` means its value comes
from the variable of the same name in ``template_vars`` — so it carries no ``default`` of its own,
and one edit to the variable reaches every template that uses it. A v1 file reads without
rewriting; the first accepted write publishes it as v2.

**Version 3 (#1090, Phase 2) adds ``kind`` to a field** — ``text`` (the default) or ``secret``. A
secret field never carries a ``default``, so no secret can be written into this file: with
``source: "library"`` its value is the stored (encrypted) secret variable of that name; with
``source: "template"`` it is typed at send time and never stored. A template with any secret field
is rendered and delivered SERVER-SIDE (``template_send``) — the browser never holds the value. A
v2 build facing this v3 file serves it read-empty and refuses every write, so it can never drop
``kind`` and re-save a secret field as text.

**Optimistic concurrency, not last-write-wins.** ``update_template`` and ``delete_template`` take
the ``updated_at`` the editor last read; a mismatch raises ``TemplateConflict`` carrying the
current record and writes nothing. ``mark_used`` deliberately does not touch ``updated_at`` — a
send is not an edit, and it must not invalidate an editor someone has open.

**Control characters are rejected, not stripped.** ESC is the one that matters: inside a
bracketed paste it can end the paste early and turn the rest of the text into key input (the
#618 class). The author gets a 422 naming the field instead of a silently altered template —
``handoff.sanitize_seed``'s argument for rejecting over truncating, applied one store over.
"""

from __future__ import annotations

import contextlib
import errno
import json
import logging
import math
import os
import re
import shutil
import time
from collections.abc import Callable
from decimal import Decimal, InvalidOperation
from pathlib import Path

from . import brand, error_text, parsed_file, variable_names
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said
from .federation import library_ids
from .routes.upload import STORED_RE, open_upload, uploads_dir

log = logging.getLogger(__name__)

STORE_VERSION = 3

NAME_MAX = 120
DESCRIPTION_MAX = 300
TAGS_MAX = 8
TAG_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,23}")
#: One cap for "what you can draft": the same value as ``routes.sessions._DRAFT_TEXT_MAX``, so
#: anything the composer will hold as a draft can be kept as a template.
BODY_MAX = 100_000
FIELDS_MAX = 12
FIELD_NAME_RE = variable_names.VARIABLE_NAME_RE  # #2511: one definition
#: A label defaults to its field's name, so it holds at least a whole name (#2511: was 60).
LABEL_MAX = variable_names.VARIABLE_NAME_MAX
DEFAULT_MAX = 500
IMAGES_MAX = 8
IMAGE_NAME_MAX = 200
#: The picture formats the read-back route serves (``routes/upload.py``). A template may only
#: reference what the gallery can show — a non-image upload is refused on write, not 404'd later.
IMAGE_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp"})
ID_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
#: Largest number a stored timestamp / counter may carry: exactly representable in a JSON
#: number on both sides of the wire (2**53), and far beyond any real epoch. Anything else —
#: NaN, ±inf, a 400-digit int — is refused on write and skipped on read rather than reaching a
#: ``JSONResponse`` that cannot encode it (Hermes on #906).
NUMBER_MAX = float(2**53)
NUMBER_MAX_INT = 2**53

EDITABLE_KEYS = frozenset({"name", "description", "tags", "body", "fields", "images"})
_FIELD_KEYS = frozenset({"name", "label", "default", "required", "source", "kind"})
#: What a field's value is (store v3, #1090 Phase 2): plain text, or a secret that never lands in
#: this file and never reaches the browser.
FIELD_KINDS = ("text", "secret")
#: Where a field's value comes from (store v2, #1090): this template, or the variables library.
FIELD_SOURCES = ("template", "library")
_IMAGE_KEYS = frozenset({"name", "path"})

# C0 controls other than TAB / LF, plus DEL and the C1 range. CR never reaches this check: CRLF
# and lone CR are normalized to LF first, which only ever shrinks the text.
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]")
_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")

#: What the client may show as caps. Served with the library so the editor needs no copy.
LIMITS = {
    "name_max": NAME_MAX,
    "description_max": DESCRIPTION_MAX,
    "tags_max": TAGS_MAX,
    "body_max": BODY_MAX,
    "fields_max": FIELDS_MAX,
    "label_max": LABEL_MAX,
    "default_max": DEFAULT_MAX,
    "images_max": IMAGES_MAX,
    "image_suffixes": sorted(IMAGE_SUFFIXES),
}


class TemplateError(ValueError):
    """A write refused by a rule in this module — the route answers 422 with the message."""


class TemplateNotFound(LookupError):
    """No template with that id."""


class TemplateConflict(Exception):
    """The record changed since the editor read it. ``current`` is what is stored now."""

    def __init__(self, current: dict) -> None:
        super().__init__("template changed since it was read")
        self.current = current


class TemplateMirrored(TemplateError):
    """A template another instance keeps in sync (#2128 P4b): only its owner changes it. The
    route answers 409."""


class TemplateStoreUnsupported(RuntimeError):
    """The file on disk is a newer store version than this build writes. Reads serve an empty
    library; every write refuses, so nothing this build cannot represent is ever rewritten."""

    def __init__(self, version: object) -> None:
        super().__init__(
            said(
                f"templates.json is store version {version!r}, newer than this build "
                f"(version {STORE_VERSION}) — upgrade {brand.current().name}; nothing was written",
                "errorsLibrary.templates.storeNewer",
                version=repr(version),
                current=STORE_VERSION,
                product=str(brand.current().name),
            )
        )
        self.version = version


def store_path() -> Path:
    return Path(
        os.environ.get(
            "AGENT_SESSIONS_TEMPLATES",
            str(Path.home() / ".config" / "agent-sessions" / "templates.json"),
        )
    )


# ---- validation -----------------------------------------------------------------------------


def _text(
    payload: dict, key: str, *, max_len: int, required: bool = False, multiline: bool = False
) -> str:
    raw = payload.get(key, "")
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        raise TemplateError(
            said(f"{key} must be a string", "errorsLibrary.templates.string", key=str(key))
        )
    raw = raw.replace("\r\n", "\n").replace("\r", "\n")
    if _CONTROL_RE.search(raw):
        raise TemplateError(
            said(
                f"{key} contains a control character",
                "errorsLibrary.templates.containsControlCharacter",
                key=str(key),
            )
        )
    if _SURROGATE_RE.search(raw):
        # A lone UTF-16 surrogate survives `json.loads` but not `.encode("utf-8")` — it would
        # surface as a 500 at write time (or, on a send, after the prompt line was cleared).
        raise TemplateError(
            said(
                f"{key} contains an invalid character",
                "errorsLibrary.templates.containsInvalidCharacter",
                key=str(key),
            )
        )
    if not multiline and "\n" in raw:
        raise TemplateError(
            said(f"{key} must be a single line", "errorsLibrary.templates.singleLine", key=str(key))
        )
    if len(raw) > max_len:
        raise TemplateError(
            said(
                f"{key} is too long (max {max_len} characters)",
                "errorsLibrary.templates.tooLongMaxCharacters",
                key=str(key),
                maxLen=str(max_len),
            )
        )
    value = raw if multiline else raw.strip()
    if required and not value.strip():
        raise TemplateError(
            said(f"{key} is required", "errorsLibrary.templates.required", key=str(key))
        )
    return value


def _tags(raw: object) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise TemplateError(said("tags must be a list", "errorsLibrary.templates.tagsList"))
    if len(raw) > TAGS_MAX:
        raise TemplateError(
            said(
                f"too many tags (max {TAGS_MAX})",
                "errorsLibrary.templates.tooManyTagsMax",
                tagsMax=TAGS_MAX,
            )
        )
    out: list[str] = []
    for tag in raw:
        if not isinstance(tag, str) or not TAG_RE.fullmatch(tag):
            raise TemplateError(
                said(
                    "a tag is lowercase letters, digits, '-' or '_' (max 24 characters)",
                    "errorsLibrary.templates.tagLowercaseLettersDigits",
                )
            )
        if tag in out:
            raise TemplateError(
                said(f"duplicate tag: {tag}", "errorsLibrary.templates.duplicateTag", tag=str(tag))
            )
        out.append(tag)
    return out


def _fields(raw: object) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise TemplateError(said("fields must be a list", "errorsLibrary.templates.fieldsList"))
    if len(raw) > FIELDS_MAX:
        raise TemplateError(
            said(
                f"too many fields (max {FIELDS_MAX})",
                "errorsLibrary.templates.tooManyFieldsMax",
                fieldsMax=FIELDS_MAX,
            )
        )
    out: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            raise TemplateError(
                said("a field must be an object", "errorsLibrary.templates.fieldObject")
            )
        unknown = sorted(set(item) - _FIELD_KEYS)
        if unknown:
            raise TemplateError(
                said(
                    f"unknown field keys: {unknown}",
                    "errorsLibrary.templates.unknownFieldKeys",
                    unknown=str(unknown),
                )
            )
        name = item.get("name")
        if not isinstance(name, str) or not FIELD_NAME_RE.fullmatch(name):
            raise TemplateError(
                said(
                    f"a field name is {variable_names.VARIABLE_NAME_RULE}",
                    "errorsLibrary.templates.fieldName",
                    max=variable_names.VARIABLE_NAME_MAX,
                )
            )
        if name in seen:
            raise TemplateError(
                said(
                    f"duplicate field: {name}",
                    "errorsLibrary.templates.duplicateField",
                    name=str(name),
                )
            )
        seen.add(name)
        label = _text(item, "label", max_len=LABEL_MAX) or name
        default = _text(item, "default", max_len=DEFAULT_MAX, multiline=True)
        required = item.get("required", False)
        if not isinstance(required, bool):
            raise TemplateError(
                said(
                    f"field {name}: required must be true or false",
                    "errorsLibrary.templates.fieldRequiredTrueFalse",
                    name=str(name),
                )
            )
        source = item.get("source", "template")
        if source not in FIELD_SOURCES:
            raise TemplateError(
                said(
                    f"field {name}: source must be 'template' or 'library'",
                    "errorsLibrary.templates.fieldSourceTemplateLibrary",
                    name=str(name),
                )
            )
        if source == "library" and default:
            # One owner for the value: a library field whose own default differed from the
            # variable would make "what gets sent" depend on which one the reader looked at.
            raise TemplateError(
                said(
                    f"field {name}: a library field takes its value from the library",
                    "errorsLibrary.templates.fieldLibraryFieldTakes",
                    name=str(name),
                )
            )
        kind = item.get("kind", "text")
        if kind not in FIELD_KINDS:
            raise TemplateError(
                said(
                    f"field {name}: kind must be 'text' or 'secret'",
                    "errorsLibrary.templates.fieldKindTextSecret",
                    name=str(name),
                )
            )
        if kind == "secret" and default:
            # The whole point: a secret is never written into templates.json.
            raise TemplateError(
                said(
                    f"field {name}: a secret field has no default",
                    "errorsLibrary.templates.fieldSecretFieldDefault",
                    name=str(name),
                )
            )
        out.append(
            {
                "name": name,
                "label": label,
                "default": default,
                "required": required,
                "source": source,
                "kind": kind,
            }
        )
    return out


def _images(raw: object, *, check_files: bool, stored_dir: Path | None) -> list[dict]:
    """The image references, validated against the read-back contract.

    Containment is textual, never ``resolve()``d: the read-back binds the folder by descriptor
    and never resolves a path, so neither does this (a symlinked uploads folder or a symlink
    entry is refused by ``open_upload``, not followed and then "contained"). ``check_files``
    is the write-time half — the entry must open as a regular file through the bound folder —
    and is OFF on read: a stored record whose image was deleted later is still a template with
    a body, and must not be reclassified as corrupt and rewritten away (Hermes on #906). Its
    thumbnail simply 404s.
    """
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise TemplateError(said("images must be a list", "errorsLibrary.templates.imagesList"))
    if len(raw) > IMAGES_MAX:
        raise TemplateError(
            said(
                f"too many images (max {IMAGES_MAX})",
                "errorsLibrary.templates.tooManyImagesMax",
                imagesMax=IMAGES_MAX,
            )
        )
    if not raw:
        return []
    updir = uploads_dir() if stored_dir is None else stored_dir
    out: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            raise TemplateError(
                said("an image must be an object", "errorsLibrary.templates.imageObject")
            )
        unknown = sorted(set(item) - _IMAGE_KEYS)
        if unknown:
            raise TemplateError(
                said(
                    f"unknown image keys: {unknown}",
                    "errorsLibrary.templates.unknownImageKeys",
                    unknown=str(unknown),
                )
            )
        path = item.get("path")
        if not isinstance(path, str) or not path:
            raise TemplateError(
                said(
                    "an image path must be a non-empty string",
                    "errorsLibrary.templates.imagePathNonEmpty",
                )
            )
        p = Path(path)
        if not p.is_absolute() or ".." in p.parts or updir not in p.parents:
            raise TemplateError(
                said(
                    "image outside the upload folder",
                    "errorsLibrary.templates.imageOutsideUploadFolder",
                )
            )
        if p.parent != updir:
            raise TemplateError(
                said(
                    "an image must sit directly inside the upload folder",
                    "errorsLibrary.templates.imageSitDirectlyInside",
                )
            )
        if not STORED_RE.fullmatch(p.name):
            raise TemplateError(
                said(
                    "an image must be a file the upload route wrote",
                    "errorsLibrary.templates.imageFileUploadRoute",
                )
            )
        if p.suffix.lower() not in IMAGE_SUFFIXES:
            raise TemplateError(
                said(
                    "an image must be a png, jpg, gif or webp upload",
                    "errorsLibrary.templates.imagePngJpgGif",
                )
            )
        if check_files:
            try:
                fd, _ = open_upload(p.name)
            except OSError as e:
                # ELOOP: a symlink at the entry. ENOTDIR: a symlink where the FOLDER should be
                # (Linux answers `O_DIRECTORY | O_NOFOLLOW` on a symlink-to-directory with
                # ENOTDIR, measured in filewrite.py). Both mean "not inside the real folder".
                if e.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise TemplateError(
                        said(
                            "image outside the upload folder",
                            "errorsLibrary.templates.imageOutsideUploadFolder",
                        )
                    ) from None
                raise TemplateError(
                    said("image does not exist", "errorsLibrary.templates.imageDoesExist")
                ) from None
            os.close(fd)
        name = _text(item, "name", max_len=IMAGE_NAME_MAX) or p.name
        out.append({"name": name, "path": str(p)})
    return out


def validate(payload: object, *, check_files: bool = True) -> dict:
    """The editable fields of a template, validated and normalized, or ``TemplateError``.

    Unknown keys are refused rather than ignored (the rule every prefs validator follows), so
    a server-owned field sent as input — ``id``, ``updated_at``, ``used_count`` — is a 422, not a
    silent no-op. ``check_files`` is the write-time image existence check (see ``_images``).
    """
    return _validate(payload, check_files=check_files, stored_dir=None)


def _validate(payload: object, *, check_files: bool, stored_dir: Path | None) -> dict:
    if not isinstance(payload, dict):
        raise TemplateError(
            said("expected a JSON object", "errorsLibrary.templates.expectedJsonObject")
        )
    unknown = sorted(set(payload) - EDITABLE_KEYS)
    if unknown:
        raise TemplateError(
            said(
                f"unknown fields: {unknown}",
                "errorsLibrary.templates.unknownFields",
                unknown=str(unknown),
            )
        )
    return {
        "name": _text(payload, "name", max_len=NAME_MAX, required=True),
        "description": _text(payload, "description", max_len=DESCRIPTION_MAX),
        "tags": _tags(payload.get("tags")),
        "body": _text(payload, "body", max_len=BODY_MAX, required=True, multiline=True),
        "fields": _fields(payload.get("fields")),
        "images": _images(payload.get("images"), check_files=check_files, stored_dir=stored_dir),
    }


def _number(value: object, what: str) -> float:
    """A finite number in ``[0, 2**53]``, as a float — or ``TemplateError``.

    An ``int`` is bounded BEFORE it is converted: ``float(2**53 + 1)`` is ``2**53.0``, so a
    bound applied after conversion accepted one-past-the-maximum and let a fence "match" a
    record it did not equal (Hermes on #906, round 3).
    """
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise TemplateError(
            said(f"{what} must be a number", "errorsLibrary.templates.number", what=str(what))
        )
    if isinstance(value, int):
        if value < 0 or value > NUMBER_MAX_INT:
            raise TemplateError(
                said(f"{what} is out of range", "errorsLibrary.templates.outRange", what=str(what))
            )
        return float(value)
    if not math.isfinite(value) or value < 0 or value > NUMBER_MAX:
        raise TemplateError(
            said(f"{what} is out of range", "errorsLibrary.templates.outRange", what=str(what))
        )
    return value


def _coerce_record(raw: object, *, stored_dir: Path) -> dict:
    """A stored record, re-validated on read. Anything this refuses is skipped by ``_read``."""
    if not isinstance(raw, dict):
        raise TemplateError(said("record is not an object", "errorsLibrary.templates.recordObject"))
    editable = _validate(
        {k: raw.get(k) for k in EDITABLE_KEYS if k in raw}, check_files=False, stored_dir=stored_dir
    )
    tid = raw.get("id")
    if not isinstance(tid, str) or not ID_RE.fullmatch(tid):
        raise TemplateError(said("record has no valid id", "errorsLibrary.templates.recordValidId"))
    used = raw.get("used_count", 0)
    if isinstance(used, bool) or not isinstance(used, int) or used < 0 or used > NUMBER_MAX:
        raise TemplateError(
            said(
                "used_count must be a non-negative integer",
                "errorsLibrary.templates.usedCountNonNegative",
            )
        )
    last_used = raw.get("last_used_at")
    return {
        **editable,
        "id": tid,
        "created_at": _number(raw.get("created_at"), "created_at"),
        "updated_at": _number(raw.get("updated_at"), "updated_at"),
        "used_count": used,
        "last_used_at": None if last_used is None else _number(last_used, "last_used_at"),
    }


# ---- store I/O -------------------------------------------------------------------------------


def _read(path: Path, *, only: str | None = None, shared: bool = False) -> tuple[list[dict], bool]:
    """The trustworthy records plus whether the file needs quarantining before the next write.
    ``only`` returns that one record (or none): a send needs one of possibly thousands.
    ``shared`` returns the kept records themselves, which the caller must not change."""
    # All stored paths in this read share the same textual boundary. Write-time checks
    # still bind and open each upload individually.
    stored_dir = uploads_dir()
    try:
        return parsed_file.load(
            "templates",
            path,
            lambda data: _parse(data, path, stored_dir),
            context=stored_dir,
            shared=shared,
            pick=lambda got: (
                got if only is None else ([r for r in got[0] if r["id"] == only], got[1])
            ),
        )
    except FileNotFoundError:
        return [], False
    except (OSError, ValueError) as e:
        log.warning("templates: %s is unreadable (%s); serving an empty library", path, e)
        return [], True


#: The last parse's records by id, each with the stored item it was made from. Every send moves one
#: template's usage counter, so the file changes each time while all others stay as they were.
_checked: dict[Path, dict[str, tuple[dict, dict]]] = {}


def _parse(data: str, path: Path, stored_dir: Path) -> tuple[list[dict], bool]:
    raw = json.loads(data)
    if not isinstance(raw, dict):
        log.warning("templates: %s is not a template store; serving an empty library", path)
        return [], True
    # Version BEFORE shape: a future store need not carry a v1 ``templates`` list at all, and a
    # shape check first would call it damaged and let the next write quarantine + downgrade it
    # (Hermes on #906). Only a mapping that claims a version this build understands is read.
    version = raw.get("version")
    if isinstance(version, int) and not isinstance(version, bool) and version > STORE_VERSION:
        raise TemplateStoreUnsupported(version)
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        log.warning("templates: %s carries no valid store version; serving an empty library", path)
        return [], True
    if not isinstance(raw.get("templates"), list):
        log.warning("templates: %s is not a template store; serving an empty library", path)
        return [], True
    records: list[dict] = []
    seen: set[str] = set()
    damaged = False
    before, after = _checked.get(stored_dir, {}), {}
    for item in raw["templates"]:
        try:
            tid = item.get("id") if isinstance(item, dict) else None
            same = before.get(tid) if isinstance(tid, str) else None
            if same is not None and same[0] == item:
                rec = same[1]
            else:
                rec = _coerce_record(item, stored_dir=stored_dir)
            after[rec["id"]] = (item, rec)
        except TemplateError as e:
            log.warning("templates: skipping an unreadable record in %s: %s", path, e)
            damaged = True
            continue
        if rec["id"] in seen:
            log.warning("templates: skipping a duplicate id %r in %s", rec["id"], path)
            damaged = True
            continue
        seen.add(rec["id"])
        records.append(rec)
    _checked.clear()
    _checked[stored_dir] = after
    return records, damaged


def _quarantine(path: Path) -> Path:
    """Keep the damaged bytes under a second name WITHOUT moving them away from the first.

    A hard link is the whole trick: it is atomic, costs no copy, and leaves ``path`` in place,
    so the publish that follows is an ordinary atomic replace of a name that still exists —
    and if that publish fails, nothing has moved. A filesystem that refuses links falls back
    to a copy, which preserves the same property at the cost of the bytes.
    """
    stamp = time.strftime("%Y%m%d-%H%M%S")
    for n in range(1000):
        suffix = f".corrupt-{stamp}" + (f"-{n}" if n else "")
        target = path.with_name(path.name + suffix)
        try:
            os.link(path, target)
        except FileExistsError:
            continue
        except OSError:
            shutil.copy2(path, target)
        log.warning("templates: kept the unreadable store %s aside as %s", path, target)
        return target
    raise OSError(f"could not find a free quarantine name for {path}")


def _write(path: Path, records: list[dict]) -> None:
    # No indent: every send writes this file, and indenting is most of the time that takes.
    atomic_write_json(
        path, {"version": STORE_VERSION, "templates": records}, mode=0o600, indent=None
    )


def _mutate(fn: Callable[[list[dict]], dict | None], *, replaces: bool = False) -> dict | None:
    """Read-modify-write the whole library under the sidecar lock.

    ``fn`` edits ``records`` in place and returns the record the caller wants back. It runs
    BEFORE the quarantine, so a refused mutation (validation, a stale edit) leaves a damaged file
    untouched; only an accepted one links it aside and then publishes the new document over
    the original name. A newer store version raises out of ``_read`` before anything happens.
    A ``fn`` that only replaces whole records in the list, changes none, and can't make one
    invalid says ``replaces``: the others are then neither copied nor checked again.
    """
    path = store_path()
    # Under the write seam's cross-process fence: a template send's fingerprint re-reads these
    # revisions inside it right before byte one (#1090, Hermes on #1105).
    from . import session_input

    with session_input.mutation_fence(), json_write_lock(path):
        records, damaged = _read(path, shared=replaces)
        records = list(records)
        result = fn(records)
        if damaged and path.exists():
            _quarantine(path)
        _write(path, records)
        if replaces:
            with contextlib.suppress(OSError, ValueError):  # only the next read's speed
                parsed_file.wrote("templates", path, (records, False), context=uploads_dir())
    return result


def _sorted(records: list[dict]) -> list[dict]:
    return sorted(
        records,
        key=lambda r: (-(r["last_used_at"] or 0.0), -r["updated_at"], r["name"].lower()),
    )


def _find(records: list[dict], tid: str) -> dict:
    for rec in records:
        if rec["id"] == tid:
            return rec
    raise TemplateNotFound(tid)


def _mint_id(name: str, taken: set[str]) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:48].strip("-") or "template"
    if library_ids.is_mirror_shape(base):
        # Never the reserved mirror shape (#2128 P4b), with or without a `-<n>` suffix.
        base = f"template-{base}"[:48].strip("-")
    candidate, n = base, 2
    while candidate in taken:
        candidate = f"{base}-{n}"
        n += 1
    return candidate


def _bumped(previous: float) -> float:
    """A new ``updated_at`` strictly later than the previous one, whatever the clock says —
    or a refusal. ``previous + 1e-3`` rounded back to ``previous`` at the top of the accepted
    range, so two edits carrying the same stale fence both went through (Hermes on #906). The
    next representable float is strictly greater by construction; if it would leave the range
    every read accepts, the record's revision counter is exhausted and the edit is refused
    before anything is written."""
    now = time.time()
    candidate = now if now > previous else math.nextafter(previous, math.inf)
    if candidate > NUMBER_MAX:
        raise TemplateError(
            said(
                "this template's revision counter is exhausted; it cannot be edited",
                "errorsLibrary.templates.templateRevisionCounter",
            )
        )
    return candidate


def parse_fence(value: object) -> float:
    """``expected_updated_at`` as the wire carries it (a JSON number, or the DELETE query
    string), under the same finite / non-negative / ≤ 2**53 rule every stored timestamp
    passes — so a 400-digit int or ``1e400`` is a 422, never a ``float()`` overflow rendered
    as a 500. The query string is read as an exact decimal so ``9007199254740993`` cannot
    round down onto ``2**53`` before it is bounded (Hermes on #906, round 3)."""
    if isinstance(value, str):
        try:
            exact = Decimal(value.strip())
        except (InvalidOperation, ValueError):
            raise TemplateError(
                said(
                    "expected_updated_at must be a number",
                    "errorsLibrary.templates.expectedUpdatedNumber",
                )
            ) from None
        if not exact.is_finite() or exact < 0 or exact > NUMBER_MAX_INT:
            raise TemplateError(
                said(
                    "expected_updated_at is out of range",
                    "errorsLibrary.templates.expectedUpdatedOutRange",
                )
            )
        return float(exact)
    return _number(value, "expected_updated_at")


# ---- public API ------------------------------------------------------------------------------


def _read_leniently(path: Path, *, only: str | None = None) -> list[dict]:
    """The read-side contract: a store this build cannot understand is an empty library."""
    try:
        records, _ = _read(path, only=only)
    except TemplateStoreUnsupported as e:
        log.warning("templates: %s; serving an empty library", e)
        return []
    return records


def list_templates() -> list[dict]:
    """Every readable template, most recently used first (then most recently edited)."""
    return _sorted(_read_leniently(store_path()))


class TemplateInventoryIncomplete(RuntimeError):
    """The template library could not be read in full, so "who uses this variable?" has no
    trustworthy answer. A destructive caller must refuse rather than read it as "nobody"."""


def _references(records: list[dict], name: str) -> list[dict]:
    return [
        {"id": t["id"], "name": t["name"]}
        for t in _sorted(records)
        if any(f["source"] == "library" and f["name"] == name for f in t["fields"])
    ]


def library_references(name: str) -> list[dict]:
    """Every template with a ``library`` field named ``name`` — ``[{id, name}]``, gallery order.

    DISPLAY ONLY (a variable's ``used by`` count): lenient like every read, so an unreadable,
    damaged or newer store simply names fewer dependants. Anything that DESTROYS on the answer
    uses ``library_references_checked`` instead (Hermes on #1095).
    """
    return _references(_read_leniently(store_path()), name)


def has_secret(template: dict) -> bool:
    """Whether a template must be sent server-side (any secret field)."""
    return any(f["kind"] == "secret" for f in template["fields"])


def library_usage() -> dict[str, list[dict]]:
    """``{variable name: [{id, name}]}`` for every library field in the library, from ONE
    lenient read — what the variables list shows as ``used by``. Reading the store once per
    variable made the list O(variables × library): 24 s at the caps, measured (#1095 review).
    """
    usage: dict[str, list[dict]] = {}
    for t in _sorted(_read_leniently(store_path())):
        for name in {f["name"] for f in t["fields"] if f["source"] == "library"}:
            usage.setdefault(name, []).append({"id": t["id"], "name": t["name"]})
    return usage


def library_references_checked(name: str) -> list[dict]:
    """``library_references``, but fail-closed: an unreadable file, a damaged record or a newer
    store version raises ``TemplateInventoryIncomplete`` rather than answering "no dependants".

    A missing file is a real answer (no templates, so none use it). Everything else that
    ``_read`` degrades to "the records it could trust" is an INCOMPLETE inventory — a dependant
    may sit in exactly the part that could not be read — and deleting on it would strip a live
    template of its value (Hermes on #1095 reproduced it with EACCES and a v3 store).
    """
    try:
        records, damaged = _read(store_path())
    except TemplateStoreUnsupported as e:
        raise TemplateInventoryIncomplete(error_text.of(e)) from None
    if damaged:
        raise TemplateInventoryIncomplete(
            said(
                "the template library could not be read in full",
                "errorsLibrary.templates.templateLibraryCouldRead",
            )
        )
    return _references(records, name)


def get_template(tid: str) -> dict:
    return _find(_read_leniently(store_path(), only=tid), tid)


def _check_library_fields(fields: dict, previous: dict | None = None) -> None:
    """Validate new references while the caller holds the outer mutation fence.

    Variable writers take that same fence before their store lock, so a strict read here
    needs no second store lock. Existing unresolved fields may be retained for repair;
    creating a template, adding a field or changing its kind cannot mint a dangling ref.
    Removing all references remains possible even when the variable store is unreadable.
    """
    from . import template_vars

    def references(record: dict) -> set[tuple[str, str]]:
        return {
            (field["name"], field["kind"])
            for field in record["fields"]
            if field["source"] == "library"
        }

    wanted = references(fields)
    if not wanted:
        return
    try:
        records = template_vars._read_strictly()
    except template_vars.ResolutionUnavailable:
        raise TemplateInventoryIncomplete(
            said(
                "the variable library could not be read in full",
                "errorsLibrary.templates.variableLibraryCouldRead",
            )
        ) from None
    available = {(r["name"], r["kind"]) for r in records if r["scope"] == "global"}
    retained = references(previous) if previous is not None else set()
    missing = sorted(wanted - retained - available)
    if any(kind == "secret" for _name, kind in missing):
        # A secret a paired instance delivered here and this instance's operator bound into a
        # project under that name (#2500): a send into that project resolves it. A global
        # record of the name, of either kind, always decides (no delivered name shadows one).
        from .federation import secret_delivery

        taken = {r["name"] for r in records if r["scope"] == "global"}
        available |= {(n, "secret") for n in secret_delivery.binding_names() - taken}
    for name, kind in missing:
        if (name, kind) not in available:
            raise TemplateError(
                said(
                    f"field {name}: choose an existing {kind} variable from the library",
                    "errorsLibrary.templates.fieldChooseExistingVariable",
                    name=str(name),
                    kind=str(kind),
                )
            )


class TemplateIdTaken(TemplateError):
    """``create_template(tid=…)`` found that id already held: nothing was written."""


def create_template(payload: object, *, tid: str | None = None, _mirror: bool = False) -> dict:
    """A new template. Its id is minted from the name, or is exactly ``tid`` (a share-bundle
    import, #1714 P3): then a held id raises ``TemplateIdTaken`` and nothing is written. An id in
    the reserved mirror shape is refused unless ``_mirror`` (the federation's mirror-apply path,
    #2128 P4b) asks for it."""
    fields = validate(payload)
    if tid is not None and (not isinstance(tid, str) or not ID_RE.fullmatch(tid)):
        raise TemplateError(said("not a template id", "errorsLibrary.templates.templateId"))
    if (tid is not None and library_ids.is_mirror_shape(tid)) != _mirror:
        raise TemplateError(
            said(
                "a mirrored template takes a reserved id",
                "errorsLibrary.templates.mirrorReservedId",
            )
            if _mirror
            else said(
                "that template id is reserved for templates another instance shares with this one",
                "errorsLibrary.templates.idReserved",
            )
        )

    def fn(records: list[dict]) -> dict:
        taken = {r["id"] for r in records}
        if tid is not None and tid in taken:
            raise TemplateIdTaken(
                said(
                    f"a template {tid} already exists",
                    "errorsLibrary.templates.templateAlreadyExists",
                    tid=str(tid),
                )
            )
        _check_library_fields(fields)
        now = time.time()
        rec = {
            **fields,
            "id": tid if tid is not None else _mint_id(fields["name"], taken),
            "created_at": now,
            "updated_at": now,
            "used_count": 0,
            "last_used_at": None,
        }
        records.append(rec)
        return dict(rec)

    return _mutate(fn)  # type: ignore[return-value]


def update_template(tid: str, payload: object, expected_updated_at: float) -> dict:
    """Replace the editable fields, or raise ``TemplateConflict`` if the record moved. A mirror
    another instance keeps in sync is refused (``TemplateMirrored``, #2128 P4b)."""
    _not_synced(tid)
    fields = validate(payload)

    def fn(records: list[dict]) -> dict:
        rec = _find(records, tid)
        if rec["updated_at"] != expected_updated_at:
            raise TemplateConflict(dict(rec))
        _check_library_fields(fields, rec)
        rec.update(fields)
        rec["updated_at"] = _bumped(rec["updated_at"])
        return dict(rec)

    return _mutate(fn)  # type: ignore[return-value]


def delete_template(
    tid: str, expected_updated_at: float, *, before: Callable[[], None] | None = None
) -> None:
    """Delete one template at the ``updated_at`` the caller read. ``before`` (HQ's Undo of a
    setup, #2792) runs under the library's lock once the template is found at that revision and
    before it is removed: an edit can't land in between, and if ``before`` raises nothing here
    changes."""
    _not_synced(tid)

    def fn(records: list[dict]) -> None:
        rec = _find(records, tid)
        if rec["updated_at"] != expected_updated_at:
            raise TemplateConflict(dict(rec))
        if before is not None:
            before()
        records.remove(rec)
        return None

    _mutate(fn)


# ---- mirrors of a peer's templates (#2128 P4b) -----------------------------------------------


def synced_mirror(tid: str) -> bool:
    """Whether ``tid`` is a mirror another instance keeps in sync right now. Only an id in the
    reserved shape is looked up; a federation store that can't be read counts as synced (a local
    write is refused, never let through on a guess)."""
    if not library_ids.is_mirror_shape(tid):
        return False
    from .federation import store as fed_store

    try:
        return fed_store.Store().is_synced_mirror("template", tid)
    except Exception:  # noqa: BLE001 — unreadable: refuse the local write
        return True


def _not_synced(tid: str) -> None:
    if synced_mirror(tid):
        raise TemplateMirrored(
            said(
                "another instance keeps this template in sync; it changes only when its owner"
                " changes it (make a local copy to edit it)",
                "errorsLibrary.templates.anotherInstanceKeepsTemplate",
            )
        )


def _content(rec: dict) -> str:
    from .sharebundle import template_kinds

    return template_kinds.record_digest(rec)


def replace_mirror(tid: str, expect: str, payload: object) -> dict:
    """The federation mirror-apply path's write of a mirrored template (#2128 P4b): its editable
    fields replaced, only while it still holds ``expect`` (its content digest, images by bytes:
    compare-and-swap under the library's lock). New images are new uploads the caller wrote; the
    uploads it used before stay where they are (this store never removes an upload), so a
    rollback restores the previous fields, paths included."""
    if not isinstance(tid, str) or not library_ids.is_mirror_shape(tid):
        raise TemplateError(
            said(
                "only a mirrored template is replaced in place",
                "errorsLibrary.templates.mirroredTemplateReplacedPlace",
            )
        )
    fields = validate(payload)

    def fn(records: list[dict]) -> dict:
        rec = _find(records, tid)
        if _content(rec) != expect:
            raise TemplateConflict(dict(rec))
        _check_library_fields(fields, rec)
        rec.update(fields)
        rec["updated_at"] = _bumped(rec["updated_at"])
        return dict(rec)

    return _mutate(fn)  # type: ignore[return-value]


def remove_mirror(tid: str, expect: str) -> bool:
    """Take out a mirrored template a failed apply had just created (it still holds ``expect``):
    the apply journal's rollback. False when it is already gone; its uploads stay."""
    if not isinstance(tid, str) or not library_ids.is_mirror_shape(tid):
        raise TemplateError(
            said(
                "only a mirrored template is removed this way",
                "errorsLibrary.templates.mirroredTemplateRemovedWay",
            )
        )

    def fn(records: list[dict]) -> dict:
        rec = next((r for r in records if r["id"] == tid), None)
        if rec is None:
            return {"removed": False}
        if _content(rec) != expect:
            raise TemplateConflict(dict(rec))
        records.remove(rec)
        return {"removed": True}

    return bool(_mutate(fn)["removed"])  # type: ignore[index]


def mark_used(tid: str) -> dict:
    """Bump the usage counters. ``updated_at`` is left alone: a send is not an edit."""

    def fn(records: list[dict]) -> dict:
        found = _find(records, tid)
        rec = dict(found)
        records[records.index(found)] = rec
        # Saturate at the accepted maximum rather than write a count the next read refuses
        # (Hermes on #906: 2**53 + 1 made the whole template unreadable).
        rec["used_count"] = min(rec["used_count"] + 1, int(NUMBER_MAX))
        rec["last_used_at"] = time.time()
        return parsed_file.copied(rec)

    return _mutate(fn, replaces=True)  # type: ignore[return-value]


__all__ = [
    "BODY_MAX",
    "DEFAULT_MAX",
    "DESCRIPTION_MAX",
    "EDITABLE_KEYS",
    "FIELDS_MAX",
    "IMAGES_MAX",
    "IMAGE_SUFFIXES",
    "LABEL_MAX",
    "LIMITS",
    "NAME_MAX",
    "TAGS_MAX",
    "NUMBER_MAX",
    "NUMBER_MAX_INT",
    "TemplateConflict",
    "TemplateIdTaken",
    "TemplateError",
    "TemplateInventoryIncomplete",
    "TemplateMirrored",
    "TemplateNotFound",
    "TemplateStoreUnsupported",
    "create_template",
    "FIELD_KINDS",
    "FIELD_SOURCES",
    "delete_template",
    "get_template",
    "has_secret",
    "library_references",
    "library_references_checked",
    "library_usage",
    "list_templates",
    "mark_used",
    "parse_fence",
    "store_path",
    "update_template",
    "validate",
]
