/** The New project wizard (#1187, one screen + workflow picker since #2624): the create sequence,
 *  its failure states, the picker's states, the return map and the leave guard. Layout, touch targets and the full browser journeys are Playwright's
 *  (`e2e/new-project-wizard.spec.ts`); this pins the logic a DOM emulator can see. */
import { render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import {
  createMemoryRouter,
  RouterProvider,
  useLocation,
} from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { ConfigCtx, ConfigRefreshCtx } from "../app/config";
import { api, ApiError } from "../lib/api";
import type { NewSessionDraft, WizardEntryState } from "../lib/newProject";
import { COLOR_PRESETS, PROJECT_COLORS } from "../lib/projectColors";
import {
  DASHBOARD_PATH,
  HQ_PATH,
  MISSION_PATH,
  NEW_PROJECT_PATH,
  PROJECTS_PATH,
  SESSIONS_PATH,
  WORKFLOW_ROUTE,
} from "../lib/routes";
import type { AppConfig, ProjectEntity } from "../types/api";
import type { WorkflowDefinition } from "../types/workflows";
import NewProject from "./NewProject";

vi.mock("../lib/api", async (orig) => {
  const actual = await orig<typeof import("../lib/api")>();
  return {
    ...actual,
    api: {
      workflowDefinitions: vi.fn(),
      previewWorkflow: vi.fn(),
      installWorkflow: vi.fn(),
      projectEntities: vi.fn(),
      fsDirs: vi.fn(),
      fsMkdir: vi.fn(),
      createProject: vi.fn(),
      setPrefs: vi.fn(),
      variables: vi.fn(),
      cloneStart: vi.fn(),
      cloneStatus: vi.fn(),
      discoverPlaybooks: vi.fn(),
      importPlaybookFolder: vi.fn(),
    },
  };
});
// The picker needs a browser (e2e covers it); the stub resolves a fixed path.
vi.mock("../components/FolderPickerModal", () => ({
  FolderPickerModal: ({ onPick }: { onPick: (p: string) => void }) => (
    <div role="dialog" aria-label="folder picker">
      <button type="button" onClick={() => onPick("/home/u/picked")}>
        stub-pick
      </button>
    </div>
  ),
}));

const SAMPLEPROJECT: ProjectEntity = {
  id: "p-1",
  name: "SampleProject",
  color: COLOR_PRESETS[0],
  folders: ["/home/u/sampleproject"],
  default_folder: "/home/u/sampleproject",
  archived: false,
  created_at: 0,
  session_count: 2,
};

const created = (over: Partial<ProjectEntity> = {}) => ({
  id: "p-new",
  name: "Payments API",
  color: COLOR_PRESETS[1],
  folders: ["/home/u/payments-api"],
  default_folder: "/home/u/payments-api",
  archived: false,
  created_at: 0,
  ...over,
});

const DRAFT: NewSessionDraft = {
  engineChoice: "codex",
  bypassChoice: false,
  returnTo: null,
  projectChoice: "",
};

function Probe({ name }: { name: string }) {
  const location = useLocation();
  return (
    <div>
      <h1>{name}</h1>
      <pre data-testid="landed-state">{JSON.stringify(location.state)}</pre>
    </div>
  );
}

const refresh = vi.fn();

function renderWizard(
  state: WizardEntryState | Record<string, unknown> | null = null,
) {
  const router = createMemoryRouter(
    [
      { path: NEW_PROJECT_PATH, element: <NewProject /> },
      { path: SESSIONS_PATH, element: <Probe name="New session" /> },
      { path: DASHBOARD_PATH, element: <Probe name="Dashboard" /> },
      { path: MISSION_PATH, element: <Probe name="Missions" /> },
      { path: HQ_PATH, element: <Probe name="HQ" /> },
      { path: "/settings/:tab", element: <Probe name="Settings" /> },
      { path: PROJECTS_PATH, element: <Probe name="Projects index" /> },
      { path: `${PROJECTS_PATH}/:pid`, element: <Probe name="Project page" /> },
      { path: WORKFLOW_ROUTE, element: <Probe name="Workflow page" /> },
    ],
    { initialEntries: [{ pathname: NEW_PROJECT_PATH, state }] },
  );
  render(
    <ConfigRefreshCtx.Provider value={refresh}>
      <RouterProvider router={router} />
    </ConfigRefreshCtx.Provider>,
  );
  return router;
}

const createBtn = () => screen.getByRole("button", { name: "Create project" });
const CREATED = "Add a workflow to Payments API";

const DEFN: WorkflowDefinition = {
  contract: 1,
  id: "report",
  title: "Keep a report up to date",
  summary: "Researches a topic and updates one report.",
  category: "research",
  runs_as: "session",
  requires: [],
  first_run: true,
  unattended_tools: false,
  questions: [{ name: "topic", type: "text", label: "Topic?", required: true }],
  limits: {},
  needs: [],
} as unknown as WorkflowDefinition;
const ENGINE = { id: "claude-api", label: "Claude Code (API)" };

/** The one screen, filled in: a name, and the folder suggested from it under home. */
async function fill(user: ReturnType<typeof userEvent.setup>, name = "Payments API") {
  await user.type(screen.getByLabelText("Project name"), name);
  await screen.findByTestId("np-folder-preview");
}

async function createIt(user: ReturnType<typeof userEvent.setup>) {
  await fill(user);
  await user.click(createBtn());
  await screen.findByRole("heading", { name: CREATED });
}

beforeEach(() => {
  refresh.mockReset();
  vi.mocked(api.workflowDefinitions)
    .mockReset()
    .mockResolvedValue({ definitions: [DEFN], engines: [ENGINE] });
  vi.mocked(api.previewWorkflow).mockReset();
  vi.mocked(api.installWorkflow).mockReset();
  vi.mocked(api.projectEntities)
    .mockReset()
    .mockResolvedValue({ projects: [SAMPLEPROJECT] });
  vi.mocked(api.fsDirs)
    .mockReset()
    .mockResolvedValue({
      path: "/home/u",
      home: "/home/u",
      dirs: [{ name: "sampleproject", path: "/home/u/sampleproject" }],
    });
  vi.mocked(api.fsMkdir)
    .mockReset()
    .mockImplementation(async (parent, name) => ({
      path: `${parent}/${name}`,
    }));
  vi.mocked(api.createProject).mockReset().mockResolvedValue(created());
  vi.mocked(api.setPrefs).mockReset().mockResolvedValue({});
});

test("one screen: a name is enough; mkdir at CREATE, then the project, with the preselected colour", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "dashboard" });
  expect(screen.getByRole("heading", { name: "Create a project" })).toBeInTheDocument();
  expect(createBtn()).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  await user.type(screen.getByLabelText("Project name"), "Payments API");
  // The folder name is suggested from the project name, under home; nothing is written yet.
  expect(screen.getByLabelText("Folder name")).toHaveValue("payments-api");
  expect(await screen.findByTestId("np-folder-preview")).toHaveTextContent(
    "~/payments-api created when you create the project",
  );
  expect(api.fsMkdir).not.toHaveBeenCalled();
  // SampleProject already uses the first preset, so the second is preselected under More options.
  expect(screen.getByRole("radio", { name: PROJECT_COLORS[1].label, hidden: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await user.click(createBtn());
  expect(await screen.findByRole("heading", { name: CREATED })).toBeInTheDocument();
  expect(screen.getByTestId("np-created")).toHaveTextContent(
    "Payments API is created and starts sessions in ~/payments-api.",
  );
  expect(api.fsMkdir).toHaveBeenCalledWith("/home/u", "payments-api");
  expect(api.createProject).toHaveBeenCalledWith({
    name: "Payments API",
    color: COLOR_PRESETS[1],
    default_folder: "/home/u/payments-api",
  });
  expect(vi.mocked(api.fsMkdir).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(api.createProject).mock.invocationCallOrder[0],
  );
  expect(api.setPrefs).not.toHaveBeenCalled();
});

test("the picker asks for the workflows that fit the created project's folder", async () => {
  const user = userEvent.setup();
  renderWizard();
  expect(api.workflowDefinitions).not.toHaveBeenCalled();
  await createIt(user);
  expect(await screen.findByTestId("workflow-card")).toHaveTextContent("Keep a report up to date");
  expect(api.workflowDefinitions).toHaveBeenCalledWith("/home/u/payments-api");
});

test("a picked workflow installs into the project's folder and opens the workflow", async () => {
  const user = userEvent.setup();
  vi.mocked(api.previewWorkflow).mockResolvedValue({
    ready: true,
    needs: [],
    lines: ["Create no project. Use the folder /home/u/payments-api."],
    bound_digest: "d1",
  } as unknown as Awaited<ReturnType<typeof api.previewWorkflow>>);
  vi.mocked(api.installWorkflow).mockResolvedValue({ id: "wf-1" } as unknown as Awaited<
    ReturnType<typeof api.installWorkflow>
  >);
  renderWizard();
  await createIt(user);
  await user.click(await screen.findByTestId("workflow-card"));
  expect(screen.getByRole("heading", { name: "Keep a report up to date" })).toBeInTheDocument();
  // Where it runs is decided: the form does not ask, and the exits give way to the form.
  expect(screen.queryByTestId("workflow-setup-where")).toBeNull();
  expect(screen.queryByRole("button", { name: "Start a session" })).toBeNull();
  await user.type(screen.getByLabelText(/Topic\?/), "Rust releases");
  const confirm = screen.getByTestId("workflow-setup-confirm");
  await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 3000 });
  expect(vi.mocked(api.previewWorkflow).mock.calls.at(-1)?.[0]).toMatchObject({
    definition_id: "report",
    folder: "/home/u/payments-api",
  });
  await user.click(confirm);
  await screen.findByRole("heading", { name: "Workflow page" });
  expect(api.installWorkflow).toHaveBeenCalledTimes(1);
  expect(vi.mocked(api.installWorkflow).mock.calls[0][0]).toMatchObject({
    folder: "/home/u/payments-api",
    consent: true,
    bound_digest: "d1",
  });
  expect(api.createProject).toHaveBeenCalledTimes(1);
});

