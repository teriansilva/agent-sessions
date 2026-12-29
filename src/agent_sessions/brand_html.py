"""The brand on server-rendered HTML and its public files (#2551 W1).

Pages the server sends itself, the sign-in family (Jinja) and the entry HTML of the SPA and the
public viewers (``index.html``, ``share.html``, ``reply.html``, ``artifact.html``), carry
BattleLab's identity as shipped: a title, link-preview meta, icon/manifest links and the inline
logo slots ``<!-- brand:NAME -->…<!-- /brand:NAME -->`` that ``web/scripts/brand.mjs`` fills.

For the **stock** brand nothing here runs: the pages are served byte for byte as built. For a
**custom** brand (any pack or in-app layer) :func:`rebrand` rewrites exactly those places from
the snapshot, and nothing else. It never touches a script (the CSP hashes the inline theme-init
script of the served ``index.html``), and every value it writes is HTML-escaped. A renamed brand
never shows BattleLab's kit: without its own lockup it gets a text wordmark in Nightjar's
display face, without its own mark a generated initial on Nightjar's plate, and without its own
link-preview image no image at all.

The brand's files are public, immutable per hash, at ``/brand/<hash>/<file>``: the validated kit
(``lockup_dark``/``lockup_light``/``mark`` as ``.svg`` or ``.png``), the link-preview image
(``og.*``), the generated icon when there is no mark (``icon.svg``) and the web app manifest
(``manifest.webmanifest``). They have to be public: the sign-in page, link-preview crawlers and
the public viewers load them before anyone signs in, and a logo is meant to be seen. An older
hash redirects to the current one (an open page outlives a brand save), never cached.
"""

from __future__ import annotations

import html
import json
import re
import threading
import xml.etree.ElementTree as ET  # noqa: S405 - parses only brand.py's sanitised output
from collections import OrderedDict
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse, Response
from fastapi.templating import Jinja2Templates

from . import brand as _brand
from . import brand_accent

ROUTE = "/brand"
#: The ``<meta name>`` carrying a custom brand's public identity in a page it rebrands.
BRAND_META = "x-brand"
#: The brand's accent override sheet under ``/brand/<hash>/`` (``brand_accent.sheet``).
ACCENT_SHEET = "accent.css"
EXT = {
    "image/svg+xml": "svg",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "video/webm": "webm",
    "video/mp4": "mp4",
}

#: Nightjar's defaults, the base every brand keeps (the accent is the brand's when it sets one).
DEFAULT_ACCENT = "#FFB000"
ON_ACCENT = "#120C00"
APP_GROUND = "#0d0e10"
#: Nightjar's chamfered plate (the panel cut), the ground of a generated icon.
_PLATE = "M14 0 H64 V50 L50 64 H0 V14 Z"

_SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", _SVG_NS)

_IMMUTABLE = "public, max-age=31536000, immutable"
#: A standalone SVG answer can't run anything even if the sanitiser ever missed something.
FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox"


def custom(b: _brand.Brand) -> bool:
    """Whether anything differs from the stock build (a pack or an in-app layer is present): the
    brand's own files are served then (a contact's portrait included)."""
    return b.layers != ("builtin",)


#: The kit files that change how the brand looks (its logos and its link preview), not its HQ.
_LOOK_ASSETS = (*_brand.KIT_ROLES, _brand.OG_STEM)
_STOCK_LINKS = _brand.Links(**_brand._BUILTIN["links"])


def custom_look(b: _brand.Brand) -> bool:
    """Whether the brand changes what the stock identity looks like: its name, short name,
    tagline, links, colours or a logo or link-preview file. A layer that only sets HQ (the
    Generals switch, its contacts, the default contact), the wording or an endpoint keeps
    BattleLab's own kit, so its pages, icon and logos stay the stock ones rather than a generated
    initial beside the name."""
    return (
        b.renamed
        or b.short_name != _brand.BUILTIN_NAME
        or b.tagline != _brand._BUILTIN["tagline"]
        or b.links != _STOCK_LINKS
        or bool(b.colors)
        or any(role in b.assets for role in _LOOK_ASSETS)
    )


# --------------------------------------------------------------------------------------------
# Files


def _initial(name: str) -> str:
    for ch in name:
        if ch.isalnum():
            return ch.upper()
    return "·"


def _accent(b: _brand.Brand) -> str:
    return b.colors.get("dark", {}).get("accent") or DEFAULT_ACCENT


