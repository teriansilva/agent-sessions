/** Settings → AI → HQ connectors, a messenger's Notifications section (#1841, #1746 P3b), in a
 *  real browser on desktop and a phone, against a small stateful fake that answers as the server
 *  does: the identity it pins, its refusals in words, and the route's recent deliveries. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const PHONE = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 800;

const TG = { id: "telegram", label: "Telegram", publisher: "battlelab", version: "1", category: "messenger", adapter: "telegram-bot", origin_mode: "fixed", fixed_origin: "https://api.telegram.org", auth: { kind: "path-token", scopes: ["bot-token"] }, capabilities: { read: [], send: ["message"] }, setup: "Create a bot." }; // prettier-ignore
const MX = { id: "matrix", label: "Matrix", publisher: "battlelab", version: "1", category: "messenger", adapter: "matrix-cs", origin_mode: "operator", fixed_origin: null, auth: { kind: "token-header", scopes: ["access-token"] }, capabilities: { read: [], send: ["message"] }, setup: "Sign in the bot." }; // prettier-ignore
const SMTP = { id: "smtp", label: "Email (SMTP)", publisher: "battlelab", version: "1", category: "messenger", adapter: "smtp", origin_mode: "operator", fixed_origin: null, auth: { kind: "basic", scopes: ["mail-password"] }, capabilities: { read: [], send: ["message"] }, setup: "Use your SMTP server." }; // prettier-ignore

const OFF = {
  enabled: false,
  destination: "",
  identity: null,
  classes: ["needs you", "mission escalation", "automation failed"],
  window_s: 60,
  quiet: null,
  cap_per_hour: 20,
  include_line: false,
  since: null,
  off: null,
};

function inst(manifest: string, over: Record<string, unknown> = {}) {
  return {
    id: "c_111111111111",
    manifest_id: manifest,
    origin: manifest === "smtp" ? "smtps://mail.example.com" : "https://api.telegram.org",
    status: "ready",
    token_set: true,
    account: manifest === "smtp" ? "me@example.com" : null,
    generation: 2,
    tested_generation: 2,
    tested: { login: manifest === "matrix" ? "@hq:example.org" : "hq_bot", repos: 0, at: 1 },
    last_test: { generation: 2, ok: true, code: null, at: 1 },
    enabled: { read: false },
    recipients_bound: true,
    recipients_chosen_for: "hq_bot",
    send: false,
    send_off: null,
    notify: { ...OFF },
    notify_ok: true,
    notify_why: null,
    created_at: 1,
    ...over,
  };
}

type Srv = {
  inst: ReturnType<typeof inst>;
  posts: Record<string, unknown>[];
  refuse: { status: number; detail: string; code?: string } | null;
  deliveries: unknown[];
  /** What the bot can reach now (`…/recipients/candidates`); `null` answers 502. */
  rooms: unknown[] | null;
  roomReads: number;
};

async function mock(page: Page, i: ReturnType<typeof inst>): Promise<Srv> {
  await mockShell(page);
  const srv: Srv = { inst: i, posts: [], refuse: null, deliveries: [], rooms: [], roomReads: 0 };
  await page.route(/\/api\/connectors(\/.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/deliveries"))
      return route.fulfill({ json: { deliveries: srv.deliveries } });
    if (path.endsWith("/recipients/candidates")) {
      srv.roomReads += 1;
      return srv.rooms === null
        ? route.fulfill({ status: 502, json: { detail: "The homeserver didn’t answer.", code: "unreachable" } })
        : route.fulfill({ json: { candidates: srv.rooms } });
    }
    if (path.endsWith("/notify")) {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      srv.posts.push(body);
      if (srv.refuse)
        return route.fulfill({
          status: srv.refuse.status,
          json: { detail: srv.refuse.detail, code: srv.refuse.code ?? "not_private" },
        });
      const rec = (srv.inst.recipients as { id: string; label: string }[]).find(
        (r) => r.id === body.destination_id,
      );
      srv.inst = {
        ...srv.inst,
        notify: {
          ...srv.inst.notify,
          enabled: body.enabled as boolean,
          destination: body.destination_id as string,
          identity: body.enabled
            ? { id: rec!.id, label: rec!.label, member: srv.inst.manifest_id === "matrix" ? "@marcus:example.org" : "" }
            : srv.inst.notify.identity,
          classes: body.classes as string[],
          window_s: body.window_s as number,
          quiet: body.quiet as null,
          cap_per_hour: body.cap_per_hour as number,
          include_line: body.include_line as boolean,
          audience: (body.audience as string | undefined) ?? "private",
        },
      } as ReturnType<typeof inst>;
      return route.fulfill({ json: srv.inst });
    }
    return route.fulfill({
      json: { catalog: [TG, MX, SMTP], instances: [srv.inst], disclosure: "What HQ reads is sent to your AI endpoint." },
    });
  });
  return srv;
}

