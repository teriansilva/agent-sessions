from __future__ import annotations

import json
import threading
from pathlib import Path

import pytest

from agent_sessions import metadata


def test_empty_load_for_missing_file(tmp_home):
    assert metadata.load() == {}


def test_patch_creates_file_and_persists(tmp_home):
    m = metadata.patch("abc", title="API refactor", sticky=True)
    assert m.title == "API refactor"
    assert m.sticky is True
    again = metadata.load()
    assert "abc" in again
    assert again["abc"].title == "API refactor"
    assert again["abc"].sticky is True


def test_patch_merges_fields(tmp_home):
    metadata.patch("abc", title="first")
    metadata.patch("abc", sticky=True)
    state = metadata.load()
    assert state["abc"].title == "first"
    assert state["abc"].sticky is True


def test_patch_rejects_unknown_fields(tmp_home):
    with pytest.raises(ValueError):
        metadata.patch("abc", bogus="x")


def test_concurrent_writers_do_not_corrupt(tmp_home):
    """Two threads racing on the same uuid converge to a valid JSON file with both keys.

    This is the smoke test for fcntl.flock — without it, the read-modify-write
    races and one writer's data is lost OR the file ends up half-written.
    """
    errors: list[BaseException] = []

    def writer(uid: str, n: int):
        try:
            for _ in range(n):
                metadata.patch(uid, title="v42")
        except BaseException as e:  # pragma: no cover  (only if test fails)
            errors.append(e)

    t1 = threading.Thread(target=writer, args=("a", 20))
    t2 = threading.Thread(target=writer, args=("b", 20))
    t1.start()
    t2.start()
    t1.join()
    t2.join()
    assert errors == []
    state = metadata.load()
    assert "a" in state and "b" in state
    # Both must have the final value (last write wins for each key).
    assert state["a"].title == "v42"
    assert state["b"].title == "v42"
    # Underlying file must still be valid JSON.
    raw = Path(tmp_home / ".config" / "agent-sessions" / "metadata.json").read_text()
    json.loads(raw)


def test_load_tolerates_corrupt_file(tmp_home):
    p = Path(tmp_home / ".config" / "agent-sessions" / "metadata.json")
    p.parent.mkdir(parents=True)
    p.write_text("not json {")
    assert metadata.load() == {}


# ---- engine-qualified key migration (#11) -------------------------------------

_U = "11111111-1111-1111-1111-111111111111"


def _meta_path(tmp_home: Path) -> Path:
    return Path(tmp_home / ".config" / "agent-sessions" / "metadata.json")


def test_legacy_bare_uuid_keys_migrate_on_read(tmp_home):
    p = _meta_path(tmp_home)
    p.parent.mkdir(parents=True)
    p.write_text(json.dumps({_U: {"title": "legacy"}}))
    loaded = metadata.load()
    assert f"claude:{_U}" in loaded
    assert loaded[f"claude:{_U}"].title == "legacy"
    assert _U not in loaded  # bare key normalized away


def test_first_patch_after_legacy_writes_bak_and_canonicalizes(tmp_home):
    p = _meta_path(tmp_home)
    p.parent.mkdir(parents=True)
    orig = json.dumps({_U: {"title": "legacy"}})
    p.write_text(orig)

    metadata.patch("claude:22222222-2222-2222-2222-222222222222", title="new")

    bak = p.with_name(p.name + ".bak")
    assert bak.exists() and json.loads(bak.read_text()) == json.loads(orig)
    data = json.loads(p.read_text())
    assert f"claude:{_U}" in data  # legacy key migrated in place
    assert "claude:22222222-2222-2222-2222-222222222222" in data
    assert _U not in data


def test_non_uuid_keys_are_left_alone(tmp_home):
    # Plain (non-UUID) keys must not be touched by the migration.
    metadata.patch("plain-key", title="x")
    assert "plain-key" in metadata.load()
    assert not _meta_path(tmp_home).with_name("metadata.json.bak").exists()


# ---- compose drafts (#477) ----------------------------------------------------


def test_draft_round_trips(tmp_home):
    d = {"text": "hello", "attachments": [{"name": "a.png", "path": "/x/a.png"}], "updated_at": 1.0}
    m = metadata.patch("claude:x", draft=d)
    assert m.draft == d
    again = metadata.load()["claude:x"]
    assert again.draft == d
    assert metadata.has_draft(again) is True


