"""Words for a call (#1397): the stored HQ answer as spoken text, and fixed card sentences.

No app imports: the voice worker imports this too, and the worker must not load the app.
Nothing here writes new content — it removes markdown from stored text, splits it for speech,
and renders FIXED sentences for what a turn left on screen (D8).
"""

from __future__ import annotations

import re

#: Bound on what one spoken answer may be (characters of stored text).
SPOKEN_MAX = 1_500

# --- what the microphone did NOT say (#1667) ----------------------------------------------------

#: Whisper's stock phrases on near-silence and non-speech sound: what room noise turned into on the
#: operator's first calls ("Thank you.", "好", "Tschüss.", "Obrigado."), plus the well-known
#: subtitle credits it learnt from. Only a WHOLE utterance is matched. Never listed: confirmation
#: or option words ("yes", "confirm", "stop", ordinals), and goodbyes ("bye", "tschüss", "ciao"):
#: whether those mean the call is over is HQ's judgement, so they must reach it.
NO_SPEECH_PHRASES = frozenset(
    {
        "thank you", "thank you very much", "thanks", "thanks for watching",
        "thank you for watching", "you", "so", "hmm", "mm", "uh", "um",
        "danke", "vielen dank", "danke schön",
        "obrigado", "obrigada", "gracias", "merci", "merci beaucoup", "grazie",
        "谢谢", "好", "嗯", "ご視聴ありがとうございました", "ありがとうございました",
    }
)  # fmt: skip
#: Whisper's subtitle-credit hallucinations, WHOLE utterances only, as they read after `_PUNCT`
#: (so "Amara.org" is "amara org"): a request that merely starts like one ("Subtitles by Friday,
#: please …") is never dropped (#1669 review).
_NO_SPEECH_CREDITS = re.compile(
    r"^(?:untertitel (?:im auftrag des zdf(?: für funk)?(?: \d{4})?|der amara org community"
    r"|von stephanie geiges)"
    r"|subtitles by the amara org community"
    r"|sous titres réalisés (?:par|para) la communauté d amara org"
    r"|sous titrage (?:st 501|société radio canada))$"
)
_PUNCT = re.compile(r"[\s.,!?;:…。、！？，「」\"'()\[\]-]+")


def is_no_speech_phrase(said: str) -> bool:
    """Whether an utterance is NOTHING but a stock phrase Whisper invents from noise (#1667)."""
    if not (said or "").strip():
        return False  # empty: not a phrase, and the caller already skips it
    text = " ".join(_PUNCT.sub(" ", said).split()).casefold()
    if not text:
        return True  # punctuation and nothing else ("."): no words were said
    return text in NO_SPEECH_PHRASES or bool(_NO_SPEECH_CREDITS.match(text))


#: What stops HQ's running turn when it is the WHOLE utterance (#2076), by language. Only while
#: a turn runs (the caller's rule); at any other time these words reach HQ like any others. Never
#: a goodbye: stopping the work never ends the call.
STOP_PHRASES: dict[str, frozenset[str]] = {
    "en": frozenset({
        "stop", "stop it", "stop that", "please stop", "stop please", "cancel", "cancel that",
        "cancel it", "never mind", "nevermind",
    }),
    "de": frozenset({
        "stopp", "stop", "halt", "halt stopp", "abbrechen", "abbruch", "bitte abbrechen",
        "vergiss es", "hör auf",
    }),
    "es": frozenset({"para", "detente", "alto", "cancela", "cancelar", "olvídalo"}),
    "fr": frozenset({"stop", "arrête", "arrêtez", "annule", "annuler", "laisse tomber"}),
    "it": frozenset({"stop", "ferma", "fermati", "basta", "annulla", "lascia stare"}),
    "pt": frozenset({"pare", "para", "cancela", "cancelar", "esquece", "deixa para lá"}),
}  # fmt: skip


#: What stops EVERYTHING when it is the WHOLE utterance (#2103): every running HQ task, and
#: every question waiting behind one. Same rule and same languages as `STOP_PHRASES`: a sentence
#: that merely contains one is a request. Checked before the plain stop.
STOP_ALL_PHRASES: dict[str, frozenset[str]] = {
    "en": frozenset({
        "stop everything", "stop all", "stop it all", "stop all of it", "cancel everything",
        "cancel all", "please stop everything",
    }),
    "de": frozenset({
        "alles stoppen", "stopp alles", "stop alles", "alles anhalten", "alles abbrechen",
        "brich alles ab", "hör mit allem auf",
    }),
    "es": frozenset({"para todo", "detén todo", "cancela todo", "cancelar todo"}),
    "fr": frozenset({"arrête tout", "arrêtez tout", "annule tout", "stop tout"}),
    "it": frozenset({"ferma tutto", "annulla tutto", "stop tutto", "basta tutto"}),
    "pt": frozenset({"pare tudo", "para tudo", "cancela tudo", "cancelar tudo"}),
}  # fmt: skip


#: Words that LOOK like a plain goodbye (2026-11-25: "Okay, thank you, General. Bye-bye." took
#: 36 s through a whole HQ turn). The WHOLE utterance must be made of these words and hold at
#: least one farewell (`GOODBYE_CORE`, or "see you"). They decide nothing: they only send the
#: words to HQ's quick call-end judgement (`voice_judge.judge_goodbye`) instead of a whole turn;
#: whether the call is over stays HQ's call, never a word list's (operator, 2026-10-24).
GOODBYE_CORE: dict[str, frozenset[str]] = {
    "en": frozenset({"bye", "goodbye", "byebye", "cya", "farewell"}),
    "de": frozenset({"tschüss", "tschüs", "tschuss", "tschau", "tchau", "ciao", "wiedersehen"}),
}  # fmt: skip
GOODBYE_FILLER: dict[str, frozenset[str]] = {
    "en": frozenset({
        "ok", "okay", "alright", "right", "well", "so", "then", "thanks", "thank", "you", "very",
        "much", "a", "lot", "cheers", "take", "care", "have", "nice", "good", "great", "day",
        "evening", "night", "later", "soon", "talk", "to", "see", "general", "hq", "commander",
        "sir", "for", "now", "thats", "it", "all",
    }),
    "de": frozenset({
        "ok", "okay", "also", "gut", "na", "dann", "danke", "dankeschön", "schön", "sehr",
        "vielen", "dank", "bis", "später", "bald", "auf", "einen", "schönen", "tag", "abend",
        "gute", "nacht", "machs", "general", "das", "wars", "erstmal",
    }),
}  # fmt: skip
GOODBYE_MAX_WORDS = 12


def is_goodbye(
    said: str, languages: frozenset | None = None, names: frozenset[str] = frozenset()
) -> bool:
    """Whether an utterance is NOTHING but a goodbye, in one of ``languages`` (as
    `is_stop_phrase`). ``names``: the contact's own names, which a goodbye may hold ("Bye,
    General Harlan.")."""
    words = [_word(w) for w in re.split(r"[\s\-]+", said or "")]
    words = [w for w in words if w]
    if not words or len(words) > GOODBYE_MAX_WORDS:
        return False
    langs = [lang for lang in GOODBYE_CORE if not languages or lang in languages] or list(
        GOODBYE_CORE
    )
    core = frozenset().union(*(GOODBYE_CORE[lang] for lang in langs))
    allowed = core | names | frozenset().union(*(GOODBYE_FILLER[lang] for lang in langs))
    if not all(w in allowed for w in words):
        return False
    see_you = "en" in langs and any(
        a == "see" and b == "you" for a, b in zip(words, words[1:], strict=False)
    )
    return see_you or any(w in core for w in words)


def _whole_phrase(said: str, phrases: dict, languages: frozenset | None) -> bool:
    text = " ".join(_PUNCT.sub(" ", said or "").split()).casefold()
    if not text:
        return False
    langs = [lang for lang in phrases if not languages or lang in languages]
    return any(text in phrases[lang] for lang in langs or phrases)


#: A listener's "go on" (#2468): said INTO an answer that is speaking, it is no request and the
#: answer continues. Only pure continuers, the same in every language the call listens in:
#: "okay" or "I see" can mean "enough", so they are not here and still stop the answer. Anywhere
#: else on a call these words are heard as any others ("mhm" answers a yes/no question).
CONTINUERS = frozenset({"mhm", "mm hmm", "mmhmm", "mhmm", "uh huh", "uhhuh", "aha"})


def is_continuer(said: str) -> bool:
    """Whether an utterance is NOTHING but a continuer ("Mhm.", "Mm-hmm.", "Uh-huh.")."""
    return " ".join(_PUNCT.sub(" ", said or "").split()).casefold() in CONTINUERS


#: A bare acknowledgement (#2464): said to a session while it works, it is no turn. Whole phrases,
#: matched like the stop phrases, never a bag of words: "okay, do that" is a request.
ACK_PHRASES: dict[str, frozenset[str]] = {
    "en": frozenset({
        "okay", "ok", "thanks", "thank you", "alright", "all right", "got it", "mhm", "great",
        "good", "sure", "cool", "nice",
    }),
    "de": frozenset({
        "okay", "ok", "danke", "alles klar", "gut", "super", "passt", "ja", "mhm",
    }),
}  # fmt: skip