def initial_icon(name: str, accent: str | None) -> bytes:
    """The neutral icon of a name without a mark: its initial on Nightjar's plate, in the dark
    accent. Settings → Brand previews an unsaved name with it (``/api/brand/preview``)."""
    letter = html.escape(_initial(name))
    return (
        f'<svg xmlns="{_SVG_NS}" viewBox="0 0 64 64">'
        f'<path d="{_PLATE}" fill="{accent or DEFAULT_ACCENT}"/>'
        f'<text x="32" y="44" text-anchor="middle" font-family="system-ui, sans-serif" '
        f'font-weight="700" font-size="34" fill="{ON_ACCENT}">{letter}</text></svg>'
    ).encode()


def generated_icon(b: _brand.Brand) -> bytes:
    """The neutral icon of a brand without its own mark: its initial on Nightjar's plate."""
    return initial_icon(b.name, _accent(b))


def _icon(b: _brand.Brand) -> tuple[str, bytes, str]:
    mark = b.assets.get("mark")
    if mark is not None:
        return f"mark.{EXT[mark.mime]}", mark.data, mark.mime
    return "icon.svg", generated_icon(b), "image/svg+xml"


def manifest(b: _brand.Brand) -> dict[str, Any]:
    """The web app manifest of a custom brand. Same app identity (``id``/``scope``) and launch
    behaviour as the built one (``web/vite.config.ts``), so an installed app keeps being the same
    app; only the name, description and icons are the brand's. Paths are absolute: the manifest
    lives under ``/brand/<hash>/``, where a relative ``start_url`` would resolve wrongly."""
    name, data, mime = _icon(b)
    size = _brand.png_size(data) if mime == "image/png" else None
    icon = {
        "src": f"{ROUTE}/{b.hash}/{name}",
        "sizes": f"{size[0]}x{size[1]}" if size else "any",
        "type": mime,
        "purpose": "any",
    }
    return {
        "name": b.name,
        "short_name": b.short_name or b.name,
        "description": b.tagline or b.name,
        "theme_color": APP_GROUND,
        "background_color": APP_GROUND,
        "display": "standalone",
        "start_url": "/hq",
        "id": "/",
        "scope": "/",
        "launch_handler": {"client_mode": ["focus-existing", "auto"]},
        "handle_links": "preferred",
        "icons": [icon],
    }


_FILES_LOCK = threading.Lock()
_FILES: dict[str, dict[str, tuple[bytes, str]]] = {}


def files(b: _brand.Brand) -> dict[str, tuple[bytes, str]]:
    """Every file ``/brand/<hash>/`` serves for ``b``: file name → (bytes, content type). Built
    once per hash; only the active brand's are kept (an older hash's are dropped)."""
    with _FILES_LOCK:
        hit = _FILES.get(b.hash)
        if hit is not None:
            return hit
        out: dict[str, tuple[bytes, str]] = {}
        for role, asset in b.assets.items():
            out[f"{role}.{EXT[asset.mime]}"] = (asset.data, asset.mime)
        name, data, mime = _icon(b)
        out[name] = (data, mime)
        sheet = brand_accent.sheet(b.colors)
        if sheet is not None:
            out[ACCENT_SHEET] = (sheet.encode(), "text/css; charset=utf-8")
        out["manifest.webmanifest"] = (
            json.dumps(manifest(b), ensure_ascii=False, indent=1).encode(),
            "application/manifest+json",
        )
        _FILES.clear()
        _FILES[b.hash] = out
        return out


def urls(b: _brand.Brand) -> dict[str, str | None]:
    """Where the brand's files are, for ``/api/config`` (the SPA's head and kit, W1). The stock
    brand points at what the build ships; a custom one at ``/brand/<hash>/``, with ``None`` for a
    lockup it didn't bring (the SPA then sets the name as a wordmark)."""
    if not custom_look(b):
        return {
            "icon": "/favicon.svg",
            "lockup_dark": None,
            "lockup_light": None,
            "og": "/og-image.png",
            "manifest": "/manifest.webmanifest",
            "accent": None,
        }

    def at(role: str) -> str | None:
        a = b.assets.get(role)
        return f"{ROUTE}/{b.hash}/{role}.{EXT[a.mime]}" if a is not None else None

    return {
        "icon": f"{ROUTE}/{b.hash}/{_icon(b)[0]}",
        "lockup_dark": at("lockup_dark"),
        "lockup_light": at("lockup_light"),
        "og": at("og"),
        "manifest": f"{ROUTE}/{b.hash}/manifest.webmanifest",
        # The accent sheet, when the brand sets colours (loaded after the app's own tokens).
        "accent": f"{ROUTE}/{b.hash}/{ACCENT_SHEET}" if ACCENT_SHEET in files(b) else None,
    }


# --------------------------------------------------------------------------------------------
# HTML

