"""Notify routes (#1841, #1746 P3b): a short copy of each bell event to the Commander's own
Telegram chat, Matrix DM or mail address, edited to "✓ resolved" when the event is handled.

A route is a messenger connector instance with ``enabled.notify`` and a ``notify`` block
(`connectors.store`). It is a SINK of the bell's own events: it reads only bell rows that carry a
``dispatch`` tag (#1837), never announces anything the bell didn't, never sends one event twice,
and never delays or replaces the bell or the push. Full contract:
``docs/invariants/notify-routes.md``.

**The ledger** is its own file (``AGENT_SESSIONS_NOTIFY_ROUTES_PATH``, 0600, `atomicjson` replace
under its own flock), read strictly: a document that exists but can't be read raises
:class:`StoreUnreadable`, no route sends, the views say so, and it is never rewritten. Shape::

    {"version": 1,
     "bundles":    {"<rb>": {"route", "opened_at", "seals_at", "sealed", "members": [<tag>, …]}},
     "member_of":  {"<route>|<tag>": "<rb>"},     # create-only: a tag joins ONE bundle per route
     "snap":       {"<route>|<tag>": {"class", "label", "link", "ts"}},
     "deliveries": {"<rb>": {"state", "claimed_at", "owner", "armed", "settled_at", "code",
                             "message_id", "generation", "destination", "connector", "counted",
                             "members", "sent", "resolved", "tried", "edits", "attempts",
                             "next_try"}},
     "evicted":    [{"rb", "route", "delivered_at", "evicted_at", "members": [{label, link}]}]}

**At most once per (route, bundle).** The delivery is a create-only claim written under the lock
before the provider call, with its owner (pid + process start). A second pass, in this process or
another, finds it and does nothing. A claim whose owner died after it ARMED the send (the write
just before the provider call) is ``unconfirmed`` and never re-sent; one that died before arming
sent nothing (``failed: interrupted``).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import os
import re
import secrets as _secrets
import threading
import time
from datetime import datetime
from pathlib import Path

from . import brand, hq_dispatch, i18n
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said

log = logging.getLogger("agent_sessions.notify_routes")

VERSION = 1
INTERVAL_S = 10
#: A bell row joins a route only while it is at most this old (and newer than the route's
#: ``since``). It is also what makes pruning safe: a pruned bundle's rows can never join again.
JOIN_MAX_AGE_S = 15 * 60
#: A held send (``held_unknown``) is decided by a later pass, or ``expired`` this long after its
#: newest member.
DELAY_CAP_S = 15 * 60
BUNDLE_MAX = 10
#: How long HQ's line is waited for when a route includes it (`hq_dispatch.GIVE_UP_S`).
LINE_WAIT_S = hq_dispatch.GIVE_UP_S
RATE_WINDOW_S = 3600
KEEP_S = 30 * 86400
KEEP_MAX = 5000
TOMBSTONES_MAX = 200
LIST_MAX = 50
#: A failed edit is retried on the reconcile pass after these delays, then given up.
EDIT_BACKOFF_S = (60, 300, 1800, 7200, 43200)
EDIT_ATTEMPTS_MAX = 5

RB_RE = re.compile(r"r_[0-9a-f]{16}")
_CODE_RE = re.compile(r"[a-z0-9_]{1,40}")

CLASS_NEEDS_YOU = hq_dispatch.CLASS_NEEDS_YOU
CLASS_ESCALATION = hq_dispatch.CLASS_ESCALATION
CLASS_AUTOMATION = hq_dispatch.CLASS_AUTOMATION
#: A "Tell HQ" automation's message (#2221). No route carries it yet: `connectors.store`'s
#: `NOTIFY_CLASSES` does not offer it, so it never joins. It has a fixed label and no settlement,
#: like a failure, so a later opt-in sends the label — never the message.
CLASS_AUTOMATION_MESSAGE = hq_dispatch.CLASS_AUTOMATION_MESSAGE
#: A workflow's own notices (#2801). ``workflow trouble`` is a pause, a stopped run or a failed
#: run; ``workflow finished`` a run that reported. Opt-in per route, fixed labels, no HQ line.
CLASS_WORKFLOW_TROUBLE = hq_dispatch.CLASS_WORKFLOW_TROUBLE
CLASS_WORKFLOW_FINISHED = hq_dispatch.CLASS_WORKFLOW_FINISHED
#: The classes a member can RESOLVE in. An automation failure never does: its copy is never edited.
RESOLVABLE = frozenset({CLASS_NEEDS_YOU, CLASS_ESCALATION})
#: Which workflow notices can resolve: a pause and a stop are taken back by a later run; a failed
#: run and a finished one stay what they are.
WORKFLOW_RESOLVABLE = frozenset({"paused", "stopped"})
#: A workflow notice's fixed label, by what its tag says happened: the notice's own fixed words.
WORKFLOW_LABEL = {
    "paused": "Workflow paused",
    "stopped": "Workflow run stopped",
    "failed": "Workflow run failed",
    "finished": "Workflow finished",
}
#: Each class's fixed label: never a row's title, reason or any session text.
#: HQ on its own (#2726): a self-started turn's report or the daily digest. No settlement (its
#: copy is never edited), and no HQ line: HQ answered in the conversation the link opens.
CLASS_HQ_INITIATIVE = hq_dispatch.CLASS_HQ_INITIATIVE
CLASS_LABEL = {
    CLASS_ESCALATION: "Mission escalation",
    CLASS_AUTOMATION: "Automation failed",
    CLASS_AUTOMATION_MESSAGE: "Message from an automation",
    CLASS_HQ_INITIATIVE: "HQ on its own",
}
NEEDS_YOU_FALLBACK = "A session needs you"

#: The messages of our own fixed words in a copy (#2614 L2). A copy goes to the Commander's own
#: chat (or their own room), so it reads in their language, ONE per copy: fixed at its claim
#: (``lang``, `_in_language`), its labels, header and marks all in it, so an edit reads like the
#: copy it edits. English is the constants above, unchanged. A source's name is data, never here.
_WORD_ID = {
    "Workflow paused": "notifications.workflows.paused",
    "Workflow run stopped": "notifications.workflows.runStopped",
    "Workflow run failed": "notifications.workflows.runFailed",
    "Workflow finished": "notifications.workflows.finished",
    NEEDS_YOU_FALLBACK: "notifications.sessions.needsYou",
    "Mission escalation": "notifications.copies.missionEscalation",
    "Automation failed": "notifications.copies.automationFailed",
    "Message from an automation": "notifications.copies.automationMessage",
    "HQ on its own": "notifications.copies.hqOnItsOwn",
    "Workflow failed": "notifications.copies.workflowFailed",
    "Workflow": "notifications.copies.kindWorkflow",
    "Mission": "notifications.copies.kindMission",
    "Session": "notifications.copies.kindSession",
}


def copy_language() -> str:
    """The language a copy is written in: the operator's own (`i18n.effective_language`), English
    when it can't be read. Read once per pass, outside the ledger's lock."""
    try:
        lang = i18n.effective_language()
    except Exception:  # noqa: BLE001 — an unreadable preference reads English, never no copy
        return i18n.SOURCE
    return lang if isinstance(lang, str) and i18n.is_shipped(lang) else i18n.SOURCE


def _word(english: str, lang: str) -> str:
    """One of our fixed words in ``lang``; the English for English, or for anything else."""
    if lang == i18n.SOURCE:
        return english
    from . import notifications

    mid = _WORD_ID.get(english) or notifications._NEEDS_YOU_REASON_ID.get(english)
    if mid is None:
        return english
    try:
        return i18n.t(lang, mid)
    except Exception:  # noqa: BLE001 — a word always reads, in English if need be
        return english


def resolvable(tag: str, cls: str) -> bool:
    """Whether this member can ever be marked resolved. By class, except a workflow notice,
    where the tag says what happened (`WORKFLOW_RESOLVABLE`)."""
    if cls == CLASS_WORKFLOW_TROUBLE:
        return hq_dispatch.workflow_what(tag) in WORKFLOW_RESOLVABLE
    return cls in RESOLVABLE


#: A member snapshot's label, at most (`_valid_snap`).
LABEL_MAX = 80

DELIVERING = "delivering"
HELD = "held_unknown"
DELIVERED = "delivered"
RETRACT_FAILED = "retract_failed"
#: Not final: the reconcile pass may still act on them.
OPEN_STATES = frozenset({DELIVERING, HELD, DELIVERED, RETRACT_FAILED})
FINAL_STATES = frozenset(
    {
        "retracted", "skipped_closed", "skipped_quiet", "skipped_rate", "skipped_class",
        "skipped_source", "expired", "failed", "unconfirmed", "retract_gave_up", "retract_evicted",
        "delivered_final", "retract_unsupported", "retract_lost", "retract_window_passed",
    }
)  # fmt: skip
STATES = OPEN_STATES | FINAL_STATES
#: The states in which the copy went out (its ``sent`` members reached the provider).
SENT_STATES = frozenset(
    {
        DELIVERED, RETRACT_FAILED, "retracted", "retract_gave_up", "retract_evicted",
        "delivered_final", "retract_unsupported", "retract_lost", "retract_window_passed",
    }
)  # fmt: skip


class StoreUnreadable(Exception):
    """The route ledger exists and can't be read or parsed. It is never rewritten."""


