/** Settings → AI → HQ connectors, a Telegram connector's "Talk to HQ from this chat" (#2739), in a
 *  real browser on desktop and a phone, against a small fake that answers as the server does: the
 *  held state of a build that can't switch it on, the switch, why an on switch is not reading, and
 *  the recent messages (never their text). */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const PHONE = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 800;

const TG = { id: "telegram", label: "Telegram", publisher: "battlelab", version: "1", category: "messenger", adapter: "telegram-bot", origin_mode: "fixed", fixed_origin: "https://api.telegram.org", auth: { kind: "path-token", scopes: ["bot-token"] }, capabilities: { read: [], send: ["message"] }, setup: "Create a bot." }; // prettier-ignore

const MX = { id: "matrix", label: "Matrix", publisher: "battlelab", version: "1", category: "messenger", adapter: "matrix-cs", origin_mode: "operator", fixed_origin: null, auth: { kind: "token-header", scopes: ["access-token"] }, capabilities: { read: [], send: ["message"] }, setup: "Sign in the bot." }; // prettier-ignore

const INST = {
  id: "c_111111111111",
  manifest_id: "telegram",
  origin: "https://api.telegram.org",
  status: "ready",
  token_set: true,
  account: null,
  generation: 2,
  tested_generation: 2,
  tested: { login: "hq_bot", repos: 0, at: 1 },
  last_test: { generation: 2, ok: true, code: null, at: 1 },
  enabled: { read: false },
  recipients_bound: true,
  recipients_chosen_for: "hq_bot",
  recipients: [{ id: "4211", label: "Ada (@ada_l)", kind: "private chat" }],
  send: false,
  send_off: null,
  notify: {
    enabled: true,
    destination: "4211",
    identity: { id: "4211", label: "Ada (@ada_l)", member: "" },
    classes: ["needs you"],
    window_s: 60,
    quiet: null,
    cap_per_hour: 20,
    include_line: false,
    since: 1,
    off: null,
  },
  notify_ok: true,
  notify_why: null,
  created_at: 1,
};

const HELD = "Talking to HQ from a chat isn’t available in this version yet.";

type Inbound = {
  readable: true;
  enabled: boolean;
  holds: boolean;
  why_not: string | null;
  eligible: string | null;
  since: number | null;
  recent: unknown[];
};

type Srv = { inbound: Inbound; posts: Record<string, unknown>[] };

async function mock(
  page: Page,
  inbound: Partial<Inbound> = {},
  inst: Record<string, unknown> = INST,
): Promise<Srv> {
  await mockShell(page);
  const srv: Srv = {
    inbound: {
      readable: true,
      enabled: false,
      holds: false,
      why_not: null,
      eligible: HELD,
      since: null,
      recent: [],
      ...inbound,
    },
    posts: [],
  };
  await page.route(/\/api\/connectors(\/.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/deliveries")) return route.fulfill({ json: { deliveries: [] } });
    if (path.endsWith("/hq-inbound")) {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        srv.posts.push(body);
        if (body.enabled && srv.inbound.eligible)
          return route.fulfill({
            status: 409,
            json: { detail: srv.inbound.eligible, code: "not_eligible" },
          });
        srv.inbound = {
          ...srv.inbound,
          enabled: body.enabled as boolean,
          holds: body.enabled as boolean,
          since: body.enabled ? Date.now() / 1000 : null,
        };
      }
      return route.fulfill({ json: srv.inbound });
    }
    return route.fulfill({
      json: { catalog: [TG, MX], instances: [inst], disclosure: "What HQ reads is sent to your AI endpoint." },
    });
  });
  return srv;
}

async function open(page: Page): Promise<Locator> {
  await page.goto(settingsPath("ai-hq-connectors"));
  const s = page.getByTestId("connector-hq-inbound");
  await expect(s).toBeVisible();
  return s;
}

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

async function checks(page: Page, s: Locator) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
  // The switch's target is its whole row; 44 px where a finger is the pointer.
  const row = s.getByTestId("connector-hq-inbound-enabled").locator("xpath=ancestor::label[1]");
  if (PHONE(page)) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  // Nothing is clipped and nothing leaves the section.
  const box = (await s.boundingBox())!;
  for (const el of await s.locator("label, p, li").all()) {
    if (!(await el.isVisible())) continue;
    const b = (await el.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(box.x - 0.5);
    expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
  }
  const clipped = await s.locator("label, label *, p, li, li *").evaluateAll((els) =>
    els
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
      .filter((el) => getComputedStyle(el).overflowX !== "visible")
      .map((el) => `${el.tagName}.${el.className}`),
  );
  expect(clipped).toEqual([]);
}

