/** Settings → AI → HQ connectors: where HQ may file in a Nextcloud (#2875). The API is mocked; the
 *  server's own rules are pinned in tests/test_hq_storage.py. SHOTS=<dir> writes the pictures of
 *  every state. */
import { expect, test, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { DISCLOSURE } from "./connectorsFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const MANIFEST = {
  id: "nextcloud",
  label: "Nextcloud",
  publisher: "battlelab",
  version: "1",
  category: "storage",
  adapter: "nextcloud",
  origin_mode: "operator",
  fixed_origin: null,
  auth: { kind: "basic", scopes: ["app-password"] },
  capabilities: { read: ["folders", "files"] },
  setup: "Create an app password in Nextcloud.",
};
/** path → shared itself. A folder in a shared one is shared, as the server says. */
const TREE: Record<string, boolean> = {
  Documents: false,
  "Documents/Accounting": false,
  "Documents/Contracts": false,
  Photos: false,
  Rental: true,
  "Rental/Invoices": false,
  "Rental/A very long folder name that a phone has to break somewhere, 2026-2027": false,
};
const under = (p: string) => p.split("/").slice(0, -1).join("/");
const isShared = (p: string): boolean => p !== "" && (TREE[p] || isShared(under(p)));

type Over = { status?: string; chosen?: string[] | null };

async function mock(page: Page, over: Over = {}) {
  const srv = {
    status: over.status ?? "ready",
    chosen: over.chosen === undefined ? [] : over.chosen,
    saves: [] as unknown[],
    fail: 0,
    failSave: false,
    hold: null as Promise<void> | null,
  };
  const ready = () => srv.status === "ready";
  const view = () => ({
    id: "c_cloud",
    manifest_id: "nextcloud",
    origin: "https://cloud.example.com",
    status: srv.status,
    token_set: true,
    account: "jordan",
    generation: 3,
    tested_generation: ready() ? 3 : null,
    tested: ready() ? { login: "jordan", repos: 12, at: 1 } : null,
    last_test: null,
    enabled: { read: ready() },
    ...(srv.chosen ? { write_folders: srv.chosen } : {}),
    created_at: 1,
  });
  await mockShell(page);
  await page.route(/\/api\/connectors(\/.*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const at = `${req.method()} ${url.pathname.replace(/^.*\/api\/connectors/, "")}`;
    if (at === "GET ")
      return route.fulfill({
        json: { catalog: [MANIFEST], instances: [view()], disclosure: DISCLOSURE },
      });
    if (at === "GET /instances/c_cloud/write-folders") {
      if (srv.hold) await srv.hold;
      if (srv.fail > 0) {
        srv.fail -= 1;
        return route.fulfill({
          status: 502,
          json: { detail: "the server did not answer in time", code: "timeout" },
        });
      }
      const path = url.searchParams.get("path");
      if (path === null)
        return route.fulfill({
          json: {
            chosen: srv.chosen!.map((p) => ({ path: p, gone: !(p in TREE), shared: isShared(p) })),
          },
        });
      const folders = Object.keys(TREE)
        .filter((p) => under(p) === path)
        .map((p) => ({ path: p, name: p.split("/").at(-1), shared: isShared(p) }));
      return route.fulfill({ json: { path, shared: isShared(path), folders, complete: true } });
    }
    if (at === "PUT /instances/c_cloud/write-folders") {
      if (srv.failSave)
        return route.fulfill({
          status: 422,
          json: { detail: "that folder isn't in the account; reload the list", code: "x" },
        });
      const body = req.postDataJSON();
      srv.saves.push(body);
      srv.chosen = body.folders;
      return route.fulfill({ json: view() });
    }
    return route.fulfill({ status: 404, json: { detail: at } });
  });
  await page.goto(settingsPath("ai-hq-connectors"));
  await expect(page.getByTestId("connectors-catalog")).toBeVisible();
  return srv;
}

const box = (page: Page) => page.getByTestId("connector-write-folders");
const button = (page: Page, name: string) => box(page).getByRole("button", { name, exact: true });

async function shot(page: Page, name: string) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
  if ((page.viewportSize()?.width ?? 1280) <= 800)
    for (const b of await box(page).getByRole("button").all())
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

