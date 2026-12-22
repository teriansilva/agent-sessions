/** L1 batch 1 (#2614, #2814): the sidebar, the session pane, the terminal pane, new session and
 *  the app shell render from the catalogs. These pin what an extraction could quietly change and
 *  the area's own tests don't look at: markup inside a message, spaces at a message's edges,
 *  accessible names, plural boundaries, counts past 999 (a count reads as before, with no
 *  grouping separator), and that German actually renders. */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { DriverBadge } from "../../components/sessions/DriverBadge";
import { SessionLimitDialog } from "../../components/sessions/SessionLimitDialog";
import type { SessionCapacity } from "../../types/resources";
import { activateLanguage, resetI18nForTests, t } from "./runtime";

const capacity = vi.fn<() => Promise<SessionCapacity>>();
vi.mock("../api", () => ({ api: { sessionCapacity: () => capacity(), archive: vi.fn() } }));

afterEach(() => resetI18nForTests());

const full = (over: Partial<SessionCapacity> = {}): SessionCapacity => ({
  limit: 4,
  recommended: 4,
  source: "operator",
  readable: true,
  running: 4,
  others: 1,
  sessions: [],
  ...over,
});

const dialog = () =>
  render(
    <MemoryRouter>
      <SessionLimitDialog onClose={() => {}} onRetry={null} />
    </MemoryRouter>,
  );

test("markup inside a message stays an element, with the text around it as before", async () => {
  capacity.mockResolvedValue(full());
  dialog();
  const count = await screen.findByTestId("session-limit-count");
  expect(count.innerHTML).toBe("4 <em>of 4 running</em>");
  expect(screen.getByRole("button", { name: "Close session limit dialog" })).toBeInTheDocument();
  expect(screen.getByTestId("session-limit-others")).toHaveTextContent(
    /^1 more isn't listed here: just started, outside this list's folders, or not answering\. They count as running\.$/,
  );
});

test("plural boundaries read as the ternaries did, and a count past 999 has no separator", () => {
  expect(t("sessions.limit.others", { count: 2, n: "2" })).toMatch(/^2 more aren't listed here:/);
  expect(t("sessions.limit.others", { count: 1234, n: "1234" })).toMatch(/^1234 more aren't listed here:/);
  expect(t("sidebar.filters.count", { count: 1, n: "1" })).toBe("1 filter");
  expect(t("sidebar.filters.count", { count: 2, n: "2" })).toBe("2 filters");
  expect(t("app.screen.sessionCount", { count: 1, n: "1" })).toBe("1 session");
  expect(t("app.screen.sessionCount", { count: 0, n: "0" })).toBe("0 sessions");
  expect(t("app.screen.sessionCount", { count: 1234, n: "1234" })).toBe("1234 sessions");
  expect(t("app.screen.someOfSessions", { shown: 3, count: 1500, n: "1500" })).toBe("3 of 1500 sessions");
  expect(t("terminal.sent.attachments", { count: 1, n: "1" })).toBe("1 attachment");
});

test("spaces at a message's edges survive compilation", () => {
  expect(t("app.screen.lead.shown")).toBe("Shown: ");
  expect(t("app.screen.tail", { place: "the map" })).toBe(" · the map");
  expect(t("newSession.projects.filterPlaceholder")).toBe("Filter projects…  /");
});

test("an accessible name from a message: who drives a session", () => {
  render(<DriverBadge driver={{ who: "hq", task_label: "triage" } as never} />);
  expect(screen.getByTestId("driver-badge")).toHaveAttribute(
    "title",
    "HQ drives this session (triage). Typing in it takes it over.",
  );
});

test("with German active the limit dialog and the driver badge read German", async () => {
  await activateLanguage("de");
  capacity.mockResolvedValue(full({ others: 2 }));
  dialog();
  const count = await screen.findByTestId("session-limit-count");
  expect(count.innerHTML).toBe("4 <em>von 4 laufen</em>");
  expect(screen.getByTestId("session-limit-others")).toHaveTextContent(/^2 weitere sind hier nicht gelistet/);
  render(<DriverBadge driver={{ who: "you" } as never} />);
  expect(screen.getByTestId("driver-badge")).toHaveAttribute("title", "Du steuerst diese Sitzung.");
});
