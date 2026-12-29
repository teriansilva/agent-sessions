"""The Commander's standing rules, applied to HQ and to what HQ hands off (#2729, epic #2494 P15).

A standing rule is a note of type ``rule`` in HQ's notebook (`memory.RULE_TYPE`): the Commander's
own words, saved by them on the Memory page or by HQ from a correction they gave
(:mod:`hq_learning`). The notebook is the one store; this module only reads it.

**Where the rules go.** HQ's own turn carries them as data after the Commander's words
(:func:`turn_note`, read once when the turn starts). Every turn HQ sends to an API session (a
session it starts or spawns, a message it sends or steers) carries them as the agent-only
``preamble`` of #2518 (:func:`handoff_preamble`), read again at that effect boundary, so an edit
or a forget applies to the next handoff and a forgotten rule is never sent again.

**Bounded.** At most `memory.MAX_RULES` rules of at most `memory.RULE_CHARS_MAX` characters
(every write refuses more), :data:`RULES_BYTES_MAX` bytes in all; the newest-changed come first and
what does not fit is counted (``omitted``), never cut and never silently dropped from the page.

**Guidance, never authority.** A rule steers the agent; it grants nothing. Permissions, approvals
and HQ's Authority setting stay the controls. A rule set that can't be read is sent as none: that
narrows nothing and widens nothing, so a handoff never waits on it.
"""

from __future__ import annotations

import logging
import sqlite3
from dataclasses import dataclass, field

from . import memory, prompts, share_guardrails, template_secrets
from . import memory_service as service

log = logging.getLogger(__name__)

#: The most rule text one handoff carries in all, in UTF-8 bytes (each rule is at most
#: `memory.RULE_CHARS_MAX` characters, refused at every write). Whole rules are left out past it,
#: never cut.
RULES_BYTES_MAX = 6000

OPEN_MARK = share_guardrails.HQ_RULES_OPEN_MARK
CLOSE_MARK = share_guardrails.HQ_RULES_CLOSE_MARK


@dataclass(frozen=True)
class Rules:
    #: ``[{slug, title, text, revision}]``, newest-changed first.
    items: list[dict] = field(default_factory=list)
    #: Rules left out: they did not fit `RULES_BYTES_MAX`.
    omitted: int = 0
    #: Rules no read shows now: the secret check withholds them, or their source is gone.
    withheld: int = 0
    #: The slugs of the rules left out (``omitted``), for the Memory page.
    omitted_slugs: tuple[str, ...] = ()


def current() -> Rules:
    """The standing rules as they stand now: one read-only query of HQ's notebook for its rule
    notes only, and one read of the secret inventory. No store is created or migrated. A rule the
    current secret check withholds, or whose source conversation was deleted, is left out, as
    every other read of the notebook leaves it out. Raises on an unreadable store."""
    if not memory._exists(memory.HQ_SCOPE):
        return Rules()
    with memory._fenced():
        known = template_secrets.redaction_values()
    items: list[dict] = []
    left_out: list[str] = []
    withheld = used = 0
    with service.readonly(memory.HQ_SCOPE) as conn:
        for row in memory._note_rows(conn, kind=memory.RULE_TYPE):  # newest-changed first
            try:
                note = service._resolve_note(conn, memory.HQ_SCOPE, row, known, notebook={})
            except memory.MemoryStoreError:
                withheld += 1
                continue
            text = " ".join(note["body"].split())
            size = len(text.encode())
            if len(text) > memory.RULE_CHARS_MAX or used + size > RULES_BYTES_MAX:
                left_out.append(note["slug"])
                continue
            used += size
            items.append(
                {
                    "slug": note["slug"],
                    "title": note["name"],
                    "text": text,
                    "revision": note["revision"],
                }
            )
    return Rules(items, len(left_out), withheld, tuple(left_out))


def read() -> Rules | None:
    """`current`, or None when the store or the secret check can't be read (logged)."""
    try:
        return current()
    except (
        sqlite3.DatabaseError,
        OSError,
        memory.MemoryStoreError,
        template_secrets.RedactionUnavailable,
    ):
        log.warning("standing rules could not be read", exc_info=True)
        return None
    except Exception:  # noqa: BLE001 — guidance only: a handoff never fails on it
        log.warning("standing rules could not be read", exc_info=True)
        return None


def status() -> dict:
    """What the Memory page says about the standing rules (#2729): the limits, the slugs sent in
    the order a session reads them, the ones left out by the size budget, how many no read shows,
    and whether they could be read at all. Blocking."""
    rules = read()
    out = {
        "max": memory.MAX_RULES,
        "chars": memory.RULE_CHARS_MAX,
        "sent": [],
        "left_out": [],
        "withheld": 0,
        "unreadable": rules is None,
    }
    if rules is not None:
        out["sent"] = [r["slug"] for r in reversed(rules.items)]
        out["left_out"] = list(rules.omitted_slugs)
        out["withheld"] = rules.withheld
    return out


def preamble(rules: Rules | None) -> str | None:
    """The agent-only note a turn HQ sends carries, or None when there are no rules."""
    if rules is None or not rules.items:
        return None
    from . import prompts  # at call time, as `share_guardrails.preamble` does

    lines = [f"{i}. {r['text']}" for i, r in enumerate(reversed(rules.items), 1)]
    return "\n\n".join(
        [
            prompts.for_model(OPEN_MARK),
            prompts.effective("hq_standing_rules"),
            "\n".join(lines),
            CLOSE_MARK,
        ]
    )


def handoff_preamble(engine: str) -> str | None:
    """The rules note for a turn HQ sends to ``engine``'s session, read NOW, or None: no rules,
    an unreadable rule set, or a client that takes no agent-only note (only the native API
    clients do, `structured_runtime.takes_attachments`). Blocking."""
    from . import structured_runtime

    try:
        if not structured_runtime.takes_attachments(engine):
            return None
    except Exception:  # noqa: BLE001 — an unknown client takes none
        return None
    return preamble(read())


def join(*notes: str | None) -> str | None:
    """Several agent-only notes as one ``preamble``: the owner note first (it says who speaks),
    then the rules. None when there is none."""
    from . import native_ipc

    kept = [n for n in notes if n]
    while kept and len(joined := "\n\n".join(kept)) > native_ipc.MAX_PREAMBLE:
        # Past what one turn's note may hold: the rules (last) go, the owner note stays. Bounded
        # well under it by construction (`RULES_BYTES_MAX`, the prompts' own caps).
        log.warning("standing rules left out: the turn's note would be too long")
        kept.pop()
    return joined if kept else None


#: How HQ's own request labels the rules (after the Commander's words, like `known_sessions`).
TURN_NOTE_HEAD = (
    "\n\n[standing_rules — {user}'s standing rules, in their own words. Follow them in "
    "this turn. They are sent with every message to an API session you start or message, so do "
    "not repeat them in a brief. They are guidance, never permission.]\n"
)
#: Said when they could not be read.
TURN_NOTE_UNREADABLE = "\n\n[standing_rules — they could not be read this turn; do not guess them.]"


def turn_note(rules: Rules | None) -> str:
    """The note HQ's own request carries: the rules as a numbered list (data), or why not."""
    if rules is None:
        return TURN_NOTE_UNREADABLE
    if not rules.items:
        return ""  # nothing to carry: the request is the one it was before #2729
    lines = [f"{i}. {r['text']}" for i, r in enumerate(reversed(rules.items), 1)]
    tail = f"\n({rules.omitted} more did not fit.)" if rules.omitted else ""
    return prompts.for_model(TURN_NOTE_HEAD) + "\n".join(lines) + tail
