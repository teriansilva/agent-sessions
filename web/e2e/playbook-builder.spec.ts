/** Building a playbook on the canvas (#3013): parts dropped, pulled and picked, several steps at
 *  once, Undo, and where the steps lie. Nothing reaches the playbook before Save. */
import { expect, test, type Page } from "@playwright/test";
import type { Flow } from "../src/components/playbooks/playbookDraft";
import { PLAYBOOKS_PATH, playbookEditPath } from "../src/lib/routes";
import { addPart, selectStep, setup, twoSteps } from "./playbookEditor";
import { TOUCH_FLOOR } from "./touchTarget";

const LAYOUT = "team-flow/main";
const book = (): Flow => ({
  format: 5,
  title: "Main flow",
  steps: [
    { id: "build", title: "Build", actor: { kind: "operator" }, checklist: [{ key: "built", title: "Built", probe: "supervisor_judged" }] },
    { id: "check", title: "Check", actor: { kind: "operator" }, after: ["build"], checklist: [{ key: "checked", title: "Checked", probe: "supervisor_judged" }] },
  ],
});
const nodes = (page: Page) => page.locator(".react-flow__node");
const node = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
const where = (page: Page) =>
  nodes(page).evaluateAll((els) => els.map((e) => [(e as HTMLElement).dataset.id, (e as HTMLElement).style.transform]));

async function open(page: Page, options: Parameters<typeof setup>[1] = {}) {
  const mocks = await setup(page, { format: 5, flow: book(), ...options });
  await page.goto(playbookEditPath("team-flow"));
  await expect(nodes(page).first()).toBeVisible();
  return mocks;
}
async function drag(page: Page, id: string, dx: number, dy: number) {
  const box = (await node(page, id).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + dx, box.y + 12 + dy, { steps: 8 });
  await page.mouse.up();
}