def test_draft_none_clears(tmp_home):
    metadata.patch("claude:x", draft={"text": "hi", "attachments": [], "updated_at": 1.0})
    metadata.patch("claude:x", draft=None)
    again = metadata.load()["claude:x"]
    assert again.draft is None
    assert metadata.has_draft(again) is False


def test_has_draft_false_for_whitespace_only(tmp_home):
    m = metadata.patch("claude:x", draft={"text": "   ", "attachments": [], "updated_at": 1.0})
    assert metadata.has_draft(m) is False


def test_has_draft_true_for_attachments_only(tmp_home):
    m = metadata.patch(
        "claude:x",
        draft={"text": "", "attachments": [{"name": "a", "path": "/p"}], "updated_at": 1.0},
    )
    assert metadata.has_draft(m) is True


def test_draft_survives_other_field_patch(tmp_home):
    d = {"text": "keep", "attachments": [], "updated_at": 1.0}
    metadata.patch("claude:x", draft=d)
    metadata.patch("claude:x", title="renamed")  # an unrelated write must not drop the draft
    again = metadata.load()["claude:x"]
    assert again.title == "renamed"
    assert again.draft == d


def test_load_ignores_non_dict_draft(tmp_home):
    p = _meta_path(tmp_home)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"claude:x": {"draft": "oops"}}))
    assert metadata.load()["claude:x"].draft is None
    assert metadata.has_draft(metadata.load()["claude:x"]) is False


# ---- display_title meaningfulness rule (#284) --------------------------------
#
# The single shared helper is engine-agnostic: every provider (Claude scanner,
# opencode/codex/gemini/antigravity) feeds its first message through `display_title`,
# so pinning the rule here covers all of them. The contract: a user-set sidecar title
# is authoritative (kept verbatim, even one char); an auto-derived first message is
# only used when meaningful (strip() length >= 2 AND >= 1 alphanumeric), else "".


@pytest.mark.parametrize("bad", ["a", ".", "..", "--", "   ", "", "\t", " ! "])
def test_display_title_drops_meaningless_auto_derived_first_message(bad):
    # No manual title, no AI title: a stray keystroke / punctuation / whitespace first
    # message must NOT become the display title — it normalizes to "".
    assert metadata.display_title(metadata.SessionMeta(), bad) == ""


@pytest.mark.parametrize("good", ["go", "ok", "hi", "  go  ", "a1", "fix bug"])
def test_display_title_keeps_meaningful_auto_derived_first_message(good):
    # A real short prompt survives as the display title, normalized to a single bounded
    # line (#670: strip → first line → cap). Search is unaffected — it reads the RAW
    # first_user_message on the row, not this display value.
    assert metadata.display_title(metadata.SessionMeta(), good) == metadata.title_candidate(good)


def test_display_title_bounds_multiline_and_overlong_fallback():
    # #670: the fallback title is one line, capped — a pasted document can't become the name.
    long_line = "fix the thing " + "x" * 200
    assert (
        metadata.display_title(metadata.SessionMeta(), long_line + "\nsecond line")
        == long_line[: metadata.TITLE_FALLBACK_MAX]
    )


def test_display_title_keeps_one_char_manual_rename_verbatim():
    # A user's manual rename is authoritative even at one char — the meaningfulness rule
    # applies ONLY to auto-derived candidates, never to `meta.title`.
    assert metadata.display_title(metadata.SessionMeta(title="x"), "a") == "x"
    assert metadata.display_title(metadata.SessionMeta(title="."), "first message") == "."


def test_display_title_manual_title_wins_over_ai_and_first_message():
    m = metadata.SessionMeta(title="Manual", ai_title="AI chose this")
    assert metadata.display_title(m, "first message") == "Manual"


def test_display_title_ai_title_fills_gap_when_no_manual_rename():
    # ai_title sits between the manual rename and the first message; it's used as-is
    # (the reviewer is trusted to produce a real title).
    m = metadata.SessionMeta(ai_title="Refactor the parser")
    assert metadata.display_title(m, "a") == "Refactor the parser"


