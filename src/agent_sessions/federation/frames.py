"""A terminal screen as a redacted plain-text frame (#1246 §5, #2056).

Pure functions over a grid: nothing here reads a session, a store row or the channel.

**The grid is matched untrimmed.** A frame arrives as exactly ``rows`` strings of exactly ``cols``
characters (``scrollback.screen_export``), blanks included. A terminal wraps a long value across
rows, so the grid is matched twice: row by row, and on the **row-joined text** (the full-width
rows concatenated with no line breaks). The joined text is exactly what was written across the
wrap, internal and trailing blanks included; without two-cell characters (below), offset ``i`` is
row ``i // cols``, column ``i % cols``. A match on the joined text masks its cells in every row it
spans.

**The same values and variants as** ``template_secrets.redact_text``: every value of
``redaction_values()``, raw, JSON-escaped and URL-encoded. The variant list is
``template_secrets``'s own and is not repeated here.

**Complete values only.** A value that is only partly on the screen is NOT masked: its beginning
scrolled off the top, or its second part has not been written yet. Fragments are deliberately not
matched, because masking by partial match tells an observer which prefixes are secrets (the oracle
``share_api.py`` documents). This is the stated limit of a terminal view; a test pins it.

**The mask keeps the grid.** Each masked cell becomes one :data:`MASK` in place, so a line never
grows beyond ``cols`` and every other cell keeps its column. ``redact_text``'s ``[secret]``
placeholder is not used: it would shift or overflow cells. Trailing blanks are dropped per line
only AFTER masking.

**A cell is not always a character** (#2327). The grid marks the second cell of a two-cell
character with ``vtscreen.WIDE_TAIL`` and the cell a two-cell character left blank at the end of a
row with ``vtscreen.WRAP_PAD``. Matching runs on the TEXT, which holds neither: each character is
mapped to the cells it occupies, so a match masks a two-cell character in both its cells (two
:data:`MASK`), and the row-joined text skips the pad, which is exactly what was written across
that wrap. For transport the tail is dropped (the character before it stands for both cells) and
the pad becomes a blank. Without two-cell characters every cell is one character, as before.
"""

from __future__ import annotations

import re

from .. import template_secrets, vtscreen

MASK = "█"  # █
#: What stands in a cell that held a character no line of a frame may carry.
REPLACEMENT = "�"
#: Characters a frame line never carries: C0 and C1 controls, DEL, the Unicode line and paragraph
#: separators, lone surrogates, and the bidirectional embedding, override and isolate controls
#: (which would let one line of a peer's screen reorder how it is read). The owner replaces them
#: with :data:`REPLACEMENT`; the receiver refuses a frame that holds one.
FORBIDDEN_RE = re.compile("[\x00-\x1f\x7f-\x9f  ‪-‮⁦-⁩\ud800-\udfff]")
FINGERPRINT_RE = re.compile(r"\A[0-9a-f]{32}\Z")
FINGERPRINT_LABEL = "federation-terminal-frame"
ROWS_MAX = vtscreen.MAX_ROWS
COLS_MAX = vtscreen.MAX_COLS


TAIL = vtscreen.WIDE_TAIL
PAD = vtscreen.WRAP_PAD


class BadGrid(ValueError):
    """The grid is not ``rows`` strings of ``cols`` characters, or a tail or pad is out of place:
    nothing is matched on it."""


def valid_fingerprint(value: object) -> bool:
    return isinstance(value, str) and FINGERPRINT_RE.fullmatch(value) is not None


def _spans(text: str, values: list[str]) -> list[tuple[int, int]]:
    """Every occurrence of every value in ``text``, overlapping ones included."""
    out: list[tuple[int, int]] = []
    for value in values:
        at = text.find(value)
        while at != -1:
            out.append((at, at + len(value)))
            at = text.find(value, at + 1)
    return out


#: A cell layout ``vtscreen.render_grid`` never produces: a tail that does not follow a two-cell
#: character, a two-cell character without its tail, or a pad that is not a row's last cell.
_TWO_CELL_CLASS = "".join(f"\\u{low:04x}-\\u{high:04x}" for low, high in vtscreen._TWO_CELL_BLOCKS)
_TAIL_RE, _PAD_RE = re.escape(TAIL), re.escape(PAD)
_BAD_CELLS = re.compile(
    f"(?<![{_TWO_CELL_CLASS}]){_TAIL_RE}|[{_TWO_CELL_CLASS}](?!{_TAIL_RE})|{_PAD_RE}(?!\\Z)"
)


def _text_cells(row: str, base: int) -> list[int]:
    """Per character of the row's text (no tail, no pad), the flat index of its first cell."""
    if TAIL not in row and PAD not in row:
        return list(range(base, base + len(row)))
    return [base + col for col, ch in enumerate(row) if ch != TAIL and ch != PAD]