def is_acknowledgement(said: str, languages: frozenset | None = None) -> bool:
    """Whether an utterance is NOTHING but an acknowledgement in one of ``languages`` (as
    `is_stop_phrase`): one phrase of `ACK_PHRASES`, or two in a row ("okay, thanks")."""
    words = " ".join(_PUNCT.sub(" ", said or "").split()).casefold().split()
    if not words:
        return False
    langs = [lang for lang in ACK_PHRASES if not languages or lang in languages]
    known = frozenset().union(*(ACK_PHRASES[lang] for lang in langs or ACK_PHRASES))
    if " ".join(words) in known:
        return True
    return any(
        " ".join(words[:i]) in known and " ".join(words[i:]) in known for i in range(1, len(words))
    )


def is_stop_all_phrase(said: str, languages: frozenset | None = None) -> bool:
    """Whether an utterance is NOTHING but a stop-everything phrase (#2103), in one of
    ``languages`` (as `is_stop_phrase`)."""
    return _whole_phrase(said, STOP_ALL_PHRASES, languages)


def is_stop_phrase(said: str, languages: frozenset | None = None) -> bool:
    """Whether an utterance is NOTHING but a stop phrase (#2076), in one of ``languages`` (the
    call's listening set; ``None`` or empty: every language listed). A sentence that merely
    contains one ("stop the staging deploy") is a request, never a stop."""
    return _whole_phrase(said, STOP_PHRASES, languages)


#: How many consecutive words of HQ's own line make an echo (#1807). Three: HQ's shortest fixed
#: line ("Take care, Commander.") is three words, and two common words in a row ("the session")
#: are not evidence that the microphone heard the speaker.
ECHO_RUN_WORDS = 3
_SENTENCE_END = re.compile(r"(?<=[.?!])\s+")


def _word(token: str) -> str:
    return _PUNCT.sub("", token).casefold()


def strip_echo(heard: str, said: list[str], *, run: int = ECHO_RUN_WORDS) -> str:
    """`heard` without every stretch of `run` or more consecutive words that is also a stretch of
    one of `said` — HQ's own lines, which the microphone picked up from the speaker (#1807: the
    operator's "Hey, what's up" arrived as "Hey, what's up" plus HQ's line). Words are
    compared without case or punctuation; what is kept is the operator's own text, untouched.
    An utterance that was nothing but echo comes back empty.

    A short question HQ asks ("Which folder?", #2342) is under `run` words, so no stretch can
    catch it: what remains is ALSO dropped when it is, word for word and whole, one QUESTION
    sentence of a line in `said`. Only the whole remainder: a reply that merely contains it is
    kept, and a short statement ("Yes.") is never matched this way."""
    tokens = heard.split()
    words = [_word(t) for t in tokens]
    grams: set[tuple[str, ...]] = set()
    short: set[tuple[str, ...]] = set()
    for line in said:
        w = [x for x in (_word(t) for t in line.split()) if x]
        grams.update(tuple(w[i : i + run]) for i in range(len(w) - run + 1))
        for sentence in _SENTENCE_END.split(line):
            sw = tuple(x for x in (_word(t) for t in sentence.split()) if x)
            # Questions only: a short statement ("Yes." inside a message read back word for word)
            # may be exactly what the Commander answers, a question of HQ's hardly ever is.
            if 0 < len(sw) < run and sentence.rstrip().endswith("?"):
                short.add(sw)
    if not grams and not short:
        return heard
    # Positions of the real words (punctuation-only tokens ride along with their neighbours).
    idx = [i for i, w in enumerate(words) if w]
    echoed: set[int] = set()
    for k in range(len(idx) - run + 1):
        span = idx[k : k + run]
        if tuple(words[i] for i in span) in grams:
            echoed.update(range(span[0], span[-1] + 1))
    kept = [t for i, t in enumerate(tokens) if i not in echoed]
    out = " ".join(kept).strip()
    if tuple(w for w in (_word(t) for t in kept) if w) in short:
        return ""  # nothing but one of HQ's short questions, heard back
    return out if any(_word(t) for t in kept) else ""


def call_language(
    current: str | None, heard: str | None, text: str, listen: frozenset | None = None
) -> str | None:
    """The call's language after an utterance (#1397 P3): only a turn heard in one language, of
    3+ words, may change it — and never a stock no-speech phrase (#1667: "Thanks for watching"
    is three words of room noise), nor a language the call does not listen in (`listen`, #1807:
    that utterance is dropped by the app, so it must not move the language either — the next
    short "confirm" would otherwise be tagged with the noise's language)."""
    if listen and heard not in listen:
        return current
    if heard and len(text.split()) >= 3 and not is_no_speech_phrase(text):
        return heard
    return current


# --- spoken text -------------------------------------------------------------------------------

_MD = [
    (re.compile(r"```.*?```", re.S), " "),
    (re.compile(r"`([^`]*)`"), r"\1"),
    (re.compile(r"!\[[^\]]*\]\([^)]*\)"), " "),
    (re.compile(r"\[([^\]]+)\]\([^)]*\)"), r"\1"),
    (re.compile(r"https?://\S+"), "a link"),
    (re.compile(r"^\s{0,3}#{1,6}\s*", re.M), ""),
    (re.compile(r"^\s*[-*+]\s+", re.M), ""),
    (re.compile(r"^\s*\d+[.)]\s+", re.M), ""),
    (re.compile(r"[*_~|>]+"), ""),
    (re.compile(r"\s+"), " "),
]


def speakable(text: str) -> str:
    """The stored answer as words to say: markdown punctuation removed, links not read out. The
    same words as the stored text, never new ones."""
    out = text or ""
    for pat, rep in _MD:
        out = pat.sub(rep, out)
    out = out.strip()
    if len(out) > SPOKEN_MAX:
        cut = out[:SPOKEN_MAX]
        end = max(cut.rfind(". "), cut.rfind("? "), cut.rfind("! "))
        out = (cut[: end + 1] if end > 200 else cut) + " The rest is in the chat."
    return out


#: A card's text is offered for a SPOKEN confirmation only if it can be read back in full.
READBACK_MAX = 300


def verbatim(text: str) -> str | None:
    """`text` as it will be read back, ONLY if that is the whole of it, word for word: plain prose
    (nothing `speakable` would drop or rewrite — no code, links or markup), at most READBACK_MAX
    characters. Otherwise None: what would be confirmed is not what was heard (#1631 review), so
    the card stays a screen decision."""
    plain = " ".join((text or "").split())
    if not plain or len(plain) > READBACK_MAX:
        return None
    if " ".join(speakable(plain).split()) != plain or any(c in plain for c in "`<>[]{}|*_#"):
        return None
    return plain


#: The longest first sentence a long session brief is summed up by on a call (#2496).
SUMMARY_MAX = 160
#: A brief's first sentence: up to the first ".", "!" or "?" that ends the text or is followed by
#: a word that does not start in lower case ("e.g. the" does not end a sentence).
_FIRST_SENTENCE = re.compile(r"(.+?[.!?])(?=\s+[^a-z]|$)")


def brief_summary(text: str) -> str | None:
    """The spoken summary of a session brief too long to read back (#2496): its OWN first
    sentence, word for word (`verbatim`), at least three words and at most `SUMMARY_MAX`
    characters. HQ is asked on a call to open every brief with one short sentence saying what the
    session will do. ``None`` when there is no such sentence; never a cut piece of one."""
    plain = " ".join((text or "").split())
    m = _FIRST_SENTENCE.match(plain)
    if m is None:
        return None
    first = m.group(1)
    if len(first.split()) < 3 or len(first) > SUMMARY_MAX:
        return None
    return verbatim(first)


#: Words per spoken chunk: shorter chunks give earlier first audio on slow TTS servers.
CHUNK_WORDS = 14
#: For a TTS server that STREAMS (`whole`): whole sentences, together up to this many words per
#: request. Such a server starts speaking a fraction of a second into any request, so nothing is
#: gained by cutting — and each request is voiced on its own: measured on VoxCPM2 (2026-11-13, 432
#: renders), a piece of one to five words left its voice's pitch in 12 of 72 renders, a sentence
#: of six or more in none. Cut pieces are what made HQ sound calm, then suddenly excited.
WHOLE_WORDS = 40
#: A last piece shorter than this joins the one before it rather than being voiced alone, even
#: past WHOLE_WORDS: a request is at most WHOLE_WORDS + WHOLE_MIN_WORDS - 1 words.
WHOLE_MIN_WORDS = 6


def _length(chunk: str) -> int:
    return len(chunk.split())


def _whole_sentences(pieces: list[str]) -> list[str]:
    """`pieces` (sentences, a longer one already cut at its clauses) joined into requests of up to
    WHOLE_WORDS words; a short last one joins the one before it."""
    out: list[str] = []
    for piece in pieces:
        if out and _length(out[-1]) + _length(piece) <= WHOLE_WORDS:
            out[-1] = f"{out[-1]} {piece}"
        else:
            out.append(piece)
    if len(out) > 1 and _length(out[-1]) < WHOLE_MIN_WORDS:
        out[-2:] = [f"{out[-2]} {out[-1]}"]
    return out


