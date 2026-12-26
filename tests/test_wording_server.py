"""The wording style's military terms in the server's own strings (#2551 W4, #2662 P2).

A neutral brand shows no "Commander", "General(s)", "deck" or "tactical" (``docs/wording.md``,
the terms of ``web/src/lib/i18n/wording.terms.json``). The SPA's ratchet counts the catalogs and
the SPA's source (``wording.ratchet.test.ts``); this one counts the server's non-docstring string
literals per module, the way ``test_brand_product.py`` counts "BattleLab", in two baselines:

- ``operator``: copy a person reads (a card's reason, a route's answer, a spoken line). It is zero
  and stays zero: such a string is a catalog message with a ``_neutral`` sibling
  (``i18n.t(i18n.SOURCE, "server.…")``), or renders ``{user}`` from the brand's style.
- ``model``: text written for HQ's model or an agent (tool descriptions and results, refusals,
  prompt fragments, MCP instructions). It may only go down; rendering it through ``{user}`` takes
  it to zero in a later PR. A module is ``model`` only when it is listed in :data:`MODEL` with why.

Lower a count when you remove one: ``WORDING_SERVER_BASELINE_WRITE=1`` writes the baseline.
"""

from __future__ import annotations

import ast
import json
import os
import re
from pathlib import Path

import pytest

from agent_sessions import brand, hq_calls_settings, i18n, prompts

SRC = Path(brand.__file__).parent
REPO = Path(__file__).resolve().parent.parent  # the checkout, also when SRC is a wheel
TERMS = json.loads(
    (REPO / "web" / "src" / "lib" / "i18n" / "wording.terms.json").read_text(encoding="utf-8")
)["en"]
TERM = re.compile("|".join(TERMS))
BASELINE = Path(__file__).with_name("wording_server_baseline.json")

#: Not counted at all, and why.
EXEMPT = {
    # W3: the Generals package keeps its names and characters ("General Hana Seo").
    "hq_contacts.py": "the Generals package's names and characters",
    # Phrases the speech conformance check speaks and hears; never shown to anyone.
    "speech_conformance.py": "test phrases for the speech endpoints",
    # The brand reference (`FIELDS` notes, rendered into docs/whitelabel.md, BattleLab's own docs
    # and their vocabulary) and the pack CLI's stderr. Settings → Brand shows none of them.
    "brand.py": "the brand reference docs and the pack CLI, not app copy",
}

#: The battlelab style's own words, by whole value: what the style renders, so a neutral brand
#: never reads them (`prompts._render`, `hq_calls_settings.preview_contact_line`).
STYLE_WORDS: dict[str, set[str]] = {
    "prompts.py": {
        *prompts._USER_WORDS["battlelab"],
        prompts._ADDRESS_BATTLELAB,
        prompts._ADDRESS_BATTLELAB_NAMED,
        "Commander",  # `_form_of_address`: the battlelab style's {hail}
    },
    "hq_calls_settings.py": {hq_calls_settings.PREVIEW_CONTACT_LINES["en"][0]},
}

#: A whole string that uses a term in its plain sense: the General settings section.
PLAIN = {"General"}

#: Modules whose remaining terms are written for HQ's model or an agent, and why.
MODEL = {
    "ask_calendar.py": "HQ's calendar tool: descriptions and refusals",
    "ask_docs.py": "HQ's manual tool: how it frames manual text",
    "ask_drive.py": "HQ's drive cards: why one is not staged, said to HQ",
    "ask_followups.py": "HQ's follow-up tool: descriptions and refusals",
    "ask_mcp.py": "HQ's MCP tool: a refusal",
    "ask_mission.py": "the plan_mission note in HQ's prompt",
    "ask_orchestrator.py": "HQ's tool descriptions, tool results and prompt notes",
    "ask_proposals.py": "a refusal only HQ's own in-process call gets",
    "ask_screen.py": "HQ's screen tool: a refusal",
    "ask_shell.py": "HQ's command tools: descriptions and notes",
    "ask_storage.py": "HQ's storage tool: refusals",
    "connector_imap.py": "a refusal HQ's mail tool returns",
    "connectors/hq.py": "HQ's mail tools: notes and refusals",
    "connectors/hq_calendar.py": "HQ's calendar tools: notes and refusals",
    "hq_batches.py": "the reports and open questions noted in HQ's prompt",
    "hq_initiative_turns.py": "the note a turn HQ started itself answers (trigger, scope, mail)",
    "hq_learning.py": "HQ's learn tool: description and refusals",
    "hq_mail_limit.py": "the mail limit as HQ is told it (you started this turn yourself)",
    "hq_manager.py": "HQ's subagent manager notes",
    "hq_proactive.py": "the note a turn HQ started to look for ways to help answers",
    "hq_report_mcp.py": "the hq_report MCP tool's instructions and results, for an agent",
    "hq_routing.py": "HQ's routing tools: description and notes",
    "hq_rules.py": "the standing_rules note in HQ's prompt",
    "hq_safeguards.py": "the ask_me_before note in HQ's prompt",
    "hq_shell.py": "HQ's command tool: why a command holding a secret is refused",
    "share_guardrails.py": "a share's guardrails note, sent to the agent",
    "skill_repo.py": "HQ's skill import: refusals",
    "voice_judge.py": "the call judges' prompts: what the operator said, quoted",
}


