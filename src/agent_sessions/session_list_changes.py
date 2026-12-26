"""One process-local wake hint for the authenticated sidebar (#2751).

A session is discovered only through the usual scoped list. No identifiers, user text or
per-session state live here. Another worker, a restart or an external CLI may miss a hint:
the sidebar's ordinary interval remains the fallback.
"""

from __future__ import annotations

import logging
import re
import threading
import time

_lock = threading.Lock()
_latest = 0


def publish() -> None:
    """After a durable create or new user turn, retire older walks before waking readers."""
    from . import engines  # chat_store is also imported during roster initialization

    global _latest
    try:
        engines.invalidate_scan_cache()
        with _lock:
            # One clock domain across web processes. Keep concurrent writes strictly ordered
            # here, even if the clock repeats a reading or moves back.
            _latest = max(_latest + 1, time.time_ns())
    except Exception:
        # A committed message must never look refused because its refresh hint failed.
        logging.getLogger(__name__).warning("Could not refresh session discovery", exc_info=True)


def version() -> str:
    """Fixed width so readers compare cursors without losing precision in JavaScript."""
    with _lock:
        return f"{_latest:016x}"


def changed_since(cursor: str | None) -> bool:
    # A worker with an older cursor must keep waiting. Comparing for inequality would
    # wake every time a load balancer alternates processes. Bad hints opt out of early wake.
    return bool(cursor and re.fullmatch("[0-9a-f]{16}", cursor) and version() > cursor)
