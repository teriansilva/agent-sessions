"""The brand (#2551 W0): which edition this instance runs, and who it says it is.

One stock build serves two editions. ``battlelab`` (the default, nothing set) is BattleLab exactly
as it ships. ``whitelabel`` (``AGENT_SESSIONS_EDITION=whitelabel``, or Settings → About → Edition
when the environment sets none: :func:`edition_source`, #2858) lets the operator give the
instance its own name, logo, accent colours, links, HQ contacts and wording, on the unchanged
Nightjar design. The brand comes from three layers, later wins::

    built-in BattleLab defaults < brand pack (AGENT_SESSIONS_BRAND_DIR) < in-app edits (state)

Both non-built-in layers are the SAME format, a directory with ``brand.toml`` and its files, so
there is one parser and one validator. The merged result is validated and frozen ONCE into an
immutable :class:`Brand` snapshot with a content ``hash``. Nothing on a request or session path
parses brand data: callers read :func:`current`.

**Fail closed.** An invalid pack (deployment config) refuses start-up and names the field. A
stored in-app brand that no longer validates (a validator tightened by an upgrade) does NOT brick
the instance: it starts with the layers below it, the no-phone-home switch stays ON, and
``Brand.problem`` names the field for an admin banner.

**No phone-home.** A renamed instance, or one with a pack mounted, never reaches a BattleLab-run
service (relay, galleries, catalogs, freshness, plugin feed, update and changelog checks,
analytics, public docs): :attr:`Brand.battlelab_services` is False and every such client asks
:func:`require_battlelab_service` before it connects. ``tests/test_brand.py`` holds every module
that names a BattleLab-run host to that rule.

**Licence.** The code is AGPL-3.0-or-later and ``TRADEMARK.md`` reserves the name and logo: a
renamed brand must name its ``source_url``, always keeps the "based on BattleLab" attribution, and
may not carry BattleLab's own kit.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import logging
import os
import re
import stat
import struct
import tempfile
import tomllib
from collections.abc import Iterator, Mapping
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from types import MappingProxyType
from typing import Any
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET

from . import brand_accent

log = logging.getLogger("agent_sessions.brand")

EDITION_ENV = "AGENT_SESSIONS_EDITION"
BRAND_DIR_ENV = "AGENT_SESSIONS_BRAND_DIR"
#: Where the in-app edits live (W2 writes it; W0 only reads it). Overridable for tests.
STATE_DIR_ENV = "AGENT_SESSIONS_BRAND_STATE"

BATTLELAB = "battlelab"
WHITELABEL = "whitelabel"
EDITIONS: tuple[str, ...] = (BATTLELAB, WHITELABEL)

BUILTIN_NAME = "BattleLab"
WORDING_STYLES: tuple[str, ...] = ("battlelab", "neutral")

#: The accent-family tokens a brand may set, per theme. Nothing else of Nightjar is brandable:
#: no grounds, no status colours, no CSS (operator, 2026-12-14: Nightjar is always the base).
COLOR_TOKENS: tuple[str, ...] = (
    "accent",
    "on_accent",
    "accent_text",
    "hud",
    "brand",
    "brand_soft",
    "badge_bg",
    "badge_fg",
)
THEMES: tuple[str, ...] = ("dark", "light")

#: Field limits (characters).
NAME_MAX = 48
TAGLINE_MAX = 80
ID_MAX = 40

#: Kit roles → the file stem in ``kit/`` and the aspect-ratio window its viewBox must fall into.
KIT_ROLES: Mapping[str, tuple[str, float, float]] = MappingProxyType(
    {
        "lockup_dark": ("kit/lockup-dark", 2.0, 12.0),
        "lockup_light": ("kit/lockup-light", 2.0, 12.0),
        "mark": ("kit/mark", 0.8, 1.25),
    }
)
#: The link-preview image (OG/Twitter card), raster only.
OG_STEM = "og"
SVG_MAX_BYTES = 256 * 1024
#: A logo is a few hundred shapes; these bound what one SVG may cost to clean at start-up.
SVG_MAX_ELEMENTS = 4000
SVG_MAX_DEPTH = 32
RASTER_MAX_BYTES = 2 * 1024 * 1024
#: Everything a brand may carry, files included (W3 portraits count against it too).
BRAND_MAX_BYTES = 40 * 1024 * 1024

#: HQ contacts the brand brings (#2634 W3), beside or instead of the Generals.
CONTACTS_MAX = 12
CONTACT_NAME_MAX = NAME_MAX
CONTACT_ROLE_MAX = 60
PERSONALITY_MAX = 2000
CONTACT_VOICE_MAX = 120
#: The call voice's speaking speed, the same window the call settings allow.
CALL_SPEED_MIN, CALL_SPEED_MAX = 0.75, 1.5
#: A portrait is a still (no SVG: nothing a browser could run); the loop a short video.
PORTRAIT_MAX_BYTES = RASTER_MAX_BYTES
LOOP_MAX_BYTES = 8 * 1024 * 1024
PORTRAIT_TYPES: Mapping[str, str] = MappingProxyType(
    {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
)
LOOP_TYPES: Mapping[str, str] = MappingProxyType({"video/webm": "webm", "video/mp4": "mp4"})
#: A contact's media, by kind: the stem of its file in ``hq/<id>/`` and what it may be.
CONTACT_MEDIA: Mapping[str, tuple[Mapping[str, str], int]] = MappingProxyType(
    {"portrait": (PORTRAIT_TYPES, PORTRAIT_MAX_BYTES), "loop": (LOOP_TYPES, LOOP_MAX_BYTES)}
)
#: The directory a layer keeps its contacts' media in.
HQ_DIR = "hq"

#: The :func:`kit_fingerprint` of every file of BattleLab's own logo kit (``web/src/brand/*.svg``).
#: A renamed brand may not carry one of them (TRADEMARK.md). Pinned against the files by
#: tests/test_brand.py.
BUILTIN_KIT_SHA256: frozenset[str] = frozenset(
    {
        "f5399d41e327080b960b548d401532a5fdf4c706c1a891cfa3cf0b7f397e98c7",
        "a6f7b7093f8a778f553b2f6adbf241860d3c55a40ae4b2548cfd807f4c034166",
        "aa7e4cd5f497b6339eb5cac0b613a9f7efbd1f684d56c23a233bf20bafd5e54b",
        "9256dd14b5bd126fed945ee0caca31d0515acc016bbf368f917892c6a7100746",
        "886487ca7a74cf025f26d504453970e15f5f2429c42c6f5bc41765ec46642591",
        "f83aa8c9c0ba5d0f89558da8bda0ce58e9f9c0819047c7b1256e09367dde179b",
        "d7db51e1fc73a22e39aef802b053766594883d50b1a2c35df20fedb7e1d4222f",
        "b324c77e2a5ece6590dd850622eb8c32420754dc19fbf8a938eee8910ec97a5f",
        "f8d18f370e80aad2da2c6ac69e23f4aa8251b09fcbb79b93f03ab56f04a00461",
    }
)

#: Hosts BattleLab itself runs. A renamed instance never connects to any of them.
_BATTLELAB_HOST_SUFFIXES: tuple[str, ...] = ("superstatus.io", "battlelabos.com")
#: Code and release locations BattleLab publishes from (a GitHub path prefix, not a whole host).
_BATTLELAB_GITHUB_OWNERS: tuple[str, ...] = ("teriansilva",)


class BrandError(ValueError):
    """The brand does not validate. ``field`` names what failed, for the log and the admin UI."""

    def __init__(self, field_name: str, message: str) -> None:
        super().__init__(f"brand: {field_name}: {message}")
        self.field = field_name
        self.message = message


class ServiceOff(RuntimeError):
    """A BattleLab-run service was asked for in an instance that must not reach one."""

    def __init__(self, service: str) -> None:
        super().__init__(f"{service} is not available in this edition")
        self.service = service


@dataclass(frozen=True)
class TrustFile:
    """One of the pack's trust roots (W6): the bytes read ONCE when the snapshot was built, and
    their fingerprint (the first 16 hex digits of their SHA-256), which About shows and which keys
    the trust state a feature keeps for this publisher."""

    name: str
    data: bytes
    fingerprint: str
    #: Root owns the pack folder, ``trust/`` and this file, so not even the service user can change
    #: it. About shows a note when this is False (W7 documents how).
    protected: bool = False


@dataclass(frozen=True)
class Links:
    site: str = ""
    docs: str = ""
    support: str = ""
    source_url: str = ""


@dataclass(frozen=True)
class Asset:
    """One validated brand file: the bytes to serve, their sniffed type and their sha256."""

    data: bytes
    mime: str
    sha256: str


@dataclass(frozen=True)
class HqContact:
    """One HQ contact the brand brings (W3). Its media are ``Brand.assets`` entries keyed
    :func:`contact_asset`; its personality is the operator's own text, which ``hq_contacts`` wraps
    in the fixed persona frame."""

    id: str
    name: str
    role: str
    personality: str
    #: ``woman`` or ``man``: the call voice when ``voice`` is unset or the TTS server lacks it.
    voice_group: str
    voice: str
    call_style: str
    call_speed: float


def contact_asset(contact_id: str, kind: str) -> str:
    """The ``Brand.assets`` key of a contact's ``portrait`` or ``loop``."""
    return f"{HQ_DIR}/{contact_id}/{kind}"


