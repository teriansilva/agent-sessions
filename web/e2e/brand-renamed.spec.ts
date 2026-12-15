/** A renamed product in a real browser (#2551 W1): the app takes its name, icon and manifest from
 *  the server's brand, and BattleLab's own extras (its issue form, Buy me a coffee, the creator
 *  credit) never show on it. jsdom has no document head the browser acts on and no real favicon, so
 *  this is where the head is checked. */
import { expect, test, type Page } from "@playwright/test";
import { NEW_SESSION_PATH } from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";
import { ACME } from "../src/test/brandFixture";

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#2ec4b6"/></svg>';

async function mock(page: Page) {
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "single-user",
        username: "nightowl",
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded: true,
        brand: ACME,
      },
    }),
  );
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route(/\/api\/pulse$/, (r) => r.fulfill({ json: { cards: [], generated_at: 1, window_days: 3 } }));
  await page.route("**/api/pulse/notifications", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
  await page.route("**/api/missions**", (r) =>
    r.fulfill({ json: { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } } }),
  );
  await page.route("**/brand/abcd1234/**", (r) =>
    r.fulfill({ contentType: "image/svg+xml", body: ICON }),
  );
}

test("the shell takes the product's name, icon and manifest", async ({ page }) => {
  await mock(page);
  await page.goto("/");
  await expect(page).toHaveTitle("Acme Ops");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", ACME.urls.manifest);
  await expect(page.locator('link[rel="icon"]').first()).toHaveAttribute("href", ACME.urls.icon);
  // The name is remembered: the next load paints with it before the server answers.
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("tr-brand") ?? "null")?.name)).toBe("Acme Ops");
});

test("About credits the upstream and offers none of BattleLab's own extras", async ({ page }) => {
  await mock(page);
  await page.goto(settingsPath("about"));
  await expect(page.getByTestId("about-based-on")).toContainText("BattleLab");
  await expect(page.getByTestId("about-source")).toHaveAttribute("href", ACME.links.source);
  await expect(page.getByText("Buy me a coffee")).toHaveCount(0);
  await expect(page.getByText("Created by")).toHaveCount(0);
});

test("the operator menu: no BattleLab issue form, the product's own support link", async ({ page }) => {
  await mock(page);
  await page.goto(NEW_SESSION_PATH);
  await page.getByTestId("operator-menu").click();
  const panel = page.getByTestId("operator-menu-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("operator-report-issue")).toHaveCount(0);
  await expect(panel.getByTestId("operator-support")).toHaveAttribute("href", ACME.links.support);
  await expect(panel.getByRole("menuitem", { name: /documentation/i })).toHaveCount(0);
});
