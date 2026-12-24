"""Periodic AI session review loop (#356 Phase 2).

A reaper-pattern background task (see ``reaper.run``/``sweep``) that periodically reviews
the LIVE sessions in the registry through the Phase-1 engine (``review.run_review``), so
the sidebar's summaries / ⚠ badges stay current without anyone clicking "Review now".

Gating — every layer must agree before a single endpoint call happens:

* **Env kill-switch**: ``AGENT_SESSIONS_AI_REVIEW_LOOP=0`` disables the loop entirely —
  the task exits at startup and nothing is ever swept, regardless of prefs. Operator-level
  override for "the endpoint is misbehaving, stop the scheduler NOW" without touching the
  user's saved settings.
* **Prefs**: the ``ai_review.enabled`` flag AND a configured endpoint (base URL + key),
  re-read on EVERY sweep — toggling the Settings switch takes effect at the next wake
  with no restart. The interval comes from prefs too (schema-validated, ≥1 min).

Cost posture (the issue's "runaway cost / hammering the endpoint" risk):

* **Change detection first**: the tail and recap have independent fingerprints over
  their respective inputs. A current tail can go straight to a missing or stale recap.
  An unchanged session never reaches the endpoint.
* **Serialized calls**: endpoint calls run strictly one at a time with a small sleep
  between them, and a per-sweep cap bounds the worst case — a sweep can never stampede
  the endpoint no matter how many sessions changed (the rest are picked up next sweep).
* **Failure backoff**: consecutive all-failure sweeps double the sleep (capped) so a down
  endpoint is probed ever more gently; any success resets the cadence.

Title once (#2332): with ``session_review.rename_sessions`` off and ``title_once`` on, a NEW
session gets ONE title from a review of its first messages, stored as ``initial_title``. "New" means
absent from the baseline — every session key that existed when this version first armed — and
created after it. A configured endpoint is enough: with periodic reviews off the sweep runs a
once-pass over those sessions only, one title-only call each (``review.review_title``). An input
already reviewed is adopted with no call; an input that produced no title is not asked again until
it changes (a screen-only session: not again this server run); an endpoint failure is retried.

Staleness semantics ride on Phase 1 unchanged: a failed review raises inside
``run_review`` and persists NOTHING — ``reviewed_at``/``review_fingerprint`` only move on
success, so the failed session stays "changed" and is retried next sweep while the UI
keeps showing the last good result with its stale age.
"""

from __future__ import annotations

import asyncio
import logging
import os
import sys
import time

from . import aitasks, atomicjson, lineage, metadata, prefs, review, review_commit

log = logging.getLogger("agent_sessions.ai_review_loop")

# Hard per-sweep bound on SESSIONS reviewed (attempts, not successes — a failing endpoint
# must not widen the sweep). Each reviewed session now makes up to TWO endpoint calls (#481):
# the tail summary, then the whole-session recap — so the worst-case call budget per sweep is
# 2 × SWEEP_CAP. Overflow sessions are picked up by the next sweep.
SWEEP_CAP = 4

# Pause between consecutive endpoint calls inside one sweep: serialization alone prevents
# concurrency, the spacing keeps even a capped sweep from bursting.
CALL_SPACING_S = 2.0

# Backoff multiplier ceiling for consecutive all-failure sweeps (interval × up-to-8).
_BACKOFF_MAX_MULT = 8

# Grace between an early wake (a freshly created session) and the sweep it triggers: lets the
# session's first output land so gather_input has something to hash (an empty session is a no-op
# skip anyway), and coalesces a burst of new sessions into ONE sweep.
KICK_GRACE_S = 3.0

# Set by ``run`` once the loop is live; ``request_review_soon`` wakes the sweep through it. None
# until the loop starts — a kick is then a safe no-op (env kill-switch off, or tests that drive
# ``sweep`` directly).
_wake: asyncio.Event | None = None


