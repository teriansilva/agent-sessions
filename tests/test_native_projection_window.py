"""Parity of the native history projection with the pre-#2682 journal fold."""

import json
import uuid
from pathlib import Path

import pytest

from agent_sessions import native_ipc, native_journal, native_runtime
from test_native_agent_turns import background, own
from test_native_live_message import approval, delta, ended
from test_native_response_timestamps import ADAPTERS
from test_native_safety_table import OPERATION, TURN, codex
from test_native_safety_table import SESSION as THREAD
from test_native_tool_order import done, text, tool

SESSION, WORKER, CONNECTION, FIRST, AGENT, LAST, REQUEST = (
    str(uuid.UUID(int=i)) for i in range(1, 8)
)
RECORD = {"request": {"model": None}, "adapter": "codex-app-server"}
GOLDEN = Path(__file__).parent / "fixtures" / "native_projection_window.json"


def _history(root, groups):
    """Fixed IDs and timestamps in real journal records, independent of the test host."""
    rows = [
        {
            "type": "session",
            "id": SESSION,
            "cwd": "/example/project",
            "created_at": 1.0,
            "request": {"runtime": "api", "session_key": f"test-api:{SESSION}"},
            "model": None,
        }
    ]

    def add(kind, **values):
        rows.append(
            dict(
                type=kind, worker_id=WORKER, connection_id=CONNECTION, ts=float(len(rows)), **values
            )
        )

    for op, events in groups:
        add(
            "native_operation",
            operation_id=op,
            request={"action": "submit", "params": {"text": "Question", "context": {}}},
        )
        add("native_handoff", operation_id=op, handoff="sent")
        for event in events:
            add("native_event", event=event)
    path = root / f"{SESSION}.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    path.chmod(0o600)
    return native_journal.read(root, SESSION)


def _mixed(root):
    binding = native_ipc.Binding(f"test-api:{SESSION}", WORKER, CONNECTION, RECORD["adapter"])
    task = approval(LAST, binding)
    task["data"].update(
        operation_id=None,
        native_turn_id=None,
        request_id="s:background",
        background_task={
            "kind": "task",
            "id": REQUEST,
            "task_id": "job",
            "agent_id": "helper",
            "generation": WORKER,
            "epoch": 1,
            "description": "Review",
        },
    )
    first = [
        text(FIRST, "First sentence."),
        delta(FIRST, "Still working", "draft"),
        ended(FIRST, "interrupted"),
        background(AGENT),
        own(AGENT, "Looking"),
        own(AGENT, tool=("tool-1", "Read", "notes", "running")),
        own(AGENT, "Done."),
        background(None, "completed"),
    ]
    last = [
        text(LAST, "  A long opening.\n\n"),
        tool(LAST, "early"),
        delta(LAST, "Draft", "m2"),
        text(LAST, "Settled", item="m2"),
        text(LAST, "   "),
        tool(LAST, "early", "completed"),
        tool(LAST, "late"),
        text(LAST, "Last"),
        delta(LAST, "One"),
        delta(LAST, "\n", "a"),
        delta(LAST, "\n", "a"),
        delta(LAST, "Two 💬", "b"),
        approval(LAST, binding),
        {
            "kind": "background",
            "data": {"state": "running", "task_state": "running", "task_id": "job"},
        },
        task,
    ]
    return _history(root, [(FIRST, first), (LAST, last)])


def test_mixed_projection_and_paged_history_match_the_original(tmp_path, monkeypatch):
    monkeypatch.setattr(native_runtime, "SNAPSHOT_TEXT", 16)
    journal = _mixed(tmp_path)
    full = native_runtime.project(journal, RECORD, WORKER, live_text=True)
    # Complete output captured at c48f30365e47, including both live approvals. Each turn's place
    # in the journal is new since (#2866); nothing else may differ.
    places = [turn["position"] for turn in full["turns"]]
    assert places == sorted(set(places)) and places[0] > 0
    before = {
        **full,
        "turns": [{k: v for k, v in t.items() if k != "position"} for t in full["turns"]],
    }
    assert before == json.loads(GOLDEN.read_text())
    page = native_runtime.project(journal, RECORD, WORKER, max_turns=1, live_text=True)
    assert page["turns"] == full["turns"][-1:]
    assert page["pending_requests"] == full["pending_requests"]
    older = native_runtime.project(
        journal, RECORD, WORKER, max_turns=2, before=page["history_before"], live_text=True
    )
    assert older["turns"] == full["turns"][:2]
    # A prior projection cannot cache an approval for a generation that went away.
    assert not native_runtime.project(journal, RECORD, None)["pending_requests"]
    assert native_runtime.project(journal, RECORD, WORKER, live_text=True) == full


