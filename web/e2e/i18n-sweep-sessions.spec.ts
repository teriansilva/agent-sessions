/** The language sweep over the screens L1's first extraction moved into catalogs (#2614): the
 *  session list, the new-session page and a terminal session's pane, on mobile 390 and desktop 1280.
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy on these
 *    screens reads plain English: what does is text no catalog holds. Data (session titles,
 *    project names, paths, the agent's name) is ignored by pattern.
 *  - In `en-XA` and in German nothing on them is cut or spills out of its box.
 *
 *  The server is mocked; the terminal's socket is a stub that opens and stays quiet. */
import { expect, test, type Page } from "@playwright/test";

import { NEW_SESSION_PATH } from "../src/lib/routes";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { mockNightjarShell } from "./nightjarShell";

const FAKE_WS = `
window.WebSocket = class {
  constructor(url) { this.url = url; this.readyState = 0; this.binaryType = "arraybuffer";
    setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 20);
  }
  send() {} close() { this.readyState = 3; this.onclose && this.onclose({ code: 1000 }); }
};
`;

const PROJECT = { kind: "project", id: "p-a", name: "invoicing", color: "#4aa3ff" };
const uuid = (n: string) => `${n}000000-1111-2222-3333-444444444444`.slice(0, 36);
const ROWS = [
  { n: "a1", title: "Review the export API" },
  { n: "a2", title: "Refactor the invoice exporter" },
];
/** What the sweep may show untranslated, and why:
 *  - the mocked data (titles, the project, paths) and the agent's own name and badge (`cl`), which
 *    come from the agent's manifest;
 *  - the stock brand's art on the new-session hero ("Battle" "Lab", "Command & Code"), which is the
 *    brand's, not copy;
 *  - the `esc` key chip, a key cap named as on the keyboard;
 *  - a row's age ("… days ago"): `lib/time.relTime`, shared by every screen, moves to `format.ts`
 *    with the `lib` batch (the ago-literal ratchet counts it). */
const DATA = [
  /^Review the export API$/,
  /^Refactor the invoice exporter$/,
  /^invoicing$/,
  /^\/home\//,
  /^Claude( Code)?$/,
  /^claude$/,
  /^cl$/,
  /^(Battle|Lab|Command & Code)$/,
  /^esc$/,
  /^\d+ (seconds?|minutes?|hours?|days?|weeks?|months?|years?) ago$/,
];

async function instance(page: Page, lang: "en" | "de") {
  await mockNightjarShell(page);
  await page.addInitScript(FAKE_WS);
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "none",
        username: null,
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded: true,
        hq_contact: "romania-woman",
        hq_contact_rev: 1,
        ui_language: lang,
      },
    }),
  );
  await page.route(/\/api\/sessions(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        sessions: ROWS.map((row) => ({
          id: `claude:${uuid(row.n)}`,
          engine: "claude",
          uuid: uuid(row.n),
          short_uuid: row.n,
          cwd: `/home/u/${PROJECT.name}`,
          project: PROJECT,
          last_mtime: 1_700_000_000,
          first_user_message: "",
          title: row.title,
          sticky: false,
          archived: false,
          mission: null,
          cluster: null,
        })),
        next_offset: null,
        total: ROWS.length,
        live_total: 0,
        facets: { projects: [{ ...PROJECT, count: ROWS.length }], engines: [{ engine: "claude", count: ROWS.length }] },
      },
    }),
  );
}

const SCREENS: { name: string; path: string; ready: (page: Page) => Promise<void> }[] = [
  {
    name: "the new-session page",
    path: NEW_SESSION_PATH,
    ready: async (page) => {
      await expect(page.locator("main")).toBeVisible();
    },
  },
  {
    // On a phone the list is the drawer: opened with the bar's list toggle.
    name: "the session list",
    path: NEW_SESSION_PATH,
    ready: async (page) => {
      const row = page.getByText(ROWS[0].title).first();
      await expect(page.locator("main")).toBeVisible();
      // The list is hidden, never unmounted: once its rows are in, a row that isn't visible is in
      // the closed drawer. Asked before they arrive, the toggle would collapse a desktop sidebar.
      await expect(row).toBeAttached();
      if (!(await row.isVisible())) await page.locator("button.navToggle").click();
      await expect(row).toBeVisible();
    },
  },
  {
    name: "a terminal session",
    path: `/s/claude/${uuid("a1")}`,
    ready: async (page) => {
      await expect(page.locator(".xterm")).toBeVisible();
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
    await page.waitForTimeout(500); // the list and the pane settle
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
  });
}

test("the overflow check skips a screen-reader-only label (the 1 px clipped box)", async ({ page }) => {
  await page.setContent(`<!doctype html><body>
    <span style="position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap">[Ƀáţţĺéĺáƀ: Ðášĥƀóáŕð ẋẋ]</span>
    <button style="width:60px; overflow:hidden; white-space:nowrap">[Ŝéçúŕé ýóúŕ áççóúñţ ẋẋẋẋ]</button>
  </body>`);
  expect((await findOverflow(page)).map((f) => f.path)).toEqual(["button"]);
});
