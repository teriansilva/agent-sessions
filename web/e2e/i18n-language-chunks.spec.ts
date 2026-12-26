/** A language's catalogs in a real browser with the real service worker (#2614 L0), desktop and
 *  mobile, against the production build `vite preview` serves.
 *
 *  - The worker precaches no language: the first use of German loads its chunks from the network
 *    and the worker keeps them once it controls the page, with no reload, so the next load works
 *    offline.
 *  - A language that can't load (offline before it was ever used, or an old shell asking after an
 *    upgrade for a catalog the server no longer has) shows English, never a key or a blank, and
 *    loads on the next navigation once it can. A 404 is never kept in place of the catalog.
 *  - The runtime budgets: the catalogs from the worker's cache, on a cold 3G-fast link, and the
 *    language switch, measured in the page and attached to the run (`i18n-timings`).
 *  - Namespaces load per screen (#2814): a screen loads the frame's namespaces and its own, never
 *    the whole language, and what one screen loads is held to the 60 kB active budget. A boot
 *    loads what this device used before in that section, so the screen's first paint is German.
 *  - English ships beside the code that names it (#2614 L1): a lazy screen's English comes in its
 *    own chunk, so no screen shows a message id at any moment and none is fetched.
 *
 *  The server is mocked; the language comes from `/api/config.ui_language`. */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";

import { DASHBOARD_PATH } from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { goToSection } from "./sectionNav";

test.use({ serviceWorkers: "allow" }); // off by default (playwright.config.ts)

const CATALOGS = "**/assets/i18n/**";
const LANGUAGE_CACHE = "i18n-catalogs-v1";
/** The operator tile's accessible name on an install without a login (`shell.operator.labelNoLogin`). */
const OPERATOR = { en: "Operator — no login", de: "Operator – ohne Anmeldung" } as const;
/** A message id on screen means a catalog failed and the key leaked. */
const LEAKED_KEY = /\b(?:shell|onboarding|language|dashboard|hq|brand)\.[a-z][A-Za-z]+\b/;

/** The runtime budgets of #2614 (ms), as targets.
 *
 *  `coldLoad` is R5's: one Fast-3G round trip (562.5 ms) plus the transfer of the 60 kB the
 *  active catalogs may weigh, about 900 ms. The plan's first figure, 600 ms, leaves 37.5 ms after
 *  the round trip, room for under 7 kB; L0 measured 647 ms for its 8.3 kB.
 *
 *  Two modes. **Acceptance** (`I18N_BUDGET_STRICT=1`, an idle machine, desktop project,
 *  `--repeat-each=5`): every repetition must meet the target itself. **CI** (default): the run
 *  records what it measured and fails only past 4× the target, since a shared runner's load is not
 *  the app's speed; a green CI run is a regression guard, not the acceptance measurement. */
const BUDGET = { warmLoad: 150, coldLoad: 900, warmSwitch: 300 } as const;
const SLACK = process.env.I18N_BUDGET_STRICT === "1" ? 1 : 4;

async function instance(page: Page, lang: { now: "en" | "de" }) {
  await mockShell(page);
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "csrf-x",
        auth_mode: "none",
        username: null,
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded: true,
        hq_contact: "asia-woman",
        hq_contact_rev: 0,
        ui_language: lang.now,
      },
    }),
  );
  // A pick in the picker is saved here; the config read after it carries it.
  await page.route("**/api/prefs", async (r) => {
    const body = (r.request().postDataJSON() ?? {}) as { ui_language?: "en" | "de" };
    if (body.ui_language) lang.now = body.ui_language;
    await r.fulfill({ json: { ok: true } });
  });
}

const operator = (page: Page) => page.getByTestId("operator-menu");

/** The page is controlled by the worker, and the worker has finished installing (precached). */
async function controlled(page: Page) {
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}

const languageCache = (page: Page) =>
  page.evaluate(async (name) => {
    if (!(await caches.has(name))) return [];
    return (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname);
  }, LANGUAGE_CACHE);

const precached = (page: Page) =>
  page.evaluate(async (skip) => {
    const out: string[] = [];
    for (const name of await caches.keys()) {
      if (name === skip) continue;
      for (const r of await (await caches.open(name)).keys()) out.push(new URL(r.url).pathname);
    }
    return out;
  }, LANGUAGE_CACHE);

async function expectEnglishFallback(page: Page) {
  await expect(operator(page)).toHaveAccessibleName(OPERATOR.en);
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  const text = await page.locator("body").innerText();
  expect(text.trim().length, "the page is not blank").toBeGreaterThan(20);
  expect(LEAKED_KEY.exec(text)?.[0], "no message id on screen").toBeUndefined();
}

