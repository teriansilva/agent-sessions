/** A paired instance's own bots in a room (#2597, mockup boards 1–5) in a real browser, desktop
 *  and mobile, over stateful mocks of `/api/rooms` (the host) and
 *  `/api/federation/remote-rooms` (the peer, whose bots run on it):
 *
 *  - the peer adds its own bot (it always asks before a tool: the form says so and sends no
 *    such field), sees it under My bots, changes who it answers, and takes it out;
 *  - a host that allows none says so and Add my bot stays off;
 *  - the host invites with "Their bots", sees the peer's bot under its owner (where it runs and
 *    who it answers, in full), a message to it waits for that instance with no Send again, and
 *    removes it behind a confirm;
 *  - at ≤800px: no sideways scroll, and every control here is at least 44 px. */
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

import { peerRoomPath, roomPath } from "../src/lib/routes";
import { CONFIG, commonMocks } from "./mission-directions";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { animationsSettled } from "./nightjarShell";
import { closePeople, openPeople, roomShare } from "./roomPane";

const NOW = Math.floor(Date.now() / 1000);
const RID = "0123456789abcdef0123456789abcdef";
// A real peer id: lowercase base32 (federation/identity.peer_id), never hex. "a".repeat(32)
// passes a hex check too, which hid #2527's wrong pattern.
const PEER = "id3mzf6b6e53lnobgrpbehb4mddxdhd6";
const GRANT = "b".repeat(32);
const PIXEL = "1".repeat(16);
const SCOUT_HANDLE = "5".repeat(16);

type Json = Record<string, unknown>;

const narrow = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 800;

