/** Every date, time, number, duration, size, list and sort order the UI shows (#2614), in the UI
 *  language: one module, `Intl` underneath, no pinned `en-US`/`en-GB` and no hand-made plurals
 *  (the literal ratchet in `format.ratchet.test.ts` keeps them out of the rest of `src/`).
 *
 *  - The **formatting locale** is the UI language, with the browser's region when the browser
 *    speaks the same language (`de` + `de-AT` → `de-AT`, so a date reads as in Vienna), else the
 *    language itself.
 *  - Formatters are memoised per locale and option set: a list of 500 rows builds one formatter,
 *    not 500.
 *  - A value that isn't a finite number formats as "—", the app's existing placeholder.
 *  - Durations are composed from `Intl.NumberFormat` units joined by `Intl.ListFormat`, the same
 *    way everywhere (`Intl.DurationFormat` is missing in Node 22 and older browsers, and two code
 *    paths would print two different strings). */
// Lingui's one instance, straight from the package (the runtime activates this same instance), so
// the public viewers can format too without reaching the operator's runtime (`publicI18n.test.ts`),
// and e2e specs can import a module that formats (`lib/federation.ts`) outside Vite: no JSON here.
import { i18n } from "@lingui/core";

/** The source language (`languages.ts`' `SOURCE_LANGUAGE`, not imported: see above). */
const ENGLISH = "en";

export const NOT_A_VALUE = "—";

function browserTags(): readonly string[] {
  try {
    return navigator.languages ?? [];
  } catch {
    return [];
  }
}

/** The active UI language (English before any is active). */
const uiLanguage = (): string => i18n.locale || ENGLISH;

/** The UI language, regionalised by the browser when it speaks the same language. */
export function formattingLocale(lang: string = uiLanguage(), tags: readonly string[] = browserTags()): string {
  const base = lang.toLowerCase().split("-")[0];
  if (lang.includes("-")) return lang; // a shipped regional language (pt-BR) keeps its region
  const same = tags.find((t) => t.toLowerCase().split("-")[0] === base && t.includes("-"));
  return same ?? lang;
}

/** The locale for a site that always formatted in one English region (#2614 L2): a site that
 *  pinned `en-GB` (`25 Dec`, `14:05`) or `en-US` (`Dec 25`, `1,234`) keeps exactly that while
 *  the UI is English, so no English reader sees a change; every other language gets the
 *  {@link formattingLocale}. New code doesn't need this: it formats in the formatting locale. */
export function siteLocale(english: "GB" | "US", lang: string = uiLanguage()): string {
  return lang.toLowerCase().split("-")[0] === ENGLISH ? `en-${english}` : formattingLocale(lang);
}

const cache = new Map<string, unknown>();
function memo<T>(kind: string, locale: string, opts: object | undefined, make: () => T): T {
  const key = `${kind}|${locale}|${opts ? JSON.stringify(opts) : ""}`;
  let f = cache.get(key) as T | undefined;
  if (f === undefined) {
    f = make();
    cache.set(key, f);
  }
  return f;
}

/** Test seam: how many formatters have been built (memoisation is a budget, so it is tested). */
export function formatterCount(): number {
  return cache.size;
}

type When = Date | number;
const toDate = (d: When) => (d instanceof Date ? d : new Date(d));
const finite = (d: When) => Number.isFinite(toDate(d).getTime());

const dtf = (locale: string, opts: Intl.DateTimeFormatOptions) =>
  memo("dt", locale, opts, () => new Intl.DateTimeFormat(locale, opts));

export function formatDate(
  d: When,
  opts: Intl.DateTimeFormatOptions = { dateStyle: "medium" },
  locale = formattingLocale(),
): string {
  return finite(d) ? dtf(locale, opts).format(toDate(d)) : NOT_A_VALUE;
}

export function formatTime(
  d: When,
  opts: Intl.DateTimeFormatOptions = { timeStyle: "short" },
  locale = formattingLocale(),
): string {
  return finite(d) ? dtf(locale, opts).format(toDate(d)) : NOT_A_VALUE;
}

export function formatDateTime(
  d: When,
  opts: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" },
  locale = formattingLocale(),
): string {
  return finite(d) ? dtf(locale, opts).format(toDate(d)) : NOT_A_VALUE;
}

