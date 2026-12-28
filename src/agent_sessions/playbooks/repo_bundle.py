"""A playbook committed in a repository: find it, and add it to the Library (#2519 P2).

A deployed project never contains its bundle (deployment state is BattleLab's own), so "this
repository carries a playbook" means a BUNDLE DIRECTORY committed in it: a folder holding
`playbook.toml` whose name is the playbook's id. The recommended place is
`.battlelab/playbooks/<id>/`; any folder is accepted. The repository root cannot be one (a bundle
root holds six names only, and nothing in it may be named `.git`).

**Both calls read COMMITTED bytes, never the worktree.** Discovery resolves `HEAD` to a commit
once and reads that commit's trees and blobs from the object store; import reads the blobs of
exactly the tree id discovery reported, and refuses when the folder at that commit is not that
tree. So what was listed is what is imported: no symlink in the folder, no ignored file and no
edit made after the clone can change it. A tree entry that is not a regular file (a symlink, a
submodule) makes its bundle invalid rather than being followed.

**Bounded as a whole.** One call spends at most `BUDGET_S` seconds and `TOTAL_BYTES` bytes,
counted across the tree listings and every blob read (each git process gets what is left of the
time), and looks at no more than `MAX_CANDIDATES` folders no deeper than `MAX_DEPTH`. What it
could not look at is reported as not examined, never as absent. A bundle is checked against the
bundle limits from the sizes git reports BEFORE any of its bytes are read.

Repository content is untrusted: it is parsed by the one bundle validator (`store`, `loader`) and
nothing in it runs. An imported playbook has the standing of one created through
`POST /api/playbooks`; it is bound to nothing until the operator's reviewed bind.

Every git call is a literal argv through `gitwrite.run_git_bytes`; no shell, ever.
"""

from __future__ import annotations

import base64
import os
import re
import time
from dataclasses import dataclass, field

from .. import gitpanel, gitwrite
from ..error_text import said
from ..files import FsError
from . import destination, loader, schema, store
from .repo_git import git_errors, only

MAX_CANDIDATES = 20
MAX_DEPTH = 6
TOTAL_BYTES = 16 * 1024 * 1024
BUDGET_S = 10.0
RECOMMENDED = ".battlelab/playbooks"
#: One `cat-file --batch` answer must fit the runner's stdout cap with room for its headers.
_BATCH_BYTES = 768 * 1024
_BATCH_OBJECTS = 400
#: A listing at or past this was cut off by the runner's cap (`gitwrite._MAX_STDOUT`).
_LISTING_CAP = gitwrite._MAX_STDOUT
_OID = re.compile(r"\A(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
#: A folder path this module will name on a git command line: plain segments only, so it can
#: never be read as an option or as revision syntax.
_SEGMENT = re.compile(r"\A[A-Za-z0-9_.][A-Za-z0-9._-]{0,99}\Z")
#: `GIT_ALLOW_PROTOCOL` naming no transport git has: every one is refused.
_NO_TRANSPORT = "none"
_REGULAR = (b"100644", b"100755")


class _Spent(Exception):
    """The call's time or byte budget ran out."""


@dataclass
class _Budget:
    deadline: float = field(default_factory=lambda: time.monotonic() + BUDGET_S)
    bytes_left: int = field(default_factory=lambda: TOTAL_BYTES)

    def timeout(self) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise _Spent
        return min(left, gitwrite.LOCAL_TIMEOUT_S)

    def take(self, n: int) -> None:
        if n > self.bytes_left:
            raise _Spent
        self.bytes_left -= n


@dataclass(frozen=True)
class _Entry:
    mode: bytes
    kind: bytes
    oid: str
    size: int  # -1 for a tree or a submodule
    path: str


def _folder(raw: object) -> str:
    if not isinstance(raw, str) or not os.path.isabs(raw) or "\x00" in raw:
        raise store.StoreError(
            said("path must be an absolute folder", "errorsPlaybooks.repoBundle.pathAbsoluteFolder")
        )
    real = os.path.realpath(raw)
    if real != os.path.normpath(raw):
        raise store.StoreError(
            said(
                "path may not pass through a symbolic link",
                "errorsPlaybooks.repoBundle.pathMayPassThrough",
            ),
            status=409,
        )
    with git_errors():
        destination._scope(real)
    if not os.path.isdir(real):
        raise store.StoreError(
            said("path is not a folder", "errorsPlaybooks.repoBundle.pathFolder"), status=409
        )
    return real


def _repo(path: str) -> gitwrite.Repo:
    with git_errors():
        repo = gitwrite.resolve_repo(path)
    if os.path.realpath(repo.toplevel) != path:
        raise store.Conflict(
            said(
                "that folder is not the top of a git repository",
                "errorsPlaybooks.repoBundle.folderTopGitRepository",
            )
        )
    return repo


def _git(repo: gitwrite.Repo, args: list[str], budget: _Budget, stdin: bytes | None = None):
    try:
        out = gitwrite.run_git_bytes(
            repo,
            args,
            timeout=budget.timeout(),
            stdin=stdin,
            # The object store as it is, and nothing else: a replace ref cannot stand in for an
            # object under its id, and a partial clone cannot fetch a missing one (no transport
            # is allowed, so git fails instead of going to the network).
            extra_config=["--no-replace-objects"],
            allow_protocol=_NO_TRANSPORT,
        )
    except (gitpanel.GitError, FsError) as e:
        if getattr(e, "status", None) == 504:
            raise _Spent from None
        raise
    budget.take(len(out))
    return out


def _exits(repo: gitwrite.Repo, args: list[str], budget: _Budget) -> bytes | None:
    """git's output, or None when git ran and exited non-zero."""
    try:
        return _git(repo, args, budget)
    except gitwrite.GitExitError:
        return None


_UNREADABLE = "HEAD of that repository cannot be read; nothing was looked at"


def _head_commit(repo: gitwrite.Repo, budget: _Budget) -> str | None:
    """HEAD's commit, or None on an unborn branch (nothing is committed). A HEAD that names a
    missing or non-commit object is an error: it is not "no playbook"."""
    out = _exits(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], budget)
    if out is not None:
        oid = out.decode("ascii", "replace").strip()
        if _OID.fullmatch(oid):
            return oid
        raise store.Conflict(said(_UNREADABLE, "errorsPlaybooks.repoBundle.headUnreadable"))
    ref = _exits(repo, ["symbolic-ref", "--quiet", "HEAD"], budget)
    name = (ref or b"").decode("utf-8", "replace").strip()
    if name.startswith("refs/heads/") and (
        _exits(repo, ["show-ref", "--verify", "--quiet", name], budget) is None
    ):
        return None
    raise store.Conflict(said(_UNREADABLE, "errorsPlaybooks.repoBundle.headUnreadable"))


