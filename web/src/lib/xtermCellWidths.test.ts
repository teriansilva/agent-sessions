/** The reference terminal's cell widths, recorded and pinned (#2327).
 *
 *  The server's strict screen renderer (`vtscreen.render_grid`) places characters where the app's
 *  own terminal, xterm.js, places them: that is what makes a secret mask land on the secret in a
 *  terminal frame shown to a peer. This file holds the evidence, from xterm.js's real write path
 *  (`Terminal.write`, read back through `buffer.active`), never from a width table copied by hand:
 *
 *  - `tests/fixtures/xterm_widths.json` lists every range the renderer reads. Each code point of
 *    each range is written here and must come out the width the file states. pytest pins the
 *    same file to `vtscreen`'s tables, so neither side can drift alone.
 *  - `tests/fixtures/xterm_cell_captures.json` holds what xterm.js shows for `CASES`: per row the
 *    text, the width of every cell and the cursor. pytest replays the same input through the
 *    renderer and asserts the same cells, or a refusal where `strict` says so.
 *
 *  Re-record after an xterm.js upgrade, and only then:
 *  `RECORD_XTERM_CAPTURES=1 npx vitest run src/lib/xtermCellWidths.test.ts`. */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Terminal } from "@xterm/xterm";
import { describe, expect, test } from "vitest";

import { isTwoCell } from "./federationScreen";

const FIX = resolve(process.cwd(), "../tests/fixtures");
const WIDTHS_PATH = resolve(FIX, "xterm_widths.json");
const CAPTURES_PATH = resolve(FIX, "xterm_cell_captures.json");
const RECORD = process.env.RECORD_XTERM_CAPTURES === "1";

type Range = [number, number];
interface Widths {
  terminal: string;
  version: string;
  unicode: string;
  two_cell: Range[];
  emoji_one_cell: Range[];
  base_one_cell: Range[];
  base_not_one_cell: Range[];
}
const WIDTHS = JSON.parse(readFileSync(WIDTHS_PATH, "utf8")) as Widths;
const XTERM_VERSION = (
  JSON.parse(readFileSync(resolve(process.cwd(), "node_modules/@xterm/xterm/package.json"), "utf8")) as {
    version: string;
  }
).version;

/** `strict`: what the server's strict renderer must do with the input. `modelled` = the same cells
 *  as xterm.js; `refused` = no grid (a width it does not pin, or a backspace it will not guess). */
