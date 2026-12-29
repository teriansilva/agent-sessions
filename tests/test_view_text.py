"""Consent lines and workflow blocks in the reader's language (#2614 L2, step H): `view_text`.
Every in-process reader, HQ's model included, keeps the English, byte for byte."""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import ast
import json
from pathlib import Path

import pytest

from agent_sessions import automations, i18n, view_text
from agent_sessions.notify_text import Msg
from test_workflows import PRICE, _login, _req, world  # noqa: F401 — fixtures are used by name

SRC = Path(automations.__file__).parent
EN = json.loads((SRC / "locales/en/consent.json").read_text(encoding="utf-8"))


def test_a_message_is_its_english_and_a_bad_one_is_a_builders_bug():
    m = view_text.msg("consent.automation.perDay", n="4")
    assert isinstance(m, Msg) and m == "At most 4 runs a day"
    with pytest.raises(ValueError):
        view_text.msg("cards.common.crashed")
    with pytest.raises(ValueError):
        view_text.msg("consent.automation.perDay", n=True)
    day = view_text.msg("consent.day.mon")
    once = view_text.msg("consent.automation.perDay", n=day)
    with pytest.raises(ValueError):  # one level deep, never more
        view_text.msg("consent.automation.perDay", n=once)


def test_a_line_renders_in_the_readers_language_with_its_nested_words():
    line = automations._cadence_words({"kind": "weekly", "days": ["mon", "fri"], "time": "9"}, "")
    assert line == "Every week on Mon, Fri at 9"
    assert view_text.localize([line], "de") == ["Jede Woche am Mo, Fr um 9"]
    assert view_text.localize({"x": [line, "plain"]}, "en") == {"x": [line, "plain"]}
    # A value is data: a name with ICU syntax in it is never rendered.
    m = view_text.msg("consent.automation.typesInto", key="{n, plural, other {#}}")
    assert view_text.render(m, "de") == "Tippt in die laufende Sitzung {n, plural, other {#}}"


def test_every_consent_message_the_server_names_is_in_the_english_catalog():
    used: set[str] = set()
    for path in SRC.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                if node.value.startswith("consent.") and " " not in node.value:
                    used.add(node.value)
            if isinstance(node, ast.JoinedStr):
                used.update(
                    v.value
                    for v in node.values
                    if isinstance(v, ast.Constant) and str(v.value).startswith("consent.")
                )
    plain = {u for u in used if not u.endswith(".")}
    assert plain
    assert not {u[len("consent.") :] for u in plain} - set(EN)
    for code in automations._CHANGED.values():
        assert f"changed.{code}" in EN
    for code in automations._LADDER_WORDS.values():
        assert f"widened.{code}" in EN


def test_the_consent_dialog_and_the_gallery_read_in_the_operators_language(
    auth_cfg, world, monkeypatch
):
    c, hdr = _login(auth_cfg)
    en = {d["id"]: d for d in c.get("/api/workflows/definitions").json()["definitions"]}
    assert en[PRICE]["blocks"][0]["name"] == "Repeats on a schedule"
    pv_en = c.post("/api/workflows/preview", json=_req(), headers=hdr).json()
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    de = {d["id"]: d for d in c.get("/api/workflows/definitions").json()["definitions"]}
    assert de[PRICE]["blocks"][0]["name"] == "Wiederholt sich nach Zeitplan"
    assert de[PRICE]["title"] == en[PRICE]["title"]  # the item's own words are data
    pv = c.post("/api/workflows/preview", json=_req(), headers=hdr)
    assert pv.status_code == 200, pv.text
    lines = pv.json()["lines"]
    assert any(line.startswith("Höchstens") for line in lines)
    assert any(line.startswith("Ein Lauf wird nach") for line in lines)
    assert len(lines) == len(pv_en["lines"])
    # What the confirmation is bound to does not depend on the language it was read in.
    assert pv.json()["bound_digest"] == pv_en["bound_digest"]
    assert any(line.startswith("At most") for line in pv_en["lines"])
    # What the setup creates (H2): our words in German, the names it shows stay as written.
    made_en = {b["kind"]: b for b in pv_en["blocks"]}
    made = {b["kind"]: b for b in pv.json()["blocks"]}
    assert made_en["template"]["detail"].startswith("The instructions")
    assert made["template"]["detail"].startswith("Die Anweisungen")
    assert made["automation"]["detail"].startswith("Startet je Lauf eine Sitzung")
    assert [b["name"] for b in pv.json()["blocks"]] == [b["name"] for b in pv_en["blocks"]]


def test_an_in_process_reader_keeps_the_english(world, monkeypatch):
    """HQ's model reads the gallery and stages cards in-process: always the English."""
    from agent_sessions.workflows import install

    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    out = install.definitions()
    (item,) = [d for d in out["definitions"] if d["id"] == PRICE]
    assert item["blocks"][0]["name"] == "Repeats on a schedule"
    assert json.dumps(out, ensure_ascii=False).count("Wiederholt") == 0


def test_a_dispatch_member_reads_in_the_operators_language_unless_a_secret_withholds_it(
    monkeypatch,
):
    from agent_sessions import hq_dispatch, notify_text

    said = notify_text.msg("notifications.missions.reworkAsks", title="ship it")
    row = {"title": said.english(), "reason": "", "text": {"title": said.stored()}}
    snap = hq_dispatch.display_of({**row, "ts": 1.0})
    assert snap["text"] == {"title": said.stored()}
    assert hq_dispatch._shown(snap, "title", hq_dispatch.TITLE_MAX, [], "en") == said.english()
    de = hq_dispatch._shown(snap, "title", hq_dispatch.TITLE_MAX, [], "de")
    assert de == i18n.t("de", said.id, said.values) and de != said.english()
    # A value the HQ text boundary would change: the stored, guarded words, never the message.
    assert "ship it" not in hq_dispatch._shown(
        snap, "title", hq_dispatch.TITLE_MAX, ["ship it"], "de"
    )
    # A snapshot from before (#2614 L2 H) has no message and reads as it was written.
    old = {k: v for k, v in snap.items() if k != "text"}
    assert hq_dispatch._shown(old, "title", hq_dispatch.TITLE_MAX, [], "de") == said.english()