def _listing(
    repo: gitwrite.Repo, treeish: str, budget: _Budget, *, prefix: str | None = None
) -> tuple[list[_Entry], bool]:
    """`(entries, complete)` of `git ls-tree -r -t -l -z`. A listing cut off by the runner's cap
    is returned up to its last whole record, with `complete` False."""
    args = ["ls-tree", "-r", "-t", "-l", "-z", treeish]
    if prefix is not None:
        args += ["--", prefix]
    raw = _git(repo, args, budget)
    complete = len(raw) < _LISTING_CAP
    records = raw.split(b"\0")
    if not complete:
        records = records[:-1]
    out: list[_Entry] = []
    for rec in records:
        if not rec:
            continue
        meta, tab, name = rec.partition(b"\t")
        parts = meta.split()
        if not tab or len(parts) != 4:
            continue
        try:
            path = name.decode("utf-8")
        except UnicodeDecodeError:
            path = name.decode("utf-8", "replace")
        size = int(parts[3]) if parts[3].isdigit() else -1
        out.append(_Entry(parts[0], parts[1], parts[2].decode("ascii", "replace"), size, path))
    return out, complete


def _plain_dir(path: str) -> bool:
    segs = path.split("/")
    return 0 < len(segs) <= MAX_DEPTH and all(
        _SEGMENT.fullmatch(s) and s not in (".", "..") for s in segs
    )


def _candidates(entries: list[_Entry]) -> tuple[dict[str, str], int]:
    """`({folder: tree id}, skipped)` for every folder that holds a `playbook.toml` blob.
    `skipped` counts such folders that are not looked at: too deep, or a name outside the plain
    segment rule. They are counted, never silently dropped."""
    trees = {e.path: e.oid for e in entries if e.kind == b"tree"}
    out: dict[str, str] = {}
    skipped = 0
    for e in entries:
        folder, slash, leaf = e.path.rpartition("/")
        if leaf != schema.MANIFEST_NAME or not slash or e.kind != b"blob":
            continue
        if _plain_dir(folder) and folder in trees and _OID.fullmatch(trees[folder]):
            out[folder] = trees[folder]
        else:
            skipped += 1
    return out, skipped