def request_review_soon() -> None:
    """Wake the review loop to sweep ahead of its interval (#413).

    Called when a new session is created so its summary / ⚠ badge populate promptly instead of
    waiting up to ``interval_minutes``. Keyless on purpose: it just advances the existing gated
    sweep, which already skips disabled / unconfigured / unchanged / empty sessions — so a kick
    can never force an endpoint call the periodic loop wouldn't have made. No-op until the loop
    is armed and on the kill-switch path."""
    if _wake is not None:
        _wake.set()


def loop_enabled() -> bool:
    """Env kill-switch — overrides everything. ``AGENT_SESSIONS_AI_REVIEW_LOOP=0`` keeps
    the background task from ever sweeping; any other value (default) arms the loop,
    which is still a no-op per sweep until the prefs ``enabled`` flag + endpoint config
    say go."""
    return (os.environ.get("AGENT_SESSIONS_AI_REVIEW_LOOP", "1") or "1") != "0"


def _configured(cfg: dict) -> bool:
    return bool(str(cfg["base_url"]).strip()) and bool(cfg["api_key"])


@aitasks.background
async def sweep(registry) -> tuple[list[str], int]:
    """One review pass over the live registry. Returns ``(reviewed_keys, failures)``.

    Re-reads prefs (enabled / configured / max_input_chars) so Settings changes apply
    without a restart. Skips excluded and archived sessions, then skips any session whose
    tail and recap fingerprints both match, without calling the endpoint.
    Remaining candidates are reviewed strictly one at a time (small sleep between calls,
    ``SWEEP_CAP`` attempts max). Safe to call directly from tests.
    """
    cfg = prefs.get_ai_review()
    if not _configured(cfg):
        return [], 0
    title_once = prefs.titles_new_sessions_once()
    if not cfg["enabled"] and not title_once:
        return [], 0
    # The ranking runs off the loop (#1802): it scans API stores and reads the metadata sidecar,
    # aliases included — the map every gather in the pass reuses.
    global _unchanged_cfg
    if cfg != _unchanged_cfg:
        _UNCHANGED.clear()
        _unchanged_cfg = cfg
    keys = [row.get("id") for row in registry.snapshot()]
    ranked, live, aliases, activity = await asyncio.to_thread(_rank, keys)
    _forget_gone(live)
    pending: set[str] = set()
    if title_once:
        pending = await asyncio.to_thread(_title_pending, ranked, aliases)
    only_pending = not cfg["enabled"]
    if only_pending and not pending:
        return [], 0  # periodic reviews off and no session owed a title: nothing to track
    # Track the real work in the shared AI-activity registry (#441) — only PAST the gate, so a
    # disabled/unconfigured sweep stays a silent no-op, not a phantom "review ran" entry.
    async with aitasks.track("ai-review", "sweep"):
        return await _sweep(
            cfg, ranked, aliases, pending, only_pending=only_pending, activity=activity
        )


# Wall-clock of the last review ATTEMPT per key, successful or not. In-memory and best-effort:
# it only orders a sweep, so losing it on restart costs nothing. It feeds BOTH sort keys (see
# `_sort_key`): the primary one as `max(reviewed_at, attempt)`, and the tie-break on its own. That
# is what keeps a session whose attempts persist nothing (a failed review, the #356 staleness
# contract, or an `{"insufficient": true}` refusal) from monopolising the cap — `reviewed_at` alone
# never advances for it, so it would stay the stalest and be retried ahead of everyone for ever.
_LAST_ATTEMPT: dict[str, float] = {}

# The input fingerprint of each session's last title-once attempt (#2332), or ``ANY_INPUT`` for a
# session whose engine keeps no transcript (its screen changes all the time, so one attempt per
# server run). In-memory: an input the model found nothing in, or titled "", is not sent again
# while periodic reviews are off; an endpoint failure drops the entry so an outage is retried; a
# restart costs at most one more attempt per session.
_TITLE_ATTEMPTED: dict[str, str] = {}
ANY_INPUT = "*"

