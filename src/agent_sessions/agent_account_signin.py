"""Sign one of an agent's accounts in, through the vendor's own flow (#1820 P1a).

The transport is the plugin sign-in's (`plugins.signin`, #1259/#1849): binary PTY frames and
strict resize messages only, one socket at a time, a bounded grace window for a socket a phone
browser loses, and nothing sent to a session, scrollback, transcript, log, review or recap. Only
what runs differs: the reviewed recipe's login command, in the account's home, under the live
agent's launch admission (`plugins.process.spawn`, purpose ``account-signin``).

A sign-in is keyed by (agent, account): a second socket for the same account attaches to the one
running, or is refused while another owns it, exactly as for a plugin sign-in. Whether it worked is
asked of the CLI afterwards (`agent_account_store.signed_in`).

**A token sign-in (#2515).** A recipe with ``token_login`` (Claude: ``setup-token``) mints a
long-lived token instead of a refreshing login, because concurrent sessions sharing a refreshing
login log each other out. The vendor prints that token once, at the end. `TokenCapture` is the one
place output is read: from the vendor's success marker on, nothing more reaches the browser; the
token is taken from that cut-off part, sealed (`agent_tokens.save`), and the operator sees
BattleLab's own line instead. ``default`` names the agent's default login.
"""

from __future__ import annotations

import asyncio
import contextlib
import re

from fastapi import WebSocket

from . import agent_account_store, agent_accounts, agent_tokens, brand
from .plugins import process, signin

_LIVE: dict[tuple[str, str], signin._Live] = {}
#: Refused before anything ran (no such account, a broken home, another sign-in starting).
REFUSED = 4409


async def close(engine: str, account_id: str, *, timeout: float = 10) -> bool:
    """End a running sign-in now (the operator's explicit cancel). True when one was running."""
    live = _LIVE.get((engine, account_id))
    if live is None:
        return False
    live.closing.set()
    with contextlib.suppress(TimeoutError):
        await asyncio.wait_for(live.ended.wait(), timeout)
    return True


async def callback(engine: str, account_id: str, url: object) -> int:
    """Hand a pasted loopback callback to this account's running sign-in (#2106)."""
    return await signin.deliver_callback(_LIVE.get((engine, account_id)), url)


_ANSI_RE = re.compile(
    rb"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\\\)|\x1b[@-Z\\-_]"
)
_TOKEN_START = re.compile(r"sk-ant-oat01-[A-Za-z0-9_\-]+")
#: A line the vendor's renderer wrapped the token onto: nothing but token characters.
_CONTINUATION = re.compile(r"\n[ \t]*([A-Za-z0-9_\-]+)[ \t]*(?=\n)")
_HIDDEN_MAX = 64 * 1024
_OK_LINE = (
    "\r\n\x1b[32m✓ Signed in.\x1b[0m {product} keeps this login for its sessions "
    "(valid for a year); you can close this window.\r\n"
)
_NO_LOGIN_LINE = (
    "\r\n\x1b[31m✗ The sign-in finished, but no login was received.\x1b[0m Try again.\r\n"
)
_UNSAVED_LINE = "\r\n\x1b[31m✗ The login could not be kept:\x1b[0m {reason}\r\n"


def extract_token(raw: bytes) -> str | None:
    """The vendor's token in output from its success marker on, or None. ANSI is dropped and a
    token the renderer wrapped over several lines is joined back."""
    text = _ANSI_RE.sub(b"", raw).decode("utf-8", "replace").replace("\r", "")
    for start in _TOKEN_START.finditer(text):
        token, pos = start.group(0), start.end()
        while (more := _CONTINUATION.match(text, pos)) is not None:
            token += more.group(1)
            pos = more.end(1)
        if agent_tokens.valid(token):
            return token
    return None


