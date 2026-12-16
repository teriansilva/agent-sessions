import { existsSync, readFileSync, statSync } from "node:fs";

import { describe, expect, test, vi } from "vitest";

import { brandRosterRaw, STOCK_HQ_ROSTER as STOCK } from "../../test/hqRoster";
import {
  DEFAULT_HQ_CHOICE,
  coerceHqChoice,
  contactForDay as pick,
  idForDay,
  msToUtcMidnight,
  parseRoster,
  resolveHqContact,
  utcDayNumber,
  type HqRoster,
} from "./contacts";

/** A UTC instant: Random's day is the UTC day (the day contract shared with the server). */
const day = (y: number, m: number, d: number, h = 12) => new Date(Date.UTC(y, m - 1, d, h));
/** Random over the stock roster (the Generals). */
const contactForDay = (now: Date) => pick(now, STOCK)!;
const CONTACTS = STOCK.contacts;

describe("the roster is the server's (#2634)", () => {
  test("the stock roster is the 13 Generals, in Random's fixed permutation", () => {
    expect(CONTACTS).toHaveLength(13);
    expect([...STOCK.cycle].sort()).toEqual(CONTACTS.map((c) => c.id).sort());
    expect(CONTACTS.every((c) => c.builtin && c.role)).toBe(true);
  });

  test("an answer that is not a roster is refused, so a caller keeps what it had", () => {
    for (const v of [null, {}, { contacts: [] }, { contacts: [{}], cycle: [] }, "x", { detail: "nope" }]) {
      expect(parseRoster(v)).toBeNull();
    }
  });

  // THE SHARED VECTOR: `RANDOM_VECTOR` in tests/test_hq_contacts_brand.py pins the same picks on
  // the server, so a line HQ signs is the contact this page shows that day.
  test.each([
    [0, "c-a"],
    [1, "c-b"],
    [2, "c-c"],
    [3, "c-a"],
    [20437, "c-b"],
  ])("Random over a brand's roster walks its saved order: day %i is %s", (n, id) => {
    expect(idForDay(n, ["c-a", "c-b", "c-c"])).toBe(id);
  });

  test("an empty roster has nobody to pick: HQ is Off", () => {
    const empty = parseRoster(brandRosterRaw([], { generals: false }))!;
    expect(pick(day(2026, 10, 20), empty)).toBeNull();
    expect(resolveHqContact("random", day(2026, 10, 20), empty)).toBeNull();
  });

  test("a brand contact's media are its own absolute URLs; a missing portrait is null", () => {
    const r = parseRoster(
      brandRosterRaw([
        { id: "c-mia", name: "Mia Keller", role: "Ops", poster: "/brand/abc/hq/c-mia/portrait.webp" },
        { id: "c-sam", name: "Sam" },
      ]),
    )!;
    const mia = r.contacts.find((c) => c.id === "c-mia")!;
    expect(mia).toMatchObject({ builtin: false, role: "Ops", poster: "/brand/abc/hq/c-mia/portrait.webp" });
    expect(r.contacts.find((c) => c.id === "c-sam")!.poster).toBeNull();
  });
});

describe("Random: a 13-day cycle (#1525)", () => {
  test("the same contact all day, UTC midnight to UTC midnight", () => {
    const morning = contactForDay(day(2026, 10, 20, 0));
    expect(contactForDay(day(2026, 10, 20, 12))).toBe(morning);
    expect(contactForDay(new Date(Date.UTC(2026, 9, 20, 23, 59, 59)))).toBe(morning);
  });

  test("a different contact on every pair of consecutive days, cycle boundary included", () => {
    for (let i = 0; i < 400; i++) {
      const a = contactForDay(day(2026, 1, 1 + i));
      const b = contactForDay(day(2026, 1, 2 + i));
      expect(b.id, `day ${i} → ${i + 1}`).not.toBe(a.id);
    }
  });

  test("every contact exactly once in any 13 consecutive days", () => {
    for (let start = 0; start < 60; start++) {
      const ids = Array.from({ length: 13 }, (_, i) => contactForDay(day(2026, 3, 1 + start + i)).id);
      expect(new Set(ids).size).toBe(13);
    }
  });

  test("the day number counts UTC days", () => {
    expect(utcDayNumber(day(1970, 1, 1, 0))).toBe(0);
    expect(utcDayNumber(day(1970, 1, 2, 23))).toBe(1);
  });

  test("the next switch is at UTC midnight", () => {
    expect(msToUtcMidnight(new Date(Date.UTC(2026, 9, 20, 23, 59, 0)))).toBe(60_000);
  });

  // The cross-timezone boundary (#1837, Hermes 7619 finding 5). The SAME instants and ids are pinned
  // for the server in tests/test_hq_dispatch.py, so a line HQ signs is the page's contact that day.
  test.each([
    // 23:30 UTC on 1 Nov is already 2 Nov in Auckland.
    ["Pacific/Auckland", Date.UTC(2026, 10, 1, 23, 30), "russia-woman"],
    // 03:00 UTC on 2 Nov is still 1 Nov in Los Angeles.
    ["America/Los_Angeles", Date.UTC(2026, 10, 2, 3, 0), "europe-man"],
  ])("where the local date and the UTC date differ (%s), the UTC day decides", (tz, ms, id) => {
    const before = process.env.TZ;
    process.env.TZ = tz;
    try {
      const now = new Date(ms);
      expect(now.getDate()).not.toBe(now.getUTCDate()); // the boundary is really exercised
      expect(contactForDay(now).id).toBe(id);
    } finally {
      process.env.TZ = before;
    }
  });
});

