/** Finer notification routing (#2801) in a real browser, desktop and phone: a route's "From"
 *  section (Everything, or only chosen workflows and automations) and the read-only "Where
 *  notifications go" above the connectors, against a small stateful fake that answers as the
 *  server does: it names a limited route's sources, says which no longer exist, and refuses in
 *  its own words. The older form's own behaviour is `hq-notify-routes.spec.ts`. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const PHONE = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 800;

const TG = { id: "telegram", label: "Telegram", publisher: "battlelab", version: "1", category: "messenger", adapter: "telegram-bot", origin_mode: "fixed", fixed_origin: "https://api.telegram.org", auth: { kind: "path-token", scopes: ["bot-token"] }, capabilities: { read: [], send: ["message"] }, setup: "Create a bot." }; // prettier-ignore
const MX = { id: "matrix", label: "Matrix", publisher: "battlelab", version: "1", category: "messenger", adapter: "matrix-cs", origin_mode: "operator", fixed_origin: null, auth: { kind: "token-header", scopes: ["access-token"] }, capabilities: { read: [], send: ["message"] }, setup: "Sign in the bot." }; // prettier-ignore
const SMTP = { id: "smtp", label: "Email (SMTP)", publisher: "battlelab", version: "1", category: "messenger", adapter: "smtp", origin_mode: "operator", fixed_origin: null, auth: { kind: "basic", scopes: ["mail-password"] }, capabilities: { read: [], send: ["message"] }, setup: "Use your SMTP server." }; // prettier-ignore

const WID = "02cdbcc4017e08eb"; // a workflow (install) id
const WID_GONE = "7e1a90b35cd4f268";
const A_WF = "5f0c2e91a7b3d684"; // the automation that workflow set up
const A1 = "9b05c83b47d2471c"; // an automation built by hand
const LONG = "Issue to reviewed pull request, with a long name that has to wrap inside its row";

/** `/api/automations` as the app serves it: a workflow's automation names its install. */
const AUTOMATIONS = [
  { id: A_WF, name: "Watch a price", made_from: { kind: "workflow_gallery", item: "watch", title: "Watch a price", install: WID, at: 1 } },
  { id: A1, name: "Nightly backup check", made_from: null },
  { id: "c41d7a06e9b2538f", name: LONG, made_from: null },
]; // prettier-ignore
const NAMES: Record<string, string> = {
  [`workflow:${WID}`]: "Watch a price",
  [`automation:${A1}`]: "Nightly backup check",
  "automation:c41d7a06e9b2538f": LONG,
};

type Only = { kind: string; id: string; name?: string; gone?: boolean; unknown?: boolean };
type Notify = {
  enabled: boolean; destination: string; identity: unknown; classes: string[]; window_s: number;
  quiet: { from: string; to: string; tz: string } | null; cap_per_hour: number;
  include_line: boolean; audience: string; only: Only[] | null; since: number | null; off: null;
}; // prettier-ignore

const ON: Notify = {
  enabled: true,
  destination: "4211",
  identity: { id: "4211", label: "Commander (@commander)", member: "" },
  classes: ["needs you", "mission escalation", "automation failed"],
  window_s: 60,
  quiet: null,
  cap_per_hour: 20,
  include_line: false,
  audience: "private",
  only: null,
  since: 1,
  off: null,
};

function inst(id: string, manifest: string, notify: Partial<Notify> = {}, over: Record<string, unknown> = {}) {
  return {
    id,
    manifest_id: manifest,
    origin: manifest === "smtp" ? "smtps://mail.example.com" : manifest === "matrix" ? "https://matrix.example.org" : "https://api.telegram.org",
    status: "ready",
    token_set: true,
    account: manifest === "smtp" ? "me@example.com" : null,
    generation: 2,
    tested_generation: 2,
    tested: { login: "hq_bot", repos: 0, at: 1 },
    last_test: { generation: 2, ok: true, code: null, at: 1 },
    enabled: { read: false },
    recipients: [{ id: "4211", label: "Commander (@commander)", kind: "private chat" }],
    recipients_bound: true,
    recipients_chosen_for: "hq_bot",
    send: false,
    send_off: null,
    notify: { ...ON, ...notify },
    notify_ok: true,
    notify_why: null,
    created_at: 1,
    ...over,
  }; // prettier-ignore
}
type Inst = ReturnType<typeof inst>;

