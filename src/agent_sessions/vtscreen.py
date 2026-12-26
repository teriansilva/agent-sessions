"""Bounded VT screen renderer for the AI-review live tail (#611).

The review engine needs "what is on the terminal right now", but the scrollback ring holds
raw PTY bytes. Deleting the escape sequences with a regex (the pre-#611 behaviour) does not
undo the overwrites those escapes encode, so an agent that repaints in place — codex's
per-character spinner is the worst case — reaches the model as literal debris::

    Working•4orking•rking•king•ingng5WWo•Wor•Work•WorkiWorkin•Working

which reads exactly like "the agent is typing random characters". Replaying the bytes
through a screen model instead yields the frame a human would see.

Scope, deliberately narrow:

* Only the sequences real agent TUIs use to position and erase — CUP/HVP, CUU/CUD/CUF/CUB,
  CHA, VPA, ED, EL — plus ``\\r`` / ``\\n`` / ``\\t`` / ``\\b`` and bottom-row scrolling.
  Backspace (#2058) is what a shell's line editor erases with (``\\b \\b``): one cell left,
  nothing erased, never past column 0 (see :meth:`_Screen.backspace`). SGR (colour),
  DECSET/DECRST private modes, OSC strings, scroll-region (DECSTBM) and charset selects are
  recognised only so they can be *skipped*: none of them changes which character sits in
  which cell, which is all the reviewer needs.
* No reflow, ever. The grid is rendered at the width the bytes were authored at
  (``scrollback._LAST_COLS``), which is why this does not repeat the failure of the reverted
  pyte-for-scroll-up attempt (PR #248/#249) — that tried to reflow absolute-positioned
  history to a *different* width, which cannot work.
* No scrollback history. Lines that scroll off the top are dropped; the conversation they
  held is what the engine's saved transcript is for (``transcript.py``). This module answers
  one question: what does the current screen say.

``pyte`` was measured against a live codex ring before this module was written: it raised
``TypeError`` inside its own CSI dispatch on the real byte stream (its FSM desyncs on the
``ESC [ 0 SP q`` cursor-style sequence codex emits every frame) and ran ~3.5× slower. A
renderer we own, that skips what it does not model instead of failing on it, is the smaller
and safer dependency.
"""

from __future__ import annotations

import re
import unicodedata
from typing import NamedTuple

# One pass over the bytes. Order matters, and two of the alternatives are load-bearing for
# reasons that are not obvious:
#
# * The string controls (OSC / DCS / APC / PM / SOS) carry a payload terminated by BEL or ST.
#   Their terminator is OPTIONAL here: an arbitrary tail slice of a live ring routinely cuts a
#   control string in half, and a pattern that insists on the terminator simply fails to match —
#   leaving the ESC to be eaten as a stray C0 and the payload to render as visible text. That is
#   how `\x1b]52;c;<base64>` (OSC 52, the clipboard) reached the model as `]52;c;<base64>`. A
#   control-string payload is never screen content, so it is consumed to the terminator or to the
#   end of the slice, whichever comes first.
# * They must precede the generic ESC-single alternative, whose `[@-Z\\^_]` class would otherwise
#   claim the `P` of a DCS (and `X`, `^`, `_`), dropping two bytes and leaking the rest.
#
# The bare-ESC / C0 catch-all stays last so a malformed escape is dropped rather than leaking its
# parameter bytes into the visible text.
_TOKEN = re.compile(
    rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?"  # OSC … BEL / ST / unterminated
    rb"|\x1b[P^_X][^\x1b]*(?:\x1b\\)?"  # DCS / PM / APC / SOS … ST / unterminated
    rb"|\x1b\[(?P<csi_params>[0-9;:?<=>]*)[ -/]*(?P<csi_final>[@-~])"  # CSI
    rb"|\x1b(?P<decsc>[78])"  # DECSC (save cursor) / DECRC (restore)
    rb"|\x1b[@-Z\\^_]"  # other ESC singles
    rb"|\x1b[()][0-9A-Za-z]"  # charset designation
    rb"|\x1b[ #%].?"  # ESC + intermediate
    rb"|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]"  # remaining C0, except \t \n \r (BS is modelled)
)

# A full-screen erase as the LAST thing in the captured bytes means we sliced the ring
# mid-repaint: the agent cleared the screen and the redraw had not been written yet. The
# honest frame in that case is the one immediately before the erase.
_FULL_ERASE = re.compile(rb"\x1b\[2J|\x1b\[H\x1b\[J")

# Guard rails. Both are already enforced upstream (webterm clamps a resize to 300×500) but a
# stale sidecar value must never be able to allocate an unbounded grid here.
MAX_ROWS = 300
MAX_COLS = 500

# Absolute row addressing — ``CSI <row> ; <col> H`` (or ``f``). Used to recover the screen
# height when the app never observed a resize (see `infer_rows`).
_CUP_ROW = re.compile(rb"\x1b\[(\d+);\d*[Hf]")

# The string controls: an introducer, an arbitrary payload, and a terminator (BEL or ST).
# OSC ] · DCS P · PM ^ · APC _ · SOS X.
_INTRODUCERS = (b"\x1b]", b"\x1bP", b"\x1b^", b"\x1b_", b"\x1bX")

# The string controls as whole sequences, for `has_visible_bytes`: the first two `_TOKEN`
# alternatives, with the terminator optional for the same reason.
_STRING_CONTROL = re.compile(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P^_X][^\x1b]*(?:\x1b\\)?")


