import { expect, test, type Page } from "@playwright/test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { PY_STACK_AVAILABLE, startStack, type Stack } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";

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
 *  What it does NOT prove: a result. The scripted agent files no report and publishes no artifact,
 *  so the workflow's "latest result" stays empty; that part is pinned server-side
 *  (`tests/test_workflows.py`). Nor the session's closing: that is an idle sweep a minute later. */
test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

const ITEM = "watch-a-price";
const TARGET = "A blue kettle";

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

test("a gallery item set up through the real server runs once, and a repeated request makes nothing twice", async ({
  page,
}) => {
  // A place for projects, made the way first-run setup makes it: a real folder, a real pref.
  const { home } = await read<{ home: string }>(page, "/api/fs/dirs");
  const made = await write<{ path: string }>(page, "/api/fs/mkdir", { parent: home, name: "BattleLab" });
  await write(page, "/api/prefs", { project_roots: [made.path] });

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
  await page.goto(`${origin()}/workflows?view=add`);
  const card = page.locator(`[data-testid="workflow-card"][data-id="${ITEM}"]`);
  await expect(card.getByTestId("workflow-card-ready")).toHaveText("Ready to set up");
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
  await page.reload();
  const row = page.getByTestId("run-row");
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(page.getByTestId("run-steps").locator('[data-step="briefed"]')).toBeVisible();

  // The rejoin: the same request again (a lost answer, a second click) is the same setup. No
  // second automation, no second run, no second template.
  const again = await write<{ id: string; automation_id: string }>(page, "/api/workflows", sent);
  expect(again.id).toBe(automation.made_from?.install);
  expect(again.automation_id).toBe(automation.id);
  expect((await automations(page)).map((a) => a.id)).toEqual([automation.id]);
  expect((await runsOf(page, automation.id)).map((r) => r.id)).toEqual([first.id]);
  const after = (await read<{ templates: Template[] }>(page, "/api/templates")).templates;
  expect(after.map((t) => t.id)).toEqual(templates.map((t) => t.id));

  // The gallery counts it from the automation itself.
  await page.goto(`${origin()}/workflows?view=add`);
  await expect(card.getByTestId("workflow-card-in-use")).toHaveText("Automations set up from it: 1");
});