type Srv = {
  instances: Inst[];
  posts: { iid: string; body: Record<string, unknown> }[];
  refuse: { status: number; detail: string; code: string } | null;
  automationReads: number;
  connectorReads: number;
};

/** The server's view of a stored list: a name, or `gone` for one that no longer exists. */
const named = (only: { kind: string; id: string }[] | null): Only[] | null =>
  only &&
  only.map((e) => {
    const name = NAMES[`${e.kind}:${e.id}`];
    return name ? { kind: e.kind, id: e.id, name } : { kind: e.kind, id: e.id, gone: true };
  });

async function mock(page: Page, instances: Inst[]): Promise<Srv> {
  await mockShell(page);
  const srv: Srv = { instances, posts: [], refuse: null, automationReads: 0, connectorReads: 0 };
  await page.route(/\/api\/automations$/, (route) => {
    srv.automationReads += 1;
    return route.fulfill({ json: { automations: AUTOMATIONS, loop: { enabled: true, owner: true }, limits: {} } });
  });
  await page.route(/\/api\/connectors(\/.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/deliveries")) return route.fulfill({ json: { deliveries: [] } });
    if (path.endsWith("/recipients/candidates")) return route.fulfill({ json: { candidates: [] } });
    if (path.endsWith("/notify")) {
      const iid = path.split("/").at(-2)!;
      const body = route.request().postDataJSON() as Record<string, unknown>;
      srv.posts.push({ iid, body });
      if (srv.refuse)
        return route.fulfill({ status: srv.refuse.status, json: { detail: srv.refuse.detail, code: srv.refuse.code } });
      srv.instances = srv.instances.map((i) =>
        i.id !== iid
          ? i
          : {
              ...i,
              notify: {
                ...i.notify,
                enabled: body.enabled as boolean,
                classes: body.classes as string[],
                quiet: body.quiet as Notify["quiet"],
                only: named(body.only as { kind: string; id: string }[] | null),
              },
            },
      );
      return route.fulfill({ json: srv.instances.find((i) => i.id === iid) });
    }
    if (path === "/api/connectors") srv.connectorReads += 1;
    return route.fulfill({
      json: { catalog: [TG, MX, SMTP], instances: srv.instances, disclosure: "What HQ reads is sent to your AI endpoint." },
    });
  });
  return srv;
}

async function open(page: Page): Promise<Locator> {
  await page.goto(settingsPath("ai-hq-connectors"));
  const n = page.getByTestId("connector-notify").first();
  await expect(n).toBeVisible();
  return n;
}

async function noSidewaysScroll(page: Page) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
}

