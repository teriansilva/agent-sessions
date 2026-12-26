import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { PASSWORD, USER, WIZARD_SEEN, startApp, type App } from "./servedPages";

// #2551 W2: Settings → Brand against the REAL app (white-label edition, no pack). The operator
// renames the deck, uploads a mark and sets an accent, and Save applies it in the saving tab at once
// (tab title, favicon, top bar, accent) with no reload; a second tab shows it after its next config
// read; the saved brand survives a restart of the page. A refused import changes nothing.
// Named appmode-* so the appmode-e2e workflow (which has the Python half) runs it.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.describe.configure({ mode: "serial", timeout: 180_000 });

const NAME = "Northwind Ops";
const MARK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#2ec4b6"/></svg>';

let app: App;

test.beforeAll(async () => {
  test.info().setTimeout(HOOK_TIMEOUT_MS);
  app = await startApp({
    env: () => ({ AGENT_SESSIONS_EDITION: "whitelabel" }),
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

const favicon = (page: Page) => page.locator('link[rel="icon"]').first();

test("edit, save: this tab re-brands without a reload; another tab on its next read", async ({ page, context }) => {
  await signIn(page);
  await page.goto(`${app.base}${settingsPath("brand")}`);
  const editor = page.getByTestId("brand-settings");
  await expect(editor).toBeVisible();
  await expect(page).toHaveTitle(/BattleLab/);
  const iconBefore = await favicon(page).getAttribute("href");

  // Mark the document so a reload would be detectable: it must survive the save.
  await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));

  await page.getByLabel("Product name").fill(NAME);
  // Renaming asks for the source link (AGPL-3.0 §13) and carries none of BattleLab's identity
  // over: the source, short name and tagline start empty, so Save is refused until the
  // operator names their own source.
  const source = page.getByLabel("Source code (required)");
  await expect(source).toBeVisible();
  await expect(source).toHaveValue("");
  await expect(page.getByLabel("Short name")).toHaveValue("");
  await expect(page.getByLabel("Tagline (optional)")).toHaveValue("");
  await page.getByTestId("brand-save").click();
  await expect(page.getByRole("alert").filter({ hasText: /^Source code is required when the name is not BattleLab/ })).toBeVisible();
  await expect(page.getByTestId("brand-savebar").getByRole("status")).toHaveText("Not saved: fix the field marked above");
  await expect(page).toHaveTitle(/BattleLab/);

  await source.fill("https://git.northwind.example/ops");
  await page.getByLabel("Accent colour, dark mode").fill("#2ec4b6");
  // Renamed without a mark of its own, the preview shows the initial the server draws for the
  // unsaved name, not BattleLab's icon; an unsaved mark replaces it at once, before Save.
  const previewIcon = page.getByTestId("brand-preview").locator("img").first();
  await expect(previewIcon).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/);
  await page.getByLabel("Upload square mark · app icon").setInputFiles({
    name: "mark.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(MARK),
  });
  await expect(previewIcon).toHaveAttribute("src", /^blob:/);
  // The preview shows the unsaved name before anything is saved.
  await expect(page.getByTestId("brand-preview")).toContainText(NAME.toUpperCase(), { ignoreCase: true });
  await expect(page.getByTestId("brand-contrast-dark")).toContainText("AA");
  await page.getByTestId("brand-save").click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  // The saving tab: title, favicon, top bar and accent sheet change at once, no reload.
  await expect(page).toHaveTitle(NAME);
  await expect(favicon(page)).not.toHaveAttribute("href", iconBefore ?? "");
  await expect(favicon(page)).toHaveAttribute("href", /^\/brand\/[0-9a-f]+\//);
  await expect(page.locator("link[data-brand-accent]")).toHaveCount(1);
  await expect(page.locator("header").first()).toContainText(/Northwind/i);
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);

  // A second tab: on its next config read.
  const other = await context.newPage();
  await other.goto(`${app.base}/`);
  await expect(other).toHaveTitle(NAME);
  await expect(favicon(other)).toHaveAttribute("href", /^\/brand\/[0-9a-f]+\//);
  await other.close();

  // And after a reload of the saving tab, the editor starts from the saved brand.
  await page.reload();
  await expect(page.getByLabel("Product name")).toHaveValue(NAME);
  await expect(page.getByTestId("brand-file-mark")).toContainText("Saved");
});

test("export, then a refused import changes nothing", async ({ page }) => {
  await signIn(page);
  await page.goto(`${app.base}${settingsPath("brand")}`);
  await expect(page.getByLabel("Product name")).toHaveValue(NAME);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export brand pack" }).click();
  const zip = readFileSync((await (await download).path())!);
  expect(zip.subarray(0, 2).toString()).toBe("PK");

  await page.getByLabel("Import brand pack").setInputFiles({
    name: "not-a-pack.zip",
    mimeType: "application/zip",
    buffer: Buffer.from("this is not a zip"),
  });
  await expect(page.getByTestId("brand-import-refused")).toContainText("not a .zip");
  await expect(page).toHaveTitle(NAME);

  // The exported pack imports back as the same brand.
  await page.getByLabel("Import brand pack").setInputFiles({ name: "northwind-brand.zip", mimeType: "application/zip", buffer: zip });
  await expect(page.getByRole("status").filter({ hasText: "Imported" })).toBeVisible();
  await expect(page).toHaveTitle(NAME);
});
