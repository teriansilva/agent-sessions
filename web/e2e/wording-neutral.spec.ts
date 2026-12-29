/** The neutral wording style (#2551 W4, #2662) in a real browser, desktop and mobile: a white-label
 *  instance whose brand says `wording = "neutral"` shows no "Commander", "General" or "deck" on the
 *  dashboard, HQ, the setup wizard, the tour and Settings (Brand, HQ → Contacts), in English and in
 *  German; the operator's display name stands in for "Commander", and without one the headline
 *  drops the address. The stock edition still greets the Commander. The server is mocked: this
 *  pins what the SPA does with `brand.wording` and `operator_name` from `/api/config`. The
 *  captures (light phone, a long display name) are the proof for clipping and wrapping. */
import { expect, test, type Page } from "@playwright/test";

import { STOCK_BRAND } from "../src/app/brand";
import { DASHBOARD_PATH, HQ_PATH } from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";
import { ACME } from "../src/test/brandFixture";
import { mockShell } from "./callFixture";
import { brandContact, brandRoster, mockHqRoster } from "./hqRoster";
import { TOUCH_FLOOR } from "./touchTarget";

const MIA = brandContact("c-mia", "Mia Keller", { role: "Operations assistant" });
const ROSTER = brandRoster([MIA], { generals: false });
const LONG_NAME = "Alexandra Konstantinopoulou-Wetherby";

/** The military terms of each language (`src/lib/i18n/wording.terms.json`). */
const MILITARY: Record<"en" | "de", RegExp> = {
  en: /\bCommanders?\b|\bGenerals?\b|\b[Dd]ecks?\b|\b[Tt]actical\b/,
  de: /\bCommanders?\b|\bGener[aä]l|\bDecks?\b|\b[Tt]aktisch/,
};

const DOC = {
  id: "acme",
  name: ACME.name,
  short_name: ACME.short_name,
  tagline: ACME.tagline,
  links: { site: "", docs: "", support: "", source_url: ACME.links.source },
  wording: { style: "neutral" },
  hq: { generals: false, default_contact: "c-mia" },
};
const NO_FILE = { present: false, source: null, type: null, bytes: 0 };

async function instance(
  page: Page,
  {
    wording = "neutral",
    name = "Sam",
    lang = "en",
    onboarded = true,
    stock = false,
  }: { wording?: string; name?: string | null; lang?: "en" | "de"; onboarded?: boolean; stock?: boolean } = {},
) {
  await mockShell(page);
  const brand = stock ? STOCK_BRAND : { ...ACME, edition: "whitelabel", wording };
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "csrf-x",
        auth_mode: "none",
        username: null,
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded,
        hq_contact: stock ? "asia-woman" : "c-mia",
        hq_contact_rev: 0,
        operator_name: name,
        ui_language: lang,
        brand,
      },
    }),
  );
  if (!stock) await mockHqRoster(page, ROSTER);
  await page.route("**/api/hq/contacts/editor", (r) =>
    r.fulfill({
      json: {
        contacts: [],
        generals: false,
        editable: true,
        managed: false,
        pack_id: "",
        default_personality: "You are {name}, a calm and capable assistant for {user}.",
        limits: {
          contacts_max: 12,
          contact_name_max: 60,
          contact_role_max: 80,
          personality_max: 2000,
          portrait_max_bytes: 2097152,
          loop_max_bytes: 8388608,
          call_speed_min: 0.75,
          call_speed_max: 1.5,
        },
      },
    }),
  );
  await page.route("**/api/brand", (r) =>
    r.fulfill({
      json: {
        document: { ...DOC, wording: { style: wording } },
        files: { lockup_dark: NO_FILE, lockup_light: NO_FILE, mark: NO_FILE, og: NO_FILE },
        editable: true,
        managed: false,
        pack_id: "",
        layers: ["builtin", "state"],
        problem: "",
        limits: {
          name_max: 48,
          tagline_max: 80,
          svg_max_bytes: 262144,
          raster_max_bytes: 2097152,
          brand_max_bytes: 41943040,
          import_max_bytes: 47185920,
          import_max_entries: 64,
        },
      },
    }),
  );
  await page.route("**/api/brand/preview", (r) => r.fulfill({ json: { problem: null, themes: { dark: null, light: null } } }));
}

/** Everything the page shows as text, the way a reader meets it. */
const shown = (page: Page) => page.locator("body").innerText();

async function expectNeutral(page: Page, lang: "en" | "de", where: string) {
  const text = await shown(page);
  const hit = MILITARY[lang].exec(text);
  expect(hit, `${where} (${lang}) shows "${hit?.[0]}" near: …${hit ? text.slice(Math.max(0, hit.index - 60), hit.index + 60) : ""}…`).toBeNull();
}

