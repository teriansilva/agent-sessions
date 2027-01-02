"""An HQ card's sentences in the operator's language (#2614 L2, step C): `card_text.msg`, what
the stores keep beside the English, and what the SPA's routes render. HQ's model, the voice
read-back and every other reader keep the English, byte for byte."""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import ast
import json
import re
import uuid
from pathlib import Path

import pytest

from agent_sessions import ask_operations, ask_proposals, ask_store, card_text, i18n
from agent_sessions.notify_text import Msg
from test_ask_operations import (  # noqa: F401 — fixtures are used by name
    _card,
    _confirm,
    _project,
    _propose_project,
    _result,
    _settled,
    ai,
    app,
    live,
)

SRC = Path(ask_operations.__file__).parent
# The emitted copy the package ships (`scripts/emit-locales.mjs`): a wheel has no `web/`.
EN = json.loads((SRC / "locales/en/cards.json").read_text(encoding="utf-8"))
EN_STEPS = json.loads((SRC / "locales/en/cardsSteps.json").read_text(encoding="utf-8"))


# ---- the message --------------------------------------------------------------------------------


def test_a_message_is_its_english_and_carries_its_id_and_values():
    m = card_text.msg("cards.session.renameDescribe", title="Ship it")
    assert isinstance(m, Msg) and m == "Renames it to “Ship it”."
    assert card_text.stored(m) == {
        "id": "cards.session.renameDescribe",
        "values": {"title": "Ship it"},
    }
    assert card_text.stored("Renames it.") is None


def test_a_value_too_long_to_store_is_plain_english_and_a_bad_id_is_a_bug():
    long = card_text.msg("cards.common.failed", detail="x" * (card_text.VALUE_MAX + 1))
    assert type(long) is str and long == "x" * (card_text.VALUE_MAX + 1) + ". Nothing changed."
    with pytest.raises(ValueError):
        card_text.msg("notifications.missions.stepsNotStarted")
    with pytest.raises(ValueError):
        card_text.msg("cards.common.failed", detail=True)


def test_a_cut_message_is_plain_text():
    m = card_text.msg("cards.session.archived")
    assert card_text.cap(m, 100) is m
    cut = card_text.cap(m, 4)
    assert type(cut) is str and cut == "Arch"


def test_every_card_message_the_server_names_is_in_the_english_catalog():
    used: set[str] = set()
    for path in SRC.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                if node.value.startswith("cards.") and " " not in node.value:
                    used.add(node.value)
            if isinstance(node, ast.JoinedStr):  # "cards.project.{verb}Done": its pieces
                used.update(
                    v.value
                    for v in node.values
                    if isinstance(v, ast.Constant) and str(v.value).startswith("cards.")
                )
    plain = {u for u in used if not u.endswith(".")}
    assert plain, "no card message found"
    assert not {u[len("cards.") :] for u in plain} - set(EN)
    steps = {
        node.value
        for path in SRC.rglob("*.py")
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and node.value.startswith("cardsSteps.")
        and " " not in node.value
    }
    assert steps, "no step or command message found"
    assert not {u[len("cardsSteps.") :] for u in steps} - set(EN_STEPS)
    for verb in ("archived", "unarchived"):
        for tail in ("PartlyWhy", "Partly", "Done"):
            assert f"project.{verb}{tail}" in EN


# ---- the stores ---------------------------------------------------------------------------------


def _with_message(text, text_msg):
    rec = {
        "type": "proposal",
        "turn_id": str(uuid.uuid4()),
        "action_id": "a" * 32,
        "kind": "operation",
        "op": "session.rename",
        "risk": "reversible",
        "binding": "b" * 64,
        "title": "x",
        "label": "Rename",
        "verb": "Rename",
        "text": text,
        "text_msg": text_msg,
        "needs": [],
    }
    return ask_store._admit(rec, [])


