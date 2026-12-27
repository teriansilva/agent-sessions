/** Settings → AI → HQ → Websites (#2909), in a real browser on desktop and phone: not there at all
 *  while the server's version doesn't offer HQ's browser; off, it says what turning it on means and
 *  what is downloaded; on, it shows the download, then that the browser is ready; what this computer
 *  lacks, a failed download and a changed password each say what to do. Nothing is cut off or
 *  scrolls sideways, and every control is a 44 px target. Screenshots go to the test's output dir. */
import { expect, test, type Page } from "@playwright/test";

import { mockShell } from "./callFixture";
import { animationsSettled } from "./nightjarShell";

const SIZE = 131_970_436;
const browser = (over: object = {}) => ({
  version: "159.0.8154.112", state: "none", size: SIZE, done: 0, error: "", ...over,
});

async function websites(page: Page, first: object = {}, after: object[] = []) {
  const writes: unknown[] = [];
  let now: Record<string, unknown> = {
    approved: true, enabled: false, state: "off", revision: 3, unreadable: false, blocked: "",
    browser: browser(), ...first,
  };
  await mockShell(page);
  await page.route("**/api/hq/websites", async (r) => {
    if (r.request().method() === "GET") {
      if (writes.length && after.length) now = { ...now, browser: after.shift() };
      return r.fulfill({ json: now });
    }
    const body = r.request().postDataJSON() as { revision: number; enabled: boolean };
    writes.push(body);
    if (body.revision !== now.revision)
      return r.fulfill({ status: 409, json: { detail: "changed elsewhere" } });
    now = {
      ...now, enabled: body.enabled, state: body.enabled ? "on" : "off", revision: body.revision + 1,
      browser: body.enabled && after.length ? after.shift() : now.browser,
    };
    return r.fulfill({ json: now });
  });
  return writes;
}

async function open(page: Page, theme = "dark") {
  await page.goto("/settings/ai-hq#hq-websites-h");
  await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
  const section = page.getByTestId("hq-websites");
  await section.scrollIntoViewIfNeeded();
  return section;
}

async function fits(page: Page) {
  await animationsSettled(page);
  const bad = await page.getByTestId("hq-websites").evaluate((root) => {
    const out: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>("button, label, p, h2")) {
      const r = el.getBoundingClientRect();
      if (el.matches("button, label") && r.height < 43.99) out.push(`${el.textContent} ${r.height}`);
      if (r.right > document.documentElement.clientWidth + 0.5) out.push(`${el.textContent} right`);
    }
    const doc = document.scrollingElement!;
    return doc.scrollWidth > doc.clientWidth ? [...out, "page scrolls sideways"] : out;
  });
  expect(bad).toEqual([]);
}

test("websites: not offered, so not shown", async ({ page }) => {
  await mockShell(page);
  const asked = page.waitForResponse("**/api/hq/websites");
  await page.route("**/api/hq/websites", (r) => r.fulfill({ json: { approved: false } }));
  await page.goto("/settings/ai-hq");
  await asked;
  await expect(page.getByTestId("hq-proactive")).toBeVisible();
  await expect(page.getByTestId("hq-websites")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Websites", exact: true })).toHaveCount(0);
});

for (const theme of ["dark", "light"]) {
  test(`websites: off, on, downloading, ready · ${theme}`, async ({ page }, info) => {
    const writes = await websites(page, {}, [
      browser({ state: "downloading" }),
      browser({ state: "downloading", done: 40_000_000 }),
      browser({ state: "ready" }),
    ]);
    const section = await open(page, theme);
    const sw = section.getByTestId("hq-websites-switch");
    await expect(sw.getByRole("switch")).not.toBeChecked();
    await expect(sw).toContainText("downloaded once (132 MB)");
    await expect(page.getByRole("link", { name: "Websites", exact: true })).toBeVisible();
    await fits(page);
    await section.screenshot({ path: info.outputPath(`hq-websites-off-${theme}.png`) });

    await sw.getByRole("switch").click();
    await expect.poll(() => writes).toEqual([{ revision: 3, enabled: true }]);
    await expect(sw).toContainText("NOT READY");
    await expect(section.getByTestId("hq-websites-browser")).toContainText("40 of 132 MB");
    await fits(page);
    await section.screenshot({ path: info.outputPath(`hq-websites-downloading-${theme}.png`) });
    await expect(section.getByTestId("hq-websites-browser")).toContainText("Chromium 159.0.8154.112");
    await expect(sw).toContainText("ON");
    await section.screenshot({ path: info.outputPath(`hq-websites-on-${theme}.png`) });
  });
}

test("websites: what this computer lacks", async ({ page }, info) => {
  await websites(page, { enabled: true, state: "on", blocked: "container" });
  const section = await open(page);
  await expect(section.getByTestId("hq-websites-blocked")).toContainText("/etc/apparmor.d/bwrap");
  await expect(section.getByTestId("hq-websites-switch")).toContainText("NOT READY");
  await expect(section.getByTestId("hq-websites-again")).toHaveCount(0);
  await fits(page);
  await section.screenshot({ path: info.outputPath("hq-websites-blocked.png") });
});

test("websites: a failed download is tried again", async ({ page }, info) => {
  const writes = await websites(
    page,
    { enabled: true, state: "on", browser: browser({ state: "failed", error: "network" }) },
    [browser({ state: "ready" })],
  );
  const section = await open(page);
  await expect(section.getByTestId("hq-websites-browser")).toContainText("the connection failed");
  await fits(page);
  await section.screenshot({ path: info.outputPath("hq-websites-failed.png") });
  await section.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => writes).toEqual([{ revision: 3, enabled: true }]);
  await expect(section.getByTestId("hq-websites-browser")).toContainText("is ready");
});

test("websites: a changed password asks again", async ({ page }) => {
  const writes = await websites(page, {
    enabled: true, state: "needs_consent", browser: browser({ state: "ready" }),
  });
  const section = await open(page);
  await expect(section.getByTestId("hq-websites-switch")).toContainText("HELD");
  await section.getByRole("button", { name: "Agree again" }).click();
  await expect.poll(() => writes).toEqual([{ revision: 3, enabled: true }]);
  await expect(section.getByTestId("hq-websites-switch")).toContainText("ON");
});

test("websites: a stale revision says so and offers Reload", async ({ page }) => {
  await websites(page);
  await page.route("**/api/hq/websites", (r) =>
    r.request().method() === "PUT"
      ? r.fulfill({ status: 409, json: { detail: "changed elsewhere" } })
      : r.fallback(),
  );
  const section = await open(page);
  await section.getByRole("switch").click();
  await expect(section.getByRole("alert")).toContainText("changed elsewhere");
  await section.getByRole("button", { name: "Reload" }).click();
  await expect(section.getByRole("alert")).toHaveCount(0);
});
