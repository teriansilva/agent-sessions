"""Files a peer uploads into a shared session, owner side (#2518 P2).

A peer with a ``send`` grant may attach files to the messages it sends, as a public link's
visitor may (``public_uploads.py``). A peer with send can already instruct the agent in text, so
a file adds data, not authority. What is bounded here is what a peer can make this instance hold.

**One helper, four verbs.** ``input.upload_begin`` / ``input.upload_chunk`` / ``input.upload_end``
/ ``input.upload_cancel`` (handlers in :mod:`inputs`, each admitted on the grant at ``need="send"``
first and last) all call into this module, and so does ``input.send`` when it names attachments.

**Why chunks, and how big.** A call's arguments travel in ONE open frame of at most
``channel.OPEN_INFO_MAX`` (16 KiB) as JSON, so a chunk carries :data:`CHUNK_MAX` raw bytes
(base64 inside the JSON). The channel allows ``Budgets.calls_per_minute`` calls and the share's
own reads spend from the same budget, so a file is capped at :data:`MAX_FILE_BYTES` and the guest
paces its chunks at :data:`CALLS_PER_S` (``remote.py``): a full file takes about three minutes and
leaves more than half the call budget to the share's reads. Three, not four: at four the owner's
send p95 rose past the +20% budget under four concurrent transfers (``peer-uploads.md``).

**Offsets, not sequence numbers.** A chunk names the byte ``offset`` it starts at. The owner
writes it only when ``offset`` equals what it has received; either way it answers
``{"received": n}``. A lost answer is retried from the owner's ``received`` (a repeat of
``input.upload_begin`` with the same ``client_key`` reports it), so no byte is written twice.

**Bounded in flight, on disk and over time.** At most :data:`TRANSFERS_PER_GRANT` transfers per
grant and :data:`TRANSFERS_MAX` in this process. Bytes are written to a staging file as they
arrive (``routes/upload.StagedUpload``), never gathered in memory. A grant makes at most
:data:`MAX_UPLOADS_PER_GRANT` uploads (a dropped one counts). A transfer idle for
:data:`IDLE_S` is abandoned. A completed upload no message took is dropped when its grant ends
(the revoke, the leave, the dialer round for an expiry) and after :data:`UNSENT_TTL_S`. A
receiving row whose staging this process does not hold (a restart) starts again from zero.

**Deletion is confirmed before it is booked.** A drop marks the upload dropping (no longer
attachable; a send naming it is ``expired``), deletes the file, and only then marks it dropped. A
failed or interrupted delete leaves it dropping, and every sweep retries every dropping upload.

**A send claims, the outcome settles.** A send claims the uploads it names before its turn is
recorded and submitted (a claimed upload is never dropped). Admitted: they are sent. Refused
before admission: the claims THAT attempt made go back to held. Unknown (a timeout, a lost
client, a crash): the claim stays, and after :data:`CLAIM_RECONCILE_S` :func:`reconcile` asks.
No turn recorded, or the session's whole history read without it: released. A receipt on record,
or the turn in the session: sent. Undetermined: kept, asked again next round.

**Grant-scoped handles.** The handle is the upload id, and every lookup is keyed by the grant the
call was admitted for: another grant's handle, this peer's or anyone's, is unknown.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import logging
import re
import time
from dataclasses import dataclass, field

from .. import native_images, public_uploads, shares
from .. import structured_runtime as runtime
from ..routes import upload as upload_routes
from . import channel as ch
from . import fence, store

log = logging.getLogger(__name__)

MAX_FILE_BYTES = 5 * 1024 * 1024
#: Raw bytes in one chunk: base64 makes it 4/3 larger, and the call's other arguments and JSON
#: must still fit ``channel.OPEN_INFO_MAX``.
CHUNK_MAX = 10 * 1024
#: The base64 text of the largest chunk.
CHUNK_TEXT_MAX = 4 * ((CHUNK_MAX + 2) // 3)
#: How old an open claim must be before :func:`reconcile` asks about it: well past the longest a
#: delivery can run under its fence, so only an outcome that was never learned is asked about. The
#: asking (and its page budget) is the public link's: ``public_uploads.turn_admitted``.
CLAIM_RECONCILE_S = public_uploads.CLAIM_RECONCILE_S
#: The guest's pace, per owner it sends to (``remote.py``). Measured: ``peer-uploads.md``.
CALLS_PER_S = 3
MAX_UPLOADS_PER_GRANT = 20
TRANSFERS_PER_GRANT = 2
TRANSFERS_MAX = 4
IDLE_S = 120.0
UNSENT_TTL_S = public_uploads.UNSENT_TTL_S
#: A receiving row nobody has written to in this long belongs to no live transfer (another
#: process's included: a full file takes minutes).
RECEIVING_TTL_S = 3600.0
#: Files per message: the runtime takes at most four on a turn.
ATTACHMENTS_MAX = 4

#: The extension a peer's file keeps (its name never): short, plain, never an image's.
_EXT_RE = re.compile(r"\.[A-Za-z0-9]{1,10}")

EXPIRED = "expired"
FULL = "full"
TOO_LARGE = "too_large"
INVALID = "invalid"
BUSY = "busy"

assert CHUNK_TEXT_MAX + 1024 <= ch.OPEN_INFO_MAX  # noqa: S101 — a constant relation


def valid_ext(value: object) -> bool:
    return value == "" or (
        isinstance(value, str)
        and bool(_EXT_RE.fullmatch(value))
        and value.lower() not in upload_routes.IMAGE_TYPES
    )


def decode_chunk(value: object) -> bytes:
    """A chunk's bytes from its base64 text, or :class:`channel.BadArgs`."""
    if not isinstance(value, str) or not 0 < len(value) <= CHUNK_TEXT_MAX:
        raise ch.BadArgs("data")
    try:
        data = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise ch.BadArgs("data") from None
    if not 0 < len(data) <= CHUNK_MAX:
        raise ch.BadArgs("data")
    return data


