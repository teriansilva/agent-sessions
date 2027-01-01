"""Calendars and contacts over CalDAV/CardDAV (#2881), against a fake Nextcloud with its own rules
for versions: off in code nothing is offered, read or written; every calendar and address
book of the account is reached; incomplete is never called complete; a write never replaces a
version nobody read, never carries guests, is checked and never repeated; and what others can see
is told apart."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from urllib.parse import quote, unquote

import httpx
import pytest

from agent_sessions import connector_http, pim_text
from agent_sessions.connector_http import ConnectorError
from agent_sessions.connectors import inventory, kinds, manifest, service, store
from agent_sessions.connectors.adapters import caldav
from test_connectors_nextcloud import HOST_IP, ORIGIN, PASSWORD, UID
from test_pim_text import CARD, FULL, event

NOW = datetime(2026, 12, 24, 18, 0, tzinfo=UTC)
CAL, BOOK = "calendars/viewings", "books/contacts"
HOMES = {
    "calendars": f"/remote.php/dav/calendars/{UID}/",
    "books": f"/remote.php/dav/addressbooks/users/{UID}/",
}
NS = (
    'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"'
    ' xmlns:a="urn:ietf:params:xml:ns:carddav"'
    ' xmlns:cs="http://calendarserver.org/ns/" xmlns:oc="http://owncloud.org/ns"'
)
MINE = f"<oc:owner-principal>principals/users/{UID}</oc:owner-principal>"
OWNED = f"<d:owner><d:href>/remote.php/dav/principals/users/{UID}/</d:href></d:owner>"
NOBODY = "<oc:invite/>"
RIGHTS = "<d:current-user-privilege-set><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>"  # noqa: E501
READS = "<d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set>"  # noqa: E501
SHARED = (
    "<oc:invite><oc:user><d:href>principal:principals/groups/office</d:href></oc:user></oc:invite>"  # noqa: E501
)
READERS = SHARED.replace("</oc:user>", "<oc:access><oc:read/></oc:access></oc:user>")
WRITERS = READERS.replace("oc:read/", "oc:read-write/")
LINK = "<cs:publish-url><d:href>https://cloud.example/p/x</d:href></cs:publish-url>"


def run(coro):
    return asyncio.run(coro)


def multi(*responses: str) -> httpx.Response:
    body = f'<?xml version="1.0"?><d:multistatus {NS}>{"".join(responses)}</d:multistatus>'
    return httpx.Response(207, content=body.encode())


def response(href: str, props: str) -> str:
    return (
        f"<d:response><d:href>{quote(href)}</d:href><d:propstat><d:prop>{props}</d:prop>"
        "<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
    )


class Pim:
    def __init__(self) -> None:
        cal = "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>"
        book = "<d:resourcetype><d:collection/><a:addressbook/></d:resourcetype>"
        self.props = {
            CAL: f"{cal}<d:displayname>Viewings</d:displayname>{RIGHTS}{MINE}{NOBODY}",
            "calendars/office": f"{cal}<d:displayname>Office</d:displayname>{RIGHTS}{MINE}{SHARED}",
            BOOK: f"{book}<d:displayname>Contacts</d:displayname>{RIGHTS}{OWNED}{NOBODY}",
        }
        self.entries: dict[str, tuple[bytes, int]] = {}
        self.n = 0
        self.requests: list[httpx.Request] = []
        self.writes: list[httpx.Request] = []
        self.report: list[str] | None = None
        self.before = self.after = None
        self.careless = False
        self.email = "Anna@example.org"
        self.keeps = lambda raw: raw  # what the server makes of an entry it stores
        self.put(f"{CAL}/a.ics", FULL)
        self.put(f"{BOOK}/c1.vcf", CARD)

    def put(self, path: str, raw: bytes) -> None:
        self.n += 1
        self.entries[path] = (raw, self.n)

    def tag(self, path: str) -> str:
        return f'"v{self.entries[path][1]}"'

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = unquote(request.url.raw_path.decode().split("?", 1)[0])
        if path == "/ocs/v2.php/cloud/user":
            return httpx.Response(200, json={"ocs": {"data": {"id": UID, "email": self.email}}})
        kind = next(k for k, h in HOMES.items() if path.startswith(h))
        rel = path.removeprefix(HOMES[kind])
        here = f"{kind}/{rel}".rstrip("/")
        if request.method == "PROPFIND":
            if rel:
                # As Nextcloud: asked about one calendar, it doesn't say who owns it.
                return multi(response(path, self.props[here].replace(MINE, "")))
            own = [response(path, "<d:resourcetype><d:collection/></d:resourcetype>")]
            rows = [(p, x) for p, x in self.props.items() if p.startswith(kind)]
            return multi(
                *own, *(response(f"{HOMES[k]}{n}/", x) for p, x in rows for k, n in [p.split("/")])
            )  # noqa: E501
        if request.method == "REPORT":
            if self.report is not None:
                return multi(*self.report)
            return multi(*(self.row(p) for p in self.entries if p.startswith(here + "/")))
        if request.method == "GET":
            if here not in self.entries:
                return httpx.Response(404)
            return httpx.Response(
                200, content=self.entries[here][0], headers={"ETag": self.tag(here)}
            )  # noqa: E501
        self.writes.append(request)
        if self.before:
            self.before()
        got = self.write(request, here)
        if self.after is not None and got.status_code < 300:
            if isinstance(self.after, Exception):
                raise self.after
            return httpx.Response(self.after)
        return got

    def row(self, path: str) -> str:
        kind, rel = path.split("/", 1)
        name = "c:calendar-data" if kind == "calendars" else "a:address-data"
        text = (
            self.entries[path][0]
            .replace(b"\r\n ", b"")
            .decode()
            .replace("&", "&amp;")
            .replace("<", "&lt;")
        )
        text = text.replace("\r", "&#13;")
        props = f"<d:getetag>{self.tag(path)}</d:getetag><{name}>{text}</{name}>"
        return response(HOMES[kind] + rel, props)

    def write(self, request: httpx.Request, here: str) -> httpx.Response:
        h, there = request.headers, here in self.entries
        if not self.careless:
            if h.get("if-none-match") == "*" and there:
                return httpx.Response(412)
            if "if-match" in h and (not there or h["if-match"] != self.tag(here)):
                return httpx.Response(412)
        if request.method == "DELETE":
            self.entries.pop(here, None)
            return httpx.Response(204)
        self.put(here, self.keeps(request.content))
        return httpx.Response(204 if there else 201)


@pytest.fixture
def approved(monkeypatch):
    monkeypatch.setattr(kinds, "CALENDAR_APPROVED", True)
    monkeypatch.setattr(kinds, "CALENDAR_WRITE_APPROVED", True)


@pytest.fixture
def pim(monkeypatch):
    fake = Pim()

    async def resolve(host, port):
        return [HOST_IP]

    monkeypatch.setattr(connector_http, "_resolve", resolve)
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(fake.handler))
    return fake


def read_only(pim: Pim, *paths: str) -> None:
    """What the server says from now on: this account may only read these."""
    for path in paths:
        pim.props[path] = pim.props[path].replace(RIGHTS, READS)


@pytest.fixture
def ready(pim, approved) -> dict:
    inst = store.add("calendar")
    store.patch(inst["id"], {"origin": ORIGIN, "account": "anna", "token": PASSWORD})
    out = run(service.run_test(inst["id"]))
    assert (out["status"], out["login"], out["repos"]) == ("ok", UID, 3), out
    store.set_capability(inst["id"], True)
    return inst_now(inst)


def inst_now(inst: dict) -> dict:
    return store._find(store.read(), inst["id"])


def bound(inst: dict, collection: str = CAL, change: bool = False) -> connector_http.Bound:
    return replace(
        service._bound(inst), principal=UID, collection=collection, for_change=change, for_read=True
    )


def refused(coro, code: str) -> ConnectorError:
    with pytest.raises(ConnectorError) as e:
        run(coro)
    assert e.value.code == code, (e.value.code, e.value.detail)
    return e.value


# ---- the grants ---------------------------------------------------------------------------------


def test_both_are_the_commanders_grant_and_a_new_connector_reads_nothing_until_it_is_on(pim):
    """On since his own comment on #2881 (171085)."""
    assert (kinds.CALENDAR_APPROVED, kinds.CALENDAR_WRITE_APPROVED) == (True, True)
    assert "calendar" in manifest.bundled()
    inst = store.add("calendar")
    assert not store.collection_open(inst, CAL, write=False)


