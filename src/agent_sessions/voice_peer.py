"""Calling a session a peer shares (#2518 P4): the remote party leg of a call.

```
browser ──/ws/voice/{id}──▶ Call ──▶ party: a peer's shared session (`SessionLeg.remote`)
   heard words ──▶ this instance's own send route, ``call: true`` ──federation──▶ the owner
   the reply of THAT turn ◀── this instance's remote snapshot / events routes ◀── the owner
```

The call runs on THIS instance, on its own speech endpoints, as any call of its operator does:
no audio crosses the federation channel, and the owner spends nothing on voice. Every read and
write goes through this instance's own federation routes (`asgi_call`, as the operator), so the
grant checks, the owner's redaction and the channel's budgets are theirs, unchanged.

- **Admission** (`resolve`): the key is a remote key that this instance's own listing holds as
  an API grant at ``send``, and the owner offers ``call`` in its snapshot's ``tools`` (an older
  owner does not know ``input.send``'s ``call``). A direct call only: HQ never puts the Commander
  through to one (`voice_session.resolve`'s ``remote_ok``), and there is no Back to HQ on it.
- **A heard utterance is ONE send.** The ``client_key`` is minted when the words are heard and
  the send carries ``call: true``: the owner binds its spoken-answer note (`shared_call`) to the
  turn's agent-only note and answers the turn's id. The call follows THAT turn and no other: a
  reply is spoken only for a turn this call sent. An unknown outcome is said
  (`unconfirmed_line`) and NEVER resent.
- **What the peer cannot do by typing, it cannot do by voice.** A permission prompt or question
  the turn waits on is announced ONCE with a FIXED line and never answered by voice; "stop"
  says it is the owner's to stop (a peer has no interrupt); a call-back is a local session's.
- **The share decides.** When this instance's listing no longer holds the grant at ``send``
  (revoked, left, expired, downgraded: a refused read re-resolves it, the owner's hints refresh
  it), the call says so and ends (``share_ended``), checked every `RECHECK_S`.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from dataclasses import dataclass

from . import asgi_call, engines
from .federation import grants

log = logging.getLogger(__name__)

#: How often a call checks that the share still holds at ``send``.
RECHECK_S = 5.0
#: The tool word an owner offers when it takes ``input.send``'s ``call`` (`uploads.TOOLS`).
TOOL = "call"
LISTING = "/api/federation/remote"
#: How a session a peer shares is addressed (`federation.remote.PREFIX`, pinned equal by test).
#: The call path never imports the mirror's module: it reads only through the listing route,
#: which lists a key only once `federation.remote.key` validated every part of it.
PREFIX = "peer:"


def is_remote(key: object) -> bool:
    return isinstance(key, str) and key.startswith(PREFIX)


# -- FIXED lines ------------------------------------------------------------------------------

NO_HQ_LINE = "This call is only with the shared session. Hang up to call HQ."
NO_STOP_LINE = "Only the owner can stop that turn. It's in the chat."
NO_CALL_BACK_LINE = "I can't call you back about a shared session. It's in the chat."


def unconfirmed_line(title: str) -> str:
    return f"Delivery to {title} isn't confirmed, and I won't send it again. Check the chat."


def decision_line(title: str) -> str:
    return f"{title} is waiting on a decision. It's in the chat."


def share_ended_line(title: str) -> str:
    return f"{title} isn't shared with you for sending any more, so the call ends."


@dataclass(frozen=True)
class RemoteRef:
    """Where a peer's shared session is read and written on THIS instance."""

    peer_id: str
    grant_id: str

    @property
    def base(self) -> str:
        return f"{LISTING}/{self.peer_id}/{self.grant_id}"

    @property
    def snapshot(self) -> str:
        return f"{self.base}/snapshot"

    @property
    def events(self) -> str:
        return f"{self.base}/events"

    @property
    def turns(self) -> str:
        return f"{self.base}/turns"


def _body(resp: asgi_call.Response) -> dict:
    return resp.body if isinstance(resp.body, dict) else {}


async def listed(app, operator, key: str) -> tuple[bool, dict | None]:
    """``(read, row)``: whether this instance's listing could be read, and the row of ``key`` in
    it (None when it is not listed). Read as the operator, through the listing route."""
    resp = await asgi_call.call(app, operator, "GET", LISTING, None)
    rows = _body(resp).get("remote")
    if resp.status != 200 or not isinstance(rows, list):
        return False, None
    return True, next((r for r in rows if isinstance(r, dict) and r.get("key") == key), None)


def sendable(row: dict | None) -> bool:
    """A listed API grant this instance may send on."""
    return bool(row and row.get("kind") == grants.KIND_API and row.get("level") == "send")


