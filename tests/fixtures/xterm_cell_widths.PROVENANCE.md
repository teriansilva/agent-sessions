# `xterm_widths.json` and `xterm_cell_captures.json` (#2327)

The evidence the strict renderer's cell widths (`vtscreen._cell_width`, `_Screen._put`) are tested
against, so the Python tests need no terminal at run time. Both come from the **reference
terminal**: the app's own xterm.js, `@xterm/xterm` **5.5.0** as `web/package-lock.json` pins it,
with its default Unicode width provider (`unicode.activeVersion` **`"6"`**; the app loads no
`@xterm/addon-unicode11` and sets no version). Not native xterm, not tmux.

- **Recorded** 2026-12-07 by `web/src/lib/xtermCellWidths.test.ts` under vitest (jsdom), through
  xterm.js's real write path: `Terminal.write`, read back from `buffer.active` (`translateToString`,
  `getCell(x).getWidth()`, `cursorX` / `cursorY`). No renderer or canvas is involved; the buffer is
  what every renderer draws.
- **`xterm_widths.json`** is not recorded, it is asserted: it lists every range `_cell_width`
  reads, pytest pins it to `vtscreen`'s tables, and the web test writes every code point of every
  range (each after a `|`, a hundred per line) and requires exactly the stated width: 2 for
  `two_cell`, 1 for `emoji_one_cell`, and 1 for `base_one_cell` except exactly
  `base_not_one_cell` (the renderer refuses those, and also refuses marks, format characters and
  unassigned code points inside the base blocks by their Unicode category).
- **`xterm_cell_captures.json`** is what xterm.js shows for each case in `CASES` of the web test:
  the input (code points, with `ESC` sequences), per row the text and every cell's width
  (`2` a wide glyph's first half, `0` its second half, `1` any other cell) and the cursor. `strict`
  says what the Python renderer must do: give the same cells (`modelled`), or no grid
  (`refused`: a width it does not pin, or a backspace it will not guess). The refused cases are
  recorded too, as the evidence a later change would start from.
- **Re-record** only after an xterm.js upgrade (the version is asserted on both sides, so an
  upgrade fails CI until then):

      cd web && RECORD_XTERM_CAPTURES=1 npx vitest run src/lib/xtermCellWidths.test.ts

  then run `tests/test_vtscreen_cell_widths.py`; a case whose cells changed is a renderer change
  to make, never a fixture to accept.
