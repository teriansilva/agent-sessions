/** Workflows is a section of its own, and Library holds six (#2626), in a real browser on desktop
 *  and phone, both themes.
 *
 *  Entries moved between menus and three pages became tabs, but NO address changed: the section a
 *  path lights is its entry's place in `sections.ts`, never its prefix. So this spec walks both
 *  ways. From the menus: every moved entry is reachable from its new place and lights it. From the
 *  addresses: every old address (a bookmark, a link the server sends in a notification, an HQ
 *  screen directive's route) still opens its page and lights the new place. The Workflows menu's
 *  "Building blocks" is a label, not an entry: the arrow keys pass it. Reports is the artifacts
 *  page with a source filter and, on a row a workflow's run made, that workflow's name linking to
 *  it. Every tab holds 44 px, nothing clips at phone width, and the new text meets AA.
 *
 *  The bar's own geometry with five sections (every swept width, the tile sizes per band) is
 *  `mission-sections.spec.ts` and `headers-nightjar.spec.ts`.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  ACTIONS_PATH,
  ARTIFACTS_PATH,
  ARTIFACT_REPOS_PATH,
  AUTOMATIONS_PATH,
  AUTOMATION_NEW_PATH,
  MCP_PATH,
  MEMORY_PATH,
  MISSION_PLANS_PATH,
  PLAYBOOKS_PATH,
  SKILLS_PATH,
  SPECIALISTS_PATH,
  TEMPLATES_PATH,
  VARIABLES_PATH,
  WEBHOOKS_PATH,
  WEBHOOK_NEW_PATH,
  WORKFLOWS_PATH,
  artifactPath,
  automationPath,
  galleryPath,
  missionPlanPath,
  webhookPath,
  workflowPath,
} from "../src/lib/routes";
import { mockAutomations } from "./automations";
import { animationsSettled } from "./nightjarShell";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { mockWorkflows, workflow } from "./workflows";

const NOW = Math.floor(Date.now() / 1000);
const WF = workflow({ title: "Watch a price" });
const RUN_ID = "5449-5592-2107-4372";
const OWN_ID = "8023-1176-4490-6215";

function report(id: string, title: string, wf: { id: string; title: string } | null) {
  return {
    id,
    title,
    why: `Why ${title}`,
    kind: "file",
    revision: 1,
    created_at: NOW - 7200,
    updated_at: NOW - 720,
    origin: {
      engine: "claude",
      session_key: `claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b40${id.slice(0, 2)}`,
      cwd: "/home/operator/shop",
      project_id: null,
      mission_id: null,
    },
    visibility: "private",
    url: `/artifacts/${id}/`,
    public_url: null,
    public_since: null,
    files: 1,
    bytes: 2048,
    entry: "report.md",
    workflow: wf,
  };
}
const REPORTS = [
  report(RUN_ID, "Price watch", { id: String(WF.id), title: String(WF.title) }),
  report(OWN_ID, "Mockups for the setup page", null),
];

/** Every page this spec opens, over mocks: the catch-all first, so a later, more specific route
 *  wins. `asked` records the artifact list's queries (what the page SENT). */
async function setup(page: Page) {
  const asked: string[] = [];
  // Anything a page asks beyond what is mocked below fails like a missing route: each page then
  // shows its own "couldn't load" state inside its chrome, which is all this spec reads there.
  await page.route("**/api/**", (r) => r.fulfill({ status: 404, json: { detail: "not mocked" } }));
  await mockAutomations(page, { automations: [] });
  await mockRoster(page);
  await mockWorkflows(page, [WF]);
  await page.route("**/api/playbooks", (r) =>
    r.fulfill({ json: { playbooks: [], default: null, recovery_total: 0 } }),
  );
  await page.route("**/api/variables", (r) =>
    r.fulfill({
      json: {
        variables: [],
        collections: [],
        migration_required: false,
        limits: { variables_max: 200, collections_max: 100, secret_min: 8, value_max: 10000, name_max: 64 },
      },
    }),
  );
  await page.route("**/api/artifacts/settings", (r) =>
    r.fulfill({
      json: {
        enabled: true,
        artifacts: REPORTS.length,
        public: 0,
        bytes: 4096,
        public_available: true,
        caps: { revision_bytes: 1e8, revision_files: 2000, revisions: 20, total_bytes: 1e9 },
      },
    }),
  );
  await page.route(/\/api\/artifacts(\?.*)?$/, (r) => {
    const q = new URL(r.request().url()).searchParams;
    asked.push(q.toString());
    const source = q.get("source");
    const items = REPORTS.filter((a) => !source || (source === "workflow") === !!a.workflow);
    return r.fulfill({ json: { items, total: items.length, next_cursor: null } });
  });
  return { asked };
}

