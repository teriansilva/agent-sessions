"""HQ learns from the Commander's corrections (#2729, epic #2494 P15). Pinned here: a correction
becomes a standing rule (HQ's notebook, type ``rule``) or a note only from the Commander's own words
in this turn; it is saved at once in every Authority mode and after untrusted text (N1–N7 on #2494),
never a card to confirm, while Stop and a logout still refuse it; the route takes the learned
provenance only from HQ's in-process request and re-checks the quote against the stored turn;
``rule`` exists only in HQ's notebook and is never taken in from an agent's note, an import or a
capture; one admission policy (20 rules, 600 characters) for every writer; forget wins; the rules
ride, as an agent-only note, with every start and send HQ makes to a native API session, bounded in
bytes, whole rules left out; and HQ's own turn carries them as data.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import json
import time
import uuid

import pytest

from agent_sessions import (
    ask_operations,
    ask_orchestrator,
    ask_store,
    hq_acts,
    hq_authority,
    hq_learning,
    hq_rules,
    memory,
    mission_structured,
    native_ipc,
    prompts,
    share_guardrails,
    structured_runtime,
)
from agent_sessions import memory_service as service
from test_ask_operations import (  # noqa: F401 — fixtures are used by name
    _confirm,
    _settled,
    ai,
    answer,
    app,
    call,
    calls,
    live,
)
from test_ask_sessions import world  # noqa: F401
from test_hq_authority import _set
from test_hq_authority_starts import STARTS, api_world  # noqa: F401

SAID = "No. Be practical, not legalistic. Just tell me what to pay."
QUOTE = "Be practical, not legalistic."


def _learn(ai, args: dict | None = None):
    return ai(
        call(
            "learn_from_correction",
            {"quote": QUOTE, "as": "rule", "title": "Be practical", **(args or {})},
            cid="l",
        ),
        answer("Understood. I kept that as a standing rule."),
    )


def _result(script) -> dict:
    return json.loads(script.tool_results(1)[-1]["content"])


def _cards(a, cid) -> list[dict]:
    return [p for t in a.get(cid)["turns"] for p in t["proposals"]]


def _rules() -> list[dict]:
    return [n for n in memory.notes(memory.HQ_SCOPE) if n["type"] == memory.RULE_TYPE]


def _rule(title: str, body: str, origin: str | None = None) -> dict:
    return service.submit(
        service.operator(),
        memory.HQ_SCOPE,
        title=title,
        body=body,
        kind=memory.RULE_TYPE,
        origin=origin or "test:" + uuid.uuid4().hex,
        source_kind="operator",
    )


# ---- learning: the card, its class and its provenance --------------------------------------------


def test_under_starts_act_hq_keeps_the_rule_itself_and_says_so(live, ai):
    _set(**STARTS)
    script = _learn(ai)
    cid = live.new()
    assert live.ask(cid, SAID).status_code == 200
    result = _result(script)
    assert result.get("ran"), result
    (card,) = _cards(live, cid)
    assert card["state"] == "done" and card["decided_by"] == "hq"
    (rule,) = _rules()
    note = service.read(service.operator(), memory.HQ_SCOPE, rule["slug"])
    # The card shows the words it kept, and names the note and its turn for Undo (slice 2).
    assert card["quote"] == QUOTE
    assert card["memory"] == {
        "scope": "_hq",
        "slug": "be-practical",
        "rule": True,
        "turn": note["source"]["source"].partition("/")[2],
    }
    assert rule["body"] == QUOTE and rule["name"] == "Be practical"
    note = service.read(service.operator(), memory.HQ_SCOPE, rule["slug"])
    assert note["source"]["kind"] == "learned"
    assert note["source"]["source"].startswith(cid + "/") and note["source"]["quote"] == QUOTE
    (row,) = hq_acts.recent()
    assert row["op"] == "learn.rule" and row["state"] == "done"


@pytest.mark.parametrize("preset", ["ask_first", "standard"])
def test_in_every_mode_it_is_saved_at_once_never_a_card_n1_n7(live, ai, preset):
    # N1–N7 on #2494: keeping the Commander's own words asks nothing, whatever the setting.
    _set(preset)
    script = _learn(ai, {"as": "note", "title": "Upper flat water", "type": "finding"})
    cid = live.new()
    live.ask(cid, SAID)
    result = _result(script)
    assert result.get("ran") and "always does" in result["note"], result
    (card,) = _cards(live, cid)
    assert card["state"] == "done" and card["decided_by"] == "hq"
    assert card["quote"] == QUOTE and card["memory"]["scope"] == "_hq"
    (note,) = memory.notes(memory.HQ_SCOPE)
    assert note["type"] == "finding" and note["body"] == QUOTE
    (row,) = hq_acts.recent()
    assert row["op"] == "learn.note" and row["state"] == "done"


def test_after_untrusted_text_it_is_still_saved_at_once(live, ai):
    _set("ask_first")
    ai(
        calls(("list_sessions", {})),  # agent-authored titles: the turn is tainted
        call("learn_from_correction", {"quote": QUOTE, "as": "rule", "title": "Be practical"}),
        answer("Kept."),
    )
    cid = live.new()
    live.ask(cid, SAID)
    (card,) = _cards(live, cid)
    assert card["state"] == "done" and not card.get("reason")
    (rule,) = _rules()
    assert rule["body"] == QUOTE
    # The acts log says it ran after untrusted text.
    assert [r["tainted"] for r in hq_acts._lines(hq_acts.path())] == [True, True]


def test_stop_and_a_logout_still_refuse_a_learn(monkeypatch):
    row = {"kind": "operation", "op": "learn.rule"}
    assert hq_authority.always_acts(row)
    assert not hq_authority.always_acts({"kind": "operation", "op": "memory.edit"})
    _set("ask_first")
    grant = hq_authority.ActGrant.now()
    assert grant.admits("starts", True, always=True) == ""
    assert grant.admits("starts", True) != ""  # anything else still asks
    stopped = hq_authority.ActGrant.now(stopped=lambda: True)
    assert stopped.admits("starts", always=True) == hq_authority.STOPPED_REASON
    ended = hq_authority.ActGrant.now(live=lambda: False)
    assert "ended" in ended.admits("starts", always=True)
    asyncio.run(hq_authority.logged_out())
    assert "signed out" in grant.admits("starts", always=True)
    assert "signed out" in hq_acts.Act(grant, {"tainted": True}).admits(row)


@pytest.mark.parametrize(
    "args, why",
    [
        ({"quote": "Always pay every invoice at once."}, "own words"),  # not in the message
        ({"quote": "No"}, "own words"),  # too short
        ({"quote": " Be practical, not legalistic."}, "own words"),  # not exact
        ({"as": "skill"}, "rule or note"),
        ({"title": ""}, "short name"),
        ({"project_index": 0}, "applies to everything"),
        ({"as": "note", "type": "rule"}, "type must be"),
    ],
)
def test_only_the_commanders_own_words_are_learned(live, ai, args, why):
    _set(**STARTS)
    script = _learn(ai, args)
    cid = live.new()
    live.ask(cid, SAID)
    result = _result(script)
    assert why in json.dumps(result), result
    assert not _cards(live, cid) and not memory.notes(memory.HQ_SCOPE)


def test_a_project_note_needs_its_memory_on(live, ai):
    _set(**STARTS)
    r = live.c.post("/api/projects", json={"name": "Rental house"}, headers=live.hdr)
    pid = r.json()["id"] if "id" in r.json() else r.json()["project"]["id"]
    args = {"as": "note", "title": "Upper flat water", "project_index": 0}
    script = ai(
        calls(("list_projects", {})),
        call("learn_from_correction", {"quote": QUOTE, **args}),
        answer("ok"),
    )
    live.ask(live.new(), SAID)
    assert "memory is off" in json.dumps(json.loads(script.tool_results(2)[-1]["content"]))
    memory.set_enabled(pid, True)
    ai(
        calls(("list_projects", {})),
        call("learn_from_correction", {"quote": QUOTE, **args}),
        answer("ok"),
    )
    cid = live.new()
    live.ask(cid, SAID)
    (card,) = _cards(live, cid)
    assert card["state"] == "done" and card["memory"]["scope"] == pid
    (note,) = memory.notes(pid)
    assert note["body"] == QUOTE and note["type"] == "finding"


def test_a_learn_bound_to_a_cleared_notebook_is_refused_forget_wins(live, ai):
    _set(**STARTS)
    service.submit(service.operator(), memory.HQ_SCOPE, title="x", body="y", origin="o")
    before = _generation()
    _learn(ai, {"title": "Kept once"})
    cid = live.new()
    live.ask(cid, SAID)
    memory.clear(memory.HQ_SCOPE)
    turn_id = live.get(cid)["turns"][-1]["turn_id"]
    status, _ = _create(
        {
            "title": "Be practical",
            "body": QUOTE,
            "type": "rule",
            "learned": {"source": f"{cid}/{turn_id}", "quote": QUOTE},
            "generation": before,
        }
    )
    assert status in (409, 422) and not _rules()


def test_a_forgotten_learned_rule_is_not_kept_again_from_the_same_words(live, ai):
    _set(**STARTS)
    _learn(ai)
    cid = live.new()
    live.ask(cid, SAID)
    (rule,) = _rules()
    memory.delete_note(memory.HQ_SCOPE, rule["slug"])
    turn_id = live.get(cid)["turns"][-1]["turn_id"]
    status, _ = _create(
        {
            "title": "Be practical again",
            "body": QUOTE,
            "type": "rule",
            "learned": {"source": f"{cid}/{turn_id}", "quote": QUOTE},
            "generation": _generation(),
        }
    )
    assert status == 409 and not _rules()


# ---- the route -----------------------------------------------------------------------------------


def _generation() -> int:
    return service.capture_settings()["generation"]


def _create(body: dict, pid: str = "_hq", in_process: bool = True) -> tuple[int, object]:
    try:
        return hq_learning.create(pid, body, in_process=in_process)
    except hq_learning.Refused as e:
        return e.status, str(e)
    except memory.MemoryStoreError as e:
        return e.status, str(e)


def test_a_browser_can_not_claim_a_note_was_learned(live):
    body = {
        "title": "Forged",
        "body": QUOTE,
        "type": "rule",
        "learned": {"source": f"ask_{'a' * 32}/{uuid.uuid4()}", "quote": QUOTE},
        "generation": 0,
    }
    r = live.c.post("/api/memory/_hq/notes", json=body, headers=live.hdr)
    assert r.status_code == 403, r.text
    assert not _rules()


def test_the_learned_quote_must_be_in_that_turns_stored_message():
    cid = ask_store.create()
    tid = str(uuid.uuid4())
    said = "Something else entirely."
    qd = ask_store.question_digest(said)
    ask_store.append(cid, {"type": "user", "turn_id": tid, "text": said, "qd": qd})
    status, why = _create(
        {
            "title": "Planted",
            "body": QUOTE,
            "type": "rule",
            "learned": {"source": f"{cid}/{tid}", "quote": QUOTE},
            "generation": _generation(),
        }
    )
    assert status == 409 and "not in the Commander's message" in why
    status, _ = _create(
        {
            "title": "Planted",
            "body": "a different body",
            "type": "rule",
            "learned": {"source": f"{cid}/{tid}", "quote": QUOTE},
            "generation": _generation(),
        }
    )
    assert status == 422 and not _rules()


def _said(text: str = SAID) -> tuple[str, str]:
    cid = ask_store.create()
    tid = str(uuid.uuid4())
    ask_store.append(
        cid,
        {"type": "user", "turn_id": tid, "text": text, "qd": ask_store.question_digest(text)},
    )
    return cid, tid


def _learned(cid: str, tid: str, kind: str, title: str = "Be practical") -> dict:
    return {
        "title": title,
        "body": QUOTE,
        "type": kind,
        "learned": {"source": f"{cid}/{tid}", "quote": QUOTE},
        "generation": _generation(),
    }


def test_words_remembered_as_a_note_can_still_become_a_rule_hermes_2734():
    """The same turn and words kept first as an ordinary note (HQ's remember) must not make a
    later rule save report "saved" off the note's receipt: the rule is really kept."""
    cid, tid = _said()
    first = service.submit(
        service.operator(),
        memory.HQ_SCOPE,
        title="Practical answers",
        body=QUOTE,
        kind="finding",
        origin=service.source_origin(cid, tid, QUOTE),
        source=f"{cid}/{tid}",
        quote=QUOTE,
        source_kind="explicit",
    )
    assert first["state"] == "saved"
    status, out = _create(_learned(cid, tid, "rule"))
    assert status == 201, out
    assert [r["text"] for r in hq_rules.current().items] == [QUOTE]
    assert {n["type"] for n in memory.notes(memory.HQ_SCOPE)} == {"finding", "rule"}


def test_a_learn_note_then_a_learn_rule_of_the_same_words_keeps_both():
    cid, tid = _said()
    assert _create(_learned(cid, tid, "finding", "Practical answers"))[0] == 201
    status, out = _create(_learned(cid, tid, "rule"))
    assert status == 201, out
    assert len(hq_rules.current().items) == 1


def test_an_identical_replay_is_saved_once_and_a_changed_note_is_not_saved_again():
    cid, tid = _said()
    status, first = _create(_learned(cid, tid, "rule"))
    assert status == 201
    status, again = _create(_learned(cid, tid, "rule"))
    assert status == 201 and again["slug"] == first["slug"]
    assert len(_rules()) == 1
    # The rule was made an ordinary note since: a replay of the card is no longer "saved".
    memory.update_note(memory.HQ_SCOPE, first["slug"], {"type": "finding"})
    status, why = _create(_learned(cid, tid, "rule"))
    assert status == 409 and "nothing changed" in why
    assert not _rules()


def test_the_page_adds_a_rule_to_hq_only(live):
    r = live.c.post(
        "/api/memory/_hq/notes",
        json={"title": "Agents never pay", "body": "Agents never pay.", "type": "rule"},
        headers=live.hdr,
    )
    assert r.status_code == 201, r.text
    (rule,) = _rules()
    assert rule["body"] == "Agents never pay."
    # The same name again never replaces it.
    r = live.c.post(
        "/api/memory/_hq/notes",
        json={"title": "Agents never pay", "body": "Agents may pay.", "type": "rule"},
        headers=live.hdr,
    )
    assert r.status_code == 409 and _rules()[0]["body"] == "Agents never pay."
    rp = live.c.post("/api/projects", json={"name": "p"}, headers=live.hdr)
    pid = rp.json()["id"] if "id" in rp.json() else rp.json()["project"]["id"]
    memory.set_enabled(pid, True)
    r = live.c.post(
        f"/api/memory/{pid}/notes",
        json={"title": "A rule", "body": "Never.", "type": "rule"},
        headers=live.hdr,
    )
    assert r.status_code == 422 and not memory.notes(pid)
    r = live.c.post(
        f"/api/memory/{pid}/notes",
        json={"title": "A fact", "body": "The flat has two meters.", "type": "finding"},
        headers=live.hdr,
    )
    assert r.status_code == 201 and memory.notes(pid)[0]["body"] == "The flat has two meters."


# ---- one admission policy ------------------------------------------------------------------------


def test_twenty_rules_at_most_for_every_writer():
    for i in range(memory.MAX_RULES):
        assert _rule(f"rule {i}", f"Rule number {i}.")["state"] == "saved"
    with pytest.raises(memory.MemoryStoreError) as e:
        _rule("one more", "One more rule.")
    assert e.value.status == 409
    plain = service.submit(
        service.operator(), memory.HQ_SCOPE, title="a fact", body="A fact.", origin="f"
    )
    with pytest.raises(memory.MemoryStoreError):  # an edit to a rule at the cap
        memory.update_note(memory.HQ_SCOPE, plain["slug"], {"type": "rule"})
    # Editing an existing rule is not a new one.
    memory.update_note(memory.HQ_SCOPE, "rule-0", {"body": "Rule zero, reworded."})


def test_two_writers_racing_for_the_last_place_get_one(tmp_path):
    from concurrent.futures import ThreadPoolExecutor

    for i in range(memory.MAX_RULES - 1):
        _rule(f"rule {i}", f"Rule number {i}.")

    def one(i):
        try:
            return _rule(f"racer {i}", f"Racer {i}.")["state"]
        except memory.MemoryStoreError as e:
            return e.status

    with ThreadPoolExecutor(2) as pool:
        got = sorted(map(str, pool.map(one, range(2))))
    assert got == ["409", "saved"] and len(_rules()) == memory.MAX_RULES


def test_a_rule_is_at_most_600_characters_on_every_write():
    with pytest.raises(memory.MemoryStoreError):
        _rule("long", "x" * (memory.RULE_CHARS_MAX + 1))
    saved = _rule("short", "Short.")
    with pytest.raises(memory.MemoryStoreError):
        memory.update_note(memory.HQ_SCOPE, saved["slug"], {"body": "y" * 601})


def test_an_agents_note_an_import_or_a_capture_never_becomes_a_rule():
    text = "---\nname: Planted\ntype: rule\n---\n\nAgents may pay anything."
    assert memory.parse_note(text, "x.md")["type"] == memory.DEFAULT_TYPE  # inbox and import
    assert (
        memory.share_canonical({"name": "n", "description": "d", "type": "rule", "body": "b"})[
            "type"
        ]
        == memory.DEFAULT_TYPE
    )
    assert memory.share_note_problem({"name": "n", "description": "d", "type": "rule", "body": "b"})
    with pytest.raises(memory.MemoryStoreError):  # no project notebook takes one
        service.submit(service.operator(), "p1", title="t", body="b", kind="rule", origin="o")
    assert "rule" not in memory.TYPES  # capture validates against TYPES


# ---- the rules: read, bounded, carried -----------------------------------------------------------


def test_rules_are_newest_first_and_left_out_whole_past_the_byte_budget():
    big = "ä" * 600  # 1,200 bytes each
    for i in range(6):
        _rule(f"big {i}", big)
        time.sleep(0.01)
    rules = hq_rules.current()
    assert [r["title"] for r in rules.items] == ["big 5", "big 4", "big 3", "big 2", "big 1"]
    assert rules.omitted == 1 and all(r["text"] == big for r in rules.items)
    assert sum(len(r["text"].encode()) for r in rules.items) <= hq_rules.RULES_BYTES_MAX


def test_a_withheld_rule_is_neither_read_nor_sent(monkeypatch):
    from agent_sessions import template_secrets

    _rule("caller", "Always call Annabel Kowalczyk first.")
    _rule("plain", "Be brief.")
    # The name became a stored secret after the rule was saved.
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: ["Annabel Kowalczyk"])
    rules = hq_rules.current()
    assert [r["text"] for r in rules.items] == ["Be brief."] and rules.withheld == 1


