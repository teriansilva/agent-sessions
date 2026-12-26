"""The strict renderer models cell widths as the reference terminal draws them (#2327).

The evidence is xterm.js's own, recorded by `web/src/lib/xtermCellWidths.test.ts` through its real
write path: `tests/fixtures/xterm_widths.json` (every range `vtscreen._cell_width` reads, checked
there code point by code point) and `tests/fixtures/xterm_cell_captures.json` (what xterm.js shows
for each case: per row the text, every cell's width and the cursor). Here the same input goes
through `vtscreen` and must give the same cells, or no grid where the case says `refused`. See
`tests/fixtures/xterm_cell_widths.PROVENANCE.md`.
"""

from __future__ import annotations

import json
import unicodedata
from pathlib import Path

import pytest

from agent_sessions import vtscreen
from agent_sessions.federation import frames

ROOT = Path(__file__).parent.parent
FIX = Path(__file__).parent / "fixtures"
WIDTHS = json.loads((FIX / "xterm_widths.json").read_text())
CAPTURES = json.loads((FIX / "xterm_cell_captures.json").read_text())
CASES = {case["name"]: case for case in CAPTURES["cases"]}
TAIL, PAD = vtscreen.WIDE_TAIL, vtscreen.WRAP_PAD


def _ranges(blocks) -> list[list[int]]:
    return [list(r) for r in blocks]


def _shown(screen: vtscreen._Screen) -> tuple[list[str], list[str]]:
    """The grid as xterm.js's capture states it: per row the text (`translateToString`: a wide
    glyph once, a pad as a blank) and per cell its width (2 first half, 0 second half, else 1)."""
    lines, widths = [], []
    for row in screen.grid:
        lines.append("".join(" " if c == PAD else c for c in row if c != TAIL))
        widths.append(
            "".join(
                "0" if c == TAIL else "2" if i + 1 < len(row) and row[i + 1] == TAIL else "1"
                for i, c in enumerate(row)
            )
        )
    return lines, widths


# ── the reference terminal and its widths ─────────────────────────────


def test_the_reference_terminal_is_the_xterm_the_app_ships_with_its_default_widths():
    """xterm.js at the version the lockfile pins, Unicode version 6, no width addon: the same
    terminal the operator's browser draws the session with. A change of either fails here until
    the widths are recorded again."""
    lock = json.loads((ROOT / "web" / "package-lock.json").read_text())
    assert (
        lock["packages"]["node_modules/@xterm/xterm"]["version"] == vtscreen.REFERENCE_TERMINAL[1]
    )
    assert vtscreen.REFERENCE_TERMINAL == ("xterm.js", WIDTHS["version"], WIDTHS["unicode"])
    assert CAPTURES["version"] == WIDTHS["version"] == "5.5.0" and WIDTHS["unicode"] == "6"
    package = json.loads((ROOT / "web" / "package.json").read_text())
    deps = {**package.get("dependencies", {}), **package.get("devDependencies", {})}
    assert not [d for d in deps if "unicode" in d]  # no @xterm/addon-unicode11 / -graphemes
    for path in (ROOT / "web" / "src").rglob("*.ts*"):
        if ".test." not in path.name:
            assert "activeVersion" not in path.read_text(), path


def test_the_renderer_reads_exactly_the_ranges_the_web_test_checks_against_xterm():
    assert WIDTHS["two_cell"] == _ranges(vtscreen._TWO_CELL_BLOCKS)
    assert WIDTHS["emoji_one_cell"] == _ranges(vtscreen._EMOJI_ONE_CELL_BLOCKS)
    assert WIDTHS["base_one_cell"] == _ranges(vtscreen._ONE_CELL_BLOCKS)
    assert WIDTHS["base_not_one_cell"] == _ranges(vtscreen._XTERM_NOT_ONE_CELL)


def test_every_width_the_renderer_accepts_is_the_one_xterm_gives():
    """Two cells for the two-cell ranges, one for emoji; the base allowlist is one cell where it
    accepts at all, and never for a code point xterm.js does not draw in one cell. Everything
    outside the ranges is refused."""
    for low, high in vtscreen._TWO_CELL_BLOCKS:
        assert all(vtscreen._cell_width(chr(c)) == 2 for c in range(low, high + 1)), hex(low)
    for low, high in vtscreen._EMOJI_ONE_CELL_BLOCKS:
        assert all(vtscreen._cell_width(chr(c)) == 1 for c in range(low, high + 1)), hex(low)
    for low, high in vtscreen._ONE_CELL_BLOCKS:
        assert {vtscreen._cell_width(chr(c)) for c in range(low, high + 1)} <= {1, None}
    for low, high in vtscreen._XTERM_NOT_ONE_CELL:
        assert all(vtscreen._cell_width(chr(c)) is None for c in range(low, high + 1))
    listed = vtscreen._TWO_CELL_BLOCKS + vtscreen._EMOJI_ONE_CELL_BLOCKS + vtscreen._ONE_CELL_BLOCKS
    for code in range(0x7F, 0x30000):
        if not any(low <= code <= high for low, high in listed):
            assert vtscreen._cell_width(chr(code)) is None, hex(code)


