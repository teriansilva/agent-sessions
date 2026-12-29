"""#2373: the session search index — conversations indexed in full, matched with live details,
scoped like the list, in tiers, with guarded snippets."""

from __future__ import annotations

import json
import os
import stat

import pytest
from fastapi.testclient import TestClient

from agent_sessions import engines, lineage, metadata, prompts, session_index, transcript
from agent_sessions.main import create_app

K1, K2, K3 = (f"claude:{c * 8}-{c * 4}-{c * 4}-{c * 4}-{c * 12}" for c in "123")
PROJ_A = "-home-user-claude-repo-a"


def _login(c, cfg):
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303


@pytest.fixture
def c(auth_cfg, fake_jsonl):
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    _login(client, auth_cfg)
    client.root = fake_jsonl
    return client


def _say(path, *lines: tuple[str, str]) -> None:
    """Append messages to a Claude JSONL: ``(role, text)``."""
    with path.open("a") as fh:
        for role, text in lines:
            if role == "user":
                rec = {"type": "user", "message": {"content": text}}
            else:
                rec = {
                    "type": "assistant",
                    "message": {"content": [{"type": "text", "text": text}]},
                }
            fh.write(json.dumps(rec) + "\n")


def _file(c, key: str):
    uuid = key.split(":", 1)[1]
    return next(c.root.rglob(f"{uuid}.jsonl"))


def _build():
    stats = session_index.refresh_pass(list(engines.scan_all()))
    assert stats.get("failed", 0) == 0, stats
    return stats


def _q(c, q: str, **extra) -> dict:
    params = "&".join(f"{k}={v}" for k, v in {"q": q, "limit": 50, **extra}.items())
    r = c.get(f"/api/sessions?{params}")
    assert r.status_code == 200, r.text
    return r.json()


def _ids(page) -> list[str]:
    return [s["id"] for s in page["sessions"]]


# --- the index finds every word, early ones included ----------------------------------------------


def test_a_word_said_before_the_readers_tail_is_found(c, monkeypatch):
    """Every other reader keeps the newest 2,000 messages; the index reads the whole history."""
    monkeypatch.setattr(transcript, "DEFAULT_MAX_MESSAGES", 3)
    _say(_file(c, K1), ("user", "add romanian and hungarian please"))
    _say(_file(c, K1), *[("assistant", f"step {i}") for i in range(10)])
    assert "hungarian" not in " ".join(
        t.text for t in transcript.adapter_for("claude")(K1.split(":")[1], c.root.parents[1])
    )
    _build()
    page = _q(c, "hungar")
    assert _ids(page) == [K1]
    m = page["sessions"][0]["match"]
    assert m["tier"] == "conversation" and m["field"] == "you"
    assert "hungarian" in m["snippet"] and m["marks"]
    assert page["search"]["mode"] == "index"


def test_words_in_different_messages_match_session_wide(c):
    _say(
        _file(c, K1),
        ("user", "the build is flaky again"),
        ("assistant", "the deploy retried twice"),
    )
    _say(_file(c, K2), ("user", "flaky tests only"))
    _build()
    page = _q(c, "flaky%20deploy")
    assert _ids(page) == [K1]
    assert page["sessions"][0]["match"]["more"] == 1  # one word sits in another message


def test_tiers_title_then_details_then_conversation(c):
    metadata.patch(K1, title="Zebra crossing")
    metadata.patch(K2, ai_summary="Plans the zebra exhibit")
    _say(_file(c, K3), ("user", "a zebra appeared"))
    _build()
    page = _q(c, "zebra")
    assert _ids(page) == [K1, K2, K3]
    assert [s["match"]["tier"] for s in page["sessions"]] == ["title", "details", "conversation"]
    assert page["sessions"][1]["match"]["field"] == "summary"


def test_a_handoff_is_found_by_the_title_of_the_session_it_continued(c):
    metadata.patch(K1, title="Research party games")
    path = _file(c, K2)
    path.write_text(
        json.dumps(
            {
                "type": "user",
                "message": {
                    "content": "# Handoff — continued from a claude session\n\n"
                    f"## Source\n- session: {K1}\n"
                },
            }
        )
        + "\n"
    )
    _say(path, ("user", "Add romanian, hungarian, polish as languages"))
    _build()
    assert K2 in _ids(_q(c, "party%20games"))
    hit = next(s for s in _q(c, "party%20games")["sessions"] if s["id"] == K2)
    assert hit["match"]["field"] == "handoff"
    assert K2 in _ids(_q(c, "polish"))  # and by its own later messages


def test_short_words_match_titles_and_details_only(c):
    metadata.patch(K1, title="Fix AI routing")
    _say(_file(c, K2), ("user", "ai everywhere"))
    _build()
    page = _q(c, "ai")
    assert _ids(page) == [K1] and page["search"]["short"] is True


def test_a_message_that_looks_like_a_credential_shows_its_snippet(c):
    _say(
        _file(c, K1),
        ("user", "rotate zanzibar token ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"),
    )
    _build()
    page = _q(c, "zanzibar")
    assert _ids(page) == [K1]
    m = page["sessions"][0]["match"]
    assert "withheld" not in m and "zanzibar" in m["snippet"]


# --- scope: only scoped keys can match ------------------------------------------------------------


def test_an_in_scope_child_lifts_its_main_and_counts_stay_main_only(c):
    lineage.link(K2, K1, "launch")
    _say(_file(c, K2), ("user", "the subagent found quokkas"))
    _build()
    page = _q(c, "quokkas")
    assert _ids(page) == [K1] and page["total"] == 1
    m = page["sessions"][0]["match"]
    assert m["field"] == "subagent" and m["child"]


def test_an_out_of_scope_child_never_makes_its_main_match(c):
    """The inverse of the filtered-parent rule: a visible main is never matched, named or
    snippeted through a child the list does not show (here: archived while `archived=0`)."""
    lineage.link(K2, K1, "launch")
    _say(_file(c, K2), ("user", "secret quokkas plan"))
    metadata.patch(K2, archived=True)
    _build()
    page = _q(c, "quokkas")
    assert page["total"] == 0 and page["sessions"] == []


# --- too common words: they still constrain, or the result says it is degraded --------------------


def test_a_too_common_word_still_constrains_a_literal_hit(c, monkeypatch):
    monkeypatch.setattr(session_index, "SEARCH_TERM_KEYS_MAX", 2)
    k5 = "claude:55555555-5555-5555-5555-555555555555"
    _say(_file(c, K1), ("user", "common words and a narwhal"))
    _say(_file(c, K2), ("user", "common words only"))
    _say(_file(c, k5), ("user", "common words again"))
    _say(_file(c, K3), ("user", "a narwhal without the other word"))
    _build()
    page = _q(c, "common%20narwhal")
    # "common" is in 3 sessions (> 2): too common to list, and it still had to match.
    assert _ids(page) == [K1] and page["search"]["mode"] == "index"


