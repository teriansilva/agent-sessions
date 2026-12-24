/** A renamed product in a real browser (#2551 W1): the app takes its name, icon and manifest from
 *  the server's brand, and BattleLab's own extras (its issue form, Buy me a coffee, the creator
 *  credit) never show on it. jsdom has no document head the browser acts on and no real favicon, so
 *  this is where the head is checked. */
import { expect, test, type Page } from "@playwright/test";
import { NEW_SESSION_PATH } from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";
import { ACME } from "../src/test/brandFixture";

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#2ec4b6"/></svg>';

/** The server writes this sheet (`brand_accent.sheet`, pinned in tests/test_brand_accent.py); the
 *  browser half is that the SPA links it and an operator's own accent still wins over it. */
const SHEET = `:root,
:root[data-theme="dark"],
[data-theme-scope="dark"] {
  --accent: #2ec4b6;
}
:root[data-theme="light"],
[data-theme-scope="light"] {
  --accent: #0f8b80;
}`;
const WITH_ACCENT = {
  ...ACME,
  urls: { ...ACME.urls, accent: "/brand/abcd1234/accent.css" },
  colors: { dark: { accent: "#2ec4b6" }, light: { accent: "#0f8b80" } },
};

async function mock(page: Page, brand: object = ACME, accent: string | null = null) {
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
        brand,
        accent,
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
    r.request().url().endsWith(".css")
      ? r.fulfill({ contentType: "text/css", body: SHEET })
      : r.fulfill({ contentType: "image/svg+xml", body: ICON }),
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

const accentNow = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim());

for (const mode of ["dark", "light"] as const) {
  test(`${mode}: the brand's accent applies while the operator has none of their own`, async ({ page }) => {
    await page.addInitScript((m) => localStorage.setItem("tr-theme", m), mode);
    await mock(page, WITH_ACCENT, null);
    await page.goto(NEW_SESSION_PATH);
    await expect.poll(() => accentNow(page)).toBe(mode === "dark" ? "#2ec4b6" : "#0f8b80");
    await expect(page.locator("link[data-brand-accent]")).toHaveCount(1);
  });
}

test("an operator's own accent wins over the brand's, amber included", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("tr-accent", "#ffb000"));
  await mock(page, WITH_ACCENT, "#ffb000");
  await page.goto(NEW_SESSION_PATH);
  await expect.poll(() => accentNow(page)).toBe("#ffb000");
});

test("the top bar's name never reads as a link, and a brand's own lockup takes the wordmark's place", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "the wordmark is hidden below 960px; the phone case is the last step");
  // Without a lockup: the mark and the name as text, not underlined like a link.
  await mock(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  const home = page.getByTestId("brand-home");
  await expect(home.locator(".wm")).toContainText("Acme Ops");
  expect(await home.evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe("none");
  expect(await home.locator(".wm span").first().evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe("none");

  // With a lockup: the lockup is shown where the wordmark goes, and the separate mark is not
  // (the lockup holds it).
  const lockup = "/brand/abcd1234/lockup_dark.svg";
  await mock(page, { ...ACME, urls: { ...ACME.urls, lockup_dark: lockup } });
  await page.reload();
  await expect(home.locator(`.wm img[src="${lockup}"]`).first()).toBeVisible();
  await expect(home.locator(":scope > .brand-mark")).toBeHidden();

  // Where the wordmark is hidden, the mark alone names the app again.
  await page.setViewportSize({ width: 900, height: 700 });
  await expect(home.locator(".wm")).toBeHidden();
  await expect(home.locator(":scope > .brand-mark")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 760 });
  await expect(home.locator(":scope > .brand-mark")).toBeVisible();
});
