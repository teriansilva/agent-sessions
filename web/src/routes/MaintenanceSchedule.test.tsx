import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  api,
  ApiError,
  type PruneSchedule,
  type PruneScheduleRun,
} from "../lib/api";
import { PruneCard } from "./MaintenanceCards";

/** Settings → Maintenance → Prune → SCHEDULE (#1042). Off by default; turning it on or widening
 *  it shows EVERYTHING it will then do unattended and saves only with that consent; narrowing and
 *  turning off save at once; LAST RUN never reads a skip or an interruption as success. */

vi.mock("../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return {
    ...actual,
    api: {
      compactInfo: vi.fn(),
      pruneInfo: vi.fn(),
      prune: vi.fn(),
      savePruneSchedule: vi.fn(),
      pruneSchedule: vi.fn(),
    },
  };
});

const NOW = Date.now() / 1000;

function sched(over: Partial<PruneSchedule> = {}): PruneSchedule {
  return {
    enabled: false,
    interval_hours: 24,
    categories: ["stale_sockets"],
    compact: false,
    mission_archive_days: null,
    session_archive_days: null,
    consented_at: null,
    consent_valid: false,
    last_run: null,
    error: null,
    loop_enabled: true,
    effective_enabled: false,
    next_due: null,
    scheduler_error: null,
    ...over,
  };
}

const ON = {
  enabled: true,
  consented_at: NOW - 3600,
  consent_valid: true,
  effective_enabled: true,
  next_due: NOW + 23 * 3600,
};

function mockInfo(schedule: PruneSchedule | undefined) {
  vi.mocked(api.pruneInfo).mockImplementation(async (days?: number) => ({
    sessions:
      days ?? schedule?.session_archive_days
        ? {
            days: (days ?? schedule?.session_archive_days) as number,
            eligible: 95,
            running_skipped: 33,
            unknown_skipped: 0,
            mission_skipped: 4,
          }
        : null,
    categories: {
      stale_sockets: { items: 3, bytes: 0 },
      archived_scrollback: { items: 0, bytes: 0 },
      native_worker_state: { items: 0, bytes: 0 },
    },
    runner: null,
    schedule,
  }));
}

const toggle = () => screen.getByRole("group", { name: "Run automatically" });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.pruneSchedule).mockRejectedValue(new Error("not under test"));
  vi.mocked(api.compactInfo).mockRejectedValue(new Error("no database"));
  vi.mocked(api.savePruneSchedule).mockImplementation(async (settings) => ({
    schedule: sched({ ...settings, ...(settings.enabled ? ON : {}) }),
    runner: null,
  }));
});

