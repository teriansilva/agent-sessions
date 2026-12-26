"""The desktop runtime's first-run seed (#2078).

`/api/config` only INFERS the setup wizard while ``prefs.json`` holds nothing at all, and the first
key any writer stores (a background sweep, a saved limit) ends that inference. The network
installer therefore seeds an explicit ``onboarded`` flag (#675); the desktop image never ran that
step, so its wizard was lost as soon as anything wrote a preference.

This is that seed for the desktop. It only ever fills in an ABSENT flag:

* ``onboarded`` stored (the wizard was finished or skipped, or an earlier seed ran): nothing
  changes.
* absent, and the runtime is untouched (no session in any agent's store, no project): ``False``,
  so the wizard shows once. The wizard itself stores ``True`` when it ends.
* absent, and anything was already made here: ``True``. A runtime somebody has worked in is never
  taken back through setup by a repair.

A store that can't be read is not "untouched": the seed then writes nothing and exits non-zero, so
the caller tries again at the next start instead of settling the answer on a guess.
"""

from __future__ import annotations

import sys

from . import engines, prefs, projects


def untouched() -> bool:
    """No project and no session of any agent. Raises when a store can't be read."""
    if projects.load(strict=True):
        return False
    sessions, problems = engines.scan_all_checked()
    if problems:
        raise RuntimeError("a session store could not be read")
    return not sessions


def seed() -> dict:
    """Fill in the absent first-run preferences; return what is stored afterwards."""
    onboarded = prefs.get_onboarded()
    fresh = False
    if onboarded is None:
        fresh = untouched()
        onboarded = prefs.seed_onboarded(not fresh)
    # The language follows the installer's rule (#2614): a fresh runtime starts at `auto`, anything
    # else is pinned to English so no screen changes language under its operator. Only when unset.
    language = prefs.seed_ui_language("auto" if fresh else "en")
    return {"onboarded": onboarded, "ui_language": language, "fresh": fresh}


def main() -> int:
    try:
        seed()
    except Exception as exc:  # noqa: BLE001 — any doubt means "not seeded", retried at next start
        print(f"first-run seed skipped: {type(exc).__name__}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
