import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Browser, type Page } from "@playwright/test";

import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { targetsAndOverflow } from "./measure";
import { PASSWORD, USER, startApp, type App } from "./servedPages";

// #2636 (#2551 W5): "Make it yours" against the REAL app. An upgraded white-label install shows the
// wizard once; Later, Escape and Done hold across a reload and on a second device (the server's
// pref, not this tab); a refused save keeps the draft and stays; a failed acknowledgement shows it
// at most once more, and the next load retries the write; the operator menu replays it. A fresh
// white-label install gets "Your brand" inside first-run setup instead, right after Secure, and the
// standalone wizard never follows. The stock edition shows neither.
// Named appmode-* so the appmode-e2e workflow (which has the Python half) runs it.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prefsFile = (home: string) => join(home, ".config", "agent-sessions", "prefs.json");
/** What the installer leaves on an upgrade (or a fresh install): written before the app starts. */
function seedPrefs(home: string, prefs: Record<string, unknown>): void {
  mkdirSync(join(home, ".config", "agent-sessions"), { recursive: true });
  writeFileSync(prefsFile(home), JSON.stringify(prefs));
}
function prefsOnDisk(app: App): Record<string, unknown> {
  const f = prefsFile(app.home);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>) : {};
}

/** The app's first paint. On a busy runner a cold load has taken more than the usual 15 s, so only
 *  this wait gets longer; what the page then shows is still held to the normal limit. */
async function painted(page: Page): Promise<void> {
  const first = page.getByTestId("operator-menu").or(page.getByRole("dialog")).first();
  await expect(first).toBeAttached({ timeout: 60_000 });
}
async function signIn(page: Page, app: App): Promise<void> {
  await page.goto(`${app.base}/login`);
  await page.getByLabel("Username").fill(USER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await painted(page);
}
/** A second device: a browser context of its own (no cookies, no session storage). */
async function secondDevice(browser: Browser, app: App): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, app);
  return page;
}
/** The app shell has settled on its config: the top bar is up. */
async function settled(page: Page): Promise<void> {
  await painted(page);
  await expect(page.getByTestId("operator-menu")).toBeVisible();
  // One more config read's worth of time for an overlay that would open.
  await page.waitForLoadState("networkidle");
}
/** The brand the server holds, read with the page's own session. */
const savedBrand = (page: Page) =>
  page.evaluate(async () => (await (await fetch("/api/brand")).json()) as { document: { name: string } });
const PANE = '[data-testid="brand-wizard"]';
/** The current step is fully inside the rail's visible box (a phone's rail scrolls sideways). */
async function railShowsCurrent(page: Page): Promise<void> {
  const rail = page.getByRole("navigation", { name: "Make it yours steps" });
  await expect
    .poll(() =>
      rail.evaluate((nav) => {
        const cur = nav.querySelector('[aria-current="step"]')!.getBoundingClientRect();
        const box = nav.getBoundingClientRect();
        return cur.left >= box.left - 0.5 && cur.right <= box.right + 0.5;
      }),
    )
    .toBe(true);
}
/** What one page load asked the server for: the `/api` reads and whether the wizard's lazy chunk
 *  came down. The issue's cost rule: a stock or acknowledged install never loads the wizard. */
function trackLoad(page: Page): () => { api: string[]; wizardChunk: boolean } {
  const api: string[] = [];
  let wizardChunk = false;
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) api.push(`${r.method()} ${u.pathname}`);
    if (/\/assets\/BrandWizard-[^/]+\.js$/.test(u.pathname)) wizardChunk = true;
  });
  return () => ({ api: [...api], wizardChunk });
}
/** Record a load's request count on the test (the PR quotes it). */
function note(label: string, load: { api: string[]; wizardChunk: boolean }): void {
  const line = `${label}: ${load.api.length} /api requests, wizard chunk ${load.wizardChunk ? "loaded" : "not loaded"}`;
  test.info().annotations.push({ type: "requests", description: line });
  console.log(`[requests] ${line} — ${load.api.join(", ")}`);
}
const wizard = (page: Page) => page.getByRole("dialog", { name: "Make it yours" });
const setup = (page: Page) => page.getByRole("dialog", { name: "Set up BattleLab" });

