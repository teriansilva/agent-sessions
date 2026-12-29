/** The day and clock words the server says a card's time in (#2614 L2) are the browser's Intl, so
 *  a card reads like the same date in the UI. The committed file is the truth: it records the ICU
 *  it was written with, and is compared with this runtime's Intl only on that ICU (another ICU may
 *  word a day differently). A failure there means the generator or the file changed: regenerate
 *  with `node scripts/date-patterns.mjs` (then `node scripts/emit-locales.mjs`) and check
 *  `agent_sessions.i18n.format_day` / `format_clock` with tests/test_i18n.py. */
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
// @ts-expect-error — a plain .mjs build script, no type declarations.
import { OUT, render } from "../../../scripts/date-patterns.mjs";
// @ts-expect-error — a plain .mjs build script, no type declarations.
import { LANGS } from "../../../scripts/plural-vector.mjs";

type Words = {
  locale: string;
  day: string;
  weekdays: string[];
  months: string[];
  clock: string;
  hour12: boolean;
  hour2: boolean;
  dayPeriods: string[];
};
type Dates = {
  icu: string;
  languages: Record<string, Words>;
  cases: Record<string, { days: [string, string][]; clocks: [string, string][] }>;
};

const committed = JSON.parse(readFileSync(OUT, "utf8")) as Dates;
const running = process.versions.icu ?? "";
const sameIcu = committed.icu === running;

test("the committed date patterns hold every language, its words and Intl's cases", () => {
  expect(committed.icu).toMatch(/^\d+\.\d+/);
  expect(Object.keys(committed.languages).sort()).toEqual([...(LANGS as string[])].sort());
  for (const [lang, w] of Object.entries(committed.languages)) {
    for (const part of ["{weekday}", "{day}", "{month}", "{year}"]) expect(w.day, lang).toContain(part);
    for (const part of ["{hour}", "{minute}"]) expect(w.clock, lang).toContain(part);
    expect(w.weekdays, lang).toHaveLength(7);
    expect(w.months, lang).toHaveLength(12);
    expect(typeof w.hour12 === "boolean" && typeof w.hour2 === "boolean", lang).toBe(true);
    expect(w.dayPeriods, lang).toHaveLength(w.hour12 ? 2 : 0);
    expect(committed.cases[lang].days.length, lang).toBeGreaterThan(0);
    expect(committed.cases[lang].clocks.length, lang).toBeGreaterThan(0);
  }
});

if (!sameIcu) {
  console.info(
    `datePatterns: the committed file was written on ICU ${committed.icu}, this runtime has ICU ${running}: not compared with Intl`,
  );
}

test.skipIf(!sameIcu)(`the committed date patterns are Intl's on ICU ${committed.icu}`, () => {
  expect(readFileSync(OUT, "utf8")).toBe((render as () => string)());
});
