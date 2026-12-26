"""The installed manual, searchable (#2249 P2, `docs/invariants/hq-manual.md`).

HQ answers "how do I…?" from the manual this release shipped: ``docs/site`` in the release's own
source tree, the same pages docs.battlelabos.com publishes, at the version that is running.

- **The root is pinned at import**, which is app startup, and never re-resolved. On an install
  it is the interpreter's own release (``realpath(sys.prefix).parent / "src"``: the venv is
  ``<release>/venv``), so an update or rollback that switches ``current`` never changes what a
  running process reads. A source checkout falls back to this package's repo; then
  ``AGENT_SESSIONS_DOCS_ROOT``. No root means "manual not installed", never an error.
- **Transclusions are materialized**, the way VitePress publishes them, but only from
  :data:`INCLUDES`, only a regular file inside the pinned root, and never through a symlink.
  Anything else is dropped and logged.
- **Everything leaves by an id this module minted**: a chunk of at most :data:`CHUNK_MAX`
  characters, cut at a paragraph (an oversize paragraph at a sentence, else hard). The caller
  decides which ids a model may name; nothing here turns model input into a path.
- **The index is in memory** (SQLite FTS5, BM25), built on first use and rebuilt when the tree's
  files change. The query is words, each quoted, so FTS syntax in it is just text.
- **A brand pack's manual** (#2551 W6): a white-label instance whose pack has a ``docs/`` folder
  reads that folder instead, pinned at import like the release root. It is walked and indexed
  lazily on the first lookup, never at start, and refused whole beyond :data:`PACK_PAGES_MAX`
  pages or :data:`PACK_BYTES_MAX` bytes. It transcludes nothing, and a page reached through a
  symlink is not its. A renamed instance with no pack manual has none: BattleLab's manual
  describes BattleLab and links to BattleLab's site.

Network: none. Writes: none.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import sqlite3
import stat
import sys
import threading
import unicodedata
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger(__name__)

SITE_REL = "docs/site"
#: The sidebar's top-level folders: the pages the manual publishes and links.
FOLDERS = ("start/", "guide/", "reference/", "security/", "internals/", "contributing/")
#: VitePress' ``srcExclude`` (``docs/site/.vitepress/config.ts``); a test pins the two together.
EXCLUDE = frozenset({"SECURITY-NOTES.md"})
#: The files a page may transclude, relative to the root. A test pins this to exactly the
#: ``@include`` directives under ``docs/site``, both ways: a new one is added here on purpose.
INCLUDES = frozenset(
    {
        "CONTRIBUTING.md",
        "INSTALL.md",
        "SECURITY.md",
        "docs/home-free-handshake.md",
        "docs/infrastructure.md",
        "docs/reference.md",
        "docs/session-handling.md",
    }
)
PUBLIC = "https://docs.battlelabos.com"
#: The brand pack's manual folder (#2551 W6), and its caps: a pack over either is refused whole.
PACK_DOCS = "docs"
PACK_PAGES_MAX = 500
#: 6 MiB, not the 20 MB #2663 allowed at most: indexed, a manual costs about four times its size in
#: memory, and #2551's budget is +30 MB of peak RSS (measured in that PR). BattleLab's own
#: manual is about 0.6 MB.
PACK_BYTES_MAX = 6 * 1024 * 1024
#: Entries the pack walk visits at most (folders, pages and anything else), so a folder of other
#: files can't make the walk itself unbounded.
PACK_ENTRIES_MAX = 5000
CHUNK_MAX = 6000
EXCERPT_MAX = 300
SEARCH_MAX = 5
QUERY_MAX = 200
#: One page or transcluded file read at most this much; the manual's largest is far below it.
FILE_MAX = 1_000_000
_TERMS_MAX = 16
_STOP = frozenset(
    "a an and are be can do does for from how i in is it me my of on or the this to what when "
    "where which who why with you your".split()
)


@dataclass(frozen=True)
class Chunk:
    id: str
    page: str
    title: str
    heading: str
    anchor: str
    text: str
    part: int
    parts: int
    #: The next chunk in reading order within the page: this section's next part, else the next
    #: section's first. ``None`` at the page's end.
    next: str | None
    #: Where the manual is published: BattleLab's site, a brand's ``links.docs``, or "" (none).
    base: str = PUBLIC

    @property
    def link(self) -> str:
        """The page's public URL, or "" when this manual is published nowhere (a brand pack with
        no ``links.docs``)."""
        if not self.base:
            return ""
        return f"{self.base}/{self.page}" + (f"#{self.anchor}" if self.anchor else "")


# ---- the root ------------------------------------------------------------------------------------


def _has_site(root: Path) -> bool:
    return (root / SITE_REL).is_dir()


def resolve_root(prefix: str | None = None, env: str | None = None) -> Path | None:
    """Where this process' manual lives, resolved now. ``prefix``/``env`` are for tests."""
    prefix = sys.prefix if prefix is None else prefix
    env = os.environ.get("AGENT_SESSIONS_DOCS_ROOT", "") if env is None else env
    candidates = [
        Path(os.path.realpath(prefix)).parent / "src",  # an install: <release>/venv → <release>/src
        Path(os.path.realpath(__file__)).parents[2],  # a source checkout: <repo>/src/agent_sessions
    ]
    if env:
        candidates.append(Path(os.path.realpath(env)))
    for c in candidates:
        if _has_site(c):
            return c
    return None


