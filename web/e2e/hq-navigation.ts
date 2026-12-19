import { expect, type Page } from "@playwright/test";

import { openSectionMenu, subEntry } from "./sectionNav";

/** Use the shell's HQ menu (a phone: the switcher's sheet, #2756), so a Missions round trip
 *  exercises client-side navigation. */
export async function openMissionsView(page: Page) {
  const panel = await openSectionMenu(page, "mission");
  const link = subEntry(panel, page, "mission", "missions");
  await expect(link).toHaveAttribute("href", "/mission");
  await link.click();
}
