/** The server writes a brand's accent sheet in Python (`brand_accent.py`, #2551 W1) with the same
 *  maths this app uses for an operator's accent. Two copies of a formula drift, so this pins them
 *  together: the table below is what accent.ts derives for a spread of accents, committed at
 *  `tests/fixtures/accent_parity.json`, and `tests/test_brand_accent.py` holds the Python port to
 *  the same file. Fix a failure here by correcting the drift; after a deliberate change to the
 *  maths, regenerate with `ACCENT_PARITY_WRITE=1 npx vitest run src/theme/accentParity.test.ts`. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

import { ACCENT_PRESETS, accentTextFor, DEFAULT_ACCENT, hudLineFor, onAccentFor } from "./accent";

const FILE = join(__dirname, "../../../tests/fixtures/accent_parity.json");

// Every preset, the stock amber, and accents chosen to exercise each branch: near-white and
// near-black, mid-greys around the ink crossover, and saturated hues that need mixing on one mode.
const ACCENTS = [
  DEFAULT_ACCENT,
  ...ACCENT_PRESETS.map((p) => p.hex),
  "#ffffff",
  "#000000",
  "#777777",
  "#7a7a7a",
  "#808080",
  "#2ec4b6",
  "#0f8b80",
  "#1e40af",
  "#e11d48",
  "#facc15",
  "#00ff00",
  "#3b0764",
];

function table() {
  const rows: Record<string, Record<string, string>> = {};
  for (const a of [...new Set(ACCENTS.map((x) => x.toLowerCase()))].sort()) {
    rows[a] = {
      on_accent: onAccentFor(a),
      accent_text_dark: accentTextFor(a, "dark"),
      accent_text_light: accentTextFor(a, "light"),
      hud_dark: hudLineFor(a, "dark"),
      hud_light: hudLineFor(a, "light"),
    };
  }
  return rows;
}

test("the committed parity table is what accent.ts derives", () => {
  const now = JSON.stringify(table(), null, 1) + "\n";
  if (process.env.ACCENT_PARITY_WRITE === "1") writeFileSync(FILE, now);
  expect(readFileSync(FILE, "utf8")).toBe(now);
});