def test_every_word_too_common_is_an_explicit_degraded_result(c, monkeypatch):
    monkeypatch.setattr(session_index, "SEARCH_TERM_KEYS_MAX", 1)
    _say(_file(c, K1), ("user", "common words"))
    _say(_file(c, K2), ("user", "common words"))
    _build()
    page = _q(c, "common")
    assert page["search"] == {"mode": "titles", "degraded": "common"}


def test_the_term_key_cap_boundary(c, monkeypatch):
    monkeypatch.setattr(session_index, "SEARCH_TERM_KEYS_MAX", 2)
    _say(_file(c, K1), ("user", "walrus"))
    _say(_file(c, K2), ("user", "walrus"))
    _build()
    page = _q(c, "walrus")  # exactly at the cap: still listed, not degraded
    assert sorted(_ids(page)) == sorted([K1, K2]) and "degraded" not in page["search"]


# --- freshness ------------------------------------------------------------------------------------


def test_an_unreadable_read_keeps_the_old_rows_and_retries_later(c, monkeypatch):
    _say(_file(c, K1), ("user", "pangolin sighting"))
    _build()
    _say(_file(c, K1), ("user", "more words"))  # the fingerprint changes

    def broken(*_a, **_k):
        raise OSError("locked")

    monkeypatch.setattr(transcript, "full_turns", broken)
    stats = session_index.refresh_pass(list(engines.scan_all()))
    assert stats["failed"] >= 1
    assert _ids(_q(c, "pangolin")) == [K1]  # the old rows are still there


def test_a_session_gone_from_the_scan_is_dropped(c):
    _say(_file(c, K1), ("user", "ibex trail"))
    _build()
    rest = [s for s in engines.scan_all() if engines.session_key(s) != K1]
    stats = session_index.refresh_pass(rest)
    assert stats["removed"] == 1
    con = session_index._open()
    try:
        assert con.execute("SELECT count(*) FROM msg WHERE key=?", (K1,)).fetchone()[0] == 0
    finally:
        con.close()


def test_the_index_file_is_private_and_a_corrupt_one_is_rebuilt(c):
    _build()
    path = session_index.index_path()
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    path.write_bytes(b"not a database")
    _build()
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600


def test_before_anything_is_indexed_search_falls_back_and_says_so(c):
    page = _q(c, "second")
    assert _ids(page)  # the first message still matches, as today
    assert page["search"]["mode"] == "titles"


# --- HQ's fallback candidates ---------------------------------------------------------------------


def test_candidates_rank_by_distinct_words_and_add_no_filler(c):
    _say(_file(c, K1), ("user", "okapi and tapir"))
    _say(_file(c, K2), ("user", "okapi alone"))
    _build()
    rows = [r for r in c.get("/api/sessions?limit=50").json()["sessions"]]
    got = session_index.candidates("okapi tapir llama", rows)
    assert [r["id"] for r in got] == [K1, K2]


# --- HQ's find_sessions: the index first ---------------------------------------------------------


def _hq_turn(c, auth_cfg):
    import uuid

    from agent_sessions import asgi_call, ask_orchestrator

    csrf = c.get("/api/config").json()["csrf"]
    cookie = "; ".join(f"{k}={v}" for k, v in c.cookies.items())
    op = asgi_call.Operator.from_scope(
        {
            "scheme": "https",
            "server": ("testserver", 443),
            "client": ("127.0.0.1", 5000),
            "headers": [
                (b"cookie", cookie.encode()),
                (b"x-csrf-token", csrf.encode()),
                (b"origin", auth_cfg.origin.encode()),
                (b"host", b"testserver"),
            ],
        }
    )
    return ask_orchestrator._Turn(
        cid="ask_" + "0" * 32,
        turn_id=str(uuid.uuid4()),
        question="q",
        working_keys=set(),
        progress=lambda ev: None,
        operator=op,
        app=c.app,
    )


def _no_model(monkeypatch):
    from agent_sessions import pulse_chat

    async def boom(*_a, **_k):
        raise AssertionError("a literal search must not call a model")

    monkeypatch.setattr(pulse_chat, "ask", boom)


def test_hq_finds_a_literal_hit_with_no_model_call(c, auth_cfg, monkeypatch):
    import asyncio

    from agent_sessions import ask_orchestrator

    _say(_file(c, K2), ("user", "add romanian, hungarian, polish as languages"))
    _build()
    _no_model(monkeypatch)
    turn = _hq_turn(c, auth_cfg)
    out, meta = asyncio.run(ask_orchestrator._find_sessions(turn, {"query": "hungarian polish"}))
    assert [s["key"] for s in out["sessions"]] == [K2]
    assert "in your words" in out["sessions"][0]["why"]
    assert meta["source"] == "index" and K2 in turn.keys


def test_hq_answers_a_query_no_session_holds_without_a_model(c, auth_cfg, monkeypatch):
    import asyncio

    from agent_sessions import ask_orchestrator

    _build()
    _no_model(monkeypatch)
    out, meta = asyncio.run(
        ask_orchestrator._find_sessions(_hq_turn(c, auth_cfg), {"query": "xylophone zeppelin"})
    )
    assert out["sessions"] == [] and out["note"] and meta["source"] == "index"


def test_hq_without_a_literal_hit_answers_the_partial_matches_with_no_model(
    c, auth_cfg, monkeypatch
):
    """No session holds every word (one was misheard): the ones holding some come back from the
    index, best first, each saying which words it holds. No model is asked."""
    import asyncio

    from agent_sessions import ask_orchestrator

    _say(_file(c, K1), ("user", "the flaky deploy on staging"))
    _say(_file(c, K2), ("user", "flaky tests"))
    _build()
    _no_model(monkeypatch)
    turn = _hq_turn(c, auth_cfg)
    out, meta = asyncio.run(
        ask_orchestrator._find_sessions(turn, {"query": "flaky deploy zeppelin", "show": True})
    )
    assert [s["key"] for s in out["sessions"]][:2] == [K1, K2]  # most distinct words first
    assert out["sessions"][0]["why"] == "holds 2 of 3 words: flaky, deploy"
    assert out["sessions"][1]["why"] == "holds 1 of 3 words: flaky"
    assert out["note"] == prompts.for_model(ask_orchestrator.PARTIAL_NOTE)
    assert meta["source"] == "index"
    assert {K1, K2} <= turn.keys  # usable by this turn's tools
    assert not turn.shown  # candidates, not the answer: the search shows none of them itself


def test_partial_matches_are_the_candidates_best_rows_with_their_words(c):
    _say(_file(c, K1), ("user", "okapi and tapir"))
    _say(_file(c, K2), ("user", "okapi alone"))
    _build()
    search = _q(c, "okapi%20tapir%20llama", candidates="true")["search"]
    assert search["candidates"][:2] == [K1, K2]
    assert [(r["id"], r["held"]) for r in search["partial"][:2]] == [
        (K1, ["okapi", "tapir"]),
        (K2, ["okapi"]),
    ]
    assert len(search["partial"]) <= session_index.PARTIAL_MAX
    # The sidebar's own search asks for none of it.
    assert "partial" not in _q(c, "okapi%20tapir%20llama")["search"]