def test_a_record_keeps_the_message_only_while_it_renders_the_stored_words():
    m = card_text.msg("cards.session.renameDescribe", title="Ship it")
    assert _with_message(str(m), m.stored())["text_msg"] == m.stored()
    # Words that differ from the message's English: the message is dropped, the words stay.
    out = _with_message("Renames it to something else.", m.stored())
    assert "text_msg" not in out and out["text"] == "Renames it to something else."
    # An id the catalogs don't know, or a malformed entry, is dropped the same way.
    assert "text_msg" not in _with_message(str(m), {"id": "cards.no.suchKey", "values": {}})
    assert "text_msg" not in _with_message(str(m), {"id": m.id})


def test_a_value_the_credential_guard_would_change_is_never_stored(monkeypatch):
    m = card_text.msg("cards.session.renameDescribe", title="Ship it")
    monkeypatch.setattr(ask_store, "shown_text", lambda v, cap, secrets=None: "[withheld]")
    assert card_text.admit(m.stored(), str(m), lambda v: "[withheld]") is None


def test_a_sidecar_write_carries_the_message_and_a_later_plain_write_clears_it():
    m = card_text.msg("cards.session.archived")
    assert card_text.with_msgs({"outcome": m, "state": "done"}) == {
        "outcome": m,
        "state": "done",
        "outcome_msg": m.stored(),
    }
    assert card_text.with_msgs({"outcome": "plain"})["outcome_msg"] is None
    assert card_text.with_msgs({"reason": m})["reason_msg"] == m.stored()
    assert "outcome_msg" not in card_text.with_msgs({"state": "done"})


# ---- what the SPA reads -------------------------------------------------------------------------


def test_localize_renders_each_card_and_never_sends_a_message():
    m = card_text.msg("cards.common.renamed")
    body = {"turns": [{"proposals": [{"text": "x", "summary": str(m), "summary_msg": m.stored()}]}]}
    de = card_text.localize(body, "de")
    assert de["turns"][0]["proposals"][0] == {"text": "x", "summary": "Umbenannt."}
    en = card_text.localize(body, "en")
    assert en["turns"][0]["proposals"][0] == {"text": "x", "summary": "Renamed."}
    unknown = {"summary": "Renamed.", "summary_msg": {"id": "cards.no.suchKey", "values": {}}}
    assert card_text.localize(unknown, "de") == {"summary": "Renamed."}


def test_a_value_is_data_and_never_rendered():
    m = card_text.msg("cards.session.renameDescribe", title="{product} {n, plural, other {#}}")
    view = {"text": str(m), "text_msg": m.stored()}
    assert (
        card_text.localize(view, "de")["text"]
        == "Benennt sie in „{product} {n, plural, other {#}}“ um."
    )


def test_the_catalog_english_is_the_old_wording():
    """A sample of the sentences as they read before #2614 L2 C, byte for byte."""
    ops = {o.id: o for o in ask_operations._ops()}
    assert ops["project.delete"].describe({}, {"sessions": 1}) == (
        "Removes the project and its shared memory. Its 1 session is kept and go back to folder "
        "grouping. Its shared memory, name, colour and launch defaults are lost."
    )
    assert ops["sessions.archive_older"].describe({"days": 1}, {"matched": 1200}) == (
        "Archives every active session idle for more than 1 day (1200 now). Each can be "
        "unarchived."
    )
    assert ops["session.rename"].failure(500, "", {}) == "It did not go through. Nothing changed."
    assert ops["session.archive"].failure(500, "", {}) == (
        "Not archived: refused. Its agent may already have been stopped."
    )


# ---- end to end ---------------------------------------------------------------------------------


def test_a_card_reads_in_the_operators_language_and_the_model_keeps_english(live, ai, monkeypatch):
    pid = _project(live, "scratch")
    cid, got = _propose_project(live, ai, "rename", name="scratch-2")
    # The model was told the English, as before.
    assert "Renames scratch to “scratch-2”." in json.dumps(
        _result(got["script"]), ensure_ascii=False
    )
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    card = _card(live, cid)
    assert card["text"] == "Benennt scratch in „scratch-2“ um."
    assert not {k for k in card if k.endswith("_msg")}
    (rec,) = [
        r
        for r in ask_store.read(cid)
        if r.get("type") == "proposal" and r.get("kind") == "operation"
    ]
    assert rec["text"] == "Renames scratch to “scratch-2”."  # what HQ's model reads
    r = _confirm(live, card["action_id"])
    assert r.status_code == 202, r.text
    assert not {k for k in r.json()["proposal"] if k.endswith("_msg")}
    card = _settled(live, cid)
    assert card["state"] == "done" and card["summary"] == "Umbenannt."
    (row,) = ask_store.read_proposals(cid)
    assert row["outcome"] == "Renamed." and row["outcome_msg"]["id"] == "cards.common.renamed"
    monkeypatch.setattr(i18n, "effective_language", lambda: "en")
    assert _card(live, cid)["summary"] == "Renamed."
    assert pid