class TokenCapture:
    """Cut a token sign-in's output at the vendor's success marker (#2515).

    Before the marker everything passes, except a tail that could be the start of a marker, held
    until the next chunk shows otherwise (so a prompt is never held back). From the marker on,
    nothing passes; it is kept, bounded, to find the token in. ``finish`` keeps the token and says
    whether that worked, in BattleLab's words."""

    MARKERS = (b"Long-lived authentication token created", b"sk-ant-oat01-")

    def __init__(self, engine: str, account_id: str):
        self.engine, self.account_id = engine, account_id
        self._carry = b""
        self._cut = False
        self._hidden = bytearray()
        self.saved = False
        self.error: str | None = None

    def _hide(self, data: bytes) -> None:
        room = _HIDDEN_MAX - len(self._hidden)
        if room > 0:
            self._hidden.extend(data[:room])

    def _held(self, buf: bytes) -> int:
        """How many trailing bytes of ``buf`` could begin a marker."""
        for n in range(min(len(buf), max(map(len, self.MARKERS)) - 1), 0, -1):
            tail = buf[-n:]
            if any(m.startswith(tail) for m in self.MARKERS):
                return n
        return 0

    def feed(self, data: bytes) -> bytes:
        if self._cut:
            self._hide(data)
            return b""
        buf, self._carry = self._carry + data, b""
        hits = [i for i in (buf.find(m) for m in self.MARKERS) if i >= 0]
        if hits:
            at = min(hits)
            self._cut = True
            self._hide(buf[at:])
            return buf[:at]
        held = self._held(buf)
        if held:
            self._carry = buf[-held:]
            return buf[:-held]
        return buf

    def finish(self, code: int) -> bytes:
        """Called once the vendor exited: keep the token, and the line the operator sees."""
        if not self._cut:
            carry, self._carry = self._carry, b""
            if code == 0:
                self.error = "the sign-in finished without a token"
                return carry + _NO_LOGIN_LINE.encode()
            return carry
        token = extract_token(bytes(self._hidden))
        self._hidden = bytearray()
        if token is None:
            self.error = "the sign-in finished without a token"
            return _NO_LOGIN_LINE.encode()
        try:
            agent_tokens.save(self.engine, self.account_id, token)
        except agent_accounts.AccountError as exc:
            self.error = str(exc)
            return _UNSAVED_LINE.format(reason=exc).encode()
        self.saved = True
        return brand.named(_OK_LINE).encode()


def running(engine: str, account_id: str) -> bool:
    return (engine, account_id) in _LIVE


async def serve(ws: WebSocket, prov, account_id: str) -> str:
    """Drive one account's sign-in over ``ws`` (already accepted). Returns the outcome state."""
    key = (prov.engine_id, account_id)
    live = _LIVE.get(key)
    if live is not None:
        await signin._attach(live, ws)
        return "attached"
    try:
        account = await asyncio.to_thread(agent_account_store.for_signin, prov, account_id)
    except agent_account_store.StoreError as exc:
        with contextlib.suppress(Exception):
            await ws.close(code=REFUSED, reason=str(exc)[:120])
        return "refused"
    if key in _LIVE:  # another socket started it while this one looked the account up
        await signin._attach(_LIVE[key], ws)
        return "attached"
    live = signin._Live()
    _LIVE[key] = live
    state = "interrupted"
    capture = TokenCapture(prov.engine_id, account_id) if account.recipe.token_login else None
    try:
        async with process.spawn(
            prov, "account-signin", cwd=account.home, account=account
        ) as terminal:
            live.unit = terminal.unit
            state, _error = await signin._drive(live, terminal, ws, capture)
            if state == "complete" and capture is not None and not capture.saved:
                state = "failed"
    except process.CleanupError:
        state = "cleanup_pending"
    except asyncio.CancelledError:
        raise
    except Exception:
        state = "failed"
    finally:
        if _LIVE.get(key) is live:
            del _LIVE[key]
        live.ended.set()
        code = 1000 if state == "complete" else REFUSED
        for sock in [ws, *(s for s, _ in live.offered)]:
            with contextlib.suppress(Exception):
                await sock.close(code=code)
        for _, released in live.offered:
            if not released.done():
                released.set_result(None)
    return state
