"""A public link's visitor on a call (#2518 P3).

```
visitor ──/api/public/voice──▶ PublicCall ──UDS ws──▶ voice worker (the owner's STT/TTS)
                                   │ heard words ──▶ the visitor-turn path (`submit_visitor_turn`)
                                   └ the turn's reply, spoken ◀── the session's snapshot
```

A call spends the owner's speech endpoints and AI, so it exists only where the owner turned on
"Allow calls" for that `send` link (off by default), and it is bounded per link: one call at a
time, ``MAX_CALL_S`` per call, ``DAY_BUDGET_S`` of call time in any 24 hours and ``STARTS_PER_HOUR``
starts in any hour, counted from the share store's `share_calls` rows so a restart resets nothing.

The call is pinned to the shared session and nothing else:

- **A heard utterance is a visitor turn.** It goes through `routes.public_api.submit_visitor_turn`,
  the path a typed message takes: the mission hold, the link's fence with its row re-checked, the
  visitor's name as the author, and the owner's guardrails bound at first admission (#2518 P0),
  with the spoken-answer note (`shared_call`) added to that agent-only note. The visible turn text
  is the `[on a call]` mark and the words as heard.
- **No HQ, no put-through, no call-backs.** The visitor's socket accepts only audio, ``end`` and
  ``mute``; there is no message that reaches HQ or another session.
- **No decisions by voice.** A permission prompt or question the turn waits on is announced once
  with a FIXED line ("it's waiting on the owner"); nothing the visitor says can settle it.
- **The link decides.** Revoking the link (a store `on_end` listener), turning calls off (the
  share route), or the link expiring (re-checked every ``RECHECK_S``) ends the call at once.

What is spoken is the session's own final message, through the SAME public redactor as the
visitor's HTTP view (`share_api.redactor`: whole secrets and their encoded forms, a fixed trim at
every edge the runtime cut) BEFORE it is selected or shortened for speech, or a FIXED line. An
unreadable secret store says `UNREADABLE_LINE` and nothing of the reply. Nothing else the visitor
receives carries text from the owner's side: an end's detail (a worker's error, an endpoint) is
discarded unread, neither sent nor logged; the log gets the end's reason word only.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import secrets
import time
import uuid
from collections.abc import Awaitable, Callable

from . import (
    hq_calls_settings,
    share_api,
    shares,
    structured_runtime,
    voice_calls,
    voice_session,
    voice_setup,
)

log = logging.getLogger(__name__)

MAX_CALL_S = 15 * 60
DAY_BUDGET_S = 60 * 60
STARTS_PER_HOUR = 6
#: How often a call re-checks that its link is live and still takes calls.
RECHECK_S = 5.0
#: How often a call reads the session while a turn runs, and how long it follows one at most.
FOLLOW_POLL_S = 1.0
FOLLOW_MAX_S = MAX_CALL_S

# -- FIXED lines -------------------------------------------------------------------------------

GREETING_LINE = "You're through. Go ahead."
WAITING_LINE = "That's waiting on the owner now. It's in the chat."
REFUSED_LINE = "That couldn't go through just now. Check the chat."
UNCERTAIN_LINE = "I can't tell whether that went through. Check the chat."
STOPPED_LINE = "That was stopped."
FAILED_LINE = "That ran into an error."
DONE_LINE = "Done. It's in the chat."
LIMIT_LINE = "That's the time for this call."
BUDGET_LINE = "That's this link's call time for today."
#: Said instead of a reply when the secret-value redactor can't be built: nothing is read out.
UNREADABLE_LINE = "I can't read that reply out right now. It's in the chat."
#: A private-use character marking where the reply's messages start, through redaction.
_BREAK = "\ue000"

#: Why a call ends, as the socket's ``ended`` message names it (the client maps these).
REFUSALS = {
    "off": (409, "this link doesn't take calls"),
    "busy": (409, "a call is already in progress on this link"),
    "starts": (429, "too many calls on this link this hour; try again later"),
    "spent": (429, "this link's call time for today is used up"),
}


def offered() -> bool:
    """Whether this instance can place a call at all: calls are set up (both speech endpoints and
    voices, `hq_calls_settings.configured`)."""
    return hq_calls_settings.configured(hq_calls_settings.get())


def call_state(store: shares.ShareStore, share: shares.Share) -> dict | None:
    """What the visitor snapshot says about calls (``calls``): None when this link offers none
    (calls off, a view link, or no speech set up here), else ``{"state": "ready" | "busy" |
    "spent"}``. Reads the store and settings: call it off the loop."""
    if share.mode != "send" or not share.allow_calls or not offered():
        return None
    usage = store.call_usage(share.share_id, max_call_s=MAX_CALL_S, live=REGISTRY.ids())
    if usage["active"]:
        return {"state": "busy"}
    if usage["seconds_day"] >= DAY_BUDGET_S or usage["starts_hour"] >= STARTS_PER_HOUR:
        return {"state": "spent"}
    return {"state": "ready"}


class PublicCall:
    """One visitor's call on one link."""

    def __init__(
        self,
        *,
        store: shares.ShareStore,
        share: shares.Share,
        name: str | None,
        csrf: str,
        settings: dict,
        submit: Callable[..., Awaitable[dict]],
    ) -> None:
        self.id = secrets.token_urlsafe(16)
        #: The loop the call lives on: a revoke (in the store's thread) ends it through this.
        self.loop = asyncio.get_running_loop()
        self.store = store
        self.share_id = share.share_id
        self.session_key = share.session_key
        self.name = name
        #: The share cookie's CSRF token of the browser that admitted the call: only that browser's
        #: socket may join it.
        self.csrf = csrf
        self.settings = settings
        self.submit = submit
        self.state = "dialing"
        self.started = time.monotonic()
        #: How long this call may run: `MAX_CALL_S`, or less when the link's day budget has less
        #: left (`admit` sets it). One call per link, so nothing else spends it meanwhile.
        self.deadline_s: float = MAX_CALL_S
        self.ended = asyncio.Event()
        self.reason = ""
        self.muted = False
        self._to_client: Callable[[dict | bytes], Awaitable[None]] | None = None
        self._to_worker: Callable[[dict | bytes], Awaitable[None]] | None = None
        self._tasks: set[asyncio.Task] = set()
        self._sending = asyncio.Lock()
        self._said = 0
        #: Turns this call is following right now: "thinking" until the last settles.
        self._following = 0
        self.on_end: Callable[[PublicCall], None] | None = None
        #: The shared voice-setup lock (`voice_setup.call_lock`), held for the call's lifetime.
        self._held: contextlib.ExitStack | None = None

    def public(self) -> dict:
        return {"id": self.id, "state": self.state, "max_s": MAX_CALL_S}

    # -- plumbing ------------------------------------------------------------------------------

    async def client(self, msg: dict | bytes) -> None:
        if self._to_client is not None and self.state != "ended":
            with contextlib.suppress(Exception):
                await self._to_client(msg)

    async def worker(self, msg: dict | bytes) -> None:
        if self._to_worker is not None and self.state != "ended":
            with contextlib.suppress(Exception):
                await self._to_worker(msg)

    def side(self, coro) -> None:
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def set_state(self, state: str) -> None:
        if self.state in ("ended", state):
            return
        self.state = state
        await self.client({"t": "state", "state": state})

    async def say(self, text: str, *, kind: str = "answer") -> None:
        if self.state == "ended" or not text:
            return
        self._said += 1
        sid = f"{self.id[:8]}-{self._said}"
        await self.client({"t": "caption", "id": sid, "who": "session", "text": text, "kind": kind})
        await self.worker({"t": "say", "id": sid, "text": text})

    def join(self, to_client, to_worker) -> None:
        self._to_client, self._to_worker = to_client, to_worker

    async def connected(self) -> None:
        await self.client({"t": "connected"})
        await self.set_state("listening")
        self.side(self._watch())
        await self.say(GREETING_LINE, kind="status")

    async def end(self, reason: str) -> None:
        """End the call for ``reason`` (a closed word). There is deliberately no free-text detail:
        a worker's error can name an endpoint or echo a credential, and no sink here redacts
        arbitrary text, so it is neither shown to the visitor nor written to the log."""
        if self.state == "ended":
            return
        # Ended FIRST, before any await: a second end (a revoke racing a hang-up) is a no-op.
        self.state, self.reason = "ended", reason
        if self._held is not None:
            self._held.close()
            self._held = None
        # Recorded before the visitor hears it ended: a snapshot read after says "ready".
        with contextlib.suppress(Exception):
            await asyncio.to_thread(self.store.end_call, self.id)
        log.info("public call %s ended (%s)", self.id[:8], reason)
        msg = {"t": "ended", "reason": reason, "detail": "", "endpoint": ""}
        with contextlib.suppress(Exception):
            if self._to_client is not None:
                await self._to_client(msg)
        # Only now: the socket tears down on this event, after the visitor was told why.
        self.ended.set()
        current = asyncio.current_task()
        for task in list(self._tasks):
            if task is not current:
                task.cancel()
        if self.on_end is not None:
            self.on_end(self)

    # -- the link and the clock ----------------------------------------------------------------

    async def _watch(self) -> None:
        """End the call when its time is up or its link stops taking calls (expiry included: a
        revoke and calls turned off end it at once through their own paths)."""
        while self.state != "ended":
            left = self.deadline_s - (time.monotonic() - self.started)
            if left <= 0:
                budget = self.deadline_s < MAX_CALL_S
                await self.say(BUDGET_LINE if budget else LIMIT_LINE, kind="status")
                await self.end("budget_spent" if budget else "max_duration")
                return
            share = await asyncio.to_thread(self.store.active, self.share_id)
            if share is None or share.mode != "send" or not share.allow_calls:
                await self.end("link_ended")
                return
            await asyncio.sleep(min(RECHECK_S, max(left, 0.01)))

    # -- the worker's events -------------------------------------------------------------------

    async def on_worker_event(self, ev: dict) -> None:
        t = ev.get("t")
        if t == "ready":
            await self.connected()
        elif t == "utterance":
            text = ev.get("text")
            if isinstance(text, str) and text.strip() and not self.muted:
                words = " ".join(text.split())[:2000]
                cid = f"you-{uuid.uuid4().hex[:8]}"
                await self.client({"t": "caption", "id": cid, "who": "you", "text": words})
                self.side(self._turn(words))
        elif t == "interrupt":
            await self.client({"t": "interrupt"})
        elif t == "bot_started":
            await self.client({"t": "speaking", "on": True})
        elif t == "bot_stopped":
            await self.client({"t": "speaking", "on": False})
        elif t == "said":
            await self.client({"t": "said", "id": ev.get("id")})
        elif t == "error":
            endpoint = ev.get("endpoint")
            reason = "tts_failed" if endpoint == "tts" else "stt_failed"
            await self.end(reason)  # the worker's detail is dropped unread (see `end`)

    # -- a heard turn --------------------------------------------------------------------------

    async def _turn(self, words: str) -> None:
        """Submit what was heard as a visitor turn, follow it, and speak its reply. Submitted one
        at a time, in the order heard (a turn sent while one runs queues behind it in the
        session); each is followed on its own, so words said while a turn waits still go in."""
        async with self._sending:
            if self.state == "ended":
                return
            share = await asyncio.to_thread(self.store.active, self.share_id)
            if share is None or not share.allow_calls:
                await self.end("link_ended")
                return
            client_key = str(uuid.uuid4())
            await self.set_state("thinking")
            try:
                await self.submit(
                    self.store,
                    share,
                    name=self.name,
                    client_key=client_key,
                    text=f"{voice_session.CALL_MARK} {words}",
                    call=True,
                )
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 — every refusal is a FIXED line
                # An HTTPException (the route's refusals) or a StructuredError (the runtime's).
                status = getattr(e, "status_code", None) or getattr(e, "status", None)
                refused = isinstance(e, shares.ShareError) or (
                    isinstance(status, int) and status < 500
                )
                await self.say(REFUSED_LINE if refused else UNCERTAIN_LINE, kind="error")
                await self._settle_state()
                return
            found = await asyncio.to_thread(self.store.turn_operation, self.share_id, client_key)
            if found is None:
                await self.say(UNCERTAIN_LINE, kind="error")
                await self._settle_state()
                return
            self._following += 1
        try:
            await self._follow(found[0])
        finally:
            self._following -= 1
            await self._settle_state()

    async def _settle_state(self) -> None:
        if not self._following:
            await self.set_state("listening")

    async def _follow(self, operation_id: str) -> None:
        """Read the session until the turn settles; announce a decision it waits on ONCE (never
        answered here) and speak its reply."""
        begun = time.monotonic()
        told: set = set()
        while self.state != "ended" and time.monotonic() - begun < FOLLOW_MAX_S:
            try:
                snap = await structured_runtime.snapshot(self.session_key)
            except Exception:  # noqa: BLE001 — a failed read is retried
                snap = None
            if self.state == "ended":
                return
            turn = next(
                (
                    t
                    for t in (snap or {}).get("turns") or ()
                    if t.get("operation_id") == operation_id
                ),
                None,
            )
            for req in (snap or {}).get("pending_requests") or ():
                rid = req.get("request_id") if isinstance(req, dict) else None
                if isinstance(rid, str) and req.get("turn_id") == operation_id and rid not in told:
                    told.add(rid)  # said ONCE per request; never answered from here
                    await self.say(WAITING_LINE, kind="status")
            if turn is not None and turn.get("state") in voice_session.SETTLED:
                await self._settled(turn)
                return
            await asyncio.sleep(FOLLOW_POLL_S)

    async def _settled(self, turn: dict) -> None:
        state = turn.get("state")
        if state == "completed":
            try:
                words = await asyncio.to_thread(spoken_reply, turn)
            except Exception:  # noqa: BLE001 — no redactor, no words: fail closed
                log.warning("public call %s: a reply could not be redacted", self.id[:8])
                await self.say(UNREADABLE_LINE, kind="error")
                return
            await self.say(words or DONE_LINE)
        elif state == "interrupted":
            await self.say(STOPPED_LINE, kind="status")
        elif state == "uncertain":
            await self.say(UNCERTAIN_LINE, kind="error")
        else:
            await self.say(FAILED_LINE, kind="error")


