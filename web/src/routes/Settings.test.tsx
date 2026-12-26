import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { BrandCtx, STOCK_BRAND, type BrandInfo } from "../app/brand";
import { ConfigCtx, ConfigRefreshCtx } from "../app/config";
import { OverviewPrefsProvider } from "../app/OverviewPrefsContext";
import { api } from "../lib/api";
import type { AgentUsageResponse, AppConfig, EngineInfo } from "../types/api";
import fixture from "../test/roster.fixture.json";
import type { ThemeChoice } from "../theme/themes";
import { ThemeCtx } from "../theme/themeStore";
import { AccentCtx } from "../theme/accentStore";
import { Settings } from "./Settings";
import { SETTINGS_SECTIONS, sectionInEdition } from "./settingsTabs";

vi.mock("../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return {
    ...actual,
    api: {
      voiceCapabilities: vi.fn().mockRejectedValue(new Error("Calls unavailable in this fixture")),
      voiceLocal: vi.fn().mockRejectedValue(new Error("Local calls unavailable in this fixture")),
      voiceSettings: vi.fn().mockRejectedValue(new Error("Calls unavailable in this fixture")),
      version: vi.fn(),
      setTheme: vi.fn(),
      setAccent: vi.fn(),
      engines: vi.fn(),
      engineDetail: vi.fn(),
      agentAccounts: vi.fn(),
      plugins: vi.fn().mockResolvedValue({ feed: { state: "missing", error: null }, catalog: [], plugins: [], operations: [], roster_generation: 1 }),
      agentUsage: vi.fn(),
      agentUsageRefresh: vi.fn(),
      setAgentBudgets: vi.fn(),
      system: vi.fn(),
      resources: vi.fn().mockRejectedValue(new Error("Resource readings unavailable in this fixture")),
      updateCheck: vi.fn(),
      updateApply: vi.fn(),
      // #1085: the Updates card reads the installer's progress record.
      updateProgress: vi.fn().mockResolvedValue({ state: "idle", steps: 7 }),
      // #1825: the HQ connectors page reads the catalog on mount.
      connectors: vi.fn().mockResolvedValue({ catalog: [], instances: [], disclosure: "" }),
      updateSettings: vi.fn(),
      setUpdateSettings: vi.fn(),
      config: vi.fn(),
      enroll2fa: vi.fn(),
      confirm2fa: vi.fn(),
      disable2fa: vi.fn(),
      regenerate2fa: vi.fn(),
      logout: vi.fn(),
      archiveOlder: vi.fn(),
      setPrefs: vi.fn(),
      folders: vi.fn(),
      scrollbackInfo: vi.fn(),
      clearScrollback: vi.fn(),
      // #993: the Maintenance page's Prune + Archive old missions cards.
      compactInfo: vi.fn(),
      compact: vi.fn(),
      pruneInfo: vi.fn(),
      prune: vi.fn(),
      archiveOldMissionsInfo: vi.fn(),
      archiveOldMissions: vi.fn(),
      sessions: vi.fn(),
      aiReviewModels: vi.fn(),
      memorySearchSettings: vi.fn().mockResolvedValue({ base_url: "", model: "", api_key_set: false, needs_reentry: false, configured: false }),
      memorySearchStatus: vi.fn().mockResolvedValue({ state: "keyword-only", notes: 0, purge_pending: false }),
      reviewExclude: vi.fn(),
      projectEntities: vi.fn(),
      createProject: vi.fn(),
      patchProject: vi.fn(),
      deleteProject: vi.fn(),
      archiveProject: vi.fn(),
      unarchiveProject: vi.fn(),
      // #465: the Folder discovery card opens the FolderPickerModal (api.fsDirs/fsMkdir).
      fsDirs: vi.fn(),
      fsMkdir: vi.fn(),
      // #441: the AI Review tab now also mounts the AI-activity panel + Pulse section.
      aiActivity: vi.fn().mockResolvedValue({ running: [], last: {} }),
      // #956: the Prompts page renders the catalog (a deep link lands there).
      prompts: vi.fn().mockResolvedValue({ prompts: [] }),
      // #956: the Endpoint & model page checks a draft through this route.
      testAiEndpoint: vi.fn(),
      // #1009: the Usage analytics page saves consent through this route.
      setAnalyticsConsent: vi.fn(),
      // #2551 W6: About lists the services this deck reaches.
      brandServices: vi.fn().mockRejectedValue(new Error("Services unavailable in this fixture")),
      // #2858: About → Edition reads the edition and whether the switch is locked.
      brandEdition: vi.fn().mockResolvedValue({
        edition: "battlelab",
        source: "default",
        locked: null,
        customised: false,
        renamed: false,
      }),
      setBrandEdition: vi.fn(),
    },
  };
});

/** Surfaces the live router location (path + hash) so tests can assert the /settings/:section
 *  URL contract, including where a `#prompt-<id>` deep link lands. */
function LocationProbe() {
  const location = useLocation();
  return (
    <div data-testid="location">
      {location.pathname}
      {location.search}
      {location.hash}
    </div>
  );
}

/** Mounts Settings under the real route shapes (#357): bare /settings and /settings/:tab —
 *  both render the component; the bare/unknown forms replace-redirect to the first tab. */
function renderSettings(
  theme: ThemeChoice = "dark",
  accent = "#ffb000",
  initialPath = "/settings",
  authMode: "single-user" | "none" = "single-user",
  configOver: Partial<AppConfig> = {},
  brand: BrandInfo = STOCK_BRAND,
) {
  const setTheme = vi.fn();
  const setAccent = vi.fn();
  const publishRef: { current: (c: AppConfig) => void } = { current: () => {} };
  render(
    <BrandCtx.Provider value={brand}>
      <MemoryRouter initialEntries={[initialPath]}>
        {/* #682: the Security tab is now config-driven (useConfig gates the login-off vs
            2FA/Account cards), so the harness must provide a resolved config — single-user here,
            matching the api.config mock — or the panel renders empty. */}
        <ConfigHost
          publishRef={publishRef}
          initial={
            {
              csrf: "t",
              new_session_engines: [],
              terminal_backend: "ws",
              auth_mode: authMode,
              two_factor_enabled: false,
              ...configOver,
            } as AppConfig
          }
        >
          <ThemeCtx.Provider
            value={{ theme: theme === "system" ? "dark" : theme, choice: theme, setTheme }}
          >
            <AccentCtx.Provider value={{ accent, setAccent }}>
              <OverviewPrefsProvider>
                <Routes>
                  <Route path="/settings" element={<Settings />} />
                  <Route path="/settings/:tab" element={<Settings />} />
                  <Route path="/settings/agents/:agent" element={<Settings />} />
                </Routes>
                <LocationProbe />
              </OverviewPrefsProvider>
            </AccentCtx.Provider>
          </ThemeCtx.Provider>
        </ConfigHost>
      </MemoryRouter>
    </BrandCtx.Provider>,
  );
  return {
    setTheme,
    setAccent,
    publishConfig: (c: AppConfig) => publishRef.current(c),
  };
}

/** Holds the config in state so a test can publish a newer one — what ConfigContext does when a
 *  refresh lands (#1009: a setup replay saving over a mounted Settings page). */
function ConfigHost({
  initial,
  publishRef,
  children,
}: {
  initial: AppConfig;
  publishRef: { current: (c: AppConfig) => void };
  children: React.ReactNode;
}) {
  const [config, setConfig] = useState(initial);
  useEffect(() => {
    publishRef.current = setConfig;
  }, [publishRef]);
  return <ConfigCtx.Provider value={config}>{children}</ConfigCtx.Provider>;
}

/** The About tab is the only one that shows the version — on other tabs, flush the pending
 *  mount-time fetches (version, config, …) inside act() so their state updates don't land
 *  after the test ends. */
const flushFetches = () =>
  act(async () => {
    await Promise.resolve();
  });

/** The agent page's detail, built from the roster fixture: enough for its usage meter (#1408 moved
 *  per-agent limits there from the roster). */
function detailFor(id: string) {
  const e = (fixture.engines as EngineInfo[]).find((x) => x.id === id)!;
  return {
    id, label: e.label, publisher: "battlelab", version: "1", contract: 1, source: "in-tree",
    kind: e.kind, runtime: e.runtime, status: "active",
    binary: { name: id, env_var: null, search_paths: [] },
    provenance: { state: "absent", via: null, path: null, note: null },
    store: null, launch: null, transcript: { kind: null, strict: false },
    usage: { source: e.usage.source, kind: null }, capabilities: e.capabilities,
    models: [], maintenance: [], model_select: e.model_select,
  };
}

/** Agents › Defaults: the global alert threshold + notify (#1408). */
async function openDefaults() {
  renderSettings("dark", "#ffb000", "/settings/agents/defaults");
  await screen.findByRole("spinbutton", { name: /alert threshold/i });
}

/** One agent's own page: its usage meter and per-agent limits (#1408). */
async function openAgent(id: string) {
  renderSettings("dark", "#ffb000", `/settings/agents/${id}`);
  // A plan agent draws one meter per quota window (#2331); any other agent its one usage meter.
  await screen.findAllByRole("meter", { name: new RegExp(`${id} usage| used$`, "i") });
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  vi.mocked(api.compactInfo).mockResolvedValue({
    compact: {
      available: false, db_bytes: null, wal_bytes: null, reclaimable_bytes: null,
      holders: null, disk: null,
      blockers: [{ code: "missing", detail: "No OpenCode database exists on this host." }],
    },
    job: null, runner: null,
  });
  vi.mocked(api.version).mockResolvedValue({ version: "1.2.3" });
  vi.mocked(api.engineDetail).mockImplementation(async (id: string) => detailFor(id) as never);
  vi.mocked(api.agentAccounts).mockResolvedValue({ agents: [] });
  vi.mocked(api.config).mockResolvedValue({
    csrf: "t",
    new_session_engines: [],
    terminal_backend: "ws",
    auth_mode: "single-user",
    two_factor_enabled: false,
  });
  // The manifest-generated roster, with claude at a real path and codex not installed.
  vi.mocked(api.engines).mockResolvedValue({
    engines: (fixture.engines as EngineInfo[]).map((e) =>
      e.id === "claude"
        ? { ...e, bin: "/usr/local/bin/claude" }
        : e.id === "codex"
          ? { ...e, present: false, bin: null }
          : e,
    ),
    problems: [],
  });
  vi.mocked(api.agentUsage).mockResolvedValue({
    budgets: { threshold_pct: 90, notify: true, engines: {} },
    agents: [
      {
        engine: "claude",
        source: "plan",
        at: Date.now() / 1000,
        checked_at: Date.now() / 1000,
        stale: false,
        limit_tokens: 0,
        manual_used: 0,
        used_pct: 93,
        plan: "max",
        windows: [
          { label: "session", used_pct: 4, resets_at: null },
          { label: "week (all models)", used_pct: 93, resets_at: null },
        ],
      },
      {
        engine: "codex",
        source: "none",
        at: 0,
        checked_at: null,
        stale: false,
        limit_tokens: 0,
        manual_used: 0,
        used_pct: null,
      },
    ],
  });
  vi.mocked(api.system).mockResolvedValue({
    os: "Linux 6.8.0",
    platform: "Linux-6.8.0-x86_64",
    arch: "x86_64",
    python: "3.12.1",
    version: "9.9.9",
    hostname: "host",
    cpus: 8,
    load: { "1": 0.5, "5": 0.4, "15": 0.3 },
    mem_total: 16 * 1024 ** 3,
    mem_available: 8 * 1024 ** 3,
    disk_total: 500 * 1024 ** 3,
    disk_free: 200 * 1024 ** 3,
    uptime_seconds: 90000,
  });
  // Updates card (#538): persisted settings load on mount (cheap GET, no remote hit).
  // #1994: an install that never chose is ON.
  vi.mocked(api.updateSettings).mockResolvedValue({
    auto_update: true,
    channel: "stable",
    last_auto: null,
  });
  vi.mocked(api.setUpdateSettings).mockImplementation((body) =>
    Promise.resolve({
      auto_update: body.auto_update ?? true,
      channel: body.channel ?? "stable",
      last_auto: null,
    }),
  );
  vi.mocked(api.logout).mockResolvedValue(undefined);
  vi.mocked(api.archiveOlder).mockResolvedValue({ archived: 0, skipped: 0 });
  vi.mocked(api.setPrefs).mockResolvedValue({});
  vi.mocked(api.folders).mockResolvedValue({ folders: [] });
  vi.mocked(api.scrollbackInfo).mockResolvedValue({ bytes: 0, files: 0 });
  vi.mocked(api.clearScrollback).mockResolvedValue({
    scope: "all",
    removed: 0,
    bytes_freed: 0,
  });
  // Maintenance (#993): nothing to prune and no eligible missions by default.
  vi.mocked(api.pruneInfo).mockResolvedValue({
    categories: {
      stale_sockets: { items: 0, bytes: 0 },
      archived_scrollback: { items: 0, bytes: 0 },
    },
    runner: null,
  });
  vi.mocked(api.archiveOldMissionsInfo).mockResolvedValue({
    eligible: 0,
    sessions: 0,
    live_sessions: 0,
    unresolved: [],
    runner: null,
  });
  // AI Review tab (#356): no sessions excluded, model listing unsupported by default.
  vi.mocked(api.sessions).mockResolvedValue({
    sessions: [],
    next_offset: null,
    total: 0,
    facets: { projects: [], engines: [] },
  });
  vi.mocked(api.aiReviewModels).mockResolvedValue({ models: [] });
  vi.mocked(api.reviewExclude).mockResolvedValue({
    id: "x",
    review_excluded: false,
  });
  // Projects manager (#361 Phase 3): no entities by default.
  vi.mocked(api.projectEntities).mockResolvedValue({ projects: [] });
  // Folder picker (#465 / #448): a simple home listing so the discovery picker can open + select.
  vi.mocked(api.fsDirs).mockResolvedValue({
    path: "/home/u",
    home: "/home/u",
    dirs: [{ name: "code", path: "/home/u/code" }],
  });
  vi.mocked(api.fsMkdir).mockResolvedValue({ path: "/home/u/new" });
});

