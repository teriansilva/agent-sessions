/** Library: Templates, Variables, Memory, Automations, Skills and Playbooks, under one section.
 *  The public gallery is a view inside Skills and Playbooks, not an entry of its own (#1440).
 *
 *  Library is a split control like Sessions: the label goes to Templates (its first child), and
 *  its chevron opens a menu naming all six. Automations moved here from Missions but kept its
 *  `/mission/...` URL, so on its routes LIBRARY is the section that lights up, not Missions.
 *  Checklists were removed (#1653): both of their old addresses land on Playbooks. A real browser, because
 *  the menu is a portalled popover in the top bar and "where am I" is `aria-current` on laid-out
 *  links.
 */
import { expect, test, type Page } from "@playwright/test";

import {
  AUTOMATIONS_PATH,
  LEGACY_CHECKLISTS_PATH,
  MISSION_PATH,
  PLAYBOOKS_PATH,
  TEMPLATES_PATH,
  VARIABLES_PATH,
} from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";
import { commonMocks } from "./mission-directions";
import { mockMissions } from "./mission-console";

async function libraryMenu(page: Page) {
  // The phone drawer is modal and makes the header inert; close it first, as `openMapFromNav` does.
  if ((await page.locator(".app.navOpen").count()) > 0) {
    await page.keyboard.press("Escape");
    await expect(page.locator(".app.navOpen")).toHaveCount(0);
  }
  await page.locator('.hud-topbar [data-testid="section-menu-library"]').click();
  return page.locator('[data-testid="section-menu-library-panel"]');
}

test.beforeEach(async ({ page }) => {
  await commonMocks(page);
  await mockMissions(page);
  await page.route("**/api/pulse/orchestrator", (r) =>
    r.fulfill({ status: 500, json: { detail: "off" } }),
  );
});

test("Library names Templates, Variables, Memory, Artifacts, Automations, Skills and Playbooks; HQ has its own menu", async ({
  page,
}) => {
  await page.goto(MISSION_PATH);
  await expect(
    page.locator('.hud-topbar [data-testid="section-menu-mission"]'),
  ).toHaveCount(1);
  const menu = await libraryMenu(page);
  await expect(menu.locator("a[data-subsection]")).toHaveText([
    "Workflows",
    "Prompt Templates",
    "Variables",
    "MCP servers",
    "Memory",
    "Artifacts",
    "Automations",
    "Actions",
    "Webhooks",
    "Skills",
    "Specialists",
    "Playbooks",
    "Mission plans",
  ]);
  await menu.locator('a[data-subsection="automations"]').click();
  await expect(page).toHaveURL(new RegExp(`${AUTOMATIONS_PATH}$`));
  // On a child's route the parent says "you are in here", not "you are exactly here" — and it is
  // LIBRARY, not Missions, although the URL still starts with /mission.
  const bar = page.locator(".hud-topbar");
  await expect(bar.locator('[data-section="library"]')).toHaveAttribute("aria-current", "true");
  await expect(bar.locator('[data-section="mission"]')).not.toHaveAttribute("aria-current");

  const again = await libraryMenu(page);
  await expect(again.locator('a[data-subsection="automations"]')).toHaveAttribute(
    "aria-current",
    "page",
  );

  // The label and the menu's first entry go to Templates.
  await again.locator('a[data-subsection="templates"]').click();
  await expect(page).toHaveURL(new RegExp(`${TEMPLATES_PATH}$`));
  await expect(bar.locator('[data-section="library"]')).toHaveAttribute("aria-current", "page");
});

test("Variables has a Library entry and its own screen", async ({ page }) => {
  await page.route("**/api/variables", (r) => r.fulfill({ json: {
    variables: [], collections: [], migration_required: false,
    limits: { variables_max: 200, collections_max: 100, secret_min: 8, value_max: 10000, name_max: 64 },
  } }));
  await page.goto(MISSION_PATH);
  const menu = await libraryMenu(page);
  await menu.locator('a[data-subsection="variables"]').click();
  await expect(page).toHaveURL(new RegExp(`${VARIABLES_PATH}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Variables & collections" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New variable", exact: true })).toBeEnabled();
  await expect(page.locator('.hud-topbar [data-section="library"]')).toHaveAttribute("aria-current", "true");
  const again = await libraryMenu(page);
  await expect(again.locator('a[data-subsection="variables"]')).toHaveAttribute("aria-current", "page");
});

test("Playbooks has a Library entry, your playbooks and a Public gallery tab", async ({ page }) => {
  await page.route("**/api/playbooks", (r) => r.fulfill({ json: { playbooks: [], default: null, recovery_total: 0 } }));
  await page.goto(MISSION_PATH);
  const menu = await libraryMenu(page);
  await menu.locator('a[data-subsection="playbooks"]').click();
  await expect(page).toHaveURL(new RegExp(`${PLAYBOOKS_PATH}$`));
  const pg = page.getByTestId("playbooks-page");
  await expect(pg.getByRole("heading", { level: 1, name: "Playbooks" })).toBeVisible();
  await expect(pg).toContainText("No playbooks on this host.");
  await expect(pg.getByLabel("Search playbooks")).toBeVisible();
  await expect(pg.getByRole("link", { name: "Yours", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(pg.getByRole("link", { name: "Public gallery", exact: true })).toBeVisible();
  // #2144: Import from file is reachable from the empty library too.
  await expect(pg.getByTestId("library-import-tile")).toBeVisible();
});

test("both old checklist addresses land on Playbooks (#1653), and Settings lists no Checklists", async ({
  page,
}) => {
  await page.route("**/api/playbooks", (r) => r.fulfill({ json: { playbooks: [], default: null, recovery_total: 0 } }));
  for (const old of ["/settings/ai-playbooks", LEGACY_CHECKLISTS_PATH]) {
    await page.goto(old);
    await expect(page).toHaveURL(new RegExp(`${PLAYBOOKS_PATH}$`));
    await expect(page.getByTestId("playbooks-page")).toBeVisible();
    await expect(page.locator('.hud-topbar [data-section="library"]')).toHaveAttribute("aria-current", "true");
  }

  // Settings' own navigation has rendered (it links its sections) and no longer links the old tab.
  await page.goto(settingsPath());
  const nav = page.getByRole("navigation", { name: "Settings" }).first();
  await expect(nav.locator(`a[href="${settingsPath("ai-hq")}"]`)).toHaveCount(1);
  await expect(nav.locator('a[href="/settings/ai-playbooks"]')).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Checklists", exact: true })).toHaveCount(0);
});
