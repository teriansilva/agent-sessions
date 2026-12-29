"""The changelog an install reads (#2013 Phase 2): where it comes from, its cache, and ranges.

CI writes `changelog.json` to the `changelog` branch (`scripts/changelog/`). This module keeps a
local copy of it and answers "what changed between build A and build B".

* **Source.** An install that tracks the public code mirror reads the public changelog repo
  (`CHANGELOG_MIRROR`) and the `mirror` chain: CI cannot write the code mirror (#2409). Any other
  repo, Forgejo included, carries its own `changelog` branch and is read with the `forgejo`
  chain. A fork without that branch simply has no notes.
* **Refresh is bounded and best-effort.** One `git fetch --depth 1` of that branch into a fresh
  private bare repo, `FETCH_TIMEOUT_S`, the blob size checked before it is read, then the repo is
  removed. Nothing is ever checked out, so no filter, hook or attribute from the fetched content
  runs. An update check forces it; anything else gets at most one try per `REFRESH_EVERY_S`.
  Only a real install (`<home>/current`) fetches. Every failure keeps the last good copy and
  never raises.
* **Validation runs again on read.** The cache is parsed with `changelog_schema.parse_doc`
  every time it changes on disk; an invalid record is dropped whole, never partly shown.
* **Ranges come from the coverage map**, never from `seq` or commit time (see
  `docs/invariants/changelog.md`).
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from . import brand
from . import changelog_schema as cs

log = logging.getLogger(__name__)

CODE_MIRROR = "github.com/teriansilva/agent-sessions"
CHANGELOG_MIRROR = "https://github.com/teriansilva/agent-sessions-changelog.git"
BRANCH = "refs/heads/changelog"
FILE = "changelog.json"

FETCH_TIMEOUT_S = 5
REFRESH_EVERY_S = 10 * 60

_REF = re.compile(r"[0-9a-f]{7,40}")

_LOCK = threading.Lock()
_LAST_TRY: float | None = None
# (mtime_ns, size) of the cache file -> its parsed document, so a read doesn't re-parse 300 KB.
_PARSED: tuple[tuple[int, int], dict | None] | None = None


def _home() -> Path:
    return Path(
        os.environ.get("AGENT_SESSIONS_HOME") or "~/.local/share/agent-sessions"
    ).expanduser()


def cache_path() -> Path:
    return _home() / FILE


def _repo_url() -> str:
    from . import update  # the update check's own notion of the tracked repo

    return update._repo_url()


def source(repo_url: str) -> tuple[str, str]:
    """`(fetch url, chain)` for an install that tracks `repo_url`."""
    u = repo_url.strip().rstrip("/").removesuffix(".git").lower()
    for prefix in ("https://", "http://", "ssh://git@", "git@"):
        if u.startswith(prefix):
            u = u[len(prefix) :]
            break
    if u.replace("github.com:", "github.com/", 1) == CODE_MIRROR:
        return CHANGELOG_MIRROR, "mirror"
    return repo_url, "forgejo"


# Variables that would point git at some other repository, object store or config than the
# private one `_fetch` just made. SSH settings (GIT_SSH_COMMAND) pass through, as for the
# update check's `ls-remote`.
_GIT_LOCATION_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_COMMON_DIR",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
)


def _git_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in _GIT_LOCATION_VARS}
    env.update({"GIT_TERMINAL_PROMPT": "0", "GIT_ASKPASS": "", "SSH_ASKPASS": ""})
    return env


def _fetch(url: str, git: str) -> bytes | None:
    """The branch's `changelog.json`, or None. Never raises."""
    base = _home()
    try:
        base.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.mkdtemp(prefix=".changelog-fetch-", dir=base)
    except OSError:
        return None
    try:
        opts = ["-c", "core.hooksPath=/dev/null", "-C", tmp]
        run = {"capture_output": True, "env": _git_env(), "timeout": FETCH_TIMEOUT_S}
        if subprocess.run([git, "init", "-q", "--bare", tmp], **run).returncode != 0:  # noqa: S603
            return None
        r = subprocess.run(  # noqa: S603
            [git, *opts, "fetch", "-q", "--depth", "1", "--no-tags", url, f"{BRANCH}:{BRANCH}"],
            **run,
        )
        if r.returncode != 0:
            log.info("changelog: fetch failed (git exit %s); keeping the last copy", r.returncode)
            return None
        obj = f"{BRANCH}:{FILE}"
        size = subprocess.run([git, *opts, "cat-file", "-s", obj], **run)  # noqa: S603
        if size.returncode != 0 or not size.stdout.strip().isdigit():
            log.info("changelog: the branch has no %s", FILE)
            return None
        if int(size.stdout) > cs.MAX_BYTES:
            log.warning("changelog: %s is over %d bytes; not read", FILE, cs.MAX_BYTES)
            return None
        blob = subprocess.run([git, *opts, "cat-file", "blob", obj], **run)  # noqa: S603
        return blob.stdout if blob.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        log.info("changelog: fetch did not finish in %ss; keeping the last copy", FETCH_TIMEOUT_S)
        return None
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _parse(raw: bytes) -> tuple[dict | None, list[cs.ChangelogError]]:
    """`parse_doc`, with one more boundary: whatever it raises, the document is refused. A
    reader of mutable remote content must never turn a bad document into a server error."""
    try:
        return cs.parse_doc(raw)
    except Exception:  # noqa: BLE001
        return None, [cs.ChangelogError("unreadable", "doc")]


