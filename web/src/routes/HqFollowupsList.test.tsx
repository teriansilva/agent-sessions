import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { ApiError, api } from "../lib/api";
import type { HqFollowup, HqFollowups } from "../types/hq";
import { HqFollowupsList } from "./HqFollowupsList";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, api: { hqFollowups: vi.fn(), cancelHqFollowup: vi.fn() } };
});

const row = (over: Partial<HqFollowup> = {}): HqFollowup => ({
  id: "fu_0123456789ab",
  title: "Check the deploy",
  why: "The run was still queued.",
  next_look: 1_900_000_000,
  repeat: null,
  late: false,
  projects: ["p1"],
  cid: "c_1",
  tainted: false,
  last: null,
  looking: false,
  revision: 3,
  created_at: 1_899_000_000,
  ...over,
});

const doc = (followups: HqFollowup[], over: Partial<HqFollowups> = {}): HqFollowups => ({
  unreadable: false,
  open_max: 50,
  followups,
  ...over,
});

async function show(on = true) {
  // Under StrictMode, as in the app's development build: a replayed effect must not drop reads.
  render(
    <StrictMode>
      <MemoryRouter>
        <HqFollowupsList on={on} names={new Map([["p1", "Website"]])} />
      </MemoryRouter>
    </StrictMode>,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.mocked(api.hqFollowups).mockReset();
  vi.mocked(api.cancelHqFollowup).mockReset();
});

test("lists each open follow-up with HQ's note, its project and its count (#2792)", async () => {
  vi.mocked(api.hqFollowups).mockResolvedValue(doc([row({ tainted: true })]));
  await show();
  expect(screen.getByText("Check the deploy")).toBeInTheDocument();
  expect(screen.getByText("The run was still queued.")).toBeInTheDocument();
  expect(screen.getByText("AFTER UNTRUSTED TEXT")).toBeInTheDocument();
  expect(screen.getByText(/Website/)).toBeInTheDocument();
  expect(screen.getByText("1 open of 50")).toBeInTheDocument();
  expect(screen.queryByTestId("hq-followups-paused")).toBeNull();
});

test("a follow-up without a next look says why, and the paused note shows while off", async () => {
  vi.mocked(api.hqFollowups).mockResolvedValue(
    doc([row({ next_look: null, last: { outcome: "interrupted", at: 1_899_500_000 } })]),
  );
  await show(false);
  expect(screen.getByTestId("hq-followup-state").textContent).toMatch(/interrupted/);
  expect(screen.getByTestId("hq-followups-paused")).toBeInTheDocument();
});

test("Cancel sends the revision it read; a 409 says it changed and reads again", async () => {
  vi.mocked(api.hqFollowups).mockResolvedValue(doc([row()]));
  vi.mocked(api.cancelHqFollowup).mockRejectedValue(new ApiError(409, "changed"));
  await show();
  const reads = vi.mocked(api.hqFollowups).mock.calls.length;
  await act(async () => {
    fireEvent.click(screen.getByTestId("hq-followup-cancel"));
  });
  expect(api.cancelHqFollowup).toHaveBeenCalledWith("fu_0123456789ab", 3);
  expect(screen.getByRole("alert").textContent).toMatch(/changed meanwhile/);
  expect(vi.mocked(api.hqFollowups).mock.calls.length).toBe(reads + 1);
});

test("an unreadable list says nothing runs, and offers Retry", async () => {
  vi.mocked(api.hqFollowups).mockResolvedValue(doc([], { unreadable: true }));
  await show();
  expect(screen.getByTestId("hq-followups-unreadable")).toBeInTheDocument();
  expect(screen.queryByTestId("hq-followups-empty")).toBeNull();
});

test("no follow-ups reads as empty", async () => {
  vi.mocked(api.hqFollowups).mockResolvedValue(doc([]));
  await show();
  expect(screen.getByTestId("hq-followups-empty")).toBeInTheDocument();
});

test("a repeating follow-up says when it repeats; a one-shot says Once", async () => {
  vi.mocked(api.hqFollowups).mockResolvedValue(
    doc([
      row({ id: "fu_aaaaaaaaaaaa", repeat: { weekdays: ["mon", "thu"], at: "09:00" } }),
      row({ id: "fu_bbbbbbbbbbbb", repeat: { every_days: 3, at: "07:30" } }),
      row({ id: "fu_cccccccccccc" }),
    ]),
  );
  await show();
  expect(screen.getByTestId("hq-followup-fu_aaaaaaaaaaaa").textContent).toMatch(
    /Every Mon, Thu at 09:00/,
  );
  expect(screen.getByTestId("hq-followup-fu_bbbbbbbbbbbb").textContent).toMatch(
    /Every 3 days at 07:30/,
  );
  expect(screen.getByTestId("hq-followup-fu_cccccccccccc").textContent).toMatch(/· Once/);
});
