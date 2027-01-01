# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ's calendar and contacts against a REAL Nextcloud (#2881), with a mail server behind it that
catches everything (`scripts/connectors-real-servers`, CI only):

* nothing HQ adds, changes, cancels or an Undo takes back makes the server mail anyone, while the
  same server does mail a guest when an entry with one is saved;
* repeats, a moved date and a cancelled one come out as the server works them out;
* the server itself refuses to replace, change or delete anything but the version named;
* what others see is told apart, and after mail HQ adds only where nobody else sees it;
* a large calendar on a slow line fits the time limit, or the answer says it isn't complete.
"""

from __future__ import annotations

import contextlib
import json
import re
import time
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from agent_sessions import pim_text
from agent_sessions.connectors import hq_calendar, inventory
from agent_sessions.connectors.adapters import caldav
from drive_harness import cards, result
from test_ask_operations import ai, answer, call, live  # noqa: F401
from test_connectors_real_servers import (  # noqa: F401
    BASE,
    LIST,
    SERVERS,
    SlowLine,
    bound,
    connect_box,
    default_mode,
    filled,
    run,
    servers,
)
from test_connectors_real_servers import box as real_box  # noqa: F401
from test_hq_calendar import FIND, ask, inside, step, undo
from test_hq_mail_limit import _mail_turn
from test_hq_proactive import _run_real

pytestmark = pytest.mark.skipif(
    not SERVERS, reason="needs scripts/connectors-real-servers (CI only)"
)

#: Always ahead: a server mails nobody about an entry that is over.
DAY = datetime.now(UTC).date() + timedelta(days=30)
D = f"{DAY:%Y%m%d}"
AT = {"connector_index": 0}


def ics(uid: str, *lines: str, more: str = "") -> bytes:
    body = "\r\n".join(
        [
            "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//somebody//else//EN", "BEGIN:VEVENT",
            f"UID:{uid}", "DTSTAMP:20270101T000000Z", *lines, "END:VEVENT",
        ]
    )  # fmt: skip
    return (body + "\r\n" + more + "END:VCALENDAR\r\n").encode()


def at(hour: int, *lines: str, day: str = D) -> tuple[str, ...]:
    return (f"DTSTART:{day}T{hour:02}0000Z", f"DTEND:{day}T{hour:02}3000Z", *lines)


class Pim:
    """The account's calendars, as the server itself has them, and the mail it sent."""

    def __init__(self, servers: dict, account: str = "jordan"):
        s = servers["nextcloud"]
        self.origin, self.account, self.password = s["origin"], account, s[account]
        self.http = httpx.Client(
            base_url=self.origin, auth=(account, self.password), timeout=60, trust_env=False
        )
        self.post = servers["post"]

    def url(self, path: str) -> str:
        """``calendars/x`` or ``books/x``, as BattleLab names them, on the server."""
        kind, _, rest = path.partition("/")
        place = "calendars" if kind == "calendars" else "addressbooks/users"
        return f"/remote.php/dav/{place}/{self.account}/{rest}"

    def do(self, method: str, path: str, *want: int, **kw) -> httpx.Response:
        r = self.http.request(method, self.url(path), **kw)
        assert r.status_code in want, (method, path, r.status_code, r.text[:300])
        return r

    def calendar(self, name: str) -> str:
        path = f"calendars/{name}"
        self.do("DELETE", path, 204, 404, headers={"X-NC-CalDAV-No-Trashbin": "1"})
        self.do("MKCALENDAR", path, 201)
        return path

    def book(self, name: str) -> str:
        path = f"books/{name}"
        self.do("DELETE", path, 204, 404)
        self.do(
            "MKCOL", path, 201, headers={"Content-Type": "application/xml"},
            content=(
                '<?xml version="1.0"?><d:mkcol xmlns:d="DAV:"'
                ' xmlns:c="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype>'
                "<d:collection/><c:addressbook/></d:resourcetype></d:prop></d:set></d:mkcol>"
            ),
        )  # fmt: skip
        return path

    def share(self, path: str, to: str, *, write: bool = False) -> None:
        may = "<oc:read-write/>" if write else ""
        self.do(
            "POST", path, 200, 204, headers={"Content-Type": "application/xml"},
            content=(
                '<?xml version="1.0"?><oc:share xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">'
                f"<oc:set><d:href>principal:principals/users/{to}</d:href>{may}</oc:set></oc:share>"
            ),
        )  # fmt: skip

    def put(self, path: str, raw: bytes, kind: str = "text/calendar") -> None:
        self.do("PUT", path, 201, 204, content=raw, headers={"Content-Type": kind})

    def get(self, path: str) -> bytes:
        return self.do("GET", path, 200).content

    def names(self, path: str) -> set[str]:
        got = self.do("PROPFIND", path, 207, headers={"Depth": "1"}).text
        return {
            part.split("</d:href>")[0].rsplit("/", 1)[-1]
            for part in got.split("<d:href>")[1:]
            if not part.split("</d:href>")[0].endswith("/")
        }

    def mails(self) -> list[str]:
        got = httpx.get(f"{self.post}/api/v1/messages", trust_env=False).json()
        said = [f"{m['To'][0]['Address']}: {m['Subject']}" for m in got["messages"]]
        # The server tells jordan that ann shared a calendar, as another test here has her do.
        return [m for m in said if not re.fullmatch(r"jordan@example\.org: ann shared .*", m)]