test("Other workflows goes back to the cards and the exits", async () => {
  const user = userEvent.setup();
  renderWizard();
  await createIt(user);
  await user.click(await screen.findByTestId("workflow-card"));
  await user.click(screen.getByTestId("workflow-setup-back"));
  expect(screen.getByRole("heading", { name: CREATED })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Start a session" })).toBeInTheDocument();
});

test("nothing fits: said as that, with the project created and the exits in place", async () => {
  const user = userEvent.setup();
  vi.mocked(api.workflowDefinitions).mockResolvedValue({ definitions: [], engines: [ENGINE] });
  renderWizard();
  await createIt(user);
  expect(await screen.findByTestId("np-workflows-none")).toHaveTextContent(
    "No workflow fits this folder yet",
  );
  await user.click(screen.getByRole("button", { name: "Open the project" }));
  await screen.findByRole("heading", { name: "Project page" });
});

test("a list that could not be read is an error with Retry, never 'nothing fits'", async () => {
  const user = userEvent.setup();
  vi.mocked(api.workflowDefinitions)
    .mockRejectedValueOnce(new ApiError(500, "down"))
    .mockResolvedValueOnce({ definitions: [DEFN], engines: [ENGINE] });
  renderWizard();
  await createIt(user);
  const alert = await screen.findByTestId("np-workflows-error");
  expect(alert).toHaveTextContent("The project is created.");
  expect(screen.queryByTestId("np-workflows-none")).toBeNull();
  expect(screen.getByRole("button", { name: "Start a session" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByTestId("workflow-card")).toBeInTheDocument();
});

test("a folder workflows may not use is said up front with its fix, never as 'nothing fits'", async () => {
  const user = userEvent.setup();
  const need = {
    code: "folder",
    title: "That folder is outside your project folders",
    detail: "A workflow can only be set up in a folder inside your project folders.",
    fix: "project_roots",
  };
  vi.mocked(api.workflowDefinitions).mockResolvedValue({
    definitions: [{ ...DEFN, needs: [need] }],
    engines: [ENGINE],
  });
  renderWizard();
  await createIt(user);
  const refused = await screen.findByTestId("np-workflows-refused");
  expect(refused).toHaveTextContent("That folder is outside your project folders");
  expect(refused).toHaveTextContent("The project is created either way.");
  expect(screen.getByRole("link", { name: "Choose a projects folder" })).toBeInTheDocument();
  expect(screen.queryByTestId("np-workflows-none")).toBeNull();
  expect(screen.queryByTestId("workflow-card")).toBeNull();
  expect(screen.getByRole("button", { name: "Start a session" })).toBeInTheDocument();
});

test("a workflow that still needs something says what, and where to fix it", async () => {
  const user = userEvent.setup();
  vi.mocked(api.workflowDefinitions).mockResolvedValue({
    definitions: [
      {
        ...DEFN,
        needs: [
          {
            code: "api_agent",
            title: "Needs an API agent that can start unattended",
            detail: "No signed-in agent can run a workflow yet.",
            fix: "agents",
          },
        ],
      },
    ],
    engines: [],
  });
  renderWizard();
  await createIt(user);
  expect(await screen.findByTestId("workflow-card-ready")).toHaveTextContent("Needs setup first");
  await user.click(screen.getByTestId("workflow-card"));
  const needs = screen.getByTestId("np-workflow-needs");
  expect(needs).toHaveTextContent("Needs an API agent that can start unattended");
  expect(needs).toHaveTextContent("The project is created either way.");
  expect(screen.getByRole("link", { name: "Open Settings → Agents" })).toBeInTheDocument();
  expect(screen.queryByTestId("workflow-setup-form")).toBeNull();
  await user.click(screen.getByTestId("np-workflows-recheck"));
  await waitFor(() => expect(api.workflowDefinitions).toHaveBeenCalledTimes(2));
});

const AGENT_NEED = {
  code: "api_agent",
  title: "Needs an API agent that can start unattended",
  detail: "No signed-in agent can run a workflow yet.",
  fix: "agents",
};
const FOLDER_NEED = {
  code: "folder",
  title: "That folder is outside your project folders",
  detail: "A workflow can only be set up in a folder inside your project folders.",
  fix: "project_roots",
};

test("a Check again that failed says so with Retry, never 'still missing'; the retry's answer is used", async () => {
  const user = userEvent.setup();
  vi.mocked(api.workflowDefinitions)
    .mockReset()
    .mockResolvedValueOnce({ definitions: [{ ...DEFN, needs: [AGENT_NEED] }], engines: [] })
    .mockRejectedValueOnce(new Error("503 unavailable"))
    .mockResolvedValueOnce({ definitions: [{ ...DEFN, needs: [AGENT_NEED] }], engines: [] })
    .mockResolvedValue({ definitions: [DEFN], engines: [ENGINE] });
  renderWizard();
  await createIt(user);
  await user.click(await screen.findByTestId("workflow-card"));
  const needs = screen.getByTestId("np-workflow-needs");

  // The re-read fails: the server answered nothing about the need.
  await user.click(screen.getByTestId("np-workflows-recheck"));
  const alert = await screen.findByTestId("np-workflows-recheck-error");
  expect(alert).toHaveTextContent("Couldn’t check again");
  expect(alert).toHaveTextContent("503 unavailable");
  expect(needs).not.toHaveTextContent("still missing");
  expect(needs).toHaveTextContent("Needs an API agent that can start unattended");

  // A retry that succeeds and still reports the need may say so.
  await user.click(screen.getByTestId("np-workflows-recheck-retry"));
  await waitFor(() => expect(screen.queryByTestId("np-workflows-recheck-error")).toBeNull());
  expect(screen.getByTestId("np-workflow-needs")).toHaveTextContent("Checked again: still missing.");

  // And one that reports it fixed opens the form.
  vi.mocked(api.previewWorkflow).mockReturnValue(new Promise(() => {}));
  await user.click(screen.getByTestId("np-workflows-recheck"));
  expect(await screen.findByTestId("workflow-setup-form")).toBeInTheDocument();
  expect(api.workflowDefinitions).toHaveBeenCalledTimes(4);
});

test("a failed re-read of a refused folder is an error with Retry, never 'still not usable'", async () => {
  const user = userEvent.setup();
  vi.mocked(api.workflowDefinitions)
    .mockReset()
    .mockResolvedValueOnce({ definitions: [{ ...DEFN, needs: [FOLDER_NEED] }], engines: [ENGINE] })
    .mockRejectedValueOnce(new Error("503 unavailable"))
    .mockResolvedValue({ definitions: [{ ...DEFN, needs: [FOLDER_NEED] }], engines: [ENGINE] });
  renderWizard();
  await createIt(user);
  const refused = await screen.findByTestId("np-workflows-refused");
  await user.click(screen.getByTestId("np-workflows-recheck"));
  expect(await screen.findByTestId("np-workflows-recheck-error")).toHaveTextContent("503 unavailable");
  expect(refused).not.toHaveTextContent("still not usable");
  await user.click(screen.getByTestId("np-workflows-recheck-retry"));
  await waitFor(() => expect(screen.queryByTestId("np-workflows-recheck-error")).toBeNull());
  expect(screen.getByTestId("np-workflows-refused")).toHaveTextContent("Checked again: still not usable.");
});

test("a folder that becomes refused while a workflow is picked gives the project's exits back", async () => {
  const user = userEvent.setup();
  vi.mocked(api.workflowDefinitions)
    .mockReset()
    .mockResolvedValueOnce({ definitions: [{ ...DEFN, needs: [AGENT_NEED] }], engines: [] })
    .mockResolvedValue({
      definitions: [{ ...DEFN, needs: [AGENT_NEED, FOLDER_NEED] }],
      engines: [],
    });
  renderWizard();
  await createIt(user);
  await user.click(await screen.findByTestId("workflow-card"));
  // While a workflow is picked the wizard shows that workflow, not the project's exits.
  expect(screen.queryByRole("button", { name: "Start a session" })).toBeNull();
  await user.click(screen.getByTestId("np-workflows-recheck"));
  expect(await screen.findByTestId("np-workflows-refused")).toHaveTextContent(
    "That folder is outside your project folders",
  );
  expect(await screen.findByRole("button", { name: "Start a session" })).toBeInTheDocument();
  expect(screen.getByTestId("np-open-project")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: CREATED })).toBeInTheDocument();
});

test("a picked workflow that no longer fits after a re-read goes back to the list with the exits", async () => {
  const user = userEvent.setup();
  const other = { ...DEFN, id: "other-one", title: "Another workflow" };
  vi.mocked(api.workflowDefinitions)
    .mockReset()
    .mockResolvedValueOnce({ definitions: [{ ...DEFN, needs: [AGENT_NEED] }, other], engines: [] })
    .mockResolvedValue({ definitions: [other], engines: [ENGINE] });
  renderWizard();
  await createIt(user);
  await user.click((await screen.findAllByTestId("workflow-card"))[0]);
  await user.click(screen.getByTestId("np-workflows-recheck"));
  await waitFor(() => expect(screen.getAllByTestId("workflow-card")).toHaveLength(1));
  expect(await screen.findByRole("button", { name: "Start a session" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: CREATED })).toBeInTheDocument();
});

test("a new folder whose name already exists is labelled existing, reused", async () => {
  const user = userEvent.setup();
  renderWizard();
  await user.type(screen.getByLabelText("Project name"), "SampleProject two");
  const name = screen.getByLabelText("Folder name");
  await user.clear(name);
  await user.type(name, "sampleproject");
  expect(await screen.findByTestId("np-folder-preview")).toHaveTextContent(
    "existing folder, reused",
  );
  // …and the adopted-folder conflict is flagged here, before the server's 409.
  expect(screen.getByTestId("np-folder-owner")).toHaveTextContent(
    "SampleProject",
  );
});

test("an existing folder skips mkdir and creates the project on the pick", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createProject).mockResolvedValue(
    created({ name: "Picked", folders: ["/home/u/picked"], default_folder: "/home/u/picked" }),
  );
  renderWizard();
  await user.type(screen.getByLabelText("Project name"), "Picked");
  await user.click(screen.getByRole("radio", { name: /existing folder/i }));
  expect(createBtn()).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Choose folder…" }));
  await user.click(screen.getByRole("button", { name: "stub-pick" }));
  await user.click(createBtn());
  await screen.findByRole("heading", { name: "Add a workflow to Picked" });
  expect(api.fsMkdir).not.toHaveBeenCalled();
  expect(api.createProject).toHaveBeenCalledWith(
    expect.objectContaining({ default_folder: "/home/u/picked" }),
  );
  expect(api.workflowDefinitions).toHaveBeenCalledWith("/home/u/picked");
});

