"""Observe HQ rate-limit waits and concurrent background model traffic (#2483).

Only fixed numeric aggregates leave this module. The mean of the 0/100 overlap
samples is the percentage of waits that overlapped background HTTP attempts.
"""

from __future__ import annotations

import contextlib
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

from . import ai_providers, aitasks, perfstats

#: One wait episode's elapsed wall time, milliseconds.
METRIC_WAIT_MS = "hq_rate_wait_ms"
#: One wait episode: ``100.0`` when same-endpoint background work overlapped it, else ``0.0``.
METRIC_OVERLAP_PCT = "hq_rate_wait_overlap_pct"
#: One wait episode: how many same-endpoint background attempts overlapped it.
METRIC_BACKGROUND_CALLS = "hq_rate_wait_background_calls"

_KEY = tuple[str, str]
_MAX_ENDPOINTS = 64


@dataclass
class _Endpoint:
    """Only live work holds an origin and key fingerprint in memory."""

    inflight: int = 0
    started: int = 0
    waiters: int = 0


_LOCK = threading.Lock()
_ENDPOINTS: dict[_KEY, _Endpoint] = {}


def _endpoint_key(cfg: Any) -> _KEY | None:
    """The request's ephemeral endpoint identity, or ``None`` when it cannot be derived. Never
    raises: an unusable ``cfg`` just makes the call unmeasurable."""
    try:
        if not isinstance(cfg, dict):
            return None
        origin = ai_providers._origin(cfg.get("base_url"))
        if not origin:
            return None
        return (str(origin), ai_providers.fingerprint(cfg.get("api_key")))
    except Exception:  # noqa: BLE001 — measurement must never fail the work it measures
        return None


def _endpoint(key: _KEY) -> _Endpoint | None:
    """Called under _LOCK. Leave excess origins unmeasured without evicting active work."""
    ep = _ENDPOINTS.get(key)
    if ep is None and len(_ENDPOINTS) < _MAX_ENDPOINTS:
        ep = _ENDPOINTS[key] = _Endpoint()
    return ep


def _retire(key: _KEY, ep: _Endpoint) -> None:
    if not ep.inflight and not ep.waiters:
        del _ENDPOINTS[key]


@contextlib.contextmanager
def attempt(cfg: Any) -> Iterator[None]:
    """Count one actual outbound background attempt, including a retry."""
    key = _endpoint_key(cfg) if aitasks.is_background() else None
    if key is None:
        yield
        return
    with _LOCK:
        ep = _endpoint(key)
        if ep is not None:
            ep.inflight += 1
            ep.started += 1
    try:
        yield
    finally:
        if ep is not None:
            with _LOCK:
                ep.inflight -= 1
                _retire(key, ep)


@contextlib.contextmanager
def episode(cfg: Any) -> Iterator[None]:
    """One HQ hold, from the first pause through success, failure or cancellation.

    Overlap counts attempts active at entry plus new starts while waiting. This is
    constant work even with multiple waiters on different event loops and threads.
    """
    key = _endpoint_key(cfg)
    if key is None:
        yield
        return
    with _LOCK:
        ep = _endpoint(key)
        if ep is not None:
            ep.waiters += 1
            completed_before = ep.started - ep.inflight
            started = time.monotonic()
    try:
        yield
    finally:
        if ep is not None:
            with _LOCK:
                calls = ep.started - completed_before
                elapsed = time.monotonic() - started
                ep.waiters -= 1
                _retire(key, ep)
            perfstats.record_batch(
                {
                    METRIC_WAIT_MS: elapsed * 1000.0,
                    METRIC_OVERLAP_PCT: 100.0 if calls else 0.0,
                    METRIC_BACKGROUND_CALLS: float(calls),
                }
            )
