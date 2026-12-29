"""Pulse "Ask" — natural-language retrieval chat over past sessions (#522).

The user asks in natural language ("I worked on the websocket reconnect bug, which session
was that?"); the assistant answers with one short line plus the matching sessions in the
exact Pulse-card shape the frontend ``Card`` already renders — so a chat match and its
sidebar row always agree, and "Jump in" works unchanged.

Two-stage retrieval, a hard ceiling of **2 LLM calls per ask**:

* **Stage 1 (catalog)** — ``pulse.build_cards(window_days=None)`` over the FULL non-archived
  history (the no-window mode is consumed only here), keyword-prefiltered to a bounded slice
  (keyword hits are never dropped by the cap; recency fills the rest), one
  ``review.complete_json`` call returning strict JSON ``{"answer", "matches": [{"id","why"}]}``.
* **Stage 2 (content confirmation)** — for the top Stage-1 picks whose engine has a
  transcript adapter, the transcript+live tail (``review.gather_input`` under
  ``asyncio.to_thread``) feeds ONE more call to confirm/refine the answer and ranking. A
  per-candidate ``ReviewError`` (adapter-less engine, nothing to review) skips that candidate
  — one broken candidate never poisons the others — and a total Stage-2 failure degrades to
  the Stage-1 result (the user still gets an answer).

Anti-hallucination: every model-returned id is validated against the slice **actually sent**
to the model in that stage (never the whole catalog) and shape-checked via
``engines.parse_key``; unknowns are dropped, duplicates collapsed, the list capped. All
model output is server-capped and rendered as plain text by the UI (model output is DATA).

Grounding floor (#2016): a Stage-1 match is shown only if the entry's own text contains at
least one keyword of the question (or of the user's earlier turns). The slice is padded with
recent entries so the model has context for follow-ups, and "best match first" tempts it to
return the nearest one when nothing fits; the floor refuses a pick the user's words never
touched, before the provisional answer, Stage 2 and the fallback see it. Whenever it drops a
match the model's Stage-1 line goes with it (it described that pick): ``NO_MATCH_ANSWER`` when
nothing survives, the neutral ``GROUNDED_ANSWER`` when something does, until Stage 2 — which
sees only the survivors — writes the final line. A scoped ask (a mission's own question) is
exempt — the operator chose those candidates.

Conversation state is the frontend's: it replays a bounded history tail per request — no
server-side persistence (matching the repo's no-per-conversation-store ethos). Transcript
snippets go ONLY to the operator-configured AI endpoint, entirely server-side
(``review.complete_json`` / ``gather_input`` — ``trust_env=False`` keeps the key off ambient
proxies); the endpoint URL and key never reach the browser.

Missions (#1069) are a second kind of catalog entry, keyed ``mission:<msn id>``: the operator's
non-archived missions, read from the missions store on its own bounded pool. They carry their
instruction/brief rather than a transcript, so Stage 2 verifies them against that text. A store
that is busy, locked or broken degrades the ask to sessions only — it never fails it. Mission
matches come back as ``mission_matches`` beside ``matches``, which stays session cards only, so
every existing consumer of ``matches`` is untouched.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import logging
import re
import sqlite3
import time
from collections.abc import AsyncIterator, Callable

from . import engines, hq_usage, missions, prompts, pulse, review

log = logging.getLogger(__name__)

# --- request bounds (#522, server-owned) ----------------------------------------------
QUERY_MAX = 2_000
HISTORY_TURNS_MAX = 8
HISTORY_TURN_CHARS_MAX = 2_000
CATALOG_SLICE_MAX = 150
TITLE_MAX = 80
SUMMARY_MAX = 160
# The per-entry cap on the fuller ``ai_recap`` (#481, ≤1500 chars) when it stands in for the
# one-line ``ai_summary`` in a Stage-1 catalog entry (#653). Deliberately conservative: it is
# paid up to ``CATALOG_SLICE_MAX`` times per ask, so the ceiling here — not the recap's own
# length — is what bounds the Stage-1 prompt. Roomier than ``SUMMARY_MAX`` so the ranking model
# sees the chronological brief, not a single distilled line.
CATALOG_RECAP_MAX = 500
CWD_TAIL_CHARS = 120
PROJECT_MAX = 40
STAGE2_CANDIDATES = 5
STAGE2_TAIL_CHARS = 4_000
MATCHES_MAX = 8
# Missions are operator-sized (tens, not thousands), but the slice is still bounded so a store
# with an unusual number of live missions cannot grow the Stage-1 prompt without limit.
MISSION_SLICE_MAX = 40
STAGE2_MISSION_CANDIDATES = 3
MISSION_SUMMARY_MAX = 500
MISSION_PREFIX = "mission:"
ANSWER_MAX = 600
WHY_MAX = 160

# Tokens shorter than this are noise ("a", "on", "ws" survives at 2 — keep it permissive).
_WORD_RE = re.compile(r"[a-z0-9_\-./]{2,}")
# Question words / glue that would match everything and starve the real keywords. The catalog's
# own kind nouns are in here too (#2016): a question that names the kind of thing it wants
# ("the marcus-privat application mission") is not grounded by that kind, and an entry whose
# text happens to say "mission" is not a hit for every mission question.
_STOPWORDS = frozenset(
    "the a an i on in at of to for was were is are did do done with which what when where "
    "who how that this it its my me we our you your session sessions worked working work "
    "one about and or not mission missions project projects agent agents".split()
)
# The server's own lines when the grounding floor (#2016) drops a match the model picked: the
# model's answer described the candidates it chose, dropped ones included, so it is replaced —
# never edited down, since redaction heuristics do not converge. Stage 2 sees only the survivors
# and writes the final line itself when it runs.
NO_MATCH_ANSWER = "Nothing in your sessions or missions mentions what you asked about."
GROUNDED_ANSWER = "Showing only the sessions and missions that mention what you asked about."


def _keywords(query: str) -> list[str]:
    return [w for w in _WORD_RE.findall(query.lower()) if w not in _STOPWORDS]


def _grounding_keywords(query: str, turns: list[dict]) -> list[str]:
    """What a match must share a word with (#2016): the question, plus the user's earlier turns
    in the bounded history so a follow-up ("and the second one?") is grounded by the question it
    follows. Same tokenizer and stopwords as the prefilter."""
    said = [query, *(t["content"] for t in turns if t["role"] == "user")]
    return _keywords(" ".join(said))


def _grounded(
    matches: list[tuple[str, str]], by_id: dict[str, dict], keywords: list[str]
) -> list[tuple[str, str]]:
    """The relevance floor (#2016): a model-returned match is shown only if at least one grounding
    keyword occurs in the entry's own text (the same haystack the prefilter searches). The model
    judges relevance; this only refuses a pick the user's words never touched — the recency
    padding in the slice, or an entry that shared nothing but a generic kind noun. With no
    keywords there is nothing to check against, and the model's picks stand as before."""
    if not keywords:
        return matches
    return [
        (mid, why) for mid, why in matches if any(k in _card_haystack(by_id[mid]) for k in keywords)
    ]


def build_catalog(*, now: float | None = None, working_keys: set[str] | None = None) -> list[dict]:
    """The full-history candidate set: ``pulse.build_cards`` with the recency window OFF.
    Same scan → archived/`review_excluded` filter → ``display_title`` → ``projects.resolve``
    pipeline as the sidebar/Pulse, and the output IS the Pulse-card shape the frontend
    renders — result assembly is a field-strip away. Pure FS + metadata; run under
    ``asyncio.to_thread``."""
    # Main sessions only (#2325): keeps the catalog's prefilter and ranking at main-session scale.
    return pulse.build_cards(window_days=None, now=now, working_keys=working_keys, main_only=True)


# Keep direct work small even for a long conversation or a forest of related sessions.
_DIRECT_KEYS = 10


def known_cards(keys: set[str] | None, *, working_keys: set[str]) -> list[dict] | None:
    """HQ's current main-session cards, optionally limited to a small group of known keys.
    A None result requests the turn's shared full walk. Never cache a partial result as full.
    A missing or unreadable scope cannot be supplied by an earlier turn. Blocking.
    """
    from . import lineage, metadata

    links = lineage.links_snapshot()
    if links is None:
        return []
    if keys is None:
        # The coordinated snapshot (#2821): the same unfiltered rows, shared with every other
        # reader inside the TTL instead of a walk of its own per HQ turn.
        rows = engines.scan_all_cached(discoverable=False)
    else:
        rows = _lookup_with_parents(keys, links)
        if rows is None:
            return None
    checked = metadata.load_checked(
        strict_aliases=True,
        only_keys={engines.session_key(r) for r in rows} if keys is not None else None,
    )
    _, aliases, overrides = checked
    unreadable = {k for k, v in overrides.items() if v == "unreadable"}
    if unreadable:
        unreadable |= {real for physical, real in aliases.items() if physical in unreadable}
    cards = pulse.build_cards(
        window_days=None,
        working_keys=working_keys,
        strict=True,
        scanned=rows,
        checked=checked,
        main_only=True,
        links=links,
    )
    # A damaged row cannot prove membership or the absence of an active parent.
    return [
        c
        for c in cards
        if (keys is None or c["id"] in keys)
        and c["id"] not in unreadable
        and links.get(c["id"], {}).get("parent") not in unreadable
    ]


def _lookup_with_parents(keys: set[str], links: dict) -> list | None:
    from .engines import registry

    wanted = set(keys)
    if len(wanted) > _DIRECT_KEYS:
        return None
    # A parent suppresses a child even when that parent is excluded or out of scope.
    # Only the immediate parent's presence matters, even when it is itself a child.
    wanted.update(links[k]["parent"] for k in keys if k in links)
    if len(wanted) > _DIRECT_KEYS:
        return None
    rows = []
    try:
        present = {p.engine_id: p for p in registry.present_providers()}
        for key in sorted(wanted):
            provider, native = engines.parse_key(key)
            lookup = getattr(provider, "lookup", None)
            if present.get(provider.engine_id) is not provider or not callable(lookup):
                return None
            row = lookup(native)
            if row is None or engines.session_key(row) != key:
                return None
            rows.append(row)
    except Exception:  # noqa: BLE001 — no partial answer when a provider cannot resolve a key
        return None
    return rows


def build_mission_catalog() -> list[dict]:
    """The operator's non-archived missions as catalog entries, newest-updated first.

    Runs on the missions store's pool (``missions.run_admitted``), never the default executor.
    The entry's ``summary`` is the brief when there is one, else the instruction — both verbatim
    operator text, so they are bounded here and never logged."""
    # The store's own degraded read: a locked or corrupt DB is an empty list, never a raise.
    rows = missions.safe_list_missions(archived=False, limit=missions.LIST_LIMIT_MAX)["missions"]
    out: list[dict] = []
    for m in rows:
        mid = str(m.get("id") or "")
        if not missions.MISSION_ID_RE.match(mid):
            continue
        text = str(m.get("brief") or "").strip() or str(m.get("instruction") or "").strip()
        out.append(
            {
                "id": MISSION_PREFIX + mid,
                "kind": "mission",
                "mission_id": mid,
                "title": str(m.get("title") or ""),
                "state": str(m.get("state") or ""),
                "project_id": str(m.get("project_id") or ""),
                "cwd": str(m.get("cwd") or ""),
                "_summary": text[:MISSION_SUMMARY_MAX],
                "last_activity": float(m.get("updated_at") or m.get("created_at") or 0),
            }
        )
    return out


async def _mission_catalog() -> list[dict]:
    """``build_mission_catalog``, fail-soft: a busy/locked/corrupt store costs the ask its
    missions, never the answer about sessions. ``safe_list_missions`` already absorbs a broken
    store; this also absorbs admission (``MissionsBusy``) and anything the builder raises."""
    try:
        return await missions.run_admitted(build_mission_catalog)
    except (missions.MissionError, sqlite3.Error, OSError) as e:
        log.info("ask: missions unavailable, answering from sessions only (%s)", type(e).__name__)
        return []


def _is_mission(entry: dict) -> bool:
    return entry.get("kind") == "mission"


def _card_haystack(card: dict) -> str:
    project = card.get("project") or {}
    return " ".join(
        str(v)
        for v in (
            card.get("title"),
            card.get("ai_summary"),
            # The fuller chronological recap (#481/#653): a topic that lives here but not in the
            # one-line summary now registers as a keyword hit, so the prefilter keeps it ahead of
            # recency noise. Internal (`_`-prefixed) — never leaves the server (see `_public_card`).
            card.get("_ai_recap"),
            card.get("cwd"),
            project.get("name"),
            # Mission entries (#1069): their bounded instruction/brief and project id.
            card.get("_summary"),
            card.get("project_id"),
        )
        if v
    ).lower()


def _prefilter_hits(
    catalog: list[dict], query: str, cap: int = CATALOG_SLICE_MAX
) -> tuple[list[dict], int]:
    """`_prefilter`'s slice, and how many of its entries are keyword HITS (the rest is recency
    padding). The progress line says what was searched with it (#2028): a padded slice of 150
    is not "150 matching sessions"."""
    slice_ = _prefilter(catalog, query, cap)
    keywords = _keywords(query)
    hits = (
        sum(1 for card in slice_ if any(k in _card_haystack(card) for k in keywords))
        if keywords
        else 0
    )
    return slice_, hits


def _prefilter(catalog: list[dict], query: str, cap: int = CATALOG_SLICE_MAX) -> list[dict]:
    """Bound the catalog slice sent to the model: keyword HITS are taken first (so a match is
    preferred over mere recency), then most-recent-first recency fills the remainder up to
    ``cap``. Hits are still bounded by ``cap`` — when more than ``cap`` cards match (likelier now
    the recap feeds the haystack, #653) the later hits are dropped in ``build_cards`` order.
    ``catalog`` arrives ranked by state/recency, so "fill the rest" is a stable prefix walk."""
    keywords = _keywords(query)
    hits: list[dict] = []
    rest: list[dict] = []
    for card in catalog:
        hay = _card_haystack(card)
        (hits if keywords and any(k in hay for k in keywords) else rest).append(card)
    slice_ = hits[:cap]
    if len(slice_) < cap:
        slice_ += rest[: cap - len(slice_)]
    return slice_


def _mission_entry(m: dict, now: float) -> dict:
    """The trimmed view of one mission the model sees (#1069)."""
    return {
        "id": m["id"],
        "kind": "mission",
        "title": str(m.get("title") or "")[:TITLE_MAX],
        "state": str(m.get("state") or ""),
        "project": str(m.get("project_id") or "")[:PROJECT_MAX],
        "summary": str(m.get("_summary") or "")[:MISSION_SUMMARY_MAX],
        "age_hours": round((now - float(m.get("last_activity") or now)) / 3600, 1),
    }


def _catalog_entry(card: dict, now: float) -> dict:
    """The trimmed per-entry view the model sees — bounded fields only, never the internal
    keys.

    ``summary`` prefers the fuller ``ai_recap`` (#481, capped at ``CATALOG_RECAP_MAX``) so the
    ranking model sees the chronological brief; it falls back to the one-line ``ai_summary``
    (capped at ``SUMMARY_MAX``, byte-for-byte as before) when a session has no recap yet (#653).
    The recap arrives on the internal ``_ai_recap`` key — consumed here as retrieval input, never
    echoed to the client (``_public_card`` strips every ``_``-prefixed field)."""
    project = card.get("project") or {}
    recap = str(card.get("_ai_recap") or "").strip()
    summary = (
        recap[:CATALOG_RECAP_MAX] if recap else str(card.get("ai_summary") or "")[:SUMMARY_MAX]
    )
    return {
        "id": card["id"],
        "kind": "session",
        "title": str(card.get("title") or "")[:TITLE_MAX],
        "project": str(project.get("name") or "")[:PROJECT_MAX],
        "cwd": str(card.get("cwd") or "")[-CWD_TAIL_CHARS:],
        "summary": summary,
        "age_hours": round((now - float(card.get("last_activity") or now)) / 3600, 1),
    }


def bound_history(
    history: object,
    *,
    turns_max: int | None = HISTORY_TURNS_MAX,
    chars_max: int = HISTORY_TURN_CHARS_MAX,
) -> list[dict]:
    """Clamp the replayed conversation tail: the last ``turns_max`` well-formed user/assistant
    turns (None: every one), each capped to ``chars_max`` chars; anything malformed is dropped.
    The client is untrusted — this is the server-side gate. HQ replays its own STORED
    conversation through it with no turn cap and a larger per-message cap (#2137 P2): its size is
    bounded by HQ's history budget before it gets here."""
    if not isinstance(history, list):
        return []
    turns: list[dict] = []
    for item in history:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str):
            continue
        text = content.strip()[:chars_max]
        if text:
            # The role is written as one of two LITERALS rather than passed through from the
            # client payload. Same values, but now the message that lands on the wire is
            # provably never a system message — readable as such by a reader and by the
            # registry ratchet, which cannot otherwise know what `role` holds here.
            turns.append({"role": "user" if role == "user" else "assistant", "content": text})
    return turns if turns_max is None else turns[-turns_max:]


def _clamp_line(value: object, cap: int) -> str:
    """Model output is DATA: collapse whitespace, cap the length, empty on junk."""
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())[:cap]