test("a 409 stays on the one screen with the server's reason and names the folder left in place", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createProject).mockRejectedValue(
    new ApiError(
      409,
      "folder '/home/u/payments-api' conflicts with '/home/u' already adopted by project p-9",
    ),
  );
  renderWizard();
  await fill(user);
  await user.click(createBtn());
  const alert = await screen.findByTestId("np-create-error");
  expect(alert).toHaveTextContent("conflicts with '/home/u'");
  // mkdir succeeded, so the folder exists — named, never called empty or new.
  expect(alert).toHaveTextContent(
    "The folder ~/payments-api exists and stays where it is.",
  );
  expect(alert.textContent).not.toMatch(/empty|new folder|newly/i);
  // What to change is on the same screen, still filled in.
  expect(screen.getByRole("heading", { name: "Create a project" })).toBeInTheDocument();
  expect(screen.getByLabelText("Folder name")).toHaveValue("payments-api");
  expect(api.workflowDefinitions).not.toHaveBeenCalled();
});

test("a refusal that names the colour opens More options", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createProject).mockRejectedValue(new ApiError(422, "invalid colour"));
  renderWizard();
  await fill(user);
  const more = screen.getByTestId("np-more").closest("details") as HTMLDetailsElement;
  expect(more.open).toBe(false);
  await user.click(createBtn());
  await screen.findByTestId("np-create-error");
  expect(more.open).toBe(true);
});