async function offlineCatalogs(context: BrowserContext) {
  await context.route(CATALOGS, (r) => r.abort("internetdisconnected"));
}

test.describe("a language's catalogs and the service worker", () => {
  test("German is kept by the worker on first use, only German, and then loads offline", async ({ page, context }) => {
    await instance(page, { now: "de" });
    await page.goto(DASHBOARD_PATH);
    await expect(operator(page)).toHaveAccessibleName(OPERATOR.de);
    // The first load ran before the worker controlled the page. No reload: the worker's first
    // control has the page ask for German again, through it, and the worker keeps it.
    await controlled(page);
    await expect.poll(async () => (await languageCache(page)).length, { message: "the worker kept the German catalogs" }).toBeGreaterThan(0);

    const kept = await languageCache(page);
    expect(kept.filter((p) => !p.startsWith("/assets/i18n/de/"))).toEqual([]);
    const shell = await precached(page);
    expect(shell.length, "the shell is precached").toBeGreaterThan(10);
    expect(shell.filter((p) => p.startsWith("/assets/i18n/")), "no language is precached").toEqual([]);

    await offlineCatalogs(context);
    await page.reload();
    await expect(operator(page)).toHaveAccessibleName(OPERATOR.de);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
  });

  test("offline, a language never used before shows English, then loads on the next navigation", async ({
    page,
    context,
  }) => {
    await offlineCatalogs(context);
    await instance(page, { now: "de" });
    await page.goto(DASHBOARD_PATH);
    await controlled(page);
    await page.reload();
    await expectEnglishFallback(page);
    expect(await languageCache(page)).toEqual([]);

    await context.unroute(CATALOGS);
    await goToSection(page, "sessions");
    await expect(operator(page)).toHaveAccessibleName(OPERATOR.de);
  });

  test("after an upgrade, an old shell asking for a catalog that is gone shows English, and recovers", async ({
    page,
    context,
  }) => {
    const lang = { now: "en" as "en" | "de" };
    await instance(page, lang);
    await page.goto(DASHBOARD_PATH);
    await controlled(page);
    await expect(operator(page)).toHaveAccessibleName(OPERATOR.en);

    // The server now holds a newer build: the hashes this shell names are gone.
    await context.route(CATALOGS, (r) => r.fulfill({ status: 404, contentType: "text/plain", body: "Not Found" }));
    lang.now = "de";
    await page.reload(); // the worker serves the precached (old) shell
    await expectEnglishFallback(page);
    expect(await languageCache(page), "a 404 is never kept").toEqual([]);

    await context.unroute(CATALOGS);
    await goToSection(page, "sessions");
    await expect(operator(page)).toHaveAccessibleName(OPERATOR.de);
    await expect.poll(() => languageCache(page)).not.toEqual([]);
  });
});

/** Click a language card and time it in the page: `switchMs` until the operator tile reads `want`,
 *  `loadMs` from the first catalog request's start to the last one's end (a PerformanceObserver,
 *  so a full resource-timing buffer can't hide them; null when nothing was fetched). */
async function timeSwitch(page: Page, code: "en" | "de", want: string): Promise<{ switchMs: number; loadMs: number | null }> {
  return page.evaluate(
    ({ code, want }) =>
      new Promise<{ switchMs: number; loadMs: number | null }>((resolve, reject) => {
        const card = document.querySelector<HTMLButtonElement>(`[data-testid="language-setting"] [data-language="${code}"]`);
        if (!card) return reject(new Error(`no ${code} card`));
        const rows: PerformanceResourceTiming[] = [];
        const seen = new PerformanceObserver((list) => {
          for (const e of list.getEntries() as PerformanceResourceTiming[]) {
            if (new URL(e.name).pathname.startsWith("/assets/i18n/")) rows.push(e);
          }
        });
        seen.observe({ type: "resource" });
        const t0 = performance.now();
        card.click();
        const settle = (switchMs: number) => {
          // Entries arrive a moment after the response is read: wait until none came for 300 ms.
          let count = -1;
          const poll = () => {
            if (rows.length === count || performance.now() - t0 > 10_000) {
              seen.disconnect();
              const loadMs = rows.length
                ? Math.max(...rows.map((r) => r.responseEnd)) - Math.min(...rows.map((r) => r.startTime))
                : null;
              resolve({ switchMs, loadMs });
            } else {
              count = rows.length;
              setTimeout(poll, 300);
            }
          };
          poll();
        };
        const tick = () => {
          const name = document.querySelector('[data-testid="operator-menu"]')?.getAttribute("aria-label");
          if (name === want) settle(performance.now() - t0);
          else if (performance.now() - t0 > 20_000) reject(new Error(`still "${name}"`));
          else requestAnimationFrame(tick);
        };
        tick();
      }),
    { code, want },
  );
}

