"""Calendar entries and contacts as text (#2881): what is read, what a change may touch, what is
refused, and that nothing with guests ever leaves."""

from __future__ import annotations

from datetime import UTC, date, datetime

import pytest

from agent_sessions import pim_text as pim
from agent_sessions.pim_text import Unsupported, When

NOW = datetime(2026, 12, 24, 18, 0, tzinfo=UTC)
BERLIN = pim.zone("Europe/Berlin")


def at(day: int, hour: int, minute: int = 0) -> When:
    return When(at=pim.instant(date(2027, 1, day), hour, minute, BERLIN), zone="Europe/Berlin")


#: Everything a change must carry over: a zone table with its own DTSTART, folds (one inside a
#: character), unknown properties and parameters, a reminder with its own DESCRIPTION, odd order.
FULL = (
    b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Other//App 1.0//DE\r\n"
    b"X-WR-CALNAME;X-A=\"b;c:d\":Mine\r\n"
    b"BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\n"
    b"TZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n"
    b"BEGIN:VEVENT\r\nUID:abc-1\r\nDTSTAMP:20261201T100000Z\r\nSEQUENCE:4\r\n"
    b"DTSTART;TZID=Europe/Berlin:20270107T150000\r\nDTEND;TZID=Europe/Berlin:20270107T153000\r\n"
    b"SUMMARY;LANGUAGE=de:Besichtigung\\, Elmstra\xc3\r\n \x9fe 4\r\n"
    b"DESCRIPTION:Schl\xc3\xbcssel mitnehmen\\nTel\\; siehe\r\n  Kontakt\r\n"
    b"CATEGORIES:RENT,\"A\"\r\nx-odd;VALUE=text;X-P=1,\"2,3\":kept: as; is\r\n"
    b"BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n"
    b"LOCATION:Elmstra\xc3\x9fe 4\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
)  # fmt: skip


def one(raw: bytes) -> dict:
    (e,) = pim.events(pim.parse(raw))
    return e


def diff(a: bytes, b: bytes) -> tuple[set, set]:
    x, y = a.split(b"\r\n"), b.split(b"\r\n")
    return set(x) - set(y), set(y) - set(x)


# ---- reading ----------------------------------------------------------------------------------


def test_an_entry_is_read_and_carried_byte_for_byte():
    doc = pim.parse(FULL)
    assert not doc.broken and doc.render() == FULL
    e = one(FULL)
    assert e["title"] == "Besichtigung, Elmstraße 4" and e["place"] == "Elmstraße 4"
    assert e["notes"] == "Schlüssel mitnehmen\nTel; siehe Kontakt"
    assert e["start"] == at(7, 15) and e["end"].at == at(7, 15, 30).at
    assert not (e["private"] or e["guests"] or e["repeats"] or e["cancelled"])


def event(*rows: str) -> bytes:
    body = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:u", *rows]
    return "\r\n".join([*body, "END:VEVENT", "END:VCALENDAR", ""]).encode()


def test_ends_days_and_zones():
    e = one(event("DTSTART;VALUE=DATE:20270107"))
    assert (e["start"].day, e["end"].day) == (date(2027, 1, 7), date(2027, 1, 8))
    e = one(event("DTSTART;TZID=Europe/Berlin:20270327T230000", "DURATION:PT4H"))
    assert e["end"].at.isoformat() == "2027-03-28T04:00:00+02:00", "four real hours"
    odd = "TZID=Custom/Office:20270107T1"
    e = one(event(f"DTSTART;{odd}50000", f"DTEND;{odd}60000"))
    assert e["start"].floating and e["start"].zone == "Custom/Office"
    assert one(event("DTSTART:20270107T150000"))["start"].floating
    assert one(event("DTSTART:20270107T150000Z"))["start"].zone == "UTC"
    for bad in ("DTSTART:20271307T150000Z", "DTSTART:soon", "SUMMARY:no start"):
        assert pim.events(pim.parse(event(bad))) == []


def test_marks_private_guests_repeats():
    e = one(event("DTSTART:20270107T150000Z", "CLASS:confidential", "RRULE:FREQ=DAILY",
                  "ORGANIZER;CN=X:MAILTO:Boss@Example.com", "STATUS:cancelled"))  # fmt: skip
    assert e["private"] and e["repeats"] and e["guests"] and e["cancelled"]
    assert e["organiser"] == "boss@example.com"