// ---- Settings navigation: sections, routing + deep links (#956) ----

/** What the stock edition's nav lists: everything but the white-label-only pages (#2551 W2). */
const STOCK_SECTIONS = SETTINGS_SECTIONS.filter((s) => sectionInEdition(s.id, "battlelab"));

test("bare /settings redirects to Appearance → Interface on desktop (canonical /settings/:section)", async () => {
  renderSettings("dark", "#ffb000", "/settings");
  expect(screen.getByTestId("location")).toHaveTextContent(
    "/settings/appearance",
  );
  expect(screen.getByRole("link", { name: "Interface" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await flushFetches();
});

test("an unknown section falls back to the first section (no 404)", async () => {
  renderSettings("dark", "#ffb000", "/settings/launch-codes");
  expect(screen.getByTestId("location")).toHaveTextContent(
    "/settings/appearance",
  );
  expect(
    screen.getByRole("heading", { name: "Interface" }),
  ).toBeInTheDocument();
  await flushFetches();
});

test("the sidebar lists every section, grouped, in registry order — one current page", async () => {
  renderSettings("dark", "#ffb000", "/settings/session-defaults");
  const nav = screen.getByRole("navigation", { name: "Settings" });
  const links = within(nav).getAllByRole("link");
  expect(links.map((l) => sectionLabel(l))).toEqual(
    STOCK_SECTIONS.map((s) => s.label),
  );
  for (const group of ["General", "Appearance", "AI", "System", "About"]) {
    expect(within(nav).getByRole("list", { name: group })).toBeInTheDocument();
  }
  expect(
    links
      .filter((l) => l.getAttribute("aria-current") === "page")
      .map((l) => sectionLabel(l)),
  ).toEqual(["Session defaults"]);
  await flushFetches();
});

test("clicking a section navigates to its URL and swaps the page", async () => {
  renderSettings();
  await userEvent.click(screen.getByRole("link", { name: "Maintenance" }));
  expect(screen.getByTestId("location")).toHaveTextContent(
    "/settings/maintenance",
  );
  expect(screen.getByRole("link", { name: "Maintenance" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(
    await screen.findByRole("heading", { name: "Archive old sessions" }),
  ).toBeInTheDocument();
  // The previous page's content is gone.
  expect(
    screen.queryByRole("heading", { name: "Interface" }),
  ).not.toBeInTheDocument();
});

test.each([
  ["/settings/ai-review", "/settings/ai-endpoint"],
  [
    "/settings/ai-review#prompt-chat_instruct",
    "/settings/ai-prompts#prompt-chat_instruct",
  ],
])("the pre-#956 AI tab link %s lands on %s", async (from, to) => {
  renderSettings("dark", "#ffb000", from);
  await waitFor(() =>
    expect(screen.getByTestId("location")).toHaveTextContent(to),
  );
  await flushFetches();
});

// Settings → Projects moved to HQ → Projects (#2143): old links and bookmarks land on the new page,
// and the two discovery cards' anchors on its Folders & discovery tab.
test.each([
  ["/settings/projects", "/projects"],
  ["/settings/projects#discovery-h", "/projects?tab=folders"],
  ["/settings/projects#overview-h", "/projects?tab=folders"],
])("the moved Projects page %s lands on %s", async (from, to) => {
  renderSettings("dark", "#ffb000", from);
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(to));
  await flushFetches();
});

test.each(["constructor", "__proto__", "toString"])("an unknown section %s is not mistaken for an HQ alias", async (section) => {
  renderSettings("dark", "#ffb000", `/settings/${section}`);
  await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/settings/appearance"));
  await flushFetches();
});

test("the page names its group and section in a crumb, not a second heading", async () => {
  renderSettings("dark", "#ffb000", "/settings/ai-mission-control");
  expect(screen.getByText(/Settings \/\/ AI \/\//)).toHaveTextContent(
    "HQ",
  );
  await flushFetches();
});

// Every existing settings control still has a home (#357 zero-behavioural-change guarantee, kept
// through the #956 split): each section renders its cards.
test.each([
  ["appearance", ["Interface", "Mode", "Accent"]],
  ["terminal-appearance", ["Terminal sessions", "Colour scheme", "Terminal font", "Terminal text size"]],
  ["api-appearance", ["API sessions", "Palette", "Background", "Text font", "Code font", "Text size"]],
  ["session-defaults", ["Session defaults"]],
  ["ai-endpoint", ["Connection", "Model"]],
  ["ai-session-review", ["Session review"]],
  ["ai-auto-sort", ["Auto-sort projects"]],
  ["ai-hq", ["Question routing", "Memory search", "Session assistance", "Mission orchestration", "Session reports", "Recent window", "Forge for mission checks", "HQ connectors"]],
  ["ai-hq-connectors", ["HQ connectors"]],
  ["ai-prompts", ["Prompts"]],
  ["ai-activity", ["AI activity"]],
  ["agents", ["Agents"]],
  ["agents-defaults", ["Defaults"]],
  ["security", ["Two-factor authentication", "Account"]],
  ["updates", ["Updates"]],
  ["analytics", ["Usage analytics"]],
  ["system", ["Host"]],
  [
    "maintenance",
    ["Archive old sessions", "Archive old missions", "Scrollback cache", "Prune"],
  ],
  ["about", ["Support", "About", "Edition"]],
])("section %s renders its cards: %s", async (section, headings) => {
  renderSettings("dark", "#ffb000", `/settings/${section}`);
  for (const h of headings) {
    // Sharing, Peers and HQ load their module on first open: a loaded runner needs more than
    // findBy's default second for the first import.
    expect(await screen.findByRole("heading", { name: h }, { timeout: 10_000 })).toBeInTheDocument();
  }
  await flushFetches();
});

test("the registry and the pages agree: every section id renders something", () => {
  // A registry entry with no body in Settings.tsx would be a nav link to a blank page.
  // Resources has its own submenu, separate from Host (#1386). HQ calls joined the AI group (#1397),
  // then HQ connectors (#1825), then HQ itself — whether sessions can report to it (#1882).
  // Profile (#1931): the operator's avatar. Artifacts under System (#1932). Peers (#2052).
  // Session clusters under AI (#1997). Projects moved to HQ → Projects (#2143). Brand (#2551 W2),
  // which only the white-label edition's nav offers.
  expect(SETTINGS_SECTIONS).toHaveLength(25);
  expect(SETTINGS_SECTIONS.filter((s) => !sectionInEdition(s.id, "battlelab")).map((s) => s.id)).toEqual(["brand"]);
});

// ---- Usage analytics (#1009) ----------------------------------------------------------------

const UNDECIDED = { enabled: false, decided: false, available: true };
const ANALYTICS_ON = { enabled: true, decided: true, available: true };

function analyticsBox() {
  return screen.getByRole("checkbox", { name: "Share usage analytics" });
}

test("usage analytics: an undecided install shows off, and ticking saves true", async () => {
  vi.mocked(api.setAnalyticsConsent).mockResolvedValue({
    analytics: ANALYTICS_ON,
  });
  renderSettings("dark", "#ffb000", "/settings/analytics", "single-user", {
    analytics: UNDECIDED,
  });
  expect(analyticsBox()).not.toBeChecked();
  await userEvent.click(analyticsBox());
  expect(api.setAnalyticsConsent).toHaveBeenCalledWith(true);
  await waitFor(() => expect(analyticsBox()).toBeChecked());
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await flushFetches();
});

test("usage analytics: a failed save shows the server's state, not the click", async () => {
  vi.mocked(api.setAnalyticsConsent).mockRejectedValue(new Error("offline"));
  vi.mocked(api.config).mockResolvedValue({
    csrf: "t",
    new_session_engines: [],
    terminal_backend: "ws",
    analytics: ANALYTICS_ON,
  });
  renderSettings("dark", "#ffb000", "/settings/analytics", "single-user", {
    analytics: ANALYTICS_ON,
  });
  await userEvent.click(analyticsBox()); // untick
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "your previous setting (on) is still in effect",
  );
  expect(analyticsBox()).toBeChecked();
  await flushFetches();
});

test("usage analytics: a save whose response was lost but which landed is a success", async () => {
  vi.mocked(api.setAnalyticsConsent).mockRejectedValue(new Error("timeout"));
  vi.mocked(api.config).mockResolvedValue({
    csrf: "t",
    new_session_engines: [],
    terminal_backend: "ws",
    analytics: { enabled: false, decided: true, available: true },
  });
  renderSettings("dark", "#ffb000", "/settings/analytics", "single-user", {
    analytics: ANALYTICS_ON,
  });
  await userEvent.click(analyticsBox());
  await waitFor(() => expect(analyticsBox()).not.toBeChecked());
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await flushFetches();
});

test("usage analytics: a newer config replaces what the last save showed (setup replayed over the page)", async () => {
  vi.mocked(api.setAnalyticsConsent).mockResolvedValue({
    analytics: { enabled: false, decided: true, available: true },
  });
  const { publishConfig } = renderSettings(
    "dark",
    "#ffb000",
    "/settings/analytics",
    "single-user",
    { analytics: ANALYTICS_ON },
  );
  await userEvent.click(analyticsBox()); // off, here
  await waitFor(() => expect(analyticsBox()).not.toBeChecked());
  // …then the wizard, replayed from Help over this mounted page, turns it back on and refreshes.
  act(() =>
    publishConfig({
      csrf: "t",
      new_session_engines: [],
      terminal_backend: "ws",
      auth_mode: "single-user",
      analytics: ANALYTICS_ON,
    } as AppConfig),
  );
  await waitFor(() => expect(analyticsBox()).toBeChecked());
  await flushFetches();
});

test("usage analytics: a stale config landing during the save does not roll the result back", async () => {
  let resolveSave: (v: { analytics: typeof ANALYTICS_ON }) => void = () => {};
  vi.mocked(api.setAnalyticsConsent).mockReturnValue(
    new Promise((res) => {
      resolveSave = res;
    }),
  );
  const { publishConfig } = renderSettings(
    "dark",
    "#ffb000",
    "/settings/analytics",
    "single-user",
    { analytics: ANALYTICS_ON },
  );
  await userEvent.click(analyticsBox()); // off — pending
  expect(analyticsBox()).toBeDisabled();
  // A read issued before the save resolves meanwhile, still carrying "on".
  act(() =>
    publishConfig({
      csrf: "t",
      new_session_engines: [],
      terminal_backend: "ws",
      auth_mode: "single-user",
      analytics: ANALYTICS_ON,
    } as AppConfig),
  );
  await act(async () => {
    resolveSave({ analytics: { enabled: false, decided: true, available: true } });
  });
  await waitFor(() => expect(analyticsBox()).not.toBeChecked());
  await flushFetches();
});

test("usage analytics: the server's kill switch disables the toggle and says why", async () => {
  renderSettings("dark", "#ffb000", "/settings/analytics", "single-user", {
    analytics: { enabled: true, decided: true, available: false },
  });
  expect(analyticsBox()).toBeDisabled();
  expect(analyticsBox()).not.toBeChecked();
  expect(
    screen.getByText(/Turned off for this server by AGENT_SESSIONS_ANALYTICS=0/),
  ).toBeInTheDocument();
  await flushFetches();
});

test("usage analytics: a brand's own collector is named instead of BattleLab's (#2551 W6)", async () => {
  renderSettings("dark", "#ffb000", "/settings/analytics", "single-user", {
    analytics: { ...UNDECIDED, collector_host: "stats.northwind.example", off: null },
  });
  expect(analyticsBox()).toBeEnabled();
  expect(screen.getByText("stats.northwind.example")).toBeInTheDocument();
  expect(screen.queryByText(/BattleLab team/)).not.toBeInTheDocument();
  await flushFetches();
});

test("usage analytics: no collector is named before the server says which (#2551 W6)", async () => {
  renderSettings("dark", "#ffb000", "/settings/analytics", "single-user", {});
  expect(analyticsBox()).toBeDisabled();
  expect(screen.queryByText(/BattleLab team/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Umami server at/)).not.toBeInTheDocument();
  await flushFetches();
});

test("usage analytics: a brand without a collector says so, not the server switch (#2551 W6)", async () => {
  renderSettings("dark", "#ffb000", "/settings/analytics", "single-user", {
    analytics: { enabled: false, decided: false, available: false, off: "no_collector" },
  });
  expect(analyticsBox()).toBeDisabled();
  expect(screen.getByText(/has no usage analytics collector/)).toBeInTheDocument();
  expect(screen.queryByText(/AGENT_SESSIONS_ANALYTICS=0/)).not.toBeInTheDocument();
  expect(screen.queryByText(/BattleLab team/)).not.toBeInTheDocument();
  await flushFetches();
});

test("the Endpoint & model page renders the endpoint fields", async () => {
  renderSettings("dark", "#ffb000", "/settings/ai-endpoint");
  expect(
    await screen.findByRole("heading", { name: /Connection/ }),
  ).toBeInTheDocument();
  expect(screen.getByLabelText(/API key/i)).toBeInTheDocument();
  // Session review is its own page now.
  expect(
    screen.queryByRole("heading", { name: "Session review" }),
  ).not.toBeInTheDocument();
  await flushFetches();
});

/** A nav row's section label. The Endpoint & model row also carries its status LED (and, on a
 *  phone, the active model), so the label is read from its own marked span (#956). */
function sectionLabel(link: HTMLElement): string | null | undefined {
  return link.querySelector("[data-section-label]")?.textContent;
}

/** A phone viewport for `useIsMobile` (jsdom has no matchMedia of its own). */
function asPhone(): () => void {
  const original = window.matchMedia;
  window.matchMedia = vi.fn().mockReturnValue({
    matches: true,
    media: "(max-width: 800px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

test("phone: bare /settings is the grouped index, and a section opens full-width with a back link (#956)", async () => {
  const restore = asPhone();
  try {
    renderSettings("dark", "#ffb000", "/settings");
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/settings$/);
    const nav = screen.getByRole("navigation", { name: "Settings" });
    expect(within(nav).getAllByRole("link").map((l) => sectionLabel(l))).toEqual(
      STOCK_SECTIONS.map((s) => s.label),
    );
    expect(
      screen.getByRole("link", { name: "Back to sessions" }),
    ).toBeInTheDocument();

    await userEvent.click(within(nav).getByRole("link", { name: "Updates" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/settings/updates",
    );
    expect(
      await screen.findByRole("heading", { name: "Updates" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Back to settings" }),
    ).toHaveAttribute("href", "/settings");
    // No sidebar on a phone: the index is the navigation.
    expect(
      screen.queryByRole("navigation", { name: "Settings" }),
    ).not.toBeInTheDocument();
  } finally {
    restore();
  }
});

test("phone: an unknown section lands on the index, not the first section", async () => {
  const restore = asPhone();
  try {
    renderSettings("dark", "#ffb000", "/settings/launch-codes");
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/settings$/),
    );
    expect(
      screen.getByRole("navigation", { name: "Settings" }),
    ).toBeInTheDocument();
  } finally {
    restore();
  }
});

// ---- Appearance tab ----

/** The Mode radio group. Motion (#1531) offers "Match device" too, so the mode cards are found
 *  inside their own group. */
const modeGroup = () => within(screen.getByRole("radiogroup", { name: "Mode" }));

test("renders the mode radios, Match device included (#1494)", async () => {
  renderSettings();
  expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument();
  for (const label of ["Dark", "Light", "Match device"]) {
    expect(
      modeGroup().getByRole("radio", { name: new RegExp(label) }),
    ).toBeInTheDocument();
  }
  await flushFetches();
});

test("the active theme is marked aria-checked", async () => {
  renderSettings("light");
  expect(modeGroup().getByRole("radio", { name: /Light/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  expect(modeGroup().getByRole("radio", { name: /Dark/ })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await flushFetches();
});

test("picking a theme calls setTheme with its id", async () => {
  const { setTheme } = renderSettings("light");
  await userEvent.click(modeGroup().getByRole("radio", { name: /Dark/ }));
  expect(setTheme).toHaveBeenCalledWith("dark");
  await userEvent.click(modeGroup().getByRole("radio", { name: /Match device/ }));
  expect(setTheme).toHaveBeenCalledWith("system");
  await flushFetches();
});

test("Match device is the checked card when the CHOICE is system, whatever mode it resolved to (#1494)", async () => {
  renderSettings("system");
  expect(modeGroup().getByRole("radio", { name: /Match device/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  expect(modeGroup().getByRole("radio", { name: /Dark/ })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await flushFetches();
});

test("the picker offers 16 accents and names the active one; a custom hex reads Custom (#1494)", async () => {
  renderSettings("dark", "#ffb000");
  const group = screen.getByRole("radiogroup", { name: "Accent" });
  expect(within(group).getAllByRole("radio")).toHaveLength(16);
  expect(screen.getByTestId("accent-name")).toHaveTextContent("Amber · default");
  expect(screen.getByRole("button", { name: "Reset" })).toBeDisabled();
  await flushFetches();
});

test("a custom accent is named Custom and Reset returns to the default (#1494)", async () => {
  const { setAccent } = renderSettings("dark", "#123456");
  expect(screen.getByTestId("accent-name")).toHaveTextContent("Custom");
  await userEvent.click(screen.getByRole("button", { name: "Reset" }));
  expect(setAccent).toHaveBeenCalledWith("#ffb000");
  await flushFetches();
});

test("picking an accent preset calls setAccent with its hex (#211 Phase 2)", async () => {
  const { setAccent } = renderSettings("dark");
  await userEvent.click(screen.getByRole("radio", { name: "Signal Red" }));
  expect(setAccent).toHaveBeenCalledWith("#c02020");
  await flushFetches();
});

test("the active accent preset is marked aria-checked", async () => {
  renderSettings("dark", "#c02020");
  expect(screen.getByRole("radio", { name: "Signal Red" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  expect(screen.getByRole("radio", { name: "Amber" })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await flushFetches();
});

test("committing a custom hex (Enter) calls setAccent normalized", async () => {
  const { setAccent } = renderSettings("dark");
  const field = screen.getByLabelText("Accent hex value");
  await userEvent.clear(field);
  await userEvent.type(field, "#3FBF6F{Enter}");
  expect(setAccent).toHaveBeenCalledWith("#3fbf6f");
  await flushFetches();
});

test("an invalid custom hex is rejected (no setAccent) and the field resets", async () => {
  const { setAccent } = renderSettings("dark", "#ffb000");
  const field = screen.getByLabelText("Accent hex value");
  await userEvent.clear(field);
  await userEvent.type(field, "zzz{Enter}");
  expect(setAccent).not.toHaveBeenCalled();
  expect(field).toHaveValue("#ffb000"); // reset to the active accent
  await flushFetches();
});

// ---- System tab ----

test("the roster is one row per CLI: its status, its modes, and a link to its page (#1408)", async () => {
  // API clients ready here, so a row's status is its console agent's; a not-ready API mode would
  // (rightly) make the whole row read Unavailable — the presenter's tests pin that.
  vi.mocked(api.engines).mockResolvedValue({
    engines: (fixture.engines as EngineInfo[]).map((e) =>
      e.runtime === "api" ? { ...e, present: true } : e.id === "codex" ? { ...e, present: false, bin: null } : e,
    ),
    problems: [],
  });
  renderSettings("dark", "#ffb000", "/settings/agents");
  expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
  const list = await screen.findByRole("list", { name: "All agents" });
  const row = (id: string) => list.querySelector(`[data-engine="${id}"]`) as HTMLElement;
  await waitFor(() => expect(row("claude")).not.toBeNull());
  expect(within(row("claude")).getByText("Ready")).toBeInTheDocument();
  // An absent console agent says so in a word, never a blank.
  expect(within(row("codex")).getByText("Not installed")).toBeInTheDocument();
  // Each API client is a MODE of its source's row (grouped on api.source), not a row of its own.
  const apiClients = (fixture.engines as EngineInfo[]).filter((e) => e.runtime === "api" && e.api?.source === "claude");
  for (const c of apiClients) {
    expect(list.querySelector(`[data-engine="${c.id}"]`)).toBeNull();
    expect(within(row("claude")).getByRole("link", { name: new RegExp(`^${c.label}: API`) })).toHaveAttribute(
      "href",
      `/settings/agents/${c.id}`,
    );
  }
  expect(within(row("claude")).getByRole("link", { name: /details for claude code/i })).toHaveAttribute(
    "href",
    "/settings/agents/claude",
  );
  // Capabilities, binary paths and budgets moved off the roster (#1408): the agent page has them.
  expect(within(list).queryByRole("list", { name: /capabilities/ })).toBeNull();
});

test("shows what an agent has spent: a glance on its row, the whole caption on its page (#839, #1408)", async () => {
  renderSettings("dark", "#ffb000", "/settings/agents");
  const list = await screen.findByRole("list", { name: "All agents" });
  await waitFor(() => expect(within(list).getByText(/93%/)).toBeInTheDocument());
  cleanup();
  await openAgent("claude");
  // Every window of the agent's quota, each with its own meter (#2331) — and the one nearest its
  // limit marked as the one that runs out first, whatever order the agent listed them in.
  const week = screen.getByRole("meter", { name: "week (all models) used" });
  expect(week).toHaveAttribute("aria-valuenow", "93");
  expect(week.closest("[data-window]")).toHaveAttribute("data-first", "true");
  expect(screen.getAllByRole("meter", { name: / used$/ }).length).toBeGreaterThan(1);
  // The SOURCE is said beside the figures: a plan percentage and a counter the operator typed
  // are different claims, and a panel that renders them identically is lying by omission.
  expect(screen.getByText(/Plan usage is reported by the agent itself/)).toBeInTheDocument();
});

test("an agent that reports nothing shows no percentage, not a zero (#839)", async () => {
  await openAgent("codex");
  // codex reports nothing and has no limit set: an em dash, never "0%" — which would read
  // as "this agent has used nothing".
  const meter = screen.getByRole("meter", { name: /codex usage/i });
  expect(meter).not.toHaveAttribute("aria-valuenow");
  expect(within(meter.parentElement!).getByText("—")).toBeInTheDocument();
  expect(screen.getByText(/reports no usage/)).toBeInTheDocument();
});

test("a plan agent is offered no limit box to set (#839)", async () => {
  // claude reports a real quota against a real plan; a "limit" input there would invite the
  // operator to configure a number the agent already knows better.
  await openAgent("claude");
  expect(screen.queryByRole("spinbutton", { name: /claude token limit/i })).not.toBeInTheDocument();
  cleanup();
  // codex has no engine-reported figure, so its counter IS the operator's to set.
  await openAgent("codex");
  expect(screen.getByRole("spinbutton", { name: /codex token limit/i })).toBeInTheDocument();
});

test("saving a limit sends only that agent's field (#839)", async () => {
  vi.mocked(api.setAgentBudgets).mockResolvedValue({
    budgets: {
      threshold_pct: 90,
      notify: true,
      engines: { codex: { limit_tokens: 5000 } },
    },
    agents: [],
  });
  await openAgent("codex");
  const input = screen.getByRole("spinbutton", { name: /codex token limit/i });
  fireEvent.change(input, { target: { value: "5000" } });
  fireEvent.blur(input);
  await waitFor(() => expect(api.setAgentBudgets).toHaveBeenCalled());
  // Per-engine, per-field: a panel saving one agent's limit must not carry another's.
  expect(vi.mocked(api.setAgentBudgets).mock.calls[0][0]).toEqual({
    engines: { codex: { limit_tokens: 5000 } },
  });
});

test("saves are serialized, so the last response is the newest state (#839)", async () => {
  // Every save returns the WHOLE snapshot, so two in flight are last-response-wins. A client
  // sequence counter cannot fix that: partial PATCHes merge under the server's lock, so the
  // request that STARTED first can SETTLE last and carry the newest authoritative document —
  // discarding it as "superseded" would throw away the only correct snapshot.
  //
  // Serializing removes the question. This asserts the mechanism: the second PATCH is not even
  // issued until the first has settled.
  const deferred: ((v: AgentUsageResponse) => void)[] = [];
  vi.mocked(api.setAgentBudgets).mockImplementation(
    () => new Promise<AgentUsageResponse>((res) => deferred.push(res)),
  );
  await openDefaults();

  const snapshot = (notifyValue: boolean): AgentUsageResponse => ({
    budgets: { threshold_pct: 90, notify: notifyValue, engines: {} },
    agents: [],
  });

  fireEvent.click(screen.getByRole("checkbox", { name: /notify me/i })); // save #1
  const threshold = screen.getByRole("spinbutton", { name: /alert threshold/i });
  fireEvent.change(threshold, { target: { value: "70" } });
  fireEvent.blur(threshold); // save #2
  await waitFor(() => expect(deferred.length).toBe(1));
  // Still one: the second is queued behind it, not racing it.
  expect(deferred.length).toBe(1);

  await act(async () => {
    deferred[0](snapshot(true));
  });
  await waitFor(() => expect(deferred.length).toBe(2));
  await act(async () => {
    deferred[1](snapshot(false));
  });

  // The last response settled last, so the panel shows it.
  const box = screen.getByRole("checkbox", {
    name: /notify me/i,
  }) as HTMLInputElement;
  expect(box.checked).toBe(false);
});

test("two quick notify toggles send off then on, not off twice (#839)", async () => {
  // The checkbox was controlled purely by the server snapshot, so while the first PATCH was in
  // flight it still rendered the OLD value — and the second click computed `!old` again,
  // enqueuing the same write twice. The operator's second toggle was silently lost.
  const deferred: ((v: AgentUsageResponse) => void)[] = [];
  vi.mocked(api.setAgentBudgets).mockImplementation(
    () => new Promise<AgentUsageResponse>((res) => deferred.push(res)),
  );
  await openDefaults();

  const box = screen.getByRole("checkbox", {
    name: /notify me/i,
  }) as HTMLInputElement;
  expect(box.checked).toBe(true);

  fireEvent.click(box); // → off
  await waitFor(() => expect(deferred.length).toBe(1));
  expect(box.checked).toBe(false); // the pending intent shows immediately

  fireEvent.click(box); // → back on, while the first is still in flight
  expect(box.checked).toBe(true);

  await act(async () => {
    deferred[0]({
      budgets: { threshold_pct: 90, notify: false, engines: {} },
      agents: [],
    });
  });
  await waitFor(() => expect(deferred.length).toBe(2));

  expect(vi.mocked(api.setAgentBudgets).mock.calls[0][0]).toEqual({
    notify: false,
  });
  expect(vi.mocked(api.setAgentBudgets).mock.calls[1][0]).toEqual({
    notify: true,
  });
});

test.each([
  ["alert threshold", (v: string) => ({ threshold_pct: Number(v) })],
] as const)(
  "a change-away-then-back on %s still reaches the server (#839)",
  async (label, expected) => {
    // Threshold is 90. Type 80, blur (PATCH queued). Type 90, blur again — compared against the
    // rendered snapshot (still 90) that second blur looks like a no-op, so nothing compensates
    // and the queued 80 commits. The comparison has to be against the latest INTENT.
    const deferred: ((v: AgentUsageResponse) => void)[] = [];
    vi.mocked(api.setAgentBudgets).mockImplementation(
      () => new Promise<AgentUsageResponse>((res) => deferred.push(res)),
    );
    await (/codex/i.test(label) ? openAgent("codex") : openDefaults());

    const input = screen.getByRole("spinbutton", {
      name: new RegExp(label, "i"),
    }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "80" } });
    fireEvent.blur(input);
    await waitFor(() => expect(deferred.length).toBe(1));

    fireEvent.change(input, { target: { value: "90" } });
    fireEvent.blur(input);

    await act(async () => {
      deferred[0]({
        budgets: { threshold_pct: 80, notify: true, engines: {} },
        agents: [],
      });
    });

    await waitFor(() => expect(deferred.length).toBe(2));
    expect(vi.mocked(api.setAgentBudgets).mock.calls[0][0]).toEqual(
      expected("80"),
    );
    expect(vi.mocked(api.setAgentBudgets).mock.calls[1][0]).toEqual(
      expected("90"),
    );
  },
);

test("a change-away-then-back on a per-agent limit still reaches the server (#839)", async () => {
  const deferred: ((v: AgentUsageResponse) => void)[] = [];
  vi.mocked(api.setAgentBudgets).mockImplementation(
    () => new Promise<AgentUsageResponse>((res) => deferred.push(res)),
  );
  await openAgent("codex");

  const limit = screen.getByRole("spinbutton", {
    name: /codex token limit/i,
  }) as HTMLInputElement;
  // Stored is 0 (unset). Ask for 5000, then back to 0 while the first is in flight.
  fireEvent.change(limit, { target: { value: "5000" } });
  fireEvent.blur(limit);
  await waitFor(() => expect(deferred.length).toBe(1));
  fireEvent.change(limit, { target: { value: "0" } });
  fireEvent.blur(limit);

  await act(async () => {
    deferred[0]({
      budgets: {
        threshold_pct: 90,
        notify: true,
        engines: { codex: { limit_tokens: 5000 } },
      },
      agents: [],
    });
  });
  await waitFor(() => expect(deferred.length).toBe(2));
  expect(vi.mocked(api.setAgentBudgets).mock.calls[1][0]).toEqual({
    engines: { codex: { limit_tokens: 0 } },
  });
});

test("a rejected save can be retried with the same value (#839)", async () => {
  // The field snaps back to the stored number after a rejection, so the operator types the same
  // thing again — and it compared equal to the intent the FAILED request had left behind, so
  // nothing was sent. A transient 500 made that value permanently unsettable.
  vi.mocked(api.setAgentBudgets).mockRejectedValueOnce(
    new Error("boom, try again"),
  );
  await openDefaults();

  const input = screen.getByRole("spinbutton", {
    name: /alert threshold/i,
  }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "80" } });
  fireEvent.blur(input);
  await waitFor(() => expect(api.setAgentBudgets).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(input.value).toBe("90")); // snapped back to stored

  vi.mocked(api.setAgentBudgets).mockResolvedValue({
    budgets: { threshold_pct: 80, notify: true, engines: {} },
    agents: [],
  });
  fireEvent.change(input, { target: { value: "80" } });
  fireEvent.blur(input);
  await waitFor(() => expect(api.setAgentBudgets).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.setAgentBudgets).mock.calls[1][0]).toEqual({
    threshold_pct: 80,
  });
});

test("a failed older save does not erase a newer queued intent (#839)", async () => {
  // The sequence that makes rolling back by field NAME lose data — and it is silent:
  //   stored 90 → submit 80 → queue 70 → the 80 request FAILS.
  // A name-keyed rollback deletes the *70* intent. The operator then types 90, which matches the
  // stored snapshot, so no compensating PATCH is queued — and the in-flight 70 commits over
  // their latest choice. Rolling back by VALUE keeps the failed request from reclaiming a field
  // a newer one already owns.
  const deferred: {
    resolve: (v: AgentUsageResponse) => void;
    reject: (e: Error) => void;
  }[] = [];
  vi.mocked(api.setAgentBudgets).mockImplementation(
    () =>
      new Promise<AgentUsageResponse>((resolve, reject) =>
        deferred.push({ resolve, reject }),
      ),
  );
  await openDefaults();

  const input = screen.getByRole("spinbutton", {
    name: /alert threshold/i,
  }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "80" } });
  fireEvent.blur(input); // #1 → 80, in flight
  await waitFor(() => expect(deferred.length).toBe(1));
  fireEvent.change(input, { target: { value: "70" } });
  fireEvent.blur(input); // #2 → 70, queued behind it

  await act(async () => {
    deferred[0].reject(new Error("the 80 request failed"));
  });
  await waitFor(() => expect(deferred.length).toBe(2));

  // Back to 90 — the operator's latest choice, while 70 is still in flight.
  fireEvent.change(input, { target: { value: "90" } });
  fireEvent.blur(input);

  // Saves are serialized, so the compensating PATCH is QUEUED here rather than sent; letting
  // the 70 request settle releases it. The failure this guards is that it is never queued at
  // all, because the failed 80 deleted the 70 intent and 90 then looked like a no-op.
  await act(async () => {
    deferred[1].resolve({
      budgets: { threshold_pct: 70, notify: true, engines: {} },
      agents: [],
    });
  });

  await waitFor(() => expect(api.setAgentBudgets).toHaveBeenCalledTimes(3));
  expect(vi.mocked(api.setAgentBudgets).mock.calls[2][0]).toEqual({
    threshold_pct: 90,
  });
});

test.each([
  [
    "alert threshold",
    "90",
    ["80", "70", "80"],
    "90",
    (v: number) => ({ threshold_pct: v }),
  ],
  [
    "codex token limit",
    "",
    ["800", "700", "800"],
    "900",
    (v: number) => ({ engines: { codex: { limit_tokens: v } } }),
  ],
  [
    "codex tokens used",
    "",
    ["800", "700", "800"],
    "900",
    (v: number) => ({ engines: { codex: { manual_used: v } } }),
  ],
] as const)(
  "ABA: a failed request does not release a newer claim on %s (#839)",
  async (label, _stored, [a1, b1, a2], finalValue, expected) => {
    // Matching VALUES are not proof of ownership. Queue A → B → A; when the first A fails, a
    // value-keyed check sees the newest intent is also A, releases the third request's claim,
    // and the operator's next choice then compares equal to the stored snapshot — no
    // compensating PATCH, and the queued A becomes the durable value. Ownership is a revision
    // token, which has no ABA problem by construction.
    const deferred: {
      resolve: (v: AgentUsageResponse) => void;
      reject: (e: Error) => void;
    }[] = [];
    vi.mocked(api.setAgentBudgets).mockImplementation(
      () =>
        new Promise<AgentUsageResponse>((resolve, reject) =>
          deferred.push({ resolve, reject }),
        ),
    );
    await (/codex/i.test(label) ? openAgent("codex") : openDefaults());

    const input = screen.getByRole("spinbutton", {
      name: new RegExp(label, "i"),
    }) as HTMLInputElement;
    for (const v of [a1, b1, a2]) {
      fireEvent.change(input, { target: { value: v } });
      fireEvent.blur(input);
    }
    await waitFor(() => expect(deferred.length).toBe(1));

    // The FIRST request fails while the third (same value) still owns the field.
    await act(async () => {
      deferred[0].reject(new Error("the first one failed"));
    });

    fireEvent.change(input, { target: { value: finalValue } });
    fireEvent.blur(input);

    // Saves are serialized: drain the queued ones so the compensating PATCH is sent.
    for (let i = 1; i < 4; i++) {
      await waitFor(() => expect(deferred.length).toBeGreaterThan(i - 1));
      if (!deferred[i]) break;
      await act(async () => {
        deferred[i].resolve({
          budgets: { threshold_pct: 90, notify: true, engines: {} },
          agents: [],
        });
      });
    }

    await waitFor(() => expect(api.setAgentBudgets).toHaveBeenCalledTimes(4));
    const calls = vi.mocked(api.setAgentBudgets).mock.calls;
    expect(calls[3][0]).toEqual(expected(Number(finalValue)));
  },
);

test.each([
  ["alert threshold", "80", "0", "90", (v: number) => ({ threshold_pct: v })],
  [
    "codex token limit",
    "800",
    "-5",
    "900",
    (v: number) => ({ engines: { codex: { limit_tokens: v } } }),
  ],
  [
    "codex tokens used",
    "800",
    "-5",
    "900",
    (v: number) => ({ engines: { codex: { manual_used: v } } }),
  ],
] as const)(
  "invalid input does not surrender an outstanding claim on %s (#839)",
  async (label, submitted, invalid, corrected, expected) => {
    // Typing something the server would refuse asks the server nothing — so it must not touch
    // the claim of a request that IS outstanding. Clearing it there loses the field: the box
    // snaps back to the stored value, and accepting that value then compares equal to the stored
    // snapshot, so nothing compensates and the in-flight request lands as the durable value.
    const deferred: {
      resolve: (v: AgentUsageResponse) => void;
      reject: (e: Error) => void;
    }[] = [];
    vi.mocked(api.setAgentBudgets).mockImplementation(
      () =>
        new Promise<AgentUsageResponse>((resolve, reject) =>
          deferred.push({ resolve, reject }),
        ),
    );
    await (/codex/i.test(label) ? openAgent("codex") : openDefaults());

    const input = screen.getByRole("spinbutton", {
      name: new RegExp(label, "i"),
    }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: submitted } });
    fireEvent.blur(input); // in flight
    await waitFor(() => expect(deferred.length).toBe(1));

    // Invalid, so nothing is sent and the box snaps back.
    fireEvent.change(input, { target: { value: invalid } });
    fireEvent.blur(input);
    expect(api.setAgentBudgets).toHaveBeenCalledTimes(1);

    // The operator now settles on a real value while the first is still outstanding.
    fireEvent.change(input, { target: { value: corrected } });
    fireEvent.blur(input);

    await act(async () => {
      deferred[0].resolve({
        budgets: { threshold_pct: 90, notify: true, engines: {} },
        agents: [],
      });
    });

    await waitFor(() => expect(api.setAgentBudgets).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.setAgentBudgets).mock.calls[1][0]).toEqual(
      expected(Number(corrected)),
    );
  },
);

test("an older queued save does not clear a newer edit to the same field (#839)", async () => {
  // Saves queue, so an old response can arrive while the operator has already typed something
  // else into the same box. Clearing on the field NAME alone reverted the visible input to the
  // value the settled request had submitted, while the newer one was still pending.
  const deferred: ((v: AgentUsageResponse) => void)[] = [];
  vi.mocked(api.setAgentBudgets).mockImplementation(
    () => new Promise<AgentUsageResponse>((res) => deferred.push(res)),
  );
  await openAgent("codex");

  const limit = screen.getByRole("spinbutton", {
    name: /codex token limit/i,
  }) as HTMLInputElement;
  fireEvent.change(limit, { target: { value: "7000" } });
  fireEvent.blur(limit); // request #1 submits "7000"
  await waitFor(() => expect(deferred.length).toBe(1));

  // The operator keeps typing while #1 is still in flight.
  fireEvent.change(limit, { target: { value: "8000" } });
  expect(limit.value).toBe("8000");

  // #1 settles. It must not drag the box back to what IT submitted.
  await act(async () => {
    deferred[0]({
      budgets: {
        threshold_pct: 90,
        notify: true,
        engines: { codex: { limit_tokens: 7000 } },
      },
      agents: [],
    });
  });
  expect(limit.value).toBe("8000");
});

test("a save the server REJECTS stops masking the stored value (#839)", async () => {
  // Distinct from the out-of-range case below, which never reaches the server: this value looks
  // fine to the client and is refused by the server. Keeping the draft would leave the field
  // asserting a number that was never persisted, discoverable only by reloading.
  vi.mocked(api.setAgentBudgets).mockRejectedValue(
    new Error(
      "agent_budgets.engines.codex.limit_tokens must be a whole number",
    ),
  );
  await openAgent("codex");

  const limit = screen.getByRole("spinbutton", {
    name: /codex token limit/i,
  }) as HTMLInputElement;
  fireEvent.change(limit, { target: { value: "12345" } });
  fireEvent.blur(limit);

  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(/limit_tokens/),
  );
  // Back to the stored value (unset here), not the refused one.
  await waitFor(() => expect(limit.value).toBe(""));
});

test("a numeric field is reconciled by the server, not left as typed (#839)", async () => {
  // The fields were uncontrolled, so nothing could correct them: a rejected save left the box
  // showing a number the server never accepted, with no way back.
  vi.mocked(api.setAgentBudgets).mockRejectedValue(
    new Error("agent_budgets rejected"),
  );
  await openDefaults();

  const input = screen.getByRole("spinbutton", {
    name: /alert threshold/i,
  }) as HTMLInputElement;
  // Out of range: the server would refuse it, so the panel snaps back rather than displaying it.
  fireEvent.change(input, { target: { value: "0" } });
  fireEvent.blur(input);
  await waitFor(() => expect(input.value).toBe("90"));
  expect(api.setAgentBudgets).not.toHaveBeenCalled();
});

test("a rejected budget save says why, in the server's words (#839)", async () => {
  vi.mocked(api.setAgentBudgets).mockRejectedValue(
    new Error(
      "agent_budgets.threshold_pct must be an integer between 1 and 100",
    ),
  );
  await openDefaults();
  const input = screen.getByRole("spinbutton", { name: /alert threshold/i });
  fireEvent.change(input, { target: { value: "55" } });
  fireEvent.blur(input);
  // "Could not save" would leave the operator guessing which field the server disliked (#834).
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(/threshold_pct/),
  );
});

test("renders the Host section with humanized fields", async () => {
  renderSettings("dark", "#ffb000", "/settings/system");
  expect(screen.getByRole("heading", { name: "Host" })).toBeInTheDocument();
  await waitFor(() =>
    expect(screen.getByText("Linux 6.8.0")).toBeInTheDocument(),
  );
  // CPU + load, humanized memory (8/16 GB used/total), humanized uptime (90000s = 1d 1h)
  expect(screen.getByText(/8 cores · load 0\.50/)).toBeInTheDocument();
  expect(screen.getByText("8.0 GB / 16 GB")).toBeInTheDocument();
  expect(screen.getByText("1d 1h")).toBeInTheDocument();
});

test("Updates: check finds an update, then apply calls the API", async () => {
  vi.mocked(api.updateCheck).mockResolvedValue({
    current: "0.0.1",
    channel: "main",
    latest: "abc1234",
    update_available: true,
  });
  vi.mocked(api.updateApply).mockResolvedValue({ status: "updating" });
  renderSettings("dark", "#ffb000", "/settings/updates");
  await userEvent.click(
    screen.getByRole("button", { name: /check for updates/i }),
  );
  expect(
    await screen.findByText(/update available: abc1234/i),
  ).toBeInTheDocument();
  vi.mocked(api.updateProgress).mockResolvedValue({
    state: "running",
    steps: 7,
    step: "fetch",
    step_index: 2,
    label: "Downloading the release",
    started_at: Math.floor(Date.now() / 1000) - 5,
    elapsed_s: 5,
  });
  await userEvent.click(screen.getByRole("button", { name: /update now/i }));
  expect(api.updateApply).toHaveBeenCalled();
  // #1085: the card shows the installer's own progress instead of "reload in a moment".
  expect(await screen.findByTestId("update-progress")).toHaveTextContent(
    "Step 2 of 7 · Downloading the release",
  );
});

// ---- Updates: the frozen-install escape hatch (#931) ----

test("Updates: the apply action exists even when no update is available (#931)", async () => {
  // THE FREEZE. `update_available: false` used to hide the only control that could move the
  // install, so a wrong verdict was terminal: nothing to press, and nothing saying why. The
  // action is offered regardless — and named for what it actually does, because the installer
  // rebuilds and restarts rather than no-opping (#932).
  vi.mocked(api.updateCheck).mockResolvedValue({
    current: "0.19.2",
    channel: "main",
    latest: "12b14b6",
    update_available: false,
  });
  vi.mocked(api.updateApply).mockResolvedValue({ status: "updating" });
  renderSettings("dark", "#ffb000", "/settings/updates");
  await userEvent.click(
    screen.getByRole("button", { name: /check for updates/i }),
  );
  await screen.findByText(/you.re on the latest \(12b14b6\)/i);

  // Present, honestly labelled, and it REACHES apply — a rendered-but-inert button would
  // satisfy a visibility assertion and leave the install exactly as stuck.
  const apply = await screen.findByTestId("update-apply");
  expect(apply).toHaveTextContent(/reinstall latest/i);
  expect(screen.getByTestId("update-restart-cost")).toHaveTextContent(
    /restarts the service/i,
  );
  await userEvent.click(apply);
  expect(api.updateApply).toHaveBeenCalled();
});

test("Updates: a refused update says why, not 'up to date' (#832)", async () => {
  vi.mocked(api.updateCheck).mockResolvedValue({
    current: "0.19.2",
    channel: "stable",
    latest: "v0.20.0",
    update_available: true,
    blocked: "refusing to update: v0.20.0: signature missing or invalid — refusing",
  });
  renderSettings("dark", "#ffb000", "/settings/updates");
  await userEvent.click(
    screen.getByRole("button", { name: /check for updates/i }),
  );
  expect(await screen.findByTestId("update-blocked")).toHaveTextContent(
    /update refused: .*signature missing or invalid/i,
  );
});

test("Updates: a 422 from apply fetches and shows the refusal, not 'unavailable' (#832)", async () => {
  const { ApiError } = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  vi.mocked(api.updateCheck)
    .mockResolvedValueOnce({
      current: "0.19.2",
      channel: "stable",
      latest: "v0.20.0",
      update_available: true,
    })
    .mockResolvedValueOnce({
      current: "0.19.2",
      channel: "stable",
      latest: "v0.20.0",
      update_available: true,
      blocked: "v0.20.0: validly signed, but by a key this installation does not trust",
    });
  vi.mocked(api.updateApply).mockRejectedValue(new ApiError(422, "refused"));
  renderSettings("dark", "#ffb000", "/settings/updates");
  await userEvent.click(
    screen.getByRole("button", { name: /check for updates/i }),
  );
  await userEvent.click(await screen.findByTestId("update-apply"));
  expect(await screen.findByTestId("update-blocked")).toHaveTextContent(
    /does not trust/i,
  );
  expect(await screen.findByText(/the update was refused/i)).toBeInTheDocument();
  expect(screen.queryByText(/isn.t available for this install/i)).not.toBeInTheDocument();
});

test("Updates: an undetermined verdict never reads as up to date (#931)", async () => {
  // The partial failure: main HEAD resolved, the running build's own tag did not. Reporting
  // that as "You're on the latest" is the reassurance that let an install sit 26 days behind.
  vi.mocked(api.updateCheck).mockResolvedValue({
    current: "0.19.2",
    channel: "main",
    latest: "12b14b6",
    update_available: false,
    undetermined: true,
  });
  renderSettings("dark", "#ffb000", "/settings/updates");
  await userEvent.click(
    screen.getByRole("button", { name: /check for updates/i }),
  );
  expect(
    await screen.findByTestId("update-undetermined"),
  ).toHaveTextContent(/couldn.t determine whether an update is available/i);
  expect(screen.queryByText(/you.re on the latest/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/you.re up to date/i)).not.toBeInTheDocument();
  // Still reachable: an uncertain verdict is exactly when the operator needs the way out.
  expect(await screen.findByTestId("update-apply")).toBeInTheDocument();
});

test("Updates: a brand without an update repository says so and offers no reinstall (#2904)", async () => {
  vi.mocked(api.updateCheck).mockResolvedValue({
    current: "0.19.2",
    channel: "main",
    latest: null,
    update_available: false,
    edition_off: true,
  });
  renderSettings("dark", "#ffb000", "/settings/updates");
  await userEvent.click(screen.getByRole("button", { name: /check for updates/i }));
  expect(await screen.findByTestId("update-edition-off")).toHaveTextContent(/updates are off/i);
  expect(screen.queryByText(/you.re up to date/i)).not.toBeInTheDocument();
  expect(screen.queryByTestId("update-apply")).not.toBeInTheDocument();
  expect(screen.queryByTestId("update-restart-cost")).not.toBeInTheDocument();
});

test("Updates: the apply action is disabled while a reinstall is running (#931)", async () => {
  vi.mocked(api.updateCheck).mockResolvedValue({
    current: "0.19.2",
    channel: "main",
    latest: "12b14b6",
    update_available: false,
  });
  let release!: (v: { status: string }) => void;
  vi.mocked(api.updateApply).mockReturnValue(
    new Promise((res) => {
      release = res;
    }),
  );
  renderSettings("dark", "#ffb000", "/settings/updates");
  await userEvent.click(
    screen.getByRole("button", { name: /check for updates/i }),
  );
  const apply = await screen.findByTestId("update-apply");
  await userEvent.click(apply);
  await waitFor(() => expect(apply).toBeDisabled());
  expect(apply).toHaveTextContent(/updating/i);
  release({ status: "updating" });
});

// ---- Updates: in-app auto-update settings (#538) ----

test("Updates: automatic updates are on with no toggle; Pause asks first, then Resume (#1994)", async () => {
  renderSettings("dark", "#ffb000", "/settings/updates");
  const status = await screen.findByTestId("auto-update-status");
  expect(status).toHaveTextContent("Automatic updates: on");
  expect(screen.queryByRole("checkbox", { name: /automatic updates/i })).toBeNull();
  expect(
    screen.getByText(/BattleLab and your installed agents update themselves daily\. No automatic check yet/i),
  ).toBeInTheDocument();
  // Pause never fires on the first click: it asks.
  await userEvent.click(screen.getByRole("button", { name: "Pause" }));
  const dialog = await screen.findByRole("dialog", { name: /pause automatic updates\?/i });
  expect(dialog).toHaveTextContent(/the catalog is still checked/i);
  expect(api.setUpdateSettings).not.toHaveBeenCalled();
  // Cancel changes nothing.
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(api.setUpdateSettings).not.toHaveBeenCalled();
  expect(status).toHaveTextContent("Automatic updates: on");
  await userEvent.click(screen.getByRole("button", { name: "Pause" }));
  await userEvent.click(
    within(await screen.findByRole("dialog")).getByRole("button", { name: "Pause updates" }),
  );
  expect(api.setUpdateSettings).toHaveBeenCalledWith({ auto_update: false });
  await waitFor(() =>
    expect(screen.getByTestId("auto-update-status")).toHaveTextContent("Automatic updates: paused"),
  );
  expect(screen.getByText(/nothing installs until you resume/i)).toBeInTheDocument();
  // Resume is one click (it only turns the default back on).
  await userEvent.click(screen.getByRole("button", { name: "Resume" }));
  expect(api.setUpdateSettings).toHaveBeenLastCalledWith({ auto_update: true });
  await waitFor(() =>
    expect(screen.getByTestId("auto-update-status")).toHaveTextContent("Automatic updates: on"),
  );
});

test("Updates: last automatic check renders as recent runtime status", async () => {
  vi.mocked(api.updateSettings).mockResolvedValue({
    auto_update: true,
    channel: "stable",
    last_auto: { ts: 1720000000, result: "up-to-date" },
  });
  renderSettings("dark", "#ffb000", "/settings/updates");
  expect(await screen.findByText(/last check: .*up-to-date/i)).toBeInTheDocument();
});

test("Updates: switching channel drops a stale in-flight check result", async () => {
  // Hermes #539 race: a check started under the OLD channel must not repopulate the
  // "update available" line after the user switches channels.
  let resolveCheck!: (v: {
    current: string;
    channel: string;
    latest: string;
    update_available: boolean;
  }) => void;
  vi.mocked(api.updateCheck).mockReturnValue(
    new Promise((res) => {
      resolveCheck = res;
    }),
  );
  renderSettings("dark", "#ffb000", "/settings/updates");
  const main = await screen.findByRole("radio", { name: /main/i });
  await waitFor(() => expect(main).toBeEnabled());
  await userEvent.click(
    screen.getByRole("button", { name: /check for updates/i }),
  );
  await userEvent.click(main); // switch channels while the check is still in flight
  resolveCheck({
    current: "0.0.1",
    channel: "stable",
    latest: "v9.9.9",
    update_available: true,
  });
  await flushFetches();
  expect(screen.queryByText(/update available/i)).not.toBeInTheDocument();
});

test("Updates: release-channel radiogroup persists the channel", async () => {
  renderSettings("dark", "#ffb000", "/settings/updates");
  const main = await screen.findByRole("radio", { name: /main/i });
  const stable = screen.getByRole("radio", { name: /stable/i });
  await waitFor(() => expect(main).toBeEnabled());
  expect(stable).toHaveAttribute("aria-checked", "true");
  await userEvent.click(main);
  expect(api.setUpdateSettings).toHaveBeenCalledWith({ channel: "main" });
  await waitFor(() => expect(main).toHaveAttribute("aria-checked", "true"));
  expect(stable).toHaveAttribute("aria-checked", "false");
});

// ---- Security tab ----

test("2FA: enable flow shows QR + manual key + recovery codes, then confirms", async () => {
  vi.mocked(api.enroll2fa).mockResolvedValue({
    secret: "JBSWY3DPEHPK3PXP",
    otpauth_uri:
      "otpauth://totp/BattleLab:marcus?secret=JBSWY3DPEHPK3PXP&issuer=BattleLab",
    recovery_codes: ["aaaa-bbbb-cccc", "dddd-eeee-ffff"],
  });
  vi.mocked(api.confirm2fa).mockResolvedValue(undefined);
  renderSettings("dark", "#ffb000", "/settings/security");
  expect(
    await screen.findByRole("heading", { name: /two-factor authentication/i }),
  ).toBeInTheDocument();

  await userEvent.click(
    screen.getByRole("button", { name: /enable two-factor auth/i }),
  );
  // Manual key + recovery codes are shown.
  expect(await screen.findByText("JBSWY3DPEHPK3PXP")).toBeInTheDocument();
  expect(screen.getByText("aaaa-bbbb-cccc")).toBeInTheDocument();
  expect(screen.getByAltText(/qr code/i)).toBeInTheDocument();

  await userEvent.type(screen.getByPlaceholderText(/6-digit code/i), "123456");
  await userEvent.click(
    screen.getByRole("button", { name: /confirm & enable/i }),
  );
  expect(api.confirm2fa).toHaveBeenCalledWith("123456");
  expect(
    await screen.findByText(/two-factor authentication is on/i),
  ).toBeInTheDocument();
});

test("2FA: hidden entirely when auth_mode is none", async () => {
  // Decided once, by SecurityPanel from the shared config (#682). The card's own second
  // auth_mode check was dead code and went in #956, so the test drives the shared config.
  renderSettings("dark", "#ffb000", "/settings/security", "none");
  expect(screen.getByRole("heading", { name: /^login$/i })).toBeInTheDocument();
  await flushFetches();
  await waitFor(() =>
    expect(
      screen.queryByRole("heading", { name: /two-factor authentication/i }),
    ).toBeNull(),
  );
});

test("Account: Sign out calls the logout API (#141)", async () => {
  renderSettings("dark", "#ffb000", "/settings/security");
  const btn = await screen.findByRole("button", { name: /sign out/i });
  await userEvent.click(btn);
  expect(api.logout).toHaveBeenCalled();
});

test("Account: Sign out hidden when auth_mode is none (#141)", async () => {
  renderSettings("dark", "#ffb000", "/settings/security", "none");
  await flushFetches();
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /sign out/i })).toBeNull(),
  );
});

// ---- Projects tab ----

// Folder discovery, Session overview and the default project moved to HQ → Projects (#2143):
// `routes/projects/FoldersDiscovery.test.tsx` and `routes/projects/Projects.test.tsx` pin them now.

// ---- Back link (#155) ----

test.each([
  ["/s/claude/abc", "/s/claude/abc"], // an in-app session path is honored
  ["/overview", "/overview"], // any internal path is fine
  [undefined, "/new"], // opened directly (no state) → the sessions (`/` is the dashboard since #1525)
  ["//evil.example", "/new"], // protocol-relative → rejected
  ["https://evil.example", "/new"], // absolute external → rejected
  ["/settings", "/new"], // self → rejected (no loop)
  ["/settings/about", "/new"], // self (tab URL) → rejected too (#357)
])(
  "Settings back link honors only internal returnTo: %s → %s (#155)",
  (returnTo, expected) => {
    render(
      <MemoryRouter
        initialEntries={[
          { pathname: "/settings/appearance", state: returnTo && { returnTo } },
        ]}
      >
        <ThemeCtx.Provider value={{ theme: "dark", choice: "dark", setTheme: vi.fn() }}>
          <OverviewPrefsProvider>
            <Routes>
              <Route path="/settings/:tab" element={<Settings />} />
            </Routes>
          </OverviewPrefsProvider>
        </ThemeCtx.Provider>
      </MemoryRouter>,
    );
    expect(
      screen.getByRole("link", { name: "Back to sessions" }),
    ).toHaveAttribute("href", expected);
  },
);

test("the #155 returnTo survives the bare-/settings redirect and tab switches", async () => {
  render(
    <MemoryRouter
      initialEntries={[
        { pathname: "/settings", state: { returnTo: "/s/claude/x" } },
      ]}
    >
      <ThemeCtx.Provider value={{ theme: "dark", choice: "dark", setTheme: vi.fn() }}>
        <OverviewPrefsProvider>
          <Routes>
            <Route path="/settings" element={<Settings />} />
            <Route path="/settings/:tab" element={<Settings />} />
          </Routes>
          <LocationProbe />
        </OverviewPrefsProvider>
      </ThemeCtx.Provider>
    </MemoryRouter>,
  );
  // Redirected to the first tab — the back link still points at the originating session.
  expect(screen.getByTestId("location")).toHaveTextContent(
    "/settings/appearance",
  );
  expect(
    screen.getByRole("link", { name: "Back to sessions" }),
  ).toHaveAttribute("href", "/s/claude/x");
  // Switch sections — the state rides along, so the back link keeps working.
  await userEvent.click(screen.getByRole("link", { name: "About" }));
  expect(
    screen.getByRole("link", { name: "Back to sessions" }),
  ).toHaveAttribute("href", "/s/claude/x");
});

test("the returnTo survives Interface's in-page link to Terminal sessions (#1494)", async () => {
  render(
    <MemoryRouter
      initialEntries={[
        { pathname: "/settings/appearance", state: { returnTo: "/s/claude/x" } },
      ]}
    >
      <ThemeCtx.Provider value={{ theme: "dark", choice: "dark", setTheme: vi.fn() }}>
        <OverviewPrefsProvider>
          <Routes>
            <Route path="/settings" element={<Settings />} />
            <Route path="/settings/:tab" element={<Settings />} />
          </Routes>
          <LocationProbe />
        </OverviewPrefsProvider>
      </ThemeCtx.Provider>
    </MemoryRouter>,
  );
  // The link INSIDE the page, not the sidebar's — the sidebar already forwarded state.
  const page = screen.getByRole("region", { name: "Interface" });
  await userEvent.click(within(page).getByRole("link", { name: "Terminal sessions" }));
  expect(screen.getByTestId("location")).toHaveTextContent("/settings/terminal-appearance");
  expect(
    screen.getByRole("link", { name: "Back to sessions" }),
  ).toHaveAttribute("href", "/s/claude/x");
});

test("each Appearance radio group is one Tab stop: the checked radio (#1494)", async () => {
  renderSettings("light", "#c02020");
  const modes = within(screen.getByRole("radiogroup", { name: "Mode" })).getAllByRole("radio");
  expect(modes.map((r) => r.getAttribute("tabindex"))).toEqual(["-1", "0", "-1"]);
  const accents = within(screen.getByRole("radiogroup", { name: "Accent" })).getAllByRole("radio");
  expect(accents.filter((r) => r.getAttribute("tabindex") === "0")).toHaveLength(1);
  expect(accents.find((r) => r.getAttribute("tabindex") === "0")).toHaveAccessibleName("Signal Red");
  await flushFetches();
});

// ---- About tab ----

test("About → Services names the brand's service, its trust file and the trust note (#2551 W6)", async () => {
  vi.mocked(api.brandServices).mockResolvedValueOnce({
    edition: "whitelabel",
    trust_note: true,
    services: [
      {
        key: "plugin_feed",
        name: "The plugin feed",
        state: "brand",
        url: "https://plugins.northwind.example",
        trust: [{ file: "trust/feed-signers", fingerprint: "3f9a1c07e2b4d856" }],
      },
      { key: "gallery", name: "The public gallery", state: "off", url: null, trust: [] },
    ],
  });
  renderSettings("dark", "#ffb000", "/settings/about");
  const feedRow = await screen.findByTestId("service-plugin_feed");
  expect(feedRow).toHaveTextContent("https://plugins.northwind.example");
  expect(feedRow).toHaveTextContent("signed by trust/feed-signers · SHA-256 3f9a1c07e2b4d856");
  expect(screen.getByTestId("service-gallery")).toHaveTextContent("Not available · the brand names no such service");
  expect(screen.getByTestId("about-trust-note")).toBeInTheDocument();
  await flushFetches();
});

test("About → Services lists the in-app manual: the pack's, refused, or none (#2551 W6)", async () => {
  vi.mocked(api.brandServices).mockResolvedValueOnce({
    edition: "whitelabel",
    trust_note: false,
    services: [
      {
        key: "manual",
        name: "The in-app manual",
        state: "brand",
        url: "https://help.northwind.example/manual",
        trust: [],
        pages: 42,
        problem: null,
      },
    ],
  });
  renderSettings("dark", "#ffb000", "/settings/about");
  const row = await screen.findByTestId("service-manual");
  expect(row).toHaveTextContent("In-app manual");
  expect(row).toHaveTextContent(
    "From the brand pack · pages from the pack's docs/ folder: 42 · links to https://help.northwind.example/manual",
  );
  await flushFetches();
  cleanup();

  vi.mocked(api.brandServices).mockResolvedValueOnce({
    edition: "whitelabel",
    trust_note: false,
    services: [
      { key: "manual", name: "The in-app manual", state: "off", url: null, trust: [], pages: null, problem: "too_many_pages" },
    ],
  });
  renderSettings("dark", "#ffb000", "/settings/about");
  expect(await screen.findByTestId("service-manual")).toHaveTextContent(
    "Not available · refused: the pack's docs/ has more than 500 pages",
  );
  await flushFetches();
  cleanup();

  vi.mocked(api.brandServices).mockResolvedValueOnce({
    edition: "whitelabel",
    trust_note: false,
    services: [
      { key: "manual", name: "The in-app manual", state: "off", url: null, trust: [], pages: null, problem: null },
    ],
  });
  renderSettings("dark", "#ffb000", "/settings/about");
  expect(await screen.findByTestId("service-manual")).toHaveTextContent(
    "Not available · the brand pack has no docs/ folder",
  );
  await flushFetches();
});

test("About → Services says so when the list can't be read", async () => {
  renderSettings("dark", "#ffb000", "/settings/about");
  expect(await screen.findByText("The service list couldn't be read.")).toBeInTheDocument();
  await flushFetches();
});

test("About → Services: a malformed answer reads as unreadable and the rest of About stays (#2551 W6)", async () => {
  vi.mocked(api.brandServices).mockResolvedValueOnce({} as never);
  renderSettings("dark", "#ffb000", "/settings/about");
  expect(await screen.findByText("The service list couldn't be read.")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /source code/i })).toBeInTheDocument();
  await flushFetches();
});

test("About: version, license, creator link, and a safe coffee link", async () => {
  renderSettings("dark", "#ffb000", "/settings/about");
  await waitFor(() =>
    expect(screen.getAllByText("1.2.3").length).toBeGreaterThan(0),
  );

  // AGPL-3.0 §13 makes the license + source offer load-bearing for a network-served build,
  // so both links are asserted rather than left to drift with a copy edit.
  const license = screen.getByRole("link", { name: "AGPL-3.0-or-later" });
  expect(license).toHaveAttribute(
    "href",
    "https://github.com/teriansilva/agent-sessions/blob/main/LICENSE",
  );
  expect(license).toHaveAttribute("target", "_blank");
  expect(license).toHaveAttribute("rel", "noopener noreferrer");

  const source = screen.getByRole("link", { name: /source code/i });
  expect(source).toHaveAttribute(
    "href",
    "https://github.com/teriansilva/agent-sessions",
  );
  expect(source).toHaveAttribute("rel", "noopener noreferrer");

  const link = screen.getByRole("link", { name: "Marcus Braun" });
  expect(link).toHaveAttribute("href", "https://superstatus.io");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");

  const coffee = screen.getByRole("link", { name: /buy me a coffee/i });
  expect(coffee).toHaveAttribute(
    "href",
    "https://buymeacoffee.com/teriansilva",
  );
  expect(coffee).toHaveAttribute("target", "_blank");
  expect(coffee).toHaveAttribute("rel", "noopener noreferrer");
});

// ---- Maintenance tab ----

test("Maintenance: archive-older confirms then calls the API with the chosen hours (#142)", async () => {
  vi.mocked(api.archiveOlder).mockResolvedValue({ archived: 2, skipped: 1 });
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  // Default age is 168h; first click reveals the confirm step (no API call yet).
  await userEvent.click(
    await screen.findByRole("button", { name: /archive older/i }),
  );
  expect(api.archiveOlder).not.toHaveBeenCalled();
  await userEvent.click(
    screen.getByRole("button", { name: /confirm archive/i }),
  );
  expect(api.archiveOlder).toHaveBeenCalledWith(168);
  expect(
    await screen.findByText(/archived 2 sessions \(1 skipped\)\./i),
  ).toBeInTheDocument();
});

test("Maintenance: cancel backs out without archiving (#142)", async () => {
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  await userEvent.click(
    await screen.findByRole("button", { name: /archive older/i }),
  );
  await userEvent.click(screen.getByRole("button", { name: /cancel/i }));
  expect(api.archiveOlder).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: /archive older/i }),
  ).toBeInTheDocument();
});

