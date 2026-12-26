"""Whether this install could have received every webhook delivery (#2481 PR B).

A missing verdict may only start a session again when nothing can have swallowed the verdict's own
delivery. Forgejo sends once. So the time this install was not receiving is recorded: between an
owner's last beat and a restart, whenever the loop stood still, when the route refused a delivery
(413, 408, 503), and when the relay connection was replaced. `docs/invariants/webhook-recovery.md`.
"""

from __future__ import annotations

import threading
import time

from . import automations_store as store

_lock = threading.Lock()
_missed: list[tuple[float, float, str]] = []
_started = False
MISSED_MAX = 200


def missed(why: str, *, since: float | None = None, now: float | None = None) -> None:
    """A delivery may have been missed between ``since`` (default: now) and now. Never raises."""
    ts = time.time() if now is None else now
    with _lock:
        if len(_missed) >= MISSED_MAX:  # merged, never dropped
            a, b, w = _missed[-1]
            _missed[-1] = (min(a, ts if since is None else since), max(b, ts), w)
            return
        _missed.append((ts if since is None else since, ts, why))


def beat(*, now: float | None = None) -> None:
    """One owner tick (blocking). Raises when the store can't take it: what is missed stays here
    and the next beat records it, with the time since the last one that landed."""
    global _started
    ts = time.time() if now is None else now
    with _lock:
        rows = list(_missed)
    store.beat(now=ts, restarted=not _started, missed=rows)
    with _lock:
        del _missed[: len(rows)]
        _started = True


def pending() -> bool:
    """Whether something missed is not recorded yet."""
    with _lock:
        return bool(_missed)


def reset_for_tests() -> None:
    global _started
    with _lock:
        _missed.clear()
        _started = False
