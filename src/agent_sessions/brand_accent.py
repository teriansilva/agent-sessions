"""A brand's accent family as CSS (#2551 W1): the one place a brand changes Nightjar's colours.

A brand may set the accent family only (``brand.COLOR_TOKENS``), per theme, as hex. Everything it
leaves out is **derived** from its accent with the same maths the SPA uses for an operator's own
accent (``web/src/theme/accent.ts``: ``onAccentFor``, ``accentTextFor``, ``hudLineFor``,
``readableAccent``), ported here and held to it by a parity test
(``tests/fixtures/accent_parity.json``, regenerated and checked by ``accentParity.test.ts``).

The server writes the sheet (:func:`sheet`); a brand never supplies CSS, a selector or a ``url()``.
It restates the family under the three selector paths ``tokens.css`` uses (dark, light, and a
device that prefers light on a page with no stored theme), so loaded after ``tokens.css`` it wins
on equal specificity, and an operator's own accent (inline on ``<html>``) still wins over it.

:func:`check` runs when a brand loads: every effective value, explicit or derived, must hold AA
(``on_accent`` on ``accent`` and ``badge_fg`` on ``badge_bg`` ≥ 4.5:1; ``accent_text``, ``brand``
and ``brand_soft`` ≥ 4.5:1 and ``hud`` ≥ 3:1 on every ground of its theme). A brand that fails
is refused, never a page drawn unreadable. This module imports nothing of the app, so ``brand``
can call it while validating.
"""

from __future__ import annotations

from collections.abc import Mapping

#: The stock accent (``tokens.css`` ``--accent``, ``accent.ts`` ``DEFAULT_ACCENT``).
DEFAULT_ACCENT = "#ffb000"
THEMES = ("dark", "light")

# Mirrors of accent.ts (pinned there by contrast.test.ts against tokens.css).
ON_ACCENT_DARK = "#0b0b0d"
ON_ACCENT_LIGHT = "#ffffff"
ACCENT_TEXT_GROUNDS: Mapping[str, tuple[str, tuple[str, ...]]] = {
    "dark": ("#e8e9ec", ("#0d0e10", "#131418", "#1a1c21", "#08090b")),
    "light": ("#14161a", ("#e7e8ea", "#f2f3f5", "#ffffff", "#dfe1e4")),
}
HUD_LINE_GROUNDS: Mapping[str, tuple[str, tuple[str, ...]]] = {
    "dark": ("#e8e9ec", ("#0d0e10", "#131418", "#090a0c")),
    "light": ("#14161a", ("#e7e8ea", "#f2f3f5", "#e4e6e9")),
}
#: The page ground and the plain white a badge's tint is mixed toward, per theme.
_BADGE_TOWARD = {"dark": "#0d0e10", "light": "#ffffff"}

#: CSS custom property per token.
PROPS: Mapping[str, str] = {
    "accent": "--accent",
    "on_accent": "--on-accent",
    "accent_text": "--accent-text",
    "hud": "--hud",
    "brand": "--brand",
    "brand_soft": "--brand-soft",
    "badge_bg": "--badge-bg",
    "badge_fg": "--badge-fg",
}

#: The three selector paths of ``tokens.css`` (and of the generated page tokens), per theme.
_SELECTORS = {
    "dark": ':root,\n:root[data-theme="dark"],\n[data-theme-scope="dark"]',
    "light": ':root[data-theme="light"],\n[data-theme-scope="light"]',
}


class AccentError(ValueError):
    """A brand colour that fails AA; ``field`` names it (``colors.light.accent_text``)."""

    def __init__(self, field: str, message: str) -> None:
        super().__init__(f"{field}: {message}")
        self.field = field
        self.message = message


# ---- the maths (accent.ts) ----------------------------------------------------------------------


def _channels(hex_: str) -> tuple[int, int, int]:
    h = hex_.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def _lin(c: int) -> float:
    v = c / 255
    return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4


def luminance(hex_: str) -> float:
    """WCAG relative luminance of ``#rrggbb``."""
    r, g, b = _channels(hex_)
    return 0.2126 * _lin(r) + 0.7152 * _lin(g) + 0.0722 * _lin(b)


def contrast(a: str, b: str) -> float:
    la, lb = luminance(a), luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def mix(a: str, b: str, share: float) -> str:
    """``a`` mixed toward ``b``: ``share`` of ``a`` (accent.ts ``mixHex``, same rounding)."""
    ca, cb = _channels(a), _channels(b)
    # JS Math.round rounds .5 up; Python's round() is banker's rounding.
    return "#" + "".join(
        f"{int(x * share + y * (1 - share) + 0.5):02x}" for x, y in zip(ca, cb, strict=True)
    )


def on_accent_for(accent: str) -> str:
    """The ink for text on ``accent``: near-black or white, whichever contrasts more."""
    dark = contrast(accent, ON_ACCENT_DARK)
    light = (1 + 0.05) / (luminance(accent) + 0.05)  # white's luminance is 1, as in accent.ts
    return ON_ACCENT_DARK if dark >= light else ON_ACCENT_LIGHT


