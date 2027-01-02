# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ writes to a REAL Forgejo (#2998): what the fake in `test_hq_forge.py` assumes about its
answers, checked against a disposable server made for the run (`scripts/connectors-real-servers`,
CI only). What stands there afterwards is read by a client of the test's own."""

from __future__ import annotations

import asyncio
import hashlib
import time
from urllib.parse import urlsplit

import httpx
import pytest

from agent_sessions import ask_forge, connector_http
from agent_sessions.connectors import store
from drive_harness import result
from test_ask_operations import ai, answer, call, live  # noqa: F401
from test_connectors_real_servers import BASE, SERVERS, servers  # noqa: F401
from test_hq_mail_limit import default_mode  # noqa: F401
from test_hq_undo import _cards, _undo

pytestmark = pytest.mark.skipif(
    not SERVERS, reason="needs scripts/connectors-real-servers (CI only)"
)
TEXT = "Zwei Zeilen – mit Umlaut: ä\n\n- [ ] and a box, `code` & <b>no markup</b>"


class Forge:
    """One account's forge, as the server itself has it, with one repository of this test's own."""

    def __init__(self, s: dict, name: str):
        self.s = s
        self.http = httpx.Client(
            base_url=f"{s['origin']}/api/v1",
            headers={"Authorization": f"token {s['own']}"},
            timeout=40,
            trust_env=False,
        )
        self.repo = f"jordan/{self._made(name)}"
        self.do("POST", f"/repos/{self.repo}/issues", 201, json={"title": "Flaky", "body": "x"})
        # Forgejo indexes a new issue for search in the background; HQ can only name one it found.
        for _ in range(60):
            found = self.do("GET", "/repos/issues/search?q=Flaky&type=issues&state=all", 200)
            if any(i["repository"]["full_name"] == self.repo for i in found):
                return
            time.sleep(0.5)
        raise AssertionError(f"the server's search never found the issue in {self.repo}")

    def _made(self, name: str) -> str:
        """A new repository's name. The server's first one can hang for a minute on the
        busy CI host, so one that doesn't answer is left behind for another of a new name."""
        for n in (name, f"{name}-2", f"{name}-3"):
            try:
                self.do("POST", "/user/repos", 201, json={"name": n, "auto_init": True})
                return n
            except httpx.TimeoutException:
                continue
        raise AssertionError("the server made no repository in three tries")

    def do(self, method: str, path: str, want: int, **kw):
        r = self.http.request(method, path, **kw)
        assert r.status_code == want, (method, path, r.status_code, r.text[:300])
        return r.json()

    def issues(self) -> list[dict]:
        return self.do("GET", f"/repos/{self.repo}/issues?state=all", 200)

    def comments(self, n: int) -> list[dict]:
        return self.do("GET", f"/repos/{self.repo}/issues/{n}/comments", 200)


@pytest.fixture
def real(servers, request) -> Forge:
    name = "t-" + hashlib.sha256(request.node.name.encode()).hexdigest()[:8]
    return Forge(servers["forge"], name)


