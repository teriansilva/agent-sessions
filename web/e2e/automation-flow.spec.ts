/** One automation as a flow (#2981 P1a), in a real browser on the desktop AND mobile projects: the
 *  canvas and the list show the same parts, a run shows its mission's states, nothing is written,
 *  and a 60-step flow is usable inside its budget. The backend is mocked in the server's shape
 *  (`tests/test_automation_flow.py`). */
import { expect, test, type Page } from "@playwright/test";

import { automationFlowPath, automationPath } from "../src/lib/routes";
import { automation, mockAutomations } from "./automations";
import { meetsAA } from "./measure";
import { TOUCH_FLOOR } from "./touchTarget";

type Json = Record<string, unknown>;
const NOW = Math.floor(Date.now() / 1000);
const MISSION = "msn_" + "1a2b3c4d".repeat(4);

const agentRun = (id: string, state: string) => ({
  step_id: id,
  episode: 1,
  revision: 1,
  state,
  session_key: "claude-api:9a41c0de-1111-4111-8111-2c7b2c7b2c7b",
  detail: null,
  specialist: { id: "reviewer", version: 3 },
});
const step = (id: string, title: string, after: string[], over: Json = {}): Json => ({
  id,
  title,
  actor: "agent",
  objective: id.split(".")[0],
  after,
  derived: "planned",
  assignment: { specialist: { id: "reviewer", version: 3 }, override: null, reason: "", alternates: [], notes: [] },
  why_not: null,
  held: false,
  hold_text: null,
  refusal: null,
  rework: null,
  rework_edge: null,
  runs: [],
  ...over,
});
const EDGE = { to: "o1.fix", when: "o1.review_ok", max_rounds: 3 };
const PLAN = [
  step("o1.fix", "Fix the finding", []),
  step("o1.review", "Review the fix", ["o1.fix"], { rework_edge: EDGE }),
  step("o1.merge", "Merge it", ["o1.review"], { actor: "operator", assignment: null }),
];
const RAN = [
  step("o1.fix", "Fix the finding", [], { derived: "done", runs: [agentRun("o1.fix", "done")] }),
  step("o1.review", "Review the fix", ["o1.fix"], {
    derived: "ready",
    rework_edge: EDGE,
    rework: { round: 1, max_rounds: 3, exhausted: false, text: "rework 1 of 3" },
    runs: [agentRun("o1.review", "running")],
  }),
  step("o1.merge", "Merge it", ["o1.review"], {
    actor: "operator",
    assignment: null,
    derived: "waiting",
    why_not: "waiting for an earlier step",
  }),
];
const RUN = {
  id: "run-1",
  trigger: "webhook",
  slot: "",
  catch_up: false,
  covered: 1,
  state: "done",
  outcome: "started",
  result_class: "pending",
  reason: "",
  mission_id: MISSION,
  session_key: null,
  created_at: NOW - 600,
  finished_at: null,
};
function answer(run: string | null, over: Json = {}): Json {
  return {
    automation: {
      id: "a1",
      name: "Fix review findings",
      revision: 1,
      state: "enabled",
      trigger: { kind: "webhook" },
      action: { kind: "plugin", id: "run_playbook", label: "Run a playbook", plugin: "run_playbook", start: "approval" },
      blocks: [
        { kind: "webhook", id: "0a1b2c3d4e5f6a7b", name: "Forge" },
        { kind: "playbook", id: "fix-and-review", name: "Fix and review" },
      ],
    },
    run: run ? RUN : null,
    runs: [RUN],
    total_runs: 1,
    source: run ? "run" : "plan",
    steps: run ? RAN : PLAN,
    objectives: [{ id: "o1", title: "Fix a review finding", after: [] }],
    mission: run ? { id: MISSION, title: "Fix: PR 12", state: "running", revision: 1 } : null,
    reason: null,
    ...over,
  };
}

