/** A room is laid out like an API session: a one-row bar whose actions fold into one menu on a
 *  phone, the conversation at full height with the compose box always in view, and the people
 *  behind a button (beside the conversation, or as a sheet over it). "Show its sessions" puts the
 *  session list on the room. Desktop and mobile. */
import { expect, test, type Page } from "@playwright/test";

import { roomPath } from "../src/lib/routes";
import { commonMocks } from "./mission-directions";
import { animationsSettled } from "./nightjarShell";
import { closePeople, openPeople, roomAction } from "./roomPane";
import { TOUCH_FLOOR } from "./touchTarget";

const RID = "0123456789abcdef0123456789abcdef";
const T = Math.floor(Date.now() / 1000) - 3600;
const member = (id: string, kind: string, nickname: string, more = {}) => ({
  id,
  kind,
  nickname,
  joined: T,
  left: null,
  ...more,
});
const uuid = (n: number) => `7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b400${n}`;
const bot = (n: number, nickname: string) =>
  member(`m-${nickname}`, "bot", nickname, {
    engine: "claude-api",
    cwd: "/home/u/shop-web",
    session_key: `claude-api:${uuid(n)}`,
    answers_to: "everyone",
    specialist: null,
    skip_approvals: n === 1,
  });
const MEMBERS = [
  member("me", "operator", "You"),
  member("kim", "peer", "Kim's lab", { access: { state: "live", expires_at: T + 30 * 86400 }, here: true }),
  bot(1, "pixel"),
  bot(2, "quill"),
];
const SAID: [string, string][] = [
  ["me", "@pixel the checkout page jumps when the coupon field opens. Can you look?"],
  ["m-pixel", "**Found it.** The summary column has no fixed height, so the field pushes it down.\n\n- reserve one row for the message\n- animate the height, not the margin"],
  ["kim", "We see the same on a tablet, portrait only."],
  ["me", "@quill write the release note for it, two sentences."],
  ["m-quill", "The coupon field no longer moves the order summary. This also fixes the jump on tablets in portrait."],
];

const row = (n: number, title: string, room: string | null) => ({
  id: `claude-api:${uuid(n)}`,
  engine: "claude-api",
  uuid: uuid(n),
  short_uuid: "7c1e1a00",
  cwd: "/home/u/shop-web",
  project: { kind: "folder", id: "/home/u/shop-web", name: "shop-web" },
  last_mtime: T,
  first_user_message: title,
  title,
  sticky: false,
  archived: false,
  tag: "",
  room: room ? { id: RID, title: "Checkout redesign", nickname: room } : null,
  specialist: null,
  runtime: "api",
});
const ROWS = [row(1, "Coupon field", "pixel"), row(2, "Release note", "quill"), row(3, "Nightly import", null)];

async function open(page: Page, more = 0): Promise<(string | null)[]> {
  const asked: (string | null)[] = [];
  await commonMocks(page);
  await page.route("**/api/sessions?**", (r) => {
    const room = new URL(r.request().url()).searchParams.get("room");
    asked.push(room);
    const sessions = ROWS.filter((s) =>
      room === "hide" ? !s.room : room === "any" ? s.room : room ? s.room?.id === room : true,
    );
    return r.fulfill({
      json: {
        sessions,
        next_offset: null,
        total: sessions.length,
        facets: {
          projects: [],
          engines: ["claude-api"],
          rooms: [{ id: RID, title: "Checkout redesign", count: 2 }],
          specialists: [],
          runtimes: { api: 3 },
        },
      },
    });
  });
  await page.route("**/api/rooms**", (r) => {
    const url = new URL(r.request().url());
    const said = [...SAID, ...Array.from({ length: more }, (_, i): [string, string] => ["me", `note ${i}`])];
    if (url.pathname.endsWith("/messages"))
      return r.fulfill({
        json: {
          messages: url.searchParams.get("after")
            ? []
            : said.map(([author, text], i) => ({ seq: i + 1, author, text, ts: T + i * 90, dispatch: null })),
          dispatches: [],
          last_seq: said.length,
          more_before: false,
          open: [],
        },
      });
    return r.fulfill({
      json: {
        id: RID,
        title: "Checkout redesign",
        created: T,
        archived: null,
        last_seq: said.length,
        last_message: T,
        members: MEMBERS,
        dispatches: [],
      },
    });
  });
  await page.goto(roomPath(RID));
  await expect(page.getByTestId("room-page")).toBeVisible();
  await expect(page.getByText("two sentences.")).toBeVisible();
  return asked;
}