def test_display_title_without_ai_title_keeps_the_sessions_own_name():
    # #1510 "keep session titles": the AI title is skipped, the session's own title (or its
    # meaningful first message) shows, and a manual rename still wins. The AI title stays stored.
    m = metadata.SessionMeta(ai_title="Refactor the parser")
    assert metadata.display_title(m, "fix the parser", use_ai_title=False) == "fix the parser"
    assert metadata.display_title(m, "a", use_ai_title=False) == ""
    assert m.ai_title == "Refactor the parser"
    manual = metadata.SessionMeta(title="Manual", ai_title="Refactor the parser")
    assert metadata.display_title(manual, "x y", use_ai_title=False) == "Manual"


def test_is_meaningful_threshold():
    assert metadata._is_meaningful("go") is True
    assert metadata._is_meaningful("a1") is True
    assert metadata._is_meaningful("a") is False  # length < 2
    assert metadata._is_meaningful("--") is False  # no alphanumeric
    assert metadata._is_meaningful("..") is False
    assert metadata._is_meaningful("  x ") is False  # strips to one char
    assert metadata._is_meaningful("  ") is False


# ---- chronological recap fields (#481) ----------------------------------------


def test_recap_fields_round_trip(tmp_home):
    m = metadata.patch("claude:x", ai_recap="Did A.\nThen B.", recap_fingerprint="fp123")
    assert (m.ai_recap, m.recap_fingerprint) == ("Did A.\nThen B.", "fp123")
    again = metadata.load()["claude:x"]
    assert again.ai_recap == "Did A.\nThen B."
    assert again.recap_fingerprint == "fp123"


def test_legacy_sidecar_without_recap_fields_loads_safely(tmp_home):
    # A pre-#481 row (no ai_recap / recap_fingerprint) loads with empty defaults, not an error.
    p = _meta_path(tmp_home)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"claude:x": {"title": "old", "ai_summary": "s"}}))
    m = metadata.load()["claude:x"]
    assert m.ai_recap == "" and m.recap_fingerprint == ""
    # An unrelated later write neither invents nor drops them.
    metadata.patch("claude:x", title="renamed")
    again = metadata.load()["claude:x"]
    assert again.ai_recap == "" and again.ai_summary == "s"


def test_recap_survives_unrelated_patch(tmp_home):
    metadata.patch("claude:x", ai_recap="R", recap_fingerprint="f")
    metadata.patch("claude:x", ai_summary="new summary")  # a summary write must not drop recap
    again = metadata.load()["claude:x"]
    assert again.ai_recap == "R" and again.recap_fingerprint == "f"


# --- Custom per-session tag (#551) ------------------------------------------------------


def test_patch_tag_round_trips(tmp_home):
    m = metadata.patch("claude:tag-1", tag="🔥 hotpath")
    assert m.tag == "🔥 hotpath"
    assert metadata.load()["claude:tag-1"].tag == "🔥 hotpath"


def test_review_write_does_not_clobber_user_tag(tmp_home):
    # The tag is a separate field from the AI review output — a re-review (which writes
    # ai_summary / ai_title) must leave the user's tag untouched, like user title vs ai_title.
    metadata.patch("claude:tag-2", tag="prod")
    metadata.patch("claude:tag-2", ai_summary="a new summary", ai_title="An AI title")
    assert metadata.get("claude:tag-2").tag == "prod"


# --- Per-session color override (#571) ------------------------------------------------


def test_validate_color_normalizes_hex():
    # Round-trip in lower-case form for valid inputs; ``""`` for empty / None.
    assert metadata.validate_color("#5FD7FF") == "#5fd7ff"
    assert metadata.validate_color("#abc") == "#abc"
    assert metadata.validate_color("#ABC") == "#abc"
    assert metadata.validate_color("") == ""
    assert metadata.validate_color(None) == ""  # type: ignore[arg-type]
    # Non-hex shapes raise on the write path...
    with pytest.raises(ValueError):
        metadata.validate_color("not-a-color")
    with pytest.raises(ValueError):
        metadata.validate_color("#xyz")
    with pytest.raises(ValueError):
        metadata.validate_color("#1234")  # wrong length (3 or 6 only)