def split_speech(text: str, *, first_max: int | None = None, whole: bool = False) -> list[str]:
    """Sentences, and long sentences split at commas/semicolons, each at most ~CHUNK_WORDS words
    where the text allows it; with `first_max`, the FIRST chunk is cut shorter still (at a comma
    if there is one, else at a word), so a slow TTS starts speaking sooner. With `whole` (a TTS
    that streams) sentences stay whole and go out together, up to WHOLE_WORDS words a request;
    only a sentence longer than that is cut, at its clauses. Joining the chunks gives back the
    same words."""
    limit = WHOLE_WORDS if whole else CHUNK_WORDS
    out: list[str] = []
    for sentence in re.split(r"(?<=[.!?])\s+", text.strip()):
        if not sentence:
            continue
        if len(sentence.split()) <= limit:
            out.append(sentence)
            continue
        part: list[str] = []
        for clause in re.split(r"(?<=[,;:])\s+", sentence):
            if part and len(" ".join(part).split()) + len(clause.split()) > limit:
                out.append(" ".join(part))
                part = []
            part.append(clause)
        if part:
            out.append(" ".join(part))
    if first_max and not whole and out and len(out[0].split()) > first_max:
        words = out[0].split()
        cut = next(
            (i + 1 for i in range(min(first_max, len(words)) - 1, 2, -1) if words[i][-1] in ",;:"),
            first_max,
        )
        out[0:1] = [" ".join(words[:cut]), " ".join(words[cut:])]
    # A long stretch without punctuation is still cut, at words: no chunk over the limit.
    fitted: list[str] = []
    for chunk in out:
        words = chunk.split()
        fitted += [" ".join(words[i : i + limit]) for i in range(0, len(words), limit)]
    fitted = [c for c in fitted if c]
    return _whole_sentences(fitted) if whole else fitted


def _same_words(text: str) -> str:
    return " ".join(speakable(text).casefold().split())


#: A card's LIVE state (`ask_orchestrator.with_live`) that still waits on the Commander (#2496):
#: the sidecar's ``state`` for a session, operation or connector message, the ledger's
#: ``projection`` for a nudge. Absent (a view not read live, as before) or pending: open. Anything
#: else but ``unknown`` — a message HQ sent itself, a card HQ ran on its Authority, one a tap is
#: deciding or decided, one gone — is settled, and HQ's own answer says what became of it.
_OFFERABLE_STATES = frozenset({None, "", "pending"})
_OFFERABLE_PROJECTIONS = frozenset({None, "", "actionable"})


def _live_state(card: dict) -> object:
    return card.get("projection") if card.get("kind") == "nudge" else card.get("state")


def unread(card: dict) -> bool:
    """The card's store could not be read just now (``unknown``): it may or may not still wait,
    so it is never offered for a spoken yes and never said to be handled (#2496)."""
    return _live_state(card) == "unknown"


def offerable(card: dict) -> bool:
    """May a voice confirm this card as far as its live state goes? Only one KNOWN to wait."""
    live = _live_state(card)
    pool = _OFFERABLE_PROJECTIONS if card.get("kind") == "nudge" else _OFFERABLE_STATES
    return live in pool


def still_open(card: dict) -> bool:
    """Is this card anything the call should mention? A settled one is neither announced nor
    offered (#2496): "you'll need to tap that one" for a card HQ already ran is not true. An
    unreadable one (`unread`) is mentioned, as one to check on the screen."""
    return offerable(card) or unread(card)


def card_sentences(
    view: dict,
    *,
    skip: set[str] | frozenset = frozenset(),
    said: str = "",
    reasons: dict[str, str] | None = None,
    voiceable: set[str] | frozenset = frozenset(),
    lang: object = None,
) -> list[str]:
    """Fixed, server-rendered sentences for what an HQ turn left on screen (D8), in the call's
    language (``lang``, `CALL_LINES`). The card text
    itself is not read out: the title and kind are enough to find it; the screen has the rest.

    ``said`` is what HQ's own answer already spoke on this turn: a question it contains WORD FOR
    WORD (case and spacing aside) is not asked a second time, only its options are read (#1911).
    Exact containment only: a paraphrase is asked again, so nothing goes unsaid.

    ``reasons``: why a card the call can't confirm by voice stays on screen (#2120), a FIXED
    sentence by card id, said with the screen step so HQ is never taken to be unable to confirm
    anything by voice. A card HQ replaced (``replaced_by``) is not announced, nor is one that no
    longer waits on the Commander (`still_open`, #2496): HQ's own answer says what it did.

    ``voiceable``: every card a voice could confirm (`voice_calls.confirmable_cards`), of which
    ``skip`` is what this turn reads back. One left over only by the cap is counted in ONE line
    ("Two more are on your screen.", #2496), never told it can't be confirmed by voice."""
    out: list[str] = []
    more = 0
    for p in view.get("proposals") or []:
        if p.get("action_id") in skip or p.get("replaced_by") or not still_open(p):
            continue  # read back instead, replaced by a newer one, or settled already (#2496)
        if p.get("action_id") in voiceable:
            more += 1  # a voice could confirm it; only the cap left it for the screen
            continue
        kind = p.get("kind")
        title = (p.get("title") or "").strip()[:80] or call_line("default.title", lang)
        if unread(p):
            # Unreadable now: neither a reason it may not have nor a claim it was handled.
            out.append(call_line("announce.unread", lang, title=title))
        elif kind == "nudge":
            # Not confirmable by voice: its text can't be read out word for word (#1631).
            out.append(call_line("announce.nudge", lang, title=title))
        elif kind == "session":
            out.append(call_line("announce.session", lang, title=title))
        elif kind == "operation":
            label = p.get("label") or p.get("verb") or call_line("default.change", lang)
            label = label.strip()[:60]
            # The reason names the screen already; without one the step is said plainly.
            why = (reasons or {}).get(p.get("action_id") or "", "")
            why = why or call_line("screen.step", lang)
            out.append(call_line("announce.operation", lang, label=label, title=title, why=why))
        elif kind == "message":
            # Reached only when the card is not confirmable by voice (#1833, Hermes 7610/7612): it
            # can't be read out word for word (too long, or not plain speech), so it's sent from the
            # screen.
            to = (p.get("recipient") or "").strip()[:80] or call_line("default.recipient", lang)
            out.append(call_line("announce.message", lang, to=to))
    if more:
        key = "more.on_screen_one" if more == 1 else "more.on_screen"
        out.append(call_line(key, lang, n=number_word(more, lang).capitalize()))
    ask = view.get("ask")
    if isinstance(ask, dict) and ask.get("question"):
        opts = [o for o in ask.get("options") or [] if isinstance(o, str)]
        question = str(ask["question"]).strip()
        asked = bool(_same_words(question)) and _same_words(question) in _same_words(said)
        listed = or_list(opts[:4], lang)  # "X, Y or Z?": HQ's own question, in any words
        line = " ".join(part for part in ("" if asked else question, listed) if part)
        if line:
            out.append(line)
    return out


_ORDINALS = {"first": 0, "second": 1, "third": 2, "fourth": 3}
_CARDINALS = {"one": 0, "two": 1, "three": 2, "four": 3, "1": 0, "2": 1, "3": 2, "4": 3}


def pick_option(said: str, options: list[str]) -> int | None:
    """Which option a spoken reply names, or None. Exact option text wins; then "option two",
    "the second one", "two". Never a fuzzy guess between two options."""
    norm = re.sub(r"[^a-z0-9 ]", " ", said.lower()).split()
    joined = " ".join(norm)
    for i, opt in enumerate(options):
        o = " ".join(re.sub(r"[^a-z0-9 ]", " ", opt.lower()).split())
        if o and (joined == o or joined in (f"option {o}", f"the {o}")):
            return i
    # Only a bare pick counts: "two", "option two", "the second (one)". Anything else —
    # "No, not that one", "No. Just one." — is not an option number (#1626 review).
    rest = [w for w in norm if w not in ("option", "number", "the", "please")]
    if len(rest) == 2 and rest[0] in _ORDINALS and rest[1] == "one":
        rest = rest[:1]
    if len(rest) != 1:
        return None
    for table in (_ORDINALS, _CARDINALS):
        hits = {table[w] for w in rest if w in table and table[w] < len(options)}
        if len(hits) == 1:
            return hits.pop()
        if hits:
            return None
    return None


# --- spoken confirmation (#1397 P2) ------------------------------------------------------------

