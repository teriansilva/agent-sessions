"""One Save of the canvas (#3033): what it says it changes, and what it writes.

Every case runs against the real stores: the automations store, the playbook library and a playbook
applied to a project through the real lifecycle (`sortie_fixture`)."""

from __future__ import annotations

import copy
import threading

import pytest
from fastapi.testclient import TestClient

import sortie_fixture as fx
from agent_sessions import automations as model
from agent_sessions import automations_store as store
from agent_sessions import flow_changes as changes
from agent_sessions.main import create_app
from agent_sessions.playbooks import store as playbooks
from agent_sessions.routes import automations as routes
from test_playbook_review import setup  # noqa: F401 — the fixture
from test_run_playbook import (  # noqa: F401 — the fixtures
    _action,
    _config,
    _made,
    api,
    world,
)

OP = "11111111-2222-3333-4444-555555555555"
DAILY = model.validate_trigger(
    {"kind": "schedule", "cadence": {"kind": "daily", "time": "07:00"}, "tz": "UTC"}
)


def _start(pid: str, name: str = "By hand", **policy) -> dict:
    return {**_config(_action(pid), **policy), "name": name}


def _files(title: str = "Review") -> dict:
    out = fx.files()
    out["flows/review.toml"] = out["flows/review.toml"].replace(
        'title = "Review"\n', f'title = "{title}"\n'
    )
    return out


def _pb(title: str) -> dict:
    return {
        "id": fx.PB,
        "revision": playbooks.get_playbook(fx.PB)["revision"],
        "files": _files(title),
    }


def _change(aid: str, **config) -> dict:
    row = store.get(aid)
    cfg = {k: copy.deepcopy(row["config"][k]) for k in ("name", "trigger", "action", "policy")}
    return {"op": "change", "id": aid, "revision": row["revision"], "config": {**cfg, **config}}


def _request(draft: dict, answers: dict | None = None, op: str = OP) -> dict:
    return {
        **draft,
        "digest": changes.review(draft)["digest"],
        "operation_id": op,
        "answers": answers or {},
    }


def _states(out: dict) -> dict:
    return {i["name"]: i["state"] for i in out["items"]}


def _revision() -> str:
    return playbooks.get_playbook(fx.PB)["revision"]


# ---- what starts a playbook ----------------------------------------------------------------------


def test_the_starts_of_a_playbook_and_where_it_runs(world):  # noqa: F811
    aid = _made(_start(world["pid"]))
    routes._create(
        {
            "name": "Something else",
            "trigger": {"kind": "manual"},
            "action": {"kind": "tell_hq", "message": {"text": "Hello"}},
            "policy": {},
        }
    )
    out = changes.starts(fx.PB)
    assert [(s["flow_id"], s["project_id"], s["id"]) for s in out["starts"]] == [
        ("review", world["pid"], aid)
    ]
    assert out["projects"] == [{"id": world["pid"], "name": "Demo", "ready": True, "reason": None}]
    assert out["unreadable"] == 0
    playbooks.update_playbook(fx.PB, _revision(), _files("Look at it"))
    after = changes.starts(fx.PB)
    assert [s["id"] for s in after["starts"]] == [aid], "it still belongs here"
    assert after["projects"][0]["ready"] is False and after["projects"][0]["reason"]


def test_a_start_is_what_the_canvas_draws_and_no_more(world):  # noqa: F811
    aid = _made(_start(world["pid"]))
    (start,) = changes.starts(fx.PB)["starts"]
    assert start == {
        "id": aid,
        "name": "By hand",
        "flow_id": "review",
        "project_id": world["pid"],
        "revision": store.get(aid)["revision"],
        "enabled": True,
        "state": "enabled",
        "reapproval_reason": "",
        "trigger": {"kind": "manual"},
    }


def test_an_automation_that_cannot_be_read_is_counted(world):  # noqa: F811
    aid = _made(_start(world["pid"]))
    with store._tx() as con:
        con.execute("UPDATE automations SET config='{' WHERE id=?", (aid,))
    out = changes.starts(fx.PB)
    assert out["starts"] == [] and out["unreadable"] == 1


