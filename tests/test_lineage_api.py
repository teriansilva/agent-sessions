"""Session lineage over the API (#2325): main sessions only, lazy children and attention routes,
the scope boundary, archive-with-subagents, and the main-only consumers (Pulse, AI review)."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from agent_sessions import lineage, metadata
from agent_sessions.main import create_app

K1, K2, K3, K5 = (f"claude:{c * 8}-{c * 4}-{c * 4}-{c * 4}-{c * 12}" for c in "1235")
REPO_A = "/home/user/claude/repo/a"


def _client(cfg):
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


@pytest.fixture
def c(auth_cfg, fake_jsonl):
    client = _client(auth_cfg)
    client.csrf = _login(client, auth_cfg)
    client.hdr = {"X-CSRF-Token": client.csrf, "Origin": auth_cfg.origin}
    return client


def _ids(page):
    return [s["id"] for s in page["sessions"]]


def _needs_you(key):
    metadata.patch(key, intervention_required=True, intervention_reason="approve a command")


def test_list_returns_main_sessions_with_lineage_fields(c):
    lineage.link(K2, K1, "launch")
    page = c.get("/api/sessions?limit=50").json()
    assert K2 not in _ids(page)
    assert page["total"] == 3
    main = next(s for s in page["sessions"] if s["id"] == K1)
    assert main["child_count"] == 1 and main["descendant_count"] == 1
    assert main["rollup"] == "idle" and main["attention_count"] == 0
    # No filter → the page shape is unchanged.
    assert "attention_outside" not in page


def test_search_never_matches_a_child_and_the_attention_strip_counts_it(c):
    lineage.link(K2, K1, "launch")
    _needs_you(K2)
    hit = c.get("/api/sessions?q=second").json()  # 2222's own first message
    assert hit["total"] == 0
    assert hit["attention_outside"]["count"] == 1
    assert [m["id"] for m in hit["attention_outside"]["mains"]] == [K1]
    # The main session matching the search carries its child's attention.
    main = c.get("/api/sessions?q=first+message").json()
    assert _ids(main) == [K1] and main["sessions"][0]["attention"] == [K2]
    assert main["attention_outside"]["count"] == 0


def test_a_search_survives_a_session_listed_twice(c, monkeypatch):
    """The 500 behind "failed to load sessions" on any search: a provider listing one session twice
    left the duplicate row without `attention_count`, which only the filtered path reads."""
    from agent_sessions import engines

    real = engines.scan_all_cached

    def doubled():
        rows = list(real())
        return rows + [r for r in rows if engines.session_key(r) == K3]

    monkeypatch.setattr(engines, "scan_all_cached", doubled)
    r = c.get("/api/sessions?q=first+message")
    assert r.status_code == 200
    assert _ids(r.json()) == [K1]


def test_a_tag_filter_that_hides_a_main_shows_its_childs_attention_outside(c):
    """#2338 review: a tag filter is a filter like any other — a main session it hides takes its
    subagent's attention into the strip, never silently off the page."""
    lineage.link(K2, K1, "launch")
    _needs_you(K2)
    metadata.patch(K1, tag="bug")
    # Tag-only mismatch: the main is hidden, and the strip names it.
    miss = c.get("/api/sessions?tag=release").json()
    assert K1 not in _ids(miss)
    assert miss["attention_outside"]["count"] == 1
    assert [m["id"] for m in miss["attention_outside"]["mains"]] == [K1]
    # Matching tag: the main is listed and carries its child's attention; nothing is outside.
    hit = c.get("/api/sessions?tag=BUG").json()
    assert _ids(hit) == [K1] and hit["sessions"][0]["attention"] == [K2]
    assert hit["attention_outside"]["count"] == 0
    # A blank tag is no filter: the unfiltered page shape, with no strip.
    assert "attention_outside" not in c.get("/api/sessions", params={"tag": "  "}).json()


def test_facets_and_engine_filter_count_main_sessions_only(c):
    lineage.link(K2, K1, "launch")
    page = c.get("/api/sessions?engine=claude&limit=50").json()
    assert page["total"] == 3
    # Every fixture session is an unadopted folder → the synthetic Default project's facet count.
    counts = {p["id"]: p.get("count") for p in page["facets"]["projects"]}
    assert sum(v for v in counts.values() if isinstance(v, int)) == 3


