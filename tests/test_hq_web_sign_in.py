# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ signs in to websites the Commander saved (#2909), with a stand-in for the browser: nothing of
it while it is not approved, and no website at first; the password is sealed for one address, in no
answer, log or model request, and taken out where a website shows it; who may sign in, where, and
how often. What a real page can do with it: `test_hq_browser_contained.py`."""

from __future__ import annotations

import asyncio
import json
import stat
from types import SimpleNamespace

import pytest

from agent_sessions import (
    asgi_call,
    ask_orchestrator,
    ask_store,
    ask_web,
    hq_acts,
    hq_authority,
    hq_browser,
    hq_mail_limit,
    hq_web_settings,
    hq_web_sites,
    template_secrets,
)
from drive_harness import result
from test_ask_operations import ai, answer, call, live  # noqa: F401
from test_connectors_nextcloud_write import approved, cloud  # noqa: F401
from test_hq_authority import _operator
from test_hq_initiative_turns import pw  # noqa: F401
from test_hq_proactive import _run_real
from test_hq_storage import inst  # noqa: F401
from test_hq_web import SITE as ELSEWHERE
from test_hq_web import _looking, acts, opens, page, web  # noqa: F401

LOGINS = "/api/hq/websites/logins"
AT = "https://power.example"
SIGN = f"{AT}/login"
PW = 'Corr&ct "Horse" 9ü'
C = hq_browser.Control
FIELDS = (C("text", "E-mail"), C("password", "Password"), C("button", "Sign in"))


def body(**over) -> dict:
    return {
        "revision": 0, "name": "Power company", "url": SIGN, "account": "ann@mail.example",
        "also": [], "password": PW,
    } | over  # fmt: skip


@pytest.fixture
def signs(monkeypatch):
    monkeypatch.setattr(hq_browser, "SIGN_IN_APPROVED", True)


@pytest.fixture
def saved(live, signs, web):
    """One saved website, and the pages the stand-in browser has there."""
    hq_web_sites.save(body())
    web.sites[SIGN] = hq_browser.Page(SIGN, "Sign in", "Welcome", (), 200, FIELDS)
    web.after = lambda step: hq_browser.Outcome(web.sites[SIGN])
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "console"})
    return web


def site(cid: str = "w", **args):
    return call("web_site", args, cid=cid)


def fill(cid: str, what: str, control: int):
    return call("web_fill_login", {"what": what, "control": control}, cid=cid)


def refused(**over) -> hq_web_settings.WebSettingsError:
    with pytest.raises(hq_web_settings.WebSettingsError) as e:
        hq_web_sites.save(body(**over))
    return e.value


# ---- switched off --------------------------------------------------------------------------------


def test_switched_off_there_is_nothing_of_it(live, ai, web, monkeypatch):
    monkeypatch.setattr(hq_browser, "SIGN_IN_APPROVED", False)
    assert live.c.get(LOGINS).json() == {"approved": False}
    for r in (
        live.c.post(LOGINS, json=body(), headers=live.hdr),
        live.c.put(f"{LOGINS}/x", json=body(), headers=live.hdr),
        live.c.delete(f"{LOGINS}/x?revision=0", headers=live.hdr),
    ):
        assert r.status_code == 409
    assert not hq_web_sites.path().exists()
    script = ai(site(), fill("f", "password", 1), answer("ok"))
    live.ask(live.new(), "sign in there")
    names = {t["function"]["name"] for t in script.bodies[0]["tools"]}
    assert "web_open" in names and not names & ask_web.SIGN_IN
    for c in ("w", "f"):
        assert "can't sign in" in result(script, c)["error"]
    assert not web.started


def test_no_website_is_saved_at_first(live, ai, web):
    assert live.c.get(LOGINS).json() == {
        "approved": True, "revision": 0, "unreadable": False, "sites": [],
    }  # fmt: skip
    script = ai(site("l"), site("o", site=1), answer("ok"))
    live.ask(live.new(), "sign in there")
    assert ask_web.SIGN_IN <= {t["function"]["name"] for t in script.bodies[0]["tools"]}
    assert result(script, "l")["sites"] == [] and "error" in result(script, "o")
    assert not web.started and not hq_web_sites.path().exists()


# ---- the store -----------------------------------------------------------------------------------


def test_a_password_is_sealed_for_one_address(live, signs):
    view = hq_web_sites.save(
        body(also=["id.power.example", f"{AT}/x", "https://ID.power.example/"])
    )
    (row,) = view["sites"]
    assert row == {
        "id": row["id"], "name": "Power company", "url": SIGN, "account": "ann@mail.example",
        "also": ["https://id.power.example"], "needs_password": False,
    }  # fmt: skip
    at = hq_web_sites.path()
    assert stat.S_IMODE(at.stat().st_mode) == 0o600
    doc = json.loads(at.read_text())
    assert "Horse" not in at.read_text()
    (site_,) = hq_web_sites.sites()
    assert hq_web_sites.password(site_) == PW and site_.origin == AT
    assert site_.has("https://id.power.example/a") and site_.has(f"{AT}:443/")
    for no in ("http://power.example/", f"{AT}.evil.example/", "https://evil.example/",
               f"{AT}:444/", "https://a@power.example/", "https://[bad"):  # fmt: skip
        assert not site_.has(no), no
    # Moved to another address by hand: it doesn't open there.
    doc["sites"][0]["url"] = "https://evil.example/login"
    at.write_text(json.dumps(doc))
    (moved,) = hq_web_sites.sites()
    assert hq_web_sites.password(moved) is None
    assert hq_web_sites.view()["sites"][0]["needs_password"] is True


def test_another_address_needs_the_password_again(live, signs):
    sid = hq_web_sites.save(body())["sites"][0]["id"]
    (before,) = hq_web_sites.sites()
    keep = body(revision=1, name="Power", url=f"{AT}/other", password=None)
    assert hq_web_sites.save(keep, sid)["sites"][0]["name"] == "Power"
    (now,) = hq_web_sites.sites()
    assert hq_web_sites.password(now) == PW
    assert hq_web_sites.password(before) is None and not hq_web_sites.current(before)
    with pytest.raises(hq_web_settings.WebSettingsError, match="type the password"):
        hq_web_sites.save(body(revision=2, url="https://evil.example/", password=None), sid)
    assert refused(revision=2, password=None).status == 422, "a new one has none to keep"
    assert refused(revision=1).status == 409


def test_what_is_never_saved(live, signs):
    for over in ({"password": "short77"}, {"password": "       x"},
                 {"password": "line\nbreak-long"}, {"password": 7}, {"password": "x" * 513},
                 {"url": "http://power.example/"}, {"url": "https://a:b@power.example/"},
                 {"url": "https://power.example:8443/"}, {"url": ""}, {"url": "https://a b/"},
                 {"name": " "}, {"name": "n" * 81}, {"account": ""}, {"also": ["http://x.example"]},
                 {"also": [f"h{i}.example" for i in range(11)]}, {"also": "x"}, {"also": [1]},
                 {"revision": True}, {"more": 1}):  # fmt: skip
        assert refused(**over).status == 422, over
    for no in (None, [], {}):
        with pytest.raises(hq_web_settings.WebSettingsError):
            hq_web_sites.save(no)
    assert not hq_web_sites.path().exists()


def test_a_password_is_known_to_the_check_and_stays_known_when_it_goes(live, signs):
    sid = hq_web_sites.save(body())["sites"][0]["id"]
    shown = [PW, json.dumps(PW), json.dumps(PW, ensure_ascii=False),
             "Corr&amp;ct &quot;Horse&quot; 9ü",
             'Corr&amp;ct "Horse" 9ü', "Corr%26ct%20%22Horse%22%209%C3%BC"]  # fmt: skip
    for text in shown:
        assert "Horse" not in template_secrets.redact_text(f"it is {text}."), text
    hq_web_sites.save(body(revision=1, password="another one 1"), sid)
    hq_web_sites.remove(2, sid)
    known = template_secrets.redaction_values()
    assert PW in known and "another one 1" in known
    assert hq_web_sites.view()["sites"] == []


def test_a_damaged_file_stops_everything_and_is_never_overwritten(live, signs):
    hq_web_sites.save(body())
    at = hq_web_sites.path()
    doc = json.loads(at.read_text())
    row = doc["sites"][0]
    for bad in ("{", "[]", json.dumps(doc | {"x": 1}), json.dumps(doc | {"sites": [row, row]}),
                json.dumps(doc | {"sites": [row | {"password": PW}]}),
                json.dumps(doc | {"sites": [row | {"url": "http://power.example"}]})):  # fmt: skip
        at.write_text(bad)
        assert refused().status == 503
        assert at.read_text() == bad and hq_web_sites.view()["unreadable"] is True
        with pytest.raises(template_secrets.RedactionUnavailable):
            template_secrets.redaction_values()


# ---- the Commander's list ------------------------------------------------------------------------


def test_only_the_commander_writes_it_and_no_answer_holds_a_password(live, signs, monkeypatch):
    closed = []

    async def close():
        closed.append(1)

    said = []
    r = live.c.post(LOGINS, json=body(), headers=live.hdr)
    said.append(r.text)
    sid = r.json()["sites"][0]["id"]
    errand = SimpleNamespace(site=sid, close=close)
    monkeypatch.setattr(hq_browser, "_ERRAND", errand)
    r = live.c.put(f"{LOGINS}/{sid}", json=body(revision=1, name="P"), headers=live.hdr)
    said.append(r.text)
    assert r.status_code == 200 and closed == [1], "a browser at that website ends"
    errand.site = "0" * 32
    for method, path_, sent in (
        ("GET", LOGINS, None), ("POST", LOGINS, body(revision=2)),
        ("PUT", f"{LOGINS}/{sid}", body(revision=2)),
        ("DELETE", f"{LOGINS}/{sid}", None),
    ):  # fmt: skip
        if method != "GET":
            query = "revision=2" if method == "DELETE" else ""
            got = asyncio.run(
                asgi_call.call(live.app, _operator(live), method, path_, sent, query=query)
            )
            assert got.status == 403, method
            assert live.c.request(method, f"{path_}?{query}", json=sent).status_code == 403
    said.append(live.c.get(LOGINS).text)
    assert live.c.put(f"{LOGINS}/nope", json=body(revision=2), headers=live.hdr).status_code == 404
    assert live.c.post(LOGINS, content="{", headers=live.hdr).status_code == 422
    r = live.c.delete(f"{LOGINS}/{sid}?revision=2", headers=live.hdr)
    said.append(r.text)
    assert r.json()["sites"] == [] and closed == [1]
    assert not any("Horse" in s for s in said)
    live.c.cookies.clear()
    assert live.c.get(LOGINS).status_code == 401


# ---- signing in ----------------------------------------------------------------------------------


def test_hq_signs_in_without_ever_getting_the_password(live, ai, saved, caplog):
    welcome = page(f"{AT}/home", f"Hello Ann. Your password {PW} is old", [("Bills", f"{AT}/b")])

    def after(step):
        saved.held = step.secret
        return hq_browser.Outcome(welcome if step.how == "click" else saved.sites[SIGN])

    saved.after = after
    script = ai(
        site("l"), site("o", site=1), fill("a", "account", 1), fill("p", "password", 2),
        acts("k", action="click", control=3), answer("ok"),
    )  # fmt: skip
    cid = live.new()
    live.ask(cid, "is there a new bill at the power company?")
    (row,) = result(script, "l")["sites"]
    assert row == {"site": 1, "name": "Power company", "address": AT, "also": []}
    assert result(script, "o")["untrusted_website"]["title"] == "Sign in"
    raw = saved.steps
    assert [(s.how, s.n, s.text, s.origin, s.secret) for s in raw[:2]] == [
        ("fill", 1, "ann@mail.example", AT, False), ("fill", 2, PW, AT, True),
    ]  # fmt: skip
    assert "password_on_the_page" in result(script, "p")
    end = result(script, "k")
    assert "password_on_the_page" not in end
    assert end["untrusted_website"]["text"] == "Hello Ann. Your password [secret] is old"
    kept = "".join(p.read_text() for p in ask_store.root().rglob("*.json*"))
    for where in (json.dumps(script.bodies, ensure_ascii=False), repr(raw), caplog.text, kept):
        assert "Horse" not in where
    log = [(r["op"], r["label"], r["title"], r["state"]) for r in hq_acts.recent()]
    assert log[1:] == [
        ("web.password", f"Filled in your saved password on {AT}", "Password", "done"),
        ("web.account", f"Filled in your saved account on {AT}", "E-mail", "done"),
    ]  # fmt: skip
    assert hq_mail_limit.web_marked(cid) and saved.closed


def test_a_turn_hq_started_itself_signs_in_nowhere(live, ai, saved, cloud, inst):
    _looking(live)
    script = ai(site("l"), site("o", site=1), fill("p", "password", 2), answer("ok"))
    _run_real(live)
    for c in ("l", "o", "p"):
        assert "error" in result(script, c), c
    assert not saved.started and not saved.steps


def test_the_browser_there_stays_on_the_websites_addresses(live, ai, saved):
    sid = hq_web_sites.view()["sites"][0]["id"]
    hq_web_sites.save(body(revision=1, also=["id.power.example"], password=None), sid)
    more = "https://id.power.example/"
    saved.sites[more] = page(more, "more", [("Off", ELSEWHERE), ("Hop", f"{AT}/hop")])
    saved.sites[f"{AT}/hop"] = "https://evil.example/x"
    script = ai(
        site("l"), site("o", site=1), opens("m", url=more), opens("away", link=1),
        opens("typed", url=ELSEWHERE), opens("hop", link=2),
        site("leave", leave=True), opens("then", url=ELSEWHERE), fill("p", "password", 1),
        answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "look at the power company")
    assert result(script, "m")["untrusted_website"]["text"] == "more"
    for c in ("away", "typed"):
        assert "stays on its addresses" in result(script, c)["error"]
    assert "https://evil.example" in (why := result(script, "hop")["error"]) and "can add it" in why
    assert result(script, "then")["untrusted_website"]["title"] == "Shop"
    assert "open one of the saved" in result(script, "p")["error"]
    assert "https://evil.example/x" not in saved.opened and saved.started == 2


def test_what_is_never_filled_in(live, ai, saved, monkeypatch):
    script = ai(
        fill("early", "password", 2), site("no", site=1), site("l"), site("far", site=2),
        site("o", site=1),
        fill("into", "password", 1), fill("acc", "account", 2), fill("what", "both", 1),
        fill("none", "password", 9), acts("own", action="type", control=2, text="guess1"),
        acts("told", action="type", control=1, text=PW),
        fill("1", "password", 2), fill("2", "password", 2), fill("3", "password", 2),
        site("again", site=1), fill("4", "password", 2), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "sign in")
    for c, why in (
        ("early", "web_site first"), ("no", "showed in this turn"), ("far", "showed in this turn"),
        ("into", "control of that kind"), ("acc", "control of that kind"),
        ("what", "account or password"), ("none", "no control"), ("own", "password"),
        ("told", "holds a saved secret"), ("3", "as often as one turn may"),
        ("4", "as often as one turn may"),
    ):  # fmt: skip
        assert why in result(script, c)["error"], c
    assert [s.n for s in saved.steps] == [2, 2]


def test_a_password_the_check_does_not_know_is_not_used(live, ai, saved, monkeypatch):
    monkeypatch.setattr(ask_web, "_holds", lambda *_forms: "")
    script = ai(site("l"), site("o", site=1), fill("p", "password", 2), answer("ok"))
    live.ask(live.new(), "sign in")
    assert hq_browser.WHY["secrets"] in result(script, "p")["error"] and not saved.steps


def test_a_fill_the_page_refused_is_no_try(live, ai, saved):
    def after(step):
        raise hq_browser.Failed("form")

    saved.after = after
    script = ai(
        site("l"), site("o", site=1), *(fill(str(i), "password", 2) for i in range(3)),
        answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "sign in")
    for i in range(3):
        assert hq_browser.WHY["form"] in result(script, str(i))["error"]


@pytest.mark.parametrize("how", ["changed", "removed", "off"])
def test_a_website_that_is_no_longer_saved_ends_there(live, ai, saved, monkeypatch, how):
    sid = hq_web_sites.view()["sites"][0]["id"]

    def after(step):
        if how == "changed":
            hq_web_sites.save(body(revision=1, name="New", password=None), sid)
        elif how == "removed":
            hq_web_sites.remove(1, sid)
        else:
            monkeypatch.setattr(hq_browser, "SIGN_IN_APPROVED", False)
        return hq_browser.Outcome(saved.sites[SIGN])

    saved.after = after
    script = ai(
        site("l"), site("o", site=1), fill("a", "account", 1), fill("p", "password", 2),
        opens("next", url=f"{AT}/b"), answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "sign in")
    assert "error" in result(script, "p") and len(saved.steps) == 1
    assert hq_browser.WHY["site"] in result(script, "next")["error"]
    assert saved.opened == [SIGN]


def test_a_browser_that_ended_there_is_not_replaced_by_one_that_is_not_signed_in(live, ai, saved):
    def after(step):
        saved.closed = True
        return hq_browser.Outcome(saved.sites[SIGN])

    saved.after = after
    script = ai(
        site("l"), site("o", site=1), fill("a", "account", 1), opens("n", url=f"{AT}/b"),
        answer("ok"),
    )  # fmt: skip
    live.ask(live.new(), "sign in")
    assert "ended" in result(script, "n")["error"] and saved.started == 1


# ---- a one-time code -----------------------------------------------------------------------------


def asks():
    return call("ask_operator", {"question": "Which code?", "allow_text": True}, cid="q")


def test_the_browser_waits_for_the_code_the_commander_types(live, ai, saved):
    ai(site("l"), site("o", site=1), asks())
    cid = live.new()
    live.ask(cid, "sign in at the power company")
    assert not saved.closed and cid in ask_web._WAITING
    assert ask_orchestrator.page_picture(cid) is None
    script = ai(
        acts("guess", action="type", control=2, text="111111"),
        acts("code", action="type", control=2, text="482913"), answer("ok"),
    )  # fmt: skip
    live.ask(cid, "it is 482913")
    assert "password" in result(script, "guess")["error"]
    assert [(s.how, s.text) for s in saved.steps] == [("type", "482913")]
    assert saved.started == 1 and saved.closed and not ask_web._WAITING


def test_only_a_saved_website_waits_and_stop_everything_ends_it(live, ai, saved):
    ai(opens("a", url=ELSEWHERE), asks())
    live.ask(live.new(), "look")
    assert saved.closed and not ask_web._WAITING
    ai(site("l"), site("o", site=1), asks())
    live.ask(live.new(), "sign in")
    assert not saved.closed
    r = live.c.post("/api/hq/stop", json={}, headers=live.hdr)
    assert r.status_code == 200 and saved.closed and not ask_web._WAITING
