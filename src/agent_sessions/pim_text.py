"""Calendar entries (iCalendar, RFC 5545) and contacts (vCard, RFC 6350) as text: read one, build a
new one, change named fields of one (#2881). No request leaves from here.

**A change touches only its own lines.** An entry is kept as its original bytes, line by line. A
change replaces or inserts the lines of the fields it names; every other byte stays, also those of
properties this module has never heard of. What it doesn't fully understand it refuses
(:class:`Unsupported`), before anything is sent.

**Never anything that makes a server write to people.** A calendar server mails the guests of an
entry by itself. So an entry with an ``ATTENDEE`` or ``ORGANIZER`` is never changed, none is ever
built, and :func:`check_outgoing` asks the final bytes again, on the unfolded lines.

Reading is lenient (a broken line is skipped), changing is strict (a broken entry is refused).
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

#: The largest entry read or written.
ENTRY_MAX = 256 * 1024
LINES_MAX = 4000
DEPTH_MAX = 4
PRODID = "-//HQ//Calendar//EN"
#: What HQ may write into one field, in characters.
TITLE_MAX, NOTES_MAX, VALUE_MAX = 200, 4000, 300

_NAME = rb"[A-Za-z0-9-]{1,80}"
_PARAM_VALUE = rb'(?:"[^"\x00-\x08\x0a-\x1f\x7f]*"|[^";:,\x00-\x08\x0a-\x1f\x7f]*)'
_LINE = re.compile(
    rb"(?:(" + _NAME + rb")\.)?(" + _NAME + rb")"
    rb"((?:;" + _NAME + rb"=" + _PARAM_VALUE + rb"(?:," + _PARAM_VALUE + rb")*)*):(.*)",
    re.DOTALL,
)
_PARAM = re.compile(
    rb";(" + _NAME + rb")=(" + _PARAM_VALUE + rb"(?:," + _PARAM_VALUE + rb")*)"
)  # fmt: skip
_PEOPLE = frozenset({"ATTENDEE", "ORGANIZER"})
#: Independent of the parser: such a property at the start of an unfolded line.
_PEOPLE_RE = re.compile(rb"(?im)^(?:[A-Z0-9-]+\.)?(?:ATTENDEE|ORGANIZER|METHOD)\s*[;:]")


class Unsupported(Exception):
    """This entry can't be changed here. ``code`` is short and stable, the text is for a person."""

    def __init__(self, code: str, said: str):
        super().__init__(said)
        self.code = code


@dataclass(frozen=True)
class Line:
    """One property line. ``raw`` is its original bytes, folds and line ends included."""

    raw: bytes
    path: tuple[str, ...]  # the components it stands in
    owner: int  # which component of the document, by its order; 0 is outside
    group: str = ""
    name: str = ""  # upper case; "" for a line that can't be read
    params: tuple[tuple[str, str], ...] = ()
    value: str = ""

    def param(self, name: str) -> str:
        return next((v for k, v in self.params if k == name), "")


@dataclass
class Doc:
    lines: list[Line] = field(default_factory=list)
    broken: bool = False
    eol: bytes = b"\r\n"

    def render(self) -> bytes:
        return b"".join(x.raw for x in self.lines)

    def owners(self, *path: str) -> list[int]:
        """The components with exactly this path, in order."""
        return [x.owner for x in self.lines if x.path == path and x.name == "BEGIN"]

    def within(self, owner: int) -> Iterator[Line]:
        """The component's own lines, without those of components inside it."""
        return (x for x in self.lines if x.owner == owner and x.name not in ("BEGIN", "END"))


def _physical(raw: bytes) -> Iterator[bytes]:
    at = 0
    while at < len(raw):
        end = raw.find(b"\n", at)
        end = len(raw) if end < 0 else end + 1
        yield raw[at:end]
        at = end


def _logical(raw: bytes) -> Iterator[tuple[bytes, bytes]]:
    """``(raw, unfolded)`` per property. Unfolded as BYTES: a fold may stand inside a character."""
    held, text = b"", b""
    for line in _physical(raw):
        bare = line[:-1] if line.endswith(b"\n") else line
        bare = bare[:-1] if bare.endswith(b"\r") else bare
        if held and line[:1] in (b" ", b"\t"):
            held, text = held + line, text + bare[1:]
            continue
        if held:
            yield held, text
        held, text = line, bare
    if held:
        yield held, text


