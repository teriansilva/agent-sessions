import { expect, type Page, test } from "@playwright/test";
import { mockRoster } from "./roster";
import {
  DASHBOARD_PATH,
  MAP_PATH,
  NEW_PROJECT_PATH,
  NEW_SESSION_PATH,
  SESSIONS_PATH,
  WORKFLOWS_PATH,
} from "../src/lib/routes";
import { agentPicker, projectPicker, launchFolder } from "./newSessionForm";
import { TOUCH_FLOOR } from "./touchTarget";
import { meetsAA } from "./measure";
import { animationsSettled } from "./nightjarShell";
import { NEEDS, PRICE, REPORT, mockWorkflows, type WorkflowFake } from "./workflows";

/** The New project wizard (#1187), one screen and then the workflow picker (#2624), in a real
 *  browser on the desktop AND mobile projects.
 *
 *  What jsdom cannot tell: the rail-vs-progress switch at 800 px, the 44 px targets, overflow at
 *  320 px, text contrast in both themes, the router blocker holding a REAL nav-link click, focus
 *  after a real click, and the New session draft surviving a round trip through two routes (and,
 *  on desktop, the map's "launch back into a window" intent). The network is mocked like
 *  projects-settings.spec.ts; the workflows API is the stateful fake of `workflows.ts`. */

type Entity = {
  id: string;
  name: string;
  color: string;
  folders: string[];
  default_folder: string;
  archived: boolean;
  created_at: number;
  session_count: number;
};

const SAMPLEPROJECT: Entity = {
  id: "p-1",
  name: "SampleProject",
  color: "#ffb000",
  folders: ["/home/u/sampleproject"],
  default_folder: "/home/u/sampleproject",
  archived: false,
  created_at: 0,
  session_count: 2,
};

interface Mocks {
  created: Record<string, unknown>[];
  mkdirs: Record<string, unknown>[];
  conns: { key: string; launched: boolean }[];
  /** The workflows API the picker reads and installs through. */
  wf: WorkflowFake;
}

async function mockApp(
  page: Page,
  opts: { engines?: string[]; conflict?: boolean; sessions?: unknown[] } = {},
): Promise<Mocks> {
  const projects: Entity[] = [SAMPLEPROJECT];
  // Reverse registration order: the catch-all first.
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  const m: Mocks = { created: [], mkdirs: [], conns: [], wf: await mockWorkflows(page) };
  await page.route("**/api/pulse/notifications**", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0 } }),
  );
  await page.route("**/api/**/draft", (r) =>
    r.fulfill({ json: { id: "d", text: "", attachments: [], updated_at: null } }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: opts.engines ?? ["claude", "codex"],
        terminal_backend: "ws",
        auth_mode: "none",
        overview_expanded: ["project:p-1"],
        projects_hidden: [],
        project_names: {},
        compose_default: "collapsed",
        agent_defaults: { default_engine: "claude", bypass: true },
      },
    }),
  );
  await mockRoster(page);
  await page.route("**/api/playbooks", (r) => r.fulfill({ json: { playbooks: [], default: null, recovery_total: 0 } }));
  const sessions = opts.sessions ?? [];
  await page.route("**/api/sessions?**", (r) =>
    r.fulfill({
      json: {
        sessions,
        next_offset: null,
        total: sessions.length,
        facets: { projects: [], engines: [] },
      },
    }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, async (r) => {
    if (r.request().method() !== "POST")
      return r.fulfill({ json: { projects } });
    const body = r.request().postDataJSON() as Record<string, string>;
    m.created.push(body);
    if (opts.conflict)
      return r.fulfill({
        status: 409,
        json: {
          detail: `folder '${body.default_folder}' conflicts with '/home/u' already adopted by project p-9`,
        },
      });
    const p: Entity = {
      id: "p-new",
      name: body.name,
      color: body.color ?? "",
      folders: [body.default_folder],
      default_folder: body.default_folder,
      archived: false,
      created_at: 0,
      session_count: 0,
    };
    projects.push(p);
    return r.fulfill({ json: p });
  });
  await page.route(/\/api\/fs\/dirs(\?.*)?$/, (r) => {
    const path = new URL(r.request().url()).searchParams.get("path") || "/home/u";
    if (path === "/home/u")
      return r.fulfill({
        json: {
          path,
          home: "/home/u",
          dirs: [
            { name: "sampleproject", path: "/home/u/sampleproject" },
            { name: "reuse-me", path: "/home/u/reuse-me" },
            { name: "free", path: "/home/u/free" },
          ],
        },
      });
    return r.fulfill({ json: { path, home: "/home/u", dirs: [] } });
  });
  await page.route("**/api/fs/mkdir", async (r) => {
    const body = r.request().postDataJSON() as { parent: string; name: string };
    m.mkdirs.push(body);
    await r.fulfill({ json: { path: `${body.parent}/${body.name}` } });
  });
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
  await page.routeWebSocket(/\/ws\/term\//, (ws) => {
    const u = new URL(ws.url());
    m.conns.push({
      key: decodeURIComponent(u.pathname.replace("/ws/term/", "")),
      launched: u.searchParams.get("new") === "1",
    });
    ws.send(JSON.stringify({ t: "role", role: "owner" }));
    ws.send(JSON.stringify({ t: "seq", n: 0 }));
    ws.send(Buffer.from("\x1b[2J\x1b[Hready\r\n"));
  });
  return m;
}