# An ALLOWLIST grammar (#1631 review): a blocklist of negations never converges ("can't",
# "won't", "should I send it", a curly apostrophe). An utterance confirms only if it is, word for
# word: fillers, ONE confirm phrase, and optionally the card's ordinal — nothing else, no question.
_CONFIRM_PHRASES = (
    ("confirm", "it"), ("confirm",), ("confirmed",), ("send", "it"), ("send",),
    ("start", "it"), ("start",), ("do", "it"), ("do", "them"), ("go", "ahead"),
    ("approve", "it"), ("approve",), ("approved",),
)  # fmt: skip
_FILLERS = frozenset({"please", "ok", "okay", "yes", "yeah"})
#: The fillers that are themselves a yes: only these answer a batch's "Shall I go ahead with all?".
_YES = frozenset({"yes", "yeah", "ok", "okay"})
_SKIP = frozenset({"the", "number", "option", "please", "ok", "okay", "yes", "yeah"})
_CANCEL = re.compile(r"^(no|nope|cancel|cancel it|leave it|not now|never mind)\b")
#: Dismissing an HQ card by voice (#2120): one of these verbs, optionally its object, and then
#: what a confirm may carry (an ordinal, fillers). "No, dismiss it" is a dismiss; "no, don't
#: dismiss it" is not one (the extra word fails the allowlist) and stays a cancel.
_DISMISS_VERBS = frozenset({"dismiss", "drop", "discard", "delete", "scrap", "withdraw"})
_DISMISS_OBJECTS = (("it",), ("that",), ("this",), ("that", "card"), ("this", "card"),
                    ("the", "card"))  # fmt: skip
_DISMISS_LEAD = frozenset({"no", "nope", *_FILLERS})
_ALL_TAILS = (("all",), ("everything",), ("both",), ("all", "of", "them"), ("them", "all"),
              ("every", "one"), ("each", "one"), ("all", "three"), ("all", "four"))  # fmt: skip
CONFIRM_MAX_WORDS = 6
_APOSTROPHES = str.maketrans({"\u2019": "'", "\u2018": "'", "\u02bc": "'", "\u0060": "'"})


def _confirm_rest(words: list[str]) -> list[str] | None:
    """The words after ONE leading confirm phrase (fillers before it skipped), or None."""
    i = 0
    while i < len(words) and words[i] in _FILLERS:
        i += 1
    for phrase in _CONFIRM_PHRASES:
        if tuple(words[i : i + len(phrase)]) == phrase:
            return words[i + len(phrase) :]
    return None


def _dismiss_rest(words: list[str]) -> list[str] | None:
    """The words after a leading dismiss verb and its optional object, or None (#2120)."""
    i = 0
    while i < len(words) and words[i] in _DISMISS_LEAD:
        i += 1
    if i >= len(words) or words[i] not in _DISMISS_VERBS:
        return None
    rest = words[i + 1 :]
    for obj in sorted(_DISMISS_OBJECTS, key=len, reverse=True):
        if tuple(rest[: len(obj)]) == obj:
            return rest[len(obj) :]
    return rest


def _which(rest: list[str], cards: int, verdict: str) -> tuple[str, int | None]:
    """The card the words after a confirm or dismiss phrase name: ``(verdict, i)``, ``all``,
    ``ambiguous`` or ``other`` — one rule for both, so a dismiss is never looser than a confirm."""
    if tuple(w for w in rest if w not in _FILLERS) in _ALL_TAILS:
        return "all", None
    rest = [w for w in rest if w not in _SKIP]
    if len(rest) == 2 and rest[0] in _ORDINALS and rest[1] == "one":
        rest = rest[:1]  # "the second one"
    if not rest:
        picked = None
    elif len(rest) == 1 and (rest[0] in _ORDINALS or rest[0] in _CARDINALS):
        picked = _ORDINALS.get(rest[0], _CARDINALS.get(rest[0]))
    else:
        return "other", None  # any other word: "but", "later", "nothing", "that", …
    if picked is not None and picked >= cards:
        return "ambiguous", None  # names a card that was not read out
    if picked is None and cards != 1:
        return "ambiguous", None
    return verdict, picked or 0


def classify_confirmation(
    said: str, cards: int, *, dismiss: bool = False, batch: bool = False
) -> tuple[str, int | None]:
    """What a spoken reply to a read-back means, matched on the WHOLE utterance, never by a model:

    - ``("confirm", i)`` — fillers, one confirm phrase and, when more than one card is pending,
      exactly one ordinal naming card ``i``. Nothing else, and no question mark;
    - ``("dismiss", i)`` — only when ``dismiss`` (HQ cards, #2120): a dismiss verb, optionally
      "it"/"that", and the same ordinal rule as a confirm. The card is dismissed on its route;
    - ``("cancel", None)`` — leave it (the card stays on screen, untouched);
    - ``("all", None)`` — a bulk request: refused outside a batch, every card of one (#2389);
    - ``("dismiss_all", None)`` — "dismiss all": refused, never the batch's ``all``;
    - ``("ambiguous", None)`` — a confirm without the ordinal several cards need;
    - ``("other", None)`` — anything else: a new question, and the challenge is void.

    ``batch`` (#2389): the read-back asked "Shall I go ahead with all N?" (`batch_readback`), so a
    plain yes — fillers only ("yes", "yes please"), a confirm phrase with no ordinal ("go ahead"),
    or an "all" ("all of them", "do them all") — answers THAT question: ``("all", None)``. An
    ordinal still names one card; a dismiss still needs its number.
    """
    raw = said.translate(_APOSTROPHES).lower()
    norm = " ".join(re.sub(r"[^a-z0-9' ]", " ", raw).split())
    words = norm.split()
    if not words:
        return "other", None
    if batch and cards > 1 and "?" not in raw and len(words) <= CONFIRM_MAX_WORDS:
        rest = tuple(w for w in words if w not in _FILLERS)
        if not rest and any(w in _YES for w in words):
            return "all", None  # "yes", "yes please", "okay yes"
        if rest in _ALL_TAILS:
            return "all", None  # "all of them", "yes, all of them", "everything"
    if dismiss and "?" not in raw and len(words) <= CONFIRM_MAX_WORDS:
        rest = _dismiss_rest(words)
        if rest is not None:
            verdict, i = _which(rest, cards, "dismiss")
            if verdict == "ambiguous":
                return "ambiguous_dismiss", None  # "Which one should I drop?"
            if verdict == "all":
                # "Dismiss all" is refused, and is never the batch's `all` (#2389): that CONFIRMS.
                return "dismiss_all", None
            if verdict != "other":
                return verdict, i
    if _CANCEL.match(norm) or (not dismiss and words[0] == "dismiss"):
        return "cancel", None  # where there is no dismiss, "dismiss" still means leave it
    if "?" in raw or len(words) > CONFIRM_MAX_WORDS:
        return "other", None
    rest = _confirm_rest(words)
    if rest is None:
        return "other", None
    verdict, i = _which(rest, cards, "confirm")
    if batch and verdict == "ambiguous" and not [w for w in rest if w not in _SKIP]:
        return "all", None  # "go ahead", "do it", "confirm" to "Shall I go ahead with all N?"
    return verdict, i


# --- deciding ONE Needs-you item by voice (#1681 P2) -------------------------------------------
#
# A permission dialog or a menu is offered ONE row per challenge, so a reply can only ever name
# something of THAT row. Same allowlist discipline as `classify_confirmation`: the whole
# utterance must be fillers and one phrase from these lists — nothing else, no question.

_ALLOW_PHRASES = frozenset({("allow",), ("allow", "it"), ("allow", "once"),
                            ("allow", "it", "once"), ("allow", "it", "just", "once"),
                            ("allow", "this", "once")})  # fmt: skip
_REFUSE_PHRASES = frozenset({("refuse",), ("refuse", "it"), ("deny",), ("deny", "it"),
                             ("reject",), ("reject", "it")})  # fmt: skip
#: What asks for MORE than one use: never a decision, and said back as such.
_BROADER = re.compile(r"\b(always|again|forever|session|everything|all|every)\b")
_SKIP_PHRASES = frozenset({("skip",), ("skip", "it"), ("skip", "this", "one"), ("next",),
                           ("next", "one")})  # fmt: skip
#: Words a menu pick may carry around its number: "pick the second one", "option two".
_PICK_WORDS = frozenset({"pick", "choose", "select", "take", "the", "option", "number", "please",
                         "ok", "okay", "yes", "yeah"})  # fmt: skip
_MENU_ORDINALS = {"first": 0, "second": 1, "third": 2, "fourth": 3, "fifth": 4}
_MENU_CARDINALS = {"one": 0, "two": 1, "three": 2, "four": 3, "five": 4,
                   "1": 0, "2": 1, "3": 2, "4": 3, "5": 4}  # fmt: skip


def _words(said: str) -> tuple[str, list[str]]:
    raw = said.translate(_APOSTROPHES).lower()
    return raw, " ".join(re.sub(r"[^a-z0-9' ]", " ", raw).split()).split()


