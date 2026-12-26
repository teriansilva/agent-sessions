/** A bot's turn, live in the room (#2547 P3), in a real browser on desktop and mobile: the room
 *  shows the bot's commands and tools, its working line and its streamed answer the way the
 *  bot's own session does, a tool request is answered from the room through the session's own
 *  route, and nothing else of that session (its other turns, its message box) appears. */
import { expect, test, type Page } from "@playwright/test";

import { roomPath } from "../src/lib/routes";
import { animationsSettled } from "./nightjarShell";
import { ACTIVE, COMMAND, ID, QUEUED, mockStructuredGuidance } from "./structuredGuidanceFixture";

const RID = "0123456789abcdef0123456789abcdef";
const BOT = "m-pixel";
const KEY = `claude-api:${ID}`;
const NOW = Math.floor(Date.now() / 1000);
type Json = Record<string, unknown>;

async function room(page: Page, turn: string = ACTIVE) {
  const fixture = await mockStructuredGuidance(page, "claude-api", "interrupt");
  const decisions: Json[] = [];
  await page.route(new RegExp(`/api/structured/sessions/claude-api(?::|%3A)${ID}/decisions$`), (r) => {
    decisions.push(r.request().postDataJSON());
    return r.fulfill({ status: 202, json: {} });
  });
  const dispatch = {
    id: "d1", seq: 1, target: BOT, state: "sent", recorded: false, turn_state: "running",
    reason: null, reply_seq: null, created: NOW, updated: NOW, attempt: ACTIVE, turn,
  };
  const body = {
    id: RID, title: "Landing page", created: NOW, archived: null, last_seq: 1, last_message: NOW,
    members: [
      { id: "m-me", kind: "operator", nickname: "You", joined: NOW, left: null },
      {
        id: BOT, kind: "bot", nickname: "pixel", joined: NOW, left: null, engine: "claude-api",
        cwd: "/home/u/demo", session_key: KEY, answers_to: "everyone", specialist: null,
        skip_approvals: false,
      },
    ],
    dispatches: [dispatch],
  };
  const message = {
    seq: 1, author: "m-me", text: "check startup please", ts: NOW, dispatch: null,
    addressed: [BOT], attachments: [],
  };
  await page.route(new RegExp(`/api/rooms/${RID}(/messages)?(\\?.*)?$`), (r) => {
    const url = new URL(r.request().url());
    if (!url.pathname.endsWith("/messages")) return r.fulfill({ json: body });
    const after = Number(url.searchParams.get("after") ?? 0);
    return r.fulfill({
      json: {
        messages: after ? [] : [message], dispatches: [dispatch], last_seq: 1,
        more_before: false, open: [dispatch],
      },
    });
  });
  await page.goto(roomPath(RID));
  await expect(page.getByTestId("room-page")).toBeVisible();
  return { ...fixture, decisions };
}

test("a bot's turn shows its commands, working line and answer in the room, as its session does", async ({
  page,
}) => {
  await room(page);
  const view = page.getByTestId("room-bot-turn");
  await expect(view).toBeVisible();
  await expect(view.getByTestId("structured-activity")).toContainText("12 commands & tools");
  await expect(view.getByTestId("structured-working")).toBeVisible();
  await expect(view.getByTestId("structured-reply")).toContainText("checking parallel session startup");
  await view.getByTestId("structured-activity").locator("summary").click();
  await expect(view.getByText(COMMAND)).toBeVisible();
  // The room shows the message itself; the session's copy of it, its other turns and its
  // message box are not here.
  await expect(view).not.toContainText("Check startup.");
  await expect(view).not.toContainText("Only inspect the files.");
  await expect(page.getByTestId("structured-pane")).toHaveCount(0);
  await expect(page.getByRole("textbox")).toHaveCount(1); // the room's own box
  await animationsSettled(page);
  if ((page.viewportSize()?.width ?? 1280) <= 800) {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
  }
});

test("a tool request of that turn is answered from the room through the session's own route", async ({
  page,
}) => {
  const { state, decisions } = await room(page);
  state.state = "awaiting_approval";
  state.turns[0].state = "awaiting_approval";
  state.pending_requests = [
    { request_id: "7", turn_id: ACTIVE, kind: "command", choices: ["approve", "reject"], payload: { command: "npm test" } },
  ];
  state.revision++;
  const view = page.getByTestId("room-bot-turn");
  // #2668 P2: the request sits in the ROOM's one dock above its composer; the bot's turn keeps a
  // marker where it was asked, and no dock of its own.
  const dock = page.getByTestId("room-page").getByTestId("structured-question-dock");
  await expect(dock).toHaveCount(1);
  await expect(view.getByTestId("structured-decision-marker")).toContainText("decide below");
  await expect(view.getByTestId("structured-request")).toHaveCount(0);
  const box = (await dock.boundingBox())!;
  const composer = (await page.getByRole("textbox").last().boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(composer.y + 1);
  await dock.getByRole("button", { name: "Approve once" }).click();
  await expect.poll(() => decisions.length).toBe(1);
  expect(decisions[0]).toMatchObject({ request_id: "7", turn_id: ACTIVE, decision: "approve" });
});

test("a request of another turn of that session is not offered in the room", async ({ page }) => {
  // The room's message waits in the bot's queue; the request belongs to the turn before it.
  const { state } = await room(page, QUEUED);
  state.state = "awaiting_approval";
  state.turns[0].state = "awaiting_approval";
  state.pending_requests = [
    { request_id: "7", turn_id: ACTIVE, kind: "command", choices: ["approve", "reject"], payload: { command: "rm -rf build" } },
  ];
  state.revision++;
  const view = page.getByTestId("room-bot-turn");
  await expect(view.getByTestId("structured-queued")).toBeVisible();
  await expect(view).not.toContainText("rm -rf build");
  await expect(page.getByRole("button", { name: "Approve once" })).toHaveCount(0);
});