def has_visible_bytes(data: bytes) -> bool:
    """Does this output chunk carry anything besides string controls (OSC / DCS / PM / APC / SOS)?

    A window-title write is output, but it changes no cell on the screen. A codex session waiting
    on the operator rewrites its title about once a second (#969), so counting that as activity
    marks exactly the sessions that need a decision as busy. Everything else — text, CSI cursor
    moves, erases — counts, because any of it can change what the screen shows.

    Called per output chunk, so the common case (no introducer at all) is a byte scan, not a regex.
    A control string split across two chunks leaves its tail looking visible; that errs towards
    "busy", which only ever withholds a proposal.
    """
    if not data:
        return False
    if b"\x1b" not in data or not any(i in data for i in _INTRODUCERS):
        return True
    return bool(_STRING_CONTROL.sub(b"", data))


def starts_inside_control_string(buf: bytes, start: int) -> bool:
    """Does byte offset ``start`` of ``buf`` fall INSIDE an unterminated control string?

    A parser handed only ``buf[start:]`` cannot answer this: the introducer is behind the cut,
    so the payload that follows looks exactly like ordinary text. That is how a clipboard write
    (``ESC ] 52 ; c ; <base64>``) whose introducer sat just before the review's tail slice
    reached the model as visible text. The caller owns the whole ring, so it can look back.

    Cheap: a handful of ``rfind``s over the prefix, no copy and no scan of the payload. The
    introducer search deliberately runs one byte past ``start`` so an introducer *straddling*
    the cut (``ESC`` at ``start - 1``, ``]`` at ``start``) is still seen.
    """
    if start <= 0:
        return False
    intro = max(buf.rfind(i, 0, start + 1) for i in _INTRODUCERS)
    if intro < 0:
        return False
    # Terminated before the cut ⇒ we are outside it. `\x1b\\` (ST) or a bare BEL closes it.
    return max(buf.rfind(b"\x07", intro, start), buf.rfind(b"\x1b\\", intro, start)) < 0


def drop_open_control_prefix(data: bytes) -> bytes:
    """Discard the leading fragment of a control-string payload from ``data``.

    Called only when :func:`starts_inside_control_string` says the slice began mid-payload. The
    payload ends at the first BEL, at ST, or — if the agent abandoned the string — at the first
    ESC, which necessarily begins a new sequence (an OSC/DCS payload cannot itself contain ESC).
    Whichever comes first wins, so no payload byte survives. A slice that is payload end-to-end
    yields ``b""``: better to review nothing than to review a secret.
    """
    bel = data.find(b"\x07")
    esc = data.find(b"\x1b")
    if bel != -1 and (esc == -1 or bel < esc):
        return data[bel + 1 :]
    if esc == -1:
        return b""
    if data[esc : esc + 2] == b"\x1b\\":  # ST — consume both bytes
        return data[esc + 2 :]
    return data[esc:]  # abandoned control string; parsing is sound from here


def infer_rows(data: bytes) -> int:
    """The screen height ``data`` was drawn against, read off the stream itself: the tallest
    absolute row the agent addressed. ``0`` when it never positioned the cursor absolutely
    (a purely line-oriented stream, where the caller has no reason to render a grid).

    ``scrollback._LAST_ROWS`` is in-memory only, so a server restart with no browser attached
    leaves the height unknown while the persisted ``.cols`` sidecar still gives the width.
    Rendering at the wrong height silently duplicates an agent's cursor-up repaints, so guess
    from evidence rather than from a default.
    """
    best = 0
    for m in _CUP_ROW.finditer(data):
        row = int(m.group(1))
        if row > best:
            best = row
    return min(best, MAX_ROWS)