def test_nothing_that_joins_the_cell_before_it_in_xterm_is_accepted():
    """xterm.js gives these no column and joins them to the previous cell: combining marks, ZWJ,
    variation selectors, Hangul medial vowels. None is pinned, so a frame with one is refused."""
    for ch in ("\u0301", "\u200d", "\ufe0f", "\u200b", "\u1161", "\u3099", "\u302a", "\u0487"):
        assert vtscreen._cell_width(ch) is None, hex(ord(ch))
    for ch in ("\ufffd", "ا", "क", "ก", "\U0001f1e6", "〈", "〿"):
        assert vtscreen._cell_width(ch) is None, hex(ord(ch))
    # An East Asian wide symbol in the base blocks is one cell, because xterm.js draws it so.
    for ch in ("✅", "⌛", "⭐", "❌"):
        assert unicodedata.east_asian_width(ch) == "W" and vtscreen._cell_width(ch) == 1


# ── the recorded cases ────────────────────────────────────────────────


@pytest.mark.parametrize("name", sorted(CASES))
def test_the_strict_renderer_shows_each_recorded_case_as_xterm_does(name):
    case = CASES[name]
    data, rows, cols = case["input"].encode(), case["rows"], case["cols"]
    grid = vtscreen.render_grid(data, rows, cols)
    if case["strict"] == "refused":
        assert grid is None
        return
    screen = vtscreen._feed_screen(data, rows, cols, colours=True, widths=True)
    assert screen.untrusted is None and screen.inexact is None
    assert grid == screen.full_rows() and {len(row) for row in grid} == {cols}
    assert _shown(screen) == (case["lines"], case["widths"])
    assert [screen.col, screen.row] == case["cursor"]


def test_a_two_cell_glyph_on_a_grid_one_column_wide_is_refused():
    """xterm.js does not allow fewer than two columns; there is nothing to pin."""
    assert vtscreen.render_grid("中".encode(), 3, 1) is None
    assert vtscreen.render_grid(b"ab", 3, 1) == ["a", "b", " "]


def test_a_character_of_unknown_width_still_refuses_after_wide_text():
    assert vtscreen.render_grid("中文 ok".encode(), 2, 10) is not None
    assert vtscreen.render_grid("中文 ok e\u0301".encode(), 2, 10) is None
    assert vtscreen.render_grid("中\u0301文\x1b[2J\x1b[Hclean".encode(), 2, 10) is None


# ── the forgiving readers are unchanged ───────────────────────────────

#: What `render` and `render_cells` gave for these on `main@bc3ce8bc`, before #2327: one column
#: per character, and a BS after a character not one cell wide refused (the cursor stays; no
#: cells for an answer). Only `render_grid` models widths.
FORGIVING_BEFORE = {
    "ab中文cd": (2, 6, "ab中文cd", ["ab中文cd"]),
    "abcd中x": (3, 5, "abcd中\nx", ["abcd中", "x"]),
    "中文\x1b[1;2Hb": (2, 6, "中b", ["中b"]),
    "ok ✅ 🔍 e\u0301": (2, 12, "ok ✅ 🔍 e\u0301", ["ok ✅ 🔍 e\u0301"]),
    "中\b\bx": (2, 6, "中x", []),
    "1. 是\b\bNo ": (2, 20, "1. 是No", []),
}


@pytest.mark.parametrize("text", sorted(FORGIVING_BEFORE))
def test_the_readers_that_need_only_the_text_are_unchanged(text):
    rows, cols, shown, cells = FORGIVING_BEFORE[text]
    assert vtscreen.render(text.encode(), rows, cols) == shown
    assert [c.text for c in vtscreen.render_cells(text.encode(), rows, cols)] == cells


def test_backspace_after_wide_text_stays_refused_for_the_permission_reader():
    """`render_cells` (what an answer is authorised against) still gives every character one
    column, so a BS after a wide glyph is still a cursor it cannot place: no dialog."""
    assert vtscreen.render_cells("1. 是\x08\x08No ".encode(), 2, 20) == []
    assert vtscreen.render_grid("1. 是\x08\x08No ".encode(), 2, 20) == ["1. No".ljust(20), " " * 20]


# ── the grid a frame is matched on ────────────────────────────────────