/** On a phone every control in `scope` is a 44 px target (a checkbox's or radio's is its label). */
async function targets(page: Page, scope: Locator) {
  if (!PHONE(page)) return;
  for (const el of await scope.locator("button:visible, input:visible, select:visible").all()) {
    const target = ["checkbox", "radio"].includes((await el.getAttribute("type")) ?? "")
      ? el.locator("xpath=ancestor::label[1]")
      : el;
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

/** Nothing in `scope` is wider than it, and no text is cut off. */
async function notClipped(scope: Locator) {
  const pb = (await scope.boundingBox())!;
  for (const el of await scope.locator("label, li, p, select, button").all()) {
    if (!(await el.isVisible())) continue;
    const b = (await el.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(pb.x - 0.5);
    expect(b.x + b.width).toBeLessThanOrEqual(pb.x + pb.width + 0.5);
  }
  const clipped = await scope.locator("label, label *, li, li *, p").evaluateAll((els) =>
    els
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
      .filter((el) => getComputedStyle(el).overflowX !== "visible")
      .map((el) => `${el.tagName}.${el.className}`),
  );
  expect(clipped).toEqual([]);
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

const from = (n: Locator, name: string | RegExp) =>
  n.getByTestId("connector-notify-from").getByRole("radio", { name });
const rows = (n: Locator) => n.getByTestId("connector-notify-source");
const picker = (n: Locator) => n.getByTestId("connector-notify-source-pick");
const save = (n: Locator) => n.getByTestId("connector-notify-save");

test("Everything is the default and is saved as `only: null`; the list is not even read", async ({
  page,
}) => {
  const srv = await mock(page, [inst("c_111111111111", "telegram")]);
  const n = await open(page);
  await expect(from(n, "Everything")).toBeChecked();
  await expect(n.getByTestId("connector-notify-only")).toHaveCount(0);
  // The two workflow kinds are offered and off until ticked, each with what a copy holds.
  const trouble = n.getByRole("checkbox", { name: /^A workflow paused, was stopped or failed/ });
  await expect(trouble).not.toBeChecked();
  await expect(n.getByRole("checkbox", { name: /^A workflow finished a run/ })).not.toBeChecked();
  await expect(n).toContainText(
    "Fixed words and the workflow’s name. A pause or a stop is marked resolved when a later run succeeds; a failure is not.",
  );
  await expect(n).toContainText(
    "One line per finished run. The result itself is never sent; the link opens it.",
  );
  await trouble.check();
  await save(n).click();
  await expect.poll(() => srv.posts.length).toBe(1);
  expect(srv.posts[0].body).toEqual({
    enabled: true,
    destination_id: "4211",
    classes: ["needs you", "mission escalation", "automation failed", "workflow trouble"],
    window_s: 60,
    quiet: null,
    cap_per_hour: 20,
    include_line: false,
    only: null,
  });
  expect(srv.automationReads).toBe(0);
  await targets(page, page.getByTestId("connector-notify"));
  await noSidewaysScroll(page);
});

test("pick a workflow and an automation and remove one, all from the keyboard", async ({ page }) => {
  const srv = await mock(page, [inst("c_111111111111", "telegram")]);
  const n = await open(page);
  // Arrow from Everything to Only these: the choice opens and the list is read then.
  await from(n, "Everything").focus();
  await page.keyboard.press("ArrowDown");
  await expect(from(n, /^Only these/)).toBeChecked();
  await expect(from(n, /^Only these/)).toBeFocused();
  await expect(n).toContainText(
    "Sessions you start yourself, missions and HQ are not sent here while “Only these” is chosen.",
  );
  await expect(picker(n)).toBeEnabled();
  expect(srv.automationReads).toBe(1);
  // Nothing chosen yet: Save is off and the page says why, in words.
  await expect(save(n)).toBeDisabled();
  await expect(n.getByTestId("connector-notify-save-why")).toHaveText(
    "Choose at least one source, or choose Everything, to save. An empty list is never saved as “everything”.",
  );
  // Tab reaches the picker next. A workflow is offered under Workflows, by its name; the
  // automation that workflow set up is not offered a second time.
  await page.keyboard.press("Tab");
  await expect(picker(n)).toBeFocused();
  await expect(picker(n).locator("optgroup[label=Workflows] option")).toHaveText(["Watch a price"]);
  await expect(picker(n).locator("optgroup[label=Automations] option")).toHaveText([
    LONG,
    "Nightly backup check",
  ]);
  // Choosing in the select adds nothing by itself; Add (Tab, Enter) does, and focus returns to
  // the picker because Add goes off again.
  await picker(n).selectOption({ label: "Watch a price" });
  await expect(rows(n)).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect(n.getByTestId("connector-notify-source-add")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rows(n)).toHaveText(["WorkflowWatch a priceRemove"]);
  await expect(picker(n)).toBeFocused();
  await expect(save(n)).toBeEnabled();
  await picker(n).selectOption({ label: "Nightly backup check" });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await picker(n).selectOption({ label: LONG });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(rows(n)).toHaveCount(3);
  await expect(picker(n).locator("option")).toHaveText(["Nothing more to add"]);
  // Shift+Tab from the picker is the last row's Remove; Enter removes it and focus goes back to
  // the picker, never to the top of the page.
  await expect(picker(n)).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(n.getByRole("button", { name: `Remove Automation: ${LONG}` })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rows(n)).toHaveCount(2);
  await expect(picker(n)).toBeFocused();
  await targets(page, page.getByTestId("connector-notify"));
  await save(n).click();
  await expect.poll(() => srv.posts.length).toBe(1);
  // A workflow goes by its workflow id, an automation by its own; never a name.
  expect(srv.posts[0].body.only).toEqual([
    { kind: "workflow", id: WID },
    { kind: "automation", id: A1 },
  ]);
  // The server's answer is the state: still limited, with the server's names.
  const after = page.getByTestId("connector-notify");
  await expect(from(after, /^Only these/)).toBeChecked();
  await expect(rows(after)).toHaveText([
    "WorkflowWatch a priceRemove",
    "AutomationNightly backup checkRemove",
  ]);
  // And the overview above says so, from the same answer.
  await expect(page.getByTestId("notify-overview")).toContainText("Only chosen sources (2)");
  await noSidewaysScroll(page);
});

test("a source that no longer exists stays listed in words; an empty list can't be saved", async ({
  page,
}) => {
  const srv = await mock(page, [
    inst("c_111111111111", "telegram", {
      only: [
        { kind: "workflow", id: WID, name: "Watch a price" },
        { kind: "workflow", id: WID_GONE, gone: true },
      ],
    }),
  ]);
  const n = await open(page);
  await expect(from(n, /^Only these/)).toBeChecked();
  await expect(rows(n)).toHaveText(["WorkflowWatch a priceRemove", "WorkflowNo longer existsRemove"]);
  await expect(rows(n).nth(1)).toHaveAttribute("data-state", "gone");
  await expect(n.getByTestId("connector-notify-source-gone")).toHaveText(
    "Chosen sources that no longer exist: 1. Nothing is sent for them. If you remove the last one, choose Everything: an empty list is never saved, and never means “everything”.",
  );
  // The page never drops it by itself: a save sends both ids back.
  await save(n).click();
  await expect.poll(() => srv.posts.length).toBe(1);
  expect(srv.posts[0].body.only).toEqual([
    { kind: "workflow", id: WID },
    { kind: "workflow", id: WID_GONE },
  ]);
  // Remove both: nothing can be saved, the reason is on the page, and nothing is sent.
  const m = page.getByTestId("connector-notify");
  await m.getByRole("button", { name: "Remove Workflow: No longer exists" }).click();
  await expect(m.getByTestId("connector-notify-source-gone")).toHaveCount(0);
  await m.getByRole("button", { name: "Remove Workflow: Watch a price" }).click();
  await expect(rows(m)).toHaveCount(0);
  await expect(save(m)).toBeDisabled();
  await expect(m.getByTestId("connector-notify-save-why")).toBeVisible();
  await save(m).click({ force: true });
  expect(srv.posts.length).toBe(1);
  await targets(page, m);
  await noSidewaysScroll(page);
  // Everything is the way out, and it is said as null.
  await from(m, "Everything").check();
  await expect(save(m)).toBeEnabled();
  await save(m).click();
  await expect.poll(() => srv.posts.length).toBe(2);
  expect(srv.posts[1].body.only).toBeNull();
});

test("the server's refusal of a list is shown in its own words, nothing changed", async ({ page }) => {
  const srv = await mock(page, [
    inst("c_111111111111", "telegram", { only: [{ kind: "workflow", id: WID, name: "Watch a price" }] }),
  ]);
  srv.refuse = {
    status: 422,
    detail: "this route is limited to chosen sources; reload the page, then save again",
    code: "bad_only",
  };
  const n = await open(page);
  await save(n).click();
  await expect(n.getByTestId("connector-notify-error")).toHaveText(
    "this route is limited to chosen sources; reload the page, then save again",
  );
  await expect(rows(n)).toHaveText(["WorkflowWatch a priceRemove"]);
});

test("a name the server could not read is said as that, with its kind", async ({ page }) => {
  await mock(page, [
    inst("c_111111111111", "telegram", { only: [{ kind: "automation", id: A1, name: "", unknown: true }] }),
  ]);
  const n = await open(page);
  await expect(rows(n)).toHaveText(["AutomationName unavailableRemove"]);
  await expect(n.getByTestId("connector-notify-source-unknown")).toBeVisible();
  await expect(save(n)).toBeEnabled();
});

const THREE = () => [
  inst("c_111111111111", "telegram", {
    classes: ["needs you", "mission escalation", "automation failed", "hq on its own", "workflow trouble"],
    quiet: { from: "22:00", to: "07:00", tz: "Europe/Berlin" },
  }),
  inst(
    "c_222222222222",
    "matrix",
    {
      audience: "room",
      destination: "!team:example.org",
      identity: { id: "!team:example.org", label: "Team room", member: "" },
      classes: ["needs you", "mission escalation", "automation failed", "workflow trouble"],
      only: [
        { kind: "workflow", id: WID, name: "Watch a price" },
        { kind: "workflow", id: WID_GONE, gone: true },
        { kind: "automation", id: A1, name: "Nightly backup check" },
      ],
    },
    { recipients: [{ id: "!team:example.org", label: "Team room", kind: "room" }] },
  ),
  inst(
    "c_333333333333",
    "smtp",
    { destination: "me@example.com", identity: null, classes: ["automation failed", "workflow trouble", "workflow finished"] },
    { recipients: [{ id: "me@example.com", label: "me@example.com", kind: "email" }] },
  ),
]; // prettier-ignore

test("where notifications go: a table on a wide screen, one card per connection on a phone", async ({
  page,
}) => {
  const srv = await mock(page, THREE());
  await open(page);
  const reads = srv.connectorReads;
  const o = page.getByTestId("notify-overview");
  await expect(o.getByRole("heading", { name: "Where notifications go" })).toBeVisible();
  await expect(o).toContainText("Connections that send: 3.");
  const table = o.getByTestId("notify-overview-table");
  const cards = o.getByTestId("notify-overview-cards");
  if (PHONE(page)) {
    // Exactly one of the two is displayed, so the facts are met once.
    await expect(table).toBeHidden();
    await expect(cards).toBeVisible();
    await expect(o.getByTestId("notify-overview-card")).toHaveText([
      "Telegram · only me" +
        "Sent: needs you, mission escalation, automation failed, HQ on its own, workflow paused / stopped / failed" +
        "Not sent: workflow finished" +
        "From: Everything · Quiet 22:00–07:00" +
        "Change",
      "Matrix · room · Team room" +
        "Sent: needs you, mission escalation, automation failed, workflow paused / stopped / failed" +
        "Not sent: HQ on its own, workflow finished" +
        "From: Only chosen sources (3) · no longer existing: 1 · No quiet hours" +
        "Change",
      "Email (SMTP) · only me" +
        "Sent: automation failed, workflow paused / stopped / failed, workflow finished" +
        "Not sent: needs you, mission escalation, HQ on its own" +
        "From: Everything · No quiet hours" +
        "Change",
    ]);
    await expect(o.getByRole("table")).toHaveCount(0);
  } else {
    await expect(cards).toBeHidden();
    await expect(table).toBeVisible();
    await expect(o.getByRole("listitem")).toHaveCount(0);
    await expect(table.getByRole("columnheader")).toHaveText([
      "Kind",
      "Telegramonly me",
      "Matrixroom · Team room",
      "Email (SMTP)only me",
    ]);
    const row = (name: string) => table.getByRole("row", { name: new RegExp(`^${name}`) }).getByRole("cell");
    await expect(row("A session needs you")).toHaveText(["Sent", "Sent", "Not sent"]);
    await expect(row("A mission escalation")).toHaveText(["Sent", "Sent", "Not sent"]);
    await expect(row("An automation failed")).toHaveText(["Sent", "Sent", "Sent"]);
    await expect(row("HQ on its own")).toHaveText(["Sent", "Not sent", "Not sent"]);
    await expect(row("A workflow paused, was stopped or failed")).toHaveText(["Sent", "Sent", "Sent"]);
    await expect(row("A workflow finished a run")).toHaveText(["Not sent", "Not sent", "Sent"]);
    await expect(row("From")).toHaveText(["Everything", "Only chosen sources (3) · no longer existing: 1", "Everything"]);
    await expect(row("Quiet hours")).toHaveText(["22:00–07:00", "None", "None"]);
  }
  // It is a reading of the answer the page already had: nothing was asked for it.
  expect(srv.connectorReads).toBe(reads);
  // Read-only: it holds no input, only one Change per connection, each a full target.
  await expect(o.locator("input:visible, select:visible")).toHaveCount(0);
  await expect(o.getByRole("button", { name: /^Change / })).toHaveCount(3);
  await targets(page, o);
  await notClipped(o);
  await noSidewaysScroll(page);
  // Change opens that connection's own form: focus lands on its Notifications heading.
  await o.getByRole("button", { name: "Change Matrix · room · Team room" }).click();
  const heading = page.locator("#c_222222222222-notify-h");
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  // The form it opened is the limited one, with the gone source said in words.
  const form = page.getByTestId("connector-card").nth(1).getByTestId("connector-notify");
  await expect(rows(form)).toHaveText([
    "WorkflowWatch a priceRemove",
    "WorkflowNo longer existsRemove",
    "AutomationNightly backup checkRemove",
  ]);
  await noSidewaysScroll(page);
});

test("where notifications go: with nothing sending it is one sentence", async ({ page }) => {
  await mock(page, [inst("c_111111111111", "telegram", { enabled: false, identity: null })]);
  await open(page);
  const o = page.getByTestId("notify-overview");
  await expect(o.getByTestId("notify-overview-empty")).toHaveText(
    "No connection sends notifications yet. These settings only control copies sent elsewhere: to send them to Telegram, Matrix or mail, open a connection below and switch on “Send notifications here”.",
  );
  await expect(o.getByTestId("notify-overview-table")).toHaveCount(0);
  await expect(o.getByTestId("notify-overview-cards")).toHaveCount(0);
  await expect(o.getByRole("button")).toHaveCount(0);
  await noSidewaysScroll(page);
});

for (const theme of ["dark", "light"] as const) {
  test(`the new parts: targets, clipping and contrast with a long source name (${theme})`, async ({
    page,
  }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    await mock(page, [
      ...THREE().slice(1),
      inst("c_444444444444", "telegram", {
        classes: ["needs you", "workflow trouble", "workflow finished"],
        only: [
          { kind: "automation", id: "c41d7a06e9b2538f", name: LONG },
          { kind: "workflow", id: WID_GONE, gone: true },
        ],
      }),
    ]);
    await open(page);
    const n = page.getByTestId("connector-card").nth(2).getByTestId("connector-notify");
    await expect(rows(n)).toHaveCount(2);
    await expect(picker(n)).toBeEnabled();
    // A chosen source's row and each From choice is one target row.
    const floor = PHONE(page) ? TOUCH_FLOOR : 36;
    for (const el of await n
      .locator('[data-testid="connector-notify-from"] label, [data-testid="connector-notify-source"]')
      .all())
      expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(floor);
    await targets(page, n);
    await notClipped(n.getByTestId("connector-notify-only"));
    const o = page.getByTestId("notify-overview");
    await notClipped(o);
    await noSidewaysScroll(page);

    // AA for every piece of text the change adds: the sources, their states, the helper lines,
    // the reasons, and the overview's words ("Sent" and "Not sent" included).
    const texts = page.locator(
      '[data-testid="connector-notify-from"] span, [data-testid="connector-notify-from"] legend, ' +
        '[data-testid="connector-notify-only"] span, [data-testid="connector-notify-only"] p, ' +
        '[data-testid="notify-overview"] p, [data-testid="notify-overview"] th, ' +
        '[data-testid="notify-overview"] td, [data-testid="notify-overview"] li, ' +
        '[data-testid="notify-overview"] li span, [data-testid="notify-overview"] b',
    );
    let checked = 0;
    for (const el of await texts.all()) {
      if (!(await el.isVisible())) continue;
      const text = ((await el.textContent()) ?? "").trim();
      if (!text) continue;
      checked += 1;
      expect(await contrast(el), `${theme}: "${text}"`).toBeGreaterThanOrEqual(4.5);
    }
    expect(checked).toBeGreaterThan(12);
    const help = page
      .getByTestId("connector-card")
      .nth(2)
      .getByText("One line per finished run. The result itself is never sent; the link opens it.");
    expect(await contrast(help), `${theme}: kind help`).toBeGreaterThanOrEqual(4.5);
  });
}
