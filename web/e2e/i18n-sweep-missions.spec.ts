/** The language sweep over Missions, which L1's seventh extraction moved into catalogs (#2614,
 *  #2814), on mobile 390 and desktop 1280: Mission control, one mission's console with its
 *  objectives, the Automations list, one automation, the new-automation wizard and Library → Actions
 *  (the `missions`, `missionPlan`, `missionShelf`, `actions`, `automations` and `automationWizard`
 *  namespaces). Library → Mission plans is in the Library sweep, which owns the page's frame.
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *  - In German a breadcrumb's section word stays whole: on a phone, Library → Actions' `AKTIONEN`
 *    broke into `AKTION` / `EN` (the page's `overflow-wrap: anywhere` let the kicker's `<b>` shrink
 *    below its word instead of taking its own line).
 *
 *  The server is mocked with the Missions and Automations fakes the feature specs use. */
import { expect, test, type Page } from "@playwright/test";

import { AUTOMATIONS_PATH, AUTOMATION_NEW_PATH, ACTIONS_PATH, automationPath } from "../src/lib/routes";
import { BUILTIN_GALLERY } from "./actions";
import { automation, mockAutomations } from "./automations";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { MISSION, missionList, missionRow, mockMissions } from "./mission-console";
import { CONFIG } from "./mission-directions";

const MID = "msn_" + "a".repeat(32);
const TITLE = "Kimi transcript adapter";
const AUTOMATION = automation();

const OBJECTIVES = [
  { key: "checks", title: "CI is green", gate: true },
  { key: "docs", title: "The docs say what changed", gate: false },
].map((o, ord) => ({
  mission_id: MID,
  ...o,
  ord,
  probe: "manual",
  probe_args: null,
  state: "open",
  met_at: null,
  observed: null,
  source: "test",
}));

/** Every string value of a server answer: the action gallery's names and descriptions come from
 *  the server's manifests (`fixtures/actions-gallery.json`), not from a catalog. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) strings(v, out);
  return out;
}
const exactly = (s: string) => new RegExp(`^${s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

/** What the sweep may show untranslated, and why:
 *  - the mission's, objectives' and automation's titles, instructions and summaries, the
 *    project's name and folder (the rail shows its last segment, `repo`): the operator's data;
 *  - an automation's scope lines (`automations.describe`), which the server words and the consent
 *    receipt binds by digest, shown verbatim;
 *  - the action gallery's names, descriptions and fields, from the server's manifests;
 *  - the agents' names, from their manifests;
 *  - clock times and the time zone's id;
 *  - a row's age, from `lib/time`, which moves with the `lib` batch. */
const DATA = [
  exactly(TITLE),
  ...OBJECTIVES.map((o) => exactly(o.title)),
  exactly(String(AUTOMATION.name)),
  /^Audit the dependencies$/,
  ...(AUTOMATION.scope_lines as string[]).map(exactly),
  ...[...new Set(strings(BUILTIN_GALLERY))].filter((s) => /[A-Za-z]{2}/.test(s)).map(exactly),
  /^(agent-sessions|p1|\/?repo)$/,
  /^Claude( Code)?$/,
  /^(Codex|OpenCode( 2)?|Gemini( CLI)?|Antigravity|Shell|API agent)$/,
  /^(claude|codex|opencode2?|gemini|shell)$/,
  /^\d{1,2}:\d{2}( (AM|PM))?$/,
  /^UTC$/,
  /^\d+ (seconds?|mins?|minutes?|hours?|days?|weeks?|months?|years?) ago$/,
];

async function instance(page: Page, lang: "en" | "de") {
  await mockAutomations(page, { automations: [AUTOMATION] });
  await mockMissions(page, {
    missions: () => missionList([missionRow({ id: MID, title: TITLE })]),
    mission: { ...MISSION, id: MID, title: TITLE, events: [], events_next_seq: null },
    objectives: { objectives: OBJECTIVES },
  });
  // Registered last, so it wins over the fakes' own config (Playwright matches the newest first).
  await page.route("**/api/config", (r) => r.fulfill({ json: { ...CONFIG, ui_language: lang } }));
}

/** The breadcrumbs (`.nj-kicker`) whose highlighted section (`<b>`) runs over more than one line. */
function findSplitSections(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".nj-kicker b")]
      .filter((b) => b.checkVisibility?.())
      .filter((b) => {
        const r = document.createRange();
        r.selectNodeContents(b);
        return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size > 1;
      })
      .map((b) => b.textContent!.trim()),
  );
}

const SCREENS: { name: string; path: string; ready: (page: Page) => Promise<void> }[] = [
  {
    name: "Mission control",
    path: "/mission",
    ready: async (page) => {
      await expect(page.getByTestId("rail-mission").first()).toBeAttached();
    },
  },
  {
    name: "a mission's console",
    path: `/mission?m=${MID}`,
    ready: async (page) => {
      await expect(page.getByTestId("console-title")).toHaveText(TITLE);
    },
  },
  {
    name: "Automations",
    path: AUTOMATIONS_PATH,
    ready: async (page) => {
      await expect(page.getByText(String(AUTOMATION.name)).first()).toBeVisible();
    },
  },
  {
    name: "an automation",
    path: automationPath(String(AUTOMATION.id)),
    ready: async (page) => {
      await expect(page.getByText(String(AUTOMATION.name)).first()).toBeVisible();
    },
  },
  {
    name: "the new-automation wizard",
    path: AUTOMATION_NEW_PATH,
    ready: async (page) => {
      await expect(page.locator("#wizard-step-heading")).toBeVisible();
    },
  },
  {
    name: "Library → Actions",
    path: ACTIONS_PATH,
    ready: async (page) => {
      await expect(page.getByTestId("action-card").first()).toBeVisible();
    },
  },
];

for (const screen of SCREENS) {
  test(`${screen.name}: in en-XA every message comes from a catalog and nothing is cut`, async ({ page }) => {
    await usePseudoLocale(page);
    await instance(page, "en");
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.waitForTimeout(500);
    expect(await findUntranslated(page, "body", DATA), "plain English on screen").toEqual([]);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });

  test(`${screen.name}: in German nothing is cut`, async ({ page }) => {
    await instance(page, "de");
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await page.waitForTimeout(500);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
    expect(await findSplitSections(page), "a breadcrumb's section broken over two lines").toEqual([]);
  });
}
