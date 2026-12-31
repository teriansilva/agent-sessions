"""App-owned inert skill copies: every write publishes a new name with NOREPLACE.

The one exception is a **mirror** of a skill another instance shares with this one (#2128): its
id is in the reserved shape (`federation.library_ids`), a local skill can never be created in
it, and only the federation's mirror-apply path writes there (`save(..., mirror=True)`,
`replace_mirror`, `remove_mirror`), compare-and-swapped against the revision it expects and
displacing, never dropping, the tree it replaces.
"""

from __future__ import annotations

import contextlib
import os
import secrets

from .. import error_text, renameat
from ..error_text import said
from ..federation import library_ids
from ..playbooks import store
from . import contract, files, origins, repo_origin, storage


@contextlib.contextmanager
def locked(*, exclusive):
    with storage.private.directory(storage.skills_root()) as fd, store._flock(fd, exclusive, 5):
        if exclusive:
            for name in os.listdir(fd):
                match = store.STAGING_RE.fullmatch(name)
                if match:
                    store._retain(fd, name, match.group(1))
        yield fd


#: What a list row carries of SKILL.md: its front matter, up to this much.
HEAD_MAX = 8 * 1024


def _head(raw: bytes) -> str:
    """The front matter of a SKILL.md (the name and what it is for), or ""."""
    text = raw.decode("utf-8")
    if not text.startswith("---"):
        return ""
    end = text.find("\n---", 3)
    return text[: end + 4 if end >= 0 else HEAD_MAX][:HEAD_MAX]


def _contents(tree, texts):
    if texts:
        return {"files": {k: v.decode("utf-8") for k, v in tree.files.items()}}
    main = tree.files.get("SKILL.md")
    return {
        "files": {} if main is None else {"SKILL.md": _head(main)},
        "sizes": {k: len(v) for k, v in tree.files.items()},
    }


def _read(root_fd, local_id, texts=True):
    store.skill_id(local_id)
    try:
        fd = os.open(local_id, files.DIR, dir_fd=root_fd)
    except FileNotFoundError:
        raise store.NotFound(
            said("Unknown local skill.", "errorsGallery.skills.unknownLocalSkill")
        ) from None
    try:
        tree = files.read(fd)
        try:
            origin = origins.read(fd, "skill", local_id)
            status = origins.view(origin)
        except (OSError, ValueError) as exc:
            status = {"state": "unavailable", "error": error_text.of(exc)}
        return {
            "id": local_id,
            "revision": tree.digest(),
            **_contents(tree, texts),
            "gallery_origin": status,
            # Display-only and unverified (#2145): where an HQ import says the bytes came from.
            # Never trust, never a refresh or update offer; a damaged record reads as None.
            "repo_origin": repo_origin.read(fd),
            "editable": True,
        }
    finally:
        os.close(fd)


def get(local_id):
    with locked(exclusive=False) as fd:
        return _read(fd, local_id)


def listing():
    """Every skill of the library. A row carries each file's size and only the front matter of its
    SKILL.md, so a library of thousands is one answer (#3008); `get` has the texts."""
    if not storage.skills_root().exists():
        return {"skills": []}
    with locked(exclusive=False) as fd, storage.one_pass():
        out = []
        names = sorted(n for n in os.listdir(fd) if not n.startswith("."))
        for name in names:
            try:
                out.append(_read(fd, name, texts=False))
            except (OSError, ValueError, store.StoreError) as exc:
                out.append({"id": name, "error": error_text.of(exc), "editable": False})
        return {"skills": out}


