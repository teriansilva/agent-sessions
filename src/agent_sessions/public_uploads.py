"""Limits and lifetime of what public-link visitors upload (#2518).

A `send` visitor can attach files (any file, when the engine takes files). A visitor with send can
already instruct the agent in text, so a file adds data, not authority. What has to be bounded is
what visitors can make this instance hold, in memory, on disk and over time:

* **In flight, instance-wide:** at most ``MAX_IN_FLIGHT`` public uploads and ``MAX_IN_FLIGHT_BYTES``
  at once. A request over either is refused 429 with ``Retry-After`` before any byte is read. Each
  upload counts what it declared (``Content-Length``) or, without one, the most it may send.
* **Per link:** ``public_api.MAX_UPLOADS_PER_SHARE`` uploads ever stored, and a retained-byte
  budget of ``MAX_RETAINED_BYTES_PER_SHARE``, reserved with the slot
  (``ShareStore.reserve_upload``).
* **Over time:** a completed upload no turn has sent is deleted when its link ends (revoked at
  once, through ``ShareStore.on_end``; expired, at the next sweep) and by the sweep once it has
  sat unsent for ``UNSENT_TTL_S``. A dropped upload keeps its row, so it still counts against the
  link's upload count and a send that names it is refused as expired.
* **Deletion is confirmed before it is booked:** a drop marks the row dropping (no longer
  attachable, still charged), deletes the file, and only then marks it dropped. A failed or
  interrupted delete leaves it dropping, and every sweep retries it.
* **An install is journaled before it happens** (#2561): the upload route writes the file's owned
  name (``<stamp>-shared-{image|file}-<slot id><ext>``, `owned_name`) onto its pending slot, then
  links the file under exactly that name, then books it, all in ONE step under the link's fence. A
  slot left journaled but unbooked (a store error, a crash) is never deleted outright: it goes
  through dropping → delete → confirm (`drop_journaled`) on the handler's cleanup, the link's end,
  or the sweep, keeping its bytes and its place until the delete is confirmed. Cleanup deletes
  only a slot's own journaled name, which no other upload can hold.
* **A send claims, the outcome settles:** a send claims the unsent uploads it names before its
  turn is submitted (a claimed upload is never swept). Admitted: they are marked sent and kept.
  Refused before admission: the claims that attempt made are released. Unknown (a timeout, a
  crash): the claim stays, and after ``CLAIM_RECONCILE_S`` the sweep asks the session whether
  the turn exists. Found: sent. Provably absent: released. Undetermined: kept, asked again.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid

from . import shares
from .routes import upload as upload_routes

log = logging.getLogger(__name__)

MAX_IN_FLIGHT = 4
MAX_IN_FLIGHT_BYTES = 64 * 1024 * 1024
#: Bytes per second all public uploads together may bring (#2518). The server is one event loop: an
#: upload accepted at loopback speed spends it on body messages, and the operator's sends and every
#: visitor's events wait behind them. Paced, the socket is read only as fast as this (uvicorn stops
#: reading a body nobody consumes), so the loop's share stays small.
MAX_IN_FLIGHT_RATE = 16 * 1024 * 1024
#: What a refused visitor is told to wait: uploads finish in seconds.
RETRY_AFTER_S = 5
MAX_RETAINED_BYTES_PER_SHARE = 100 * 1024 * 1024
UNSENT_TTL_S = 24 * 3600
#: How often the sweep runs. Hourly, so an expired link's unsent uploads go within the hour.
SWEEP_INTERVAL_S = 3600
#: How old an open claim must be before the sweep reconciles it: well past the longest a send can
#: run (``public_api.EFFECT_TIMEOUT_S``), so only an outcome that was never learned is asked about.
CLAIM_RECONCILE_S = 3600
#: History pages (``structured_runtime.SNAPSHOT_TURNS`` turns each) a reconciliation reads before it
#: gives up for this pass and keeps the claim.
RECONCILE_MAX_PAGES = 20


class InFlight:
    """The instance-wide count of public uploads streaming now, and the bytes they may bring.
    Touched only on the event loop, so it needs no lock."""

    def __init__(self) -> None:
        self.count = 0
        self.bytes = 0
        self._next = 0.0  # when the shared schedule takes its next byte (monotonic)

    def admit(self, want: int) -> bool:
        if self.count + 1 > MAX_IN_FLIGHT or self.bytes + want > MAX_IN_FLIGHT_BYTES:
            return False
        self.count += 1
        self.bytes += want
        return True

    def release(self, want: int) -> None:
        self.count -= 1
        self.bytes -= want

    def pace(self, n: int) -> float:
        """Book ``n`` bytes just received on the shared schedule; how long to wait before reading
        more. Idle time is not banked: a burst after a quiet spell starts from now."""
        now = time.monotonic()
        start = max(now, self._next)
        self._next = start + n / MAX_IN_FLIGHT_RATE
        return start - now


IN_FLIGHT = InFlight()


def _drop(store: shares.ShareStore, share_id: str, stored: str) -> bool:
    """Drop one unsent, unclaimed upload: marked dropping under its link's fence (a send claims
    uploads under the same fence, so a send lands wholly before this — and keeps the upload — or
    after it, and is refused as expired), then the file is deleted, and only a confirmed delete
    marks it dropped and frees its bytes. A failure leaves it dropping, for the next sweep."""
    with store.fence(share_id):
        if not store.begin_drop(share_id, stored):
            return False
    try:
        upload_routes.remove_upload(stored)  # absent already counts as gone
    except OSError:
        log.warning("public uploads: could not delete a dropped upload; retried", exc_info=True)
        return False
    return store.finish_drop(share_id, stored)


def discard(store: shares.ShareStore, share_id: str, stored: str) -> bool:
    """Remove an upload whose response never reached its visitor (#1780), through the same
    dropping → delete → confirm steps as :func:`_drop`. Once the delete is confirmed the row
    goes too: nobody ever held its handle, so it does not keep one of the link's slots. A failed
    or interrupted delete leaves it dropping (booked, retried by the sweep, which then keeps the
    row as dropped like any other)."""
    with store.fence(share_id):
        if not store.begin_drop(share_id, stored):
            return False
    try:
        upload_routes.remove_upload(stored)  # absent already counts as gone
    except OSError:
        log.warning("public uploads: could not delete an abandoned upload; retried", exc_info=True)
        return False
    store.release_upload(share_id, stored)
    return True


def owned_name(slot: str, kind: str, ext: str) -> str:
    """The name a public upload's file is installed under (#2561): derived from its own pending
    slot's unique id, so no other upload can ever hold it, and it fits ``STORED_RE``. ``kind``:
    ``image`` or ``file``."""
    slot_id = uuid.UUID(slot.removeprefix("pending:")).hex
    return f"{time.strftime('%Y%m%d-%H%M%S')}-shared-{kind}-{slot_id}{ext}"


def drop_journaled(store: shares.ShareStore, share_id: str, slot: str) -> bool:
    """Drop a pending slot whose journaled install was never booked (#2561): under its link's
    fence (an install is journaled, linked and booked in one fenced step, so here it is either
    booked — and skipped — or never will be), the slot is marked dropping; then its own journaled
    name is deleted, and only a confirmed delete frees the row. A failed delete leaves it
    dropping, charged, for the next sweep. Blocking: off the loop."""
    with store.fence(share_id):
        name = store.release_upload(share_id, slot)
    if name is None:
        return False  # booked meanwhile, unjournaled (released outright), or already gone
    try:
        upload_routes.remove_upload(name)  # absent already counts as gone
    except OSError:
        log.warning("public uploads: could not delete an unbooked install; retried", exc_info=True)
        return False
    return store.forget_journaled(share_id, slot)


def release_slot(store: shares.ShareStore, share_id: str, slot: str) -> None:
    """The upload route's cleanup of a slot it never booked. An unjournaled slot is handed back
    at once; a journaled one is dropped and confirmed (`drop_journaled`). Blocking."""
    drop_journaled(store, share_id, slot)


def drop_link(store: shares.ShareStore, share_id: str) -> int:
    """Delete a link's completed, unsent uploads and its unbooked installs (its link ended).
    Blocking: off the loop."""
    n = sum(
        1 for sid, stored in store.unsent_uploads(share_id=share_id) if _drop(store, sid, stored)
    )
    unbooked = store.journaled_slots(share_id=share_id)
    return n + sum(1 for sid, slot in unbooked if drop_journaled(store, sid, slot))


def sweep(store: shares.ShareStore, *, now: float | None = None) -> int:
    """Delete every unsent upload past ``UNSENT_TTL_S``, of a link that ended, or whose delete
    did not finish, and any staging file a crash left behind. Blocking: off the loop."""
    now = time.time() if now is None else now
    if not store.exists():
        # No link was ever made here: no rows to sweep, and nothing to create. Staging files are
        # still swept: a peer's upload (#2518 P2) stages in the same folder.
        upload_routes.sweep_staging(now - shares.PENDING_UPLOAD_TTL_S)
        return 0
    n = sum(
        1
        for sid, stored in store.unsent_uploads(before=now - UNSENT_TTL_S)
        if _drop(store, sid, stored)
    )
    # Installs whose booking never happened (#2561), each under its own link's fence.
    n += sum(
        1
        for sid, slot in store.journaled_slots(before=now - shares.PENDING_UPLOAD_TTL_S)
        if drop_journaled(store, sid, slot)
    )
    upload_routes.sweep_staging(now - shares.PENDING_UPLOAD_TTL_S)
    return n


async def turn_admitted(session_key: str, operation_id: str) -> bool | None:
    """Did the session admit the turn ``operation_id``? Shared by public links and peer shares
    (`federation/uploads.reconcile`). True, False (its whole history was read
    and the turn is not there), or None (undetermined: an error, or the page budget ran out)."""
    from . import structured_runtime as runtime

    try:
        snap = await runtime.snapshot(session_key)
        turns = snap.get("turns") or []
        if any(t.get("operation_id") == operation_id for t in turns):
            return True
        before = snap.get("history_before")  # where scrolling up continues; None at the first
        for _ in range(RECONCILE_MAX_PAGES):
            if before is None:
                return False
            page = await runtime.history(session_key, before=before)
            if any(t.get("operation_id") == operation_id for t in page.get("turns") or []):
                return True
            before = page.get("before")
    except Exception:  # noqa: BLE001 — undetermined: the claim is kept and asked again
        log.warning("could not reconcile a shared send", exc_info=True)
    return None


def _decide_fenced(store: shares.ShareStore, share_id: str, claim_key: str, loop) -> bool | None:
    """In a fence-pool thread: hold the link's fence and decide the claim on what is read UNDER
    it. A same-key retry records its turn, submits and settles under this fence, so nothing read
    here can be overtaken: settle when the turn is admitted, release only when it is provably
    absent (no turn recorded, or the session's whole history read without it), keep otherwise.
    The session is asked even when the link has ended (no retry can be admitted any more, but one
    admitted before the revoke may be what the first, unfenced look missed); asking costs a read,
    and a wrong release costs a file an admitted turn names. Returns the decision, None if kept."""
    import concurrent.futures

    from .routes import public_api  # lazy: that module imports this one

    with store.fence(share_id):
        found = store.turn_operation(share_id, claim_key)
        if found is None:
            admitted: bool | None = False  # no turn recorded: the send never reached the session
        else:
            fut = asyncio.run_coroutine_threadsafe(turn_admitted(found[1], found[0]), loop)
            try:
                admitted = fut.result(timeout=public_api.EFFECT_TIMEOUT_S)
            except concurrent.futures.TimeoutError:
                fut.cancel()
                admitted = None
        if admitted is None:
            return None
        if admitted:
            store.settle_sent(share_id, claim_key)
        else:
            store.release_claims(share_id, claim_key)
        return admitted


async def reconcile(store: shares.ShareStore, *, now: float | None = None) -> int:
    """Settle claims whose send never learned its outcome (older than ``CLAIM_RECONCILE_S``).
    Returns how many were settled. A first, unfenced look settles an admitted turn at once; an
    absence seen there is never acted on: the claim is decided again under the link's fence
    (:func:`_decide_fenced`), and released only on evidence read there (review 9562)."""
    if not await asyncio.to_thread(store.exists):
        return 0
    from .routes import public_api  # lazy: that module imports this one

    now = time.time() if now is None else now
    loop = asyncio.get_running_loop()
    settled = 0
    for share_id, claim_key in await asyncio.to_thread(store.stale_claims, now - CLAIM_RECONCILE_S):
        found = await asyncio.to_thread(store.turn_operation, share_id, claim_key)
        if found is not None:
            admitted = await turn_admitted(found[1], found[0])
            if admitted is None:
                continue
            if admitted:
                await asyncio.to_thread(store.settle_sent, share_id, claim_key)
                settled += 1
                continue
        # The fence is a thread lock taken only off the loop; a fence-pool thread holds it while
        # the session is asked on the loop (as `public_api._fenced` does for a send).
        decided = await loop.run_in_executor(
            public_api._FENCE_POOL, _decide_fenced, store, share_id, claim_key, loop
        )
        if decided is not None:
            settled += 1
    return settled


async def run(store: shares.ShareStore) -> None:
    """The sweep, at startup and every ``SWEEP_INTERVAL_S``. A failed pass is retried next time."""
    while True:
        try:
            await reconcile(store)
            await asyncio.to_thread(sweep, store)
        except Exception:  # noqa: BLE001 — retried on the next pass
            log.warning("public uploads: sweep failed", exc_info=True)
        await asyncio.sleep(SWEEP_INTERVAL_S)