test("a build that can't switch it on says so, and the switch stays off", async ({ page }) => {
  const srv = await mock(page);
  const s = await open(page);
  await expect(s.getByTestId("connector-hq-inbound-why")).toHaveText(HELD);
  const sw = s.getByTestId("connector-hq-inbound-enabled");
  await expect(sw).not.toBeChecked();
  await expect(sw).toBeDisabled();
  await expect(s.getByTestId("connector-hq-inbound-rules")).toContainText("“stop” stops HQ’s running work.");
  expect(srv.posts).toEqual([]);
  await checks(page, s);
});

test("switching it on sends the connector's generation and shows the server's answer", async ({
  page,
}) => {
  const srv = await mock(page, { eligible: null });
  const s = await open(page);
  const sw = s.getByTestId("connector-hq-inbound-enabled");
  // The box shows the server's answer, never the click: it turns on once the server said so.
  await sw.click();
  await expect.poll(() => srv.posts).toEqual([{ enabled: true, generation: 2 }]);
  await expect(sw).toBeChecked();
  await sw.click();
  await expect.poll(() => srv.posts.length).toBe(2);
  expect(srv.posts[1]).toEqual({ enabled: false, generation: 2 });
  await expect(sw).not.toBeChecked();
  await checks(page, s);
});

test("an on switch that no longer holds says why, and recent messages never show text", async ({
  page,
}) => {
  const now = Date.now() / 1000;
  await mock(page, {
    eligible: null,
    enabled: true,
    holds: false,
    why_not: "your password changed since it was turned on",
    recent: [
      // A field the page must never render, even if a server sent it.
      { at: now - 60, kind: "text", files: 0, outcome: "answered", reason: "", cid: "ask_0123456789abcdef0123456789abcdef", text: "pineapple at the gate" },
      { at: now - 120, kind: "files", files: 2, outcome: "working", reason: "", cid: "ask_0123456789abcdef0123456789abcdef" },
      { at: now - 180, kind: "other", files: 0, outcome: "dropped", reason: "someone else", cid: "" },
    ],
  }); // prettier-ignore
  const s = await open(page);
  await expect(s.getByTestId("connector-hq-inbound-paused")).toContainText(
    "Not reading this chat now: your password changed since it was turned on.",
  );
  const rows = s.getByTestId("connector-hq-inbound-recent").locator("li");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("A message · answered");
  await expect(rows.nth(1)).toContainText("Files: 2 · HQ is on it");
  await expect(rows.nth(2)).toContainText("A message · dropped, not answered (someone else)");
  await expect(rows.nth(0).getByRole("link", { name: "Open in HQ" })).toHaveAttribute(
    "href",
    "/hq/c/ask_0123456789abcdef0123456789abcdef",
  );
  await expect(rows.nth(2).getByRole("link")).toHaveCount(0);
  await expect(s).not.toContainText("pineapple");
  await checks(page, s);
});

for (const theme of ["dark", "light"] as const) {
  test(`every line of the section reads at AA (${theme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    const now = Date.now() / 1000;
    await mock(page, {
      recent: [{ at: now - 60, kind: "other", files: 0, outcome: "dropped", reason: "a group or channel", cid: "" }],
    }); // prettier-ignore
    const s = await open(page);
    const texts = s.locator("h4, p, li, label span");
    expect(await texts.count()).toBeGreaterThan(6);
    for (const el of await texts.all()) {
      const text = ((await el.textContent()) ?? "").trim();
      if (!text || !(await el.isVisible())) continue;
      expect(await contrast(el), `${theme}: "${text}"`).toBeGreaterThanOrEqual(4.5);
    }
    await checks(page, s);
  });
}

test("a Matrix connector has the same section", async ({ page }) => {
  await mock(page, {}, {
    ...INST,
    manifest_id: "matrix",
    origin: "https://matrix.example.org",
    tested: { login: "@hq:example.org", repos: 0, at: 1 },
    recipients: [{ id: "!dm:example.org", label: "Ada", kind: "room" }],
    notify: { ...INST.notify, destination: "!dm:example.org", identity: { id: "!dm:example.org", label: "Ada", member: "@ada:example.org" } },
  }); // prettier-ignore
  const s = await open(page);
  await expect(s.getByTestId("connector-hq-inbound-rules")).toContainText(
    "a room that is no longer just you and the bot",
  );
  await checks(page, s);
});