def test_a_word_in_too_many_messages_is_too_common_without_listing(c, monkeypatch):
    monkeypatch.setattr(session_index, "ROWS_COMMON_MAX", 1)
    _say(_file(c, K1), ("user", "lemur"), ("user", "lemur again"))
    _build()
    page = _q(c, "lemur")
    assert page["search"] == {"mode": "titles", "degraded": "common"}


def test_checking_a_common_word_past_its_budget_is_degraded_not_partial(c, monkeypatch):
    monkeypatch.setattr(session_index, "SEARCH_TERM_KEYS_MAX", 1)
    monkeypatch.setattr(session_index, "WITHIN_KEYS_MAX", 0)
    _say(_file(c, K1), ("user", "common words and a narwhal"))
    _say(_file(c, K2), ("user", "common words only"))
    _build()
    page = _q(c, "common%20narwhal")
    # "narwhal" is listed (1 session); "common" (2 sessions) would have to be checked within it,
    # but no session may be checked: the answer says so instead of ignoring the word.
    assert page["search"]["degraded"] == "common" and page["search"]["mode"] == "titles"


def test_a_pass_runs_in_its_own_process_and_the_app_reads_its_rows(c):
    """`run` starts each pass as `python -I -m agent_sessions.session_index`: the child parses on
    its own interpreter and writes the index the app then reads (WAL)."""
    import subprocess
    import sys

    _say(_file(c, K1), ("user", "the aardvark plan"))
    done = subprocess.run(
        [sys.executable, "-I", "-m", "agent_sessions.session_index"],
        capture_output=True,
        text=True,
        check=False,
        timeout=120,
    )
    assert done.returncode == 0, done.stderr
    stats = json.loads(done.stdout)
    assert stats["indexed"] >= 1 and stats["failed"] == 0
    assert _ids(_q(c, "aardvark")) == [K1]


def test_a_session_that_never_had_messages_is_indexed_as_empty_not_failed(c, monkeypatch):
    """An empty read only counts as unreadable when the session HAD rows; a resume stub or an API
    session never used is indexed as empty, so the build can complete."""
    monkeypatch.setattr(transcript, "full_turns", lambda *a, **k: [])
    stats = session_index.refresh_pass(list(engines.scan_all()))
    assert stats["failed"] == 0 and stats["indexed"] >= 1
    keys = {engines.session_key(s) for s in engines.scan_all()}
    assert session_index.progress(keys).complete


def test_an_empty_read_of_a_session_that_had_rows_keeps_them(c, monkeypatch):
    _say(_file(c, K1), ("user", "okapi tracks"))
    _build()
    _say(_file(c, K1), ("user", "more"))
    monkeypatch.setattr(transcript, "full_turns", lambda *a, **k: [])
    stats = session_index.refresh_pass(list(engines.scan_all()))
    assert stats["failed"] >= 1
    assert _ids(_q(c, "okapi")) == [K1]


# --- Hermes on PR #2394: whole messages, honest completeness, one snapshot ------------------------

SECRET = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"


def test_a_long_message_is_indexed_whole_and_its_snippet_guarded_whole(c, monkeypatch):
    """Nothing of a long message is dropped (a word past 64k is found), and the snippet guard
    sees the WHOLE message: a stored secret straddling a part boundary is redacted in it."""
    from agent_sessions import template_secrets

    template_secrets.register_typed([SECRET])
    monkeypatch.setattr(session_index, "CHUNK_CHARS", 200)
    head = "filler " * 9_140  # ~64k characters: the old per-message cut fell right here
    text = head + "pangolin " + SECRET + " then much later the okapi arrived"
    _say(_file(c, K1), ("user", text))
    _build()
    assert _ids(_q(c, "okapi")) == [K1]  # a word past the old cut is found
    m = _q(c, "pangolin")["sessions"][0]["match"]
    assert SECRET[:12] not in m["snippet"]  # guarded whole, never a prefix
    con = session_index._open()
    try:
        rows = con.execute(
            "SELECT text, part, parts FROM msg WHERE key=? ORDER BY rowid", (K1,)
        ).fetchall()
        mine = [r for r in rows if r[2] > 1]  # the long message's parts (the fixture has others)
        parts = len(mine)
        joined = "".join(r[0] for r in mine)
        assert [r[1] for r in mine] == list(range(parts)) and mine[0][2] == parts
    finally:
        con.close()
    assert parts > 300 and joined == text  # split into parts, nothing lost or doubled


def test_a_message_too_long_to_guard_is_withheld_not_cut(c, monkeypatch):
    monkeypatch.setattr(session_index, "SNIPPET_MESSAGE_CHARS_MAX", 1_000)
    _say(_file(c, K1), ("user", "the quokka " + "word " * 400))
    _build()
    page = _q(c, "quokka")
    assert _ids(page) == [K1]
    assert page["sessions"][0]["match"].get("withheld") is True


def _traced(monkeypatch) -> list[str]:
    """Every SQL statement the index runs in this process from here on, casefolded."""
    seen: list[str] = []
    real = session_index._open

    def traced(path=None):
        con = real(path)
        con.set_trace_callback(lambda sql: seen.append(sql.casefold()))
        return con

    monkeypatch.setattr(session_index, "_open", traced)
    return seen


def test_a_page_asks_bm25_once_and_reads_only_the_chosen_messages(c, monkeypatch):
    """HQ's `find_sessions` paid seconds here: every shown row ran its own `ORDER BY bm25()` —
    and every such statement first counts each word over the WHOLE index — then read the text of
    every message it matched; each word was also counted (`count(*)`) before being listed again.
    A page now asks bm25 once (only where messages tie), lists each word in one capped pass and
    reads the text of each chosen message alone. The answer is unchanged."""
    for key in (K1, K2, K3):
        _say(
            _file(c, key),
            ("user", "the capybara met a wombat"),
            ("assistant", "a capybara and a wombat, again"),
            ("user", "only a capybara here"),
        )
    _build()
    seen = _traced(monkeypatch)
    page = _q(c, "capybara%20wombat")
    assert sorted(_ids(page)) == sorted([K1, K2, K3])
    for s in page["sessions"]:
        m = s["match"]
        assert m["tier"] == "conversation" and m["field"] in ("you", "agent")
        assert m.get("more", 0) == 0 and "wombat" in m["snippet"]  # a message holding both
    assert sum("bm25(" in sql for sql in seen) == 1
    assert not any("count(*)" in sql for sql in seen)
    assert sum(sql.lstrip().startswith("select text from msg") for sql in seen) == 3
    # Every read that may return many rows returns ONE aggregated row: Python's sqlite3 retakes
    # the GIL per row, and with the app's other threads busy that alone cost seconds.
    many = [
        sql
        for sql in seen
        if ("msg match" in sql or "from sess" in sql or "from span" in sql)
        and "where key in" not in sql
    ]
    assert many and all(
        "group_concat(" in sql or "limit 1" in sql or "select min(s)" in sql for sql in many
    ), many