test("Scrollback cache: shows size and clears all after confirm (#206)", async () => {
  vi.mocked(api.scrollbackInfo).mockResolvedValue({
    bytes: 2 * 1024 * 1024,
    files: 3,
  });
  vi.mocked(api.clearScrollback).mockResolvedValue({
    scope: "all",
    removed: 3,
    bytes_freed: 2 * 1024 * 1024,
  });
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  // The fetched cache size is shown.
  expect(
    await screen.findByText(/2(\.0)?\s?MB across 3 sessions/i),
  ).toBeInTheDocument();
  // First click reveals the confirm step (no API call yet).
  await userEvent.click(
    screen.getByRole("button", { name: /clear all cache/i }),
  );
  expect(api.clearScrollback).not.toHaveBeenCalled();
  await userEvent.click(
    screen.getByRole("button", { name: /confirm clear all/i }),
  );
  expect(api.clearScrollback).toHaveBeenCalledWith("all");
  expect(await screen.findByText(/cleared 3 cache files/i)).toBeInTheDocument();
});

test("Scrollback cache: clear archived passes the archived scope (#206)", async () => {
  vi.mocked(api.scrollbackInfo).mockResolvedValue({ bytes: 0, files: 0 });
  vi.mocked(api.clearScrollback).mockResolvedValue({
    scope: "archived",
    removed: 1,
    bytes_freed: 10,
  });
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  await userEvent.click(
    await screen.findByRole("button", { name: /clear archived sessions/i }),
  );
  await userEvent.click(
    screen.getByRole("button", { name: /confirm clear archived/i }),
  );
  expect(api.clearScrollback).toHaveBeenCalledWith("archived");
});

