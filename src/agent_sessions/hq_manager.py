"""HQ manages what it hands out (#2737, epic #2494 P12).

HQ hands project work to API sessions (``spawn``, a routed ``propose_session``, ``steer`` or a drive
``send``). The handles of a task are memory only and the history replays only questions and
answers, so a later turn could not see what earlier turns handed out. :func:`my_work` is that list:
the API sessions HQ drives from THIS conversation, across all of its tasks, with server facts only.

**One facts projection.** :func:`facts` turns one session's snapshot and its reports into the
fields ``my_work`` and ``wait`` both return, so the two never disagree:

* ``state``: ``working`` / ``idle`` / ``waiting_for_answer``, as ``wait`` reads it, or
  ``unavailable`` when the snapshot can't be read (never idle).
* ``turn_age_min``: whole minutes since the running turn was submitted (working only). The name
  ends in ``_age_min`` so the loop guard (`LOOP_VOLATILE_RE`) never counts a minute tick as news.
* ``report``: the CURRENT assignment's report state word: the newest ``hq_report`` filed at or
  after the session's newest operator turn (HQ's last send or steer, or the Commander's own after
  a take-over), so an older ``done`` never covers newer work. ``none`` when there is none,
  ``unknown`` when the reports store can't be read. Never its text: that stays behind ``collect``,
  which taints.

**Bounded work.** One read of the driver store, the membership projection and the reports store
per call; the candidates are ranked BEFORE any snapshot is read, at most ``2 *``
:data:`SESSIONS_MAX` snapshots are read (:func:`select`), and at most :data:`SNAPSHOTS_AT_ONCE` at
once.

**Selection.** From cheap facts first: a session the API activity pass says is working
(`native_runtime.session_activity`, the set ``/api/sessions`` stamps ``working`` from), then the
newest HQ began driving. A newest report asking the Commander (``needs_decision`` / ``blocked``)
leads the list only once the session's snapshot proves it is the current assignment's: up to
:data:`SESSIONS_MAX` such claims are read first, and a stale one (filed before the newest
operator turn) drops back to its place, so it never holds a slot live work should have; the
newest asks are read first. Right after a restart the activity pass is not complete yet, so a
working session can sort by recency and fall outside the cap: the result then says ``more`` and
``activity: "unknown"``, and names the reads that find the rest. That trade-off is documented,
not hidden.

Nothing here starts, sends or writes.
"""

from __future__ import annotations

import asyncio
import contextlib
import time

from . import prompts

#: Sessions `my_work` lists at most (and reads snapshots for).
SESSIONS_MAX = 16
#: Snapshots read at once.
SNAPSHOTS_AT_ONCE = 4
#: A working turn older than this is worth telling the Commander about (a judgement aid for the
#: prompt and the tool's note; nothing acts on it automatically).
LONG_RUNNING_MIN = 20

NOTE = (
    "Sessions you drive from this conversation, server facts only. report is the current "
    "assignment's report state (after the newest message it was sent); collect reads its words. "
    f"working with turn_age_min >= {LONG_RUNNING_MIN}: tell {{user}}, interrupt only if they "
    "ask. idle, last_turn completed, report not done: collect, then steer once for the result. "
    "waiting_for_answer or report needs_decision/blocked: {user} answers, never you."
)
MORE_NOTE = (
    "more sessions than listed: list_sessions working=true finds working ones, and wait or "
    "collect take any session key"
)


def _assignment_ts(snap: dict) -> float | None:
    """When the session's newest operator turn was submitted (its current assignment)."""
    ops = [t for t in snap.get("turns") or [] if t.get("kind") != "agent"]
    for t in reversed(ops):
        ts = t.get("ts")
        if isinstance(ts, int | float) and not isinstance(ts, bool):
            return float(ts)
    return None


def report_state(snap: dict | None, reports: list[dict] | None) -> str:
    """The current assignment's report state word. ``reports`` None = the store was unreadable."""
    if reports is None:
        return "unknown"
    if not reports:
        return "none"
    since = _assignment_ts(snap or {})
    newest = reports[0]  # newest first
    if since is None or float(newest.get("at") or 0.0) >= since:
        return str(newest.get("state"))
    return "none"