test("a mkdir refusal stops before the project create", async () => {
  const user = userEvent.setup();
  vi.mocked(api.fsMkdir).mockRejectedValue(
    new ApiError(422, "invalid folder name"),
  );
  renderWizard();
  await fill(user);
  await user.click(createBtn());
  expect(await screen.findByTestId("np-create-error")).toHaveTextContent(
    "invalid folder name",
  );
  expect(api.createProject).not.toHaveBeenCalled();
});

test("a create whose outcome is unknown (a 500) is never posted a second time", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createProject).mockRejectedValue(
    new ApiError(500, "POST /api/projects → 500"),
  );
  renderWizard();
  await fill(user);
  await user.click(createBtn());
  expect(await screen.findByTestId("np-create-error")).toHaveTextContent(
    "The creation result is unknown.",
  );
  expect(createBtn()).toBeDisabled();
  await user.click(createBtn());
  expect(api.createProject).toHaveBeenCalledTimes(1);
});

test("retrying a definite create refusal repeats idempotent mkdir, then creates one project", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createProject)
    .mockRejectedValueOnce(new ApiError(422, "invalid name"))
    .mockResolvedValueOnce(created());
  renderWizard();
  await fill(user);
  await user.click(createBtn());
  await screen.findByTestId("np-create-error");
  await user.click(createBtn());
  await screen.findByRole("heading", { name: CREATED });
  expect(api.fsMkdir).toHaveBeenCalledTimes(2);
  expect(api.createProject).toHaveBeenCalledTimes(2);
});

