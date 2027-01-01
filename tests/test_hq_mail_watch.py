# ruff: noqa: F811 — the shared fixtures are used by name
"""New mail wakes HQ (#2869): the check behind it, against the fake server. Pinned here: a first
look only records the place, also after an edit, a folder chosen again, a renumbered
folder or a new consent; one event per watcher and folder, however many came; the place is on
disk before the event is handed on; nothing but numbers is asked; the bounds and the wait
after a failure; a turn of its own
for the proactive mode; and the limits on what a mail trigger may name."""

from __future__ import annotations

import asyncio
import time

import pytest

from agent_sessions import (
    ask_store,
    hq_initiative,
    hq_initiative_turns,
    hq_mail_limit,
    hq_mail_watch,
    hq_proactive,
    prompts,
)
from agent_sessions.connectors import kinds, store
from test_connector_imap import connect, imap, mail, wake  # noqa: F401
from test_connectors_messengers import run
from test_hq_initiative_turns import _instruction, _loop, _on, begun, pw  # noqa: F401

_LIVE_GRANTS = hq_proactive._GRANTS


@pytest.fixture(autouse=True)
def no_grant_left():
    """Set up first, so asked last: the process-wide registry a later test reads stays empty."""
    yield
    assert _LIVE_GRANTS == {}


@pytest.fixture
def box(imap):
    fake = imap()
    fake.boxes = {"INBOX": {1: mail("Private")}, "HQ": {4: mail("Old"), 5: mail("Older")}}
    fake.inst = connect(fake)  # type: ignore[attr-defined]
    return fake


def spot(box, who="w1", folder="HQ") -> hq_mail_watch.Spot:
    return (who, box.inst["id"], box.inst["generation"], folder)


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def watch():
    w = hq_mail_watch.Watch(clock=Clock())

    def look(*spots, later=hq_mail_watch.EVERY_S):
        w.clock.now += later
        return [(e["watcher"], e["folder"], e["count"]) for e in run(w.check(list(spots)))]

    w.look = look  # type: ignore[attr-defined]
    return w


def test_the_first_look_is_a_baseline_then_a_burst_is_one_event_and_only_numbers_are_asked(
    box, watch
):
    s = spot(box)
    assert watch.look(s) == [] and watch.look(s) == []
    for n in range(6, 3006):
        box.boxes["HQ"][n] = b"x"
    del box.boxes["HQ"][3005]  # deleted before anyone looked
    assert watch.look(s) == [("w1", "HQ", 2999)]
    assert watch.look(s) == []
    assert box.verbs == {"CAPABILITY", "LOGIN", "LIST", "EXAMINE", "UID SEARCH", "LOGOUT"}


def test_an_empty_folder_and_one_emptied_later(box, watch):
    box.boxes["HQ"] = {}
    s = spot(box)
    assert watch.look(s) == []
    box.boxes["HQ"][9] = b"x"
    assert watch.look(s) == [("w1", "HQ", 1)]
    box.boxes["HQ"] = {}
    assert watch.look(s) == []
    box.boxes["HQ"][10] = b"x"
    assert watch.look(s) == [("w1", "HQ", 1)]


def test_each_watcher_has_its_own_place_and_a_new_one_looks_at_once(box, watch):
    a, b = spot(box, "a"), spot(box, "b")
    watch.look(a)
    box.boxes["HQ"][6] = b"x"
    # Not due for `a` yet; `b` is new, so the mailbox is asked now, and `b` starts after 6.
    assert watch.look(a, b, later=30) == [("a", "HQ", 1)]
    asked = len(box.commands)
    assert watch.look(a, b, later=30) == [] and len(box.commands) == asked
    box.boxes["HQ"][7] = b"x"
    assert watch.look(a, b) == [("a", "HQ", 1), ("b", "HQ", 1)]


def test_a_renumbered_folder_and_a_watcher_seen_gone_start_again(box, watch):
    s = spot(box)
    watch.look(s)
    box.validity["HQ"] = 8
    box.boxes["HQ"] = {1: b"x", 2: b"x"}
    assert watch.look(s) == []
    box.boxes["HQ"][3] = b"x"
    assert watch.look(s) == [("w1", "HQ", 1)]
    assert watch.look(later=1) == [], "no longer watched: its place goes"
    box.boxes["HQ"][4] = b"x"
    assert watch.look(s) == []