@dataclass(frozen=True)
class Brand:
    edition: str
    id: str
    name: str
    short_name: str
    tagline: str
    links: Links
    #: Where a feature goes instead of BattleLab's service (W6); ask through :func:`endpoint`.
    endpoints: Mapping[str, str]
    #: ``{"dark": {token: "#rrggbb"}, "light": {...}}``, only what the brand set.
    colors: Mapping[str, Mapping[str, str]]
    wording: str
    hq_generals: bool
    hq_default_contact: str
    #: The brand's own contacts, in the saved order (W3). Empty in the ``battlelab`` edition.
    hq_contacts: tuple[HqContact, ...]
    managed: bool
    #: Kit role (and ``og``) → the validated file. Empty for the built-in brand (its kit ships in
    #: the build) and for a brand that brought none.
    assets: Mapping[str, Asset]
    #: Which layers contributed: ``("builtin",)``, ``("builtin", "pack")``, ...
    layers: tuple[str, ...]
    #: A stored in-app brand that failed to load (the field and why), else "".
    problem: str = ""
    hash: str = field(default="")
    #: Contact id → where it comes from: ``pack``, ``state`` (made in the app) or ``override`` (a
    #: pack contact with in-app changes). Kept with the snapshot so the Contacts editor never
    #: re-reads a layer to tell (#2551's request-path gate). Not part of ``hash``: it follows from
    #: the documents, and serves nothing.
    hq_sources: Mapping[str, str] = field(default_factory=lambda: MappingProxyType({}))
    #: The pack's trust roots by file name (W6), read once with the pack. Never from the in-app
    #: layer: an operator UI or an import can't widen what this install trusts.
    trust: Mapping[str, TrustFile] = field(default_factory=lambda: MappingProxyType({}))

    @property
    def renamed(self) -> bool:
        return self.name != BUILTIN_NAME

    @property
    def battlelab_services(self) -> bool:
        """Whether this instance may use BattleLab-run services. Only the stock identity may: any
        rename, any mounted pack, and any stored brand that failed to load switch them off. A
        stored brand that renames nothing is still BattleLab: counting its layer stopped an install
        from updating itself for having saved one HQ setting (#2904)."""
        if self.edition == BATTLELAB:
            return True
        return not self.renamed and "pack" not in self.layers and not self.problem

    def public(self) -> dict:
        """What ``/api/config`` and the server pages get: identity and switches, never files."""
        return {
            "edition": self.edition,
            "name": self.name,
            "short_name": self.short_name,
            "tagline": self.tagline,
            "links": {
                "site": self.links.site,
                "docs": self.links.docs,
                "support": self.links.support,
                "source": self.links.source_url,
            },
            "wording": self.wording,
            "hq": {"generals": self.hq_generals, "default_contact": self.hq_default_contact},
            "attribution": {"based_on": self.renamed, "upstream": BUILTIN_NAME},
            "battlelab_services": self.battlelab_services,
            # Which of BattleLab's services the brand runs itself (W6): the SPA's copy then says
            # "the relay", never BattleLab's (`serviceOf`). Booleans only, never the URLs.
            "own_endpoints": {k: bool(self.endpoints.get(k)) for k in ("relay", "analytics")},
            "managed": self.managed,
            "problem": self.problem,
            "hash": self.hash,
        }


# --------------------------------------------------------------------------------------------
# The built-in brand: BattleLab, exactly as it ships today.

_BUILTIN: dict = {
    "id": "battlelab",
    "name": BUILTIN_NAME,
    "short_name": BUILTIN_NAME,
    "tagline": "Command & Code",
    "links": {
        "site": "https://battlelabos.com/",
        "docs": "https://docs.battlelabos.com/",
        "support": "",
        "source_url": "https://github.com/teriansilva/agent-sessions",
    },
    "endpoints": {},
    "colors": {},
    "wording": {"style": "battlelab"},
    "hq": {"generals": True, "default_contact": "random"},
    "managed": False,
}

#: What a RENAMED brand starts from: none of BattleLab's identity (name, tagline, links, source)
#: carries over, so a field the partner left out is empty rather than BattleLab's. Behaviour
#: defaults (wording, the Generals, the default contact) are the stock ones.
_NEUTRAL: dict = {
    "id": "custom",
    "tagline": "",
    "links": {"site": "", "docs": "", "support": "", "source_url": ""},
    "endpoints": {},
    "colors": {},
    "wording": {"style": "battlelab"},
    "hq": {"generals": True, "default_contact": "random"},
    "managed": False,
}


def _compose(upper: list[dict]) -> dict:
    """The upper layers' documents merged over the right base: BattleLab's identity while the name
    is BattleLab's, the neutral base as soon as any layer renames it."""
    over: dict = {}
    for d in upper:
        over = _merge(over, d)
    base = _BUILTIN if over.get("name", BUILTIN_NAME) == BUILTIN_NAME else _NEUTRAL
    out = _merge(base, over)
    contacts = _merge_contacts(upper)
    if contacts is not None:
        out["hq"] = {k: v for k, v in out["hq"].items() if k != "order"}
        out["hq"]["contacts"] = contacts
    return out


def _merge_contacts(upper: list[dict]) -> list | None:
    """The layers' ``[[hq.contacts]]`` merged BY ID, later layers winning field by field (an
    in-app edit of a pack's contact is an override of that id), then put in the topmost
    ``hq.order``: listed ids first, the rest as they first appeared. None when no layer has any.
    A malformed entry is passed through for :func:`_validate_doc` to name."""
    merged: dict[str, object] = {}
    loose: list = []
    order: object = None
    seen = False
    for d in upper:
        hq = d.get("hq")
        if not isinstance(hq, dict):
            continue
        if "order" in hq:
            order = hq["order"]
        if "contacts" not in hq:
            continue
        seen = True
        entries = hq["contacts"]
        if not isinstance(entries, list):
            return entries  # type: ignore[return-value]  # the validator says what is wrong
        ids = [c.get("id") for c in entries if isinstance(c, dict)]
        dup = next((i for i in ids if isinstance(i, str) and ids.count(i) > 1), None)
        if dup is not None:
            raise BrandError("hq.contacts", f"lists {dup} twice")
        for c in entries:
            cid = c.get("id") if isinstance(c, dict) else None
            if not isinstance(cid, str):
                loose.append(c)
                continue
            prev = merged.get(cid)
            merged[cid] = {**prev, **c} if isinstance(prev, dict) else dict(c)
    if not seen:
        return None
    first = (
        [i for i in order if isinstance(i, str) and i in merged] if isinstance(order, list) else []
    )
    rest = [i for i in merged if i not in first]
    return [merged[i] for i in dict.fromkeys([*first, *rest])] + loose


# --------------------------------------------------------------------------------------------
# The field reference (#2551 W7): every key ``brand.toml`` accepts, with its type, limits, default
# and when it is required, in ONE table. The validator below reads its keys, limits, schemes,
# choices and endpoint needs from it, and ``docs/whitelabel.md``'s reference is generated from it
# (``python -m agent_sessions.brand fields``). ``tests/test_brand_fields.py`` drives every row
# through the loader (at the limit, one past it, absent while required), and
# ``tests/test_whitelabel_docs.py`` holds the docs to the generated table.

#: The longest URL a link or an endpoint may be.
URL_MAX = 2048
#: The ``hq.default_contact`` slug, the ``endpoints.analytics_website_id`` and the
#: ``call_style`` name: their longest.
DEFAULT_CONTACT_MAX = 64
WEBSITE_ID_MAX = 64
#: ``endpoints.updates_repo``: the longest owner, and the longest name.
REPO_PART_MAX = 100
CALL_STYLE_MAX = 40
VOICE_GROUPS: tuple[str, ...] = ("woman", "man")


@dataclass(frozen=True)
class FieldSpec:
    """One key of ``brand.toml``, dotted as in the file. ``<theme>`` stands for each of
    :data:`THEMES`, and ``hq.contacts[]`` for each ``[[hq.contacts]]`` entry."""

    key: str
    #: What the value is, in the reference's words.
    type: str
    #: Text: the most characters. A number: the highest value. A list: the most entries.
    max: int | float | None = None
    #: A number's lowest value.
    min: float | None = None
    #: A URL's schemes, in the order its error names them.
    schemes: tuple[str, ...] = ()
    #: The only values accepted.
    choices: tuple[str, ...] = ()
    #: ``always``: refused when empty or (for a contact) absent. ``renamed``: refused when absent
    #: while the name is not BattleLab's.
    required: str = ""
    #: What it is when left out, in the reference's words ("" = empty).
    default: str = ""
    #: What the same brand must also have once this is set: ``trust/<file>`` or ``endpoints.<key>``.
    needs: tuple[str, ...] = ()
    note: str = ""

    @property
    def pack_only(self) -> bool:
        """Only the pack sets it: ``managed``, and every endpoint that verifies signatures."""
        return self.key == "managed" or any(n.startswith("trust/") for n in self.needs)


