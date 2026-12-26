"""Finer notification routing (#2801, epic #2603 P7b): a workflow's own notices as route kinds,
and a route limited to "only these sources".

Two things are pinned here, against the real bell, ledger, connector store and automations store
(the harness, with its fake Telegram and Matrix, is `test_notify_routes`'s):

- **The new kinds.** Each of a workflow's four notices carries a producer-minted tag
  (``wf:<workflow id>:<what>:<run id>``), joins only a route that ticked its kind, asks HQ for no
  line, and a paused or stopped copy is marked resolved when the notice is taken back while a
  failed or finished one never is.
- **The source limit.** One predicate (`notify_routes.source_allows`) at the join, the claim, the
  send's strict re-read and the outbound boundary: only a row whose stored source is picked AND
  still exists. It only narrows: no source, another kind, a gone id and an unreadable read never
  match, and unknown is held, never sent on a guess.
"""

# ruff: noqa: F811 — `prov` is the imported fixture and every test's argument
from __future__ import annotations

import asyncio
import time

import pytest

from agent_sessions import automations_store as astore
from agent_sessions import hq_dispatch, notifications, notify_routes
from agent_sessions.connectors import service, store
from agent_sessions.workflows import notices
from test_hq_dispatch import announce_automation, announce_needs_you
from test_notify_rooms import CREW, matrix, room_route, turn_on
from test_notify_routes import (
    ORIGIN,
    _settings,
    deliveries,
    enable,
    ledger,
    mx_route,
    only,
    pass_,
    prov,  # noqa: F401 — the providers fixture
    tg_route,
)

WID = "02cdbcc4017e08eb"  # a workflow (install) id; real ids are random hex like these
WID2 = "7e1a90b35cd4f268"
A_WF = "5f0c2e91a7b3d684"  # the automation that workflow WID set up
A_WF2 = "c41d7a06e9b2538f"
A1 = "9b05c83b47d2471c"  # an automation built by hand
A2 = "2d711642b726b044"
WF = {"id": WID, "title": "Watch a price"}
WF2 = {"id": WID2, "title": "Triage issues"}
RUN = "a" * 32
TROUBLE, FINISHED = "workflow trouble", "workflow finished"
DEFAULTS = list(store.NOTIFY_CLASSES_DEFAULT)


def automation(aid: str, name: str, wid: str | None = None) -> None:
    """One automation on record; with ``wid`` it says the workflow install ``wid`` made it."""
    made = {"kind": "workflow_gallery", "install": wid, "title": name} if wid else None
    with astore._tx() as con:
        con.execute(
            "INSERT INTO automations (id, name, config, pins, revision, made_from, created_at, "
            "updated_at) VALUES (?,?,?,?,1,?,?,?)",
            (aid, name, "{}", "{}", astore.json.dumps(made) if made else None, 1.0, 1.0),
        )


def delete_automation(aid: str) -> None:
    with astore._tx() as con:
        con.execute("DELETE FROM automations WHERE id=?", (aid,))


def wf(wid: str = WID) -> dict:
    return {"kind": "workflow", "id": wid}


def au(aid: str = A1) -> dict:
    return {"kind": "automation", "id": aid}


def texts(prov) -> list[str]:
    return [b["text"] for b in prov.sends()]


def row(tag: str) -> dict:
    (r,) = [
        r
        for r in notifications._read(notifications._notifications_path())
        if r.get("dispatch") == tag
    ]
    return r


def tag_of(what: str, wid: str = WID, run: str = RUN) -> str:
    return f"wf:{wid}:{what}:{run}"


def set_only(iid: str, sources: list[dict] | None) -> None:
    """Change a live route's source limit and nothing else, as the form's Save does: the pin and
    `since` stay (the route is on to the same destination)."""
    inst = next(i for i in store.read()["instances"] if i["id"] == iid)
    n = inst["notify"]
    body = {
        "enabled": True,
        "destination_id": n["destination"],
        **{k: n[k] for k in ("classes", "window_s", "quiet", "cap_per_hour", "include_line")},
        "only": sources or None,  # the form always sends the key: null is everything
    }
    settings = store.check_notify_body(body)
    store.set_notify(iid, settings, generation=inst["generation"], identity=None)


def count_reads(monkeypatch) -> list:
    calls: list = []
    real = astore.route_sources

    def counted(*a, **k):
        calls.append(a)
        return real(*a, **k)

    monkeypatch.setattr(astore, "route_sources", counted)
    return calls


# ---- the new kinds ------------------------------------------------------------------------------


def test_the_two_kinds_are_offered_and_off_until_ticked():
    assert {TROUBLE, FINISHED} <= set(store.NOTIFY_CLASSES)
    assert not {TROUBLE, FINISHED} & set(store.NOTIFY_CLASSES_DEFAULT)
    assert store._notify_defaults()["classes"] == DEFAULTS
    # No HQ line and no model call for either.
    assert {TROUBLE, FINISHED} <= hq_dispatch.NO_LINE_CLASSES
    for what in hq_dispatch.WORKFLOW_WHATS:
        tag = tag_of(what)
        assert notifications.valid_dispatch_tag(tag)
        assert hq_dispatch.class_of(tag) == (FINISHED if what == "finished" else TROUBLE)
    # Only these four, an install id and a run id: nothing else is a workflow tag.
    for bad in ("wf:xyz:paused:r1", f"wf:{WID}:resumed:{RUN}", f"wf:{WID}:paused:", f"wf:{WID}"):
        assert not notifications.valid_dispatch_tag(bad)
    assert hq_dispatch.class_of(f"wf:{WID}:resumed:{RUN}") is None


LABELS = {
    "paused": "Workflow paused",
    "stopped": "Workflow run stopped",
    "failed": "Workflow run failed",
    "finished": "Workflow finished",
}


def raise_notice(what: str, w: dict = WF, run: str = RUN) -> dict | None:
    if what == "paused":
        return notices.paused(w, run, 3)
    if what == "stopped":
        return notices.stopped(w, run, "stopped after 30 minutes")
    if what == "failed":
        return notices.failed(w, run)
    return notices.finished(w, run)