@pytest.mark.parametrize("resumes", [False, True])
def test_a_card_a_restart_interrupts_keeps_its_message_through_the_store(
    live, ai, monkeypatch, resumes
):
    """Hermes on #2918: startup's recovery writes its sentence with its message, so the card
    reads in the operator's language after a restart, as a tap's settle does."""
    _project(live, "scratch")
    cid, _got = _propose_project(live, ai, "rename", name="scratch-2")
    with ask_store.proposals_lock(cid):
        rows = ask_store.read_proposals(cid)
        rows[0]["state"] = ask_operations.DECIDING
        ask_store.write_proposals(cid, rows)
    monkeypatch.setattr(ask_operations, "resumes_after_a_stop", lambda row: resumes)
    ask_proposals.recover(cid)
    (row,) = ask_store.read_proposals(cid)
    field, key = ("outcome", "outcome_msg") if resumes else ("reason", "reason_msg")
    msg_id = "cards.common.resumeAfterStop" if resumes else "cards.common.interrupted"
    assert row[key] == {"id": msg_id, "values": {}}
    assert row[field] == card_text.msg(msg_id)  # the English every other reader keeps
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    card = _card(live, cid)
    shown = card["summary"] if resumes else card["reason"]
    assert shown == i18n.t("de", msg_id) and shown != row[field]


def test_an_interrupted_operation_reads_in_the_operators_language(monkeypatch):
    said = card_text.msg("cards.common.interrupted")
    assert said == (
        "BattleLab stopped while this ran. It may have run; check the target. It is not retried."
    )
    assert i18n.t("de", said.id, said.values).startswith("BattleLab wurde beendet")
    assert ask_proposals.card_text is card_text


# ---- a stale card's reason ----------------------------------------------------------------------


def test_every_reason_a_card_goes_stale_for_has_its_sentence():
    codes = set(ask_operations._DRIVER_MOVED.values())
    calls = [
        node
        for path in SRC.glob("*.py")
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
        if isinstance(node, ast.Call)
        and (getattr(node.func, "id", "") == "_why" or getattr(node.func, "attr", "") == "_why")
    ]
    for node in calls:
        if isinstance(node.args[0], ast.Constant):  # else a code from `_DRIVER_MOVED`
            codes.add(node.args[0].value)
    assert len(codes) > 20
    assert not {f"stale.{c}" for c in codes} - set(EN)


def test_a_stale_card_reads_in_the_operators_language_and_keeps_its_english():
    why = ask_operations.changed({"sessions": 2}, {"sessions": 3})
    assert why == "it now has 3 sessions, not the 2 shown"
    said = ask_operations.stale_said(why)
    assert said == "it now has 3 sessions, not the 2 shown since this was proposed; nothing ran"
    assert i18n.t("de", said.id, said.values).startswith("Es hat jetzt 3 Sitzungen")
    # A reason a module builds itself (an older card's words) stays the plain English sentence.
    assert ask_operations.stale_said("it moved") == "it moved since this was proposed; nothing ran"
    assert card_text.stored(ask_operations.stale_said("it moved")) is None