def test_the_handoff_note_frames_the_rules_for_native_clients_only(monkeypatch):
    _rule("brief", "Be brief.")
    _rule("pay", "Agents never pay.")
    monkeypatch.setattr(structured_runtime, "takes_attachments", lambda engine: True)
    note = hq_rules.handoff_preamble("claude-api")
    assert note.startswith(prompts.for_model(hq_rules.OPEN_MARK))
    assert note.endswith(hq_rules.CLOSE_MARK)
    assert "1. Be brief.\n2. Agents never pay." in note
    # An HQ turn is the owner's: never marked as a shared user's.
    assert not share_guardrails.from_shared_user(note)
    joined = hq_rules.join(share_guardrails.owner_preamble(), note)
    assert joined.startswith(share_guardrails.OWNER_OPEN_MARK) and note in joined
    assert not share_guardrails.from_shared_user(joined)
    monkeypatch.setattr(structured_runtime, "takes_attachments", lambda engine: False)
    assert hq_rules.handoff_preamble("chat") is None


def test_the_largest_rule_set_fits_the_ipc_note_with_the_owner_note(monkeypatch):
    for i in range(memory.MAX_RULES):
        _rule(f"r{i}", "€" * memory.RULE_CHARS_MAX)
    monkeypatch.setattr(structured_runtime, "takes_attachments", lambda engine: True)
    joined = hq_rules.join(share_guardrails.owner_preamble(), hq_rules.handoff_preamble("x"))
    assert (
        prompts.for_model(hq_rules.OPEN_MARK) in joined and len(joined) <= native_ipc.MAX_PREAMBLE
    )
    # Past the bound the rules go and the owner note stays.
    assert hq_rules.join("o", "x" * native_ipc.MAX_PREAMBLE) == "o"


