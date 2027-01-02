# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ changes an issue or a pull request on the connected forge (#2998 phase 2): title, text, state,
labels, and the Commander's Undo. Whole turns against a fake of each forge that stores what it is
told. Pinned here: only what was asked for is sent; a text HQ didn't read whole is never replaced;
an item that changed since stops the step; an edit after that last look is overwritten, which is
the known gap; and Undo puts back exactly what was there, or nothing."""

from __future__ import annotations

import json

import httpx
import pytest

from agent_sessions import ask_forge, connector_http, hq_authority
from drive_harness import cards, result
from test_ask_operations import _confirm, ai, answer, call, live  # noqa: F401
from test_connectors import _ready as forgejo_ready
from test_connectors import forge  # noqa: F401
from test_connectors_github import _ready as github_ready
from test_connectors_github import gh  # noqa: F401
from test_hq_forge import LOOK, asks_first, step, tap
from test_hq_mail_limit import default_mode  # noqa: F401
from test_hq_undo import _cards, _settled, _undo, _undone

REF = "issue:ops/app#1"
READ = call("connector_read", {"connector_index": 0, "item_ref": REF}, cid="read")
WORDS = "First line.\r\n\r\n- [ ] one\r\n- [ ] two"
PLAIN = WORDS.replace("\r\n", "\n")
OFFERED = ["bug", "docs", "Prio/high", "prio/low", "wontfix"]


class Item:
    """One issue on a forge that keeps what it is told, in front of the reading fake."""

    def __init__(self, fake, base: str):
        self.fake, self.base, self.ids = fake, base, base != ""
        self.now = {"title": "Flaky test", "body": WORDS, "state": "open", "labels": ["bug"]}
        self.got: list[tuple[str, str, dict]] = []
        self.before = None  # called right before a write is stored
        self.answer = None
        self.lost = False

    def label(self, name: str) -> dict:
        exclusive = {"exclusive": "/" in name} if self.ids else {}
        return {"id": 100 + OFFERED.index(name), "name": name, **exclusive}

    def shown(self) -> dict:
        labels = [self.label(n) for n in self.now["labels"]]
        return {"number": 1, "user": {"login": "dev"}, "comments": 0, **self.now, "labels": labels}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path, one = request.url.path.removeprefix(self.base), "/repos/ops/app/issues/1"
        if request.method == "GET":
            if path == one:
                return httpx.Response(200, json=self.shown())
            if path == "/repos/ops/app/labels":
                first = request.url.params.get("page") == "1"
                return httpx.Response(200, json=[self.label(n) for n in OFFERED if first])
            if path == "/orgs/ops/labels":
                return httpx.Response(404, json={})
            return self.fake.handler(request)
        body = json.loads(request.content)
        if self.answer is not None:
            return self.answer
        if self.before is not None:
            self.before()
        self.got.append((request.method, path.removeprefix(one), body))
        if "labels" in body:
            names = {self.label(n)["id"] if self.ids else n: n for n in OFFERED}
            self.now["labels"] = [names[v] for v in body["labels"]]
        else:
            self.now.update(body)
        if self.lost:
            raise httpx.ReadTimeout("no answer", request=request)
        return httpx.Response(
            200, json=self.shown()["labels"] if "labels" in body else self.shown()
        )


@pytest.fixture(params=["forgejo", "github"])
def item(request, live, monkeypatch):
    monkeypatch.setattr(ask_forge, "_WROTE", {})
    if request.param == "forgejo":
        w, ready = Item(request.getfixturevalue("forge"), "/api/v1"), forgejo_ready
    else:
        w, ready = Item(request.getfixturevalue("gh"), ""), github_ready
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(w))
    w.inst = ready()
    return w


def ask(live, ai, *steps):
    script = ai(*LOOK, *steps, answer("ok"))
    cid = live.new()
    assert live.ask(cid, "change it on the forge").status_code == 200
    return cid, script


def change(action: str, cid: str = "p", **kw):
    return step({"action": action, "item_ref": REF, **kw}, cid)


CHANGES = [
    ({"action": "edit", "title": "Clock drift"}, {"title": "Clock drift"}, "Changed the title of"),
    ({"action": "edit", "text": "New."}, {"body": "New."}, "Changed the text of"),
    (
        {"action": "edit", "title": "T", "old_text": "- [ ] one", "new_text": "- [x] one"},
        {"title": "T", "body": PLAIN.replace("[ ] one", "[x] one")},
        "Changed the title and the text of",
    ),
    ({"action": "close"}, {"state": "closed"}, "Closed"),
    (
        {"action": "set_labels", "add_labels": ["DOCS"], "remove_labels": ["bug", "docs2"]},
        {"labels": ["docs"]},
        "Changed the labels of",
    ),
]


@pytest.mark.parametrize(("args", "body", "said"), CHANGES)
def test_he_asks_and_hq_changes_it_and_undo_puts_it_back(live, ai, item, args, body, said):
    was = {**item.now, "body": PLAIN}
    cid, script = ask(live, ai, READ, step({"item_ref": REF, **args}))
    got = result(script, "p")
    assert got["ran"] == "done", got
    if "labels" in body and item.ids:
        body = {"labels": [item.label(n)["id"] for n in body["labels"]]}
    method, path = ("PUT", "/labels") if "labels" in body else ("PATCH", "")
    assert item.got == [(method, path, body)], "only what was asked for, in one request"
    (card,) = _cards(live, cid)
    assert card["summary"].startswith(f"{said} ops/app#1, as “commander” on ")
    assert card["line"] is True and card["can_undo"] is True
    assert card["forge_url"].endswith("/ops/app/issues/1")
    assert _undo(live, card["action_id"]).status_code == 202
    first, second = _undone(live, cid)
    assert first["undone"] is True and "can_undo" not in second
    assert second["summary"].startswith("Undone: ops/app#1 is as it was before")
    assert {**item.now, "body": item.now["body"].replace("\r\n", "\n")} == was
    assert len(item.got) == 2


def test_reopening_and_its_undo(live, ai, item):
    item.now["state"] = "closed"
    cid, script = ask(live, ai, change("reopen"))
    assert result(script, "p")["ran"] == "done" and item.now["state"] == "open"
    (card,) = _cards(live, cid)
    _undo(live, card["action_id"])
    _undone(live, cid)
    assert item.now["state"] == "closed"


def test_the_card_shows_before_and_after(live, ai, item):
    asks_first()
    cid, _s = ask(live, ai, change("edit", title="T", old_text="two", new_text="three"))
    (card,) = _cards(live, cid)
    assert card["risk"] == "external" and item.got == []
    assert card["text"].startswith("Changes the title and the text of ops/app#1, as “commander”")
    shown = live.c.get(f"/api/ask/proposals/{card['action_id']}/content").json()
    (d,) = shown["diff"]
    assert shown["kind"] == "diff" and d["path"] == "ops/app#1"
    for row in ("-Flaky test", "+T", "-- [ ] two", "+- [ ] three"):
        assert row in d["diff"].split("\n")
    assert "\\ No newline" not in d["diff"]
    assert tap(live, cid)["state"] == "done"


def test_labels_are_shown_before_and_after_and_one_of_a_scope_stays(live, ai, item):
    asks_first()
    item.now["labels"] = ["bug", "prio/low"]
    cid, _s = ask(live, ai, change("set_labels", add_labels=["Prio/high"]))
    (card,) = _cards(live, cid)
    shown = live.c.get(f"/api/ask/proposals/{card['action_id']}/content").json()
    assert "+Prio/high" in shown["diff"][0]["diff"]
    tap(live, cid)
    assert item.now["labels"] == ["Prio/high", "bug", "prio/low"], "another scope: its case differs"


def test_an_exclusive_label_takes_the_place_of_its_scope(live, ai, item):
    item.now["labels"] = ["Prio/high", "bug"]
    OFFERED.append("Prio/none")
    try:
        ask(live, ai, change("set_labels", add_labels=["Prio/none"]))
        kept = [] if item.ids else ["Prio/high"]  # only Forgejo has exclusive labels
        assert sorted(item.now["labels"]) == sorted([*kept, "Prio/none", "bug"])
    finally:
        OFFERED.remove("Prio/none")


# ---- what HQ may ask for ------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("args", "why"),
    [
        ({"action": "edit", "text": "All new."}, "haven't read its text whole"),
        ({"action": "edit"}, "nothing to change"),
        ({"action": "edit", "title": "Flaky test"}, "nothing to change"),
        ({"action": "edit", "old_text": "- [ ]", "new_text": "x"}, "2 times"),
        ({"action": "edit", "old_text": "nope", "new_text": "x"}, "0 times"),
        ({"action": "edit", "old_text": "one"}, "give text, or old_text and new_text"),
        ({"action": "edit", "text": "x", "old_text": "one", "new_text": "y"}, "give text, or"),
        ({"action": "reopen"}, "nothing to change"),
        ({"action": "set_labels", "add_labels": ["urgent"]}, "no label “urgent”"),
        ({"action": "set_labels", "add_labels": "bug"}, "a list of at most"),
        ({"action": "set_labels", "remove_labels": ["docs"]}, "nothing to change"),
        ({"action": "close", "item_ref": "repo:ops/app"}, "refused"),
        ({"action": "edit", "title": "ghp_abcdefghijklmnopqrstuvwxyz0123456789"}, "secret"),
    ],
)
def test_nothing_else_is_staged(live, ai, item, args, why):
    cid, script = ask(live, ai, step({"item_ref": REF, **args}))
    got = result(script, "p")
    assert got["error"].startswith("refused") and why in got["error"], got
    assert item.got == [] and cards(cid) == []


def test_a_text_that_changed_since_hq_read_it_is_not_replaced(live, ai, item):
    """Read whole, then changed by someone: HQ's new text would drop their words."""
    real, seen = item.shown, []

    def shown():
        seen.append(1)
        if len(seen) == 2:  # HQ read it; this is the look when the step is staged
            item.now["body"] = "Someone's words."
        return real()

    item.shown = shown
    _cid, script = ask(live, ai, READ, change("edit", text="Mine."))
    assert "haven't read its text whole" in result(script, "p")["error"]
    assert item.got == [] and item.now["body"] == "Someone's words."