def test_a_card_whose_team_cannot_be_shown_says_so_in_the_operators_language(monkeypatch):
    monkeypatch.setattr(ask_operations, "shown_display", lambda row: None)
    row = {
        "state": ask_operations.PENDING,
        "op": "team.assemble",
        "facts": {"team": "d" * 64},
        "reason_msg": {"id": "cards.common.crashed", "values": {}},  # an older reason's message
    }
    out = ask_operations.view(row)
    assert out["can_confirm"] is False and out["reason"] == ask_operations.TEAM_HIDDEN
    assert out["reason_msg"] == {"id": "cards.common.teamHidden", "values": {}}
    assert card_text.localize(out, "de")["reason"].startswith("Sein Team kann")


# ---- a step list and the command card (`cardsSteps`) --------------------------------------------


def test_a_step_outcome_reads_in_the_operators_language_and_quotes_its_cards_message():
    from agent_sessions import ask_steps

    rows = {
        "a": {"id": "a", "state": "done", "outcome": "Renamed.", "outcome_msg": None},
        "b": {"id": "b", "state": "failed", "outcome": card_text.msg("cards.common.crashed")},
        "c": {"id": "c", "state": "done", "outcome": "x" * 900},
    }
    rows["b"]["outcome_msg"] = card_text.stored(rows["b"]["outcome"])
    rows["c"]["outcome_msg"] = {"id": "cards.common.crashed", "values": {}}

    def step(cards, **kw):
        return {"sid": "s1", "title": "t", "cards": cards, "needs": [], **kw}

    def one(cards, **kw):
        view = ask_steps.derive({"id": "l", "revision": 1, "steps": [step(cards, **kw)]}, rows)
        return ask_steps.public(view)["steps"][0]

    both = one(["a", "b"])
    assert both["outcome"] == "1 of 2 done; 1 did not"
    assert card_text.localize(both, "de")["outcome"] == "1 von 2 erledigt; 1 nicht"
    assert "outcome_msg" not in card_text.localize(both, "de")
    assert one(["a", "b"], skipped=True)["outcome"] == "1 of 2 had already run"
    # One card: the step quotes the card's own words, and so its message.
    alone = one(["b"])
    assert alone["outcome"] == rows["b"]["outcome"]
    assert card_text.localize(alone, "de")["outcome"].startswith(
        i18n.t("de", "cards.common.crashed")[:20]
    )
    # Words the step cuts are plain text: the cut never carries the card's message.
    cut = one(["c"])
    assert len(cut["outcome"]) < 900 and cut["outcome_msg"] is None
    assert card_text.localize(cut, "de")["outcome"] == cut["outcome"]


def test_a_command_cards_reason_carries_its_message_only_while_it_renders_the_stored_words():
    from agent_sessions import hq_shell

    said = hq_shell.interrupted_reason({"action": "write"})
    assert said == hq_shell.brand.named(hq_shell.INTERRUPTED_REASON_WRITE)
    entry = {
        "id": "a" * 32,
        "turn_id": str(uuid.uuid4()),
        "kind": "command",
        "state": "interrupted",
        "binding": "b" * 64,
        "action": "run",
        "cwd": "/tmp",
        "timeout": 30,
        "command": "true",
        "reason": str(said),
        "reason_msg": card_text.stored(said),
    }
    kept = ask_store._admit_kind(entry, [], fresh=True)
    assert kept["reason_msg"] == {"id": "cardsSteps.command.interruptedWrite", "values": {}}
    shown = card_text.localize(hq_shell.view(kept), "de")
    assert shown["reason"].startswith("BattleLab wurde beendet") and "reason_msg" not in shown
    # Other words under the same message: the message is dropped, the words stay.
    assert "reason_msg" not in ask_store._admit_kind({**entry, "reason": "other"}, [], fresh=True)


# ---- a calendar card's time ---------------------------------------------------------------------

EN_CALENDAR = json.loads((SRC / "locales/en/cardsCalendar.json").read_text(encoding="utf-8"))
_FACTS = {"calendar": "Work", "account": "me@example.com", "host": "dav.example", "connection": "c"}
_DAY = "2026-12-24/2026-12-24"
_DAYS = "2026-12-24/2026-12-27"
_SEP = "2026-09-03T15:00/2026-09-03T15:30@Europe/Berlin"
_NIGHT = "2026-12-31T23:00/2027-01-01T01:00@Europe/Berlin"
_NY = "2026-12-24T09:05/2026-12-24T10:00@America/New_York"
_TIMES = (_DAY, _DAYS, _SEP, _NIGHT, _NY)


