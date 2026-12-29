/** `lib/i18n/format.ts` per language (#2614). Dates use UTC so the run's timezone can't move them. */
import { describe, expect, test } from "vitest";
import {
  compare,
  formatBytes,
  formatDate,
  formatDateTime,
  formatDuration,
  formatList,
  formatNumber,
  formatRelative,
  formatTime,
  formattingLocale,
  formatterCount,
  NOT_A_VALUE,
} from "./format";

const AT = Date.UTC(2026, 11, 16, 14, 5);
const UTC = { timeZone: "UTC" } as const;

describe("the formatting locale", () => {
  test("is the UI language, regionalised by a browser that speaks it", () => {
    expect(formattingLocale("en", ["en-GB", "de"])).toBe("en-GB");
    expect(formattingLocale("de", ["en-US", "de-AT"])).toBe("de-AT");
    expect(formattingLocale("de", ["en-US"])).toBe("de");
    expect(formattingLocale("de", ["de"])).toBe("de");
    expect(formattingLocale("pt-BR", ["pt-PT"])).toBe("pt-BR");
  });
});

describe.each([
  ["en", "Dec 16, 2026", "2:05 PM", "5 minutes ago", "2h 5m", "1.5 GB", "a, b, and c", "1,234.5"],
  ["en-GB", "16 Dec 2026", "14:05", "5 minutes ago", "2h 5m", "1.5 GB", "a, b and c", "1,234.5"],
  ["de", "16.12.2026", "14:05", "vor 5 Minuten", "2h, 5 Min.", "1,5\u00a0GB", "a, b und c", "1.234,5"],
  ["pl", "16 gru 2026", "14:05", "5 minut temu", "2 h i 5 min", "1,5 GB", "a, b i c", "1234,5"],
  ["ja", "2026/12/16", "14:05", "5 分前", "2h5m", "1.5 GB", "a、b、c", "1,234.5"],
])("%s", (loc, date, time, rel, dur, bytes, list, num) => {
  test("dates and times", () => {
    expect(formatDate(AT, { dateStyle: "medium", ...UTC }, loc)).toBe(date);
    expect(formatTime(AT, { timeStyle: "short", ...UTC }, loc)).toBe(time);
    expect(formatDateTime(AT, { dateStyle: "medium", timeStyle: "short", ...UTC }, loc)).toContain(time);
  });
  test("relative time, duration, bytes, lists, numbers", () => {
    expect(formatRelative(AT - 5 * 60_000, AT, loc)).toBe(rel);
    expect(formatDuration(2 * 3600 + 5 * 60, "narrow", loc)).toBe(dur);
    expect(formatBytes(1.5 * 1024 ** 3, loc)).toBe(bytes);
    expect(formatList(["a", "b", "c"], "conjunction", loc)).toBe(list);
    expect(formatNumber(1234.5, undefined, loc)).toBe(num);
  });
});

describe("English keeps today's shapes", () => {
  test("durations read as humanDuration does", () => {
    expect(formatDuration(2 * 86400 + 3 * 3600, "narrow", "en")).toBe("2d 3h");
    expect(formatDuration(3600, "narrow", "en")).toBe("1h 0m");
    expect(formatDuration(125, "narrow", "en")).toBe("2m");
    expect(formatDuration(40, "narrow", "en")).toBe("40s");
  });
  test("sizes read as humanBytes does, with smaller units below a megabyte", () => {
    expect(formatBytes(12 * 1024 ** 3, "en")).toBe("12 GB");
    expect(formatBytes(512 * 1024 ** 2, "en")).toBe("512 MB");
    expect(formatBytes(2.5 * 1024 ** 2, "en")).toBe("2.5 MB");
    expect(formatBytes(1536, "en")).toBe("1.5 kB");
    expect(formatBytes(1536, "en", "megabyte")).toBe("0 MB");
    expect(formatBytes(12, "en")).toBe("12 byte");
  });
  test("relative time says now, then the nearest unit, in both directions", () => {
    expect(formatRelative(AT - 10_000, AT, "en")).toBe("now");
    expect(formatRelative(AT - 3 * 3600_000, AT, "en")).toBe("3 hours ago");
    expect(formatRelative(AT - 86400_000, AT, "en")).toBe("yesterday");
    expect(formatRelative(AT + 2 * 86400_000, AT, "en")).toBe("in 2 days");
    expect(formatRelative(AT - 400 * 86400_000, AT, "en")).toBe("last year");
  });
});

test("what isn't a value is the placeholder, never NaN or Invalid Date", () => {
  for (const out of [
    formatDate(Number.NaN),
    formatTime(new Date("nope")),
    formatRelative(Number.NaN),
    formatDuration(-1),
    formatDuration(Number.POSITIVE_INFINITY),
    formatBytes(-1),
    formatNumber(Number.NaN),
  ]) {
    expect(out).toBe(NOT_A_VALUE);
  }
});

test("sorting follows the language", () => {
  // Ä sorts with A (a code-point sort puts it after z), and numbers sort as numbers
  expect(["z", "b", "Ä", "10", "9"].sort((x, y) => compare(x, y, "de"))).toEqual(["9", "10", "Ä", "b", "z"]);
});

test("formatters are built once per locale and options, not per call", () => {
  formatNumber(1, undefined, "fr");
  const before = formatterCount();
  for (let i = 0; i < 500; i++) formatNumber(i, undefined, "fr");
  expect(formatterCount()).toBe(before);
});
