"""Session-data routes (agent-sessions#265): list/search sessions + facets, project
entities (#361), the launch-folder list, rename, favorite/unfavorite (#122),
archive/unarchive, and bulk archive-older. Moved verbatim from ``main.create_app``.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import threading
import time
from collections.abc import Mapping
from functools import lru_cache
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from .. import (
    aitasks,
    archive,
    asgi_call,
    assessment,
    automations_store,
    autosort,
    engines,
    error_text,
    freeze_lock,
    fsbrowse,
    i18n,
    lineage,
    metadata,
    missions,
    native_ownership,
    needs_you_notify,
    perfstats,
    prefs,
    project_dirs,
    projects,
    ptybridge,
    resource_limits,
    review,
    rooms,
    runtime_cleanup,
    runtime_freeze,
    scanner,
    session_archive,
    session_capacity,
    session_clusters,
    session_input,
    shares,
    transcript,
    transcript_owner,
    view_text,
    webterm,
)
from ..api_errors import ApiError, api_error, from_exception, from_said, request_language
from ..error_text import said, said_with
from . import upload

# How long after the last byte from the agent we still call the session "working" (#156).
# Picked to feel responsive without flapping between every keystroke of a streaming reply.
_WORKING_WINDOW_S = 10.0

# Match the map's legacy walk of at most twenty 200-row pages (#2681).
_OVERVIEW_LIMIT = 4000
_OVERVIEW_FIELDS = {"limit", "offset", "archived", "snapshot", "overview"}

# RUNNING vs WORKING (#1085). "Working" above is "printed something in the last 10 s"; an agent that
# is thinking, or waiting on the operator, is not working but IS running. The footers counted
# `working` over the sidebar's loaded 20-row page and called it LIVE, so a host with a dozen
# agents up read "1 LIVE". Running is a live dtach master — the one fact that does not depend on
# a viewer being attached or the agent talking — probed once per TTL for the whole host rather
# than per row, since the 15 s sidebar poll and a keystroke burst would otherwise re-probe every
# socket on each request.
log = logging.getLogger("agent_sessions.routes.sessions")

_RUNNING_TTL_S = 5.0
_running_lock = threading.Lock()
_running_cache: tuple[float, frozenset[str], bool] | None = None


def _running_state() -> tuple[frozenset[str], bool]:
    """``(keys, ok)``: physical keys (``engine:native``) of every TERMINAL session whose agent
    runs right now, with the probe's READ HEALTH (#1123). Fail-soft: a runtime dir that cannot be
    listed reads as "none running", never an error.

    The list fails soft to "none running", which is right for them. A dashboard
    tile that shows "0 running" after a failed probe states something false, so it reads ``ok``
    and says it could not read instead."""
    global _running_cache
    now = time.monotonic()
    with _running_lock:
        if _running_cache is not None and now - _running_cache[0] < _RUNNING_TTL_S:
            return _running_cache[1], _running_cache[2]
    try:
        # The health-preserving enumeration (Hermes on #1138): `list_sessions` turns an unlistable
        # runtime dir into [] and an UNKNOWN socket probe into "not running", so a flag set merely
        # because it RETURNED would still read a failed probe as a healthy zero.
        found, ok = ptybridge.list_sessions_checked()
        keys = frozenset(f"{e}:{sid}" for e, sid in found)
    except Exception:  # noqa: BLE001 — see docstring
        keys, ok = frozenset(), False
    # TERMINAL sessions only. API sessions have no dtach master (#2022) and are never copied
    # into this cache: their running keys, working keys and read health are ONE snapshot
    # (`_api_activity`) that a request captures once and uses for all three, so a pass finishing
    # mid-request, or while this cache is still warm, can never pair one pass's rows with
    # another's health (Hermes 8158).
    with _running_lock:
        _running_cache = (time.monotonic(), keys, ok)
    return keys, ok


def _stamp_activity(rows: list[dict], aliases: Mapping[str, str]) -> tuple[bool, bool]:
    """Stamp ``running`` and ``working`` on ``rows`` from ONE reading (#1085, #2022), and return
    ``(running_ok, working_ok)``. The list and the one-session lookup both stamp through here, so
    a row reads the same wherever it is read (Hermes 8162).

    Running: a live dtach master, or an API session's running worker. Working: `_row`'s
    terminal-output window, or an API session's turn in flight. One API activity snapshot feeds
    the union, the working stamp and the health returned (Hermes 8158)."""
    terminal, running_ok = _running_state()
    api_running, api_working, working_ok = _api_activity()
    running = terminal | api_running
    for r in rows:
        phys = engines.physical_key(r["id"], aliases)
        r["running"] = phys in running
        if phys in api_working:
            r["working"] = True
    return running_ok, working_ok


def _api_activity() -> tuple[frozenset[str], frozenset[str], bool]:
    """API sessions' ``(running, working, complete)`` (#2022): `native_runtime.session_activity`.
    Fail-soft like the probe above: a failure is "none, and not known", never an error. Imported
    here, not at module load: the native runtime imports the upload route, which imports this
    package."""
    try:
        from .. import native_runtime

        return native_runtime.session_activity()
    except Exception:  # noqa: BLE001 — a count must not take the session list down
        log.warning("session list: API session activity could not be read", exc_info=True)
        return frozenset(), frozenset(), False


# Compose-draft (#477) bounds: keep a server-side draft sane and the sidecar small. A draft
# is unsent prompt text + already-uploaded image attachment paths — never image blobs.
_DRAFT_TEXT_MAX = 100_000
_DRAFT_ATTACH_MAX = 50

# Custom per-session tag (#551): a short label shown before the AI summary. Capped so it stays
# a tag, not a second title, and the sidecar stays small.
_TAG_MAX = 32


def _tag_facets(rows: list[dict]) -> list[dict]:
    """The tag filter's options (#2338): every distinct custom tag over ``rows``, with its count.

    Grouped case-insensitively, the way ``tag=`` matches, so ``Bug`` and ``bug`` are ONE option
    whose count is what picking it returns. The label is the group's lexicographically first
    spelling (deterministic across requests). ``key`` is the group's ``casefold()``: the value a
    client sends back as ``tag=``, so it never has to reproduce Python's case folding (``straße``
    and ``STRASSE`` share the key ``strasse``). Untagged rows are not an option."""
    groups: dict[str, dict] = {}
    for r in rows:
        raw = (r.get("tag") or "").strip()
        if not raw:
            continue
        key = raw.casefold()
        g = groups.setdefault(key, {"tag": raw, "key": key, "count": 0})
        g["count"] += 1
        if raw < g["tag"]:
            g["tag"] = raw
    return [groups[k] for k in sorted(groups)]


def _clean_draft_payload(payload: object) -> dict | None:
    """Validate + normalize a PUT /draft body into the stored shape, or None to clear (#477).

    Stricter than shape-only (Hermes): each attachment ``path`` must resolve INSIDE the
    upload namespace (``~/.agent-sessions/uploads/``) — absolute-outside paths and ``..``
    traversal are rejected, so a persisted draft can never become a path-confusion surface.
    Returns None when the draft is empty (no non-whitespace text and no attachments), which
    the caller stores to clear any existing draft.
    """
    if not isinstance(payload, dict):
        raise api_error(422, "errors.sessions.expectedObject")
    text = payload.get("text", "")
    if not isinstance(text, str):
        raise api_error(422, "errors.sessions.notString", field="text")
    if len(text) > _DRAFT_TEXT_MAX:
        raise api_error(422, "errors.sessions.draftTooLarge")
    raw = payload.get("attachments", []) or []
    if not isinstance(raw, list):
        raise api_error(422, "errors.sessions.attachmentsNotList")
    if len(raw) > _DRAFT_ATTACH_MAX:
        raise api_error(422, "errors.sessions.tooManyAttachments")
    updir = upload.uploads_dir().resolve()
    attachments: list[dict] = []
    for a in raw:
        if not isinstance(a, dict):
            raise api_error(422, "errors.sessions.attachmentNotObject")
        name, path = a.get("name", ""), a.get("path", "")
        if not isinstance(name, str) or not isinstance(path, str) or not path:
            raise api_error(422, "errors.sessions.attachmentFieldsNotStrings")
        try:
            resolved = Path(path).resolve()
        except (OSError, ValueError, RuntimeError):
            raise api_error(422, "errors.sessions.attachmentPathInvalid") from None
        if updir not in resolved.parents:
            raise api_error(422, "errors.sessions.attachmentOutsideUploads")
        attachments.append({"name": name[:200], "path": str(resolved)})
    if not text.strip() and not attachments:
        return None
    return {"text": text, "attachments": attachments, "updated_at": time.time()}


# Sentinel for the single-row lookup: "the scan does not know this id" as distinct from "found
# it, and the hard scope refuses it" (#867 review round 4). Only the first is worth re-walking
# for — a fresh scan cannot change a scope refusal, and both still answer 404 to the caller.
_NOT_FOUND = object()

# The miss re-walk is throttled (#867 review round 5). Without this, every well-formed unknown id
# forces a full provider scan, so a handful of random authenticated misses defeat the shared
# 10 s cache for everyone — availability amplification, even behind auth. One forced re-walk per
# window is enough for the case it exists for: a session created moments ago, absent from a warm
# snapshot. A second miss inside the window is answered from the snapshot that re-walk produced,
# which is already fresh.
_MISS_REWALK_MIN_INTERVAL_S = 10.0
_last_miss_rewalk = 0.0
_miss_rewalk_lock = threading.Lock()


def _note_miss_rewalk() -> None:
    """Stamp the permit AFTER the re-walk, so the window starts from fresh data.

    Called with ``_miss_rewalk_lock`` held: the lock spans the whole re-walk, which is what makes
    a follower wait for the fresh snapshot rather than answer 404 from the stale one being
    replaced. Serializing misses is the point — the work is a single shared scan.
    """
    global _last_miss_rewalk
    _last_miss_rewalk = time.monotonic()


def _hard_scope_filter(*, honour_curation: bool):
    """The HARD half of the membership scope: configured roots (#465) + ``folder_exclusions``.

    Split out from :func:`_scope_filter` because the two halves answer different questions and
    only one of them is a security boundary (#867). Archived state and folder *visibility* are
    presentation — they decide which of two lists a row belongs in, and hiding a folder from the
    picker was never meant to make its sessions unnameable. Roots/exclusions are a boundary: the
    ws resume path enforces them and calls bypassing them "a back door" (``terminal.py``).

    ``honour_curation`` is the ONE difference between the two callers, and it is deliberate:

    * ``True`` — the LIST's rule (#520). An adopted project, or an ``included``-mode allowlisted
      cwd, stays in scope even outside every root. Long-standing behaviour; unchanged here.
    * ``False`` — the TERMINAL's rule. ``routes/terminal.py`` calls ``in_scope`` with its default
      ``curated=False``, so a curated-but-outside-root session is **not resumable**. The
      single-row lookup uses this stricter form because its entire justification is "you are
      already able to open this session": where resume refuses, naming it — cwd, title, first
      message, review/recap — is not ours to do either. Matching the list here instead would let
      an authenticated caller holding a guessed or stale id read metadata for a session the
      terminal rejects, which is exactly the hole this parameter closes (#867 review round 2).

    Empty roots ⇒ the root half is off, but an excluded prefix ALWAYS drops the row — curated or
    not, roots or not. That ordering lives in ``project_dirs.in_scope``, which is why this calls
    it unconditionally rather than short-circuiting on empty roots.
    """
    mode = prefs.get_projects_mode()
    included = set(prefs.get_projects_included())
    roots = project_dirs.effective_roots()
    exclusions = prefs.get_folder_exclusions()

    def in_scope(cwd: str, project_ref: dict) -> bool:
        curated = honour_curation and (
            project_ref["kind"] == "project" or (mode == "included" and cwd in included)
        )
        # ALWAYS through the canonical predicate — no `if not roots: return True` short-circuit
        # (#867 review round 3). That shortcut looks equivalent because empty roots mean "the
        # #465 feature is off", but `project_dirs.in_scope` checks EXCLUSIONS FIRST and only then
        # falls through on empty roots. Skipping it therefore served a row under an explicitly
        # excluded prefix whenever no roots were configured — which is the common case, and an
        # exclusion is the most explicit opt-out the operator has (#520).
        return project_dirs.in_scope(cwd, roots=roots, exclusions=exclusions, curated=curated)

    return in_scope


def _scope_filter():
    """The session-list membership scope (#567) — active + #465 root-scope + visibility —
    as ONE predicate shared by ``GET /api/sessions`` (the list) and ``GET /api/projects``
    (the per-project count badge). They drifted apart in #465, which scoped the list but
    never the count, so the Settings badge counted the full unfiltered scan (live + archived,
    no roots, no exclusions, no visibility) and overstated a project by ~100×. Sharing this
    predicate is what keeps ``session_count == /api/sessions?project=… total`` from silently
    diverging again.

    Reads the per-request prefs once and returns ``keep(cwd, project_ref, *, archived,
    want_archived)`` over the minimal fields, so the count path need not build a full row.
    """
    # Visibility (#174/#335, refined by #361): folder visibility governs UNASSIGNED
    # folder-groups only. Once a session resolves to a project entity it is visible iff the
    # project is not archived — archiving the project is the hide mechanism, so a hidden
    # folder never hides an adopted project's sessions.
    mode = prefs.get_projects_mode()
    hidden = set(prefs.get_projects_hidden())
    included = set(prefs.get_projects_included())
    # Root scope (#465) + explicit-curation precedence (#520): a HARD scope. Empty roots ⇒
    # no filtering. Precedence exclusion > curation > roots: an excluded prefix always drops
    # the row; otherwise an adopted project (or, in `included` mode, an allowlisted cwd) stays
    # even outside a root. Shared with the single-row lookup, which passes
    # `honour_curation=False` to match the terminal's stricter resume boundary (#867).
    _in_scope = _hard_scope_filter(honour_curation=True)

    def _visible(cwd: str, project_ref: dict) -> bool:
        # Project-resolved rows are always visible: hiding members happens through the
        # per-session archived flag (project archive, #361 Phase 2), never by dropping live
        # rows — a row must stay reachable in exactly one of the active/archived views.
        if project_ref["kind"] == "project":
            return True
        return prefs.project_visible(cwd, mode=mode, hidden=hidden, included=included)

    def keep(cwd: str, project_ref: dict, *, archived: bool, want_archived: bool = False) -> bool:
        return (
            archived == want_archived and _in_scope(cwd, project_ref) and _visible(cwd, project_ref)
        )

    return keep


async def _fence_key(engine: str, native: str) -> str:
    """The key a session's freeze fence is taken under (#2064): its runtime's physical key, as
    `runtime_freeze.frozen` and the launchers resolve it."""
    try:
        return await runtime_cleanup.resolve_runtime_key(engine, native)
    except runtime_cleanup.UnresolvableRuntime:
        return engines.physical_key(f"{engine}:{native}")


def _reply_language(request: Request) -> str:
    """The language a response body's sentences are written in (`api_errors.request_language`):
    English for an in-process call (HQ reads it), and when the preference can't be read."""
    try:
        return request_language(request)
    except Exception:  # noqa: BLE001 — an unreadable pref reads English, never a 500
        return i18n.SOURCE


def _reserve_or_refuse(session_key: str) -> str:
    """Take the right to mutate this session's provider state, or refuse the request.

    **Fails CLOSED.** An earlier version of this boundary returned "no objection" when the
    ownership store could not be read, on the reasoning that a store being down must not take the
    session routes with it. That is right for a *presentation* read and wrong here: what is gated
    is terminating a process group and moving a transcript, and "we could not check" must never
    authorise that. A 503 is retryable; an agent killed out from under a mission is not.
    """
    try:
        return missions.reserve_session(session_key, "session-route")
    except missions.MissionError as e:
        raise from_exception(e.status, e) from None


async def _archive_reserved(prov, native, key, precondition=None) -> JSONResponse:
    # Reclaim the session's live runtime footprint BEFORE recording the archive (#523):
    # kill the dtach master + agent group, clear scrollback/VT + owner lease, unlink the
    # stale socket, release the single-writer lock. Terminate-first so a still-running
    # claude can't recreate its JSONL under projects/ between the move and the kill.
    # Best-effort — a teardown hiccup must never block the archive itself.
    # WHERE ITS RUNTIME LIVES, established first (#994 review 2, finding 1). The teardown below
    # stays best-effort; not being able to name its target does not, because archiving past it
    # records a session archived while its late-bound agent keeps running.
    #
    # ARCHIVE DOES WHAT STOP DOES — EVERYTHING (#2064). `runtime_freeze.frozen` holds the
    # session's freeze fence exclusively, so no launch can interleave, stops every process the
    # session owns (Stop everything for an API session, the tree + scope teardown for a
    # terminal, cancelled-and-settled turns for a chat agent) and CONFIRMS it, or refuses
    # before anything is recorded: a session reported archived has no runtime.
    try:
        async with runtime_freeze.frozen(prov, native, precondition=precondition):
            # Background-agent guard (#631): with our own master now gone, a live process
            # STILL holding this transcript is a Claude background agent (a ``claude daemon``
            # fork) we don't manage. ``prov.archive`` would ``shutil.move`` its open JSONL out
            # from under it, so the file diverges between the live + archive trees — refuse
            # instead. Claude-only: background agents are a Claude concept.
            if transcript_owner.owned_elsewhere(prov, native):
                raise api_error(409, "errors.sessions.backgroundAgent")
            # Its public links end with it, or it is not archived (#1404): `archiving` revokes
            # them under the session's lock before the move and refuses when it cannot.
            async with shares.archiving(key):
                prov.archive(native)
    except runtime_freeze.FreezeFailed as e:
        raise from_said(
            503,
            said_with(
                f"could not confirm the session stopped: {e.reason} — nothing was archived",
                "errorsSessions.archive.notConfirmed",
                "reason",
                error_text.reason(e),
            ),
        ) from None
    except shares.SharesUnavailable as e:
        raise from_said(
            503,
            said_with(
                f"{e} — not archived",
                "errorsSessions.archive.linksNotEnded",
                "reason",
                error_text.of(e),
            ),
        ) from None
    except archive.ArchiveError as e:
        raise from_exception(404, e) from None
    except NotImplementedError:
        raise api_error(400, "errors.sessions.archiveUnsupported", engine=prov.engine_id) from None
    engines.invalidate_scan_cache()  # Claude moved the JSONL → next list must re-walk (#561)
    # An archived session no longer needs anyone: retract its notification now (#1086 P4).
    needs_you_notify.poke()
    # A bot whose session is archived leaves its room (#2527). Best-effort: the archive stands,
    # and a turn into an archived session is refused by the session itself.
    try:
        await asyncio.to_thread(rooms.session_archived, key)
    except Exception:  # noqa: BLE001
        log.warning("archive %s: its room membership was not ended", key, exc_info=True)
    return JSONResponse({"id": key, "archived": True})


async def archive_key(key: str, *, precondition=None) -> tuple[bool, str | None]:
    """Archive session ``key`` exactly as its archive route does, for a server-side caller
    (#2141: a handoff into an API session archives its source once the brief is accepted).
    Never raises for a refusal: ``(False, why)`` leaves the session active, as the route's
    refusal does."""
    try:
        prov, native = engines.parse_key(key)
    except engines.EngineError:
        return False, "unknown session"
    key = f"{prov.engine_id}:{native}"
    try:
        reservation = _reserve_or_refuse(key)
    except HTTPException as e:
        return False, str(e.detail)
    try:
        async with missions.holding(key, reservation):
            await _archive_reserved(prov, native, key, precondition)
        return True, None
    except HTTPException as e:
        return False, str(e.detail)
    finally:
        missions.release_session(key, reservation)


#: Subagents one archive-with-subagents request may name (#2325).
ARCHIVE_SUBAGENTS_MAX = 200


async def _archive_one(key: str) -> dict:
    """One key through the archive route's own path; a per-key result, never a raise."""
    try:
        prov, native = engines.parse_key(key)
    except engines.EngineError:
        return {"id": key, "result": "skipped", "reason": "unknown session"}
    key = f"{prov.engine_id}:{native}"
    try:
        reservation = _reserve_or_refuse(key)
    except HTTPException as e:  # a mission holds it: its owner decides, not this request
        return {"id": key, "result": "skipped", "reason": str(e.detail)}
    try:
        async with missions.holding(key, reservation):
            await _archive_reserved(prov, native, key)
        return {"id": key, "result": "archived", "reason": None}
    except HTTPException as e:
        return {"id": key, "result": "failed", "reason": str(e.detail)}
    finally:
        missions.release_session(key, reservation)


#: Up to this many related sessions are read one by one (#2821); a larger family is read from
#: the coordinated snapshot in one pass instead, so a session with a long subagent tail cannot turn
#: one open into hundreds of single-key reads.
_LISTED_ROWS_LOOKUP_MAX = 24


def _listed_rows(keys: set[str]) -> list:
    """The listing's rows for exactly ``keys`` (logical ``engine:native`` keys), without a walk of
    every store when the set is small (#2821): each is read through `engines.lookup_listed`, the
    same membership and ownership filter as the listing. Blocking."""
    if not keys:
        return []
    if len(keys) > _LISTED_ROWS_LOOKUP_MAX:
        return [s for s in engines.scan_all_cached() if engines.session_key(s) in keys]
    out = []
    for key in sorted(keys):
        engine_id, _, native = key.partition(":")
        s = engines.lookup_listed(engine_id, native)
        if s is not None and engines.session_key(s) == key:
            out.append(s)
    return out


def _descendant_keys(key: str) -> set[str]:
    links = lineage.links_snapshot() or {}
    kids: dict[str, list[str]] = {}
    for child, link in links.items():
        kids.setdefault(link["parent"], []).append(child)
    out: set[str] = set()
    stack = list(kids.get(key, []))
    while stack:
        k = stack.pop()
        if k in out or k == key:
            continue
        out.add(k)
        stack.extend(kids.get(k, []))
    return out


async def archive_with_subagents(key: str, subagents: list[str]) -> list[dict]:
    """Archive ``key``, then each of ``subagents`` (#2325).

    ``subagents`` is the list the client FROZE when the operator opened the prompt. Each is
    re-validated here as still a descendant of ``key`` in the lineage ledger, and each runs
    through the same per-session path as the archive route (mission reservation, runtime freeze
    and cleanup, transcript ownership, shares). A recorded link never authorizes a termination
    by itself. The main session goes first; when it is refused nothing else is attempted.
    Results are per key, in request order, and a failure is reported, never retried."""
    first = await _archive_one(key)
    results = [first]
    if first["result"] != "archived":
        results.extend(
            {"id": k, "result": "skipped", "reason": "the main session was not archived"}
            for k in subagents
        )
        return results
    still = await asyncio.to_thread(_descendant_keys, first["id"])
    for k in subagents:
        if k not in still:
            results.append({"id": k, "result": "skipped", "reason": "no longer a subagent"})
            continue
        results.append(await _archive_one(k))
    engines.invalidate_scan_cache()
    return results


def project_members(pid: str, index: dict) -> list[tuple[object, str, metadata.SessionMeta]]:
    """THE membership a project archive / unarchive acts on: every session the resolver places in
    ``pid`` — explicitly assigned or folder-resolved — over a FRESH, unscoped walk. Shared with HQ's
    card preview (#1559), so the card counts and binds exactly what the route will walk. Blocking.

    FRESH means a walk that started after this call (#2821): the coordinated `scan_all_since`, the
    same unfiltered rows `scan_all()` gave, shared with any caller asking at the same moment, never
    the sidebar's TTL snapshot — membership read for an archive must not predate the request."""
    meta_index = metadata.load()
    aliases = metadata.load_aliases()
    out = []
    for s in engines.scan_all_since(time.monotonic(), discoverable=False):
        key = engines.session_key(s)
        phys = engines.physical_key(key, aliases)
        m = meta_index.get(key) or meta_index.get(phys) or metadata.SessionMeta()
        ref = projects.resolve(s.cwd, m.project_id, index, alias=m.project_alias)
        if ref.kind == "project" and ref.id == pid:
            out.append((s, key, m))
    return out


#: The digest's range: a fact is a str, int or bool, and a hex string would read as
#: credential-shaped (#1559 review), so a set's identity is a bounded int.
MEMBERS_DIGEST_RANGE = 10**12
#: A bulk archive refused because its members are not the set the caller bound (#2396).
MEMBERS_CHANGED = "members_changed"


def members_digest(keys) -> int:
    """The identity of a set of session keys, as HQ's card binds it (#1559) and as the bulk
    archive routes check it against their own enumeration (`expect_members`, #2396). A JSON array,
    not a joined string, so no key's characters can blur two members into one."""
    h = hashlib.sha256(json.dumps(sorted(keys), ensure_ascii=False).encode()).hexdigest()
    return int(h, 16) % MEMBERS_DIGEST_RANGE


def expect_members_of(payload: object) -> int | None:
    """The optional ``expect_members`` of a bulk archive request: an int digest, or None when
    absent. Anything else is a 422 (a bool is an int in Python and is refused)."""
    if not isinstance(payload, dict) or payload.get("expect_members") is None:
        return None
    v = payload["expect_members"]
    if not isinstance(v, int) or isinstance(v, bool) or not 0 <= v < MEMBERS_DIGEST_RANGE:
        raise api_error(422, "errors.sessions.expectMembersInvalid")
    return v


def members_changed() -> ApiError:
    """The refusal when a bulk archive's own enumeration is not the bound set: nothing ran."""
    return api_error(
        409,
        "errors.sessions.membersChanged",
        extra={"reason": MEMBERS_CHANGED},
    )


def archive_older_candidates(cutoff: float) -> list:
    """The sessions archive-older sweeps: active ones last active before ``cutoff``, over a FRESH
    unfiltered walk (one that started after this call, coordinated, #2821). Shared with HQ's card
    preview (#1559). Blocking."""
    rows = engines.scan_all_since(time.monotonic(), discoverable=False)
    return [s for s in rows if not s.archived and (s.last_mtime or 0) < cutoff]


def _memory_pressures() -> dict[str, dict]:
    """API sessions' memory warnings (#1643). Imported here, not at module load: the native
    runtime imports the upload route, which imports this package."""
    from .. import native_runtime

    return native_runtime.memory_pressures()


def _agent_notes() -> dict[str, dict]:
    """``physical key -> {state, summary, at}`` of each session's newest progress/done HQ report
    (#1882). Agent text, guarded when filed; the row frames it as "agent says". Fail-soft."""
    from .. import agent_reports

    return {
        phys: {"state": rep["state"], "summary": rep["summary"], "at": float(rep["at"])}
        for phys, rep in agent_reports.latest_notes().items()
    }


#: At most this many raw ``project`` / ``cluster`` values per request (#2438), counted as SENT,
#: before de-duplication, so a duplicate-heavy query cannot dodge the bound.
MAX_SCOPE_VALUES = 50


def _scope_values(value: str | list[str] | None) -> list[str]:
    """The distinct non-empty values of a repeatable ``project`` / ``cluster`` param, in order. A
    bare string (an internal caller, or a pre-#2438 one) is one value."""
    if value is None:
        return []
    items = [value] if isinstance(value, str) else value
    return list(dict.fromkeys(v.strip() for v in items if isinstance(v, str) and v.strip()))


def _check_scope_values(project: list[str] | None, cluster: list[str] | None) -> None:
    """Refuse what the project/cluster field cannot mean (#2438): more than
    :data:`MAX_SCOPE_VALUES` raw values of either, or ``cluster=none`` mixed with cluster ids or
    with more than one project (``none`` is today's single "not clustered" choice)."""
    if len(project or []) > MAX_SCOPE_VALUES or len(cluster or []) > MAX_SCOPE_VALUES:
        raise api_error(422, "errors.sessions.tooManyScopeValues", max=MAX_SCOPE_VALUES)
    clusters = _scope_values(cluster)
    if "none" in clusters and (len(clusters) > 1 or len(_scope_values(project)) > 1):
        raise api_error(422, "errors.sessions.clusterNoneSingle")


def _cluster_id(row: dict) -> str | None:
    ref = row.get("cluster")
    return ref["id"] if ref is not None else None


def _project_matches(row: dict, wanted: set[str]) -> bool:
    """Whether ``row`` is in any project of ``wanted`` (#361/#445/#2438): the resolved entity id,
    the synthetic Default id (= every unadopted ``kind=="folder"`` row), or — for back-compat —
    the bare cwd (old links/state still filter by a launch folder even though it now resolves into
    a project or Default)."""
    if not wanted:
        return False
    ref = row["project"]
    if projects.DEFAULT_PROJECT_ID in wanted and ref["kind"] == "folder":
        return True
    others = wanted - {projects.DEFAULT_PROJECT_ID}
    return ref["id"] in others or row["cwd"] in others


def register(app: FastAPI, *, logged_in, csrf_guard, registry=None) -> None:
    def _row(
        s,
        m: metadata.SessionMeta,
        project_index: dict[str, projects.Project],
        requested_model: str,
        *,
        use_ai_title: bool,
        aliases: Mapping[str, str] | None = None,
        project: dict | None = None,
    ) -> dict:
        """``aliases``: the request's alias map, loaded once (#1561), else read here. ``project``:
        the row's already-resolved project ref, when the caller resolved it to decide scope."""
        key = engines.session_key(s)
        # #156 working signal: last byte we observed flowing into the shared ring.
        # Slice 2 (#183): the server-owned SessionStream writes under the PHYSICAL
        # key (opencode placeholder for a reconciled new-session). The row id stays
        # the LOGICAL key (real ``ses_…``) so the URL/sidebar are unchanged — but
        # the lookup must resolve through the alias map first, or a headless
        # reconciled-opencode row would always report idle.
        phys_key = engines.physical_key(key, aliases)
        last_out = webterm.get_last_output_at(phys_key)
        return {
            "id": key,
            "engine": s.engine,
            "uuid": s.uuid,
            "short_uuid": s.short_uuid,
            "cwd": s.cwd,
            # Structured project ref (#361): what the session BELONGS to, resolved by
            # THE shared resolver (explicit project_id → adopted-folder match → the
            # implicit folder group). `cwd` above stays the launch location. Breaking
            # change from the old `project_alias or cwd` string — the SPA (the only
            # consumer) moves in the same PR; with zero entities every ref is a folder
            # ref whose id == cwd, so behaviour is unchanged.
            "project": project
            if project is not None
            else projects.resolve(
                s.cwd, m.project_id, project_index, alias=m.project_alias
            ).as_dict(),
            # Last-activity time (#525): the newest conversation-record timestamp, NOT the raw JSONL
            # mtime — a bare resume no longer bumps it. Drives the default "Update" order + relTime.
            "last_mtime": s.last_mtime,
            # Derived per-engine creation time (#506) — the sort key when the user picks the
            # "Creation date" list order. Update order stays on `last_mtime` above.
            "created_at": s.created_at,
            "last_output_at": last_out,
            "working": (last_out is not None) and (time.time() - last_out < _WORKING_WINDOW_S),
            # Raw first message stays on the row for search + diagnostics ONLY — never a
            # display fallback (#284). `q` matches it directly (see `_keep`), so a session
            # whose meaningless first line normalizes `title` to "" is still searchable by
            # its original first message.
            "first_user_message": s.first_user_message,
            # Display precedence (#356, fixes #284): user title → ai_title → MEANINGFUL
            # first message (a stray "a" / "." normalizes to "") — via THE shared helper,
            # so every row consumer agrees on one value. The AI title is skipped when the operator
            # keeps session titles (#1510).
            "title": metadata.display_title(m, s.first_user_message, use_ai_title=use_ai_title),
            "sticky": m.sticky,
            # Custom per-session tag (#551): a short user label rendered before the AI summary
            # on the row's second line. "" when unset (the row renders exactly as before).
            "tag": m.tag,
            # AI review surface (#356): summary line, advisory badge + reason, stale-age
            # source (reviewed_at), and the per-session opt-out for the row menu.
            "ai_summary": m.ai_summary,
            "ai_title": m.ai_title,
            "intervention_required": m.intervention_required,
            "intervention_reason": m.intervention_reason,
            "reviewed_at": m.reviewed_at,
            "review_excluded": m.review_excluded,
            # Pulse orchestrator opt-out (#726) — managed-by-default, so this is False
            # for every session until the operator turns agency off for one. Drives the
            # sidebar row menu and the "not managed" state.
            "orchestrator_excluded": m.orchestrator_excluded,
            # Chronological "what happened" recap (#481) for the session-brief modal —
            # generated by the review pass over the whole transcript, shown on demand. "" until
            # the first review produces one (the modal shows a "no recap yet" state).
            "ai_recap": m.ai_recap,
            # Cheap "has an unsent compose draft" flag (#477) → the blue status-dot. The
            # full draft body is fetched per-session via GET /api/sessions/{id}/draft so
            # the list payload stays lean.
            "has_draft": metadata.has_draft(m),
            # Effective archive state: the sidecar override wins when set (lets a
            # natively-archived opencode/codex row be unarchived), else the engine's
            # native state (claude's JSONL tree / opencode.db time_archived).
            "archived": m.archived if m.archived is not None else s.archived,
            # Per-session color override (#571): the RAW ``m.color`` is what the picker
            # reads (so a PATCH ``""`` → row.color = ``""`` round-trips). Rendering
            # surfaces consume ``resolveSessionColor(row)`` on the SPA side, which falls
            # through to the project color and engine accent when this is ``""``.
            "color": m.color,
            # Cross-engine handoff provenance (#597): engine-qualified ids, "" when unset.
            # Written by handoff.py only after the spawn's aliveness gate; the backlink is
            # normalized to the REAL id at write time (reconcile hook), so rows never need
            # alias resolution here. A stale half (peer archived/deleted) is tolerated —
            # it's a display string, nothing dereferences it blindly.
            "handoff_from": m.handoff_from,
            "handoff_to": m.handoff_to,
            # The model the launch ASKED for (#1189), canonical; null = default or never recorded.
            # A request, not evidence — the pane's lookup adds `model_effective` for that.
            # Read through `metadata.requested_model_in` by the caller, never off `m`: `m` is ONE
            # entry, and after a late-id adoption + rename the request lives on the other one.
            # The `default` marker (an explicit default resume, #1189) is "no flag": null here.
            "model_requested": requested_model or None,
            # What the engine's OWN transcript says it ran (#1189). Every row carries the key so the
            # list and the lookup keep ONE shape; `null` means "not read / unknown". The list never
            # reads it (a transcript tail per row would make the list a walk); the one-session
            # lookup fills it in `_lookup_row`.
            "model_effective": None,
            # An API session's model and reasoning level (#1511), on every row like the above and
            # filled only by the one-session lookup: the client's REPORT of what it runs (an
            # "agent default" session's actual model), and the requested and reported level.
            # Null for terminal sessions, whose levels nothing reports.
            "model_configured": None,
            "effort_requested": None,
            "effort_configured": None,
            # The structured assessment (#1020), projected with its per-source freshness. Like
            # `model_effective`, every row carries the key and only the one-session lookup fills
            # it (`_lookup_row`): the list stays lean, `null` there means "not read here".
            "assessment": None,
            # An API session's memory warning (#1643): its live generation near its memory limit.
            # Stamped after scoping (`memory_pressures`, one cached pass); null = none or unknown.
            "memory_pressure": None,
            # The agent's latest progress/done report (#1882), stamped after scoping.
            "agent_report": None,
        }

    def _membership_index() -> dict[str, dict] | None:
        """Which mission holds each session (#948), or ``None`` when the store could not be read.

        ``None`` is not "no memberships". Rows then carry NO ``mission`` key at all, which the
        client reads as unknown and offers no adopt/open control for — the same tri-state
        ``/api/pulse`` stamps on its cards. A missions-store failure must never take the session
        list down with it, so this is fail-soft where the reservation paths are fail-closed: it
        only decides what is displayed, never what may be mutated.
        """
        try:
            return missions.active_membership_rows()
        except Exception:
            return None

    def _stamp_origin(rows: list[dict], aliases: Mapping[str, str]) -> set[str] | None:
        """Stamp each row's ``origin`` (#2437): ``automation`` when an automation LAUNCHED it
        (`automations_store.launched_among`, keyed by the row id or its physical key, so a
        reconciled placeholder still matches), else ``operator``; ``None`` on every row when the
        store could not be read. ONE store read per request, over these rows' keys only. Returns
        the launched set, or ``None`` when unknown."""
        phys = {r["id"]: engines.physical_key(r["id"], aliases) for r in rows}
        launched = automations_store.launched_among({*phys, *phys.values()})
        for r in rows:
            if launched is None:
                r["origin"] = None
            elif r["id"] in launched or phys[r["id"]] in launched:
                r["origin"] = "automation"
            else:
                r["origin"] = "operator"
        return launched

    def _stamp_mission(
        row: dict, index: dict[str, dict] | None, aliases: Mapping[str, str]
    ) -> None:
        """``row["mission"]``: the holding mission's ``{id, title, state}``, or ``None``.

        Left ABSENT when the store could not be read. A membership may be recorded under the
        logical key or the physical one (an opencode placeholder), so both are consulted."""
        if index is None:
            return
        key = row["id"]
        row["mission"] = index.get(key) or index.get(engines.physical_key(key, aliases))

    def _driver_records() -> dict[str, dict] | None:
        """Who drives each API session (#2398): the driver store in ONE read per request, or
        ``None`` when it could not be read (rows then carry no ``driver``: unknown)."""
        from .. import session_driver

        try:
            return session_driver.records()
        except Exception:  # noqa: BLE001 — display only, fail-soft like the mission index
            return None

    def _stamp_driver(row: dict, recs: dict[str, dict] | None) -> None:
        """``row["driver"]`` (#2398): ``{who: hq | commander | mission, task_label?, cid?}``,
        after the mission stamp it is derived from (a held session is the mission's)."""
        from .. import session_driver

        if recs is None:
            return
        row["driver"] = session_driver.row_fact(
            recs.get(row["id"]), bool(row.get("mission")), bool(row.get("room_held"))
        )

    def _stamp_rooms(rows: list[dict], aliases: Mapping[str, str]) -> bool:
        """The room facts of each row (#2527), from ONE read of the room store: ``row["room"]``
        (``{id, title, nickname}`` when the session is a bot in an open room, else ``None``) and
        ``row["specialist"]`` (``{id, title}``, the specialist that bot was added as).
        ``row["room_held"]`` says the room owns the session, which it also does while archived
        (`rooms.bot_room`): the driver stamp reads it. An unreadable store stamps none of the
        three (unknown, never "in no room") and returns ``False``.
        ``row["runtime"]`` is the agent's own (`api`, `pty`, …), asked of its manifest."""
        from .. import rooms

        for r in rows:
            m = engines.manifest_of(r["engine"])
            r["runtime"] = m.runtime if m is not None else None
        try:
            bots = rooms.bot_rooms()
        except Exception:  # noqa: BLE001 — display + filter only; unknown is said, not guessed
            log.debug("rooms.bot_rooms failed", exc_info=True)
            return False
        for r in rows:
            bot = bots.get(r["id"]) or bots.get(engines.physical_key(r["id"], aliases))
            r["room_held"] = bot is not None
            if bot and bot["archived"]:
                bot = None  # shown and filtered as "in no room"; still the room's to drive
            spec = bot["specialist"] if bot else None
            r["room"] = (
                {"id": bot["id"], "title": bot["title"], "nickname": bot["nickname"]}
                if bot
                else None
            )
            r["specialist"] = (
                {"id": spec["id"], "title": spec.get("title") or spec["id"]} if spec else None
            )
        return True

    def _cluster_doc() -> dict | None | bool:
        """The cluster store for this request (#1997): the document, ``None`` when it could not be
        read, or ``False`` when session clusters are turned off. Read ONCE per request, like the
        mission index, and fail-soft for the same reason: it decides what is displayed only."""
        if not prefs.get_clusters()["enabled"]:
            return False
        try:
            return session_clusters.read_checked()
        except session_clusters.ClustersUnreadable:
            return None

    def _stamp_cluster(row: dict, doc: dict | None | bool, aliases: Mapping[str, str]) -> None:
        """``row["cluster"]``: the topic cluster's ``{id, title, kept}``, or ``None``.

        Left ABSENT when the answer is unknown: the cluster store could not be read, or the
        mission stamp is absent (a mission-held session has no cluster, so without the missions
        store "no mission" cannot be told from "unknown"). ``None`` when clusters are off."""
        if doc is False:
            row["cluster"] = None
            return
        if doc is None or "mission" not in row:
            return
        key = row["id"]
        cid = session_clusters.effective_cluster(
            doc,
            (key, engines.physical_key(key, aliases)),
            session_clusters.project_id_of(row["project"]),
            mission=row["mission"] is not None,
        )
        row["cluster"] = session_clusters.cluster_ref(doc, cid) if cid is not None else None

    def _dashboard_sync(live_limit: int, recent_limit: int) -> dict:
        """The BattleLab dashboard's session reads (#1123), from ONE scoped row set.

        Three read contracts, each pinned by a test:

        1. **Unknown survives.** A failed runtime probe is ``live.health == "unavailable"`` with no
           counts, never "0 running".
        2. **A count equals its destination.** Every count is over :func:`_scoped_rows` — the rows
           the session list shows — so ``live.total`` is exactly ``/api/sessions?running=live``'s
           ``total`` and ``live.working`` is ``?running=working``'s. Visibility is never relaxed
           to make a number bigger.
        3. **Latest N is by last activity.** The recent list is sorted by last activity (ties by
           key) BEFORE it is limited; review-excluded sessions are omitted, as on every review
           surface. Its ``band`` is Pulse's classification (`pulse._classify` semantics).
        """
        from .. import orchestrator, pulse

        rows, _memberships, _pinned, _aliases, running_ok, working_ok, *_ = _scoped_rows(
            archived=False
        )
        now = time.time()

        def _project(r: dict) -> dict:
            p = r.get("project") or {}
            return {"id": str(p.get("id") or ""), "name": str(p.get("name") or "")}

        def _latest(rs: list[dict]) -> list[dict]:
            return sorted(rs, key=lambda r: (-float(r.get("last_mtime") or 0), r["id"]))

        if running_ok:
            # Working first, then by last activity: the default limit is the dashboard's
            # "Working now" preview (#2022); the rest come from the `?running=` drill-downs.
            live_rows = sorted(
                (r for r in rows if r["running"]),
                key=lambda r: (not r["working"], -float(r.get("last_mtime") or 0), r["id"]),
            )
            by_engine: dict[str, dict[str, int]] = {}
            for r in live_rows:
                e = by_engine.setdefault(r["engine"], {"live": 0, "working": 0})
                e["live"] += 1
                e["working"] += 1 if r["working"] else 0
            live: dict = {
                "health": "ok",
                # "partial": an API session's journal could not be read, so `working` (and what
                # is idle) may be short. The rows that could be read are still listed (#2022).
                "working_health": "ok" if working_ok else "partial",
                "total": len(live_rows),
                "working": sum(1 for r in live_rows if r["working"]),
                "by_engine": dict(sorted(by_engine.items())),
                "rows": [
                    {
                        "id": r["id"],
                        "title": r["title"],
                        "engine": r["engine"],
                        "project": _project(r),
                        "working": bool(r["working"]),
                        "last_activity": r["last_mtime"],
                        "state_line": orchestrator._clamp(
                            orchestrator._state_line(r.get("ai_recap") or ""),
                            orchestrator.STATE_LINE_MAX,
                        ),
                    }
                    for r in live_rows[:live_limit]
                ],
            }
        else:
            live = {"health": "unavailable"}

        def _band(r: dict) -> str:
            if r.get("intervention_required"):
                return "needs_you"
            if r["running"]:
                return "in_flight"
            if now - float(r.get("last_mtime") or 0) <= pulse.RECENT_ACTIVE_S:
                return "recently_active"
            return "idle"

        reviewable = _latest([r for r in rows if not r.get("review_excluded")])
        recent = {
            "total": len(reviewable),
            "rows": [
                {
                    "id": r["id"],
                    "title": r["title"],
                    "engine": r["engine"],
                    "project": _project(r),
                    "band": _band(r),
                    "running": bool(r["running"]) if running_ok else None,
                    "last_activity": r["last_mtime"],
                }
                for r in reviewable[:recent_limit]
            ],
        }
        return {"live": live, "recent": recent}

    @app.get("/api/dashboard/sessions")
    async def dashboard_sessions(
        _: str = Depends(logged_in),
        live_limit: int = Query(5, ge=1, le=50),
        recent_limit: int = Query(6, ge=1, le=50),
    ) -> JSONResponse:
        """The dashboard's live and recent sessions (#1123) — see :func:`_dashboard_sync`.
        Read-only, bounded, scoped like the list, off the event loop (#678)."""
        return JSONResponse(await asyncio.to_thread(_dashboard_sync, live_limit, recent_limit))

    def _session_capacity_sync() -> dict:
        """The limit, the count and every running session the operator can see (#1819).

        Least recently active first: the likeliest to archive. A socket that didn't answer, or a
        session outside the list's scope, counts as running and has no row: `others` says how many.
        """
        limit = resource_limits.settings()
        out = {
            "limit": limit["values"]["max_sessions"],
            "recommended": limit["recommended"]["max_sessions"],
            "source": limit["sources"]["max_sessions"],
        }
        try:
            keys, unknown = session_capacity.running()
        except OSError:
            log.warning("session limit: the running sessions could not be read", exc_info=True)
            return out | {"readable": False, "running": None, "others": 0, "sessions": []}
        scoped, _memberships, _pinned, aliases, *_ = _scoped_rows(archived=False)
        stems = {session_capacity.stem(k) for k in keys}
        rows = sorted(
            (
                r
                for r in scoped
                if session_capacity.stem(engines.physical_key(r["id"], aliases)) in stems
            ),
            key=lambda r: r["last_mtime"],
        )
        running = len(keys) + unknown
        return out | {
            "readable": True,
            "running": running,
            "others": max(0, running - len(rows)),
            "sessions": [
                {
                    "id": r["id"],
                    "title": r["title"],
                    "engine": r["engine"],
                    "project": r["project"].get("name") or r["project"].get("label") or r["cwd"],
                    "last_mtime": r["last_mtime"],
                    "working": bool(r.get("working")),
                    "mission": r.get("mission"),
                }
                for r in rows
            ],
        }

    # Before `/api/sessions/{sid}`, which would otherwise take "capacity" for a session id.
    @app.get("/api/sessions/capacity")
    async def session_capacity_route(_user: str = Depends(logged_in)) -> JSONResponse:
        return JSONResponse(await asyncio.to_thread(_session_capacity_sync))

    @app.get("/api/sessions")
    async def list_sessions(
        request: Request,
        _: str = Depends(logged_in),
        limit: int = Query(20, ge=1, le=200),
        offset: int = Query(0, ge=0),
        archived: bool = Query(False),
        q: str | None = Query(None),
        # Repeatable (#2438): several projects and clusters, OR-ed — see `_scope_values`.
        project: list[str] | None = Query(None),  # noqa: B008 — a repeatable query param
        engine: str | None = Query(None),
        mission: str | None = Query(None),
        cluster: list[str] | None = Query(None),  # noqa: B008 — a repeatable query param
        tag: str | None = Query(None),
        snapshot: str | None = Query(None),
        running: str | None = Query(None, pattern="^(live|working)$"),
        candidates: bool = Query(False),
        origin: str | None = Query(None, pattern="^(operator|automation)$"),
        room: str | None = Query(None, max_length=64),
        specialist: str | None = Query(None, max_length=128),
        runtime: str | None = Query(None, pattern="^(api|pty)$"),
        overview: bool = Query(False),
    ) -> JSONResponse:
        _check_scope_values(project, cluster)
        # The map still requests a valid legacy first page so an older server can ignore
        # the flag. Only this fixed, unfiltered request gets the larger window. Reject
        # extra or repeated parameters, including filters added in the future.
        if overview and (
            limit != 200
            or offset != 0
            or archived
            or snapshot != "new"
            or set(request.query_params) != _OVERVIEW_FIELDS
            or len(request.query_params.multi_items()) != len(_OVERVIEW_FIELDS)
        ):
            raise api_error(422, "errors.sessions.overviewUnfiltered")

        # Flat, paginated, newest-first. Favorited (sticky) rows are a GLOBAL pin (#520): the sort
        # runs over the whole filtered set before the window is sliced, so a favorite floats to the
        # top of the first page regardless of its recency / which page it would otherwise land on.
        #
        # The whole pipeline — the (cached) disk scan, the row build, facets, filter + sort — is
        # blocking disk/CPU work, so it runs in a worker thread (#561 Phase 2): a search keystroke
        # burst no longer serializes on the event loop or stalls the terminal WebSocket. The scan
        # itself is memoised for a short TTL (#561 Phase 3) so the burst collapses to one real walk.
        def _build() -> JSONResponse:
            page = _list_sessions_sync(
                limit=_OVERVIEW_LIMIT if overview else limit,
                offset=offset,
                archived=archived,
                q=q,
                project=project,
                engine=engine,
                mission=mission,
                cluster=cluster,
                tag=tag,
                snapshot=None if overview else snapshot,  # no later pages to pin
                running=running,
                candidates=candidates,
                origin=origin,
                room=room,
                specialist=specialist,
                runtime=runtime,
            )
            if overview:
                page["overview_partial"] = page["next_offset"] is not None
                page["next_offset"] = None
            # Encoding up to 4,000 full rows also belongs off the event loop.
            return JSONResponse(page)

        # #652 measurement probe: time the whole request-serving pipeline (cached scan +
        # metadata load + row build + facets + filter/sort). This is the number L1/L2/L3
        # move; the `timed` block brackets the awaited worker-thread run.
        with perfstats.timed("api_sessions_ms"):
            return await asyncio.to_thread(_build)

    def _scoped_rows(
        *, archived: bool, snapshot: str | None = None
    ) -> tuple[
        list[dict],
        dict[str, dict] | None,
        dict[str, str],
        Mapping[str, str],
        bool,
        bool,
        dict | None | bool,
        dict[str, projects.Project],
    ]:
        """The list's rows AFTER its scope (#567), with the mission and running stamps — the one
        set every count that links to the session list is computed over (#1123: a dashboard
        count equals its destination). Returns ``(rows, memberships, pinned, aliases,
        running_ok, working_ok, clusters_doc, project_index)``. The project facets reuse the same
        index as membership. A failed runtime probe sets ``running_ok`` to False. Every row then
        reads as not running and counts must report the failed read. ``clusters_doc`` is
        :func:`_cluster_doc`'s answer for this request. Blocking."""
        meta_index = metadata.load()
        use_ai_title = prefs.renames_sessions()
        # opencode new-session alias (#127): the live row is the real ``ses_…`` from
        # scan_all (the placeholder never appears here — it isn't in opencode.db), so
        # there is no ghost row to drop. But metadata set while the session was still on
        # its placeholder (title/sticky/archive before reconcile) is keyed by the
        # placeholder; resolve each scanned id to its physical key so that metadata
        # follows the real row — one row, with its sidecar intact, no duplicate.
        # Rebuild the inverse on every request, even for a pinned discovery walk (#2747).
        aliases = engines.alias_snapshot(metadata.load_aliases())
        empty = metadata.SessionMeta()

        def _meta_for(s) -> metadata.SessionMeta:
            key = engines.session_key(s)
            return (
                meta_index.get(key) or meta_index.get(engines.physical_key(key, aliases)) or empty
            )

        # Short-TTL scan snapshot (#561 Phase 3): a keystroke burst + the 15 s poll + pagination
        # reuse one disk walk instead of re-reading 900+ JSONLs each time. Only the walk is cached;
        # rows below are built from fresh metadata / webterm state, so live signals stay fresh.
        #
        # A paging sequence may pin its walk instead (#1007 Phase 3): `snapshot` is `new` on its
        # first page and the returned token after that, so an invalidation between pages cannot
        # force a second cold walk. The pin replaces ONLY this line. Everything below — metadata,
        # projects, `_scope_filter()`, mission stamps, filters, sort — still runs on every request,
        # which is what keeps the pin a performance cache and never an authorization one (#991).
        # No `snapshot` (ordinary sidebar pages) → the unchanged path, and no token in the response.
        pinned: dict[str, str] = {}
        if snapshot is None:
            walk = engines.scan_all_cached()
        else:
            walk, pinned["snapshot"] = engines.scan_all_pinned(snapshot)
        # The migration and membership checks use the same read-only metadata.
        sessions = [(s, _meta_for(s)) for s in walk]
        # One-shot legacy migration (#361): per-session `project_alias` renames become
        # project entities adopting that cwd. Idempotence is a flag inside the store
        # (checked under its lock), so this is a cheap read once it has run.
        projects.ensure_alias_migration(
            [
                (engines.session_key(s), s.cwd, m.project_alias)
                for s, m in sessions
                if m.project_alias
            ]
        )
        project_index = projects.load()

        # Many sessions share one launch folder. Reuse the frozen Ref for identical
        # arguments within this request only. Membership is still checked for every row.
        @lru_cache(maxsize=_OVERVIEW_LIMIT)
        def _project(cwd: str, project_id: str, alias: str) -> projects.Ref:
            return projects.resolve(cwd, project_id, project_index, alias=alias)

        # Membership scope (#567): active + #465 root-scope + visibility, via THE shared
        # predicate the per-project count badge (`/api/projects`) also uses — so the badge
        # can never again overstate what the list shows. Stripped server-side BEFORE
        # pagination + facets, so totals/next_offset/facets all describe the visible set.
        #
        # Membership is decided BEFORE the row is built (#1561): from the same three facts the
        # row would carry (its cwd, its resolved project, its effective archive state), so the
        # archived and out-of-scope sessions — most of the walk — are never turned into full rows
        # only to be dropped.
        keep = _scope_filter()
        scoped = []
        for s, m in sessions:
            ref = _project(s.cwd, m.project_id, m.project_alias).as_dict()
            effective_archived = m.archived if m.archived is not None else s.archived
            if not keep(s.cwd, ref, archived=effective_archived, want_archived=archived):
                continue
            scoped.append(
                _row(
                    s,
                    m,
                    project_index,
                    metadata.requested_model_in(meta_index, aliases, engines.session_key(s)),
                    use_ai_title=use_ai_title,
                    aliases=aliases,
                    project=ref,
                )
            )
        # Which mission holds each row (#948). Read ONCE per request, after scoping and before
        # filtering, so the stamp, the filter and the facet all describe the same answer.
        memberships = _membership_index()
        for r in scoped:
            _stamp_mission(r, memberships, aliases)
        # Rooms (#2527): before the driver stamp, which reads it (a room bot is the room's).
        _stamp_rooms(scoped, aliases)
        # Who drives each session (#2398), from the mission stamp and ONE driver-store read.
        drivers = _driver_records()
        for r in scoped:
            _stamp_driver(r, drivers)
        # The topic cluster (#1997), after the mission stamp it depends on.
        clusters_doc = _cluster_doc()
        for r in scoped:
            _stamp_cluster(r, clusters_doc, aliases)
        # Running (#1085): stamped before filtering so `live_total` describes the filtered set,
        # not the page — the footer's count, like `total`, is about the list, not the window.
        running_ok, working_ok = _stamp_activity(scoped, aliases)
        pressures = _memory_pressures()
        for r in scoped:
            r["memory_pressure"] = pressures.get(r["id"])
        # The agent's latest progress/done report (#1882): one muted "agent says" line.
        notes = _agent_notes()
        for r in scoped:
            r["agent_report"] = notes.get(engines.physical_key(r["id"], aliases))
        return (
            scoped,
            memberships,
            pinned,
            aliases,
            running_ok,
            working_ok,
            clusters_doc,
            project_index,
        )

    def _list_sessions_sync(
        *,
        limit: int,
        offset: int,
        archived: bool,
        q: str | None,
        project: str | list[str] | None,
        engine: str | None,
        mission: str | None = None,
        cluster: str | list[str] | None = None,
        tag: str | None = None,
        snapshot: str | None = None,
        running: str | None = None,
        candidates: bool = False,
        origin: str | None = None,
        room: str | None = None,
        specialist: str | None = None,
        runtime: str | None = None,
    ) -> dict:
        (
            scoped,
            memberships,
            pinned,
            aliases,
            running_ok,
            _working_ok,
            clusters_doc,
            project_index,
        ) = _scoped_rows(archived=archived, snapshot=snapshot)
        # MAIN SESSIONS ONLY from here on (#2325, `docs/invariants/session-lineage.md`): a session
        # another one started is a child of it. Facets, filters, sort and paging see main
        # sessions; a child reaches the client through its main session's row (`child_count`,
        # `rollup`, `attention_count`, `attention`) and the lazy children/attention routes.
        proj = lineage.project(scoped)
        scoped = proj.mains
        # Started by (#2437): stamped on the main rows once, before facets and filters, like the
        # mission stamp. `None` = the automation store could not be read — unknown, never "you".
        launched = _stamp_origin(scoped, aliases)
        # Facets for the project/agent dropdowns (#445): the project dropdown lists PROJECT
        # ENTITIES, not folder paths. Computed over the visible (already hide-filtered)
        # archived-scoped set, BEFORE q/project/engine filtering — so the dropdown lists every
        # project present (and every empty one the user made), regardless of what's currently
        # filtered or loaded. Each facet is:
        #   * every non-archived project entity, with its scoped count — INCLUDING 0-count ones
        #     (an empty project must be filterable the moment it's created); plus
        #   * a synthetic "Default" catch-all aggregating the unadopted (`kind=="folder"`)
        #     fallback rows — folders are presented as a sub-property of projects.
        # Sorted user-entities-first (by name), Default last. `resolve()`/`_visible()` are
        # unchanged: unadopted rows still resolve to `kind=="folder"` internally and keep obeying
        # folder visibility, so Default never bypasses the `projects_hidden`/`included` curation.
        entity_counts: dict[str, int] = {}
        default_count = 0
        for r in scoped:
            ref = r["project"]
            if ref["kind"] == "project":
                entity_counts[ref["id"]] = entity_counts.get(ref["id"], 0) + 1
            else:  # unadopted folder fallback → the synthetic Default project
                default_count += 1
        project_facets = sorted(
            (
                {
                    "kind": "project",
                    "id": pid,
                    "name": p.name,
                    "color": p.color,
                    "count": entity_counts.get(pid, 0),
                }
                for pid, p in project_index.items()
                if not p.archived
            ),
            key=lambda ref: (ref["name"].casefold(), ref["id"]),
        )
        if default_count:
            project_facets.append(
                {
                    "kind": "project",
                    "id": projects.DEFAULT_PROJECT_ID,
                    "name": projects.DEFAULT_PROJECT_NAME,
                    "color": "",
                    "count": default_count,
                }
            )
        facets = {
            "projects": project_facets,
            "engines": sorted({r["engine"] for r in scoped}),
            "tags": _tag_facets(scoped),
        }
        # Started-by facet (#2437): over the same unfiltered set, so the control's counts never
        # move with the filters. Omitted when unknown — `{automation: 0}` would be a claim.
        if launched is not None:
            n_auto = sum(1 for r in scoped if r["origin"] == "automation")
            facets["origins"] = {"operator": len(scoped) - n_auto, "automation": n_auto}
        # Rooms (#2527): room, specialist and runtime facets over the same unfiltered set. The
        # room and specialist facets are omitted when the room store could not be read.
        runtimes: dict[str, int] = {}
        for r in scoped:
            if r.get("runtime"):
                runtimes[r["runtime"]] = runtimes.get(r["runtime"], 0) + 1
        facets["runtimes"] = runtimes
        rooms_known = all("room" in r for r in scoped)
        if rooms_known:
            for name, key in (("rooms", "room"), ("specialists", "specialist")):
                seen: dict[str, dict] = {}
                for r in scoped:
                    ref = r.get(key)
                    if ref is None:
                        continue
                    entry = seen.setdefault(
                        ref["id"], {"id": ref["id"], "title": ref["title"], "count": 0}
                    )
                    entry["count"] += 1
                facets[name] = sorted(seen.values(), key=lambda e: (e["title"].casefold(), e["id"]))
        # Mission facets (#948): computed over the SAME unfiltered scoped set as the project and
        # agent facets, so the dropdown keeps every option however the list is filtered. Only
        # missions holding at least one scoped row are listed; `no_mission` counts the rest.
        # Omitted when the store could not be read — an empty list would read as "no missions".
        if memberships is not None:
            by_mission: dict[str, dict] = {}
            no_mission = 0
            for r in scoped:
                ref = r.get("mission")
                if ref is None:
                    no_mission += 1
                    continue
                entry = by_mission.setdefault(ref["id"], {**ref, "count": 0, "by_project": {}})
                entry["count"] += 1
                # Per project (#1997): the sidebar project tree lists a mission under each
                # project it has sessions in, with that project's count.
                pid = session_clusters.project_id_of(r["project"])
                entry["by_project"][pid] = entry["by_project"].get(pid, 0) + 1
            facets["missions"] = sorted(
                by_mission.values(), key=lambda m: (m["title"].casefold(), m["id"])
            )
            facets["no_mission"] = no_mission
        # Cluster facets (#1997): every stored cluster with its count over the same unfiltered
        # scoped set (an operator cluster may be empty). Omitted when the answer is unknown (the
        # cluster or missions store could not be read) or clusters are off.
        clusters_known = isinstance(clusters_doc, dict) and memberships is not None
        if clusters_known:
            cluster_counts: dict[str, int] = {}
            for r in scoped:
                ref = r.get("cluster")
                if ref is not None:
                    cluster_counts[ref["id"]] = cluster_counts.get(ref["id"], 0) + 1
            facets["clusters"] = sorted(
                (
                    {
                        **session_clusters.cluster_ref(clusters_doc, cid),
                        "project_id": c["project_id"],
                        "count": cluster_counts.get(cid, 0),
                    }
                    for cid, c in clusters_doc["clusters"].items()
                ),
                key=lambda c: (c["title"].casefold(), c["id"]),
            )
        # Normalize filters; empty / whitespace-only means "no filter".
        q_norm = (q or "").strip().casefold()
        # Text search (#2373): the session index over conversations, with the live details of
        # these SCOPED rows. Only scoped keys can match: a main, or an in-scope descendant of it,
        # which lifts its main (the one text-search exception to #2325; filters, facets, sort
        # and `total` still count mains). An out-of-scope child is not in `proj` at all.
        found = None
        kids: dict[str, list[dict]] = {}
        if q_norm:
            from .. import agent_reports, session_index

            kids = {m["id"]: proj.descendants(m["id"]) for m in scoped}
            reports = agent_reports.latest_notes()
            titles = {k: r["title"] for k, r in proj.by_id.items()}
            # HQ's candidates (#2788) come from this search's own listings, in its snapshot.
            found = session_index.search(
                q or "", scoped, kids, reports=reports, titles=titles, candidates=candidates
            )
        # The project/cluster field (#2438): ONE facet whose values OR together. `cluster=none`
        # stays today's single, exclusive "not clustered" choice (the route refused any mix).
        p_vals = _scope_values(project)
        c_vals = _scope_values(cluster)
        unclustered = c_vals == ["none"]
        if unclustered:
            c_vals = []
        # `none` keeps its one optional project, ANDed, exactly as before.
        none_project = p_vals[0] if unclustered and p_vals else None
        scope_p: set[str] = set() if unclustered else set(p_vals)
        scope_c: set[str] = set(c_vals)
        engine_f = (engine or "").strip() or None
        # `none` = held by no mission. A mission id is `msn_<hex>`, so it cannot collide.
        mission_f = (mission or "").strip() or None
        # Custom tag (#2338): compared like the facet groups it, trimmed and case-insensitive.
        tag_f = (tag or "").strip().casefold() or None
        if running is not None and not running_ok:
            # A running filter the runtime probe cannot answer (#1123): every row would read as
            # "not running", so the filtered list would claim nothing is running. Say so instead.
            return {
                "sessions": [],
                "next_offset": None,
                "total": 0,
                "live_total": 0,
                "facets": facets,
                "running_filter_unavailable": True,
                **pinned,
            }
        if mission_f is not None and memberships is None:
            # A mission filter the store cannot answer. Returning the unfiltered list would label
            # every session as a match; returning a bare empty page would say "no sessions".
            # Both are false, so say which question could not be answered.
            return {
                "sessions": [],
                "next_offset": None,
                "total": 0,
                "live_total": 0,
                "facets": facets,
                "mission_filter_unavailable": True,
                **pinned,
            }
        # Started by (#2437). Unknown provenance cannot answer "only automations" (say so, as the
        # mission filter does), and must not answer "only yours" by hiding nothing silently or
        # everything: the list stays whole and says the filter could not be applied.
        # Rooms (#2527): `room` is an id, `any` (a bot in some room) or `none`; unknown membership
        # cannot answer either question, so it says so, as the mission filter does. `hide` is the
        # session list's default: a bot of an open room is the room's, shown there, not in the
        # list. It fails OPEN: unknown membership hides nothing (the list never goes empty).
        room_f = (room or "").strip() or None
        specialist_f = (specialist or "").strip() or None
        runtime_f = runtime if runtime in ("api", "pty") else None
        if ((room_f and room_f != "hide") or specialist_f) and not rooms_known:
            return {
                "sessions": [],
                "next_offset": None,
                "total": 0,
                "live_total": 0,
                "facets": facets,
                "room_filter_unavailable": True,
                **pinned,
            }
        origin_f = origin if origin in ("operator", "automation") else None
        origin_unavailable = origin_f is not None and launched is None
        if origin_unavailable and origin_f == "automation":
            return {
                "sessions": [],
                "next_offset": None,
                "total": 0,
                "live_total": 0,
                "facets": facets,
                "origin_filter_unavailable": True,
                **pinned,
            }
        if origin_unavailable:
            origin_f = None
        if (scope_c or unclustered) and not clusters_known:
            # A cluster filter that cannot be answered (the store is unreadable, the mission
            # stamp it depends on is unknown, or clusters are off): same reasoning as above.
            return {
                "sessions": [],
                "next_offset": None,
                "total": 0,
                "live_total": 0,
                "facets": facets,
                "cluster_filter_unavailable": True,
                **pinned,
            }

        # A chosen cluster narrows ITS OWN project and nothing else (#2438): `project=p&cluster=c`
        # (c in p) still means "cluster c", while an unrelated project keeps its whole arm. The
        # parents come from the cluster document read once for this request.
        parents = {
            clusters_doc["clusters"][cid].get("project_id")
            for cid in scope_c
            if clusters_known and cid in clusters_doc["clusters"]
        }
        narrowed_p = scope_p - parents

        def _keep(r: dict) -> bool:
            # Match the displayed title OR the raw first message (#284): once a meaningless
            # auto-derived title normalizes to "", search must still find the session by
            # its original first message, so the normalization never narrows results.
            if found is not None and r["id"] not in found.matches:
                return False
            if none_project is not None and not _project_matches(r, {none_project}):
                return False
            if (scope_p or scope_c) and not (
                _cluster_id(r) in scope_c or _project_matches(r, narrowed_p)
            ):
                return False
            if engine_f is not None and r["engine"] != engine_f:
                return False
            if tag_f is not None and (r.get("tag") or "").strip().casefold() != tag_f:
                return False
            # `live` = an agent is running; `working` = running AND visibly printing (#1085/#1123).
            if running == "live" and not r["running"]:
                return False
            if running == "working" and not (r["running"] and r["working"]):
                return False
            if mission_f is not None:
                held = r.get("mission")
                if mission_f == "none":
                    if held is not None:
                        return False
                elif held is None or held["id"] != mission_f:
                    return False
            if unclustered and (r.get("cluster") is not None or r.get("mission") is not None):
                return False
            if room_f is not None:
                in_room = r.get("room")
                if room_f in ("none", "hide"):
                    if in_room is not None:
                        return False
                elif in_room is None or (room_f != "any" and in_room["id"] != room_f):
                    return False
            if specialist_f is not None and (r.get("specialist") or {}).get("id") != specialist_f:
                return False
            if runtime_f is not None and r.get("runtime") != runtime_f:
                return False
            return True

        # Filter BEFORE limit/offset so total + next_offset describe the filtered
        # set and "load more" stays within results. Started by is one more AND (#2437); the rows
        # it alone leaves out are counted, so the list can say what the default hides.
        rows: list[dict] = []
        hidden: list[dict] = []
        for r in scoped:
            if not _keep(r):
                continue
            if origin_f is None or r["origin"] == origin_f:
                rows.append(r)
            elif r["origin"] == "automation":
                hidden.append(r)
        filtered = bool(
            q_norm
            or scope_p
            or scope_c
            or unclustered
            or none_project
            or engine_f
            or tag_f
            or mission_f
            or running
            or origin_f
            or room_f
            or specialist_f
            or runtime_f
        )
        # Attention guarantee 3 (#2325): a child that needs the operator never matches a filter,
        # so when its main session is filtered out the page says how many such sessions there are
        # (uncapped) and names EVERY such main session (four short fields each, bounded by the
        # sessions needing the operator), which the attention route then lists.
        outside: dict | None = None
        if filtered:
            kept_ids = {r["id"] for r in rows}
            held = [r for r in scoped if r["attention_count"] and r["id"] not in kept_ids]
            outside = {
                "count": sum(r["attention_count"] for r in held),
                "mains": [
                    {
                        "id": r["id"],
                        "engine": r["engine"],
                        "title": r["title"],
                        "attention_count": r["attention_count"],
                    }
                    for r in held
                ],
            }
        # Sort order (#506): favorites (sticky) lead — a global pin (#520) — then the timestamp
        # tier the user picked: last-activity time (default; #525 — last real turn, not raw file
        # mtime, so a mere open no longer reorders) or creation date (stable). The created_at mode
        # tie-breaks on last_mtime so equal/zero creation times stay stable.
        if found is not None:
            # A search orders by tier (title, details, conversation), then as the list does.
            rows.sort(key=found.order_key)
        elif prefs.get_session_list_order() == "created_at":
            rows.sort(key=lambda r: (not r["sticky"], -r["created_at"], -r["last_mtime"]))
        else:
            rows.sort(key=lambda r: (not r["sticky"], -r["last_mtime"]))
        window = rows[offset : offset + limit]
        next_offset = offset + limit if offset + limit < len(rows) else None
        search: dict | None = None
        if found is not None:
            from .. import session_index

            # Only the rows shown get a snippet: the full message goes through the store's
            # boundary first, then the window is cut. The whole page's snippets are ONE read of
            # the index (`session_index.snippets`), never one per row.
            shown = session_index.snippets(
                q or "",
                [(r, found.matches[r["id"]], kids.get(r["id"])) for r in window],
                reports=reports, titles=titles, handoffs=found.handoffs,
            )  # fmt: skip
            window = [{**r, "match": m.as_dict()} for r, m in zip(window, shown, strict=True)]
            search = {"mode": found.mode}
            if candidates and not found.matches:
                # HQ's fallback (#2373): no literal hit, so the scoped main sessions holding at
                # least one of the words, ranked, at most `CANDIDATES_MAX` — never filler.
                # `partial`: the best of them as rows, each with the words it holds — what HQ
                # answers from when no session holds every word, with no model call.
                part = found.partial or []
                search["candidates"] = [c["id"] for c, _ in part]
                search["partial"] = [
                    {**c, "held": held} for c, held in part[: session_index.PARTIAL_MAX]
                ]
            if found.degraded:
                search["degraded"] = found.degraded
            if found.short:
                search["short"] = True
            if found.progress is not None and not found.progress.settled:
                search["indexing"] = {
                    "indexed": found.progress.indexed,
                    "total": found.progress.total,
                }
            elif found.progress is not None and found.progress.incomplete:
                # Every session was tried, but some conversations are not in the index whole
                # (unreadable, or past the full-read bound): a hit is real, an absence is not.
                search["incomplete"] = found.progress.incomplete
                if candidates and 0 < len(found.unsearched) <= session_index.UNSEARCHED_MAX:
                    # For HQ: WHICH sessions those are, so "nothing found" can name them
                    # instead of asking a model to look through every session.
                    by_id = {r["id"]: r for r in scoped}
                    search["unsearched"] = [
                        {"id": i, "title": by_id[i].get("title") or ""} for i in found.unsearched
                    ]
        # The main session the Commander STARTED most recently (#2342): its agent and project,
        # over the whole scoped set BEFORE the filters, the favorites-first sort and the page —
        # HQ's "last used" fact (`ask_orchestrator._last_used`). Unarchived view only.
        dated = [
            r
            for r in scoped
            if isinstance(r.get("created_at"), int | float)
            and not isinstance(r.get("created_at"), bool)
            and r["created_at"] > 0
        ]
        newest = max(dated, key=lambda r: r["created_at"]) if dated and not archived else None
        return {
            "sessions": window,
            "next_offset": next_offset,
            "total": len(rows),
            # Of those, how many have an agent running (#1085).
            "live_total": sum(1 for r in rows if r["running"]),
            "facets": facets,
            **(
                {
                    "newest": {
                        "engine": newest["engine"],
                        "project": {
                            "kind": newest["project"]["kind"],
                            "id": newest["project"]["id"],
                        },
                    }
                }
                if newest is not None
                else {}
            ),
            **({"attention_outside": outside} if outside is not None else {}),
            **({"search": search} if search is not None else {}),
            **(
                {
                    "origin_hidden": {
                        "count": len(hidden),
                        "needs_you": sum(1 for r in hidden if lineage.row_state(r) == "attention"),
                    }
                }
                if origin_f == "operator"
                else {}
            ),
            **({"origin_filter_unavailable": True} if origin_unavailable else {}),
            **pinned,
        }

    def _lineage_page(key: str, *, archived: bool, limit: int, offset: int, kind: str) -> dict:
        """One page of ``key``'s children (``kind="children"``: one level, spawn order) or of its
        attention descendants (``kind="attention"``: every one, any depth, with its path).

        Built from the same scoped walk as the list (`_scoped_rows`), so roots, exclusions,
        archived state and visibility are applied BEFORE anything is projected: a descendant out
        of scope is not a row, so it adds nothing to any count, rollup or attention list (#2325).
        A ``key`` the list would not show is a 404."""
        scoped, *_ = _scoped_rows(archived=archived, snapshot=None)
        proj = lineage.project(scoped)
        if key not in proj.by_id:
            raise api_error(404, "errors.sessions.unknownSession")
        if kind == "children":
            items = list(proj.children.get(key, []))
        else:
            items = [
                {**r, "path": [{"id": p["id"], "title": p["title"]} for p in path]}
                for r, path in proj.attention(key)
            ]
        window = items[offset : offset + limit]
        return {
            "sessions": window,
            "total": len(items),
            "next_offset": offset + limit if offset + limit < len(items) else None,
        }

    def _session_row_sync(key: str) -> dict | None:
        """Build the ONE row for ``key`` (canonical ``engine:native_id``), or None if the
        scanner doesn't know it.

        Blocking disk/CPU work — cached scan walk, sidecar load, project resolve — so it is a
        plain sync function the route awaits through ``asyncio.to_thread``, exactly as
        ``/api/sessions`` does with ``_list_sessions_sync`` (#561 Phase 2). Running it on the
        event loop would stall every terminal WebSocket sharing that loop (the #678 shape).

        ``_scope_filter()`` is applied in HALVES, and which half goes where is the whole contract:

        * **Soft — skipped.** Archived state and folder *visibility* decide which of two lists a
          row belongs in. Hiding a folder from the picker was never meant to make its sessions
          unnameable, and skipping this half is what fixes the nameless header. Archived rides on
          the row as a field; it never hides one.
        * **Hard — enforced**, in the terminal's stricter form
          (``_hard_scope_filter(honour_curation=False)``). Configured roots and
          ``folder_exclusions`` are a boundary, not a preference: the ws resume path refuses those
          sessions as a back door, so this route — which checks only ``logged_in`` and cannot
          prove the caller is attached to anything — refuses to name them either.

        Reuses ``_row`` rather than assembling a second payload, so the pane and the sidebar can
        never disagree about a session.
        """
        # A miss may be a STALE SNAPSHOT, not an absent session (#867 review round 4) — for a
        # provider answered from the snapshot, i.e. one without a single-key lookup (#2821).
        # `scan_all_cached` serves a short-TTL walk, and a session created outside the app is
        # legitimately absent from a warm one — so answering 404 from that snapshot would teach
        # the client "this id does not exist" about a session that does. Re-walk ONCE on a miss
        # and answer from fresh data, which makes the 404 authoritative and lets the client
        # settle it. Only a genuine not-found pays for the re-walk; a scope refusal (below) does
        # not, since a fresh scan cannot change the answer.
        row = _lookup_row(key)
        if row is _NOT_FOUND:
            # An API session's native history (#1405) is asked about BEFORE the re-walk. Discovery
            # hides a bound history whatever the snapshot's age, so a re-walk can never find it:
            # asking after one made every old `/s/<source>/<native-id>` link pay a cold walk of
            # every store (about a minute on a loaded host) while the pane showed "not found". A
            # found console row still never gets here. The owner's own row may be missing from a
            # stale snapshot (an API session created moments ago); that falls through to the
            # re-walk below and is asked again from fresh data.
            row = _owned_row(key)
        if row is _NOT_FOUND and not engines.has_lookup(key.partition(":")[0]):
            # Only a provider WITHOUT a single-key lookup is answered from the snapshot, so only
            # its miss can be a stale snapshot (#2821). A lookup reads the store fresh on every
            # call: its miss is already authoritative, and re-walking every store to confirm it
            # is the cost this route used to pay on every stale link.
            #
            # Hold the permit ACROSS the re-walk, not just while claiming it (#867 review r6
            # note). Publishing the timestamp first let a concurrent follower see "someone is
            # re-walking" and answer 404 from the very snapshot the winner was replacing. Holding
            # it means a follower waits for the fresh walk and answers from that instead.
            with _miss_rewalk_lock:
                if time.monotonic() - _last_miss_rewalk >= _MISS_REWALK_MIN_INTERVAL_S:
                    engines.invalidate_scan_cache()
                    row = _lookup_row(key)
                    _note_miss_rewalk()
                else:
                    row = _lookup_row(key)
        if row is _NOT_FOUND:
            # The owner row, answered from the fresh walk; a scope refusal never gets here.
            row = _owned_row(key)
        return None if row is _NOT_FOUND else row

    def _owned_row(key: str):
        """The owning API session's row for a native history the ownership ledger binds (#1405).

        An API session (`runtime = "api"`) has its own BattleLab id; the vendor history behind it
        is hidden from its console engine so one conversation is not listed twice. A
        `/s/<source>/<native-id>` link to that history therefore missed. The ledger is asked
        read-only, and only for bound rows: a pending reservation, an unreadable ledger, a
        provider with no API source or no owner all stay "unknown". The owner's row goes through
        `_lookup_row`, so the SAME hard scope applies as to a direct request for the owner key —
        nothing is served here that `GET /api/sessions/<owner>` would refuse.

        `resolved_from` (the requested key) is what lets the client accept a row whose id is not
        the one it asked for; it is set ONLY here, so an ordinary or misrouted row never carries it.
        """
        try:
            prov, native = engines.parse_key(key)
            source = native_ownership.source_identity(prov)
            owner = native_ownership.owner_of(source, native) if source is not None else None
        except (engines.EngineError, native_ownership.OwnershipError):
            return _NOT_FOUND
        if owner is None or owner == key:
            return _NOT_FOUND
        row = _lookup_row(owner)
        if not isinstance(row, dict):
            return row  # None (scope refusal) or _NOT_FOUND — both answer 404
        return {**row, "resolved_from": key}

    def _placeholder_row_sync(placeholder_key: str):
        """An already-adopted ``<engine>:new-<uuid>`` placeholder's resolved row (#2097), marked
        ``resolved_from`` so ``SessionView`` replaces ``/s/<engine>/new-<uuid>`` with the real URL.
        An un-adopted placeholder or an out-of-scope target returns ``None`` (404)."""
        try:
            _, aliases, _ = metadata.load_checked()
        except metadata.MetadataUnreadable:
            return None
        real_key = aliases.get(placeholder_key)
        if not real_key or real_key == placeholder_key:
            return None
        try:
            canonical = engines.canonical_key(real_key)
        except engines.EngineError:
            return None
        row = _session_row_sync(canonical)
        if not isinstance(row, dict):
            return None
        return {**row, "resolved_from": placeholder_key}

    def _assessment_activity(row: dict) -> float | None:
        """The session's own clock, for the assessment's freshness (#1020): its newest
        conversation record (`last_mtime`). A screen-only engine keeps no conversation, so its
        newest terminal output stands in. Terminal output is NOT used for engines that keep a
        transcript: a status-line tick or a title blink would mark every assessment stale."""
        last = row.get("last_mtime")
        if review.keeps_transcript(row["id"]):
            return last
        out = row.get("last_output_at")
        stamps = [v for v in (last, out) if isinstance(v, int | float)]
        return max(stamps) if stamps else None

    def _lookup_row(key: str):
        aliases = metadata.load_aliases()
        meta_index = metadata.load()
        project_index = projects.load()
        # The TERMINAL's boundary, not the list's (#867 review round 2): no curation override, so
        # an adopted project outside every root is refused here exactly as resume refuses it.
        in_scope = _hard_scope_filter(honour_curation=False)
        phys = engines.physical_key(key, aliases)
        # ONE session, read by its provider's own lookup (#2821), never a walk of every store:
        # opening a session waited for a full walk whenever a turn anywhere had invalidated the
        # snapshot. `lookup_listed` answers exactly the row the listing holds (same membership,
        # same ownership filter); a provider without a lookup is answered from the snapshot.
        engine_id, _, native = key.partition(":")
        s = engines.lookup_listed(engine_id, native)
        if s is None or engines.session_key(s) != key:
            return _NOT_FOUND
        m = meta_index.get(key) or meta_index.get(phys) or metadata.SessionMeta()
        row = _row(
            s,
            m,
            project_index,
            metadata.requested_model_in(meta_index, aliases, key),
            use_ai_title=prefs.renames_sessions(),
            aliases=aliases,
        )
        # The HARD boundary still applies (#867 review). Roots/exclusions are not a listing
        # preference: the ws resume path enforces the same predicate and calls bypassing it
        # a back door, so a session outside it cannot be opened at all — and a caller holding
        # a guessed or stale id must not be able to read its cwd and metadata through a route
        # that only checks `logged_in`. Out of scope reads as "unknown session", exactly as
        # the resume path answers. Curation does NOT exempt a row here: the list lets an
        # adopted project outside a root through, the terminal does not, and this endpoint
        # follows the terminal.
        if not in_scope(row["cwd"], row["project"]):
            return None  # refused, not missing — a re-walk cannot change this
        # The pane reads the same membership the list does (#948), so the header and the
        # sidebar row can never disagree about which mission holds this session.
        _stamp_mission(row, _membership_index(), aliases)
        _stamp_rooms([row], aliases)
        _stamp_driver(row, _driver_records())
        _stamp_cluster(row, _cluster_doc(), aliases)
        # Who started it (#2437): the list's stamp, so the pane and the row agree.
        _stamp_origin([row], aliases)
        # Same stamp as the list (#1085), so the lookup stays the list's row shape exactly.
        _stamp_activity([row], aliases)
        row["memory_pressure"] = _memory_pressures().get(row["id"])
        row["agent_report"] = _agent_notes().get(engines.physical_key(row["id"], aliases))
        # Filled only here (#1189): the key is on every row (`_row`), null = not read/unknown.
        row["model_effective"] = transcript.effective_model(s.engine, s.uuid, Path.home())
        # An API session's model and level come from its journal, not a transcript (#1511).
        # Fail-soft: an unreadable or still-starting session leaves them null.
        prov = engines.get_any(s.engine)
        if prov is not None and prov.manifest.runtime == "api":
            # Local: structured_runtime → native_runtime → native_ipc is a cycle at import.
            from .. import structured_runtime

            facts = structured_runtime.model_facts(key)
            if facts is not None:  # unreadable: the row's own values stand
                row.update(facts)
        row["assessment"] = assessment.project(
            m.ai_assessment,
            review_fingerprint=m.review_fingerprint,
            last_activity=_assessment_activity(row),
            review_failed_at=m.review_failed_at,
        )
        _stamp_lineage(row, in_scope, meta_index, project_index, aliases)
        return row

    def _stamp_lineage(row: dict, in_scope, meta_index, project_index, aliases) -> None:
        """The list's lineage fields on a looked-up row (#2325), so the two shapes stay one.

        ``parent_key`` / ``lineage_source`` let a child opened by URL show its breadcrumb; only a
        parent inside the same hard boundary is named (one outside it, archived away or gone
        leaves the row without a parent). ``child_count``, ``rollup`` and the attention fields
        come from this session's ledger descendants that are inside the boundary and active —
        rows are built for those few only, never for the whole walk."""
        links = lineage.links_snapshot() or {}
        wanted = _descendant_keys(row["id"])
        link = links.get(row["id"])
        parent_ok = False
        desc_rows: list[dict] = []
        use_ai_title = prefs.renames_sessions()
        for s in _listed_rows(wanted | ({link["parent"]} if link else set())):
            sk = engines.session_key(s)
            if sk not in wanted and not (link and sk == link["parent"]):
                continue
            m = meta_index.get(sk) or meta_index.get(engines.physical_key(sk, aliases))
            m = m or metadata.SessionMeta()
            ref = projects.resolve(s.cwd, m.project_id, project_index, alias=m.project_alias)
            if not in_scope(s.cwd, ref.as_dict()):
                continue
            if link and sk == link["parent"]:
                parent_ok = True
                continue
            if (m.archived if m.archived is not None else s.archived) != row["archived"]:
                continue
            desc_rows.append(
                _row(
                    s,
                    m,
                    project_index,
                    metadata.requested_model_in(meta_index, aliases, sk),
                    use_ai_title=use_ai_title,
                    aliases=aliases,
                    project=ref.as_dict(),
                )
            )
        _stamp_activity(desc_rows, aliases)  # the same working/running facts the list rolls up
        lineage.project([row, *desc_rows], links=links)
        row.pop("orphan", None)
        row.pop("parent_key", None)
        row.pop("lineage_source", None)
        if link and parent_ok:
            row["parent_key"] = link["parent"]
            row["lineage_source"] = link["source"]

    async def _lineage_route(sid: str, *, archived: bool, limit: int, offset: int, kind: str):
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        return JSONResponse(
            await asyncio.to_thread(
                _lineage_page, key, archived=archived, limit=limit, offset=offset, kind=kind
            )
        )

    @app.get("/api/sessions/{sid}/children")
    async def session_children(
        sid: str,
        _: str = Depends(logged_in),
        limit: int = Query(50, ge=1, le=200),
        offset: int = Query(0, ge=0),
        archived: bool = Query(False),
    ) -> JSONResponse:
        """One level of a session's children, lazily, paged (#2325)."""
        return await _lineage_route(
            sid, archived=archived, limit=limit, offset=offset, kind="children"
        )

    @app.get("/api/sessions/{sid}/attention")
    async def session_attention(
        sid: str,
        _: str = Depends(logged_in),
        limit: int = Query(50, ge=1, le=200),
        offset: int = Query(0, ge=0),
        archived: bool = Query(False),
    ) -> JSONResponse:
        """Every descendant of a session that needs the operator, any depth, paged (#2325)."""
        return await _lineage_route(
            sid, archived=archived, limit=limit, offset=offset, kind="attention"
        )

    @app.get("/api/sessions/{sid}")
    async def get_session(sid: str, _: str = Depends(logged_in)) -> JSONResponse:
        """One session row by id — what the session PANE reads (#867).

        The pane used to resolve its project / cwd / title out of the sidebar's store, which holds
        a single filtered, scope-stripped 20-row page. Anything opened by deep link (the form every
        Forgejo claim record posts), reloaded after dropping off page 0, archived, or hidden from
        the list by ``projects_mode`` / ``projects_hidden`` therefore had no row anywhere in the
        client: no project, no update time, and a Files trigger disabled behind "this session has
        not reported a folder yet" — while the terminal for it was on screen.

        ``canonical_key`` is the validation gate (the same one the metadata PATCH uses), so an
        unknown engine, a malformed native id, and an unreconciled ``new-<uuid>`` placeholder all
        land as 404 rather than reaching the scan.
        """
        try:
            key = engines.canonical_key(sid)
            is_placeholder = False
        except engines.EngineError:
            try:
                prov, native = engines.parse_key(sid, allow_new_placeholder=True)
            except engines.EngineError:
                raise api_error(404, "errors.sessions.unknownSession") from None
            key = f"{prov.engine_id}:{native}"
            if not engines.is_new_session_placeholder(key):
                raise api_error(404, "errors.sessions.unknownSession") from None
            is_placeholder = True
        with perfstats.timed("api_session_ms"):
            row = await asyncio.to_thread(
                _placeholder_row_sync if is_placeholder else _session_row_sync, key
            )
        if row is None:
            raise api_error(404, "errors.sessions.unknownSession")
        return JSONResponse(row)

    @app.get("/api/projects")
    async def list_projects(request: Request, _: str = Depends(logged_in)) -> JSONResponse:
        # Project ENTITIES (#361) — id/name/color/folders/archived + a resolved member
        # count. The launch-folder list this endpoint used to serve moved verbatim to
        # GET /api/folders (the SPA is the only consumer and moved with it). Archived
        # entities are hidden by default; Settings opts in via ?include_archived=1.
        include_archived = request.query_params.get("include_archived") == "1"
        # `?counts=0` (#1436): the launch picker never shows `session_count`, so it skips the
        # membership walk below and reads the project file alone (sub-millisecond, against a
        # 5.5 s cold walk measured on the author's install). The response is then a strict subset
        # of the counted one — the same entities, minus `session_count`.
        if request.query_params.get("counts") == "0":
            return JSONResponse(await asyncio.to_thread(_project_entities, include_archived))

        # OFF THE EVENT LOOP, AND OFF THE UNCACHED WALK (#1048). This route used to run the whole
        # of the body below inline in the coroutine, over `engines.scan_all()` — so opening
        # Settings -> Projects paid a guaranteed cold walk (measured 3.7 s on the author's install)
        # AND blocked every terminal WebSocket for its duration. `/api/sessions` has used
        # `to_thread` + the TTL snapshot since #678; this is the same treatment, not a new pattern.
        return JSONResponse(await asyncio.to_thread(_projects_payload, include_archived))

    def _project_entities(include_archived: bool) -> dict:
        """The uncounted `/api/projects?counts=0` body: the entities only, never a session walk."""
        return {
            "projects": [
                p.as_dict()
                for p in sorted(projects.load().values(), key=lambda p: (p.name.casefold(), p.id))
                if include_archived or not p.archived
            ]
        }

    def _projects_payload(include_archived: bool) -> dict:
        """`/api/projects`'s body, as one blocking function. Only ever called through
        ``asyncio.to_thread`` — see the note at its call site."""
        project_index = projects.load()
        meta_index = metadata.load()
        aliases = engines.alias_snapshot(metadata.load_aliases())
        # Count EXACTLY what the list shows for the project (#567): resolve membership the
        # same way `_row` does (legacy `project_alias` fallback included) and apply the shared
        # list scope, so `session_count == /api/sessions?project=… total`. Previously this
        # counted the full unfiltered scan (live + archived, no roots/exclusions/visibility)
        # → the Settings badge overstated a project by ~100×.
        keep = _scope_filter()
        counts: dict[str, int] = {}
        # `scan_all_cached`, not `scan_all`: the count is a READ, so it may ride the same TTL
        # snapshot the sidebar does. The scope filter still runs per request over those rows, so
        # this stays a performance cache and never an authorization cache (#991/#1007 Phase 3).
        # Every in-scope session first (children are decided against that set, as the list does),
        # then main sessions only are counted (#2325).
        kept: dict[str, str | None] = {}
        for s in engines.scan_all_cached():
            key = engines.session_key(s)
            phys = engines.physical_key(key, aliases)
            m = meta_index.get(key) or meta_index.get(phys) or metadata.SessionMeta()
            ref = projects.resolve(s.cwd, m.project_id, project_index, alias=m.project_alias)
            archived = m.archived if m.archived is not None else s.archived
            if keep(s.cwd, ref.as_dict(), archived=archived):
                kept[key] = ref.id if ref.kind == "project" else None
        children = lineage.child_keys_of(set(kept))
        for key, project_id in kept.items():
            if project_id is not None and key not in children:
                counts[project_id] = counts.get(project_id, 0) + 1
        out = [
            {**p.as_dict(), "session_count": counts.get(p.id, 0)}
            for p in sorted(project_index.values(), key=lambda p: (p.name.casefold(), p.id))
            if include_archived or not p.archived
        ]
        return {"projects": out}

    @app.post("/api/projects")
    async def create_project(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Create an entity (#361): {name, color?, folders?}. "From a folder" is just
        # folders=[cwd]. Folder adoption is exclusive — a folder (or a folder nested
        # under / above one) already adopted by another project is a 409.
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise api_error(422, "errors.sessions.invalidJson") from None
        if not isinstance(payload, dict):
            raise api_error(422, "errors.sessions.expectedObject")
        folders = payload.get("folders", [])
        if not isinstance(folders, list):
            raise api_error(422, "errors.sessions.foldersNotList")
        try:
            # OFF THE LOOP (#974): `create` blocks on the project store's flock, which a mission
            # plan write may hold through a SQLite COMMIT. Waiting for it here would stall every
            # WebSocket on the loop (#678's shape).
            p = await asyncio.to_thread(
                lambda: projects.create(
                    payload.get("name"),
                    color=payload.get("color"),
                    folders=folders,
                    default_folder=payload.get("default_folder"),  # #448: auto-adopted default
                    launch_defaults=payload.get("launch_defaults"),  # #1508: a preselection only
                    # #1692: a folder confirmed as EXISTING must still be one, under the lock.
                    expect_dir=payload.get("if_dir"),
                )
            )
        except projects.ProjectError as e:
            raise from_exception(e.status, e) from None
        return JSONResponse(p.as_dict())

    @app.post("/api/projects/auto-sort")
    async def auto_sort_now(
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # On-demand AI auto-sort (#424 Phase 6): run one bounded pass NOW, assigning unassigned
        # sessions to existing projects. Gated on the opt-in + a configured (reused) ai_review
        # endpoint, so the button can't run an unconfigured / opted-out sweep.
        if not prefs.get_auto_sort()["enabled"]:
            raise api_error(409, "errors.sessions.autoSortDisabled")
        if not prefs.public_ai_review()["configured"]:
            raise api_error(409, "errors.sessions.aiEndpointMissing")
        async with aitasks.track("auto-sort", "manual"):
            report = await autosort.run_sort()
        return JSONResponse(report)

    @app.patch("/api/projects/{pid}")
    async def patch_project(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Rename / recolor / adopt-release folders (#361). The archived flag is NOT
        # settable here — archiving has member-session semantics; use the dedicated
        # /archive + /unarchive endpoints below.
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise api_error(422, "errors.sessions.invalidJson") from None
        if not isinstance(payload, dict):
            raise api_error(422, "errors.sessions.expectedObject")
        unknown = set(payload) - {
            "name",
            "color",
            "folders",
            "default_folder",
            "launch_defaults",
            "handles",
            "forget_learned",
            "if_folders",
            "if_dir",
            "if_name",
            "if_color",
        }
        if unknown:
            raise api_error(422, "errors.sessions.unknownFields", fields=str(sorted(unknown)))
        if ("handles" in payload or "forget_learned" in payload) and asgi_call.in_process(
            request.scope
        ):
            # What HQ sends here (#2728) is the Commander's alone: HQ never changes what routes
            # work to a project, so no catalog entry can reach these fields.
            raise api_error(403, "errors.sessions.hqFieldsOperatorOnly")
        try:
            # OFF THE LOOP (#974): the project store's flock may be held by a plan write.
            p = await asyncio.to_thread(
                lambda: projects.update(
                    pid,
                    name=payload.get("name"),
                    color=payload.get("color"),
                    folders=payload.get("folders"),
                    default_folder=payload.get("default_folder"),  # #448
                    launch_defaults=payload.get("launch_defaults"),  # #1508: a preselection only
                    handles=payload.get("handles"),  # #2728: what HQ sends here
                    forget_learned=payload.get("forget_learned"),
                    # #1559: a precondition, checked under the store's lock — a caller that read
                    # the folders and builds a whole new list gets 409, never a lost update.
                    expect_folders=payload.get("if_folders"),
                    # #1692: a folder confirmed as EXISTING must still be one, under that lock.
                    expect_dir=payload.get("if_dir"),
                    # #2768: the name / colour the write was decided on, under that same lock.
                    expect_name=payload.get("if_name"),
                    expect_color=payload.get("if_color"),
                )
            )
        except session_input.AuthorityFenceBusy:
            # Its permission setting commits inside the launch fence (#3022); nothing was saved.
            raise api_error(503, "errors.system.fenceBusy") from None
        except projects.ProjectError as e:
            raise from_exception(e.status, e) from None
        return JSONResponse(p.as_dict())

    async def _bulk_project_archive(
        pid: str,
        *,
        archive_members: bool,
        expect_members: int | None = None,
        lang: str = i18n.SOURCE,
    ) -> JSONResponse:
        # Project archive/unarchive (#361 Phase 2). Membership = THE resolver's view at
        # call time: sessions explicitly assigned (`project_id == pid`) PLUS sessions
        # folder-resolved into the project; a dangling `project_id` (deleted project)
        # is never swept in (the resolver drops it before it can match).
        #
        # Idempotent + blindly retryable: the ENTITY flag is set first, then each
        # member is reported as archived/unarchived, already_*, or failed(+reason) —
        # so after a partial failure the UI re-calls the same endpoint and only the
        # failed set is retried (the rest report already_*). Engine-aware via the
        # provider archive path: Claude moves its JSONL (+ sidecar flag, #194);
        # opencode/codex/gemini write the sidecar tri-state override only.
        index = projects.load()
        if pid not in index:
            raise api_error(404, "errors.sessions.unknownProject")
        # ONE enumeration (#2396), off the loop (a fresh scan of every engine), taken before the
        # entity flag is written: `expect_members` is checked against exactly this list, and this
        # list is exactly what the loop below walks. A mismatch writes nothing at all.
        members = await asyncio.to_thread(project_members, pid, index)
        if expect_members is not None and members_digest([k for _s, k, _m in members]) != (
            expect_members
        ):
            raise members_changed()
        try:
            # OFF THE LOOP (#974): the project store's flock may be held by a plan write.
            await asyncio.to_thread(lambda: projects.update(pid, archived=archive_members))
        except projects.ProjectError as e:  # store vanished between load and write
            raise from_exception(e.status, e) from None

        done, already, failed = (
            ("archived", "already_archived", "failed")
            if archive_members
            else ("unarchived", "already_unarchived", "failed")
        )
        results: list[dict] = []
        for s, key, m in members:
            effective = m.archived if m.archived is not None else s.archived
            if effective == archive_members:
                results.append({"id": key, "result": already})
                continue
            try:
                prov, native = engines.parse_key(key)
                # Mission-owned members are reported, not archived (#846) — the batch already has
                # a per-member failure shape, and skipping silently would be the "clean sweep"
                # this route is careful not to claim elsewhere. A RESERVATION rather than a check,
                # for the same reason the single-session route takes one.
                try:
                    member_hold = missions.reserve_session(key, "project-archive")
                except missions.MissionError as e:
                    results.append({"id": key, "result": failed, "reason": error_text.of(e)})
                    continue
                # EVERY exit from here releases the reservation — including the background-agent
                # `continue` below, which is exactly the path that leaked it in `archive_older`.
                try:
                    async with missions.holding(key, member_hold):
                        if archive_members:
                            # Each member frozen first (#2064): every process stopped and
                            # confirmed, or the member is reported failed with the reason and the
                            # rest of the batch goes on. Unarchive NEVER reaps (it starts nothing).
                            try:
                                async with runtime_freeze.frozen(prov, native):
                                    # Background-agent guard (#631, Hermes): even inside a PROJECT
                                    # archive, never ``shutil.move`` a Claude transcript a live
                                    # process still owns — report the member failed and leave it
                                    # in the live tree (mirrors the single-session archive's 409).
                                    if transcript_owner.owned_elsewhere(prov, native):
                                        results.append(
                                            {
                                                "id": key,
                                                "result": failed,
                                                "reason": said(
                                                    "running background agent — not archivable",
                                                    "errorsSessions.archive.backgroundAgent",
                                                ),
                                            }
                                        )
                                        continue
                                    # Its public links end with it, or it is not archived (#1404).
                                    async with shares.archiving(f"{prov.engine_id}:{native}"):
                                        prov.archive(native)
                            except runtime_freeze.FreezeFailed as e:
                                results.append(
                                    {
                                        "id": key,
                                        "result": failed,
                                        "reason": said_with(
                                            f"could not confirm it stopped: {e.reason}",
                                            "errorsSessions.archive.memberNotConfirmed",
                                            "reason",
                                            error_text.reason(e),
                                        ),
                                    }
                                )
                                continue
                        else:
                            async with freeze_lock.exclusive_async(
                                await _fence_key(prov.engine_id, native)
                            ):
                                prov.unarchive(native)
                        results.append({"id": key, "result": done})
                finally:
                    missions.release_session(key, member_hold)
            except (
                archive.ArchiveError,
                engines.EngineError,
                NotImplementedError,
                shares.SharesUnavailable,  # its public links could not be ended (#1404)
                freeze_lock.FreezeBusy,  # an archive / launch of it is in progress (#2064)
            ) as e:
                results.append(
                    {"id": key, "result": failed, "reason": error_text.of(e) or type(e).__name__}
                )
        engines.invalidate_scan_cache()  # members' JSONLs moved → next list must re-walk (#561)
        return JSONResponse(
            {
                "id": pid,
                "archived": archive_members,
                # A failed member's reason in the reader's language (#2614 L2 F); English for HQ.
                "sessions": view_text.localize(results, lang),
                "counts": {
                    r: sum(1 for x in results if x["result"] == r) for r in (done, already, failed)
                },
            }
        )

    @app.post("/api/projects/{pid}/archive")
    async def archive_project(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # An optional body (#2396): `{"expect_members": <digest>}` binds the sweep to the set the
        # caller showed (HQ's card). The project menu sends none and archives as before.
        raw = await request.body()
        payload = None
        if raw.strip():
            try:
                payload = json.loads(raw)
            except ValueError:
                raise api_error(422, "errors.sessions.invalidJson") from None
        return await _bulk_project_archive(
            pid,
            archive_members=True,
            expect_members=expect_members_of(payload),
            lang=_reply_language(request),
        )

    @app.post("/api/projects/{pid}/unarchive")
    async def unarchive_project(
        pid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        return await _bulk_project_archive(
            pid, archive_members=False, lang=_reply_language(request)
        )

    @app.delete("/api/projects/{pid}")
    async def delete_project(
        pid: str,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Removes the ENTITY only (#361): member sessions lose their assignment and
        # revert to folder grouping on the next resolve (a dangling project_id is
        # ignored, never an error). Session files are never touched.
        try:
            # OFF THE LOOP (#974): the project store's flock may be held by a plan write.
            await asyncio.to_thread(lambda: projects.delete(pid))
        except session_input.AuthorityFenceBusy:
            raise api_error(503, "errors.system.fenceBusy") from None
        except projects.ProjectError as e:
            raise from_exception(e.status, e) from None
        return JSONResponse({"deleted": True, "id": pid})

    @app.patch("/api/sessions/{sid}/metadata")
    async def patch_session_metadata(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Session → project assignment is ONE metadata write (#361): {"project_id":
        # "p-…"} assigns, ""/null clears. This is the seam the AI auto-sorter
        # (follow-up to #356) will drive. Sidecar-only — engine stores stay read-only.
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise api_error(422, "errors.sessions.invalidJson") from None
        if not isinstance(payload, dict) or "project_id" not in payload:
            raise api_error(422, "errors.sessions.projectIdRequired")
        pid = payload.get("project_id")
        if pid is None:
            pid = ""
        if not isinstance(pid, str):
            raise api_error(422, "errors.sessions.notString", field="project_id")
        if pid and pid not in projects.load():
            raise api_error(422, "errors.sessions.unknownProject")
        m = metadata.patch(metadata.resolve_key(key), project_id=pid)
        return JSONResponse({"id": key, "project_id": m.project_id})

    @app.get("/api/folders")
    async def list_folders(request: Request, _: str = Depends(logged_in)) -> JSONResponse:
        # Launch-location folders: the new-session picker + the Settings folder manager.
        # Behaviour-preserving rename of the pre-#361 GET /api/projects (folders stay
        # what they were — where sessions launch; project entities live above).
        #
        # `all` mode (#174): hidden projects are excluded — picking a hidden project as a start
        # location would feel inconsistent with the user having said "I don't want to see this."
        #
        # `included` mode (#335): by default NOT filtered by the allowlist. The default list must
        # stay the FULL discovered set so the Settings manager can show every dir to curate —
        # filtering it would lock the user into their current allowlist with no way to add a new
        # dir (chicken-and-egg).
        #
        # `?visible=1` opts into the mode-aware filter (the prefs.project_visible source of truth,
        # same as /api/sessions): the new-session picker uses it so the dropdown mirrors the
        # curated sidebar instead of resurfacing every excluded dir. New dirs still enter the
        # allowlist via the Settings manager, the scoped create-folder flow, or a launch into a
        # not-yet-included cwd (the auto-include in the terminal route is unchanged).
        #
        # Source from ALL engines (#196): the sidebar filter dropdown derives its options from
        # /api/sessions facets (over engines.scan_all()). A Claude-only scan here would let an
        # opencode/gemini cwd appear in the filter but be unmanageable — the two lists drift.
        # scan_all() unifies the superset so every filterable project is manageable.
        #
        # Root-scoped + exclusion-filtered discovery (#465): when project roots are configured,
        # only folders under a root (+ each root's fresh sub-dirs) are discoverable, minus the
        # manual exclusion list. Empty roots ⇒ today's unscoped behaviour. The `?visible=1` /
        # mode filtering below still applies AFTER the scope.
        #
        # Off the loop and on the TTL snapshot, for the same reason as `/api/projects` above
        # (#1048): the new-session picker must not stall every live terminal while it walks.
        visible_only = request.query_params.get("visible") == "1"

        def _build() -> dict:
            roots = project_dirs.effective_roots()
            exclusions = prefs.get_folder_exclusions()
            all_pickable = scanner.pickable_projects(
                sessions=engines.scan_all_cached(), roots=roots, exclusions=exclusions
            )
            mode = prefs.get_projects_mode()
            if visible_only:
                hidden = set(prefs.get_projects_hidden())
                included = set(prefs.get_projects_included())
                folders = [
                    c
                    for c in all_pickable
                    if prefs.project_visible(c, mode=mode, hidden=hidden, included=included)
                ]
            elif mode == "included":
                folders = list(all_pickable)
            else:
                hidden = set(prefs.get_projects_hidden())
                folders = [c for c in all_pickable if c not in hidden]
            return {"folders": [{"cwd": c, "label": c} for c in folders]}

        return JSONResponse(await asyncio.to_thread(_build))

    @app.post("/api/folders/mkdir")
    async def make_project_dir(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Create a new project directory from the UI (#335 Phase 3), scoped to an operator-
        # configured base root (AGENT_SESSIONS_PROJECT_ROOTS). Disabled by default — with no roots
        # the write surface does not exist. ALL containment/validation lives in project_dirs (the
        # security boundary): realpath-under-root + single-component name. Returns the new cwd; the
        # client then offers it as a start location (and it becomes pickable once a session runs).
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise api_error(422, "errors.sessions.invalidJson") from None
        if not isinstance(payload, dict):
            raise api_error(422, "errors.sessions.expectedObject")
        root = payload.get("root")
        name = payload.get("name")
        if not isinstance(root, str) or not isinstance(name, str):
            raise api_error(422, "errors.sessions.rootNameNotStrings")
        try:
            cwd = project_dirs.create_project_dir(root, name)
        except project_dirs.ProjectDirError as e:
            raise from_exception(e.status, e) from None
        return JSONResponse({"cwd": cwd})

    @app.get("/api/fs/dirs")
    async def fs_dirs(request: Request, _user: str = Depends(logged_in)) -> JSONResponse:
        # Folder-picker browse (#448): immediate subdirectories of `path` (default ~), bounded to
        # $HOME by fsbrowse (the security boundary — realpath containment, dotfiles skipped). Used
        # by the new-session folder override + the Settings default-folder picker.
        try:
            resolved, dirs = fsbrowse.list_dirs(request.query_params.get("path"))
        except fsbrowse.FsError as e:
            raise from_exception(e.status, e) from None
        return JSONResponse({"path": resolved, "home": fsbrowse.home_root(), "dirs": dirs})

    @app.post("/api/fs/mkdir")
    async def fs_mkdir(
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Create a folder under a browsed parent (#448), bounded to $HOME by fsbrowse. Idempotent
        # (mkdir -p). Returns the new absolute path for the picker to select.
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise api_error(422, "errors.sessions.invalidJson") from None
        if not isinstance(payload, dict):
            raise api_error(422, "errors.sessions.expectedObject")
        parent = payload.get("parent")
        name = payload.get("name")
        if not isinstance(parent, str) or not isinstance(name, str):
            raise api_error(422, "errors.sessions.parentNameNotStrings")
        try:
            path = fsbrowse.make_dir(parent, name)
        except fsbrowse.FsError as e:
            raise from_exception(e.status, e) from None
        return JSONResponse({"path": path})

    @app.post("/api/sessions/{sid}/rename")
    async def rename_session(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        payload = await request.json()
        title = str(payload.get("title", "")).strip()
        if not title:
            raise api_error(422, "errors.sessions.titleRequired")
        m = metadata.patch(key, title=title[:120])
        return JSONResponse({"id": key, "title": m.title})

    @app.post("/api/sessions/{sid}/tag")
    async def set_tag(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Custom per-session tag (#551): a short user label shown before the AI summary in the
        # sidebar row. Pure sidecar write, engine-agnostic, exactly like favorite/rename/draft —
        # resolve_key mirrors the list read precedence (logical → physical) so a reconciled
        # opencode session's tag follows its real row instead of shadowing it under a sparse
        # logical key. Never the review path, so re-review can't clobber it. An empty/whitespace
        # value clears the tag; the value is trimmed and length-capped.
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        payload = await request.json()
        tag = str(payload.get("tag", "")).strip()[:_TAG_MAX]
        m = metadata.patch(metadata.resolve_key(key), tag=tag)
        return JSONResponse({"id": key, "tag": m.tag})

    @app.post("/api/sessions/{sid}/color")
    async def set_session_color(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Per-session color override (#571): set/clear the ``color`` sidecar field.

        Body shape: ``{"color": "#rgb"|"#rrggbb"}`` to set, or ``{"color": ""}`` (or
        ``null``/missing) to clear. Engine-agnostic — rides the same sidecar as
        ``title``/``sticky``/``tag``, so opencode/codex/gemini get it for free and the
        opencode read-only guarantee is preserved (the SQLite db is never touched).

        ``resolve_key`` mirrors the list read precedence so a reconciled opencode
        session's color follows its real row instead of shadowing it under a sparse
        logical key. The response is ``{id, color}`` — the SPA merges the new field
        into its local row, identical to ``/tag`` and ``/favorite``.

        Validation: ``metadata.validate_color`` is the single source of truth
        (shared with ``projects._validate_color`` so the rule can never drift).
        Invalid input → 422 with the validator's helper string.
        """
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise api_error(422, "errors.sessions.invalidJson") from None
        # ``color`` may be missing, ``null``, ``""``, or a hex string. ``validate_color``
        # treats ``None`` as ``""`` (clear) — callers can omit the field to clear.
        raw_color = payload.get("color") if isinstance(payload, dict) else ""
        try:
            normalized = metadata.validate_color(raw_color)
        except ValueError as e:
            raise from_exception(422, e) from None
        m = metadata.patch(metadata.resolve_key(key), color=normalized)
        return JSONResponse({"id": key, "color": m.color})

    def _set_favorite(sid: str, value: bool) -> JSONResponse:
        # Favorite (#122) = the existing sidecar `sticky` flag surfaced as a star; a
        # favorited session floats to the top of the first window via the sticky-first
        # sort in list_sessions. Engine-agnostic, exactly like rename and the project
        # assignment: a pure sidecar metadata write (opencode/codex/gemini included),
        # never the provider's native store. resolve_key mirrors the list read
        # precedence (logical → physical), so a reconciled opencode session's favorite
        # follows its real row instead of shadowing it under a sparse logical key.
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        m = metadata.patch(metadata.resolve_key(key), sticky=value)
        return JSONResponse({"id": key, "sticky": m.sticky})

    @app.post("/api/sessions/{sid}/favorite")
    async def favorite_session(
        sid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        return _set_favorite(sid, True)

    @app.post("/api/sessions/{sid}/unfavorite")
    async def unfavorite_session(
        sid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        return _set_favorite(sid, False)

    @app.get("/api/sessions/{sid}/draft")
    async def get_session_draft(sid: str, _user: str = Depends(logged_in)) -> JSONResponse:
        # The full compose draft (#477) for restoring the box when a session is reopened —
        # text + already-uploaded attachment pills. Sidecar-only, engine-agnostic; resolve_key
        # mirrors the list read precedence (logical → physical) so a reconciled opencode
        # session reads the same draft its row shows. A bare UUID resolves via canonical_key.
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        m = metadata.get(metadata.resolve_key(key))
        d = m.draft if isinstance(m.draft, dict) else {}
        return JSONResponse(
            {
                "id": key,
                "text": str(d.get("text", "")),
                "attachments": d.get("attachments") or [],
                "updated_at": d.get("updated_at"),
            }
        )

    @app.put("/api/sessions/{sid}/draft")
    async def put_session_draft(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        # Save (or clear) the compose draft (#477). Same write discipline as favorite/project:
        # a pure sidecar metadata write through resolve_key — opencode.db / codex stores stay
        # read-only. Empty text + no attachments ⇒ draft=None (cleared). Attachment paths are
        # validated to live inside the upload namespace by _clean_draft_payload.
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise api_error(422, "errors.sessions.invalidJson") from None
        draft = _clean_draft_payload(payload)
        m = metadata.patch(metadata.resolve_key(key), draft=draft)
        return JSONResponse({"id": key, "has_draft": metadata.has_draft(m)})

    @app.post("/api/sessions/{sid}/archive")
    async def archive_session(
        sid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            prov, native = engines.parse_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        # Mission ownership is a boundary this route predates (#846), and a read-only check could
        # not hold it: a mission can adopt the session between the check and the provider call.
        # RESERVE it instead — one transaction, held through settlement, and the mission teardown
        # path takes the same reservation, so the two exclude each other.
        key = f"{prov.engine_id}:{native}"
        reservation = _reserve_or_refuse(key)
        try:
            # Renewed while the work runs: `cleanup_runtime` waits on a process group and
            # `prov.archive` moves a file, neither of which finishes on a schedule. Without the
            # heartbeat the reservation's expiry was a bet on duration, and losing it handed the
            # same session to a second worker mid-move.
            async with missions.holding(key, reservation):
                return await _archive_reserved(prov, native, key)
        finally:
            missions.release_session(key, reservation)

    @app.post("/api/sessions/{sid}/archive-with-subagents")
    async def archive_with_subagents_route(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Archive a main session and the subagents the operator confirmed (#2325)."""
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        try:
            body = await request.json()
        except ValueError:
            raise api_error(422, "errors.sessions.bodyNotJson") from None
        subs = body.get("subagents") if isinstance(body, dict) else None
        if (
            not isinstance(subs, list)
            or not all(isinstance(k, str) and k for k in subs)
            or len(subs) > ARCHIVE_SUBAGENTS_MAX
            or len(set(subs)) != len(subs)
            or key in subs
        ):
            raise api_error(422, "errors.sessions.subagentsInvalid", max=ARCHIVE_SUBAGENTS_MAX)
        results = await archive_with_subagents(key, subs)
        needs_you_notify.poke()
        return JSONResponse({"id": key, "results": results})

    def _set_parent_sync(key: str, parent: str | None) -> dict:
        """The operator's lineage choice for ``key`` (#2718 follow-up): nest it under ``parent``,
        or make it a main session (``None``). Both keys must be rows of the list's own scoped walk
        of active sessions: one the list would not show is never named, never linked."""
        scoped, *_ = _scoped_rows(archived=False, snapshot=None)
        present = {r["id"] for r in scoped}
        if key not in present:
            raise api_error(404, "errors.sessions.unknownSession")
        try:
            if parent is None:
                lineage.make_main(key)
            else:
                if parent not in present:
                    raise api_error(422, "errors.sessions.notInList")
                lineage.link(key, parent, "operator")
        except lineage.LineageUnreadable:
            raise api_error(503, "errors.sessions.linksUnreadable") from None
        except lineage.LineageError as e:
            raise from_exception(e.status, e) from None
        return {"id": key, "parent_key": parent}

    @app.post("/api/sessions/{sid}/parent")
    async def set_session_parent(
        sid: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Nest a session under another (``{"parent": key}``) or make it a main session
        (``{"parent": null}``). An ``operator`` link outranks every other source; making a session
        main settles it so no sweep links it again (``docs/invariants/session-lineage.md``)."""
        try:
            key = engines.canonical_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        try:
            body = await request.json()
        except ValueError:
            raise api_error(422, "errors.sessions.bodyNotJson") from None
        if not isinstance(body, dict) or "parent" not in body:
            raise api_error(422, "errors.sessions.parentRequired")
        raw = body["parent"]
        parent: str | None = None
        if raw is not None:
            if not isinstance(raw, str) or not raw:
                raise api_error(422, "errors.sessions.parentInvalid")
            try:
                parent = engines.canonical_key(raw)
            except engines.EngineError:
                raise api_error(422, "errors.sessions.notInList") from None
            if parent == key:
                raise api_error(422, "errors.sessions.ownParent")
        return JSONResponse(await asyncio.to_thread(_set_parent_sync, key, parent))

    @app.post("/api/sessions/{sid}/unarchive")
    async def unarchive_session(
        sid: str, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        try:
            prov, native = engines.parse_key(sid)
        except engines.EngineError:
            raise api_error(404, "errors.sessions.unknownSession") from None
        # Same boundary in the other direction: restoring a session a mission's archive has
        # leased moves the provider files underneath that mission's settlement.
        key = f"{prov.engine_id}:{native}"
        reservation = _reserve_or_refuse(key)
        try:
            async with missions.holding(key, reservation):
                # Under the session's freeze fence (#2064), exclusively: an archive or a sweep of
                # this session is serialised with it, and a sweep queued behind it re-reads the
                # state and sees it active. Unarchive itself starts nothing.
                async with freeze_lock.exclusive_async(await _fence_key(prov.engine_id, native)):
                    prov.unarchive(native)
        except freeze_lock.FreezeBusy:
            raise api_error(409, "errors.sessions.archivingOrStarting") from None
        except archive.ArchiveError as e:
            raise from_exception(404, e) from None
        except NotImplementedError:
            raise api_error(
                400, "errors.sessions.unarchiveUnsupported", engine=prov.engine_id
            ) from None
        finally:
            missions.release_session(key, reservation)
        engines.invalidate_scan_cache()  # membership changed → next list must re-walk (#561)
        return JSONResponse({"id": key, "archived": False})

    @app.post("/api/sessions/archive-older")
    async def archive_older(
        request: Request, _user: str = Depends(logged_in), _csrf: None = Depends(csrf_guard)
    ) -> JSONResponse:
        # Bulk-archive every (non-archived) session whose last activity is older than `hours`
        # (#142). Reuses the per-session archive + runtime cleanup (#523). Every present engine
        # archives (claude moves the JSONL, the rest flip the sidecar flag); the except below is
        # defensive — a provider whose archive() raises is counted as skipped, not errored.
        # Reversible — the archived sessions can be unarchived.
        try:
            payload = await request.json()
        except (ValueError, json.JSONDecodeError):
            raise api_error(422, "errors.sessions.invalidJson") from None
        hours = payload.get("hours") if isinstance(payload, dict) else None
        # Reject non-numbers, bool (a bool is an int in Python), ≤0, and absurd horizons.
        if (
            not isinstance(hours, int | float)
            or isinstance(hours, bool)
            or hours <= 0
            or hours > 24 * 3650
        ):
            raise api_error(422, "errors.sessions.hoursNotPositive")
        expect = expect_members_of(payload)
        cutoff = time.time() - hours * 3600.0
        # ONE enumeration (#2396), off the loop: `expect_members` (HQ's card) is checked against
        # exactly this list before anything is reserved, frozen or reaped, and the loop walks
        # exactly this list.
        candidates = await asyncio.to_thread(archive_older_candidates, cutoff)
        if (
            expect is not None
            and members_digest([engines.session_key(s) for s in candidates]) != expect
        ):
            raise members_changed()
        archived = 0
        skipped = 0
        for s in candidates:
            # The per-session body — mission reservation, freeze, background-agent guard, share
            # ending — is `session_archive.archive_one`, shared with the scheduled sweep (#2415).
            try:
                key = engines.session_key(s)
            except engines.EngineError:
                skipped += 1
                continue
            if await session_archive.archive_one(key) == session_archive.ARCHIVED:
                archived += 1
            else:
                skipped += 1
        if archived:
            engines.invalidate_scan_cache()  # JSONLs moved → next list must re-walk (#561)
        return JSONResponse({"archived": archived, "skipped": skipped})