def test_validate_color_fail_soft_returns_empty():
    # Read-path discipline: hand-edited / corrupt color values degrade to ``""`` so they
    # can never crash the sidebar.
    assert metadata.validate_color("not-a-color", fail_soft=True) == ""
    assert metadata.validate_color("#xyz", fail_soft=True) == ""
    assert metadata.validate_color(None, fail_soft=True) == ""  # type: ignore[arg-type]
    assert metadata.validate_color(42, fail_soft=True) == ""  # type: ignore[arg-type]
    # Valid inputs pass through unchanged.
    assert metadata.validate_color("#5fd7ff", fail_soft=True) == "#5fd7ff"


def test_patch_color_round_trips(tmp_home):
    m = metadata.patch("claude:c-1", color="#5FD7FF")
    assert m.color == "#5fd7ff"  # normalized lower-case
    assert metadata.load()["claude:c-1"].color == "#5fd7ff"


def test_patch_color_clear_with_empty_string(tmp_home):
    # ``""`` is the canonical clear form (#571): a PATCH with color="" must read back as
    # ``""``, NOT the previous non-empty value.
    metadata.patch("claude:c-2", color="#ff0")
    metadata.patch("claude:c-2", color="")
    assert metadata.load()["claude:c-2"].color == ""


def test_patch_color_rejects_invalid_hex(tmp_home):
    # Write path raises — the route layer translates ValueError → 422.
    metadata.patch("claude:c-3", color="#5fd7ff")  # valid seed
    with pytest.raises(ValueError):
        metadata.patch("claude:c-3", color="not-a-color")


def test_load_fail_soft_normalizes_invalid_color(tmp_home):
    # A hand-edited sidecar with a junk color must read as ``""`` (no crash, no leak).
    from agent_sessions.metadata import _default_path

    p = _default_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(
        json.dumps(
            {
                "claude:c-4": {
                    "title": "old",
                    "color": "not-a-color",  # invalid; must degrade to ""
                    "sticky": False,
                    "tag": "",
                    "project_id": "",
                    "archived": None,
                    "ai_summary": "",
                    "ai_title": "",
                    "intervention_required": False,
                    "intervention_reason": "",
                    "reviewed_at": None,
                    "review_fingerprint": "",
                    "review_excluded": False,
                    "ai_recap": "",
                    "recap_fingerprint": "",
                    "draft": None,
                }
            }
        )
    )
    row = metadata.load()["claude:c-4"]
    assert row.color == ""
    assert row.title == "old"  # other fields intact


def test_patch_preserves_unknown_sidecar_keys(tmp_home):
    """``patch()`` rebuilds the row's dict on every write; unmodeled keys must survive (#571).

    The contract is: hand-edited OR future-added fields never get silently dropped by a
    routine ``patch()`` call (only an explicit rewrite back to schema-known keys wipes
    them). Each test below confirms an unmodeled key on the same row persists across an
    unrelated write.
    """
    # 1) Direct write to a known field; an unknown key on the row survives.
    p = Path(metadata._default_path())
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(
        json.dumps(
            {
                "claude:c-5": {
                    "title": "old",
                    "custom_marker": "important-data",  # not in ``allowed`` set
                    "future_field": 42,
                    "sticky": False,
                    "tag": "",
                    "project_id": "",
                    "archived": None,
                    "ai_summary": "",
                    "ai_title": "",
                    "intervention_required": False,
                    "intervention_reason": "",
                    "reviewed_at": None,
                    "review_fingerprint": "",
                    "review_excluded": False,
                    "ai_recap": "",
                    "recap_fingerprint": "",
                    "draft": None,
                    "color": "",
                }
            }
        )
    )
    metadata.patch("claude:c-5", title="new")
    again = json.loads(p.read_text())
    row = again["claude:c-5"]
    assert row["custom_marker"] == "important-data"
    assert row["future_field"] == 42
    assert row["title"] == "new"

    # 2) A color write must also preserve the same unmodeled keys.
    metadata.patch("claude:c-5", color="#abc")
    again = json.loads(p.read_text())
    row = again["claude:c-5"]
    assert row["custom_marker"] == "important-data"
    assert row["future_field"] == 42
    assert row["color"] == "#abc"


