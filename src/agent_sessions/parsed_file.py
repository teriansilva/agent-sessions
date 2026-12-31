"""Check a store file once per content, not once per read (#3008).

The Library's stores are JSON files that every send and every model call reads whole and validates
record by record. The validation is what costs. :func:`load` still reads the file each time, so
there is no clock and no invalidation to get wrong; it only skips the parsing while the text is
the one it parsed last. Callers get a copy of what they pick, because writers change what they
read.

What is kept is what the file holds: a stored secret stays in its sealed form here.
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable
from pathlib import Path
from typing import Any

#: One content per use: `(use, path) -> (text, context, what parse made of it)`.
_kept: dict[tuple[str, str], tuple[str, object, Any]] = {}
_lock = threading.Lock()
#: Entries kept at once. An app has one per use; the tests have many.
_KEPT_MAX = 8


def copied(value: Any) -> Any:
    """`copy.deepcopy` for JSON data, at a third of its cost."""
    if type(value) is dict:
        return {k: copied(v) for k, v in value.items()}
    if type(value) is list:
        return [copied(v) for v in value]
    if type(value) is tuple:
        return tuple([copied(v) for v in value])
    return value


def _keep(key: tuple[str, str], kept: tuple[str, object, Any]) -> None:
    with _lock:
        _kept.pop(key, None)
        while len(_kept) >= _KEPT_MAX:
            _kept.pop(next(iter(_kept)))
        _kept[key] = kept


def wrote(use: str, path: Path, parsed: Any, *, context: object = None) -> None:
    """The caller has just written ``parsed`` to ``path`` and still holds the write lock, so the
    next read need not parse it again. Only for a write that can't make a record invalid, and
    ``parsed`` is not changed afterwards."""
    _keep((use, str(path)), (path.read_text(encoding="utf-8"), context, parsed))


def load(
    use: str,
    path: Path,
    parse: Callable[[str], Any],
    *,
    context: object = None,
    pick: Callable[[Any], Any] = lambda parsed: parsed,
    shared: bool = False,
) -> Any:
    """What ``pick`` takes from ``parse(the file's text)``, as the caller's own copy.

    ``parse`` returns JSON data (tuples allowed) and ``context`` is whatever else its result
    depends on. A failed read, or a ``parse`` or ``pick`` that raises, propagates; a ``parse``
    that raised leaves nothing kept. ``pick`` must not change what it is given; neither may a
    caller that asks for ``shared``, which skips the copy."""
    data = path.read_text(encoding="utf-8")
    key = (use, str(path))
    with _lock:
        kept = _kept.get(key)
    if kept is None or kept[1] != context or kept[0] != data:
        kept = (data, context, parse(data))
        _keep(key, kept)
    return pick(kept[2]) if shared else copied(pick(kept[2]))


#: `use -> {content key: result}`, the least recently used first.
_results: dict[str, OrderedDict[str, Any]] = {}
#: Results kept per use. Past it the oldest is worked out again, which is only slower.
_RESULTS_MAX = 4096


def once(use: str, key: str, make: Callable[[], Any], *, shared: bool = False) -> Any:
    """``make()``, worked out once for ``key``, as the caller's own copy. ``key`` must stand for
    everything the result depends on: a digest of the content, or the content itself. A ``make``
    that raises is not kept. A caller that never changes the result may ask for the ``shared`` one,
    which skips the copy."""
    with _lock:
        kept = _results.setdefault(use, OrderedDict())
        found = key in kept
        if found:
            kept.move_to_end(key)
            made = kept[key]
    if not found:
        made = make()
        with _lock:
            kept[key] = made
            while len(kept) > _RESULTS_MAX:
                kept.popitem(last=False)
    return made if shared else copied(made)
