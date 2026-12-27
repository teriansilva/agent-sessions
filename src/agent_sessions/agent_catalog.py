"""Public agent definitions: release-bundled authority and verified remote updates (#1370).

The installed release supplies a usable catalog without a network request. Once a remote
catalog has been accepted, it decides membership: an agent it omits gets no bundled fallback,
and an expired remote recipe is installable on release authority only when its exact digest is
bundled. The recipe for an agent both catalogs list is the newer one (#1861): a bundled entry
whose `identity.version` is strictly higher replaces the remote entry, fresh or expired; a tie or
an unparseable version keeps the remote one. Damaged evidence is never first use.
The legacy ``plugins`` package/state names remain installation compatibility details.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

from . import brand
from .error_text import said
from .plugins import feed

BUNDLED_FILE = Path(__file__).with_name("agent_catalog.json")
SOURCE_URL = "https://github.com/teriansilva/agent-sessions/tree/main/release/recipes/linux-x64"
HISTORY_URL = "https://github.com/teriansilva/agent-sessions/commits/main/release/recipes/linux-x64"
_VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)")


@dataclass(frozen=True)
class Choice:
    entry: feed.Entry
    source: str | None
    reason: str | None = None
    included: bool = False


@dataclass(frozen=True)
class Catalog:
    choices: tuple[Choice, ...]
    sequence: int | None
    expires_at: int | None
    digest: str
    bundled_digest: str
    source: str
    stale: bool = False
    error: str | None = None


def bundled() -> tuple[tuple[feed.Entry, ...], str]:
    data = BUNDLED_FILE.read_bytes()
    doc = feed.decode(data)
    if set(doc) != {"format", "agents"} or type(doc["format"]) is not int or doc["format"] != 1:
        raise feed.FeedError(
            said(
                "the bundled agent catalog has an unsupported format",
                "errorsAgents.catalog.bundledAgentCatalogUnsupported",
            )
        )
    if not isinstance(doc["agents"], list) or not 0 < len(doc["agents"]) <= feed.MAX_PLUGINS:
        raise feed.FeedError(
            said(
                "the bundled agent catalog has an invalid agent list",
                "errorsAgents.catalog.bundledAgentCatalogInvalid",
            )
        )
    entries = tuple(feed.entry(raw, signed=True) for raw in doc["agents"])
    if len({e.manifest.id for e in entries}) != len(entries):
        raise feed.FeedError(
            said(
                "the bundled agent catalog has duplicate identities",
                "errorsAgents.catalog.bundledAgentCatalogDuplicate",
            )
        )
    return entries, hashlib.sha256(data).hexdigest()


#: Why an API runtime entry needs no install (rendered at use, #2551 W1).
INCLUDED = "Included with {product}; configure its source agent."


def current() -> Catalog:
    """Read one verified selection; unavailable entries remain visible for diagnosis."""
    entries, bundle_digest = bundled()
    by_digest = {e.digest: e for e in entries}
    included = {e.manifest.id for e in entries if e.manifest.runtime == "api"}
    try:
        remote = feed.historical()
        # One usability rule (#1730): a long cut is fresh only with its current freshness
        # statement. Damaged freshness evidence is unavailable trust evidence, like the cut's.
        stale = remote is not None and not feed.fresh(remote)
    except (ValueError, OSError):
        reason = said(
            "Saved catalog trust evidence is unavailable. Restore it before installing.",
            "errorsAgents.catalog.trustUnavailable",
        )
        return Catalog(
            tuple(Choice(e, None, reason, e.manifest.id in included) for e in entries),
            None,
            None,
            bundle_digest,
            bundle_digest,
            "unavailable",
            error=reason,
        )
    if remote is None:
        return Catalog(
            tuple(
                Choice(
                    e,
                    None if e.manifest.id in included else "bundled",
                    said(
                        brand.named(INCLUDED),
                        "errorsAgents.catalog.included",
                        product=brand.current().name,
                    )
                    if e.manifest.id in included
                    else None,
                    e.manifest.id in included,
                )
                for e in entries
            ),
            None,
            None,
            bundle_digest,
            bundle_digest,
            "bundled",
        )
    by_id = {e.manifest.id: e for e in entries}
    choices = []
    seen = set()
    for entry in remote.entries:
        seen.add(entry.manifest.id)
        bundled_entry = by_id.get(entry.manifest.id)
        if bundled_entry is not None and _newer(bundled_entry, entry):
            choices.append(Choice(bundled_entry, "bundled"))
            continue
        source = "signed" if not stale else "bundled" if entry.digest in by_digest else None
        reason = (
            None
            if source
            else said(
                "The remote catalog expired; refresh before installing.",
                "errorsAgents.catalog.expired",
            )
        )
        choices.append(Choice(entry, source, reason))
    for entry in entries:
        if entry.manifest.id not in seen:
            builtin = entry.manifest.id in included
            reason = (
                said(
                    brand.named(INCLUDED),
                    "errorsAgents.catalog.included",
                    product=brand.current().name,
                )
                if builtin
                else said(
                    "Not in the signed agent catalog this host accepted; "
                    "a catalog update that lists it makes it installable.",
                    "errorsAgents.catalog.notListed",
                )
            )
            choices.append(Choice(entry, None, reason, builtin))
    return Catalog(
        tuple(choices),
        remote.sequence,
        remote.expires_at,
        remote.digest,
        bundle_digest,
        "remote",
        stale=stale,
    )


def _version(entry: feed.Entry) -> tuple[int, int, int] | None:
    """`identity.version` when it is exactly `X.Y.Z`; anything else is unordered."""
    found = _VERSION.fullmatch(entry.manifest.identity.version)
    return tuple(int(x) for x in found.groups()) if found else None


def _newer(bundled_entry: feed.Entry, remote_entry: feed.Entry) -> bool:
    """Only a strictly higher, parseable bundled version replaces the remote recipe (#1861)."""
    ours, theirs = _version(bundled_entry), _version(remote_entry)
    return ours is not None and theirs is not None and ours > theirs


def select(agent_id: str) -> tuple[Choice, int | None]:
    catalog = current()
    choice = next((c for c in catalog.choices if c.entry.manifest.id == agent_id), None)
    if choice is None:
        raise feed.FeedError(
            said(
                "the catalog does not offer this agent",
                "errorsAgents.catalog.catalogDoesOfferAgent",
            )
        )
    if choice.source is None:
        raise feed.FeedError(
            choice.reason
            or said("this catalog entry cannot be installed", "errorsAgents.catalog.notInstallable")
        )
    return choice, catalog.sequence if choice.source == "signed" else None


def reviewed(digest: str, source: str) -> feed.Entry:
    """Recheck an exact review's authority immediately before staging an installation."""
    for choice in current().choices:
        if choice.entry.digest == digest and choice.source == source:
            return choice.entry
    raise feed.FeedError(
        said(
            "the catalog changed; review this installation again",
            "errorsAgents.catalog.catalogChangedReviewInstallation",
        )
    )