#: Grids `render_grid` never produces, one row each at width 4 (the last one two rows).
MALFORMED = {
    "a tail at the start of a row": [TAIL + "abc"],
    "a tail after a one-cell character": ["a" + TAIL + "bc"],
    "a duplicated tail": ["中" + TAIL + TAIL + "c"],
    "a two-cell character without its tail": ["中abc"],
    "a two-cell character in the last cell": ["abc中"],
    "a pad that is not the last cell": ["ab" + PAD + "c"],
    "a tail after a pad": ["a" + PAD + TAIL + "c"],
    "sentinels only": [TAIL * 4],
    "pads only": [PAD * 4],
    "a tail continuing across the row boundary": ["abc中", TAIL + "xyz"],
}


@pytest.mark.parametrize("name", sorted(MALFORMED))
@pytest.mark.parametrize("secrets", [[], ["x"], ["中"]], ids=["no_secrets", "unrelated", "wide"])
def test_a_tail_or_pad_out_of_place_is_a_bad_grid_whatever_the_secrets(name, secrets):
    with pytest.raises(frames.BadGrid):
        frames.redact_grid(MALFORMED[name], 4, secrets)


def test_a_well_formed_grid_with_tails_and_a_pad_is_matched():
    grid = ["中" + TAIL + "c" + PAD, "文" + TAIL + "  "]
    assert frames.redact_grid(grid, 4, []) == grid
    assert frames.redact_grid(grid, 4, ["中c文"]) == [frames.MASK * 3 + PAD, frames.MASK * 2 + "  "]
    assert frames.transport_lines(frames.redact_grid(grid, 4, ["x"])) == ["中c", "文"]


def test_transport_never_carries_a_tail_or_a_pad():
    grid = vtscreen.render_grid("中文xyz密SYNTH-1".encode(), 3, 8)
    assert grid == ["中" + TAIL + "文" + TAIL + "xyz" + PAD, "密" + TAIL + "SYNTH-", "1       "]
    sent = frames.transport_lines(frames.redact_grid(grid, 8, []))
    assert sent == ["中文xyz", "密SYNTH-", "1"]
    assert not any(frames.FORBIDDEN_RE.search(line) for line in sent)
    assert [frames.line_cells(line) for line in sent] == [7, 8, 1]


SECRET = "密码SYNTH-12345"


@pytest.mark.parametrize(
    "lead,rows,cols",
    [
        ("中文 ", 3, 30),  # after wide text, in one row
        ("中文xyz", 4, 8),  # across a wrap, its first glyph pushed to the next row by a pad
        ("中文xy", 4, 8),  # across a wrap at the glyph boundary
        ("k=", 5, 7),  # wrapped twice, wide glyphs at the start
    ],
)
def test_a_complete_secret_with_wide_text_is_masked_and_every_other_cell_stays(lead, rows, cols):
    grid = vtscreen.render_grid((lead + SECRET + " ok").encode(), rows, cols)
    assert grid is not None
    masked = frames.redact_grid(grid, cols, [SECRET])
    assert {len(row) for row in masked} == {cols}
    # Every cell is either masked or exactly what it was; the masked cells are the secret's.
    changed = [
        i for i, (a, b) in enumerate(zip("".join(grid), "".join(masked), strict=True)) if a != b
    ]
    assert all("".join(masked)[i] == frames.MASK for i in changed)
    flat = "".join(grid)
    secret_cells = sum(vtscreen._cell_width(ch) for ch in SECRET)
    assert len(changed) == secret_cells and flat.count(PAD) == "".join(masked).count(PAD)
    sent = frames.transport_lines(masked)
    for part in (SECRET, "SYNTH", "12345", "密码", "密", "码"):
        assert part not in "".join(sent) and part not in "\n".join(sent)
    assert all(frames.line_cells(line) <= cols for line in sent)
    frames.check_lines(sent, rows, cols)


def test_a_secret_only_partly_on_screen_after_wide_text_is_not_masked():
    """The stated limit is unchanged: the beginning scrolled off, so the rest is not a match."""
    grid = vtscreen.render_grid(("中文" + SECRET).encode(), 2, 6)
    assert grid is not None and SECRET not in "".join(frames.transport_lines(grid))
    assert frames.MASK not in "".join(frames.redact_grid(grid, 6, [SECRET]))


def test_a_receiver_refuses_a_line_wider_than_the_screen_in_cells():
    frames.check_lines(["中" * 5], 1, 10)
    with pytest.raises(ValueError):
        frames.check_lines(["中" * 6], 1, 10)  # six characters, twelve cells
    with pytest.raises(ValueError):
        frames.check_lines(["中" * 5 + "x"], 1, 10)
