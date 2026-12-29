"""HQ without step lists (#2876): several things in one request, and what old lists still show.

Pinned here:
- no tool lays out or changes a step list, and no tool takes a step's id;
- cards of different kinds go up in one turn, and commands run beside them;
- a confirmed project card continues HQ once, so the next card can use the new project; a failed
  or dismissed one, and one confirmed before a Stop, continues nothing;
- an old list stays readable: one that was open reads as ended, nothing takes it up, its waiting
  card can still be confirmed, and it goes with its conversation;
- a bare "Confirm" with no card waiting is answered from the facts (#2475).
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import inspect
import json
import time

import httpx
import pytest

from agent_sessions import (
    asgi_call,
    ask_orchestrator,
    ask_proposals,
    ask_steps,
    ask_store,
    mission_targets,
    projects,
    review,
)
from test_ask_orchestrator import (  # noqa: F401 — fixtures are used by name
    _login,
    ai,
    answer,
    app,
    call,
    calls,
)
from test_ask_sessions import Live, world  # noqa: F401 — fixtures are used by name

# ---- the fake endpoint ---------------------------------------------------------------------------


class Model:
    """The i-th request gets ``replies[i]`` — a dict, or a callable of the request body."""

    def __init__(self, *replies):
        self.replies = list(replies)
        self.bodies: list[dict] = []

    async def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.bodies.append(body)
        reply = self.replies[min(len(self.bodies) - 1, len(self.replies) - 1)]
        got = reply(body) if callable(reply) else reply
        if inspect.isawaitable(got):
            got = await got
        return httpx.Response(
            200, json={"choices": [{"message": dict(got), "finish_reason": "stop"}]}
        )

    def questions(self) -> list[str]:
        """Each request's own question (its last user message)."""
        out = []
        for b in self.bodies:
            m = [x for x in b["messages"] if x["role"] == "user"][-1]["content"]
            out.append(m if isinstance(m, str) else json.dumps(m))
        return out


def _model(monkeypatch, *replies) -> Model:
    m = Model(*replies)
    monkeypatch.setattr(review, "_TRANSPORT", httpx.MockTransport(m.handler))
    return m


def _last_tool(body: dict) -> dict:
    return json.loads([m for m in body["messages"] if m["role"] == "tool"][-1]["content"])


def _tool_with(body: dict, key: str) -> dict:
    """The newest tool result carrying ``key``."""
    for m in reversed([m for m in body["messages"] if m["role"] == "tool"]):
        got = json.loads(m["content"])
        if key in got:
            return got
    raise AssertionError(f"no tool result with {key!r}")


def _index_of(body: dict, name: str) -> int:
    return next(p["index"] for p in _tool_with(body, "projects")["projects"] if p["name"] == name)


# ---- fixtures ------------------------------------------------------------------------------------


@pytest.fixture
def hq(world, ai, auth_cfg, monkeypatch):
    """The live app, with the project list read from the REAL project store: a project created
    by a card is a startable project for the next step, as in the running app."""
    home = world["proj"].parent

    def options():
        rows = []
        for e in projects.load().values():
            folder = e.default_folder or (list(e.folders)[0] if e.folders else "")
            if folder and not e.archived:
                rows.append({"id": e.id, "name": e.name, "cwd": folder})
        return rows

    def resolve(pid, *, index=None):
        for p in options():
            if p["id"] == pid:
                return dict(p), ""
        return None, "the chosen project no longer exists"

    monkeypatch.setattr(mission_targets, "project_options", options)
    monkeypatch.setattr(mission_targets, "resolve_chosen_project", resolve)
    ai()  # the endpoint's config; each test installs its own fake model
    a = Live(auth_cfg)
    a.home = home
    try:
        yield a
    finally:
        a.close()


def _wait(a, cid, pred, timeout=20.0):
    end = time.monotonic() + timeout
    while True:
        conv = a.get(cid)
        if pred(conv) or time.monotonic() > end:
            return conv
        time.sleep(0.05)


def _settled(conv) -> bool:
    cards = [p for t in conv["turns"] for p in t["proposals"]]
    return all(t["status"] not in ("pending", "queued") for t in conv["turns"]) and all(
        c["state"] != "deciding" for c in cards
    )


def _cards(conv) -> dict[str, dict]:
    return {p["action_id"]: p for t in conv["turns"] for p in t["proposals"]}


