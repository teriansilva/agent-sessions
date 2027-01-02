"""A conversation's live taint flag (#2398, epic #2070 B2 §6).

A1 (#2390) records a turn's taint on the turn and on its settled status, and a later turn of the
conversation reads it from there (`ask_orchestrator._history_tainted`). That is enough while one
turn at a time runs and every effect is admitted on the taint as of its claim. B2 adds effects
that land after the claim (a subagent's create and first turn, a steer) and tasks that share a
conversation, so the conversation's taint becomes a LIVE flag, read at every effect admission
(`hq_authority.ActGrant.admits`), never cached at task start.

**Set the moment untrusted text is read.** `mark` is synchronous and touches no disk: the turn's
read tool calls it in the same step it learns the result is untrusted, with no await between the
read and the flag. `persist` then writes the durable flag (an empty file, fsynced with its
directory) BEFORE the result is returned into the turn. So an effect admitted after a sibling's
read could complete sees the flag; one admitted before it is ordered entirely before that read.

**Never cleared.** A conversation that read untrusted text stays tainted, as A1's history rule
already says. The file only adds what a concurrent turn and a restart need to see before the
reading turn settles. Unreadable reads as tainted (fail closed).
"""

from __future__ import annotations

import logging
import os

from . import ask_store

log = logging.getLogger(__name__)


class Mark:
    """One kind of never-cleared flag on conversations: an in-memory half and a durable one, an
    empty file per conversation under the store's directory ``name``."""

    def __init__(self, name: str) -> None:
        self.name = name
        #: Conversations this process marked: the in-memory half, set with no I/O.
        self.live: set[str] = set()

    def mark(self, cid: str) -> None:
        """The conversation read such text NOW. Synchronous, no I/O: call it in the same step as
        the read, before any await."""
        if ask_store.valid_cid(cid):
            self.live.add(cid)

    def persist(self, cid: str) -> bool:
        """Write the durable flag (fsynced). Returns whether it is on disk; the in-memory flag
        stays set either way. Blocking: run it off the loop, before the read's result is
        returned."""
        if not ask_store.valid_cid(cid):
            return False
        try:
            d = ask_store.root() / self.name
            d.mkdir(mode=0o700, parents=True, exist_ok=True)
            p = d / cid
            if p.exists():
                return True
            fd = os.open(p, os.O_CREAT | os.O_WRONLY, 0o600)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
            dfd = os.open(d, os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
            return True
        except OSError:
            log.warning("a conversation's %s flag was not persisted", self.name, exc_info=True)
            return False

    def on(self, cid: str) -> bool:
        """Whether ``cid`` carries the flag: this process's or the durable one. Cheap (a set
        lookup, else one stat); an unreadable flag reads as set."""
        if not cid:
            return False
        if cid in self.live:
            return True
        if not ask_store.valid_cid(cid):
            return True
        try:
            os.stat(ask_store.root() / self.name / cid)
            return True
        except FileNotFoundError:
            return False
        except OSError:
            return True

    def reset_for_test(self) -> None:
        self.live.clear()


_MARK = Mark("tainted")
_LIVE = _MARK.live
mark, persist, tainted = _MARK.mark, _MARK.persist, _MARK.on

#: The conversation read other people's text (#3047): a narrower word than *tainted*, which also
#: covers the operator's own Library. Only said on a playbook card; nothing is allowed or refused by
#: it.
OUTSIDE = Mark("outside")


def reset_for_test() -> None:
    _MARK.reset_for_test()
    OUTSIDE.reset_for_test()