def redact_grid(grid: tuple[str, ...] | list[str], cols: int, secrets: list[str]) -> list[str]:
    """``grid`` with every complete secret masked cell for cell. The result has the same shape:
    the same number of rows, each exactly ``cols`` characters, every unmasked cell unchanged (a
    tail or pad included: :func:`transport_lines` resolves them).

    ``BadGrid``, whatever the secrets, for a grid of the wrong shape or with a tail or pad out of
    place. ``secrets`` is ``template_secrets.redaction_values()``; the caller reads it for THIS
    call (it raises ``RedactionUnavailable``, and then nothing is sent)."""
    if cols < 1 or any(len(row) != cols for row in grid):
        raise BadGrid("a frame is matched on the untrimmed grid only")
    if any(_BAD_CELLS.search(row) for row in grid):
        raise BadGrid("a wide character's cells or a wrap pad out of place")
    if not secrets or not grid:
        return list(grid)
    texts = [row.replace(TAIL, "").replace(PAD, "") for row in grid]
    joined = "".join(texts)
    variants = template_secrets._all_variants(secrets)
    # A variant inside one row is inside the joined text too, so only those can match anywhere.
    present = [v for v in template_secrets._candidates(variants, joined) if v in joined]
    if not present:
        return list(grid)
    flat = "".join(grid)
    # The offset -> cell map, built once and only when something is to be masked.
    at = [_text_cells(row, index * cols) for index, row in enumerate(grid)]
    joined_at = [cell for cells in at for cell in cells]
    masked = bytearray(len(flat))

    def mask(cells: list[int]) -> None:
        for cell in cells:
            masked[cell] = 1
            # A two-cell character is masked in both cells; its tail is never in another row.
            if cell + 1 < len(flat) and flat[cell + 1] == TAIL:
                masked[cell + 1] = 1

    # Row by row: a value inside one line.
    for text, cells in zip(texts, at, strict=True):
        for start, end in _spans(text, present):
            mask(cells[start:end])
    # The row-joined text: a value the terminal wrapped, masked in every row it spans.
    for start, end in _spans(joined, present):
        mask(joined_at[start:end])
    out = [MASK if masked[i] else ch for i, ch in enumerate(flat)]
    return ["".join(out[r * cols : (r + 1) * cols]) for r in range(len(grid))]


def transport_lines(rows: list[str]) -> list[str]:
    """The MASKED rows as they travel: an unmasked two-cell character's tail dropped (the
    character stands for both its cells), a wrap pad turned into the blank it is, trailing blanks
    dropped per line, and every character a frame line may not carry replaced. Never called on an
    unmasked grid: dropping blanks first would join ``AB`` and ``CD`` across a wrap that held
    ``AB  CD``."""
    return [
        FORBIDDEN_RE.sub(REPLACEMENT, row.replace(TAIL, "").replace(PAD, " ")).rstrip(" ")
        for row in rows
    ]


def line_cells(line: str) -> int:
    """How many cells a frame line takes on screen: two for each pinned two-cell character
    (``vtscreen._TWO_CELL_BLOCKS``), one for every other character."""
    return sum(2 if vtscreen._in(ord(ch), vtscreen._TWO_CELL_BLOCKS) else 1 for ch in line)


def redact(grid: tuple[str, ...] | list[str], cols: int) -> list[str]:
    """The lines of a frame for one call: matched and masked on the untrimmed grid with the
    values read NOW, then cut for transport. Fails closed: ``RedactionUnavailable`` propagates."""
    return transport_lines(redact_grid(grid, cols, template_secrets.redaction_values()))


def fingerprint(grant_id: str, rows: int, cols: int, lines: list[str]) -> str:
    """A keyed digest of the REDACTED frame, bound to the grant. It reveals nothing about masked
    content (it is computed after masking), cannot be computed without this instance's key, and
    differs between two grants for the same screen. ``SecretKeyUnavailable`` propagates."""
    body = "\n".join(lines)
    return template_secrets.keyed_digest(FINGERPRINT_LABEL, f"{grant_id}\0{rows}\0{cols}\0{body}")[
        :32
    ]


def check_lines(lines: object, rows: int, cols: int) -> None:
    """What a receiver asks of the lines a peer sent: at most ``rows`` of them, each a string of
    at most ``cols`` characters that takes at most ``cols`` cells (:func:`line_cells`), and none a
    frame may not carry. ``ValueError`` otherwise."""
    if not isinstance(lines, list) or len(lines) > rows:
        raise ValueError("lines")
    for line in lines:
        if not isinstance(line, str) or len(line) > cols:
            raise ValueError("line length")
        if FORBIDDEN_RE.search(line):
            raise ValueError("control character")
        if line_cells(line) > cols:
            raise ValueError("line length")