// ---- Maintenance: Archive old missions + Prune (#993) ----

test("Archive old missions: the confirm names the side effects, then reports skips and failures (#993)", async () => {
  vi.mocked(api.archiveOldMissionsInfo).mockResolvedValue({
    eligible: 9,
    sessions: 23,
    live_sessions: 5,
    unresolved: ["m1"],
    runner: null,
  });
  vi.mocked(api.archiveOldMissions).mockResolvedValue({
    archived: 8,
    sessions_archived: 22,
    terminals_stopped: 5,
    skipped: [{ mission_id: "m1", reason: "unresolved turn" }],
    failed: [{ mission_id: "m2", session_key: "claude:abc", reason: "background agent" }],
  });
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  await userEvent.click(
    await screen.findByRole("button", { name: /archive old missions \(9\)/i }),
  );
  expect(api.archiveOldMissions).not.toHaveBeenCalled();
  expect(
    screen.getByText(/5 live terminals will be stopped; transcripts are kept/i),
  ).toBeInTheDocument();
  expect(
    screen.getByText(/1 mission with an unresolved turn will be skipped/i),
  ).toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: /confirm mission archive/i }),
  );
  expect(api.archiveOldMissions).toHaveBeenCalledWith(30);
  expect(
    await screen.findByText(/archived 8 missions and 22 of their sessions; stopped 5 live terminals/i),
  ).toBeInTheDocument();
  expect(screen.getByText(/skipped mission m1: unresolved turn/i)).toBeInTheDocument();
  expect(
    screen.getByText(/session claude:abc was not archived \(mission m2 is archived\)/i),
  ).toBeInTheDocument();
});

