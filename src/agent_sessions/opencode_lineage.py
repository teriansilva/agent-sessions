"""opencode's process evidence for session lineage (#2718).

Lineage proves "session B was started by session A" from B's live process (#2325,
``lineage_attribution``). opencode keeps nothing that ties a session id to the process running it:
one shared log and one shared database serve every process, and no per-session file is held open.
So BattleLab installs a small opencode plugin of its own. In every opencode process it records the
FIRST session that process runs: its pid, the process start time and the session id, one file per
process in BattleLab's registry dir. The provider's ``session_pids`` hook reads that registry back,
keeping a pid only while ``/proc`` shows the same process (start time equal), so a recycled pid
never answers. The parent then comes from the existing cgroup / environment evidence.

The rules (``docs/invariants/session-lineage.md``):

* **Our file only.** The plugin is ``<opencode config>/plugin/battlelab-lineage.js``. It is written
  (atomically, only when the content differs) or removed ONLY when it is absent or starts with
  :data:`MARKER`; a foreign file of that name is left alone. No other file is read or touched.
* **Fixed text.** The plugin is this module's template; its one value is the registry path, as a
  JSON string. It records nothing but the session id, the pid and the start time: no prompt, no
  tool output, no network, no subprocess.
* **First session only.** A process records the first session it runs and nothing after, so a TUI
  that switches sessions never makes its second session look started by its first.
* **Unknown is not none.** An entry whose process cannot be read, a registry that cannot be listed
  and an oversized registry all answer ``None`` (attribution retries); only a complete read answers
  a mapping. Dead, reused and stale-malformed entries are pruned on every read, a bounded number of
  names per call, so the registry holds live processes only.
"""

from __future__ import annotations

import json
import logging
import os
import re
import stat
import tempfile
import time
from collections.abc import Iterable
from pathlib import Path

from . import brand, start_evidence

log = logging.getLogger("agent_sessions.lineage")

PLUGIN_NAME = "battlelab-lineage.js"
#: The plugin's first line. A file of our name without it is the operator's own and stays put.
MARKER = "// battlelab-lineage v1 — written by BattleLab (#2718). Regenerated; do not edit."
#: An entry is about 100 bytes; anything past this is not one.
MAX_ENTRY_BYTES = 4096
#: Names examined (validated, read, pruned) per call: the work bound.
MAX_SCAN = 7000
#: Live entries one answer may hold: the operating envelope (concurrent opencode processes).
MAX_LIVE = 2000
#: A malformed entry younger than this may still be one being written; older ones are pruned.
MALFORMED_GRACE_S = 60.0

_ENTRY_NAME = re.compile(r"^([1-9][0-9]{0,9})\.json$")
#: The plugin's own temp files (``.<pid>.tmp``): a writer that died between write and rename.
_TEMP_NAME = re.compile(r"^\.[1-9][0-9]{0,9}\.tmp$")
_SES = re.compile(r"^ses_[A-Za-z0-9]{1,64}$")

_TEMPLATE = """__MARKER__
// It records which session this opencode process runs, so {product} can show a session another
// agent started under that agent: the session id, the process id and its start time, once per
// process, in {product}'s own registry. Nothing else. Removed when {product}'s lineage
// attribution is turned off (AGENT_SESSIONS_LINEAGE_ATTRIBUTION=0).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"

const DIR = __DIR__
const SESSION = /^ses_[A-Za-z0-9]{1,64}$/

export const BattleLabLineage = async () => {
  let recorded = false
  return {
    "chat.message": async (input) => {
      if (recorded) return
      const id = input && input.sessionID
      if (typeof id !== "string" || !SESSION.test(id)) return
      recorded = true
      try {
        // Field 22 of /proc/self/stat, counted after the LAST ")": field 2 may hold spaces.
        const stat = readFileSync("/proc/self/stat", "utf8")
        const procStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
        mkdirSync(DIR, { recursive: true, mode: 0o700 })
        const tmp = DIR + "/." + process.pid + ".tmp"
        const entry = { v: 1, pid: process.pid, procStart, sessionID: id }
        writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 })
        renameSync(tmp, DIR + "/" + process.pid + ".json")
      } catch {
        // Never break opencode: a missing record only means this session is not attributed.
      }
    },
  }
}
"""


def plugin_dir() -> Path:
    """Where opencode 1.x auto-loads global plugins. Tests always set the override."""
    override = os.environ.get("AGENT_SESSIONS_OPENCODE_PLUGIN_DIR")
    if override:
        return Path(override)
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "opencode/plugin"


def pids_dir() -> Path:
    """BattleLab's registry of opencode processes (one ``<pid>.json`` each)."""
    override = os.environ.get("AGENT_SESSIONS_OPENCODE_PIDS_DIR")
    if override:
        return Path(override)
    return Path.home() / ".agent-sessions" / "opencode-pids"


def render(registry: Path) -> str:
    """The plugin's text for ``registry``: the template (the product named at render, #2551 W1)
    with the path as a JSON string."""
    text = brand.named(_TEMPLATE)
    return text.replace("__MARKER__", MARKER).replace("__DIR__", json.dumps(str(registry)))


def _read_small(path: Path, limit: int) -> bytes | None:
    """A regular file's bytes, at most ``limit``; ``None`` for anything else (a FIFO, a symlink,
    a directory, an oversized file, an error). Opened non-blocking and checked on the descriptor,
    as ``start_evidence._read_entry`` does."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        raw = os.read(fd, limit + 1)
    except OSError:
        return None
    finally:
        os.close(fd)
    return None if len(raw) > limit else raw


def _ours(path: Path) -> bool | None:
    """Is the file at ``path`` ours? ``None`` when there is no file there."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return False
    head = _read_small(path, 64 * 1024)
    return head is not None and head.decode("utf-8", "replace").startswith(MARKER + "\n")