def parse(raw: bytes) -> Doc:
    if len(raw) > ENTRY_MAX:
        raise Unsupported("too_large", "that entry is too large")
    doc = Doc(eol=b"\r\n" if b"\r\n" in raw or b"\n" not in raw else b"\n")
    stack: list[tuple[str, int]] = []
    count = 0
    for whole, text in _logical(raw):
        if len(doc.lines) >= LINES_MAX:
            raise Unsupported("too_large", "that entry is too large")
        if not text.strip():
            doc.lines.append(Line(whole, tuple(n for n, _ in stack), stack[-1][1] if stack else 0))
            continue
        m = _LINE.fullmatch(text)
        try:
            if m is None:
                raise ValueError
            group, name, params, value = (
                (g or b"").decode("utf-8", errors="strict") for g in m.groups()
            )
            pairs = tuple(
                (k.decode().upper(), v.decode("utf-8").replace('"', ""))
                for k, v in _PARAM.findall(params.encode())
            )
        except ValueError:  # UnicodeDecodeError is one
            doc.broken = True
            doc.lines.append(Line(whole, tuple(n for n, _ in stack), stack[-1][1] if stack else 0))
            continue
        name = name.upper()
        if name == "BEGIN":
            count += 1
            stack.append((value.strip().upper(), count))
            if len(stack) > DEPTH_MAX:
                raise Unsupported("too_deep", "that entry is nested too deeply")
        path = tuple(n for n, _ in stack)
        owner = stack[-1][1] if stack else 0
        doc.lines.append(Line(whole, path, owner, group.upper(), name, pairs, value))
        if name == "END":
            if not stack or stack[-1][0] != value.strip().upper():
                doc.broken = True
            else:
                stack.pop()
    if stack:
        doc.broken = True
    return doc


# ---- text ---------------------------------------------------------------------------------------


def unescape(value: str) -> str:
    return re.sub(r"\\(.)", lambda m: "\n" if m[1] in "nN" else m[1], value, flags=re.DOTALL)


def _parts(value: str) -> list[str]:
    """A structured value (N, ADR) split at its bare semicolons, each part unescaped."""
    out, cur, i = [], "", 0
    while i < len(value):
        if value[i] == "\\" and i + 1 < len(value):
            cur, i = cur + value[i : i + 2], i + 2
            continue
        if value[i] == ";":
            out.append(cur)
            cur = ""
        else:
            cur += value[i]
        i += 1
    return [unescape(p) for p in (*out, cur)]


def clean(value: object, limit: int, *, lines: bool = False) -> str:
    """Text as HQ may write it into a field: no control characters, one line unless ``lines``."""
    if not isinstance(value, str):
        raise Unsupported("bad_value", "that is not text")
    said = value.replace("\r\n", "\n").replace("\r", "\n")
    if not lines:
        said = said.replace("\n", " ")
    said = "".join(c for c in said if c == "\n" or (c.isprintable())).strip()
    if len(said) > limit:
        raise Unsupported("too_long", f"that text is longer than {limit} characters")
    return said


def escape(value: str) -> str:
    out = value.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,")
    return out.replace("\n", "\\n")


def _fold(text: str, eol: bytes) -> bytes:
    """One property line, folded at 75 octets, never inside a character."""
    out, cur = [], b""
    for ch in text:
        b = ch.encode("utf-8")
        if len(cur) + len(b) > 75:
            out.append(cur)
            cur = b" "
        cur += b
    out.append(cur)
    return eol.join(out) + eol


# ---- time ---------------------------------------------------------------------------------------


@dataclass(frozen=True)
class When:
    """A start or an end: a day, an instant in a zone, or a floating local time."""

    day: date | None = None
    at: datetime | None = None  # aware, unless `floating`
    zone: str = ""  # the zone's name as written; "UTC" for a Z time
    floating: bool = False


