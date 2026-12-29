import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetRoster, setRoster } from "../../app/engineRoster";
import { api } from "../../lib/api";
import fixture from "../../test/roster.fixture.json";
import type { EngineInfo, StructuredSnapshot, StructuredTurn } from "../../types/api";
import type { PluginCatalog, PluginGeneration, PluginInstallation } from "../../types/plugins";
import { setupPath } from "../plugins/model";
import { agentPath } from "../../routes/settingsTabs";
import { StructuredPane } from "./StructuredPane";

/** A turn that failed on the agent's login (`remedy: "signin"`) offers Sign in to the console
 *  agent whose login the session uses, read from the roster's `api.source` — and since #2515 it
 *  signs in that session's own login in place, never through the plugin setup wizard. */

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  return {
    ...actual,
    api: {
      structuredSnapshot: vi.fn(),
      structuredEvents: vi.fn(),
      structuredSubmit: vi.fn(),
      templates: vi.fn(),
      templateVariables: vi.fn(() => Promise.resolve({ variables: [], limits: {} })),
      plugins: vi.fn(),
      agentSessionAccount: vi.fn(),
      engineDetail: vi.fn(() => Promise.resolve({ providers: null })),
      session: vi.fn(() => new Promise(() => {})),
    },
  };
});

const ID = "5b0d2c1e-8f3a-4c7d-9e21-6a4b3c2d1e0f";
const ENGINE = fixture.engines.find((e) => e.runtime === "api" && e.api?.source)!;
const SOURCE = fixture.engines.find((e) => e.id === ENGINE.api!.source)!;
const KEY = `${ENGINE.id}:${ID}`;

function turn(over: Partial<StructuredTurn> = {}): StructuredTurn {
  const id = crypto.randomUUID();
  return {
    turn_id: id,
    operation_id: id,
    state: "failed",
    text: "hi",
    reply: "Failed to authenticate: OAuth session expired and could not be refreshed",
    text_truncated: false,
    reply_truncated: false,
    reason: null,
    tools: [],
    tools_truncated: false,
    ...over,
  };
}

function snap(turns: StructuredTurn[], over: Partial<StructuredSnapshot> = {}): StructuredSnapshot {
  return {
    session_key: KEY,
    revision: 4,
    event_cursor: 4,
    cwd: "/w",
    state: "idle",
    active_turn: null,
    model_requested: null,
    model_effective: null,
    turns,
    omitted_turns: 0,
    pending_requests: [],
    native: { native_id: "n", worker: "w1", background_active: false },
    read_only: null,
    ...over,
  };
}

function catalog(row: Partial<PluginInstallation>): PluginCatalog {
  const gen = (id: string) => ({ id }) as unknown as PluginGeneration;
  return {
    plugins: [{ id: SOURCE.id, enabled: true, generations: [gen("g-active"), gen("g-new")], ...row }],
    catalog: [],
    operations: [],
    feed: { state: "ready", sequence: 1, error: null },
  } as unknown as PluginCatalog;
}

function renderPane() {
  return render(
    <MemoryRouter>
      <StructuredPane engine={ENGINE.id} id={ID} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  setRoster(fixture.engines as EngineInfo[], []);
  vi.mocked(api.structuredEvents).mockResolvedValue({ session_key: KEY, revision: 4, next_cursor: 4, events: [] });
  vi.mocked(api.plugins).mockResolvedValue(catalog({ active: "g-active", candidate: "g-active" }));
});

afterEach(() => {
  vi.clearAllMocks();
  resetRoster();
});

test("a sign-in failure signs in the session's own login, in place, with no setup wizard", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snap([turn({ remedy: "signin" })]));
  vi.mocked(api.agentSessionAccount).mockResolvedValue({ account: "a-11111111", label: "Max 2" });
  renderPane();
  const button = await screen.findByRole("button", { name: `Sign in to ${SOURCE.label}` });
  expect(screen.getByTestId("structured-failed")).toHaveTextContent("failed");
  await waitFor(() => expect(button).toBeEnabled());
  expect(api.agentSessionAccount).toHaveBeenCalledWith(SOURCE.id, KEY);
  expect(screen.queryByRole("link", { name: `Sign in to ${SOURCE.label}` })).toBeNull();
  expect(screen.queryByText(/spare copy/)).toBeNull();
  expect(api.plugins).not.toHaveBeenCalled();
});

test("an agent that holds no accounts still offers its setup", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snap([turn({ remedy: "signin" })]));
  vi.mocked(api.agentSessionAccount).mockRejectedValue(new Error("404"));
  renderPane();
  const link = await screen.findByRole("link", { name: `Sign in to ${SOURCE.label}` });
  expect(link).toHaveAttribute("href", setupPath({ plugin: SOURCE.id }));
});

test("an agent whose providers live on its settings page links there (#2591)", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snap([turn({ remedy: "signin" })]));
  vi.mocked(api.agentSessionAccount).mockRejectedValue(new Error("404"));
  vi.mocked(api.engineDetail).mockResolvedValueOnce({ providers: { kind: "opencode2-serve" } } as never);
  renderPane();
  const link = await screen.findByRole("link", { name: `Connect a provider for ${SOURCE.label}` });
  expect(link).toHaveAttribute("href", `${agentPath(SOURCE.id)}#providers`);
  expect(api.engineDetail).toHaveBeenCalledWith(SOURCE.id);
});

test.each([
  ["a failure with no remedy", turn()],
  ["a completed turn", turn({ state: "completed", remedy: "signin" })],
  ["an interrupted turn", turn({ state: "interrupted", remedy: "signin" })],
])("%s offers no Sign in", async (_, t) => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snap([t]));
  renderPane();
  await screen.findByTestId("structured-reply");
  expect(screen.queryByTestId("structured-signin")).toBeNull();
  expect(api.agentSessionAccount).not.toHaveBeenCalled();
});

test("a read-only view offers no Sign in", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(
    snap([turn({ remedy: "signin" })], { read_only: "another tab" }),
  );
  renderPane();
  await screen.findByTestId("structured-failed");
  expect(screen.queryByTestId("structured-signin")).toBeNull();
});
