/** Workflows (#2604), in a real browser on desktop and phone, both themes.
 *
 *  From the gallery a workflow is set up with three answers and one confirmation: the lines under
 *  "What the automation may do" are the server's, the button sends the digest of exactly those
 *  lines, and a second click is the same setup. One that can't be set up yet names what to fix
 *  and where, and nothing is sent. What was set up is an ordinary automation (#2653): the
 *  workflow's own address only forwards to that automation's page, says so when the automation
 *  was deleted, and offers Continue for a setup that did not finish. A failed read is an error
 *  with Retry. Every control holds 44 px, nothing clips at
 *  phone width, text meets AA. The API is the stateful fake in `./workflows.ts`; what the page SENT
 *  is asserted. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { WORKFLOWS_ADD_PATH, WORKFLOWS_PATH, workflowPath, workflowSetupPath } from "../src/lib/routes";
import { AUTOMATIONS_PATH, automationPath } from "../src/lib/routes";
import { automation, mockAutomations } from "./automations";
import { animationsSettled } from "./nightjarShell";
import { ROSTER, mockRoster } from "./roster";
import { NEEDS, PRICE, REFUSED_FOLDER, mockWorkflows, workflow, type FakeWorkflow } from "./workflows";

const API = ROSTER.engines.find((e) => e.runtime === "api" && (e.status ?? "active") === "active")!.id;

/** The automation every fake workflow names: what a set-up workflow IS (#2653). */
const AID = workflow().automation_id as string;

async function setup(page: Page, initial: FakeWorkflow[] = []) {
  await mockAutomations(page, {
    engines: [{ id: API, ok: true, reason: "" }],
    automations: [automation({ id: AID, name: "Watch a price" })],
  });
  await mockRoster(page);
  return mockWorkflows(page, initial);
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
      // The breadcrumb in the kicker is running text, not a target of its own.
      if (el.tagName === "A" && el.closest(".nj-kicker")) continue;
      // A checkbox is hit through its 44 px label row.
      if (el instanceof HTMLInputElement && el.type === "checkbox") {
        const row = el.closest("label")!.getBoundingClientRect();
        if (row.height < 43.99) small.push(`checkbox row ${Math.round(row.height)}`);
        continue;
      }
      if (r.height < 43.99 || (el.tagName === "BUTTON" && r.width < 43.99))
        small.push(`${el.tagName} "${(el.textContent || "").trim().slice(0, 30)}" ${Math.round(r.width)}×${Math.round(r.height)}`);
    }
    const clipped: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("h1, h2, li, p, [data-testid]")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > document.documentElement.clientWidth + 0.5)
        clipped.push(`${el.tagName}.${el.dataset.testid ?? ""} right=${Math.round(r.right)}`);
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible")
        clipped.push(`${el.tagName}.${el.dataset.testid ?? ""} cut ${el.scrollWidth}>${el.clientWidth}`);
    }
    const doc = document.scrollingElement!;
    const pageEl = scope as HTMLElement;
    return {
      small,
      clipped,
      docOverflow: doc.scrollWidth - doc.clientWidth,
      pageOverflow: pageEl.scrollWidth - pageEl.clientWidth,
    };
  }, root);
  expect(report.small, "controls under 44px").toEqual([]);
  expect(report.clipped, "elements past the right edge or cut off").toEqual([]);
  expect(report.docOverflow, "document overflows horizontally").toBeLessThanOrEqual(0);
  expect(report.pageOverflow, "the page overflows horizontally").toBeLessThanOrEqual(0);
}