# Per API session, what a sweep read and found NOTHING due for (#2821): the store's activity time
# and the stored fingerprints it compared with. `_rank` admits an API session on any activity
# after its last persisted review, and a store changes without the conversation changing: a
# worker whose idle time is up journals its end half an hour after the last turn. Nothing is
# reviewed then, so `reviewed_at` never moves and the session stayed a candidate for ever, its
# whole conversation read on every sweep to find the same fingerprint. Measured on a real
# install with a one-minute interval: 76 such sessions, 223 MiB of journals, every minute.
# In memory: a restart costs one more read per such session. Any other activity time, unsent
# draft or stored fingerprint is not this entry and is read.
_UNCHANGED: dict[str, tuple] = {}
# The settings those entries were found under: other settings build another input.
_unchanged_cfg: dict | None = None


def _unchanged_mark(key: str, activity: float, meta) -> tuple:
    """Everything the review's input is made of that can move for an API session: its store, and
    the unsent draft as the review reads it (it has no terminal, so no screen; other settings
    clear the memo). With them, the stored results the input was compared with."""
    draft = review._pending_draft_section(key, sys.maxsize, meta)
    return (activity, draft, meta.review_fingerprint, meta.recap_fingerprint, meta.recap_failed_at)


def _sort_key(key: str, meta) -> tuple[float, float]:
    """When the session was last SERVED — its last persisted review or its last attempt, whichever
    is later — then the attempt alone as a tie-break.

    The attempt has to count at the PRIMARY level. As a secondary key it only ordered sessions
    within one `reviewed_at` bucket, so a never-reviewed session (`-inf`) whose attempts persist
    nothing — a down endpoint, or a model answering `{"insufficient": true}` for an idle shell —
    stayed ahead of every reviewed session for ever: four of them took all `SWEEP_CAP` attempts
    on every sweep and a reviewed session with new work was never reached (Hermes on #1131).
    """
    reviewed = float("-inf") if meta.reviewed_at is None else float(meta.reviewed_at)
    attempted = _LAST_ATTEMPT.get(key, float("-inf"))
    return (max(reviewed, attempted), attempted)


def _api_sessions() -> list[tuple[str, float]]:
    """``(key, last activity)`` of every unarchived session an API client keeps.

    An API client runs no terminal, so the live-terminal registry never lists its sessions: they
    are read from the client's own store, chosen by the manifest (no PTY), never by engine name.
    Fail-soft per client: one unreadable store never costs the others their review."""
    from . import engines

    out: list[tuple[str, float]] = []
    for prov in engines.present_providers():
        if engines.is_pty(prov) or not engines.is_agent(prov):
            continue
        try:
            rows = prov.scan()
        except Exception:
            log.debug("ai-review: %s sessions unreadable — skipping", prov.engine_id, exc_info=True)
            continue
        out.extend(
            (engines.session_key(s), float(s.last_mtime or 0)) for s in rows if not s.archived
        )
    return out


def _candidates(registry) -> list[tuple[str, object]]:
    """The reviewable sessions in the registry, LEAST-RECENTLY-REVIEWED FIRST (#611).

    ``registry.snapshot()`` is insertion-ordered (oldest session first, a brand-new one last)
    and ``SWEEP_CAP`` bounds *attempts*, not successes. A session that changes every sweep —
    any agent that is actively working — is therefore a candidate every sweep, and in insertion
    order the first ``SWEEP_CAP`` busy sessions consume the whole budget forever. Anything
    behind them is not merely delayed, it is starved: a freshly created session can sit at
    ``(untitled)`` indefinitely while four older sessions churn.

    Ordering by ``reviewed_at`` turns the cap into a fair rotation — never-reviewed sessions
    (``None`` → ``-inf``) sort first, then the stalest — so every session is reached within
    ``ceil(N / SWEEP_CAP)`` sweeps and the configured interval is honoured.

    ``reviewed_at`` alone is not enough, though: a review that FAILS persists nothing, so the
    session's ``reviewed_at`` never advances and it sorts first again next sweep. Four
    never-reviewed sessions against a down endpoint would retry each other forever and the fifth
    would never be attempted. So an attempt counts as service too (``_sort_key``): a session
    attempted without a persisted result sorts by that attempt, behind anything not tried since —
    never-tried sessions, and reviewed sessions whose last review is older.
    """
    ranked, live, _aliases, _activity = _rank([row.get("id") for row in registry.snapshot()])
    _forget_gone(live)
    return ranked


