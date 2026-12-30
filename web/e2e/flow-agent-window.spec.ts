/** A step's agent beside its step (#3004): a window on the flow's canvas, a sheet on a phone. The
 *  flow and the API sessions are mocked in the server's shape; what a running mission keeps when
 *  the operator types, stops or answers is pinned in `tests/test_session_driver.py`. */
import { expect, test, type Page } from "@playwright/test";

import { automationFlowPath } from "../src/lib/routes";
import { agentRun, answer, RAN, step, stub } from "./flowFixture";
import { meetsAA } from "./measure";
import { storeMotionChoice } from "./nightjarShell";
import { mockRoster } from "./roster";

type Json = Record<string, unknown>;
const key = (n: number) => `claude-api:9a41c0de-1111-4111-8111-${String(n).padStart(12, "0")}`;
const TURN = "11111111-2222-4333-8444-555555555555";
const LAYOUT = "tr-overview-workspace";

interface Fake {
  over: Record<string, Json>;
  /** Every write, as `<sub>` with its session. */
  writes: { key: string; sub: string; body: Json }[];
}

/** Any API session by its key: idle with one finished turn, unless `over` says otherwise. */
async function sessions(page: Page): Promise<Fake> {
  const fake: Fake = { over: {}, writes: [] };
  // Without the roster the page can't know that these are API sessions.
  await mockRoster(page, {
    overrides: {
      "claude-api": {
        present: true,
        supports_new: true,
        api: { kind: "claude-stream-json", source: "claude", unavailable_reason: null, can_bypass: true },
      },
    },
  });
  const url = /\/api\/structured\/sessions\/(claude-api(?::|%3A)[0-9a-f-]+)(\/[a-z]+)?(\?.*)?$/;
  await page.route(url, async (r) => {
    const m = r.request().url().match(url)!;
    const [k, sub] = [decodeURIComponent(m[1]), m[2] ?? ""];
    const state: Json = {
      session_key: k,
      revision: 4,
      event_cursor: 4,
      cwd: "/repo",
      state: "idle",
      active_turn: null,
      model_requested: null,
      model_effective: "claude-opus-5-6",
      turns: [turn({ state: "completed", reply: `Reply of ${k.slice(-4)}` })],
      omitted_turns: 0,
      history_before: null,
      pending_requests: [],
      native: { native_id: "n1", worker: "w1", background_active: false },
      read_only: null,
      ...fake.over[k],
    };
    if (r.request().method() !== "GET") {
      const body = r.request().postDataJSON() as Json;
      fake.writes.push({ key: k, sub, body });
      if (sub === "/decisions") fake.over[k] = { revision: 9, event_cursor: 9 };
      return r.fulfill({ json: { state: "queued", revision: state.revision, decision: body.decision } });
    }
    if (sub === "/events")
      return r.fulfill({ json: { session_key: k, revision: state.revision, next_cursor: state.revision, events: [] } });
    return sub ? r.fulfill({ status: 404, json: { detail: "not mocked" } }) : r.fulfill({ json: state });
  });
  return fake;
}
const turn = (over: Json = {}): Json => ({
  kind: "operator",
  turn_id: TURN,
  operation_id: TURN,
  state: "running",
  text: "Fix the finding.",
  ts: 1_790_000_000,
  reply: "",
  text_truncated: false,
  reply_truncated: false,
  reason: null,
  tools: [],
  tools_truncated: false,
  attachments: [],
  context: {},
  ...over,
});
const ASKS: Json = {
  state: "awaiting_approval",
  active_turn: TURN,
  turns: [turn({ state: "awaiting_approval" })],
  pending_requests: [
    {
      request_id: "7",
      turn_id: TURN,
      kind: "command",
      choices: ["approve", "reject"],
      complete: true,
      payload_digest: "3b0e9d2aa41c",
      payload: { command: "npm test", cwd: "/repo" },
    },
  ],
};

