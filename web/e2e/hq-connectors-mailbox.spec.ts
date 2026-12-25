/** Settings → AI → HQ connectors, the mailbox (#2869): connect, test, tick the folders HQ may read,
 *  in a real browser on desktop and a phone, against a stateful fake with the server's rules. The
 *  shipped catalog does not offer a mailbox until the Commander approved it; the transport is
 *  pinned by `tests/test_connector_imap.py`. */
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

type Tick = { name: string; wake: boolean };

async function mock(page: Page, over: { ready?: boolean; ticked?: Tick[]; folders?: typeof FOLDERS } = {}) {
  const srv = {
    ready: over.ready ?? false,
    ticked: over.ticked ?? [],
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
    folders: srv.ticked.map((f) => ({
      ...f,
      label: FOLDERS.find((x) => x.name === f.name)?.label ?? f.name,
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
      return route.fulfill({ json: { folders: srv.folders } });
    } else if (at === "PUT /:id/folders") {
      srv.saves.push(body);
      srv.ticked = body.folders;
    } else return route.fulfill({ status: 404, json: { detail: at } });
    return route.fulfill({ status: at === "POST /instances" ? 201 : 200, json: view() });
  });
  await page.goto(settingsPath("ai-hq-connectors"));
  await expect(page.getByTestId("connectors-catalog")).toBeVisible();
  return srv;
}

const box = (page: Page) => page.getByTestId("connector-folders");

async function fits(page: Page) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
  if ((page.viewportSize()?.width ?? 1280) > 800) return;
  for (const row of await box(page).locator("label").all())
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
}

test("connect a mailbox, tick one folder, and let HQ read", async ({ page }) => {
  const srv = await mock(page);
  await expect(page.getByTestId("connectors-catalog")).toContainText("mail folders · mail · attachments");
  await page.getByRole("button", { name: "Add Mailbox" }).click();
  const c = page.getByTestId("connector-card");
  await expect(c.getByLabel("Address", { exact: true })).toHaveAttribute("placeholder", ORIGIN);
  await expect(box(page)).toHaveCount(0); // nothing to tick before a test passed
  await c.getByLabel("Address", { exact: true }).fill(ORIGIN);
  await c.getByLabel("Account").fill("jordan@example.com");
  await c.getByLabel("App password").fill("app-password-123456");
  await c.getByRole("button", { name: "Save and test" }).click();
  await expect(c.getByTestId("connector-tested")).toHaveText("Signed in as jordan@example.com · 34 folders");

  await expect(box(page)).toContainText("Pick one folder made for HQ, not the whole inbox.");
  await expect(box(page)).toContainText("No folder is ticked, so HQ reads no mail.");
  for (const f of ["INBOX", "Entwürfe", "For HQ"])
    await expect(box(page).getByRole("checkbox", { name: f })).not.toBeChecked();
  await box(page).getByText("For HQ", { exact: true }).click();
  await expect(box(page).getByRole("checkbox", { name: "For HQ", exact: true })).toBeChecked();
  await expect(box(page)).toContainText("goes to your AI provider");
  expect(srv.saves).toEqual([{ folders: [{ name: "For HQ", wake: false }], generation: 2 }]);
  // New mail wakes HQ only where the Commander ticks that too, folder by folder.
  const wake = box(page).getByRole("checkbox", { name: "New mail in For HQ wakes HQ" });
  await expect(wake).not.toBeChecked();
  await wake.check();
  await expect(wake).toBeChecked();
  expect(srv.saves[1]).toEqual({ folders: [{ name: "For HQ", wake: true }], generation: 2 });
  await fits(page);
  if (process.env.SHOTS)
    await c.screenshot({ path: `${process.env.SHOTS}/mailbox-${test.info().project.name}.png` });

  await c.getByRole("checkbox", { name: "Let HQ read through this connector" }).check();
  await expect(c.getByTestId("connector-status")).toHaveText("HQ reads through it");
});

test("the folder list loads, fails and is tried again; a tick it no longer lists stays removable", async ({ page }) => {
  let go = () => {};
  const srv = await mock(page, { ready: true, ticked: [{ name: "Old", wake: true }, { name: "For HQ", wake: false }] });
  srv.hold = new Promise((r) => (go = r));
  srv.failList = 1;
  await page.reload();
  await expect(box(page)).toContainText("Reading the folder list…");
  await expect(box(page).getByRole("checkbox", { name: "Old", exact: true })).toBeChecked(); // saved ticks show meanwhile
  go();
  srv.hold = null;
  await expect(box(page).getByRole("alert")).toHaveText("the server did not answer in time");
  await box(page).getByRole("button", { name: "Try again" }).click();
  await expect(box(page).getByRole("checkbox")).toHaveCount(4 + 2); // two are ticked, each with its wake tick
  await expect(box(page).getByRole("checkbox", { name: "New mail in Old wakes HQ" })).toBeChecked();
  await expect(box(page)).toContainText("Old · no longer in the mailbox");
  await box(page).getByRole("checkbox", { name: /^Old/ }).uncheck();
  await expect(box(page).getByRole("checkbox")).toHaveCount(3 + 1);
  expect(srv.saves).toEqual([{ folders: [{ name: "For HQ", wake: false }], generation: 2 }]);
  await fits(page);
});

test("a mailbox without folders and a rejected password say so", async ({ page }) => {
  const srv = await mock(page, { ready: true, folders: [] });
  await expect(box(page)).toContainText("This mailbox has no folders.");
  srv.failTest = true;
  await page.getByRole("button", { name: "Test again" }).click();
  await expect(page.getByTestId("connector-test-failed")).toHaveText("the server rejected the account or password");
});
