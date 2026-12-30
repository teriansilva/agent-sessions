"""The wording style in what the server says (#2551 W4): ``{user}`` and ``{address}`` in the
prompts and the persona frame, rendered from ONE brand snapshot, and the server's message lookup
following the brand's style.

The stock edition is pinned byte for byte below (the wire digests were taken from ``main`` before
the placeholders existed); the rest runs a white-label brand with a state dir of its own.
"""

from __future__ import annotations

import hashlib
import json

import pytest

from agent_sessions import (
    brand,
    brand_store,
    hq_calls_settings,
    hq_contacts,
    i18n,
    prefs,
    prompts,
    review,
    voice_calls,
    voice_session,
)

SOURCE = "https://git.northwind.example/ops"
PERSONALITY = "You are {name}. You keep {user} informed, plainly and briefly."

#: sha256[:16] of ``prompts.effective(id)`` for every registered prompt on a stock install, taken
#: on ``main`` before #2551 W4. The stock wire text may not change by one byte.
STOCK_WIRE_SHA = {
    "tail_review": "9b56b46ce0d5875e",
    "session_title": "9f6b7b198ffac4f4",
    "session_recap": "f4ab15e6a23813db",
    "handoff_brief": "30a4a73264b89c04",
    "handoff_remote_brief": "e6297225c87ab4ff",
    "auto_sort": "e7dcb9cc74f397aa",
    "session_clusters": "1b6bd656765fcdc1",
    "template_suggest": "5242b5733770c518",
    "template_write": "e10cb48cfb9a0319",
    "pulse_recap": "9be97db184a142c7",
    "ask_catalog": "1ca269c1486ded4c",
    "ask_verify": "ffc8adb7de69d104",
    "ask_orchestrator": "e1050ed8bfd16393",
    "memory_capture": "c2a9a4a7b6e93294",
    "memory_answer": "111c1eba421bd310",
    "ask_manual": "51cb986ac89bfaae",
    "ask_route": "863e1c566e55f5b8",
    "hq_call": "4e43c7f1803fc000",
    "hq_call_detailed": "7a7ceb6acd72cc86",
    "hq_call_end": "4af567dd1abae1eb",
    "hq_turn_notes": "5be0576dc69fba59",
    "hq_turn_watch": "bdbbff7cad6814d2",
    "hq_conversation_compact": "a58b23d755af4014",
    "voice_confirm_judge": "e96c7bed4e539ce9",
    "room_bot": "ac5a42de0437242e",
    "room_guardrails": "b52e03289728fee3",
    "session_call": "5596d7de8d55d980",
    "shared_session": "386fff4a5ba5cbee",
    "hq_room": "6afcc7b850633ba2",
    "hq_standing_rules": "3b0ac3947d2f4c8f",
    "shared_session_owner": "63b329a11d338164",
    "shared_call": "9074a621cc31cf5d",
    "voice_pick_judge": "df75b391007deb3c",
    "voice_decision_judge": "4b812188957fce5a",
    "hq_call_interject": "7e02528d927f3d51",
    "hq_notify": "5192127fc122dce8",
    "hq_handover": "a27b7d563b8cb484",
    "hq_handover_plain": "2629dd59306634d4",
    "orchestrator_pass": "1915098e94a1b5cc",
    "chat_route": "35bb285bc0ad1005",
    "chat_instruct": "8849c456af3b91a3",
    "mission_objectives": "61958c18a6b72ad8",
    "mission_question": "c2a6dd77d0d34e76",
    "mission_supervisor": "eeb82d621eac84be",
    "mission_judge": "8647fe4a61abbfc7",
    "mission_debrief": "c8bbe355dbeadc0f",
    "chat_agent": "21d3108b920e805c",
    "chat_agent_tools": "1fcc0475343bb699",
    "chat_agent_edits": "6166ce4f34051115",
    "hq_persona_asia_woman": "e34bfd7e81807815",
    "hq_persona_asia_man": "eba5c28d6ff47fe6",
    "hq_persona_europe_woman": "ec972d038369a259",
    "hq_persona_europe_man": "63930b6fba172cbd",
    "hq_persona_russia_woman": "1aa32e238d1c5c97",
    "hq_persona_russia_man": "49aedbd5feef72d7",
    "hq_persona_us_woman": "5c29fa5a043215ae",
    "hq_persona_us_man": "c27fa33f4e6c5802",
    "hq_persona_africa_woman": "456a64a8a4a4475f",
    "hq_persona_africa_man": "e34977154b6c8a47",
    "hq_persona_southamerica_woman": "bdf45f54ce29ec33",
    "hq_persona_southamerica_man": "17073866ed4ba72d",
    "hq_persona_romania_woman": "6713e8f713ddc052",
}