def zone(name: str) -> ZoneInfo:
    try:
        if not re.fullmatch(r"[A-Za-z0-9_+/-]{1,64}", name):
            raise ValueError
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        raise Unsupported("unknown_zone", "HQ doesn't know that time zone") from None


def instant(day: date, hour: int, minute: int, tz: ZoneInfo) -> datetime:
    """A local time as an instant. One the clock change skips or repeats is refused: guessing would
    put an appointment an hour off."""
    naive = datetime(day.year, day.month, day.day, hour, minute)
    first, second = naive.replace(tzinfo=tz, fold=0), naive.replace(tzinfo=tz, fold=1)
    if first.astimezone(UTC).astimezone(tz).replace(tzinfo=None) != naive:
        raise Unsupported("no_such_time", "the clocks skip that time on that day")
    if first.utcoffset() != second.utcoffset():
        raise Unsupported("twice", "the clocks go through that time twice on that day")
    return first


_DATE = re.compile(r"(\d{4})(\d\d)(\d\d)")
_DATETIME = re.compile(r"(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(Z?)")
_DURATION = re.compile(
    r"([+-]?)P(?:(\d{1,4})W|(?:(\d{1,5})D)?(?:T(?:(\d{1,5})H)?(?:(\d{1,6})M)?(?:(\d{1,7})S)?)?)"
)


def when(line: Line) -> When | None:
    """What a DTSTART, DTEND or RECURRENCE-ID says, or None when it can't be read."""
    value = line.value.strip()
    try:
        if m := _DATE.fullmatch(value):
            return When(day=date(*map(int, m.groups())))
        m = _DATETIME.fullmatch(value)
        if m is None:
            return None
        naive = datetime(*map(int, m.groups()[:6]))
    except ValueError:
        return None
    if m[7]:
        return When(at=naive.replace(tzinfo=UTC), zone="UTC")
    name = line.param("TZID")
    if not name:
        return When(at=naive, floating=True)
    try:
        return When(at=naive.replace(tzinfo=zone(name)), zone=name)
    except Unsupported:
        return When(at=naive, zone=name, floating=True)


def _duration(value: str) -> timedelta | None:
    m = _DURATION.fullmatch(value.strip())
    if m is None or not any(m.groups()[1:]):
        return None
    w, d, h, mi, s = (int(g or 0) for g in m.groups()[1:])
    got = timedelta(weeks=w, days=d, hours=h, minutes=mi, seconds=s)
    return -got if m[1] == "-" else got


# ---- reading an entry ---------------------------------------------------------------------------


def _one(doc: Doc, owner: int, name: str) -> Line | None:
    return next((x for x in doc.within(owner) if x.name == name), None)


def _said(doc: Doc, owner: int, name: str) -> str:
    line = _one(doc, owner, name)
    return unescape(line.value).strip() if line else ""


def people(doc: Doc, name: str) -> list[str]:
    """The addresses of every ATTENDEE or ORGANIZER, lower case, without ``mailto:``."""
    return [
        x.value.strip().lower().removeprefix("mailto:") for x in doc.lines if x.name == name
    ]  # fmt: skip


def events(doc: Doc) -> list[dict]:
    """The document's appointments, one per VEVENT: each date of a repeat the server worked out is
    one of its own. Private ones are marked; leaving their words out is the caller's job."""
    out = []
    for owner in doc.owners("VCALENDAR", "VEVENT"):
        first = _one(doc, owner, "DTSTART")
        start = when(first) if first else None
        if start is None:
            continue
        last, length = _one(doc, owner, "DTEND"), _one(doc, owner, "DURATION")
        end = when(last) if last else None
        span = _duration(length.value) if length else None
        if end is None and start.day is not None:
            end = When(day=start.day + (span or timedelta(days=1)))
        elif end is None and start.at is not None:
            # An exact length counts real time, not the clock's.
            real = start.at if start.floating else start.at.astimezone(UTC)
            stop = real + (span or timedelta(0))
            stop = stop if start.floating else stop.astimezone(start.at.tzinfo)
            end = When(at=stop, zone=start.zone, floating=start.floating)
        own = list(doc.within(owner))
        out.append(
            {
                "uid": _said(doc, owner, "UID"),
                "title": _said(doc, owner, "SUMMARY"),
                "start": start,
                "end": end,
                "place": _said(doc, owner, "LOCATION"),
                "notes": _said(doc, owner, "DESCRIPTION"),
                "cancelled": _said(doc, owner, "STATUS").upper() == "CANCELLED",
                "free": _said(doc, owner, "TRANSP").upper() == "TRANSPARENT",
                "private": _said(doc, owner, "CLASS").upper() not in ("", "PUBLIC"),
                "guests": any(x.name in _PEOPLE for x in own),
                "organiser": next(
                    (
                        x.value.strip().lower().removeprefix("mailto:")
                        for x in own
                        if x.name == "ORGANIZER"
                    ),
                    "",
                ),
                "repeats": any(x.name in _REPEATS for x in own),
            }
        )
    return out


