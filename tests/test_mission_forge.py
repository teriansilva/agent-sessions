"""Mission checks read through the forge CONNECTOR (#2534).

One resolver (`mission_forge.resolve`) picks the connector whose origin matches the checkout's
remote; probes, procedure choices and the shelf's PR link all use it. Pinned here:

* a probe reads PR, checks and review through the connector — its token, its transport;
* the truth table: read off ⇒ unknown (never legacy), zero / two matches ⇒ unknown with the reason,
  the pick settles two, a bare repository name ⇒ unknown, legacy only when no connector matches;
* the fence: a token change, a disable, a failed re-test or an off→on cycle WHILE a probe reads
  discards the answer, and the next pass asks again;
* every forge-connector mutation path, manifest reconciliation included, advances the forge
  revision — and a non-forge mutation does not;
* paired Forgejo + GitHub origins resolve to different connectors;
* one probe's pages share a 20 s budget (shrunk here) however slow the forge.
"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path

import httpx
import pytest

from agent_sessions import (
    connector_http,
    forge,
    gitpanel,
    mission_forge,
    mission_probes,
    mission_procedures,
    mission_shelf_git,
    missions,
    prefs,
)
from agent_sessions.connectors import manifest, service, store

TOKEN = "fjtok-MISSION-3b9c1e77d04a5f6182"
TOKEN2 = "fjtok-ROTATED-0aa1bb2cc3dd4ee5ff6"
ORIGIN = "https://git.example"
REMOTE = "https://git.example/ops/app.git"
HEAD = "c" * 40


class Forge:
    """A Forgejo answering the user test and one repository ``ops/app`` with an open PR #2 on
    ``topic`` (head `HEAD`), green checks and an official approval at that head."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.token = TOKEN
        self.on_request = None
        self.delay = 0.0
        self.pulls: list[dict] | None = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.on_request is not None:
            hook, self.on_request = self.on_request, None
            hook(request)
        if self.delay:
            time.sleep(self.delay)
        if request.headers.get("authorization") not in (f"token {TOKEN}", f"token {TOKEN2}"):
            return httpx.Response(401, json={"message": "unauthorized"})
        p = request.url.path
        pr = {
            "number": 2,
            "state": "open",
            "merged": False,
            "head": {"ref": "topic", "sha": HEAD, "repo": {"full_name": "ops/app"}},
        }
        routes = {
            "/api/v1/user": {"login": "battlelab-hq"},
            "/api/v1/repos/search": {"ok": True, "data": []},
            "/api/v1/repos/ops/app/pulls": self.pulls if self.pulls is not None else [pr],
            f"/api/v1/repos/ops/app/commits/{HEAD}/status": {"state": "success", "total_count": 1},
            "/api/v1/repos/ops/app/pulls/2/reviews": [
                {
                    "id": 9,
                    "state": "APPROVED",
                    "commit_id": HEAD,
                    "official": True,
                    "user": {"login": "reviewer-bot"},
                }
            ],
        }
        if p in routes:
            return httpx.Response(200, json=routes[p])
        return httpx.Response(404, json={"message": "not found"})


@pytest.fixture
def fake(monkeypatch):
    f = Forge()

    async def fake_resolve(host, port):
        if host not in ("git.example", "git2.example"):
            raise OSError("no such host")
        return ["10.0.0.5"]

    monkeypatch.setattr(connector_http, "_resolve", fake_resolve)
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(f.handler))
    yield f
    forge.set_transport_for_test(None)