test("Archive old missions: a busy runner is refused with retry copy (#993)", async () => {
  const { ApiError } = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  vi.mocked(api.archiveOldMissionsInfo).mockResolvedValue({
    eligible: 2,
    sessions: 2,
    live_sessions: 0,
    unresolved: [],
    runner: null,
  });
  vi.mocked(api.archiveOldMissions).mockRejectedValue(
    new ApiError(409, "busy", { busy: { job: "prune", started_at: 1 } }),
  );
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  await userEvent.click(
    await screen.findByRole("button", { name: /archive old missions \(2\)/i }),
  );
  await userEvent.click(
    screen.getByRole("button", { name: /confirm mission archive/i }),
  );
  expect(
    await screen.findByText(/running \(prune\) — unavailable; retry when maintenance finishes/i),
  ).toBeInTheDocument();
});

test("Prune: dry-run counts render and the confirm names what is removed (#993)", async () => {
  vi.mocked(api.pruneInfo).mockResolvedValue({
    categories: {
      stale_sockets: { items: 159, bytes: 38912 },
      archived_scrollback: { items: 312, bytes: 188743680 },
    },
    runner: null,
  });
  vi.mocked(api.prune).mockResolvedValue({
    removed: 157,
    bytes_freed: 38400,
    skipped: [{ category: "stale_sockets", reason: "a live session holds its lock", count: 2 }],
    failed: [],
    failed_total: 0,
  });
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  expect(await screen.findByText("159 · 38 KB")).toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: /prune selected \(1\)/i }),
  );
  expect(api.prune).not.toHaveBeenCalled();
  expect(screen.getByText(/permanently remove 159 items/i)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /confirm prune/i }));
  expect(api.prune).toHaveBeenCalledWith(["stale_sockets"]);
  expect(await screen.findByText(/removed 157 items/i)).toBeInTheDocument();
  expect(
    screen.getByText(/skipped 2 \(stale terminal sockets\): a live session holds its lock/i),
  ).toBeInTheDocument();
});