@pytest.mark.parametrize(("rows_max", "common"), [(2, False), (1, True)])
def test_the_common_word_row_cap_boundary(c, monkeypatch, rows_max, common):
    """The capped listing keeps the row count's rule: a word in exactly `ROWS_COMMON_MAX`
    messages is listed, one more makes it too common."""
    monkeypatch.setattr(session_index, "ROWS_COMMON_MAX", rows_max)
    _say(_file(c, K1), ("user", "lemur"), ("user", "lemur again"))
    _build()
    page = _q(c, "lemur")
    if common:
        assert page["search"] == {"mode": "titles", "degraded": "common"}
    else:
        assert _ids(page) == [K1] and page["search"]["mode"] == "index"


def test_snippets_are_the_same_sought_per_session_or_listed_once(c, monkeypatch):
    """Past `SNIPPET_SEEK_KEYS_MAX` shown sessions a word's rows are listed once and mapped
    through the spans instead of sought per session: the snippets are the same."""
    _say(_file(c, K1), ("user", "an okapi alone"), ("assistant", "the okapi met a zebu"))
    _say(_file(c, K2), ("user", "zebu and okapi"))
    _say(_file(c, K3), ("user", "neither of them"))  # rows between the two spans
    _build()
    sought = _q(c, "okapi%20zebu")["sessions"]
    monkeypatch.setattr(session_index, "SNIPPET_SEEK_KEYS_MAX", 0)
    listed = _q(c, "okapi%20zebu")["sessions"]
    assert sorted(s["id"] for s in sought) == sorted([K1, K2])
    assert [(s["id"], s["match"]) for s in listed] == [(s["id"], s["match"]) for s in sought]
    by_id = {s["id"]: s["match"] for s in sought}
    assert by_id[K1]["field"] == "agent" and by_id[K1].get("more", 0) == 0
    assert by_id[K2]["field"] == "you"


def _unreadable(monkeypatch, key):
    real = transcript.full_turns

    def flaky(engine, native, home):
        if f"{engine}:{native}" == key:
            raise OSError("locked")
        return real(engine, native, home)

    monkeypatch.setattr(transcript, "full_turns", flaky)


def test_an_unreadable_session_settles_the_build_but_leaves_it_incomplete(c, monkeypatch):
    _say(_file(c, K1), ("user", "pangolin sighting"))
    _unreadable(monkeypatch, K2)
    session_index.refresh_pass(list(engines.scan_all()))
    page = _q(c, "pangolin")
    assert _ids(page) == [K1]  # a hit is still an answer
    assert "indexing" not in page["search"]  # every session was tried: not "still indexing"
    assert page["search"]["incomplete"] == 1
    prog = session_index.progress({K1, K2})
    assert prog.settled and not prog.complete and prog.failed == 1


def test_hq_names_the_conversations_it_could_not_search_instead_of_asking_a_model(
    c, auth_cfg, monkeypatch
):
    """The unreadable session might be the one: "nothing found" names it, with a key HQ's tools
    take, and no model looks through every session for it."""
    import asyncio

    from agent_sessions import ask_orchestrator

    _unreadable(monkeypatch, K2)
    session_index.refresh_pass(list(engines.scan_all()))
    _no_model(monkeypatch)
    turn = _hq_turn(c, auth_cfg)
    out, meta = asyncio.run(ask_orchestrator._find_sessions(turn, {"query": "xylophone zeppelin"}))
    assert out["sessions"] == [] and meta["source"] == "index"
    assert [r["key"] for r in out["not_searched_whole"]] == [K2]
    assert out["note"].endswith(ask_orchestrator.UNSEARCHED_NOTE)
    assert K2 in turn.keys


def test_hq_asks_the_model_when_the_unsearched_conversations_cannot_be_named(
    c, auth_cfg, monkeypatch
):
    """More conversations out of the index than the list names: the model path, unrestricted."""
    import asyncio

    from agent_sessions import ask_orchestrator, pulse_chat

    monkeypatch.setattr(session_index, "UNSEARCHED_MAX", 0)
    _unreadable(monkeypatch, K2)
    session_index.refresh_pass(list(engines.scan_all()))
    seen = {}

    async def fake_ask(query, *a, **k):
        seen["kwargs"] = k
        return {"answer": "", "matches": [], "mission_matches": []}

    monkeypatch.setattr(pulse_chat, "ask", fake_ask)
    out, meta = asyncio.run(
        ask_orchestrator._find_sessions(_hq_turn(c, auth_cfg), {"query": "xylophone zeppelin"})
    )
    assert "kwargs" in seen and "candidates" not in seen["kwargs"]
    assert meta["source"] == "model" and "note" not in out


def test_a_pass_replacing_a_session_mid_search_never_drops_its_hit(c, monkeypatch):
    """The spans and every word's lookup are one read snapshot: a session re-indexed (new rowids)
    between them is seen whole as before, never mapped through a stale span and lost."""
    _say(_file(c, K1), ("user", "the narwhal migration"))
    _build()
    real = session_index._spans
    fired = []

    def spans_then_replace(con):
        out = real(con)
        if not fired:
            fired.append(1)
            _say(_file(c, K1), ("user", "more words"))  # new fingerprint: rows replaced
            session_index.refresh_pass(list(engines.scan_all()))
        return out

    monkeypatch.setattr(session_index, "_spans", spans_then_replace)
    res = session_index.search("narwhal", [{"id": K1, "title": "t"}])
    assert fired and K1 in res.matches


# --- Hermes on PR #2394 (2nd): coverage after a failed refresh, and fail-soft first reads ---------


def _hq_absence_names_the_unsearched(c, auth_cfg, monkeypatch, key: str) -> dict:
    """HQ's "nothing found" while ``key`` is not in the index whole: never a bare "none" — it
    names that session, with a key its tools take — and no model is asked."""
    import asyncio

    from agent_sessions import ask_orchestrator

    _no_model(monkeypatch)
    turn = _hq_turn(c, auth_cfg)
    out, meta = asyncio.run(ask_orchestrator._find_sessions(turn, {"query": "xylophone zeppelin"}))
    assert [r["key"] for r in out["not_searched_whole"]] == [key], "HQ concluded a bare no match"
    assert out["note"].endswith(ask_orchestrator.UNSEARCHED_NOTE) and key in turn.keys
    assert meta["source"] == "index"
    return out


