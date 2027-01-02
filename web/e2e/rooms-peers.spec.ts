/** People on paired instances in a room (#2594, mockup boards 1–7) in a real browser, desktop
 *  and mobile, over stateful mocks of `/api/rooms` (the host) and
 *  `/api/federation/remote-rooms` (the peer):
 *
 *  - the host invites a paired instance, sees it as its own row, and ends its access behind a
 *    confirm;
 *  - the peer finds the room under "From paired instances", may pick only the bot that answers
 *    everyone, and a post whose answer was lost is checked by its key and sent again with the
 *    SAME key (one message on the host);
 *  - access ended shows the ended board;
 *  - at ≤800px: no sideways scroll, and every control here is at least 44 px. */
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

import { ROOMS_PATH, peerRoomPath, roomPath } from "../src/lib/routes";
import { CONFIG, commonMocks } from "./mission-directions";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { animationsSettled } from "./nightjarShell";
import { openPeople, roomAction, roomShare } from "./roomPane";

const NOW = Math.floor(Date.now() / 1000);
const RID = "0123456789abcdef0123456789abcdef";
// A real peer id: lowercase base32 (federation/identity.peer_id), never hex. "a".repeat(32)
// passes a hex check too, which hid #2527's wrong pattern.
const PEER = "id3mzf6b6e53lnobgrpbehb4mddxdhd6";
const GRANT = "b".repeat(32);
const PIXEL = "1".repeat(16);
const QUILL = "2".repeat(16);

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
  await mockRoster(page);
  await page.route("**/api/config", (r) => r.fulfill({ json: CONFIG }));
}

// ── the host ──────────────────────────────────────────────────────────