# ---- the review ----------------------------------------------------------------------------------


def test_a_review_writes_nothing_and_names_every_object(world):  # noqa: F811
    aid = _made(_start(world["pid"]))
    before, rev = store.list_all(), _revision()
    draft = {
        "playbook": _pb("Look at it"),
        "automations": [
            {"op": "create", "key": "n1", "config": _start(world["pid"], "Second")},
            _change(aid, trigger=DAILY),
        ],
    }
    out = changes.review(draft)
    assert store.list_all() == before and _revision() == rev
    new, changed, pb = out["items"]
    assert (new["op"], new["name"], new["enabled"], new["ask"]) == (
        "create",
        "Second",
        False,
        False,
    )
    assert new["lines"] and not new["added"]
    assert changed["added"] and changed["removed"] and changed["widened"]
    # The same save holds it, so there is nothing to ask: it is saved switched off.
    assert changed["forced_off"] and not changed["ask"]
    assert pb["flows"] == [
        {
            "id": "review",
            "title": "Review a pull request",
            "op": "change",
            "added": [],
            "changed": ["Look at it"],
            "removed": [],
        }
    ]
    assert not pb["other"]


def test_saving_steps_names_the_starts_it_holds(world):  # noqa: F811
    on = _made(_start(world["pid"], "Runs"))
    routes._create(_start(world["pid"], "Is off"))
    gone = _made(_start(world["pid"], "Removed here"))
    draft = {
        "playbook": _pb("Look at it"),
        "automations": [{"op": "remove", "id": gone, "revision": store.get(gone)["revision"]}],
    }
    assert [h["id"] for h in changes.review(draft)["held"]] == [on]


@pytest.mark.parametrize(
    "bad",
    [
        None,
        {},
        {"automations": []},
        {"playbook": {"id": "x"}},
        {"automations": [{"op": "enable", "id": "x", "revision": 1}]},
        {"automations": [{"op": ["create"]}]},
        {"automations": [{"op": "create", "key": "a", "config": {"enabled": True}}]},
        {"automations": [{"op": "change", "id": "a", "revision": True, "config": {}}]},
        {"automations": [{"op": "remove", "id": "a", "revision": 1}] * 2},
        {"automations": [{"op": "create", "key": "../a", "config": {}}]},
        {"playbook": None, "automations": [], "extra": 1},
    ],
)
def test_a_draft_that_is_not_one_is_refused(bad):
    with pytest.raises(model.AutomationError) as e:
        changes.review(bad)
    assert e.value.status == 422


# ---- the save ------------------------------------------------------------------------------------


def test_a_save_writes_the_reviewed_objects_and_a_new_start_is_off(world):  # noqa: F811
    old = routes._create(_start(world["pid"], "Old"))["id"]
    gone = routes._create(_start(world["pid"], "Gone"))["id"]
    draft = {
        "playbook": _pb("Look at it"),
        "automations": [
            {"op": "create", "key": "n1", "config": _start(world["pid"], "New")},
            _change(old, name="Renamed"),
            {"op": "remove", "id": gone, "revision": 1},
        ],
    }
    out = changes.save(_request(draft))
    assert out["saved"] and set(_states(out).values()) == {"saved"}
    rows = {r["name"]: r for r in store.list_all()}
    assert set(rows) == {"New", "Renamed"}
    assert not any(r["enabled"] for r in rows.values())
    assert _revision() == playbooks.tree_from_files(_files("Look at it")).digest()
    assert [p["ready"] for p in out["projects"]] == [False], "the project needs the new version"


def test_one_that_is_on_and_may_do_more_needs_an_answer(world):  # noqa: F811
    aid = _made(_start(world["pid"]))
    draft = {"automations": [_change(aid, trigger=DAILY)]}
    before = store.get(aid)
    with pytest.raises(changes.Changed) as e:
        changes.save(_request(draft))
    assert e.value.extra["review"]["items"][0]["ask"] and store.get(aid) == before
    out = changes.save(_request(draft, {aid: "keep"}))
    row = store.get(aid)
    assert out["saved"] and row["enabled"] and row["config"]["trigger"] == DAILY
    assert row["consented_scope"] == model.scope_of(row["config"], row["pins"])


