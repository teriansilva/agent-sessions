"""Bounded UTF-8 skill trees; shared revision framing, descriptor-relative node checks."""

from __future__ import annotations

import os
import stat

from .. import parsed_file
from ..error_text import said
from ..playbooks.tree import Tree
from . import contract

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def tree(files: dict) -> Tree:
    if not isinstance(files, dict) or not 1 <= len(files) <= contract.MAX_FILES:
        raise contract.GalleryError(
            said(
                "Expected between 1 and 64 skill files.",
                "errorsGallery.files.expectedBetweenSkillFiles",
            )
        )
    # Use the shared contract for every path, text, size and collision check.
    contract.content(
        dict(
            format=1,
            kind="skill",
            id="local-skill",
            version="1.0.0",
            title="Local skill",
            author="Local",
            publisher="Local",
            summary="Editable local skill",
            source="https://battlelab.superstatus.io",
            requirements=[],
            files=files,
        )
    )
    directories = set()
    for path in files:
        parts = path.split("/")
        directories.update("/".join(parts[:n]) for n in range(1, len(parts)))
    return Tree({name: value.encode("utf-8") for name, value in files.items()}, directories)


def read(fd: int) -> Tree:
    files, directories, count, total = {}, set(), 0, 0

    def walk(parent, prefix="", depth=0):
        nonlocal count, total
        if depth > 8:
            raise contract.GalleryError(
                said(
                    "Skill directories exceed the depth limit.",
                    "errorsGallery.files.skillDirectoriesExceedDepth",
                )
            )
        for name in os.listdir(parent):
            count += 1
            if count > 512:
                raise contract.GalleryError(
                    said(
                        "Skill tree exceeds its entry limit.",
                        "errorsGallery.files.skillTreeExceedsEntry",
                    )
                )
            path = prefix + name
            contract.path(path)
            st = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode):
                directories.add(path)
                child = os.open(name, DIR, dir_fd=parent)
                try:
                    walk(child, path + "/", depth + 1)
                finally:
                    os.close(child)
            elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
                child = os.open(
                    name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent
                )
                try:
                    opened = os.fstat(child)
                    if not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1:
                        raise contract.GalleryError(
                            said(
                                "Skill file changed its node type.",
                                "errorsGallery.files.skillFileChangedNode",
                            )
                        )
                    with os.fdopen(child, "rb", closefd=False) as stream:
                        raw = stream.read(contract.MAX_FILE_BYTES + 1)
                finally:
                    os.close(child)
                total += len(raw)
                if len(raw) > contract.MAX_FILE_BYTES or total > contract.MAX_CONTENT_BYTES:
                    raise contract.GalleryError(
                        said(
                            "Skill exceeds its content limit.",
                            "errorsGallery.files.skillExceedsContentLimit",
                        )
                    )
                files[path] = raw
            else:
                raise contract.GalleryError(
                    said(
                        "Skill trees contain regular text files and directories only.",
                        "errorsGallery.files.skillTreesContainRegular",
                    )
                )

    walk(fd)
    result = Tree(files, directories)
    # The digest stands for every path and byte, so an unchanged skill is checked once (#3008).
    parsed_file.once("skill", result.digest(), lambda: _checked(result))
    return result


def _checked(found: Tree) -> bool:
    result = tree({path: raw.decode("utf-8") for path, raw in found.files.items()})
    if result.dirs != found.dirs:
        raise contract.GalleryError(
            said(
                "Empty skill directories cannot be represented; remove them before saving.",
                "errorsGallery.files.emptySkillDirectoriesCannot",
            )
        )
    return True
