import { expect, test, type Page } from "@playwright/test";

// The Library's card pages with any number of items (#3008): a first screenful is drawn and the
// rest while scrolling; the search goes over all of them, and a skill's row still says its size.

const COUNT = 2000;
const SKILLS = Array.from({ length: COUNT }, (_, i) => ({
  id: `skill-${i}`,
  revision: "a".repeat(64),
  files: { "SKILL.md": `---\nname: Skill ${i}\n---` },
  sizes: { "SKILL.md": 1024, "ref/notes.md": 2048 },
  gallery_origin: null,
  repo_origin: null,
  editable: true,
}));
const PLANS = Array.from({ length: COUNT }, (_, i) => ({
  id: `plan-${i}`,
  version: 1,
  revision: 1,
  archived: false,
  title: `Plan ${i}`,
  summary: "",
  origin_kind: "file",
  created_at: 1,
  updated_at: 1,
  counts: { objectives: 1, slots: 1, steps: 1 },
}));

async function boot(page: Page) {
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({ json: { csrf: "x", new_session_engines: [], terminal_backend: "ws", auth_mode: "none" } }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } } }),
  );
  await page.route("**/api/pulse/notifications**", (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route("**/api/share/imports", (r) => r.fulfill({ json: { imports: {} } }));
  await page.route("**/api/library/skills", (r) => r.fulfill({ json: { skills: SKILLS } }));
  await page.route(/\/api\/mission-plans(\?.*)?$/, (r) => r.fulfill({ json: { plans: PLANS } }));
}

for (const { name, path, grid, last } of [
  { name: "skills", path: "/library/skills", grid: "skill-grid", last: "skill-1999" },
  { name: "mission plans", path: "/library/mission-plans", grid: "mission-plan-grid", last: "Plan 1999" },
])
  test(`two thousand ${name}: opened at once, all of them reachable`, async ({ page }) => {
    await boot(page);
    await page.goto(path);
    const cards = page.getByTestId(grid).locator(":scope > *");
    await expect(cards.first()).toBeVisible();
    const before = await cards.count();
    expect(before).toBeLessThan(400);

    // The import tile closes the grid; coming near it draws more cards in front of it.
    await cards.nth(before - 1).scrollIntoViewIfNeeded();
    await expect.poll(() => cards.count()).toBeGreaterThan(before);
    await expect(cards.last()).toHaveAttribute("data-testid", "library-import-tile");

    // The search goes over all of them, drawn or not.
    await page.getByRole("searchbox").filter({ visible: true }).first().fill(last);
    await expect(page.getByTestId(grid).getByText(last, { exact: true })).toBeVisible();
    await expect(cards).toHaveCount(2);
  });

test("a skill's card counts and sizes its files from the list", async ({ page }) => {
  await boot(page);
  await page.goto("/library/skills");
  const card = page.getByTestId("skill-card-skill-0");
  await expect(card).toContainText("2 files");
  await expect(card).toContainText("3.0 KB");
});

test("a search that swaps in as many other cards still shows all of them (no tile closes this grid)", async ({ page }) => {
  await boot(page);
  const plans = ["Alpha", "Beta"].flatMap((word) =>
    PLANS.slice(0, 300).map((p, i) => ({ ...p, id: `${word}-${i}`, title: `${word} ${i}`, archived: true })),
  );
  await page.route(/\/api\/mission-plans(\?.*)?$/, (r) => r.fulfill({ json: { plans } }));
  await page.goto("/library/mission-plans");
  await page.getByRole("button", { name: /^Archived/ }).click();
  const search = page.getByRole("searchbox").filter({ visible: true }).first();
  const cards = page.getByTestId("mission-plan-grid").locator(":scope > *");
  await search.fill("Alpha");
  await expect(cards.first()).toContainText("Alpha");
  await search.fill("Beta");
  await expect(cards.first()).toContainText("Beta");
  await expect(async () => {
    await cards.last().scrollIntoViewIfNeeded({ timeout: 1000 });
    expect(await cards.count()).toBe(300);
  }).toPass();
});
