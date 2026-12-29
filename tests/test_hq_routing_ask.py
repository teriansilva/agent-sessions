"""HQ asks once when unsure where work goes (#2728, epic #2494 P2), slice 2.

* ``ask_where`` ends the turn on ONE routing question in plain words (no buttons, no card): 1–3
  projects by this turn's indexes, named in the question, the topic it would be remembered under,
  and the files of THIS message that go with the answer. An archived project, a repeated index or
  an index from no read is refused.
* The Commander's next message answers it. It carries those files into the answer turn
  (``carried``): the answer turn hands them on by index, as if they were attached to it. A file that
  is gone or secret now is dropped by name; nothing is claimed twice.
* The server matches the written answer to ONE of the projects (``hq_routing.match_reply``) and that
  project learns the topic (``projects.learn``): once, moved off any other project, never for an
  answer naming none, two, or a negation, never from an in-process call.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid

import pytest

from agent_sessions import (
    ask_attachments,
    ask_orchestrator,
    ask_store,
    hq_handoff_files,
    hq_routing,
    projects,
)
from agent_sessions.routes import upload
from test_ask_orchestrator import (  # noqa: F401 — fixtures are used by name
    App,
    ai,
    answer,
    app,
    call,
)


def _make(tmp_path, name: str) -> str:
    folder = tmp_path / name
    folder.mkdir()
    return projects.create(name, folders=[str(folder)], default_folder=str(folder)).id


def _index(pid: str) -> int:
    rows = ask_orchestrator._project_rows()
    return next(i for i, r in enumerate(rows) if r["id"] == pid)


@pytest.fixture
def two(tmp_path):
    return _make(tmp_path, "Rental house"), _make(tmp_path, "Taxes")


def _publish(cid: str, name: str, data: bytes = b"amount 120 EUR\n", **kw) -> str:
    aid = ask_attachments.new_aid()
    ask_attachments.publish(cid, aid, name, data, **kw)
    return aid


def _ask_where(ai, pids, n_files=2, **extra):
    args = {
        "about": "utility bills",
        "question": "Which project do these bills go to?",
        "project_indexes": [_index(p) for p in pids],
        "attachment_indexes": list(range(n_files)),
        **extra,
    }
    return ai(call("route_options", {}), call("ask_where", args), answer("never reached"))


def _asked(app: App, ai, pids, *, files=("bill-march.txt", "bill-april.txt"), **extra):
    cid = app.new()
    aids = [_publish(cid, n) for n in files]
    _ask_where(ai, pids, len(files), **extra)
    r = app.ask(cid, "", attachments=aids)
    assert r.status_code == 200, r.text
    return cid, aids, r.json()["turn"]


def _tool_error(cid: str) -> str | None:
    (tool,) = [r for r in ask_store.read(cid) if r["type"] == "tool" and r["name"] == "ask_where"]
    return tool["meta"].get("error")


def _reply(app: App, cid: str, text: str, turn_id: str | None = None):
    """The Commander's next plain message: no question id, no option, no flag."""
    return app.c.post(
        f"/api/ask/conversations/{cid}/message",
        json={"turn_id": turn_id or str(uuid.uuid4()), "text": text},
        headers=app.hdr,
    )


# ---- the question -------------------------------------------------------------------------------


def test_the_question_is_plain_words_naming_the_projects_and_the_files(app, ai, two):
    rent, taxes = two
    cid, aids, turn = _asked(app, ai, [rent, taxes])
    ask = turn["ask"]
    assert ask["options"] == []  # no buttons: the Commander writes back
    assert "Rental house" in ask["question"] and "Taxes" in ask["question"]
    assert ask["allow_text"] is True and ask["answered"] is False
    route = ask["route"]
    assert route["about"] == "utility bills"
    assert [p["id"] for p in route["projects"]] == [rent, taxes]
    assert route["files"] == ["bill-march.txt", "bill-april.txt"]
    (q,) = [r for r in ask_store.read(cid) if r["type"] == "question"]
    assert q["route"]["files"] == aids  # ids stored, only names shown


