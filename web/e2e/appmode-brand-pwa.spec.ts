import { devices, expect, test, type Page } from "@playwright/test";

import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { PASSWORD, USER, WIZARD_SEEN, startApp, type App } from "./servedPages";

// #2551 W1, the cache contract: an INSTALLED app (the service worker controls it, its cache warm)
// picks up a brand change online and offline, and its tab never shows BattleLab's title on a
// renamed instance. The REAL app (white-label edition) and its real worker; the brand is changed
// the way an operator does it, by saving it in the app. And the stock edition, offline, is
// BattleLab as it always was. Named appmode-* so the appmode-e2e workflow (the Python half) runs it.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.use({ serviceWorkers: "allow" }); // off by default (playwright.config.ts)
test.describe.configure({ mode: "serial", timeout: 240_000 });

// Pixel 7 without its `defaultBrowserType`, which a describe can't set (the project picks Chromium).
const PIXEL = Object.fromEntries(
  Object.entries(devices["Pixel 7"]).filter(([k]) => k !== "defaultBrowserType"),
) as Omit<(typeof devices)["Pixel 7"], "defaultBrowserType">;

/** Every title this tab shows, from the first byte of each page load on, kept across reloads (in
 *  `sessionStorage`): each `<title>` text the parser or a script puts in, as it is put in, so a
 *  title replaced before anything reads it is still caught. */
function recordTitles() {
  const KEY = "__titles";
  const log = (t: string) => {
    const seen = JSON.parse(sessionStorage.getItem(KEY) || "[]") as string[];
    seen.push(t);
    sessionStorage.setItem(KEY, JSON.stringify(seen));
  };
  new MutationObserver((records) => {
    for (const r of records) {
      const inTitle = (n: Node | null) => n?.nodeName === "TITLE";
      if (r.type === "characterData" && inTitle(r.target.parentNode)) log(r.target.textContent ?? "");
      for (const n of r.addedNodes) {
        if (n.nodeName === "TITLE") log(n.textContent ?? "");
        else if (n.nodeType === Node.TEXT_NODE && inTitle(r.target)) log(n.textContent ?? "");
      }
    }
  }).observe(document, { subtree: true, childList: true, characterData: true });
}

/** The brand this document booted as, the way `BrandFromConfig` reads it: the worker's `x-brand`
 *  meta, else `tr-brand` as it was when the document started (kept here before any script runs). */
function recordBoot() {
  (window as unknown as { __bootBrand: string | null }).__bootBrand = localStorage.getItem("tr-brand");
}

const titles = (page: Page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem("__titles") || "[]") as string[]);
const clearTitles = (page: Page) => page.evaluate(() => sessionStorage.removeItem("__titles"));

async function signIn(page: Page, base: string): Promise<void> {
  await page.goto(`${base}/login`);
  await page.getByLabel("Username").fill(USER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

/** How long to wait for the worker before the page is loaded again. A load doesn't stop a worker
 *  that is still installing, so a short wait costs a slow one nothing. */
const WORKER_MS = 5_000;

/** Installed: the worker is active and controls this page (a reload after its first claim).
 *
 *  Asked again when it didn't work: on the CI host a container another job starts makes Chromium
 *  drop the requests in flight (see `networkChange.ts`). A lost chunk reloads the page under the
 *  read, and a worker that lost one of its files never becomes ready, until the next load
 *  registers it anew. The worker's own requests don't show on the page, so this can't go by
 *  `loadDespiteNetworkChange`. */
async function install(page: Page): Promise<void> {
  await expect(async () => {
    await page
      .evaluate(
        (ms) =>
          Promise.race([
            navigator.serviceWorker.ready.then(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, ms)),
          ]),
        WORKER_MS,
      )
      .catch(() => undefined); // cut short by a reload: the next line and the check below decide
    await page.reload();
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller), "controlled by its worker").toBe(true);
  }).toPass({ timeout: 100_000 });
}

/** Save the in-app brand, as Settings → Brand does (`PUT /api/brand`, CSRF + the page's Origin).
 *  Sent again when the request was dropped (see `install`): saving the same brand twice is one
 *  brand. A refusal is an answer and fails the test at once. */