_SLOT = re.compile(r"<!-- brand:([a-z-]+) -->.*?<!-- /brand:\1 -->", re.S)
_TITLE = re.compile(r"(<title>)(.*?)(</title>)", re.S)
_META = re.compile(
    r'[ \t]*<meta (?P<attr>property|name)="(?P<key>(?:og|twitter):[a-z]+)" content="[^"]*"\s*/?>'
    r"[ \t]*\n?"
)
_LINK_ICON = re.compile(r'<link rel="icon"[^>]*>')
_LINK_APPLE = re.compile(r'[ \t]*<link rel="apple-touch-icon"[^>]*>[ \t]*\n?')
_LINK_MANIFEST = re.compile(r'<link rel="manifest"[^>]*>')


def _esc(s: str) -> str:
    return html.escape(s, quote=True)


def _inline_svg(data: bytes, cls: str, label: str | None) -> str:
    """A sanitised kit SVG for inlining: CSS sizes it, and it gets the slot's class and role."""
    root = ET.fromstring(data)  # noqa: S314 - brand.py's own sanitised, DTD-free output
    for attr in ("class", "role", "aria-label", "aria-hidden", "focusable", "width", "height"):
        root.attrib.pop(attr, None)
    root.set("class", cls)
    if label is None:
        root.set("aria-hidden", "true")
        root.set("focusable", "false")
    else:
        root.set("role", "img")
        root.set("aria-label", label)
    return ET.tostring(root, encoding="unicode")


def _kit(b: _brand.Brand, role: str, cls: str, label: str | None) -> str:
    asset = b.assets[role]
    if asset.mime == "image/svg+xml":
        return _inline_svg(asset.data, cls, label)
    alt = _esc(label) if label is not None else ""
    return f'<img class="{cls}" src="{ROUTE}/{b.hash}/{role}.{EXT[asset.mime]}" alt="{alt}">'


def _slot(name: str, b: _brand.Brand) -> str:
    if name.startswith("lockup"):
        dark, light = b.assets.get("lockup_dark"), b.assets.get("lockup_light")
        if dark is None and light is None:
            return f'<span class="brand-wordmark">{_esc(b.name)}</span>'
        if dark is not None and light is not None:
            return _kit(b, "lockup_dark", "brand-lockup brand-custom brand-on-dark", b.name) + _kit(
                b, "lockup_light", "brand-lockup brand-custom brand-on-light", b.name
            )
        return _kit(
            b, "lockup_dark" if dark else "lockup_light", "brand-lockup brand-custom", b.name
        )
    if "mark" not in b.assets:
        return ""  # no BattleLab mark or glyph on a brand that brought none
    return _kit(b, "mark", f"brand-{name} brand-custom", None)


def _meta(b: _brand.Brand, og: str | None):
    title = b.name + (f" — {b.tagline}" if b.tagline else "")

    def sub(m: re.Match[str]) -> str:
        attr, key = m["attr"], m["key"]
        field = key.split(":", 1)[1]
        if field == "title":
            value: str | None = title
        elif field == "description":
            value = b.tagline or None
        elif field == "image":
            value = og
        elif key == "twitter:card":
            value = "summary_large_image" if og else "summary"
        else:
            return m[0]  # og:type and anything else carry no identity
        if value is None:
            return ""
        indent = m[0][: len(m[0]) - len(m[0].lstrip(" \t"))]
        tail = "\n" if m[0].endswith("\n") else ""
        return f'{indent}<meta {attr}="{key}" content="{_esc(value)}" />{tail}'

    return sub


def rebrand(text: str, b: _brand.Brand) -> str:
    """``text`` (a whole HTML page) with the brand's identity in place of the shipped one. The
    stock brand returns it unchanged."""
    if not custom_look(b):
        return text
    u = urls(b)
    text = _SLOT.sub(lambda m: f"<!-- brand:{m[1]} -->{_slot(m[1], b)}<!-- /brand:{m[1]} -->", text)
    text = _TITLE.sub(
        lambda m: m[1] + m[2].replace(_brand.BUILTIN_NAME, _esc(b.name)) + m[3], text, count=1
    )
    text = _META.sub(_meta(b, u["og"]), text)
    icon_name, icon_data, icon_mime = _icon(b)
    text = _LINK_ICON.sub(
        lambda _m: f'<link rel="icon" type="{icon_mime}" href="{u["icon"]}" />', text
    )
    # iOS draws no SVG home-screen icon: keep the link only for a raster mark.
    apple = (
        f'<link rel="apple-touch-icon" href="{u["icon"]}" />' if icon_mime == "image/png" else ""
    )
    text = _LINK_APPLE.sub(lambda m: m[0].replace(m[0].strip(), apple) if apple else "", text)
    text = _LINK_MANIFEST.sub(lambda _m: f'<link rel="manifest" href="{u["manifest"]}">', text)
    if u["accent"]:
        # Last in the head, so it wins over the page's own tokens on equal specificity.
        text = text.replace(
            "</head>", f'<link rel="stylesheet" href="{u["accent"]}" data-brand-accent>\n</head>', 1
        )
    # The identity for the page's own script (web/src/app/brand.ts `brandFromPage`): data in an
    # attribute, never a script, so no CSP change and nothing to execute.
    ident = _esc(json.dumps(public_identity(b), ensure_ascii=False, separators=(",", ":")))
    text = text.replace("</head>", f'<meta name="{BRAND_META}" content="{ident}">\n</head>', 1)
    return text