@pytest.mark.parametrize(
    "extra, code",
    [
        ({"project_indexes": []}, "bad_arguments"),
        ({"project_indexes": [0, 0]}, "bad_arguments"),
        ({"project_indexes": [99]}, "bad_index"),
        ({"attachment_indexes": [5]}, "bad_index"),
        ({"about": "x" * 61}, "bad_arguments"),
    ],
)
def test_a_question_hq_may_not_ask_is_refused(app, ai, two, extra, code):
    cid = app.new()
    _publish(cid, "bill.txt")
    args = {
        "about": "utility bills",
        "question": "Which project?",
        "project_indexes": [_index(p) for p in two],
        "attachment_indexes": [0],
        **extra,
    }
    ai(call("route_options", {}), call("ask_where", args), answer("I could not ask."))
    aids = [a for a, _s, _m in ask_attachments.list_blobs(cid)]
    turn = app.ask(cid, "", attachments=aids).json()["turn"]
    assert turn["ask"] is None
    assert _tool_error(cid) == code


def test_an_archived_project_is_never_offered(app, ai, two):
    rent, taxes = two
    projects.update(taxes, archived=True)
    cid = app.new()
    script = ai(
        call("route_options", {}),
        call(
            "ask_where",
            {"about": "bills", "question": "Where?", "project_indexes": [_index(taxes)]},
        ),
        answer("Taxes is archived."),
    )
    turn = app.ask(cid, "where do bills go").json()["turn"]
    assert turn["ask"] is None and len(script.bodies) == 3


def test_ask_where_needs_a_read_of_the_projects_first(app, ai, two):
    ai(
        call("ask_where", {"about": "bills", "question": "Where?", "project_indexes": [0]}),
        answer("ok"),
    )
    cid = app.new()
    turn = app.ask(cid, "where do bills go").json()["turn"]
    assert turn["ask"] is None
    assert _tool_error(cid) == "not_listed"


# ---- the answer ---------------------------------------------------------------------------------


def test_the_answer_carries_the_files_and_remembers_the_topic(app, ai, two):
    rent, taxes = two
    cid, aids, turn = _asked(app, ai, [rent, taxes])
    script = ai(answer("Handing them to Rental house."))
    r = _reply(app, cid, "the rental house, please")
    assert r.status_code == 200, r.text
    got = r.json()["turn"]
    assert got["question"] == "the rental house, please"
    assert got["answers"] == turn["ask"]["question_id"]  # the plain message answered it
    assert [a["id"] for a in got["carried"]] == aids
    assert got["route"] == {"project": rent, "remembered": True, "dropped": []}
    content = script.bodies[0]["messages"][-1]["content"]
    assert 'picked the project "Rental house" for utility bills' in content
    assert "bill-march.txt" in content and "amount 120 EUR" in content  # the files ride along
    assert [e["about"] for e in projects.load()[rent].learned] == ["utility bills"]
    asked = app.get(cid)["turns"][0]["ask"]
    assert asked["answered"] is True
    assert asked["route"]["outcome"] == {"project_id": rent, "remembered": True, "dropped": []}
    # Nothing is claimed twice: the answer turn's files are carried, never `attachments`.
    recs = ask_store.read(cid)
    claimed = [a["id"] for r in recs for a in r.get("attachments") or []]
    assert sorted(claimed) == sorted(aids)


def test_the_answer_turn_hands_the_carried_files_on_and_p1_copies_them(app, ai, two):
    rent, _taxes = two
    cid, aids, turn = _asked(app, ai, [rent])
    ai(answer("ok"))
    r = _reply(app, cid, "Rental house")
    assert r.status_code == 200, r.text
    # The answer turn's files are the carried ones, in the question's order, so P1's selection
    # resolves attachment_indexes against them and its copy hands the same bytes to a session.
    carried = r.json()["turn"]["carried"]
    files = hq_handoff_files.select(carried, [0, 1])
    assert [f["id"] for f in files] == aids
    copies = hq_handoff_files.copy_for_session(
        cid, files, pid="0123abcd" * 4, claimed_at=1_765_000_000
    )
    assert len(copies) == 2
    fd, _st = upload.open_upload(copies[0])
    with os.fdopen(fd, "rb") as fh:
        assert fh.read() == b"amount 120 EUR\n"
    hq_handoff_files.discard_copies(copies)