def _validate_matches(obj: dict, sent_ids: set[str]) -> tuple[str, list[tuple[str, str]]]:
    """Narrow a model reply to ``(answer, [(id, why), …])``. Ids are validated against the
    slice ACTUALLY SENT in this stage (anti-hallucination) and shape-checked via
    ``engines.parse_key``; unknowns dropped, de-duped in model order, capped."""
    answer = _clamp_line(obj.get("answer"), ANSWER_MAX)
    raw = obj.get("matches")
    matches: list[tuple[str, str]] = []
    seen: set[str] = set()
    if isinstance(raw, list):
        for item in raw:
            if len(matches) >= MATCHES_MAX:
                break
            if not isinstance(item, dict):
                continue
            mid = item.get("id")
            if not isinstance(mid, str) or mid not in sent_ids or mid in seen:
                continue
            if mid.startswith(MISSION_PREFIX):
                if not missions.MISSION_ID_RE.match(mid[len(MISSION_PREFIX) :]):
                    continue
            else:
                try:
                    engines.parse_key(mid)
                except Exception:  # noqa: S112 — a bad-shape id is data, not an event to log
                    continue
            seen.add(mid)
            matches.append((mid, _clamp_line(item.get("why"), WHY_MAX)))
    return answer, matches


def _public_card(card: dict) -> dict:
    return {k: v for k, v in card.items() if not k.startswith("_")}


