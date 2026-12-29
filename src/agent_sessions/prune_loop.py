"""The opt-in maintenance schedule's loop (#993 increment 3, #1042).

Off by default: nothing runs until the operator enables the schedule with full-scope consent
(:mod:`maintenance_schedule`). Env kill switch ``AGENT_SESSIONS_PRUNE_LOOP=0`` stops it on this
server whatever the settings say.

* **One owner across app instances.** A non-inherited kernel ``flock`` (``O_CLOEXEC``, beside the
  session locks) is taken before recovering anything or starting a run, so a peer instance that
  shares the stores never mistakes a live peer's run for an interrupted one, and two schedulers
  never run the same due run. A crash releases it.
* **The app's one runner.** A due run claims :class:`maintenance.Runner` once and calls the manual
  helpers in sequence — caches, missions, compaction — with no second claim. A manual submission
  to this app meanwhile gets the usual 409. A busy runner is reconsidered on the next 60-second
  sweep; nothing is queued and ``last_run`` does not move.
* **Timing.** Due = the last run's actual start plus the interval (before any run: the consent
  time plus the interval). Missed intervals collapse into one run. After this app takes ownership
  it waits a ten-minute startup grace before an overdue run.
* **Never replayed.** A ``running`` record whose owner died reads ``interrupted`` once a new owner
  holds the lock. Its steps are not resumed. A mission archive that had started finishes through
  ``mission_archive.recover_with_retry`` at boot, which neither the schedule nor its kill switch
  affects.
* **Shutdown** stops scheduling first, interrupts a compaction worker and drains the effects
  already started — recording what finished and ``interrupted`` / ``not_started`` for the rest —
  before ownership is released.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import copy
import errno
import fcntl
import logging
import os
import stat
import threading
import time

from . import maintenance, opencode_compact, sessionlock
from . import maintenance_schedule as schedule

log = logging.getLogger(__name__)

SWEEP_SECONDS = 60
STARTUP_GRACE_SECONDS = 600
#: The runner job name a manual submission's 409 names while a scheduled run holds it.
JOB = "schedule"


def loop_enabled() -> bool:
    return os.environ.get("AGENT_SESSIONS_PRUNE_LOOP", "1") != "0"


def lock_path():
    return sessionlock.lock_dir() / "maintenance-scheduler.lock"


def _take_owner_lock() -> int | None:
    """The ownership lock's descriptor, or ``None`` while another instance holds it."""
    path = lock_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1:
            raise PermissionError("the maintenance scheduler lock is not a private regular file")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except OSError as e:
        os.close(fd)
        if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
            return None
        raise


def _bounded(result: dict) -> dict:
    """A step result as retained: lists capped, their true totals kept beside them."""
    result = copy.deepcopy(result)
    for key in ("failed", "skipped"):
        if isinstance(result.get(key), list) and len(result[key]) > maintenance.FAILED_CAP:
            result.setdefault(key + "_total", len(result[key]))
            result[key] = result[key][: maintenance.FAILED_CAP]
    return result


def _step_state(name: str, result: dict) -> str:
    if name == "compact":
        return {"refused": "skipped", "interrupted": "interrupted", "done": "done"}.get(
            result.get("state"), "failed"
        )
    if result.get("interrupted"):
        return "interrupted"
    if result.get("failed_total") or result.get("failed"):
        return "failed"
    return "done"


