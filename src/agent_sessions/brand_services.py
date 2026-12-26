"""Settings → About → Services (#2551 W6): what this deck reaches beyond the machine, and who
runs it.

One row per network feature, from the same calls the features themselves make (``brand.endpoint``,
``update._repo_url``, ``analytics.recipient``), so the list can't claim a service the feature
doesn't use. A row's ``state``:

- ``battlelab``: BattleLab's own service (the stock edition);
- ``brand``: the brand's own service, with the trust files that sign what it serves;
- ``install``: what this install's own configuration names (``AGENT_SESSIONS_RELAY_URL``,
  ``AGENT_SESSIONS_REPO``), which the app can't see or vouch for here;
- ``off``: not available in this edition: the brand names no such service.

The in-app manual is listed too, though it is read from this machine: in a renamed deck it is the
brand pack's ``docs/`` (``brand``, with its page count) or off, never BattleLab's (``battlelab``:
the manual this release shipped). Its ``problem`` names why a pack's manual is refused.

Read-only, and nothing here makes a request.
"""

from __future__ import annotations

import os

from . import brand, docs_index

#: Trust files that sign what each feature serves, in the order About lists them.
_TRUST: dict[str, tuple[str, ...]] = {
    "gallery": ("feed-signers",),
    "plugin_feed": ("feed-signers", "catalog-signers"),
    "freshness": ("freshness-signers",),
    "updates_repo": ("release-signers",),
}


def _row(key: str, state: str, url: str | None, b: brand.Brand) -> dict:
    trust = []
    if state == "brand":
        trust = [
            {"file": f"trust/{n}", "fingerprint": b.trust[n].fingerprint}
            for n in _TRUST.get(key, ())
            if n in b.trust
        ]
    return {
        "key": key,
        "name": brand.SERVICE_NAMES[key],
        "state": state,
        "url": url,
        "trust": trust,
    }


def _endpoint_row(key: str, b: brand.Brand, stock_url: str | None) -> dict:
    try:
        own = brand.endpoint(key, b)
    except brand.ServiceOff:
        return _row(key, "off", None, b)
    return _row(key, "brand", own, b) if own else _row(key, "battlelab", stock_url, b)


def _relay(b: brand.Brand) -> dict:
    """The relay agent is its own process with its own unit: the app sees the brand, not the
    unit's ``AGENT_SESSIONS_RELAY_URL``. A renamed deck without a brand relay reaches one only if
    the install names its own."""
    own = b.endpoints.get("relay")
    if own:
        return _row("relay", "brand", own, b)
    if b.battlelab_services:
        return _row("relay", "battlelab", None, b)
    return _row("relay", "install", None, b)


def _updates(b: brand.Brand) -> dict:
    from . import update

    if update.edition_blocks():
        return _row("updates_repo", "off", None, b)
    url = update._repo_url()
    own = b.endpoints.get("updates_repo")
    if own and url == f"https://github.com/{own}.git":
        return _row("updates_repo", "brand", own, b)
    if (os.environ.get("AGENT_SESSIONS_REPO") or "").strip() == url and not brand.is_battlelab_url(
        url
    ):
        return _row("updates_repo", "install", url, b)
    return _row("updates_repo", "battlelab", url, b)


def _analytics(b: brand.Brand) -> dict:
    from . import analytics

    to = analytics.recipient(b)
    if to is None:
        return _row("analytics", "off", None, b)
    return _row("analytics", "brand" if to.key else "battlelab", to.url, b)


def _manual(b: brand.Brand) -> dict:
    """The manual's row: where HQ's manual answers come from (``docs_index.status``)."""
    st = docs_index.status(b)
    state = {"release": "battlelab", "pack": "brand"}.get(st["source"] or "", "off")
    if st["problem"]:
        state = "off"
    return {
        "key": "manual",
        "name": "The in-app manual",
        "state": state,
        "url": st["base"] or None,
        "trust": [],
        "pages": st["pages"],
        "problem": st["problem"],
    }


def services(b: brand.Brand | None = None) -> dict:
    """The rows, and ``trust_note``: whether any trust file in use could be changed by the account
    the deck runs as (a pack that isn't root-owned)."""
    from .gallery import gallery_client
    from .plugins import feed_client, freshness_client

    b = b or brand.current()
    rows = [
        _relay(b),
        _endpoint_row("plugin_feed", b, feed_client.LATEST),
        _endpoint_row("freshness", b, freshness_client.BASE),
        _updates(b),
        _endpoint_row("gallery", b, gallery_client.BASE),
        _analytics(b),
    ]
    in_use = {t["file"].removeprefix("trust/") for r in rows for t in r["trust"]}
    return {
        "edition": b.edition,
        # The manual sits after the updates, as About lists it (the W6 mockup).
        "services": [*rows[:4], _manual(b), *rows[4:]],
        "trust_note": any(not b.trust[n].protected for n in in_use),
    }