# ---- the ledger ---------------------------------------------------------------------------------


def _path() -> Path:
    override = os.environ.get("AGENT_SESSIONS_NOTIFY_ROUTES_PATH")
    if override:
        return Path(override)
    return hq_dispatch._path().with_name("notify-routes.json")


def _empty() -> dict:
    return {
        "version": VERSION,
        "bundles": {},
        "member_of": {},
        "snap": {},
        "deliveries": {},
        "evicted": [],
    }


_num = hq_dispatch._num


def _strs(v: object) -> bool:
    return isinstance(v, list) and all(isinstance(t, str) for t in v)


def _valid_delivery(d: object) -> bool:
    if not isinstance(d, dict):
        return False
    owner = d.get("owner")
    return (
        d.get("state") in STATES
        and _num(d.get("claimed_at"))
        and (owner is None or (
            isinstance(owner, dict)
            and isinstance(owner.get("pid"), int)
            and not isinstance(owner.get("pid"), bool)
            and isinstance(owner.get("start"), str)
        ))
        and isinstance(d.get("armed"), bool)
        and (d.get("settled_at") is None or _num(d.get("settled_at")))
        and isinstance(d.get("code"), str)
        and (d["code"] == "" or _CODE_RE.fullmatch(d["code"]) is not None)
        and isinstance(d.get("message_id"), str)
        and len(d["message_id"]) <= 255
        and isinstance(d.get("generation"), int)
        and isinstance(d.get("destination"), str)
        and isinstance(d.get("connector"), str)
        and isinstance(d.get("counted"), bool)
        and _strs(d.get("members"))
        and _strs(d.get("sent"))
        and _strs(d.get("resolved"))
        and _strs(d.get("tried"))
        and isinstance(d.get("edits"), int)
        and isinstance(d.get("attempts"), int)
        and _num(d.get("next_try"))
        # Present only on a copy claimed for a room (#2627 part 2): who could read it.
        and ("audience" not in d or d["audience"] == "room")
        # Present only on a copy composed in a language other than English (#2614 L2).
        and ("lang" not in d or (isinstance(d["lang"], str) and i18n.is_shipped(d["lang"])))
    )  # fmt: skip


def _valid_snap(s: object) -> bool:
    return (
        isinstance(s, dict)
        and set(s) == {"class", "label", "link", "ts"}
        and s["class"] in hq_dispatch.FACT_KEYS
        and isinstance(s["label"], str)
        and len(s["label"]) <= LABEL_MAX
        and isinstance(s["link"], str)
        and (s["link"] == "" or hq_dispatch._valid_link(s["link"]))
        and _num(s["ts"])
    )


def _valid_tombstone(t: object) -> bool:
    return (
        isinstance(t, dict)
        and set(t) == {"rb", "route", "delivered_at", "evicted_at", "members"}
        and isinstance(t["rb"], str)
        and isinstance(t["route"], str)
        and _num(t["delivered_at"])
        and _num(t["evicted_at"])
        and isinstance(t["members"], list)
        and all(
            isinstance(m, dict)
            and set(m) == {"label", "link"}
            and isinstance(m["label"], str)
            and isinstance(m["link"], str)
            for m in t["members"]
        )
    )


def _shape(raw: object) -> dict:
    if not isinstance(raw, dict) or raw.get("version") != VERSION or set(raw) != set(_empty()):
        raise StoreUnreadable("not a version-1 route ledger")
    doc = {k: raw[k] for k in _empty()}
    for k in ("bundles", "member_of", "snap", "deliveries"):
        if not isinstance(doc[k], dict):
            raise StoreUnreadable(f"{k} is not a mapping")
    if not isinstance(doc["evicted"], list) or not all(map(_valid_tombstone, doc["evicted"])):
        raise StoreUnreadable("an eviction record is malformed")
    for rb, b in doc["bundles"].items():
        if not (
            RB_RE.fullmatch(str(rb))
            and isinstance(b, dict)
            and set(b) == {"route", "opened_at", "seals_at", "sealed", "members"}
            and isinstance(b["route"], str)
            and _num(b["opened_at"])
            and _num(b["seals_at"])
            and isinstance(b["sealed"], bool)
            and _strs(b["members"])
            and len(b["members"]) <= BUNDLE_MAX
        ):
            raise StoreUnreadable("a bundle is malformed")
    if not all(isinstance(v, str) for v in doc["member_of"].values()):
        raise StoreUnreadable("a membership is malformed")
    if not all(map(_valid_snap, doc["snap"].values())):
        raise StoreUnreadable("a member's snapshot is malformed")
    for rb, d in doc["deliveries"].items():
        if rb not in doc["bundles"] or not _valid_delivery(d):
            raise StoreUnreadable("a delivery is malformed")
    # The cross-references every reader relies on (Hermes 7985): each member has its membership
    # and its snapshot, and a delivery names only its bundle's members. This module writes them in
    # one locked write; a hand-edited file that breaks one is unreadable, never a KeyError.
    for rb, b in doc["bundles"].items():
        for t in b["members"]:
            key = f"{b['route']}|{t}"
            if doc["member_of"].get(key) != rb or key not in doc["snap"]:
                raise StoreUnreadable("a bundle member has no membership or snapshot")
        d = doc["deliveries"].get(rb)
        if d is not None and not set(d["members"] + d["sent"] + d["resolved"] + d["tried"]) <= set(
            b["members"]
        ):
            raise StoreUnreadable("a delivery names an event outside its bundle")
    return doc


def read_strict(path: Path | None = None) -> dict:
    """The ledger as stored. Missing or empty is an empty ledger; anything else that can't be
    read, parsed or shaped raises :class:`StoreUnreadable`."""
    import json

    p = path or _path()
    try:
        text = p.read_text(encoding="utf-8")
    except FileNotFoundError:
        return _empty()
    except (OSError, UnicodeDecodeError) as e:
        raise StoreUnreadable(type(e).__name__) from e
    if not text.strip():
        return _empty()
    try:
        raw = json.loads(text)
    except (ValueError, RecursionError) as e:
        raise StoreUnreadable("not JSON") from e
    try:
        return _shape(raw)
    except StoreUnreadable:
        raise
    except (TypeError, ValueError, KeyError, AttributeError) as e:
        raise StoreUnreadable("a value is malformed") from e


def _write(doc: dict, path: Path | None = None) -> None:
    atomic_write_json(path or _path(), doc, mode=0o600)


@contextlib.contextmanager
def _locked(path: Path | None = None):
    p = path or _path()
    with json_write_lock(p):
        yield p, read_strict(p)


# Test seams: the acceptance tests kill a real worker at a named point, and hold a send.
_POINT = None
_HOOK_BEFORE_SEND = None


def _point(name: str) -> None:
    hook = _POINT
    if hook is not None:
        hook(name)


# ---- who owns a claim ---------------------------------------------------------------------------


def _me() -> dict:
    pid = os.getpid()
    return {"pid": pid, "start": hq_dispatch._proc_start(pid) or ""}


def _mine(d: dict) -> bool:
    return d.get("owner") == _me()


def _alive(owner: dict | None) -> bool:
    return owner is not None and hq_dispatch._owner_alive(owner)


# ---- what a member is ---------------------------------------------------------------------------


def _label(row: dict, cls: str, lang: str = i18n.SOURCE) -> str:
    """The fixed kind label, from the row's structured fields, then the row's SOURCE (#2627). A
    needs-you row's reason is already one of `notifications.KIND_REASON`'s fixed strings; anything
    else gets the fallback. The source is the row's stored one (`notify_source.copy_label`): a
    workflow's, mission's or automation's name, or the word "Session"; never a session's title.
    The whole label stays within the snapshot's ``LABEL_MAX``: the ledger's shape is unchanged."""
    from . import notifications, notify_source

    if cls == CLASS_NEEDS_YOU:
        reason = row.get("reason")
        base = reason if reason in notifications.KIND_REASON.values() else NEEDS_YOU_FALLBACK
    elif cls in (CLASS_WORKFLOW_TROUBLE, CLASS_WORKFLOW_FINISHED):
        # What happened is in the tag (#2801): never the row's title or reason.
        base = WORKFLOW_LABEL[hq_dispatch.workflow_what(str(row.get("dispatch") or ""))]
    else:
        base = CLASS_LABEL[cls]
    return notify_source.copy_label(
        base,
        row,
        failed=cls == CLASS_AUTOMATION,
        cap=LABEL_MAX,
        word=None if lang == i18n.SOURCE else (lambda english: _word(english, lang)),
    )