const bar = (page: Page) => page.locator(".hud-topbar");

/** Open a section's sub-menu from its chevron (a bottom sheet on a phone). */
async function openMenu(page: Page, id: "workflows" | "library") {
  // The phone drawer is modal and makes the header inert; close it first.
  if ((await page.locator(".app.navOpen").count()) > 0) {
    await page.keyboard.press("Escape");
    await expect(page.locator(".app.navOpen")).toHaveCount(0);
  }
  await bar(page).locator(`[data-testid="section-menu-${id}"]`).click();
  const panel = page.locator(`[data-testid="section-menu-${id}-panel"]`);
  await expect(panel).toBeVisible();
  return panel;
}

/** The lit section, and the menu entry that says "page". */
async function expectLit(
  page: Page,
  section: "workflows" | "library",
  entry: string,
  own: boolean,
) {
  const other = section === "workflows" ? "library" : "workflows";
  await expect(bar(page).locator(`[data-section="${section}"]`)).toHaveAttribute(
    "aria-current",
    own ? "page" : "true",
  );
  await expect(bar(page).locator(`[data-section="${other}"]`)).not.toHaveAttribute("aria-current");
  await expect(bar(page).locator('[data-section="mission"]')).not.toHaveAttribute("aria-current");
  const panel = await openMenu(page, section);
  await expect(panel.locator('a[aria-current="page"]')).toHaveText(entry);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
}

/** WCAG contrast of a text element against the first opaque background behind it. */
async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const rgba = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    let bgNode: Element | null = node;
    let bg = [0, 0, 0, 0];
    while (bgNode) {
      bg = rgba(getComputedStyle(bgNode).backgroundColor);
      if (bg[3] === 255) break;
      bgNode = bgNode.parentElement;
    }
    const fg = rgba(getComputedStyle(node).color);
    const lum = ([r, g, b]: number[]) =>
      [r, g, b]
        .map((v) => v / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0);
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
}

/** Every link of a tab strip holds 44 px, sits inside the viewport, and the strip is one row. */
async function tabsFit(page: Page, strip: Locator) {
  await animationsSettled(page);
  const vw = page.viewportSize()!.width;
  const boxes = await strip.getByRole("link").evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      return { name: e.textContent ?? "", x: r.x, right: r.right, y: r.y, h: r.height, cut: e.scrollWidth - e.clientWidth };
    }),
  );
  expect(boxes.length).toBeGreaterThan(1);
  for (const b of boxes) {
    expect(b.h, `${b.name} height`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(b.x, `${b.name} left`).toBeGreaterThanOrEqual(0);
    expect(b.right, `${b.name} right`).toBeLessThanOrEqual(vw + 0.5);
    expect(b.cut, `${b.name} text cut`).toBeLessThanOrEqual(1);
    expect(Math.abs(b.y - boxes[0].y), `${b.name} on the strip's one row`).toBeLessThan(1);
  }
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    "no sideways scroll",
  ).toBeLessThanOrEqual(0);
}