def now() -> float:
    """The wall clock the age facts are measured against (one seam for `my_work` and `wait`)."""
    return time.time()


def turn_age_min(snap: dict, now: float) -> int | None:
    active = snap.get("active_turn")
    if not active:
        return None
    for t in snap.get("turns") or []:
        if t.get("turn_id") == active:
            ts = t.get("ts")
            if isinstance(ts, int | float) and not isinstance(ts, bool):
                return max(0, int((now - float(ts)) // 60))
    return None


def facts(item: dict, snap: dict | None, reports: list[dict] | None, now: float) -> dict:
    """Add ``turn_age_min`` and ``report`` to one `wait`-style item (``_item_state``'s output).
    Pure."""
    if snap is None or item.get("state") == "unavailable":
        # Without the snapshot the current assignment is unknown, so its report is too: an older
        # report must not stand in for it.
        item["report"] = "unknown"
        return item
    age = turn_age_min(snap, now) if item.get("state") == "working" else None
    if age is not None:
        item["turn_age_min"] = age
    item["report"] = report_state(snap, reports)
    return item


def reports_by_phys() -> dict[str, list[dict]] | None:
    """Every session's reports, newest first, from ONE strict read; None when unreadable."""
    from . import agent_reports

    try:
        rows = agent_reports.all_checked()
    except agent_reports.StoreUnreadable:
        return None
    return {phys: [r for r, _current in reps] for phys, reps in rows.items()}


ASKING = ("needs_decision", "blocked")


def candidates(cid: str) -> dict:
    """The sessions HQ drives from ``cid``, ranked from cheap facts before any snapshot is read.
    Blocking.

    Returns ``{"order": [...], "askers": [...], "activity": "known" | "unknown", "reports": {phys:
    [...]} | None, "tasks": {key: n}}``. ``order`` is every such session, working first, then the
    newest HQ began driving. ``askers`` are those whose newest report asks the Commander, the
    newest ask first: only a CLAIM until the snapshot proves it is the current assignment's
    (:func:`select`)."""
    from . import engines, mission_structured, native_runtime, session_driver

    recs = session_driver.records()
    mine = [
        (k, r)
        for k, r in recs.items()
        if r.get("who") == session_driver.HQ
        and r.get("cid") == cid
        and mission_structured.is_api_key(k)
    ]
    views = session_driver.views([k for k, _r in mine], recs)
    # A mission's hold or a room's bot comes first (`view_of`): those are not HQ's to manage.
    mine = [(k, r) for k, r in mine if (views.get(k) or {}).get("who") == session_driver.HQ]
    reports = reports_by_phys()
    try:
        _running, working, complete = native_runtime.session_activity()
    except Exception:  # noqa: BLE001 — unknown activity: recency decides, and the result says so
        working, complete = frozenset(), False

    def rank(kr: tuple[str, dict]) -> tuple:
        k, r = kr
        return (engines.physical_key(k) not in working, -float(r.get("since") or 0.0), k)

    def asked_at(k: str) -> float | None:
        cur = (reports or {}).get(engines.physical_key(k)) or []
        if cur and cur[0].get("state") in ASKING:
            return float(cur[0].get("at") or 0.0)
        return None

    mine.sort(key=rank)
    asking = {k: t for k, _r in mine if (t := asked_at(k)) is not None}
    return {
        # The newest asks first: a stale one predates the newer assignment that superseded it.
        "askers": sorted(asking, key=lambda k: (-asking[k], k)),
        "order": [k for k, _r in mine],
        "activity": "known" if complete else "unknown",
        "reports": reports,
        "tasks": {k: (r.get("task") or {}).get("n") for k, r in mine},
    }


async def select(picked: dict) -> tuple[list[str], dict[str, dict | None]]:
    """The listed keys and their snapshots, at most ``2 * SESSIONS_MAX`` snapshots read.

    An asking report is only a claim before hydration: one filed before the Commander answered or
    HQ re-assigned the work is not the current assignment's. So at most :data:`SESSIONS_MAX` askers
    are read first; those whose snapshot proves the ask current lead the list, and the rest drop
    back to their place by work and recency. The remaining slots are then filled from that order,
    so a stale asking report never holds a slot a working or newer session should have."""
    from . import engines

    reports = picked["reports"]
    snaps = await _snapshots(picked["askers"][:SESSIONS_MAX])
    proven = [
        k
        for k, snap in snaps.items()
        if snap is not None
        and report_state(snap, None if reports is None else reports.get(engines.physical_key(k)))
        in ASKING
    ]
    taken = set(proven)
    rest = [k for k in picked["order"] if k not in taken][: SESSIONS_MAX - len(proven)]
    snaps.update(await _snapshots([k for k in rest if k not in snaps]))
    keys = proven + rest
    return keys, {k: snaps.get(k) for k in keys}


async def _snapshots(keys: list[str]) -> dict[str, dict | None]:
    from . import structured_runtime as runtime

    gate = asyncio.Semaphore(SNAPSHOTS_AT_ONCE)

    async def one(key: str) -> dict | None:
        async with gate:
            with contextlib.suppress(Exception):
                return await runtime.snapshot(key)
            return None

    got = await asyncio.gather(*(one(k) for k in keys))
    return dict(zip(keys, got, strict=True))


def project_names(snaps: dict[str, dict | None]) -> dict[str, str]:
    """``{key: project name}`` for each hydrated session in a project: its explicit assignment,
    else the project owning its folder (``projects.resolve``). One read of the project store and
    one of the session metadata, whatever the count; a session outside a project is left out.
    The name is the Commander's own text. Blocking."""
    from . import metadata, projects

    index = projects.load()
    meta = metadata.load()
    aliases = metadata.load_aliases()
    out: dict[str, str] = {}
    for key, snap in snaps.items():
        cwd = snap.get("cwd") if isinstance(snap, dict) else None
        if not isinstance(cwd, str):
            continue
        m = meta.get(metadata.resolve_in(key, meta, aliases))
        ref = projects.resolve(cwd, m.project_id if m else "", index)
        if ref.kind == "project" and not getattr(index.get(ref.id), "archived", False):
            out[key] = ref.name
    return out


async def my_work(turn, args: dict) -> tuple[dict, dict]:
    from . import engines
    from .ask_orchestrator import _item_state

    picked = await asyncio.to_thread(candidates, turn.cid)
    keys, snaps = await select(picked)
    names = await asyncio.to_thread(project_names, snaps)
    reports = picked["reports"]
    at = now()
    rows = []
    for key in keys:
        item = _item_state(None, key, snaps.get(key))
        item.pop("ref", None)
        item.pop("settled", None)
        phys = engines.physical_key(key)
        facts(item, snaps.get(key), None if reports is None else reports.get(phys, []), at)
        if key in names:
            item["project"] = names[key]
        n = picked["tasks"].get(key)
        if isinstance(n, int):
            item["task"] = f"task {n}"
        rows.append(item)
        turn.keys.add(key)
    out: dict = {"sessions": rows, "note": prompts.for_model(NOTE)}
    more = len(picked["order"]) - len(keys)
    if more:
        out["more"] = more
        out["more_note"] = MORE_NOTE
    if picked["activity"] == "unknown":
        out["activity"] = "unknown"
    return out, {"keys": keys, "count": len(rows)}


def tools(Tool, spec):
    return (
        Tool(
            "my_work",
            "read",
            spec(
                "my_work",
                "The API sessions you drive from this conversation, across all its previous "
                "turns: each one's key, task, project, state (working, idle, waiting_for_answer, "
                "unavailable), turn_age_min while working, last_turn, and its current "
                "assignment's report state. Facts only, never their words (collect reads a "
                "result). Call it to pick up work handed out before, or to check on it.",
                {},
                [],
            ),
            my_work,
        ),
    )