def test_a_broken_line_is_skipped_when_read_and_refused_when_changed():
    raw = event("DTSTART:20270107T150000Z", "SUMMARY:Fine", "this is no property")
    assert one(raw)["title"] == "Fine"
    with pytest.raises(Unsupported) as e:
        pim.change_event(raw, NOW, title="x")
    assert e.value.code == "broken"
    for cut in (FULL[:-20], FULL.replace(b"END:VALARM\r\n", b""), FULL + b"\xff\xfe:x\r\n"):
        with pytest.raises(Unsupported):
            pim.change_event(cut, NOW, title="x")


def test_size_and_depth_are_bounded():
    with pytest.raises(Unsupported):
        pim.parse(b"A" * (pim.ENTRY_MAX + 1))
    with pytest.raises(Unsupported):
        pim.parse(b"BEGIN:X\r\n" * 9)
    with pytest.raises(Unsupported):
        pim.parse(b"A:1\n" * (pim.LINES_MAX + 1))


# ---- building -----------------------------------------------------------------------------------


def test_a_new_appointment_reads_back_as_given():
    title = "Viewing, Elm Street 4; 2nd floor \\ " + "ß" * 60
    raw = pim.new_event("u-1", title, at(7, 15), at(7, 15, 30), NOW, "Elm Street 4", "a\nb;c,d")
    pim.check_outgoing(raw)
    assert all(len(x) <= 75 for x in raw.split(b"\r\n")) and b"DTSTART:20270107T140000Z" in raw
    e = one(raw)
    assert (e["title"], e["place"], e["notes"]) == (title, "Elm Street 4", "a\nb;c,d")
    assert e["start"].at == at(7, 15).at
    day = pim.new_event("u", "x", When(day=date(2027, 1, 7)), When(day=date(2027, 1, 8)), NOW)
    assert b"DTSTART;VALUE=DATE:20270107\r\n" in day


@pytest.mark.parametrize("sep", ["\r\n", "\n", "\r", "\u2028", "\x85", "\x0b"])
def test_text_can_never_become_a_line_of_its_own(sep):
    evil = f"Hi{sep}ATTENDEE:mailto:a@example.com{sep}END:VEVENT"
    raw = pim.new_event("u", evil, at(7, 15), at(7, 16), NOW, evil, evil)
    pim.check_outgoing(raw)
    assert not one(raw)["guests"] and len(pim.events(pim.parse(raw))) == 1
    changed = pim.change_event(FULL, NOW, title=evil, notes=evil, place=evil)
    pim.check_outgoing(changed)
    card = pim.new_contact("u", evil, [("note", evil)], NOW)
    assert len(pim.parse(card).owners("VCARD")) == 1


def test_times_that_make_no_sense_are_refused():
    for start, end in (
        (at(7, 15), at(7, 15)),
        (at(7, 15), When(day=date(2027, 1, 8))),
        (When(day=date(2027, 1, 7)), When(day=date(2027, 1, 7))),
        (When(at=datetime(2027, 1, 7, 15), floating=True), at(7, 16)),
    ):
        with pytest.raises(Unsupported) as e:
            pim.new_event("u", "x", start, end, NOW)
        assert e.value.code == "bad_time"
    with pytest.raises(Unsupported) as e:
        pim.instant(date(2027, 3, 28), 2, 30, BERLIN)
    assert e.value.code == "no_such_time"
    with pytest.raises(Unsupported) as e:
        pim.instant(date(2027, 10, 31), 2, 30, BERLIN)
    assert e.value.code == "twice"
    for name in ("Nowhere/Town", "../../etc/passwd", "", "Europe/Berlin\n"):
        with pytest.raises(Unsupported):
            pim.zone(name)


# ---- changing an appointment --------------------------------------------------------------------


def test_a_change_touches_only_its_own_lines():
    got = pim.change_event(FULL, NOW, title="Übergabe")
    gone, new = diff(FULL, got)
    assert gone == {b"SUMMARY;LANGUAGE=de:Besichtigung\\, Elmstra\xc3", b" \x9fe 4", b"SEQUENCE:4",
                    b"DTSTAMP:20261201T100000Z"}  # fmt: skip
    assert new == {"SUMMARY:Übergabe".encode(), b"SEQUENCE:5", b"DTSTAMP:20261224T180000Z",
                   b"LAST-MODIFIED:20261224T180000Z"}  # fmt: skip
    assert got.index(b"LAST-MODIFIED") < got.index(b"BEGIN:VALARM")
    # The reminder's own DESCRIPTION and the zone table's DTSTART are other components' lines.
    got = pim.change_event(FULL, NOW, notes="new", start=at(8, 9), end=at(8, 10))
    assert b"DESCRIPTION:Reminder\r\n" in got and b"DTSTART:19701025T030000\r\n" in got
    assert b"DESCRIPTION:new\r\n" in got