_URL = "URL"
FIELDS: tuple[FieldSpec, ...] = (
    FieldSpec(
        "id",
        "slug (lowercase letters, digits and dashes; starts with a letter or digit)",
        max=ID_MAX,
        default="custom (battlelab while the name is BattleLab)",
        note="Names the brand in its export (`<id>-brand.zip`) and the managed banner.",
    ),
    FieldSpec(
        "name",
        "text",
        max=NAME_MAX,
        required="always",
        default=BUILTIN_NAME,
        note="The product name, everywhere the deck names itself.",
    ),
    FieldSpec(
        "short_name",
        "text",
        max=NAME_MAX,
        default="the name",
        note="Where space is short: the installed app's label, narrow tabs.",
    ),
    FieldSpec("tagline", "text", max=TAGLINE_MAX, note="Under the name on the sign-in page."),
    FieldSpec(
        "managed",
        "true or false",
        default="false",
        note="true makes the brand read-only in the app: no in-app edits, no import.",
    ),
    FieldSpec("links.site", _URL, max=URL_MAX, schemes=("https",)),
    FieldSpec("links.docs", _URL, max=URL_MAX, schemes=("https",)),
    FieldSpec("links.support", _URL, max=URL_MAX, schemes=("https", "mailto")),
    FieldSpec(
        "links.source_url",
        _URL,
        max=URL_MAX,
        schemes=("https",),
        required="renamed",
        note="The source this deck runs, with your changes (AGPL-3.0 §13).",
    ),
    FieldSpec("endpoints.relay", _URL, max=URL_MAX, schemes=("wss",), note="Your Home Free relay."),
    FieldSpec(
        "endpoints.gallery",
        _URL,
        max=URL_MAX,
        schemes=("https",),
        needs=("trust/feed-signers",),
        note="Your public gallery.",
    ),
    FieldSpec(
        "endpoints.plugin_feed",
        _URL,
        max=URL_MAX,
        schemes=("https",),
        needs=("trust/feed-signers", "endpoints.freshness", "trust/freshness-signers"),
        note="Your plugin feed.",
    ),
    FieldSpec(
        "endpoints.freshness",
        _URL,
        max=URL_MAX,
        schemes=("https",),
        needs=("trust/freshness-signers",),
        note="Your freshness statements.",
    ),
    FieldSpec(
        "endpoints.updates_repo",
        "GitHub repository: owner/name (letters, digits, _ . and -)",
        max=REPO_PART_MAX,
        needs=("trust/release-signers",),
        note="Where update checks and the changelog look.",
    ),
    FieldSpec(
        "endpoints.analytics",
        _URL,
        max=URL_MAX,
        schemes=("https",),
        needs=("endpoints.analytics_website_id",),
        note="Your Umami collector.",
    ),
    FieldSpec(
        "endpoints.analytics_website_id",
        "the collector's website id (letters, digits and dashes)",
        max=WEBSITE_ID_MAX,
        needs=("endpoints.analytics",),
    ),
    *(
        FieldSpec(
            f"colors.<theme>.{tok}",
            "#rrggbb colour",
            note="Must hold WCAG AA on every ground of its theme; left out, it is derived.",
        )
        for tok in COLOR_TOKENS
    ),
    FieldSpec("wording.style", "choice", choices=WORDING_STYLES, default="battlelab"),
    FieldSpec(
        "hq.generals",
        "true or false",
        default="true",
        note="BattleLab's 13 Generals as HQ contacts. Always on in the stock edition.",
    ),
    FieldSpec(
        "hq.default_contact",
        "off, random or a contact id",
        max=DEFAULT_CONTACT_MAX,
        default="random",
    ),
    FieldSpec(
        "hq.order",
        "list of contact ids",
        note="The contacts' order; ids it doesn't list follow, ids it doesn't know are ignored.",
    ),
    FieldSpec("hq.contacts", "list of `[[hq.contacts]]` tables", max=CONTACTS_MAX),
    FieldSpec(
        "hq.contacts[].id",
        "c- and a slug",
        max=ID_MAX,
        required="always",
        note="Its media live in `hq/<id>/`.",
    ),
    FieldSpec("hq.contacts[].name", "text", max=CONTACT_NAME_MAX, required="always"),
    FieldSpec("hq.contacts[].role", "text", max=CONTACT_ROLE_MAX),
    FieldSpec(
        "hq.contacts[].personality",
        "text (newlines allowed)",
        max=PERSONALITY_MAX,
        required="always",
        note="{name} and {user} are filled in; HQ wraps it in a fixed persona frame.",
    ),
    FieldSpec(
        "hq.contacts[].voice_group",
        "choice",
        choices=VOICE_GROUPS,
        default="woman",
        note="The call voice when voice is unset or the speech server lacks it.",
    ),
    FieldSpec("hq.contacts[].voice", "a voice name of your speech server", max=CONTACT_VOICE_MAX),
    FieldSpec(
        "hq.contacts[].call_style",
        "a speaking style name (lowercase letters, digits, _ and -; starts with a letter)",
        max=CALL_STYLE_MAX,
        default="neutral",
    ),
    FieldSpec(
        "hq.contacts[].call_speed",
        "number",
        min=CALL_SPEED_MIN,
        max=CALL_SPEED_MAX,
        default="1.0",
    ),
    FieldSpec(
        "attribution.based_on",
        "true",
        choices=("true",),
        default="true",
        note="Cannot be turned off (AGPL-3.0, TRADEMARK.md).",
    ),
)
_SPECS: Mapping[str, FieldSpec] = MappingProxyType({f.key: f for f in FIELDS})
#: The placeholders a key may hold, and what each stands for.
_FAMILIES: Mapping[str, tuple[str, ...]] = MappingProxyType({"<theme>": THEMES})


def spec(key: str) -> FieldSpec:
    """The reference row of ``key`` (a contact's field as ``hq.contacts[].<field>``)."""
    return _SPECS[key]


def _max(key: str) -> int:
    limit = _SPECS[key].max
    assert isinstance(limit, int)
    return limit


def _keys(table: str) -> tuple[str, ...]:
    """The keys the table ``table`` accepts ("" = the top level), in reference order."""
    out: list[str] = []
    prefix = f"{table}." if table else ""
    for f in FIELDS:
        if not f.key.startswith(prefix):
            continue
        child = f.key[len(prefix) :].split(".", 1)[0].removesuffix("[]")
        out.extend(_FAMILIES.get(child, (child,)))
    return tuple(dict.fromkeys(out))


# --------------------------------------------------------------------------------------------
# Field validation.

_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
_ID = re.compile(rf"^[a-z0-9][a-z0-9-]{{0,{_max('id') - 1}}}$")
_CONTACT = re.compile(rf"^(off|random|[a-z0-9][a-z0-9-]{{0,{_max('hq.default_contact') - 1}}})$")
#: A brand contact's id: ``c-`` and a slug, so it can never be a General's.
CONTACT_ID = re.compile(rf"^c-[a-z0-9][a-z0-9-]{{0,{_max('hq.contacts[].id') - 3}}}$")
_STYLE = re.compile(rf"^[a-z][a-z0-9_-]{{0,{_max('hq.contacts[].call_style') - 1}}}$")
#: Personality text: newlines are fine, other control characters are not.
_PERSONA_CONTROL = re.compile(r"[\x00-\x09\x0b-\x1f\x7f-\x9f\ud800-\udfff]")
_REPO_PART = rf"[A-Za-z0-9_.-]{{1,{_max('endpoints.updates_repo')}}}"
_REPO = re.compile(rf"^{_REPO_PART}/{_REPO_PART}$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f  ]")

#: URL field → the schemes it accepts.
_URL_SCHEMES: Mapping[str, tuple[str, ...]] = MappingProxyType(
    {f.key: f.schemes for f in FIELDS if f.schemes}
)
_ENDPOINT_KEYS: tuple[str, ...] = _keys("endpoints")
_WEBSITE_ID = re.compile(
    rf"^[A-Za-z0-9][A-Za-z0-9-]{{0,{_max('endpoints.analytics_website_id') - 1}}}$"
)

#: The pack's ``trust/`` folder (W6): each file replaces exactly one built-in trust root, and is
#: checked under that authority's own principal and namespace by the feature that reads it.
TRUST_DIR = "trust"
TRUST_FILES: tuple[str, ...] = (
    "feed-signers",  # the plugin feed's and the gallery's release key
    "catalog-signers",  # the agents-only catalog key (optional: absent = such cuts refused)
    "freshness-signers",  # the freshness statements of long-lived feed and gallery cuts
    "release-signers",  # the update path's signed release tags
)
TRUST_MAX_BYTES = 64 * 1024
#: What an endpoint needs in the same brand: trust files (``trust/<name>``) and other endpoints
#: (``endpoints.<key>``). Refused at load when missing, never run unverified.
ENDPOINT_NEEDS: Mapping[str, tuple[str, ...]] = MappingProxyType(
    {f.key.removeprefix("endpoints."): f.needs for f in FIELDS if f.needs}
)
#: Endpoints whose feature verifies signatures: only the pack sets them, next to their trust
#: roots, so an in-app save or an import can't point updates at a repo the install doesn't trust.
PACK_ONLY_ENDPOINTS: frozenset[str] = frozenset(
    f.key.removeprefix("endpoints.") for f in FIELDS if f.pack_only and f.key != "managed"
)


def _text(name: str, value: object, limit: int, *, required: bool) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise BrandError(name, "must be text")
    value = value.strip()
    if required and not value:
        raise BrandError(name, "is required")
    if len(value) > limit:
        raise BrandError(name, f"is longer than {limit} characters")
    if _CONTROL.search(value) or "<" in value or ">" in value:
        raise BrandError(name, "may not contain control characters or angle brackets")
    return value


def _url(name: str, value: object) -> str:
    if value in (None, ""):
        return ""
    if not isinstance(value, str) or len(value) > _max(name) or _CONTROL.search(value):
        raise BrandError(name, "must be a URL")
    try:
        parts = urlsplit(value.strip())
        # The authority is parsed lazily: read it here so a bad host or port is this field's
        # error, not a ValueError that escapes load()'s fallback for a broken saved brand.
        _ = parts.hostname, parts.port
    except ValueError:
        raise BrandError(name, "is not a valid URL") from None
    schemes = _URL_SCHEMES[name]
    if parts.scheme not in schemes:
        raise BrandError(name, f"must be a {' or '.join(s + ':' for s in schemes)} URL")
    if parts.scheme == "mailto":
        if not re.fullmatch(r"[^@\s/?#]+@[A-Za-z0-9.-]+", parts.path or ""):
            raise BrandError(name, "must be mailto:<address>")
        return value.strip()
    if not parts.hostname or parts.username or parts.password:
        raise BrandError(name, "must name a host and carry no credentials")
    return value.strip()


def _table(name: str, value: object) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise BrandError(name, "must be a table")
    return value


def _unknown(name: str, table: dict, allowed: tuple[str, ...]) -> None:
    extra = sorted(set(table) - set(allowed))
    if extra:
        raise BrandError(f"{name}.{extra[0]}" if name else extra[0], "is not a brand setting")


