"""New mail wakes HQ (#2869, epic #2494 P7 slice 2): the check that finds it.

The loop of the turns HQ starts itself (`hq_initiative_turns.Loop`) is the only caller, in its one
owner process. It names its **watchers**: a revision of a standing instruction with a ``mail``
trigger, and the proactive mode for the folders whose ``wake`` the Commander ticked. This module
asks the mail server for message NUMBERS only (`connector_imap.news`): no mail text is read, and
nothing goes to a model. What it hands back is one event per watcher and folder: how many came.

**A place per watcher.** ``<ask store>/mail-watch.json`` keeps ``(UIDVALIDITY, last uid)`` for each
watcher and folder. The first look only records it, so mail from before never wakes HQ. A changed
UIDVALIDITY, another server or account (the connector's generation), an edited instruction, a
folder ticked again and a consent given again are each a new first look: a place whose watcher or
folder is gone is dropped in the pass that sees it gone (:func:`sync`). The places are WRITTEN
before their events are handed back, so a crash can lose an event and never repeats one.

**Bounds.** A mailbox is asked every `EVERY_S` (at once for a new watcher's first look), at most
`FOLDERS_MAX` folders in one check, the longest unasked first, and `BUDGET_S` in all; what is left
waits for the next check. A mailbox that failed waits `BACKOFF_S`, longer each time. The tick is
read again right before each connection (`connector_imap._credential`).
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field

from . import ask_store, connector_imap
from .atomicjson import atomic_write_json

log = logging.getLogger(__name__)

EVERY_S = 300.0
BUDGET_S = 20.0
FOLDERS_MAX = 20
BACKOFF_S = (300.0, 600.0, 1200.0, 3600.0)

#: One watched folder of one watcher: ``(watcher, connector id, generation, folder)``.
Spot = tuple[str, str, int, str]


def _path():
    return ask_store.root() / "mail-watch.json"


def _key(spot: Spot) -> str:
    return json.dumps(spot)


def _read() -> dict[str, list[int]]:
    """``{spot key: [uidvalidity, last uid]}``; what can't be read is a first look again."""
    try:
        raw = json.loads(_path().read_bytes())
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {
        k: v
        for k, v in raw.items()
        if isinstance(v, list)
        and len(v) == 2
        and all(isinstance(n, int) and not isinstance(n, bool) for n in v)
    }


def _write(places: dict[str, list[int]]) -> None:
    atomic_write_json(_path(), places, mode=0o600, indent=None)


def mailboxes() -> dict[str, dict]:
    """The mailboxes HQ may read now, by id. {} while mail is not approved (`kinds.MAIL_APPROVED`)
    or the store can't be read. Blocking."""
    from .connectors import manifest, store

    try:
        bundled = manifest.bundled()
        return {
            i["id"]: i
            for i in store.read()["instances"]
            if "folders" in i and store.readable(i, bundled)
        }
    except store.StoreUnreadable:
        return {}


def ticked(iid: str, folder: str) -> bool:
    """Whether HQ may read ``folder`` of mailbox ``iid`` now. Blocking."""
    inst = mailboxes().get(iid)
    return inst is not None and any(f["name"] == folder for f in inst["folders"])


def watcher(doc: dict, row: dict) -> str:
    """An instruction as a watcher: its revision, under the consent it runs on, so an edit and a
    switch turned on again each start its folders anew."""
    consent = doc["settings"]["consent"] or {}
    return f"{row['id']}:{row['revision']}:{consent.get('at')}"


def spots(doc: dict, proactive: str) -> list[Spot]:
    """What is watched now: each live instruction's ``mail`` triggers and, while the proactive mode
    is on (``proactive``: its watcher's name), the folders ticked to wake HQ, except one an
    instruction already watches: one mail is handed on once. Only ticked folders of a mailbox HQ
    may read. Blocking."""
    wants = [
        (watcher(doc, row), t["connector"], t["folder"])
        for row in doc["instructions"]
        if not row.get("paused")
        for t in row["triggers"]
        if t["kind"] == "mail"
    ]
    if not wants and not proactive:
        return []
    boxes = mailboxes()
    if proactive:
        taken = {(iid, folder) for _who, iid, folder in wants}
        wants += [
            (proactive, iid, f["name"])
            for iid, i in boxes.items()
            for f in i["folders"]
            if f["wake"] and (iid, f["name"]) not in taken
        ]
    return [
        (who, iid, int(boxes[iid]["generation"]), folder)
        for who, iid, folder in wants
        if iid in boxes and any(f["name"] == folder for f in boxes[iid]["folders"])
    ]