def test_a_moved_entry_keeps_its_zone_and_its_kind_of_end():
    got = pim.change_event(FULL, NOW, start=at(8, 9), end=at(8, 10))
    assert b"DTSTART;TZID=Europe/Berlin:20270108T090000\r\n" in got
    raw = event("DTSTART:20270107T150000Z", "DURATION:PT1H")
    got = pim.change_event(raw, NOW, start=at(8, 9), end=at(8, 10))
    assert b"DTSTART:20270108T080000Z\r\nDTEND:20270108T090000Z\r\n" in got
    assert b"DURATION" not in got
    got = pim.change_event(event("DTSTART:20270107T150000Z"), NOW, start=at(8, 9), end=at(8, 10))
    assert one(got)["end"].at == at(8, 10).at
    assert one(pim.change_event(FULL, NOW, cancelled=True))["cancelled"]


START = "DTSTART:20270107T150000Z"


@pytest.mark.parametrize(
    ("rows", "code"),
    [
        ((START, "ATTENDEE;PARTSTAT=ACCEPTED:mailto:a@example.com"), "guests"),
        ((START, "ORGANIZER:mailto:a@example.com"), "guests"),
        ((START, "BEGIN:VALARM", "attendee:mailto:a@example.com", "END:VALARM"), "guests"),
        ((START, "RRULE:FREQ=WEEKLY"), "repeats"),
        ((START, "RECURRENCE-ID:20270107T150000Z"), "repeats"),
        ((START, "CLASS:PRIVATE"), "private"),
        ((START, "SUMMARY:a", "SUMMARY:b"), "ambiguous"),
        ((START, "SEQUENCE:many"), "broken"),
        ((START, "X-ALT-DESC;FMTTYPE=text/html:<b>a</b>"), "twin"),
        (("DTSTART;TZID=Custom:20270107T150000",), "unknown_zone"),
        ((START, "BEGIN:VALARM", "TRIGGER;VALUE=DATE-TIME:20270107T14Z", "END:VALARM"), "alarm"),
    ],
)  # fmt: skip
def test_what_cannot_be_changed_safely_is_refused(rows, code):
    with pytest.raises(Unsupported) as e:
        pim.change_event(event(*rows), NOW, title="x", notes="y", start=at(8, 9), end=at(8, 10))
    assert e.value.code == code


def test_two_entries_and_an_invitation_are_refused():
    two = event(START).replace(b"END:VCALENDAR", b"BEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VCALENDAR")
    invited = event(START).replace(b"VERSION:2.0", b"METHOD:REQUEST")
    for raw, code in ((two, "repeats"), (invited, "guests"), (b"", "not_event")):
        with pytest.raises(Unsupported) as e:
            pim.change_event(raw, NOW, title="x")
        assert e.value.code == code


# ---- contacts -----------------------------------------------------------------------------------

CARD = (
    b"BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c1\r\nFN:Anna Example\r\nN:Example;Anna;;;\r\n"
    b"ORG:Example\\, Ltd;Sales\r\nTEL;TYPE=CELL,VOICE:+49 151 1\r\nitem1.TEL;TYPE=home:030 22\r\n"
    b"item1.X-ABLABEL:Office\r\nTEL;VALUE=uri:tel:+49-30-33\r\nEMAIL;TYPE=work:anna@example.com\r\n"
    b"ADR;TYPE=home:;;Elm Street 4;Town;;12345;DE\r\nNOTE:Key\\nat Bob\r\nPHOTO;ENCODING=b:AAAA\r\n"
    b"REV:20260101T000000Z\r\nEND:VCARD\r\n"
)


def test_a_contact_is_read_without_its_photo():
    got = pim.contact(pim.parse(CARD))
    assert got == {
        "name": "Anna Example", "org": "Example, Ltd, Sales",
        "phones": [{"value": "+49 151 1", "label": "cell voice"},
                   {"value": "030 22", "label": "home"}, {"value": "+49-30-33", "label": ""}],
        "emails": [{"value": "anna@example.com", "label": "work"}],
        "addresses": [{"value": "Elm Street 4, Town, 12345, DE", "label": "home"}],
        "note": "Key\nat Bob",
    }  # fmt: skip


