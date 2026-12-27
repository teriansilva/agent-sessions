"""Where a notification came from (#2627, epic #2603 P7): the row's ``source``.

Every bell row, push and forwarded copy names its source: the workflow, the mission or the
session, and for the rest the automation, HQ, the paired instance or BattleLab itself. A source is
``{"kind", "id", "name"}`` and is decided from SERVER FACTS ONLY: an automation's launch record
(`automations_store.origins_for`), the workflows store, the open mission memberships and the
row's own ids. Never the row's title, never model text. It is written with the row and is part of
no dedupe key, episode key or tag.

**Best-effort, and never in the way.** Every lookup here runs BEFORE the bell's lock is taken and
swallows its own failures: a store that can't be read names the row by what is still known (the
session, or BattleLab), and the row is written either way.

**A fixed number of reads, inside one deadline.** One :class:`Lookup` serves a whole list of rows
with at most four reads, each asked only about the ids those rows carry, and all of them together
wait at most ``DEADLINE_S`` for a locked store.

Read with `docs/invariants/needs-you-notifications.md` and `docs/invariants/notify-routes.md`.
"""

from __future__ import annotations

import logging
import re
import time
import unicodedata
from collections.abc import Callable
from functools import cache

from . import brand

log = logging.getLogger(__name__)

KINDS = ("workflow", "mission", "session", "automation", "hq", "instance", "battlelab")
#: The word a person reads for each kind: in the bell's chip, a push's body and a forwarded copy.
LABEL = {
    "workflow": "Workflow",
    "mission": "Mission",
    "session": "Session",
    "automation": "Automation",
    "hq": "HQ",
    "instance": "Paired instance",
    "battlelab": "{product}",
}
NAME_MAX = 80
ID_MAX = 80

#: A workflow's own notices (`workflows/notices.py`): `workflow:<workflow id>:<what>:<run id>`.
WORKFLOW_ACTION_RE = re.compile(r"^workflow:([0-9a-f]{16}):")
WORKFLOW_PATH = "/workflows/"
_AUTOMATION_ACTION_RE = re.compile(r"^(?:automation|automsg):([a-z0-9]{1,64}):")
_MISSION_ACTION_RE = re.compile(r"^mission-rework(?:-blocked)?:(msn_[0-9a-f]{32}):")
_ID_RE = re.compile(r"^[A-Za-z0-9_.:@-]{0,80}$")


def _one_line(value: object) -> str:
    if not isinstance(value, str):
        return ""
    text = "".join(" " if unicodedata.category(c)[0] == "C" else c for c in value)
    return " ".join(text.split())


def clean_name(value: object) -> str:
    """A name as a row may carry it: one line, no control or format characters (bidi overrides,
    zero-widths), at most ``NAME_MAX``."""
    return _one_line(value)[:NAME_MAX]


_Snapshot = Callable[[], list[str] | None]


def safe_name(value: object, *, _snapshot: _Snapshot | None = None) -> str:
    """A name that may leave BattleLab (a push, a forwarded copy) or enter a row: guarded at FULL
    length by the HQ text boundary and only then cut, so a secret that crosses the cut is still
    seen. A name the boundary would change (a stored secret, a credential shape) is ``""``: the
    kind stays, the name goes. Never sent altered; a name that can't be checked is not sent."""
    full = _one_line(value)
    if not full:
        return ""
    try:
        from . import ask_store

        secrets = _snapshot() if _snapshot is not None else None
        if _snapshot is not None and secrets is None:
            return ""  # The listing could not establish the inventory. An empty list is valid.
        guarded = ask_store.guard_text(full, len(full), secrets=secrets)
        return full[:NAME_MAX] if guarded == full else ""
    except Exception:  # noqa: BLE001
        return ""


def named(
    kind: str, sid: object = "", name: object = "", *, _snapshot: _Snapshot | None = None
) -> dict:
    """A source whose name passed :func:`safe_name`: what every producer and the resolver make."""
    return make(kind, sid, safe_name(name, _snapshot=_snapshot))


def checked(source: object) -> dict | None:
    """A producer's ``source`` argument as it is stored: closed kinds, the name guarded."""
    if not isinstance(source, dict) or source.get("kind") not in KINDS:
        return None
    return named(source["kind"], source.get("id"), source.get("name"))


