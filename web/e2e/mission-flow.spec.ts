/** A mission's procedure as a flow above the running board's rows (#2795; mockups
 *  `docs/mockups/mission-flow-2795/`), in a real browser, desktop and phone.
 *
 *  The flow is a picture of the steps read: columns by level on a desktop, top to bottom on a
 *  phone, one node per step with the word its row says, the rework rule as a dashed line with its
 *  text. Tapping a node goes to the step's row and sends nothing. The backend is mocked, in the
 *  shape of mission-steps.spec.ts.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { contrast } from "./measure";
import {
  MISSION,
  missionList,
  missionRow,
  mockMissions,
  openMissionRail,
} from "./mission-console";
import { TOUCH_FLOOR } from "./touchTarget";

const ID = "msn_flow";
const TITLE = "Apply: Data analyst, Example GmbH";
const KEY = "claude-api:9a41c0de-1111-4111-8111-2c7b2c7b2c7b";
const CWD = "/home/op/work/applications";
const HELD = "Ready, and waiting for you: you asked to be asked before it starts.";

function run(step: string, state: string, over: Record<string, unknown> = {}) {
  return {
    step_id: step,
    episode: 1,
    revision: 4,
    state,
    session_key: KEY,
    engine: "claude-api",
    model: "sonnet",
    effort: null,
    use_kind: "primary",
    alternate_index: null,
    use_reason: "",
    project_id: "p-synthetic01",
    cwd: CWD,
    authority: "operator",
    detail: null,
    created_at: 1_763_000_000,
    updated_at: 1_763_000_000,
    ended_at: null,
    specialist: { id: "reviewer", version: 3 },
    ...over,
  };
}

function step(
  id: string,
  title: string,
  after: string[],
  over: Record<string, unknown> = {},
) {
  return {
    id,
    title,
    actor: "agent",
    objective: id.split(".")[0],
    after,
    derived: "waiting",
    assignment: {
      specialist: { id: "reviewer", version: 3 },
      override: null,
      reason: "fits",
      alternates: [],
      notes: [],
    },
    cwd: CWD,
    can_start: false,
    why_not: "waiting for an earlier step",
    rework_edge: null,
    runs: [],
    ...over,
  };
}

type Step = ReturnType<typeof step>;

/** A running mission: the review runs in its second rework round. */
const RUNNING: Step[] = [
  step("o1.cv", "Tailor the CV", [], {
    derived: "done",
    why_not: null,
    runs: [run("o1.cv", "done", { episode: 2, ended_at: 1_763_000_400 })],
  }),
  step("o1.documents", "Assemble the documents", ["o1.cv"], {
    derived: "done",
    why_not: null,
  }),
  step("o1.review", "Review", ["o1.documents"], {
    derived: "ready",
    why_not: "already running",
    runs: [run("o1.review", "running", { episode: 2 })],
    rework: { round: 2, max_rounds: 3, exhausted: false, text: "rework 2 of 3" },
    rework_edge: { to: "o1.cv", when: "o1.review_ok", max_rounds: 3 },
  }),
  step("o1.send", "Send it", ["o1.review"], {
    actor: "operator",
    assignment: null,
    cwd: null,
    why_not: "the operator's step",
  }),
];

/** Held for the operator, waiting, and failed with the rounds used up; two objectives. */
const STATES: Step[] = [
  step("o1.plan", "Plan", [], { derived: "done", why_not: null }),
  step("o1.build", "Build", ["o1.plan"], {
    derived: "ready",
    why_not: null,
    held: true,
    hold_text: HELD,
  }),
  step("o1.check", "Check", ["o1.build"]),
  step("o2.draft", "Draft", [], { derived: "done", why_not: null }),
  step("o2.review", "Review", ["o2.draft"], {
    derived: "ready",
    why_not: null,
    runs: [
      run("o2.review", "failed", {
        episode: 4,
        session_key: null,
        detail: "the session ended without its evidence",
      }),
    ],
    rework: {
      round: 3,
      max_rounds: 3,
      exhausted: true,
      text: "rework used up: 3 of 3",
    },
    rework_edge: { to: "o2.draft", when: "o2.review_ok", max_rounds: 3 },
  }),
];
const OBJECTIVES = [
  { id: "o1", title: "Build the thing", after: [] },
  { id: "o2", title: "Write it up", after: ["o1"] },
];