#: Pinned at import, i.e. at app startup — never on the first lookup (see the module docstring).
_ROOT: Path | None = resolve_root()


def root() -> Path | None:
    return _ROOT


class PackRefused(Exception):
    """The pack's manual is refused whole; ``code`` says why (``not_a_folder``,
    ``too_many_pages``, ``too_large``, ``too_many_files``)."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def resolve_pack(env: str | None = None) -> Path | None | PackRefused:
    """The brand pack's ``docs/`` folder, resolved now: ``None`` when no pack is named or it has
    none, :class:`PackRefused` when it is not a real folder. Whether it is used is the brand's call
    at lookup (:func:`source`). One ``lstat``; nothing is walked."""
    env = os.environ.get("AGENT_SESSIONS_BRAND_DIR", "") if env is None else env
    if not env.strip():
        return None
    docs = Path(os.path.realpath(env.strip())) / PACK_DOCS
    try:
        st = os.lstat(docs)
    except OSError:
        return None
    if not stat.S_ISDIR(st.st_mode):  # a symlink or a file at docs/ is not a manual
        return PackRefused("not_a_folder")
    return docs


#: Pinned at import like :data:`_ROOT`: the pack is fixed for the process (its env), and a folder
#: swapped in later is not read.
_PACK: Path | None | PackRefused = resolve_pack()


@dataclass(frozen=True)
class Source:
    """One manual: the release's or a brand pack's."""

    kind: str  # "release" | "pack"
    #: Includes resolve inside it (the release tree); the pack's docs folder for a pack.
    root: Path
    #: The folder whose pages are the manual.
    site: Path
    base: str

    @property
    def includes(self) -> frozenset[str]:
        return INCLUDES if self.kind == "release" else frozenset()


def _release(root: Path) -> Source:
    return Source("release", root, root / SITE_REL, PUBLIC)


def source(b=None) -> Source | None | PackRefused:
    """The manual this instance reads now: a brand pack's ``docs/`` when the running brand has a
    pack that brings one; BattleLab's release manual when the brand may use BattleLab's services
    (the stock identity); otherwise none, or the pack's refusal."""
    from . import brand

    b = b or brand.current()
    if "pack" in b.layers and _PACK is not None:
        if isinstance(_PACK, PackRefused):
            return _PACK
        return Source("pack", _PACK, _PACK, b.links.docs.rstrip("/"))
    if not b.battlelab_services or _ROOT is None:
        return None
    return _release(_ROOT)


# ---- markdown → sections → chunks ----------------------------------------------------------------

