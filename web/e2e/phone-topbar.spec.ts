import { expect, test, type Page, type Request } from "@playwright/test";
import {
  ARTIFACTS_PATH,
  AUTOMATIONS_PATH,
  DASHBOARD_PATH,
  HQ_DISPATCHES_PATH,
  HOME_PATH,
  HQ_PATH,
  MAP_PATH,
  MCP_PATH,
  MEMORY_PATH,
  MISSION_PATH,
  NEW_SESSION_PATH,
  PLAYBOOKS_PATH,
  PROJECTS_PATH,
  ROOMS_PATH,
  SKILLS_PATH,
  SPECIALISTS_PATH,
} from "../src/lib/routes";
import { TOUCH_FLOOR } from "./touchTarget";

/** THE PHONE TOP BAR (#2756). At ≤800px the five section tiles and four chevrons are ONE switcher
 *  naming the current section; it opens the "Go to" sheet (HQ, Sessions, Workflows, Library, each
 *  with its other entries). The logo is the Dashboard link. Every icon control is one FIXED 36×44
 *  tile at every width; only the switcher's label gives way.
 *
 *  Geometry, route lighting and sheet behaviour are separate tests, so the width sweep does not
 *  multiply page navigations (Hermes on #2756). The desktop row is mission-sections.spec.ts's. */

const UNREAD = 3;

async function setup(page: Page) {
  await page.route("**/api/config", (r) =>
    r.fulfill({ json: { username: "operator", auth_mode: "password", hostname: "battlelab" } }),
  );
  await page.route("**/api/pulse/notifications", (r) =>
    r.fulfill({ json: { notifications: [], unread: UNREAD, uncertain: 0, settled: [] } }),
  );
}

const bar = (page: Page) => page.locator(".hud-topbar");
const switcher = (page: Page) => bar(page).getByTestId("section-switcher");
const sheet = (page: Page) => page.getByTestId("section-switcher-panel");

async function openSheet(page: Page) {
  await switcher(page).click();
  await expect(sheet(page)).toBeVisible();
  await expect(sheet(page)).toHaveAttribute("data-sheet", "");
  return sheet(page);
}

