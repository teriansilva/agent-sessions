# ruff: noqa: F811 — `quiet` is a shared fixture imported below
"""A mission's stored sentences keep their message beside the English (#2614 L2 T2, v46).

`missions.db` writes the message of every sentence of OURS (a thread note, a step run's detail, a
budget's hold, an observation's detail) beside its English, and reads it back as a `Msg` whose
string IS that English. Pins:

* the mission routes render them in the operator's language: a thread event, a step run's detail
  and a budget's hold, through ``GET /api/missions/{id}`` and ``…/steps``;
* every other reader keeps the exact English with German set: the store's own projections (what the
  supervisor, the judge, the debrief and the digests read) and HQ's in-process route call;
* ``observed_msg`` is a sidecar for the observation's ``detail``: the ``observed`` document's bytes
  are identical with and without the message, and the reader shows the message only while it is
  that detail's English;
* no projection returns a ``*_msg`` key.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from agent_sessions import (
    asgi_call,
    i18n,
    mission_judge,
    mission_steps,
    missions,
    review,
    runs_text,
    view_text,
)
from test_mission_steps import _adopt, _claim, _mission, quiet  # noqa: F401

NOW = 1_800_000_000.0
KEY = "claude-api:11111111-1111-4111-8111-111111111111"


@pytest.fixture(autouse=True)
def _strict(monkeypatch):
    """A message whose English is not the text raises here instead of reading plain English."""
    monkeypatch.setattr(runs_text, "STRICT", True)


@pytest.fixture
def german(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")


def _de(said) -> str:
    return i18n.t("de", said.id, {k: view_text.render(v, "de") for k, v in said.values.items()})


def _login(c: TestClient, cfg) -> str:
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return c.get("/api/config").json()["csrf"]


def _held_mission(quiet) -> tuple[str, dict]:
    """A step-mode mission whose step run settled with a fixed detail and whose budget is spent."""
    mid, _ = _mission()
    _adopt(mid, _claim(mid), KEY)  # the brief is the first turn
    b = missions.budget(mid)
    missions.set_budget(mid, turns_cap=2, seconds_cap=3600, expect_revision=b["revision"])
    assert missions.charge_turn(mid, "op-a", KEY) is None  # the last unit: admitted, and held
    run = missions.finish_step_run(
        mid,
        "o1.posting",
        1,
        to="failed",
        # As `mission_steps.stop_step` settles a session the mission holds as another member.
        detail=runs_text.upgrade(mission_steps._NOT_OURS["member"]),
        expect="running",
    )
    assert run is not None
    return mid, run


def _row(table: str, where: str, *args) -> sqlite3.Row:
    con = missions._ready(None)
    try:
        return con.execute(f"SELECT * FROM {table} WHERE {where}", args).fetchone()  # noqa: S608
    finally:
        con.close()


def _keys(obj) -> set[str]:
    if isinstance(obj, dict):
        return set(obj) | {k for v in obj.values() for k in _keys(v)}
    if isinstance(obj, list):
        return {k for v in obj for k in _keys(v)}
    return set()


def test_the_store_writes_the_message_beside_each_sentence(quiet):
    mid, _ = _held_mission(quiet)
    hold = _row("mission_budgets", "mission_id=?", mid)
    assert hold["hold_detail"] == "2 of its 2 turns are used"
    assert json.loads(hold["hold_detail_msg"]) == {
        "id": "missionsStored.budget.turnsUsed",
        "values": {"cap": 2, "used": 2},
    }
    run = _row("mission_step_runs", "mission_id=?", mid)
    assert run["detail"] == mission_steps._NOT_OURS["member"]
    assert json.loads(run["detail_msg"])["id"] == "missionsStored.stepStop.member"
    paused = _row("mission_events", "mission_id=? AND text LIKE 'paused: budget%'", mid)
    assert paused["text"] == (
        "paused: budget — 2 of its 2 turns are used. Raise the cap or stop the mission."
    )
    assert json.loads(paused["text_msg"])["values"]["why"]["id"] == (
        "missionsStored.budget.turnsUsed"
    )
    failed = _row("mission_events", "mission_id=? AND text LIKE 'step o1.posting failed%'", mid)
    assert json.loads(failed["text_msg"])["id"] == "missionsStored.step.failedDetail"
    # An operator's words never get one.
    created = _row("mission_events", "mission_id=? AND kind='operator_msg'", mid)
    assert created["text_msg"] is None


def test_the_mission_routes_read_them_in_the_operators_language(quiet, german, auth_cfg):
    from agent_sessions.main import create_app

    mid, _ = _held_mission(quiet)
    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    _login(c, auth_cfg)
    turns = view_text.msg("missionsStored.budget.turnsUsed", used=2, cap=2)
    member = view_text.msg("missionsStored.stepStop.member")
    detail = c.get(f"/api/missions/{mid}", params={"events_limit": 200})
    assert detail.status_code == 200
    texts = [e["text"] for e in detail.json()["events"]]
    paused = view_text.msg("missionsStored.budget.paused", why=turns)
    assert _de(paused) in texts and str(paused) not in texts
    failed = view_text.msg("missionsStored.step.failedDetail", step="o1.posting", detail=member)
    assert _de(failed) in texts
    assert "Schritt o1.posting ist fehlgeschlagen: die Mission hält" in _de(failed)
    # The operator's own words are not ours: they read as written.
    assert "apply for the job" in texts
    steps = c.get(f"/api/missions/{mid}/steps")
    assert steps.status_code == 200
    view = steps.json()
    assert view["budget"]["hold_detail"] == _de(turns) == "2 von ihren 2 Zügen sind aufgebraucht"
    (posting,) = [s for s in view["steps"] if s["id"] == "o1.posting"]
    assert posting["runs"][0]["detail"] == _de(member)
    for body in (detail, steps):
        assert not {k for k in _keys(body.json()) if k.endswith("_msg")}
        assert "missionsStored" not in body.text


def test_hq_and_the_store_readers_keep_the_english_with_german_set(quiet, german, auth_cfg):
    from agent_sessions.main import create_app

    mid, _ = _held_mission(quiet)
    english = "paused: budget — 2 of its 2 turns are used. Raise the cap or stop the mission."
    # The store's projections: what the supervisor, the judge, the debrief and the digests read.
    got = missions.get_mission(mid, events_limit=200)
    wire = json.dumps(
        [got, missions.step_runs(mid), missions.budget(mid)], ensure_ascii=False, default=str
    )
    assert english in wire and "aufgebraucht" not in wire and "Schritt" not in wire
    assert not {k for k in _keys(json.loads(wire)) if k.endswith("_msg")}
    # As a string, a read-back message IS its English: same bytes, same comparisons.
    (paused,) = [e for e in got["events"] if e["text"] == english]
    assert str.__str__(paused["text"]) == english and paused["text"].id
    # HQ reads a mission through the operator's own route, in process: English.
    app = create_app(auth_cfg)
    c = TestClient(app, base_url="https://testserver")
    csrf = _login(c, auth_cfg)
    cookie = "; ".join(f"{k}={v}" for k, v in c.cookies.items())
    who = asgi_call.Operator(
        headers=(
            (b"cookie", cookie.encode()),
            (b"x-csrf-token", csrf.encode()),
            (b"origin", auth_cfg.origin.encode()),
            (b"host", b"testserver"),
        ),
        scheme="https",
        server=("testserver", 443),
        client=("testclient", 50000),
    )
    for path in (f"/api/missions/{mid}", f"/api/missions/{mid}/steps"):
        r = asyncio.run(asgi_call.call(app, who, "GET", path, None))
        assert r.status == 200
        body = json.dumps(r.body, ensure_ascii=False)
        assert "aufgebraucht" not in body and "Schritt " not in body
    assert english in json.dumps(
        asyncio.run(asgi_call.call(app, who, "GET", f"/api/missions/{mid}", None)).body,
        ensure_ascii=False,
    )


def _judged(title: str = "Done as asked") -> tuple[str, dict]:
    mid = missions.create_mission("do the thing", title="Thing")["id"]
    missions.instantiate_objectives(
        mid,
        [
            {
                "key": "done",
                "title": title,
                "probe": "supervisor_judged",
                "gate": True,
                "source": "instruction",
            }
        ],
    )
    (row,) = missions.objectives(mid)
    return mid, row


def _no_endpoint(mid: str, row: dict) -> None:
    """The judge asked with no AI endpoint configured: its real path (`judge_row`)."""

    async def unconfigured(*_a, **_k):
        raise review.NotConfiguredError("no endpoint")

    with pytest.MonkeyPatch.context() as m:
        m.setattr(review, "complete_json", unconfigured)
        got = asyncio.run(mission_judge.judge_row(mid, row, mission_judge.JudgeInput(), "do it"))
    assert got == "unknown"


def test_the_observation_sidecar_leaves_the_observed_bytes_as_they_were(monkeypatch):
    unknown = _no_endpoint
    monkeypatch.setattr(missions.time, "time", lambda: NOW)
    with_msg = _judged()
    unknown(*with_msg)
    without = _judged()
    with monkeypatch.context() as m:
        m.setattr(missions, "_packed", lambda said, written: None)  # no conversion
        unknown(*without)
    a = _row("mission_objectives", "mission_id=?", with_msg[0])
    b = _row("mission_objectives", "mission_id=?", without[0])
    assert a["observed"] == b["observed"]  # byte for byte
    assert json.loads(a["observed"])["detail"] == mission_judge.NO_ENDPOINT_REASON
    assert json.loads(a["observed_msg"]) == {"id": "missionsStored.judge.noEndpoint", "values": {}}
    assert b["observed_msg"] is None


def test_an_observations_detail_reads_in_german_only_while_it_is_that_detail(german, auth_cfg):
    from agent_sessions.main import create_app

    mid, row = _judged()
    _no_endpoint(mid, row)
    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    _login(c, auth_cfg)
    said = view_text.msg("missionsStored.judge.noEndpoint")
    (obj,) = c.get(f"/api/missions/{mid}/objectives").json()["objectives"]
    assert obj["observed"]["detail"] == obj["observed"]["reason"] == _de(said) != str(said)
    # The store's reader, and what the judge and the supervisor read: the English.
    (mine,) = missions.objectives(mid)
    assert mine["observed"]["detail"] == str(said)
    assert json.dumps(mine["observed"]) == json.dumps(json.loads(json.dumps(mine["observed"])))
    # A document rewritten beside a message that is no longer its detail reads the English.
    con = missions._ready(None)
    obs = json.loads(con.execute("SELECT observed FROM mission_objectives").fetchone()[0])
    obs["detail"] = obs["reason"] = "the forge said no"
    con.execute("UPDATE mission_objectives SET observed=?", (json.dumps(obs),))
    con.commit()
    con.close()
    (obj,) = c.get(f"/api/missions/{mid}/objectives").json()["objectives"]
    assert obj["observed"]["detail"] == obj["observed"]["reason"] == "the forge said no"


def test_model_and_operator_text_never_get_a_message():
    """A judge's own reason is the model's words: stored as English only."""
    mid, row = _judged()
    mission_judge._unknown(mid, row, "fp1", transient=False, reason="the model said: not yet")
    assert _row("mission_objectives", "mission_id=?", mid)["observed_msg"] is None
    missions.append_event(mid, "recap", text="the agent wrote this recap")
    assert _row("mission_events", "mission_id=? AND kind='recap'", mid)["text_msg"] is None
    # Even words that read exactly like one of our sentences: plain text is never upgraded.
    missions.append_event(mid, "recap", text=mission_judge.STALE_REASON)
    assert (
        _row("mission_events", "mission_id=? AND text=?", mid, mission_judge.STALE_REASON)[
            "text_msg"
        ]
        is None
    )
    mission_judge._unknown(mid, row, "fp2", transient=False, reason=mission_judge.STALE_REASON)
    assert _row("mission_objectives", "mission_id=?", mid)["observed_msg"] is None