class Service:
    """One app instance's schedule. :meth:`sweep` is the whole due check, callable from tests."""

    def __init__(
        self,
        runner: maintenance.Runner,
        compact: opencode_compact.Service,
        *,
        clock=time.time,
    ) -> None:
        self.runner = runner
        self.compact = compact
        self.clock = clock
        self.grace_until = 0.0
        self.error: str | None = None
        self._stop = threading.Event()
        # Guards `_owner` with `_stop`: a worker thread that wins the flock AFTER shutdown began
        # sees `_stop` under this lock and lets go instead of keeping it.
        self._own_lock = threading.Lock()
        self._owner: int | None = None
        self._wake: asyncio.Event | None = None
        self._loop_task: asyncio.Task | None = None
        self._job: asyncio.Future | None = None
        self._pending: dict | None = None

    # ---- reads ---------------------------------------------------------------------------------

    def snapshot(self) -> dict:
        """What the card shows (blocking — call off the loop)."""
        cfg = schedule.get()
        enabled = loop_enabled()
        next_due = schedule.due(cfg)
        if next_due is not None and self.grace_until > self.clock():
            next_due = max(next_due, self.grace_until)
        out = {k: copy.deepcopy(cfg[k]) for k in schedule.FIELDS}
        out.update(
            consented_at=cfg["consented_at"],
            consent_valid=cfg["consent_valid"],
            last_run=cfg["last_run"],
            error=cfg["error"],
            loop_enabled=enabled,
            effective_enabled=enabled and next_due is not None,
            next_due=next_due if enabled else None,
            scheduler_error=self.error,
        )
        return out

    # ---- ownership -----------------------------------------------------------------------------

    def _try_own(self) -> bool:
        with self._own_lock:
            if self._owner is not None:
                return True
            if self._stop.is_set():
                return False
        fd = _take_owner_lock()
        if fd is None:
            return False
        with self._own_lock:
            if self._stop.is_set() or self._owner is not None:
                os.close(fd)
                return self._owner is not None and not self._stop.is_set()
            self._owner = fd
            return True

    def owns(self) -> bool:
        return self._owner is not None

    def _release(self) -> None:
        with self._own_lock:
            fd, self._owner = self._owner, None
        if fd is not None:
            os.close(fd)

    # ---- plumbing ------------------------------------------------------------------------------

    def stop(self) -> None:
        self._stop.set()
        if self._wake is not None:
            self._wake.set()

    async def _drain(self, pending: asyncio.Future):
        """Await work that must finish: a cancellation stops further steps, never this one."""
        while True:
            try:
                return await asyncio.shield(pending)
            except asyncio.CancelledError:
                self.stop()
                if pending.done():
                    return pending.result()

    async def _io(self, fn):
        # The executor Future itself, so a cancellation can never hide a still-running thread.
        ctx = contextvars.copy_context()
        pending = asyncio.get_running_loop().run_in_executor(None, ctx.run, fn)
        return await self._drain(pending)

    # ---- the due check -------------------------------------------------------------------------

    async def sweep(self) -> bool:
        """One due check. True when it started a run."""
        if self._stop.is_set():
            return False
        if not await self._io(self._try_own):
            return False
        if not self.grace_until:
            self.grace_until = self.clock() + STARTUP_GRACE_SECONDS
        if self._job is not None and not self._job.done():
            return False
        if self._pending is not None:
            pending = self._pending
            with contextlib.suppress(schedule.RunReplaced):
                await self._io(lambda: schedule.record(pending))
            self._pending = None
        # Re-checked on every idle sweep, not just at boot: a prefs file that was unreadable at
        # startup must not hide a dead owner's `running` record once it reads again.
        await self._io(lambda: schedule.recover(self.clock()))
        self.error = None
        if not loop_enabled():
            self._release()
            return False
        cfg = await self._io(schedule.get)
        next_due = schedule.due(cfg)
        if next_due is None or self.clock() < max(next_due, self.grace_until):
            return False
        if self._stop.is_set():
            return False
        try:
            self._job = self.runner.start(JOB, self._run_job)
        except maintenance.MaintenanceBusy:
            return False
        return True

    async def _step(self, name: str, scope: dict) -> dict:
        if name == "caches":
            cats = list(scope["categories"])
            return await self._io(lambda: maintenance.prune_caches(cats))
        if name == "missions":
            # On the app loop, like the manual route. Asked to stop only BETWEEN missions: an
            # archive that started owns its journal.
            task = asyncio.ensure_future(
                maintenance.archive_old_missions(
                    scope["mission_archive_days"], should_stop=self._stop.is_set
                )
            )
            return await self._drain(task)
        if name == "sessions":
            # #2415: only sessions proved idle, through archive-older's own per-session body.
            task = asyncio.ensure_future(
                maintenance.archive_idle_sessions(
                    scope["session_archive_days"], should_stop=self._stop.is_set
                )
            )
            return await self._drain(task)
        return await self.compact.run_owned()

    async def _run_job(self) -> None:
        try:
            run = await self._io(
                lambda: schedule.begin(self.clock(), self.grace_until, self._stop.is_set)
            )
        except Exception as e:  # noqa: BLE001 — nothing started; say so, retry next sweep
            self.error = f"Could not start the scheduled run ({type(e).__name__})."
            return
        if run is None:
            return  # disabled, narrowed or not due any more at the durable start boundary
        steps = run["steps"]
        recording_failed = False
        for name in schedule.STEPS:
            step = steps[name]
            if step["state"] != "pending":
                continue
            if self._stop.is_set() or recording_failed:
                step["state"] = "not_started"
                continue
            step["state"] = "running"
            try:
                await self._io(lambda: schedule.record(run))
            except Exception as e:  # noqa: BLE001 — no effect starts that cannot be recorded
                step["state"] = "not_started"
                recording_failed = True
                self.error = f"Could not record maintenance progress ({type(e).__name__})."
                continue
            try:
                result = await self._step(name, run["scope"])
                step["result"] = _bounded(result)
                step["state"] = _step_state(name, result)
            except maintenance.MaintenanceBusy as e:
                step.update(state="skipped", detail=str(e))
            except Exception as e:  # noqa: BLE001 — keep what finished; never invent a rollback
                step.update(state="failed", detail=f"{type(e).__name__}: its outcome is unknown.")
            with contextlib.suppress(Exception):
                await self._io(lambda: schedule.record(run))
        states = {s["state"] for s in steps.values()}
        run["state"] = (
            "interrupted"
            if states & {"interrupted", "not_started"}
            else "failed"
            if "failed" in states
            else "done"
        )
        run["finished_at"] = self.clock()
        try:
            await self._io(lambda: schedule.record(run))
        except schedule.RunReplaced:
            pass
        except Exception as e:  # noqa: BLE001 — retried on the next sweep, before any new run
            self._pending = copy.deepcopy(run)
            self.error = f"Could not save the maintenance result ({type(e).__name__})."

    # ---- lifecycle -----------------------------------------------------------------------------

    async def run(self) -> None:
        self._loop_task = asyncio.current_task()
        self._wake = asyncio.Event()
        try:
            while not self._stop.is_set():
                try:
                    await self.sweep()
                except Exception as e:  # noqa: BLE001 — fail closed; retry on the next sweep
                    self.error = f"Scheduling is unavailable ({type(e).__name__})."
                    log.warning("maintenance schedule: %s", type(e).__name__)
                if not loop_enabled() or self._stop.is_set():
                    break
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(self._wake.wait(), timeout=SWEEP_SECONDS)
                self._wake.clear()
        except asyncio.CancelledError:
            self.stop()
        finally:
            if self._job is not None:
                with contextlib.suppress(Exception, asyncio.CancelledError):
                    await self._drain(self._job)
            self._release()

    async def shutdown(self) -> None:
        """Stop scheduling, interrupt compaction, drain what started, then release ownership."""
        self.stop()
        if self._job is not None and not self._job.done():
            await self.compact.shutdown()
        for pending in (self._job, self._loop_task):
            if pending is not None and pending is not asyncio.current_task():
                with contextlib.suppress(Exception, asyncio.CancelledError):
                    await self._drain(pending)
        self._release()
