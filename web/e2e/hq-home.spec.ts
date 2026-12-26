/** HQ as home (#2850), in a real browser, desktop and phone.
 *
 *  What a DOM emulator cannot prove: the composer stands still while the parts around it arrive
 *  late; the first send keeps the field, its focus and the document's shape while the layout
 *  changes; the sidebar is collapsed first and stays as it was left; nothing scrolls sideways at
 *  320px. Every read is mocked, so late, failed and empty answers are exact. */
import { expect, test, type Page, type Route } from "@playwright/test";

import { DASHBOARD_PATH, HOME_PATH, HQ_PATH, hqConversationPath, SESSIONS_PATH } from "../src/lib/routes";
import { ASK_STREAM, fulfillAsk, mockAskConversations, turnOf } from "./askStream";
import { openHqList } from "./hqList";
import { mockHqRoster } from "./hqRoster";
import { goToDashboard } from "./sectionNav";
import { TOUCH_FLOOR } from "./touchTarget";

const A = "ask_" + "a".repeat(32);
const SHOTS = process.env.HQ_HOME_SHOTS;
const isMobile = () => test.info().project.name === "mobile";

const need = (i: number, title: string, reason: string) => ({
  id: `claude:need-${i}`,
  engine: "claude",
  title,
  project: { id: "p", name: "p" },
  last_activity: 1,
  since: 1,
  reason,
  summary: reason,
  flagged: true,
  kind: "input",
  menu: null,
  action: null,
  report: null,
});
const NEEDS = [
  need(1, "Fix the flaky login test", "waits for a decision: retry or rewrite"),
  need(2, "Release notes for 0.42", "finished, wants a look"),
  need(3, "Upgrade Postgres on staging", "asks before it restarts the database"),
  need(4, "A fourth session", "stopped"),
];
const needs = (rows: typeof NEEDS) => ({
  rows,
  total: rows.length,
  total_unfiltered: rows.length,
  needs_you_ids: rows.map((r) => r.id),
  truncated: false,
  facets: { engines: [], projects: [] },
  window_days: 3,
});
const plan = (engine: string, used: number) => ({
  engine,
  source: "plan",
  windows: [{ id: "w", label: "7 days", used_pct: used, resets_at: Math.floor(Date.now() / 1000) + 7200 }],
  at: Math.floor(Date.now() / 1000),
  checked_at: Math.floor(Date.now() / 1000),
  stale: false,
  limit_tokens: 0,
  manual_used: 0,
  used_pct: used,
});
const USAGE = { agents: [plan("claude", 38), plan("codex", 88)] };

type Answer = { json: unknown } | { status: number; json: unknown };
interface Over {
  config?: Record<string, unknown>;
  needs?: Answer | Promise<Answer>;
  usage?: Answer | Promise<Answer>;
  tasks?: unknown[];
  suggestions?: { id: string; text: string; reason: string }[];
  conversations?: Parameters<typeof mockAskConversations>[1];
}

async function shell(page: Page, over: Over = {}) {
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "none",
        username: null,
        operator_name: "Marcus",
        terminal_backend: "ws",
        pulse: { configured: true },
        hq_model: "gpt-5.6-sol",
        hq_contact: "us-woman",
        new_session_engines: ["claude"],
        onboarded: true,
        ...over.config,
      },
    }),
  );
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route("**/api/pulse/notifications", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
  await page.route("**/api/missions**", (r) =>
    r.fulfill({ json: { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } } }),
  );
  await mockHqRoster(page);
  const fake = await mockAskConversations(page, over.conversations ?? []);
  if (over.tasks) {
    await page.route("**/api/hq/tasks**", (r) =>
      r.fulfill({ json: { tasks: over.tasks, running: 0, queued: 0, questions: 1, done: 0 } }),
    );
  }
  const say = (a: Answer | Promise<Answer>) => async (r: Route) => r.fulfill(await a);
  await page.route(/\/api\/pulse\/needs-you(\?.*)?$/, say(over.needs ?? { json: needs([]) }));
  await page.route("**/api/hq/suggestions", (r) =>
    r.fulfill({ json: { suggestions: over.suggestions ?? [] } }),
  );
  await page.route("**/api/agents/usage", say(over.usage ?? { json: { agents: [] } }));
  return fake;
}