@pytest.mark.parametrize("what", ["paused", "stopped", "failed", "finished"])
def test_each_notice_joins_a_route_that_ticked_its_kind_and_asks_hq_for_no_line(what, prov):
    cls = FINISHED if what == "finished" else TROUBLE
    tg_route(classes=[cls])
    rec = raise_notice(what)
    tag = tag_of(what)
    assert rec["dispatch"] == tag and row(tag)["action_id"] == f"workflow:{WID}:{what}:{RUN}"
    pass_()
    # The fixed label, the workflow's guarded name and the link: no reason, no report.
    assert texts(prov) == [
        f"BattleLab · 1 event\n• {LABELS[what]} · Workflow Watch a price — {ORIGIN}/workflows/{WID}"
    ]
    assert "Paused after" not in texts(prov)[0] and "time limit" not in texts(prov)[0]
    assert only()["sent"] == [tag]
    assert ledger()["snap"][f"{only_route()}|{tag}"]["class"] == cls
    # NO HQ LINE: never enqueued by the producer, and never reconciled by HQ's own pass.
    assert hq_dispatch.enqueue(tag, {"class": cls, "age_min": 0}, {}) is None
    hq_dispatch._housekeep(time.time() + hq_dispatch.RECONCILE_GRACE_S + 60)
    doc = hq_dispatch._read_strict()
    assert tag not in doc["member_of"] and doc["bundles"] == {} and doc["claims"] == {}


def only_route() -> str:
    (b,) = ledger()["bundles"].values()
    return b["route"]


@pytest.mark.parametrize("what", ["paused", "stopped", "failed", "finished"])
@pytest.mark.parametrize("classes", [DEFAULTS, "other"])
def test_a_notice_never_joins_a_route_that_did_not_tick_its_kind(classes, what, prov):
    other = [TROUBLE] if what == "finished" else [FINISHED]
    tg_route(classes=DEFAULTS if classes == DEFAULTS else other)
    raise_notice(what)
    assert pass_() == {"claimed": 0, "edits": 0}
    assert prov.sends() == [] and ledger()["member_of"] == {}


def test_a_route_with_hqs_line_sends_a_workflow_notice_without_waiting_for_one(prov):
    tg_route(classes=[TROUBLE], include_line=True)
    notices.failed(WF, RUN)
    assert pass_().get("waiting") is None
    assert len(prov.sends()) == 1 and "HQ" not in texts(prov)[0]


def test_a_paused_copy_is_marked_resolved_when_the_notice_is_taken_back(prov):
    tg_route(classes=[TROUBLE])
    notices.paused(WF, RUN, 2)
    pass_()
    (sent,) = texts(prov)
    assert only()["state"] == "delivered"  # it can still be marked
    pass_(5)
    assert prov.edits() == []  # still paused: nothing to mark
    assert notices.recovered(WF) == 1  # the next successful run takes the notice back
    pass_(10)
    (edit,) = prov.edits()
    assert edit["text"] == (
        f"BattleLab · ✓ resolved\n• ✓ Workflow paused · Workflow Watch a price — "
        f"{ORIGIN}/workflows/{WID}"
    )
    assert only()["state"] == "retracted" and sent != edit["text"]


def test_a_stopped_copy_is_marked_resolved_when_a_later_run_finishes_or_it_is_dismissed(prov):
    tg_route(classes=[TROUBLE])
    notices.stopped(WF, RUN, "stopped after 30 minutes")
    pass_()
    notices.finished(WF, "b" * 32)  # a later run finished: the stop notice is taken back
    pass_(10)
    (edit,) = prov.edits()
    assert edit["text"].startswith("BattleLab · ✓ resolved\n• ✓ Workflow run stopped")
    # Dismissed by the operator reads the same.
    notices.stopped(WF, "c" * 32, "stopped after 30 minutes")
    pass_(20)
    notifications.dismiss([row(tag_of("stopped", run="c" * 32))["id"]])
    pass_(30)
    assert len(prov.edits()) == 2 and [d["state"] for d in deliveries()] == ["retracted"] * 2


@pytest.mark.parametrize("what", ["failed", "finished"])
def test_a_failed_or_finished_copy_is_never_marked(what, prov):
    tg_route(classes=[TROUBLE, FINISHED])
    raise_notice(what)
    pass_()
    assert only()["state"] == "delivered_final"  # nothing is owed: it never resolves
    notifications.dismiss([row(tag_of(what))["id"]])  # even with its row gone
    pass_(10), pass_(20)
    assert prov.edits() == [] and only()["state"] == "delivered_final"
    assert notify_routes.Resolver({}, [])(tag_of(what)) == "open"


def test_a_failed_run_beside_a_pause_keeps_the_header_when_the_pause_resolves(prov):
    tg_route(classes=[TROUBLE], window_s=60)
    notices.failed(WF, RUN)
    notices.paused(WF, "b" * 32, 3)
    pass_(), pass_(65)
    assert only()["state"] == "delivered"  # the pause is owed its mark
    notices.recovered(WF)
    pass_(70)
    (edit,) = prov.edits()
    lines = edit["text"].split("\n")
    assert lines[0] == "BattleLab · 2 events"  # a failed run is never marked
    assert lines[1].startswith("• Workflow run failed") and lines[2].startswith("• ✓ Workflow pa")
    assert only()["state"] == "retracted"


def test_a_paused_member_is_unknown_while_the_bell_cant_be_read(prov, monkeypatch):
    resolve = notify_routes.Resolver(None)
    assert resolve(tag_of("paused")) == "unknown" and resolve(tag_of("stopped")) == "unknown"
    assert resolve(tag_of("failed")) == "open" and resolve(tag_of("finished")) == "open"
    # At the send: held, and decided by a later pass.
    tg_route(classes=[TROUBLE])
    notices.paused(WF, RUN, 2)
    real, calls = notify_routes._bell, {"n": 0}

    def bell():
        calls["n"] += 1
        return real() if calls["n"] == 1 else None

    monkeypatch.setattr(notify_routes, "_bell", bell)
    pass_()
    assert prov.sends() == [] and only()["state"] == "held_unknown"
    monkeypatch.setattr(notify_routes, "_bell", real)
    pass_()
    assert len(prov.sends()) == 1


def test_a_finished_notice_is_one_member_per_run_however_often_it_reports(prov):
    tg_route(classes=[FINISHED])
    notices.finished(WF, RUN)
    pass_()
    notifications.dismiss([row(tag_of("finished"))["id"]])
    assert notices.finished(WF, RUN) is not None  # the same run reports again: its row is back
    pass_(5)
    assert len(prov.sends()) == 1  # the same tag: never a member twice
    notices.finished(WF, "b" * 32)  # the next run replaces the row and is its own event
    pass_(10)
    assert len(prov.sends()) == 2