def spoken_reply(turn: dict) -> str:
    """The words a visitor hears for a settled turn's reply: redacted FIRST, exactly as the
    visitor's HTTP view redacts it (`share_api.redactor`, the cut edges trimmed), and only then
    narrowed to the last message and made speakable. The message breaks ride through redaction
    as marks; if a mark changed what was redacted (a secret spanning a break) or a trim shifted
    it, the whole redacted reply is spoken instead — never a part chosen from unredacted text.
    Raises `template_secrets.RedactionUnavailable` (fail closed). Reads the secret store: off
    the loop."""
    r = share_api.redactor()
    reply = turn.get("reply")
    if not isinstance(reply, str) or not reply:
        return ""
    start = share_api._cut_start(turn)
    end = bool(turn.get("reply_truncated"))
    whole = r(reply, start=start, end=end)
    breaks = sorted(
        {b for b in turn.get("reply_breaks") or () if isinstance(b, int) and 0 < b < len(reply)}
    )
    if breaks and _BREAK not in reply:
        marked = "".join(
            reply[a:b] + (_BREAK if b < len(reply) else "")
            for a, b in zip([0, *breaks], [*breaks, len(reply)], strict=True)
        )
        redacted = r(marked, start=start, end=end)
        if redacted.replace(_BREAK, "") == whole:
            return voice_session.speakable_reply(redacted.split(_BREAK)[-1])
    return voice_session.speakable_reply(whole.replace(_BREAK, ""))