def _said_time_before(said: str) -> str:
    """`ask_calendar.said_time` as it was before #2614 L2's date helper: the English to keep."""
    period, _, zone = said.partition("@")
    a, _, b = period.partition("/")
    (d1, _, t1), (d2, _, t2) = a.partition("T"), b.partition("T")

    def day(text: str) -> str:
        from datetime import date

        d = date.fromisoformat(text)
        return f"{d:%a}, {d.day} {d:%b %Y}"

    if not zone:
        return f"{day(d1)}, all day" if d1 == d2 else f"{day(d1)} to {day(d2)}, all day"
    if d1 == d2:
        return f"{day(d1)}, {t1} to {t2} ({zone})"
    return f"{day(d1)}, {t1} to {day(d2)}, {t2} ({zone})"


@pytest.mark.parametrize("said", _TIMES)
def test_a_time_in_english_is_the_old_wording(said):
    assert card_text.said_when(i18n.SOURCE, said) == _said_time_before(said)


def test_every_forge_message_the_server_names_is_in_the_english_catalog():
    text = (SRC / "ask_forge.py").read_text(encoding="utf-8")
    said = json.loads((SRC / "locales/en/cardsForge.json").read_text(encoding="utf-8"))
    ends = {"edited", "closed", "reopened", "labelled"}
    asked = {f"{k}Describe" for k in ("comment", "close", "reopen", "labels")}
    named = set(re.findall(r'"cardsForge\.forge\.(\w+)"', text))
    assert {f"forge.{k}" for k in ends | asked | named} == set(said)


def test_every_calendar_time_message_the_server_names_is_in_the_english_catalog():
    used = {
        node.value
        for path in SRC.rglob("*.py")
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and node.value.startswith("cardsCalendar.")
        and " " not in node.value
    }
    assert "cardsCalendar.time.added" in used
    assert not {u[len("cardsCalendar.") :] for u in used if not u.endswith(".")} - set(EN_CALENDAR)
    for tail in ("", "Was", "There", "WasThere"):
        assert f"time.changed{tail}" in EN_CALENDAR


@pytest.mark.parametrize("said", _TIMES)
def test_an_added_appointment_keeps_its_english_and_stores_its_time_as_kept(said):
    from agent_sessions import ask_calendar as cal

    fields = {"title": "Dentist", "time": said}
    old = _said_time_before(said)
    at = "“Work”, account “me@example.com” on dav.example"
    described = cal._describe(cal.ADD, fields, _FACTS)
    assert described == f"Adds “Dentist”, {old}. {at}."
    stored = card_text.stored(described)
    assert stored["values"]["when"] == said
    assert card_text.admit(stored, described, lambda v: v) == stored
    did = card_text.msg("cardsCalendar.time.added", title="Dentist", when=said, **cal._at(_FACTS))
    assert did == f"Added: “Dentist”, {old}. {at}."
    there = card_text.msg(
        "cardsCalendar.time.addedThere", title="Dentist", when=said, **cal._at(_FACTS)
    )
    lost = "The server's answer was lost, so there is no Undo."
    assert there == f"It is there: “Dentist”, {old}. {at}. {lost}"


