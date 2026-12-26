import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import { recapSteps, useSessionBrief, type BriefInput } from "./useSessionBrief";

// #2567: the brief's data/review lifecycle, shared by the brief modal and the long-lived
// Properties → Session tab.

afterEach(() => vi.restoreAllMocks());

const review = (over: Partial<{ ai_summary: string; ai_recap: string; reviewed_at: number }> = {}) => ({
  id: "claude-api:x",
  ai_summary: "local summary",
  ai_recap: "a\nb",
  intervention_required: false,
  intervention_reason: "",
  reviewed_at: 200,
  ...over,
});

function hook(sessionId: string, input: BriefInput) {
  return renderHook(({ id, inp }: { id: string; inp: BriefInput }) => useSessionBrief(id, inp), {
    initialProps: { id: sessionId, inp: input },
  });
}

test("a row that arrives late is taken up (the brief opened before the lookup landed)", () => {
  const { result, rerender } = hook("k1", {});
  expect(result.current.state.summary).toBe("");
  rerender({ id: "k1", inp: { summary: "from the row", reviewedAt: 100 } });
  expect(result.current.state.summary).toBe("from the row");
});

test("after a local Review now, the same-or-older row does not overwrite it; a later review does", async () => {
  vi.spyOn(api, "reviewNow").mockResolvedValue(review({ reviewed_at: 200 }));
  const { result, rerender } = hook("k1", { summary: "row", reviewedAt: 100 });
  await act(() => result.current.reviewNow());
  expect(result.current.state.summary).toBe("local summary");
  // The store catches up with the same review (same reviewed_at): still the local one.
  rerender({ id: "k1", inp: { summary: "row catching up", reviewedAt: 200 } });
  expect(result.current.state.summary).toBe("local summary");
  // An older row (a stale poll): ignored.
  rerender({ id: "k1", inp: { summary: "stale", reviewedAt: 150 } });
  expect(result.current.state.summary).toBe("local summary");
  // A newer review elsewhere: it takes over again.
  rerender({ id: "k1", inp: { summary: "newer elsewhere", reviewedAt: 300 } });
  expect(result.current.state.summary).toBe("newer elsewhere");
  rerender({ id: "k1", inp: { summary: "and it keeps following", reviewedAt: 300 } });
  expect(result.current.state.summary).toBe("and it keeps following");
});

test("switching sessions starts over, and a late answer for the previous session is dropped", async () => {
  let settle: (v: ReturnType<typeof review>) => void = () => {};
  vi.spyOn(api, "reviewNow").mockImplementation(
    () => new Promise((resolve) => (settle = resolve)),
  );
  const { result, rerender } = hook("k1", { summary: "one", reviewedAt: 1 });
  let pending: Promise<void> = Promise.resolve();
  act(() => {
    pending = result.current.reviewNow();
  });
  expect(result.current.reviewing).toBe(true);
  rerender({ id: "k2", inp: { summary: "two", reviewedAt: 1 } });
  expect(result.current.state.summary).toBe("two");
  expect(result.current.reviewing).toBe(false);
  await act(async () => {
    settle(review({ ai_summary: "late answer for k1", reviewed_at: 999 }));
    await pending;
  });
  expect(result.current.state.summary).toBe("two");
  expect(result.current.error).toBeNull();
});

/** Deferred review answers, settled by the test in any order. */
function deferredReviews() {
  const pending: { id: string; settle: (v: ReturnType<typeof review>) => void }[] = [];
  vi.spyOn(api, "reviewNow").mockImplementation(
    (id: string) => new Promise((resolve) => pending.push({ id, settle: resolve })),
  );
  return pending;
}

test("A's late answer never ends B's pending review (Hermes on #2569)", async () => {
  const pending = deferredReviews();
  const { result, rerender } = hook("A", { summary: "a", reviewedAt: 1 });
  let a: Promise<void> = Promise.resolve();
  act(() => {
    a = result.current.reviewNow();
  });
  rerender({ id: "B", inp: { summary: "b", reviewedAt: 1 } });
  let b: Promise<void> = Promise.resolve();
  act(() => {
    b = result.current.reviewNow();
  });
  expect(result.current.reviewing).toBe(true);
  await act(async () => {
    pending[0].settle(review({ ai_summary: "late for A" }));
    await a;
  });
  // B's own request is still out: still busy, Review now still off, B's brief untouched.
  expect(result.current.reviewing).toBe(true);
  expect(result.current.state.summary).toBe("b");
  await act(async () => {
    pending[1].settle(review({ ai_summary: "for B" }));
    await b;
  });
  expect(result.current.reviewing).toBe(false);
  expect(result.current.state.summary).toBe("for B");
  expect(pending.map((p) => p.id)).toEqual(["A", "B"]);
});

test("A → B → A: a request from A's earlier showing is dropped, not taken back (Hermes on #2569)", async () => {
  const pending = deferredReviews();
  const { result, rerender } = hook("A", { summary: "a", reviewedAt: 1 });
  let a: Promise<void> = Promise.resolve();
  act(() => {
    a = result.current.reviewNow();
  });
  rerender({ id: "B", inp: { summary: "b", reviewedAt: 1 } });
  rerender({ id: "A", inp: { summary: "a, newer row", reviewedAt: 5 } });
  expect(result.current.reviewing).toBe(false);
  await act(async () => {
    pending[0].settle(review({ ai_summary: "abandoned answer", reviewed_at: 999 }));
    await a;
  });
  expect(result.current.state.summary).toBe("a, newer row");
  expect(result.current.reviewing).toBe(false);
  expect(result.current.error).toBeNull();
});

test("a failed review keeps the last good recap and says why", async () => {
  vi.spyOn(api, "reviewNow").mockRejectedValue(new ApiError(409, "unconfigured"));
  const { result } = hook("k1", { summary: "good", recap: "step one", reviewedAt: 5 });
  await act(() => result.current.reviewNow());
  await waitFor(() => expect(result.current.error).toMatch(/isn't configured/));
  expect(result.current.state.summary).toBe("good");
  expect(result.current.state.recap).toBe("step one");
  expect(result.current.reviewing).toBe(false);
});

test("recapSteps: one trimmed, non-empty line per step", () => {
  expect(recapSteps(" a \n\n b\n")).toEqual(["a", "b"]);
  expect(recapSteps("")).toEqual([]);
});