def test_a_text_shown_cut_is_changed_only_in_parts(live, ai, item):
    item.now["body"] = "\n".join(f"row {n:05d}" for n in range(3000))
    _cid, script = ask(
        live, ai, READ, change("edit", "a", text="x"),
        change("edit", "b", old_text="row 02999", new_text="the end"),
    )  # fmt: skip
    assert "haven't read its text whole" in result(script, "a")["error"]
    assert result(script, "b")["ran"] == "done"
    assert item.now["body"].startswith("row 00000\n") and item.now["body"].endswith("\nthe end")


def test_a_text_with_a_secret_in_it_is_left_alone(live, ai, item):
    item.now["body"] = "key ghp_abcdefghijklmnopqrstuvwxyz0123456789 here"
    cid, script = ask(live, ai, change("edit", old_text=" here", new_text=""))
    assert "secret" in result(script, "p")["error"] and "ghp_" not in str(result(script, "p"))
    assert item.got == [] and cards(cid) == []


def test_a_merged_pull_request_is_not_closed_or_reopened(live, ai, item):
    real = item.shown
    item.shown = lambda: {**real(), "state": "closed", "pull_request": {"merged_at": "2026-12-30"}}
    _cid, script = ask(live, ai, change("reopen"))
    assert "is merged" in result(script, "p")["error"] and item.got == []


