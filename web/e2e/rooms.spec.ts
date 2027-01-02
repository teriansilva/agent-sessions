/** Rooms (#2527 P1) in a real browser, desktop and mobile, over a stateful mock of `/api/rooms`:
 *  Sessions → Rooms, the empty state, New room (an empty room with only the operator), Add a bot,
 *  addressing it with the @ chip, the status under the message, Send again as ONE request, the
 *  bot's answer arriving by the poll, and at ≤800px the 44 px floor with no sideways scroll. */
import { expect, test, type Page, type Route } from "@playwright/test";

import { ROOMS_PATH } from "../src/lib/routes";
import { CONFIG, commonMocks } from "./mission-directions";
import { mockRoster } from "./roster";
import { openSectionMenu, subEntry } from "./sectionNav";
import { TOUCH_FLOOR } from "./touchTarget";
import { animationsSettled } from "./nightjarShell";
import { closePeople, openPeople, roomAction } from "./roomPane";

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

const PROJECT = {
  id: "p-shop",
  name: "Shop web",
  color: "#38bdf8",
  folders: ["/home/u/shop-web"],
  default_folder: "/home/u/shop-web",
  archived: false,
  created_at: 0,
};

async function mock(page: Page, projects: Json[] = []): Promise<State> {
  await commonMocks(page);
  await page.route("**/api/projects**", (r) => r.fulfill({ json: { projects } }));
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
  await page.route("**/api/upload", (r) =>
    r.fulfill({
      json: {
        path: "/home/u/.agent-sessions/uploads/20261208-101500-plan.pdf",
        name: "plan.pdf",
        stored: "20261208-101500-plan.pdf",
      },
    }),
  );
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
        skip_approvals: body.skip_approvals === true,
      };
      (room.members as Json[]).push(member);
      return route.fulfill({ json: member });
    }
    if (path === `/api/rooms/${RID}/bots/${BOT}` && method === "PATCH") {
      const member = (room.members as Json[]).find((m) => m.id === BOT)!;
      Object.assign(member, body);
      return route.fulfill({ json: member });
    }
    if (path === `/api/rooms/${RID}/messages`) {
      if (method === "POST") {
        const seq = st.messages.length + 1;
        const to = (body.to as string[] | undefined) ?? [];
        const hit = to.includes(BOT) || /@pixel\b/.test(body.text);
        const message = {
          seq,
          author: ME,
          text: body.text,
          ts: NOW,
          dispatch: null,
          addressed: hit ? [BOT] : null,
          attachments: ((body.attachments as string[] | undefined) ?? []).map((stored) => ({
            stored,
            name: stored.replace(/^\d{8}-\d{6}-/, ""),
          })),
        };
        st.messages.push(message);
        const made = hit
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
        text: "**Shorten** the headline and move the price up.\n\n| Part | Change |\n|---|---|\n| Headline | shorter |",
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

  // Rooms sits under Sessions in the bar (a phone: in the switcher's sheet, #2756).
  const menu = await openSectionMenu(page, "sessions");
  await expect(subEntry(menu, page, "sessions", "rooms")).toHaveAttribute("href", ROOMS_PATH);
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

  await roomAction(page, "add-bot");
  await page.getByTestId("bot-nickname").fill("pixel");
  await page.getByTestId("bot-folder").fill("/home/u/shop-web");
  await page.getByTestId("bot-add").click();
  await openPeople(page);
  const botRow = page.locator('[data-bot="pixel"]');
  await expect(botRow).toBeVisible();
  const added = st.calls.find((c) => c.path.endsWith("/bots"))!.body as Json;
  expect(added).toMatchObject({ engine: "claude-api", nickname: "pixel", cwd: "/home/u/shop-web", answers_to: "everyone" });
  // Asking first is the default: a request that was not asked to skip carries no such field.
  await expect(botRow).toContainText("asks you before tools");
  expect(Object.keys(added).sort()).toEqual(
    ["answers_to", "cwd", "engine", "nickname", "operation_id"].sort(),
  );

  await closePeople(page);
  // Pick the bot in To: the message needs no typed @, and the button says where it goes.
  const send = page.getByTestId("room-send");
  await expect(send).toHaveText("Post as a note");
  const chip = page.getByTestId("room-to").getByRole("button", { name: "@pixel", exact: true });
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(send).toHaveText("Send to 1 bot");
  await page.getByTestId("room-box").pressSequentially("what would you change?");
  await send.click();
  expect(
    st.calls.filter((c) => c.method === "POST" && c.path.endsWith("/messages")).at(-1)!.body,
  ).toEqual({ text: "what would you change?", to: [BOT] });
  await expect(page.locator("article", { hasText: "what would you change?" })).toContainText(
    "to @pixel",
  );
  await expect(chip).toHaveAttribute("aria-pressed", "true"); // it stays picked
  const refused = page.locator('[data-dispatch="not_sent"]');
  await expect(refused).toContainText("The session is stopped.");

  // Nothing is resent by itself: a poll later the refusal still stands and no resend was made.
  await page.waitForResponse((r) => /\/messages\?after=/.test(r.url()));
  await expect(refused).toBeVisible();
  expect(st.calls.filter((c) => c.path.endsWith("/send-again"))).toHaveLength(0);

  await refused.getByRole("button", { name: "Send again" }).click();
  // A bot answers in Markdown, rendered: bold and a table, not the raw `**` and pipes.
  const answer = page.getByTestId("room-bot-markdown").last();
  await expect(answer.locator("strong")).toHaveText("Shorten");
  await expect(answer.locator("table td").first()).toHaveText("Headline");
  await expect(answer).not.toContainText("|---|");
  await expect(page.locator("[data-dispatch]")).toHaveCount(0);
  expect(st.calls.filter((c) => c.path.endsWith("/send-again"))).toHaveLength(1);
  expect(st.calls.filter((c) => c.method === "POST" && c.path.endsWith("/messages"))).toHaveLength(2);

  await animationsSettled(page);
  const narrow = (page.viewportSize()?.width ?? 1280) <= 800;
  if (narrow) {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    const tall = async (target: ReturnType<Page["locator"]>) => {
      const box = await target.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      expect(box!.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    };
    await tall(page.getByTestId("room-send"));
    await tall(chip);
    await openPeople(page);
    await animationsSettled(page);
    await tall(botRow.getByTestId("bot-menu"));
    await tall(page.getByTestId("room-add"));
  }

  // A bot's options are in its menu: not on the page until it is opened, closed by Esc with
  // focus back on the row's button.
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  await botRow.getByTestId("bot-menu").click();
  const items = page.getByRole("menuitem");
  await expect(items).toHaveText([
    "Open its session",
    /Answer only me/,
    /Guardrails…/,
    "Skip approvals…",
    "Remove from room",
  ]);
  if (narrow) {
    for (const item of await items.all()) {
      const box = await item.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  if (!narrow) await expect(botRow.getByTestId("bot-menu")).toBeFocused();

  await botRow.getByTestId("bot-menu").click();
  await page.getByRole("menuitem", { name: /Answer only me/ }).click();
  await expect
    .poll(() => st.calls.filter((c) => c.method === "PATCH").map((c) => c.body))
    .toEqual([{ answers_to: "only_me" }]);
});

async function emptyRoom(page: Page, projects: Json[]) {
  const st = await mock(page, projects);
  await page.goto(ROOMS_PATH);
  await page.getByTestId("room-new").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("Landing page");
  await dialog.getByRole("button", { name: /create/i }).click();
  await expect(page.getByTestId("room-empty")).toBeVisible();
  await page.getByTestId("room-empty-add").click();
  await page.getByTestId("bot-nickname").fill("pixel");
  return st;
}

test("a bot works in a project's default folder and skips approvals when its owner says so", async ({
  page,
}) => {
  const st = await emptyRoom(page, [PROJECT]);
  // With a project, "A project" is the choice and its default folder is where the bot starts.
  await expect(page.getByTestId("bot-project")).toHaveValue("p-shop");
  await expect(page.getByTestId("bot-project-folder")).toContainText("/home/u/shop-web");
  await expect(page.getByTestId("bot-folder")).toHaveCount(0);
  // Asking first is preselected; skipping is the owner's explicit pick, with its warning.
  const approvals = page.getByTestId("bot-approvals");
  await expect(approvals.getByRole("radio", { name: "Asks me first" })).toBeChecked();
  await approvals.getByRole("radio", { name: "Skips approvals" }).click();
  await expect(page.getByTestId("bot-approvals-note")).toContainText("without asking you first");
  if ((page.viewportSize()?.width ?? 1280) <= 800) {
    for (const target of [
      approvals.getByRole("radio", { name: "Skips approvals" }),
      page.getByTestId("bot-where").getByRole("radio", { name: "A folder" }),
      page.getByTestId("bot-project"),
    ]) {
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
  }
  await page.getByTestId("bot-add").click();
  await openPeople(page);
  const botRow = page.locator('[data-bot="pixel"]');
  await expect(botRow).toContainText("skips approvals");
  const added = st.calls.find((c) => c.path.endsWith("/bots"))!.body as Json;
  expect(added).toMatchObject({ cwd: "/home/u/shop-web", skip_approvals: true });
  // It is on: its menu does not offer to turn it on again.
  await botRow.getByTestId("bot-menu").click();
  await expect(page.getByRole("menuitem", { name: "Remove from room" })).toBeVisible();
  await expect(page.getByTestId("bot-skip")).toHaveCount(0);
});

test("a bot that asks can be switched to skip approvals later, behind a confirm", async ({
  page,
}) => {
  const st = await emptyRoom(page, [PROJECT]);
  // "A folder" is still there for a bot that works outside any project.
  await page.getByTestId("bot-where").getByRole("radio", { name: "A folder" }).click();
  await page.getByTestId("bot-folder").fill("/home/u/notes");
  await page.getByTestId("bot-add").click();
  await openPeople(page);
  const botRow = page.locator('[data-bot="pixel"]');
  await expect(botRow).toContainText("asks you before tools");
  expect((st.calls.find((c) => c.path.endsWith("/bots"))!.body as Json).cwd).toBe("/home/u/notes");

  await botRow.getByTestId("bot-menu").click();
  await page.getByTestId("bot-skip").click();
  const dialog = page.getByRole("dialog", { name: /use tools without asking/ });
  await expect(dialog).toContainText("without asking you first");
  expect(st.calls.filter((c) => c.method === "PATCH")).toHaveLength(0); // nothing before the confirm
  await dialog.getByRole("button", { name: "Skip approvals" }).click();
  await expect(botRow).toContainText("skips approvals");
  expect(st.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
    { skip_approvals: true },
  ]);
  await botRow.getByTestId("bot-menu").click();
  await expect(page.getByRole("menuitem", { name: "Remove from room" })).toBeVisible();
  await expect(page.getByTestId("bot-skip")).toHaveCount(0);
});

test("Rooms has no session sidebar", async ({ page }) => {
  await mock(page);
  await page.goto(ROOMS_PATH);
  await expect(page.getByTestId("rooms-page")).toBeVisible();
  await expect(page.locator("aside.sidebar")).toBeHidden();
});

test("the room fits the smallest phone: no sideways scroll at 320 px, controls 44 px", async ({
  page,
}) => {
  test.skip((page.viewportSize()?.width ?? 1280) > 800, "phone layout only");
  await page.setViewportSize({ width: 320, height: 640 });
  await emptyRoom(page);
  await page.getByTestId("bot-folder").fill("/home/u/shop-web");
  await page.getByTestId("bot-add").click();
  const chip = page.getByTestId("room-to").getByRole("button", { name: "@pixel", exact: true });
  await chip.click();
  await animationsSettled(page);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
  const fits = async (target: ReturnType<Page["locator"]>) => {
    const box = (await target.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  };
  await fits(chip);
  await fits(page.getByTestId("room-send"));
  await openPeople(page);
  await animationsSettled(page);
  await fits(page.locator('[data-bot="pixel"]').getByTestId("bot-menu"));
});

test("a file is attached in the room's box and goes to the picked bot with the message", async ({
  page,
}) => {
  const st = await emptyRoom(page, []);
  await page.getByTestId("bot-folder").fill("/home/u/shop-web");
  await page.getByTestId("bot-add").click();
  await page.getByTestId("room-to").getByRole("button", { name: "@pixel", exact: true }).click();

  await page.getByTestId("room-file-input").setInputFiles({
    name: "plan.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4"),
  });
  const pill = page.getByTestId("room-attachment");
  await expect(pill).toContainText("plan.pdf");
  // Files alone are a message: Send is on with an empty box.
  const send = page.getByTestId("room-send");
  await expect(send).toBeEnabled();
  await expect(send).toHaveText("Send to 1 bot");

  await animationsSettled(page);
  if ((page.viewportSize()?.width ?? 1280) <= 800) {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    for (const target of [
      pill.getByRole("button", { name: "Remove plan.pdf" }),
      page.getByRole("button", { name: "Attach files" }),
      page.getByRole("button", { name: "Use a template" }),
      send,
    ]) {
      const box = (await target.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
  }

  await page.getByTestId("room-box").fill("read this");
  await send.click();
  expect(
    st.calls.filter((c) => c.method === "POST" && c.path.endsWith("/messages")).at(-1)!.body,
  ).toEqual({ text: "read this", to: [BOT], attachments: ["20261208-101500-plan.pdf"] });
  await expect(page.getByTestId("room-files")).toContainText("plan.pdf");
  await expect(pill).toHaveCount(0); // the box is empty again
  // The message is kept on this device: the sent-messages list is offered now.
  // On a phone the box's row is full: it is in the "…" menu then, as in a session.
  const sent = page.getByTestId("room-composer").getByRole("button", { name: "Sent messages" });
  const more = page.getByTestId("room-composer").getByRole("button", { name: "More keys" });
  await expect(sent.or(more).first()).toBeVisible();
  if (!(await sent.isVisible())) await more.click();
  await page.getByLabel("Sent messages").first().click();
  await expect(page.getByRole("dialog")).toContainText("read this");
});