def test_a_repeated_answer_learns_once(app, ai, two):
    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    ai(answer("ok"))
    tid = str(uuid.uuid4())
    first = _reply(app, cid, "rental", tid)
    (entry,) = projects.load()[rent].learned
    again = _reply(app, cid, "rental", tid)
    assert first.status_code == again.status_code == 200
    assert again.json()["turn"]["turn_id"] == tid
    assert projects.load()[rent].learned == (entry,)  # the same entry, not written again


def test_a_routing_question_has_no_option_to_pick(app, ai, two):
    cid, _aids, turn = _asked(app, ai, list(two))
    r = app.c.post(
        f"/api/ask/conversations/{cid}/message",
        json={"turn_id": str(uuid.uuid4()), "answers": turn["ask"]["question_id"], "option": 0},
        headers=app.hdr,
    )
    assert r.status_code == 422 and "not one the question offered" in r.json()["detail"]
    assert all(p.learned == () for p in projects.load().values())


@pytest.mark.parametrize(
    "said",
    [
        "neither, keep them",  # a negation is never a pick
        "not the rental house",
        "the garden one",  # names no project
        "rental house or taxes, you decide",  # names two
    ],
)
def test_an_answer_naming_no_one_project_remembers_nothing(app, ai, two, said):
    rent, taxes = two
    cid, aids, turn = _asked(app, ai, [rent, taxes])
    ai(answer("ok"))
    r = _reply(app, cid, said)
    assert r.status_code == 200, r.text
    got = r.json()["turn"]
    assert got["answers"] == turn["ask"]["question_id"]
    assert got["route"] == {"project": None, "remembered": False, "dropped": []}
    assert [a["id"] for a in got["carried"]] == aids  # the files still come back to HQ
    assert projects.load()[rent].learned == () and projects.load()[taxes].learned == ()


@pytest.mark.parametrize(
    "said, picked",
    [
        ("Rental house", 0),
        ("taxes!", 1),
        ("put it under RENTAL", 0),
        ("1", None),
        ("", None),
        ("no", None),
        ("house taxes", None),
    ],
)
def test_the_server_matches_the_written_answer(said, picked):
    offered = [{"id": "p-1", "name": "Rental house"}, {"id": "p-2", "name": "Taxes"}]
    assert hq_routing.match_reply(said, offered) == picked


def test_only_the_open_question_is_answered_by_the_next_message(app, ai, two):
    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    ai(answer("ok"))
    assert _reply(app, cid, "rental").json()["turn"]["answers"] == turn["ask"]["question_id"]
    ai(answer("ok"))
    later = _reply(app, cid, "rental again").json()["turn"]
    assert later["answers"] is None and later.get("route") is None  # answered once, then plain


def test_a_message_with_only_files_never_answers_the_question(app, ai, two):
    rent, _taxes = two
    cid, _aids, _turn = _asked(app, ai, [rent])
    more = _publish(cid, "bill-may.txt")
    ai(answer("ok"))
    r = app.ask(cid, "", attachments=[more])
    assert r.status_code == 200, r.text  # never "the answer is empty"
    got = r.json()["turn"]
    assert got["answers"] is None and got.get("route") is None
    assert projects.load()[rent].learned == ()