# ---- someone else at the same time --------------------------------------------------------------

THEIRS = [
    ({"title": "Mine"}, {"title": "Theirs"}),
    ({"old_text": "two", "new_text": "2"}, {"body": "Theirs."}),
]


@pytest.mark.parametrize(("mine", "theirs"), THEIRS)
def test_what_changed_since_hq_saw_it_stops_the_step(live, ai, item, mine, theirs):
    asks_first()
    cid, _s = ask(live, ai, change("edit", **mine))
    item.now.update(theirs)
    card = tap(live, cid)
    assert card["state"] == "failed" and "it changed since HQ read it" in card["summary"], card
    assert item.got == [] and item.now | theirs == item.now


def test_a_change_to_something_else_does_not_stop_it(live, ai, item):
    asks_first()
    cid, _s = ask(live, ai, change("close"))
    item.now.update(title="Theirs", labels=["docs"])
    assert tap(live, cid)["state"] == "done"
    assert (item.now["title"], item.now["labels"], item.now["state"]) == (
        "Theirs",
        ["docs"],
        "closed",
    )


def test_an_edit_after_the_last_look_is_overwritten(live, ai, item):
    """The known gap (#2998): neither forge checks a version on these calls. Also for Undo."""

    def theirs():
        item.now.update(title="Theirs", body="Theirs.")

    item.before = theirs
    cid, _s = ask(live, ai, change("edit", title="Mine"))
    assert item.now["title"] == "Mine", "the one field HQ changed"
    assert item.now["body"] == "Theirs.", "and nothing else"
    (card,) = _cards(live, cid)
    _undo(live, card["action_id"])
    _undone(live, cid)
    assert item.now["title"] == "Flaky test" and item.now["body"] == "Theirs."


def test_undo_leaves_what_someone_changed_since(live, ai, item):
    cid, _s = ask(live, ai, change("edit", title="Mine"))
    item.now["title"] = "Theirs"
    (card,) = _cards(live, cid)
    _undo(live, card["action_id"])
    first, second = _settled(live, cid, 2)
    assert second["state"] == "failed" and "it changed since" in second["summary"]
    assert item.now["title"] == "Theirs" and len(item.got) == 1
    assert first["can_undo"] is True