def _rank(
    terminal_keys: list,
) -> tuple[list[tuple[str, object]], set[str], dict[str, str], dict[str, float]]:
    """:func:`_candidates`' ordering, every key it saw (for :func:`_forget_gone`), the alias map
    the sweep's gathers reuse — read here, so not even a cold sidecar parse runs on the event loop
    (Hermes 7430) — and the store activity time of each API session it admitted (what
    `_UNCHANGED` is recorded against). **Blocking:**
    it scans every API client's store and reads the metadata sidecar, so the sweep runs it in a
    worker thread, never on the event loop (#1802).

    The sidecar is read and indexed ONCE per sweep, and every key resolves against that copy
    (`metadata.resolve_in`). Reading it per key — ``metadata.get(metadata.resolve_key(key))`` — cost
    two full index builds per session, 62 ms each on a real sidecar, for every session, and froze
    the whole app for up to ~100 s a sweep. `_LAST_ATTEMPT` is only READ here (the ordering), while
    the sweep awaits this; it is changed on the loop alone."""
    # One alias-sidecar read per sweep, threaded through every gather (#611) rather than
    # re-read per session per gather. Fail-soft: no aliases just means no placeholder→real
    # resolution, i.e. the pre-#611 behaviour, never a failed sweep.
    try:
        aliases = metadata.load_aliases()
    except Exception:
        aliases = {}
    try:
        index = metadata.load()
    except Exception:
        log.debug("ai-review: metadata unreadable — skipping this sweep", exc_info=True)
        return [], set(), aliases, {}

    def meta_of(key: str):
        """The key's metadata, or ``None`` when it can't be resolved: that session is skipped."""
        try:
            return index.get(metadata.resolve_in(key, index, aliases)) or metadata.SessionMeta()
        except Exception:
            log.debug("ai-review: metadata read failed for %s — skipping", key, exc_info=True)
            return None

    out: list[tuple[str, object]] = []
    live: set[str] = set()
    activity: dict[str, float] = {}
    for key in terminal_keys:
        if not key:
            continue
        live.add(key)
        meta = meta_of(key)
        if meta is None or meta.review_excluded or meta.archived is True:
            continue
        out.append((key, meta))
    for key, last_activity in _api_sessions():
        if key in live:
            continue
        meta = meta_of(key)
        if meta is None or meta.review_excluded or meta.archived is True:
            continue
        live.add(key)
        # Activity since its last persisted review, or nothing to read: a failed review moves no
        # `reviewed_at`, so that session stays a candidate and is retried, as a live one is. The
        # summary is written before the recap, so a recap that failed or was never evaluated is
        # admitted on its own until it lands.
        if (
            meta.reviewed_at is not None
            and last_activity <= float(meta.reviewed_at)
            and meta.recap_failed_at is None
            and meta.recap_fingerprint
        ):
            continue
        # Read at exactly this activity against exactly these fingerprints, and nothing was due:
        # it is not read again until one of them moves (`_UNCHANGED`, only READ here).
        if _UNCHANGED.get(key) == _unchanged_mark(key, last_activity, meta):
            continue
        activity[key] = last_activity
        out.append((key, meta))
    # Main sessions only (#2325): a child is reviewed when the operator asks for it ("Review now"
    # on its row), never by this sweep. Children are decided against the non-archived sessions
    # (sidecar override first, as the list does); an unreadable ledger keeps everything.
    from . import engines

    present = set()
    try:
        walk = engines.scan_all_cached()
    except Exception:  # a walk that fails leaves the sweep as it was: everything reviewed
        log.debug("ai-review: session walk failed — no lineage filter this sweep", exc_info=True)
        walk = []
    for s in walk:
        k = engines.session_key(s)
        m = index.get(k)
        if not (m.archived if m is not None and m.archived is not None else s.archived):
            present.add(k)
    children = lineage.child_keys_of(present)
    if children:
        out = [(k, m) for k, m in out if engines.logical_key(k, aliases) not in children]
    out.sort(key=lambda km: _sort_key(km[0], km[1]))
    return out, live, aliases, activity