def test_attention_outside_names_every_filtered_out_main(c, fake_jsonl):
    """#2325 review: the strip's count is uncapped, and so is the set of main sessions it names —
    51 filtered-out mains, each with one subagent that needs the operator, are all named."""
    proj = fake_jsonl / ".claude" / "projects" / "-home-user-claude-repo-a"
    for i in range(51):
        main = f"bbbbbbbb-0000-0000-0000-{i:012d}"
        kid = f"cccccccc-0000-0000-0000-{i:012d}"
        (proj / f"{main}.jsonl").write_text('{"type":"user","message":{"content":"zz main"}}\n')
        (proj / f"{kid}.jsonl").write_text('{"type":"user","message":{"content":"zz kid"}}\n')
        lineage.link(f"claude:{kid}", f"claude:{main}", "launch")
        _needs_you(f"claude:{kid}")
    page = c.get("/api/sessions?q=first+message").json()  # matches only 1111
    assert page["attention_outside"]["count"] == 51
    assert len(page["attention_outside"]["mains"]) == 51


def test_children_route_is_lazy_paged_and_ordered(c):
    lineage.link(K2, K1, "launch", now=2)
    lineage.link(K5, K1, "launch", now=1)
    page = c.get(f"/api/sessions/{K1}/children?limit=1").json()
    assert page["total"] == 2 and _ids(page) == [K5] and page["next_offset"] == 1
    rest = c.get(f"/api/sessions/{K1}/children?limit=1&offset=1").json()
    assert _ids(rest) == [K2] and rest["next_offset"] is None
    assert c.get(f"/api/sessions/{K3}/children").json()["total"] == 0
    assert c.get("/api/sessions/claude:nope/children").status_code == 404


def test_attention_route_lists_every_attention_descendant_with_its_path(c):
    lineage.link(K2, K1, "launch")
    lineage.link(K5, K2, "launch")  # grandchild
    _needs_you(K5)
    page = c.get(f"/api/sessions/{K1}/attention").json()
    assert page["total"] == 1
    assert page["sessions"][0]["id"] == K5
    assert [p["id"] for p in page["sessions"][0]["path"]] == [K1, K2]


def test_more_than_ten_attention_descendants_page_through_the_route(c, fake_jsonl):
    proj = fake_jsonl / ".claude" / "projects" / "-home-user-claude-repo-a"
    kids = []
    for i in range(12):
        native = f"aaaaaaaa-0000-0000-0000-{i:012d}"
        (proj / f"{native}.jsonl").write_text('{"type":"user","message":{"content":"kid"}}\n')
        key = f"claude:{native}"
        kids.append(key)
        lineage.link(key, K1, "launch", now=float(i))
        _needs_you(key)
    main = next(s for s in c.get("/api/sessions?limit=50").json()["sessions"] if s["id"] == K1)
    assert main["attention_count"] == 12 and len(main["attention"]) == 10
    seen = []
    offset = 0
    while offset is not None:
        page = c.get(f"/api/sessions/{K1}/attention?limit=5&offset={offset}").json()
        assert page["total"] == 12
        seen += _ids(page)
        offset = page["next_offset"]
    assert seen == kids
    # 12 kids + 1 grandchild-free main: the children route pages the same way.
    assert c.get(f"/api/sessions/{K1}/children?limit=50").json()["total"] == 12


def test_an_out_of_scope_descendant_leaks_nothing(c, monkeypatch):
    import agent_sessions.routes.sessions as sessions_mod

    monkeypatch.setattr(sessions_mod.project_dirs, "effective_roots", lambda: ["/home/user/claude"])
    lineage.link(K3, K1, "launch")  # 3333 lives under /tmp/other: outside the root
    _needs_you(K3)
    page = c.get("/api/sessions?limit=50").json()
    assert K3 not in _ids(page)
    main = next(s for s in page["sessions"] if s["id"] == K1)
    assert main["child_count"] == 0 and main["descendant_count"] == 0
    assert main["rollup"] is None and main["attention_count"] == 0 and main["attention"] == []
    assert c.get(f"/api/sessions/{K1}/children").json()["total"] == 0
    assert c.get(f"/api/sessions/{K1}/attention").json()["total"] == 0
    assert c.get(f"/api/sessions/{K3}/children").status_code == 404


