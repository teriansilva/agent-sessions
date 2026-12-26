import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BrandCtx, STOCK_BRAND } from "../app/brand";
import { ConfigCtx, ConfigRefreshCtx, ConfigReloadCtx } from "../app/config";
import type { BrandEditor } from "../types/brandEditor";
import { api, ApiError } from "../lib/api";
import type { AppConfig } from "../types/api";
import type { WorkflowDefinition } from "../types/workflows";
import { resetHqChoiceStore } from "../components/hq/hqChoiceStore";
import { allNeeds } from "../components/onboarding/firstWorkflow";
import { Onboarding } from "./Onboarding";
import { MORE_SETUP, WIZARD_STEPS } from "./onboardingSteps";

/** The app bundles no release notes (#2013). A test that needs one supplies it the way the e2e
 *  specs do: the unstamped vitest build reads `__BATTLELAB_E2E_RELEASES__` (`bundledReleases`). */
const RELEASE_GLOBAL = globalThis as { __BATTLELAB_E2E_RELEASES__?: unknown };
function withRelease() {
  RELEASE_GLOBAL.__BATTLELAB_E2E_RELEASES__ = [
    { version: "0.20.0", assetDir: "whatsnew/0.20", slides: [{ id: "intro", eyebrow: "e", title: "t", body: "b" }] },
  ];
}
afterEach(() => {
  delete RELEASE_GLOBAL.__BATTLELAB_E2E_RELEASES__;
});

// The folder picker needs a browser (e2e covers it); the stub resolves a fixed path.
vi.mock("../components/FolderPickerModal", () => ({
  FolderPickerModal: ({ onPick }: { onPick: (p: string) => void }) => (
    <div role="dialog" aria-label="folder picker">
      <button type="button" onClick={() => onPick("/home/u/picked")}>
        stub-pick
      </button>
    </div>
  ),
}));

vi.mock("../lib/api", () => ({
  api: {
    engines: vi.fn(),
    folders: vi.fn(),
    fsDirs: vi.fn(),
    fsMkdir: vi.fn(),
    setPrefs: vi.fn(),
    completeOnboarding: vi.fn(),
    createProject: vi.fn(),
    aiReviewModels: vi.fn(),
    testAiEndpoint: vi.fn(),
    // #1657: the provider table the Endpoint & model picker renders (self-hosted presets included).
    aiProviders: vi.fn(async () => ({
      providers: [
        { id: "custom", label: "Custom (OpenAI-compatible)", group: "custom", kind: "openai-chat", base_url: "", url_editable: true, vendor: "", thinking_supported: true, auto_model: "", key_hint: "" },
        { id: "ollama", label: "Ollama", group: "self-hosted", kind: "openai-chat", base_url: "http://localhost:11434/v1", url_editable: true, vendor: "", thinking_supported: true, auto_model: "", key_hint: "" },
        { id: "lmstudio", label: "LM Studio", group: "self-hosted", kind: "openai-chat", base_url: "http://localhost:1234/v1", url_editable: true, vendor: "", thinking_supported: true, auto_model: "", key_hint: "" },
      ],
    })),
    // #1009: the Usage analytics step saves through this, and reconciles a failure with config().
    setAnalyticsConsent: vi.fn(),
    config: vi.fn(),
    // #1739: the Agents step reads the catalog; the Launch step creates an API session.
    plugins: vi.fn(),
    structuredCreate: vi.fn(),
    structuredStart: vi.fn(),
    // #2624: the First workflow step reads the definitions, previews and installs.
    workflowDefinitions: vi.fn(),
    previewWorkflow: vi.fn(),
    installWorkflow: vi.fn(),
    // #2636: the white-label "Your brand" step reads, previews and saves the brand.
    brandEditor: vi.fn(),
    brandPreview: vi.fn(),
    saveBrand: vi.fn(),
  },
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status = 0) {
      super(message);
      this.status = status;
    }
  },
}));

// #681: capture the launch navigation so we can assert the folder actually launched with.
const { mockNavigate } = vi.hoisted(() => ({ mockNavigate: vi.fn() }));
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => mockNavigate };
});

// Secure → Agents → Set up your AI.
async function gotoAiStep() {
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i })); // → agents
  await screen.findByText("claude");
  await userEvent.click(screen.getByRole("button", { name: /^next$/i })); // → ai
}

function cfg(over: Partial<AppConfig> = {}): AppConfig {
  return {
    csrf: "t",
    new_session_engines: ["claude"],
    terminal_backend: "ws",
    onboarded: false,
    ...over,
  } as AppConfig;
}

function renderWizard(onClose = vi.fn(), config = cfg(), refresh = vi.fn()) {
  render(
    <MemoryRouter>
      <ConfigRefreshCtx.Provider value={refresh}>
        <ConfigCtx.Provider value={config}>
          <Onboarding mode="wizard" onClose={onClose} />
        </ConfigCtx.Provider>
      </ConfigRefreshCtx.Provider>
    </MemoryRouter>,
  );
  return onClose;
}

beforeEach(() => {
  resetHqChoiceStore();
  mockNavigate.mockReset();
  vi.mocked(api.engines)
    .mockReset()
    .mockResolvedValue({
      engines: [
        { id: "claude", present: true, supports_new: true, bin: "/x/claude" },
        { id: "gemini", present: false, supports_new: false, bin: null },
      ],
    });
  vi.mocked(api.folders)
    .mockReset()
    .mockResolvedValue({
      folders: [{ cwd: "/home/u/battlelab", label: "battlelab" }],
    });
  vi.mocked(api.fsDirs)
    .mockReset()
    .mockResolvedValue({ path: "/home/u", home: "/home/u", dirs: [] });
  vi.mocked(api.setPrefs).mockReset().mockResolvedValue({});
  vi.mocked(api.aiReviewModels).mockReset().mockResolvedValue({ models: [] });
  vi.mocked(api.completeOnboarding).mockReset().mockResolvedValue({});
  vi.mocked(api.workflowDefinitions).mockReset().mockResolvedValue({ definitions: [], engines: [] });
  vi.mocked(api.previewWorkflow).mockReset();
  vi.mocked(api.installWorkflow).mockReset();
  vi.mocked(api.fsMkdir).mockReset();
  vi.mocked(api.setAnalyticsConsent).mockReset();
  vi.mocked(api.plugins)
    .mockReset()
    .mockResolvedValue({
      feed: { state: "ready", error: null },
      catalog: [],
      plugins: [],
      operations: [],
      roster_generation: 1,
      roster_revision: null,
    });
  vi.mocked(api.structuredCreate).mockReset();
  vi.mocked(api.structuredStart).mockReset().mockResolvedValue({} as never);
  sessionStorage.clear();
  vi.mocked(api.config).mockReset();
  vi.mocked(api.createProject)
    .mockReset()
    .mockResolvedValue({
      id: "p1",
      name: "BattleLab Ops",
      color: "",
      folders: ["/home/u/battlelab"],
      default_folder: "/home/u/battlelab",
      archived: false,
      created_at: 0,
    });
});