const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name, exact: true });
const createBtn = (page: Page) => page.getByRole("button", { name: "Create project", exact: true });
const picker = (name = "Payments API") => `Add a workflow to ${name}`;
const FOLDER = "/home/u/payments-api";

/** From New session, into the wizard. Waits on the rendered screen, never the URL alone. */
async function openFromNewSession(page: Page) {
  await page.getByRole("link", { name: /new project/i }).click();
  await expect(heading(page, "Create a project")).toBeVisible();
}

/** The one screen with a name (the folder is suggested from it), then Create: the picker. */
async function createProject(page: Page, name = "Payments API") {
  await page.getByLabel("Project name").fill(name);
  await expect(page.getByTestId("np-folder-preview")).toBeVisible();
  await createBtn(page).click();
  await expect(heading(page, picker(name))).toBeVisible();
}

/** Controls under 44 px or past the right edge inside the wizard, and sideways scroll. */
async function check(page: Page, label: string) {
  await animationsSettled(page);
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over, `${label}: horizontal overflow`).toBeLessThanOrEqual(0);
  const small = await page.evaluate(() => {
    const main = document.querySelector("#wizard-step-heading")?.closest("section")?.parentElement;
    if (!main) return ["no wizard"];
    const out: string[] = [];
    for (const el of main.querySelectorAll<HTMLElement>(
      "button, a, summary, select, textarea, input:not([type=radio]):not([type=checkbox]), label",
    )) {
      if (el.offsetParent === null) continue;
      // A link inside a sentence is running text, not a target of its own.
      if (el.tagName === "A" && el.closest("p")) continue;
      // A label that only names a field below it is text; one that holds its control is the target.
      if (el.tagName === "LABEL" && !el.querySelector("input, select, textarea")) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 43.99 || r.right > window.innerWidth + 0.5)
        out.push(
          `${el.tagName} "${el.textContent?.trim().slice(0, 30)}" ${Math.round(r.height)}px right=${Math.round(r.right)}`,
        );
    }
    // Nothing is cut off inside its own box either.
    for (const el of main.querySelectorAll<HTMLElement>("h1, h2, p, li, [data-testid]")) {
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible")
        out.push(`${el.tagName}.${el.dataset.testid ?? ""} cut ${el.scrollWidth}>${el.clientWidth}`);
    }
    return out;
  });
  expect(small, `${label}: under 44 px, off-screen or cut off`).toEqual([]);
}