def make(kind: str, sid: object = "", name: object = "") -> dict:
    ident = sid if isinstance(sid, str) and _ID_RE.fullmatch(sid) else ""
    return {"kind": kind if kind in KINDS else "battlelab", "id": ident, "name": clean_name(name)}


def valid(source: object) -> dict | None:
    """A STORED ``source`` (its name was guarded when it was written), or ``None`` when it is not
    one. Closed keys, closed kinds. No store or boundary is read here: the listing calls it for
    every row."""
    if not isinstance(source, dict) or source.get("kind") not in KINDS:
        return None
    return make(source["kind"], source.get("id"), source.get("name"))


#: The most one :class:`Lookup` waits for its stores, in total. A store that is locked or slow
#: costs a row its name, never more than this: each read is given what is left of the budget,
#: and once it is spent the remaining reads are skipped.
DEADLINE_S = 0.5


class Lookup:
    """ONE pass over the stores a source is decided from, for a whole list of rows: new rows, the
    needs-you batch and the listing of rows written before sources existed all use it.

    At most four reads, each asked only about the ids these rows carry: which of the session keys
    an automation launched, the workflows those automations (and the rows' own workflow ids) name,
    the names of the automations that belong to no workflow, and the open mission memberships
    (only when a session is left that no workflow accounts for). ``reads`` counts them. A read
    that fails or runs out of the deadline is "unknown", and the rows it would have named fall
    back to what is still known."""

    def __init__(self, rows: list[dict], *, deadline_s: float = DEADLINE_S) -> None:
        self.reads = 0
        self._until = time.monotonic() + deadline_s
        sessions: list[str] = []
        wids: set[str] = set()
        aids: set[str] = set()
        for r in rows:
            stored = valid(r.get("source"))
            if stored is not None:
                if stored["kind"] == "workflow" and stored["id"]:
                    wids.add(stored["id"])  # only whether it is gone is still asked
                continue
            action = str(r.get("action_id") or "")
            m = WORKFLOW_ACTION_RE.match(action)
            if m:
                wids.add(m.group(1))
            m = _AUTOMATION_ACTION_RE.match(action)
            if m:
                aids.add(m.group(1))
            if r.get("session_id"):
                sessions.append(str(r["session_id"]))
        sessions = list(dict.fromkeys(sessions))
        self._origins: dict[str, dict] = {}
        if sessions:
            from . import automations_store

            self._origins = self._read(automations_store.origins_for, sessions) or {}
        launched = {o["automation_id"] for o in self._origins.values()}
        self._by_id: dict[str, dict] = {}
        self._by_auto: dict[str, dict] = {}
        if wids or aids or launched:
            from .workflows import store

            for w in self._read(store.sources_for, sorted(wids), sorted(aids | launched)) or []:
                self._by_id[w["id"]] = w
                if w["automation_id"]:
                    self._by_auto[w["automation_id"]] = w
        self._names: dict[str, str] = {}
        plain = sorted(a for a in aids if a not in self._by_auto)
        if plain:
            from . import automations_store

            self._names = self._read(automations_store.names_for, plain) or {}
        self._members: dict[str, dict] = {}
        free = [
            k
            for k in sessions
            if self._origins.get(k, {}).get("automation_id") not in self._by_auto
        ]
        if free:
            from . import missions

            self._members = self._read(missions.membership_sources, free) or {}

    def _left(self) -> float:
        return self._until - time.monotonic()

    def _read(self, fn, *args, **kwargs):
        """One store read inside what is left of the deadline; ``None`` for unknown."""
        left = self._left()
        if left <= 0:
            return None
        self.reads += 1
        try:
            return fn(*args, timeout=left, **kwargs)
        except Exception:  # noqa: BLE001 — unknown is not a lost notification
            log.debug("notify source: a store can't be read", exc_info=True)
            return None

    def workflow_of_automation(self, aid: str) -> dict | None:
        return self._by_auto.get(aid)

    def workflow(self, wid: str) -> dict | None:
        return self._by_id.get(wid)

    def resolve(
        self,
        *,
        session_id: str = "",
        action_id: str = "",
        hq_conversation: str = "",
        _snapshot: _Snapshot | None = None,
    ) -> dict:
        """The source of a row with these ids. Never raises."""
        try:
            return self._resolve(session_id, action_id, hq_conversation, _snapshot)
        except Exception:  # noqa: BLE001 — a source is never worth a lost notification
            log.debug("notify source: could not decide a source", exc_info=True)
            return make("session" if session_id else "battlelab")

    def _resolve(
        self, session_id: str, action_id: str, hq_conversation: str, snapshot: _Snapshot | None
    ) -> dict:
        if hq_conversation:
            return make("hq")
        if action_id.startswith("peer-"):
            return make("instance")
        m = WORKFLOW_ACTION_RE.match(action_id)
        if m:
            wf = self.workflow(m.group(1))
            return named("workflow", m.group(1), wf["title"] if wf else "", _snapshot=snapshot)
        if session_id:
            origin = self._origins.get(session_id)
            wf = self.workflow_of_automation(origin["automation_id"]) if origin else None
            if wf is not None:
                return named("workflow", wf["id"], wf["title"], _snapshot=snapshot)
            mission = self._members.get(session_id)
            if mission is not None:
                return named("mission", mission["id"], mission["title"], _snapshot=snapshot)
            return make("session")
        m = _AUTOMATION_ACTION_RE.match(action_id)
        if m:
            wf = self.workflow_of_automation(m.group(1))
            if wf is not None:
                return named("workflow", wf["id"], wf["title"], _snapshot=snapshot)
            return named(
                "automation", m.group(1), self._names.get(m.group(1), ""), _snapshot=snapshot
            )
        m = _MISSION_ACTION_RE.match(action_id)
        if m:
            return make("mission", m.group(1))
        return make("battlelab")