const RELATIVE_STEPS: [Intl.RelativeTimeFormatUnit, number, number][] = [
  // unit, its length in seconds, use it below this many seconds
  ["second", 1, 45],
  ["minute", 60, 45 * 60],
  ["hour", 3600, 22 * 3600],
  ["day", 86400, 26 * 86400],
  ["month", 30 * 86400, 320 * 86400],
  ["year", 365 * 86400, Infinity],
];

/** "5 minutes ago", "in 2 days", "now" (`numeric: "auto"`). `when` and `now` are ms or Dates. */
export function formatRelative(
  when: When,
  now: When = Date.now(),
  locale = formattingLocale(),
  style: Intl.RelativeTimeFormatStyle = "long",
): string {
  if (!finite(when) || !finite(now)) return NOT_A_VALUE;
  const diff = (toDate(when).getTime() - toDate(now).getTime()) / 1000;
  const abs = Math.abs(diff);
  const rtf = memo("rt", locale, { style }, () => new Intl.RelativeTimeFormat(locale, { numeric: "auto", style }));
  if (abs < 45) return rtf.format(0, "second");
  const [unit, len] = RELATIVE_STEPS.find(([, , below]) => abs < below)!;
  return rtf.format(Math.round(diff / len), unit);
}

/** A duration in seconds the way the app has always shown one, in the UI language: days and
 *  hours, hours and minutes, minutes, or seconds ("2d 3h", "2h 0m", "5m", "40s" in English;
 *  "2 Std., 5 Min." in German at `short`). */
export function formatDuration(
  seconds: number,
  display: "narrow" | "short" | "long" = "narrow",
  locale = formattingLocale(),
): string {
  if (!Number.isFinite(seconds) || seconds < 0) return NOT_A_VALUE;
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts: [string, number][] =
    d > 0 ? [["day", d], ["hour", h]] : h > 0 ? [["hour", h], ["minute", m]] : m > 0 ? [["minute", m]] : [["second", s]];
  const words = parts.map(([unit, n]) =>
    memo("du", locale, { unit, display }, () =>
      new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: display }),
    ).format(n),
  );
  return memo("dl", locale, { display }, () =>
    new Intl.ListFormat(locale, { type: "unit", style: display }),
  ).format(words);
}

export function formatNumber(n: number, opts?: Intl.NumberFormatOptions, locale = formattingLocale()): string {
  if (!Number.isFinite(n)) return NOT_A_VALUE;
  return memo("n", locale, opts, () => new Intl.NumberFormat(locale, opts)).format(n);
}

const BYTE_UNITS: [string, number][] = [
  ["gigabyte", 1024 ** 3],
  ["megabyte", 1024 ** 2],
  ["kilobyte", 1024],
  ["byte", 1],
];

/** A byte count in binary steps under the familiar names ("1.5 GB", "1,5 GB"), one decimal below
 *  10 and none above, as `humanBytes` does today. */
export function formatBytes(n: number, locale = formattingLocale(), smallest: "byte" | "megabyte" = "byte"): string {
  if (!Number.isFinite(n) || n < 0) return NOT_A_VALUE;
  const floor = BYTE_UNITS.findIndex(([u]) => u === smallest);
  const i = BYTE_UNITS.findIndex(([, size], idx) => n >= size || idx === BYTE_UNITS.length - 1);
  const [unit, size] = BYTE_UNITS[smallest === "byte" ? i : Math.min(i, floor)];
  const v = n / size;
  return formatNumber(v, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: v >= 10 || unit === "byte" ? 0 : 1 }, locale);
}

export function formatList(
  items: readonly string[],
  type: Intl.ListFormatType = "conjunction",
  locale = formattingLocale(),
): string {
  return memo("l", locale, { type }, () => new Intl.ListFormat(locale, { type })).format(items);
}

/** Sort order for names in the UI language ("Ä" next to "A" in German, digits numerically). */
export function compare(a: string, b: string, locale = formattingLocale()): number {
  return memo("c", locale, undefined, () => new Intl.Collator(locale, { numeric: true, sensitivity: "base" })).compare(a, b);
}