def test_answered_off_it_is_changed_and_off_in_one_step(world):  # noqa: F811
    aid = _made(_start(world["pid"]))
    receipt = store.get(aid)["consented_scope"]
    draft = {"automations": [_change(aid, trigger=DAILY)]}
    changes.save(_request(draft, {aid: "off"}))
    row = store.get(aid)
    assert not row["enabled"] and row["config"]["trigger"] == DAILY
    assert row["revision"] == draft["automations"][0]["revision"] + 1, "one write"
    assert row["consented_scope"] == receipt, "nothing was approved"


def test_a_change_that_allows_no_more_asks_nothing(world):  # noqa: F811
    aid = _made(_start(world["pid"], max_runs_per_day=5))
    cfg = store.get(aid)["config"]
    draft = {"automations": [_change(aid, policy={**cfg["policy"], "max_runs_per_day": 2})]}
    assert not changes.review(draft)["items"][0]["ask"]
    assert changes.save(_request(draft))["saved"] and store.get(aid)["enabled"]


def test_one_stale_object_among_several_writes_nothing(world):  # noqa: F811
    a, b = (routes._create(_start(world["pid"], n))["id"] for n in "AB")
    draft = {
        "playbook": _pb("Look at it"),
        "automations": [_change(a, name="A2"), _change(b, name="B2")],
    }
    asked = _request(draft)
    routes._patch(b, {"name": "Elsewhere", "revision": 1})
    rev = _revision()
    with pytest.raises(changes.Changed) as e:
        changes.save(asked)
    assert _states(e.value.extra["review"])["B2"] == "changed"
    assert sorted(r["name"] for r in store.list_all()) == ["A", "Elsewhere"]
    assert _revision() == rev


def test_a_stale_playbook_writes_no_automation(world):  # noqa: F811
    asked = _request(
        {
            "playbook": _pb("Look at it"),
            "automations": [{"op": "create", "key": "n", "config": _start(world["pid"])}],
        }
    )
    fx.write_bundle(_files("Somebody else"))
    with pytest.raises(changes.Changed):
        changes.save(asked)
    assert store.list_all() == []


def test_the_digest_of_another_draft_is_refused(world):  # noqa: F811
    aid = routes._create(_start(world["pid"]))["id"]
    asked = _request({"automations": [_change(aid, name="Harmless")]})
    asked["automations"] = [_change(aid, trigger=DAILY)]
    with pytest.raises(changes.Changed):
        changes.save(asked)
    assert store.get(aid)["revision"] == 1


def test_a_refused_start_leaves_the_steps_unsaved(world, monkeypatch):  # noqa: F811
    draft = {
        "playbook": _pb("Look at it"),
        "automations": [
            {"op": "create", "key": f"n{i}", "config": _start(world["pid"], f"N{i}")}
            for i in range(3)
        ],
    }
    asked, rev, real, made = _request(draft), _revision(), store.create, []

    def create(config, *a, **k):
        if made:
            raise store.StoreError("the disk is full", status=503)
        made.append(1)
        return real(config, *a, **k)

    with monkeypatch.context() as m:
        m.setattr(store, "create", create)
        out = changes.save(asked)
    assert not out["saved"]
    assert _states(out) == {
        "N0": "saved",
        "N1": "failed",
        "N2": "not_tried",
        "Review playbook": "not_tried",
    }
    assert out["items"][1]["why"] == "the disk is full"
    assert _revision() == rev
    # The same request again ends at what was reviewed, and makes nothing twice.
    again = changes.save(asked)
    assert again["saved"] and sorted(r["name"] for r in store.list_all()) == ["N0", "N1", "N2"]
    assert _revision() != rev


class _Killed(BaseException):
    """The process went away: nothing after this line ran."""