async function open(page: Page): Promise<Locator> {
  await page.goto(settingsPath("ai-hq-connectors"));
  const n = page.getByTestId("connector-notify");
  await expect(n).toBeVisible();
  return n;
}

async function checks(page: Page, scope: Locator) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
  if (!PHONE(page)) return;
  for (const el of await scope.locator("button:visible, input:visible, select:visible").all()) {
    // A checkbox's or a radio's target is its whole label (the row, or the choice card).
    const target = ["checkbox", "radio"].includes((await el.getAttribute("type")) ?? "")
      ? el.locator("xpath=ancestor::label[1]")
      : el;
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

test("Telegram: switch notifications on to your private chat, with quiet hours and a cap", async ({
  page,
}) => {
  const srv = await mock(
    page,
    inst("telegram", {
      recipients: [
        { id: "4211", label: "Marcus (@marcus_b)", kind: "private chat" },
        { id: "-1009", label: "Release crew", kind: "supergroup" },
      ],
    }),
  );
  const n = await open(page);
  // Only a private chat can carry notifications: the group is not offered.
  const dest = n.getByTestId("connector-notify-destination");
  await expect(dest.locator("option")).toHaveText(["Marcus (@marcus_b) · private chat"]);
  await expect(n.getByTestId("connector-notify-identity")).toContainText(
    "Telegram user Marcus (@marcus_b) (id 4211). Only switch this on if that’s you",
  );
  await n.getByTestId("connector-notify-enabled").check();
  await n.getByRole("checkbox", { name: "Automation failures" }).uncheck();
  // What HQ did on its own is opt-in: listed, never ticked by default (#2726).
  await expect(n.getByRole("checkbox", { name: /^HQ on its own/ })).not.toBeChecked();
  await n.getByTestId("connector-notify-quiet").check();
  await n.getByLabel("Quiet hours start").fill("22:30");
  await n.getByTestId("connector-notify-cap").fill("5");
  await n.getByTestId("connector-notify-save").click();
  await expect.poll(() => srv.posts.length).toBe(1);
  const tz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(srv.posts[0]).toEqual({
    enabled: true,
    destination_id: "4211",
    classes: ["needs you", "mission escalation"],
    window_s: 60,
    quiet: { from: "22:30", to: "07:00", tz },
    cap_per_hour: 5,
    include_line: false,
    only: null, // always sent: null is everything (#2801)
  });
  // The page shows what the server answered: on, pinned to that chat.
  await expect(page.getByTestId("connector-notify-enabled")).toBeChecked();
  await expect(page.getByTestId("connector-notify-identity")).toContainText("id 4211");
  await checks(page, page.getByTestId("connector-notify"));
});

test("Matrix: a room of four is refused in the server's words, nothing switched on", async ({
  page,
}) => {
  const srv = await mock(
    page,
    inst("matrix", { recipients: [{ id: "!ops:example.org", label: "Ops", kind: "room" }] }),
  );
  srv.refuse = {
    status: 409,
    detail: "This room has 4 people in it. Notifications go only to a room of just you and the bot.",
  };
  const n = await open(page);
  await expect(n.getByTestId("connector-notify-identity")).toContainText(
    "checks that the room holds just the bot and one person",
  );
  await n.getByTestId("connector-notify-enabled").check();
  await n.getByTestId("connector-notify-save").click();
  await expect(n.getByTestId("connector-notify-error")).toHaveText(
    "This room has 4 people in it. Notifications go only to a room of just you and the bot.",
  );
  expect(srv.inst.notify.enabled).toBe(false);
  await checks(page, n);
});

test("mail: one typed address, and the copy says mail can't be taken back", async ({ page }) => {
  await mock(
    page,
    inst("smtp", {
      sender: "me@example.com",
      recipients: [{ id: "me@example.com", label: "Me", kind: "email" }],
    }),
  );
  const n = await open(page);
  await expect(n.getByTestId("connector-notify-identity")).toContainText(
    "Mail to me@example.com. BattleLab can’t verify who reads that address",
  );
  await expect(n.getByText(/Mail can’t be taken back/)).toBeVisible();
  await expect(n.getByText(/Send any message to your bot/)).toHaveCount(0);
  await checks(page, n);
});

test("why notify can't be switched on, and why it went off by itself", async ({ page }) => {
  await mock(
    page,
    inst("telegram", {
      recipients: [{ id: "4211", label: "Marcus (@marcus_b)", kind: "private chat" }],
      notify_ok: false,
      notify_why: "Set AGENT_SESSIONS_ORIGIN first: every notification carries a link into the app.",
      notify: { ...OFF, destination: "4211", off: { reason: "connector_changed", at: 1 } },
    }),
  );
  const n = await open(page);
  await expect(n.getByTestId("connector-notify-why")).toContainText("AGENT_SESSIONS_ORIGIN");
  await expect(n.getByTestId("connector-notify-off")).toContainText("this connector changed");
  await expect(n.getByTestId("connector-notify-enabled")).toBeDisabled();
});

test("recent deliveries in plain words, never the message text", async ({ page }) => {
  const srv = await mock(
    page,
    inst("telegram", {
      recipients: [{ id: "4211", label: "Marcus (@marcus_b)", kind: "private chat" }],
    }),
  );
  const now = Date.now() / 1000;
  const m = (label: string, sent = true, resolved = false) => ({ label, link: "/s/claude/x", sent, resolved });
  srv.deliveries = [
    { id: "r_1", state: "retracted", at: now - 60, settled_at: now, code: "", members: [m("Waiting for your approval", true, true)] },
    { id: "r_2", state: "delivered", at: now - 120, settled_at: now, code: "", members: [m("Asks you a question"), m("Mission escalation")] },
    { id: "r_3", state: "unconfirmed", at: now - 180, settled_at: now, code: "no_answer", members: [m("Automation failed")] },
    { id: "r_4", state: "skipped_quiet", at: now - 240, settled_at: now, code: "", members: [m("Stopped — take a look", false)] },
    { id: "r_5", state: "retract_evicted", at: now - 300, settled_at: now, code: "", members: [m("Waiting for your approval")] },
  ]; // prettier-ignore
  const n = await open(page);
  const rows = n.getByTestId("connector-notify-delivery");
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(0)).toContainText("Sent · ✓ resolved");
  await expect(rows.nth(1)).toContainText("2 events · Asks you a question, Mission escalation");
  await expect(rows.nth(2)).toContainText("Not confirmed");
  await expect(rows.nth(2)).toContainText("it is not sent again");
  await expect(rows.nth(3)).toContainText("Skipped · quiet hours");
  await expect(rows.nth(4)).toContainText("No longer marked when handled");
  await checks(page, n);
});