def readable_accent(accent: str, ink: str, grounds: tuple[str, ...], minimum: float = 4.5) -> str:
    """The accent, or the accent mixed toward ``ink`` by the largest 1% share that holds
    ``minimum`` on every ground (accent.ts ``readableAccent``)."""
    for pct in range(100, 0, -1):
        c = accent if pct == 100 else mix(accent, ink, pct / 100)
        if all(contrast(c, g) >= minimum for g in grounds):
            return c
    return ink


def accent_text_for(accent: str, theme: str) -> str:
    ink, grounds = ACCENT_TEXT_GROUNDS[theme]
    return readable_accent(accent, ink, grounds)


def hud_line_for(accent: str, theme: str) -> str:
    ink, grounds = HUD_LINE_GROUNDS[theme]
    return readable_accent(accent, ink, grounds, 3)


# ---- a brand's family ---------------------------------------------------------------------------


def accent_of(colors: Mapping[str, Mapping[str, str]], theme: str) -> str | None:
    """The brand's accent in ``theme``: its own, else the dark one (a brand that sets one accent
    gets it in both themes, made readable per theme by the derivation), else none."""
    return (colors.get(theme) or {}).get("accent") or (colors.get("dark") or {}).get("accent")


def family(colors: Mapping[str, Mapping[str, str]], theme: str) -> dict[str, str] | None:
    """Every token of the accent family in ``theme``: the brand's own values, the rest derived.
    ``None`` when the brand sets no colour for ``theme`` (nor a dark accent to derive from): the
    built-in values then stand."""
    own = dict(colors.get(theme) or {})
    accent = accent_of(colors, theme)
    if accent is None:
        if not own:
            return None
        accent = DEFAULT_ACCENT
    ink = ACCENT_TEXT_GROUNDS[theme][0]
    out = {"accent": accent}
    out["on_accent"] = own.get("on_accent") or on_accent_for(accent)
    out["accent_text"] = own.get("accent_text") or accent_text_for(accent, theme)
    out["hud"] = own.get("hud") or hud_line_for(accent, theme)
    # The wordmark colour is text: the accent made readable on this theme's grounds (on dark that
    # is the accent itself whenever it already reads, as the stock amber does).
    out["brand"] = own.get("brand") or out["accent_text"]
    out["brand_soft"] = own.get("brand_soft") or (
        mix(out["brand"], "#ffffff", 0.5) if theme == "dark" else mix(out["accent_text"], ink, 0.6)
    )
    out["badge_bg"] = own.get("badge_bg") or mix(
        accent, _BADGE_TOWARD[theme], 0.12 if theme == "dark" else 0.2
    )
    out["badge_fg"] = own.get("badge_fg") or readable_accent(
        out["brand_soft"] if theme == "dark" else accent, ink, (out["badge_bg"],)
    )
    return out


def check(colors: Mapping[str, Mapping[str, str]]) -> None:
    """Refuse a brand whose effective accent family is not readable (see the module docstring)."""
    for theme in THEMES:
        fam = family(colors, theme)
        if fam is None:
            continue
        where = f"colors.{theme}"
        ink = contrast(fam["on_accent"], fam["accent"])
        if ink < 4.5:
            raise AccentError(
                f"{where}.on_accent",
                f"text on the accent {fam['accent']} must contrast at least 4.5:1 ({ink:.2f}:1); "
                "choose another accent or set on_accent",
            )
        _, grounds = ACCENT_TEXT_GROUNDS[theme]
        if any(contrast(fam["accent_text"], g) < 4.5 for g in grounds):
            raise AccentError(
                f"{where}.accent_text", "must contrast at least 4.5:1 on every ground"
            )
        for key in ("brand", "brand_soft"):  # the wordmark and its soft variant are text
            if any(contrast(fam[key], g) < 4.5 for g in grounds):
                raise AccentError(f"{where}.{key}", "must contrast at least 4.5:1 on every ground")
        _, hud_grounds = HUD_LINE_GROUNDS[theme]
        if any(contrast(fam["hud"], g) < 3 for g in hud_grounds):
            raise AccentError(f"{where}.hud", "must contrast at least 3:1 on every ground")
        if contrast(fam["badge_fg"], fam["badge_bg"]) < 4.5:
            raise AccentError(f"{where}.badge_fg", "must contrast at least 4.5:1 on badge_bg")


def _block(selector: str, fam: Mapping[str, str], indent: str = "") -> str:
    body = "".join(f"{indent}  {PROPS[k]}: {fam[k]};\n" for k in PROPS)
    return f"{indent}{selector.replace(chr(10), chr(10) + indent)} {{\n{body}{indent}}}\n"


def sheet(colors: Mapping[str, Mapping[str, str]]) -> str | None:
    """The override sheet for a brand's colours, or ``None`` when it sets none. Values are the
    validated ``#rrggbb`` hex or derived from them: nothing of the brand reaches CSS as text."""
    dark, light = family(colors, "dark"), family(colors, "light")
    if dark is None and light is None:
        return None
    parts = ["/* The brand's accent family (#2551 W1), written by the server. */\n"]
    if dark is not None:
        parts.append(_block(_SELECTORS["dark"], dark))
    if light is not None:
        parts.append(_block(_SELECTORS["light"], light))
        parts.append("@media (prefers-color-scheme: light) {\n")
        parts.append(_block(":root:not([data-theme])", light, "  "))
        parts.append("}\n")
    return "".join(parts)