@dataclass
class Transfer:
    upload_id: str
    grant_id: str
    size: int
    ext: str
    takes_images: bool
    takes_files: bool
    staged: upload_routes.StagedUpload
    head: bytes = b""
    touched: float = field(default_factory=time.monotonic)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


class Transfers:
    """The transfers this process is receiving, by upload id. Touched on the event loop only."""

    def __init__(self) -> None:
        self.live: dict[str, Transfer] = {}

    def of(self, grant_id: str, upload_id: str) -> Transfer | None:
        t = self.live.get(upload_id)
        return t if t is not None and t.grant_id == grant_id else None

    def room(self, grant_id: str) -> bool:
        if len(self.live) >= TRANSFERS_MAX:
            return False
        return sum(1 for t in self.live.values() if t.grant_id == grant_id) < TRANSFERS_PER_GRANT

    def pop(self, upload_id: str) -> Transfer | None:
        return self.live.pop(upload_id, None)

    def idle(self, now: float | None = None) -> list[Transfer]:
        now = time.monotonic() if now is None else now
        return [t for t in self.live.values() if now - t.touched > IDLE_S and not t.lock.locked()]


def _discard(t: Transfer) -> asyncio.Future:
    return asyncio.ensure_future(asyncio.to_thread(t.staged.discard))


async def _takes(session_key: str) -> tuple[bool, bool]:
    try:
        snap = await runtime.snapshot(session_key)
    except runtime.StructuredError:
        raise ch.VerbError("unavailable") from None
    return bool(snap.get("images")), bool(snap.get("files"))


