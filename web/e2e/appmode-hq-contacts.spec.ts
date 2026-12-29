import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { DASHBOARD_PATH } from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";
import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { PASSWORD, USER, WIZARD_SEEN, startApp, type App } from "./servedPages";

// #2634 W3: HQ's contacts against the REAL app (white-label edition, no pack). The operator creates
// a contact with a portrait in Settings → HQ → Contacts, chooses it, and turns the Generals off: the
// gallery and the dashboard show only that contact, with its own portrait from the brand's files.
// Removing the chosen contact leaves HQ Off, even though another contact could answer.
// Named appmode-* so the appmode-e2e workflow (which has the Python half) runs it.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.describe.configure({ mode: "serial", timeout: 180_000 });

const PORTRAIT = readFileSync(new URL("../public/hq/europe-woman.jpg", import.meta.url));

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

async function create(page: Page, name: string, role: string, portrait?: Buffer): Promise<void> {
  await page.getByTestId("hq-contact-new").click();
  await page.getByTestId("hq-contact-name").fill(name);
  await page.getByTestId("hq-contact-role").fill(role);
  if (portrait) {
    await page.getByTestId("hq-contact-portrait-input").setInputFiles({
      name: "portrait.jpg",
      mimeType: "image/jpeg",
      buffer: portrait,
    });
  }
  await page.getByTestId("hq-contact-save").click();
  await expect(page.getByTestId("hq-contact-row").filter({ hasText: name })).toBeVisible();
}

const gallery = (page: Page) =>
  page.getByRole("radiogroup", { name: "Select your primary HQ contact" });

test("your own contact, chosen, with the Generals off: the only face HQ shows", async ({ page }) => {
  await signIn(page);
  await page.goto(`${app.base}${settingsPath("ai-hq", "hq-contact")}`);
  await expect(page.getByTestId("hq-contacts-editor")).toBeVisible();
  await expect(page.getByTestId("hq-generals-switch")).toHaveAttribute("aria-checked", "true");
  await create(page, "Mia Keller", "Operations assistant", PORTRAIT);
  await create(page, "Sam", "Project coordinator");

  const mia = gallery(page).locator('[data-key^="c-mia"]');
  await mia.click();
  await expect(mia).toHaveAttribute("aria-checked", "true");

  await page.getByTestId("hq-generals-switch").click();
  await expect(page.getByTestId("hq-generals-switch")).toHaveAttribute("aria-checked", "false");
  await expect(gallery(page).getByTestId("hq-card")).toHaveCount(4);
  const keys = await gallery(page)
    .getByTestId("hq-card")
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.key ?? ""));
  expect(keys[0]).toBe("random");
  expect(keys.at(-1)).toBe("off");
  expect(keys.slice(1, -1)).toHaveLength(2);
  expect(keys.slice(1, -1).every((k) => k.startsWith("c-"))).toBe(true);

  await page.goto(`${app.base}${DASHBOARD_PATH}`);
  const card = page.getByTestId("hq-primary-contact");
  await expect(card).toHaveAttribute("data-contact", /^c-mia/);
  await expect(card).toContainText("Mia Keller");
  const face = card.locator("img, video").first();
  await expect(face).toHaveAttribute("data-contact", /^c-mia/);
  // A portrait-only contact renders an <img>; one with a loop a <video> whose poster is the portrait.
  const url = await face.evaluate((el) =>
    el instanceof HTMLVideoElement ? el.poster : (el as HTMLImageElement).getAttribute("src"),
  );
  const path = new URL(url ?? "", app.base).pathname;
  expect(path).toMatch(/^\/brand\/[0-9a-f]+\/hq\/c-mia[^/]*\/portrait\.jpg$/);
  // The served file is the uploaded image.
  const served = await page.request.get(`${app.base}${path}`);
  expect(served.status()).toBe(200);
  expect(served.headers()["content-type"]).toBe("image/jpeg");
  expect(Buffer.from(await served.body()).equals(PORTRAIT)).toBe(true);
});

test("removing the chosen contact leaves HQ Off, never another contact", async ({ page }) => {
  await signIn(page);
  await page.goto(`${app.base}${settingsPath("ai-hq", "hq-contact")}`);
  const row = page.getByTestId("hq-contact-row").filter({ hasText: "Mia Keller" });
  await row.getByTestId("hq-contact-remove").click();
  await page.getByTestId("hq-contact-remove-confirm").click();
  await expect(page.getByTestId("hq-contact-row")).toHaveCount(1);
  await expect(gallery(page).locator('[data-key="off"]')).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("hq-contact-removed")).toBeVisible();

  await page.goto(`${app.base}${DASHBOARD_PATH}`);
  const card = page.getByTestId("hq-primary-contact");
  await expect(card).toContainText("No HQ contact");
  await expect(card.locator("video, img")).toHaveCount(0);
});
