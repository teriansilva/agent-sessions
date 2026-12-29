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

// ---- the websites HQ may sign in to --------------------------------------------------------------

const POWER = {
  id: "a".repeat(32), name: "Power company", url: "https://power.example/login",
  account: "ann@mail.example", also: ["https://id.power.example"], needs_password: false,
};

/** The server's list: writes are recorded, a password is never given back. */
async function logins(page: Page, sites: object[] = [], over: object = {}) {
  const writes: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  let now = { approved: true, revision: 4, unreadable: false, sites, ...over };
  await page.route("**/api/hq/websites/logins**", async (r) => {
    const q = r.request();
    if (q.method() === "GET") return r.fulfill({ json: now });
    const url = new URL(q.url());
    const body = q.postDataJSON() as Record<string, unknown> | null;
    writes.push({ method: q.method(), path: url.pathname + url.search, body });
    const id = url.pathname.split("/").at(-1);
    const row = { ...POWER, ...body, id: q.method() === "POST" ? "b".repeat(32) : id } as Record<string, unknown>;
    delete row.password;
    delete row.revision;
    const rest = now.sites.filter((s) => (s as typeof POWER).id !== id);
    now = { ...now, revision: now.revision + 1, sites: q.method() === "DELETE" ? rest : [...rest, row] };
    return r.fulfill({ json: now });
  });
  return writes;
}

test("websites: signing in is not offered, so nothing of it is shown", async ({ page }) => {
  await websites(page, { enabled: true, state: "on", browser: browser({ state: "ready" }) });
  await page.route("**/api/hq/websites/logins", (r) => r.fulfill({ json: { approved: false } }));
  const asked = page.waitForResponse("**/api/hq/websites/logins");
  const section = await open(page);
  await asked;
  await expect(section.getByTestId("hq-websites-switch")).toBeVisible();
  await expect(page.getByTestId("hq-logins")).toHaveCount(0);
});

for (const theme of ["dark", "light"]) {
  test(`websites: one is added, changed and removed · ${theme}`, async ({ page }, info) => {
    await websites(page, { enabled: true, state: "on", browser: browser({ state: "ready" }) });
    const writes = await logins(page, [POWER]);
    const section = await open(page, theme);
    const list = section.getByTestId("hq-logins");
    await expect(list.getByTestId("hq-login")).toContainText("https://power.example/login · ann@mail.example");
    await fits(page);
    await section.screenshot({ path: info.outputPath(`hq-logins-${theme}.png`) });

    await list.getByRole("button", { name: "Add a website" }).click();
    const save = list.getByRole("button", { name: "Save" });
    await list.getByLabel("Name").fill("Water supplier");
    await list.getByLabel("Address of the sign-in page").fill("water.example/portal");
    await list.getByLabel("Account").fill("ann");
    await expect(list.getByTestId("hq-login-editor")).toContainText("only at water.example");
    await expect(save).toBeDisabled();
    const password = list.getByLabel("Password");
    await expect(password).toHaveAttribute("type", "password");
    await password.fill("made up 123");
    await list.getByLabel("Other addresses").fill("id.water.example\nmy.water.example");
    await fits(page);
    await section.screenshot({ path: info.outputPath(`hq-logins-add-${theme}.png`) });
    await save.click();
    await expect(list.getByTestId("hq-login")).toHaveCount(2);
    expect(writes[0]).toEqual({
      method: "POST", path: "/api/hq/websites/logins",
      body: {
        revision: 4, name: "Water supplier", url: "water.example/portal", account: "ann",
        password: "made up 123", also: ["id.water.example", "my.water.example"],
      },
    });

    await list.getByRole("button", { name: "Change Power company" }).click();
    await expect(password).toHaveValue("");
    await expect(list.getByTestId("hq-login-editor")).toContainText("keep the saved password");
    await list.getByLabel("Address of the sign-in page").fill("https://other.example/");
    await expect(save, "another address needs the password again").toBeDisabled();
    await list.getByLabel("Address of the sign-in page").fill("https://power.example/new");
    await save.click();
    await expect.poll(() => writes[1]?.body).toMatchObject({ revision: 5, password: null });

    await list.getByRole("button", { name: "Remove Power company" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Remove Power company?");
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(list.getByTestId("hq-login")).toHaveCount(1);
    expect(writes[2]).toMatchObject({ method: "DELETE", path: `/api/hq/websites/logins/${POWER.id}?revision=6` });
  });
}

test("websites: a refused, a stale and an unreadable list say so", async ({ page }) => {
  await websites(page, { enabled: true, state: "on", browser: browser({ state: "ready" }) });
  await logins(page, [{ ...POWER, needs_password: true }]);
  let status = 422;
  await page.route("**/api/hq/websites/logins/*", (r) =>
    r.fulfill({ status, json: { detail: "the password needs at least 8 characters" } }),
  );
  const section = await open(page);
  const list = section.getByTestId("hq-logins");
  await expect(list.getByRole("alert")).toContainText("type it again");
  await list.getByRole("button", { name: "Change Power company" }).click();
  const save = list.getByRole("button", { name: "Save" });
  await expect(save, "nothing to keep").toBeDisabled();
  await list.getByLabel("Password").fill("short");
  await save.click();
  await expect(list.getByTestId("hq-logins-error")).toContainText("at least 8 characters");
  await expect(list.getByLabel("Password"), "what was typed stays").toHaveValue("short");
  status = 409;
  await save.click();
  await expect(list.getByTestId("hq-logins-error")).toContainText("changed elsewhere");
  await logins(page, [], { unreadable: true });
  await list.getByRole("button", { name: "Reload" }).click();
  await expect(list.getByRole("alert")).toContainText("could not be read");
  await expect(list.getByRole("button", { name: "Add a website" })).toHaveCount(0);
});
