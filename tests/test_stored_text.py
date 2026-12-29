"""A stored sentence's message beside its English (#2614 L2 T2): `stored_text` and the store.

The English column stays the record. A message is stored only when it IS that English, and read
back only when it still renders to exactly the English beside it, so a row an older build
rewrote after a rollback reads its English. As a string the message read back is its English:
HQ, a run record and a digest see the same bytes as before; only `view_text.localize` (the
routes) renders it.
"""

from __future__ import annotations

import json
import sqlite3

from agent_sessions import automations_store as store
from agent_sessions import i18n, stored_text, view_text
from agent_sessions.notify_text import Msg

WEEKLY = "consent.schedule.weekly"


def _weekly() -> Msg:
    days = view_text.joined([view_text.msg("consent.day.mon"), view_text.msg("consent.day.fri")])
    return view_text.msg(WEEKLY, days=days, time="9:00", zone=" (Europe/Berlin)")


def test_a_message_is_stored_only_when_it_is_the_written_english():
    said = view_text.msg("consent.changed.other", field="a {brace} ‘quote’")
    packed = stored_text.pack(said, str(said))
    assert packed is not None and json.loads(packed)["id"] == "consent.changed.other"
    assert stored_text.pack(said, str(said)[:10]) is None  # capped: not the message's words
    assert stored_text.pack("plain text", "plain text") is None
    assert stored_text.pack(said + "!", str(said) + "!") is None  # concatenated: plain str


def test_a_stored_message_reads_back_only_while_it_renders_to_its_english():
    said = _weekly()
    packed = stored_text.pack(said, str(said))
    back = stored_text.shown(str(said), packed)
    assert isinstance(back, Msg) and back == str(said)
    assert view_text.localize({"r": back}, "de")["r"] != str(said)
    assert "Mo" in view_text.localize({"r": back}, "de")["r"]
    # An older build rewrote the English beside it: the stale message is never shown.
    assert stored_text.shown("rewritten", packed) == "rewritten"
    assert not isinstance(stored_text.shown("rewritten", packed), Msg)
    for junk in (None, "", "{", '{"id":"nope.x.y","values":{}}', "[]", "x" * 5000):
        assert stored_text.shown(str(said), junk) == str(said)


def test_a_message_never_nests_more_than_one_level_when_read_back():
    deep = {
        "id": WEEKLY,
        "values": {
            "days": {"id": WEEKLY, "values": {"days": {"id": "consent.day.mon", "values": {}}}}
        },
    }
    assert not isinstance(stored_text.shown("x", json.dumps(deep)), Msg)


def test_the_store_keeps_the_message_beside_a_run_reason_and_a_step():
    said = view_text.msg("consent.changed.other", field="its folder")
    p = store.db_path()
    store.list_all()  # creates the store at this build's schema
    con = sqlite3.connect(p)
    con.execute(
        "INSERT INTO automations (id, name, config, pins, revision, created_at, updated_at) "
        "VALUES ('a1', 'n', '{}', '{}', 1, 1, 1)"
    )
    con.execute(
        "INSERT INTO automation_runs (id, automation_id, trigger, state, scope, created_at, "
        "owner) VALUES ('r1', 'a1', 'manual', 'dispatching', '{}', 1, ?)",
        (store.owner_token(),),
    )
    con.commit()
    con.close()
    store.finish_run("r1", "refused", said)
    run = store.get_run("r1")
    assert run["reason"] == str(said) and isinstance(run["reason"], Msg)
    assert isinstance(run["steps"][-1]["detail"], Msg)
    assert json.dumps(run)  # a run record serialises to its English
    de = view_text.localize(run, "de")
    assert de["reason"] == i18n.t("de", said.id, said.values) != str(said)
    # The SQL boundary: an older build's rewrite of the English drops the message on read.
    con = sqlite3.connect(p)
    con.execute("UPDATE automation_runs SET reason='by an older build' WHERE id='r1'")
    con.commit()
    con.close()
    assert store.get_run("r1")["reason"] == "by an older build"


def test_readers_that_dont_render_keep_the_english_whatever_the_language(monkeypatch):
    """HQ's tools, exports, digests and federation read the store and serialise what they get:
    with the operator's language German they still get the exact English, and never a ``*_msg``
    key (#2614 T2 condition 4). Only `view_text.localize` (the routes) renders a message."""
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    said = view_text.msg("consent.changed.other", field="its folder")
    store.list_all()
    con = sqlite3.connect(store.db_path())
    con.execute(
        "INSERT INTO automations (id, name, config, pins, revision, created_at, updated_at) "
        "VALUES ('a1', 'n', '{}', '{}', 1, 1, 1)"
    )
    con.execute(
        "INSERT INTO automation_runs (id, automation_id, trigger, state, scope, created_at, "
        "owner) VALUES ('r1', 'a1', 'manual', 'dispatching', '{}', 1, ?)",
        (store.owner_token(),),
    )
    con.commit()
    con.close()
    store.finish_run("r1", "refused", said)
    run = store.get_run("r1")
    wire = json.dumps(run, ensure_ascii=False)
    assert json.loads(wire)["reason"] == str(said)
    assert json.loads(wire)["steps"][-1]["detail"] == str(said)
    assert i18n.t("de", said.id, said.values) not in wire
    assert "_msg" not in wire
    assert "_msg" not in json.dumps(store.get("a1"))