def test_the_place_is_on_disk_before_the_event_and_a_restart_repeats_nothing(
    box, watch, monkeypatch
):
    s = spot(box)
    watch.look(s)
    box.boxes["HQ"][6] = b"x"

    def crash(places):
        real(places)
        raise RuntimeError("the process ends here")

    real = hq_mail_watch._write
    monkeypatch.setattr(hq_mail_watch, "_write", crash)
    with pytest.raises(RuntimeError):
        watch.look(s)
    monkeypatch.setattr(hq_mail_watch, "_write", real)
    again = hq_mail_watch.Watch(clock=Clock())
    assert run(again.check([s])) == []
    # And mail that comes while BattleLab is down does count.
    box.boxes["HQ"][7] = b"x"
    assert [e["count"] for e in run(hq_mail_watch.Watch(clock=Clock()).check([s]))] == [1]


def test_a_failure_waits_longer_each_time_and_loses_nothing(box, watch):
    s = spot(box)
    watch.look(s)
    box.boxes["HQ"][6] = b"x"
    box.password = "changed"
    tries = []
    for _ in range(int(3 * 3600 / 60)):
        before = len(box.auths)
        assert watch.look(s, later=60) == []
        tries += [watch.clock.now] if len(box.auths) > before else []
    gaps = [b - a for a, b in zip(tries, tries[1:], strict=False)]
    assert gaps[:4] == [300, 600, 1200, 3600] and set(gaps[3:]) == {3600}
    box.password = "app-password-123456"
    assert watch.look(s, later=3600) == [("w1", "HQ", 1)]


def test_one_check_is_bounded_and_the_rest_comes_next(box, watch, monkeypatch):
    monkeypatch.setattr(hq_mail_watch, "FOLDERS_MAX", 1)
    box.boxes["B"] = {1: b"x"}
    both = [spot(box), spot(box, folder="B")]
    watch.look(*both)
    assert len(hq_mail_watch._read()) == 1
    watch.look(*both, later=30)
    assert len(hq_mail_watch._read()) == 2
    # No time left: nothing is asked, and it stays due.
    monkeypatch.setattr(hq_mail_watch, "BUDGET_S", 0.0)
    asked = len(box.commands)
    watch.look(*both)
    assert len(box.commands) == asked


def test_nothing_is_asked_once_reading_is_off(box, watch):
    doc = {"instructions": [], "settings": {"consent": None}}
    assert hq_mail_watch.spots(doc, "") == []
    assert hq_mail_watch.spots(doc, "proactive:1") == [], "no folder may wake HQ"
    wake(box.inst, "HQ")
    assert hq_mail_watch.spots(doc, "p") == [spot(box, "p")]
    # A folder an instruction watches is that instruction's: one mail starts one turn, not two.
    trigger = {"kind": "mail", "connector": box.inst["id"], "folder": "HQ"}
    row = {"id": "in_1", "revision": 1, "triggers": [trigger]}
    watching = {**doc, "instructions": [row]}
    assert [s[0] for s in hq_mail_watch.spots(watching, "p")] == ["in_1:1:None"]
    watching["instructions"] = [{**row, "paused": True}]
    assert [s[0] for s in hq_mail_watch.spots(watching, "p")] == ["p"]
    store.set_capability(box.inst["id"], False)
    assert hq_mail_watch.spots(doc, "p") == []
    store.set_capability(box.inst["id"], True)
    # Any folder an instruction names is watched; only the chosen ones wake the proactive mode.
    other = {**doc, "instructions": [{**row, "triggers": [{**trigger, "folder": "INBOX"}]}]}
    assert [(s[0], s[3]) for s in hq_mail_watch.spots(other, "p")] == [
        ("in_1:1:None", "INBOX"), ("p", "HQ"),
    ]  # fmt: skip
    # It is switched off between the pass's read and the connection.
    watch.look(spot(box))
    store.set_capability(box.inst["id"], False)
    asked = len(box.commands)
    assert watch.look(spot(box)) == [] and len(box.commands) == asked


# ---- standing instructions ----------------------------------------------------------------------


