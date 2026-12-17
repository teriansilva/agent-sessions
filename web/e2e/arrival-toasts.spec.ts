import { expect, test, type Page } from "@playwright/test";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { paneHead } from "./headActions";

// #2668 P4: a bell row that arrives while BattleLab is open shows as a short toast, then goes into
// the bell. A decision row carries the session card's own choices. A real browser, because the
// claims are about placement under the top bar, focus, timing and the slide into the bell.

const ID = "e7c0d52a-4d13-4e9b-a4f6-5c4110378070";
const KEY = `codex-api:${ID}`;
const TURN = "e7c0d52a-4d13-4e9b-a4f6-5c4110378071";
type Json = Record<string, unknown>;
const NOW = Math.floor(Date.now() / 1000);

const decisionRow = (id: string): Json => ({
  id, ts: NOW, read: false, title: "Shop API bots", project: "shop", reason: "Waiting for your approval",
  session_id: KEY, engine: "codex-api", action_id: "", needs_you: true, escalation: false,
});
const infoRow = (id: string): Json => ({
  id, ts: NOW, read: false, title: "Nightly report is ready", project: "shop", reason: "Finished",
  session_id: "", engine: "", action_id: "",
});

async function setup(page: Page, theme: string, rows: Json[], path = "/") {
  await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
  await page.route("**/api/**", (r) => r.fulfill({ status: 404, json: {} }));
  await page.route("**/api/config", (r) => r.fulfill({ json: { csrf: "x", auth_mode: "none", username: "op", theme, default_project: "/home/u/shop", new_session_engines: ["codex-api"], unavailable_clients: [], overview_expanded: [], projects_hidden: [], terminal_backend: "ws" } }));
  await page.route("**/api/sessions**", (r) => r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }));
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
  await mockRoster(page);
  const bell = { rows, reads: 0 };
  await page.route(/\/api\/pulse\/notifications(\?.*)?$/, (r) => {
    bell.reads++;
    return r.fulfill({ json: { notifications: bell.rows, unread: bell.rows.filter((n) => !n.read).length, settled: [], uncertain: 0 } });
  });
  const snapshot = {
    session_key: KEY, revision: 2, event_cursor: 2, cwd: "/home/u/shop", state: "awaiting_approval", active_turn: TURN,
    read_only: null, omitted_turns: 0, native: { worker: "w1" }, turns: [],
    pending_requests: [{
      request_id: "r7", turn_id: TURN, kind: "command", complete: true, choices: ["approve", "always", "reject", "cancel"],
      payload_digest: "d7", payload: { command: "git push origin main", cwd: "/home/u/shop" },
      always: [{ id: "g1", scope: "session", label: "for this session" }], risk: { level: "risky", reasons: ["pushes to a remote"] },
    }] as Json[],
  };
  const decisions: Json[] = [];
  await page.route("**/api/structured/sessions/**", async (r) => {
    if (r.request().url().endsWith("/decisions")) {
      const body = r.request().postDataJSON() as Json;
      decisions.push(body);
      snapshot.pending_requests = [];
      return r.fulfill({ json: { decision: body.decision, handoff: "sent" } });
    }
    return r.fulfill({ json: snapshot });
  });
  await page.goto(path);
  await expect.poll(() => bell.reads).toBeGreaterThan(0);
  return { bell, decisions };
}

/** What the bell's next read brings: the store reads again when an action resolves. */
async function nextRead(page: Page, bell: { rows: Json[]; reads: number }, rows: Json[]) {
  bell.rows = rows;
  const before = bell.reads;
  await page.evaluate(() => window.dispatchEvent(new Event("agent-sessions:action-resolved")));
  await expect.poll(() => bell.reads).toBeGreaterThan(before);
}

const stack = (page: Page) => page.getByTestId("toast-stack");

