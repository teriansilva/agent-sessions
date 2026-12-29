"""HQ contacts (#1525): the closed set of contacts, their registered voices, and the pref.

What is pinned here (the turn itself — persona first, guarded prompt last, through the real
outbound guard — is in `tests/test_ask_orchestrator.py`):

* **the set** — the 13 ids and names, and the roster the client reads (`GET /api/hq/contacts`);
* **the characters are registry entries** — `hq_contacts.prompt_id` returns only a registered
  `hq_persona_*` id and raises for anything else (the registry checker trusts exactly that), and
  each default carries the person-not-archetype, no-stereotype, backstory-fence and facts rules
  (#1634); no shipped default says "You are Ask";
* **the pref** — `hq_contact` is a contact id | "random" | "off", default "random"; an unknown or
  removed id READS as the default; the write is strict (422, nothing persisted).
"""

from __future__ import annotations

import json
import sys

import pytest
from fastapi.testclient import TestClient

from agent_sessions import hq_contacts, prefs, prompts
from agent_sessions.main import create_app

NAMES = {
    "asia-woman": "General Hana Seo",
    "asia-man": "General Kenji Mori",
    "europe-woman": "General Claire Vidal",
    "europe-man": "General Lukas Brandt",
    "russia-woman": "General Irina Volkova",
    "russia-man": "General Dmitri Sokolov",
    "us-woman": "General Jessica Hale",
    "us-man": "General Jack Harlan",
    "africa-woman": "General Amara Okafor",
    "africa-man": "General Kwame Mensah",
    "southamerica-woman": "General Valentina Cruz",
    "southamerica-man": "General Mateo Ríos",
    "romania-woman": "General Ileana Lupu",
}


# ---- the set and its voices -------------------------------------------------------------------


def test_the_thirteen_contacts_and_their_names():
    assert list(hq_contacts.IDS) == list(NAMES)
    assert {c.id: c.name for c in hq_contacts.CONTACTS} == NAMES
    assert hq_contacts.PREF_VALUES == (*NAMES, "random", "off")


@pytest.mark.parametrize("contact", hq_contacts.IDS)
def test_each_character_is_its_own_registered_prompt(contact):
    pid = hq_contacts.prompt_id(contact)
    assert pid == "hq_persona_" + contact.replace("-", "_")
    p = prompts.get(pid)
    assert not p.guarded and p.locked is None  # who speaks; the guarded prompt follows it
    text = prompts.effective(pid)  # the stock rendering of `{user}` / `{address}` (#2551 W4)
    assert text.startswith(f"You are {NAMES[contact]}, the Commander's HQ contact. You")
    # #1634: a person, not an archetype played as a tone — in every one of the 13.
    assert "You are this person, not a voice laid over an assistant" in text
    assert "archetype" not in text.lower() and "tone only" not in text.lower()
    # Commander now and then, not in every reply (the operator: "it's too much").
    assert "not in every reply; most answers need no form of address at all." in text
    assert "Address the operator as Commander." not in text
    assert "If the Commander sincerely asks whether you are an AI, say plainly that you are." in (
        text
    )
    assert "No imitated accent or dialect spelling" in text
    assert "no jokes about anyone's ethnicity or nationality" in text
    assert "no real political slogans" in text
    # The backstory fence: a character's past is fiction and never leaks into the work.
    assert (
        "Your past is what is written here: draw on it for perspective, never add people or "
        "episodes to it, and never mix it into the Commander's work."
    ) in text
    assert text.endswith(
        "Every fact, tool call, proposal and outcome follows the system instructions that follow "
        "exactly, and you never invent events, people or results."
    )
    assert len(text) <= p.max_chars


def test_every_character_is_its_own():
    """Thirteen people, not one paragraph with the names swapped (#1634)."""
    characters = [c.character for c in hq_contacts.CONTACTS]
    assert len(set(characters)) == len(characters)
    for c in hq_contacts.CONTACTS:
        assert c.character.startswith("You") and len(c.character) >= 400, c.id


