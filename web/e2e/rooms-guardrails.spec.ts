/** Room and bot guardrails, Add a bot as a modal, and the Invite dialog's Earlier messages
 *  choice (#2605, mockups in `docs/mockups/room-guardrails/`), in a real browser, desktop and
 *  mobile, over a stateful mock of `/api/rooms`:
 *
 *  - Add a bot is a modal dialog; the folder picker opens ABOVE it, and Escape there closes the
 *    picker only; the bot's own guardrails go with the request;
 *  - the room's guardrails are set from the side panel, and a bot's from its ⋯ menu;
 *  - Invite a peer offers *Earlier messages* as a choice of two, not a stray checkbox;
 *  - at ≤800px: no sideways scroll, every control here at least 44 px. */
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

import { roomPath } from "../src/lib/routes";
import { CONFIG, commonMocks } from "./mission-directions";
import { animationsSettled } from "./nightjarShell";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { openPeople, roomShare } from "./roomPane";

type Json = Record<string, unknown>;

const NOW = Math.floor(Date.now() / 1000);
const RID = "0123456789abcdef0123456789abcdef";
const PEER = "a".repeat(32);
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
  }
}

interface State {
  room: Json;
  members: Json[];
  calls: { method: string; path: string; body: unknown }[];
}

async function host(page: Page): Promise<State> {
  await commonMocks(page);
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
  await page.route("**/api/projects**", (r) => r.fulfill({ json: { projects: [] } }));
  await page.route("**/api/templates**", (r) => r.fulfill({ json: { templates: [] } }));
  await page.route("**/api/federation/remote-rooms**", (r) => r.fulfill({ json: { rooms: [] } }));
  await page.route("**/api/fs/dirs**", (r) =>
    r.fulfill({ json: { home: "/home/u", path: "/home/u", dirs: [{ name: "shop", path: "/home/u/shop" }] } }),
  );
  const st: State = {
    members: [
      { id: "m-op", kind: "operator", nickname: "You", joined: NOW, left: null },
      {
        id: "m-hans",
        kind: "bot",
        nickname: "hans",
        joined: NOW,
        left: null,
        engine: "claude-api",
        cwd: "/home/u/shop",
        session_key: "claude-api:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4002",
        answers_to: "everyone",
        specialist: null,
        skip_approvals: false,
        guardrails: "",
      },
    ],
    room: {},
    calls: [],
  };
  st.room = { id: RID, title: "Checkout redesign", created: NOW, archived: null, last_seq: 3,
    last_message: NOW, guardrails: "" }; // prettier-ignore
  const shown = () => ({ ...st.room, members: st.members, dispatches: [] });
  await page.route("**/api/rooms**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const body = method === "GET" || method === "DELETE" ? null : (req.postDataJSON() as Json);
    if (method !== "GET") st.calls.push({ method, path, body });
    if (path === `/api/rooms/${RID}` && method === "GET") return route.fulfill({ json: shown() });
    if (path === `/api/rooms/${RID}` && method === "PATCH") {
      Object.assign(st.room, body);
      return route.fulfill({ json: shown() });
    }
    if (path === `/api/rooms/${RID}/messages`)
      return route.fulfill({
        json: { messages: [], dispatches: [], last_seq: 3, more_before: false, open: [] },
      });
    if (path === `/api/rooms/${RID}/bots` && method === "POST") {
      const b = body!;
      const m = {
        id: "m-pixel", kind: "bot", nickname: b.nickname, joined: NOW, left: null,
        engine: b.engine, cwd: b.cwd, session_key: "claude-api:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4003",
        answers_to: b.answers_to, specialist: null, skip_approvals: false,
        guardrails: (b.guardrails as string | undefined) ?? "",
      }; // prettier-ignore
      st.members.push(m);
      return route.fulfill({ status: 201, json: m });
    }
    const bot = /^\/api\/rooms\/[0-9a-f]{32}\/bots\/([\w-]+)$/.exec(path);
    if (bot && method === "PATCH") {
      const m = st.members.find((x) => x.id === bot[1])!;
      Object.assign(m, body);
      return route.fulfill({ json: m });
    }
    if (path === `/api/rooms/${RID}/peers` && method === "GET")
      return route.fulfill({
        json: {
          peers: [{ peer_id: PEER, name: "Stephan's lab", in_room: false }],
          earlier_messages: 3,
          expires_in_choices: [7 * 86400, 30 * 86400, 90 * 86400],
          default_expires_in: 30 * 86400,
          bots_choices: [0, 1, 3],
        },
      });
    if (path === `/api/rooms/${RID}/peers` && method === "POST")
      return route.fulfill({
        status: 201,
        json: { id: "m-peer", kind: "peer", nickname: "Stephan's lab", joined: NOW, left: null,
          peer_id: PEER, grant_id: "b".repeat(32), read_from: 1,
          access: { state: "live", grant_id: "b".repeat(32), expires_at: NOW + 86400 } }, // prettier-ignore
      });
    return route.fulfill({ status: 404, json: { detail: "unmocked" } });
  });
  return st;
}

