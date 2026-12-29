"""The event spool is read in runs (#2821): a pass over many events costs a few reads, returns
exactly what one read per event returned, and still decodes only what was asked for."""

from __future__ import annotations

import errno

import pytest

from agent_sessions import native_events
from agent_sessions.native_events import READ_GAP_BYTES, READ_RUN_BYTES, Events

WORKER = "worker-1"


def text(cursor: int, operation: str, body: str = "x") -> dict:
    return {
        "cursor": cursor,
        "ts": 1000.0 + cursor,
        "worker_id": WORKER,
        "event": {"kind": "text", "data": {"operation_id": operation, "text": body}},
    }


def session(cursor: int) -> dict:
    return {
        "cursor": cursor,
        "ts": 1000.0 + cursor,
        "worker_id": WORKER,
        "event": {"kind": "session", "data": {"native_id": f"n{cursor}"}},
    }


def beat(cursor: int) -> dict:
    return {
        "cursor": cursor,
        "ts": 1000.0 + cursor,
        "worker_id": WORKER,
        "event": {"kind": "background", "data": {"active": True}},
    }


@pytest.fixture
def reads(monkeypatch):
    """Every spool read as (length, offset), and every decoded event's index."""
    seen: dict[str, list] = {"reads": [], "decoded": []}
    read, load = native_events._Spool.read, Events._load

    def counted_read(self, length, offset):
        seen["reads"].append((length, offset))
        return read(self, length, offset)

    def counted_load(self, index, raw):
        seen["decoded"].append(index)
        return load(self, index, raw)

    monkeypatch.setattr(native_events._Spool, "read", counted_read)
    monkeypatch.setattr(Events, "_load", counted_load)
    return seen


def one_by_one(events: Events, indexes) -> list[dict]:
    return [events[index] for index in indexes]


def mixed(tmp_path, count: int = 3000) -> tuple[Events, list[dict]]:
    events, items = Events(tmp_path), []
    for cursor in range(1, count + 1):
        if cursor % 50 == 0:
            item = session(cursor)
        elif cursor % 7 == 0:
            item = beat(cursor)
        else:
            item = text(cursor, f"op{cursor % 5}", "é漢🙂 " * (cursor % 40))
        events.append(item)
        items.append(item)
    return events, items


def test_a_pass_over_every_event_takes_a_few_reads_and_returns_every_event(tmp_path, reads):
    events, items = mixed(tmp_path)
    assert list(events) == items
    assert len(reads["decoded"]) == len(items)
    # One read per run of at most `READ_RUN_BYTES`, where there used to be one per event.
    assert len(reads["reads"]) <= events.disk_bytes // READ_RUN_BYTES + 1
    assert sum(length for length, _ in reads["reads"]) == events.disk_bytes


def test_a_slice_and_an_operation_read_match_one_read_per_event(tmp_path, reads):
    events, items = mixed(tmp_path)
    assert events[100:900] == items[100:900]
    assert events[2990:] == items[2990:]
    assert events[5:5] == []
    assert events[10:2:-1] == items[10:2:-1]  # any order is served, a run only helps forwards
    wanted = sorted({*events._global, *events._operations["op1"], *events._operations["op3"]})
    reads["reads"].clear()
    got = list(events.for_operations({"op1", "op3", "no-such-operation"}))
    batched = len(reads["reads"])
    assert got == one_by_one(events, wanted)
    assert batched < len(wanted) / 100
    # Heartbeats are in neither index (#1805): they are passed over, never decoded.
    assert not [item for item in got if native_events.heartbeat(item["event"])]


def test_only_the_events_asked_for_are_decoded(tmp_path, reads):
    events, _ = mixed(tmp_path)
    reads["decoded"].clear()
    got = list(events.for_operations(set()))
    assert [item["event"]["kind"] for item in got] == ["session"] * 60
    assert reads["decoded"] == list(events._global)


def test_a_reader_that_stops_early_decodes_only_what_it_took(tmp_path, reads):
    events, items = mixed(tmp_path)
    reads["reads"].clear()
    reads["decoded"].clear()
    stream = iter(events)
    assert not reads["reads"]  # nothing is read before the first event is asked for
    assert [next(stream), next(stream)] == items[:2]
    assert reads["decoded"] == [0, 1]
    assert len(reads["reads"]) == 1 and reads["reads"][0][0] <= READ_RUN_BYTES


def test_a_far_event_is_not_reached_through_the_bytes_between(tmp_path, reads):
    events = Events(tmp_path)
    filler = "f" * (READ_GAP_BYTES + 1)
    events.append(session(1))
    events.append(text(2, "other", filler))  # more than a gap's worth nobody asks for
    events.append(session(3))
    events.append(session(4))
    reads["reads"].clear()
    got = list(events.for_operations(set()))
    assert [item["cursor"] for item in got] == [1, 3, 4]
    assert len(reads["reads"]) == 2  # event 1 alone, then 3 and 4 as one run
    assert sum(length for length, _ in reads["reads"]) < READ_GAP_BYTES
    # A small gap is cheaper to read through than to read around.
    near = Events(tmp_path)
    for item in (session(1), text(2, "other", "small"), session(3)):
        near.append(item)
    reads["reads"].clear()
    assert [item["cursor"] for item in near.for_operations(set())] == [1, 3]
    assert len(reads["reads"]) == 1


