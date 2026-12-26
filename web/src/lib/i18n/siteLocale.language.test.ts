/** Dates, times, numbers and relative times follow the UI's language (#2614 L2): a site that always
 *  formatted in `en-GB` / `en-US` reads exactly as before in English, and German gets German
 *  formatting and German words. Dates are local (`new Date(y, m, d, …)`), as the sites format
 *  them in the browser's zone. */
import { afterEach, describe, expect, test } from "vitest";
import { ago as boardAgo, filesLabel } from "../../components/artifacts/artifactModel";
import { dayLabel, seenLabel } from "../../components/artifacts/remoteRepoModel";
import { minutesLeft } from "../../homefree/relayStatus";
import { onceWords } from "../automations";
import { shortDate, shortTime } from "../federation";
import { ago, createdLabel, formatWhen, timeLeft } from "../shareFormat";
import { formattingLocale, siteLocale } from "./format";
import { activateLanguage, i18n, resetI18nForTests } from "./runtime";

afterEach(() => resetI18nForTests());

const t = (id: string, values?: Record<string, unknown>) => i18n._(id, values);
const s = (d: Date) => d.getTime() / 1000;
const AT = new Date(2026, 11, 24, 9, 14);
const NOW = s(AT);

describe("siteLocale", () => {
  test("keeps the pinned English region while the UI is English, else the formatting locale", () => {
    expect(siteLocale("GB", "en")).toBe("en-GB");
    expect(siteLocale("US", "en")).toBe("en-US");
    expect(siteLocale("GB", "en-XA")).toBe("en-GB"); // the pseudo-locale is English
    expect(siteLocale("US", "de")).toBe(formattingLocale("de"));
    expect(siteLocale("GB", "pt-BR")).toBe("pt-BR");
  });

  test("reads the active UI language", async () => {
    expect(siteLocale("GB")).toBe("en-GB");
    await activateLanguage("de");
    expect(siteLocale("GB")).toBe(formattingLocale("de"));
  });
});

test("English reads exactly as before", () => {
  expect(formatWhen(NOW)).toBe("24 Dec 2026, 09:14");
  expect(createdLabel(NOW)).toBe("Created 24 Dec");
  expect(ago(NOW - 2 * 3600, NOW)).toBe("2 h ago");
  expect(ago(NOW - 3 * 86400, NOW)).toBe("3 d ago");
  expect(timeLeft(NOW + 23 * 3600, NOW)).toBe("23 H");
  expect(boardAgo(NOW - 720, NOW)).toBe("12 min ago");
  expect(boardAgo(NOW - 3 * 86400, NOW)).toBe("3 days ago");
  expect(filesLabel(1234)).toBe("1,234 files");
  expect(dayLabel(NOW, NOW)).toBe("Dec 24");
  expect(seenLabel(NOW, NOW)).toBe("09:14");
  expect(shortDate(NOW)).toBe("24 Dec");
  expect(shortTime(NOW)).toBe("09:14");
  expect(onceWords("2026-10-01T09:00")).toBe("Thu 01 Oct 2026 09:00");
  expect(minutesLeft("3:57:50")).toBe("3 h 57 min left");
  expect(t("overview.windows.capNotice", { count: 1, n: 1 })).toBe(
    "1 window is the limit — close one, or raise the limit in the toolbar.",
  );
  expect(t("overview.windows.capNotice", { count: 6, n: 6 })).toBe(
    "6 windows is the limit — close one, or raise the limit in the toolbar.",
  );
});

test("German gets German formatting and words", async () => {
  await activateLanguage("de");
  expect(formatWhen(NOW)).toBe("24. Dez. 2026, 09:14");
  expect(createdLabel(NOW)).toBe("Erstellt 24. Dez.");
  expect(ago(NOW - 30, NOW)).toBe("gerade eben");
  expect(ago(NOW - 2 * 3600, NOW)).toBe("vor 2 Std.");
  expect(ago(NOW - 90_000, NOW)).toBe("gestern");
  expect(timeLeft(NOW + 23 * 3600, NOW)).toBe("23 STD.");
  expect(boardAgo(NOW - 720, NOW)).toBe("vor 12 Min.");
  expect(boardAgo(NOW - 3 * 86400, NOW)).toBe("vor 3 Tagen");
  expect(filesLabel(1234)).toBe("1.234 Dateien");
  expect(dayLabel(NOW, NOW)).toBe("24. Dez.");
  expect(shortDate(NOW)).toBe("24. Dez.");
  expect(onceWords("2026-10-01T09:00")).toBe("Do 01 Okt 2026 09:00");
  const words = {
    underMinute: () => t("shell.relay.left.underMinute"),
    hoursMinutes: (h: number, m: number) => t("shell.relay.left.hoursMinutes", { h, m }),
    minutes: (m: number) => t("shell.relay.left.minutes", { m }),
  };
  expect(minutesLeft("3:57:50", words)).toBe("noch 3 Std. 57 Min.");
  expect(minutesLeft("00:42", words)).toBe("noch unter einer Minute");
  expect(t("overview.windows.capNotice", { count: 6, n: 6 })).toBe(
    "6 Fenster sind das Limit – schließ eins oder erhöhe das Limit in der Werkzeugleiste.",
  );
});