test("make-default sets default_project_id; a failure shows after the create and retries without re-creating", async () => {
  const user = userEvent.setup();
  vi.mocked(api.setPrefs)
    .mockRejectedValueOnce(new Error("down"))
    .mockResolvedValueOnce({});
  renderWizard();
  await fill(user);
  await user.click(screen.getByTestId("np-more"));
  await user.click(screen.getByRole("checkbox", { name: /default project/i }));
  await user.click(createBtn());
  expect(
    await screen.findByText("Created, but not set as your default project."),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(
    await screen.findByText("It is now your default project."),
  ).toBeInTheDocument();
  expect(api.setPrefs).toHaveBeenNthCalledWith(2, {
    default_project_id: "p-new",
  });
  expect(api.createProject).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalled();
});

test("after the create there is no Back and no Cancel: the project exists", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "dashboard" });
  await createIt(user);
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create project" })).toBeNull();
});

test("the create moves focus to the picker's heading", async () => {
  const user = userEvent.setup();
  renderWizard();
  await createIt(user);
  expect(screen.getByRole("heading", { name: CREATED })).toHaveFocus();
});

test("cancel from New session restores its draft exactly, with no project id", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "new-session", draft: DRAFT });
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await screen.findByRole("heading", { name: "New session" });
  expect(
    JSON.parse(screen.getByTestId("landed-state").textContent ?? "null"),
  ).toEqual({
    restoreDraft: DRAFT,
  });
});

