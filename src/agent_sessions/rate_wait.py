"""Waiting out an AI endpoint's rate limit (HTTP 429) for a question someone is waiting on (#2480).

A 429 says the endpoint did NOT take the request, so asking the same request again repeats nothing.
A timeout says no such thing and is never retried here (#1209).

Two owners use this, never both for one request:

- ``review._post_chat`` is wrapped in :func:`retried`. Inside a :func:`waiting` scope (an HQ turn
  opens one) a 429 is waited out and the WHOLE transport step runs again, so every gate in it (the
  prompt registry, secret redaction, the egress gate, an admission) is asked for each attempt.
  Outside a scope nothing changes: one request, one answer.
- ``chat_runtime`` opens no scope. It calls :meth:`Waiter.wait` from its own round loop, because
  what it may send is decided before the transport, every time.

Bounded: the budget is a monotonic deadline from the first refusal of a request (a slow refusal
counts against it), every pause is clamped to what is left and never under `PAUSE_MIN_S`, and a
waiter that gave up once does not wait again. An answered request starts a fresh budget.

The refusal is untrusted. A bounded prefix of it is reduced to one word of `LIMITS`, and
``Retry-After`` to a clamped number; neither the text nor the header is shown, logged or stored.
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import random
import re
import time
from collections.abc import Callable, Iterator
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime

STATUS = 429
_now = time.monotonic


@dataclass(frozen=True)
class Policy:
    """How long one refused request is waited for, and the backoff between attempts."""

    budget_s: float
    first_s: float
    cap_s: float

    def backoff(self, n: int) -> float:
        return min(self.cap_s, self.first_s * 2 ** min(n, 16))


#: A typed question (and a chat agent's): a token window resets within about a minute, so this
#: covers two of them; a parallel slot frees within seconds, so the first steps are short. It is on
#: screen, and Stop ends it.
TYPED = Policy(budget_s=120.0, first_s=1.0, cap_s=15.0)
#: On a call silence is the failure: long enough for a busy slot to free, then HQ says so.
CALL = Policy(budget_s=12.0, first_s=0.5, cap_s=3.0)
#: The longest `Retry-After` that is honoured; a longer one is cut to this.
RETRY_AFTER_MAX_S = 60.0
#: No pause is shorter than this, so `Retry-After: 0` or a past date cannot spin.
PAUSE_MIN_S = 0.25
JITTER = 0.25
_READ_CHARS = 4_000

#: What limited the endpoint, as the error says it. The keys are the closed set that leaves here.
LIMITS = {
    "parallel": "it allows only a few requests at once and stayed full",
    "tokens": "its token limit stayed used up",
    "requests": "its request limit stayed reached",
    "rate": "it kept asking to slow down",
    "quota": "its quota or budget is used up, so waiting does not help",
}
# Asked in this order. `quota` first: such a refusal often names tokens too.
_KINDS = (
    ("quota", re.compile(r"insufficient_quota|budget_?exceeded|budget has been exceeded"
                         r"|exceeded your current quota")),
    ("parallel", re.compile(r"max_parallel_requests|parallel request|concurren")),
    ("tokens", re.compile(r"limit type:\s*tokens|tokens?[ _]per[ _]|\btpm\b|token limit")),
    ("requests", re.compile(r"limit type:\s*requests|requests?[ _]per[ _]|\brpm\b")),
)  # fmt: skip


def limit_of(r) -> str:
    """Which limit the refusal names, as one key of `LIMITS` (``rate`` when it names none)."""
    try:
        text = r.text[:_READ_CHARS].lower()
    except Exception:  # noqa: BLE001 — an unreadable body still was a 429
        return "rate"
    return next((kind for kind, pattern in _KINDS if pattern.search(text)), "rate")


def retry_after(r) -> float | None:
    """The response's ``Retry-After`` in seconds, held to `RETRY_AFTER_MAX_S`; None when it has
    none, or one that is garbage, zero, negative or in the past."""
    try:
        raw = str(r.headers.get("retry-after") or "").strip()[:64]
    except Exception:  # noqa: BLE001 — a header that cannot be read is no header
        return None
    if re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]{1,6})?", raw):
        seconds = float(raw)
    else:
        try:
            when = parsedate_to_datetime(raw)
        except (TypeError, ValueError, IndexError, OverflowError):
            return None
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
        seconds = (when - datetime.now(UTC)).total_seconds()
    return min(seconds, RETRY_AFTER_MAX_S) if seconds > 0 else None


@dataclass
class Waiter:
    """One turn's waiting: the current streak of refusals, and whether it gave up."""

    policy: Policy
    #: Told each time a pause starts, with the limit; and when the request is sent again.
    on_busy: Callable[[str], None] = lambda limit: None
    on_again: Callable[[], None] = lambda: None
    clock: Callable[[], float] = lambda: _now()

    limit: str = "rate"
    #: ``""`` | ``budget`` | ``quota`` | ``ended``. Sticky: a turn that gave up never waits again.
    gave_up: str = ""
    #: The newest request was refused and not waited for: what the turn's failure is about.
    refused: bool = False
    #: Seconds the streak that gave up lasted.
    waited_s: int = 0
    _since: float | None = None
    _n: int = 0
    _pausing: asyncio.Event | None = field(default=None, repr=False)

    def answered(self) -> None:
        """A request got an answer that was not a 429: the next refusal starts a fresh budget."""
        self._since, self._n = None, 0

    def end(self) -> bool:
        """Nobody waits for this any more (the call hung up): the pause in progress ends now, and
        its request is not sent again. False, and nothing changes, when none is in progress."""
        if self._pausing is None:
            return False
        self._pausing.set()
        return True

    async def wait(self, r, *, on_pause: Callable[[], None] | None = None) -> bool:
        """Pause for the refusal ``r``. True: ask the same request again. A cancellation (Stop)
        passes straight through."""
        self.refused = True
        if self.gave_up:
            return False
        self.limit = limit_of(r)
        now = self.clock()
        if self._since is None:
            self._since = now
        left = self._since + self.policy.budget_s - now
        if self.limit == "quota" or left < PAUSE_MIN_S:
            return self._give_up("quota" if self.limit == "quota" else "budget")
        told = retry_after(r)
        if told is None:
            pause = self.policy.backoff(self._n) * random.uniform(1 - JITTER, 1 + JITTER)  # noqa: S311
        else:
            pause = told + random.uniform(0, min(1.0, JITTER * told))  # noqa: S311
        self._n += 1
        self._pausing = asyncio.Event()
        try:
            if on_pause is not None:
                on_pause()
            self.on_busy(self.limit)
            ended = await _pause(self._pausing, min(left, max(PAUSE_MIN_S, pause)))
        finally:
            self._pausing = None
        if ended:
            return self._give_up("ended")
        self.refused = False
        self.on_again()
        return True

    def _give_up(self, why: str) -> bool:
        self.gave_up = why
        self.waited_s = round(self.clock() - (self._since or self.clock()))
        return False