/** The intro tour from the operator menu, every slide read before moving on. */
const TOUR = {
  en: { menu: "Operator — no login", item: "Intro tour", next: "Next", done: "Done", first: "Welcome, Sam" },
  de: { menu: "Operator – ohne Anmeldung", item: "Einführungstour", next: "Weiter", done: "Fertig", first: "Willkommen, Sam" },
};

async function walkTour(page: Page, lang: "en" | "de") {
  const words = TOUR[lang];
  await page.getByTestId("operator-menu").click();
  await page.getByRole("menu", { name: words.menu }).getByRole("menuitem", { name: words.item }).click();
  const tour = page.getByRole("dialog", { name: "Tour" });
  await expect(tour).toBeVisible();
  await expect(tour.getByRole("heading", { name: words.first })).toBeVisible();
  for (let slide = 1; ; slide++) {
    const text = await tour.innerText();
    const hit = MILITARY[lang].exec(text);
    expect(hit, `tour slide ${slide} (${lang}) shows "${hit?.[0]}"`).toBeNull();
    const done = tour.getByRole("button", { name: words.done, exact: true });
    if (await done.count()) break;
    expect(slide, "the tour ends").toBeLessThan(20);
    await tour.getByRole("button", { name: words.next }).click();
  }
}

for (const lang of ["en", "de"] as const) {
  test(`neutral (${lang}): no military terms on the dashboard, HQ, Settings and the tour`, async ({ page }, info) => {
    await instance(page, { lang });
    await page.goto(DASHBOARD_PATH);
    await expect(page.getByTestId("dashboard-welcome")).toHaveText(lang === "de" ? "Willkommen, Sam." : "Welcome, Sam.");
    await expectNeutral(page, lang, "the dashboard");

    await page.goto(HQ_PATH);
    await expect(page.getByTestId("hq-page")).toBeVisible();
    await expectNeutral(page, lang, "HQ");

    await page.goto(settingsPath("ai-hq"));
    await expect(page.getByTestId("hq-generals")).toContainText(lang === "de" ? "Mitgelieferte Kontakte" : "Built-in contacts");
    await expectNeutral(page, lang, "Settings → HQ");

    await page.goto(settingsPath("brand"));
    await expect(page.getByTestId("brand-wording")).toBeVisible();
    await expect(page.getByTestId("brand-wording-neutral")).toHaveAttribute("aria-checked", "true");
    await expectNeutral(page, lang, "Settings → Brand");
    await info.attach(`settings-brand-${lang}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });

    await page.goto(DASHBOARD_PATH);
    await walkTour(page, lang);
  });

  test(`neutral (${lang}): the setup wizard's first step`, async ({ page }) => {
    await instance(page, { lang, onboarded: false });
    await page.goto(DASHBOARD_PATH);
    const card = page.getByRole("dialog");
    await expect(card).toBeVisible();
    await expect(card).toContainText(lang === "de" ? "Konto absichern" : "Secure your account");
    await expectNeutral(page, lang, "setup");
  });
}

test("neutral: no display name drops the address; a long one wraps inside the headline", async ({ page }, info) => {
  await instance(page, { name: null });
  await page.goto(DASHBOARD_PATH);
  await expect(page.getByTestId("dashboard-welcome")).toHaveText("Welcome back.");
  await expectNeutral(page, "en", "the dashboard without a name");

  await instance(page, { name: LONG_NAME });
  await page.reload();
  const head = page.getByTestId("dashboard-welcome");
  await expect(head).toHaveText(`Welcome, ${LONG_NAME}.`);
  // Not clipped: the headline is as wide as its column at most, and nothing spills sideways.
  const fits = await head.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  expect(fits, "the long name wraps instead of overflowing").toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await info.attach("dashboard-long-name", { body: await page.screenshot(), contentType: "image/png" });
});

test("neutral, light theme on a phone: the headline and Settings → Brand", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("tr-theme", "light"));
  await instance(page);
  await page.goto(DASHBOARD_PATH);
  await expect(page.getByTestId("dashboard-welcome")).toHaveText("Welcome, Sam.");
  await info.attach("dashboard-light-phone", { body: await page.screenshot(), contentType: "image/png" });
  await page.goto(settingsPath("brand"));
  const neutral = page.getByTestId("brand-wording-neutral");
  await neutral.scrollIntoViewIfNeeded();
  const box = await neutral.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await info.attach("brand-wording-light-phone", { body: await page.screenshot(), contentType: "image/png" });
});

test("the stock edition, and a white-label BattleLab style, greet the operator by the same name (#2850)", async ({ page }) => {
  await instance(page, { stock: true });
  await page.goto(DASHBOARD_PATH);
  await expect(page.getByTestId("dashboard-welcome")).toHaveText("Welcome, Sam.");

  await instance(page, { wording: "battlelab" });
  await page.reload();
  await expect(page.getByTestId("dashboard-welcome")).toHaveText("Welcome, Sam.");
  await page.goto(settingsPath("ai-hq"));
  await expect(page.getByTestId("hq-generals")).toContainText("Generals");
});
