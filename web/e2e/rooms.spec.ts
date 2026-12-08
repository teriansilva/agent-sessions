/** Rooms (#2527 P1) in a real browser, desktop and mobile, over a stateful mock of `/api/rooms`:
 *  Sessions → Rooms, the empty state, New room (an empty room with only the operator), Add a bot,
 *  addressing it with the @ chip, the status under the message, Send again as ONE request, the
 *  bot's answer arriving by the poll, and at ≤800px the 44 px floor with no sideways scroll. */
import { expect, test, type Page, type Route } from "@playwright/test";

import { ROOMS_PATH } from "../src/lib/routes";
import { CONFIG, commonMocks } from "./mission-directions";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { animationsSettled } from "./nightjarShell";

const NOW = Math.floor(Date.now() / 1000);
const RID = "0123456789abcdef0123456789abcdef";
const ME = "m-operator";
const BOT = "m-pixel";
const SESSION = "claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001";

type Json = Record<string, unknown>;
interface State {
  rooms: Json[];
  messages: Json[];
  dispatches: Json[];
  calls: { method: string; path: string; body: unknown }[];
}

const open = (st: State) =>
  st.dispatches.filter((d) => !["answered", "failed", "interrupted"].includes(d.state as string));

async function mock(page: Page): Promise<State> {
  await commonMocks(page);
  // One API agent that can start: a bot is always an API session.
  await mockRoster(page, {
    overrides: {
      "claude-api": {
        present: true,
        supports_new: true,
        api: { kind: "claude-stream-json", source: "claude", unavailable_reason: null, can_bypass: true },
      },
    },
  });
  await page.route("**/api/config", (r) =>
    r.fulfill({ json: { ...CONFIG, new_session_engines: ["claude", "claude-api"] } }),
  );
  await page.route(/\/api\/specialists($|\?)/, (r) => r.fulfill({ json: { specialists: [] } }));
  const st: State = { rooms: [], messages: [], dispatches: [], calls: [] };
  await page.route("**/api/rooms**", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const body = method === "GET" ? null : req.postDataJSON();
    if (method !== "GET") st.calls.push({ method, path, body });
    const room = st.rooms[0];
    if (path === "/api/rooms") {
      if (method === "POST") {
        st.rooms.push({
          id: RID,
          title: body.title,
          created: NOW,
          archived: null,
          last_seq: 0,
          last_message: null,
          members: [{ id: ME, kind: "operator", nickname: "You", joined: NOW, left: null }],
        });
        return route.fulfill({ json: st.rooms[0] });
      }
      return route.fulfill({ json: { rooms: st.rooms } });
    }
    if (path === `/api/rooms/${RID}`) {
      return route.fulfill({ json: { ...room, dispatches: open(st) } });
    }
    if (path === `/api/rooms/${RID}/bots`) {
      const member = {
        id: BOT,
        kind: "bot",
        nickname: body.nickname,
        joined: NOW,
        left: null,
        engine: body.engine,
        cwd: body.cwd,
        session_key: SESSION,
        answers_to: body.answers_to,
        specialist: null,
      };
      (room.members as Json[]).push(member);
      return route.fulfill({ json: member });
    }
    if (path === `/api/rooms/${RID}/messages`) {
      if (method === "POST") {
        const seq = st.messages.length + 1;
        const message = { seq, author: ME, text: body.text, ts: NOW, dispatch: null };
        st.messages.push(message);
        const made = /@pixel\b/.test(body.text)
          ? [
              {
                id: `d${seq}`,
                seq,
                target: BOT,
                // The bot's session is stopped: the first try is refused.
                state: "not_sent",
                recorded: false,
                turn_state: null,
                reason: "The session is stopped.",
                reply_seq: null,
                created: NOW,
                updated: NOW,
              },
            ]
          : [];
        st.dispatches.push(...made);
        return route.fulfill({ json: { message, dispatches: made } });
      }
      const after = Number(url.searchParams.get("after") ?? 0);
      const messages = st.messages.filter((m) => (m.seq as number) > after);
      return route.fulfill({
        json: {
          messages,
          dispatches: st.dispatches,
          last_seq: st.messages.length,
          more_before: false,
          open: open(st),
        },
      });
    }
    const again = path.match(/\/dispatches\/([^/]+)\/send-again$/);
    if (again) {
      const d = st.dispatches.find((x) => x.id === again[1])!;
      // The resend is accepted, and the bot answers: the answer arrives by the next poll.
      const seq = st.messages.length + 1;
      st.messages.push({
        seq,
        author: BOT,
        text: "Shorten the headline and move the price up.",
        ts: NOW,
        dispatch: d.id,
      });
      Object.assign(d, { state: "answered", reply_seq: seq });
      return route.fulfill({ json: { ...d, state: "sent", reply_seq: null } });
    }
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  return st;
}

test("a room from empty to a bot's answer", async ({ page }) => {
  const st = await mock(page);
  await page.goto(ROOMS_PATH);
  await expect(page.getByTestId("rooms-none")).toBeVisible();

  // Rooms sits under Sessions in the bar.
  await page.getByRole("button", { name: "Sessions menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Rooms" })).toHaveAttribute("href", ROOMS_PATH);
  await page.keyboard.press("Escape");

  await page.getByTestId("room-new").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("Landing page");
  await dialog.getByRole("button", { name: /create/i }).click();
  await expect(page).toHaveURL(new RegExp(`${ROOMS_PATH}/${RID}$`));
  await expect(page.getByTestId("room-empty")).toContainText("Nobody else is here yet");

  // An empty room takes a note: no bot, nothing dispatched.
  await page.getByTestId("room-box").fill("Kickoff notes");
  await page.getByTestId("room-send").click();
  await expect(page.getByText("Kickoff notes")).toBeVisible();
  expect(st.dispatches).toHaveLength(0);

  await page.getByTestId("room-add").click();
  await page.getByTestId("bot-nickname").fill("pixel");
  await page.getByTestId("bot-folder").fill("/home/u/shop-web");
  await page.getByTestId("bot-add").click();
  const botRow = page.locator('[data-bot="pixel"]');
  await expect(botRow).toBeVisible();
  const added = st.calls.find((c) => c.path.endsWith("/bots"))!.body as Json;
  expect(added).toMatchObject({ engine: "claude-api", nickname: "pixel", cwd: "/home/u/shop-web", answers_to: "everyone" });
  // Approvals are not a choice in this form (#2527 D3): the request carries none.
  expect(Object.keys(added).sort()).toEqual(
    ["answers_to", "cwd", "engine", "nickname", "operation_id"].sort(),
  );

  await page.getByRole("button", { name: "@pixel", exact: true }).click();
  await page.getByTestId("room-box").pressSequentially("what would you change?");
  await page.getByTestId("room-send").click();
  const refused = page.locator('[data-dispatch="not_sent"]');
  await expect(refused).toContainText("The session is stopped.");

  // Nothing is resent by itself: a poll later the refusal still stands and no resend was made.
  await page.waitForResponse((r) => /\/messages\?after=/.test(r.url()));
  await expect(refused).toBeVisible();
  expect(st.calls.filter((c) => c.path.endsWith("/send-again"))).toHaveLength(0);

  await refused.getByRole("button", { name: "Send again" }).click();
  await expect(page.getByText("Shorten the headline and move the price up.")).toBeVisible();
  await expect(page.locator("[data-dispatch]")).toHaveCount(0);
  expect(st.calls.filter((c) => c.path.endsWith("/send-again"))).toHaveLength(1);
  expect(st.calls.filter((c) => c.method === "POST" && c.path.endsWith("/messages"))).toHaveLength(2);

  await animationsSettled(page);
  const narrow = (page.viewportSize()?.width ?? 1280) <= 800;
  if (narrow) {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    for (const target of [
      page.getByTestId("room-send"),
      page.getByRole("button", { name: "@pixel", exact: true }),
      botRow.getByRole("link", { name: "Open its session" }),
      botRow.getByRole("button", { name: "Remove from room" }),
      page.getByTestId("room-add"),
    ]) {
      const box = await target.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
  }
});

test("Rooms has no session sidebar", async ({ page }) => {
  await mock(page);
  await page.goto(ROOMS_PATH);
  await expect(page.getByTestId("rooms-page")).toBeVisible();
  await expect(page.locator("aside.sidebar")).toBeHidden();
});