def test_no_shipped_prompt_says_you_are_ask():
    """Ask does not exist (#1634): the HQ conversation prompt names no identity of its own, and
    no shipped default anywhere in the registry introduces "Ask"."""
    for pid in prompts.IDS:
        assert "You are Ask" not in prompts.get(pid).default, pid
    # the product is named through `{product}`, rendered from the brand on the wire (#2551 W1)
    assert prompts.get("ask_orchestrator").default.startswith("You answer for HQ inside {product}")
    assert prompts.effective("ask_orchestrator").startswith("You answer for HQ inside BattleLab")


def test_the_persona_prompts_are_exactly_the_contacts():
    personas = [pid for pid in prompts.IDS if pid.startswith(hq_contacts.PROMPT_PREFIX)]
    assert personas == list(hq_contacts.PROMPT_IDS)
    assert len(set(hq_contacts.PROMPT_IDS)) == 13


@pytest.mark.parametrize(
    "value",
    ["off", "random", "", "asia_woman", "hq_persona_asia_woman", "General Hana Seo", "ASIA-MAN"],
)
def test_prompt_id_refuses_anything_but_a_contact(value):
    """The registry checker accepts `prompts.effective(hq_contacts.prompt_id(…))` because this
    can only ever return a registered persona id: everything else raises, never falls back."""
    with pytest.raises(KeyError):
        hq_contacts.prompt_id(value)


@pytest.mark.parametrize(
    "value",
    ["off", "random", "removed-general", "", None, 3, ["asia-man"], {"id": "asia-man"}, "asia_man"],
    ids=["off", "random", "removed", "empty", "null", "number", "list", "object", "prompt-form"],
)
def test_resolve_makes_anything_unknown_off(value):
    assert hq_contacts.resolve(value) == "off"


@pytest.mark.parametrize("contact", hq_contacts.IDS)
def test_resolve_keeps_a_known_contact(contact):
    assert hq_contacts.resolve(contact) == contact


def test_the_roster_names_the_generals_for_the_client():
    """The client keeps no list of its own (#2634): ``GET /api/hq/contacts`` is the gallery's
    source, so the stock roster is exactly the 13 Generals, each with its region."""
    from agent_sessions.routes import hq_contacts as routes

    view = routes.roster_view()
    assert [c["id"] for c in view["contacts"]] == list(hq_contacts.IDS)
    assert all(c["role"] and c["builtin"] for c in view["contacts"])
    assert view["cycle"] == list(hq_contacts.PERM)


# ---- the pref ---------------------------------------------------------------------------------


def test_the_pref_defaults_to_random(tmp_path):
    assert prefs.get_hq_contact(tmp_path / "prefs.json") == "random"


@pytest.mark.parametrize("value", hq_contacts.PREF_VALUES)
def test_the_pref_round_trips_every_known_value(tmp_path, value):
    p = tmp_path / "prefs.json"
    assert prefs.set_hq_contact(value, p) == value
    assert prefs.get_hq_contact(p) == value


@pytest.mark.parametrize(
    "stored",
    ["removed-general", "asia_woman", "", None, 5, ["off"]],
    ids=["removed", "prompt-form", "empty", "null", "number", "list"],
)
def test_an_unknown_or_removed_stored_contact_reads_as_the_default(tmp_path, stored):
    p = tmp_path / "prefs.json"
    p.write_text(json.dumps({"hq_contact": stored, "theme": "light"}))
    assert prefs.get_hq_contact(p) == "random"
    assert prefs.get_theme(p) == "light"  # the rest of the file is untouched


def test_set_coerces_an_unknown_value_to_the_default(tmp_path):
    p = tmp_path / "prefs.json"
    prefs.set_hq_contact("us-man", p)
    assert prefs.set_hq_contact("nobody", p) == "random"
    assert prefs.get_hq_contact(p) == "random"


def _client(cfg):
    return TestClient(create_app(cfg), base_url="https://testserver")


def _login(c, cfg) -> dict:
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": cfg.origin}