test("finish from New session goes back with the project selected and the draft's choices", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "new-session", draft: DRAFT });
  await createIt(user);
  await user.click(await screen.findByRole("button", { name: "Done" }));
  await screen.findByRole("heading", { name: "New session" });
  expect(
    JSON.parse(screen.getByTestId("landed-state").textContent ?? "null"),
  ).toEqual({
    restoreDraft: { ...DRAFT, projectChoice: null },
    selectProjectId: "p-new",
  });
});

test("Done returns to the entry point", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "projects" });
  await createIt(user);
  await user.click(await screen.findByRole("button", { name: "Done" }));
  expect(
    await screen.findByRole("heading", { name: "Projects index" }),
  ).toBeInTheDocument();
});

test("Plan a mission here opens HQ on a fresh conversation (#2152: no New-mission form)", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "dashboard" });
  await createIt(user);
  await user.click(
    await screen.findByRole("button", { name: "Plan a mission here" }),
  );
  await screen.findByRole("heading", { name: "HQ" });
  expect(
    JSON.parse(screen.getByTestId("landed-state").textContent ?? "null"),
  ).toEqual({ hqCompose: true });
});

test("an unknown entry point gets no Done — only the picker's own exits", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "https://evil.example" });
  await createIt(user);
  expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Start a session" }),
  ).toBeInTheDocument();
});