test("Prune: a category that could not be measured blocks the run until it is deselected (#993)", async () => {
  vi.mocked(api.pruneInfo).mockResolvedValue({
    categories: {
      stale_sockets: { items: 0, bytes: 0, error: "OSError" },
      archived_scrollback: { items: 312, bytes: 188743680 },
    },
    runner: null,
  });
  vi.mocked(api.prune).mockResolvedValue({
    removed: 312,
    bytes_freed: 188743680,
    skipped: [],
    failed: [],
    failed_total: 0,
  });
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  // The unmeasured category is selected by default, so the action is blocked rather than
  // submitting contents nobody counted.
  expect(await screen.findByText("couldn’t measure")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /prune selected/i })).toBeDisabled();
  expect(
    screen.getByText(/couldn’t be measured.*deselect it or refresh/i),
  ).toBeInTheDocument();
  // Deselecting it, and selecting the measured one, unblocks exactly what was counted.
  await userEvent.click(screen.getByRole("checkbox", { name: /stale terminal sockets/i }));
  await userEvent.click(screen.getByRole("checkbox", { name: /archived sessions’ scrollback/i }));
  await userEvent.click(screen.getByRole("button", { name: /prune selected \(1\)/i }));
  await userEvent.click(screen.getByRole("button", { name: /confirm prune/i }));
  expect(api.prune).toHaveBeenCalledWith(["archived_scrollback"]);
});

