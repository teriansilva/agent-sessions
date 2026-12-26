"""Repeating follow-ups (#2792 phase 2, epic #2494 P14).

Pinned here: a repeat is one of two canonical shapes, at most once a day, and anything else is
refused in plain words; its times are local to the host's zone, read again at every advance (a
zone change takes effect at the next one), with a skipped local time moved to the next valid
minute and a doubled one taken at its first occurrence; a look of a repeating follow-up never
closes it: whatever its outcome (done, stopped, failed, interrupted), when HQ left the next look
as it was, the next look moves to the repeat's first time strictly after now, so missed times are
one late look and never a burst; HQ's own move in that turn stands; a row stored before repeats
existed still reads; HQ's tools set, change and clear a repeat; and the look's question says it
repeats instead of "one look closes it".

Every time here is passed in explicitly (no wall clock), so nothing expires.
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import json
import time
import uuid
from datetime import datetime
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from agent_sessions import (
    ask_followups,
    ask_store,
    automations,
    hq_followups,
    hq_initiative_turns,
)
from test_hq_initiative_turns import _on, pw  # noqa: F401

BERLIN = ZoneInfo("Europe/Berlin")
ORIGIN = {"cid": "", "turn_id": "", "tainted": False}


@pytest.fixture(autouse=True)
def _zone(monkeypatch):
    zone = {"name": "Europe/Berlin"}
    monkeypatch.setattr(automations, "host_timezone", lambda: zone["name"])
    return zone


def _ts(y, mo, d, h, mi, tz=BERLIN, fold=0) -> float:
    return datetime(y, mo, d, h, mi, tzinfo=tz, fold=fold).timestamp()


def _local(ts: float, tz=BERLIN) -> str:
    return datetime.fromtimestamp(ts, tz).strftime("%a %Y-%m-%d %H:%M")


def _add(now: float, **over) -> dict:
    body = {
        "title": "Check the invoice run",
        "why": "It runs every Monday.",
        "next_look": None,
        "projects": [],
        "origin": ORIGIN,
        "repeat": {"weekdays": ["mon"], "at": "09:00"},
        "now": now,
        **over,
    }
    return hq_followups.add(**body)


# ---- the shape ----------------------------------------------------------------------------------


def test_a_repeat_is_one_of_two_canonical_shapes():
    p = hq_followups.parse_repeat
    assert p(None) is None and p("none") is None and p({}) is None
    assert p({"every_days": 1, "at": "09:00"}) == {"every_days": 1, "at": "09:00"}
    assert p({"weekdays": ["Thursday", "mon", "thu"], "at": "07:30"}) == {
        "weekdays": ["mon", "thu"],
        "at": "07:30",
    }


@pytest.mark.parametrize(
    "bad, says",
    [
        ({"every_days": 0, "at": "09:00"}, "at most once a day"),
        ({"every_days": 91, "at": "09:00"}, "1 to 90"),
        ({"every_days": True, "at": "09:00"}, "1 to 90"),
        ({"every_days": 1.5, "at": "09:00"}, "1 to 90"),
        ({"every_days": 1, "at": "9am"}, "HH:MM"),
        ({"weekdays": ["someday"], "at": "09:00"}, "weekdays are"),
        ({"weekdays": [], "at": "09:00"}, "a repeat is"),
        ({"every_days": 1, "weekdays": ["mon"], "at": "09:00"}, "a repeat is"),
        ({"hours": 1, "at": "09:00"}, "a repeat is"),
        ("weekly", "a repeat is"),
    ],
)
def test_anything_else_is_refused_in_plain_words(bad, says):
    with pytest.raises(hq_followups.FollowupError) as e:
        hq_followups.parse_repeat(bad)
    assert e.value.status == 422 and says in str(e.value)


def test_an_off_schema_stored_repeat_makes_the_document_unreadable():
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now)
    doc = json.loads(hq_followups.path().read_text())
    doc["followups"][0]["repeat"] = {"hours": 1, "at": "09:00"}
    hq_followups.path().write_text(json.dumps(doc))
    assert hq_followups.load() is None and row["id"]


def test_a_row_stored_before_repeats_existed_still_reads_and_looks_once():
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now, repeat=None, next_look=now + 600)
    doc = json.loads(hq_followups.path().read_text())
    del doc["followups"][0]["repeat"]  # as phase 1 wrote it
    hq_followups.path().write_text(json.dumps(doc))
    got = hq_followups.get(row["id"])
    assert got is not None and got["repeat"] is None
    hq_followups.update(row["id"], why="still there", now=now)
    assert "repeat" in json.loads(hq_followups.path().read_text())["followups"][0]


# ---- the times ----------------------------------------------------------------------------------


def test_weekdays_and_every_n_days_are_local_times():
    mon = _ts(2027, 1, 4, 9, 0)  # a Monday
    weekly = {"weekdays": ["mon", "thu"], "at": "09:00"}
    assert _local(hq_followups.next_time(weekly, mon - 60)) == "Mon 2027-01-04 09:00"
    assert _local(hq_followups.next_time(weekly, mon)) == "Thu 2027-01-07 09:00"  # strictly after
    every = {"every_days": 3, "at": "18:15"}
    assert _local(hq_followups.next_time(every, mon)) == "Mon 2027-01-04 18:15"  # first: next at
    assert _local(hq_followups.next_time(every, mon, base=mon)) == "Thu 2027-01-07 18:15"


def test_a_skipped_local_time_is_the_next_valid_minute_and_a_doubled_one_its_first():
    daily = {"every_days": 1, "at": "02:30"}
    # 2027-03-28: Berlin skips 02:00-03:00.
    spring = hq_followups.next_time(daily, _ts(2027, 3, 28, 0, 0))
    assert _local(spring) == "Sun 2027-03-28 03:00"
    # 2027-10-31: Berlin has 02:30 twice; the first is still summer time (UTC+2).
    autumn = hq_followups.next_time(daily, _ts(2027, 10, 31, 0, 0))
    assert autumn == _ts(2027, 10, 31, 2, 30, fold=0)
    assert datetime.fromtimestamp(autumn, ZoneInfo("UTC")).strftime("%H:%M") == "00:30"


def test_a_zone_change_takes_effect_at_the_next_advance(_zone):
    weekly = {"weekdays": ["mon"], "at": "09:00"}
    after = _ts(2027, 1, 1, 12, 0)
    berlin = hq_followups.next_time(weekly, after)
    _zone["name"] = "America/New_York"
    new_york = hq_followups.next_time(weekly, after)
    assert new_york - berlin == 6 * 3600
    assert _local(new_york, ZoneInfo("America/New_York")) == "Mon 2027-01-04 09:00"


def test_a_long_missed_every_n_days_lands_on_its_own_rhythm_after_now():
    base = _ts(2027, 1, 4, 9, 0)
    now = base + 40 * 86400 + 3600  # 40 days and an hour later
    nxt = hq_followups.next_time({"every_days": 7, "at": "09:00"}, now, base=base)
    assert now < nxt <= now + 7 * 86400
    assert _local(nxt).startswith("Mon")  # still every seventh day from the base


# ---- looks --------------------------------------------------------------------------------------


@pytest.mark.parametrize("outcome", ["done", "stopped", "failed"])
def test_a_look_never_closes_a_repeat_it_moves_to_the_next_time(outcome):
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now)
    due = row["next_look"]
    assert _local(due) == "Mon 2027-01-04 09:00"
    assert hq_followups.claim(row["id"], 1, due, now=due)
    hq_followups.settle(row["id"], outcome, now=due + 300)
    after = hq_followups.get(row["id"])
    assert after["state"] == "open" and after["claim"] is None
    assert after["last"]["outcome"] == outcome
    assert _local(after["next_look"]) == "Mon 2027-01-11 09:00"
    assert after["revision"] == 2


def test_missed_times_are_one_late_look_never_a_burst():
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now, repeat={"every_days": 1, "at": "09:00"})
    due = row["next_look"]
    back = due + 5 * 86400 + 600  # HQ on its own was off for five days
    assert [r["id"] for r in hq_followups.due(hq_followups.load(), back)] == [row["id"]]
    assert hq_followups.claim(row["id"], 1, due, now=back)
    hq_followups.settle(row["id"], "done", now=back + 60)
    after = hq_followups.get(row["id"])
    assert back < after["next_look"] <= back + 86400
    assert hq_followups.due(hq_followups.load(), back + 120) == []


@pytest.mark.parametrize(
    ("repeat", "then"),
    [
        ({"every_days": 1, "at": "09:00"}, "Tue 2027-01-12 09:00"),
        ({"weekdays": ["mon"], "at": "09:00"}, "Mon 2027-01-18 09:00"),
    ],
)
@pytest.mark.parametrize("ends", ["settled", "interrupted"])
def test_a_late_look_before_the_days_own_time_is_that_days_only_look(repeat, then, ends):
    # Hermes on #2799: due Monday 4th 09:00, HQ on its own back on Monday 11th at 08:00. The late
    # look runs at 08:00; the 09:00 of that same day must not be a second look.
    row = _add(_ts(2027, 1, 4, 8, 0), repeat=repeat)
    due = row["next_look"]
    back = _ts(2027, 1, 11, 8, 0)
    assert hq_followups.claim(row["id"], 1, due, now=back)
    if ends == "settled":
        hq_followups.settle(row["id"], "done", now=back + 60)
    else:
        assert hq_followups.recover(set(), now=back + 1800) == 1
    after = hq_followups.get(row["id"])
    assert _local(after["next_look"]) == then
    assert hq_followups.due(hq_followups.load(), _ts(2027, 1, 11, 9, 1)) == []


def test_a_repeat_looks_at_most_once_a_day_whoever_sets_its_next_look():
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now, repeat={"every_days": 1, "at": "09:00"})
    due = row["next_look"]
    assert hq_followups.claim(row["id"], 1, due, now=due)
    # HQ, in that look: another look the same day is refused, tomorrow is fine.
    with pytest.raises(hq_followups.FollowupError) as e:
        hq_followups.update(row["id"], next_look=due + 3600, now=due + 30)
    assert e.value.status == 422 and "once a day" in str(e.value)
    hq_followups.update(row["id"], next_look=due + 86400 - 3600, now=due + 30)
    hq_followups.settle(row["id"], "done", now=due + 60)
    assert _local(hq_followups.get(row["id"])["next_look"]) == "Tue 2027-01-05 08:00"
    # A repeat set on a one-shot during its look starts tomorrow, never later that day.
    other = _add(now, repeat=None, next_look=_ts(2027, 1, 4, 7, 0) + 3600)
    assert hq_followups.claim(other["id"], 1, other["next_look"], now=other["next_look"])
    got = hq_followups.update(
        other["id"], repeat={"every_days": 1, "at": "18:00"}, now=other["next_look"] + 30
    )
    assert _local(got["next_look"]) == "Tue 2027-01-05 18:00"


def test_an_interrupted_look_moves_a_repeat_on_and_is_never_started_again():
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now)
    due = row["next_look"]
    hq_followups.claim(row["id"], 1, due, now=due)
    assert hq_followups.recover(set(), now=due + 3600) == 1
    after = hq_followups.get(row["id"])
    assert after["last"]["outcome"] == "interrupted" and after["claim"] is None
    assert _local(after["next_look"]) == "Mon 2027-01-11 09:00"
    assert hq_followups.due(hq_followups.load(), due + 7200) == []


def test_hqs_own_move_or_close_in_that_turn_stands():
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now)
    due = row["next_look"]
    hq_followups.claim(row["id"], 1, due, now=due)
    hq_followups.update(row["id"], next_look=due + 86400, by_turn=str(uuid.uuid4()), now=due)
    hq_followups.settle(row["id"], "done", now=due + 60)
    assert hq_followups.get(row["id"])["next_look"] == due + 86400
    other = _add(now)
    hq_followups.claim(other["id"], 1, other["next_look"], now=due)
    hq_followups.close(other["id"], "done", now=due)
    hq_followups.settle(other["id"], "done", now=due + 60)
    assert hq_followups.get(other["id"])["state"] == "done"


def test_setting_a_repeat_moves_the_next_look_and_clearing_it_keeps_it():
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now, repeat=None, next_look=_ts(2027, 1, 20, 12, 0))
    got = hq_followups.update(row["id"], repeat={"weekdays": ["fri"], "at": "10:00"}, now=now)
    assert _local(got["next_look"]) == "Fri 2027-01-08 10:00"
    got = hq_followups.update(row["id"], repeat="none", now=now)
    assert got["repeat"] is None and _local(got["next_look"]) == "Fri 2027-01-08 10:00"
    with pytest.raises(hq_followups.FollowupError):
        hq_followups.update(row["id"], now=now)  # nothing to change
    with pytest.raises(hq_followups.FollowupError):
        _add(now, repeat=None)  # neither a next look nor a repeat


def test_the_list_shows_the_repeat_in_plain_words():
    now = _ts(2027, 1, 4, 8, 0)
    _add(now)
    shown = hq_followups.view(now)["followups"][0]
    assert shown["repeat"] == {"weekdays": ["mon"], "at": "09:00"}
    assert hq_followups.describe(shown["repeat"]) == "on mon at 09:00"
    assert hq_followups.describe({"every_days": 1, "at": "09:00"}) == "every day at 09:00"
    assert hq_followups.describe({"every_days": 3, "at": "09:00"}) == "every 3 days at 09:00"
    assert hq_followups.describe(None) == ""


# ---- HQ's tools and its look --------------------------------------------------------------------


def _turn(**over):
    base = dict(
        cid=ask_store.create(),
        turn_id=str(uuid.uuid4()),
        via=None,
        tainted=False,
        projects=[{"id": "p1"}],
    )
    return SimpleNamespace(**{**base, **over})


def test_hq_sets_up_recurring_work_with_its_tools(pw):
    _on()
    turn = _turn()
    out, meta = asyncio.run(
        ask_followups.followup_add(
            turn,
            {"title": "Invoice run", "repeat": {"weekdays": ["mon"], "at": "09:00"}},
        )
    )
    row = hq_followups.get(meta["followup"])
    assert row["repeat"] == {"weekdays": ["mon"], "at": "09:00"}
    assert row["next_look"] > time.time() and out["followup"]["repeat"] == row["repeat"]
    bad, _ = asyncio.run(
        ask_followups.followup_update(turn, {"id": row["id"], "repeat": {"every_days": 0}})
    )
    assert bad["error"].startswith("refused:")
    done, _ = asyncio.run(ask_followups.followup_update(turn, {"id": row["id"], "repeat": "none"}))
    assert done["followup"]["repeat"] is None
    missing, _ = asyncio.run(ask_followups.followup_add(turn, {"title": "No time"}))
    assert "next_look is required" in missing["error"]


def test_a_repeats_look_says_it_repeats():
    now = _ts(2027, 1, 4, 8, 0)
    row = _add(now)
    asked = hq_initiative_turns.followup_question(row, now, {})
    assert "It repeats on mon at 09:00" in asked and "this one look closes it" not in asked
    once = _add(now, repeat=None, next_look=now + 600)
    assert "this one look closes it" in hq_initiative_turns.followup_question(once, now, {})
