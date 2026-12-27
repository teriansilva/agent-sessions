"""A forwarded copy reads in the operator's language (#2614 L2): `notify_routes`.

A copy goes to the Commander's own chat (or their own room), so a person reads it: our fixed words
(the kind labels, the source's kind, the fallback, the header and its "✓ resolved") follow the
operator's language. The language is fixed on the CLAIM, so the send and every later edit of that
copy read alike, whatever the setting says by then. English is the code's own constants, unchanged
(the route suite pins its texts), and a source's name is data, never translated.
"""

from __future__ import annotations

import pytest

from agent_sessions import i18n, notifications, notify_routes, notify_source
from test_hq_dispatch import announce_automation, announce_needs_you
from test_notify_routes import (  # noqa: F401 — `prov` is a fixture
    close_needs_you,
    only,
    pass_,
    prov,
    tg_route,
)


def _lang(monkeypatch, lang: str) -> None:
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)


def test_a_copy_and_its_edit_read_in_the_language_its_claim_recorded(prov, monkeypatch):  # noqa: F811
    _lang(monkeypatch, "de")
    tg_route()
    announce_needs_you(monkeypatch)
    pass_()
    (sent,) = prov.sends()
    head, line = sent["text"].split("\n")
    assert head == "BattleLab · 1 Ereignis"
    assert line.startswith("• Stellt dir eine Frage · Sitzung — ")
    assert only()["lang"] == "de"
    # The setting changes before the event is handled: the edit still reads like the copy.
    _lang(monkeypatch, "en")
    close_needs_you(monkeypatch)
    pass_()
    (edit,) = prov.edits()
    assert edit["text"].startswith("BattleLab · ✓ erledigt\n• ✓ Stellt dir eine Frage · Sitzung")


def test_a_bundle_spanning_a_language_switch_is_sent_and_edited_in_one_language(
    prov,  # noqa: F811
    monkeypatch,
):
    """Members join on both sides of a switch inside the window (Hermes 10699): the claim fixes
    ONE language, every label is rendered in it, and the later edit keeps it."""
    _lang(monkeypatch, "en")
    tg_route(window_s=60)
    announce_automation(rid="r-en")  # joins while English is selected
    pass_()
    _lang(monkeypatch, "de")
    announce_needs_you(monkeypatch)  # joins after the switch, same open bundle
    pass_(2)
    assert prov.sends() == []  # the bundle is still open
    pass_(65)
    (sent,) = prov.sends()
    lines = sent["text"].split("\n")
    assert lines[0] == "BattleLab · 2 Ereignisse"
    assert lines[1].startswith("• Automation fehlgeschlagen")
    assert lines[2].startswith("• Stellt dir eine Frage · Sitzung — ")
    assert not any(w in sent["text"] for w in ("Automation failed", "Asks you", "Session —"))
    assert only()["lang"] == "de"
    _lang(monkeypatch, "en")  # switched back before the event is handled
    close_needs_you(monkeypatch)
    pass_(70)
    (edit,) = prov.edits()
    assert (
        edit["text"].split("\n")[:3]
        == [
            "BattleLab · 2 Ereignisse",  # the automation line keeps the header
            lines[1],
            "• ✓ " + lines[2][2:],
        ]
    )


def test_a_bundle_switched_to_english_before_its_claim_is_all_english(prov, monkeypatch):  # noqa: F811
    _lang(monkeypatch, "de")
    tg_route(window_s=60)
    announce_automation(rid="r-de")
    pass_()
    _lang(monkeypatch, "en")
    announce_needs_you(monkeypatch)
    pass_(2)  # joins the open bundle
    pass_(65)
    (sent,) = prov.sends()
    assert sent["text"].split("\n")[0] == "BattleLab · 2 events"
    assert "Automation failed" in sent["text"] and "Asks you a question · Session" in sent["text"]
    assert "fehlgeschlagen" not in sent["text"] and "lang" not in only()


