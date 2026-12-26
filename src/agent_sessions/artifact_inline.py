"""An artifact's file as ONE self-contained HTML document, for a preview through the relay (#2508).

On a relay-only (Home Free) box the browser reaches the app only through the tunnel, which carries
the SPA's own ``/api`` requests and nothing a frame loads by itself. So the artifact page fetches
this document over ``/api`` and shows it as ``srcdoc`` in the same sandbox as the hosted preview
(an opaque origin: no access to the page around it). Every file it needs is folded in:

* a relative ``<link rel=stylesheet>`` becomes a ``<style>``; its ``url()`` references resolve
  against the STYLESHEET's own path, and its ``@import``s are folded in place (a cycle or a chain
  deeper than `MAX_DEPTH` stops there);
* a classic ``<script src>`` becomes an inline script where it stood; a ``defer`` one moves to the
  end of the body, in order, which is when it would have run;
* ``src``, ``poster`` and every ``srcset`` candidate of media elements, and CSS ``url()`` in
  ``<style>`` blocks and ``style`` attributes, become ``data:`` URIs.

Anything else is LEFT AS IT IS and simply does not load, as on any static host: an absolute or
scheme URL, a path that climbs out of the revision, a module script's own ``import``s, a URL a
script builds, a link to another page. Every file is found by the revision's manifest lookup
(`artifact_store.resolve_in`), so nothing outside the revision is ever read.

The document is bounded as it is built: the running UTF-8 size of the output is checked BEFORE each
file is read (a ``data:`` URI's base64 size is known from the manifest's size), so an artifact over
`MAX_DOCUMENT` is refused before the large allocation, and a file referenced twice counts twice.
At most `MAX_VISITS` files are read. Synchronous: callers run it off the event loop.
"""

from __future__ import annotations

import base64
import html
import posixpath
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote

from . import artifact_store

#: The assembled document's ceiling (UTF-8 bytes), the tunnel's raw-file ceiling.
MAX_DOCUMENT = 25 * 1024 * 1024
#: How deep ``@import`` chains are followed.
MAX_DEPTH = 8
#: Files read for one document at most: a revision's own file limit.
MAX_VISITS = artifact_store.REVISION_FILES_MAX

