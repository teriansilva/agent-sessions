/** Settings → AI → HQ connectors, the mailbox (#2869, #3039): connect, test, and choose whose new mail
 *  wakes HQ, which reads every folder. In a real browser on desktop and a phone, against a stateful
 *  fake with the server's rules; the transport is pinned by `tests/test_connector_imap.py`. */
import { expect, test, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { DISCLOSURE } from "./connectorsFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const ORIGIN = "imaps://mail.example.com";
const MAILBOX = {
  id: "imap",
  label: "Mailbox",
  publisher: "battlelab",
  version: "1",
  category: "mail",
  adapter: "imap",
  origin_mode: "operator",
  fixed_origin: null,
  auth: { kind: "basic", scopes: ["app-password"] },
  capabilities: { read: ["mail_folders", "messages", "attachments"] },
  setup: "Enter your provider's IMAP server.",
};
const FOLDERS = [
  { name: "INBOX", label: "INBOX" },
  { name: "Entw&APw-rfe", label: "Entwürfe" },
  { name: "For HQ", label: "For HQ" },
];

async function mock(page: Page, over: { ready?: boolean; wake?: string[]; folders?: typeof FOLDERS; cut?: boolean } = {}) {
  const srv = {
    ready: over.ready ?? false,
    wake: over.wake ?? [],
    folders: over.folders ?? FOLDERS,
    added: over.ready ?? false,
    read: false,
    saves: [] as unknown[],
    lists: 0,
    failList: 0,
    failTest: false,
    hold: null as Promise<void> | null,
  };
  const view = () => ({
    id: "c_mail",
    manifest_id: "imap",
    origin: srv.ready ? ORIGIN : "",
    status: srv.ready ? "ready" : "needs_origin",
    token_set: srv.ready,
    account: srv.ready ? "jordan@example.com" : "",
    generation: 2,
    tested_generation: srv.ready ? 2 : null,
    tested: srv.ready ? { login: "jordan@example.com", repos: 34, at: 1 } : null,
    last_test: null,
    enabled: { read: srv.read },
    folders: srv.wake.map((name) => ({
      name,
      label: srv.folders.find((x) => x.name === name)?.label ?? name,
    })),
    created_at: 1,
  });
  await mockShell(page);
  await page.route(/\/api\/connectors(\/.*)?$/, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^.*\/api\/connectors/, "");
    const body = req.postData() ? JSON.parse(req.postData()!) : {};
    const at = `${req.method()} ${path.replace("/instances/c_mail", "/:id")}`;
    if (at === "GET ")
      return route.fulfill({
        json: { catalog: [MAILBOX], instances: srv.added ? [view()] : [], disclosure: DISCLOSURE },
      });
    if (at === "POST /instances") srv.added = true;
    else if (at === "PATCH /:id") srv.ready = !srv.failTest;
    else if (at === "POST /:id/test")
      return route.fulfill({
        json: srv.failTest
          ? { status: "failed", code: "rejected", detail: "the server rejected the account or password", generation: 2 }
          : { status: "ok", login: "jordan@example.com", repos: 34, generation: 2 },
      });
    else if (at === "POST /:id/capabilities") srv.read = body.read;
    else if (at === "GET /:id/folders") {
      srv.lists += 1;
      if (srv.hold) await srv.hold;
      if (srv.failList-- > 0)
        return route.fulfill({
          status: 502,
          json: { detail: "the server did not answer in time", code: "timeout" },
        });
      return route.fulfill({ json: { folders: srv.folders, cut: over.cut ?? false } });
    } else if (at === "PUT /:id/folders") {
      srv.saves.push(body);
      srv.wake = body.wake;
    } else return route.fulfill({ status: 404, json: { detail: at } });
    return route.fulfill({ status: at === "POST /instances" ? 201 : 200, json: view() });
  });
  await page.goto(settingsPath("ai-hq-connectors"));
  await expect(page.getByTestId("connectors-catalog")).toBeVisible();
  return srv;
}

const box = (page: Page) => page.getByTestId("connector-folders");
const wakes = (page: Page, folder: string) =>
  box(page).getByRole("checkbox", { name: `New mail in ${folder} wakes HQ`, exact: true });

async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width, height: 2600 });
  await page
    .getByTestId("connector-card")
    .screenshot({ path: `${process.env.SHOTS}/${name}-${test.info().project.name}.png` });
  await page.setViewportSize(size);
}

