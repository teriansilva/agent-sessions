/** Settings → AI → HQ connectors: a connected Nextcloud is one HQ also files into (#2875), with one
 *  switch and nothing to choose. The API is mocked; the server's own rules are pinned in
 *  tests/test_hq_storage.py. */
import { expect, test } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { DISCLOSURE } from "./connectorsFixture";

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

test("one switch lets HQ read and file, with no folder to choose", async ({ page }) => {
  const sent: unknown[] = [];
  let read = false;
  const view = () => ({
    id: "c_cloud",
    manifest_id: "nextcloud",
    origin: "https://cloud.example.com",
    status: "ready",
    token_set: true,
    account: "jordan",
    generation: 3,
    tested_generation: 3,
    tested: { login: "jordan", repos: 12, at: 1 },
    last_test: null,
    enabled: { read },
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
    if (at === "POST /instances/c_cloud/capabilities") {
      sent.push(req.postDataJSON());
      read = req.postDataJSON().read;
      return route.fulfill({ json: view() });
    }
    return route.fulfill({ status: 404, json: { detail: at } });
  });
  await page.goto(settingsPath("ai-hq-connectors"));
  const card = page.getByTestId("connector-card");
  await expect(card).toContainText("anywhere the account “jordan” can");
  await expect(card.getByRole("button", { name: /folder/i })).toHaveCount(0);
  const toggle = card.getByLabel("Let HQ read and file through this connector");
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(sent).toEqual([{ read: true }]);
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
  if (process.env.SHOTS)
    await card.screenshot({ path: `${process.env.SHOTS}/card-${test.info().project.name}.png` });
});
