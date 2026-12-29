/** The Automations list's Project filter keeps its choice across a language switch (#2614, review
 *  on #2837). The filter used to select by the target's words, which are translated ("your
 *  notifications" for a Tell HQ automation): chosen in English, it matched nothing once German
 *  was active and the list was read again. It now selects by a language-independent key and only
 *  shows the words, so the same rows stay listed and the option reads in the new language. */
import { I18nProvider } from "@lingui/react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { activateLanguage, i18n, resetI18nForTests } from "../lib/i18n/runtime";
import type { Automation, AutomationList } from "../types/automations";

const now = Math.floor(Date.now() / 1000);
const DAY = 86_400;

function automation(id: string, name: string, action: unknown): Automation {
  return {
    id,
    name,
    trigger: { kind: "schedule", cadence: { kind: "daily", time: "03:00" }, tz: "UTC" },
    action,
    policy: { concurrency: "skip", max_concurrent: 1, max_runs_per_day: 48, pause_after_failures: 3, expires_at: null },
    revision: 1,
    state: "enabled",
    enabled: true,
    paused: false,
    paused_reason: "",
    needs_reapproval: false,
    reapproval_reason: "",
    consented_at: now - DAY,
    consented_scope: { version: 1 },
    scope: { version: 1 },
    scope_digest: "digest-1",
    scope_lines: [],
    consecutive_failures: 0,
    check_note: "",
    next_run: { slot: "tomorrow", at: now + 9 * 3600 },
    last_run: null,
    stats: { ok: 0, failed: 0, skipped: 0, pending: 0, runs: 0, success_rate: null },
    strip: [],
    webhook: null,
    created_at: now - 20 * DAY,
    updated_at: now - DAY,
  } as unknown as Automation;
}

const ROWS = [
  automation("a1", "Morning digest", { kind: "tell_hq", message: { text: "Good morning" } }),
  automation("a2", "Nightly audit", {
    kind: "start_session",
    folder: "/repo/web",
    message: { text: "Audit" },
    engine: "claude",
  }),
];

const list = (): AutomationList =>
  ({ automations: ROWS, loop: { enabled: true }, queue: [] }) as unknown as AutomationList;

// The list's read, held by the test: `refresh()` hands the page a new list object, as a reload does.
let data: AutomationList = list();
const reload = vi.fn();
vi.mock("../components/automations/useAutomations", async (orig) => ({
  ...(await orig<typeof import("../components/automations/useAutomations")>()),
  useAutomations: () => ({ data, loadedAt: now, error: null, loading: false, reload, applyRow: vi.fn() }),
  useProjects: () => [],
  useNowS: () => now,
}));

const { default: Automations } = await import("./Automations");

const wrap = ({ children }: { children: ReactNode }) => (
  <I18nProvider i18n={i18n}>
    <MemoryRouter>{children}</MemoryRouter>
  </I18nProvider>
);

afterEach(() => resetI18nForTests());

test("a target chosen in English stays chosen in German, and the list read again still shows its row", async () => {
  const view = render(<Automations />, { wrapper: wrap });
  const filter = () => screen.getByRole("combobox", { name: "Project" });
  await userEvent.selectOptions(filter(), "your notifications");
  const table = () => screen.getByRole("list", { name: /automations/i });
  expect(within(table()).getByText("Morning digest")).toBeInTheDocument();
  expect(within(table()).queryByText("Nightly audit")).toBeNull();

  await act(() => activateLanguage("de"));
  data = list();
  view.rerender(<Automations />);

  const chosen = (screen.getByRole("combobox", { name: "Projekt" }) as HTMLSelectElement).selectedOptions[0];
  expect(chosen.textContent).toBe("deine Benachrichtigungen");
  const tableDe = screen.getByRole("list", { name: /automationen/i });
  expect(within(tableDe).getByText("Morning digest")).toBeInTheDocument();
  expect(within(tableDe).queryByText("Nightly audit")).toBeNull();
});