#: A broader grant than this one call, in English and German, matched on the folded reply
#: (`broader_grant`, #1715 P2): "always", "for this session", "don't ask again", "immer", "nicht
#: mehr fragen", "jedes Mal". Deliberately wide: a reply that merely sounds broader is refused and
#: said back, never taken as allow-once.
_BROADER_ANY = re.compile(
    r"\b(always|again|forever|session|everything|all|every|immer|dauerhaft|stets|alle|alles"
    r"|jedes ?mal|nicht mehr fragen|nie mehr fragen|nicht wieder fragen|fur die session)\b"
)
_FOLD = str.maketrans({"ä": "a", "ö": "o", "ü": "u", "ß": "ss", "é": "e"})


def broader_grant(said: str) -> bool:
    """A reply that asks for MORE than allowing this one call (#1715 P2), in English or German,
    with STT's spellings ("fur immer", "nicht mehr fragen"). Checked on a permission card BEFORE
    both the English grammar and the judge: such a reply is never allow-once."""
    folded = " ".join(re.sub(r"[^a-z0-9 ]", " ", said.lower().translate(_FOLD)).split())
    return bool(_BROADER_ANY.search(folded))


#: "Always allow" said explicitly (#2767 P4, N4): one of these…
_ALWAYS_WORDS = frozenset({"always", "immer", "dauerhaft", "stets"})
#: …and nothing but these besides: allow words and fillers, English and German.
_ALWAYS_REST = frozenset({"allow", "allowed", "it", "that", "this", "one", "yes", "yeah", "ok",
                          "okay", "please", "erlauben", "erlaube", "erlaubt", "zulassen", "ja",
                          "bitte", "das", "es", "fur"})  # fmt: skip


def is_always_allow(said: str) -> bool:
    """The caller said, in so many words, to allow it ALWAYS (#2767 P4, the Commander's N4 on
    #2494): "always allow", "allow it always", "yes, always", "immer erlauben", "für immer". The
    WHOLE utterance, never a model: no question, no negation, no other scope ("for this
    session", "everything", "don't ask again" are not this)."""
    if "?" in said:
        return False
    folded = re.sub(r"[^a-z0-9 ]", " ", said.lower().translate(_FOLD)).split()
    if not folded or len(folded) > AFFIRM_MAX_WORDS:
        return False
    return any(w in _ALWAYS_WORDS for w in folded) and all(
        w in _ALWAYS_WORDS or w in _ALWAYS_REST for w in folded
    )


def is_skip(said: str) -> bool:
    """ "Skip" / "next": move on to the next item, leaving this one on the screen."""
    raw, words = _words(said)
    rest = tuple(w for w in words if w not in _FILLERS)
    return "?" not in raw and rest in _SKIP_PHRASES


#: A bare yes to a card the call offered but did not arm (#2455): at least one of these…
_AFFIRM_YES = frozenset({"yes", "yeah", "yep", "yup", "ok", "okay", "sure", "start", "started",
                         "send", "confirm", "confirmed", "approve", "approved", "go",
                         "do"})  # fmt: skip
#: …and nothing but these besides.
_AFFIRM_REST = frozenset({"please", "it", "this", "that", "the", "one", "session", "card", "ahead",
                          "now", "alright", "right", "fine"})  # fmt: skip
AFFIRM_MAX_WORDS = 8


def is_affirmative(said: str) -> bool:
    """A bare yes, matched on the WHOLE utterance, never by a model (#2455): "yes", "okay, start
    it", "okay okay okay started", "go ahead". No question, no negation, nothing else: "not yet",
    "don't start it" and "what does it do?" are not. It brings a card's read-back back
    (`voice_calls.Call._reoffer`), and it answers only a card whose read-back had played to the
    end before the yes began (#2767 P4)."""
    raw, words = _words(said)
    if not words or "?" in raw or len(words) > AFFIRM_MAX_WORDS:
        return False
    seen = set(words)
    return seen <= _AFFIRM_YES | _AFFIRM_REST and bool(seen & _AFFIRM_YES)


def classify_decision(said: str, card: dict) -> tuple[str, dict | None]:
    """What a spoken reply decides about ONE permission or menu card (#1681 P2):

    - ``("choose", option)`` — the card's own recorded ``{"option", "label", "as"}``: its
      single-use allow for "allow it" (only when the card offers one), its refusal for "refuse
      it", or the menu option a bare number names ("the second one", "option two");
    - ``("skip", None)``, ``("cancel", None)``, ``("all", None)``;
    - ``("no_allow", None)`` — an allow phrase on a dialog that offers no single-use allow, and
      ``("broader", None)`` — an allow that asks for more than once ("allow always"): neither
      decides; HQ says why and the challenge re-arms;
    - ``("other", None)`` — anything else, a number past the card's options included: a new
      question, and the challenge is void.

    Never "confirm": a permission is answered by saying WHICH answer, and a broader grant
    ("allow always", "don't ask again") is not on the list, so it can never be said."""
    raw, words = _words(said)
    if not words:
        return "other", None
    if _CANCEL.match(" ".join(words)):
        return "cancel", None
    if "?" in raw or len(words) > CONFIRM_MAX_WORDS:
        return "other", None
    rest = tuple(w for w in words if w not in _FILLERS)
    if rest in _SKIP_PHRASES:
        return "skip", None
    if rest in _ALL_TAILS or (rest[:1] in (("refuse",), ("pick",), ("choose",))
                              and rest[1:] in _ALL_TAILS):  # fmt: skip
        return "all", None
    if card.get("kind") == "permission":
        if rest in _ALLOW_PHRASES:
            if isinstance(card.get("allow"), dict):
                return "choose", card["allow"]
            return "no_allow", None  # allow is not on offer for this dialog: say so
        if rest[:1] == ("allow",) and _BROADER.search(" ".join(rest)):
            return "broader", None  # "allow always" / "don't ask again": never by voice
        if rest in _REFUSE_PHRASES and isinstance(card.get("deny"), dict):
            return "choose", card["deny"]
        return "other", None
    if card.get("kind") in ("menu", "pick"):
        options = card.get("options") if isinstance(card.get("options"), list) else []
        pick = [w for w in words if w not in _PICK_WORDS]
        if len(pick) == 2 and pick[0] in _MENU_ORDINALS and pick[1] == "one":
            pick = pick[:1]  # "the second one"
        if len(pick) != 1:
            return "other", None
        if pick[0] in ("one", "1") and rest != ("one",) and not {"option", "number"} & set(rest):
            return "other", None  # "choose one" / "pick one" may mean "any": not option one
        i = _MENU_ORDINALS.get(pick[0], _MENU_CARDINALS.get(pick[0]))
        if i is None or i >= len(options):
            return "other", None  # not a number, or one the menu does not have
        return "choose", options[i]
    return "other", None


_ORDINAL_WORDS = ("first", "second", "third", "fourth")
_MENU_ORDINAL_NAMES = ("first", "second", "third", "fourth", "fifth")