async def begin(fed, grant: store.Grant, args: dict) -> dict:
    """``input.upload_begin``: the upload of this grant with this retry key, made or found, and
    how many of its bytes this owner has. A repeat is how a guest that lost an answer learns
    where to resume."""
    st = fed.store
    takes_images, takes_files = await _takes(grant.session_key)
    if not takes_images and not takes_files:
        raise ch.VerbError(INVALID)  # this session takes no files
    cap = MAX_FILE_BYTES if takes_files else min(MAX_FILE_BYTES, native_images.MAX_IMAGE_BYTES)
    if args["size"] > cap:
        raise ch.VerbError(TOO_LARGE)
    try:
        row, _fresh = await asyncio.to_thread(
            st.begin_peer_upload,
            grant_id=grant.grant_id,
            client_key=args["client_key"],
            size=args["size"],
            limit=MAX_UPLOADS_PER_GRANT,
        )
    except store.UploadsFull:
        raise ch.VerbError(FULL) from None
    except store.StoreError:
        raise ch.VerbError("unavailable") from None
    upload_id = row["upload_id"]
    if row["state"] in ("held", "sent"):
        return {"upload_id": upload_id, "received": row["size"]}
    if row["state"] != "receiving":
        raise ch.VerbError(EXPIRED)
    live = fed.uploads.of(grant.grant_id, upload_id)
    if live is not None:
        live.touched = time.monotonic()
        return {"upload_id": upload_id, "received": live.staged.size}
    if not fed.uploads.room(grant.grant_id):
        raise ch.VerbError(BUSY)
    if row.get("stored"):
        # An install that crashed before its booking left this file: it goes (confirmed) before
        # the transfer starts over, or the next install's journal would orphan it.
        try:
            await asyncio.to_thread(upload_routes.remove_upload, row["stored"])
            await asyncio.to_thread(st.clear_peer_upload_journal, upload_id, row["stored"])
        except (OSError, store.StoreError):
            log.warning("federation: a crashed peer upload could not be cleared", exc_info=True)
            raise ch.VerbError("unavailable") from None
    # Fresh, or receiving under a staging file this process does not hold (a restart): from zero.
    try:
        staged = await asyncio.to_thread(upload_routes.StagedUpload)
    except Exception:  # noqa: BLE001 — the uploads folder: an operator problem, not the peer's
        log.warning("federation: a peer upload could not be staged", exc_info=True)
        raise ch.VerbError("unavailable") from None
    if not fed.uploads.room(grant.grant_id) or upload_id in fed.uploads.live:
        # Another call took the room (or this very upload) while the file was made.
        await asyncio.to_thread(staged.discard)
        if upload_id in fed.uploads.live:
            return {"upload_id": upload_id, "received": fed.uploads.live[upload_id].staged.size}
        raise ch.VerbError(BUSY)
    fed.uploads.live[upload_id] = Transfer(
        upload_id=upload_id,
        grant_id=grant.grant_id,
        size=row["size"],
        ext=args["ext"],
        takes_images=takes_images,
        takes_files=takes_files,
        staged=staged,
    )
    if not _fresh:
        with contextlib.suppress(store.StoreError):
            await asyncio.to_thread(st.restart_peer_upload, upload_id)
    return {"upload_id": upload_id, "received": 0}


async def chunk(fed, grant: store.Grant, args: dict) -> dict:
    """``input.upload_chunk``: write the bytes at ``offset`` when that is exactly what was
    received so far; answer what was received either way."""
    t = fed.uploads.of(grant.grant_id, args["upload_id"])
    if t is None:
        row = await asyncio.to_thread(fed.store.peer_upload, grant.grant_id, args["upload_id"])
        if row is not None and row["state"] in ("held", "claimed", "sent"):
            return {"received": row["size"]}
        raise ch.VerbError(EXPIRED)
    data = args["data"]
    async with t.lock:
        t.touched = time.monotonic()
        if args["offset"] != t.staged.size:
            return {"received": t.staged.size}
        if t.staged.size + len(data) > t.size:
            raise ch.VerbError(TOO_LARGE)
        if len(t.head) < 16:
            t.head += data[: 16 - len(t.head)]
        try:
            await asyncio.shield(asyncio.to_thread(t.staged.write, data))
        except OSError:
            # Discarded under it (cancelled, idle) or the disk: this transfer is over.
            if fed.uploads.pop(t.upload_id) is t:
                await asyncio.shield(_discard(t))
            raise ch.VerbError(EXPIRED) from None
        t.touched = time.monotonic()
        return {"received": t.staged.size}