/** Three steps, each with its own agent. */
const THREE = [
  { ...RAN[0], runs: [agentRun("o1.fix", "done", key(1))] },
  { ...RAN[1], runs: [agentRun("o1.review", "running", key(2))] },
  step("o1.merge", "Merge it", ["o1.review"], { derived: "ready", runs: [agentRun("o1.merge", "running", key(3))] }),
];
async function openFlow(page: Page, over: Json = { steps: THREE }) {
  await stub(page, over, {});
  const fake = await sessions(page);
  await page.goto(automationFlowPath("a1", "run-1"));
  await expect(page.getByTestId("flow-run")).toBeVisible();
  return fake;
}
/** The session's row, whose folder Files needs, and a folder with one file. */
async function folder(page: Page) {
  const now = Math.floor(Date.now() / 1000);
  await page.route(/\/api\/sessions\/claude-api(?::|%3A)[0-9a-f-]+$/, (r) => {
    const uuid = r.request().url().match(/[0-9a-f-]+$/)![0];
    const project = { kind: "project", id: "p1", name: "proj", color: "" };
    return r.fulfill({
      json: { id: `claude-api:${uuid}`, engine: "claude-api", uuid, short_uuid: uuid.slice(0, 8), cwd: "/repo", project, last_mtime: now, first_user_message: "", title: "Fix", sticky: false, archived: false, ai_summary: "" },
    });
  });
  await page.route("**/api/files/capabilities**", (r) => r.fulfill({ json: { ok: true, reason: "" } }));
  await page.route("**/api/files/list**", (r) =>
    r.fulfill({
      json: { path: "/repo", parent: null, root: "/repo", entries: [{ name: "app.py", path: "/repo/app.py", kind: "file", size: 9, mtime: now }], total: 1, complete: true, truncated: false },
    }),
  );
}
/** Files in the sheet: shows the session's folder. Over the pane, Escape closes it alone; docked
 *  beside it, Escape is the sheet's and Files has its own button. */
async function browseFiles(page: Page, docked = false) {
  const sheet = page.getByTestId("flow-agent-sheet");
  const files = page.getByRole("button", { name: "Browse session files" }).or(page.getByRole("menuitem", { name: "Browse session files" }));
  const more = sheet.getByRole("button", { name: "Actions for this session" });
  await expect(files.or(more).first()).toBeVisible();
  if (!(await files.count())) await more.click();
  await files.click();
  const panel = sheet.locator("[data-file-panel]");
  await expect(panel).toContainText("app.py");
  await expect(sheet.locator("[data-mode]")).toHaveAttribute("data-mode", docked ? "dock" : "sheet");
  if (docked) await files.click();
  else await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(sheet).toBeVisible();
}
const part = (page: Page, id: string) => page.locator(`[data-testid=flow-part][data-node='step:${id}']`);
const row = (page: Page, id: string) => page.locator(`[data-testid=flow-row][data-node='step:${id}']`);
const windowOf = (page: Page, n: number) => page.locator(`[data-session-window='${key(n)}']`);
const message = (page: Page, n: number) => windowOf(page, n).getByRole("textbox", { name: /^Message / });
/** From the list, which reaches every step whatever a window covers. */
async function openFromList(page: Page, id: string) {
  await page.getByRole("button", { name: "List", exact: true }).click();
  await row(page, id).getByTestId("flow-open-agent").click();
}
const showRun = (page: Page, run: string) => page.getByTestId("flow-run").selectOption(run);