@pytest.fixture
def state(tmp_path, monkeypatch):
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield tmp_path / "state"
    brand.reset()


def _save(style: str, **over) -> brand.Brand:
    doc = {
        "id": "northwind",
        "name": "Northwind Ops",
        "links": {"source_url": SOURCE},
        "wording": {"style": style},
    }
    doc.update(over)
    return brand_store.save(doc).brand


@pytest.fixture
def neutral(state):
    return _save("neutral")


NAMING = [p.id for p in prompts.REGISTRY if prompts._names_the_user(p.default)]


# --- the stock edition ---------------------------------------------------------------------------


def test_the_stock_wire_text_is_byte_identical(monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    brand.reset()
    sent = {
        p.id: hashlib.sha256(prompts.effective(p.id).encode()).hexdigest()[:16]
        for p in prompts.REGISTRY
    }
    assert sent == STOCK_WIRE_SHA
    brand.reset()


def test_the_defaults_say_user_instead_of_the_commander():
    assert len(NAMING) >= 30, "the HQ prompts and the 13 personas name the operator"
    for p in prompts.REGISTRY:
        assert "Commander" not in p.default or p.id.startswith("hq_persona_"), p.id
    for c in hq_contacts.CONTACTS:  # the frame, not the Generals' own characters (W3 keeps them)
        assert "Commander" not in c.persona.replace(c.character, "")


def test_a_white_label_battlelab_style_reads_the_commander(state):
    _save("battlelab")
    for pid in NAMING:
        sent = prompts.effective(pid)
        assert "the Commander" in sent or "The Commander" in sent, pid
        assert "{user}" not in sent and "{User}" not in sent and "{address}" not in sent


# --- the neutral style ---------------------------------------------------------------------------


@pytest.mark.parametrize("pid", NAMING)
def test_the_neutral_style_reads_the_operator(pid, neutral):
    sent = prompts.effective(pid)
    assert "{user}" not in sent and "{User}" not in sent and "{address}" not in sent
    general = _general(pid)  # a General's own character keeps its words (W3)
    frame = sent.replace(general.character.replace("{hail}", ""), "") if general else sent
    assert "Commander" not in frame
    assert "the operator" in sent or "The operator" in sent
    assert sent in prompts.effective_set()


def test_the_persona_frame_addresses_the_operator_by_name_or_not_at_all(neutral, tmp_path):
    hq_contacts.create({"name": "Mia", "personality": PERSONALITY})
    pid = hq_contacts.prompt_id("c-mia")
    unnamed = prompts.effective(pid)
    assert unnamed.startswith("You are Mia, the operator's HQ contact. You are Mia. You keep the ")
    assert "Never call the operator by a rank, a title or a name" in unnamed
    assert "Commander" not in unnamed and unnamed in prompts.effective_set()

    prefs.set_operator_name("Sam")
    named = prompts.effective(pid)
    assert "The operator's name is Sam: use it when you greet them" in named
    assert "never call them by a rank or title" in named
    assert named in prompts.effective_set() and unnamed not in prompts.effective_set()

    prefs.set_operator_name("Alex")  # changed
    assert "The operator's name is Alex:" in prompts.effective(pid)
    prefs.set_operator_name(None)  # cleared
    assert prompts.effective(pid) == unnamed


def test_a_display_name_is_rendered_once_never_as_a_placeholder(neutral):
    prefs.set_operator_name("{user} {product}")
    hq_contacts.create({"name": "Mia", "personality": PERSONALITY})
    sent = prompts.effective(hq_contacts.prompt_id("c-mia"))
    assert "The operator's name is {user} {product}:" in sent


def test_the_battlelab_style_uses_the_display_name_too(state):
    """#2850: a set name is the form of address; "the Commander" stays the role's name."""
    _save("battlelab")
    pid = "hq_persona_asia_woman"
    unnamed = prompts.effective(pid)
    assert "The operator is the Commander: say so when you greet them" in unnamed
    prefs.set_operator_name("Sam")
    sent = prompts.effective(pid)
    assert 'their name is Sam: call them Sam, never "Commander", when you greet them' in sent
    assert "the Commander's HQ contact" in sent
    assert sent in prompts.effective_set() and unnamed not in prompts.effective_set()
    prefs.set_operator_name(None)
    assert prompts.effective(pid) == unnamed


@pytest.mark.parametrize(
    "style, name, tail",
    [
        ("battlelab", None, ", Commander"),
        ("battlelab", "Sam", ", Sam"),
        ("neutral", None, ""),
        ("neutral", "Sam", ", Sam"),
    ],
)
def test_the_generals_and_the_calls_own_lines_hail_the_operator_alike(state, style, name, tail):
    _save(style)
    prefs.set_operator_name(name)
    assert f'"Outstanding{tail}!"' in prompts.effective("hq_persona_us_woman")
    assert f'"Miss me{tail}?"' in prompts.effective("hq_persona_romania_woman")
    who = prompts.form_of_address()
    assert voice_calls.goodbye_line(who) == f"Take care{tail}."
    assert voice_session.back_line(who) == f"HQ again. Go ahead{tail}."
    line = hq_calls_settings.preview_contact_line("en", "HQ", name, neutral=style == "neutral")
    lead = f"{tail[2:]}, this" if tail else "This"
    assert line == f"{lead} is HQ. All units report ready."


@pytest.mark.parametrize("lang", hq_calls_settings.PREVIEW_CONTACT_LINES)
def test_every_preview_language_names_the_speaker_and_the_operator_once(lang):
    line = hq_calls_settings.preview_contact_line(lang, "Mia", "Sam", neutral=False)
    assert line.startswith("Sam") and line.count("Mia") == 1 and "{" not in line


def test_a_general_who_hails_keeps_every_earlier_default_retired(neutral):
    """The text Reset stored before ``{hail}``: the frame's placeholders, the rank spelled out."""
    for pid in ("hq_persona_us_woman", "hq_persona_romania_woman"):
        p = prompts.get(pid)
        assert prompts.HAIL in p.default
        prompts.set_value(pid, p.default.replace(prompts.HAIL, ", Commander"))
        assert prompts.is_default(pid)


# --- one snapshot, fail closed -------------------------------------------------------------------


def test_a_brand_change_between_rendering_and_admission_refuses(neutral):
    msg = {"role": "system", "content": prompts.effective("ask_orchestrator")}
    review._assert_registered_system_prompts([msg])  # rendered and admitted alike
    _save("battlelab")
    with pytest.raises(review.ReviewError):
        review._assert_registered_system_prompts([msg])


def test_a_display_name_change_between_rendering_and_admission_refuses(neutral):
    hq_contacts.create({"name": "Mia", "personality": PERSONALITY})
    prefs.set_operator_name("Sam")
    msg = {"role": "system", "content": prompts.effective(hq_contacts.prompt_id("c-mia"))}
    review._assert_registered_system_prompts([msg])
    prefs.set_operator_name("Alex")
    with pytest.raises(review.ReviewError):
        review._assert_registered_system_prompts([msg])


def test_one_render_reads_the_brand_once(neutral, monkeypatch):
    """Every text of one ``effective_set()`` comes from the same snapshot."""
    calls = []
    real = brand.current
    monkeypatch.setattr(brand, "current", lambda: calls.append(1) or real())
    prompts.effective_set()
    assert len(calls) == 1


# --- what the renderer leaves alone --------------------------------------------------------------


def test_json_braces_survive_the_neutral_rendering(neutral):
    for p in prompts.REGISTRY:
        sent = prompts.effective(p.id)
        for token in ("{product}", "{user}", "{User}", "{address}", "{hail}"):
            assert token not in sent, (p.id, token)
    route = prompts.effective("ask_route")
    assert '{"' in route  # the reply contract's JSON
    prompts.set_value("chat_agent", 'Ask {user}. Reply as JSON: {"a": {"b": 1}} {users} {USER}')
    assert (
        prompts.effective("chat_agent")
        == 'Ask the operator. Reply as JSON: {"a": {"b": 1}} {users} {USER}'
    )


def test_the_locked_tail_and_the_guard_stay_last(neutral):
    for p in prompts.REGISTRY:
        sent = prompts.effective(p.id)
        tail = prompts.guard_suffix(p.id)
        if tail is not None:
            assert sent.endswith(tail), p.id
        if p.guarded:
            assert sent.endswith(prompts.GUARD_CLAUSE) and sent.count(prompts.GUARD_CLAUSE) == 1


def test_an_edited_prompt_is_never_rewritten(neutral):
    mine = "You answer for HQ. Call the operator the Commander, always."
    prompts.set_value("ask_orchestrator", mine)
    assert prompts.editable("ask_orchestrator") == mine
    assert not prompts.is_default("ask_orchestrator")
    assert prompts.effective("ask_orchestrator").startswith(mine + "\n")
    raw = json.loads(prefs._default_path().read_text())
    assert raw[prompts.get("ask_orchestrator").block]["ask_orchestrator"] == mine


@pytest.mark.parametrize("pid", NAMING)
def test_a_stored_copy_of_the_battlelab_default_follows_the_new_one(pid, neutral):
    p = prompts.get(pid)
    if not p.block:
        pytest.skip("not stored")
    # What Reset stored before W4 ("the Commander", `{product}` already a placeholder) and
    # before W1 (the product's name too).
    for old in (
        prompts._render(p.default, prompts.STOCK, product=False),
        prompts._render(p.default, prompts.STOCK),
    ):
        prompts.set_value(pid, old)
        assert prompts.is_default(pid), pid
        general = _general(pid)
        sent = prompts.effective(pid)
        assert "Commander" not in (
            sent.replace(general.character.replace("{hail}", ""), "") if general else sent
        )


def _general(pid: str):
    return next((c for c in hq_contacts.CONTACTS if c.prompt_id == pid), None)


def test_every_changed_default_retires_its_battlelab_text():
    for pid in NAMING:
        p = prompts.get(pid)
        old = prompts._render(p.default, prompts.STOCK, product=False)
        assert hashlib.sha256(old.encode()).hexdigest() in p.retired_defaults, pid


# --- the server's message lookup -----------------------------------------------------------------


def _catalogs(tmp_path) -> i18n.Catalogs:
    for lang, msgs in {
        "en": {"hello": "Welcome, Commander.", "hello_neutral": "Welcome back."},
        "de": {"hello": "Willkommen, Commander.", "hello_neutral": "Willkommen zurück."},
    }.items():
        (tmp_path / "loc" / lang).mkdir(parents=True)
        (tmp_path / "loc" / lang / "x.json").write_text(json.dumps(msgs), encoding="utf-8")
    return i18n.Catalogs(tmp_path / "loc")


def test_the_server_lookup_follows_the_brands_style(state, tmp_path):
    cat = _catalogs(tmp_path)
    _save("battlelab")
    assert not i18n.neutral_style()
    assert cat.t("de", "x.hello") == "Willkommen, Commander."
    _save("neutral")
    assert i18n.neutral_style()
    assert cat.t("de", "x.hello") == "Willkommen zurück."
    assert cat.t("en", "x.hello") == "Welcome back."
    assert cat.t("de", "x.hello", neutral=False) == "Willkommen, Commander."  # asked for


def test_a_missing_language_falls_back_to_english_neutral(state, tmp_path):
    cat = _catalogs(tmp_path)
    _save("neutral")
    assert cat.t("fr", "x.hello") == "Welcome back."
    (tmp_path / "loc" / "de" / "x.json").write_text("{broken", encoding="utf-8")
    assert i18n.Catalogs(tmp_path / "loc").t("de", "x.hello") == "Welcome back."


def test_the_stock_edition_looks_up_the_battlelab_words(monkeypatch, tmp_path):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    brand.reset()
    assert not i18n.neutral_style()
    assert _catalogs(tmp_path).t("en", "x.hello") == "Welcome, Commander."
    brand.reset()