def owned_name(upload_id: str, kind: str, ext: str) -> str:
    """The ONE name an upload is installed under (review 9564): it carries the upload id, a unique
    key, so no other upload (of any grant, sent or not) can ever hold it, and recovery that
    deletes a journaled name only ever deletes this upload's own file. Fits ``STORED_RE``."""
    return f"{time.strftime('%Y%m%d-%H%M%S')}-shared-{kind}-{upload_id}{ext}"


async def end(fed, grant: store.Grant, args: dict) -> dict:
    """``input.upload_end``: the bytes are complete; store them under a name of ours and answer
    the handle. Idempotent: a repeat after the upload was stored answers the same handle."""
    upload_id = args["upload_id"]
    t = fed.uploads.of(grant.grant_id, upload_id)
    if t is None:
        return await _stored_answer(fed, grant, upload_id)
    # The whole installation runs as ONE task holding the transfer's lock: a caller that stops
    # waiting does not release the lock (and so let a drop in) while the install goes on.
    return await asyncio.shield(_install(fed, grant, t))


async def _stored_answer(fed, grant: store.Grant, upload_id: str) -> dict:
    row = await asyncio.to_thread(fed.store.peer_upload, grant.grant_id, upload_id)
    if row is not None and row["state"] in ("held", "claimed", "sent"):
        return {"handle": upload_id, "size": row["size"]}
    raise ch.VerbError(EXPIRED)


async def _install(fed, grant: store.Grant, t: Transfer) -> dict:
    """Under ``t.lock``, with ``t`` registered until the installation has SETTLED (booked held,
    or the file taken back): every drop path (cancel, revoke, the sweep) takes the same lock for
    a live transfer, and the store's drops skip a live transfer's row, so no cleanup can find the
    destination absent, book it gone, and then have this install create it (review 9564)."""
    st = fed.store
    upload_id = t.upload_id
    async with t.lock:
        if fed.uploads.of(grant.grant_id, upload_id) is not t:
            return await _stored_answer(fed, grant, upload_id)  # a repeat that waited, or a drop
        if t.staged.size != t.size:
            raise ch.VerbError(INVALID)
        mime = native_images.sniff(t.head)
        is_image = mime is not None and t.takes_images and t.size <= native_images.MAX_IMAGE_BYTES
        if not is_image and not t.takes_files:
            fed.uploads.pop(upload_id)
            await _discard(t)
            with contextlib.suppress(store.StoreError):
                await asyncio.to_thread(st.cancel_peer_upload, grant.grant_id, upload_id)
            raise ch.VerbError(INVALID)  # a session that takes pictures only
        if is_image:
            ext = {v: k for k, v in upload_routes.IMAGE_TYPES.items()}.get(mime, "")
            name = owned_name(upload_id, "image", ext)
        else:
            name = owned_name(upload_id, "file", t.ext.lower())
        try:
            return await _install_locked(fed, t, name)
        finally:
            fed.uploads.pop(upload_id)  # settled: whatever happened is now on the row


async def _install_locked(fed, t: Transfer, name: str) -> dict:
    st = fed.store
    upload_id = t.upload_id
    # Journaled ONCE, before the file exists under it: a store failure or a crash after the link
    # leaves a receiving row naming a file only this upload can own, and recovery deletes it.
    try:
        journaled = await asyncio.to_thread(st.journal_peer_upload, upload_id, name)
    except store.StoreError:
        journaled = None
    if not journaled:
        await _discard(t)
        raise ch.VerbError("unavailable" if journaled is None else EXPIRED)
    try:
        await asyncio.to_thread(upload_routes.commit_staged_as, t.staged, name)
    except Exception:  # noqa: BLE001 — the disk; the staging file is gone, the row names the file
        log.warning("federation: a peer upload could not be installed", exc_info=True)
        raise ch.VerbError("unavailable") from None
    try:
        booked = await asyncio.to_thread(st.finish_peer_upload, upload_id, name)
    except store.StoreError:
        log.warning("federation: a peer upload could not be booked", exc_info=True)
        booked = None
    if booked:
        return {"handle": upload_id, "size": t.size}
    # Not booked: take the file back, confirmed (absent counts as gone). A failure is never
    # suppressed into an orphan: the journaled row stays for the sweep's confirmed delete.
    try:
        await asyncio.to_thread(upload_routes.remove_upload, name)
    except OSError:
        log.warning("federation: an unbooked peer upload could not be deleted", exc_info=True)
    raise ch.VerbError("unavailable" if booked is None else EXPIRED)