test.describe("on a desktop", () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring form
  test.beforeEach(({}, info) => {
    test.skip(info.project.name === "mobile", "a phone opens the sheet");
  });

  for (const theme of ["dark", "light"])
    test(`the agent opens beside its step, joined to it, in ${theme}`, async ({ page }, info) => {
      await page.addInitScript((v) => localStorage.setItem("tr-theme", v), theme);
      await openFlow(page);
      await part(page, "o1.review").click();
      await page.getByTestId("flow-facts").getByTestId("flow-open-agent").click();
      await expect(windowOf(page, 2)).toContainText("Reply of 0002");
      await expect(page.locator(`[data-tether='${key(2)}']`)).toHaveCount(1);
      const [s, w, c] = await Promise.all(
        [part(page, "o1.review"), windowOf(page, 2), page.getByTestId("flow-canvas")].map(async (l) => (await l.boundingBox())!),
      );
      // Beside it: the step stays readable, and the window is inside the canvas.
      expect(w.x).toBeGreaterThanOrEqual(s.x + s.width);
      expect(w.x + w.width).toBeLessThanOrEqual(c.x + c.width + 1);
      expect(w.y + w.height).toBeLessThanOrEqual(c.y + c.height + 1);
      await info.attach(`window-${theme}`, { body: await page.screenshot(), contentType: "image/png" });
    });

  test("what is typed survives a refresh, the list and another run, and is sent once", async ({ page }) => {
    let reads = 0;
    const fake = await openFlow(page);
    page.on("response", (r) => {
      if (/\/flow\?run=/.test(r.url())) reads += 1;
    });
    await openFromList(page, "o1.review");
    // Opening from the list goes to the canvas, where the window is.
    await expect(page.getByTestId("flow-canvas")).toBeVisible();
    await message(page, 2).fill("Look at the login too.");
    await windowOf(page, 2).evaluate((el) => ((el as unknown as { kept: boolean }).kept = true));
    const before = reads;
    await expect.poll(() => reads, { timeout: 15_000 }).toBeGreaterThan(before);
    await page.getByRole("button", { name: "List", exact: true }).click();
    await expect(windowOf(page, 2)).toBeHidden();
    await page.getByRole("button", { name: "Canvas", exact: true }).click();
    await expect(windowOf(page, 2)).toBeVisible();
    // The plan has no agent: the window stays, without a line.
    await showRun(page, "");
    await expect(page.getByTestId("flow-part")).toHaveCount(6);
    await expect(page.getByTestId("flow-state")).toHaveCount(0);
    await expect(page.locator("[data-tether]")).toHaveCount(0);
    await expect(message(page, 2)).toHaveValue("Look at the login too.");
    await showRun(page, "run-1");
    await expect(page.locator("[data-tether]")).toHaveCount(1);
    expect(await windowOf(page, 2).evaluate((el) => (el as unknown as { kept?: boolean }).kept)).toBe(true);
    await windowOf(page, 2).getByRole("button", { name: /^Send/ }).first().click();
    await expect.poll(() => fake.writes.map((w) => [w.key, w.sub, w.body.text])).toEqual([[key(2), "/turns", "Look at the login too."]]);
  });

  test("a permission prompt is answered in the window", async ({ page }) => {
    const fake = await openFlow(page);
    fake.over[key(2)] = ASKS;
    await openFromList(page, "o1.review");
    await windowOf(page, 2).getByRole("button", { name: /^(Approve|Allow) once/i }).click();
    await expect.poll(() => fake.writes.map((w) => [w.sub, w.body.request_id, w.body.decision])).toEqual([["/decisions", "7", "approve"]]);
  });

  test("a session opens once; at the most windows a further one is refused and none is closed", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("tr-overview-window-cap", "2"));
    await openFlow(page);
    await openFromList(page, "o1.fix");
    await openFromList(page, "o1.review");
    await expect(page.locator("[data-session-window]")).toHaveCount(2);
    await openFromList(page, "o1.fix");
    await expect(windowOf(page, 1)).toHaveAttribute("data-focused", "true");
    await expect(page.locator("[data-session-window]")).toHaveCount(2);
    await openFromList(page, "o1.merge");
    const refused = page.getByTestId("flow-refused");
    await expect(refused).toContainText("2 windows are open");
    await expect(refused.getByRole("link", { name: "Full session" })).toHaveAttribute("href", /000000000003$/);
    await expect(page.locator("[data-session-window]")).toHaveCount(2);
  });

  test("a new round leaves the open window on its session and offers the new one", async ({ page }) => {
    await openFlow(page);
    await openFromList(page, "o1.review");
    await message(page, 2).fill("Still typing.");
    await page.route(/\/api\/automations\/a1\/flow\?run=/, (r) => {
      const runs = [agentRun("o1.review", "done", key(2)), { ...agentRun("o1.review", "running", key(4)), episode: 2 }];
      return r.fulfill({ json: answer("run-1", { steps: [THREE[0], { ...THREE[1], runs }, THREE[2]] }) });
    });
    const moved = page.getByTestId("flow-moved");
    await expect(moved).toContainText("The step went on in round 2.", { timeout: 15_000 });
    await expect(message(page, 2)).toHaveValue("Still typing.");
    await moved.getByRole("button", { name: "Open round 2" }).click();
    await expect(windowOf(page, 4)).toContainText("Reply of 0004");
    await expect(windowOf(page, 2)).toHaveCount(1);
    await expect(moved).toHaveCount(0);
  });

  test("closing gives the focus back to the step, and the map's layout is untouched", async ({ page }) => {
    const layout = JSON.stringify([{ key: "claude:p1", engine: "claude", id: "p1", title: "On the map", x: 20, y: 60, w: 580, h: 340, z: 1 }]);
    await page.addInitScript(([k, v]) => localStorage.setItem(k, v), [LAYOUT, layout]);
    await openFlow(page);
    await openFromList(page, "o1.review");
    await message(page, 2).fill("x");
    await windowOf(page, 2).locator("[data-window-close]").click();
    await expect(windowOf(page, 2)).toHaveCount(0);
    await expect(part(page, "o1.review")).toBeFocused();
    // Past the map's debounced write.
    await page.waitForTimeout(1_000);
    expect(await page.evaluate((k) => localStorage.getItem(k), LAYOUT)).toBe(layout);
  });

  test("where no window fits the agent opens as a sheet, with its files", async ({ page }) => {
    await openFlow(page);
    // As narrow as something docked beside the canvas can make it.
    await page.addStyleTag({ content: "[data-testid=flow-canvas] { width: 500px; }" });
    await expect.poll(async () => (await page.getByTestId("flow-canvas").boundingBox())!.width).toBe(500);
    await folder(page);
    await openFromList(page, "o1.review");
    await expect(page.getByTestId("flow-agent-sheet")).toContainText("Reply of 0002");
    await expect(page.locator("[data-session-window]")).toHaveCount(0);
    await browseFiles(page, true);
    // The button in the list went with the list: Escape still leaves the page usable.
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("flow-agent-sheet")).toHaveCount(0);
    await expect(page.getByTestId("flow-canvas")).toBeVisible();
  });

  test("60 steps and 4 agents: a pan, a zoom and a refresh render no agent's pane", async ({ page }) => {
    test.setTimeout(90_000);
    await storeMotionChoice(page, "off");
    const steps = Array.from({ length: 60 }, (_, i) => {
      const id = `o1.s${i}`;
      return step(id, `Step ${i}`, i < 10 ? [] : [`o1.s${i - 10}`], i < 4 ? { derived: "ready", runs: [agentRun(id, "running", key(i + 1))] } : {});
    });
    let served = 0;
    await openFlow(page, { steps });
    page.on("response", (r) => {
      if (/\/flow\?run=/.test(r.url())) served += 1;
    });
    await expect(page.getByTestId("flow-part")).toHaveCount(63);
    const alone = await pan(page);
    for (let i = 0; i < 4; i++) {
      await openFromList(page, `o1.s${i}`);
      await expect(windowOf(page, i + 1)).toContainText(`Reply of 000${i + 1}`);
    }
    await page.waitForTimeout(1_000);
    await renders(page);
    const four = await pan(page);
    expect(await renders(page), "renders on a pan").toBe(0);
    await page.getByRole("button", { name: "Zoom out", exact: true }).click();
    await page.waitForTimeout(400);
    expect(await renders(page), "renders on a zoom").toBe(0);
    const before = served;
    await expect.poll(() => served, { timeout: 15_000 }).toBeGreaterThan(before);
    await page.waitForTimeout(300);
    expect(await renders(page), "renders on a refresh").toBe(0);
    // The meter sees a render at all.
    await windowOf(page, 1).evaluate((el) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await expect.poll(() => renders(page)).toBeGreaterThan(0);
    // The time budget (#3004) is printed, not asserted: a shared runner draws without a GPU.
    console.log(`flow-pan-ms alone ${JSON.stringify(alone)} four-agents ${JSON.stringify(four)}`);
  });
});