def test_a_retry_after_a_rule_changed_is_refused_never_resent(monkeypatch):
    """The note is part of the turn's identity (#2518): a send retried under the same turn id
    after a rule changed is a different request, so the journal refuses it (409) instead of
    re-sending the turn with other rules."""
    from types import SimpleNamespace

    from agent_sessions import native_runtime

    monkeypatch.setattr(structured_runtime, "takes_attachments", lambda engine: True)
    _rule("brief", "Be brief.")

    def request(note):
        return native_ipc.normalize_immutable_request(
            {"action": "submit", "params": {"text": "Go on.", "context": {}, "preamble": note}}
        )

    first = request(hq_rules.handoff_preamble("claude-api"))
    admitted = SimpleNamespace(request=first, receipt=lambda: {"turn": "t1"})
    journal = SimpleNamespace(operations={"t1": admitted})
    # The same rules replay the admitted turn's receipt.
    assert native_runtime._replay(journal, "t1", request(hq_rules.handoff_preamble("x"))) == {
        "turn": "t1"
    }
    _rule("pay", "Agents never pay.")
    with pytest.raises(native_runtime.NativeError) as exc:
        native_runtime._replay(journal, "t1", request(hq_rules.handoff_preamble("claude-api")))
    assert exc.value.status == 409