#: The FIXED sentences a call says around an HQ card, by the call's language (#2342): the
#: read-back's lead-in and its question, the announcement of a card left for the screen, the
#: replies to an answer, and the outcome. Every value is app text, never model or agent text; a
#: card's own words go in only through `verbatim`, as before. A language without a table, or a
#: key a table lacks, falls back to English. Needs-you decisions are not here: their English
#: grammar decides them, so on a call in another language they are read for the screen
#: (`readback_screen_only`) until #1715 P2.
CALL_LINES: dict[str, dict[str, str]] = {
    "en": {
        "ask.send it": "Want me to send it?",
        "ask.start it": "Shall I start it?",
        "ask.save it": "Shall I save it?",
        "ask.do it": "Shall I go ahead?",
        "ask.use it": "Shall I use it?",
        "ask.default": "Shall I go ahead?",
        "ask.several": "Which one should I do, {which}?",
        "ask.several_grammar": "Confirm {which}, or cancel?",
        "ordinal.lead": "First|Second|Third|Fourth",
        "ordinal.which": "the first|the second|the third|the fourth",
        "join.or": " or ",
        "tap": "You'll need to tap that one.",
        # A card left for the screen (#2496): its real reason and the step, said once. A card HQ
        # sent or ran itself is never announced, and one a voice can confirm is never "tapped".
        "announce.nudge": "The message for {title} can't be read out word for word, so send it "
        "from the screen.",
        "announce.session": "The new session in {title} is on your screen.",
        "announce.operation": "{label}, for {title}, is on your screen. {why}",
        "announce.message": "The message to {to} can't be read out word for word, so send it "
        "from the screen.",
        "screen.step": "Confirm it there.",
        "announce.unread": "I couldn't check the card for {title} just now, so look at it on the "
        "screen.",
        "more.on_screen_one": "One more is on your screen.",
        "more.on_screen": "{n} more are on your screen.",
        "default.title": "that session",
        "default.recipient": "your recipient",
        "default.to": "that recipient",
        "default.connector": "the connector",
        "default.change": "change",
        "lead.nudge": "A message to {title}: {text}",
        "lead.message": "A message to {to} on {via}: {text}",
        "lead.session": "A new {noun} in {title}: {brief}",
        # A brief too long to read back word for word (#2008 2c) is summed up by its own first
        # sentence (#2496); without a usable one, the line points at the card.
        "lead.session_summary": "{what} in {title}. In short: {summary}",
        "lead.session_on_card": "{what} in {title}. The whole brief is on the card",
        # A session card that starts skipping permission prompts says so (#2351).
        "lead.skips_prompts": "It skips permission prompts.",
        "what.agent_session": "A new {agent} session",
        "what.session": "A new session",
        "what.kind_agent": "A new {noun} with {agent}",
        "what.kind": "A new {noun}",
        "noun.session": "session",
        "noun.api": "API session",
        "noun.pty": "terminal session",
        "lead.operation": "{label}, for {title}: {effect}",
        "lead.suggest": "I suggest the existing folder {folder}.",
        "lead.changed": "Changed: {line}",
        "reply.not_caught": "Sorry, I didn't catch that. It's still waiting for you.",
        "reply.leave_it": "Okay, I'll leave it.",
        "reply.leave_them": "Okay, I'll leave them.",
        "reply.last_one": "Okay. That was the last one.",
        "reply.one_at_a_time": "I can only do one at a time. {pick}",
        "reply.which_mean": "Which one do you mean?",
        "reply.which_again": "Sorry, which one?",
        "ask.folder": "Which folder: {options}",
        "lead.picked": "In {folder}.",
        "ask.allow_once": "Should I allow it, just this once?",
        "ask.allow_always": "Should I allow it, just this once? Or say always allow, and I'll "
        "{grant}.",
        "reply.always_how": "Say allow for just this once, or always allow for from now on.",
        "ask.refuse_only": "I can only refuse that one by voice. Should I?",
        "ask.send_answer": "Want me to send that answer?",
        "ask.menu": "Which one: {options}",
        "reply.broader": "I can only allow it once by voice. For more than that, use the screen.",
        "reply.no_allow": "I can't allow this one by voice. Should I refuse it?",
        "reply.which_drop": "Which one should I drop?",
        "reply.drop_one_at_a_time": "I can only drop one at a time. {drop}",
        "reply.changed_left": "That one changed in the meantime, so I left it alone.",
        "out.not_through": "That didn't go through. It's still waiting.",
        "out.not_through_status": "That didn't go through ({status}). It's still waiting.",
        "out.accepted": "Okay, it's starting.",
        "out.sent": "Sent.",
        "out.not_sent": "It wasn't sent. The card says why.",
        "out.dismissed": "Dismissed.",
        "out.changed_not_sent": "That one changed in the meantime, so I didn't send it.",
        "final.started": "The session is up.",
        "final.done": "Done.",
        "final.partly_done": "Partly done. The card has the details.",
        "final.failed": "That failed. The card says why.",
        "final.stale": "That card changed, so nothing ran.",
        "final.dismissed": "It was dismissed, so nothing ran.",
        "final.interrupted": "It was interrupted. Check your sessions.",
        "final.unconfirmed": "It may have started, but I couldn't confirm it. Check your sessions.",
        "final.running": "Still running. The card will show when it's done.",
        "final.default": "The card has the result.",
        "message.sent": "Sent.",
        "message.failed": "It wasn't sent. The card says why.",
        "message.stale": "That card changed, so nothing was sent.",
        "message.dismissed": "Dismissed, so nothing was sent.",
        "message.unconfirmed": "It may have been sent, but I couldn't confirm it. Check the chat; "
        "I won't send it again.",
        "message.interrupted": "It may have been sent, but I couldn't confirm it. Check the "
        "chat; I won't send it again.",
        "reason.new_folder": "Its folder doesn't exist yet, and I can't pick a new one by voice.",
        "reason.mission": "Draft missions are confirmed on screen.",
        "reason.team": "A team change is confirmed on screen.",
        "reason.secret": "Secrets are only ever confirmed on screen.",
        "reason.mcp": "MCP servers are only ever set up on screen.",
        "reason.workflow": "A workflow is set up on screen, where it says what it will do.",
        "reason.library": "Library changes are confirmed on screen, where their content is.",
        "reason.too_long": "It's too long to read out in full.",
        "reason.choice": "It needs a choice on screen.",
        "batch.readback": "{kinds}. {question}",
        "batch.both": "Shall I go ahead with both?",
        "batch.all": "Shall I go ahead with all {n}?",
        "batch.skip_both": "Both skip permission prompts.",
        "batch.skip_all": "All of them skip permission prompts.",
        "summary.all_done": "Done, all {n}.",
        "summary.done": "Done.",
        "summary.nothing": "Nothing was done.",
        "summary.stopped": "I stopped there.",
        "summary.on_screen_one": "That one is still on your screen.",
        "summary.on_screen": "Those {n} are still on your screen.",
        "join.and": " and ",
    },
    "de": {
        "ask.send it": "Soll ich das abschicken?",
        "ask.start it": "Soll ich das starten?",
        "ask.save it": "Soll ich das speichern?",
        "ask.do it": "Soll ich loslegen?",
        "ask.use it": "Soll ich den nehmen?",
        "ask.default": "Soll ich loslegen?",
        "ask.several": "Welche soll ich machen, {which}?",
        "ordinal.lead": "Erstens|Zweitens|Drittens|Viertens",
        "ordinal.which": "die erste|die zweite|die dritte|die vierte",
        "join.or": " oder ",
        "tap": "Das musst du selbst antippen.",
        "announce.nudge": "Die Nachricht für {title} kann ich nicht wörtlich vorlesen, schick sie "
        "am Bildschirm ab.",
        "announce.session": "Die neue Session in {title} steht am Bildschirm.",
        "announce.operation": "{label}, für {title}, steht am Bildschirm. {why}",
        "announce.message": "Die Nachricht an {to} kann ich nicht wörtlich vorlesen, schick sie "
        "am Bildschirm ab.",
        "screen.step": "Bestätige es dort.",
        "announce.unread": "Die Karte für {title} konnte ich gerade nicht prüfen, schau sie dir am "
        "Bildschirm an.",
        "more.on_screen_one": "Eine weitere steht am Bildschirm.",
        "more.on_screen": "{n} weitere stehen am Bildschirm.",
        "default.title": "diese Session",
        "default.recipient": "deinen Empfänger",
        "default.to": "diesen Empfänger",
        "default.connector": "den Connector",
        "default.change": "Änderung",
        "lead.nudge": "Eine Nachricht an {title}: {text}",
        "lead.message": "Eine Nachricht an {to} über {via}: {text}",
        "lead.session": "Eine neue {noun} in {title}: {brief}",
        "lead.session_summary": "{what} in {title}. Kurz gesagt: {summary}",
        "lead.session_on_card": "{what} in {title}. Das ganze Briefing steht auf der Karte",
        "lead.skips_prompts": "Sie überspringt Berechtigungsabfragen.",
        "what.agent_session": "Eine neue {agent}-Session",
        "what.session": "Eine neue Session",
        "what.kind_agent": "Eine neue {noun} mit {agent}",
        "what.kind": "Eine neue {noun}",
        "noun.session": "Session",
        "noun.api": "API-Session",
        "noun.pty": "Terminal-Session",
        "lead.operation": "{label}, für {title}: {effect}",
        "lead.suggest": "Ich schlage den vorhandenen Ordner {folder} vor.",
        "lead.changed": "Geändert: {line}",
        "reply.not_caught": "Sorry, das hab ich nicht verstanden. Es wartet noch auf dich.",
        "reply.leave_it": "Okay, ich lass das so.",
        "reply.leave_them": "Okay, ich lass die so.",
        "reply.last_one": "Okay. Das war die letzte.",
        "reply.one_at_a_time": "Ich kann nur eine nach der anderen. {pick}",
        "reply.which_mean": "Welche meinst du?",
        "reply.which_again": "Sorry, welcher?",
        "ask.folder": "Welcher Ordner: {options}",
        "lead.picked": "In {folder}.",
        "ask.allow_once": "Soll ich das erlauben, nur dieses eine Mal?",
        "ask.allow_always": "Soll ich das erlauben, nur dieses eine Mal? Oder sag immer erlauben, "
        "dann gilt ab jetzt: {grant}.",
        "reply.always_how": "Sag erlauben für nur dieses Mal, oder immer erlauben für ab jetzt.",
        "ask.refuse_only": "Das kann ich per Stimme nur ablehnen. Soll ich?",
        "ask.send_answer": "Soll ich die Antwort abschicken?",
        "ask.menu": "Welche: {options}",
        "reply.broader": "Per Stimme kann ich das nur einmal erlauben. Für mehr nimm den "
        "Bildschirm.",
        "reply.no_allow": "Das kann ich per Stimme nicht erlauben. Soll ich es ablehnen?",
        "reply.which_drop": "Welche soll ich verwerfen?",
        "reply.drop_one_at_a_time": "Ich kann nur eine nach der anderen verwerfen. {drop}",
        "reply.changed_left": "Das hat sich inzwischen geändert, also hab ich es gelassen.",
        "out.not_through": "Das hat nicht geklappt. Es wartet noch.",
        "out.not_through_status": "Das hat nicht geklappt ({status}). Es wartet noch.",
        "out.accepted": "Okay, es startet.",
        "out.sent": "Gesendet.",
        "out.not_sent": "Es wurde nicht gesendet. Den Grund siehst du auf der Karte.",
        "out.dismissed": "Verworfen.",
        "out.changed_not_sent": "Das hat sich inzwischen geändert, also hab ich es nicht "
        "gesendet.",
        "final.started": "Die Session läuft.",
        "final.done": "Erledigt.",
        "final.partly_done": "Teilweise erledigt. Die Details stehen auf der Karte.",
        "final.failed": "Das ist fehlgeschlagen. Den Grund siehst du auf der Karte.",
        "final.stale": "Die Karte hat sich geändert, also lief nichts.",
        "final.dismissed": "Sie wurde verworfen, also lief nichts.",
        "final.interrupted": "Das wurde unterbrochen. Schau bei deinen Sessions nach.",
        "final.unconfirmed": "Es ist vielleicht gestartet, aber ich konnte es nicht bestätigen. "
        "Schau bei deinen Sessions nach.",
        "final.running": "Läuft noch. Die Karte zeigt es, wenn es fertig ist.",
        "final.default": "Das Ergebnis steht auf der Karte.",
        "message.sent": "Gesendet.",
        "message.failed": "Es wurde nicht gesendet. Den Grund siehst du auf der Karte.",
        "message.stale": "Die Karte hat sich geändert, also wurde nichts gesendet.",
        "message.dismissed": "Verworfen, also wurde nichts gesendet.",
        "message.unconfirmed": "Sie wurde vielleicht gesendet, aber ich konnte es nicht "
        "bestätigen. Schau im Chat nach; ich sende sie nicht noch mal.",
        "message.interrupted": "Sie wurde vielleicht gesendet, aber ich konnte es nicht "
        "bestätigen. Schau im Chat nach; ich sende sie nicht noch mal.",
        "reason.new_folder": "Der Ordner existiert noch nicht, und einen neuen kann ich per "
        "Stimme nicht auswählen.",
        "reason.mission": "Missions-Entwürfe werden am Bildschirm bestätigt.",
        "reason.team": "Eine Team-Änderung wird am Bildschirm bestätigt.",
        "reason.secret": "Secrets werden nur am Bildschirm bestätigt.",
        "reason.mcp": "MCP-Server werden nur am Bildschirm eingerichtet.",
        "reason.workflow": "Ein Workflow wird am Bildschirm eingerichtet, wo steht, was er tun "
        "wird.",
        "reason.library": "Library-Änderungen werden am Bildschirm bestätigt, wo ihr Inhalt "
        "steht.",
        "reason.too_long": "Das ist zu lang, um es ganz vorzulesen.",
        "reason.choice": "Dafür braucht es eine Auswahl am Bildschirm.",
        "batch.readback": "{kinds}. {question}",
        "batch.both": "Soll ich mit beiden loslegen?",
        "batch.all": "Soll ich mit allen {n} loslegen?",
        "batch.skip_both": "Beide überspringen Berechtigungsabfragen.",
        "batch.skip_all": "Alle überspringen Berechtigungsabfragen.",
        "summary.all_done": "Erledigt, alle {n}.",
        "summary.done": "Erledigt.",
        "summary.nothing": "Es wurde nichts gemacht.",
        "summary.stopped": "Da hab ich aufgehört.",
        "summary.on_screen_one": "Die ist noch am Bildschirm offen.",
        "summary.on_screen": "Die {n} sind noch am Bildschirm offen.",
        "join.and": " und ",
    },
}


