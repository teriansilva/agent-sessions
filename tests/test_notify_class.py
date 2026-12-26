"""A bell row's type and priority (#2745): closed sets, decided from server facts, never text.

Against the REAL bell store under the session's temporary home (conftest pins it)."""

from __future__ import annotations

import ast
import time
from pathlib import Path

import pytest

from agent_sessions import hq_dispatch, notifications, notify_class, notify_source

SRC = Path(notify_class.__file__).parent


def _add(**kw):
    base = {"title": "t", "project": "", "session_id": "", "engine": ""}
    return notifications.add(**{**base, **kw})


def _listed(rec_id: str) -> dict:
    return next(r for r in notifications.listing()["notifications"] if r["id"] == rec_id)


# ---- the closed sets ----------------------------------------------------------------------------


def test_every_table_pair_is_inside_the_closed_sets():
    pairs = [v for v in vars(notify_class).values() if isinstance(v, tuple) and len(v) == 2]
    pairs = [p for p in pairs if all(isinstance(x, str) for x in p)]
    assert len(pairs) >= 10
    for p in pairs:
        assert notify_class.checked(*p) == p, p


@pytest.mark.parametrize(
    ("category", "priority"),
    [("urgent", "act"), ("needs_you", "high"), ("", ""), (None, "act"), ("needs_you", None)],
)
def test_a_pair_outside_the_sets_is_not_a_pair(category, priority):
    assert notify_class.checked(category, priority) is None


# ---- writing and listing ------------------------------------------------------------------------


def test_the_producers_pair_is_stored_and_listed():
    rec = _add(action_id="x:1", category="limit", priority="problem")
    assert (rec["category"], rec["priority"]) == ("limit", "problem")
    row = _listed(rec["id"])
    assert (row["category"], row["priority"]) == ("limit", "problem")


def test_a_pair_outside_the_sets_is_replaced_by_what_the_ids_say():
    rec = _add(action_id="feed-alert:agents:7:expired", category="urgent", priority="now")
    assert (rec["category"], rec["priority"]) == ("system", "problem")


def test_a_row_without_a_pair_is_unplaced_not_hidden():
    rec = _add(action_id="something-new:1")
    assert (rec["category"], rec["priority"]) == notify_class.UNKNOWN


def test_text_never_decides_the_pair():
    """A title or reason that NAMES a type changes nothing: only ids and flags are read."""
    rec = _add(
        title="Claude: 5-hour limit used up (100%)",
        reason="needs you · mission · shared session waits for a decision",
        action_id="something-new:2",
    )
    assert (rec["category"], rec["priority"]) == notify_class.UNKNOWN


def test_the_pair_is_in_no_identity():
    """Two rows that differ only in their pair are the same event for the `once` dedupe."""
    first = _add(action_id="hq-turn:c1:t1", once=True, category="hq", priority="info")
    again = _add(action_id="hq-turn:c1:t1", once=True, category="hq", priority="act")
    assert first is not None and again is None


# ---- rows written before the fields existed -----------------------------------------------------