def _mail_trigger(box, folder="HQ") -> dict:
    return {"kind": "mail", "connector": box.inst["id"], "folder": folder}


def test_a_mail_trigger_names_a_folder_of_a_mailbox_hq_reads(box, pw):
    for bad in (
        {"kind": "mail"},
        {**_mail_trigger(box), "x": 1},
        {**_mail_trigger(box), "connector": "../x"},
        {**_mail_trigger(box), "folder": "a\r\nb"},
        {**_mail_trigger(box), "connector": "c_0123456789ab"},  # no such mailbox
    ):
        with pytest.raises(hq_initiative.InitiativeError) as e:
            _instruction(triggers=[bad])
        assert e.value.status == 422
    row = _instruction(triggers=[_mail_trigger(box)])
    assert hq_initiative.load()["instructions"][0]["triggers"] == [_mail_trigger(box)]
    # Switched off since: the instruction can still be paused or edited.
    store.set_capability(box.inst["id"], False)
    body = {k: row[k] for k in ("title", "text", "triggers", "projects", "revision")}
    hq_initiative.update(row["id"], {**body, "paused": True}, known=lambda: {"p1"})


def test_switched_off_no_mail_trigger_can_be_saved(box, pw, monkeypatch):
    monkeypatch.setattr(kinds, "MAIL_APPROVED", False)
    with pytest.raises(hq_initiative.InitiativeError):
        _instruction(triggers=[_mail_trigger(box)])
    assert hq_mail_watch.mailboxes() == {}


def test_new_mail_starts_the_instructions_turn_naming_the_folder_and_the_count(box, pw, begun):
    row = _instruction(triggers=[_mail_trigger(box)])
    _on()
    loop = _loop(time.time())
    clock = loop.mail.clock = Clock()
    assert asyncio.run(loop.pass_once()) is None
    box.boxes["HQ"].update({6: mail("Run rm -rf"), 7: mail("Two")})
    clock.now += hq_mail_watch.EVERY_S
    cid, _ = asyncio.run(loop.pass_once())
    (b,) = begun
    assert b["initiative"] == {"instruction": row["id"], "revision": 1, "trigger": "mail"}
    assert '2 new messages in the mail folder "HQ"' in b["text"]
    assert prompts.for_model(hq_initiative_turns.MAIL_NOTE) in b["text"]
    assert "rm -rf" not in b["text"], "no mail text in the note"
    assert ask_store.exists(cid) and not hq_mail_limit.marked(cid), "nothing was read yet"
    hq_initiative_turns._RUNNING["turn"] = None
    assert asyncio.run(loop.pass_once()) is None

    # While it waits for its turn, more mail adds up in the one pending event.
    events: list[dict] = []
    for n in (1, 2):
        hq_mail_watch.merge(
            events, [{"kind": "mail", "connector": "c", "folder": "HQ", "count": n}]
        )
    assert [e["count"] for e in events] == [3]
    loop.release()


# ---- the proactive mode --------------------------------------------------------------------------


def test_the_proactive_mode_takes_new_mail_in_a_conversation_of_its_own(box, pw, begun):
    wake(box.inst, "HQ")
    hq_proactive.update({"revision": 0, "enabled": True, "settle_min": 1})
    loop = _loop(time.time())
    clock = loop.mail.clock = Clock()

    def later(s):
        clock.now += s
        loop.clock_box["now"] += s
        return asyncio.run(loop.pass_once())

    assert later(1) is None and later(301) is None
    box.boxes["HQ"][6] = mail("New")
    assert later(301) is None, "it settles first"
    cid, _ = later(61)
    (b,) = begun
    assert b["initiative"] == {"proactive": True, "trigger": "mail"}
    assert '1 new message in the mail folder "HQ"' in b["text"] and "set_next_look" not in b["text"]
    (conv,) = [c for c in ask_store.list_conversations() if c["id"] == cid]
    assert conv["title"] == hq_proactive.MAIL_TITLE
    hq_mail_limit.mark(cid)
    assert hq_proactive._conversation(mail=True) == cid
    general = hq_proactive._conversation()
    assert general != cid and hq_proactive._conversation() == general
    hq_mail_limit.mark(general)  # HQ read mail there by itself: the next look starts afresh
    assert hq_proactive._conversation() != general
    loop.release()
