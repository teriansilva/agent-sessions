"""A domain exception's words in the reader's language (#2614 L2, step F).

A store or validator raises its exception with :func:`said` instead of an English string:
``raise ProjectError(said("unknown project", "errorsSessions.projects.unknown"), status=404)``.
As a string the message IS that English, so ``str(e)``, a log line, a test and every in-process
reader (HQ's model, a stored record) read exactly the words they read before. A message only
replaces English it renders to byte for byte (`runs_text.said`); anything else stays the plain
text it was.

The route that turns the exception into a response raises
``api_errors.from_exception(status, e)``: an :class:`api_errors.ApiError` rendered in the
request's language when the exception carries one of these messages (:func:`of`), else the plain
``HTTPException`` with the old English. What another program wrote (an OS error, a third-party
library, an engine's text) is a value of the message at most, never translated.

No package imports at module level: the domain modules that raise these (`prefs`, `projects`,
`ai_providers`) sit under `i18n`'s own imports.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from typing import Any


def said(english: str, msg_id: str, **values: Any) -> str:
    """``english`` as message ``msg_id`` (``errorsSessions.*`` / ``errorsSystem.*``) when it
    renders to exactly that text, else ``english`` itself (`runs_text.said`)."""
    from . import runs_text

    return runs_text.said(english, msg_id, **values)


def said_with(english: str, msg_id: str, name: str, part: object, **values: Any) -> str:
    """:func:`said` for a sentence that embeds another (``part``, as the value ``name``): a
    message only when ``part`` is one of ours that nests nothing (`runs_text.said_with`)."""
    from . import runs_text

    return runs_text.said_with(english, msg_id, name, part, **values)


def of(exc: BaseException) -> str:
    """What ``exc`` says: the message it was raised with when that is one of ours and still its
    whole text, else ``str(exc)`` (plain English)."""
    from . import view_text

    text = str(exc)
    first = exc.args[0] if len(exc.args) == 1 else None
    if view_text._ours(first) and str.__str__(first) == text:
        return first
    return text


def reason(exc: BaseException) -> str:
    """``exc.reason`` (a `runtime_freeze.FreezeFailed`), kept as its message when it is one."""
    from . import view_text

    value = getattr(exc, "reason", None)
    if view_text._ours(value):
        return value
    return str(value)


def said_around(english: str, msg_id: str, name: str, exc: BaseException, **values: Any) -> str:
    """:func:`said` for a lead-in of ours around what ``exc`` says (``"Writing failed — {e}"``):
    its message nested when it is one of ours, else its text as a plain value (an endpoint's or
    another program's words, never translated)."""
    from . import runs_text

    part = of(exc)
    if runs_text.ours(part):
        return said_with(english, msg_id, name, part, **values)
    return said(english, msg_id, **{name: str(part)}, **values)


def _camel(code: str) -> str:
    head, *rest = code.split("_")
    return head + "".join(w[:1].upper() + w[1:] for w in rest)


class Words(Mapping[str, str]):
    """A module's words by code (``{code: english}``, a refusal table the UI shows), each read
    as the message ``<prefix><code in camelCase>`` (#2614 L2 F): ``words[code]`` is :func:`said`,
    so as text it is exactly the English it always was. ``{product}`` names the current brand,
    read at use (`brand.named`); the catalog keeps the token and renders it the same way."""

    def __init__(self, prefix: str, words: Mapping[str, str]) -> None:
        self.prefix = prefix
        self._words = dict(words)

    def id(self, code: str) -> str:
        return self.prefix + _camel(code)

    def english(self, code: str) -> str:
        """The table's own text for ``code`` (``{product}`` unrendered)."""
        return self._words[code]

    def __getitem__(self, code: str) -> str:
        from . import brand

        text = self._words[code]
        if "{product}" in text:
            return said(brand.named(text), self.id(code), product=brand.current().name)
        return said(text, self.id(code))

    def __iter__(self) -> Iterator[str]:
        return iter(self._words)

    def __len__(self) -> int:
        return len(self._words)


#: The longest stored text :func:`recognize` reads back. Our sentences are far shorter; a longer
#: one stays the English it is, so matching (lazy groups between literal words) stays bounded
#: whatever a record holds.
RECOGNIZE_MAX = 1024


def recognize(
    text: object,
    *prefixes: str,
    nested: Mapping[tuple[str, str], tuple[str, ...]] | None = None,
) -> object:
    """``text`` (stored English: a check's step, an update's error) as the message of ours it
    renders to, read back from the English catalog under ``prefixes``; else ``text`` unchanged.

    A stored record keeps its English (T2), so a reader's language comes from matching it against
    our own templates at read: each argument is a substring of that text, a select its case key,
    and a message only stands for text it renders back to byte for byte. A template with a plural,
    or with no words of its own, is never matched. The caller names the ids a record may hold, so
    another program's words are never read as ours.

    An argument is DATA (a name, an id, a host, a path) and stays the literal text it is, unless
    the caller declares it a sentence of ours: ``nested`` maps ``(id prefix, argument)`` to the
    prefixes that one slot is read back from (one level, nothing nested further). A variable
    named like one of our sentences is still its name."""
    from . import runs_text, view_text

    if not isinstance(text, str) or not text or view_text._ours(text):
        return text
    if len(text) > RECOGNIZE_MAX:
        return text
    for mid, rx, groups in _templates(prefixes):
        m = rx.fullmatch(text)
        if m is None:
            continue
        values: dict[str, Any] = {}
        for group, (name, key) in groups.items():
            got = m.group(group)
            if got is None or name in values:
                continue
            if key is not None:
                values[name] = key
            else:
                inner = _slot(nested, mid, name)
                # One level down, only where the caller declared a sentence (an install step
                # inside its failure); every other argument is the data it was written with.
                values[name] = recognize(got, *inner) if inner else got
        # The writer's guard (`runs_text.said`, quietly): the same value checks and the same
        # English equality, so a value read back is admitted exactly as a writer's would be.
        found = runs_text.admit(text, mid, **values)
        if found is not None:
            return found
    return text


def _slot(
    nested: Mapping[tuple[str, str], tuple[str, ...]] | None, mid: str, name: str
) -> tuple[str, ...]:
    """The prefixes argument ``name`` of message ``mid`` is read back from, or ``()`` (data)."""
    for (prefix, arg), inner in (nested or {}).items():
        if arg == name and mid.startswith(prefix):
            return inner
    return ()


_COMPILED: dict[tuple[str, ...], list] = {}


def _templates(prefixes: tuple[str, ...]) -> list:
    """``(id, pattern, groups)`` for every English template under ``prefixes``, compiled once."""
    import re

    from . import i18n

    if prefixes not in _COMPILED:
        out = []
        for mid, src in sorted(i18n._default().messages(i18n.SOURCE).items()):
            if mid.endswith(i18n.NEUTRAL_SUFFIX) or not any(mid.startswith(p) for p in prefixes):
                continue
            try:
                tokens = i18n.compile_message(src)
            except i18n.MessageError:
                continue
            reading = _Reading()
            body = reading.pattern(tokens)
            if body is None or not reading.words:
                continue
            try:
                out.append((mid, re.compile(body), reading.groups))
            except re.error:
                continue
        _COMPILED[prefixes] = out
    return _COMPILED[prefixes]


class _Reading:
    """One template as a regular expression: its words literal, an argument a lazy group (a
    repeat the same text), a select one group per case naming the case key."""

    def __init__(self) -> None:
        self.groups: dict[str, tuple[str, str | None]] = {}
        self.seen: set[str] = set()
        self.words = 0

    def pattern(self, tokens) -> str | None:
        import re

        parts = []
        for tok in tokens:
            if isinstance(tok, str):
                self.words += len(tok.strip())
                parts.append(re.escape(tok))
            elif tok[0] == "arg":
                name = tok[1]
                if name in self.seen:
                    parts.append(f"(?P={name})")
                else:
                    self.seen.add(name)
                    self.groups[name] = (name, None)
                    parts.append(f"(?P<{name}>[\\s\\S]+?)")
            elif tok[0] == "select":
                cases = []
                for key, body in tok[2].items():
                    inner = self.pattern(body)
                    if inner is None:
                        return None
                    group = f"_s{len(self.groups)}"
                    self.groups[group] = (tok[1], key)
                    cases.append(f"(?P<{group}>{inner})")
                parts.append("(?:" + "|".join(cases) + ")")
            else:
                return None  # a plural or its '#'
        return "".join(parts)