// ---- a Matrix room with other people (#2627 part 2) ---------------------------------------------

const LONG_ROOM = "Operations and release coordination for every team in the building ".repeat(2).trim();
const ROOMS = [
  { id: "!dm:example.org", label: "Marcus", kind: "room" },
  { id: "!ops:example.org", label: "#ops:example.org", kind: "room" },
  { id: "!long:example.org", label: LONG_ROOM, kind: "room" },
  { id: "!family:example.org", label: "#family:example.org", kind: "room" },
  { id: "!gone:example.org", label: "#old:example.org", kind: "room" },
];
const FACTS = [
  { ...ROOMS[0], members: 2, allowed: true },
  { ...ROOMS[1], members: 6, allowed: true },
  { ...ROOMS[2], members: 14, allowed: true },
  { ...ROOMS[3], members: 3, unavailable: "encrypted, which isn’t supported yet", allowed: true },
];

/** WCAG contrast of a text element against the first opaque background behind it. */
async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const rgba = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    const layers: number[][] = [];
    for (let n: Element | null = node; n; n = n.parentElement) {
      const bg = rgba(getComputedStyle(n).backgroundColor);
      if (bg[3] > 0) layers.push(bg);
      if (bg[3] === 255) break;
    }
    let bg = [255, 255, 255];
    for (const l of layers.reverse()) {
      const a = l[3] / 255;
      bg = bg.map((c, i) => l[i] * a + c * (1 - a));
    }
    const fg = rgba(getComputedStyle(node).color);
    const lum = ([r, g, b]: number[]) =>
      [r, g, b]
        .map((v) => v / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0);
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
}