def _public_mission(m: dict, why: str) -> dict:
    """What the browser gets for a mission match: the bare mission id (the ``/mission?m=`` deep
    link shape-checks exactly that), a few display fields, and why. Never the summary text."""
    return {
        "id": m["mission_id"],
        "title": m.get("title") or "",
        "state": m.get("state") or "",
        "project_id": m.get("project_id") or "",
        "why": why,
    }


def _result(
    answer: str, matches: list[tuple[str, str]], by_id: dict[str, dict], stage: str
) -> dict:
    sessions = [(mid, why) for mid, why in matches if not _is_mission(by_id[mid])]
    mission_hits = [(mid, why) for mid, why in matches if _is_mission(by_id[mid])]
    return {
        "answer": answer,
        "matches": [{**_public_card(by_id[mid]), "why": why} for mid, why in sessions],
        "mission_matches": [_public_mission(by_id[mid], why) for mid, why in mission_hits],
        "stage": stage,
        "configured": True,
    }


#: The requests whose answers an ask KEPT, in order (#2137 P2): a stage appends its own only once
#: its answer is accepted, so a refine that was cut off or invalid leaves the catalog's last. Read
#: by HQ for its context meter; never part of a result, so the stream route sends nothing of it.
_KEPT: contextvars.ContextVar[list | None] = contextvars.ContextVar("pulse_kept", default=None)


