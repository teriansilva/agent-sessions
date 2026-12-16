import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { PASSWORD, USER, startApp, type App } from "./servedPages";

// #2551 W1: a renamed instance phones nothing home, and shows its own name. The REAL app runs under
// a fixture brand pack (whitelabel edition), and a real browser walks the surfaces a partner's users
// see: sign-in, the app shell, Settings → About, a public share page and an artifact's viewer page.
// Every request the browser makes is recorded, redirects and CSS/SVG subresources included, and
// none may go to BattleLab's or GitHub's hosts. The gate before any partner release. Named
// appmode-* so the appmode-e2e workflow (which has the Python half) runs it.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.describe.configure({ mode: "serial", timeout: 180_000 });

/** Hosts a renamed instance must never reach from the browser. */
const FORBIDDEN = /(^|\.)(superstatus\.io|battlelabos\.com|github\.com|githubusercontent\.com|buymeacoffee\.com)$/;
const NAME = "Northwind Ops";

const MARK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#2ec4b6"/></svg>';

function writePack(home: string): string {
  const dir = join(home, "brand-pack");
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(
    join(dir, "brand.toml"),
    [
      'id = "northwind"',
      `name = "${NAME}"`,
      'tagline = "Operations, together"',
      "[links]",
      'source_url = "https://git.northwind.example/ops"',
      'support = "https://help.northwind.example/"',
      "[colors.dark]",
      'accent = "#2ec4b6"',
      "",
    ].join("\n"),
  );
  mkdirSync(join(dir, "kit"), { mode: 0o700 });
  writeFileSync(join(dir, "kit", "mark.svg"), MARK);
  return dir;
}

let app: App;

test.beforeAll(async () => {
  test.info().setTimeout(HOOK_TIMEOUT_MS);
  app = await startApp({
    env: (home) => ({ AGENT_SESSIONS_EDITION: "whitelabel", AGENT_SESSIONS_BRAND_DIR: writePack(home) }),
  });
});
test.afterAll(async () => {
  await app?.stop();
});

/** Record every request ANY page of the context makes (documents, scripts, styles, images, fonts,
 *  fetches, and each hop of a redirect), so a page opened later (the share viewer) is recorded
 *  too, and refuse the forbidden ones so a test fails rather than calls out. */
async function watch(context: BrowserContext): Promise<string[]> {
  const requests: string[] = [];
  context.on("request", (r) => requests.push(r.url()));
  await context.route(
    (u) => FORBIDDEN.test(u.hostname),
    (r) => r.abort("blockedbyclient"),
  );
  return requests;
}

const forbidden = (requests: string[]) => requests.filter((u) => FORBIDDEN.test(new URL(u).hostname));

/** The page's visible text, with the one line that may name BattleLab (the attribution) removed. */
const visibleText = (page: Page) =>
  page.evaluate(() => {
    const clone = document.body.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[data-testid="about-based-on"]').forEach((e) => e.remove());
    clone.querySelectorAll("script, style, noscript, template").forEach((e) => e.remove());
    return clone.innerText;
  });

async function signIn(page: Page): Promise<void> {
  await page.goto(`${app.base}/login`);
  await expect(page).toHaveTitle(new RegExp(NAME));
  expect(await visibleText(page)).not.toContain("BattleLab");
  await page.getByLabel("Username").fill(USER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

test("sign-in, the shell, About, a share page and an artifact page: the brand's name, no call home", async ({
  page,
}) => {
  const requests = await watch(page.context());
  await signIn(page);

  // The shell: the brand's name in the tab and the head, its accent sheet linked.
  await expect(page).toHaveTitle(NAME);
  await expect(page.locator("link[data-brand-accent]")).toHaveCount(1);
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", /^\/brand\/[0-9a-f]+\/manifest\.webmanifest$/);

  // Settings → About: the attribution names the upstream; nothing else of BattleLab's.
  await page.goto(`${app.base}${settingsPath("about")}`);
  await expect(page.getByTestId("about-based-on")).toContainText("BattleLab");
  await expect(page.getByText("Buy me a coffee")).toHaveCount(0);

  // A public share page (the viewer answers any token the same; its unlock call decides).
  const viewer = await page.context().newPage();
  await viewer.goto(`${app.base}/p/not-a-real-token`);
  await expect(viewer).toHaveTitle(new RegExp(NAME));
  await expect(viewer.locator('meta[name="x-brand"]')).toHaveCount(1);
  await viewer.waitForLoadState("networkidle");
  expect(await visibleText(viewer)).not.toContain("BattleLab");

  // An artifact's viewer page: published through the app's own store, opened signed in.
  mkdirSync(join(app.home, "proj"), { recursive: true });
  writeFileSync(join(app.home, "proj", "report.md"), "# Quarterly report\n\nAll green.\n");
  const out = execFileSync(
    "uv",
    ["run", "python", "tests/appmode/seed_artifacts.py", join(app.home, "proj"), "claude:aaaaaaaa-0000-4000-8000-0000000000e2", "report.md", "Quarterly report"],
    { cwd: resolve(process.cwd(), ".."), env: app.env, encoding: "utf8" },
  );
  const { id } = JSON.parse(out.trim().split("\n").pop()!) as { id: string };
  await page.goto(`${app.base}/artifacts/${encodeURIComponent(id)}/`);
  await page.waitForURL(/\/artifacts\/o\//);
  await expect(page).toHaveTitle(new RegExp(NAME));
  await page.waitForLoadState("networkidle");
  expect(await visibleText(page)).not.toContain("BattleLab");

  // The whole walk, every hop: nothing to BattleLab's or GitHub's hosts.
  expect(requests.length).toBeGreaterThan(10);
  expect(forbidden(requests)).toEqual([]);
});

// The negative control (Hermes on #2658): the gate must SEE a forbidden request made by a page
// opened after it was set up, not merely abort it. A share viewer asks for a GitHub image; the
// ledger has to hold it, or the walk above could pass while that page called out.
test("the gate records a forbidden request from a second page (the share viewer)", async ({ page }) => {
  const requests = await watch(page.context());
  const viewer = await page.context().newPage();
  await viewer.goto(`${app.base}/p/not-a-real-token`);
  const failed = viewer.waitForEvent("requestfailed", (r) => FORBIDDEN.test(new URL(r.url()).hostname));
  await viewer.evaluate(() => {
    const img = new Image();
    img.src = "https://github.com/battlelab-gate-probe.png";
    document.body.append(img);
  });
  await failed; // aborted locally: nothing left the machine
  expect(forbidden(requests)).toEqual(["https://github.com/battlelab-gate-probe.png"]);
});
