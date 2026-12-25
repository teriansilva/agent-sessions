import { expect, test, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { PASSWORD, USER, WIZARD_SEEN, startApp, type App } from "./servedPages";

// #2858: Settings → About → Edition against the REAL app (no AGENT_SESSIONS_EDITION, no pack). The
// operator turns white-label on: Settings → Brand appears and the deck still reads BattleLab with
// its services; renamed, the services go; switching back asks first, BattleLab returns and the
// saved brand is kept; on again, the brand is back. All in one tab, without a reload, and the
// choice survives a reload. Named appmode-* so the appmode-e2e workflow (which has the Python
// half) runs it.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.describe.configure({ mode: "serial", timeout: 180_000 });

const NAME = "Northwind Ops";

let app: App;

test.beforeAll(async () => {
  test.info().setTimeout(HOOK_TIMEOUT_MS);
  // "Make it yours" (#2636) is acknowledged so it doesn't cover Settings.
  app = await startApp({ prefs: WIZARD_SEEN });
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

const nav = (page: Page) => page.getByRole("navigation", { name: "Settings" });
const relay = (page: Page) => page.getByTestId("service-relay");
const radio = (page: Page, edition: string) => page.getByTestId(`edition-${edition}`);

test("on, rename, off, on again: one tab, no reload, the brand kept", async ({ page }) => {
  await signIn(page);
  await page.goto(`${app.base}${settingsPath("about")}`);
  await expect(radio(page, "battlelab")).toHaveAttribute("aria-checked", "true");
  await expect(nav(page).getByRole("link", { name: "Brand" })).toHaveCount(0);
  await expect(relay(page)).toContainText("BattleLab service");
  // Mark the document so a reload would be detectable: it must survive every switch.
  await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));

  // On: Brand appears, nothing else changes until the deck is renamed.
  await radio(page, "whitelabel").click();
  await expect(page.getByTestId("edition-status")).toContainText("This deck is still BattleLab until you rename it");
  await expect(radio(page, "whitelabel")).toHaveAttribute("aria-checked", "true");
  await expect(nav(page).getByRole("link", { name: "Brand" })).toBeVisible();
  await expect(page).toHaveTitle(/BattleLab/);
  await expect(relay(page)).toContainText("BattleLab service");

  // Rename: the BattleLab services go.
  await nav(page).getByRole("link", { name: "Brand" }).click();
  await page.getByLabel("Product name").fill(NAME);
  await page.getByLabel("Source code (required)").fill("https://git.northwind.example/ops");
  await page.getByTestId("brand-save").click();
  await expect(page).toHaveTitle(NAME);
  await nav(page).getByRole("link", { name: "About" }).click();
  await expect(relay(page)).not.toContainText("BattleLab service");

  // Off: asks first, then BattleLab is back and Brand is gone.
  await radio(page, "battlelab").click();
  const confirm = page.getByTestId("edition-confirm");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText(`Your brand (${NAME}) stays saved`);
  await page.getByTestId("edition-confirm-go").click();
  await expect(confirm).toHaveCount(0);
  await expect(page).toHaveTitle(/BattleLab/);
  await expect(radio(page, "battlelab")).toHaveAttribute("aria-checked", "true");
  await expect(nav(page).getByRole("link", { name: "Brand" })).toHaveCount(0);
  await expect(relay(page)).toContainText("BattleLab service");

  // On again: no question, the saved brand is back.
  await radio(page, "whitelabel").click();
  await expect(page).toHaveTitle(NAME);
  await expect(page.getByTestId("edition-status")).toContainText(`named ${NAME} again`);
  await expect(relay(page)).not.toContainText("BattleLab service");
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);

  // The choice is stored: a reload starts in it.
  await page.reload();
  await expect(page).toHaveTitle(NAME);
  await expect(radio(page, "whitelabel")).toHaveAttribute("aria-checked", "true");
});

test("on a phone: switching back asks first and the dialog's button is reachable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 740 });
  await signIn(page);
  await page.goto(`${app.base}${settingsPath("about")}`);
  await expect(radio(page, "whitelabel")).toHaveAttribute("aria-checked", "true");
  await radio(page, "battlelab").click();
  const go = page.getByTestId("edition-confirm-go");
  await expect(go).toBeInViewport();
  await go.click();
  await expect(page).toHaveTitle(/BattleLab/);
  await expect(radio(page, "battlelab")).toHaveAttribute("aria-checked", "true");
});
