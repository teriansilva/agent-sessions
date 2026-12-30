import { expect, test, type Page } from "@playwright/test";

import { MISSION_PATH, NEW_SESSION_PATH } from "../src/lib/routes";
import { TOUCH_FLOOR } from "./touchTarget";

/** The session and mission list carries its own button on a desktop, as HQ's conversation list does
 *  (operator, 2026-12-30): close in the list's head, a strip in its place while closed, and nothing
 *  in the top bar. A phone keeps the top bar's button (e2e/shell.spec.ts, phone-topbar.spec.ts). */
async function setup(page: Page, language = "en") {
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: ["claude"],
        terminal_backend: "ws",
        auth_mode: "none",
        overview_expanded: [],
        projects_hidden: [],
        ui_language: language,
      },
    }),
  );
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } } }),
  );
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
}

const boxOf = async (page: Page, id: string) => (await page.getByTestId(id).boundingBox())!;

test.beforeEach(({ isMobile }) => {
  test.skip(isMobile, "a phone's list is the top bar's drawer");
});

test("the list closes from its head to a strip where HQ's is, and opens from there", async ({ page }, info) => {
  await setup(page);
  await page.goto("/hq");
  const hq = await boxOf(page, "hq-list-open");
  await info.attach("hq", { body: await page.screenshot(), contentType: "image/png" });

  await page.goto(NEW_SESSION_PATH);
  await expect(page.locator("header .navToggle")).toHaveCount(0);
  const close = page.getByTestId("list-close");
  const head = (await page.locator(".sidebar-head").boundingBox())!;
  const cb = (await close.boundingBox())!;
  expect(cb.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  expect(cb.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  expect(cb.x + cb.width).toBeLessThanOrEqual(head.x + head.width);
  await info.attach("open", { body: await page.screenshot(), contentType: "image/png" });

  // By keyboard: focus follows from one button to the other.
  await close.press("Enter");
  const open = page.getByTestId("list-open");
  await expect(open).toBeFocused();
  await expect(page.locator("aside.sidebar")).toBeHidden();
  await info.attach("closed", { body: await page.screenshot(), contentType: "image/png" });

  // The same button in the same place as on HQ, and the page starts right beside the strip.
  const ob = (await open.boundingBox())!;
  for (const k of ["x", "y", "width", "height"] as const)
    expect(Math.abs(ob[k] - hq[k]), `${k}: ${ob[k]} vs HQ's ${hq[k]}`).toBeLessThanOrEqual(1);
  const strip = await boxOf(page, "list-strip");
  const pane = (await page.locator("main.terminal-pane").boundingBox())!;
  expect(pane.x - (strip.x + strip.width)).toBeGreaterThanOrEqual(0);
  expect(pane.x - (strip.x + strip.width)).toBeLessThanOrEqual(16);

  // The choice survives a reload, and the strip starts a session.
  await page.goto("/overview");
  await page.getByTestId("list-strip-new").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.goto(NEW_SESSION_PATH);
  await page.getByTestId("list-open").press("Enter");
  await expect(page.locator("aside.sidebar")).toBeVisible();
  await expect(close).toBeFocused();
});

test("missions close to a strip with only the open button", async ({ page }) => {
  await setup(page);
  await page.goto(MISSION_PATH);
  await page.getByRole("button", { name: "Collapse mission list" }).click();
  await expect(page.getByRole("button", { name: "Open mission list" })).toBeFocused();
  await expect(page.getByTestId("list-strip-new")).toHaveCount(0);
});

for (const language of ["en", "de"]) {
  test(`the head fits at every list width (${language})`, async ({ page }, info) => {
    await setup(page, language);
    await page.goto(NEW_SESSION_PATH);
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    await expect(page.getByTestId("list-close")).toBeVisible();
    for (const width of [220, 240, 260, 290, 310, 320, 400]) {
      await page.locator(".app").evaluate((el, w) => (el as HTMLElement).style.setProperty("--sidebar-w", `${w}px`), width);
      if (width === 220) await info.attach(`narrow-${language}`, { body: await page.screenshot(), contentType: "image/png" });
      const m = await page.evaluate(() => {
        const r = (s: string) => document.querySelector(s)!.getBoundingClientRect();
        const [head, seg, tag, btn] = [r(".sidebar-head"), r(".sidebar-head .hud-seg"), r("#list-order-label"), r('[data-testid="list-close"]')];
        return { head: [head.left, head.right], seg: [seg.left, seg.right], tag: tag.width ? tag.right : head.left, btn: [btn.left, btn.right] };
      });
      expect(m.seg[0], `the order control clears its tag at ${width}`).toBeGreaterThanOrEqual(m.tag);
      expect(m.btn[0], `the button clears the order control at ${width}`).toBeGreaterThanOrEqual(m.seg[1]);
      expect(m.btn[1], `the button is inside the list at ${width}`).toBeLessThanOrEqual(m.head[1]);
    }
  });
}
