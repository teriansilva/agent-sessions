"""Text the server writes for HQ's model or an agent names the operator through ``{user}`` (#2551
W4, #2662 decision 1): "the Commander" in the ``battlelab`` style, "the operator" in ``neutral``,
English only, rendered at use by ``prompts.for_model`` from the brand of that moment, and never
from a value's text. ``test_wording_server.py`` counts what is left; this pins the rendering."""

from __future__ import annotations

import ast
import dataclasses
import json
import re
from pathlib import Path

import pytest

from agent_sessions import ask_orchestrator, brand, prompts

TERMS = re.compile(r"\bCommanders?\b|\bGenerals?\b|\b[Dd]ecks?\b|\b[Tt]actical\b")


@pytest.fixture
def styled(monkeypatch):
    stock = brand.current()

    def use(wording: str, name: str = brand.BUILTIN_NAME) -> None:
        snapshot = dataclasses.replace(stock, wording=wording, name=name)
        monkeypatch.setattr(brand, "current", lambda: snapshot)

    return use


def test_the_user_is_the_commander_or_the_operator_by_style(styled):
    text = "{User} asked; tell {user} what {product} did with {user}'s {what}."
    styled("battlelab")
    assert prompts.for_model(text) == (
        "The Commander asked; tell the Commander what BattleLab did with the Commander's {what}."
    )
    styled("neutral", "Northwind Ops")
    assert prompts.for_model(text) == (
        "The operator asked; tell the operator what Northwind Ops did with the operator's {what}."
    )


def test_only_the_three_tokens_render_and_text_without_them_is_returned_as_is(styled):
    styled("neutral")
    text = '{"answer": "<reply>"} {address} {hail} {name} {users} { user }'
    assert prompts.for_model(text) == text
    plain = "no braces at all"
    assert prompts.for_model(plain) is plain


def test_a_value_filled_in_with_the_template_is_never_rendered(styled):
    # The contract: the template's tokens and its values go in in one pass.
    styled("neutral")
    said = prompts.for_model_format("While you worked, {user} added: {words}", words="{user}")
    assert said == "While you worked, the operator added: {user}"


def test_the_tree_is_rendered_into_a_copy(styled):
    styled("neutral")
    spec = {"a": ["{user}", {"b": "{User}"}], "n": 3, "t": ("{product}",)}
    out = prompts.for_model_tree(spec)
    assert out == {"a": ["the operator", {"b": "The operator"}], "n": 3, "t": [brand.BUILTIN_NAME]}
    assert spec["a"][0] == "{user}" and spec["a"][1]["b"] == "{User}"


def test_the_brand_is_read_at_use_not_at_import(styled):
    styled("battlelab")
    assert "the Commander" in prompts.for_model(ask_orchestrator.STOPPED_TURN_NOTE)
    styled("neutral")
    assert prompts.for_model(ask_orchestrator.STOPPED_TURN_NOTE) == (
        "[Stopped by the operator before HQ answered.]"
    )


@pytest.mark.parametrize("via", [None, "call", "card", "initiative"])
def test_a_neutral_brand_offers_hq_tools_that_name_no_military_term(styled, via):
    styled("neutral")
    specs = json.dumps(ask_orchestrator.tool_specs(via, proactive=via == "initiative"))
    assert not TERMS.findall(specs)
    assert "{user}" not in specs and "{User}" not in specs
    styled("battlelab")
    stock = json.dumps(ask_orchestrator.tool_specs(via, proactive=via == "initiative"))
    assert "the Commander" in stock and "{user}" not in stock


def test_the_mcp_servers_are_told_the_style_and_a_stock_one_keeps_its_env(styled):
    from agent_sessions import agent_tools, memory_mcp

    styled("battlelab")
    assert memory_mcp.WORDING_ENV not in agent_tools._with_base_env({})
    styled("neutral")
    assert agent_tools._with_base_env({})[memory_mcp.WORDING_ENV] == "neutral"