#: The words a phone or an address may be labelled with; anything else someone wrote there is not
#: shown (cutting or lower-casing it would hide a secret from the guard).
_LABELS = frozenset("home work cell mobile fax voice pager main pref other internet".split())


def _label(kinds: str) -> str:
    return " ".join(w for w in kinds.lower().split(",") if w in _LABELS)


def contact(doc: Doc) -> dict:
    """``{name, org, phones, emails, addresses, note}``; a phone is ``{value, label}``."""
    (owner, *_more) = doc.owners("VCARD") or [0]

    def many(name: str) -> list[dict]:
        return [
            {"value": shown(x), "label": _label(x.param("TYPE"))}
            for x in doc.within(owner)
            if x.name == name and shown(x)
        ]

    return {
        "name": _said(doc, owner, "FN"),
        "org": ", ".join(p for p in _parts(_raw(doc, owner, "ORG")) if p),
        "phones": many("TEL"),
        "emails": many("EMAIL"),
        "addresses": many("ADR"),
        "note": _said(doc, owner, "NOTE"),
    }


def _raw(doc: Doc, owner: int, name: str) -> str:
    line = _one(doc, owner, name)
    return line.value if line else ""


def shown(line: Line) -> str:
    """A contact line's value as a person reads it."""
    if line.name == "ADR":
        return ", ".join(p.replace("\n", ", ") for p in _parts(line.value) if p)
    said = unescape(line.value).strip()
    return said[4:] if said.lower().startswith("tel:") else said


# ---- building -----------------------------------------------------------------------------------

EVENT = ("VCALENDAR", "VEVENT")
_REPEATS = frozenset({"RRULE", "RDATE", "EXDATE", "EXRULE", "RECURRENCE-ID"})


def _stamp(now: datetime) -> str:
    return now.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def _span(start: When, end: When) -> None:
    if (start.day is None) != (end.day is None):
        raise Unsupported("bad_time", "start and end are both days or both times")
    if start.floating or end.floating:
        raise Unsupported("bad_time", "a time needs its time zone")
    if start.day is not None:
        ok = end.day > start.day
    else:
        ok = end.at > start.at
    if not ok:
        raise Unsupported("bad_time", "it ends before it starts")


def _time_line(name: str, w: When, tzid: str = "") -> str:
    if w.day is not None:
        return f"{name};VALUE=DATE:{w.day:%Y%m%d}"
    if tzid:
        return f"{name};TZID={tzid}:{w.at.astimezone(zone(tzid)):%Y%m%dT%H%M%S}"
    return f"{name}:{_stamp(w.at)}"


def new_event(
    uid: str, title: str, start: When, end: When, now: datetime, place: str = "", notes: str = ""
) -> bytes:
    """A single appointment. Times go out in UTC, so no time zone table has to be written."""
    said = clean(title, TITLE_MAX)
    if not said:
        raise Unsupported("no_title", "an appointment needs a title")
    _span(start, end)
    rows = ["BEGIN:VCALENDAR", "VERSION:2.0", f"PRODID:{PRODID}", "BEGIN:VEVENT", f"UID:{uid}"]
    rows += [f"DTSTAMP:{_stamp(now)}", f"CREATED:{_stamp(now)}", f"LAST-MODIFIED:{_stamp(now)}"]
    rows += [_time_line("DTSTART", start), _time_line("DTEND", end), f"SUMMARY:{escape(said)}"]
    if at := clean(place, VALUE_MAX):
        rows.append(f"LOCATION:{escape(at)}")
    if more := clean(notes, NOTES_MAX, lines=True):
        rows.append(f"DESCRIPTION:{escape(more)}")
    rows += ["SEQUENCE:0", "END:VEVENT", "END:VCALENDAR"]
    return b"".join(_fold(r, b"\r\n") for r in rows)