def test_a_message_that_lost_the_race_to_answer_is_an_ordinary_one(app, ai, two, monkeypatch):
    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    qid = turn["ask"]["question_id"]
    ai(answer("ok"))
    assert _reply(app, cid, "rental").json()["turn"]["answers"] == qid
    # This message's first read still saw the question open: another tab answered it meanwhile.
    monkeypatch.setattr(ask_orchestrator, "_open_route_question", lambda records: qid)
    ai(answer("ok"))
    r = _reply(app, cid, "and the taxes one?")
    assert r.status_code == 200, r.text  # never "that question was already answered"
    got = r.json()["turn"]
    assert got["answers"] is None and got.get("route") is None


def test_a_project_archived_meanwhile_is_named_by_no_answer(app, ai, two):
    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    projects.update(rent, archived=True)
    ai(answer("ok"))
    r = _reply(app, cid, "Rental house")
    assert r.status_code == 200, r.text  # the Commander's message is never refused for it
    assert r.json()["turn"]["route"]["project"] is None
    assert projects.load()[rent].learned == ()


def test_a_file_secret_or_gone_now_is_dropped_by_name(app, ai, two, monkeypatch):
    rent, _taxes = two
    cid, aids, turn = _asked(app, ai, [rent], files=("a.txt", "bill-march.txt", "bill-april.txt"))
    real = ask_attachments.read_secret
    monkeypatch.setattr(
        ask_attachments, "read_secret", lambda c, a: True if a == aids[2] else real(c, a)
    )
    (ask_attachments.attachments_dir(cid) / aids[1]).unlink()  # gone from disk
    ai(answer("ok"))
    r = _reply(app, cid, "rental")
    got = r.json()["turn"]
    assert [a["id"] for a in got["carried"]] == [aids[0]]
    assert got["route"]["dropped"] == ["bill-march.txt", "bill-april.txt"]


def test_a_second_question_from_an_answer_turn_keeps_the_carried_files(app, ai, two):
    rent, taxes = two
    cid, aids, turn = _asked(app, ai, [rent, taxes])
    # An answer naming no project: the files come back to HQ, which asks again with the same two
    # files, now the answer turn's carried ones.
    _ask_where(ai, [rent], 2, about="utility contracts")
    r = _reply(app, cid, "hm, neither")
    assert r.status_code == 200, r.text
    second = r.json()["turn"]
    assert [a["id"] for a in second["carried"]] == aids
    assert second["ask"]["route"]["files"] == ["bill-march.txt", "bill-april.txt"]
    ai(answer("ok"))
    r = _reply(app, cid, "rental house then")
    assert r.status_code == 200, r.text
    got = r.json()["turn"]
    assert got["answers"] == second["ask"]["question_id"]
    assert [a["id"] for a in got["carried"]] == aids  # both still go, none silently lost
    assert got["route"]["project"] == rent and got["route"]["dropped"] == []


def test_an_answer_that_could_not_be_stored_learns_nothing(app, ai, two, monkeypatch):
    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    before = ask_store.read(cid)

    async def refused(cid, *records):
        raise OSError("no space left on device")

    monkeypatch.setattr(ask_orchestrator, "_append", refused)
    ai(answer("ok"))
    try:
        r = _reply(app, cid, "Rental house")
        assert r.status_code >= 500
    except OSError:
        pass  # the test client re-raised the server's error: the same outcome
    assert ask_store.read(cid) == before  # the question is still open
    assert projects.load()[rent].learned == ()  # and nothing was learned before the append


def test_a_queued_answer_that_could_not_be_stored_learns_nothing(app, ai, two, monkeypatch):
    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    text, answering = ask_orchestrator._resolve_answer(
        ask_store.read(cid), "Rental house", turn["ask"]["question_id"], None
    )

    def refused(cid, decide):
        decide(ask_store.read(cid))  # admitted as far as the store, then the write fails
        raise OSError("no space left on device")

    monkeypatch.setattr(ask_store, "append_if", refused)
    with pytest.raises(OSError):
        asyncio.run(
            ask_orchestrator._enqueue(
                cid,
                str(uuid.uuid4()),
                text,
                ask_store.question_digest(text),
                answering=answering,
                contact="off",
                via=None,
                attachments=None,
                commander=True,
            )
        )
    assert projects.load()[rent].learned == ()