/** WCAG contrast of a text element against the first opaque background behind it. */
async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const rgba = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    let bgNode: Element | null = node;
    let bg = [0, 0, 0, 0];
    while (bgNode) {
      bg = rgba(getComputedStyle(bgNode).backgroundColor);
      if (bg[3] === 255) break;
      bgNode = bgNode.parentElement;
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

async function fillPrice(page: Page) {
  await page.getByTestId("wf-q-targets").fill("https://shop.example/gpu\ngpu 5080");
  await page.getByTestId("wf-q-when-every").selectOption("weekly");
  await page.getByTestId("wf-q-when-day").selectOption("fri");
  await page.getByTestId("wf-q-when-time").fill("18:30");
  await page.getByTestId("wf-q-drop").selectOption("10 percent or more");
  await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
}

test("from the gallery: three answers, one confirmation, then the automation it set up (#2604, #2653)", async ({ page }) => {
  const fake = await setup(page);
  await page.goto(WORKFLOWS_PATH);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Workflow gallery");
  // Nothing called a workflow is listed: what was set up is in Automations.
  await expect(page.getByTestId("workflows-open-automations")).toHaveAttribute("href", AUTOMATIONS_PATH);
  await expect(page.getByTestId("workflow-card")).toHaveCount(2);
  await expect(page.getByTestId("workflow-card-ready").first()).toHaveText("Ready to set up");
  await targetsAndOverflow(page, '[data-testid="workflows-page"]');

  await page.locator(`[data-testid="workflow-card"][data-id="${PRICE.id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`${workflowSetupPath(PRICE.id)}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Watch a price");
  // Before the one required answer nothing can be confirmed, and the page says which answer.
  await expect(page.getByTestId("workflow-setup-confirm")).toBeDisabled();
  await expect(page.getByTestId("workflow-setup-missing")).toContainText("What should I watch?");

  await fillPrice(page);
  const lines = page.getByTestId("workflow-setup-lines");
  await expect(lines).toContainText("Every fri at 18:30");
  await expect(lines).toContainText("Permission bypass: off");
  await expect(lines).toContainText("Run once now");
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');
  // Nothing was written by reading what it will do.
  expect(fake.workflows).toHaveLength(0);

  const confirm = page.getByTestId("workflow-setup-confirm");
  await expect(confirm).toHaveText("Set up and run now");
  await confirm.click();
  // The setup's own address forwards to the automation it made: that page is the page.
  await expect(page).toHaveURL(new RegExp(`${automationPath(AID)}$`));
  await expect(page.getByTestId("automation-runs")).toContainText("Watch a price");

  const sent = fake.requests.filter((r) => r.method === "POST" && r.path === "");
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({
    definition_id: PRICE.id,
    consent: true,
    run_now: true,
    answers: {
      targets: ["https://shop.example/gpu", "gpu 5080"],
      when: "weekly fri 18:30",
      drop: "10 percent or more",
    },
  });
  expect(String(sent[0].body!.request_id)).toMatch(/^wf-[0-9a-f]{24}$/);
  const previews = fake.requests.filter((r) => r.method === "POST" && r.path === "/preview");
  expect(previews.length).toBeGreaterThan(0);
  expect(previews.every((r) => r.body!.request_id === sent[0].body!.request_id)).toBe(true);
});

/** The folder picker reads `/api/fs/dirs`; it answers with one folder per path asked for. */
async function mockFolders(page: Page) {
  await page.route("**/api/fs/dirs**", (r) => {
    const path = new URL(r.request().url()).searchParams.get("path") || "/home/operator";
    const dirs =
      path === "/home/operator"
        ? [
            { name: "projects", path: "/home/operator/projects" },
            { name: "Documents", path: "/home/operator/Documents" },
          ]
        : path === "/home/operator/projects"
          ? [{ name: "home-lab", path: "/home/operator/projects/home-lab" }]
          : path === "/home/operator/Documents"
            ? [{ name: "tax", path: REFUSED_FOLDER }]
            : [];
    return r.fulfill({ json: { home: "/home/operator", path, dirs } });
  });
}

async function pickFolder(page: Page, names: string[]) {
  await page.getByTestId("workflow-setup-folder").click();
  const dialog = page.getByRole("dialog");
  // It opens at the folder chosen before: start from home either way.
  await dialog.getByRole("button", { name: "Home", exact: true }).click();
  for (const name of names) await dialog.locator("li").getByRole("button", { name, exact: true }).click();
  await dialog.getByRole("button", { name: /^Select / }).click();
  await expect(dialog).toBeHidden();
}

test("a workflow set up in a folder you choose creates no project and says where its files go (#2610)", async ({ page }) => {
  const fake = await setup(page);
  await mockFolders(page);
  await page.goto(workflowSetupPath(PRICE.id));
  await fillPrice(page);
  const where = page.getByTestId("workflow-setup-where");
  await expect(where.getByRole("button", { name: "A new project" })).toHaveAttribute("aria-pressed", "true");
  // The default sends no folder.
  expect(fake.requests.filter((r) => r.path === "/preview").every((r) => !("folder" in r.body!))).toBe(true);

  await where.getByRole("button", { name: "A folder, no project" }).click();
  // Until a folder is chosen nothing can be confirmed, and the page says what is missing.
  await expect(page.getByTestId("workflow-setup-missing")).toHaveText("Choose a folder to see what it will do.");
  await expect(page.getByTestId("workflow-setup-confirm")).toBeDisabled();
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');

  await pickFolder(page, ["projects", "home-lab"]);
  await expect(page.getByTestId("workflow-setup-folder")).toHaveText("/home/operator/projects/home-lab");
  const lines = page.getByTestId("workflow-setup-lines");
  await expect(lines).toHaveAttribute("data-current", "true");
  await expect(lines).toContainText("Create no project. Use the folder /home/operator/projects/home-lab.");
  await expect(lines).toContainText("workflows/watch-a-price-0000beef/ inside it");
  await expect(lines).toContainText("A tool you allow can reach files outside this folder.");
  await expect(lines).toContainText("A run is stopped after 30 minutes. Tokens per run are not limited.");
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');

  await page.getByTestId("workflow-setup-confirm").click();
  await expect(page).toHaveURL(new RegExp(`${automationPath(AID)}$`));
  const sent = fake.requests.filter((r) => r.method === "POST" && r.path === "");
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({ folder: "/home/operator/projects/home-lab", consent: true });
});

test("creating a folder in the picker never confirms the setup (#2610)", async ({ page }) => {
  const fake = await setup(page);
  await mockFolders(page);
  let made = 0;
  await page.route("**/api/fs/mkdir", async (r) => {
    made += 1;
    await r.fulfill({ json: { path: `/home/operator/${(r.request().postDataJSON() as { name: string }).name}` } });
  });
  await page.goto(workflowSetupPath(PRICE.id));
  await fillPrice(page);
  await page.getByTestId("workflow-setup-where").getByRole("button", { name: "A folder, no project" }).click();
  await pickFolder(page, ["projects", "home-lab"]);
  // The lines are read and the confirmation is live: a submit that reached the form would install.
  await expect(page.getByTestId("workflow-setup-confirm")).toBeEnabled();
  await page.getByTestId("workflow-setup-folder").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("New folder name").fill("elsewhere");
  await dialog.getByLabel("New folder name").press("Enter");
  await expect.poll(() => made).toBe(1);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("workflow-setup-form")).toBeVisible();
  expect(fake.requests.filter((r) => r.method === "POST" && r.path === "")).toHaveLength(0);
  expect(fake.workflows).toHaveLength(0);
});

test("a folder that can't be used says why in place, and another folder can be chosen (#2610)", async ({ page }) => {
  const fake = await setup(page);
  await mockFolders(page);
  await page.goto(workflowSetupPath(PRICE.id));
  await fillPrice(page);
  await page.getByTestId("workflow-setup-where").getByRole("button", { name: "A folder, no project" }).click();
  await pickFolder(page, ["Documents", "tax"]);
  const need = page.locator('[data-testid="workflow-needs"] [data-need="folder"]');
  await expect(need).toContainText("That folder is outside your project folders");
  await expect(need).toContainText("A workflow can only be set up in a folder inside your project folders.");
  await expect(need.getByRole("link", { name: "Choose a projects folder" })).toBeVisible();
  // The form stays: the answers are kept and nothing can be confirmed.
  await expect(page.getByTestId("wf-q-targets")).toHaveValue("https://shop.example/gpu\ngpu 5080");
  await expect(page.getByTestId("workflow-setup-confirm")).toBeDisabled();
  await expect(page.getByTestId("workflow-setup-lines")).toHaveCount(0);
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');

  await pickFolder(page, ["projects", "home-lab"]);
  await expect(page.getByTestId("workflow-setup-lines")).toContainText("Create no project.");
  await expect(page.getByTestId("workflow-setup-confirm")).toBeEnabled();
  // Back to a project of its own: the folder is no longer sent.
  await page.getByTestId("workflow-setup-where").getByRole("button", { name: "A new project" }).click();
  await expect(page.getByTestId("workflow-setup-lines")).toContainText("Create a project");
  expect("folder" in fake.requests.filter((r) => r.path === "/preview").at(-1)!.body!).toBe(false);
  expect(fake.requests.filter((r) => r.method === "POST" && r.path === "")).toHaveLength(0);
});

test("a double click on the confirmation creates one workflow (#2604)", async ({ page }) => {
  const fake = await setup(page);
  fake.installDelayMs = 400;
  await page.goto(workflowSetupPath(PRICE.id));
  await fillPrice(page);
  await page.getByTestId("workflow-setup-confirm").dblclick();
  await expect(page).toHaveURL(new RegExp(`${automationPath(AID)}$`));
  expect(fake.workflows).toHaveLength(1);
  const ids = fake.requests.filter((r) => r.method === "POST" && r.path === "").map((r) => r.body!.request_id);
  expect(new Set(ids).size).toBe(1);
});

test("an install refused for good offers a new setup instead of a dead end (#2624)", async ({ page }) => {
  const fake = await setup(page);
  // The first install happens, its answer is lost; the operator then changes an answer.
  fake.dropInstallAnswers = 1;
  await page.goto(workflowSetupPath(PRICE.id));
  await fillPrice(page);
  await page.getByTestId("workflow-setup-confirm").click();
  await expect(page.getByTestId("workflow-setup-error")).toBeVisible();
  await expect(page.getByTestId("workflow-setup-restart")).toHaveCount(0);
  await page.getByTestId("wf-q-targets").fill("another product entirely");
  await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
  await page.getByTestId("workflow-setup-confirm").click();
  const error = page.getByTestId("workflow-setup-error");
  await expect(error).toContainText("already started with other answers");
  await expect(error).toContainText("listed under Workflows");
  // A new setup is a new operation: it installs, and the earlier one is left as it is.
  await page.getByTestId("workflow-setup-restart").click();
  await expect(error).toHaveCount(0);
  await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
  await page.getByTestId("workflow-setup-confirm").click();
  await expect(page).toHaveURL(new RegExp(`${automationPath(AID)}$`));
  expect(fake.workflows).toHaveLength(2);
  const ids = fake.requests.filter((r) => r.method === "POST" && r.path === "").map((r) => r.body!.request_id);
  expect(ids).toHaveLength(3);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

test("the setup form's focus order is its questions, where it runs, then Advanced, Back and the confirmation (#2604)", async ({ page }, info) => {
  test.skip(info.project.name === "mobile", "Tab order is a keyboard matter");
  await setup(page);
  await page.goto(workflowSetupPath(PRICE.id));
  await page.getByTestId("wf-q-targets").fill("gpu 5080");
  await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
  await page.getByTestId("wf-q-targets").focus();
  // A time input is several stops of its own (hours, minutes): each control is counted once.
  const order: string[] = [];
  for (let i = 0; i < 16 && order.at(-1) !== "workflow-setup-confirm"; i++) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      return el.dataset.testid ?? el.textContent?.trim() ?? el.tagName;
    });
    if (order.at(-1) !== at) order.push(at);
  }
  expect(order).toEqual([
    "wf-q-when-every",
    "wf-q-when-time",
    "wf-q-drop",
    "A new project",
    "A folder, no project",
    "workflow-setup-advanced",
    "Back",
    "workflow-setup-confirm",
  ]);
});