def test_lookup_names_the_parent_only_inside_the_boundary(c, monkeypatch):
    lineage.link(K2, K1, "launch")
    row = c.get(f"/api/sessions/{K2}").json()
    assert row["parent_key"] == K1 and row["lineage_source"] == "launch"
    main = c.get(f"/api/sessions/{K1}").json()
    assert main["child_count"] == 1 and "parent_key" not in main
    import agent_sessions.routes.sessions as sessions_mod

    monkeypatch.setattr(sessions_mod.project_dirs, "effective_roots", lambda: ["/tmp/other"])
    lineage.link(K3, K1, "launch")
    row3 = c.get(f"/api/sessions/{K3}").json()
    assert "parent_key" not in row3


def test_project_count_matches_the_main_session_list(c):
    a = c.post("/api/projects", json={"name": "Repo A", "folders": [REPO_A]}, headers=c.hdr).json()
    lineage.link(K2, K1, "launch")
    projs = {p["id"]: p for p in c.get("/api/projects").json()["projects"]}
    total = c.get(f"/api/sessions?project={a['id']}&limit=200").json()["total"]
    assert projs[a["id"]]["session_count"] == total == 1


def test_an_archived_parent_makes_its_child_an_orphan_main_session(c):
    lineage.link(K2, K1, "launch")
    assert c.post(f"/api/sessions/{K1}/archive", headers=c.hdr).status_code == 200
    page = c.get("/api/sessions?limit=50").json()
    orphan = next(s for s in page["sessions"] if s["id"] == K2)
    assert orphan["orphan"] is True and "parent_key" not in orphan


# --- archive with subagents --------------------------------------------------------------------


def test_archive_with_subagents_archives_each_and_reports_per_key(c):
    lineage.link(K2, K1, "launch")
    r = c.post(
        f"/api/sessions/{K1}/archive-with-subagents",
        json={"subagents": [K2, K5]},
        headers=c.hdr,
    )
    assert r.status_code == 200
    results = {x["id"]: x for x in r.json()["results"]}
    assert results[K1]["result"] == "archived"
    assert results[K2]["result"] == "archived"
    # K5 was never a subagent of K1: re-validated, skipped, untouched.
    assert results[K5] == {"id": K5, "result": "skipped", "reason": "no longer a subagent"}
    live = _ids(c.get("/api/sessions?limit=50").json())
    assert K1 not in live and K2 not in live and K5 in live


def test_archive_with_subagents_stops_when_the_main_session_is_refused(c, monkeypatch):
    import agent_sessions.routes.sessions as sessions_mod

    lineage.link(K2, K1, "launch")
    real = sessions_mod._reserve_or_refuse

    def refuse(key):
        if key == K1:
            raise HTTPException(status_code=409, detail="a mission holds this session")
        return real(key)

    monkeypatch.setattr(sessions_mod, "_reserve_or_refuse", refuse)
    r = c.post(
        f"/api/sessions/{K1}/archive-with-subagents", json={"subagents": [K2]}, headers=c.hdr
    )
    out = r.json()["results"]
    assert out[0] == {"id": K1, "result": "skipped", "reason": "a mission holds this session"}
    assert out[1]["result"] == "skipped"
    m2 = metadata.load().get(K2)
    assert m2 is None or m2.archived is not True  # K2 untouched


def test_archive_with_subagents_reports_a_child_failure_without_retrying(c, monkeypatch):
    import agent_sessions.routes.sessions as sessions_mod

    lineage.link(K2, K1, "launch")
    calls = []
    real = sessions_mod._archive_reserved

    async def flaky(prov, native, key):
        calls.append(key)
        if key == K2:
            raise HTTPException(status_code=503, detail="teardown failed")
        return await real(prov, native, key)

    monkeypatch.setattr(sessions_mod, "_archive_reserved", flaky)
    r = c.post(
        f"/api/sessions/{K1}/archive-with-subagents", json={"subagents": [K2]}, headers=c.hdr
    )
    results = r.json()["results"]
    assert [x["result"] for x in results] == ["archived", "failed"]
    assert results[1]["reason"] == "teardown failed"
    assert calls.count(K2) == 1


