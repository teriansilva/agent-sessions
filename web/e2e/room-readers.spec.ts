/** Who has read a message in a room (#2866 P2), in a real browser on desktop and phone: the
 *  symbol follows the readers, opens their list, and this page reports only what was on screen. */
import { expect, test, type Page } from "@playwright/test";

import { roomPath } from "../src/lib/routes";
import { animationsSettled } from "./nightjarShell";
import { mockStructuredGuidance } from "./structuredGuidanceFixture";
import { TOUCH_FLOOR } from "./touchTarget";
import { openPeople } from "./roomPane";

const RID = "0123456789abcdef0123456789abcdef";
const NOW = Math.floor(Date.now() / 1000);
type Json = Record<string, unknown>;

const person = (id: string, name: string, seq: number | null, over: Json = {}): Json => ({
  id, kind: "peer", name, seq, at: seq ? NOW : null, from: 1, left: false, ...over,
});

async function room(page: Page, count: number, theme = "dark") {
  await mockStructuredGuidance(page, "claude-api", "interrupt", theme);
    const messages = Array.from({ length: count }, (_, i) => ({
    seq: i + 1, author: "m-me", text: `Message ${i + 1}`, ts: NOW, dispatch: null, addressed: [], attachments: [],
  }));
  const members: Json[] = [
    { id: "m-me", kind: "operator", nickname: "You", joined: NOW, left: null },
    ...["Jana", "Tom"].map((nickname, i) => ({ id: `p${i + 1}`, kind: "peer", nickname, joined: NOW, left: null })),
  ];
  const state = { tag: "a1", people: [person("p1", "Jana", 0), person("p2", "Tom", 0)], members, seen: [] as number[] };
  await page.route(`**/api/rooms/${RID}/seen`, (r) => {
    state.seen.push(r.request().postDataJSON().seq);
    return r.fulfill({ json: { moved: true } });
  });
  await page.route(new RegExp(`/api/rooms/${RID}(/messages)?(\\?.*)?$`), (r) => {
    const url = new URL(r.request().url());
    if (!url.pathname.endsWith("/messages"))
      return r.fulfill({ json: { id: RID, title: "Release", created: NOW, archived: null, last_seq: count, last_message: NOW, members, dispatches: [] } });
    const changed = url.searchParams.get("reads") !== state.tag;
    return r.fulfill({ json: {
      messages: url.searchParams.get("after") ? [] : messages, dispatches: [], last_seq: count, more_before: false, open: [],
      ...(changed ? { reads: { tag: state.tag, people: state.people, more: 0 } } : {}),
    } });
  });
  return state;
}
const row = (page: Page, seq: number) => page.locator(`article[data-seq="${seq}"]`);

for (const theme of ["dark", "light"]) {
  test(`the symbol follows the readers and opens their list (${theme})`, async ({ page }, testInfo) => {
    const state = await room(page, 2, theme);
    await page.goto(roomPath(RID));
    const symbol = row(page, 2).getByTestId("read-by");
    await expect(symbol.locator('[data-receipt="sent"]')).toBeVisible();
    state.people = [person("p1", "Jana", 2), person("p2", "Tom", null)];
    state.tag = "a2";
    await expect(symbol.locator('[data-receipt="delivered"]')).toBeVisible();
    await expect(row(page, 2).getByTestId("read-faces")).toHaveText("J");

    // What a finger hits is larger than the symbol.
    const hit = await symbol.evaluate((e) => parseFloat(getComputedStyle(e, "::after").height));
    expect(hit).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    await symbol.click();
    const list = row(page, 2).getByRole("list", { name: "Who has read it" });
    await expect(list.locator('[data-reader="Jana"] [data-receipt="read"]')).toBeVisible();
    await expect(list.locator('[data-reader="Tom"]')).toContainText("can't tell");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await animationsSettled(page);
    await page.screenshot({ path: testInfo.outputPath(`readers-${theme}.png`) });
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(symbol).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(list).toBeVisible();
    await page.keyboard.press("Space");
    await expect(list).toHaveCount(0);

    state.people = [person("p1", "Jana", 2), person("p2", "Tom", 2)];
    state.tag = "a3";
    await expect(symbol.locator('[data-receipt="read"]')).toBeVisible();
  });
}

test("the page reports what was on screen, never what was only fetched or in a hidden tab", async ({ page }) => {
  await page.addInitScript(() => {
    let hidden = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    (window as unknown as { show: () => void }).show = () => {
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
  const state = await room(page, 40);
  await page.goto(roomPath(RID));
  await expect(row(page, 40)).toBeAttached();
  // Drawn in a hidden tab, and scrolled away from the end before anyone looks.
  await row(page, 5).evaluate((e) => e.scrollIntoView({ block: "end" }));
  await page.waitForTimeout(3_500);
  expect(state.seen).toEqual([]);
  await page.evaluate(() => (window as unknown as { show: () => void }).show());
  await expect.poll(() => state.seen.length).toBe(1);
  expect(state.seen[0]).toBeGreaterThan(0);
  expect(state.seen[0]).toBeLessThan(20);
  await row(page, 40).evaluate((e) => e.scrollIntoView({ block: "end" }));
  await expect.poll(() => state.seen.at(-1), { timeout: 8_000 }).toBe(40);
  const reports = state.seen.length;
  await page.waitForTimeout(3_500);
  expect(state.seen).toHaveLength(reports); // nothing moved, nothing sent
});

test("someone who starts reading along joins the people list", async ({ page }) => {
  const state = await room(page, 1);
  await page.goto(roomPath(RID));
  await openPeople(page);
  const people = page.getByTestId("room-people");
  await expect(people).toContainText("Tom");
  await expect(people).not.toContainText("Alex");
  state.members.push({ id: "v1", kind: "visitor", nickname: "Alex", joined: NOW, left: null });
  state.people.push(person("v1", "Alex", 1, { kind: "visitor" }));
  state.tag = "a3";
  await expect(people).toContainText("Alex");
  await expect(page.getByText("The others here see what you have read.")).toBeVisible();
});
