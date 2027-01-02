# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ writes to the Commander's connected Forgejo or GitHub (#2998): whole turns against a fake
forge, in the default mode. Pinned here: switched off nothing is offered; HQ names a repository, an
issue or a pull request by a ref a connector tool returned; one fixed request per card, never
repeated; a lost answer and a crash are never called done or failed; the reason of a refusal is
the forge's own; no secret leaves; the switch, the account and the grant are asked right before the
request; and a turn HQ started itself writes nothing."""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest

from agent_sessions import (
    ask_forge,
    ask_operations,
    ask_orchestrator,
    ask_proposals,
    ask_store,
    connector_http,
    hq_authority,
    prompts,
    template_secrets,
)
from agent_sessions.connectors import kinds, store
from drive_harness import cards, result
from test_ask_operations import _confirm, ai, answer, call, live  # noqa: F401
from test_connectors import _ready as forgejo_ready
from test_connectors import forge  # noqa: F401
from test_connectors_github import _ready as github_ready
from test_connectors_github import gh  # noqa: F401
from test_hq_mail_limit import default_mode  # noqa: F401
from test_hq_undo import _cards, _settled

LIST = call("list_connectors", {}, cid="l")
REPOS = call("connector_search", {"connector_index": 0, "kind": "repos", "query": "app"}, cid="r")
ISSUES = call("connector_search", {"connector_index": 0, "kind": "issues", "query": "fl"}, cid="i")
PULLS = call("connector_search", {"connector_index": 0, "kind": "pulls", "query": "fix"}, cid="q")
LOOK = (LIST, REPOS, ISSUES, PULLS)
TEXT = "It fails on every second run.\n\n- [ ] look at the clock"


def step(args: dict, cid: str = "p"):
    return call("propose_forge", {"connector_index": 0, **args}, cid=cid)


def opens(cid: str = "p", **kw):
    args = {"action": "open_issue", "item_ref": "repo:ops/app", "title": "Clock", "text": TEXT}
    return step({**args, **kw}, cid)


def comments(cid: str = "p", ref: str = "issue:ops/app#1", text: str = "On it."):
    return step({"action": "comment", "item_ref": ref, "text": text}, cid)


class Writes:
    """The forge's writing half in front of the reading fake: what arrived, and its answer."""

    def __init__(self, fake, base: str):
        self.fake, self.base = fake, base
        self.got: list[tuple[str, dict]] = []
        self.answer = None  # a request → what the forge says instead of storing it
        self.lost = False  # it stores it, and the answer never arrives

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return self.fake.handler(request)
        assert request.method == "POST", "HQ has no other way to write"
        if self.answer is not None:
            return self.answer(request)
        self.got.append((request.url.path.removeprefix(self.base), json.loads(request.content)))
        if self.lost:
            raise httpx.ReadTimeout("no answer", request=request)
        n = len(self.got)
        if request.url.path.endswith("/comments"):
            return httpx.Response(201, json={"id": 900 + n, "body": "x" * 100_000})
        return httpx.Response(201, json={"number": 40 + n, "id": 7})


@pytest.fixture(params=["forgejo", "github"])
def wire(request, live, monkeypatch):
    monkeypatch.setattr(ask_forge, "_WROTE", {})
    if request.param == "forgejo":
        w = Writes(request.getfixturevalue("forge"), "/api/v1")
        ready, w.web, w.host = forgejo_ready, "https://git.example", "git.example"
    else:
        w = Writes(request.getfixturevalue("gh"), "")
        ready, w.web, w.host = github_ready, "https://github.com", "github.com"
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(w))
    w.inst = ready()
    return w


def ask(live, ai, *steps):
    script = ai(*LOOK, *steps, answer("ok"))
    cid = live.new()
    r = live.ask(cid, "write it on the forge")
    assert r.status_code == 200, r.text
    return cid, script


def asks_first():
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "advanced"})


def tap(live, cid) -> dict:
    (card,) = _cards(live, cid)
    r = _confirm(live, card["action_id"])
    assert r.status_code == 202, r.text
    return _settled(live, cid, 1)[0]


# ---- writing ------------------------------------------------------------------------------------