def ensure_plugin() -> str:
    """Install or refresh the plugin. Returns ``written``, ``current``, ``foreign`` or ``error``.
    Blocking; called off the request path."""
    target = plugin_dir() / PLUGIN_NAME
    text = render(pids_dir())
    try:
        mine = _ours(target)
        if mine is False:
            log.warning(brand.named("lineage: %s is not {product}'s; left alone"), target)
            return "foreign"
        if mine and _read_small(target, 64 * 1024) == text.encode("utf-8"):
            return "current"
        target.parent.mkdir(parents=True, exist_ok=True)
        _replace(target, text)
    except OSError:
        log.warning("lineage: could not install the opencode plugin at %s", target, exc_info=True)
        return "error"
    return "written"


def _replace(target: Path, text: str) -> None:
    """Publish ``text`` at ``target`` in one rename: a hidden ``.tmp`` sibling opencode never loads
    (it loads ``*.js`` / ``*.ts``), written and synced first, so a loading opencode sees the old
    plugin or the new one, never half of either."""
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix=f".{target.name}.", suffix=".tmp")
    try:
        os.fchmod(fd, 0o644)
        data = text.encode("utf-8")
        while data:
            n = os.write(fd, data)
            if n <= 0:
                raise OSError(f"short write to {tmp}")
            data = data[n:]
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        _prune(Path(tmp))
        raise
    os.close(fd)
    try:
        os.replace(tmp, target)
    except BaseException:
        _prune(Path(tmp))
        raise


def remove_plugin() -> str:
    """Opt-out: remove the plugin (only if it is ours) and our registry entries. Returns
    ``removed``, ``absent``, ``foreign`` or ``error``."""
    target = plugin_dir() / PLUGIN_NAME
    try:
        mine = _ours(target)
        if mine is False:
            return "foreign"
        if mine:
            target.unlink()
        _clear_registry()
    except OSError:
        log.warning("lineage: could not remove the opencode plugin at %s", target, exc_info=True)
        return "error"
    return "removed" if mine else "absent"


def _clear_registry() -> None:
    try:
        names = os.listdir(pids_dir())
    except FileNotFoundError:
        return
    for name in names:
        if _ENTRY_NAME.match(name) or _TEMP_NAME.match(name):
            try:
                os.unlink(pids_dir() / name)
            except FileNotFoundError:
                pass


def sync(enabled: bool) -> str:
    """The lifespan's one call: install when attribution is on, remove when it is off."""
    return ensure_plugin() if enabled else remove_plugin()


def _prune(path: Path) -> None:
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def session_pids(
    native_ids: Iterable[str], *, now: float | None = None
) -> dict[str, list[int]] | None:
    """``{session id: [pid]}`` for the wanted sessions whose recorded process is live now.

    ``None`` = "could not tell" (attribution retries): the registry can't be listed, it holds more
    than :data:`MAX_SCAN` names or :data:`MAX_LIVE` live entries, or a WANTED session's process
    could not be read. ``{}`` for a missing registry. Prunes as it reads, at most
    :data:`MAX_SCAN` names per call."""
    want = set(native_ids)
    ts = time.time() if now is None else now
    root = pids_dir()
    try:
        names = os.listdir(root)
    except FileNotFoundError:
        return {}
    except OSError:
        return None
    overflow = len(names) > MAX_SCAN
    out: dict[str, list[int]] = {}
    live = 0
    unknown = False
    for name in sorted(names)[:MAX_SCAN]:
        path = root / name
        m = _ENTRY_NAME.match(name)
        if not m:
            if _TEMP_NAME.match(name) and _older_than(path, ts, MALFORMED_GRACE_S):
                _prune(path)
            continue
        pid = int(m.group(1))
        entry = _entry(path, pid)
        if entry is None:
            if _older_than(path, ts, MALFORMED_GRACE_S):
                _prune(path)
            continue
        sid, started = entry
        state, now_started = start_evidence.proc_start_state(pid)
        if state == start_evidence.PROC_GONE or (
            state == start_evidence.PROC_LIVE and now_started != started
        ):
            _prune(path)  # exited, or the pid now belongs to another process
            continue
        live += 1
        if sid not in want:
            continue
        if state != start_evidence.PROC_LIVE:
            unknown = True  # we cannot look: never an answer of "no process"
            continue
        out.setdefault(sid, []).append(pid)
    if overflow or unknown or live > MAX_LIVE:
        return None
    return out


def _entry(path: Path, pid: int) -> tuple[str, str] | None:
    raw = _read_small(path, MAX_ENTRY_BYTES)
    if raw is None:
        return None
    try:
        doc = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(doc, dict) or doc.get("v") != 1:
        return None
    sid, rec_pid, started = doc.get("sessionID"), doc.get("pid"), doc.get("procStart")
    if (
        not isinstance(sid, str)
        or not _SES.match(sid)
        or rec_pid != pid
        or isinstance(rec_pid, bool)
        or not isinstance(started, str)
        or not started.isdigit()
    ):
        return None
    return sid, started


def _older_than(path: Path, ts: float, age: float) -> bool:
    try:
        return ts - os.lstat(path).st_mtime > age
    except OSError:
        return False