def test_a_failed_refresh_of_an_indexed_session_leaves_the_index_incomplete(
    c, auth_cfg, monkeypatch
):
    """Indexed, then changed, then unreadable: the old rows stay searchable, but the newest
    conversation is not in them, so coverage is incomplete and HQ never concludes a bare "none"."""
    _say(_file(c, K1), ("user", "pangolin sighting"))
    _build()
    assert session_index.progress({K1}).complete
    _say(_file(c, K1), ("user", "the xylophone zeppelin"))  # added since; never indexed
    _unreadable(monkeypatch, K1)
    session_index.refresh_pass(list(engines.scan_all()))
    assert _ids(_q(c, "pangolin")) == [K1]  # old rows kept
    prog = session_index.progress({K1})
    assert prog.failed == 1 and not prog.complete
    assert _q(c, "xylophone")["search"]["incomplete"] >= 1
    _hq_absence_names_the_unsearched(c, auth_cfg, monkeypatch, K1)


def test_an_unreadable_first_read_is_failed_never_indexed_as_empty(c, auth_cfg, monkeypatch):
    """The file readers are fail-soft (``[]`` on OSError) for every other caller; the index's full
    read raises instead, so a non-empty transcript it cannot open is a failure, not "empty"."""
    path = _file(c, K2)
    _say(path, ("user", "the xylophone zeppelin"))
    os.chmod(path, 0)
    try:
        session_index.refresh_pass(list(engines.scan_all()))
        prog = session_index.progress({K2})
        assert prog.failed == 1 and prog.indexed == 0
        _hq_absence_names_the_unsearched(c, auth_cfg, monkeypatch, K2)
    finally:
        os.chmod(path, 0o600)


def test_a_claude_transcript_past_the_tail_bytes_is_read_whole(c, monkeypatch):
    """The Claude reader keeps the newest `_TAIL_BYTES` for every other caller; the index's read
    lifts it, so an early word is found and the session is not reported as cut."""
    monkeypatch.setattr(transcript, "_TAIL_BYTES", 400)
    _say(_file(c, K1), ("user", "the axolotl came first"))
    _say(_file(c, K1), *[("assistant", f"a long reply number {i} " * 5) for i in range(20)])
    _build()
    assert _ids(_q(c, "axolotl")) == [K1]
    assert session_index.progress({K1}).complete


# --- Hermes on PR #2394 (3rd): native API journals and the chat store are strict in a full read ---


def _full_read(fn, *a):
    token = transcript._FULL_READ.set(True)
    try:
        return fn(*a)
    finally:
        transcript._FULL_READ.reset(token)


def test_a_corrupt_native_journal_raises_in_a_full_read_and_stays_soft_elsewhere(tmp_path):
    """An API session's journal that is there but cannot be folded is unreadable, never empty:
    the index's read raises (→ failed → incomplete → HQ's unrestricted fallback, pinned above);
    every other reader still gets ``[]``. An absent journal is simply empty."""
    import test_native_journal as journal_tests
    from agent_sessions import chat_store, native_journal

    root, sid, _binding = journal_tests.conversation.__wrapped__(tmp_path)
    assert _full_read(transcript._native_turns, root, sid) == []  # readable, no messages yet
    chat_store._path(root, sid).write_bytes(b"\x00not a journal\n" * 8)
    with pytest.raises(native_journal.JournalError):
        native_journal.read(root, sid)
    with pytest.raises(native_journal.JournalError):
        _full_read(transcript._native_turns, root, sid)
    assert transcript._native_turns(root, sid) == []  # ordinary callers: fail-soft as before
    absent = "00000000-0000-4000-8000-0000000000aa"
    assert _full_read(transcript._native_turns, root, absent) == []


def test_an_unreadable_chat_log_raises_in_a_full_read_and_stays_soft_elsewhere(
    tmp_path, monkeypatch
):
    from agent_sessions import chat_store
    from agent_sessions.engines import base

    root = tmp_path / "chat"
    root.mkdir()
    monkeypatch.setattr(base, "_store", lambda *_a, **_k: root)
    sid = "00000000-0000-4000-8000-0000000000bb"
    assert _full_read(transcript._chat_adapter, sid, tmp_path) == []  # absent: empty
    chat_store._path(root, sid).write_bytes(b"garbage without a header\n")
    assert chat_store.read(root, sid) is None
    with pytest.raises(OSError):
        _full_read(transcript._chat_adapter, sid, tmp_path)
    assert transcript._chat_adapter(sid, tmp_path) == []


# --- #2821 Phase 3: a pass is handed the snapshot, and runs only when it has work ---------------


def _age(c, seconds: float) -> None:
    """Every transcript last written ``seconds`` ago: quiet, not written just before a read."""
    import time

    at = time.time() - seconds
    for path in c.root.rglob("*.jsonl"):
        os.utime(path, (at, at))


def _count_probes(monkeypatch) -> list[str]:
    seen: list[str] = []
    real = transcript.growth_mark

    def counted(engine, native, home):
        seen.append(f"{engine}:{native}")
        return real(engine, native, home)

    monkeypatch.setattr(transcript, "growth_mark", counted)
    return seen


def test_an_unchanged_session_is_compared_without_a_size_probe(c, monkeypatch):
    """The fingerprint's activity time decides for a session that was quiet when it was read: the
    size probe (a path resolved per session) is not paid for every session on every pass."""
    _say(_file(c, K1), ("user", "the okapi report"))
    _age(c, 600)
    _build()
    seen = _count_probes(monkeypatch)
    stats = session_index.refresh_pass(list(engines.scan_all()))
    assert (stats["indexed"], stats["pending"], seen) == (0, 0, [])
    # Written again: only that session is probed, and read.
    _say(_file(c, K1), ("user", "the quokka report"))
    stats = session_index.refresh_pass(list(engines.scan_all()))
    assert (stats["indexed"], seen) == (1, [K1])
    assert _ids(_q(c, "quokka")) == [K1]


def test_a_session_read_just_after_it_was_written_is_still_probed(c, monkeypatch):
    """A write that shares the read's timestamp would look unchanged: a session whose activity
    was within `RACY_S` of its read keeps its size probe."""
    _say(_file(c, K1), ("user", "the tapir report"))
    _build()  # read within moments of the write
    seen = _count_probes(monkeypatch)
    session_index.refresh_pass(list(engines.scan_all()))
    assert K1 in seen


def test_every_size_is_probed_again_each_hour(c, monkeypatch):
    """A transcript that grew without its activity time moving is found by the hourly probe of
    every session, never left stale for good."""
    import time

    path = _file(c, K1)
    _say(path, ("user", "the numbat report"))
    _age(c, 600)
    now = time.time()
    session_index.refresh_pass(list(engines.scan_all()), now=now)
    before = path.stat()
    _say(path, ("user", "the wombat report"))
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))  # grew; activity time unchanged
    seen = _count_probes(monkeypatch)
    soon = session_index.refresh_pass(list(engines.scan_all()), now=now + 30)
    assert (soon["indexed"], seen) == (0, [])
    later = session_index.refresh_pass(
        list(engines.scan_all()), now=now + session_index.FULL_CHECK_EVERY_S + 1
    )
    assert later["indexed"] == 1 and len(seen) == later["scanned"]
    assert _ids(_q(c, "wombat")) == [K1]