# ---- how it ends --------------------------------------------------------------------------------


def test_a_lost_answer_is_unconfirmed_and_has_no_undo(live, ai, item):
    item.lost = True
    cid, script = ask(live, ai, change("close"))
    assert result(script, "p")["ran"] == "unconfirmed", result(script, "p")
    (card,) = _cards(live, cid)
    assert "may or may not be there" in card["summary"] and "can_undo" not in card
    assert len(item.got) == 1


def test_an_answer_that_shows_something_else_is_not_called_done(live, ai, item):
    item.answer = httpx.Response(200, json=item.shown())
    _cid, script = ask(live, ai, change("close"))
    assert result(script, "p")["ran"] == "unconfirmed"


BOTH = {"action": "edit", "title": "T", "text": "New."}


@pytest.mark.parametrize(
    ("args", "shows"),
    [
        (BOTH, {"body": "New."}),  # the text arrived, the title did not
        (BOTH, {"title": "T"}),
        (BOTH, {"title": "T", "body": None}),
        (BOTH, {"title": None, "body": "New."}),  # not an item any more: it may have changed
        ({"action": "close"}, {"state": None}),
    ],
)
def test_an_answer_that_does_not_show_the_whole_change_is_unconfirmed(live, ai, item, args, shows):
    item.answer = httpx.Response(200, json={**item.shown(), **shows})
    cid, script = ask(live, ai, READ, step({"item_ref": REF, **args}))
    assert result(script, "p")["ran"] == "unconfirmed", result(script, "p")
    (card,) = _cards(live, cid)
    assert "may or may not be there" in card["summary"] and "can_undo" not in card


def test_removing_every_label_needs_a_list_back(live, ai, item):
    item.answer = httpx.Response(200, json={"number": 1})
    _cid, script = ask(live, ai, change("set_labels", remove_labels=["bug"]))
    assert result(script, "p")["ran"] == "unconfirmed"


def test_a_forge_may_tidy_the_white_space_of_a_text(live, ai, item):
    item.answer = httpx.Response(200, json={**item.shown(), "title": "T", "body": "New.\r\n"})
    _cid, script = ask(live, ai, READ, step({"item_ref": REF, **BOTH}))
    assert result(script, "p")["ran"] == "done"


@pytest.mark.parametrize(
    ("status", "args", "why"),
    [
        (403, {"action": "edit", "title": "x"}, "the token may not write there"),
        (412, {"action": "close"}, "doesn’t allow that right now"),
        (422, {"action": "close"}, "doesn’t allow that right now"),
        (422, {"action": "edit", "title": "x"}, "didn’t accept the title or text"),
    ],
)
def test_a_refusal_says_why(live, ai, item, status, args, why):
    item.answer = httpx.Response(status, json={})
    _cid, script = ask(live, ai, step({"item_ref": REF, **args}))
    got = result(script, "p")
    assert got["ran"] == "failed" and why in got["outcome"], got


def test_a_label_deleted_meanwhile_is_named_as_the_reason(live, ai, item):
    asks_first()
    cid, _s = ask(live, ai, change("set_labels", add_labels=["docs"]))
    OFFERED.remove("docs")
    try:
        card = tap(live, cid)
    finally:
        OFFERED.insert(1, "docs")
    assert card["state"] == "failed" and "one of the labels is no longer there" in card["summary"]
    assert item.got == []


def test_undo_of_an_issue_hq_opened_closes_it(live, ai, item):
    """The fake has one item: opening is answered with it."""
    item.answer = httpx.Response(201, json={"number": 1, "id": 7})
    opened = step({"action": "open_issue", "item_ref": "repo:ops/app", "title": "Clock"})
    cid, script = ask(live, ai, opened)
    assert result(script, "p")["ran"] == "done"
    item.answer = None
    (card,) = _cards(live, cid)
    assert card["can_undo"] is True
    _undo(live, card["action_id"])
    _first, second = _undone(live, cid)
    assert item.got == [("PATCH", "", {"state": "closed"})]
    assert second["summary"].startswith("Undone: closed ops/app#1")


def test_hq_never_stages_an_undo_itself(live, ai, item):
    assert ask_forge.UNDO not in ask_forge.ACTIONS.values()
    assert hq_authority.CLASS_OF[ask_forge.UNDO] == "external"
    _cid, script = ask(live, ai, change("undo"))
    assert result(script, "p")["error"].startswith("refused: action is one of")