test.describe("New project: one screen (#1187, #2624)", () => {
  test("a name is all it asks; colour, session defaults and the default switch wait under More options", async ({
    page,
  }) => {
    const m = await mockApp(page);
    await page.goto(NEW_PROJECT_PATH);
    await expect(heading(page, "Create a project")).toBeVisible();
    // One screen: no Next, and Create waits for a name.
    await expect(page.getByRole("button", { name: "Next", exact: true })).toHaveCount(0);
    await expect(createBtn(page)).toBeDisabled();
    const more = page.getByTestId("np-more");
    await expect(page.getByRole("radiogroup", { name: "Project colour" })).toBeHidden();
    await page.getByLabel("Project name").fill("Payments API");
    await expect(page.getByTestId("np-folder-preview")).toContainText("~/payments-api");
    await expect(page.getByTestId("np-folder-preview")).toContainText(
      "created when you create the project",
    );
    await expect(createBtn(page)).toBeEnabled();
    expect(m.mkdirs).toEqual([]); // nothing written before CREATE

    await more.click();
    const group = page.getByRole("radiogroup", { name: "Project colour" });
    await expect(group.getByRole("radio")).toHaveCount(17);
    await expect(page.getByTestId("project-session-defaults")).toBeVisible();
    await expect(page.getByRole("checkbox", { name: /default project/i })).not.toBeChecked();
  });

  test("the colour picker offers the sixteen accent colours, all on screen, arrow keys move (#1508)", async ({
    page,
  }) => {
    await mockApp(page);
    await page.goto(NEW_PROJECT_PATH);
    await page.getByLabel("Project name").fill("Payments API");
    await page.getByTestId("np-more").click();
    const group = page.getByRole("radiogroup", { name: "Project colour" });
    await expect(group.getByRole("radio")).toHaveCount(17);
    const vw = page.viewportSize()!.width;
    for (const radio of await group.getByRole("radio").all()) {
      const box = (await radio.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      expect(box.x + box.width).toBeLessThanOrEqual(vw);
    }
    // SampleProject is Amber, so Orange is preselected; the arrows walk the wheel.
    const orange = group.getByRole("radio", { name: "Orange" });
    await expect(orange).toHaveAttribute("aria-checked", "true");
    await orange.focus();
    await page.keyboard.press("ArrowRight");
    await expect(group.getByRole("radio", { name: "Signal Red" })).toHaveAttribute("aria-checked", "true");
    await expect(group.getByRole("radio", { name: "Signal Red" })).toBeFocused();
    // Named for touch too, where there is no hover title.
    await expect(page.getByTestId("np-colour-name")).toHaveText(/Selected · Signal Red #c02020/i);
  });

  test("the full journey: one screen → the picker → the project is selected in New session with its folder", async ({
    page,
  }) => {
    const m = await mockApp(page);
    await page.goto(SESSIONS_PATH);
    await openFromNewSession(page);
    // No session sidebar on the wizard (operator, 2026-09-29): hidden, and no toggle for it.
    await expect(page.locator("aside.sidebar")).toBeHidden();
    await expect(page.locator("header .navToggle")).toHaveCount(0);

    await page.getByLabel("Project name").fill("Payments API");
    await page.getByTestId("np-more").click();
    await page.getByRole("radio", { name: "Violet" }).click();
    await expect(page.getByRole("radio", { name: "Violet" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(m.mkdirs).toEqual([]); // nothing written before CREATE
    await createBtn(page).click();
    await expect(heading(page, picker())).toBeVisible();
    await expect(heading(page, picker())).toBeFocused();
    expect(m.mkdirs).toEqual([{ parent: "/home/u", name: "payments-api" }]);
    expect(m.created).toEqual([
      { name: "Payments API", color: "#8b5cf6", default_folder: FOLDER },
    ]);
    // The project exists: no Back, no Cancel, no second Create.
    await expect(page.getByRole("button", { name: "Back", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
    await expect(createBtn(page)).toHaveCount(0);
    await expect(page.getByTestId("np-created")).toContainText(
      "Payments API is created and starts sessions in ~/payments-api.",
    );

    await page.getByRole("button", { name: "Start a session" }).click();
    await expect(page.getByRole("heading", { name: "Start a new session" })).toBeVisible();
    await expect(projectPicker(page).radio("p-new")).toBeChecked();
    await expect(launchFolder(page)).toHaveAttribute("data-cwd", FOLDER);
    await expect(page.locator("aside.sidebar")).not.toBeHidden();
  });
});

test.describe("New project: the workflow picker (#2624)", () => {
  test("new project → pick a workflow → it runs in the project's folder, with no second project", async ({
    page,
  }) => {
    const m = await mockApp(page);
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);

    // The picker asked for the workflows that fit THIS folder.
    const cards = page.getByTestId("workflow-card");
    await expect(cards).toHaveCount(2);
    const asks = m.wf.requests.filter((r) => r.path === "/definitions");
    expect(asks.map((r) => r.query)).toEqual([`folder=${encodeURIComponent(FOLDER)}`]);

    await cards.filter({ hasText: REPORT.title }).click();
    await expect(heading(page, REPORT.title)).toBeVisible();
    // Where it runs is decided: the form does not ask, and the exits give way to the form.
    await expect(page.getByTestId("workflow-setup-where")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Start a session" })).toHaveCount(0);
    await page.getByTestId("wf-q-topic").fill("Heat pump subsidies");
    const lines = page.getByTestId("workflow-setup-lines");
    await expect(lines).toHaveAttribute("data-current", "true");
    await expect(lines).toContainText(`Create no project. Use the folder ${FOLDER}.`);
    await page.getByTestId("workflow-setup-confirm").click();

    // The workflow's own page, with the first run it started.
    await expect(page).toHaveURL(new RegExp(`${WORKFLOWS_PATH}/[0-9a-f]+c0ffee`));
    await expect(page.getByTestId("workflow-page")).toContainText(REPORT.title);
    const installs = m.wf.requests.filter((r) => r.method === "POST" && r.path === "");
    expect(installs).toHaveLength(1);
    expect(installs[0].body).toMatchObject({
      definition_id: REPORT.id,
      folder: FOLDER,
      consent: true,
      run_now: true,
    });
    // One project: the one the wizard made. The install made none.
    expect(m.created).toHaveLength(1);
  });

  test("an install whose answer was lost is rejoined after leaving the form, not repeated", async ({
    page,
  }) => {
    const m = await mockApp(page);
    m.wf.dropInstallAnswers = 1;
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    const fill = async () => {
      await page.getByTestId("workflow-card").filter({ hasText: REPORT.title }).click();
      await page.getByTestId("wf-q-topic").fill("Heat pump subsidies");
      await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
      await page.getByTestId("workflow-setup-confirm").click();
    };
    await fill();
    await expect(page.getByTestId("workflow-setup-error")).toBeVisible();
    expect(m.wf.workflows).toHaveLength(1);
    await page.getByTestId("workflow-setup-back").click();
    await fill();
    await expect(page).toHaveURL(new RegExp(`${WORKFLOWS_PATH}/[0-9a-f]+c0ffee`));
    const installs = m.wf.requests.filter((r) => r.method === "POST" && r.path === "");
    expect(installs).toHaveLength(2);
    expect(installs[1].body?.request_id).toBe(installs[0].body?.request_id);
    expect(m.wf.workflows).toHaveLength(1);
    expect(m.created).toHaveLength(1);
  });

  test("only the workflows that fit the folder are offered; Other workflows goes back to them", async ({
    page,
  }) => {
    const m = await mockApp(page);
    m.wf.unfit = [PRICE.id];
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    const cards = page.getByTestId("workflow-card");
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText(REPORT.title);
    await cards.click();
    await expect(heading(page, REPORT.title)).toBeFocused();
    await page.getByTestId("workflow-setup-back").click();
    await expect(heading(page, picker())).toBeVisible();
    await expect(cards).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Start a session" })).toBeVisible();
  });

  test("nothing fits: said as that; the project is created and opens", async ({ page }) => {
    const m = await mockApp(page);
    m.wf.unfit = [PRICE.id, REPORT.id];
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    await expect(page.getByTestId("np-workflows-none")).toContainText(
      "No workflow fits this folder yet",
    );
    await expect(page.getByTestId("np-workflows-none")).toContainText("The project is created.");
    await expect(page.getByTestId("workflow-card")).toHaveCount(0);
    await page.getByTestId("np-open-project").click();
    await expect(page).toHaveURL(/\/projects\/p-new$/);
  });

  test("a folder workflows may not use is said up front with its fix, never as “nothing fits”", async ({
    page,
  }) => {
    const m = await mockApp(page);
    m.wf.refuse = [FOLDER];
    m.wf.unfit = [PRICE.id];
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    const refused = page.getByTestId("np-workflows-refused");
    await expect(refused).toContainText("That folder is outside your project folders");
    await expect(refused).toContainText("The project is created either way.");
    await expect(refused.getByRole("link", { name: "Choose a projects folder" })).toBeVisible();
    await expect(page.getByTestId("np-workflows-none")).toHaveCount(0);
    await expect(page.getByTestId("workflow-card")).toHaveCount(0);
    await check(page, "refused folder");
    // Made usable elsewhere, then checked again: the workflows that fit.
    m.wf.refuse = [];
    await page.getByTestId("np-workflows-recheck").click();
    await expect(page.getByTestId("workflow-card")).toHaveCount(1);
    expect(m.created).toHaveLength(1);
  });

  test("a list that could not be read is an error with Retry, never “nothing fits”", async ({
    page,
  }) => {
    const m = await mockApp(page);
    m.wf.failDefinitions = 503;
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    const alert = page.getByTestId("np-workflows-error");
    await expect(alert).toContainText("Couldn’t load the workflows");
    await expect(alert).toContainText("The project is created.");
    await expect(page.getByTestId("np-workflows-none")).toHaveCount(0);
    // The project's own exits are there whatever the list did.
    await expect(page.getByRole("button", { name: "Start a session" })).toBeVisible();
    await alert.getByRole("button", { name: /retry/i }).click();
    await expect(page.getByTestId("workflow-card")).toHaveCount(2);
    expect(m.created).toHaveLength(1);
  });

  test("a workflow that still needs something names it and where to fix it; nothing is installed", async ({
    page,
  }) => {
    const m = await mockApp(page);
    m.wf.needs = NEEDS.filter((n) => n.code === "api_agent");
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    const cards = page.getByTestId("workflow-card");
    // The same cards as the gallery (#2653): each names the building blocks it sets up.
    await expect(cards.first().getByTestId("workflow-blocks").getByRole("listitem")).toHaveCount(4);
    await expect(cards.first().getByTestId("workflow-card-ready")).toHaveText("Needs setup first");
    await cards.first().click();
    const needs = page.getByTestId("np-workflow-needs");
    await expect(needs.locator("[data-need]")).toHaveCount(1);
    await expect(needs).toContainText("The project is created either way.");
    await expect(needs.getByRole("link", { name: "Open Settings → Agents" })).toBeVisible();
    await expect(page.getByTestId("workflow-setup-form")).toHaveCount(0);
    // Fixed elsewhere, then checked again: the form.
    m.wf.needs = [];
    await page.getByTestId("np-workflows-recheck").click();
    await expect(page.getByTestId("workflow-setup-form")).toBeVisible();
    expect(m.wf.requests.filter((r) => r.method === "POST" && r.path === "")).toEqual([]);
  });

  test("a Check again that failed is an error with Retry, never “still missing”", async ({ page }) => {
    const m = await mockApp(page);
    m.wf.needs = NEEDS.filter((n) => n.code === "api_agent");
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    await page.getByTestId("workflow-card").first().click();
    const needs = page.getByTestId("np-workflow-needs");
    await expect(needs.locator("[data-need]")).toHaveCount(1);
    // The server does not answer the re-read.
    m.wf.failDefinitions = 503;
    await page.getByTestId("np-workflows-recheck").click();
    const alert = page.getByTestId("np-workflows-recheck-error");
    await expect(alert).toContainText("Couldn’t check again");
    await expect(needs).not.toContainText("still missing");
    await check(page, "failed recheck");
    // It answers the retry, with the need still there: now that may be said.
    await page.getByTestId("np-workflows-recheck-retry").click();
    await expect(alert).toHaveCount(0);
    await expect(needs).toContainText("Checked again: still missing.");
    // Fixed elsewhere: the form.
    m.wf.needs = [];
    await page.getByTestId("np-workflows-recheck").click();
    await expect(page.getByTestId("workflow-setup-form")).toBeVisible();
  });

  test("a folder that becomes refused while a workflow is picked gives the project's exits back", async ({
    page,
  }) => {
    const m = await mockApp(page);
    m.wf.needs = NEEDS.filter((n) => n.code === "api_agent");
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    await page.getByTestId("workflow-card").first().click();
    await expect(page.getByTestId("np-workflow-needs")).toBeVisible();
    await expect(page.getByRole("button", { name: "Start a session" })).toHaveCount(0);
    // The projects folders changed elsewhere; the re-read now refuses this folder.
    m.wf.refuse = [FOLDER];
    await page.getByTestId("np-workflows-recheck").click();
    await expect(page.getByTestId("np-workflows-refused")).toContainText(
      "That folder is outside your project folders",
    );
    await expect(page.getByRole("button", { name: "Start a session" })).toBeVisible();
    await expect(page.getByTestId("np-open-project")).toBeVisible();
    await check(page, "refused after a pick");
  });

  test("a playbook is one link away: the project's Playbook tab", async ({ page }) => {
    await mockApp(page);
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    await page.getByRole("link", { name: "Playbook tab" }).click();
    await expect(page).toHaveURL(/\/projects\/p-new\?tab=playbook$/);
  });
});

test.describe("New project: entry, return and leaving (#1187)", () => {
  test("cancel from New session brings back the agent, bypass and an explicit “no project”", async ({
    page,
  }) => {
    await mockApp(page);
    await page.goto(SESSIONS_PATH);
    await agentPicker(page).selectOption("codex");
    await page.getByRole("checkbox", { name: /skip permission/i }).uncheck();
    await projectPicker(page).selectOption("");
    await openFromNewSession(page);
    await page.getByLabel("Project name").fill("Never mind");
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Discard and leave" }).click();

    await expect(page.getByRole("heading", { name: "Start a new session" })).toBeVisible();
    await expect(agentPicker(page).radio("codex")).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /skip permission/i })).not.toBeChecked();
    // "" stays "": never swapped for the default project.
    await expect(projectPicker(page).radio("")).toBeChecked();
    expect(page.url()).not.toContain("selectProject");
  });

  for (const back of ["cancel", "browser Back"] as const) {
    test(`a chosen specialist survives the detour (${back}) and still launches bound (#1693)`, async ({
      page,
    }) => {
      await mockApp(page);
      await page.route("**/api/specialists", (r) =>
        r.fulfill({
          json: {
            specialists: [
              {
                id: "implementer",
                revision: 1,
                archived: false,
                grade: null,
                live: 0,
                skills_missing: [],
                skills_outdated: [],
                held: [],
                current: {
                  version: 3,
                  title: "Implementer",
                  summary: "",
                  skills: [],
                  engine: "codex",
                  model: "default",
                  effort: null,
                  capacity: 2,
                  created_at: 0,
                },
              },
            ],
            templates: [],
            max_instances: 6,
            live_total: 0,
          },
        }),
      );
      const sockets: URL[] = [];
      await page.routeWebSocket(/\/ws\/term\//, (ws) => {
        sockets.push(new URL(ws.url()));
      });
      await page.goto(SESSIONS_PATH);
      const specialist = page.getByRole("combobox", { name: "Specialist" });
      await specialist.selectOption("implementer");
      await expect(page.getByTestId("new-session-specialist-note")).toBeVisible();
      await openFromNewSession(page);
      if (back === "cancel") await page.getByRole("button", { name: "Cancel" }).click();
      else await page.goBack(); // clean draft → no question
      await expect(page.getByRole("heading", { name: "Start a new session" })).toBeVisible();
      await expect(page.getByTestId("new-session-specialist-note")).toBeVisible();
      await expect(specialist).toHaveValue("implementer");
      await expect(agentPicker(page).radio("codex")).toBeChecked();
      await page.getByRole("button", { name: /start session/i }).click();
      await expect.poll(() => sockets.length).toBeGreaterThan(0);
      expect(sockets[0].searchParams.get("specialist")).toBe("implementer");
      expect(sockets[0].searchParams.get("specialist_version")).toBe("3");
    });
  }

  test("the browser's Back from the wizard restores New session too", async ({ page }) => {
    await mockApp(page);
    await page.goto(SESSIONS_PATH);
    await agentPicker(page).selectOption("codex");
    await page.getByRole("checkbox", { name: /skip permission/i }).uncheck();
    await projectPicker(page).selectOption("");
    await openFromNewSession(page);
    await page.goBack(); // clean draft → no question
    await expect(page.getByRole("heading", { name: "Start a new session" })).toBeVisible();
    await expect(agentPicker(page).radio("codex")).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /skip permission/i })).not.toBeChecked();
    await expect(projectPicker(page).radio("")).toBeChecked();
  });

  test("cancel keeps an UNTOUCHED project untouched, and its folder with it (#1458)", async ({
    page,
  }) => {
    await mockApp(page);
    await page.goto(SESSIONS_PATH);
    await expect(projectPicker(page).radio("p-1")).toBeChecked();
    await expect(launchFolder(page)).toHaveAttribute("data-cwd", "/home/u/sampleproject");
    await openFromNewSession(page);
    await page.getByRole("button", { name: "Cancel" }).click(); // clean → no question
    await expect(page.getByRole("heading", { name: "Start a new session" })).toBeVisible();
    await expect(projectPicker(page).radio("p-1")).toBeChecked();
    await expect(launchFolder(page)).toHaveAttribute("data-cwd", "/home/u/sampleproject");
  });

  test("map → New session → wizard → session: the launch still goes back to the map as a window", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the map workspace is desktop-only by design");
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1920, height: 1200 });
    const now = Math.floor(Date.now() / 1000);
    const m = await mockApp(page, {
      sessions: [
        {
          id: "claude:s1",
          engine: "claude",
          uuid: "s1",
          short_uuid: "s1",
          cwd: "/home/u/sampleproject",
          project: { kind: "project", id: "p-1", name: "SampleProject", color: "#ffb000" },
          last_mtime: now,
          first_user_message: "",
          title: "Window session 1",
          sticky: false,
          archived: false,
          ai_summary: "",
        },
      ],
    });
    await page.goto(MAP_PATH);
    await expect(page.locator(".tr-overview .tr-ov-chip").first()).toBeVisible();
    // #1648: from the map the form opens in a modal over it; the wizard is a full page, so the
    // detour leaves the map — and the launch still goes back there as a window.
    await page.locator(`.sidebar .sidebarBody a[href="${NEW_SESSION_PATH}"]`).first().click();
    await expect(page.getByTestId("new-session-modal")).toBeVisible();
    await agentPicker(page).selectOption("codex");
    await page.getByRole("checkbox", { name: /skip permission/i }).uncheck();

    await openFromNewSession(page);
    await createProject(page);
    await page.getByRole("button", { name: "Done" }).click();

    await expect(page.getByRole("heading", { name: "Start a new session" })).toBeVisible();
    await expect(agentPicker(page).radio("codex")).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /skip permission/i })).not.toBeChecked();
    await expect(projectPicker(page).radio("p-new")).toBeChecked();
    await page.getByRole("button", { name: /start session/i }).click();
    // Back on the map, as a window — the map-return intent survived the detour.
    await expect(page).toHaveURL(new RegExp(`${MAP_PATH}$`));
    await expect(page.locator("[data-session-window]")).toHaveCount(1);
    await expect.poll(() => m.conns.filter((c) => c.launched).length).toBe(1);
    expect(m.conns.find((c) => c.launched)?.key).toMatch(/^codex:/);
  });

  test("a new folder name that already exists is labelled existing folder, reused", async ({
    page,
  }) => {
    await mockApp(page);
    await page.goto(NEW_PROJECT_PATH);
    await page.getByLabel("Project name").fill("Reuse me");
    await expect(page.getByLabel("Folder name")).toHaveValue("reuse-me");
    await expect(page.getByTestId("np-folder-preview")).toContainText("existing folder, reused");
  });

  test("leaving a dirty draft through the nav asks first", async ({ page }) => {
    await mockApp(page);
    await page.goto(NEW_PROJECT_PATH);
    await page.getByLabel("Project name").fill("Half done");
    // A REAL nav-link click — the router blocker has to hold it.
    await page.locator(`header a[href="${DASHBOARD_PATH}"]`).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("has not been saved");
    await dialog.getByRole("button", { name: "Keep editing" }).click();
    await expect(page).toHaveURL(new RegExp(`${NEW_PROJECT_PATH}$`));
    await expect(page.getByLabel("Project name")).toHaveValue("Half done");
  });

  test("once the project exists, leaving the picker asks nothing", async ({ page }) => {
    await mockApp(page);
    await page.goto(NEW_PROJECT_PATH);
    await createProject(page);
    await page.locator(`header a[href="${DASHBOARD_PATH}"]`).first().click();
    await expect(page.getByTestId("dashboard-page")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("a 409 folder conflict stays on the one screen with the server's reason, still filled in", async ({
    page,
  }) => {
    const m = await mockApp(page, { conflict: true });
    await page.goto(NEW_PROJECT_PATH);
    await page.getByLabel("Project name").fill("Payments API");
    await createBtn(page).click();
    const err = page.getByTestId("np-create-error");
    await expect(err).toContainText("conflicts with '/home/u'");
    await expect(err).toContainText("The folder ~/payments-api exists and stays where it is.");
    await expect(heading(page, "Create a project")).toBeVisible();
    // What to change is right there: the folder name, then Create again.
    await expect(page.getByLabel("Folder name")).toHaveValue("payments-api");
    await expect(createBtn(page)).toBeEnabled();
    expect(m.wf.requests).toEqual([]);
  });

  test("the dashboard's New project button opens the wizard; Done returns there", async ({
    page,
  }) => {
    await mockApp(page);
    await page.goto(DASHBOARD_PATH);
    await page.getByTestId("dashboard-new").click();
    await page.getByTestId("dashboard-new-project").click();
    await expect(heading(page, "Create a project")).toBeVisible();
    await createProject(page, "From the dashboard");
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByTestId("dashboard-page")).toBeVisible();
  });
});

