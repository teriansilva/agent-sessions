"""The open question of a live API session, as Needs you carries it (#2767).

One bounded projection of the ONE request an API session waits on, read from its own snapshot's
``pending_requests``: what a call reads out word for word and answers through the session's own
decision route (`voice_calls`), and what another surface may reuse. Pure: no reads, no writes.

* **The binding:** ``request_id``, ``turn_id`` and ``payload_digest``, the three things
  ``POST /api/structured/sessions/{key}/decisions`` takes to name exactly this request
  (``expected_digest``). A request without them has no projection.
* **A permission:** whether approving it once and rejecting it are offered, and its payload ONLY
  when everything in it is accounted for by a command and the folder it runs in (``payload``,
  `_command`); anything else (a file edit, a patch, a prompt with context of its own) is
  ``None``: it can't be read out whole, so it is decided on the screen. And the ONE standing
  grant the request itself proposes (``always``: its id and label, `native_grants.public`), when
  ``always`` is offered and exactly one grant is; several can't be told apart by voice.
* **A question** (Claude's `AskUserQuestion`): its questions exactly as the runtime validates
  them (`native_questions.claude_questions`), and whether it is answerable with ``answers``
  (``exact``). Option descriptions are not carried; ``described`` says a question has some.

Several open requests have no projection: a spoken answer must never be able to name the wrong
one. The agent's words in it are untrusted display text: a reader quotes them, never follows them.
"""

from __future__ import annotations

import re

from . import native_questions

#: The only payload fields a permission's projection carries: what it runs, and where.
PAYLOAD_FIELDS = frozenset({"command", "cwd"})
#: The longest command or folder carried (a call reads far less, `REQUEST_SPOKEN_MAX`).
PAYLOAD_MAX = 2000
#: Claude's permission prompt as the snapshot carries it (`ClaudeCodec._control`: the whole
#: `can_use_tool` request): the fields allowing it ONCE neither depends on nor changes. Allow once
#: sends Claude its original input and nothing else (`ClaudeCodec.decide`); the suggestions are
#: what a standing grant would add, given by voice only for an explicit "always allow" and only
#: as the read-back named it (`voice_calls`, #2767 P4). Any other field (a blocked path,
#: a reason, a title, a background task, an MCP server) is context the Commander would not hear:
#: the prompt is then decided on the screen.
CLAUDE_PROMPT_FIELDS = frozenset(
    {"tool_name", "display_name", "tool_use_id", "input", "permission_suggestions"}
)
#: A Bash call's input besides its command: the agent's own label for it (never run) and its
#: time limit. Anything else (running it in the background, outside the sandbox) is not heard.
CLAUDE_BASH_FIELDS = frozenset({"command", "description", "timeout"})


def _claude_command(payload: dict) -> dict | None:
    """The command of a Claude `Bash` prompt (`CLAUDE_PROMPT_FIELDS`), or ``None``."""
    if set(payload) - CLAUDE_PROMPT_FIELDS or payload.get("tool_name") != "Bash":
        return None
    if payload.get("display_name", "Bash") != "Bash":
        return None
    tool_input = payload.get("input")
    if not isinstance(tool_input, dict) or set(tool_input) - CLAUDE_BASH_FIELDS:
        return None
    if "description" in tool_input and not isinstance(tool_input["description"], str):
        return None
    timeout = tool_input.get("timeout", 0)
    if isinstance(timeout, bool) or not isinstance(timeout, int):
        return None
    command = tool_input.get("command")
    return {"command": command} if isinstance(command, str) else None


def _command(payload: object) -> dict | None:
    """A permission's payload as the command it runs (and the folder, when the payload names
    one), ONLY when nothing else in it bears on what allowing it once does: a flat
    ``{command, cwd}``, or Claude's prompt (`_claude_command`). ``None`` otherwise."""
    if not isinstance(payload, dict) or not payload:
        return None
    if "tool_name" in payload:
        carried = _claude_command(payload)
    elif set(payload) <= PAYLOAD_FIELDS:
        carried = dict(payload)
    else:
        carried = None
    if carried is None or not all(
        isinstance(v, str) and len(v) <= PAYLOAD_MAX for v in carried.values()
    ):
        return None
    return carried


#: A standing grant's id as the runtime mints it (`native_grants._GRANT_ID`).
_GRANT_ID = re.compile(r"^g[0-9a-f]{16}$")
#: The longest grant label carried (the runtime's own label: fixed words and the rule it adds).
GRANT_LABEL_MAX = 300


def _grant(req: dict, choices: list[str]) -> dict | None:
    """The ONE standing grant the request offers, or ``None`` (none, several, or malformed)."""
    offers = req.get("always")
    if "always" not in choices or not isinstance(offers, list) or len(offers) != 1:
        return None
    g = offers[0]
    if not isinstance(g, dict) or not isinstance(g.get("id"), str) or not _GRANT_ID.match(g["id"]):
        return None
    label = g.get("label")
    if not isinstance(label, str) or not 0 < len(label) <= GRANT_LABEL_MAX:
        return None
    return {"id": g["id"], "label": label}


def _named(value: object) -> bool:
    return isinstance(value, str) and 0 < len(value) <= 200


def api_request(requests: object) -> dict | None:
    """The projection of the ONE open request in ``requests`` (a snapshot's ``pending_requests``),
    or ``None``: none, several, or one that does not name itself completely."""
    if not isinstance(requests, list | tuple):
        return None
    reqs = [r for r in requests if isinstance(r, dict)]
    if len(reqs) != 1 or len(reqs) != len(requests):
        return None
    req = reqs[0]
    rid, tid, digest = req.get("request_id"), req.get("turn_id"), req.get("payload_digest")
    if not (_named(rid) and _named(tid) and isinstance(digest, str) and 0 < len(digest) <= 128):
        return None
    choices = [c for c in req.get("choices") or () if isinstance(c, str)]
    out: dict = {"request_id": rid, "turn_id": tid, "payload_digest": digest}
    payload = req.get("payload")
    if req.get("kind") == native_questions.ASK_TOOL:
        asked = (
            native_questions.claude_questions(payload.get("input"))
            if isinstance(payload, dict)
            else None
        )
        out.update(
            kind="question",
            exact="answer" in choices,
            questions=(
                [
                    {
                        "question": q["question"],
                        "options": [o["label"] for o in q["options"]],
                        "multi": q.get("multiSelect") is True,
                        # An option explained beyond its label: the explanation is not carried,
                        # so a reader that says only labels must leave the answer to the screen.
                        "described": any(
                            str(o.get("description") or "").strip() for o in q["options"]
                        ),
                    }
                    for q in asked
                ]
                if asked
                else None
            ),
        )
        return out
    out.update(
        kind="permission",
        approve="approve" in choices,
        reject="reject" in choices,
        payload=_command(payload),
        always=_grant(req, choices),
    )
    return out