@pytest.mark.parametrize("adapter", ADAPTERS)
@pytest.mark.parametrize("cap", [1, 2, 7, 37, 200_000])
def test_stream_boundaries_and_partial_replacement(tmp_path, monkeypatch, adapter, cap):
    monkeypatch.setattr(native_runtime, "SNAPSHOT_TEXT", cap)
    # Split an existing blank line across deltas. A first, continuing delta keeps spaces,
    # while the whitespace-only start of a new message is ignored.
    pieces = [
        (" α", "a"),
        ("\n", "a"),
        ("\n", "a"),
        ("Beta", "b"),
        ("   ", "c"),
        ("\t", "c"),
        ("文 💡", "d"),
        ("!", "d"),
    ] * 4
    events = []
    shown = ""
    starts = []
    previous = None
    positions = []
    for i, (block, item) in enumerate(pieces):
        events.extend([delta(FIRST, block, item), tool(FIRST, f"call-{i}")])
        # Reference fold over the whole reply. Paragraph detection only sees its retained tail.
        if previous is None or previous == item:
            if not shown:
                starts.append(0)
            shown += block
        elif block.strip():
            if shown and not shown[-cap:].endswith("\n\n"):
                shown += "\n\n"
            starts.append(len(shown))
            shown += block
        positions.append(len(shown))
        previous = item
    following = [
        delta(LAST, "draft", "one"),
        text(LAST, "answer", item="one"),
        delta(LAST, "draft", "two"),
        text(LAST, "  done", item="two"),
        done(LAST, "completion fallback"),
    ]
    journal = _history(tmp_path, [(FIRST, events), (LAST, following)])
    view = native_runtime.project(journal, {**RECORD, "adapter": adapter}, WORKER, live_text=True)
    first, last = view["turns"]
    cut = max(0, len(shown) - cap)
    assert first["reply"] == shown[cut:]
    assert first["reply_chars_cut"] == cut
    assert first["reply_breaks"] == [s - cut for s in starts if s >= cut]
    assert first["reply_messages_cut"] == sum(s < cut for s in starts)
    assert [t["at"] for t in first["tools"]] == [max(0, p - cut) for p in positions]
    assert last["reply"] == "answer\n\n  done"[-cap:]
    assert "reply_open" not in last


def test_reasoning_frames_do_not_move_reply_offsets(tmp_path):
    codec = codex()
    events = []
    for method, block in (
        ("item/agentMessage/delta", "Hello"),
        ("item/reasoning/textDelta", "ignored"),
        ("item/reasoning/summaryTextDelta", "ignored too"),
        ("item/agentMessage/delta", " world"),
    ):
        params = {"threadId": THREAD, "turnId": TURN, "itemId": "msg", "delta": block}
        for event in codec.feed({"method": method, "params": params}):
            events.append({"kind": event.kind, "data": dict(event.data)})
    events.append(tool(OPERATION, "end"))
    journal = _history(tmp_path, [(OPERATION, events)])
    turn = native_runtime.project(journal, RECORD, WORKER, live_text=True)["turns"][0]
    assert turn["reply"] == "Hello world"
    assert turn["reply_breaks"] == [0]
    assert turn["tools"][0]["at"] == len("Hello world")


def test_discarded_prefixes_leave_bounded_fragments_and_offsets(monkeypatch):
    cap = 37
    monkeypatch.setattr(native_runtime, "SNAPSHOT_TEXT", cap)
    turn = {"reply": ""}
    for _ in range(10_000):
        native_runtime._append(turn, "reply", "x")
    kept = turn["reply"]
    assert len(kept) == cap
    assert len(kept.parts) <= cap
    assert sum(map(len, kept.parts)) <= cap + 1
    assert len(turn["reply_starts"]) == 13
    assert turn["reply_starts_cut"] == 10_000 - 13

    native_runtime._append(turn, "reply", "x" * 10_000)
    assert list(kept.parts) == ["x" * cap]
    assert not turn["reply_starts"]
    assert turn["reply_starts_cut"] == 10_001