_FRONTMATTER = re.compile(r"\A---\n(.*?)\n---\n", re.S)
_INCLUDE = re.compile(r"<!--\s*@include:\s*([^\s>]+?)\s*-->")
_FENCE = re.compile(r"^\s*(`{3,}|~{3,})(.*)$")
_HEADING = re.compile(r"^(#{1,3})\s+(.*?)\s*$")
_CUSTOM_ANCHOR = re.compile(r"\s*\{#([A-Za-z0-9_-]+)\}\s*$")
_CONTAINER = re.compile(r"^:::+\s*(\w+)?\s*(.*)$")
_COMMENT = re.compile(r"<!--.*?-->", re.S)
_TAG = re.compile(r"</?[A-Za-z][^<>]*>")
_SPECIAL = re.compile(r"[\s~`!@#$%^&*()\-_+=\[\]{}|\\;:\"'“”‘’<>,.?/]+")


class _Fences:
    """CommonMark fences: an opening run of 3+ backticks or tildes is closed only by a run of the
    same character, at least as long, with nothing after it. So a ```` block can hold ``` ones."""

    def __init__(self) -> None:
        self.open: str | None = None

    def step(self, line: str) -> bool:
        """Whether ``line`` is code (a fence line or inside one), advancing the state."""
        m = _FENCE.match(line)
        if self.open is None:
            if m and not (m.group(1)[0] == "`" and "`" in m.group(2)):
                self.open = m.group(1)
                return True
            return False
        run = m.group(1) if m else ""
        if run and run[0] == self.open[0] and len(run) >= len(self.open) and not m.group(2).strip():
            self.open = None
        return True


def _strip_tags(text: str) -> str:
    """HTML/Vue tags out, except inside inline code (`` `agent-sessions <subcommand>` ``)."""
    parts = re.split(r"(`+[^`]*`+)", text)
    return "".join(part if i % 2 else _TAG.sub("", part) for i, part in enumerate(parts))


def slugify(text: str) -> str:
    """VitePress' heading slug (`@mdit-vue/shared` ``slugify``) over the heading's plain text."""
    s = unicodedata.normalize("NFKD", text)
    s = re.sub(r"[̀-ͯ]", "", s)
    s = re.sub(r"[\u0000-\u001f]", "", s)
    s = _SPECIAL.sub("-", s)
    s = re.sub(r"-{2,}", "-", s).strip("-")
    s = re.sub(r"^(\d)", r"_\1", s)
    return s.lower()


def _plain_inline(text: str) -> str:
    text = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = _strip_tags(text)
    return re.sub(r"[*_`]", "", text).strip()


def _frontmatter(text: str) -> tuple[str, str]:
    m = _FRONTMATTER.match(text)
    return (m.group(1), text[m.end() :]) if m else ("", text)


def is_stub(text: str) -> bool:
    """A ``search: false`` page: a "this page moved" redirect, not content."""
    fm, _ = _frontmatter(text)
    return bool(re.search(r"^search:\s*false\s*$", fm, re.M))


def _read_regular(path: Path, limit: int = FILE_MAX) -> str | None:
    """A regular file's text, at most ``limit`` bytes, opened without following a link at its
    name (a page swapped for a symlink after the walk is not read); ``None`` otherwise."""
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size > limit:
        return None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        with os.fdopen(fd, "rb", closefd=False) as f:
            data = f.read(limit + 1)
    except OSError:
        return None
    finally:
        os.close(fd)
    if len(data) > limit:
        return None
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    return text.replace("\r\n", "\n").replace("\r", "\n")  # as text mode reads it