@dataclass
class Watch:
    """The checks' own memory: when each mailbox and folder was asked, and what failed."""

    clock: Callable[[], float] = time.monotonic
    next_at: dict[str, float] = field(default_factory=dict)
    failed: dict[str, int] = field(default_factory=dict)
    asked: dict[tuple[str, str], float] = field(default_factory=dict)

    async def check(self, watched: list[Spot]) -> list[dict]:
        """One pass: the events that are new, ``{kind, key, project, connector, folder, count,
        watcher}``. Never raises for a mailbox that can't be read."""
        places = await asyncio.to_thread(sync, watched)
        if not watched:
            return []
        due = self._due(watched, places)
        events: list[dict] = []
        end = self.clock() + BUDGET_S
        left = FOLDERS_MAX
        for iid in due:
            room = end - self.clock()
            if room <= 0 or left <= 0:
                break  # the rest is still due in the next pass
            mine = [s for s in watched if s[1] == iid]
            order = sorted({s[3] for s in mine}, key=lambda f: self.asked.get((iid, f), -1.0))
            folders = order[:left]
            left -= len(folders)
            got = await self._ask(iid, mine, folders, places, room)
            now = self.clock()
            for f in folders:
                self.asked[(iid, f)] = now
            if got is None:
                n = self.failed[iid] = self.failed.get(iid, 0) + 1
                self.next_at[iid] = now + BACKOFF_S[min(n, len(BACKOFF_S)) - 1]
                continue
            self.failed.pop(iid, None)
            # Folders over the limit are asked in the next pass, not in five minutes.
            self.next_at[iid] = now + (EVERY_S if len(folders) == len(order) else 0.0)
            events += self._news(mine, got, places)
        if due:
            # On disk BEFORE anything is handed on: a crash loses an event, never repeats one.
            await asyncio.to_thread(_write, places)
        return events

    def _due(self, watched: list[Spot], places: dict) -> list[str]:
        now = self.clock()
        boxes = list(dict.fromkeys(s[1] for s in watched))
        for iid in list(self.next_at):
            if iid not in boxes:
                self.next_at.pop(iid)
                self.failed.pop(iid, None)
        fresh = {s[1] for s in watched if _key(s) not in places}
        due = [
            iid
            for iid in boxes
            if now >= self.next_at.get(iid, 0.0) or (iid in fresh and iid not in self.failed)
        ]
        return sorted(due, key=lambda iid: self.next_at.get(iid, 0.0))

    async def _ask(
        self, iid: str, mine: list[Spot], folders: list[str], places: dict, room: float
    ) -> dict | None:
        from .connector_http import ConnectorError
        from .connectors import service

        inst = (await asyncio.to_thread(mailboxes)).get(iid)
        if inst is None or any(s[2] != inst["generation"] for s in mine):
            return None
        # The lowest place any watcher has: each one's own count is made from the same answer.
        after: dict[str, tuple[int, int] | None] = {}
        for f in folders:
            at = [places[_key(s)] for s in mine if s[3] == f and _key(s) in places]
            after[f] = (at[0][0], min(p[1] for p in at)) if at else None
        try:
            return await asyncio.wait_for(
                connector_imap.news(service._bound(inst), after), max(room, 0.1)
            )
        except (ConnectorError, TimeoutError, ValueError) as e:
            log.info("hq mail watch: a mailbox was not read (%s)", type(e).__name__)
            return None

    @staticmethod
    def _news(mine: list[Spot], got: dict, places: dict) -> list[dict]:
        out = []
        for s in mine:
            row = got.get(s[3])
            if row is None:
                continue
            at = places.get(_key(s))
            places[_key(s)] = [row["validity"], row["last"]]
            if at is None or at[0] != row["validity"]:
                continue  # a first look, or a folder numbered anew
            count = sum(1 for u in row["new"] if u > at[1])
            if count:
                out.append(
                    {
                        "kind": "mail",
                        "key": "",
                        "project": "",
                        "connector": s[1],
                        "folder": s[3],
                        "count": count,
                        "watcher": s[0],
                    }
                )
        return out


def sync(watched: list[Spot]) -> dict[str, list[int]]:
    """The places of what is watched now; every other one is dropped, on disk too. Blocking."""
    places = _read()
    keep = {_key(s) for s in watched}
    kept = {k: v for k, v in places.items() if k in keep}
    if kept != places:
        _write(kept)
    return kept


def merge(pending: list[dict], events: list[dict]) -> None:
    """Add the new mail in ``events`` to ``pending``, one entry per folder, its count summed."""
    for e in events:
        if e["kind"] != "mail":
            continue
        at = (e["connector"], e["folder"])
        old = next((p for p in pending if p["kind"] == "mail"
                    and (p["connector"], p["folder"]) == at), None)  # fmt: skip
        if old is None:
            pending.append(dict(e))
        else:
            old["count"] += e["count"]


def words(events: list[dict]) -> list[str]:
    """New mail as the server's note names it: how many, which folder. Never a mail's text."""
    out = []
    for e in events:
        n = e["count"]
        folder = json.dumps(connector_imap.folder_shown(e["folder"]), ensure_ascii=False)
        out.append(f"{n} new message{'s' if n != 1 else ''} in the mail folder {folder}")
    return out