#: What a contact may be given, and the property each is.
CONTACT_FIELDS = {"phone": "TEL", "email": "EMAIL", "address": "ADR", "note": "NOTE"}


def _contact_value(name: str, value: object) -> str:
    """A field's value, escaped. An address is ``{street, postcode, city, country}``."""
    if name == "ADR":
        if not isinstance(value, dict) or set(value) - {"street", "postcode", "city", "country"}:
            raise Unsupported("bad_value", "an address has a street, postcode, city and country")
        p = {k: escape(clean(v, VALUE_MAX)) for k, v in value.items()}
        if not any(p.values()):
            raise Unsupported("bad_value", "that address is empty")
        g = p.get
        return f";;{g('street', '')};{g('city', '')};;{g('postcode', '')};{g('country', '')}"
    said = clean(value, NOTES_MAX if name == "NOTE" else VALUE_MAX, lines=name == "NOTE")
    if not said:
        raise Unsupported("bad_value", "that value is empty")
    if name == "EMAIL" and not re.fullmatch(r"[^\s@<>\"]{1,64}@[^\s@<>\"]{1,190}", said):
        raise Unsupported("bad_value", "that is not a mail address")
    if name == "TEL" and not re.fullmatch(r"\+?[0-9 ()/.\-]{3,40}", said):
        raise Unsupported("bad_value", "that is not a phone number")
    return escape(said)


def new_contact(uid: str, name: str, fields: list[tuple[str, object]], now: datetime) -> bytes:
    said = clean(name, TITLE_MAX)
    if not said:
        raise Unsupported("no_title", "a contact needs a name")
    first, _, last = said.rpartition(" ")
    rows = ["BEGIN:VCARD", "VERSION:3.0", f"PRODID:{PRODID}", f"UID:{uid}"]
    rows += [f"FN:{escape(said)}", f"N:{escape(last)};{escape(first)};;;"]
    rows += [f"{_field(f)}:{_contact_value(_field(f), v)}" for f, v in fields]
    rows += [f"REV:{_stamp(now)}", "END:VCARD"]
    return b"".join(_fold(r, b"\r\n") for r in rows)


def _field(name: str) -> str:
    if name not in CONTACT_FIELDS:
        raise Unsupported("bad_field", "that field can't be changed")
    return CONTACT_FIELDS[name]


# ---- changing -----------------------------------------------------------------------------------


class _Edit:
    """Line edits inside ONE component; everything else is carried over as it is."""

    def __init__(self, doc: Doc, owner: int):
        self.doc, self.owner = doc, owner

    def find(self, name: str) -> list[int]:
        return [
            i for i, x in enumerate(self.doc.lines) if x.owner == self.owner and x.name == name
        ]  # fmt: skip

    def _line(self, text: str, path: tuple[str, ...]) -> Line:
        (x,) = parse(_fold(text, self.doc.eol)).lines
        return Line(x.raw, path, self.owner, x.group, x.name, x.params, x.value)

    def put(self, i: int, text: str) -> None:
        self.doc.lines[i] = self._line(text, self.doc.lines[i].path)

    def add(self, text: str, after: int | None = None) -> None:
        """After line ``after``, else behind the component's own properties: before the first
        component inside it (a reminder), or its end."""
        begin = self.find("BEGIN")[0]
        if after is None:
            after = begin
            while self.doc.lines[after + 1].name not in ("BEGIN", "END"):
                after += 1
        self.doc.lines.insert(after + 1, self._line(text, self.doc.lines[begin].path))

    def one(self, name: str) -> int | None:
        found = self.find(name)
        if len(found) > 1:
            raise Unsupported("ambiguous", f"that entry has {name} more than once")
        return found[0] if found else None

    def set(self, name: str, text: str, after: int | None = None) -> None:
        i = self.one(name)
        if i is None:
            self.add(text, after)
        else:
            self.put(i, text)