LEGACY = [
    ({"needs_you": True, "action_id": "x"}, ("needs_you", "act")),
    ({"auto_direction": True, "action_id": "a1"}, ("auto_sent", "info")),
    ({"escalation": True, "action_id": "a2"}, ("needs_you", "act")),
    ({"escalation": True, "reason": "mission supervisor"}, ("mission", "act")),
    ({"action_id": "peer-suggestion:s1"}, ("shared", "act")),
    ({"action_id": "peer-access:r1"}, ("shared", "act")),
    ({"action_id": "peer-remote-decision:p:g"}, ("shared", "act")),
    ({"action_id": "peer-remote-share:p:g"}, ("shared", "info")),
    ({"action_id": "peer-note:g1"}, ("shared", "info")),
    ({"action_id": "peer-left:g1"}, ("shared", "info")),
    ({"action_id": "voicecb:c1"}, ("hq", "act")),
    ({"action_id": "hq-turn:c1:t1"}, ("hq", "info")),
    ({"action_id": "hq-pause:1798000000"}, ("hq", "problem")),
    ({"action_id": "hq-initiative-cap:2026-12-23"}, ("hq", "info")),
    ({"action_id": "hq-digest:2026-12-23"}, ("hq", "info")),
    ({"action_id": "feed-alert:agents:3:expired"}, ("system", "problem")),
    ({"action_id": "agent-update-failed:claude:abc"}, ("system", "problem")),
    ({"action_id": "webhook:w1:e1:lost"}, ("automation", "problem")),
    ({"action_id": "webhook:w1:e1:waits"}, ("automation", "info")),
    ({"action_id": "workflow:wf1:finished:r1"}, ("automation", "info")),
    ({"action_id": "workflow:wf1:paused:r1"}, ("automation", "problem")),
    ({"action_id": "workflow:wf1:stopped:r1"}, ("automation", "problem")),
    ({"action_id": "automation:a1:r1"}, ("automation", "problem")),
    ({"action_id": "automsg:a1:" + "0" * 32}, ("automation", "info")),
    ({"action_id": "mission-refusal:ap1:abc"}, ("mission", "problem")),
    ({"action_id": "mission-rework:m1:e1:2"}, ("mission", "act")),
    ({"action_id": "mission-rework-blocked:m1:e1:s1:3"}, ("mission", "act")),
    ({"dispatch": "escalation:msn_" + "0" * 32 + ":" + "0" * 12 + ":1"}, ("mission", "act")),
    ({"source": {"kind": "mission", "id": "m", "name": ""}}, ("mission", "info")),
    ({"source": {"kind": "instance", "id": "p", "name": ""}}, ("shared", "info")),
    ({"source": {"kind": "battlelab", "id": "", "name": ""}}, notify_class.UNKNOWN),
    ({}, notify_class.UNKNOWN),
]


@pytest.mark.parametrize(("row", "want"), LEGACY)
def test_a_legacy_row_is_classified_from_its_own_ids(row, want):
    assert notify_class.derive(row) == want


def test_a_legacy_row_in_the_store_is_listed_with_its_derived_pair():
    rec = _add(action_id="peer-access:r9", category="shared", priority="act")
    rows = notifications._read(notifications._notifications_path())
    for r in rows:
        r.pop("category", None)
        r.pop("priority", None)
    notifications._write(notifications._notifications_path(), rows)
    row = _listed(rec["id"])
    assert (row["category"], row["priority"]) == ("shared", "act")


# ---- cost: linear, and no store read added ------------------------------------------------------


def test_the_classifier_reads_nothing():
    """`notify_class` imports nothing but annotations support: a pure function cannot read a
    store, so classifying the ring adds no read to the polled listing."""
    tree = ast.parse((SRC / "notify_class.py").read_text())
    imports = [n for n in ast.walk(tree) if isinstance(n, ast.Import | ast.ImportFrom)]
    assert [ast.unparse(n) for n in imports] == ["from __future__ import annotations"]


def test_a_full_ring_lists_with_one_source_lookup_and_every_row_classified(monkeypatch):
    p = notifications._notifications_path()
    now = time.time()
    rows = [
        {
            "id": f"r{i:03d}",
            "ts": now - i,
            "read": False,
            "title": "t",
            "project": "",
            "reason": "",
            "session_id": "",
            "engine": "",
            "action_id": f"webhook:w:{i}:{'lost' if i % 2 else 'waits'}",
            "escalation": False,
            "auto_direction": False,
        }
        for i in range(notifications.NOTIFY_MAX)
    ]
    notifications._write(p, rows)
    lookups = []
    real = notify_source.project

    def counted(rs):
        lookups.append(len(rs))
        return real(rs)

    monkeypatch.setattr(notify_source, "project", counted)
    listed = notifications.listing()["notifications"]
    assert lookups == [notifications.NOTIFY_MAX]
    assert len(listed) == notifications.NOTIFY_MAX
    assert {(r["category"], r["priority"]) for r in listed} == {
        ("automation", "problem"),
        ("automation", "info"),
    }