def test_switched_off_it_can_not_be_added(pim, monkeypatch):
    monkeypatch.setattr(kinds, "CALENDAR_APPROVED", False)
    assert "calendar" not in manifest.bundled()
    with pytest.raises(store.Refused):
        store.add("calendar")


def test_reading_alone_refuses_every_write_an_undo_included(ready, pim, monkeypatch):
    monkeypatch.setattr(kinds, "CALENDAR_WRITE_APPROVED", False)
    assert run(caldav.read_entry(bound(ready), "a.ics"))
    raw = pim_text.new_event("u", "x", *_hour(), NOW)
    tag = pim.tag(f"{CAL}/a.ics")
    for work in (
        caldav.add(bound(ready), "n.ics", raw),
        caldav.change(bound(ready), "a.ics", lambda r: r, etag=tag),
        caldav.remove(bound(ready), "a.ics", etag=tag),
    ):
        refused(work, "change_disabled")
    assert pim.writes == []
    held, before = bound(ready), len(pim.requests)  # bound while the connector was on
    monkeypatch.setattr(kinds, "CALENDAR_APPROVED", False)
    refused(caldav.read_entry(held, "a.ics"), "connector_disabled")
    assert len(pim.requests) == before


def test_every_calendar_is_open_and_the_main_switch_closes_all_of_them(ready, pim):
    pim.put("calendars/office/o.ics", FULL)
    for path, name in ((CAL, "a.ics"), ("calendars/office", "o.ics"), (BOOK, "c1.vcf")):
        assert run(caldav.read_entry(bound(ready, path), name))
    held, seen = bound(ready), len(pim.requests)
    store.set_capability(ready["id"], False)  # no reading, no changes, no Undo
    refused(caldav.read_entry(held, "a.ics"), "connector_disabled")
    refused(caldav.add(held, "n.ics", FULL), "change_disabled")
    refused(caldav.remove(held, "a.ics", etag='"v1"'), "change_disabled")
    assert len(pim.requests) == seen