def _order(folder: str) -> tuple[int, int, str]:
    return (0 if folder.startswith(RECOMMENDED + "/") else 1, folder.count("/"), folder)


def _blobs(repo: gitwrite.Repo, wanted: list[_Entry], budget: _Budget) -> dict[str, bytes]:
    """Every blob's bytes by path, through `cat-file --batch`, each answer checked against the
    object id and size it was asked for."""
    out: dict[str, bytes] = {}
    batch: list[_Entry] = []
    size = 0

    def flush() -> None:
        nonlocal batch, size
        if not batch:
            return
        raw = _git(
            repo,
            ["cat-file", "--batch"],
            budget,
            stdin="".join(f"{e.oid}\n" for e in batch).encode(),
        )
        at = 0
        for e in batch:
            end = raw.find(b"\n", at)
            header = raw[at:end].split() if end != -1 else []
            if len(header) != 3 or header[0] != e.oid.encode() or header[1] != b"blob":
                raise store.Conflict(
                    said(
                        "the repository's objects could not be read back",
                        "errorsPlaybooks.repoBundle.repositoryObjectsCouldRead",
                    )
                )
            n = int(header[2])
            data = raw[end + 1 : end + 1 + n]
            if n != e.size or len(data) != n:
                raise store.Conflict(
                    said(
                        "the repository's objects could not be read back",
                        "errorsPlaybooks.repoBundle.repositoryObjectsCouldRead",
                    )
                )
            out[e.path] = data
            at = end + 1 + n + 1
        batch, size = [], 0

    for e in wanted:
        if batch and (size + e.size > _BATCH_BYTES or len(batch) >= _BATCH_OBJECTS):
            flush()
        batch.append(e)
        size += e.size
    flush()
    return out


def _read_bundle(repo: gitwrite.Repo, tree: str, budget: _Budget) -> dict[str, bytes]:
    """The bundle at tree `tree` as `{relative path: bytes}`, or `StoreError` saying why it is
    not one. The bundle limits are enforced from git's own sizes before a byte is read."""
    entries, complete = _listing(repo, tree, budget)
    files = [e for e in entries if e.kind != b"tree"]
    if not complete or len(entries) > schema.MAX_TREE_ENTRIES:
        raise store.StoreError(
            said(
                f"a bundle has at most {schema.MAX_TREE_ENTRIES} entries",
                "errorsPlaybooks.common.bundleMostEntries",
                maxTreeEntries=str(schema.MAX_TREE_ENTRIES),
            )
        )
    if len({e.path for e in entries}) != len(entries):
        # A crafted tree, or two names that are not UTF-8 and decode alike: never "last one wins".
        raise store.StoreError(
            said(
                "the bundle lists the same path twice",
                "errorsPlaybooks.repoBundle.bundleListsSamePath",
            )
        )
    for e in files:
        if e.kind != b"blob" or e.mode not in _REGULAR:
            raise store.StoreError(
                said(
                    f"{e.path} is {'a submodule' if e.kind == b'commit' else 'a symbolic link'}; "
                    "a bundle holds regular files only",
                    "errorsPlaybooks.repoBundle.bundleHoldsRegularFiles",
                    path=str(e.path),
                    what=("submodule" if e.kind == b"commit" else "link"),
                )
            )
        if e.size < 0 or not _OID.fullmatch(e.oid):
            raise store.StoreError(
                said(
                    f"{e.path} could not be read from the repository",
                    "errorsPlaybooks.repoBundle.couldReadRepository",
                    path=str(e.path),
                ),
                status=409,
            )
        if e.size > schema.MAX_FILE_BYTES:
            raise store.StoreError(
                said(
                    f"{e.path} is larger than {schema.MAX_FILE_BYTES} bytes",
                    "errorsPlaybooks.repoBundle.largerBytes",
                    path=str(e.path),
                    maxFileBytes=str(schema.MAX_FILE_BYTES),
                )
            )
        if e.size > _LISTING_CAP - 4096:
            # One object's answer has to fit the runner's output cap with its header.
            raise store.StoreError(
                said(
                    f"{e.path} is too large to import from a repository",
                    "errorsPlaybooks.repoBundle.tooLargeImportRepository",
                    path=str(e.path),
                )
            )
    total = sum(e.size for e in files)
    if total > schema.MAX_TOTAL_BYTES:
        raise store.StoreError(
            said(
                f"the bundle is larger than {schema.MAX_TOTAL_BYTES} bytes",
                "errorsPlaybooks.common.bundleLargerBytes",
                maxTotalBytes=str(schema.MAX_TOTAL_BYTES),
            )
        )
    return _blobs(repo, files, budget)