def _merge(base: dict, over: dict) -> dict:
    out = dict(base)
    for k, v in over.items():
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def _validate_doc(doc: dict) -> dict:
    """The merged ``brand.toml`` document, checked field by field. Returns normalised values."""
    _unknown("", doc, _keys(""))
    out: dict = {}
    bid = doc.get("id", "")
    if not isinstance(bid, str) or not _ID.match(bid):
        raise BrandError("id", "must be lowercase letters, digits and dashes")
    out["id"] = bid
    out["name"] = _text("name", doc.get("name"), _max("name"), required=True)
    out["short_name"] = _text(
        "short_name", doc.get("short_name") or out["name"], _max("short_name"), required=True
    )
    out["tagline"] = _text("tagline", doc.get("tagline"), _max("tagline"), required=False)
    managed = doc.get("managed", False)
    if not isinstance(managed, bool):
        raise BrandError("managed", "must be true or false")
    out["managed"] = managed

    links = _table("links", doc.get("links"))
    _unknown("links", links, _keys("links"))
    out["links"] = Links(
        **{k: _url(f"links.{k}", links.get(k)) for k in Links.__dataclass_fields__}
    )

    endpoints = _table("endpoints", doc.get("endpoints"))
    _unknown("endpoints", endpoints, _ENDPOINT_KEYS)
    eps: dict[str, str] = {}
    for k in _ENDPOINT_KEYS:
        v = endpoints.get(k)
        if v in (None, ""):
            continue
        if k == "updates_repo":
            if not isinstance(v, str) or not _REPO.match(v):
                raise BrandError("endpoints.updates_repo", "must be owner/name")
            eps[k] = v
            where = f"https://github.com/{v}"
        elif k == "analytics_website_id":
            if not isinstance(v, str) or not _WEBSITE_ID.match(v):
                raise BrandError(f"endpoints.{k}", "must be the collector's website id")
            eps[k] = v
            continue
        else:
            eps[k] = where = _url(f"endpoints.{k}", v)
        # A brand re-points a feature at ITS OWN service (W6), never at one of BattleLab's.
        if is_battlelab_url(where):
            raise BrandError(f"endpoints.{k}", "names a BattleLab service; a brand names its own")
    for k in eps:
        for need in ENDPOINT_NEEDS.get(k, ()):
            if need.startswith("endpoints.") and need.removeprefix("endpoints.") not in eps:
                raise BrandError(f"endpoints.{k}", f"needs {need} as well")
    out["endpoints"] = MappingProxyType(eps)

    colors = _table("colors", doc.get("colors"))
    _unknown("colors", colors, _keys("colors"))
    cols: dict[str, Mapping[str, str]] = {}
    for theme in _keys("colors"):
        tokens = _table(f"colors.{theme}", colors.get(theme))
        _unknown(f"colors.{theme}", tokens, _keys("colors.<theme>"))
        checked = {}
        for tok, val in tokens.items():
            if not isinstance(val, str) or not _HEX.match(val):
                raise BrandError(f"colors.{theme}.{tok}", "must be a #rrggbb colour")
            checked[tok] = val.lower()
        if checked:
            cols[theme] = MappingProxyType(checked)
    try:
        brand_accent.check(cols)  # unreadable colours fail the brand, never the page
    except brand_accent.AccentError as e:
        raise BrandError(e.field, e.message) from None
    out["colors"] = MappingProxyType(cols)

    wording = _table("wording", doc.get("wording"))
    _unknown("wording", wording, _keys("wording"))
    styles = spec("wording.style").choices
    style = wording.get("style", "battlelab")
    if style not in styles:
        raise BrandError("wording.style", f"must be one of {', '.join(styles)}")
    out["wording"] = style

    hq = _table("hq", doc.get("hq"))
    _unknown("hq", hq, _keys("hq"))
    generals = hq.get("generals", True)
    if not isinstance(generals, bool):
        raise BrandError("hq.generals", "must be true or false")
    out["hq_generals"] = generals
    contact = hq.get("default_contact", "random")
    if not isinstance(contact, str) or not _CONTACT.match(contact):
        raise BrandError("hq.default_contact", "must be off, random or a contact id")
    out["hq_default_contact"] = contact
    out["hq_contacts"] = _validate_contacts(hq.get("contacts"))

    attribution = _table("attribution", doc.get("attribution"))
    _unknown("attribution", attribution, _keys("attribution"))
    if attribution.get("based_on", True) is not True:
        raise BrandError("attribution.based_on", "cannot be turned off (AGPL-3.0, TRADEMARK.md)")

    if out["name"] != BUILTIN_NAME and not out["links"].source_url:
        raise BrandError(
            "links.source_url", "is required when the name is not BattleLab (AGPL-3.0 §13)"
        )
    return out


_CONTACT_KEYS = _keys("hq.contacts[]")


def _validate_contacts(raw: object) -> tuple[HqContact, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, list) or not all(isinstance(c, dict) for c in raw):
        raise BrandError("hq.contacts", "must be a list of contacts")
    most = _max("hq.contacts")
    if len(raw) > most:
        raise BrandError("hq.contacts", f"may hold at most {most} contacts")
    out: list[HqContact] = []
    for c in raw:
        cid = c.get("id")
        if not isinstance(cid, str) or not CONTACT_ID.match(cid):
            raise BrandError("hq.contacts.id", "must be c- and lowercase letters, digits, dashes")
        name = f"hq.contacts.{cid}"
        _unknown(name, c, _CONTACT_KEYS)
        personality = c.get("personality", "")
        if not isinstance(personality, str) or not personality.strip():
            raise BrandError(f"{name}.personality", "is required")
        personality = personality.strip()
        if len(personality) > (most := _max("hq.contacts[].personality")):
            raise BrandError(f"{name}.personality", f"is longer than {most} characters")
        if _PERSONA_CONTROL.search(personality):
            raise BrandError(f"{name}.personality", "may not contain control characters")
        group = c.get("voice_group", "woman")
        if group not in spec("hq.contacts[].voice_group").choices:
            raise BrandError(f"{name}.voice_group", "must be woman or man")
        voice = c.get("voice", "")
        if (
            not isinstance(voice, str)
            or len(voice) > _max("hq.contacts[].voice")
            or _CONTROL.search(voice)
        ):
            raise BrandError(f"{name}.voice", "must be a voice name")
        style = c.get("call_style", "neutral")
        if not isinstance(style, str) or not _STYLE.match(style):
            raise BrandError(f"{name}.call_style", "must be a speaking style name")
        speed = c.get("call_speed", 1.0)
        lo, hi = spec("hq.contacts[].call_speed").min, spec("hq.contacts[].call_speed").max
        assert lo is not None and hi is not None
        if not isinstance(speed, int | float) or isinstance(speed, bool) or not lo <= speed <= hi:
            raise BrandError(f"{name}.call_speed", f"must be between {lo} and {hi}")
        out.append(
            HqContact(
                id=cid,
                name=_text(
                    f"{name}.name", c.get("name"), _max("hq.contacts[].name"), required=True
                ),
                role=_text(
                    f"{name}.role", c.get("role"), _max("hq.contacts[].role"), required=False
                ),
                personality=personality,
                voice_group=group,
                voice=voice.strip(),
                call_style=style,
                call_speed=float(speed),
            )
        )
    if len({c.id for c in out}) != len(out):
        raise BrandError("hq.contacts", "lists a contact twice")
    return tuple(out)


# --------------------------------------------------------------------------------------------
# Files: SVG kept to a closed allowlist, rasters sniffed.

_SVG_NS = "http://www.w3.org/2000/svg"
_XLINK_NS = "http://www.w3.org/1999/xlink"
_SVG_ELEMENTS = frozenset(
    {
        "svg",
        "g",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
        "defs",
        "linearGradient",
        "radialGradient",
        "stop",
        "clipPath",
        "mask",
        "use",
        "title",
        "desc",
        "text",
        "tspan",
    }
)
_SVG_ATTRS = frozenset(
    {
        "id",
        "viewBox",
        "width",
        "height",
        "x",
        "y",
        "x1",
        "y1",
        "x2",
        "y2",
        "cx",
        "cy",
        "r",
        "rx",
        "ry",
        "fx",
        "fy",
        "d",
        "points",
        "transform",
        "fill",
        "fill-opacity",
        "fill-rule",
        "stroke",
        "stroke-width",
        "stroke-linecap",
        "stroke-linejoin",
        "stroke-miterlimit",
        "stroke-dasharray",
        "stroke-dashoffset",
        "stroke-opacity",
        "opacity",
        "clip-path",
        "clip-rule",
        "mask",
        "offset",
        "stop-color",
        "stop-opacity",
        "gradientUnits",
        "gradientTransform",
        "spreadMethod",
        "preserveAspectRatio",
        "font-family",
        "font-size",
        "font-weight",
        "text-anchor",
        "letter-spacing",
        "dominant-baseline",
        "role",
        "aria-label",
        "aria-hidden",
        "focusable",
        "version",
    }
)
_LOCAL_URL = re.compile(r"^url\(#[A-Za-z][\w.-]*\)$")
_LOCAL_HREF = re.compile(r"^#[A-Za-z][\w.-]*$")


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if tag.startswith("{") else tag


def sanitize_svg(name: str, data: bytes) -> bytes:
    """``data`` reduced to the shape-and-paint allowlist and re-serialised. Raises
    :class:`BrandError` for anything that is not a well-formed SVG document. Dropped elements and
    attributes are logged, never kept: no script, foreignObject, style, event handler, CSS or
    external reference survives."""
    return _sanitize(name, data)[0]