@pytest.mark.parametrize("wording", ["battlelab", "neutral"])
def test_the_report_tool_names_the_operator_in_the_style_it_was_started_with(wording):
    # The tool's process never loads the brand: it reads the style the launch passed.
    import os
    import subprocess
    import sys

    from agent_sessions import memory_mcp

    env = {k: v for k, v in os.environ.items() if k != memory_mcp.WORDING_ENV}
    if wording == "neutral":
        env[memory_mcp.WORDING_ENV] = "neutral"
    code = (
        "import json, agent_sessions.hq_report_mcp as m; "
        "print(json.dumps([m.INSTRUCTIONS, m.TOOLS, m.DONE]))"
    )
    out = subprocess.run(
        [sys.executable, "-c", code], env=env, capture_output=True, text=True, check=True
    ).stdout
    if wording == "neutral":
        assert not TERMS.findall(out) and "the operator follows this session" in out
    else:
        assert "the Commander follows this session" in out and "operator" not in out
    assert "{user}" not in out


def test_hqs_standing_rules_are_its_own_note_in_either_style(styled):
    from agent_sessions import hq_rules, share_guardrails

    rules = hq_rules.Rules(items=[{"slug": "a", "title": "t", "text": "Be brief.", "revision": 1}])
    notes = []
    for wording in ("battlelab", "neutral"):
        styled(wording)
        notes.append(hq_rules.preamble(rules))
    assert notes[0].startswith("[Standing rules from the Commander: a note for you only]")
    assert notes[1].startswith("[Standing rules from the operator: a note for you only]")
    assert not TERMS.findall(notes[1])
    # Whichever style wrote it, it is HQ's note, never a shared user's.
    assert not any(share_guardrails.from_shared_user(n) for n in notes)
    assert share_guardrails.from_shared_user(
        share_guardrails.preamble("", via=share_guardrails.VIA_PUBLIC_LINK)
    )


# --- for_model is no way around the prompt registry (docs/invariants/prompt-registry.md) --------

_RENDERERS = {"for_model", "for_model_tree", "_m", "for_model_format", "_fm"}
_REGISTRY_READS = {"effective", "effective_set", "editable"}


def _name(func: ast.expr) -> str:
    return func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")


def test_a_rendered_text_is_never_a_system_prompt(styled):
    # The wire guarantee itself: `_post_chat` admits only what the registry can produce, so a
    # text through for_model is refused as a system message however it was built.
    from agent_sessions import review

    styled("neutral")
    text = prompts.for_model("You answer for HQ inside {product}, where {user} runs it.")
    with pytest.raises(review.ReviewError):
        review._assert_registered_system_prompts([{"role": "system", "content": text}])


def test_for_model_renders_no_prompt_and_never_reads_the_operators_prompts(monkeypatch):
    # In memory from the brand only: an operator's edited prompt is neither read nor rewritten.
    from agent_sessions import prefs

    def no_prefs(*_a, **_k):
        raise AssertionError("for_model read prefs")

    monkeypatch.setattr(prefs, "_load", no_prefs)
    assert prompts.for_model("{user}") in ("the Commander", "the operator")


def test_no_caller_renders_a_registry_prompt_or_builds_a_system_message_with_it():
    """The source half: no for_model call takes what the registry holds (`effective`,
    `effective_set`, `editable`, a prompt's `.default`), and no system message is written with
    one. System prompts go through `prompts.effective()` alone."""
    src = Path(brand.__file__).parent
    found = []
    for path in sorted(src.rglob("*.py")):
        rel = path.relative_to(src).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and _name(node.func) in _RENDERERS:
                for arg in ast.walk(
                    ast.Module(body=[ast.Expr(a) for a in node.args], type_ignores=[])
                ):
                    if isinstance(arg, ast.Call) and _name(arg.func) in _REGISTRY_READS:
                        found.append((rel, node.lineno, "renders a registry read"))
                    if isinstance(arg, ast.Attribute) and arg.attr == "default":
                        found.append((rel, node.lineno, "renders a prompt default"))
            if isinstance(node, ast.Dict):
                pairs = {
                    k.value: v
                    for k, v in zip(node.keys, node.values, strict=True)
                    if isinstance(k, ast.Constant)
                }
                role, content = pairs.get("role"), pairs.get("content")
                if (
                    isinstance(role, ast.Constant)
                    and role.value == "system"
                    and content is not None
                    and any(
                        isinstance(n, ast.Call) and _name(n.func) in _RENDERERS
                        for n in ast.walk(content)
                    )
                ):
                    found.append((rel, node.lineno, "a system message through for_model"))
    assert not found, found