def test_the_bell_and_the_push_of_a_notice_are_unchanged(monkeypatch):
    pushed: list[dict] = []
    monkeypatch.setattr(notifications, "list_subscriptions", lambda path=None: [{"id": "d1"}])
    monkeypatch.setattr(notifications, "fanout", lambda rec, *a, **k: pushed.append(rec))
    paused = notices.paused(WF, RUN, 3)
    assert paused["title"] == "Workflow paused: Watch a price"
    assert paused["reason"] == "Paused after 3 failed runs in a row. Resume it on its page."
    assert paused["source"] == {"kind": "workflow", "id": WID, "name": "Watch a price"}
    assert notifications._link(paused) == f"/workflows/{WID}"
    done = notices.finished(WF, "b" * 32)
    assert [p["action_id"] for p in pushed] == [paused["action_id"]]  # finished never pushes
    assert done["dispatch"] == tag_of("finished", run="b" * 32)
    # The tag is in the push's in-flight fence while the row is written and pushed (push first).
    seen: list[bool] = []
    monkeypatch.setattr(
        notifications,
        "fanout",
        lambda rec, *a, **k: seen.append(hq_dispatch.in_flight(rec["dispatch"])),
    )
    failed = notices.failed(WF, "c" * 32)
    assert seen == [True] and not hq_dispatch.in_flight(failed["dispatch"])


# ---- only these sources: the body, the store, the view ------------------------------------------


BODY = {"enabled": True, "destination_id": "42", "classes": ["needs you"], "window_s": 60,
        "quiet": None, "cap_per_hour": 20, "include_line": False}  # fmt: skip


def test_the_four_body_shapes_and_a_body_without_only_is_everything():
    assert store.check_notify_body(BODY)["only"] is None
    room = {**BODY, "audience": "room", "confirm_members": 3}
    assert store.check_notify_body(room)["only"] is None
    picked = [wf(), au()]
    assert store.check_notify_body({**BODY, "only": picked})["only"] == picked
    assert store.check_notify_body({**room, "only": picked})["only"] == picked
    # `only: null` is everything, said in so many words; whether the key came is kept, because
    # a body without it is an older page's (the test below).
    for body in (BODY, room):
        assert store.check_notify_body(body)["only_given"] is False
        said = store.check_notify_body({**body, "only": None})
        assert said["only"] is None and said["only_given"] is True
    assert store.check_notify_body({**BODY, "only": picked})["only_given"] is True


def test_an_older_pages_body_cant_widen_a_limited_route(prov):
    """A page loaded from a build that never knew the limit sends no `only` key. Saving it on a
    limited route would silently go back to everything, so it is refused in words, on or off,
    and nothing changes. On a route that is not limited it saves as it always did."""
    iid = tg_route(classes=DEFAULTS)
    inst = store.read()["instances"][0]
    old = {**BODY, "classes": DEFAULTS, "window_s": 0}
    assert "only" not in old
    # Not limited: the older page's body saves, and the block has no key.
    store.set_notify(
        iid, store.check_notify_body(old), generation=inst["generation"], identity=None
    )
    assert "only" not in store.read()["instances"][0]["notify"]
    set_only(iid, [wf(), au()])
    before = _raw()
    for body in (old, {**old, "enabled": False}, {**old, "classes": ["needs you"]}):
        with pytest.raises(store.Refused) as e:
            store.set_notify(
                iid, store.check_notify_body(body), generation=inst["generation"], identity=None
            )
        assert e.value.code == "bad_only" and "reload the page" in str(e.value)
        assert _raw() == before  # nothing written: still limited, still on
    # Settings handed over without saying whether the key came are an older page's too.
    bare = {k: v for k, v in store.check_notify_body(old).items() if k != "only_given"}
    with pytest.raises(store.Refused) as e:
        store.set_notify(iid, bare, generation=inst["generation"], identity=None)
    assert e.value.code == "bad_only" and _raw() == before
    # The current page says what it means: the list again, or null for everything.
    set_only(iid, [au()])
    assert store.read()["instances"][0]["notify"]["only"] == [au()]
    set_only(iid, None)
    assert "only" not in store.read()["instances"][0]["notify"]
    # And from there the older page's body works again: there is nothing to widen.
    store.set_notify(
        iid, store.check_notify_body(old), generation=inst["generation"], identity=None
    )
    assert "only" not in store.read()["instances"][0]["notify"]


@pytest.mark.parametrize(
    "bad",
    [
        [],  # an empty list is refused: never "everything"
        "workflow",
        [wf(), wf()],  # a duplicate
        [{"kind": "session", "id": "claude:1"}],  # not pickable
        [{"kind": "mission", "id": "msn_" + "ab" * 16}],
        [{"kind": "workflow", "id": "not-an-id"}],
        [{"kind": "workflow", "id": WID, "name": "Watch a price"}],  # a name is never stored
        [{"kind": "automation"}],
        [{"kind": "automation", "id": 7}],
        [au(f"{i:016x}") for i in range(21)],  # at most 20
    ],
)
def test_a_malformed_or_empty_only_is_refused(bad):
    with pytest.raises(store.Refused) as e:
        store.check_notify_body({**BODY, "only": bad})
    assert e.value.code == "bad_only"
    assert not store.valid_only(bad)


def test_twenty_sources_are_accepted():
    picked = [au(f"{i:016x}") for i in range(20)]
    assert store.check_notify_body({**BODY, "only": picked})["only"] == picked


def _raw() -> bytes:
    return store.store_path().read_bytes()


def test_a_route_saved_before_this_change_reads_and_re_saves_byte_for_byte(prov):
    iid = tg_route(classes=DEFAULTS)
    inst = store.read()["instances"][0]
    # Exactly the keys an older build wrote: no `only`, no `audience`.
    assert set(inst["notify"]) == set(store.NOTIFY_KEYS)
    before = _raw()
    # The same settings saved again (the page's Save with nothing changed) write the same block.
    s = store.check_notify_body({**BODY, "classes": DEFAULTS, "window_s": 0})
    store.set_notify(iid, s, generation=inst["generation"], identity=None)
    after = store.read()["instances"][0]
    assert after["notify"] == inst["notify"] and list(after["notify"]) == list(inst["notify"])
    assert _raw() == before
    # Limited, then back to everything: the key goes, and the block is the old shape again.
    set_only(iid, [wf()])
    assert store.read()["instances"][0]["notify"]["only"] == [wf()]
    set_only(iid, None)
    assert store.read()["instances"][0]["notify"] == inst["notify"]
    assert _raw() == before


def test_the_store_refuses_a_hand_edited_only(prov):
    import json

    iid = tg_route(only=[wf()])
    doc = json.loads(_raw())
    for bad in ([], [wf(), wf()], [{"kind": "session", "id": "x"}], "all"):
        doc["instances"][0]["notify"]["only"] = bad
        store.store_path().write_text(json.dumps(doc))
        with pytest.raises(store.StoreUnreadable):
            store.read()
    assert iid


