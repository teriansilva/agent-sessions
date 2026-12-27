import { expect, test, type Page } from "@playwright/test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { PY_STACK_AVAILABLE, startStack, type Stack } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { loadDespiteNetworkChange } from "./networkChange";

/** A gallery item set up through the REAL server, and its automation's first run (#2642).
 *
 *  `appmode-first-run.spec.ts` stops where the server says "needs an API agent": the plain stack
 *  has only a terminal stand-in. This stack (`startStack({ api: true })`, see
 *  `tests/appmode/serve_api.py`) can run real API sessions on a scripted Claude, so the journey
 *  goes all the way: the gallery, the one setup form with "run once now", the automation's page,
 *  and a first run that really started a session and briefed it.
 *
 *  Everything between the browser and the agent binary is production: the server's own
 *  definitions and preview, the install and its journal, the automation store, the runner, the
 *  structured session and its worker. Only the binary is scripted (it echoes the brief), and the
 *  service manager is a plain child process, because the CI runner has no systemd user manager.
 *
 *  The run also produces its RESULT the way a real agent's does. With "Sessions can report to HQ"
 *  on, the worker hands the agent the HQ report tool for this launch (`--mcp-config`). The
 *  scripted agent does what the tool's instructions and the workflow's step 5 ask: it calls
 *  `hq_report` with `done`, by starting the real MCP server from that config and speaking MCP to
 *  it. Like the CLI, it asks first, and a workflow's session never skips that, so the report
 *  waits for the operator: this test allows it in the session, as the guide says to. Then the
 *  result is where the product puts it: the workflow's latest result, the session's "agent says"
 *  line and the workflow's "finished" notification.
 *
 *  What it does NOT prove: the session's closing, an idle sweep a minute later. Nor an artifact:
 *  the scripted agent publishes none. */
test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

const ITEM = "watch-a-price";
const TARGET = "A blue kettle";
/** The line the scripted agent reports as done: `REPORT_SUMMARY` in `tests/appmode/serve_api.py`. */
const REPORT = "A blue kettle: 24.90 EUR, no price drop since the last run.";
const REPORT_TOOL = "mcp__battlelab_hq__hq_report";

let stack: Stack;
test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  stack = await startStack({ api: true });
});
test.afterAll(async () => {
  await stack?.stop();
});

const origin = () => `http://127.0.0.1:${stack.appPort}`;

interface Definitions {
  engines: { id: string }[];
  definitions: { id: string; needs: { code: string }[] }[];
}
interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  action: { kind: string; engine: string; folder: string; message: { template_id: string; values: Record<string, string> } };
  made_from: { kind: string; item: string; install: string; template_id?: string } | null;
}
interface Run {
  id: string;
  state: string;
  outcome: string | null;
  reason: string;
  session_key: string | null;
  steps?: { step: string }[];
}
interface Template {
  id: string;
  body: string;
  tags: string[];
}
/** An installed workflow as `GET /api/workflows` lists it: its latest run and that run's result. */
interface Installed {
  id: string;
  automation_id: string | null;
  latest: { run_id: string; session_key: string; result: { kind: string; text: string } | null } | null;
}
interface Notice {
  title: string;
  reason: string;
  action_id: string;
  source: { kind: string; id: string; name: string } | null;
}
interface SessionView {
  state: string;
  pending_requests: { kind: string; payload: { input?: Record<string, unknown> } }[];
  turns: { state: string; tools?: { name: string; outcome: string }[] }[];
}

async function read<T>(page: Page, path: string): Promise<T> {
  const res = await page.request.get(`${origin()}${path}`);
  expect(res.status(), `GET ${path}: ${await res.text()}`).toBe(200);
  return (await res.json()) as T;
}

