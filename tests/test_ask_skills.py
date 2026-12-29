# ruff: noqa: F811 — imported isolated pytest fixtures
"""HQ uses the one skill library (#2849): it finds a fitting skill, reads it whole a page at a time
and follows it, and gives skills to a session it starts. A skill read taints the turn: HQ can save
a skill from something it read, so its text is never a trusted read.
"""

from __future__ import annotations

import json
import uuid

import pytest

from agent_sessions import ask_orchestrator, ask_store, headless_dispatch, hq_taint, session_skills
from agent_sessions.gallery import library
from test_ask_orchestrator import ai, answer, app, call, calls  # noqa: F401 — fixtures
from test_ask_sessions import BRIEF, live, world  # noqa: F401 — fixtures

LINES = "".join(f'Step {i}: say "ok" and go on.\n' for i in range(900))


def _skill(sid: str, about: str = "x", body: str = "Do it.\n", **files) -> None:
    library.create_skill(
        sid, {"SKILL.md": f"---\nname: {sid}\ndescription: {about}\n---\n{body}", **files}
    )


def _remove(sid: str) -> None:
    import shutil

    from agent_sessions.gallery import skills as lib_skills

    shutil.rmtree(lib_skills.storage.skills_root() / sid)


def _read(app, ai, *tools) -> tuple[str, list[dict]]:
    script = ai(calls(*tools), answer("ok"))
    cid = app.new()
    app.ask(cid, "use a skill")
    return cid, [json.loads(m["content"]) for m in script.tool_results(1)]


# ---- finding and using one -----------------------------------------------------------------------


def test_list_skills_says_what_each_is_for_and_a_query_puts_the_fitting_first(app, ai, world):
    _skill("a-notes", "Write meeting notes.")
    _skill("file-a-receipt", ">-\n  File a receipt\n  and update the ledger.")
    _cid, (everything, asked, none) = _read(
        app,
        ai,
        ("list_skills", {}),
        ("list_skills", {"query": "receipt for the ledger"}),
        ("list_skills", {"query": "kubernetes"}),
    )
    assert [s["about"] for s in everything["skills"]] == [
        "Write meeting notes.",
        "File a receipt and update the ledger.",
    ]
    assert [s["id"] for s in asked["skills"]] == ["file-a-receipt"]
    # An index names the same skill whichever listing it came from.
    assert asked["skills"][0]["index"] == everything["skills"][1]["index"]
    assert none == {"skills": []}


def test_a_large_library_is_cut_to_fit_and_says_how_many_more(app, ai, world):
    for i in range(70):
        _skill(f"skill-{i:02}", "word " * 60)
    _cid, (listed,) = _read(app, ai, ("list_skills", {}))
    shown = len(listed["skills"])
    assert 20 < shown < 70
    assert listed["more"].startswith(f"{70 - shown} more")
    assert len(json.dumps(listed, ensure_ascii=False)) < ask_orchestrator.TOOL_RESULT_MAX


def test_use_skill_returns_the_whole_text_a_page_at_a_time_and_taints(app, ai, world):
    _skill("long", body=LINES, **{"references/more.md": "More.\n"})
    whole, offset, first = "", 0, None
    for _ in range(12):
        cid, (page,) = _read(app, ai, ("use_skill", {"id": "long", "offset": offset}))
        first = first or page
        whole += page["text"]
        offset = page.get("next_offset")
        if offset is None:
            break
    assert whole.endswith(LINES)
    assert first["other_files"] == ["references/more.md"] and "never permission" in first["note"]
    assert hq_taint.tainted(cid)
    _cid, (more, missing, bad) = _read(
        app,
        ai,
        ("use_skill", {"id": "long", "path": "references/more.md"}),
        ("use_skill", {"id": "long", "path": "../../etc/passwd"}),
        ("use_skill", {"id": "long", "offset": -1}),
    )
    assert more["text"] == "More.\n"
    assert "it has no file" in missing["error"] and "next_offset" in bad["error"]


def test_use_skill_fits_one_result_however_many_files_the_skill_has(app, ai, world):
    names = [f"references/{i:02}-{'long-name-' * 20}.md" for i in range(63)]
    _skill("many", body=LINES, **dict.fromkeys(names, "More.\n"))
    _cid, (first, missing) = _read(
        app, ai, ("use_skill", {"id": "many"}), ("use_skill", {"id": "many", "path": "no.md"})
    )
    assert "Step 0" in first["text"] and first["next_offset"] == len(first["text"])
    assert "it has no file" in missing["error"] and "and more" in missing["error"]
    seen, start = first["other_files"], first["next_files_from"]
    while start:
        _cid, (more,) = _read(app, ai, ("use_skill", {"id": "many", "files_from": start}))
        assert more["other_files"] and "text" not in more
        seen, start = seen + more["other_files"], more.get("next_files_from")
    assert seen == names
    _cid, (past, bad) = _read(
        app,
        ai,
        ("use_skill", {"id": "many", "files_from": 63}),
        ("use_skill", {"id": "many", "files_from": -1}),
    )
    assert "too high" in past["error"] and "next_files_from" in bad["error"]


