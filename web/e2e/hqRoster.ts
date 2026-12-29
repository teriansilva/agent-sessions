/** HQ's roster for E2E mocks (#2634 W3): the SAME stock roster the unit tests render with —
 *  generated from the server and pinned by `tests/test_web_hq_roster_fixture.py` — since the SPA
 *  keeps no list of contacts of its own (`GET /api/hq/contacts` is the one roster).
 *
 *  The suite's default storage state carries it as the roster a RETURNING browser holds for the
 *  stock brand (`hqRoster.ts`'s cache), so a spec that never mocks the roster still shows the
 *  Generals the way an operator's browser does. A spec about another roster serves its own. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

export type RawContact = {
  id: string;
  name: string;
  role: string;
  builtin: boolean;
  media: { poster: string | null; webm: string | null; mp4: string | null };
  voice_group: string;
  call_style: string;
  call_speed: number;
};
export type RawRoster = {
  contacts: RawContact[];
  cycle: string[];
  generals: boolean;
  editable: boolean;
  chosen_removed: boolean;
  /** The brand the roster was read from; the page files the answer under it (#2660). */
  brand_hash?: string;
};

/** The fixture names the hash of the brand the server generated it under. These specs mock
 *  `/api/config` without a brand, so the page wants the SPA's stock default hash (`""`), and a
 *  roster naming another brand would be filed away, never shown. The mock answers as the server
 *  does: for the brand its config names. */
export const HQ_ROSTER: RawRoster = {
  ...(JSON.parse(
    readFileSync(fileURLToPath(new URL("../src/test/hqRoster.fixture.json", import.meta.url)), "utf8"),
  ) as RawRoster),
  brand_hash: "",
};

/** `web/src/components/hq/hqRoster.ts`'s `HQ_ROSTER_CACHE_KEY` (that module pulls in the app's
 *  API client, so it isn't imported here). */
export const HQ_ROSTER_CACHE_KEY = "battlelab.hqRoster.v1";

/** The cached roster a returning browser holds for brand `hash` (the stock brand: ""). */
export function hqRosterCacheValue(roster: RawRoster = HQ_ROSTER, hash = ""): string {
  return JSON.stringify({ hash, roster });
}

export function contactName(id: string): string {
  const c = HQ_ROSTER.contacts.find((x) => x.id === id);
  if (!c) throw new Error(`no contact ${id} in the stock roster`);
  return c.name;
}

/** Random's pick for `now` over `roster` (UTC day, the server's `contact_for_day`). */
export function contactForDay(now: Date, roster: RawRoster = HQ_ROSTER): RawContact {
  const n = Math.floor(now.getTime() / 86_400_000);
  const id = roster.cycle[((n % roster.cycle.length) + roster.cycle.length) % roster.cycle.length];
  return roster.contacts.find((c) => c.id === id)!;
}

/** A brand contact as the roster serves it. */
export function brandContact(
  id: string,
  name: string,
  over: Partial<RawContact> = {},
): RawContact {
  return {
    id,
    name,
    role: "",
    builtin: false,
    media: { poster: null, webm: null, mp4: null },
    voice_group: "woman",
    call_style: "neutral",
    call_speed: 1,
    ...over,
  };
}

/** A roster with the brand's own `contacts` after the Generals, or alone when `generals` is off. */
export function brandRoster(
  contacts: RawContact[],
  { generals = true, chosenRemoved = false }: { generals?: boolean; chosenRemoved?: boolean } = {},
): RawRoster {
  const all = [...(generals ? HQ_ROSTER.contacts : []), ...contacts];
  return {
    contacts: all,
    cycle: generals && !contacts.length ? HQ_ROSTER.cycle : all.map((c) => c.id),
    generals,
    editable: true,
    chosen_removed: chosenRemoved,
  };
}

/** Serve `roster` at `GET /api/hq/contacts`. Registered LAST wins: call it after a catch-all. */
export async function mockHqRoster(page: Page, roster: RawRoster = HQ_ROSTER): Promise<void> {
  await page.route("**/api/hq/contacts", (r) => r.fulfill({ json: roster }));
}