const audience = (n: Locator, name: string) =>
  n.getByTestId("connector-notify-audience").getByRole("radio", { name });
const roomCard = (n: Locator, label: string) =>
  n.getByTestId("connector-notify-room").filter({ hasText: label });

test("Matrix: Only me is the default, and a room goes on only after the people line is ticked", async ({
  page,
}) => {
  const srv = await mock(page, inst("matrix", { recipients: ROOMS }));
  srv.rooms = FACTS;
  const n = await open(page);
  // Off by default: nothing about a room is read or sent until the choice is made.
  await expect(audience(n, "Only me")).toBeChecked();
  await expect(n.getByTestId("connector-notify-destination")).toBeVisible();
  await expect(n.getByTestId("connector-notify-rooms")).toHaveCount(0);
  expect(srv.roomReads).toBe(0);

  await audience(n, "A room").check();
  await expect(roomCard(n, "#ops:example.org")).toContainText("6 people · not encrypted");
  await expect(roomCard(n, "Marcus")).toContainText("2 people · not encrypted");
  // An encrypted room and one the bot has left are shown with the reason, and can't be picked.
  await expect(roomCard(n, "#family:example.org")).toContainText(
    "3 people · encrypted, which isn’t supported yet, so it can’t be used",
  );
  await expect(roomCard(n, "#family:example.org").getByRole("radio")).toBeDisabled();
  await expect(roomCard(n, "#old:example.org")).toContainText("the bot isn’t in this room any more");
  await expect(roomCard(n, "#old:example.org").getByRole("radio")).toBeDisabled();
  // HQ's line is not offered for a room, and the page says what a room copy carries.
  await expect(n.getByTestId("connector-notify-line")).toHaveCount(0);
  await expect(n.getByTestId("connector-notify-room-copy")).toContainText(
    "It never carries a session’s title, an agent’s words or HQ’s line.",
  );

  await n.getByTestId("connector-notify-enabled").check();
  await roomCard(n, "#ops:example.org").getByRole("radio").check();
  const save = n.getByTestId("connector-notify-save");
  await expect(save).toHaveText("Send to this room");
  await expect(save).toBeDisabled();
  const confirm = n.getByRole("checkbox", {
    name: "6 people in #ops:example.org will read these notifications",
  });
  await confirm.check();
  // Another room is another confirmation: the tick does not carry over.
  await roomCard(n, "Marcus").getByRole("radio").check();
  await expect(save).toBeDisabled();
  await roomCard(n, "#ops:example.org").getByRole("radio").check();
  await expect(confirm).toBeChecked();
  await save.click();
  await expect.poll(() => srv.posts.length).toBe(1);
  expect(srv.posts[0]).toEqual({
    enabled: true,
    destination_id: "!ops:example.org",
    classes: ["needs you", "mission escalation", "automation failed"],
    window_s: 60,
    quiet: null,
    cap_per_hour: 20,
    include_line: false,
    audience: "room",
    confirm_members: 6,
    only: null,
  });
  // The server's answer is the state: on, to that room, with its count as it is now.
  const after = page.getByTestId("connector-notify");
  await expect(audience(after, "A room")).toBeChecked();
  await expect(after.getByTestId("connector-notify-identity")).toContainText(
    "Sending to the room “#ops:example.org”: 6 people are in it now.",
  );
  await expect(after.getByTestId("connector-notify-save")).toHaveText("Save notifications");
  await expect(after.getByTestId("connector-notify-save")).toBeEnabled();
  await checks(page, after);
});