async function stub(
  page: Page,
  steps: Step[],
  objectives?: typeof OBJECTIVES,
) {
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET" && r.url().includes("/api/missions/"))
      writes.push(new URL(r.url()).pathname);
  });
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "none",
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded: true,
      },
    }),
  );
  await page.route("**/api/projects**", (r) =>
    r.fulfill({ json: { projects: [] } }),
  );
  await page.route(/\/api\/pulse$/, (r) =>
    r.fulfill({ json: { cards: [], generated_at: 1, window_days: 3 } }),
  );
  await page.route("**/api/pulse/notifications", (r) =>
    r.fulfill({
      json: { notifications: [], unread: 0, uncertain: 0, settled: [] },
    }),
  );
  await page.route("**/api/templates**", (r) =>
    r.fulfill({ json: { templates: [] } }),
  );
  await mockMissions(page, {
    missions: () =>
      missionList([missionRow({ id: ID, title: TITLE, state: "running" })]),
  });
  await page.route(new RegExp(`/api/missions/${ID}(\\?.*)?$`), (r) =>
    r.fulfill({
      json: {
        ...MISSION,
        id: ID,
        title: TITLE,
        state: "running",
        events: [],
        events_next_seq: null,
      },
    }),
  );
  await page.route(`**/api/missions/${ID}/steps`, (r) =>
    r.fulfill({
      json: {
        mission_id: ID,
        mission_state: "running",
        revision: 4,
        concurrency: { open: 1, cap: 2 },
        budget: null,
        ...(objectives ? { objectives } : {}),
        steps,
      },
    }),
  );
  return writes;
}

async function open(page: Page) {
  await page.goto("/mission");
  await openMissionRail(page);
  await page
    .getByTestId("rail-mission")
    .filter({ hasText: TITLE })
    .first()
    .click();
  await expect(page.getByTestId("console-title")).toHaveText(TITLE);
  const board = page.getByTestId("mission-steps");
  await expect(board).toBeVisible();
  return board;
}

async function shot(page: Page, name: string, project: string) {
  const vp = page.viewportSize();
  if (vp) await page.setViewportSize({ width: vp.width, height: 2400 });
  await page.getByTestId("mission-steps").scrollIntoViewIfNeeded();
  await page
    .getByTestId("mission-steps")
    .screenshot({ path: `test-results/flow-${name}-${project}.png` });
}

async function box(loc: Locator) {
  const b = await loc.boundingBox();
  expect(b, "the element has no box").not.toBeNull();
  return b!;
}

/** Nothing in the flow passes the right edge, and neither the flow nor the page scrolls sideways. */
async function fits(page: Page, flow: Locator) {
  const width = page.viewportSize()!.width;
  for (const node of await flow.locator("[data-testid^='flow-node-']").all()) {
    const b = await box(node);
    expect(b.x + b.width).toBeLessThanOrEqual(width + 0.5);
  }
  for (const rule of await flow.getByTestId("flow-rule").all()) {
    const b = await box(rule);
    expect(b.x + b.width).toBeLessThanOrEqual(width + 0.5);
  }
  const over = await page.evaluate(() => {
    const doc = document.scrollingElement!;
    const el = document.querySelector<HTMLElement>(
      "[data-testid='mission-flow']",
    )!;
    return [doc.scrollWidth - doc.clientWidth, el.scrollWidth - el.clientWidth];
  });
  expect(over[0], "the page scrolls sideways").toBeLessThanOrEqual(0);
  expect(over[1], "the flow scrolls sideways").toBeLessThanOrEqual(0);
}

