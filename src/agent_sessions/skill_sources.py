"""Outside skill libraries: browse a public collection of skills, read one, copy it (#2849).

A **source** is reviewed code (`SOURCES`): a name, one public GitHub repository, the folders that
hold its skills, and the names that only mean something in the agent they were written for. No URL
comes from a request, from a model or from anything a source says, so HQ may read one without a
link typed by the operator (`skill_repo.operator_url` stays the rule for every other repository).

**How it is read.** These repositories are too large to clone (`skill_repo` stops at 32 MiB), so a
listing is GitHub's public tree API at ONE commit plus every `SKILL.md` as a raw file of that
commit. Each file's git blob id is computed from the bytes that arrived and must equal the tree's:
a truncated or different answer is refused, never shown.

**Same rules as `skill_repo`:** https only, to two fixed hosts, resolved once and pinned
(`net_vetting`) with only a public address accepted; no credential, cookie, proxy, environment
or redirect; every body, count and time bounded.

**A listing is a cache.** It is kept in memory and in one file per source under the app's own
state, says which commit it is and when it was read, and is read again only when asked. A failed
read leaves the last one as it was. Nothing here saves a skill, runs one or updates one: an import
goes through `gallery.library.create_skill` as an editable copy with `repo_origin`.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import ipaddress
import json
import os
import re
import secrets as pysecrets
import socket
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import quote

import httpx

from . import front_matter, net_vetting, skill_repo
from .gallery import contract
from .skill_repo import Refused

API = "https://api.github.com"
RAW = "https://raw.githubusercontent.com"
#: A generic client name (GitHub's API refuses a request without one): never the instance.
USER_AGENT = "skill-library-reader"
#: Test seam: the `httpx` transport of both clients. None = the real network.
_TRANSPORT: httpx.AsyncBaseTransport | None = None

TREE_BYTES_MAX = 8 * 1024 * 1024
ENTRIES_MAX = 20_000
SKILLS_MAX = 1_000
CONNECT_TIMEOUT_S = 5.0
READ_TIMEOUT_S = 20.0
LISTING_TIMEOUT_S = 90.0
SKILL_TIMEOUT_S = 45.0
CONCURRENT_FILES = 8
#: Tries for one read, waiting 1, 4 and 9 seconds: after a full listing the raw host answers 429 to
#: a few requests and serves them again some seconds later (measured 2026-12-24).
TRIES = 4
#: A listing older than this is read again when someone opens the source.
FRESH_S = 3600
#: A second click on Refresh within this many seconds is answered with the read before it.
REPEAT_S = 10
#: Checked files kept in memory, so the import after a review reads nothing twice.
FILES_KEPT_BYTES = 4 * 1024 * 1024
#: The shape and rules of a stored row; another number means the stored listing is read again.
FORMAT = 1

_SHA = re.compile(r"\A[0-9a-f]{40}\Z")
PATH_MAX = 400
TEXT_MAX = 600
NAMES_MAX = 20


@dataclass(frozen=True)
class Source:
    id: str
    name: str
    owner: str
    repo: str
    branch: str
    folders: tuple[str, ...]
    #: Tool names, and starts of them, that exist only in the agent this library was written for.
    #: Ones every coding agent has under some name (read a file, search the web) are left out.
    tools: frozenset[str] = frozenset()
    tool_prefixes: tuple[str, ...] = ()
    #: Toolsets a skill may ask for that any agent covers.
    common_toolsets: frozenset[str] = frozenset()
    #: That agent's own command, and how its private folder is written.
    command: str = ""
    home: str = ""

    @property
    def url(self) -> str:
        return f"https://github.com/{self.owner}/{self.repo}"


SOURCES: dict[str, Source] = {
    s.id: s
    for s in (
        Source(
            id="hermes-agent",
            name="Hermes Agent",
            owner="NousResearch",
            repo="hermes-agent",
            branch="main",
            folders=("skills", "optional-skills"),
            tools=frozenset(
                {
                    "computer_use", "cronjob_manage", "delegate_task", "execute_code",
                    "image_generate", "manage_connections", "process_manage", "session_search",
                    "skill_manage", "skill_view", "skills_list", "text_to_speech",
                    "video_analyze", "video_generate", "vision_analyze", "x_search",
                }
            ),
            tool_prefixes=("browser_", "kanban_", "feishu_", "spotify_", "yb_"),
            common_toolsets=frozenset(
                {"terminal", "file", "web", "search", "coding", "debugging", "safe", "todo"}
            ),
            command="hermes",
            home=r"~/\.hermes\b|\bHERMES_HOME\b|\bHERMES_[A-Z_]*DIR\b",
        ),
    )
}  # fmt: skip


@dataclass
class Listing:
    """One source at one commit. Its rows carry everything a card shows; `members` (never sent)
    are each skill's files as the tree named them: ``path → (mode, type, blob id, size)``."""

    source: Source
    commit: str
    read_at: float
    rows: list[dict]
    members: dict[str, dict[str, tuple[str, str, str, int | None]]]
    #: The last skill a listing was cut at `SKILLS_MAX`; 0 when nothing was left out.
    more: int = 0
    #: `TurnRepos` holds listings beside fetched repositories; only those own a folder.
    work: None = field(default=None, repr=False)

    def row(self, path: object) -> dict:
        for row in self.rows:
            if row["path"] == path:
                return row
        raise Refused("that skill isn't in the library's current list", "unknown_path")

    def view(self) -> dict:
        return {
            "commit": self.commit,
            "read_at": self.read_at,
            "stale": time.time() - self.read_at > FRESH_S,
            "skills": self.rows,
            "more": self.more,
        }


