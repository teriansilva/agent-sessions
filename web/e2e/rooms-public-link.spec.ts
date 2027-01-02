/** A room's public link (#2527 P5), in a real browser, desktop and mobile:
 *
 *  - the operator opens **Public link…** in the room's side panel, sees which bots a visitor can
 *    wake and why the others don't, accepts the risk of a "Can write" link, and gets the URL once
 *    plus a row with Revoke;
 *  - a visitor opens the link in a FRESH context (nothing of the operator's), names themselves,
 *    writes `@manni hi` and reads that @manni will answer.
 *
 *  The server is an in-test model of `/api/shares` and `/api/public/room*`. */
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
  type TestInfo,
} from "@playwright/test";

import { roomPath } from "../src/lib/routes";
import { CONFIG, commonMocks } from "./mission-directions";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { animationsSettled } from "./nightjarShell";
import { roomShare } from "./roomPane";

type Json = Record<string, unknown>;

const NOW = Math.floor(Date.now() / 1000);
const RID = "0123456789abcdef0123456789abcdef";
const TOKEN = "roomtok1xxxxxxxxxxxxxxxx";
const CSRF = "visitor-csrf";

const bot = (id: string, nickname: string, over: Json = {}): Json => ({
  id, kind: "bot", nickname, joined: NOW, left: null, engine: "claude-api", cwd: "/home/u/shop",
  session_key: `claude-api:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b40${id.length}${nickname.length}`,
  answers_to: "everyone", specialist: null, skip_approvals: false, guardrails: "", ...over,
}); // prettier-ignore

class Server {
  shares: Json[] = [];
  created: Json[] = [];
  name: string | null = null;
  posts: Json[] = [];
  messages: Json[] = [
    { seq: 1, author: { kind: "person", name: "Marcus", you: false }, text: "Welcome to the checkout room.", at: NOW - 60 },
    { seq: 2, author: { kind: "bot", name: "manni", you: false }, text: "**Done.** The total moved.\n\n| Part | Change |\n|---|---|\n| Coupon | under the total |", at: NOW - 30 },
  ];
}

