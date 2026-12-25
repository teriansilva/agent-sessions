import { expect, test } from "@playwright/test";

import { connectRelayed, RELAY_HOST_LAUNCH } from "./relayHarness";

// #2614 L1, Hermes review 10619: the connect page gives the language up at the operator app's
// first render, so a visitor catalog that lands after it must not switch the operator's app. The
// other ordering (a failure before the render, then the catalog) is i18n-connect-language.spec.ts
// "says what the page wrote before the catalog landed again in German".

/** The operator app's device cache of its language (`languageStore.ts`), on this same origin. */
const OPERATOR_LANGUAGE_KEY = "tr-ui-language";

test.use({ ...RELAY_HOST_LAUNCH, locale: "de-DE" });

test("a visitor catalog that lands after the operator app rendered changes nothing", async ({ page, baseURL }) => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.addInitScript((key) => localStorage.setItem(key, "en"), OPERATOR_LANGUAGE_KEY);
  await connectRelayed(page, baseURL, {
    api: (p) =>
      p.route("**/assets/i18n/**", async (r) => {
        await held;
        await r.continue();
      }),
  });
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  const landed = page.waitForResponse((r) => /^\/assets\/i18n\/de\/connect-/.test(new URL(r.url()).pathname));
  release();
  await landed;
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200))); // the page's continuation runs
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("body")).toHaveAttribute("data-state", "connected");
});
