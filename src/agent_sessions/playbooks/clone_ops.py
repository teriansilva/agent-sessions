"""A clone as an operation the wizard can ask about (#2519).

A clone can outlast a proxy's read timeout, so `POST /api/playbooks/clone` with an `operation_id`
answers at once and the clone runs on a worker thread; `status` reads the record.

* **Admission is atomic.** One lock covers the look-up and the insert, so two posts of one id
  start one clone.
* **An id is bound to its request** (`CloneRequest.binding()`: URL, parent, name, sign-in kind,
  username, token source). The same id with the same binding returns the same operation, running
  or ended, and never starts a second clone; with another binding it is refused. A typed token is
  outside the binding and is never kept here, so a corrected token under an ended id still gets
  the recorded outcome: a retry is a NEW id.
* **A running operation is never dropped.** Ended ones are kept `RETAIN_S`, at most `RETAIN_MAX`.
* **No queue.** The place (`repo_git.acquire_slot`) is taken at admission; at capacity the post
  is refused at once, so no credential-bearing request waits in memory.
* **In memory only.** After a restart an id is unknown, and that is reported as unknown: a
  folder at the destination is not proof that this operation made it.

The record holds the binding, the state and the redacted outcome. Never a credential.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from dataclasses import dataclass, field

from ..error_text import said
from . import repo_git, store

log = logging.getLogger(__name__)

RETAIN_S = 3600.0
RETAIN_MAX = 64
_ID = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")

_lock = threading.Lock()


@dataclass
class _Operation:
    binding: tuple[str, ...]
    state: str = "running"
    ended: float | None = None
    result: dict | None = None
    error: dict | None = field(default=None)


_operations: dict[str, _Operation] = {}


def operation_id(raw: object) -> str:
    if not isinstance(raw, str) or not _ID.fullmatch(raw):
        raise store.StoreError(
            said(
                "operation_id must be a lower-case UUID",
                "errorsPlaybooks.cloneOps.operationIdLowerCase",
            )
        )
    return raw


def _public(op_id: str, op: _Operation) -> dict:
    out: dict = {"operation_id": op_id, "state": op.state}
    if op.result is not None:
        out["result"] = op.result
    if op.error is not None:
        out["error"] = op.error
    return out


def _sweep(now: float) -> None:
    """Forget ended operations past their time, then the oldest ended ones past the count.
    Called under the lock. A running operation is never a candidate."""
    ended = sorted(
        ((op.ended, op_id) for op_id, op in _operations.items() if op.ended is not None),
    )
    keep = len(ended)
    for when, op_id in ended:
        if now - when > RETAIN_S or keep > RETAIN_MAX:
            del _operations[op_id]
            keep -= 1


def start(raw_id: object, body: object) -> dict:
    """Admit `body` under `raw_id`, or return the operation that id already names."""
    op_id = operation_id(raw_id)
    request, typed = repo_git.parse_clone(body)
    with _lock:
        _sweep(time.time())
        known = _operations.get(op_id)
        if known is not None:
            if known.binding != request.binding():
                raise store.Conflict(
                    said(
                        "this operation id already names another clone",
                        "errorsPlaybooks.cloneOps.operationIdAlreadyNames",
                    )
                )
            return _public(op_id, known)
        if not repo_git.acquire_slot():
            raise repo_git.busy()
        op = _Operation(request.binding())
        _operations[op_id] = op
        try:
            threading.Thread(
                target=_work, args=(op_id, op, request, typed), name="clone", daemon=True
            ).start()
        except BaseException:
            del _operations[op_id]
            repo_git.release_slot()
            raise
        return _public(op_id, op)


def _work(op_id: str, op: _Operation, request: repo_git.CloneRequest, typed: str | None) -> None:
    result: dict | None = None
    error: dict | None = None
    try:
        result = repo_git.run_clone(request, typed, slot_held=True)
    except store.StoreError as e:
        error = {"detail": e.detail, "status": e.status, "kind": repo_git.failure_kind(e)}
    except BaseException:  # noqa: BLE001 - the record must end, whatever broke
        log.exception("clone operation %s failed", op_id)
        error = {
            "detail": said("the clone failed", "errorsPlaybooks.repoGit.cloneFailed"),
            "status": 500,
            "kind": "other",
        }
    with _lock:
        op.state = "done" if error is None else "failed"
        op.result, op.error, op.ended = result, error, time.time()


def status(raw_id: object) -> dict:
    """The operation's record. Never waits on the worker."""
    op_id = operation_id(raw_id)
    with _lock:
        op = _operations.get(op_id)
        if op is None:
            raise store.StoreError(
                said(
                    "no clone is known under that id; if one was running, its outcome is unknown",
                    "errorsPlaybooks.cloneOps.cloneKnownUnderId",
                ),
                status=404,
            )
        return _public(op_id, op)


def reset_for_test() -> None:
    with _lock:
        _operations.clear()
