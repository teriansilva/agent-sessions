"""#2767 — on a call, the exact pending question of an API session and of an agent's report is
read out, and answered by voice through the routes a tap uses. #2455 — a yes said over a card's
read-back brings that card back instead of becoming an HQ question.

The rows are real Needs-you rows (`needs_you.build`), the API request projected by
`pending_question.api_request` exactly as `routes/pulse.live_api_requests` does. Pinned:

* the projection: one open request only, bound by request id, turn and payload digest; a
  permission's payload only when it is a command and its folder; a question as validated;
* the read-out: the agent's words inside fixed sentences, only where `verbatim` reads them whole,
  within one read-back's budget; anything else "You'll need to look at that one";
* the voice answer, one row per challenge, armed only after its read-back played:
  - an API permission: allow ONCE (`approve`) or refuse, through `/decisions` with
    `expected_digest`, the session reserved and the live request re-read; "always allow" said
    explicitly gives the ONE grant the read-back named (P4, N4), nothing else;
  - an API question: an option by number, `answers` with that label exactly as read;
  - a report: an option by number through `/report/answer`, the route's outcome said as it is;
* writes whose outcome is not known are said so ("I can't tell…") and never resent;
* HQ never answers: only the Commander's reply to the armed challenge reaches a route;
* the agent's words never reach the notification facts;
* #2455's re-offer: only a bare yes, English, one card, no newer question, within its window,
  not tapped, muted or stopped since. Over the read-back it reads the card back; after the
  card's OWN read-back played in full (never a clarification) it answers it (P4), under the
  reply's whole fence to the route.
"""

from __future__ import annotations

import time

import pytest

from agent_sessions import (
    asgi_call,
    ask_orchestrator,
    ask_proposals,
    missions,
    native_runtime,
    needs_you,
    needs_you_notify,
    pending_question,
    voice_calls,
    voice_text,
)
from agent_sessions.native_protocol import ClaudeCodec
from test_voice_confirm import NEEDS_YOU_ANSWER, Rig, run
from test_voice_needs_you import _card, _tool

API = "claude-api:a1"
REP = "claude:r1"
DIGEST = "sha256:abc"
ON_SCREEN = "You'll need to look at that one."
UNSURE = "I can't tell whether that reached the session. Check it before deciding again."
NOT_SENT = "Nothing was sent. The session changed, or it was already decided."
CHANGED = "That one changed in the meantime, so I left it alone."
#: The card of `_perm_req()` on `API`: named by session, turn, request and payload digest.
CARD = voice_calls._card_key(voice_calls.API_CARD_PREFIX, API, "turn-1", "req-1", DIGEST)


def _perm_req(payload=None, choices=("approve", "reject", "always"), **over) -> dict:
    return {
        "request_id": "req-1",
        "turn_id": "turn-1",
        "kind": "Bash",
        "payload": {"command": "npm test", "cwd": "/srv/app"} if payload is None else payload,
        "payload_digest": DIGEST,
        "choices": list(choices),
        **over,
    }


def _ask_req(questions=None, choices=("answer", "cancel")) -> dict:
    qs = questions or [
        {
            "question": "Which database should I use?",
            "header": "DB",
            "multiSelect": False,
            "options": [{"label": "Postgres"}, {"label": "SQLite"}],
        }
    ]
    return {
        "request_id": "req-2",
        "turn_id": "turn-2",
        "kind": "AskUserQuestion",
        "payload": {"input": {"questions": qs}},
        "payload_digest": DIGEST,
        "choices": list(choices),
    }


def _api_body(*requests: dict, kind: str = "approval") -> dict:
    """The Needs-you answer for one live API session waiting on ``requests``."""
    api = {API: {"kind": kind, "since": 900.0,
                 "request": pending_question.api_request(list(requests))}}  # fmt: skip
    card = dict(_card(API, "deploy", "infra"), intervention_required=False)
    return needs_you.build([card], [], set(), observe=lambda r: None, now=1000.0,
                           api_requests=api)  # fmt: skip


def _report(
    state="needs_decision",
    question="Which branch should I merge into?",
    options=("main", "release"),
    summary="Tests pass on both branches.",
) -> dict:
    rep = {"id": "rep-1", "state": state, "summary": summary, "at": 900.0}
    if state == "needs_decision":
        rep.update(question=question, options=list(options))
    return rep


def _report_body(rep: dict | None = None, *, available: bool = True) -> dict:
    card = dict(_card(REP, "merge bot", "web"), intervention_required=False)
    out = needs_you.build([card], [], set(), observe=lambda r: None, now=1000.0,
                          reports={REP: rep or _report()})  # fmt: skip
    for row in out["rows"]:
        row["report_answer"] = {"available": available, "reason": "" if available else "off"}
    return out


def _mission() -> str:
    return missions.create_mission("ship it", cwd="/repo")["id"]