class _Screen:
    """A character grid with a cursor. Cells only, no scrollback — and, OPT-IN, two colour layers.

    ``colours=True`` (#1213) keeps each cell's foreground and background SGR colour beside its
    character. It exists for exactly one reader: a TUI whose selection is drawn ONLY as colour
    (opencode's permission dialog highlights the chosen option by its background), where the text
    grid alone cannot say which option the cursor is on. Off, the colour grids are never allocated
    and every existing render is byte-identical.
    """

    __slots__ = (
        "rows",
        "cols",
        "grid",
        "row",
        "col",
        "saved",
        "fg",
        "bg",
        "fgs",
        "bgs",
        "in_alt",
        "main",
        "untrusted",
        "inexact",
        "unpinned",
        "lost",
        "widths",
    )

    def __init__(
        self, rows: int, cols: int, *, colours: bool = False, widths: bool = False
    ) -> None:
        self.rows = rows
        self.cols = cols
        self.grid: list[list[str]] = [[" "] * cols for _ in range(rows)]
        self.row = 0
        self.col = 0
        self.saved = (0, 0, False)
        # The current pen, as the SGR colour it names (`"2;245;167;66"`, `"5;208"`, `"33"`), or
        # "" for the terminal default. Only kept when `colours` is on.
        self.fg = ""
        self.bg = ""
        self.fgs: list[list[str]] | None = [[""] * cols for _ in range(rows)] if colours else None
        self.bgs: list[list[str]] | None = [[""] * cols for _ in range(rows)] if colours else None
        # The alternate screen (#1218 review): only modelled in colours mode, which is the
        # authorisation read. `main` holds the normal buffer while the alternate one is up.
        self.in_alt = False
        self.main: tuple | None = None
        #: Why this frame cannot be trusted for authorisation, or None. Set from the control
        #: allow-list in colours mode, and by :meth:`backspace` where it will not guess. Only
        #: the strict readers (`render_cells`, `render_grid`) consult it.
        self.untrusted: str | None = None
        #: Why this screen's COLUMNS cannot be trusted, or None: the first written character
        #: that does not occupy exactly one cell (see :func:`_one_cell`), or, with
        #: :attr:`widths`, the first whose width is not pinned (:func:`_cell_width`). After such
        #: a character every later coordinate, and what has scrolled off, may differ from the
        #: real terminal. Readers that only need the text ignore this; :func:`render_grid`,
        #: whose coordinates are relied on, refuses.
        self.inexact: str | None = None
        #: The cursor's column may differ from the app's reference terminal (xterm.js) by one,
        #: since it was last set absolutely (CR, CUP/HVP, CHA inside the screen). Only a printable
        #: written in the last column reaches ``col == cols`` the way xterm.js does; xterm.js
        #: clamps that state to the last cell before any relative move, and clamps moves and tabs
        #: to the last cell, where this model keeps ``col == cols``. So it is set by a relative
        #: move (``CSI A/B/C/D``) that starts at the margin, by a move or tab that ends there, and
        #: by a cursor restored there. Only :meth:`backspace` consults it (#2328 review); the same
        #: divergence for a printable is #2337.
        self.unpinned = False
        #: The cursor's ROW and column may both differ from xterm.js (#2328 reviews 8833, 8836).
        #: Set by EVERY alternate-screen exit, whatever the mode or whether its entry was seen,
        #: and by EVERY cursor restore (DECRC, SCORC). xterm.js keeps a saved cursor per buffer,
        #: 1049's entry overwrites the normal one, 47/1047 keep the alternate screen's cursor on
        #: exit, and mixed entry/exit modes combine those; rather than model each combination,
        #: none of them is trusted. Only a full CUP/HVP clears it, and because every restore sets
        #: it again, no saved value can carry an old position back. CR and CHA fix the column
        #: alone, so they do not. Only :meth:`backspace` consults it.
        self.lost = False
        #: Cell widths are modelled (#2327): a character the reference terminal draws in two
        #: cells takes two (its second cell holds :data:`WIDE_TAIL`), the cell such a character
        #: leaves blank when it does not fit in the last column holds :data:`WRAP_PAD`, and
        #: :attr:`inexact` is set only by a character whose width is not pinned
        #: (:func:`_cell_width`). Only :func:`render_grid` turns it on; with it off, every
        #: character takes one column and every other reader is byte-identical to before.
        self.widths = widths

    def alt(self, on: bool) -> None:
        """DECSET/DECRST 1049 / 1047 / 47 — switch between the normal and alternate buffers.

        Entering saves the normal buffer and starts a blank alternate one. Leaving restores the
        normal buffer — whatever the alternate screen showed (a dialog) is GONE from view. Leaving
        an alternate screen whose entry this slice never saw (the ring was cut inside it) cannot
        restore anything true, so the screen is blanked: unknown, never the old dialog.

        :attr:`unpinned` (#2328 review 8829) is saved with the buffer and comes back with it (also
        set if that column is the margin, which xterm.js clamps). Leaving, in any mode, sets
        :attr:`lost`: what cursor xterm.js has afterwards depends on the entry and exit modes.
        """
        if on:
            if not self.in_alt:
                self.main = (self.grid, self.fgs, self.bgs, self.row, self.col, self.unpinned)
                self.in_alt = True
            self._blank_all()
            return
        if self.in_alt and self.main is not None:
            self.grid, self.fgs, self.bgs, self.row, self.col, unpinned = self.main
            self.unpinned = unpinned or self.col >= self.cols
        else:
            self._blank_all()
        self.lost = True
        self.in_alt = False
        self.main = None

    def _blank_all(self) -> None:
        self.grid = [[" "] * self.cols for _ in range(self.rows)]
        if self.fgs is not None and self.bgs is not None:
            self.fgs = [[""] * self.cols for _ in range(self.rows)]
            self.bgs = [[""] * self.cols for _ in range(self.rows)]

    def sgr(self, params: bytes) -> None:
        """Track the pen's colours from one SGR sequence. Only called when `colours` is on.

        Colours only: bold, underline, reverse and the rest do not move a cell's colour, which is
        all a colour-drawn selection needs. Colon sub-parameters are read as semicolons."""
        try:
            ps = [int(p) if p else 0 for p in params.replace(b":", b";").split(b";")]
        except ValueError:
            return
        if not ps:
            ps = [0]
        i = 0
        while i < len(ps):
            p = ps[i]
            if p == 0:
                self.fg = self.bg = ""
            elif p in (38, 48):
                mode = ps[i + 1] if i + 1 < len(ps) else None
                if mode == 2 and i + 4 < len(ps):
                    val = "2;" + ";".join(str(x) for x in ps[i + 2 : i + 5])
                    i += 4
                elif mode == 5 and i + 2 < len(ps):
                    val = f"5;{ps[i + 2]}"
                    i += 2
                else:
                    return  # malformed: stop rather than misread the rest as attributes
                if p == 38:
                    self.fg = val
                else:
                    self.bg = val
            elif p == 39:
                self.fg = ""
            elif p == 49:
                self.bg = ""
            elif 30 <= p <= 37 or 90 <= p <= 97:
                self.fg = str(p)
            elif 40 <= p <= 47 or 100 <= p <= 107:
                self.bg = str(p)
            i += 1

    def save_cursor(self) -> None:
        self.saved = (self.row, self.col, self.unpinned)

    def restore_cursor(self) -> None:
        self.row, self.col, unpinned = self.saved
        self._clamp()
        self.unpinned = self.unpinned or unpinned or self.col >= self.cols
        self.lost = True  # which saved cursor xterm.js restores depends on the buffer history

    def backspace(self) -> None:
        """BS (0x08): the cursor moves one cell left. Nothing is erased, it stops at column 0,
        and it never climbs to the row above (reverse wrap is off by default in a terminal, and
        a stream that switches it on is refused: DEC mode 45 is not on the allow-list). The
        line editor's erase, ``BS SP BS``, then blanks one cell by the ordinary write (#2058).

        These cases are NOT modelled, and mark the frame untrusted instead of guessing:

        * **A cursor position this model cannot vouch for** (:attr:`lost`): after an
          alternate-screen exit or a cursor restore (DECRC/SCORC), until a CUP/HVP sets it
          absolutely.

        * **The right margin** (``col == cols``: a character was written in the last column and
          the wrap is pending, or a move was clamped there), **or any column reached from it by
          a relative move** (:attr:`unpinned`, e.g. ``CSI D`` then BS: xterm.js clamps before it
          moves, this model does not). Terminals disagree about BS in this
          state. tmux 3.4 keeps the cursor on the last cell (``abcde BS X`` on five columns
          shows ``abcdX``; measured, ``tests/fixtures/shell_backspace.PROVENANCE.md``); the
          reference #2058 names, xterm with default resources, could not be measured on the
          recording host. Until a capture of it is checked in, none of one BS, repeated BS or
          the printable that follows is pinned. ``bash`` never emits it: its line editor
          forces the wrap (``SP CR``) as soon as a line reaches the last column.
        * **After a character that is not one cell wide** (:attr:`inexact`). The cursor's column
          is no longer the real screen's, so the cell a BS steps onto, and what is then written
          over, would not be the one a terminal overwrites. With :attr:`widths` (#2327) a pinned
          two-cell character does not count: BS steps onto its second half, as xterm.js does,
          and a write there blanks its first half (:meth:`_put`).

        In each, the cursor stays where it is: the forgiving readers, which ignore
        :attr:`untrusted`, get what they got before BS was modelled."""
        if self.lost:
            self.untrusted = self.untrusted or "backspace at a cursor position not pinned"
        elif self.col >= self.cols or self.unpinned:
            self.untrusted = self.untrusted or "backspace at the right margin (pending autowrap)"
        elif self.inexact is not None:
            self.untrusted = self.untrusted or f"backspace after {self.inexact}"
        elif self.col > 0:
            self.col -= 1

    def _clamp(self) -> None:
        self.row = max(0, min(self.rows - 1, self.row))
        self.col = max(0, min(self.cols, self.col))

    def _scroll(self) -> None:
        self.grid.pop(0)
        self.grid.append([" "] * self.cols)
        if self.fgs is not None and self.bgs is not None:
            self.fgs.pop(0)
            self.fgs.append([""] * self.cols)
            self.bgs.pop(0)
            self.bgs.append([""] * self.cols)
        self.row = self.rows - 1

    def _newline(self) -> None:
        self.row += 1
        if self.row >= self.rows:
            self._scroll()

    def write(self, data: bytes) -> None:
        for ch in data.decode("utf-8", "replace"):
            if ch == "\n":
                self._newline()
            elif ch == "\r":
                self.col = 0
                self.unpinned = False
            elif ch == "\t":
                self.col = min(self.cols, (self.col // 8 + 1) * 8)
                self.unpinned = self.unpinned or self.col >= self.cols
            elif self.widths:
                self._put(ch)
            else:
                if self.inexact is None and not _one_cell(ch):
                    self.inexact = f"a character that is not one cell wide (U+{ord(ch):04X})"
                if self.col >= self.cols:  # autowrap
                    self.col = 0
                    self._newline()
                self.grid[self.row][self.col] = ch
                if self.fgs is not None and self.bgs is not None:
                    self.fgs[self.row][self.col] = self.fg
                    self.bgs[self.row][self.col] = self.bg
                self.col += 1

    def _put(self, ch: str) -> None:
        """Write one printable with its cell width, as xterm.js 5.5.0 prints it (#2327).

        * A character that does not fit before the right margin wraps first. A two-cell one in
          the last column leaves that cell blank (:data:`WRAP_PAD`) and is drawn at the start of
          the next row; one written at the pending wrap (``col == cols``) leaves nothing behind.
        * Writing onto the second half of a two-cell character blanks its first half; a write
          that ends on the first half of one blanks its second half (xterm.js's two fix-ups
          around every printed run, which per character give the same cells).
        * A character whose width is not pinned (:func:`_cell_width`), or a two-cell one on a
          grid one column wide, sets :attr:`inexact` and takes one column: the frame is refused.
        """
        width = 1 if " " <= ch <= "~" else _cell_width(ch)  # printable ASCII: no call
        if width is None or width > self.cols:
            if self.inexact is None:
                self.inexact = f"a character whose cell width is not pinned (U+{ord(ch):04X})"
            width = 1
        row, col, cols = self.row, self.col, self.cols
        line = self.grid[row]
        if 0 < col < cols and line[col] == WIDE_TAIL:
            self._set(row, col - 1, " ")
        if col + width > cols:  # autowrap
            for c in range(col, cols):
                self._set(row, c, WRAP_PAD)
            col = self.col = 0
            self._newline()
            row = self.row
            line = self.grid[row]
        line[col] = ch
        if width == 2:
            line[col + 1] = WIDE_TAIL
        if self.fgs is not None and self.bgs is not None:
            for c in range(col, col + width):
                self.fgs[row][c] = self.fg
                self.bgs[row][c] = self.bg
        col = self.col = col + width
        if col < cols and line[col] == WIDE_TAIL:
            self._set(row, col, " ")

    def _set(self, row: int, col: int, ch: str) -> None:
        """A cell a fix-up blanks (or pads): no foreground, the current background."""
        self.grid[row][col] = ch
        if self.fgs is not None and self.bgs is not None:
            self.fgs[row][col] = ""
            self.bgs[row][col] = self.bg

    def _erase_row(self, row: int, start: int, end: int) -> None:
        line = self.grid[row]
        if self.widths:
            # xterm.js erases a two-cell character whole when the range holds either half of it.
            if 0 < start < self.cols and line[start] == WIDE_TAIL:
                self._set(row, start - 1, " ")
            if 0 <= end < self.cols and line[end] == WIDE_TAIL:
                self._set(row, end, " ")
        for c in range(max(0, start), min(self.cols, end)):
            line[c] = " "
        if self.fgs is not None and self.bgs is not None:
            # An erase paints the CURRENT background (ECMA-48 "background colour erase").
            for c in range(max(0, start), min(self.cols, end)):
                self.fgs[row][c] = ""
                self.bgs[row][c] = self.bg

    def _blank_rows(self, start: int, end: int) -> None:
        for r in range(start, end):
            self.grid[r] = [" "] * self.cols
            if self.fgs is not None and self.bgs is not None:
                self.fgs[r] = [""] * self.cols
                self.bgs[r] = [self.bg] * self.cols

    def csi(self, params: bytes, final: str) -> None:
        # Private (``?``) and secondary (``>``/``<``/``=``) parameter forms are DECSET/DECRST
        # and device queries — mode state, never cell content. Skip them wholesale.
        if params[:1] in (b"?", b">", b"<", b"="):
            return
        try:
            ps = [int(p) if p else 0 for p in params.split(b";")] if params else [0]
        except ValueError:
            return  # a colon-separated SGR sub-parameter; nothing positional to do
        n = ps[0] if ps else 0
        if final in "ABCD" and self.col >= self.cols:
            self.unpinned = True  # a relative move from the pending wrap (xterm.js clamps first)
        if final in ("H", "f"):
            self.row = (n or 1) - 1
            self.col = (ps[1] - 1) if len(ps) > 1 and ps[1] else 0
            self.unpinned = self.lost = False
            self._clamp()
        elif final == "A":
            self.row -= max(1, n)
            self._clamp()
        elif final == "B":
            self.row += max(1, n)
            self._clamp()
        elif final == "C":
            self.col += max(1, n)
            self._clamp()
        elif final == "D":
            self.col -= max(1, n)
            self._clamp()
        elif final == "G":
            self.col = (n or 1) - 1
            self.unpinned = False
            self._clamp()
        elif final == "d":
            self.row = (n or 1) - 1
            self._clamp()
        elif final == "J":
            if n == 0:  # cursor → end of screen
                self._erase_row(self.row, self.col, self.cols)
                self._blank_rows(self.row + 1, self.rows)
            elif n == 1:  # start of screen → cursor
                self._blank_rows(0, self.row)
                self._erase_row(self.row, 0, self.col + 1)
            else:  # 2 / 3 — whole screen
                self._blank_rows(0, self.rows)
        elif final == "K":
            if n == 0:
                self._erase_row(self.row, self.col, self.cols)
            elif n == 1:
                self._erase_row(self.row, 0, self.col + 1)
            else:
                self._erase_row(self.row, 0, self.cols)
        elif final == "s":  # SCOSC — save cursor
            self.save_cursor()
        elif final == "u":  # SCORC — restore cursor
            self.restore_cursor()
        # Everything else (SGR `m`, DECSTBM `r`, …) leaves cells alone.
        if final in ("H", "f", "C", "G") and self.col >= self.cols:
            self.unpinned = True  # clamped into the margin; xterm.js clamps to the last cell

    def _kept_rows(self) -> tuple[int, int]:
        """The row span `display` keeps: blank leading and trailing rows trimmed."""
        texts = ["".join(row).rstrip() for row in self.grid]
        end = len(texts)
        while end and not texts[end - 1]:
            end -= 1
        start = 0
        while start < end and not texts[start]:
            start += 1
        return start, end

    def display(self) -> str:
        start, end = self._kept_rows()
        return "\n".join("".join(row).rstrip() for row in self.grid[start:end])

    def full_rows(self) -> list[str]:
        """Every row at its full width, blanks included: exactly ``rows`` strings of exactly
        ``cols`` characters, each cell at its own coordinate. Nothing is trimmed."""
        return ["".join(row) for row in self.grid]

    def cells(self) -> list[Cells]:
        """The rows `display` keeps, each with its per-character colours (colours mode only)."""
        assert self.fgs is not None and self.bgs is not None
        start, end = self._kept_rows()
        out: list[Cells] = []
        for r in range(start, end):
            text = "".join(self.grid[r]).rstrip()
            out.append(
                Cells(text, tuple(self.fgs[r][: len(text)]), tuple(self.bgs[r][: len(text)]))
            )
        return out


class Cells(NamedTuple):
    """One rendered row: its text and, per character, the SGR foreground and background colour
    (`""` = terminal default). The three are always the same length."""

    text: str
    fg: tuple[str, ...]
    bg: tuple[str, ...]


# ---- the FAIL-CLOSED allow-list for the authorisation read (#1213, #1218 review 5405) -----------
#
# `render` skips what it does not model, which is right for a reviewer's text. An ANSWER must not
# be authorised against a frame that some unmodelled control may have changed (scrolled away,
# deleted, switched buffers): so in colours mode every token is checked against what this module
# models exactly, and ANY other one marks the whole frame untrusted — no dialog, no answer.
#
# The reference terminal is the app's own (xterm.js), and the list was measured against every
# claude/opencode ring on the host: string controls (OSC/APC/PM/SOS) draw nothing there; the
# queries and input/output modes below move no cell.

#: DEC private modes that change no cell: cursor keys/blink/visibility, mouse, focus, paste,
#: synchronized output, grapheme/theme reports.
_SAFE_DEC_MODES = frozenset(
    {1, 12, 25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016, 2004, 2026, 2027, 2031}
)
#: The alternate screen, modelled by `_Screen.alt`.
_ALT_DEC_MODES = frozenset({47, 1047, 1049})
#: Positional/erase/SGR finals `_Screen.csi` / `sgr` model exactly (no prefix, no intermediate).
_MODELLED_FINALS = frozenset(b"HfABCDGdJKm")


def _dec_modes(params: bytes) -> list[int] | None:
    try:
        return [int(p) for p in params.split(b";") if p]
    except ValueError:
        return None


def _untrusted(m: re.Match) -> str | None:
    """Why this token makes a coloured frame untrusted, or None when it is modelled or inert."""
    tok = m.group(0)
    final = m.group("csi_final")
    if final:
        params = m.group("csi_params") or b""
        inter = tok[2 + len(params) : -1]
        pre = params[:1] if params[:1] in (b"?", b">", b"<", b"=") else b""
        if pre == b"?":
            body = params[1:]
            if final in b"hl" and not inter:
                modes = _dec_modes(body)
                if modes is not None and all(
                    n in _SAFE_DEC_MODES or n in _ALT_DEC_MODES for n in modes
                ):
                    return None
            if final == b"u" and not body and not inter:
                return None  # kitty keyboard query
            if final == b"p" and inter == b"$":
                return None  # DECRQM query
            return f"DEC {tok!r}"
        if pre:
            # modifyOtherKeys, XTVERSION, kitty keyboard flags, secondary DA: input/queries only.
            return None if final in b"mqucn" and not inter else f"CSI {tok!r}"
        if inter:
            return None if (inter == b" " and final == b"q") else f"CSI {tok!r}"
        if final[0] in _MODELLED_FINALS:
            return None
        if final in b"su" and not params:
            return None  # SCOSC / SCORC, modelled
        if final == b"c" and params in (b"", b"0"):
            return None  # primary DA query
        if final == b"n" and params in (b"5", b"6"):
            return None  # status / cursor-position report requests
        if final == b"t":
            modes = _dec_modes(params)
            # Reports and the title stack only; 1–10 would move or resize the window.
            return None if modes and modes[0] >= 11 else f"CSI {tok!r}"
        if final == b"r" and not params:
            return None  # DECSTBM reset to the full screen — the only region this models
        return f"CSI {tok!r}"
    if tok.startswith(b"\x1b]") or tok[:2] in (b"\x1b_", b"\x1b^", b"\x1bX"):
        return None  # OSC / APC / PM / SOS draw no cell in the reference terminal
    if tok.startswith(b"\x1bP"):
        return None if tok[2:4] in (b"+q", b"$q") else f"DCS {tok[:8]!r}"
    if m.group("decsc"):
        return None
    if tok == b"\x1b(B":
        return None  # G0 = ASCII
    if tok in (b"\x07", b"\x0f", b"\x00"):
        return None  # BEL; SI (back to G0); NUL
    if tok == b"\x08":
        # BS, modelled by `_Screen.backspace` (#2058), which itself refuses the two cases it
        # cannot place exactly. This token and no other: DEL, reverse wrap (`CSI ? 45 h`) and
        # the insert/delete-character controls stay refused.
        return None
    return f"control {tok[:8]!r}"


def _feed_screen(
    data: bytes, rows: int, cols: int, *, colours: bool = False, widths: bool = False
) -> _Screen:
    screen = _Screen(rows, cols, colours=colours, widths=widths)
    pos = 0
    for m in _TOKEN.finditer(data):
        if m.start() > pos:
            screen.write(data[pos : m.start()])
        pos = m.end()
        if colours and screen.untrusted is None:
            screen.untrusted = _untrusted(m)
        final = m.group("csi_final")
        if final:
            params = m.group("csi_params") or b""
            if colours and final == b"m" and params[:1] not in (b"?", b">", b"<", b"="):
                screen.sgr(params)
                continue
            if colours and final in (b"h", b"l") and params[:1] == b"?":
                # Numerically: `?01049l` is `?1049l` (#1218 review 5405).
                if set(_dec_modes(params[1:]) or ()) & _ALT_DEC_MODES:
                    screen.alt(final == b"h")
                continue
            screen.csi(params, final.decode("ascii", "replace"))
            continue
        decsc = m.group("decsc")
        if decsc:
            screen.save_cursor() if decsc == b"7" else screen.restore_cursor()
        elif m.group(0) == b"\x08":
            screen.backspace()
    if pos < len(data):
        screen.write(data[pos:])
    return screen


def _feed(data: bytes, rows: int, cols: int) -> str:
    return _feed_screen(data, rows, cols).display()


def render(data: bytes, rows: int, cols: int) -> str:
    """Replay ``data`` onto a ``rows × cols`` grid and return the visible frame as text.

    Blank leading/trailing rows are trimmed and every row is right-stripped, so an idle
    agent yields a few short lines rather than a wall of padding. Returns ``""`` when the
    frame is empty — the caller decides what to do with that (``scrollback.live_tail_text``
    falls back to the plain escape-strip, so a stream this module cannot render can never
    deliver *less* than before).
    """
    rows = max(1, min(MAX_ROWS, rows))
    cols = max(1, min(MAX_COLS, cols))
    if not data:
        return ""
    out = _feed(data, rows, cols)
    if out.strip():
        return out
    # Empty frame: we almost certainly cut the ring between a full-screen erase and the
    # repaint that follows it. Re-render the last frame that completed before that erase.
    last = None
    for m in _FULL_ERASE.finditer(data):
        last = m
    if last is not None and last.start() > 0:
        out = _feed(data[: last.start()], rows, cols)
        if out.strip():
            return out
    return ""


def render_cells(data: bytes, rows: int, cols: int) -> list[Cells]:
    """The CURRENT grid with each character's colours (#1213) — and nothing else.

    Same frame and trimming as :func:`render`, but deliberately WITHOUT its empty-frame fallback:
    `render` may show the frame from before a trailing full-screen erase (a display nicety for a
    reviewer), whereas this is what an ANSWER is authorised against, and a screen that was just
    cleared shows no dialog to answer (#1218 review). ``[]`` when the current grid is empty, which
    is also the only case where the two differ — the tests pin both halves.
    """
    rows = max(1, min(MAX_ROWS, rows))
    cols = max(1, min(MAX_COLS, cols))
    if not data:
        return []
    screen = _feed_screen(data, rows, cols, colours=True)
    if screen.untrusted is not None:
        return []  # something this renderer does not model may have changed the screen
    cells = screen.cells()
    return cells if any(c.text.strip() for c in cells) else []


def _one_cell(ch: str) -> bool:
    """Whether a terminal draws ``ch`` in exactly ONE cell and advances one column, which is what
    :meth:`_Screen.write` assumes for every character.

    An **allowlist**, on purpose. Deriving a cell width from Unicode properties does not
    converge: U+1160 (a Hangul filler) is a letter of neutral East Asian width and no combining
    class, and a terminal still gives it no column. So a character counts as one cell only when
    it lies in a block listed in :data:`_ONE_CELL_BLOCKS`, whose members terminals draw in one
    cell, AND none of the property checks objects (a combining or enclosing mark, a format or
    control character, an unassigned code point, or East Asian wide / fullwidth, which removes
    the emoji-presentation members of the symbol blocks). Everything else is not known to be
    one cell and is refused: every other script (Hangul, CJK, Arabic, Indic, …), emoji, private
    use, U+FFFD. East Asian *ambiguous* characters in the listed blocks (box drawing, many
    symbols) count as one cell, which is how a terminal draws them outside a CJK-width mode.

    Add a block here only with evidence from a terminal's own width table, never by argument."""
    if " " <= ch <= "~":
        return True
    code = ord(ch)
    if not any(low <= code <= high for low, high in _ONE_CELL_BLOCKS):
        return False
    if unicodedata.combining(ch) or unicodedata.category(ch) in _NOT_ONE_CELL_CATEGORIES:
        return False
    return unicodedata.east_asian_width(ch) not in ("W", "F")


#: Blocks whose assigned, non-mark members a terminal draws in exactly one cell. Printable ASCII
#: is handled before this table.
_ONE_CELL_BLOCKS = (
    (0x00A0, 0x00FF),  # Latin-1 Supplement (U+00AD soft hyphen falls to the Cf check)
    (0x0100, 0x024F),  # Latin Extended-A and -B
    (0x0370, 0x03FF),  # Greek
    (0x0400, 0x04FF),  # Cyrillic (its combining marks fall to the mark check)
    (0x2010, 0x2027),  # dashes, quotes, bullets, ellipsis
    (0x2030, 0x205E),  # per mille, primes, more punctuation
    (0x20A0, 0x20BF),  # currency signs
    (0x2100, 0x214F),  # letterlike symbols
    (0x2190, 0x21FF),  # arrows
    (0x2200, 0x22FF),  # mathematical operators
    (0x2300, 0x23FF),  # miscellaneous technical
    (0x2500, 0x257F),  # box drawing
    (0x2580, 0x259F),  # block elements
    (0x25A0, 0x25FF),  # geometric shapes
    (0x2600, 0x26FF),  # miscellaneous symbols
    (0x2700, 0x27BF),  # dingbats
    (0x2800, 0x28FF),  # braille patterns (spinners)
    (0x2B00, 0x2BFF),  # miscellaneous symbols and arrows (opencode draws U+2B1D)
    (0x1D400, 0x1D7FF),  # mathematical alphanumeric symbols
)

#: Mn/Me/Mc marks, Cf format, Cc control, Cs surrogate, Co private use, Cn unassigned, and the
#: line/paragraph separators.
_NOT_ONE_CELL_CATEGORIES = frozenset({"Mn", "Me", "Mc", "Cf", "Cc", "Cs", "Co", "Cn", "Zl", "Zp"})


#: What :func:`render_grid` puts in the SECOND cell of a two-cell character (#2327). A control
#: character, which no grid it returns can otherwise hold (a frame with one is refused), so it is
#: never mistaken for text. ``federation.frames`` matches text without it and drops it for
#: transport.
WIDE_TAIL = "\x00"
#: What :func:`render_grid` puts in the last cell of a row that a two-cell character did not fit
#: in: xterm.js leaves that cell blank and draws the character at the start of the next row. It is
#: not text that was written, so the row-joined match of a wrapped value skips it; it travels as a
#: blank.
WRAP_PAD = "\x01"

#: The reference terminal whose cell widths :func:`_cell_width` reproduces: the app's own
#: xterm.js, at the version ``web/package-lock.json`` pins, with its default Unicode width
#: provider (no ``@xterm/addon-unicode11``; nothing sets ``unicode.activeVersion``). A test pins
#: both, and ``tests/fixtures/xterm_widths.json`` lists every range below, which a web test
#: checks code point by code point against that terminal's real write path.
REFERENCE_TERMINAL = ("xterm.js", "5.5.0", "6")  # name, version, unicode.activeVersion

#: Ranges xterm.js 5.5.0 (Unicode 6) draws in TWO cells, every code point in them, assigned or not:
#: CJK punctuation, kana, CJK ideographs, Hangul syllables, compatibility ideographs, fullwidth
#: forms. Deliberately a small subset of its wide table: the combining marks inside these blocks
#: (U+302A..U+302F, U+3099..U+309A) and every other wide range stay refused.
_TWO_CELL_BLOCKS = (
    (0x3000, 0x3029),  # CJK symbols and punctuation, up to the tone marks
    (0x3030, 0x303E),  # the rest of it (U+303F is one cell in xterm.js and stays refused)
    (0x3041, 0x3096),  # Hiragana
    (0x309B, 0x30FF),  # Hiragana marks and Katakana
    (0x3400, 0x4DBF),  # CJK Unified Ideographs Extension A
    (0x4E00, 0x9FFF),  # CJK Unified Ideographs
    (0xAC00, 0xD7A3),  # Hangul syllables
    (0xF900, 0xFAFF),  # CJK Compatibility Ideographs
    (0xFF01, 0xFF60),  # fullwidth ASCII variants and brackets
    (0xFFE0, 0xFFE6),  # fullwidth signs
)
#: Emoji blocks, which xterm.js 5.5.0 (Unicode 6) draws in ONE cell like any character outside the
#: BMP that its table does not name: the glyph overflows, the cursor advances one column.
_EMOJI_ONE_CELL_BLOCKS = (
    (0x1F300, 0x1F5FF),  # miscellaneous symbols and pictographs
    (0x1F600, 0x1F64F),  # emoticons
    (0x1F680, 0x1F6FF),  # transport and map symbols
    (0x1F900, 0x1F9FF),  # supplemental symbols and pictographs
    (0x1FA70, 0x1FAFF),  # symbols and pictographs extended-A
)
#: Code points inside :data:`_ONE_CELL_BLOCKS` that xterm.js 5.5.0 does NOT draw in one cell:
#: Cyrillic combining marks (no column) and the two angle brackets its table makes wide. The
#: renderer refuses them; the web test checks that every other code point of those blocks is one
#: cell there.
_XTERM_NOT_ONE_CELL = ((0x0483, 0x0486), (0x0488, 0x0489), (0x2329, 0x232A))


def _in(code: int, blocks: tuple[tuple[int, int], ...]) -> bool:
    return any(low <= code <= high for low, high in blocks)


def _cell_width(ch: str) -> int | None:
    """How many cells the reference terminal (:data:`REFERENCE_TERMINAL`) gives ``ch``: 1 or 2, or
    ``None`` when that is not pinned, and the strict renderer refuses the frame (#2327).

    Widths come from evidence, never from Unicode properties alone: two cells for
    :data:`_TWO_CELL_BLOCKS`; one cell for the emoji blocks, and for the base allowlist
    (:data:`_ONE_CELL_BLOCKS` minus marks, format and control characters and unassigned code
    points, as :func:`_one_cell` reads it), where East Asian *wide* symbols (``✅``, ``⌛``) count
    as one cell too because xterm.js's table draws them so, except :data:`_XTERM_NOT_ONE_CELL`.
    Everything else is ``None``: combining marks, zero-width joiners and variation selectors
    (which xterm.js joins to the cell before), format characters, every other script, U+FFFD."""
    if " " <= ch <= "~":
        return 1
    code = ord(ch)
    if _in(code, _TWO_CELL_BLOCKS):
        return 2
    if _in(code, _EMOJI_ONE_CELL_BLOCKS):
        return 1
    if _in(code, _XTERM_NOT_ONE_CELL) or not _in(code, _ONE_CELL_BLOCKS):
        return None
    if unicodedata.combining(ch) or unicodedata.category(ch) in _NOT_ONE_CELL_CATEGORIES:
        return None
    return 1


def render_grid(data: bytes, rows: int, cols: int) -> list[str] | None:
    """The CURRENT grid, UNTRIMMED: exactly ``rows`` strings of exactly ``cols`` characters, one
    per cell, blanks included, every cell at the coordinate it was written to (#2056).

    :func:`render` and :func:`render_cells` drop blank edge rows and right-strip each row, which
    is right for a reader and wrong for matching text across a wrap: ``AB  CD`` wrapped at width 4
    would come out as ``AB`` / ``CD``. This is the same replay as :func:`render_cells`, with the
    same fail-closed trust checks (any control this module does not model exactly makes the whole
    frame untrusted) and without :func:`render`'s fallback to the frame before a trailing erase.

    **Cell widths are modelled** (#2327), as the reference terminal draws them
    (:func:`_cell_width`): a two-cell character is followed by :data:`WIDE_TAIL` in its second
    cell, and the last cell of a row such a character did not fit in holds :data:`WRAP_PAD`. So a
    row is still exactly ``cols`` characters, one per cell, but not all of them are text: a caller
    must read them through ``federation.frames``, which knows both.

    ``None`` when there is nothing to trust: no data, a geometry outside
    ``1..MAX_ROWS × 1..MAX_COLS`` (refused, never clamped: a clamped grid would not have the rows
    it was asked for), an untrusted frame, or a frame whose columns are inexact: any character
    written in it whose cell width is not pinned (a combining mark, a zero-width joiner or
    variation selector, another script, U+FFFD). Its columns after it would not be the screen's,
    and text the real screen shows whole could scroll off this grid. A caller that matches text by
    position (the secret mask of a shared frame) must never be handed such a grid. A grid that is
    entirely blank IS returned; the caller decides what an empty screen means.
    """
    if not data or not 1 <= rows <= MAX_ROWS or not 1 <= cols <= MAX_COLS:
        return None
    screen = _feed_screen(data, rows, cols, colours=True, widths=True)
    if screen.untrusted is not None or screen.inexact is not None:
        return None
    return screen.full_rows()