for (const theme of ["dark", "light"]) {
  test(`#2668: a decision arrives as a toast and Approve once from it is the session's decision (${theme})`, async ({ page }, testInfo) => {
    const { bell, decisions } = await setup(page, theme, []);
    await expect(stack(page)).toHaveCount(0);
    const focused = await page.evaluate(() => document.activeElement?.tagName);
    await nextRead(page, bell, [decisionRow("d1")]);

    const toast = page.getByTestId("toast");
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Shop API bots");
    await expect(toast.getByTestId("toast-action")).toContainText("git push origin main");
    await expect(toast.getByTestId("toast-risk")).toContainText("pushes to a remote");
    // The card's one-shot choices only: no standing grant, no stop.
    await expect(toast.getByText(/always/i)).toHaveCount(0);
    // Under the top bar, inside the viewport, and it took no focus.
    const bar = (await page.locator(".hud-topbar").boundingBox())!;
    const box = (await toast.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
    await expect(toast).toBeInViewport();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe(focused);
    for (const control of [page.getByTestId("toast-dismiss"), page.getByTestId("toast-choice-approve"), page.getByTestId("toast-open")]) {
      const b = (await control.boundingBox())!;
      expect(b.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    await testInfo.attach(`toast-${theme}`, { body: await page.screenshot(), contentType: "image/png" });

    await page.getByTestId("toast-choice-approve").click();
    await expect(page.getByTestId("toast-outcome")).toHaveText("Done");
    expect(decisions).toEqual([expect.objectContaining({ request_id: "r7", turn_id: TURN, decision: "approve" })]);
    expect(decisions[0]).not.toHaveProperty("grant");
    // The sync retracts the row: the toast goes with it.
    await nextRead(page, bell, []);
    await expect(stack(page)).toHaveCount(0);
  });
}

test("#2668: a toast leaves the session's own header row free, so its actions still take the click", async ({ page }) => {
  // Red before: the stack sat right under the top bar, over the pane head's ⋯ / Share chips, and a
  // click there landed on the toast's ✕ for as long as the toast showed.
  const { bell } = await setup(page, "dark", [], `/s/codex-api/${ID}`);
  const head = paneHead(page).first();
  const buttons = head.locator('[data-head-action], [data-head-more], [data-testid="head-actions-menu"]');
  await expect(buttons.first()).toBeVisible();
  await nextRead(page, bell, [decisionRow("d1")]);
  const toast = page.getByTestId("toast");
  await expect(toast).toBeVisible();
  const row = (await head.boundingBox())!;
  const box = (await toast.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(row.y + row.height - 1);
  for (const button of await buttons.all()) {
    if ((await button.isVisible()) && (await button.isEnabled())) await button.click({ trial: true, timeout: 2000 });
  }
});

test("#2668: an update toast goes into the bell on its own, the bell still counts it, and a reload replays nothing", async ({ page }) => {
  const { bell } = await setup(page, "dark", []);
  await nextRead(page, bell, [infoRow("i1")]);
  await expect(page.getByTestId("toast")).toContainText("Nightly report is ready");
  await expect(stack(page)).toHaveCount(0, { timeout: 12_000 });
  await expect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();

  await page.reload();
  await expect.poll(() => bell.reads).toBeGreaterThan(2);
  await page.waitForTimeout(500);
  await expect(stack(page)).toHaveCount(0);
});

test("#2668: ✕ works from the keyboard, and opening the bell retires every toast", async ({ page }) => {
  const { bell } = await setup(page, "light", []);
  await nextRead(page, bell, [infoRow("i1")]);
  await expect(page.getByTestId("toast")).toBeVisible();
  await page.getByTestId("toast-dismiss").focus();
  await page.keyboard.press("Enter");
  await expect(stack(page)).toHaveCount(0);
  await nextRead(page, bell, [infoRow("i1"), infoRow("i2")]);
  await expect(page.getByTestId("toast")).toContainText("Nightly report is ready");
  await page.getByRole("button", { name: /^Notifications/ }).click();
  await expect(stack(page)).toHaveCount(0);
});

test("#2668: on open, what is unseen is ONE summary toast", async ({ page }) => {
  await setup(page, "dark", [decisionRow("d1"), decisionRow("d2"), infoRow("i1")]);
  await expect(page.getByTestId("toast-summary")).toHaveText("Decisions waiting for you: 2 · Updates: 1");
  await expect(page.getByTestId("toast")).toHaveCount(1);
});