test("security → agents lists the roster's agents and the catalog's, each with its client (#1739)", async () => {
  vi.mocked(api.plugins).mockResolvedValue({
    feed: { state: "ready", error: null },
    catalog: [
      {
        manifest: {
          identity: { id: "newcomer", label: "Newcomer CLI", publisher: "Example", version: "1.0.0" },
          runtime: { kind: "pty" },
        },
        digest: "d",
      },
      {
        manifest: {
          identity: { id: "blocked", label: "Blocked CLI", publisher: "Example", version: "2.0.0" },
          runtime: { kind: "pty" },
        },
        digest: "e",
        installable: false,
        reason: "not offered for this platform",
      },
      {
        manifest: {
          identity: { id: "lone-api", label: "Lone API", publisher: "Example", version: "1.0.0" },
          runtime: { kind: "api" },
          api: { kind: "x", source: "nowhere" },
        },
        digest: "f",
      },
    ],
    plugins: [],
    operations: [],
    roster_generation: 1,
    roster_revision: null,
  });
  renderWizard();
  // #2624: setup opens on Secure; there is no Welcome step before it.
  expect(
    screen.getByRole("heading", { name: /secure your deck/i }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: /add two-factor/i }),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByText("claude")).toBeInTheDocument();
  const list = screen.getByRole("list", { name: "Agents" });
  // claude's API client is in the roster but not ready: "API available", with the reason.
  const claude = within(list).getByText("claude").closest("li")!;
  expect(within(claude).getByText("API available")).toBeInTheDocument();
  expect(claude).toHaveTextContent(/2\.1\.287 or later is required/);
  // An agent with no API client at all.
  const gemini = within(list).getByText("gemini").closest("li")!;
  expect(within(gemini).getByText("Terminal only")).toBeInTheDocument();
  // A catalog agent this host lacks: Not installed, with an inline Install.
  const newcomer = within(list).getByText("Newcomer CLI").closest("li")!;
  expect(newcomer).toHaveTextContent(/not installed/i);
  // Every catalog agent is a row (Hermes 7251): one this host can't install says why, no Install…
  const blocked = within(list).getByText("Blocked CLI").closest("li")!;
  expect(blocked).toHaveTextContent(/unavailable/i);
  expect(blocked).toHaveTextContent("not offered for this platform");
  expect(within(blocked).queryByRole("button")).not.toBeInTheDocument();
  // …and an API client whose console agent is nowhere is listed on its own.
  expect(within(list).getByText("Lone API")).toBeInTheDocument();
  await userEvent.click(within(newcomer).getByRole("button", { name: /install/i }));
  // The Add-agent flow opens INLINE, fixed on that agent — setup is not left.
  const flow = await screen.findByRole("region", { name: /set up newcomer cli/i });
  // #2619: one Install click; no picker (no cards) for an agent fixed by its row.
  expect(await within(flow).findByRole("button", { name: "Install Newcomer CLI" })).toBeInTheDocument();
  expect(within(flow).queryByRole("radiogroup")).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: /your agents/i })).toBeInTheDocument();
  expect(mockNavigate).not.toHaveBeenCalled();
});

test("a catalog refresh that fails after a good read withdraws every install action (#1739)", async () => {
  const good = {
    feed: { state: "ready" as const, error: null },
    catalog: [
      {
        manifest: {
          identity: { id: "newcomer", label: "Newcomer CLI", publisher: "Example", version: "1.0.0" },
          runtime: { kind: "pty" as const },
        },
        digest: "d",
      },
    ],
    plugins: [],
    operations: [],
    roster_generation: 1,
    roster_revision: null,
  };
  vi.mocked(api.plugins)
    .mockResolvedValueOnce(good) // the wizard opens
    .mockResolvedValueOnce(good) // the Agents step, first visit
    .mockRejectedValue(new Error("feed unreachable")); // every later read
  renderWizard();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByRole("button", { name: /install: newcomer cli/i })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^next$/i })); // → ai
  await userEvent.click(screen.getByRole("button", { name: /^back$/i })); // → agents: re-read fails
  expect(await screen.findByRole("alert")).toHaveTextContent(/couldn’t load the agent catalog/i);
  expect(screen.getByText("Newcomer CLI")).toBeInTheDocument(); // the row stays…
  expect(screen.queryByRole("button", { name: /install/i })).not.toBeInTheDocument(); // …inert
});

test("an older catalog read answering after a newer failed one changes nothing (#1739)", async () => {
  let older!: (v: unknown) => void;
  vi.mocked(api.plugins)
    .mockReturnValueOnce(new Promise((r) => (older = r)) as never) // the wizard opens: held
    .mockRejectedValue(new Error("feed unreachable")); // the Agents step's newer read fails
  renderWizard();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/couldn’t load the agent catalog/i);
  await act(async () =>
    older({
      feed: { state: "ready", error: null },
      catalog: [
        {
          manifest: {
            identity: { id: "newcomer", label: "Newcomer CLI", publisher: "Example", version: "1.0.0" },
            runtime: { kind: "pty" },
          },
          digest: "d",
        },
      ],
      plugins: [],
      operations: [],
      roster_generation: 1,
      roster_revision: null,
    }),
  );
  expect(screen.getByRole("alert")).toHaveTextContent(/couldn’t load the agent catalog/i);
  expect(screen.queryByText("Newcomer CLI")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /install/i })).not.toBeInTheDocument();
});

test("the Agents step says when the catalog couldn't load and still lists the host's agents (#1739)", async () => {
  vi.mocked(api.plugins).mockRejectedValue(new Error("feed unreachable"));
  renderWizard();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByText("claude")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent(/couldn’t load the agent catalog/i);
  expect(screen.queryByRole("button", { name: /^install/i })).not.toBeInTheDocument();
});

test("security step: login-off (relay) shows the skip panel + how-to-enable-login, not 2FA", async () => {
  renderWizard(vi.fn(), cfg({ auth_mode: "none" }));
  expect(screen.getByText(/login is off/i)).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /add two-factor/i }),
  ).not.toBeInTheDocument();
  // #682: the login-off step now explains how to enable login, with the verified recipe.
  expect(screen.getByText(/prefer a password login/i)).toBeInTheDocument();
  expect(
    screen.getByText(
      (c, el) =>
        el?.tagName === "CODE" && c.includes("reset-password --prompt"),
    ),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByText("claude")).toBeInTheDocument();
});

test("security step: the Windows app says it runs under the Windows account, never the relay", () => {
  renderWizard(vi.fn(), cfg({ auth_mode: "none", desktop: true }));
  expect(screen.getByText("BattleLab runs under your Windows account")).toBeInTheDocument();
  expect(screen.queryByText(/login is off|blind relay/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/prefer a password login/i)).not.toBeInTheDocument();
});

test("security step: a re-run with 2FA already enabled shows it as on, not an enroll offer", async () => {
  // #675 (Hermes): re-enrolling when 2FA is already on needs fresh proof (server 403s), so the
  // replay path must render the enabled state from config instead of offering enrollment.
  renderWizard(vi.fn(), cfg({ two_factor_enabled: true }));
  expect(
    screen.getByText(/two-factor authentication is on/i),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /add two-factor/i }),
  ).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByText("claude")).toBeInTheDocument();
});