test("Prune: a dry run landing during confirmation cannot submit unknown contents (#993)", async () => {
  let landRefresh: (v: Awaited<ReturnType<typeof api.pruneInfo>>) => void = () => {};
  vi.mocked(api.pruneInfo)
    .mockResolvedValueOnce({
      categories: {
        stale_sockets: { items: 0, bytes: 0, error: "OSError" },
        archived_scrollback: { items: 312, bytes: 188743680 },
      },
      runner: null,
    })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          landRefresh = resolve;
        }),
    );
  renderSettings("dark", "#ffb000", "/settings/maintenance");

  // A Refresh is offered because one category could not be measured. Start it, then move the
  // selection to the measured category so the action unblocks while that GET is still in flight.
  expect(await screen.findByText("couldn’t measure")).toBeInTheDocument();
  const prune = screen.getByRole("heading", { name: "Prune" }).closest("section")!;
  await userEvent.click(within(prune).getByRole("button", { name: "Refresh the cache measurements" }));
  await userEvent.click(screen.getByRole("checkbox", { name: /stale terminal sockets/i }));
  await userEvent.click(screen.getByRole("checkbox", { name: /archived sessions’ scrollback/i }));
  await userEvent.click(within(prune).getByRole("button", { name: /prune selected \(1\)/i }));
  expect(screen.getByText(/permanently remove 312 items/i)).toBeInTheDocument();

  // The held dry run now lands, and it says the SELECTED category is unknown.
  landRefresh({
    categories: {
      stale_sockets: { items: 0, bytes: 0 },
      archived_scrollback: { items: 0, bytes: 0, error: "PermissionError" },
    },
    runner: null,
  });

  // The confirmation must not survive that, and nothing may be submitted on its strength.
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /confirm prune/i })).not.toBeInTheDocument(),
  );
  expect(screen.queryByText(/permanently remove 0 items/i)).not.toBeInTheDocument();
  expect(api.prune).not.toHaveBeenCalled();
  expect(within(prune).getByRole("button", { name: /prune selected/i })).toBeDisabled();
  expect(screen.getByText(/couldn’t be measured.*deselect it or refresh/i)).toBeInTheDocument();
});