@pytest.mark.parametrize(
    "body",
    [{}, {"subagents": "x"}, {"subagents": [1]}, {"subagents": [K2, K2]}, {"subagents": [K1]}],
)
def test_archive_with_subagents_validates_its_body(c, body):
    r = c.post(f"/api/sessions/{K1}/archive-with-subagents", json=body, headers=c.hdr)
    assert r.status_code == 422


def test_archive_with_subagents_needs_csrf(c):
    r = c.post(f"/api/sessions/{K1}/archive-with-subagents", json={"subagents": []})
    assert r.status_code in (401, 403)


# --- main-only consumers -----------------------------------------------------------------------


def test_pulse_main_only_drops_children_and_needs_you_keeps_them(fake_jsonl):
    from agent_sessions import pulse, pulse_chat

    lineage.link(K2, K1, "launch")
    all_ids = {c["id"] for c in pulse.build_cards(window_days=None)}
    main_ids = {c["id"] for c in pulse.build_cards(window_days=None, main_only=True)}
    assert K2 in all_ids and K2 not in main_ids and K1 in main_ids
    assert K2 not in {c["id"] for c in pulse_chat.build_catalog()}


def test_ai_review_sweep_skips_children(fake_jsonl, monkeypatch):
    from agent_sessions import ai_review_loop

    monkeypatch.setattr(ai_review_loop, "_api_sessions", lambda: [])
    lineage.link(K2, K1, "launch")
    ranked, live, _, _ = ai_review_loop._rank([K1, K2, K3])
    keys = [k for k, _m in ranked]
    assert K2 not in keys and K1 in keys and K3 in keys
    assert K2 in live  # still known to the sweep, just not reviewed by it


def test_attribution_loop_is_registered_in_the_lifespan():
    src = Path(__file__).resolve().parents[1] / "src" / "agent_sessions" / "main.py"
    text = src.read_text()
    assert "lineage_attribution.run()" in text and "lineage_task," in text


# --- the operator's own links (Nest under… / Make main session) ---------------------------------

K4 = "claude:44444444-4444-4444-4444-444444444444"  # archived in the fixture


def test_nest_under_writes_an_operator_link_that_outranks_the_others(c):
    lineage.link(K2, K5, "launch")
    r = c.post(f"/api/sessions/{K2}/parent", json={"parent": K1}, headers=c.hdr)
    assert r.status_code == 200 and r.json() == {"id": K2, "parent_key": K1}
    held = lineage.read_checked()["links"][K2]
    assert held["parent"] == K1 and held["source"] == "operator"
    page = c.get("/api/sessions?limit=50").json()
    assert K2 not in _ids(page)
    assert next(s for s in page["sessions"] if s["id"] == K1)["child_count"] == 1
    # A lower source never replaces it.
    assert lineage.link(K2, K5, "launch") is False


def test_make_main_drops_the_link_and_no_sweep_links_it_again(c):
    lineage.link(K2, K1, "process")
    r = c.post(f"/api/sessions/{K2}/parent", json={"parent": None}, headers=c.hdr)
    assert r.status_code == 200 and r.json() == {"id": K2, "parent_key": None}
    doc = lineage.read_checked()
    assert K2 not in doc["links"]
    assert doc["attribution"][K2]["state"] == "none"
    # Settled: neither a retry nor an engine that gains a pid hook reopens it.
    assert lineage.attribution_due([K2], now=10**12, reopen=lambda k: True) == []
    assert K2 in _ids(c.get("/api/sessions?limit=50").json())


def test_make_main_of_a_main_session_is_a_no_op_success(c):
    r = c.post(f"/api/sessions/{K1}/parent", json={"parent": None}, headers=c.hdr)
    assert r.status_code == 200
    assert K1 not in lineage.read_checked()["links"]


def test_nest_under_refuses_a_cycle_and_changes_nothing(c):
    lineage.link(K2, K1, "launch")
    r = c.post(f"/api/sessions/{K1}/parent", json={"parent": K2}, headers=c.hdr)
    assert r.status_code == 422
    assert K1 not in lineage.read_checked()["links"]