def test_a_background_pass_waits_before_reading_a_session_still_being_written(c):
    """`paced`: a changed session is read again only after its wait; a direct call reads at once."""
    import time

    path = _file(c, K1)
    _say(path, ("user", "the dugong report"))
    _age(c, 600)
    now = time.time()
    session_index.refresh_pass(list(engines.scan_all()), now=now)
    _say(path, ("user", "the manatee report"))  # written now: still active
    paced = session_index.refresh_pass(list(engines.scan_all()), now=now + 10, paced=True)
    assert (paced["indexed"], paced["deferred"], paced["pending"]) == (0, 1, 0)
    assert _ids(_q(c, "dugong")) == [K1]  # its old rows stay searchable meanwhile
    # Quiet for a minute: read on the lower bound.
    wait = session_index.REREAD_GAP_MIN_S + 1
    done = session_index.refresh_pass(list(engines.scan_all()), now=now + wait, paced=True)
    assert done["indexed"] == 1 and "deferred" not in done
    assert _ids(_q(c, "manatee")) == [K1]


def test_the_wait_grows_with_the_transcript_and_is_bounded():
    gap = session_index._reread_gap
    assert gap(10_000, 5) == session_index.REREAD_GAP_MIN_S
    assert gap(30_000_000, 5) == 30_000_000 / session_index.REREAD_BYTES_PER_S
    assert gap(10**10, 5) == session_index.REREAD_GAP_MAX_S
    assert gap(None, 5) == session_index.REREAD_GAP_MIN_S
    # Quiet: only the lower bound, whatever its size.
    assert gap(10**10, session_index.REREAD_QUIET_S) == session_index.REREAD_GAP_MIN_S


def test_a_tick_with_nothing_to_do_needs_no_pass(c):
    import time

    path = _file(c, K1)
    _say(path, ("user", "the serval report"))
    _age(c, 600)
    now = time.time()
    rows = list(engines.scan_all())
    assert session_index.pass_needed(rows, now=now) is True  # nothing indexed yet
    session_index.refresh_pass(rows, now=now)
    assert session_index.pass_needed(rows, now=now + 30) is False
    # A session gone from a COMPLETE scan is work; missing from any other scan it is only unknown.
    assert session_index.pass_needed(rows[1:], complete=True, now=now + 30) is True
    assert session_index.pass_needed(rows[1:], now=now + 30) is False
    # ...so is a changed one, once its wait is over...
    _say(path, ("user", "the caracal report"))
    rows = list(engines.scan_all())
    assert session_index.pass_needed(rows, now=now + 10) is False
    assert session_index.pass_needed(rows, now=now + session_index.REREAD_GAP_MIN_S + 1) is True
    # ...and so is the hourly probe of every size, which the pass's own process runs.
    session_index.refresh_pass(rows, now=now + 120)
    assert session_index.pass_needed(rows, now=now + 150) is False
    assert session_index.pass_needed(rows, now=now + session_index.FULL_CHECK_EVERY_S + 1) is True


def test_an_inventory_round_trips_and_an_unusable_one_is_none(monkeypatch):
    import io

    rows = [
        session_index._Row("claude", "a" * 8, 1700000000.25),
        session_index._Row("codex-api", "b" * 8, 0.0),
    ]
    data = session_index.inventory_bytes(rows, checked=True)
    assert session_index.read_inventory(io.BytesIO(data)) == (rows, True)
    # Where the list came from travels with it: an unchecked one is usable, and says so.
    unchecked = session_index.inventory_bytes(rows, checked=False)
    assert session_index.read_inventory(io.BytesIO(unchecked)) == (rows, False)
    empty = session_index.inventory_bytes([], checked=True)
    assert session_index.read_inventory(io.BytesIO(empty)) == ([], True)
    doc = json.loads(data)
    bad = [
        b"",
        data[:-5],  # cut short
        json.dumps({**doc, "v": 1}).encode(),
        json.dumps({k: v for k, v in doc.items() if k != "checked"}).encode(),
        json.dumps({**doc, "checked": "yes"}).encode(),
        json.dumps({**doc, "checked": 1}).encode(),
        json.dumps({**doc, "count": 3}).encode(),
        json.dumps({**doc, "sessions": [["claude", "x"]], "count": 1}).encode(),
        json.dumps({**doc, "sessions": [["claude", "", 1.0]], "count": 1}).encode(),
        json.dumps({**doc, "sessions": [["claude", "x", "1"]], "count": 1}).encode(),
        json.dumps({**doc, "sessions": [["claude", "x", True]], "count": 1}).encode(),
        json.dumps([1, 2]).encode(),
    ]
    for raw in bad:
        assert session_index.read_inventory(io.BytesIO(raw)) is None, raw[:60]
    monkeypatch.setattr(session_index, "INVENTORY_SESSIONS_MAX", 1)
    # Past the bound: none is handed over.
    assert session_index.inventory_bytes(rows, checked=True) is None
    assert session_index.read_inventory(io.BytesIO(data)) is None


def _child(*args: str, stdin: bytes | None = None) -> dict:
    import subprocess
    import sys

    done = subprocess.run(
        [sys.executable, "-I", "-m", "agent_sessions.session_index", *args],
        input=stdin,
        stdin=subprocess.DEVNULL if stdin is None else None,
        capture_output=True,
        check=False,
        timeout=120,
    )
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def test_the_pass_process_reads_the_handed_inventory_instead_of_walking(c):
    """With `--inventory` the pass's sessions are the app's list: it indexes from it, and only a
    CHECKED one decides which indexed keys are gone."""
    _say(_file(c, K1), ("user", "the axolotl plan"))
    _say(_file(c, K2), ("user", "the pangolin plan"))
    rows = list(engines.scan_all())
    stats = _child("--inventory", stdin=session_index.inventory_bytes(rows, checked=False))
    assert stats["inventory"] is True and stats["scanned"] == len(rows)
    assert stats["indexed"] == len(rows) and stats["failed"] == 0
    assert _ids(_q(c, "axolotl")) == [K1]
    only = [s for s in rows if engines.session_key(s) == K1]
    # The ordinary snapshot lost every session but one: nothing is dropped on its word.
    stats = _child("--inventory", stdin=session_index.inventory_bytes(only, checked=False))
    assert (stats["scanned"], stats["removed"], stats["unchecked"]) == (1, 0, True)
    assert _ids(_q(c, "pangolin")) == [K2]
    # A checked walk that named no problem says the same: now they are gone.
    stats = _child("--inventory", stdin=session_index.inventory_bytes(only, checked=True))
    assert (stats["scanned"], stats["removed"]) == (1, len(rows) - 1)
    assert "unchecked" not in stats
    assert _ids(_q(c, "pangolin")) == []


