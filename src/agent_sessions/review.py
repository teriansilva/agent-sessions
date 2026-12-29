"""AI session review engine (#356).

One bounded, non-streaming chat completion per review against the user-configured
OpenAI-compatible endpoint (prefs `ai_review` block) — up to three requests on the wire when
the endpoint rejects an optional field and the ordered degrade in ``_post_chat`` has to isolate
which one (#841); a cooperating endpoint costs exactly one. The input has four parts (#611): a
bounded ``## Session`` context header naming the engine and the agent's last-output age; the
engine's saved transcript (via the engine-agnostic ``transcript`` adapters, resolved through
``engines.logical_key`` so a reconciled placeholder still finds its store); the current
terminal SCREEN (via the narrow ``scrollback.live_tail_text`` accessor — never the ring
globals — which replays the ring onto a grid rather than merely stripping its escapes); and
any unsent compose-box draft. Only the transcript is elastic: it is tail-trimmed so the whole
body fits ``max_input_chars`` while every section keeps its heading. The context header sits
OUTSIDE both that budget and the fingerprint, because it carries a clock. The response must be
JSON shaped as ``{"summary", "title", "intervention_required", "reason"}``; a server-owned
shape guard + length caps treat the model output strictly as data (no tool calls, no actions).

Fail-soft contract (#356 staleness semantics): ANY failure — endpoint down, timeout, bad
JSON, empty input — raises :class:`ReviewError` and persists no result, so the last good
result (and its ``reviewed_at`` stale age) survives instead of a failure masquerading as a
fresh review. The one write a failure makes is ``review_failed_at`` (#1020, after the input was
read), so the structured assessment can be projected as stale rather than current. The API key
never appears in errors or logs; callers surface ``str(exc)``.

The reply also carries a bounded structured assessment (#1020, ``assessment.py``) — current state,
blocker, decision needed, task and constraints — in the SAME call. The review input adds the
user's messages that fall outside the transcript tail (``gather_review_input``), so a long
session's opening request and mid-session corrections still reach it.

The periodic scheduler lives in ``ai_review_loop`` (#356 Phase 2); this module stays
deliberately scheduler-free.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import hashlib
import json
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import httpx

from . import (
    ai_providers,
    assessment,
    error_text,
    hq_usage,
    metadata,
    model_waits,
    prefs,
    prompts,
    rate_wait,
    review_commit,
    scrollback,
    template_secrets,
    transcript,
)
from .error_text import said, said_around, said_with

# Output field caps — server-owned, applied AFTER parsing so an over-long model reply is
# truncated rather than rejected (the shape is the contract; the length is hygiene).
SUMMARY_MAX = 200
TITLE_MAX = 120
REASON_MAX = 280

# How much of the rendered terminal screen to feed the model (chars). Bounded separately from
# max_input_chars so a chatty terminal can't crowd out the transcript.
LIVE_TAIL_CHARS = 4000


def _screen_budget(max_input_chars: int) -> int:
    """The screen CONTENT's share of ``max_input_chars``: at most ``LIVE_TAIL_CHARS``, and never
    so much that the section (heading included) exceeds half the payload. The cap alone was not
    enough to keep the promise above — with the pref at its 1 000-char floor, a 4 000-char screen
    consumed the whole payload and the transcript was truncated out of it entirely, heading and
    all. The heading is deducted here so ``_assemble`` can guarantee its total by construction."""
    return max(0, min(LIVE_TAIL_CHARS, max_input_chars // 2 - len(_LIVE_TAIL_SECTION)))


# Recap (#481): a SECOND review pass over the WHOLE-session transcript producing a
# chronological "what happened" brief for the session-brief modal. Output capped
# server-side; input bounded to a wider budget than the tail review (head+tail sampled when
# over) so the opening phases of a long session aren't lost.
RECAP_MAX = 1500
RECAP_INPUT_CHARS = 16000


def recap_input_chars(cfg: dict | None = None) -> int:
    """The recap's input budget. The recap sees the WHOLE session (head+tail sampled), so it must
    never get a *narrower* view than the tail review's ``max_input_chars`` — which the bare
    ``RECAP_INPUT_CHARS`` constant did whenever the user raised that pref above 16 000 (its default
    is 24 000, so the recap was the narrower of the two out of the box, contradicting its own
    docstring)."""
    block = cfg if cfg is not None else prefs.get_ai_review()
    try:
        return max(RECAP_INPUT_CHARS, int(block["max_input_chars"]))
    except (KeyError, TypeError, ValueError):
        return RECAP_INPUT_CHARS


# Leading ordinal/bullet glyphs to strip from a recap line (#744). The <ol> in the session brief
# supplies the ordinal, so a model that numbers its steps anyway would render "1. 1. …". Matches
# only a glyph that OPENS the line and is followed by space, so prose like "3.5x faster" or a
# step starting with "-Wall" survives untouched.
_RECAP_LEADING_MARK = re.compile(r"^(?:[-*+•‣▪–—]|\(?\d{1,2}[.)])\s+")


# Hard request timeout for the review completion call. Sized for SLOW LOCAL MODELS
# (#391): ~13 tok/s generation plus prompt processing on multi-thousand-token
# transcripts means real reviews take 40-90s — 30s aborted every one while the
# gateway logged no error. Env-tunable; the floor keeps a typo from zeroing it.
def _timeout_env(name: str, default: float) -> float:
    try:
        return max(10.0, float(os.environ.get(name, "") or default))
    except (TypeError, ValueError):
        return default


def request_timeout(cfg: dict | None = None) -> float:
    """Per-call timeout for the review completion request (#391 follow-up). Resolution:
    the Settings value (prefs ``ai_review.request_timeout``) wins when set, else the
    ``AGENT_SESSIONS_AI_REVIEW_TIMEOUT`` env var, else 120s — floored at 10s everywhere.
    Resolved per call (prefs are read per call by design), so a Settings change applies
    to the next review without a restart."""
    block = cfg if cfg is not None else prefs.get_ai_review()
    pref = block.get("request_timeout")
    if isinstance(pref, int | float) and not isinstance(pref, bool):
        return max(10.0, float(pref))
    return _timeout_env("AGENT_SESSIONS_AI_REVIEW_TIMEOUT", 120.0)


MODELS_TIMEOUT_S = 10.0

# /models proxy cache (#356): tiny TTL so the Settings refresh button stays honest while
# repeated dropdown opens don't hammer the endpoint.
MODELS_CACHE_TTL_S = 60.0
_models_cache: dict[str, tuple[float, list[str]]] = {}

# Test seam: when set, every client this module builds routes through this transport
# (httpx.MockTransport in tests — CI never touches the network).
_TRANSPORT: httpx.AsyncBaseTransport | None = None


class ReviewError(Exception):
    """Fail-soft review failure. The message is operator-safe: it never embeds the API
    key. Review (chat-completion) failures never embed raw endpoint response bodies;
    the /models validation probe is the one exception — it carries a BOUNDED,
    key-redacted extract of the gateway's error text (#382) so Settings can show why
    save-time validation failed."""


class NotConfiguredError(ReviewError):
    """The ai_review endpoint is not configured (missing base URL / API key)."""


class MalformedReplyError(ReviewError):
    """The endpoint answered, and what it answered was not a JSON object (#1088). A subclass, so
    every existing `except ReviewError` is unchanged; the one caller that must tell a DETERMINISTIC
    bad reply from a transient failure — the objective judge, which does not retry the same output
    after the former — can."""


class InsufficientInputError(ReviewError):
    """The model answered ``{"insufficient": true}`` (``prompts.INSUFFICIENT_CLAUSE``): the
    session shows no work to describe yet. Raised by the shape guard of whichever pass refused, and
    that pass persists nothing: a TAIL refusal aborts the review (no summary, no ``reviewed_at``;
    Review now → 422), while a RECAP refusal is absorbed by ``run_review``'s best-effort recap
    handler — the summary just written stands and the last good recap is kept."""


class EgressRefusedError(NotConfiguredError):
    """The configured provider receives session content and the operator has not acknowledged
    that for this provider + origin (#1657). A `NotConfiguredError`, because to every caller it
    means the same thing — the endpoint is not usable yet — and routes already answer that 409."""


class ModelsUnsupportedError(ReviewError):
    """The endpoint answered but cannot list models (404/405, or a body that is not a model
    list) — distinct from a rejection, because the URL and key can still be right (#956)."""


def _client(timeout: float) -> httpx.AsyncClient:
    # trust_env=False (Hermes on PR #367): httpx defaults to honoring ambient
    # HTTP_PROXY/HTTPS_PROXY/ALL_PROXY env vars, which would silently route the
    # operator's Bearer API key through whatever proxy the host environment has
    # configured. The AI endpoint is operator-provided and explicit — never proxy it.
    return httpx.AsyncClient(timeout=timeout, transport=_TRANSPORT, trust_env=False)


def _require_config() -> dict:
    try:
        # A pre-#1671 block is migrated first: lazily, under the lock, failing closed.
        cfg = prefs.get_ai_review_migrated()
    except prefs.LegacyMigrationError as e:
        raise EgressRefusedError(error_text.of(e)) from None
    if not str(cfg["base_url"]).strip() or not cfg["api_key"]:
        raise NotConfiguredError(
            said(
                "AI review endpoint is not configured",
                "errorsAiReview.review.aiReviewEndpointConfigured",
            )
        )
    _require_egress(cfg)
    if ai_providers.is_auto(cfg):
        # Model "Auto" (#1657): the provider's recommended model, followed through its own list
        # when one has been seen (`_post_chat` refreshes it the first time).
        cfg = {
            **cfg,
            "model": ai_providers.auto_model(cfg, ai_providers.fingerprint(cfg["api_key"])),
        }
    return cfg


def _require_egress(cfg: dict) -> None:
    """The egress gate (#1657): nothing — no completion, no model list — goes to a provider that
    receives session content without the operator's acknowledgement for it.

    A config resolved from a pre-#1671 block (`schema` < 2: the API chat agent's snapshot, say)
    runs the legacy migration first and is judged by the ack it wrote — which only ever names the
    stored provider and origin, so a snapshot pointing anywhere else is still refused."""
    if (
        cfg.get("schema", prefs.AI_REVIEW_SCHEMA) < prefs.AI_REVIEW_SCHEMA
        and ai_providers.egress_violation(cfg) is not None
    ):
        try:
            stored = prefs.get_ai_review_migrated()
        except prefs.LegacyMigrationError as e:
            raise EgressRefusedError(error_text.of(e)) from None
        cfg = {**cfg, "egress_ack": stored.get("egress_ack"), "schema": stored.get("schema")}
    why = ai_providers.egress_violation(cfg)
    if why is not None:
        raise EgressRefusedError(why)


def _headers(cfg: dict) -> dict[str, str]:
    return {"Authorization": f"Bearer {cfg['api_key']}"}


def _base(cfg: dict) -> str:
    return str(cfg["base_url"]).strip().rstrip("/")


# --- input assembly ------------------------------------------------------------------


def _turns(key: str, aliases: dict[str, str] | None = None) -> list:
    """The engine's saved conversation as `transcript.Turn`s. Fail-soft: any error → []."""
    try:
        from . import engines

        prov, native = engines.parse_key(engines.logical_key(key, aliases))
    except Exception:
        return []
    adapter = transcript.adapter_for(prov.engine_id)
    if adapter is None:
        return []
    try:
        got = adapter(native, Path.home())
        # Keep the reader's truncation flag (#1020): coverage must not claim a whole history the
        # reader never returned.
        return transcript.tagged_turns(list(got), transcript.was_truncated(got))
    except Exception:
        return []


def last_words(key: str, max_chars: int = 1500) -> str:
    """The session's LAST assistant message, plain text, at most ``max_chars``. Blocking.

    What the Ask page's details show as "the session's last words" (#1086 Phase 3): the agent's
    own final message from its transcript, never the screen, capped from the END so the question
    it asked survives. "" when there is no transcript or no assistant text yet.
    """
    for t in reversed(_turns(key, _load_aliases())):
        text = (t.text or "").strip()
        if t.role == "assistant" and t.kind == "text" and text:
            return text if len(text) <= max_chars else "…" + text[-max_chars:]
    return ""


def _plain_transcript(key: str, aliases: dict[str, str] | None = None) -> str:
    """The engine's saved conversation rendered as plain text (no ANSI). Fail-soft: any
    adapter/parse error → "" (live-tail-only review).

    ``key`` is the session's PHYSICAL key — for codex / opencode / antigravity that is the
    ``new-<uuid>`` placeholder the master was launched under, which ``parse_key`` rejects. Map
    it to the id the engine's own transcript store uses (#611) or every in-app-created session
    on those engines reviews with an empty transcript, on nothing but its terminal screen.
    """
    return _render(_turns(key, aliases))


def _render(turns: list) -> str:
    """Turns as the plain text every prompt reads: one ``<role>[/<kind>]: <text>`` line each, so a
    tool result (``tool/result``) can never read as something the user typed."""
    lines: list[str] = []
    for t in turns:
        text = (t.text or "").strip()
        if not text:
            continue
        label = t.role if t.kind == "text" else f"{t.role}/{t.kind}"
        lines.append(f"{label}: {text}")
    return "\n".join(lines)


# Live-screen framing (#560 pending-draft rule, re-worded for the #611 renderer).
#
# The section below is now a RENDERED SNAPSHOT of the terminal grid (`scrollback.live_tail_text`
# replays the ring through `vtscreen`), not a strip of raw bytes. The old wording — "any text in
# the input line may be an UNSENT DRAFT the user is still typing" — was written for that byte
# soup and actively primed the failure it was meant to prevent: handed the debris a repainting
# spinner leaves behind, the model dutifully reported that the agent was "typing random
# characters". Describe what the section actually is, and keep the one caveat that is still
# true: the agent's input box holds text that has not been submitted yet.
_LIVE_TAIL_SECTION = (
    "## Terminal screen (rendered snapshot of what is on screen right now)\n"
    "This is the current frame of the agent's terminal, not a log of finalized history. Text "
    "sitting in the agent's input box has NOT been submitted — treat it as PENDING intent, "
    "never as work the agent has already done. Progress spinners, status bars and box-drawing "
    "borders are the agent's own chrome, not output it produced.\n"
)

# Session-context framing (#611). The payload used to be a transcript and a screen with no
# statement of what they belonged to: the model was never told which engine it was reading, so
# it could not know that codex's `Working ·` status line is chrome rather than a literal word,
# and it had no ground truth for idleness — the session whose review read "Idle: agent appears
# to be typing random characters" had emitted bytes milliseconds earlier. These are facts the
# app already holds; they cost three lines and they anchor `intervention_required`.
_ACTIVITY_FRESH_S = 5.0

# The header sits OUTSIDE `max_input_chars` rather than eating into it, so this bounds it
# instead. Deducting it from the body budget would be worse than it looks: the header embeds a
# last-output age whose DIGIT COUNT grows with the age ("0s" → "1234s"), so the body's
# truncation point — and therefore its fingerprint — would drift purely with the clock, and
# every session would look permanently changed. A fixed ceiling here keeps the payload bounded
# at `max_input_chars + SESSION_CONTEXT_MAX` while the hashed body stays clock-independent.
SESSION_CONTEXT_MAX = 200


def _session_context(key: str, phys_key: str, aliases: dict[str, str] | None = None) -> str:
    """A short, bounded ``## Session`` header: which engine produced the transcript + screen
    below, and how long ago the agent last wrote a byte. Fail-soft: an unresolvable key or an
    unobserved session simply omits the field it can't state. Never part of the fingerprint —
    see ``gather_input``."""
    lines: list[str] = []
    with contextlib.suppress(Exception):
        from . import engines

        prov, _ = engines.parse_key(engines.logical_key(key, aliases))
        lines.append(f"- agent: {prov.engine_id}")
    last = scrollback.get_last_output_at(phys_key)
    if last is not None:
        age = max(0.0, time.time() - last)
        state = "RUNNING (producing output right now)" if age < _ACTIVITY_FRESH_S else "quiet"
        lines.append(f"- last terminal output: {age:.0f}s ago — the agent is {state}")
    if not lines:
        return ""
    return ("## Session\n" + "\n".join(lines))[:SESSION_CONTEXT_MAX]


# How much of the compose-box draft to feed the model — bounded SEPARATELY from the PTY tail so a
# long draft can't crowd out the transcript.
PENDING_DRAFT_MAX = 2000

_TRANSCRIPT_TAIL_HEADING = "## Transcript (tail)\n"
_TRANSCRIPT_FULL_HEADING = "## Transcript (full)\n"
_DRAFT_HEADING = (
    "## Pending draft (UNSENT — the user is still composing this in the app; it has NOT been "
    "sent to the agent)\n"
)


def _draft_budget(max_input_chars: int) -> int:
    """The draft's share of ``max_input_chars`` — at most ``PENDING_DRAFT_MAX``, and never more
    than a fifth of the payload. Without this the draft was bounded only by its own constant, so a
    2 000-char draft against the pref's 1 000-char floor filled the whole body; the joined text was
    then tail-truncated, which sheared off EVERY heading — including the draft's own "UNSENT"
    label. Unsent text arriving unlabeled is exactly the failure #560 added the label to prevent."""
    return max(0, min(PENDING_DRAFT_MAX, max_input_chars // 5 - len(_DRAFT_HEADING)))


def _section(heading: str, content: str, budget: int, *, keep: str = "tail") -> str | None:
    """A headed section fitted into ``budget`` TOTAL characters, or ``None`` when the budget
    cannot hold the heading plus at least one character of content. A section is therefore always
    complete and always labeled: it is never half a heading, and content is trimmed rather than
    the label. ``keep`` selects which end of over-long content survives."""
    if not content:
        return None
    room = budget - len(heading)
    if room <= 0:
        return None
    body = content[-room:] if keep == "tail" else content[:room]
    return heading + body


def _pending_draft_section(key: str, budget: int, meta: metadata.SessionMeta | None = None) -> str:
    """The session's unsent compose-box draft (#477 ``SessionMeta.draft``) rendered as a clearly
    labeled PENDING section, or ``""`` when there is none. Fail-soft: any metadata error → "" (a
    draft is advisory context, never a reason to fail a review). Only the already-sanitized draft
    text + attachment names stored in the sidecar are used — no blobs, no extra file reads."""
    if meta is None:
        try:
            index = metadata.load()
            meta = index.get(metadata.resolve_in(key, index, _load_aliases()))
        except Exception:
            return ""
    if meta is None or not metadata.has_draft(meta):
        return ""
    d = meta.draft or {}
    text = str(d.get("text", "")).strip()
    names = [
        str(a.get("name", "")).strip()
        for a in (d.get("attachments") or [])
        if isinstance(a, dict) and str(a.get("name", "")).strip()
    ]
    body: list[str] = []
    if text:
        body.append(text)
    if names:
        body.append("attachments: " + ", ".join(names))
    if not body:
        return ""
    # Keep the HEAD of a long draft — what the user started typing — and drop the section whole
    # if the budget cannot carry its label. Unlabeled unsent text is worse than no draft at all.
    return (
        _section(_DRAFT_HEADING, "\n".join(body), budget + len(_DRAFT_HEADING), keep="head") or ""
    )


def _physical(key: str, aliases: dict[str, str] | None = None) -> str:
    """The physical key ``key``'s live resources (ring, lock, socket) are under. Fail-soft."""
    try:
        from . import engines

        return engines.physical_key(key, aliases)
    except Exception:
        return key


def transcript_tail(key: str, max_chars: int) -> str:
    """The END of the engine's saved conversation, plain text, at most ``max_chars``. Blocking.

    TRANSCRIPT ONLY — unlike :func:`gather_input`, which assembles the transcript WITH the live
    screen and any unsent compose draft. A caller that promised not to read the screen (the
    decision pass with prompt recognition off, #1086 review 5180) must use this, never the
    gatherer. Fail-soft: no transcript → "".
    """
    return (
        _plain_transcript(key, _load_aliases())[-max(0, int(max_chars)) :] if max_chars > 0 else ""
    )


def _load_aliases() -> dict[str, str]:
    """The placeholder→real alias map, fail-soft. Callers inside a sweep should load it once
    and thread it through rather than re-reading the sidecar per session."""
    try:
        return metadata.load_aliases()
    except Exception:
        return {}


def _with_context(key: str, phys_key: str, body: str, aliases: dict[str, str] | None) -> str:
    header = _session_context(key, phys_key, aliases)
    return f"{header}\n\n{body}" if header else body


def judge_sources(key: str, transcript_max: int, screen_max: int) -> tuple[str, str, bool]:
    """``(transcript_tail, screen, has_transcript)`` for one session — the objective judge's input
    (#1088), from the same readers `gather_input` uses, but kept APART rather than assembled.

    The judge needs them separate for two reasons: every quote it returns must be verified against
    the one source it names, and its fingerprint must hash the transcript and NOT the screen of an
    agent that keeps a transcript (a spinner or a clock moves the screen of an idle session).
    ``has_transcript`` says whether this engine registers a transcript adapter at all — `shell`
    does not, and then the screen is the evidence. Fail-soft like its siblings.
    """
    phys_key = _physical(key)
    aliases = _load_aliases()
    transcript_text = _plain_transcript(key, aliases)
    # FAIL CLOSED (#1088 review): an engine that cannot be resolved is assumed to KEEP a transcript,
    # so its screen stays context and never becomes evidence on its own.
    has_transcript = True
    with contextlib.suppress(Exception):
        from . import engines

        prov, _ = engines.parse_key(engines.logical_key(key, aliases))
        has_transcript = transcript.adapter_for(prov.engine_id) is not None
    screen = scrollback.live_tail_text(phys_key, screen_max) if screen_max > 0 else ""
    tail = transcript_text[-transcript_max:] if transcript_max > 0 else ""
    return tail, screen or "", has_transcript


def keeps_transcript(key: str) -> bool:
    """Does ``key``'s engine keep a transcript (register a transcript adapter)?

    Read off the key's ENGINE PREFIX rather than through ``parse_key``, because the case that
    matters is a just-launched ``<engine>:new-<uuid>`` placeholder with no alias yet, which
    ``parse_key`` rejects. FAIL CLOSED: anything unresolvable — including a bare, unprefixed id
    (the pre-multi-engine form, which only a transcript-keeping engine ever used) — is assumed to
    keep one, like :func:`judge_sources`.
    """
    if ":" not in key:
        return True
    engine_id = key.split(":", 1)[0]
    try:
        return transcript.adapter_for(engine_id) is not None
    except Exception:
        return True


def gather_input(
    key: str,
    max_input_chars: int,
    aliases: dict[str, str] | None = None,
    *,
    require_transcript: bool = False,
) -> tuple[str, str]:
    """Build ``(review_input, fingerprint)`` for a session: a session-context header, the
    transcript tail, the rendered terminal screen, and any unsent compose-box draft — with the
    body tail-truncated to ``max_input_chars``. The screen goes through the bounded
    ``scrollback.live_tail_text`` accessor; the transcript through the engine adapters, resolved
    to the engine's own id (#611). The screen and the draft are framed as PENDING (#560) so a
    typed-but-unsent instruction is never read as completed work. Raises :class:`ReviewError`
    when there is nothing at all to review (no transcript adapter output AND no observed PTY
    output — a draft alone is supplementary). With ``require_transcript`` it also raises for an
    engine that keeps a transcript but has none yet: the background sweep passes it, because a
    session reviewed before its first turn is reviewed on the agent's splash screen, and the model
    writes a brief about its own missing input ("no prior context available") that then stands
    until a later sweep reaches the session again. ``shell`` keeps no transcript, so its screen
    is always its evidence.

    The fingerprint is a hash of the assembled input — it changes exactly when the reviewable
    content changes, the property the Phase-2 scheduler's change-detection needs (timestamp quirks
    don't move it). The compose-box draft (#560) is deliberately part of that input, so editing a
    pending draft DOES move the fingerprint and re-triggers review — the one intentional exception
    to "metadata-only writes don't move it."

    The ``## Session`` context header (#611) is deliberately OUTSIDE the fingerprint and outside
    the truncation budget. It carries a last-output *age*, which by construction changes on every
    sweep — hashing it would mark every session permanently changed and re-review the whole
    registry forever. It is prepended after the hash so it also can never be the thing that falls
    off the front when the body is truncated.
    """
    return _gather(key, max_input_chars, aliases, require_transcript=require_transcript)


@dataclass(frozen=True)
class _Source:
    """One local read shared by the two projections of a sweep candidate."""

    turns: list
    text: str
    meta: metadata.SessionMeta
    screen: str
    screen_budget: int


@dataclass(frozen=True)
class Attempt:
    """Only bounded input survives selection. Rebuild it after a spacing wait."""

    read_at: float
    text: str
    fingerprint: str
    info: dict
    recap: tuple[str, str] | None = None


def prepare(
    key: str, cfg: dict, aliases: dict[str, str], meta: metadata.SessionMeta, *, title_only: bool
) -> Attempt:
    """Prepare a fresh tail, plus the recap only when the tail can be skipped.

    A tail model call may take minutes. If one is due, leave the recap read until its
    result has been stored, as for a manual review.
    """
    read_at = time.time()
    budget = int(cfg["max_input_chars"])
    turns = _turns(key, aliases)
    screen_budget = _screen_budget(budget)
    source = _Source(
        turns,
        _render(turns),
        meta,
        scrollback.live_tail_text(_physical(key, aliases), screen_budget),
        screen_budget,
    )
    info = {}
    text, fp = gather_review_input(
        key, budget, aliases, require_transcript=True, info=info, _source=source
    )
    recap = None
    if not title_only and fp == meta.review_fingerprint:
        try:
            recap = gather_recap_input(key, recap_input_chars(cfg), aliases, _source=source)
        except ReviewError:
            pass  # An unreadable recap never forces a review on its own.
    return Attempt(read_at, text, fp, info, recap)


def gather_review_input(
    key: str,
    max_input_chars: int,
    aliases: dict[str, str] | None = None,
    *,
    require_transcript: bool = False,
    info: dict | None = None,
    _source: _Source | None = None,
) -> tuple[str, str]:
    """:func:`gather_input` as the session REVIEW reads it (#1020): the same sections, plus the
    user messages that fall outside the transcript tail.

    The tail alone loses what the user asked for and every later correction once a session runs
    long — measured on #1020, a 132 000-character history kept neither the opening request nor a
    mid-session "keep deployment on hold" in its 24 000-character input. Those messages are what
    the structured assessment's ``task`` and ``constraints`` are made of, so the review gets them
    in a labelled section of their own (`_earlier_user_section`). A session short enough for its
    tail to hold every user message gets no such section, and its input — and fingerprint — are
    byte-identical to :func:`gather_input`'s.

    ``info``, when given, is filled with what the assessment record needs and the text cannot
    say: ``coverage`` (what the input holds), ``sources`` (section text, for quote checks) and
    ``latest_source_at``. Both the background sweep and :func:`run_review` call this, so change
    detection and the review hash the same input.
    """
    return _gather(
        key,
        max_input_chars,
        aliases,
        require_transcript=require_transcript,
        earlier_user=True,
        info=info,
        source=_source,
    )


def _gather(
    key: str,
    max_input_chars: int,
    aliases: dict[str, str] | None,
    *,
    require_transcript: bool = False,
    earlier_user: bool = False,
    info: dict | None = None,
    source: _Source | None = None,
) -> tuple[str, str]:
    if aliases is None:
        aliases = _load_aliases()
    phys_key = _physical(key, aliases)
    if source is None:
        turns = _turns(key, aliases)
        transcript_text = _render(turns)
        live_text = scrollback.live_tail_text(phys_key, _screen_budget(max_input_chars))
    else:
        turns, transcript_text, live_text = source.turns, source.text, source.screen
    if not transcript_text and not live_text:
        raise ReviewError(
            said(
                "nothing to review: no transcript and no live terminal output",
                "errorsAiReview.review.nothingReviewTranscriptLive",
            )
        )
    if require_transcript and not transcript_text and keeps_transcript(key):
        raise ReviewError(
            said(
                "nothing to review yet: the conversation has no turn",
                "errorsAiReview.review.nothingReviewYetConversation",
            )
        )
    coverage: dict = {}
    body = _assemble(
        key,
        max_input_chars,
        transcript_text,
        _TRANSCRIPT_TAIL_HEADING,
        live_text,
        keep_transcript="tail",
        earlier_user=_user_entries(turns) if earlier_user else None,
        coverage=coverage,
        meta=source.meta if source else None,
    )
    if transcript.was_truncated(turns):
        # The reader kept only the newest records (#1020 review finding 5): whatever the body
        # holds, the history before them never reached it, so neither can read as complete.
        if coverage.get("transcript") == "complete":
            coverage["transcript"] = "tail"
        if "operator_messages" in coverage:
            coverage["operator_messages"] = "partial"
    fingerprint = hashlib.sha256(body.encode("utf-8", "replace")).hexdigest()
    if info is not None:
        stamps = [t.ts for t in turns if isinstance(getattr(t, "ts", None), int | float)]
        latest = max(stamps) if stamps else None
        if not keeps_transcript(key):
            latest = scrollback.get_last_output_at(phys_key)
        info["coverage"] = coverage
        info["latest_source_at"] = latest
        info["sources"] = {
            "transcript": coverage.pop("_transcript_text", ""),
            "screen": live_text or "",
            "operator": coverage.pop("_operator_text", []),
        }
    coverage.pop("_transcript_text", None)
    coverage.pop("_operator_text", None)
    return _with_context(key, phys_key, body, aliases), fingerprint


# The earlier-user-messages section (#1020). Bounded as a fixed share like the screen and the
# draft, so the transcript tail stays the elastic part.
EARLIER_USER_MAX = 3000
EARLIER_USER_MESSAGE_MAX = 600
_EARLIER_USER_HEADING = (
    "## Earlier user messages (recorded as user messages in the transcript, before the tail "
    "below; oldest first — a later message supersedes an earlier one)\n"
)


def _earlier_user_budget(max_input_chars: int) -> int:
    return max(0, min(EARLIER_USER_MAX, max_input_chars // 6))


def _user_lines(turns: list) -> list[str]:
    """Every user TEXT turn, rendered exactly as `_render` renders it. A tool result is
    ``role=tool`` in every canonical reader, so it can never be selected here."""
    out = []
    for t in turns:
        text = (t.text or "").strip()
        if t.role == "user" and t.kind == "text" and text:
            out.append(f"user: {text}")
    return out


def _user_entries(turns: list) -> list[tuple[int, str]]:
    """``(offset, line)`` for every user TEXT turn: the line as ``_render`` renders it and where it
    starts in ``_render(turns)``. The offset is what lets the earlier section ask "is this TURN in
    the tail", rather than "does this text occur somewhere in the tail" (#1020 review finding 2:
    a short "no" occurs inside a later "no worries, ship it" and was dropped as already shown)."""
    out: list[tuple[int, str]] = []
    pos = 0
    for t in turns:
        text = (t.text or "").strip()
        if not text:
            continue
        line = f"{t.role if t.kind == 'text' else f'{t.role}/{t.kind}'}: {text}"
        if t.role == "user" and t.kind == "text":
            out.append((pos, line))
        pos += len(line) + 1
    return out


def _earlier_user_section(
    entries: list[tuple[int, str]],
    window_start: int,
    budget: int,
    *,
    sources: list[str] | None = None,
) -> tuple[str, str]:
    """``(section, coverage)`` for the user messages the transcript tail will not contain.

    ``entries`` are ``_user_entries``; ``window_start`` is the offset in the rendered transcript
    from which the tail certainly keeps everything (a lower bound on what it keeps). A turn that
    STARTS at or after it is whole in the tail; every earlier one is missing — membership by
    position, never by substring. The missing are offered the opening message first (what the
    session was asked to do),
    then newest-first (what supersedes it), each cut to ``EARLIER_USER_MESSAGE_MAX``; whatever
    does not fit is counted in a marker, never dropped silently. ``coverage`` is ``complete`` when
    every user line reaches the model whole, ``partial`` otherwise, ``none`` with no user line.
    """
    if not entries:
        return "", "none"
    lines = [ln for _off, ln in entries]
    missing = [(i, ln) for i, (off, ln) in enumerate(entries) if off < window_start]
    if not missing:
        return "", "complete"
    # The opening message, then newest-first, STOPPING at the first that does not fit: the kept
    # lines are then the first plus a contiguous newest run, so at most one gap needs a marker,
    # and the marker's room is reserved up front so the section never exceeds its budget.
    marker = "[{n} earlier user message(s) omitted]"
    room = budget - len(_EARLIER_USER_HEADING) - len(marker.format(n=len(lines))) - 1
    chosen: dict[int, str] = {}
    cut = False
    for i, ln in [missing[0], *reversed(missing[1:])]:
        text = ln
        if len(text) > EARLIER_USER_MESSAGE_MAX:
            text = text[: EARLIER_USER_MESSAGE_MAX - 1] + "\u2026"
        if len(text) + 1 > room:
            break
        cut = cut or text != ln
        chosen[i] = text
        room -= len(text) + 1
    if not chosen:
        return "", "partial"
    body: list[str] = []
    run = 0
    for i, _ln in missing:
        if i not in chosen:
            run += 1
            continue
        if run:
            body.append(marker.format(n=run))
            run = 0
        body.append(chosen[i])
    if run:
        body.append(marker.format(n=run))
    complete = len(chosen) == len(missing) and not cut
    if sources is not None:
        sources.extend(chosen.values())
    return _EARLIER_USER_HEADING + "\n".join(body), "complete" if complete else "partial"


def _assemble(
    key: str,
    budget: int,
    transcript_text: str,
    transcript_heading: str,
    live_text: str,
    *,
    keep_transcript: str,
    sample: Callable[[str, int], str] | None = None,
    earlier_user: list[tuple[int, str]] | None = None,
    coverage: dict | None = None,
    meta: metadata.SessionMeta | None = None,
) -> str:
    """Join the body's sections so the total never exceeds ``budget`` **by construction**, and no
    section is ever emitted without its heading.

    The screen and the draft take fixed shares (``_screen_budget`` / ``_draft_budget``); the
    transcript is elastic and takes what remains. A section whose share cannot carry its heading
    plus a character of content is dropped whole rather than sliced. The previous approach — join
    everything, then tail-truncate the result — could shear every heading off the front, leaving
    the model an unlabeled blend of transcript, terminal output, and (worst) the user's UNSENT
    draft, which #560 exists to keep distinguishable from completed work.

    ``earlier_user`` (the review path, #1020) adds the user messages the tail will not reach as a
    third fixed share, placed BEFORE the tail because it is older. ``coverage``, when given, is
    filled with what the body ended up holding.
    """
    sections: list[str] = []
    spent = 0

    screen = _section(_LIVE_TAIL_SECTION, live_text, len(_LIVE_TAIL_SECTION) + len(live_text))
    draft = _pending_draft_section(key, _draft_budget(budget), meta)
    for fixed in (screen, draft):
        if fixed:
            spent += len(fixed) + 2  # + the "\n\n" separator

    earlier, earlier_cov = "", "none"
    operator_sources: list[str] = []
    if earlier_user is not None:
        share = _earlier_user_budget(budget)
        # What the tail keeps at LEAST: its room once the earlier section takes its whole share.
        floor = max(0, budget - spent - share - 2 - len(transcript_heading))
        window_start = len(transcript_text) - min(floor, len(transcript_text))
        earlier, earlier_cov = _earlier_user_section(
            earlier_user, window_start, share, sources=operator_sources
        )
        if earlier:
            spent += len(earlier) + 2
            sections.append(earlier)

    kept = ""
    if transcript_text:
        room = budget - spent
        if sample is not None:
            transcript_text = sample(transcript_text, max(0, room - len(transcript_heading)))
        head = _section(transcript_heading, transcript_text, room, keep=keep_transcript)
        if head:
            sections.append(head)
            kept = head[len(transcript_heading) :]
    if earlier_user is not None and kept:
        # Intersect each real user turn with the actual retained tail. Do not re-parse role
        # labels from text (an assistant or tool can print those), or join across omitted spans.
        tail_start = len(transcript_text) - len(kept)
        operator_sources.extend(
            line[max(0, tail_start - offset) :]
            for offset, line in earlier_user
            if offset + len(line) > tail_start
        )
    if screen:
        sections.append(screen)
    if draft:
        sections.append(draft)
    if coverage is not None:
        if not transcript_text:
            coverage["transcript"] = "none"
        else:
            coverage["transcript"] = "complete" if len(kept) >= len(transcript_text) else "tail"
        if earlier_user is not None:
            coverage["operator_messages"] = earlier_cov
        coverage["screen"] = bool(screen)
        coverage["draft"] = bool(draft)
        coverage["_transcript_text"] = (earlier + "\n" + kept) if earlier else kept
        coverage["_operator_text"] = operator_sources
    return "\n\n".join(sections)


def _head_tail_sample(text: str, max_chars: int) -> str:
    """Bound ``text`` to ``max_chars`` keeping the HEAD and the TAIL — the chronological
    bookends a recap needs — and eliding the middle with a marker. Under the cap the text is
    returned unchanged. Unlike ``gather_input``'s tail-truncation this preserves the opening
    of a long session so the recap can describe how the work started."""
    if len(text) <= max_chars:
        return text
    marker = "\n\n…[middle elided]…\n\n"
    budget = max_chars - len(marker)
    if budget <= 0:
        return text[:max_chars]
    head = budget * 3 // 5
    tail = budget - head
    return text[:head] + marker + text[-tail:]


def gather_recap_input(
    key: str,
    max_chars: int,
    aliases: dict[str, str] | None = None,
    *,
    _source: _Source | None = None,
) -> tuple[str, str]:
    """Build ``(recap_input, fingerprint)`` for a session from the WHOLE saved transcript
    (#481) plus the rendered terminal screen — a wider view than ``gather_input``'s tail so the
    recap can describe the whole session. Bounded by ``_head_tail_sample`` (head+tail when
    over ``max_chars``). Raises :class:`ReviewError` when there is nothing to review. The
    fingerprint hashes the assembled (post-sampling) BODY so the recap regenerates only when
    the content it actually sees changes — its own change-detection, independent of the tail
    review's fingerprint, and (like ``gather_input``) blind to the context header's clock."""
    if aliases is None:
        aliases = _load_aliases()
    phys_key = _physical(key, aliases)
    transcript_text = _source.text if _source else _plain_transcript(key, aliases)
    budget = _screen_budget(max_chars)
    # The escape-strip fallback cuts a different byte window for each budget.
    live_text = (
        _source.screen
        if _source and _source.screen_budget == budget
        else scrollback.live_tail_text(phys_key, budget)
    )
    if not transcript_text and not live_text:
        raise ReviewError(
            said(
                "nothing to recap: no transcript and no live terminal output",
                "errorsAiReview.review.nothingRecapTranscriptLive",
            )
        )
    # Sample the TRANSCRIPT head+tail rather than the joined body: eliding the middle of the
    # joined text could drop the screen's and the draft's headings, the same mislabeling
    # `_assemble` exists to prevent.
    body = _assemble(
        key,
        max_chars,
        transcript_text,
        _TRANSCRIPT_FULL_HEADING,
        live_text,
        keep_transcript="head",
        sample=_head_tail_sample,
        meta=_source.meta if _source else None,
    )
    fingerprint = hashlib.sha256(body.encode("utf-8", "replace")).hexdigest()
    return _with_context(key, phys_key, body, aliases), fingerprint


# --- response parsing ----------------------------------------------------------------

_FENCE_RE = re.compile(r"^\s*```(?:json)?\s*|\s*```\s*$", re.S)


def _extract_json(content: str) -> dict:
    """Tolerant JSON extraction: plain JSON, fenced JSON, or the first JSON object
    embedded in prose. Raises ReviewError when no object can be decoded."""
    s = _FENCE_RE.sub("", content or "").strip()
    for candidate in (s,):
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except (ValueError, TypeError):
            pass
    start = s.find("{")
    if start != -1:
        try:
            obj, _ = json.JSONDecoder().raw_decode(s[start:])
            if isinstance(obj, dict):
                return obj
        except (ValueError, TypeError):
            pass
    raise MalformedReplyError(
        said("review response was not valid JSON", "errorsAiReview.review.reviewResponseValidJson")
    )


def _shape_guard(obj: dict, *, title_only: bool = False) -> dict:
    """Server-owned shape guard + length caps: the model's output is DATA, nothing more.
    Missing/garbage fields fail the review (drop, keep the last good result) rather than
    persisting junk."""
    if obj.get("insufficient") is True:
        raise InsufficientInputError(
            said(
                "nothing to review yet: the session shows no work",
                "errorsAiReview.review.nothingReviewYetSession",
            )
        )
    title = obj.get("title")
    if not isinstance(title, str):
        if title_only:
            raise ReviewError(
                said(
                    "title response missing a string title",
                    "errorsAiReview.review.titleResponseMissingString",
                )
            )
        title = ""
    title = " ".join(title.split())[:TITLE_MAX]
    if title_only:
        return {"title": title}
    summary = obj.get("summary")
    required = obj.get("intervention_required")
    reason = obj.get("reason", "")
    if not isinstance(summary, str) or not summary.strip():
        raise ReviewError(
            said(
                "review response missing a usable summary",
                "errorsAiReview.review.reviewResponseMissingUsable",
            )
        )
    if not isinstance(required, bool):
        raise ReviewError(
            said(
                "review response missing intervention_required",
                "errorsAiReview.review.reviewResponseMissingIntervention",
            )
        )
    if not isinstance(reason, str):
        reason = ""
    summary = " ".join(summary.split())[:SUMMARY_MAX]
    reason = " ".join(reason.split())[:REASON_MAX]
    return {
        "summary": summary,
        "title": title,
        # A clean review CLEARS the badge and its reason (#356): reason only survives
        # alongside required=True.
        "intervention_required": required,
        "reason": reason if required else "",
        # The structured assessment (#1020), still RAW: `assessment.normalize` bounds it against
        # the sections it may quote, which only the caller holds. Absent → None, never an error:
        # the summary contract above stands on its own.
        "assessment": obj.get("assessment"),
    }


# A span the model presents as VERBATIM — parenthesised, quoted, or backticked, and long enough
# to be a quotation of machine output rather than a parenthetical aside. 24 chars keeps "(3 files)"
# and "(PR #741)" out of scope while catching "(OS can't spawn worker thread: Resource temporarily
# unavailable)".
# A span the model presents as VERBATIM — parenthesised, quoted or backticked, and long enough
# to be a quotation of machine output rather than a parenthetical aside. The 24-char floor keeps
# "(3 files)" and "(PR #741)" out of scope while catching "(OS can't spawn worker thread:
# Resource temporarily unavailable)".
_QUOTED_SPAN = re.compile(
    "\\(([^()]{24,}?)\\)"
    '|"([^"]{24,}?)"'
    "|\u2018([^\u2019]{24,}?)\u2019"
    "|\u201c([^\u201d]{24,}?)\u201d"
    "|`([^`]{24,}?)`"
)
_SPAN_TRIM = "\"'\u2018\u2019\u201c\u201d` "


def _flat(text: str) -> str:
    """Case- and whitespace-insensitive form, so a re-wrapped or re-spaced quote still matches."""
    return " ".join(text.lower().split())


def _ungrounded(line: str, haystack: str) -> bool:
    """True when the line quotes something that does not occur in the session's own evidence.

    #755: a recap claimed `Session ended with a crash (OS can't spawn worker thread: Resource
    temporarily unavailable) during a subsequent Explain-this-codebase request`. That session's
    transcript ended `task_complete` and its 22KB screen held no instance of `crash`, `error`,
    `unavailable` or `spawn` — the failure was invented whole. An operator reads this field
    before authorising the actuator to type into a live session, so an invented failure can
    induce an approval they would otherwise refuse.

    A prompt instruction cannot be verified; this can. Deliberately narrow: only spans the model
    *presents as quoted* are checked, because paraphrase is the recap's whole job and demanding
    literal support for prose would gut it.
    """
    for m in _QUOTED_SPAN.finditer(line):
        span = next((g for g in m.groups() if g), "")
        # Trim nesting ("model: x" inside parens) so the quote characters themselves are never
        # what makes a true quotation look absent.
        span = _flat(span.strip(_SPAN_TRIM))
        if span and span not in haystack:
            return True
    return False


def _recap_shape_guard(obj: dict, source: str = "") -> str:
    """Server-owned guard for the recap response (#481): the model output is DATA. Requires a
    non-empty ``recap`` string; collapses intra-line whitespace but KEEPS newlines (the recap
    is a short newline-separated timeline), strips any leading bullet / number the model added
    despite the prompt (#744 — the client's ``<ol>`` owns the ordinal), drops blank lines, and
    caps total length to ``RECAP_MAX``. A missing / empty recap raises ``ReviewError``
    (drop → keep the last good value)."""
    if obj.get("insufficient") is True:
        raise InsufficientInputError(
            said(
                "nothing to recap yet: the session shows no work",
                "errorsAiReview.review.nothingRecapYetSession",
            )
        )
    recap = obj.get("recap")
    if not isinstance(recap, str) or not recap.strip():
        raise ReviewError(
            said(
                "recap response missing usable text",
                "errorsAiReview.review.recapResponseMissingUsable",
            )
        )
    # Order matters: collapsing whitespace FIRST is what makes the strip safe. The marker pattern
    # requires a space after the glyph, so once a line is collapsed a bare "- " has become "-"
    # and no longer matches — the strip can therefore never empty a line that had content, and
    # never blanks a previously good recap.
    lines = [_RECAP_LEADING_MARK.sub("", " ".join(ln.split())) for ln in recap.splitlines()]
    kept = [ln for ln in lines if ln]
    if source:
        hay = _flat(source)
        grounded = [ln for ln in kept if not _ungrounded(ln, hay)]
        if not grounded:
            # Every line quoted something absent from the evidence. Raising keeps the last good
            # recap rather than persisting an entirely invented one — the same degrade-don't-drop
            # rule the caller already relies on.
            raise ReviewError(
                said(
                    "recap quoted text absent from the session's own evidence",
                    "errorsAiReview.review.recapQuotedTextAbsent",
                )
            )
        kept = grounded
    cleaned = "\n".join(kept)
    return cleaned[:RECAP_MAX]


# --- the review ----------------------------------------------------------------------


@ai_providers.independent_model_work
async def run_review(
    key: str,
    aliases: dict[str, str] | None = None,
    *,
    set_initial_title: bool = False,
    prepared: tuple[str, metadata.SessionMeta, Attempt] | None = None,
) -> dict:
    """Review one session now: assemble input, call the endpoint, guard the shape,
    persist via ``metadata.patch``. Returns the persisted fields (plus the fingerprint).
    Raises NotConfiguredError / ReviewError — never partial writes.

    ``aliases`` (``metadata.load_aliases()``) is threaded in by the sweep so the sidecar is read
    once per pass rather than once per session; omit it and each gather reads it itself.

    The reply also carries the structured assessment (#1020, ``prompts.ASSESSMENT_CLAUSE``),
    bounded by ``assessment.normalize`` and stored as ``ai_assessment`` in the same write as the
    summary. A reply without a usable one keeps the previous record, which then reads as stale
    (its source fingerprint is no longer the review's). A review that fails after its input was
    read records ``review_failed_at`` and nothing else, so the last good summary, recap and
    assessment survive and the API can say they were not refreshed.

    ``set_initial_title`` (the review loop's title-once pass, #2332) also stores the reply's title
    as the session's ONE once-title, in the same write as ``ai_title``. The loop passes it only for
    a session that has none yet, so a later review never changes it.

    Only the automatic sweep supplies ``prepared`` (resolved key, sidecar row, bounded input).
    A manual review always gathers and requests the tail, even when it is already current."""
    cfg = _require_config()
    sweep_config = prefs.get_ai_review() if prepared is not None else None
    if prepared is None:
        rk, meta, _ = await asyncio.to_thread(review_commit.snapshot, key)
        info: dict = {}
        read_at = time.time()
        text, fingerprint = await asyncio.to_thread(
            gather_review_input, key, int(cfg["max_input_chars"]), aliases, info=info
        )
    else:
        rk, meta, attempt = prepared
        text, fingerprint = attempt.text, attempt.fingerprint
        info, read_at = attempt.info, attempt.read_at
        if attempt.recap is not None:
            # A recap retry never advances, invalidates or replaces a current tail.
            return await _refresh_recap(rk, meta, *attempt.recap)
    try:
        result = await _tail_review_call(cfg, text)
    except InsufficientInputError:
        raise
    except ReviewError:
        await review_commit.write(_note_failure, rk, read_at)
        raise
    norm = assessment.normalize(result.pop("assessment", None), info.get("sources"))
    extra: dict = {}
    if norm is not None:
        extra["ai_assessment"] = assessment.record(
            *norm,
            source_fingerprint=fingerprint,
            source_read_at=read_at,
            latest_source_at=info.get("latest_source_at"),
            assessed_at=time.time(),
            coverage=info.get("coverage"),
        )
    if set_initial_title and result["title"]:
        extra["initial_title"] = result["title"]
    # Write against the RESOLVED sidecar key (Hermes on PR #367): for a reconciled
    # opencode session the existing title/sticky/archive sidecar lives under the
    # placeholder physical key — patching the logical key would create a sparse
    # shadowing entry and hide that state from the list read path.
    reviewed_at = time.time()
    meta = await review_commit.write(
        metadata.patch,
        rk,
        expected_review=meta,
        ai_summary=result["summary"],
        ai_title=result["title"],
        intervention_required=result["intervention_required"],
        intervention_reason=result["reason"],
        reviewed_at=reviewed_at,
        review_fingerprint=fingerprint,
        review_failed_at=None,
        **extra,
    )
    if meta.reviewed_at != reviewed_at or meta.review_fingerprint != fingerprint:
        return _projection(meta)  # Superseded while waiting for the model or the inode lock.
    # Chronological recap (#481): a SECOND, INDEPENDENT pass over the whole-session transcript.
    # Best-effort by design — a recap failure leaves the last good ``ai_recap`` untouched and
    # never rolls back the summary/intervention write just persisted (and a summary failure
    # raises above, before we reach here, so the recap never blocks it). Its own fingerprint
    # skips a redundant call when the whole-session content is unchanged.
    # A recap that could not run is recorded (`recap_failed_at`), so the sweep retries it although
    # the summary above is current. A recap the model found nothing for is recorded as evaluated
    # (its input's fingerprint, no text), so an unchanged session is not asked again.
    if sweep_config is not None and (
        meta.review_excluded or meta.archived is True or prefs.get_ai_review() != sweep_config
    ):
        # The tail could have taken minutes. Leave the recap due for a future eligible sweep.
        return _projection(
            await review_commit.write(
                metadata.patch, rk, expected_review=meta, recap_failed_at=time.time()
            )
        )
    try:
        recap_text, recap_fp = await asyncio.to_thread(
            gather_recap_input, key, recap_input_chars(cfg), aliases
        )
    except ReviewError:
        return _projection(
            await review_commit.write(
                metadata.patch, rk, expected_review=meta, recap_failed_at=time.time()
            )
        )
    return await _refresh_recap(rk, meta, recap_text, recap_fp)


async def _refresh_recap(
    rk: str, meta: metadata.SessionMeta, recap_text: str, recap_fp: str
) -> dict:
    if recap_fp != meta.recap_fingerprint:
        try:
            obj = await complete_json(
                [
                    {"role": "system", "content": prompts.effective("session_recap")},
                    {"role": "user", "content": recap_text},
                ]
            )
            meta = await review_commit.write(
                metadata.patch,
                rk,
                expected_review=meta,
                ai_recap=_recap_shape_guard(obj, recap_text),
                recap_fingerprint=recap_fp,
                recap_failed_at=None,
            )
        except InsufficientInputError:
            # The model sees no work to recap yet: the same input would answer the same.
            meta = await review_commit.write(
                metadata.patch,
                rk,
                expected_review=meta,
                recap_fingerprint=recap_fp,
                recap_failed_at=None,
            )
        except ReviewError:
            # Keep the last good recap; the summary/intervention write above stands.
            meta = await review_commit.write(
                metadata.patch, rk, expected_review=meta, recap_failed_at=time.time()
            )
    elif meta.recap_failed_at is not None:
        meta = await review_commit.write(
            metadata.patch, rk, expected_review=meta, recap_failed_at=None
        )  # the stored recap is current
    return _projection(meta)


def _projection(meta: metadata.SessionMeta) -> dict:
    return {
        "ai_summary": meta.ai_summary,
        "ai_title": meta.ai_title,
        "intervention_required": meta.intervention_required,
        "intervention_reason": meta.intervention_reason,
        "reviewed_at": meta.reviewed_at,
        "review_fingerprint": meta.review_fingerprint,
        "review_excluded": meta.review_excluded,
        "ai_recap": meta.ai_recap,
        "recap_fingerprint": meta.recap_fingerprint,
        "assessment": assessment.project(
            meta.ai_assessment,
            review_fingerprint=meta.review_fingerprint,
            review_failed_at=meta.review_failed_at,
        ),
    }


async def review_title(
    key: str, aliases: dict[str, str] | None = None, *, attempt: Attempt | None = None
) -> str:
    """The title-once review (#2332): one call over the session's first messages, and
    only its title is kept, as the session's ``initial_title``. Nothing else is written — no
    summary, no intervention flag (which nothing would clear while periodic reviews are off), no
    recap call, no fingerprint, no failure stamp. An empty title leaves the session unnamed.
    Raises like ``run_review``: NotConfiguredError / InsufficientInputError / ReviewError."""
    cfg = _require_config()
    if attempt is None:
        text, _ = await asyncio.to_thread(
            gather_review_input, key, int(cfg["max_input_chars"]), aliases
        )
    else:
        text = attempt.text
    # Preserve the operator's title instructions in a customized review prompt. The default
    # needs neither a summary nor an assessment on a pass that only stores the title.
    result = await _tail_review_call(cfg, text, title_only=prompts.is_default("tail_review"))
    title = result["title"]
    if title:
        await review_commit.write(review_commit.store_initial_title, key, title)
    return title


async def _tail_review_call(cfg: dict, text: str, *, title_only: bool = False) -> dict:
    """The tail review's one model call, shape-guarded. Raises ReviewError on any failure."""
    system = (
        {"role": "system", "content": prompts.effective("session_title")}
        if title_only
        else {"role": "system", "content": prompts.effective("tail_review")}
    )
    body = {
        "model": cfg["model"],
        "messages": [
            system,
            {"role": "user", "content": text},
        ],
        "temperature": 0,
        "stream": False,
    }
    try:
        r = await _post_chat(cfg, body)
    except httpx.HTTPError as e:
        raise _transport_error(e, cfg, subject="review endpoint") from None
    if r.status_code != 200:
        raise ReviewError(
            said(
                f"review endpoint returned HTTP {r.status_code}",
                "errorsAiReview.review.reviewEndpointReturnedHttp",
                status=str(r.status_code),
            )
        )
    try:
        payload = r.json()
    except ValueError:
        raise ReviewError(
            said(
                "review endpoint returned an unexpected response shape",
                "errorsAiReview.review.reviewEndpointReturnedUnexpected",
            )
        ) from None
    failure: ReviewError | None = None
    try:
        _reject_if_truncated(payload, subject="review endpoint")
    except ReviewError as e:
        failure = e
    try:
        content = payload["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        raise failure or ReviewError(
            said(
                "review endpoint returned an unexpected response shape",
                "errorsAiReview.review.reviewEndpointReturnedUnexpected",
            )
        ) from None
    if failure is None:
        try:
            return _shape_guard(_extract_json(str(content)), title_only=title_only)
        except MalformedReplyError as e:
            failure = e
    if title_only:
        # Only the full response has an optional trailing assessment we can safely discard.
        raise failure
    return _salvaged_core(str(content or ""), failure)


# Read complete ROOT members only. Regex searches can mistake nested debug fields for the
# verdict, or a string containing a JSON example for actual review keys.
_CORE_KEYS = frozenset({"summary", "title", "reason", "intervention_required", "insufficient"})


def _salvaged_core(content: str, failure: ReviewError) -> dict:
    """Recover complete top-level members before assessment, then apply the ordinary guard.

    Walk JSON values with the decoder, so nested objects/arrays and escaped strings cannot
    supply root keys. Stop at the assessment or EOF between complete members. Before the
    assessment, malformed syntax, incomplete members and duplicate keys refuse recovery;
    no search skips past damaged JSON or treats a decoder error as proof of truncation.
    """
    s = _FENCE_RE.sub("", content or "").strip()
    if not s.startswith("{"):
        raise failure
    decoder = json.JSONDecoder()
    pos = 1
    seen: set[str] = set()
    obj: dict = {}
    while pos < len(s):
        while pos < len(s) and s[pos].isspace():
            pos += 1
        if pos >= len(s):
            break
        if s[pos] == "}":
            raise failure  # empty root or trailing comma: neither supplies a valid verdict
        try:
            key, pos = decoder.raw_decode(s, pos)
            if not isinstance(key, str) or key in seen:
                raise failure
            seen.add(key)
            while pos < len(s) and s[pos].isspace():
                pos += 1
            if pos >= len(s) or s[pos] != ":":
                raise failure
            pos += 1
            if key == "assessment":
                break
            while pos < len(s) and s[pos].isspace():
                pos += 1
            value, pos = decoder.raw_decode(s, pos)
        except (ValueError, RecursionError):
            raise failure from None
        while pos < len(s) and s[pos].isspace():
            pos += 1
        if pos < len(s) and s[pos] not in ",}":
            raise failure
        if key in _CORE_KEYS:
            obj[key] = value
        if pos >= len(s):
            break
        if s[pos] == "}":
            if s[pos + 1 :].strip():
                raise failure
            break
        pos += 1
    if not obj:
        raise failure
    try:
        out = _shape_guard(obj)
    except InsufficientInputError:
        raise
    except ReviewError:
        raise failure from None
    out["assessment"] = None
    return out


def _note_failure(rk: str, started_at: float) -> None:
    """Record that a refresh was attempted and failed — the one write a failed review makes.

    Only the timestamp: the last good summary, recap and assessment stay exactly as they were, and
    the assessment projection reads them as stale rather than current. A success committed
    since this attempt began wins, fenced inside the metadata write lock. Best-effort: failing
    to record the failure must never replace the error the caller is about to raise."""
    with contextlib.suppress(Exception):
        metadata.patch(rk, review_failed_at=time.time(), failed_review_started_at=started_at)


# Statuses that mean "this server does not accept an optional field" rather than "your request
# was bad". 400 and 422 are what an endpoint without JSON mode returns for an unknown field;
# 501 is the explicit "not implemented". Shared by both optional fields below — a server that
# rejects unknown keys rejects them the same way whichever one it choked on, which is exactly
# why the degrade has to be ordered rather than inferring the offender from the status.
_JSON_MODE_REFUSED: frozenset[int] = frozenset({400, 422, 501})

# Ask a reasoning model not to think (#841). The reviewer wants a ~60-token JSON object and
# throws the reasoning away, but the model spends the generation on it first: measured against
# the live endpoint, the same review payload took >305s with thinking on (1118 reasoning tokens
# for 34 tokens of answer) and 22.5s with it off. At 3-4 tok/s per stream under concurrency
# that is the difference between finishing inside `request_timeout` and reporting the endpoint
# as unreachable.
#
# It is a literal server-side flag — never operator or model text — and it never touches
# `messages`, so the registry guarantee in `_assert_registered_system_prompts` is untouched.
# Since #1657 the field is the provider's own (`ai_providers.thinking_fields`): for Custom and
# the self-hosted rows it is still exactly `chat_template_kwargs: {enable_thinking: false}`, and an
# explicit level sends the provider's equivalent (`reasoning_effort`, `reasoning`).

# Endpoints that answered an explicit REJECTION to the thinking field, so it is not sent to them
# again (one probe, not a 400-plus-retry on every call). Keyed with the fields themselves, so a
# rejected `off` does not suppress an operator's later `high`.
#
# There is deliberately no "accepted" state. Nothing here consumes one, and a 200 could not
# establish it anyway: a server that silently IGNORES the field also answers 200, and one that
# ignores it simply keeps thinking — exactly today's behaviour, which is the fallback this is
# designed to preserve. (Proving thinking is actually off needs response-side evidence and a
# stable backend identity; that is #843, and it is why the `max_tokens` cap does not live here.)
_thinking_refused: set[tuple[str, ...]] = set()


def _capability_key(cfg: dict, model: object) -> tuple[str, str, str]:
    """Identity for the capability memo: endpoint, the model ACTUALLY on the wire, and a
    fingerprint of the credential.

    Keyed on the outgoing model rather than ``cfg["model"]`` because ``complete_json`` takes a
    ``model=`` override — one backend's rejection must not suppress the field for another. The
    credential fingerprint makes a re-pointed endpoint re-probe instead of inheriting the
    previous deployment's verdict; the key itself is never stored, only its digest.
    """
    key_fp = hashlib.sha256(str(cfg.get("api_key") or "").encode()).hexdigest()[:12]
    return (_base(cfg), str(model or cfg.get("model") or ""), key_fp)


def _transport_error(e: Exception, cfg: dict, *, subject: str) -> ReviewError:
    """Classify a transport failure — never echoing the exception repr, because httpx errors
    can embed request headers and those carry the API key.

    A timeout is NOT unreachability. `endpoint unreachable (ReadTimeout)` is what this module
    said while the endpoint was answering every request it was given, and it sent a live
    diagnosis down the wrong path (#841). Matching `httpx.TimeoutException` — the base class of
    ReadTimeout, WriteTimeout, PoolTimeout and ConnectTimeout — rather than a hand-listed set,
    so a subtype nobody thought to enumerate cannot silently inherit the wrong wording again.
    """
    if isinstance(e, httpx.TimeoutException):
        return ReviewError(
            said_with(
                f"{subject} did not answer within {request_timeout(cfg):.0f}s",
                "errorsAiReview.review.subjectNoAnswerWithin",
                "subject",
                _subject(subject),
                seconds=format(request_timeout(cfg), ".0f"),
            )
        )
    if isinstance(e, httpx.ConnectError):
        return ReviewError(
            said_with(
                f"{subject} unreachable",
                "errorsAiReview.review.subjectUnreachable",
                "subject",
                _subject(subject),
            )
        )
    return ReviewError(
        said_with(
            f"{subject} request failed ({type(e).__name__})",
            "errorsAiReview.review.subjectRequestFailed",
            "subject",
            _subject(subject),
            error=type(e).__name__,
        )
    )


def _subject(subject: str) -> str:
    """Who failed, as said in a refusal (`_transport_error`, `_reject_if_truncated`): one of ours
    for the subjects this module names, else the text as it is."""
    if subject == "review endpoint":
        return said("review endpoint", "errorsAiReview.review.subjectReview")
    if subject == "the endpoint":
        return said("the endpoint", "errorsAiReview.review.subjectTheEndpoint")
    if subject == "endpoint":
        return said("endpoint", "errorsAiReview.review.subjectEndpoint")
    return subject


def _reject_if_truncated(payload: object, *, subject: str) -> None:
    """A completion cut off at the token limit is not a result.

    `finish_reason == "length"` is the trigger REGARDLESS of what `content` looks like. A
    generation can stop on a boundary that still yields parseable JSON, and that partial would
    otherwise pass the shape guard and be persisted as though it were a full answer — a
    plausible wrong review is worse than an honest failure, and fail-soft (#356) means the last
    good value survives instead. On a reasoning model the truncated content is routinely EMPTY
    as well (the budget went to thinking), which used to surface as "unexpected response shape".

    Shape problems themselves stay the caller's existing error to raise, so a malformed payload
    falls through untouched. The tail review (#1020) catches this to salvage its own complete
    scalar keys (`_salvaged_core`) — never the cut assessment — before failing.
    """
    try:
        finish = payload["choices"][0].get("finish_reason")  # type: ignore[index]
    except (KeyError, IndexError, TypeError, AttributeError):
        return
    if finish == "length":
        raise ReviewError(
            said_with(
                f"{subject} returned a truncated completion (finish_reason=length)",
                "errorsAiReview.review.subjectTruncated",
                "subject",
                _subject(subject),
            )
        )


class _AdmittedBody(httpx.AsyncByteStream):
    def __init__(self, payload: bytes, release: Callable[[], None]):
        self.payload, self.release = payload, release

    async def __aiter__(self):
        yield self.payload
        # The transport has consumed the entire body. Revocation can now commit while the
        # already-started request waits for its response. Errors/cancellation release outside.
        self.release()


@contextlib.asynccontextmanager
async def _request_payload(body: dict, cfg: dict, admission):
    if admission is None:
        yield {"json": body, "headers": _headers(cfg)}
        return
    # Encode before taking admission. A stream makes the handoff boundary explicit for both
    # HTTP transports and the mock transport, which consumes the body before its handler.
    payload = json.dumps(body, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    async with admission() as release:
        yield {
            "content": _AdmittedBody(payload, release),
            "headers": {
                **_headers(cfg),
                "Content-Type": "application/json",
                "Content-Length": str(len(payload)),
            },
        }


def _prepare_outbound(messages: list[dict]) -> list[dict]:
    """What every outbound transport does to a message list before it leaves (#1657): the
    registry assertion, then the template-secret redaction — fail closed. ONE function, so the
    HTTP send and P2's CLI stdin write cannot drift apart."""
    _assert_registered_system_prompts(messages)
    # Secret template values (#1090 Phase 2) never ride to the endpoint: once a secret is pasted
    # into a session it is in that session's transcript and screen, which every prompt here may
    # read. Redacted HERE — before any transport — so it holds for every prompt, current or
    # future, however its messages were assembled. System messages are untouched (the registry
    # check above compares them byte for byte, and they are the operator's prompt text).
    try:
        return template_secrets.redact_messages(messages)
    except template_secrets.RedactionUnavailable as e:
        # Fail closed: if the values to redact cannot be established, nothing is sent.
        raise ReviewError(
            said_around(
                f"{e} — nothing was sent to the AI endpoint",
                "errorsLibrary.suggest.redactionUnavailable",
                "reason",
                e,
            )
        ) from None


async def _auto_model(cfg: dict) -> str:
    """Model "Auto" on the wire (#1657). The first call for a key asks the provider's own list
    once (gated like any listing), so a retired preference resolves to the current model."""
    fp = ai_providers.fingerprint(cfg.get("api_key"))
    if not ai_providers.has_listing(cfg, fp):
        try:
            await list_models(force=True, cfg=cfg)
        except EgressRefusedError:
            raise
        except ReviewError:
            # Remembered as "no list": the next completion does not ask again.
            ai_providers.remember_listing(cfg, fp, [])
    return ai_providers.auto_model(cfg, fp)


@rate_wait.retried
async def _post_chat(
    cfg: dict,
    body: dict,
    *,
    retry_without_json_mode: bool = False,
    admission=None,
    interactive: bool = False,
    retry_without_thinking: bool = True,
):
    """THE chat-completions transport. Every request to the endpoint goes through here.

    Centralized so the registry check has exactly one place to stand (#824): a second POST
    written elsewhere would be a second door, and a static check of call sites cannot close a
    door it was never told about. Callers own their body and their response handling; this owns
    the wire — and the invariant that a system message on it came from the registry.

    ONE request when the endpoint accepts what it is sent; up to three when it rejects an
    optional field, because a refusal names none of them and the degrade has to isolate one per
    step (#841). Callers see only the final response either way. The count is pinned as an
    inventory in ``tests/test_prompts_registry.py``'s ``POST_SITES``.

    ``retry_without_thinking=False`` (HQ's Dispatches, #1837) makes it ONE request, always: a
    caller whose contract is "at most one model call" takes the refusal as its answer.

    A 429 is waited out only inside a `rate_wait.waiting` scope (an HQ turn, #2480), by running
    this WHOLE function again: every gate below is asked for each attempt.
    """
    body = {**body, "messages": _prepare_outbound(body.get("messages") or [])}
    # The egress gate (#1657), on the config this request is actually sent with: a caller that
    # resolved its own snapshot (the API chat agent on Settings → AI) is held to it here too.
    _require_egress(cfg)
    # HQ's calls are marked by HQ's pipeline (`hq_usage.hq_call`), never inferred from the prompt
    # text: identical registry texts would otherwise count another feature's call (#1531).
    hq = hq_usage.in_hq_call()
    # An HQ row/call with a model of its own (#2040): requests asking for the configured model
    # use that override, on the same endpoint with the same key.
    # A caller that named another model itself is left alone.
    # A caller that CHOSE its model (`ai_providers.pinned_model`, HQ's question router with an
    # operator-picked model, #2028) is left alone even when that model equals the configured one.
    pinned = ai_providers.model_pinned()
    override_model = ai_providers.override_model()
    if override_model and not pinned and body.get("model") == cfg.get("model"):
        body["model"] = override_model
        pinned = True  # An explicit choice remains explicit even when it equals cfg["model"].
    if ai_providers.is_auto(cfg) and not pinned and body.get("model") == cfg.get("model"):
        body["model"] = await _auto_model(cfg)
    url = _base(cfg) + "/chat/completions"
    # The configured thinking level as this provider spells it (#1657). For Custom and the
    # self-hosted rows that is exactly the pre-#1657 opt-out (#841), byte for byte.
    thinking = ai_providers.thinking_fields(cfg, interactive=interactive or hq)
    key = (*_capability_key(cfg, body.get("model")), json.dumps(thinking, sort_keys=True))
    # Every attempt builds its OWN body. The previous version degraded by mutating the caller's
    # dict (`body.pop(...)`), which aliased state the caller still owned; with two optional
    # fields and a memo that reads back what was sent, that stops being harmless.
    sent_thinking = bool(thinking) and key not in _thinking_refused
    attempt = ai_providers.with_fields(body, thinking) if sent_thinking else dict(body)
    async with _client(request_timeout(cfg)) as client:
        async with _request_payload(attempt, cfg, admission) as payload:
            with model_waits.attempt(cfg):
                r = await client.post(url, **payload)
        if r.status_code not in _JSON_MODE_REFUSED:
            _note_hq_usage(hq, body, r)
            return r
        # A refusal names no field, so the degrade is ORDERED and each step isolates exactly
        # one. Drop the thinking option first: if the retry then succeeds, that field was the
        # offender and this endpoint is marked so it is not sent again.
        if sent_thinking and retry_without_thinking:
            attempt = dict(body)
            _assert_registered_system_prompts(attempt.get("messages") or [])
            async with _request_payload(attempt, cfg, admission) as payload:
                with model_waits.attempt(cfg):
                    r = await client.post(url, **payload)
            if r.status_code not in _JSON_MODE_REFUSED:
                _thinking_refused.add(key)
                _note_hq_usage(hq, body, r)
                return r
            # Still refused with the thinking option already gone. That proves something about
            # `response_format` and NOTHING about a field absent from this request, so the memo
            # records nothing here — over-concluding would disable the opt-out permanently
            # against an endpoint that never objected to it.
        # Not every OpenAI-compatible server implements `response_format`, and one that does
        # not typically rejects the whole request. Degrade to the unconstrained call rather
        # than making a working endpoint unusable — the tolerant `_extract_json` in the caller
        # is still there for exactly that case.
        if retry_without_json_mode:
            attempt = {k: v for k, v in attempt.items() if k != "response_format"}
            _assert_registered_system_prompts(attempt.get("messages") or [])
            async with _request_payload(attempt, cfg, admission) as payload:
                with model_waits.attempt(cfg):
                    r = await client.post(url, **payload)
        _note_hq_usage(hq, body, r)
        return r


class TransportTimeout(ReviewError):
    """The endpoint did not answer within the request timeout. A distinct subclass because a
    timeout is AMBIGUOUS: the request may have been processed (and billed) anyway (#1209)."""


async def post_chat_response(
    cfg: dict, body: dict, *, admission=None, retry_without_thinking: bool = True
):
    """`_post_chat` for a caller that inspects the response itself (the chat runtime, #1209),
    with transport failures translated to `ReviewError` — so that caller needs no HTTP client of
    its own. Adds no request: this is `_post_chat`, once. ``retry_without_thinking=False``: never
    a second request (see `_post_chat`)."""
    try:
        return await _post_chat(
            cfg,
            body,
            admission=admission,
            interactive=True,
            retry_without_thinking=retry_without_thinking,
        )
    except httpx.TimeoutException:
        raise TransportTimeout(
            said(
                f"the endpoint did not answer within {request_timeout(cfg):.0f}s",
                "errorsAiReview.review.endpointDidAnswerWithin",
                seconds=format(request_timeout(cfg), ".0f"),
            )
        ) from None
    except httpx.HTTPError as e:
        raise _transport_error(e, cfg, subject="the endpoint") from None


#: System texts a running HQ turn was ADMITTED with (#2634): its contact's persona as it was
#: when the turn started. Set once in the turn task's own context (``ask_orchestrator._launch``),
#: so a contact edited or removed mid-turn never fails the running turn; the next turn reads the
#: roster afresh. Only ever a string ``prompts.effective`` returned at admission.
_ADMITTED: contextvars.ContextVar[frozenset[str]] = contextvars.ContextVar(
    "review_admitted", default=frozenset()
)


def admit(*texts: str) -> None:
    """Accept ``texts`` (a turn's admitted persona) for the rest of the current context."""
    _ADMITTED.set(frozenset(t for t in texts if t))


def _assert_registered_system_prompts(messages: list[dict]) -> None:
    """Every system message leaving this process comes from the prompt registry (#824).

    The AST ratchet in ``tests/test_prompts_registry.py`` catches a hardcoded prompt at review
    time, but it reasons about NAMES — and a name can be rebound, so it can only ever be a
    guard against accident. This is the guarantee itself, checked on the payload rather than on
    the source that built it: a system message whose text is not one the registry can currently
    produce never reaches the endpoint, however it was assembled.

    Cost is one prefs read per model call, against a request that takes seconds.
    """
    system = [
        m.get("content") for m in messages if isinstance(m, dict) and m.get("role") == "system"
    ]
    if not system:
        return
    allowed = prompts.effective_set()
    admitted = _ADMITTED.get()
    for content in system:
        if content not in allowed and content not in admitted:
            raise ReviewError(
                "refusing to send a system prompt that did not come from the registry — "
                "every system message must be prompts.effective('<id>') (#824)"
            )


def _note_hq_usage(hq: bool, body: dict, r) -> None:
    """Count an HQ call's tokens from the response this transport already has (#1531), and hand
    the request's size to a `capture_requests` scope if one is open (#2137 P2). Numbers only;
    best-effort — telemetry never fails or alters a model call."""
    sink = _CAPTURE.get()
    if (not hq and sink is None) or getattr(r, "status_code", None) != 200:
        return
    try:
        p, t, est = hq_usage.usage_from(r.json(), body.get("messages") or [], body.get("tools"))
        if hq:
            hq_usage.record(p, t, est)
        if sink is not None:
            # The model AS SENT: an HQ row's or a call's override, or the auto choice, applied.
            # Measured when the provider gave the PROMPT's count (`est` above is about the
            # total), else the request's size estimate.
            usage = r.json().get("usage")
            told = isinstance(usage, dict) and isinstance(usage.get("prompt_tokens"), int)
            sink.append({"model": str(body.get("model") or ""), "tokens": p, "estimated": not told})
    except Exception:  # noqa: BLE001 — a malformed body is the caller's to report, not ours
        return


#: The answer requests one scope made (#2137 P2): what the context meter measures. Opened only
#: around the request whose answer a turn keeps, so a judge or a watcher is never measured.
_CAPTURE: contextvars.ContextVar[list | None] = contextvars.ContextVar(
    "review_capture", default=None
)


@contextlib.contextmanager
def capture_requests():
    """Collect ``{"model", "tokens", "estimated"}`` for every successful request in this scope."""
    sink: list[dict] = []
    token = _CAPTURE.set(sink)
    try:
        yield sink
    finally:
        _CAPTURE.reset(token)


def answering_model(cfg: dict, requested: str | None = None) -> str:
    """The model a request asking for ``requested`` (default: the configured one) is SENT with
    in this context, as `_post_chat` swaps it: an HQ row's or a call's override when the caller
    did not pin its own. The auto choice is not known before the request: the configured name."""
    requested = requested or str(cfg.get("model") or "")
    override = ai_providers.override_model()
    if override and not ai_providers.model_pinned() and requested == cfg.get("model"):
        return override
    return requested


async def complete_json(messages: list[dict], *, model: str | None = None) -> dict:
    """One bounded, non-streaming chat completion against the configured AI-review endpoint,
    returning the parsed JSON object (#424 Phase 6 — reused by the auto-sorter). Reuses the
    same client / auth / tolerant JSON extraction as ``run_review``; raises NotConfiguredError
    / ReviewError, never partial state. Shape validation is the caller's concern."""
    cfg = _require_config()
    body = {
        "model": model or cfg["model"],
        "messages": messages,
        "temperature": 0,
        "stream": False,
        # ASK THE SERVER TO ENFORCE IT. A prompt saying "reply with only a JSON object" is a
        # request, not a constraint, and a model can simply not comply — `laguna-s-2.1` emitted
        #     {"assessment": Only one session is flagged...", "actions": [
        # dropping the opening quote of a string value, at `finish_reason: stop` and 174 tokens,
        # so not truncation. That failed every orchestrator pass for six hours (#778). The same
        # call with `response_format` set parses first time, at the same latency.
        #
        # Repairing malformed model output here was the alternative and is worse: it means
        # guessing what the model meant, in the one place whose entire job is refusing to treat
        # model output as trustworthy.
        "response_format": {"type": "json_object"},
    }
    try:
        r = await _post_chat(cfg, body, retry_without_json_mode=True)
    except httpx.HTTPError as e:
        raise _transport_error(e, cfg, subject="endpoint") from None
    if r.status_code != 200:
        raise ReviewError(
            said(
                f"endpoint returned HTTP {r.status_code}",
                "errorsAiReview.review.endpointReturnedHttp",
                status=str(r.status_code),
            )
        )
    try:
        payload = r.json()
    except ValueError:
        raise ReviewError(
            said(
                "endpoint returned an unexpected response shape",
                "errorsAiReview.review.endpointReturnedUnexpectedResponse",
            )
        ) from None
    _reject_if_truncated(payload, subject="endpoint")
    try:
        content = payload["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        raise ReviewError(
            said(
                "endpoint returned an unexpected response shape",
                "errorsAiReview.review.endpointReturnedUnexpectedResponse",
            )
        ) from None
    return _extract_json(str(content))


# --- model discovery -----------------------------------------------------------------

# Bound on the gateway-error extract surfaced to Settings (#382): enough for a full
# LiteLLM/OpenAI auth message, short enough to stay a one-liner in the panel.
GATEWAY_ERROR_MAX = 300


def _gateway_error(r: httpx.Response, cfg: dict) -> str:
    """A bounded extract of the gateway's OWN error text for a failed /models probe
    (#382): Settings shows WHY save-time validation failed (e.g. LiteLLM's 401
    "Virtual Key expected…") instead of a bare status code. Tries the OpenAI-style
    JSON shapes (``error.message`` / ``error`` / ``message`` / ``detail``) before
    falling back to a plain-text snippet. The configured API key is redacted
    defensively in case a gateway echoes the Authorization header back."""
    msg = ""
    try:
        payload = r.json()
    except ValueError:
        payload = None
    if isinstance(payload, dict):
        err = payload.get("error")
        if isinstance(err, dict) and isinstance(err.get("message"), str):
            msg = err["message"]
        elif isinstance(err, str):
            msg = err
        elif isinstance(payload.get("message"), str):
            msg = payload["message"]
        elif isinstance(payload.get("detail"), str):
            msg = payload["detail"]
    if not msg:
        msg = r.text
    key = str(cfg.get("api_key") or "")
    if key:
        msg = msg.replace(key, "[redacted]")
    msg = " ".join(msg.split())[:GATEWAY_ERROR_MAX]
    status = r.status_code
    if msg:
        # The gateway's own words, a plain value (#2614 L2 F).
        return said(
            f"model listing returned HTTP {status}: {msg}",
            "errorsAiReview.review.listingHttpSaid",
            status=str(status),
            error=msg,
        )
    return said(
        f"model listing returned HTTP {status}",
        "errorsAiReview.review.listingHttp",
        status=str(status),
    )


def _cache_key(cfg: dict) -> str:
    # Key fingerprint, never the key itself, so the cache key is log-safe.
    digest = hashlib.sha256(str(cfg["api_key"]).encode()).hexdigest()[:16]
    return f"{_base(cfg)}|{digest}"


async def list_models(*, force: bool = False, cfg: dict | None = None) -> list[str]:
    """Proxy ``GET {base_url}/models`` with the stored key (#356): the browser never sees
    the key (and would hit CORS anyway). Small in-memory TTL cache; ``force`` (the UI
    refresh button) bypasses it. Raises NotConfiguredError when unset, ReviewError when
    the endpoint can't serve a list (404 / error / timeout) — the caller falls back to
    free-text model entry. This call doubles as the save-time validation probe (#394):
    a non-200 carries a bounded extract of the gateway's own error text (#382) so the
    Settings panel can show WHY the endpoint/key were rejected."""
    # `cfg` is a DRAFT connection from the endpoint test route (#956): same single request, so
    # the outbound-call inventory still counts one site here — but a draft never reads or fills
    # the cache, which describes saved connections only.
    draft = cfg is not None
    if cfg is None:
        cfg = _require_config()
    # The egress gate (#1657): a model list is an outbound call to the provider, so a draft test
    # of an unacknowledged provider makes none either.
    _require_egress(cfg)
    ck = _cache_key(cfg)
    now = time.monotonic()
    if not force and not draft:
        hit = _models_cache.get(ck)
        if hit and now - hit[0] < MODELS_CACHE_TTL_S:
            return hit[1]
    try:
        async with _client(MODELS_TIMEOUT_S) as client:
            r = await client.get(_base(cfg) + "/models", headers=_headers(cfg))
    except httpx.InvalidURL:
        # Not an HTTPError subclass. The base-URL validator rejects these first; this keeps a URL
        # stored before that check tightened from escaping as an unhandled 500 (#960).
        raise ReviewError(
            said("the endpoint URL is not valid", "errorsAiReview.review.endpointUrlValid")
        ) from None
    except httpx.HTTPError as e:
        raise ReviewError(
            said(
                f"model listing unreachable ({type(e).__name__})",
                "errorsAiReview.review.modelListingUnreachable",
                error=str(type(e).__name__),
            )
        ) from None
    if r.status_code in (404, 405):
        raise ModelsUnsupportedError(_gateway_error(r, cfg))
    if r.status_code != 200:
        raise ReviewError(_gateway_error(r, cfg))
    try:
        payload = r.json()
    except ValueError:
        raise ModelsUnsupportedError(
            said(
                "model listing returned invalid JSON",
                "errorsAiReview.review.modelListingReturnedInvalid",
            )
        ) from None
    raw = payload.get("data") if isinstance(payload, dict) else None
    if raw is None and isinstance(payload, dict):
        raw = payload.get("models")
    if not isinstance(raw, list):
        raise ModelsUnsupportedError(
            said(
                "model listing returned an unexpected shape",
                "errorsAiReview.review.modelListingReturnedUnexpected",
            )
        )
    models: list[str] = []
    windows: dict[str, int] = {}
    for item in raw:
        if isinstance(item, str):
            models.append(item)
        elif isinstance(item, dict) and isinstance(item.get("id"), str):
            models.append(item["id"])
            window = _listed_window(item)
            if window is not None:
                windows[item["id"]] = window
    models = sorted(set(models))
    if models:
        ai_providers.remember_listing(cfg, ai_providers.fingerprint(cfg.get("api_key")), models)
    if not draft:
        _models_cache[ck] = (now, models)
        _windows_cache[ck] = (now, windows)
    return models


#: Model id → context window (tokens), from the same listing (#2137 P2), per saved connection.
_windows_cache: dict[str, tuple[float, dict[str, int]]] = {}
#: The fields an OpenAI-compatible listing uses for a model's window: OpenRouter and LiteLLM's
#: `context_length`, vLLM's `max_model_len`, others' `context_window`.
_WINDOW_FIELDS = ("context_length", "max_model_len", "context_window", "max_context_length")


def _listed_window(item: dict) -> int | None:
    for key in _WINDOW_FIELDS:
        v = item.get(key)
        if isinstance(v, int) and not isinstance(v, bool) and 1_000 <= v <= 100_000_000:
            return v
    return None


def context_window(model: str) -> int | None:
    """The saved connection's window for `model` in tokens, from its own model listing (#2137
    P2), as last read. Never blocks and never calls out: None when unknown or not read yet. A
    turn calls `refresh_context_windows` beside itself to fill it."""
    try:
        hit = _windows_cache.get(_cache_key(_require_config()))
    except Exception:  # noqa: BLE001 — not configured, or not readable: unknown
        return None
    return hit[1].get(model) if hit else None


#: When a listing was last tried for a connection, so a listing that fails is not retried on
#: every turn.
_windows_tried: dict[str, float] = {}


async def refresh_context_windows() -> None:
    """Read the listing (through `list_models` and its cache) when this connection's windows are
    unknown or stale, at most once per `MODELS_CACHE_TTL_S`, success or not."""
    try:
        cfg = _require_config()
    except Exception:  # noqa: BLE001
        return
    ck = _cache_key(cfg)
    now = time.monotonic()
    hit = _windows_cache.get(ck)
    if (hit and now - hit[0] < MODELS_CACHE_TTL_S) or now - _windows_tried.get(ck, -1e9) < (
        MODELS_CACHE_TTL_S
    ):
        return
    _windows_tried[ck] = now
    with contextlib.suppress(Exception):
        await list_models(force=hit is None)
