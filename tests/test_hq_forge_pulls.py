# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ opens and merges a pull request on the connected forge (#2998 phase 3). Whole turns against a
fake of each forge. Pinned here: both branches have to be there; a merge is of the exact commit HQ
read, and a later push stops it, before the request or at the forge; the branch's own rules decide;
a yes counts only once the pull request reads merged; a lost answer is never repeated; a merge is
destructive and has no Undo, and an opened pull request's Undo closes it."""

from __future__ import annotations

import json

import httpx
import pytest

from agent_sessions import ask_forge, connector_http, hq_authority
from drive_harness import cards, result
from test_ask_operations import ai, answer, call, live  # noqa: F401
from test_connectors import PR_SHA as FORGEJO_SHA
from test_connectors import _ready as forgejo_ready
from test_connectors import forge  # noqa: F401
from test_connectors_github import PR_SHA as GITHUB_SHA
from test_connectors_github import _ready as github_ready
from test_connectors_github import gh  # noqa: F401
from test_hq_forge import LOOK, asks_first, step, tap
from test_hq_mail_limit import default_mode  # noqa: F401
from test_hq_undo import _cards, _undo, _undone

REF = "issue:ops/app#2"
READ = call("connector_read", {"connector_index": 0, "item_ref": REF}, cid="read")
MERGE = step({"action": "merge", "item_ref": REF})
NEWER = "e" * 40


class Pulls:
    """One pull request (#2) and the repository's branches, in front of the reading fake."""

    def __init__(self, fake, base: str, sha: str):
        self.fake, self.base, self.forgejo = fake, base, base != ""
        self.now = {"state": "open", "merged": False, "draft": False, "mergeable": True,
                    "head": {"sha": sha, "ref": "fix"}, "base": {"ref": "main"}}  # fmt: skip
        self.sha = sha
        self.repo: dict = {"default_branch": "main"}
        self.branches = {"main", "fix", "feature/login"}
        self.got: list[tuple[str, str, dict]] = []
        self.reads = 0
        self.before = None  # called with the count right before the pull request is read
        self.answer = None
        self.lost = self.says_yes_only = False

    def merge_body(self, method: str) -> dict:
        how, commit = ("Do", "head_commit_id") if self.forgejo else ("merge_method", "sha")
        return {how: method, commit: self.sha}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path, repo = request.url.path.removeprefix(self.base), "/repos/ops/app"
        if request.method == "GET":
            if path == f"{repo}/pulls/2":
                self.reads += 1
                if self.before is not None:
                    self.before(self.reads)
                return httpx.Response(200, json=self.now)
            if path == repo:
                return httpx.Response(200, json=self.repo)
            if path.startswith(f"{repo}/branches/"):
                there = path.removeprefix(f"{repo}/branches/") in self.branches
                return httpx.Response(200 if there else 404, json={})
            if path == f"{repo}/issues/41":
                return httpx.Response(200, json={"number": 41, "title": "Login", "body": "",
                                                 "state": "open", "labels": []})  # fmt: skip
            return self.fake.handler(request)
        body = json.loads(request.content)
        self.got.append((request.method, path.removeprefix(repo), body))
        self.waits = request.extensions["timeout"]["read"]
        if self.answer is not None:
            return self.answer
        if path == f"{repo}/pulls":
            return httpx.Response(201, json={"number": 41, "id": 7})
        if path == f"{repo}/issues/41":
            return httpx.Response(200, json={"number": 41, "title": "Login", "body": "",
                                             "labels": [], **body})  # fmt: skip
        if self.now["head"]["sha"] not in body.values():
            return httpx.Response(409, json={})
        if not self.says_yes_only:
            self.now = {**self.now, "state": "closed", "merged": True}
        if self.lost:
            raise httpx.ReadTimeout("no answer", request=request)
        return httpx.Response(200) if self.forgejo else httpx.Response(200, json={"merged": True})