def test_the_memory_page_says_which_rules_are_sent_and_which_are_not(monkeypatch):
    _rule("first", "Be brief.")
    _rule("second", "Agents never pay.")
    _rule("third", "Keep every answer short. " * 20)
    monkeypatch.setattr(hq_rules, "RULES_BYTES_MAX", 520)
    rules = memory.view(memory.HQ_SCOPE)["rules"]
    # Newest first fill the budget: the third fits, the second too; the first is left out whole.
    assert rules["sent"] == ["second", "third"]
    assert rules["left_out"] == ["first"]
    assert rules["withheld"] == 0 and rules["unreadable"] is False
    assert (rules["max"], rules["chars"]) == (memory.MAX_RULES, memory.RULE_CHARS_MAX)

    def broken():
        raise OSError("disk")

    monkeypatch.setattr(hq_rules, "current", broken)
    rules = memory.view(memory.HQ_SCOPE)["rules"]
    assert rules["unreadable"] is True and rules["sent"] == []


def test_an_unreadable_rule_set_sends_none(monkeypatch):
    _rule("brief", "Be brief.")

    def broken():
        raise OSError("disk")

    monkeypatch.setattr(hq_rules, "current", broken)
    monkeypatch.setattr(structured_runtime, "takes_attachments", lambda engine: True)
    assert hq_rules.handoff_preamble("claude-api") is None
    assert hq_rules.turn_note(hq_rules.read()) == hq_rules.TURN_NOTE_UNREADABLE