async function fits(page: Page, targets: Locator[]) {
  if (!narrow(page)) return;
  await animationsSettled(page);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
  for (const target of targets) {
    const box = (await target.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

async function base(page: Page) {
  await commonMocks(page);
  await page.route("**/api/projects**", (r) => r.fulfill({ json: { projects: [] } }));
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
}

// ── the peer: my own bot, which runs here ─────────────────────────────

interface PeerState {
  allowed: 0 | 1 | 3 | null;
  bots: Json[];
  calls: { method: string; path: string; body: unknown }[];
}

async function peerSide(page: Page, allowed: PeerState["allowed"] = 3): Promise<PeerState> {
  await base(page);
  await page.route(/\/api\/rooms($|\?)/, (r) => r.fulfill({ json: { rooms: [] } }));
  const st: PeerState = { allowed, bots: [], calls: [] };
  const root = `/api/federation/remote-rooms/${PEER}/${RID}`;
  await page.route("**/api/federation/remote-rooms**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const body = method === "GET" || method === "DELETE" ? null : req.postDataJSON();
    if (method !== "GET") st.calls.push({ method, path, body });
    if (path === "/api/federation/remote-rooms")
      return route.fulfill({
        json: {
          rooms: [
            {
              peer_id: PEER,
              peer_name: "Marcus' BattleLab",
              room_id: RID,
              title: "Checkout redesign",
              nick: "Stephan's lab",
              expires_at: NOW + 30 * 86400,
              seen_at: NOW,
              connected: true,
            },
          ],
        },
      });
    if (path === `${root}/events`) {
      const mine = st.bots
        .filter((b) => b.left === null)
        .map((b) => ({
          handle: b.handle,
          kind: "bot",
          name: b.nickname,
          mine: true,
          answers_everyone: b.answers_to === "everyone",
          ready: true,
          working: false,
        }));
      return route.fulfill({
        json: {
          title: "Checkout redesign",
          read_from: 1,
          last_seq: 0,
          messages: [],
          withheld: 0,
          dispatches: [],
          members: [
            { handle: "3".repeat(16), kind: "host", here: true },
            { handle: "4".repeat(16), kind: "peer", name: "Stephan's lab", mine: true, here: true },
            { handle: PIXEL, kind: "bot", name: "pixel", answers_everyone: true, ready: true, working: false },
            ...mine,
          ],
          next_after: 0,
          more: false,
          next_since: 0,
          more_dispatches: false,
          expires_at: NOW + 30 * 86400,
        },
      });
    }
    if (path === `${root}/bots` && method === "GET")
      return route.fulfill({
        json: { allowed: st.allowed, host_needs_update: false, bots: st.bots, turns: [] },
      });
    if (path === `${root}/bots` && method === "POST") {
      const b = body as Json;
      const bot = {
        id: "bot-1",
        peer_id: PEER,
        room_id: RID,
        nickname: b.nickname,
        engine: b.engine,
        cwd: b.cwd,
        specialist: null,
        answers_to: b.answers_to,
        handle: SCOUT_HANDLE,
        session_key: "claude-api:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001",
        joined: NOW,
        left: null,
        synced: true,
        guardrails: (b.guardrails as string | undefined) ?? "",
      };
      st.bots.push(bot);
      return route.fulfill({ status: 201, json: bot });
    }
    if (path === `${root}/bots/bot-1` && method === "PATCH") {
      const bot = st.bots[0];
      Object.assign(bot, body as Json); // answers_to, or its guardrails (#2605)
      return route.fulfill({ json: bot });
    }
    if (path === `${root}/bots/bot-1` && method === "DELETE") {
      const bot = st.bots[0];
      bot.left = NOW;
      return route.fulfill({ json: bot });
    }
    return route.fulfill({ status: 404, json: { detail: "unmocked" } });
  });
  return st;
}

test("the peer adds its own bot, changes who it answers, and takes it out", async ({ page }) => {
  const st = await peerSide(page);
  await page.goto(peerRoomPath(PEER, RID));
  await openPeople(page);
  const add = page.getByTestId("my-bot-add");
  await expect(page.getByTestId("my-bots-allowed")).toHaveText("0 of 3 allowed");
  await expect(add).toBeEnabled();
  await add.click();

  const form = page.getByTestId("peer-add-bot");
  await expect(form).toContainText("Add your bot to “Checkout redesign”");
  // Peer bots always ask before a tool: no such choice, and the disclosure says so.
  await expect(form.getByRole("radio", { name: "Skips approvals" })).toHaveCount(0);
  await expect(form.getByTestId("peer-bot-warning")).toContainText(
    "it always asks before a tool, in its session here",
  );
  await expect(form.getByRole("radio", { name: "Only me" })).toBeChecked();
  await form.getByTestId("bot-nickname").fill("scout");
  await form.getByTestId("bot-folder").fill("/home/s/checkout-qa");
  await form.getByRole("radio", { name: "Everyone in the room" }).click();
  await fits(page, [form.getByTestId("bot-add")]);
  await form.getByTestId("bot-add").click();
  await expect(form).toBeHidden();

  const posted = st.calls.find((c) => c.method === "POST")!.body as Json;
  expect(posted).toMatchObject({
    nickname: "scout",
    engine: "claude-api",
    cwd: "/home/s/checkout-qa",
    answers_to: "everyone",
  });
  expect(Object.keys(posted).sort()).toEqual(
    ["answers_to", "cwd", "engine", "nickname", "operation_id"].sort(),
  );

  const row = page.locator('[data-my-bot="scout"]');
  await expect(row).toContainText("your bot · runs here · answers everyone");
  await expect(page.getByTestId("my-bots-allowed")).toHaveText("1 of 3 allowed");
  // My bot is mine to address; it is not listed again under the people.
  await expect(page.getByRole("group", { name: "To" }).getByRole("button", { name: "@scout" })).toBeVisible();
  await expect(page.getByTestId("room-people")).not.toContainText("scout");
  await fits(page, [row.getByTestId("my-bot-menu"), page.getByTestId("my-bot-add")]);

  await row.getByTestId("my-bot-menu").click();
  await page.getByRole("menuitem", { name: "Answer only me" }).click();
  await expect(row).toContainText("answers only you");
  expect(st.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
    { answers_to: "only_me" },
  ]);

  await row.getByTestId("my-bot-menu").click();
  await page.getByRole("menuitem", { name: "Take out of the room…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Take out" }).click();
  await expect(row).toBeHidden();
  expect(st.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  await expect(page.getByTestId("my-bots-allowed")).toHaveText("0 of 3 allowed");
});

test("a host that allows no bots says so and Add my bot stays off", async ({ page }) => {
  await peerSide(page, 0);
  await page.goto(peerRoomPath(PEER, RID));
  await openPeople(page);
  await expect(page.getByTestId("my-bots-note")).toContainText(
    "Marcus' BattleLab hasn't allowed bots from paired instances in this room.",
  );
  await expect(page.getByTestId("my-bot-add")).toBeDisabled();
});

// ── the host: a paired instance's bot in a room hosted here ───────────

test("the host invites with Their bots, sees the peer's bot under its owner, and removes it", async ({
  page,
}) => {
  await base(page);
  await page.route("**/api/federation/remote-rooms**", (r) => r.fulfill({ json: { rooms: [] } }));
  const calls: { method: string; path: string; body: unknown }[] = [];
  const access = { state: "live", grant_id: GRANT, expires_at: NOW + 30 * 86400, bots: 3 };
  const members: Json[] = [
    { id: "m-op", kind: "operator", nickname: "You", joined: NOW, left: null },
    {
      id: "m-peer",
      kind: "peer",
      nickname: "Stephan's lab",
      joined: NOW,
      left: null,
      peer_id: PEER,
      grant_id: GRANT,
      read_from: 1,
      access,
      peer_name: "Stephan's lab",
      here: true,
    },
    {
      id: "m-scout",
      kind: "peer_bot",
      nickname: "scout",
      joined: NOW,
      left: null,
      owner: "m-peer",
      answers_to: "everyone",
    },
  ];
  const messages = [
    { seq: 1, author: "m-op", text: "Thanks, and the Android build?", ts: NOW, dispatch: null, addressed: ["m-scout"] },
    {
      seq: 2,
      author: "m-scout",
      text: "Two strings wrap at 820 px in German.",
      ts: NOW,
      dispatch: "d-old",
      tools: { count: 7, more: false },
    },
  ];
  const pending = {
    id: "d-1",
    seq: 1,
    target: "m-scout",
    state: "pending",
    recorded: false,
    turn_state: null,
    reason: null,
    reply_seq: null,
    created: NOW,
    updated: NOW,
  };
  const room = () => ({
    id: RID,
    title: "Checkout redesign",
    created: NOW,
    archived: null,
    last_seq: 2,
    last_message: NOW,
    members,
    dispatches: [pending],
  });
  await page.route("**/api/rooms**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const body = method === "GET" || method === "DELETE" ? null : req.postDataJSON();
    if (method !== "GET") calls.push({ method, path, body });
    if (path === `/api/rooms/${RID}`) return route.fulfill({ json: room() });
    if (path === `/api/rooms/${RID}/messages`)
      return route.fulfill({
        json: { messages, dispatches: [pending], last_seq: 2, more_before: false, open: [pending] },
      });
    if (path === `/api/rooms/${RID}/peers` && method === "GET")
      return route.fulfill({
        json: {
          peers: [{ peer_id: "c".repeat(32), name: "Ana's lab", in_room: false }],
          earlier_messages: 2,
          expires_in_choices: [7 * 86400, 30 * 86400, 90 * 86400],
          default_expires_in: 30 * 86400,
          bots_choices: [0, 1, 3],
        },
      });
    if (path === `/api/rooms/${RID}/peers` && method === "POST")
      return route.fulfill({
        status: 201,
        json: { id: "m-ana", kind: "peer", nickname: "Ana's lab", joined: NOW, left: null, read_from: 3 },
      });
    if (path === `/api/rooms/${RID}/peers/${GRANT}/bots` && method === "PATCH") {
      access.bots = (body as Json).bots as number;
      return route.fulfill({ json: access });
    }
    if (path === `/api/rooms/${RID}/bots/m-scout` && method === "DELETE") {
      const m = members.find((x) => x.id === "m-scout")!;
      m.left = NOW;
      return route.fulfill({ json: m });
    }
    return route.fulfill({ status: 404, json: { detail: "unmocked" } });
  });

  await page.goto(roomPath(RID));
  await openPeople(page);
  // The peer's bot, under its owner, in full; the owner's line counts its bots.
  const owner = page.locator(`[data-peer="${PEER}"]`);
  await expect(owner).toContainText("1 of 3 bots");
  const row = page.locator('[data-peer-bot="scout"]');
  await expect(row).toContainText("bot of Stephan's lab · runs there · answers everyone");
  // Its answer is marked with its instance; a message to it waits for that instance, no Send again.
  const answer = page.locator("[data-seq='2']");
  await expect(answer).toContainText("Stephan's lab");
  await expect(answer.getByTestId("room-tools")).toContainText("Answered on Stephan's lab · 7 commands & tools");
  const waiting = page.locator("[data-seq='1'] [data-dispatch='pending']");
  await expect(waiting).toContainText("Waiting for Stephan's lab");
  await expect(page.getByRole("button", { name: "Send again" })).toHaveCount(0);
  await expect(page.getByTestId("room-to").getByRole("button", { name: "@scout" })).toBeVisible();
  await fits(page, [row.getByTestId("peer-bot-menu"), owner.getByTestId("peer-menu")]);

  // The owner's ⋯ menu: how many bots it may bring. Lowering says new ones are refused.
  await owner.getByTestId("peer-menu").click();
  await page.getByRole("menuitem", { name: /^Up to 1/ }).click();
  await expect(page.getByTestId("room-status")).toContainText("may bring up to 1 bot now");
  expect(calls.filter((c) => c.path.endsWith("/bots") && c.method === "PATCH").map((c) => c.body)).toEqual([
    { bots: 1 },
  ]);

  // The invite offers Their bots.
  await closePeople(page);
  await roomShare(page, "invite");
  const dialog = page.getByTestId("room-invite-dialog");
  const theirBots = dialog.getByTestId("room-invite-bots");
  await expect(theirBots.getByRole("button", { name: "None" })).toHaveAttribute("aria-pressed", "true");
  await theirBots.getByRole("button", { name: "Up to 3" }).click();
  await fits(page, [theirBots.getByRole("button", { name: "Up to 3" })]);
  await dialog.getByTestId("room-invite-submit").click();
  await expect(dialog).toBeHidden();
  expect(calls.find((c) => c.path.endsWith("/peers") && c.method === "POST")!.body).toEqual({
    peer_id: "c".repeat(32),
    expires_in: 30 * 86400,
    history: false,
    bots: 3,
  });

  await openPeople(page);
  await row.getByTestId("peer-bot-menu").click();
  await page.getByRole("menuitem", { name: "Remove from room…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
  await expect(row).toBeHidden();
  expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
    `/api/rooms/${RID}/bots/m-scout`,
  ]);
});

test("my bot's own guardrails: written in the Add dialog, edited from its menu, kept here (#2605)", async ({
  page,
}) => {
  const st = await peerSide(page);
  await page.route("**/api/templates**", (r) => r.fulfill({ json: { templates: [] } }));
  await page.goto(peerRoomPath(PEER, RID));
  await openPeople(page);
  await page.getByTestId("my-bot-add").click();
  // A modal dialog now, not a form in the side panel.
  const dialog = page.getByTestId("peer-add-bot");
  await expect(dialog).toHaveAttribute("role", "dialog");
  await dialog.getByTestId("bot-nickname").fill("scout");
  await dialog.getByTestId("bot-folder").fill("/home/u/shop");
  await expect(dialog.getByTestId("bot-guardrails")).toContainText("never sends them");
  await dialog.getByTestId("bot-guardrails-text").fill("Read only. Never push.");
  await dialog.getByTestId("bot-add").click();
  await expect(dialog).toBeHidden();
  const added = st.calls.find((c) => c.method === "POST")!.body as Json;
  expect(added.guardrails).toBe("Read only. Never push.");

  await page.locator('[data-my-bot="scout"]').getByRole("button", { name: /Options for @scout/ }).click();
  await page.getByTestId("my-bot-guardrails").click();
  const editor = page.getByTestId("my-bot-guardrails-dialog");
  await expect(editor.getByTestId("my-bot-guardrails-dialog-field-text")).toHaveValue(
    "Read only. Never push.",
  );
  await editor.getByTestId("my-bot-guardrails-dialog-field-text").fill("Read only.");
  await editor.getByTestId("my-bot-guardrails-dialog-save").click();
  await expect(editor).toBeHidden();
  const patch = st.calls.filter((c) => c.method === "PATCH").at(-1)!;
  expect(patch.path.endsWith("/bots/bot-1") && patch.body).toEqual({ guardrails: "Read only." });
});
