"""#2788: partial matches come from the search's own word listings, in its read snapshot.

`partial` used to run a whole `search()` again for every word: another read transaction, the
progress read, the spans, and the word's listing a second time. It now reuses the search's
listings and reads only each listed word's bm25, in the same transaction. The answer is the one
the per-word searches gave: the old implementation is kept here as the oracle.
"""

from __future__ import annotations

import pytest

from agent_sessions import engines, session_index
from test_session_index import K1, K2, K3, _build, _file, _q, _say, _traced, c  # noqa: F401


def _oracle(query, rows, children=None, *, reports=None, titles=None):
    """`partial` as it was before #2788: one scored `search` per word."""
    ts = session_index.terms(query)
    scored = []
    per_term = {
        t: session_index.search(t, rows, children, reports=reports, titles=titles, scores=True)
        for t in ts
    }
    by_id = {r["id"]: r for r in rows}
    held = {}
    for rid, r in by_id.items():
        words = [t for t, res in per_term.items() if rid in res.matches]
        if not words:
            continue
        held[rid] = words
        tier = min(session_index._TIER_RANK[per_term[t].matches[rid].tier] for t in words)
        best = min((res.scores[rid] for res in per_term.values() if rid in res.scores), default=0.0)
        scored.append((-len(words), tier, best, -float(r.get("last_mtime") or 0), rid))
    scored.sort()
    return [(by_id[s[-1]], held[s[-1]]) for s in scored[: session_index.CANDIDATES_MAX]]


def _rows(c):  # noqa: F811 — the imported fixture
    return c.get("/api/sessions?limit=50").json()["sessions"]


@pytest.fixture
def corpus(c):  # noqa: F811 — the imported fixture
    _say(_file(c, K1), ("user", "the okapi met a tapir"), ("assistant", "okapi okapi, a lemur"))
    _say(_file(c, K2), ("user", "an okapi and a gecko"), ("assistant", "gecko notes"))
    _say(_file(c, K3), ("user", "a lemur and a tapir and a yak"))
    _build()
    return c


QUERIES = [
    "okapi tapir llama",  # two listed, one absent
    "okapi gecko yak",  # holders differ per word
    "lemur",  # one word
    "tapir session",  # a word in titles only ("session" is in no conversation)
    "ox okapi",  # a short word: titles and details only
    "llama vicuna",  # held by none
]


@pytest.mark.parametrize("query", QUERIES)
def test_partial_is_what_one_search_per_word_gave(corpus, query):
    rows = _rows(corpus)
    assert session_index.partial(query, rows) == _oracle(query, rows)


@pytest.mark.parametrize("query", ["okapi tapir", "okapi lemur gecko"])
def test_a_common_word_counts_in_titles_and_details_only_as_before(corpus, monkeypatch, query):
    """A word too common to list keeps its standalone meaning: never the restricted check the
    multiword search uses for common words."""
    monkeypatch.setattr(session_index, "ROWS_COMMON_MAX", 2)  # okapi is in 4 messages
    rows = _rows(corpus)
    got = session_index.partial(query, rows)
    assert got == _oracle(query, rows)
    assert all("okapi" not in held for _r, held in got)


def test_the_route_answers_partial_from_one_listing_per_word(corpus, monkeypatch):
    rows = _rows(corpus)
    want = _oracle("okapi tapir llama", rows)
    seen = _traced(monkeypatch)
    search = _q(corpus, "okapi%20tapir%20llama", candidates="true")["search"]
    assert search["candidates"] == [r["id"] for r, _ in want]
    assert [(r["id"], r["held"]) for r in search["partial"]] == [
        (r["id"], held) for r, held in want[: session_index.PARTIAL_MAX]
    ]
    seen = [s for s in seen if not s.startswith("--")]  # FTS5's own internal statements
    listings = [s for s in seen if "select rowid as r from msg where msg match" in s]
    assert len(listings) == 3  # okapi, tapir, llama: each once
    assert sum("bm25(" in s for s in seen) == 2  # only the two words that were found
    assert sum(s.strip() == "begin" for s in seen) == 1  # one read transaction


def test_a_literal_hit_reads_no_bm25_for_partial(corpus, monkeypatch):
    seen = _traced(monkeypatch)
    page = _q(corpus, "okapi%20tapir", candidates="true")
    assert [s["id"] for s in page["sessions"]] == [K1]
    assert "partial" not in page["search"]
    assert not any("bm25(" in s for s in seen if not s.startswith("--"))


def test_a_pass_replacing_a_session_between_listing_and_bm25_is_never_seen(corpus, monkeypatch):
    """The listings and the bm25 reads are one snapshot: a session re-indexed (new rowids) between
    them is answered wholly from the first, never through spans of the second."""
    rows = _rows(corpus)
    want = session_index.partial("okapi tapir llama", rows)
    real = session_index._term_keys
    fired = []

    def replace_then_score(con, term, limit, within=None, **kw):
        if kw.get("listed") and not fired:
            fired.append(term)
            _say(_file(corpus, K1), ("user", "more words, no animals"))
            session_index.refresh_pass(list(engines.scan_all()))
        return real(con, term, limit, within, **kw)

    monkeypatch.setattr(session_index, "_term_keys", replace_then_score)
    got = session_index.partial("okapi tapir llama", rows)
    assert fired and got == want