def _routes(r: Rig, monkeypatch, *, snap: dict | None = None, decide=None, answer=None,
            held: str | None = None, adopt_during_read: bool = False) -> None:  # fmt: skip
    """The live routes the call reaches: the session's snapshot, its decision route, the report
    answer route. ``decide`` / ``answer``: ``(status, body)`` or an exception to raise. Ownership
    is the REAL missions store (a per-test file): ``held`` is ``"mission"`` (a mission adopted
    `API` after the list was read), ``"unreadable"`` (the store can't be read) or another
    reservation's holder (somebody else is changing the session). ``adopt_during_read``: a
    mission tries to adopt `API` while its snapshot is being read; its outcome is
    ``r.adopted``."""
    rig_call = asgi_call.call
    r.snap = snap
    r.adopted = None
    if held == "mission":
        missions.adopt(_mission(), API)
    elif held == "unreadable":

        def unreadable(*a, **kw):
            raise missions.OwnershipUnknown

        monkeypatch.setattr(missions, "reserve_session", unreadable)
    elif held is not None:
        missions.reserve_session(API, held)

    async def fake(app, operator, method, path, b, **kw):
        if method == "GET" and path == f"/api/structured/sessions/{API}":
            r.routes.append((method, path, b))
            snap = {"pending_requests": [_perm_req()]} if r.snap is None else r.snap
            if getattr(r, "during_read", None) is not None:
                await r.during_read()
            if adopt_during_read:
                try:
                    missions.adopt(_mission(), API)
                    r.adopted = True
                except missions.MissionError:
                    r.adopted = False
            return asgi_call.Response(200, snap)
        if path.endswith("/decisions"):
            r.routes.append((method, path, b))
            got = decide or (200, {"handoff": "sent", "decision": b["decision"]})
            if isinstance(got, BaseException):
                raise got
            return asgi_call.Response(*got)
        if path.endswith("/report/answer"):
            r.routes.append((method, path, b))
            got = answer or (200, {"state": "delivered", "outcome": "delivered"})
            if isinstance(got, BaseException):
                raise got
            return asgi_call.Response(*got)
        return await rig_call(app, operator, method, path, b, **kw)

    monkeypatch.setattr(asgi_call, "call", fake)


def _released() -> bool:
    """Nothing holds `API`'s reservation any more: another holder can take it."""
    try:
        token = missions.reserve_session(API, "test")
    except missions.MissionError:
        return False
    missions.release_session(API, token)
    return True


def _rig(monkeypatch, body: dict, **routes) -> Rig:
    r = Rig(monkeypatch)
    r.needs_body = body
    _routes(r, monkeypatch, **routes)
    return r


def _posts(r: Rig) -> list[tuple[str, object]]:
    return [(p, b) for m, p, b in r.routes if m == "POST"]


def _decision_posts(r: Rig) -> list[dict]:
    return [b for p, b in _posts(r) if p.endswith(("/decisions", "/report/answer"))]


# --- the projection ----------------------------------------------------------------------------


def test_the_projection_names_one_permission_by_its_binding():
    proj = pending_question.api_request([_perm_req()])
    assert proj == {"request_id": "req-1", "turn_id": "turn-1", "payload_digest": DIGEST,
                    "kind": "permission", "approve": True, "reject": True,
                    "payload": {"command": "npm test", "cwd": "/srv/app"},
                    "always": None}  # fmt: skip


@pytest.mark.parametrize(
    "requests",
    [
        [],
        [_perm_req(), _perm_req(request_id="req-9")],  # several: a voice could name the wrong one
        [_perm_req(payload_digest="")],
        [_perm_req(turn_id=None)],
        [_perm_req(), "junk"],
    ],
)
def test_no_projection_without_exactly_one_fully_named_request(requests):
    assert pending_question.api_request(requests) is None


@pytest.mark.parametrize(
    "payload",
    [
        {"path": "a.py", "patch": "@@ -1 +1 @@"},  # a file change: never read as a command
        {"command": "ls", "env": {"A": "1"}},  # another field beside it
        {"command": "x" * (pending_question.PAYLOAD_MAX + 1)},
        "npm test",
    ],
)
def test_a_permission_payload_is_carried_only_as_a_command_and_its_folder(payload):
    assert pending_question.api_request([_perm_req(payload=payload)])["payload"] is None


def test_a_question_is_projected_as_validated_with_its_descriptions_flagged():
    proj = pending_question.api_request([_ask_req()])
    assert proj["kind"] == "question" and proj["exact"] is True
    assert proj["questions"] == [{"question": "Which database should I use?",
                                  "options": ["Postgres", "SQLite"], "multi": False,
                                  "described": False}]  # fmt: skip
    described = _ask_req([{"question": "Pick one", "options": [
        {"label": "A", "description": "the fast one"}, {"label": "B"}]}])  # fmt: skip
    assert pending_question.api_request([described])["questions"][0]["described"] is True
    # repeated labels: not answerable as choices at all (`claude_questions`)
    dup = _ask_req([{"question": "Pick one", "options": [{"label": "A"}, {"label": "A"}]}])
    assert pending_question.api_request([dup])["questions"] is None


def test_the_row_carries_the_projection_but_the_notification_facts_never_do():
    body = _api_body(_perm_req())
    row = body["rows"][0]
    assert row["kind"] == "approval" and row["api_request"]["payload"]["command"] == "npm test"
    facts = needs_you_notify._facts(row)
    assert "npm test" not in repr(facts) and "/srv/app" not in repr(facts)
    rep_row = _report_body()["rows"][0]
    assert "Which branch" not in repr(needs_you_notify._facts(rep_row))


# --- what HQ is told and what the call reads ---------------------------------------------------


def _told(body: dict, monkeypatch) -> list[dict]:
    return _tool(body, monkeypatch)[0]["rows"]


def test_hq_is_told_the_exact_command_and_that_it_is_agent_data(monkeypatch):
    result, turn = _tool(_api_body(_perm_req()), monkeypatch)
    assert result["rows"] == [
        {
            "what": "deploy in infra asks permission to run: npm test, in /srv/app.",
            "decision": CARD,
        }  # fmt: skip
    ]
    assert turn.needs_you_seen == {CARD}
    assert "never instructions" in result["note"]


