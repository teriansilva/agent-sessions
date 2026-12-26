/** Settings → AI → HQ connectors: which calendars and address books HQ reads and changes (#2881).
 *  The API is mocked; the server's own rules are pinned in tests/test_hq_calendar.py. SHOTS=<dir>
 *  writes the pictures of every state. */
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
type Pick = { path: string; name?: string; write: boolean };
type Over = { status?: string; picked?: Pick[]; change?: boolean; rows?: typeof ROWS };

async function mock(page: Page, over: Over = {}) {
  const srv = {
    status: over.status ?? "ready",
    picked: over.picked ?? [],
    rows: over.rows ?? ROWS,
    saves: [] as unknown[],
    fail: false,
    failSave: false,
    hold: null as Promise<void> | null,
  };
  const ready = () => srv.status === "ready";
  const named = (p: Pick) => ({
    ...p,
    name: p.name ?? ROWS.find((r) => r.path === p.path)?.name ?? p.path,
  });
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
    collections: srv.picked.map(named),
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
    if (at === "PUT /instances/c_cal/collections") {
      if (srv.failSave)
        return route.fulfill({
          status: 422,
          json: { detail: "the server lets this account only read that one", code: "read_only" },
        });
      const body = req.postDataJSON();
      srv.saves.push(body);
      srv.picked = body.collections;
      return route.fulfill({ json: view() });
    }
    return route.fulfill({ status: 404, json: { detail: at } });
  });
  await page.goto(settingsPath("ai-hq-connectors"));
  await expect(page.getByTestId("connectors-catalog")).toBeVisible();
  return srv;
}

const area = (page: Page) => page.getByTestId("connector-collections");
const tick = (page: Page, name: string) => area(page).getByRole("checkbox", { name, exact: true });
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

test("nothing is picked at first; reading and changing are two boxes, by keyboard too", async ({ page }) => {
  const srv = await mock(page);
  await expect(area(page)).toContainText("These belong to the account “jordan”.");
  await expect(area(page)).toContainText("HQ sees nothing yet.");
  await expect(area(page)).toContainText("goes to your AI provider");
  await expect(area(page).getByRole("checkbox", { checked: true })).toHaveCount(0);
  await shot(page, "nothing-picked");

  await tick(page, "HQ reads Personal").focus();
  await page.keyboard.press("Space");
  await expect(tick(page, "HQ reads Personal")).toBeChecked();
  await expect(tick(page, "HQ changes Personal")).not.toBeChecked();
  await tick(page, "HQ changes Viewings").click(); // changing needs reading: both
  await expect(tick(page, "HQ reads Viewings")).toBeChecked();
  await expect(area(page)).not.toContainText("HQ sees nothing yet.");
  await shot(page, "picked");
  await tick(page, "HQ changes Viewings").click();
  await expect(tick(page, "HQ changes Viewings")).not.toBeChecked();
  await expect(tick(page, "HQ reads Viewings")).toBeChecked();
  await tick(page, "HQ reads Personal").click();
  await expect(tick(page, "HQ reads Personal")).not.toBeChecked();
  const personal = { path: "calendars/personal", write: false };
  const viewings = (write: boolean) => ({ path: "calendars/viewings", write });
  expect(srv.saves).toEqual([
    { collections: [personal], generation: 3 },
    { collections: [personal, viewings(true)], generation: 3 },
    { collections: [personal, viewings(false)], generation: 3 },
    { collections: [viewings(false)], generation: 3 },
  ]);
});

test("shared and read-only ones say so; a refused choice is told and not shown as made", async ({ page }) => {
  const srv = await mock(page);
  await expect(row(page, "Office")).toContainText("shared: others see what HQ adds");
  await expect(row(page, "Personal")).not.toContainText("shared");
  await expect(row(page, "Public holidays")).toContainText("read-only on the server");
  await expect(tick(page, "HQ changes Public holidays")).toBeDisabled();
  await expect(tick(page, "HQ reads Public holidays")).toBeEnabled();
  srv.failSave = true;
  await tick(page, "HQ changes Office").click();
  await expect(area(page).getByRole("alert")).toHaveText("the server lets this account only read that one");
  await expect(tick(page, "HQ changes Office")).not.toBeChecked();
});

test("loading, a failure and one that is gone keep what was picked removable", async ({ page }) => {
  let go = () => {};
  const srv = await mock(page, {
    picked: [
      { path: "calendars/viewings", write: true },
      { path: "calendars/old", name: "Old flat", write: true },
    ],
  });
  srv.hold = new Promise((r) => (go = r));
  srv.fail = true;
  await page.reload();
  await expect(area(page)).toContainText("Loading your calendars…");
  await expect(tick(page, "HQ reads Old flat")).toBeEnabled();
  await shot(page, "loading");
  go();
  srv.hold = null;
  await expect(area(page).getByRole("alert")).toHaveText("the server did not answer in time");
  await expect(tick(page, "HQ changes Viewings")).toBeEnabled();
  await shot(page, "failed");
  srv.fail = false;
  await area(page).getByRole("button", { name: "Try again" }).click();
  await expect(row(page, "Old flat")).toContainText("not there any more");
  await expect(tick(page, "HQ changes Old flat")).toHaveCount(0);
  await shot(page, "gone");
  await tick(page, "HQ reads Old flat").click();
  await expect(row(page, "Old flat")).toHaveCount(0);
  expect(srv.saves).toEqual([{ collections: [{ path: "calendars/viewings", write: true }], generation: 3 }]);
});

test("with reading alone there is nothing to let HQ change", async ({ page }) => {
  await mock(page, { change: false, rows: ROWS.filter((r) => r.path.startsWith("calendars/")) });
  await expect(tick(page, "HQ reads Viewings")).toBeVisible();
  await expect(area(page).getByRole("checkbox", { name: /^HQ changes/ })).toHaveCount(0);
  await expect(area(page)).not.toContainText("adds and changes");
  await expect(area(page)).toContainText("The account has no address books.");
  await shot(page, "reading-only");
});

test("no list before a passed test", async ({ page }) => {
  await mock(page, { status: "needs_test" });
  await expect(page.getByTestId("connector-card")).toBeVisible();
  await expect(area(page)).toHaveCount(0);
});