# ---- every writer passes a pair (ratchet) -------------------------------------------------------


def _named(f: ast.expr) -> str:
    if isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name):
        return f"{f.value.id}.{f.attr}"
    return f.id if isinstance(f, ast.Name) else ""


def _calls(source: str):
    """Every call by name, and every function handed to another call to run
    (`asyncio.to_thread(tell, ...)`): that call's keywords are the ones it gets."""
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Call):
            for f in (node.func, *node.args):
                yield _named(f), node


def _passes(node: ast.Call, *names: str) -> bool:
    kws = {k.arg for k in node.keywords}
    left = set(names) - kws  # what the call's own keywords do not name
    if not left:
        return True
    # Only a `**{...}` can supply the rest, and then every branch of it must.
    stars = [k.value for k in node.keywords if k.arg is None]
    dicts = [d for star in stars for d in ast.walk(star) if isinstance(d, ast.Dict)]
    return bool(dicts) and all(
        left <= {k.value for k in d.keys if isinstance(k, ast.Constant)} for d in dicts
    )


def test_the_ratchet_sees_a_writer_handed_to_a_thread():
    """A call main gained while #2746 was open, invisible to a scan of direct calls: every such
    row raised a TypeError instead of ringing."""
    calls = dict(_calls("await asyncio.to_thread(tell, run, why, kind='verdict')"))
    assert not _passes(calls["tell"], "priority")
    calls = dict(_calls("await asyncio.to_thread(tell, run, why, priority='info')"))
    assert _passes(calls["tell"], "priority")


def test_every_bell_writer_names_a_type_and_a_priority():
    missing = []
    for path in sorted(SRC.rglob("*.py")):
        for name, node in _calls(path.read_text()):
            rel = f"{path.relative_to(SRC)}:{node.lineno}"
            if name == "notifications.add" and not _passes(node, "category", "priority"):
                missing.append(rel)
            # automation rows go through one helper that is always `automation`; its callers
            # (and the recovery's `tell`) say how much each one asks.
            if name in ("_announce", "runner._announce", "tell") and path.name.startswith(
                "automation_"
            ):
                if not _passes(node, "priority"):
                    missing.append(rel)
    assert missing == []


def test_the_needs_you_reconciliation_writes_its_pair():
    """The episode writer builds its rows itself, not through `add`: it names the pair too."""
    src = (SRC / "notifications.py").read_text()
    fn = src[src.index("def sync_needs_you(") :]
    fn = fn[: fn.index("\ndef ", 1)]
    assert '"category": notify_class.NEEDS_YOU[0]' in fn
    assert '"priority": notify_class.NEEDS_YOU[1]' in fn


# ---- HQ dispatch snapshots ----------------------------------------------------------------------


def test_a_snapshot_keeps_the_rows_pair():
    rec = _add(action_id="automation:a1:r1", category="automation", priority="problem")
    d = hq_dispatch.display_of(rec)
    assert (d["category"], d["priority"]) == ("automation", "problem")


@pytest.mark.parametrize(
    ("tag", "want"),
    [
        ("needs-you:claude:abc:1f", ("needs_you", "act")),
        ("escalation:msn_" + "0" * 32 + ":" + "0" * 12 + ":1", ("mission", "act")),
        ("automation:a1:r1", ("automation", "problem")),
        ("automsg:a1:" + "0" * 32, ("automation", "info")),
        ("wf:wf1:finished:r1", ("automation", "info")),
        ("hq-own:ask_1:t1", ("hq", "info")),
        ("hq-digest:2026-12-23", ("hq", "info")),
        ("wf:wf1:paused:r1", ("automation", "problem")),
        ("odd", notify_class.UNKNOWN),
    ],
)
def test_an_older_snapshot_is_classified_from_its_tag(tag, want):
    assert notify_class.derive_dispatch(tag) == want