def _forget_gone(live: set[str]) -> None:
    """Drop attempt times for sessions no longer seen: on the loop, like every other write."""
    for gone in _LAST_ATTEMPT.keys() - live:
        _LAST_ATTEMPT.pop(gone, None)
    for gone in _TITLE_ATTEMPTED.keys() - live:
        _TITLE_ATTEMPTED.pop(gone, None)
    for gone in _UNCHANGED.keys() - live:
        _UNCHANGED.pop(gone, None)


def _created_index() -> dict[str, float]:
    """``session key → created_at`` (#506) from the cached scan. Blocking (the walk)."""
    from . import engines

    return {engines.session_key(s): float(s.created_at or 0) for s in engines.scan_all_cached()}


def _read_baseline(path) -> tuple[float, frozenset[str]] | None:
    try:
        doc = atomicjson.read_json_doc(path)
    except Exception:
        return None
    since, keys = doc.get("since"), doc.get("keys")
    if (
        isinstance(since, int | float)
        and not isinstance(since, bool)
        and since > 0
        and isinstance(keys, list)
        and all(isinstance(k, str) for k in keys)
    ):
        return float(since), frozenset(keys)
    return None


def title_once_baseline() -> tuple[float, frozenset[str]]:
    """The title-once baseline (#2332): when this version first armed, and every session key that
    existed then. Created on first use; **blocking** (a scan and a file write), so callers run it
    in a thread. Raises when the sessions can't be listed — no baseline, so no once-pass, rather
    than a baseline that would let an existing session pass as new.

    The key set, not ``created_at`` alone, is what keeps existing sessions out: for some engines
    ``created_at`` falls back to a file time that moves with every write, so an old session would
    look new after its next turn.

    Created with it, once: where the renaming default is what turns renaming off (nothing stored),
    every reviewed session keeps its AI title as its once-title (``metadata.adopt_initial_titles``,
    no endpoint call), so upgrading does not strip the names sessions already had."""
    path = prefs.title_once_path()
    got = _read_baseline(path)
    if got is not None:
        return got
    keys = _existing_keys()
    with atomicjson.json_write_lock(path):
        got = _read_baseline(path)
        if got is not None:
            return got
        if not prefs.rename_sessions_saved():
            metadata.adopt_initial_titles()
        since = time.time()
        atomicjson.atomic_write_json(path, {"since": since, "keys": keys})
    return since, frozenset(keys)


def _existing_keys() -> list[str]:
    """Every session key that exists NOW, archived included, from a FRESH scan that proves it is
    complete (Hermes on PR #2334): never the sidebar's cached snapshot, which may predate a session
    already on disk, and never a fail-soft listing that dropped an unreadable store. A store that
    could not be read raises, so no baseline is written and the next pass asks again."""
    from . import engines

    rows, problems = engines.scan_all_checked()
    if problems:
        raise RuntimeError(f"title-once baseline: {len(problems)} session store problem(s)")
    return sorted({engines.session_key(s) for s in rows})