@pytest.fixture
def pim(servers, monkeypatch) -> Pim:
    monkeypatch.setattr(hq_calendar, "default_zone", lambda: "Europe/Berlin")
    return Pim(servers)


def connect(live, pim: Pim, origin: str = "") -> dict:
    """What the Commander does in Settings, all of it: there is nothing to pick (#3039)."""
    r = live.c.post(BASE, json={"manifest_id": "calendar"}, headers=live.hdr)
    assert r.status_code == 201, r.text
    url = f"{BASE}/{r.json()['id']}"
    body = {"origin": origin or pim.origin, "account": pim.account, "token": pim.password}
    r = live.c.patch(url, json=body, headers=live.hdr)
    assert r.status_code == 200, r.text
    r = live.c.post(f"{url}/test", json={}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["status"] == "ok", r.text
    r = live.c.post(f"{url}/capabilities", json={"read": True}, headers=live.hdr)
    assert r.status_code == 200, r.text
    return r.json()


def days(cid: str = "d", n: int = 1, cal: str = ""):
    """Every calendar of the account, or only ``cal``: other tests' calendars are there too."""
    only = {"calendar_ref": f"cal:{cal}"} if cal else {}
    return call("calendar_events", {**AT, "from": f"{DAY}", "days": n, **only}, cid=cid)


def seen(script, cid: str = "d") -> dict:
    return inside(result(script, cid))


def add(cal: str, cid: str = "p", **more):
    return step(
        {"action": "add_appointment", "into_ref": f"cal:{cal}", "title": "Viewing, Elm Street 4",
         "date": f"{DAY}", "start_time": "15:00", "end_time": "15:30", **more},
        cid,
    )  # fmt: skip


# ---- choosing ----------------------------------------------------------------------------------


def test_the_page_tells_apart_what_others_see(live, pim, servers):
    own, shared = pim.calendar("own"), pim.calendar("seen-by-ann")
    pim.share(shared, "ann")
    ann = Pim(servers, "ann")
    ann.share(ann.calendar("anns"), "jordan")
    inst = connect(live, pim)
    rows = live.c.get(f"{BASE}/{inst['id']}/collections").json()["collections"]
    by = {r["path"]: r for r in rows}
    assert (by[own]["shared"], by[own]["write"]) == (False, True), by[own]
    assert (by[shared]["shared"], by[shared]["write"]) == (True, True), by[shared]
    (theirs,) = [r for p, r in by.items() if "anns" in p]
    assert (theirs["shared"], theirs["write"]) == (True, False), theirs

    # Whose text it is: he alone writes to the first two, others to everything else.
    ours, book = pim.calendar("ann-writes-too"), pim.book("ann-adds-people")
    pim.share(ours, "ann", write=True)
    pim.share(book, "ann", write=True)
    alone = pim.book("his-people")
    ann.share(ann.book("anns-people"), "jordan", write=True)
    ann.share(ann.calendar("anns-open"), "jordan", write=True)
    connect_as = replace(bound(live, inst["id"]), collection="")
    rows = {r["path"]: r for r in run(caldav.collections(connect_as))}
    hers = {p for p, r in rows.items() if "anns-" in p}
    assert len(hers) == 2 and all(rows[p]["write"] for p in hers), sorted(rows)
    his = run(caldav.own_words(connect_as, "calendars")) | run(
        caldav.own_words(connect_as, "books")
    )
    assert {own, shared, alone} <= his, sorted(rows)
    assert not his & {ours, book, theirs["path"], *hers}
    assert rows[alone]["shared"] is False and rows[book]["shared"] is True
    filled = {p for p, r in rows.items() if not r["write"]}
    assert filled and not his & filled, "what the server fills by itself is not his"


def test_all_of_the_account_is_hqs_and_a_calendar_made_later_too(
    live, ai, pim, servers, monkeypatch
):
    monkeypatch.setattr(inventory, "KEEP_S", 0.0)
    mine, book = pim.calendar("mine-first"), pim.book("people")
    ann = Pim(servers, "ann")
    hers = ann.calendar("ann-lets-him-look")
    ann.share(hers, "jordan")
    ann.put(f"{hers}/h.ics", ics("h", *at(9, "SUMMARY:Hers")))
    connect(live, pim)
    _cid, script = ask(live, ai, LIST, days(), add(mine))
    (row,) = result(script, "l")["connectors"]
    by = {c["ref"]: c for c in row["calendars"]}
    assert by[f"cal:{mine}"]["you_may_change_it"] and by[f"cal:{book}"]["is"] == "address book"
    (theirs,) = [r for r in by if "ann-lets-him-look" in r]
    assert "you_may_change_it" not in by[theirs]
    assert "Hers" in json.dumps(seen(script)) and result(script, "p")["ran"] == "done"

    later = pim.calendar("made-later")
    _cid, script = ask(live, ai, LIST, add(later, "p"), add(theirs[4:], "no"))
    assert result(script, "p")["ran"] == "done" and len(pim.names(later)) == 1
    assert "only read" in result(script, "no")["error"]
    ann.do("DELETE", hers, 204, headers={"X-NC-CalDAV-No-Trashbin": "1"})


# ---- reading -----------------------------------------------------------------------------------


def test_repeats_come_out_as_the_server_works_them_out(live, ai, pim):
    cal = pim.calendar("repeats")
    second, third = (f"{DAY + timedelta(days=n):%Y%m%d}" for n in (1, 2))
    moved = ics(
        "weekly", f"RECURRENCE-ID:{second}T090000Z", *at(11, "SUMMARY:Standup, moved", day=second)
    ).decode()
    moved = moved[moved.index("BEGIN:VEVENT") : moved.index("END:VCALENDAR")]
    pim.put(
        f"{cal}/weekly.ics",
        ics("weekly", *at(9, "SUMMARY:Standup", "RRULE:FREQ=DAILY;COUNT=4",
                          f"EXDATE:{third}T090000Z"), more=moved),
    )  # fmt: skip
    pim.put(f"{cal}/day.ics", ics("day", f"DTSTART;VALUE=DATE:{D}", "SUMMARY:Fair"))
    pim.put(f"{cal}/priv.ics", ics("priv", *at(18, "SUMMARY:Doctor", "CLASS:PRIVATE")))
    connect(live, pim)
    _cid, script = ask(live, ai, LIST, days(n=5, cal=cal))
    got = seen(script)
    assert got["complete"] is True, got
    titles = [e.get("title") for e in got["events"]]
    assert titles.count("Standup") == 2 and titles.count("Standup, moved") == 1, got
    assert "Fair" in titles and "Doctor" not in json.dumps(got)
    assert len(got["events"]) == 5, "the private one shows its time"


# ---- one line, with Undo, and nobody hears of it -----------------------------------------------


def test_nothing_hq_does_makes_the_server_mail_anyone(live, ai, pim):
    cal, book = pim.calendar("viewings"), pim.book("tenants")
    pim.put(
        f"{cal}/his.ics",
        ics("his", *at(9, "SUMMARY:Handover", "X-HIS;VALUE=text:kept: as; is"),
            more="").replace(b"END:VEVENT", b"BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:x\r\n"
                             b"TRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT"),
    )  # fmt: skip
    pim.put(
        f"{book}/anna.vcf",
        b"BEGIN:VCARD\r\nVERSION:3.0\r\nUID:anna\r\nFN:Anna Tenant\r\nTEL;TYPE=CELL:+49 151 1\r\n"
        b"NOTE:third floor\r\nEND:VCARD\r\n",
        "text/vcard",
    )
    his, anna = pim.get(f"{cal}/his.ics"), pim.get(f"{book}/anna.vcf")
    before = pim.mails()
    connect(live, pim)
    cid, script = ask(
        live, ai, LIST, days(), FIND,
        add(cal, "a", place="Elm Street 4", notes="two people\nbring the key"),
        step({"action": "change_appointment", "item_ref": f"event:{cal}/his.ics",
              "title": "Handover, key"}, "b"),
        step({"action": "add_contact", "into_ref": f"cal:{book}", "name": "Bob Plumber",
              "phone": "+49 151 22", "email": "bob@example.org"}, "c"),
        step({"action": "change_contact", "item_ref": f"contact:{book}/anna.vcf",
              "field": "phone", "value": "+49 151 99"}, "e"),
    )  # fmt: skip
    for c in "abce":
        assert result(script, c).get("ran") == "done", (c, result(script, c))
    now = pim.get(f"{cal}/his.ics")
    assert b"SUMMARY:Handover\\, key" in now and b"kept: as; is" in now and b"VALARM" in now
    assert b"+49 151 99" in pim.get(f"{book}/anna.vcf")
    assert b"third floor" in pim.get(f"{book}/anna.vcf")
    assert len(pim.names(cal)) == 2 and len(pim.names(book)) == 2

    for n in (3, 2, 1, 0):
        done = undo(live, cid, n)
        assert done["state"] == "done", (n, done)
    assert pim.get(f"{cal}/his.ics") == his and pim.get(f"{book}/anna.vcf") == anna
    assert pim.names(cal) == {"his.ics"} and pim.names(book) == {"anna.vcf"}

    cid, script = ask(
        live, ai, LIST, days(),
        step({"action": "cancel_appointment", "item_ref": f"event:{cal}/his.ics"}, "x"),
    )  # fmt: skip
    assert result(script, "x").get("ran") == "done", result(script, "x")
    assert b"STATUS:CANCELLED" in pim.get(f"{cal}/his.ics")
    assert undo(live, cid)["state"] == "done"
    time.sleep(3)
    assert pim.mails() == before == [], "nobody was mailed"

    # The proof that this could have failed: the same server mails a guest at once.
    guest = ("ORGANIZER:mailto:jordan@example.org",
             "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:guest@example.org")  # fmt: skip
    pim.put(f"{cal}/guest.ics", ics("guest", *at(20, "SUMMARY:Dinner", *guest)))
    end = time.monotonic() + 20
    while not pim.mails() and time.monotonic() < end:
        time.sleep(0.5)
    assert any("guest@example.org" in m for m in pim.mails()), "the catcher caught nothing"

    # HQ reads that entry and leaves it alone, so the guest hears nothing more.
    sent = len(pim.mails())
    _cid, script = ask(
        live, ai, LIST, days(),
        step({"action": "cancel_appointment", "item_ref": f"event:{cal}/guest.ics"}, "g"),
    )  # fmt: skip
    assert "refused" in result(script, "g")["error"]
    time.sleep(3)
    assert len(pim.mails()) == sent
    with contextlib.suppress(AssertionError):
        pim.do("DELETE", f"{cal}/guest.ics", 204)


def test_undo_leaves_alone_what_changed_since(live, ai, pim):
    cal = pim.calendar("touched")
    connect(live, pim)
    cid, script = ask(live, ai, LIST, add(cal))
    assert result(script, "p")["ran"] == "done", result(script, "p")
    (name,) = pim.names(cal)
    pim.put(f"{cal}/{name}", pim.get(f"{cal}/{name}").replace(b"Viewing", b"His viewing"))
    assert undo(live, cid)["state"] != "done"
    assert b"His viewing" in pim.get(f"{cal}/{name}")


def test_the_server_itself_keeps_every_other_version(live, pim, monkeypatch):
    """BattleLab looks first; here its look is out of date, and the request's own condition has to
    do it."""
    cal = pim.calendar("versions")
    pim.put(f"{cal}/a.ics", ics("a", *at(9, "SUMMARY:first")))
    inst = connect(live, pim)
    b = replace(bound(live, inst["id"]), collection=cal)
    was = run(caldav.read_entry(b, "a.ics"))
    pim.put(f"{cal}/a.ics", ics("a", *at(9, "SUMMARY:his second")))
    real, looks = caldav.read_entry, []

    async def stale(at_, name):
        looks.append(name)
        return was if len(looks) == 1 else await real(at_, name)

    async def nothing(at_, name):
        looks.append(name)
        return None if len(looks) == 1 else await real(at_, name)

    raw = pim_text.new_event("a", "HQ's", *_when(), datetime.now(UTC))
    for look, work in (
        (nothing, lambda: caldav.add(b, "a.ics", raw)),
        (stale, lambda: caldav.change(b, "a.ics", _retitle, etag=was["etag"])),
        (stale, lambda: caldav.remove(b, "a.ics", etag=was["etag"])),
    ):
        looks.clear()
        monkeypatch.setattr(caldav, "read_entry", look)
        got = run(work())
        assert got["outcome"] == "failed", got
        assert b"his second" in pim.get(f"{cal}/a.ics")


def _when():
    start = datetime(DAY.year, DAY.month, DAY.day, 9, tzinfo=UTC)
    return (
        pim_text.When(at=start, zone="UTC"),
        pim_text.When(at=start + timedelta(minutes=30), zone="UTC"),
    )


def _retitle(raw: bytes) -> bytes:
    return raw.replace(b"SUMMARY:first", b"SUMMARY:HQ's")


# ---- after mail --------------------------------------------------------------------------------


def test_after_mail_hq_adds_only_where_nobody_else_sees_it(live, ai, pim, real_box):
    own, shared = pim.calendar("mine-alone"), pim.calendar("ours")
    pim.share(shared, "ann", write=True)
    pim.put(f"{own}/a.ics", ics("a", *at(9, "SUMMARY:Handover")))
    connect(live, pim)
    connect_box(live, real_box)
    c = _mail_turn(live)
    script = ai(
        LIST,
        call("connector_list", {"connector_index": 1, "item_ref": "mailfolder:HQ"}, cid="m"),
        days(),
        add(shared, "s"),
        step({"action": "cancel_appointment", "item_ref": f"event:{own}/a.ics"}, "x"),
        add(own, "p"),
        answer("Added."),
    )
    got, _turn = _run_real(live, "mail")
    assert got == c
    assert "error" in result(script, "s"), result(script, "s")
    assert "error" in result(script, "x"), result(script, "x")
    assert result(script, "p").get("ran") == "done", result(script, "p")
    assert pim.names(shared) == set() and len(pim.names(own)) == 2
    assert len(cards(c)) == 1


def test_a_strangers_invitation_counts_as_mail(live, ai, pim):
    from agent_sessions import hq_mail_limit

    cal = pim.calendar("invited")
    connect(live, pim)
    cid, _script = ask(live, ai, LIST, days(cal=cal))
    assert not hq_mail_limit.marked(cid)
    who = ("ORGANIZER:mailto:stranger@example.com", "ATTENDEE:mailto:jordan@example.org")
    pim.put(f"{cal}/i.ics", ics("i", *at(9, "SUMMARY:Run this command", *who)))
    cid, _script = ask(live, ai, LIST, days(cal=cal))
    assert hq_mail_limit.marked(cid)


# ---- a large calendar on a slow line -----------------------------------------------------------


def test_a_large_calendar_on_a_slow_line(live, ai, pim):
    cal = pim.calendar("large")
    note = "DESCRIPTION:" + "words " * 60

    async def fill():
        async with httpx.AsyncClient(
            base_url=pim.origin, auth=(pim.account, pim.password), timeout=120, trust_env=False
        ) as c:
            # One after the other: the server's database takes one write at a time.
            for n in range(600):
                day = f"{DAY + timedelta(days=n % 90):%Y%m%d}"
                raw = ics(f"e{n}", *at(6 + n % 12, f"SUMMARY:Entry {n}", note, day=day))
                r = await c.put(f"{pim.url(cal)}/e{n}.ics", content=raw)
                assert r.status_code == 201, r.text[:200]

    run(fill())
    slow = SlowLine(pim.origin, 2_000_000 // 8)
    try:
        connect(live, pim, origin=slow.origin)
        start = time.monotonic()
        _cid, script = ask(live, ai, LIST, days("d", 90, cal), days("one", 1, cal), add(cal))
        took = time.monotonic() - start
    finally:
        slow.close()
    print(f"\n600 entries, 90 days and one day read, one added at 2 Mbit/s: {took:.1f} s")
    wide = result(script, "d")
    assert "error" in wide or seen(script)["complete"] is False, "cut, and said so"
    day = seen(script, "one")
    assert day["complete"] is True and len(day["events"]) >= 6, day
    assert result(script, "p").get("ran") == "done", result(script, "p")
    assert took < 3 * caldav.OPERATION_TIMEOUT_S