@pytest.fixture
def mdb(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_MISSIONS_DB", str(tmp_path / "missions.db"))
    missions.reset_schema_cache_for_test()
    yield
    missions.reset_schema_cache_for_test()


@pytest.fixture
def checkout(monkeypatch):
    """Every mission folder is a checkout of ``ops/app`` on git.example, on ``topic`` at HEAD."""
    remote = {"url": REMOTE}
    monkeypatch.setattr(gitpanel, "remote_url", lambda cwd: remote["url"])
    monkeypatch.setattr(gitpanel, "head_sha", lambda cwd, *a, **k: HEAD)
    monkeypatch.setattr(gitpanel, "git_status", lambda cwd: {"repo": cwd, "branch": "topic"})
    return remote


def _ready(origin: str = ORIGIN, token: str = TOKEN, manifest_id: str = "forgejo") -> dict:
    inst = store.add(manifest_id)
    store.patch(inst["id"], {"origin": origin, "token": token})
    assert asyncio.run(service.run_test(inst["id"]))["status"] == "ok"
    return store.set_capability(inst["id"], True)


def _mission():
    m = missions.create_mission("review the PR", cwd="/repo")
    missions.set_state(m["id"], "draft", "planned")
    missions.set_state(m["id"], "planned", "dispatching")
    missions.set_state(m["id"], "dispatching", "running")
    return m


def _add(mid: str, key: str, probe: str, args: dict | None = None) -> None:
    missions.patch_objectives(
        mid,
        [{"op": "add", "key": key, "title": key, "probe": probe, "probe_args": args, "gate": True}],
    )


def _row(mid: str, key: str) -> dict:
    return next(o for o in missions.objectives(mid) if o["key"] == key)


ARGS = {"repo": "ops/app", "branch": "topic"}


# ---- reading through the connector ---------------------------------------------------------------


def test_a_probe_reads_pr_checks_and_review_through_the_matching_connector(mdb, fake, checkout):
    _ready()
    m = _mission()
    for key, probe in (("pr", "forge_pr"), ("green", "forge_checks"), ("ok", "forge_review")):
        _add(m["id"], key, probe, ARGS)
    fake.requests.clear()
    out = mission_probes.run_for_mission(m["id"])
    assert out == {"probed": 3, "settled": 3, "unknown": 0}, [
        _row(m["id"], k)["observed"] for k in ("pr", "green", "ok")
    ]
    assert {_row(m["id"], k)["state"] for k in ("pr", "green", "ok")} == {"met"}
    # Every request went to the connector's origin with the connector's token, and only read.
    assert fake.requests and all(r.method == "GET" for r in fake.requests)
    assert all(r.headers["authorization"] == f"token {TOKEN}" for r in fake.requests)
    assert all(r.headers["host"] == "git.example" for r in fake.requests)


def test_read_off_is_unknown_and_never_falls_back_to_legacy(mdb, fake, checkout, monkeypatch):
    inst = _ready()
    store.set_capability(inst["id"], False)
    # A legacy connection to the SAME host, enabled: still not used.
    monkeypatch.setattr(
        prefs,
        "get_forge",
        lambda *a, **k: {**prefs._FORGE_DEFAULTS, "enabled": True, "base_url": ORIGIN},
    )
    choice = mission_forge.resolve(REMOTE)
    assert choice.source == "" and "read is off" in choice.reason
    m = _mission()
    _add(m["id"], "pr", "forge_pr", ARGS)
    fake.requests.clear()
    mission_probes.run_for_mission(m["id"])
    row = _row(m["id"], "pr")
    assert row["state"] == "pending" and row["observed"]["stale"] is True
    assert "read is off" in row["observed"]["reason"]
    assert fake.requests == []


def test_a_failed_retest_is_unknown_and_never_falls_back_to_legacy(fake, monkeypatch):
    inst = _ready()
    store.settle_test(inst["id"], inst["generation"], ok=False, code="rejected")
    monkeypatch.setattr(
        prefs,
        "get_forge",
        lambda *a, **k: {**prefs._FORGE_DEFAULTS, "enabled": True, "base_url": ORIGIN},
    )
    choice = mission_forge.resolve(REMOTE)
    assert choice.source == "" and "passing test" in choice.reason


def test_no_matching_connector_is_unknown_with_the_reason():
    assert mission_forge.resolve(REMOTE).reason.startswith("no forge connector for git.example")
    assert mission_forge.resolve("").reason.startswith("no forge connector is set up")


def test_two_matching_connectors_need_the_pick(fake, mdb):
    a, b = _ready(), _ready(token=TOKEN2)
    choice = mission_forge.resolve(REMOTE)
    assert choice.source == "" and "2 connectors reach git.example" in choice.reason
    assert mission_forge.status()["state"] == "ambiguous"
    mission_forge.set_pick(b["id"])
    choice = mission_forge.resolve(REMOTE)
    assert choice.source == "connector" and choice.connector_id == b["id"]
    assert mission_forge.status()["state"] == "ready"
    # A pick that is not readable is unknown — never the other one.
    store.set_capability(b["id"], False)
    assert mission_forge.resolve(REMOTE).source == ""
    assert a["id"] != b["id"]


# ---- the pick stays reachable (Hermes on #2537) --------------------------------------------------

#: What the panel renders for these states. `web/src/routes/fixtures/missionChecksForge.json` is
#: imported by `ForgeSettings.test.tsx`; the tests below prove `status()` produces exactly it, so
#: the panel's picker is tested against the producer's real output, not a hand-written shape.
STATUS_FIXTURE = (
    Path(__file__).resolve().parents[1] / "web/src/routes/fixtures/missionChecksForge.json"
)
ORIGIN2 = "https://git2.example"


def _as_fixture(got: dict, names: dict[str, str]) -> dict:
    """`status()` with its random connector ids replaced by the fixture's stable ones."""
    text = json.dumps(got, sort_keys=True)
    for real, stable in names.items():
        text = text.replace(real, stable)
    return json.loads(text)


def _fixture(name: str) -> dict:
    return json.loads(STATUS_FIXTURE.read_text(encoding="utf-8"))[name]


def test_two_forges_and_no_checkout_need_a_pick_the_panel_can_make(fake, mdb):
    a, b = _ready(), _ready(origin=ORIGIN2, token=TOKEN2)
    # Each host has exactly one connector: a check about a checkout needs no pick at all.
    assert mission_forge.resolve(REMOTE).connector_id == a["id"]
    assert mission_forge.resolve("https://git2.example/ops/app.git").connector_id == b["id"]
    # A check with no checkout has no host to match: unknown, and the status says a pick is needed.
    assert "2 connectors reach your forges" in mission_forge.resolve("").reason
    names = {a["id"]: "c_00000000000a", b["id"]: "c_00000000000b"}
    got = mission_forge.status()
    assert got["state"] == "ready" and got["needs_pick"] is True and got["no_checkout"] == ""
    assert _as_fixture(got, names) == _fixture("two_forges_no_pick")
    # The pick answers it, and leaves the host-matched choice alone.
    mission_forge.set_pick(b["id"])
    assert mission_forge.resolve("").connector_id == b["id"]
    assert mission_forge.resolve(REMOTE).connector_id == a["id"]
    got = mission_forge.status()
    assert got["needs_pick"] is False and got["no_checkout"] == b["id"]


def test_a_saved_pick_on_one_host_can_be_changed(fake, mdb):
    a, b = _ready(), _ready(token=TOKEN2)
    mission_forge.set_pick(b["id"])
    names = {a["id"]: "c_00000000000a", b["id"]: "c_00000000000b"}
    got = mission_forge.status()
    assert got["state"] == "ready" and got["pick"] == b["id"]
    assert _as_fixture(got, names) == _fixture("one_host_picked")
    # The other connector stays choosable: changing the pick moves the reads to it.
    mission_forge.set_pick(a["id"])
    assert mission_forge.resolve(REMOTE).connector_id == a["id"]
    got = mission_forge.status()
    assert [r["id"] for r in got["connectors"] if r["used"]] == [a["id"]]
    assert got["no_checkout"] == a["id"]


def test_a_bare_repository_name_is_unknown(mdb, fake, checkout):
    _ready()
    m = _mission()
    _add(m["id"], "pr", "forge_pr", {"repo": "app", "branch": "topic"})
    mission_probes.run_for_mission(m["id"])
    row = _row(m["id"], "pr")
    assert row["state"] == "pending"
    assert "owner/name" in row["observed"]["reason"]


def test_legacy_is_read_only_when_no_connector_matches_and_says_so(monkeypatch):
    legacy = {**prefs._FORGE_DEFAULTS, "enabled": True, "base_url": "https://legacy.example"}
    monkeypatch.setattr(prefs, "get_forge", lambda *a, **k: legacy)
    assert mission_forge.resolve("https://legacy.example/ops/app.git").source == "legacy"
    assert mission_forge.resolve("").source == "legacy"  # no checkout: any host
    # Another host is not the legacy connection's to answer.
    assert mission_forge.resolve(REMOTE).source == ""
    assert mission_forge.status()["state"] == "legacy"


def test_paired_forgejo_and_github_origins_resolve_to_different_connectors(fake):
    fj = _ready()
    gh = store.add("github")  # fixed origin api.github.com; untested, so not readable
    on_fj = mission_forge.resolve("git@git.example:ops/app.git")
    on_gh = mission_forge.resolve("https://github.com/ops/app.git")
    assert on_fj.connector_id == fj["id"]
    assert on_gh.source == "" and "github.com" in on_gh.reason and "GitHub" in on_gh.reason
    assert gh["origin"] == "https://api.github.com"


@pytest.mark.parametrize(
    "url,host",
    [
        ("https://git.example/ops/app.git", "git.example"),
        ("ssh://git@git.example:2222/ops/app.git", "git.example"),
        ("git@git.example:ops/app.git", "git.example"),
        ("/srv/repos/app.git", ""),
        ("file:///srv/repos/app.git", ""),
        ("", ""),
    ],
)
def test_the_host_comes_from_the_remote_only(url, host):
    assert mission_forge.remote_host(url) == host


# ---- the fence -----------------------------------------------------------------------------------


@pytest.mark.parametrize("change", ["token", "disable", "failed_retest", "off_on"])
def test_a_connector_change_during_the_read_discards_the_answer(mdb, fake, checkout, change):
    inst = _ready()
    m = _mission()
    _add(m["id"], "pr", "forge_pr", ARGS)

    def mutate(_request):
        if change == "token":
            store.patch(inst["id"], {"token": TOKEN2})
        elif change == "disable":
            store.set_capability(inst["id"], False)
        elif change == "failed_retest":
            store.settle_test(inst["id"], inst["generation"], ok=False, code="rejected")
        else:
            store.set_capability(inst["id"], False)
            store.set_capability(inst["id"], True)

    fake.on_request = mutate
    out = mission_probes.run_for_mission(m["id"])
    assert out["settled"] == 0
    row = _row(m["id"], "pr")
    assert row["state"] == "pending" and row["observed"] is None, row["observed"]
    # The next pass asks again, under the connector as it is now.
    if change == "token":
        asyncio.run(service.run_test(inst["id"]))
        store.set_capability(inst["id"], True)
    if change in ("token", "off_on"):
        assert mission_probes.run_for_mission(m["id"])["settled"] == 1
        assert _row(m["id"], "pr")["state"] == "met"


def test_every_forge_connector_mutation_advances_the_revision(mdb, fake, monkeypatch):
    seen = [missions.forge_revision()]

    def moved() -> bool:
        now = missions.forge_revision()
        out = now > seen[-1]
        seen.append(now)
        return out

    inst = store.add("forgejo")
    assert moved(), "add"
    store.patch(inst["id"], {"origin": ORIGIN, "token": TOKEN})
    assert moved(), "change"
    asyncio.run(service.run_test(inst["id"]))
    assert moved(), "test"
    store.set_capability(inst["id"], True)
    assert moved(), "enable"
    store.set_capability(inst["id"], False)
    assert moved(), "disable"
    # A non-forge mutation leaves it alone…
    store.add("telegram")
    assert not moved(), "a telegram connector is not a forge"
    # …unless it reconciles a bumped forge manifest under the same lock.
    real = manifest.bundled()
    bumped = {
        **real,
        "forgejo": real["forgejo"].__class__(**{**real["forgejo"].__dict__, "version": "9"}),
    }
    monkeypatch.setattr(store, "_bundled", lambda: bumped)
    monkeypatch.setattr(manifest, "bundled", lambda: bumped)
    store.add("telegram")
    assert moved(), "manifest reconciliation"
    store.remove(inst["id"])
    assert moved(), "remove"


def test_the_pick_advances_the_revision(mdb, fake):
    a, b = _ready(), _ready(token=TOKEN2)
    before = missions.forge_revision()
    mission_forge.set_pick(a["id"])
    assert missions.forge_revision() > before
    assert b["id"] != a["id"]


# ---- the other consumers ------------------------------------------------------------------------


def test_procedure_choices_and_shelf_links_use_the_same_resolver(fake, monkeypatch):
    inst = _ready()
    client = mission_procedures._forge_client(REMOTE)
    assert isinstance(client, mission_forge.ConnectorForgeClient)
    assert client._bound.instance_id == inst["id"]
    pulls, complete = client.open_pull_heads("ops/app")
    assert complete and [p["number"] for p in pulls] == [2]

    class Repo:
        toplevel = "/repo"

    monkeypatch.setattr(gitpanel, "remote_url", lambda cwd: REMOTE)
    link = mission_shelf_git._pull_request(Repo(), {"branch": "topic", "head": HEAD})
    assert link == {
        "number": 2,
        "state": "open",
        "url": "https://git.example/ops/app/pulls/2",
        "merged": False,
    }
    # No connector for the remote's host: no link, no request.
    monkeypatch.setattr(gitpanel, "remote_url", lambda cwd: "https://elsewhere.example/a/b.git")
    fake.requests.clear()
    assert mission_shelf_git._pull_request(Repo(), {"branch": "topic", "head": HEAD}) is None
    assert fake.requests == []


# ---- the budget ---------------------------------------------------------------------------------


def test_a_slow_forge_stays_inside_the_per_probe_budget(mdb, fake, checkout, monkeypatch):
    """Six full pages of other PRs, each answered slowly: the walk stops at the budget."""
    monkeypatch.setattr(mission_forge, "PROBE_DEADLINE_S", 0.6)
    _ready()
    other = {"number": 1, "state": "open", "head": {"ref": "x", "repo": {"full_name": "ops/app"}}}
    fake.pulls = [other] * forge.ForgeClient.PR_PAGE
    fake.delay = 0.25
    m = _mission()
    for key in ("a", "b", "c"):
        _add(m["id"], key, "forge_pr", ARGS)
    fake.requests.clear()
    started = time.monotonic()
    out = mission_probes.run_for_mission(m["id"])
    elapsed = time.monotonic() - started
    assert out["probed"] == 3 and out["settled"] == 0
    # Per probe: at most deadline / delay requests plus the one in flight; never all six pages.
    assert len(fake.requests) <= 3 * 4, len(fake.requests)
    assert elapsed < 3 * (0.6 + 0.3), elapsed
    for key in ("a", "b", "c"):
        assert "too long" in _row(m["id"], key)["observed"]["reason"]


# ---- Settings → Mission checks: the route -------------------------------------------------------


def _client(cfg):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    return TestClient(create_app(cfg), base_url="https://testserver")


def _login(c, cfg):
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return c.get("/api/config").json()["csrf"]


def test_the_config_says_which_connector_and_the_pick_is_saved(auth_cfg, tmp_home, fake, mdb):
    a, b = _ready(), _ready(token=TOKEN2)
    c = _client(auth_cfg)
    csrf = _login(c, auth_cfg)
    hdr = {"X-CSRF-Token": csrf, "Origin": auth_cfg.origin}
    got = c.get("/api/config").json()["mission_checks_forge"]
    assert got["state"] == "ambiguous" and got["ambiguous_host"] == "git.example"
    assert {r["login"] for r in got["connectors"]} == {"battlelab-hq"}
    # No token, no envelope, nothing secret in the view.
    assert TOKEN not in c.get("/api/config").text and "envelopes" not in str(got)
    # Strict body; only a forge connector can be picked.
    for bad in ({"connector_id": "nope"}, {"connector_id": a["id"], "x": 1}, "c_000000000000"):
        assert c.post("/api/prefs", json={"mission_checks": bad}, headers=hdr).status_code == 422
    tg = store.add("telegram")
    r = c.post("/api/prefs", json={"mission_checks": {"connector_id": tg["id"]}}, headers=hdr)
    assert r.status_code == 422
    r = c.post("/api/prefs", json={"mission_checks": {"connector_id": b["id"]}}, headers=hdr)
    assert r.status_code == 200 and r.json()["mission_checks_forge"]["state"] == "ready"
    assert mission_forge.pick() == b["id"]
    # CSRF still applies.
    r = c.post("/api/prefs", json={"mission_checks": {"connector_id": ""}}, headers={})
    assert r.status_code in (401, 403)


# ---- HQ's mission card ---------------------------------------------------------------------------

FORGE_FLOW = {
    "steps": [{"id": "review", "checklist": [{"key": "ok", "probe": "forge_review"}]}],
}


def test_the_mission_card_warns_when_its_forge_checks_have_no_readable_connector(fake, monkeypatch):
    from agent_sessions import ask_mission

    monkeypatch.setattr(mission_probes, "_project_checkout", lambda pid: "/repo")
    monkeypatch.setattr(gitpanel, "remote_url", lambda cwd: REMOTE)
    warn = ask_mission._forge_display_now("p1", FORGE_FLOW, None)
    assert warn == {
        "forge": {
            "host": "git.example",
            "reason": "no forge connector for git.example: add one in Settings → Connectors",
        }
    }
    # A flow with no forge check says nothing.
    plain = {"steps": [{"id": "a", "checklist": [{"key": "b", "probe": "none"}]}]}
    assert ask_mission._forge_display_now("p1", plain, None) is None
    # Read off: warned, with why.
    inst = _ready()
    assert ask_mission._forge_display_now("p1", FORGE_FLOW, None) is None
    store.set_capability(inst["id"], False)
    assert (
        "read is off" in ask_mission._forge_display_now("p1", FORGE_FLOW, None)["forge"]["reason"]
    )


def test_the_forge_warning_passes_the_store_boundary_and_shows_only_while_pending():
    from agent_sessions import ask_operations, ask_store

    ok = {"forge": {"host": "git.example", "reason": "read is off"}}
    assert ask_store._admit_display(ok, [], fresh=True) == ok
    for bad in (
        {"forge": {"host": "git.example"}},
        {"forge": {"host": "Not A Host!", "reason": "x"}},
        {"forge": {"host": "git.example", "reason": ""}},
        {"forge": ok["forge"], "team": []},
    ):
        with pytest.raises(ValueError):
            ask_store._admit_display(bad, [], fresh=True)
    secret = "s3cret-value-xyz"
    leak = {"forge": {"host": "git.example", "reason": f"token {secret}"}}
    with pytest.raises(ask_store.Withheld):
        ask_store._admit_display(leak, [secret], fresh=True)
    assert ask_store._admit_display(leak, [secret], fresh=False) is None
    row = {"state": "pending", "op": "mission.create", "display": ok}
    assert ask_operations.view(row)["forge_warning"] == ok["forge"]
    assert "forge_warning" not in ask_operations.view({**row, "state": "done"})


# ---- the token's callers ------------------------------------------------------------------------


def test_token_for_is_still_called_only_by_the_connector_transports():
    """The ratchet (#2534 risk row): mission checks read through `connector_http._request`, never
    by fetching a token themselves. The transports are the set: HTTP, SMTP (#1836) and IMAP
    (#2869)."""
    import ast
    from pathlib import Path

    import agent_sessions

    root = Path(agent_sessions.__file__).parent
    callers = set()
    for path in root.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                fn = node.func
                name = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", "")
                if name == "token_for":
                    callers.add(path.relative_to(root).as_posix())
    assert callers == {"connector_http.py", "connector_imap.py", "connector_smtp.py"}, callers