def test_an_event_larger_than_a_run_is_read_alone_and_whole(tmp_path, reads):
    events, items = Events(tmp_path), []
    big = "b" * (READ_RUN_BYTES + 10)
    for item in (text(1, "op"), text(2, "op", big), text(3, "op"), text(4, "op")):
        events.append(item)
        items.append(item)
    reads["reads"].clear()
    assert list(events) == items
    assert [length > READ_RUN_BYTES for length, _ in reads["reads"]] == [False, True, False]


def test_a_run_never_grows_past_its_bound(tmp_path, reads):
    events, items = Events(tmp_path), []
    body = "r" * (READ_RUN_BYTES // 8)
    for cursor in range(1, 41):
        item = text(cursor, "op", body)
        events.append(item)
        items.append(item)
    reads["reads"].clear()
    assert list(events) == items
    assert len(reads["reads"]) > 1
    assert all(length <= READ_RUN_BYTES for length, _ in reads["reads"])


def test_a_short_run_is_an_incomplete_spool_never_a_partial_event(tmp_path, monkeypatch):
    events, _ = mixed(tmp_path, 200)
    read = native_events._Spool.read
    monkeypatch.setattr(
        native_events._Spool, "read", lambda self, length, offset: read(self, length, offset)[:-1]
    )
    with pytest.raises(OSError, match="event spool is incomplete"):
        list(events)
    with pytest.raises(OSError, match="event spool is incomplete"):
        events[0]


def test_a_spool_held_in_memory_reads_the_same(tmp_path, monkeypatch):
    def full(*args, **kwargs):
        raise OSError(errno.ENOSPC, "no space left on device")

    with monkeypatch.context() as patch:
        patch.setattr(native_events.tempfile, "TemporaryFile", full)
        events, items = mixed(tmp_path, 600)
    assert events._spool.memory is not None
    assert list(events) == items
    assert events[10:300] == items[10:300]
    assert list(events.for_operations({"op2"})) == one_by_one(
        events, sorted({*events._global, *events._operations["op2"]})
    )


def test_a_copy_reads_its_own_events_from_the_shared_spool(tmp_path):
    events, items = mixed(tmp_path, 400)
    copy = events.copy()
    extra = text(401, "op-new", "only in the copy")
    copy.append(extra)
    assert list(events) == items
    assert list(copy) == [*items, extra]
    assert events == items and copy != events


# ---- only a generation's newest background inventory is session state (#2821) ----------------


def inventory(cursor: int, worker: str, pid: int) -> dict:
    return {
        "cursor": cursor,
        "ts": 1000.0 + cursor,
        "worker_id": worker,
        "event": {"kind": "background_inventory", "data": {"processes": [{"pid": pid}]}},
    }


def test_the_session_wide_read_holds_each_workers_newest_inventory_only(tmp_path, reads):
    """A long session journals thousands of inventories, one per change. Every reader of the
    session-wide records keeps a generation's newest and drops the rest, so the read hands over
    only those, in journal order, and decodes none of the ones they replaced."""
    events = Events(tmp_path)
    items = [session(1)]
    items += [inventory(2 + n, "old", 100 + n) for n in range(200)]
    items += [session(300), text(301, "op-1")]
    items += [inventory(302 + n, "new", 500 + n) for n in range(200)]
    items += [session(600)]
    for item in items:
        events.append(item)
    reads["decoded"].clear()
    wide = list(events.for_operations(set()))
    assert [e["cursor"] for e in wide] == [1, 201, 300, 501, 600]
    assert [e["event"]["data"] for e in wide if e["worker_id"] == "old"] == [
        {"processes": [{"pid": 299}]}
    ]
    assert len(reads["decoded"]) == 5
    # With an operation's records: one stream, still in journal order.
    assert [e["cursor"] for e in events.for_operations({"op-1"})] == [1, 201, 300, 301, 501, 600]
    # Nothing is lost: a full read still walks every record.
    assert [e["cursor"] for e in events] == [item["cursor"] for item in items]


def test_a_copys_newer_inventory_leaves_the_original_on_its_own(tmp_path):
    events = Events(tmp_path)
    events.append(inventory(1, "w", 1))
    later = events.copy()
    later.append(inventory(2, "w", 2))
    later.append(inventory(3, "other", 3))
    assert [e["cursor"] for e in events.for_operations(set())] == [1]
    assert [e["cursor"] for e in later.for_operations(set())] == [2, 3]
    assert later.memory_bytes > events.memory_bytes
