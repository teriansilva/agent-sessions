"""The webhook address (#2221): ``POST /hooks/w/{webhook_id}`` for a webhook from the list. Read
`docs/invariants/webhooks.md`. The retired review loop's own address (``/hooks/a/…``, #2202,
removed in #2222) answers the uniform 404 for every id.

**The state-changing routes with no session cookie, no CSRF token and no Origin check**, so they
authenticate themselves: an HMAC-SHA256 of the raw body under the webhook's secret, in any common
header form (`webhooks.signature_header`). No provider is configured or needed.

* **Uniform 404.** An unknown or malformed id, a webhook with no secret, and a missing or bad
  signature all answer the same body, each after one HMAC: nothing can be enumerated. A bad
  signature for an existing webhook is counted on it.
* **Bounded, and never at a signed delivery's cost** (#2481). The body is read incrementally and
  refused (413) past `forge_hook.BODY_MAX`, within `READ_S` (408), `READS` at a time.
  A rate limit answers 429 only to what carried no valid signature, so unsigned traffic can't crowd
  out a signed delivery; a signed one is kept, within the inbox's own bound.
* **Recorded once, decided per automation.** A verified delivery updates the webhook's last delivery
  (time, event label, and its SHAPE — field names and types, never values), then each target
  automation decides on its own (`webhook_actions.handle`). A list webhook accepts deliveries
  before any automation uses it, so a test delivery can teach the wizard its fields.
* **Kept before it is acknowledged** (#2481): the delivery is sealed in the inbox
  (`webhook_inbox`) before the 202; one that can't be kept answers 503.
* **No echo.** 202 ``{"accepted": true}``. **Kill switch:** ``AGENT_SESSIONS_AUTOMATION_LOOP=0``
  refuses every delivery (503).
"""

from __future__ import annotations

import asyncio
import collections
import contextlib
import hashlib
import json
import logging
import re
import time

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .. import (
    automation_runner,
    brand,
    forge_hook,
    webhook_actions,
    webhook_channel,
    webhook_inbox,
    webhooks,
)
from .. import automations_store as store
from ..transient import is_transient

log = logging.getLogger("agent_sessions.routes.hooks")

#: The retired review loop's per-automation address (#2202): every id is the uniform 404 now.
RETIRED_PREFIX = "/hooks/a/"
LIST_PREFIX = "/hooks/w/"
_ID_RE = re.compile(r"^[a-z0-9]{1,64}$")
#: Requests WITHOUT a valid signature that are answered (and counted on their webhook) a minute;
#: more are 429 and cost no write. A signed delivery is never refused for its rate.
UNSIGNED_PER_MIN = 120
#: Bodies read at a time, and how long one may take to arrive: what bounds unsigned traffic's cost.
READS = 16
READ_S = 10.0
#: How long the answer waits for the delivery's shape to be recorded.
NOTE_WAIT_S = 0.5
_NOT_FOUND = {"detail": "Not Found"}
_NO_STORE = {"Cache-Control": "no-store"}
#: A stand-in secret, so a delivery for nothing still costs one HMAC (the same timing class).
_DUMMY = hashlib.sha256(b"agent-sessions hooks: no such automation").hexdigest()

_TASKS: set[asyncio.Task] = set()


class _Window:
    """A sliding one-minute window of arrivals. Process-local: a second instance has its own."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self._seen: dict[str, collections.deque] = {}

    def allow(self, key: str, now: float) -> bool:
        q = self._seen.setdefault(key, collections.deque())
        while q and now - q[0] >= 60:
            q.popleft()
        if len(q) >= self.limit:
            return False
        q.append(now)
        if len(self._seen) > 4096:  # bounded: forget idle keys
            for k in [k for k, v in self._seen.items() if not v]:
                del self._seen[k]
        return True


_UNSIGNED = _Window(UNSIGNED_PER_MIN)
_READING: dict[int, asyncio.Semaphore] = {}


def _reading() -> asyncio.Semaphore:
    """The running loop's reading slots (a semaphore belongs to one loop)."""
    loop = id(asyncio.get_running_loop())
    if loop not in _READING:
        _READING.clear()
        _READING[loop] = asyncio.Semaphore(READS)
    return _READING[loop]