def _as_files(blobs: dict[str, bytes]) -> dict[str, object]:
    return {p: {"base64": base64.b64encode(b).decode("ascii")} for p, b in blobs.items()}


def _examine(
    repo: gitwrite.Repo, folder: str, tree: str, budget: _Budget, library: dict
) -> tuple[dict, dict[str, object]]:
    """One candidate's report, and its files when it is valid. Raises `_Spent` when the budget
    ran out before it was judged."""
    out: dict = {"dir": folder, "tree": tree, "examined": True, "valid": False}
    files: dict[str, object] = {}
    try:
        files = _as_files(_read_bundle(repo, tree, budget))
        snapshot = store.tree_from_files(files)
        pid = store._identity_id(snapshot)
        if pid != folder.rpartition("/")[2]:
            raise store.StoreError(
                said(
                    f"the folder is named {folder.rpartition('/')[2]} but the playbook's id is "
                    f"{pid}; "
                    "a bundle's folder carries its id",
                    "errorsPlaybooks.repoBundle.folderNamedButPlaybook",
                    folder=str(folder.rpartition("/")[2]),
                    pid=str(pid),
                )
            )
        pb = store._validate(snapshot, pid)
    except store.StoreError as e:
        return {**out, "problem": e.detail, "status": e.status}, {}
    except gitwrite.GitExitError:
        # git could not read this folder's objects (missing, corrupt, or not fetched by a partial
        # clone). That is this candidate's problem, not every candidate's.
        problem = "its files could not be read from the repository's objects"
        return {**out, "problem": problem, "status": 409}, {}
    card = loader.card(pb)
    known = library.get(pid)
    revision = snapshot.digest()
    out.update(
        valid=True,
        id=pid,
        name=card["name"],
        version=card["version"],
        summary=card["summary"],
        flows=len(card["flows"]),
        files=len(files),
        inputs_required=sum(1 for v in pb["variables"] if v["required"] and v["default"] is None),
        revision=revision,
        library="absent"
        if known is None
        else "same"
        if known["revision"] == revision
        else "different",
    )
    if known is not None and out["library"] == "different":
        out["library_version"] = known.get("version")
    return out, files


def _library() -> dict[str, dict]:
    return {c["id"]: c for c in store.list_playbooks()["playbooks"]}


def discover(body: object) -> dict:
    """`{path}` → the bundles committed at `HEAD` of the repository at `path`.

    `{commit, partial, candidates, more}`: each candidate is `{dir, tree, examined, valid, …}`,
    with `problem` for an invalid one and `id, name, version, summary, flows, files,
    inputs_required, revision, library` for a valid one (`library`: `absent`, `same` or
    `different`, then with `library_version`). `partial` says the repository was too large (or
    too slow) to list in full, so a bundle outside the recommended place may have been missed;
    `more` counts folders past `MAX_CANDIDATES`; `skipped` counts folders holding a
    `playbook.toml` that are not looked at (deeper than `MAX_DEPTH`, or an unusual folder name).
    A candidate the budget did not reach has `examined` False.
    """
    body = only(
        body,
        {"path"},
        {"path"},
        said("a playbook search", "errorsPlaybooks.request.playbookSearch"),
    )
    repo = _repo(_folder(body["path"]))
    budget = _Budget()
    empty = {"commit": None, "partial": False, "candidates": [], "more": 0, "skipped": 0}
    with git_errors():
        try:
            commit = _head_commit(repo, budget)
            if commit is None:
                return empty
            # The recommended place first, by itself: found whatever the repository's size.
            found, _ = _listing(repo, commit, budget, prefix=RECOMMENDED)
        except _Spent:
            raise store.Busy(
                said(
                    "looking for a playbook took too long; nothing was imported",
                    "errorsPlaybooks.repoBundle.lookingPlaybookTookToo",
                )
            ) from None
        try:
            everything, complete = _listing(repo, commit, budget)
        except _Spent:
            # The whole tree did not list in time. What the recommended place holds still stands.
            everything, complete = [], False
        elsewhere, skipped = _candidates(everything)
        recommended, skipped_there = _candidates(found)
        if not everything:
            skipped = skipped_there
        candidates = {**elsewhere, **recommended}
        ordered = sorted(candidates, key=_order)
        library = _library()
        reports: list[dict] = []
        spent = False
        for folder in ordered[:MAX_CANDIDATES]:
            report = {"dir": folder, "tree": candidates[folder], "examined": False, "valid": False}
            if not spent:
                try:
                    report, _ = _examine(repo, folder, candidates[folder], budget, library)
                except _Spent:
                    spent = True
            report.pop("status", None)
            reports.append(report)
    return {
        "commit": commit,
        "partial": not complete,
        "candidates": reports,
        "more": max(0, len(ordered) - MAX_CANDIDATES),
        "skipped": skipped,
    }


