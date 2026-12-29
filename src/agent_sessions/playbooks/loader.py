"""Load playbook bundles from a bundled source, fail-soft per bundle (#1190).

`load_bundle` validates one bundle directory and raises `PlaybookFormatError`. `list_bundles` is
the listing every later surface reads: one card per entry of the source root, and **one bad
bundle disables only itself** — its card carries `ok: false` and the error, and every other bundle
is still listed. Nothing here writes, fetches, or executes; `requires_status` is a
`shutil.which` presence check by name and nothing more.
"""

from __future__ import annotations

import copy
import logging
import os
import shutil
from pathlib import Path

from .. import error_text
from ..error_text import said
from . import schema
from .errors import PlaybookFormatError
from .release_resources import FILES as RELEASE_FILES
from .tree import Tree, read_tree, read_tree_at
from .validate import is_note, validate_tree

log = logging.getLogger(__name__)

#: Read-only examples shipped with the release (#1376, #1200). An absent directory lists as no
#: playbooks; installed-package tests pin that release bundles are present and valid.
BUNDLED_ROOT = Path(__file__).resolve().parent / "bundled"
_INSTALLED_ROOT = BUNDLED_ROOT


def installed_files_at(dir_fd: int, name: str) -> dict[str, str] | None:
    """Release pins only for a descriptor naming this installed package's resource directory.

    A configured fixture/source path cannot opt in by calling itself bundled. The held source
    descriptor must name the installed resource directory, and the inventory lives in code,
    never in the bundle being read. No symlinks or other special nodes are admitted.
    """
    pinned = None
    try:
        installed = os.stat(_INSTALLED_ROOT, follow_symlinks=False)
        held = os.fstat(dir_fd)
        if (installed.st_dev, installed.st_ino) == (held.st_dev, held.st_ino):
            pinned = RELEASE_FILES.get(name)
    except FileNotFoundError:
        pass
    return pinned


def read_bundled_tree_at(dir_fd: int, name: str) -> Tree:
    """Read release-pinned cache links, or use the ordinary strict node policy."""
    return read_tree_at(dir_fd, name, installed_files=installed_files_at(dir_fd, name))


def load_bundle(path: str | os.PathLike) -> dict:
    """The normalized playbook at `path`, or `PlaybookFormatError`."""
    path = Path(path)
    if path.parent != BUNDLED_ROOT:
        return validate_named(read_tree(path), path.name)
    try:
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as e:
        raise PlaybookFormatError(
            "",
            said(
                f"bundle source cannot be opened ({e.strerror})",
                "errorsPlaybookFormat.loader.bundleSourceCannotOpened",
                strerror=str(e.strerror),
            ),
        ) from None
    try:
        return validate_named(read_bundled_tree_at(fd, path.name), path.name)
    finally:
        os.close(fd)


def validate_named(tree: Tree, name: str) -> dict:
    """Validate a snapshot that is (or will be) stored under the directory `name`: the bundle's
    `identity.id` must equal it."""
    pb = validate_tree(tree)
    if pb["identity"]["id"] != name:
        raise PlaybookFormatError(
            f"{schema.MANIFEST_NAME}: identity.id",
            said(
                f"{pb['identity']['id']!r} must equal the bundle's directory name {name!r}",
                "errorsPlaybookFormat.loader.equalBundleDirectoryName",
                id=repr(pb["identity"]["id"]),
                name=repr(name),
            ),
        )
    return pb


def card(pb: dict) -> dict:
    """What a gallery card shows for a valid playbook (#1096 §4): identity, the flow preview with
    each step's actor, and what the playbook ships and requires."""
    ident = pb["identity"]
    return {
        "id": ident["id"],
        "ok": True,
        "error": None,
        "name": ident["name"],
        "publisher": ident["publisher"],
        "version": ident["version"],
        "domain": ident["domain"],
        "summary": ident["summary"],
        "default_flow": pb["default_flow"],
        "flows": [
            {
                "id": f["id"],
                "title": f["title"],
                "steps": [
                    {
                        "id": s["id"],
                        "title": s["title"],
                        "actor": dict(s["actor"]),
                        "after": list(s["after"]),
                        "note": is_note(s),
                        # #1654: an agent step's role (skills + minimum grade); a format ≤4 step's
                        # is the read-only projection with its `legacy_hint`. Absent otherwise.
                        **({"role": copy.deepcopy(s["role"])} if s.get("role") is not None else {}),
                    }
                    for s in f["steps"]
                ],
            }
            for f in pb["flows"].values()
        ],
        "ships": {
            "materials": len(pb["materials"]),
            "runbooks": len(pb["runbooks"]),
            "templates": len(pb["templates"]),
            "variables": len(pb["variables"]),
        },
        "connections": [c["kind"] for c in pb["connections"]],
        "requires": {k: list(v) for k, v in pb["requires"].items()},
        "capabilities": sorted(k for k, v in pb["capabilities"].items() if v),
    }


def _error_card(name: str, error: str) -> dict:
    return {"id": name, "ok": False, "error": error}


def list_bundles(root: str | os.PathLike | None = None) -> list[dict]:
    """One card per bundle under `root` (default: `BUNDLED_ROOT`), valid or not, sorted by name."""
    base = Path(root) if root is not None else BUNDLED_ROOT
    try:
        fd = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return []
    except OSError as e:
        log.warning("playbook source %s cannot be read: %s", base, e.strerror)
        return []
    try:
        with os.scandir(fd) as it:
            names = sorted(e.name for e in it)
    finally:
        os.close(fd)
    cards: list[dict] = []
    if len(names) > schema.MAX_BUNDLES:
        # Never a silent drop: every entry past the bound gets a card saying why it was not read.
        log.warning("playbook source %s holds more than %d entries", base, schema.MAX_BUNDLES)
        overflow = names[schema.MAX_BUNDLES :]
        names = names[: schema.MAX_BUNDLES]
    else:
        overflow = []
    for name in names:
        try:
            cards.append(card(load_bundle(base / name)))
        except PlaybookFormatError as e:
            cards.append(_error_card(name, error_text.of(e)))
        except (OSError, RecursionError, ValueError) as e:  # never let one bundle take the rest
            cards.append(
                _error_card(
                    name,
                    said(
                        f"could not be read ({type(e).__name__})",
                        "errorsPlaybookFormat.loader.couldNotBeRead",
                        error=type(e).__name__,
                    ),
                )
            )
    for name in overflow:
        cards.append(
            _error_card(
                name,
                said(
                    f"not read: the source holds more than {schema.MAX_BUNDLES} entries",
                    "errorsPlaybookFormat.loader.sourceTooManyEntries",
                    maxBundles=schema.MAX_BUNDLES,
                ),
            )
        )
    return cards


def requires_status(pb: dict) -> dict:
    """Is each required binary present on PATH? A `shutil.which` lookup by name — nothing is run,
    fetched or installed (#1096 §1: a playbook is not an installer)."""
    return {
        "binaries": {name: shutil.which(name) is not None for name in pb["requires"]["binaries"]}
    }