#: ``scheme:``, ``//host``, ``/root``, ``#frag``, ``?query``: never a file of the revision.
_NOT_RELATIVE = re.compile(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//|/|#|\?)")
_CSS_TOKEN = re.compile(
    r"""@import\s+(?:url\(\s*(?P<iq>['"]?)(?P<iu>[^'")]*)(?P=iq)\s*\)|(?P<sq>['"])(?P<su>[^'"]*)(?P=sq))"""
    r"""(?P<media>[^;]*);"""
    r"""|url\(\s*(?P<q>['"]?)(?P<u>[^'")]*)(?P=q)\s*\)""",
    re.IGNORECASE,
)
_MEDIA_TAGS = frozenset({"img", "source", "video", "audio", "input", "track", "embed"})
_URL_ATTRS = ("src", "poster")
_CLASSIC_SCRIPT_TYPES = frozenset(
    {"", "text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript"}
)


class TooLarge(Exception):
    """The assembled document would pass `MAX_DOCUMENT` (or read more than `MAX_VISITS` files)."""


@dataclass
class _File:
    key: str
    size: int
    type: str | None
    read: Callable[[], bytes]


@dataclass
class _Budget:
    limit: int
    used: int = 0
    visits: int = 0

    def add(self, n: int) -> None:
        self.used += n
        if self.used > self.limit:
            raise TooLarge()

    def visit(self) -> None:
        self.visits += 1
        if self.visits > MAX_VISITS:
            raise TooLarge()


def _b64_len(n: int) -> int:
    return 4 * ((n + 2) // 3)


def _decode(data: bytes) -> str:
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", errors="replace")
    return data.decode("utf-8-sig", errors="replace")


@dataclass
class _Files:
    """Finds a referenced file: in the revision's manifest, or (only for a page BattleLab itself
    rendered, such as Markdown) one of the app's own assets by its root path."""

    entry: str | None
    manifest: dict
    app_asset: Callable[[str], Path | None] | None = None
    budget: _Budget = field(default_factory=lambda: _Budget(MAX_DOCUMENT))

    def find(self, base: str, ref: str) -> _File | None:
        ref = ref.strip()
        if not ref or ref.lower().startswith("data:"):
            return None
        path = ref.split("#", 1)[0].split("?", 1)[0]
        if not path:
            return None
        if base.startswith("app:") or (ref.startswith("/") and not ref.startswith("//")):
            return self._app(base, path)
        if _NOT_RELATIVE.match(ref):
            return None
        key = posixpath.normpath(posixpath.join(posixpath.dirname(base), unquote(path)))
        if key in (".", "..") or key.startswith(("../", "/")):
            return None
        try:
            served = artifact_store.resolve_in(self.entry, self.manifest, key)
        except (artifact_store.NotServed, artifact_store.Redirect):
            return None
        return _File(served.path, served.size, served.type, served.blob.read_bytes)

    def _app(self, base: str, path: str) -> _File | None:
        if self.app_asset is None:
            return None
        if not path.startswith("/"):
            if _NOT_RELATIVE.match(path) or not base.startswith("app:"):
                return None
            path = posixpath.normpath(posixpath.join(posixpath.dirname(base[4:]), unquote(path)))
        found = self.app_asset(path)
        if found is None:
            return None
        try:
            size = found.stat().st_size
        except OSError:
            return None
        kind = (
            "text/css"
            if path.endswith(".css")
            else "text/javascript"
            if path.endswith(".js")
            else None
        )
        return _File(f"app:{path}", size, kind, found.read_bytes)

    def read(self, f: _File) -> bytes:
        self.budget.visit()
        return f.read()

    @staticmethod
    def _prefix(f: _File) -> str:
        return f"data:{f.type or 'application/octet-stream'};base64,"

    def data_uri(self, f: _File) -> str:
        prefix = self._prefix(f)
        self.budget.add(len(prefix) + _b64_len(f.size))
        return prefix + base64.b64encode(self.read(f)).decode("ascii")

    def text_and_uri(self, f: _File) -> tuple[bytes, str]:
        """The file's bytes AND its ``data:`` URI from ONE read, both charged before it: the text
        a page inlines plus its download copy (#2508)."""
        prefix = self._prefix(f)
        self.budget.add(f.size + len(prefix) + _b64_len(f.size))
        data = self.read(f)
        return data, prefix + base64.b64encode(data).decode("ascii")

    def text(self, f: _File) -> str:
        self.budget.add(f.size)
        return _decode(self.read(f))


def _css(files: _Files, base: str, text: str, chain: tuple[str, ...] = ()) -> str:
    """CSS with its ``url()``s as ``data:`` URIs and its ``@import``s folded in, resolved against
    ``base`` (the stylesheet's own path)."""

    def sub(m: re.Match) -> str:
        if m.group("u") is not None:
            f = files.find(base, m.group("u"))
            return m.group(0) if f is None else f'url("{files.data_uri(f)}")'
        ref = m.group("iu") if m.group("iu") is not None else m.group("su")
        f = files.find(base, ref)
        if f is None or len(chain) >= MAX_DEPTH:
            return m.group(0)
        if f.key in chain or f.key == base:
            return "/* @import cycle */"
        inner = _css(files, f.key, files.text(f), (*chain, base))
        media = m.group("media").strip()
        return f"@media {media}{{{inner}}}" if media else inner

    return _CSS_TOKEN.sub(sub, text)


def _escape_end(text: str, tag: str) -> str:
    """Inline element content can never close its element early."""
    return re.sub(rf"</({tag})", r"<\\/\1", text, flags=re.IGNORECASE)


def _srcset(files: _Files, base: str, value: str) -> str:
    """``srcset`` with each candidate's URL folded in where it resolves, and every other byte kept.

    Candidates are tokenised as the HTML parser does, never split on every comma: a URL is a run
    of non-space characters (so a ``data:`` URL keeps the comma before its payload), trailing commas
    end it, and its descriptors run to the next comma outside parentheses."""
    out: list[str] = []
    i, n = 0, len(value)
    while i < n:
        j = i
        while j < n and (value[j].isspace() or value[j] == ","):
            j += 1
        out.append(value[i:j])
        i = j
        if i >= n:
            break
        while j < n and not value[j].isspace():
            j += 1
        token = value[i:j]
        url = token.rstrip(",")
        f = files.find(base, url) if url else None
        out.append(files.data_uri(f) if f is not None else url)
        out.append(token[len(url) :])
        i = j
        if len(url) != len(token):
            continue  # trailing commas ended this candidate
        depth = 0
        while j < n and not (value[j] == "," and depth == 0):
            depth += {"(": 1, ")": -1 if depth else 0}.get(value[j], 0)
            j += 1
        out.append(value[i:j])
        i = j
    return "".join(out)


def _tag(tag: str, attrs: list[tuple[str, str | None]], closed: bool) -> str:
    out = [f"<{tag}"]
    for k, v in attrs:
        out.append(f" {k}" if v is None else f' {k}="{html.escape(v, quote=True)}"')
    out.append(" />" if closed else ">")
    return "".join(out)


class _Rewriter(HTMLParser):
    """Records edits to the ORIGINAL text (offset ranges and their replacements), so everything it
    does not touch is copied byte for byte: entities, comments, odd markup."""

    def __init__(self, files: _Files, base: str, source: str) -> None:
        super().__init__(convert_charrefs=False)
        self.files, self.base, self.src = files, base, source
        self._lines = [0] + [i + 1 for i, c in enumerate(source) if c == "\n"]
        self.edits: list[tuple[int, int, str]] = []
        self.deferred: list[str] = []
        self.body_end: int | None = None
        self._open: tuple[str, int, int, str | None] | None = None  # tag, start, content, repl

    def _offset(self) -> int:
        line, col = self.getpos()
        return self._lines[line - 1] + col

    def _url(self, value: str) -> str | None:
        f = self.files.find(self.base, value)
        return None if f is None else self.files.data_uri(f)

    def _start(self, tag: str, attrs: list[tuple[str, str | None]], closed: bool) -> None:
        start = self._offset()
        raw = self.get_starttag_text() or ""
        end = start + len(raw)
        a = dict(attrs)
        if tag == "link" and "stylesheet" in (a.get("rel") or "").lower().split():
            f = self.files.find(self.base, a.get("href") or "")
            if f is not None:
                css = _css(self.files, f.key, self.files.text(f))
                media = f' media="{html.escape(a["media"])}"' if a.get("media") else ""
                style = f"<style{media}>{_escape_end(css, 'style')}</style>"
                self.edits.append((start, end, style))
            return
        if tag == "script" and not closed:
            src = a.get("src")
            kind = (a.get("type") or "").strip().lower()
            f = self.files.find(self.base, src) if src and kind in _CLASSIC_SCRIPT_TYPES else None
            if f is not None:
                keep = [(k, v) for k, v in attrs if k not in ("src", "async", "defer")]
                js = _escape_end(self.files.text(f), "script")
                repl = f"{_tag('script', keep, False)}{js}</script>"
                self._open = ("script", start, end, repl)
                if "defer" in a and "async" not in a:
                    self.deferred.append(repl)
                    self._open = ("script", start, end, "")
            return
        if tag == "style" and not closed:
            self._open = ("style", start, end, None)
        changed = False
        new: list[tuple[str, str | None]] = []
        for k, v in attrs:
            if v is not None and tag in _MEDIA_TAGS and k in _URL_ATTRS:
                url = self._url(v)
                if url is not None:
                    v, changed = url, True
            elif v is not None and tag in _MEDIA_TAGS and k == "srcset":
                nv = _srcset(self.files, self.base, v)
                if nv != v:
                    v, changed = nv, True
            elif v is not None and k == "style" and "url(" in v.lower():
                nv = _css(self.files, self.base, v)
                if nv != v:
                    v, changed = nv, True
            new.append((k, v))
        if changed:
            self.edits.append((start, end, _tag(tag, new, closed or raw.rstrip().endswith("/>"))))

    def handle_starttag(self, tag, attrs):  # noqa: D401 — HTMLParser hook
        self._start(tag, attrs, False)

    def handle_startendtag(self, tag, attrs):
        self._start(tag, attrs, True)

    def handle_endtag(self, tag):
        pos = self._offset()
        if tag == "body" and self.body_end is None:
            self.body_end = pos
        if self._open is None or self._open[0] != tag:
            return
        name, start, content, repl = self._open
        self._open = None
        close = self.src.find(">", pos)
        end = len(self.src) if close < 0 else close + 1
        if name == "script":
            self.edits.append((start, end, repl or ""))
        else:
            css = self.src[content:pos]
            new = _css(self.files, self.base, css)
            if new != css:
                self.edits.append((content, pos, _escape_end(new, "style")))


def _html(files: _Files, base: str, text: str) -> str:
    p = _Rewriter(files, base, text)
    p.feed(text)
    p.close()
    edits = sorted(p.edits)
    if p.deferred:
        at = p.body_end if p.body_end is not None else len(text)
        edits.append((at, at, "".join(p.deferred)))
        edits.sort()
    out, last = [], 0
    for start, end, repl in edits:
        if start < last:  # never overlap a replaced range (malformed markup)
            continue
        out.append(text[last:start])
        out.append(repl)
        last = end
    out.append(text[last:])
    return "".join(out)


def _page(body: str, title: str) -> str:
    return (
        f'<!doctype html><meta charset="utf-8"><title>{html.escape(title)}</title>'
        '<meta name="viewport" content="width=device-width,initial-scale=1">' + body
    )


def media_page(name: str, media: str, uri: str) -> str:
    tag = "video" if media.startswith("video/") else "audio"
    return _page(
        "<style>html,body{margin:0;height:100%;background:#000}"
        "body{display:grid;place-items:center}"
        "audio{width:min(640px,92vw)}video{max-width:100%;max-height:100vh}</style>"
        f'<{tag} controls playsinline preload="metadata" src="{uri}"></{tag}>',
        name,
    )


def image_page(name: str, uri: str) -> str:
    return _page(
        "<style>html,body{margin:0;height:100%}body{display:grid;place-items:center}"
        "img{max-width:100%;max-height:100vh}</style>"
        f'<img src="{uri}" alt="{html.escape(name)}">',
        name,
    )


def text_page(name: str, text: str) -> str:
    return _page(
        "<style>body{margin:0}pre{margin:0;padding:16px 20px;white-space:pre-wrap;"
        "overflow-wrap:anywhere;font:12.5px/1.55 ui-monospace,monospace}</style>"
        f"<pre>{html.escape(text)}</pre>",
        name,
    )


def unsupported_page(name: str, uri: str | None) -> str:
    dl = (
        f'<p><a href="{uri}" download="{html.escape(name)}">Download {html.escape(name)}</a></p>'
        if uri
        else ""
    )
    return _page(
        "<style>body{margin:0;padding:24px;font:14px/1.5 system-ui,sans-serif}</style>"
        f"<p>{html.escape(name)} can’t be previewed through the relay.</p>{dl}",
        name,
    )


def build(
    entry: str | None,
    manifest: dict,
    rel: str,
    *,
    markdown: Callable[[artifact_store.Served, bytes, str], str] | None = None,
    app_asset: Callable[[str], Path | None] | None = None,
    limit: int = MAX_DOCUMENT,
) -> str:
    """The file ``rel`` names in one revision, as one self-contained HTML document. ``markdown``
    renders a ``.md`` file to BattleLab's own page (its app assets found by ``app_asset``). Raises
    `artifact_store.NotServed`, `artifact_store.Redirect` (a directory, as `resolve_in`) or
    `TooLarge`."""
    served = artifact_store.resolve_in(entry, manifest, rel)
    files = _Files(entry, manifest, budget=_Budget(limit))
    f = _File(served.path, served.size, served.type, served.blob.read_bytes)
    media = served.type or ""
    if served.name.lower().endswith(".md") and markdown is not None:
        data, download = files.text_and_uri(f)
        page = markdown(served, data, download)
        app = _Files(entry, manifest, app_asset=app_asset, budget=files.budget)
        doc = _html(app, f"app:/{served.path}", page)
    elif media == "text/html" or served.name.lower().endswith((".html", ".htm")):
        doc = _html(files, served.path, files.text(f))
    elif media.startswith("image/"):
        doc = image_page(served.name, files.data_uri(f))
    elif media.startswith(("audio/", "video/")):
        doc = media_page(served.name, media, files.data_uri(f))
    elif media.startswith("text/") or media in ("application/json", "application/xml"):
        doc = text_page(served.name, files.text(f))
    else:
        doc = unsupported_page(served.name, files.data_uri(f))
    if len(doc.encode("utf-8")) > limit:
        raise TooLarge()
    return doc