/** Every tap target of the flow holds the floor: each node's button, each session link. */
async function targets(flow: Locator) {
  const all = [
    ...(await flow.getByRole("button").all()),
    ...(await flow.getByRole("link").all()),
  ];
  expect(all.length).toBeGreaterThan(0);
  for (const t of all) {
    const b = await box(t);
    expect(b.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(b.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

/** The node title and the state word meet AA. */
async function readable(flow: Locator) {
  for (const id of ["flow-title", "flow-state"])
    for (const el of await flow.getByTestId(id).all())
      expect(
        await contrast(el),
        `${id}: ${await el.textContent()}`,
      ).toBeGreaterThanOrEqual(4.5);
}

test("a running mission: order, states, the rework rule and its round", async ({
  page,
}, info) => {
  const writes = await stub(page, RUNNING);
  const board = await open(page);
  const flow = board.getByTestId("mission-flow");
  await expect(flow).toBeVisible();
  await expect(flow.getByTestId("flow-rule")).toHaveText(
    "Rework to Tailor the CV when o1.review_ok is not met · max 3",
  );
  const review = flow.getByTestId("flow-node-o1.review");
  await expect(review.getByTestId("flow-state")).toHaveText("running");
  await expect(review.getByTestId("flow-rework")).toHaveText("rework 2 of 3");
  await expect(review.getByTestId("flow-run")).toHaveText(
    "reviewer v3 · episode 2",
  );
  await expect(
    review.getByRole("link", { name: "Open session" }),
  ).toHaveAttribute("href", /9a41c0de/);
  // Every node says the word its row says.
  for (const s of RUNNING)
    await expect(
      flow.getByTestId(`flow-node-${s.id}`).getByTestId("flow-state"),
    ).toHaveText(
      (await board
        .getByTestId(`step-${s.id}`)
        .getByTestId("step-state")
        .textContent()) ?? "",
    );
  // The order: left to right on a desktop, top to bottom on a phone.
  const boxes = [];
  for (const s of RUNNING)
    boxes.push(await box(flow.getByTestId(`flow-node-${s.id}`)));
  const phone = page.viewportSize()!.width <= 800;
  for (let i = 1; i < boxes.length; i++) {
    if (phone) {
      expect(boxes[i].y).toBeGreaterThan(boxes[i - 1].y + boxes[i - 1].height);
      expect(Math.abs(boxes[i].x - boxes[0].x)).toBeLessThan(1);
    } else {
      expect(boxes[i].x).toBeGreaterThan(boxes[i - 1].x + boxes[i - 1].width);
      expect(Math.abs(boxes[i].y - boxes[0].y)).toBeLessThan(1);
    }
  }
  if (!phone) {
    // The dashed line spans from the step the rule sends work back to, to the step that has it.
    const rule = await box(flow.getByTestId("flow-rule"));
    expect(rule.x).toBeLessThanOrEqual(boxes[0].x + 1);
    expect(rule.x + rule.width).toBeGreaterThanOrEqual(
      boxes[2].x + boxes[2].width - 1,
    );
    expect(rule.x + rule.width).toBeLessThan(boxes[3].x);
  }
  await fits(page, flow);
  await targets(flow);
  await readable(flow);
  expect(
    (await box(board.getByTestId("flow-toggle"))).height,
  ).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await shot(page, "running", info.project.name);
  // A tap goes to the step's row, and sends nothing.
  const sent = writes.length;
  await flow.getByRole("button", { name: "Review, running" }).click();
  const row = board.getByTestId("step-o1.review");
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();
  expect(writes).toHaveLength(sent);
  // Hide flow leaves the rows; Show flow brings the picture back.
  await board.getByRole("button", { name: "Hide flow" }).click();
  await expect(flow).toHaveCount(0);
  await expect(row).toBeVisible();
  await board.getByRole("button", { name: "Show flow" }).click();
  await expect(flow).toBeVisible();
});

test("held and failed steps carry the warning edge and their reason", async ({
  page,
}, info) => {
  await stub(page, STATES, OBJECTIVES);
  const board = await open(page);
  const flow = board.getByTestId("mission-flow");
  await expect(flow.getByTestId("flow-objective")).toHaveText([
    "Objective 1 · Build the thing",
    "Objective 2 · Write it up after Objective 1",
  ]);
  const held = flow.getByTestId("flow-node-o1.build");
  await expect(held.getByTestId("flow-state")).toHaveText("held");
  await expect(held.getByTestId("flow-why")).toHaveText(HELD);
  const failed = flow.getByTestId("flow-node-o2.review");
  await expect(failed.getByTestId("flow-state")).toHaveText("failed");
  await expect(failed.getByTestId("flow-rework")).toHaveText(
    "rework used up: 3 of 3",
  );
  await expect(failed.getByTestId("flow-why")).toHaveText(
    "the session ended without its evidence",
  );
  await expect(flow.getByTestId("flow-node-o1.check")).toContainText(
    "Waits for o1.build.",
  );
  await expect(flow.getByTestId("flow-rule")).toHaveText(
    "Rework to Draft when o2.review_ok is not met · max 3",
  );
  // The warning edge is the row's own: the same colour, three pixels wide, never colour alone.
  const edge = (loc: Locator) =>
    loc.evaluate((el) => {
      const cs = getComputedStyle(el);
      return [cs.borderLeftWidth, cs.borderLeftColor];
    });
  const rowEdge = await edge(board.getByTestId("step-o2.review"));
  expect(rowEdge[0]).toBe("3px");
  expect(await edge(failed)).toEqual(rowEdge);
  expect(await edge(held)).toEqual(rowEdge);
  expect((await edge(flow.getByTestId("flow-node-o1.plan")))[0]).toBe("1px");
  await fits(page, flow);
  await targets(flow);
  await readable(flow);
  await shot(page, "states", info.project.name);
});

test("at 390 px the flow runs top to bottom and nothing scrolls sideways", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "mobile", "a phone's width, on the phone project");
  await page.setViewportSize({ width: 390, height: 844 });
  await stub(page, RUNNING);
  const board = await open(page);
  const flow = board.getByTestId("mission-flow");
  await expect(flow).toBeVisible();
  let last = await box(flow.getByTestId("flow-rule"));
  for (const s of RUNNING) {
    const b = await box(flow.getByTestId(`flow-node-${s.id}`));
    expect(b.y).toBeGreaterThanOrEqual(last.y + last.height);
    expect(b.x + b.width).toBeLessThanOrEqual(390.5);
    last = b;
  }
  await fits(page, flow);
  await targets(flow);
  await readable(flow);
  await shot(page, "390", info.project.name);
});

test("one step: no flow and no button", async ({ page }) => {
  await stub(page, [
    step("o1.only", "Do the thing", [], { derived: "ready", why_not: null }),
  ]);
  const board = await open(page);
  await expect(board.getByTestId("step-o1.only")).toBeVisible();
  await expect(board.getByTestId("mission-flow")).toHaveCount(0);
  await expect(board.getByTestId("flow-toggle")).toHaveCount(0);
});
