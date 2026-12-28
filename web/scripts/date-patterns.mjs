#!/usr/bin/env node
// The server's dates (#2614 L2): the CLDR words and orders the browser's Intl uses for a day
// ("Thu, 24 Dec 2026") and a clock ("15:00") in every language the plan ships, so a card the
// server writes reads like the same date in the UI (`lib/i18n/format.ts`). Committed as
// src/locales/dates.json (and copied into the Python package by `emit-locales.mjs`);
// `src/lib/i18n/datePatterns.test.ts` regenerates it and fails on drift (a Node/ICU upgrade), and
// `tests/test_i18n.py` holds `agent_sessions.i18n.format_day` / `format_clock` to its `cases`,
// which are Intl's own output. The file records the ICU it was written with (`icu`): the test
// compares it with Intl only on that ICU (another one may word a day differently: ICU 78.2 says
// "PM" where 78.3 says Korean "오후"), so the committed file is the truth and regenerating it is
// a deliberate step. Regenerate: `node scripts/date-patterns.mjs`, with the Node web-ci runs.
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LANGS } from "./plural-vector.mjs";

export const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "src/locales/dates.json");
/** The locale each language's server dates use: English keeps the British order the app's
 *  English cards have always had (`format.ts`' `siteLocale("GB")`); the rest are the language. */
export const LOCALE = Object.fromEntries(LANGS.map((l) => [l, l === "en" ? "en-GB" : l]));
/** A day: weekday, day, month, year, all short (`formatDate(d, DAY)` in the UI). */
export const DAY = { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" };
/** A clock: the UI's `formatTime` default. */
export const CLOCK = { timeStyle: "short", timeZone: "UTC" };

const utc = (y, m, d, h = 0, min = 0) => new Date(Date.UTC(y, m - 1, d, h, min));
// 2026-01-05 is a Monday: seven days give every weekday, the first of each month every month.
const WEEK = Array.from({ length: 7 }, (_, i) => utc(2026, 1, 5 + i));
const MONTHS = Array.from({ length: 12 }, (_, i) => utc(2026, i + 1, 1));

const part = (fmt, d, type) => fmt.formatToParts(d).find((p) => p.type === type)?.value ?? "";

/** An order as a template: each part `{type}`, literals as written (braces never occur). */
function template(fmt, d) {
  return fmt
    .formatToParts(d)
    .map((p) => (p.type === "literal" ? p.value : `{${p.type}}`))
    .join("");
}

function language(lang) {
  const locale = LOCALE[lang];
  const day = new Intl.DateTimeFormat(locale, DAY);
  const clock = new Intl.DateTimeFormat(locale, CLOCK);
  const h12 = clock.resolvedOptions().hourCycle?.startsWith("h1") ?? false;
  return {
    locale,
    day: template(day, utc(2026, 12, 24)),
    weekdays: WEEK.map((d) => part(day, d, "weekday")),
    months: MONTHS.map((d) => part(day, d, "month")),
    clock: template(clock, utc(2026, 12, 24, 15, 5)),
    hour12: h12,
    hour2: part(clock, utc(2026, 12, 24, 3, 5), "hour").length === 2,
    dayPeriods: h12 ? [part(clock, utc(2026, 12, 24, 3, 5), "dayPeriod"), part(clock, utc(2026, 12, 24, 15, 5), "dayPeriod")] : [],
  };
}

/** Intl's own output, the cases the server is held to. */
const CASE_DAYS = [utc(2026, 12, 24), utc(2027, 1, 1), utc(2026, 5, 3), utc(2024, 2, 29), ...WEEK, ...MONTHS];
const CASE_CLOCKS = [[0, 0], [0, 5], [9, 30], [12, 0], [12, 45], [15, 5], [23, 59]];

export function patterns() {
  return {
    icu: process.versions.icu,
    languages: Object.fromEntries(LANGS.map((l) => [l, language(l)])),
    cases: Object.fromEntries(
      LANGS.map((l) => {
        const day = new Intl.DateTimeFormat(LOCALE[l], DAY);
        const clock = new Intl.DateTimeFormat(LOCALE[l], CLOCK);
        return [
          l,
          {
            days: CASE_DAYS.map((d) => [d.toISOString().slice(0, 10), day.format(d)]),
            clocks: CASE_CLOCKS.map(([h, m]) => [
              `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`,
              clock.format(utc(2026, 12, 24, h, m)),
            ]),
          },
        ];
      }),
    ),
  };
}

export const render = () => JSON.stringify(patterns(), null, 1) + "\n";

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(OUT, render());