test("Add a bot is a modal; the folder picker opens above it; the bot's guardrails go with it", async ({
  page,
}) => {
  const st = await host(page);
  await page.goto(roomPath(RID));
  await openPeople(page);
  const opener = page.getByTestId("room-add");
  await opener.click();
  const dialog = page.getByTestId("room-add-bot");
  await expect(dialog).toHaveAttribute("role", "dialog");
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await dialog.getByTestId("bot-nickname").fill("pixel");
  // No project here: a folder. The picker stacks above the dialog and takes the presses.
  await dialog.getByRole("button", { name: "Choose folder…" }).click();
  const picker = page.getByRole("dialog", { name: /Where the bot's session starts/ });
  await expect(picker).toBeVisible();
  await picker.getByRole("button", { name: "Close folder picker" }).click(); // hit-testable on top
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Choose folder…" }).click();
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape"); // the picker's Escape, not the dialog's
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();

  await dialog.getByTestId("bot-folder").fill("/home/u/shop");
  await dialog.getByTestId("bot-guardrails-default").click();
  await expect(dialog.getByTestId("bot-guardrails-text")).toHaveValue(/Only work in your folder/);
  await fits(page, [dialog.getByTestId("bot-add"), dialog.getByTestId("bot-guardrails-default")]);
  await dialog.getByTestId("bot-add").click();
  await expect(dialog).toBeHidden();
  const added = st.calls.find((c) => c.path.endsWith("/bots"))!.body as Json;
  expect(added).toMatchObject({ nickname: "pixel", cwd: "/home/u/shop" });
  expect(added.guardrails).toMatch(/^Only work in your folder/);
  await expect(page.locator('[data-bot="pixel"]')).toBeVisible();

  // Escape closes the dialog itself, and focus goes back to the button that opened it.
  await opener.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test("the room's guardrails from the side panel, a bot's from its menu", async ({ page }) => {
  const st = await host(page);
  await page.goto(roomPath(RID));
  await openPeople(page);
  const panel = page.getByTestId("room-guardrails");
  await expect(panel.getByTestId("room-guardrails-gist")).toContainText("None");
  await panel.getByTestId("room-guardrails-edit").click();
  const editor = page.getByTestId("room-guardrails-dialog");
  await expect(editor).toContainText("so that person can read them too");
  await editor.getByTestId("room-guardrails-dialog-field-text").fill("Stay on the checkout.\nNever push.");
  await fits(page, [editor.getByTestId("room-guardrails-dialog-save")]);
  await editor.getByTestId("room-guardrails-dialog-save").click();
  await expect(editor).toBeHidden();
  expect(st.calls.find((c) => c.method === "PATCH" && c.path === `/api/rooms/${RID}`)!.body).toEqual({
    guardrails: "Stay on the checkout.\nNever push.",
  });
  await expect(panel.getByTestId("room-guardrails-gist")).toHaveText("Stay on the checkout.");
  await expect(panel.getByTestId("room-guardrails-edit")).toHaveText(/Edit guardrails/);

  await page.locator('[data-bot="hans"]').getByTestId("bot-menu").click();
  await expect(page.getByTestId("bot-guardrails-open")).toContainText("the room's only");
  await page.getByTestId("bot-guardrails-open").click();
  const bot = page.getByTestId("bot-guardrails-dialog");
  await bot.getByTestId("bot-guardrails-dialog-field-text").fill("Mockups only.");
  await bot.getByTestId("bot-guardrails-dialog-save").click();
  await expect(bot).toBeHidden();
  const patch = st.calls.find((c) => c.path.endsWith("/bots/m-hans"))!;
  expect(patch.body).toEqual({ guardrails: "Mockups only." });
});

test("Invite a peer: Earlier messages is a choice of two, not a stray checkbox", async ({ page }) => {
  const st = await host(page);
  await page.goto(roomPath(RID));
  await roomShare(page, "invite");
  const dialog = page.getByTestId("room-invite-dialog");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  const history = dialog.getByTestId("room-invite-history");
  await expect(history.getByRole("button", { name: "From now on" })).toHaveAttribute("aria-pressed", "true");
  const all = history.getByRole("button", { name: "Share all 3" });
  await all.click();
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(dialog).toContainText("They read the room from its first message.");
  // It sits under its own label, below the bots' note, aligned with the other choices.
  const bots = dialog.getByTestId("room-invite-bots");
  const [b, h] = [(await bots.boundingBox())!, (await history.boundingBox())!];
  expect(h.y).toBeGreaterThan(b.y + b.height);
  expect(Math.abs(h.x - b.x)).toBeLessThanOrEqual(1);
  await fits(page, [all]);
  await dialog.getByTestId("room-invite-submit").click();
  await expect(dialog).toBeHidden();
  expect((st.calls.find((c) => c.path.endsWith("/peers"))!.body as Json).history).toBe(true);
});