def reset_for_tests() -> None:
    _UNSIGNED._seen.clear()


def _not_found() -> JSONResponse:
    return JSONResponse(_NOT_FOUND, status_code=404, headers=_NO_STORE)


def _refuse_unsigned() -> JSONResponse:
    """What carried no valid signature: the uniform 404, or past the rate 429, whatever the id."""
    if not _UNSIGNED.allow("*", time.monotonic()):
        return JSONResponse({"detail": "slow down"}, status_code=429, headers=_NO_STORE)
    return _not_found()


async def _read_capped(request: Request) -> bytes | None:
    """The body, or None past `forge_hook.BODY_MAX` (read incrementally, never buffered past it)."""
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > forge_hook.BODY_MAX:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def _cannot_answer(exc: Exception) -> bool:
    """The store can't be used now (locked, or a newer build's): no answer about any webhook."""
    return is_transient(exc) or (isinstance(exc, store.StoreError) and exc.status == 503)


def _secrets(wid: str | None) -> list[str]:
    if not wid:
        return []
    try:
        return webhooks.secrets(wid)
    except store.StoreError as exc:
        if _cannot_answer(exc):
            raise  # that is not "no such webhook" (#2479)
        return []


def _unavailable() -> JSONResponse:
    """The store could not be read, so nothing was verified or decided (#2479): an answer a sender
    can act on, the same for every id, never the 404 of a webhook that does not exist."""
    webhook_channel.missed(brand.named("{product} could not take a delivery"))
    return JSONResponse(
        {"detail": "try again later"}, status_code=503, headers={**_NO_STORE, "Retry-After": "30"}
    )


def _shape(body: bytes) -> list[dict] | None:
    try:
        return webhooks.shape_of(json.loads(body))
    except (ValueError, UnicodeDecodeError, RecursionError):
        return None


def _event_label(headers: dict) -> str:
    for name in ("x-forgejo-event", "x-gitea-event", "x-github-event"):
        if headers.get(name):
            return forge_hook.display(headers.get(name))
    return "delivery"


def _task(coro, name: str) -> asyncio.Task:
    task = asyncio.get_running_loop().create_task(coro, name=name)
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)
    return task


async def _received(wid: str, headers: dict, body: bytes) -> None:
    with contextlib.suppress(Exception):
        await asyncio.to_thread(
            webhooks.note_delivery, wid, _event_label(headers), "received", shape=_shape(body)
        )


async def _decide(
    noted: asyncio.Task,
    entry: str,
    targets: list[str],
    body: bytes,
    headers: dict,
    wid: str,
    registry,
) -> None:
    """Hand a kept delivery to each automation it is for, each deciding alone. Its inbox entry goes
    once all of them decided; otherwise the scheduler's owner decides the rest."""
    await asyncio.wait({noted})  # its note comes before what it started
    try:
        got = await asyncio.gather(
            *(
                webhook_actions.handle(
                    aid,
                    body,
                    headers,
                    registry=registry,
                    source=wid,
                    entry=webhook_inbox.base(entry),
                )
                for aid in targets
            )
        )
        if all(got):
            with contextlib.suppress(Exception):  # left as undecided: decided again, harmlessly
                await asyncio.to_thread(webhook_inbox.decided, entry)
    finally:
        webhook_inbox.release(entry)