test("the schedule is off by default and says when it never ran", async () => {
  mockInfo(sched());
  render(<PruneCard />);
  const group = await screen.findByRole("group", { name: "Run automatically" });
  expect(within(group).getByRole("button", { name: "Off" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(screen.getByTestId("schedule-meta")).toHaveTextContent(
    /Last run \/\/ never/i,
  );
  expect(screen.getByTestId("schedule-meta")).toHaveTextContent(
    /Next \/\/ off/i,
  );
});

test("turning it on lists the full scope and saves only with consent", async () => {
  mockInfo(sched());
  const user = userEvent.setup();
  render(<PruneCard />);
  await screen.findByRole("group", { name: "Run automatically" });
  await user.click(
    screen.getByRole("checkbox", { name: "Ended worker records" }),
  );
  await user.click(
    screen.getByRole("checkbox", {
      name: "Also archive finished missions older than",
    }),
  );
  await user.click(within(toggle()).getByRole("button", { name: "On" }));
  const panel = screen.getByRole("group", { name: /Turn on the schedule\?/ });
  const items = within(panel)
    .getAllByRole("listitem")
    .map((li) => li.textContent);
  expect(items).toEqual([
    "remove stale terminal sockets;",
    "remove ended agent worker records (worker proved stopped, named by no session);",
    expect.stringMatching(/^archive finished missions older than 30 days/),
  ]);
  expect(panel).toHaveTextContent("Every 24 hours");
  expect(api.savePruneSchedule).not.toHaveBeenCalled();
  await user.click(
    within(panel).getByRole("button", { name: "Turn on schedule" }),
  );
  expect(api.savePruneSchedule).toHaveBeenCalledWith(
    {
      enabled: true,
      interval_hours: 24,
      categories: ["stale_sockets", "native_worker_state"],
      compact: false,
      mission_archive_days: 30,
      session_archive_days: null,
    },
    true,
  );
  await screen.findByText("Schedule saved.");
  expect(within(toggle()).getByRole("button", { name: "On" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("cancelling the consent saves nothing", async () => {
  mockInfo(sched());
  const user = userEvent.setup();
  render(<PruneCard />);
  await screen.findByRole("group", { name: "Run automatically" });
  await user.click(within(toggle()).getByRole("button", { name: "On" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(api.savePruneSchedule).not.toHaveBeenCalled();
  expect(within(toggle()).getByRole("button", { name: "Off" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("turning it off saves at once, without a confirmation", async () => {
  mockInfo(sched(ON));
  const user = userEvent.setup();
  render(<PruneCard />);
  await screen.findByRole("group", { name: "Run automatically" });
  await user.click(within(toggle()).getByRole("button", { name: "Off" }));
  expect(api.savePruneSchedule).toHaveBeenCalledWith(
    expect.objectContaining({ enabled: false }),
    false,
  );
  await screen.findByText(/Schedule turned off/);
});

test("while on, a narrowing saves directly and a widening asks first", async () => {
  mockInfo(
    sched({ ...ON, categories: ["stale_sockets", "archived_scrollback"] }),
  );
  const user = userEvent.setup();
  render(<PruneCard />);
  await screen.findByRole("group", { name: "Run automatically" });
  // Narrow: drop a category.
  await user.click(
    screen.getByRole("checkbox", { name: "Archived scrollback" }),
  );
  await user.click(screen.getByRole("button", { name: "Save schedule" }));
  expect(api.savePruneSchedule).toHaveBeenLastCalledWith(
    expect.objectContaining({ categories: ["stale_sockets"] }),
    false,
  );
  await screen.findByText("Schedule saved.");
  // Widen: turn compaction on → the consent opens, naming the compaction side effect.
  await user.click(
    screen.getByRole("checkbox", { name: /Compact the OpenCode database/ }),
  );
  await user.click(screen.getByRole("button", { name: "Save schedule" }));
  const panel = screen.getByRole("group", { name: /Widen the schedule\?/ });
  expect(panel).toHaveTextContent(
    /new OpenCode sessions can’t start while it runs/,
  );
  expect(api.savePruneSchedule).toHaveBeenCalledTimes(1);
  await user.click(
    within(panel).getByRole("button", { name: "Confirm schedule" }),
  );
  expect(api.savePruneSchedule).toHaveBeenLastCalledWith(
    expect.objectContaining({ compact: true }),
    true,
  );
});

test("a server that asks for consent reopens the confirmation instead of failing silently", async () => {
  mockInfo(sched(ON));
  vi.mocked(api.savePruneSchedule).mockRejectedValueOnce(
    new ApiError(422, "Confirm", { detail: "Confirm", consent_required: true }),
  );
  const user = userEvent.setup();
  render(<PruneCard />);
  await screen.findByRole("group", { name: "Run automatically" });
  await user.clear(
    screen.getByRole("spinbutton", { name: "Run the schedule every N hours" }),
  );
  await user.type(
    screen.getByRole("spinbutton", { name: "Run the schedule every N hours" }),
    "48",
  );
  await user.click(screen.getByRole("button", { name: "Save schedule" }));
  await screen.findByRole("group", { name: /Widen the schedule\?/ });
  expect(screen.getByText(/changed meanwhile/)).toBeInTheDocument();
});

test("an out-of-range interval blocks saving", async () => {
  mockInfo(sched(ON));
  const user = userEvent.setup();
  render(<PruneCard />);
  const input = await screen.findByRole("spinbutton", {
    name: "Run the schedule every N hours",
  });
  await user.clear(input);
  await user.type(input, "200");
  expect(screen.getByRole("button", { name: "Save schedule" })).toBeDisabled();
  expect(screen.getByText(/Use whole numbers/)).toBeInTheDocument();
});

test("re-enabling an overdue schedule says the next run can begin within a minute", async () => {
  const run: PruneScheduleRun = {
    id: "r1",
    state: "done",
    started_at: NOW - 30 * 3600,
    finished_at: NOW - 30 * 3600 + 60,
    scope: {
      enabled: true,
      interval_hours: 24,
      categories: ["stale_sockets"],
      compact: false,
      mission_archive_days: null,
    },
    steps: {
      caches: {
        state: "done",
        result: {
          removed: 4,
          bytes_freed: 0,
          skipped: [],
          failed: [],
          failed_total: 0,
        },
      },
      missions: { state: "not_selected" },
      compact: { state: "not_selected" },
    },
  };
  mockInfo(sched({ last_run: run }));
  const user = userEvent.setup();
  render(<PruneCard />);
  await screen.findByRole("group", { name: "Run automatically" });
  await user.click(within(toggle()).getByRole("button", { name: "On" }));
  expect(
    screen.getByText(/The next run can begin within a minute/),
  ).toBeInTheDocument();
});

test("the kill switch, a stored error and an unconfirmed scope are each said plainly", async () => {
  mockInfo(
    sched({
      ...ON,
      loop_enabled: false,
      effective_enabled: false,
      next_due: null,
    }),
  );
  const { unmount } = render(<PruneCard />);
  await screen.findByText(/AGENT_SESSIONS_PRUNE_LOOP=0/);
  expect(screen.getByTestId("schedule-meta")).toHaveTextContent(/Next \/\/ —/);
  unmount();
  mockInfo(
    sched({
      ...ON,
      consent_valid: false,
      effective_enabled: false,
      next_due: null,
    }),
  );
  render(<PruneCard />);
  await screen.findByText(/wider than what you confirmed/);
});

test("LAST RUN names skips, interruptions and steps that never started — never a success", async () => {
  const run: PruneScheduleRun = {
    id: "r2",
    state: "interrupted",
    started_at: NOW - 3600,
    finished_at: NOW - 3500,
    scope: {
      enabled: true,
      interval_hours: 24,
      categories: ["stale_sockets"],
      compact: true,
      mission_archive_days: 30,
    },
    steps: {
      caches: {
        state: "done",
        result: {
          removed: 2,
          bytes_freed: 2048,
          skipped: [
            {
              category: "stale_sockets",
              reason: "a live session holds its lock",
              count: 1,
            },
          ],
          failed: [],
          failed_total: 0,
        },
      },
      missions: {
        state: "interrupted",
        detail: "Its outcome was not recorded.",
      },
      compact: { state: "not_started" },
    },
  };
  mockInfo(sched({ ...ON, last_run: run }));
  render(<PruneCard />);
  await screen.findByText("Removed 2 items (2.0 KB freed).");
  expect(
    screen.getByText(
      /Skipped 1 \(Stale terminal sockets\): a live session holds its lock/,
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByText(/Mission archival was cut short/),
  ).toBeInTheDocument();
  expect(screen.getByText("Compaction did not start.")).toBeInTheDocument();
  expect(screen.getByText(/Nothing was rolled back/)).toBeInTheDocument();
  expect(screen.getByTestId("schedule-meta")).toHaveTextContent(/interrupted/);
});

test("a compaction skipped for a reason shows the reason", async () => {
  const run: PruneScheduleRun = {
    id: "r3",
    state: "done",
    started_at: NOW - 3600,
    finished_at: NOW - 3500,
    scope: {
      enabled: true,
      interval_hours: 24,
      categories: [],
      compact: true,
      mission_archive_days: null,
    },
    steps: {
      caches: { state: "not_selected" },
      missions: { state: "not_selected" },
      compact: {
        state: "skipped",
        result: {
          state: "refused",
          blockers: [
            { code: "holders", detail: "2 processes have the database open." },
          ],
        },
      },
    },
  };
  mockInfo(sched({ ...ON, last_run: run }));
  render(<PruneCard />);
  await screen.findByText(
    "Compaction skipped: 2 processes have the database open.",
  );
});

test("an unreadable schedule offers no controls", async () => {
  mockInfo({ unreadable: true, detail: "x" } as unknown as PruneSchedule);
  render(<PruneCard />);
  await screen.findByText(/Couldn’t read the schedule/);
  expect(screen.queryByRole("group", { name: "Run automatically" })).toBeNull();
  await waitFor(() => expect(api.savePruneSchedule).not.toHaveBeenCalled());
});

// ---- the open card follows an unattended run (Hermes on PR #2461, review 9298/9309) ----------

afterEach(() => {
  vi.useRealTimers();
});

/** Only the intervals are faked: promises, userEvent and RTL's waits stay real. */
function fakeIntervals() {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
}

async function tick(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

function compactRun(
  id: string,
  state: PruneScheduleRun["state"],
  compact: PruneScheduleRun["steps"]["compact"],
): PruneScheduleRun {
  return {
    id,
    state,
    started_at: NOW - 60,
    finished_at: state === "running" ? null : NOW,
    scope: {
      enabled: true,
      interval_hours: 24,
      categories: [],
      compact: true,
      mission_archive_days: null,
    },
    steps: {
      caches: { state: "not_selected" },
      missions: { state: "not_selected" },
      compact,
    },
  };
}

test("an idle open card discovers a scheduled run, follows it, and shows how it ended", async () => {
  fakeIntervals();
  mockInfo(sched({ ...ON, next_due: NOW - 5 }));
  const running = compactRun("r9", "running", { state: "running" });
  const done = compactRun("r9", "done", {
    state: "done",
    result: { state: "done", vacuum: "done", checkpoint: "done", bytes_freed: 2048 },
  });
  vi.mocked(api.pruneSchedule)
    .mockResolvedValueOnce({
      schedule: sched({ ...ON, next_due: NOW + 24 * 3600, last_run: running }),
      runner: { job: "schedule", started_at: NOW - 60 },
    })
    .mockResolvedValue({
      schedule: sched({ ...ON, next_due: NOW + 24 * 3600, last_run: done }),
      runner: null,
    });
  render(<PruneCard />);
  const meta = await screen.findByTestId("schedule-meta");
  expect(meta).toHaveTextContent(/Last run \/\/ never/);
  expect(meta).toHaveTextContent(/Next \/\/ Due now/);
  expect(api.pruneInfo).toHaveBeenCalledTimes(1);
  // What a full read says from here on (the measurements' re-read after the run).
  mockInfo(sched({ ...ON, next_due: NOW + 24 * 3600, last_run: done }));

  await tick(30_000); // the idle refresh finds the run
  await waitFor(() => expect(meta).toHaveTextContent(/· running/));
  expect(meta).toHaveTextContent(/Next \/\/ after this run/);
  expect(screen.getByText(/A maintenance job is running \(the schedule\)/)).toBeInTheDocument();
  // The busy refresh is the light read: no measurement while it runs.
  expect(api.pruneInfo).toHaveBeenCalledTimes(1);

  await tick(3_000); // the busy refresh sees it end
  await waitFor(() => expect(meta).toHaveTextContent(/· done/));
  expect(meta).toHaveTextContent(/Next \/\/ in 24 h/);
  expect(screen.getByText("WAL checkpoint completed.")).toBeInTheDocument();
  // ...and the measurements are re-read once, now that the job changed them.
  await waitFor(() => expect(api.pruneInfo).toHaveBeenCalledTimes(2));
  expect(screen.queryByText(/A maintenance job is running/)).toBeNull();
});

test("a failed refresh says so, the next one recovers, and an unsaved edit survives both", async () => {
  fakeIntervals();
  mockInfo(sched(ON));
  vi.mocked(api.pruneSchedule)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ schedule: sched(ON), runner: null });
  const user = userEvent.setup();
  render(<PruneCard />);
  const input = await screen.findByRole("spinbutton", {
    name: "Run the schedule every N hours",
  });
  await user.clear(input);
  await user.type(input, "12");

  await tick(30_000);
  await screen.findByText(/Couldn’t read the schedule/);
  expect(screen.queryByRole("button", { name: "Save schedule" })).toBeNull();

  await tick(30_000);
  const again = await screen.findByRole("spinbutton", {
    name: "Run the schedule every N hours",
  });
  expect(again).toHaveValue(12);
  expect(screen.getByRole("button", { name: "Save schedule" })).toBeEnabled();
});

test.each([
  ["failed", null, "Reclaimed space could not be measured."],
  ["deferred", 1048576, "1.0 MB reclaimed."],
])(
  "LAST RUN keeps a committed VACUUM and a %s checkpoint apart",
  async (checkpoint, freed, bytes) => {
    const run = compactRun("r4", "done", {
      state: "done",
      result: { state: "done", vacuum: "done", checkpoint, bytes_freed: freed },
    });
    mockInfo(sched({ ...ON, last_run: run }));
    render(<PruneCard />);
    await screen.findByText(`Compaction completed. ${bytes}`);
    expect(
      screen.getByText(
        `WAL checkpoint ${checkpoint}. Compaction remains complete; the WAL may shrink after a later successful truncating checkpoint.`,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Compacted the database/)).toBeNull();
  },
);

test("a done compaction whose checkpoint outcome was not recorded says it is unknown", async () => {
  const run = compactRun("r5", "done", {
    state: "done",
    result: { state: "done", vacuum: "done" },
  });
  mockInfo(sched({ ...ON, last_run: run }));
  render(<PruneCard />);
  await screen.findByText("Compaction completed. Reclaimed space could not be measured.");
  expect(
    screen.getByText("The WAL checkpoint’s outcome is unknown. Compaction remains complete."),
  ).toBeInTheDocument();
});

test("idle-session archival (#2415): its dry run follows the age, and the consent names it", async () => {
  mockInfo(sched());
  const user = userEvent.setup();
  render(<PruneCard />);
  await screen.findByRole("group", { name: "Run automatically" });
  await user.click(screen.getByRole("checkbox", { name: "Also archive sessions idle for" }));
  await waitFor(() => expect(api.pruneInfo).toHaveBeenCalledWith(30));
  await screen.findByText("Dry run // 95 eligible · 33 running, skipped · 4 in missions, skipped");
  expect(screen.getByText(/Only sessions with nothing running/)).toBeInTheDocument();
  await user.click(within(toggle()).getByRole("button", { name: "On" }));
  const panel = screen.getByRole("group", { name: /Turn on the schedule\?/ });
  expect(panel).toHaveTextContent(
    /archive sessions idle for 30 days that have nothing running .* skipped, never stopped/,
  );
  await user.click(within(panel).getByRole("button", { name: "Turn on schedule" }));
  expect(api.savePruneSchedule).toHaveBeenCalledWith(
    expect.objectContaining({ session_archive_days: 30 }),
    true,
  );
});

test("lowering the idle age while on asks for consent; raising it does not (#2415)", async () => {
  mockInfo(sched({ ...ON, session_archive_days: 30 }));
  const user = userEvent.setup();
  render(<PruneCard />);
  const input = await screen.findByRole("spinbutton", {
    name: "Scheduled idle-session archival age in days",
  });
  await user.clear(input);
  await user.type(input, "60");
  await user.click(screen.getByRole("button", { name: "Save schedule" }));
  expect(api.savePruneSchedule).toHaveBeenLastCalledWith(
    expect.objectContaining({ session_archive_days: 60 }),
    false,
  );
  await screen.findByText("Schedule saved.");
  const again = screen.getByRole("spinbutton", {
    name: "Scheduled idle-session archival age in days",
  });
  await user.clear(again);
  await user.type(again, "7");
  await user.click(screen.getByRole("button", { name: "Save schedule" }));
  expect(screen.getByRole("group", { name: /Widen the schedule\?/ })).toBeInTheDocument();
  expect(api.savePruneSchedule).toHaveBeenCalledTimes(1);
});

test("LAST RUN reports archived idle sessions and each skip reason (#2415)", async () => {
  const run: PruneScheduleRun = {
    id: "r4",
    state: "done",
    started_at: NOW - 3600,
    finished_at: NOW - 3500,
    scope: {
      enabled: true,
      interval_hours: 24,
      categories: [],
      compact: false,
      mission_archive_days: null,
      session_archive_days: 30,
    },
    steps: {
      caches: { state: "not_selected" },
      missions: { state: "not_selected" },
      sessions: {
        state: "done",
        result: {
          archived: 41,
          skipped: [
            { code: "running", reason: "something of it is still running", count: 3 },
            { code: "mission", reason: "a mission holds it", count: 1 },
          ],
          failed: [],
        },
      },
      compact: { state: "not_selected" },
    },
  };
  mockInfo(sched({ ...ON, session_archive_days: 30, last_run: run }));
  render(<PruneCard />);
  await screen.findByText("Archived 41 idle sessions.");
  expect(screen.getByText("Skipped 3 sessions: something of it is still running.")).toBeInTheDocument();
  expect(screen.getByText("Skipped 1 session: a mission holds it.")).toBeInTheDocument();
});
