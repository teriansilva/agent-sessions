"""What a connected account holds, as its server says it now (#3039): the calendars and address
books of a calendar account, the folders of a mailbox. HQ uses all of them, so nothing about them is
stored; a calendar or folder made later is simply in the next answer.

**Finding out is not a permission.** An answer is kept for `KEEP_S` in memory, keyed by the
connector, its generation, server and account, so a changed account starts anew. Whether HQ may read
or write is asked of the store at every request (`store.token_for`), never of this list.

**One slow server never holds up the rest.** Whoever can't wait gives a time (``within``); the
question itself goes on, and its answer is there for the next one who asks.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable

from .. import connector_http
from .adapters import caldav, for_kind

KEEP_S = 60.0
#: How long `hq.list_connectors` waits for one account.
LIST_S = 8.0

_kept: dict[tuple, tuple[float, dict]] = {}
_asking: dict[tuple, asyncio.Task] = {}


def _key(bound: connector_http.Bound) -> tuple:
    return (bound.instance_id, bound.generation, bound.origin, bound.principal)


def forget(bound: connector_http.Bound) -> None:
    """The kept answer is out of date: something in it could not be read."""
    _kept.pop(_key(bound), None)


async def _ask(key: tuple, ask: Callable[[], Awaitable[dict]]) -> dict:
    got = await ask()
    now = time.monotonic()
    for old in [k for k, (at, _v) in _kept.items() if now - at >= KEEP_S]:
        _kept.pop(old, None)
    _kept[key] = (now, got)
    return got


async def _known(
    bound: connector_http.Bound,
    ask: Callable[[], Awaitable[dict]],
    within: float | None,
    fresh: bool,
) -> dict:
    key = _key(bound)
    held = _kept.get(key)
    if held is not None and not fresh and time.monotonic() - held[0] < KEEP_S:
        return held[1]
    task = _asking.get(key)
    if task is None or task.done() or task.get_loop() is not asyncio.get_running_loop():
        task = _asking[key] = asyncio.create_task(_ask(key, ask))

        def done(t: asyncio.Task) -> None:
            if _asking.get(key) is t:
                del _asking[key]
            if not t.cancelled():
                t.exception()  # seen, also when nobody waits any more

        task.add_done_callback(done)
    try:
        return await asyncio.wait_for(asyncio.shield(task), within)
    except TimeoutError:
        raise connector_http.ConnectorError(
            "timeout", "the server did not answer in time"
        ) from None


async def collections(
    bound: connector_http.Bound, *, within: float | None = None, fresh: bool = False
) -> dict:
    """``{rows: [{path, name, write, shared}], missing: {kind: error}}``. A kind the server did not
    answer for is in ``missing``, never just absent; no answer at all raises, and isn't kept."""

    async def ask() -> dict:
        rows, missing = await caldav.account(bound)
        return {"rows": rows, "missing": missing}

    got = await _known(bound, ask, within, fresh)
    if got["missing"]:
        forget(bound)  # asked again next time, not in a minute
    return got


async def folders(
    bound: connector_http.Bound, *, within: float | None = None, fresh: bool = False
) -> dict:
    """``{folders: [{name, label}], cut}``: a mailbox's folders, Inbox first."""
    return await _known(bound, lambda: for_kind(bound.adapter).folders(bound), within, fresh)