test.describe("the phone top bar (#2756)", () => {
  test.skip(({ isMobile }) => !isMobile, "the phone bar; one touch project is enough");

  test("one fixed tile at every width; one switcher; nothing overlaps or overflows", async ({ page }) => {
    test.setTimeout(90_000);
    await setup(page);
    await page.goto(NEW_SESSION_PATH);
    await expect(switcher(page)).toBeVisible();
    // The old band edges and both ends: nothing resizes at any of them now.
    for (const width of [320, 359, 360, 380, 381, 412, 440, 441, 529, 530, 640, 800]) {
      await page.setViewportSize({ width, height: 760 });
      await expect(switcher(page)).toBeVisible();
      const m = await bar(page).evaluate((el) => {
        const box = (s: string) =>
          [...el.querySelectorAll<HTMLElement>(s)].map((e) => {
            const r = e.getBoundingClientRect();
            return { x: r.x, w: r.width, h: r.height, name: e.getAttribute("aria-label") ?? e.className };
          });
        return {
          brand: box(":scope > .hud-brand"),
          toggle: box(":scope > .navToggle"),
          sw: box('[data-testid="section-switcher"]'),
          corner: box(".hud-topbar-actions .nj-plate"),
          label: box(".section-switch-label"),
          scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      // No row of section tiles and no chevrons on a phone.
      await expect(bar(page).locator(".section-nav-split, .section-nav-chevron")).toHaveCount(0);
      expect(m.sw, `one switcher at ${width}`).toHaveLength(1);
      // THE FIXED TILE: the list toggle and every corner plate (HQ, the bell, the operator).
      const tiles = [...m.toggle, ...m.corner];
      expect(tiles.length, `four tiles at ${width}`).toBe(4);
      for (const t of tiles) {
        expect(t.w, `${t.name} 36px wide at ${width}`).toBeCloseTo(36, 0);
        expect(t.h, `${t.name} 44px tall at ${width}`).toBeCloseTo(44, 0);
      }
      expect(m.sw[0].h, `switcher at ${width}`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      expect(m.brand[0].h, `logo link at ${width}`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      // Left to right with no overlap: logo, toggle, switcher, corner.
      const row = [...m.brand, ...m.toggle, ...m.sw, ...m.corner].sort((a, b) => a.x - b.x);
      for (let i = 1; i < row.length; i++)
        expect(row[i].x, `${row[i - 1].name} runs under ${row[i].name} at ${width}`).toBeGreaterThanOrEqual(
          row[i - 1].x + row[i - 1].w - 0.5,
        );
      expect(row[row.length - 1].x + row[row.length - 1].w).toBeLessThanOrEqual(width);
      expect(m.scroll, `no sideways scroll at ${width}`).toBeLessThanOrEqual(0);
      // The label ellipsizes; under 360px it is clipped visually and the name stays on the trigger.
      if (width < 360) expect(m.label[0].w, `label clipped at ${width}`).toBeLessThanOrEqual(1);
      else expect(m.label[0].w, `label shown at ${width}`).toBeGreaterThan(20);
      await expect(switcher(page)).toHaveAccessibleName("Sections, current: Sessions");
    }
  });

  test("the switcher names the section of every route, and the sheet marks where you are", async ({
    page,
  }) => {
    await setup(page);
    // [route, switcher label, the line that is the page, the section row that says "in here"]
    const cases = [
      [NEW_SESSION_PATH, "Sessions", 'a[data-section="sessions"]', null],
      [HQ_PATH, "HQ", 'a[data-section="mission"]', null],
      [HQ_DISPATCHES_PATH, "HQ", 'a[data-subsection="dispatches"]', 'a[data-section="mission"]'],
      [PROJECTS_PATH, "HQ", 'a[data-subsection="projects"]', 'a[data-section="mission"]'],
      [MAP_PATH, "Sessions", 'a[data-subsection="map"]', 'a[data-section="sessions"]'],
      [AUTOMATIONS_PATH, "Workflows", 'a[data-subsection="automations"]', 'a[data-section="workflows"]'],
      // An entry-less page lights the entry it belongs to (Actions → Automations, #2248).
      ["/library/actions", "Workflows", 'a[data-subsection="automations"]', 'a[data-section="workflows"]'],
      ["/library/skills", "Library", 'a[data-subsection="skills"]', 'a[data-section="library"]'],
      ["/templates", "Library", 'a[data-section="library"]', null],
      [DASHBOARD_PATH, "HQ", 'a[data-subsection="dashboard"]', 'a[data-section="mission"]'],
    ] as const;
    for (const [route, label, page_, parent] of cases) {
      await page.goto(route);
      await expect(switcher(page), route).toHaveAccessibleName(`Sections, current: ${label}`);
      await expect(switcher(page).locator(".section-switch-label")).toHaveText(label);
      const s = await openSheet(page);
      const current = s.locator('[aria-current="page"]');
      if (page_) {
        await expect(current, route).toHaveCount(1);
        await expect(s.locator(page_), route).toHaveAttribute("aria-current", "page");
      } else await expect(current, route).toHaveCount(0);
      const inHere = s.locator('[aria-current="true"]');
      if (parent) {
        await expect(inHere, route).toHaveCount(1);
        await expect(s.locator(parent), route).toHaveAttribute("aria-current", "true");
      } else await expect(inHere, route).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(sheet(page)).toHaveCount(0);
    }
    // Settings is no section: the switcher says so and marks nothing.
    await page.goto("/settings");
    await expect(switcher(page)).toHaveAccessibleName("Sections");
    const s = await openSheet(page);
    await expect(s.locator("[aria-current]")).toHaveCount(0);
  });

  test("the sheet lists four sections and their other entries; every entry goes where it says", async ({
    page,
  }) => {
    test.setTimeout(90_000); // seventeen client navigations, each reopening the sheet
    await setup(page);
    await page.goto(NEW_SESSION_PATH);
    let s = await openSheet(page);
    await expect(s.getByRole("menu", { name: "Go to" })).toBeVisible();
    // Each section's own page is its row.
    await expect(s.locator("a[data-section]")).toHaveText(["HQ", "Sessions", "Workflows", "Library"]);
    await expect(s.locator("a[data-subsection]")).toHaveText([
      "Missions",
      `Notifications${UNREAD}, ${UNREAD} unread`,
      "Projects",
      "Dashboard",
      "Sessions map",
      "Rooms",
      "Automations",
      "Skills",
      "Specialists",
      "Playbooks",
      "Memory",
      "Artifacts",
      "Tools",
    ]);
    // Every line is a menu item and a finger's target.
    for (const h of await s.getByRole("menuitem").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height)))
      expect(h).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    await page.keyboard.press("Escape");

    const targets = [
      ['a[data-section="mission"]', HQ_PATH],
      ['a[data-subsection="missions"]', MISSION_PATH],
      ['a[data-subsection="dispatches"]', HQ_DISPATCHES_PATH],
      ['a[data-subsection="projects"]', PROJECTS_PATH],
      ['a[data-subsection="dashboard"]', DASHBOARD_PATH],
      ['a[data-subsection="map"]', MAP_PATH],
      ['a[data-subsection="rooms"]', ROOMS_PATH],
      ['a[data-section="workflows"]', "/workflows"],
      ['a[data-subsection="automations"]', AUTOMATIONS_PATH],
      ['a[data-section="library"]', "/templates"],
      ['a[data-subsection="skills"]', SKILLS_PATH],
      ['a[data-subsection="specialists"]', SPECIALISTS_PATH],
      ['a[data-subsection="playbooks"]', PLAYBOOKS_PATH],
      ['a[data-subsection="memory"]', MEMORY_PATH],
      ['a[data-subsection="artifacts"]', ARTIFACTS_PATH],
      ['a[data-subsection="mcp"]', MCP_PATH],
      ['a[data-section="sessions"]', NEW_SESSION_PATH],
    ] as const;
    for (const [sel, to] of targets) {
      s = await openSheet(page);
      await s.locator(sel).click();
      await expect(page, sel).toHaveURL(new RegExp(`${to.replace(/\//g, "\\/")}$`));
      // The sheet closes behind the tap, and the page behind it is live again.
      await expect(sheet(page)).toHaveCount(0);
    }
    // The logo is the link home: HQ's page (#2850).
    await bar(page).getByTestId("brand-home").click();
    await expect(page).toHaveURL(new RegExp(`${HOME_PATH}$`));
    await expect(switcher(page)).toHaveAccessibleName("Sections, current: HQ");
  });

  test("a short landscape phone: the sheet scrolls to its last entry and Cancel; Escape, the scrim and Cancel close it, focus back on the switcher", async ({
    page,
  }) => {
    await setup(page);
    await page.setViewportSize({ width: 740, height: 360 });
    await page.goto(NEW_SESSION_PATH);
    // The last entry, scrolled to and pressed.
    let s = await openSheet(page);
    const tools = s.locator('a[data-subsection="mcp"]');
    await tools.scrollIntoViewIfNeeded();
    await expect(tools).toBeInViewport();
    await tools.click();
    await expect(page).toHaveURL(new RegExp(`${MCP_PATH}$`));
    // Cancel is reachable at the bottom, and closes it.
    s = await openSheet(page);
    const cancel = s.getByRole("button", { name: "Cancel" });
    await cancel.scrollIntoViewIfNeeded();
    await expect(cancel).toBeInViewport();
    await cancel.click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(switcher(page)).toBeFocused();
    // Escape.
    await openSheet(page);
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toHaveCount(0);
    await expect(switcher(page)).toBeFocused();
    // A press on the scrim, above the sheet.
    await openSheet(page);
    await page.getByTestId("section-switcher-panel-scrim").click({ position: { x: 20, y: 10 }, force: true });
    await expect(sheet(page)).toHaveCount(0);
    await expect(switcher(page)).toHaveAttribute("aria-expanded", "false");
  });

  test("crossing 800↔801px while the sheet is open leaves no sheet and no inert page", async ({ page }) => {
    await setup(page);
    await page.setViewportSize({ width: 800, height: 760 });
    await page.goto(NEW_SESSION_PATH);
    await openSheet(page);
    await page.setViewportSize({ width: 801, height: 760 });
    // The labelled row replaces the switcher; its sheet goes with it.
    await expect(bar(page).locator('[data-testid="section-nav"] a[data-section="library"]')).toBeVisible();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.locator('[data-testid="section-switcher-panel-scrim"]')).toHaveCount(0);
    expect(await page.evaluate(() => !!document.querySelector("#root[inert], #root [inert].app"))).toBe(false);
    await bar(page).locator('[data-testid="section-nav"] a[data-section="library"]').click();
    await expect(page).toHaveURL(/\/templates$/);
    // And back: the switcher, closed, the page usable.
    await page.setViewportSize({ width: 800, height: 760 });
    await expect(switcher(page)).toHaveAttribute("aria-expanded", "false");
    await openSheet(page);
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toHaveCount(0);
  });

  test("opening the switcher asks the server nothing: the count is the bell's store", async ({ page }) => {
    await setup(page);
    // Timers frozen, so the bell's own 60 s poll cannot land inside the measured window.
    await page.clock.install();
    await page.goto(NEW_SESSION_PATH);
    // Let start-up timers run (the store's first read), then hold the clock still.
    await page.clock.runFor(3000);
    await expect(switcher(page)).toBeVisible();
    await expect(bar(page).getByRole("button", { name: `Notifications, ${UNREAD} unread` })).toBeVisible();
    const seen: string[] = [];
    const onRequest = (r: Request) => {
      if (r.url().includes("/api/")) seen.push(r.url());
    };
    page.on("request", onRequest);
    const s = await openSheet(page);
    await expect(s.locator('a[data-subsection="dispatches"]')).toContainText(String(UNREAD));
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toHaveCount(0);
    page.off("request", onRequest);
    expect(seen, "requests while the switcher was open").toEqual([]);
  });
});