def source(source_id: object) -> Source:
    found = SOURCES.get(source_id) if isinstance(source_id, str) else None
    if found is None:
        raise Refused("there is no such outside library", "unknown_source")
    return found


def describe(src: Source) -> dict:
    return {"id": src.id, "name": src.name, "url": src.url, "command": src.command}


# ---- the two hosts ------------------------------------------------------------------------------


async def _resolve(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(i[4][0]) for i in infos]


class _Host:
    """One of the two fixed hosts, resolved once, reached only at that public address."""

    def __init__(self, origin: str):
        self.origin = origin
        self.client = httpx.AsyncClient(
            timeout=httpx.Timeout(READ_TIMEOUT_S, connect=CONNECT_TIMEOUT_S),
            limits=httpx.Limits(max_connections=CONCURRENT_FILES),
            transport=_TRANSPORT,
            trust_env=False,
            follow_redirects=False,
        )
        self._dest: net_vetting.Pinned | None = None
        self._dead: set[str] = set()

    async def _pin(self) -> None:
        """Resolve the name and choose the address to connect to. Again after a failed connection:
        these hosts have several, and one of them may not answer (an IPv6 address on a machine
        whose IPv6 leads nowhere), so an address that failed here comes last."""

        async def resolve(name: str, port: int) -> list[str]:
            return sorted(await _resolve(name, port), key=self._dead.__contains__)

        dest = await net_vetting.vet(
            self.origin,
            resolve=resolve,
            error=lambda _code, _detail: Refused("GitHub can't be reached", "unreachable"),
        )
        if not ipaddress.ip_address(dest.address).is_global:
            raise Refused("GitHub doesn't lead to a public address here", "refused")
        self._dest = dest

    async def __aenter__(self) -> _Host:
        try:
            await self._pin()
        except BaseException:
            await self.client.aclose()
            raise
        return self

    async def __aexit__(self, *_exc) -> None:
        await self.client.aclose()

    async def get(self, path: str, limit: int, accept: str = "*/*") -> bytes:
        dest = self._dest
        assert dest is not None
        self.client.cookies.clear()
        request = self.client.build_request(
            "GET",
            dest.url.rstrip("/") + path,
            headers={
                "Host": dest.host_header,
                "User-Agent": USER_AGENT,
                "Accept": accept,
                "Accept-Encoding": "identity",
            },
            extensions={"sni_hostname": dest.sni},
        )
        try:
            response = await self.client.send(request, stream=True)
        except httpx.HTTPError:
            if self._dest is dest:
                self._dead.add(dest.address)
                await self._pin()
            raise Refused("GitHub can't be reached", "unreachable") from None
        try:
            if response.status_code != 200:
                raise _status(response)
            if response.headers.get("content-encoding", "identity").strip().lower() != "identity":
                raise Refused("GitHub sent an answer that can't be read", "bad_reply")
            body = bytearray()
            async for chunk in response.aiter_raw(65536):
                if len(chunk) > limit - len(body):
                    raise Refused("GitHub sent more than this reads", "too_large")
                body += chunk
            return bytes(body)
        except httpx.HTTPError:
            raise Refused("GitHub stopped answering", "unreachable") from None
        finally:
            await response.aclose()


