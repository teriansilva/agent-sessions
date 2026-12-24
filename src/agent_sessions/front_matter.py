"""The front matter of a SKILL.md, read best effort (#2849): the small part of YAML it uses.

There is no YAML library at run time, and the text comes from strangers, so this reads a bounded
subset and builds nothing else: ``key: value`` maps nested by indentation, ``- item`` lists, flow
lists and maps on one line, block scalars (``|`` and ``>``), plain and quoted scalars that go on in
the next lines. No anchors, aliases, tags or types: every scalar is a string. A line it can't place
is skipped, never an error.
"""

from __future__ import annotations

import re

LINES_MAX = 200
DEPTH_MAX = 6
#: Only the start of a text is looked at: a stranger's 128 KB line must cost nothing.
CHARS_MAX = 32_768
_KEY = re.compile(r"\A([A-Za-z0-9_][\w .-]*|\"[^\"]*\"|'[^']*'):(?:\s+(.*))?\Z")


def block(text: str) -> list[str]:
    """The lines between the opening ``---`` and the closing one; [] without both."""
    lines = text[:CHARS_MAX].split("\n", LINES_MAX + 1)[: LINES_MAX + 1]
    if lines[0].strip() != "---":
        return []
    for i, line in enumerate(lines[1:], 1):
        if line.strip() == "---":
            return [x.rstrip() for x in lines[1:i]]
    return []


def parse(text: str) -> dict:
    lines = [x for x in block(text) if x.strip() and not x.lstrip().startswith("#")]
    value, _ = _node(lines, 0, 0)
    return value if isinstance(value, dict) else {}


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _scalar(raw: str) -> str:
    raw = raw.strip()
    if len(raw) > 1 and raw[0] == raw[-1] and raw[0] in "\"'":
        body = raw[1:-1]
        return body.replace("''", "'") if raw[0] == "'" else re.sub(r"\\([\"\\])", r"\1", body)
    # The lookbehind starts one try per run of spaces, not one per space.
    return re.sub(r"(?<!\s)\s+#.*\Z", "", raw)


def _split(body: str) -> list[str]:
    """A flow collection's items, at commas outside quotes and brackets."""
    out, depth, quote, start = [], 0, "", 0
    for i, c in enumerate(body):
        if quote:
            quote = "" if c == quote else quote
        elif c in "\"'" and not body[start:i].strip():
            quote = c
        elif c in "[{":
            depth += 1
        elif c in "]}":
            depth -= 1
        elif c == "," and depth == 0:
            out.append(body[start:i])
            start = i + 1
    return [x for x in [*out, body[start:]] if x.strip()]


def _flow(raw: str, depth: int) -> object:
    raw = raw.strip()
    if depth < DEPTH_MAX and raw[:1] == "[" and raw[-1:] == "]":
        return [_flow(x, depth + 1) for x in _split(raw[1:-1])]
    if depth < DEPTH_MAX and raw[:1] == "{" and raw[-1:] == "}":
        out = {}
        for item in _split(raw[1:-1]):
            k, sep, v = item.partition(":")
            if sep:
                out[_scalar(k)] = _flow(v, depth + 1)
        return out
    return _scalar(raw)


def _value(raw: str, lines: list[str], i: int, indent: int, depth: int) -> tuple[object, int]:
    """The value after a key or a dash at ``indent``, which may go on in the deeper lines."""
    raw = raw.strip()
    if raw.startswith("#"):
        raw = ""
    if not raw:
        return _node(lines, i, depth + 1, indent) if i < len(lines) else ("", i)
    more = []
    while i < len(lines) and _indent(lines[i]) > indent:
        more.append(lines[i].strip())
        i += 1
    if re.fullmatch(r"[|>][+-]?\d?", raw):
        return " ".join(more), i
    return _flow(" ".join([raw, *more]), depth), i


def _node(lines: list[str], i: int, depth: int, above: int = -1) -> tuple[object, int]:
    """The map or list starting at ``lines[i]``, deeper than ``above`` (a list may sit level with
    its key), and the index after it."""
    if i >= len(lines) or depth > DEPTH_MAX:
        return "", i
    indent = _indent(lines[i])
    is_list = lines[i].lstrip().startswith("- ") or lines[i].strip() == "-"
    if indent < above or (indent == above and not is_list):
        return "", i
    if is_list:
        items: list[object] = []
        while i < len(lines) and _indent(lines[i]) == indent and lines[i].strip()[:1] == "-":
            rest = lines[i].strip()[1:]
            if _KEY.match(rest.strip()):
                # `- name: x` opens a map whose further keys line up under `name`.
                inner = indent + 1 + (len(rest) - len(rest.lstrip()))
                lines = [*lines[:i], " " * inner + rest.strip(), *lines[i + 1 :]]
                value, i = _node(lines, i, depth + 1, indent)
            else:
                value, i = _value(rest, lines, i + 1, indent, depth)
            items.append(value)
        return items, i
    out: dict[str, object] = {}
    while i < len(lines) and _indent(lines[i]) >= indent:
        m = _KEY.match(lines[i].strip()) if _indent(lines[i]) == indent else None
        if m is None:
            i += 1
            continue
        value, i = _value(m[2] or "", lines, i + 1, indent, depth)
        out.setdefault(_scalar(m[1]), value)
    return out, i