@pytest.mark.parametrize(
    ("fields", "english"),
    [
        (
            {"time": _SEP},
            "Changed: now Thu, 3 Sep 2026, 15:00 to 15:30 (Europe/Berlin).",
        ),
        (
            {"time": _SEP, "was": _NIGHT, "title": "Neu", "place": "", "notes": "x"},
            "Changed: now Thu, 3 Sep 2026, 15:00 to 15:30 (Europe/Berlin), was Thu, 31 Dec 2026, "
            "23:00 to Fri, 1 Jan 2027, 01:00, now called “Neu”, no place, new notes.",
        ),
        (
            {"time": _SEP, "was": _NY, "place": "Room 1", "notes": ""},
            "Changed: now Thu, 3 Sep 2026, 15:00 to 15:30 (Europe/Berlin), was Thu, 24 Dec 2026, "
            "09:05 to 10:00 (America/New_York), place “Room 1”, no notes.",
        ),
        (
            {"time": _DAYS, "was": _SEP},
            "Changed: now Thu, 24 Dec 2026 to Sun, 27 Dec 2026, all day, was Thu, 3 Sep 2026, "
            "15:00 to 15:30 (Europe/Berlin).",
        ),
    ],
)
def test_a_changed_time_keeps_its_english(fields, english):
    from agent_sessions import ask_calendar as cal

    at = "“Work”, account “me@example.com” on dav.example"
    did = cal._changed(cal.CHANGE, fields, _FACTS)
    assert did == f"{english[:-1]}. {at}."
    there = cal._changed(cal.CHANGE, fields, _FACTS, there=True)
    lost = "The server's answer was lost, so there is no Undo."
    assert there == f"It stands as asked: c{english[1:-1]}. {at}. {lost}"
    for said in (did, there):
        stored = card_text.stored(said)
        assert stored["values"]["when"] == fields["time"]
        assert card_text.admit(stored, said, lambda v: v) == stored


def test_a_calendar_card_says_its_time_in_the_readers_language():
    from agent_sessions import ask_calendar as cal

    fields = {"time": _SEP, "was": _NIGHT, "title": "Neu", "place": "", "notes": "x"}
    did = cal._changed(cal.CHANGE, fields, _FACTS)
    assert card_text.render(card_text.stored(did), did, "de") == (
        "Geändert: jetzt Do., 3. Sept. 2026, 15:00 bis 15:30 (Europe/Berlin), vorher Do., "
        "31. Dez. 2026, 23:00 bis Fr., 1. Jan. 2027, 01:00, heißt jetzt „Neu“, kein Ort, "
        "neue Notizen. „Work“, Konto „me@example.com“ auf dav.example."
    )
    added = cal._describe(cal.ADD, {"title": "Zahnarzt", "time": _DAYS}, _FACTS)
    assert card_text.render(card_text.stored(added), added, "de") == (
        "Fügt „Zahnarzt“ hinzu: Do., 24. Dez. 2026 bis So., 27. Dez. 2026, ganztägig. "
        "„Work“, Konto „me@example.com“ auf dav.example."
    )
    view = card_text.localize({"text": str(added), "text_msg": card_text.stored(added)}, "de")
    assert view == {"text": card_text.render(card_text.stored(added), added, "de")}


def test_a_time_in_a_language_without_the_sentence_is_english_too(monkeypatch):
    """A language whose catalog lacks the sentence reads it in English (`i18n.t`'s fallback): its
    time is English too, never another language's day inside an English sentence."""
    m = card_text.msg(
        "cardsCalendar.time.added", title="T", when=_SEP, calendar="c", account="a", host="h"
    )
    monkeypatch.setattr(i18n, "translated", lambda lang, msg_id: lang == i18n.SOURCE)
    said = card_text.render(card_text.stored(m), m, "de")
    assert "Thu, 3 Sep 2026, 15:00 to 15:30 (Europe/Berlin)" in said


@pytest.mark.parametrize("bad", ["", "2026-12-24", "2026-12-24T15:00/2026-12-24T15:30", "x/y@Z"])
def test_a_malformed_time_is_never_stored_and_reads_as_its_english(bad):
    entry = {"id": "cardsCalendar.time.added", "values": {"title": "T", "when": bad}}
    assert card_text.admit(entry, "Added: “T”, x.", lambda v: v) is None
    assert card_text.render(entry, "Added: “T”, x.", "de") == "Added: “T”, x."
    with pytest.raises(ValueError):
        card_text.msg("cardsCalendar.time.added", title="T", when=bad)


def test_a_timed_message_survives_a_copy():
    import copy
    import pickle

    m = card_text.msg(
        "cardsCalendar.time.added", title="T", when=_DAY, calendar="c", account="a", host="h"
    )
    for again in (pickle.loads(pickle.dumps(m)), copy.deepcopy(m)):
        assert again == m and card_text.stored(again) == card_text.stored(m)