def _editable_event(raw: bytes) -> tuple[Doc, int]:
    doc = parse(raw)
    if doc.broken:
        raise Unsupported("broken", "HQ can't read all of that entry")
    owners = doc.owners(*EVENT)
    if len(doc.owners("VCALENDAR")) != 1 or not owners:
        raise Unsupported("not_event", "that is not one appointment")
    if any(x.name in _PEOPLE for x in doc.lines):
        raise Unsupported("guests", "it has guests or an organiser, and they would get mail")
    if any(x.name == "METHOD" for x in doc.lines):
        raise Unsupported("guests", "it is an invitation")
    if len(owners) > 1 or any(x.name in _REPEATS for x in doc.within(owners[0])):
        raise Unsupported("repeats", "it repeats, and HQ changes single appointments only")
    if _said(doc, owners[0], "CLASS").upper() not in ("", "PUBLIC"):
        raise Unsupported("private", "it is marked private")
    return doc, owners[0]


def change_event(raw: bytes, now: datetime, **changes) -> bytes:
    """The entry with ``title``, ``start`` and ``end``, ``place``, ``notes`` or ``cancelled=True``
    changed. It keeps its own time zone. The caller sends it only under the version it read."""
    doc, owner = _editable_event(raw)
    edit = _Edit(doc, owner)
    unknown = set(changes) - {"title", "start", "end", "place", "notes", "cancelled"}
    if unknown or not changes:
        raise Unsupported("bad_field", "that field can't be changed")
    if "title" in changes:
        said = clean(changes["title"], TITLE_MAX)
        if not said:
            raise Unsupported("no_title", "an appointment needs a title")
        edit.set("SUMMARY", f"SUMMARY:{escape(said)}")
    for key, name, limit, twin in (
        ("place", "LOCATION", VALUE_MAX, "X-APPLE-STRUCTURED-LOCATION"),
        ("notes", "DESCRIPTION", NOTES_MAX, "X-ALT-DESC"),
    ):
        if key in changes:
            if edit.find(twin):
                raise Unsupported("twin", f"its {key} are stored twice, in a form HQ can't change")
            said = clean(changes[key], limit, lines=key == "notes")
            edit.set(name, f"{name}:{escape(said)}")
    if ("start" in changes) != ("end" in changes):
        raise Unsupported("bad_time", "a new time needs a start and an end")
    if "start" in changes:
        _move(doc, edit, changes["start"], changes["end"])
    if changes.get("cancelled"):
        edit.set("STATUS", "STATUS:CANCELLED")
    i = edit.one("SEQUENCE")
    was = doc.lines[i].value.strip() if i is not None else "0"
    if not re.fullmatch(r"[0-9]{1,9}", was):
        raise Unsupported("broken", "HQ can't read all of that entry")
    edit.set("SEQUENCE", f"SEQUENCE:{int(was) + 1}")
    for name in ("DTSTAMP", "LAST-MODIFIED"):
        edit.set(name, f"{name}:{_stamp(now)}")
    return doc.render()


def _move(doc: Doc, edit: _Edit, start: When, end: When) -> None:
    _span(start, end)
    first = edit.one("DTSTART")
    old = when(doc.lines[first]) if first is not None else None
    if old is None:
        raise Unsupported("broken", "HQ can't read its time")
    if old.zone and old.floating:
        raise Unsupported("unknown_zone", "HQ doesn't know the time zone it is kept in")
    for x in doc.lines:  # a reminder at a fixed moment would stay behind
        if x.name == "TRIGGER" and x.param("VALUE").upper() == "DATE-TIME":
            raise Unsupported("alarm", "it has a reminder at a fixed time, which would stay behind")
    tzid = old.zone if old.zone not in ("", "UTC") and start.day is None else ""
    edit.put(first, _time_line("DTSTART", start, tzid))
    last, length = edit.one("DTEND"), edit.one("DURATION")
    if last is not None and length is not None:
        raise Unsupported("broken", "it has two ends")
    text = _time_line("DTEND", end, tzid)
    at = last if last is not None else length
    if at is None:
        edit.add(text, after=first)
    else:
        edit.put(at, text)