def _status(response: httpx.Response) -> Refused:
    code = response.status_code
    if code == 429 or (code == 403 and response.headers.get("x-ratelimit-remaining") == "0"):
        return Refused(
            "GitHub limits how often it can be read without an account; try again in a while",
            "rate_limited",
        )
    if code == 404:
        return Refused("GitHub doesn't have it any more", "not_found")
    if 300 <= code < 400:
        return Refused("GitHub pointed to another address, which is never followed", "redirect")
    return Refused(f"GitHub answered with an error ({code})", "unreachable")


_pause = asyncio.sleep  # test seam: the wait between two tries


async def _tried(host: _Host, path: str, limit: int, accept: str, again: tuple[str, ...]) -> bytes:
    """One read, tried again after a refusal whose code is in ``again``."""
    for attempt in range(1, TRIES):
        try:
            return await host.get(path, limit, accept)
        except Refused as e:
            if e.code not in again:
                raise
        await _pause(attempt**2)
    return await host.get(path, limit, accept)


async def _json(host: _Host, path: str) -> dict:
    # Its limit is per hour, so asking again at once would only use up more of it.
    accept = "application/vnd.github+json"
    raw = await _tried(host, path, TREE_BYTES_MAX, accept, ("unreachable",))
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        value = None
    if not isinstance(value, dict):
        raise Refused("GitHub sent an answer that can't be read", "bad_reply")
    return value


async def _tree(host: _Host, src: Source, sha: str, *, deep: bool) -> list[dict]:
    value = await _json(
        host, f"/repos/{src.owner}/{src.repo}/git/trees/{sha}" + ("?recursive=1" if deep else "")
    )
    entries = value.get("tree")
    if not isinstance(entries, list) or value.get("truncated") is not False:
        raise Refused("the library is too large to list completely", "too_large")
    if len(entries) > ENTRIES_MAX:
        raise Refused("the library is too large to list completely", "too_large")
    if not all(_entry_ok(e) for e in entries):
        raise Refused("GitHub sent an answer that can't be read", "bad_reply")
    return entries


def _entry_ok(e: object) -> bool:
    """The shape only. A file whose NAME the Library can't store stays in: `skill_repo.judge` makes
    it a reason, where leaving it out would import a skill with a file missing."""
    if not isinstance(e, dict):
        return False
    path, size = e.get("path"), e.get("size")
    return (
        isinstance(path, str)
        and bool(path)
        and isinstance(e.get("sha"), str)
        and bool(_SHA.fullmatch(e["sha"]))
        and isinstance(e.get("mode"), str)
        and isinstance(e.get("type"), str)
        and (size is None or (isinstance(size, int) and size >= 0))
    )