def _snapshot(row: dict, cls: str) -> dict:
    from . import notifications

    link = notifications._link(row)
    return {
        "class": cls,
        "label": _label(row, cls),
        "link": link if hq_dispatch._valid_link(link) else "",
        "ts": float(row["ts"]),
    }


class Resolver:
    """Each member's state from ONE strict snapshot per pass: ``open``, ``resolved`` or
    ``unknown``. An unreadable source is ``unknown``, never ``open`` and never ``resolved``."""

    def __init__(self, episodes: dict | None, rows: list[dict] | None = None):
        from . import notifications

        self.episodes = episodes
        #: The tags of the rows on the bell now (the same strict snapshot), or None when the
        #: notification store is unreadable. A row taken back or dismissed is no longer here.
        self.on_bell: set[str] | None = None
        if episodes is not None and rows is not None:
            self.on_bell = {
                str(r.get("dispatch"))
                for r in rows
                if isinstance(r, dict) and r.get("dispatch") and not r.get("retired")
            }
        self.closed: set[str] = set()
        if episodes is not None:
            self.closed = {
                str(ep.get("tag"))
                for k, ep in episodes.items()
                if k.startswith(notifications.CLOSED) or k.startswith(notifications.CLOSING)
            }
        self._esc: dict[str, str] = {}

    def __call__(self, tag: str) -> str:
        cls = hq_dispatch.class_of(tag)
        if cls in (CLASS_AUTOMATION, CLASS_AUTOMATION_MESSAGE, CLASS_HQ_INITIATIVE):
            return "open"  # an automation's failure or message, or HQ's report: no settlement
        if cls == CLASS_WORKFLOW_FINISHED:
            return "open"  # a finished run stays finished (#2801)
        if cls == CLASS_WORKFLOW_TROUBLE:
            if not resolvable(tag, cls):
                return "open"  # a failed run: like an automation failure, never marked
            # A pause or a stop is resolved when its notice is taken back (the next successful
            # run, a later finished run) or the operator dismissed it: its row is gone.
            if self.on_bell is None:
                return "unknown"
            return "open" if tag in self.on_bell else "resolved"
        if cls == CLASS_NEEDS_YOU:
            if self.episodes is None:
                return "unknown"
            if tag in self.closed:
                return "resolved"
            sid = tag[len("needs-you:") :].rsplit(":", 1)[0]
            ep = self.episodes.get(sid)
            # No longer the session's open episode: closed, or evicted from the closed ledger by
            # `CLOSED_MAX` (it can't be open again: an episode tag is never reused).
            return "open" if isinstance(ep, dict) and ep.get("tag") == tag else "resolved"
        if cls == CLASS_ESCALATION:
            if tag not in self._esc:
                self._esc[tag] = _escalation_state(tag)
            return self._esc[tag]
        return "unknown"


def _escalation_state(tag: str) -> str:
    from . import missions

    try:
        _p, mission_id, digest, episode = tag.split(":")
        return (
            "resolved" if missions.escalation_settled(mission_id, digest, int(episode)) else "open"
        )
    except Exception:  # noqa: BLE001 — a store that can't be read decides nothing
        return "unknown"


def _bell() -> tuple[list[dict], dict] | None:
    """The bell's rows and episodes, strictly; None when the notification store is unreadable."""
    from . import notifications

    try:
        rows, _a, episodes = notifications._load_doc_strict(notifications._notifications_path())
    except notifications.StoreUnreadable:
        return None
    return rows, episodes


# ---- only these sources (#2801) -----------------------------------------------------------------


class Existing:
    """Which of the sources the limited routes name exist NOW: one strict, read-only snapshot per
    worker pass. ``asked`` is what the read was asked about and ``found`` those that exist (with
    their names). A source that was not asked about is unknown, never "gone" and never "there"."""

    __slots__ = ("asked", "found")

    def __init__(self, asked: frozenset, found: dict):
        self.asked = asked
        self.found = found


def _only_keys(route: dict) -> set[tuple[str, str]]:
    from .connectors import store

    return {(e["kind"], e["id"]) for e in store.notify_only(route)}


def read_sources(instances) -> dict | None:
    """ONE read-only read for every source these instances' ``only`` lists name:
    ``{(kind, id): name}`` for those that exist now, ``None`` when it can't be read. No read at
    all when none of them is limited. What the connectors response names its entries from, and
    what a pass's existence snapshot is made of. Blocking."""
    from . import automations_store, notify_source

    asked = set().union(*map(_only_keys, instances))
    if not asked:
        return {}
    try:
        return automations_store.route_sources(
            sorted(i for k, i in asked if k == "automation"),
            sorted(i for k, i in asked if k == "workflow"),
            timeout=notify_source.DEADLINE_S,
        )
    except Exception:  # noqa: BLE001 — a store that can't be read decides nothing
        log.debug("notify routes: the sources can't be read", exc_info=True)
        return None


def existing_for(instances) -> Existing | None:
    """This pass's existence snapshot for the limited routes among ``instances`` (skipped
    entirely when none is limited), or ``None`` when it could not be read: unknown. Blocking."""
    instances = list(instances)
    found = read_sources(instances)
    if found is None:
        return None
    return Existing(frozenset(set().union(*map(_only_keys, instances))), found)


def source_allows(route: dict, member: dict | None, existing: Existing | None) -> bool | None:
    """THE source limit, at every point a member can still be left out: the join, the claim, the
    send's strict re-read and the outbound boundary. ``route`` is the instance as it is NOW,
    ``member`` the member's bell row (or None when it is no longer on the bell).

    A route without ``only`` carries everything: True. On a limited route True only when the
    row's stored ``source`` (server facts, `notify_source`) has a ``kind`` and ``id`` that are in
    the route's CURRENT list AND that source exists now. A row that is gone, has no source, has
    a source of another kind (a session, a mission, HQ) or one that is not picked: False. A
    picked source that no longer exists: False. ``None`` is UNKNOWN (the existence snapshot could
    not be read, or was not asked about this source): never sent on a guess, and never recorded
    as left out. The limit only narrows."""
    from . import notify_source

    only = _only_keys(route)
    if not only:
        return True
    src = notify_source.valid(member.get("source")) if isinstance(member, dict) else None
    if src is None or not src["id"]:
        return False
    key = (src["kind"], src["id"])
    if key not in only:
        return False
    if existing is None or key not in existing.asked:
        return None
    return key in existing.found


def _rows_by_tag(bell: tuple[list[dict], dict] | None) -> dict[str, dict] | None:
    """The bell's rows by dispatch tag (where a member's stored source is read), or None when
    the bell could not be read."""
    if bell is None:
        return None
    return {
        r["dispatch"]: r
        for r in bell[0]
        if isinstance(r, dict) and isinstance(r.get("dispatch"), str)
    }


# ---- the message ------------------------------------------------------------------------------


def compose(
    members: list[tuple[str, dict]],
    resolved: set[str],
    lines: list[tuple[str, str, str]],
    origin: str,
    lang: str = i18n.SOURCE,
) -> str:
    """The plain text of a copy: the fixed kind label and one link per member, then HQ's lines
    (``(signed by, line, bundle id)``) when the route includes them, and on a private copy what HQ
    said itself on a turn it started (``("", words, "")``, #2726 R10). A resolved member's line is
    prefixed ``✓``; when every member is resolved the header reads ``✓ resolved``. An automation
    failure is never marked, so a copy holding one keeps its header."""
    n = len(members)
    done = n > 0 and all(
        resolvable(tag, snap["class"]) and tag in resolved for tag, snap in members
    )  # fmt: skip
    product = brand.current().name  # #2551 W1
    head = f"{product} · ✓ resolved" if done else f"{product} · {n} event{'s' if n != 1 else ''}"
    if lang != i18n.SOURCE:
        # The header in the language the claim recorded (#2614 L2); its words, else the English.
        with contextlib.suppress(Exception):
            mid = "notifications.copies.resolved" if done else "notifications.copies.events"
            head = i18n.t(lang, mid, {"n": n})
    out = [head]
    for tag, snap in members:
        mark = "✓ " if resolvable(tag, snap["class"]) and tag in resolved else ""
        link = f" — {origin}{snap['link']}" if snap["link"] else ""
        out.append(f"• {mark}{snap['label']}{link}")
    for by, line, bid in lines:
        out.append(f"HQ ({by}): {line} — {origin}/hq/d/{bid}" if bid else f"HQ: {line}")
    return "\n".join(out)