test("a workflow that can't be set up yet names what to fix and where, and sends nothing (#2604)", async ({ page }) => {
  const fake = await setup(page);
  fake.needs = NEEDS;
  await page.goto(WORKFLOWS_ADD_PATH);
  await expect(page.getByTestId("workflow-card-ready").first()).toHaveText("Needs setup first");
  await page.locator(`[data-testid="workflow-card"][data-id="${PRICE.id}"]`).click();
  const needs = page.getByTestId("workflow-needs");
  await expect(needs).toContainText("Needs an API agent that can start unattended");
  await expect(needs).toContainText("Needs a place for projects");
  await expect(needs.getByRole("link", { name: "Open Settings → Agents" })).toHaveAttribute("href", /\/settings\/agents$/);
  await expect(needs.getByRole("link", { name: "Choose a projects folder" })).toHaveAttribute("href", /\/projects\?tab=folders$/);
  await expect(page.getByTestId("workflow-setup-form")).toHaveCount(0);
  await targetsAndOverflow(page, '[data-testid="workflow-setup-page"]');

  // Fixed elsewhere: Check again reads once more and the form appears.
  fake.needs = [];
  await page.getByTestId("workflow-needs-recheck").click();
  await expect(page.getByTestId("workflow-setup-form")).toBeVisible();
  expect(fake.requests.some((r) => r.method === "POST")).toBe(false);
});