def test_an_old_store_with_picked_calendars_is_read_and_its_picks_say_nothing(ready, pim):
    rows = [{"path": BOOK, "name": "Contacts", "write": False}]
    store._mutate(lambda doc, now: doc["instances"][0].update(collections=rows))
    inst = inst_now(ready)
    assert inst["collections"] == rows, "still a store an older version can open"
    assert store.collection_open(inst, CAL, write=True)
    assert store.collection_open(inst, BOOK, write=True)
    assert not store.collection_open(inst, "calendars/../x", write=False)
    assert "collections" not in store.public(inst, manifest.bundled())
    moved = store.patch(ready["id"], {"account": "bob", "token": PASSWORD})
    assert moved["collections"] == [] and not store.collection_open(moved, CAL, write=False)


# ---- which there are ----------------------------------------------------------------------------


def reader(inst: dict) -> connector_http.Bound:
    return bound(inst, "")


def names(got: dict) -> list[str]:
    return [r["path"] for r in got["rows"]]


def test_the_servers_list_is_kept_for_a_minute_and_per_account(ready, pim, monkeypatch):
    now = [100.0]
    monkeypatch.setattr(inventory.time, "monotonic", lambda: now[0])

    async def look():
        first = await inventory.collections(reader(ready))
        assert set(names(first)) == {CAL, "calendars/office", BOOK}
        seen = len(pim.requests)
        pim.props["calendars/new"] = pim.props[CAL]
        assert await inventory.collections(reader(ready)) is first and len(pim.requests) == seen
        assert "calendars/new" in names(await inventory.collections(reader(ready), fresh=True))
        pim.props["calendars/newer"] = pim.props[CAL]
        now[0] += inventory.KEEP_S
        assert "calendars/newer" in names(await inventory.collections(reader(ready)))
        seen = len(pim.requests)
        await inventory.collections(replace(reader(ready), principal=UID, generation=99))

    with pytest.raises(ConnectorError) as e:  # another generation is another question
        run(look())
    assert e.value.code == "stale"