async function operator(page: Page, server: Server) {
  await commonMocks(page);
  await mockRoster(page);
  await page.route("**/api/config", (r) => r.fulfill({ json: { ...CONFIG } }));
  await page.route("**/api/federation/remote-rooms**", (r) => r.fulfill({ json: { rooms: [] } }));
  const members = [
    { id: "m-op", kind: "operator", nickname: "You", joined: NOW, left: null },
    bot("m-manni", "manni"),
    bot("m-hans", "hans", { skip_approvals: true }),
    bot("m-rita", "rita", { answers_to: "only_me" }),
  ];
  await page.route("**/api/rooms**", (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/rooms/${RID}`)
      return route.fulfill({ json: { id: RID, title: "Checkout redesign", created: NOW, archived: null,
        last_seq: 4, last_message: NOW, members, dispatches: [], guardrails: "Stay on the checkout." } }); // prettier-ignore
    if (path === `/api/rooms/${RID}/messages`)
      return route.fulfill({ json: { messages: [], dispatches: [], last_seq: 4, more_before: false, open: [] } });
    return route.fulfill({ status: 404, json: { detail: "unmocked" } });
  });
  await page.route(/\/api\/shares(\/[\w-]+)?(\?.*)?$/, async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "GET") {
      expect(url.searchParams.get("room")).toBe(RID);
      return route.fulfill({
        json: { available: true, reason: null, shares: server.shares.filter((s) => s.revoked_at == null) },
      });
    }
    if (req.method() === "POST") {
      const body = req.postDataJSON() as Json;
      server.created.push(body);
      const share = {
        share_id: "s-room-1", session_key: "", kind: "room", room_id: RID, mode: body.mode,
        title: "Checkout redesign", has_password: false, expires_at: body.expires_at ?? null,
        created_at: NOW, revoked_at: null, revoked_reason: null, open_count: 0, last_opened_at: null,
      }; // prettier-ignore
      server.shares.push(share);
      return route.fulfill({ status: 201, json: { share, url: `${url.origin}/p/${TOKEN}` } });
    }
    if (req.method() === "DELETE") {
      const id = url.pathname.split("/").pop();
      for (const s of server.shares) if (s.share_id === id) s.revoked_at = NOW;
      return route.fulfill({ json: { revoked: true } });
    }
    return route.fulfill({ status: 404, json: { detail: "unmocked" } });
  });
}

async function visitorContext(browser: Browser, testInfo: TestInfo, server: Server): Promise<BrowserContext> {
  const use = testInfo.project.use;
  const ctx = await browser.newContext({
    viewport: use.viewport,
    userAgent: use.userAgent,
    deviceScaleFactor: use.deviceScaleFactor,
    isMobile: use.isMobile,
    hasTouch: use.hasTouch,
    baseURL: use.baseURL,
  });
  await ctx.route(/\/p\/[A-Za-z0-9_-]*$/, async (r) => {
    const response = await r.fetch({ url: new URL("/share.html", r.request().url()).toString() });
    await r.fulfill({ response });
  });
  await ctx.route("**/api/**", (r) => r.fulfill({ status: 599, json: { detail: "operator route from the viewer" } }));
  await ctx.route(/\/api\/public\/.*/, async (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    const view = () => ({
      link: "LINK-ROOM", kind: "room", mode: "send", title: "Checkout redesign", expires_at: null,
      name: server.name, name_required: !server.name,
    }); // prettier-ignore
    if (path === "/api/public/unlock") return r.fulfill({ json: { share: view(), csrf: CSRF } });
    if (path === "/api/public/share") return r.fulfill({ json: { share: view(), csrf: CSRF } });
    if (path === "/api/public/name") {
      if (req.headers()["x-csrf-token"] !== CSRF) return r.fulfill({ status: 403, json: { detail: "bad csrf" } });
      server.name = (req.postDataJSON() as { name: string }).name;
      return r.fulfill({ json: { share: view() } });
    }
    if (path === "/api/public/room")
      return r.fulfill({
        json: {
          title: "Checkout redesign", mode: "send", can_send: true, name_required: !server.name, name: server.name,
          last_seq: server.messages.length,
          members: [
            { id: "m-op", kind: "person", name: "Marcus", answers_you: false },
            { id: "m-manni", kind: "bot", name: "manni", answers_you: true },
            { id: "m-hans", kind: "bot", name: "hans", answers_you: false },
            { id: "m-rita", kind: "bot", name: "rita", answers_you: false },
          ],
          working: [],
        },
      }); // prettier-ignore
    if (path === "/api/public/room/messages" && req.method() === "GET") {
      const after = Number(new URL(req.url()).searchParams.get("after") ?? 0);
      const rows = server.messages.filter((m) => (m.seq as number) > after);
      const last = server.messages.length;
      return r.fulfill({
        json: { messages: rows, last_seq: last, through: (rows.at(-1)?.seq as number | undefined) ?? last, more_before: false },
      }); // prettier-ignore
    }
    if (path === "/api/public/room/messages" && req.method() === "POST") {
      if (req.headers()["x-csrf-token"] !== CSRF) return r.fulfill({ status: 403, json: { detail: "bad csrf" } });
      if (!server.name) return r.fulfill({ status: 403, json: { detail: "enter your name first" } });
      const body = req.postDataJSON() as Json;
      server.posts.push(body);
      const message = { seq: server.messages.length + 1, author: { kind: "visitor", name: server.name, you: true },
        text: body.text, at: NOW }; // prettier-ignore
      server.messages.push(message);
      // The real endpoint acknowledges ({seq, at}); the view reads the message back.
      return r.fulfill({ status: 201, json: { message: { seq: message.seq, at: NOW }, woke: ["manni"], skipped: [] } });
    }
    return r.fulfill({ status: 404, json: { detail: "link unavailable" } });
  });
  return ctx;
}

test("the operator makes a Can write link to the room: who visitors can wake, the URL once, a row to revoke", async ({ page }) => {
  const server = new Server();
  await operator(page, server);
  await page.goto(roomPath(RID));
  await roomShare(page, "public-link");
  const dialog = page.getByTestId("room-link-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("room-link-mode-send").click();
  await expect(dialog.getByTestId("room-link-wake")).toContainText("Visitors can wake @manni");
  await expect(dialog.getByTestId("room-link-wake")).not.toContainText("hans");
  await expect(dialog.getByTestId("room-link-skips")).toContainText("@hans skips approvals");
  await expect(dialog.getByTestId("room-link-only-me")).toContainText("@rita answers only you");
  await expect(dialog.getByTestId("room-link-guardrails")).toContainText("The room’s guardrails go with every turn");
  const create = dialog.getByTestId("room-link-create");
  await expect(create).toBeDisabled();
  await dialog.getByTestId("room-link-risk").locator("input").check();
  await create.click();
  await expect(dialog.getByTestId("room-link-url")).toHaveValue(new RegExp(`/p/${TOKEN}$`));
  expect(server.created[0]).toMatchObject({ room_id: RID, mode: "send", history: false, accept_risk: true });
  const row = dialog.getByTestId("room-link-row");
  await expect(row).toHaveCount(1);
  if ((page.viewportSize()?.width ?? 1280) <= 800) {
    await animationsSettled(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect((await row.getByTestId("room-link-revoke").boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
  // The URL is on screen for the last time: a stray press outside doesn't close the dialog.
  await page.mouse.click(5, 5);
  await expect(dialog.getByTestId("room-link-url")).toBeVisible();
  await row.getByTestId("room-link-revoke").click();
  await expect(dialog.getByTestId("room-link-row")).toHaveCount(0);
  // A revoked link's URL opens nothing: it is no longer offered for copying.
  await expect(dialog.getByTestId("room-link-url")).toHaveCount(0);
});

test("a visitor opens the room's link, names themselves, and wakes @manni", async ({ browser }, testInfo) => {
  const server = new Server();
  const ctx = await visitorContext(browser, testInfo, server);
  const visitor = await ctx.newPage();
  await visitor.goto(`/p/${TOKEN}`);
  await expect(visitor.getByText("Welcome to the checkout room.")).toBeVisible();
  // A bot's answer renders as Markdown for the visitor too: bold and a table, no raw pipes.
  const answer = visitor.getByTestId("room-visitor-markdown");
  await expect(answer.locator("strong")).toHaveText("Done.");
  await expect(answer.locator("table td").first()).toHaveText("Coupon");
  await expect(answer).not.toContainText("|---|");
  // No text field until the visitor has a name (#2759): the guest bar, then the name dialog.
  await expect(visitor.getByTestId("room-visitor-guest-bar").locator("input, textarea")).toHaveCount(0);
  await visitor.getByRole("button", { name: "Join to write" }).click();
  const nameForm = visitor.getByTestId("room-visitor-name");
  await expect(nameForm).toBeVisible();
  await nameForm.locator("input").fill("Alex");
  await nameForm.getByRole("button", { name: "Continue" }).click();
  const box = visitor.getByRole("combobox");
  await expect(box).toBeVisible();
  await expect(box).toBeFocused();
  await expect(visitor.getByTestId("room-visitor-answers")).toContainText("Bots that answer you: @manni.");
  await box.fill("");
  await box.pressSequentially("@");
  await expect(visitor.getByRole("option")).toHaveText(["@manni"]);
  await box.pressSequentially("ma");
  await box.press("Enter");
  await expect(box).toHaveValue("@manni ");
  await box.pressSequentially("hi");
  await visitor.getByTestId("room-visitor-send").click();
  await expect(visitor.getByTestId("room-visitor-posted")).toContainText("@manni will answer.");
  expect(server.posts[0]).toMatchObject({ text: "@manni hi" });
  await expect(visitor.getByText("@manni hi")).toBeVisible();
  if ((visitor.viewportSize()?.width ?? 1280) <= 800) {
    expect(await visitor.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect((await visitor.getByTestId("room-visitor-send").boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
  await ctx.close();
});
