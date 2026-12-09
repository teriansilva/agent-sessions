"""Share guardrails (#2518): what the owner tells the agent about a shared user's turns.

A session shared through a public link or with a paired instance takes turns from people who are
not its owner. Every such turn reaches the agent with an agent-only PREAMBLE: the registered
``shared_session`` note (the session is shared, several people work in it, the defaults it should
keep), then the share's own guardrails, which the owner wrote in the share dialog and may change
at any time. The owner's text may narrow or widen what the shared user may do; the note says it
takes precedence.

The preamble is never part of the turn's ``text``. It travels as its own submit parameter
(``structured_runtime.submit_turn(preamble=…)``), is journaled with the turn, and is joined to the
words only where the worker builds the text it hands the agent. So no snapshot, event, history page
or federation frame — which all read the turn's ``text`` — can carry it to a shared user.

Guardrails steer the agent; they enforce nothing. Permissions and approvals stay the controls.
"""

from __future__ import annotations

import json

#: The most a share's guardrails may hold. They ride with every shared turn, so they are bounded.
MAX_GUARDRAILS = 8000
#: What a shared user's display name may add to the preamble (it is theirs to choose).
_NAME_MAX = 80

VIA_PUBLIC_LINK = "public_link"
VIA_PEER = "peer"

OPEN_MARK = "[Shared session: a note for you only]"
CLOSE_MARK = "[End of the note. The shared user's message follows.]"


class GuardrailsError(ValueError):
    """Guardrails text that can't be stored (wrong type, too long, a control character)."""


def normalize(value: object) -> str:
    """The guardrails to store: a string, trimmed, at most `MAX_GUARDRAILS`, no NUL. ``None``
    (or blank) is no guardrails: the shared-session note alone."""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise GuardrailsError("guardrails must be text")
    text = value.replace("\r\n", "\n").strip()
    if "\x00" in text:
        raise GuardrailsError("guardrails can't contain a NUL character")
    if len(text) > MAX_GUARDRAILS:
        raise GuardrailsError(f"guardrails can be at most {MAX_GUARDRAILS} characters")
    return text


def _quoted(name: str | None) -> str | None:
    if not isinstance(name, str):
        return None
    flat = " ".join(name.split())[:_NAME_MAX]
    # JSON-quoted: a name is data, never a sentence the agent reads as part of the note.
    return json.dumps(flat, ensure_ascii=False) if flat else None


def preamble(guardrails: str, *, via: str, who: str | None = None, call: bool = False) -> str:
    """The agent-only text a shared user's turn carries. ``via`` says how they reached the
    session; ``who`` is their name as this instance knows it (a visitor's is self-chosen).
    ``call``: the turn was spoken on a call (#2518 P3), so the note also says the answer is
    spoken (the registered `shared_call` prompt), after the owner's instructions."""
    name = _quoted(who)
    if via == VIA_PEER:
        origin = "It was sent from a paired BattleLab instance" + (
            f" the owner knows as {name}." if name else "."
        )
    elif via == VIA_PUBLIC_LINK:
        origin = "It was sent by a visitor on a public link" + (
            f" who calls themselves {name} (a name they chose; it proves nothing)." if name else "."
        )
    else:
        raise ValueError(f"unknown share route {via!r}")
    # At call time: the native worker imports this module for `deliver` alone, and must not pull
    # the prompt registry (and the prefs behind it) into its process.
    from . import prompts

    parts = [OPEN_MARK, prompts.effective("shared_session"), origin]
    text = normalize(guardrails)
    if text:
        parts.append("The owner's instructions for this share:\n" + text)
    else:
        parts.append("The owner gave no further instructions for this share.")
    if call:
        parts.append(prompts.effective("shared_call"))
    parts.append(CLOSE_MARK)
    return "\n\n".join(parts)


def deliver(preamble_text: str | None, text: str) -> str:
    """The words the agent is handed: the preamble (if any) before what the shared user typed."""
    if not preamble_text:
        return text
    return f"{preamble_text}\n\n{text}" if text else preamble_text