def test_a_kind_that_does_not_answer_is_said_and_asked_again(ready, pim):
    real, books = pim.handler, [503]

    def half(request):
        if books and "addressbooks" in request.url.path:
            return httpx.Response(books[0])
        return real(request)

    connector_http._TRANSPORT = httpx.MockTransport(half)
    got = run(inventory.collections(reader(ready)))
    assert set(names(got)) == {CAL, "calendars/office"} and list(got["missing"]) == ["books"]
    with pytest.raises(ConnectorError):
        run(caldav.collections(reader(ready)))
    books[0] = 404  # a Nextcloud without its Contacts app has none, and that is an answer
    got = run(inventory.collections(reader(ready)))
    assert not got["missing"] and BOOK not in names(got)
    books.clear()
    inventory.forget(reader(ready))
    assert BOOK in names(run(inventory.collections(reader(ready))))


def test_a_slow_server_is_not_waited_for_and_its_answer_is_there_later(ready, monkeypatch):
    go = asyncio.Event()
    asked = []

    async def slow(_bound):
        asked.append(1)
        await go.wait()
        return [], {}

    monkeypatch.setattr(caldav, "account", slow)

    async def look():
        with pytest.raises(ConnectorError) as e:
            await inventory.collections(reader(ready), within=0.01)
        assert e.value.code == "timeout"
        go.set()
        assert (await inventory.collections(reader(ready)))["rows"] == []

    run(look())
    assert len(asked) == 1, "one question, however many wait for it"


def test_no_request_outside_the_binding_and_no_open_question(ready, pim):
    before = len(pim.requests)
    b = bound(ready)
    cal, book = HOMES["calendars"] + "viewings/", HOMES["books"] + "contacts/"
    for method, path, more in (
        ("GET", quote(book + "c1.vcf"), {}),
        ("GET", quote(cal), {}),
        ("GET", quote(HOMES["calendars"] + "office/a.ics"), {}),
        ("GET", quote(cal) + "%2e%2e", {}),
        ("GET", quote(cal) + "a%2Fb.ics", {}),
        ("PROPFIND", quote(HOMES["calendars"]), {"propfind": "collections", "depth": "1"}),
        ("REPORT", quote(cal), {}),
        ("REPORT", quote(cal), {"report": ("events", {"start": "x", "end": "y"})}),
        ("REPORT", quote(cal), {"report": ("contacts", {"text": "a", "limit": 5})}),
        ("PUT", quote(cal + "a.ics"), {}),
        ("DELETE", quote(cal + "a.ics"), {}),
    ):
        refused(connector_http._request(b, method, path, reply="xml", **more), "refused")
    none = replace(b, collection="")
    refused(connector_http._request(none, "GET", quote(cal + "a.ics"), reply="text"), "refused")
    changing = replace(b, for_change=True)
    for op, more in (
        ("change", {"content": FULL}), ("change", {"content": FULL, "if_match": 'W/"v1"'}),
        ("remove", {}), ("remove", {"if_match": "*"}), ("upload", {"content": FULL}),
    ):  # fmt: skip
        with pytest.raises(ConnectorError):
            run(connector_http._write_once(changing, op, quote(cal + "a.ics"), **more))
    with pytest.raises(ConnectorError):  # a reading binding never writes
        run(connector_http._write_once(b, "add", quote(cal + "n.ics"), content=FULL))
    assert len(pim.requests) == before


# ---- calendars and address books ----------------------------------------------------------------