def _stage(fd, tree, local_id, pointer, repo=None):
    name = f".staging-{local_id}-{secrets.token_hex(8)}"
    os.mkdir(name, 0o700, dir_fd=fd)
    descriptors = {}
    try:
        descriptors[""] = os.open(name, files.DIR, dir_fd=fd)
        for directory in sorted(tree.dirs, key=lambda p: (p.count("/"), p)):
            parent, _, leaf = directory.rpartition("/")
            os.mkdir(leaf, 0o700, dir_fd=descriptors[parent])
            descriptors[directory] = os.open(leaf, files.DIR, dir_fd=descriptors[parent])
        for path, data in tree.files.items():
            parent, _, leaf = path.rpartition("/")
            child = os.open(
                leaf,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                0o600,
                dir_fd=descriptors[parent],
            )
            try:
                store._write_all(child, data)
                os.fsync(child)
            finally:
                os.close(child)
        for child in descriptors.values():
            os.fsync(child)
        origins.bind(descriptors[""], pointer)
        if repo is not None:
            # On the STAGING directory, so the one publishing rename carries bytes and source
            # together: a save that fails leaves neither (#2145).
            repo_origin.bind(descriptors[""], repo)
        if files.read(descriptors[""]).digest() != tree.digest():
            raise store.Conflict(
                said(
                    "Skill changed while staging.", "errorsGallery.skills.skillChangedWhileStaging"
                )
            )
        return name
    except BaseException:
        store._retain(fd, name, local_id)
        raise
    finally:
        for child in descriptors.values():
            os.close(child)


def save(local_id, contents, *, publication=None, repo=None, mirror=False):
    """Create a new skill only. Existing identities are never replaced. ``repo`` is an HQ
    import's display-only source (`repo_origin.check`), never combined with a gallery origin.
    An id in the reserved mirror shape is refused unless ``mirror`` (the federation's
    mirror-apply path, #2128) asks for it."""
    store.skill_id(local_id)
    if library_ids.is_mirror_shape(local_id) != bool(mirror):
        raise store.Conflict(
            said(
                "That skill ID is reserved for skills another instance shares with this one.",
                "errorsGallery.skills.skillIdReservedSkills",
            )
            if not mirror
            else said(
                "A mirrored skill takes a reserved ID.",
                "errorsGallery.skills.mirroredSkillTakesReserved",
            )
        )
    if mirror and (publication is not None or repo is not None):
        raise contract.GalleryError(
            said(
                "A mirrored skill has no gallery or repository source.",
                "errorsGallery.skills.mirroredSkillGalleryRepository",
            )
        )
    tree = files.tree(contents)
    if repo is not None:
        if publication is not None:
            raise contract.GalleryError(
                said(
                    "A skill has one source: the gallery or a repository.",
                    "errorsGallery.skills.skillOneSourceGallery",
                )
            )
        repo = repo_origin.check(repo)
    with locked(exclusive=True) as fd:
        if store._exists_locally(fd, local_id):
            raise store.Conflict(
                said(
                    "That local skill ID already exists.",
                    "errorsGallery.skills.localSkillIdAlready",
                )
            )
        pointer = publication.origin if publication else None
        staging = _stage(fd, tree, local_id, pointer, repo)
        if publication:
            publication.prepare(fd, staging, local_id, tree)
        not_durable = store._publish_new(fd, staging, local_id)
        try:
            result = _read(fd, local_id)
            origin = result["gallery_origin"]
            valid = (
                result["revision"] == tree.digest()
                and result["repo_origin"] == repo
                and (
                    origin is None
                    and pointer is None
                    or origin is not None
                    and origin["state"] == "verified"
                    and origin["pointer"] == pointer
                )
            )
        except (OSError, ValueError, store.StoreError):
            valid = False
        if not valid:
            store._publication_conflict(fd, local_id)
        if not_durable:
            result.update(durable=False, durable_reason=not_durable)
        return result


def _digest_of(fd, name):
    """The revision of the skill tree at ``name`` under the root, or None when unreadable."""
    try:
        dfd = os.open(name, files.DIR, dir_fd=fd)
    except OSError:
        return None
    try:
        return files.read(dfd).digest()
    except (OSError, ValueError, contract.GalleryError):
        return None
    finally:
        os.close(dfd)