@pytest.mark.parametrize("after", [1, 2, 3, 4])
def test_a_stop_after_any_write_is_finished_by_the_same_request(world, monkeypatch, after):  # noqa: F811
    on = _made(_start(world["pid"], "On"))
    off = routes._create(_start(world["pid"], "Off"))["id"]
    draft = {
        "playbook": _pb("Look at it"),
        "automations": [
            _change(on, trigger=DAILY),
            {"op": "create", "key": "n", "config": _start(world["pid"], "New")},
            {"op": "remove", "id": off, "revision": 1},
        ],
    }
    asked, real, done = _request(draft), changes._write, []

    def write(*a):
        out = real(*a)
        done.append(1)
        if len(done) == after:
            raise _Killed
        return out

    with monkeypatch.context() as m:
        m.setattr(changes, "_write", write)
        with pytest.raises(_Killed):
            changes.save(asked)
    assert not any(r["enabled"] for r in store.list_all())
    revisions = {r["id"]: r["revision"] for r in store.list_all()}
    store.reset_schema_cache_for_test()
    out = changes.save(asked)
    assert out["saved"] and set(_states(out).values()) == {"saved"}
    rows = {r["name"]: r for r in store.list_all()}
    assert set(rows) == {"On", "New"} and not any(r["enabled"] for r in rows.values())
    assert rows["On"]["config"]["trigger"] == DAILY
    assert all(
        rows_rev == revisions.get(r["id"], 1) for r in rows.values() for rows_rev in [r["revision"]]
    )
    assert _revision() == playbooks.tree_from_files(_files("Look at it")).digest()


def test_an_object_changed_after_a_partial_save_is_not_overwritten(world, monkeypatch):  # noqa: F811
    a, b = (routes._create(_start(world["pid"], n))["id"] for n in "AB")
    asked = _request({"automations": [_change(a, name="A2"), _change(b, name="B2")]})
    real, done = changes._write, []

    def write(*args):
        if done:
            raise _Killed
        done.append(1)
        return real(*args)

    with monkeypatch.context() as m:
        m.setattr(changes, "_write", write)
        with pytest.raises(_Killed):
            changes.save(asked)
    routes._patch(b, {"name": "Elsewhere", "revision": 1})
    with pytest.raises(changes.Changed) as e:
        changes.save(asked)
    assert _states(e.value.extra["review"]) == {"A2": "saved", "B2": "changed"}
    assert store.get(b)["name"] == "Elsewhere"


def test_a_repeat_changes_nothing_the_operator_did_since(world):  # noqa: F811
    """A lost answer, then the operator goes on working, then the same request arrives again."""
    aid = _made(_start(world["pid"]))
    asked = _request(
        {
            "automations": [
                _change(aid, trigger=DAILY),
                {"op": "create", "key": "n", "config": _start(world["pid"], "New")},
            ]
        },
        {aid: "keep"},
    )
    changes.save(asked)
    routes._simple(aid, "disable")
    new = next(r for r in store.list_all() if r["name"] == "New")
    routes._delete(new["id"], new["revision"])
    before = store.list_all()
    assert changes.save(asked)["saved"]
    assert store.list_all() == before, "it stays off, and the deleted one stays deleted"


def _aged(by: float) -> None:
    with store._tx() as con:
        con.execute("UPDATE automation_saves SET at=at-?", (by,))


@pytest.mark.parametrize("cleaned", [False, True], ids=["not cleaned up", "cleaned up"])
def test_a_repeat_after_its_receipts_expired_is_refused(world, cleaned):  # noqa: F811
    """Whether or not another save has cleaned up since: it never brings a deleted one back."""
    asked = _request(
        {"automations": [{"op": "create", "key": "n", "config": _start(world["pid"], "New")}]}
    )
    changes.save(asked)
    (new,) = store.list_all()
    routes._delete(new["id"], new["revision"])
    _aged(store.SAVES_KEEP_S + 60)
    if cleaned:
        store.begin_save("another-operation-1", {"request": "", "scopes": {}})
        assert store.save_of(OP) == ({}, frozenset())
    with pytest.raises(model.AutomationError) as e:
        changes.save(asked)
    assert e.value.extra["code"] == "expired" and store.list_all() == []