const input = (page: Page) => page.getByTestId("hq-thread").getByTestId("composer-input");
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${test.info().project.name}.png` });
}

test("home says nothing untrue before the config is read: no other name, no missing endpoint", async ({ page }) => {
  await shell(page);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/config", async (r) => {
    await held;
    await r.fallback();
  });
  try {
    await page.goto(HQ_PATH, { waitUntil: "commit" });
    await expect(input(page)).toBeDisabled();
    await expect(input(page)).toHaveAttribute("placeholder", "Ask HQ, or tell it what to do");
    await expect(page.getByTestId("dashboard-welcome")).toHaveText("");
    await expect(page.getByTestId("hq-not-set-up")).toHaveCount(0);
    const before = (await input(page).boundingBox())!;
    release();
    await expect(page.getByTestId("dashboard-welcome")).toHaveText("Welcome, Marcus.");
    await expect(input(page)).toBeEnabled();
    expect((await input(page).boundingBox())!.y).toBeCloseTo(before.y, 0);
  } finally {
    release();
  }
});

test("home: the name, the model, three of four needs, suggestions, quota; the composer never moves", async ({
  page,
}) => {
  let sendNeeds!: (a: Answer) => void;
  let sendUsage!: (a: Answer) => void;
  await shell(page, {
    needs: new Promise<Answer>((r) => (sendNeeds = r)),
    usage: new Promise<Answer>((r) => (sendUsage = r)),
  });
  await page.goto(HQ_PATH);
  await expect(page.getByTestId("dashboard-welcome")).toHaveText("Welcome, Marcus.");
  await expect(input(page)).toBeEnabled();
  await expect(page.getByTestId("hq-hints")).toBeVisible();
  await expect(page.getByTestId("hq-home-needs")).toHaveCount(0);
  const before = (await input(page).boundingBox())!;
  if (isMobile()) await expect(input(page)).not.toBeFocused();
  else await expect(input(page)).toBeFocused();

  sendNeeds({ json: needs(NEEDS) });
  sendUsage({ json: USAGE });
  await expect(page.getByTestId("hq-home-need")).toHaveCount(3);
  await expect(page.getByTestId("hq-home-needs")).toContainText("4 things need you");
  await expect(page.getByTestId("hq-home-quota")).toContainText("62% left");
  await expect(page.getByTestId("hq-home-quota").locator("[data-low]")).toHaveCount(1);
  await expect(page.getByTestId("composer-model")).toHaveText("gpt-5.6-sol");
  await expect(page.getByTestId("ask-call")).toBeVisible();
  const after = (await input(page).boundingBox())!;
  expect({ x: after.x, y: after.y }).toEqual({ x: before.x, y: before.y });
  await shot(page, "home");

  await page.route(/\/api\/pulse\/needs-you\/.+\/details$/, (r) =>
    r.fulfill({
      json: { ...NEEDS[0], last_words: "Retry, or rewrite the test?", screen: "", prompt_class: "", menu: null, action: null },
    }),
  );
  await page.getByTestId("hq-home-need").first().getByRole("button").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByTestId("hq-home-needs-all").click();
  await expect(page).toHaveURL(new RegExp(`${DASHBOARD_PATH}$`));
});

test("/, an unknown address and the logo all land home; the Dashboard is one step away (#2850)", async ({ page }) => {
  await shell(page);
  for (const path of ["/", "/no-such-page"]) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(`${HOME_PATH}$`));
    await expect(input(page)).toBeVisible();
  }
  await goToDashboard(page);
  await expect(page).toHaveURL(new RegExp(`${DASHBOARD_PATH}$`));
  await page.getByTestId("brand-home").click();
  await expect(page).toHaveURL(new RegExp(`${HOME_PATH}$`));
  await expect(page.getByTestId("hq-home-greeting")).toBeVisible();
});

test("nothing needs you and no quota: neither is drawn; a failed read is said and can be retried", async ({
  page,
}) => {
  await shell(page);
  await page.goto(HQ_PATH);
  await expect(page.getByTestId("hq-hints")).toBeVisible();
  await expect(page.getByTestId("hq-home-needs")).toHaveCount(0);
  await expect(page.getByTestId("hq-home-needs-failed")).toHaveCount(0);
  await expect(page.getByTestId("hq-home-quota")).toHaveCount(0);
  await shot(page, "quiet");

  await page.route(/\/api\/pulse\/needs-you(\?.*)?$/, (r) => r.fulfill({ status: 500, json: {} }));
  await page.reload();
  const failed = page.getByTestId("hq-home-needs-failed");
  await expect(failed).toBeVisible();
  await expect(input(page)).toBeEnabled();
  await page.route(/\/api\/pulse\/needs-you(\?.*)?$/, (r) => r.fulfill({ json: needs(NEEDS.slice(0, 1)) }));
  await failed.getByRole("button").click();
  await expect(page.getByTestId("hq-home-needs")).toContainText("1 thing needs you");
  await expect(failed).toHaveCount(0);
});

test("HQ's own open question leads what needs you and opens its conversation", async ({ page }) => {
  await shell(page, {
    needs: { json: needs(NEEDS) },
    tasks: [{ cid: A, turn_id: "t1", state: "question", question: "q", conversation: "Plan the release", steps: 1 }],
    conversations: [
      { id: A, created_at: 1, updated_at: 2, turns: [turnOf("Plan the release", { answer: "Which day?" })] },
    ],
  });
  await page.goto(HQ_PATH);
  await expect(page.getByTestId("hq-home-needs")).toContainText("5 things need you");
  await expect(page.getByTestId("hq-home-need")).toHaveCount(2);
  await page.getByTestId("hq-home-question").getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`${hqConversationPath(A)}$`));
  await expect(page.getByTestId("ask-answer")).toHaveText("Which day?");
  await expect(page.getByTestId("hq-home-greeting")).toHaveCount(0);
});

test("the first send keeps the same field, focused, and the thread takes over", async ({ page }) => {
  const fake = await shell(page, { needs: { json: needs(NEEDS) }, usage: { json: USAGE } });
  await page.route(ASK_STREAM, (r) => fulfillAsk(r, { answer: "first answer" }));
  await page.goto(HQ_PATH);
  await input(page).evaluate((el) => ((el as HTMLElement).dataset.same = "1"));
  await input(page).fill("the first question");
  await input(page).press("Enter");
  await expect(page.getByTestId("ask-answer")).toHaveText("first answer");
  await expect(page).toHaveURL(new RegExp(`${hqConversationPath(fake.conversations[0].id)}$`));
  await expect(input(page)).toHaveAttribute("data-same", "1");
  await expect(input(page)).toBeFocused();
  await expect(page.getByTestId("hq-home-below")).toHaveCount(0);
  await expect(page.getByTestId("ask-head")).toBeVisible();
  await shot(page, "conversation");
});

const SUGGESTED = [
  { id: "sg_1", text: "Look into why the infra deploy failed twice today", reason: "Two sessions ended on the same runner error" },
  { id: "sg_2", text: "Draft the release notes for atlas-cli 2.4", reason: "Its last open mission finished this morning" },
];

test("HQ's own suggestions come first; a tap fills the field, and the message says which one it was", async ({
  page,
}) => {
  await shell(page, { suggestions: SUGGESTED });
  const sent: { text: string; suggestions?: string[] }[] = [];
  await page.route(ASK_STREAM, (r) => {
    sent.push(r.request().postDataJSON());
    return fulfillAsk(r, { answer: "On it." });
  });
  await page.goto(HQ_PATH);
  const own = page.getByTestId("hq-suggestion");
  await expect(own).toHaveCount(2);
  await expect(page.getByTestId("hq-hint")).toHaveCount(1); // three in all
  await expect(page.getByTestId("hq-hints")).toContainText("HQ suggests");
  await expect(own.first()).toContainText(SUGGESTED[0].reason);
  await shot(page, "suggests");

  // Cleared: the next words are the operator's own.
  await own.first().click();
  await expect(input(page)).toHaveValue(SUGGESTED[0].text);
  await expect(own.first()).toBeDisabled();
  expect(sent).toEqual([]);
  await input(page).fill("");
  await own.nth(1).click();
  await input(page).press("End");
  await input(page).pressSequentially(", short please");
  await input(page).press("Enter");
  await expect(page.getByTestId("ask-answer")).toHaveText("On it.");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ text: `${SUGGESTED[1].text}, short please`, suggestions: ["sg_2"] });
  await input(page).fill("something else");
  await input(page).press("Enter");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].suggestions).toBeUndefined();
});

test("three suggestions leave no example and no other ideas, and fit at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await shell(page, {
    suggestions: [...SUGGESTED, { id: "sg_3", text: "Unbroken".repeat(15), reason: "Reason".repeat(20) }],
  });
  await page.goto(HQ_PATH);
  await expect(page.getByTestId("hq-suggestion")).toHaveCount(3);
  await expect(page.getByTestId("hq-hint")).toHaveCount(0);
  await expect(page.getByTestId("hq-hints-more")).toHaveCount(0);
  expect(await sideways(page)).toBe(0);
});

test("a late answer never changes a row someone can already see", async ({ page }) => {
  await shell(page);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/hq/suggestions", async (r) => {
    await held;
    await r.fulfill({ json: { suggestions: SUGGESTED } });
  });
  try {
    await page.goto(HQ_PATH);
    await expect(input(page)).toBeEnabled();
    await expect(page.getByTestId("hq-hint")).toHaveCount(3);
    for (const row of await page.getByTestId("hq-hint").all()) await expect(row).toBeHidden();
    release();
    await expect(page.getByTestId("hq-suggestion").first()).toBeVisible();
  } finally {
    release();
  }
});

test("suggestions that can't be read leave the examples", async ({ page }) => {
  await shell(page);
  await page.route("**/api/hq/suggestions", (r) => r.fulfill({ status: 500, json: {} }));
  await page.goto(HQ_PATH);
  await expect(page.getByTestId("hq-hint")).toHaveCount(3);
  await expect(page.getByTestId("hq-hints")).toBeVisible();
});

test("no AI model: set up HQ or start a session, never an error; nothing flashes when it is set up", async ({
  page,
}) => {
  await shell(page, { config: { pulse: { configured: false }, hq_model: "" }, needs: { json: needs(NEEDS) } });
  await page.goto(HQ_PATH);
  await expect(page.getByTestId("hq-home-setup")).toContainText("HQ answers once it has an AI model");
  await expect(input(page)).toBeHidden();
  await expect(page.getByTestId("hq-hints")).toHaveCount(0);
  await expect(page.getByTestId("hq-home-need")).toHaveCount(3);
  await shot(page, "setup");
  await page.getByTestId("hq-home-start-session").click();
  await expect(page).toHaveURL(new RegExp(`${SESSIONS_PATH}$`));
});

test("a provider that is not confirmed yet says so", async ({ page }) => {
  await shell(page, { config: { ai_review: { egress_allowed: false } } });
  await page.goto(HQ_PATH);
  await expect(page.getByTestId("hq-home-setup")).toContainText("until you confirm where your messages go");
});

test("the sidebar starts collapsed; opened, it stays open on this device, and home fits beside it", async ({
  page,
}) => {
  await shell(page, {
    needs: { json: needs(NEEDS) },
    conversations: [
      { id: A, created_at: 1, updated_at: 2, turns: [turnOf("alpha question", { answer: "the alpha answer" })] },
    ],
  });
  await page.goto(HQ_PATH);
  await expect(input(page)).toBeVisible();
  await expect(page.getByTestId("hq-list")).toHaveCount(0);
  const list = await openHqList(page);
  await expect(list.getByTestId("hq-list-item")).toHaveCount(1);
  for (const b of await list.getByRole("button").all()) {
    const box = (await b.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
  // Nightjar plates: the corners are cut.
  expect(
    await list.getByTestId("hq-list-close").evaluate((el) => getComputedStyle(el, "::before").clipPath + getComputedStyle(el).clipPath),
  ).toContain("polygon");
  await shot(page, "list");
  if (isMobile()) {
    // A drawer: Escape closes it and gives the focus back; a row closes it as it navigates.
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(page.getByTestId("hq-list-toggle")).toBeFocused();
    await openHqList(page);
    await list.getByTestId("hq-list-item").click();
    await expect(list).toHaveCount(0);
    await expect(page.getByTestId("ask-answer")).toHaveText("the alpha answer");
    await page.getByTestId("ask-back").click();
    await expect(page.getByTestId("hq-home-greeting")).toBeVisible();
    return;
  }
  await page.reload();
  await expect(list).toBeVisible();
  await list.getByTestId("hq-list-close").click();
  await expect(page.getByTestId("hq-list-strip")).toBeVisible();
  await page.reload();
  await expect(input(page)).toBeVisible();
  await expect(list).toHaveCount(0);
});

for (const theme of ["dark", "light"] as const) {
  test(`320px, long names, ${theme}: nothing scrolls sideways and every control is reachable`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    await page.setViewportSize({ width: 320, height: 640 });
    await shell(page, {
      config: { operator_name: "Alexandra Konstantinopoulou-Schmidt", hq_model: "a-very-long-model-name-that-goes-on-and-on" },
      needs: { json: needs(NEEDS.map((n) => ({ ...n, title: n.title.repeat(3) }))) },
      usage: { json: USAGE },
    });
    await page.goto(HQ_PATH);
    await expect(page.getByTestId("hq-home-need")).toHaveCount(3);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    for (const el of [
      page.getByTestId("hq-list-toggle"),
      page.getByTestId("ask-call"),
      page.getByTestId("composer-send"),
      page.getByTestId("hq-home-need").first().getByRole("button"),
      page.getByTestId("hq-home-quota").getByRole("link").first(),
    ]) {
      await el.scrollIntoViewIfNeeded();
      const b = (await el.boundingBox())!;
      expect(b.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      expect(b.x + b.width).toBeLessThanOrEqual(320);
    }
    await shot(page, `320-${theme}`);
  });
}
