/** Workflows (#2604), in a real browser on desktop and phone, both themes.
 *
 *  From the empty page a workflow is set up with three answers and one confirmation: the lines
 *  under "What it will do" are the server's, the button sends the digest of exactly those lines,
 *  and a second click is the same workflow. A workflow that can't be set up yet names what to fix
 *  and where, and nothing is sent. An unfinished setup lists what exists and continues; a part
 *  changed elsewhere is named and confirmed with the digest shown; Remove says what stays. A failed
 *  read is an error with Retry, never the empty state. Every control holds 44 px, nothing clips at
 *  phone width, text meets AA. The API is the stateful fake in `./workflows.ts`; what the page SENT
 *  is asserted. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { WORKFLOWS_ADD_PATH, WORKFLOWS_PATH, workflowPath, workflowSetupPath } from "../src/lib/routes";
import { mockAutomations } from "./automations";
import { animationsSettled } from "./nightjarShell";
import { ROSTER, mockRoster } from "./roster";
import { NEEDS, PRICE, REFUSED_FOLDER, mockWorkflows, workflow, type FakeWorkflow } from "./workflows";

const API = ROSTER.engines.find((e) => e.runtime === "api" && (e.status ?? "active") === "active")!.id;

async function setup(page: Page, initial: FakeWorkflow[] = []) {
  await mockAutomations(page, { engines: [{ id: API, ok: true, reason: "" }], automations: [] });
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

test("from the empty page: three answers, one confirmation, then the row with its schedule and a first run (#2604)", async ({ page }) => {
  const fake = await setup(page);
  await page.goto(WORKFLOWS_PATH);
  await expect(page.getByTestId("workflows-empty")).toContainText("No workflows yet");
  await targetsAndOverflow(page, '[data-testid="workflows-page"]');

  await page.getByTestId("workflows-empty-add").click();
  await expect(page).toHaveURL(new RegExp(`${WORKFLOWS_ADD_PATH.replace("?", "\\?")}$`));
  await expect(page.getByTestId("workflows-view-add")).toHaveAttribute("aria-current", "page");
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
  await expect(page.getByTestId("workflow-page")).toHaveAttribute("data-status", "on");
  await expect(page.getByTestId("workflow-result")).toContainText("A run is in progress.");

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

  await page.getByRole("link", { name: "Workflows", exact: true }).first().click();
  const row = page.getByTestId("workflow-row");
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId("workflow-status")).toHaveText("On");
  await expect(row.getByTestId("workflow-schedule")).toContainText("Fri 18:30");
  await expect(row.getByTestId("workflow-schedule")).toContainText("last run");
  await expect(row.getByRole("link", { name: "Open session" })).toHaveAttribute("href", /\/s\/claude-api\/first-run$/);
  await targetsAndOverflow(page, '[data-testid="workflows-page"]');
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
  await expect(page.getByTestId("workflow-page")).toHaveAttribute("data-status", "on");
  const sent = fake.requests.filter((r) => r.method === "POST" && r.path === "");
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({ folder: "/home/operator/projects/home-lab", consent: true });
  const whereLine = page.getByTestId("workflow-where");
  await expect(whereLine).toContainText("Runs in /home/operator/projects/home-lab (no project).");
  await expect(whereLine).toContainText("Its files are in workflows/watch-a-price-0000beef/.");
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');

  await page.getByTestId("workflow-remove").click();
  const dialog = page.getByTestId("workflow-remove-dialog");
  await expect(dialog).toContainText("Kept: the folder and everything in it, its sessions and its reports.");
  await expect(dialog).not.toContainText("its project");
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
  await expect(page.getByTestId("workflow-page")).toBeVisible();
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
  await expect(page.getByTestId("workflow-page")).toBeVisible();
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
  await page.goto(WORKFLOWS_PATH);
  const row = page.getByTestId("workflow-row");
  await expect(row.getByTestId("workflow-status")).toHaveText("Setup not finished");
  await expect(row.getByTestId("workflow-run")).toHaveCount(0);
  await row.getByRole("link", { name: "Finish setup" }).click();

  const box = page.getByTestId("workflow-unfinished");
  await expect(box.locator('li[data-step="project"]')).toContainText("Its project: created");
  await expect(box.locator('li[data-step="automation"]')).toContainText("started, not confirmed");
  await expect(box.locator('li[data-step="first_run"]')).toContainText("not created yet");
  await expect(box).toContainText("nothing is created twice");
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');
  await page.getByTestId("workflow-continue").click();
  await expect(page.getByTestId("workflow-page")).toHaveAttribute("data-status", "on");
  await expect(page.getByTestId("workflow-unfinished")).toHaveCount(0);
  expect(fake.requests.filter((r) => r.path.endsWith("/continue"))).toHaveLength(1);
});

test("a part changed elsewhere is named, and Confirm sends the digest of the lines shown (#2604)", async ({ page }) => {
  const changed = workflow({
    status: "needs_confirm",
    next_run_at: null,
    drift: {
      part: "automation",
      detail: "Its automation was edited in Workflows → Automations.",
      missing: false,
      confirm: true,
      lines: ["Start a session: Claude Code (API), every day at 08:00.", "Permission bypass: ON — unattended, with tool prompts suppressed."],
      scope_digest: "5c09e5c09e5c09e5c09e5c09e5c09e5c",
    },
  });
  const fake = await setup(page, [changed]);
  await page.goto(workflowPath(changed.id));
  const drift = page.getByTestId("workflow-drift");
  await expect(drift).toContainText("Its automation was edited in Workflows → Automations.");
  await expect(drift).toContainText("New runs are paused until you confirm");
  await expect(page.getByTestId("workflow-drift-lines")).toContainText("Permission bypass: ON");
  await expect(page.getByTestId("workflow-run")).toBeDisabled();
  // Its answers can't be changed over an edit it has not confirmed.
  await expect(page.getByTestId("workflow-change-form")).toHaveCount(0);
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');
  await page.getByTestId("workflow-confirm").click();
  await expect(page.getByTestId("workflow-drift")).toHaveCount(0);
  await expect(page.getByTestId("workflow-page")).toHaveAttribute("data-status", "on");
  expect(fake.requests.find((r) => r.path.endsWith("/confirm"))!.body).toEqual({
    scope_digest: "5c09e5c09e5c09e5c09e5c09e5c09e5c",
  });
});

test("a first run that may have started is said plainly and is not started again by the page (#2604)", async ({ page }) => {
  const fake = await setup(page, [workflow({ first_run: "uncertain" })]);
  await page.goto(workflowPath("02cdbcc4017e08eb"));
  const note = page.getByTestId("workflow-uncertain");
  await expect(note).toContainText("The first run may have started");
  await expect(note).toContainText("It was not started again");
  await expect(note.getByRole("link", { name: "Open this workflow’s runs" })).toBeVisible();
  await note.getByRole("button", { name: "Leave it" }).click();
  await expect(note).toHaveCount(0);
  expect(fake.requests.some((r) => r.path.endsWith("/run"))).toBe(false);
});

test("changing an answer shows what it will do, then saves with that digest; pause and resume (#2604)", async ({ page }) => {
  const fake = await setup(page, [workflow()]);
  await page.goto(workflowPath("02cdbcc4017e08eb"));
  const save = page.getByTestId("workflow-change-save");
  await expect(save).toBeDisabled();
  await page.getByTestId("wf-q-when-every").selectOption("hourly");
  await expect(page.getByTestId("workflow-change-lines")).toContainText("Every 1 hours");
  await save.click();
  await expect(page.getByTestId("workflow-schedule")).toContainText("Every 1 h");
  const patch = fake.requests.find((r) => r.method === "PATCH")!;
  expect(patch.body).toMatchObject({ consent: true, answers: { when: "hourly", targets: ["gpu 5080"] } });
  await expect(save).toBeDisabled();

  await page.getByTestId("workflow-pause").click();
  await expect(page.getByTestId("workflow-page")).toHaveAttribute("data-status", "paused");
  await page.getByTestId("workflow-resume").click();
  await expect(page.getByTestId("workflow-page")).toHaveAttribute("data-status", "on");
});

test("a workflow links its automation and its prompt template, and a form that no longer fits says where to change it (#2653)", async ({ page }) => {
  const tid = "wf-0123456789abcdef";
  await setup(page, [workflow({ template_id: tid, change_here: false })]);
  await page.goto(workflowPath("02cdbcc4017e08eb"));
  const blocks = page.getByTestId("workflow-blocks");
  await expect(blocks.getByRole("link", { name: "Open prompt template" })).toHaveAttribute("href", `/templates/${tid}`);
  await expect(blocks.getByRole("link", { name: "Open automation" })).toHaveAttribute(
    "href",
    "/mission/automations/7ffec9a6d0214521",
  );
  await expect(blocks).toContainText("waits for your approval before its next run");
  // The form that would overwrite what was done in the automation's editor is not offered.
  await expect(page.getByTestId("workflow-change-elsewhere")).toContainText("no longer fits this form");
  await expect(page.getByTestId("workflow-change-save")).toHaveCount(0);
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');
});

test("a workflow set up before templates shows no blocks and keeps its Change form (#2653)", async ({ page }) => {
  await setup(page, [workflow({ template_id: null })]);
  await page.goto(workflowPath("02cdbcc4017e08eb"));
  await expect(page.getByTestId("workflow-change-save")).toBeVisible();
  await expect(page.getByTestId("workflow-blocks")).toHaveCount(0);
});

test("Remove says what goes and what stays, and leaves a running session alone (#2604)", async ({ page }) => {
  const running = workflow({
    latest: { run_id: "r1", at: Math.floor(Date.now() / 1000) - 60, result_class: "pending", reason: "", session_key: "claude-api:live", result: null },
  });
  const fake = await setup(page, [running]);
  fake.activeSession = "claude-api:live";
  await page.goto(workflowPath(running.id));
  await page.getByTestId("workflow-remove").click();
  const dialog = page.getByTestId("workflow-remove-dialog");
  await expect(dialog).toContainText("Removed: its schedule and its instructions");
  await expect(dialog).toContainText("Kept: its project, its folder and files, its sessions and its reports");
  await expect(dialog.getByTestId("workflow-remove-running")).toContainText("Its session keeps running and is kept");
  await page.getByTestId("workflow-remove-confirm").click();
  await expect(page.getByTestId("workflows-empty")).toBeVisible();
  expect(fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
});

test("an open page picks up a finished run and a change made elsewhere without navigation (#2604)", async ({ page }) => {
  const running = workflow({
    first_run: "started",
    latest: { run_id: "r1", at: Math.floor(Date.now() / 1000) - 30, result_class: "pending", reason: "", session_key: "claude-api:first-run", result: null },
  });
  const fake = await setup(page, [running]);
  await page.goto(WORKFLOWS_PATH);
  const row = page.getByTestId("workflow-row");
  await expect(row.getByTestId("workflow-result")).toContainText("A run is in progress.");
  // The run finishes on the server; nobody touches the page.
  const w = fake.workflows[0];
  w.latest = { run_id: "r1", at: Math.floor(Date.now() / 1000) - 30, result_class: "ok", reason: "", session_key: "claude-api:first-run", result: { kind: "report", text: "3 prices checked, 1 dropped 12 percent." }, artifact: { id: "5449-5592-2107-4372", title: "Price watch" } };
  await expect(row.getByTestId("workflow-result")).toContainText("1 dropped 12 percent", { timeout: 20_000 });
  await expect(row.getByRole("link", { name: "Open report" })).toBeVisible();

  await row.getByTestId("workflow-open").click();
  await expect(page.getByTestId("workflow-result")).toContainText("1 dropped 12 percent");
  // Paused elsewhere (its automation's own page): the open workflow says so by itself.
  w.status = "paused";
  w.next_run_at = null;
  await expect(page.getByTestId("workflow-page")).toHaveAttribute("data-status", "paused", { timeout: 20_000 });
  await expect(page.getByTestId("workflow-resume")).toBeVisible();
});

test("a run whose agent stopped with an error says so, with what the agent said (#2604)", async ({ page }) => {
  const at = Math.floor(Date.now() / 1000) - 120;
  const said = "You've hit your weekly limit · resets Dec 17, 1am (Europe/Bucharest)";
  const failed = workflow({
    id: "0004failed000000",
    title: "Keep a report up to date",
    // As the server sends it: the run is "ok" (its session was started), and still listed open.
    latest: { run_id: "r1", at, result_class: "ok", reason: "session started and briefed", session_key: "claude-api:live", result: null, open: true, agent_error: said },
  });
  await setup(page, [failed]);
  await page.goto(WORKFLOWS_PATH);
  const row = page.locator(`[data-testid="workflow-row"][data-id="${failed.id}"]`);
  await expect(row).toContainText("The last run made no report: its agent stopped with an error.");
  await expect(row).toContainText(said);
  await expect(row).not.toContainText("in progress");
  await targetsAndOverflow(page, '[data-testid="workflows-page"]');

  await page.goto(workflowPath(failed.id));
  await expect(page.getByTestId("workflow-result")).toHaveAttribute("data-run", "failed");
  await expect(page.getByTestId("workflow-result")).toContainText(said);
  const help = page.getByTestId("workflow-failed-help");
  await expect(help).toContainText("choose Run now");
  expect(await contrast(help)).toBeGreaterThanOrEqual(4.5);
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');
});

test("a run that waits on a tool request, and one that was refused, say so with what to do (#2604)", async ({ page }) => {
  const at = Math.floor(Date.now() / 1000) - 120;
  const run = { run_id: "r1", at, result_class: "ok", reason: "session started and briefed", session_key: "claude-api:live", result: null, request_wait_minutes: 10 };
  const asked = workflow({ id: "0001asked0000000", title: "Watch a price", latest: { ...run, open: true, request: "asked", request_at: at + 30 } });
  const refused = workflow({ id: "0002refused00000", title: "Keep a report up to date", latest: { ...run, open: false, request: "refused", request_at: at + 90 } });
  const working = workflow({ id: "0003working00000", title: "Watch another price", latest: { ...run, open: true, request: null } });
  await setup(page, [asked, refused, working]);
  await page.goto(WORKFLOWS_PATH);
  const row = (id: string) => page.locator(`[data-testid="workflow-row"][data-id="${id}"]`);
  await expect(row(asked.id)).toContainText("A run asked to use a tool and waits for your answer.");
  await expect(row(refused.id)).toContainText("got no answer for 10 minutes and was refused");
  // A run at work is said to be at work: its outcome is already "ok" while its session is open.
  await expect(row(working.id)).toContainText("A run is in progress.");
  await expect(row(working.id)).not.toContainText("finished without a report");
  await targetsAndOverflow(page, '[data-testid="workflows-page"]');

  await page.goto(workflowPath(asked.id));
  await expect(page.getByTestId("workflow-result")).toHaveAttribute("data-run", "asked");
  const help = page.getByTestId("workflow-request-help");
  await expect(help).toContainText("Open the session to answer.");
  await expect(help).toContainText("within 10 minutes is refused");
  await expect(page.getByTestId("workflow-result").getByRole("link", { name: "Open session" })).toHaveAttribute("href", /\/s\/claude-api\/live$/);
  expect(await contrast(help)).toBeGreaterThanOrEqual(4.5);
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');

  await page.goto(workflowPath(refused.id));
  await expect(page.getByTestId("workflow-result")).toHaveAttribute("data-run", "refused");
  await expect(page.getByTestId("workflow-request-help")).toContainText("Choose Run now while you are here");
  await expect(page.getByTestId("workflow-request-help")).toContainText("“always” answer");
  await targetsAndOverflow(page, '[data-testid="workflow-page"]');
});

test("a failed read is an error with Retry, never the empty state (#2604)", async ({ page }) => {
  const fake = await setup(page, [workflow()]);
  fake.failList = 503;
  await page.goto(WORKFLOWS_PATH);
  await expect(page.getByTestId("workflows-error")).toContainText("Couldn’t load your workflows");
  await expect(page.getByTestId("workflows-empty")).toHaveCount(0);
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("workflow-row")).toHaveCount(1);
});

for (const theme of ["dark", "light"] as const) {
  test(`text meets AA on the list, the form and a workflow's notices — ${theme} (#2604)`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    const changed = workflow({
      id: "aaaa000000000001",
      title: "Keep a report up to date",
      status: "changed",
      drift: { part: "schedule", detail: "Its schedule was edited in Workflows → Automations.", missing: false, confirm: false, lines: ["Start a session: Claude Code (API)."], scope_digest: "d" },
    });
    const ok = workflow({
      latest: { run_id: "r", at: Math.floor(Date.now() / 1000) - 600, result_class: "ok", reason: "", session_key: "claude-api:done", result: { kind: "report", text: "3 prices checked, 1 dropped 12 percent." }, artifact: { id: "5449-5592-2107-4372", title: "Price watch" } },
    });
    await setup(page, [ok, changed]);
    const shot = async (name: string) => {
      await animationsSettled(page);
      await page.screenshot({ path: info.outputPath(`impl-${name}-${info.project.name}-${theme}.png`), fullPage: true });
    };
    const aa = async (loc: Locator) => {
      for (const el of await loc.all())
        expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    };

    await page.goto(WORKFLOWS_PATH);
    await expect(page.getByTestId("workflow-row")).toHaveCount(2);
    await aa(page.locator('[data-testid="workflow-status"], [data-testid="workflow-schedule"], [data-testid="workflow-result"], [data-testid="workflows-view-yours"], [data-testid="workflows-view-add"]'));
    await aa(page.getByTestId("workflow-result").getByRole("link"));
    await targetsAndOverflow(page, '[data-testid="workflows-page"]');
    await shot("yours");

    await page.goto(WORKFLOWS_ADD_PATH);
    await expect(page.getByTestId("workflow-card")).toHaveCount(2);
    await aa(page.locator('[data-testid="workflow-card"] h2, [data-testid="workflow-card"] p, [data-testid="workflow-card-ready"]'));
    await shot("add");

    await page.goto(workflowSetupPath(PRICE.id));
    await fillPrice(page);
    // The confirmation is the shared plate button: its face is painted, not a background colour,
    // so this probe can't read it. Its contrast is the button component's own guarantee.
    await aa(page.locator('[data-testid="workflow-setup-form"] label, [data-testid="workflow-setup-form"] legend, [data-testid="workflow-setup-lines"] li, [data-testid="workflow-setup-advanced"]'));
    await shot("setup");

    await page.goto(workflowPath(changed.id));
    await aa(page.locator('[data-testid="workflow-drift"] strong, [data-testid="workflow-drift"] > span, [data-testid="workflow-drift-lines"] li'));
    await shot("changed");
  });
}