def test_a_member_whose_row_cant_be_read_keeps_the_whole_copy_english(prov, monkeypatch):  # noqa: F811
    _lang(monkeypatch, "de")
    tg_route(window_s=60)
    announce_automation(rid="r-x")
    pass_()
    real = notify_routes._rows_by_tag
    monkeypatch.setattr(
        notify_routes, "_rows_by_tag", lambda bell: {} if real(bell) is not None else None
    )
    pass_(65)
    (sent,) = prov.sends()
    assert sent["text"].split("\n")[0] == "BattleLab · 1 event"
    assert "Automation failed" in sent["text"] and "lang" not in only()


def test_an_english_copy_records_no_language_and_reads_as_before(prov, monkeypatch):  # noqa: F811
    _lang(monkeypatch, "en")
    tg_route()
    announce_needs_you(monkeypatch)
    pass_()
    (sent,) = prov.sends()
    assert sent["text"].startswith("BattleLab · 1 event\n• Asks you a question · Session — ")
    assert "lang" not in only()  # the ledger is what an older build wrote


def test_an_unreadable_language_writes_the_copy_in_english(monkeypatch):
    def broken():
        raise OSError("prefs unreadable")

    monkeypatch.setattr(i18n, "effective_language", broken)
    assert notify_routes.copy_language() == i18n.SOURCE
    _lang(monkeypatch, "xx")
    assert notify_routes.copy_language() == i18n.SOURCE


def test_every_fixed_word_has_its_message_and_the_message_is_the_english():
    words = {**notify_routes._WORD_ID, **notifications._NEEDS_YOU_REASON_ID}
    english = (
        set(notifications.KIND_REASON.values())
        | set(notify_routes.WORKFLOW_LABEL.values())
        | set(notify_routes.CLASS_LABEL.values())
        | {notify_routes.NEEDS_YOU_FALLBACK, "Workflow failed", "Workflow", "Mission", "Session"}
    )
    assert english <= set(words)
    for text, mid in words.items():
        assert i18n.t("en", mid) == text, mid
        assert notify_routes._word(text, "de") != text or text in ("Workflow", "Mission"), mid
    for n in range(0, 12):
        old = f"BattleLab · {n} event{'s' if n != 1 else ''}"
        assert i18n.t("en", "notifications.copies.events", {"n": n}) == old
    assert i18n.t("en", "notifications.copies.resolved") == "BattleLab · ✓ resolved"


@pytest.mark.parametrize("kind", ["workflow", "mission", "automation", "session", "hq"])
@pytest.mark.parametrize("cls", sorted(set(notify_routes.CLASS_LABEL) | {"needs-you"}))
def test_a_label_translates_our_words_and_keeps_the_name(kind, cls):
    name = "Report «Q3» " + "x" * 90  # long enough to be cut
    row = {
        "reason": "Asks you a question",
        "source": {"kind": kind, "id": "a" * 16, "name": name},
    }
    if notify_source.valid(row["source"]) is None:
        pytest.skip("not a source this kind takes")
    cls = notify_routes.CLASS_NEEDS_YOU if cls == "needs-you" else cls
    en = notify_routes._label(row, cls)
    de = notify_routes._label(row, cls, "de")
    assert en == notify_routes._label(row, cls, i18n.SOURCE)
    assert len(de) <= notify_routes.LABEL_MAX and len(en) <= notify_routes.LABEL_MAX
    if kind != "session":
        assert "Report «Q3»" in de  # the name is data: never translated
    assert de != en


def test_a_delivery_with_an_unknown_language_is_not_a_delivery():
    d = notify_routes._delivery("delivered", 1.0)
    assert notify_routes._valid_delivery(d)
    assert notify_routes._valid_delivery({**d, "lang": "de"})
    assert not notify_routes._valid_delivery({**d, "lang": "xx"})
    assert not notify_routes._valid_delivery({**d, "lang": 3})