def _ids(session_id: str = "", action_id: str = "", hq_conversation: str = "") -> dict:
    return {"session_id": session_id, "action_id": action_id, "hq_conversation": hq_conversation}


def resolve(*, session_id: str = "", action_id: str = "", hq_conversation: str = "") -> dict:
    """The source of ONE row about to be written (`notifications.add`), before the bell's lock."""
    ids = _ids(session_id, action_id, hq_conversation)
    return Lookup([ids]).resolve(**ids)


def resolve_sessions(session_ids: list[str]) -> dict[str, dict]:
    """The source of each session, from one :class:`Lookup`: what the needs-you sync asks for the
    sessions it is about to announce."""
    look = Lookup([_ids(sid) for sid in session_ids])
    return {sid: look.resolve(session_id=sid) for sid in session_ids}


def workflow_of_automation(aid: str) -> dict | None:
    """The workflow (a removed one included) that owns this automation, or ``None``."""
    if not aid:
        return None
    return Lookup([_ids(action_id=f"automation:{aid}:")]).workflow_of_automation(aid)


# ---- what a reader sees -------------------------------------------------------------------------


def link(source: dict) -> str:
    """The source's own page, or ``""`` when it has none."""
    kind, ident = source.get("kind"), str(source.get("id") or "")
    if not ident:
        return ""
    if kind == "workflow":
        return f"{WORKFLOW_PATH}{ident}"
    if kind == "mission":
        return f"/mission?m={ident}"
    if kind == "automation":
        return f"/mission/automations/{ident}"
    return ""


def project(rows: list[dict]) -> list[dict]:
    """Each row's source as the bell shows it: the stored source (or, for a row written before
    sources existed, one derived from the row's own ids), its label, the link to its page, and
    ``gone`` for a workflow that was removed. One :class:`Lookup` for the whole list."""

    # Only the first nonempty derived name needs to read the stores. Share the strict
    # inventory (or its failure) within this projection alone, never the guard's verdict.
    @cache
    def snapshot() -> list[str] | None:
        try:
            from . import template_secrets

            return template_secrets.redaction_values()
        except Exception:  # noqa: BLE001 — keep each source and withhold its name
            return None

    look = Lookup(rows)
    out = []
    for r in rows:
        src = valid(r.get("source")) or look.resolve(
            session_id=str(r.get("session_id") or ""),
            action_id=str(r.get("action_id") or ""),
            hq_conversation=str(r.get("hq_conversation") or ""),
            _snapshot=snapshot,
        )
        gone = False
        if src["kind"] == "workflow" and src["id"]:
            # Only a record that says so: an unreadable store is not "removed".
            gone = (look.workflow(src["id"]) or {}).get("state") == "removed"
        out.append(
            {
                **src,
                "label": brand.named(LABEL[src["kind"]]),
                "link": "" if gone else link(src),
                "gone": gone,
            }
        )
    return out


