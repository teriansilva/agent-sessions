"""UI language on the server (#2614): the shipped languages, the operator's effective language,
the request language of the pages outside the SPA, and a message resolver over the SAME catalogs
the SPA uses.

The SPA renders its catalogs with Lingui. The server reads the source JSON
(``web/src/locales/<lang>/<namespace>.json``, copied into ``agent_sessions/locales`` by
``web/scripts/emit-locales.mjs``) and resolves the subset of ICU MessageFormat the catalogs may
use: ``{name}``, ``{n, plural, =0 {…} one {…} other {…}}`` with ``#``, ``{x, select, … other {…}}``,
and ``''`` / ``'{…}'`` quoting. ``web/src/locales/.cases.json`` runs against Lingui in Vitest and
against this module in pytest, and the plural/number vector (``.plural-vector.json``) is generated
from the browser's ``Intl``, so the two resolvers cannot drift apart unnoticed.

Rules kept here, not at the call sites:

- A message falls back to English, then to its id. A language that failed to load is English.
- The white-label neutral wording is a sibling key ``<id>_neutral``, preferred when asked for,
  and by default whenever the brand's wording style is ``neutral`` (#2551 W4,
  :func:`neutral_style`).
- Output is TEXT. :func:`t_html` escapes the whole of it for an HTML page; a Jinja template
  escapes ``{{ t(…) }}`` itself.
- Catalogs are parsed once per process and cached; a render reads memory only.
"""

from __future__ import annotations

import functools
import html
import json
import math
import re
from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any

from . import prefs

SOURCE = "en"
AUTO = "auto"
NEUTRAL_SUFFIX = "_neutral"

_HERE = Path(__file__).resolve().parent / "locales"


# --------------------------------------------------------------------------------------------
# Shipped languages


