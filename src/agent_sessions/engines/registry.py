"""Engine registry + the engine-qualified-id key functions (split out of the single-file
``engines.py``, #265 S1).

A small registry merges the **present** providers so ``/api/sessions`` is engine-agnostic,
and ``parse_key`` is the single gate that resolves an id to its provider and validates the
native shape before any dispatch. See the package ``__init__`` docstring for the identity model.
"""

from __future__ import annotations

import contextlib
import contextvars
import logging
import os
import secrets
import stat
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, replace
from pathlib import Path
from types import MappingProxyType

from .. import perfstats
from ..chat_store import ChatStoreKind
from ..scanner import Session
from . import base
from .antigravity import AntigravityProvider
from .claude import ClaudeProvider
from .codex import CodexProvider
from .copilot import CopilotProvider
from .gemini import GeminiProvider
from .kimi import KimiProvider
from .opencode import OpenCodeProvider
from .opencode2 import OpenCode2Provider
from .shell import ShellProvider

log = logging.getLogger("agent_sessions.engines")

_ROSTER_LOCK = threading.RLock()
_REQUEST_ROSTER = contextvars.ContextVar("engine_roster_generation", default=None)
_GENERATION = 0
_RELOAD_SIGNAL = None
_COMMIT_SEEN = None
#: The boundary check's unchanged-file shortcut (#2413). Each holds ``(fingerprint, state)`` of
#: the last pass that VERIFIED and fully read its files: the fingerprint is taken BEFORE that
#: read, so a write racing it always differs next time, and the state (``_RELOAD_SIGNAL`` /
#: ``_COMMIT_SEEN``) must still be the one that pass left. Anything else takes the full pass.
_RELOAD_CHECKED = None
_COMMIT_CHECKED = None
_VIEW_FACTORIES: dict[str, Callable] = {}
_VIEW_RESTORERS: dict[str, Callable] = {}


@dataclass(frozen=True)
class Roster:
    generation: int
    providers: tuple
    by_id: object
    retiring: object
    removed: frozenset
    bare_id_engine: str | None
    problems: object
    retirement_problems: tuple
    views: object


def capture() -> Roster:
    """One complete roster, including consumer views, copied under the publication lock.

    No request holds this lock while doing I/O. The captured objects bind provider manifest,
    generation root and provenance together; reload cannot mutate them underneath a reader.
    Keeping the existing globals as the write seam preserves isolated provider fixtures.
    """
    with _ROSTER_LOCK:
        return Roster(
            _GENERATION,
            tuple(_PROVIDERS),
            MappingProxyType(dict(_BY_ID)),
            MappingProxyType(dict(_RETIRING)),
            frozenset(_REMOVED),
            _BARE_ID_ENGINE,
            MappingProxyType(dict(LOAD_PROBLEMS)),
            tuple(RETIREMENT_PROBLEMS),
            MappingProxyType({name: factory() for name, factory in _VIEW_FACTORIES.items()}),
        )


_UNKNOWN = object()