class Registry:
    """The calls in progress, at most one per link (the store's budget check enforces it; this
    holds the live objects so a revoke or calls-off can end one)."""

    def __init__(self) -> None:
        self.calls: dict[str, PublicCall] = {}
        self._admitting: dict[str, asyncio.Lock] = {}

    def admitting(self, share_id: str) -> asyncio.Lock:
        """One admission at a time per link: registering a call, reading which calls are live and
        recording its row happen as one step, so two taps can never both see the other's row
        as a crashed call's."""
        return self._admitting.setdefault(share_id, asyncio.Lock())

    def add(self, call: PublicCall) -> None:
        self.calls[call.id] = call

        def gone(c: PublicCall) -> None:
            if self.calls.get(c.id) is c:
                del self.calls[c.id]

        call.on_end = gone

    def discard(self, call: PublicCall) -> None:
        if self.calls.get(call.id) is call:
            del self.calls[call.id]

    def ids(self) -> frozenset[str]:
        return frozenset(self.calls)

    def get(self, call_id: object) -> PublicCall | None:
        if not isinstance(call_id, str) or not call_id.isascii():
            return None
        for cid, call in self.calls.items():
            if secrets.compare_digest(cid, call_id):
                return call
        return None

    async def end_link(self, share_id: str, reason: str) -> None:
        for call in [c for c in self.calls.values() if c.share_id == share_id]:
            await call.end(reason)

    def end_link_threadsafe(self, share_id: str, reason: str) -> None:
        """`end_link` from any thread (a store `on_end` listener runs in the revoking thread)."""
        for call in [c for c in list(self.calls.values()) if c.share_id == share_id]:
            with contextlib.suppress(RuntimeError):  # its loop has closed: nothing left to end
                call.loop.call_soon_threadsafe(lambda c=call: asyncio.ensure_future(c.end(reason)))

    async def end_all(self, reason: str) -> None:
        for call in list(self.calls.values()):
            await call.end(reason)