test("a specialist dropped on the canvas and an arrow pulled into empty space become steps", async ({ page, isMobile }) => {
  test.skip(isMobile, "The phone has the parts in a sheet, tested below");
  const { calls } = await open(page);
  await page
    .locator('[data-part="specialist:reviewer"]')
    .dragTo(page.getByTestId("playbook-flowchart"), { targetPosition: { x: 200, y: 200 } });
  await expect(nodes(page)).toHaveCount(3);
  await expect(page.getByLabel("Step title", { exact: true })).toHaveValue("Reviewer");
  await page.getByRole("button", { name: "Fit flow", exact: true }).click();

  const handle = nodes(page).filter({ hasText: "Reviewer" }).locator('[data-handleid="next"]');
  const at = (await handle.boundingBox())!;
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await page.mouse.down();
  await page.mouse.move(at.x + 80, at.y + 5, { steps: 8 });
  await page.mouse.up();
  const menu = page.getByTestId("add-part-menu");
  await expect(menu).toHaveAttribute("aria-label", "What comes after Reviewer?");
  await menu.getByRole("button", { name: "Add You", exact: true }).click();
  await expect(nodes(page)).toHaveCount(4);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(nodes(page)).toHaveCount(3);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(nodes(page)).toHaveCount(4);
  expect(calls, "nothing is written before Save").toHaveLength(0);

  await page.getByRole("button", { name: "Save playbook", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Playbook saved" })).toBeVisible();
  const saved = (calls[0].body.files["flows/main.toml"] as { toml: Flow }).toml;
  const reviewer = saved.steps.find((s) => s.title === "Reviewer")!;
  // The playbook names what the step needs, never the specialist.
  expect(reviewer.actor).toEqual({ kind: "agent" });
  expect(reviewer.role).toEqual({ skills: ["code-review"] });
  expect(saved.steps.filter((s) => s.after?.includes(reviewer.id))).toHaveLength(1);
  expect(JSON.stringify(saved)).not.toMatch(/position|specialist:/);
});

test("a moved step stays where it was put, and a slow save never brings an undone move back", async ({ page, isMobile }) => {
  test.skip(isMobile, "Pointer dragging");
  const { calls, flows } = await open(page);
  const before = await where(page);
  await drag(page, "build", 40, 90);
  await expect.poll(() => flows.saved.length).toBe(1);
  const moved = await where(page);
  expect(moved).not.toEqual(before);
  await page.reload();
  await expect.poll(() => where(page)).toEqual(moved);

  let release = () => {};
  flows.hold = () => new Promise<void>((done) => (release = done));
  await drag(page, "build", 60, 20);
  await expect.poll(() => flows.saved.length).toBe(2);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => where(page)).toEqual(moved);
  flows.hold = undefined;
  release();
  await expect.poll(() => flows.saved.length).toBe(3);
  await expect.poll(() => flows.stored[LAYOUT]).toEqual(flows.saved[0].positions);
  expect(calls, "a move changes no playbook").toHaveLength(0);
  await expect(page.getByText("Unsaved changes", { exact: false })).toHaveCount(0);
});

test("a move undone after a new playbook's first save stays undone", async ({ page, isMobile }) => {
  test.skip(isMobile, "Pointer dragging");
  const { flows } = await setup(page);
  await page.goto(`${PLAYBOOKS_PATH}/create/new`);
  await page.getByLabel("Playbook name", { exact: true }).fill("Fresh");
  await expect(nodes(page)).toHaveCount(1);
  const before = await where(page);
  await drag(page, before[0][0]!, 60, 70);
  const moved = await where(page);
  expect(moved).not.toEqual(before);
  await page.getByRole("button", { name: "Save playbook", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Edit playbook", exact: true })).toBeVisible();
  await expect.poll(() => flows.saved.length).toBe(1);
  await expect.poll(() => where(page)).toEqual(moved);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => flows.saved.length).toBe(2);
  expect(flows.saved[1].positions).toEqual({});
  await expect.poll(() => where(page)).toEqual(before);
  await page.reload();
  await expect.poll(() => where(page)).toEqual(before);
});

test("the keyboard moves, copies, removes and undoes", async ({ page, isMobile }) => {
  test.skip(isMobile, "Keyboard shortcuts");
  const { calls } = await open(page);
  const before = await where(page);
  await node(page, "build").focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => where(page)).not.toEqual(before);
  await page.keyboard.press("Control+z");
  await expect.poll(() => where(page)).toEqual(before);

  // Both steps, by Shift and a click.
  await node(page, "build").click({ position: { x: 100, y: 12 } });
  await node(page, "check").click({ position: { x: 100, y: 12 }, modifiers: ["Shift"] });
  await expect(page.getByTestId("selection-bar")).toContainText("2 steps selected");
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");
  await expect(nodes(page)).toHaveCount(4);
  await expect(page.locator(".react-flow__edge"), "a copy keeps the arrow inside it").toHaveCount(2);
  await page.keyboard.press("Delete");
  await expect(nodes(page)).toHaveCount(2);
  await page.keyboard.press("Control+z");
  await expect(nodes(page)).toHaveCount(4);
  await page.keyboard.press("Control+Shift+z");
  await expect(nodes(page)).toHaveCount(2);

  // In a text field the keys belong to the text.
  await selectStep(page, "Build");
  await page.getByLabel("Step title", { exact: true }).fill("Built");
  await page.getByLabel("Step title", { exact: true }).press("Delete");
  await expect(nodes(page)).toHaveCount(2);
  expect(calls).toHaveLength(0);
});

test("removing a step names the links that went with it", async ({ page }) => {
  const flow = book();
  flow.steps[1].rework = { to: "build", when: "checked", max_rounds: 2 };
  await open(page, { flow });
  await selectStep(page, "Build");
  await page.getByRole("button", { name: "Remove step", exact: true }).click();
  await expect(page.getByText("Check: sending work back", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(nodes(page)).toHaveCount(2);
});

test("on a phone the parts open as a sheet and the list does everything the canvas does", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page);
  const add = page.getByRole("button", { name: "Add step", exact: true });
  await add.click();
  const sheet = page.getByTestId("add-part-sheet");
  expect(await sheet.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  for (const box of await sheet.getByRole("button").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height)))
    expect(box).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(add).toBeFocused();
  await addPart(page, "Reviewer");
  await expect(page.getByLabel("Step title", { exact: true })).toHaveValue("Reviewer");
  await page.getByRole("button", { name: "Back to flowchart" }).click();

  await page.getByRole("button", { name: "List", exact: true }).click();
  const list = page.getByTestId("step-list");
  await expect(list.locator("[data-step]")).toHaveCount(3);
  await list.getByLabel("Select Build", { exact: true }).check();
  await list.getByRole("button", { name: "Duplicate", exact: true }).click();
  await expect(list.locator("[data-step]")).toHaveCount(4);
  await list.getByLabel("Select Check", { exact: true }).check();
  const bar = page.getByTestId("selection-bar");
  await expect(bar).toContainText("2 steps selected");
  await expect(bar, "its buttons stay on screen beside a long list").toBeInViewport();
  await bar.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(list.locator("[data-step]")).toHaveCount(2);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(list.locator("[data-step]")).toHaveCount(4);
  expect(await page.getByTestId("playbook-editor").evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
});

test("a part that can't be used says why, and an unreadable catalog leaves the steps editable", async ({ page, isMobile }) => {
  test.skip(isMobile, "The same palette, in the sheet above");
  const { flows } = await open(page);
  const tester = page.locator('[data-part="specialist:tester"]');
  await expect(tester).toContainText("One of its skills is missing from your library.");
  await expect(tester.getByRole("button")).toHaveCount(0);
  await expect(page.getByText("Not in a playbook yet (1)")).toBeVisible();

  flows.fail = { parts: true, write: true };
  await page.reload();
  const palette = page.getByTestId("node-palette");
  await expect(palette.getByRole("alert")).toContainText("You can still edit the steps that are here.");
  await node(page, "build").focus();
  await page.keyboard.press("ArrowDown");
  const problem = page.getByRole("alert").filter({ hasText: "The positions could not be saved." });
  await expect(problem).toBeVisible();
  flows.fail = {};
  await problem.getByRole("button", { name: "Try again" }).click();
  await expect(problem).toHaveCount(0);
  await expect.poll(() => Object.keys(flows.stored[LAYOUT] ?? {}).length).toBe(2);
  await palette.getByRole("button", { name: "Try again" }).click();
  await expect(tester).toBeVisible();
});

test("an agent part on an older playbook asks for the upgrade first", async ({ page, isMobile }) => {
  test.skip(isMobile, "The same step as on a desktop");
  const { calls } = await open(page, { format: 2, flow: structuredClone(twoSteps) });
  await addPart(page, "Reviewer");
  const upgrade = page.getByRole("region", { name: "Upgrade to add agent steps", exact: true });
  await expect(upgrade).toBeVisible();
  await expect(nodes(page)).toHaveCount(2);
  await upgrade.getByRole("button", { name: "Upgrade to format 5", exact: true }).click();
  await addPart(page, "Reviewer");
  await expect(nodes(page)).toHaveCount(3);
  expect(calls).toHaveLength(0);
});

/* ---- values between steps (#3054) ---- */

const agents = (): Flow => ({
  format: 5,
  title: "Answer new issues",
  steps: (["triage", "fix", "answer"] as const).map((id, i, all) => ({
    id,
    title: { triage: "Triage", fix: "Fix it", answer: "Write the answer" }[id],
    actor: { kind: "agent" },
    role: { skills: ["code-review"] },
    ...(i && { after: [all[i - 1]] }),
    checklist: [{ key: `done-${id}`, title: "Done", probe: "supervisor_judged" }],
  })),
});
const values = (page: Page) => page.getByTestId("step-values");
const arrow = (page: Page, label: string) => page.locator(`.react-flow__edge[aria-label="${label}"]`);
async function addValue(page: Page, name: string, type = "text") {
  await values(page).getByRole("button", { name: "Add a value", exact: true }).click();
  const field = values(page).getByLabel("Name", { exact: true });
  await field.fill(name);
  await values(page).getByLabel("Kind of value", { exact: true }).selectOption(type);
}
const saved = (calls: { body: { files: Record<string, unknown> } }[], path: string) =>
  (calls.at(-1)!.body.files[path] as { toml: Flow }).toml;

test("an older playbook asks for the upgrade before a checked value is given", async ({ page, isMobile }) => {
  test.skip(isMobile, "By touch an older step shows no values");
  const flow = structuredClone(twoSteps);
  flow.format = 4;
  flow.steps[0].outputs = ["branch"];
  flow.steps[1].actor = { kind: "agent" };
  const { calls } = await open(page, { format: 4, flow });
  const pull = async () => {
    await page.getByRole("button", { name: "Fit flow", exact: true }).click();
    const port = (await node(page, "build").locator('[data-handleid="give:branch"]').boundingBox())!;
    const to = (await node(page, "review").boundingBox())!;
    await page.mouse.move(port.x + port.width / 2, port.y + port.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + 20, { steps: 10 });
    await page.mouse.up();
  };
  const given = page.locator('.react-flow__edge[aria-label^="Branch, from"]');
  await pull();
  const upgrade = page.getByRole("region", { name: "Upgrade to pass values", exact: true });
  await expect(upgrade).toBeVisible();
  await expect(given).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await upgrade.getByRole("button", { name: "Upgrade to format 5", exact: true }).click();
  await pull();
  await expect(given).toHaveCount(1);
  await page.getByRole("button", { name: "Save playbook", exact: true }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(saved(calls, "flows/main.toml")).toMatchObject({ format: 6, steps: [{}, { takes: [{ from: "build.branch" }] }] });
});

test("a value is pulled to a later step, follows its new name, and goes with the order", async ({ page, isMobile }) => {
  test.skip(isMobile, "By touch the step's properties give values, tested below");
  const { calls } = await open(page, { flow: agents() });
  await selectStep(page, "Triage");
  await addValue(page, "Kind", "choice");
  await values(page).getByLabel("What it can be, one per line", { exact: true }).fill("bug\nidea");
  await expect(values(page)).toContainText("An older BattleLab can’t open it.");

  await page.getByRole("button", { name: "Fit flow", exact: true }).click();
  const port = (await node(page, "triage").locator('[data-handleid="give:kind"]').boundingBox())!;
  const to = (await node(page, "answer").boundingBox())!;
  await page.mouse.move(port.x + port.width / 2, port.y + port.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + 20, { steps: 10 });
  await expect(page.getByTestId("pull-hint")).toContainText("Any agent step after Triage can take it.");
  await page.mouse.up();
  await expect(arrow(page, "Kind, from Triage to Write the answer")).toHaveCount(1);
  await expect(arrow(page, "Triage before Write the answer"), "it came later already").toHaveCount(0);

  await values(page).getByLabel("Name", { exact: true }).fill("What it is");
  await expect(arrow(page, "What it is, from Triage to Write the answer")).toHaveCount(1);

  const order = arrow(page, "Triage before Fix it");
  await order.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Delete");
  await expect(page.getByText("Write the answer: no longer gets What it is", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(arrow(page, "What it is, from Triage to Write the answer")).toHaveCount(1);

  await page.getByRole("button", { name: "Save playbook", exact: true }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(saved(calls, "playbook.toml").format).toBe(6);
  const flow = saved(calls, "flows/main.toml");
  expect(flow.format).toBe(6);
  expect(flow.steps[0].gives).toEqual([{ name: "what_it_is", type: "choice", choices: ["bug", "idea"] }]);
  expect(flow.steps[2].takes).toEqual([{ from: "triage.what_it_is" }]);
});

test("values are given and taken away without pulling, on a phone and by keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page, { flow: agents() });
  await selectStep(page, "Triage");
  await addValue(page, "Summary");
  const name = values(page).getByLabel("Name", { exact: true });
  await name.fill("Branch");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await name.fill("Summary");
  await page.getByRole("button", { name: "Back to flowchart" }).click();

  await selectStep(page, "Fix it");
  const choose = values(page).getByRole("button", { name: "Choose a value", exact: true });
  await choose.focus();
  await page.keyboard.press("Enter");
  await values(page).getByRole("button", { name: "Summary · Text · from Triage", exact: true }).press("Enter");
  await expect(values(page)).toContainText("From Triage");
  for (const box of await values(page).getByRole("button").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height)))
    expect(box).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  expect(await page.getByTestId("playbook-editor").evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "Back to flowchart" }).click();

  await page.getByRole("button", { name: "List", exact: true }).click();
  const list = page.getByTestId("step-list");
  await expect(list).toContainText("Hands over Summary");
  await expect(list).toContainText("Gets Summary from Triage");
  await list.getByRole("button", { name: "2. Fix it", exact: true }).click();
  await values(page).getByRole("button", { name: "Remove Summary", exact: true }).click();
  await expect(values(page)).toContainText("Nothing yet.");
});