test("leaving a dirty draft asks first; a clean one leaves at once", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "dashboard" });
  await user.type(screen.getByLabelText("Project name"), "Half done");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByRole("dialog")).toHaveTextContent(
    "has not been saved",
  );
  await user.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(screen.getByLabelText("Project name")).toHaveValue("Half done");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(
    await screen.findByRole("button", { name: "Discard and leave" }),
  );
  expect(
    await screen.findByRole("heading", { name: "Dashboard" }),
  ).toBeInTheDocument();
}, 15_000); // types a name and opens the leave dialog: over 5 s on a loaded CI runner

test("a clean wizard cancels without a question", async () => {
  const user = userEvent.setup();
  renderWizard({ from: "dashboard" });
  await waitFor(() => expect(api.projectEntities).toHaveBeenCalled());
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(
    await screen.findByRole("heading", { name: "Dashboard" }),
  ).toBeInTheDocument();
});

test("a name clash with an active project warns but does not block", async () => {
  const user = userEvent.setup();
  renderWizard();
  await waitFor(() => expect(api.projectEntities).toHaveBeenCalled());
  await user.type(screen.getByLabelText("Project name"), "sampleproject");
  expect(await screen.findByText(/already exists/)).toBeInTheDocument();
  const name = screen.getByLabelText("Folder name");
  await user.clear(name);
  await user.type(name, "another");
  expect(createBtn()).toBeEnabled();
});