@pytest.fixture(params=["forgejo", "github"])
def pr(request, live, monkeypatch):
    monkeypatch.setattr(ask_forge, "_WROTE", {})
    monkeypatch.setattr(ask_forge, "MERGED_WAIT_S", 0.01)
    if request.param == "forgejo":
        w, ready = Pulls(request.getfixturevalue("forge"), "/api/v1", FORGEJO_SHA), forgejo_ready
    else:
        w, ready = Pulls(request.getfixturevalue("gh"), "", GITHUB_SHA), github_ready
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(w))
    w.inst = ready()
    return w


def ask(live, ai, *steps):
    script = ai(*LOOK, *steps, answer("ok"))
    cid = live.new()
    assert live.ask(cid, "merge it").status_code == 200
    return cid, script


def opens(**kw):
    args = {"action": "open_pull", "item_ref": "repo:ops/app", "title": "Login", "text": "Why."}
    return step({**args, "from_branch": "feature/login", **kw})


# ---- opening ------------------------------------------------------------------------------------


@pytest.mark.parametrize("into", [{}, {"into_branch": "main"}])
def test_hq_opens_a_pull_request_and_undo_closes_it(live, ai, pr, into):
    cid, script = ask(live, ai, opens(**into))
    got = result(script, "p")
    assert got["ran"] == "done" and got["item_ref"] == "issue:ops/app#41", got
    body = {"title": "Login", "body": "Why.", "head": "feature/login", "base": "main"}
    assert pr.got == [("POST", "/pulls", body)]
    (card,) = _cards(live, cid)
    assert card["summary"].startswith("Opened ops/app#41, as “commander” on ")
    assert card["can_undo"] is True
    _undo(live, card["action_id"])
    _first, second = _undone(live, cid)
    assert pr.got[1:] == [("PATCH", "/issues/41", {"state": "closed"})]
    assert second["summary"].startswith("Undone: closed ops/app#41")


def test_the_card_names_both_branches_and_shows_the_text(live, ai, pr):
    asks_first()
    cid, _s = ask(live, ai, opens())
    (card,) = _cards(live, cid)
    assert card["risk"] == "external" and pr.got == []
    assert "“Login” in ops/app, from feature/login into main, as “commander”" in card["text"]
    shown = live.c.get(f"/api/ask/proposals/{card['action_id']}/content").json()
    assert shown == {"kind": "text", "text": "Why."}
    assert tap(live, cid)["state"] == "done"


@pytest.mark.parametrize(
    ("args", "why"),
    [
        ({"from_branch": "nope"}, "no branch “nope”"),
        ({"into_branch": "release"}, "no branch “release”"),
        ({"from_branch": "main"}, "from one branch into another"),
        ({"from_branch": "someone:fix"}, "from_branch is the name"),
        ({"from_branch": "a..b"}, "from_branch is the name"),
        ({"from_branch": None}, "from_branch is the name"),
        ({"into_branch": ["main"]}, "into_branch is the name"),
        ({"item_ref": REF}, "refused"),
        ({"title": ""}, "refused"),
    ],
)
def test_no_other_pull_request_is_staged(live, ai, pr, args, why):
    cid, script = ask(live, ai, opens(**args))
    got = result(script, "p")
    assert got["error"].startswith("refused") and why in got["error"], got
    assert pr.got == [] and cards(cid) == []


@pytest.mark.parametrize("status", [409, 422])
def test_a_second_one_for_a_branch_says_why(live, ai, pr, status):
    pr.answer = httpx.Response(status, json={})
    _cid, script = ask(live, ai, opens())
    got = result(script, "p")
    assert got["ran"] == "failed" and "already a pull request for that branch" in got["outcome"]


# ---- merging ------------------------------------------------------------------------------------


def test_reading_it_says_where_it_goes(live, ai, pr):
    _cid, script = ask(live, ai, READ)
    got = result(script, "read")["untrusted_connector_content"]
    assert (got["head_sha"], got["from"], got["into"], got["draft"]) == (
        pr.sha, "fix", "main", False,
    )  # fmt: skip


