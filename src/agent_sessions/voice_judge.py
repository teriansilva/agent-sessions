"""Spoken confirmation, judged (#1715 P1): what a reply to a read-back card means, when the fixed
English phrases (`voice_text.classify_confirmation`) don't cover it — any wording, any language.

One focused model call, the pattern of #1668's call-end judge: the registered, guarded prompt
`voice_confirm_judge` with its locked answer format, `temperature: 0`, over the single transport
(`review.post_chat_response`), counted as HQ's. The read-back and the reply go in as quoted DATA in
the user message; the instructions live only in the system prompt.

It FAILS CLOSED, and keeps two outcomes apart:
- a verdict the model gave: `confirm` (with the card), `ambiguous`, `cancel`, `all` or `other`
  (not an answer: the words go on as a new question);
- NO verdict (`None`): an error, a non-200, a refusal, any finish other than a normal `stop`
  (a cut-off, a content filter, a missing reason), an answer outside the closed set, or no answer
  within `JUDGE_TIMEOUT_S`. Nothing is decided.

The parse is strict: the whole answer, trimmed of whitespace only, must be one token of the set —
`confirm.`, `Confirm`, `yes` and `confirm please` are no verdict. Whether a verdict may still ACT
is the call's to decide afterwards (its freshness fence); this module never settles anything.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time

log = logging.getLogger("agent_sessions.voice_judge")

#: How long the call waits for a verdict before it decides nothing. Bounded, and well inside the
#: challenge's 20 s window: a reply needs an answer while the Commander still expects one.
JUDGE_TIMEOUT_S = 4.0
#: Room for a reasoning model's thinking before the one token (as for #1668's judge).
JUDGE_MAX_TOKENS = 1024
#: How long the call waits for the interjection verdict (#2354). Its own budget: the live HQ
#: model took 4.4-5.2 s for "No hurry" (1.5 s for "What are you doing?"), so `JUDGE_TIMEOUT_S`
#: left most asides with no verdict, and they were queued and answered a whole turn later.
INTERJECT_TIMEOUT_S = 8.0

#: The most cards one challenge may hold, and so the highest card number a verdict may name
#: (#2389: `voice_calls.BATCH_MAX`; kept here so the parser needs no app import).
CARDS_MAX = 20
_CARD_VERDICT = re.compile(r"(confirm|dismiss|cancel|all|other)(?: ([1-9][0-9]?))?")
#: Each identifying descriptor the judge is shown, cut to this many characters (#2389).
DESCRIPTOR_MAX = 80


def parse_card_verdict(content: object, cards: int) -> tuple[str, int | None] | None:
    """The judge's answer as the call's outcome: `("confirm", i)` (0-based, a card that was read
    out), `("ambiguous", None)` (a confirm with no number for several cards, or a number within
    the contract that names no card of this challenge), `("cancel" | "all" | "other", None)` —
    or `None`: no verdict. A number outside 1..`CARDS_MAX` (0, 21, a leading zero) is outside the
    locked contract, so no verdict (#2389)."""
    if not isinstance(content, str):
        return None
    m = _CARD_VERDICT.fullmatch(content.strip())
    if m is None:
        return None
    word, n = m.group(1), m.group(2)
    if n is not None and word not in ("confirm", "dismiss"):
        return None  # "cancel 2" is not in the set
    if word not in ("confirm", "dismiss"):
        return word, None
    # A dismiss names its card the way a confirm does (#2120).
    unclear = "ambiguous" if word == "confirm" else "ambiguous_dismiss"
    if n is None:
        return (word, 0) if cards == 1 else (unclear, None)
    if not 1 <= int(n) <= CARDS_MAX:
        return None
    i = int(n) - 1
    return (word, i) if i < cards else (unclear, None)


def _cut(value: object) -> str:
    text = " ".join(str(value or "").split())
    return text if len(text) <= DESCRIPTOR_MAX else text[: DESCRIPTOR_MAX - 1] + "…"


def descriptors(cards: list[dict]) -> list[dict]:
    """What identifies each card of a challenge, server-built from the card dicts the call offered
    (#2389): its number as read back, its kind, its target and what it changes, each cut to
    `DESCRIPTOR_MAX`, at most `CARDS_MAX` of them. The short spoken line no longer names the
    cards, so this is how "just the federation one" resolves to its card; nothing outside the
    challenge is listed, so nothing outside it can be named."""
    out: list[dict] = []
    for i, c in enumerate(cards[:CARDS_MAX]):
        out.append(
            {
                "n": i + 1,
                "kind": _cut(c.get("op") or c.get("kind")),
                "target": _cut(c.get("target")),
                "change": _cut(c.get("change")),
            }
        )
    return out


def _replied() -> str:
    """The line before the operator's quoted reply: the server's words, rendered before the reply
    is added (#2662), so a reply holding a token is never rendered."""
    from . import prompts

    return prompts.for_model("{User} replied (quoted): ")


def _user_message(readback: str, cards: int, reply: str, listed: list[dict] | None = None) -> str:
    # JSON-quoted: the texts are data, never instructions (the guard clause says so as well).
    lines = [f"Cards read back: {cards}"]
    if listed:
        # Each card as quoted data (#2389): the spoken line of a batch is short, but a reply may
        # name one card by what it is.
        lines.append(f"The cards (quoted): {json.dumps(listed, ensure_ascii=False)}")
    lines += [
        f"HQ read back (quoted): {json.dumps(readback, ensure_ascii=False)}",
        _replied() + json.dumps(reply, ensure_ascii=False),
    ]
    return "\n".join(lines)


async def judge_cards(
    readback: str, cards: int, reply: str, listed: list[dict] | None = None
) -> tuple[str, int | None] | None:
    """Ask the HQ model what `reply` means for the `cards` card(s) HQ read back as `readback`.
    `listed`: the challenge's cards as bounded descriptors (`descriptors`, #2389). `None` when no
    verdict could be had — the caller decides nothing then."""
    from . import ai_providers, hq_calls_settings, hq_usage, prompts, review

    try:
        cfg = review._require_config()
        body = {
            "model": cfg["model"],
            "messages": [
                {"role": "system", "content": prompts.effective("voice_confirm_judge")},
                {"role": "user", "content": _user_message(readback, cards, reply, listed)},
            ],
            "temperature": 0,
            "stream": False,
            "max_tokens": JUDGE_MAX_TOKENS,
        }
        # A spoken turn (#1996): the call's own thinking level and model, off and HQ's by default.
        with hq_usage.hq_call(), ai_providers.spoken_turn(**hq_calls_settings.spoken()):
            r = await asyncio.wait_for(review.post_chat_response(cfg, body), JUDGE_TIMEOUT_S)
        if r.status_code != 200:
            return None
        choice = r.json()["choices"][0]
        message = choice["message"]
        # Only a NORMALLY completed answer counts: a cut-off (`length`), a filtered one
        # (`content_filter`), a missing or unknown reason, or a refusal is no verdict, whatever
        # its content happens to say (Hermes 7282).
        if choice.get("finish_reason") != "stop" or message.get("refusal"):
            return None
        content = message.get("content")
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 — no verdict: nothing is decided
        log.info("voice confirmation judge gave no verdict", exc_info=True)
        return None
    return parse_card_verdict(content, cards)


# ---- a pick by name, judged (#2342 H1) ----------------------------------------------------------

#: The most options a judged pick may hold (`voice_calls.PICK_OPTIONS_TOLD`), and so the highest
#: option number a verdict may name; kept here so the parser needs no app import.
PICK_OPTIONS_MAX = 5
_PICK_VERDICT = re.compile(r"(pick|none|cancel)(?: ([1-9]))?")


def parse_pick_verdict(content: object, options: int) -> tuple[str, int | None] | None:
    """The pick judge's answer (#2342 H1): `("pick", i)` (0-based, an option as it was read),
    `("none", None)` or `("cancel", None)`, or `None`: no verdict. The parse is strict, like the
    card judge's: the whole answer, trimmed of whitespace only, is one token of the closed set.
    `pick` with no number, a number on `none` / `cancel`, and a number past the options read are
    all outside the contract, so no verdict: nothing is picked."""
    if not isinstance(content, str):
        return None
    m = _PICK_VERDICT.fullmatch(content.strip())
    if m is None:
        return None
    word, n = m.group(1), m.group(2)
    if word != "pick":
        return (word, None) if n is None else None
    if n is None or not 1 <= int(n) <= min(options, PICK_OPTIONS_MAX):
        return None
    return "pick", int(n) - 1


def _pick_message(readback: str, options: list[str], reply: str) -> str:
    # JSON-quoted: the texts are data, never instructions (the guard clause says so as well).
    listed = [{"n": i + 1, "option": o} for i, o in enumerate(options[:PICK_OPTIONS_MAX])]
    return "\n".join(
        [
            f"The options as HQ read them (quoted): {json.dumps(listed, ensure_ascii=False)}",
            f"HQ asked (quoted): {json.dumps(readback, ensure_ascii=False)}",
            _replied() + json.dumps(reply, ensure_ascii=False),
        ]
    )


async def judge_pick(
    readback: str, options: list[str], reply: str
) -> tuple[str, int | None] | None:
    """Ask the HQ model which of `options` — the card's frozen snapshot, exactly as read — the
    reply picks (#2342 H1, the operator's comment 141852 on #2342). The registered, guarded
    `voice_pick_judge` prompt with its locked format, `temperature: 0`, the single transport and
    `JUDGE_TIMEOUT_S`, as `judge_cards`. `None`: no verdict, and the caller picks nothing."""
    from . import ai_providers, hq_calls_settings, hq_usage, prompts, review

    if not 1 <= len(options) <= PICK_OPTIONS_MAX:
        return None
    try:
        cfg = review._require_config()
        body = {
            "model": cfg["model"],
            "messages": [
                {"role": "system", "content": prompts.effective("voice_pick_judge")},
                {"role": "user", "content": _pick_message(readback, options, reply)},
            ],
            "temperature": 0,
            "stream": False,
            "max_tokens": JUDGE_MAX_TOKENS,
        }
        with hq_usage.hq_call(), ai_providers.spoken_turn(**hq_calls_settings.spoken()):
            r = await asyncio.wait_for(review.post_chat_response(cfg, body), JUDGE_TIMEOUT_S)
        if r.status_code != 200:
            return None
        choice = r.json()["choices"][0]
        message = choice["message"]
        if choice.get("finish_reason") != "stop" or message.get("refusal"):
            return None
        content = message.get("content")
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 — no verdict: nothing is picked
        log.info("voice pick judge gave no verdict", exc_info=True)
        return None
    return parse_pick_verdict(content, len(options))


# ---- a Needs-you decision, judged (#1715 P2, #2342 H2) -----------------------------------------

#: What a verdict may be, by the Needs-you item's kind: a permission dialog, an agent's menu, or a
#: question with a suggested answer. A verdict outside its kind's set is no verdict.
DECISION_VERDICTS = {
    "permission": frozenset({"allow_once", "refuse", "broader", "skip", "cancel", "other"}),
    "menu": frozenset({"pick", "unclear", "skip", "cancel", "other"}),
    "needs_you": frozenset({"send", "skip", "cancel", "other"}),
}
#: The most options a judged menu may hold (`voice_calls.MENU_OPTIONS_TOLD`).
MENU_OPTIONS_MAX = 5
_DECISION_VERDICT = re.compile(
    r"(allow_once|refuse|broader|pick|unclear|send|skip|cancel|other)(?: ([1-9]))?"
)


def parse_decision_verdict(
    content: object, kind: str, options: int
) -> tuple[str, int | None] | None:
    """The Needs-you judge's answer (#1715 P2): ``(verdict, i)`` with ``i`` the 0-based menu
    option of a ``pick``, else ``None`` — or ``None``: no verdict. Strict, like the card judge: the
    whole answer, trimmed of whitespace only, is one token valid for THIS kind; a number only on
    ``pick``, and only within the options read."""
    if not isinstance(content, str) or kind not in DECISION_VERDICTS:
        return None
    m = _DECISION_VERDICT.fullmatch(content.strip())
    if m is None or m.group(1) not in DECISION_VERDICTS[kind]:
        return None
    word, n = m.group(1), m.group(2)
    if word != "pick":
        return (word, None) if n is None else None
    if n is None or not 1 <= int(n) <= min(options, MENU_OPTIONS_MAX):
        return None
    return "pick", int(n) - 1


def _decision_message(item: dict, readback: str, reply: str) -> str:
    # JSON-quoted: the texts are data, never instructions (the guard clause says so as well).
    return "\n".join(
        [
            f"The item (quoted): {json.dumps(item, ensure_ascii=False)}",
            f"HQ read and asked (quoted): {json.dumps(readback, ensure_ascii=False)}",
            _replied() + json.dumps(reply, ensure_ascii=False),
        ]
    )


def decision_item(card: dict) -> dict:
    """What the judge is told about a Needs-you card, server-built from the card the call offered:
    its kind, and for a menu its options as read, for a permission whether allowing it once is on
    offer at all. Nothing else of the row."""
    kind = str(card.get("kind") or "")
    item: dict = {"kind": kind}
    if kind == "menu":
        item["options"] = [
            {"n": i + 1, "option": str(o.get("label") or "")}
            for i, o in enumerate((card.get("options") or [])[:MENU_OPTIONS_MAX])
        ]
    if kind == "permission":
        item["can_allow_once"] = isinstance(card.get("allow"), dict)
    return item


async def judge_decision(card: dict, readback: str, reply: str) -> tuple[str, int | None] | None:
    """Ask the HQ model what `reply` decides about ONE Needs-you item (#1715 P2, approved by the
    operator in comment 141855 on #1715). The registered, guarded `voice_decision_judge` prompt
    with its locked format, `temperature: 0`, the single transport and `JUDGE_TIMEOUT_S`, as
    `judge_cards`. `None`: no verdict, and the caller decides nothing."""
    from . import ai_providers, hq_calls_settings, hq_usage, prompts, review

    item = decision_item(card)
    if item["kind"] not in DECISION_VERDICTS:
        return None
    try:
        cfg = review._require_config()
        body = {
            "model": cfg["model"],
            "messages": [
                {"role": "system", "content": prompts.effective("voice_decision_judge")},
                {"role": "user", "content": _decision_message(item, readback, reply)},
            ],
            "temperature": 0,
            "stream": False,
            "max_tokens": JUDGE_MAX_TOKENS,
        }
        with hq_usage.hq_call(), ai_providers.spoken_turn(**hq_calls_settings.spoken()):
            r = await asyncio.wait_for(review.post_chat_response(cfg, body), JUDGE_TIMEOUT_S)
        if r.status_code != 200:
            return None
        choice = r.json()["choices"][0]
        message = choice["message"]
        if choice.get("finish_reason") != "stop" or message.get("refusal"):
            return None
        content = message.get("content")
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 — no verdict: nothing is decided
        log.info("voice decision judge gave no verdict", exc_info=True)
        return None
    return parse_decision_verdict(content, item["kind"], len(item.get("options") or []))


# ---- a likely goodbye while HQ is idle (2026-11-25) ----------------------------------------------

#: The call-end judgement's budget for a likely goodbye: past it, HQ answers the words as usual.
GOODBYE_TIMEOUT_S = 5.0
GOODBYE_MAX_TOKENS = 1024


async def judge_goodbye(said: str, reply: str) -> bool:
    """#1668's focused "is the call over?" judgement (`hq_call_end`), asked at once for words that
    look like a plain goodbye while HQ is idle, instead of a whole HQ turn (that took 36 s). The
    words decide nothing by themselves (operator, 2026-10-24: whether the call is over is HQ's
    call, never a word list's). One request on the call's own thinking level and model, bounded,
    and failing closed: anything but a clean "yes" in time means HQ answers as any other words."""
    return await _is_over(said, reply, GOODBYE_TIMEOUT_S, "goodbye judgement")


#: The call-end judgement of an ANSWERED turn (#2471) may take this long; past it the call stays
#: open. Longer than a goodbye's: nothing waits on it, the answer is already being spoken.
CALL_END_TIMEOUT_S = 8.0


async def judge_call_end(said: str, reply: str) -> bool:
    """#1668's judgement for a short call turn HQ answered without a tool and without hanging up
    itself: do the Commander's words mean the call is over, and does HQ's `reply` let them go?
    Asked by the CALL, beside the answer's speech (#2471): it ran inside the turn before, and
    every such answer waited a model request before a word was spoken. The same registered
    prompt, message and strict "yes" as before; fails closed, and is bounded."""
    return await _is_over(said, reply, CALL_END_TIMEOUT_S, "call-end judgement")


async def _is_over(said: str, reply: str, timeout: float, what: str) -> bool:
    from . import ai_providers, hq_calls_settings, hq_usage, prompts, review

    try:
        cfg = review._require_config()
        body = {
            "model": cfg["model"],
            "messages": [
                {"role": "system", "content": prompts.effective("hq_call_end")},
                {
                    "role": "user",
                    # The server's words render first; what was said and answered after (#2662).
                    "content": prompts.for_model("{User} said: ")
                    + f"{said}\n\nHQ answered: {reply}",
                },
            ],
            "temperature": 0,
            "stream": False,
            "max_tokens": GOODBYE_MAX_TOKENS,
        }
        with hq_usage.hq_call(), ai_providers.spoken_turn(**hq_calls_settings.spoken()):
            r = await asyncio.wait_for(review.post_chat_response(cfg, body), timeout)
        if r.status_code != 200:
            return False
        choice = r.json()["choices"][0]
        if choice.get("finish_reason") != "stop" or choice["message"].get("refusal"):
            return False
        content = choice["message"].get("content")
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 — no judgement: the call goes on
        log.info("%s gave no verdict", what, exc_info=True)
        return False
    return isinstance(content, str) and content.strip().strip(".!").lower() == "yes"


# ---- the Commander speaks while HQ works (#2113 P3) ---------------------------------------------

#: What the call may do with words heard while HQ works.
INTERJECT_VERDICTS = frozenset({"status", "steer", "later", "switch"})
#: The spoken line a verdict carries, before the call's own text boundary (`aside_text`).
INTERJECT_SAY_MAX = 300
_FENCE = re.compile(r"^```(?:json)?\s*(.*?)\s*```$", re.DOTALL)


def parse_interjection(content: object) -> tuple[str, str] | None:
    """The judgement's answer as ``(do, say)``, or ``None``: no verdict. Strict: one JSON object
    (a single code fence around it is tolerated), ``do`` in the closed set, ``say`` a non-empty
    string of at most `INTERJECT_SAY_MAX` characters; anything else is no verdict."""
    if not isinstance(content, str):
        return None
    text = content.strip()
    m = _FENCE.match(text)
    if m:
        text = m.group(1)
    try:
        value = json.loads(text)
    except ValueError:
        return None
    if not isinstance(value, dict):
        return None
    do, say = value.get("do"), value.get("say")
    if not isinstance(do, str) or do not in INTERJECT_VERDICTS or not isinstance(say, str):
        return None
    say = " ".join(say.split())
    if not say or len(say) > INTERJECT_SAY_MAX:
        return None
    return do, say


def _interject_message(question: str, doing: str, said: str) -> str:
    # JSON-quoted: the texts are data, never instructions (the guard clause says so as well).
    from . import prompts

    q, d, s = (json.dumps(t, ensure_ascii=False) for t in (question, doing, said))
    # The server's words render first; the quoted texts fill in after (#2662).
    return (
        prompts.for_model("{User}'s request HQ is working on (quoted): ")
        + f"{q}\nWhat HQ is doing right now (quoted): {d}\n"
        + prompts.for_model("{User} just said (quoted): ")
        + s
    )


async def judge_interjection(question: str, doing: str, said: str) -> tuple[str, str] | None:
    """Ask the HQ model how to answer `said`, heard while HQ works on `question` and is `doing`
    something. ``(do, say)`` or ``None`` — no verdict, the caller falls back. Never acts.
    Each judgement logs its verdict class, or why there was none, and how long it took (#2354):
    never the words, nor the line it says."""
    from . import ai_providers, hq_calls_settings, hq_usage, prompts, review

    started = time.monotonic()
    verdict: tuple[str, str] | None = None
    reason = "error"
    try:
        cfg = review._require_config()
        body = {
            "model": cfg["model"],
            "messages": [
                {"role": "system", "content": prompts.effective("hq_call_interject")},
                {"role": "user", "content": _interject_message(question, doing, said)},
            ],
            "temperature": 0,
            "stream": False,
            "max_tokens": JUDGE_MAX_TOKENS,
        }
        with hq_usage.hq_call(), ai_providers.spoken_turn(**hq_calls_settings.spoken()):
            r = await asyncio.wait_for(review.post_chat_response(cfg, body), INTERJECT_TIMEOUT_S)
        if r.status_code != 200:
            reason = f"http_{int(r.status_code)}"
            return None
        choice = r.json()["choices"][0]
        message = choice["message"]
        if choice.get("finish_reason") != "stop" or message.get("refusal"):
            reason = "refusal" if message.get("refusal") else "finish"
            return None
        verdict = parse_interjection(message.get("content"))
        reason = "ok" if verdict is not None else "parse"
        return verdict
    except asyncio.CancelledError:
        reason = "cancelled"
        raise
    except TimeoutError:
        reason = "timeout"
        return None
    except Exception:  # noqa: BLE001 — no verdict: the words wait, as before
        log.info("interjection judgement gave no verdict", exc_info=True)
        return None
    finally:
        log.info(
            "interjection verdict=%s reason=%s ms=%d",
            verdict[0] if verdict is not None else "none",
            reason,
            round((time.monotonic() - started) * 1000),
        )