@contextlib.contextmanager
def measure_kept():
    """Collect, in order, the request entries (`review.capture_requests`) of accepted stages."""
    sink: list[dict] = []
    token = _KEPT.set(sink)
    try:
        yield sink
    finally:
        _KEPT.reset(token)


def _keep(captured: list[dict]) -> None:
    sink = _KEPT.get()
    if sink is not None and captured:
        sink.append(captured[-1])


def _unkeep() -> None:
    """The last kept stage's answer was not kept after all: its measurement goes too."""
    sink = _KEPT.get()
    if sink:
        sink.pop()


async def _stage2_refine(
    query: str,
    history: list[dict],
    matches: list[tuple[str, str]],
    by_id: dict[str, dict],
    *,
    turns_max: int | None = HISTORY_TURNS_MAX,
    chars_max: int = HISTORY_TURN_CHARS_MAX,
) -> tuple[str, list[tuple[str, str]]] | None:
    """Content confirmation: gather each top candidate's transcript+live tail and make ONE
    refine call. Returns the refined ``(answer, matches)`` or ``None`` when Stage 2 could
    not run / failed entirely (caller keeps the Stage-1 result). Per-candidate gather
    failures (``ReviewError``: adapter-less engine, nothing to review) skip that candidate
    only. A mission candidate (#1069) has no transcript; its content is its bounded
    instruction/brief, already in hand."""
    candidates: list[dict] = []
    session_picks = [(mid, why) for mid, why in matches if not _is_mission(by_id[mid])]
    mission_picks = [(mid, why) for mid, why in matches if _is_mission(by_id[mid])]
    for mid, why in mission_picks[:STAGE2_MISSION_CANDIDATES]:
        candidates.append(
            {
                "id": mid,
                "kind": "mission",
                "title": str(by_id[mid].get("title") or "")[:TITLE_MAX],
                "catalog_reason": why,
                "mission_brief": str(by_id[mid].get("_summary") or ""),
            }
        )
    for mid, why in session_picks[:STAGE2_CANDIDATES]:
        try:
            tail, _ = await asyncio.to_thread(review.gather_input, mid, STAGE2_TAIL_CHARS)
        except review.ReviewError:
            continue  # this candidate has no reviewable content — never poisons the rest
        candidates.append(
            {
                "id": mid,
                "kind": "session",
                "title": str(by_id[mid].get("title") or "")[:TITLE_MAX],
                "catalog_reason": why,
                "transcript_tail": tail,
            }
        )
    if not candidates:
        return None
    user = {"question": query, "candidates": candidates}
    try:
        with hq_usage.hq_call(), review.capture_requests() as captured:  # #1531, #2137 P2
            obj = await review.complete_json(
                [
                    {"role": "system", "content": prompts.effective("ask_verify")},
                    # Sanitized AT the sink, not upstream: bound_history's role gate (user /
                    # assistant only) is what keeps client-supplied turns from smuggling in a
                    # system message, and applying it here means that fact is readable from the
                    # call site — by a reviewer and by the registry ratchet. It is idempotent, so
                    # re-running it on already-bounded turns is free.
                    *bound_history(history, turns_max=turns_max, chars_max=chars_max),
                    {"role": "user", "content": json.dumps(user)},
                ]
            )
    except review.NotConfiguredError:
        raise  # config can't vanish mid-ask in practice, but never mask it as a degrade
    except review.ReviewError:
        return None  # total Stage-2 failure → the Stage-1 answer stands
    answer, refined = _validate_matches(obj, {c["id"] for c in candidates})
    _keep(captured)  # accepted: the refined result is this request's
    return answer, refined