interface Case {
  name: string;
  rows: number;
  cols: number;
  input: string;
  strict: "modelled" | "refused";
}
const CASES: Case[] = [
  { name: "wide text between narrow", rows: 2, cols: 10, input: "ab中文cd", strict: "modelled" },
  { name: "kana, Hangul, fullwidth, CJK punctuation", rows: 2, cols: 16, input: "カナ한글Ａ１。、x", strict: "modelled" },
  { name: "a wide glyph in the last column wraps and leaves a blank", rows: 3, cols: 5, input: "abcd中x", strict: "modelled" },
  { name: "a wide glyph ending at the margin, then a narrow one", rows: 3, cols: 5, input: "abc中x", strict: "modelled" },
  { name: "a wide glyph ending at the margin, the wrap pending", rows: 3, cols: 5, input: "abc中", strict: "modelled" },
  { name: "wide glyphs wrapping and scrolling", rows: 2, cols: 4, input: "abc中文字x", strict: "modelled" },
  { name: "overwriting the first half", rows: 2, cols: 6, input: "中文\ra", strict: "modelled" },
  { name: "overwriting the second half", rows: 2, cols: 6, input: "中文\u001b[1;2Hb", strict: "modelled" },
  { name: "a wide glyph over the halves of two others", rows: 2, cols: 6, input: "中文\u001b[1;2H字", strict: "modelled" },
  { name: "a narrow glyph over a wide one's first half, mid-line", rows: 2, cols: 8, input: "中文字\u001b[1;3Hxy", strict: "modelled" },
  { name: "EL 0 from the second half", rows: 2, cols: 6, input: "中文x\u001b[1;2H\u001b[K", strict: "modelled" },
  { name: "EL 0 from the first half", rows: 2, cols: 6, input: "a中文\u001b[1;2H\u001b[K", strict: "modelled" },
  { name: "EL 1 to the first half", rows: 2, cols: 6, input: "a中文\u001b[1;2H\u001b[1K", strict: "modelled" },
  { name: "EL 1 to the second half", rows: 2, cols: 6, input: "a中文\u001b[1;3H\u001b[1K", strict: "modelled" },
  { name: "EL 2 on a wide row", rows: 2, cols: 6, input: "中文\u001b[2K", strict: "modelled" },
  { name: "ED 0 from a second half", rows: 3, cols: 6, input: "中文\r\n中文\u001b[2;2H\u001b[J", strict: "modelled" },
  { name: "ED 1 to a first half", rows: 3, cols: 6, input: "中文\r\n中文\u001b[2;3H\u001b[1J", strict: "modelled" },
  { name: "CUB onto a second half, then a write", rows: 2, cols: 8, input: "中文字\u001b[3Dx", strict: "modelled" },
  { name: "CUF onto a second half, then a write", rows: 2, cols: 6, input: "中文\r\u001b[Cx", strict: "modelled" },
  { name: "CHA onto a second half, then a wide write", rows: 2, cols: 8, input: "中文字\u001b[4G카", strict: "modelled" },
  { name: "a tab after a wide glyph", rows: 2, cols: 20, input: "中\tx", strict: "modelled" },
  { name: "backspace after a wide glyph, then a write", rows: 2, cols: 6, input: "ab中\bx", strict: "modelled" },
  { name: "two backspaces over a wide glyph, then a write", rows: 2, cols: 6, input: "中\b\bx", strict: "modelled" },
  { name: "the line editor's erase of a wide glyph", rows: 2, cols: 10, input: "$ 中\b\b  \b\bz", strict: "modelled" },
  { name: "emoji and wide symbols are one cell", rows: 2, cols: 20, input: "ok ✅ 🔍 ⏺ ⌛ 🚀x", strict: "modelled" },
  { name: "a secret after wide text, wrapped", rows: 3, cols: 8, input: "中文x密SYNTH-1", strict: "modelled" },
  { name: "a wide glyph of a secret pushed to the next row", rows: 3, cols: 8, input: "中文xyz密SYNTH-1", strict: "modelled" },
  { name: "backspace at the margin after a wide glyph", rows: 3, cols: 5, input: "abc中\bx", strict: "refused" },
  { name: "a combining mark after a letter", rows: 2, cols: 6, input: "e\u0301x", strict: "refused" },
  { name: "a combining mark at the start of a row", rows: 2, cols: 6, input: "\u0301x", strict: "refused" },
  { name: "a combining mark after a wide glyph", rows: 2, cols: 6, input: "中\u0301x", strict: "refused" },
  { name: "a variation selector 16", rows: 2, cols: 6, input: "⚠\ufe0fx", strict: "refused" },
  { name: "a zero-width joiner sequence", rows: 2, cols: 8, input: "👨\u200d👩x", strict: "refused" },
  { name: "a zero-width space", rows: 2, cols: 6, input: "a\u200bx", strict: "refused" },
  { name: "Hangul jamo", rows: 2, cols: 6, input: "\u1100\u1161x", strict: "refused" },
  { name: "the replacement character", rows: 2, cols: 6, input: "a\ufffdx", strict: "refused" },
];

interface Capture extends Case {
  lines: string[];
  widths: string[];
  cursor: [number, number];
}

function write(t: Terminal, data: string): Promise<void> {
  return new Promise((done) => t.write(data, done));
}

/** What xterm.js shows for one case: per row `translateToString`, and per cell its width as a
 *  digit (2 = a wide glyph's first half, 0 = its second half, 1 = any other cell). */
async function capture(c: Case): Promise<Capture> {
  const t = new Terminal({ rows: c.rows, cols: c.cols, scrollback: 0 });
  try {
    await write(t, c.input);
    const buf = t.buffer.active;
    const lines: string[] = [];
    const widths: string[] = [];
    for (let y = 0; y < c.rows; y++) {
      const line = buf.getLine(buf.baseY + y)!;
      lines.push(line.translateToString(false));
      let w = "";
      for (let x = 0; x < c.cols; x++) w += String(line.getCell(x)!.getWidth());
      widths.push(w);
    }
    return { ...c, lines, widths, cursor: [buf.cursorX, buf.cursorY] };
  } finally {
    t.dispose();
  }
}

/** The width xterm.js gives each code point, through `write`: each is written after a `|` (one
 *  cell), a hundred per line. A zero-width one joins the `|`'s cell, any other takes its own. */