@functools.cache
def _languages(root: Path = _HERE) -> tuple[dict[str, Any], ...]:
    try:
        rows = json.loads((root / "languages.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        rows = []
    out = tuple(r for r in rows if isinstance(r, dict) and isinstance(r.get("code"), str))
    return out or ({"code": SOURCE, "name": "English", "beta": False},)


def shipped(root: Path = _HERE) -> tuple[str, ...]:
    """The language codes this build ships, English first."""
    return tuple(r["code"] for r in _languages(root))


def is_shipped(code: object, root: Path = _HERE) -> bool:
    return isinstance(code, str) and code in shipped(root)


def is_choice(value: object) -> bool:
    """A valid ``ui_language`` pref: ``auto`` or a shipped code."""
    return value == AUTO or is_shipped(value)


def effective_language() -> str:
    """The language for work no browser is attached to (push, background prompts, server pages):
    an explicit ``ui_language`` wins; with ``auto``, the language the operator's own signed-in app
    last resolved from its browser; before any app has reported, English."""
    choice = prefs.get_ui_language()
    if choice != AUTO:
        return choice
    reported = prefs.get_ui_language_effective()
    return reported if is_shipped(reported) else SOURCE


# --------------------------------------------------------------------------------------------
# Accept-Language (pre-login pages)

_MAX_HEADER = 512
_MAX_ENTRIES = 16
_TAG = re.compile(r"^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$|^\*$")


def parse_accept_language(header: str | None) -> list[str]:
    """The language tags of an ``Accept-Language`` header, best first. Bounded: the header is cut
    at 512 characters and 16 entries; malformed entries and ``q=0`` are dropped."""
    if not header:
        return []
    ranked: list[tuple[float, int, str]] = []
    for pos, part in enumerate(header[:_MAX_HEADER].split(",")[:_MAX_ENTRIES]):
        tag, _, params = part.strip().partition(";")
        tag = tag.strip()
        if not _TAG.match(tag) or tag == "*":
            continue
        q = 1.0
        for p in params.split(";"):
            k, _, v = p.strip().partition("=")
            if k.strip().lower() == "q":
                try:
                    q = float(v)
                except ValueError:
                    q = -1.0
        if 0 < q <= 1 and math.isfinite(q):
            ranked.append((-q, pos, tag))
    return [tag for _, _, tag in sorted(ranked)]


def best_match(tags: list[str], root: Path = _HERE) -> str | None:
    """The first shipped language among ``tags``: an exact code (``pt-BR``), else its primary
    subtag (``de-AT`` → ``de``), else a shipped regional variant of it (``pt`` → ``pt-BR``)."""
    codes = shipped(root)
    lower = {c.lower(): c for c in codes}
    for tag in tags:
        t = tag.lower()
        if t in lower:
            return lower[t]
        primary = t.split("-", 1)[0]
        if primary in lower:
            return lower[primary]
        for c in codes:
            if c.lower().split("-", 1)[0] == primary:
                return c
    return None


def page_language(accept_language: str | None) -> str:
    """The language of a page served before sign-in: the operator's explicit choice when there is
    one, else the visitor's browser (``Accept-Language``), else English."""
    choice = prefs.get_ui_language()
    if choice != AUTO:
        return choice
    return best_match(parse_accept_language(accept_language)) or SOURCE


def visitor_language(accept_language: str | None) -> str:
    """The language of what a VISITOR reads (a public link's page or API error): their browser's
    first shipped language, else English. Never the operator's choice: a visitor isn't them."""
    return best_match(parse_accept_language(accept_language)) or SOURCE


# --------------------------------------------------------------------------------------------
# Plural categories (CLDR cardinal rules for the languages we ship or plan to ship)


def _operands(n: int | float | Decimal) -> tuple[Decimal, int, int, int]:
    """CLDR operands n, i, v, f of a number as JavaScript would print it (``1.0`` is ``1``)."""
    d = abs(_decimal(n))
    if d == d.to_integral_value():
        return d, int(d), 0, 0
    s = format(d.normalize(), "f")
    frac = s.split(".", 1)[1]
    return d, int(d), len(frac), int(frac)


def _million(i: int, v: int) -> bool:
    return v == 0 and i != 0 and i % 1_000_000 == 0


def plural_category(lang: str, n: int | float) -> str:
    """``Intl.PluralRules(lang).select(n)`` for the languages this module knows."""
    base = lang.lower().split("-", 1)[0]
    nn, i, v, _f = _operands(n)
    if base in ("ja", "zh", "ko"):
        return "other"
    if base in ("en", "de", "nl"):
        return "one" if i == 1 and v == 0 else "other"
    if base == "tr":
        return "one" if nn == 1 else "other"
    if base == "it":
        if i == 1 and v == 0:
            return "one"
        return "many" if _million(i, v) else "other"
    if base == "es":
        if nn == 1:
            return "one"
        return "many" if _million(i, v) else "other"
    if base in ("fr", "pt"):  # pt = Brazilian Portuguese, the variant we ship
        if i in (0, 1):
            return "one"
        return "many" if _million(i, v) else "other"
    if base == "pl":
        if i == 1 and v == 0:
            return "one"
        if v == 0 and 2 <= i % 10 <= 4 and not 12 <= i % 100 <= 14:
            return "few"
        if v == 0 and (i != 1 and i % 10 in (0, 1) or 5 <= i % 10 <= 9 or 12 <= i % 100 <= 14):
            return "many"
        return "other"
    return "one" if i == 1 and v == 0 else "other"


# --------------------------------------------------------------------------------------------
# Numbers, as ``Intl.NumberFormat(lang)`` prints them by default (≤ 3 fraction digits)

# decimal separator, group separator, minimum grouping digits
_NUMBER: dict[str, tuple[str, str, int]] = {
    "en": (".", ",", 1),
    "de": (",", ".", 1),
    "fr": (",", " ", 1),
    "es": (",", ".", 2),
    "it": (",", ".", 2),
    "pt": (",", ".", 1),
    "nl": (",", ".", 1),
    "pl": (",", " ", 2),
    "tr": (",", ".", 1),
    "ja": (".", ",", 1),
    "zh": (".", ",", 1),
    "ko": (".", ",", 1),
}


def _decimal(n: int | float) -> Decimal:
    return Decimal(repr(float(n))) if isinstance(n, float) else Decimal(n)


def format_number(lang: str, n: int | float) -> str:
    if isinstance(n, float) and not math.isfinite(n):
        return "NaN" if math.isnan(n) else ("-∞" if n < 0 else "∞")
    dec, grp, min_group = _NUMBER.get(lang.lower().split("-", 1)[0], _NUMBER[SOURCE])
    d = _decimal(n)
    # Intl rounds to 3 fraction digits, half away from zero ("halfExpand")
    q = abs(d).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP)
    whole, _, frac = format(q, "f").partition(".")
    frac = frac.rstrip("0")
    if len(whole) >= 3 + min_group:
        groups = []
        while len(whole) > 3:
            groups.insert(0, whole[-3:])
            whole = whole[:-3]
        whole = grp.join([whole, *groups])
    out = whole + (dec + frac if frac else "")
    return "-" + out if d < 0 and q != 0 else out


# --------------------------------------------------------------------------------------------
# Dates (#2614 L2): a day and a clock as the UI's `lib/i18n/format.ts` shows them. The words and
# orders come from the browser's Intl (`web/scripts/date-patterns.mjs` → `dates.json`), not
# typed in here; `tests/test_i18n.py` holds these two functions to Intl's own output.


@functools.cache
def _dates(root: Path = _HERE) -> dict[str, dict]:
    try:
        rows = json.loads((root / "dates.json").read_text(encoding="utf-8")).get("languages")
    except (OSError, ValueError, AttributeError):
        rows = None
    return rows if isinstance(rows, dict) else {}


def _date_words(lang: str) -> dict | None:
    table = _dates()
    return table.get(lang) or table.get(lang.lower().split("-", 1)[0]) or table.get(SOURCE)


def format_day(lang: str, day: date) -> str:
    """``day`` with its weekday, day, month and year, short (English: ``Thu, 24 Dec 2026``;
    German: ``Do., 24. Dez. 2026``). English is British, as the app's English cards always were."""
    w = _date_words(lang)
    if w is None:
        return day.isoformat()
    return (
        w["day"]
        .replace("{weekday}", w["weekdays"][day.weekday()])
        .replace("{day}", str(day.day))
        .replace("{month}", w["months"][day.month - 1])
        .replace("{year}", str(day.year))
    )


def format_clock(lang: str, hour: int, minute: int) -> str:
    """A time of day as the UI's ``formatTime`` shows it (English and German: ``15:05``)."""
    w = _date_words(lang)
    if w is None:
        return f"{hour:02d}:{minute:02d}"
    h, period = hour, ""
    if w["hour12"]:
        h, period = hour % 12 or 12, w["dayPeriods"][hour >= 12]
    return (
        w["clock"]
        .replace("{hour}", f"{h:02d}" if w["hour2"] else str(h))
        .replace("{minute}", f"{minute:02d}")
        .replace("{dayPeriod}", period)
    )


# --------------------------------------------------------------------------------------------
# The ICU subset


class MessageError(ValueError):
    """A catalog message outside the subset (CI refuses it before it ships)."""


def _parse(src: str, pos: int = 0, in_plural: bool = False, depth: int = 0) -> tuple[list, int]:
    """Parse ``src`` from ``pos`` up to an unbalanced ``}`` or the end. Tokens: ``str``, ``"#"``
    (a ``#`` inside a plural, kept as a marker tuple ``("#",)``), ``("arg", name)``,
    ``("plural", name, {key: tokens})``, ``("select", name, {key: tokens})``."""
    if depth > 8:
        raise MessageError("nested too deep")
    out: list = []
    buf: list[str] = []
    n = len(src)
    while pos < n:
        ch = src[pos]
        if ch == "'":
            if pos + 1 < n and src[pos + 1] == "'":
                buf.append("'")
                pos += 2
                continue
            if pos + 1 < n and (src[pos + 1] in "{}" or (in_plural and src[pos + 1] == "#")):
                end = pos + 1
                while end < n:
                    if src[end] == "'":
                        if end + 1 < n and src[end + 1] == "'":
                            buf.append("'")
                            end += 2
                            continue
                        break
                    buf.append(src[end])
                    end += 1
                pos = end + 1
                continue
            buf.append("'")
            pos += 1
            continue
        if ch == "#" and in_plural:
            if buf:
                out.append("".join(buf))
                buf = []
            out.append(("#",))
            pos += 1
            continue
        if ch == "}":
            break
        if ch == "{":
            if buf:
                out.append("".join(buf))
                buf = []
            tok, pos = _parse_arg(src, pos + 1, depth)
            out.append(tok)
            continue
        buf.append(ch)
        pos += 1
    if buf:
        out.append("".join(buf))
    return out, pos


_NAME = re.compile(r"\s*([A-Za-z_][A-Za-z0-9_]*)\s*")
_KEY = re.compile(r"\s*(=\d+|[A-Za-z_][A-Za-z0-9_]*)\s*")


def _parse_arg(src: str, pos: int, depth: int) -> tuple[tuple, int]:
    m = _NAME.match(src, pos)
    if not m:
        raise MessageError(f"bad argument at {pos}")
    name, pos = m.group(1), m.end()
    if pos < len(src) and src[pos] == "}":
        return ("arg", name), pos + 1
    if pos >= len(src) or src[pos] != ",":
        raise MessageError(f"bad argument {name!r}")
    m = _NAME.match(src, pos + 1)
    if not m or m.group(1) not in ("plural", "select"):
        raise MessageError(f"unsupported argument type in {name!r}")
    kind, pos = m.group(1), m.end()
    if pos >= len(src) or src[pos] != ",":
        raise MessageError(f"{kind} {name!r} has no cases")
    pos += 1
    cases: dict[str, list] = {}
    while True:
        while pos < len(src) and src[pos].isspace():
            pos += 1
        if pos < len(src) and src[pos] == "}":
            pos += 1
            break
        m = _KEY.match(src, pos)
        if not m or m.end() >= len(src) or src[m.end()] != "{":
            raise MessageError(f"bad case in {name!r}")
        key = m.group(1)
        body, pos = _parse(src, m.end() + 1, in_plural=kind == "plural", depth=depth + 1)
        if pos >= len(src) or src[pos] != "}":
            raise MessageError(f"unclosed case {key!r} in {name!r}")
        cases[key[1:] if key.startswith("=") else key] = body
        pos += 1
    if "other" not in cases:
        raise MessageError(f"{kind} {name!r} needs an 'other' case")
    return (kind, name, cases), pos


@functools.lru_cache(maxsize=4096)
def compile_message(src: str) -> tuple:
    tokens, pos = _parse(src)
    if pos != len(src):
        raise MessageError(f"unbalanced '}}' at {pos}")
    return tuple(tokens)


def _render(tokens, lang: str, values: dict, number: float | None = None) -> str:
    """Lingui's interpolation, step for step: ``{x}`` is ``String(x)`` (nothing for null), a plural
    takes the exact case, then the category, then ``other``, and ``#`` is the locale's number."""
    out: list[str] = []
    for tok in tokens:
        if isinstance(tok, str):
            out.append(tok)
        elif tok[0] == "#":
            out.append(format_number(lang, number) if number is not None else "#")
        elif tok[0] == "arg":
            v = values.get(tok[1])
            if v is not None:
                out.append(_js_string(v))
        elif tok[0] == "plural":
            v = values.get(tok[1])
            n = float("nan") if not isinstance(v, int | float) or isinstance(v, bool) else v
            cases = tok[2]
            body = cases.get(_js_string(n)) if v is not None else None
            if body is None:
                body = cases.get(plural_category(lang, n) if math.isfinite(n) else "other")
            if body is None:
                body = cases["other"]
            out.append(_render(body, lang, values, n))
        else:  # select
            v = values.get(tok[1])
            body = tok[2].get(_js_string(v)) if v is not None else None
            out.append(_render(tok[2]["other"] if body is None else body, lang, values, number))
    return "".join(out)


def _js_string(v: object) -> str:
    """``String(v)`` as JavaScript prints numbers and booleans."""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, float):
        if v.is_integer() and abs(v) < 1e21:
            return str(int(v))
        return repr(v)
    return str(v)