#: A member's link to a workflow's or an automation's page: built by the server from the row's own
#: id (`notifications._link`, `hq_dispatch.LINK_RES`), never from text. To the text boundary a
#: path that ends in a 16-hex id is a long random-looking run, so the whole copy would be refused
#: as credential-shaped: every workflow notice (#2801), and every automation whose id is a real
#: one. Exactly that id, exactly behind these paths, is masked FOR THE CHECK ONLY, as
#: `ask_store._mask_ids` does for mission and HQ conversation ids. Nothing else is: any other
#: random-looking run in the text still refuses the copy, and registered secrets are matched on
#: the unmasked text first.
#:
#: HQ's line ends in its dispatch bundle's link, ``/hq/d/d_<16 hex>`` (`compose`,
#: `hq_dispatch.BID_RE`): server-minted too, and masked the same way (#2802). Without it every
#: copy on a route with HQ's line was refused.
_LINK_ID_RE = re.compile(
    r"(/workflows/|/mission/automations/|/hq/d/d_)[0-9a-f]{16}(?![0-9A-Za-z_-])"
)


def _clean(text: str) -> bool:
    """Whether ``text`` passes the HQ text boundary unchanged (no registered secret, nothing
    credential-shaped). Unavailable redaction is not clean."""
    from . import ask_store, template_secrets

    try:
        # Registered secrets first, on the text as it is; then the shape check with the
        # server-built link ids masked (`_LINK_ID_RE`).
        if template_secrets.redact_text(text, None) != text:
            return False
        text = _LINK_ID_RE.sub(r"\1id", text)
        return ask_store.guard_text(text, len(text)) == text
    except Exception:  # noqa: BLE001 — a text that can't be checked is not sent
        return False


# ---- quiet hours and the cap --------------------------------------------------------------------


def in_quiet(quiet: dict | None, now: float) -> bool:
    """Whether ``now`` falls in the route's quiet window, in its own time zone. The window may
    cross midnight (``22:00``–``07:00``); its end is exclusive."""
    if not quiet:
        return False
    from zoneinfo import ZoneInfo

    local = datetime.fromtimestamp(now, ZoneInfo(quiet["tz"]))
    minute = local.hour * 60 + local.minute
    a = int(quiet["from"][:2]) * 60 + int(quiet["from"][3:])
    b = int(quiet["to"][:2]) * 60 + int(quiet["to"][3:])
    return a <= minute < b if a < b else (minute >= a or minute < b)


def _sent_this_hour(doc: dict, route: str, now: float) -> int:
    return sum(
        1
        for rb, d in doc["deliveries"].items()
        if d["counted"]
        and doc["bundles"][rb]["route"] == route
        and now - float(d["claimed_at"]) < RATE_WINDOW_S
    )


# ---- housekeeping: join, seal, claim, recover, prune --------------------------------------------


def _new_rb(doc: dict) -> str:
    rb = "r_" + _secrets.token_hex(8)
    while rb in doc["bundles"]:
        rb = "r_" + _secrets.token_hex(8)
    return rb


def _join(doc: dict, route: str, window_s: int, tag: str, snap: dict, now: float) -> str:
    """Join ``tag`` to the route's open bundle, or open one, in the caller's locked write.
    Create-only: the membership, the bundle's list and the snapshot land together."""
    key = f"{route}|{tag}"
    bundles = doc["bundles"]
    open_ = [
        b
        for b, rec in bundles.items()
        if rec["route"] == route
        and not rec["sealed"]
        and 0 <= now - float(rec["opened_at"]) < window_s
        and len(rec["members"]) < BUNDLE_MAX
    ]
    if open_:
        rb = max(open_, key=lambda b: (float(bundles[b]["opened_at"]), b))
    else:
        rb = _new_rb(doc)
        bundles[rb] = {
            "route": route,
            "opened_at": now,
            "seals_at": now + window_s,
            "sealed": False,
            "members": [],
        }
    bundles[rb]["members"].append(tag)
    doc["member_of"][key] = rb
    doc["snap"][key] = snap
    return rb


def _delivery(state: str, now: float, **kw) -> dict:
    d = {
        "state": state, "claimed_at": now, "owner": None, "armed": False, "settled_at": None,
        "code": "", "message_id": "", "generation": 0, "destination": "", "connector": "",
        "counted": False, "members": [], "sent": [], "resolved": [], "tried": [], "edits": 0,
        "attempts": 0, "next_try": 0,
    }  # fmt: skip
    d.update(kw)
    if state in FINAL_STATES and d["settled_at"] is None:
        d["settled_at"] = now
    return d


def _connector_label(inst: dict) -> str:
    from .connectors import manifest

    m = manifest.bundled().get(inst["manifest_id"])
    return m.label if m is not None else ""


def _claim(
    doc: dict,
    rb: str,
    routes: dict[str, dict],
    now: float,
    rows: dict[str, dict] | None = None,
    existing: Existing | None = None,
    lang: str = i18n.SOURCE,
) -> None:
    """Decide a sealed bundle with no delivery, create-only: skipped by the route's class
    toggles, source limit, quiet hours or hourly cap, or claimed ``delivering`` by this process.
    ``rows`` are the bell's rows by tag and ``existing`` the pass's existence snapshot; both are
    read only for a limited route (#2801)."""
    b = doc["bundles"][rb]
    inst = routes.get(b["route"])
    if inst is None:
        doc["deliveries"][rb] = _delivery("failed", now, code="notify_off", members=b["members"])
        return
    from .connectors import store

    n = inst["notify"]
    base = {
        "generation": inst["generation"],
        "destination": n["destination"],
        "connector": _connector_label(inst),
    }
    members = [t for t in b["members"] if doc["snap"][f"{b['route']}|{t}"]["class"] in n["classes"]]
    if store.notify_audience(inst) == store.AUDIENCE_ROOM:
        # The audience of every copy is on its delivery record. And a room hears nothing from
        # before it was confirmed: an event that joined while the route was still private (or
        # went to another room) is older than this pin's `since` and is left out.
        base["audience"] = store.AUDIENCE_ROOM
        fresh = [t for t in members if doc["snap"][f"{b['route']}|{t}"]["ts"] >= n["since"]]
        if members and not fresh:
            doc["deliveries"][rb] = _delivery(
                "failed", now, code="destination_changed", members=members, **base
            )
            return
        members = fresh
    if members and store.notify_only(inst):
        # ONLY THESE SOURCES (#2801): members the route no longer takes are left out, like a
        # class switched off since. One that can't be decided now (the bell or the existence
        # snapshot unreadable) stays in: the send's strict re-read holds the copy rather than
        # guess, and a skip is never recorded on an unknown.
        kept = [
            t
            for t in members
            if rows is None or source_allows(inst, rows.get(t), existing) is not False
        ]
        if not kept:
            doc["deliveries"][rb] = _delivery("skipped_source", now, members=members, **base)
            return
        members = kept
    if not members:
        doc["deliveries"][rb] = _delivery("skipped_class", now, members=b["members"], **base)
    elif in_quiet(n["quiet"], now):
        doc["deliveries"][rb] = _delivery("skipped_quiet", now, members=members, **base)
    elif _sent_this_hour(doc, b["route"], now) >= n["cap_per_hour"]:
        doc["deliveries"][rb] = _delivery("skipped_rate", now, members=members, **base)
    else:
        lang_of = _in_language(doc, b["route"], members, rows, lang)
        doc["deliveries"][rb] = _delivery(
            DELIVERING, now, owner=_me(), counted=True, members=members, **base, **lang_of
        )


def _in_language(
    doc: dict, route: str, members: list[str], rows: dict[str, dict] | None, lang: str
) -> dict:
    """Fix a copy's ONE language at its claim (#2614 L2), in the claim's locked write. Members join
    in English (the snapshot an older build writes); here every member's label is rendered again
    from its bell row in ``lang`` and kept in its snapshot, so the send and every edit read one
    language whatever the setting says by then. A member whose row can't be read (or render)
    leaves the WHOLE copy in English as it joined: a copy never mixes two languages. Returns the
    delivery's ``lang`` field, or nothing for English."""
    if lang == i18n.SOURCE or rows is None:
        return {}
    labels: dict[str, str] = {}
    for t in members:
        row = rows.get(t)
        if not isinstance(row, dict):
            return {}
        try:
            labels[t] = _label(row, doc["snap"][f"{route}|{t}"]["class"], lang)
        except Exception:  # noqa: BLE001 — one unreadable member keeps the copy English
            return {}
    for t, label in labels.items():
        doc["snap"][f"{route}|{t}"]["label"] = label
    return {"lang": lang}