def _include(
    root: Path, page_dir: Path, target: str, page: str, includes: frozenset[str] = INCLUDES
) -> str:
    """The text a directive transcludes, or "" when it is not allowed (logged, never followed)."""
    if not includes:  # a brand pack's manual transcludes nothing
        log.warning("docs: %s: include %r dropped (this manual transcludes nothing)", page, target)
        return ""
    if "#" in target or "{" in target:  # regions and line ranges: unused here, so not supported
        log.warning("docs: %s: unsupported include %r dropped", page, target)
        return ""
    lexical = Path(os.path.normpath(page_dir / target))
    real = Path(os.path.realpath(lexical))
    # realpath == normpath ⇔ no symlink anywhere on the way (the root itself is already real).
    if real != lexical or not real.is_relative_to(root):
        log.warning("docs: %s: include %r leaves the root or uses a symlink, dropped", page, target)
        return ""
    rel = real.relative_to(root).as_posix()
    if rel not in includes:
        log.warning("docs: %s: include %r is not in INCLUDES, dropped", page, rel)
        return ""
    body = _read_regular(real)
    if body is None:
        log.warning("docs: %s: include %r is not a readable regular file, dropped", page, rel)
        return ""
    # One level: a directive inside a transcluded file is not followed.
    return _INCLUDE.sub("", _frontmatter(body)[1])


def _clean_lines(lines: list[str]) -> list[str]:
    """Outside code fences: VitePress containers become their title, HTML/Vue tags go."""
    out, fences = [], _Fences()
    for line in lines:
        if not fences.step(line):
            c = _CONTAINER.match(line.strip())
            if c:
                line = c.group(2)
            line = _strip_tags(line)
        out.append(line)
    return out


def _paragraphs(text: str) -> list[str]:
    """Blank-line separated, a fenced block kept whole."""
    paras, cur, fences = [], [], _Fences()
    for line in text.split("\n"):
        code = fences.step(line)
        if not code and not line.strip():
            if cur:
                paras.append("\n".join(cur).strip())
                cur = []
            continue
        cur.append(line)
    if cur:
        paras.append("\n".join(cur).strip())
    return [p for p in paras if p]


def _split_oversize(para: str) -> list[str]:
    if len(para) <= CHUNK_MAX:
        return [para]
    out, cur = [], ""
    for sentence in re.split(r"(?<=[.!?])\s+", para):
        while len(sentence) > CHUNK_MAX:  # no sentence boundary to use: hard cut
            if cur:
                out.append(cur)
                cur = ""
            out.append(sentence[:CHUNK_MAX])
            sentence = sentence[CHUNK_MAX:]
        if cur and len(cur) + 1 + len(sentence) > CHUNK_MAX:
            out.append(cur)
            cur = sentence
        else:
            cur = f"{cur} {sentence}" if cur else sentence
    if cur:
        out.append(cur)
    return out


def _pack(text: str) -> list[str]:
    parts, cur = [], ""
    for para in _paragraphs(text):
        for piece in _split_oversize(para):
            if cur and len(cur) + 2 + len(piece) > CHUNK_MAX:
                parts.append(cur)
                cur = piece
            else:
                cur = f"{cur}\n\n{piece}" if cur else piece
    if cur:
        parts.append(cur)
    return parts