test("Skip setup persists onboarded and closes the wizard", async () => {
  const onClose = renderWizard();
  await userEvent.click(screen.getByRole("button", { name: /skip setup/i }));
  expect(api.completeOnboarding).toHaveBeenCalledTimes(1);
  // No release notes are bundled (#2013), so there is nothing for setup to cover.
  expect(api.completeOnboarding).toHaveBeenCalledWith(undefined, false);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("Skip setup covers the bundled release notes, so the dialog never follows the wizard (#971)", async () => {
  withRelease();
  const onClose = renderWizard();
  await userEvent.click(screen.getByRole("button", { name: /skip setup/i }));
  expect(api.completeOnboarding).toHaveBeenCalledWith("0.20.0", false);
  expect(onClose).toHaveBeenCalledTimes(1);
});

// The AI step is the same Endpoint & model component Settings uses (#956), so the wizard cannot
// keep a diverging copy of the old "Save & validate" flow. Its behaviour is pinned in
// AiEndpointSetup.test.tsx; these tests pin that the wizard hosts it and never blocks setup.

const SAVED_OPENAI = {
  enabled: false,
  base_url: "https://api.openai.com/v1",
  model: "",
  interval_minutes: 5,
  max_input_chars: 24000,
  request_timeout: null,
  api_key_set: true,
  configured: true,
};

test("AI step: Save connection checks, then saves, then refreshes config — and Save model stores the model (#692/#956)", async () => {
  const user = userEvent.setup();
  const refresh = vi.fn();
  vi.mocked(api.testAiEndpoint).mockResolvedValue({
    models: ["gpt-4o", "o3-mini"],
    listing: "ok",
  });
  vi.mocked(api.setPrefs).mockImplementation(async (p) => ({
    ai_review: {
      ...SAVED_OPENAI,
      ...(p as { ai_review: { model?: string } }).ai_review,
    },
  }));
  renderWizard(vi.fn(), cfg(), refresh);
  await gotoAiStep();
  expect(
    screen.queryByRole("button", { name: /save & validate/i }),
  ).not.toBeInTheDocument();

  await user.type(screen.getByLabelText(/Base URL/i), "https://api.openai.com/v1");
  await user.type(screen.getByLabelText(/API key/i), "sk-secret");
  // A remote endpoint waits for the egress acknowledgement (#1671).
  await user.click(screen.getByRole("checkbox", { name: /I understand session content is sent to/ }));
  await user.click(screen.getByRole("button", { name: "Save connection" }));

  const body = {
    base_url: "https://api.openai.com/v1",
    api_key: "sk-secret",
    egress_acknowledged: true,
  };
  expect(api.testAiEndpoint).toHaveBeenCalledWith(body);
  await waitFor(() =>
    expect(api.setPrefs).toHaveBeenCalledWith({ ai_review: body }),
  );
  // Settings → AI must reflect the wizard's save without a reload (#692).
  await waitFor(() => expect(refresh).toHaveBeenCalled());

  const combo = await screen.findByRole("combobox", { name: "Model" });
  expect(
    within(combo).getByRole("option", { name: "o3-mini" }),
  ).toBeInTheDocument();
  await user.selectOptions(combo, "o3-mini");
  await user.click(screen.getByRole("button", { name: "Save model" }));
  await waitFor(() =>
    expect(api.setPrefs).toHaveBeenCalledWith({
      ai_review: { model: "o3-mini", request_timeout: null },
    }),
  );
});

test("AI step: a failed check says why and never blocks setup (#692/#956)", async () => {
  const user = userEvent.setup();
  vi.mocked(api.testAiEndpoint).mockRejectedValue(
    new ApiError("401 Unauthorized", 502),
  );
  renderWizard();
  await gotoAiStep();
  await user.type(screen.getByLabelText(/Base URL/i), "https://api.openai.com/v1");
  await user.type(screen.getByLabelText(/API key/i), "sk-bad");
  // A remote endpoint waits for the egress acknowledgement (#1671).
  await user.click(screen.getByRole("checkbox", { name: /I understand session content is sent to/ }));
  await user.click(screen.getByRole("button", { name: "Save connection" }));
  expect(
    await screen.findByText("✗ Not saved — 401 Unauthorized"),
  ).toBeInTheDocument();
  expect(api.setPrefs).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: /^next$/i })).toBeEnabled();
});

test("AI step: skipping is always possible — nothing configured, Next still works", async () => {
  renderWizard();
  await gotoAiStep();
  expect(screen.getByRole("button", { name: /^next$/i })).toBeEnabled();
  expect(
    screen.getByRole("button", { name: /i'll do this later/i }),
  ).toBeEnabled();
});

test("tour mode shows the slideshow and Done closes it", async () => {
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <ConfigCtx.Provider value={cfg()}>
        <Onboarding mode="tour" onClose={onClose} />
      </ConfigCtx.Provider>
    </MemoryRouter>,
  );
  expect(
    screen.getByRole("heading", { name: "Welcome, Commander" }),
  ).toBeInTheDocument();
  expect(screen.getByText("1 / 10")).toBeInTheDocument();
  // 10 slides (#1544 refresh): Dashboard, HQ, sessions, Missions (beta), Library, then the rest.
  const next = () => userEvent.click(screen.getByRole("button", { name: /^next$/i }));
  await next();
  expect(screen.getByRole("heading", { name: /^HQ/ })).toBeInTheDocument();
  await next();
  expect(screen.getByRole("heading", { name: "Every agent, one deck" })).toBeInTheDocument();
  await next();
  expect(screen.getByRole("heading", { name: "Missions (beta)" })).toBeInTheDocument();
  await next();
  expect(screen.getByRole("heading", { name: "The Library" })).toBeInTheDocument();
  for (let k = 0; k < 4; k++) await next();
  expect(screen.getByText(/home free — from anywhere/i)).toBeInTheDocument();
  await next();
  // The last slide points at where the tour lives now — the operator menu, not a `?` button.
  expect(screen.getByText(/operator menu/i)).toBeInTheDocument();
  expect(screen.queryByText(/the \? in the top bar/i)).not.toBeInTheDocument();
  expect(screen.getByText("10 / 10")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^done$/i }));
  expect(onClose).toHaveBeenCalledTimes(1);
  // The standalone tour never persists onboarding.
  expect(api.completeOnboarding).not.toHaveBeenCalled();
});

test("the tour offers What's new when the shell can open it (#971)", async () => {
  withRelease();
  const onWhatsNew = vi.fn();
  render(
    <MemoryRouter>
      <ConfigCtx.Provider value={cfg()}>
        <Onboarding mode="tour" onClose={vi.fn()} onWhatsNew={onWhatsNew} />
      </ConfigCtx.Provider>
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole("button", { name: "What's new in 0.20" }));
  expect(onWhatsNew).toHaveBeenCalledTimes(1);
});