def test_patch_color_placeholder_reconcile_survives_resolve_key(tmp_home, tmp_path):
    """A color write via ``resolve_key`` to a reconciled-opencode row must hit the
    PHYSICAL (placeholder) sidecar key, not a sparse logical one (#571).

    Without ``resolve_key``, writing to the logical id would create a sparse new entry
    that shadows the physical one — hiding the existing title/sticky state on the next
    read. We seed the alias map AND the placeholder row to mirror the post-reconcile
    state, then confirm ``resolve_key`` targets the placeholder.
    """
    placeholder = "opencode:new-deadbeef-1111-2222-3333-444455556666"
    real = "opencode:ses_cafef00d-1111-2222-3333-444455556666"
    # Seed: a row exists under the PLACEHOLDER key (the opencode new-session discipline).
    metadata.patch(placeholder, title="placeholder title", sticky=True)
    # Register the placeholder→real alias so ``resolve_key(real)`` resolves to placeholder.
    metadata.set_alias(placeholder, real)
    # ``resolve_key`` must return the placeholder when the row is missing under the
    # logical id (mirrors the list read precedence).
    target = metadata.resolve_key(real)
    assert target == placeholder
    # Write color via the resolved placeholder target — the row keeps its prior state.
    metadata.patch(target, color="#abc")
    # Reads see the color AND the title/sticky that lived under the placeholder.
    assert metadata.load()[placeholder].color == "#abc"
    assert metadata.load()[placeholder].title == "placeholder title"
    assert metadata.load()[placeholder].sticky is True
    # Sanity: the alias resolution wires through the engines package.
    assert placeholder.startswith("opencode:")
    assert real.startswith("opencode:ses_")


def test_resolve_in_answers_as_resolve_key_from_one_read(tmp_home, tmp_path):
    """#1802: a caller resolving many keys reads the sidecar once and resolves against it — with
    exactly `resolve_key`'s answers: the logical entry, else the physical one, else the key."""
    placeholder = "opencode:new-deadbeef-1111-2222-3333-444455556666"
    real = "opencode:ses_cafef00d-1111-2222-3333-444455556666"
    logical = "claude:11111111-1111-1111-1111-111111111111"
    metadata.patch(placeholder, title="placeholder title")
    metadata.set_alias(placeholder, real)
    metadata.patch(logical, title="logical")
    index, aliases = metadata.load(), metadata.load_aliases()
    for key in (real, placeholder, logical, "claude:not-in-the-sidecar"):
        assert metadata.resolve_in(key, index, aliases) == metadata.resolve_key(key)
    assert metadata.resolve_in(real, index, aliases) == placeholder


# --- #652 L2: single-parse sidecar cache ------------------------------------------------


def test_load_and_load_aliases_share_a_single_parse(tmp_home, monkeypatch):
    # The list route reads rows (load) AND the alias map (load_aliases) every request; #652 L2
    # memoizes the parse so the multi-MB sidecar is read/parsed ONCE, not twice.
    metadata.invalidate_raw_cache()
    p = metadata._default_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(
        json.dumps(
            {
                "claude:11111111-1111-1111-1111-111111111111": {"title": "T"},
                "__aliases__": {"opencode:new-x": "opencode:ses_x"},
            }
        )
    )
    calls = {"n": 0}
    real_loads = json.loads

    def counting(body):
        calls["n"] += 1
        return real_loads(body)

    monkeypatch.setattr(metadata.json, "loads", counting)
    rows = metadata.load()
    aliases = metadata.load_aliases()
    assert calls["n"] == 1  # one parse shared by both reads
    assert "claude:11111111-1111-1111-1111-111111111111" in rows
    assert aliases == {"opencode:new-x": "opencode:ses_x"}


def test_raw_cache_refreshes_after_a_write(tmp_home):
    # A write bumps the sidecar's (mtime, size) signature, so the cache re-parses — no stale reads.
    metadata.invalidate_raw_cache()
    key = "claude:22222222-2222-2222-2222-222222222222"
    p = metadata._default_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({key: {"title": "first"}}))
    assert metadata.load()[key].title == "first"  # parses + caches
    # Rewrite with different content (different length → different size, and a real write bumps
    # mtime too) — the next read must see the new value, not the cached one.
    p.write_text(json.dumps({key: {"title": "second-and-longer"}}))
    assert metadata.load()[key].title == "second-and-longer"


def test_load_still_fail_soft_on_corrupt_sidecar(tmp_home):
    # The cache path preserves the fail-soft contract: a corrupt file yields {} (never raises).
    metadata.invalidate_raw_cache()
    p = metadata._default_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("{ not valid json …")
    assert metadata.load() == {}
    assert metadata.load_aliases() == {}