def _title_pending(ranked: list[tuple[str, object]], aliases: dict[str, str]) -> set[str]:
    """The ranked sessions still owed their one title (#2332): no manual title, no once-title, not
    in the baseline, and created after it. A session the scan can't place, or whose creation time
    is unknown, is never pending. **Blocking**: runs in a thread."""
    owed = [(k, m) for k, m in ranked if not m.title and not m.initial_title]
    if not owed:
        return set()
    try:
        since, existing = title_once_baseline()
        created = _created_index()
    except Exception:
        log.debug("ai-review: no title-once baseline this sweep", exc_info=True)
        return set()
    out: set[str] = set()
    for key, _meta in owed:
        real = key if key in created else aliases.get(key, "")
        at = created.get(real, 0.0)
        if real and real not in existing and at and at >= since:
            out.add(key)
    return out


async def _sweep(
    cfg: dict,
    ranked: list[tuple[str, object]],
    aliases: dict[str, str],
    pending: set[str],
    *,
    only_pending: bool,
    activity: dict[str, float] | None = None,
) -> tuple[list[str], int]:
    """The actual review pass — called by :func:`sweep` only past its enable/configured gate.

    ``pending``: sessions still owed their one title (#2332). ``only_pending``: periodic reviews
    are off, so only those are reviewed, and only for a title. ``activity``: the store activity
    time the ranking saw for each API session, for `_UNCHANGED`."""
    activity = activity or {}
    reviewed: list[str] = []
    failures = 0
    attempts = 0
    for key, meta in ranked:
        if attempts >= SWEEP_CAP:
            break
        if only_pending and key not in pending:
            continue
        owed = key in pending
        attempt = await _select(key, meta, cfg, aliases, owed, only_pending, activity.get(key))
        if attempt is None:
            continue
        if attempts:
            await asyncio.sleep(CALL_SPACING_S)
        # Re-read only for sessions that would cost a request. Previous model calls, the
        # spacing wait and even the first transcript read can outlive a settings or draft edit.
        if prefs.get_ai_review() != cfg:
            break
        try:
            resolved, current, latest = await asyncio.to_thread(review_commit.snapshot, key)
        except Exception:
            log.debug("ai-review: cannot recheck %s", key, exc_info=True)
            continue
        if current.review_excluded or current.archived is True:
            continue
        owed = (
            owed
            and not current.title
            and not current.initial_title
            and prefs.titles_new_sessions_once()
        )
        if only_pending and not owed:
            continue
        if attempts or current != meta or aliases != latest:
            attempt = await _select(key, current, cfg, latest, owed, only_pending)
            if attempt is None:
                continue
        if only_pending:
            _TITLE_ATTEMPTED[key] = (
                attempt.fingerprint if review.keeps_transcript(key) else ANY_INPUT
            )
        attempts += 1
        # Stamp BEFORE the call: an attempt counts even if it fails (or raises), which is exactly
        # the case `reviewed_at` cannot record and the case that would otherwise starve the queue.
        _LAST_ATTEMPT[key] = time.time()
        try:
            if only_pending:
                await review.review_title(key, latest, attempt=attempt)
            else:
                await review.run_review(
                    key, latest, set_initial_title=owed, prepared=(resolved, current, attempt)
                )
            reviewed.append(key)
        except review.NotConfiguredError:
            # Config cleared mid-sweep — nothing further can succeed this pass. Not an answer
            # about this input, so its title attempt is retried once the endpoint is back.
            _TITLE_ATTEMPTED.pop(key, None)
            break
        except review.InsufficientInputError:
            # The model found no work to describe (prompts.INSUFFICIENT_CLAUSE). Nothing was
            # written and the endpoint is fine, so it is neither a failure nor a backoff reason;
            # the attempt stamp above moves the session behind every session served before it.
            log.debug("ai-review: %s shows no work to describe yet", key)
        except review.ReviewError as e:
            # Fail-soft (#356): run_review persisted nothing, the session stays
            # "changed" and is retried next sweep. Message is operator-safe (no key). A title
            # attempt that failed (endpoint down, 429, refused) is retried too.
            _TITLE_ATTEMPTED.pop(key, None)
            failures += 1
            log.warning("ai-review failed for %s: %s", key, e)
        except Exception:
            _TITLE_ATTEMPTED.pop(key, None)
            failures += 1
            log.exception("ai-review crashed for %s", key)
    return reviewed, failures