test("the tour offers no What's new while no release notes are bundled (#2013)", () => {
  render(
    <MemoryRouter>
      <ConfigCtx.Provider value={cfg()}>
        <Onboarding mode="tour" onClose={vi.fn()} onWhatsNew={vi.fn()} />
      </ConfigCtx.Provider>
    </MemoryRouter>,
  );
  expect(screen.getByText("1 / 10")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /what's new/i })).not.toBeInTheDocument();
});

test("the tour answers the arrow keys (#971)", async () => {
  render(
    <MemoryRouter>
      <ConfigCtx.Provider value={cfg()}>
        <Onboarding mode="tour" onClose={vi.fn()} />
      </ConfigCtx.Provider>
    </MemoryRouter>,
  );
  await userEvent.keyboard("{ArrowRight}");
  expect(screen.getByText("2 / 10")).toBeInTheDocument();
  await userEvent.keyboard("{ArrowLeft}");
  expect(screen.getByText("1 / 10")).toBeInTheDocument();
  // Without the shell's callback there is nothing to open, so no button.
  expect(screen.queryByRole("button", { name: /what's new/i })).not.toBeInTheDocument();
});

// ---- Four steps (#2624) -------------------------------------------------------------------------

function railLabels() {
  const rail = screen.getByRole("navigation", { name: "Setup steps" });
  return within(rail)
    .getAllByText(/./, { selector: "span:not([class*=stepDot]):not([class*=railHead])" })
    .map((el) => el.textContent?.replace(/^\d+/, "").trim());
}

test("setup is four steps, with or without an AI endpoint or analytics (#2624)", () => {
  renderWizard();
  expect(railLabels()).toEqual(["Secure", "Agents", "AI", "First workflow"]);
  expect(WIZARD_STEPS).toEqual(["security", "agents", "ai", "workflow"]);
});

test("every step that left the wizard is listed with a page of its own (#2624)", () => {
  expect(MORE_SETUP.map((m) => m.id)).toEqual([
    "tour", "contact", "connectors", "project", "session", "system", "analytics",
  ]);
  for (const m of MORE_SETUP) if (m.id !== "tour") expect(m.to).toMatch(/^\//);
});

test("a local preset fills the Base URL draft and saves nothing", async () => {
  vi.mocked(api.testAiEndpoint).mockClear();
  renderWizard();
  await gotoAiStep();
  // Presets are the self-hosted tiles of the provider picker since #1671.
  const presets = await screen.findByRole("radiogroup", { name: /self-hosted/i });
  await userEvent.click(await within(presets).findByRole("radio", { name: "Ollama" }));
  expect(screen.getByLabelText(/base url/i)).toHaveValue(
    "http://localhost:11434/v1",
  );
  expect(
    within(presets).getByRole("radio", { name: "Ollama" }),
  ).toHaveAttribute("aria-checked", "true");
  await userEvent.click(within(presets).getByRole("radio", { name: "LM Studio" }));
  expect(screen.getByLabelText(/base url/i)).toHaveValue(
    "http://localhost:1234/v1",
  );
  expect(api.setPrefs).not.toHaveBeenCalled();
  expect(api.testAiEndpoint).not.toHaveBeenCalled();
});

// ---- Usage analytics (#1009): a choice on the Secure step, never preselected (#2624) ----------

const UNDECIDED = { enabled: false, decided: false, available: true };
const ANALYTICS_ON = { enabled: true, decided: true, available: true };
const share = () => screen.getByRole("radio", { name: "Share usage analytics" });
const dontShare = () => screen.getByRole("radio", { name: "Don’t share" });
const onAgents = () => screen.findByText("claude");

test("usage analytics: a fresh install has neither option picked; picking Share saves true", async () => {
  vi.mocked(api.setAnalyticsConsent).mockResolvedValue({ analytics: ANALYTICS_ON });
  const refresh = vi.fn();
  renderWizard(vi.fn(), cfg({ analytics: UNDECIDED }), refresh);
  expect(share()).not.toBeChecked();
  expect(dontShare()).not.toBeChecked();
  expect(
    screen.getByText(/Nothing is sent unless you choose Share and continue\./),
  ).toBeInTheDocument();
  await userEvent.click(share());
  await userEvent.click(screen.getByRole("button", { name: /^continue/i }));
  expect(api.setAnalyticsConsent).toHaveBeenCalledWith(true);
  // The refreshed config fetch is what lets the first day count.
  expect(refresh).toHaveBeenCalled();
  expect(await onAgents()).toBeInTheDocument();
});

test("usage analytics: continuing without a choice saves nothing, so the install stays undecided", async () => {
  renderWizard(vi.fn(), cfg({ analytics: UNDECIDED }));
  await userEvent.click(screen.getByRole("button", { name: /^continue/i }));
  expect(await onAgents()).toBeInTheDocument();
  expect(api.setAnalyticsConsent).not.toHaveBeenCalled();
});

test("usage analytics: Don’t share records a no", async () => {
  vi.mocked(api.setAnalyticsConsent).mockResolvedValue({
    analytics: { enabled: false, decided: true, available: true },
  });
  renderWizard(vi.fn(), cfg({ analytics: UNDECIDED }));
  await userEvent.click(dontShare());
  await userEvent.click(screen.getByRole("button", { name: /^continue/i }));
  expect(api.setAnalyticsConsent).toHaveBeenCalledWith(false);
  expect(await onAgents()).toBeInTheDocument();
});

test("usage analytics: the choice and the exits are frozen while the save is pending, so a late edit cannot be dropped", async () => {
  let resolveSave: (v: { analytics: typeof ANALYTICS_ON }) => void = () => {};
  vi.mocked(api.setAnalyticsConsent).mockReturnValue(
    new Promise((res) => {
      resolveSave = res;
    }),
  );
  renderWizard(vi.fn(), cfg({ analytics: UNDECIDED }));
  await userEvent.click(share());
  await userEvent.click(screen.getByRole("button", { name: /^continue/i })); // POST true, pending
  expect(share()).toBeDisabled();
  expect(dontShare()).toBeDisabled();
  expect(screen.getByRole("button", { name: /skip setup/i })).toBeDisabled();
  await userEvent.click(dontShare()); // an edit attempt while pending does nothing
  expect(share()).toBeChecked();
  await act(async () => {
    resolveSave({ analytics: ANALYTICS_ON });
  });
  expect(await onAgents()).toBeInTheDocument();
  expect(api.setAnalyticsConsent).toHaveBeenCalledTimes(1);
  expect(api.setAnalyticsConsent).toHaveBeenCalledWith(true);
});

test("usage analytics: Where it goes names the provider's collector when the brand points analytics elsewhere (#2551 W6)", () => {
  renderWizard(vi.fn(), cfg({ analytics: { ...UNDECIDED, collector_host: "stats.example.com" } as AppConfig["analytics"] }));
  const where = within(screen.getByTestId("setup-analytics")).getByText(/The Umami server at/);
  expect(where).toHaveTextContent(
    "The Umami server at stats.example.com, which the provider of this app runs; they decide what it and the web server in front of it keep. Up to three delivery attempts a day.",
  );
  expect(within(where).getByText("stats.example.com").tagName).toBe("B");
  expect(screen.queryByText(/BattleLab team/)).toBeNull();
});

test("usage analytics: Where it goes names the BattleLab team's server on a stock install", () => {
  renderWizard(vi.fn(), cfg({ analytics: UNDECIDED }));
  expect(within(screen.getByTestId("setup-analytics")).getByText(/self-hosted Umami server/)).toBeInTheDocument();
});

test("usage analytics: an onboarded operator replaying setup also starts with nothing picked", () => {
  renderWizard(vi.fn(), cfg({ onboarded: true, analytics: UNDECIDED }));
  expect(share()).not.toBeChecked();
  expect(dontShare()).not.toBeChecked();
});

test("usage analytics: a stored decision is shown, is not saved again, and the closing line says it stays in effect", async () => {
  renderWizard(vi.fn(), cfg({ analytics: ANALYTICS_ON }));
  expect(share()).toBeChecked();
  expect(
    screen.getByText(/Your current setting stays in effect until you continue\./),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^continue/i }));
  expect(await onAgents()).toBeInTheDocument();
  expect(api.setAnalyticsConsent).not.toHaveBeenCalled();
});

test("usage analytics: the server's kill switch removes the choice", async () => {
  renderWizard(
    vi.fn(),
    cfg({ analytics: { enabled: false, decided: false, available: false } }),
  );
  expect(screen.queryByRole("radio", { name: "Share usage analytics" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^continue/i }));
  expect(await onAgents()).toBeInTheDocument();
  expect(api.setAnalyticsConsent).not.toHaveBeenCalled();
});

test("usage analytics: a failed switch to Don’t share on an enabled replay stays, names 'on', and offers Try again", async () => {
  vi.mocked(api.setAnalyticsConsent).mockRejectedValueOnce(new Error("offline"));
  vi.mocked(api.config).mockResolvedValue(cfg({ onboarded: true, analytics: ANALYTICS_ON }));
  renderWizard(vi.fn(), cfg({ onboarded: true, analytics: ANALYTICS_ON }));
  expect(share()).toBeChecked();
  await userEvent.click(dontShare());
  await userEvent.click(screen.getByRole("button", { name: /^continue/i }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "your previous setting (on) is still in effect",
  );
  expect(screen.getByRole("heading", { name: "Secure your deck" })).toBeInTheDocument();
  // Try again, and this time it lands.
  vi.mocked(api.setAnalyticsConsent).mockResolvedValueOnce({
    analytics: { enabled: false, decided: true, available: true },
  });
  await userEvent.click(screen.getByRole("button", { name: /^try again/i }));
  expect(await onAgents()).toBeInTheDocument();
});

test("usage analytics: a lost response whose write landed advances", async () => {
  vi.mocked(api.setAnalyticsConsent).mockRejectedValueOnce(new Error("timeout"));
  vi.mocked(api.config).mockResolvedValue(cfg({ analytics: ANALYTICS_ON }));
  renderWizard(vi.fn(), cfg({ analytics: UNDECIDED }));
  await userEvent.click(share());
  await userEvent.click(screen.getByRole("button", { name: /^continue/i }));
  expect(await onAgents()).toBeInTheDocument();
});

test("usage analytics: when the save and the read both fail, the setting is reported unknown", async () => {
  vi.mocked(api.setAnalyticsConsent).mockRejectedValueOnce(new Error("offline"));
  vi.mocked(api.config).mockRejectedValueOnce(new Error("offline"));
  renderWizard(vi.fn(), cfg({ analytics: UNDECIDED }));
  await userEvent.click(dontShare());
  await userEvent.click(screen.getByRole("button", { name: /^continue/i }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "the current setting couldn't be read",
  );
  expect(screen.getByRole("heading", { name: "Secure your deck" })).toBeInTheDocument();
});

test("usage analytics: skipping setup records no analytics decision", async () => {
  const onClose = vi.fn();
  renderWizard(onClose, cfg({ analytics: UNDECIDED }));
  await userEvent.click(screen.getByRole("button", { name: /skip setup/i }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(api.completeOnboarding).toHaveBeenCalled();
  expect(api.setAnalyticsConsent).not.toHaveBeenCalled();
});

// ---- First workflow (#2624): the Workflows cards, form and installer, inside setup -------------

const REPORT: WorkflowDefinition = {
  id: "keep-a-report-up-to-date",
  title: "Keep a report up to date",
  summary: "Researches a topic on the web on a schedule and updates one report with sources.",
  category: "research",
  runs_as: "session",
  first_run: true,
  questions: [{ name: "topic", type: "text", label: "What is the report about?", required: true }],
  limits: { max_runs_per_day: 4, pause_after_failures: 3, max_run_minutes: 45 },
};
const ENGINES = [{ id: "claude-api", label: "Claude Code (API)" }];
const NEED_AGENT = {
  code: "api_agent",
  title: "Needs an API agent that can start unattended",
  detail: "No signed-in agent can run a workflow yet.",
  fix: "agents",
};
const NEED_ROOT = {
  code: "project_root",
  title: "Needs a place for projects",
  detail: "BattleLab has no projects folder configured.",
  fix: "project_roots",
};

async function gotoWorkflowStep() {
  await gotoAiStep();
  await userEvent.click(screen.getByRole("button", { name: /i'll do this later/i }));
  return screen.findByTestId("setup-workflow-step");
}

test("the last step lists the workflows, and a picked one installs through the one installer, completes setup and opens its page", async () => {
  vi.mocked(api.workflowDefinitions).mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
  vi.mocked(api.previewWorkflow).mockImplementation(async (body) => ({
    definition: REPORT,
    answers: body.answers,
    ready: true,
    needs: [],
    engines: ENGINES,
    run_now: true,
    lines: ["Create a project “Keep a report up to date”.", "Run once now, then on its schedule."],
    bound_digest: "digest-1",
  }));
  vi.mocked(api.installWorkflow).mockResolvedValue({ id: "wf-1" } as never);
  const onClose = renderWizard();
  const step = await gotoWorkflowStep();
  await userEvent.click(await within(step).findByRole("button", { name: /keep a report up to date/i }));
  expect(screen.getByRole("heading", { name: "Keep a report up to date" })).toBeInTheDocument();
  await userEvent.type(screen.getByLabelText(/what is the report about/i), "Heat pumps");
  const confirm = screen.getByRole("button", { name: "Set up and run now" });
  await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 3000 });
  expect(api.completeOnboarding).not.toHaveBeenCalled();
  await userEvent.click(confirm);
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/workflows/wf-1"));
  expect(api.installWorkflow).toHaveBeenCalledTimes(1);
  expect(vi.mocked(api.installWorkflow).mock.calls[0][0]).toMatchObject({
    definition_id: REPORT.id,
    answers: { topic: "Heat pumps" },
    consent: true,
    bound_digest: "digest-1",
    run_now: true,
  });
  expect(api.completeOnboarding).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("Other workflows returns to the cards, and Finish without a workflow completes setup with no install", async () => {
  vi.mocked(api.workflowDefinitions).mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
  const onClose = renderWizard();
  const step = await gotoWorkflowStep();
  await userEvent.click(await within(step).findByRole("button", { name: /keep a report up to date/i }));
  await userEvent.click(screen.getByRole("button", { name: "Other workflows" }));
  expect(screen.getByRole("heading", { name: "Your first workflow" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Finish without a workflow" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(api.completeOnboarding).toHaveBeenCalledTimes(1);
  expect(api.installWorkflow).not.toHaveBeenCalled();
});

test("with no API agent the step says so and goes back to the wizard's own Agents step", async () => {
  vi.mocked(api.workflowDefinitions).mockResolvedValue({
    definitions: [{ ...REPORT, needs: [NEED_AGENT] }],
    engines: [],
  });
  renderWizard();
  const step = await gotoWorkflowStep();
  expect(await within(step).findByText(NEED_AGENT.title)).toBeInTheDocument();
  expect(within(step).getByText(/One thing is missing/)).toBeInTheDocument();
  await userEvent.click(within(step).getByRole("button", { name: /back to agents/i }));
  expect(screen.getByRole("heading", { name: "Your agents" })).toBeVisible();
});

test("a Check again that failed says so and keeps the last answer; the next one that answers clears it", async () => {
  vi.mocked(api.workflowDefinitions)
    .mockResolvedValueOnce({ definitions: [{ ...REPORT, needs: [NEED_AGENT] }], engines: [] })
    .mockRejectedValueOnce(new Error("503 unavailable"))
    .mockResolvedValue({ definitions: [REPORT], engines: [] });
  renderWizard();
  const step = await gotoWorkflowStep();
  await within(step).findByText(NEED_AGENT.title);
  await userEvent.click(within(step).getByTestId("setup-workflow-recheck"));
  const alert = await within(step).findByTestId("setup-workflow-recheck-error");
  expect(alert).toHaveTextContent("Couldn’t check again");
  expect(alert).toHaveTextContent("503 unavailable");
  expect(within(step).getByText(NEED_AGENT.title)).toBeInTheDocument();
  await userEvent.click(within(step).getByTestId("setup-workflow-recheck"));
  expect(await within(step).findByTestId("workflow-card")).toBeInTheDocument();
  expect(within(step).queryByTestId("setup-workflow-recheck-error")).toBeNull();
});

test("with no projects folder nothing is created until the press; the press makes ~/BattleLab, sets it and re-reads", async () => {
  vi.mocked(api.workflowDefinitions)
    .mockResolvedValueOnce({ definitions: [{ ...REPORT, needs: [NEED_ROOT] }], engines: ENGINES })
    .mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
  vi.mocked(api.fsMkdir).mockResolvedValue({ path: "/home/u/BattleLab" });
  const refresh = vi.fn();
  renderWizard(vi.fn(), cfg(), refresh);
  const step = await gotoWorkflowStep();
  const make = await within(step).findByRole("button", { name: "Create ~/BattleLab" });
  expect(within(step).getByText(/the session list shows sessions from that folder/)).toBeInTheDocument();
  expect(api.fsMkdir).not.toHaveBeenCalled();
  expect(api.setPrefs).not.toHaveBeenCalled();
  await userEvent.click(make);
  await waitFor(() =>
    expect(api.setPrefs).toHaveBeenCalledWith({ project_roots: ["/home/u/BattleLab"] }),
  );
  expect(api.fsMkdir).toHaveBeenCalledWith("/home/u", "BattleLab");
  expect(refresh).toHaveBeenCalled();
  // Re-read: the need is gone and the cards are there.
  expect(await within(step).findByRole("button", { name: /keep a report up to date/i })).toBeInTheDocument();
});

test("a projects folder that can't be set says why and changes nothing else", async () => {
  vi.mocked(api.workflowDefinitions).mockResolvedValue({
    definitions: [{ ...REPORT, needs: [NEED_ROOT] }],
    engines: ENGINES,
  });
  vi.mocked(api.fsMkdir).mockRejectedValue(new ApiError("outside your home directory", 403));
  renderWizard();
  const step = await gotoWorkflowStep();
  await userEvent.click(await within(step).findByRole("button", { name: "Create ~/BattleLab" }));
  expect(await within(step).findByRole("alert")).toHaveTextContent("outside your home directory");
  expect(api.setPrefs).not.toHaveBeenCalled();
});

test("a press that made the folder but could not save it says so; pressing again is safe and adds to what is configured", async () => {
  vi.mocked(api.workflowDefinitions)
    .mockResolvedValueOnce({ definitions: [{ ...REPORT, needs: [NEED_ROOT] }], engines: ENGINES })
    .mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
  vi.mocked(api.fsMkdir).mockResolvedValue({ path: "/home/u/BattleLab" });
  vi.mocked(api.setPrefs).mockRejectedValueOnce(new ApiError("prefs are busy", 503));
  // A root set on another page since the need was read: it must survive the press.
  renderWizard(vi.fn(), { ...cfg(), project_roots: ["/home/u/work"] });
  const step = await gotoWorkflowStep();
  const make = await within(step).findByRole("button", { name: "Create ~/BattleLab" });
  await userEvent.click(make);
  expect(await within(step).findByRole("alert")).toHaveTextContent("prefs are busy");
  expect(api.workflowDefinitions).toHaveBeenCalledTimes(1);
  await userEvent.click(within(step).getByRole("button", { name: "Create ~/BattleLab" }));
  expect(await within(step).findByRole("button", { name: /keep a report up to date/i })).toBeInTheDocument();
  expect(api.fsMkdir).toHaveBeenCalledTimes(2);
  expect(api.setPrefs).toHaveBeenLastCalledWith({
    project_roots: ["/home/u/work", "/home/u/BattleLab"],
  });
});

const READY = async (body: { answers: unknown }) =>
  ({
    definition: REPORT,
    answers: body.answers,
    ready: true,
    needs: [],
    engines: ENGINES,
    run_now: true,
    lines: ["Run once now, then on its schedule."],
    bound_digest: "digest-1",
  }) as never;

async function fillAndConfirm(step: HTMLElement) {
  await userEvent.click(await within(step).findByRole("button", { name: /keep a report up to date/i }));
  await userEvent.type(screen.getByLabelText(/what is the report about/i), "Heat pumps");
  const confirm = screen.getByRole("button", { name: "Set up and run now" });
  await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 3000 });
  await userEvent.click(confirm);
}

// The definitions said "ready" and the PREVIEW then found the projects folder missing (it went
// away between the two reads). Fixing it in place must read the preview again, with the answers
// kept: the definitions alone do not change what the form shows.
for (const how of ["Create ~/BattleLab", "Choose a folder…"] as const)
  test(`a need only the preview found is gone after the in-place fix (${how}), answers kept`, async () => {
    window.sessionStorage.clear();
    vi.mocked(api.workflowDefinitions).mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
    let fixed = false;
    vi.mocked(api.previewWorkflow).mockImplementation(async (body) =>
      fixed
        ? READY(body)
        : ({
            definition: REPORT,
            answers: body.answers,
            ready: false,
            needs: [NEED_ROOT],
            engines: ENGINES,
            run_now: true,
          } as never),
    );
    vi.mocked(api.fsMkdir).mockResolvedValue({ path: "/home/u/BattleLab" });
    vi.mocked(api.setPrefs).mockImplementation(async () => {
      fixed = true;
      return {};
    });
    renderWizard();
    const step = await gotoWorkflowStep();
    await userEvent.click(await within(step).findByRole("button", { name: /keep a report up to date/i }));
    await userEvent.type(screen.getByLabelText(/what is the report about/i), "Heat pumps");
    const fix = await within(step).findByRole("button", { name: how }, { timeout: 3000 });
    expect(screen.queryByRole("button", { name: "Set up and run now" })).toBeNull();
    const before = vi.mocked(api.previewWorkflow).mock.calls.length;
    await userEvent.click(fix);
    if (how === "Choose a folder…") await userEvent.click(screen.getByRole("button", { name: "stub-pick" }));
    const confirm = await screen.findByRole("button", { name: "Set up and run now" }, { timeout: 3000 });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 3000 });
    expect(vi.mocked(api.previewWorkflow).mock.calls.length).toBeGreaterThan(before);
    expect(api.setPrefs).toHaveBeenCalledWith({
      project_roots: [how === "Create ~/BattleLab" ? "/home/u/BattleLab" : "/home/u/picked"],
    });
    // The answer typed before the fix is still there, and is what the new preview was asked for.
    expect(screen.getByLabelText(/what is the report about/i)).toHaveValue("Heat pumps");
    expect(vi.mocked(api.previewWorkflow).mock.calls.at(-1)?.[0].answers).toEqual({ topic: "Heat pumps" });
  });

test("the form's own Check again reads the preview again when something was fixed elsewhere", async () => {
  window.sessionStorage.clear();
  vi.mocked(api.workflowDefinitions).mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
  let fixed = false;
  vi.mocked(api.previewWorkflow).mockImplementation(async (body) =>
    fixed
      ? READY(body)
      : ({ definition: REPORT, answers: body.answers, ready: false, needs: [NEED_AGENT], engines: [], run_now: true } as never),
  );
  renderWizard();
  const step = await gotoWorkflowStep();
  await userEvent.click(await within(step).findByRole("button", { name: /keep a report up to date/i }));
  await userEvent.type(screen.getByLabelText(/what is the report about/i), "Heat pumps");
  const again = await screen.findByTestId("workflow-setup-recheck", undefined, { timeout: 3000 });
  fixed = true;
  await userEvent.click(again);
  expect(await screen.findByRole("button", { name: "Set up and run now" }, { timeout: 3000 })).toBeInTheDocument();
  expect(screen.getByLabelText(/what is the report about/i)).toHaveValue("Heat pumps");
});

test("an install whose answer was lost is the SAME install after Back, a detour to Agents and a second try", async () => {
  window.sessionStorage.clear();
  vi.mocked(api.workflowDefinitions).mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
  vi.mocked(api.previewWorkflow).mockImplementation(READY);
  vi.mocked(api.installWorkflow)
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValue({ id: "wf-1" } as never);
  renderWizard();
  let step = await gotoWorkflowStep();
  await fillAndConfirm(step);
  expect(await screen.findByTestId("workflow-setup-error")).toBeInTheDocument();
  expect(api.completeOnboarding).not.toHaveBeenCalled();
  // Leave the form every way the wizard offers: the cards, then a whole other step.
  await userEvent.click(screen.getByRole("button", { name: "Other workflows" }));
  await userEvent.click(within(step).getByRole("button", { name: /back/i }));
  await userEvent.click(screen.getByRole("button", { name: /i'll do this later/i }));
  step = await screen.findByTestId("setup-workflow-step");
  await fillAndConfirm(step);
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/workflows/wf-1"));
  const ids = vi.mocked(api.installWorkflow).mock.calls.map((c) => c[0].request_id);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  // It answered: the next setup of this workflow here is a new operation.
  expect(window.sessionStorage.length).toBe(0);
});

test("an install followed by a failed save of “setup is done” still opens the workflow, once", async () => {
  window.sessionStorage.clear();
  vi.mocked(api.workflowDefinitions).mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
  vi.mocked(api.previewWorkflow).mockImplementation(READY);
  vi.mocked(api.installWorkflow).mockResolvedValue({ id: "wf-1" } as never);
  vi.mocked(api.completeOnboarding).mockRejectedValueOnce(new Error("offline"));
  const onClose = renderWizard();
  await fillAndConfirm(await gotoWorkflowStep());
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/workflows/wf-1"));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(api.installWorkflow).toHaveBeenCalledTimes(1);
});

test("a failed read of the workflows says so, offers Retry and still lets setup finish", async () => {
  vi.mocked(api.workflowDefinitions)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ definitions: [REPORT], engines: ENGINES });
  renderWizard();
  const step = await gotoWorkflowStep();
  expect(await within(step).findByRole("alert")).toHaveTextContent("Couldn’t load the workflows");
  expect(within(step).getByRole("button", { name: "Finish without a workflow" })).toBeEnabled();
  await userEvent.click(within(step).getByRole("button", { name: /retry/i }));
  expect(await within(step).findByRole("button", { name: /keep a report up to date/i })).toBeInTheDocument();
});

test("allNeeds lists each missing thing once, in the order first seen", () => {
  expect(
    allNeeds([
      { ...REPORT, needs: [NEED_ROOT] },
      { ...REPORT, id: "b", needs: [NEED_AGENT, NEED_ROOT] },
    ]).map((n) => n.code),
  ).toEqual(["project_root", "api_agent"]);
  expect(allNeeds([REPORT])).toEqual([]);
});

// ---- More to set up (#2624) ---------------------------------------------------------------------

function renderMore(props: Partial<Parameters<typeof Onboarding>[0]> = {}, config = cfg()) {
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <ConfigCtx.Provider value={config}>
        <Onboarding mode="more" onClose={onClose} {...props} />
      </ConfigCtx.Provider>
    </MemoryRouter>,
  );
  return onClose;
}

test("More to set up links every step that left the wizard to its page, and closes on the way", async () => {
  const onClose = renderMore({}, cfg({ analytics: UNDECIDED }));
  const list = screen.getByTestId("more-setup");
  for (const m of MORE_SETUP.filter((x) => x.to)) {
    expect(within(list).getByRole("link", { name: new RegExp(m.title) })).toHaveAttribute("href", m.to!);
  }
  expect(within(list).getByRole("link", { name: /usage analytics/i })).toHaveTextContent(
    "Now: not set, so off.",
  );
  await userEvent.click(within(list).getByRole("link", { name: /create a project/i }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(api.completeOnboarding).not.toHaveBeenCalled();
});

test("More to set up opens the tour and can run setup again; analytics is not listed when the server has it off", async () => {
  const onTour = vi.fn();
  const onRerunSetup = vi.fn();
  renderMore({ onTour, onRerunSetup });
  expect(screen.queryByRole("link", { name: /usage analytics/i })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /take the tour/i }));
  expect(onTour).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("button", { name: "Run setup again" }));
  expect(onRerunSetup).toHaveBeenCalledTimes(1);
});

// ---- White-label setup (#2636): "Your brand" right after Secure ----------------------------------

const WL_BRAND = { ...STOCK_BRAND, edition: "whitelabel" };

function brandEditor(over: Partial<BrandEditor["document"]> = {}): BrandEditor {
  const file = { present: false, source: null, type: null, bytes: 0, beneath: false };
  return {
    document: {
      id: "",
      name: "BattleLab",
      short_name: "BattleLab",
      tagline: "Command & Code",
      links: { site: "https://battlelabos.com/", docs: "", support: "", source_url: "https://github.com/teriansilva/agent-sessions" },
      wording: { style: "battlelab" },
      hq: { generals: true, default_contact: "" },
      ...over,
    },
    files: { lockup_dark: file, lockup_light: file, mark: file, og: file },
    editable: true,
    managed: false,
    pack_id: "",
    layers: [],
    problem: "",
    limits: {
      name_max: 40, tagline_max: 80, svg_max_bytes: 262144, raster_max_bytes: 2097152,
      brand_max_bytes: 8388608, import_max_bytes: 8388608, import_max_entries: 64,
    },
  };
}

function renderWhiteLabel(onClose = vi.fn(), reload = vi.fn(async () => true)) {
  render(
    <MemoryRouter>
      <BrandCtx.Provider value={WL_BRAND}>
        <ConfigReloadCtx.Provider value={reload}>
          <ConfigRefreshCtx.Provider value={vi.fn()}>
            <ConfigCtx.Provider value={cfg()}>
              <Onboarding mode="wizard" onClose={onClose} />
            </ConfigCtx.Provider>
          </ConfigRefreshCtx.Provider>
        </ConfigReloadCtx.Provider>
      </BrandCtx.Provider>
    </MemoryRouter>,
  );
  return { onClose, reload };
}

function brandMocks(ed = brandEditor()) {
  vi.mocked(api.brandEditor).mockReset().mockResolvedValue(ed);
  vi.mocked(api.brandPreview).mockReset().mockResolvedValue({ problem: null, themes: { dark: null, light: null }, generated_icon: "" });
  vi.mocked(api.saveBrand).mockReset();
}

test("a white-label setup is five steps, Your brand right after Secure (#2636)", async () => {
  brandMocks();
  renderWhiteLabel();
  expect(railLabels()).toEqual(["Secure", "Your brand", "Agents", "AI", "First workflow"]);
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByRole("heading", { name: "Your brand" })).toBeInTheDocument();
  expect(await screen.findByLabelText("Product name")).toHaveValue("BattleLab");
  // Skip moves on without saving; Agents' Back returns to the brand step.
  await userEvent.click(screen.getByRole("button", { name: /^skip$/i }));
  expect(await screen.findByText("claude")).toBeInTheDocument();
  expect(api.saveBrand).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: /back/i }));
  expect(await screen.findByRole("heading", { name: "Your brand" })).toBeInTheDocument();
});

test("the stock setup never offers the brand step or reads the brand (#2636)", async () => {
  brandMocks();
  renderWizard();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByText("claude")).toBeInTheDocument();
  expect(api.brandEditor).not.toHaveBeenCalled();
});

test("any way out of a white-label setup acknowledges Make it yours in the same write (#2636)", async () => {
  brandMocks();
  const { onClose } = renderWhiteLabel();
  await userEvent.click(screen.getByRole("button", { name: /skip setup/i }));
  expect(api.completeOnboarding).toHaveBeenCalledWith(undefined, true);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("a refused brand save keeps the draft and stays; a fixed one saves and moves on (#2636)", async () => {
  brandMocks();
  const refusal = Object.assign(new ApiError("refused", 422), {
    record: { field: "links.source_url", message: "is required once the name is not BattleLab" },
  });
  const { reload } = renderWhiteLabel();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  const name = await screen.findByLabelText("Product name");
  await userEvent.clear(name);
  await userEvent.type(name, "Northwind Ops");
  // Renamed: the Source field appears, emptied (a renamed brand starts from a neutral base).
  const source = screen.getByRole("textbox", { name: /source code/i });
  expect(source).toHaveValue("");
  vi.mocked(api.saveBrand).mockRejectedValueOnce(refusal);
  await userEvent.click(screen.getByTestId("setup-brand-next"));
  expect(await screen.findByText(/Source code is required once the name is not BattleLab/)).toBeInTheDocument();
  expect(screen.getByLabelText("Product name")).toHaveValue("Northwind Ops");
  expect(screen.getByRole("heading", { name: "Your brand" })).toBeInTheDocument();
  expect(reload).not.toHaveBeenCalled();

  const saved = brandEditor({ name: "Northwind Ops", short_name: "", links: { site: "", docs: "", support: "", source_url: "https://e.test/src" } });
  vi.mocked(api.saveBrand).mockResolvedValueOnce({ brand: {}, editor: saved });
  await userEvent.type(source, "https://e.test/src");
  await userEvent.click(screen.getByTestId("setup-brand-next"));
  expect(await screen.findByText("claude")).toBeInTheDocument();
  const [doc, files, remove] = vi.mocked(api.saveBrand).mock.calls[1];
  expect(doc).toMatchObject({ name: "Northwind Ops", links: { source_url: "https://e.test/src" } });
  expect(files).toEqual({});
  expect(remove).toEqual([]);
  expect(reload).toHaveBeenCalledTimes(1);
});

// ---- A managed pack's brand step goes on (Hermes review 9864) ----

const managedBrand = (): BrandEditor => ({
  ...brandEditor({ name: "Northwind Ops", short_name: "Northwind", links: { site: "", docs: "", support: "", source_url: "https://e.test/src" } }),
  editable: false,
  managed: true,
  pack_id: "northwind-ops",
});

test("a managed pack: the brand step is read-only and Next goes on without a write (#2636)", async () => {
  brandMocks(managedBrand());
  renderWhiteLabel();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByTestId("brand-quick-managed")).toBeInTheDocument();
  await userEvent.click(screen.getByTestId("setup-brand-next"));
  expect(await screen.findByText("claude")).toBeInTheDocument();
  expect(api.saveBrand).not.toHaveBeenCalled();
});

test("the lock appearing during setup: the first Next shows the guidance, the next one goes on (#2636)", async () => {
  brandMocks();
  renderWhiteLabel();
  await userEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  await userEvent.type(await screen.findByLabelText("Short name"), "!");
  vi.mocked(api.saveBrand).mockRejectedValueOnce(new ApiError("managed", 409));
  vi.mocked(api.brandEditor).mockResolvedValueOnce(managedBrand());
  await userEvent.click(screen.getByTestId("setup-brand-next"));
  expect(await screen.findByTestId("brand-quick-managed")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Your brand" })).toBeInTheDocument();
  await userEvent.click(screen.getByTestId("setup-brand-next"));
  expect(await screen.findByText("claude")).toBeInTheDocument();
  expect(api.saveBrand).toHaveBeenCalledTimes(1);
});

// ---- the security step's docs line follows brand.links (#2551 W1) -----------------------------

function renderSecurity(brand: typeof STOCK_BRAND) {
  render(
    <MemoryRouter>
      <BrandCtx.Provider value={brand}>
        <ConfigRefreshCtx.Provider value={vi.fn()}>
          <ConfigCtx.Provider value={cfg()}>
            <Onboarding mode="wizard" onClose={vi.fn()} />
          </ConfigCtx.Provider>
        </ConfigRefreshCtx.Provider>
      </BrandCtx.Provider>
    </MemoryRouter>,
  );
}

const RENAMED = {
  ...STOCK_BRAND,
  name: "Northwind Ops",
  short_name: "Northwind",
  attribution: { based_on: true, upstream: "BattleLab" },
};

test.each([
  ["the stock deck", STOCK_BRAND, "https://docs.battlelabos.com/", "docs.battlelabos.com"],
  [
    "a brand with its own docs",
    { ...RENAMED, links: { ...STOCK_BRAND.links, docs: "https://help.northwind.example/" } },
    "https://help.northwind.example/",
    "help.northwind.example",
  ],
])("the security step links the docs of %s", (_n, brand, href, host) => {
  renderSecurity(brand);
  const line = screen.getByTestId("setup-docs");
  expect(within(line).getByRole("link", { name: host })).toHaveAttribute("href", href);
});

test("a brand without docs shows no docs line, never BattleLab's", () => {
  renderSecurity({
    ...RENAMED,
    links: { site: "", docs: "", support: "", source: "https://git.northwind.example/ops" },
  });
  expect(screen.getByRole("button", { name: /^continue$/i })).toBeInTheDocument();
  expect(screen.queryByTestId("setup-docs")).toBeNull();
  expect(document.body.innerHTML).not.toContain("battlelabos.com");
});
