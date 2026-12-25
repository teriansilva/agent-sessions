"""Read ONE mail someone else wrote, in a process of its own (#2869).

`connector_imap` runs this file as ``python -I mail_parse.py read | part <n>`` with the message on
stdin, an empty environment and hard CPU and memory limits (`limits`, set here before a byte is
read). The standard library's MIME and HTML parsers have inputs that take quadratic time or deep
recursion, and a thread can't be stopped; a process can. Standard library only, no import of the
package, no network, no file.

``read`` prints one JSON object: the claimed headers, the text and the attachments' names, types
and sizes. ``part <n>`` prints one line of JSON, attachment ``n``'s name, and then its bytes. Exit
status 3 means "this mail can't be read here"; anything else but 0 is a crash or a limit, which
reads the same.

**Text.** Every ``text/plain`` part that is not an attachment, joined; only without one, the HTML
parts as text. HTML loads nothing: tags, scripts and styles go, text its own inline style hides is
left out, and a link shows its target beside its words, so what HQ reads is what a person sees.

**Nothing leaves here with its end cut off.** The caller looks for secrets in the WHOLE value before
it shortens one, and half a secret is one it can't recognise. So a header, a name, a link or a text
over its limit is replaced (:data:`TOO_LONG`) or left out, never shortened. The one exception is a
text over `TEXT_MAX`, whose cut lies far behind the part the caller ever shows, and says so.
"""

from __future__ import annotations

import email
import email.header
import email.policy
import json
import re
import resource
import sys
from html.parser import HTMLParser

CPU_S = 10
MEMORY = 768 * 1024 * 1024
#: Message bytes read from stdin; the caller's own cap is lower.
INPUT_MAX = 24 * 1024 * 1024
#: Multipart containers and embedded messages a mail may nest: more is refused unread.
CONTAINERS_MAX = 60
PARTS_MAX = 200
ATTACHMENTS_MAX = 50
TEXT_MAX = 60_000
HTML_MAX = 2 * 1024 * 1024
HEADER_MAX = 4_000
LINK_MAX = 2_000
#: What stands for a value that is over its limit.
TOO_LONG = "(too long to show)"
UNREADABLE = 3

_CONTAINER_RE = re.compile(rb"(?im)^content-type:[ \t\r\n]*(?:multipart|message)/")
_HIDDEN_RE = re.compile(
    r"display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d]*[1-9])"
    r"|opacity\s*:\s*0(?![.\d]*[1-9])",
    re.IGNORECASE,
)
_VOID = frozenset(
    {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source",
     "track", "wbr"}
)  # fmt: skip
_BLOCK = frozenset(
    {"address", "article", "blockquote", "br", "div", "dd", "dl", "dt", "footer", "h1", "h2",
     "h3", "h4", "h5", "h6", "header", "hr", "li", "ol", "p", "pre", "section", "table", "tr",
     "ul"}
)  # fmt: skip
_DROP = frozenset({"script", "style", "head", "title", "template", "noscript", "object", "svg"})


class Unreadable(Exception):
    pass


def limits() -> None:
    resource.setrlimit(resource.RLIMIT_CPU, (CPU_S, CPU_S))
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY, MEMORY))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))


