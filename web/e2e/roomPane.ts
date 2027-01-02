/** A room's bar and its people panel, driven the way a person does (`components/rooms/RoomPane`):
 *  an action is a chip on a wide bar, or an entry of the bar's one menu once it is folded; the
 *  people are closed until asked for, beside the conversation or as a sheet over it. */
import { expect, type Page } from "@playwright/test";

/** Press one of the room's actions, wherever the bar has it. */
export async function roomAction(page: Page, id: string): Promise<void> {
  const chip = page.locator(`[data-head-action="${id}"]`);
  const trigger = page.locator('[data-testid="head-actions-menu"], [data-head-more]').first();
  await expect(chip.or(trigger).first()).toBeVisible();
  if (await chip.isVisible()) return chip.click();
  await trigger.click();
  await page.locator(`[data-head-menu-item="${id}"]`).click();
}

/** Close the people sheet, when they are open as one (it covers the conversation). */
export async function closePeople(page: Page): Promise<void> {
  const sheet = page.getByTestId("room-rail-sheet");
  if (!(await sheet.isVisible())) return;
  await page.locator("[data-rail-close]").click();
  await expect(sheet).toHaveCount(0);
}

/** The people panel, opened when it isn't open yet. */
export async function openPeople(page: Page): Promise<void> {
  const rail = page.getByTestId("room-rail-body");
  if (await rail.isVisible()) return;
  await roomAction(page, "people");
  await expect(rail).toBeVisible();
}

/** Share → one way of sharing: its chip opens a menu, the folded menu lists it directly. */
export async function roomShare(page: Page, id: "invite" | "public-link"): Promise<void> {
  const chip = page.locator('[data-head-action="share"]');
  const trigger = page.locator('[data-testid="head-actions-menu"], [data-head-more]').first();
  await expect(chip.or(trigger).first()).toBeVisible();
  await ((await chip.isVisible()) ? chip : trigger).click();
  await page.locator(`[data-head-menu-item="${id}"]`).click();
}