def replace_mirror(local_id, expect, contents):
    """Replace the tree of the mirrored skill ``local_id`` (#2128), only while it still holds
    ``expect`` (compare-and-swap under the library's exclusive lock). Called from the
    federation's mirror-apply path only, for ids in the mirror map. The new tree is staged and
    exchanged in one ``RENAME_EXCHANGE``, so the id names either the old tree or the new one at
    every instant; the displaced tree is retained in the recovery area, never dropped."""
    store.skill_id(local_id)
    if not library_ids.is_mirror_shape(local_id):
        raise store.Conflict(
            said(
                "Only a mirrored skill is replaced in place.",
                "errorsGallery.skills.mirroredSkillReplacedPlace",
            )
        )
    return _replace_in_place(local_id, expect, contents, "mirrored skill")


def replace_shared(local_id, expect, contents):
    """Replace the tree of THIS instance's skill ``local_id`` in place, only while it still holds
    ``expect``: the owner accepting a peer's proposed change to a skill it shares at ``edit``
    (#2128 P3). The one in-place write a local skill has; called only from the federation's
    accept-proposal path. Same compare-and-swap, exchange and retention as
    :func:`replace_mirror`. A mirror is never written here (only the mirror-apply path does)."""
    store.skill_id(local_id)
    if library_ids.is_mirror_shape(local_id):
        raise store.Conflict(
            said(
                "A mirrored skill is changed by its owner, not here.",
                "errorsGallery.skills.mirroredSkillChangedOwner",
            )
        )
    return _replace_in_place(local_id, expect, contents, "shared skill")


def _replace_in_place(local_id, expect, contents, what):
    store.revision(expect)
    tree = files.tree(contents)
    with locked(exclusive=True) as fd:
        try:
            current = _read(fd, local_id)
        except store.NotFound:
            raise store.Conflict(
                said(
                    f"The {what} is gone.", "errorsGallery.skills.gone", what=what.replace(" ", "_")
                )
            ) from None
        if current["revision"] != expect:
            raise store.Conflict(
                said(
                    f"The {what} changed since this change was based on it.",
                    "errorsGallery.skills.changedSinceChangeBased",
                    what=what.replace(" ", "_"),
                )
            )
        if tree.digest() == expect:
            return current
        staging = _stage(fd, tree, local_id, None)
        try:
            renameat.renameat2(fd, staging, fd, local_id, renameat.RENAME_EXCHANGE)
        except OSError as e:
            store._retain(fd, staging, local_id)
            raise store.StoreError(
                said(
                    f"this filesystem cannot replace a skill safely ({e.strerror})",
                    "errorsGallery.skills.filesystemCannotReplaceSkill",
                    strerror=str(e.strerror),
                ),
                status=503,
            ) from None
        store._fsync_after(fd)
        # DISPLACE, NEVER DROP: what the exchange displaced must be the revision checked.
        if _digest_of(fd, staging) != expect:
            store._put_back(fd, staging, local_id, exchange=True, staged=tree.digest())
        store._retain(fd, staging, local_id)
        result = _read(fd, local_id)
        if result["revision"] != tree.digest():
            store._publication_conflict(fd, local_id)
        return result


def remove_mirror(local_id, expect):
    """Take the mirrored skill ``local_id`` out of the library, only while it holds ``expect``:
    the apply journal's rollback of a mirror the failed apply had created (#2128). The tree is
    moved into the recovery area, never deleted."""
    store.skill_id(local_id)
    if not library_ids.is_mirror_shape(local_id):
        raise store.Conflict(
            said(
                "Only a mirrored skill is removed this way.",
                "errorsGallery.skills.mirroredSkillRemovedWay",
            )
        )
    store.revision(expect)
    with locked(exclusive=True) as fd:
        try:
            current = _read(fd, local_id)
        except store.NotFound:
            return False
        if current["revision"] != expect:
            raise store.Conflict(
                said(
                    "The mirrored skill changed; it was left in place.",
                    "errorsGallery.skills.mirroredSkillChangedLeft",
                )
            )
        if store._retain(fd, local_id, local_id) is None:
            raise store.StoreError(
                said(
                    "the mirrored skill could not be moved aside",
                    "errorsGallery.skills.mirroredSkillCouldMoved",
                ),
                status=503,
            )
        return True
