/** Settings → AI → HQ connectors: what a calendar account holds (#2881, #3039). HQ uses all of it, so
 *  there is nothing to pick. The API is mocked; the server's own rules are pinned in
 *  tests/test_hq_calendar.py. SHOTS=<dir> writes the pictures of every state. */
import { expect, test, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { DISCLOSURE } from "./connectorsFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const MANIFEST = {
  id: "calendar",
  label: "Calendar and contacts",
  publisher: "battlelab",
  version: "1",
  category: "calendar",
  adapter: "caldav",
  origin_mode: "operator",
  fixed_origin: null,
  auth: { kind: "basic", scopes: ["app-password"] },
  capabilities: { read: ["events", "contacts"] },
  setup: "Create an app password in Nextcloud.",
};
const ROWS = [
  { path: "calendars/personal", name: "Personal", write: true, shared: false },
  { path: "calendars/viewings", name: "Viewings", write: true, shared: false },
  { path: "calendars/office", name: "Office", write: true, shared: true },
  { path: "calendars/holidays", name: "Public holidays", write: false, shared: false },
  { path: "books/contacts", name: "Contacts", write: true, shared: false },
  { path: "books/long", name: "Tenants, owners and everyone who ever asked about a flat in Elm Street", write: true, shared: true },
];
type Over = { status?: string; change?: boolean; rows?: typeof ROWS };

async function mock(page: Page, over: Over = {}) {
  const srv = {
    status: over.status ?? "ready",
    rows: over.rows ?? ROWS,
    fail: false,
    hold: null as Promise<void> | null,
  };
  const ready = () => srv.status === "ready";
  const view = () => ({
    id: "c_cal",
    manifest_id: "calendar",
    origin: "https://cloud.example.com",
    status: srv.status,
    token_set: true,
    account: "jordan",
    generation: 3,
    tested_generation: ready() ? 3 : null,
    tested: ready() ? { login: "jordan", repos: srv.rows.length, at: 1 } : null,
    last_test: null,
    enabled: { read: ready() },
    may_change: over.change ?? true,
    created_at: 1,
  });
  await mockShell(page);
  await page.route(/\/api\/connectors(\/.*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const at = `${req.method()} ${new URL(req.url()).pathname.replace(/^.*\/api\/connectors/, "")}`;
    if (at === "GET ")
      return route.fulfill({
        json: { catalog: [MANIFEST], instances: [view()], disclosure: DISCLOSURE },
      });
    if (at === "GET /instances/c_cal/collections") {
      if (srv.hold) await srv.hold;
      return srv.fail
        ? route.fulfill({
            status: 502,
            json: { detail: "the server did not answer in time", code: "timeout" },
          })
        : route.fulfill({ json: { collections: srv.rows } });
    }
    return route.fulfill({ status: 404, json: { detail: at } });
  });
  await page.goto(settingsPath("ai-hq-connectors"));
  await expect(page.getByTestId("connectors-catalog")).toBeVisible();
  return srv;
}

const area = (page: Page) => page.getByTestId("connector-collections");
const row = (page: Page, name: string) => area(page).getByRole("listitem").filter({ hasText: name });

async function shot(page: Page, name: string) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
  if ((page.viewportSize()?.width ?? 1280) <= 800)
    for (const b of await area(page).locator("label, button").all())
      expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  if (!process.env.SHOTS) return;
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width, height: 2600 });
  for (const theme of ["dark", "light"]) {
    await page.evaluate((v) => (document.documentElement.dataset.theme = v), theme);
    await page
      .getByTestId("connector-card")
      .screenshot({ path: `${process.env.SHOTS}/${name}-${theme}-${test.info().project.name}.png` });
  }
  await page.setViewportSize(size);
}

test("every calendar and address book is named, with nothing to pick", async ({ page }) => {
  await mock(page);
  await expect(area(page)).toContainText("These belong to the account “jordan”.");
  await expect(area(page)).toContainText("HQ reads all of these and changes what the server lets this account change.");
  await expect(area(page)).toContainText("goes to your AI provider");
  for (const r of ROWS) await expect(row(page, r.name)).toBeVisible();
  await expect(area(page).getByRole("checkbox")).toHaveCount(0);
  await expect(row(page, "Office")).toContainText("shared: others see what HQ adds");
  await expect(row(page, "Personal")).not.toContainText("shared");
  await expect(row(page, "Public holidays")).toContainText("read-only on the server");
  await shot(page, "calendars");
});

test("loading and a failure say so, and never look like an empty account", async ({ page }) => {
  let go = () => {};
  const srv = await mock(page);
  srv.hold = new Promise((r) => (go = r));
  srv.fail = true;
  await page.reload();
  await expect(area(page)).toContainText("Loading your calendars…");
  go();
  srv.hold = null;
  await expect(area(page).getByRole("alert")).toHaveText("the server did not answer in time");
  await expect(area(page)).not.toContainText("The account has no");
  await shot(page, "calendars-failed");
  srv.fail = false;
  await area(page).getByRole("button", { name: "Try again" }).click();
  await expect(row(page, "Viewings")).toBeVisible();
  await expect(area(page).getByRole("alert")).toHaveCount(0);
});

test("with reading alone nothing says HQ changes", async ({ page }) => {
  await mock(page, { change: false, rows: ROWS.filter((r) => r.path.startsWith("calendars/")) });
  await expect(row(page, "Viewings")).toBeVisible();
  await expect(area(page)).not.toContainText("changes");
  await expect(area(page)).toContainText("The account has no address books.");
});

test("no list before a passed test", async ({ page }) => {
  await mock(page, { status: "needs_test" });
  await expect(page.getByTestId("connector-card")).toBeVisible();
  await expect(area(page)).toHaveCount(0);
});