def connect(live, real: Forge, token: str) -> None:
    """What the Commander does in Settings, over the same routes."""
    r = live.c.post(BASE, json={"manifest_id": "forgejo"}, headers=live.hdr)
    assert r.status_code == 201, r.text
    url = f"{BASE}/{r.json()['id']}"
    r = live.c.patch(
        url, json={"origin": real.s["origin"], "token": real.s[token]}, headers=live.hdr
    )
    assert r.status_code == 200, r.text
    r = live.c.post(f"{url}/test", json={}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["status"] == "ok", r.text
    r = live.c.post(f"{url}/capabilities", json={"read": True}, headers=live.hdr)
    assert r.status_code == 200, r.text


def ask(live, ai, real: Forge, *steps):
    at = {"connector_index": 0, "query": real.repo.partition("/")[2]}
    script = ai(
        call("list_connectors", {}, cid="l"),
        call("connector_search", {**at, "kind": "repos"}, cid="r"),
        call("connector_search", {**at, "kind": "issues", "query": "Flaky"}, cid="i"),
        *(call("propose_forge", {"connector_index": 0, **a}, cid=c) for c, a in steps),
        answer("ok"),
    )
    assert live.ask(live.new(), "write it on the forge").status_code == 200
    return script


def test_an_issue_and_comments_stand_there_exactly_once(live, ai, real):
    connect(live, real, "write")
    script = ask(
        live, ai, real,
        ("a", {"action": "open_issue", "item_ref": f"repo:{real.repo}", "title": "Uhr “ü”",
               "text": TEXT}),
        ("b", {"action": "comment", "item_ref": f"issue:{real.repo}#2", "text": TEXT}),
        ("c", {"action": "comment", "item_ref": f"issue:{real.repo}#1", "text": "On it."}),
    )  # fmt: skip
    for c in "abc":
        assert result(script, c).get("ran") == "done", result(script, c)
    opened = [i for i in real.issues() if i["number"] == 2]
    assert [(i["title"], i["body"], i["user"]["login"]) for i in opened] == [
        ("Uhr “ü”", TEXT, "jordan")
    ]
    assert len(real.issues()) == 2
    assert [c["body"] for c in real.comments(2)] == [TEXT]
    assert [c["body"] for c in real.comments(1)] == ["On it."]
    # The server calls itself localhost:3000 behind the published port: the same page there.
    for c, page in (("a", opened[0]["html_url"]), ("b", real.comments(2)[0]["html_url"])):
        ours, theirs = urlsplit(result(script, c)["url"]), urlsplit(page)
        assert (ours.path, ours.fragment) == (theirs.path, theirs.fragment)
        assert real.http.get(result(script, c)["url"], follow_redirects=True).status_code == 200


def test_a_token_that_only_reads_is_named_as_the_reason(live, ai, real):
    connect(live, real, "read")
    step = {"action": "comment", "item_ref": f"issue:{real.repo}#1", "text": "x"}
    got = result(ask(live, ai, real, ("a", step)), "a")
    assert got.get("ran") == "failed" and "the token may not write there" in got["outcome"], got
    assert real.comments(1) == []


def test_an_archived_repository_is_named_as_the_reason(live, ai, real):
    connect(live, real, "write")
    real.do("PATCH", f"/repos/{real.repo}", 200, json={"archived": True})
    step = {"action": "comment", "item_ref": f"issue:{real.repo}#1", "text": "x"}
    got = result(ask(live, ai, real, ("a", step)), "a")
    assert got.get("ran") == "failed" and "archived or locked" in got["outcome"], got
    assert real.comments(1) == []


def test_changes_stand_there_and_undo_puts_them_back(live, ai, real):
    """Title, text, labels and state of one issue, and Undo of each, newest first."""
    connect(live, real, "write")
    for name in ("bug", "prio/high", "prio/low"):
        made = {"name": name, "color": "#d73a4a", "exclusive": "/" in name}
        real.do("POST", f"/repos/{real.repo}/labels", 201, json=made)
    one, page = f"/repos/{real.repo}/issues/1", f"/repos/{real.repo}/issues/1/labels"
    real.do("PATCH", one, 201, json={"body": "One.\r\n\r\n- [ ] two  \r\n"})
    real.do("PUT", page, 200, json={"labels": ["bug", "prio/low"]})
    ref = {"item_ref": f"issue:{real.repo}#1"}

    def now() -> dict:
        i = real.do("GET", one, 200)
        return {**{k: i[k] for k in ("title", "state")}, "body": i["body"].replace("\r\n", "\n"),
                "labels": sorted(x["name"] for x in i["labels"])}  # fmt: skip

    was = now()
    script = ask(
        live, ai, real,
        ("a", {"action": "edit", **ref, "title": "Uhr “ü”", "old_text": "[ ] two",
               "new_text": "[x] two\n\n" + TEXT}),
        ("b", {"action": "set_labels", **ref, "add_labels": ["prio/high"],
               "remove_labels": ["bug"]}),
        ("c", {"action": "close", **ref}),
    )  # fmt: skip
    for c in "abc":
        assert result(script, c).get("ran") == "done", result(script, c)
    after = now()
    assert after["title"] == "Uhr “ü”" and "[x] two\n\n" + TEXT in after["body"]
    assert after["labels"] == ["prio/high"] and after["state"] == "closed"

    cid = live.c.get("/api/ask/conversations").json()["conversations"][0]["id"]
    for card in reversed(_cards(live, cid)):
        assert card["can_undo"] is True, card
        assert _undo(live, card["action_id"]).status_code == 202
        end = time.monotonic() + 60
        while not next(c for c in _cards(live, cid) if c["action_id"] == card["action_id"]).get(
            "undone"
        ):
            assert time.monotonic() < end, _cards(live, cid)[-1]
            time.sleep(0.2)
    assert now() == was


def pushed(real: Forge, branch: str, name: str, *, new: bool) -> str:
    """A commit that adds a file on ``branch``, made from main when ``new``: its sha."""
    at = {"branch": "main", "new_branch": branch} if new else {"branch": branch}
    made = {**at, "content": "aGkK", "message": f"add {name}"}
    got = real.do("POST", f"/repos/{real.repo}/contents/{name}", 201, json=made)
    return got["commit"]["sha"]


def found(real: Forge, title: str) -> None:
    for _ in range(60):
        rows = real.do("GET", f"/repos/issues/search?q={title}&type=pulls&state=open", 200)
        if any(i["repository"]["full_name"] == real.repo for i in rows):
            return
        time.sleep(0.5)
    raise AssertionError("the server's search never found the pull request")


def mergeable(real: Forge, n: int) -> dict:
    """The server checks a new pull request for conflicts in the background."""
    for _ in range(60):
        pr = real.do("GET", f"/repos/{real.repo}/pulls/{n}", 200)
        if pr["mergeable"]:
            return pr
        time.sleep(0.5)
    raise AssertionError(pr)


def merges(live, ai, real: Forge, n: int, title: str, **kw):
    ref = {"connector_index": 0, "item_ref": f"issue:{real.repo}#{n}"}
    script = ai(
        call("list_connectors", {}, cid="l"),
        call("connector_search", {"connector_index": 0, "kind": "pulls", "query": title}, cid="s"),
        call("connector_read", ref, cid="read"),
        call("propose_forge", {**ref, "action": "merge", **kw}, cid="m"),
        answer("ok"),
    )
    assert live.ask(live.new(), "merge it").status_code == 200
    return result(script, "m")


def test_a_pull_request_is_opened_and_merged_at_the_commit_hq_read(live, ai, real):
    connect(live, real, "write")
    head = pushed(real, "fix/clock", "clock.txt", new=True)
    opened = {"action": "open_pull", "item_ref": f"repo:{real.repo}", "title": "Clockwork",
              "text": TEXT, "from_branch": "fix/clock"}  # fmt: skip
    script = ask(live, ai, real, ("a", opened), ("b", opened))
    assert result(script, "a").get("ran") == "done", result(script, "a")
    again = result(script, "b")
    assert again.get("ran") == "failed" and "already a pull request" in again["outcome"], again
    pr = mergeable(real, 2)
    assert (pr["title"], pr["body"], pr["head"]["sha"], pr["base"]["ref"]) == (
        "Clockwork", TEXT, head, "main",
    )  # fmt: skip
    found(real, "Clockwork")

    # A merge of a commit that isn't the newest any more: the server itself refuses it.
    newer = pushed(real, "fix/clock", "more.txt", new=False)
    for _ in range(60):
        if mergeable(real, 2)["head"]["sha"] == newer:
            break
        time.sleep(0.5)
    inst = store.read()["instances"][0]
    bound = ask_forge._bound(inst["id"], ask_forge._connection(inst))
    o, _, r = real.repo.partition("/")
    old = {"Do": "merge", "head_commit_id": head}
    sent = connector_http._forge_write(
        bound, "merge_forgejo", {"o": o, "r": r, "n": "2"}, old, lambda _f: None
    )
    got = asyncio.run(sent)
    assert (got["outcome"], got["status"]) == ("failed", 409), got
    assert real.do("GET", f"/repos/{real.repo}/pulls/2", 200)["merged"] is False

    done = merges(live, ai, real, 2, "Clockwork", method="squash")
    assert done.get("ran") == "done", done
    after = real.do("GET", f"/repos/{real.repo}/pulls/2", 200)
    assert after["merged"] is True and after["head"]["sha"] == newer
    names = {f["name"] for f in real.do("GET", f"/repos/{real.repo}/contents?ref=main", 200)}
    assert {"clock.txt", "more.txt"} <= names


def test_a_protected_branch_is_not_merged_into(live, ai, real):
    connect(live, real, "write")
    pushed(real, "fix/clock", "clock.txt", new=True)
    rule = {"rule_name": "main", "required_approvals": 1}
    real.do("POST", f"/repos/{real.repo}/branch_protections", 201, json=rule)
    made = {"title": "Clockwork", "head": "fix/clock", "base": "main"}
    real.do("POST", f"/repos/{real.repo}/pulls", 201, json=made)
    mergeable(real, 2)
    found(real, "Clockwork")
    got = merges(live, ai, real, 2, "Clockwork")
    assert got.get("ran") == "failed" and "a rule of the branch" in got["outcome"], got
    assert real.do("GET", f"/repos/{real.repo}/pulls/2", 200)["merged"] is False
