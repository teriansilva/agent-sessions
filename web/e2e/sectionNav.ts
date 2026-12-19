import { expect, type Locator, type Page } from "@playwright/test";

/** The top bar's sections on EITHER form (#2756).
 *
 *  Above 800px the bar is a row: a labelled link per section, and a chevron (`section-menu-<id>`)
 *  opening a section's sub-menu. At ≤800px it is ONE switcher (`section-switcher`) whose "Go to"
 *  sheet lists every section but Dashboard (the logo is its link), each section's own row
 *  (`a[data-section]`) and its other entries (`a[data-subsection]`). The child that IS the
 *  section's own destination is the section's row on a phone, not a separate entry.
 *
 *  Specs reach destinations through these helpers so one spec runs unchanged in both Playwright
 *  projects. Decided from the viewport, not the project name: several specs resize mid-test. */

export const isPhoneBar = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 800;

/** The section ids in `sections.ts`. `ask` is Dashboard; `mission` is HQ. */
export type SectionKey = "ask" | "mission" | "sessions" | "workflows" | "library";

/** The child each section's own link points at (`sections.ts`): on a phone it has no entry of its
 *  own, the section's row is it. */
const OWN_CHILD: Partial<Record<SectionKey, string>> = {
  mission: "hq",
  sessions: "sessions",
  workflows: "workflows",
  library: "templates",
};

/** A modal drawer marks the header inert (#940): close it first, through its own dismiss path. */
async function closeDrawer(page: Page) {
  if ((await page.locator(".app.navOpen").count()) > 0) {
    await page.keyboard.press("Escape");
    await expect(page.locator(".app.navOpen")).toHaveCount(0);
  }
}

/** Open the menu that lists `section`'s entries and return its panel: the section's own sub-menu on
 *  the desktop row, the switcher's sheet on a phone. */
export async function openSectionMenu(page: Page, section: SectionKey): Promise<Locator> {
  await closeDrawer(page);
  if (isPhoneBar(page)) {
    await page.locator('.hud-topbar [data-testid="section-switcher"]').click();
    const panel = page.getByTestId("section-switcher-panel");
    await expect(panel).toBeVisible();
    return panel;
  }
  await page.locator(`.hud-topbar [data-testid="section-menu-${section}"]`).click();
  const panel = page.getByTestId(`section-menu-${section}-panel`);
  await expect(panel).toBeVisible();
  return panel;
}

/** The link a menu panel holds for `sub` of `section`, wherever this form puts it. */
export function subEntry(panel: Locator, page: Page, section: SectionKey, sub: string): Locator {
  if (isPhoneBar(page) && OWN_CHILD[section] === sub)
    return panel.locator(`a[data-section="${section}"]`);
  return panel.locator(`a[data-subsection="${sub}"]`);
}

/** Go to a section's own destination: its link on the row; on a phone its sheet row, or the logo
 *  for Dashboard. */
export async function goToSection(page: Page, section: SectionKey): Promise<void> {
  await closeDrawer(page);
  if (!isPhoneBar(page)) {
    await page.locator(`[data-testid="section-nav"] a[data-section="${section}"]`).click();
    return;
  }
  if (section === "ask") {
    await page.getByTestId("brand-home").click();
    return;
  }
  const panel = await openSectionMenu(page, section);
  await panel.locator(`a[data-section="${section}"]`).click();
}

/** Go to one entry of a section's menu. */
export async function goToSub(page: Page, section: SectionKey, sub: string): Promise<void> {
  const panel = await openSectionMenu(page, section);
  await subEntry(panel, page, section, sub).click();
}

/** A section's own link, where its `aria-current` lights: the row's link on the desktop; on a phone
 *  the sheet's row, so this opens the sheet. Not for Dashboard on a phone (the logo is its link). */
export async function sectionLink(page: Page, section: SectionKey): Promise<Locator> {
  if (!isPhoneBar(page)) {
    await closeDrawer(page);
    return page.locator(`[data-testid="section-nav"] a[data-section="${section}"]`);
  }
  const panel = await openSectionMenu(page, section);
  return panel.locator(`a[data-section="${section}"]`);
}
