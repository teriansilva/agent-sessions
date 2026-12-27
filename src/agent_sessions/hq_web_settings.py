"""Settings → AI → HQ → Websites (#2909, epic #2494 P9): the switch *HQ may open public websites*.
Invariant: `hq-browser.md`.

``<ask store>/websites.json`` (0600, atomic replace, one lock), written ONLY by the Commander
through `routes/hq_web.py` (an in-process request is refused, so HQ can't switch it on).
``enabled`` (off by default; turning it on is the consent, bound to the live password through
`hq_identity.fingerprint`) and ``revision`` (every write a compare-and-set). A document that doesn't
match exactly reads as off and refuses writes.

It works only where `hq_browser.APPROVED` is true: until then the switch isn't shown, can't be
turned on, and whatever is stored counts as off. On, it fetches the browser
(`hq_browser_install`). Off, it ends a running download and a running errand."""

from __future__ import annotations

import hmac
import json
import logging
import time
from pathlib import Path

from . import ask_store, hq_browser, hq_browser_install, hq_identity
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said

log = logging.getLogger(__name__)


class WebSettingsError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def path() -> Path:
    return ask_store.root() / "websites.json"


def fingerprint() -> str:
    """The consent's binding: an HMAC of the live password hash, for this purpose only."""
    return hq_identity.fingerprint("hq-websites")


def _whole(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 10**9


def _load_strict() -> dict:
    unreadable = WebSettingsError(
        503,
        said("the setting for websites could not be read", "errorsSystem.hqWebsites.unreadable"),
    )
    try:
        raw = json.loads(path().read_bytes())
    except FileNotFoundError:
        return {"enabled": False, "consent": None, "revision": 0}
    except (OSError, ValueError):
        raise unreadable from None
    if not isinstance(raw, dict) or set(raw) != {"enabled", "consent", "revision"}:
        raise unreadable
    c = raw["consent"]
    fine = c is None or (
        isinstance(c, dict)
        and set(c) == {"fingerprint", "at"}
        and isinstance(c["fingerprint"], str)
        and isinstance(c["at"], int | float)
    )
    if not (isinstance(raw["enabled"], bool) and _whole(raw["revision"]) and fine):
        raise unreadable
    return raw


def _state(s: dict) -> str:
    """``off``, ``on`` or ``needs_consent`` (on, but the password changed since)."""
    if not s["enabled"]:
        return "off"
    live = fingerprint()
    given = (s["consent"] or {}).get("fingerprint") or ""
    return "on" if live and hmac.compare_digest(given, live) else "needs_consent"


def on() -> bool:
    """Whether HQ may open websites: approved, switched on, and the consent holds. Blocking."""
    if not hq_browser.APPROVED:
        return False
    try:
        return _state(_load_strict()) == "on"
    except WebSettingsError:
        return False


def _fetch_if_useful() -> None:
    """The download, when this computer could use it. Blocking."""
    if on() and not hq_browser.blocked():
        hq_browser_install.fetch(on)


def resume() -> None:
    """At a start: a browser that is wanted and not there, because a download was cut off or this
    version pins a newer one. Blocking for a moment."""
    _fetch_if_useful()


def view() -> dict:
    """What Settings shows. Blocking."""
    if not hq_browser.APPROVED:
        return {"approved": False}
    try:
        s, unreadable = _load_strict(), False
    except WebSettingsError:
        s, unreadable = {"enabled": False, "consent": None, "revision": 0}, True
    return {
        "approved": True,
        "enabled": s["enabled"],
        "state": _state(s),
        "revision": s["revision"],
        "unreadable": unreadable,
        # Why no browser can run on this computer: ``bwrap``, ``container``, or "".
        "blocked": hq_browser.blocked(),
        "browser": hq_browser_install.status(),
    }


def update(body: object) -> dict:
    """The Commander's write, ``{"revision", "enabled"}`` (409 when stale). On while it is on gives
    the consent again and tries a failed download again. Blocking."""
    if not hq_browser.APPROVED:
        raise WebSettingsError(
            409,
            said(
                "HQ can't open websites in this version yet", "errorsSystem.hqWebsites.notOffered"
            ),
        )
    if (
        not isinstance(body, dict)
        or set(body) != {"revision", "enabled"}
        or not _whole(body["revision"])
        or not isinstance(body["enabled"], bool)
    ):
        raise WebSettingsError(
            422,
            said(
                "send the revision you read, and enabled as true or false",
                "errorsSystem.hqWebsites.badBody",
            ),
        )
    live = fingerprint()
    if body["enabled"] and not live:
        raise WebSettingsError(
            503,
            said(
                "your login could not be read, so this can't be turned on",
                "errorsSystem.hqWebsites.noLogin",
            ),
        )
    ask_store.root().mkdir(parents=True, exist_ok=True, mode=0o700)
    with json_write_lock(path()):
        s = _load_strict()
        if s["revision"] != body["revision"]:
            raise WebSettingsError(
                409,
                said(
                    "this was changed elsewhere; reload and choose again",
                    "errorsSystem.hqWebsites.changed",
                ),
            )
        s = {
            "enabled": body["enabled"],
            "consent": {"fingerprint": live, "at": time.time()} if body["enabled"] else None,
            "revision": s["revision"] + 1,
        }
        atomic_write_json(path(), s, mode=0o600)
    _fetch_if_useful()
    return view()