async function record(name: string, measured: Record<string, number>) {
  await test.info().attach(name, { body: JSON.stringify({ measured, budget: BUDGET }, null, 2), contentType: "application/json" });
  console.log(`${name} (ms): ${JSON.stringify(measured)} budget ${JSON.stringify(BUDGET)}`);
}

test.describe("the runtime budgets", () => {
  test.skip(({ isMobile }) => isMobile, "measured once, on desktop");

  test.describe("cold", () => {
    // Nothing cached and no worker between the page and the throttled network.
    test.use({ serviceWorkers: "block" });

    test("a language's catalogs load on a 3G-fast link within the budget", async ({ page, browserName }) => {
      test.skip(browserName !== "chromium", "network throttling needs Chromium's DevTools protocol");
      await instance(page, { now: "en" });
      await page.goto(settingsPath("appearance"));
      await expect(page.getByTestId("language-setting")).toBeVisible();
      // DevTools' "Fast 3G": 1.6 Mbit/s down, 750 kbit/s up, 150 ms RTT scaled to 562.5 ms (as
      // Lighthouse does).
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 562.5,
        downloadThroughput: (1.6 * 1024 * 1024 * 0.9) / 8,
        uploadThroughput: (750 * 1024 * 0.9) / 8,
      });
      const { switchMs: coldSwitch, loadMs: coldLoad } = await timeSwitch(page, "de", OPERATOR.de);
      expect(coldLoad, "German was fetched").not.toBeNull();
      await record("i18n-timings-cold", { coldLoad: coldLoad!, coldSwitch });
      expect(coldLoad!, "cold catalogs on 3G-fast").toBeLessThan(BUDGET.coldLoad * SLACK);
    });
  });

  test("from the worker's cache, the catalogs load and a switch re-renders within the budget", async ({ page }) => {
    const lang = { now: "de" as "en" | "de" };
    await instance(page, lang);
    await page.goto(settingsPath("appearance"));
    await controlled(page);
    await page.reload(); // through the worker: German is kept
    await expect(operator(page)).toHaveAccessibleName(OPERATOR.de);
    await expect.poll(() => languageCache(page)).not.toEqual([]);

    await timeSwitch(page, "en", OPERATOR.en);
    await expect.poll(() => lang.now, "the pick is saved before the reload").toBe("en");
    await page.reload(); // English, with German only in the worker's cache
    await expect(operator(page)).toHaveAccessibleName(OPERATOR.en);
    const { switchMs: warmSwitch, loadMs: warmLoad } = await timeSwitch(page, "de", OPERATOR.de);
    expect(warmLoad, "German was asked for again (from the worker)").not.toBeNull();
    await record("i18n-timings-warm", { warmLoad: warmLoad!, warmSwitch });
    expect(warmLoad!, "catalogs from the worker's cache").toBeLessThan(BUDGET.warmLoad * SLACK);
    expect(warmSwitch, "a warm language switch").toBeLessThan(BUDGET.warmSwitch * SLACK);
  });
});

/** The German namespaces a page fetches, by name, with their shipped gzip size (read from the
 *  build `vite preview` serves). */
function germanFetches(page: Page) {
  const seen = new Map<string, number>();
  page.on("requestfinished", (req) => {
    const path = new URL(req.url()).pathname;
    const m = /^\/assets\/i18n\/de\/(.+)-[0-9a-f]{10}\.json$/.exec(path);
    if (m && !seen.has(m[1])) seen.set(m[1], gzipSync(readFileSync(resolve(process.cwd(), `dist${path}`)), { level: 9 }).length);
  });
  return seen;
}

const ACTIVE_BUDGET = 60_000;
const SHIPPED = readFileSync(resolve(process.cwd(), "src/lib/i18n/coreNamespaces.json"), "utf8");