def change_contact(raw: bytes, changes: list[dict], now: datetime) -> bytes:
    """The card with each ``{field, new, old?}`` done: ``old`` names the value it replaces, as
    :func:`contact` showed it; without it the value is added. A note is one text, replaced whole."""
    doc = parse(raw)
    if doc.broken:
        raise Unsupported("broken", "HQ can't read all of that contact")
    owners = doc.owners("VCARD")
    if len(owners) != 1 or not changes:
        raise Unsupported("not_contact", "that is not one contact")
    edit = _Edit(doc, owners[0])
    if _said(doc, owners[0], "VERSION") not in ("3.0", "4.0"):
        raise Unsupported("old_format", "that contact is kept in an old format")
    if _said(doc, owners[0], "KIND").lower() == "group" or edit.find("X-ADDRESSBOOKSERVER-KIND"):
        raise Unsupported("group", "that is a group, not a contact")
    for c in changes:
        name = _field(c["field"])
        new = _contact_value(name, c["new"])
        old = c.get("old")
        if name == "NOTE" and old is None:
            edit.set("NOTE", f"NOTE:{new}")
            continue
        if old is None:
            edit.add(f"{name}:{new}")
            continue
        found = [i for i in edit.find(name) if shown(doc.lines[i]) == old]
        if len(found) != 1:
            raise Unsupported("ambiguous", "that value isn't there exactly once")
        line = doc.lines[found[0]]
        if line.param("ENCODING"):
            raise Unsupported("old_format", "that value is kept in an old format")
        if line.value.strip().lower().startswith("tel:"):
            new = "tel:" + re.sub(r"[^0-9+]", "", new)
        elif line.param("VALUE").lower() == "uri":
            raise Unsupported("ambiguous", "that value is a link")
        head = _head(line)
        edit.put(found[0], f"{head}:{new}")
    if edit.find("REV"):
        edit.set("REV", f"REV:{_stamp(now)}")
    return doc.render()


def _head(line: Line) -> str:
    """The line up to its value, as it stands: group, name and parameters unchanged."""
    (_raw_line, text), *_ = _logical(line.raw)
    m = _LINE.fullmatch(text)
    return text[: m.start(4) - 1].decode("utf-8")


# ---- the last look ------------------------------------------------------------------------------

#: Written by the server or by every change; never a difference.
_OWN = frozenset({"DTSTAMP", "LAST-MODIFIED", "CREATED", "PRODID", "REV"})


def check_outgoing(raw: bytes) -> None:
    """Refuse bytes that could make a server write to people, or that aren't one whole entry. Asked
    on the final bytes of every request, an Undo's included."""
    unfolded = b"\n".join(text for _raw_line, text in _logical(raw))
    # A bare CR starts a line for some readers, so it counts as one here.
    if _PEOPLE_RE.search(unfolded.replace(b"\r", b"\n")):
        raise Unsupported("guests", "it has guests or an organiser, and they would get mail")
    doc = parse(raw)
    if any(x.name in _PEOPLE or x.name == "METHOD" for x in doc.lines):
        raise Unsupported("guests", "it has guests or an organiser, and they would get mail")
    tops = [x.path[0] for x in doc.lines if x.name == "BEGIN" and len(x.path) == 1]
    if doc.broken or b"\x00" in raw or tops not in (["VCALENDAR"], ["VCARD"]):
        raise Unsupported("broken", "that is not one whole entry")


def _facts(raw: bytes) -> Counter:
    doc = parse(raw)
    if doc.broken:
        raise Unsupported("broken", "the server's answer can't be read")
    return Counter(
        (x.path, x.group, x.name, tuple(sorted(x.params)), x.value.strip())
        for x in doc.lines
        if x.name and x.name not in _OWN
    )


def same(sent: bytes, back: bytes) -> bool:
    """Whether what stands on the server is what was sent. Folding, order and the server's own
    stamps don't count."""
    try:
        return _facts(sent) == _facts(back)
    except Unsupported:
        return False
