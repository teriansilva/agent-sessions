/** First run in four steps (#2624, epic #2603 P3), in a real browser on desktop and phone.
 *
 *  A fresh install goes Secure → Agents → AI → First workflow and lands on a running workflow's
 *  page: one install request through the Workflows installer, setup recorded as done, and no visit
 *  to the Library on the way. The usage analytics choice starts with nothing picked and is saved
 *  only when one is. A missing API agent or projects folder is fixed in place. Every step that
 *  left the wizard opens from Help → More to set up. Every control holds 44 px, nothing clips at
 *  phone width, text meets AA in both themes. Mocked API; the workflows fake is `./workflows.ts`,
 *  and what the page SENT is asserted. */
import { expect, test, type Page } from "@playwright/test";

import { DASHBOARD_PATH, automationPath } from "../src/lib/routes";
import { MORE_SETUP } from "../src/routes/onboardingSteps";
import { meetsAA, targetsAndOverflow } from "./measure";
import { animationsSettled } from "./nightjarShell";
import { mockRoster } from "./roster";
import { NEEDS, REPORT, WF_AUTOMATION_ID, mockWorkflows, type WorkflowFake } from "./workflows";

const NOOP_WS = `window.WebSocket = class { constructor(){ this.readyState = 0 } send(){} close(){} addEventListener(){} removeEventListener(){} };`;
const PANE = '[data-testid="setup-pane"]';
const HOME = "/home/operator";

interface App {
  fake: WorkflowFake;
  /** Every `POST /api/prefs` body, in order. */
  prefs: Record<string, unknown>[];
  /** Every `POST /api/fs/mkdir` body. */
  mkdirs: Record<string, unknown>[];
  /** Paths the app navigated to. */
  visited: string[];
}

async function setup(
  page: Page,
  { onboarded = false, needs = [] as typeof NEEDS }: { onboarded?: boolean; needs?: typeof NEEDS } = {},
): Promise<App> {
  await page.addInitScript(NOOP_WS);
  // Catch-all first: Playwright consults the most recently registered route first.
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }),
  );
  await page.route("**/api/projects**", (r) => r.fulfill({ json: { projects: [] } }));
  await page.route("**/api/pulse/notifications**", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
  await page.route("**/api/plugins**", (r) =>
    r.fulfill({
      json: { feed: { state: "ready", error: null }, catalog: [], plugins: [], operations: [], roster_generation: 1, roster_revision: null },
    }),
  );
  await page.route("**/api/ai-review/providers", (r) => r.fulfill({ json: { providers: [] } }));
  await page.route(/\/api\/fs\/dirs(\?.*)?$/, (r) => r.fulfill({ json: { path: HOME, home: HOME, dirs: [] } }));
  const app: App = { fake: null as unknown as WorkflowFake, prefs: [], mkdirs: [], visited: [] };
  await page.route("**/api/fs/mkdir", (r) => {
    const body = r.request().postDataJSON() as { parent: string; name: string };
    app.mkdirs.push(body);
    return r.fulfill({ json: { path: `${body.parent}/${body.name}` } });
  });
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "none",
        terminal_backend: "ws",
        new_session_engines: ["claude"],
        onboarded,
        analytics: { enabled: false, decided: false, available: true },
      },
    }),
  );
  await page.route("**/api/prefs", (r) => {
    if (r.request().method() !== "POST") return r.fulfill({ json: {} });
    const body = r.request().postDataJSON() as Record<string, unknown>;
    app.prefs.push(body);
    // Setting a projects folder is what the `project_root` need waits for.
    if (body.project_roots) {
      app.fake.needs = app.fake.needs.filter((n) => n.code !== "project_root");
      app.fake.previewNeeds = app.fake.previewNeeds.filter((n) => n.code !== "project_root");
    }
    return r.fulfill({
      json: "analytics_consent" in body
        ? { analytics: { enabled: body.analytics_consent, decided: true, available: true } }
        : {},
    });
  });
  await mockRoster(page);
  app.fake = await mockWorkflows(page);
  app.fake.needs = needs;
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) app.visited.push(new URL(f.url()).pathname);
  });
  return app;
}

const wizard = (page: Page) => page.getByRole("dialog", { name: "Set up BattleLab" });

