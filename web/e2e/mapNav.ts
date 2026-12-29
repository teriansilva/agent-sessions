import { type Page } from "@playwright/test";

import { goToSub } from "./sectionNav";

/** Go to the SESSIONS MAP through whichever nav is reachable right now (#1058, #1069).
 *
 *  Since #1069 the map is not a top-level section: it is behind the Sessions chevron in the top
 *  bar (a portalled menu; on a phone the switcher's sheet, #2756), and the phone drawer no longer
 *  repeats the nav. When the mobile drawer is open it is a MODAL and the shell marks the header
 *  `inert` (#940), so the bar resolves, looks visible and can never be clicked — the drawer is
 *  closed first (Escape, its own dismiss path). `sectionNav.ts` does both. */
export async function openMapFromNav(page: Page): Promise<void> {
  await goToSub(page, "sessions", "map");
}