def test_the_limit_is_kept_while_the_route_is_off_and_keeps_the_pin(prov):
    iid = tg_route(only=[wf()])
    since = store.read()["instances"][0]["notify"]["since"]
    enable(iid, "42", enabled=False, only=[wf(), au()])
    n = store.read()["instances"][0]["notify"]
    assert n["only"] == [wf(), au()] and not store.read()["instances"][0]["enabled"]["notify"]
    # Changing the limit of a live route is not a new pin: `since` stays.
    enable(iid, "42", only=[wf()])
    set_only(iid, [au()])
    n2 = store.read()["instances"][0]["notify"]
    assert n2["only"] == [au()] and n2["since"] != since  # off-then-on re-pinned once, above
    set_only(iid, [wf(), au()])
    assert store.read()["instances"][0]["notify"]["since"] == n2["since"]


def test_the_connectors_read_names_each_source_or_says_gone(prov, monkeypatch):
    automation(A_WF, "Watch a price (renamed)", WID)
    automation(A1, "Nightly docs")
    tg_route(only=[wf(), au(), au(A2), wf(WID2)])
    calls = count_reads(monkeypatch)
    view = service.catalog()["instances"][0]["notify"]
    assert view["only"] == [
        {"kind": "workflow", "id": WID, "name": "Watch a price (renamed)"},
        {"kind": "automation", "id": A1, "name": "Nightly docs"},
        {"kind": "automation", "id": A2, "gone": True},
        {"kind": "workflow", "id": WID2, "gone": True},
    ]
    assert len(calls) == 1
    # A gone id is shown, never dropped from the stored list, and nothing is stored but ids.
    assert store.read()["instances"][0]["notify"]["only"] == [wf(), au(), au(A2), wf(WID2)]
    # Unreadable is unknown: no entry is called gone.
    monkeypatch.setattr(astore, "route_sources", lambda *a, **k: None)
    view = service.catalog()["instances"][0]["notify"]
    assert all(
        e == {"kind": e["kind"], "id": e["id"], "name": "", "unknown": True} for e in view["only"]
    )
    assert len(view["only"]) == 4


def test_a_source_name_is_guarded_before_it_leaves(prov, monkeypatch):
    from agent_sessions import notify_source

    automation(A1, "Deploy with tok-late-1234567890")
    tg_route(only=[au()])
    monkeypatch.setattr(notify_source, "safe_name", lambda v, **k: "")
    assert service.catalog()["instances"][0]["notify"]["only"] == [
        {"kind": "automation", "id": A1, "name": ""}
    ]


def test_a_route_that_carries_everything_reads_only_null_and_costs_no_read(prov, monkeypatch):
    tg_route()
    calls = count_reads(monkeypatch)
    assert service.catalog()["instances"][0]["notify"]["only"] is None
    announce_automation(rid="r1")
    pass_()
    assert calls == [] and len(prov.sends()) == 1


def test_the_api_saves_and_returns_a_limit_and_refuses_an_empty_one(prov, auth_cfg):
    from test_ask_orchestrator import App

    a = App(auth_cfg)
    automation(A1, "Nightly docs")
    iid = tg_route()
    body = {**BODY, "window_s": 0, "classes": ["automation failed"], "only": [au(), wf()]}
    r = a.c.post(f"/api/connectors/instances/{iid}/notify", json=body, headers=a.hdr)
    assert r.status_code == 200, r.text
    assert r.json()["notify"]["only"] == [
        {"kind": "automation", "id": A1, "name": "Nightly docs"},
        {"kind": "workflow", "id": WID, "gone": True},
    ]
    (inst,) = a.c.get("/api/connectors").json()["instances"]
    assert inst["notify"]["only"] == r.json()["notify"]["only"]
    r = a.c.post(
        f"/api/connectors/instances/{iid}/notify", json={**body, "only": []}, headers=a.hdr
    )
    assert r.status_code == 422 and r.json()["code"] == "bad_only"
    assert store.read()["instances"][0]["notify"]["only"] == [au(), wf()]  # nothing changed
    # A page from an older build sends no `only` key: on this limited route it is refused in
    # words and nothing changes, so a stale page can't widen the route.
    stale = {k: v for k, v in body.items() if k != "only"}
    r = a.c.post(f"/api/connectors/instances/{iid}/notify", json=stale, headers=a.hdr)
    assert r.status_code == 422 and r.json()["code"] == "bad_only"
    assert "reload the page" in r.json()["detail"]
    assert store.read()["instances"][0]["notify"]["only"] == [au(), wf()]
    # Back to everything: `only: null`. The key is then gone from the store.
    r = a.c.post(
        f"/api/connectors/instances/{iid}/notify", json={**body, "only": None}, headers=a.hdr
    )
    assert r.status_code == 200 and r.json()["notify"]["only"] is None
    assert "only" not in store.read()["instances"][0]["notify"]
    # Not limited any more, so the older page's body saves as it always did.
    r = a.c.post(f"/api/connectors/instances/{iid}/notify", json=stale, headers=a.hdr)
    assert r.status_code == 200 and r.json()["notify"]["only"] is None


# ---- only these sources: what a limited route takes ----------------------------------------------


def test_what_a_workflows_source_id_is(prov):
    """What is stored in ``only`` is the stored row source's own ``{kind, id}``: a workflow is
    named by its WORKFLOW (install) id, never by its automation's id."""
    automation(A_WF, "Watch a price", WID)
    # Picked by its automation's id it matches nothing: the row's source says the workflow.
    tg_route(only=[au(A_WF)])
    paused = notices.paused(WF, RUN, 2)
    assert {k: paused["source"][k] for k in ("kind", "id")} == wf()
    pass_()
    assert prov.sends() == [] and ledger()["member_of"] == {}
    set_only(only_instance(), [wf()])
    pass_(2)
    assert len(prov.sends()) == 1


def only_instance() -> str:
    return store.read()["instances"][0]["id"]


def test_a_limited_route_takes_only_matching_rows(prov, monkeypatch):
    automation(A_WF, "Watch a price", WID)
    automation(A_WF2, "Triage issues", WID2)
    automation(A1, "Nightly docs")
    automation(A2, "Weekly report")
    tg_route(only=[wf(), au()])
    notices.paused(WF, RUN, 2)  # picked workflow
    notices.paused(WF2, RUN, 2)  # another workflow
    announce_automation(aid=A1, rid="r1", name="Nightly docs")  # picked automation
    announce_automation(aid=A2, rid="r2", name="Weekly report")  # another automation
    announce_needs_you(monkeypatch)  # a session: never pickable, so never taken
    pass_()
    assert sorted(ledger()["member_of"]) == sorted(
        f"{only_instance()}|{t}" for t in (tag_of("paused"), f"automation:{A1}:r1")
    )
    joined = "\n".join(texts(prov))
    assert "Workflow paused · Workflow Watch a price" in joined
    assert "Automation failed · Nightly docs" in joined
    assert "Triage" not in joined and "Weekly" not in joined and "Session" not in joined


