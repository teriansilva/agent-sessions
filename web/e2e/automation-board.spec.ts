/** An automation edited on its own flow (#3033): another start or action from the parts, undone like
 *  any change, one review before anything is saved, and what a refused save leaves behind. */
import { expect, test, type Page } from "@playwright/test";
import { automationBoardPath, automationFlowPath } from "../src/lib/routes";
import type { ChangeItem, SaveRequest } from "../src/types/flowChanges";
import type { FlowNode, FlowNodes } from "../src/types/flowNodes";
import { automation, mockAutomations } from "./automations";
import { answer, type Json } from "./flowFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const part = (type: string, label: string, over: Partial<FlowNode>): FlowNode => ({
  type, source: type.split(":")[0], group: "starts", label, op: null, detail: "", now: ["start"], later: [],
  ready: true, reason: null, step: null, ...over,
});
const NODES: FlowNodes = {
  project_id: null,
  sources: ["start", "action"].map((id) => ({ id, ok: true, reason: null, total: 2 })),
  nodes: [
    part("start:schedule", "Schedule", { op: "schedule" }),
    part("start:manual", "By hand", { op: "manual" }),
    part("action:tell_hq", "Tell HQ", { group: "battlelab", now: ["effect"], saves_as: { action: "tell_hq" } }),
    part("action:send_message", "Send a message", {
      group: "messaging", now: ["effect"], ready: false, reason: "needs_setup", detail: "needs Telegram",
      fix: { page: "settings", id: "ai-hq" }, saves_as: { action: "send_message" },
    }),
  ],
};
const PLAY = {
  kind: "plugin", plugin: "run_playbook", version: 1,
  inputs: { project_id: "p1", flow_id: "main", team: { "o1.fix": { id: "fixer", version: 1 } }, start: "approval" },
};

async function open(page: Page) {
  const row = automation({ name: "Fix review findings", trigger: { kind: "manual" }, action: PLAY }) as Json;
  await mockAutomations(page, { automations: [row] });
  const server = { row, saves: [] as SaveRequest[], state: "saved" as ChangeItem["state"], moved: false, drop: false };
  await page.route(/\/api\/automations\/a1$/, (r) =>
    r.request().method() === "GET" ? r.fulfill({ json: server.row }) : r.fallback(),
  );
  await page.route(/\/api\/automations\/a1\/flow(\?.*)?$/, (r) => {
    const plan = answer(null) as { automation: Json };
    const plays = (server.row.action as Json).kind === "plugin";
    return r.fulfill({
      json: {
        ...plan,
        automation: {
          ...plan.automation,
          name: server.row.name,
          trigger: server.row.trigger,
          ...(plays ? {} : { action: { kind: "tell_hq", id: "tell_hq", label: "Tell HQ" } }),
          blocks: plays ? [{ kind: "playbook", id: "fix-and-review", name: "Fix and review" }] : [],
        },
        ...(plays ? {} : { steps: [], objectives: [] }),
      },
    });
  });
  await page.route("**/api/flows/nodes**", (r) => r.fulfill({ json: NODES }));
  const items = (d: Pick<SaveRequest, "automations">, state: ChangeItem["state"]): ChangeItem[] =>
    d.automations.map((a) => ({
      kind: "automation", op: a.op, ref: "a1", id: "a1", state, why: "", enabled: true, widened: [], ask: false,
      forced_off: false, name: (a as unknown as { config: { name: string } }).config.name, lines: ["Only when you press Run now"],
    }));
  await page.route("**/api/flows/changes/review", (r) => {
    const d = r.request().postDataJSON() as SaveRequest;
    const state = server.moved && (d.automations[0] as { revision: number }).revision === 1 ? "changed" : "open";
    return r.fulfill({ json: { digest: "d1", items: items(d, state), held: [], projects: [] } });
  });
  await page.route("**/api/flows/changes", (r) => {
    const d = r.request().postDataJSON() as SaveRequest;
    server.saves.push(d);
    const saved = server.state === "saved";
    if (saved) {
      const { config } = d.automations[0] as unknown as { config: Json };
      server.row = { ...server.row, ...config, revision: (server.row.revision as number) + 1 };
    }
    if (server.drop) {
      server.drop = false;
      return r.abort();
    }
    const out = items(d, server.state).map((i) => (saved ? i : { ...i, why: "the store is busy" }));
    return r.fulfill({ json: { saved, items: out, held: [], projects: [] } });
  });
  await page.goto(automationBoardPath("a1"));
  await expect(page.getByTestId("board-panel")).toBeVisible();
  return server;
}
const panel = (page: Page) => page.getByTestId("board-panel");
const node = (page: Page, id: string) => page.locator(`[data-testid=flow-part][data-node='${id}'], [data-testid=flow-row][data-node='${id}']`);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
/** From the parts beside the canvas, or from the sheet where there is no room for them. */
async function add(page: Page, name: string) {
  const sheet = button(page, "Change start or action");
  if (await sheet.isVisible()) await sheet.click();
  await page.getByRole("button", { name: `Add ${name}`, exact: true }).click();
}
async function save(page: Page) {
  await button(page, "Save automation").click();
  await button(page, "Save 1 change").click();
}

test("Edit on the flow opens it for changes", async ({ page }) => {
  await open(page);
  await page.goto(automationFlowPath("a1"));
  await page.getByTestId("automation-flow").getByRole("link", { name: "Edit", exact: true }).click();
  await expect(panel(page).getByLabel("Name", { exact: true })).toHaveValue("Fix review findings");
  await expect(node(page, "step:o1.review")).toHaveCount(1);
});