test("the host invites a paired instance, sees it in the room, and ends its access", async ({
  page,
}) => {
  await base(page);
  await page.route("**/api/federation/remote-rooms**", (r) => r.fulfill({ json: { rooms: [] } }));
  const calls: { method: string; path: string; body: unknown }[] = [];
  const members: Json[] = [
    { id: "m-op", kind: "operator", nickname: "You", joined: NOW, left: null },
    {
      id: "m-pixel",
      kind: "bot",
      nickname: "pixel",
      joined: NOW,
      left: null,
      engine: "claude-api",
      cwd: "/home/u/shop",
      session_key: "claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001",
      answers_to: "everyone",
      specialist: null,
      skip_approvals: false,
    },
  ];
  const room = () => ({
    id: RID,
    title: "Checkout redesign",
    created: NOW,
    archived: null,
    last_seq: 3,
    last_message: NOW,
    members,
    dispatches: [],
  });
  await page.route("**/api/rooms**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const body = method === "GET" ? null : req.postDataJSON();
    if (method !== "GET") calls.push({ method, path, body });
    if (path === `/api/rooms/${RID}`) return route.fulfill({ json: room() });
    if (path === `/api/rooms/${RID}/messages`)
      return route.fulfill({
        json: { messages: [], dispatches: [], last_seq: 3, more_before: false, open: [] },
      });
    if (path === `/api/rooms/${RID}/peers` && method === "GET")
      return route.fulfill({
        json: {
          peers: [{ peer_id: PEER, name: "Stephan's lab", in_room: false }],
          earlier_messages: 3,
          expires_in_choices: [7 * 86400, 30 * 86400, 90 * 86400],
          default_expires_in: 30 * 86400,
        },
      });
    if (path === `/api/rooms/${RID}/peers` && method === "POST") {
      const member = {
        id: "m-peer",
        kind: "peer",
        nickname: "Stephan's lab",
        joined: NOW,
        left: null,
        peer_id: PEER,
        grant_id: GRANT,
        read_from: 4,
        access: { state: "live", grant_id: GRANT, expires_at: NOW + 30 * 86400 },
        peer_name: "Stephan's lab",
        here: false,
      };
      members.push(member);
      return route.fulfill({ status: 201, json: member });
    }
    if (path === `/api/rooms/${RID}/peers/${GRANT}/end`) {
      const m = members.find((x) => x.id === "m-peer")!;
      m.left = NOW;
      return route.fulfill({ json: { state: "revoked" } });
    }
    return route.fulfill({ status: 404, json: { detail: "unmocked" } });
  });

  await page.goto(roomPath(RID));
  await roomShare(page, "invite");
  const dialog = page.getByTestId("room-invite-dialog");
  await expect(dialog.getByRole("combobox")).toHaveValue(PEER);
  await expect(dialog.getByTestId("room-invite-warning")).toContainText("here: pixel");
  await dialog.getByTestId("room-invite-submit").click();
  await expect(dialog).toBeHidden();
  expect(calls.filter((c) => c.path.endsWith("/peers"))).toEqual([
    { method: "POST", path: `/api/rooms/${RID}/peers`, body: { peer_id: PEER, expires_in: 30 * 86400, history: false } },
  ]);

  await openPeople(page);
  const row = page.locator(`[data-peer="${PEER}"]`);
  await expect(row).toContainText("Stephan's lab");
  await expect(row).toContainText(/peer · until/);
  await fits(page, [row.getByTestId("peer-menu")]);

  await row.getByTestId("peer-menu").click();
  await page.getByRole("menuitem", { name: "End access…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "End access" }).click();
  await expect(row).toBeHidden();
  expect(calls.filter((c) => c.path.endsWith("/end"))).toHaveLength(1);
});

// ── the peer ──────────────────────────────────────────────────────────

interface PeerState {
  messages: Json[];
  posts: Json[];
  /** Answers for the next posts, in order: "lost" drops the answer (504). */
  answers: ("ok" | "lost")[];
  ended: boolean;
}

async function peerSide(page: Page, moreBots = 0): Promise<PeerState> {
  await base(page);
  await page.route(/\/api\/rooms($|\?)/, (r) => r.fulfill({ json: { rooms: [] } }));
  const st: PeerState = { messages: [], posts: [], answers: [], ended: false };
  const base_ = `/api/federation/remote-rooms/${PEER}/${RID}`;
  const stored = new Map<string, number>();
  await page.route("**/api/federation/remote-rooms**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    if (path === "/api/federation/remote-rooms")
      return route.fulfill({
        json: {
          rooms: st.ended
            ? []
            : [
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
    if (st.ended)
      return route.fulfill({
        status: 404,
        json: { detail: "this room is not shared with this instance", code: "no_grant" },
      });
    if (path === `${base_}/events`)
      return route.fulfill({
        json: {
          title: "Checkout redesign",
          read_from: 5,
          last_seq: 4 + st.messages.length,
          messages: st.messages,
          withheld: 0,
          dispatches: [],
          members: [
            { handle: "3".repeat(16), kind: "host", here: true },
            { handle: "4".repeat(16), kind: "peer", name: "Stephan's lab", mine: true, here: true },
            { handle: PIXEL, kind: "bot", name: "pixel", answers_everyone: true, ready: true, working: false },
            { handle: QUILL, kind: "bot", name: "quill", answers_everyone: false, ready: true, working: false },
            ...Array.from({ length: moreBots }, (_, i) => ({
              handle: String(i).padStart(16, "a"),
              kind: "bot",
              name: `helper-${i + 1}`,
              answers_everyone: true,
              ready: true,
              working: false,
            })),
          ],
          next_after: 4 + st.messages.length,
          more: false,
          next_since: 0,
          more_dispatches: false,
          expires_at: NOW + 30 * 86400,
        },
      });
    if (path === `${base_}/messages` && method === "POST") {
      const body = req.postDataJSON();
      st.posts.push(body);
      // The host stores a key once: a retry with it is the same message.
      if (!stored.has(body.client_key)) {
        stored.set(body.client_key, 5 + st.messages.length);
        st.messages.push({
          seq: 5 + st.messages.length,
          ts: NOW,
          author: { kind: "peer", name: "Stephan's lab", mine: true },
          text: body.text,
          to: body.to,
          files: [],
          reply: false,
        });
      }
      if ((st.answers.shift() ?? "ok") === "lost") {
        // Dropped on the way back, and not stored after all: the host has no record of it.
        stored.delete(body.client_key);
        st.messages.pop();
        return route.fulfill({ status: 504, json: { detail: "the answer was lost", code: "peer_lost" } });
      }
      return route.fulfill({ status: 201, json: { seq: stored.get(body.client_key), dispatched: 1 } });
    }
    if (path.startsWith(`${base_}/messages/`)) {
      const key = path.split("/").pop()!;
      return route.fulfill({ json: { known: stored.has(key), seq: stored.get(key) ?? null } });
    }
    if (path === `${base_}/leave`) return route.fulfill({ json: { left: true } });
    return route.fulfill({ status: 404, json: { detail: "unmocked" } });
  });
  return st;
}

test("the peer finds the room, may address only the bot that answers everyone, and a lost post is sent again with its key", async ({
  page,
}) => {
  const st = await peerSide(page);
  st.answers = ["lost", "ok"];
  await page.goto(ROOMS_PATH);
  const entry = page.locator(`[data-peer-room="${RID}"]`);
  await expect(page.getByRole("heading", { name: "From paired instances" })).toBeVisible();
  await expect(entry).toContainText("hosted by Marcus' BattleLab · connected");
  await entry.getByRole("link", { name: "Checkout redesign" }).click();
  await expect(page).toHaveURL(new RegExp(`${peerRoomPath(PEER, RID)}$`));

  const to = page.getByRole("group", { name: "To" });
  const pixel = to.getByRole("button", { name: "@pixel" });
  await expect(to.getByRole("button")).toHaveCount(1);
  await expect(to).toContainText("quill answers only its owner");
  await expect(page.getByTestId("peer-room-joined")).toBeVisible();

  await pixel.click();
  await page.getByRole("textbox", { name: "Message" }).fill("Thanks, I'll test it on our tablets.");
  await page.getByRole("button", { name: "Send to pixel" }).click();
  const pending = page.getByTestId("peer-room-outbox");
  await expect(pending).toHaveAttribute("data-outbox", "unknown");
  await expect(pending).toContainText("Not found on the host yet");
  const again = pending.getByRole("button", { name: "Send again" });
  const stop = pending.getByRole("button", { name: "Stop tracking" });
  await fits(page, [again, stop, pixel]);

  await again.click();
  await expect(pending).toBeHidden();
  await expect(page.locator("[data-seq='5']")).toContainText("Thanks, I'll test it on our tablets.");
  expect(st.posts).toHaveLength(2);
  expect(st.posts[1].client_key).toBe(st.posts[0].client_key);
  expect(st.messages).toHaveLength(1);
});

test("a room with more members than the page lists says so, and its message box stays in reach (#2994)", async ({
  page,
}, info) => {
  await peerSide(page, 196);
  await page.goto(peerRoomPath(PEER, RID));
  const box = page.getByRole("textbox", { name: "Message" });
  await expect(box).toBeInViewport();
  await page.screenshot({ path: info.outputPath("large-room.png") });
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeInViewport();
  await openPeople(page);
  await expect(page.getByText(/the room may have more/)).toBeVisible();
  await fits(page, []);
});

test("access ended shows the ended board and the list no longer offers the room", async ({ page }) => {
  const st = await peerSide(page);
  await page.goto(peerRoomPath(PEER, RID));
  await expect(page.getByRole("group", { name: "To" })).toBeVisible();
  st.ended = true;
  await expect(page.getByTestId("peer-room-ended")).toContainText(
    "Your access to “Checkout redesign” ended.",
    { timeout: 10_000 },
  );
  await page.getByRole("link", { name: "All rooms" }).click();
  await expect(page.getByRole("heading", { name: "From paired instances" })).toHaveCount(0);
});

test("Leave asks first and returns to the rooms list", async ({ page }) => {
  await peerSide(page);
  await page.goto(peerRoomPath(PEER, RID));
  await expect(page.getByTestId("peer-room-page")).toBeVisible();
  if (narrow(page)) await fits(page, [page.getByTestId("head-actions-menu")]);
  await roomAction(page, "leave");
  await page.getByRole("dialog").getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`${ROOMS_PATH}$`));
});