/** The app's own authenticated write, with the CSRF token it hands a page. */
async function write<T>(page: Page, path: string, data: unknown): Promise<T> {
  const csrf = (await read<{ csrf: string }>(page, "/api/config")).csrf;
  const res = await page.request.post(`${origin()}${path}`, {
    data,
    headers: { "X-CSRF-Token": csrf, Origin: origin() },
  });
  expect(res.status(), `POST ${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}

const automations = async (page: Page) => (await read<{ automations: Automation[] }>(page, "/api/automations")).automations;
const runsOf = async (page: Page, id: string) =>
  (await read<{ runs: Run[] }>(page, `/api/automations/${id}/runs`)).runs;
/** The workflow record of an automation, with its latest result. */
const installed = async (page: Page, automationId: string) =>
  (await read<{ workflows: Installed[] }>(page, "/api/workflows")).workflows.find(
    (w) => w.automation_id === automationId,
  );
/** The bell's "finished" rows. */
const finishedNotices = async (page: Page) =>
  (await read<{ notifications: Notice[] }>(page, "/api/pulse/notifications")).notifications.filter((n) =>
    n.title.startsWith("Workflow finished"),
  );

test("a gallery item set up through the real server runs once and reports its result, and a repeated request makes nothing twice", async ({
  page,
}, info) => {
  // A place for projects, made the way first-run setup makes it: a real folder, a real pref.
  const { home } = await read<{ home: string }>(page, "/api/fs/dirs");
  const made = await write<{ path: string }>(page, "/api/fs/mkdir", { parent: home, name: "BattleLab" });
  await write(page, "/api/prefs", { project_roots: [made.path] });
  // Settings → HQ → "Sessions can report to HQ" (off by default): the operator's switch that
  // gives a new session the report tool. Without it no launch carries the tool.
  expect(await write<{ hq_reports: boolean }>(page, "/api/prefs", { hq_reports: true })).toMatchObject({
    hq_reports: true,
  });

  // The server itself says the item can be set up: an API agent that can start unattended, and
  // a projects folder. (On the plain stack this is where the journey ends.)
  await expect
    .poll(
      async () => {
        const d = await read<Definitions>(page, "/api/workflows/definitions");
        return { engines: d.engines.length > 0, needs: d.definitions.find((x) => x.id === ITEM)?.needs };
      },
      { timeout: 30_000 },
    )
    .toEqual({ engines: true, needs: [] });
  expect(await automations(page)).toEqual([]);

  // The gallery, then the one setup form.
  const card = page.locator(`[data-testid="workflow-card"][data-id="${ITEM}"]`);
  // Loaded again when another job's network change broke the load (#2926).
  await loadDespiteNetworkChange(
    page,
    () => page.goto(`${origin()}/workflows?view=add`),
    (timeout) => expect(card.getByTestId("workflow-card-ready")).toHaveText("Ready to set up", { timeout }),
    { timeout: 15_000 },
  );
  await expect(card.getByTestId("workflow-card-in-use")).toHaveText("Not set up yet");
  await card.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Watch a price");
  await page.getByTestId("wf-q-targets").fill(TARGET);
  // What it will do is the server's preview of exactly these answers.
  await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
  await expect(page.getByTestId("workflow-blocks").locator('[data-kind="template"]')).toBeVisible();
  await page.getByTestId("workflow-setup-advanced").click();
  await expect(page.getByTestId("workflow-setup-run-now")).toBeChecked();
  const confirm = page.getByTestId("workflow-setup-confirm");
  await expect(confirm).toHaveText("Set up and run now");

  const sending = page.waitForRequest(
    (r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/workflows",
  );
  await confirm.click();
  const sent = (await sending).postDataJSON() as Record<string, unknown>;
  expect(sent).toMatchObject({ definition_id: ITEM, run_now: true, consent: true });
  expect(typeof sent.request_id).toBe("string");

  // It lands on the AUTOMATION's page (#2653): there is no workflow page.
  await expect(page.getByTestId("automation-runs")).toBeVisible();
  const [automation, ...others] = await automations(page);
  expect(others).toEqual([]);
  expect(new URL(page.url()).pathname.endsWith(`/automations/${automation.id}`)).toBe(true);
  expect(automation.name).toBe("Watch a price");
  expect(automation.enabled).toBe(true);
  expect(automation.made_from).toMatchObject({ kind: "workflow_gallery", item: ITEM });
  expect(automation.action).toMatchObject({ kind: "start_session", engine: "claude-api" });
  // Its folder is a real one inside the projects folder.
  expect(automation.action.folder.startsWith(join(made.path, ITEM))).toBe(true);
  expect(statSync(automation.action.folder).isDirectory()).toBe(true);

  // The instructions are a prompt template with the slots left in; the answers are the
  // automation's values for them.
  const templateId = automation.made_from?.template_id;
  expect(templateId).toBe(automation.action.message.template_id);
  const templates = (await read<{ templates: Template[] }>(page, "/api/templates")).templates;
  const template = templates.find((t) => t.id === templateId);
  expect(template, "the prompt template the setup made").toBeTruthy();
  expect(template!.body).toContain("{{targets}}");
  expect(template!.tags).toContain("workflow");
  expect(automation.action.message.values.targets).toContain(TARGET);

  // The first run: one run, which really started a session and briefed it.
  await expect
    .poll(async () => (await runsOf(page, automation.id)).map((r) => r.outcome), { timeout: 120_000 })
    .toEqual(["ok"]);
  const [first] = await runsOf(page, automation.id);
  const run = await read<Run>(page, `/api/automations/runs/${first.id}`);
  const steps = (run.steps ?? []).map((s) => s.step);
  for (const step of ["launching", "launched", "briefed"]) expect(steps).toContain(step);
  expect(run.session_key).toMatch(/^claude-api:/);

  // And the page shows it: the run, and its steps down to the brief.
  const row = page.getByTestId("run-row");
  await loadDespiteNetworkChange(page, () => page.reload(), (timeout) => expect(row).toHaveCount(1, { timeout }), {
    timeout: 15_000,
  });
  await row.click();
  await expect(page.getByTestId("run-steps").locator('[data-step="briefed"]')).toBeVisible();

  // The result. The agent wants to report its line to HQ and asks first: a workflow's session
  // never skips a tool prompt, so until the operator answers nothing is reported.
  const sessionKey = run.session_key!;
  const sessionApi = `/api/structured/sessions/${encodeURIComponent(sessionKey)}`;
  await expect
    .poll(async () => (await read<SessionView>(page, sessionApi)).pending_requests.map((r) => r.kind), {
      timeout: 60_000,
    })
    .toEqual([REPORT_TOOL]);
  const [asked] = (await read<SessionView>(page, sessionApi)).pending_requests;
  expect(asked.payload.input).toEqual({ state: "done", summary: REPORT });
  expect((await installed(page, automation.id))?.latest).toMatchObject({ run_id: first.id, result: null });
  expect(await finishedNotices(page)).toEqual([]);

  // The operator opens the run's session and allows it, once.
  await page.goto(`${origin()}/s/claude-api/${sessionKey.split(":")[1]}`);
  // On a desktop a session opened by its link asks once how to open it, and the operator picks
  // full screen. On a phone there is no chooser (`EntryLinks`: ≤800 px opens it directly).
  const how = page.getByRole("dialog", { name: "Open session" });
  if (info.project.name === "desktop") {
    await expect(how).toBeVisible({ timeout: 30_000 });
    await how.getByRole("button", { name: /Full screen/i }).click();
  }
  await expect(how).toHaveCount(0);
  const pane = page.getByTestId("structured-pane");
  await expect(pane).toBeVisible({ timeout: 30_000 });
  const request = pane.getByTestId("structured-request");
  await expect(request).toHaveCount(1, { timeout: 30_000 });
  await expect(request).toContainText(REPORT);
  await request.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(request).toHaveCount(0, { timeout: 30_000 });

  // The call went through the launch's own report tool and the turn ended.
  await expect
    .poll(async () => (await read<SessionView>(page, sessionApi)).turns.map((t) => t.state), { timeout: 60_000 })
    .toEqual(["completed"]);
  const [turn] = (await read<SessionView>(page, sessionApi)).turns;
  expect(turn.tools ?? []).toEqual([expect.objectContaining({ name: REPORT_TOOL, outcome: "completed" })]);

  // The run's result, on the workflow's own record: this run, this session, the reported line.
  await expect
    .poll(async () => (await installed(page, automation.id))?.latest?.result, { timeout: 30_000 })
    .toEqual({ kind: "report", text: REPORT });
  const workflow = (await installed(page, automation.id))!;
  expect(workflow.id).toBe(automation.made_from?.install);
  expect(workflow.latest).toMatchObject({ run_id: first.id, session_key: sessionKey });
  // The session's row carries it as the agent's own words ("Agent says · done").
  const sessionRow = await read<{ agent_report: { state: string; summary: string } | null }>(
    page,
    `/api/sessions/${encodeURIComponent(sessionKey)}`,
  );
  expect(sessionRow.agent_report).toMatchObject({ state: "done", summary: REPORT });

  // And the bell: one "finished" row for this workflow and this run, in fixed words. What the
  // agent wrote is not in it.
  const [notice, ...moreNotices] = await finishedNotices(page);
  expect(moreNotices).toEqual([]);
  expect(notice).toMatchObject({
    title: "Workflow finished: Watch a price",
    reason: "Its run reported a result. Open the workflow to read it.",
    action_id: `workflow:${workflow.id}:finished:${first.id}`,
    source: { kind: "workflow", id: workflow.id, name: "Watch a price" },
  });
  // A fresh read of the bell, not its next poll.
  await loadDespiteNetworkChange(
    page,
    () => page.reload(),
    (timeout) => expect(page.getByRole("button", { name: /^Notifications/ }).first()).toBeVisible({ timeout }),
    { timeout: 15_000 },
  );
  await page.getByRole("button", { name: /^Notifications/ }).first().click();
  const bellRow = page
    .getByRole("dialog", { name: "Notifications" })
    .locator("li")
    .filter({ hasText: "Workflow finished: Watch a price" });
  await expect(bellRow).toHaveCount(1, { timeout: 30_000 });
  await expect(bellRow).toContainText("Its run reported a result. Open the workflow to read it.");
  await expect(bellRow).not.toContainText(REPORT);
  await expect(bellRow.getByTestId("notification-source")).toHaveText("WorkflowWatch a price");

  // The rejoin: the same request again (a lost answer, a second click) is the same setup. No
  // second automation, no second run, no second template.
  const again = await write<{ id: string; automation_id: string }>(page, "/api/workflows", sent);
  expect(again.id).toBe(automation.made_from?.install);
  expect(again.automation_id).toBe(automation.id);
  expect((await automations(page)).map((a) => a.id)).toEqual([automation.id]);
  expect((await runsOf(page, automation.id)).map((r) => r.id)).toEqual([first.id]);
  const after = (await read<{ templates: Template[] }>(page, "/api/templates")).templates;
  expect(after.map((t) => t.id)).toEqual(templates.map((t) => t.id));
  // Nor a second result: the same run's, and still one finished row.
  expect((await installed(page, automation.id))?.latest).toMatchObject({
    run_id: first.id,
    result: { kind: "report", text: REPORT },
  });
  expect((await finishedNotices(page)).map((n) => n.action_id)).toEqual([notice.action_id]);

  // The gallery counts it from the automation itself.
  await loadDespiteNetworkChange(
    page,
    () => page.goto(`${origin()}/workflows?view=add`),
    (timeout) => expect(card.getByTestId("workflow-card-in-use")).toHaveText("Automations set up from it: 1", { timeout }),
    { timeout: 15_000 },
  );
});