async function stub(page: Page, over: Json = {}) {
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET" && r.url().includes("/api/automations")) writes.push(r.url());
  });
  await mockAutomations(page, { automations: [automation({ name: "Fix review findings" })] });
  await page.route(/\/api\/automations\/a1\/flow(\?.*)?$/, (r) =>
    r.fulfill({ json: answer(new URL(r.request().url()).searchParams.get("run"), over) }),
  );
  return writes;
}
const flowPage = (page: Page) => page.getByTestId("automation-flow");

async function holds44(page: Page) {
  for (const el of await flowPage(page).locator("button, select, a").all()) {
    const what = `${await el.getAttribute("aria-label")} ${(await el.textContent())?.slice(0, 30)}`;
    // The breadcrumb's link is running text; the canvas is zoomed to fit, so its parts scale.
    if (await el.evaluate((e) => !!e.closest(".nj-kicker, .react-flow"))) continue;
    const b = (await el.boundingBox())!;
    expect(b.height, what).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(b.width, what).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}
async function noSideScroll(page: Page) {
  const over = await flowPage(page).evaluate((el) => {
    const doc = document.scrollingElement!;
    return [doc.scrollWidth - doc.clientWidth, el.scrollWidth - el.clientWidth];
  });
  expect(over).toEqual([0, 0]);
}

test("the runs page opens the flow; a phone starts with the list, a desktop with the canvas", async ({ page }) => {
  const writes = await stub(page);
  await page.goto(automationPath("a1"));
  await page.getByTestId("runs-flow").click();
  await expect(page).toHaveURL(new RegExp(`${automationFlowPath("a1")}$`));
  const phone = page.viewportSize()!.width <= 800;
  await expect(page.getByTestId(phone ? "flow-list" : "flow-canvas")).toBeVisible();
  await expect(page.getByTestId(phone ? "flow-canvas" : "flow-list")).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("the canvas and the list hold the same parts, planned and as a run went", async ({ page }, info) => {
  await stub(page);
  await page.goto(automationFlowPath("a1"));
  const canvas = page.getByRole("button", { name: "Canvas", exact: true });
  const list = page.getByRole("button", { name: "List", exact: true });
  for (const run of ["", "run-1"]) {
    await page.getByTestId("flow-run").selectOption(run);
    await canvas.click();
    const parts = page.getByTestId("flow-part");
    await expect(parts).toHaveCount(6);
    // It opens at the start, at a size that can be read, however long the flow is.
    const start = page.locator("[data-testid=flow-part][data-node='flow:start']");
    await expect(start).toBeInViewport({ ratio: 0.99 });
    expect((await start.boundingBox())!.width).toBeGreaterThanOrEqual(240 * 0.65);
    await expect(page.getByTestId("flow-state")).toHaveCount(run ? 5 : 0);
    const drawn = await parts.evaluateAll((all) =>
      all.map((e) => [e.dataset.node, e.querySelector("[data-testid=flow-state]")?.textContent ?? null]),
    );
    await info.attach(`canvas-${run || "plan"}`, { body: await page.screenshot(), contentType: "image/png" });
    await noSideScroll(page);
    await holds44(page);
    await list.click();
    const rows = await page
      .getByTestId("flow-row")
      .evaluateAll((all) => all.map((e) => [e.dataset.node, e.querySelector("[data-testid=flow-state]")?.textContent ?? null]));
    expect(rows).toEqual(drawn);
    await info.attach(`list-${run || "plan"}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
    await noSideScroll(page);
    await holds44(page);
  }
  const review = page.locator("[data-node='step:o1.review']");
  await expect(review).toContainText("running");
  await expect(review).toContainText("rework 1 of 3");
  await expect(review).toContainText("Goes back to Fix the finding");
  await expect(review.getByRole("link", { name: "Open session" })).toHaveAttribute("href", /9a41c0de/);
  await expect(page.getByRole("link", { name: "Open mission" })).toHaveAttribute("href", new RegExp(MISSION));
});

test("a part is picked with the keyboard and shows its facts; hiding the steps keeps the mission", async ({ page }) => {
  const writes = await stub(page);
  await page.goto(automationFlowPath("a1", "run-1"));
  await page.getByRole("button", { name: "Canvas", exact: true }).click();
  const review = page.locator("[data-testid=flow-part][data-node='step:o1.review']");
  await expect(review).toBeVisible();
  await page.locator("[data-testid=flow-part][data-node='step:o1.fix']").focus();
  await page.keyboard.press("Tab");
  await expect(review).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(review).toHaveAttribute("aria-pressed", "true");
  const facts = page.getByTestId("flow-facts");
  await expect(facts.getByRole("heading")).toHaveText("Review the fix");
  await expect(facts.getByRole("link", { name: "Open session" })).toBeVisible();
  // …and with a click or a tap.
  await page.locator("[data-testid=flow-part][data-node='step:o1.fix']").click();
  await expect(facts.getByRole("heading")).toHaveText("Fix the finding");
  await facts.getByRole("button", { name: "Close" }).click();
  await expect(facts).toHaveCount(0);
  await page.getByTestId("flow-fold").click();
  await expect(page.getByTestId("flow-part")).toHaveCount(3);
  await expect(page.locator("[data-node='flow:mission']")).toContainText("3 steps");
  expect(writes).toEqual([]);
});

test("steps that can't be read say why, and the start and action stay", async ({ page }) => {
  await stub(page, { steps: [], objectives: [], reason: "the deployment record can't be read right now" });
  await page.goto(automationFlowPath("a1"));
  await expect(page.getByTestId("flow-reason")).toContainText("the deployment record can't be read right now");
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.getByTestId("flow-row")).toHaveCount(2);
});

test("a failed read is said, and Retry reads again", async ({ page }) => {
  await stub(page);
  let fail = true;
  await page.route(/\/api\/automations\/a1\/flow$/, (r) =>
    fail ? r.fulfill({ status: 503, json: { detail: "the store is busy" } }) : r.fallback(),
  );
  await page.goto(automationFlowPath("a1"));
  await expect(page.getByTestId("flow-error")).toContainText("the store is busy");
  fail = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("flow-run")).toBeVisible();
  await expect(page.getByTestId("flow-error")).toHaveCount(0);
});

for (const theme of ["dark", "light"])
  test(`the words are readable in ${theme}`, async ({ page }, info) => {
    await page.addInitScript((v) => localStorage.setItem("tr-theme", v), theme);
    await stub(page);
    await page.goto(automationFlowPath("a1", "run-1"));
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByRole("button", { name: "Canvas", exact: true }).click();
    await expect(page.getByTestId("flow-part")).toHaveCount(6);
    await meetsAA(page.getByTestId("flow-title"));
    await meetsAA(page.getByTestId("flow-state"));
    await info.attach(`canvas-${theme}`, { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: "List", exact: true }).click();
    await meetsAA(page.getByTestId("flow-row").locator("h3, p, a"));
  });

test("a 60-step flow is usable within 1.5 s", async ({ page }, info) => {
  test.skip(info.project.name === "mobile", "the budget is a desktop's");
  const steps = Array.from({ length: 60 }, (_, i) => {
    const o = `o${1 + Math.floor(i / 15)}`;
    return step(`${o}.s${i}`, `Step ${i}`, i % 15 < 3 ? [] : [`${o}.s${i - 3}`]);
  });
  const objectives = [1, 2, 3, 4].map((n) => ({ id: `o${n}`, title: `Part ${n}`, after: [] }));
  await stub(page, { steps, objectives });
  // Everything but the flow is loaded: what is measured is this page, not the app's start.
  await page.goto(automationPath("a1"));
  const open = page.getByTestId("runs-flow");
  const took: number[] = [];
  for (let i = 0; i < 6; i++) {
    await expect(open).toBeVisible();
    const from = Date.now();
    await open.click();
    await page.waitForFunction(() => {
      const all = document.querySelectorAll("[data-testid=flow-part]");
      return all.length === 63 && document.querySelectorAll(".react-flow__edge").length >= 62;
    });
    took.push(Date.now() - from);
    await page.goBack();
  }
  // The first open also loads the page's code. Six samples: the slowest stands in for p95.
  info.annotations.push({ type: "flow-60-ms", description: took.join(", ") });
  expect(Math.max(...took)).toBeLessThan(1500);
});