@pytest.mark.parametrize(
    "body",
    [{}, {"parent": 1}, {"parent": ""}, {"parent": K1}, {"parent": "claude:not-a-uuid"}],
)
def test_nest_under_validates_its_body(c, body):
    r = c.post(f"/api/sessions/{K1}/parent", json=body, headers=c.hdr)
    assert r.status_code == 422
    assert lineage.read_checked()["links"] == {}


def test_nest_under_never_names_a_session_the_list_does_not_show(c, monkeypatch):
    # Archived: not in the active list, as either end.
    assert (
        c.post(f"/api/sessions/{K2}/parent", json={"parent": K4}, headers=c.hdr).status_code == 422
    )
    assert (
        c.post(f"/api/sessions/{K4}/parent", json={"parent": K1}, headers=c.hdr).status_code == 404
    )
    import agent_sessions.routes.sessions as sessions_mod

    # Out of scope (outside the roots): the same answers.
    monkeypatch.setattr(sessions_mod.project_dirs, "effective_roots", lambda: ["/home/user/claude"])
    assert (
        c.post(f"/api/sessions/{K2}/parent", json={"parent": K3}, headers=c.hdr).status_code == 422
    )
    assert (
        c.post(f"/api/sessions/{K3}/parent", json={"parent": K1}, headers=c.hdr).status_code == 404
    )
    assert lineage.read_checked()["links"] == {}


def test_nest_under_answers_503_when_the_store_is_unreadable(c, tmp_home):
    import os

    path = os.environ["AGENT_SESSIONS_LINEAGE"]
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text("{not json")
    r = c.post(f"/api/sessions/{K2}/parent", json={"parent": K1}, headers=c.hdr)
    assert r.status_code == 503
    assert Path(path).read_text() == "{not json"


def test_nest_under_needs_csrf(c):
    r = c.post(f"/api/sessions/{K2}/parent", json={"parent": K1})
    assert r.status_code in (401, 403)
    assert lineage.read_checked()["links"] == {}


def test_make_main_during_a_sweep_survives_that_sweeps_commit(c, monkeypatch):
    """The sweep selects its due keys, then probes engines, then commits. The operator's
    "Make main session" landing in between must stand: the commit re-checks it in its own write."""
    from agent_sessions import engines, lineage_attribution

    native2 = K2.split(":", 1)[1]

    def probe(natives):
        # The sweep has selected K2 and is reading its process: the operator acts now.
        assert c.post(f"/api/sessions/{K2}/parent", json={"parent": None}, headers=c.hdr).json()
        return {n: [4242] for n in natives if n == native2}

    # The roster binds hooks when it is built: patch the live provider, not the class.
    monkeypatch.setattr(engines.get_any("claude"), "session_pids", probe)
    monkeypatch.setattr(lineage_attribution, "evaluate", lambda key, *a: ("linked", K1))
    lineage_attribution.sweep()
    doc = lineage.read_checked()
    assert K2 not in doc["links"]
    assert doc["attribution"][K2]["state"] == "none"
    # And after a reload of the list it is still a main session.
    assert K2 in _ids(c.get("/api/sessions?limit=50").json())


def test_make_main_during_a_sweep_survives_engine_evidence_too(c, monkeypatch):
    from agent_sessions import engines, lineage_attribution

    def native_parent(native_id):
        if f"claude:{native_id}" == K2:
            c.post(f"/api/sessions/{K2}/parent", json={"parent": None}, headers=c.hdr)
            return K1
        return None

    prov = engines.get_any("claude")
    monkeypatch.setattr(prov, "lineage", native_parent, raising=False)
    monkeypatch.setattr(prov, "session_pids", lambda natives: {})
    lineage_attribution.sweep()
    doc = lineage.read_checked()
    assert K2 not in doc["links"]
    assert doc["attribution"][K2]["state"] == "none"


def test_a_settled_key_takes_no_automatic_link_but_the_operator_can_still_nest_it(c):
    lineage.make_main(K2)
    assert lineage.link(K2, K1, "process") is False
    assert lineage.link(K2, K1, "native") is False
    assert lineage.record_attributions([(K2, "linked", K1)]) == ["none"]
    assert K2 not in lineage.read_checked()["links"]
    r = c.post(f"/api/sessions/{K2}/parent", json={"parent": K1}, headers=c.hdr)
    assert r.status_code == 200
    assert lineage.read_checked()["links"][K2]["source"] == "operator"
