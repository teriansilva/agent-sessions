/** The workflow gallery over building blocks (#2653), in a real browser on desktop and phone.
 *
 *  A card names the ordinary blocks its setup creates and how many automations were set up from
 *  it; the setup form says where each answer is kept and lists every object the one confirmation
 *  creates or uses, with the place it is opened afterwards. An item that brings a specialist can
 *  be set up without it, and the request then says so; when the picked agent cannot run one the
 *  form says why. A gallery that cannot be read is an error with Retry that says the automations
 *  are not affected. Every control holds 44 px and nothing passes the right edge. The API is the
 *  stateful fake in `./workflows.ts`; what the page SENT is asserted. */
import { expect, test, type Page } from "@playwright/test";

import { PLAYBOOKS_PATH, WORKFLOWS_ADD_PATH, automationPath, workflowSetupPath } from "../src/lib/routes";
import { mockAutomations } from "./automations";
import { animationsSettled } from "./nightjarShell";
import { ROSTER, mockRoster } from "./roster";
import { MISSION, PRICE, REPORT, WF_AUTOMATION_ID, mockWorkflows } from "./workflows";

const API = ROSTER.engines.find((e) => e.runtime === "api" && (e.status ?? "active") === "active")!.id;

async function setup(page: Page) {
  await mockAutomations(page, { engines: [{ id: API, ok: true, reason: "" }], automations: [] });
  await mockRoster(page);
  return mockWorkflows(page);
}

/** Every control in `root` holds 44px; nothing passes the right edge; nothing scrolls sideways. */
async function targetsAndOverflow(page: Page, root: string) {
  await animationsSettled(page);
  const report = await page.evaluate((sel) => {
    const scope = document.querySelector(sel)!;
    const small: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("button, select, input, textarea, summary, a")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
      if (el.tagName === "A" && el.closest(".nj-kicker")) continue;
      if (el instanceof HTMLInputElement && el.type === "checkbox") {
        const row = el.closest("label")!.getBoundingClientRect();
        if (row.height < 43.99) small.push(`checkbox row ${Math.round(row.height)}`);
        continue;
      }
      if (r.height < 43.99 || (el.tagName === "BUTTON" && r.width < 43.99))
        small.push(`${el.tagName} "${(el.textContent || "").trim().slice(0, 30)}" ${Math.round(r.width)}×${Math.round(r.height)}`);
    }
    const clipped: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("h1, h2, li, p, span, [data-testid]")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > document.documentElement.clientWidth + 0.5)
        clipped.push(`${el.tagName}.${el.dataset.testid ?? ""} right=${Math.round(r.right)}`);
    }
    const doc = document.scrollingElement!;
    return { small, clipped, docOverflow: doc.scrollWidth - doc.clientWidth };
  }, root);
  expect(report.small, "controls under 44px").toEqual([]);
  expect(report.clipped, "elements past the right edge").toEqual([]);
  expect(report.docOverflow, "document overflows horizontally").toBeLessThanOrEqual(0);
}

const card = (page: Page, id: string) => page.locator(`[data-testid="workflow-card"][data-id="${id}"]`);

