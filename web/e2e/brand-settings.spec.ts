/** Settings → Brand's layout states in a real browser, phone and desktop (#2551 W2): the save bar
 *  stays reachable on a short phone, a managed brand offers nothing it would refuse, and a file
 *  refused by its bytes leaves the previous one in place. The save itself runs against the real
 *  app in `appmode-brand-settings.spec.ts`. */
import { expect, test, type Page } from "@playwright/test";

import { STOCK_BRAND } from "../src/app/brand";
import { settingsPath } from "../src/routes/settingsTabs";

const DOC = {
  id: "northwind",
  name: "Northwind Ops",
  short_name: "Northwind",
  tagline: "Operations, under control.",
  links: { site: "", docs: "", support: "", source_url: "https://git.northwind.example/ops" },
  wording: { style: "neutral" },
  hq: { generals: true, default_contact: "random" },
  colors: { dark: { accent: "#2ec4b6" } },
};
const FILES = {
  lockup_dark: { present: false, source: null, type: null, bytes: 0 },
  lockup_light: { present: false, source: null, type: null, bytes: 0 },
  mark: { present: true, source: "state", type: "image/svg+xml", bytes: 120 },
  og: { present: false, source: null, type: null, bytes: 0 },
};
const LIMITS = {
  name_max: 48,
  tagline_max: 80,
  svg_max_bytes: 262144,
  raster_max_bytes: 2097152,
  brand_max_bytes: 41943040,
  import_max_bytes: 47185920,
  import_max_entries: 64,
};
const FAMILY = { accent: "#2ec4b6", on_accent: "#0b0b0d", accent_text: "#2ec4b6", hud: "#2ec4b6" };

async function mock(page: Page, opts: { managed?: boolean } = {}) {
  const brand = { ...STOCK_BRAND, edition: "whitelabel", name: DOC.name, short_name: DOC.short_name };
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "single-user",
        username: "nightowl",
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded: true,
        brand,
      },
    }),
  );
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route(/\/api\/pulse$/, (r) => r.fulfill({ json: { cards: [], generated_at: 1, window_days: 3 } }));
  await page.route("**/api/pulse/notifications", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
  await page.route("**/api/missions**", (r) =>
    r.fulfill({ json: { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } } }),
  );
  await page.route("**/api/brand", (r) =>
    r.fulfill({
      json: {
        document: DOC,
        files: FILES,
        editable: !opts.managed,
        managed: !!opts.managed,
        pack_id: opts.managed ? "northwind-ops" : "",
        layers: ["builtin", "state"],
        problem: "",
        limits: LIMITS,
      },
    }),
  );
  await page.route("**/api/brand/preview", (r) =>
    r.fulfill({
      json: {
        problem: null,
        themes: {
          dark: { family: FAMILY, vars: { "--accent": "#2ec4b6" }, on_accent_contrast: 9.1 },
          light: { family: { ...FAMILY, accent_text: "#107069" }, vars: { "--accent": "#2ec4b6" }, on_accent_contrast: 9.1 },
        },
      },
    }),
  );
}

test("a short phone keeps Save on screen while the form scrolls", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await mock(page);
  await page.goto(settingsPath("brand"));
  await page.getByLabel("Product name").fill("Northwind Ops Europe");
  const save = page.getByTestId("brand-save");
  await expect(save).toBeEnabled();
  // Wherever the form is scrolled to (its top, the accent, its last section), Save is on screen.
  for (const target of [page.getByLabel("Product name"), page.getByLabel("Accent colour, light mode"), page.getByRole("radio", { name: /Neutral/ })]) {
    await target.scrollIntoViewIfNeeded();
    const box = await save.boundingBox();
    expect(box, "the Save button is laid out").not.toBeNull();
    expect(box!.y + box!.height).toBeLessThanOrEqual(640);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.height).toBeGreaterThanOrEqual(40);
  }
  // Mid-scroll the bar sits flush on the scroller's bottom edge: no strip of the form below it.
  await page.getByLabel("Accent colour, light mode").scrollIntoViewIfNeeded();
  const gap = await page.getByTestId("brand-savebar").evaluate((bar) => {
    let el: HTMLElement | null = bar.parentElement;
    while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
    if (!el) return null;
    return el.getBoundingClientRect().bottom - bar.getBoundingClientRect().bottom;
  });
  expect(gap, "the save bar's scroller").not.toBeNull();
  expect(Math.abs(gap!)).toBeLessThanOrEqual(1);
  // The last field is reachable above the pinned bar.
  const style = page.getByRole("radio", { name: /Neutral/ });
  await style.scrollIntoViewIfNeeded();
  await style.click();
  await expect(style).toHaveAttribute("aria-checked", "true");
});

test("a managed brand is read-only: no Save, no Import, Export stays", async ({ page }) => {
  await mock(page, { managed: true });
  await page.goto(settingsPath("brand"));
  await expect(page.getByTestId("brand-managed")).toContainText("northwind-ops");
  await expect(page.getByTestId("brand-save")).toHaveCount(0);
  await expect(page.getByLabel("Import brand pack")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Export brand pack" })).toBeVisible();
  await expect(page.getByLabel("Product name")).toHaveAttribute("readonly", "");
  await expect(page.getByLabel(/Upload|Replace/)).toHaveCount(0);
});

test("a file refused by its bytes keeps the previous one", async ({ page }) => {
  await mock(page);
  await page.goto(settingsPath("brand"));
  const row = page.getByTestId("brand-file-mark");
  await expect(row).toContainText("Saved");
  await row.getByLabel(/Replace/).setInputFiles({
    name: "logo-final.png",
    mimeType: "image/png",
    buffer: Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 "), Buffer.alloc(64)]),
  });
  await expect(row.getByRole("alert")).toContainText("logo-final.png isn't an SVG or PNG image");
  await expect(row).toContainText("Saved");
  await expect(row).not.toContainText("unsaved");
  await expect(page.getByTestId("brand-save")).toBeDisabled();
});