async def resolve(app, operator, key: str, block: dict, hq_voice: str):
    """The leg for the remote session ``key``, or `voice_session.Unavailable` with the FIXED
    line. Nothing is written: a remote key is no local session, so its voice pick is not kept."""
    from . import voice_session as vs

    nobody = vs.unavailable_line("That shared session")
    read, row = await listed(app, operator, key)
    if not read:
        raise vs.Unavailable(nobody, "unavailable")
    if row is None:
        raise vs.Unavailable(nobody, "not_shared")
    title = vs.spoken_title(row.get("title"))
    if not sendable(row):
        raise vs.Unavailable(vs.unavailable_line(title), "not_send")
    ref = RemoteRef(peer_id=str(row.get("peer_id")), grant_id=str(row.get("grant_id")))
    snap = await asgi_call.call(app, operator, "GET", ref.snapshot, None)
    s = _body(snap)
    tools = s.get("tools") if isinstance(s.get("tools"), list) else []
    if snap.status != 200 or s.get("read_only"):
        raise vs.Unavailable(vs.unavailable_line(title), "unavailable")
    if TOOL not in tools:
        raise vs.Unavailable(vs.unavailable_line(title), "no_call")  # an older owner
    voice, shared = vs.session_voice(block, key, hq_voice)
    engine = row.get("engine")
    prov = engines.get_any(engine) if isinstance(engine, str) else None
    label = str(prov.manifest.display.name or "") if prov is not None else ""
    return vs.SessionLeg(
        key=key,
        title=title,
        engine=label[:40],
        project=str(row.get("peer_name") or "")[:80],
        voice=voice,
        voice_shared=shared,
        voices=tuple(v for v in vs.voice_pool(block) if v != hq_voice)[: vs.VOICES_OFFERED],
        remote=ref,
    )


async def submit(call, leg, words: str, op: str) -> None:
    """Send heard words as ONE message with ONE ``client_key`` (`op`), in the order heard, and
    follow the turn the owner names. Never resent: an outcome that is not a receipt is said."""
    from . import voice_session as vs

    ref: RemoteRef = leg.remote
    async with leg.sending:
        if not vs._here(call, leg):
            return
        body = {"client_key": op, "text": f"{vs.CALL_MARK} {words}", "call": True}
        await call.set_state("thinking")
        try:
            resp = await asgi_call.call(call.app, call.operator, "POST", ref.turns, body)
        except Exception:  # noqa: BLE001 — a write that raised may still have landed
            log.warning("voice call %s: a shared session's send outcome is unknown", call.id)
            await vs._settle_state(call, leg)
            await call.say(unconfirmed_line(leg.title), kind="error", leg=leg)
            return
        out = _body(resp)
        turn_id = out.get("turn_id")
        handoff = out.get("handoff")
        if 400 <= resp.status < 500 and not resp.truncated:
            await vs._settle_state(call, leg)
            await call.say(vs.refused_line(leg.title), kind="error", leg=leg)
            return
        if handoff == "not_sent":
            await vs._settle_state(call, leg)
            await call.say(vs.refused_line(leg.title), kind="error", leg=leg)
            return
        if (
            resp.status >= 300
            or resp.truncated
            or handoff == "uncertain"
            or not isinstance(turn_id, str)
            or not turn_id
        ):
            # A timeout, a lost peer, an unknown receipt: the owner may still deliver it. Said,
            # and never sent again (the operator can see it in the chat).
            await vs._settle_state(call, leg)
            await call.say(unconfirmed_line(leg.title), kind="error", leg=leg)
            return
        leg.running.append(turn_id)
        queued = handoff == "queued"
        if not queued:
            leg.accepted += 1
            leg.queue_told = False
            call._side(vs._cue(call, leg, turn_id, vs._cue_bound(call, leg)))
    if queued and not leg.queue_told:
        leg.queue_told = True
        await call.say(vs.queued_line(leg.title), kind="status", heard=False, leg=leg)
    call._side(vs.follow(call, leg, turn_id))


async def watch(call, leg) -> None:
    """End the call once this instance no longer holds the share at ``send``. A listing that
    can't be read is not an answer: the next check decides."""
    from . import voice_session as vs

    while vs._here(call, leg):
        await asyncio.sleep(RECHECK_S)
        if not vs._here(call, leg):
            return
        try:
            read, row = await listed(call.app, call.operator, leg.key)
        except Exception:  # noqa: BLE001 — a failed read is retried
            log.debug("voice call %s: the share check failed; retried", call.id)
            continue
        if read and not sendable(row):
            log.info("voice call %s: the shared session's grant ended", call.id)
            with contextlib.suppress(Exception):
                await call.hang_up_after(share_ended_line(leg.title), "share_ended", leg=leg)
            if call.hang_up is None:
                # The line could not be said (muted playback, a failed take): it ends anyway.
                await call.end("share_ended")
            return
