import { expect, test, type Page, type Request } from "@playwright/test";

import { verifyHuman } from "./connect-helpers";
import { findOverflow } from "./i18nSweep";

// #2614 L1: the Home Free connect page speaks the VISITOR's language, in a real browser, mobile and
// desktop. `connect.html` reads it from `navigator.languages` only (src/lib/i18n/viewer.ts), which
// Playwright's `locale` sets. The HTML paints English at once; a German browser fetches the German
// `connect` catalog (the built file `vite preview` serves from dist/) without credentials or a
// referrer, and the page says its words again in German: the HTML's, and what its script wrote
// before the catalog landed (the status line, the gate, the error card). The operator's stored
// language (`tr-ui-language` in this origin's localStorage) and the admin cookie never choose it.

const CATALOG_PATH = /^\/assets\/i18n\/([a-z]{2}(?:-[A-Z]{2})?)\/([A-Za-z]+)-[0-9a-f]{10}\.json$/;
/** The operator app's device cache of its language (`languageStore.ts`), on this same origin. */
const OPERATOR_LANGUAGE_KEY = "tr-ui-language";
/** The admin session cookie (`auth._SESSION_COOKIE`). */
const ADMIN_COOKIE = "agent_sessions";
/** A relay that never answers: its challenge request is aborted, so a connect fails at once. */
const RELAY = "https://relay.example";

/** Every request this page makes for a language catalog, in order. */
function catalogRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith("/assets/i18n/")) seen.push(req);
  });
  return seen;
}

async function prepare(page: Page, baseURL: string | undefined, stored: string): Promise<void> {
  await page.context().addCookies([{ name: ADMIN_COOKIE, value: "operator", url: baseURL ?? "http://localhost:41873" }]);
  await page.addInitScript(
    ({ key, stored }) => {
      localStorage.setItem(key, stored);
      (window as unknown as { __battlelabConnectHarness: unknown }).__battlelabConnectHarness = { holdMs: 150 };
    },
    { key: OPERATOR_LANGUAGE_KEY, stored },
  );
  await page.route(`${RELAY}/**`, (r) => r.abort());
}

/** Fill the form with a custom relay that fails, verify, and press Connect. */
async function failConnect(page: Page): Promise<void> {
  await page.locator("#name").fill("viper-8231");
  await page.locator("#key").fill("not the password");
  await page.locator("#relay-options summary").click();
  await page.locator("#relay").fill(RELAY);
  await verifyHuman(page);
  await page.locator("#connect").click();
  await expect(page.locator("#connect-error")).toBeVisible();
}

test.describe("a German browser", () => {
  test.use({ locale: "de-DE" });

  test("reads the page in German, its catalog fetched without credentials, nothing cut", async ({ page, baseURL }) => {
    await prepare(page, baseURL, "en");
    const requests = catalogRequests(page);
    await page.goto("/connect.html");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.locator("#connect-title")).toHaveText("Fernzugriff");
    await expect(page).toHaveTitle("BattleLab – Fernzugriff");
    await expect(page.locator(".connect-kicker b")).toHaveText("// Blinde Relay-Anmeldung");
    await expect(page.locator("#key")).toHaveAttribute("placeholder", "Zugangspasswort");
    await expect(page.locator("#status")).toContainText("Gib deinen Konsolenschlüssel");
    await expect(page.locator("#gate-hold-label")).toHaveText("Zum Bestätigen halten");
    await expect(page.locator("#connect")).toHaveText("Verbinden ▸");
    expect(await findOverflow(page, ".connect-card")).toEqual([]);

    // Only the public `connect` namespace, in German, with no cookie and no referrer.
    expect(requests.length).toBeGreaterThan(0);
    for (const req of requests) {
      const m = CATALOG_PATH.exec(new URL(req.url()).pathname);
      expect(m?.slice(1), req.url()).toEqual(["de", "connect"]);
      const headers = await req.allHeaders();
      expect(headers.cookie, req.url()).toBeUndefined();
      expect(headers.referer, req.url()).toBeUndefined();
    }

    await page.locator("#how-it-works").click();
    await expect(page.locator("#how-title")).toHaveText("Das Relay ist blind");
    await expect(page.locator(".modal-lede em")).toHaveText("durch");
    expect(await findOverflow(page, "#how-modal")).toEqual([]);
  });

  test("says what the page wrote before the catalog landed again in German", async ({ page, baseURL }) => {
    await prepare(page, baseURL, "en");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await page.route("**/assets/i18n/**", async (r) => {
      await held;
      await r.continue();
    });
    await page.goto("/connect.html");
    await failConnect(page);
    // Still English: the catalog is held.
    await expect(page.locator("#connect-error .cs-title")).toHaveText("Relay unreachable");
    await expect(page.locator("#connect-error .primary")).toBeFocused();

    release();
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.locator("#connect-error .cs-title")).toHaveText("Relay nicht erreichbar");
    await expect(page.locator("#connect-error .primary")).toHaveText("Erneut ▸");
    await expect(page.locator("#connect-error .primary")).toBeFocused();
    await expect(page.locator("#uplink-label")).toHaveText("Uplink // Fehler");
    await expect(page.locator("#status")).toContainText("Verbindung fehlgeschlagen:");
    expect(await findOverflow(page, ".connect-card")).toEqual([]);
  });
});

test.describe("an English browser", () => {
  test.use({ locale: "en-US" });

  test("stays English and fetches nothing, whatever this origin stored", async ({ page, baseURL }) => {
    await prepare(page, baseURL, "de");
    const requests = catalogRequests(page);
    await page.goto("/connect.html");
    await expect(page.locator("#connect-title")).toHaveText("Remote connect");
    await expect(page).toHaveTitle("BattleLab — Remote Connect");
    await failConnect(page);
    await expect(page.locator("#connect-error .cs-title")).toHaveText("Relay unreachable");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    expect(requests).toEqual([]);
  });
});