def test_remember_interrupted_after_the_append_is_settled_by_the_next_message(
    app, ai, two, monkeypatch
):
    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    real, calls = projects.learn, []

    def learn(*a, **k):
        calls.append(a)
        if len(calls) == 1:
            raise OSError("the project store is busy")  # the process stopped here, say
        return real(*a, **k)

    monkeypatch.setattr(projects, "learn", learn)
    ai(answer("ok"))
    r = _reply(app, cid, "Rental house")
    assert r.status_code == 200, r.text
    assert r.json()["turn"]["route"]["remembered"] is False  # nothing claimed that did not happen
    assert projects.load()[rent].learned == ()
    assert not [x for x in ask_store.read(cid) if x["type"] == "learned"]
    # The next admission in the conversation settles it, once, under the answer's own time.
    ai(answer("you're welcome"))
    assert app.ask(cid, "thanks").status_code == 200
    (learned,) = [x for x in ask_store.read(cid) if x["type"] == "learned"]
    assert learned["remembered"] is True
    (entry,) = projects.load()[rent].learned
    answer_ts = next(x["ts"] for x in ask_store.read(cid) if x.get("answers"))
    assert entry["at"] == answer_ts
    asked = app.get(cid)["turns"][0]["ask"]
    assert asked["route"]["outcome"]["remembered"] is True
    assert hq_routing.settle_remember(cid) == {}  # nothing left to settle


def _aid(n: int) -> str:
    return f"{'c' * 32}:t-{n}"


def _learned(pid: str) -> list[str]:
    return [e["about"] for e in projects.load()[pid].learned]


def test_an_older_answer_never_overrides_a_newer_one(tmp_path):
    rent, taxes = _make(tmp_path, "rent"), _make(tmp_path, "taxes")
    assert projects.learn(taxes, "utility bills", answer_id=_aid(2), at=2_000.0) == projects.LEARNED
    (newer,) = projects.load()[taxes].learned
    # Settled late, an older answer changes nothing.
    assert projects.learn(rent, "utility bills", answer_id=_aid(1), at=1_000.0) == (
        projects.SUPERSEDED
    )
    assert _learned(rent) == []
    # The same answer again is applied once.
    assert projects.learn(taxes, "utility bills", answer_id=_aid(2), at=2_000.0) == (
        projects.ALREADY
    )
    assert projects.load()[taxes].learned == (newer,)


def test_learning_moves_a_topic_and_keeps_its_id(tmp_path):
    rent, taxes = _make(tmp_path, "rent"), _make(tmp_path, "taxes")
    projects.learn(rent, "Utility  bills", answer_id=_aid(1))
    (first,) = projects.load()[rent].learned
    assert first["about"] == "Utility bills"
    projects.learn(rent, "utility bills", answer_id=_aid(2))
    (again,) = projects.load()[rent].learned
    assert again["id"] == first["id"]
    # The newer answer wins: moved, never on both.
    projects.learn(taxes, "UTILITY BILLS", answer_id=_aid(3))
    assert _learned(rent) == [] and _learned(taxes) == ["UTILITY BILLS"]
    for i in range(projects.LEARNED_MAX + 2):
        projects.learn(taxes, f"topic {i}", answer_id=_aid(10 + i))
    learned = projects.load()[taxes].learned
    assert len(learned) == projects.LEARNED_MAX and learned[0]["about"] == "topic 13"
    projects.update(taxes, archived=True)
    with pytest.raises(projects.ProjectError):
        projects.learn(taxes, "more", answer_id=_aid(99))