def _strings(tree: ast.AST):
    docs = set()
    for node in ast.walk(tree):
        body = getattr(node, "body", None)
        if (
            isinstance(node, ast.Module | ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef)
            and body
            and isinstance(body[0], ast.Expr)
            and isinstance(body[0].value, ast.Constant)
        ):
            docs.add(id(body[0].value))
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docs:
            yield node.value


def count(text: str) -> int:
    return 0 if text.strip() in PLAIN else len(TERM.findall(text))


def _counts() -> dict[str, dict[str, int]]:
    out: dict[str, dict[str, int]] = {"operator": {}, "model": {}}
    for path in sorted(SRC.rglob("*.py")):
        rel = path.relative_to(SRC).as_posix()
        if rel in EXEMPT:
            continue
        style = STYLE_WORDS.get(rel, set())
        tree = ast.parse(path.read_text(encoding="utf-8"))
        n = sum(count(s) for s in _strings(tree) if s not in style)
        if n:
            out["model" if rel in MODEL else "operator"][rel] = n
    return out


def test_the_counter_sees_strings_never_docstrings_or_names():
    code = (
        '"""The Commander."""\n'
        "Commander = 1\n"
        'a = "the Commander took it"  # the Commander\n'
        'b = f"{x}, Commander, the Generals and a General on deck"\n'
        'c = "General"\n'
        'd = "decking the tactically hq-generals onlyGenerals"\n'
    )
    assert sum(count(s) for s in _strings(ast.parse(code))) == 5


def test_no_operator_copy_on_the_server_names_a_military_term():
    now = _counts()["operator"]
    assert not now, (
        f"copy a person reads names a military term: {now}. Say it with a catalog message and "
        "its _neutral sibling (i18n.t(i18n.SOURCE, 'server.…')), or {user}; or, if only HQ's "
        "model or an agent reads it, list the module in MODEL with why (#2662)."
    )


def test_model_text_naming_a_term_only_goes_down():
    now = _counts()["model"]
    if os.environ.get("WORDING_SERVER_BASELINE_WRITE") == "1":
        BASELINE.write_text(
            json.dumps({"operator": {}, "model": now}, indent=1, sort_keys=True) + "\n", "utf-8"
        )
        pytest.skip("baseline written")
    base = json.loads(BASELINE.read_text(encoding="utf-8"))
    assert base["operator"] == {}
    grew = {m: (base["model"].get(m, 0), n) for m, n in now.items() if n > base["model"].get(m, 0)}
    assert not grew, f"more military terms in model text (baseline, now): {grew}; say {{user}}"
    shrank = {m: (n, now.get(m, 0)) for m, n in base["model"].items() if now.get(m, 0) < n}
    assert not shrank, (
        f"fewer terms than the baseline (baseline, now): {shrank}; lower "
        f"{BASELINE.name} with WORDING_SERVER_BASELINE_WRITE=1"
    )


def test_every_listed_module_exists_and_still_needs_its_entry():
    now = _counts()
    for rel in (*EXEMPT, *STYLE_WORDS, *MODEL):
        assert (SRC / rel).is_file(), rel
    assert set(MODEL) == set(now["model"]), "MODEL lists exactly the modules with model text left"
    for rel, words in STYLE_WORDS.items():
        texts = set(_strings(ast.parse((SRC / rel).read_text(encoding="utf-8"))))
        assert words <= texts, (rel, words - texts)


# --- the converted strings ------------------------------------------------------------------