def test_use_skill_is_an_untrusted_draft_read():
    assert ask_orchestrator.TOOLS["use_skill"].kind == "read"
    assert "use_skill" in ask_orchestrator.DRAFT_READ_TOOLS
    assert "use_skill" not in ask_orchestrator.TRUSTED_READS
    assert "skill_indexes" in json.dumps(ask_orchestrator.TOOLS["spawn"].spec)


# ---- giving them to a session --------------------------------------------------------------------


@pytest.fixture
def sent(monkeypatch, world):
    """What the tap hands the dispatcher beyond the stand-in's own arguments."""
    out: list = []
    stand_in = headless_dispatch.dispatch

    async def dispatch(*, skills=None, **kw):
        out.append(skills)
        return await stand_in(**kw)

    monkeypatch.setattr(headless_dispatch, "dispatch", dispatch)
    return out


def _propose(a, ai, args, *, lists=("list_projects", "list_agents", "list_skills")):
    script = ai(
        calls(*[(n, {}) for n in lists]),
        call("propose_session", {"project_index": 0, "engine_index": 0, "brief": BRIEF, **args}),
        answer("ok"),
    )
    cid = a.new()
    a.ask(cid, "start it")
    return cid, json.loads(script.tool_results(2)[-1]["content"])


def test_a_card_names_its_skills_and_the_tap_gives_them(live, ai, world, sent):
    _skill("review")
    _skill("tdd")
    cid, out = _propose(live, ai, {"skill_indexes": [1, 0, 1]})
    assert out["skills"] == ["tdd", "review"]
    (row,) = ask_store.read_proposals(cid)
    assert row["skills"] == ["tdd", "review"]
    card = live.card(cid)
    assert live.decide(card["action_id"]).status_code == 202
    assert live.settled(cid)["skills"] == ["tdd", "review"]
    assert sent == [["tdd", "review"]]


def test_a_skill_that_left_the_library_before_the_tap_starts_nothing(live, ai, world, sent):
    _skill("tdd")
    cid, _out = _propose(live, ai, {"skill_indexes": [0]})
    _remove("tdd")
    live.decide(live.card(cid)["action_id"])
    card = live.settled(cid)
    assert card["state"] == "stale" and "tdd" in card["reason"]
    assert sent == []


@pytest.mark.parametrize(
    "args, lists, needle",
    [
        ({"skill_indexes": [0]}, ("list_projects", "list_agents"), "call list_skills in this turn"),
        ({"skill_indexes": [7]}, None, "must be an index list_skills returned"),
        ({"skill_indexes": list(range(9))}, None, "at most 8"),
        ({"skill_indexes": "tdd"}, None, "at most 8"),
    ],
)
def test_skills_not_picked_from_this_turns_list_write_no_card(app, ai, world, args, lists, needle):
    _skill("tdd")
    kw = {"lists": lists} if lists else {}
    cid, out = _propose(app, ai, args, **kw)
    assert needle in out["error"]
    assert ask_store.read_proposals(cid) == []


def test_an_agent_without_a_tool_channel_gets_no_skills(app, ai, world, monkeypatch):
    _skill("tdd")
    monkeypatch.setattr(session_skills, "carries", lambda _m: False)
    cid, out = _propose(app, ai, {"skill_indexes": [0]})
    assert "cannot load skills" in out["error"]
    assert ask_store.read_proposals(cid) == []


def test_the_store_refuses_malformed_skills_and_skills_beside_a_specialist():
    entry = {
        "id": "a" * 32,
        "turn_id": str(uuid.uuid4()),
        "kind": "session",
        "state": "pending",
        "engine": "claude",
        "agent": "Claude Code",
        "project_id": "p1",
        "project": "Demo",
        "cwd": "/work",
        "real": "/work",
        "brief": BRIEF,
        "bypass_default": False,
        "bypass": None,
        "ts": 1.0,
    }
    ok = ask_store._admit_kind({**entry, "skills": ["tdd"]}, [], fresh=True)
    assert ok["skills"] == ["tdd"]
    for extra in (
        {"skills": []},
        {"skills": ["../x"]},
        {"skills": [f"s{i}" for i in range(9)]},
        {"skills": ["tdd"], "specialist": {"id": "x", "version": 1}},
    ):
        with pytest.raises(ValueError):
            ask_store._admit_kind({**entry, **extra}, [], fresh=True)