async function fits(page: Page) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
  if ((page.viewportSize()?.width ?? 1280) > 800) return;
  for (const row of await box(page).locator("label").all())
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
}

test("connect a mailbox, choose whose new mail wakes HQ, and let HQ read", async ({ page }) => {
  const srv = await mock(page);
  await expect(page.getByTestId("connectors-catalog")).toContainText("mail folders · mail · attachments");
  await page.getByRole("button", { name: "Add Mailbox" }).click();
  const c = page.getByTestId("connector-card");
  await expect(c.getByLabel("Address", { exact: true })).toHaveAttribute("placeholder", ORIGIN);
  await expect(box(page)).toHaveCount(0); // nothing to choose before a test passed
  await c.getByLabel("Address", { exact: true }).fill(ORIGIN);
  await c.getByLabel("Account").fill("jordan@example.com");
  await c.getByLabel("App password").fill("app-password-123456");
  await c.getByRole("button", { name: "Save and test" }).click();
  await expect(c.getByTestId("connector-tested")).toHaveText("Signed in as jordan@example.com · 34 folders");

  await expect(box(page)).toContainText("HQ reads every folder of this mailbox.");
  await expect(box(page)).toContainText("goes to your AI provider");
  await expect(box(page).getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(box(page).getByRole("checkbox")).toHaveCount(3);
  await box(page).getByText("Entwürfe", { exact: true }).click();
  await expect(wakes(page, "Entwürfe")).toBeChecked();
  await wakes(page, "INBOX").focus();
  await page.keyboard.press("Space");
  await expect(wakes(page, "INBOX")).toBeChecked();
  expect(srv.saves).toEqual([
    { wake: ["Entw&APw-rfe"], generation: 2 },
    { wake: ["Entw&APw-rfe", "INBOX"], generation: 2 },
  ]);
  await fits(page);
  await shot(page, "mailbox");

  await c.getByRole("checkbox", { name: "Let HQ read through this connector" }).check();
  await expect(c.getByTestId("connector-status")).toHaveText("HQ reads through it");
});

test("the folder list loads, fails and is tried again; one that is gone can still be switched off", async ({ page }) => {
  let go = () => {};
  const srv = await mock(page, { ready: true, wake: ["Old"] });
  srv.hold = new Promise((r) => (go = r));
  srv.failList = 1;
  await page.reload();
  await expect(box(page)).toContainText("Reading the folder list…");
  await expect(wakes(page, "Old")).toBeChecked(); // what is saved shows meanwhile
  go();
  srv.hold = null;
  await expect(box(page).getByRole("alert")).toHaveText("the server did not answer in time");
  await shot(page, "mailbox-failed");
  await box(page).getByRole("button", { name: "Try again" }).click();
  await expect(box(page)).toContainText("Old · no longer in the mailbox");
  await expect(box(page).getByRole("checkbox")).toHaveCount(4);
  await wakes(page, "Old").uncheck();
  await expect(box(page).getByRole("checkbox")).toHaveCount(3);
  expect(srv.saves).toEqual([{ wake: [], generation: 2 }]);
  await fits(page);
});

test("a long list starts short, with the folders that wake HQ first, and says when it was cut", async ({ page }) => {
  const many = Array.from({ length: 300 }, (_, i) => ({ name: `Project ${i + 1}`, label: `Project ${i + 1}` }));
  await mock(page, { ready: true, folders: many, wake: ["Project 200"], cut: true });
  await expect(box(page).getByRole("checkbox")).toHaveCount(8);
  await expect(box(page).getByRole("checkbox").first()).toHaveAccessibleName("New mail in Project 200 wakes HQ");
  await expect(box(page)).not.toContainText("more folders than fit");
  await shot(page, "mailbox-long");
  await box(page).getByRole("button", { name: "Show all 300 folders" }).click();
  await expect(box(page).getByRole("checkbox")).toHaveCount(300);
  await expect(box(page)).toContainText("This mailbox has more folders than fit here.");
});

test("a mailbox without folders and a rejected password say so", async ({ page }) => {
  const srv = await mock(page, { ready: true, folders: [] });
  await expect(box(page)).toContainText("This mailbox has no folders.");
  srv.failTest = true;
  await page.getByRole("button", { name: "Test again" }).click();
  await expect(page.getByTestId("connector-test-failed")).toHaveText("the server rejected the account or password");
});