def test_a_row_without_a_source_never_joins_a_limited_route(prov):
    automation(A1, "Nightly docs")
    tg_route(only=[au()])
    announce_automation(aid=A1, rid="r1")
    # A row written before sources existed (or whose source is not one): no source, no match,
    # even though its tag names the picked automation.
    p = notifications._notifications_path()
    rows, announced, eps = notifications._load_doc_strict(p)
    for r in rows:
        r.pop("source")
    notifications._write(p, rows, announced=announced)
    assert eps == {}
    pass_()
    assert prov.sends() == [] and ledger()["member_of"] == {}
    assert notify_routes.source_allows(store.read()["instances"][0], rows[0], None) is False
    assert notify_routes.source_allows(store.read()["instances"][0], None, None) is False


@pytest.mark.parametrize("kind", ["automation", "workflow"])
def test_a_gone_source_matches_nothing_and_is_not_dropped(kind, prov):
    """A picked id that never existed, or was deleted, matches nothing; it stays in the list."""
    picked = au() if kind == "automation" else wf()
    tg_route(only=[picked])
    if kind == "automation":
        announce_automation(aid=A1, rid="r1")
    else:
        notices.failed(WF, RUN)
    pass_()
    assert prov.sends() == [] and ledger()["member_of"] == {}
    assert store.read()["instances"][0]["notify"]["only"] == [picked]
    assert service.catalog()["instances"][0]["notify"]["only"] == [{**picked, "gone": True}]


def test_a_source_deleted_while_its_bell_row_and_bundle_remain_is_not_sent(prov):
    automation(A1, "Nightly docs")
    automation(A2, "Weekly report")
    tg_route(only=[au(), au(A2)], window_s=60)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    announce_automation(aid=A2, rid="r2", name="Weekly report")
    pass_()  # both joined; the bundle is open
    assert len(ledger()["member_of"]) == 2 and prov.sends() == []
    delete_automation(A1)  # its bell row and its membership remain
    assert len([r for r in notifications._read(notifications._notifications_path())]) == 2
    pass_(65)
    (text,) = texts(prov)
    assert "Weekly report" in text and "Nightly docs" not in text
    d = only()
    assert d["members"] == [f"automation:{A2}:r2"] and d["sent"] == d["members"]
    # With every member's source gone, nothing is sent and the skip is recorded.
    announce_automation(aid=A2, rid="r3", name="Weekly report")
    pass_(70)
    delete_automation(A2)
    pass_(140)
    assert len(prov.sends()) == 1
    assert sorted(d["state"] for d in deliveries()) == ["delivered_final", "skipped_source"]


def test_an_unreadable_existence_read_joins_nothing_and_a_later_pass_joins(prov, monkeypatch):
    automation(A1, "Nightly docs")
    tg_route(only=[au()])
    announce_automation(aid=A1, rid="r1")
    real = astore.route_sources
    monkeypatch.setattr(astore, "route_sources", lambda *a, **k: None)
    assert notify_routes.existing_for(store.read()["instances"]) is None
    pass_()
    assert prov.sends() == [] and ledger()["member_of"] == {} and deliveries() == []
    monkeypatch.setattr(astore, "route_sources", real)
    pass_(5)  # still within the join age
    assert len(prov.sends()) == 1


def test_an_unreadable_existence_read_holds_a_send_and_never_guesses(prov, monkeypatch):
    automation(A1, "Nightly docs")
    tg_route(only=[au()], window_s=60)
    announce_automation(aid=A1, rid="r1")
    pass_()  # joined while the read worked
    real = astore.route_sources
    monkeypatch.setattr(astore, "route_sources", lambda *a, **k: None)
    pass_(65)  # sealed and claimed; the send can't tell whether the source still exists
    assert prov.sends() == [] and only()["state"] == "held_unknown"
    pass_(70)
    assert prov.sends() == [] and only()["state"] == "held_unknown"
    monkeypatch.setattr(astore, "route_sources", real)
    pass_(75)
    assert len(prov.sends()) == 1 and only()["state"] == "delivered_final"


def test_a_source_the_pass_did_not_ask_about_is_unknown_and_an_unknown_expires_unsent(
    prov, monkeypatch
):
    """The route is limited between the pass's snapshot and the send's re-read. The snapshot was
    never asked about that source, so it is unknown: held, never sent on a guess, and expired
    when it stays unknown."""
    automation(A1, "Nightly docs")
    iid = tg_route()  # everything: this pass reads no snapshot
    announce_automation(aid=A1, rid="r1")
    monkeypatch.setattr(astore, "route_sources", lambda *a, **k: None)
    real_deliver = notify_routes._deliver

    async def deliver(rb, now, *rest):
        await asyncio.to_thread(set_only, iid, [au()])
        return await real_deliver(rb, now, *rest)

    monkeypatch.setattr(notify_routes, "_deliver", deliver)
    pass_()
    assert prov.sends() == [] and only()["state"] == "held_unknown"
    monkeypatch.setattr(notify_routes, "_deliver", real_deliver)
    pass_(5)
    assert prov.sends() == [] and only()["state"] == "held_unknown"
    pass_(notify_routes.DELAY_CAP_S + 5)
    assert prov.sends() == [] and only()["state"] == "expired"


def test_an_unreadable_bell_holds_a_limited_send(prov, monkeypatch):
    """An automation failure on a route that carries everything is sent without the bell; on a
    limited route the member's source can't be read, so it is held."""
    automation(A1, "Nightly docs")
    tg_route(only=[au()])
    announce_automation(aid=A1, rid="r1")
    real, calls = notify_routes._bell, {"n": 0}

    def bell():
        calls["n"] += 1
        return real() if calls["n"] == 1 else None

    monkeypatch.setattr(notify_routes, "_bell", bell)
    pass_()
    assert prov.sends() == [] and only()["state"] == "held_unknown"
    monkeypatch.setattr(notify_routes, "_bell", real)
    pass_()
    assert len(prov.sends()) == 1


