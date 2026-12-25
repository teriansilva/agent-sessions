/** Settings → About → Edition's layout states in a real browser, phone and desktop (#2858): the two
 *  choices sit side by side on a desktop and stack on a phone, every control is a full touch target,
 *  the switch back from a customised brand asks first with its Switch button on screen and Cancel sends
 *  nothing, a locked switch offers nothing, and a refusal says why. The switch itself runs against
 *  the real app in `appmode-edition-switch.spec.ts`. */
import { expect, test, type Page } from "@playwright/test";

import { STOCK_BRAND } from "../src/app/brand";
import { settingsPath } from "../src/routes/settingsTabs";
import { TOUCH_FLOOR } from "./touchTarget";

type View = {
  edition: "battlelab" | "whitelabel";
  source: "environment" | "setting" | "default";
  locked: "environment" | "pack" | null;
  customised: boolean;
  renamed: boolean;
};

async function mock(page: Page, view: View, put?: (body: unknown) => { status: number; json: unknown }) {
  const brand =
    view.edition === "whitelabel" && view.renamed
      ? { ...STOCK_BRAND, edition: "whitelabel", name: "Northwind Ops", short_name: "Northwind" }
      : { ...STOCK_BRAND, edition: view.edition };
  const sent: unknown[] = [];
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
  await page.route("**/api/brand/services", (r) =>
    r.fulfill({ json: { edition: view.edition, services: [], trust_note: false } }),
  );
  await page.route("**/api/brand/edition", (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: view });
    const body = r.request().postDataJSON();
    sent.push(body);
    const answer = put?.(body) ?? { status: 200, json: { edition: { ...view, ...body }, brand } };
    return r.fulfill({ status: answer.status, json: answer.json });
  });
  return sent;
}

const radio = (page: Page, edition: string) => page.getByTestId(`edition-${edition}`);

test("the two choices are full touch targets, side by side on a desktop, stacked on a phone", async ({ page }) => {
  await mock(page, { edition: "battlelab", source: "default", locked: null, customised: false, renamed: false });
  await page.goto(settingsPath("about"));
  const a = await radio(page, "battlelab").boundingBox();
  const b = await radio(page, "whitelabel").boundingBox();
  expect(a && b, "both choices are laid out").toBeTruthy();
  expect(a!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  expect(b!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  const phone = (page.viewportSize()?.width ?? 1280) < 600;
  if (phone) expect(b!.y).toBeGreaterThanOrEqual(a!.y + a!.height - 1);
  else expect(Math.abs(b!.y - a!.y)).toBeLessThanOrEqual(1);
  // Nothing in the card runs past the viewport's right edge.
  const card = await page.getByTestId("about-edition").boundingBox();
  expect(card!.x + card!.width).toBeLessThanOrEqual((page.viewportSize()?.width ?? 0) + 1);
  // The card sits between About and Services.
  const services = await page.getByTestId("about-services").boundingBox();
  expect(services!.y).toBeGreaterThan(card!.y);
});

test("switching a customised brand back asks first, its Switch button on screen; Cancel sends nothing", async ({ page }) => {
  const sent = await mock(page, { edition: "whitelabel", source: "setting", locked: null, customised: true, renamed: true });
  await page.goto(settingsPath("about"));
  await radio(page, "battlelab").click();
  const dialog = page.getByTestId("edition-confirm");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Your brand (Northwind Ops) stays saved");
  await expect(page.getByTestId("edition-confirm-go")).toBeInViewport();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(radio(page, "whitelabel")).toHaveAttribute("aria-checked", "true");
  await expect(radio(page, "battlelab")).toBeFocused();
  expect(sent).toEqual([]);
});

test("a switch the environment sets offers nothing and says where to change it", async ({ page }) => {
  const sent = await mock(page, { edition: "whitelabel", source: "environment", locked: "environment", customised: false, renamed: false });
  await page.goto(settingsPath("about"));
  await expect(page.getByTestId("edition-locked")).toContainText("AGENT_SESSIONS_EDITION");
  await expect(page.getByTestId("about-edition")).not.toContainText("switch at any time");
  await expect(radio(page, "battlelab")).toBeDisabled();
  await expect(radio(page, "whitelabel")).toBeDisabled();
  await radio(page, "battlelab").click({ force: true });
  expect(sent).toEqual([]);
});

test("a refused switch says why and keeps the current edition", async ({ page }) => {
  await mock(page, { edition: "battlelab", source: "default", locked: null, customised: false, renamed: false }, () => ({
    status: 422,
    json: { detail: { field: "edition", message: "the brand pack is invalid" } },
  }));
  await page.goto(settingsPath("about"));
  await radio(page, "whitelabel").click();
  await expect(page.getByTestId("edition-status").getByRole("alert")).toContainText(
    "The edition wasn't switched: the brand pack is invalid",
  );
  await expect(radio(page, "battlelab")).toHaveAttribute("aria-checked", "true");
});