def blob_id(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()  # noqa: S324 — git's own id


_FILES: OrderedDict[str, bytes] = OrderedDict()


def _keep(oid: str, data: bytes) -> None:
    _FILES[oid] = data
    _FILES.move_to_end(oid)
    while sum(map(len, _FILES.values())) > FILES_KEPT_BYTES:
        _FILES.popitem(last=False)


async def _all(work: list) -> list:
    """Run these together. The first refusal stops the rest and is raised as itself."""
    try:
        async with asyncio.TaskGroup() as group:
            tasks = [group.create_task(w) for w in work]
    except BaseExceptionGroup as failed:
        raise failed.exceptions[0] from None
    return [t.result() for t in tasks]


async def _file(raw: _Host, src: Source, commit: str, path: str, oid: str) -> bytes:
    """One file of the pinned commit, proved to be the one the tree named."""
    if oid in _FILES:
        return _FILES[oid]
    url = f"/{src.owner}/{src.repo}/{commit}/{quote(path)}"
    again = ("rate_limited", "unreachable")
    data = await _tried(raw, url, contract.MAX_FILE_BYTES, "*/*", again)
    if blob_id(data) != oid:
        raise Refused(f"{path} doesn't match the library's own record of it", "mismatch")
    _keep(oid, data)
    return data


# ---- what a skill says about itself -------------------------------------------------------------


def _said(value: object, cap: int = TEXT_MAX) -> str:
    """One text of a front matter, on one line, without control characters."""
    if isinstance(value, list):
        value = ", ".join(v for v in value if isinstance(v, str))
    if not isinstance(value, str):
        return ""
    text = " ".join("".join(c if c.isprintable() else " " for c in value).split())
    return text if len(text) <= cap else text[:cap].rstrip() + "…"


def _names(*values: object) -> list[str]:
    """The names in some lists of names (or of ``{name|path: …}``), once each."""
    out: list[str] = []
    for value in values:
        for item in value if isinstance(value, list) else [value]:
            if isinstance(item, dict):
                item = item.get("name") or item.get("path")
            name = _said(item, 100)
            if name and name not in out:
                out.append(name)
    return out[:NAMES_MAX]


def _map(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _uses(src: Source, text: str) -> dict:
    """What a text names that only the source's own agent has: its tools, command and folder. A
    hint read from words, not a promise that the rest works."""
    words = set(re.findall(r"\b[a-z]+(?:_[a-z]+)+\b", text))
    own = {w for w in words if w in src.tools or w.startswith(src.tool_prefixes)}
    return {
        "tools": sorted(own)[:NAMES_MAX],
        "command": bool(src.command)
        and re.search(rf"(?:`|^[ \t]{{0,12}}(?:\$ )?){re.escape(src.command)} [a-z]", text, re.M)
        is not None,
        "home": bool(src.home) and re.search(src.home, text) is not None,
    }


def _merge(a: dict, b: dict) -> dict:
    return {
        "tools": sorted({*a["tools"], *b["tools"]})[:NAMES_MAX],
        "command": a["command"] or b["command"],
        "home": a["home"] or b["home"],
    }


def facts(src: Source, text: str) -> dict:
    """What one `SKILL.md` says of itself, bounded, as plain text."""
    meta = front_matter.parse(text)
    own = _map(_map(meta.get("metadata")).get(src.command)) if src.command else {}
    needs, more = _map(meta.get("prerequisites")), _map(own.get("prerequisites"))
    toolsets = _names(own.get("requires_toolsets"), meta.get("toolsets"))
    return {
        "name": _said(meta.get("name"), 120),
        "about": _said(meta.get("description")),
        "licence": _said(meta.get("license"), 100),
        "author": _said(meta.get("author") or meta.get("authors"), 200),
        "version": _said(meta.get("version"), 40),
        "platforms": _names(meta.get("platforms")),
        "commands": _names(
            needs.get("commands"), more.get("commands"), meta.get("required_commands")
        ),
        "env": _names(
            needs.get("env_vars"), more.get("env_vars"), meta.get("required_environment_variables")
        ),
        "accounts": _names(meta.get("required_credential_files")),
        "requires": _said(meta.get("compatibility") or meta.get("requires"), 300),
        "toolsets": [t for t in toolsets if t not in src.common_toolsets],
        "uses": _uses(src, text),
    }


# ---- a listing ----------------------------------------------------------------------------------


def _digest(members: dict[str, tuple]) -> str:
    """One skill's exact content: every path, mode and blob id. An import names the digest that was
    read, so a library that moved on meanwhile is noticed only when THIS skill changed."""
    joined = "\n".join(f"{m[0]} {m[1]} {m[2]} {p}" for p, m in sorted(members.items()))
    return hashlib.sha256(joined.encode("utf-8", "surrogatepass")).hexdigest()


def _judge(members: dict[str, tuple], blob) -> skill_repo.Read:
    return skill_repo.judge(
        [(p, (m[0], m[1], m[2])) for p, m in sorted(members.items())],
        {m[2]: m[3] for m in members.values()},
        blob,
    )


def _row(path: str, members: dict[str, tuple], known: dict | None) -> dict:
    """A card's facts. The reasons are the ones the tree alone proves (count, sizes, paths, links);
    a binary file is found when the skill is opened."""
    folder, *rest = path.split("/")
    reasons = _judge(members, lambda _oid: b"-").reasons
    base = known or _NO_FACTS
    return {
        "path": path,
        "id": path.rsplit("/", 1)[-1],
        "category": rest[0] if len(rest) > 1 else folder,
        **base,
        "name": base["name"] or path.rsplit("/", 1)[-1],
        "read": known is not None,
        "files": len(members),
        "bytes": sum(m[3] or 0 for m in members.values()),
        "scripts": sum(1 for p, m in members.items() if skill_repo.is_script(p, m[0])),
        "refused": reasons,
        "digest": _digest(members),
    }


def _home_ok(path: str) -> bool:
    """Whether a skill at this path can be named: in a link, on a card and in `repo_origin`."""
    parts = path.split("/")
    return (
        len(path) <= PATH_MAX
        and path.isprintable()
        and not any(p in ("", ".", "..") for p in parts)
    )


async def _read_listing(src: Source, last: Listing | None) -> Listing:
    known = {}  # what each unchanged SKILL.md said, by its blob id: read once, not once an hour
    if last is not None:
        for row in last.rows:
            if row["read"]:
                known[last.members[row["path"]]["SKILL.md"][2]] = {k: row[k] for k in _NO_FACTS}
    async with _Host(API) as api:
        head = await _json(api, f"/repos/{src.owner}/{src.repo}/commits/{src.branch}")
        commit = head.get("sha")
        if not isinstance(commit, str) or not _SHA.fullmatch(commit):
            raise Refused("GitHub sent an answer that can't be read", "bad_reply")
        if last is not None and last.commit == commit and all(r["read"] for r in last.rows):
            return Listing(src, commit, time.time(), last.rows, last.members, last.more)
        top = {e["path"]: e for e in await _tree(api, src, commit, deep=False)}
        found: dict[str, dict] = {}
        for folder in src.folders:
            entry = top.get(folder)
            if entry is None or entry["type"] != "tree":
                continue
            entries = await _tree(api, src, entry["sha"], deep=True)
            files = {f"{folder}/{e['path']}": e for e in entries if e["type"] != "tree"}
            homes = {
                p[: -len("/SKILL.md")]
                for p, e in files.items()
                if p.endswith("/SKILL.md")
                and e["type"] == "blob"
                and e["mode"] != "120000"
                and _home_ok(p)
            } - {folder}
            for home in homes:
                found[home] = {}
            for p, e in files.items():
                # Every skill folder the file is under, as an import copies a folder whole.
                parts = p.split("/")
                for n in range(2, len(parts)):
                    if (home := "/".join(parts[:n])) in homes:
                        found[home]["/".join(parts[n:])] = (
                            e["mode"], e["type"], e["sha"], e.get("size"),
                        )  # fmt: skip
    if not found:
        raise Refused("no skill was found in the library", "empty")
    paths = sorted(found, key=lambda p: (p.rsplit("/", 1)[-1], p))
    more, paths = max(0, len(paths) - SKILLS_MAX), paths[:SKILLS_MAX]
    gate = asyncio.Semaphore(CONCURRENT_FILES)

    failed: list[Refused] = []

    async with _Host(RAW) as raw:

        async def about(path: str) -> dict | None:
            _mode, _type, oid, size = found[path]["SKILL.md"]
            if oid in known:
                return known[oid]
            if size is None or size > contract.MAX_FILE_BYTES:
                return None
            async with gate:
                if any(e.code == "rate_limited" for e in failed):
                    return None  # the host said wait: don't keep asking it for the rest
                try:
                    data = await _file(raw, src, commit, f"{path}/SKILL.md", oid)
                except Refused as e:
                    if e.code == "mismatch":
                        raise
                    failed.append(e)
                    return None  # one unread description never costs the list
            return await asyncio.to_thread(facts, src, data.decode("utf-8", "replace"))

        told = await _all([about(p) for p in paths])
    if failed and not any(told):
        raise failed[0]
    rows = [_row(p, found[p], k) for p, k in zip(paths, told, strict=True)]
    return Listing(src, commit, time.time(), rows, {p: found[p] for p in paths}, more)


#: The keys `facts` fills, empty: a skill whose description couldn't be read.
_NO_FACTS = facts(Source("", "", "", "", "", ()), "")

_LISTINGS: dict[str, Listing] = {}
_LOCKS: dict[str, asyncio.Lock] = {}


def _root() -> Path:
    home = os.environ.get("AGENT_SESSIONS_HOME") or "~/.local/share/agent-sessions"
    return Path(home).expanduser() / "skill-sources"


def _store(listing: Listing) -> None:
    root = _root()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    record = {
        "format": FORMAT,
        "commit": listing.commit,
        "read_at": listing.read_at,
        "rows": listing.rows,
        "members": listing.members,
        "more": listing.more,
    }
    part = root / f".{listing.source.id}-{pysecrets.token_hex(6)}"
    try:
        fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(record, f)
        os.replace(part, root / f"{listing.source.id}.json")
    except BaseException:
        part.unlink(missing_ok=True)
        raise


def _load(src: Source) -> Listing | None:
    """The stored listing, or None when there is none this version can use. It is only a cache: a
    file's bytes are still proved against its blob id before anything is shown or imported."""
    try:
        with open(_root() / f"{src.id}.json", encoding="utf-8") as f:
            r = json.loads(f.read(4 * TREE_BYTES_MAX))
        if r["format"] != FORMAT or not _SHA.fullmatch(r["commit"]):
            return None
        members = {
            home: {p: (str(m[0]), str(m[1]), str(m[2]), m[3]) for p, m in files.items()}
            for home, files in r["members"].items()
        }
        rows = [{**row, "digest": _digest(members[row["path"]])} for row in r["rows"]]
        if any("SKILL.md" not in members[row["path"]] or "read" not in row for row in rows):
            return None
        return Listing(src, r["commit"], float(r["read_at"]), rows, members, int(r["more"]))
    except (
        OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError
    ):  # fmt: skip
        return None


async def last(src: Source) -> Listing | None:
    """The listing at hand, without asking the source."""
    held = _LISTINGS.get(src.id)
    if held is None and (held := await asyncio.to_thread(_load, src)) is not None:
        held = _LISTINGS.setdefault(src.id, held)
    return held


async def refresh(src: Source, *, if_older: float = 0.0) -> Listing:
    """Read the source again. Callers at the same time share one read; ``if_older`` keeps a listing
    younger than that many seconds."""
    asked = time.time()
    async with _LOCKS.setdefault(src.id, asyncio.Lock()):
        held = await last(src)
        if held is not None and held.read_at > asked - if_older:
            return held
        try:
            async with asyncio.timeout(LISTING_TIMEOUT_S):
                listing = await _read_listing(src, held)
        except TimeoutError:
            raise Refused(f"reading {src.name} took too long", "timeout") from None
        _LISTINGS[src.id] = listing
        with contextlib.suppress(OSError):  # kept in memory; the next start reads it again
            await asyncio.to_thread(_store, listing)
        return listing


async def current(src: Source) -> Listing:
    """The listing for a reader that can't ask twice (HQ): the one at hand while it is fresh, else a
    new read, else the old one when the source can't be reached."""
    try:
        return await refresh(src, if_older=FRESH_S)
    except Refused:
        held = await last(src)
        if held is None:
            raise
        return held


# ---- one skill ----------------------------------------------------------------------------------


@dataclass
class Skill:
    row: dict
    commit: str
    read: skill_repo.Read
    #: Every file that could be read as text, whether or not the whole skill can be imported.
    texts: dict[str, str]
    uses: dict


async def read(listing: Listing, path: object, digest: str | None = None) -> Skill:
    """One skill's exact files at the listing's commit, each proved by its blob id and judged by the
    Library's rules. ``digest`` is what the caller reviewed: anything else is refused."""
    row = listing.row(path)
    members = listing.members[row["path"]]
    if digest is not None and digest != row["digest"]:
        raise Refused("this skill changed since you read it; read it again", "changed")
    wanted: list[str] = []
    _judge(members, lambda oid: wanted.append(oid) or b"-")
    where = {m[2]: p for p, m in members.items()}
    src, got = listing.source, {}
    gate = asyncio.Semaphore(CONCURRENT_FILES)
    try:
        async with asyncio.timeout(SKILL_TIMEOUT_S), _Host(RAW) as raw:

            async def one(oid: str) -> None:
                async with gate:
                    got[oid] = await _file(
                        raw, src, listing.commit, f"{row['path']}/{where[oid]}", oid
                    )

            await _all([one(oid) for oid in dict.fromkeys(wanted)])
    except TimeoutError:
        raise Refused(f"reading {src.name} took too long", "timeout") from None
    return await asyncio.to_thread(_skill, listing, row, members, got)


def _skill(listing: Listing, row: dict, members: dict, got: dict[str, bytes]) -> Skill:
    judged = _judge(members, got.__getitem__)
    flags = {r["path"]: r["flag"] for r in judged.rows}
    texts, uses = {}, _uses(listing.source, "")
    for p, m in members.items():
        if m[2] in got and flags[p] != "binary":
            texts[p] = got[m[2]].decode("utf-8", "replace")
            uses = _merge(uses, _uses(listing.source, texts[p]))
    return Skill(row, listing.commit, judged, texts, uses)


def origin(listing: Listing, path: str) -> dict:
    return {"url": listing.source.url, "commit": listing.commit, "path": path}


def search(listing: Listing, query: str) -> list[dict]:
    """The rows fitting some words, best first; all of them, by name, without words."""
    words = [w for w in re.findall(r"\w+", query.casefold()) if len(w) > 1]
    if not words:
        return list(listing.rows)
    scored = []
    for row in listing.rows:
        title = f"{row['id']} {row['name']} {row['category']}".casefold()
        about = row["about"].casefold()
        score = sum(3 * (w in title) + (w in about) for w in words)
        if score:
            scored.append((-score, row["path"], row))
    return [row for _s, _p, row in sorted(scored, key=lambda x: x[:2])]


__all__ = [
    "SOURCES",
    "Listing",
    "Refused",
    "Skill",
    "Source",
    "current",
    "describe",
    "last",
    "origin",
    "read",
    "refresh",
    "search",
    "source",
]