def line_lang(lang: object) -> str:
    """The table a call's language reads from: its own when there is one, else English."""
    code = str(lang or "").split("-")[0].lower()
    return code if code in CALL_LINES else "en"


def call_line(key: str, lang: object = None, **fields: object) -> str:
    """One FIXED call sentence in the call's language (#2342), with its fields filled in."""
    table = CALL_LINES[line_lang(lang)]
    text = table.get(key, CALL_LINES["en"][key])
    return text.format(**fields) if fields else text


#: Verbs whose read-back ends on its own question (`CALL_LINES` ``ask.<verb>``, #2342): asked the
#: way a person asks, never an instruction about which words to say. HQ cards are judged (#1715),
#: so any natural yes counts.
_ASK_BY_VERB = frozenset({"send it", "start it", "save it", "do it", "use it"})


def which_of(n: int, lang: object = None) -> str:
    """ "the first or the second", "the first, the second or the third" (#2342); in German
    "die erste oder die zweite"."""
    every = call_line("ordinal.which", lang).split("|")
    names = every[: max(0, min(n, len(every)))]
    if len(names) < 2:
        return names[0] if names else ""
    return ", ".join(names[:-1]) + call_line("join.or", lang) + names[-1]


def or_list(labels: list[str], lang: object = None) -> str:
    """ "X or Y?", "X, Y or Z?": choices offered the way a person offers them (#2342)."""
    items = [str(x).strip().rstrip(".?!") for x in labels if str(x).strip()]
    if not items:
        return ""
    if len(items) == 1:
        return f"{items[0]}?"
    return ", ".join(items[:-1]) + call_line("join.or", lang) + f"{items[-1]}?"


def ordinal_list(labels: list[str]) -> str:
    """ "The first is X, the second is Y and the third is Z.": a list whose reply is still picked
    by its place (the Needs-you grammar, `classify_decision`), read the way a person reads one
    out, never "one, X; two, Y" (#2342)."""
    items = [str(x).strip().rstrip(".") for x in labels if str(x).strip()]
    parts = [f"the {_MENU_ORDINAL_NAMES[i]} is {x}" for i, x in enumerate(items[:5])]
    if not parts:
        return ""
    text = parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + f" and {parts[-1]}"
    return text[0].upper() + text[1:] + "."


#: Verbs that are themselves a confirm phrase of `classify_confirmation`'s grammar.
_GRAMMAR_VERBS = frozenset({"send it", "start it", "do it"})


def grammar_ask(verb: str) -> str:
    """The question for a card the judge does NOT hear (a connector message, #1833; any batch
    holding one): it names a phrase the English grammar accepts, since a bare "yes" there is not
    one (Hermes 8839): "Send it, or cancel?" / "Confirm it, or cancel?"."""
    phrase = verb if verb in _GRAMMAR_VERBS else "confirm it"
    return f"{phrase[0].upper()}{phrase[1:]}, or cancel?"


_NUMBERS = (
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen",
    "nineteen", "twenty",
)  # fmt: skip


_NUMBERS_DE = (
    "null", "eins", "zwei", "drei", "vier", "fünf", "sechs", "sieben", "acht", "neun", "zehn",
    "elf", "zwölf", "dreizehn", "vierzehn", "fünfzehn", "sechzehn", "siebzehn", "achtzehn",
    "neunzehn", "zwanzig",
)  # fmt: skip


def number_word(n: int, lang: object = None) -> str:
    """ "twelve": a count said the way a person says it (digits past twenty), in the call's
    language (#2342)."""
    words = _NUMBERS_DE if line_lang(lang) == "de" else _NUMBERS
    return words[n] if 0 <= n < len(words) else str(n)


#: What a batch read-back calls N cards of one kind (#2389): ``(one, several)``, by the card's
#: operation id, else its kind. Every kind is named, so a riskier card never hides behind
#: "renames"; an operation not listed is named by its own catalog label ("tag changes").
_BATCH_NOUNS = {
    "nudge": ("message", "messages"),
    "session": ("new session", "new sessions"),
    "message": ("message", "messages"),
    "session.rename": ("rename", "renames"),
    "session.archive": ("session to archive", "sessions to archive"),
    "session.unarchive": ("session to unarchive", "sessions to unarchive"),
    "session.close": ("session to close", "sessions to close"),
    "session.move": ("session to move", "sessions to move"),
    "session.tag": ("tag change", "tag changes"),
    "session.color": ("colour change", "colour changes"),
    "project.rename": ("project rename", "project renames"),
    "project.archive": ("project to archive", "projects to archive"),
    "project.unarchive": ("project to unarchive", "projects to unarchive"),
    "project.delete": ("project to delete", "projects to delete"),
    "project.create": ("new project", "new projects"),
    "project.add_folder": ("folder to add", "folders to add"),
    "playbook.create": ("new playbook", "new playbooks"),
    "skill.create": ("new skill", "new skills"),
    "automation.create": ("new automation", "new automations"),
}