test("nothing is chosen at first; a folder is opened, chosen and removed, by keyboard too", async ({ page }) => {
  const srv = await mock(page);
  await expect(box(page)).toContainText("Files land in the account “jordan”.");
  await expect(box(page)).toContainText("HQ can’t file anything yet. Choose a folder.");
  await expect(box(page)).toContainText("has no way to delete");
  await expect(box(page).getByRole("button", { name: /^Let HQ file/ })).toHaveCount(0); // never the whole account
  await expect(button(page, "Back")).toHaveCount(0);
  await shot(page, "nothing-chosen");

  await button(page, "Open Documents").focus();
  await page.keyboard.press("Enter");
  const here = page.getByTestId("write-folders-here");
  await expect(here).toHaveText("Your files / Documents");
  await expect(here).toBeFocused();
  await button(page, "Open Accounting").click();
  await expect(box(page)).toContainText("No folders in here.");
  await shot(page, "empty-folder");
  await button(page, "Let HQ file into “Accounting”").press("Enter");
  await expect(box(page).getByRole("heading", { name: "Folders HQ may file into" })).toBeFocused();
  expect(srv.saves).toEqual([{ folders: ["Documents/Accounting"], generation: 3 }]);
  await expect(box(page)).toContainText("HQ may file here already.");
  await button(page, "Back").click();
  await expect(box(page).getByRole("listitem").filter({ hasText: "Accounting" }).last()).toContainText("added");
  await shot(page, "chosen");

  await button(page, "Remove Documents / Accounting").click();
  await expect(box(page)).toContainText("HQ can’t file anything yet.");
  expect(srv.saves[1]).toEqual({ folders: [], generation: 3 });
});

test("a shared folder says so before it is chosen, also from inside it", async ({ page }) => {
  const srv = await mock(page);
  const shared = "shared: others see what HQ files here";
  await expect(box(page).getByRole("listitem").filter({ hasText: "Rental" })).toContainText(shared);
  await expect(box(page).getByRole("listitem").filter({ hasText: "Photos" })).not.toContainText(shared);
  await button(page, "Open Rental").click();
  await expect(page.getByTestId("write-folders-here")).toContainText(shared);
  await expect(box(page).getByRole("listitem").filter({ hasText: "Invoices" })).toContainText(shared);
  await shot(page, "shared-before-choosing");
  srv.failSave = true;
  await button(page, "Let HQ file into “Rental”").click();
  await expect(box(page).getByRole("alert")).toHaveText("that folder isn't in the account; reload the list");
  srv.failSave = false;
  await button(page, "Let HQ file into “Rental”").click();
  await expect(button(page, "Remove Rental")).toBeVisible();
  await expect(box(page).getByRole("alert")).toHaveCount(0);
});

test("loading, a failure and a folder that is gone keep what was chosen removable", async ({ page }) => {
  let go = () => {};
  const srv = await mock(page, { chosen: ["Documents/Accounting", "Old papers"] });
  srv.hold = new Promise((r) => (go = r));
  srv.fail = 2; // the listing and the chosen folders' state
  await page.reload();
  await expect(box(page)).toContainText("Loading your folders…");
  await expect(button(page, "Remove Old papers")).toBeEnabled();
  await shot(page, "loading");
  go();
  srv.hold = null;
  await expect(box(page).getByRole("alert")).toHaveText("the server did not answer in time");
  await expect(button(page, "Remove Old papers")).toBeEnabled();
  await shot(page, "failed");
  await button(page, "Try again").click();
  await expect(box(page).getByRole("listitem").filter({ hasText: "Old papers" })).toContainText("not there any more");
  await expect(button(page, "Open Photos")).toBeVisible();
  await shot(page, "gone");
  await button(page, "Remove Old papers").click();
  await expect(button(page, "Remove Old papers")).toHaveCount(0);
  expect(srv.saves).toEqual([{ folders: ["Documents/Accounting"], generation: 3 }]);
});

for (const [why, over] of [
  ["before a passed test", { status: "untested" }],
  ["where writing isn't available", { chosen: null }],
] as [string, Over][])
  test(`no section ${why}`, async ({ page }) => {
    await mock(page, over);
    await expect(page.getByTestId("connector-card")).toBeVisible();
    await expect(box(page)).toHaveCount(0);
  });