def test_hq_merges_the_commit_it_read_and_there_is_no_undo(live, ai, pr):
    cid, script = ask(live, ai, READ, MERGE)
    got = result(script, "p")
    assert got["ran"] == "done", got
    verb = "POST" if pr.forgejo else "PUT"
    assert pr.got == [(verb, "/pulls/2/merge", pr.merge_body("merge"))], "one request, no force"
    assert pr.waits == 60, "a large repository takes its time"
    (card,) = _cards(live, cid)
    assert card["summary"].startswith(f"Merged ops/app#2 into main at commit {pr.sha[:10]}, as ")
    assert "can_undo" not in card and card["forge_url"].endswith("/ops/app/issues/2")


def test_a_merge_is_destructive_and_its_card_says_what_it_does(live, ai, pr):
    assert hq_authority.CLASS_OF[ask_forge.MERGE] == "destructive"
    asks_first()
    cid, _s = ask(live, ai, READ, step({"action": "merge", "item_ref": REF, "method": "squash"}))
    (card,) = _cards(live, cid)
    assert card["risk"] == "destructive" and pr.got == []
    want = f"Merges ops/app#2 into main at commit {pr.sha[:10]}, as one commit, as “commander” on "
    assert card["text"].startswith(want) and "may start a deploy" in card["text"]
    assert tap(live, cid)["state"] == "done"
    assert pr.got[0][2] == pr.merge_body("squash")


def test_the_repository_decides_how_it_can_be_merged(live, ai, pr):
    pr.repo |= (
        {"allow_merge_commits": False, "default_merge_style": "rebase"}
        if pr.forgejo
        else {"allow_merge_commit": False, "allow_squash_merge": False}
    )
    no = call(
        "propose_forge",
        {"connector_index": 0, "action": "merge", "item_ref": REF, "method": "merge"},
        cid="no",
    )
    _cid, script = ask(live, ai, READ, no, MERGE)
    assert "one that repository allows: rebase" in result(script, "no")["error"]
    assert result(script, "p")["ran"] == "done" and pr.got[0][2] == pr.merge_body("rebase")


@pytest.mark.parametrize(
    ("now", "why"),
    [
        ({"merged": True, "state": "closed"}, "merged already"),
        ({"state": "closed"}, "it is closed"),
        ({"draft": True}, "a draft"),
        ({"mergeable": False}, "can't be merged now"),
    ],
)
def test_one_that_cannot_be_merged_is_not_staged(live, ai, pr, now, why):
    pr.now |= now
    cid, script = ask(live, ai, READ, MERGE)
    got = result(script, "p")
    assert got["error"].startswith("refused") and why in got["error"], got
    assert pr.got == [] and cards(cid) == []


def test_unread_it_is_not_staged_and_an_issue_never(live, ai, pr):
    issue = {"connector_index": 0, "action": "merge", "item_ref": "issue:ops/app#1"}
    cid, script = ask(live, ai, MERGE, call("propose_forge", issue, cid="issue"))
    assert "haven't read it as it is now" in result(script, "p")["error"]
    assert "an issue, not a pull request" in result(script, "issue")["error"]
    assert pr.got == [] and cards(cid) == []


def _pushed(pr):
    pr.now = {**pr.now, "head": {"sha": NEWER, "ref": "fix"}}


def test_a_push_after_hq_read_it_is_not_staged(live, ai, pr):
    pr.before = lambda n: n == 2 and _pushed(pr)
    cid, script = ask(live, ai, READ, MERGE)
    assert "haven't read it as it is now" in result(script, "p")["error"]
    assert pr.got == [] and cards(cid) == []