async function saveBrand(page: Page, doc: Record<string, unknown>): Promise<string> {
  let res = { status: 0, text: "", hash: "" };
  await expect(async () => {
    res = await page.evaluate(async (d) => {
      const cfg = (await (await fetch("/api/config", { cache: "no-store" })).json()) as { csrf: string };
      const form = new FormData();
      form.append("document", JSON.stringify(d));
      const r = await fetch("/api/brand", { method: "PUT", body: form, headers: { "X-CSRF-Token": cfg.csrf } });
      const after = (await (await fetch("/api/config", { cache: "no-store" })).json()) as { brand: { hash: string } };
      return { status: r.status, text: await r.text(), hash: after.brand.hash };
    }, doc);
  }).toPass({ timeout: 45_000 });
  expect(res.status, res.text).toBe(200);
  return res.hash;
}

const brandDoc = (name: string, accent: string) => ({
  id: name.toLowerCase().replace(/[^a-z]+/g, "-"),
  name,
  links: { source_url: "https://git.example.com/ops" },
  colors: { dark: { accent } },
});

/** What the tab shows right now: its title, icon, manifest and accent, and the brands kept. */
const head = (page: Page) =>
  page.evaluate(async () => ({
    title: document.title,
    icon: document.head.querySelector('link[rel="icon"]')?.getAttribute("href") ?? null,
    manifest: document.head.querySelector('link[rel="manifest"]')?.getAttribute("href") ?? null,
    accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim().toLowerCase(),
    brandCaches: (await caches.keys()).filter((k) => /^brand-[0-9a-f]+$/.test(k)).sort(),
    remembered: (JSON.parse(localStorage.getItem("tr-brand") || "null") as { hash?: string } | null)?.hash ?? null,
    booted: (() => {
      const meta = document.head.querySelector('meta[name="x-brand"]')?.getAttribute("content");
      const raw = meta ?? (window as unknown as { __bootBrand?: string | null }).__bootBrand ?? null;
      try {
        return (JSON.parse(raw || "null") as { hash?: string } | null)?.hash ?? null;
      } catch {
        return null;
      }
    })(),
  }));

/** `head`, polled while the page may reload itself (the once-per-brand reload): a read the reload
 *  cut short is no reading, and the poll asks again. */
const headWhileLoading = (page: Page) =>
  head(page).catch((e: Error) => {
    if (/Execution context was destroyed|navigation/i.test(e.message)) return null;
    throw e;
  });

/** The device has taken on brand `hash`: its files kept, `tr-brand` names it, and the tab too, in a
 *  document that booted as it (or as no brand), so the once-per-brand reload is behind it and no
 *  later read is cut short. `tr-brand` names the brand just before that reload, so the title and
 *  `tr-brand` alone would settle a document about to go. */
async function settled(page: Page, name: string, hash: string): Promise<void> {
  await expect
    .poll(async () => {
      const h = await headWhileLoading(page);
      if (!h) return null;
      return [h.title, h.remembered, h.brandCaches.join(","), h.booted === null || h.booted === hash];
    }, { timeout: 30_000 })
    .toEqual([name, hash, `brand-${hash}`, true]);
}