describe("the stored choice", () => {
  test("an unknown id, or garbage, reads as the default in the stock edition", () => {
    for (const v of ["general-nobody", "", 42, null, undefined, { id: "us-man" }]) {
      expect(coerceHqChoice(v, STOCK)).toBe(DEFAULT_HQ_CHOICE);
    }
    expect(DEFAULT_HQ_CHOICE).toBe("random");
  });

  test("a known id, random and off are kept", () => {
    expect(coerceHqChoice("romania-woman", STOCK)).toBe("romania-woman");
    expect(coerceHqChoice("random", STOCK)).toBe("random");
    expect(coerceHqChoice("off", STOCK)).toBe("off");
  });

  test("white-label: a contact that left the roster reads as Off, never as another", () => {
    const own: HqRoster = parseRoster(brandRosterRaw([{ id: "c-sam", name: "Sam" }], { generals: false }))!;
    expect(coerceHqChoice("c-mia", own, "whitelabel")).toBe("off");
    expect(coerceHqChoice("asia-woman", own, "whitelabel")).toBe("off"); // the Generals are off
    expect(coerceHqChoice("c-sam", own, "whitelabel")).toBe("c-sam");
    expect(coerceHqChoice(undefined, own, "whitelabel")).toBe(DEFAULT_HQ_CHOICE);
  });

  test("off shows no one; a contact shows itself whatever the day", () => {
    expect(resolveHqContact("off", day(2026, 10, 20), STOCK)).toBeNull();
    expect(resolveHqContact("us-man", day(2026, 10, 20), STOCK)?.name).toBe("General Jack Harlan");
    expect(resolveHqContact("random", day(2026, 10, 20), STOCK)).toBe(contactForDay(day(2026, 10, 20)));
  });

  test("the outlaw has her name, and her region reads Romania", () => {
    const lupu = CONTACTS.find((c) => c.id === "romania-woman")!;
    expect(lupu.name).toBe("General Ileana Lupu");
    expect(lupu.role).toBe("Romania");
  });
});

describe("the assets", () => {
  test("every contact has its loop pair and poster, within budget", () => {
    for (const c of CONTACTS) {
      for (const url of [c.webm, c.mp4, c.poster]) {
        const file = `public${url}`;
        expect(existsSync(file), file).toBe(true);
        expect(statSync(file).size, file).toBeLessThanOrEqual(400 * 1024);
      }
    }
  });

  test("the URLs sit under the build's base: the relay serves the SPA from /connect/", async () => {
    vi.stubEnv("BASE_URL", "/connect/");
    vi.resetModules();
    try {
      const { parseRoster: under } = await import("./contacts");
      for (const c of under(brandRosterRaw([]))!.contacts) {
        expect(c.poster).toBe(`/connect/hq/${c.id}.jpg`);
        expect(c.webm).toBe(`/connect/hq/${c.id}.webm`);
        expect(c.mp4).toBe(`/connect/hq/${c.id}.mp4`);
      }
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  test("the loops are never precached: only the chosen contact's loads, on first open", () => {
    const cfg = readFileSync("vite.config.ts", "utf8");
    const m = /globPatterns:\s*\[([^\]]*)\]/.exec(cfg);
    expect(m).not.toBeNull();
    for (const ext of ["webm", "mp4", "jpg"]) expect(m![1]).not.toMatch(new RegExp(`\\b${ext}\\b`));
  });
});