test("the bar has five sections; Workflows opens its list, and its menu holds Workflows, Reports and, under a label, Automations", async ({
  page,
}) => {
  await setup(page);
  await page.goto(TEMPLATES_PATH);
  const nav = bar(page).getByRole("navigation", { name: "Main sections" });
  await expect(nav.locator(".section-nav-label")).toHaveText(["Dashboard", "HQ", "Sessions", "Workflows", "Library"]);

  // The label is a link to the section's own page.
  await nav.getByRole("link", { name: "Workflows", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${WORKFLOWS_PATH}$`));
  await expect(page.getByTestId("workflows-page")).toBeVisible();
  await expectLit(page, "workflows", "Workflows", true);

  const panel = await openMenu(page, "workflows");
  await expect(panel.getByRole("menuitem")).toHaveText(["Workflows", "Reports", "Automations"]);
  // "Building blocks" is text between the entries: no link, no menu item, no tab stop.
  const label = panel.getByTestId("section-menu-group");
  await expect(label).toHaveText("Building blocks");
  expect(await label.evaluate((el) => [el.tagName, el.getAttribute("role"), el.tabIndex, !!el.closest("a")])).toEqual([
    "DIV",
    "presentation",
    -1,
    false,
  ]);
  await expect(panel.getByRole("link", { name: "Building blocks" })).toHaveCount(0);
  await expect(panel.getByRole("group", { name: "Building blocks" }).getByRole("menuitem")).toHaveText(["Automations"]);
  // It sits between Reports and Automations, and every entry is a 44 px row inside the viewport.
  const y = async (l: Locator) => (await l.boundingBox())!.y;
  expect(await y(label)).toBeGreaterThan(await y(panel.getByRole("menuitem", { name: "Reports" })));
  expect(await y(label)).toBeLessThan(await y(panel.getByRole("menuitem", { name: "Automations" })));
  const vw = page.viewportSize()!.width;
  for (const item of await panel.getByRole("menuitem").all()) {
    const b = (await item.boundingBox())!;
    expect(b.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(vw);
  }
  const lb = (await label.boundingBox())!;
  expect(lb.x).toBeGreaterThanOrEqual(0);
  expect(lb.x + lb.width).toBeLessThanOrEqual(vw);

  // Reports, from the menu.
  await panel.getByRole("menuitem", { name: "Reports" }).click();
  await expect(page).toHaveURL(new RegExp(`${ARTIFACTS_PATH}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Reports" })).toBeVisible();
  await expectLit(page, "workflows", "Reports", false);

  // Automations, from the menu: its `/mission/...` address, and Workflows lit (not HQ's Missions).
  await (await openMenu(page, "workflows")).getByRole("menuitem", { name: "Automations" }).click();
  await expect(page).toHaveURL(new RegExp(`${AUTOMATIONS_PATH}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Automations" })).toBeVisible();
  await expectLit(page, "workflows", "Automations", false);
});

test("Library holds six entries, Tools is the MCP servers page, and nothing that moved is left in it", async ({
  page,
}) => {
  await setup(page);
  await page.goto(WORKFLOWS_PATH);
  const panel = await openMenu(page, "library");
  await expect(panel.getByRole("menuitem")).toHaveText([
    "Prompt Templates",
    "Skills",
    "Specialists",
    "Playbooks",
    "Memory",
    "Tools",
  ]);
  await expect(panel.getByTestId("section-menu-group")).toHaveCount(0);
  expect(await panel.getByRole("menuitem").evaluateAll((els) => els.map((e) => e.getAttribute("href")))).toEqual([
    TEMPLATES_PATH,
    SKILLS_PATH,
    SPECIALISTS_PATH,
    PLAYBOOKS_PATH,
    MEMORY_PATH,
    MCP_PATH,
  ]);
  await panel.getByRole("menuitem", { name: "Tools" }).click();
  await expect(page).toHaveURL(new RegExp(`${MCP_PATH}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Tools" })).toBeVisible();
  await expectLit(page, "library", "Tools", false);
});

test("the sub-menus work from the keyboard, and the arrow keys pass the group label", async ({ page }) => {
  await setup(page);
  await page.goto(TEMPLATES_PATH);
  if ((await page.locator(".app.navOpen").count()) > 0) await page.keyboard.press("Escape");
  const chevron = bar(page).locator('[data-testid="section-menu-workflows"]');
  await chevron.focus();
  await page.keyboard.press("Enter");
  const panel = page.locator('[data-testid="section-menu-workflows-panel"]');
  await expect(panel).toBeVisible();
  const item = (name: string) => panel.getByRole("menuitem", { name, exact: true });
  await expect(item("Workflows")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(item("Reports")).toBeFocused();
  // The label sits between these two in the DOM; focus goes straight past it.
  await page.keyboard.press("ArrowDown");
  await expect(item("Automations")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(item("Workflows")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(item("Automations")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(item("Reports")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(item("Workflows")).toBeFocused();
  await page.keyboard.press("End");
  await expect(item("Automations")).toBeFocused();
  // Escape closes and gives focus back to the chevron; Enter on an entry goes there.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(chevron).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(item("Workflows")).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${AUTOMATIONS_PATH}$`));
  await expect(panel).toHaveCount(0);
});

test("Automations | Webhooks, Templates | Variables and Playbooks' Mission plans are tabs: each keeps its address, and the entry stays lit", async ({
  page,
}) => {
  await setup(page);

  // Automations | Webhooks.
  await page.goto(AUTOMATIONS_PATH);
  let strip = page.getByRole("navigation", { name: "Automations pages" });
  await expect(strip.getByRole("link")).toHaveText(["Automations", "Webhooks"]);
  await expect(strip.getByRole("link", { name: "Automations" })).toHaveAttribute("aria-current", "page");
  await tabsFit(page, strip);
  await strip.getByRole("link", { name: "Webhooks" }).click();
  await expect(page).toHaveURL(new RegExp(`${WEBHOOKS_PATH}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Webhooks" })).toBeVisible();
  strip = page.getByRole("navigation", { name: "Automations pages" });
  await expect(strip.getByRole("link", { name: "Webhooks" })).toHaveAttribute("aria-current", "page");
  await expect(strip.getByRole("link", { name: "Automations" })).not.toHaveAttribute("aria-current");
  await tabsFit(page, strip);
  await expectLit(page, "workflows", "Automations", false);
  await strip.getByRole("link", { name: "Automations" }).click();
  await expect(page).toHaveURL(new RegExp(`${AUTOMATIONS_PATH}$`));

  // Templates | Variables.
  await page.goto(TEMPLATES_PATH);
  strip = page.getByRole("navigation", { name: "Prompt Templates pages" });
  await expect(strip.getByRole("link")).toHaveText(["Templates", "Variables"]);
  await expect(strip.getByRole("link", { name: "Templates" })).toHaveAttribute("aria-current", "page");
  await tabsFit(page, strip);
  await strip.getByRole("link", { name: "Variables" }).click();
  await expect(page).toHaveURL(new RegExp(`${VARIABLES_PATH}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Variables & collections" })).toBeVisible();
  strip = page.getByRole("navigation", { name: "Prompt Templates pages" });
  await expect(strip.getByRole("link", { name: "Variables" })).toHaveAttribute("aria-current", "page");
  await tabsFit(page, strip);
  await expectLit(page, "library", "Prompt Templates", true);
  await strip.getByRole("link", { name: "Templates" }).click();
  await expect(page).toHaveURL(new RegExp(`${TEMPLATES_PATH}$`));

  // Playbooks: Yours | Shared with me | Mission plans | Public gallery.
  await page.goto(PLAYBOOKS_PATH);
  strip = page.getByRole("navigation", { name: "Playbook views" });
  await expect(strip.getByRole("link", { name: "Yours", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(strip.getByRole("link", { name: "Public gallery", exact: true })).toHaveAttribute(
    "href",
    galleryPath("playbook"),
  );
  await tabsFit(page, strip);
  await strip.getByRole("link", { name: "Mission plans", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${MISSION_PLANS_PATH}$`));
  // A tab with its own title, never a merged list.
  await expect(page.getByRole("heading", { level: 1, name: "Mission plans" })).toBeVisible();
  strip = page.getByRole("navigation", { name: "Playbook views" });
  await expect(strip.getByRole("link", { name: "Mission plans", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(strip.getByRole("link", { name: "Yours", exact: true })).not.toHaveAttribute("aria-current");
  await tabsFit(page, strip);
  await expectLit(page, "library", "Playbooks", false);
  await strip.getByRole("link", { name: "Yours", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${PLAYBOOKS_PATH}$`));

  // Skills has no Mission plans tab: it is Playbooks' page.
  await page.goto(SKILLS_PATH);
  await expect(page.getByRole("navigation", { name: "Skill views" }).getByRole("link", { name: "Mission plans" })).toHaveCount(0);
});

// Every address that had a Library entry before #2626, and the ones the server sends (a failed
// automation's `automationPath`, a published artifact's page). None redirects.
const OLD_ADDRESSES: [string, string, "workflows" | "library", string, boolean][] = [
  // path, what is on the page, the lit section, the menu entry that says "page", is it the section's own page
  [WORKFLOWS_PATH, '[data-testid="workflows-page"]', "workflows", "Workflows", true],
  [workflowPath(String(WF.id)), '[data-testid="workflow-page"]', "workflows", "Workflows", true],
  [ARTIFACTS_PATH, '[data-testid="artifacts-page"]', "workflows", "Reports", false],
  [artifactPath(RUN_ID), ".hud-topbar", "workflows", "Reports", false],
  [ARTIFACT_REPOS_PATH, '[data-testid="artifact-repos-page"]', "workflows", "Reports", false],
  [AUTOMATIONS_PATH, '[data-testid="automations-page"]', "workflows", "Automations", false],
  [AUTOMATION_NEW_PATH, ".hud-topbar", "workflows", "Automations", false],
  [automationPath("0a1b2c3d4e5f6a7b"), ".hud-topbar", "workflows", "Automations", false],
  [WEBHOOKS_PATH, '[data-testid="webhooks-page"]', "workflows", "Automations", false],
  [WEBHOOK_NEW_PATH, '[data-testid="webhook-new-page"]', "workflows", "Automations", false],
  [webhookPath("0a1b2c3d4e5f6a7b"), ".hud-topbar", "workflows", "Automations", false],
  [ACTIONS_PATH, '[data-testid="actions-page"]', "workflows", "Automations", false],
  [VARIABLES_PATH, 'h1:has-text("Variables & collections")', "library", "Prompt Templates", true],
  [MISSION_PLANS_PATH, '[data-testid="mission-plans-page"]', "library", "Playbooks", false],
  [missionPlanPath("plan-3fa9c1d2"), '[data-testid="mission-plans-page"]', "library", "Playbooks", false],
  [MCP_PATH, '[data-testid="mcp-index"]', "library", "Tools", false],
  [`${MCP_PATH}/new`, ".hud-topbar", "library", "Tools", false],
];

test("every old address still opens its page, without a redirect, and lights its new place", async ({ page }) => {
  test.setTimeout(120_000);
  await setup(page);
  for (const [path, onPage, section, entry, own] of OLD_ADDRESSES) {
    await test.step(path, async () => {
      await page.goto(path);
      await expect(page.locator(onPage).first()).toBeVisible();
      // The address is the one that was asked for: no redirect moved it.
      expect(new URL(page.url()).pathname).toBe(path);
      await expectLit(page, section, entry, own);
    });
  }
});

test("Reports: the source filter asks the server, and a workflow's report names its workflow and links to it", async ({
  page,
}) => {
  const { asked } = await setup(page);
  await page.goto(ARTIFACTS_PATH);
  const list = page.getByRole("list", { name: "Artifacts" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  // The lede says a report can be anything, and what agents call it.
  await expect(page.getByTestId("artifacts-page")).toContainText("A report can be any file or a whole static site");

  // The row a workflow's run made names the workflow, with a link to it; a session's own has none.
  const from = list.locator(`[data-artifact="${RUN_ID}"]`).getByTestId("report-workflow");
  await expect(from).toHaveText("From the workflow Watch a price");
  const link = from.getByRole("link", { name: "Watch a price" });
  await expect(link).toHaveAttribute("href", workflowPath(String(WF.id)));
  await expect(list.locator(`[data-artifact="${OWN_ID}"]`).getByTestId("report-workflow")).toHaveCount(0);
  // A 44 px target that is really the link's: a press near its top and bottom edge lands on it.
  await link.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await animationsSettled(page);
  const lb = (await link.boundingBox())!;
  expect(lb.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  const hits = await link.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [r.top + 2, r.bottom - 2].map((y) => {
      const hit = document.elementFromPoint(r.left + Math.min(r.width / 2, 20), y);
      return hit === el || el.contains(hit);
    });
  });
  expect(hits, "a press 2px inside the link's top and bottom edge is the link's").toEqual([true, true]);
  expect((await link.boundingBox())!.x + lb.width).toBeLessThanOrEqual(page.viewportSize()!.width);

  // The filter: three choices, sent to the server (it filters before it pages), kept in the URL.
  const seg = page.getByRole("radiogroup", { name: "Source" });
  await expect(seg.getByRole("radio")).toHaveText(["All", "From workflows", "From sessions"]);
  if (page.viewportSize()!.width <= 800)
    for (const control of await seg.getByRole("radio").all())
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await seg.getByText("From workflows", { exact: true }).click();
  await expect(page).toHaveURL(/source=workflow/);
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list.locator(`[data-artifact="${RUN_ID}"]`)).toBeVisible();
  expect(asked.some((q) => new URLSearchParams(q).get("source") === "workflow")).toBe(true);
  await expect(page.getByTestId("artifacts-active-filters")).toContainText("From workflows");
  await seg.getByText("From sessions", { exact: true }).click();
  await expect(page).toHaveURL(/source=session/);
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list.locator(`[data-artifact="${OWN_ID}"]`)).toBeVisible();
  expect(asked.some((q) => new URLSearchParams(q).get("source") === "session")).toBe(true);
  await seg.getByText("All", { exact: true }).click();
  await expect(page).not.toHaveURL(/source=/);
  await expect(list.getByRole("listitem")).toHaveCount(2);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);

  // The link goes to the workflow, which lights Workflows.
  await link.click();
  await expect(page).toHaveURL(new RegExp(`${workflowPath(String(WF.id))}$`));
  await expect(page.getByTestId("workflow-page")).toBeVisible();

  // A bookmarked filter opens filtered.
  await page.goto(`${ARTIFACTS_PATH}?source=workflow`);
  await expect(page.getByRole("list", { name: "Artifacts" }).getByRole("listitem")).toHaveCount(1);
});

for (const theme of ["dark", "light"] as const) {
  test(`the new text meets AA: the menu's group label, the tabs and a report's workflow line — ${theme}`, async ({
    page,
  }, info) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    await setup(page);
    await page.goto(ARTIFACTS_PATH);
    const from = page.getByTestId("report-workflow").first();
    await expect(from).toBeVisible();
    await animationsSettled(page);
    expect(await contrast(from), "the workflow line").toBeGreaterThanOrEqual(4.5);
    expect(await contrast(from.getByRole("link")), "the workflow link").toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: info.outputPath(`impl-reports-${info.project.name}-${theme}.png`), fullPage: true });

    const panel = await openMenu(page, "workflows");
    await animationsSettled(page);
    expect(await contrast(panel.getByTestId("section-menu-group")), "the group label").toBeGreaterThanOrEqual(4.5);
    for (const item of await panel.getByRole("menuitem").all())
      expect(await contrast(item), `menu entry ${await item.textContent()}`).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: info.outputPath(`impl-menu-${info.project.name}-${theme}.png`) });
    await page.keyboard.press("Escape");

    for (const [path, name] of [
      [AUTOMATIONS_PATH, "Automations pages"],
      [VARIABLES_PATH, "Prompt Templates pages"],
      [MISSION_PLANS_PATH, "Playbook views"],
    ] as const) {
      await page.goto(path);
      const strip = page.getByRole("navigation", { name });
      await expect(strip).toBeVisible();
      await animationsSettled(page);
      for (const tab of await strip.getByRole("link").all())
        expect(await contrast(tab), `${name}: ${await tab.textContent()}`).toBeGreaterThanOrEqual(4.5);
      await page.screenshot({ path: info.outputPath(`impl-tabs-${name.split(" ")[0]}-${info.project.name}-${theme}.png`) });
    }
  });
}