test("a card names the blocks it sets up and how many automations use it (#2653)", async ({ page }) => {
  await setup(page);
  await page.goto(WORKFLOWS_ADD_PATH);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Workflow gallery");
  await expect(page.getByTestId("workflows-gallery-lede")).toContainText("building blocks");

  const report = card(page, REPORT.id);
  await expect(report.getByTestId("workflow-card-sets-up")).toHaveText("Blocks it sets up: 4");
  await expect(report.getByRole("listitem")).toHaveText([
    /^Automation.*Repeats on a schedule/,
    /^Prompt template.*Keep a report up to date.*variables: topic, focus/,
    /^Specialist.*Researcher/,
    /^Skill.*research-with-citations/,
  ]);
  await expect(report.getByTestId("workflow-card-in-use")).toHaveText("Automations set up from it: 1");

  const price = card(page, PRICE.id);
  await expect(price.getByTestId("workflow-card-sets-up")).toHaveText("Blocks it sets up: 2");
  await expect(price.getByRole("listitem")).toHaveCount(2);
  await expect(price).toContainText("No specialist and no skill: the template is the whole job.");
  await expect(price.getByTestId("workflow-card-in-use")).toHaveText("Not set up yet");

  // The filter narrows the cards and never hides the way to build one by hand.
  await page.getByTestId("workflows-filter-monitoring").click();
  await expect(page.getByTestId("workflow-card")).toHaveCount(1);
  await expect(page.getByTestId("workflows-filter-monitoring")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("workflows-filter-all").click();
  await expect(page.getByTestId("workflow-card")).toHaveCount(2);
  const other = page.getByTestId("workflows-something-else");
  await expect(other.getByRole("link", { name: "New automation" })).toBeVisible();
  await expect(other.getByRole("link", { name: "New prompt template" })).toHaveAttribute("href", "/templates/new");
  await targetsAndOverflow(page, '[data-testid="workflows-page"]');
});

test("a gallery that cannot be read says the automations are not affected, and Retry reads it (#2653)", async ({ page }) => {
  const fake = await setup(page);
  fake.failDefinitions = 503;
  await page.goto(WORKFLOWS_ADD_PATH);
  const error = page.getByTestId("workflows-error");
  await expect(error).toContainText("Couldn’t load the gallery");
  await expect(error).toContainText("Your automations are not affected.");
  await error.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("workflow-card")).toHaveCount(2);
});

test("the setup says where each answer is kept and lists what the confirmation creates (#2653)", async ({ page }) => {
  const fake = await setup(page);
  await page.goto(workflowSetupPath(REPORT.id));
  await expect(page.getByTestId("wf-kept-topic")).toContainText("template variable topic");
  await expect(page.getByTestId("wf-kept-when")).toHaveText("Kept as the automation’s schedule.");
  await page.getByTestId("wf-q-topic").fill("Open speech models");
  await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");

  const blocks = page.getByTestId("workflow-blocks");
  await expect(blocks.getByRole("listitem")).toHaveCount(5);
  await expect(blocks.locator('[data-kind="template"]')).toContainText("new · Library → Prompt Templates");
  await expect(blocks.locator('[data-kind="specialist"]')).toContainText("new · Library → Specialists");
  await expect(blocks.locator('[data-kind="skill"]')).toContainText("yours already · used as it is · Library → Skills");
  await expect(blocks.locator('[data-kind="project"]')).toContainText("new · Projects");
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');

  // Declined: the blocks lose the specialist and its skill, and the request says so.
  await page.getByTestId("workflow-setup-with-specialist").uncheck();
  await expect(blocks.getByRole("listitem")).toHaveCount(3);
  await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
  await page.getByTestId("workflow-setup-confirm").click();
  await expect.poll(() => fake.requests.filter((r) => r.method === "POST" && r.path === "").length).toBe(1);
  const sent = fake.requests.find((r) => r.method === "POST" && r.path === "")!.body!;
  expect(sent.specialist).toBe(false);
  expect(String(sent.bound_digest)).toContain("no-specialist");
});

test("an agent that cannot run the specialist is said, with the reason, before the confirmation (#2653)", async ({ page }) => {
  const fake = await setup(page);
  fake.noSpecialist = "this agent has no tool channel";
  await page.goto(workflowSetupPath(REPORT.id));
  await page.getByTestId("wf-q-topic").fill("Open speech models");
  await expect(page.getByTestId("workflow-setup-no-specialist")).toContainText(
    "Without the specialist “Researcher”: this agent has no tool channel.",
  );
  await expect(page.getByTestId("workflow-setup-with-specialist")).toHaveCount(0);
  await expect(page.getByTestId("workflow-blocks").getByRole("listitem")).toHaveCount(3);
  await expect(page.getByTestId("workflow-setup-confirm")).toBeEnabled();
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');
});