def test_narrowing_at_the_claim_leaves_members_out_and_records_the_skip(prov):
    automation(A1, "Nightly docs")
    automation(A2, "Weekly report")
    iid = tg_route(window_s=60)  # everything
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    announce_automation(aid=A2, rid="r2", name="Weekly report")
    pass_()
    assert len(ledger()["member_of"]) == 2 and deliveries() == []
    set_only(iid, [au(A2)])  # narrowed while the bundle is still open
    pass_(65)
    (text,) = texts(prov)
    assert "Weekly report" in text and "Nightly docs" not in text
    assert only()["members"] == [f"automation:{A2}:r2"]
    # Narrowed to a source none of the waiting members has: skipped, recorded, never queued.
    set_only(iid, None)
    announce_automation(aid=A1, rid="r3", name="Nightly docs")
    pass_(70)
    set_only(iid, [au(A2)])
    pass_(200)
    assert len(prov.sends()) == 1
    assert sorted(d["state"] for d in deliveries()) == ["delivered_final", "skipped_source"]
    skipped = next(d for d in deliveries() if d["state"] == "skipped_source")
    assert skipped["members"] == [f"automation:{A1}:r3"] and skipped["sent"] == []
    pass_(300)
    assert len(prov.sends()) == 1  # a skip is never queued


def _held_mixed(prov, monkeypatch) -> str:
    """A mixed-source copy, claimed on a route that carries everything, then held."""
    automation(A1, "Nightly docs")
    automation(A2, "Weekly report")
    iid = tg_route(window_s=60)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    announce_automation(aid=A2, rid="r2", name="Weekly report")
    announce_needs_you(monkeypatch)  # its state is unknown while the bell can't be read
    pass_()
    real, calls = notify_routes._bell, {"n": 0}

    def bell():
        calls["n"] += 1
        return real() if calls["n"] == 1 else None

    monkeypatch.setattr(notify_routes, "_bell", bell)
    pass_(65)
    monkeypatch.setattr(notify_routes, "_bell", real)
    assert prov.sends() == [] and only()["state"] == "held_unknown"
    assert len(only()["members"]) == 3  # claimed whole, before the route was narrowed
    return iid


def test_a_held_send_taken_up_again_is_filtered_by_the_route_as_it_is_then(prov, monkeypatch):
    iid = _held_mixed(prov, monkeypatch)
    set_only(iid, [au(A2)])  # narrowed while the copy is held
    pass_(70)  # taken up again WITHOUT a new claim
    (text,) = texts(prov)
    link = f"{ORIGIN}/mission/automations/{A2}"
    assert text == f"BattleLab · 1 event\n• Automation failed · Weekly report — {link}"
    d = only()
    assert d["sent"] == [f"automation:{A2}:r2"] and len(d["members"]) == 3
    assert "Nightly docs" not in text and "Session" not in text


def test_a_held_send_narrowed_to_nothing_it_holds_settles_skipped_source(prov, monkeypatch):
    iid = _held_mixed(prov, monkeypatch)
    set_only(iid, [wf()])
    pass_(70)
    assert prov.sends() == [] and only()["state"] == "skipped_source" and only()["sent"] == []


def test_narrowed_while_the_copy_is_leaving_nothing_reaches_the_provider(prov, monkeypatch):
    """The outbound boundary: the route is narrowed after the text was composed and the send
    armed. The copy names a member the route no longer takes, so nothing leaves."""
    automation(A1, "Nightly docs")
    automation(A2, "Weekly report")
    iid = tg_route(only=[au(), au(A2)], window_s=60)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    announce_automation(aid=A2, rid="r2", name="Weekly report")
    pass_()

    async def narrow():
        await asyncio.to_thread(set_only, iid, [au(A2)])

    monkeypatch.setattr(notify_routes, "_HOOK_BEFORE_SEND", narrow)
    pass_(65)
    assert prov.sends() == []
    assert only()["state"] == "failed" and only()["code"] == "source_changed"
    monkeypatch.setattr(notify_routes, "_HOOK_BEFORE_SEND", None)
    pass_(70), pass_(80)
    assert prov.sends() == []  # proven unsent, and never sent again


def test_first_limited_while_the_copy_is_leaving_is_refused_at_the_boundary_too(prov, monkeypatch):
    automation(A1, "Nightly docs")
    iid = tg_route()  # everything when the copy was composed
    announce_automation(aid=A1, rid="r1", name="Nightly docs")

    async def limit():
        await asyncio.to_thread(set_only, iid, [wf()])

    monkeypatch.setattr(notify_routes, "_HOOK_BEFORE_SEND", limit)
    pass_()
    assert prov.sends() == [] and only()["code"] == "source_changed"


def test_widened_while_the_copy_is_leaving_still_sends(prov, monkeypatch):
    automation(A1, "Nightly docs")
    iid = tg_route(only=[au()])
    announce_automation(aid=A1, rid="r1", name="Nightly docs")

    async def widen():
        await asyncio.to_thread(set_only, iid, None)

    monkeypatch.setattr(notify_routes, "_HOOK_BEFORE_SEND", widen)
    pass_()
    assert len(prov.sends()) == 1


def test_a_copy_already_delivered_is_not_recalled_when_the_route_is_narrowed(prov):
    automation(A_WF, "Watch a price", WID)
    iid = tg_route(classes=[TROUBLE], only=[wf()])
    notices.paused(WF, RUN, 2)
    pass_()
    assert only()["state"] == "delivered"
    set_only(iid, [au()])  # the workflow is no longer picked
    pass_(5)
    assert prov.edits() == []  # not recalled, not edited for the change
    notices.recovered(WF)
    pass_(10)
    assert len(prov.edits()) == 1 and only()["state"] == "retracted"  # reconciling is unchanged


def test_hqs_line_about_a_left_out_event_is_not_sent_on_a_limited_route(prov, monkeypatch):
    """HQ writes one line per dispatch bundle. On a limited route a line goes only when every
    event it is about is in the copy: it never tells of a source the route leaves out."""
    automation(A1, "Nightly docs")
    automation(A2, "Weekly report")
    tg_route(only=[au()], include_line=True)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    announce_automation(aid=A2, rid="r2", name="Weekly report")
    t1, t2 = f"automation:{A1}:r1", f"automation:{A2}:r2"
    d = hq_dispatch._read_strict()
    (bid,) = set(d["member_of"].values())  # both events are in ONE of HQ's bundles
    d["claims"][bid] = {"state": "written", "at": time.time(), "code": ""}
    d["lines"][bid] = {"text": "Weekly report failed again.", "contact": "HQ", "at": time.time()}
    hq_dispatch._write(d)
    line = ("HQ", "Weekly report failed again.", bid)
    assert notify_routes._hq_lines([t1], 0.0, time.time()) == [line]  # it is there to be sent
    assert notify_routes._lines_within([line], {t1}) == []
    assert notify_routes._lines_within([line], {t1, t2}) == [line]
    pass_()
    (text,) = texts(prov)
    assert "Nightly docs" in text and "Weekly report" not in text and "HQ (" not in text
    assert only()["state"] == "delivered_final"
    # A dispatch store that can't be read gives no line, never a guess.
    hq_dispatch._path().write_text("{broken")
    assert notify_routes._lines_within([line], {t1, t2}) == []