def test_the_page_sees_who_else_sees_it(ready, pim):
    base = pim.props[CAL]
    odd = {
        "calendars/linked": base + LINK,
        "calendars/foreign": base.replace(MINE, MINE.replace(UID, "bob")),
        "calendars/untold": base.replace(NOBODY, ""),
        "calendars/noowner": base.replace(MINE, ""),
        "calendars/readonly": base.replace(RIGHTS, READS),
        "calendars/tasks": base + '<c:supported-calendar-component-set><c:comp name="VTODO"/>'
        "</c:supported-calendar-component-set>",
        "calendars/feed": base.replace("<c:calendar/>", "<c:calendar/><cs:subscribed/>"),
        "calendars/inbox": base.replace("<c:calendar/>", ""),
    }
    pim.props |= odd
    rows = {r["path"]: r for r in run(caldav.collections(bound(ready)))}
    assert rows[CAL] == {"path": CAL, "name": "Viewings", "write": True, "shared": False}
    assert {p for p, r in rows.items() if r["shared"]} == {
        "calendars/office", "calendars/linked", "calendars/foreign", "calendars/untold",
        "calendars/noowner",
    }  # fmt: skip
    assert rows["calendars/readonly"]["write"] is False
    assert not {"calendars/tasks", "calendars/feed", "calendars/inbox"} & set(rows)
    assert run(caldav.private(bound(ready))) is True
    pim.props[CAL] = odd["calendars/linked"]
    assert run(caldav.private(bound(ready))) is False


# ---- reading ------------------------------------------------------------------------------------

START, END = datetime(2027, 1, 1, tzinfo=UTC), datetime(2027, 1, 31, tzinfo=UTC)


def test_a_name_over_the_limit_is_not_shown_from_its_start(ready, pim):
    pim.props[CAL] = pim.props[CAL].replace("Viewings", "x" * 195 + "hunter2-secret")
    names = [r["name"] for r in run(caldav.collections(bound(ready)))]
    assert CAL.split("/")[1] in names and not any("hunter" in n for n in names)


def test_appointments_come_from_the_servers_own_expansion(ready, pim):
    twice = event("DTSTART:20270105T090000Z", "SUMMARY:Weekly", "RECURRENCE-ID:20270105T090000Z")
    more = twice.replace(b"0105T", b"0112T").split(b"VERSION:2.0\r\n")[1]
    pim.put(f"{CAL}/w.ics", twice.replace(b"END:VCALENDAR\r\n", b"") + more)
    pim.put(f"{CAL}/d.ics", event("DTSTART;VALUE=DATE:20270106", "SUMMARY:Day", "STATUS:CANCELLED"))
    got = run(caldav.appointments(bound(ready), START, END))
    assert got["complete"]
    assert [(e["title"][:6], e["entry"]) for e in got["events"]] == [
        ("Weekly", "w.ics"), ("Day", "d.ics"), ("Besich", "a.ics"), ("Weekly", "w.ics"),
    ]  # fmt: skip
    body = pim.requests[-1].content
    assert b'<c:expand start="20270101T000000Z" end="20270131T000000Z"/>' in body
    assert pim.requests[-1].headers["depth"] == "1"


def test_incomplete_is_never_called_complete(ready, pim, monkeypatch):
    def complete() -> bool:
        return run(caldav.appointments(bound(ready), START, END))["complete"]

    fine, home = pim.row(f"{CAL}/a.ics"), HOMES["calendars"] + "viewings/"
    cut = f"<d:response><d:href>{quote(home)}</d:href><d:status>HTTP/1.1 507 X</d:status></d:response>"  # noqa: E501
    elsewhere = response(
        HOMES["calendars"] + "office/x.ics", "<c:calendar-data>x</c:calendar-data>"
    )
    junk = response(home + "j.ics", "<c:calendar-data>nothing here</c:calendar-data>")
    pim.report = [fine]
    assert complete() is True
    for extra in (cut, elsewhere, junk):
        pim.report = [fine, extra]
        assert complete() is False, extra
    pim.report = None
    monkeypatch.setattr(caldav, "EVENTS_MAX", 0)
    assert complete() is False
    pim.report = []
    assert run(caldav.appointments(bound(ready), START, END)) == {"events": [], "complete": True}
    refused(caldav.appointments(bound(ready), START, START + timedelta(days=93)), "bad_period")
    refused(caldav.appointments(bound(ready), END, START), "bad_period")