def _confirm_project(a, cid, folder) -> dict:
    conv = a.get(cid)
    (card,) = [p for p in _cards(conv).values() if p.get("op") == "project.create"]
    r = a.c.post(
        f"/api/ask/proposals/{card['action_id']}/decide",
        json={"decision": "confirm", "inputs": {"folder": str(folder)}},
        headers=a.hdr,
    )
    assert r.status_code == 202, r.text
    return card


# ---- several things in one request ---------------------------------------------------------------


def test_no_tool_lays_out_steps_or_names_one():
    for name, tool in ask_orchestrator.TOOLS.items():
        assert tool.kind != "steps" and name not in ("propose_steps", "revise_steps")
        said = json.dumps(tool.spec)
        for gone in ("for_step", "finishes_step", "propose_steps", "revise_steps"):
            assert gone not in said, f"{name} still says {gone}"


def _states(conv) -> list[str]:
    return [c["state"] for c in _cards(conv).values()]


def _create(name="Rentals"):
    return call("propose_project_change", {"action": "create", "name": name}, cid="pp")


def _session(project, cid="ss"):
    return lambda b: call(
        "propose_session",
        {"project_index": _index_of(b, project), "engine_index": 0, "brief": "Set the repo up."},
        cid=cid,
    )


LOOKUPS = calls(("list_projects", {}), ("list_agents", {}))


def test_cards_of_different_kinds_go_up_in_one_turn(hq, monkeypatch):
    name = projects.load()
    first = next(iter(name.values())).name if name else None
    if first is None:
        made = hq.c.post(
            "/api/projects",
            json={"name": "Here", "folders": [str(hq.home)], "default_folder": str(hq.home)},
            headers=hq.hdr,
        )
        assert made.status_code in (200, 201), made.text
        first = "Here"
    _model(monkeypatch, LOOKUPS, _create(), _session(first), answer("Two cards."))
    cid = hq.new()
    assert hq.ask(cid, "a project, and a session in the other one").status_code == 200
    conv = _wait(hq, cid, _settled)
    assert sorted(c["kind"] for c in _cards(conv).values()) == ["operation", "session"]
    assert conv["step_lists"] == []


def test_a_confirmed_project_continues_once_and_the_next_card_uses_it(hq, monkeypatch):
    folder = hq.home / "rentals"
    folder.mkdir()
    model = _model(
        monkeypatch,
        _create(),
        answer("The project first, then its session."),
        LOOKUPS,
        _session("Rentals"),
        answer("Now the session."),
    )
    cid = hq.new()
    assert hq.ask(cid, "set up Rentals, then start a session in it").status_code == 200
    _confirm_project(hq, cid, folder)
    conv = _wait(hq, cid, lambda c: len(c["turns"]) == 2 and _settled(c))
    assert conv["turns"][1]["via"] == "card"
    (card,) = conv["turns"][1]["proposals"]
    assert card["kind"] == "session" and card["state"] == "pending", "it waits for its own tap"
    assert ask_proposals._row(cid, card["action_id"])["cwd"] == str(folder)
    time.sleep(0.3)
    assert len(hq.get(cid)["turns"]) == 2 and len(model.bodies) == 5, "one continuation"


def test_a_dismissed_project_continues_nothing(hq, monkeypatch):
    model = _model(monkeypatch, _create(), answer("One card."), answer("never"))
    cid = hq.new()
    assert hq.ask(cid, "set up Rentals").status_code == 200
    (card,) = _cards(_wait(hq, cid, _settled)).values()
    r = hq.c.post(
        f"/api/ask/proposals/{card['action_id']}/decide",
        json={"decision": "dismiss"},
        headers=hq.hdr,
    )
    assert r.status_code == 200, r.text
    time.sleep(0.3)
    assert len(hq.get(cid)["turns"]) == 1 and len(model.bodies) == 2


def test_a_project_that_could_not_be_made_continues_nothing(hq, monkeypatch):
    real = asgi_call.call

    async def broken(app, operator, method, path, *a, **kw):
        if (method, path) == ("POST", "/api/projects"):
            raise RuntimeError("the store is gone")
        return await real(app, operator, method, path, *a, **kw)

    monkeypatch.setattr(asgi_call, "call", broken)
    model = _model(monkeypatch, _create(), answer("One card."), answer("never"))
    cid = hq.new()
    assert hq.ask(cid, "set up Rentals").status_code == 200
    (card,) = _cards(_wait(hq, cid, _settled)).values()
    hq.c.post(
        f"/api/ask/proposals/{card['action_id']}/decide",
        json={"decision": "confirm", "inputs": {"folder": str(hq.home)}},
        headers=hq.hdr,
    )
    conv = _wait(hq, cid, lambda c: _settled(c) and "pending" not in _states(c))
    assert _states(conv) == ["failed"]
    time.sleep(0.3)
    assert len(hq.get(cid)["turns"]) == 1 and len(model.bodies) == 2