def test_an_unusable_inventory_never_drops_a_session_the_pass_walks_itself(c):
    """A missing, cut or malformed inventory is not an empty store: the process walks the stores
    as it did before, so nothing indexed is dropped on its say-so."""
    _say(_file(c, K1), ("user", "the kakapo plan"))
    rows = list(engines.scan_all())
    session_index.refresh_pass(rows)
    whole = session_index.inventory_bytes(
        [s for s in rows if engines.session_key(s) == K1], checked=True
    )
    unsaid = json.dumps({"v": session_index.INVENTORY_VERSION, "count": 0, "sessions": []})
    old = json.dumps({"v": 1, "complete": True, "count": 0, "sessions": []})
    for raw in (b"", b"{", whole[:-3], unsaid.encode(), old.encode()):
        stats = _child("--inventory", stdin=raw)
        assert stats["inventory"] is False, raw[:40]
        assert (stats["scanned"], stats["removed"]) == (len(rows), 0), raw[:40]
    assert _ids(_q(c, "kakapo")) == [K1]


class _FakeProc:
    def __init__(self, calls, argv, kwargs):
        self.calls, self.argv, self.kwargs = calls, argv, kwargs

    async def communicate(self, data=None):
        self.calls.append((self.argv, self.kwargs.get("stdin"), data))
        return b'{"indexed": 0, "failed": 0, "removed": 0}', b""


def _run_ticks(monkeypatch, handoffs: list) -> list:
    """Run the loop over ``handoffs`` (one per tick) and return the processes it started."""
    import asyncio

    calls: list = []
    left = list(handoffs)

    def handoff():
        if not left:
            raise asyncio.CancelledError
        return left.pop(0)

    async def spawn(*argv, **kwargs):
        return _FakeProc(calls, argv, kwargs)

    monkeypatch.setattr(session_index, "PASS_FIRST_DELAY_S", 0)
    monkeypatch.setattr(session_index, "PASS_INTERVAL_S", 0)
    monkeypatch.setattr(session_index, "_handoff", handoff)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(session_index.run())
    return calls


def test_the_loop_starts_no_process_when_nothing_changed(monkeypatch):
    assert _run_ticks(monkeypatch, [(False, None)] * 3) == []


def test_the_loop_hands_the_inventory_to_the_pass_on_stdin(monkeypatch):
    import asyncio

    calls = _run_ticks(monkeypatch, [(False, None), (True, b"inv"), (True, None)])
    assert len(calls) == 2
    argv, stdin, data = calls[0]
    assert argv[1:] == ("-I", "-m", "agent_sessions.session_index", "--inventory")
    assert (stdin, data) == (asyncio.subprocess.PIPE, b"inv")
    # No inventory (past its bounds, or no snapshot): the process walks, as before.
    argv, stdin, data = calls[1]
    assert argv[1:] == ("-I", "-m", "agent_sessions.session_index")
    assert (stdin, data) == (asyncio.subprocess.DEVNULL, None)


def _background(rows, now: float, **limits) -> dict | None:
    """One tick of the background schedule at ``now``: a pass only when there is work."""
    if not session_index.pass_needed(rows, now=now):
        return None
    return session_index.refresh_pass(rows, now=now, paced=True, complete=False, **limits)


def _write_at(path, at: float, text: str) -> None:
    _say(path, ("user", text))
    os.utime(path, (at, at))


def _handed(inventory: bytes) -> tuple[set[str], bool]:
    import io

    rows, checked = session_index.read_inventory(io.BytesIO(inventory))
    return {f"{r.engine}:{r.uuid}" for r in rows}, checked


def test_the_handoff_is_the_apps_snapshot_and_counts_idle_ticks(c, monkeypatch):
    import time

    from agent_sessions import perfstats

    _say(_file(c, K1), ("user", "the gharial plan"))
    _age(c, 600)
    perfstats.reset()
    # Nothing indexed yet: the hourly check is due, so the list is a checked walk and says so.
    needed, inventory = session_index._handoff()
    assert needed is True
    everything = {engines.session_key(s) for s in engines.scan_all_cached()}
    assert _handed(inventory) == (everything, True)
    read_at = time.time() - 300
    session_index.refresh_pass(list(engines.scan_all_cached()), now=read_at, paced=True)
    assert session_index._handoff() == (False, None)
    counts = perfstats.counts()
    assert (counts["index_pass_run"], counts["index_pass_idle"]) == (1, 1)
    # Between the checks the list is the app's ordinary snapshot, handed over as unchecked.
    _write_at(_file(c, K1), read_at + 200, "the gavial plan")  # written since, quiet by now
    engines.invalidate_scan_cache()
    needed, inventory = session_index._handoff()
    assert needed is True and _handed(inventory) == (everything, False)

    # No snapshot: the pass runs and walks the stores itself.
    def broken(**_k):
        raise OSError("no store")

    monkeypatch.setattr(engines, "scan_all_cached", broken)
    assert session_index._handoff() == (True, None)


def _lose(monkeypatch, key: str, *, problems: list[str]) -> None:
    """Both walks stop returning ``key``, as when its store cannot be read: the ordinary one is
    silent about it (fail-soft), the checked one names ``problems``."""
    cached, checked = engines.scan_all_cached, engines.scan_all_checked

    def kept(rows):
        return [s for s in rows if engines.session_key(s) != key]

    monkeypatch.setattr(engines, "scan_all_cached", lambda **k: kept(cached(**k)))
    monkeypatch.setattr(
        engines, "scan_all_checked", lambda: (kept(checked()[0]), [*checked()[1], *problems])
    )


def test_a_store_that_could_not_be_read_keeps_its_sessions_in_the_index(c, monkeypatch):
    """A provider that fails to read while others still return rows is a PARTIAL discovery: valid
    to hand over, never evidence that its sessions are gone (Hermes on #2821)."""
    import time

    _say(_file(c, K1), ("user", "the saola plan"))
    _say(_file(c, K2), ("user", "the takin plan"))
    _age(c, 600)
    now = time.time()
    session_index.refresh_pass(list(engines.scan_all()), now=now)
    with monkeypatch.context() as patch:
        _lose(patch, K1, problems=["claude: its session store could not be read (OSError)"])
        # Between the hourly checks: no pass at all for a session that is merely missing.
        assert session_index._handoff() == (False, None)
        # At the hourly check the walk names its problem, so the list is handed over unchecked...
        patch.setattr(session_index, "FULL_CHECK_EVERY_S", 0.0)
        needed, inventory = session_index._handoff()
        keys, checked = _handed(inventory)
        assert needed is True and checked is False and K1 not in keys and K2 in keys
        # ...and neither the handed pass nor the pass's own walk drops anything on it.
        stats = _child("--inventory", stdin=inventory)
        assert (stats["removed"], stats["unchecked"]) == (0, True)
        own = session_index.refresh_pass(None, paced=True)
        assert (own["removed"], own["unchecked"]) == (0, True)
    assert _ids(_q(c, "saola")) == [K1] and _ids(_q(c, "takin")) == [K2]