/** Secure → Agents → AI → First workflow, by each step's own forward control. */
async function toWorkflowStep(page: Page) {
  const dialog = wizard(page);
  await expect(dialog.getByRole("heading", { name: "Secure your deck" })).toBeVisible();
  await dialog.getByRole("button", { name: /^continue/i }).click();
  await expect(dialog.getByRole("heading", { name: "Your agents" })).toBeVisible();
  await dialog.getByRole("button", { name: /^next/i }).click();
  await expect(dialog.getByRole("heading", { name: "Set up your AI" })).toBeVisible();
  await dialog.getByRole("button", { name: /i'll do this later/i }).click();
  await expect(dialog.getByTestId("setup-workflow-step")).toBeVisible();
  return dialog;
}

test("a fresh install reaches a running first workflow in four steps, without the Library (#2624)", async ({ page }) => {
  const app = await setup(page);
  await page.goto(DASHBOARD_PATH);
  const dialog = wizard(page);

  // Four steps, named; the first is current.
  const rail = dialog.getByRole("navigation", { name: "Setup steps" });
  await expect(rail).toContainText("Secure");
  await expect(rail.locator('[aria-current="step"]')).toContainText("Secure");
  for (const label of ["Agents", "AI", "First workflow"]) await expect(rail).toContainText(label);
  await expect(rail).not.toContainText(/Tour|Launch|HQ contact|Connect HQ|First project|Your system/);

  // The analytics choice: nothing picked, and nothing saved by moving on.
  await expect(dialog.getByRole("radio", { name: "Share usage analytics" })).not.toBeChecked();
  await expect(dialog.getByRole("radio", { name: "Don’t share" })).not.toBeChecked();
  await targetsAndOverflow(page, PANE);

  await dialog.getByRole("button", { name: /^continue/i }).click();
  await expect(dialog.getByRole("heading", { name: "Your agents" })).toBeVisible();
  await targetsAndOverflow(page, PANE);
  await dialog.getByRole("button", { name: /^next/i }).click();
  await expect(dialog.getByRole("heading", { name: "Set up your AI" })).toBeVisible();
  await dialog.getByRole("button", { name: /i'll do this later/i }).click();

  // The cards are the Workflows page's; picking one opens its form in place.
  const cards = dialog.getByTestId("workflow-card");
  await expect(cards).toHaveCount(2);
  await targetsAndOverflow(page, PANE);
  await cards.filter({ hasText: REPORT.title }).click();
  await expect(dialog.getByRole("heading", { name: REPORT.title })).toBeVisible();
  await dialog.getByTestId("wf-q-topic").fill("Heat pump subsidies");
  await expect(dialog.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
  await expect(dialog.getByTestId("workflow-setup-lines")).toContainText("Run once now");
  await targetsAndOverflow(page, PANE);

  expect(app.prefs).toEqual([]);
  await dialog.getByTestId("workflow-setup-confirm").click();

  // The automation it set up: that page is where it is watched (#2653).
  await expect(page).toHaveURL(new RegExp(`${automationPath(WF_AUTOMATION_ID)}$`));
  await expect(dialog).toBeHidden();

  const installs = app.fake.requests.filter((r) => r.method === "POST" && r.path === "");
  expect(installs).toHaveLength(1);
  expect(installs[0].body).toMatchObject({
    definition_id: REPORT.id,
    answers: { topic: "Heat pump subsidies" },
    consent: true,
    run_now: true,
  });
  expect(app.fake.workflows[0].first_run).toBe("started");
  // Setup is recorded as done exactly once; no analytics decision was invented.
  expect(app.prefs.filter((p) => p.onboarded === true)).toHaveLength(1);
  expect(app.prefs.some((p) => "analytics_consent" in p)).toBe(false);
  // Nothing on the way went through the Library or the automation editor. Where it ends is the
  // page of the automation it set up (#2653): that is where a set-up workflow is watched.
  expect(app.visited.filter((p) => /^\/(library|templates|mission\/automations)/.test(p))).toEqual([
    automationPath(WF_AUTOMATION_ID),
  ]);
});

test("the analytics choice is saved only when one is picked (#2624)", async ({ page }) => {
  const app = await setup(page);
  await page.goto(DASHBOARD_PATH);
  const dialog = wizard(page);
  await dialog.getByRole("radio", { name: "Don’t share" }).check();
  await dialog.getByRole("button", { name: /^continue/i }).click();
  await expect(dialog.getByRole("heading", { name: "Your agents" })).toBeVisible();
  expect(app.prefs).toEqual([{ analytics_consent: false }]);
});

test("a missing agent and a missing projects folder are fixed in place (#2624)", async ({ page }) => {
  const app = await setup(page, { needs: NEEDS });
  await page.goto(DASHBOARD_PATH);
  const dialog = await toWorkflowStep(page);
  const needs = dialog.getByTestId("setup-workflow-needs");
  await expect(needs.locator("[data-need]")).toHaveCount(2);
  await expect(dialog.getByTestId("workflow-card")).toHaveCount(0);
  await targetsAndOverflow(page, PANE);

  // No agent: back to the wizard's own Agents step, not out of setup.
  await dialog.getByTestId("setup-workflow-agents").click();
  await expect(dialog.getByRole("heading", { name: "Your agents" })).toBeVisible();
  await dialog.getByRole("button", { name: /^next/i }).click();
  await dialog.getByRole("button", { name: /i'll do this later/i }).click();

  // The agent is there now (the server's answer changes); the folder is still missing.
  app.fake.needs = NEEDS.filter((n) => n.code !== "api_agent");
  await dialog.getByTestId("setup-workflow-recheck").click();
  await expect(needs.locator("[data-need]")).toHaveCount(1);
  await expect(needs).toContainText("the session list shows sessions from that folder");
  expect(app.mkdirs).toEqual([]);
  expect(app.prefs).toEqual([]);

  await dialog.getByTestId("setup-workflow-make-folder").click();
  await expect(dialog.getByTestId("workflow-card")).toHaveCount(2);
  expect(app.mkdirs).toEqual([{ parent: HOME, name: "BattleLab" }]);
  expect(app.prefs).toEqual([{ project_roots: [`${HOME}/BattleLab`] }]);
});

test("a missing folder only the preview found is fixed in place, and the form comes back with its answers (#2624)", async ({
  page,
}) => {
  const app = await setup(page);
  // The definitions say ready; the preview then finds the projects folder gone.
  app.fake.previewNeeds = NEEDS.filter((n) => n.code === "project_root");
  await page.goto(DASHBOARD_PATH);
  const dialog = await toWorkflowStep(page);
  await dialog.getByTestId("workflow-card").filter({ hasText: REPORT.title }).click();
  await dialog.getByTestId("wf-q-topic").fill("Heat pump subsidies");
  const needs = dialog.getByTestId("setup-workflow-needs");
  await expect(needs.locator("[data-need]")).toHaveCount(1);
  await expect(dialog.getByTestId("workflow-setup-confirm")).toHaveCount(0);
  await targetsAndOverflow(page, PANE);

  await dialog.getByTestId("setup-workflow-make-folder").click();
  // The form is back without a detour, with what was typed, and can be confirmed.
  await expect(dialog.getByTestId("wf-q-topic")).toHaveValue("Heat pump subsidies");
  await expect(dialog.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
  await expect(dialog.getByTestId("workflow-setup-confirm")).toBeEnabled();
  expect(app.prefs).toEqual([{ project_roots: [`${HOME}/BattleLab`] }]);
  await dialog.getByTestId("workflow-setup-confirm").click();
  await expect(page).toHaveURL(new RegExp(`${automationPath(WF_AUTOMATION_ID)}$`));
  expect(app.fake.workflows).toHaveLength(1);
});

test("a failed read of the workflows is an error with Retry, and setup can still finish (#2624)", async ({ page }) => {
  const app = await setup(page);
  let fail = true;
  await page.route(/\/api\/workflows\/definitions$/, (r) => {
    if (!fail) return r.fallback();
    return r.fulfill({ status: 503, json: { detail: "the workflows store is busy" } });
  });
  await page.goto(DASHBOARD_PATH);
  const dialog = await toWorkflowStep(page);
  await expect(dialog.getByTestId("setup-workflow-error")).toContainText("Couldn’t load the workflows");
  await expect(dialog.getByTestId("workflow-card")).toHaveCount(0);
  await targetsAndOverflow(page, PANE);
  fail = false;
  await dialog.getByRole("button", { name: /retry/i }).click();
  await expect(dialog.getByTestId("workflow-card")).toHaveCount(2);

  await dialog.getByTestId("setup-workflow-finish").click();
  await expect(dialog).toBeHidden();
  expect(app.prefs.filter((p) => p.onboarded === true)).toHaveLength(1);
  expect(app.fake.requests.filter((r) => r.method === "POST" && r.path === "")).toEqual([]);
});

test("an install whose answer was lost is rejoined, not repeated, after leaving the form (#2624)", async ({
  page,
}) => {
  const app = await setup(page);
  app.fake.dropInstallAnswers = 1;
  await page.goto(DASHBOARD_PATH);
  const dialog = await toWorkflowStep(page);

  const fill = async () => {
    await dialog.getByTestId("workflow-card").filter({ hasText: REPORT.title }).click();
    await dialog.getByTestId("wf-q-topic").fill("Heat pump subsidies");
    await expect(dialog.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
    await dialog.getByTestId("workflow-setup-confirm").click();
  };
  await fill();
  // The server installed it; the page only knows the request failed, and says so.
  await expect(dialog.getByTestId("workflow-setup-error")).toBeVisible();
  expect(app.fake.workflows).toHaveLength(1);
  await expect(dialog).toBeVisible();

  // Leave the form (it unmounts) and set the same workflow up again.
  await dialog.getByTestId("workflow-setup-back").click();
  await expect(dialog.getByTestId("workflow-card")).toHaveCount(2);
  await fill();
  await expect(page).toHaveURL(new RegExp(`${automationPath(WF_AUTOMATION_ID)}$`));

  const installs = app.fake.requests.filter((r) => r.method === "POST" && r.path === "");
  expect(installs).toHaveLength(2);
  expect(installs[1].body?.request_id).toBe(installs[0].body?.request_id);
  expect(app.fake.workflows).toHaveLength(1);
});

test("every step that left the wizard opens from Help → More to set up (#2624)", async ({ page }) => {
  await setup(page, { onboarded: true });
  await page.goto(DASHBOARD_PATH);
  const more = page.getByRole("dialog", { name: "More to set up" });
  const open = async () => {
    await page.getByTestId("operator-menu").click();
    await page.getByRole("menuitem", { name: "More to set up" }).click();
    await expect(more).toBeVisible();
  };

  await open();
  await targetsAndOverflow(page, PANE);
  await expect(more.getByTestId("more-setup").getByRole("listitem")).toHaveCount(MORE_SETUP.length);

  for (const m of MORE_SETUP.filter((x) => x.to)) {
    if (!(await more.isVisible())) await open();
    await more.getByTestId(`more-setup-${m.id}`).click();
    await expect(more).toBeHidden();
    const want = new URL(m.to!, "http://x");
    await expect.poll(() => new URL(page.url()).pathname).toBe(want.pathname);
    if (want.hash) expect(new URL(page.url()).hash).toBe(want.hash);
  }

  // The tour is an overlay of its own, and setup can be run again from here.
  await open();
  await more.getByTestId("more-setup-tour").click();
  const tour = page.getByRole("dialog", { name: "Tour" });
  await expect(tour).toBeVisible();
  await tour.getByRole("button", { name: "Close" }).click();
  await open();
  await more.getByRole("button", { name: "Run setup again" }).click();
  await expect(wizard(page).getByRole("heading", { name: "Secure your deck" })).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  test(`setup's text meets AA on every step — ${theme} (#2624)`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    const app = await setup(page, { needs: NEEDS });
    await page.goto(DASHBOARD_PATH);
    const dialog = wizard(page);
    const shot = async (name: string) => {
      await animationsSettled(page);
      await page.screenshot({ path: info.outputPath(`impl-${name}-${info.project.name}-${theme}.png`) });
    };
    await expect(dialog.getByRole("heading", { name: "Secure your deck" })).toBeVisible();
    await meetsAA(dialog.locator(`${PANE} h2, ${PANE} p, ${PANE} legend, ${PANE} label > span, ${PANE} summary`));
    await meetsAA(dialog.getByRole("navigation", { name: "Setup steps" }).locator("span[aria-current]"));
    await shot("secure");

    await toWorkflowStep(page);
    await expect(dialog.getByTestId("setup-workflow-needs")).toBeVisible();
    await meetsAA(dialog.locator('[data-testid="setup-workflow-needs"] strong, [data-testid="setup-workflow-needs"] span'));
    await shot("needs");

    app.fake.needs = [];
    await dialog.getByTestId("setup-workflow-recheck").click();
    await expect(dialog.getByTestId("workflow-card")).toHaveCount(2);
    // The same cards as the gallery (#2653): each names the building blocks it sets up.
    await expect(dialog.getByTestId("workflow-card-sets-up")).toHaveText(["Blocks it sets up: 4", "Blocks it sets up: 2"]);
    await meetsAA(dialog.locator(`${PANE} h2, [data-testid="workflow-card"] > span:not(:last-child), [data-testid="workflow-card-ready"]`));
    await shot("cards");

    await dialog.getByTestId("workflow-card").filter({ hasText: REPORT.title }).click();
    await dialog.getByTestId("wf-q-topic").fill("Heat pump subsidies");
    await expect(dialog.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
    await meetsAA(dialog.locator('[data-testid="workflow-setup-form"] label, [data-testid="workflow-setup-lines"] li, [data-testid="workflow-setup-advanced"]'));
    await shot("form");

    await dialog.getByRole("button", { name: "Close" }).click();
    await page.getByTestId("operator-menu").click();
    await page.getByRole("menuitem", { name: "More to set up" }).click();
    const more = page.getByRole("dialog", { name: "More to set up" });
    await meetsAA(more.locator('[data-testid="more-setup"] span'));
    await shot("more");
  });
}