def _owes_edit(doc: dict, rb: str) -> bool:
    """A copy that went out with a resolvable member still unresolved: its edit is owed."""
    d = doc["deliveries"].get(rb)
    if d is None or d["state"] not in (DELIVERED, RETRACT_FAILED):
        return False
    route = doc["bundles"][rb]["route"]
    return any(
        resolvable(t, doc["snap"][f"{route}|{t}"]["class"]) and t not in d["resolved"]
        for t in d["sent"]
    )


def _newest_ts(doc: dict, rb: str) -> float:
    route = doc["bundles"][rb]["route"]
    return max(float(doc["snap"][f"{route}|{t}"]["ts"]) for t in doc["bundles"][rb]["members"])


def _drop(doc: dict, rb: str) -> None:
    b = doc["bundles"].pop(rb)
    doc["deliveries"].pop(rb, None)
    for t in b["members"]:
        key = f"{b['route']}|{t}"
        doc["member_of"].pop(key, None)
        doc["snap"].pop(key, None)


def _tombstone(doc: dict, rb: str, now: float) -> None:
    b, d = doc["bundles"][rb], doc["deliveries"][rb]
    doc["evicted"].append(
        {
            "rb": rb,
            "route": b["route"],
            "delivered_at": float(d["settled_at"] or d["claimed_at"]),
            "evicted_at": now,
            "members": [
                {
                    "label": doc["snap"][f"{b['route']}|{t}"]["label"],
                    "link": doc["snap"][f"{b['route']}|{t}"]["link"],
                }
                for t in d["sent"]
            ],
        }
    )
    del doc["evicted"][:-TOMBSTONES_MAX]


def _prune(doc: dict, now: float) -> None:
    """Age out, then bound the ledger (`KEEP_MAX`). A bundle is only ever pruned once none of its
    rows can join again (each is past `JOIN_MAX_AGE_S`) and it is final, so pruning can never let
    an event be announced twice. Rows that owe no edit go first, oldest first; one that owes an
    edit is given up only when every kept row owes one, and then it settles ``retract_evicted``
    and leaves a tombstone first, never silently."""
    for d in doc["deliveries"].values():
        if d["state"] in (DELIVERED, RETRACT_FAILED):
            if now - float(d["settled_at"] or d["claimed_at"]) > KEEP_S:
                d.update(state="retract_window_passed", settled_at=now)
    doc["evicted"] = [t for t in doc["evicted"] if now - float(t["evicted_at"]) <= KEEP_S][
        -TOMBSTONES_MAX:
    ]

    def prunable(rb: str) -> bool:
        d = doc["deliveries"].get(rb)
        return (
            d is not None
            and (d["state"] in FINAL_STATES or _owes_edit(doc, rb))
            and now - _newest_ts(doc, rb) > JOIN_MAX_AGE_S
        )

    for rb in [
        rb
        for rb, d in doc["deliveries"].items()
        if d["state"] in FINAL_STATES
        and now - float(d["settled_at"] or d["claimed_at"]) > KEEP_S
        and prunable(rb)
    ]:
        _drop(doc, rb)
    over = len(doc["bundles"]) - KEEP_MAX
    if over <= 0:
        return
    order = sorted(
        (rb for rb in doc["bundles"] if prunable(rb)),
        key=lambda rb: (_owes_edit(doc, rb), float(doc["bundles"][rb]["opened_at"]), rb),
    )
    for rb in order[:over]:
        if _owes_edit(doc, rb):
            _tombstone(doc, rb, now)
            doc["deliveries"][rb].update(state="retract_evicted", settled_at=now)
        _drop(doc, rb)


def _housekeep(
    now: float,
    routes: dict[str, dict],
    bell: tuple[list[dict], dict] | None,
    existing: Existing | None = None,
    lang: str = i18n.SOURCE,
) -> list[str]:
    """Join, seal, claim, recover and prune in ONE locked write. Returns the bundles THIS process
    now owns as ``delivering``. Raises StoreUnreadable (the pass is skipped)."""
    from . import notifications

    with _locked() as (p, doc):
        before = repr(doc)
        # 1. JOIN: only bell rows carrying a valid tag, of a class the route carries, newer than
        #    its `since` and at most `JOIN_MAX_AGE_S` old, not yet a member, and not in this
        #    process's push in-flight set (the device push goes first). No bell, no joins.
        if bell is not None:
            rows, _eps = bell
            for route, inst in routes.items():
                n = inst["notify"]
                for row in rows:
                    tag = row.get("dispatch")
                    if not notifications.valid_dispatch_tag(tag):
                        continue
                    cls = hq_dispatch.class_of(tag)
                    ts = row.get("ts")
                    if cls not in n["classes"] or not _num(ts):
                        continue
                    if not (float(ts) > float(n["since"]) and now - float(ts) <= JOIN_MAX_AGE_S):
                        continue
                    if f"{route}|{tag}" in doc["member_of"] or hq_dispatch.in_flight(tag):
                        continue
                    # ONLY THESE SOURCES (#2801). Unknown (None) joins nothing this pass: the
                    # row can still join on a later one while it is within the join age.
                    if source_allows(inst, row, existing) is not True:
                        continue
                    # English at the join; the claim fixes the copy's language (`_in_language`).
                    _join(doc, route, n["window_s"], tag, _snapshot(row, cls), now)
        # 2. SEAL: at the window's end, or at once when full (a window of 0 seals at once).
        for b in doc["bundles"].values():
            if not b["sealed"] and (now >= float(b["seals_at"]) or len(b["members"]) >= BUNDLE_MAX):
                b["sealed"] = True
        # 3. CLAIM each sealed bundle with no delivery (create-only).
        by_tag = _rows_by_tag(bell)
        for rb, b in doc["bundles"].items():
            if b["sealed"] and rb not in doc["deliveries"]:
                _claim(doc, rb, routes, now, by_tag, existing, lang)
        # 4. RECOVER: a dead owner's claim; a held send decided again, or expired.
        for rb, d in doc["deliveries"].items():
            if d["state"] == DELIVERING and not _mine(d) and not _alive(d["owner"]):
                if d["armed"]:
                    d.update(state="unconfirmed", code="interrupted", settled_at=now)
                else:
                    d.update(state="failed", code="interrupted", settled_at=now)
            elif d["state"] == HELD:
                if now - _newest_ts(doc, rb) > DELAY_CAP_S:
                    d.update(state="expired", settled_at=now)
                elif doc["bundles"][rb]["route"] not in routes:
                    d.update(state="failed", code="notify_off", settled_at=now)
                else:
                    d.update(state=DELIVERING, owner=_me(), armed=False)
        _prune(doc, now)
        if repr(doc) != before:
            _write(doc, p)
        return [
            rb
            for rb, d in doc["deliveries"].items()
            if d["state"] == DELIVERING and _mine(d) and not d["armed"]
        ]


def _settle(rb: str, *, armed_only: bool = False, **fields) -> bool:
    """Settle THIS process's ``delivering`` claim. False (nothing written) when it is no longer
    ours or no longer delivering."""
    with _locked() as (p, doc):
        d = doc["deliveries"].get(rb)
        if d is None or d["state"] != DELIVERING or not _mine(d):
            return False
        if armed_only and d["armed"]:
            return False
        if fields.get("state") in FINAL_STATES or fields.get("state") == DELIVERED:
            fields.setdefault("settled_at", time.time())
        d.update(fields)
        _write(doc, p)
        return True


# ---- the send -----------------------------------------------------------------------------------


def _bound(inst: dict, mode: str, destination: str):
    from . import connector_http
    from .connectors import manifest

    m = manifest.bundled()[inst["manifest_id"]]
    return connector_http.Bound(
        instance_id=inst["id"],
        generation=inst["generation"],
        origin=inst["origin"],
        auth_scheme=m.auth_scheme,
        label=m.label,
        adapter=m.adapter,
        for_read=False,
        for_notify=mode,
        destination=destination,
    )


async def _identity(bound, inst: dict, room: str) -> str:
    """A Matrix destination checked against its pin: ``same``, ``changed`` (another member, a
    third one, the pinned one gone, or the room now encrypted with the bot not signed in) or
    ``unknown`` (it couldn't be read — never "same").

    A ROOM audience (#2627 part 2) pins no single member: the room must still be usable
    with the bot joined. Who else is in it may have changed, which does not stop the send (the
    Commander chose a room, and the settings page shows its count as it is now)."""
    from . import connector_http
    from .connectors import store
    from .connectors.adapters import matrix

    try:
        facts = await matrix.room_facts(bound, room)
    except connector_http.ConnectorError:
        return "unknown"
    why = facts.get("unavailable") or ""
    if why.startswith("encrypted"):
        return "changed"
    ids = facts.get("member_ids")
    if why or ids is None:
        return "unknown"
    if store.notify_audience(inst) == store.AUDIENCE_ROOM:
        return "same" if inst["tested"]["login"] in ids else "changed"
    pinned = sorted([inst["tested"]["login"], inst["notify"]["identity"]["member"]])
    return "same" if ids == pinned else "changed"