REGISTRY = Registry()


async def admit(
    store: shares.ShareStore,
    share: shares.Share,
    *,
    name: str | None,
    csrf: str,
    submit: Callable[..., Awaitable[dict]],
) -> PublicCall:
    """Admit a call on a link, or raise `voice_calls.CallError` with why not. The budgets are
    checked and the call recorded in one step (`ShareStore.start_call`)."""
    if share.mode != "send" or not share.allow_calls:
        raise voice_calls.CallError(*REFUSALS["off"], "off")
    settings = await asyncio.to_thread(hq_calls_settings.get)
    if not hq_calls_settings.configured(settings):
        raise voice_calls.CallError(409, "calls aren't set up here", "unconfigured")
    ready, why = await voice_calls.runtime_ready()
    if not ready:
        # The reason names this host's interpreter and paths: the operator's log, not the visitor.
        log.info("public call refused: voice runtime not ready: %s", why)
        raise voice_calls.CallError(409, "calls aren't available right now", "runtime")
    call = PublicCall(
        store=store, share=share, name=name, csrf=csrf, settings=settings, submit=submit
    )
    held = contextlib.ExitStack()
    try:
        held.enter_context(voice_setup.call_lock())
    except BlockingIOError:
        raise voice_calls.CallError(
            503, "the voice setup is being changed — try again", "busy"
        ) from None
    except OSError:
        raise voice_calls.CallError(503, "the call lock is unavailable", "runtime") from None

    def record() -> tuple[str | None, float]:
        refused = store.start_call(
            share.share_id,
            call.id,
            max_call_s=MAX_CALL_S,
            day_budget_s=DAY_BUDGET_S,
            starts_per_hour=STARTS_PER_HOUR,
            live=live,
        )
        if refused is not None:
            return refused, 0.0
        used = store.call_usage(share.share_id, max_call_s=MAX_CALL_S, live=live)["seconds_day"]
        return None, used

    try:
        # Registered, liveness read and row recorded under the link's admission lock: a call
        # admitted at the same moment waits, then finds this one live and is refused (busy).
        async with REGISTRY.admitting(share.share_id):
            REGISTRY.add(call)
            live = REGISTRY.ids()
            refused, used = await asyncio.to_thread(record)
    except BaseException:
        REGISTRY.discard(call)
        held.close()
        raise
    if refused is not None:
        REGISTRY.discard(call)
        held.close()
        raise voice_calls.CallError(*REFUSALS[refused], refused)
    call._held = held
    # The day's budget holds DURING the call: it ends when what was left at admission is spent.
    call.deadline_s = max(0.0, min(MAX_CALL_S, DAY_BUDGET_S - used))
    call.side(_end_if_never_joined(call))
    return call


async def _end_if_never_joined(call: PublicCall) -> None:
    await asyncio.sleep(voice_calls.DIAL_TIMEOUT_S)
    if call.state == "dialing":
        await call.end("not_connected")


def voice_for(settings: dict) -> str:
    """The voice a link's session answers in: the settings' woman voice (the visitor picks none)."""
    return (settings.get("voices") or {}).get("woman") or ""
