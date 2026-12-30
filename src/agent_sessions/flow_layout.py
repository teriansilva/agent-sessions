"""Where the steps of a playbook's workflow lie on the canvas (#3013, #2981 P2b).

One JSON document (``flow-layouts.json``; ``AGENT_SESSIONS_FLOW_LAYOUTS`` overrides the path):

.. code-block:: text

    layouts: { playbook_id: { flow_id: { "at": epoch, "positions": { step_id: [x, y] } } } }

**A picture, never a playbook.** It is kept apart from the playbook's files, so moving a step
changes no revision and no digest and asks for no approval. Nothing reads it but the canvas.

* A write replaces ONE workflow's positions under the document's lock. Two workflows never
  overwrite each other; for one workflow the last write wins.
* Only for a workflow that exists. At :data:`LAYOUTS_MAX` the entries of playbooks that are proved
  gone make room; if none are, the write is refused and nothing is evicted.
* A document that is not one of ours is set aside beside the store on the next write, never
  rewritten. Until then every layout reads as "none", which the canvas answers by placing the steps
  itself.

BLOCKING (it reads the playbook and takes a file lock).
"""

from __future__ import annotations

import json
import logging
import math
import os
import time
from pathlib import Path

from .atomicjson import atomic_write_json, json_write_lock
from .playbooks import schema
from .playbooks import store as playbooks

log = logging.getLogger(__name__)

VERSION = 1
LAYOUTS_MAX = 500
COORD_MAX = 20_000
BODY_MAX = 8 * 1024


class LayoutError(ValueError):
    """A refused read or write: ``code`` is closed, ``status`` the HTTP answer."""

    def __init__(self, code: str, status: int) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


class _Damaged(Exception):
    pass


def _path() -> Path:
    return Path(
        os.environ.get(
            "AGENT_SESSIONS_FLOW_LAYOUTS",
            str(Path.home() / ".config" / "agent-sessions" / "flow-layouts.json"),
        )
    )


def _load() -> dict:
    """The layouts, empty when nothing was stored. :class:`_Damaged` for a document that isn't
    ours; an ``OSError`` stays one."""
    try:
        doc = json.loads(_path().read_bytes())
    except FileNotFoundError:
        return {}
    except (ValueError, RecursionError):
        raise _Damaged from None
    if not isinstance(doc, dict) or doc.get("version") != VERSION:
        raise _Damaged
    layouts = doc.get("layouts")
    if not isinstance(layouts, dict) or not all(isinstance(v, dict) for v in layouts.values()):
        raise _Damaged
    return layouts


def _coordinate(raw: object) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        return None
    # The bound first: `isfinite` can't take an integer too large for a float.
    if abs(raw) > COORD_MAX or not math.isfinite(raw):
        return None
    return round(float(raw), 1)


def check_positions(raw: object) -> dict[str, list[float]]:
    """``{step_id: [x, y]}``, or `LayoutError`. Never clamped: a value the canvas can't have
    produced is refused."""
    if not isinstance(raw, dict) or len(raw) > schema.MAX_STEPS:
        raise LayoutError("bad_positions", 422)
    out = {}
    for sid, at in raw.items():
        if not schema.STEP_ID_RE.fullmatch(sid) or not isinstance(at, list) or len(at) != 2:
            raise LayoutError("bad_positions", 422)
        x, y = _coordinate(at[0]), _coordinate(at[1])
        if x is None or y is None:
            raise LayoutError("bad_positions", 422)
        out[sid] = [x, y]
    return out


def _require(pid: str, fid: str) -> None:
    """The workflow exists now. Ids are matched whole before anything is looked up."""
    if not schema.PLAYBOOK_ID_RE.fullmatch(pid) or not schema.FILE_ID_RE.fullmatch(fid):
        raise LayoutError("no_workflow", 404)
    with playbooks.root_lock(exclusive=False) as root_fd:
        entry = playbooks.entry_for(root_fd, pid)
    if entry is None or entry.pb is None or fid not in entry.pb["flows"]:
        raise LayoutError("no_workflow", 404)


def read(pid: str, fid: str) -> dict[str, list[float]]:
    """The stored positions, or none: a layout that can't be read is no layout."""
    _require(pid, fid)
    try:
        entry = _load().get(pid, {}).get(fid)
        return check_positions(entry["positions"]) if entry is not None else {}
    except (_Damaged, OSError, LayoutError, KeyError, TypeError) as e:
        log.warning("flow layout: %s/%s can't be read (%s)", pid, fid, type(e).__name__)
        return {}


def _count(layouts: dict) -> int:
    return sum(len(v) for v in layouts.values())


def _drop_gone(layouts: dict) -> None:
    """Drop the layouts of playbooks that are proved gone. A library that can't be read proves
    nothing."""
    try:
        with playbooks.root_lock(exclusive=False) as root_fd:
            known = {e.id for e in playbooks._all_entries(root_fd, strict=True)}
    except Exception as e:  # noqa: BLE001 — nothing is dropped on a guess
        log.warning("flow layout: the library can't be read (%s)", type(e).__name__)
        return
    for pid in [p for p in layouts if p not in known]:
        del layouts[pid]


def write(pid: str, fid: str, positions: object, *, now: float | None = None) -> None:
    """Replace one workflow's positions; an empty object forgets them."""
    placed = check_positions(positions)
    _require(pid, fid)
    path = _path()
    with json_write_lock(path):
        try:
            layouts = _load()
        except _Damaged:
            aside = path.with_name(f"{path.name}.damaged-{int(time.time())}")
            os.replace(path, aside)
            log.warning("flow layout: the store was damaged and is kept as %s", aside.name)
            layouts = {}
        if not placed:
            layouts.get(pid, {}).pop(fid, None)
        else:
            if fid not in layouts.get(pid, {}) and _count(layouts) >= LAYOUTS_MAX:
                _drop_gone(layouts)
                if _count(layouts) >= LAYOUTS_MAX:
                    raise LayoutError("full", 409)
            layouts.setdefault(pid, {})[fid] = {
                "at": time.time() if now is None else now,
                "positions": placed,
            }
        layouts = {p: v for p, v in layouts.items() if v}
        atomic_write_json(path, {"version": VERSION, "layouts": layouts}, indent=None)