def test_contacts_are_found_by_search_only(ready, pim, monkeypatch):
    got = run(caldav.find_contacts(bound(ready, BOOK), '  Ann"<a>& '))
    assert got["complete"] and got["contacts"][0]["name"] == "Anna Example"
    assert got["contacts"][0]["entry"] == "c1.vcf"
    body = pim.requests[-1].content
    assert b'Ann"&lt;a&gt;&amp;</c:text-match>' in body and b"PHOTO" not in body
    for words in ("", "a", " a ", "x" * 101):
        refused(caldav.find_contacts(bound(ready, BOOK), words), "bad_query")
    monkeypatch.setattr(caldav, "CONTACTS_MAX", 0)
    assert run(caldav.find_contacts(bound(ready, BOOK), "anna")) == {
        "contacts": [],
        "complete": False,
    }  # noqa: E501


# ---- writing ------------------------------------------------------------------------------------


def _hour() -> tuple[pim_text.When, pim_text.When]:
    at = pim_text.instant(date(2027, 1, 7), 15, 0, pim_text.zone("Europe/Berlin"))
    return pim_text.When(at=at), pim_text.When(at=at + timedelta(hours=1))


NEW = pim_text.new_event("u-1", "Viewing", *_hour(), NOW)


def title(raw: bytes) -> bytes:
    return pim_text.change_event(raw, NOW, title="Moved")


def test_an_added_entry_is_checked_and_undone_only_as_it_was(ready, pim):
    pim.keeps = lambda raw: raw.replace(b"PRODID:-//HQ//Calendar//EN", b"PRODID:-//Server//EN")
    got = run(caldav.add(bound(ready), "n.ics", NEW))
    assert got["outcome"] == "done" and got["raw"] != NEW
    (w,) = pim.writes
    assert w.headers["if-none-match"] == "*" and "if-match" not in w.headers
    assert w.headers["content-type"] == "text/calendar; charset=utf-8"
    assert run(caldav.add(bound(ready), "n.ics", NEW))["code"] == "exists"
    pim.put(f"{CAL}/n.ics", NEW)  # he edited it since
    assert run(caldav.remove(bound(ready), "n.ics", etag=got["etag"]))["code"] == "changed"
    assert f"{CAL}/n.ics" in pim.entries and len(pim.writes) == 1
    tag = pim.tag(f"{CAL}/n.ics")
    assert run(caldav.remove(bound(ready), "n.ics", etag=tag))["outcome"] == "done"
    assert pim.writes[-1].headers["if-match"] == tag and f"{CAL}/n.ics" not in pim.entries


def test_a_change_keeps_what_was_there_for_undo(ready, pim):
    tag = pim.tag(f"{CAL}/a.ics")
    got = run(caldav.change(bound(ready), "a.ics", title, etag=tag))
    assert got["outcome"] == "done" and got["before"] == FULL
    assert b"SUMMARY:Moved" in pim.entries[f"{CAL}/a.ics"][0]
    assert run(caldav.change(bound(ready), "a.ics", title, etag=tag))["code"] == "changed"
    back = run(caldav.change(bound(ready), "a.ics", lambda _r: got["before"], etag=got["etag"]))
    assert back["outcome"] == "done" and pim.entries[f"{CAL}/a.ics"][0] == FULL


def test_someone_faster_wins(ready, pim):
    pim.before = lambda: pim.put(f"{CAL}/n.ics", FULL)
    assert run(caldav.add(bound(ready), "n.ics", NEW))["code"] == "exists"
    assert pim.entries[f"{CAL}/n.ics"][0] == FULL
    tag = pim.tag(f"{CAL}/a.ics")
    pim.before = lambda: pim.put(f"{CAL}/a.ics", FULL + b"\r\n")
    assert run(caldav.change(bound(ready), "a.ics", title, etag=tag))["code"] == "changed"
    tag = pim.tag(f"{CAL}/a.ics")
    assert run(caldav.remove(bound(ready), "a.ics", etag=tag))["code"] == "changed"
    assert f"{CAL}/a.ics" in pim.entries