test("another start keeps the steps, is undone, and is saved after one review", async ({ page }) => {
  const server = await open(page);
  await expect(button(page, "Save automation")).toBeDisabled();
  await add(page, "On a schedule");
  await expect(node(page, "flow:start")).toContainText("Schedule");
  await expect(node(page, "step:o1.review")).toHaveCount(1);
  await button(page, "Undo").click();
  await expect(node(page, "flow:start")).toContainText("Manual");
  await button(page, "Redo").click();
  await panel(page).getByLabel("Name", { exact: true }).fill("Every morning");
  await button(page, "Save automation").click();
  await expect(page.getByTestId("changes-review")).toContainText("Automation: Every morning");
  expect(server.saves).toHaveLength(0);
  await button(page, "Save 1 change").click();
  await expect(page.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  expect(server.saves).toHaveLength(1);
  // The whole automation is sent, and what was not touched is as it was.
  expect(server.saves[0]).toMatchObject({
    playbook: null,
    automations: [{ op: "change", id: "a1", revision: 1, config: { name: "Every morning", trigger: { kind: "schedule" }, action: PLAY } }],
  });
  await expect(button(page, "Save automation")).toBeDisabled();
});

test("another action takes the steps away, and is not saved before it is finished", async ({ page }) => {
  const server = await open(page);
  await add(page, "Tell HQ");
  await expect(node(page, "flow:action")).toContainText("Tell HQ");
  await expect(node(page, "step:o1.review")).toHaveCount(0);
  await button(page, "Save automation").click();
  await expect(page.getByRole("alert")).toContainText("Write the message");
  expect(server.saves).toHaveLength(0);
  await panel(page).locator("textarea").first().fill("Good morning");
  await save(page);
  await expect(page.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  expect(server.saves[0].automations).toMatchObject([{ config: { action: { kind: "tell_hq", message: { text: "Good morning" } } } }]);
});

test("a part is dropped onto the canvas", async ({ page, isMobile }) => {
  test.skip(isMobile, "a phone has no parts beside the canvas");
  await open(page);
  await page.getByTestId("node-palette").locator("[draggable=true]", { hasText: "Tell HQ" }).dragTo(page.getByTestId("flow-canvas"));
  await expect(node(page, "flow:action")).toContainText("Tell HQ");
});

test("a refused save says so, and the change is still there", async ({ page }) => {
  const server = await open(page);
  server.state = "failed";
  await panel(page).getByLabel("Name", { exact: true }).fill("Every morning");
  await save(page);
  await expect(page.getByRole("dialog")).toContainText("the store is busy");
  await button(page, "Back to the canvas").click();
  await expect(panel(page).getByLabel("Name", { exact: true })).toHaveValue("Every morning");
  await expect(button(page, "Save automation")).toBeEnabled();
});

test("changed somewhere else: the operator chooses, and nothing is overwritten unseen", async ({ page }) => {
  const server = await open(page);
  await panel(page).getByLabel("Name", { exact: true }).fill("Mine");
  server.moved = true;
  server.row = { ...server.row, name: "Theirs", revision: 2 };
  await button(page, "Save automation").click();
  await expect(page.getByTestId("changes-review")).toContainText("changed somewhere else");
  await button(page, "Back to the canvas").click();
  await expect(page.getByTestId("board-stale")).toBeVisible();
  await expect(button(page, "Save automation")).toBeDisabled();
  await button(page, "Keep my version").click();
  await save(page);
  await expect(page.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  expect(server.saves[0].automations).toMatchObject([{ revision: 2, config: { name: "Mine" } }]);
});

test("a save without an answer is finished first, and later edits stay", async ({ page }) => {
  const server = await open(page);
  const name = panel(page).getByLabel("Name", { exact: true });
  await name.fill("First");
  server.drop = true;
  await save(page);
  await expect(page.getByTestId("changes-unanswered")).toBeVisible();
  await button(page, "Back to the canvas").click();
  await expect(page.getByRole("status").filter({ hasText: "The last save got no answer yet." })).toBeVisible();
  // Set back, it is still not settled: leaving asks.
  await name.fill("Fix review findings");
  await page.getByRole("link", { name: "Show the flow", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Leave without saving?");
  await button(page, "Cancel").click();
  await name.fill("Second");
  await button(page, "Save automation").click();
  await button(page, "Finish the save").click();
  await expect(page.getByTestId("changes-unanswered")).toHaveCount(0);
  expect(server.saves[1]).toEqual(server.saves[0]);
  await expect(name).toHaveValue("Second");
  await expect(button(page, "Save automation")).toBeEnabled();
});

test("unsaved changes are not lost by leaving", async ({ page }) => {
  await open(page);
  await panel(page).getByLabel("Name", { exact: true }).fill("Mine");
  await page.getByRole("link", { name: "Show the flow", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Leave without saving?");
  await button(page, "Cancel").click();
  await expect(panel(page).getByLabel("Name", { exact: true })).toHaveValue("Mine");
});

test("it fits, with controls a finger can hit", async ({ page, isMobile }) => {
  await open(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  if (!isMobile) return;
  const change = page.getByTestId("flow-list").getByRole("button", { name: "Change", exact: true });
  await expect(change).toHaveCount(2);
  for (const b of [change.last(), button(page, "Save automation"), button(page, "Change start or action")])
    expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await change.last().click();
  await expect(panel(page).getByRole("heading", { name: "What it does", exact: true })).toBeFocused();
});
