/** The flow's one read (#2981 P1a): its pace, a hidden tab, a slow server and a failed refresh. */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { api, ApiError } from "../../lib/api";
import type { AutomationFlow } from "../../types/automationFlow";
import { FLOW_POLL_IDLE_MS, FLOW_POLL_MS, useAutomationFlow } from "./useAutomationFlow";

const read = vi.spyOn(api, "automationFlow");
const answer = (outcome?: string) =>
  ({ run: outcome === undefined ? null : { id: "r1", state: "done", outcome } }) as unknown as AutomationFlow;
let hidden = false;
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  read.mockReset();
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
});
afterEach(() => vi.useRealTimers());

test("a run in progress is read every 2 s, a finished one every 30 s", async () => {
  read.mockResolvedValue(answer("started"));
  renderHook(() => useAutomationFlow("a1", "r1"));
  await tick(0);
  await tick(FLOW_POLL_MS);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValue(answer("ok"));
  await tick(FLOW_POLL_MS);
  expect(read).toHaveBeenCalledTimes(3);
  await tick(FLOW_POLL_IDLE_MS - 1);
  expect(read).toHaveBeenCalledTimes(3);
  await tick(1);
  expect(read).toHaveBeenCalledTimes(4);
});

test("a hidden tab is not read, and catches up when it is shown", async () => {
  read.mockResolvedValue(answer("started"));
  renderHook(() => useAutomationFlow("a1", "r1"));
  await tick(0);
  hidden = true;
  await tick(10 * FLOW_POLL_MS);
  expect(read).toHaveBeenCalledTimes(1);
  hidden = false;
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  expect(read).toHaveBeenCalledTimes(2);
});

test("a slow server is never asked twice at once", async () => {
  read.mockReturnValue(new Promise(() => {}));
  renderHook(() => useAutomationFlow("a1", null));
  await tick(5 * FLOW_POLL_IDLE_MS);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a failed refresh keeps the picture and says so; another run starts empty", async () => {
  read.mockResolvedValueOnce(answer("started"));
  const { result, rerender } = renderHook(({ run }) => useAutomationFlow("a1", run), { initialProps: { run: "r1" } });
  await tick(0);
  read.mockRejectedValue(new Error("offline"));
  await tick(FLOW_POLL_MS);
  expect(result.current.flow).not.toBeNull();
  expect(result.current.error).toBe("offline");
  // The run was going: it is asked for again at the same pace.
  await tick(FLOW_POLL_MS);
  expect(read).toHaveBeenCalledTimes(3);
  rerender({ run: "r2" });
  expect(result.current.flow).toBeNull();
});

test("something that is gone is not asked for again", async () => {
  read.mockRejectedValue(new ApiError(404, "gone"));
  const { result } = renderHook(() => useAutomationFlow("a1", "r1"));
  await tick(0);
  expect(result.current.missing).toBe(true);
  await tick(5 * FLOW_POLL_IDLE_MS);
  expect(read).toHaveBeenCalledTimes(1);
});