def parse_page(
    root: Path,
    page: str,
    path: Path,
    raw: str,
    includes: frozenset[str] = INCLUDES,
    base: str = PUBLIC,
) -> list[Chunk]:
    """One page's chunks, in reading order."""
    _, body = _frontmatter(raw)
    body = _INCLUDE.sub(lambda m: _include(root, path.parent, m.group(1), page, includes), body)
    body = _COMMENT.sub("", body)
    lines = _clean_lines(body.split("\n"))
    title = page
    sections: list[tuple[str, str, list[str]]] = []  # (heading, anchor, lines)
    used: dict[str, int] = {}
    cur: tuple[str, str, list[str]] = ("", "", [])
    fences = _Fences()
    for line in lines:
        m = None if fences.step(line) else _HEADING.match(line)
        if not m:
            cur[2].append(line)
            continue
        raw_heading = m.group(2)
        custom = _CUSTOM_ANCHOR.search(raw_heading)
        heading = _plain_inline(_CUSTOM_ANCHOR.sub("", raw_heading))
        anchor = custom.group(1) if custom else slugify(heading)
        if not custom and anchor in used:  # markdown-it-anchor's duplicate rule: -1, -2, …
            used[anchor] += 1
            anchor = f"{anchor}-{used[anchor]}"
        used.setdefault(anchor, 0)
        if len(m.group(1)) == 1:
            if title == page:
                title = heading or page
            cur[2].append("")
            continue
        sections.append(cur)
        cur = (heading, anchor, [])
    sections.append(cur)
    chunks: list[Chunk] = []
    for heading, anchor, body_lines in sections:
        parts = _pack("\n".join(body_lines))
        for n, text in enumerate(parts, 1):
            chunks.append(
                Chunk(
                    id=f"{page}#{anchor}:{n}",
                    page=page,
                    title=title,
                    heading=heading or title,
                    anchor=anchor,
                    text=text,
                    part=n,
                    parts=len(parts),
                    next=None,
                    base=base,
                )
            )
    return [
        Chunk(**{**c.__dict__, "next": chunks[i + 1].id if i + 1 < len(chunks) else None})
        for i, c in enumerate(chunks)
    ]


def _page_id(rel: str) -> str:
    return rel[: -len("index.md")] if rel.endswith("/index.md") else rel[: -len(".md")]


def _pack_pages(site: Path) -> list[tuple[str, Path]]:
    """Every ``*.md`` page in a pack's manual, hidden names and symlinks skipped, within the caps
    (:class:`PackRefused` beyond them). Walks without following a link."""
    out: list[tuple[str, Path]] = []
    seen = total = 0
    for here, dirs, files in os.walk(site, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        seen += len(dirs) + len(files)
        if seen > PACK_ENTRIES_MAX:
            raise PackRefused("too_many_files")
        for name in sorted(files):
            if name.startswith(".") or not name.endswith(".md"):
                continue
            f = Path(here) / name
            try:
                st = os.lstat(f)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):  # a symlinked page is not the pack's
                continue
            total += st.st_size
            out.append((_page_id(f.relative_to(site).as_posix()), f))
            if len(out) > PACK_PAGES_MAX:
                raise PackRefused("too_many_pages")
            if total > PACK_BYTES_MAX:
                raise PackRefused("too_large")
    return out


def pages(root: Path | Source) -> list[tuple[str, Path]]:
    """The published pages of a manual, as (page id, file); stubs excluded. ``root`` is a release
    tree (its ``docs/site``) or a :class:`Source`."""
    src = _release(root) if isinstance(root, Path) else root
    if src.kind == "pack":
        return _pack_pages(src.site)
    site = src.site
    out = []
    for f in sorted(site.rglob("*.md")):
        rel = f.relative_to(site).as_posix()
        if rel in EXCLUDE or not rel.startswith(FOLDERS):
            continue
        # A page reached through a symlink (the file or a folder on the way) is not the manual's.
        if Path(os.path.realpath(f)) != Path(os.path.normpath(f)):
            continue
        out.append((_page_id(rel), f))
    return out


def build(root: Path | Source) -> list[Chunk]:
    src = _release(root) if isinstance(root, Path) else root
    chunks: list[Chunk] = []
    # A pack's pages were measured by the walk against its own caps: any one page may be as large
    # as the whole pack's budget, so a page the walk accepted is never dropped here for its size.
    limit = PACK_BYTES_MAX if src.kind == "pack" else FILE_MAX
    for page, f in pages(src):
        raw = _read_regular(f, limit)
        if raw is None or is_stub(raw):
            continue
        chunks.extend(parse_page(src.root, page, f, raw, src.includes, src.base))
    return chunks


# ---- the index -----------------------------------------------------------------------------------


def _fingerprint(src: Source) -> str:
    h = hashlib.sha256()
    files = [f for _, f in pages(src)] + [src.root / rel for rel in sorted(src.includes)]
    for f in files:
        try:
            st = os.lstat(f)
        except OSError:
            continue
        h.update(f"{f}\0{st.st_mtime_ns}\0{st.st_size}\n".encode())
    return h.hexdigest()