test("Matrix: back to Only me sends a private route, never a room", async ({ page }) => {
  const srv = await mock(
    page,
    inst("matrix", {
      recipients: ROOMS,
      notify: { ...OFF, enabled: true, destination: "!ops:example.org", audience: "room",
        identity: { id: "!ops:example.org", label: "#ops:example.org", member: "" } },
    }),
  ); // prettier-ignore
  srv.rooms = FACTS;
  const n = await open(page);
  await expect(audience(n, "A room")).toBeChecked();
  await audience(n, "Only me").check();
  await n.getByTestId("connector-notify-destination").selectOption("!dm:example.org");
  await n.getByTestId("connector-notify-save").click();
  await expect.poll(() => srv.posts.length).toBe(1);
  expect(srv.posts[0]).toMatchObject({
    destination_id: "!dm:example.org",
    audience: "private",
    confirm_members: null,
  });
});

test("Matrix: a room that changed since the page read it is refused in the server's words", async ({
  page,
}) => {
  const srv = await mock(page, inst("matrix", { recipients: ROOMS }));
  srv.rooms = FACTS;
  srv.refuse = {
    status: 409,
    code: "members_changed",
    detail:
      "That room has 7 people in it now. Look at the list again and confirm who will read these notifications.",
  };
  const n = await open(page);
  await audience(n, "A room").check();
  await n.getByTestId("connector-notify-enabled").check();
  await roomCard(n, "#ops:example.org").getByRole("radio").check();
  await n.getByRole("checkbox", { name: /6 people in #ops:example.org will read/ }).check();
    const reads = srv.roomReads;
  // What the server reads now: a seventh person joined.
  srv.rooms = FACTS.map((f) => (f.id === "!ops:example.org" ? { ...f, members: 7 } : f));
  await n.getByTestId("connector-notify-save").click();
  await expect(n.getByTestId("connector-notify-error")).toContainText(
    "That room has 7 people in it now.",
  );
  expect(srv.inst.notify.enabled).toBe(false);
  // The page reads the rooms again by itself, drops the old tick and asks about the new count.
  await expect.poll(() => srv.roomReads).toBe(reads + 1);
  await expect(roomCard(n, "#ops:example.org")).toContainText("7 people · not encrypted");
  const again = n.getByRole("checkbox", { name: /7 people in #ops:example.org will read/ });
  await expect(again).not.toBeChecked();
  await expect(n.getByTestId("connector-notify-save")).toBeDisabled();
  srv.refuse = null;
  await again.check();
  await n.getByTestId("connector-notify-save").click();
  await expect.poll(() => srv.posts.at(-1)?.confirm_members).toBe(7);
  await checks(page, page.getByTestId("connector-notify"));
});

test("Matrix: the rooms can be read again at any time", async ({ page }) => {
  const srv = await mock(page, inst("matrix", { recipients: ROOMS }));
  srv.rooms = FACTS;
  const n = await open(page);
  await audience(n, "A room").check();
  await expect(roomCard(n, "#ops:example.org")).toContainText("6 people");
  srv.rooms = FACTS.map((f) => (f.id === "!ops:example.org" ? { ...f, members: 9 } : f));
  await n.getByTestId("connector-notify-rooms-refresh").click();
  await expect(roomCard(n, "#ops:example.org")).toContainText("9 people · not encrypted");
});

test("Matrix: rooms that can't be read can't be picked, and can be read again", async ({ page }) => {
  const srv = await mock(page, inst("matrix", { recipients: ROOMS }));
  srv.rooms = null;
  const n = await open(page);
  await audience(n, "A room").check();
  await expect(n.getByTestId("connector-notify-rooms-error")).toHaveText(
    "The homeserver didn’t answer.",
  );
  await n.getByTestId("connector-notify-enabled").check();
  await roomCard(n, "#ops:example.org").getByRole("radio").check();
  // No count was read, so there is nothing to confirm and nothing to switch on.
  await expect(n.getByTestId("connector-notify-room-confirm")).toHaveCount(0);
  await expect(n.getByTestId("connector-notify-save")).toBeDisabled();
  await checks(page, n);
  srv.rooms = FACTS;
  await n.getByRole("button", { name: "Read the rooms again" }).click();
  await expect(roomCard(n, "#ops:example.org")).toContainText("6 people · not encrypted");
  await expect(n.getByTestId("connector-notify-room-confirm")).toBeVisible();
});

test("a copy that went to a room says so in Recent", async ({ page }) => {
  const srv = await mock(page, inst("matrix", { recipients: ROOMS }));
  const now = Date.now() / 1000;
  srv.deliveries = [
    { id: "r_1", state: "delivered", at: now - 60, settled_at: now, code: "", audience: "room",
      members: [{ label: "Asks you a question · Workflow Watch a price", link: "/s/claude/x", sent: true, resolved: false }] },
    { id: "r_2", state: "delivered_final", at: now - 120, settled_at: now, code: "",
      members: [{ label: "Automation failed", link: "/mission/automations/a", sent: true, resolved: false }] },
  ]; // prettier-ignore
  const n = await open(page);
  const rows = n.getByTestId("connector-notify-delivery");
  await expect(rows.nth(0)).toContainText("to a room");
  await expect(rows.nth(1)).not.toContainText("to a room");
});

for (const theme of ["dark", "light"] as const) {
  test(`the room choice: targets, clipping and contrast with a long room name (${theme})`, async ({
    page,
  }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    const srv = await mock(page, inst("matrix", { recipients: ROOMS }));
    srv.rooms = FACTS;
    const n = await open(page);
    await audience(n, "A room").check();
    await n.getByTestId("connector-notify-enabled").check();
    await roomCard(n, LONG_ROOM).getByRole("radio").check();
    await expect(n.getByTestId("connector-notify-room-confirm")).toBeVisible();
    await checks(page, n);

    // Every choice is one target: the whole card, 44 px on a phone and 36 px with a pointer.
    const floor = PHONE(page) ? TOUCH_FLOOR : 36;
    const cards = n.locator(
      '[data-testid="connector-notify-audience"] label, [data-testid="connector-notify-room"]',
    );
    expect(await cards.count()).toBe(2 + ROOMS.length);
    for (const c of await cards.all())
      expect((await c.boundingBox())!.height).toBeGreaterThanOrEqual(floor);
    const confirmRow = n
      .getByTestId("connector-notify-room-confirm")
      .locator("xpath=ancestor::label[1]");
    expect((await confirmRow.boundingBox())!.height).toBeGreaterThanOrEqual(floor);

    // The long name wraps inside its card: nothing is clipped, nothing scrolls sideways.
    const pb = (await n.boundingBox())!;
    for (const el of await n.locator("label, label > span, p").all()) {
      if (!(await el.isVisible())) continue;
      const b = (await el.boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(pb.x - 0.5);
      expect(b.x + b.width).toBeLessThanOrEqual(pb.x + pb.width + 0.5);
    }
    const clipped = await n.locator("label, label *, p").evaluateAll((els) =>
      els
        .filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
        .filter((el) => getComputedStyle(el).overflowX !== "visible")
        .map((el) => `${el.tagName}.${el.className}`),
    );
    expect(clipped).toEqual([]);

    // AA for every piece of text the choice adds, the unavailable rooms' reasons included.
    const texts = n.locator(
      '[data-testid="connector-notify-audience"] span, [data-testid="connector-notify-audience"] legend, ' +
        '[data-testid="connector-notify-rooms"] span, [data-testid="connector-notify-rooms"] legend, ' +
        '[data-testid="connector-notify-room-copy"], label:has([data-testid="connector-notify-room-confirm"]) span',
    );
    expect(await texts.count()).toBeGreaterThan(12);
    for (const el of await texts.all()) {
      const text = ((await el.textContent()) ?? "").trim();
      if (!text) continue;
      expect(await contrast(el), `${theme}: "${text}"`).toBeGreaterThanOrEqual(4.5);
    }
  });
}