// The app's entry point wraps everything in StrictMode, whose development mount runs each
// effect's setup, cleanup, setup. A liveness ref that is only cleared in the cleanup then reads
// "unmounted" forever: the clone would finish on the server and the wizard would stop (#2519).
test("under StrictMode a running clone still becomes a project and shows what it found", async () => {
  const user = userEvent.setup();
  const dir = ".battlelab/playbooks/delivery";
  vi.mocked(api.variables).mockResolvedValue({
    variables: [],
    collections: [],
  } as unknown as Awaited<ReturnType<typeof api.variables>>);
  vi.mocked(api.cloneStart).mockImplementation(async (body) => ({
    operation_id: (body as { operation_id: string }).operation_id,
    state: "running",
  }));
  vi.mocked(api.cloneStatus).mockImplementation(async (id) => ({
    operation_id: id,
    state: "done",
    result: { path: "/home/u/storefront", branch: "main", head: "a".repeat(40) },
  }));
  vi.mocked(api.discoverPlaybooks).mockResolvedValue({
    commit: "a".repeat(40),
    partial: false,
    more: 0,
    skipped: 0,
    candidates: [
      {
        dir,
        tree: "b".repeat(40),
        examined: true,
        valid: true,
        id: "delivery",
        name: "Delivery",
        version: "1.0.0",
        revision: "r1",
        library: "absent",
      },
    ],
  } as unknown as Awaited<ReturnType<typeof api.discoverPlaybooks>>);
  vi.mocked(api.importPlaybookFolder).mockResolvedValue({
    id: "delivery",
    revision: "r1",
    imported: true,
  });
  vi.mocked(api.createProject).mockResolvedValue(
    created({ folders: ["/home/u/storefront"], default_folder: "/home/u/storefront" }),
  );
  const router = createMemoryRouter([{ path: NEW_PROJECT_PATH, element: <NewProject /> }], {
    initialEntries: [NEW_PROJECT_PATH],
  });
  render(
    <StrictMode>
      <ConfigCtx.Provider value={{ project_roots: ["/home/u"] } as unknown as AppConfig}>
        <RouterProvider router={router} />
      </ConfigCtx.Provider>
    </StrictMode>,
  );
  await user.type(screen.getByLabelText("Project name"), "Storefront");
  await user.click(await screen.findByRole("radio", { name: /Clone a repository/ }));
  await user.type(
    screen.getByTestId("np-clone-url"),
    "https://example.com/acme/storefront.git",
  );
  await user.click(screen.getByRole("button", { name: "Clone and create project" }));
  // The first status read comes a poll interval after a "running" answer.
  expect(
    await screen.findByRole("heading", { name: CREATED }, { timeout: 8000 }),
  ).toBeInTheDocument();
  expect(api.cloneStart).toHaveBeenCalledTimes(1);
  expect(api.createProject).toHaveBeenCalledTimes(1);
  expect(await screen.findByTestId("np-repo-review")).toBeInTheDocument();
  expect(api.importPlaybookFolder).toHaveBeenCalledWith(
    expect.objectContaining({ path: "/home/u/storefront", dir }),
  );
}, 15000);