test.describe("New project: what a browser measures (#2624)", () => {
  test("44 px targets, nothing cut off and no sideways scroll at 320 px, on every screen and state", async ({
    page,
  }) => {
    const m = await mockApp(page);
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(NEW_PROJECT_PATH);
    await expect(page.getByTestId("wizard-progress")).toBeVisible();
    await expect(page.getByTestId("wizard-progress")).toContainText("Step 1 / 2");
    await expect(page.getByRole("navigation", { name: "New project steps" })).toBeHidden();

    await check(page, "empty");
    await page.getByLabel("Project name").fill("A project with a rather long name indeed");
    await expect(page.getByTestId("np-folder-preview")).toBeVisible();
    await check(page, "named");
    await page.getByRole("radio", { name: /existing folder/i }).check();
    await check(page, "existing folder");
    await page.getByRole("radio", { name: /new folder/i }).check();
    await page.getByTestId("np-more").click();
    await expect(page.getByTestId("project-session-defaults")).toBeVisible();
    await check(page, "more options");

    await createBtn(page).click();
    await expect(page.getByTestId("workflow-card")).toHaveCount(2);
    await expect(page.getByTestId("wizard-progress")).toContainText("Step 2 / 2");
    await check(page, "picker");
    await page.getByTestId("workflow-card").filter({ hasText: PRICE.title }).click();
    await expect(page.getByTestId("workflow-setup-form")).toBeVisible();
    await check(page, "setup form");
    await page.getByTestId("workflow-setup-advanced").click();
    await check(page, "setup form, advanced");
    await page.getByTestId("workflow-setup-back").click();

    m.wf.needs = NEEDS.filter((n) => n.code === "api_agent");
    await page.reload();
    await page.getByLabel("Project name").fill("Second");
    await createBtn(page).click();
    await page.getByTestId("workflow-card").first().click();
    await expect(page.getByTestId("np-workflow-needs")).toBeVisible();
    await check(page, "needs");
  });

  for (const theme of ["dark", "light"] as const) {
    test(`text meets AA on the one screen and in the picker (${theme})`, async ({ page }) => {
      const m = await mockApp(page);
      await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
      await page.goto(NEW_PROJECT_PATH);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const wizard = page.locator("section[aria-labelledby='wizard-step-heading']");
      await page.getByLabel("Project name").fill("Payments API");
      await expect(page.getByTestId("np-folder-preview")).toBeVisible();
      await page.getByTestId("np-more").click();
      await animationsSettled(page);
      await meetsAA(
        wizard.locator(
          "h1, h2, label > span:first-child, [role=radiogroup][aria-label=Folder] b, [role=radiogroup][aria-label=Folder] small, [data-testid='np-folder-preview'] code, [data-testid='np-folder-preview'] span, summary, [data-testid='np-colour-name']",
        ),
      );
      await meetsAA(page.getByRole("button", { name: "Cancel", exact: true }));

      await createBtn(page).click();
      await expect(page.getByTestId("workflow-card")).toHaveCount(2);
      await animationsSettled(page);
      await meetsAA(
        wizard.locator(
          "h1, h2, [data-testid='np-created'], [data-testid='workflow-card'] > span:not(:last-child), [data-testid='workflow-card-ready'], button",
        ),
      );

      m.wf.unfit = [PRICE.id, REPORT.id];
      await page.reload();
      await page.getByLabel("Project name").fill("Second");
      await createBtn(page).click();
      await expect(page.getByTestId("np-workflows-none")).toBeVisible();
      await animationsSettled(page);
      await meetsAA(page.locator("[data-testid='np-workflows-none'] strong, [data-testid='np-workflows-none'] span"));
    });
  }
});