async def ask_events(
    query: str,
    history: object = None,
    *,
    working_keys: set[str] | None = None,
    scope: tuple[set[str], str] | None = None,
    candidates: list[str] | None = None,
    turns_max: int | None = HISTORY_TURNS_MAX,
    chars_max: int = HISTORY_TURN_CHARS_MAX,
) -> AsyncIterator[dict]:
    """One ask, as the events it passes through (#1171); :func:`ask` is its last event.

    ``{"type": "progress", "step": "catalog", "sessions": N, "missions": M}`` before Stage 1,
    ``{"type": "answer", "final": False, **result}`` with the Stage-1 answer the moment it exists
    (only when Stage 2 will run), ``{"type": "progress", "step": "content", "candidates": K}``
    before Stage 2, and exactly one ``{"type": "answer", "final": True, **result}`` last. The
    final result is the same dict :func:`ask` returns — ``ask`` IS this generator's last event,
    so the two routes cannot drift apart.

    The model calls stay what they were: two non-streaming JSON-mode completions. What streams is
    the pipeline, which is where the waiting is — the Stage-1 answer no longer sits behind the
    transcript reads and the second call. Raises exactly what :func:`ask` raises.
    """
    # Check config BEFORE any FS work so the unconfigured 409 stays instant (and the
    # "empty catalog → 0 calls" path still surfaces an unconfigured endpoint honestly).
    # `_require_config` is review's own gate — the single source of truth for "configured".
    review._require_config()
    turns = bound_history(history, turns_max=turns_max, chars_max=chars_max)
    catalog, mission_catalog = await asyncio.gather(
        asyncio.to_thread(build_catalog, working_keys=working_keys), _mission_catalog()
    )
    if scope is not None:
        # A MISSION'S OWN QUESTION (#1213): only that mission and the sessions it holds are
        # candidates. Asked "what is the decision?" inside a mission, the fleet-wide catalog
        # answered with an unrelated session's decision — the retrieval was right about the
        # fleet and wrong about the question.
        keys, mission_id = scope
        catalog = [c for c in catalog if c.get("id") in keys]
        mission_catalog = [m for m in mission_catalog if m.get("mission_id") == mission_id]
    elif candidates is not None:
        # HQ's fallback after the session index found no literal hit (#2373): the model reranks
        # only these scoped candidates, in the index's order, instead of its own keyword slice.
        order = {k: i for i, k in enumerate(candidates)}
        catalog = sorted((c for c in catalog if c.get("id") in order), key=lambda c: order[c["id"]])
    if not catalog and not mission_catalog:
        yield {
            "type": "answer",
            "final": True,
            "answer": "No sessions found yet — start one and ask again.",
            "matches": [],
            "mission_matches": [],
            "stage": "empty",
            "configured": True,
        }
        return
    now = time.time()
    slice_, hits = _prefilter_hits(catalog, query)
    mission_slice, mission_hits = _prefilter_hits(mission_catalog, query, MISSION_SLICE_MAX)
    yield {
        "type": "progress",
        "step": "catalog",
        "sessions": len(slice_),
        "missions": len(mission_slice),
        # Keyword hits among them (#2028); the rest is recency padding.
        "hits": hits,
        "mission_hits": mission_hits,
    }
    by_id = {c["id"]: c for c in (*slice_, *mission_slice)}
    user = {
        "question": query,
        "catalog": [
            *(_mission_entry(m, now) for m in mission_slice),
            *(_catalog_entry(c, now) for c in slice_),
        ],
    }
    with hq_usage.hq_call(), review.capture_requests() as captured:  # #1531, #2137 P2
        obj = await review.complete_json(
            [
                {"role": "system", "content": prompts.effective("ask_catalog")},
                *bound_history(turns, turns_max=turns_max, chars_max=chars_max),
                {"role": "user", "content": json.dumps(user)},
            ]
        )
    answer, matches = _validate_matches(obj, set(by_id))
    _keep(captured)  # accepted: until a refine is accepted too, the answer is this request's
    # The grounding floor (#2016), applied HERE so the provisional answer below, the Stage-2
    # candidate set, the Stage-1 fallback and the final answer all pass through the one filter.
    # A scoped ask is exempt: the operator already chose the candidates (#1213).
    if scope is None:
        grounded = _grounded(matches, by_id, _grounding_keywords(query, turns))
        if len(grounded) < len(matches):
            # The model's line described what it picked, the dropped candidate included.
            answer = GROUNDED_ANSWER if grounded else NO_MATCH_ANSWER
        matches = grounded
    if not matches:
        yield {"type": "answer", "final": True, **_result(answer, [], by_id, "catalog")}
        return
    yield {"type": "answer", "final": False, **_result(answer, matches, by_id, "catalog")}
    yield {
        "type": "progress",
        "step": "content",
        "candidates": min(
            sum(1 for mid, _ in matches if not _is_mission(by_id[mid])), STAGE2_CANDIDATES
        )
        + min(sum(1 for mid, _ in matches if _is_mission(by_id[mid])), STAGE2_MISSION_CANDIDATES),
    }
    refined = await _stage2_refine(
        query, turns, matches, by_id, turns_max=turns_max, chars_max=chars_max
    )
    if refined is None:
        yield {"type": "answer", "final": True, **_result(answer, matches, by_id, "catalog")}
        return
    answer2, matches2 = refined
    # A refine that verified but returned no usable answer keeps the Stage-1 line — unless it
    # also kept no match, when that line is about candidates it has just rejected (#2016).
    if not answer2:
        if matches2:
            _unkeep()  # the Stage-1 line is kept: so is its measurement (#2137 P2)
        answer2 = answer if matches2 else NO_MATCH_ANSWER
    yield {"type": "answer", "final": True, **_result(answer2, matches2, by_id, "content")}