async def abandon(fed, grant: store.Grant, args: dict) -> dict:
    """``input.upload_cancel``: the peer takes an upload back (it removed the file before
    sending). A transfer stops and its staging goes; a held file is dropped; a claimed or sent one
    stays."""
    upload_id = args["upload_id"]
    t = fed.uploads.of(grant.grant_id, upload_id)
    if t is not None:
        await asyncio.shield(_retire(fed, t))  # waits for an install in progress to settle
    try:
        dropping = await asyncio.to_thread(fed.store.cancel_peer_upload, grant.grant_id, upload_id)
    except store.StoreError:
        raise ch.VerbError("unavailable") from None
    if dropping:
        await asyncio.to_thread(_delete, fed.store, [dropping])
    return {}


async def _retire(fed, t: Transfer, *, only_if_idle: bool = False) -> None:
    """Stop a live transfer under its lock, so an installation in progress settles first (it
    holds the lock until its row is booked or its file taken back)."""
    async with t.lock:
        if fed.uploads.live.get(t.upload_id) is not t:
            return  # settled meanwhile: its row says what became of it
        if only_if_idle and time.monotonic() - t.touched <= IDLE_S:
            return
        fed.uploads.pop(t.upload_id)
        await _discard(t)


def claim(
    st: store.Store, grant_id: str, handles: list[str], client_key: str
) -> tuple[list[str], list[str]]:
    """INSIDE the grant's fence, before a send is recorded: ``(names, made)``, the stored names of
    the uploads the message names, now claimed by ``client_key``, and the ids this attempt
    claimed. A handle this grant does not hold (unknown, another grant's, dropping or dropped,
    still receiving, another message's) refuses the whole message as ``expired``. Blocking."""
    if not handles:
        return [], []
    claimed = st.claim_peer_uploads(grant_id, handles, client_key)
    if claimed is None:
        raise ch.VerbError(EXPIRED)
    return claimed


def _delete(st: store.Store, dropping: list[tuple[str, str]]) -> int:
    """Delete each dropping upload's file and book it dropped only once it is gone (absent counts
    as gone). A failure is logged and left dropping for the next sweep. Returns how many were
    booked. Blocking."""
    done = 0
    for upload_id, name in dropping:
        try:
            upload_routes.remove_upload(name)
        except OSError:
            log.warning("federation: a dropped peer upload could not be deleted", exc_info=True)
            continue
        if st.finish_peer_drop(upload_id):
            done += 1
    return done


async def drop_grant(fed, grant_id: str) -> None:
    """A grant ended (revoked, left): its transfers stop and its unsent files go. Never raises."""
    try:
        for t in [t for t in fed.uploads.live.values() if t.grant_id == grant_id]:
            await asyncio.shield(_retire(fed, t))
        dropping = await asyncio.to_thread(
            fed.store.drop_peer_uploads, grant_id=grant_id, live=set(fed.uploads.live)
        )
        await asyncio.to_thread(_delete, fed.store, dropping)
    except Exception:  # noqa: BLE001 — retried by the round
        log.warning("federation: a grant's peer uploads could not be dropped", exc_info=True)


async def _turn_admitted(turn: dict) -> bool | None:
    """A recorded turn: admitted when the runtime's receipt is on record, else ask the session."""
    if turn.get("receipt_at") is not None:
        return True
    return await public_uploads.turn_admitted(turn["session_key"], turn["operation_id"])