async def _pause(ended: asyncio.Event, seconds: float) -> bool:
    """Sleep ``seconds``, or until ``ended``. Whether it was ended."""
    with contextlib.suppress(asyncio.TimeoutError):
        await asyncio.wait_for(ended.wait(), seconds)
    return ended.is_set()


_WAITER: ContextVar[Waiter | None] = ContextVar("rate_waiter", default=None)


@contextlib.contextmanager
def waiting(waiter: Waiter | None) -> Iterator[None]:
    """The model requests made inside wait out a 429 with ``waiter``; ``None``: none does."""
    token = _WAITER.set(waiter)
    try:
        yield
    finally:
        _WAITER.reset(token)


def retried(transport):
    """Wrap the transport: inside a `waiting` scope, a 429 is waited out and it runs again. A call
    whose contract is one request (``retry_without_thinking=False``) is left alone."""

    @functools.wraps(transport)
    async def call(*args, **kwargs):
        waiter = _WAITER.get()
        if waiter is None or kwargs.get("retry_without_thinking") is False:
            return await transport(*args, **kwargs)

        # One HQ wait per refused request, even across several pauses. Only an actual
        # pause opens the episode (a quota refusal, for instance, never waits). The chat
        # agent drives Waiter directly and does not contribute to this measurement.
        def begin():
            from . import model_waits

            cfg = args[0] if args else kwargs.get("cfg")
            stack.enter_context(model_waits.episode(cfg))

        with contextlib.ExitStack() as stack:
            first = True
            while True:
                waiter.refused = False
                r = await transport(*args, **kwargs)
                if getattr(r, "status_code", None) != STATUS:
                    waiter.answered()
                    return r
                if not await waiter.wait(r, on_pause=begin if first else None):
                    return r
                first = False

    return call


def explain(waiter: Waiter, done: str, *, who: str = "HQ") -> str:
    """The failure, in plain words: what limited the endpoint, how long it was waited for, and
    ``done`` (what had been done, the caller's own words)."""
    if waiter.gave_up == "quota":
        return f"the AI endpoint refused this: {LIMITS['quota']}. {done}"
    if waiter.gave_up == "ended":
        return f"the AI endpoint was busy, and the call ended while {who} waited for it. {done}"
    return (
        f"the AI endpoint is busy: {LIMITS[waiter.limit]}. "
        f"{who} waited {waiter.waited_s} s, then gave up. {done}"
    )