async def _select(
    key: str,
    meta: metadata.SessionMeta,
    cfg: dict,
    aliases: dict[str, str],
    owed: bool,
    only_pending: bool,
    seen_at: float | None = None,
) -> review.Attempt | None:
    """A fresh tail, a recap retry, or no model work. Fail soft for empty sessions.

    ``seen_at``: the store activity time the ranking saw for an API session. When its tail AND
    its recap were read and both match what is stored, that is remembered (`_UNCHANGED`), so the
    session is not read again until it changes. An unreadable recap is not remembered: it is
    read again."""
    try:
        attempt = await asyncio.to_thread(
            review.prepare, key, cfg, aliases, meta, title_only=only_pending
        )
    except Exception:
        # A transcript-backed session without a turn may still show just a splash screen.
        log.debug("ai-review: no reviewable input for %s — skipping", key, exc_info=True)
        return None
    current_tail = attempt.fingerprint == meta.review_fingerprint
    if owed and meta.ai_title and current_tail and prefs.titles_new_sessions_once():
        # Adopt the current result even when a separate recap is still due.
        await review_commit.write(review_commit.store_initial_title, key, meta.ai_title)
        if only_pending:
            return None
    if only_pending:
        if _TITLE_ATTEMPTED.get(key) in (attempt.fingerprint, ANY_INPUT):
            return None
    elif current_tail and (not attempt.recap or attempt.recap[1] == meta.recap_fingerprint):
        if seen_at is not None and attempt.recap:
            _UNCHANGED[key] = _unchanged_mark(key, seen_at, meta)
        return None
    return attempt


async def run(registry) -> None:
    """Background review loop (started from the app lifespan, reaper pattern). Exits
    immediately under the env kill-switch; otherwise sleeps ``interval_minutes`` (prefs,
    re-read every iteration) × the failure-backoff multiplier between sweeps."""
    global _wake
    if not loop_enabled():
        log.info("ai-review loop disabled (AGENT_SESSIONS_AI_REVIEW_LOOP=0)")
        return
    _wake = asyncio.Event()
    # The title-once baseline (#2332) is taken when this version first arms, so every session that
    # already exists is in it and is never reviewed for a once-title.
    try:
        await asyncio.to_thread(title_once_baseline)
    except Exception:
        log.debug("ai-review: title-once baseline failed — the first pass retries", exc_info=True)
    log.info("ai-review loop armed (gated on the ai_review prefs per sweep)")
    consecutive_failures = 0
    while True:
        interval_s = max(60, int(prefs.get_ai_review()["interval_minutes"]) * 60)
        delay = interval_s * min(2**consecutive_failures, _BACKOFF_MAX_MULT)
        # Sleep until the interval elapses OR a new session kicks us (request_review_soon).
        # On an early wake, wait a short grace so the session's first output lands and a burst
        # of new sessions coalesces into one sweep.
        try:
            await asyncio.wait_for(_wake.wait(), timeout=delay)
            await asyncio.sleep(KICK_GRACE_S)
        except TimeoutError:
            pass  # normal interval — no kick
        _wake.clear()
        try:
            reviewed, failures = await sweep(registry)
        except Exception:
            log.exception("ai-review sweep crashed")
            continue
        if failures and not reviewed:
            consecutive_failures += 1
        else:
            consecutive_failures = 0
        if reviewed:
            log.info("ai-review sweep: reviewed %d session(s)", len(reviewed))