def test_he_asks_and_hq_opens_an_issue_and_comments_on_it(live, ai, wire):
    cid, script = ask(live, ai, opens("a"), comments("b", "issue:ops/app#41"))
    (row,) = result(script, "l")["connectors"]
    assert row["can_write"] is True and row["account"] == "commander"
    opened = result(script, "a")
    assert opened["ran"] == "done", opened
    assert opened["url"] == f"{wire.web}/ops/app/issues/41"
    assert opened["item_ref"] == "issue:ops/app#41", "so the next step can name it"
    said = result(script, "b")
    assert said["ran"] == "done", said
    assert said["url"] == f"{wire.web}/ops/app/issues/41#issuecomment-902"
    assert wire.got == [
        ("/repos/ops/app/issues", {"title": "Clock", "body": TEXT}),
        ("/repos/ops/app/issues/41/comments", {"body": "On it."}),
    ]
    one, two = _cards(live, cid)
    assert one["line"] is True and one["forge_url"] == opened["url"]
    assert one["summary"] == f"Opened ops/app#41, as “commander” on {wire.host}."
    assert two["summary"] == f"Commented on ops/app#41, as “commander” on {wire.host}."
    assert one["can_undo"] is True and "can_undo" not in two


def test_a_pull_request_takes_a_comment_and_an_issue_needs_no_text(live, ai, wire):
    _cid, script = ask(live, ai, comments("a", "issue:ops/app#2"), opens("b", text=""))
    assert result(script, "a")["ran"] == result(script, "b")["ran"] == "done"
    assert [p for p, _ in wire.got] == ["/repos/ops/app/issues/2/comments", "/repos/ops/app/issues"]


def test_the_card_shows_the_whole_text_and_the_tap_sends_exactly_it(live, ai, wire):
    asks_first()
    long = "\n".join(f"line {n} of a long report" for n in range(2000))
    cid, _script = ask(live, ai, comments(text=long))
    (card,) = _cards(live, cid)
    assert card["state"] == "pending" and card["risk"] == "external" and card["content"] is True
    assert card["text"] == f"Comments on ops/app#1, as “commander” on {wire.host}."
    shown = live.c.get(f"/api/ask/proposals/{card['action_id']}/content").json()
    assert shown == {"kind": "text", "text": long}
    assert wire.got == []
    assert tap(live, cid)["state"] == "done"
    assert wire.got == [("/repos/ops/app/issues/1/comments", {"body": long})]


# ---- what HQ may name ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "args",
    [
        {"action": "open_issue", "item_ref": "repo:ops/other", "title": "x"},
        {"action": "open_issue", "item_ref": "issue:ops/app#1", "title": "x"},
        {"action": "comment", "item_ref": "repo:ops/app", "text": "x"},
        {"action": "comment", "item_ref": "issue:ops/app#77", "text": "x"},
        {"action": "comment", "item_ref": "issue:ops/app#1", "text": "  "},
        {"action": "comment", "item_ref": "issue:ops/app#1", "text": "x" * 60_001},
        {"action": "open_issue", "item_ref": "repo:ops/app", "title": "two\nlines"},
        {"action": "open_issue", "item_ref": "repo:ops/app", "text": "no title"},
        {"action": "delete", "item_ref": "issue:ops/app#2", "text": "x"},
        {"connector_index": 4, "action": "comment", "item_ref": "issue:ops/app#1", "text": "x"},
    ],
)
def test_nothing_else_is_staged(live, ai, wire, args):
    cid, script = ask(live, ai, step(args))
    assert result(script, "p")["error"].startswith("refused"), result(script, "p")
    assert wire.got == [] and cards(cid) == []


def test_the_transport_sends_only_what_its_table_names(wire):
    bound = ask_forge._bound(wire.inst["id"], ask_forge._connection(wire.inst))
    at = {"o": "ops", "r": "app", "n": "1"}

    def write(b=bound, what="comment", at=at, body=None):
        return asyncio.run(
            connector_http._forge_write(b, what, at, body or {"body": "x"}, lambda _f: None)
        )

    from dataclasses import replace

    mine = connector_http.FORGE_MERGES[bound.adapter]
    (other,) = set(connector_http.FORGE_MERGES.values()) - {mine}
    own, keys = (connector_http.FORGE_WRITES[w][2] for w in (mine, other))
    refused = [
        write(at={**at, "r": "../../user"}),
        write(at={**at, "n": "1/lock"}),
        write(body={"body": "x", "state": "closed"}),
        write(what="state", body={"state": "deleted"}),
        write(what="labels", body={"labels": [{"id": 1}]}),
        write(what="pull", body={"title": "t", "body": "", "head": "you:fix", "base": "main"}),
        write(what=other, body=dict(zip(keys, ("merge", "a" * 40), strict=True))),
        write(what=mine, body=dict(zip(own, ("merge", "main"), strict=True))),
        write(what=mine, body=dict(zip(own, ("manually-merged", "a" * 40), strict=True))),
        write(b=replace(bound, for_forge=False)),
        write(b=replace(bound, adapter="nextcloud")),
    ]
    assert [r["code"] for r in refused] == ["refused"] * 11
    assert wire.got == []
    # What there is: nothing deletes, and an item's own fields are the only ones it can set.
    assert {(m, *keys) for m, _p, keys in connector_http.FORGE_WRITES.values()} == {
        ("POST", "title", "body"), ("POST", "body"), ("PATCH", "title"), ("PATCH", "body"),
        ("PATCH", "title", "body"), ("PATCH", "state"), ("PUT", "labels"),
        ("POST", "title", "body", "head", "base"), ("POST", "Do", "head_commit_id"),
        ("PUT", "merge_method", "sha"),
    }  # fmt: skip
    assert write()["outcome"] == "sent"