def _fingerprint(path: Path):
    """What an unchanged file looks like to ``lstat``: an atomic replacement is a new inode, an
    in-place write moves size/mtime/ctime, and chmod/chown/ACL edits move ctime. ``None`` is a
    missing file (a state of its own); any other failure is `_UNKNOWN`, which never matches."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError:
        return _UNKNOWN
    return (
        st.st_dev,
        st.st_ino,
        st.st_size,
        st.st_mtime_ns,
        st.st_ctime_ns,
        st.st_mode,
        st.st_uid,
        st.st_gid,
        st.st_nlink,
    )


def _chain_fingerprint(directory: Path):
    """Every input `provenance.open_verified` checks on the directories it walks, from ``/`` to
    ``directory``: identity, type, mode, owner, group and access ACL — not mtime, since sibling
    state files are replaced in the state directory all the time. A swapped component (a symlink,
    a new directory), a chmod, chown or ACL edit anywhere on the chain re-verifies (#2413).

    Group MEMBERSHIP is the one input no stat shows (`provenance._group_is_private` reads the
    group database). So wherever the walk's verdict could depend on it — a directory that is
    group-writable or carries an ACL, other than a root-owned sticky ancestor the walk exempts —
    the chain is `_UNKNOWN`: no shortcut, every scope re-verifies (Hermes on #2413)."""
    from ..plugins import provenance

    chain = []
    walked = [Path("/")]
    for part in directory.parts[1:]:
        walked.append(walked[-1] / part)
    for index, current in enumerate(walked):
        try:
            st = os.lstat(current)
        except OSError:
            return _UNKNOWN
        acl = provenance._acl_of(str(current))
        exempt = st.st_uid == 0 and st.st_mode & stat.S_ISVTX and index < len(walked) - 1
        if not exempt and (acl is not None or st.st_mode & 0o020):
            return _UNKNOWN
        chain.append((st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid, acl))
    return tuple(chain)


def _unchanged(fingerprint: tuple, checked, state) -> bool:
    return _UNKNOWN not in fingerprint and checked == (fingerprint, state)


def _settled(before: tuple, measure: Callable[[], tuple], state):
    """The record of a completed full pass, or None. It binds the fingerprint taken BEFORE the
    pass, and only when the files still match it AFTER: anything that moved during the pass —
    a replacement between the fingerprint and the read, a racing writer — is read again next
    time instead of being cached against bytes it did not describe."""
    return (before, state) if _UNKNOWN not in before and measure() == before else None


def sync_requested(*, full: bool = True) -> None:
    """Observe an explicit reload on another worker before starting new work/read scope.

    ``full=False`` (a read scope, never admission) skips the verified read while ``reload.json``
    and every directory above it are exactly as the last completed full pass found them (#2413).
    """
    from ..plugins import manager, storage

    global _RELOAD_SIGNAL, _RELOAD_CHECKED
    root = storage.root()
    path = root / "reload.json"

    def measure() -> tuple:
        return (str(path), _chain_fingerprint(root), _fingerprint(path))

    before = measure()
    if not full and _unchanged(before, _RELOAD_CHECKED, _RELOAD_SIGNAL):
        return
    with _ROSTER_LOCK:
        signal = storage.read(path)
        if signal is not None:
            if set(signal) != {"id"}:
                raise manager.ManagerError("the roster reload request is unreadable")
            marker = (str(path), manager._operation_id(signal["id"]))
            if marker != _RELOAD_SIGNAL:
                # A failed build preserves the old captured readers and remains pending. A new
                # launch cannot use that old generation: its admission retries this boundary.
                reload()
                _RELOAD_SIGNAL = marker
        _RELOAD_CHECKED = _settled(before, measure, _RELOAD_SIGNAL)


def request_reload() -> None:
    """Publish a durable reload request; every worker observes it at its next boundary."""
    import uuid

    from ..plugins import storage

    with storage.locked("worker", wait=0), storage.locked("launch"):
        with storage.locked("reload.json") as path:
            storage.write(path, {"id": str(uuid.uuid4())})
        sync_requested()


def current() -> Roster:
    return _REQUEST_ROSTER.get() or capture()


@contextlib.contextmanager
def snapshot_scope(*, fresh: bool = False, require_current: bool = False):
    """Pin reads at a boundary; new-work admission requires a successful reload check."""
    from ..plugins import provenance

    reload_problem = None
    if fresh or _REQUEST_ROSTER.get() is None:
        try:
            sync_requested(full=require_current)
        except (OSError, ValueError, provenance.ProvenanceError):
            if require_current:
                raise
            # A damaged reload hint must not take login/health or existing attachments down.
            # Keep the last complete read view; live_provider never permits this fallback.
            reload_problem = "roster reload is unavailable; new work is refused"
        sync_committed(full=require_current)
    view = capture() if fresh else current()
    if reload_problem:
        view = replace(view, problems=MappingProxyType({**view.problems, "reload": reload_problem}))
    token = _REQUEST_ROSTER.set(view)
    try:
        yield _REQUEST_ROSTER.get()
    finally:
        _REQUEST_ROSTER.reset(token)


def admission_snapshot() -> Roster:
    """The roster a release-skew admission check reads (#2165): the packaged manifests, the
    committed manager rows and the recorded retirement facts, built WITHOUT publishing a
    generation, reconciling retirement or saving anything, and without any storage lock.

    `reload` is not read-only (`_apply_retirement` saves the roster state), so the helper process
    that runs `native_worker.admit_queued` for an older worker uses this instead. A retiring or
    removed engine is absent from ``by_id``, which admission refuses as removed. The process-wide
    tables `_build_roster` fills are restored, so nothing a reader sees changes.
    """
    from ..plugins import roster_state

    recorded = roster_state.load()
    with _ROSTER_LOCK:
        before, labels = dict(LOAD_PROBLEMS), dict(_API_LABELS)
        try:
            providers = _build_roster()
            problems = dict(LOAD_PROBLEMS)
        finally:
            LOAD_PROBLEMS.clear()
            LOAD_PROBLEMS.update(before)
            _API_LABELS.clear()
            _API_LABELS.update(labels)
    by_id = {p.engine_id: p for p in providers}
    return Roster(
        _GENERATION,
        tuple(providers),
        MappingProxyType(by_id),
        MappingProxyType({}),
        frozenset((set(recorded.removed) | set(recorded.manifests)) - set(by_id)),
        None,
        MappingProxyType(problems),
        tuple(recorded.problems),
        MappingProxyType({}),
    )


def sync_committed(*, full: bool = True) -> None:
    """Reconcile the revision committed with enable/disable before admitting any new work.

    ``full=False`` (a read scope, never admission) skips the verified read of the manager state
    while it, its revision marker and their directory are exactly as the last completed full pass
    found them (#2413). An unreadable state is never cached: it re-reads every time, as before."""
    from ..plugins import manager, provenance, storage

    global _COMMIT_SEEN, _COMMIT_CHECKED
    state = storage.root()

    def measure() -> tuple:
        return (
            str(state.absolute()),
            _chain_fingerprint(state),
            _fingerprint(state / manager.DOCUMENT),
            _fingerprint(state / manager.REVISION_MARKER),
        )

    before = measure()
    if not full and _unchanged(before, _COMMIT_CHECKED, _COMMIT_SEEN):
        return
    with _ROSTER_LOCK:
        root = str(state.absolute())
        unavailable = (root, "unavailable")
        try:
            doc = manager.snapshot()
        except (OSError, ValueError, provenance.ProvenanceError):
            # The existing overlay publishes no live providers and a diagnostic problem on
            # corrupt/unreadable manager state. Publish that closed roster once, instead of
            # making every HTTP route (even login and health) raise before its handler runs.
            if _COMMIT_SEEN != unavailable:
                reload()
                _COMMIT_SEEN = unavailable
            return
        revision = doc.get("roster_revision")
        if revision is None:
            if _COMMIT_SEEN == unavailable:
                reload()  # restoration of legacy/empty state must recover too
                _COMMIT_SEEN = (root, None)
            _COMMIT_CHECKED = _settled(before, measure, _COMMIT_SEEN)
            return  # legacy/no manager changes; preserve the explicit fixture reload seam
        stamp = (root, revision)
        if stamp != _COMMIT_SEEN:
            reload()
            _COMMIT_SEEN = stamp  # a failed build is retried, never admitted on the old roster
        _COMMIT_CHECKED = _settled(before, measure, _COMMIT_SEEN)


def register_view(name: str, factory: Callable, restore: Callable) -> None:
    with _ROSTER_LOCK:
        _VIEW_FACTORIES[name] = factory
        _VIEW_RESTORERS[name] = restore


def live_provider(engine_id: str):
    """New-work admission deliberately bypasses a request's older snapshot."""
    from .. import engines

    with snapshot_scope(fresh=True, require_current=True):
        return engines.get(engine_id)


def admits(prov) -> bool:
    if prov is None:
        return False
    live = live_provider(prov.engine_id)
    if live is None:
        return False

    # An unchanged in-tree reload may rebuild the wrapper. A managed generation's root/record
    # must still be identical: matching the manifest alone would admit the replaced binary.
    def binding(p):
        return (getattr(p, "manifest", None), getattr(p, "root", None), getattr(p, "_record", None))

    return live is prov or binding(live) == binding(prov)


#: `store.layout` → the in-tree store kind that implements it (#853 P2). A kind is behaviour only —
#: scanning, lookup, reconcile, the unattended hooks. Identity, argv, capabilities and the binary
#: come from the engine's manifest (`plugins/first_party/<id>/plugin.toml`).
STORE_KINDS: dict[str, type] = {
    "claude-projects": ClaudeProvider,
    "opencode-sqlite": OpenCodeProvider,
    "opencode2-sqlite": OpenCode2Provider,
    "codex-rollouts": CodexProvider,
    "gemini-tmp": GeminiProvider,
    "antigravity-cli": AntigravityProvider,
    "kimi-code": KimiProvider,
    "copilot-sessions": CopilotProvider,
    "shell-records": ShellProvider,
    "battlelab-chat": ChatStoreKind,
}


#: Why a manifest did not load, by loader key — surfaced read-only on `/api/engines` (#853 P4) so
#: a broken plugin is visible on the Agents page instead of only in the journal. Never executable.
LOAD_PROBLEMS: dict[str, str] = {}
#: Labels of native API clients ever dropped for an invalid source (#1311), so the picker can name
#: one beside its `LOAD_PROBLEMS` reason. Display only: membership in LOAD_PROBLEMS decides.
_API_LABELS: dict[str, str] = {}


def _build_roster(first_party_dir: Path | None = None) -> list[base.EngineProvider]:
    """Load in-tree defaults plus complete committed manager generations (#853 P5).

    Dropped local manifests never reach this list. A malformed identity is reported and disabled
    rather than taking down the other providers; an unreadable manager document refuses new work.
    """
    from ..plugins import load_first_party

    loaded = load_first_party(first_party_dir=first_party_dir)
    if first_party_dir is None:
        from ..plugins import manager

        loaded = manager.overlay(loaded)
    LOAD_PROBLEMS.clear()
    LOAD_PROBLEMS.update(loaded.problems)
    for key, why in loaded.problems.items():
        log.error("engine manifest %s did not load: %s", key, why)
    roster: list[base.EngineProvider] = []
    if not loaded.providers:
        # Never a silent empty sidebar: with no manifests every id fails `parse_key` and every
        # session 404s, so this is logged at the loudest level the app has.
        log.critical("no engine manifests loaded — the roster is EMPTY (%s)", loaded.problems)
    for prov in loaded.providers.values():
        layout = prov.manifest.store.layout if prov.manifest.store else None
        kind = STORE_KINDS.get(layout)
        if kind is None:
            log.error(
                "engine manifest %s names store layout %r with no kind", prov.engine_id, layout
            )
            continue
        try:
            roster.append(prov.attach_kind(kind()))
        except ValueError:
            LOAD_PROBLEMS[prov.engine_id] = "the agent manifest does not match its store kind"
            log.error("engine %s does not match its store kind", prov.engine_id)
    # Sources are resolved only after every store kind is attached. A native API client may
    # reference only an active PTY agent, so chains/cycles cannot survive this single pass.
    from ..plugins import api_source

    by_id = {p.engine_id: p for p in roster}
    valid = []
    for prov in roster:
        if prov.manifest.runtime == "api":
            try:
                api_source.validate_provider(prov, by_id)
            except api_source.SourceError as exc:
                LOAD_PROBLEMS[prov.engine_id] = str(exc)
                _API_LABELS[prov.engine_id] = prov.manifest.identity.label
                log.error("engine %s has an invalid API source: %s", prov.engine_id, exc)
                continue
        valid.append(prov)
    return valid


# Order is scan/display order (`display.order` in each manifest); a provider only surfaces when
# present. Shell is last — the agent engines lead, and the always-present plain terminal (#636)
# trails them.
_PROVIDERS: list[base.EngineProvider] = _build_roster()
_BY_ID: dict[str, base.EngineProvider] = {p.engine_id: p for p in _PROVIDERS}
#: The one engine whose ids may arrive without an `engine:` prefix (pre-multi-engine bookmarks).
_BARE_ID_ENGINE: str | None = next(
    (p.engine_id for p in _PROVIDERS if p.manifest.session_id.legacy_bare_id), None
)


#: Callbacks run after every `reload` — for the few consumers that keep a VIEW of the roster
#: (`agent_usage.REPORTERS`, its panel list). Registering one is how a consumer stays conformant.
_RELOAD_LISTENERS: list[Callable[[], None]] = []


def on_reload(fn: Callable[[], None]) -> Callable[[], None]:
    _RELOAD_LISTENERS.append(fn)
    return fn


def reload(first_party_dir: Path | None = None) -> None:
    """Publish a complete roster generation; existing requests keep their captured view.

    ``first_party_dir`` is the isolated fixture seam. Live publication starts with packaged
    manifests and overlays only complete committed operator-owned manager records.
    """
    global _PROVIDERS, _BY_ID, _BARE_ID_ENGINE, _GENERATION, _RETIRING, _REMOVED
    with _ROSTER_LOCK:
        old = capture()
        token = _REQUEST_ROSTER.set(None)  # consumer builders must see the candidate generation
        try:
            roster = _build_roster(first_party_dir)
            _PROVIDERS = roster
            _BY_ID = {p.engine_id: p for p in roster}
            _BARE_ID_ENGINE = next(
                (p.engine_id for p in roster if p.manifest.session_id.legacy_bare_id), None
            )
            for fn in list(_RELOAD_LISTENERS):
                fn()
            _apply_retirement()
            _GENERATION += 1
            invalidate_scan_cache()
        except BaseException:
            _PROVIDERS, _BY_ID = list(old.providers), dict(old.by_id)
            _RETIRING, _REMOVED = dict(old.retiring), set(old.removed)
            _BARE_ID_ENGINE = old.bare_id_engine
            LOAD_PROBLEMS.clear()
            LOAD_PROBLEMS.update(old.problems)
            RETIREMENT_PROBLEMS[:] = old.retirement_problems
            for name, view in old.views.items():
                _VIEW_RESTORERS[name](view)
            raise
        finally:
            _REQUEST_ROSTER.reset(token)


# --- retirement (#853 P3) -------------------------------------------------------------------------
#
# An engine whose manifest is gone at a reload is not simply forgotten:
#
# * with a live `dtach` master left it RETIRES — rebuilt from the recorded manifest copy
#   (`plugins.roster_state`) so `parse_key` still validates its ids and ATTACH still works, but it
#   is in no listing, has no entrypoint, and every new-work path refuses it with "agent removed";
# * with none left it is REMOVED — its copy is dropped and its id tombstoned, so the refusal still
#   says "agent removed" rather than "unknown engine" until a manifest with that id loads again.
#
# Nothing stored is touched: sessions stay on disk and in the sidecar, budgets stay in prefs.

REMOVED_REASON = "agent removed"
_RETIRING: dict[str, base.EngineProvider] = {}
_REMOVED: set[str] = set()
#: What the last retirement pass refused in the recorded state — reported, never acted on.
RETIREMENT_PROBLEMS: list[str] = []


def _engines_with_masters(candidates=()) -> set[str] | None:
    """Engine ids with a dtach socket whose master is NOT provably dead — or ``None`` when the
    runtime directory could not be listed at all.

    ``None`` is UNKNOWN, never "no masters" (Hermes on PR #1132): a transient permission or I/O
    error is not evidence that any session ended, and reading it as such would delete the only
    recorded manifest of an engine whose sessions are still running.

    Sockets are matched against the CANDIDATE engine ids (the recorded ones) with the same
    sanitising `ptybridge.socket_path` applies, and a socket counts for EVERY candidate it could
    belong to. A file name alone cannot prove ownership: `my-agent-abc123.sock` is both
    `my-agent:abc123` and `my:agent-abc123`. Picking one owner — the first hyphen (independent
    review of #1132) or the longest prefix (Hermes on #1132) — would call the other dead and delete
    its only recorded manifest while its session runs. Ambiguity is uncertainty, and uncertainty
    keeps an engine reachable.

    Verdict-aware on purpose (#355): a starved master can time out a probe, and UNKNOWN read as
    dead would end an engine's retirement while its session is still running — stranding exactly
    the terminal this whole mechanism exists to keep reachable. Only DEAD counts as gone.
    """
    from .. import dirnames, ptybridge

    prefixes = [(ptybridge._UNSAFE.sub("_", e) + "-", e) for e in candidates]
    out: set[str] = set()
    try:
        entries = dirnames.paths(ptybridge.runtime_dir(), ".sock")
    except OSError:
        return None
    for sock in entries:
        owners = {e for pre, e in prefixes if sock.name.startswith(pre)} - out
        if not owners:
            continue
        try:
            if ptybridge.probe_master(sock) != ptybridge.DEAD:
                out |= owners
        except OSError:
            out |= owners  # cannot tell → keep them reachable
    return out


def _is_api_copy(eid: str, name: str, raw) -> bool:
    """A recorded native API client retires instead of vanishing (#1311).

    Liveness is proved through dtach sockets, which a native worker never has, so "no master" is
    no evidence its worker exited. Dropping the copy would strand that worker (stop/probe need a
    provider) and its history (read-only snapshot). The client also comes back by itself when its
    source does, so the copy is small and kept; a broken copy is reported by the caller's parse."""
    from ..plugins import kinds, roster_state

    try:
        if roster_state.parse_copy(eid, name, raw).runtime != "api":
            return False
    except Exception:  # noqa: BLE001 — not provably an API client: the master rule decides
        return False
    if eid in kinds.RESERVED_IDS:
        return True  # in-tree: comes back by itself with its source
    # A catalog API client the operator removed retires only while a worker of its sessions may
    # still run (Hermes on #1315): stop/probe/history stay reachable until each is proved gone,
    # then the next reload drops it instead of keeping it listed forever.
    from .. import native_runtime

    try:
        return native_runtime.engine_may_have_workers(eid)
    except Exception:  # noqa: BLE001 — unknown is not gone: keep it reachable
        return True


def _retiring_provider(m) -> base.EngineProvider:
    from ..plugins import plugins_home, provenance
    from ..plugins.provider import PluginProvider

    prov = PluginProvider(m, trust=provenance.FIRST_PARTY, root=plugins_home() / m.id)
    prov.retiring = True
    # The store kind (when this build still has it) answers `lookup` ONLY, so ATTACH is authorized
    # against the session's real cwd exactly as for an active engine. It is never scanned.
    kind = STORE_KINDS.get(m.store.layout) if m.store is not None else None
    if kind is not None:
        try:
            prov.attach_kind(kind())
        except ValueError:
            log.warning("retiring engine %s: store kind does not match; no lookup", m.id)
    return prov


def apply_retirement() -> None:
    with _ROSTER_LOCK:
        _apply_retirement()


def _apply_retirement() -> None:
    """Reconcile the loaded roster with the recorded one (the reload boundary)."""
    global _RETIRING, _REMOVED, _BARE_ID_ENGINE
    from ..plugins import roster_state

    problems: list[str] = []
    state = roster_state.load()
    problems += state.problems
    active = set(_BY_ID)
    live = _engines_with_masters(state.manifests)
    if live is None:
        # Unknown is not dead: every recorded engine stays reachable and every copy is kept.
        problems.append(
            "the session runtime directory could not be listed; every removed engine is kept "
            "retiring and no recorded manifest was dropped"
        )
        live = set(state.manifests)
    retiring: dict[str, base.EngineProvider] = {}
    removed = set(state.removed) - active
    for eid, (name, raw) in list(state.manifests.items()):
        if eid in active:
            continue
        if eid in live or _is_api_copy(eid, name, raw):
            try:
                retiring[eid] = _retiring_provider(roster_state.parse_copy(eid, name, raw))
                continue
            except Exception as e:  # noqa: BLE001 — a bad copy is reported, never trusted
                problems.append(f"the recorded manifest for {eid!r} did not load ({e})")
                # Kept on disk (a later build may read it) and its masters stay unreachable — but
                # new work aimed at it still says "agent removed", never "unknown engine".
                removed.add(eid)
                continue
        del state.manifests[eid]
        removed.add(eid)
    for p in _PROVIDERS:
        rec = getattr(p, "manifest_copy", None) or roster_state.manifest_bytes(p.manifest)
        if rec is not None:
            state.manifests[p.engine_id] = rec
    state.removed = removed
    if state.intact:
        try:
            roster_state.save(state)
        except OSError as e:
            problems.append(f"the roster state could not be saved ({e.strerror})")
    else:
        # A predecessor we could not read is never overwritten (Hermes on PR #1132): it may hold
        # the only copy of a retiring engine. Nothing from it is trusted this time; the next
        # reload reads it again.
        problems.append("the recorded roster was not saved over, because it could not be read")
    _RETIRING = retiring
    _REMOVED = removed
    # Legacy bare-id bookmarks keep parsing while their engine retires (they name live sessions
    # too); an ACTIVE claimant always wins.
    if _BARE_ID_ENGINE is None or _BARE_ID_ENGINE not in _BY_ID:
        _BARE_ID_ENGINE = next(
            (e for e, p in retiring.items() if p.manifest.session_id.legacy_bare_id),
            next((p.engine_id for p in _PROVIDERS if p.manifest.session_id.legacy_bare_id), None),
        )
    RETIREMENT_PROBLEMS[:] = problems
    for why in problems:
        log.error("engine retirement: %s", why)
    for eid in retiring:
        log.warning("engine %s was removed; its live sessions stay attachable (retiring)", eid)


def get_any(engine_id: str) -> base.EngineProvider | None:
    """An ACTIVE or RETIRING provider. For paths about an EXISTING session — parsing, resolving,
    tearing down, pruning its socket — which must keep working while the engine retires. Every
    new-work path (launch, handoff target, dispatch, listings) uses `get`, which is active only."""
    roster = current()
    return roster.by_id.get(engine_id) or roster.retiring.get(engine_id)


def is_retiring(ref) -> bool:
    return (
        bool(getattr(ref, "retiring", False))
        if not isinstance(ref, str)
        else ref in current().retiring
    )


def retiring_providers() -> list[base.EngineProvider]:
    return list(current().retiring.values())


def removed_reason(engine_id: str) -> str | None:
    """ "agent removed" for a retiring or tombstoned engine, else None. What every new-work path
    says instead of "unknown engine" when the engine used to exist."""
    roster = current()
    if engine_id in roster.retiring or (
        engine_id in roster.removed and engine_id not in roster.by_id
    ):
        return REMOVED_REASON
    return None


def launchable_bin(prov: base.EngineProvider | None) -> str | None:
    """The binary a launch of this engine would exec, or None when it cannot launch.

    The ONE answer the UI and the launcher share (#853 P2): Settings, the new-session picker and
    the handoff check ask the provider — provenance, never a PATH lookup — so an engine is never
    offered that the launcher would then refuse. It walks directories, so call it OFF the loop.
    """
    if prov is None:
        return None
    try:
        return prov.entrypoint_path()
    except base.EngineError:
        return None


def can_start(prov: base.EngineProvider | None) -> bool:
    """Can this engine start a new session RIGHT NOW — the one answer the new-session picker and
    `/api/engines` share (#853 P2; `chat` #1209). A terminal engine needs a launchable binary; a
    `chat` engine needs its endpoint configured (it runs no binary). Call it OFF the loop."""
    if prov is None or not getattr(prov, "supports_new", False) or is_retiring(prov):
        return False
    m = getattr(prov, "manifest", None)
    if m is not None and m.runtime == "chat":
        from .. import chat_config

        return chat_config.is_configured(prov.engine_id)
    if m is not None and m.runtime == "api":
        return api_unavailable_reason(prov) is None
    if m is not None and m.runtime != "pty":
        return False
    return launchable_bin(prov) is not None


def unavailable_api_clients() -> list[dict]:
    """Every native API client that cannot start a session, with why (#1311) — including one the
    roster dropped because its source is missing or disabled. Display data for the picker: it
    grants nothing, and create re-checks. Call it OFF the loop."""
    out = []
    for prov in all_providers():
        if prov.manifest.runtime != "api":
            continue
        reason = REMOVED_REASON if is_retiring(prov) else api_unavailable_reason(prov)
        if reason is not None:
            out.append(
                {"id": prov.engine_id, "label": prov.manifest.identity.label, "reason": reason}
            )
    for eid, why in sorted(current().problems.items()):
        if eid in _API_LABELS:
            out.append({"id": eid, "label": _API_LABELS[eid], "reason": why})
    return out


def api_unavailable_reason(prov: base.EngineProvider) -> str | None:
    """Why a native API client cannot start a session now, or None when it can (#1311).

    The structured facade's own readiness answer (#1278): a declared kind with no implemented
    adapter is never startable (#1275). Local facts only — the CLI's `--version` is cached by
    the binary's identity. Call it OFF the loop."""
    from .. import structured_runtime

    try:
        return structured_runtime.unavailable_reason(prov)
    except Exception as exc:  # noqa: BLE001 — a refusal is a reason to show, never a 500
        return str(exc) or "the client could not be checked"


def all_providers() -> list[base.EngineProvider]:
    return list(current().providers)


def present_providers() -> list[base.EngineProvider]:
    """Providers usable on this host (binary and/or data store present)."""
    return [p for p in current().providers if p.is_present()]


def offered_providers() -> list[base.EngineProvider]:
    """Providers HQ may name (#2487), in roster order: the present ones, plus any that can start a
    session although none was ever saved here. Presence is the session store, so a fresh install's
    API client would otherwise stay unknown to HQ while the New session form starts it. Blocking."""
    present = present_providers()
    known = {p.engine_id for p in present}
    extra = [p for p in current().providers if p.engine_id not in known and can_start(p)]
    if not extra:
        return present
    order = {p.engine_id: i for i, p in enumerate(current().providers)}
    return sorted([*present, *extra], key=lambda p: order.get(p.engine_id, len(order)))


def get(engine_id: str) -> base.EngineProvider | None:
    return current().by_id.get(engine_id)


# --- the manifest, asked (#853 P3) ---------------------------------------------------------------
#
# Every consumer that used to name an engine asks one of these instead. They take an engine id, a
# session key (`<engine>:<native>`) or a provider, so a caller holding any of the three never has
# to parse or look anything up itself. An unknown engine answers like an engine that declares
# nothing: default-deny, never an exception on a hot path.


def manifest_of(ref):
    """The loaded manifest for an engine id, a session key or a provider — or None."""
    if ref is None:
        return None
    if isinstance(ref, str):
        ref = get_any(ref.split(":", 1)[0])
    return getattr(ref, "manifest", None)


def engine_ids() -> list[str]:
    """The roster, in display order. The ONE list of engines; nothing else keeps its own."""
    return [p.engine_id for p in current().providers]


def ids_where(pred: Callable) -> list[str]:
    """Engine ids (roster order) whose manifest satisfies ``pred``."""
    return [p.engine_id for p in current().providers if pred(p.manifest)]


def is_agent(ref) -> bool:
    """Is there an agent behind this engine? `identity.kind == "terminal"` (the plain shell, #636)
    has none — nothing may be handed off from or to it, and no input may be authored for it."""
    m = manifest_of(ref)
    return m is not None and m.identity.kind == "agent"


def owns_transcript(ref) -> bool:
    """`capabilities.owns_transcript`: another process of this engine may be writing the SAME
    transcript (a claude background-agent fork), so archive/launch must ask `transcript_owner`."""
    m = manifest_of(ref)
    return m is not None and m.can("owns_transcript")


def is_pty(ref) -> bool:
    """Does a session of this engine run as a binary under `dtach` (#853 §7)?"""
    m = manifest_of(ref)
    return m is not None and m.runtime == "pty"


def require_pty(ref) -> None:
    """The shared terminal-runtime guard. Every terminal-only path (launch, attach, scrollback
    repaint, ready rule, menus, raw-TTY repair, admission, unattended start) calls this rather
    than assuming a terminal exists — an engine of another runtime is refused, never treated as
    one."""
    m = manifest_of(ref)
    if m is None:
        raise base.EngineError("unknown engine")
    if m.runtime != "pty":
        raise base.EngineError(f"{m.id} does not run in a terminal (runtime {m.runtime!r})")


def terminal_of(ref):
    """The manifest's `terminal` block, or None for an unknown or non-`pty` engine — so a
    terminal-only consumer that asks gets "nothing special", never another runtime's settings."""
    m = manifest_of(ref)
    return m.terminal if m is not None and m.runtime == "pty" else None


def store_for_engine(engine_id: str, name: str | None = None, home: Path | None = None) -> Path:
    """``engine_id``'s OWN store (or named path), from its manifest. Raises `EngineError` when it
    declares none — a reader must then find nothing, never fall back to another engine's store."""
    import os

    from ..plugins.provider import store_location

    m = manifest_of(engine_id)
    got = (
        store_location(m, home=home or Path.home(), env=os.environ, name=name)
        if m is not None
        else None
    )
    if got is None:
        raise base.EngineError(f"{engine_id} declares no store path {name!r}")
    return got


def store_for_layout(layout: str, name: str | None = None, home: Path | None = None) -> Path:
    """The store (or its named path) of the engine whose manifest selects ``layout``.

    A store kind and its transcript adapter are shaped by one LAYOUT, not by one engine id, so
    that is what they ask by. Resolved at call time against the live environment, so an env
    override set by a test or the operator is honoured exactly as the provider honours it.
    """
    import os

    from ..plugins.provider import store_location

    # Retiring engines too (Hermes on PR #1132): their store kinds still answer `lookup` for a
    # live session's ATTACH authorization. An active engine of the same layout comes first.
    roster = current()
    for p in [*roster.providers, *roster.retiring.values()]:
        m = p.manifest
        if m.store is not None and m.store.layout == layout:
            got = store_location(m, home=home or Path.home(), env=os.environ, name=name)
            if got is not None:
                return got
            raise base.EngineError(f"store layout {layout!r} declares no path {name!r}")
    raise base.EngineError(f"no loaded engine uses store layout {layout!r}")


def supports_orchestrator_input(prov: base.EngineProvider | None) -> bool:
    """May the Pulse orchestrator write server-authored input into this engine's sessions?
    (#726)

    **Default-deny.** A provider that does not declare ``supports_orchestrator_input = True``
    is not actuable. That default is the point, not an implementation detail: ``shell`` is a
    bare ``bash -l`` with no agent behind it (#636), so a "continue" nudge typed into one would
    be *executed as a shell command* — and ``parse_key`` cannot catch that, because a
    ``shell:<uuid>`` key is perfectly well-formed. If the flag defaulted on, the next agentless
    engine added to the registry would silently re-open that hole. The failure mode has to be
    "a new engine can't be driven until someone says it can", never the reverse.

    This gates the *delivery* boundary. ``dispatch`` (starting a NEW session and seeding it) is a
    different question with an existing answer — ``handoff.seed_start_state`` — and must use that
    rather than this, so the orchestrator's spawn targets can never drift from the handoff
    picker's.
    """
    return bool(getattr(prov, "supports_orchestrator_input", False))


#: The bytes each `terminal.interrupt` kind writes (#1960 Phase 2). Server-authored and fixed;
#: never model output. `none` has no entry.
_INTERRUPT_BYTES = {"esc": b"\x1b"}


def interrupt_bytes(prov: base.EngineProvider | None) -> bytes | None:
    """The fixed bytes that stop this engine's running turn when typed alone, or None (#1960).

    Asked of the manifest (`terminal.interrupt`), never of the engine's name. Default-deny like
    :func:`supports_orchestrator_input`: an engine that declares no key, or is not actuable at
    all (``shell``), has no interrupt, and HQ says so rather than guessing a key."""
    if not supports_orchestrator_input(prov):
        return None
    terminal = getattr(getattr(prov, "manifest", None), "terminal", None)
    return _INTERRUPT_BYTES.get(getattr(terminal, "interrupt", "none"))


def expects_raw_tty(prov: base.EngineProvider | None) -> bool:
    """Does this engine run a TUI that puts its PTY into raw mode and keeps it there? (#804)

    **Default-deny**, for the same reason as ``supports_orchestrator_input`` above. This flag
    authorises writing termios to a live session's terminal, and the one engine that must never
    be written to looks exactly like the ones that must — ``shell`` (#636) is a bare ``bash -l``
    whose terminal is cooked *by design* between commands, so "repairing" it would break the
    operator's own line editing. A flag that defaulted on would silently include the next
    agentless engine somebody adds. The failure mode has to be "a new engine's PTY is left
    alone until someone says it's a raw TUI", never the reverse.

    Separate from ``supports_orchestrator_input`` on purpose: that one asks whether the app may
    author *content* for an engine, this one asks what its terminal is supposed to look like.
    They agree today and would be tempting to collapse — but an engine could accept orchestrator
    input without running a raw TUI, and overloading one flag for both would make that engine
    unrepresentable.
    """
    return bool(getattr(prov, "expects_raw_tty", False))


def orchestrator_input_engines() -> set[str]:
    """Engine ids the orchestrator may write to — the default-deny set above, resolved once so
    callers can filter a card list without touching providers per row."""
    return {p.engine_id for p in current().providers if supports_orchestrator_input(p)}


def scan_all() -> list[Session]:
    """Every session from every PRESENT provider, merged — the ordinary listing.

    **Deliberately independent of** :func:`scan_all_checked`, and it must stay that way. The
    display path is fail-soft per provider and per record by design (a repo invariant, not a
    preference): one unreadable store or one malformed record must never take the sidebar down.
    Routing this through the checked scan to share one code path did exactly that — a single
    corrupt ``shell`` record hid every healthy shell session from ordinary listings (Hermes on
    PR #1000, review 4898). Maintenance strictness belongs only on the maintenance path.
    """
    out: list[Session] = []
    perfstats.count("walk_plain")  # #2821: every walk, coordinated or not
    # One sample per PROVIDER as well as one for the whole walk (#1048): "the scan is slow" is not
    # actionable, "codex is 2.4 s of a 3.7 s walk" is. Recording is best-effort by construction and
    # never raises into the walk.
    with perfstats.timed("scan_all_ms"):
        for p in present_providers():
            with perfstats.timed(f"scan_{p.engine_id}_ms"):
                out.extend(p.scan())
    return out


def scan_all_checked() -> tuple[list[Session], list[str]]:
    """``(sessions, problems)`` from ONE checked walk that STARTED AFTER this call (#2821).

    Concurrent callers share one walk, but a caller only ever joins a walk that began after it
    asked: the maintenance callers (strict needs-you, the AI review sweep, scrollback pruning) use
    the answer as evidence about the store NOW, so a result completed — or even started — before
    the request is never handed out. A caller that arrives while an older walk runs waits for it to
    end and shares the single next one. Never served from plain-walk entries (it is its own walk,
    `_scan_all_checked_walk`), and a newly unreadable store is a problem line in that fresh walk,
    never a reused earlier answer. Each caller gets its own copies of the lists."""
    flight = _checked_flight()
    arrival = time.monotonic()
    with flight.cond:
        while True:
            running = flight.running
            if running is None:
                gen = _CheckedGeneration(started=time.monotonic())
                flight.running = gen
                break
            if running.started >= arrival:
                perfstats.count("walk_checked_joined")
                while not running.done:
                    flight.cond.wait()
                return _checked_outcome(running)
            while flight.running is running:
                flight.cond.wait()
    perfstats.count("walk_checked")
    try:
        result, error = _scan_all_checked_walk(), None
    except BaseException as exc:  # noqa: BLE001 — handed to every waiter, then re-raised below
        result, error = None, exc
    with flight.cond:
        gen.result, gen.error, gen.done = result, error, True
        flight.running = None
        flight.cond.notify_all()
    return _checked_outcome(gen)


@dataclass(eq=False)
class _CheckedGeneration:
    started: float
    done: bool = False
    result: tuple[list[Session], list[str]] | None = None
    error: BaseException | None = None


class _CheckedFlight:
    def __init__(self) -> None:
        self.cond = threading.Condition()
        self.running: _CheckedGeneration | None = None


_checked_flights: dict[str, _CheckedFlight] = {}


def _checked_flight() -> _CheckedFlight:
    key = str(Path.home())
    with _coordinators_lock:
        flight = _checked_flights.get(key)
        if flight is None:
            flight = _checked_flights[key] = _CheckedFlight()
        return flight


def _checked_outcome(gen: _CheckedGeneration) -> tuple[list[Session], list[str]]:
    if gen.error is not None:
        raise gen.error
    rows, problems = gen.result if gen.result is not None else ([], [])
    return list(rows), list(problems)


def _scan_all_checked_walk() -> tuple[list[Session], list[str]]:
    """``(sessions, problems)`` — the rows AND the evidence that they are COMPLETE, from ONE pass.

    Both must come from the same pass. Asking a separate probe afterwards lets a store that failed
    the first read and recovered before the second answer "empty, and nothing went wrong": the rows
    and their completeness would then describe different moments (Hermes on PR #1000, review 4894).

    **Presence is not consulted for a provider that can report its own read failures.**
    ``is_present()`` is itself a READ — opencode's needs a launchable CLI or a readable DB — so a
    corrupt store answers "absent", and a presence filter would quietly turn *unreadable* into
    *nothing to see*. A provider exposing ``scan_checked()`` is therefore always asked: its own
    scan already separates an absent store (legitimately empty) from an unreadable one (raises).
    Providers without one stay presence-gated and fail-soft per record, though a wholly unreadable
    store still raises out of ``scan()`` and is recorded here.
    """
    rows: list[Session] = []
    problems: list[str] = []
    for p in current().providers:
        checked = getattr(p, "scan_checked", None)
        if checked is None and not p.is_present():
            continue
        try:
            if checked is not None:
                # `(rows, problems)`: a provider keeps every record that read cleanly and names the
                # ones that did not, so one bad file costs only itself (review 4898, finding 4).
                got, trouble = checked()
                rows.extend(got)
                problems.extend(trouble)
            else:
                rows.extend(p.scan())
        except Exception as e:  # noqa: BLE001 — one unreadable store must not blank the others
            # A store whose ROOT could not be listed raises out of the checked scan; there are no
            # partial rows to keep in that case, only the fact that we could not look.
            problems.append(
                f"{p.engine_id}: its session store could not be read ({type(e).__name__})"
            )
    return rows, problems


# Short-lived scan-snapshot cache (#561). A single `/api/sessions` request re-walks the whole
# ``~/.claude/projects`` tree with three reads per JSONL, and a keystroke burst (no debounce),
# the 15 s poll, and "load more" pagination each trigger a full walk. This memoises the parsed
# ``scan_all()`` snapshot for a short TTL so that burst collapses to a single real disk walk. Only
# the DISK WALK is cached — routes still build rows from fresh ``metadata.load()`` / ``webterm``
# state every request, so the live "working" signal, favorites, renames, etc. never go stale.
#
# Keyed on ``str(Path.home())`` (re-resolved per call) because the Claude scanner walks
# ``Path.home()/.claude/projects`` — tests monkeypatch ``$HOME`` to a ``mktemp -d`` home, so a
# global singleton would leak one test's sessions into another.
#
# TTL (#652 L1): at 1.5 s the snapshot was warm for only ~1.5 s of each 15 s poll window, so a
# deliberate search keystroke-settle or a project switch between polls almost always landed on a
# COLD walk of the whole live+archive tree (~3 reads per JSONL). Raised to 10 s so those actions
# hit a warm snapshot. Safe because every in-app write that changes what the scanner sees already
# calls ``invalidate_scan_cache()`` (archive/unarchive/new-session), so the only staleness this
# guards is a session created OUTSIDE the app (a CLI launch / a running agent writing a fresh
# JSONL) — already bounded by the 15 s poll, which re-walks on cache expiry (10 s < 15 s).
_SCAN_CACHE_TTL_S = 10.0


# ONE walk coordinator per home (#991). The sidebar's snapshot (``scan_all_cached``) and the fresh
# fallback the terminal route authorizes against (``scan_all_since``) are two ways of asking for the
# same full walk, so they share one coordinator: a walk is a numbered GENERATION with a start time,
# at most one runs per home at any moment, and every caller either reuses a generation it can trust
# or joins/starts the single next one. Two walks never run at once — which is the whole GIL-convoy
# bug of #991, where eight concurrent walks took twice as long as eight serial ones.
#
# The coordinator's lock is held only to pick a generation, never across a walk, so invalidation
# and new callers never wait on the disk. Invalidation does not drop data under anyone's feet: it
# marks every generation numbered below ``valid_from_seq`` as untrustworthy for LATER callers.


@dataclass(eq=False)
class _Generation:
    seq: int
    started: float
    done: bool = False
    finished: float = 0.0
    result: list[Session] | None = None
    error: BaseException | None = None


class _Coordinator:
    def __init__(self) -> None:
        self.cond = threading.Condition()
        self.running: _Generation | None = None
        self.latest: _Generation | None = None
        self.next_seq = 0
        self.valid_from_seq = 0


_coordinators: dict[str, _Coordinator] = {}
_coordinators_lock = threading.Lock()


def _coordinator() -> _Coordinator:
    key = str(Path.home())
    with _coordinators_lock:
        coord = _coordinators.get(key)
        if coord is None:
            coord = _coordinators[key] = _Coordinator()
        return coord


def _outcome(gen: _Generation) -> list[Session]:
    if gen.error is not None:
        raise gen.error
    return gen.result if gen.result is not None else []


def _obtain(
    coord: _Coordinator,
    *,
    completed_ok: Callable[[_Generation], bool],
    running_ok: Callable[[_Generation], bool],
) -> list[Session]:
    """Reuse a completed generation ``completed_ok`` accepts, join a running one ``running_ok``
    accepts, or — when the running walk is one this caller cannot trust — wait for it to end and
    decide again, which makes every such caller share the single NEXT walk. A walk that raises
    hands its exception to every caller waiting on it; nobody is left waiting."""
    with coord.cond:
        while True:
            latest = coord.latest
            if latest is not None and completed_ok(latest):
                return _outcome(latest)
            running = coord.running
            if running is None:
                gen = _Generation(seq=coord.next_seq, started=time.monotonic())
                coord.next_seq += 1
                coord.running = gen
                perfstats.count("walk_coordinated")
                break
            if running_ok(running):
                while not running.done:
                    coord.cond.wait()
                return _outcome(running)
            while coord.running is running:
                coord.cond.wait()

    # Walk OUTSIDE the lock. Resolved through the package namespace so a
    # ``monkeypatch.setattr(engines, "scan_all", …)`` (the established test seam) is honoured.
    from .. import engines as _pkg

    try:
        result, error = _pkg.scan_all(), None
    except BaseException as exc:  # noqa: BLE001 — handed to every waiter, then re-raised below
        result, error = None, exc
    with coord.cond:
        gen.result, gen.error = result, error
        gen.finished, gen.done = time.monotonic(), True
        coord.running = None
        coord.latest = gen
        coord.cond.notify_all()
    return _outcome(gen)


def set_scan_cache_ttl(seconds: float) -> None:
    """Set the scan-snapshot TTL (seconds). ``0`` disables caching — the test suite sets this so
    each request re-walks (mutation-then-rescan tests stay deterministic); the dedicated cache
    tests opt back in."""
    global _SCAN_CACHE_TTL_S
    _SCAN_CACHE_TTL_S = max(0.0, float(seconds))


def invalidate_scan_cache() -> None:
    """Make every existing walk untrustworthy. Called after any write that changes what the scanner
    sees (archive/unarchive — Claude moves the JSONL; a new-session launch writes a fresh JSONL) so
    the next list request re-walks instead of serving the just-mutated tree stale.

    Never waits on a walk in flight (the coordinator lock is not held across walks); a walk that
    started before this call finishes normally for the callers already waiting on it, but no later
    caller reuses it."""
    with _coordinators_lock:
        coords = list(_coordinators.values())
    for coord in coords:
        with coord.cond:
            coord.valid_from_seq = coord.next_seq
            coord.latest = None
            coord.cond.notify_all()


def _discoverable(rows: list[Session], discoverable: bool) -> list[Session]:
    """The listing's ownership filter (native discovery hides an API session's bound history), or
    the raw walk for a caller that has always read ``scan_all()`` unfiltered (#2821)."""
    if not discoverable:
        return rows
    from ..native_discovery import filter_cached

    return filter_cached(rows)


def scan_all_cached(*, discoverable: bool = True) -> list[Session]:
    """``scan_all()`` behind the short TTL snapshot (#561), keyed on the effective home. Read path
    for the sidebar list; falls straight through when the TTL is 0.

    Served through the walk coordinator (#991): a warm generation is reused, a burst of misses joins
    the one walk in flight, and the walk never overlaps a ``scan_all_since`` walk.

    ``discoverable=False`` (#2821) returns the same walk WITHOUT the ownership filter, for the
    callers that read plain ``scan_all()`` before they joined the coordinator, so joining it changed
    how often they walk and nothing about which rows they see."""
    from .. import engines as _pkg

    ttl = _SCAN_CACHE_TTL_S
    if ttl <= 0:
        return _discoverable(_pkg.scan_all(), discoverable)
    coord = _coordinator()

    def warm(gen: _Generation) -> bool:
        return (
            gen.error is None
            and gen.seq >= coord.valid_from_seq
            and time.monotonic() - gen.finished < ttl
        )

    def current(gen: _Generation) -> bool:
        return gen.seq >= coord.valid_from_seq

    return _discoverable(_obtain(coord, completed_ok=warm, running_ok=current), discoverable)


# ONE walk per paging sequence (#1007 Phase 3). The map pages the whole set in up to 20 requests,
# and a mutation that lands between two of them calls ``invalidate_scan_cache()``, so the next page
# paid a SECOND cold walk — measured 6.82 s for the sequence instead of 3.46 s. A sequence may
# therefore PIN the walk its first page used: page 1 asks for ``snapshot=new`` and gets back an
# opaque token, and later pages pass it back to be served that same walk.
#
# What is pinned is the WALK and nothing else. It is a performance cache, never an authorization
# cache (#991): every request still reloads metadata, projects and prefs and re-applies the full
# membership scope — roots, ``folder_exclusions``, archived state, visibility — to the pinned rows,
# so a pin can never decide what a request may see. It does NOT freeze ordering either: a rename,
# favourite or archive between pages reorders the per-request sort, and that is accepted.
#
# The token is ``secrets.token_urlsafe``: it carries no scope, names no session and grants nothing.
# Anything that is not a live token — ``new``, garbage, an expired or evicted token, a token minted
# under another home — takes the normal ``scan_all_cached()`` path and mints a fresh one. It never
# errors and never answers empty. Without a token, ordinary pages, single-row lookups and
# the terminal’s authorization walk never read or populate this store.
#
# Bounded twice, so no client can grow it or keep an entry alive:
# * LIFETIME — a fixed 60 s from mint, never extended by use. The walk is paid BEFORE the mint, so
#   the window only has to cover the remaining round trips: at most 19 pages of 200 rows, which it
#   allows about 3 s each (server work per page is sub-millisecond; the rest is transfer). A
#   sequence that outlives it falls back to a normal scan and a new token — exactly the pre-pin
#   cost, never an error. The walk it serves is at most the 10 s scan TTL older than the mint.
# * COUNT — at most 8 live tokens; minting the ninth evicts the oldest. Tokens minted from the same
#   walk share one list rather than copying it, so the memory held is at most 8 walks and in
#   practice one.
_SNAPSHOT_TTL_S = 60.0
_SNAPSHOT_MAX = 8


@dataclass(frozen=True, eq=False)
class _Pin:
    home: str
    sessions: list[Session]
    minted: float


_pins: OrderedDict[str, _Pin] = OrderedDict()
_pins_lock = threading.Lock()


def scan_all_pinned(token: str) -> tuple[list[Session], str]:
    """The walk ``token`` pinned, with ``token`` — or, for anything that is not a live token for
    this home, a normal ``scan_all_cached()`` result with a NEWLY minted token (#1007 Phase 3).

    Only the disk walk is reused. The caller must re-apply every scope check to these rows on every
    request; see the block comment above for why this can never become an authorization cache."""
    from .. import engines as _pkg
    from ..native_discovery import filter_cached

    home = str(Path.home())
    with _pins_lock:
        now = time.monotonic()
        for stale in [k for k, p in _pins.items() if now - p.minted >= _SNAPSHOT_TTL_S]:
            del _pins[stale]
        pin = _pins.get(token)
        sessions = pin.sessions if pin is not None and pin.home == home else None

    if sessions is not None:
        return filter_cached(sessions), token

    # Not a live pin: the ordinary cached read (never under the pin lock — it may walk).
    sessions = _pkg.scan_all_cached()
    fresh = secrets.token_urlsafe(16)
    with _pins_lock:
        _pins[fresh] = _Pin(home=home, sessions=sessions, minted=time.monotonic())
        while len(_pins) > _SNAPSHOT_MAX:
            _pins.popitem(last=False)
    return filter_cached(sessions), fresh


def scan_all_since(arrival: float, *, discoverable: bool = True) -> list[Session]:
    """A full walk that STARTED at or after ``arrival`` (a ``time.monotonic()`` reading the caller
    took when its request arrived), through the same coordinator as the sidebar snapshot (#991).

    This is the freshness guarantee the terminal route authorizes against for a provider that
    cannot read one session directly: the answer reflects the store as it was no earlier than the
    connect itself — never a snapshot from before it, never a walk from before the last
    invalidation. Callers that arrived before a walk started share it; callers that arrived while
    an older walk ran share the one walk after it.

    ``discoverable=False`` (#2821): the same fresh walk without the ownership filter — the
    freshness a caller that acted on plain ``scan_all()`` needs (archive membership, the reaper),
    shared with every other caller instead of a walk of its own."""
    coord = _coordinator()

    def fresh(gen: _Generation) -> bool:
        return gen.started >= arrival and gen.seq >= coord.valid_from_seq

    return _discoverable(_obtain(coord, completed_ok=fresh, running_ok=fresh), discoverable)


def resolve_session(engine_id: str, native: str, *, arrival: float | None = None) -> Session | None:
    """The session ``engine_id:native`` as it is NOW, or ``None`` (#991). Blocking — call it off the
    event loop.

    A provider with a single-key ``lookup`` reads just that session (fresh on every call, no walk);
    any other provider is answered by a walk that started at or after ``arrival`` (default: now).
    The TTL snapshot never answers this, because the terminal route authorizes an ATTACH/RESUME
    against the row. A failed read is ``None`` — the route's existing unknown-row rules then apply
    (fail closed wherever a boundary is configured)."""
    if arrival is None:
        arrival = time.monotonic()
    prov = get_any(engine_id)
    if prov is None:
        return None
    if is_retiring(prov):
        return _resolve_retiring(prov, engine_id, native)
    try:
        lookup = getattr(prov, "lookup", None)
        if lookup is not None:
            row = lookup(native)
            if row is not None and row.engine == engine_id and row.uuid == native:
                return row
            return None
        rows = scan_all_since(arrival)
    except Exception:  # noqa: BLE001 — resolution is fail-soft; the caller fails closed
        log.warning("resolving %s:%s failed", engine_id, native, exc_info=True)
        return None
    return next((s for s in rows if s.engine == engine_id and s.uuid == native), None)


def has_lookup(engine_id: str) -> bool:
    """True when ``engine_id``'s provider can read one session by its id (``lookup``), so a miss
    from it is an authoritative fresh answer and needs no re-walk (#2821)."""
    prov = get(engine_id)
    return prov is not None and getattr(prov, "lookup", None) is not None


def lookup_listed(engine_id: str, native: str) -> Session | None:
    """The row the session LISTING holds for ``engine_id:native``, or ``None`` — read through the
    provider's own single-key ``lookup`` instead of a walk of every store (#2821). Blocking.

    It answers exactly what ``scan_all_cached()`` would list, row for row:
    * membership is the listing's: only a PRESENT provider of the current roster lists anything;
    * a ``lookup`` returns "exactly the row ``scan`` would return" (#991, each provider's
      contract), fresh, so a miss is authoritative and nobody re-walks to confirm it;
    * the listing's ownership filter applies (native discovery hides an API session's bound
      history), so a hidden row stays hidden here too.

    The documented exception: a provider WITHOUT ``lookup`` (none in the roster at #2821), or one
    whose ``lookup`` raised (display is fail-soft), is answered from ``scan_all_cached()`` — a
    completed snapshot within the coordinator TTL, otherwise the one coordinated walk. Scope
    (roots, exclusions) is the caller's, exactly as for a listing row. Never an authorization for
    an attach: that is :func:`resolve_session`."""
    prov = get(engine_id)
    if prov is None or not prov.is_present():
        return None
    lookup = getattr(prov, "lookup", None)
    if lookup is not None:
        try:
            row = lookup(native)
        except Exception:  # noqa: BLE001 — a display read is fail-soft; the snapshot answers
            log.warning("looking up %s:%s failed; answering from the snapshot", engine_id, native)
        else:
            perfstats.count("lookup_single")
            if row is None or row.engine != engine_id or row.uuid != native:
                return None
            return next(iter(_discoverable([row], True)), None)
    perfstats.count("lookup_fallback")
    from .. import engines as _pkg

    return next(
        (s for s in _pkg.scan_all_cached() if s.engine == engine_id and s.uuid == native), None
    )


def _resolve_retiring(prov, engine_id: str, native: str) -> Session | None:
    """One session of a RETIRING engine (Hermes on PR #1132): read from ITS OWN recorded store —
    the lookup inside its store scope, or, for a kind with no single-key lookup, its own scan —
    because a retiring engine is in no shared walk. Fail-soft to None, so the terminal's
    fail-closed rule for an unidentifiable session still applies."""
    try:
        with base.store_scope(engine_id):
            lookup = getattr(prov, "lookup", None)
            if lookup is not None:
                row = lookup(native)
                rows = [row] if row is not None else []
            else:
                rows = prov.scan()
    except Exception:  # noqa: BLE001 — resolution is fail-soft; the caller fails closed
        log.warning("resolving retiring %s:%s failed", engine_id, native, exc_info=True)
        return None
    return next((s for s in rows if s.engine == engine_id and s.uuid == native), None)


def session_key(s: Session) -> str:
    """The engine-qualified identity for a scanned session."""
    return f"{s.engine}:{s.uuid}"


def is_new_session_placeholder(raw: str) -> bool:
    """True if ``raw`` is an ``<engine>:new-<uuid>`` new-session placeholder for an engine that
    mints its own id and reconciles (opencode, codex — #127/#315). Engine-agnostic: gated on the
    provider's ``new_session_reconciles`` flag, not a hard-coded engine id."""
    if ":" not in raw:
        return False
    engine_id, _, native = raw.partition(":")
    prov = get_any(engine_id)
    return bool(getattr(prov, "new_session_reconciles", False)) and bool(
        base._NEW_PLACEHOLDER_RE.fullmatch(native)
    )


def is_opencode_new_placeholder(raw: str) -> bool:
    """Deprecated back-compat alias of :func:`is_new_session_placeholder`."""
    return is_new_session_placeholder(raw)


def parse_key(raw: str, *, allow_new_placeholder: bool = False) -> tuple[base.EngineProvider, str]:
    """Resolve an engine-qualified id (``engine:native_id``) to (provider, native_id).

    Back-compat: a bare value matching Claude's UUID shape is treated as a Claude
    id, so pre-multi-engine clients / bookmarks keep working. Raises ``EngineError``
    on an unknown engine or a native id that fails the provider's pattern — this is
    the validation gate before any dispatch.

    ``allow_new_placeholder`` (set ONLY by the ws ``new=1`` launch path, #127/#315) also
    accepts the ``new-<uuid>`` placeholder for any engine whose ``new_session_reconciles``
    flag is set (opencode, codex — they mint their own id). It is NOT accepted on the
    resume/attach path, so a placeholder can never be used to attach to or resume an
    arbitrary session.
    """
    if ":" in raw:
        engine_id, _, native = raw.partition(":")
        # A RETIRING engine still parses: its live masters must stay attachable (#853 P3). What
        # it may not do — launch, resume, seed — is refused where that happens, by reason.
        prov = get_any(engine_id)
        if prov is None:
            raise base.EngineError(f"unknown engine: {engine_id!r}")
    else:
        prov = get_any(current().bare_id_engine or "")
        if prov is None:
            raise base.EngineError("an engine-qualified id is required")
        native = raw
    # `fullmatch`, never `match`: every pattern ends in `$`, and `$` also matches just before a
    # trailing newline, so `match` accepted `<uuid>\n` as a valid id (found by #853 P2's matrix).
    if (
        allow_new_placeholder
        and getattr(prov, "new_session_reconciles", False)
        and base._NEW_PLACEHOLDER_RE.fullmatch(native)
    ):
        return prov, native
    if not prov.id_pattern.fullmatch(native):
        raise base.EngineError(f"bad {prov.engine_id} id: {native!r}")
    return prov, native


def archive_state(prov, native: str) -> str:
    """Has the ENGINE'S OWN store archived this session? ``archived`` · ``not-archived`` ·
    ``unreadable`` (#896 review 24, finding 1).

    **This is deliberately NOT an existence check, and the difference is the whole design.** An
    earlier version classified a session as live/archived/absent, which meant re-implementing every
    scanner's semantics — and got two of them wrong in opposite directions: a `claude -p` one-shot
    (`entrypoint: "sdk-cli"`, which `scanner` skips because it is not a session anyone can attach
    to) read as a live session, and a malformed `shell` record did too, while Gemini — which pins
    its id BEFORE writing its chat file — was refused because "no file yet" was reported as "cannot
    tell".

    Existence is what `scan()` is for, and its fail-soft answer is fine THERE because it is only
    ever used as POSITIVE evidence: finding a semantically valid row proves a session exists, and
    not finding one simply means the live writer has to prove it instead. What `scan()` cannot be
    trusted for is the NEGATIVE half — "there is no archived row" — because a swallowed read
    produces exactly that answer. So only that question gets its own reader.

    Most engines have no engine-side archive at all: the flag lives only in the sidecar, which the
    caller reads under the writer's own flock and asks first. For them "no row in a tree that does
    not exist" is a real `not-archived`. `claude` is the one that also MOVES the transcript, and it
    implements this.
    """
    fn = getattr(prov, "archive_state", None)
    if fn is not None:
        try:
            state = str(fn(native))
        except Exception:  # noqa: BLE001 — a provider that raises has told us it cannot answer
            return "unreadable"
        return state if state in ("archived", "not-archived", "unreadable") else "unreadable"
    try:
        for row in prov.scan() or []:
            rid = _row_field(row, "id")
            ruuid = _row_field(row, "uuid")
            if ruuid == native or (rid and rid.endswith(native)):
                return "archived" if _row_field(row, "archived", raw=True) else "not-archived"
    except Exception:  # noqa: BLE001
        return "unreadable"
    # NO ROW. For a sidecar-only engine there is no tree an archived session could be hiding in,
    # and the sidecar has already been read under its writer's flock. An engine that grows one
    # implements `archive_state` — this default cannot answer for a tree it does not know about.
    return "not-archived"


def _row_field(row, name: str, *, raw: bool = False):
    value = row.get(name) if isinstance(row, dict) else getattr(row, name, None)
    return value if raw else str(value or "")


@dataclass(frozen=True, slots=True, eq=False)
class _AliasSnapshot(Mapping[str, str]):
    """The usual placeholder-to-real mapping plus its one-hop inverse."""

    forward: Mapping[str, str]
    inverse: Mapping[str, str]

    def __getitem__(self, key: str) -> str:
        return self.forward[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self.forward)

    def __len__(self) -> int:
        return len(self.forward)


def alias_snapshot(aliases: Mapping[str, str]) -> Mapping[str, str]:
    """Index one request's aliases for bulk lookups in either direction (#2747).

    Both views are detached from the source. When several placeholders name the
    same real key, keep the first one encountered, just as the plain-map scan does.
    """
    forward: dict[str, str] = {}
    inverse: dict[str, str] = {}
    for placeholder, real in aliases.items():
        forward[placeholder] = real
        inverse.setdefault(real, placeholder)
    return _AliasSnapshot(MappingProxyType(forward), MappingProxyType(inverse))


def physical_key(key: str, aliases: Mapping[str, str] | None = None) -> str:
    """Resolve an engine-qualified ``key`` to the PHYSICAL key its live resources are
    under (#127 alias layer).

    For opencode new-session, the dtach socket / single-writer lock / scrollback buffer /
    metadata are all keyed by the ``new-<uuid>`` placeholder the master was launched
    under. Once reconciled, an alias ``placeholder → real`` is persisted; an attach by the
    *real* id must therefore resolve back to the placeholder. So this maps a real id to
    its placeholder (the inverse of the stored map) and leaves everything else unchanged.

    Pass ``aliases`` (``metadata.load_aliases()``) to avoid re-reading the sidecar; omit
    to read it. For repeated lookups pass an ``alias_snapshot`` of the same map.
    """
    if isinstance(aliases, _AliasSnapshot):
        return aliases.inverse.get(key, key)
    if aliases is None:
        from .. import metadata as _md

        aliases = _md.load_aliases()
    # stored map is placeholder→real; we need real→placeholder for resource lookup.
    for placeholder, real in aliases.items():
        if real == key:
            return placeholder
    return key


def logical_key(key: str, aliases: Mapping[str, str] | None = None) -> str:
    """Resolve an engine-qualified ``key`` to the LOGICAL key its *engine* knows it by —
    the inverse of :func:`physical_key` (#611).

    A session launched on a mint-its-own-id engine (codex / opencode / antigravity) keeps the
    ``new-<uuid>`` placeholder as its physical key for life: that's what the dtach socket, the
    lock, the ring and the sidecar are keyed by. But the engine's own transcript store is keyed
    by the REAL id it minted. Anything that wants to read that store — the AI reviewer and its
    recap — must map placeholder → real, or ``parse_key`` rejects the placeholder shape and the
    transcript silently reads as empty.

    The stored alias map is already ``placeholder → real``, so this is a direct lookup. Pass
    ``aliases`` (``metadata.load_aliases()``) to avoid re-reading the sidecar; omit to read it.
    A lookup follows one alias, leaving pinned ids and unreconciled placeholders unchanged.
    """
    if aliases is None:
        from .. import metadata as _md

        aliases = _md.load_aliases()
    return aliases.get(key, key)


def canonical_key(raw: str) -> str:
    """Normalize a raw/back-compat id to its canonical ``engine:native_id`` form."""
    prov, native = parse_key(raw)
    return f"{prov.engine_id}:{native}"


def parse_runtime_key(raw: str) -> tuple[base.EngineProvider, str]:
    """`parse_key` that also accepts a late-id engine's ``new-<uuid>`` placeholder (#989).

    **INTERNAL to owned-runtime teardown, and nothing else.** A dispatch that failed before its
    engine revealed a real id leaves a master, a lock and a ring keyed on the placeholder, and
    stopping it must not need an id that never existed. Every public path — adoption, resume,
    routes — keeps `parse_key`/`canonical_key`, which refuse the placeholder shape, so a
    placeholder can never be adopted, attached to or resumed.
    """
    return parse_key(raw, allow_new_placeholder=True)


#: What a LATE-ID engine must declare before it may be dispatched unattended (#989). Each one is a
#: provider method; the dispatcher only asks. A pinned-id engine keeps the existing path, where the
#: id is known before the launch and is therefore bound at launch.
LATE_ID_CAPABILITIES: tuple[str, ...] = (
    # How THIS engine honours `bypass=False` with nobody watching (#1050). Required, not optional:
    # a late-id engine whose permissions are config-side would otherwise launch with whatever its
    # default is — opencode's is allow-all — while the dispatcher believed it had withheld bypass.
    "unattended_launch",
    "unattended_preflight",
    "start_evidence",
    "bind_session",
    "snapshot_session_ids",
)


def unattended_start_state(prov: base.EngineProvider | None) -> tuple[bool, str | None]:
    """``(supported, reason)`` for an UNATTENDED launch of ``prov`` (#989).

    Separate from `handoff.seed_start_state` on purpose: that one answers "can this engine take a
    seed at all", which an operator watching a terminal is allowed to rely on. This one answers
    "can the app tell, with nobody watching, that the brief will land in an agent and which session
    it became". A mission offers and dispatches only engines for which both are true.

    **Default-deny for late-id engines**, for the reason the dispatcher refused them before this
    existed: their store cannot be asked before the brief is typed, and a trust or consent dialog
    is armed, painted and quiet. An engine that has not declared every capability is refused, and
    the reason names what is missing rather than stopping at the session id.
    """
    if prov is None:
        return False, "unknown engine"
    if not getattr(prov, "new_session_reconciles", False):
        return True, None
    missing = [c for c in LATE_ID_CAPABILITIES if not callable(getattr(prov, c, None))]
    if missing:
        return False, (
            f"{prov.engine_id} does not reveal its session id until after its first turn, and "
            f"has no unattended start check yet (missing: {', '.join(missing)}), so nothing can "
            "tell a live agent from a first-run or consent screen before the brief is typed. "
            "Unattended dispatch is refused for this engine; start it from a terminal."
        )
    return True, None
