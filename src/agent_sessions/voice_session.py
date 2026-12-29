"""Calling an API session (#2341): the session leg of a call.

```
browser ──/ws/voice/{id}──▶ Call ──▶ party HQ:      ask_orchestrator turn (voice_calls)
                                └──▶ party session: the pane's own turn route, as the operator
                                                     ──▶ the session's reply, spoken in its voice
```

A call has a PARTY: HQ (``Call.leg is None``) or one API session (``Call.leg``, a `SessionLeg`).
The operator withdrew #1397 D1 for API sessions (comment 141858 on #2341): a call may go straight
to an API session, which answers in its own voice. Terminal sessions stay out of reach (#1613 D17).

- **Admission** (`resolve`): the key passes `engines.parse_key`; the manifest's structured client
  must take turns (`structured_runtime.describe`, never an engine name); the engine must still be
  admitted (not retired or removed); the session must exist, not be archived and not be read-only.
  Anything else is answered with a FIXED line and no leg.
- **A heard utterance is a composer turn.** It goes through the pane's own route
  (``POST /api/structured/sessions/{key}/turns``) in process, as the operator who started the call
  (`asgi_call`): the same login, CSRF and Origin checks, the same single-writer fence,
  queue-while-working and archived refusals. One operation id per utterance, minted when it is
  heard; an uncertain outcome is said as a FIXED line and NEVER resent.
  The request is marked the Commander's own (`asgi_call.COMMANDER`): their spoken words, so a
  session HQ drives (#2397) is taken over by them, exactly as typing in its composer does.
- **The session's reply is spoken**: its last message, `speakable_reply` (markdown removed, code
  and tables replaced by FIXED lines, bounded to `SESSION_SPOKEN_MAX`). While it works the call
  says FIXED progress lines chosen by tool kind, never the agent's text.
- **Nothing a session says reaches HQ.** Its words are never stored in HQ's conversation and never
  sent to HQ's model; the echo cut (`Call.audible`, every party's lines) drops them if heard back.
  A spoken answer to its permission prompt is judged on HQ's endpoint (#2341 O2, `_judge`): the
  judge gets the Commander's reply and FIXED text only (`judge_readback`), never the request's
  command, folder or the session's title.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import random
import re
import time
import uuid
from dataclasses import dataclass, field

from . import (
    asgi_call,
    engines,
    hq_calls_settings,
    native_questions,
    prefs,
    prompts,
    structured_runtime,
    voice_callbacks,
    voice_cues,
    voice_judge,
    voice_peer,
)
from .voice_text import (
    broader_grant,
    classify_decision,
    is_acknowledgement,
    is_stop_all_phrase,
    is_stop_phrase,
    speakable,
)

log = logging.getLogger(__name__)

#: The most of a session's reply that is spoken; past it a FIXED `REST_LINE` (#2341 §3).
SESSION_SPOKEN_MAX = 900
#: At most one progress line this often while the session works (#2341 §4)…
SESSION_PROGRESS_GAP_S = 12.0
#: …and rarer the longer a turn runs (#2464): the gap doubles after each line said, up to this.
SESSION_PROGRESS_GAP_MAX_S = 120.0
#: …and none in the first seconds of a turn: a quick answer needs no "Reading files.".
SESSION_FIRST_PROGRESS_S = 4.0
#: The follower reads the turn at most this often; between reads it waits on the session's
#: event journal (`EVENTS_WAIT_S`, the route caps it at 3 s) where the client has one.
FOLLOW_POLL_S = 1.0
EVENTS_WAIT_S = 3.0
#: A follower gives up on a turn after this long (it never settled while the call was up).
FOLLOW_MAX_S = 6 * 3600.0
TITLE_SPOKEN_MAX = 60
#: The most voices the call screen offers a session (#2341 §3).
VOICES_OFFERED = 40
#: The marker every call turn starts with (#2341 S3): shown in the transcript, never hidden.
CALL_MARK = "[on a call]"

# -- FIXED lines (#2341): the only words of the call's own; the session's reply is its own ------

CODE_LINE = "I've put the code in the chat."
TABLE_LINE = "I've put a table in the chat."
REST_LINE = "The rest is in the chat."
NO_HQ_LINE = "HQ isn't set up for calls, so I can't put you back."


def hail(who: str | None) -> str:
    """The form of address inside a spoken line, comma included (#2850), or nothing."""
    return f", {who}" if who else ""


def back_line(who: str | None) -> str:
    return f"HQ again. Go ahead{hail(who)}."


def unavailable_line(title: str) -> str:
    return f"{title} can't take calls right now."


def greeting_line(title: str) -> str:
    return f"{title} here. Go ahead."


def uncertain_line(title: str) -> str:
    return f"I can't tell whether that reached {title}; check its chat."


def refused_line(title: str) -> str:
    return f"{title} couldn't take that just now. Check its chat."


def queued_line(title: str) -> str:
    return f"{title} is still working. That's queued next."


def done_line(title: str) -> str:
    return f"{title} is done."


def stopped_line(title: str) -> str:
    return f"{title} stopped."


def failed_line(title: str) -> str:
    return f"{title} ran into an error."


def decision_line(title: str) -> str:
    return f"{title} needs a decision from you. It's in its chat."


def asks_line(title: str, what: str) -> str:
    return f"{title} asks to run {what}." if what else f"{title} asks for permission."


ALLOW_ASK = "Allow it once, refuse it, or skip it?"
ON_SCREEN_ALLOW = "Allowing it is on screen. "
REFUSE_ASK = "Refuse it, or skip it?"
ALLOWED_LINE = "Allowed once."
REFUSED_LINE = "Refused."
SKIPPED_LINE = "Okay, it's waiting in its chat."
BROADER_LINE = "Allow always stays on screen. " + ALLOW_ASK
NO_ALLOW_LINE = "That one can only be refused or skipped here."
NO_REFUSE_LINE = "That one can only be allowed or skipped here."
#: No verdict from the judge (#2341 O2, #1715 P2): nothing is decided; the prompt is asked again.
NOT_CAUGHT_LINE = "Sorry, I didn't catch that."
ANSWERED_LINE = "That one was answered or changed meanwhile. Check its chat."


def waiting_line(title: str) -> str:
    return f"{title} is waiting on this first."


def decision_unsure_line(title: str) -> str:
    return f"I can't tell whether that answer reached {title}; check its chat."


def decision_refused_line(title: str) -> str:
    return f"{title} didn't take that answer. Check its chat."


#: The most of a request's own words (its command) read back.
REQUEST_SPOKEN_MAX = 160


CALL_BACK_LINE = "I'll call you back when this is done."
NOTHING_RUNNING_LINE = "Nothing's running right now, so there's nothing to call back about."


def put_through_line(title: str) -> str:
    return f"Putting you through to {title}."


def transfer_failed_line(title: str) -> str:
    return f"Couldn't put you through to {title}. You're still with HQ."


#: A tool call's kind (#2341 §4), from its name, and the FIXED line said for it.
PROGRESS_LINES = {
    "read": "Reading files.",
    "edit": "Making changes.",
    "run": "Running a command.",
    "search": "Searching.",
    "web": "Checking the web.",
    "subagent": "Handing part of it to a helper.",
    "other": "Working on it.",
}
#: The call screen's working band for a session turn that has run no tool yet (review 9031 P2):
#: Stop is there from the moment the turn is followed, not from its first tool call.
WORKING_STEP = PROGRESS_LINES["other"]
_TOOL_KINDS = (
    ("subagent", ("task", "agent", "subagent", "spawn")),
    ("web", ("web", "fetch", "browse", "url", "http")),
    ("search", ("grep", "glob", "search", "find", "ls", "list")),
    ("edit", ("edit", "write", "patch", "replace", "create", "notebook", "apply")),
    ("run", ("bash", "sh", "exec", "execute", "run", "command", "terminal")),
    ("read", ("read", "view", "cat", "open", "file")),
)
_NAME_WORDS = re.compile(r"[a-z]+")


def tool_kind(name: object) -> str:
    """The kind of a tool call by its name, whatever client named it ("Bash", "execute",
    "read_file", "WebFetch"): never an engine's name, only words a tool's name is made of."""
    raw = str(name or "")
    words = _NAME_WORDS.findall(re.sub(r"([a-z])([A-Z])", r"\1 \2", raw).lower())
    for kind, stems in _TOOL_KINDS:
        if any(w.startswith(stem) for w in words for stem in stems):
            return kind
    return "other"


# -- the reply as words to say ------------------------------------------------------------------

_FENCE = re.compile(r"```.*?(?:```|\Z)", re.S)
_TABLE = re.compile(r"(?:^[ \t]*\|.*\|[ \t]*(?:\n|\Z))+", re.M)
_SENTENCE_END = re.compile(r"[.!?](?=\s|\Z)")


def last_message(turn: dict) -> str:
    """The reply's last message (#2341 §3): a long turn's earlier messages are its working notes;
    the last one is the answer. The whole reply when the client marks no message starts."""
    reply = turn.get("reply")
    if not isinstance(reply, str):
        return ""
    breaks = [
        b for b in turn.get("reply_breaks") or () if isinstance(b, int) and 0 <= b < len(reply)
    ]
    return reply[max(breaks) :] if breaks else reply


def speakable_reply(text: str) -> str:
    """A session's reply as the words to say (#2341 §3): fenced code and tables become ONE FIXED
    line each where they were, the rest goes through `voice_text.speakable` (markdown removed,
    links not read out), and past `SESSION_SPOKEN_MAX` it is cut at a sentence end and says the
    FIXED `REST_LINE`. Never words the reply did not hold, besides those fixed lines."""
    out = _FENCE.sub(f"\n{CODE_LINE}\n", text or "")
    out = _TABLE.sub(f"\n{TABLE_LINE}\n", out)
    # One fixed line for a run of them ("code, code" reads as one block in the chat).
    for line in (CODE_LINE, TABLE_LINE):
        out = re.sub(rf"(?:{re.escape(line)}\s*){{2,}}", f"{line} ", out)
    out = speakable(out)
    if len(out) > SESSION_SPOKEN_MAX:
        cut = out[:SESSION_SPOKEN_MAX]
        ends = [m.end() for m in _SENTENCE_END.finditer(cut)]
        end = ends[-1] if ends and ends[-1] > SESSION_SPOKEN_MAX // 4 else len(cut)
        out = f"{cut[:end].rstrip()} {REST_LINE}"
    return out.strip()


def spoken_title(raw: object) -> str:
    """A session's title as the call says it: plain words, bounded, never empty."""
    words = speakable(str(raw or ""))[:TITLE_SPOKEN_MAX].strip(" .,;:")
    return words or "the session"


# -- phrases ------------------------------------------------------------------------------------

_HQ_WORDS = re.compile(r"\b(?:h\s*q|headquarters|hauptquartier)\b")
_BACK_WORDS = frozenset({"back", "return", "zurück", "zurueck", "switch"})
_TAIL_WORDS = frozenset({"please", "bitte", "now", "jetzt", "thanks", "danke"})
BACK_MAX_WORDS = 8


def is_back_to_hq(said: str) -> bool:
    """Nothing but "back to HQ" (#2341 §1): a short utterance that ENDS on HQ and asks to go back
    ("back to HQ", "put me back to HQ please", "zurück zu HQ"), or "HQ" alone. "Tell HQ about it"
    is not: words for the session go to the session."""
    norm = _HQ_WORDS.sub(" hq ", (said or "").lower())
    words = re.findall(r"[^\W\d_]+", norm)
    while words and words[-1] in _TAIL_WORDS:
        words.pop()
    if not words or len(words) > BACK_MAX_WORDS or words[-1] != "hq":
        return False
    return len(words) == 1 or any(w in _BACK_WORDS for w in words)


_CALL_BACK = re.compile(
    r"\b(?:call|ring|phone) me (?:back|when)\b|\bruf(?:e)? mich (?:zurück|zurueck|an)\b"
)
CALL_BACK_MAX_WORDS = 12


def is_call_me_back(said: str) -> bool:
    """ "Call me back when you're done" (#2341 §4): a short utterance asking for a call back
    ("call me back", "ring me when it's done", "ruf mich zurück"). Longer words are a turn."""
    low = (said or "").lower()
    return len(low.split()) <= CALL_BACK_MAX_WORDS and bool(_CALL_BACK.search(low))


# -- the session's voice ------------------------------------------------------------------------


def voice_pool(block: dict) -> list[str]:
    """The voices a session may answer in: the TTS server's listed voices, else the configured
    group voices (#2341 §3)."""
    listed = [v for v in block.get("tts_voices") or () if isinstance(v, str) and v]
    if listed:
        return list(dict.fromkeys(listed))
    return list(dict.fromkeys(v for v in (block.get("voices") or {}).values() if v))


def session_voice(block: dict, key: str, hq_voice: str) -> tuple[str, bool]:
    """``(voice, shared)``: the voice session `key` answers in, never the HQ contact's on the same
    call. Its kept pick if that is still in the pool, else a stable hash of the key over the pool.
    ``shared``: the pool has no other voice, so the session speaks in HQ's (the screen says so)."""
    pool = [v for v in voice_pool(block) if v != hq_voice]
    if not pool:
        return hq_voice, True
    saved = (block.get("session_voices") or {}).get(key)
    if saved in pool:
        return saved, False
    i = int.from_bytes(hashlib.sha256(key.encode()).digest()[:8], "big") % len(pool)
    return pool[i], False


# -- admission ----------------------------------------------------------------------------------


class Unavailable(Exception):
    """A session that can't take calls (#2341 §6b): `line` is the FIXED line to say or show."""

    def __init__(self, line: str, why: str):
        super().__init__(why)
        self.line = line
        self.why = why


@dataclass(eq=False)
class SessionLeg:
    """One API session as the call's party. Compared by identity: a line or a follower of a leg
    that is no longer the call's is never spoken (#2341 §1b)."""

    key: str
    title: str
    engine: str
    project: str
    voice: str
    voice_shared: bool = False
    bypass: bool = False
    #: The voices the call screen offers for this session (the pool, never HQ's on this call).
    voices: tuple = ()
    #: The call instruction went with a turn of this leg already (#2341 S3): later turns carry
    #: only the marker.
    instructed: bool = False
    #: Turns submitted on this leg that have not settled yet, newest last.
    running: list = field(default_factory=list)
    #: Submissions in the order they were heard: one at a time.
    sending: asyncio.Lock = field(default_factory=asyncio.Lock)
    progress_at: float = 0.0
    #: Submissions accepted as the RUNNING turn, and Stops asked for, so far (#2464): a thinking
    #: cue's timer is bound to the one it started with (`_cue`). They only grow.
    accepted: int = 0
    stops: int = 0
    #: "… That's queued next." was said for the turn running now (#2464): once per running turn.
    queue_told: bool = False
    #: Pending requests (permission, question) already told about.
    told: set = field(default_factory=set)
    #: The permission prompt the Commander can answer by voice now (#2341 §6): ``{"req", "card",
    #: "since"}``. One at a time; allow-always is never on it.
    decision: dict | None = None
    #: A reply to `decision` being judged, and the words heard after it (#2341 O2): each waits for
    #: the one before, so words are handled in the order heard. `held` counts them.
    hearing: asyncio.Lock = field(default_factory=asyncio.Lock)
    held: int = 0
    #: A session a peer shares (#2518 P4, `voice_peer.RemoteRef`): read and written through this
    #: instance's federation routes, never a local session's. None for a local session.
    remote: voice_peer.RemoteRef | None = None

    def public(self) -> dict:
        return {
            "key": self.key,
            "title": self.title,
            "engine": self.engine,
            "project": self.project,
            "voice": self.voice,
            "voice_shared": self.voice_shared,
            "bypass": self.bypass,
            "voices": list(self.voices),
            # The call screen offers no Back to HQ and no Stop on it (`voice_peer`).
            "remote": self.remote is not None,
        }


def _body(resp: asgi_call.Response) -> dict:
    return resp.body if isinstance(resp.body, dict) else {}


async def resolve(
    app, operator, key: object, block: dict, hq_voice: str, *, remote_ok: bool = False
) -> SessionLeg:
    """The leg for session `key`, or `Unavailable` with the FIXED line (#2341 §1, §6b). Read as
    the operator, through the routes the pane reads (`GET /api/sessions/{key}` and the structured
    snapshot), so the scope rules are the pane's own. A session a peer shares (#2518 P4) is a
    party only of a call placed straight to it (``remote_ok``, the call route): never one HQ puts
    the Commander through to."""
    nobody = unavailable_line("That session")
    if not isinstance(key, str) or len(key) > 200:
        raise Unavailable(nobody, "unknown")
    if voice_peer.is_remote(key):
        if not remote_ok:
            raise Unavailable(nobody, "remote")
        return await voice_peer.resolve(app, operator, key, block, hq_voice)
    try:
        prov, native = engines.parse_key(key)
    except Exception:  # noqa: BLE001 — an unknown engine or a malformed id is no session
        raise Unavailable(nobody, "unknown") from None
    key = f"{prov.engine_id}:{native}"
    desc = await asyncio.to_thread(structured_runtime.describe, prov.engine_id, check_ready=False)
    if "submit" not in desc.operations:
        raise Unavailable(nobody, "not_structured")  # a terminal session (#1613 D17)
    if not engines.registry.admits(prov):
        raise Unavailable(nobody, "retired")
    row = await asgi_call.call(app, operator, "GET", f"/api/sessions/{key}", None)
    if row.status != 200 or not isinstance(row.body, dict):
        raise Unavailable(nobody, "removed")
    title = spoken_title(row.body.get("title"))
    if row.body.get("archived"):
        raise Unavailable(unavailable_line(title), "archived")
    snap = await asgi_call.call(app, operator, "GET", f"/api/structured/sessions/{key}", None)
    s = _body(snap)
    if (
        snap.status != 200
        or s.get("read_only")
        or s.get("start_discarded")
        or s.get("start_expired")
    ):
        raise Unavailable(unavailable_line(title), "unavailable")
    voice, shared = session_voice(block, key, hq_voice)
    if not shared and (block.get("session_voices") or {}).get(key) != voice:
        # Kept from the first call on (#2341 §3), so the pool growing never changes how it sounds.
        with contextlib.suppress(Exception):
            await asyncio.to_thread(hq_calls_settings.set_session_voice, key, voice)
    project = row.body.get("project") if isinstance(row.body.get("project"), dict) else {}
    offered = tuple(v for v in voice_pool(block) if v != hq_voice)[:VOICES_OFFERED]
    return SessionLeg(
        key=key,
        title=title,
        engine=str(prov.manifest.display.name or "")[:40],
        project=str(project.get("name") or "")[:80],
        voice=voice,
        voice_shared=shared,
        bypass=bool(s.get("bypass")),
        voices=offered,
    )


async def set_voice(call, voice: object) -> None:
    """The call screen's voice pick for the session on the line (#2341 §3): one of the voices it
    was offered (never HQ's), kept for the session's next calls too."""
    leg = call.leg
    if leg is None or not isinstance(voice, str) or voice not in leg.voices:
        return
    leg.voice, leg.voice_shared = voice, False
    if leg.remote is None:  # a remote key is no local session: its pick lasts this call
        with contextlib.suppress(Exception):
            await asyncio.to_thread(hq_calls_settings.set_session_voice, leg.key, voice)
    if call.leg is leg:
        # The SAME party, re-described (review 9091): ``update`` tells the screen this is no party
        # switch, so its working band, Stop and challenge stay.
        msg = {"t": "party", "party": leg.public(), "hq": hq_available(), "update": True}
        await call.client(msg)


def hq_available() -> bool:
    """Put-through and Back to HQ need HQ's AI endpoint (#2341 §6b); a direct call does not."""
    return bool(prefs.public_ai_review().get("configured"))


async def attach(call, leg: SessionLeg) -> None:
    """The leg became the call's party: follow the turn the session is ALREADY working on (or
    waiting on a permission for), so its progress, its prompt and Stop work without a new
    message. At most one follower per turn. A peer's shared session (#2518 P4) is watched for
    its share instead: a reply is spoken only for a turn the call itself sent."""
    if leg.remote is not None:
        call._side(voice_peer.watch(call, leg))
        return
    snap = await _read(call, leg)
    active = (snap or {}).get("active_turn")
    if not _here(call, leg) or not isinstance(active, str) or active in leg.running:
        return
    leg.running.append(active)
    await call.set_state("thinking")
    call._side(follow(call, leg, active))


async def back_to_hq(call) -> None:
    """ "Back to HQ", spoken or tapped (#2341 §1): the same HQ conversation picks up. Without HQ's
    endpoint the session says so and the call stays with it."""
    leg = call.leg
    if leg is None or call.state == "ended":
        return
    if leg.remote is not None:  # a call straight to a peer's share has no HQ on it (#2518 P4)
        await call.say(voice_peer.NO_HQ_LINE, kind="status", leg=leg)
        return
    if not hq_available():
        await call.say(NO_HQ_LINE, kind="status", leg=leg)
        return
    await call.switch_party(None)


# -- the leg's turns ----------------------------------------------------------------------------


def turn_text(words: str, *, first: bool) -> str:
    """What the session receives for heard `words` (#2341 S3): the visible `CALL_MARK`, on the
    leg's first turn with the registered `session_call` instruction, then the words as heard."""
    if first:
        return f"{CALL_MARK} {prompts.effective('session_call')}\n\n{words}"
    return f"{CALL_MARK} {words}"


def _here(call, leg: SessionLeg) -> bool:
    return call.leg is leg and call.state != "ended"


async def on_utterance(call, text: str) -> None:
    """Words heard on a session leg, after every fence of the call (no-speech, language, echo).
    "Back to HQ" goes back; an answer to the permission read back decides it (`_answer`); "stop"
    while the session works stops its turn; anything else is the session's next turn. What the
    call looked like when the words were heard is taken HERE, before anything awaits: a verdict on
    them acts only while it still holds (`_fresh`). Words heard while an earlier reply is judged
    wait for that judgement, so they are handled in the order heard — except the call's own
    commands ("Back to HQ", "stop", "call me back"), which act at once: their start already made
    every reply before them stale (review 9130)."""
    leg = call.leg
    if leg is None:
        return
    heard = {
        "starts": call.user_starts,
        "typed": call.typed_turns,
        "mutes": call.mutes,
        "english": call._confirmation_language_ok(),
        # The prompt these words were heard against: a queued reply is bound to it (review 9133).
        "dec": leg.decision,
    }
    await call.caption_you(text)
    if leg.held and not (is_back_to_hq(text) or _is_command(call, leg, text)):
        leg.held += 1
        call._side(_after_judging(call, leg, text, heard))
        return
    await _hear(call, leg, text, heard)


async def _after_judging(call, leg: SessionLeg, text: str, heard: dict) -> None:
    """Words that waited behind a judgement. Heard while a prompt was open, they are bound to it:
    once that prompt is gone (answered, skipped, or cleared by "stop"), they were said to
    something that no longer exists, and are dropped, never sent as a turn (review 9133). Words
    heard with no prompt open are handled as any words."""
    try:
        async with leg.hearing:
            bound = heard["dec"]
            if _here(call, leg) and (bound is None or leg.decision is bound):
                await _hear(call, leg, text, heard, queued=True)
    finally:
        leg.held -= 1


async def _hear(call, leg: SessionLeg, text: str, heard: dict, *, queued: bool = False) -> None:
    if is_back_to_hq(text):
        await back_to_hq(call)
        return
    dec = leg.decision
    if dec is not None and not dec["armed"]:
        verdict, _ = classify_decision(text, dec["card"])
        if verdict != "other":
            # An answer to a read-back that has not played yet answers nothing: read it again.
            on_interrupt(call)
            return
    elif dec is not None and heard["starts"] > dec["since"]:
        if await _answer(call, leg, dec, text, heard, queued=queued):
            return
    await _as_words(call, leg, text)


def _is_command(call, leg: SessionLeg, text: str) -> bool:
    """ "Call me back", or "stop" while the session works: the call's own commands, never an
    answer to a prompt and never judged."""
    langs = call.listen_languages
    return is_call_me_back(text) or bool(
        leg.running and (is_stop_phrase(text, langs) or is_stop_all_phrase(text, langs))
    )


async def _as_words(call, leg: SessionLeg, text: str) -> None:
    """Words that answer no prompt: call me back, stop, or the session's next turn. The operation
    id is minted HERE, before anything awaits."""
    if is_call_me_back(text):
        await call_me_back(call, leg)
        return
    if _is_command(call, leg, text):  # "stop" while the session works
        stop_turn(call)
        return
    if leg.running and is_acknowledgement(text, call.listen_languages):
        # "Okay", "thanks" while the session works (#2464) is no turn: it would queue, be
        # announced, and be answered once the work is done. Captioned as heard, nothing sent.
        # With nothing running the same words go to the session: they may answer its question.
        log.info("voice call %s: an acknowledgement while the session works, not sent", call.id)
        return
    op = str(uuid.uuid4())
    call._side(submit(call, leg, text, op))


def _fresh(call, leg: SessionLeg, dec: dict, heard: dict) -> bool:
    """The freshness fence on a verdict (#2341 O2, as `Call._judge_still_holds` for HQ's cards):
    the SAME prompt still armed on the call's party, the call live and unmuted, and no word begun,
    typed or muted since the reply was heard. The reply's own start is in `heard` already."""
    return (
        _here(call, leg)
        and leg.decision is dec
        and dec["armed"]
        and not call.muted
        and call.user_starts == heard["starts"]
        and call.typed_turns == heard["typed"]
        and call.mutes == heard["mutes"]
    )


async def _answer(
    call, leg: SessionLeg, dec: dict, text: str, heard: dict, *, queued: bool = False
) -> bool:
    """Words begun after the read-back played, as an answer to it (#2341 §6, O2). True when they
    answered it (or are being judged); False: they are the session's next turn.

    A broader grant ("always", "immer", "nicht mehr fragen") is refused FIRST, in any language,
    before the grammar and the judge: it is never allow-once (#1715 P2). Words known to be English
    go to the English grammar (`classify_decision`), the instant path; anything it doesn't decide
    — any wording, any language — goes to ONE judgement (`voice_judge.judge_decision`, #1715 P2's
    judge). Without HQ's endpoint there is no judge, and such words are the session's next turn.
    "Call me back" and "stop" are the call's commands, never judged."""
    if _is_command(call, leg, text):
        return await _verdict(call, leg, dec, "other", None, heard)
    if broader_grant(text):
        verdict, option = "broader", None
    elif heard["english"]:
        verdict, option = classify_decision(text, dec["card"])
    else:
        verdict, option = "other", None
    if verdict == "other" and hq_available():
        if queued:
            # Words that waited behind a judgement: if newer words began meanwhile they can no
            # longer act, so they cost no model call (review 9130).
            if _fresh(call, leg, dec, heard):
                await _judge(call, leg, dec, text, heard)
        else:
            leg.held += 1
            call._side(_judging(call, leg, dec, text, heard))
        return True
    return await _verdict(call, leg, dec, verdict, option, heard)


async def _verdict(
    call, leg: SessionLeg, dec: dict, verdict: str, option: dict | None, heard: dict
) -> bool:
    """Act on a verdict about the prompt `dec`, grammar's or the judge's. Only while `_fresh`: a
    stale verdict decides nothing, and the words heard after it say what the Commander means."""
    if verdict not in ("choose", "skip", "cancel", "broader", "no_allow", "no_refuse"):
        if leg.decision is dec:
            leg.decision = None  # other words: the prompt stays in its chat, the words are a turn
        return False
    if not _fresh(call, leg, dec, heard):
        return True
    if verdict == "choose" and isinstance(option, dict):
        leg.decision = None
        call._side(decide(call, leg, dec, option["decision"]))
    elif verdict in ("skip", "cancel"):
        leg.decision = None
        await call.say(SKIPPED_LINE, kind="status", leg=leg)
    else:
        # "Allow always" is never by voice (#2341 §6); the prompt stays armed.
        dec["since"] = call.user_starts
        line = {"broader": BROADER_LINE, "no_refuse": NO_REFUSE_LINE}.get(verdict, NO_ALLOW_LINE)
        await call.say(line, kind="status", leg=leg)
    return True


async def _judging(call, leg: SessionLeg, dec: dict, text: str, heard: dict) -> None:
    try:
        async with leg.hearing:
            await _judge(call, leg, dec, text, heard)
    finally:
        leg.held -= 1


async def _judge(call, leg: SessionLeg, dec: dict, text: str, heard: dict) -> None:
    """Ask #1715 P2's decision judge what `text` decides about the prompt `dec` (#2341 O2, the
    operator's approval in comment 141855 on #1715). It sees the prompt as frozen when read back
    (its card: whether allowing it once is offered) and the read-back itself, as data.

    ``allow_once`` is the request's single-use ``approve`` (none offered: `NO_ALLOW_LINE`),
    ``refuse`` its ``reject``; ``broader`` is refused and said back, and ``always`` is never on
    the card, so no verdict can reach it. ``skip`` / ``cancel`` leave it in its chat.

    Anything else asks back, and the prompt stays armed: ``other`` (a hedge, a negated or
    conditional yes, a question, a new request) is not sent as a turn, because the session's turn
    is waiting on this very prompt and a turn sent now could only queue behind it (on HQ's cards
    such words go to HQ instead, who is not waiting); no verdict (an error, a timeout, a
    malformed answer) decides nothing. `decide` re-checks the request's id, turn and digest
    either way."""
    card = dec["card"]
    got = await voice_judge.judge_decision(card, judge_readback(card), text)
    if got is None or got[0] == "other":
        if _fresh(call, leg, dec, heard):
            dec["since"] = call.user_starts
            ask = ALLOW_ASK if card.get("allow") else REFUSE_ASK
            lead = NOT_CAUGHT_LINE if got is None else waiting_line(leg.title)
            await call.say(f"{lead} {ask}", kind="status", leg=leg)
        return
    verdict, option = got[0], None
    if verdict == "allow_once":
        allow = card.get("allow")
        verdict, option = ("choose", allow) if isinstance(allow, dict) else ("no_allow", None)
    elif verdict == "refuse":
        deny = card.get("deny")
        verdict, option = ("choose", deny) if isinstance(deny, dict) else ("no_refuse", None)
    await _verdict(call, leg, dec, verdict, option, heard)


async def submit(call, leg: SessionLeg, words: str, op: str) -> None:
    """Send heard words as ONE turn with ONE operation id, in the order heard. Words whose leg is
    gone by now (a party change, the call ended) are dropped unsent: a switch and a submission
    never both act on them (#2341 §1b). Never resent: an uncertain outcome is said, no more."""
    if leg.remote is not None:
        await voice_peer.submit(call, leg, words, op)
        return
    async with leg.sending:
        if not _here(call, leg):
            return
        first = not leg.instructed
        body = {"operation_id": op, "text": turn_text(words, first=first)}
        path = f"/api/structured/sessions/{leg.key}/turns"
        await call.set_state("thinking")
        try:
            resp = await asgi_call.call(call.app, call.operator, "POST", path, body, commander=True)
        except Exception:  # noqa: BLE001 — a write that raised may still have landed
            log.warning(
                "voice call %s: a session turn's outcome is unknown", call.id, exc_info=True
            )
            await _settle_state(call, leg)
            await call.say(uncertain_line(leg.title), kind="error", leg=leg)
            return
        out = _body(resp)
        if resp.status >= 500 or (resp.truncated and resp.status < 400):
            await _settle_state(call, leg)
            await call.say(uncertain_line(leg.title), kind="error", leg=leg)
            return
        if resp.status >= 400:
            await _settle_state(call, leg)
            await call.say(refused_line(leg.title), kind="error", leg=leg)
            return
        if first:
            leg.instructed = True
        state = out.get("state")
        if out.get("handoff") == "uncertain" or state in (
            "uncertain",
            "interrupted",
            "unavailable",
        ):
            await _settle_state(call, leg)
            await call.say(uncertain_line(leg.title), kind="error", leg=leg)
            return
        leg.running.append(op)
        queued = state == "queued" or out.get("handoff") == "queued"
        if not queued:
            # THIS submission runs now: a queued id sits in `leg.running` too, so membership
            # there proves nothing. Taken before anything else awaits.
            leg.accepted += 1
            leg.queue_told = False
            call._side(_cue(call, leg, op, _cue_bound(call, leg)))
    if queued and not leg.queue_told:
        # Once per running turn (#2464): each further utterance queued behind it is captioned,
        # never announced again.
        leg.queue_told = True
        await call.say(queued_line(leg.title), kind="status", heard=False, leg=leg)
    call._side(follow(call, leg, op))


def _cue_bound(call, leg: SessionLeg) -> tuple:
    """What a thinking cue's timer is bound to (#2464): the submission it answers, everything the
    call has said so far, the Stops and mutes so far, and the leg's voice."""
    return (leg.accepted, call.says, leg.stops, call.mutes, leg.voice)


async def _cue(call, leg: SessionLeg, op: str, bound: tuple) -> None:
    """ONE thinking cue for the words the Commander just said to the session (#2339, #2464), in
    the session's voice: played from the worker's checked take, or not at all. Only for a
    submission accepted as the RUNNING turn; a queued turn gets none, neither now nor when it
    starts (a cue answers words just spoken). `CUE_AFTER_S` later it is said only if nothing
    moved: the same leg on a live, unmuted call; that turn still followed; no newer submission,
    no Stop, no mute and no other voice since; nothing said by the call since (a progress line,
    a reply, a read-back); nothing playing; the Commander not speaking. A session's turn is work
    by nature, so there is no lookup condition. A voice with no take ready yet (a session's first
    turn usually: its greeting is too short to be its reference) says nothing: the normal path."""
    await asyncio.sleep(voice_cues.CUE_AFTER_S)
    if (
        not _here(call, leg)
        or call.muted
        or op not in leg.running
        or bound != _cue_bound(call, leg)
        or call.user_speaking
        or call.hq_quiet_at > time.monotonic()
        or random.random() < voice_cues.CUE_SKIP  # noqa: S311 — variety, not security
    ):
        return
    text = call.pick_cue()
    if text is None:
        return
    call.last_cue = text
    await call.say(text, kind="progress", heard=False, cue=True, leg=leg)


#: A turn's states that end it (`structured_runtime._outcome`).
SETTLED = frozenset({"completed", "failed", "interrupted", "uncertain", "unavailable"})


async def _settle_state(call, leg: SessionLeg) -> None:
    if _here(call, leg) and not leg.running and call.state == "thinking":
        await call.set_state("listening")


async def _read(call, leg: SessionLeg) -> dict | None:
    path = leg.remote.snapshot if leg.remote else f"/api/structured/sessions/{leg.key}"
    resp = await asgi_call.call(call.app, call.operator, "GET", path, None)
    return resp.body if resp.status == 200 and isinstance(resp.body, dict) else None


async def _wait(call, leg: SessionLeg, cursor: object, since: float) -> None:
    """Until the session's journal moves past `cursor` (at most `EVENTS_WAIT_S`), and at least
    `FOLLOW_POLL_S` after the last read. A client with no event journal is simply polled."""
    if isinstance(cursor, int) and cursor >= 0:
        with contextlib.suppress(Exception):
            await asgi_call.call(
                call.app,
                call.operator,
                "GET",
                leg.remote.events if leg.remote else f"/api/structured/sessions/{leg.key}/events",
                None,
                query=f"after={cursor}&limit=1&wait={EVENTS_WAIT_S:g}",
            )
    left = FOLLOW_POLL_S - (time.monotonic() - since)
    if left > 0:
        await asyncio.sleep(left)


async def follow(call, leg: SessionLeg, turn_id: str) -> None:
    """Follow one submitted turn while its leg is the call's party: progress lines from its tool
    calls, a FIXED line for a decision it waits on, and its reply once it settles. Stops the moment
    the party changes or the call ends: a late reply is never spoken on another party."""
    begun = time.monotonic()
    seen: set = set()
    # This turn's own spoken-progress state (#2464): nothing of it carries into the next turn.
    spoken = {"line": None, "gap": SESSION_PROGRESS_GAP_S}
    try:
        await _work_started(call, leg)
        while _here(call, leg) and time.monotonic() - begun < FOLLOW_MAX_S:
            read_at = time.monotonic()
            try:
                snap = await _read(call, leg)
            except Exception:  # noqa: BLE001 — a failed read is retried, never fatal
                log.warning("voice call %s: a session read failed", call.id, exc_info=True)
                snap = None
            if not _here(call, leg):
                return
            if snap is not None:
                leg.bypass = bool(snap.get("bypass"))
                turn = next(
                    (t for t in snap.get("turns") or () if t.get("turn_id") == turn_id), None
                )
                await _decisions(call, leg, snap, turn_id)
                if turn is not None:
                    await _progress(call, leg, turn, seen, begun, spoken)
                    if turn.get("state") in SETTLED:
                        await _settled(call, leg, turn)
                        return
            await _wait(call, leg, (snap or {}).get("event_cursor"), read_at)
    finally:
        with contextlib.suppress(ValueError):
            leg.running.remove(turn_id)
        leg.queue_told = False  # the next running turn may announce its queue once again
        await _settle_state(call, leg)


#: The only payload fields a request approved by voice may carry: its command, and where it runs.
_SPOKEN_PAYLOAD = frozenset({"command", "cwd"})


def request_words(req: dict) -> str | None:
    """The request's WHOLE payload as words to read back (#2341 §6), or None when it can't be
    disclosed faithfully: anything but a command (a file edit, a patch), a payload with other
    fields, a command past `REQUEST_SPOKEN_MAX`, or one `speakable` would change (markup, a link).
    The directory it runs in is part of the payload, so it is read back too ("npm test, in
    /home/u/proj"): exactly as the payload carries it, or not at all (a directory that is not a
    string, is empty, carries spacing a read-back would lose, or that `speakable` would change
    leaves the request screen-only). Only a request read back in full may be allowed by voice: a
    digest proves which request, not that the Commander heard it."""
    payload = req.get("payload")
    if not isinstance(payload, dict) or not payload or set(payload) - _SPOKEN_PAYLOAD:
        return None
    raw = payload.get("command")
    if not isinstance(raw, str):
        return None
    words = " ".join(raw.split())
    if not words or speakable(words) != words:
        return None
    if "cwd" in payload:
        cwd = payload["cwd"]
        if not isinstance(cwd, str) or not cwd or " ".join(cwd.split()) != cwd:
            return None
        if not cwd.isprintable() or speakable(cwd) != cwd:
            return None
        words = f"{words}, in {cwd}"
    if len(words) > REQUEST_SPOKEN_MAX:
        return None
    return words


def judge_readback(card: dict) -> str:
    """What the decision judge is told was read back (#2341 O2): the read-back's FIXED words with
    no word of the request's or the session's in them. The judge decides whether a reply allows,
    refuses or skips; it needs the question asked, never the command (agent-written text that
    could speak to the judge) nor the session's title."""
    ask = ALLOW_ASK if card.get("allow") else ON_SCREEN_ALLOW + REFUSE_ASK
    return f"{asks_line('The session', '')} {ask}"


def decision_card(req: dict) -> dict | None:
    """A pending request as a permission a spoken answer decides (#2341 §6; the English grammar,
    else #1715 P2's judge, O2): allow it ONCE (``approve``) only when the request offers it AND
    its whole payload is read back (`request_words`), or refuse it (``reject``). Never
    ``always``. An agent's question, or a request with neither choice, is no voice decision: it
    is announced and answered in the chat. The judge is told only ``kind`` and whether ``allow``
    is on offer (`voice_judge.decision_item`)."""
    choices = req.get("choices") if isinstance(req.get("choices"), list) else []
    if req.get("kind") == native_questions.ASK_TOOL:
        return None
    disclosed = request_words(req) is not None
    allow = {"decision": "approve"} if "approve" in choices and disclosed else None
    deny = {"decision": "reject"} if "reject" in choices else None
    if allow is None and deny is None:
        return None
    return {"kind": "permission", "allow": allow, "deny": deny}


async def _decisions(call, leg: SessionLeg, snap: dict, turn_id: str) -> None:
    """A permission prompt or question the turn waits on, said ONCE per request in the session's
    voice (#2341 §6). A permission is read with its choices and answered by voice through the
    pane's own decision route; a question, a second prompt while one is open, or a request with
    no choice a voice may make stays in the chat."""
    for req in snap.get("pending_requests") or ():
        rid = req.get("request_id") if isinstance(req, dict) else None
        if not isinstance(rid, str) or req.get("turn_id") != turn_id or rid in leg.told:
            continue
        leg.told.add(rid)
        if leg.remote is not None:
            # A peer answers the owner's prompts in the chat, never by voice (#2518 P4).
            await call.say(voice_peer.decision_line(leg.title), kind="status", leg=leg)
            continue
        card = decision_card(req)
        if card is None or leg.decision is not None:
            await call.say(decision_line(leg.title), kind="status", leg=leg)
            continue
        words = request_words(req) if card["allow"] else None
        line = f"{asks_line(leg.title, words or '')} " + (
            ALLOW_ASK if card["allow"] else ON_SCREEN_ALLOW + REFUSE_ASK
        )
        # Armed only once THIS read-back has played out (`on_played`); talked over or flushed,
        # it is void and read again (`on_interrupt`).
        sid = uuid.uuid4().hex[:12]
        leg.decision = {"req": dict(req), "card": card, "say_id": sid, "armed": False,
                        "since": call.user_starts}  # fmt: skip
        if await call.say(line, kind="readback", sid=sid, leg=leg) is None:
            if leg.decision is not None and leg.decision["say_id"] == sid:
                leg.decision = None
                leg.told.discard(rid)


def on_played(call, say_id: object) -> None:
    """A say of the call played out: a permission read-back arms its spoken answer (#2341 §6).
    Only words BEGUN after this answer it."""
    leg = call.leg
    dec = leg.decision if leg is not None else None
    if dec is not None and not dec["armed"] and say_id == dec["say_id"]:
        dec["armed"], dec["since"] = True, call.user_starts


def on_interrupt(call) -> None:
    """Playback was cut (a barge-in): a permission read-back not yet played is void, and the
    follower reads it again. One already armed was heard and stays."""
    leg = call.leg
    dec = leg.decision if leg is not None else None
    if dec is not None and not dec["armed"]:
        leg.decision = None
        leg.told.discard(dec["req"].get("request_id"))


async def decide(call, leg: SessionLeg, dec: dict, decision: str) -> None:
    """Answer the prompt `dec` read back, through the pane's own decision route, bound to its
    session, turn, request id and payload digest. The binding is re-checked first: a request
    answered on screen meanwhile, or one whose bytes changed, refuses with a FIXED line; so do a
    logout and an archive (the route's own guards). One decision id; never resent."""
    req = dec["req"]
    snap = await _read(call, leg)
    live = next(
        (
            r
            for r in (snap or {}).get("pending_requests") or ()
            if r.get("request_id") == req.get("request_id")
            and r.get("turn_id") == req.get("turn_id")
            and r.get("payload_digest") == req.get("payload_digest")
        ),
        None,
    )
    if not _here(call, leg):
        return
    if live is None:
        await call.say(ANSWERED_LINE, kind="status", leg=leg)
        return
    body = {
        "decision_id": str(uuid.uuid4()),
        "turn_id": req["turn_id"],
        "request_id": req["request_id"],
        "decision": decision,
    }
    if isinstance(req.get("payload_digest"), str) and req["payload_digest"]:
        body["expected_digest"] = req["payload_digest"]
    path = f"/api/structured/sessions/{leg.key}/decisions"
    try:
        resp = await asgi_call.call(call.app, call.operator, "POST", path, body, commander=True)
    except Exception:  # noqa: BLE001 — a write that raised may still have landed
        log.warning(
            "voice call %s: a session decision's outcome is unknown", call.id, exc_info=True
        )
        await call.say(decision_unsure_line(leg.title), kind="error", leg=leg)
        return
    if resp.status >= 500 or (resp.truncated and resp.status < 400):
        await call.say(decision_unsure_line(leg.title), kind="error", leg=leg)
    elif resp.status >= 400:
        await call.say(decision_refused_line(leg.title), kind="error", leg=leg)
    else:
        await call.say(
            ALLOWED_LINE if decision == "approve" else REFUSED_LINE, kind="outcome", leg=leg
        )


async def _work_started(call, leg: SessionLeg) -> None:
    """Open the call screen's working band (and its Stop) for a turn being followed, before any
    tool event: a turn waiting on its first model reply, answering in prose only, or waiting on a
    permission can be stopped too (review 9031 P2). It stays until the turn settles
    (``leg_turn``). Carries no step count, so a band already open keeps its tally."""
    if _here(call, leg):
        await call.client({"t": "progress", "step": WORKING_STEP})


async def _progress(
    call, leg: SessionLeg, turn: dict, seen: set, begun: float, spoken: dict
) -> None:
    """At most one FIXED progress line per gap, for the newest tool call not seen yet; never
    over the Commander, nor over a line of the call's still playing. Never the line this turn
    said last ("Running a command." five times is a machine, #2464), and the gap doubles after
    each line said, from `SESSION_PROGRESS_GAP_S` up to `SESSION_PROGRESS_GAP_MAX_S`: a long
    turn gets quieter. `spoken` is this turn's own state. The call screen's working band shows
    every step either way."""
    fresh = [t for t in turn.get("tools") or () if isinstance(t, dict) and t.get("id") not in seen]
    for t in fresh:
        seen.add(t.get("id"))
    if not fresh:
        return
    line = PROGRESS_LINES[tool_kind(fresh[-1].get("name"))]
    await call.client({"t": "progress", "step": line, "steps": len(seen)})
    now = time.monotonic()
    if (
        now - begun < SESSION_FIRST_PROGRESS_S
        or now - leg.progress_at < spoken["gap"]
        or line == spoken["line"]
        or call.user_speaking
        or call.hq_quiet_at > now
    ):
        return
    leg.progress_at = now
    spoken["line"] = line
    spoken["gap"] = min(spoken["gap"] * 2, SESSION_PROGRESS_GAP_MAX_S)
    await call.say(line, kind="progress", heard=False, leg=leg)


async def _settled(call, leg: SessionLeg, turn: dict) -> None:
    state = turn.get("state")
    await call.client({"t": "leg_turn", "state": state})
    if any(t != turn.get("turn_id") for t in leg.running):
        await _work_started(call, leg)  # a queued turn still runs: its Stop stays on screen
    if state == "completed":
        words = speakable_reply(last_message(turn))
        await call.say(words or done_line(leg.title), kind="answer", leg=leg)
    elif state == "interrupted":
        await call.say(stopped_line(leg.title), kind="status", leg=leg)
    elif state == "uncertain":
        await call.say(uncertain_line(leg.title), kind="error", leg=leg)
    else:
        await call.say(failed_line(leg.title), kind="error", leg=leg)


async def call_me_back(call, leg: SessionLeg) -> None:
    """Record a one-shot callback for the turn running now (#2341 §4), say so, and hang up once
    that has played. The turn is the session's active one as its snapshot says, else this call's
    newest; with none, the call says there is nothing to call back about and stays up. A peer's
    shared session has no call-back (#2518 P4): the callback list is this instance's sessions."""
    if leg.remote is not None:
        await call.say(voice_peer.NO_CALL_BACK_LINE, kind="status", leg=leg)
        return
    snap = await _read(call, leg)
    active = (snap or {}).get("active_turn")
    turn = active if isinstance(active, str) else (leg.running[-1] if leg.running else None)
    if not _here(call, leg):
        return
    if turn is None:
        await call.say(NOTHING_RUNNING_LINE, kind="status", leg=leg)
        return
    try:
        await asyncio.to_thread(
            voice_callbacks.add,
            key=leg.key,
            turn_id=turn,
            title=leg.title,
            project=leg.project,
            engine=leg.key.partition(":")[0],
        )
    except Exception:  # noqa: BLE001 — not recorded: say so, keep the call
        log.warning("voice call %s: the callback was not recorded", call.id, exc_info=True)
        await call.say(failed_line("The call back"), kind="error", leg=leg)
        return
    await call.hang_up_after(CALL_BACK_LINE, "call_back", leg=leg)


# -- stop ---------------------------------------------------------------------------------------


def stop_turn(call) -> bool:
    """Stop on the call (#2341 §7), or "stop" said while the session works: the session's running
    turn, through the pane's own interrupt route. The call stays up; the turn's settlement says
    "stopped". False when nothing of this leg runs."""
    leg = call.leg
    if leg is None or not leg.running or call.state == "ended":
        return False
    if leg.remote is not None:
        # A peer has no interrupt (#2518 P4): the owner's turn is the owner's to stop.
        call._side(call.say(voice_peer.NO_STOP_LINE, kind="status", leg=leg))
        return True
    leg.stops += 1  # a cue timer started before this Stop says nothing (#2464)
    call._side(_interrupt(call, leg))
    return True


async def _interrupt(call, leg: SessionLeg) -> None:
    snap = await _read(call, leg)
    active = (snap or {}).get("active_turn")
    if not isinstance(active, str):
        return
    with contextlib.suppress(Exception):
        await asgi_call.call(
            call.app,
            call.operator,
            "POST",
            f"/api/structured/sessions/{leg.key}/interrupt",
            {"operation_id": str(uuid.uuid4()), "turn_id": active},
            commander=True,
        )