def test_a_project_confirmed_before_a_stop_continues_nothing(hq, monkeypatch):
    """The tap lands while HQ still answers; the Commander then presses Stop: Stop wins."""
    folder = hq.home / "rentals"
    folder.mkdir()
    cid = hq.new()

    async def tapped_then_stopped(_b):
        import asyncio

        await asyncio.to_thread(_confirm_project, hq, cid, folder)
        for _ in range(200):
            (card,) = _cards(await asyncio.to_thread(hq.get, cid)).values()
            if card["state"] == "done":
                break
            await asyncio.sleep(0.02)
        ask_orchestrator.request_stop(cid, ask_orchestrator._RUNNING[cid].turn_id)
        return answer("too late")

    model = _model(monkeypatch, _create(), tapped_then_stopped, answer("never"))
    assert hq.ask(cid, "set up Rentals").status_code == 200
    conv = _wait(hq, cid, _settled)
    assert conv["turns"][0]["status"] == "stopped"
    time.sleep(0.3)
    assert len(hq.get(cid)["turns"]) == 1 and len(model.bodies) == 2


# ---- a bare "Confirm" (#2475) --------------------------------------------------------------------

LIVE = "Session live, Commander. Moving on."


def _bare(question, **kw):
    return ask_orchestrator._Turn(
        cid="c", turn_id="t", question=question, working_keys=set(), progress=lambda ev: None, **kw
    )


@pytest.mark.parametrize(
    ("said", "bare"),
    [
        ("Confirm", True),
        ("confirm it.", True),
        ("Yes, confirm!", True),
        ("Bestätigen", True),
        ("ich bestätige", True),
        ("yes", False),
        ("ok", False),
        ("Confirm the deploy ran", False),
        ("please do not confirm", False),
    ],
)
def test_only_a_message_that_is_nothing_but_a_confirmation_counts(said, bare):
    turn = _bare(said)
    ask_orchestrator._arm_confirms_nothing(turn)
    assert turn.confirms_nothing is bare
    waiting = _bare(said, cards_noted={"a" * 32: "pending"})
    ask_orchestrator._arm_confirms_nothing(waiting)
    assert waiting.confirms_nothing is False, "a card waits or just settled: HQ answers from it"
    spoken = _bare(said, via="call")
    ask_orchestrator._arm_confirms_nothing(spoken)
    assert spoken.confirms_nothing is False


def test_a_typed_confirm_without_steps_is_answered_from_the_facts(hq, monkeypatch):
    model = _model(monkeypatch, answer("Hello."), answer(LIVE))
    cid = hq.new()
    assert hq.ask(cid, "hi").status_code == 200
    assert hq.ask(cid, "Bestätigen").status_code == 200
    conv = _wait(hq, cid, lambda c: len(c["turns"]) == 2 and _settled(c))
    assert conv["turns"][1]["answer"] == ask_orchestrator.NOTHING_TO_CONFIRM
    assert len(model.bodies) == 2


# ---- old lists -----------------------------------------------------------------------------------


def _row(pid, state, **kw):
    return {"id": pid, "state": state, **kw}


def _st(sid, cards=(), needs=(), skipped=False):
    return {"sid": sid, "title": sid, "cards": list(cards), "needs": list(needs),
            "skipped": skipped}  # fmt: skip


def _list(*steps, ended=False):
    return {"id": "f" * 16, "revision": 1, "title": "t", "ended": ended,
            "drawn_at_turn": "x", "steps": list(steps)}  # fmt: skip


A, B, C = "a" * 32, "b" * 32, "c" * 32


def _turn():
    return "22222222-2222-2222-2222-222222222222"


def _stored_list(cid, **over):
    """An old conversation's list as HQ used to write it: its first step holds card A."""
    lst = {
        "id": "e" * 16,
        "revision": 3,
        "title": "t",
        "ended": False,
        "drawn_at_turn": _turn(),
        "created_turn": _turn(),
        "steps": [_st("s00000001"), _st("s00000002", needs=["s00000001"]), _st("s00000003")],
        **over,
    }
    path = ask_store._steps_path(cid)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.write_text(json.dumps({"lists": [lst]}))
    path.chmod(0o600)
    return path