def test_an_unfinished_save_expires_too(world, monkeypatch):  # noqa: F811
    draft = {
        "automations": [
            {"op": "create", "key": k, "config": _start(world["pid"], k)} for k in ("a", "b")
        ]
    }
    asked, real = _request(draft), changes._write

    def write(*a):
        real(*a)
        raise _Killed

    with monkeypatch.context() as m:
        m.setattr(changes, "_write", write)
        with pytest.raises(_Killed):
            changes.save(asked)
    _aged(store.SAVES_KEEP_S + 60)
    with pytest.raises(model.AutomationError):
        changes.save(asked)
    assert [r["name"] for r in store.list_all()] == [
        "a"
    ], "what was saved stays, no more is written"


def test_cleaning_up_keeps_what_can_still_be_finished(world):  # noqa: F811
    asked = _request(
        {"automations": [{"op": "create", "key": "n", "config": _start(world["pid"], "New")}]}
    )
    changes.save(asked)
    _aged(store.SAVES_KEEP_S - 60)
    store.begin_save("another-operation-1", {"request": "", "scopes": {}})
    assert changes.save(asked)["saved"] and len(store.list_all()) == 1


def test_a_playbook_edited_after_a_lost_answer_keeps_that_edit(world):  # noqa: F811
    asked = _request({"playbook": _pb("Look at it"), "automations": []})
    changes.save(asked)
    playbooks.update_playbook(fx.PB, _revision(), _files("Mine"))
    mine = _revision()
    assert _states(changes.save(asked)) == {"Review playbook": "saved"} and _revision() == mine


def test_a_repeat_never_undoes_a_revert(world):  # noqa: F811
    """A to B by this save, back to A by the operator: the same request writes nothing."""
    before = _revision()
    asked = _request({"playbook": _pb("Look at it"), "automations": []})
    changes.save(asked)
    playbooks.update_playbook(fx.PB, _revision(), _files())
    assert _revision() == before
    assert _states(changes.save(asked)) == {"Review playbook": "saved"} and _revision() == before


def test_a_repeat_after_an_unnoted_write_never_undoes_a_revert(world, monkeypatch):  # noqa: F811
    """The process stopped after the exchange and before the note of it."""
    before = _revision()
    asked = _request({"playbook": _pb("Look at it"), "automations": []})

    def stop(*_a):
        raise _Killed

    with monkeypatch.context() as m:
        m.setattr(store, "playbook_written", stop)
        with pytest.raises(_Killed):
            changes.save(asked)
    written = _revision()
    assert written != before and changes.save(asked)["saved"] and _revision() == written
    playbooks.update_playbook(fx.PB, written, _files())
    with pytest.raises(changes.Changed):
        changes.save(asked)
    assert _revision() == before


def test_a_stop_before_the_playbook_was_replaced_is_finished(world, monkeypatch):  # noqa: F811
    before = _revision()
    asked = _request({"playbook": _pb("Look at it"), "automations": []})

    def stop(*_a, **_k):
        raise _Killed

    with monkeypatch.context() as m:
        m.setattr(playbooks, "_stage", stop)
        with pytest.raises(_Killed):
            changes.save(asked)
    assert _revision() == before and store.playbook_of(OP) is not None
    assert changes.save(asked)["saved"] and _revision() != before


def test_the_same_save_twice_at_once_never_undoes_a_revert(world, monkeypatch):  # noqa: F811
    """The second one looked before the first wrote, and writes after the operator's revert."""
    before = _revision()
    asked = _request({"playbook": _pb("Look at it"), "automations": []})
    real = changes._write

    def late(*a):
        with monkeypatch.context() as m:
            m.setattr(changes, "_write", real)
            changes.save(asked)
        playbooks.update_playbook(fx.PB, _revision(), _files())
        return real(*a)

    with monkeypatch.context() as m:
        m.setattr(changes, "_write", late)
        assert changes.save(asked)["saved"]
    assert _revision() == before