def matrix_pin(facts: dict, bot: str) -> tuple[str | None, str]:
    """At enable: ``(the one other member to pin, or None; why not, in words)``."""
    why = facts.get("unavailable") or ""
    ids = facts.get("member_ids")
    if why.startswith("encrypted"):
        return None, said(
            "That room is encrypted: sign the bot in under HQ Connectors to use it.",
            "errorsConnectors.notify.roomEncrypted",
        )
    if why or ids is None:
        return None, said(
            "We couldn't check who is in that room. Try again in a moment.",
            "errorsConnectors.notify.roomUnchecked",
        )
    others = [u for u in ids if u != bot]
    if bot not in ids or len(others) != 1:
        count = facts.get("members") or len(ids)
        return None, said(
            f"This room has {count} people in it. Notifications go only to a room of just you "
            "and the bot.",
            "errorsConnectors.notify.roomTooMany",
            count=str(count),
        )
    return others[0], ""


def matrix_room(facts: dict, bot: str) -> tuple[int | None, str]:
    """At enable, for a ROOM audience (#2627 part 2): ``(how many people are joined, or None;
    why not, in words)``. Encrypted without the bot signed in, unreadable, or the bot not
    joined is never eligible."""
    why = facts.get("unavailable") or ""
    ids = facts.get("member_ids")
    if why.startswith("encrypted"):
        return None, said(
            "That room is encrypted: sign the bot in under HQ Connectors to use it.",
            "errorsConnectors.notify.roomEncrypted",
        )
    if why or ids is None:
        return None, said(
            "We couldn't check who is in that room. Try again in a moment.",
            "errorsConnectors.notify.roomUnchecked",
        )
    if bot not in ids:
        return None, said(
            "The bot isn't in that room any more.", "errorsConnectors.notify.botNotInRoom"
        )
    return len(ids), ""


def _final_check(
    inst_id: str,
    generation: int,
    destination: str,
    text: str,
    mode: str,
    audience: str = "private",
    since: float | None = None,
    sources: tuple[list[dict | None], Existing | None] | None = None,
    line_policy: frozenset[tuple[str, str]] | None = None,
):
    """The check the transport runs at the outbound boundary (twice, as for a tapped message,
    `ask_messages._final_check`): the route still on to the same destination at the same
    generation (or, for an edit, the copy's own generation and destination), and no secret in
    the text now. A refusal is proven unsent."""
    from . import connector_http, template_secrets
    from .connectors import store

    def refuse(code: str) -> None:
        raise connector_http.ConnectorError(code, "the route changed; nothing was sent")

    def check(fenced: bool) -> None:
        fence = template_secrets.registration_fence() if fenced else contextlib.nullcontext()
        with fence:
            try:
                doc = store.read()
            except store.StoreUnreadable:
                refuse("store_unreadable")
            inst = next((i for i in doc["instances"] if i["id"] == inst_id), None)
            if inst is None:
                refuse("connector_removed")
            if mode == "send":
                if not store.notify_on(inst) or inst["generation"] != generation:
                    refuse("notify_off")
                if inst["notify"]["destination"] != destination:
                    refuse("destination_changed")
                if store.notify_audience(inst) != audience:
                    # Composed for one audience, about to leave for another (#2627 part 2).
                    refuse("destination_changed")
                if since is not None and inst["notify"]["since"] != since:
                    # The room was confirmed again while this copy was on its way: it was
                    # composed under the earlier confirmation and is not sent under the new one.
                    refuse("destination_changed")
                if sources is not None:
                    # ONLY THESE SOURCES (#2801), on the route AS IT IS NOW: the list was
                    # narrowed (or first set) while this copy was on its way. Every member in
                    # the composed text must still be allowed, or nothing leaves.
                    rows_, existing_ = sources
                    if not all(source_allows(inst, r, existing_) is True for r in rows_):
                        refuse("source_changed")
                if line_policy is not None:
                    # HQ'S LINE is about a whole dispatch bundle, and it was held to this copy's
                    # own events only under the limit the route had when the copy was composed
                    # (`line_policy`). A route limited, or limited differently, since then would
                    # let a line tell of a source it now leaves out: nothing leaves. A route
                    # widened to everything leaves nothing out.
                    now_only = _only_keys(inst)
                    if now_only and now_only != line_policy:
                        refuse("source_changed")
            else:
                why = store.notify_edit_ok(inst, generation, destination)
                if why is not None:
                    refuse(why)
            if not _clean(text):
                refuse("secret")

    return check


def _hq_lines(
    members: list[str], sealed_at: float, now: float
) -> list[tuple[str, str, str]] | None:
    """HQ's written lines for these members, ``None`` while one is still being written (within
    `LINE_WAIT_S` of sealing). After that, what is written goes and the rest doesn't."""
    try:
        doc = hq_dispatch._read_strict()
    except hq_dispatch.StoreUnreadable:
        doc = None
    out: list[tuple[str, str, str]] = []
    waiting = False
    for tag in members:
        if hq_dispatch.class_of(tag) in hq_dispatch.NO_LINE_CLASSES:
            continue  # HQ on its own (#2726): never a line to wait for
        bid = doc["member_of"].get(tag) if doc is not None else None
        claim = doc["claims"].get(bid) if doc is not None and isinstance(bid, str) else None
        state = claim.get("state") if isinstance(claim, dict) else None
        if state not in ("written", "failed", "gave_up"):
            waiting = True
            continue
        if state == "written" and bid in doc["lines"] and bid not in {b for _x, _y, b in out}:
            line = doc["lines"][bid]
            text = " ".join(str(line.get("text") or "").split())[: hq_dispatch.LINE_MAX]
            if text:
                out.append((hq_dispatch._short(str(line.get("contact") or "HQ")), text, bid))
    if waiting and now - sealed_at < LINE_WAIT_S:
        return None
    return out


def _lines_within(lines: list[tuple[str, str, str]], live: set[str]) -> list[tuple[str, str, str]]:
    """Those of HQ's ``lines`` whose dispatch bundle holds only events in ``live`` (#2801, a
    limited route). A dispatch store that can't be read gives no line. Blocking."""
    try:
        doc = hq_dispatch._read_strict()
    except hq_dispatch.StoreUnreadable:
        return []
    out = []
    for by, line, bid in lines:
        members = (doc["bundles"].get(bid) or {}).get("members")
        if isinstance(members, list) and members and set(members) <= live:
            out.append((by, line, bid))
    return out


def _own_lines(rows: list[dict], tags: list[str]) -> list[tuple[str, str, str]]:
    """What HQ said itself on a turn it started, and its digest (#2726, #2494 R10: to the
    Commander's own private routes in HQ's own words): each live ``hq on its own`` member's bell
    row body, on one line, cut to ``LINE_MAX``, and only when it passes the HQ text boundary
    unchanged. Never for a room copy (the caller's rule). Blocking."""
    by_tag = {r.get("dispatch"): r for r in rows if isinstance(r, dict) and r.get("dispatch")}
    out: list[tuple[str, str, str]] = []
    for tag in tags:
        if hq_dispatch.class_of(tag) != CLASS_HQ_INITIATIVE:
            continue
        row = by_tag.get(tag) or {}
        text = " ".join(str(row.get("reason") or "").split())[: hq_dispatch.LINE_MAX]
        if text and _clean(text):
            out.append(("", text, ""))
    return out