def test_a_forget_is_never_undone_by_settling_an_answer_again(app, ai, two, monkeypatch):
    """The window review 10010 found: the project learned the topic, the answer's receipt was
    not written, the Commander forgot the topic, and the next admission settles the answer."""
    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    real = ask_store.append

    def no_receipt(c, *records):
        if any(r.get("type") == "learned" for r in records):
            raise OSError("the process stopped here, say")
        return real(c, *records)

    monkeypatch.setattr(ask_store, "append", no_receipt)
    ai(answer("ok"))
    r = _reply(app, cid, "Rental house")
    assert r.status_code == 200, r.text
    assert _learned(rent) == ["utility bills"]  # learned, but no receipt
    assert not [x for x in ask_store.read(cid) if x["type"] == "learned"]
    (entry,) = projects.load()[rent].learned
    assert projects.update(rent, forget_learned=entry["id"]).learned == ()  # the Forget
    monkeypatch.setattr(ask_store, "append", real)
    ai(answer("you're welcome"))
    assert app.ask(cid, "thanks").status_code == 200  # the next admission settles the answer
    assert _learned(rent) == []  # still forgotten
    (receipt,) = [x for x in ask_store.read(cid) if x["type"] == "learned"]
    assert receipt["remembered"] is True  # it was remembered, then forgotten by the Commander


def test_an_answer_older_than_a_forget_never_brings_the_topic_back(tmp_path):
    rent = _make(tmp_path, "rent")
    projects.learn(rent, "utility bills", answer_id=_aid(2), at=time.time())
    (entry,) = projects.load()[rent].learned
    projects.update(rent, forget_learned=entry["id"])
    # An answer from before the Forget, settled only now (it never got as far as the store).
    assert projects.learn(rent, "Utility bills", answer_id=_aid(1), at=time.time() - 60) == (
        projects.SUPERSEDED
    )
    assert _learned(rent) == []
    # A new answer after the Forget is the Commander's newer choice.
    assert projects.learn(rent, "utility bills", answer_id=_aid(3)) == projects.LEARNED
    assert _learned(rent) == ["utility bills"]


def test_an_answer_too_old_to_tell_apart_is_refused(tmp_path, monkeypatch):
    rent = _make(tmp_path, "rent")
    monkeypatch.setattr(projects, "LEARN_LOG_MAX", 2)
    for n in range(3):  # the oldest receipt drops and raises the floor to its time
        projects.learn(rent, f"topic {n}", answer_id=_aid(n), at=1_000.0 + n)
    assert projects.learn(rent, "topic 0", answer_id=_aid(0), at=1_000.0) == projects.UNKNOWN
    assert projects.learn(rent, "late", answer_id=_aid(7), at=999.0) == projects.UNKNOWN
    assert "late" not in _learned(rent)
    assert projects.learn(rent, "fresh", answer_id=_aid(8), at=1_010.0) == projects.LEARNED


def test_hq_itself_never_answers_its_own_question(app, ai, two, monkeypatch):
    from agent_sessions import asgi_call

    rent, _taxes = two
    cid, _aids, turn = _asked(app, ai, [rent])
    monkeypatch.setattr(asgi_call, "in_process", lambda scope: True)
    ai(answer("ok"))
    got = _reply(app, cid, "Rental house").json()["turn"]
    assert got["answers"] is None and got.get("route") is None  # a plain message, never an answer
    assert projects.load()[rent].learned == ()


def test_the_store_refuses_a_malformed_route():
    tid = str(uuid.uuid4())
    good = {
        "type": "question",
        "turn_id": tid,
        "question_id": str(uuid.uuid4()),
        "question": "Where?",
        "options": [],
        "route": {"about": "bills", "projects": [{"id": "p-0a1b2c3d", "name": "A"}], "files": []},
    }
    assert ask_store._admit(good, [])["route"]["projects"][0]["color"] == ""
    for bad in (
        {"projects": []},
        {"projects": [{"id": "../etc", "name": "A"}]},
        {"projects": [{"id": "", "name": "A"}]},
        {"projects": [{"id": "p-0a1b2c3d", "name": "A", "color": "red"}]},
        {"files": ["not-an-id"]},
    ):
        rec = json.loads(json.dumps(good))
        rec["route"].update(bad)
        with pytest.raises(ValueError):
            ask_store._admit(rec, [])