@pytest.mark.parametrize("what", ["a material", "the workflow's title"])
def test_a_review_says_when_more_than_the_listed_steps_changes(world, what):  # noqa: F811
    pb = _pb("Look at it")
    (item,) = changes.review({"playbook": pb, "automations": []})["items"]
    assert item["flows"][0]["changed"] and not item["other"], "only the step, and it is listed"
    if what == "a material":
        pb["files"]["template/RULES.md"] += "One more rule.\n"
    else:  # the first title is the workflow's own
        flow = pb["files"]["flows/review.toml"]
        pb["files"]["flows/review.toml"] = flow.replace('title = "', 'title = "Now ', 1)
    (item,) = changes.review({"playbook": pb, "automations": []})["items"]
    assert item["flows"][0]["changed"] and item["other"]


def test_a_review_says_when_an_older_install_can_no_longer_open_it(world):  # noqa: F811
    pb = _pb("Look at it")
    (item,) = changes.review({"playbook": pb, "automations": []})["items"]
    assert "newer_format" not in item
    old = playbooks.get_playbook(fx.PB)["documents"]["playbook.toml"]["format"]
    assert old < 6
    pb["files"]["playbook.toml"] = pb["files"]["playbook.toml"].replace(
        f"format = {old}", "format = 6", 1
    )
    (item,) = changes.review({"playbook": pb, "automations": []})["items"]
    assert item["newer_format"] == 6


def test_one_operation_takes_one_draft_and_its_answers(world):  # noqa: F811
    aid = _made(_start(world["pid"]))
    asked = _request({"automations": [_change(aid, trigger=DAILY)]}, {aid: "off"})
    changes.save(asked)
    for other in ({**asked, "answers": {aid: "keep"}}, _request({"automations": [_change(aid)]})):
        with pytest.raises(model.AutomationError):
            changes.save(other)
    assert not store.get(aid)["enabled"]


def test_a_repeat_never_approves_a_scope_that_was_not_reviewed(world, monkeypatch):  # noqa: F811
    first = routes._create(_start(world["pid"], "First"))["id"]
    aid = _made(_start(world["pid"]))
    asked = _request(
        {"automations": [_change(first, name="F2"), _change(aid, trigger=DAILY)]}, {aid: "keep"}
    )
    real, done = changes._write, []

    def write(*args):
        if done:
            raise _Killed
        done.append(1)
        return real(*args)

    with monkeypatch.context() as m:
        m.setattr(changes, "_write", write)
        with pytest.raises(_Killed):
            changes.save(asked)
    # The project is bound to another folder identity now: the same draft would allow more.
    scope_of = model.scope_of
    monkeypatch.setattr(model, "scope_of", lambda c, p: {**scope_of(c, p), "engine": "other"})
    before = store.get(aid)
    with pytest.raises(changes.Changed):
        changes.save(asked)
    assert store.get(aid) == before


def test_an_edit_between_the_look_and_the_write_stops_the_save(world, monkeypatch):  # noqa: F811
    a, b, c = (routes._create(_start(world["pid"], n))["id"] for n in "ABC")
    asked = _request({"automations": [_change(x, name=f"{x}2") for x in (a, b, c)]})
    real = store.begin_save

    def begin(*args):
        out = real(*args)
        routes._patch(b, {"name": "Elsewhere", "revision": 1})
        return out

    monkeypatch.setattr(store, "begin_save", begin)
    out = changes.save(asked)
    assert [i["state"] for i in out["items"]] == ["saved", "failed", "not_tried"]
    assert store.get(b)["name"] == "Elsewhere" and store.get(c)["name"] == "C"