test.describe("namespaces per screen", () => {
  const SCREENS = [
    { name: "the dashboard", path: DASHBOARD_PATH, not: ["structured", "terminal"] },
    { name: "Settings → Appearance", path: settingsPath("appearance"), not: ["structured", "terminal", "dashboard"] },
  ];
  for (const screen of SCREENS) {
    test(`${screen.name} loads the frame's namespaces and its own, not the whole language, within the active budget`, async ({
      page,
    }) => {
      const fetched = germanFetches(page);
      await instance(page, { now: "de" });
      await page.goto(screen.path);
      await expect(operator(page)).toHaveAccessibleName(OPERATOR.de);
      await page.waitForLoadState("networkidle");
      const names = [...fetched.keys()];
      for (const core of JSON.parse(SHIPPED) as string[]) expect(names, "the frame's namespaces").toContain(core);
      for (const other of screen.not) expect(names, "not another screen's namespaces").not.toContain(other);
      const total = [...fetched.values()].reduce((a, b) => a + b, 0);
      const body = { screen: screen.name, namespaces: Object.fromEntries(fetched), total, budget: ACTIVE_BUDGET };
      await test.info().attach("i18n-screen-namespaces", { body: JSON.stringify(body, null, 2), contentType: "application/json" });
      console.log(`i18n-screen-namespaces: ${JSON.stringify(body)}`);
      expect(total, "German loaded on this screen (gzip)").toBeLessThanOrEqual(ACTIVE_BUDGET);
    });
  }

  test("a namespace loads on its screen's first use; a reload loads it before the screen's first paint", async ({ page }) => {
    // What the language card says the first time it is on the page, on every load.
    await page.addInitScript(() => {
      const w = window as unknown as { firstCard?: string };
      new MutationObserver(() => {
        const card = document.querySelector('[data-testid="language-setting"]');
        if (card && w.firstCard === undefined) w.firstCard = card.textContent ?? "";
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    const firstCard = () => page.evaluate(() => (window as unknown as { firstCard?: string }).firstCard);
    const fetched = germanFetches(page);
    await instance(page, { now: "de" });
    await page.goto(settingsPath("appearance"));
    const card = page.getByTestId("language-setting");
    // Never seen on this device: English first, German once its namespace has loaded.
    await expect(card).toContainText("Automatisch");
    expect(await firstCard(), "the card's first paint, before its namespace was ever loaded").toContain("Automatic");
    expect(fetched.has("language"), "loaded on first use").toBe(true);
    expect(fetched.has("structured"), "not another screen's").toBe(false);
    // Remembered for this section of the app (written a second after use).
    await expect
      .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("tr-seen-namespaces") ?? "{}").settings ?? []))
      .toContain("language");

    await page.reload();
    await expect(card).toContainText("Automatisch");
    expect(await firstCard(), "the card's first paint after a reload").toContain("Automatisch");
  });
});

test.describe("English beside its screens", () => {
  const ENGLISH_NAMESPACES = readdirSync(resolve(process.cwd(), "src/locales/en"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5));
  const SCREENS = [
    { name: "the dashboard", path: DASHBOARD_PATH },
    { name: "Settings → Appearance", path: settingsPath("appearance") },
  ];
  for (const screen of SCREENS) {
    test(`${screen.name} never shows a message id, and its English is not fetched: it came with its chunk`, async ({ page }) => {
      // Every text the page ever shows, checked as it changes, from the first paint on.
      await page.addInitScript((names: string[]) => {
        const leaked = new RegExp(`\\b(?:${names.join("|")})\\.[a-z][A-Za-z]+\\b`);
        const w = window as unknown as { leakedId?: string };
        new MutationObserver(() => {
          const hit = leaked.exec(document.body?.innerText ?? "");
          if (hit && w.leakedId === undefined) w.leakedId = hit[0];
        }).observe(document, { childList: true, subtree: true, characterData: true });
      }, ENGLISH_NAMESPACES);
      const englishFetches: string[] = [];
      page.on("request", (req) => {
        if (new URL(req.url()).pathname.startsWith("/assets/i18n/en/")) englishFetches.push(req.url());
      });
      await instance(page, { now: "en" });
      await page.goto(screen.path);
      await expect(operator(page)).toHaveAccessibleName(OPERATOR.en);
      await page.waitForLoadState("networkidle");
      const text = await page.locator("body").innerText();
      expect(text.trim().length, "the page is not blank").toBeGreaterThan(20);
      expect(await page.evaluate(() => (window as unknown as { leakedId?: string }).leakedId), "no message id, ever").toBeUndefined();
      expect(englishFetches, "English came with the screen's code").toEqual([]);
      expect(await page.evaluate(() => document.documentElement.lang)).toBe("en");
    });
  }
});
