/** The language sweep over the API session pane, which L1's second extraction moved into catalogs
 *  (#2614, #2814), on mobile 390 and desktop 1280: the transcript with a running turn and a
 *  queued message, and the Properties rail (Session, Plan, Tools).
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. The session's data (turns, tool calls, the plan,
 *    names of servers, skills and tools, paths) is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The server is mocked (`structuredGuidanceFixture`). */
import { expect, test, type Page } from "@playwright/test";

import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { ID, mockStructuredGuidance } from "./structuredGuidanceFixture";

const NOW = Math.floor(Date.now() / 1000);
const PLAN = {
  entries: [
    { text: "Reproduce the gap with a fixture", status: "completed" },
    { text: "Filter the full set before paging", status: "in_progress" },
    { text: "Add the regression test", status: "pending" },
  ],
  explanation: "Paging dropped rows because the filter ran per page.",
  entries_at: NOW - 60,
  document: "# Fix paging\n\n1. Filter first\n2. Then page\n",
  document_at: NOW - 120,
};
const ENVIRONMENT = {
  skill_use: true,
  mcp: [
    { name: "battlelab_memory", status: "connected" },
    { name: "nextcloud", status: "failed" },
  ],
  skills: [{ name: "code-review" }],
  commands: ["compact", "review"].map((name) => ({ name })),
};
const COUNTS = {
  tools: [
    { name: "Read", calls: 22 },
    { name: "Bash", calls: 14 },
  ],
  tools_other: 0,
  servers: [{ name: "battlelab_memory", calls: 4 }],
  servers_other: 0,
  unattributed: 1,
  skills: [{ name: "code-review", calls: 1 }],
  skills_other: 0,
};

/** What the sweep may show untranslated, and why: the session's own data (its turns, replies, tool
 *  calls and attachment, the plan and its document, the names of servers, skills, commands and
 *  tools, the folder), the agent's name, glyph and model, from its manifest, and a turn's time,
 *  which the browser's own locale formats until the formatting phase (#2614 L2) moves it. */
const DATA = [
  /^Check startup\.$/,
  /^I’m checking parallel session startup\.$/,
  /^Only inspect the files\.$/,
  /python -m pytest/,
  /^rg -n /,
  /startup-notes\.pdf/,
  /^(Reproduce the gap with a fixture|Filter the full set before paging|Add the regression test)$/,
  /^Paging dropped rows/,
  /^(Fix paging|Filter first|Then page)$/,
  /^\/?(compact|review)$/,
  /^(battlelab_memory|nextcloud|code-review|Read|Bash)$/,
  /^~?\/home\/u\/demo$|^~\/demo$|^demo$/,
  /^Claude( Code)?( — API)?$/,
  /^claude(-api)?$/,
  /^(cl|cca)$/,
  /^([A-Z][a-z]{2} \d{1,2}, \d{4}, )?\d{1,2}:\d{2}( AM| PM)?$/,
  /^\d+ (seconds?|minutes?|mins?|hours?|days?) ago$/,
];

async function pane(page: Page, lang: "en" | "de") {
  const fixture = await mockStructuredGuidance(page, "claude-api", "interrupt");
  Object.assign(fixture.state.native, { plan: PLAN, environment: ENVIRONMENT, counts: COUNTS });
  // The language comes from the config; registered last, this answer wins over the fixture's.
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "test",
        terminal_backend: "ws",
        auth_mode: "none",
        theme: "dark",
        overview_expanded: [],
        projects_hidden: [],
        ui_language: lang,
      },
    }),
  );
  await page.goto(`/s/claude-api/${ID}`);
  await expect(page.getByTestId("structured-pane")).toBeVisible();
  await page.waitForTimeout(500);
}

/** The Properties rail: a chip when it fits, else in the head's one menu. */
async function openProperties(page: Page) {
  const chip = page.locator("[data-head-action='properties']");
  if (await chip.isVisible()) await chip.click();
  else {
    await page.locator("button[data-head-more]").first().click();
    await page.locator("[data-head-menu-item='properties']").click();
  }
  await expect(page.getByTestId("api-rail")).toBeVisible();
  await page.waitForTimeout(400);
}

/** A tab of the rail by position (Session, Plan, Tools): its name is what the sweep checks. */
const railTab = (index: number) => async (page: Page) => {
  await openProperties(page);
  await page.getByTestId("api-rail").getByRole("tab").nth(index).click();
  await page.waitForTimeout(300);
};

const SCREENS: { name: string; open?: (page: Page) => Promise<void> }[] = [
  { name: "the API session pane" },
  { name: "the API pane's Properties: Session", open: openProperties },
  { name: "the API pane's Properties: Plan", open: railTab(1) },
  { name: "the API pane's Properties: Tools", open: railTab(2) },
];

for (const screen of SCREENS) {
  test(`${screen.name}: in en-XA every message comes from a catalog and nothing is cut`, async ({ page }) => {
    await usePseudoLocale(page);
    await pane(page, "en");
    await screen.open?.(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    expect(await findUntranslated(page, "body", DATA), "plain English on screen").toEqual([]);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });

  test(`${screen.name}: in German nothing is cut`, async ({ page }) => {
    await pane(page, "de");
    await screen.open?.(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });
}