@pytest.mark.parametrize("answer", [504, 200, httpx.ReadTimeout("slow")])
def test_a_lost_answer_is_looked_up_and_never_hqs_own(ready, pim, answer):
    pim.after = answer
    got = run(caldav.add(bound(ready), "n.ics", NEW))
    assert got["outcome"] == "present" and len(pim.writes) == 1
    pim.write = lambda request, here: httpx.Response(200)  # nothing came of it
    assert run(caldav.add(bound(ready), "m.ics", NEW))["outcome"] == "unconfirmed"


def test_a_server_that_drops_or_adds_something_is_not_confirmed(ready, pim):
    pim.keeps = lambda raw: raw.replace(b"SUMMARY:Viewing", b"SUMMARY:View")
    assert run(caldav.add(bound(ready), "n.ics", NEW)) == {
        "outcome": "unconfirmed",
        "code": "mismatch",
    }  # noqa: E501


GUEST = b"ATTENDEE:mailto:a@example.com\r\n"


def test_nothing_with_guests_is_ever_sent(ready, pim):
    evil = NEW.replace(b"UID:u-1\r\n", b"UID:u-1\r\n" + GUEST)
    refused(caldav.add(bound(ready), "n.ics", evil), "guests")
    pim.put(f"{CAL}/g.ics", evil)
    tag = pim.tag(f"{CAL}/g.ics")
    refused(caldav.change(bound(ready), "g.ics", lambda _r: NEW, etag=tag), "guests")
    refused(caldav.remove(bound(ready), "g.ics", etag=tag), "guests")
    tag = pim.tag(f"{CAL}/a.ics")
    refused(caldav.change(bound(ready), "a.ics", lambda _r: evil, etag=tag), "guests")
    path = quote(HOMES["calendars"] + "viewings/x.ics")
    refused(
        connector_http._write_once(bound(ready, change=True), "add", path, content=evil), "guests"
    )  # noqa: E501
    assert pim.writes == []


def test_the_gate_is_asked_last_and_one_change_runs_at_a_time(ready, pim):
    seen = []

    async def gate(b):
        seen.append((len(pim.requests), b.collection))
        raise ConnectorError("stopped", "not now")

    refused(caldav.add(bound(ready), "n.ics", NEW, gate=gate), "stopped")
    assert seen == [(len(pim.requests), CAL)] and pim.writes == []
    caldav._BUSY.add(ready["id"])
    try:
        refused(caldav.add(bound(ready), "n.ics", NEW), "busy")
    finally:
        caldav._BUSY.clear()


def test_a_slow_server_ends_the_operation(ready, pim, monkeypatch):
    monkeypatch.setattr(caldav, "OPERATION_TIMEOUT_S", 0.05)

    async def slow(*_a, **_k):
        await asyncio.sleep(1)

    real = caldav.read_entry
    monkeypatch.setattr(caldav, "read_entry", slow)
    refused(caldav.add(bound(ready), "n.ics", NEW), "timeout")
    calls = []

    async def slow_after(b, name):
        calls.append(name)
        return await (real(b, name) if len(calls) == 1 else slow())

    monkeypatch.setattr(caldav, "OPERATION_TIMEOUT_S", 0.5)
    monkeypatch.setattr(caldav, "read_entry", slow_after)
    assert run(caldav.add(bound(ready), "n.ics", NEW))["outcome"] == "unconfirmed"
    assert caldav._BUSY == set()


def test_a_reply_with_declarations_or_too_much_is_refused(ready, pim, monkeypatch):
    evil = b'<!DOCTYPE d [<!ENTITY a "b">]><d:multistatus xmlns:d="DAV:"/>'
    pim.handler, real = (lambda _r: httpx.Response(207, content=evil)), pim.handler
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(lambda r: pim.handler(r)))
    refused(caldav.appointments(bound(ready), START, END), "bad_reply")
    pim.handler = lambda _r: httpx.Response(207, content=b"x" * (2 * 1024 * 1024 + 1))
    refused(caldav.appointments(bound(ready), START, END), "too_large")
    pim.handler = real
