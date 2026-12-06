import { expect, test, type Page } from "@playwright/test";

// #2511: variable and secret names up to 64 characters (operator report, 2026-12-06: "I can't
// create my variables because the names are too long"). The name input held 32 characters, so a
// longer name was cut off as it was typed. On a phone a 64-character name must also not push the
// Variables list or the form wider than the screen.

const LONG = "supabase_service_role_key_for_the_production_environment_eu_west"; // 64
const LIMITS = { variables_max: 100, value_max: 2000, name_max: 64, secret_min: 8, collections_max: 50 };

async function boot(page: Page, created: { name: string }[] = []) {
  const rows = [
    {
      id: "id-long", name: LONG, kind: "secret",
      definition: { value_type: "text", label: LONG },
      set: true, needs_reentry: false, agent_access: true, projects: [], created_at: 1, updated_at: 10,
    },
    {
      id: "id-text", name: "api_host", kind: "text",
      definition: { value_type: "text", label: "API host" },
      value: "staging.example.test", set: true, needs_reentry: false, agent_access: false, projects: [], created_at: 1, updated_at: 9,
    },
  ];
  await page.route("**/api/config", (r) => r.fulfill({ json: { csrf: "x", new_session_engines: [], terminal_backend: "ws", auth_mode: "none" } }));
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
  await page.route(/\/api\/variables(\/.*)?$/, (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/api/variables" && r.request().method() === "POST") {
      const body = r.request().postDataJSON() as { name: string; kind: string; definition: object };
      created.push(body);
      return r.fulfill({
        status: 201,
        json: { id: "id-new", name: body.name, kind: body.kind, definition: body.definition, set: true, needs_reentry: false,
                agent_access: false, projects: [], value: "", created_at: 2, updated_at: 2 },
      });
    }
    if (path === "/api/variables") {
      return r.fulfill({ json: { variables: rows, collections: [], migration_required: false, limits: LIMITS } });
    }
    if (path.endsWith("/access-log")) return r.fulfill({ json: { entries: [] } });
    return r.fulfill({ status: 404, json: { detail: "unknown" } });
  });
}

/** Nothing on the page scrolls sideways: the document, and the list/form section itself. */
async function expectNoSidewaysOverflow(page: Page) {
  const widths = await page.evaluate(() => {
    const doc = document.scrollingElement!;
    const section = document.querySelector('section[aria-label="Variables"], section[aria-label="Edit library item"]');
    return {
      doc: [doc.scrollWidth, doc.clientWidth],
      section: section ? [section.scrollWidth, section.clientWidth] : [0, 0],
    };
  });
  expect(widths.doc[0], "document scrolls sideways").toBeLessThanOrEqual(widths.doc[1]);
  expect(widths.section[0], "the Variables section scrolls sideways").toBeLessThanOrEqual(widths.section[1]);
}

test("a 64-character name can be typed in full and fits the screen", async ({ page, isMobile }) => {
  await page.setViewportSize(isMobile ? { width: 412, height: 800 } : { width: 1280, height: 800 });
  await boot(page);
  await page.goto("/library/variables");

  const row = page.getByRole("article", { name: LONG });
  await expect(row).toBeVisible();
  await expectNoSidewaysOverflow(page);
  // The long name wraps: the row's Edit button stays inside the screen's width, not pushed past
  // its right edge (vertical position is the list's scroll, not this test's concern).
  const edit = await row.getByRole("button", { name: `Edit ${LONG}` }).boundingBox();
  expect(edit).not.toBeNull();
  expect(edit!.x).toBeGreaterThanOrEqual(0);
  expect(edit!.x + edit!.width).toBeLessThanOrEqual(page.viewportSize()!.width);

  await page.getByRole("button", { name: "New variable" }).click();
  const input = page.getByRole("textbox", { name: "Name", exact: true });
  await input.pressSequentially(LONG + "_x");
  await expect(input).toHaveValue(LONG); // the 64 characters, and not one more
  await expect(page.getByText("Up to 64 characters.", { exact: false })).toBeVisible();
  await expectNoSidewaysOverflow(page);
});

test("Save creates a variable with the whole 64-character name", async ({ page }) => {
  const created: { name: string }[] = [];
  await boot(page, created);
  await page.goto("/library/variables");
  await page.getByRole("button", { name: "New variable" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(LONG);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  // Hermes on #2513: the form took 64 characters but Save's own check still stopped at 32.
  await expect(page.getByText("up to 32", { exact: false })).toHaveCount(0);
  await expect.poll(() => created.map((c) => c.name)).toEqual([LONG]);
});
