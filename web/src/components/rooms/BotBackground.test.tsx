import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { api } from "../../lib/api";
import type { StructuredSnapshot } from "../../types/api";
import { BotBackground } from "./BotBackground";
import { BACKGROUND_READ_MS } from "./roomModel";

vi.mock("../../lib/api", async (orig) => {
  const real = await orig<typeof import("../../lib/api")>();
  return { ...real, api: { ...real.api, structuredSnapshot: vi.fn() } };
});

const KEY = "claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001";
const snap = (tasks: number): StructuredSnapshot =>
  ({
    session_key: KEY,
    state: "idle",
    active_turn: null,
    turns: [],
    pending_requests: [],
    native: {
      native_id: "n",
      worker: "w1",
      background_active: tasks > 0,
      background_tasks: Array.from({ length: tasks }, (_, i) => ({
        task_id: `t${i}`,
        state: "running",
        source: "engine",
        description: "npm run watch",
        started_at: 1,
        updated_at: 1,
      })),
    },
  }) as unknown as StructuredSnapshot;

const show = (onNone = vi.fn()) => {
  const view = render(
    <MemoryRouter>
      <BotBackground sessionKey={KEY} onNone={onNone} />
    </MemoryRouter>,
  );
  return { onNone, ...view };
};
const settle = () => act(async () => void (await Promise.resolve()));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api.structuredSnapshot).mockReset();
});
afterEach(() => vi.useRealTimers());

test("reads once at once, then every 15 s, and shows the session's background work", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snap(1));
  const { onNone } = show();
  await settle();
  expect(api.structuredSnapshot).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("room-bot-background")).toHaveTextContent("npm run watch");
  expect(screen.getByRole("link", { name: "Open its session" })).toBeInTheDocument();
  await act(async () => void (await vi.advanceTimersByTimeAsync(BACKGROUND_READ_MS - 1)));
  expect(api.structuredSnapshot).toHaveBeenCalledTimes(1);
  await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
  expect(api.structuredSnapshot).toHaveBeenCalledTimes(2);
  expect(onNone).not.toHaveBeenCalled();
});

test("a read that reports none releases the session and reads no more", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValueOnce(snap(1)).mockResolvedValue(snap(0));
  const { onNone } = show();
  await settle();
  await act(async () => void (await vi.advanceTimersByTimeAsync(BACKGROUND_READ_MS)));
  expect(onNone).toHaveBeenCalledTimes(1);
  await act(async () => void (await vi.advanceTimersByTimeAsync(BACKGROUND_READ_MS * 3)));
  expect(api.structuredSnapshot).toHaveBeenCalledTimes(2);
});

test("an unreadable session is not 'none': it is read again at the same pace", async () => {
  vi.mocked(api.structuredSnapshot).mockRejectedValueOnce(new Error("503")).mockResolvedValue(snap(1));
  const { onNone } = show();
  await settle();
  expect(screen.queryByTestId("room-bot-background")).toBeNull();
  await act(async () => void (await vi.advanceTimersByTimeAsync(BACKGROUND_READ_MS)));
  expect(api.structuredSnapshot).toHaveBeenCalledTimes(2);
  expect(onNone).not.toHaveBeenCalled();
  expect(screen.getByTestId("room-bot-background")).toBeInTheDocument();
});

test("never two reads in flight, and leaving aborts the one that is", async () => {
  let signal: AbortSignal | undefined;
  vi.mocked(api.structuredSnapshot).mockImplementation((_key, s) => {
    signal = s;
    return new Promise(() => {}); // a read that never answers
  });
  const { unmount } = show();
  await act(async () => void (await vi.advanceTimersByTimeAsync(BACKGROUND_READ_MS * 4)));
  expect(api.structuredSnapshot).toHaveBeenCalledTimes(1);
  expect(signal?.aborted).toBe(false);
  unmount();
  expect(signal?.aborted).toBe(true);
  await act(async () => void (await vi.advanceTimersByTimeAsync(BACKGROUND_READ_MS * 2)));
  expect(api.structuredSnapshot).toHaveBeenCalledTimes(1);
});