test.describe("an upgraded white-label install", () => {
  let app: App;
  test.beforeAll(async () => {
    test.info().setTimeout(HOOK_TIMEOUT_MS);
    app = await startApp({
      env: (home) => {
        seedPrefs(home, { onboarded: true });
        return { AGENT_SESSIONS_EDITION: "whitelabel" };
      },
    });
  });
  test.afterAll(async () => {
    await app?.stop();
  });

  test("shows Make it yours once; Later holds after a reload and on a second device", async ({ page, browser }) => {
    const due = trackLoad(page);
    await signIn(page, app);
    await expect(wizard(page)).toBeVisible();
    await page.waitForLoadState("networkidle");
    note("due (upgraded white-label, unseen)", due());
    expect(due().wizardChunk).toBe(true);
    await expect(wizard(page).getByRole("heading", { name: "Make BattleLab yours" })).toBeVisible();
    await expect(setup(page)).toHaveCount(0);
    await targetsAndOverflow(page, PANE);
    await wizard(page).getByTestId("brand-wizard-later").click();
    await expect(wizard(page)).toHaveCount(0);
    await expect.poll(() => typeof prefsOnDisk(app).brand_wizard_seen).toBe("string");

    const seen = trackLoad(page);
    await page.reload();
    await settled(page);
    await expect(wizard(page)).toHaveCount(0);
    note("acknowledged (white-label, seen), reload", seen());
    expect(seen().wizardChunk).toBe(false);
    const other = await secondDevice(browser, app);
    await settled(other);
    await expect(wizard(other)).toHaveCount(0);
    await other.context().close();
  });

  test("the operator menu replays it; a refused save keeps the draft; Escape closes for good", async ({ page }) => {
    await signIn(page, app);
    await settled(page);
    await expect(wizard(page)).toHaveCount(0);
    const seen = prefsOnDisk(app).brand_wizard_seen;
    await page.getByTestId("operator-menu").click();
    await page.getByRole("menuitem", { name: "Make it yours" }).click();
    await expect(wizard(page)).toBeVisible();
    await wizard(page).getByTestId("brand-wizard-start").click();

    // Renamed without a source: Next is refused by the server, the draft stays, the step stays.
    const name = wizard(page).getByLabel("Product name");
    await name.fill("Northwind Ops");
    const source = wizard(page).getByRole("textbox", { name: /source code/i });
    await expect(source).toHaveValue("");
    await wizard(page).getByTestId("brand-wizard-next").click();
    await expect(wizard(page).getByRole("alert").filter({ hasText: /^Source code is required/ })).toBeVisible();
    await expect(wizard(page).getByTestId("brand-wizard-kept")).toBeVisible();
    await expect(wizard(page).getByTestId("brand-wizard")).toHaveAttribute("data-step", "name");
    await expect(name).toHaveValue("Northwind Ops");
    await expect(page).toHaveTitle(/BattleLab/);
    await targetsAndOverflow(page, PANE);

    // With a source it saves through Settings' route and the deck re-brands at once.
    await source.fill("https://git.northwind.example/ops");
    await wizard(page).getByTestId("brand-wizard-next").click();
    await expect(wizard(page).getByTestId("brand-wizard")).toHaveAttribute("data-step", "colours");
    await expect(page).toHaveTitle(/Northwind Ops/);
    await expect(wizard(page).getByTestId("onboarding-brand")).toHaveText("NORTHWIND OPS");
    const brand = await savedBrand(page);
    expect(brand.document.name).toBe("Northwind Ops");

    // The rest of the walk: every step holds 44 px targets and never scrolls sideways.
    await targetsAndOverflow(page, PANE);
    await wizard(page).getByTestId("brand-wizard-next").click(); // colours, unchanged
    await expect(wizard(page).getByTestId("brand-wizard")).toHaveAttribute("data-step", "contacts");
    await expect(wizard(page).getByTestId("hq-contacts-editor")).toBeVisible();
    await expect(wizard(page).getByTestId("hq-generals-toggle")).toBeVisible();
    await targetsAndOverflow(page, PANE);
    for (const next of ["wording", "language", "done"]) {
      await wizard(page).getByTestId("brand-wizard-next").click();
      await expect(wizard(page).getByTestId("brand-wizard")).toHaveAttribute("data-step", next);
      await targetsAndOverflow(page, PANE);
      await railShowsCurrent(page);
    }
    await expect(wizard(page).getByTestId("brand-wizard-summary")).toContainText("Name & logoSaved");
    await expect(wizard(page).getByTestId("brand-wizard-summary")).toContainText("ColoursUnchanged");

    await page.keyboard.press("Escape");
    await expect(wizard(page)).toHaveCount(0);
    // The first acknowledgement stands; a replay doesn't move it.
    expect(prefsOnDisk(app).brand_wizard_seen).toBe(seen);
    await page.reload();
    await settled(page);
    await expect(wizard(page)).toHaveCount(0);
  });

  test("a failed acknowledgement shows it at most once more, and the next load retries the write", async ({
    page,
    browser,
  }) => {
    // Un-acknowledge on the server (as a fresh upgrade would be).
    const p = prefsOnDisk(app);
    delete p.brand_wizard_seen;
    writeFileSync(prefsFile(app.home), JSON.stringify(p));

    const failAck = (pg: Page) =>
      pg.route("**/api/prefs", (route) =>
        route.request().method() === "POST" && route.request().postData()?.includes("brand_wizard_seen")
          ? route.fulfill({ status: 503, body: "down" })
          : route.continue(),
      );
    await failAck(page);
    await signIn(page, app);
    await expect(wizard(page)).toBeVisible();
    await wizard(page).getByRole("button", { name: "Close" }).click();
    await expect(wizard(page)).toHaveCount(0);
    expect(prefsOnDisk(app).brand_wizard_seen).toBeUndefined();

    // Same tab, still failing: dismissed here, the reload retries the write instead of showing it.
    await page.reload();
    await settled(page);
    await expect(wizard(page)).toHaveCount(0);

    // Another device has no record of it: it may show once more there.
    const other = await secondDevice(browser, app);
    await expect(wizard(other)).toBeVisible();

    // The write gets through on this tab's next load: acknowledged for every device.
    await page.unroute("**/api/prefs");
    await page.reload();
    await settled(page);
    await expect(wizard(page)).toHaveCount(0);
    await expect.poll(() => typeof prefsOnDisk(app).brand_wizard_seen).toBe("string");
    await other.reload();
    await settled(other);
    await expect(wizard(other)).toHaveCount(0);
    await other.context().close();
  });
});

