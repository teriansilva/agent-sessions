/** Message receipts (#2866 P1), in a real browser on desktop and phone: one symbol per sent message
 *  in an API chat and a room, words only where something is wrong, and read told apart from
 *  delivered by shape. The public link's symbols are in `public-share.spec.ts`'s viewer. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { roomPath } from "../src/lib/routes";
import { animationsSettled } from "./nightjarShell";
import { ACTIVE, ID, QUEUED, mockStructuredGuidance } from "./structuredGuidanceFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const RID = "0123456789abcdef0123456789abcdef";
const NOW = Math.floor(Date.now() / 1000);
type Json = Record<string, unknown>;

const symbol = (row: Locator, state: string) => row.locator(`[data-receipt="${state}"]`);
const noSideways = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

for (const theme of ["dark", "light"]) {
  test(`an API chat: picked up, queued, and no status sentence (${theme})`, async ({ page }, testInfo) => {
    await mockStructuredGuidance(page, "claude-api", "interrupt", theme);
    await page.goto(`/s/claude-api/${ID}`);
    const turn = (text: string) => page.getByTestId("structured-turn").filter({ hasText: text });
    const running = turn("Check startup.");
    const queued = turn("Only inspect the files.");
    await expect(symbol(running, "read")).toBeVisible();
    await expect(symbol(queued, "sent")).toBeVisible();
    // Read is a filled plate, delivered and sent are not: a difference without colour.
    const plate = (l: Locator) => l.evaluate((e) => getComputedStyle(e).backgroundColor);
    expect(await plate(symbol(running, "read"))).not.toBe("rgba(0, 0, 0, 0)");
    expect(await plate(symbol(queued, "sent"))).toBe("rgba(0, 0, 0, 0)");
    // The words are the symbol's, for a screen reader and on hover; they take no room.
    const words = symbol(queued, "sent").getByRole("status");
    await expect(words).toHaveText("1st in queue · sends after the current reply");
    expect((await words.boundingBox())!.width).toBeLessThanOrEqual(1);
    await expect(symbol(queued, "sent")).toHaveAttribute("title", /^1st in queue .+ Queued for /);
    // The controls sit in the same row and keep their size.
    for (const name of ["Remove this queued message", "Send now"]) {
      const box = await queued.getByRole("button", { name, exact: true }).boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    await noSideways(page);
    await animationsSettled(page);
    await page.screenshot({ path: testInfo.outputPath(`api-chat-${theme}.png`) });
  });
}

test("a room: some bots, all bots, a refused one, and other people", async ({ page }, testInfo) => {
  await mockStructuredGuidance(page, "claude-api", "interrupt");
  const bot = (id: string, nickname: string): Json => ({
    id, kind: "bot", nickname, joined: NOW, left: null, engine: "claude-api", cwd: "/home/u/demo",
    session_key: `claude-api:${id === "m-a" ? ACTIVE : QUEUED}`, answers_to: "everyone",
    specialist: null, skip_approvals: false,
  });
  const members: Json[] = [
    { id: "m-me", kind: "operator", nickname: "You", joined: NOW, left: null }, bot("m-a", "pixel"), bot("m-b", "scout"),
  ];
  const d = (id: string, seq: number, target: string, state: string, over: Json = {}): Json => ({
    id, seq, target, state, recorded: false, turn_state: null, reason: null, reply_seq: null, created: NOW, updated: NOW, ...over,
  });
  const dispatches = [
    d("d1", 1, "m-a", "answered"), d("d2", 1, "m-b", "answered"),
    d("d3", 2, "m-a", "answered"), d("d4", 2, "m-b", "queued"),
    d("d5", 3, "m-a", "not_sent", { reason: "its session is stopped" }),
  ];
  const say = (seq: number, text: string): Json => ({ seq, author: "m-me", text, ts: NOW, dispatch: null, addressed: [], attachments: [] });
  const messages = [say(1, "Everyone took this."), say(2, "One is still busy."), say(3, "This one was refused."), say(4, "Just a note.")];
  const open = dispatches.filter((x) => x.state !== "answered");
  await page.route(new RegExp(`/api/rooms/${RID}(/messages)?(\\?.*)?$`), (r) => {
    const url = new URL(r.request().url());
    if (!url.pathname.endsWith("/messages"))
      return r.fulfill({ json: { id: RID, title: "Release", created: NOW, archived: null, last_seq: 4, last_message: NOW, members, dispatches: open } });
    return r.fulfill({ json: { messages: url.searchParams.get("after") ? [] : messages, dispatches, last_seq: 4, more_before: false, open } });
  });
  await page.goto(roomPath(RID));
  const row = (seq: number) => page.locator(`article[data-seq="${seq}"]`);
  await expect(symbol(row(1), "read")).toBeVisible();
  await expect(symbol(row(2), "delivered")).toBeVisible();
  // The bot that is simply on it: one line, no card and no sentence.
  await expect(row(2).locator('[data-dispatch="queued"]')).toContainText("scoutQueued");
  await expect(row(2)).not.toContainText("Waits until");
  // The message is in the room; the bot that did not get it says so on its own line.
  await expect(symbol(row(3), "sent")).toBeVisible();
  await expect(row(3)).toContainText("pixel did not get this message: its session is stopped");
  await expect(row(3).getByRole("button", { name: "Send again" })).toBeVisible();
  await expect(symbol(row(4), "sent")).toBeVisible();
  await noSideways(page);
  await animationsSettled(page);
  await page.screenshot({ path: testInfo.outputPath("room.png"), fullPage: true });

  // Someone else is in the room: nothing says whether they read it, so it is not "everyone".
  members.push({ id: "m-p", kind: "visitor", nickname: "Lea", joined: NOW, left: null });
  await page.reload();
  await expect(symbol(row(1), "delivered")).toBeVisible();
  await expect(symbol(row(1), "read")).toHaveCount(0);
});