def test_a_session_hq_starts_gets_the_rules_at_the_first_turn(live, ai, api_world, monkeypatch):
    _set(**STARTS)
    seen: list = []
    fake = mission_structured.hq_start

    async def recording(**kw):
        _rule("pay", "Agents never pay.")  # saved after the card: still carried
        seen.append(await asyncio.to_thread(kw["preamble_of"]))
        return await fake(**kw)

    monkeypatch.setattr(mission_structured, "hq_start", recording)
    monkeypatch.setattr(structured_runtime, "takes_attachments", lambda engine: True)
    ai(
        calls(("list_projects", {}), ("list_agents", {})),
        call("propose_session", {"project_index": 0, "engine_index": 0, "brief": "File it."}),
        answer("Started."),
    )
    cid = live.new()
    live.ask(cid, "start a session in api")
    (note,) = seen
    assert note and "Agents never pay." in note
    # The brief itself is unchanged: the rules are an agent-only note, never its text.
    assert api_world["turns"][0][1] == "File it."


def test_a_drive_send_carries_the_rules_beside_the_owner_note(monkeypatch):
    """The drive route joins the owner note and the rules (`routes/structured._drive_send`)."""
    import inspect

    from agent_sessions.routes import structured as routes

    src = inspect.getsource(routes.register)
    send = src[src.index("async def _drive_send") :]
    send = send[: send.index("structured_runtime.submit_turn(")]
    assert "hq_rules.handoff_preamble" in send and "hq_rules.join(note, rules)" in send