test.describe("a fresh white-label install", () => {
  let app: App;
  test.beforeAll(async () => {
    test.info().setTimeout(HOOK_TIMEOUT_MS);
    app = await startApp({
      env: (home) => {
        seedPrefs(home, { onboarded: false });
        return { AGENT_SESSIONS_EDITION: "whitelabel" };
      },
    });
  });
  test.afterAll(async () => {
    await app?.stop();
  });

  test("setup carries Your brand right after Secure; skipping setup never brings the wizard", async ({
    page,
    browser,
  }) => {
    await signIn(page, app);
    await expect(setup(page)).toBeVisible();
    await expect(wizard(page)).toHaveCount(0);
    const rail = setup(page).getByRole("navigation", { name: "Setup steps" });
    await expect(rail).toContainText(/Secure.*Your brand.*Agents.*AI.*First workflow/);
    await setup(page).getByRole("button", { name: /^continue$/i }).click();
    await expect(setup(page).getByRole("heading", { name: "Your brand" })).toBeVisible();
    await expect(setup(page).getByLabel("Product name")).toHaveValue("BattleLab");
    // Renaming shows the Source field the save needs.
    await setup(page).getByLabel("Product name").fill("Northwind Ops");
    await expect(setup(page).getByRole("textbox", { name: /source code/i })).toBeVisible();
    await targetsAndOverflow(page, '[data-testid="setup-pane"]');

    await setup(page).getByRole("button", { name: /^skip$/i }).click();
    await expect(setup(page).getByTestId("setup-agents-step")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(setup(page)).toHaveCount(0);
    await expect(wizard(page)).toHaveCount(0);
    await expect.poll(() => prefsOnDisk(app)).toMatchObject({ onboarded: true });
    expect(typeof prefsOnDisk(app).brand_wizard_seen).toBe("string");
    // Skip saved nothing.
    const brand = await savedBrand(page);
    expect(brand.document.name).toBe("BattleLab");

    await page.reload();
    await settled(page);
    await expect(setup(page)).toHaveCount(0);
    await expect(wizard(page)).toHaveCount(0);
    const other = await secondDevice(browser, app);
    await settled(other);
    await expect(wizard(other)).toHaveCount(0);
    await other.context().close();
  });
});

test.describe("the stock edition", () => {
  let app: App;
  test.beforeAll(async () => {
    test.info().setTimeout(HOOK_TIMEOUT_MS);
    app = await startApp({ env: (home) => (seedPrefs(home, { onboarded: false }), {}) });
  });
  test.afterAll(async () => {
    await app?.stop();
  });

  test("shows neither the brand step nor the wizard, and the menu has no replay", async ({ page }) => {
    const stock = trackLoad(page);
    await signIn(page, app);
    await expect(setup(page)).toBeVisible();
    await expect(setup(page).getByRole("navigation", { name: "Setup steps" })).not.toContainText("Your brand");
    await setup(page).getByRole("button", { name: /skip setup/i }).click();
    await expect(setup(page)).toHaveCount(0);
    await settled(page);
    await expect(wizard(page)).toHaveCount(0);
    note("stock (setup skipped)", stock());
    expect(stock().wizardChunk).toBe(false);
    expect(prefsOnDisk(app).brand_wizard_seen).toBeUndefined();
    const cfg = await page.evaluate(async () => (await (await fetch("/api/config")).json()) as { brand_wizard_due: boolean });
    expect(cfg.brand_wizard_due).toBe(false);
    await page.getByTestId("operator-menu").click();
    await expect(page.getByRole("menuitem", { name: "More to set up" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Make it yours" })).toHaveCount(0);
  });
});