class Index:
    def __init__(self, root: Path | Source):
        src = _release(root) if isinstance(root, Path) else root
        self.source = src
        self.root = src.root
        self.fingerprint = _fingerprint(src)
        self.chunks = {c.id: c for c in build(src)}
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.execute(
            "CREATE VIRTUAL TABLE chunks USING fts5(id UNINDEXED, title, heading, body, "
            "tokenize='porter unicode61 remove_diacritics 2')"
        )
        self.db.executemany(
            "INSERT INTO chunks VALUES (?, ?, ?, ?)",
            [(c.id, c.title, c.heading, c.text) for c in self.chunks.values()],
        )

    def search(self, terms: list[str], limit: int) -> list[tuple[Chunk, str]]:
        match = " OR ".join('"' + t.replace('"', '""') + '"' for t in terms)
        rows = self.db.execute(
            "SELECT id, snippet(chunks, 3, '', '', '…', 48) FROM chunks WHERE chunks MATCH ? "
            "ORDER BY bm25(chunks, 0.0, 4.0, 6.0, 1.0) LIMIT ?",
            (match, limit),
        ).fetchall()
        return [(self.chunks[i], snip) for i, snip in rows if i in self.chunks]


_LOCK = threading.Lock()
_INDEX: Index | None = None
#: The refusal last logged, so a refused pack manual is logged once, not on every lookup.
_REFUSED: str | None = None


def _index() -> Index | None:
    global _INDEX, _REFUSED
    src = source()
    if isinstance(src, PackRefused):
        if _REFUSED != src.code:
            _REFUSED = src.code
            log.warning("docs: the brand pack's manual is refused (%s)", src.code)
        return None
    if src is None:
        return None
    with _LOCK:
        try:
            if _INDEX is None or _INDEX.source != src or _INDEX.fingerprint != _fingerprint(src):
                _INDEX = Index(src)
        except PackRefused as e:
            _INDEX = None  # a refused pack must not leave its old index serving
            if _REFUSED != e.code:
                _REFUSED = e.code
                log.warning("docs: the brand pack's manual is refused (%s)", e.code)
            return None
        _REFUSED = None
        return _INDEX


def status(b=None) -> dict:
    """What About → Services shows for the manual (#2551 W6): ``{"source": "release" | "pack" |
    None, "pages": int | None, "problem": code | None, "base": str}``. Walks the page list (bounded
    by the pack caps), reads no page. Blocking."""
    src = source(b)
    if isinstance(src, PackRefused):
        return {"source": "pack", "pages": None, "problem": src.code, "base": ""}
    if src is None:
        return {"source": None, "pages": None, "problem": None, "base": ""}
    try:
        n = len(pages(src))
    except PackRefused as e:
        return {"source": src.kind, "pages": None, "problem": e.code, "base": src.base}
    return {"source": src.kind, "pages": n, "problem": None, "base": src.base}


def terms(query: str) -> list[str]:
    words = [w for w in re.findall(r"\w+", query.lower()) if w not in _STOP]
    return list(dict.fromkeys(words))[:_TERMS_MAX]


def search(query: str, limit: int = SEARCH_MAX) -> list[dict] | None:
    """The best chunks for ``query``; ``None`` when no manual is installed. Blocking."""
    idx = _index()
    if idx is None:
        return None
    words = terms(query)
    if not words:
        return []
    with _LOCK:
        found = idx.search(words, limit)
    return [
        {
            "id": c.id,
            "page": c.page,
            "page_title": c.title,
            "heading": c.heading,
            "excerpt": " ".join(snip.split())[:EXCERPT_MAX],
            "link": c.link,
        }
        for c, snip in found
    ]


def read(chunk_id: str) -> Chunk | None:
    """One chunk by an id this index minted; ``None`` for any other string. Blocking."""
    idx = _index()
    return None if idx is None else idx.chunks.get(chunk_id)