def test_a_contact_change_replaces_one_value_and_keeps_its_label():
    got = pim.change_contact(
        CARD,
        [
            {"field": "phone", "old": "030 22", "new": "030 44"},
            {"field": "phone", "old": "+49-30-33", "new": "+49 30 55"},
            {"field": "email", "new": "a@example.org"},
            {"field": "note", "new": "moved"},
        ],
        NOW,
    )
    pim.check_outgoing(got)
    assert diff(CARD, got) == (
        {b"item1.TEL;TYPE=home:030 22", b"TEL;VALUE=uri:tel:+49-30-33", b"NOTE:Key\\nat Bob",
         b"REV:20260101T000000Z"},
        {b"item1.TEL;TYPE=home:030 44", b"TEL;VALUE=uri:tel:+493055", b"EMAIL:a@example.org",
         b"NOTE:moved", b"REV:20261224T180000Z"},
    )  # fmt: skip


@pytest.mark.parametrize(
    ("raw", "change", "code"),
    [
        (CARD, {"field": "phone", "old": "030 99", "new": "030 1"}, "ambiguous"),
        (CARD, {"field": "phone", "new": "call me"}, "bad_value"),
        (CARD, {"field": "email", "new": "a@b, c@d"}, "bad_value"),
        (CARD, {"field": "FN", "new": "x"}, "bad_field"),
        (CARD, {"field": "address", "new": {"planet": "x"}}, "bad_value"),
        (CARD.replace(b"3.0", b"2.1"), {"field": "note", "new": "x"}, "old_format"),
        (CARD + CARD, {"field": "note", "new": "x"}, "not_contact"),
        (CARD.replace(b"NOTE:", b"KIND:group\r\nNOTE:"), {"field": "note", "new": "x"}, "group"),
    ],
)
def test_contact_changes_that_are_refused(raw, change, code):
    with pytest.raises(Unsupported) as e:
        pim.change_contact(raw, [change], NOW)
    assert e.value.code == code


def test_a_label_is_one_of_the_known_words_or_nothing():
    raw = CARD.replace(b"TYPE=CELL,VOICE", b"TYPE=CELL,hunter2-secret")
    assert pim.contact(pim.parse(raw))["phones"][0]["label"] == "cell"


def test_a_new_contact():
    where = {"street": "Elm Street 4", "postcode": "12345", "city": "Town; East"}
    raw = pim.new_contact("u", "Anna B Example", [("phone", "+49 151 1"), ("address", where)], NOW)
    pim.check_outgoing(raw)
    assert b"N:Example;Anna B;;;\r\n" in raw
    got = pim.contact(pim.parse(raw))
    assert got["addresses"][0]["value"] == "Elm Street 4, Town; East, 12345"


# ---- the last look ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "line",
    [
        b"ATTENDEE:mailto:a@example.com\r\n",
        b"attendee;CN=x:mailto:a@example.com\r\n",
        b"ATT\r\n ENDEE:mailto:a@example.com\r\n",
        b"A\r\n\tTTENDEE:mailto:a@example.com\r\n",
        b"item1.ORGANIZER:mailto:a@example.com\r\n",
        b"X-A:b\rATTENDEE:mailto:a@example.com\r\n",
        b'ATTENDEE;CN="a\x01":mailto:a@example.com\r\n',
        b"METHOD:REQUEST\r\n",
    ],
)
def test_nothing_with_guests_ever_leaves(line):
    raw = event(START).replace(b"UID:u\r\n", b"UID:u\r\n" + line)
    with pytest.raises(Unsupported) as e:
        pim.check_outgoing(raw)
    assert e.value.code == "guests"


def test_only_one_whole_entry_leaves():
    ok = event(START, "SUMMARY:the attendee: nobody")
    pim.check_outgoing(ok)
    for raw in (b"", ok + ok, ok[:-15], b"hello", ok.replace(b"UID:u", b"UID:\x00")):
        with pytest.raises(Unsupported):
            pim.check_outgoing(raw)


def test_what_counts_as_the_same_entry():
    tidied = (
        FULL.replace(b"\xc3\r\n \x9fe 4", b"\xc3\x9fe 4")
        .replace(b"20261201T100000Z", b"20261224T180000Z")
        .replace(b"PRODID:-//Other//App 1.0//DE", b"PRODID:-//Server//EN").replace(b"\r\n", b"\n")
    )  # fmt: skip
    assert pim.same(FULL, tidied)
    for a, b in (
        (b"RENT", b"RENTS"), (b"X-P=1", b"X-P=2"), (b"x-odd", b"x-even"),
        (b"TRIGGER:-PT15M\r\n", b""), (b"LOCATION:", b"LOCATION:x"),
    ):  # fmt: skip
        assert not pim.same(FULL, FULL.replace(a, b)), a
    assert not pim.same(FULL, b"\xff")