def test_switched_off_nothing_is_offered_or_written(live, ai, wire, monkeypatch):
    monkeypatch.setattr(kinds, "FORGE_WRITE_APPROVED", False)
    assert ask_forge.TOOL not in [t["function"]["name"] for t in ask_orchestrator.tool_specs()]
    _cid, script = ask(live, ai, comments())
    assert "can_write" not in result(script, "l")["connectors"][0]
    assert result(script, "p")["error"] == prompts.for_model(ask_forge.NOT_YET)
    assert wire.got == []


def test_a_turn_hq_started_itself_writes_nothing(wire):
    offered = [t["function"]["name"] for t in ask_orchestrator.tool_specs("initiative")]
    assert ask_forge.TOOL not in offered
    assert ask_orchestrator._initiative_refused(ask_orchestrator.TOOLS[ask_forge.TOOL])
    from agent_sessions.connectors import hq

    with pytest.raises(ask_forge.Refused, match="only when"):
        asyncio.run(ask_forge.prepare(hq.TurnConnectors(), {}, own=True))


# ---- how it ends --------------------------------------------------------------------------------


@pytest.mark.parametrize("end", ["no answer", "a server error", "an answer without a number"])
def test_an_unknown_end_is_unconfirmed_and_never_sent_again(live, ai, wire, end):
    asks_first()
    cid, _script = ask(live, ai, opens())
    if end == "no answer":
        wire.lost = True
    else:
        seen = []
        status, reply = (502, {}) if "error" in end else (201, {"ok": True})
        wire.answer = lambda r: seen.append(r) or httpx.Response(status, json=reply)
    card = tap(live, cid)
    assert card["state"] == "unconfirmed", card
    assert "may or may not be there" in card["summary"] and "ops/app" in card["summary"]
    assert "forge_url" not in card and card["can_confirm"] is False
    assert len(wire.got if end == "no answer" else seen) == 1
    _confirm(live, card["action_id"])
    time.sleep(0.2)
    assert len(wire.got if end == "no answer" else seen) == 1, "one request, whatever is tapped"


def test_a_crash_after_the_request_is_not_called_failed(live, ai, wire, monkeypatch):
    asks_first()
    cid, _script = ask(live, ai, comments())
    real = connector_http._forge_write

    async def crash(*a, **kw):
        await real(*a, **kw)
        raise RuntimeError("boom")

    monkeypatch.setattr(connector_http, "_forge_write", crash)
    assert tap(live, cid)["state"] == "unconfirmed"
    assert len(wire.got) == 1


def test_a_stop_before_the_outcome_is_stored_reads_interrupted(live, ai, wire):
    """BattleLab died while the request was out: the entry stays claimed, and what comes back
    settles it `interrupted`. No tap runs it again."""
    asks_first()
    cid, _script = ask(live, ai, comments())
    (entry,) = cards(cid)
    ask_proposals._update(cid, entry["id"], state="deciding", decided_at=time.time() - 60)
    ask_proposals.recover(cid)
    (card,) = _cards(live, cid)
    assert card["state"] == "interrupted" and card["can_confirm"] is False
    _confirm(live, card["action_id"])
    time.sleep(0.2)
    assert wire.got == []


REFUSALS = [
    (403, {}, "the token may not write there"),
    (403, {"x-ratelimit-remaining": "0"}, "rate limit is used up"),
    (403, {"retry-after": "60"}, "rate limit is used up"),
    (429, {}, "rate limit is used up"),
    (401, {}, "no longer accepts the token"),
    (404, {}, "the token can’t see it"),
    (410, {}, "issues are switched off"),
    (422, {}, "didn’t accept the title or text"),
    (423, {}, "archived or locked"),
    (301, {"location": "https://elsewhere.example/x"}, "the repository moved"),
    (418, {}, "the forge refused it"),
]


@pytest.mark.parametrize(("status", "headers", "why"), REFUSALS)
def test_a_refusal_says_why_and_nothing_was_written(live, ai, wire, status, headers, why):
    seen = []
    wire.answer = lambda r: seen.append(r) or httpx.Response(status, headers=headers, json={})
    cid, script = ask(live, ai, comments())
    got = result(script, "p")
    assert got["ran"] == "failed" and why in got["outcome"], got
    assert got["outcome"].startswith("Nothing was written as “commander”")
    assert len(seen) == 1 and "url" not in got


