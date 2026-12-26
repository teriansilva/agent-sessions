"""#2464 — the spoken register reaches every prompt whose answer is spoken, and its measurement
counts what it claims to.

#2339 asked HQ for a spoken register "now and then, where a person would"; the model never did
it (0 of 25 answers hesitated on the live model, 2 of 243 in a week of call records). The
paragraph is now concrete and ONE constant shared by `hq_call`, `hq_call_detailed` and
`session_call`. `scripts/voice-register-corpus` measures it on the live model; CI pins that
script's counters against hand-marked answers, and that an install which saved the old default
gets the new one.
"""

from __future__ import annotations

import dataclasses
import hashlib
import importlib.machinery
import importlib.util
import json
from pathlib import Path

import pytest

from agent_sessions import prompts

ROOT = Path(__file__).resolve().parent.parent
CORPUS = json.loads((ROOT / "tests" / "fixtures" / "voice_register_corpus.json").read_text())
SPOKEN = ("hq_call", "hq_call_detailed", "session_call")
#: The defaults before #2464, by prompt.
OLD = {
    "hq_call": "2c308644489404c253ff8ce497f47ad98c014ed96a2f075990c7beaf98117762",
    "hq_call_detailed": "d351302802698df333c750ea542a5baa3683c5b66e9f9bc53e21ad6c23007572",
    "session_call": "f48405c968be4bd22e4297d1ad64c36b989fb21d907b8ebd5e333ed9f548ca2b",
}


def _script():
    path = str(ROOT / "scripts" / "voice-register-corpus")
    loader = importlib.machinery.SourceFileLoader("voice_register_corpus", path)
    spec = importlib.util.spec_from_loader("voice_register_corpus", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


corpus = _script()


# --- the prompts ---------------------------------------------------------------------------------


@pytest.mark.parametrize("pid", SPOKEN)
def test_every_spoken_prompt_carries_the_one_register_paragraph(pid):
    text = prompts.get(pid).default
    assert text.count(prompts._SPOKEN_REGISTER) == 1
    flat = " ".join(text.split())
    for needle in (
        "do that in most answers, never the same one as in your last answer",
        "in most answers of two sentences or more, hesitate or correct yourself once",
        "never more than one in an answer",
        "This is how it sounds:",
        "no colons, no semicolons",
    ):
        assert needle in flat, needle


@pytest.mark.parametrize("pid", ["hq_call", "hq_call_detailed"])
def test_hq_never_hesitates_in_text_that_is_sent_read_back_or_a_goodbye(pid):
    flat = " ".join(prompts.get(pid).default.split())
    assert (
        "Never a hesitation in a card's text, brief or message, in a question's options or in a "
        "goodbye." in flat
    )
    assert "Now and then, where a person would" not in flat  # #2339's wording: read as optional


def test_a_session_hesitates_only_in_its_spoken_answer():
    flat = " ".join(prompts.get("session_call").default.split())
    assert "That spoken answer, and only it:" in flat
    assert "Never a hesitation in code, files, commits or anything you write for the chat." in flat


@pytest.mark.parametrize("pid", SPOKEN)
def test_the_default_before_2464_is_retired(pid):
    assert OLD[pid] in prompts.get(pid).retired_defaults
    assert hashlib.sha256(prompts.get(pid).default.encode()).hexdigest() != OLD[pid]


def test_an_install_that_saved_the_old_default_gets_the_new_register(tmp_home, monkeypatch):
    """The operator's `hq_call` was the old default, byte for byte, saved as an override: without
    this the new register would never have reached their calls. An edit of theirs stays."""
    old = "The old call prompt, exactly as it shipped."
    was = prompts.get("hq_call")
    retired = frozenset({*was.retired_defaults, hashlib.sha256(old.encode()).hexdigest()})
    p = dataclasses.replace(was, retired_defaults=retired)
    monkeypatch.setitem(prompts._BY_ID, "hq_call", p)
    monkeypatch.setattr(
        prompts, "REGISTRY", tuple(p if q.id == p.id else q for q in prompts.REGISTRY)
    )
    prompts.set_value("hq_call", old)
    assert prompts.effective("hq_call") == prompts._render(p.default, prompts.STOCK)
    assert prompts.is_default("hq_call")
    prompts.set_value("hq_call", old + " Be brief.")
    assert prompts.effective("hq_call") == old + " Be brief."


# --- the corpus and its counters -----------------------------------------------------------------


@pytest.mark.parametrize("sample", CORPUS["samples"], ids=lambda s: s["text"][:32])
def test_the_counters_agree_with_the_hand_marked_samples(sample):
    text = sample["text"]
    assert corpus.reaction(text) == sample["reaction"]
    assert corpus.hesitations(text, sample["lang"]) == sample["hesitations"]
    assert corpus.written(text) is sample["written"]
    assert corpus.sentences(text) == sample["sentences"]


def test_an_opening_hm_is_a_reaction_and_a_german_um_is_a_word():
    assert corpus.reaction("Hm, ich würde warten.") == "hm"
    assert corpus.hesitations("Hm, ich würde warten.") == 0
    assert corpus.hesitations("Sie braucht deine Freigabe, um npm test auszuführen.") == 0
    assert corpus.hesitations("It's idle, and, um, it just added tests.") == 1


def test_the_german_pronoun_er_is_no_hesitation():
    """Review 9329 on #2465: "Er arbeitet an den Tests." counted as an English "er"."""
    german = "Er arbeitet an den Tests. Sie sind noch rot."
    assert corpus.hesitations(german, "de") == 0
    assert corpus.hesitations(german) == 0  # nor without a language
    assert corpus.hesitations("Die Session läuft, und, äh, er ist noch rot.", "de") == 1
    assert corpus.hesitations("It's, er, still running.", "en") == 1
    rows = [{"conv": 0, "lang": "de", "text": german}, {"conv": 0, "lang": "de", "text": german}]
    assert corpus.summary(rows)["hesitation"] == 0.0


def test_the_corpus_has_enough_conversations_in_both_languages():
    convs = CORPUS["conversations"]
    assert {c["lang"] for c in convs} == {"en", "de"}
    assert sum(len(c["turns"]) for c in convs) >= 40
    assert all(len(c["turns"]) >= 3 for c in convs)  # later answers see earlier ones


def _rows(texts, conv=0):
    return [{"conv": conv, "text": t} for t in texts]


def test_the_summary_counts_long_answers_and_the_same_opener_run():
    rows = _rows(
        [
            "Right, that's running. It's, uh, nearly done.",
            "Right, five are open. One is red.",
            "Right, I'd wait. It's still red.",
            "Yes.",
        ]
    )
    s = corpus.summary(rows)
    assert (s["answers"], s["long"]) == (4, 3)
    assert s["reaction"] == 1.0 and round(s["hesitation"], 2) == 0.33
    assert s["same_opener_run"] == 3
    assert any("3 times in a row" in m for m in corpus.misses(s))
    # The same opener in ANOTHER conversation is no run.
    split = [*_rows([rows[0]["text"]], 0), *_rows([rows[1]["text"]], 1)]
    assert corpus.summary(split)["same_opener_run"] == 1


def test_the_bounds_name_what_is_outside_them():
    flat = _rows(["Billing is running. Five are open; one is red."] * 4)
    out = corpus.misses(corpus.summary(flat))
    assert any(m.startswith("reaction") for m in out)
    assert any(m.startswith("hesitation") for m in out)
    assert any(m.startswith("colon or semicolon") for m in out)
    twice = _rows(["Right, it's, uh, running. I'd, uh, wait."])
    assert any("hesitates 2 times" in m for m in corpus.misses(corpus.summary(twice)))