async function widthsOf(cps: number[]): Promise<number[]> {
  const perLine = 100;
  const t = new Terminal({ rows: 4, cols: perLine * 3 + 4, scrollback: Math.ceil(cps.length / perLine) + 8 });
  try {
    let data = "";
    cps.forEach((cp, i) => {
      data += "|" + String.fromCodePoint(cp);
      if (i % perLine === perLine - 1) data += "\r\n";
    });
    await write(t, data);
    const out: number[] = [];
    const buf = t.buffer.active;
    for (let y = 0; y < buf.length && out.length < cps.length; y++) {
      const line = buf.getLine(y)!;
      let x = 0;
      while (x < line.length && out.length < cps.length) {
        const bar = line.getCell(x)!.getChars();
        if (bar === "") break;
        const ch = String.fromCodePoint(cps[out.length]);
        if (bar === "|" + ch) {
          out.push(0);
          x += 1;
          continue;
        }
        expect(bar).toBe("|");
        const cell = line.getCell(x + 1)!;
        expect(cell.getChars()).toBe(ch);
        out.push(cell.getWidth());
        x += 1 + cell.getWidth();
      }
    }
    expect(out).toHaveLength(cps.length);
    return out;
  } finally {
    t.dispose();
  }
}

const codePoints = (ranges: Range[]) =>
  ranges.flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i));
const inRanges = (cp: number, ranges: Range[]) => ranges.some(([lo, hi]) => lo <= cp && cp <= hi);

// Thousands of characters through a real terminal: seconds locally, past the 5 s default on a
// loaded runner.
describe("the reference terminal (#2327)", { timeout: 60_000 }, () => {
  test("is the xterm.js the app ships, with its default Unicode 6 widths", () => {
    expect([WIDTHS.terminal, WIDTHS.version, WIDTHS.unicode]).toEqual(["xterm.js", XTERM_VERSION, "6"]);
    const t = new Terminal({ allowProposedApi: true }); // `unicode` is a proposed API
    expect(t.unicode.activeVersion).toBe(WIDTHS.unicode);
    t.dispose();
  });

  test("draws every code point of the two-cell ranges in two cells", async () => {
    const cps = codePoints(WIDTHS.two_cell);
    const got = await widthsOf(cps);
    expect(cps.filter((_, i) => got[i] !== 2)).toEqual([]);
  });

  test("draws every code point of the emoji ranges in one cell", async () => {
    const cps = codePoints(WIDTHS.emoji_one_cell);
    const got = await widthsOf(cps);
    expect(cps.filter((_, i) => got[i] !== 1)).toEqual([]);
  });

  test("draws the base allowlist in one cell, except exactly the listed code points", async () => {
    const cps = codePoints(WIDTHS.base_one_cell);
    const got = await widthsOf(cps);
    const notOne = cps.filter((_, i) => got[i] !== 1);
    expect(notOne).toEqual(codePoints(WIDTHS.base_not_one_cell));
  });

  test("shows each recorded case exactly as captured", async () => {
    const got: Capture[] = [];
    for (const c of CASES) got.push(await capture(c));
    if (RECORD) writeFileSync(CAPTURES_PATH, JSON.stringify({ terminal: "xterm.js", version: XTERM_VERSION, cases: got }, null, 1) + "\n");
    const recorded = JSON.parse(readFileSync(CAPTURES_PATH, "utf8")) as { version: string; cases: Capture[] };
    expect(recorded.version).toBe(XTERM_VERSION);
    expect(got).toEqual(recorded.cases);
  });
});

describe("the peer's screen pane draws the same widths", () => {
  test("a character is two cells exactly when the two-cell ranges hold it", () => {
    for (const cp of codePoints(WIDTHS.two_cell)) expect(isTwoCell(String.fromCodePoint(cp))).toBe(true);
    const near = WIDTHS.two_cell.flatMap(([lo, hi]) => [lo - 1, hi + 1]).filter((cp) => !inRanges(cp, WIDTHS.two_cell));
    const others = [...near, 0x20, 0x41, 0xe9, 0x2500, 0x2588, 0x2705, 0x23fa, 0x1f50d, 0x1f600, 0x2329, 0x1100, 0x20000];
    for (const cp of others) expect(isTwoCell(String.fromCodePoint(cp))).toBe(false);
  });
});