# --------------------------------------------------------------------------------------------
# Catalogs


class Catalogs:
    """The catalogs under one root (``<root>/<lang>/<namespace>.json``), loaded lazily, once."""

    def __init__(self, root: Path = _HERE) -> None:
        self.root = root
        self._cache: dict[str, dict[str, str]] = {}

    def messages(self, lang: str) -> dict[str, str]:
        if lang not in self._cache:
            merged: dict[str, str] = {}
            d = self.root / lang
            if d.is_dir() and re.fullmatch(r"[A-Za-z]{2,3}(?:-[A-Za-z0-9]+)?", lang):
                for f in sorted(d.glob("*.json")):
                    try:
                        data = json.loads(f.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue  # a broken file is English, never an error page
                    if isinstance(data, dict):
                        for k, v in data.items():
                            if isinstance(k, str) and isinstance(v, str):
                                merged[f"{f.stem}.{k}"] = v
            self._cache[lang] = merged
        return self._cache[lang]

    def t(
        self, lang: str, msg_id: str, values: dict | None = None, *, neutral: bool | None = None
    ) -> str:
        if neutral is None:
            neutral = neutral_style()
        own, en = self.messages(lang), self.messages(SOURCE)

        def lookup(key: str) -> tuple[str, str] | None:
            if key in own:
                return lang, own[key]
            if key in en:
                return SOURCE, en[key]
            return None

        found = (lookup(msg_id + NEUTRAL_SUFFIX) if neutral else None) or lookup(msg_id)
        if found is None:
            return msg_id
        src_lang, src = found
        try:
            tokens = compile_message(src)
        except MessageError:
            if src_lang == SOURCE:
                return msg_id
            return self.t(SOURCE, msg_id, values, neutral=neutral)
        values = values or {}
        if "product" not in values and "{product" in src:
            values = {**values, "product": product_name()}
        return _render(tokens, lang, values)


@functools.cache
def _default() -> Catalogs:
    return Catalogs()


def neutral_style() -> bool:
    """Whether the running brand's wording style is ``neutral`` (#2551 W4): the default of every
    lookup here, so server copy follows the same style as the SPA's ``setNeutralWording``."""
    from . import brand  # lazy: brand reads prefs, which reads this module lazily too

    return brand.current().wording == "neutral"


def product_name() -> str:
    """The product's name (#2551 W1): what ``{product}`` says in a message when the caller passes
    no ``product`` of its own, so every server message may name the product."""
    from . import brand  # lazy, as in neutral_style

    return brand.current().name


def known(msg_id: str) -> bool:
    """Whether the English catalog holds ``msg_id``: a stored id from an older build may not."""
    return msg_id in _default().messages(SOURCE)


def translated(lang: str, msg_id: str) -> bool:
    """Whether ``lang``'s own catalog holds ``msg_id`` (else :func:`t` falls back to English)."""
    return msg_id in _default().messages(lang)


def t(lang: str, msg_id: str, values: dict | None = None, *, neutral: bool | None = None) -> str:
    """A message as text, in ``lang``, falling back to English and then to its id. ``neutral``
    defaults to the brand's wording style (:func:`neutral_style`), and ``{product}`` to the
    brand's name (:func:`product_name`); a ``product`` value the caller passes wins."""
    return _default().t(lang, msg_id, values, neutral=neutral)


def t_html(
    lang: str, msg_id: str, values: dict | None = None, *, neutral: bool | None = None
) -> str:
    """:func:`t`, escaped for an HTML page built by hand (Jinja templates escape themselves)."""
    return html.escape(t(lang, msg_id, values, neutral=neutral))


#: The elements a message's ``<0>…</0>`` tags may become on a server page (the SPA's `rich`
#: convention). A closed set: a catalog can choose emphasis, never an attribute or a link.
MARKUP_TAGS = frozenset({"b", "strong", "em", "code"})
_RICH = re.compile(r"<(\d)>(.*?)</\1>", re.S)


def t_markup(
    lang: str,
    msg_id: str,
    tags: tuple[str, ...],
    *,
    neutral: bool | None = None,
) -> str:
    """:func:`t` as HTML, with ``<n>…</n>`` in the message turned into ``tags[n]`` (one of
    :data:`MARKUP_TAGS`). Every other character is escaped; an unnamed pair keeps just its text.
    It takes no values: a value could carry a ``<0>`` of its own, and only the catalog may."""
    for tag in tags:
        if tag not in MARKUP_TAGS:
            raise ValueError(f"not a markup tag: {tag!r}")
    text = t(lang, msg_id, neutral=neutral)
    out: list[str] = []
    pos = 0
    for m in _RICH.finditer(text):
        out.append(html.escape(text[pos : m.start()]))
        n, inner = int(m.group(1)), html.escape(m.group(2))
        out.append(f"<{tags[n]}>{inner}</{tags[n]}>" if n < len(tags) else inner)
        pos = m.end()
    out.append(html.escape(text[pos:]))
    return "".join(out)