def _oid(raw: object, what: str) -> str:
    if not isinstance(raw, str) or not _OID.fullmatch(raw):
        raise store.StoreError(
            said(
                f"{what} must be a git object id",
                "errorsPlaybooks.repoBundle.gitObjectId",
                what=what,
            )
        )
    return raw


def import_folder(body: object) -> dict:
    """`{path, commit, dir, tree}` → the bundle at `dir` of `commit`, added to the Library.

    Reads the blobs of exactly `tree` and refuses (409) when `dir` at `commit` is not `tree`.
    A playbook with the same content already in the Library is returned as it is and nothing is
    written (`imported` False). The same id with other content is refused (409) with both
    versions named: nothing is overwritten, and no id is rewritten.
    """
    body = only(
        body,
        {"path", "commit", "dir", "tree"},
        {"path", "commit", "dir", "tree"},
        said("an import", "errorsPlaybooks.request.import"),
    )
    repo = _repo(_folder(body["path"]))
    commit, tree = _oid(body["commit"], "commit"), _oid(body["tree"], "tree")
    folder = body["dir"]
    if not isinstance(folder, str) or not _plain_dir(folder):
        raise store.StoreError(
            said(
                "dir must be a folder inside the repository",
                "errorsPlaybooks.repoBundle.dirFolderInsideRepository",
            )
        )
    budget = _Budget()
    with git_errors():
        try:
            if (
                _exits(repo, ["rev-parse", "--verify", "--quiet", f"{commit}^{{commit}}"], budget)
                is None
            ):
                raise store.Conflict(
                    said(
                        "that commit is not in the repository; look again",
                        "errorsPlaybooks.repoBundle.commitRepositoryLookAgain",
                    )
                )
            at = _exits(repo, ["rev-parse", "--verify", "--quiet", f"{commit}:{folder}"], budget)
            if (at or b"").decode("ascii", "replace").strip() != tree:
                raise store.Conflict(
                    said(
                        "that folder is not what was found there; look for the playbook again",
                        "errorsPlaybooks.repoBundle.folderWhatFoundThere",
                    )
                )
            report, files = _examine(repo, folder, tree, budget, _library())
        except _Spent:
            raise store.Busy(
                said(
                    "reading the playbook took too long; nothing was imported",
                    "errorsPlaybooks.repoBundle.readingPlaybookTookToo",
                )
            ) from None
        if not report["valid"]:
            raise store.StoreError(report["problem"], status=report.get("status", 422))
        if report["library"] == "same":
            return {"id": report["id"], "revision": report["revision"], "imported": False}
        if report["library"] == "different":
            raise store.Conflict(
                said(
                    f"your Library already has a playbook {report['id']} with other content "
                    f"(version {report.get('library_version')}); the repository has version "
                    f"{report['version']}. Nothing was imported or replaced.",
                    "errorsPlaybooks.repoBundle.yourLibraryAlreadyPlaybook",
                    id=str(report["id"]),
                    value=str(report.get("library_version")),
                    version=str(report["version"]),
                ),
                id=report["id"],
                library_version=report.get("library_version"),
                found_version=report["version"],
            )
    created = store.create_playbook(files)
    if created["revision"] != report["revision"]:  # the same bytes, validated twice
        raise store.Conflict(
            said(
                "the imported playbook is not the one that was examined",
                "errorsPlaybooks.repoBundle.importedPlaybookOneExamined",
            )
        )
    out = {"id": created["id"], "revision": created["revision"], "imported": True}
    # Published but not flushed is the store's own outcome, not ours to drop: the Library entry
    # exists, and the caller has to be able to say it may not survive a crash.
    for key in ("durable", "durable_reason"):
        if key in created:
            out[key] = created[key]
    return out