test("a confirmation the server no longer accepts shows the new lines and asks again (#2604)", async ({ page }) => {
  const fake = await setup(page);
  await page.goto(workflowSetupPath(PRICE.id));
  await fillPrice(page);
  // Something changed after the lines were read: the server refuses the digest it was sent.
  await page.route("**/api/workflows", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await page.unroute("**/api/workflows");
    return route.fulfill({
      status: 409,
      json: {
        detail: "what this workflow would do changed since you read it — review it again",
        preview: { ready: true, needs: [], lines: ["Start a session: Another agent."], bound_digest: "other" },
      },
    });
  });
  await page.getByTestId("workflow-setup-confirm").click();
  await expect(page.getByTestId("workflow-setup-error")).toContainText("changed since you read it");
  await expect(page.getByTestId("workflow-setup-lines")).toHaveText("Start a session: Another agent.");
  expect(fake.workflows).toHaveLength(0);
});

test("an unfinished setup lists what exists and Continue finishes it (#2604)", async ({ page }) => {
  const partial = workflow({
    state: "partial",
    status: "setup_unfinished",
    error: "BattleLab was restarted during setup",
    automation_id: null,
    trigger: null,
    next_run_at: null,
    parts: [
      { step: "folder", label: "Its folder", state: "done" },
      { step: "project", label: "Its project", state: "done" },
      { step: "automation", label: "Its schedule", state: "started" },
      { step: "enable", label: "Switched on", state: "todo" },
      { step: "first_run", label: "First run", state: "todo" },
    ],
  });
  const fake = await setup(page, [partial]);
  await page.goto(workflowPath(partial.id));
  const box = page.getByTestId("workflow-unfinished");
  await expect(box).toContainText("The setup of “Watch a price” is not finished");
  await expect(box).toContainText("BattleLab was restarted during setup");
  await expect(box.locator('li[data-state="done"]')).toHaveCount(2);
  await expect(box.locator('li[data-state="started"]')).toContainText("Its schedule: started");
  await expect(box.getByRole("link", { name: "Open its project" })).toBeVisible();
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');
  // A setup that will not finish can be given up, after reading what is kept. Cancel leaves it.
  await page.getByTestId("workflow-discard").click();
  const giveUp = page.getByTestId("workflow-discard-dialog");
  await expect(giveUp).toContainText("Kept: its project, its folder and every file in it, and its prompt template");
  await giveUp.getByRole("button", { name: "Cancel" }).click();
  await expect(giveUp).toHaveCount(0);
  expect(fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
  await page.getByTestId("workflow-continue").click();
  // Finished: it is an automation now, and its page opens.
  await expect(page).toHaveURL(new RegExp(`${automationPath(AID)}$`));
  expect(fake.requests.filter((r) => r.path.endsWith("/continue"))).toHaveLength(1);
});

test("a set-up workflow's address opens its automation; a deleted automation is said, with the gallery (#2653)", async ({ page }) => {
  const gone = workflow({ id: "aaaa000000000002", automation_id: null, status: "missing" });
  await setup(page, [workflow(), gone]);
  await page.goto(workflowPath(workflow().id));
  await expect(page).toHaveURL(new RegExp(`${automationPath(AID)}$`));

  await page.goto(workflowPath(gone.id));
  const box = page.getByTestId("workflow-gone");
  await expect(box).toContainText("Its automation was deleted");
  await expect(box).toContainText("What it made is kept");
  await expect(box.getByRole("link", { name: "Workflow gallery" })).toHaveAttribute("href", WORKFLOWS_PATH);
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');
});

test("a workflow that cannot be read is an error with Retry, never \"not found\" (#2604)", async ({ page }) => {
  const fake = await setup(page, [workflow()]);
  fake.failOne = 503;
  await page.goto(workflowPath(workflow().id));
  const error = page.getByTestId("workflow-error");
  await expect(error).toContainText("Couldn’t load this");
  await expect(error).toContainText("its schedule keeps running");
  await error.getByRole("button", { name: "Retry" }).click();
  await expect(page).toHaveURL(new RegExp(`${automationPath(AID)}$`));
});

for (const theme of ["dark", "light"] as const) {
  test(`text meets AA on the gallery, the form and an unfinished setup — ${theme} (#2604)`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    const partial = workflow({
      id: "aaaa000000000001",
      state: "partial",
      status: "setup_unfinished",
      error: "BattleLab was restarted during setup",
      automation_id: null,
      parts: [
        { step: "project", label: "Project", state: "done" },
        { step: "automation", label: "Automation", state: "started" },
      ],
    });
    await setup(page, [partial]);
    const shot = async (name: string) => {
      await animationsSettled(page);
      await page.screenshot({ path: info.outputPath(`impl-${name}-${info.project.name}-${theme}.png`), fullPage: true });
    };
    const aa = async (loc: Locator) => {
      for (const el of await loc.all())
        expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    };

    await page.goto(WORKFLOWS_ADD_PATH);
    await expect(page.getByTestId("workflow-card")).toHaveCount(2);
    await aa(page.locator('[data-testid="workflow-card"] h2, [data-testid="workflow-card"] p, [data-testid="workflow-card-ready"], [data-testid="workflow-card"] [role="listitem"] > span, [data-testid="workflow-card-sets-up"], [data-testid="workflow-card-in-use"], [data-testid="workflows-gallery-lede"], [data-testid="workflows-open-automations"]'));
    await targetsAndOverflow(page, '[data-testid="workflows-page"]');
    await shot("gallery");

    await page.goto(workflowSetupPath(PRICE.id));
    await fillPrice(page);
    // The confirmation is the shared plate button: its face is painted, not a background colour,
    // so this probe can't read it. Its contrast is the button component's own guarantee.
    await aa(page.locator('[data-testid="workflow-setup-form"] label, [data-testid="workflow-setup-form"] legend, [data-testid="workflow-setup-lines"] li, [data-testid="workflow-setup-advanced"]'));
    await shot("setup");

    await page.goto(workflowPath(partial.id));
    await aa(page.locator('[data-testid="workflow-unfinished"] strong, [data-testid="workflow-unfinished"] [role="status"] > span, [data-testid="workflow-unfinished"] li > span'));
    await shot("unfinished");
  });
}

test("an unfinished setup can be discarded, and the gallery opens (#2653)", async ({ page }) => {
  const partial = workflow({ state: "partial", status: "setup_unfinished", error: "the projects folder moved during setup", automation_id: null, parts: [] });
  const fake = await setup(page, [partial]);
  await page.goto(workflowPath(partial.id));
  await page.getByTestId("workflow-discard").click();
  await page.getByTestId("workflow-discard-confirm").click();
  await expect(page).toHaveURL(new RegExp(`${WORKFLOWS_PATH}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Workflow gallery");
  expect(fake.requests.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual([`/${partial.id}`]);
});