@pytest.mark.parametrize(
    ("meanwhile", "why"),
    [
        ({"head": {"sha": NEWER}}, "newer commits than the ones HQ read"),
        ({"base": {"ref": "production"}}, "it changed since HQ read it"),
        ({"state": "closed"}, "it changed since HQ read it"),
    ],
)
def test_what_changed_under_an_open_card_stops_the_merge(live, ai, pr, meanwhile, why):
    asks_first()
    cid, _s = ask(live, ai, READ, MERGE)
    pr.now = {**pr.now, **meanwhile}
    card = tap(live, cid)
    assert card["state"] == "failed" and why in card["summary"], card
    assert pr.got == [] and pr.now["merged"] is False


def test_a_push_in_the_last_moment_is_refused_by_the_forge(live, ai, pr, monkeypatch):
    """After HQ's last look: the request names the commit it read, so nothing newer goes in."""
    real = connector_http._forge_write

    async def write(*a, **kw):
        _pushed(pr)
        return await real(*a, **kw)

    monkeypatch.setattr(connector_http, "_forge_write", write)
    _cid, script = ask(live, ai, READ, MERGE)
    got = result(script, "p")
    assert got["ran"] == "failed" and "newer commits" in got["outcome"], got
    assert len(pr.got) == 1 and pr.now["merged"] is False


def test_a_target_changed_in_the_last_moment_is_said_and_not_called_done(live, ai, pr, monkeypatch):
    """The known gap (#2998): neither forge lets a merge name its target. It can't be stopped."""
    real = connector_http._forge_write

    async def write(*a, **kw):
        pr.now = {**pr.now, "base": {"ref": "production"}}
        return await real(*a, **kw)

    monkeypatch.setattr(connector_http, "_forge_write", write)
    cid, script = ask(live, ai, READ, MERGE)
    assert result(script, "p")["ran"] == "unconfirmed"
    (card,) = _cards(live, cid)
    assert "went into production, not main" in card["summary"], card
    assert len(pr.got) == 1 and card["can_confirm"] is False


@pytest.mark.parametrize(
    ("status", "why"),
    [(405, "a rule of the branch"), (422, "a rule of the branch"), (403, "may not write there")],
)
def test_a_protected_branch_is_named_as_the_reason(live, ai, pr, status, why):
    pr.answer = httpx.Response(status, json={})
    _cid, script = ask(live, ai, READ, MERGE)
    got = result(script, "p")
    assert got["ran"] == "failed" and why in got["outcome"], got
    assert len(pr.got) == 1, "never a second try, never with force"


def test_a_lost_answer_is_settled_by_looking(live, ai, pr):
    pr.lost = True
    _cid, script = ask(live, ai, READ, MERGE)
    assert result(script, "p")["ran"] == "done" and len(pr.got) == 1


def test_a_lost_answer_that_did_not_merge_is_unconfirmed_and_not_sent_again(live, ai, pr):
    pr.lost = pr.says_yes_only = True
    cid, script = ask(live, ai, READ, MERGE)
    assert result(script, "p")["ran"] == "unconfirmed"
    (card,) = _cards(live, cid)
    assert "may or may not be there" in card["summary"] and card["can_confirm"] is False
    assert len(pr.got) == 1


def test_a_yes_counts_only_once_the_pull_request_reads_merged(live, ai, pr):
    pr.says_yes_only = True
    _cid, script = ask(live, ai, READ, MERGE)
    assert result(script, "p")["ran"] == "unconfirmed" and len(pr.got) == 1


def test_a_forge_that_is_slow_to_show_it_is_asked_again(live, ai, pr):
    pr.says_yes_only = True
    pr.before = lambda n: pr.now.update(merged=True, state="closed") if n == 5 else None
    _cid, script = ask(live, ai, READ, MERGE)  # read, staged, last look, and two after the yes
    assert result(script, "p")["ran"] == "done" and len(pr.got) == 1


def test_a_forge_still_checking_for_conflicts_is_asked_again(live, ai, pr):
    pr.now["mergeable"] = False
    pr.before = lambda n: pr.now.update(mergeable=n > 3)  # read, two looks at staging, then yes
    _cid, script = ask(live, ai, READ, MERGE)
    assert result(script, "p")["ran"] == "done" and len(pr.got) == 1