async function brandChange(page: Page, app: App, first: [string, string], second: [string, string]) {
  await page.addInitScript(recordTitles);
  await page.addInitScript(recordBoot);
  await signIn(page, app.base);
  await install(page);

  // The first rename, taken on by this device (from BattleLab, which it showed until now).
  const hashA = await saveBrand(page, brandDoc(...first));
  await page.reload();
  await settled(page, first[0], hashA);
  const rememberedA = await page.evaluate(() => localStorage.getItem("tr-brand"));
  // The worker's copy of the page names no product at all.
  const shell = await page.evaluate(async () => (await (await caches.match("/shell.html", { ignoreSearch: true }))?.text()) ?? "");
  expect(shell).toContain("<title></title>");
  expect(shell).not.toContain("BattleLab");
  await clearTitles(page);

  // The brand changes while the app is open. Online: the next load starts as the last brand the
  // device took on, sees the new one, reloads once, and is the new one.
  const hashB = await saveBrand(page, brandDoc(...second));
  await page.reload();
  await settled(page, second[0], hashB);
  let now = await head(page);
  expect(now.icon).toMatch(new RegExp(`^/brand/${hashB}/`));
  expect(now.manifest).toBe(`/brand/${hashB}/manifest.webmanifest`);
  expect(now.accent).toBe(second[1]);
  expect(await titles(page)).not.toContain("BattleLab");
  expect(await titles(page)).toContain(second[0]);

  // Settled: another load takes every brand file from the device, none from the network, and the
  // worker keeps the one brand.
  const fromNetwork: string[] = [];
  const onResponse = (r: import("@playwright/test").Response) => {
    if (new URL(r.url()).pathname.startsWith("/brand/") && !r.fromServiceWorker()) fromNetwork.push(r.url());
  };
  page.on("response", onResponse);
  await page.reload();
  await settled(page, second[0], hashB);
  await page.waitForLoadState("networkidle");
  page.off("response", onResponse);
  expect(fromNetwork).toEqual([]);

  // Offline: the worker's page, painted as the brand the device holds, its files from the cache.
  // Even when `tr-brand` still names the older brand (the page's write was refused, or an older
  // tab's late answer put it back): the worker paints its copy as the brand it keeps (Hermes on
  // #2827).
  await clearTitles(page);
  await page.evaluate((a) => localStorage.setItem("tr-brand", a ?? ""), rememberedA);
  await page.context().setOffline(true);
  try {
    await page.reload();
    const kept = await page.evaluate(() => document.head.querySelector('meta[name="x-brand"]')?.getAttribute("content") ?? "");
    expect((JSON.parse(kept) as { hash: string }).hash).toBe(hashB);
    await expect.poll(() => headWhileLoading(page).then((h) => h?.title)).toBe(second[0]);
    now = await head(page);
    expect(now.icon).toMatch(new RegExp(`^/brand/${hashB}/`));
    expect(now.accent).toBe(second[1]);
    expect(now.brandCaches).toEqual([`brand-${hashB}`]);
    expect(await titles(page)).not.toContain("BattleLab");
  } finally {
    await page.context().setOffline(false);
  }
}

test.describe("a renamed instance, installed", () => {
  let app: App;
  test.beforeAll(async () => {
    test.info().setTimeout(HOOK_TIMEOUT_MS);
    app = await startApp({ env: () => ({ AGENT_SESSIONS_EDITION: "whitelabel" }), prefs: WIZARD_SEEN });
  });
  test.afterAll(async () => {
    await app?.stop();
  });

  test("desktop: a brand change reaches the installed app online and offline, never as BattleLab", async ({ page }) => {
    await brandChange(page, app, ["Northwind Ops", "#2ec4b6"], ["Contoso Deck", "#7c5cff"]);
  });

  test.describe("mobile", () => {
    test.use(PIXEL);
    test("a phone: the same, under its own brands", async ({ page }) => {
      await brandChange(page, app, ["Fabrikam Field", "#e05d44"], ["Tailspin Ops", "#1f9d55"]);
    });
  });
});

test.describe("the stock edition, installed", () => {
  let app: App;
  test.beforeAll(async () => {
    test.info().setTimeout(HOOK_TIMEOUT_MS);
    app = await startApp();
  });
  test.afterAll(async () => {
    await app?.stop();
  });

  test("offline it is BattleLab as built, and keeps no brand cache", async ({ page }) => {
    await signIn(page, app.base);
    await install(page);
    await page.context().setOffline(true);
    try {
      await page.reload();
      await expect.poll(() => headWhileLoading(page).then((h) => h?.title)).toBe("BattleLab");
      const now = await head(page);
      expect(now.icon).toMatch(/^\/favicon(-[a-z-]+)?\.svg$/);
      expect(now.manifest).toBe("/manifest.webmanifest");
      expect(now.brandCaches).toEqual([]);
    } finally {
      await page.context().setOffline(false);
    }
  });
});