def test_a_connector_writes_only_so_often(live, ai, wire, monkeypatch):
    monkeypatch.setattr(ask_forge, "WRITES_MAX", 2)
    cid, script = ask(live, ai, comments("a"), comments("b"), comments("c"))
    assert result(script, "a")["ran"] == result(script, "b")["ran"] == "done"
    last = result(script, "c")
    assert last["ran"] is False and "2 times in the last hour" in last["why_not"], last
    assert len(wire.got) == 2
    assert cards(cid)[-1]["state"] == "pending"


def test_two_cards_never_write_at_the_same_moment(wire, monkeypatch):
    out, most = 0, 0

    async def slow(*a, **kw):
        nonlocal out, most
        out += 1
        most = max(most, out)
        await asyncio.sleep(0.05)
        out -= 1
        return {"outcome": "sent", "code": "", "message_id": "5"}

    monkeypatch.setattr(connector_http, "_forge_write", slow)
    monkeypatch.setattr(ask_forge, "_BUSY", {})
    fields = {"repo": "ops/app", "number": 1, "_content": {"text": "x"}}
    facts = {"connection": ask_forge._connection(wire.inst), "account": "a", "host": "h"}

    async def both():
        run = ask_operations.CATALOG["forge.comment"].run
        return await asyncio.gather(
            *(run("c", wire.inst["id"], fields, facts, None, None) for _ in range(2))
        )

    assert [r["state"] for r in asyncio.run(both())] == ["done", "done"]
    assert most == 1


# ---- what stops it ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "text", ["key AKIAIOSFODNN7EXAMPLE and ghp_abcdefghijklmnopqrstuvwxyz0123456789"]
)
def test_a_secret_is_not_staged(live, ai, wire, text):
    for args in ({"text": text}, {"title": text}):
        cid, script = ask(live, ai, opens(**args))
        assert result(script, "p")["error"] == ask_forge.NOT_CLEAN, result(script, "p")
        assert cards(cid) == [] and wire.got == []


def test_a_text_that_is_a_secret_by_now_is_not_sent(live, ai, wire, monkeypatch):
    asks_first()
    cid, _script = ask(live, ai, comments(text="the word is swordfish-of-old-lisbon"))
    real = connector_http._credential

    def registered_meanwhile(bound):
        secrets = template_secrets.redaction_values()
        monkeypatch.setattr(
            template_secrets, "redaction_values", lambda: [*secrets, "swordfish-of-old-lisbon"]
        )
        return real(bound)

    monkeypatch.setattr(connector_http, "_credential", registered_meanwhile)
    card = tap(live, cid)
    assert card["state"] == "failed" and "now holds a secret" in card["summary"], card
    assert wire.got == []


@pytest.mark.parametrize("change", ["off", "account"])
def test_a_card_for_a_changed_connector_is_out_of_date(live, ai, wire, change):
    asks_first()
    cid, _script = ask(live, ai, comments())
    if change == "off":
        store.set_capability(wire.inst["id"], False)
    else:
        doc = store.read()
        doc["instances"][0]["tested"]["login"] = "someone-else"
        store._write(store.store_path(), doc)
    assert tap(live, cid)["state"] == "stale"
    assert wire.got == []


def test_switched_off_while_the_request_is_prepared_nothing_leaves(live, ai, wire, monkeypatch):
    asks_first()
    cid, _script = ask(live, ai, comments())
    real = connector_http._credential

    def off_after(bound):
        got = real(bound)
        store.set_capability(wire.inst["id"], False)
        return got

    monkeypatch.setattr(connector_http, "_credential", off_after)
    card = tap(live, cid)
    assert card["state"] == "failed" and "the connector is off" in card["summary"], card
    assert wire.got == []


def test_a_grant_that_ends_before_the_request_stops_it(live, ai, wire, monkeypatch):
    real = connector_http._credential

    def he_changes_the_mode(bound):
        if bound.for_forge:
            asks_first()
        return real(bound)

    monkeypatch.setattr(connector_http, "_credential", he_changes_the_mode)
    cid, script = ask(live, ai, comments())
    assert result(script, "p")["ran"] is False, result(script, "p")
    assert wire.got == [] and cards(cid)[0]["state"] == "pending"


@pytest.mark.parametrize(
    "bad", [{"number": 0, "comment": 9}, {"number": 1, "comment": 0}, {"number": 1}, "x"]
)
def test_a_malformed_record_is_refused(bad):
    with pytest.raises(ValueError):
        ask_store._admit_forge_made("forge.comment", bad, [])