def test_a_route_limited_while_a_copy_with_hqs_line_is_leaving_sends_nothing(prov, monkeypatch):
    """HQ's line was composed while the route carried everything, so it was not held to the
    copy's own events. The route is then limited to the one source the copy's member has: every
    member still passes, but the line tells of another source, so the copy does not leave."""
    automation(A1, "Nightly docs")
    automation(A2, "Weekly report")
    # Another limited route asks the pass's existence snapshot about A1, so "unknown" is not
    # what stops the copy.
    mx_route(prov, only=[au()], classes=[TROUBLE])
    iid = tg_route(include_line=True)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    t1, t2 = f"automation:{A1}:r1", f"automation:{A2}:r2"
    d = hq_dispatch._read_strict()
    (bid,) = set(d["member_of"].values())
    d["bundles"][bid]["members"] = [t1, t2]  # HQ's bundle is about more than this copy holds
    d["claims"][bid] = {"state": "written", "at": time.time(), "code": ""}
    d["lines"][bid] = {"text": "Weekly report failed again.", "contact": "HQ", "at": time.time()}
    hq_dispatch._write(d)

    async def limit():
        await asyncio.to_thread(set_only, iid, [au()])

    monkeypatch.setattr(notify_routes, "_HOOK_BEFORE_SEND", limit)
    # The line's own link is refused by the text check today (#2802); taken out of the way so
    # this test pins the source boundary and keeps doing so once that is fixed.
    monkeypatch.setattr(notify_routes, "_clean", lambda text: True)
    pass_()
    assert prov.sends() == []
    assert only()["state"] == "failed" and only()["code"] == "source_changed"


def test_a_room_route_can_be_limited(prov):
    automation(A_WF, "Watch a price", WID)
    automation(A1, "Nightly docs")
    iid = room_route(prov, only=[wf()], classes=[TROUBLE, "automation failed"])
    n = store.read()["instances"][0]["notify"]
    assert n["audience"] == "room" and n["only"] == [wf()]
    notices.failed(WF, RUN)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    pass_()
    (sent,) = prov.sends()
    assert "Workflow run failed · Workflow Watch a price" in sent["body"]
    assert "Nightly docs" not in sent["body"] and only()["audience"] == "room"
    # A private route's limit is the same key: the audience and the limit are independent.
    prov.members = CREW[:2]
    turn_on(iid, "private", only=[au()])
    n = store.read()["instances"][0]["notify"]
    assert "audience" not in n and n["only"] == [au()]
    assert matrix  # the harness's builder, imported for `room_route`


def test_a_real_page_id_in_a_members_link_passes_the_text_boundary_and_nothing_else_does(prov):
    """A link ends in a 16-hex id, which the text boundary reads as a random-looking run. Only
    that id, behind exactly the workflow and automation page paths, is masked for the check."""
    from agent_sessions import ask_store, template_secrets

    clean = notify_routes._clean
    auto = f"• Automation failed · Nightly docs — {ORIGIN}/mission/automations/{A1}"
    flow = f"• Workflow paused · Workflow Watch a price — {ORIGIN}/workflows/{WID}"
    assert ask_store.guard_text(auto, 999) != auto and ask_store.guard_text(flow, 999) != flow
    assert clean(auto) and clean(flow)
    # Anything else that looks like a credential still refuses the copy.
    assert not clean(f"{flow}\nHQ: use sk-live-9fA3xQ7Lm2Zp8Vt1Bc6Nd4Ke")
    assert not clean(f"{ORIGIN}/workflows/{WID}{A1}")  # not a 16-hex id: a longer run
    assert not clean(f"{ORIGIN}/elsewhere/{WID}")  # not one of the two paths
    assert not clean(f"{ORIGIN}/workflows/{WID}_Zx9Qw3Er7Ty1Ui5Op")
    # A registered secret is matched on the text as it is, before any masking.
    template_secrets.register_typed([WID])
    assert not clean(flow) and clean(auto)
    # End to end: the copy about a real automation id is sent.
    automation(A1, "Nightly docs")
    tg_route(only=[au()])
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    pass_()
    assert texts(prov) == [f"BattleLab · 1 event\n{auto}"]


def _hq_line_for(tag: str, text: str) -> str:
    """Write HQ's line for the dispatch bundle ``tag`` is in; the bundle's own minted id."""
    d = hq_dispatch._read_strict()
    bid = d["member_of"][tag]
    d["claims"][bid] = {"state": "written", "at": time.time(), "code": ""}
    d["lines"][bid] = {"text": text, "contact": "HQ", "at": time.time()}
    hq_dispatch._write(d)
    return bid


def test_a_copy_with_hqs_line_and_a_minted_bundle_id_is_sent(prov):
    """#2802: HQ's line ends in ``/hq/d/d_<16 hex>``, which the text boundary read as a
    credential, so no copy on a route with HQ's line ever left. Asserted on the provider's
    payload and the settled state, with ids as the stores mint them."""
    from agent_sessions import ask_store

    automation(A1, "Nightly docs")
    tg_route(include_line=True)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    bid = _hq_line_for(f"automation:{A1}:r1", "Nightly docs failed.")
    assert hq_dispatch.BID_RE.fullmatch(bid)
    pass_()
    want = (
        "BattleLab · 1 event\n"
        f"• Automation failed · Nightly docs — {ORIGIN}/mission/automations/{A1}\n"
        f"HQ (HQ): Nightly docs failed. — {ORIGIN}/hq/d/{bid}"
    )
    assert texts(prov) == [want]
    assert only()["state"] == "delivered_final"
    assert ask_store.guard_text(want, 999) != want  # the shared boundary itself is unchanged


def test_hqs_line_with_something_credential_shaped_still_sends_nothing(prov):
    automation(A1, "Nightly docs")
    tg_route(include_line=True)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    _hq_line_for(f"automation:{A1}:r1", "use sk-live-9fA3xQ7Lm2Zp8Vt1Bc6Nd4Ke")
    pass_()
    assert prov.sends() == []
    assert only()["state"] == "failed" and only()["code"] == "secret"


