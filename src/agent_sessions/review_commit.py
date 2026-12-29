"""Off-loop metadata commits for the session reviewer."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
from functools import partial

from . import metadata


def snapshot(key: str) -> tuple[str, metadata.SessionMeta, dict[str, str]]:
    """Resolve the sidecar row and aliases from a single read, off the event loop."""
    index, aliases, _ = metadata.load_checked()
    resolved = metadata.resolve_in(key, index, aliases)
    return resolved, index.get(resolved, metadata.SessionMeta()), aliases


def store_initial_title(key: str, title: str) -> None:
    """Shared by the model's first title and adoption of an existing one."""
    metadata.patch(metadata.resolve_key(key), initial_title=title)


async def write(fn, /, *args, **kwargs):
    """Run one complete blocking mutation and own it until the inode lock is released.

    A cancelled review must finish its write before another attempt or shutdown takes over.
    Keep the executor Future itself. Shutdown can cancel a separate asyncio task wrapping
    ``to_thread`` while its worker thread is still mutating the sidecar.
    """
    context = contextvars.copy_context()
    pending = asyncio.get_running_loop().run_in_executor(
        None, context.run, partial(fn, *args, **kwargs)
    )
    try:
        return await asyncio.shield(pending)
    except asyncio.CancelledError:
        while not pending.done():
            # Repeated cancellation can interrupt this wait. The executor keeps the write.
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait({pending})
        if not pending.cancelled():
            pending.exception()  # Observe any storage error while preserving cancellation.
        raise