async def reconcile(fed, *, now: float | None = None) -> int:
    """Settle claims whose send never learned its outcome (older than :data:`CLAIM_RECONCILE_S`).
    Returns how many were settled. A first, unfenced look settles an admitted turn at once. An
    absence seen there is decided again UNDER the grant's fence, where a retry of the same key
    claims, submits and settles: a claim is released only on evidence read under it. Never
    raises."""
    st = fed.store
    now = time.time() if now is None else now
    settled = 0
    try:
        stale = await asyncio.to_thread(st.stale_peer_claims, now - CLAIM_RECONCILE_S)
    except Exception:  # noqa: BLE001 — retried next round
        log.warning("federation: peer upload claims could not be read", exc_info=True)
        return 0
    for grant_id, client_key in stale:
        try:
            turn = await asyncio.to_thread(st.get_peer_turn, grant_id, client_key)
            if turn is not None:
                admitted = await _turn_admitted(turn)
                if admitted is None:
                    continue
                if admitted:
                    await asyncio.to_thread(st.settle_peer_uploads, grant_id, client_key)
                    settled += 1
                    continue
            # An absence seen outside the fence is never acted on: a parked retry of the same
            # key may have been admitted since (review 9562). Decide again under the fence.

            async def decide(grant_id=grant_id, client_key=client_key) -> bool | None:
                turn = await asyncio.to_thread(st.get_peer_turn, grant_id, client_key)
                admitted = False if turn is None else await _turn_admitted(turn)
                if admitted is None:
                    return None
                settle = st.settle_peer_uploads if admitted else st.release_peer_uploads
                await asyncio.to_thread(settle, grant_id, client_key)
                return admitted

            if await fence.run_fenced(st.directory, grant_id, decide) is not None:
                settled += 1
        except Exception:  # noqa: BLE001 — this claim is asked again next round
            log.warning("federation: a peer upload claim could not be settled", exc_info=True)
    return settled


async def sweep(fed, *, now: float | None = None) -> int:
    """The dialer round's share: idle transfers end; unsent files of ended or expired grants,
    those unsent for a day, and every one whose delete did not finish, go; a staging file a crash
    left behind goes. Returns how many were booked dropped. Never raises."""
    now = time.time() if now is None else now
    try:
        for t in fed.uploads.idle():
            await asyncio.shield(_retire(fed, t, only_if_idle=True))
        # A live transfer of a grant that ended stops, under its lock (an install in progress
        # settles first), before the store drops anything of that grant.
        for t in list(fed.uploads.live.values()):
            g = await asyncio.to_thread(fed.store.get_grant, t.grant_id)
            if g is None or g.state != "live" or (g.expires_at is not None and g.expires_at <= now):
                await asyncio.shield(_retire(fed, t))
        # Only this process installs, and only for a transfer it holds: the store's drops skip
        # those rows. After a restart nothing is live, and the cleanup is authoritative.
        live = set(fed.uploads.live)

        def drop() -> list[tuple[str, str]]:
            dropping = fed.store.drop_peer_uploads(
                unsent_before=now - UNSENT_TTL_S,
                receiving_before=now - RECEIVING_TTL_S,
                ended_at=now,
                every_dropping=True,  # a delete that failed or was interrupted, of any grant
                live=live,
            )
            upload_routes.sweep_staging(now - shares.PENDING_UPLOAD_TTL_S)
            return dropping

        dropping = await asyncio.to_thread(drop)
        return await asyncio.to_thread(_delete, fed.store, dropping)
    except Exception:  # noqa: BLE001 — retried on the next round
        log.warning("federation: the peer upload sweep failed", exc_info=True)
        return 0


#: The verbs this owner offers on a shared session (``session.snapshot``'s ``tools``). A guest
#: draws a tool only when its owner offers it, so an older owner shows the plain composer and is
#: never sent a verb it does not know (an unknown verb counts against the channel). ``call``: this
#: owner takes ``input.send``'s ``call: true`` and answers the turn's id (#2518 P4); the call itself
#: runs on the guest, which spends its own voice.
TOOLS = ("send_now", "upload", "call")
