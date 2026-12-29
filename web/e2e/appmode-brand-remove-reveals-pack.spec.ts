import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { PASSWORD, USER, WIZARD_SEEN, startApp, type App } from "./servedPages";

// #2551 W2 (#2659 review): a brand pack holds a mark and the operator saved their own over it.
// Removing the in-app mark brings the pack's back on Save, so the unsaved preview must show the
// pack's mark too (not an initial, not nothing), and what Save installs is byte for byte the
// file the preview showed. Named appmode-* so the appmode-e2e workflow (the Python half) runs it.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.describe.configure({ mode: "serial", timeout: 180_000 });

const svg = (fill: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${fill}"/></svg>`;
const PACK_FILL = "#0f766e";
const OWN_FILL = "#2ec4b6";

function writePack(home: string): string {
  const dir = join(home, "brand-pack");
  mkdirSync(join(dir, "kit"), { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(
    join(dir, "brand.toml"),
    ['id = "acme"', 'name = "Acme Ops"', "[links]", 'source_url = "https://git.acme.example/ops"', ""].join("\n"),
  );
  writeFileSync(join(dir, "kit", "mark.svg"), svg(PACK_FILL));
  return dir;
}

let app: App;

test.beforeAll(async () => {
  test.info().setTimeout(HOOK_TIMEOUT_MS);
  app = await startApp({
    env: (home) => ({ AGENT_SESSIONS_EDITION: "whitelabel", AGENT_SESSIONS_BRAND_DIR: writePack(home) }),
    // These tests drive Settings; "Make it yours" (#2636) is acknowledged so it doesn't cover them.
    prefs: WIZARD_SEEN,
  });
});
test.afterAll(async () => {
  await app?.stop();
});

async function signIn(page: Page): Promise<void> {
  await page.goto(`${app.base}/login`);
  await page.getByLabel("Username").fill(USER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

/** The colour an image paints at its centre, as `#rrggbb` (the page's CSP keeps `fetch` off
 *  `blob:` URLs, so the preview's unsaved file is read by drawing it). */
const colourOf = (img: Locator) =>
  img.evaluate(async (el: HTMLImageElement) => {
    await el.decode();
    const c = document.createElement("canvas");
    c.width = c.height = 8;
    const g = c.getContext("2d")!;
    g.drawImage(el, 0, 0, 8, 8);
    const [r, gr, b] = g.getImageData(4, 4, 1, 1).data;
    return "#" + [r, gr, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  });
/** The file the tab's favicon link names, fetched as the browser would. */
const faviconText = async (page: Page) => {
  const href = await page.locator('link[rel="icon"]').first().getAttribute("href");
  return (await page.request.get(new URL(href!, page.url()).toString())).text();
};

test("removing the in-app mark previews the pack's mark, and Save installs that one", async ({ page }) => {
  await signIn(page);
  await page.goto(`${app.base}${settingsPath("brand")}`);
  const row = page.getByTestId("brand-file-mark");
  await expect(row).toContainText("From the brand pack");

  // The operator's own mark over the pack's, saved.
  await page.getByLabel("Replace square mark · app icon").setInputFiles({
    name: "own.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(svg(OWN_FILL)),
  });
  await page.getByTestId("brand-save").click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(row).toContainText("Saved");
  await expect.poll(() => faviconText(page)).toContain(OWN_FILL);

  // Remove it: before Save, the preview already shows the pack's mark.
  await row.getByRole("button", { name: "Remove" }).click();
  await expect(row).toContainText("From the brand pack · unsaved");
  const previewIcon = page.getByTestId("brand-preview").locator("img").first();
  await expect.poll(() => colourOf(previewIcon)).toBe(PACK_FILL);
  await expect.poll(() => colourOf(row.locator("img"))).toBe(PACK_FILL);

  // Save installs exactly that file.
  await page.getByTestId("brand-save").click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect.poll(() => faviconText(page)).toContain(PACK_FILL);
  await expect(row).toContainText("From the brand pack");
  await expect.poll(() => colourOf(page.getByTestId("brand-preview").locator("img").first())).toBe(PACK_FILL);
});