test("Prune: a busy runner recovers to enabled once the job ends, without remounting (#993)", async () => {
  vi.mocked(api.pruneInfo)
    .mockResolvedValueOnce({
      categories: {
        stale_sockets: { items: 159, bytes: 38912 },
        archived_scrollback: { items: 0, bytes: 0 },
      },
      runner: { job: "missions", started_at: 1 },
    })
    .mockResolvedValue({
      categories: {
        stale_sockets: { items: 159, bytes: 38912 },
        archived_scrollback: { items: 0, bytes: 0 },
      },
      runner: null,
    });
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  expect(
    await screen.findByText(/running \(missions\) — unavailable; retry when maintenance finishes/i),
  ).toBeInTheDocument();
  const prune = screen.getByRole("heading", { name: "Prune" }).closest("section")!;
  expect(within(prune).getByRole("button", { name: /prune selected/i })).toBeDisabled();
  // Refresh is always available while busy — the card recovers in place.
  await userEvent.click(within(prune).getByRole("button", { name: "Refresh the cache measurements" }));
  await waitFor(() =>
    expect(within(prune).getByRole("button", { name: /prune selected \(1\)/i })).toBeEnabled(),
  );
});

test("Prune: nothing to prune disables the action; a failed dry run offers Retry (#993)", async () => {
  vi.mocked(api.pruneInfo)
    .mockRejectedValueOnce(new Error("boom"))
    .mockResolvedValue({
      categories: {
        stale_sockets: { items: 0, bytes: 0 },
        archived_scrollback: { items: 0, bytes: 0 },
      },
      runner: null,
    });
  renderSettings("dark", "#ffb000", "/settings/maintenance");
  expect(
    await screen.findByText(/couldn’t measure the caches \(dry run failed\)/i),
  ).toBeInTheDocument();
  const prune = screen.getByRole("heading", { name: "Prune" }).closest("section")!;
  await userEvent.click(within(prune).getByRole("button", { name: "Refresh the cache measurements" }));
  expect(await screen.findByText("Nothing to prune right now.")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: /prune selected \(1\)/i }),
  ).toBeDisabled();
});

// ---- session list order (#506) ----

test("the session-list order radios default to Recent activity (#506)", async () => {
  renderSettings("dark", "#ffb000", "/settings/session-defaults");
  expect(
    await screen.findByRole("radio", { name: /Recent activity/ }),
  ).toHaveAttribute("aria-checked", "true");
  expect(screen.getByRole("radio", { name: /Creation date/ })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await flushFetches();
});

test("picking Creation date persists session_list_order via setPrefs (#506)", async () => {
  renderSettings("dark", "#ffb000", "/settings/session-defaults");
  await userEvent.click(
    await screen.findByRole("radio", { name: /Creation date/ }),
  );
  expect(api.setPrefs).toHaveBeenCalledWith({
    session_list_order: "created_at",
  });
  // Optimistic: the chosen card flips immediately.
  expect(screen.getByRole("radio", { name: /Creation date/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await flushFetches();
});

test("a failed session_list_order save rolls back the selection (#506)", async () => {
  vi.mocked(api.setPrefs).mockRejectedValueOnce(new Error("nope"));
  renderSettings("dark", "#ffb000", "/settings/session-defaults");
  await userEvent.click(
    await screen.findByRole("radio", { name: /Creation date/ }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole("radio", { name: /Recent activity/ }),
    ).toHaveAttribute("aria-checked", "true"),
  );
  await flushFetches();
});

// #548: the sidebar list re-sorts by watching the shared config's order, so the Settings
// radio must refresh the config after a successful save — and must NOT on a failed one.
test("a session_list_order save refreshes the shared config (#548)", async () => {
  const refresh = vi.fn();
  render(
    <MemoryRouter initialEntries={["/settings/session-defaults"]}>
      <ThemeCtx.Provider value={{ theme: "dark", choice: "dark", setTheme: vi.fn() }}>
        <AccentCtx.Provider value={{ accent: "#ffb000", setAccent: vi.fn() }}>
          <ConfigRefreshCtx.Provider value={refresh}>
            <OverviewPrefsProvider>
              <Routes>
                <Route path="/settings/:tab" element={<Settings />} />
              </Routes>
            </OverviewPrefsProvider>
          </ConfigRefreshCtx.Provider>
        </AccentCtx.Provider>
      </ThemeCtx.Provider>
    </MemoryRouter>,
  );
  await userEvent.click(
    await screen.findByRole("radio", { name: /Creation date/ }),
  );
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  await flushFetches();
});

test("a failed session_list_order save does NOT refresh the config (#548)", async () => {
  const refresh = vi.fn();
  vi.mocked(api.setPrefs).mockRejectedValueOnce(new Error("nope"));
  render(
    <MemoryRouter initialEntries={["/settings/session-defaults"]}>
      <ThemeCtx.Provider value={{ theme: "dark", choice: "dark", setTheme: vi.fn() }}>
        <AccentCtx.Provider value={{ accent: "#ffb000", setAccent: vi.fn() }}>
          <ConfigRefreshCtx.Provider value={refresh}>
            <OverviewPrefsProvider>
              <Routes>
                <Route path="/settings/:tab" element={<Settings />} />
              </Routes>
            </OverviewPrefsProvider>
          </ConfigRefreshCtx.Provider>
        </AccentCtx.Provider>
      </ThemeCtx.Provider>
    </MemoryRouter>,
  );
  await userEvent.click(
    await screen.findByRole("radio", { name: /Creation date/ }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole("radio", { name: /Recent activity/ }),
    ).toHaveAttribute("aria-checked", "true"),
  );
  expect(refresh).not.toHaveBeenCalled();
  await flushFetches();
});

test.each([
  ["the stock deck", STOCK_BRAND, "https://docs.battlelabos.com/guide/settings#usage-analytics"],
  [
    "a brand with its own docs",
    {
      ...STOCK_BRAND,
      name: "Northwind Ops",
      attribution: { based_on: true, upstream: "BattleLab" },
      links: { ...STOCK_BRAND.links, docs: "https://help.northwind.example/" },
    },
    "https://help.northwind.example/guide/settings#usage-analytics",
  ],
  [
    "a brand without docs (#2551 W1: absent means hidden)",
    {
      ...STOCK_BRAND,
      name: "Northwind Ops",
      attribution: { based_on: true, upstream: "BattleLab" },
      links: { site: "", docs: "", support: "", source: "https://git.northwind.example/ops" },
    },
    null,
  ],
])("usage analytics: the docs link follows %s", (_n, brand, href) => {
  renderSettings(
    "dark",
    "#ffb000",
    "/settings/analytics",
    "single-user",
    { analytics: UNDECIDED },
    brand,
  );
  expect(analyticsBox()).toBeInTheDocument();
  const link = screen.queryByTestId("analytics-docs");
  if (href === null) expect(link).toBeNull();
  else expect(link).toHaveAttribute("href", href);
});