def _sanitize(name: str, data: bytes) -> tuple[bytes, float | None]:
    """The sanitised bytes and the viewBox's width/height ratio (None without a usable one)."""
    if len(data) > SVG_MAX_BYTES:
        raise BrandError(name, f"is larger than {SVG_MAX_BYTES // 1024} KB")
    # No DTDs at all: entity expansion is the classic XML bomb, and a logo needs none.
    if b"<!doctype" in data.lower() or b"<!entity" in data[:4096].lower():
        raise BrandError(name, "may not contain a DOCTYPE or entities")
    try:
        # DTDs were refused above, and 3.12's expat limits amplification: no XML bomb reaches here.
        root = ET.fromstring(data)  # noqa: S314
    except ET.ParseError as e:
        raise BrandError(name, f"is not well-formed SVG ({e})") from None
    if _local(root.tag) != "svg" or (
        root.tag.startswith("{") and not root.tag.startswith("{" + _SVG_NS)
    ):
        raise BrandError(name, "is not an SVG document")
    dropped: set[str] = set()
    count = 0
    # Iterative, with a depth and an element cap: a logo is a few hundred shapes, and neither a
    # deeply nested nor a huge document may cost recursion or seconds at start-up.
    stack: list[tuple[ET.Element, int]] = [(root, 0)]
    while stack:
        el, depth = stack.pop()
        count += 1
        if count > SVG_MAX_ELEMENTS:
            raise BrandError(name, f"has more than {SVG_MAX_ELEMENTS} elements")
        if depth > SVG_MAX_DEPTH:
            raise BrandError(name, f"nests deeper than {SVG_MAX_DEPTH} levels")
        for child in list(el):
            tag = _local(child.tag) if isinstance(child.tag, str) else ""
            in_svg_ns = isinstance(child.tag, str) and (
                not child.tag.startswith("{") or child.tag.startswith("{" + _SVG_NS)
            )
            if tag not in _SVG_ELEMENTS or not in_svg_ns:
                dropped.add(tag or "comment")
                el.remove(child)
                continue
            stack.append((child, depth + 1))
        for attr in list(el.attrib):
            local = _local(attr)
            value = el.attrib[attr]
            is_href = local == "href" and (
                not attr.startswith("{") or attr == f"{{{_XLINK_NS}}}href"
            )
            if is_href:
                if not _LOCAL_HREF.match(value.strip()):
                    dropped.add("href")
                    del el.attrib[attr]
                continue
            if attr.startswith("{") or local not in _SVG_ATTRS:
                dropped.add(local)
                del el.attrib[attr]
                continue
            if "url(" in value.replace(" ", "").lower() and not _LOCAL_URL.match(value.strip()):
                dropped.add(f"{local}=url()")
                del el.attrib[attr]
    if dropped:
        log.info("brand: %s: dropped %s", name, ", ".join(sorted(dropped)))
    ratio = None
    box = root.attrib.get("viewBox", "").replace(",", " ").split()
    try:
        w, h = float(box[2]), float(box[3])
        ratio = w / h if w > 0 and h > 0 else None
    except (IndexError, ValueError):
        pass
    ET.register_namespace("", _SVG_NS)
    ET.register_namespace("xlink", _XLINK_NS)
    return ET.tostring(root, encoding="utf-8"), ratio


def kit_fingerprint(data: bytes) -> str:
    """The sha256 of an SVG after sanitising, so re-saving BattleLab's file doesn't hide it.
    A guard against reusing the kit by accident, not against someone redrawing it."""
    try:
        return hashlib.sha256(sanitize_svg("kit", data)).hexdigest()
    except BrandError:
        return ""