def test_a_session_that_is_gone_is_dropped_at_the_hourly_check(c, monkeypatch):
    import time

    _say(_file(c, K1), ("user", "the kouprey plan"))
    _say(_file(c, K2), ("user", "the banteng plan"))
    _age(c, 600)
    session_index.refresh_pass(list(engines.scan_all()), now=time.time())
    _lose(monkeypatch, K1, problems=[])  # gone, and the checked walk has nothing to report
    assert session_index._handoff() == (False, None)  # not before the check is due
    monkeypatch.setattr(session_index, "FULL_CHECK_EVERY_S", 0.0)
    needed, inventory = session_index._handoff()
    keys, checked = _handed(inventory)
    assert needed is True and checked is True and K1 not in keys
    stats = _child("--inventory", stdin=inventory)
    assert stats["removed"] == 1 and "unchecked" not in stats
    con = session_index._open()
    try:
        assert con.execute("SELECT count(*) FROM sess WHERE key=?", (K1,)).fetchone()[0] == 0
        assert con.execute("SELECT count(*) FROM sess WHERE key=?", (K2,)).fetchone()[0] == 1
    finally:
        con.close()


def test_a_word_written_to_a_busy_session_is_found_after_its_wait_not_at_once(c):
    """The freshness the pacing buys and costs, through the ordinary schedule: a word written
    while a session is busy is searchable after that session's wait (60 s for a small one) plus
    one tick, and the last word once the session went quiet after the lower bound."""
    import time

    tick = session_index.PASS_INTERVAL_S
    path = _file(c, K1)
    t0 = time.time() - 4000
    _write_at(path, t0 - 600, "the first aardwolf note")
    assert _background(list(engines.scan_all()), t0)["indexed"] >= 1
    found_at = None
    for n in range(1, 9):  # four minutes of writing, a line every tick
        now = t0 + n * tick
        _write_at(path, now - 1, "the zorilla note" if n == 1 else f"busy line {n}")
        _background(list(engines.scan_all()), now)
        if found_at is None and _ids(_q(c, "zorilla")) == [K1]:
            found_at = now
    written = t0 + tick - 1
    assert found_at is not None
    assert tick < found_at - written <= session_index.REREAD_GAP_MIN_S + 2 * tick
    # The session goes quiet: its last line is read on the lower bound, no later.
    last = t0 + 9 * tick
    _write_at(path, last, "the final numbat note")
    for n in range(10, 14):
        _background(list(engines.scan_all()), t0 + n * tick)
    assert _ids(_q(c, "numbat")) == [K1]


def test_the_longest_wait_is_a_cap_on_pacing_and_a_backlog_adds_to_it(c, monkeypatch):
    """`REREAD_GAP_MAX_S` bounds how long one busy session waits between reads; it is not a promise
    for every session: a pass reads a bounded number, and the rest wait for later passes."""
    import time

    tick = session_index.PASS_INTERVAL_S
    cap = session_index.REREAD_GAP_MAX_S
    paths = {k: _file(c, k) for k in (K1, K2, K3)}
    t0 = time.time() - 8000
    _age(c, 8600)  # every transcript quiet since ten minutes before t0
    monkeypatch.setattr(transcript, "growth_mark", lambda *_a: 10**10)  # very large transcripts
    assert _background(list(engines.scan_all()), t0)["failed"] == 0

    def still_writing(now: float) -> list:
        for path in paths.values():
            os.utime(path, (now - 1, now - 1))
        return list(engines.scan_all())

    for k, path in paths.items():
        _write_at(path, t0 + 5, f"late okapi note {k[-4:]}")
    # Busy and huge: nothing is read before the cap...
    assert _background(still_writing(t0 + cap - tick), t0 + cap - tick) is None
    assert _ids(_q(c, "okapi")) == []
    # ...and past it one pass reads only as many as its bound allows.
    done = _background(still_writing(t0 + cap + 1), t0 + cap + 1, max_sessions=1)
    assert (done["indexed"], done["pending"]) == (1, 2)
    assert len(_ids(_q(c, "okapi"))) == 1
    for n in (1, 2):
        _background(list(engines.scan_all()), t0 + cap + 1 + n * tick, max_sessions=1)
    assert sorted(_ids(_q(c, "okapi"))) == sorted(paths)


def _grow_quietly(path, text: str) -> None:
    """Append without moving the activity time: only the hourly check of every size sees it."""
    before = path.stat()
    _say(path, ("user", text))
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))


def test_what_the_hourly_check_found_is_read_by_the_passes_after_it(c, monkeypatch):
    """A pass is bounded. The sessions the hourly check found grown and did not get to stay due
    for the ordinary passes after it, one bound at a time, and the schedule is idle again once
    the last one is read. They must not wait for the next check, an hour on."""
    import time

    words = {K1: "caracal", K2: "serval", K3: "margay"}
    paths = {k: _file(c, k) for k in words}
    for path in paths.values():
        _say(path, ("user", "the first note"))
    _age(c, 600)
    t0 = time.time()
    assert session_index.refresh_pass(list(engines.scan_all()), now=t0)["failed"] == 0
    for k, path in paths.items():
        _grow_quietly(path, f"the {words[k]} note")
    rows = list(engines.scan_all())
    tick = session_index.PASS_INTERVAL_S
    assert _background(rows, t0 + tick) is None  # nothing says so before the check
    check = t0 + session_index.FULL_CHECK_EVERY_S + 1
    left = []
    for n in range(3):  # the check, then two ordinary ticks
        done = _background(rows, check + n * tick, max_sessions=1)
        assert done is not None, f"tick {n}: the sessions found at the check were forgotten"
        assert done["indexed"] == 1
        left.append(done["pending"])
    assert left == [2, 1, 0]
    assert {k for k, word in words.items() if _ids(_q(c, word)) == [k]} == set(words)
    # Drained: idle again, and no size is probed to know it.
    seen = _count_probes(monkeypatch)
    assert _background(rows, check + 3 * tick) is None and seen == []


def test_a_session_found_at_the_hourly_check_inside_its_wait_is_read_after_the_wait(c):
    """The same for a session the check found grown while it still waited out its last read:
    it is read once that wait is over, by an ordinary pass."""
    import time

    path = _file(c, K1)
    _say(path, ("user", "the first note"))
    t0 = time.time() - 8000
    _age(c, 8600)
    assert session_index.refresh_pass(list(engines.scan_all()), now=t0)["failed"] == 0
    check = t0 + session_index.FULL_CHECK_EVERY_S + 1
    read_at = check - 30
    _write_at(path, read_at - 5, "the pangolin note")
    assert _background(list(engines.scan_all()), read_at)["indexed"] == 1
    _grow_quietly(path, "the aardvark note")
    rows = list(engines.scan_all())
    found = _background(rows, check)
    assert (found["indexed"], found["deferred"]) == (0, 1)
    assert _ids(_q(c, "aardvark")) == []
    after = read_at + session_index.REREAD_GAP_MIN_S + 1
    done = _background(rows, after)
    assert done is not None and done["indexed"] == 1
    assert _ids(_q(c, "aardvark")) == [K1]