/** Drag the empty canvas for 60 moves: frame times and the main thread's work per frame. */
async function pan(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const busy = async () => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration")!.value;
  const view = page.locator(".react-flow__viewport");
  const from = await view.getAttribute("style");
  const at = await page.getByTestId("flow-canvas").evaluate((el) => {
    const r = el.getBoundingClientRect();
    for (let y = r.bottom - 12; y > r.top; y -= 12)
      for (let x = r.left + 12; x < r.right; x += 12)
        if (y < innerHeight && document.elementFromPoint(x, y)?.classList.contains("react-flow__pane")) return { x, y };
    throw new Error("no empty canvas");
  });
  // Named for this spec: d3, which pans the canvas, keeps its own listeners in `window.__on`.
  await page.evaluate(() => {
    const meter = { times: [] as number[], running: true };
    (window as unknown as { __flowFrames: typeof meter }).__flowFrames = meter;
    const tick = (t: number) => {
      meter.times.push(t);
      if (meter.running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const started = await busy();
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  for (let i = 1; i <= 60; i++) await page.mouse.move(at.x + i * 3, at.y - i);
  await page.mouse.up();
  const spent = (await busy()) - started;
  const frames = await page.evaluate(() => {
    const meter = (window as unknown as { __flowFrames: { times: number[]; running: boolean } }).__flowFrames;
    meter.running = false;
    return meter.times.slice(1).map((t, i) => t - meter.times[i]);
  });
  await expect(view, "the canvas moved").not.toHaveAttribute("style", from!);
  frames.sort((x, y) => x - y);
  return { p95: +frames[Math.floor(frames.length * 0.95)].toFixed(1), main: +((spent * 1000) / frames.length).toFixed(2), frames: frames.length };
}

/** Renders of the open windows since the last call: a memo that bails out keeps its props object,
 *  so a new one on a window's fiber is a render (the map's own meter, `map-window-perf.spec.ts`). */
const renders = (page: Page) =>
  page.evaluate(() => {
    type Fiber = { tag: number; return: Fiber | null; memoizedProps: object; alternate: Fiber | null };
    const w = window as unknown as { __seen?: WeakSet<object> };
    w.__seen ??= new WeakSet();
    let n = 0;
    for (const el of document.querySelectorAll("[data-session-window]")) {
      const k = Object.keys(el).find((x) => x.startsWith("__reactFiber$"))!;
      let f: Fiber | null = (el as unknown as Record<string, Fiber>)[k].return;
      while (f && ![0, 14, 15].includes(f.tag)) f = f.return;
      for (const p of [f?.memoizedProps, f?.alternate?.memoizedProps]) {
        if (!p || w.__seen.has(p)) continue;
        w.__seen.add(p);
        n += 1;
      }
    }
    return n;
  });

test("on a phone the agent opens as a sheet, and closing it returns to its row", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "a desktop opens a window");
  const fake = await openFlow(page);
  await folder(page);
  const open = row(page, "o1.review").getByTestId("flow-open-agent");
  await open.click();
  const sheet = page.getByTestId("flow-agent-sheet");
  await expect(sheet).toContainText("Reply of 0002");
  const [box, view] = [(await sheet.boundingBox())!, page.viewportSize()!];
  expect([box.x, box.y, box.width]).toEqual([0, 0, view.width]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  await meetsAA(sheet.getByRole("heading").first());
  await info.attach("sheet", { body: await page.screenshot(), contentType: "image/png" });
  await sheet.getByRole("textbox", { name: /^Message / }).fill("From the phone.");
  await sheet.getByRole("button", { name: /^Send/ }).first().click();
  await expect.poll(() => fake.writes.map((w) => w.sub)).toEqual(["/turns"]);
  await browseFiles(page);
  await sheet.getByRole("button", { name: "Close", exact: true }).first().click();
  await expect(sheet).toHaveCount(0);
  await expect(open).toBeFocused();
});