def sniff(data: bytes) -> str | None:
    """The media type ``data`` really is, from its magic bytes; None for anything else."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return "video/mp4"
    return None


def png_size(data: bytes) -> tuple[int, int] | None:
    """A PNG's width and height from its IHDR chunk; None when the header is missing, cut short
    or claims a zero size. Never raises: the loader refuses such a file, and readers that see
    bytes from elsewhere get None rather than an exception."""
    if len(data) < 24 or not data.startswith(b"\x89PNG\r\n\x1a\n"):
        return None
    if data[8:12] != b"\0\0\0\x0d" or data[12:16] != b"IHDR":
        return None
    w, h = struct.unpack(">II", data[16:24])
    return (w, h) if w and h else None


def _find(root: Path, stem: str, exts: tuple[str, ...]) -> Path | None:
    hits = [root / f"{stem}{ext}" for ext in exts if (root / f"{stem}{ext}").is_file()]
    if len(hits) > 1:
        raise BrandError(stem, "exists in more than one format; keep one")
    return hits[0] if hits else None


def _load_contact_media(root: Path, contact_ids: frozenset[str]) -> dict[str, Asset]:
    """A layer's ``hq/<id>/portrait.*`` and ``hq/<id>/loop.*``: sniffed, capped, and only for a
    contact the brand has."""
    hq = root / HQ_DIR
    if not hq.exists():
        return {}
    if not hq.is_dir():
        raise BrandError(HQ_DIR, "must be a folder")
    assets: dict[str, Asset] = {}
    for d in sorted(hq.iterdir()):
        if not d.is_dir() or d.name not in contact_ids:
            raise BrandError(f"{HQ_DIR}/{d.name}", "is not one of the brand's contacts")
        stems = {
            f"{kind}.{ext}"
            for kind, (types, _cap) in CONTACT_MEDIA.items()
            for ext in types.values()
        }
        for f in d.iterdir():
            if f.name not in stems or not f.is_file():
                raise BrandError(
                    f"{HQ_DIR}/{d.name}/{f.name}", "is not a contact's portrait or loop"
                )
        for kind, (types, cap) in CONTACT_MEDIA.items():
            field_name = f"hq.contacts.{d.name}.{kind}"
            path = _find(d, kind, tuple("." + e for e in types.values()))
            if path is None:
                continue
            raw = path.read_bytes()
            if len(raw) > cap:
                raise BrandError(field_name, f"is larger than {cap // (1024 * 1024)} MB")
            mime = sniff(raw)
            if mime not in types or types[mime] != path.suffix[1:]:
                raise BrandError(
                    field_name, f"is not a {' or '.join(e.upper() for e in types.values())} file"
                )
            if mime == "image/png" and png_size(raw) is None:
                raise BrandError(
                    field_name, "is a damaged PNG (its size header is missing or cut short)"
                )
            assets[contact_asset(d.name, kind)] = Asset(raw, mime, hashlib.sha256(raw).hexdigest())
    return assets


def _load_assets(root: Path, *, renamed: bool) -> dict[str, Asset]:
    assets: dict[str, Asset] = {}
    for role, (stem, lo, hi) in KIT_ROLES.items():
        path = _find(root, stem, (".svg", ".png"))
        if path is None:
            continue
        raw = path.read_bytes()
        if path.suffix == ".svg":
            data, ratio = _sanitize(role, raw)
            if ratio is None:
                raise BrandError(role, "needs a viewBox with a positive width and height")
            if not lo <= ratio <= hi:
                raise BrandError(role, f"viewBox ratio {ratio:.2f} is outside {lo}–{hi}")
            mime = "image/svg+xml"
            # The sanitised bytes ARE the fingerprint's input: one pass, not two.
            if renamed and hashlib.sha256(data).hexdigest() in BUILTIN_KIT_SHA256:
                raise BrandError(role, "is BattleLab's own logo, which a renamed brand may not use")
        else:
            if len(raw) > RASTER_MAX_BYTES:
                raise BrandError(role, f"is larger than {RASTER_MAX_BYTES // (1024 * 1024)} MB")
            mime = sniff(raw) or ""
            if mime != "image/png":
                raise BrandError(role, "is not a PNG image")
            if png_size(raw) is None:
                raise BrandError(role, "is a damaged PNG (its size header is missing or cut short)")
            data = raw
        assets[role] = Asset(data, mime, hashlib.sha256(data).hexdigest())
    og = _find(root, OG_STEM, (".png", ".jpg"))
    if og is not None:
        raw = og.read_bytes()
        if len(raw) > RASTER_MAX_BYTES:
            raise BrandError("og", f"is larger than {RASTER_MAX_BYTES // (1024 * 1024)} MB")
        mime = sniff(raw)
        if mime not in ("image/png", "image/jpeg"):
            raise BrandError("og", "is not a PNG or JPEG image")
        if mime == "image/png" and png_size(raw) is None:
            raise BrandError("og", "is a damaged PNG (its size header is missing or cut short)")
        assets["og"] = Asset(raw, mime, hashlib.sha256(raw).hexdigest())
    return assets


def _check_dir_trust(name: str, root: Path) -> None:
    """The brand directory must belong to the service user and be writable by nobody else: its
    files reach every page this instance serves. The PACK may also be root's (W6): a root-owned,
    read-only pack is the deployment that protects its trust roots even from the service user."""
    st = root.stat()
    if not stat.S_ISDIR(st.st_mode):
        raise BrandError(name, f"{root} is not a directory")
    if st.st_uid != os.getuid() and not (name == "pack" and st.st_uid == 0):
        raise BrandError(name, f"{root} must be owned by the service user")
    if st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise BrandError(name, f"{root} must not be group- or world-writable")


# --------------------------------------------------------------------------------------------
# The pack's trust roots (W6).

#: The OpenSSH key types an allowed_signers entry may name.
_SSH_KEY_TYPES = frozenset(
    {
        "ssh-ed25519",
        "sk-ssh-ed25519@openssh.com",
        "ecdsa-sha2-nistp256",
        "ecdsa-sha2-nistp384",
        "ecdsa-sha2-nistp521",
        "sk-ecdsa-sha2-nistp256@openssh.com",
        "ssh-rsa",
    }
)


def _signer_entries(name: str, data: bytes) -> int:
    """How many entries ``data`` holds, checked as an OpenSSH allowed_signers file: every line that
    isn't blank or a comment names principals and a public key whose blob is that key type's. The
    feature's own ``ssh-keygen -Y verify`` checks signatures; this only refuses a file that could
    never verify anything, at load, naming the file and the line."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise BrandError(name, "is not UTF-8 text") from None
    count = 0
    for n, line in enumerate(text.splitlines(), start=1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if _PERSONA_CONTROL.search(line):
            raise BrandError(name, f"line {n} has control characters")
        tokens = line.split()
        at = next((i for i, t in enumerate(tokens) if t in _SSH_KEY_TYPES), None)
        if at is None or at == 0 or at + 1 >= len(tokens):
            raise BrandError(name, f"line {n} is not 'principals [options] key-type key'")
        try:
            blob = base64.b64decode(tokens[at + 1], validate=True)
        except (ValueError, binascii.Error):
            raise BrandError(name, f"line {n}: the key is not base64") from None
        kind = tokens[at].encode()
        if blob[:4] != struct.pack(">I", len(kind)) or blob[4 : 4 + len(kind)] != kind:
            raise BrandError(name, f"line {n}: the key is not a {tokens[at]} key")
        count += 1
    if not count:
        raise BrandError(name, "has no signer entries")
    return count


def _check_trust_node(name: str, st: os.stat_result, *, directory: bool) -> None:
    """A trust file, or a folder holding one: owned by the service user or root, writable by
    nobody else, and never a link."""
    if stat.S_ISLNK(st.st_mode):
        raise BrandError(name, "is a symlink; trust files must be real files")
    if directory and not stat.S_ISDIR(st.st_mode):
        raise BrandError(name, "is not a directory")
    if not directory and not stat.S_ISREG(st.st_mode):
        raise BrandError(name, "is not a regular file")
    if st.st_uid not in (os.getuid(), 0):
        raise BrandError(name, "must be owned by the service user or root")
    if st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise BrandError(
            name, f"must not be group- or world-writable (mode {st.st_mode & 0o777:04o})"
        )


def _read_trust(pack: Path) -> dict[str, TrustFile]:
    """The pack's ``trust/`` files, read once: every check above, a size cap, and the format.
    The folder is optional; an unknown file in it is refused (a typo must not read as "absent")."""
    tdir = pack / TRUST_DIR
    try:
        st = os.lstat(tdir)
    except FileNotFoundError:
        return {}
    _check_trust_node(TRUST_DIR, st, directory=True)
    try:
        above = os.lstat(pack).st_uid == 0 and st.st_uid == 0
    except OSError:
        above = False
    out: dict[str, TrustFile] = {}
    for fname in sorted(os.listdir(tdir)):
        label = f"{TRUST_DIR}/{fname}"
        if fname not in TRUST_FILES:
            raise BrandError(
                label, f"is not a trust file this version reads ({', '.join(TRUST_FILES)})"
            )
        # A FIFO or device at a trust name must be refused, never opened: a blocking open of a
        # FIFO with no writer would stall startup. Check the node first, then open non-blocking
        # so a node swapped in between can't block either; the descriptor is checked again.
        try:
            _check_trust_node(label, os.lstat(tdir / fname), directory=False)
            fd = os.open(tdir / fname, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        except OSError as e:
            raise BrandError(label, f"can't be opened ({e.strerror})") from None
        try:
            fst = os.fstat(fd)
            _check_trust_node(label, fst, directory=False)
            with os.fdopen(fd, "rb", closefd=False) as f:
                data = f.read(TRUST_MAX_BYTES + 1)
        finally:
            os.close(fd)
        if len(data) > TRUST_MAX_BYTES:
            raise BrandError(label, f"is larger than {TRUST_MAX_BYTES // 1024} KB")
        _signer_entries(label, data)
        out[fname] = TrustFile(
            fname, data, hashlib.sha256(data).hexdigest()[:16], above and fst.st_uid == 0
        )
    return out


def _check_needs(endpoints: Mapping[str, str], trust: Mapping[str, TrustFile]) -> None:
    """Every endpoint that verifies signatures has its trust roots in the same pack."""
    for k in endpoints:
        for need in ENDPOINT_NEEDS.get(k, ()):
            if need.startswith("trust/") and need.removeprefix("trust/") not in trust:
                raise BrandError(f"endpoints.{k}", f"needs {need} (not found)")


def _check_pack_only(lower_endpoints: Mapping[str, str], doc: dict) -> None:
    """The in-app layer may repeat a signature-checked endpoint exactly as the pack sets it, but
    never set or change one."""
    eps = doc.get("endpoints")
    if not isinstance(eps, dict):
        return
    for k in PACK_ONLY_ENDPOINTS:
        if k in eps and eps[k] not in (None, "", lower_endpoints.get(k)):
            raise BrandError(f"endpoints.{k}", "can only be set by the brand pack")


#: The pack's manual folder (#2551 W6). The in-app manual reads it lazily, under its own caps, so
#: the load neither walks it nor counts it against :data:`BRAND_MAX_BYTES`.
DOCS_DIR = "docs"


def _dir_size(root: Path, skip: tuple[str, ...] = ()) -> int:
    """The bytes of every file under ``root``, refusing any symlink. A top-level name in ``skip``
    is not walked (only checked not to be a symlink itself)."""
    total = 0
    for p in root.rglob("*") if not skip else _walk_except(root, skip):
        if p.is_symlink():
            raise BrandError(
                "pack", f"{p.relative_to(root)} is a symlink; brand files must be real files"
            )
        if p.is_file():
            total += p.stat().st_size
    return total


def _walk_except(root: Path, skip: tuple[str, ...]):
    for top in root.iterdir():
        yield top
        if top.name in skip or top.is_symlink() or not top.is_dir():
            continue
        yield from top.rglob("*")


def _read_layer(name: str, root: Path) -> tuple[dict, Path]:
    _check_dir_trust(name, root)
    if _dir_size(root, (DOCS_DIR,) if name == "pack" else ()) > BRAND_MAX_BYTES:
        raise BrandError(name, f"is larger than {BRAND_MAX_BYTES // (1024 * 1024)} MB")
    toml = root / "brand.toml"
    if not toml.is_file():
        raise BrandError(name, f"{toml} is missing")
    try:
        doc = tomllib.loads(toml.read_text(encoding="utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as e:
        raise BrandError(name, f"brand.toml does not parse ({e})") from None
    return doc, root


# --------------------------------------------------------------------------------------------
# Building the snapshot.


def state_dir() -> Path:
    env = os.environ.get(STATE_DIR_ENV)
    if env:
        return Path(env)
    return Path.home() / ".config" / "agent-sessions" / "brand"


#: The state dir's layout since W2 (``brand_store`` writes it): ``brand.d/<digest>/`` holds one
#: saved brand each, and the pointer file names the active one. Replacing the pointer is the save.
POINTER = "brand.current"
SNAPSHOTS = "brand.d"
_SNAPSHOT_NAME = re.compile(r"^[0-9a-f]{16}$")


def state_root(sdir: Path) -> Path | None:
    """The active in-app brand's directory, or None when nothing was saved. Follows the pointer;
    without one, the W0 layout (``brand.toml`` directly in the state dir) is read as before."""
    try:
        name = (sdir / POINTER).read_text(encoding="ascii").strip()
    except FileNotFoundError:
        return sdir if (sdir / "brand.toml").exists() else None
    except (OSError, UnicodeDecodeError) as e:
        raise BrandError("state", f"{POINTER} is unreadable ({e})") from None
    if not _SNAPSHOT_NAME.match(name):
        raise BrandError("state", f"{POINTER} does not name a saved brand")
    return sdir / SNAPSHOTS / name


#: The in-app edition setting (#2858), in the state dir beside the saved brand: one word, written
#: only by ``brand_store.set_edition`` (atomically). It applies when the environment sets none.
EDITION_FILE = "edition"
#: The file holds one word; anything longer is not one of ours.
_EDITION_FILE_MAX = 64

#: Where the running edition comes from (:func:`edition_source`).
SOURCE_ENVIRONMENT = "environment"
SOURCE_SETTING = "setting"
SOURCE_DEFAULT = "default"


def stored_edition(sdir: Path | None = None) -> str | None:
    """The in-app setting (#2858), or None when it was never set. Fails closed: a file that can't
    be read or holds anything but an edition raises :class:`BrandError`, which refuses start-up
    the way an invalid ``AGENT_SESSIONS_EDITION`` does. Reading it as BattleLab could turn
    BattleLab's services back on for a deck its operator renamed."""
    path = (sdir or state_dir()) / EDITION_FILE
    try:
        with open(path, "rb") as f:
            raw = f.read(_EDITION_FILE_MAX + 1)
    except FileNotFoundError:
        return None
    except OSError as e:
        raise BrandError("edition", f"{path} is unreadable ({e.strerror or e})") from None
    try:
        value = raw.decode("ascii").strip()
    except UnicodeDecodeError:
        value = ""
    if len(raw) > _EDITION_FILE_MAX or value not in EDITIONS:
        raise BrandError("edition", f"{path} must hold one of {', '.join(EDITIONS)}")
    return value


def edition_source(environ: Mapping[str, str] | None = None) -> tuple[str, str]:
    """The edition and where it comes from, in this order (#2858):

    1. an explicit ``AGENT_SESSIONS_EDITION`` in the environment (the installer's env file, the
       relay agent's unit, a managed host): it always wins;
    2. the in-app setting (:func:`stored_edition`);
    3. ``battlelab``.

    Raises :class:`BrandError` for an invalid environment value or stored setting."""
    env = os.environ if environ is None else environ
    raw = env.get(EDITION_ENV)
    if raw:  # set, even to spaces: it must name an edition, as before the setting existed
        value = raw.strip().lower()
        if value not in EDITIONS:
            raise BrandError("edition", f"{EDITION_ENV} must be one of {', '.join(EDITIONS)}")
        return value, SOURCE_ENVIRONMENT
    stored = stored_edition()
    if stored is not None:
        return stored, SOURCE_SETTING
    return BATTLELAB, SOURCE_DEFAULT


def edition(environ: Mapping[str, str] | None = None) -> str:
    return edition_source(environ)[0]


def _hash(
    values: dict, assets: Mapping[str, Asset], ed: str, trust: Mapping[str, TrustFile] | None = None
) -> str:
    doc = {
        "edition": ed,
        **{
            k: v
            for k, v in values.items()
            if k not in ("links", "endpoints", "colors", "hq_contacts")
        },
        "hq_contacts": [asdict(c) for c in values["hq_contacts"]],
        "links": values["links"].__dict__,
        "endpoints": dict(values["endpoints"]),
        "colors": {t: dict(v) for t, v in values["colors"].items()},
        "assets": {k: a.sha256 for k, a in sorted(assets.items())},
    }
    if trust:  # added only when present, so every brand without trust roots keeps its hash
        doc["trust"] = {k: t.fingerprint for k, t in sorted(trust.items())}
    return hashlib.sha256(json.dumps(doc, sort_keys=True).encode()).hexdigest()[:16]


def _build(
    ed: str,
    doc: dict,
    layers: tuple[str, ...],
    roots: list[Path],
    problem: str = "",
    trust: Mapping[str, TrustFile] | None = None,
) -> Brand:
    values = _validate_doc(doc)
    trust = MappingProxyType(dict(trust or {}))
    _check_needs(values["endpoints"], trust)
    renamed = values["name"] != BUILTIN_NAME
    if ed == BATTLELAB:
        values["hq_generals"] = True  # the Generals are always on in the stock edition
        values["hq_contacts"] = ()  # and are its only contacts
    contact_ids = frozenset(c.id for c in values["hq_contacts"])
    assets: dict[str, Asset] = {}
    for root in roots:  # later layers' files win role by role
        assets.update(_load_assets(root, renamed=renamed))
        assets.update(_load_contact_media(root, contact_ids))
    # The one whole-brand cap (#2551): the kit, the link preview and every contact's media.
    if sum(len(a.data) for a in assets.values()) > BRAND_MAX_BYTES:
        raise BrandError(
            "brand", f"its files add up to more than {BRAND_MAX_BYTES // (1024 * 1024)} MB"
        )
    return Brand(
        edition=ed,
        assets=MappingProxyType(assets),
        layers=layers,
        problem=problem,
        hash=_hash(values, assets, ed, trust),
        trust=trust,
        **values,
    )


@dataclass(frozen=True)
class Lower:
    """The layers below the in-app state: what a save builds on."""

    edition: str
    layers: tuple[str, ...]
    roots: tuple[Path, ...]
    docs: tuple[dict, ...]
    #: The brand of these layers alone.
    brand: Brand


def lower_layers(environ: Mapping[str, str] | None = None) -> Lower:
    """The built-in and pack layers for ``environ``. Raises :class:`BrandError` for an invalid
    edition or pack."""
    env = os.environ if environ is None else environ
    ed = edition(env)
    pack_dir = (env.get(BRAND_DIR_ENV) or "").strip()
    if ed == BATTLELAB:
        if pack_dir:
            raise BrandError(
                "edition", f"{BRAND_DIR_ENV} is set: a brand pack needs {EDITION_ENV}=whitelabel"
            )
        return Lower(ed, ("builtin",), (), (), _build(ed, _BUILTIN, ("builtin",), []))
    layers, roots, docs = ["builtin"], [], []
    trust: dict[str, TrustFile] = {}
    if pack_dir:
        pack_doc, root = _read_layer("pack", Path(pack_dir))
        layers.append("pack")
        roots.append(root)
        docs.append(pack_doc)
        trust = _read_trust(root)
    # An invalid pack raises: refuse start.
    base = _build(ed, _compose(docs), tuple(layers), roots, trust=trust)
    base = replace(base, hq_sources=MappingProxyType({c.id: "pack" for c in base.hq_contacts}))
    return Lower(ed, tuple(layers), tuple(roots), tuple(docs), base)


def check_document(lower: Lower, doc: dict) -> dict:
    """The values ``doc`` gives as the state document over ``lower``, files aside (Settings →
    Brand's live verdict). Raises :class:`BrandError` as a save would."""
    if "managed" in doc:
        raise BrandError("managed", "can only be set by the brand pack")
    _check_pack_only(lower.brand.endpoints, doc)
    values = _validate_doc(_compose([*lower.docs, doc]))
    _check_needs(values["endpoints"], lower.brand.trust)
    return values


def with_state(lower: Lower, root: Path) -> Brand:
    """``lower`` with ``root`` as the in-app state layer, checked strictly: raises
    :class:`BrandError` for anything wrong with it."""
    state_doc, root = _read_layer("state", root)
    if "managed" in state_doc:
        # Only the pack decides whether it manages the brand: an in-app save or an imported
        # pack can neither unlock a managed pack nor lock the instance.
        raise BrandError("managed", "can only be set by the brand pack")
    _check_pack_only(lower.brand.endpoints, state_doc)
    b = _build(
        lower.edition,
        _compose([*lower.docs, state_doc]),
        (*lower.layers, "state"),
        [*lower.roots, root],
        trust=lower.brand.trust,
    )
    pack = set(lower.brand.hq_sources)
    hq = state_doc.get("hq")
    own = {
        c.get("id")
        for c in ((hq.get("contacts") or []) if isinstance(hq, dict) else [])
        if isinstance(c, dict)
    }
    sources = {
        c.id: ("override" if c.id in own else "pack") if c.id in pack else "state"
        for c in b.hq_contacts
    }
    return replace(b, hq_sources=MappingProxyType(sources))


def load(environ: Mapping[str, str] | None = None) -> Brand:
    """The brand for ``environ`` (default: the process environment). Raises :class:`BrandError`
    for an invalid edition or pack, never for a stored in-app brand (see the module docstring)."""
    lower = lower_layers(environ)
    base = lower.brand
    if lower.edition == BATTLELAB:
        return base
    sdir = state_dir()
    try:
        root = state_root(sdir)
        if root is None:
            return base
        if base.managed:
            log.warning("brand: the pack is managed; ignoring in-app edits in %s", sdir)
            return base
        return with_state(lower, root)
    except (BrandError, OSError) as e:
        why = f"{e.field}: {e.message}" if isinstance(e, BrandError) else str(e)
        log.error(
            "brand: the saved brand in %s did not load (%s); using the layers below", sdir, why
        )
        return replace(base, problem=why)


_current: Brand | None = None


def init(environ: Mapping[str, str] | None = None) -> Brand:
    """Load and install the snapshot. Called once by ``create_app``; raises on an invalid pack."""
    global _current
    _current = load(environ)
    return _current


def current() -> Brand:
    """The installed snapshot (loaded on first use in processes that never called :func:`init`)."""
    global _current
    if _current is None:
        _current = load()
    return _current


def install(snapshot: Brand) -> None:
    """Make ``snapshot`` the running brand (a W2 save, after its pointer swap)."""
    global _current
    _current = snapshot


def reset() -> None:
    """Forget the snapshot (tests)."""
    global _current
    _current = None


# git's scp-like remote syntax, ``[user@]host:path`` (a colon before any slash).
_SCP_REMOTE = re.compile(r"(?:[^@/]+@)?(\[[^\]/]+\]|[^:/\[\]]+):(.*)", re.DOTALL)


def _as_url(url: str) -> str:
    """``url`` as something :func:`urlsplit` reads the host of: URLs as they are, git's
    ``git@github.com:owner/repo`` as ``ssh://github.com/owner/repo``, a bare ``host/path`` as
    https."""
    u = url.strip()
    if "://" in u:
        return u
    m = _SCP_REMOTE.fullmatch(u)
    if m:
        return f"ssh://{m.group(1)}/{m.group(2).lstrip('/')}"
    return f"https://{u}"


def is_battlelab_url(url: str) -> bool:
    """Whether ``url`` points at a service BattleLab runs (its hosts, or its GitHub owner).
    Accepts http(s) URLs and every git remote spelling (``https://``, ``ssh://``, ``git://`` and
    scp-like ``user@host:path``). A URL that does not parse counts as BattleLab's: the guard fails
    closed, and :func:`require_battlelab_service` only asks when services are off."""
    try:
        parts = urlsplit(_as_url(url))
        host = (parts.hostname or "").lower().rstrip(".")
    except ValueError:
        return True
    if any(host == s or host.endswith("." + s) for s in _BATTLELAB_HOST_SUFFIXES):
        return True
    if host in ("github.com", "www.github.com", "api.github.com", "codeload.github.com"):
        segs = [s for s in parts.path.split("/") if s]
        if segs[:1] == ["repos"]:
            segs = segs[1:]
        return bool(segs) and segs[0].lower() in _BATTLELAB_GITHUB_OWNERS
    return False


def require_battlelab_service(service: str, url: str | None = None) -> None:
    """Raise :class:`ServiceOff` when this instance may not use the BattleLab-run ``service``.
    ``url``, when given, is checked too: only a BattleLab URL is refused, so a re-pointed endpoint
    (W6) or an operator's own override passes."""
    if current().battlelab_services:
        return
    if url is None or is_battlelab_url(url):
        raise ServiceOff(service)


# --------------------------------------------------------------------------------------------
# The one seam a re-pointable client asks (W6).

#: What ``ServiceOff`` calls each re-pointable feature.
SERVICE_NAMES: Mapping[str, str] = MappingProxyType(
    {
        "relay": "The Home Free relay",
        "gallery": "The public gallery",
        "plugin_feed": "The plugin feed",
        "freshness": "The freshness service",
        "updates_repo": "Update checks",
        "analytics": "Usage analytics",
    }
)


#: The product's name in the server's own words (#2551 W1): an exact token, rendered by
#: :func:`named` at use, never with ``str.format``.
PRODUCT_TOKEN = "{product}"  # noqa: S105 — a placeholder, not a secret


def named(text: str) -> str:
    """``text`` (the server's own words) with ``{product}`` as the current brand's name, read at
    use, so a brand saved while the app runs is the name said next. Render the template before
    any value goes in: a title or a reply that holds the token is never rendered."""
    return text.replace(PRODUCT_TOKEN, current().name) if PRODUCT_TOKEN in text else text


class NamedWords(Mapping[str, Any]):
    """Words by code that may say ``{product}``, rendered by :func:`named` at every read, so each
    reader of a module's table says the current brand's name. A value is the words, or a
    ``(level, words)`` pair whose words are rendered."""

    def __init__(self, words: Mapping[str, Any]) -> None:
        self._words = dict(words)

    def __getitem__(self, code: str) -> Any:
        v = self._words[code]
        return named(v) if isinstance(v, str) else (v[0], named(v[1]))

    def __iter__(self) -> Iterator[str]:
        return iter(self._words)

    def __len__(self) -> int:
        return len(self._words)


def unit_label() -> str:
    """The product's name in a systemd unit's ``--description``: without ``%``, which systemd
    reads as a specifier."""
    return current().name.replace("%", "")


def endpoint(key: str, b: Brand | None = None) -> str | None:
    """Where the feature ``key`` (an ``[endpoints]`` key) goes in this instance:

    - the brand's own service, when the brand names one;
    - ``None`` when this instance uses what it uses today, BattleLab's own service or the
      install's configuration (the stock edition, or a white-label install that renamed nothing);
    - otherwise :class:`ServiceOff`: a renamed instance never falls back to BattleLab's.

    A brand URL was validated at load (scheme, no BattleLab host, its trust roots present), so a
    client that gets one uses it with :func:`trust_path` for the matching trust root, never a
    bundled one."""
    if key not in SERVICE_NAMES:
        raise KeyError(key)
    b = b or current()
    url = b.endpoints.get(key)
    if url:
        return url
    if b.battlelab_services:
        return None
    raise ServiceOff(SERVICE_NAMES[key])


def trust_path(name: str, b: Brand | None = None) -> Path:
    """A private file holding exactly the bytes the snapshot read for the pack's ``trust/<name>``,
    for a tool that reads a path (``ssh-keygen -Y verify -f``). The pack's own file is never
    handed on: it may change after load, and the feature must verify against what was checked.
    Raises :class:`KeyError` when the brand has no such trust root (the load refused any endpoint
    that needs one, so a client only asks for a root its endpoint has)."""
    b = b or current()
    t = b.trust[name]
    tdir = state_dir() / "trust.d"
    target = tdir / f"{t.fingerprint}-{name}"
    try:
        if target.read_bytes() == t.data:
            return target
    except OSError:
        pass
    tdir.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=tdir, prefix=f".{name}.")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(t.data)
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise
    return target


# --------------------------------------------------------------------------------------------
# The generated reference and the installer's check (#2551 W7).

_FILE_LABELS: Mapping[str, str] = MappingProxyType(
    {
        "lockup_dark": "The lockup (mark and name) on a dark ground",
        "lockup_light": "The lockup on a light ground",
        "mark": "The square mark: app icon, favicon, small places",
    }
)
_TEXT_TYPES = ("text", "text (newlines allowed)")


def _code(v: str) -> str:
    return f"`{v}`"


def _limits(f: FieldSpec) -> str:
    if f.schemes:
        schemes = " or ".join(_code(s + ":") for s in f.schemes)
        return f"{schemes}; at most {f.max} characters; a host, no user or password"
    if f.min is not None:
        return f"{f.min} to {f.max}"
    if f.choices:
        if len(f.choices) == 1:
            return "must be " + _code(f.choices[0])
        return "one of " + ", ".join(_code(c) for c in f.choices)
    if f.key == "hq.contacts":
        return f"at most {f.max} contacts"
    if f.key == "endpoints.updates_repo":
        return f"owner and name at most {f.max} characters each"
    if f.key.startswith("colors."):
        return "WCAG AA (see the note)"
    if f.max is not None:
        return f"at most {f.max} characters"
    return ""


def _needed_by(target: str) -> list[str]:
    return [f.key for f in FIELDS if target in f.needs]


def _required(f: FieldSpec) -> str:
    if f.required == "always":
        return "yes, in every contact" if f.key.startswith("hq.contacts[].") else "yes, not empty"
    if f.required == "renamed":
        return "when `name` is not BattleLab"
    by = _needed_by(f.key)
    if by:
        return "when " + " or ".join(_code(k) for k in by) + " is set"
    return "no"


def _notes(f: FieldSpec) -> str:
    out = [f.note] if f.note else []
    if f.needs:
        out.append("Needs " + ", ".join(_code(n) for n in f.needs) + ".")
    if f.key.startswith("endpoints.") and (f.schemes or f.key == "endpoints.updates_repo"):
        out.append("May not name a BattleLab service.")
    if f.pack_only:
        out.append("Pack only.")
    return " ".join(out)


def _cell(text: str) -> str:
    return text.replace("|", "\\|")


def reference_markdown() -> str:
    """The ``brand.toml`` and file reference of ``docs/whitelabel.md``, generated from
    :data:`FIELDS` and the file constants the loader reads."""
    rows = [
        "| Key | Type | Limits | Required | Default | Notes |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for f in FIELDS:
        cells = (
            _code(f.key),
            f.type,
            _limits(f),
            _required(f),
            (_code(f.default) if " " not in f.default else f.default) if f.default else "empty",
            _notes(f),
        )
        rows.append("| " + " | ".join(_cell(c) for c in cells) + " |")
    kib, mib = 1024, 1024 * 1024
    files = [
        "| File | What | Formats and limits | Required |",
        "| --- | --- | --- | --- |",
    ]
    for role, (stem, lo, hi) in KIT_ROLES.items():
        files.append(
            f"| `{stem}.svg` or `{stem}.png` | {_FILE_LABELS[role]} | SVG at most "
            f"{SVG_MAX_BYTES // kib} KB, {SVG_MAX_ELEMENTS} elements, {SVG_MAX_DEPTH} levels "
            f"deep, viewBox width/height {lo} to {hi}; or PNG at most {RASTER_MAX_BYTES // mib} MB "
            "| no |"
        )
    files.append(
        f"| `{OG_STEM}.png` or `{OG_STEM}.jpg` | The link-preview image (1200×630) | PNG or JPEG, "
        f"at most {RASTER_MAX_BYTES // mib} MB | no |"
    )
    for kind, (types, cap) in CONTACT_MEDIA.items():
        exts = ", ".join(f"`.{e}`" for e in types.values())
        what = "The contact's portrait" if kind == "portrait" else "The contact's looping video"
        files.append(
            f"| `{HQ_DIR}/<id>/{kind}.*` | {what} | {exts}, at most {cap // mib} MB | no |"
        )
    for name in TRUST_FILES:
        by = _needed_by(f"{TRUST_DIR}/{name}")
        need = ("when " + " or ".join(_code(k) for k in by) + " is set") if by else "no"
        files.append(
            f"| `{TRUST_DIR}/{name}` | A trust root (OpenSSH allowed_signers) | text, at most "
            f"{TRUST_MAX_BYTES // kib} KB, at least one signer | {need} |"
        )
    files.append(
        f"| the whole pack | Every file in the folder | at most {BRAND_MAX_BYTES // mib} MB, "
        "no symlinks | |"
    )
    return "\n".join(rows) + "\n\n" + "\n".join(files) + "\n"


#: Hosts reserved for examples (RFC 2606, RFC 6761): the sample pack's placeholders.
_SAMPLE_HOSTS = ("example", "example.com", "example.net", "example.org")


def sample_addresses(b: Brand) -> list[str]:
    """The brand's links and endpoints that still point at a reserved example host, as
    ``field host`` lines: the sample pack's placeholders, which an operator must replace."""
    out = []
    urls = {f"links.{k}": getattr(b.links, k) for k in Links.__dataclass_fields__}
    urls.update({f"endpoints.{k}": v for k, v in b.endpoints.items()})
    for key, url in urls.items():
        if url.startswith("mailto:"):
            host = url.rpartition("@")[2]
        elif url.startswith(("https:", "wss:")):
            host = urlsplit(url).hostname or ""
        else:
            continue
        host = host.lower().rstrip(".")
        if any(host == s or host.endswith("." + s) for s in _SAMPLE_HOSTS):
            out.append(f"{key} {host}")
    return out


def check(pack: str | None, environ: Mapping[str, str] | None = None) -> Brand:
    """The brand a white-label install with ``pack`` (or none) starts with: the production
    loader, the trust checks included. Raises :class:`BrandError` for a pack start-up refuses."""
    env = dict(os.environ if environ is None else environ)
    env[EDITION_ENV] = WHITELABEL
    env.pop(BRAND_DIR_ENV, None)
    if pack:
        env[BRAND_DIR_ENV] = pack
    return load(env)


def main(argv: list[str] | None = None) -> int:
    """``python -m agent_sessions.brand``: ``check [<pack>]`` (the installer's preflight: the
    brand's name on stdout, warnings on stderr, exit 1 naming the field it refuses) and
    ``fields`` (the generated reference)."""
    import argparse
    import sys

    p = argparse.ArgumentParser(prog="python -m agent_sessions.brand")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check", help="load a white-label brand pack the way start-up does")
    c.add_argument("pack", nargs="?", default="", help="the pack folder (none: no pack)")
    sub.add_parser("fields", help="print the brand.toml reference (Markdown)")
    args = p.parse_args(argv)
    if args.cmd == "fields":
        sys.stdout.write(reference_markdown())
        return 0
    try:
        b = check(args.pack or None)
    except BrandError as e:
        print(f"{e.field}: {e.message}", file=sys.stderr)
        return 1
    except OSError as e:
        print(f"pack: {e}", file=sys.stderr)
        return 1
    if b.problem:
        print(
            f"warning: the brand saved in the app does not load ({b.problem}); "
            "the deck starts with the layers below it",
            file=sys.stderr,
        )
    for line in sample_addresses(b):
        key, host = line.split(" ", 1)
        print(
            f"warning: {key} points at {host}, a placeholder of the sample pack: "
            "replace it with your own address before you go live",
            file=sys.stderr,
        )
    print(b.name)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
