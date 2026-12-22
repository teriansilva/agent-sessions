/** An API session pane's kept messages read in the language active when they are SHOWN (#2614,
 *  review on #2815): a refused Hand back and a lost Interrupt, rendered by the real components,
 *  follow a language switch while they stay mounted. A background task's state reads in the
 *  active language too (review on #2816), and a state BattleLab doesn't know reads as sent. */
import { I18nProvider } from "@lingui/react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetRoster, setRoster } from "../../app/engineRoster";
import { api } from "../../lib/api";
import { activateLanguage, i18n, resetI18nForTests } from "../../lib/i18n/runtime";
import fixture from "../../test/roster.fixture.json";
import type { EngineInfo, StructuredDriver, StructuredSnapshot, StructuredTurn } from "../../types/api";
import { TaskRow } from "./BackgroundWork";
import { DriverBar } from "./DriverBanner";
import { StructuredPane } from "./StructuredPane";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  return {
    ...actual,
    api: {
      handBackDriver: vi.fn(),
      structuredSnapshot: vi.fn(),
      structuredEvents: vi.fn(),
      structuredSubmit: vi.fn(),
      structuredDecide: vi.fn(),
      structuredInterrupt: vi.fn(),
      structuredStop: vi.fn(),
      structuredStart: vi.fn(),
      structuredEnableBypass: vi.fn(),
      upload: vi.fn(),
      templates: vi.fn(),
      templateVariables: vi.fn(() => Promise.resolve({ variables: [], limits: {} })),
      uploadBlob: vi.fn(() => new Promise(() => {})),
      session: vi.fn(() => new Promise(() => {})),
      agentSessionAccount: vi.fn(() => Promise.resolve({ account: "a-1", label: "Work" })),
      structuredSwitchView: vi.fn(() => new Promise(() => {})),
      structuredSwitch: vi.fn(),
    },
  };
});

const ID = "5b0d2c1e-8f3a-4c7d-9e21-6a4b3c2d1e0f";
const KEY = `codex-api:${ID}`;

const wrap = ({ children }: { children: ReactNode }) => (
  <I18nProvider i18n={i18n}>
    <MemoryRouter>{children}</MemoryRouter>
  </I18nProvider>
);

beforeEach(() => setRoster(fixture.engines as EngineInfo[], []));

afterEach(() => {
  vi.clearAllMocks();
  resetRoster();
  resetI18nForTests();
});

test("a refused Hand back follows a language switch, its fallback reason too", async () => {
  // No words from the server: the reason is this UI's own, kept inside the notice.
  vi.mocked(api.handBackDriver).mockRejectedValue(new Error(""));
  const driver = { who: "commander", generation: 3, can_hand_back: true } as StructuredDriver;
  render(<DriverBar sessionKey={KEY} driver={driver} onChanged={() => undefined} />, { wrapper: wrap });
  await userEvent.click(screen.getByTestId("structured-hand-back"));
  expect(await screen.findByTestId("structured-hand-back-error")).toHaveTextContent("Not handed back: refused.");
  await act(() => activateLanguage("de"));
  expect(screen.getByTestId("structured-hand-back-error")).toHaveTextContent("Nicht zurückgegeben: abgelehnt.");
});

test("a lost Interrupt's error in the pane follows a language switch", async () => {
  const running: StructuredTurn = {
    turn_id: crypto.randomUUID(),
    operation_id: "",
    state: "running",
    text: "hello",
    reply: "working",
    text_truncated: false,
    reply_truncated: false,
    reason: null,
    tools: [],
    tools_truncated: false,
  };
  vi.mocked(api.structuredSnapshot).mockResolvedValue({
    session_key: KEY,
    revision: 4,
    event_cursor: 4,
    cwd: "/w",
    state: "running",
    active_turn: running.turn_id,
    model_requested: null,
    model_effective: "gpt-5-codex",
    turns: [running],
    omitted_turns: 0,
    pending_requests: [],
    native: { native_id: "n", worker: "w1", background_active: false },
    read_only: null,
  } as StructuredSnapshot);
  vi.mocked(api.structuredEvents).mockResolvedValue({ session_key: KEY, revision: 4, next_cursor: 4, events: [] });
  // No answer came back: the reason is this UI's own.
  vi.mocked(api.structuredInterrupt).mockRejectedValue(new TypeError("network"));
  render(<StructuredPane engine="codex-api" id={ID} />, { wrapper: wrap });
  await userEvent.click(await screen.findByRole("button", { name: "Interrupt" }));
  expect(await screen.findByTestId("structured-error")).toHaveTextContent("Interrupt not sent: no answer");
  await act(() => activateLanguage("de"));
  expect(screen.getByTestId("structured-error")).toHaveTextContent("Unterbrechen nicht gesendet: keine Antwort");
});

test("a background task's state reads in the active language; an unknown one as sent", async () => {
  const task = (state: string) => ({ task_id: state, state, description: "build", started_at: null, updated_at: null });
  const { rerender } = render(<TaskRow task={task("running")} now={0} />, { wrapper: wrap });
  expect(screen.getByTestId("structured-background-task")).toHaveTextContent("Running");
  await act(() => activateLanguage("de"));
  expect(screen.getByTestId("structured-background-task")).toHaveTextContent("Läuft");
  rerender(<TaskRow task={task("killed")} now={0} />);
  expect(screen.getByTestId("structured-background-task")).toHaveTextContent("Abgebrochen");
  rerender(<TaskRow task={task("waiting_on_input")} now={0} />);
  expect(screen.getByTestId("structured-background-task")).toHaveTextContent("Waiting on input");
});