# --- a filled template renders its tokens and its values in ONE pass (#2917 review) ------------

#: A name the brand validator accepts, whose braces a second ``str.format`` would parse.
BRACED = "Northwind {Ops}"


def test_for_model_format_fills_words_and_values_in_one_pass(styled):
    styled("neutral", BRACED)
    text = "{User} asked {product} for {what}."
    assert prompts.for_model_format(text, what="{user} at {product}") == (
        "The operator asked Northwind {Ops} for {user} at {product}."
    )
    styled("battlelab")
    assert prompts.for_model_format(text, what="x") == prompts.for_model(text).format(what="x")
    with pytest.raises(ValueError):
        prompts.for_model_format(text, product="x", what="y")


@pytest.mark.parametrize("n", [1, 3])
def test_a_continuation_names_a_brace_bearing_brand(styled, n):
    cards = [(f"card {i} {{label}}", f"done {i} {{outcome}}") for i in range(n)]
    styled("neutral", BRACED)
    note = ask_orchestrator.continue_note_cards(cards, ["m-1"])
    assert note.startswith(f"[{BRACED}, not the operator: the operator confirmed")
    assert "{label}" in note and "{outcome}" in note  # the cards' words stay data
    styled("battlelab")
    stock = ask_orchestrator.continue_note_cards(cards, ["m-1"])
    assert stock.startswith("[BattleLab, not the Commander: the Commander confirmed")


def test_every_filled_note_takes_a_brace_bearing_brand(styled):
    from agent_sessions import ask_mission

    styled("neutral", BRACED)
    assert "the operator may no longer" in ask_orchestrator._waited_note(30)
    assert "the operator opened this from Plan with HQ on the draft mission m-1" in (
        ask_mission.plan_note("m-1")
    )


def _rendered(node: ast.expr, tainted: set[str]) -> bool:
    if isinstance(node, ast.Name):
        return node.id in tainted
    if isinstance(node, ast.Call):
        if _name(node.func) in _RENDERERS | {"named", "relay_named"}:
            return True
        return isinstance(node.func, ast.Attribute) and _rendered(node.func.value, tainted)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return _rendered(node.left, tainted) or _rendered(node.right, tainted)
    if isinstance(node, ast.JoinedStr):
        return any(
            isinstance(v, ast.FormattedValue)
            and (_rendered(v.value, tainted) or "current().name" in ast.unparse(v.value))
            for v in node.values
        )
    return False


def test_no_rendered_text_is_formatted_again():
    """A rendered template holds the brand's name, which may hold braces (or ``%``): formatting
    it again parses that name. Fill a template with :func:`prompts.for_model_format` instead."""
    src = Path(brand.__file__).parent
    found = []
    for path in sorted(src.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for scope in ast.walk(tree):
            if not isinstance(scope, ast.Module | ast.FunctionDef | ast.AsyncFunctionDef):
                continue
            tainted: set[str] = set()
            for node in ast.walk(scope):
                if not isinstance(node, ast.Assign):
                    continue
                for target in node.targets:
                    pairs = [(target, node.value)]
                    if isinstance(target, ast.Tuple) and isinstance(node.value, ast.Tuple):
                        pairs = list(zip(target.elts, node.value.elts, strict=False))
                    for t, v in pairs:
                        if isinstance(t, ast.Name) and _rendered(v, tainted):
                            tainted.add(t.id)
            for node in ast.walk(scope):
                recv = None
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                    if node.func.attr in ("format", "format_map"):
                        recv = node.func.value
                elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
                    recv = node.left
                if recv is not None and _rendered(recv, tainted):
                    found.append(f"{path.relative_to(src).as_posix()}:{node.lineno}")
    assert not found, sorted(set(found))