_PAGES_LOCK = threading.Lock()
_PAGES: OrderedDict[tuple[str, int, int, str], bytes] = OrderedDict()


def _rebranded(page: Path, b: _brand.Brand) -> bytes:
    st = page.stat()
    key = (str(page), st.st_mtime_ns, st.st_size, b.hash)
    with _PAGES_LOCK:
        hit = _PAGES.get(key)
        if hit is not None:
            _PAGES.move_to_end(key)
            return hit
    out = rebrand(page.read_text(encoding="utf-8"), b).encode("utf-8")
    with _PAGES_LOCK:
        _PAGES[key] = out
        while len(_PAGES) > 16:
            _PAGES.popitem(last=False)
    return out


def page_response(page: Path, headers: dict[str, str] | None = None) -> Response:
    """A built HTML page: as built for the stock brand, rebranded for a custom one."""
    b = _brand.current()
    if not custom_look(b):
        return FileResponse(page, headers=headers)
    return HTMLResponse(_rebranded(page, b), headers=headers)


class BrandedTemplates(Jinja2Templates):
    """Jinja templates whose rendered page goes through :func:`rebrand` (the logo slots and the
    head). The copy itself names ``{{ brand().name }}``; the slots are filled here because their
    stock content is generated by ``web/scripts/brand.mjs`` and checked against the kit."""

    def TemplateResponse(self, *args: Any, **kwargs: Any) -> Any:  # noqa: N802 - starlette's name
        response = super().TemplateResponse(*args, **kwargs)
        b = _brand.current()
        if custom_look(b):
            response.body = rebrand(response.body.decode("utf-8"), b).encode("utf-8")
            response.headers["content-length"] = str(len(response.body))
        return response


# --------------------------------------------------------------------------------------------
# Route


def public_identity(b: _brand.Brand) -> dict[str, Any]:
    """What a page's own script may read (the ``x-brand`` meta, :data:`BRAND_META`): the identity a
    visitor sees on the page anyway (name, tagline, links, attribution, file URLs), none of the
    instance's switches or state. The public viewers have no config, so this is how they know."""
    pub = b.public()
    return {
        "name": pub["name"],
        "short_name": pub["short_name"],
        "tagline": pub["tagline"],
        "links": pub["links"],
        # whether it is BattleLab itself, never the upstream's name: a renamed page never names it
        "attribution": {"based_on": pub["attribution"]["based_on"]},
        "urls": urls(b),
        "hash": pub["hash"],
    }


def contact_media_url(b: _brand.Brand, contact_id: str, kind: str) -> str | None:
    """Where a brand contact's ``portrait`` or ``loop`` is served (W3), or None without one."""
    a = b.assets.get(_brand.contact_asset(contact_id, kind))
    if a is None:
        return None
    return f"{ROUTE}/{b.hash}/{_brand.contact_asset(contact_id, kind)}.{EXT[a.mime]}"


def register(app: FastAPI) -> None:
    @app.get(ROUTE + "/{brand_hash}/" + _brand.HQ_DIR + "/{contact_id}/{name}")
    async def brand_contact_file(brand_hash: str, contact_id: str, name: str) -> Response:
        """A brand contact's portrait or loop (W3): the same exact-name lookup."""
        return await brand_file(brand_hash, f"{_brand.HQ_DIR}/{contact_id}/{name}")

    @app.get(ROUTE + "/{brand_hash}/{name}")
    async def brand_file(brand_hash: str, name: str) -> Response:
        b = _brand.current()
        if not custom(b):
            raise HTTPException(status_code=404, detail="not found")
        served = files(b)
        if name not in served:
            raise HTTPException(status_code=404, detail="not found")
        if brand_hash != b.hash:
            return RedirectResponse(
                f"{ROUTE}/{b.hash}/{name}", status_code=307, headers={"Cache-Control": "no-store"}
            )
        data, mime = served[name]
        headers = {"Cache-Control": _IMMUTABLE, "X-Content-Type-Options": "nosniff"}
        if mime == "image/svg+xml":
            headers["Content-Security-Policy"] = FILE_CSP
        return Response(data, media_type=mime, headers=headers)