async def ask(
    query: str,
    history: object = None,
    *,
    working_keys: set[str] | None = None,
    on_event: Callable[[dict], None] | None = None,
    scope: tuple[set[str], str] | None = None,
    candidates: list[str] | None = None,
    turns_max: int | None = HISTORY_TURNS_MAX,
    chars_max: int = HISTORY_TURN_CHARS_MAX,
) -> dict:
    """One ask: catalog ranking, then transcript-tail confirmation for the top picks.

    Returns ``{"answer", "matches": [PulseCard + "why", …], "mission_matches": [{id, title,
    state, project_id, why}, …], "stage", "configured": True}``
    with ``stage`` ∈ ``empty`` (no catalog → 0 LLM calls) / ``catalog`` (Stage-1 only) /
    ``content`` (Stage-2 confirmed). Raises :class:`review.NotConfiguredError` when the
    endpoint isn't configured (route → 409) and :class:`review.ReviewError` when Stage 1
    fails (route → 502) — a chat has no useful non-LLM fallback, unlike a Pulse scan.

    The last event of :func:`ask_events`, without its event fields. ``on_event`` is handed every
    event BEFORE that one — the progress steps and the provisional Stage-1 answer — so a caller
    that is not a stream route (a mission turn, #1224) can show the same pipeline without a second
    copy of it.
    """
    final: dict | None = None
    async for ev in ask_events(
        query,
        history,
        working_keys=working_keys,
        scope=scope,
        # The client-supplied history of the transient Ask keeps the default clamp; HQ's own
        # stored conversation, already within its budget, passes its larger limits (#2137 P2).
        turns_max=turns_max,
        chars_max=chars_max,
        candidates=candidates,
    ):
        if ev["type"] == "answer" and ev["final"]:
            final = {k: v for k, v in ev.items() if k not in ("type", "final")}
        elif on_event is not None:
            on_event(ev)
    if final is None:  # unreachable: ask_events ends on a final answer or raises
        raise review.ReviewError("the question ended without an answer")
    return final