async def _deliver(rb: str, now: float, existing: Existing | None = None) -> str:
    """Send one claim this process owns, or leave it for the next pass (waiting for HQ's line).
    Returns what happened, for the pass summary. ``existing`` is the pass's existence snapshot
    for the source limit (#2801)."""
    from . import connector_http, connector_smtp
    from .connectors import store

    doc = await asyncio.to_thread(read_strict)
    d, b = doc["deliveries"].get(rb), doc["bundles"].get(rb)
    if d is None or d["state"] != DELIVERING or not _mine(d) or d["armed"]:
        return "none"
    try:
        conn = await asyncio.to_thread(store.read)
    except store.StoreUnreadable:
        return "none"  # decided on a later pass
    inst = next((i for i in conn["instances"] if i["id"] == b["route"]), None)
    if inst is None or not store.notify_on(inst) or inst["generation"] != d["generation"]:
        await asyncio.to_thread(_settle, rb, state="failed", code="notify_off")
        return "failed"
    n = inst["notify"]
    audience = d.get("audience", store.AUDIENCE_PRIVATE)
    if store.notify_audience(inst) != audience:
        # Claimed for one audience; the route is another now. Never sent to the new one.
        await asyncio.to_thread(_settle, rb, state="failed", code="destination_changed")
        return "failed"
    # A ROOM HEARS NOTHING FROM BEFORE IT WAS CONFIRMED, on EVERY attempt (Hermes 9797): the
    # claim's filter is not enough, because a `held_unknown` copy is taken up again without a new
    # claim, and off-then-on (or away to "Only me" and back) confirms the room afresh without
    # moving the generation or the claim's audience. So the pin's `since` is the confirmation
    # this attempt runs under: every member older than it is left out here, and the outbound
    # boundary refuses the copy if the room is confirmed again before it leaves.
    epoch: float | None = None
    eligible = list(d["members"])
    if audience == store.AUDIENCE_ROOM:
        epoch = float(n["since"])
        eligible = [t for t in eligible if doc["snap"][f"{b['route']}|{t}"]["ts"] >= epoch]
        if not eligible:
            await asyncio.to_thread(_settle, rb, state="failed", code="destination_changed")
            return "failed"
    lines: list[tuple[str, str, str]] = []
    # A ROOM COPY IS SMALLER (#2627 part 2): the fixed label, the source's kind and name, and
    # the link. HQ's line is never read for it, whatever the stored switch says.
    if n["include_line"] and audience != store.AUDIENCE_ROOM:
        got = await asyncio.to_thread(_hq_lines, d["members"], float(b["seals_at"]), now)
        if got is None:
            return "waiting"
        lines = got
    # THE STRICT RE-READ, immediately before the send: unknown is never open.
    bell = await asyncio.to_thread(_bell)
    # ONLY THESE SOURCES (#2801), on the route as the store has it NOW (so a claim made before
    # the list was narrowed, and a `held_unknown` one taken up again, are filtered by it): a
    # member the route no longer takes is left out of the text. Unknown anywhere (the bell, the
    # existence snapshot, a source this pass did not ask about) holds the copy.
    by_tag = _rows_by_tag(bell)
    limited = bool(store.notify_only(inst))
    if limited:
        if by_tag is None:
            await asyncio.to_thread(_settle, rb, state=HELD, owner=None)
            return "held"
        allowed = {t: source_allows(inst, by_tag.get(t), existing) for t in eligible}
        if None in allowed.values():
            await asyncio.to_thread(_settle, rb, state=HELD, owner=None)
            return "held"
        eligible = [t for t in eligible if allowed[t]]
        if not eligible:
            await asyncio.to_thread(_settle, rb, state="skipped_source")
            return "skipped"
    resolve = Resolver(*((bell[1], bell[0]) if bell is not None else (None, None)))
    states = {t: await asyncio.to_thread(resolve, t) for t in eligible}
    if "unknown" in states.values():
        await asyncio.to_thread(_settle, rb, state=HELD, owner=None)
        return "held"
    live = [t for t in eligible if states[t] == "open"]
    if not live:
        await asyncio.to_thread(_settle, rb, state="skipped_closed")
        return "skipped"
    origin = store.app_origin()
    if not origin:
        await asyncio.to_thread(_settle, rb, state="failed", code="needs_origin")
        return "failed"
    members = [(t, doc["snap"][f"{b['route']}|{t}"]) for t in live]
    if limited and lines:
        # HQ's line is about a whole dispatch bundle. On a limited route it goes only when every
        # event it is about is in this copy: a line never tells of a source the route leaves out.
        lines = await asyncio.to_thread(_lines_within, lines, set(live))
    hq_lines = bool(lines)
    if audience != store.AUDIENCE_ROOM and bell is not None:
        lines = lines + await asyncio.to_thread(_own_lines, bell[0], live)
    text = compose(members, set(), lines, origin, d.get("lang", i18n.SOURCE))
    if not await asyncio.to_thread(_clean, text):
        await asyncio.to_thread(_settle, rb, state="failed", code="secret")
        return "failed"
    dest = d["destination"]
    bound = _bound(inst, "send", dest)
    if bound.adapter == "matrix-cs":
        who = await _identity(bound, inst, dest)
        if who == "unknown":
            await asyncio.to_thread(_settle, rb, state=HELD, owner=None)
            return "held"
        if who == "changed":
            await asyncio.to_thread(_settle, rb, state="failed", code="destination_changed")
            return "failed"
    # ARMED: from here a kill can't be told apart from one after the provider's write.
    if not await asyncio.to_thread(_settle, rb, armed_only=True, armed=True):
        return "none"
    _point("armed")
    if _HOOK_BEFORE_SEND is not None:
        await _HOOK_BEFORE_SEND()
    # The boundary always applies the source limit of the route as it is THEN, also for a copy
    # composed while the route still carried everything.
    sources = ([(by_tag or {}).get(t) for t in live], existing)
    # Only a copy that carries one of HQ's lines is bound to the limit it was composed under.
    line_policy = frozenset(_only_keys(inst)) if hq_lines else None
    check = _final_check(
        inst["id"], d["generation"], dest, text, "send", audience, epoch, sources, line_policy
    )
    try:
        if bound.adapter == "smtp":
            idem = hashlib.sha256(rb.encode()).hexdigest()[:32]
            out = await connector_smtp._send(
                bound, dest, text, idem, inst.get("sender") or "", final_check=check
            )
        else:

            async def recheck() -> bool:
                return await _identity(bound, inst, dest) == "same"

            out = await connector_http._send(
                bound,
                dest,
                text,
                idem_key=rb,
                final_check=check,
                recheck=recheck if bound.adapter == "matrix-cs" else None,
            )
    except Exception:  # noqa: BLE001 — every armed send ends settled, never re-sent
        log.warning("notify routes: a send ended unexpectedly", exc_info=True)
        out = {"outcome": "unconfirmed", "code": "error", "message_id": ""}
    _point("sent")
    if out["outcome"] == "sent":
        owed = any(resolvable(t, doc["snap"][f"{b['route']}|{t}"]["class"]) for t in live)
        state = DELIVERED
        if not owed:
            state = "delivered_final"
        elif bound.adapter == "smtp":
            state = "retract_unsupported"  # mail can't be taken back
        await asyncio.to_thread(
            _settle, rb, state=state, sent=live, message_id=str(out.get("message_id") or "")[:255]
        )
        return "delivered"
    code = str(out.get("code") or "")[:40]
    code = code if _CODE_RE.fullmatch(code) else "error"
    state = "failed" if out["outcome"] == "failed" else "unconfirmed"
    await asyncio.to_thread(_settle, rb, state=state, code=code)
    return state


# ---- reconcile: mark delivered copies -----------------------------------------------------------


async def _reconcile(now: float, conn: dict, bell: tuple[list[dict], dict] | None) -> int:
    """Walk the LEDGER's open copies (not the enabled routes, so a row outlives its route):
    settle ``retract_lost`` when the connector changed or went, else edit each copy once for a
    change in what is resolved, retrying a failed edit on its backoff. An unreadable notification
    store skips the whole reconcile. Returns the edits attempted."""
    from . import connector_http
    from .connectors import store

    if bell is None:
        return 0
    doc = await asyncio.to_thread(read_strict)
    instances = {i["id"]: i for i in conn["instances"]}
    resolve = Resolver(bell[1], bell[0])
    tried = 0
    for rb, d in list(doc["deliveries"].items()):
        if d["state"] not in (DELIVERED, RETRACT_FAILED):
            continue
        route = doc["bundles"][rb]["route"]
        inst = instances.get(route)
        lost = (
            "connector_removed"
            if inst is None
            else store.notify_edit_ok(inst, d["generation"], d["destination"])
        )
        if lost is not None:
            await asyncio.to_thread(_settle_copy, rb, d, state="retract_lost", code=lost)
            continue
        states = {t: resolve(t) for t in d["sent"]}
        if "unknown" in states.values():
            continue
        resolved = sorted(t for t in d["sent"] if states[t] == "resolved")
        if d["state"] == RETRACT_FAILED:
            # Retried on its backoff whether or not anything changed again (a failure on the
            # FINAL member's edit has no later change to wait for), and at once on a new change.
            due = now >= float(d["next_try"]) or set(resolved) != set(d["tried"])
        else:
            due = bool(set(resolved) - set(d["resolved"]))
        if not due:
            continue
        members = [(t, doc["snap"][f"{route}|{t}"]) for t in d["sent"]]
        origin = store.app_origin()
        # What HQ said itself (#2726 R10) stays in the edited copy while its member is live, on
        # a private copy only, each line through the text boundary again (`_own_lines`): a
        # sibling settling never takes HQ's answer out of the Commander's messenger.
        own = (
            []
            if d.get("audience", store.AUDIENCE_PRIVATE) == store.AUDIENCE_ROOM
            else await asyncio.to_thread(
                _own_lines, bell[0], [t for t in d["sent"] if states[t] == "open"]
            )
        )
        text = (
            compose(members, set(resolved), own, origin, d.get("lang", i18n.SOURCE))
            if origin
            else ""
        )
        bound = _bound(inst, "edit", d["destination"])
        out: dict
        if not text or bound.adapter not in connector_http.EDITS:
            out = {"outcome": "failed", "code": "unsupported"}
        else:
            tried += 1
            check = _final_check(inst["id"], d["generation"], d["destination"], text, "edit")
            key = f"{rb}-e{d['edits'] + 1}-{len(resolved)}"
            try:
                out = await connector_http._edit(
                    bound, d["destination"], d["message_id"], text, key, final_check=check
                )
            except Exception:  # noqa: BLE001 — a failed edit is retried on its backoff
                out = {"outcome": "unconfirmed", "code": "error"}
        if out["outcome"] == "sent":
            owed = any(
                resolvable(t, doc["snap"][f"{route}|{t}"]["class"]) and t not in resolved
                for t in d["sent"]
            )
            await asyncio.to_thread(
                _settle_copy,
                rb,
                d,
                state=DELIVERED if owed else "retracted",
                resolved=resolved,
                tried=[],
                edits=d["edits"] + 1,
                attempts=0,
                next_try=0,
                code="",
            )
        else:
            attempts = d["attempts"] + 1
            code = str(out.get("code") or "error")[:40]
            code = code if _CODE_RE.fullmatch(code) else "error"
            if attempts >= EDIT_ATTEMPTS_MAX:
                await asyncio.to_thread(
                    _settle_copy, rb, d, state="retract_gave_up", attempts=attempts, code=code,
                    tried=resolved,
                )  # fmt: skip
            else:
                await asyncio.to_thread(
                    _settle_copy,
                    rb,
                    d,
                    state=RETRACT_FAILED,
                    attempts=attempts,
                    tried=resolved,
                    code=code,
                    next_try=now + EDIT_BACKOFF_S[attempts - 1],
                )
    return tried