def register(app: FastAPI, *, registry=None) -> None:
    async def _deliver(request: Request, wid: str | None, targets) -> JSONResponse:
        """One signed delivery to webhook ``wid``: verified once, recorded once (time, event label,
        shape — never values), then handed to each target automation, each deciding alone."""
        if not automation_runner.loop_enabled():
            return JSONResponse(
                {"detail": "automations are switched off on this server"},
                status_code=503,
                headers=_NO_STORE,
            )
        try:
            async with _reading():
                body = await asyncio.wait_for(_read_capped(request), READ_S)
        except TimeoutError:
            if wid:
                webhook_channel.missed(brand.named("{product} gave up on a delivery (too slow)"))
            return JSONResponse({"detail": "too slow"}, status_code=408, headers=_NO_STORE)
        if body is None:
            if wid:
                webhook_channel.missed(brand.named("{product} refused a delivery (too large)"))
            return JSONResponse({"detail": "too large"}, status_code=413, headers=_NO_STORE)
        try:
            secrets = await asyncio.to_thread(_secrets, wid)
        except Exception as exc:
            if not _cannot_answer(exc):
                raise
            log.warning("webhooks: a delivery was answered 503, the store can't be read (%s)", exc)
            return _unavailable()
        header = webhooks.signature_header(request.headers)
        if not secrets:
            # The same HMAC an existing webhook would cost, then the same answer.
            forge_hook.signature_ok(body, header, [_DUMMY])
            return _refuse_unsigned()
        if not forge_hook.signature_ok(body, header, secrets):
            refused = _refuse_unsigned()
            if refused.status_code == 404:
                with contextlib.suppress(Exception):
                    await asyncio.to_thread(webhooks.note_unsigned, wid)
            return refused
        headers = {k.lower(): v for k, v in request.headers.items()}
        # KEPT BEFORE IT IS ACKNOWLEDGED (#2481), for the automations that listen now. What can't be
        # read or written is refused, never lost.
        try:
            wanted = await asyncio.to_thread(targets)
            entry = (
                await asyncio.to_thread(webhook_inbox.put, wid, body, _event_label(headers), wanted)
                if wanted
                else None
            )
        except Exception:  # noqa: BLE001 — a store or an inbox that can't take it now
            log.warning("webhook %s: a delivery could not be kept", wid, exc_info=True)
            return _unavailable()
        # Recorded (shape, never values) beside the answer: a locked store must not make the sender
        # give up on a delivery that is kept already (a forge waits a few seconds).
        noted = _task(_received(wid, headers, body), f"webhook:{wid}:received")
        if entry is not None:
            _task(
                _decide(noted, entry, wanted, body, headers, wid, registry),
                f"webhook:{wid}:{entry}",
            )
        await asyncio.wait({noted}, timeout=NOTE_WAIT_S)
        return JSONResponse({"accepted": True}, status_code=202, headers=_NO_STORE)

    @app.post(RETIRED_PREFIX + "{aid}")
    async def retired_hook(aid: str) -> JSONResponse:
        # #2202's per-automation address, retired with the review loop (#2222): nothing is
        # routed, nothing is read, and the answer is the one an unknown webhook gets.
        return _not_found()

    @app.post(LIST_PREFIX + "{wid}")
    async def list_hook(wid: str, request: Request) -> JSONResponse:
        # A webhook from the list (#2221): accepted even before any automation uses it, so its
        # first test delivery can teach the wizard its fields. Each enabled automation that
        # picked it decides on its own.
        try:
            # Asked for a malformed id too, so a store that can't answer is the same 503 for every
            # id and says nothing about which webhooks exist.
            known = await asyncio.to_thread(webhooks.exists_pickable, wid) and _ID_RE.match(wid)
        except Exception as exc:
            if not _cannot_answer(exc):
                raise
            log.warning("webhooks: a delivery was answered 503, the store can't be read (%s)", exc)
            return _unavailable()
        target = wid if known else None
        return await _deliver(request, target, lambda: webhooks.consumers(wid) if known else [])


async def drain(timeout: float = 5.0) -> None:
    """Shutdown: let deliveries already being handled finish (their runs drain separately)."""
    pending = [t for t in _TASKS if not t.done()]
    if pending:
        await asyncio.wait(pending, timeout=timeout)