#: Every server message this PR moved, its stock English unchanged.
CONVERTED = {
    "server.driver.takenOver": "the Commander took this session over",
    "server.driver.movedTakenOver": "the Commander took it over",
    "server.hq.stoppedTask": "the Commander stopped this task, so HQ did not run this",
    "server.hq.authorityAsks": "the Commander's Authority setting asks first for this",
    "server.hq.authorityChangedQuestion": (
        "the Commander changed the Authority setting during this question"
    ),
    "server.hq.authorityChangedTurn": (
        "the Commander changed the Authority setting during this turn"
    ),
    "server.hq.signedOut": "the Commander signed out after this question began",
    "server.hq.initiativeChanged": (
        "the Commander changed what HQ may do on its own during this turn"
    ),
    "server.hq.instructionChanged": (
        "the Commander changed, paused or removed this instruction during this turn"
    ),
    "server.hq.proactiveChanged": (
        "the Commander changed how HQ looks for ways to help during this turn"
    ),
    "server.hq.paused": (
        "HQ is paused, so it does nothing on its own until the Commander resumes it"
    ),
    "server.hq.commandStopped": "stopped by the Commander",
    "server.hq.subagentStopped": "not started: the Commander stopped this task",
    "server.hq.subagentDismissed": "the Commander dismissed its card",
    "server.hq.subagentCardWaits": "its card waits for the Commander",
    "server.hq.subagentCancelled": "cancelled by the Commander",
    "server.hq.supersededByMessage": (
        "superseded by a message HQ sent on the Commander's instruction"
    ),
    "server.actions.interruptOperatorOnly": "only the Commander's instruction stops a running turn",
}


@pytest.fixture
def style(tmp_path, monkeypatch):
    """Run under a brand in ``battlelab`` or ``neutral`` wording."""
    from agent_sessions import brand_store

    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()

    def use(wording: str) -> brand.Brand:
        return brand_store.save(
            {
                "id": "northwind",
                "name": "Northwind Ops",
                "links": {"source_url": "https://git.northwind.example/ops"},
                "wording": {"style": wording},
            }
        ).brand

    yield use
    brand.reset()


@pytest.fixture
def stock(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield brand.current()
    brand.reset()


@pytest.mark.parametrize("key", sorted(CONVERTED))
def test_the_stock_english_is_unchanged(key, stock):
    assert i18n.t(i18n.SOURCE, key) == CONVERTED[key]


@pytest.mark.parametrize("key", sorted(CONVERTED))
def test_a_neutral_brand_reads_no_military_term(key, style):
    style("neutral")
    for lang in i18n.shipped():
        said = i18n.t(lang, key)
        assert said != key and not TERM.search(said), (lang, said)
    assert "the operator" in i18n.t(i18n.SOURCE, key)


def test_the_reasons_follow_the_style_where_they_are_said(style):
    from agent_sessions import (
        ask_drive,
        hq_authority,
        hq_safeguards,
        hq_subagents,
        session_driver,
    )

    style("battlelab")
    assert session_driver.taken_over() == session_driver.TAKEN_OVER
    assert hq_authority.stopped_reason() == hq_authority.STOPPED_REASON
    assert hq_safeguards.pause_reason() == hq_safeguards.PAUSE_REASON
    assert hq_subagents.stopped_reason() == hq_subagents.STOPPED_REASON
    assert ask_drive.moved("commander") == "the Commander took it over"
    style("neutral")
    said = [
        session_driver.taken_over(),
        hq_authority.stopped_reason(),
        hq_safeguards.pause_reason(),
        hq_subagents.stopped_reason(),
        hq_subagents.dismissed_reason(),
        hq_subagents.card_waits_reason(),
        hq_subagents.cancelled_by_operator(),
        ask_drive.moved("commander"),
    ]
    assert all(not TERM.search(s) for s in said), said
    assert session_driver.taken_over() == "the operator took this session over"


def test_the_prompt_list_names_the_operator_in_the_brands_style(style):
    style("battlelab")
    rows = {r["id"]: r for r in prompts.catalog()}
    assert rows["hq_call_interject"]["label"] == "HQ — the Commander speaks while HQ works"
    assert "the Commander's own words" in rows["hq_call_end"]["description"]
    style("neutral")
    rows = {r["id"]: r for r in prompts.catalog()}
    assert rows["hq_call_interject"]["label"] == "HQ — the operator speaks while HQ works"
    for p in prompts.REGISTRY:
        if p.id.startswith("hq_persona_"):
            continue  # a General's own row names the General (W3)
        r = rows[p.id]
        assert not TERM.search(r["label"] + r["description"]), r["id"]
        assert "{user}" not in r["label"] + r["description"], r["id"]


def test_a_call_before_its_greeting_addresses_the_operator_in_the_style(style):
    style("battlelab")
    assert prompts.style_address() == "Commander"
    style("neutral")
    assert prompts.style_address() is None


def test_a_pause_reads_as_the_pause_in_either_style(style):
    # HQ on its own tells the bell why it held a turn: the pause is its own message whichever
    # style said it, also one given before the brand changed.
    from agent_sessions import hq_initiative_turns, hq_safeguards

    style("battlelab")
    stock = hq_safeguards.pause_reason()
    style("neutral")
    for said in (stock, hq_safeguards.pause_reason()):
        assert hq_safeguards.is_pause_reason(said)
        held = hq_initiative_turns._held_reason(said)
        assert getattr(held, "id", None) == "notifications.hqInitiative.heldPaused"
    assert not hq_safeguards.is_pause_reason(hq_safeguards.UNREADABLE_REASON)