def push_line(row: dict, lang: str = "en") -> str:
    """A push's body line. ``<Kind> · <name>`` for a row that carries a source with something to
    name; a session is named by its project. Anything else keeps the row's project, as before.
    The kind word is in ``lang`` (#2614 L2); the name is data and stays as it is."""
    src = valid(row.get("source"))
    proj = str(row.get("project") or "")
    if src is None:
        return proj
    if src["kind"] in ("workflow", "mission", "automation"):
        name = safe_name(src["name"])  # again on the way out, as a forwarded copy does
        word = kind_word(src["kind"], lang)
        return f"{word} · {name}" if name else word
    if src["kind"] == "session":
        word = kind_word("session", lang)
        return f"{word} · {proj}" if proj else word
    if src["kind"] == "hq":
        # HQ on its own (#2726): the standing instruction's name (the Commander's own words) or the
        # digest's server-built counts. A name, never HQ's words: those stay in the bell and on
        # the Commander's private routes, never with a push service (#726).
        name = safe_name(src["name"])
        return f"{kind_word('hq', lang)} · {name}" if name else proj
    return proj


#: The kinds whose word is translated; the product's own kind is its name and stays as it is.
_KIND_IDS = {
    "workflow": "notifications.source.workflow",
    "mission": "notifications.source.mission",
    "session": "notifications.source.session",
    "automation": "notifications.source.automation",
    "hq": "notifications.source.hq",
    "instance": "notifications.source.instance",
}


def kind_word(kind: str, lang: str = "en") -> str:
    """The kind's word in ``lang``: `LABEL`'s English for English and for a kind without one."""
    from . import i18n

    mid = _KIND_IDS.get(kind)
    if lang == i18n.SOURCE or mid is None:
        return brand.named(LABEL[kind])
    return i18n.t(lang, mid)


def copy_label(
    base: str, row: dict, *, failed: bool, cap: int, word: Callable[[str], str] | None = None
) -> str:
    """A forwarded copy's label for one member (`notify_routes._label`): the fixed kind label,
    then the source. Names of workflows, missions and automations are included; a SESSION is named
    by its kind only, because its title is never sent to a messenger. ``failed`` marks the
    automation-failure class, which reads ``Workflow failed`` for a workflow's automation.

    ``word`` gives our own fixed words (``base`` and the kind words, always passed in English) in
    the copy's language (#2614 L2); the source's name is data and is never passed to it. Without
    it every word is the English, exactly as before."""
    w = word or (lambda english: english)
    src = valid(row.get("source"))
    if src is None:
        return w(base)[:cap]
    # Guarded again on the way out: a secret registered after the row was written.
    kind, name = src["kind"], safe_name(src["name"])
    if kind == "workflow":
        head = w("Workflow failed") if failed else f"{w(base)} · {w('Workflow')}"
        sep = " · " if failed else " "
    elif kind == "mission":
        # "Mission escalation" already says the kind (asked of the English, whatever the copy's
        # language).
        head, sep = (w(base), " · ") if "ission" in base else (f"{w(base)} · {w('Mission')}", " ")
    elif kind == "automation":
        head, sep = w(base), " · "
    elif kind == "session":
        return f"{w(base)} · {w('Session')}"[:cap]
    elif kind == "hq" and name:
        # HQ on its own (#2726): the standing instruction's name (the Commander's own words) or
        # the digest's server-built counts.
        head, sep = w(base), " · "
    else:
        return w(base)[:cap]
    if not name:
        return head[:cap]
    room = cap - len(head) - len(sep)
    if room < 4:
        return head[:cap]
    return f"{head}{sep}{name if len(name) <= room else name[: room - 1] + '…'}"