def test_config_carries_the_pref_and_the_prefs_write_sets_it(auth_cfg, tmp_home):
    c = _client(auth_cfg)
    hdr = _login(c, auth_cfg)
    cfg = c.get("/api/config").json()
    assert (cfg["hq_contact"], cfg["hq_contact_rev"]) == ("random", 0)
    r = c.post("/api/prefs", json={"hq_contact": "romania-woman"}, headers=hdr)
    assert r.status_code == 200, r.text
    assert r.json() == {"hq_contact": "romania-woman", "hq_contact_rev": 1}
    cfg = c.get("/api/config").json()
    assert (cfg["hq_contact"], cfg["hq_contact_rev"]) == ("romania-woman", 1)
    r = c.post("/api/prefs", json={"hq_contact": "off"}, headers=hdr)
    assert r.json()["hq_contact_rev"] == 2
    cfg = c.get("/api/config").json()
    assert (cfg["hq_contact"], cfg["hq_contact_rev"]) == ("off", 2)


def test_config_reads_the_contact_and_its_revision_as_one_snapshot(auth_cfg, tmp_home, monkeypatch):
    """Hermes on #1535: read separately, a write between the two reads paired the OLD contact with
    the NEW revision, which a client takes as authoritative. A write right after the first read of
    the prefs document must not leak into the same response."""
    from agent_sessions import prefs

    c = _client(auth_cfg)
    hdr = _login(c, auth_cfg)
    assert c.post("/api/prefs", json={"hq_contact": "us-man"}, headers=hdr).status_code == 200
    real_load, wrote = prefs._load, []

    def load_then_another_device_writes(path):
        doc = real_load(path)
        # Right after the read that serves the CONTACT (whichever getter makes it), once.
        if (
            sys._getframe(1).f_code.co_name in ("get_hq_contact", "get_hq_contact_state")
            and not wrote
        ):
            wrote.append(True)
            prefs.set_hq_contact_versioned("europe-man", path)
        return doc

    with monkeypatch.context() as m:
        m.setattr(prefs, "_load", load_then_another_device_writes)
        cfg = c.get("/api/config").json()
    assert wrote
    assert (cfg["hq_contact"], cfg["hq_contact_rev"]) in {("us-man", 1), ("europe-man", 2)}


def test_the_hq_contact_revision_orders_writes_and_survives_other_prefs(tmp_path):
    """Every write bumps it in the same locked write; other prefs leave it; garbage reads 0."""
    from agent_sessions import prefs

    p = tmp_path / "prefs.json"
    assert prefs.get_hq_contact_rev(p) == 0
    assert prefs.set_hq_contact_versioned("us-man", p) == ("us-man", 1)
    prefs.set_theme("light", p)
    assert prefs.set_hq_contact_versioned("us-man", p) == ("us-man", 2)  # same value, new write
    assert prefs.get_hq_contact_rev(p) == 2
    for junk in (True, -3, "7", None, 1.5):
        p.write_text(json.dumps({"hq_contact": "off", "hq_contact_rev": junk}))
        assert prefs.get_hq_contact_rev(p) == 0
        assert prefs.set_hq_contact_versioned("off", p)[1] == 1


@pytest.mark.parametrize(
    "value",
    ["nobody", "asia_woman", "", None, 1, ["off"]],
    ids=["unknown", "prompt-form", "empty", "null", "number", "list"],
)
def test_an_unknown_value_is_a_422_and_nothing_is_written(auth_cfg, tmp_home, value):
    c = _client(auth_cfg)
    hdr = _login(c, auth_cfg)
    prefs.set_hq_contact("us-woman")
    # Mixed with a valid key: the preflight refuses the WHOLE payload, so the theme stays too.
    r = c.post("/api/prefs", json={"theme": "light", "hq_contact": value}, headers=hdr)
    assert r.status_code == 422
    assert prefs.get_hq_contact() == "us-woman"
    assert prefs.get_theme() == "dark"


def test_the_write_needs_the_csrf_token(auth_cfg, tmp_home):
    c = _client(auth_cfg)
    _login(c, auth_cfg)
    r = c.post("/api/prefs", json={"hq_contact": "us-man"}, headers={"Origin": auth_cfg.origin})
    assert r.status_code == 403
    assert prefs.get_hq_contact() == "random"