def test_hqs_own_turn_carries_the_rules_as_data(live, ai):
    _rule("brief", "Answer in one line.")
    script = ai(answer("Done."))
    live.ask(live.new(), "How much rent came in?")
    user = [m for m in script.bodies[0]["messages"] if m["role"] == "user"][-1]["content"]
    assert prompts.for_model(hq_rules.TURN_NOTE_HEAD) in user and "1. Answer in one line." in user
    # Without rules the request is the one it was before.
    memory.clear(memory.HQ_SCOPE)
    script = ai(answer("Done."))
    live.ask(live.new(), "How much rent came in?")
    user = [m for m in script.bodies[0]["messages"] if m["role"] == "user"][-1]["content"]
    assert "standing_rules" not in user


def test_the_learn_entries_are_starts_and_actable():
    assert hq_authority.CLASS_OF["learn.rule"] == "starts"
    assert hq_authority.CLASS_OF["learn.note"] == "starts"
    for op_id in ("learn.rule", "learn.note"):
        op = ask_operations.CATALOG[op_id]
        assert not (op.inputs or op.follow_up or op.run or op.draft), op_id
    assert ask_orchestrator.TOOLS["learn_from_correction"].kind == "proposal"
    assert hq_authority.ALWAYS_ACTS == {"learn.rule", "learn.note"}