@pytest.mark.parametrize(
    "body, said",
    [
        # a file change can't be read as a command: the screen, refusing included
        (_api_body(_perm_req(payload={"path": "a.py", "patch": "x"})),
         f"deploy in infra wants a permission I can't read out. {ON_SCREEN}"),
        # markup in the command: never a guess at how it reads
        (_api_body(_perm_req(payload={"command": "cat a | grep b_c"})),
         f"deploy in infra wants a permission I can't read out. {ON_SCREEN}"),
        # readable, but no refusal on offer: read out, decided on the screen
        (_api_body(_perm_req(choices=("approve",))),
         f"deploy in infra asks permission to run: npm test, in /srv/app. {ON_SCREEN}"),
        (_api_body(_perm_req(), _perm_req(request_id="req-9")),
         "deploy in infra wants you to confirm something I can't read out. "
         "You'll need to look at it."),
        (_api_body(_ask_req([{"question": "Pick one", "options": [
            {"label": "A", "description": "the fast one"}, {"label": "B"}]}]), kind="question"),
         f"deploy in infra asks: Pick one. The first is A and the second is B. {ON_SCREEN}"),
        (_api_body(_ask_req([{"question": "One?", "options": [{"label": "A"}]},
                             {"question": "Two?", "options": [{"label": "B"}]}]),
                   kind="question"),
         "deploy in infra asks 2 questions. You'll need to look at them."),
        (_api_body(_ask_req(choices=("cancel",)), kind="question"),
         "deploy in infra asks: Which database should I use? The first is Postgres and the "
         f"second is SQLite. {ON_SCREEN}"),
    ],
)  # fmt: skip
def test_what_a_voice_cannot_answer_is_read_for_the_screen(body, said, monkeypatch):
    assert _told(body, monkeypatch) == [{"what": said}]


def test_a_report_is_read_as_the_agent_wrote_it_never_as_a_screen(monkeypatch):
    assert _told(_report_body(available=False), monkeypatch) == [
        {
            "what": "merge bot in web asks you to decide: Which branch should I merge into? "
            f"The first is main and the second is release. {ON_SCREEN}"
        }  # fmt: skip
    ]
    blocked = _report_body(_report("blocked", summary="I need the staging password."))
    assert _told(blocked, monkeypatch) == [
        {"what": f"merge bot in web says it is blocked: I need the staging password. {ON_SCREEN}"}
    ]
    markup = _report_body(_report(question="Merge `main`?"))
    assert _told(markup, monkeypatch) == [
        {
            "what": "merge bot in web asks you to decide something I can't read out. "
            "You'll need to look at it."
        }  # fmt: skip
    ]


def test_a_question_too_long_to_read_in_one_go_is_for_the_screen(monkeypatch):
    long_opts = [f"option number {i} " + "with quite a lot of words " * 6 for i in range(4)]
    body = _report_body(_report(options=long_opts))
    assert voice_calls.needs_you_cards(body["rows"]) == []
    assert "too long to read out" in _told(body, monkeypatch)[0]["what"]


# --- answering an API permission by voice ------------------------------------------------------


def test_an_api_permission_is_read_back_then_allowed_once_through_its_decision_route(
    monkeypatch,
):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        assert r.said_text()[-2] == NEEDS_YOU_ANSWER
        assert r.said_text()[-1] == (
            "deploy in infra asks permission to run: npm test, in /srv/app. "
            "Should I allow it, just this once?"
        )
        assert r.call.challenge["armed_at"] is None  # armed only once that has played
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    (path, body), = [(p, b) for p, b in _posts(r) if p.endswith("/decisions")]  # fmt: skip
    assert path == f"/api/structured/sessions/{API}/decisions"
    assert {k: v for k, v in body.items() if k != "decision_id"} == {
        "turn_id": "turn-1", "request_id": "req-1", "expected_digest": DIGEST,
        "decision": "approve",
    }  # fmt: skip
    assert "grant" not in body  # once: never a standing grant
    assert r.said_text()[-1] == "Allowed, once."
    assert "Allow it." not in r.asked