def test_a_registered_secret_inside_an_exempt_link_still_sends_nothing(prov):
    """The mask is for the shape check only: a bundle id that is a registered secret is matched
    on the text as it is."""
    from agent_sessions import template_secrets

    automation(A1, "Nightly docs")
    tg_route(include_line=True)
    announce_automation(aid=A1, rid="r1", name="Nightly docs")
    bid = _hq_line_for(f"automation:{A1}:r1", "Nightly docs failed.")
    template_secrets.register_typed([bid[2:]])
    pass_()
    assert prov.sends() == []
    assert only()["state"] == "failed" and only()["code"] == "secret"


def test_redaction_that_is_unavailable_is_never_clean(monkeypatch):
    from agent_sessions import template_secrets

    def down(*_a, **_k):
        raise template_secrets.RedactionUnavailable("down")

    monkeypatch.setattr(template_secrets, "redact_text", down)
    assert not notify_routes._clean(f"x — {ORIGIN}/hq/d/d_{A1}")
    assert not notify_routes._clean("plain words")


@pytest.mark.parametrize(
    "link, minted",
    [
        ("/s/claude/{}", lambda: str(__import__("uuid").uuid4())),
        ("/mission/automations/{}", lambda: __import__("uuid").uuid4().hex[:16]),
        ("/workflows/{}", lambda: __import__("secrets").token_hex(8)),
        ("/hq/c/ask_{}", lambda: __import__("uuid").uuid4().hex),
        ("/hq/d/d_{}", lambda: __import__("secrets").token_hex(8)),
        ("/hq{}", lambda: ""),
        ("/mission{}", lambda: ""),
    ],
)
def test_every_link_a_copy_can_carry_passes_with_ids_as_they_are_minted(link, minted):
    """One case per link a route copy can carry today (`notifications._link`'s route-reachable
    outputs and HQ's bundle link), each with freshly minted ids: a new link shape that the text
    boundary refuses fails here instead of silently in delivery."""
    for _ in range(200):
        text = f"BattleLab · 1 event\n• Something happened — {ORIGIN}{link.format(minted())}"
        assert notify_routes._clean(text), text
    # ... and the mask is exact: one more character and the copy is refused again.
    if link.startswith("/hq/d/"):
        assert not notify_routes._clean(f"{ORIGIN}/hq/d/d_{A1}{A2}")
        assert not notify_routes._clean(f"{ORIGIN}/hq/d/{A1}{A2}")


# ---- the bound: one read per response and one per pass ------------------------------------------


def test_the_read_counts_at_500_automations_and_10_limited_routes(prov, monkeypatch):
    """At most ONE extra store read per connectors response and ONE per worker pass, whatever
    the inventory: 500 automations (half of them workflows' own), 10 limited routes naming 20
    sources each. The times are printed for the PR; only the counts are asserted."""
    for i in range(500):
        aid = f"{i:016x}"
        automation(aid, f"Automation {i}", f"{i:04x}{'f' * 12}" if i % 2 else None)
    picked = [
        [
            {"kind": "workflow", "id": f"{j:04x}{'f' * 12}"} if j % 2 else au(f"{j:016x}")
            for j in range(r * 20, r * 20 + 20)
        ]
        for r in range(10)
    ]
    iid = tg_route(only=picked[0])
    doc = store.read()
    base = doc["instances"][0]
    # Nine more limited routes on record (the same connector's shape, each with its own list).
    import copy
    import json

    raw = json.loads(_raw())
    for r in range(1, 10):
        inst = copy.deepcopy(raw["instances"][0])
        inst["id"] = f"c_{r:012x}"
        inst["notify"]["only"] = picked[r]
        raw["instances"].append(inst)
    store.store_path().write_text(json.dumps(raw))
    assert len(store.read()["instances"]) == 10 and base["id"] == iid
    calls = count_reads(monkeypatch)

    t0 = time.perf_counter()
    view = service.catalog()
    t_view = time.perf_counter() - t0
    assert len(calls) == 1
    entries = [e for i in view["instances"] for e in i["notify"]["only"]]
    assert len(entries) == 200 and not any(e.get("gone") or e.get("unknown") for e in entries)
    assert entries[1]["name"] == "Automation 1" and entries[0]["name"] == "Automation 0"

    calls.clear()
    announce_automation(aid=f"{0:016x}", rid="r1", name="Automation 0")
    notices.failed({"id": f"{1:04x}{'f' * 12}", "title": "Automation 1"}, RUN)
    t0 = time.perf_counter()
    out = pass_()
    t_pass = time.perf_counter() - t0
    assert len(calls) == 1, calls  # join, claim, send and the boundary share ONE snapshot
    assert out.get("delivered") == 2  # one automation's failure, one workflow's
    asked_a, asked_w = calls[0]
    assert len(asked_a) == 100 and len(asked_w) == 100
    ms = f"connectors response {t_view * 1000:.1f} ms, pass {t_pass * 1000:.1f} ms"
    print(f"\n#2801 read bound: {ms}")


def test_the_existence_read_is_read_only_and_bounded(tmp_path, monkeypatch):
    """Its own read-only connection: never creates or migrates the store, and a store that is
    not there reads as "nothing exists" (known), while a damaged one reads as unknown."""
    db = tmp_path / "none.db"
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATIONS_DB", str(db))
    assert astore.route_sources([A1], [WID]) == {} and not db.exists()
    db.write_bytes(b"not a database")
    assert astore.route_sources([A1], [WID]) is None
    assert astore.route_sources([], []) == {}


def test_source_allows_is_the_one_predicate(prov):
    automation(A1, "Nightly docs")
    tg_route(only=[au()])
    inst = store.read()["instances"][0]
    ex = notify_routes.existing_for([inst])
    src = lambda kind, sid: {"source": {"kind": kind, "id": sid, "name": "n"}}  # noqa: E731
    allows = notify_routes.source_allows
    assert allows(inst, src("automation", A1), ex) is True
    assert allows(inst, src("automation", A2), ex) is False  # not picked
    assert allows(inst, src("workflow", A1), ex) is False  # another kind with the same id
    assert allows(inst, src("session", ""), ex) is False
    assert allows(inst, src("mission", "msn_" + "ab" * 16), ex) is False
    assert allows(inst, src("hq", ""), ex) is False
    assert allows(inst, {"source": "automation"}, ex) is False
    assert allows(inst, src("automation", A1), None) is None  # unknown, never a guess
    assert allows(inst, src("automation", A1), notify_routes.Existing(frozenset(), {})) is None
    delete_automation(A1)
    assert allows(inst, src("automation", A1), notify_routes.existing_for([inst])) is False
    # A route that carries everything asks nothing and takes every row.
    everything = {**inst, "notify": {k: v for k, v in inst["notify"].items() if k != "only"}}
    assert allows(everything, None, None) is True and allows(everything, src("hq", ""), None)
    assert _settings("42")["only"] is None