#: The same nouns in German (#2342), each ``(one, several)``: "one" carries its own article ("eine
#: Nachricht", "ein neues Projekt"), so a count of one needs no grammatical gender of its own.
_BATCH_NOUNS_DE = {
    "nudge": ("eine Nachricht", "Nachrichten"),
    "session": ("eine neue Session", "neue Sessions"),
    "message": ("eine Nachricht", "Nachrichten"),
    "session.rename": ("eine Umbenennung", "Umbenennungen"),
    "session.archive": ("eine Session zum Archivieren", "Sessions zum Archivieren"),
    "session.unarchive": ("eine Session zum Wiederherstellen", "Sessions zum Wiederherstellen"),
    "session.close": ("eine Session zum Schließen", "Sessions zum Schließen"),
    "session.move": ("eine Session zum Verschieben", "Sessions zum Verschieben"),
    "session.tag": ("eine Tag-Änderung", "Tag-Änderungen"),
    "session.color": ("eine Farbänderung", "Farbänderungen"),
    "project.rename": ("eine Projekt-Umbenennung", "Projekt-Umbenennungen"),
    "project.archive": ("ein Projekt zum Archivieren", "Projekte zum Archivieren"),
    "project.unarchive": ("ein Projekt zum Wiederherstellen", "Projekte zum Wiederherstellen"),
    "project.delete": ("ein Projekt zum Löschen", "Projekte zum Löschen"),
    "project.create": ("ein neues Projekt", "neue Projekte"),
    "project.add_folder": ("ein Ordner zum Hinzufügen", "Ordner zum Hinzufügen"),
    "playbook.create": ("ein neues Playbook", "neue Playbooks"),
    "skill.create": ("ein neuer Skill", "neue Skills"),
    "automation.create": ("eine neue Automation", "neue Automationen"),
}


def batch_group(card: dict) -> str:
    """The kind a batch read-back and summary count a card under: its operation, else its kind."""
    return str(card.get("op") or card.get("kind") or "")


def _batch_part(card: dict, n: int, lang: object = None) -> str:
    """ "twelve renames", "one new session"; in German "zwölf Umbenennungen", "eine neue
    Session"."""
    label = " ".join(str(card.get("label") or "").split())[:40].lower()
    if line_lang(lang) == "de":
        one, several = _BATCH_NOUNS_DE.get(batch_group(card), ("", ""))
        if not one:
            one, several = (
                (f"eine Änderung ({label})", f"Änderungen ({label})")
                if label
                else ("eine Änderung", "Änderungen")
            )
        return one if n == 1 else f"{number_word(n, lang)} {several}"
    one, several = _BATCH_NOUNS.get(batch_group(card), ("", ""))
    if not one:
        one, several = (f"{label} change", f"{label} changes") if label else ("change", "changes")
    return f"{number_word(n)} {one if n == 1 else several}"


def _and_list(parts: list[str], lang: object = None) -> str:
    return (
        parts[0]
        if len(parts) == 1
        else ", ".join(parts[:-1]) + call_line("join.and", lang) + parts[-1]
    )


def batch_kinds(cards: list[dict], lang: object = None) -> str:
    """ "Twelve renames", "Three renames and two sessions to archive": every kind of a batch, in
    the order the cards came, each with its count (#2389), in the call's language (#2342)."""
    groups: dict[str, list[dict]] = {}
    for c in cards:
        groups.setdefault(batch_group(c), []).append(c)
    text = _and_list([_batch_part(g[0], len(g), lang) for g in groups.values()], lang)
    return text[0].upper() + text[1:]


def batch_question(n: int, lang: object = None) -> str:
    """The question a batch read-back ends on (#2389): "Shall I go ahead with all twelve?". It
    shares no three-word run with the replies it invites ("do them all", "yes, all of them"), so
    the echo cut (`strip_echo`) never takes a quick answer for HQ's own words."""
    if n == 2:
        return call_line("batch.both", lang)
    return call_line("batch.all", lang, n=number_word(n, lang))


def batch_readback(cards: list[dict], lang: object = None) -> str:
    """The read-back of two or more JUDGED cards (#2389): their count and what they do, in ONE
    sentence, never each card word for word (the operator, #2070 141364). The cards' own texts are
    on the screen, and the judge is shown each card's descriptors as data (`voice_judge`).

    A batch whose every card starts a session skipping permission prompts says so before its
    question (#2351): what is heard is what launches. A MIXED batch is never read short
    (`readback`), so each card's own line carries its disclosure."""
    question = batch_question(len(cards), lang)
    if all(c.get("bypass") is True for c in cards):
        skip = call_line("batch.skip_both" if len(cards) == 2 else "batch.skip_all", lang)
        question = f"{skip} {question}"
    return call_line(
        "batch.readback",
        lang,
        kinds=batch_kinds(cards, lang),
        question=question,
    )


def readback(cards: list[dict], *, judged: bool = True, lang: object = None) -> str:
    """The fixed read-back that arms a challenge: what each card does, then ONE plain question
    (#2342): "Want me to send it?", never "Say confirm to …". ``judged``: whether the reply goes to
    the judge (#1715, every card of `voice_calls.JUDGED_KINDS`); otherwise the question names a
    phrase the grammar accepts, so the answer it invites is one the call can take. That grammar is
    English, so a question that names its phrases stays English whatever ``lang`` is (on a call in
    another language such cards are read for the screen instead, `readback_screen_only`). Two or
    more judged cards are read back SHORT (`batch_readback`, #2389), unless only SOME of them skip
    permission prompts (#2351): then each card is read with its own line, which says so."""
    if not cards:
        return ""
    if judged and len(cards) > 1 and not any(c.get("ask") for c in cards):
        skipping = {c.get("bypass") is True for c in cards}
        if len(skipping) == 1:
            return batch_readback(cards, lang)
    if len(cards) == 1:
        c = cards[0]
        if c.get("ask"):  # a Needs-you item decided by its own words (#1681 P2)
            return f"{c['line']} {c['ask']}"
        verb = c.get("verb") or ""
        if not judged:
            return f"{c['line']} {grammar_ask(verb)}"
        key = f"ask.{verb}" if verb in _ASK_BY_VERB else "ask.default"
        return f"{c['line']} {call_line(key, lang)}"
    if not judged:
        parts = [f"{_ORDINAL_WORDS[i].capitalize()}: {c['line']}" for i, c in enumerate(cards)]
        return " ".join(parts) + f" Confirm {which_of(len(cards))}, or cancel?"
    leads = call_line("ordinal.lead", lang).split("|")
    parts = [f"{leads[i]}: {c['line']}" for i, c in enumerate(cards)]
    return " ".join(parts) + " " + call_line("ask.several", lang, which=which_of(len(cards), lang))


def readback_screen_only(cards: list[dict], lang: object = None) -> str:
    """The read-back of cards that are NOT judged (#1715: Needs-you decisions, picks) on a call
    whose language the English matcher does not cover: what each card does, confirmed on the
    screen only. HQ cards are judged in any language and never read this way. (English: HQ
    answers in the call's language, but this fixed line stays short and plain.)"""
    if not cards:
        return ""
    parts = [c["line"] for c in cards]
    return " ".join(parts) + " " + call_line("tap", lang)


def batch_summary(
    *,
    total: int,
    done: int = 0,
    running: int = 0,
    failed: int = 0,
    unknown: int = 0,
    skipped: int = 0,
    stopped: int = 0,
    on_screen: int = 0,
    lang: object = None,
) -> str:
    """The ONE line a batch ends on (#2389), from its counted results: what was done, what is
    still running, what failed, what can't be told, what the Commander tapped themselves and what
    was not attempted once they spoke. ``on_screen``: of the failed and unknown cards, those the
    store says are STILL pending, re-read just before this line; only they are said to be on the
    screen. A FIXED sentence: counts only, never a card's text."""
    if total > 1 and done == total:
        return call_line("summary.all_done", lang, n=number_word(total, lang))
    if total == 1 and done == 1:
        return call_line("summary.done", lang)
    table = _SUMMARY_DE if line_lang(lang) == "de" else _SUMMARY_EN
    counts = (done, running, failed, unknown, skipped, stopped)
    clauses = [
        (one if n == 1 else several).format(n=number_word(n, lang))
        for n, (one, several) in zip(counts, table, strict=True)
        if n
    ]
    if not clauses:
        return call_line("summary.nothing", lang)
    text = _and_list(clauses, lang)
    out = [text[0].upper() + text[1:] + "."]
    if stopped:
        out.append(call_line("summary.stopped", lang))
    if on_screen == 1:
        out.append(call_line("summary.on_screen_one", lang))
    elif on_screen > 1:
        out.append(call_line("summary.on_screen", lang, n=number_word(on_screen, lang)))
    return " ".join(out)


#: A batch summary's clauses (#2389), ``(one, several)`` in the order done, still running, failed,
#: can't tell, tapped already, not started; German in #2342.
_SUMMARY_EN = (
    ("one done", "{n} done"),
    ("one still running", "{n} still running"),
    ("one didn't go through", "{n} didn't go through"),
    ("one I can't tell yet", "{n} I can't tell yet"),
    ("one you'd tapped already", "{n} you'd tapped already"),
    ("one not started", "{n} not started"),
)
_SUMMARY_DE = (
    ("eine erledigt", "{n} erledigt"),
    ("eine läuft noch", "{n} laufen noch"),
    ("eine hat nicht geklappt", "{n} haben nicht geklappt"),
    ("bei einer weiß ich es noch nicht", "bei {n} weiß ich es noch nicht"),
    ("eine hattest du schon angetippt", "{n} hattest du schon angetippt"),
    ("eine nicht gestartet", "{n} nicht gestartet"),
)
