import { expect, test, type Page } from "@playwright/test";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { isMobile, noHorizontalOverflow } from "./shareFixture";
import { outsideSkillsPath } from "../src/lib/routes";

// #2849: Library → Skills → Outside libraries, in a real browser on the desktop project and on the
// mobile one at the smallest supported phone width (320 px). The backend is a small model of
// `routes/skill_sources.py`, so the spec asserts the calls the page really makes.

const LONG = "a-skill-whose-name-is-as-long-as-the-library-allows-it-to-be-aaa";
const SOURCE = { id: "hermes-agent", name: "Hermes Agent", url: "https://github.com/example/skills", command: "hermes" };
const COMMIT = "a1b2c3d".padEnd(40, "0");
const CATEGORIES = ["finance", "productivity", "software-development", "autonomous-ai-agents"];

function row(i: number, over: Record<string, unknown> = {}) {
  const id = `skill-${i}`;
  const category = CATEGORIES[i % CATEGORIES.length];
  return {
    path: `skills/${category}/${id}`,
    id,
    name: id,
    about: "Prepare a monthly report from a folder of receipts and say which ones are missing.",
    category,
    licence: "MIT",
    author: "Acme",
    version: "1.0.0",
    platforms: ["linux", "macos"],
    commands: [],
    env: [],
    accounts: [],
    requires: "",
    toolsets: [],
    uses: { tools: [], command: false, home: false },
    read: true,
    files: 2,
    bytes: 4200,
    scripts: 0,
    refused: [],
    digest: `d${i}`,
    ...over,
  };
}
const OWN = row(0, {
  id: LONG,
  name: LONG,
  path: `optional-skills/finance/${LONG}`,
  scripts: 1,
  commands: ["pdftk"],
  uses: { tools: ["delegate_task", "vision_analyze"], command: true, home: true },
});
const HUGE = row(1, { refused: ["it has 67 files (the Library takes at most 64)"] });
const SKILLS = [OWN, HUGE, ...Array.from({ length: 40 }, (_, i) => row(i + 2))];
const SCRIPT = `print("${"x".repeat(300)}")\n`;

async function open(page: Page, path: string, first: "fresh" | "none" = "fresh") {
  const imports: Record<string, unknown>[] = [];
  let reads = 0;
  let mine: Record<string, unknown>[] = [];
  const view = () => ({
    source: SOURCE,
    listing: { commit: COMMIT, read_at: Date.now() / 1000 - 300, stale: false, skills: SKILLS, more: 0 },
  });
  await page.route("**/api/config", (r) =>
    r.fulfill({ json: { csrf: "x", new_session_engines: ["claude"], terminal_backend: "ws", auth_mode: "none" } }),
  );
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/library/skills", (r) => r.fulfill({ json: { skills: mine } }));
  await page.route("**/api/library/skills/*", (r) => r.fulfill({ json: mine[0] }));
  await page.route("**/api/library/skill-sources", (r) => r.fulfill({ json: { sources: [SOURCE] } }));
  await page.route("**/api/library/skill-sources/hermes-agent", (r) =>
    r.fulfill({ json: first === "none" && !reads ? { source: SOURCE, listing: null } : view() }),
  );
  await page.route("**/api/library/skill-sources/hermes-agent/refresh", (r) => {
    reads++;
    return r.fulfill({ json: view() });
  });
  await page.route("**/api/library/skill-sources/hermes-agent/skill?*", (r) => {
    const found = SKILLS.find((s) => s.path === new URL(r.request().url()).searchParams.get("path"));
    return r.fulfill({
      json: {
        ...found,
        source: SOURCE,
        commit: COMMIT,
        contents: [
          { path: "SKILL.md", bytes: 80, lines: 3, flag: "", text: "# Report\n\n<script>window.hacked = 1</script>\n" },
          { path: "scripts/report.py", bytes: SCRIPT.length, lines: 1, flag: "script", text: SCRIPT },
        ],
      },
    });
  });
  await page.route("**/api/library/skill-sources/hermes-agent/import", (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>;
    imports.push(body);
    const saved = {
      id: body.new_id,
      revision: "r".repeat(64),
      files: { "SKILL.md": "# Report\n" },
      gallery_origin: null,
      repo_origin: { url: SOURCE.url, commit: COMMIT, path: body.path, unverified: true },
      editable: true,
    };
    mine = [saved];
    return r.fulfill({ status: 201, json: saved });
  });
  await mockRoster(page, { claude: {} });
  await page.goto(path);
  return { imports, reads: () => reads };
}

test.beforeEach(async ({ page }, info) => {
  if (info.project.name === "mobile") await page.setViewportSize({ width: 320, height: 780 });
});

test("find a skill, read it in full, import it, and see it marked in the list", async ({ page }) => {
  const app = await open(page, outsideSkillsPath(), "none");
  const grid = page.getByTestId("outside-grid");
  await expect(grid.locator("article")).toHaveCount(SKILLS.length);
  expect(app.reads()).toBe(1);
  await noHorizontalOverflow(page);
  for (const control of [
    page.getByRole("button", { name: "Refresh" }),
    page.getByLabel("Category"),
    page.getByRole("link", { name: "Outside libraries" }),
  ])
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);

  await page.getByLabel("Category").selectOption("finance");
  await page.getByLabel("Search this library").fill("allows");
  await expect(grid.locator("article")).toHaveCount(1);
  await grid.getByRole("link", { name: LONG }).click();

  await expect(page.getByRole("heading", { level: 1, name: LONG })).toBeVisible();
  await expect(page.getByText("<script>window.hacked = 1</script>")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked)).toBeUndefined();
  await page.getByText("scripts/report.py").click();
  await noHorizontalOverflow(page);
  await expect(page.getByRole("region", { name: "Written for Hermes Agent" })).toContainText("delegate_task");

  await page.getByLabel("Save as").fill("monthly-report");
  await page.getByRole("button", { name: "Import skill" }).click();
  await expect(page.getByText("monthly-report is in your Library.")).toBeVisible();
  expect(app.imports).toEqual([{ path: OWN.path, digest: "d0", new_id: "monthly-report" }]);
  await noHorizontalOverflow(page);

  await page.getByRole("link", { name: "All skills in Hermes Agent" }).click();
  await expect(grid.locator("article")).toHaveCount(1); // the search is still there
  await expect(grid.getByTestId("in-your-library")).toBeVisible();
});

test("a skill that can't be kept says why; its link opens it directly", async ({ page }) => {
  await open(page, outsideSkillsPath(SOURCE.id, HUGE.path));
  await expect(page.getByRole("region", { name: "This skill can't be imported" })).toContainText("67 files");
  await expect(page.getByRole("button", { name: "Import skill" })).toHaveCount(0);
  await noHorizontalOverflow(page);
});

test("the four tabs of Skills fit one row on a phone", async ({ page }) => {
  test.skip(!isMobile(page), "a phone's width is the question");
  await open(page, outsideSkillsPath());
  const tabs = page.getByRole("navigation", { name: "Skill views" }).getByRole("link");
  await expect(tabs).toHaveCount(4);
  const boxes = await tabs.evaluateAll((els) =>
    els.map((e) => ({ top: e.getBoundingClientRect().top, cut: e.scrollWidth > e.clientWidth, right: e.getBoundingClientRect().right })),
  );
  expect(new Set(boxes.map((b) => b.top)).size).toBe(1);
  expect(boxes.some((b) => b.cut)).toBe(false);
  expect(Math.max(...boxes.map((b) => b.right))).toBeLessThanOrEqual(320);
});