def test_one_save_sent_twice_at_once_writes_and_approves_once(world):  # noqa: F811
    on = _made(_start(world["pid"], "On"))
    revision = store.get(on)["revision"]
    asked = _request(
        {
            "automations": [
                _change(on, trigger=DAILY),
                {"op": "create", "key": "n", "config": _start(world["pid"], "New")},
            ],
        },
        {on: "keep"},
    )
    out = _at_once(asked, asked)
    assert True in out and False not in out
    row = store.get(on)
    assert row["enabled"] and row["revision"] == revision + 1, "changed and approved once"
    assert sorted(r["name"] for r in store.list_all()) == ["New", "On"]
    assert changes.save(asked)["saved"] and store.get(on) == row


def _at_once(*requests: dict) -> list:
    gate, out = threading.Barrier(len(requests)), []

    def go(asked):
        gate.wait()
        try:
            out.append(changes.save(copy.deepcopy(asked))["saved"])
        except changes.Changed:
            out.append("again")

    threads = [threading.Thread(target=go, args=(r,)) for r in requests]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return out


def test_two_saves_at_once_make_one_of_each(world):  # noqa: F811
    asked = _request(
        {
            "playbook": _pb("Look at it"),
            "automations": [{"op": "create", "key": "n", "config": _start(world["pid"], "New")}],
        }
    )
    out = _at_once(asked, asked)
    assert True in out and False not in out
    assert [r["name"] for r in store.list_all()] == ["New"]
    assert changes.save(asked)["saved"]


def test_a_start_of_an_outdated_project_can_go_but_not_change(world):  # noqa: F811
    aid = _made(_start(world["pid"]))
    playbooks.update_playbook(fx.PB, _revision(), _files("Look at it"))
    out = changes.review({"automations": [_change(aid, trigger=DAILY)]})
    assert out["items"][0]["state"] == "refused" and out["items"][0]["why"]
    drop = {"automations": [{"op": "remove", "id": aid, "revision": store.get(aid)["revision"]}]}
    assert changes.save(_request(drop))["saved"] and store.list_all() == []


def test_a_signing_secret_is_in_the_one_answer_that_made_it(world):  # noqa: F811
    cfg = {
        "name": "Call out",
        "trigger": {"kind": "manual"},
        "action": {
            "kind": "plugin",
            "plugin": "call_webhook",
            "version": 1,
            "inputs": {"destination": "https://hooks.battlelabos.com/x"},
        },
        "policy": {},
    }
    asked = _request({"automations": [{"op": "create", "key": "n", "config": cfg}]})
    assert "destination_secret" not in str(changes.review({"automations": asked["automations"]}))
    assert changes.save(asked)["items"][0]["destination_secret"]
    assert "destination_secret" not in changes.save(asked)["items"][0]


# ---- the routes ----------------------------------------------------------------------------------


def test_the_routes_need_a_login_and_csrf_and_answer_the_review(api, auth_cfg, world):  # noqa: F811
    client, hdr = api
    draft = {"automations": [{"op": "create", "key": "n", "config": _start(world["pid"])}]}
    stranger = TestClient(create_app(auth_cfg), base_url="https://testserver")
    for path in ("/api/flows/changes/review", "/api/flows/changes"):
        assert stranger.post(path, json=draft).status_code == 401
        assert client.post(path, json=draft).status_code == 403
    assert stranger.get(f"/api/flows/starts/{fx.PB}").status_code == 401
    seen = client.post("/api/flows/changes/review", json=draft, headers=hdr)
    assert seen.status_code == 200 and seen.headers["cache-control"] == "no-store"
    body = {**draft, "operation_id": OP, "digest": "0" * 64}
    stale = client.post("/api/flows/changes", json=body, headers=hdr)
    assert stale.status_code == 409 and stale.json()["code"] == "review_again"
    assert stale.json()["review"]["digest"] == seen.json()["digest"]
    body["digest"] = seen.json()["digest"]
    assert client.post("/api/flows/changes", json=body, headers=hdr).json()["saved"]
    got = client.get(f"/api/flows/starts/{fx.PB}").json()
    assert [s["enabled"] for s in got["starts"]] == [False]
    assert client.get("/api/flows/starts/..%2Fx").status_code in (404, 422)