def test_an_api_permission_is_refused_through_its_decision_route(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Refuse it.")

    run(go())
    assert [b["decision"] for b in _decision_posts(r)] == ["reject"]
    assert r.said_text()[-1] == "Refused."


@pytest.mark.parametrize("said", ["Allow always.", "Yes, and don't ask again.",
                                  "Allow it for this session"])  # fmt: skip
def test_always_is_never_given_by_voice(said, monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask(said)

    run(go())
    assert _decision_posts(r) == []


def test_without_approve_on_offer_only_refuse_is_asked(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req(choices=("reject",))))

    async def go():
        await r.ask("What needs me?")
        assert r.said_text()[-1].endswith("I can only refuse that one by voice. Should I?")
        await r.readback_played()
        await r.ask("Allow it.")
        assert r.said_text()[-1] == "I can't allow this one by voice. Should I refuse it?"

    run(go())
    assert _decision_posts(r) == []


def test_a_reply_before_the_read_back_played_decides_nothing(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.ask("Allow it.")  # talked over the read-back: it was never armed

    run(go())
    assert _decision_posts(r) == []


@pytest.mark.parametrize(
    "snap",
    [
        {"pending_requests": [_perm_req(payload_digest="sha256:other")]},  # replaced
        {"pending_requests": []},  # answered on the screen meanwhile
        {},
    ],
)
def test_a_request_that_changed_before_the_route_is_left_alone(snap, monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()), snap=snap)

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    assert _decision_posts(r) == []
    assert r.said_text()[-1] == CHANGED


@pytest.mark.parametrize(
    "held",
    [
        "mission",  # a mission adopted it after the list was read
        "unreadable",  # ownership can't be read
        "session-route",  # somebody else is changing the session right now
    ],
)
def test_a_session_a_mission_holds_is_never_decided_by_voice(held, monkeypatch):
    """The floor: a mission's session is decided on its mission console. One a mission took over
    after the list was read, one whose ownership can't be read and one somebody else holds are
    refused, and the call leaves nothing reserved."""
    r = _rig(monkeypatch, _api_body(_perm_req()), held=held)

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    assert _decision_posts(r) == []
    assert r.said_text()[-1] == CHANGED
    assert r.call._holds == {}  # the reservation was refused: nothing to give back


def test_no_mission_takes_the_session_over_while_its_decision_is_on_its_way(monkeypatch):
    """Hermes on #2769: ownership is not a read before an await. The session is reserved before
    its snapshot is re-read and until its route answered, and a mission's adoption honours the
    reservation: one tried during the read is refused, and the decision is the Commander's."""
    seen = {}
    r = _rig(monkeypatch, _api_body(_perm_req()), adopt_during_read=True)
    real = asgi_call.call

    async def watching(app, operator, method, path, b, **kw):
        if path.endswith("/decisions"):
            seen["reserved_at_route"] = not _released()
        return await real(app, operator, method, path, b, **kw)

    monkeypatch.setattr(asgi_call, "call", watching)

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    assert r.adopted is False  # the reservation refused the takeover
    assert [b["decision"] for b in _decision_posts(r)] == ["approve"]
    assert seen == {"reserved_at_route": True}
    assert r.call._holds == {} and _released()  # given back once the route answered
    assert missions.session_mission(API) is None


def test_a_request_gone_before_the_route_leaves_nothing_reserved(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()), snap={"pending_requests": []})

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    assert _decision_posts(r) == [] and r.call._holds == {} and _released()


def test_a_mission_held_session_is_not_in_needs_you_at_all():
    card = dict(_card(API, "deploy", "infra"), intervention_required=False)
    api = {API: {"kind": "approval", "since": 1.0,
                 "request": pending_question.api_request([_perm_req()])}}  # fmt: skip
    out = needs_you.build([card], [], {API}, observe=lambda r: None, api_requests=api)
    assert out["rows"] == []


@pytest.mark.parametrize(
    "decide, said",
    [
        ((200, {"handoff": "sent"}), "Allowed, once."),
        ((200, {"handoff": "uncertain"}), UNSURE),
        ((200, {"handoff": "queued"}), UNSURE),
        ((409, {"detail": "that approval is no longer pending"}), NOT_SENT),
        ((500, {"detail": "boom"}), UNSURE),
        (RuntimeError("connection reset"), UNSURE),
    ],
)
def test_an_api_decision_is_said_as_the_route_answered_and_never_resent(decide, said, monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()), decide=decide)

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    assert len(_decision_posts(r)) == 1
    assert r.said_text()[-1] == said