def clean(text: str) -> str:
    """Printable text with line ends and tabs: control and invisible formatting characters go."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return "".join(c for c in text if c in "\n\t" or c.isprintable() or c == "\u00a0")


def one_line(text: str) -> str:
    return " ".join(clean(text).split())


def header(msg, name: str) -> str:
    raw = msg.get(name)
    if raw is None:
        return ""
    raw = str(raw)
    if len(raw) > HEADER_MAX:
        return TOO_LONG
    out = []
    try:
        for part, charset in email.header.decode_header(raw):
            out.append(decode(part, charset) if isinstance(part, bytes) else part)
    except (ValueError, email.errors.HeaderParseError):
        out = [raw]
    return one_line("".join(out))


def decode(raw: bytes, charset: str | None) -> str:
    for name in (charset, "utf-8"):
        try:
            if name:
                return raw.decode(name)
        except (LookupError, UnicodeError, ValueError):
            continue
    return raw.decode("latin-1")


class Text(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.out: list[str] = []
        self.size = 0
        #: Open tags as ``(tag, hidden)``; text counts only while nothing open hides it.
        self.stack: list[tuple[str, bool]] = []
        self.hidden = 0
        self.links: list[tuple[str, int]] = []
        self.dropped = False
        self.cut = False

    def put(self, s: str) -> None:
        if self.size < TEXT_MAX * 2:
            self.out.append(s)
            self.size += len(s)
        else:
            self.cut = True

    def handle_starttag(self, tag, attrs) -> None:
        a = {k: v or "" for k, v in attrs}
        if tag in _BLOCK:
            self.put("\n")
        if tag in _VOID:
            return
        hide = tag in _DROP or "hidden" in a or bool(_HIDDEN_RE.search(a.get("style", "")[:2000]))
        if len(self.stack) >= 2000:
            raise Unreadable
        self.stack.append((tag, hide))
        self.hidden += hide
        if tag == "a":
            href = a.get("href", "").strip()
            self.links.append((href if len(href) <= LINK_MAX else "", len(self.out)))

    def handle_startendtag(self, tag, attrs) -> None:
        if tag in _BLOCK:
            self.put("\n")

    def handle_endtag(self, tag) -> None:
        if not any(t == tag for t, _ in self.stack):
            return
        while self.stack:
            t, hide = self.stack.pop()
            self.hidden -= hide
            if t == "a" and self.links:
                href, at = self.links.pop()
                shown = "".join(self.out[at:]).strip()
                if href.lower().startswith(("http://", "https://", "mailto:")) and href != shown:
                    if not self.hidden and not hide:
                        self.put(f" ({href})")
            if t == tag:
                break
        if tag in _BLOCK:
            self.put("\n")

    def handle_data(self, data) -> None:
        if self.hidden:
            if data.strip() and not any(t in _DROP for t, _ in self.stack):
                self.dropped = True
            return
        self.put(re.sub(r"\s+", " ", data))


def html_text(raw: str) -> tuple[str, bool]:
    p = Text()
    p.feed(raw[:HTML_MAX])
    p.close()
    lines = [" ".join(line.split()) for line in clean("".join(p.out)).split("\n")]
    text = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    if (p.cut or len(raw) > HTML_MAX) and len(text) <= TEXT_MAX:
        text = TOO_LONG  # its end was cut where the caller could show it
    return text, p.dropped


def parse(raw: bytes):
    if len(_CONTAINER_RE.findall(raw)) > CONTAINERS_MAX:
        raise Unreadable
    return email.message_from_bytes(raw, policy=email.policy.compat32)


def leaves(msg):
    """The parts that carry content, in order. An embedded mail is one part: its own parts are its
    own business."""
    out, todo = [], [msg]
    while todo:
        part = todo.pop(0)
        if part.get_content_maintype() == "multipart" and part.is_multipart():
            todo[:0] = part.get_payload()
        else:
            out.append(part)
        if len(out) + len(todo) > PARTS_MAX:
            raise Unreadable
    return out


def filename(part) -> str:
    if any(len(str(part.get(h, ""))) > HEADER_MAX for h in ("content-disposition", "content-type")):
        return ""
    name = part.get_filename()
    if not name:
        return ""
    try:
        name = "".join(
            decode(p, c) if isinstance(p, bytes) else p for p, c in email.header.decode_header(name)
        )
    except (ValueError, email.errors.HeaderParseError):
        pass
    return one_line(name)


def is_body(part) -> bool:
    kind = part.get_content_type()
    disposition = str(part.get("content-disposition", ""))[:200].strip().lower()
    return (
        kind in ("text/plain", "text/html")
        and not disposition.startswith("attachment")
        and not filename(part)
    )


def body_bytes(part) -> bytes:
    if part.get_content_maintype() == "message":
        inner = part.get_payload()
        if isinstance(inner, list) and inner:
            return inner[0].as_bytes()
    data = part.get_payload(decode=True)
    return data if isinstance(data, bytes) else b""


def attachments(msg) -> list:
    return [p for p in leaves(msg) if not is_body(p)][:ATTACHMENTS_MAX]


def read(raw: bytes) -> dict:
    msg = parse(raw)
    parts = leaves(msg)
    bodies = [p for p in parts if is_body(p)]
    plain = [p for p in bodies if p.get_content_type() == "text/plain"]
    text, hidden, kind = "", False, "plain"
    if any(body_bytes(p).strip() for p in plain):
        text = "\n\n".join(clean(decode(body_bytes(p), charset(p))).strip() for p in plain)
    else:
        kind = "html"
        said = [
            html_text(decode(body_bytes(p), charset(p)))
            for p in bodies
            if p.get_content_type() == "text/html"
        ]
        text = "\n\n".join(t for t, _ in said)
        hidden = any(h for _, h in said)
    files = [p for p in parts if not is_body(p)]
    return {
        "from": header(msg, "from"),
        "to": header(msg, "to"),
        "cc": header(msg, "cc"),
        "subject": header(msg, "subject"),
        "date": header(msg, "date"),
        "text": text[:TEXT_MAX],
        "text_cut": len(text) > TEXT_MAX,
        "text_kind": kind,
        "hidden_text": hidden,
        "attachments": [
            {
                "index": n,
                "name": filename(p) or f"attachment-{n + 1}",
                "type": mime if len(mime := one_line(p.get_content_type())) <= 100 else TOO_LONG,
                "size": len(body_bytes(p)),
            }
            for n, p in enumerate(files[:ATTACHMENTS_MAX])
        ],
        "attachments_total": len(files),
    }


def charset(part) -> str | None:
    if len(str(part.get("content-type", ""))) > HEADER_MAX:
        return None
    c = part.get_content_charset()
    # A codec that is not a text encoding ("zip", "rot13", "idna") is no charset.
    return c if c and re.fullmatch(r"[A-Za-z0-9._:-]{1,40}", c) else None


def headers(raw: bytes) -> dict:
    """The five shown headers of a header block alone (a listing's row)."""
    msg = email.message_from_bytes(raw, policy=email.policy.compat32)
    return {k: header(msg, k) for k in ("from", "to", "subject", "date")}


def main(argv: list[str]) -> int:
    limits()
    raw = sys.stdin.buffer.read(INPUT_MAX + 1)
    if len(raw) > INPUT_MAX:
        return UNREADABLE
    try:
        if argv == ["read"]:
            sys.stdout.write(json.dumps(read(raw)))
        elif argv == ["headers"]:
            sys.stdout.write(json.dumps([headers(bytes.fromhex(h)) for h in json.loads(raw)]))
        elif len(argv) == 2 and argv[0] == "part" and argv[1].isdigit():
            files = attachments(parse(raw))
            n = int(argv[1])
            if n >= len(files):
                return UNREADABLE
            name = json.dumps(filename(files[n]) or f"attachment-{n + 1}")
            sys.stdout.buffer.write(name.encode() + b"\n" + body_bytes(files[n]))
        else:
            return 2
    except (Unreadable, RecursionError, MemoryError):
        return UNREADABLE
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