test("a mission item installs nothing: it asks which project has its playbook, and each run waits for approval (#2653)", async ({
  page,
}) => {
  const fake = await setup(page);
  fake.addMission([
    { id: "p-research", name: "Market research", ready: true, reason: "" },
    { id: "p-lab", name: "Lab", ready: true, reason: "" },
    { id: "p-old", name: "Old notes", ready: false, reason: "No specialist in your pool fits o1.review" },
  ]);
  await page.goto(WORKFLOWS_ADD_PATH);
  const item = card(page, MISSION.id);
  await expect(item).toContainText("Mission");
  await expect(item.getByTestId("workflow-card-sets-up")).toHaveText("Blocks it is made of: 2");
  await expect(item.getByRole("listitem")).toHaveText([/Automation/, /Playbook/]);
  await expect(item).toContainText("Installs nothing");
  await item.click();
  await expect(page).toHaveURL(new RegExp(`${workflowSetupPath(MISSION.id)}$`));

  // Two projects could run it: nothing can be confirmed until one is picked.
  const project = page.getByTestId("workflow-setup-project");
  await expect(project.locator("option")).toHaveText(["Choose a project", "Market research", "Lab", "Old notes (not ready)"]);
  await expect(page.getByTestId("workflow-needs")).toContainText("Choose the project it runs in");
  await expect(page.getByTestId("workflow-setup-confirm")).toBeDisabled();
  // No folder, no agent and no specialist to choose: those are the playbook's.
  await expect(page.getByTestId("workflow-setup-where")).toHaveCount(0);
  await expect(page.getByTestId("workflow-setup-advanced")).toHaveCount(0);
  await expect(page.getByTestId("workflow-setup-specialist")).toHaveCount(0);

  // One that cannot start it says why, in place.
  await project.selectOption("p-old");
  await expect(page.getByTestId("workflow-needs")).toContainText("No specialist in your pool fits o1.review");
  await expect(page.getByTestId("workflow-setup-confirm")).toBeDisabled();

  await project.selectOption("p-research");
  const lines = page.getByTestId("workflow-setup-lines");
  await expect(lines).toHaveAttribute("data-current", "true");
  await expect(lines).toContainText("Create nothing but the automation");
  await expect(lines).toContainText("No agent starts until you approve it on its card");
  const blocks = page.getByTestId("workflow-setup-form").getByTestId("workflow-blocks").getByRole("listitem");
  await expect(blocks).toHaveText([/Automation/, /Playbook.*Research brief/, /Specialist/, /Specialist/, /Project.*Market research/]);
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');
  expect(fake.workflows).toHaveLength(0);

  await page.getByTestId("workflow-setup-confirm").click();
  await expect(page).toHaveURL(new RegExp(`${automationPath(WF_AUTOMATION_ID)}$`));
  const sent = fake.requests.filter((r) => r.method === "POST" && r.path === "");
  expect(sent).toHaveLength(1);
  // Only the item, the schedule and the project: no folder, agent, first run or specialist.
  expect(Object.keys(sent[0].body!).sort()).toEqual(
    ["answers", "bound_digest", "consent", "definition_id", "project_id", "request_id"].sort(),
  );
  expect(sent[0].body).toMatchObject({ definition_id: MISSION.id, project_id: "p-research", consent: true });
});

test("a mission item with no project that has its playbook says what to deploy, and where (#2653)", async ({ page }) => {
  const fake = await setup(page);
  fake.addMission([]);
  await page.goto(WORKFLOWS_ADD_PATH);
  const item = card(page, MISSION.id);
  await expect(item.getByTestId("workflow-card-ready")).toHaveText("Needs setup first");
  await page.goto(workflowSetupPath(MISSION.id));
  const needs = page.getByTestId("workflow-needs");
  await expect(needs).toContainText("This item installs neither");
  await expect(needs.getByRole("link", { name: "Open Library → Playbooks" })).toHaveAttribute("href", PLAYBOOKS_PATH);
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');
  expect(fake.requests.filter((r) => r.method === "POST" && r.path === "")).toHaveLength(0);
});