def test_a_replacement_takes_its_slot_and_never_holds():
    rows = {A: _row(A, "dismissed", replaced_by=B), B: _row(B, "pending", replaces=A)}
    v = ask_steps.derive(_list(_st("s00000001", [A]), _st("s00000002")), rows)
    assert v["steps"][0]["state"] == "now" and v["steps"][0]["cards"] == [B]
    rows[B]["state"] = "done"
    v = ask_steps.derive(_list(_st("s00000001", [A]), _st("s00000002")), rows)
    assert v["steps"][0]["state"] == "done" and v["current"] == "s00000002"


def test_a_batch_is_done_only_when_every_card_succeeded():
    rows = {A: _row(A, "done"), B: _row(B, "failed", outcome="no"), C: _row(C, "done")}
    v = ask_steps.derive(_list(_st("s00000001", [A, B, C])), rows)
    s = v["steps"][0]
    assert s["state"] == "held" and s["outcome"] == "2 of 3 done; 1 did not"
    assert v["status"] == "held"


def test_an_old_open_list_reads_as_ended_and_nothing_takes_it_up(hq, monkeypatch):
    model = _model(monkeypatch, _create(), answer("One card."), answer("Hello."))
    cid = hq.new()
    assert hq.ask(cid, "set up Rentals").status_code == 200
    (card,) = _cards(_wait(hq, cid, _settled)).values()
    steps = [_st("s00000001", [card["action_id"]]), _st("s00000002", needs=["s00000001"])]
    path = _stored_list(cid, steps=steps)
    before = path.read_bytes()
    (lst,) = hq.get(cid)["step_lists"]
    assert lst["status"] == "ended" and lst["owed"] is False
    assert [s["state"] for s in lst["steps"]] == ["ended", "ended"]
    assert not any(s.get("no_card") for s in lst["steps"])
    # The client hides a card a list names, so a waiting one would be nowhere on the screen.
    assert all(s["cards"] == [] for s in lst["steps"])
    # Its waiting card is an ordinary card, still true and still the Commander's to decide.
    assert _cards(hq.get(cid))[card["action_id"]]["state"] == "pending"
    # A later message is answered as itself: HQ is told nothing of the list.
    assert hq.ask(cid, "hi").status_code == 200
    conv = _wait(hq, cid, lambda c: len(c["turns"]) == 2 and _settled(c))
    assert conv["turns"][1]["answer"] == "Hello."
    assert "s00000002" not in json.dumps(model.bodies[-1])
    assert path.read_bytes() == before, "an old list is never rewritten"


def test_an_old_lists_settled_cards_keep_their_outcome(hq, monkeypatch):
    folder = hq.home / "rentals"
    folder.mkdir()
    _model(monkeypatch, _create(), answer("One card."), answer("Done."))
    cid = hq.new()
    assert hq.ask(cid, "set up Rentals").status_code == 200
    card = _confirm_project(hq, cid, folder)
    _wait(hq, cid, lambda c: len(c["turns"]) == 2 and _settled(c))
    one = _st("s00000001", [card["action_id"]])
    _stored_list(cid, steps=[one, _st("s00000002", needs=["s00000001"])])
    (lst,) = hq.get(cid)["step_lists"]
    assert [s["state"] for s in lst["steps"]] == ["done", "ended"] and lst["status"] == "ended"
    _stored_list(cid, steps=[one])
    (lst,) = hq.get(cid)["step_lists"]
    assert lst["status"] == "finished", "a list that was complete still says so"


def test_the_old_step_requests_are_gone(hq):
    cid = hq.new()
    _stored_list(cid)
    r = hq.c.post(
        f"/api/ask/conversations/{cid}/steps/end", json={"list_id": "e" * 16}, headers=hq.hdr
    )
    assert r.status_code in (404, 405)
    r = hq.c.post(
        f"/api/ask/conversations/{cid}/message",
        json={
            "turn_id": _turn(),
            "create_card": {"list_id": "e" * 16, "revision": 3, "sid": "s00000001"},
        },
        headers=hq.hdr,
    )
    assert r.status_code == 422, "an old page's request starts nothing"
    assert hq.get(cid)["turns"] == []


def test_retention_removes_an_old_list_with_its_conversation():
    cid = ask_store.create()
    path = _stored_list(cid)
    ask_store.delete(cid)
    assert not path.exists()