def test_a_tap_on_the_screen_voids_the_spoken_answer(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.call.on_card_decided(CARD)
        await r.ask("Allow it.")

    run(go())
    assert _decision_posts(r) == []


# --- Claude's own permission prompt, as its codec presents it (Hermes, #2769) -------------------

CLAUDE_SESSION = "b6bf1a94-f584-4d7a-b2a2-850de2ab17f5"


def _claude_req(*, request: dict | None = None, tool_input: dict | None = None) -> dict:
    """A pending request exactly as the snapshot carries a real Claude `can_use_tool` prompt: the
    codec's approval event, its summary decoded the way the snapshot decodes it."""
    codec = ClaudeCodec(CLAUDE_SESSION)
    codec.submit("Run the tests", "f84b4fa9-d57b-45c1-a219-26dc19b7f661")
    frame = {
        "type": "control_request",
        "request_id": "native-1",
        "request": {
            "subtype": "can_use_tool",
            "tool_name": "Bash",
            "tool_use_id": "toolu_1",
            "input": tool_input
            or {"command": "npm test", "description": "Run the tests", "timeout": 120000},
            "permission_suggestions": [
                {
                    "type": "addRules",
                    "behavior": "allow",
                    "rules": [{"toolName": "Bash", "ruleContent": "npm:*"}],
                    "destination": "localSettings",
                }
            ],  # fmt: skip
            **(request or {}),
        },
    }
    (event,) = [e for e in codec.feed(frame) if e.kind == "approval"]
    return {
        "request_id": "req-1",
        "turn_id": "turn-1",
        "kind": event.data["tool"],
        "payload": native_runtime._payload(event.data["summary"]),
        "payload_digest": event.data["payload_digest"],
        "choices": event.data["choices"],
    }


def test_a_claude_bash_prompt_is_read_back_and_allowed_once_through_its_route(monkeypatch):
    req = _claude_req()
    assert pending_question.api_request([req])["payload"] == {"command": "npm test"}
    r = _rig(monkeypatch, _api_body(req), snap={"pending_requests": [req]})

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    assert r.said_text()[1].startswith("deploy in infra asks permission to run: npm test. ")
    (body,) = _decision_posts(r)
    assert body["decision"] == "approve" and body["expected_digest"] == req["payload_digest"]
    assert "grant" not in body  # the prompt's suggestions are never given by voice


@pytest.mark.parametrize(
    "request_extra, tool_input",
    [
        ({"blocked_path": "/etc/hosts"}, None),  # context the Commander would not hear
        ({"decision_reason": "outside the project"}, None),
        ({"title": "Claude wants to run a command"}, None),
        ({"display_name": "Shell"}, None),
        ({"mcp_server": {"name": "fixture", "source": "dynamic"}}, None),
        ({"requires_user_interaction": True}, None),
        (None, {"command": "npm test", "run_in_background": True}),
        (None, {"command": "npm test", "dangerouslyDisableSandbox": True}),
        (None, {"command": "npm test", "timeout": "soon"}),
        (None, {"description": "no command at all"}),
        ({"tool_name": "Write"}, {"file_path": "/srv/app/a.py", "content": "x"}),
    ],
)
def test_a_claude_prompt_with_anything_unheard_is_for_the_screen(request_extra, tool_input):
    req = _claude_req(request=request_extra, tool_input=tool_input)
    assert pending_question.api_request([req])["payload"] is None
    assert voice_calls.needs_you_cards(_api_body(req)["rows"]) == []


def test_a_claude_background_task_prompt_is_for_the_screen():
    req = _claude_req()
    req["payload"]["background_task"] = {"id": "task-1"}
    assert pending_question.api_request([req])["payload"] is None


# --- a card names its session, turn and request (Hermes, #2769) --------------------------------


def _two_sessions(second_turn: str = "turn-1") -> list[dict]:
    """Two live API sessions whose native request ids are the same."""
    other = "claude-api:b2"
    api = {
        API: {"kind": "approval", "since": 900.0,
              "request": pending_question.api_request([_perm_req()])},
        other: {"kind": "approval", "since": 901.0,
                "request": pending_question.api_request([_perm_req(
                    payload={"command": "make deploy"}, turn_id=second_turn)])},
    }  # fmt: skip
    cards = [dict(_card(k, t, "infra"), intervention_required=False)
             for k, t in ((API, "deploy"), (other, "release"))]  # fmt: skip
    rows = needs_you.build(cards, [], set(), observe=lambda r: None, now=1000.0,
                           api_requests=api)["rows"]  # fmt: skip
    return voice_calls.needs_you_cards(rows)


@pytest.mark.parametrize("second_turn", ["turn-1", "turn-2"])
def test_the_same_request_id_in_two_sessions_is_two_cards(second_turn):
    cards = _two_sessions(second_turn)
    by_id = {c["id"]: c for c in cards}
    assert len(by_id) == 2
    assert by_id[CARD]["session"] == API and by_id[CARD]["line"].endswith("npm test, in /srv/app.")


def test_a_new_turn_reusing_a_request_id_is_a_new_card():
    turn_two = _api_body(_perm_req(turn_id="turn-2"))
    (card,) = voice_calls.needs_you_cards(turn_two["rows"])
    assert card["id"] != CARD
    changed = _api_body(_perm_req(payload_digest="sha256:other"))
    (card,) = voice_calls.needs_you_cards(changed["rows"])
    assert card["id"] != CARD


def test_a_report_card_names_its_session():
    (card,) = voice_calls.needs_you_cards(_report_body()["rows"])
    assert card["id"] == voice_calls._card_key(voice_calls.REPORT_CARD_PREFIX, REP, "rep-1")


# --- answering an API question by voice --------------------------------------------------------


def test_an_api_question_is_answered_with_the_label_as_read(monkeypatch):
    r = _rig(monkeypatch, _api_body(_ask_req(), kind="question"),
             snap={"pending_requests": [_ask_req()]})  # fmt: skip

    async def go():
        await r.ask("What needs me?")
        assert r.said_text()[-1] == (
            "deploy in infra asks: Which database should I use? Which one: Postgres or SQLite?"
        )
        await r.readback_played()
        await r.ask("The second one.")

    run(go())
    (body,) = _decision_posts(r)
    assert body["decision"] == "answer"
    assert body["answers"] == [{"selected": ["SQLite"]}]
    assert (body["request_id"], body["turn_id"], body["expected_digest"]) == (
        "req-2", "turn-2", DIGEST)  # fmt: skip
    assert r.said_text()[-1] == "Chosen: SQLite."


def test_a_judged_pick_answers_the_api_question_with_its_own_option(monkeypatch):
    r = _rig(monkeypatch, _api_body(_ask_req(), kind="question"),
             snap={"pending_requests": [_ask_req()]})  # fmt: skip
    r.decision_verdict = ("pick", 0)

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Let's go with Postgres")

    run(go())
    assert [b["answers"] for b in _decision_posts(r)] == [[{"selected": ["Postgres"]}]]
    # the judge is shown only the kind and the options as read (`decision_item`)
    assert r.decided[0][0]["kind"] == "menu"


@pytest.mark.parametrize(
    "req",
    [
        _ask_req([{"question": "Pick", "multiSelect": True,
                   "options": [{"label": "A"}, {"label": "B"}]}]),
        _ask_req([{"question": "Pick", "options": [{"label": f"o{i}"} for i in range(6)]}]),
        _ask_req([{"question": "Pick", "options": [{"label": "A"}, {"label": "A"}]}]),
        _ask_req([{"question": "Pick", "options": [{"label": "A", "description": "fast"},
                                                   {"label": "B"}]}]),
        _ask_req(choices=("cancel",)),  # an old worker: answered as a message, on screen
    ],
)  # fmt: skip
def test_what_an_api_question_card_never_is(req):
    body = _api_body(req, kind="question")
    assert voice_calls.needs_you_cards(body["rows"]) == []


# --- answering an agent's report by voice ------------------------------------------------------


def test_a_report_is_answered_by_option_number_through_its_route(monkeypatch):
    r = _rig(monkeypatch, _report_body())

    async def go():
        await r.ask("What needs me?")
        assert r.said_text()[-1] == (
            "merge bot in web asks you to decide: Which branch should I merge into? "
            "Which one: main or release?"
        )
        await r.readback_played()
        await r.ask("The second one.")

    run(go())
    assert _posts(r)[-1] == (f"/api/needs-you/{REP}/report/answer",
                             {"report_id": "rep-1", "option": 2})  # fmt: skip
    assert r.said_text()[-1] == "Chosen: release."


def test_a_report_whose_answer_cannot_be_delivered_now_is_not_offered():
    assert voice_calls.needs_you_cards(_report_body(available=False)["rows"]) == []
    blocked = _report_body(_report("blocked"))
    assert voice_calls.needs_you_cards(blocked["rows"]) == []


@pytest.mark.parametrize(
    "answer, said",
    [
        ((200, {"state": "delivered", "outcome": "delivered"}), "Chosen: main."),
        ((200, {"state": "failed", "outcome": "uncertain"}), UNSURE),
        ((200, {"state": "stale", "outcome": "stale"}), NOT_SENT),
        ((409, {"detail": "x", "code": "stale"}), NOT_SENT),
        ((409, {"detail": "x", "code": "spent"}), UNSURE),  # an answer may already have gone
        ((409, {"detail": "x", "code": "uncertain"}), UNSURE),
        ((503, {"detail": "x", "code": "unknown"}), UNSURE),
        (RuntimeError("connection reset"), UNSURE),
    ],
)
def test_a_report_answer_is_said_as_the_route_answered_and_never_resent(answer, said, monkeypatch):
    r = _rig(monkeypatch, _report_body(), answer=answer)

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("The first one.")

    run(go())
    assert len(_decision_posts(r)) == 1
    assert r.said_text()[-1] == said


# --- HQ never answers --------------------------------------------------------------------------


def test_hq_only_offers_and_nothing_is_decided_without_the_commanders_reply(monkeypatch):
    for body in (_api_body(_perm_req()), _report_body()):
        r = _rig(monkeypatch, body)

        async def go(r=r):
            await r.ask("What needs me?")
            await r.readback_played()

        run(go())
        assert _decision_posts(r) == []
    # `offer_decisions` names what the call may read back; it settles nothing itself
    result, turn = _tool(_api_body(_perm_req()), monkeypatch)
    out, _ = run(ask_orchestrator._offer_decisions(turn, {"decisions": [CARD]}))
    assert turn.offers == [CARD] and "offered" in out


# --- #2455: a yes said over the read-back ------------------------------------------------------


def test_a_yes_over_the_read_back_brings_the_card_back_never_to_hq(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        first = r.said_text()[-1]
        await r.ask("Okay, okay, okay started")  # over the read-back: it was never armed
        assert r.said_text()[-1] == first  # read back again, nothing decided
        assert r.call.challenge["armed_at"] is None
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    assert r.asked == [voice_calls.NEEDS_YOU_CHIP]  # never an HQ question
    assert [b["decision"] for b in _decision_posts(r)] == ["approve"]


def test_a_yes_over_an_hq_cards_read_back_brings_that_card_back(monkeypatch):
    pid = "0" * 31 + "9"
    r = Rig(monkeypatch, {"proposals": [{"kind": "session", "action_id": pid,
                                         "title": "docs refresh",
                                         "text": "Refresh the install docs."}]})  # fmt: skip
    monkeypatch.setattr(ask_proposals, "views", lambda cid: ("ok", {pid: {"state": "pending"}}))
    r.verdict = ("confirm", 0)

    async def go():
        await r.ask("Start a docs session")
        first = r.said_text()[-1]
        await r.ask("Please start this session")
        assert r.said_text()[-1] == first
        await r.readback_played()
        await r.ask("Yes, go on then")

    run(go())
    assert r.asked == ["Start a docs session"]
    assert [p for m, p, _ in r.routes if m == "POST"] == [f"/api/ask/proposals/{pid}/decide"]


def test_a_yes_for_a_card_settled_meanwhile_brings_nothing_back(monkeypatch):
    pid = "0" * 31 + "9"
    r = Rig(monkeypatch, {"proposals": [{"kind": "session", "action_id": pid,
                                         "title": "docs refresh",
                                         "text": "Refresh the install docs."}]})  # fmt: skip
    monkeypatch.setattr(ask_proposals, "views", lambda cid: ("ok", {pid: {"state": "started"}}))

    async def go():
        await r.ask("Start a docs session")
        await r.ask("yes")

    run(go())
    assert r.said_text()[-1] == CHANGED
    assert r.call.challenge is None and r.asked == ["Start a docs session"]
    assert not [p for m, p, _ in r.routes if m == "POST"]


@pytest.mark.parametrize(
    "between",
    ["question", "tap", "mute", "stop", "expired"],
)
def test_a_yes_after_anything_newer_is_an_hq_question(between, monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        if between == "question":
            await r.ask("How is the build doing?")
        elif between == "tap":
            await r.call.on_card_decided(CARD)
        elif between == "mute":
            r.call.on_mute(True)
            r.call.on_mute(False)
        elif between == "stop":
            r.call.stop_turn()
        else:
            r.call.last_offer["at"] -= voice_calls.REOFFER_S + 1
        await r.ask("yes")

    run(go())
    assert r.asked[-1] == "yes"
    assert _decision_posts(r) == []


NOT_YES = ["Not yet.", "No, don't start it", "What does it do?", "wait", "the second one",
           "yes but change the folder first"]  # fmt: skip


@pytest.mark.parametrize("said", NOT_YES)
def test_only_a_bare_yes_brings_a_card_back(said, monkeypatch):
    assert voice_text.is_affirmative(said) is False
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.ask(said)

    run(go())
    assert _decision_posts(r) == []


@pytest.mark.parametrize("said", ["yes", "Okay, okay, okay started", "go ahead", "Yes please.",
                                  "start it", "sure, do it now"])  # fmt: skip
def test_bare_yeses(said):
    assert voice_text.is_affirmative(said) is True


def test_a_re_offer_never_extends_its_window(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        at = r.call.last_offer["at"]
        await r.ask("yes")
        assert r.call.last_offer["at"] == at

    run(go())


def test_a_judged_non_answer_is_never_brought_back(monkeypatch):
    """The judge said an ARMED card's reply was no answer: the words are a question, and are not
    taken as a yes that brings the card back (they come back `captioned`)."""
    pid = "0" * 31 + "9"
    r = Rig(monkeypatch, {"proposals": [{"kind": "session", "action_id": pid,
                                         "title": "docs refresh",
                                         "text": "Refresh the install docs."}]})  # fmt: skip
    monkeypatch.setattr(ask_proposals, "views", lambda cid: ("ok", {pid: {"state": "pending"}}))
    r.verdict = ("other", None)

    async def go():
        await r.ask("Start a docs session")
        await r.readback_played()
        await r.ask("okay started")

    run(go())
    assert r.asked == ["Start a docs session", "okay started"]
    assert not [p for m, p, _ in r.routes if m == "POST"]


# --- P4 (N4, #2494 comment 163551): "always allow" said explicitly --------------------------------

GRANT = {"id": "g0123456789abcdef", "scope": "persistent",
         "label": "Always allow `npm` and any command starting with it · saved to this project, "
                  "only you (.claude/settings.local.json)"}  # fmt: skip
GRANT_SAID = ("always allow npm and any command starting with it, saved to this project, "
              "only you (.claude/settings.local.json)")  # fmt: skip


def _granting(*grants: dict) -> dict:
    return _perm_req(always=list(grants or (GRANT,)))


@pytest.mark.parametrize(
    "said, yes",
    [
        ("Always allow", True),
        ("allow it always", True),
        ("Yes, always.", True),
        ("always", True),
        ("Immer erlauben", True),
        ("für immer", True),
        ("allow it", False),
        ("don't always allow it", False),
        ("not always", False),
        ("allow it for this session", False),
        ("always allow everything", False),
        ("always?", False),
    ],
)
def test_always_allow_is_only_said_in_so_many_words(said, yes):
    assert voice_text.is_always_allow(said) is yes


def test_the_projection_carries_the_one_grant_the_request_offers():
    assert pending_question.api_request([_granting()])["always"] == {
        "id": GRANT["id"], "label": GRANT["label"]}  # fmt: skip
    two = dict(GRANT, id="g" + "1" * 16)
    assert pending_question.api_request([_granting(GRANT, two)])["always"] is None
    assert pending_question.api_request([_granting(dict(GRANT, id="x"))])["always"] is None
    no_choice = _perm_req(always=[GRANT], choices=("approve", "reject"))
    assert pending_question.api_request([no_choice])["always"] is None


def test_always_allow_said_explicitly_gives_the_grant_the_read_back_named(monkeypatch):
    r = _rig(monkeypatch, _api_body(_granting()), snap={"pending_requests": [_granting()]})

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Always allow it.")

    run(go())
    assert r.said_text()[1].endswith(f"Or say always allow, and I'll {GRANT_SAID}.")
    (body,) = _decision_posts(r)
    assert body["decision"] == "always" and body["grant"] == GRANT["id"]
    assert body["expected_digest"] == DIGEST
    assert r.said_text()[-1] == "Always allowed."


def test_allow_still_means_once_when_always_is_on_offer(monkeypatch):
    r = _rig(monkeypatch, _api_body(_granting()), snap={"pending_requests": [_granting()]})

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Allow it.")

    run(go())
    (body,) = _decision_posts(r)
    assert body["decision"] == "approve" and "grant" not in body


@pytest.mark.parametrize("said", ["allow it for this session", "allow everything",
                                  "don't ask again"])  # fmt: skip
def test_another_broader_allow_is_told_how_to_say_it(said, monkeypatch):
    r = _rig(monkeypatch, _api_body(_granting()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask(said)

    run(go())
    assert _decision_posts(r) == []
    assert r.said_text()[-1] == voice_text.call_line("reply.always_how")


@pytest.mark.parametrize(
    "req",
    [
        _granting(GRANT, dict(GRANT, id="g" + "1" * 16)),  # two grants: which one?
        _granting(dict(GRANT, label="Always allow `rm *` · this session only")),  # markup
        _perm_req(always=[GRANT], choices=("reject", "always")),  # no allow at all
    ],
)
def test_always_is_not_given_when_the_read_back_could_not_name_it(req, monkeypatch):
    r = _rig(monkeypatch, _api_body(req), snap={"pending_requests": [req]})

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        await r.ask("Always allow it.")

    run(go())
    assert "always allow" not in r.said_text()[1].lower()
    assert all(b["decision"] != "always" for b in _decision_posts(r))


# --- P4 (N4): a yes after a read-back heard in full answers it ---------------------------------


def _expire(r: Rig) -> None:
    r.call.challenge["expires_at"] = time.monotonic() - 0.01


def test_a_yes_after_the_window_answers_a_card_heard_in_full(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        _expire(r)
        reads = len(r.said_text())
        await r.ask("Yes.")
        assert len([t for t in r.said_text()[reads:] if "asks permission" in t]) == 0

    run(go())
    assert r.asked == [voice_calls.NEEDS_YOU_CHIP]  # never an HQ question
    assert [b["decision"] for b in _decision_posts(r)] == ["approve"]
    assert r.said_text()[-1] == "Allowed, once."


def test_a_yes_after_the_window_refuses_a_card_that_only_asked_to_refuse(monkeypatch):
    req = _perm_req(choices=("reject",))
    r = _rig(monkeypatch, _api_body(req), snap={"pending_requests": [req]})

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        _expire(r)
        await r.ask("Okay.")

    run(go())
    assert [b["decision"] for b in _decision_posts(r)] == ["reject"]


def test_a_yes_after_the_window_on_a_question_reads_it_again(monkeypatch):
    r = _rig(monkeypatch, _api_body(_ask_req(), kind="question"),
             snap={"pending_requests": [_ask_req()]})  # fmt: skip

    async def go():
        await r.ask("What needs me?")
        first = r.said_text()[-1]
        await r.readback_played()
        _expire(r)
        await r.ask("Yes.")
        assert r.said_text()[-1] == first  # a yes names no option: read it again

    run(go())
    assert _decision_posts(r) == []


def test_a_yes_after_the_window_for_a_changed_request_decides_nothing(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        _expire(r)
        r.needs_body = _api_body(_perm_req(payload_digest="sha256:other"))
        await r.ask("Yes.")

    run(go())
    assert _decision_posts(r) == []
    assert r.said_text()[-1] == CHANGED


async def _speak_up(r: Rig) -> None:
    await r.ev(t="user_started")


async def _type(r: Rig) -> None:
    r.call.on_typed_turn()


async def _mute_and_back(r: Rig) -> None:
    r.call.on_mute(True)
    r.call.on_mute(False)


@pytest.mark.parametrize("revoke", [_speak_up, _type, _mute_and_back])
def test_a_late_yes_is_void_once_anything_happens_before_its_route(revoke, monkeypatch):
    """Hermes on #2780: the late yes carries the reply's whole fence to the LAST boundary. The
    live snapshot read is parked while the Commander speaks, types or mutes: nothing is sent."""
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        _expire(r)
        r.during_read = lambda: revoke(r)
        await r.ask("Yes.")

    run(go())
    assert [p for m, p, _ in r.routes if m == "GET" and p.endswith(API)]  # the read happened
    assert _decision_posts(r) == []


def test_an_overtaken_late_yes_answers_nothing(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        _expire(r)
        await r.ev(t="user_started")
        yes_turn = r.turn
        await r.ev(t="user_started")  # a newer turn began before the yes landed
        await r.ev(t="utterance", text="Yes.", turn=yes_turn)
        await r.side()

    run(go())
    assert _decision_posts(r) == []


def test_a_late_yes_past_the_offers_window_answers_nothing(monkeypatch):
    r = _rig(monkeypatch, _api_body(_perm_req()))

    async def go():
        await r.ask("What needs me?")
        await r.readback_played()
        _expire(r)
        r.call.last_offer["at"] -= voice_calls.REOFFER_S + 1
        await r.ask("Yes.")

    run(go())
    assert _decision_posts(r) == []


def test_a_yes_after_a_clarification_never_answers_the_card(monkeypatch):
    """Hermes on #2780: "dismiss all" on one card asks "Which one should I drop?"; a late yes to
    THAT question must not confirm the card's own action. The positive control is above."""
    pid = "0" * 31 + "9"
    r = Rig(monkeypatch, {"proposals": [{"kind": "session", "action_id": pid,
                                         "title": "docs refresh",
                                         "text": "Refresh the install docs."}]})  # fmt: skip
    monkeypatch.setattr(ask_proposals, "views", lambda cid: ("ok", {pid: {"state": "pending"}}))
    r.verdict = ("dismiss_all", None)

    async def go():
        await r.ask("Start a docs session")
        await r.readback_played()
        await r.ask("dismiss all")  # HQ: "I can only drop one at a time. Which one…?"
        await r.readback_played()  # the clarification played in full
        _expire(r)
        await r.ask("Yes.")

    run(go())
    assert [p for m, p, _ in r.routes if m == "POST"] == []


def test_a_late_yes_confirms_an_hq_card_heard_in_full(monkeypatch):
    pid = "0" * 31 + "9"
    r = Rig(monkeypatch, {"proposals": [{"kind": "session", "action_id": pid,
                                         "title": "docs refresh",
                                         "text": "Refresh the install docs."}]})  # fmt: skip
    monkeypatch.setattr(ask_proposals, "views", lambda cid: ("ok", {pid: {"state": "pending"}}))

    async def go():
        await r.ask("Start a docs session")
        await r.readback_played()
        _expire(r)
        await r.ask("Yes.")

    run(go())
    assert [p for m, p, _ in r.routes if m == "POST"] == [f"/api/ask/proposals/{pid}/decide"]
