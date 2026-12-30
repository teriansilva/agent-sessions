/** A busy room stays readable: long messages fold, a message to a bot that left is one line, and
 *  Always send now is one switch beside the bots. Desktop and mobile. */
import { expect, test } from "@playwright/test";

import { commonMocks } from "./mission-directions";
import { animationsSettled } from "./nightjarShell";
import { TOUCH_FLOOR } from "./touchTarget";

const RID = "0123456789abcdef0123456789abcdef";
const T = Math.floor(Date.now() / 1000) - 3600;
const letter = `Hello,\n\nI built a game about a day in a doctor's practice. ${"It needs a server for online play and somewhere to keep its codes. ".repeat(14)}`;
const member = (id: string, kind: string, nickname: string, more = {}) => ({ id, kind, nickname, joined: T, left: null, ...more });
const bot = (id: string, nick: string, left: number | null) =>
  member(id, "bot", nick, { left, engine: "claude-api", cwd: "/w/infra", session_key: `claude-api:${id}`, answers_to: "everyone", specialist: null, skip_approvals: true });
const d = (id: string, seq: number, target: string, state: string, reason: string | null) => ({
  id, seq, target, state, reason, recorded: false, turn_state: null, reply_seq: null, created: T, updated: T,
});

test("a busy room reads at a glance", async ({ page }, info) => {
  await commonMocks(page);
  let sendNow = false;
  const dispatches = [
    d("d1", 1, "old", "not_sent", "guarded work can't run in a session that skips permission prompts"),
    d("d2", 2, "new", "not_sent", "its session is stopped"),
  ];
  const room = () => ({
    id: RID, title: "Infra", created: T, archived: null, last_seq: 4, last_message: T, send_now: sendNow, dispatches,
    members: [member("me", "operator", "You"), member("ben", "peer", "ben", { access: { state: "live" } }), bot("old", "infrabot", T), bot("new", "infrabot-claude", null)],
  });
  const say = (seq: number, author: string, text: string) => ({ seq, author, text, ts: T + seq * 60, dispatch: null });
  await page.route("**/api/rooms**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/messages"))
      return route.fulfill({ json: {
        messages: url.searchParams.get("after") ? [] : [say(1, "ben", letter), say(2, "me", letter), say(3, "new", `**Nothing is set up yet.** ${letter}`), say(4, "ben", "ok, thanks")],
        dispatches, last_seq: 4, more_before: false, open: dispatches,
      } });
    if (route.request().method() === "PATCH") sendNow = route.request().postDataJSON().send_now;
    return route.fulfill({ json: room() });
  });
  await page.goto(`/rooms/${RID}`);
  const first = page.locator('[data-seq="1"]');
  await expect(first).toContainText("infrabot left the room before it got this message.");
  await expect(first).not.toContainText("guarded work");
  await expect(page.locator('[data-seq="2"]').getByRole("button", { name: "Send again" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show all" })).toHaveCount(3);

  const toggle = page.getByTestId("room-send-now");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  if (info.project.name === "mobile")
    expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await animationsSettled(page);
  await info.attach("room", { body: await page.screenshot({ path: info.outputPath("room.png") }), contentType: "image/png" });

  const folded = (await first.boundingBox())!.height;
  await first.getByRole("button", { name: "Show all" }).click();
  expect((await first.boundingBox())!.height).toBeGreaterThan(folded);
});
