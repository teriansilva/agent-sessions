import { expect, test, type Page } from "@playwright/test";

// A library of any size (#3008): the page draws a first screenful and the rest while scrolling, so
// it opens as fast with 2,000 templates as with 60, and every one can still be reached.

const COUNT = 2000;
const TEMPLATES = Array.from({ length: COUNT }, (_, i) => ({
  id: `t${i}`,
  name: `Template ${i}`,
  description: "",
  tags: [],
  body: `Step ${i}. ` + "Do the work carefully. ".repeat(20),
  fields: [],
  images: [],
  used_count: 0,
  last_used_at: null,
  created_at: 1,
  updated_at: 10,
}));

async function boot(page: Page) {
  await page.route("**/api/config", (r) =>
    r.fulfill({ json: { csrf: "x", new_session_engines: [], terminal_backend: "ws", auth_mode: "none" } }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route("**/api/system", (r) => r.fulfill({ json: {} }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } } }),
  );
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/notifications**", (r) => r.fulfill({ json: { notifications: [] } }));
  await page.route(/\/api\/templates(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        templates: TEMPLATES,
        limits: {
          name_max: 120, description_max: 300, tags_max: 8, body_max: 100_000, fields_max: 12,
          label_max: 64, default_max: 500, images_max: 8, image_suffixes: [".png"],
        },
      },
    }),
  );
}

test("two thousand templates: opened at once, all of them reachable", async ({ page }) => {
  await boot(page);
  await page.goto("/templates");
  const cards = page.locator("[data-template-id]");
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeLessThan(400);

  // Scrolling brings more, in order and without a gap.
  const before = await cards.count();
  await cards.nth(before - 1).scrollIntoViewIfNeeded();
  await expect.poll(() => cards.count()).toBeGreaterThan(before);
  const ids = await cards.evaluateAll((els) => els.map((e) => e.getAttribute("data-template-id")));
  expect(ids).toEqual(TEMPLATES.slice(0, ids.length).map((t) => t.id));

  // The search goes over all of them, drawn or not.
  await page.getByRole("searchbox").filter({ visible: true }).first().fill("template 1999");
  await expect(page.locator('[data-template-id="t1999"]')).toBeVisible();
  await expect(cards).toHaveCount(1);
});