def refresh(force: bool = False) -> bool:
    """Fetch the branch and replace the cache if the result is readable. True if replaced.

    `force` (an update check) skips the interval; a concurrent refresh is never stacked.
    """
    global _LAST_TRY
    if not (_home() / "current").exists():
        return False  # a dev checkout or a test: nothing installed, nothing to describe
    now = time.monotonic()
    if not force and _LAST_TRY is not None and now - _LAST_TRY < REFRESH_EVERY_S:
        return False
    if not _LOCK.acquire(blocking=False):
        return False
    try:
        _LAST_TRY = now
        git = shutil.which("git")
        if not git:
            return False
        url = source(_repo_url())[0]
        try:
            brand.require_battlelab_service("The changelog", url)  # #2551 W0
        except brand.ServiceOff:
            return False
        raw = _fetch(url, git)
        if raw is None:
            return False
        doc, problems = _parse(raw)
        if doc is None:
            log.warning(
                "changelog: fetched document refused (%s); keeping the last copy",
                ", ".join(f"{p.rule}@{p.field}" for p in problems),
            )
            return False
        dest = cache_path()
        part = dest.with_name(f".{FILE}.{os.getpid()}.part")
        try:
            part.write_bytes(raw)
            os.replace(part, dest)
        except OSError:
            part.unlink(missing_ok=True)
            return False
        return True
    finally:
        _LOCK.release()


def load() -> dict | None:
    """The cached document, validated again on read; None if absent or unreadable."""
    global _PARSED
    p = cache_path()
    try:
        st = p.stat()
        key = (st.st_mtime_ns, st.st_size)
        if _PARSED is not None and _PARSED[0] == key:
            return _PARSED[1]
        if st.st_size > cs.MAX_BYTES:
            doc = None
        else:
            doc, problems = _parse(p.read_bytes())
            if problems:
                log.info("changelog: %d record(s) dropped on read", len(problems))
    except OSError:
        return None
    _PARSED = (key, doc)
    return doc


def _find(rows: list[dict], key: str, ref: str) -> int | None:
    hits = [i for i, r in enumerate(rows) if r[key].startswith(ref)]
    return hits[0] if len(hits) == 1 else None


def valid_ref(ref: str) -> bool:
    return bool(_REF.fullmatch(ref))


def changes(doc: dict | None, chain: str, to: str, frm: str | None = None) -> dict:
    """What build `to` brought over build `frm`, in `chain` (`forgejo` or `mirror`).

    `state` is `ok`, `unknown` (`to` is not a recorded build: pending or unavailable, which the
    caller tells apart by the update's age), `downgrade`, or `unavailable` (no document).
    """
    out: dict = {
        "state": "unavailable",
        "chain": chain,
        "from_known": False,
        "entries": [],
        "without_notes": 0,
        "releases": [],
    }
    if doc is None:
        return out
    rows = doc["builds"][chain]
    key = "mirror_sha" if chain == "mirror" else "forgejo_tip"
    b = _find(rows, key, to)
    if b is None:
        out["state"] = "unknown"
        return out
    a = _find(rows, key, frm) if frm else None
    if a is not None and a > b:
        out.update(state="downgrade", from_known=True)
        return out
    out["state"] = "ok"
    out["from_known"] = a is not None
    start = a + 1 if a is not None else b
    covered = [c for r in rows[start : b + 1] for c in r["covers"]]
    by_sha = {e["forgejo_sha"]: e for e in doc["entries"]}
    shown = []
    for c in reversed(covered):  # newest first
        e = by_sha.get(c)
        if e is None:
            out["without_notes"] += 1
        elif e["category"] != "internal":
            shown.append(
                {
                    "id": e["forgejo_sha"],
                    "category": e["category"],
                    "title": e["title"],
                    "detail": e["detail"],
                    "pr": e["pr"],
                    "merged_at": e["merged_at"],
                }
            )
    out["entries"] = shown
    crossed = set(covered)
    rel = [r for r in doc["releases"] if r["tag_sha"] in crossed]
    rel.sort(key=lambda r: tuple(int(x) for x in r["version"].split(".")), reverse=True)
    out["releases"] = [
        {"version": r["version"], "date": r["date"], "summary": r["summary"]} for r in rel
    ]
    return out


def read_range(to: str, frm: str | None = None) -> dict:
    """Refresh if due (bounded), then the range for the tracked repo's chain."""
    refresh()
    return changes(load(), source(_repo_url())[1], to, frm)