def _settle_copy(rb: str, seen: dict, **fields) -> bool:
    """Record an edit's outcome, only if the copy is still as this pass read it."""
    with _locked() as (p, doc):
        d = doc["deliveries"].get(rb)
        if d is None or d["state"] != seen["state"] or d["edits"] != seen["edits"]:
            return False
        if d["attempts"] != seen["attempts"]:
            return False
        if fields.get("state") in FINAL_STATES:
            fields["settled_at"] = time.time()
        d.update(fields)
        _write(doc, p)
        return True


# ---- the worker ---------------------------------------------------------------------------------

_flight = threading.Lock()


def _has_open(doc: dict) -> bool:
    return any(d["state"] in OPEN_STATES for d in doc["deliveries"].values()) or any(
        not b["sealed"] or rb not in doc["deliveries"] for rb, b in doc["bundles"].items()
    )


async def pass_once(now: float | None = None) -> dict:
    """One pass: join, seal, claim, recover, prune; send each claim this process owns; then
    reconcile. Single-flight in this process (across processes, the claim is). An idle pass
    (no route, no open row) reads the ledger and the connector store and does nothing else."""
    from .connectors import store

    if not _flight.acquire(blocking=False):
        return {"skipped": "busy"}
    try:
        t = time.time() if now is None else now
        try:
            ledger = await asyncio.to_thread(read_strict)
            conn = await asyncio.to_thread(store.read)
        except (StoreUnreadable, store.StoreUnreadable):
            log.warning("notify routes: a store is unreadable; the pass is skipped")
            return {"skipped": "store unreadable"}
        routes = {i["id"]: i for i in conn["instances"] if store.notify_on(i)}
        if not routes and not _has_open(ledger):
            return {"idle": True}
        bell = await asyncio.to_thread(_bell)
        # The source limit's existence snapshot (#2801): ONE read-only read per pass, and none
        # when no route is limited.
        existing = await asyncio.to_thread(existing_for, routes.values())
        try:
            lang = await asyncio.to_thread(copy_language)
            due = await asyncio.to_thread(_housekeep, t, routes, bell, existing, lang)
        except StoreUnreadable:
            return {"skipped": "store unreadable"}
        _point("housekept")
        out: dict = {"claimed": len(due)}
        for rb in due:
            what = await _deliver(rb, time.time() if now is None else now, existing)
            out[what] = out.get(what, 0) + 1
        out["edits"] = await _reconcile(t, conn, bell)
        return out
    finally:
        _flight.release()


def loop_enabled() -> bool:
    """Env kill-switch. ``AGENT_SESSIONS_NOTIFY_ROUTES_LOOP=0`` stops the worker."""
    return (os.environ.get("AGENT_SESSIONS_NOTIFY_ROUTES_LOOP", "1") or "1") != "0"


_wake: asyncio.Event | None = None
_loop: asyncio.AbstractEventLoop | None = None


def poke() -> None:
    """Run the next pass now. Thread-safe; never raises; a no-op when no worker runs."""
    wake, loop = _wake, _loop
    if wake is not None and loop is not None:
        with contextlib.suppress(Exception):
            loop.call_soon_threadsafe(wake.set)


async def run() -> None:
    """The background worker, a pass every `INTERVAL_S` or when poked. Exits at once under the
    kill switch."""
    global _wake, _loop
    if not loop_enabled():
        return
    _loop = asyncio.get_running_loop()
    _wake = asyncio.Event()
    while True:
        try:
            await pass_once()
        except Exception:  # noqa: BLE001 — never take the app down over a route pass
            log.warning("notify routes: a pass failed", exc_info=True)
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(_wake.wait(), timeout=INTERVAL_S)
        _wake.clear()


# ---- the views ----------------------------------------------------------------------------------


def deliveries(route: str, limit: int = LIST_MAX, path: Path | None = None) -> list[dict]:
    """The route's newest deliveries, tombstones of evicted ones merged in, newest first: state,
    times, code and each member's fixed label and link. Never the message text. Raises
    StoreUnreadable."""
    doc = read_strict(path)
    out: list[dict] = []
    for rb, d in doc["deliveries"].items():
        b = doc["bundles"][rb]
        if b["route"] != route:
            continue
        members = []
        for t in d["members"] or b["members"]:
            s = doc["snap"][f"{route}|{t}"]
            members.append(
                {
                    "label": s["label"],
                    "link": s["link"],
                    "sent": t in d["sent"],
                    "resolved": t in d["resolved"],
                }
            )
        row = {
            "id": rb,
            "state": d["state"],
            "at": float(d["claimed_at"]),
            "settled_at": d["settled_at"],
            "code": d["code"],
            "members": members,
        }
        if d.get("audience") == "room":
            row["audience"] = "room"  # only on a copy claimed for a room (#2627 part 2)
        out.append(row)
    for tomb in doc["evicted"]:
        if tomb["route"] == route:
            out.append(
                {
                    "id": tomb["rb"],
                    "state": "retract_evicted",
                    "at": float(tomb["delivered_at"]),
                    "settled_at": float(tomb["evicted_at"]),
                    "code": "",
                    "members": [{**m, "sent": True, "resolved": False} for m in tomb["members"]],
                }
            )
    out.sort(key=lambda e: (e["at"], e["id"]), reverse=True)
    return out[:limit]


def view_doc() -> dict | None:
    """The ledger for a Dispatches read, or None when it is unreadable (the routes are omitted)."""
    try:
        return read_strict()
    except StoreUnreadable:
        return None


def dispatch_routes(doc: dict, tags: list[str]) -> list[dict]:
    """Per route, how a dispatch's events went out, joined by MEMBER TAG (never by ``sent``): a
    route that skipped them shows its skip, and only a tag in a delivery's ``sent`` reads as sent.
    A member left out of a copy that went out reads ``skipped_closed``."""
    per: dict[str, dict] = {}
    for key, rb in doc["member_of"].items():
        route, _, tag = key.partition("|")
        if tag not in tags or rb not in doc["bundles"]:
            continue
        d = doc["deliveries"].get(rb)
        if d is None:
            state, sent, resolved, label = "pending", False, False, ""
        elif tag in d["sent"]:
            state, sent, label = d["state"], True, d["connector"]
            resolved = tag in d["resolved"] or d["state"] == "retracted"
        else:
            state = "skipped_closed" if d["state"] in SENT_STATES else d["state"]
            sent, resolved, label = False, False, d["connector"]
        have = per.get(route)
        if have is None or (sent and not have["sent"]):
            per[route] = {
                "instance": route,
                "connector": label or (have or {}).get("connector") or "",
                "state": state,
                "sent": sent,
                "resolved": resolved,
            }
    return [per[k] for k in sorted(per)]