const noSideways = async (page: Page) =>
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);

test("the conversation fills the pane and the compose box stays in view", async ({ page }, info) => {
  await open(page, 40);
  await animationsSettled(page);
  const view = page.viewportSize()!;
  // The page itself doesn't scroll; the conversation does, and the box is under it.
  expect(
    await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
  ).toBeLessThanOrEqual(0);
  const send = page.getByTestId("room-send");
  const sendBox = (await send.boundingBox())!;
  expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(view.height);
  await page.locator('[data-seq="1"]').scrollIntoViewIfNeeded();
  expect((await send.boundingBox())!.y).toBe(sendBox.y);
  await noSideways(page);
  if (info.project.name === "mobile") {
    // One row: back, the title, one menu.
    const head = (await page.locator('[data-testid="room-page"] [data-panel-head]').boundingBox())!;
    expect(head.height).toBeLessThanOrEqual(64);
    await expect(page.locator("[data-head-action]")).toHaveCount(0);
    for (const target of [page.getByTestId("head-actions-menu"), send]) {
      const box = (await target.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
  }
});

test("the people are behind a button: a sheet on a phone, a column on a desktop", async ({
  page,
}, info) => {
  await open(page);
  await expect(page.getByTestId("room-people")).toHaveCount(0);
  await openPeople(page);
  await expect(page.getByTestId("room-people").getByRole("listitem")).toHaveCount(4);
  await animationsSettled(page);
  await noSideways(page);
  if (info.project.name === "mobile") {
    await expect(page.getByTestId("room-rail")).toHaveAttribute("data-mode", "sheet");
    // A dialog opened from the sheet is usable over it.
    await page.getByTestId("room-add").click();
    await page.getByTestId("bot-nickname").fill("scout");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("bot-nickname")).toHaveCount(0);
    await closePeople(page);
    await expect(page.getByTestId("head-actions-menu")).toBeFocused();
    await page.reload(); // a sheet never opens by itself
    await expect(page.getByText("two sentences.")).toBeVisible();
    await expect(page.getByTestId("room-rail")).toHaveCount(0);
  } else {
    await expect(page.getByTestId("room-rail")).toHaveAttribute("data-mode", "dock");
    // Beside the conversation, not over it.
    const rail = (await page.getByTestId("room-rail").boundingBox())!;
    const box = (await page.getByTestId("room-composer").boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(rail.x + 1);
    await page.reload(); // the column is remembered
    await expect(page.getByTestId("room-rail")).toBeVisible();
  }
});

test("Show its sessions puts the session list on this room", async ({ page }) => {
  const asked = await open(page);
  await roomAction(page, "sessions");
  const sidebar = page.locator("aside.sidebar");
  await expect(sidebar).toBeVisible();
  await expect(sidebar.getByText("Coupon field")).toBeVisible();
  await expect(sidebar.getByText("Release note")).toBeVisible();
  await expect(sidebar.getByText("Nightly import")).toHaveCount(0);
  expect(asked.at(-1)).toBe(RID);
  await expect(sidebar.getByTestId("filter-room")).toHaveValue(RID);
});

test("opening and closing the people reads nothing from the server", async ({ page }) => {
  await open(page);
  const reads: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    // The room's poll (`after=`) and its read receipt (a POST) keep their own clock.
    if (r.method() === "GET" && url.pathname.startsWith("/api/rooms") && !url.searchParams.has("after")) reads.push(url.pathname + url.search);
  });
  await openPeople(page);
  await closePeople(page);
  await openPeople(page);
  expect(reads).toEqual([]);
});

test("with the keyboard open the message box and Send stay on screen", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "phone layout only");
  await open(page, 40);
  await page.setViewportSize({ width: 412, height: 420 }); // what a software keyboard leaves
  await page.getByTestId("room-box").click();
  await page.getByTestId("room-box").fill("one\ntwo\nthree\nfour\nfive\nsix\nseven\neight");
  await animationsSettled(page);
  for (const id of ["room-box", "room-send"])
    await expect(page.getByTestId(id)).toBeInViewport({ ratio: 0.5 });
  const send = (await page.getByTestId("room-send").boundingBox())!;
  expect(send.y + send.height).toBeLessThanOrEqual(420);
  await noSideways(page);
});

test("at 320 px nothing leaves the screen", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "phone layout only");
  await page.setViewportSize({ width: 320, height: 568 });
  await open(page);
  await noSideways(page);
  await openPeople(page);
  await noSideways(page);
});
